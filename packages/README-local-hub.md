# Local hub (standalone)

`node packages/core/local-hub.cjs <cmd> --db <file>` (or `ABROSKO_HUB_DB`). JSON on stdout, `{error:code}` on stderr.

- `init` creates the SQLite file; `status` needs an existing file. Neither opens a network connection.
- `enqueue --request-id R --text T [--thread X --title Y]` — idempotent per request id; changed payload -> `request_conflict`.
- `claim --next | --id ID` — waiting -> accepted. Accepted commands are never handed out again.
- `observe --id ID --source S` — records that a session was seen for an accepted command. Still `accepted`.
- `ack --id ID --status completed|failed|unknown [--evidence TEXT]` — `completed` requires explicit evidence text.

Run tests: `node --test packages adapters`

## Known gaps
- Single fixed local account/project/connector; no multi-account CLI.
- Core `ackCommand` stores evidence in `result`; `observe` data lives in the local-hub-only table `command_observations`, not in core checkpoints (export/restore will drop it, and restore maps accepted -> unknown).
- No crash recovery for `accepted` commands beyond keeping them accepted (never replayed; operator must ack `unknown`/`failed`).
- Redaction (`adapters/codex/mirror-redaction.cjs`) is pattern-based; unknown secret formats pass through. Core `text()` is the backstop and rejects only its own patterns.
- Telegram adapter is untested against the real API (no network used); delivery is at-most-once, ambiguous sends are `unknown`. It does not poll for inbound messages. The Telegram transport-error classifier in `delivery-error.cjs` expects `telegram_transport` metadata that the adapter's default fetch path does not attach.
- Existing adapter files (single-instance, connector-status, activity-signal) were not modified; the `student-connector` names in them are legacy.
