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
