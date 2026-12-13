# Pre-Alpha tracking / Состояние разработки

| Track | Acceptance |
| --- | --- |
| Telegram ↔ Codex | Distinguish received, queued, accepted, observed and completed. Preserve cause codes for HTTP 422 without exposing payloads. Recover valid session bindings and hold ambiguous commands for reconciliation. |
| Notifications and automation | One notification for a logical limit event and its recovery. Selected routes, delays, override, pause and restart follow config. Setup alone cannot start unattended continuation. |
| Sub2API | Explicit local SSH profile, strict host checking, local listener ownership, application-level health, reconnect and observable failures. Connect only on explicit request. |
| Windows package | One supervised background process, hidden execution, genuine startup/recovery checks, updates with retained previous version, clean Windows tests and no unattended activation of previews. |
| Native app | Local onboarding, useful verification affordances, English and Russian, accessible UI, per-adapter settings and diagnostic evidence without personal identifiers. |
| Migration | Rehearsal with sending disabled; preserve state, credentials, history and cursors. No replay of earlier accepted items or historical notifications. Verify rollback and obtain separate cutover approval. |

Бэклог относится к одной кодовой базе и одному публичному репозиторию.
Синтетические проверки, ручная установка и работа на реальных маршрутах
проверяются отдельно. Ограничения конкретной рабочей установки фиксируются
в её локальном журнале миграции.
