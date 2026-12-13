# Telegram and Codex preview / Предварительная интеграция

The standalone worker connects explicitly enrolled private Telegram chats to
Codex threads using one receiver, Telegram Bot API and Codex App Server.
For isolated testing use a dedicated bot and a disposable Codex profile and thread.
If using a working bot, verify through its existing receiver until a cutover is approved.
The default `executionMode: "preview"` sends read-only turns with tool network
access disabled. An explicit local `executionMode: "profile"` requires a configured
Codex home and leaves the sandbox and approval policy to that profile and thread.
The Telegram worker declines approval requests in both modes. Profile mode is
for pre-authorized local work in the selected workspace. The worker does not
configure the Codex installation.

## Local setup

1. Save an enabled Telegram route and an enabled Codex route in the native window.
   Enter a credential reference in the Telegram section, and enable Delivery.
2. Open **Configure local route** from Telegram or Codex. Enter the private
   chat and user IDs, the target thread, and the absolute paths for your Codex
   executable and workspace. Select the dedicated Codex profile unless it is
   already set in the Codex settings screen. The editor saves `bridge-route.json`
   and can validate the saved files offline. Supply the bot token only through
   the named environment variable at worker startup. Codex uses its own profile.
3. Validate the settings locally. Run enrollment only with a dedicated test bot.
   Enrollment advances Telegram's update offset and ignores the earlier backlog.
4. Send a new plain-text message to the test bot. Start one worker cycle and
   check the response in the same private chat. A continuous worker reads the
   saved enable switches again before its next cycle.

```text
node packages/runtime/run.cjs --state-dir <absolute-local-settings-directory> --check
node packages/runtime/run.cjs --state-dir <absolute-local-settings-directory> --enroll
node packages/runtime/run.cjs --state-dir <absolute-local-settings-directory> --once
```

Local `bridge-route.json` fields are `schemaVersion: 1`, `telegramRouteKey`,
`codexRouteKey`, `chatId`, `userId`, `threadId`, `codexPath`, `workspacePath`
and optional `codexHome`. Keep that file, the state database and its enrollment
fence outside the repository. Startup without a matching enrollment fails.
The worker holds work from before restart for reconciliation and never replays
an accepted or ambiguous turn. It forwards newly completed plain-text output after
masking credential-like strings. Photos, commands, chats with multiple members,
and unattended recovery of limits aren't supported by this preview.

## Multiple private chats (opt-in, `bridge-route.json` schemaVersion 2)

Instead of `chatId`, `userId` and `threadId`, a schema 2 file carries
`routes: [{ chatId, userId, threadId }, ...]` (1 to 8 entries; the other fields
are unchanged). Chat IDs must be unique and thread IDs must be unique. Schema 1
files and `settings.json` schemaVersion 1 behave exactly as before.

- One bot token, one bot lock, one `getUpdates` poll and one offset. The offset and
  the accepted rows commit together, so a shared offset never duplicates work.
- A message is accepted only when its private chat ID equals a route's chat ID and
  its non-bot sender equals that same route's user ID. Each route has its own
  durable inbox/outbox rows, runs its own thread and replies only to its own chat.
- Routes are pinned deterministically: the sorted set of routes plus the bot ID is
  stored at enrollment. Any change (add, remove, edit) fails with `route_mismatch`.
- Routes run in parallel up to a small bound; inside one route turns are serial and
  at most 5 per cycle, and the start order rotates, so a slow route delays the others by
  at most its current turn.

**Upgrade limits.** A schema 1 database is never converted or adopted. Switching to
schema 2 needs a fresh state directory and a new `--enroll` (a different
`--state-dir`). The old directory is kept untouched for reconciliation. Its queued,
ambiguous or sent work is not transferred. A missing database is never recreated.
Rolling back means using the old directory with its schema 1 file.

**Restart rules.** Rows are claimed (`running`, `sending`) before any side effect.
After a restart: `running` and `sending` become `ambiguous` and are never rerun or
resent. A `queued` row that carries a route, a queue timestamp and no start marker
is kept with its original timestamp if it is within the 5-minute freshness window;
older rows become `expired`; rows that are unstamped (written by an older build),
bound to an unknown route, or dated in the future become `ambiguous`. Outbound
`pending` rows are retried only if stamped, fresh (10 minutes) and from a known
route; otherwise they are `held`. Existing schema 1 databases gain nullable columns
on open; their older rows have no stamp, so they are held as before.

## Quota automation (opt-in, observation only)

Off by default. Without `<state-dir>/automation.json` the worker loads nothing, opens
no database, runs no extra process and prints nothing new.

```json
{ "schemaVersion": 1, "enabled": true, "mode": "observe", "chats": [111],
  "delayMs": 180000, "prompt": "...", "probeIntervalMs": 60000 }
```

- `chats` are exact chat IDs that are already enrolled in `bridge-route.json` (1 to 8).
  Unknown keys, unknown chats, duplicates, unsafe prompts or out-of-range values make
  the file invalid. Keep the file private; it is re-read and re-validated every loop.
- The worker reads `account/rateLimits/read` from the dedicated Codex profile.
  After stable recovery, it checks the last turn in each selected thread
  using `thread/turns/list` without loading conversation items. A plan is bound to
  the turn only when Codex reports a typed usage-limit failure. The scheduler
  stores settings, plans and history in `automation.sqlite`.
- Removing the file, `enabled: false` or an invalid file turns the stored config OFF
  and cancels every planned or blocked plan. Cancelled plans are never replayed.
- Output codes: `automation_observing`, `automation_off`, `automation_invalid`,
  `automation_unavailable`, `automation_error`.

Due plans stay `blocked`. Automatic dispatch requires a fresh check of the turn,
thread state, account and manual continuation immediately before execution.

## Проверка и перепривязка

В нативном окне включите маршруты Telegram и Codex и включите «Доставка».
Откройте «Настроить локальный маршрут» на странице Telegram или Codex. Форма
использует сохранённые ключи маршрутов, записывает `bridge-route.json` и
проверяет его локально.
После записи запущенная служба проверяет настройки перед следующим циклом.
Путь к Codex и рабочей папке задаётся явно. Для прогона используйте отдельного бота,
отдельный профиль и отдельную сессию. Токен передаётся только в переменной среды,
название которой задано в окне. Сначала выполните `--check`, затем явную
регистрацию `--enroll`. Она пропускает старую очередь этого бота в Telegram.

Если журнал исходной сессии утрачен, сохраните старую базу, подтверждения
и позиции чтения. Выберите новую сессию явно и проверьте её в отдельном каталоге
состояния. Прежняя привязка и её база остаются для сверки. Допуск к рабочему
переключению требует подтверждения доставки на новой сессии и проверки, что
работает только один получатель. Принятые и неоднозначные команды не переносятся
в очередь нового маршрута. Реальные журналы, привязки и токены не публикуются.

[Codex App Server](https://developers.openai.com/codex/app-server/) ·
[Telegram Bot API](https://core.telegram.org/bots/api#getupdates)
