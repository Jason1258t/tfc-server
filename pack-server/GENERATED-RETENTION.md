# Хранение generated builds

Политика выключена по умолчанию. План доступен без включения; таймера автоматического удаления нет.
Изменения разрешены только при `GENERATED_RETENTION_ENABLED=1` и наличии owner policy file.
Включение на VPS, удаление и live migration требуют отдельного согласованного root окна и разрешения.
Установка кода сама по себе не разрешает включать политику.

## Политика и доказательства

Целевой остаток — три последних по времени завершения distinct build ID плюс current.
Если current входит в последние три, один ID не дублируется; если current старше, сохраняются четыре ID.
Сверх этого остаются реальный последний distinct activation rollback из `channels.history` (та же семантика
`findLast`, что у `store.setCurrent`), pinned/fallback и active/queued inputs, независимо от возраста.
Незавершённые, повреждённые или неизвестные результаты остаются на hold. Полный список заданий включает
принимаемые заявки до durable save; ограниченный `/jobs` и два idle-среза доказательством не являются.

Новая успешная сборка получает `jobs/<job>.generated.json`: namespace/owner/job, пути, SHA256 всех файлов
(включая приватные metadata), размеры, allocated blocks и inode/device identity. Проверяются точный terminal
job, отдельный result, `.build.json`, historical `.index.json`, исходный snapshot ID и отсутствие более поздней
попытки. Хеширование потоковое. Symlink, hardlink, необычный файл или другая FS запрещают изменение.
Старые сборки без generated receipt остаются на hold: принято, потому что нельзя задним числом доказать
неизменность всех приватных outputs по одному старому public index. Фальшивый receipt для них не создаётся.

Исходные snapshots/blobs, channel history, БД, отчёты и backups не входят в область удаления. Выводы ручной
очистки, объёмы и результаты приёмки хранятся в #1131, а не являются текущей гарантией свободного места.

## Барьер и аварийный запуск

Каждый экземпляр Pack захватывает `<DATA_DIR>/.generated-runtime-lock` до открытия store. Второй экземпляр
отказывается запускаться. Штатный выход снимает только собственный lock. После аварии lock сохраняется:
владелец в root окне проверяет отсутствие прежнего сервера **и worker-процессов**, сохраняет owner.json для
разбора и только после этого снимает lock. PID сам по себе не доказывает безопасность. Старые бинарники и
ручные writer-скрипты не должны работать с этим DATA_DIR во время обслуживания.

Shared leases синхронно захватываются до HTTP обработки generated read/build/publish/current и внутри
каждой активации, включая datapack/update пути. Lease HTTP живёт до завершения handler и ответа; generated read stream закрывается и при обрыве клиента; обрыв
клиента не освобождает выполняющуюся мутацию. Задание получает отдельный lease до первого save и держит
до durable terminal save. Exclusive GC при любом lease возвращает 409; новые обращения во время GC — 503.
Незавершённый `.spec.json` и неизвестные файлы заданий дают global hold, а не попытку угадать исход.

## Ручной API администратора

Все вызовы — `POST /admin/generated-retention/<действие>` с обычным admin Bearer и JSON body.
Пользовательские/worker ключи не допускаются. Секреты в аргументы shell и журналы не помещать.

1. `plan`, `{}` — точные ID, hold-причины, historical API impact, SHA256 согласуемого плана, disk free/total,
   прогноз candidate allocated bytes, незавершённые операции и их receipt SHA256. Это read-only инвентаризация.
   Чтобы разрешить изменение, владелец создаёт `<DATA_DIR>/generated-retention-policy.json`, принадлежащий
   uid сервиса, без group/world write: `{"version":1,"pinned":[],"inputs":[]}`. В `pinned` входят все явные
   fallback; `inputs` — внешние потребители generated outputs, не представленные внутренними jobs.
2. `quarantine`, `{"id":"<build>","planSha256":"<план>"}` — снова собирает план под exclusive barrier,
   проверяет ссылки и точный manifest, пишет/fsync durable intent, затем same-FS rename в приватный
   `generated-retention/<operation>/output`, fsync обоих каталогов и durable receipt завершения.
   **Historical generated GET становится 404 уже в карантине.** Source GET сохраняется. Место ещё не освобождено.
3. `recover`, `{"operation":"<uuid>"}` — сверяет receipt и оба пути после сбоя; возвращает текущее состояние.
   `"restore":true` восстанавливает только целое проверенное дерево, не перезаписывает существующий build.
   Если оба пути существуют/отсутствуют или содержимое неизвестно, операция останавливается для разбора.
   Неизвестный receipt любой операции блокирует quarantine и purge, включая повторную проверку после probes.
4. `purge`, `{"operation":"<uuid>","receiptSha256":"<receipt>","confirm":"PURGE_GENERATED_OUTPUT"}` —
   отдельное необратимое действие. Снова проверяет защиты, реальный `/health`, source GET и все публичные
   generated GET current и actual rollback: точные размеры и потоковые SHA256. Только локальные внутренние
   GET probes обходят exclusive barrier; авторизация сохраняется. После probes ссылки и quarantine проверяются
   повторно. Без успешной приёмки purge запрещён. После durable purge intent удаляется только проверенное дерево.

Карантин и receipt принадлежат uid сервиса, mode 0700/0600, на той же FS.
Штатная systemd-служба работает как `tfcpack`; root окно не меняет владельца данных на root. SHA256 envelope
обнаруживает повреждение, но не является защитой от владельца root, который может переписать файл и хеш.
Ошибку или потерянный ответ не трактовать как успех: `plan` перечисляет операции, `recover` сверяет состояние.
После начала purge restore запрещён. Resume purge допускает только неизменённое подмножество исходного
manifest; неизвестный файл, inode или каталог блокирует удаление. Если всё уже удалено, durable intent позволяет
завершить receipt без повторного удаления. Восстановление исходников/БД для этого не требуется.

`bytesReclaimed`/`allocatedBytesRemoved` — allocated bytes удалённого проверенного дерева без внешних hardlinks,
а не сумма логических размеров. Для карантина это 0. `filesystemFreeDeltaBytes` отдельно показывает изменение
`statfs` за последний проход purge; другие записи, delayed allocation и свойства FS могут менять этот показатель.
При resume allocated bytes охватывают всю операцию, free delta — только последний проход. Receipt сохраняет
результаты API-проверок. В плане видны holds и disk metrics; admission build/publish при нехватке MIN_FREE_BYTES
отвечает 507. API ошибок использует 409/503 и не запускает скрытое удаление ради освобождения диска.

## Отдельная immutable generated CAS

Выбран отдельный namespace generated objects, независимый от source CAS. Потоковые SHA256/size при записи
во временный файл, проверка и immutable atomic publication; на build — manifest path → digest/size, публикуемый
только после наличия всех объектов. Существующий авторизованный historical GET читает через manifest с теми же
байтами и правилами доступа/ошибок; частичная сборка не меняет прежний manifest. Слепые hardlinks к изменяемым
generated paths не применяются. GC учитывает manifest roots, открытых readers, queued jobs и grace period.

CAS не включён в runtime этой политики: принято, потому что изменение схемы хранения требует отдельной
миграционной приёмки. До неё нужны измеренный временный disk budget, полная потоковая проверка объектов,
shadow-сравнение historical GET, атомарное opt-in переключение и сохранённый directory fallback для отката.
Преимущество CAS — дедупликация между неизменяемыми output manifests; стоимость — дополнительные metadata,
read indirection и mark/sweep с защитой readers. Вариант copy/reflink directory оставляет старый API проще, но
не даёт переносимого content-address GC; blind hardlinks не доказывают неизменяемость. Никакой live migration
или перезаписи прежних outputs этот код не выполняет.

## Проверки и отдельная приёмка

`node --test test/generated-retention.test.mjs test/generated-storage.test.mjs test/generated-races.test.mjs`
проверяет synthetic storage, реальные jobs и локальный Pack HTTP API. CI выполняет это на Node 22 и 24.
Тесты используют временные каталоги; synthetic acceptance в unit tests не считается production acceptance.

Перед включением владелец отдельно согласует root окно: остановка внешних writers и проверка lock/сирот,
backup policy/receipts, dry-run с current/actual rollback/pinned/inputs, согласование конкретного historical API
impact и quarantine ID. Затем карантин, внешние API/health проверки и возможность restore; только после
отдельного разрешения — purge и сверка allocated/free bytes. Источники и backups сравниваются отдельно.
Автоматический scheduler и CAS migration в это разрешение не входят.
