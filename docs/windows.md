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
`-Rollback`. The preview ZIP also includes `Set-HubAutostart.ps1`. Run it
without a switch to see the current user's startup plan. `-Enable` is a
separate operation for a verified preview package, an enrolled worker and
explicit packaged `run` mode. The scheduled task starts at the next Windows
sign-in. Package updates are applied manually from a verified local ZIP.

The desktop application and the hidden runner are built separately. Local builds
are experimental. The legacy service and its task scheduler entry are meant to
remain untouched while the new application is being tested.

Overview and Delivery read `hub-connector-status.json` from the local Hub
settings directory. Reloading reads the file again. A missing, invalid or
stale report cannot establish that the connector is online. The display shows
the number of source files and the last source HTTP failure when reported.
These observations do not confirm message delivery.

Используйте Windows PowerShell 5.1 и Node.js 22.18 или новее. Запускайте команды
из корня репозитория. Тестовые сборки сохраняются в `dist/` или `artifacts/`.
Последняя команда выводит план и проверяет пакет. Параметр `-Apply` запускает
установку в профиле текущего пользователя. Сверяйте контрольную сумму пакета
по доверенному источнику. `-Rollback` возвращает проверенную предыдущую версию
из локальной установки. В ZIP также входит `Set-HubAutostart.ps1`. Без ключей
он показывает план для текущего пользователя. `-Enable` отдельно включает
запуск при следующем входе в Windows для проверенной предварительной сборки с
зарегистрированным коннектором в режиме `run`. Обновления устанавливаются
вручную из проверенного локального пакета.

«Обзор» и «Доставка» читают `hub-connector-status.json` из каталога настроек Hub.
Кнопка обновления перечитывает файл. Если отчёта нет, он повреждён или устарел,
окно не показывает коннектор как подключённый. Наличие файлов и код ошибки
источника видны отдельно от статуса доставки.
