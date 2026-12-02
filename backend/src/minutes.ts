import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { Router } from 'express';
import { config } from './config.ts';
import { agentStatus, claudeBin, runClaude, type ClaudeRunState } from './agent.ts';
import { buildDay, dayMeetings, hms, isoLocal, type DayMeeting, type Discussion } from './voice-day.ts';
import { readDay } from './voice.ts';

/**
 * Meeting minutes: the voice recordings of the last days (see voice-day.ts) — those in an Outlook meeting and the
 * uncategorized ones (no meeting at that time), with the name / project / meeting / joins set by hand — and the minutes written
 * from them by the pjm-minutes skill ("Create minute"). The skill runs headless on a light model
 * (PJM_MINUTES_MODEL, default sonnet; PJM_MINUTES_EFFORT, default medium) and writes one run, two files:
 *   data/voice/minutes/<date>_<HHMMSS>-<HHMMSS>.input.md   transcript + calendar context (written here)
 *   data/voice/minutes/<date>_<HHMMSS>-<HHMMSS>.it.md      Italian minute  } written by the skill
 *   data/voice/minutes/<date>_<HHMMSS>-<HHMMSS>.en.md      English minute  }
 * Nothing goes to the ledger: the minute is a document, the secretary's "Riassumi" is what feeds the ledger.
 */

type Lang = 'it' | 'en';
export interface MinuteDoc { file: string; title: string; from: string; to: string; createdAt: string; body: string }
export interface MinuteRow {
  id: string; date: string; from: string; to: string; meeting: DayMeeting | null; lines: number; words: number;
  minutes: Record<Lang, MinuteDoc | null>;
  name: string | null; project: { id: string; name: string } | null; meetingSource: 'auto' | 'manual';
  /** Start times of the parts joined into this recording; start time of the recording before it (to join with). */
  joined: string[]; prevFrom: string | null;
}
export interface DayMeetingRef { id: string; subject: string; start: string; end: string }
interface MinuteJob extends ClaudeRunState {
  id: number; status: 'running' | 'ok' | 'error'; startedAt: string; finishedAt?: string;
  date: string; from: string; to: string; base: string; written: Lang[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d\d:\d\d:\d\d$/;
const FILE_RE = /^(\d{4}-\d{2}-\d{2})_(\d{6})-(\d{6})\.(it|en)\.md$/;
const model = () => process.env['PJM_MINUTES_MODEL'] || 'sonnet';
const effort = () => process.env['PJM_MINUTES_EFFORT'] || 'medium';
const minutesDir = () => path.join(config.voiceDir, 'minutes');
const rel = (p: string) => path.relative(config.root, p).replace(/\\/g, '/');
const colon = (s: string) => s.replace(/(\d\d)(\d\d)(\d\d)/, '$1:$2:$3');

// ---------- files ----------

function parseMinute(file: string): MinuteDoc | null {
  const fm = FILE_RE.exec(file);
  if (!fm) return null;
  const full = path.join(minutesDir(), file);
  const text = fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const title = /^title:\s*"?(.*?)"?\s*$/m.exec(m?.[1] ?? '')?.[1];
  return { file, title: title || file, from: colon(fm[2]!), to: colon(fm[3]!), createdAt: fs.statSync(full).mtime.toISOString(), body: (m?.[2] ?? text).trim() };
}

function dayMinutes(date: string): Record<Lang, MinuteDoc[]> {
  const out: Record<Lang, MinuteDoc[]> = { it: [], en: [] };
  if (!fs.existsSync(minutesDir())) return out;
  for (const f of fs.readdirSync(minutesDir())) {
    const lang = FILE_RE.exec(f);
    if (!f.startsWith(`${date}_`) || !lang) continue;
    const doc = parseMinute(f);
    if (doc) out[lang[4] as Lang].push(doc);
  }
  return out;
}

/** Days with a transcript (data/voice/<date>.md), newest first, within the last `days` days. */
function voiceDays(days: number): string[] {
  if (!fs.existsSync(config.voiceDir)) return [];
  const since = isoLocal(new Date(Date.now() - days * 864e5)).slice(0, 10);
  return fs.readdirSync(config.voiceDir).map((f) => /^(\d{4}-\d{2}-\d{2})\.md$/.exec(f)?.[1]).filter((d): d is string => !!d && d >= since)
    .sort().reverse();
}

export function listMinutes(db: DatabaseSync, days: number): { rows: MinuteRow[]; meetings: Record<string, DayMeetingRef[]> } {
  const rows: MinuteRow[] = [];
  const meetings: Record<string, DayMeetingRef[]> = {};
  const names = new Map((db.prepare('SELECT id, name FROM projects').all() as { id: string; name: string }[]).map((p) => [p.id, p.name]));
  for (const date of voiceDays(days)) {
    const docs = dayMinutes(date);
    const pick = (lang: Lang, from: string, to: string) =>
      docs[lang].filter((d) => d.from <= to && d.to >= from).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
    const ds = buildDay(db, date, false).discussions;
    meetings[date] = dayMeetings(db, date).map((m) => ({ id: m.id, subject: m.subject, start: m.start, end: m.end }));
    for (let i = ds.length - 1; i >= 0; i--) {
      const d = ds[i]!;
      rows.push({
        id: d.id, date, from: d.from, to: d.to, meeting: d.meeting, lines: d.lines.length, words: d.words,
        minutes: { it: pick('it', d.from, d.to), en: pick('en', d.from, d.to) },
        name: d.name, project: d.project ? { id: d.project, name: names.get(d.project) ?? d.project } : null,
        meetingSource: d.meetingSource, joined: d.joined, prevFrom: ds[i - 1]?.from ?? null,
      });
    }
  }
  return { rows, meetings };
}

// ---------- "Create minute": the pjm-minutes skill through Claude Code ----------

let seq = 0;
let current: { job: MinuteJob; child: ChildProcess } | null = null;
let last: MinuteJob | null = null;

const stepOf = (tool: string) => {
  const t = tool.toLowerCase();
  if (t === 'skill') return 'skill';
  if (t === 'read') return 'read';
  if (t === 'write' || t === 'edit') return 'write';
  return 'other';
};

function inputFile(db: DatabaseSync, date: string, from: string, to: string, d: Discussion, outIt: string, outEn: string): string {
  const lines = readDay(date).filter((l) => l.time >= from && l.time <= to);
  if (!lines.length) throw Object.assign(new Error('No transcript lines in that range'), { status: 404 });
  const m = d.meeting;
  const people = m ? m.attendees.slice(0, 30).join(', ') + (m.attendees.length > 30 ? ` (+${m.attendees.length - 30})` : '') : '';
  const proj = d.project ? (db.prepare('SELECT id, name FROM projects WHERE id = ?').get(d.project) as { id: string; name: string } | undefined) : undefined;
  return [
    '# Meeting minute input (written by the PJM aid app)', '',
    `date: ${date}`, `from: ${from}`, `to: ${to}`,
    `name: ${d.name ?? '-'}`,
    `meeting: ${m ? m.subject : '- (no calendar meeting: informal conversation, call or dictation)'}`,
    `scheduled: ${m ? `${hms(new Date(m.start)).slice(0, 5)}–${hms(new Date(m.end)).slice(0, 5)}` : '-'}`,
    `organizer: ${m ? `${m.organizerName ?? '-'}${m.isOrganizer ? ' (Sebastiano)' : ''}` : '-'}`,
    `attendees: ${people || '-'}`,
    `client: ${m?.client ?? '-'}`,
    `project (set by Sebastiano): ${proj ? `${proj.id} ${proj.name}` : '-'}`,
    `candidate projects: ${m?.projects.length ? m.projects.map((p) => `${p.id} ${p.name}`).join('; ') : '-'}`,
    `output it: ${outIt}`, `output en: ${outEn}`, '',
    `## Transcript (automatic, local Whisper; voices are mixed and unlabelled; ${lines.length} lines)`, '',
    ...lines.map((l) => `${l.time} ${l.text}`), '',
  ].join('\n');
}

export function startMinute(db: DatabaseSync, date: string, from: string, to: string): MinuteJob {
  if (!DATE_RE.test(date) || !TIME_RE.test(from) || !TIME_RE.test(to) || from > to) {
    throw Object.assign(new Error('date, from and to (HH:MM:SS) required'), { status: 400 });
  }
  if (current) throw Object.assign(new Error('A minute is already being written'), { status: 409 });
  if (!agentStatus().available) throw Object.assign(new Error(`Claude Code not found ("${claudeBin()} --version" failed)`), { status: 503 });
  const d = buildDay(db, date, false).discussions.find((x) => x.from <= to && x.to >= from);
  if (!d) throw Object.assign(new Error('No recording in that range'), { status: 404 });

  fs.mkdirSync(minutesDir(), { recursive: true });
  const base = `${date}_${from.replace(/:/g, '')}-${to.replace(/:/g, '')}`;
  const outIt = rel(path.join(minutesDir(), `${base}.it.md`));
  const outEn = rel(path.join(minutesDir(), `${base}.en.md`));
  const input = rel(path.join(minutesDir(), `${base}.input.md`));
  fs.writeFileSync(path.join(config.root, input), inputFile(db, date, from, to, d, outIt, outEn), 'utf8');

  const startedAt = new Date().toISOString();
  const job: MinuteJob = { id: ++seq, status: 'running', startedAt, date, from, to, base, written: [], steps: [], denials: [] };
  const prompt = `Run the pjm-minutes skill (you are invoked headless by the PJM aid app in its repo folder, nobody can answer questions). `
    + `Input file: ${input}. Write the Italian minute to ${outIt} and the English minute to ${outEn}. Final message: one line.`;
  const child = runClaude(job, prompt, stepOf, () => {
    job.finishedAt = new Date().toISOString();
    const t = Date.parse(startedAt) - 1000;
    job.written = (['it', 'en'] as Lang[]).filter((l) => {
      const f = path.join(config.root, l === 'it' ? outIt : outEn);
      return fs.existsSync(f) && fs.statSync(f).mtimeMs >= t;
    });
    if (!job.error && job.written.length < 2) job.error = `Minute not written (${job.written.join(', ') || 'no files'})`;
    job.status = job.error ? 'error' : 'ok';
    last = job;
    current = null;
  }, ['--model', model(), '--effort', effort()]);
  current = { job, child };
  return job;
}

export const minuteJob = () => current?.job ?? last;

// ---------- API (/api/minutes) ----------

export function minutesRouter(db: DatabaseSync): Router {
  const r = Router();
  r.get('/', (req, res) => {
    const days = Math.max(1, Math.min(365, Number(req.query['days']) || 30));
    res.json({ ...listMinutes(db, days), job: minuteJob(), model: model(), effort: effort() });
  });
  r.get('/job', (_req, res) => res.json(minuteJob()));
  r.post('/', (req, res) => {
    const b = (req.body ?? {}) as { date?: string; from?: string; to?: string };
    try {
      res.status(202).json(startMinute(db, String(b.date), String(b.from), String(b.to)));
    } catch (err) {
      const e = err as Error & { status?: number };
      res.status(e.status ?? 500).json({ error: e.message });
    }
  });
  return r;
}
