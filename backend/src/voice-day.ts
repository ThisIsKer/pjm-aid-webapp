import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Router } from 'express';
import { config } from './config.ts';
import { readDay, onLineAppended, onListeningStopped, transcriptionsPending, type VoiceLine } from './voice.ts';
import { appLang, queueSecretary, startSecretary } from './secretary.ts';

/**
 * The voice day: transcript lines grouped into discussions and matched with the Outlook meetings of that day
 * (calendar_events, synced by pjm-sync), plus the summaries written by the "Riassumi" button.
 *
 * - A line belongs to the meeting whose time it falls in (5 min before the start to 10 min after the end; with
 *   overlapping meetings, the one that started last). Consecutive lines of the same meeting form one discussion;
 *   lines outside meetings are split where speech pauses for more than 5 minutes.
 * - data/voice/<date>.context.json keeps those discussions with their meeting, so `ledger.mjs voice` can print a
 *   header with the calendar context before each discussion (the secretary uses it to assign projects).
 * - data/voice/<date>.labels.json keeps what Sebastiano set by hand on the Minutes page (keyed by the discussion's
 *   start time): a name, a project, a meeting chosen in place of the automatic match ('none' = no meeting), and the
 *   discussions joined to the one before them (`joins`).
 * - "Riassumi" starts a secretary run (mode summary, references/summary.md) that writes
 *   data/voice/summaries/<date>_<HHMMSS>-<HHMMSS>.md, a copy in the project's personal folder, and the ledger items.
 */

export interface DayMeeting {
  id: string; subject: string; start: string; end: string; organizerName: string | null; attendees: string[];
  webLink: string | null; isOrganizer: boolean; client: string | null; projects: { id: string; name: string }[];
}
export interface SummaryInfo {
  file: string; title: string; from: string; to: string; project: string | null; note: string | null; createdAt: string; body: string;
}
export interface Discussion {
  id: string; from: string; to: string; fromIso: string; toIso: string; meeting: DayMeeting | null;
  lines: VoiceLine[]; words: number; summary: SummaryInfo | null;
  /** Set by hand (labels file): name, project id, whether the meeting was chosen by hand, start times of the joined parts. */
  name: string | null; project: string | null; meetingSource: 'auto' | 'manual'; joined: string[];
}
export interface DayLabel { name?: string | null; project?: string | null; meetingId?: string | null }
export interface DayLabels { labels: Record<string, DayLabel>; joins: string[] }

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d\d:\d\d:\d\d$/;
const GAP_MS = 5 * 60_000;
const BEFORE_MS = 5 * 60_000;
const AFTER_MS = 10 * 60_000;
/** Client names that are also common words: matched only against attendee e-mail domains, not the subject. */
const COMMON_WORDS = new Set(['tecnica']);
const OWN_DOMAINS = /(ddmsolutions|ddmtechnology|archivagroup)\./i;

const summariesDir = () => path.join(config.voiceDir, 'summaries');
const pad = (n: number) => String(n).padStart(2, '0');
const lineDate = (date: string, time: string) => new Date(`${date}T${time}`); // local time

/** ISO 8601 with the local offset (what ledger.mjs and the skill use). */
export function isoLocal(d: Date): string {
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    + `${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}
export const hms = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

// ---------- calendar ----------

export function dayMeetings(db: DatabaseSync, date: string): DayMeeting[] {
  const from = new Date(`${date}T00:00:00`);
  const to = new Date(from.getTime() + 864e5);
  const rows = db.prepare(`SELECT * FROM calendar_events WHERE start_at < ? AND end_at > ? AND is_cancelled = 0 AND is_all_day = 0
    AND COALESCE(show_as, '') <> 'free' ORDER BY start_at`).all(to.toISOString(), from.toISOString()) as Record<string, any>[];
  const projects = db.prepare(`SELECT id, name, client FROM projects WHERE active = 1`).all() as { id: string; name: string; client: string | null }[];
  const tokens = new Map<string, { client: string; projects: { id: string; name: string }[] }>();
  for (const p of projects) {
    const client = p.client || p.name;
    const token = client.toLowerCase().split(/[^a-z0-9àèéìòù]+/).find((t) => t.length >= 3);
    if (!token) continue;
    const e = tokens.get(token) ?? { client, projects: [] };
    e.projects.push({ id: p.id, name: p.name });
    tokens.set(token, e);
  }
  return rows.map((r) => {
    const attendees = JSON.parse(r['attendees'] || '[]') as string[];
    const people = [...attendees, r['organizer'] ?? ''];
    const domains = people.filter((a) => a.includes('@') && !OWN_DOMAINS.test(a)).map((a) => a.split('@')[1]!.toLowerCase()).join(' ');
    const subject = String(r['subject']).toLowerCase();
    const hit = [...tokens.entries()].find(([t]) => {
      const re = new RegExp(`(^|[^a-z0-9])${t}`);
      return re.test(domains) || (!COMMON_WORDS.has(t) && re.test(subject));
    });
    return {
      id: r['id'], subject: r['subject'], start: r['start_at'], end: r['end_at'], organizerName: r['organizer_name'] ?? r['organizer'] ?? null,
      attendees, webLink: r['web_link'] ?? null, isOrganizer: !!r['is_organizer'],
      client: hit?.[1].client ?? null, projects: hit?.[1].projects ?? [],
    };
  });
}

function meetingAt(meetings: DayMeeting[], t: number): DayMeeting | null {
  const within = meetings.filter((m) => t >= Date.parse(m.start) && t <= Date.parse(m.end));
  const padded = within.length ? within : meetings.filter((m) => t >= Date.parse(m.start) - BEFORE_MS && t <= Date.parse(m.end) + AFTER_MS);
  return padded.sort((a, b) => Date.parse(b.start) - Date.parse(a.start))[0] ?? null;
}

// ---------- summaries ----------

function parseSummary(file: string): SummaryInfo | null {
  const text = fs.readFileSync(path.join(summariesDir(), file), 'utf8').replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const meta: Record<string, string> = {};
  for (const line of (m?.[1] ?? '').split(/\r?\n/)) {
    const kv = /^([a-zA-Z]+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]!] = kv[2]!.trim().replace(/^"(.*)"$/, '$1');
  }
  const fm = /_(\d{6})-(\d{6})\.md$/.exec(file);
  const t = (s: string | undefined) => (s && TIME_RE.test(s) ? s : null);
  const from = t(meta['from']) ?? (fm ? fm[1]!.replace(/(\d\d)(\d\d)(\d\d)/, '$1:$2:$3') : null);
  const to = t(meta['to']) ?? (fm ? fm[2]!.replace(/(\d\d)(\d\d)(\d\d)/, '$1:$2:$3') : null);
  if (!from || !to) return null;
  const clean = (s: string | undefined) => (s && s !== '-' ? s : null);
  return {
    file, title: meta['title'] || file, from, to, project: clean(meta['project']), note: clean(meta['note']),
    createdAt: fs.statSync(path.join(summariesDir(), file)).mtime.toISOString(), body: (m?.[2] ?? text).trim(),
  };
}

export function daySummaries(date: string): SummaryInfo[] {
  if (!DATE_RE.test(date) || !fs.existsSync(summariesDir())) return [];
  return fs.readdirSync(summariesDir()).filter((f) => f.startsWith(`${date}_`) && f.endsWith('.md'))
    .map(parseSummary).filter((s): s is SummaryInfo => !!s).sort((a, b) => a.from.localeCompare(b.from));
}

// ---------- labels (names, projects, meetings and joins set by hand) ----------

const labelsFile = (date: string) => path.join(config.voiceDir, `${date}.labels.json`);

export function readLabels(date: string): DayLabels {
  try {
    const j = JSON.parse(fs.readFileSync(labelsFile(date), 'utf8')) as Partial<DayLabels>;
    return { labels: j.labels && typeof j.labels === 'object' ? j.labels : {}, joins: Array.isArray(j.joins) ? j.joins.filter((x) => TIME_RE.test(x)) : [] };
  } catch {
    return { labels: {}, joins: [] };
  }
}

function writeLabels(date: string, l: DayLabels) {
  for (const [k, v] of Object.entries(l.labels)) if (!v.name && !v.project && !v.meetingId) delete l.labels[k];
  l.joins = [...new Set(l.joins)].sort();
  fs.mkdirSync(config.voiceDir, { recursive: true });
  fs.writeFileSync(labelsFile(date), JSON.stringify(l, null, 1), 'utf8');
}

const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });

/** Name / project / meeting of the discussion starting at `from`. undefined = unchanged; null or '' = cleared (meeting: automatic). */
export function setLabel(db: DatabaseSync, date: string, from: string, patch: DayLabel) {
  if (!DATE_RE.test(date) || !TIME_RE.test(from)) throw bad('date and from (HH:MM:SS) required');
  const day = buildDay(db, date, false);
  if (!day.discussions.some((d) => d.from === from)) throw bad('No recording starts at that time', 404);
  const l = readLabels(date);
  const cur = { ...(l.labels[from] ?? {}) };
  if (patch.name !== undefined) cur.name = patch.name?.trim().slice(0, 200) || null;
  if (patch.project !== undefined) {
    if (patch.project && !db.prepare('SELECT 1 FROM projects WHERE id = ?').get(patch.project)) throw bad('Unknown project');
    cur.project = patch.project || null;
  }
  if (patch.meetingId !== undefined) {
    if (patch.meetingId && patch.meetingId !== 'none' && !dayMeetings(db, date).some((m) => m.id === patch.meetingId)) throw bad('Unknown meeting for that day');
    cur.meetingId = patch.meetingId || null;
  }
  l.labels[from] = cur;
  writeLabels(date, l);
  return buildDay(db, date);
}

/** Joins the discussion starting at `from` to the one before it (join = true), or splits a joined part off again. */
export function setJoin(db: DatabaseSync, date: string, from: string, join: boolean) {
  if (!DATE_RE.test(date) || !TIME_RE.test(from)) throw bad('date and from (HH:MM:SS) required');
  const l = readLabels(date);
  if (join) {
    const ds = buildDay(db, date, false).discussions;
    const i = ds.findIndex((d) => d.from === from);
    if (i < 1) throw bad('No earlier recording to join', 404);
    l.joins.push(from);
    // the joined part's label moves to the whole when the earlier one has none
    const prev = ds[i - 1]!.from;
    if (l.labels[from] && !l.labels[prev]) l.labels[prev] = l.labels[from]!;
    delete l.labels[from];
  } else {
    if (!l.joins.includes(from)) throw bad('That recording is not joined', 404);
    l.joins = l.joins.filter((x) => x !== from);
  }
  writeLabels(date, l);
  return buildDay(db, date);
}

// ---------- the day ----------

/** writeCtx = false: read-only (the minutes list scans many days and must not rewrite their context files). */
export function buildDay(db: DatabaseSync, date: string, writeCtx = true) {
  const lines = readDay(date);
  const meetings = dayMeetings(db, date);
  const summaries = daySummaries(date);
  const raw: Discussion[] = [];
  let cur: Discussion | null = null;
  let lastT = 0;
  for (const l of lines) {
    const t = lineDate(date, l.time).getTime();
    const m = meetingAt(meetings, t);
    const same = cur && (cur.meeting?.id ?? null) === (m?.id ?? null) && (m || t - lastT <= GAP_MS);
    if (!same) {
      cur = { id: `${date}_${l.time.replace(/:/g, '')}`, from: l.time, to: l.time, fromIso: '', toIso: '', meeting: m, lines: [], words: 0, summary: null,
        name: null, project: null, meetingSource: 'auto', joined: [] };
      raw.push(cur);
    }
    cur!.lines.push(l);
    cur!.to = l.time;
    cur!.words += l.text.split(/\s+/).length;
    lastT = t;
  }
  // joins set by hand: a part takes the place of nothing, it extends the discussion before it
  const labels = readLabels(date);
  const discussions: Discussion[] = [];
  for (const d of raw) {
    const prev = discussions.at(-1);
    if (prev && labels.joins.includes(d.from)) {
      prev.lines.push(...d.lines);
      prev.to = d.to;
      prev.words += d.words;
      prev.meeting ??= d.meeting;
      prev.joined.push(d.from);
    } else discussions.push(d);
  }
  for (const d of discussions) {
    const lb = labels.labels[d.from];
    if (lb) {
      d.name = lb.name || null;
      d.project = lb.project || null;
      if (lb.meetingId) {
        d.meeting = lb.meetingId === 'none' ? null : meetings.find((m) => m.id === lb.meetingId) ?? d.meeting;
        d.meetingSource = 'manual';
      }
    }
    d.fromIso = isoLocal(lineDate(date, d.from));
    d.toIso = isoLocal(lineDate(date, d.to));
    // newest summary whose range overlaps the discussion
    d.summary = summaries.filter((s) => s.from <= d.to && s.to >= d.from).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
  }
  const recorded = new Set(discussions.map((d) => d.meeting?.id).filter(Boolean));
  if (writeCtx) writeContext(date, discussions);
  return {
    date, discussions,
    meetingsWithoutAudio: meetings.filter((m) => !recorded.has(m.id)),
    calendarSynced: meetings.length > 0 || !!db.prepare('SELECT 1 FROM calendar_events LIMIT 1').get(),
  };
}

/** data/voice/<date>.context.json — read by `ledger.mjs voice` to print the calendar context of each discussion. */
function writeContext(date: string, discussions: Discussion[]) {
  if (!discussions.length) return;
  const ctx = {
    date, generatedAt: isoLocal(new Date()),
    discussions: discussions.map((d) => ({
      from: d.from, to: d.to, name: d.name, project: d.project,
      meeting: d.meeting && {
        subject: d.meeting.subject, start: hms(new Date(d.meeting.start)), end: hms(new Date(d.meeting.end)),
        organizer: d.meeting.organizerName, attendees: d.meeting.attendees.length,
        client: d.meeting.client, projects: d.meeting.projects.map((p) => p.id),
      },
    })),
  };
  try {
    fs.mkdirSync(config.voiceDir, { recursive: true });
    fs.writeFileSync(path.join(config.voiceDir, `${date}.context.json`), JSON.stringify(ctx, null, 1), 'utf8');
  } catch (err) {
    console.error('[voice] context file:', (err as Error).message);
  }
}

// ---------- "Riassumi" ----------

export function startSummary(db: DatabaseSync, date: string, from: string, to: string, lang: 'it' | 'en') {
  return startSecretary(db, 'summary', lang, summaryTask(db, date, from, to, lang));
}

/** The secretary request for the summary of [from, to] on `date` (window, calendar context, output file). */
function summaryTask(db: DatabaseSync, date: string, from: string, to: string, lang: 'it' | 'en'): string {
  if (!DATE_RE.test(date) || !TIME_RE.test(from) || !TIME_RE.test(to) || from > to) {
    throw Object.assign(new Error('date, from and to (HH:MM:SS) required'), { status: 400 });
  }
  const day = buildDay(db, date);
  const d = day.discussions.find((x) => x.from <= to && x.to >= from);
  const lines = readDay(date).filter((l) => l.time >= from && l.time <= to);
  if (!lines.length) throw Object.assign(new Error('No transcript lines in that range'), { status: 404 });
  fs.mkdirSync(summariesDir(), { recursive: true });
  const out = path.relative(config.root, path.join(summariesDir(), `${date}_${from.replace(/:/g, '')}-${to.replace(/:/g, '')}.md`)).replace(/\\/g, '/');
  const m = d?.meeting;
  const label = d?.name || d?.project ? ` Set by Sebastiano: ${d.name ? `name "${d.name}"` : ''}${d.name && d.project ? ', ' : ''}${d.project ? `project ${d.project}` : ''}.` : '';
  const people = m ? m.attendees.slice(0, 20).join(', ') + (m.attendees.length > 20 ? ` (+${m.attendees.length - 20})` : '') : '';
  const calendar = m
    ? `Calendar: meeting "${m.subject}", ${hms(new Date(m.start)).slice(0, 5)}–${hms(new Date(m.end)).slice(0, 5)}, organizer ${m.organizerName ?? '?'}`
      + `${people ? `, attendees: ${people}` : ''}. Candidate projects: ${m.projects.length ? m.projects.map((p) => `${p.id} ${p.name}`).join('; ') : 'none matched (decide from the content)'}.`
    : 'Calendar: no meeting at that time (an informal conversation, a call or dictation).';
  const task = `secretary summary as in references/summary.md. Discussion of ${date}, from ${isoLocal(lineDate(date, from))} `
    + `to ${isoLocal(lineDate(date, to))} (${lines.length} transcript lines). ${calendar}${label} Output file: ${out}. `
    + `Summary language: ${lang === 'en' ? 'English' : 'Italian'}.`;
  return task;
}

// ---------- automatic summaries: every discussion of a recording, when the recording stops ----------

const MIN_WORDS = 30; // a few stray words (a cough taken for speech) are not worth a run
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function summarizeRecording(db: DatabaseSync, start: Date, stop: Date) {
  // the last sentences may still be in Whisper (it is given up to 60 s after the stop)
  await sleep(3000);
  for (let i = 0; i < 45 && transcriptionsPending(); i++) await sleep(2000);
  const date = isoLocal(start).slice(0, 10);
  const from = hms(start);
  const to = isoLocal(stop).slice(0, 10) === date ? hms(stop) : '23:59:59';
  const lang = appLang(db);
  // the discussions the recording touched, whole (a meeting recorded in two parts gets one summary of both)
  for (const d of buildDay(db, date).discussions.filter((x) => x.from <= to && x.to >= from)) {
    if (d.words < MIN_WORDS || (d.summary && d.summary.to >= d.to)) continue;
    try {
      const r = queueSecretary(db, 'summary', lang, summaryTask(db, date, d.from, d.to, lang), `summary ${date} ${d.from}`);
      console.log(`[voice] summary of ${date} ${d.from}–${d.to}: ${r}`);
    } catch (err) {
      console.error(`[voice] summary of ${date} ${d.from} not started:`, (err as Error).message);
    }
  }
}

export function startAutoSummaries(db: DatabaseSync) {
  onListeningStopped((start, stop) => { summarizeRecording(db, start, stop).catch((err) => console.error('[voice] summary:', (err as Error).message)); });
}

// ---------- API (/api/voice) ----------

export function voiceDayRouter(db: DatabaseSync): Router {
  const r = Router();
  // keep the context file current while listening (debounced: lines arrive every few seconds)
  let timer: NodeJS.Timeout | undefined;
  onLineAppended((date) => {
    clearTimeout(timer);
    timer = setTimeout(() => { try { buildDay(db, date); } catch (err) { console.error('[voice]', (err as Error).message); } }, 10_000);
  });

  r.get('/day', (req, res) => {
    const q = req.query['date'];
    const date = typeof q === 'string' && DATE_RE.test(q) ? q : isoLocal(new Date()).slice(0, 10);
    res.json(buildDay(db, date));
  });

  const send = (res: import('express').Response, fn: () => unknown) => {
    try {
      res.json(fn());
    } catch (err) {
      const e = err as Error & { status?: number };
      res.status(e.status ?? 500).json({ error: e.message });
    }
  };
  /** Name, project and meeting of a recording (Minutes page). */
  r.put('/label', (req, res) => {
    const b = (req.body ?? {}) as { date?: string; from?: string } & DayLabel;
    const str = (v: unknown) => (v === undefined ? undefined : typeof v === 'string' ? v : null);
    send(res, () => setLabel(db, String(b.date), String(b.from), { name: str(b.name), project: str(b.project), meetingId: str(b.meetingId) }));
  });
  /** Join a recording to the one before it, or split it off again. */
  r.post('/join', (req, res) => {
    const b = (req.body ?? {}) as { date?: string; from?: string; join?: boolean };
    send(res, () => setJoin(db, String(b.date), String(b.from), b.join !== false));
  });

  r.post('/summaries', (req, res) => {
    const b = (req.body ?? {}) as { date?: string; from?: string; to?: string; lang?: string };
    try {
      res.status(202).json(startSummary(db, String(b.date), String(b.from), String(b.to), b.lang === 'en' ? 'en' : 'it'));
    } catch (err) {
      const e = err as Error & { status?: number };
      res.status(e.status ?? 500).json({ error: e.message });
    }
  });

  return r;
}
