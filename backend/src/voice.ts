import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import express, { Router, type Request, type Response } from 'express';
import { config } from './config.ts';
import { rememberLang } from './secretary.ts';

/**
 * Voice listening for the secretary. The browser captures the microphone only while listening is on, cuts the
 * audio into speech segments and posts them here as 16 kHz WAV; this module passes them to a local whisper.cpp
 * server (started when listening is switched on, stopped when it is switched off) and appends the text to
 * data/voice/YYYY-MM-DD.md. Audio is never written to disk. The pjm-secretary skill reads the text through
 * `ledger.mjs voice`.
 *
 * Listening always starts off when the backend starts, and switches itself off when the page has sent nothing for
 * a few minutes (tab closed, PC asleep).
 */

export interface VoiceSettings {
  /** The feature is offered in the app (mic button, Secretary tab). Listening itself is a separate switch. */
  enabled: boolean;
  /** Whisper language: auto, it, en, fr… */
  language: string;
  /** whisper.cpp server executable; empty = tools/whisper/bin/whisper-server.exe */
  exe: string;
  /** ggml model file; empty = the newest .bin in tools/whisper/models */
  model: string;
  threads: number;
  /** An already running whisper.cpp server (http://host:port); when set, nothing is started here. */
  url: string;
  /** Start listening automatically this many minutes before each Outlook meeting (the app must be open in the browser). */
  autoStart: boolean;
  autoStartMinutes: number;
  /** Stop listening after this many minutes without speech (0 = never). Not counted before a meeting has started. */
  silenceStopMinutes: number;
}

interface CalMeeting { id: string; subject: string; start: number; end: number }

export interface VoiceLine { index: number; time: string; text: string }

type ServerState = 'stopped' | 'starting' | 'ready' | 'error';

const IDLE_STOP_MS = 3 * 60_000;
const whisperDir = path.join(config.root, 'tools', 'whisper');
const defaultThreads = () => Math.max(2, Math.min(8, Math.floor(os.availableParallelism() / 2)));

const state = {
  listening: false,
  /** Why listening went off on its own (shown once in the app). */
  stoppedReason: null as string | null,
  lastSeen: 0,
  server: 'stopped' as ServerState,
  serverError: null as string | null,
  child: null as ChildProcess | null,
  ready: null as Promise<void> | null,
  log: [] as string[],
  lastText: null as string | null,
  lastAt: null as string | null,
  dropped: 0,
  /** Transcriptions under way: stopping waits for them before killing the server. */
  inflight: 0,
  /** Last transcribed speech (or the start of listening): measures the silence for the automatic stop. */
  lastSpeech: 0,
  /** Meetings already covered (listening was on during their window, or auto-started): never auto-started again. */
  handled: new Set<string>(),
  /** Meeting that triggered the last automatic start. */
  autoMeeting: null as CalMeeting | null,
  /** Server of a stopped session still finishing the last sentence: killed when that is done, or when listening restarts. */
  draining: null as ChildProcess | null,
  /** Last start attempt: a server in error is retried at most every 30 s. */
  startedAt: 0,
  /** When the current recording (listening on → off) began. */
  sessionStart: 0,
};

const stopListeners: ((from: Date, to: Date) => void)[] = [];
/** Called when listening goes off, with the recording's window (voice-day.ts summarises it). */
export function onListeningStopped(fn: (from: Date, to: Date) => void) { stopListeners.push(fn); }
/** Sentences still in Whisper (the last lines of a stopped recording are not written yet). */
export const transcriptionsPending = () => state.inflight > 0;

// ---------- settings ----------

function getSetting(db: DatabaseSync, key: string): string | null {
  return (db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`voice.${key}`) as { value: string } | undefined)?.value ?? null;
}
function setSetting(db: DatabaseSync, key: string, value: string) {
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(`voice.${key}`, value);
}

export function getVoiceSettings(db: DatabaseSync): VoiceSettings {
  return {
    enabled: getSetting(db, 'enabled') === '1',
    language: getSetting(db, 'language') || 'auto',
    exe: getSetting(db, 'exe') ?? '',
    model: getSetting(db, 'model') ?? '',
    threads: Number(getSetting(db, 'threads')) || defaultThreads(),
    url: getSetting(db, 'url') ?? '',
    autoStart: getSetting(db, 'autoStart') === '1',
    autoStartMinutes: Number(getSetting(db, 'autoStartMinutes') ?? 5),
    silenceStopMinutes: Number(getSetting(db, 'silenceStopMinutes') ?? 10),
  };
}

function resolveExe(s: VoiceSettings): string | null {
  const candidates = s.exe ? [s.exe] : ['whisper-server.exe', 'server.exe', 'whisper-server'].map((f) => path.join(whisperDir, 'bin', f));
  return candidates.find((f) => fs.existsSync(f)) ?? null;
}

function resolveModel(s: VoiceSettings): string | null {
  if (s.model) return fs.existsSync(s.model) ? s.model : null;
  const dir = path.join(whisperDir, 'models');
  if (!fs.existsSync(dir)) return null;
  const bins = fs.readdirSync(dir).filter((f) => f.endsWith('.bin') && !f.includes('silero'))
    .map((f) => ({ f: path.join(dir, f), m: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return bins[0]?.f ?? null;
}

const serverBase = (s: VoiceSettings) => (s.url ? s.url.replace(/\/+$/, '') : `http://127.0.0.1:${config.whisperPort}`);

// ---------- whisper server ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const exited = (c: ChildProcess, ms: number) => (c.exitCode !== null || c.signalCode !== null ? Promise.resolve()
  : new Promise<void>((r) => { const t = setTimeout(r, ms); c.once('exit', () => { clearTimeout(t); r(); }); }));

async function answers(base: string): Promise<boolean> {
  try {
    const r = await fetch(`${base}/`, { signal: AbortSignal.timeout(1500) });
    return r.status < 500;
  } catch {
    return false;
  }
}

function startServer(s: VoiceSettings) {
  if (state.server === 'starting' || state.server === 'ready') return;
  state.server = 'starting';
  state.serverError = null;
  state.log = [];
  state.startedAt = Date.now();
  state.ready = (async () => {
    const base = serverBase(s);
    // The server of the previous session may still be finishing a sentence: it is about to be killed, so it must
    // not be taken for a running server. Stop it now (the segment it was on is resent by the page) and start afresh.
    const old = state.draining;
    if (old) { finishDrain(); await exited(old, 10_000); }
    if (state.server !== 'starting') return;
    // An external server, or one left running by an earlier backend: use it as it is.
    if (s.url || (await answers(base))) {
      if (await answers(base)) { state.server = 'ready'; return; }
      throw new Error(`Whisper server not reachable at ${base}`);
    }
    const exe = resolveExe(s);
    const model = resolveModel(s);
    if (!exe) throw new Error('whisper.cpp server not found: run tools\\windows\\install-whisper.ps1 or set the path in Settings → Voice');
    if (!model) throw new Error('Whisper model not found: run tools\\windows\\install-whisper.ps1 or set the model path in Settings → Voice');
    const args = ['-m', model, '--host', '127.0.0.1', '--port', String(config.whisperPort), '-l', s.language || 'auto', '-t', String(s.threads)];
    const child = spawn(exe, args, { cwd: path.dirname(exe), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    state.child = child;
    const keep = (buf: Buffer) => {
      for (const line of buf.toString().split(/\r?\n/)) if (line.trim()) state.log.push(line.trim());
      if (state.log.length > 30) state.log.splice(0, state.log.length - 30);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('error', (err) => { state.log.push(err.message); });
    child.on('exit', (code) => {
      if (state.child !== child) return;
      state.child = null;
      if (state.server !== 'stopped') {
        state.server = 'error';
        state.serverError = `whisper server exited (${code ?? 'killed'}): ${state.log.slice(-3).join(' | ') || 'no output'}`;
        console.error('[voice]', state.serverError);
      }
    });
    console.log(`[voice] starting ${path.basename(exe)} with ${path.basename(model)} on port ${config.whisperPort}`);
    for (let i = 0; i < 240; i++) {
      await sleep(500);
      if (state.child !== child) throw new Error(state.serverError ?? 'whisper server stopped');
      if (await answers(base)) { state.server = 'ready'; console.log('[voice] whisper server ready'); return; }
    }
    throw new Error('whisper server did not start within 2 minutes');
  })().catch((err: Error) => {
    if (state.server === 'stopped') return;
    state.server = 'error';
    state.serverError = err.message;
    console.error('[voice]', err.message);
    stopChild();
  });
}

function stopChild() {
  const c = state.child;
  state.child = null;
  if (c && c.exitCode === null) c.kill();
}

function stopServer() {
  state.server = 'stopped';
  state.ready = null;
  const c = state.child;
  state.child = null;
  if (!c || c.exitCode !== null) return;
  if (state.inflight === 0) { c.kill(); return; }
  // the last sentence may still be in Whisper: let it finish (max 60 s), then stop the server
  finishDrain();
  state.draining = c;
  setTimeout(() => { if (state.draining === c) finishDrain(); }, 60_000).unref();
}

function finishDrain() {
  const c = state.draining;
  state.draining = null;
  if (c && c.exitCode === null) c.kill();
}

/** Kills the current server at once and starts a new one (it crashed or stopped answering). */
function restartServer(s: VoiceSettings) {
  stopChild();
  state.server = 'stopped';
  state.ready = null;
  startServer(s);
}

// ---------- calendar: automatic start before meetings, silence stop ----------

/** Outlook meetings (calendar_events, synced by pjm-sync) overlapping [from, to]: not cancelled, not all-day, not "free". */
function meetingsBetween(db: DatabaseSync, from: number, to: number): CalMeeting[] {
  const rows = db.prepare(`SELECT id, subject, start_at, end_at FROM calendar_events WHERE start_at < ? AND end_at > ?
    AND is_cancelled = 0 AND is_all_day = 0 AND COALESCE(show_as, '') <> 'free' ORDER BY start_at`)
    .all(new Date(to).toISOString(), new Date(from).toISOString()) as { id: string; subject: string; start_at: string; end_at: string }[];
  return rows.map((r) => ({ id: r.id, subject: r.subject, start: Date.parse(r.start_at), end: Date.parse(r.end_at) }));
}

/** Meetings whose window (N minutes before the start → the end) contains now. */
function dueMeetings(db: DatabaseSync, s: VoiceSettings, now = Date.now()): CalMeeting[] {
  const lead = Math.max(0, s.autoStartMinutes) * 60_000;
  return meetingsBetween(db, now, now + lead).filter((m) => now >= m.start - lead && now < m.end);
}

/** The meeting the page should start listening for now, if any (the page polls the status every 10 s). */
function autoStartDue(db: DatabaseSync, s: VoiceSettings): CalMeeting | null {
  if (!s.enabled || !s.autoStart || state.listening) return null;
  return dueMeetings(db, s).find((m) => !state.handled.has(m.id)) ?? null;
}

/** Every 30 s: mark the meetings covered while listening, stop after the configured silence. */
function calendarTick(db: DatabaseSync) {
  if (!state.listening) return;
  const s = getVoiceSettings(db);
  const now = Date.now();
  const due = dueMeetings(db, s, now);
  for (const m of due) state.handled.add(m.id);
  if (s.silenceStopMinutes > 0) {
    // before a meeting has started (waiting in the lobby) silence does not count
    const floor = Math.max(state.lastSpeech, ...due.filter((m) => m.start > now - s.silenceStopMinutes * 60_000).map((m) => m.start));
    if (now - floor > s.silenceStopMinutes * 60_000) setListening(db, false, 'silence');
  }
}

export function setListening(db: DatabaseSync, on: boolean, reason: string | null = null, auto = false) {
  const s = getVoiceSettings(db);
  if (on && !s.enabled) throw Object.assign(new Error('Voice listening is disabled (Settings → Voice)'), { status: 400 });
  const stopped = !on && state.listening ? new Date(state.sessionStart) : null;
  if (on && !state.listening) {
    state.sessionStart = Date.now();
    state.lastSpeech = Date.now();
    state.autoMeeting = auto ? autoStartDue(db, s) : null;
    // starting by hand also covers the meetings due now: no automatic restart for them after a stop
    for (const m of dueMeetings(db, s)) state.handled.add(m.id);
  }
  if (!on && state.listening) for (const m of dueMeetings(db, s)) state.handled.add(m.id);
  state.listening = on;
  state.stoppedReason = on ? null : reason;
  state.lastSeen = Date.now();
  if (on) {
    if (state.server === 'error') stopServer();
    startServer(s);
  } else stopServer();
  if (stopped) for (const fn of stopListeners) { try { fn(stopped, new Date()); } catch (err) { console.error('[voice]', (err as Error).message); } }
  console.log(`[voice] listening ${on ? `on${state.autoMeeting && auto ? ` (automatic: ${state.autoMeeting.subject})` : ''}` : `off${reason ? ` (${reason})` : ''}`}`);
}

/** Switch off when the page stopped talking to us (tab closed, PC asleep): frees the CPU and RAM whisper uses. */
export function startVoiceWatchdog(db: DatabaseSync) {
  setInterval(() => {
    if (state.listening && Date.now() - state.lastSeen > IDLE_STOP_MS) setListening(db, false, 'idle');
    try { calendarTick(db); } catch (err) { console.error('[voice] calendar:', (err as Error).message); }
  }, 30_000).unref();
  const stop = () => stopChild();
  process.on('exit', stop);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { stop(); process.exit(0); });
}

// ---------- transcripts ----------

const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localTime = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const dayFile = (date: string) => path.join(config.voiceDir, `${date}.md`);
const LINE_RE = /^- (\d\d:\d\d:\d\d) (.*)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Typical Whisper inventions on silence or noise (subtitle credits, "thanks for watching"…). */
const HALLUCINATIONS = [
  /amara\.org/i, /sottotitol/i, /sous-titr/i, /subtit/i, /thanks? (you )?for watching/i, /grazie per (la visione|l'ascolto|aver guardato)/i,
  /merci d'avoir regard/i, /iscriviti al canale/i, /abonnez-vous/i, /^(grazie|thank you|thanks|merci|ciao|bye)[.!\s]*$/i, /^[.…,!?\s-]*$/,
];

export function cleanTranscript(raw: string): string | null {
  let t = raw.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, ' ').replace(/\s+/g, ' ').trim();
  if (t.length < 3 || HALLUCINATIONS.some((re) => re.test(t))) return null;
  if (t.length > 2000) t = t.slice(0, 2000);
  return t;
}

const appendListeners: ((date: string) => void)[] = [];
/** Called with the day after every new line (voice-day.ts keeps the calendar context file current). */
export function onLineAppended(fn: (date: string) => void) { appendListeners.push(fn); }

function appendLine(start: Date, text: string) {
  fs.mkdirSync(config.voiceDir, { recursive: true });
  const date = localDate(start);
  const file = dayFile(date);
  const head = fs.existsSync(file) ? '' : `# Ascolto vocale ${date}\n\n`;
  fs.appendFileSync(file, `${head}- ${localTime(start)} ${text}\n`, 'utf8');
  for (const fn of appendListeners) fn(date);
}

export function readDay(date: string): VoiceLine[] {
  if (!DATE_RE.test(date) || !fs.existsSync(dayFile(date))) return [];
  const out: VoiceLine[] = [];
  for (const line of fs.readFileSync(dayFile(date), 'utf8').split(/\r?\n/)) {
    const m = LINE_RE.exec(line);
    if (m) out.push({ index: out.length, time: m[1]!, text: m[2]! });
  }
  return out;
}

/** Removes one line (index + time must match, so a stale page cannot delete the wrong one). */
export function deleteLine(date: string, index: number, time: string): boolean {
  if (!DATE_RE.test(date)) return false;
  const file = dayFile(date);
  if (!fs.existsSync(file)) return false;
  let n = -1;
  let removed = false;
  const kept = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => {
    const m = LINE_RE.exec(line);
    if (!m) return true;
    n++;
    if (n === index && m[1] === time) { removed = true; return false; }
    return true;
  });
  if (removed) {
    fs.writeFileSync(`${file}.tmp`, kept.join('\n'), 'utf8');
    fs.renameSync(`${file}.tmp`, file);
  }
  return removed;
}

async function transcribe(db: DatabaseSync, wav: Buffer, start: Date): Promise<string | null> {
  const s = getVoiceSettings(db);
  if (!state.listening) throw Object.assign(new Error('Not listening'), { status: 409 });
  // a server that failed is retried while listening is on (the page resends the segment every 5 s)
  if (state.server === 'error' && Date.now() - state.startedAt > 30_000) {
    console.log('[voice] retrying the whisper server after an error');
    restartServer(s);
  }
  if (state.server !== 'ready') {
    if (state.server === 'starting' && state.ready) await state.ready;
    if ((state.server as ServerState) !== 'ready') throw Object.assign(new Error(state.serverError ?? 'Whisper server not running'), { status: 503 });
  }
  state.inflight++;
  try {
    return await inference(s, wav, start);
  } catch (err) {
    const e = err as Error & { status?: number };
    if (e.status) throw e;
    // the server went away while marked ready (killed, crashed, hung): start it again, the page resends the segment
    const restart = state.listening && state.server === 'ready' && !(await answers(serverBase(s)));
    if (restart) {
      console.error(`[voice] whisper server stopped answering (${e.message}): restarting it`);
      restartServer(s);
    }
    throw Object.assign(new Error(`Whisper server not reachable (${e.message})${restart ? ': restarting it' : ''}`), { status: 503 });
  } finally {
    state.inflight--;
    if (state.inflight === 0) finishDrain();
  }
}

async function inference(s: VoiceSettings, wav: Buffer, start: Date): Promise<string | null> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'segment.wav');
  form.append('response_format', 'json');
  form.append('temperature', '0.0');
  if (s.language && s.language !== 'auto') form.append('language', s.language);
  const r = await fetch(`${serverBase(s)}/inference`, { method: 'POST', body: form, signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw Object.assign(new Error(`whisper server: HTTP ${r.status}`), { status: 502 });
  const body = (await r.json()) as { text?: string; error?: string };
  if (body.error) throw Object.assign(new Error(`whisper server: ${body.error}`), { status: 502 });
  const text = cleanTranscript(body.text ?? '');
  if (!text) { state.dropped++; return null; }
  appendLine(start, text);
  state.lastSpeech = Date.now();
  state.lastText = text;
  state.lastAt = start.toISOString();
  return text;
}

// ---------- API (/api/voice) ----------

export function voiceStatus(db: DatabaseSync) {
  const s = getVoiceSettings(db);
  const exe = s.url ? null : resolveExe(s);
  const model = s.url ? null : resolveModel(s);
  return {
    ...s,
    listening: state.listening,
    stoppedReason: state.stoppedReason,
    server: state.server,
    serverError: state.serverError,
    exeFound: exe, modelFound: model,
    defaultsDir: whisperDir,
    port: config.whisperPort,
    today: readDay(localDate(new Date())).length,
    lastText: state.lastText, lastAt: state.lastAt,
    voiceDir: config.voiceDir,
    autoStartDue: (() => { const m = autoStartDue(db, s); return m && { id: m.id, subject: m.subject, start: new Date(m.start).toISOString() }; })(),
    autoMeeting: state.listening && state.autoMeeting ? { subject: state.autoMeeting.subject, start: new Date(state.autoMeeting.start).toISOString() } : null,
    nextMeeting: (() => {
      const now = Date.now();
      const m = meetingsBetween(db, now, now + 12 * 3600_000).find((x) => x.start > now);
      return m ? { subject: m.subject, start: new Date(m.start).toISOString() } : null;
    })(),
  };
}

const LANGS = /^(auto|[a-z]{2})$/;

export function voiceRouter(db: DatabaseSync): Router {
  const r = Router();
  const fail = (res: Response, err: unknown) => {
    const e = err as Error & { status?: number };
    res.status(e.status ?? 500).json({ error: e.message });
  };

  r.get('/status', (_req, res) => { res.json(voiceStatus(db)); });

  r.put('/settings', (req: Request, res: Response) => {
    const b = (req.body ?? {}) as Partial<VoiceSettings>;
    const before = getVoiceSettings(db);
    if (typeof b.enabled === 'boolean') setSetting(db, 'enabled', b.enabled ? '1' : '0');
    if (typeof b.language === 'string' && LANGS.test(b.language)) setSetting(db, 'language', b.language);
    if (typeof b.exe === 'string') setSetting(db, 'exe', b.exe.trim().replace(/^"|"$/g, ''));
    if (typeof b.model === 'string') setSetting(db, 'model', b.model.trim().replace(/^"|"$/g, ''));
    if (typeof b.url === 'string') setSetting(db, 'url', b.url.trim());
    if (typeof b.autoStart === 'boolean') setSetting(db, 'autoStart', b.autoStart ? '1' : '0');
    if (b.autoStartMinutes !== undefined) setSetting(db, 'autoStartMinutes', String(Math.max(0, Math.min(30, Math.round(Number(b.autoStartMinutes)) || 0))));
    if (b.silenceStopMinutes !== undefined) setSetting(db, 'silenceStopMinutes', String(Math.max(0, Math.min(240, Math.round(Number(b.silenceStopMinutes)) || 0))));
    if (b.threads !== undefined) setSetting(db, 'threads', String(Math.max(1, Math.min(32, Number(b.threads) || defaultThreads()))));
    const after = getVoiceSettings(db);
    if (!after.enabled && state.listening) setListening(db, false);
    else if (state.listening && (['language', 'exe', 'model', 'url', 'threads'] as const).some((k) => before[k] !== after[k])) {
      stopServer();
      startServer(after);
    }
    res.json(voiceStatus(db));
  });

  r.post('/listen', (req, res) => {
    try {
      const b = (req.body ?? {}) as { on?: boolean; auto?: boolean; lang?: string };
      rememberLang(db, b.lang);
      setListening(db, !!b.on, null, !!b.auto);
      res.json(voiceStatus(db));
    } catch (err) { fail(res, err); }
  });

  r.post('/heartbeat', (_req, res) => {
    if (state.listening) state.lastSeen = Date.now();
    res.json({ listening: state.listening, server: state.server, serverError: state.serverError, stoppedReason: state.stoppedReason });
  });

  r.post('/segments', express.raw({ type: ['audio/wav', 'application/octet-stream'], limit: '20mb' }), async (req, res) => {
    try {
      if (state.listening) state.lastSeen = Date.now();
      const wav = req.body as Buffer;
      if (!Buffer.isBuffer(wav) || wav.length < 44) { res.status(400).json({ error: 'WAV body expected' }); return; }
      const hdr = req.get('x-voice-start');
      const start = hdr && !Number.isNaN(Date.parse(hdr)) ? new Date(hdr) : new Date();
      res.json({ text: await transcribe(db, wav, start) });
    } catch (err) { fail(res, err); }
  });

  r.get('/transcripts', (req, res) => {
    const date = typeof req.query['date'] === 'string' && DATE_RE.test(req.query['date']) ? req.query['date'] : localDate(new Date());
    res.json({ date, lines: readDay(date) });
  });

  r.delete('/transcripts/:date/:index', (req, res) => {
    const ok = deleteLine(req.params.date, Number(req.params.index), String(req.query['time'] ?? ''));
    if (!ok) { res.status(404).json({ error: 'Line not found (the list may be out of date: reload)' }); return; }
    res.json({ ok });
  });

  return r;
}
