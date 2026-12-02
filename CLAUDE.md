# Notes for Claude

- Monorepo with npm workspaces: `backend/` (Node ≥ 24 running .ts directly, Express 5, `node:sqlite`) and `frontend/` (Angular 22, standalone, signals, `httpResource`).
- Backend TS must stay *erasable* (no enums, no parameter properties, no namespaces) and use `.ts` import extensions — it runs without a build step. Check with `npm run typecheck`.
- DB schema lives in `backend/src/db.ts` as append-only migrations (`PRAGMA user_version`). Never edit a shipped migration.
- Field ownership (user vs Claude snapshot) is defined in `docs/ARCHITECTURE.md` §3 — imports must never overwrite user-owned fields.
- `data/` holds real client data and is git-ignored except README / seed.example.json. Never commit real names, mails or links.
- The user runs everything on Windows (PowerShell). Don't commit `node_modules` or anything built on Linux.
- `tools/build-snapshot.ts` (run by the pjm-sync skill in the Claude workspace with plain Node) imports `backend/src/flags.ts`: keep flags.ts dependency-free. Typecheck with `npm run typecheck` (covers backend + tools).
- The pjm-sync skill lives in `.claude/skills/pjm-sync/SKILL.md` (project skill, dual-mode: local Claude Code and Cowork); keep it in sync with the snapshot contract. Sync-now permissions: `.claude/settings.json`.
- `backend/src/mcp.ts` is a stdio MCP server that calls the REST API; never write to the DB from it directly.
- Voice listening (`backend/src/voice.ts`, `frontend/src/app/core/voice.ts`): text-only transcripts in `data/voice/`, whisper.cpp in `tools/whisper/` (git-ignored, installed by `tools/windows/install-whisper.ps1`), spawned only while listening is on. Never write audio to disk. Discussions/calendar matching and the Riassumi summaries (secretary mode `summary`, `references/summary.md`, output in `data/voice/summaries/`) are in `backend/src/voice-day.ts`.
- The pjm-secretary skill lives in `.claude/skills/pjm-secretary/`; its ledger `data/ledger/` is written only by `tools/secretary/ledger.mjs` (`apply` with a delta file). The backend (`backend/src/secretary.ts`) reads the ledger files and changes them only through `ledger.mjs apply` — never write ledger JSON directly. Keep `secretary.ts` in step with `references/ledger.schema.json` and `references/delta.md`.
- The pjm-minutes skill (`.claude/skills/pjm-minutes/SKILL.md`) writes meeting minutes (IT + EN) from `data/voice/minutes/*.input.md`; started by `backend/src/minutes.ts` with a light model (`--model sonnet --effort medium`). Keep it to one Read and two Writes, no ledger.
- The pjm-calendar skill (`.claude/skills/pjm-calendar/SKILL.md`) syncs only this week's Outlook calendar into `data/inbox/calendar.json` (`build-snapshot.ts --calendar-only`); run by `backend/src/calendar-sync.ts` (manual, or every 15 min when on) with `--model sonnet --effort medium`. Its import must never write `sync_runs`.
