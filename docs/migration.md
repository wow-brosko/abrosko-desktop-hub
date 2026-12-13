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
per-route byte offsets still require preservation and separate validation.

```text
node packages/core/migration-preflight.cjs --source source.sqlite --cursor watermark.json --target target.sqlite --compare
```

Перед переключением сохранить конфигурацию, очереди, историю и смещения.
В тестовой копии отключить внешнюю отправку. Подтвердить единственного владельца
очереди и ограничить поток событиями после контрольной позиции. Принятые и
неоднозначные команды оставить для сверки. План отката должен учитывать события,
появившиеся после переключения. Рабочее переключение согласовывается отдельно.

Предварительная проверка сравнивает счётчики в копиях SQLite и проверяет
нормализованную позицию `event_seq`. Совпадение счётчиков не подтверждает
полное совпадение записей. Побайтовые позиции чтения старого коннектора
переносятся и проверяются отдельно.
