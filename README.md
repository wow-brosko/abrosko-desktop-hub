# ABrosko Desktop Hub

**Active Development / Pre-Alpha** · [Русский](README.ru.md)

ABrosko Desktop Hub is a native Windows workspace for local automation and
integrations. This repository is the development source for the Windows app,
its local runtime, and its optional adapters. Personal settings and credentials
stay with the installation.

## Development

- Use Node.js 22.18 or later for the local runtime and tests.
- Run `npm test` from the repository root.
- Build the native window on Windows using the instructions in [Windows development](docs/windows.md).
- See [Architecture](docs/architecture.md) for process boundaries and the configuration contract.
- See [Telegram and Codex preview](docs/telegram-codex.md) to enroll a dedicated test bot.

## Current limitations

This is a development snapshot. The local runtime and native app are being
integrated. A saved integration setting does not establish a connection.
Telegram and Codex session delivery, automated quota recovery, and a
production-ready update channel require separate end-to-end verification.
The Sub2API adapter requires the user's own verified SSH host configuration.
Project development does not rely on an owner's private servers.

Snapshots and prerelease packages are experimental. Stable releases will use a
separate verified release channel. No stable release is available.

Contribute through [CONTRIBUTING.md](CONTRIBUTING.md).
Report security issues through [SECURITY.md](SECURITY.md).
See [Project status](docs/project-status.md) for active acceptance criteria.
[License status](LICENSE-STATUS.md).
