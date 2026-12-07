# Cezanne overtime automation — analysis

Goal: issue one "DDM Lavoro straordinario" request per day (e.g. 18:00–19:00) for a range of days without the manual click path.

## Manual flow today (per day)

1. Home → *Eventi Assenza* → select **DDM Lavoro straordinario** → **Richiedi permesso**.
2. Pop-up *Seleziona Tipo Assenza* → select **DDM Lavoro straordinario** again → OK.
3. Form: Data Inizio/Fine, Inizio/Fine (Mezzogiorno / Fine giornata), Causale *Straordinario diurno DDM*, Note → **Salva** (request is now *Bozza*).
4. **Mostra ore** → pencil on the day row → Ora Inizio/Ora Fine (PM) = 18:00/19:00 → **Salva**.
5. **Invia Richiesta** → back to home.

## Findings from the HAR capture (2026-12-07)

All calls go to `https://w3.cezanneondemand.com/CezanneHR/api/v1/…`, JSON, with headers `x-cz-locale: 1040` and `x-cz-ct-locale: 1040`. Tenant-, person- and plan-specific GUIDs are kept in `data/cezanne/constants.json` (git-ignored), not here.

### Calls per request (one day)

| # | UI step | Call | Notes |
|---|---|---|---|
| 1 | Richiedi permesso + pop-up | `GET absence/getAbsenceProcesses/{planCategoryGuid}/{absencePlanTypeGuid}/NEW/true` | Returns the process definition ("Richiesta DDM Lavoro straordinario Responsabile + HR") with its `parameters`. Constant: can be cached. |
| 2 | (opens the form) | `POST workflow/startOrResolveProcess` | Body `{ processGuid, startParameter: null, parameters }` = the parameters of call 1 with `VFSCategoryId` and `VFSEntityId` (= person GUID) filled. Returns `instanceGuid`, `currentTaskGuid`, `currentStateGuid`. |
| 3 | (opens the form) | `GET workflow/viewForTask/{taskGuid}/{instanceGuid}/{stateGuid}` | Returns `entityGuid` (the new absence event GUID, created server-side), the view GUID, the custom properties and the available actions (*Invia Richiesta*, *Elimina Richiesta*). |
| 4 | (opens the form) | `POST view/retrieve` | `{ viewGuid, customProperties, … }` → empty DataSet (table schemas + plan type row). Template for call 5. |
| 5 | **Salva** | `POST view/update` | `{ viewGuid, viewMode: 1, vllMode: "DEFAULT", customProperties, workflowVLLInstance, inParameters: [{ aodAlias: "PERSONABSENCEEVENTS", dataSet }] }`. The `PERSONABSENCEEVENTS` table carries one **added** row `["a", [values…]]`: dates `EFFECTIVEFROM/TO`, reason code (*Straordinario diurno DDM*), `COMMENT`, commences *Mezzogiorno*, finishes *Fine giornata*. The server computes the day detail from the work schedule (PM 14:00–18:00, 4 h) and returns it; status *Bozza*. |
| 6 | **Mostra ore → matita → Salva** | `POST view/update` | Same envelope; the `PERSONABSENCEEVENTDETAILS` row is sent as **modified** `["m", [new values…], [original values…]]` with `PMSTARTTIME 1900-01-01T18:00`, `PMENDTIME 1900-01-01T19:00`. The server recomputes hours (1 h, 0.125 days). |
| 7 | **Invia Richiesta** | `POST workflow/action` | `{ instanceGuid, taskGuid, actionParameter: { actionGuid: <Invia Richiesta>, notes: "", isPrivateNote: false, calledByAgent: false, draftToActualOverride: false } }`. Response `actionVerified: true`, next task = approval stage. |

Everything else in the capture (localization `resourceSet/*`, `lookup/retrieve`, `entityModel/profiles`, `vfs/getCategorySecurity`, dashboard, inbox counts, `session/heartbeat`) is UI support and not needed.

### DataSet format

Cezanne serialises .NET DataSets: each table has `columns` (name, type, extended properties) and `rows`, where a row is `["a", values]` (added), `["m", newValues, originalValues]` (modified) or a plain values array (unchanged). Values are positional, in column order. The update payload is large (~180 KB, 200+ columns) — the automation should take the DataSet returned by `view/retrieve` / the previous `view/update`, change only the needed cells, and send it back, rather than build it from scratch.

### Authentication

- Sign-in is Microsoft Entra ID → Cezanne session. `POST /CezanneHR/Authentication/Refresh` (form body) returns `access_token` (**expires in 300 s**) and a new `refresh_token`; the app refreshes about every 5 minutes and pings `session/heartbeat` every minute. After the idle timeout the heartbeat gets 401.
- The sanitized HAR strips `Authorization` and `Cookie`, so whether API calls carry `Authorization: Bearer …` or only cookies is still to be confirmed (DevTools → any `api/v1` call → Request Headers: header **name** only).
- Consequence: a standalone script would have to handle Entra sign-in and the 5-minute token rotation. Running the calls **inside the signed-in Cezanne tab** avoids both.

### Recommended design

Option C (in-page), implemented: the calls run as `fetch`es inside the signed-in Cezanne page (Edge window driven by the app), one day per request, checking `success`/`actionVerified` at each step; *Lascia in bozza* stops after call 6 (request left in *Bozza*) for a trial. See *Implementation* below.

## Implementation (PJM app)

- **UI**: dashboard → *Straordinario* (day and week view). Day with ‹ ›, hours 1–12 (options ending after 23:59 are disabled), start
  time (default 18:00, remembered), project (writes the note, editable), *Lascia in bozza* for a trial run. Requests already filed
  for the day are listed; after a request is sent the next day is selected.
- **Backend**: `backend/src/cezanne.ts` — `fileOvertime()` replays calls 2–7 (call 1 is constant and folded into the template) from
  `data/cezanne/templates.json`, changing only the per-request GUIDs, date, note and times. Checks: `result`/`success` on each
  step, exactly one hour row for the day, total hours = requested hours, `actionVerified` on submit. Any failure after *Salva*
  leaves the request in *Bozza* in Cezanne (message says so). Replay of the capture gives byte-identical bodies except the timestamps.
- **Sign-in**: none in the app. The calls run in a Cezanne tab of the browser the app is open in (your everyday, signed-in
  session) through the **PJM aid – Cezanne bridge** extension (`tools/cezanne-extension`, Manifest V3 for Chrome, Edge and Firefox
  128+; load it unpacked once, the dialog shows how for the detected browser). `main.js` (page world) notes the bearer token the
  Cezanne app sends, if any, and runs each call with the page's own `fetch`; `bridge.js` long-polls the app through `background.js`
  (`POST /api/cezanne/ext/poll`, answers to `/ext/result`), so no CORS or local-network prompt is involved. If no tab is connected,
  *Invia* opens Cezanne in a new tab (named `pjm-cezanne`, reused afterwards) and the job waits up to 3 minutes for it (sign in there
  if asked). After each request the extension brings the PJM tab back to the front. 401 → one retry after the page renews its token.
  An earlier version drove a separate Edge window with Playwright; it was dropped (the window could not be brought to the front).
- **Straordinari calendar** (menu → *Straordinari*): month grid with the hours of each day, coloured by status (approved /
  pending / draft), other absences (Ferie, Ex Festività…) as labels. Empty day → the overtime dialog on that day; day with a
  request → detail (status, reason, note, approver, submitted / answered, status history, start–end times when filed from the
  app). Source: the *Assenze* list view — `POST view/retrieve` `{ viewGuid: <list view>, customProperties: { EntityGuid: <person> },
  viewMode: 1, vllMode: "DEFAULT", retrieveGrants: true }`, ~1 MB with every absence request of the person (table
  `PERSONABSENCEEVENTS`: dates, `ABSENCEPLANTYPENAME`/`GUID`, `ABSENCESTATUSCODE` A / AP / R / DEL, `TOTALWORKINGHOURS`, `COMMENT`,
  `APPROVERNAME`, `WORKFLOWID` = the workflow instance of the request; `PERSONABSENCEEVENTSTATUSES`: the status history). Read through
  the Cezanne tab (*Aggiorna da Cezanne*, and automatically after each request filed) and cached in `data/cezanne/events.json`, so
  the calendar shows the last data even with no tab open. Hidden / deleted (DEL) requests do not count as "the day has a request".
- **Templates**: if Cezanne changes and a step fails, record one request by hand again (DevTools → HAR) and run
  `node tools/cezanne/build-templates.mjs <capture.har>`; then delete the HAR. The same script takes a HAR of the *Assenze* page
  for the calendar (`list`); several HARs can be given at once and are merged into the existing templates.json.
- **Not handled**: days for which Cezanne computes no hour row (weekend / holiday with no schedule) stop after *Salva* with the
  request in *Bozza*; *Straordinario notturno* or other reasons would need a capture with that reason.

## Capture (one time)

1. Open Cezanne, DevTools (F12) → **Network**, tick **Preserve log**, filter **Fetch/XHR**, clear the list.
2. Do the full flow for **one** day (steps 1–5 above).
3. Right-click the list → **Save all as HAR (with content)** → save as `data/cezanne/overtime-<date>.har` (git-ignored).
4. `node tools/cezanne/har-extract.mjs data/cezanne/overtime-<date>.har` → writes `overtime-<date>.flow.md` (call sequence, bodies, credentials redacted).
5. Share the `.flow.md` with Claude for the endpoint analysis. Never share or commit the raw `.har`: even the DevTools "sanitized" export keeps the refresh token in the body of `Authentication/Refresh` and the access tokens in its responses.

## What to look for in the flow

- **Auth**: bearer token from Entra ID (MSAL, short-lived) vs. Cezanne session cookie; anti-forgery header if any.
- **Create draft**: the call fired by *Salva* (likely `startOrResolveProcess` / a POST on the absence object) — returns the request ID.
- **Edit hours**: the call fired by the row *Salva* in *Dettaglio Evento Assenza* — body with Ora Inizio/Ora Fine.
- **Submit**: the call fired by *Invia Richiesta* (process transition on the same ID).
- Which IDs are constants (absence type, causale, employee) and which are per request.

## Automation options (to choose once the flow is known)

| Option | How | Pros | Cons |
|---|---|---|---|
| A. Direct API replay | Backend calls the 3–4 endpoints per day with the token copied from the browser (or read by the built-in browser) | Fast, batch of 20 days in seconds | Internal, undocumented API — may change; token expires; needs HR/IT ok |
| B. Browser automation | Claude's built-in browser / Playwright clicks the same path, one day at a time | No reverse engineering, uses the normal Entra sign-in | Slower, breaks on UI changes |
| C. Hybrid | Browser only for sign-in, then `fetch` from inside the page context (same cookies/token) | No token handling outside the browser | Still depends on internal API |

Non-goals: storing Entra credentials, bypassing MFA, or sending requests without a final review of the day list.
