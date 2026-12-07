# data/

Local, machine-only data. Everything here except this README and `seed.example.json` is git-ignored.

| File | Owner | Purpose |
|---|---|---|
| `seed.json` | You | Project registry + documentation checklist. Loaded only into an empty DB (`npm run db:reset` to reload). |
| `pjm.db` | Backend | SQLite database (created automatically). |
| `inbox/snapshot.json` | Claude | Output of the `pjm-sync` skill. Imported at backend start and via **Import snapshot** on the dashboard. |
| `voice/` | Backend (voice listening) | `YYYY-MM-DD.md`: text transcribed by the local Whisper while listening is on (no audio). Read by the secretary through `ledger.mjs voice`; lines can be deleted on the Secretary page. |
| `ledger/` | Claude (pjm-secretary) | The secretary's ledger: items, threads, proposals, events, recaps, run reports. Written only by `tools/secretary/ledger.mjs`; shown on the app's Secretary page. |
| `cezanne/` | You / Backend | `templates.json` (request bodies replayed for overtime, from `tools/cezanne/build-templates.mjs`), `log.json` (filed requests), `events.json` (last Cezanne absence list, for the Straordinari calendar), `constants.json`. HAR captures go here only temporarily: they hold live tokens, never share or commit them. |

Snapshot format: see `docs/ARCHITECTURE.md` and `docs/examples/snapshot.example.json`.
