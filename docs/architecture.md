# Architecture / Архитектура

The local runtime owns validation, SQLite schema, delivery state and recovery.
The native app owns onboarding, saved settings and diagnostic presentation.
Adapters own provider transport. The Windows package owns foreground UI launch,
background process ownership, local installation and update activation.

Provider configuration belongs to the current user. JSON settings contain
non-secret connection metadata and references to credentials. Credentials belong
to the OS or the configured provider process. Optional adapters require explicit
enrollment. The app must remain usable with every adapter disconnected.

The delivery protocol distinguishes a command stored by Hub, queued at the
receiver, observed in a session, and confirmed complete. A missing confirmation
must remain unknown. Commands with ambiguous dispatch are held for reconciliation.
A paused mirror retains positions without publishing historical messages.

## Локальные границы

Конфигурация и операции с очередью принадлежат локальной службе. Приложение Windows
показывает настройки и диагностику. Адаптеры ограничены полномочиями отдельных
провайдеров. Установщик и механизм обновления работают отдельно от доставки.
Рабочие ID чатов, токены, SSH-ключи и журналы в исходники не входят.

Локальные настройки хранятся отдельно от приложения. Перенос старой установки
требует копии состояния, сверки позиций чтения и единственного активного
отправителя. Автоматический повтор неоднозначных команд запрещён.
