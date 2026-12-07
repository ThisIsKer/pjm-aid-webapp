#!/usr/bin/env node
// Builds data/cezanne/templates.json — what the app replays against Cezanne HR — from HAR captures done by hand in the browser.
// Each HAR may contain either or both of:
//  • ONE overtime request ("DDM Lavoro straordinario"): Richiedi permesso → Salva → Mostra ore → matita → 18:00/19:00 → Salva →
//    Invia Richiesta. The per-request GUIDs (workflow instance, task, absence event) become {{INSTANCE}}, {{TASK}}, {{ENTITY}}
//    (the state GUID is the process definition's first stage, the same for every request, and is also inside the start body);
//    everything else (person, plan, process, reason code, Mezzogiorno / Fine giornata, schemas) is kept as captured.
//  • the list of your absence requests (Assenze page): the view/retrieve returning the most PERSONABSENCEEVENTS rows becomes
//    `list` (used by the app's Straordinari calendar).
// What a HAR contains is merged into the existing templates.json. Re-run it if Cezanne changes and the app reports a failed step.
//
// Usage: node tools/cezanne/build-templates.mjs <capture.har> [more.har …] [--out data/cezanne/templates.json]
// The output holds your name, e-mail and Cezanne IDs: it stays in data/ (git-ignored). Delete the HARs afterwards (live tokens).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const out = resolve(outIdx >= 0 ? args[outIdx + 1] : 'data/cezanne/templates.json');
const hars = args.filter((x, i) => !x.startsWith('--') && (outIdx < 0 || i !== outIdx + 1));
if (!hars.length) {
  console.error('Usage: node tools/cezanne/build-templates.mjs <capture.har> [more.har …] [--out file.json]');
  process.exit(1);
}
const fail = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};
let templates = {};
try {
  templates = JSON.parse(readFileSync(out, 'utf8'));
} catch {
  /* new file */
}

const body = (e) => {
  try {
    return JSON.parse(e.request.postData?.text ?? 'null');
  } catch {
    return null;
  }
};
const resp = (e) => {
  let t = e.response.content?.text ?? '';
  if (e.response.content?.encoding === 'base64') t = Buffer.from(t, 'base64').toString('utf8');
  try {
    return t ? JSON.parse(t) : null;
  } catch {
    return null;
  }
};
const ends = (e, p) => new URL(e.request.url).pathname.endsWith(p);
const header = (e, name) => e.request.headers.find((h) => h.name.toLowerCase() === name)?.value;
const tenantStart = (e) => /^(https:\/\/[^/]+\/CezanneHR\/-\/[^/]+\/)/.exec(header(e, 'referer') ?? '')?.[1];

/** The overtime request flow, or null when the HAR does not contain one. */
function overtimeTemplates(entries) {
  const startE = entries.find((e) => ends(e, '/workflow/startOrResolveProcess') && resp(e)?.result);
  if (!startE) return null;
  const sr = resp(startE);
  const ids = { INSTANCE: sr.instanceGuid, TASK: sr.currentTaskGuid };
  const vtE = entries.find((e) => e.request.url.includes(`/workflow/viewForTask/${ids.TASK}/${ids.INSTANCE}/`));
  if (!vtE) fail('no workflow/viewForTask for the new request');
  ids.ENTITY = resp(vtE).entityGuid;

  const ofInstance = (e) => body(e)?.workflowVLLInstance?.instanceGuid === ids.INSTANCE;
  const rows = (b, table) => b.inParameters?.[0]?.dataSet?.tables?.find((t) => t.name === table)?.rows ?? [];
  const retrieveE = entries.find((e) => ends(e, '/view/retrieve') && ofInstance(e));
  const updates = entries.filter((e) => ends(e, '/view/update') && ofInstance(e));
  const update0E = updates.find((e) => rows(body(e), 'PERSONABSENCEEVENTS')[0]?.[0] === 'a');
  const update1E = updates.find((e) => rows(body(e), 'PERSONABSENCEEVENTDETAILS').some((r) => r[0] === 'm'));
  const actionE = entries.find((e) => ends(e, '/workflow/action') && body(e)?.instanceGuid === ids.INSTANCE);
  if (!retrieveE) fail('no view/retrieve for the new request');
  if (!update0E) fail('no view/update adding the request (Salva)');
  if (!update1E) fail('no view/update changing the hours (Mostra ore → matita → Salva)');
  if (!actionE) fail('no workflow/action (Invia Richiesta)');

  const tokenize = (obj) => {
    let s = JSON.stringify(obj);
    for (const [k, v] of Object.entries(ids)) s = s.replaceAll(v, `{{${k}}}`);
    return JSON.parse(s);
  };
  // update1: envelope and schemas only — the rows are taken live from the response of update0.
  const u1 = body(update1E);
  for (const t of u1.inParameters[0].dataSet.tables) t.rows = [];

  const api = startE.request.url.replace(/\/workflow\/startOrResolveProcess.*$/, '');
  const result = {
    capturedAt: startE.startedDateTime,
    startUrl: tenantStart(startE) ?? api.replace(/\/api\/v1$/, '/'),
    apiBase: api,
    headers: Object.fromEntries(['x-cz-locale', 'x-cz-ct-locale'].map((h) => [h, header(startE, h)]).filter(([, v]) => v)),
    start: tokenize(body(startE)),
    retrieve: tokenize(body(retrieveE)),
    update0: tokenize(body(update0E)),
    update1: tokenize(u1),
    action: tokenize(body(actionE)),
  };
  const leftovers = Object.values(ids).filter((v) => JSON.stringify(result).includes(v));
  if (leftovers.length) fail(`per-request IDs still in the templates: ${leftovers.join(', ')}`);
  if (JSON.stringify(result.start).includes('{{')) fail('the start body depends on per-request IDs: the capture is not a new request');
  return result;
}

/** The absence list (view/retrieve with the most PERSONABSENCEEVENTS rows), or null. */
function listTemplate(entries) {
  const count = (o) => {
    if (Array.isArray(o)) return o.reduce((n, x) => n + count(x), 0);
    if (!o || typeof o !== 'object') return 0;
    if (o._cz_serialized === 'data-set-table') {
      return o.name === 'PERSONABSENCEEVENTS' && o.columns?.some((c) => c.name === 'ABSENCEPLANTYPENAME') ? (o.rows?.length ?? 0) : 0;
    }
    return Object.values(o).reduce((n, v) => n + count(v), 0);
  };
  const best = entries
    .filter((e) => ends(e, '/view/retrieve') && !body(e)?.workflowVLLInstance && body(e)?.customProperties?.EntityGuid)
    .map((e) => ({ e, n: count(resp(e)) }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n)[0];
  if (!best) return null;
  return {
    capturedAt: best.e.startedDateTime,
    body: body(best.e),
    pageUrl: header(best.e, 'referer') ?? null,
    apiBase: best.e.request.url.replace(/\/view\/retrieve.*$/, ''),
    startUrl: tenantStart(best.e),
    events: best.n,
  };
}

for (const harPath of hars) {
  const entries = (JSON.parse(readFileSync(harPath, 'utf8')).log?.entries ?? [])
    .filter((e) => e.request.method !== 'OPTIONS' && e.request.url.includes('/CezanneHR/api/v1/'));
  const ot = overtimeTemplates(entries);
  const list = listTemplate(entries);
  if (!ot && !list) fail(`${harPath}: neither an overtime request nor the absence list found`);
  if (ot) {
    templates = { ...templates, ...ot };
    console.log(`✓ overtime request flow from ${harPath} (captured ${ot.capturedAt})`);
  }
  // the absence list: keep the capture with the most requests (the dashboard widget lists only a couple)
  if (list && list.events >= (templates.list?.events ?? 0)) {
    const { apiBase, startUrl, ...keep } = list;
    templates.list = keep;
    templates.apiBase ??= apiBase;
    templates.startUrl ??= startUrl;
    console.log(`✓ absence list (${events} requests in the capture) from ${harPath}`);
  }
}

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(templates));
console.log(`✓ ${out} (${Math.round(JSON.stringify(templates).length / 1024)} KB)`);
