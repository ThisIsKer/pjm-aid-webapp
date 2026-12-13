# PJM aid — Architecture

Personal project-management aid for Sebastiano (DDM). Runs locally on the Windows laptop, never exposed to the network.
It answers four questions: **how are my projects doing, what is due, which mails do I owe a reply, which projects are missing documentation.**
A fifth page shows what the **PJM secretary** (`pjm-secretary` skill) extracted from mail, Teams and documents: what waits on
me, what I wait on, risks, dates, decisions and documentation proposals (§5b).

## 1. Big picture

```
 ┌───────────────────────────── Claude (Cowork) ─────────────────────────────┐
 │  pjm-sync skill  (on demand / scheduled task every weekday morning)        │
 │   • Jira (Atlassian connector)       → epics, phases, due dates, estimates │
 │   • Outlook (Microsoft 365 connector)→ mail triage + calendar (meetings)   │
 │   • SharePoint/Teams (M365)          → project documentation check         │
 │   • Confluence (Atlassian)           → product documentation check         │
 │   writes ──► data/inbox/snapshot.json                                      │
 └────────────────────────────────────────────────────────────────────────────┘
                                   │
                                   ▼
 ┌──────────────── Local machine (127.0.0.1) ────────────────┐
 │ backend/  Node 24+ · TypeScript (native type stripping)    │
 │   Express 5 REST API  :4310                                │
 │   SQLite via built-in node:sqlite  → data/pjm.db           │
 │   watches data/inbox/ and imports each new snapshot        │
 │   "Sync now" → claude -p (Claude Code) runs pjm-sync here  │
 │   backend/src/mcp.ts: stdio MCP server over the REST API   │
 │                                                            │
 │ frontend/ Angular 22 · standalone · signals · httpResource │
 │   dev: ng serve :4200 (proxy /api → :4310)                 │
 │   prod: built bundle served by the backend on :4310        │
 └────────────────────────────────────────────────────────────┘
```

**Why this split.** Claude already has authenticated access to Jira, Outlook, SharePoint and Confluence through the
Cowork connectors. Letting Claude do the collection and judgement work ("does this thread need *my* reply?",
"is this spec the current one?") avoids an Entra ID app registration for Microsoft Graph, avoids storing tokens
locally, and gives better triage than fixed rules. The app stays simple: a registry you own plus a viewer of
what Claude found.

## 2. Tech choices

| Area | Choice | Reason |
|---|---|---|
| Frontend | Angular 22, standalone components, signals, `httpResource`, lazy routes | Modern Angular defaults; no NgModules |
| UI | Plain SCSS design tokens (no component library yet) | Keep the skeleton light; PrimeNG can be added when we need Gantt/timeline |
| Language | Italian by default, English in **Settings** (gear icon next to the logo); runtime `I18n` service + `t` pipe, choice kept in the browser | Same build for both languages |
| Theme | Light / dark / system in **Settings**; CSS custom properties in `styles.scss`, dark values under `:root[data-theme='dark']`, `Theme` service (`core/theme.ts`) | Easier on the eyes; no rebuild |
| Backend | Node ≥ 24 running `.ts` directly (type stripping), Express 5 | No build step for the backend; same language as the frontend |
| DB | SQLite through built-in `node:sqlite` | Zero native dependencies → no Visual Studio Build Tools on Windows |
| Repo | npm workspaces (`backend`, `frontend`) + `concurrently` | One `npm install`, one `npm run dev` |
| Security | Listens on 127.0.0.1 only; real data in git-ignored `data/` | Client names, mails and links never reach GitHub |

## 3. Projects come from Jira

Every DDMD epic assigned to Sebastiano becomes a project automatically at the first sync (id = epic key,
name = epic summary, client = text before the first " - "). Epics where he only owns phases (someone else's
epic) become **contributor** projects. In the Projects page he can:

- **merge** epics into one project with "Merge epics into" (e.g. "Mevis - FEI Slovacchia" + "Tecnica - FEI Slovacchia") — the emptied
  project is hidden;
- **hide** projects he doesn't want on the dashboard;
- set **his own RAG status**, which is shown next to the Jira-derived one;
- put projects into **custom groups** he creates (name + colour; table `project_groups`, `projects.group_id`).
  Groups are a pure organisation layer, separate from merging epics ("Merge epics into"): the Projects page
  shows one section per group (ungrouped last), and the dashboard's Projects panel shows group header rows and a
  group filter. Deleting a group leaves its projects ungrouped.

The navigation menu is hidden: a narrow rail shows the PJM aid logo (click → the menu slides in) and the settings gear.
The dashboard fits the window: KPIs on top and four panels (today's activities, today's meetings, projects,
deadlines), plus the to-do list as a full-height column on the right (quick add, open tasks by due date) — each
with its own scrollbar, the page itself never scrolls. The project page follows the same layout: Jira phases,
"My view" (status, phase override, SharePoint link, note, other deadlines), documentation (wide column) and mail. Sync controls (last sync, Sync now with its
scope, import snapshot, daily auto-sync) live in **Settings**.

**Daily auto-sync.** At the first opening of the day the app calls `POST /api/sync/auto`; the backend starts a
"Sync now" (origin `auto`) unless a sync job already started today or a snapshot was imported today (e.g. from
Cowork). Scope: Jira + mail + calendar, plus documentation on Mondays (both switchable in Settings, kept in the
browser). While it runs, a blocking layer shows the same step list as Settings; it can be closed (the sync goes
on, a "Sync running…" chip stays in the sidebar) and closes by itself when the sync ends well. Every page reloads
its data when a sync ends (`SyncService.completed`).

A project created from Jira is hidden automatically when none of its epics is reported open anymore.
`data/seed.json` is now only needed for the documentation checklist template and for non-Jira projects.

### Jira rules (same as the `controllo-pm` skill) — `backend/src/flags.ts`

Phases = direct children of the epic (Story/Task), open = `statusCategory != Done`.

| Flag | Rule |
|---|---|
| overdue | due date in the past |
| at risk | due within 14 days and remaining estimate > 0.5 day × working days left (Mon–Fri, tomorrow → due date) |
| missing due / start / estimate | `duedate` / `customfield_11738` / `timeoriginalestimate` empty |

Project **Jira RAG**: red = ≥ 1 phase overdue · amber = ≥ 1 at risk · green = open phases on track ·
grey = no open phases or none has a due date. **Current phase**: the latest of
Analisi → Implementazione → Test interni → UAT → Live → Post GoLive that has started; otherwise the next one
with its start date. SAL/Allineamenti runs in parallel and is ignored for this. Phase names are normalised from
the Jira summary ("… - UAT e Rework - CB" → UAT, "… - Live VB" → Live).

Flags are computed when the API is called, so "overdue" moves with the calendar even between syncs.

## 4. Data ownership

Every field has exactly one owner, so a Claude sync never overwrites a decision you made.

| Entity | You own | Claude owns (via snapshot) |
|---|---|---|
| Project | name, client, phase override, **status (RAG)**, PM note, SharePoint URL, Confluence space, mail keywords/domains, active | creation from epic, `suggestedStatus`, `suggestedReason` |
| Jira epic | which project it belongs to | summary, status, dates, assignee, mine, active |
| Deadline | manual deadlines | Jira phases (dates, estimates, assignee, status, open sub-tasks) |
| Mail thread | `userState` (open/done/snoozed), `snoozedUntil`, project re-assignment | subject, counterpart, category, urgency, summary, link, last message, colleague reply (by, org, at) |
| Doc requirement | the checklist (template + per project), `waived`, **OK** (`confirmedAt`, `confirmedRef`), a location you chose (`pinned`) | `checkStatus`, `foundUrl`, `foundPath`, `foundModifiedAt`, `checkedAt` |

Rules applied on import:

- A newer message on a thread you closed or snoozed **re-opens** it; a thread's project, once set, is never
  overwritten by Claude.
- With `"complete": true`, Jira phases and epics missing from the snapshot are closed (and Jira-created projects
  without open epics hidden). **Mail is incremental**: only threads seen in the run's window are upserted, nothing is
  closed by absence.
- `projectFolders` sets the SharePoint folder Claude found (and the project's SharePoint link if you haven't set one).
- Unknown project / requirement ids are skipped and reported as warnings (visible in `sync_runs`).
- An identical snapshot (same SHA-256) is not imported twice.

## 5. Mail triage and documentation checks (phase 3)

**Mail** — each sync reads Inbox and Sent Items for the window since the last sync (first run: 2 working days,
max 14), or for an explicit window of the last 1–14 days chosen next to **Sync now** (or asked to the skill), drops noise (Jira/Teams notifications, auto-replies, distribution lists), groups by subject and classifies
each relevant thread: *needs_reply* (last message not mine and it asks me something), *waiting* (my message is
last and expects an answer), *fyi* (project-relevant information). Thread id = `mail:` + slug of the subject
without R:/RE:/I:/FW: prefixes (`normalizeSubject` in `flags.ts`). Open threads from previous runs are re-checked
against Sent Items, so a thread you answered moves to *waiting*. When a DDM or Archiva colleague replied, the
thread carries `colleagueReply` (name, org, time): the Mail page and the project's mail panel show a "replied by"
badge (green when it is the latest message) and the Mail page can hide threads a colleague already answered.

**Documentation** — the checklist template in `data/seed.json` (`docTemplate`) is re-read at every start and
aligned on every project (items added/removed; check results and waivers kept). Each item has the phase that
produces it and `requiredFrom` (default: the next phase), so a document only counts as a gap once the project —
by its Jira current phase — has reached that point. `clientMatch` limits items (e.g. product documentation in
Confluence only for "Tecnica" epics). Claude always looks in the DDM standard SharePoint layout
`Delivery/Progetti Clienti/<Client>/<Year>/<Project>` (year = project start; 0–8 phase folders and
99 "shared with customer"): one `sharepoint_search` per project folder lists every file with its path and last
change; each non-waived checklist item is reported `present` (link, path below the project folder, `modifiedAt`)
or `missing`, and Confluence for product pages. Doc checks are heavier, so they run with the docs scope (on
request, or the Monday auto-sync); results are sticky until the next check.

**Document states** (`docState` in `projects.ts`): **ok** = you pressed OK and the file is unchanged since
(`confirmedRef` = file URL + `modifiedAt` at that moment; OK on a document Claude can't find = "present elsewhere",
always ok) · **new** = found, never confirmed · **updated** = a different file or a newer `modifiedAt` than the one
you confirmed · **missing** · **unchecked** · **waived** ("Not needed"). Red counters = missing documents that are
due; yellow = new + updated. The Documentation page shows one square tile per project with the two counters (search box on top: project, client or phase);
a tile opens the checklist with "Where" (file link, sub-folder, last change — or the project folder and the expected
sub-folder), state, and the **Ok** / **Not needed** buttons (same cells on the project page).

**SharePoint on this PC (OneDrive)** — `backend/src/localsp.ts`. The DDM SOLUTIONS library is synced by OneDrive
(`%USERPROFILE%\OneDrive - Archiva Group\DDM SOLUTIONS - Documenti\Delivery\Progetti Clienti`, editable in Settings
together with the matching web address). The backend reads only names, dates and sizes (never file content, so
online-only placeholders stay online-only):
- **project folder**: the project's SharePoint link if it points inside Progetti Clienti, otherwise found by itself —
  client folder (name match, e.g. "G.D. DORIGO S.P.A." → "GD Dorigo"), year of the project start (then next,
  previous, newest), project folder sharing at least one specific word with the epic topic (synonyms FEI/FE,
  DE/Germania, FR/Francia, SK/Slovacchia…); the found folder is saved as the project's SharePoint link;
- **file list** → `project_files` (`files_source = 'local'`), used by the folder browser;
- **documents**: each non-waived SharePoint checklist item is matched by keywords on the file name (folder names
  count less; the item's `locationHint` folder is preferred; "0. Offerta" ignored; newest wins). Defaults per title,
  overridable with `"keywords": [...]` on a `docTemplate` item in `data/seed.json`;
- when: at start, on every change under the folder (Windows recursive watch, 10 s debounce), every 15 minutes, on
  "Read again" in Settings and when the folder browser opens.
For these projects Claude's SharePoint results are ignored and the registry marks them `localScan: true`, so the
skill skips SharePoint for them. Projects without a folder on the PC keep the Claude check.

**Choosing the file yourself** — the pencil in the "Where" cell opens *Where is this document?*: browse the
project folder (sub-folders, files with their last change, search across the whole folder) and pick the file, or
type a path below the project folder / paste a link. The folder tree is read live from the OneDrive copy on the PC
(re-read when the dialog opens); for projects without a folder on the PC it comes from the listing Claude writes at
each documentation check (`files.json` → snapshot `projectFiles` → table `project_files`). The chosen location is **pinned**: Claude's
matching no longer changes it, and at each new listing the app follows that file (newer date → *updated*; file gone
→ *missing*, shown as "No longer there"). Choosing a file counts as OK for its current version. "Back to automatic
detection" removes the pin.

Default checklist (edit freely): Documento di analisi · Open Topics Log · Verbale system test · Testbook UAT ·
Verbale di collaudo UAT · Piano di cutover / go-live · Documentazione di prodotto aggiornata (Confluence, Tecnica only).

**Day plan (dashboard "Today's activities / meetings")** — `GET /api/today` (`backend/src/today.ts`). On weekends it
plans the next Monday. *Activities*: open Jira phases assigned to me whose planning covers the day
(start ≤ day ≤ due) plus overdue ones, and manual deadlines due; hours for the day = remaining estimate ÷ working days
left to the due date (overdue = all remaining; min 0.25 h); phases with 0 h left are folded away ("close in Jira?").
*Meetings*: Outlook events of the day, synced with mail (range: today → end of the next working day), labelled with
the client when its name appears in the subject or an attendee's domain; Teams join link when present. The header
shows the load (activity hours + meeting hours vs 8 h). A Day / Week toggle (remembered in the browser) switches the card to
**the week** — `GET /api/week`: the next 5 working days from the plan day; each phase's remaining estimate is burnt
down day by day (hours = what is left ÷ working days to the due date), so the days add up to the estimate; overdue
phases take all their remaining hours on the first day; items without an estimate and manual deadlines show on
their due day. Meeting hours per day come from the synced calendar (today and the next working day).

**UAT / go-live calendar** (`/uat-golive`) — `GET /api/uat-golive`: the UAT and Live phases (phase name via
`canonicalPhase`, Jira + manual deadlines) of the active projects, drawn as bars on a 3/6/12-month timeline, one row per
project; closed phases hidden by default, phases without dates listed below.

Jira status labels in the UI: red → **Critical / Critico**, amber → **Warning / Attenzione**, green → **Ok**,
grey → n/a.

**To-do list** — page *To-do*, table `todo_tasks` (`backend/src/todo.ts`). Tasks live only in the app: title, note,
due date, importance (★) and an optional project; with search and a project filter; completed ones are hidden (*show completed* lists those of the last 14 days).
One list ordered by due date (no date last, important first on the same day); new tasks default to today. Overdue
tasks are **Critical** and tasks due within 2 days (today included) **Warning** (`core/todo-urgency.ts`), with a red /
amber mark; the same list appears on the dashboard.

**Automatic to-dos from Jira** — `backend/src/autotodo.ts`. For active projects where Sebastiano is PM, each rule
(phase(s), title with `{project}`, anchor = phase start or end, days before) creates a to-do once the anchor is ≤ 14
days away, due on the anchor date, linked to the project, marked *auto*, with a note naming the Jira phases. Several
phases in a rule (Implementazione + Test interni) count from the earliest start. Each rule fires once per project
(`auto_todo_log`, so a deleted task does not come back); while the task is open and its due date untouched it follows
the phase when Jira moves it. Phases whose anchor is more than 7 days in the past are skipped (no flood for old
phases). Runs after every snapshot import, at start and every hour; on/off and "Check now" in Settings, rules
replaceable with `"autoTodos"` in `data/seed.json`. Default rules: Analisi → analysis documents, analysis meetings;
Implementazione / Test interni → use cases, check with the implementation team, testbook; UAT → test cases, share
testbook, issue list, first UAT meeting; Live → go-live date, check issue list; Post GoLive → post go-live issue list,
end-of-hypercare communication (14 days before the end).
Titles are localised at display time: the task stores the rule id (`auto_rule`), the phase info (`auto_info`) and the
project name, and the API returns `autoTitles` { it, en } (rules carry `titles`; renaming a task keeps your title).
On the **project page**: *Create automatic to-dos* runs the rules for that project right away — every coming phase
(no 14-day wait), also for projects where Sebastiano is not the PM, re-creating deleted ones without duplicating
existing ones — and *Delete automatic to-dos (n)* deletes all of them (completed too); deleted ones are not re-created
by the hourly run. The same two buttons are on each row of the **Projects** page (column *Automatic to-dos*).

**Jira work log** — `backend/src/jira.ts`, `shared/worklog-dialog.ts`. *Log hours* on the dashboard's day view (or
*Log the week* on the week view) opens a dialog with a Day / Week switch (remembered in the browser) and a date:
**Day** = that day's Jira activities from the day plan; **Week** = Monday–Friday of that date's week from the week
plan (burn-down), grouped by day with each day's selected hours vs available. Proposed hours = the hours planned for
that day on each issue, net of what is already logged on that issue that day; totals turn amber when they exceed the
working day minus meetings (and what is already logged). *Select all / Deselect all* (and the header checkbox) act on
every row not logged yet, the checkbox on a day row on that day; hours are kept when deselecting. Each row can be
unticked, changed (quarter hours) and given a description;
*Log in Jira* writes one work log per issue, results show per row (✓ / error), each call is kept in `worklog_entries`
and the local remaining estimate drops right away (the next sync brings Jira's figure).
- **Through Tempo** (when a Tempo API token is saved): `POST https://api.tempo.io/4/worklogs` with the issue's numeric
  id, my accountId, date, start 09:00, time spent, description (default "Working on issue KEY") and the remaining
  estimate lowered by the time spent — the same entry Tempo's "Log time" dialog makes. "Already logged" comes from
  `GET /4/worklogs/user/{accountId}?from=&to=`, so it includes everything in my Tempo timesheet for the day.
- **Straight to Jira** (no Tempo token): `POST /rest/api/3/issue/{key}/worklog?adjustEstimate=auto`; Tempo copies it.
  Here "already logged" only sees logs made through Jira (Tempo-made ones are authored by "Tempo Timesheets").
Authentication (Settings → Jira): Atlassian e-mail + **Jira API token** (always needed: identifies me via
`/rest/api/3/myself` and resolves issue keys to ids through `/rest/api/3/search/jql`) and the **Tempo API token**
(Tempo → Settings → API integration), checked by reading today's Tempo work logs. Both live only in `app_settings` in
the local database (`data/`, git-ignored) and are never returned by the API. Claude is not involved: logging is
deterministic and instant, and works without a sync.

**Moving a phase by a week** — every phase in the dashboard's deadlines card shows *−1 wk* / *+1 wk* (the overdue
and at-risk KPI tiles filter the card to those phases). `POST /deadlines/:id/shift { days: ±7 }` reads the Jira phase's
`duedate` and Planning End (`customfield_11906`), moves both by the same days (Planning End only when set) with
`PUT /rest/api/3/issue/{key}` (same Jira API token; if Planning End is not editable the due date still moves and a
warning is shown), then updates the local row so the dashboard follows at once; manual deadlines change only
locally. Start dates (`customfield_11738`, Planning Start) are not touched.

**Completing a phase** — overdue and at-risk phases also show *✓ Complete*. `GET /deadlines/:id/complete` is a dry run
shown inline for confirmation; `POST` does it: the phase goes to a "done" status (Jira transition whose target is in
the *done* category, e.g. Completato) and the phases **next in line** go to *In Corso*. Next in line = among the epic's
other open phases (`parent = EPIC AND statusCategory != Done`), those with the earliest start date after this phase's
start — all of them when they share that date. Of that group only the ones still *to do* are started (the ones
already in progress are listed, STANDBY is never chosen); later phases are left alone. Local rows are updated right
away (done phase leaves the dashboard). Manual deadlines are only marked done.

## 5b. Secretary page

The `pjm-secretary` skill (`.claude/skills/pjm-secretary/`) keeps a **ledger** in `data/ledger/` (git-ignored): per
project the extracted items (decision, open point, action, question, waiting-on, technical, date, risk — each with its
source message), mail/Teams threads with their reply state, documentation proposals, day event logs, end-of-day recaps
and run reports. The ledger has one writer, `tools/secretary/ledger.mjs`, which merges a small delta file per run
(`ledger.mjs apply`). The app follows the same rule — `backend/src/secretary.ts`:

- **reads** the ledger files directly to build the page (nothing is copied into SQLite);
- **writes** only through `ledger.mjs apply`: *Done / Resolved / Received* on an item → a delta with
  `{ op: "close" }` (`run.mode: "cleanup"`); *Approve / Reject / Undo approval* on a proposal → a delta with
  `proposalUpdates` (`run.mode: "apply"`). The delta lands in `data/ledger/inbox/delta-…-app.json`, `run.notes` say
  "PJM aid app" (the run reports list hides these unless asked). If apply fails nothing is written and the delta is
  removed. **Approving does not touch the document**: approved proposals are applied in Claude Code
  ("applica le proposte approvate", `references/review.md`), which re-checks that the file hasn't changed and asks
  permission for the edit;
- maps ledger project ids (Jira epic keys) to app projects through `jira_epics`, so merged epics show under the project
  they were merged into; `_unassigned` threads are "To sort", `_internal-…` buckets "Internal: …".

**Page** (`/secretary`, same frame as the dashboard): last mail/Teams read and last recap, a project filter
(remembered in the browser; `?project=<id>` from the project page), **Read mail and Teams** / **Write the recap**
(the skill through Claude Code headless, like Sync now: `secretary_jobs`, one run at a time, 25-minute timeout, steps,
denied tools and Claude's report). KPIs — waiting on me (incl. mails to answer), waiting on others, open risks, dates
within 14 days, proposals to decide (and approved ones to apply), threads to sort — each brings its list into view.
Four panels:
- **Waiting on me** — open actions / questions / open points owned by `me`, actions and questions without an owner
  (flagged), threads `needs_reply`; sorted overdue → urgent → due date → oldest. Red edge = overdue, amber = urgent or
  due within 2 days. Then the threads to sort.
- **Waiting on others** — `waiting_on` items, actions/questions owned by someone else, threads `waiting` (longest
  waiting first); then open points owned by others.
- **Risks, dates and decisions** — open risks, `date` items within 14 days, decisions and technical notes of the last
  7 days, documents changed by others (`docChanges`).
- **Documentation proposals** — pending, stale (document changed since) and approved, with target file, rationale,
  the proposed changes and their sources.

Right column: **Recap** (any `recaps/<date>.json`, links resolved like `recap-render`), **Day** (the day's events,
previous/next day) and **Runs** (the app's last secretary run with live progress, then `runs/*.md` reports).
The dashboard shows a *Waiting on me (secretary)* KPI when a ledger exists, and the project page's mail panel gets a
*Mail / Secretary* toggle with that project's open entries.

**`data/registry.json`** — written by the backend after every import and every change made in the UI; the skill
stages it to know projects, current phases, SharePoint folders, the checklist with `required` flags, open mail
threads and the last sync time.

## 5c. Voice listening

Optional, off by default (**Settings → Voice listening**). The feature switch shows a microphone button in the left
rail and a *Listening* tab on the Secretary page; **listening** itself is a second switch (the mic button), kept by the
backend and **always off after a backend restart**. `backend/src/voice.ts`, `frontend/src/app/core/voice.ts`:

- **Capture (browser):** while listening is on, one tab of the app (Web Locks) opens the microphone; an AudioWorklet
  feeds an energy-based speech detector (adaptive noise floor, 0.4 s pre-roll, ends after 0.9 s of silence, max 28 s);
  each speech segment is resampled to 16 kHz mono WAV and posted to `/api/voice/segments`. Nothing is recorded
  between segments. After a page reload the browser may suspend audio until the first click (amber mic).
- **Transcription (backend):** a local **whisper.cpp server** (`tools/whisper/bin/whisper-server.exe` + the newest
  `tools/whisper/models/*.bin`, installed by `tools/windows/install-whisper.ps1`; paths, threads and language in
  Settings) is **spawned when listening goes on and killed when it goes off**, on `127.0.0.1:4311`
  (`PJM_WHISPER_PORT`). An already running server can be used instead (`voice.url`). Known Whisper hallucinations
  (subtitle credits, "thanks for watching", bare "grazie") and bracketed noise tags are dropped.
- **Storage:** text only, appended to `data/voice/YYYY-MM-DD.md` as `- HH:MM:SS text` (local time). Audio never touches
  the disk. Lines can be deleted from the Secretary *Listening* tab.
- **Automatic start / stop** (Settings): *start N minutes before each meeting* (default 5) — the backend reads
  `calendar_events` and reports `autoStartDue` in `/voice/status`; the open page (polling every 10 s) starts listening
  with `{ on: true, auto: true }`. Once per meeting: a meeting whose window (N min before → end) passed while listening
  was on, or that was auto-started, is never auto-started again, so a manual stop sticks (in memory; cleared by a
  backend restart). *Stop after M minutes without speech* (default 10, 0 = never): counted from the last transcribed
  line, never before the start of a meeting that is due (waiting in the lobby). Needs the app open in the browser.
- **Safety stop:** without segments or heartbeats for 3 minutes (tab closed, PC asleep) listening switches itself off
  and the whisper server is stopped. `stop-pjm.ps1` also stops a whisper server left on port 4311.
- **Secretary:** `ledger.mjs voice` prints the lines since `lastRun.voice`; the pjm-secretary ingest turns them into
  items with source `{ kind: "voice", ref: "<date> <time>" }` and advances `lastRun.voice`.

- **Discussions and calendar** (`backend/src/voice-day.ts`): the day's lines are grouped into discussions and
  matched with the Outlook meetings in `calendar_events` (synced by pjm-sync). A line belongs to the meeting it falls in
  (5 min before the start to 10 min after the end; overlapping meetings → the one that started last); lines outside
  meetings are split at pauses longer than 5 minutes. Meetings get a client and candidate projects from the client name
  in the subject or an attendee's e-mail domain (common-word client names such as "Tecnica": domain only). The result is
  also written to `data/voice/<date>.context.json`, so `ledger.mjs voice` prints a `###` calendar header before each
  discussion. The Secretary *Listening* tab is a timeline: discussions (meeting or conversation, transcript, summary)
  and the meetings of the day without audio.
- **Riassumi:** starts a secretary run in mode `summary` (`secretary_jobs`, same runner as ingest/recap) with the window,
  the calendar context and the output file in the prompt; the skill (`references/summary.md`) writes
  `data/voice/summaries/<date>_<HHMMSS>-<HHMMSS>.md` (front matter + Summary / Discussed / Decisions / Actions / Open
  questions / Technical details), a copy in the project's personal folder (`Riunioni\`), and applies a delta with the
  items (source `voice`) and a `note_updated` event. A summary is shown on the discussion whose time range it overlaps;
  "Redo summary" overwrites it.
- **Meeting minutes** (`backend/src/minutes.ts`, page `/minutes`): lists the discussions matched with a calendar meeting
  (last 7–90 days). "Create minute" writes `data/voice/minutes/<date>_<HHMMSS>-<HHMMSS>.input.md` (calendar header +
  transcript) and runs the **pjm-minutes** skill headless with `--model sonnet --effort medium` (`PJM_MINUTES_MODEL`,
  `PJM_MINUTES_EFFORT`): one Read, two Writes → `<base>.it.md` and `<base>.en.md` (same content, translated). No ledger
  writes. One run at a time, job kept in memory; each row has an IT / EN switch choosing the minute shown.

Settings live in `app_settings` (`voice.enabled`, `voice.language`, `voice.exe`, `voice.model`, `voice.threads`,
`voice.url`, `voice.autoStart`, `voice.autoStartMinutes`, `voice.silenceStopMinutes`); voice API calls don't trigger the registry export.

### Calendar sync (every 15 minutes)

`backend/src/calendar-sync.ts`: this week's Outlook calendar only (Monday → next Monday; Saturday/Sunday the coming
week), through the light **pjm-calendar** skill run headless with `--model sonnet --effort medium`
(`PJM_CALENDAR_MODEL`, `PJM_CALENDAR_EFFORT`). Manual: "Sync calendar" (dashboard meetings card, Settings → Sync).
Automatic: Settings toggle → `app_settings.calendar.auto` (off by default); a backend timer starts a run every 15
minutes while it is on (first run when switched on, then ~2 min after a backend start), skipping slots while a full
"Sync now" is running. The skill writes `data/inbox/calendar.json` (`build-snapshot.ts --calendar-only`: schema v2
with only `calendar`, no `complete`); the backend imports just its calendar section (`applyCalendar`), keeps the file
hash and time in `app_settings` (`calendar.lastHash`, `calendar.lastSyncAt`) and **never writes `sync_runs`**, so the
mail window, "last sync" and the daily auto-sync are unaffected. Jobs are kept in memory.

### Cezanne overtime (dashboard → "Straordinario")

`backend/src/cezanne.ts` files one Cezanne HR "DDM Lavoro straordinario" request per day (date with ‹ ›, hours 1–12 from a
start time — default 18:00 —, project → note `Lavoro straordinario sul cliente <client>, progetto "<name>"`, optional
"leave as draft"). It replays the 6 calls of the Cezanne UI from `data/cezanne/templates.json` (built by
`tools/cezanne/build-templates.mjs` from a HAR of one request done by hand; details in `docs/CEZANNE.md`). No sign-in in
the app: the calls run in a signed-in Cezanne tab of the user's own browser through the **PJM aid – Cezanne bridge**
extension (`tools/cezanne-extension`, loaded unpacked in Chrome / Edge / Firefox), which long-polls
`/api/cezanne/ext/poll` and runs each call as a `fetch` of the Cezanne page; the dialog opens that tab when none is
connected. The app stores no password or token. Filed requests are logged in `data/cezanne/log.json`. One job at a
time, kept in memory. The **Straordinari** page (`/overtime`) shows the requests in a month calendar (hours per day, status
colour, other absences); empty day → the overtime dialog, day with a request → its detail. Its data is the Cezanne
"Assenze" list read through the same tab (`view/retrieve`, template `list`) and cached in `data/cezanne/events.json`.

## 6. Database schema (v15)

`projects` · `project_groups` · `project_files` · `todo_lists` · `todo_tasks` · `jira_epics` · `deadlines` (+ view `v_deadlines` resolving each phase's project through its epic) ·
`mail_threads` · `calendar_events` · `doc_requirements` · `doc_template` · `sync_runs` · `sync_jobs` · `secretary_jobs` — see `backend/src/db.ts`.
Migrations are append-only and tracked with `PRAGMA user_version` (v3 adds `projects.sharepoint_folder_uri`,
`required_from` / `client_match` / `from_template`; v4 adds `sync_jobs` for "Sync now"; v5 adds `calendar_events`; v6 adds `project_groups` + `projects.group_id`; v7 adds `sync_jobs.origin` and `doc_requirements.found_path / found_modified_at / confirmed_at / confirmed_ref`; v8 adds `project_files`, `projects.files_scanned_at`, `doc_requirements.pinned`; v9 adds `app_settings`, `projects.files_source`, `doc_template.keywords`; v10 adds `todo_tasks` (and `todo_lists`, unused); v11 adds `auto_todo_log`; v12 adds `todo_tasks.auto_rule / auto_info / auto_project`; v13 adds `worklog_entries`; v14 adds `secretary_jobs`; v15 rebuilds it to allow mode `summary`). Requirement id = `<projectId>--<slug(title)>`, which is the id
Claude reports back in `docChecks`.

## 7. Snapshot contract v2 (`data/inbox/snapshot.json`)

Written by the `pjm-sync` skill through `tools/build-snapshot.ts`; the backend watches the file and imports it.

```jsonc
{
  "schemaVersion": 2,
  "generatedAt": "2026-11-15T07:30:00+01:00",
  "complete": true,                       // full picture → absent items get closed
  "jira": {
    "epics":  [{ "key", "summary", "status", "statusCategory", "startDate", "dueDate", "assignee", "mine", "url" }],
    "phases": [{ "key", "epicKey", "summary", "phaseName", "status", "statusCategory", "startDate", "dueDate",
                 "assignee", "assignedToMe", "originalHours", "remainingHours", "url",
                 "openSubtasks": [{ "key", "summary", "assignee" }] }]
  },
  "projects":    [{ "id", "suggestedStatus": "green|amber|red|grey", "suggestedReason" }],
  "projectFolders": [{ "projectId", "folderUri": "file:///<driveId>/…", "webUrl" }],
  "projectFiles": [{ "projectId", "files": [{ "path", "url", "modifiedAt", "size" }] }],   // full listing, replaces the previous one
  "mailThreads": [{ "id": "mail:<subject slug>", "projectId|null", "subject", "counterpart",
                    "lastMessageAt", "lastFromMe", "category": "needs_reply|waiting|fyi",
                    "urgency": "high|normal|low", "summary", "webLink",
                    "colleagueReply?": { "by", "org": "ddm|archiva", "at" } }],   // latest DDM/Archiva colleague reply; kept until a newer one
  "calendar":    { "from": "YYYY-MM-DD", "to": "YYYY-MM-DD (exclusive)", "events": [{ "id", "subject", "start", "end",
                   "isAllDay", "location", "onlineUrl", "organizer", "organizerName", "attendees", "showAs",
                   "isCancelled", "isOrganizer", "webLink" }] },   // replaces the app's events in the range
  "docChecks":   [{ "requirementId", "status": "missing|present|outdated|unknown", "foundUrl?", "foundPath?",
                    "modifiedAt?", "checkedAt?" }]          // present items carry the file's current version
}
```

Full example: `docs/examples/snapshot.example.json`.

## 8. REST API (`/api`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | liveness + last sync |
| GET | `/dashboard?days=14` | KPIs, project summaries (Jira RAG, current phase), overdue + upcoming phases with flags |
| GET/POST | `/projects` | list (`?all=true` includes hidden) / create |
| GET/PATCH | `/projects/:id` | detail with epics, phases, mails, docs / update owned fields |
| GET | `/jira/epics` | open epics and the project each belongs to |
| PATCH | `/jira/epics/:key` | `{ projectId }` — merge the epic into another project |
| GET/POST | `/groups` | custom project groups with `projectCount` / create `{ name, color? }` (409 if the name exists) |
| PATCH/DELETE | `/groups/:id` | rename, recolour, reorder `{ name?, color?, sort? }` / delete (projects become ungrouped) |
| POST | `/projects/:id/deadlines` | add a manual deadline |
| PATCH | `/deadlines/:id` | edit a manual deadline (Jira phases are edited in Jira) |
| POST | `/deadlines/:id/shift` | move the due date by `{ days: 7 }` or `{ days: -7 }` (Jira phases: written to Jira first) |
| GET/POST | `/deadlines/:id/complete` | dry run / complete the phase in Jira and start the next phase(s) in line |
| GET | `/mail?category=needs_reply&state=all` | triage list (snoozed items return when due) |
| PATCH | `/mail/:id` | done / snooze / re-assign project |
| GET | `/week?date=` | week plan: 5 working days with each day's activities (burnt-down estimates), hours and meetings |
| GET | `/today?date=` | day plan: activities with hours for the day, meetings, load |
| GET | `/docs?all=true` | documents needing attention (default: missing and due, new, updated) or the full checklist with `required` and `state` |
| POST | `/projects/:id/docs` | add a document `{ title, repository, phase?, requiredFrom?, locationHint?, foundUrl? }` (a link marks it present) |
| GET | `/projects/:id/files?refresh=true` | files of the project folder (re-read from the PC first when synced; `source` local / claude) |
| GET/PUT | `/settings/sharepoint` | OneDrive folder on this PC: `{ enabled, localRoot, webBase }` + status (found, projects linked, last read) |
| POST | `/sharepoint/scan` | read the synced folder now |
| PUT/DELETE | `/docs/:id/location` | `{ location }` path below the project folder or link → pinned + OK / back to automatic detection |
| PATCH | `/docs/:id` | `{ confirmed }` OK / remove OK · `{ waived }` not needed · edit hint |
| GET/POST | `/todo` | tasks (`?all=true` includes old completed ones) / add `{ title, dueDate?, notes?, importance?, projectId? }` |
| GET/PUT | `/settings/autotodo` · POST `/todo/auto/run` | automatic to-dos: `{ enabled }` + rules · run now → `{ created, moved }` |
| POST/DELETE | `/projects/:id/autotodos` | create the project's automatic to-dos now → `{ created }` / delete them all → `{ deleted }` |
| GET/PUT | `/settings/jira` | Jira work log: `{ site, email, hasToken, connected, displayName, hasTempoToken, tempoConnected }` / save `{ email?, token?, tempoToken?, site? }` and verify, or `{ clear: true }` · `{ clearTempo: true }` |
| GET | `/worklog?date=&scope=day\|week` | Jira activities per day (one day, or Mon–Fri) with planned, already logged and proposed hours; `via` tempo / jira, hours already logged per day |
| POST | `/worklog` | `{ date, entries: [{ key, hours, comment?, date? }] }` (entry date for week logging) → one work log each → `{ results: [{ key, date, hours, ok, error? }], loggedHours }` |
| PATCH/DELETE | `/todo/:id` | edit `{ title?, dueDate?, notes?, importance?, projectId?, completed? }` / delete |
| POST | `/sync/import?force=true` | import the snapshot now |
| GET | `/sync/runs` | last 20 imports with counts and warnings |
| GET | `/sync/agent?refresh=true` | is Claude Code available (`claude --version`) |
| POST | `/sync/run` | `{ mode: daily \| docs \| jira, lang: it \| en, mailDays?: 1–14 }` — start "Sync now" (409 if one is running; `mailDays` = mail window of the last N days instead of since the last sync, not with `jira`) |
| POST | `/sync/auto` | `{ mode, lang }` — first opening of the day: starts a sync unless one already ran today → `{ started, reason, job }` |
| GET | `/sync/jobs/current` · `/sync/jobs` | running or last job (steps, result text, denied tools) · last 10 |
| GET | `/secretary?project=&days=7` | secretary page: last runs, KPIs, waiting on me / others, open points, risks, dates, decisions, doc changes, proposals, threads to sort, projects, recap dates, current job (`available: false` without a ledger) |
| GET | `/secretary/recap?date=` · `/secretary/events?date=` · `/secretary/runs` | an end-of-day recap (default latest) · a day's events · run reports + the app's last 10 runs |
| POST | `/secretary/items/:id/close` | `{ reason? }` → closes the item through `ledger.mjs apply` |
| PATCH | `/secretary/proposals/:id` | `{ status: approved \| rejected \| pending, note? }` → records the decision through `ledger.mjs apply` (409 if already applied/rejected) |
| GET | `/voice/status` | voice listening: settings, `listening`, whisper server state/error, exe/model found, lines today |
| PUT | `/voice/settings` | `{ enabled?, language?, exe?, model?, threads?, url?, autoStart?, autoStartMinutes?, silenceStopMinutes? }` (restarts the whisper server if listening) |
| POST | `/voice/listen` · `/voice/heartbeat` | `{ on }` start (spawns whisper) / stop (kills it) · keep-alive from the capturing tab → `{ listening }` |
| POST | `/voice/segments` | body `audio/wav` (16 kHz mono), header `X-Voice-Start` → `{ text }` (null when dropped); 409 when not listening |
| GET | `/voice/day?date=` | discussions (lines, matched meeting, summary) + meetings without audio; refreshes `<date>.context.json` |
| POST | `/voice/summaries` | `{ date, from, to, lang }` (HH:MM:SS) → starts the summary run (202, secretary job; 409 if one is running) |
| GET | `/minutes?days=` | recorded meetings with their IT / EN minutes, current or last minute job, model and effort |
| POST | `/minutes` · GET `/minutes/job` | `{ date, from, to }` (HH:MM:SS) → runs pjm-minutes (202; 409 if one is running) · running or last job |
| GET/PUT | `/calendar-sync` | `{ enabled, intervalMin, range, model, effort, lastSyncAt, nextRunAt, job }` · `{ enabled }` (on → runs now) |
| POST | `/calendar-sync/run` | runs pjm-calendar for the week (202; 409 if one or a full sync is running) |
| GET/DELETE | `/voice/transcripts?date=` · `/voice/transcripts/:date/:index?time=` | a day's lines / delete one line |
| POST | `/secretary/run` · GET `/secretary/jobs/current` | `{ mode: ingest \| recap, lang }` — run the pjm-secretary skill headless (409 if one is running) · running or last run |
| GET | `/cezanne/status?date=` · `/cezanne/job` | bridge extension connected, templates (start URL), running or last job, filed requests (of the day) · running or last job |
| POST | `/cezanne/overtime` | `{ date, hours, start, projectId, note?, draft? }` → files one overtime request through the Cezanne tab (job; 409 if one is running) |
| GET | `/cezanne/month?month=YYYY-MM` | Straordinari calendar: cached Cezanne requests touching the month, the app's filing log, `fetchedAt`, tab connected, list template available |
| POST | `/cezanne/refresh` | re-reads the Cezanne absence list through the tab → `data/cezanne/events.json` (409 if no tab is connected) |
| POST | `/cezanne/ext/poll` · `/cezanne/ext/result` | bridge extension only: long-poll (25 s) for the next Cezanne call `{ call: { id, url, method, headers, body } \| null, focusApp }` · `{ id, status, text }` |

## 9. Claude integration

1. **`pjm-sync` skill** — source of truth `.claude/skills/pjm-sync/SKILL.md` (a Claude Code project skill; the
   same text is saved as a personal skill for Cowork). It works in two places:
   - **Cowork** (cloud workspace + linked computer): stages the builder and `registry.json`, runs the builder in the
     cloud workspace and commits `snapshot.json` into the folder. Used for "sync PJM" in chat and for the
     scheduled task.
   - **Local Claude Code** in the repo folder: reads `data/registry.json` directly, keeps working files in
     `data/work/`, runs `node tools/build-snapshot.ts … --out data/inbox/snapshot.json` (atomic write).
2. **"Sync now"** (Settings, and the daily auto-sync; `backend/src/agent.ts`) — the backend runs Claude Code headless in the repo folder:
   `claude -p --output-format stream-json --verbose --permission-prompts none`, prompt on stdin
   ("Run the pjm-sync skill in local mode … Jira and mail / full sync with docs / Jira only"). Claude Code uses the
   claude.ai Team login and its connectors (checked: Atlassian Rovo and Microsoft 365 connected, v2.1.318).
   The stream is parsed into progress steps; the final message, cost and denied tools are stored in `sync_jobs`.
   One run at a time, 25-minute timeout. Usage counts against the Claude plan.
   **Permissions**: `.claude/settings.json` (committed) pre-approves only read-only connector tools
   (Jira search / user info, Confluence search, Outlook search, SharePoint search / read, get_me), the builder
   command and writes under `data/work/`. Anything else is denied and listed in the result panel (as a note when the
   sync still succeeded). The skill tells Claude never to use the shell except for the builder.
   The secretary's headless runs (`secretary.ts`, same runner `runClaude()` in `agent.ts`) use the same file, which also
   pre-approves `Skill(pjm-secretary)`, Teams chat search, the two `tools/secretary/*.mjs` commands and edits under
   `data/ledger/inbox/`, `data/ledger/recaps/` and the personal `PJM Management` folder (its `old` backups denied).
   File paths are matched only by `Edit(...)` rules.
   `PJM_CLAUDE_BIN` overrides the `claude` executable.
3. **MCP server** (`backend/src/mcp.ts`, stdio, talks to the running backend's REST API so the backend stays the
   only writer). Tools: `pjm_dashboard`, `pjm_list_projects`, `pjm_get_project` (id, epic key or name),
   `pjm_today`, `pjm_list_mail`, `pjm_update_mail` (done / snooze / reopen / assign), `pjm_doc_gaps`, `pjm_update_project`
   (status, PM note, phase override, SharePoint link, hide/show, custom group — created if missing), `pjm_add_deadline`, `pjm_waive_doc`, `pjm_confirm_doc`, `pjm_set_doc_location`, `pjm_list_tasks`, `pjm_add_task`, `pjm_complete_task`,
   `pjm_sync_status`, `pjm_secretary` (what waits on me / others, risks, dates, proposals — optional project),
   `pjm_secretary_recap`, `pjm_secretary_close_item`, `pjm_secretary_decide_proposal`. Register it in Claude Code with
   `claude mcp add pjm-aid --scope user -- node <repo>\backend\src\mcp.ts`, and in the Claude desktop app
   (so Cowork sessions linked to the laptop see it) under `mcpServers` in `claude_desktop_config.json`.
4. **(Optional) in-app Claude actions** — "draft reply", "summarise thread" via the Anthropic API.
   Needs an API key and company approval for data use; deferred.

## 10. Phases

| Phase | Scope | Status |
|---|---|---|
| 0 | Architecture, data model, snapshot contract | ✅ |
| 1 | Skeleton: Angular + Node + SQLite, dashboard / projects / mail / docs pages | ✅ |
| 2 | `pjm-sync` skill: Jira epics → projects, phases, controllo-pm flags, Jira RAG, auto-import | ✅ |
| 3 | Mail triage via Outlook; phase-aware doc checks via SharePoint + Confluence; registry.json | ✅ |
| 4 | "Sync now" via Claude Code; MCP server; project detail page with editing (status, phase, note, SharePoint, manual deadlines, mail, docs) | ✅ |
| 4b | Today's activities and meetings (calendar sync), Italian/English UI, status labels Critical/Warning/Ok, add-document dialog | ✅ |
| 4c | Dark theme + Settings page, no-scroll dashboard with per-panel scrollbars, custom project groups | ✅ |
| 4d | Daily auto-sync with progress layer; sync controls in Settings; documentation tiles, file links from the client/year SharePoint folder, OK confirmation and new/updated detection | ✅ |
| 4e | Document location editor: folder browser over Claude's listing of the project folder, or path/link; pinned locations followed at each listing | ✅ |
| 4f | SharePoint read from the OneDrive-synced folder on the PC: folder discovery, live file lists, local document checks | ✅ |
| 4g | Weekly view of activities; project search on the Documentation page | ✅ |
| 4h | Project page in four scrolling panels (no page scroll) | ✅ |
| 4i | To-do list (in the app) | ✅ |
| 4j | Collapsible navigation (logo rail), to-do column on the dashboard, to-do ordered by due date with Critical / Warning | ✅ |
| 4k | Automatic to-dos created from the approaching Jira phases | ✅ |
| 4l | Localised automatic to-dos; create / delete them from the project page | ✅ |
| 4m | Automatic to-do buttons on each project row; Jira work log with a personal API token | ✅ |
| 4n | Work log through Tempo (Tempo API token): Tempo-native entries, already-logged hours from the Tempo timesheet | ✅ |
| 4o | Secretary page over the pjm-secretary ledger (waiting on me / others, risks, dates, decisions, proposals, recap, runs); actions through `ledger.mjs apply`; runs from the app; MCP tools | ✅ |
| 4p | Work log: select / deselect all (and per day), whole-week logging | ✅ |
| 5 | Weekday-morning scheduled sync (daily Jira + mail + calendar, Monday + docs) | at the end |
