# Releases / Выпуски

The revision in package.json follows SemVer. Windows development builds use a
Pre-Alpha version. The manually triggered preview workflow produces an archive
and SHA-256 digest after source audit and tests. The archive is a CI preview.
Do not install it as an unattended upgrade.

Once distribution rights and artifact provenance are confirmed, maintainers
can attach a verified preview to a draft GitHub Release marked as a prerelease.
Stable builds have separate approval, a signed update manifest and tested
rollback. No update polling is enabled in the current snapshot.

Версия проекта хранится в package.json. Экспериментальная сборка запускается
вручную и проходит проверку исходников и тесты. Архив и SHA-256 доступны как
артефакты CI. Публикация черновика GitHub Release требует проверки состава
и прав. Для стабильного канала требуются проверяемая подпись и испытанный
откат. Автоматический поиск обновлений в текущем срезе отключён.
