# Windows development / Разработка в Windows

Use Windows PowerShell 5.1 and Node.js 22.18 or later. Run the scripts from the
repository root. Artifacts created during local development belong under
`dist/` or `artifacts/` and are excluded from Git.

```powershell
powershell.exe -NoProfile -File packaging/windows/Build-Windows.ps1
powershell.exe -NoProfile -File packaging/windows/Test-WindowsPackaging.ps1
powershell.exe -NoProfile -File packaging/windows/Install-Windows.ps1 -SourceDir dist/windows
```

The last command checks the package and shows the install plan. A deliberate
`-Apply` installs under the current Windows user's profile. Compare the package
checksum through a trusted channel before installation. A self-contained
manifest detects changes within a package, but cannot establish its publisher.
The experimental installer supports a verified previous local version with
`-Rollback`. It does not configure automatic startup or fetch updates.

The desktop application and the hidden runner are built separately. Local builds
are experimental. The legacy service and its task scheduler entry are meant to
remain untouched while the new application is being tested.

Используйте Windows PowerShell 5.1 и Node.js 22.18 или новее. Запускайте команды
из корня репозитория. Тестовые сборки сохраняются в `dist/` или `artifacts/`.
Последняя команда выводит план и проверяет пакет. Параметр `-Apply` запускает
установку в профиле текущего пользователя. Сверяйте контрольную сумму пакета
по доверенному источнику. `-Rollback` возвращает проверенную предыдущую версию
из локальной установки. Автозапуск и загрузка обновлений в этом установщике
не включены.
