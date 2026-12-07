#!/usr/bin/env node
// Builds data/cezanne/templates.json — the request bodies the app replays to file a Cezanne overtime request
// ("DDM Lavoro straordinario") — from a HAR capture of ONE request done by hand in the browser:
// Richiedi permesso → Salva → Mostra ore → matita → 18:00/19:00 → Salva → Invia Richiesta.
// The per-request GUIDs (workflow instance, task, absence event) become {{INSTANCE}}, {{TASK}}, {{ENTITY}} (the state GUID is the
// process definition's first stage, the same for every request, and is also inside the start body);
// everything else (person, plan, process, reason code, Mezzogiorno / Fine giornata, schemas) is kept as captured.
// Re-run it on a new capture if Cezanne changes and the app reports a failed step.
//
// Usage: node tools/cezanne/build-templates.mjs <capture.har> [out=data/cezanne/templates.json]
// The output holds your name, e-mail and Cezanne IDs: it stays in data/ (git-ignored).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const [harPath, outArg] = process.argv.slice(2);
if (!harPath) {
  console.error('Usage: node tools/cezanne/build-templates.mjs <capture.har> [out.json]');
  process.exit(1);
}
const out = resolve(outArg ?? 'data/cezanne/templates.json');
const fail = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

const entries = (JSON.parse(readFileSync(harPath, 'utf8')).log?.entries ?? [])
  .filter((e) => e.request.method !== 'OPTIONS' && e.request.url.includes('/CezanneHR/api/v1/'));
const body = (e) => JSON.parse(e.request.postData?.text ?? 'null');
const resp = (e) => {
  let t = e.response.content?.text ?? '';
  if (e.response.content?.encoding === 'base64') t = Buffer.from(t, 'base64').toString('utf8');
  return t ? JSON.parse(t) : null;
};
const ends = (e, p) => new URL(e.request.url).pathname.endsWith(p);
const header = (e, name) => e.request.headers.find((h) => h.name.toLowerCase() === name)?.value;

const startE = entries.find((e) => ends(e, '/workflow/startOrResolveProcess') && resp(e)?.result);
if (!startE) fail('no successful workflow/startOrResolveProcess in the capture');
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

const ref = header(startE, 'referer') ?? '';
const tenantMatch = /^(https:\/\/[^/]+\/CezanneHR\/-\/[^/]+\/)/.exec(ref);
const api = startE.request.url.replace(/\/workflow\/startOrResolveProcess.*$/, '');
const templates = {
  capturedAt: startE.startedDateTime,
  startUrl: tenantMatch?.[1] ?? api.replace(/\/api\/v1$/, '/'),
  apiBase: api,
  headers: Object.fromEntries(['x-cz-locale', 'x-cz-ct-locale'].map((h) => [h, header(startE, h)]).filter(([, v]) => v)),
  start: tokenize(body(startE)),
  retrieve: tokenize(body(retrieveE)),
  update0: tokenize(body(update0E)),
  update1: tokenize(u1),
  action: tokenize(body(actionE)),
};
const leftovers = Object.values(ids).filter((v) => JSON.stringify(templates).includes(v));
if (leftovers.length) fail(`per-request IDs still in the templates: ${leftovers.join(', ')}`);
if (JSON.stringify(templates.start).includes('{{')) fail('the start body depends on per-request IDs: the capture is not a new request');

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(templates));
console.log(`✓ ${out} (${Math.round(JSON.stringify(templates).length / 1024)} KB) — captured ${templates.capturedAt}, start page ${templates.startUrl}`);
