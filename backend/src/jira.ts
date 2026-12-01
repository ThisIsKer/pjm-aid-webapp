import type { DatabaseSync } from 'node:sqlite';
import { addDays } from './flags.ts';
import { dayPlan, weekPlan } from './today.ts';

/**
 * Jira work log. Hours are written through **Tempo** (api.tempo.io, personal Tempo API token) when a Tempo token is
 * saved — exactly like Tempo's "Registra ore" dialog — otherwise straight to Jira. The Jira API token (Atlassian
 * e-mail + token) is always needed: it identifies me (accountId) and turns issue keys into the numeric ids Tempo wants.
 * Tokens are kept only in the local database (data/, git-ignored) and never returned by the API.
 */
const DEFAULT_SITE = 'https://archivagroup.atlassian.net';
const DEFAULT_TEMPO = 'https://api.tempo.io/4';

interface Settings {
  site: string; email: string | null; token: string | null; accountId: string | null; displayName: string | null;
  tempoBase: string; tempoToken: string | null; tempoOk: boolean;
}
type HttpError = Error & { status?: number };

const get = (db: DatabaseSync, key: string) =>
  (db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
const put = (db: DatabaseSync, key: string, value: string | null) => value === null
  ? db.prepare('DELETE FROM app_settings WHERE key = ?').run(key)
  : db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

function settings(db: DatabaseSync): Settings {
  return {
    site: (get(db, 'jira.site') ?? DEFAULT_SITE).replace(/\/+$/, ''),
    email: get(db, 'jira.email'), token: get(db, 'jira.token'),
    accountId: get(db, 'jira.accountId'), displayName: get(db, 'jira.displayName'),
    tempoBase: (get(db, 'tempo.base') ?? DEFAULT_TEMPO).replace(/\/+$/, ''),
    tempoToken: get(db, 'tempo.token'), tempoOk: get(db, 'tempo.ok') === '1',
  };
}

const jiraReady = (s: Settings) => !!(s.token && s.accountId);
const tempoReady = (s: Settings) => jiraReady(s) && !!s.tempoToken && s.tempoOk;

/** What the UI may see (never the tokens). */
export function jiraStatus(db: DatabaseSync) {
  const s = settings(db);
  return {
    site: s.site, email: s.email, hasToken: !!s.token, connected: jiraReady(s), displayName: s.displayName,
    hasTempoToken: !!s.tempoToken, tempoConnected: tempoReady(s),
  };
}

function errorText(text: string) {
  try {
    const j = JSON.parse(text) as { errorMessages?: string[]; errors?: Record<string, string> | { message?: string }[] };
    const list = [
      ...(j.errorMessages ?? []),
      ...(Array.isArray(j.errors) ? j.errors.map((e) => e?.message) : Object.values(j.errors ?? {})),
    ].filter((m): m is string => typeof m === 'string' && !!m);
    if (list.length) return list.join('; ');
  } catch {
    /* not JSON */
  }
  return text.slice(0, 300);
}

async function request<T>(url: string, auth: string, who: 'Jira' | 'Tempo', init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: { authorization: auth, accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err: HttpError = new Error(res.status === 401
      ? (who === 'Jira' ? 'Jira rejected the e-mail / API token (401)' : 'Tempo rejected the API token (401)')
      : `${who} ${res.status}: ${errorText(text)}`);
    err.status = 502;
    throw err;
  }
  return (res.status === 204 ? null : await res.json()) as T;
}

function jira<T>(s: Settings, path: string, init?: { method?: string; body?: unknown }) {
  if (!s.email || !s.token) throw Object.assign(new Error('Jira API token not set (Settings → Jira)'), { status: 400 });
  return request<T>(`${s.site}${path}`, `Basic ${Buffer.from(`${s.email}:${s.token}`).toString('base64')}`, 'Jira', init);
}

function tempo<T>(s: Settings, path: string, init?: { method?: string; body?: unknown }) {
  if (!s.tempoToken) throw Object.assign(new Error('Tempo API token not set (Settings → Jira)'), { status: 400 });
  return request<T>(`${s.tempoBase}${path}`, `Bearer ${s.tempoToken}`, 'Tempo', init);
}

/** My Tempo work logs between two days (inclusive). */
const tempoRange = (s: Settings, from: string, to: string) =>
  tempo<{ results: { issue: { id: number }; startDate: string; timeSpentSeconds: number }[] }>(
    s, `/worklogs/user/${encodeURIComponent(s.accountId!)}?from=${from}&to=${to}&limit=1000`);

/**
 * Saves e-mail / tokens and checks them: Jira with /myself, Tempo by reading my work logs of today.
 * `{ clear: true }` removes both tokens, `{ clearTempo: true }` only the Tempo one.
 */
export async function saveJiraSettings(db: DatabaseSync,
  b: { site?: string; email?: string; token?: string; tempoToken?: string; tempoBase?: string; clear?: boolean; clearTempo?: boolean }) {
  if (b.clear || b.clearTempo) {
    const keys = b.clear ? ['jira.token', 'jira.accountId', 'jira.displayName', 'tempo.token', 'tempo.ok'] : ['tempo.token', 'tempo.ok'];
    for (const k of keys) put(db, k, null);
    return jiraStatus(db);
  }
  if (b.site?.trim()) put(db, 'jira.site', b.site.trim().replace(/\/+$/, ''));
  if (b.email?.trim()) put(db, 'jira.email', b.email.trim());
  if (b.token?.trim()) put(db, 'jira.token', b.token.trim());
  if (b.tempoBase?.trim()) put(db, 'tempo.base', b.tempoBase.trim().replace(/\/+$/, ''));
  if (b.tempoToken?.trim()) {
    put(db, 'tempo.token', b.tempoToken.trim());
    put(db, 'tempo.ok', null);
  }
  const me = await jira<{ accountId: string; displayName: string }>(settings(db), '/rest/api/3/myself');
  put(db, 'jira.accountId', me.accountId);
  put(db, 'jira.displayName', me.displayName);
  const s = settings(db);
  if (s.tempoToken) {
    try {
      const today = new Date().toLocaleDateString('sv-SE');
      await tempoRange(s, today, today);
      put(db, 'tempo.ok', '1');
    } catch (err) {
      put(db, 'tempo.ok', null);
      throw err;
    }
  }
  return jiraStatus(db);
}

// ---------- helpers ----------

const round = (h: number) => Math.round(h * 4) / 4;

/** Numeric id and remaining estimate (seconds) of issues, by key. */
async function issueInfo(s: Settings, keys: string[]) {
  const out = new Map<string, { id: string; remaining: number | null }>();
  for (let i = 0; i < keys.length; i += 50) {
    const jql = encodeURIComponent(`key in (${keys.slice(i, i + 50).join(',')})`);
    const r = await jira<{ issues: { id: string; key: string; fields?: { timetracking?: { remainingEstimateSeconds?: number } } }[] }>(
      s, `/rest/api/3/search/jql?jql=${jql}&fields=timetracking&maxResults=100`);
    for (const it of r.issues) out.set(it.key, { id: String(it.id), remaining: it.fields?.timetracking?.remainingEstimateSeconds ?? null });
  }
  return out;
}

/** Local midnight of `from` → midnight after `to`, as epoch ms (Jira's startedAfter / startedBefore). */
function msRange(from: string, to: string) {
  const a = new Date(`${from}T00:00:00`);
  const b = new Date(`${to}T00:00:00`);
  b.setDate(b.getDate() + 1);
  return { from: a.getTime(), to: b.getTime() };
}

/** "2026-11-18T09:00:00.000+0100" in local time, as Jira wants it. */
function started(date: string) {
  const d = new Date(`${date}T09:00:00`);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const hh = String(Math.floor(Math.abs(off) / 60)).padStart(2, '0');
  const mm = String(Math.abs(off) % 60).padStart(2, '0');
  return `${date}T09:00:00.000${sign}${hh}${mm}`;
}

/** Monday of the week a day belongs to. */
function mondayOf(date: string) {
  const dow = new Date(`${date}T12:00:00`).getDay(); // 0 = Sunday
  return addDays(date, dow === 0 ? -6 : 1 - dow);
}

/**
 * Hours I already logged between two days: per day and issue key, and per day in total (all issues).
 * Tempo: my whole timesheet. Jira only: just the given issues, and only logs made through Jira.
 */
async function loggedRange(s: Settings, via: 'tempo' | 'jira', keys: string[], from: string, to: string) {
  const byDayKey = new Map<string, number>(); // `${date}|${key}` → hours
  const byDay = new Map<string, number>();
  const add = (date: string, key: string | null, sec: number) => {
    byDay.set(date, (byDay.get(date) ?? 0) + sec / 3600);
    if (key) byDayKey.set(`${date}|${key}`, (byDayKey.get(`${date}|${key}`) ?? 0) + sec / 3600);
  };
  if (via === 'tempo') {
    const [logs, info] = await Promise.all([
      tempoRange(s, from, to),
      keys.length ? issueInfo(s, keys) : Promise.resolve(new Map<string, { id: string; remaining: number | null }>()),
    ]);
    const keyById = new Map([...info].map(([k, v]) => [v.id, k]));
    for (const w of logs.results) add(w.startDate, keyById.get(String(w.issue.id)) ?? null, w.timeSpentSeconds);
  } else {
    const { from: a, to: b } = msRange(from, to);
    await Promise.all(keys.map(async (key) => {
      const r = await jira<{ worklogs: { author?: { accountId?: string }; started: string; timeSpentSeconds: number }[] }>(
        s, `/rest/api/3/issue/${encodeURIComponent(key)}/worklog?startedAfter=${a}&startedBefore=${b}&maxResults=1000`);
      for (const w of r.worklogs) if (w.author?.accountId === s.accountId) add(w.started.slice(0, 10), key, w.timeSpentSeconds);
    }));
  }
  const h = (v: number | undefined) => (v === undefined ? 0 : Math.round(v * 100) / 100);
  return { onIssue: (date: string, key: string) => h(byDayKey.get(`${date}|${key}`)), onDay: (date: string) => h(byDay.get(date)) };
}

// ---------- proposal ----------

interface PlanActivity {
  id: string; source: string; title: string; phaseName: string | null; epicSummary: string | null; projectName: string | null;
  url: string | null; hoursToday: number | null; remainingHours: number | null; overdue: boolean;
}

/**
 * Jira activities to log with a proposal: for each day, the hours planned for that day on each issue (day plan, or
 * the week plan's burn-down), net of what is already logged on that issue that day, so nothing is logged twice.
 * `scope = week` covers Monday–Friday of the week of `date`.
 */
export async function worklogProposal(db: DatabaseSync, date: string, scope: 'day' | 'week' = 'day') {
  const s = settings(db);
  const via: 'tempo' | 'jira' | null = tempoReady(s) ? 'tempo' : jiraReady(s) ? 'jira' : null;

  let days: { date: string; capacityHours: number; meetingHours: number; activities: PlanActivity[] }[];
  if (scope === 'week') {
    const w = weekPlan(db, mondayOf(date));
    const perDay = w.capacityHours / w.days.length;
    days = w.days.map((d) => ({ date: d.day, capacityHours: perDay, meetingHours: d.meetingHours, activities: d.activities as PlanActivity[] }));
  } else {
    const p = dayPlan(db, date);
    days = [{ date, capacityHours: p.capacityHours, meetingHours: p.meetingHours, activities: p.activities as PlanActivity[] }];
  }
  for (const d of days) d.activities = d.activities.filter((a) => a.source === 'jira');
  const from = days[0]!.date;
  const to = days.at(-1)!.date;

  let logged: Awaited<ReturnType<typeof loggedRange>> | null = null;
  let warning: string | null = null;
  if (via) {
    try {
      logged = await loggedRange(s, via, [...new Set(days.flatMap((d) => d.activities.map((a) => a.id)))], from, to);
    } catch (err) {
      warning = (err as Error).message;
    }
  }

  return {
    scope, from, to, connected: via !== null, via, warning,
    days: days.map((d) => ({
      date: d.date, capacityHours: d.capacityHours, meetingHours: d.meetingHours,
      availableHours: Math.max(0, d.capacityHours - d.meetingHours),
      loggedDayHours: logged ? logged.onDay(d.date) : null,
      items: d.activities.map((a) => {
        const already = logged ? logged.onIssue(d.date, a.id) : null;
        return {
          key: a.id, title: a.phaseName ?? a.title, project: a.epicSummary ?? a.projectName, url: a.url,
          plannedHours: a.hoursToday, remainingHours: a.remainingHours, loggedHours: already,
          proposedHours: Math.max(0, round((a.hoursToday ?? 0) - (already ?? 0))), overdue: a.overdue,
        };
      }),
    })),
  };
}

// ---------- logging ----------

/**
 * Writes the work logs, one per entry (through Tempo when connected); each entry may carry its own date
 * (week logging), otherwise `date` is used. Returns the outcome of each.
 */
export async function logWork(db: DatabaseSync, date: string, entries: { key: string; hours: number; comment?: string; date?: string }[]) {
  const s = settings(db);
  const viaTempo = tempoReady(s);
  if (!viaTempo && !jiraReady(s)) throw Object.assign(new Error('Jira API token not set (Settings → Jira)'), { status: 400 });
  const info = viaTempo ? await issueInfo(s, [...new Set(entries.map((e) => e.key))]) : null;

  const results: { key: string; date: string; hours: number; ok: boolean; error?: string; worklogId?: string }[] = [];
  const ins = db.prepare(`INSERT INTO worklog_entries (issue_key, work_date, seconds, comment, jira_worklog_id, ok, error)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const lower = db.prepare(`UPDATE deadlines SET remaining_hours = MAX(0, remaining_hours - ?), updated_at = datetime('now')
    WHERE id = ? AND remaining_hours IS NOT NULL`);

  for (const e of entries) {
    const day = e.date ?? date;
    const seconds = Math.round(e.hours * 3600);
    if (!(seconds > 0)) continue;
    const comment = e.comment?.trim() || null;
    try {
      let id: string | undefined;
      if (viaTempo) {
        const issue = info!.get(e.key);
        if (!issue) throw new Error(`${e.key} not found in Jira`);
        // as in Tempo's dialog, the remaining estimate goes down by the time spent
        const w = await tempo<{ tempoWorklogId: number }>(s, '/worklogs', {
          method: 'POST',
          body: {
            issueId: Number(issue.id), authorAccountId: s.accountId, startDate: day, startTime: '09:00:00',
            timeSpentSeconds: seconds, description: comment ?? `Working on issue ${e.key}`,
            ...(issue.remaining !== null ? { remainingEstimateSeconds: Math.max(0, issue.remaining - seconds) } : {}),
          },
        });
        id = `tempo:${w?.tempoWorklogId}`;
        if (issue.remaining !== null) issue.remaining = Math.max(0, issue.remaining - seconds);
      } else {
        const w = await jira<{ id: string }>(s, `/rest/api/3/issue/${encodeURIComponent(e.key)}/worklog?adjustEstimate=auto`, {
          method: 'POST',
          body: {
            timeSpentSeconds: seconds, started: started(day),
            ...(comment ? { comment: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: comment }] }] } } : {}),
          },
        });
        id = w?.id;
      }
      ins.run(e.key, day, seconds, comment, id ?? null, 1, null);
      lower.run(e.hours, e.key); // the dashboard follows right away; the next sync brings Jira's exact figure
      results.push({ key: e.key, date: day, hours: e.hours, ok: true, worklogId: id });
    } catch (err) {
      ins.run(e.key, day, seconds, comment, null, 0, (err as Error).message);
      results.push({ key: e.key, date: day, hours: e.hours, ok: false, error: (err as Error).message });
    }
  }
  return { date, via: viaTempo ? 'tempo' : 'jira', results, loggedHours: results.filter((r) => r.ok).reduce((n, r) => n + r.hours, 0) };
}

/** Jira "Planning End" (DDMD): moved together with the due date when it is set. */
const PLANNING_END = 'customfield_11906';

/**
 * Moves a phase's due date by `days` (±7 from the dashboard): Jira phases are changed in Jira first (personal API
 * token) — due date and, when set, Planning End, each by the same number of days starting from Jira's current value —
 * then locally so the dashboard follows right away; manual deadlines only locally. The start date is untouched.
 */
export async function shiftDueDate(db: DatabaseSync, id: string, days: number) {
  const row = db.prepare('SELECT source, due_date AS dueDate FROM deadlines WHERE id = ?').get(id) as
    { source: string; dueDate: string | null } | undefined;
  if (!row) throw Object.assign(new Error('Phase not found'), { status: 404 });
  let from = row.dueDate;
  let planningEnd: string | null = null;
  let warning: string | undefined;
  if (row.source === 'jira') {
    const s = settings(db);
    const key = encodeURIComponent(id);
    const issue = await jira<{ fields: Record<string, unknown> }>(s, `/rest/api/3/issue/${key}?fields=duedate,${PLANNING_END}`);
    const jDue = issue.fields['duedate'];
    const jEnd = issue.fields[PLANNING_END];
    if (typeof jDue === 'string' && jDue) from = jDue.slice(0, 10);
    if (!from) throw Object.assign(new Error('The phase has no due date'), { status: 400 });
    const fields: Record<string, string> = { duedate: addDays(from, days) };
    if (typeof jEnd === 'string' && jEnd) fields[PLANNING_END] = planningEnd = addDays(jEnd.slice(0, 10), days);
    try {
      await jira<null>(s, `/rest/api/3/issue/${key}`, { method: 'PUT', body: { fields } });
    } catch (err) {
      // Planning End not editable on this issue's screen: still move the due date
      if (!planningEnd || !/customfield_11906|Planning End/i.test((err as Error).message)) throw err;
      await jira<null>(s, `/rest/api/3/issue/${key}`, { method: 'PUT', body: { fields: { duedate: fields['duedate'] } } });
      warning = `Planning End not changed: ${(err as Error).message}`;
      planningEnd = null;
    }
  }
  if (!from) throw Object.assign(new Error('The phase has no due date'), { status: 400 });
  const dueDate = addDays(from, days);
  db.prepare(`UPDATE deadlines SET due_date = ?, updated_at = datetime('now') WHERE id = ?`).run(dueDate, id);
  return { id, from, dueDate, planningEnd, ...(warning ? { warning } : {}) };
}

// ---------- Completing a phase and starting the next one(s) ----------

const START_DATE = 'customfield_11738';
type JIssue = { key: string; fields: Record<string, unknown> & {
  summary?: string; parent?: { key: string }; status?: { name?: string; statusCategory?: { key?: string } } } };
type Transition = { id: string; name: string; to: { name: string; statusCategory: { key: string } } };
export interface PhaseRef { key: string; summary: string; startDate: string | null; status: string | null }

const ref = (i: JIssue): PhaseRef => ({
  key: i.key, summary: i.fields.summary ?? i.key, startDate: (i.fields[START_DATE] as string | null) ?? null,
  status: i.fields.status?.name ?? null,
});
const category = (i: JIssue) => i.fields.status?.statusCategory?.key ?? null;

/**
 * The phases "next in line" after `key`: among the epic's other open phases, those with the earliest start date after
 * this phase's start (all of them when they share that date). Only the ones still "to do" get started; the ones of that
 * group already in progress are reported, and later phases are left alone.
 */
async function nextInLine(s: Settings, key: string) {
  const self = await jira<JIssue>(s, `/rest/api/3/issue/${encodeURIComponent(key)}?fields=summary,status,parent,${START_DATE}`);
  const epic = self.fields.parent?.key ?? null;
  if (!epic) return { self, epic, nextStart: null, toStart: [] as JIssue[], running: [] as JIssue[] };
  const jql = encodeURIComponent(`parent = ${epic} AND statusCategory != Done`);
  const r = await jira<{ issues: JIssue[] }>(s, `/rest/api/3/search/jql?jql=${jql}&fields=summary,status,${START_DATE}&maxResults=100`);
  const myStart = (self.fields[START_DATE] as string | null) ?? null;
  const later = r.issues.filter((i) => {
    const st = i.fields[START_DATE] as string | null;
    return i.key !== key && !!st && (!myStart || st > myStart);
  });
  const nextStart = later.map((i) => i.fields[START_DATE] as string).sort()[0] ?? null;
  const group = later.filter((i) => i.fields[START_DATE] === nextStart);
  return { self, epic, nextStart, toStart: group.filter((i) => category(i) === 'new'), running: group.filter((i) => category(i) !== 'new') };
}

/** Transition to a status of the given category ("In Corso" rather than STANDBY / on hold for indeterminate). */
async function moveTo(s: Settings, key: string, cat: 'done' | 'indeterminate') {
  const k = encodeURIComponent(key);
  const { transitions } = await jira<{ transitions: Transition[] }>(s, `/rest/api/3/issue/${k}/transitions`);
  const fits = transitions.filter((t) => t.to.statusCategory.key === cat);
  const pick = cat === 'done'
    ? fits.find((t) => /complet|done|chius|closed|resolved/i.test(t.to.name)) ?? fits[0]
    : fits.find((t) => /in corso|in progress/i.test(t.to.name)) ?? fits.find((t) => !/standby|hold|block|sospes/i.test(t.to.name));
  if (!pick) throw new Error(`${key}: no transition to a "${cat === 'done' ? 'done' : 'in progress'}" status`);
  await jira<null>(s, `/rest/api/3/issue/${k}/transitions`, { method: 'POST', body: { transition: { id: pick.id } } });
  return pick.to.name;
}

const localRow = (db: DatabaseSync, id: string) =>
  db.prepare('SELECT source, title FROM deadlines WHERE id = ?').get(id) as { source: string; title: string } | undefined;

/** Dry run for the dashboard's confirmation: what "complete" would close and start. */
export async function completePreview(db: DatabaseSync, id: string) {
  const row = localRow(db, id);
  if (!row) throw Object.assign(new Error('Phase not found'), { status: 404 });
  if (row.source !== 'jira') return { id, summary: row.title, toStart: [] as PhaseRef[], running: [] as PhaseRef[], nextStart: null };
  const n = await nextInLine(settings(db), id);
  return { id, summary: n.self.fields.summary ?? id, nextStart: n.nextStart, toStart: n.toStart.map(ref), running: n.running.map(ref) };
}

/**
 * Completes a phase (Jira: transition to a "done" status) and starts the phase(s) next in line (transition to
 * "In Corso"), then mirrors both locally so the dashboard follows at once. Manual deadlines are only marked done.
 */
export async function completePhase(db: DatabaseSync, id: string) {
  const row = localRow(db, id);
  if (!row) throw Object.assign(new Error('Phase not found'), { status: 404 });
  if (row.source !== 'jira') {
    db.prepare(`UPDATE deadlines SET state = 'done', updated_at = datetime('now') WHERE id = ?`).run(id);
    return { id, status: 'done', started: [] as (PhaseRef & { ok: boolean; error?: string })[] };
  }
  const s = settings(db);
  const n = await nextInLine(s, id); // computed before closing, so the group is the one shown in the preview
  const status = await moveTo(s, id, 'done');
  db.prepare(`UPDATE deadlines SET state = 'done', status_name = ?, status_category = 'done', updated_at = datetime('now') WHERE id = ?`)
    .run(status, id);
  const setStarted = db.prepare(`UPDATE deadlines SET status_name = ?, status_category = 'indeterminate', updated_at = datetime('now') WHERE id = ?`);
  const started: (PhaseRef & { ok: boolean; error?: string })[] = [];
  for (const i of n.toStart) {
    try {
      const to = await moveTo(s, i.key, 'indeterminate');
      setStarted.run(to, i.key);
      started.push({ ...ref(i), status: to, ok: true });
    } catch (err) {
      started.push({ ...ref(i), ok: false, error: (err as Error).message });
    }
  }
  return { id, status, started };
}
