import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Router } from 'express';
import { config } from './config.ts';

/**
 * Cezanne HR overtime ("DDM Lavoro straordinario"): one request per day, filed the way the Cezanne UI does it
 * (see docs/CEZANNE.md): startOrResolveProcess → viewForTask → view/retrieve → view/update (Salva) →
 * view/update (Mostra ore → matita: start/end time) → workflow/action (Invia Richiesta).
 *
 * The request bodies are replayed from data/cezanne/templates.json (built by tools/cezanne/build-templates.mjs from a HAR
 * of one request done by hand); only the date, note, times and the per-request GUIDs change.
 *
 * Sign-in: the calls run inside a Microsoft Edge window driven by playwright-core with its own profile
 * (data/cezanne/browser-profile), kept off-screen. The first time — or when the Entra ID session expires — the window is
 * brought on screen for the sign-in, then hidden again. No password or token is stored by the app: the calls are `fetch`es
 * made by the Cezanne page itself (its cookies, plus the bearer token the page last sent, if any).
 */

type J = any; // Cezanne DataSets are large, loosely typed JSON
export interface Templates {
  capturedAt: string; startUrl: string; apiBase: string; headers: Record<string, string>;
  start: J; retrieve: J; update0: J; update1: J; action: J;
}
export interface OvertimeRequest { date: string; hours: number; start: string; end: string; note: string; draft: boolean }
export type CezanneCall = (method: 'GET' | 'POST', apiPath: string, body?: unknown) => Promise<J>;
export type OvertimeStep = 'browser' | 'login' | 'start' | 'viewForTask' | 'retrieve' | 'save' | 'hours' | 'submit';

export class StepError extends Error {
  step: OvertimeStep;
  constructor(step: OvertimeStep, message: string) {
    super(message);
    this.step = step;
  }
}

const dir = () => path.join(config.dataDir, 'cezanne');
const templatesFile = () => path.join(dir(), 'templates.json');
const logFile = () => path.join(dir(), 'log.json');
const profileDir = () => path.join(dir(), 'browser-profile');
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// ---------- request building (pure, see fileOvertime) ----------

/** End time of `hours` starting at `start` (HH:MM), or null when it would pass 23:59. */
export function endTime(start: string, hours: number): string | null {
  if (!TIME_RE.test(start) || !(hours > 0)) return null;
  const [h, m] = start.split(':').map(Number) as [number, number];
  const end = h * 60 + m + Math.round(hours * 60);
  if (end > 23 * 60 + 59) return null;
  return `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
}

/** Default note, as written by hand in Cezanne. */
export function overtimeNote(project: { name: string; client: string | null } | null): string {
  if (!project) return 'Lavoro straordinario';
  return project.client
    ? `Lavoro straordinario sul cliente ${project.client}, progetto "${project.name}"`
    : `Lavoro straordinario sul progetto "${project.name}"`;
}

const fill = (tpl: J, ids: Record<string, string>): J => {
  let s = JSON.stringify(tpl);
  for (const [k, v] of Object.entries(ids)) s = s.replaceAll(`{{${k}}}`, v);
  return JSON.parse(s);
};
const tableOf = (ds: J, name: string): J => ds?.tables?.find((t: J) => t.name === name);
const colIndex = (table: J, name: string): number => {
  const i = (table.columns as J[]).findIndex((c) => c.name === name);
  if (i < 0) throw new Error(`column ${name} not found in ${table.name}`);
  return i;
};
/** The browser serialises dates with milliseconds; the server returns them without. */
const normDate = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(v) ? `${v}.000` : v);
const messages = (r: J): string => {
  const list: J[] = [...(r?.messages ?? []), ...((r?.outParameters ?? []) as J[]).flatMap((p) => p?.messages ?? [])];
  return list.map((m) => (typeof m === 'string' ? m : m?.message ?? m?.text ?? m?.description ?? JSON.stringify(m))).join(' · ');
};
const outDataSet = (r: J): J => ((r?.outParameters ?? []) as J[]).find((p) => p?.aodAlias === 'PERSONABSENCEEVENTS')?.dataSet;

/**
 * Files one overtime request. `call` sends one Cezanne API call (path relative to api/v1) and returns the parsed JSON.
 * With `draft` the request is left in "Bozza" (not sent for approval).
 */
export async function fileOvertime(t: Templates, req: OvertimeRequest, call: CezanneCall, onStep: (s: OvertimeStep) => void = () => {})
  : Promise<{ instanceGuid: string; entityGuid: string; status: 'sent' | 'draft' }> {
  onStep('start');
  const sr = await call('POST', '/workflow/startOrResolveProcess', t.start);
  if (!sr?.result || !sr.instanceGuid || !sr.currentTaskGuid) throw new StepError('start', messages(sr) || 'Cezanne did not start the request process');
  const ids: Record<string, string> = { INSTANCE: sr.instanceGuid, TASK: sr.currentTaskGuid, ENTITY: '' };

  onStep('viewForTask');
  const vt = await call('GET', `/workflow/viewForTask/${ids['TASK']}/${ids['INSTANCE']}/${sr.currentStateGuid}`);
  if (!vt?.entityGuid) throw new StepError('viewForTask', 'Cezanne did not return the new request ID');
  ids['ENTITY'] = vt.entityGuid;
  const done = { instanceGuid: ids['INSTANCE']!, entityGuid: ids['ENTITY']! };

  onStep('retrieve');
  const rr = await call('POST', '/view/retrieve', fill(t.retrieve, ids));
  if (rr?.success === false) throw new StepError('retrieve', messages(rr) || 'view/retrieve failed');

  // Salva: the request with date, reason, note, Mezzogiorno → Fine giornata (all but date and note come from the capture).
  onStep('save');
  const u0 = fill(t.update0, ids);
  const main = tableOf(u0.inParameters[0].dataSet, 'PERSONABSENCEEVENTS');
  const row = main.rows[0][1] as unknown[];
  const now = new Date().toISOString();
  row[colIndex(main, 'EFFECTIVEFROM')] = `${req.date}T00:00:00.000`;
  row[colIndex(main, 'EFFECTIVETO')] = `${req.date}T00:00:00.000`;
  row[colIndex(main, 'COMMENT')] = req.note;
  for (const c of ['LASTMODIFIEDDATE', 'INSERTDATE']) row[colIndex(main, c)] = now;
  const r0 = await call('POST', '/view/update', u0);
  if (r0?.success !== true) throw new StepError('save', messages(r0) || 'Cezanne did not save the request');

  // Mostra ore → matita → Salva: the rows as Cezanne returned them, the day's row modified with the real times.
  onStep('hours');
  const live = outDataSet(r0);
  if (!live) throw new StepError('hours', 'Cezanne did not return the saved request');
  const u1 = fill(t.update1, ids);
  for (const tb of u1.inParameters[0].dataSet.tables as J[]) {
    const rows = ((tableOf(live, tb.name)?.rows ?? []) as J[]).map((r) => [(r[0] as unknown[]).map(normDate)]);
    if (rows.length) tb.rows = rows;
    else delete tb.rows; // the browser omits "rows" for empty tables
  }
  const det = tableOf(u1.inParameters[0].dataSet, 'PERSONABSENCEEVENTDETAILS');
  if (det?.rows?.length !== 1) {
    throw new StepError('hours', `Cezanne computed ${det?.rows?.length ?? 0} hour rows for ${req.date} (non-working day?): the request is in Bozza, finish or delete it in Cezanne`);
  }
  const orig = det.rows[0][0] as unknown[];
  const changed = [...orig];
  changed[colIndex(det, 'PMSTARTTIME')] = `1900-01-01T${req.start}:00.000`;
  changed[colIndex(det, 'PMENDTIME')] = `1900-01-01T${req.end}:00.000`;
  det.rows[0] = ['m', changed, orig];
  const r1 = await call('POST', '/view/update', u1);
  if (r1?.success !== true) throw new StepError('hours', `${messages(r1) || 'Cezanne did not save the hours'} — the request is in Bozza`);
  const after = tableOf(outDataSet(r1), 'PERSONABSENCEEVENTDETAILS');
  const total = after?.rows?.[0]?.[0]?.[colIndex(after, 'TOTALWORKINGHOURS')];
  if (typeof total === 'number' && Math.abs(total - req.hours) > 0.01) {
    throw new StepError('hours', `Cezanne computed ${total} h instead of ${req.hours} h: the request is in Bozza, check it in Cezanne`);
  }
  if (req.draft) return { ...done, status: 'draft' };

  onStep('submit');
  const ra = await call('POST', '/workflow/action', fill(t.action, ids));
  if (!ra?.actionReturnParameter?.actionVerified) {
    throw new StepError('submit', `${ra?.actionReturnParameter?.feedback || messages(ra) || 'Cezanne did not accept "Invia Richiesta"'} — the request is in Bozza`);
  }
  return { ...done, status: 'sent' };
}

// ---------- Edge window (playwright-core) ----------

interface PwRequest { url(): string; allHeaders(): Promise<Record<string, string>> }
interface PwResponse { url(): string; status(): number }
interface PwPage {
  url(): string; isClosed(): boolean; bringToFront(): Promise<void>;
  goto(url: string, o?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  evaluate<R, A>(fn: (arg: A) => Promise<R>, arg: A): Promise<R>;
}
interface PwCdp { send(method: string, params?: object): Promise<J> }
interface PwContext {
  pages(): PwPage[]; newPage(): Promise<PwPage>; close(): Promise<void>; newCDPSession(page: PwPage): Promise<PwCdp>;
  on(event: 'request', cb: (r: PwRequest) => void): void;
  on(event: 'response', cb: (r: PwResponse) => void): void;
  on(event: 'close', cb: () => void): void;
}
interface PwChromium { launchPersistentContext(dir: string, options: object): Promise<PwContext> }

let chromium: PwChromium | null | undefined;
async function loadPlaywright(): Promise<PwChromium | null> {
  if (chromium !== undefined) return chromium;
  try {
    const name = 'playwright-core';
    const mod = await import(name);
    chromium = (mod.chromium ?? mod.default?.chromium ?? null) as PwChromium | null;
  } catch {
    chromium = null;
  }
  return chromium;
}

type BrowserState = 'closed' | 'starting' | 'login' | 'ready';
const session = {
  ctx: null as PwContext | null, page: null as PwPage | null, state: 'closed' as BrowserState,
  auth: null as string | null, apiOkAt: 0, idle: undefined as NodeJS.Timeout | undefined,
};
const IDLE_MS = 15 * 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (cond()) return true;
    await sleep(500);
  }
  return cond();
}

async function closeBrowser() {
  clearTimeout(session.idle);
  const ctx = session.ctx;
  Object.assign(session, { ctx: null, page: null, state: 'closed', auth: null, apiOkAt: 0 });
  await ctx?.close().catch(() => {});
}

/** On screen for the Entra ID sign-in, off screen otherwise (the window must stay open for the calls). */
async function showWindow(visible: boolean) {
  const { ctx, page } = session;
  if (!ctx || !page) return;
  try {
    const cdp = await ctx.newCDPSession(page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    await cdp.send('Browser.setWindowBounds', {
      windowId, bounds: visible ? { left: 120, top: 80, width: 1100, height: 820 } : { left: -32000, top: -32000 },
    });
    if (visible) await page.bringToFront();
  } catch (err) {
    console.error('[cezanne] window move failed:', (err as Error).message);
  }
}

/** Opens (or reuses) the Cezanne page, signed in. */
async function ensureSession(t: Templates, onStep: (s: OvertimeStep) => void) {
  const origin = new URL(t.apiBase).origin;
  const { ctx, page } = session;
  if (ctx && page && !page.isClosed() && page.url().startsWith(origin) && session.state === 'ready') return;

  onStep('browser');
  const pw = await loadPlaywright();
  if (!pw) throw new StepError('browser', 'playwright-core is not installed: run "npm install" in the pjm-aid-webapp folder');
  if (!session.ctx) {
    fs.mkdirSync(profileDir(), { recursive: true });
    const next = await pw.launchPersistentContext(profileDir(), {
      channel: process.env['PJM_CEZANNE_BROWSER'] || 'msedge', headless: false, viewport: null, locale: 'it-IT',
      args: ['--window-position=-32000,-32000', '--window-size=1200,850'],
    });
    next.on('close', () => {
      if (session.ctx === next) Object.assign(session, { ctx: null, page: null, state: 'closed', auth: null, apiOkAt: 0 });
    });
    next.on('request', (r) => {
      if (!r.url().includes('/CezanneHR/api/v1/')) return;
      r.allHeaders().then((h) => { if (h['authorization']) session.auth = h['authorization']; }).catch(() => {});
    });
    next.on('response', (r) => {
      if (r.url().includes('/CezanneHR/api/v1/') && r.status() === 200) session.apiOkAt = Date.now();
    });
    session.ctx = next;
  }
  session.page = session.ctx.pages()[0] ?? (await session.ctx.newPage());
  session.state = 'starting';
  session.apiOkAt = 0;
  await session.page.goto(t.startUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
  if (await waitFor(() => session.apiOkAt > 0, 40_000)) {
    session.state = 'ready';
    return;
  }
  // Not signed in (or the Entra ID session expired): show the window and wait for the user.
  session.state = 'login';
  onStep('login');
  await showWindow(true);
  const ok = await waitFor(() => session.apiOkAt > 0 || !session.ctx, 5 * 60_000);
  if (!ok || !session.ctx) {
    await closeBrowser();
    throw new StepError('login', 'Cezanne sign-in not completed within 5 minutes');
  }
  await showWindow(false);
  session.state = 'ready';
}

function sessionCall(t: Templates): CezanneCall {
  return async (method, apiPath, body) => {
    for (let attempt = 0; ; attempt++) {
      const page = session.page;
      if (!page || page.isClosed()) throw new Error('the Cezanne window was closed');
      const headers: Record<string, string> = {
        accept: 'application/json, text/plain, */*', 'content-type': 'application/json;charset=UTF-8', ...t.headers,
        ...(session.auth ? { authorization: session.auth } : {}),
      };
      const res = await page.evaluate(async (a: { url: string; method: string; headers: Record<string, string>; body: string | null }) => {
        const r = await fetch(a.url, { method: a.method, headers: a.headers, body: a.body ?? undefined, credentials: 'include' });
        return { status: r.status, text: await r.text() };
      }, { url: t.apiBase + apiPath, method, headers, body: body === undefined ? null : JSON.stringify(body) });
      if (res.status === 401 && attempt === 0) {
        // Token expired: reload the page so Cezanne renews it (sign-in window if needed), then retry once.
        session.state = 'starting';
        await ensureSession(t, () => {});
        continue;
      }
      if (res.status >= 400) throw new Error(`HTTP ${res.status} on ${apiPath}: ${res.text.slice(0, 300)}`);
      return res.text ? JSON.parse(res.text) : null;
    }
  };
}

// ---------- log, job, routes ----------

export interface OvertimeEntry extends OvertimeRequest {
  id: string; at: string; projectId: string | null; projectName: string | null;
  status: 'sent' | 'draft' | 'failed'; step: OvertimeStep | null; error: string | null; instanceGuid: string | null;
}
interface OvertimeJob {
  id: number; kind: 'overtime' | 'connect'; status: 'running' | 'ok' | 'error'; step: OvertimeStep | null;
  startedAt: string; finishedAt?: string; entry: OvertimeEntry | null; error: string | null;
}

function loadTemplates(): Templates | null {
  try {
    return JSON.parse(fs.readFileSync(templatesFile(), 'utf8')) as Templates;
  } catch {
    return null;
  }
}
function readLog(): OvertimeEntry[] {
  try {
    return JSON.parse(fs.readFileSync(logFile(), 'utf8')) as OvertimeEntry[];
  } catch {
    return [];
  }
}
function appendLog(e: OvertimeEntry) {
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(logFile(), JSON.stringify([...readLog(), e], null, 2));
}

let job: OvertimeJob | null = null;
let jobSeq = 0;

function runJob(kind: OvertimeJob['kind'], t: Templates, work: (j: OvertimeJob) => Promise<void>): OvertimeJob {
  clearTimeout(session.idle);
  const j: OvertimeJob = { id: ++jobSeq, kind, status: 'running', step: null, startedAt: new Date().toISOString(), entry: null, error: null };
  job = j;
  void (async () => {
    try {
      await ensureSession(t, (s) => { j.step = s; });
      await work(j);
      j.status = 'ok';
    } catch (err) {
      j.status = 'error';
      j.error = (err as Error).message;
      if (err instanceof StepError) j.step = err.step;
      console.error(`[cezanne] ${kind} failed at ${j.step}:`, j.error);
    } finally {
      j.finishedAt = new Date().toISOString();
      session.idle = setTimeout(() => void closeBrowser(), IDLE_MS);
    }
  })();
  return j;
}

export function cezanneRouter(db: DatabaseSync): Router {
  const r = Router();

  r.get('/status', async (req, res) => {
    const t = loadTemplates();
    const date = typeof req.query['date'] === 'string' && DATE_RE.test(req.query['date']) ? req.query['date'] : null;
    const log = readLog();
    res.json({
      playwright: (await loadPlaywright()) !== null,
      templates: t ? { capturedAt: t.capturedAt } : null,
      browser: session.state,
      job,
      entries: (date ? log.filter((e) => e.date === date) : log.slice(-30)).reverse(),
    });
  });

  r.get('/job', (_req, res) => res.json(job));

  r.post('/connect', (_req, res) => {
    const t = loadTemplates();
    if (!t) return res.status(409).json({ error: 'data/cezanne/templates.json is missing (see docs/CEZANNE.md)' });
    if (job?.status === 'running') return res.status(409).json({ error: 'a Cezanne job is already running' });
    res.json(runJob('connect', t, async () => {}));
  });

  r.post('/close', async (_req, res) => {
    if (job?.status === 'running') return res.status(409).json({ error: 'a Cezanne job is running' });
    await closeBrowser();
    res.json({ ok: true });
  });

  r.post('/overtime', (req, res) => {
    const b = req.body as { date?: unknown; hours?: unknown; start?: unknown; projectId?: unknown; note?: unknown; draft?: unknown };
    const t = loadTemplates();
    if (!t) return res.status(409).json({ error: 'data/cezanne/templates.json is missing (see docs/CEZANNE.md)' });
    if (job?.status === 'running') return res.status(409).json({ error: 'a Cezanne job is already running' });
    const hours = Number(b.hours);
    const start = typeof b.start === 'string' ? b.start : '18:00';
    if (typeof b.date !== 'string' || !DATE_RE.test(b.date)) return res.status(400).json({ error: 'date (YYYY-MM-DD) is required' });
    if (!Number.isInteger(hours) || hours < 1 || hours > 12) return res.status(400).json({ error: 'hours must be 1–12' });
    const end = endTime(start, hours);
    if (!end) return res.status(400).json({ error: `${start} + ${hours} h ends after 23:59` });
    const project = typeof b.projectId === 'string'
      ? (db.prepare('SELECT id, name, client FROM projects WHERE id = ?').get(b.projectId) as { id: string; name: string; client: string | null } | undefined)
      : undefined;
    if (!project) return res.status(400).json({ error: 'project not found' });
    const note = (typeof b.note === 'string' && b.note.trim() ? b.note.trim() : overtimeNote(project)).slice(0, 500);
    const input: OvertimeRequest = { date: b.date, hours, start, end, note, draft: b.draft === true };
    res.json(runJob('overtime', t, async (j) => {
      const entry: OvertimeEntry = {
        ...input, id: `${input.date}-${Date.now()}`, at: new Date().toISOString(), projectId: project.id, projectName: project.name,
        status: 'failed', step: null, error: null, instanceGuid: null,
      };
      j.entry = entry;
      try {
        const out = await fileOvertime(t, input, sessionCall(t), (s) => { j.step = s; });
        Object.assign(entry, { status: out.status, instanceGuid: out.instanceGuid });
      } catch (err) {
        Object.assign(entry, { error: (err as Error).message, step: err instanceof StepError ? err.step : j.step });
        throw err;
      } finally {
        appendLog(entry);
      }
    }));
  });

  return r;
}
