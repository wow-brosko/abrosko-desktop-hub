# Migration acceptance / Приёмка миграции

This project has one codebase. Existing installations must keep their settings,
credentials, queues, histories, and read positions during transition. A backup
is created before any cutover, and a sanitized copy is used for rehearsal.

1. Inventory schema versions, active processes and source positions.
2. Start the new binary on an isolated copy with external sending disabled.
3. Prove a single delivery worker can acquire ownership. Keep accepted and
   ambiguous commands fenced, and record a pre-cutover event watermark.
4. Verify route availability and targeted delivery on approved routes.
5. Roll back with the previous version and a compatible state checkpoint.
   Reconcile events since cutover before allowing the former worker to send.

Operational cutover requires separate approval. An experimental build is never
automatically promoted to a stable update channel.

For a rehearsal, run the preflight against **copies** of the SQLite database
and a normalized cursor file containing an integer `event_seq` from the copied
database. The preflight reports counts and can compare a second snapshot.
Equal counts do not prove row-level parity or authorize a cutover. Legacy
per-route byte offsets are checked separately with an operator-provided
manifest mapping each route UUID to the byte size of its corresponding copied
source file. The checker never opens file paths in the old state. Missing sources,
unexpected routes and unconfirmed acknowledgements block a successful rehearsal.

```text
node packages/core/migration-preflight.cjs --source source.sqlite --cursor watermark.json --target target.sqlite --compare
node packages/core/migration-preflight.cjs --legacy connector-state-copy.json --manifest source-byte-counts.json
```

For exact comparison use `migration-identity.cjs` with `--source-db`,
`--dest-db`, `--source-manifest` and `--dest-manifest`. Give it detached SQLite
copies and per-side manifests mapping local route IDs to objects with `file`
and `offset`. The report compares queue rows and acknowledgements, hashes
the copied logs locally and checks newline boundaries in bytes. Its output
contains aggregate counts and reason codes. Keep both manifests private.

## Legacy-to-standalone cutover runbook (owner practical acceptance)

All identifiers below are synthetic (`route-A`, `bot-X`, `msg-1`). Never put real
chat IDs, tokens, paths, thread IDs or journal contents in this file, in reports
or in issues. This runbook is a procedure; nothing here is executed by the repo.

### 0. Status of the evidence (read first)

| Item | State at this revision |
| --- | --- |
| Read-only preflight (`migration-preflight.cjs`, both modes) and exact identity compare (`migration-identity.cjs`) | Present, covered by local unit tests with synthetic fixtures. Not run against any real state by this repo. |
| Journal byte boundaries | A boundary counts as verified only when `migration-identity.cjs` reports an identical source with `offset_not_at_line_boundary = 0`. An absent journal (`legacy_missing_sources`) stays a blocker until its copy passes or an explicit archive and rebind decision is reconciled. |
| Importing pending items and offsets into a standalone database | **Absent.** `run.cjs` never converts or adopts a legacy database (see Upgrade limits in `telegram-codex.md`). There is no import command. The checks below are prerequisites for writing one, not a procedure that exists. |
| Old production worker | Separate. Nothing in this runbook starts, stops, reconfigures or replaces it. |

### 1. Preflight (all offline, on detached copies)

1. Stop nothing. Copy the legacy SQLite file, connector state JSON and each route
   journal while the old worker keeps running; take the copies in one sitting and
   record the copy time. Work only on the copies.
2. Counts and cursor: `migration-preflight.cjs --source <copy> --cursor <watermark> --target <rehearsal-copy> --compare`.
   Required: `ok: true`, `cursor.valid`, `ambiguous.processing_inferred: false`.
   `accepted` and `unknown` rows are fenced, never replayed; only `waiting` is replayable.
3. Offsets: `migration-preflight.cjs --legacy <state-copy> --manifest <sizes>`.
   Required: `legacy.ready == legacy.routes`, no `legacy_missing_sources`, no
   `legacy_cursor_ahead_of_source`, no `legacy_manifest_has_unreferenced_routes`,
   and no `legacy_pending_requires_reconciliation` (a non-empty `pending`
   section blocks until every acknowledgement is reconciled by hand).
4. Identity: `migration-identity.cjs` with both manifests. Required:
   `ok: true` **and** `complete: true`, `routes.identical == routes.matched`,
   zero `drifted`, `offset_mismatch`, `offset_out_of_range`,
   `offset_not_at_line_boundary`, `missing_files`. `ok` without `complete` is not a pass.
5. Re-copy and repeat immediately before the window. If the old worker advanced
   (`route_file_drift`, offset change), the earlier result is void.
6. Local checks: `run.cjs --state-dir <fresh-dir> --check` returns `config_ok`.

Prerequisites for any future import of pending items and offsets (all must hold
before code or a manual step may write them):

- the target is a **fresh** state dir with its own enrollment; legacy `accepted`/`unknown` rows stay in the old directory as the reconciliation record;
- only rows with `status = waiting` and a known route are candidates, each carried over at most once under a stable idempotency key (route, source id);
- the Telegram update offset is taken from the legacy store at the moment the old receiver is stopped, never recomputed, and is written in the same transaction as the first accepted row (as the runtime already does for its own offset);
- every route has a verified journal boundary. With one missing, **no** route is imported: a partial import cannot be reconciled;
- a dry-run of the import against the copies produces counts that match step 2 and leaves the source files byte-identical (hash before and after).

### 2. Safe one-receiver cutover sequence

Telegram delivers each update to one `getUpdates` consumer; two receivers on one
bot split or race updates, so the sequence is built to never have two.

1. Rehearse offline with synthetic traffic and sending disabled. A live test may
   use an existing authorized bot, with the existing worker as its sole receiver.
   A new receiver can take over only in the approved cutover window.
2. Obtain the separate cutover approval. Record the rollback owner and a time box.
3. Back up legacy config, queue, history and offsets (read-only copies, keep outside the repo).
4. Quiesce the legacy receiver **by its own mechanism** (for example its own pause switch). Do not kill or reconfigure the production worker from this tool. Confirm quiescence: no new legacy offset advance across two poll intervals.
5. Re-run preflight on fresh copies; record the final legacy offset and pending set.
6. Run `--check` against the new state dir. Do not use `--enroll` on a bot
   with an outstanding backlog: it advances the Telegram offset and can discard
   updates. Before taking ownership, reconcile pending items, preserve reply
   associations and the final update watermark, and verify an import on detached
   copies. Until that import is available or a quiescent empty handoff is explicitly
   verified and approved, stop the cutover here.
7. Start exactly one standalone worker (`--once` first, then `run`). Both a state-dir lock and a per-bot lock are taken before the first poll; `lock_unavailable` means another standalone instance holds it. These locks do **not** see the legacy worker, so step 4 is the only guard against a second receiver.
8. Do not leave the legacy receiver enabled "in standby". Re-enabling it is only a rollback action (section 6).

### 3. Delivery marker choreography (real bot, synthetic markers)

Use the authorized bot `bot-X` and chat `route-A`. Each marker is a unique throwaway string
(`MARK-001`, ...) so it can be searched in the status files and receipts without
reading message content. Record each expected outcome before sending.

1. Baseline: `--once` with no new message. Expect `once_ok`, no outbound.
2. Send `MARK-001` as a new plain-text message. Expect one accepted row, one Codex turn, **one** reply in the same chat. Count replies: exactly 1.
3. Restart the worker (stop, start). Expect no reply to `MARK-001` again: rows held across restart are `ambiguous`, never re-run (`telegram-codex.md`, Restart rules).
4. Send `MARK-002` as a Telegram **reply to** the bot's answer to `MARK-001`. Expect the answer to continue the original session (reply association), exactly one new reply.
5. **Reply after switching**: select session B in the same private bot dialog
   after session A answered. Send `MARK-003` as a reply to A's answer; expect
   a turn in A while a new plain message goes to B. If an older answer cannot
   be associated after migration, expect an explicit prompt to select a session.
6. **No duplicate**: verify stable receipt and turn counts after a normal restart
   in the authorized window. Simulate interruption mid-turn offline; the
   ambiguous item must remain held for reconciliation.
7. Pass criteria for the whole run: every marker shows ≤ 1 reply; no marker answered by two receivers; `config_changed` and `route_mismatch` never appear; outputs contain only fixed lowercase codes.

### 4. Exact HTTP 422 and negative proof

What exists today, from the code:

- Outbound Telegram adapter: a non-confirmed `sendMessage` with status 422 becomes the error text `Telegram API rejected sendMessage (code 422)`, the row is acknowledged `unknown`, and `delivery-error.cjs` classifies it as `telegram_422`. The receipt has `outcome: "unknown"`, `replayed: false`, and holds no payload, id, chat or text. It is at-most-once: no retry.
- Standalone runtime bot (`telegram-codex.cjs`): any 4xx other than 408 and 429 surfaces as the code `http_4xx`. **The numeric 422 is not preserved in the worker's status line**, so "exact HTTP 422" cannot be shown from the worker line alone; use the receipt or the connector report.
- Native window: the connector report can show a typed source failure `HTTP 422` with a reason that is validated and never displayed (a local window test covers this with a synthetic report).
- The adapter README notes that the classifier expects transport metadata that the default fetch path does not attach. Treat transport-level receipts as unproven.

Fault-injection proof steps (offline transport stub):

1. Positive: force one send to answer 422. Expect exactly one receipt with `code: "telegram_422"`, `outcome: "unknown"`, `replayed: false`, and the row `unknown`.
2. Negative A: after the 422, run another cycle. Expect no second send of that row and no new receipt for it (not retried).
3. Negative B: grep the receipt and the log for the marker text, a token-shaped string, a chat ID. Expect zero hits.
4. Negative C: a 429 or 5xx must **not** produce `telegram_422`, and a 4xx other than 422 must not be reported as 422.
5. Negative D: a 200 response without `ok: true` and a message id must stay `unknown`, not `sent`.

The legacy `POST /bridge/source` is a different operation. Capture its sanitized
HTTP status and reason, identify the rejected event kind and verify the exact
schema on a copy of the deployed contract. Confirm an accepted new source event,
cursor advancement and its Telegram receipt within the approved live window.
Successful outbound Bot API tests alone do not establish that this source error
has been fixed.

### 5. Receipts

Keep one local receipt per step: date, step name, binary version, tool output
(counts and reason codes only), marker names, observed reply count. Do not store
hashes, paths, offsets or IDs. Delivery receipts under `delivery-errors` are
named by event sequence. "Sent" is claimed only from a Telegram-confirmed
response; an observed local state is not delivery.

### 6. Safe rollback after side effects

Side effects (Telegram replies, Codex turns, advanced offsets) cannot be undone.
Rollback therefore means "stop creating new ones and reconcile", never "replay".

1. Stop the standalone worker (signal stop; never delete its state).
2. Keep the new state dir as is. Do not delete the enrollment, offset or database.
3. List rows `accepted`, `unknown`, `ambiguous`, `held` in the new database and the legacy pending set. Decide per item: already answered, abandon, or re-send manually by the operator.
4. Compute what the standalone worker consumed since cutover (its offset and events past the watermark). Updates already consumed by the new worker are **not** visible to the legacy receiver; give the owner that list so nothing is silently lost.
5. Only then re-enable the legacy receiver by its own mechanism, against its own untouched state, and only if exactly one receiver will run.
6. Never start the old and new receivers together to "compare". Never reuse the new database with a legacy runtime, or a schema 2 database with a schema 1 runtime.

### 7. Preserve unknown pre-existing commands

Unknown commands, queue rows, catalog fields and settings keys are data, not
noise. During migration: do not rewrite, normalize or drop them; copy rather than
transform; carry unrecognized rows into the reconciliation list instead of the
live queue. Note the limits: the native settings store reports dropped unknown
keys when it rewrites `settings.json`, so back it up before opening the window on
live settings; the catalog rejects unknown fields; and the worker treats anything
it cannot classify as `ambiguous`, never as runnable.

### 8. Capability inventory (absent vs. locally tested)

"Tested" means a local test with synthetic input in this repo. None of it has
been exercised against production, and no CI run is claimed here.

| Area | Absent | Present and locally tested |
| --- | --- | --- |
| GitHub | No window wiring: the Integrations page says connection settings are pending. No release or update lookup. | Narrow adapter `github-repo-check`: one read-only `GET` of a repo on `api.github.com` with an explicit token; maps 401/403/404/other to reason codes; unit tests use a stub transport. |
| Updater | No update polling, no manifest fetch, no signature check, no stable channel. | Manual install from a verified local ZIP and `-Rollback` to a verified previous local version (packaging tests). Preview ZIP plus SHA-256 from a manual CI workflow. |
| SSH / Sub2API | Nothing starts automatically; no connection without explicit request; no host or key stored by the repo. | Gateway tunnel controller: `ssh` only from the system OpenSSH, `BatchMode`, `StrictHostKeyChecking=yes`, `ExitOnForwardFailure`, alias from the user's own ssh config, profile validation (fail closed), bounded reconnect delays, off by default, application-level health probe, packaging gateway tests. |
| Accounts | No account switching or login in the hub. | Codex account binding: the home path is hashed into the route binding; automation refuses when the account is unknown or has changed. |
| Notices | No push/toast channel. | In-window notices (info, warn, neg) and one notification per logical limit event in automation tests. |
| Diagnostics / recovery | No automatic repair; a missing, invalid or stale report is shown as unavailable, never as online. | `hub-connector-status.json` reader and window (source count, last source HTTP status), connector report tests, restart rules that hold ambiguous work, `--check`. |
| Tray / autostart / hidden windows | No autostart unless explicitly enabled; no hidden window for previews by default; `Install-Windows.ps1` never configures autostart. | Close-to-tray with a `NotifyIcon` (native window test), per-user scheduled task via `Set-HubAutostart.ps1` (gates: verified install, prerelease version, `run` mode, enrollment fence; own-task-only removal; hidden, limited rights; never started by the script), `ConsoleFreeRunner` (GUI subsystem, filtered output, sanitized environment), hardening tests. |

### 9. What can be proven today, and the current block

Provable today (offline, synthetic): preflight and identity tooling behaves as
specified; route and enrollment fences hold; the worker holds restart ambiguity;
single standalone receiver locks work; the 422 classification, `unknown`
acknowledgement and no-replay behavior exist in the adapter; autostart, tray and
tunnel gating are covered by local tests.

Not provable today:

- the cutover on any real route (no approval and no real evidence in this repo);
- complete import if any journal boundary is missing;
- exact `422` from the standalone worker line (it prints `http_4xx`);
- live reply-after-switch and no-duplicate behavior on a real bot;
- any update, signing or stable-channel path.

**Current block for a safe candidate deployment**, in order:

1. The missing journal boundary: no `ok` and `complete` identity result covers all routes.
2. No import path for pending items and offsets exists, so a switch would drop or duplicate the pending set at the enrollment fence.
3. The standalone locks cannot see the legacy receiver; a second receiver is prevented only by operator procedure, which is unproven.
4. The marker run (section 3) and source 422 acceptance (section 4) lack confirmed live receipts.
5. Cutover approval has not been given.

The preview can be installed and inspected while the existing worker remains
active. Use offline diagnostics and `--check`. The same live bot must not be
polled by the preview until the cutover conditions above are met.

Перед переключением сохранить конфигурацию, очереди, историю и смещения.
В тестовой копии отключить внешнюю отправку. Подтвердить единственного владельца
очереди и ограничить поток событиями после контрольной позиции. Принятые и
неоднозначные команды оставить для сверки. План отката должен учитывать события,
появившиеся после переключения. Рабочее переключение согласовывается отдельно.

Предварительная проверка сравнивает счётчики в копиях SQLite и проверяет
нормализованную позицию `event_seq`. Совпадение счётчиков не подтверждает
полное совпадение записей. В режиме `--legacy` побайтовые позиции старого
коннектора проверяются по отдельному списку размеров файлов. В список вносятся
UUID маршрутов и размеры копий журналов. Пути из старого состояния не открываются.
Отсутствующие журналы и неподтверждённые операции требуют сверки перед переходом.

`migration-identity.cjs` сравнивает записи очереди и подтверждений, содержимое
журналов и границы строк в байтах. Для запуска укажите `--source-db`,
`--dest-db`, `--source-manifest` и `--dest-manifest`. Манифесты остаются локальными,
а отчёт содержит только счётчики и причины расхождений.
