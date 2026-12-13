# Telegram and Codex preview / Предварительная интеграция

The standalone worker supports one explicitly configured private Telegram chat
and one Codex thread. It uses Telegram Bot API and Codex App Server. Testing the
worker requires a dedicated bot and a disposable Codex profile and thread.
The worker uses a read-only turn policy, disables tool network access and declines
approval requests. It does not configure the local Codex installation.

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
