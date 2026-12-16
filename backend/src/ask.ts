import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Router } from 'express';
import { config } from './config.ts';
import { agentStatus, claudeBin, runClaude, type ClaudeRunState } from './agent.ts';

/**
 * "Ask": simple questions answered by Claude from the app's own context only — mail threads (the mail triage table and the
 * secretary's mail / Teams threads), the end-of-day recaps (data/ledger/recaps) and the meeting recaps (voice summaries
 * and minutes) of the last N days. The context goes inline in the prompt: no tools, no skill, one turn, on a light model
 * (PJM_ASK_MODEL, default sonnet; PJM_ASK_EFFORT, default medium). The ledger is only read.
 * Questions and answers are kept in data/ask/history.json (last HISTORY_MAX).
 */

export interface AskSources { recaps: number; meetings: number; mails: number }
export interface AskEntry {
  id: number; question: string; days: number; askedAt: string; finishedAt?: string; status: 'running' | 'ok' | 'error';
  answer?: string; error?: string; costUsd?: number; sources: AskSources; truncated: boolean; followUp: number[];
}
type AskJob = AskEntry & ClaudeRunState;

const model = () => process.env['PJM_ASK_MODEL'] || 'sonnet';
const effort = () => process.env['PJM_ASK_EFFORT'] || 'medium';
const MAX_CONTEXT = 300_000; // characters of context (~75k tokens); the oldest days are dropped beyond this
const HISTORY_MAX = 100;
const FOLLOW_UP_MAX = 3;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const askDir = () => path.join(config.dataDir, 'ask');
const historyFile = () => path.join(askDir(), 'history.json');
const ledger = (...p: string[]) => path.join(config.ledgerDir, ...p);
const localDay = (d: Date) => d.toLocaleDateString('sv-SE');

// ---------- history ----------

let history: AskEntry[] | null = null;

function loadHistory(): AskEntry[] {
  if (history) return history;
  try {
    history = JSON.parse(fs.readFileSync(historyFile(), 'utf8')) as AskEntry[];
  } catch {
    history = [];
  }
  // a run cut short by a backend restart
  for (const e of history) if (e.status === 'running') Object.assign(e, { status: 'error', error: 'Interrupted (backend restarted)' });
  return history;
}

function saveHistory() {
  fs.mkdirSync(askDir(), { recursive: true });
  const h = loadHistory().slice(-HISTORY_MAX);
  history = h;
  fs.writeFileSync(historyFile(), JSON.stringify(h, null, 1), 'utf8');
}

// ---------- context ----------

function readText(file: string): string {
  try { return fs.readFileSync(file, 'utf8').replace(/^﻿/, ''); } catch { return ''; }
}
function readJson<T>(file: string): T | null {
  try { return JSON.parse(readText(file)) as T; } catch { return null; }
}
const listDir = (d: string) => (fs.existsSync(d) ? fs.readdirSync(d) : []);
const lineText = (l: unknown) => (typeof l === 'string' ? l : (l as { text?: string } | null)?.text ?? JSON.stringify(l));

interface Block { day: string; kind: keyof AskSources; text: string }

function recapBlocks(since: string): Block[] {
  const out: Block[] = [];
  const parts: [string, string][] = [['changedToday', 'Changed'], ['waitingOnMe', 'Waiting on Sebastiano'],
    ['waitingOnOthers', 'Waiting on others'], ['documentation', 'Documentation'], ['jira', 'Jira']];
  for (const f of listDir(ledger('recaps'))) {
    const day = f.slice(0, -5);
    if (!f.endsWith('.json') || !DATE_RE.test(day) || day < since) continue;
    const rc = readJson<Record<string, any>>(ledger('recaps', f));
    if (!rc) continue;
    const t = [`### End-of-day recap ${day}`];
    for (const p of rc['projects'] ?? []) {
      t.push(`**${p.name ?? p.projectId} (${p.projectId})**`);
      for (const [k, label] of parts) {
        for (const l of Array.isArray(p[k]) ? p[k] : []) {
          const u = (l as { urgency?: string }).urgency;
          t.push(`- ${label}: ${lineText(l)}${u && u !== 'normal' ? ` [${u}]` : ''}`);
        }
      }
    }
    const un = Array.isArray(rc['unassigned']) ? rc['unassigned'] : [];
    if (un.length) t.push('**Not assigned to a project**', ...un.map((l: unknown) => `- ${lineText(l)}`));
    const tm = Array.isArray(rc['tomorrow']) ? rc['tomorrow'] : [];
    if (tm.length) t.push('**Next working day meetings**', ...tm.map((m: any) => `- ${String(m.start ?? '').slice(0, 16)} ${m.subject ?? ''}`));
    out.push({ day, kind: 'recaps', text: t.join('\n') });
  }
  return out;
}

/** Voice summaries ("Riassumi") and meeting minutes; a minute is skipped when the same recording has a summary. */
function meetingBlocks(since: string): Block[] {
  const out: Block[] = [];
  const clean = (s: string) => s.replace(/^note:.*$/m, '').trim(); // local file path of the personal copy
  const sumDir = path.join(config.voiceDir, 'summaries');
  const summarized = new Set<string>();
  for (const f of listDir(sumDir)) {
    const day = f.slice(0, 10);
    if (!f.endsWith('.md') || !DATE_RE.test(day) || day < since) continue;
    summarized.add(f.slice(0, -3));
    out.push({ day, kind: 'meetings', text: `### Meeting recap ${day}\n${clean(readText(path.join(sumDir, f)))}` });
  }
  const minDir = path.join(config.voiceDir, 'minutes');
  const bases = new Map<string, string>(); // base → file (Italian preferred)
  for (const f of listDir(minDir)) {
    const m = /^((\d{4}-\d{2}-\d{2})_\d{6}-\d{6})\.(it|en)\.md$/.exec(f);
    if (!m || m[2]! < since || summarized.has(m[1]!)) continue;
    if (m[3] === 'it' || !bases.has(m[1]!)) bases.set(m[1]!, f);
  }
  for (const [base, f] of bases) out.push({ day: base.slice(0, 10), kind: 'meetings', text: `### Meeting minute ${base.slice(0, 10)}\n${clean(readText(path.join(minDir, f)))}` });
  return out;
}

function mailBlocks(db: DatabaseSync, since: string): Block[] {
  const out: Block[] = [];
  const rows = db.prepare(`SELECT m.subject, m.counterpart, m.last_message_at, m.last_from_me, m.category, m.urgency, m.summary,
      m.user_state, m.colleague_reply_by, p.name AS project
    FROM mail_threads m LEFT JOIN projects p ON p.id = m.project_id
    WHERE m.last_message_at >= ? OR (m.category = 'needs_reply' AND m.user_state = 'open')`).all(since) as Record<string, any>[];
  for (const r of rows) {
    const at = String(r['last_message_at'] ?? '');
    out.push({
      day: at.slice(0, 10) || since, kind: 'mails',
      text: `- [mail] ${at.slice(0, 16)} · ${r['project'] ?? 'no project'} · "${r['subject']}" · with ${r['counterpart'] ?? '?'}`
        + ` · ${r['category']}${r['urgency'] !== 'normal' ? `, ${r['urgency']}` : ''}${r['user_state'] !== 'open' ? `, marked ${r['user_state']}` : ''}`
        + `${r['last_from_me'] ? ', last message from Sebastiano' : ''}${r['colleague_reply_by'] ? `, answered by ${r['colleague_reply_by']}` : ''}`
        + (r['summary'] ? `\n  ${r['summary']}` : ''),
    });
  }
  // the secretary's threads (mail and Teams), read-only
  const names = new Map<string, string>();
  for (const f of listDir(ledger('projects'))) {
    const p = f.endsWith('.json') ? readJson<{ projectId?: string; name?: string }>(ledger('projects', f)) : null;
    if (p?.projectId && p.name) names.set(p.projectId, p.name);
  }
  for (const pid of listDir(ledger('threads'))) {
    const d = ledger('threads', pid);
    if (!fs.statSync(d).isDirectory()) continue;
    for (const f of listDir(d)) {
      const th = f.endsWith('.json') ? readJson<Record<string, any>>(path.join(d, f)) : null;
      if (!th || th['source'] === 'meeting') continue;
      const msgs = Array.isArray(th['messages']) ? th['messages'] : [];
      const lastMsg = msgs.at(-1) as { at?: string; from?: string; fromMe?: boolean } | undefined;
      const at = String(lastMsg?.at ?? th['updatedAt'] ?? '');
      if (at.slice(0, 10) < since) continue;
      out.push({
        day: at.slice(0, 10), kind: 'mails',
        text: `- [${th['source']}] ${at.slice(0, 16)} · ${names.get(String(th['projectId'])) ?? th['projectId']} · "${th['subject'] ?? th['threadKey']}"`
          + `${th['counterpart'] ? ` · with ${th['counterpart']}` : ''} · ${th['replyState']}${th['urgency'] && th['urgency'] !== 'normal' ? `, ${th['urgency']}` : ''}`
          + ` · ${msgs.length} message(s), last from ${lastMsg?.fromMe ? 'Sebastiano' : lastMsg?.from ?? '?'}\n  ${th['summary'] ?? ''}`,
      });
    }
  }
  return out;
}

export function buildContext(db: DatabaseSync, days: number): { text: string; sources: AskSources; truncated: boolean } {
  const since = localDay(new Date(Date.now() - (days - 1) * 864e5));
  const all = [...recapBlocks(since), ...meetingBlocks(since), ...mailBlocks(db, since)]
    .sort((a, b) => b.day.localeCompare(a.day)); // newest first: the oldest are dropped when over the limit
  const kept: Block[] = [];
  let size = 0;
  let truncated = false;
  for (const b of all) {
    if (size + b.text.length > MAX_CONTEXT) { truncated = true; break; }
    kept.push(b);
    size += b.text.length + 2;
  }
  const sources: AskSources = { recaps: 0, meetings: 0, mails: 0 };
  for (const b of kept) sources[b.kind]++;
  const section = (kind: keyof AskSources, title: string) => {
    const bs = kept.filter((b) => b.kind === kind);
    return `## ${title} (${bs.length})\n\n${bs.length ? bs.map((b) => b.text).join(kind === 'mails' ? '\n' : '\n\n') : '(none)'}`;
  };
  const text = [section('recaps', 'End-of-day recaps'), section('meetings', 'Meeting recaps and minutes'),
    section('mails', 'Mail and Teams threads')].join('\n\n')
    + (truncated ? `\n\n(Context cut: only the newest items fit; older ones from ${since} on were left out.)` : '');
  return { text, sources, truncated };
}

// ---------- the run ----------

let current: AskJob | null = null;
let last: AskJob | null = null;

function prompt(question: string, days: number, context: string, earlier: AskEntry[]): string {
  const today = localDay(new Date());
  return [
    `You answer a question Sebastiano (a project manager at DDM) types in his PJM aid app. You run headless: nobody can answer back.`,
    `Answer ONLY from the context below: his mail and Teams threads, end-of-day recaps and meeting recaps of the last ${days} day(s). Today is ${today}.`,
    `Do not use any tool and do not read or write files. If the context does not hold the answer, say so in one sentence and name what is missing.`,
    `Reply in the language of the question. Be brief and direct: short paragraphs or "-" bullets, "##" headings only if really needed, no tables.`,
    `Name the project and the date of what you report.`,
    ...(earlier.length ? ['', '<earlier_exchanges>', ...earlier.map((e) => `Q: ${e.question}\nA: ${e.answer ?? ''}`), '</earlier_exchanges>'] : []),
    '', '<context>', context, '</context>', '', `Question: ${question}`,
  ].join('\n');
}

export function startAsk(db: DatabaseSync, question: string, days: number, followUp: number[]): AskEntry {
  question = question.trim();
  if (!question || question.length > 4000) throw Object.assign(new Error('question required (max 4000 characters)'), { status: 400 });
  if (!Number.isInteger(days) || days < 1 || days > 60) throw Object.assign(new Error('days must be 1–60'), { status: 400 });
  if (current) throw Object.assign(new Error('A question is already being answered'), { status: 409 });
  if (!agentStatus().available) throw Object.assign(new Error(`Claude Code not found ("${claudeBin()} --version" failed)`), { status: 503 });

  const h = loadHistory();
  const ids = new Set(followUp.slice(-FOLLOW_UP_MAX));
  const earlier = h.filter((e) => ids.has(e.id) && e.status === 'ok');
  const ctx = buildContext(db, days);
  const job: AskJob = {
    id: Math.max(Date.now(), (h.at(-1)?.id ?? 0) + 1), question, days, askedAt: new Date().toISOString(), status: 'running',
    sources: ctx.sources, truncated: ctx.truncated, followUp: earlier.map((e) => e.id), steps: [], denials: [],
  };
  h.push(publicEntry(job));
  saveHistory();
  current = job;
  runClaude(job, prompt(question, days, ctx.text, earlier), (tool) => (tool.toLowerCase() === 'skill' ? 'skill' : 'tool'), () => {
    job.finishedAt = new Date().toISOString();
    if (!job.error && !job.resultText?.trim()) job.error = 'Empty answer';
    job.status = job.error ? 'error' : 'ok';
    job.answer = job.resultText?.trim();
    last = job;
    current = null;
    // keep only the public fields in the history file
    const i = loadHistory().findIndex((e) => e.id === job.id);
    if (i >= 0) loadHistory()[i] = publicEntry(job);
    saveHistory();
  }, ['--model', model(), '--effort', effort()]);
  return publicEntry(job);
}

function publicEntry(j: AskEntry): AskEntry {
  const { id, question, days, askedAt, finishedAt, status, answer, error, costUsd, sources, truncated, followUp } = j;
  return { id, question, days, askedAt, finishedAt, status, answer, error, costUsd, sources, truncated, followUp };
}

const jobView = (j: AskJob) => ({ ...publicEntry(j), step: j.steps.at(-1)?.label ?? 'start' });

// ---------- API (/api/ask) ----------

export function askRouter(db: DatabaseSync): Router {
  const r = Router();
  r.get('/', (_req, res) => {
    res.json({ history: loadHistory().slice(-50).reverse().map(publicEntry), job: current ? jobView(current) : null, model: model(), effort: effort() });
  });
  r.get('/job', (_req, res) => { const j = current ?? last; res.json(j ? jobView(j) : null); });
  r.get('/context', (req, res) => {
    const days = Math.max(1, Math.min(60, Number(req.query['days']) || 7));
    const c = buildContext(db, days);
    res.json({ days, sources: c.sources, truncated: c.truncated, chars: c.text.length });
  });
  r.post('/', (req, res) => {
    const b = (req.body ?? {}) as { question?: unknown; days?: unknown; followUp?: unknown };
    try {
      const followUp = Array.isArray(b.followUp) ? b.followUp.map(Number).filter(Number.isFinite) : [];
      res.status(202).json(startAsk(db, String(b.question ?? ''), Number(b.days ?? 7), followUp));
    } catch (err) {
      const e = err as Error & { status?: number };
      res.status(e.status ?? 500).json({ error: e.message });
    }
  });
  r.delete('/:id', (req, res) => {
    const id = Number(req.params['id']);
    if (current?.id === id) { res.status(409).json({ error: 'Still running' }); return; }
    history = loadHistory().filter((e) => e.id !== id);
    saveHistory();
    res.json({ ok: true });
  });
  return r;
}
