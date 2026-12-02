import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Router } from 'express';
import { config } from './config.ts';
import { readDay, onLineAppended, type VoiceLine } from './voice.ts';
import { startSecretary } from './secretary.ts';

/**
 * The voice day: transcript lines grouped into discussions and matched with the Outlook meetings of that day
 * (calendar_events, synced by pjm-sync), plus the summaries written by the "Riassumi" button.
 *
 * - A line belongs to the meeting whose time it falls in (5 min before the start to 10 min after the end; with
 *   overlapping meetings, the one that started last). Consecutive lines of the same meeting form one discussion;
 *   lines outside meetings are split where speech pauses for more than 5 minutes.
 * - data/voice/<date>.context.json keeps those discussions with their meeting, so `ledger.mjs voice` can print a
 *   header with the calendar context before each discussion (the secretary uses it to assign projects).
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
}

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

// ---------- the day ----------

/** writeCtx = false: read-only (the minutes list scans many days and must not rewrite their context files). */
export function buildDay(db: DatabaseSync, date: string, writeCtx = true) {
  const lines = readDay(date);
  const meetings = dayMeetings(db, date);
  const summaries = daySummaries(date);
  const discussions: Discussion[] = [];
  let cur: Discussion | null = null;
  let lastT = 0;
  for (const l of lines) {
    const t = lineDate(date, l.time).getTime();
    const m = meetingAt(meetings, t);
    const same = cur && (cur.meeting?.id ?? null) === (m?.id ?? null) && (m || t - lastT <= GAP_MS);
    if (!same) {
      cur = { id: `${date}_${l.time.replace(/:/g, '')}`, from: l.time, to: l.time, fromIso: '', toIso: '', meeting: m, lines: [], words: 0, summary: null };
      discussions.push(cur);
    }
    cur!.lines.push(l);
    cur!.to = l.time;
    cur!.words += l.text.split(/\s+/).length;
    lastT = t;
  }
  for (const d of discussions) {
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
      from: d.from, to: d.to,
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
  const people = m ? m.attendees.slice(0, 20).join(', ') + (m.attendees.length > 20 ? ` (+${m.attendees.length - 20})` : '') : '';
  const calendar = m
    ? `Calendar: meeting "${m.subject}", ${hms(new Date(m.start)).slice(0, 5)}–${hms(new Date(m.end)).slice(0, 5)}, organizer ${m.organizerName ?? '?'}`
      + `${people ? `, attendees: ${people}` : ''}. Candidate projects: ${m.projects.length ? m.projects.map((p) => `${p.id} ${p.name}`).join('; ') : 'none matched (decide from the content)'}.`
    : 'Calendar: no meeting at that time (an informal conversation, a call or dictation).';
  const task = `secretary summary as in references/summary.md. Discussion of ${date}, from ${isoLocal(lineDate(date, from))} `
    + `to ${isoLocal(lineDate(date, to))} (${lines.length} transcript lines). ${calendar} Output file: ${out}. `
    + `Summary language: ${lang === 'en' ? 'English' : 'Italian'}.`;
  return startSecretary(db, 'summary', lang, task);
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
