import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { Router } from 'express';
import { config } from './config.ts';
import { agentStatus, claudeBin, runClaude, type ClaudeRunState } from './agent.ts';
import { transaction } from './db.ts';
import { addDays, isoToday } from './flags.ts';
import { applyCalendar, type SnapshotV2 } from './snapshot.ts';

/**
 * Calendar sync: this week's Outlook calendar only, through the light pjm-calendar skill (Claude Code headless on
 * PJM_CALENDAR_MODEL, default sonnet; PJM_CALENDAR_EFFORT, default medium). Manual ("Sync calendar") or automatic
 * every 15 minutes when switched on in Settings (app_settings 'calendar.auto', off by default).
 * The skill writes data/inbox/calendar.json (calendar section only); it is imported here and never recorded as a
 * sync run, so it doesn't move the mail window, "last sync" or the daily auto-sync of the full pjm-sync.
 */

export const INTERVAL_MIN = 15;
const model = () => process.env['PJM_CALENDAR_MODEL'] || 'sonnet';
const effort = () => process.env['PJM_CALENDAR_EFFORT'] || 'medium';
const rel = (p: string) => path.relative(config.root, p).replace(/\\/g, '/');

interface CalendarJob extends ClaudeRunState {
  id: number; origin: 'manual' | 'auto'; status: 'running' | 'ok' | 'error'; startedAt: string; finishedAt?: string;
  from: string; to: string; events?: number;
}

// ---------- settings ----------

const getSetting = (db: DatabaseSync, key: string) =>
  (db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
const setSetting = (db: DatabaseSync, key: string, value: string) =>
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

export const calendarAutoEnabled = (db: DatabaseSync) => getSetting(db, 'calendar.auto') === '1';

/** The calendar week: Monday → next Monday (exclusive); on Saturday and Sunday, the coming week. */
export function weekRange(today = isoToday()): { from: string; to: string } {
  const dow = new Date(`${today}T12:00:00`).getDay(); // 0 = Sunday
  const from = dow === 6 ? addDays(today, 2) : dow === 0 ? addDays(today, 1) : addDays(today, 1 - dow);
  return { from, to: addDays(from, 7) };
}

// ---------- import of data/inbox/calendar.json ----------

/** Imports the calendar-only snapshot if it is new (hash kept in app_settings). Returns the number of events or null. */
export function importCalendarIfPresent(db: DatabaseSync, file = config.calendarFile): number | null {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) return null;
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  if (getSetting(db, 'calendar.lastHash') === hash) return null;
  const snap = JSON.parse(raw) as SnapshotV2;
  if (snap.schemaVersion !== 2 || !snap.calendar?.from || !snap.calendar.to || !Array.isArray(snap.calendar.events)) {
    throw new Error('calendar.json: expected a schema v2 snapshot with a calendar section');
  }
  // Only the calendar is taken from this file, whatever else it holds.
  const n = transaction(db, () => {
    const count = applyCalendar(db, snap.calendar!);
    setSetting(db, 'calendar.lastHash', hash);
    setSetting(db, 'calendar.lastSyncAt', snap.generatedAt || new Date().toISOString());
    return count;
  });
  console.log(`[calendar] Imported ${n} event(s) ${snap.calendar.from} → ${snap.calendar.to}`);
  return n;
}

// ---------- the pjm-calendar run ----------

let seq = 0;
let current: { job: CalendarJob; child: ChildProcess } | null = null;
let last: CalendarJob | null = null;
let lastAttempt = 0;

const stepOf = (tool: string) => {
  const t = tool.toLowerCase();
  if (t === 'skill') return 'skill';
  if (t.includes('calendar')) return 'calendar';
  if (t === 'bash' || t === 'powershell') return 'build';
  if (t === 'write' || t === 'edit') return 'write';
  if (t === 'read' || t === 'toolsearch') return 'read';
  return tool;
};

export function startCalendarSync(db: DatabaseSync, origin: 'manual' | 'auto' = 'manual'): CalendarJob {
  if (current) throw Object.assign(new Error('A calendar sync is already running'), { status: 409 });
  if (agentStatus().running) throw Object.assign(new Error('A full sync (with the calendar) is already running'), { status: 409 });
  if (!agentStatus().available) throw Object.assign(new Error(`Claude Code not found ("${claudeBin()} --version" failed)`), { status: 503 });

  lastAttempt = Date.now();
  const { from, to } = weekRange();
  const startedAt = new Date().toISOString();
  const work = `data/work/cal-${startedAt.replace(/[-:]/g, '').slice(0, 15)}/`;
  const out = rel(config.calendarFile);
  const job: CalendarJob = { id: ++seq, origin, status: 'running', startedAt, from, to, steps: [], denials: [] };
  const prompt = `Run the pjm-calendar skill (you are invoked headless by the PJM aid app in its repo folder, nobody can answer questions). `
    + `Range: from ${from} to ${to} (exclusive). Working folder: ${work}. Output: ${out}. Final message: one line.`;
  const child = runClaude(job, prompt, stepOf, () => {
    job.finishedAt = new Date().toISOString();
    try {
      const fresh = fs.existsSync(config.calendarFile) && fs.statSync(config.calendarFile).mtimeMs >= Date.parse(startedAt) - 1000;
      if (fresh) {
        importCalendarIfPresent(db); // usually already done by the inbox watcher
        const snap = JSON.parse(fs.readFileSync(config.calendarFile, 'utf8')) as SnapshotV2;
        job.events = snap.calendar?.events.length ?? 0;
      } else if (!job.error) job.error = 'Calendar not written';
    } catch (err) {
      job.error ??= (err as Error).message;
    }
    job.status = job.error ? 'error' : 'ok';
    if (job.error) console.error('[calendar] sync failed:', job.error);
    last = job;
    current = null;
  }, ['--model', model(), '--effort', effort()]);
  current = { job, child };
  return job;
}

export const calendarJob = () => current?.job ?? last;

/** Every minute: when the automatic sync is on, start a run once 15 minutes have passed since the last attempt. */
export function startCalendarScheduler(db: DatabaseSync) {
  lastAttempt = Date.now() - (INTERVAL_MIN - 2) * 60_000; // first automatic run ~2 minutes after start
  setInterval(() => {
    if (!calendarAutoEnabled(db) || current || Date.now() - lastAttempt < INTERVAL_MIN * 60_000) return;
    try {
      startCalendarSync(db, 'auto');
    } catch (err) {
      lastAttempt = Date.now(); // full sync running / Claude missing: try again at the next slot
      if ((err as { status?: number }).status !== 409) console.error('[calendar]', (err as Error).message);
    }
  }, 60_000).unref();
}

function state(db: DatabaseSync) {
  const auto = calendarAutoEnabled(db);
  return {
    enabled: auto, intervalMin: INTERVAL_MIN, range: weekRange(), model: model(), effort: effort(),
    lastSyncAt: getSetting(db, 'calendar.lastSyncAt'), job: calendarJob(),
    nextRunAt: auto && !current ? new Date(lastAttempt + INTERVAL_MIN * 60_000).toISOString() : null,
  };
}

// ---------- API (/api/calendar-sync) ----------

export function calendarSyncRouter(db: DatabaseSync): Router {
  const r = Router();
  r.get('/', (_req, res) => res.json(state(db)));
  r.put('/', (req, res) => {
    const on = (req.body as { enabled?: boolean }).enabled === true;
    setSetting(db, 'calendar.auto', on ? '1' : '0');
    // Switching on syncs right away; the next runs follow every 15 minutes.
    if (on && !current) {
      try { startCalendarSync(db, 'auto'); } catch { /* shown by the next state */ }
    }
    res.json(state(db));
  });
  r.post('/run', (_req, res) => {
    try {
      res.status(202).json(startCalendarSync(db, 'manual'));
    } catch (err) {
      const e = err as Error & { status?: number };
      res.status(e.status ?? 500).json({ error: e.message });
    }
  });
  return r;
}
