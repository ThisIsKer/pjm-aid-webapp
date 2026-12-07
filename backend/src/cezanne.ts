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
 * Sign-in: none in the app. The calls run in the user's own browser, in a Cezanne tab already signed in, through the small
 * "PJM aid – Cezanne bridge" extension (tools/cezanne-extension): they are `fetch`es made by the Cezanne page itself (its
 * cookies, plus the bearer token the page last sent, if any). No password or token reaches the app.
 */

type J = any; // Cezanne DataSets are large, loosely typed JSON
export interface Templates {
  capturedAt: string; startUrl: string; apiBase: string; headers: Record<string, string>;
  start: J; retrieve: J; update0: J; update1: J; action: J;
  /** The "Assenze" list view (view/retrieve of all the person's absence requests), from a second capture. */
  list?: { capturedAt: string; body: J; pageUrl: string | null };
}
export interface OvertimeRequest { date: string; hours: number; start: string; end: string; note: string; draft: boolean }
export type CezanneCall = (method: 'GET' | 'POST', apiPath: string, body?: unknown) => Promise<J>;
export type OvertimeStep = 'browser' | 'start' | 'viewForTask' | 'retrieve' | 'save' | 'hours' | 'submit';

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
const eventsFile = () => path.join(dir(), 'events.json');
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
  const total = after?.rows?.[0]?.[0]?.[colIndex(det, 'TOTALWORKINGHOURS')]; // same columns as the request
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

// ---------- browser extension bridge ----------
//
// The calls run in the user's own browser, in a signed-in Cezanne tab, through the "PJM aid – Cezanne bridge" extension
// (tools/cezanne-extension). Its background script long-polls POST /api/cezanne/ext/poll for the next call, the content script
// runs it as a `fetch` of the Cezanne page (its cookies and bearer token) and posts the answer to /api/cezanne/ext/result.
// Both are POSTs with a JSON body, so a web page cannot trigger them without a CORS preflight (which is not answered).

interface PendingCall {
  id: number; method: string; path: string; body: string | null; taken: boolean; timer?: NodeJS.Timeout;
  resolve: (r: { status: number; text: string }) => void; reject: (e: Error) => void;
}
type Waiter = (c: PendingCall | null) => void;
const bridge = { seenAt: 0, seq: 0, calls: [] as PendingCall[], waiters: [] as Waiter[], focusApp: false };
const POLL_HOLD_MS = 25_000;
const CALL_TIMEOUT_MS = 90_000;
/** Connected = a Cezanne tab with the extension polled recently (a poll is held up to 25 s). */
export const extensionConnected = () => Date.now() - bridge.seenAt < POLL_HOLD_MS + 15_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function dispatch() {
  while (bridge.waiters.length) {
    const c = bridge.calls.find((x) => !x.taken);
    if (!c) return;
    c.taken = true;
    bridge.waiters.shift()!(c);
  }
}

function bridgeCall(): CezanneCall {
  return async (method, apiPath, body) => {
    const res = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const c: PendingCall = { id: ++bridge.seq, method, path: apiPath, body: body === undefined ? null : JSON.stringify(body), taken: false, resolve, reject };
      c.timer = setTimeout(() => {
        bridge.calls = bridge.calls.filter((x) => x !== c);
        reject(new Error(c.taken ? `no answer from the Cezanne tab for ${apiPath}` : 'no Cezanne tab connected (is the tab still open and signed in?)'));
      }, CALL_TIMEOUT_MS);
      bridge.calls.push(c);
      dispatch();
    });
    if (res.status === 0) throw new Error(`the Cezanne tab could not send ${apiPath}: ${res.text.slice(0, 200)}`);
    if (res.status === 401) throw new Error('Cezanne answered 401 (session expired): reload the Cezanne tab, sign in, and retry');
    if (res.status >= 400) throw new Error(`HTTP ${res.status} on ${apiPath}: ${res.text.slice(0, 300)}`);
    return res.text ? JSON.parse(res.text) : null;
  };
}

/** Waits for a Cezanne tab with the extension (the app opens it; the user may have to sign in there). */
async function waitForExtension(ms: number) {
  const until = Date.now() + ms;
  while (!extensionConnected() && Date.now() < until) await sleep(500);
  if (!extensionConnected()) {
    throw new StepError('browser', 'no Cezanne tab answered: check that the "PJM aid – Cezanne bridge" extension is installed and the Cezanne tab is signed in');
  }
}

// ---------- absence list (Straordinari calendar) ----------

export interface CezanneEvent {
  guid: string; from: string; to: string; type: string; overtime: boolean;
  status: string; statusText: string; hours: number | null; comment: string; reason: string | null;
  approver: string | null; submitted: string | null; replied: string | null; commences: string | null; finishes: string | null;
  workflowId: string | null; inWorkflow: boolean; hidden: boolean;
  history: { at: string; status: string; by: string | null; active: boolean }[];
}
interface EventsCache { fetchedAt: string; events: CezanneEvent[] }

/** Reads the person's absence requests out of the list view's DataSets (rows are [values] in column order). */
export function parseEvents(resp: J, overtimePlanType: string | null): CezanneEvent[] {
  const tables: J[] = [];
  const walk = (o: J) => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (o && typeof o === 'object') {
      if (o._cz_serialized === 'data-set-table') tables.push(o);
      else Object.values(o).forEach(walk);
    }
  };
  walk(resp?.outParameters);
  const rowsOf = (t: J): Record<string, J>[] => {
    const cols = (t.columns as J[]).map((c) => c.name as string);
    return ((t.rows ?? []) as J[]).map((r) => Object.fromEntries(cols.map((c, i) => [c, (r[0] as J[])[i]])));
  };
  const evTable = tables.find((t) => t.name === 'PERSONABSENCEEVENTS' && (t.columns as J[]).some((c) => c.name === 'ABSENCEPLANTYPENAME'));
  if (!evTable) throw new Error('the Cezanne answer has no absence requests table');
  const stTable = tables.find((t) => t.name === 'PERSONABSENCEEVENTSTATUSES');
  const history = new Map<string, CezanneEvent['history']>();
  for (const r of stTable ? rowsOf(stTable) : []) {
    const list = history.get(r['PERSONABSENCEEVENTGUID']) ?? [];
    list.push({ at: String(r['STATUSDATE'] ?? ''), status: String(r['STATUSCODEDESC'] ?? r['STATUSCODE'] ?? ''), by: r['STATUSFORMATTEDNAME'] ?? null, active: !!r['ACTIVE'] });
    history.set(r['PERSONABSENCEEVENTGUID'], list);
  }
  const day = (v: J) => (typeof v === 'string' ? v.slice(0, 10) : '');
  const str = (v: J) => (v === null || v === undefined || v === '' ? null : String(v));
  return rowsOf(evTable).map((r) => ({
    guid: String(r['PERSONABSENCEEVENTGUID']),
    from: day(r['EFFECTIVEFROM']), to: day(r['EFFECTIVETO']) || day(r['EFFECTIVEFROM']),
    type: String(r['ABSENCEPLANTYPENAME'] ?? ''),
    overtime: overtimePlanType ? r['ABSENCEPLANTYPEGUID'] === overtimePlanType : /straordinari/i.test(String(r['ABSENCEPLANTYPENAME'] ?? '')),
    status: String(r['ABSENCESTATUSCODE'] ?? ''), statusText: String(r['ABSENCESTATUSCODEDESCRIPTION'] ?? ''),
    hours: typeof r['TOTALWORKINGHOURS'] === 'number' ? r['TOTALWORKINGHOURS'] : null,
    comment: String(r['COMMENT'] ?? ''), reason: str(r['ABSENCEREASONCODEDESCRIPTION']),
    approver: str(r['APPROVERNAME'] ?? r['APPROVERPERSONFORMATTEDNAME']),
    submitted: str(r['SUBMITTEDDATE']), replied: str(r['REPLYDATE']),
    commences: str(r['COMMENCESCODEDESCRIPTION']), finishes: str(r['FINISHESCODEDESCRIPTION']),
    workflowId: str(r['WORKFLOWID']), inWorkflow: !!r['ISINWORKFLOW'], hidden: !!r['REQUESTISHIDDEN'],
    history: mergeHistory(history.get(r['PERSONABSENCEEVENTGUID']) ?? []),
  }));
}

/** Chronological; the same status at the same moment for several people (approval sent to a group) becomes one line. */
function mergeHistory(list: CezanneEvent['history']): CezanneEvent['history'] {
  const out: CezanneEvent['history'] = [];
  for (const h of [...list].sort((a, b) => a.at.localeCompare(b.at))) {
    const prev = out[out.length - 1];
    if (prev && prev.at === h.at && prev.status === h.status) prev.by = [prev.by, h.by].filter(Boolean).join(', ');
    else out.push({ ...h });
  }
  return out;
}

function readEvents(): EventsCache | null {
  try {
    return JSON.parse(fs.readFileSync(eventsFile(), 'utf8')) as EventsCache;
  } catch {
    return null;
  }
}

/** Reads the absence list through the Cezanne tab and caches it in data/cezanne/events.json. */
async function refreshEvents(t: Templates): Promise<EventsCache> {
  if (!t.list) throw new Error('the absence list is not in data/cezanne/templates.json: record the "Assenze" page (see docs/CEZANNE.md)');
  if (!extensionConnected()) throw new Error('no Cezanne tab connected');
  const planType = typeof t.retrieve?.customProperties?.PROCESS_AbsencePlanTypeGuid === 'string' ? t.retrieve.customProperties.PROCESS_AbsencePlanTypeGuid : null;
  const resp = await bridgeCall()('POST', '/view/retrieve', t.list.body);
  if (resp?.success === false) throw new Error(messages(resp) || 'Cezanne did not return the absence list');
  const cache: EventsCache = { fetchedAt: new Date().toISOString(), events: parseEvents(resp, planType) };
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(eventsFile(), JSON.stringify(cache, null, 2));
  return cache;
}

// ---------- log, job, routes ----------

export interface OvertimeEntry extends OvertimeRequest {
  id: string; at: string; projectId: string | null; projectName: string | null;
  status: 'sent' | 'draft' | 'failed'; step: OvertimeStep | null; error: string | null; instanceGuid: string | null;
}
interface OvertimeJob {
  id: number; status: 'running' | 'ok' | 'error'; step: OvertimeStep | null;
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

export function cezanneRouter(db: DatabaseSync): Router {
  const r = Router();

  r.get('/status', (req, res) => {
    const t = loadTemplates();
    const date = typeof req.query['date'] === 'string' && DATE_RE.test(req.query['date']) ? req.query['date'] : null;
    const log = readLog();
    res.json({
      extension: extensionConnected(),
      templates: t ? { capturedAt: t.capturedAt, startUrl: t.startUrl } : null,
      job,
      entries: (date ? log.filter((e) => e.date === date) : log.slice(-30)).reverse(),
    });
  });

  r.get('/job', (_req, res) => res.json(job));

  /** Straordinari calendar: the cached Cezanne requests touching the month, plus the app's own log (times, failures). */
  r.get('/month', (req, res) => {
    const month = typeof req.query['month'] === 'string' && /^\d{4}-\d{2}$/.test(req.query['month']) ? req.query['month'] : new Date().toISOString().slice(0, 7);
    const first = `${month}-01`;
    const last = `${month}-31`;
    const t = loadTemplates();
    const cache = readEvents();
    res.json({
      month,
      fetchedAt: cache?.fetchedAt ?? null,
      extension: extensionConnected(),
      listAvailable: !!t?.list,
      pageUrl: t?.list?.pageUrl ?? t?.startUrl ?? null,
      events: (cache?.events ?? []).filter((e) => e.from <= last && e.to >= first),
      log: readLog().filter((e) => e.date >= first && e.date <= last),
    });
  });

  r.post('/refresh', async (_req, res) => {
    const t = loadTemplates();
    if (!t) return res.status(409).json({ error: 'data/cezanne/templates.json is missing (see docs/CEZANNE.md)' });
    if (!extensionConnected()) return res.status(409).json({ error: 'no Cezanne tab connected' });
    try {
      const cache = await refreshEvents(t);
      res.json({ fetchedAt: cache.fetchedAt, count: cache.events.length });
    } catch (err) {
      res.status(502).json({ error: (err as Error).message });
    }
  });

  r.post('/overtime', (req, res) => {
    const b = req.body as { date?: unknown; hours?: unknown; start?: unknown; projectId?: unknown; note?: unknown; draft?: unknown };
    const t = loadTemplates();
    if (!t) return res.status(409).json({ error: 'data/cezanne/templates.json is missing (see docs/CEZANNE.md)' });
    if (job?.status === 'running') return res.status(409).json({ error: 'a Cezanne request is already running' });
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

    const entry: OvertimeEntry = {
      ...input, id: `${input.date}-${Date.now()}`, at: new Date().toISOString(), projectId: project.id, projectName: project.name,
      status: 'failed', step: null, error: null, instanceGuid: null,
    };
    const j: OvertimeJob = { id: ++jobSeq, status: 'running', step: 'browser', startedAt: new Date().toISOString(), entry, error: null };
    job = j;
    void (async () => {
      let used = false;
      try {
        await waitForExtension(3 * 60_000);
        used = true;
        const out = await fileOvertime(t, input, bridgeCall(), (s) => { j.step = s; });
        Object.assign(entry, { status: out.status, instanceGuid: out.instanceGuid });
        // refresh the Straordinari calendar before reporting "ok", so the UI reloads it already up to date
        if (t.list) await refreshEvents(t).catch((err) => console.error('[cezanne] list refresh failed:', (err as Error).message));
        j.status = 'ok';
      } catch (err) {
        j.status = 'error';
        j.error = (err as Error).message;
        if (err instanceof StepError) j.step = err.step;
        Object.assign(entry, { error: j.error, step: j.step });
        console.error(`[cezanne] overtime ${input.date} failed at ${j.step}:`, j.error);
      } finally {
        j.finishedAt = new Date().toISOString();
        if (used) appendLog(entry);
        bridge.focusApp = used; // the extension brings the PJM tab back to the front
      }
    })();
    res.json(j);
  });

  // ---------- extension endpoints (tools/cezanne-extension/background.js) ----------

  r.post('/ext/poll', (_req, res) => {
    bridge.seenAt = Date.now();
    const t = loadTemplates();
    const payload = (c: PendingCall) => ({
      id: c.id, method: c.method, body: c.body, url: `${t?.apiBase ?? ''}${c.path}`,
      headers: { accept: 'application/json, text/plain, */*', 'content-type': 'application/json;charset=UTF-8', ...(t?.headers ?? {}) },
    });
    if (bridge.focusApp && job?.status !== 'running') {
      bridge.focusApp = false;
      return res.json({ call: null, focusApp: true });
    }
    const ready = bridge.calls.find((x) => !x.taken);
    if (ready) {
      ready.taken = true;
      return res.json({ call: payload(ready) });
    }
    let done = false;
    const waiter: Waiter = (c) => {
      if (done) return;
      done = true;
      clearTimeout(hold);
      bridge.seenAt = Date.now();
      res.json({ call: c ? payload(c) : null, focusApp: false });
    };
    const hold = setTimeout(() => {
      bridge.waiters = bridge.waiters.filter((w) => w !== waiter);
      waiter(null);
    }, POLL_HOLD_MS);
    res.on('close', () => {
      if (done) return;
      done = true;
      clearTimeout(hold);
      bridge.waiters = bridge.waiters.filter((w) => w !== waiter);
    });
    bridge.waiters.push(waiter);
  });

  r.post('/ext/result', (req, res) => {
    bridge.seenAt = Date.now();
    const b = req.body as { id?: unknown; status?: unknown; text?: unknown };
    const c = bridge.calls.find((x) => x.id === b.id);
    if (!c) return res.json({ ok: false });
    clearTimeout(c.timer);
    bridge.calls = bridge.calls.filter((x) => x !== c);
    c.resolve({ status: Number(b.status) || 0, text: typeof b.text === 'string' ? b.text : '' });
    res.json({ ok: true });
  });

  return r;
}
