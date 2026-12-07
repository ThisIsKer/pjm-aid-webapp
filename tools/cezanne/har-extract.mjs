#!/usr/bin/env node
// Reduces a browser HAR capture of the Cezanne HR web app to the API calls that matter
// for automating overtime requests ("DDM Lavoro straordinario").
// Drops analytics (Pendo & co.), static assets and CORS preflights, redacts credentials,
// and writes a readable call sequence next to the HAR: <name>.flow.md + <name>.flow.json.
//
// Usage: node tools/cezanne/har-extract.mjs data/cezanne/<capture>.har [--max 4000] [--all]
//   --max  max characters kept per request/response body (default 4000)
//   --all  keep every request, not only XHR/fetch JSON calls
// Captures and outputs belong in data/cezanne/ (git-ignored): they contain personal data.

import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const args = process.argv.slice(2);
const harPath = args.find((a) => !a.startsWith('--'));
if (!harPath) {
  console.error('Usage: node tools/cezanne/har-extract.mjs <capture.har> [--max 4000] [--all]');
  process.exit(1);
}
const maxIdx = args.indexOf('--max');
const MAX = maxIdx >= 0 ? Number(args[maxIdx + 1]) || 4000 : 4000;
const KEEP_ALL = args.includes('--all');

const NOISE_HOSTS = /(pendo\.io|google-analytics|googletagmanager|doubleclick|hotjar|sentry|newrelic|nr-data|clarity\.ms|appinsights|visualstudio\.com|msauth|aadcdn|fonts\.(googleapis|gstatic))/i;
const STATIC = /\.(svg|png|jpe?g|gif|ico|woff2?|ttf|eot|css|js|map|html?)(\?|$)/i;
const SECRET_KEY = /(authorization|cookie|token|secret|password|passwd|session|jwt|csrf|xsrf|api[-_]?key|client[-_]?secret|code_verifier|assertion)/i;
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;

const har = JSON.parse(readFileSync(harPath, 'utf8'));
const entries = har?.log?.entries ?? [];
if (!entries.length) {
  console.error('No entries in the HAR: export it from DevTools > Network > "Save all as HAR (with content)".');
  process.exit(1);
}
const t0 = new Date(entries[0].startedDateTime).getTime();

function redactString(s) {
  return typeof s === 'string' ? s.replace(JWT, (m) => `[jwt ${m.length} chars]`) : s;
}
function redactDeep(v) {
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      out[k] = SECRET_KEY.test(k) && typeof val !== 'object' ? `[redacted ${String(val).length} chars]` : redactDeep(val);
    }
    return out;
  }
  return redactString(v);
}
function redactUrl(raw) {
  try {
    const u = new URL(raw);
    for (const [k, v] of u.searchParams) if (SECRET_KEY.test(k)) u.searchParams.set(k, `[redacted ${v.length}]`);
    return redactString(u.toString());
  } catch {
    return redactString(raw);
  }
}
function headerSummary(headers = []) {
  const keep = {};
  for (const { name, value } of headers) {
    const n = name.toLowerCase();
    if (n.startsWith(':')) continue;
    if (n === 'authorization') {
      const scheme = value.split(' ')[0];
      keep[name] = `${scheme} [redacted ${value.length} chars]`;
    } else if (n === 'cookie' || n === 'set-cookie') {
      const names = value.split(/;\s*|\n/).map((c) => c.split('=')[0]).filter(Boolean);
      keep[name] = `[redacted] cookie names: ${[...new Set(names)].join(', ')}`;
    } else if (SECRET_KEY.test(n)) {
      keep[name] = `[redacted ${value.length} chars]`;
    } else if (n === 'content-type' || n.startsWith('x-') || n === 'origin' || n === 'referer' || n === 'accept') {
      keep[name] = redactString(value);
    }
  }
  return keep;
}
function body(text, mime = '') {
  if (text == null || text === '') return null;
  let out;
  if (/json/i.test(mime) || /^\s*[\[{]/.test(text)) {
    try {
      out = JSON.stringify(redactDeep(JSON.parse(text)), null, 2);
    } catch {
      out = redactString(text);
    }
  } else if (/x-www-form-urlencoded/i.test(mime)) {
    const p = new URLSearchParams(text);
    // Cezanne posts the refresh token as an unnamed form value ("=<token>"): redact unnamed and token-sized values too.
    const kept = [...p].map(([k, v]) => [k, SECRET_KEY.test(k) || !k || v.length >= 40 ? `[redacted ${v.length}]` : v]);
    out = redactString(new URLSearchParams(kept).toString());
  } else {
    out = redactString(text);
  }
  return out.length > MAX ? `${out.slice(0, MAX)}\n… [truncated, ${out.length} chars total]` : out;
}

const calls = [];
for (const e of entries) {
  const { request: rq, response: rs } = e;
  if (rq.method === 'OPTIONS' || rq.url.startsWith('data:')) continue;
  if (!KEEP_ALL) {
    if (NOISE_HOSTS.test(rq.url) || STATIC.test(new URL(rq.url).pathname)) continue;
    const type = e._resourceType;
    const mime = rs.content?.mimeType ?? '';
    if (type && !['xhr', 'fetch'].includes(type)) continue;
    if (!type && !/json|xml|text\/plain/i.test(mime)) continue;
  }
  let respText = rs.content?.text ?? null;
  if (respText && rs.content?.encoding === 'base64') {
    try { respText = Buffer.from(respText, 'base64').toString('utf8'); } catch { /* keep as is */ }
  }
  const u = new URL(rq.url);
  calls.push({
    n: calls.length + 1,
    atMs: new Date(e.startedDateTime).getTime() - t0,
    method: rq.method,
    host: u.host,
    path: u.pathname,
    url: redactUrl(rq.url),
    status: rs.status,
    durationMs: Math.round(e.time),
    requestHeaders: headerSummary(rq.headers),
    requestBody: /\/authentication\//i.test(u.pathname) ? '[redacted: authentication call]' : body(rq.postData?.text ?? (rq.postData?.params ? new URLSearchParams(rq.postData.params.map((p) => [p.name, p.value])).toString() : null), rq.postData?.mimeType),
    responseHeaders: headerSummary(rs.headers),
    responseBody: body(respText, rs.content?.mimeType),
  });
}

const stem = join(dirname(harPath), basename(harPath).replace(/\.har$/i, ''));
writeFileSync(`${stem}.flow.json`, JSON.stringify(calls, null, 2));

const md = [];
md.push(`# Cezanne call flow — ${basename(harPath)}`, '', `${calls.length} calls kept out of ${entries.length} entries. Credentials redacted.`, '');
md.push('| # | +s | Method | Host | Path | Status | ms |', '|---|---|---|---|---|---|---|');
for (const c of calls) md.push(`| ${c.n} | ${(c.atMs / 1000).toFixed(1)} | ${c.method} | ${c.host} | \`${c.path}\` | ${c.status} | ${c.durationMs} |`);
for (const c of calls) {
  md.push('', `## ${c.n}. ${c.method} ${c.path} → ${c.status}`, '', `\`${c.url}\``, '');
  md.push('Request headers:', '```json', JSON.stringify(c.requestHeaders, null, 2), '```');
  if (c.requestBody) md.push('Request body:', '```', c.requestBody, '```');
  if (Object.keys(c.responseHeaders).length) md.push('Response headers:', '```json', JSON.stringify(c.responseHeaders, null, 2), '```');
  if (c.responseBody) md.push('Response body:', '```', c.responseBody, '```');
}
writeFileSync(`${stem}.flow.md`, md.join('\n'));
console.log(`Kept ${calls.length}/${entries.length} calls → ${stem}.flow.md / .flow.json`);
