import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { config } from './config.ts';
import { openDb } from './db.ts';
import { markInterruptedJobs } from './agent.ts';
import { markInterruptedSecretaryJobs, startDailyRecapScheduler } from './secretary.ts';
import { exportRegistry } from './registry.ts';
import { seedIfEmpty, syncDocTemplate } from './seed.ts';
import { importSnapshotIfPresent } from './snapshot.ts';
import { apiRouter } from './routes.ts';
import { startVoiceWatchdog, voiceRouter } from './voice.ts';
import { startAutoSummaries, voiceDayRouter } from './voice-day.ts';
import { minutesRouter } from './minutes.ts';
import { askRouter } from './ask.ts';
import { calendarSyncRouter, importCalendarIfPresent, startCalendarScheduler } from './calendar-sync.ts';
import { cezanneRouter } from './cezanne.ts';
import { watchLocalSharePoint } from './localsp.ts';
import { generateAutoTodos, loadAutoTodoRules } from './autotodo.ts';

const db = openDb(config.dbFile);
seedIfEmpty(db, config.seedFile);
syncDocTemplate(db, config.seedFile);
markInterruptedJobs(db);
markInterruptedSecretaryJobs(db);

function tryImport() {
  try {
    const result = importSnapshotIfPresent(db, config.snapshotFile);
    if (result.imported) console.log('[sync] Imported snapshot', result.counts, result.warnings?.length ? result.warnings : '');
  } catch (err) {
    console.error('[sync] Snapshot import failed:', (err as Error).message);
  }
  runAutoTodos();
  exportRegistry(db);
}

/** To-dos that come with approaching Jira phases (rules in autotodo.ts or "autoTodos" in data/seed.json). */
function runAutoTodos() {
  try {
    const r = generateAutoTodos(db, loadAutoTodoRules(config.seedFile));
    if (r.created || r.moved) console.log(`[todo] automatic to-dos: ${r.created} created, ${r.moved} moved`);
  } catch (err) {
    console.error('[todo] automatic to-dos failed:', (err as Error).message);
  }
}
function tryImportCalendar() {
  try {
    importCalendarIfPresent(db);
  } catch (err) {
    console.error('[calendar] Import failed:', (err as Error).message);
  }
}
tryImport();
tryImportCalendar();
setInterval(runAutoTodos, 60 * 60_000).unref(); // days pass even without a sync

// Auto-import whenever Claude writes a new data/inbox/snapshot.json (debounced: the file may be written in chunks).
// data/inbox/calendar.json (15-minute calendar sync) is imported on its own and never counts as a sync run.
let importTimer: NodeJS.Timeout | undefined;
let calendarTimer: NodeJS.Timeout | undefined;
fs.mkdirSync(path.dirname(config.snapshotFile), { recursive: true });
fs.watch(path.dirname(config.snapshotFile), (_event, filename) => {
  if (filename === path.basename(config.calendarFile)) {
    clearTimeout(calendarTimer);
    calendarTimer = setTimeout(tryImportCalendar, 1500);
    return;
  }
  if (filename && filename !== path.basename(config.snapshotFile)) return;
  clearTimeout(importTimer);
  importTimer = setTimeout(tryImport, 1500);
});

// Outlook calendar of the week every 15 minutes (when switched on in Settings).
startCalendarScheduler(db);

// SharePoint "Progetti Clienti" synced by OneDrive on this PC: read file names/dates, follow changes.
const sharepoint = watchLocalSharePoint(db, () => exportRegistry(db));

// Voice listening: always off at start; stops itself (and the whisper server) when the page goes quiet.
startVoiceWatchdog(db);
// Each recording is summarised when it stops; the previous working day's recap is written at the first startup of the day.
startAutoSummaries(db);
startDailyRecapScheduler(db);

const app = express();
app.use(express.json({ limit: '5mb' }));
// Keep data/registry.json (read by Claude) in step with every change made through the API.
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && !req.path.startsWith('/voice') && !req.path.startsWith('/minutes') && !req.path.startsWith('/calendar-sync') && !req.path.startsWith('/cezanne')) res.on('finish', () => res.statusCode < 400 && exportRegistry(db));
  next();
});
app.use('/api/voice', voiceRouter(db));
app.use('/api/voice', voiceDayRouter(db));
app.use('/api/minutes', minutesRouter(db));
app.use('/api/ask', askRouter(db));
app.use('/api/calendar-sync', calendarSyncRouter(db));
app.use('/api/cezanne', cezanneRouter(db));
app.use('/api', apiRouter(db, sharepoint));

// Production mode: serve the built Angular app from the same port.
if (fs.existsSync(config.frontendDist)) {
  app.use(express.static(config.frontendDist));
  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api')) res.sendFile(path.join(config.frontendDist, 'index.html'));
    else next();
  });
}

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(err.message.includes('UNIQUE constraint') ? 409 : 500).json({ error: err.message });
});

app.listen(config.port, config.host, () => {
  console.log(`PJM aid API listening on http://${config.host}:${config.port}  (data: ${config.dataDir})`);
});
