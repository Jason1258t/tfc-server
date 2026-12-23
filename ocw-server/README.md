# OCW сервер «TFC Studio»

Независимая служба OpenCode Worker: собственный процесс, конфиг (переменные окружения),
health/readiness, auth (ключи OCW, роли admin/worker/site, отдельные от pack-ключей),
состояние воркера (worker_snapshot) и сессии (worker_sessions).

- Код — `server/ocw-server/`. Без npm-зависимостей: только Node.js 22+.
- Ключи OCW отдельные от pack-ключей: pack-ключ не открывает OCW API, OCW-ключ не открывает pack API.
- Порт по умолчанию 8791 ( pack server — 8788), слушает только локально, наружу смотрит отдельный прокси/мост.
- Состояние — `<DATA_DIR>/dev.db` (node:sqlite, без отдельной службы, бэкап — копия папки).

## Что нужно

Node.js 22+. Открывать порт только после проверки `ss -tlu np`, `ufw status` и команды root (на хосте есть другие службы).

## Установка (локально)

```bash
cd server/ocw-server
node cli.mjs key add host --role admin   # ключ администратора в ./data/keys.json
node --watch server.mjs                  # http://127.0.0.1:8791, данные — ./data
```

Программа/воркер ходит на `http://127.0.0.1:8791` с заголовком `Authorization: Bearer <ключ OCW>`.

## Ключи

Выдаёт хост — через API (`POST /admin/keys`) или прямо на сервере (`node cli.mjs key ...`).
Ключ показывается один раз. Потерял — выдайте новый и отзовите старый. Последний ключ администратора
отозвать нельзя: сначала выдайте другой.

Роли:

- `admin` — полный доступ (ключи, снимок, сессии).
- `worker` — публикация через `PUT /dev/worker` только при отключённом WSS.
- `site` — чтение (`GET /dev/worker`, `GET /dev/sessions/:task`).

## TaskService CLI (builtin/sqlite)

Задачи встроенного трекера можно создавать, ставить в очередь и наблюдать прямо из CLI, без запущенного
HTTP-сервера и без pack server/TFC/Supabase. CLI работает напрямую с `task-store` + `auth` через файл
`<DATA_DIR>/dev.db` (node:sqlite).

```
DATA_DIR=<папка> node cli.mjs task create --key <ключ> --title <строка>
    [--body ...] [--kind feature|fix|refactor|docs|infra|idea]
    [--area ...] [--priority 0-3] [--project ...] [--executor ...]
    [--state open|queued] [--idempotency-key ...]
DATA_DIR=<папка> node cli.mjs task queue --key <ключ> --id <id задачи>
DATA_DIR=<папка> node cli.mjs task watch [--key <ключ>] [--id ...] [--project ...] [--state ...] [--limit N]
DATA_DIR=<папка> node cli.mjs task backup [--dir <папка>]
DATA_DIR=<папка> node cli.mjs task restore <файл.bak>
DATA_DIR=<папка> node cli.mjs task stats
```

- `task create` — создаёт задачу (роль `admin`/`worker`), печатает `id/rev/state`. id генерируется автоматически.
- `task queue` — переводит задачу в состояние `queued` с отметкой `queued_at` (роль `admin`/`worker`).
- `task watch` — табличный вывод задач (`id, state, rev, title, project, executor, updatedAt`) с фильтрами;
  ключ любой роли.
- `task backup` — резервная копия `dev.db` под именем `task-YYYYMMDDHHMMSS.db` (по умолчанию
  `<DATA_DIR>/task-backup`, переменная `OCW_TASKS_BACKUP_DIR`).
- `task restore <файл.bak>` — копирует бэкап обратно на `dev.db`. **Перед restore сервер OCW должен быть остановлен.**
- `task stats` — статистика хранилища (без ключа, локальный CLI).

Ключ OCW: `--key` или переменная окружения `OCW_KEY`.

### Права на файлы

- `<DATA_DIR>` — `0700` (только владелец).
- `<DATA_DIR>/dev.db` — `0600` (только владелец читает/пишет).

### Бэкап и восстановление

Бэкап — через `task backup` (или копию папки `<DATA_DIR>`). Восстановление — через `task restore <файл.bak>`
на остановленном сервере. Для сохранности после удаления контейнера `<DATA_DIR>` должен быть на постоянном
volume, а бэкапы — отдельно от него.

### Важно

Файл `dev.db` (SQLite) **не должен** размещаться на общей сетевой FS: `node:sqlite` не поддерживает
multiwriter (одновременную запись нескольких процессов в один файл). Единственный писатель — OCW сервер на
одном `DATA_DIR`. См. переменные `OCW_TASKS_*` в `.env.example`.

## API

| Запрос                             | Кто             | Что делает                                                   |
| ---------------------------------- | --------------- | ------------------------------------------------------------ |
| `GET /health`                      | все             | жив ли, готов ли к приёму запросов, статистика хранилища     |
| `GET /ready`                       | все             | готовность хранилища (ключи загружены, dev.db открыт)        |
| `GET /auth/me`                     | ключ любой роли | `{ id, name, role }` текущего ключа                          |
| `POST /admin/keys`                 | admin           | `{ name, role }` → `{ id, name, role, key }` (ключ один раз) |
| `GET /admin/keys`                  | admin           | ключи (имя, роль, кто выдал — без самих ключей)              |
| `DELETE /admin/keys/:id`           | admin           | отозвать                                                     |
| `PUT /dev/worker`                  | admin/worker    | снимок состояния воркера (опубликован воркером)              |
| `GET /dev/worker`                  | ключ любой роли | снимок для сайта (null, пока воркер не публиковал)           |
| `GET /dev/sessions/:task`          | ключ любой роли | итоги попыток сессий задачи (свежие сверху)                  |
| `GET /dev/sessions/:task/:attempt` | ключ любой роль | одна сессия с событиями                                      |

### Канал управления работником (gRPC + WebSocket)

| Запрос                   | Кто             | Что делает                                                                                                |
| ------------------------ | --------------- | --------------------------------------------------------------------------------------------------------- |
| `POST /dev/command`      | admin           | команда через gRPC + command-journal (commandId, payload hash, expectedWorkerEpoch, expectedStateVersion) |
| `GET /dev/command/:w/:c` | admin           | результат команды из journal (без WS уведомления, GetCommandResult)                                       |
| `GET /dev/state/:w`      | ключ любой роли | состояние работника через gRPC GetState (stateVersion, workerEpoch, streamCursor)                         |

### Старые HTTP/SSE обёртки (только миграция)

| Запрос                       | Кто             | Что делает                                                         |
| ---------------------------- | --------------- | ------------------------------------------------------------------ |
| `POST /dev/sse/command`      | admin           | тот же handler и journal, один writer; без скрытого fallback на WS |
| `GET /dev/sse/command/:w/:c` | admin           | тот же journal                                                     |
| `GET /dev/sse/state/:w`      | ключ любой роли | gRPC GetState через тот же handler                                 |

Ответы — JSON, ошибка — `{ error, ... }`.

### Рейтинги Q/R/S (#675)

| Запрос                            | Кто             | Что делает                                                                                                                   |
| --------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `GET /ratings/summary`            | ключ любой роли | список снимков рейтингов Q/R/S (фильтры: project, model, endpoint, profile, policy_version, limit, offset, cursor)           |
| `GET /ratings/model/:model`       | ключ любой роли | последний снимок рейтинга по модели                                                                                          |
| `GET /ratings/endpoint/:endpoint` | ключ любой роль | последний снимок рейтинга по эндпоинту                                                                                       |
| `GET /ratings/profile`            | ключ любой роль | последний снимок рейтинга по профилю (`?profile=`)                                                                           |
| `GET /ratings/policy-version`     | ключ любой роль | текущая версия policy рейтинга (из Supabase или константа по умолчанию `ocw-rating/v1`)                                      |
| `GET /eligibility/:model?role=`   | ключ любой роль | профиль пригодности модели к роли (`?role=code                                                                               | lead | review`, по умолчанию `code`); без данных — `unverified`, не 404 |
| `GET /route/assess`               | ключ любой роль | оценка задачи #763: кэш-ключ `project+taskId+revision+criteriaHash+policyVersion`, сложность, профиль, требуемые возможности |
| `GET /route/availability`         | ключ любой роль | одна запись матрицы доступности model×gateway×executor×taskProfile с `state`, `ttl`, `reason` (#763)                         |

Ответы — JSON, ошибка — `{ error, code }`. При недоступности Supabase — `503 { error, code: 'SOURCE_UNAVAILABLE' }`.

### Живой снимок воркера с рейтингами

`PUT /dev/worker` принимает произвольные поля снимка, включая `ratings` — текущие значения рейтингов Q/R/S.
`GET /dev/worker` возвращает снимок целиком, включая поле `ratings`, если оно было сохранено.
Старые клиенты, не знающие о поле `ratings`, читают снимок как есть — обратная совместимость не ломается.

### Прямая панель воркера

Укажите `OCW_ORIGINS`, `OCW_FIREBASE_PROJECT_ID` и `OCW_APP_CHECK_PROJECT_NUMBER`.
На маршрутах панели сервер проверяет Firebase ID (Bearer) и `X-Firebase-AppCheck` независимо от Pack.
Нужен `player: true`, для команд и техработ дополнительно `role: admin`. Ключи OCW для машинных
клиентов работают отдельно. По умолчанию Firebase даёт только чтение TaskService через `GET /tasks` и
`GET /tasks/:id`, включая очередь `?state=queued&sort=queued_at`. Кодируйте TaskRef целиком.

- `GET /dev/worker/events` отдаёт SSE `snapshot` с полем `worker` при подключении и после обновлений.
  `GET /dev/worker` и `GET /dev/stats` читают последнее сохранённое состояние.
  `PUT /dev/worker/maintenance` меняет только отметку техработ, сохраняя возраст снимка.
- `GET /dev/session?task=N&v=2` открывает отдельный SSE сессии. `POST /dev/session/log` с
  `{task: N}` запрашивает журнал через этот канал. Для истории используйте
  `GET /dev/sessions/:task/:attempt?v=2`, кодируя символ `#` как `%23`.
- `POST /dev/worker/pause`, `POST /dev/worker/resume` и варианты `/dev/worker/executors/:id/{pause,resume}`
  принимают `commandId`, `expectedWorkerEpoch` и `expectedStateVersion`. Обе величины из одного
  снимка SSE должны быть положительными безопасными целыми. Это требование действует и для
  `/dev/command` и `/dev/sse/command`. Устанавливать сначала Worker, затем API, затем панель.
  Перед отправкой API проверяет `WorkerEpochV1` в GetCapabilities.methods и эпоху GetState.
  Без поддержки возвращается `unsupported_worker_epoch`, при смене эпохи — `stale_epoch`.
  Ожидаемая эпоха входит в JSON payload и хеш команды. Журнал хранит её отдельно.
  Учитывать `applied` только при совпадении `result.workerEpoch` с эпохой команды и текущего
  снимка. Квитанция прежней эпохи историческая. При потере подтверждения API читает
  GetCommandResult без повторной отправки команды, несовпадающий результат оставляет
  команду в `reconciling`. OCW вызывает WorkerControl через mTLS
  (`WORKER_GRPC_HOST/PORT/CA/KEY/CERT`). Только `applied` подтверждает применение. При потере ответа
  `GET /dev/worker/commands/:commandId` сверяет журнал с GetCommandResult. Повтор того же запроса
  атомарно распознаётся в SQLite. При незавершённой команде повтор только читает GetCommandResult.
  Поздний таймаут и истечение срока отправки не меняют финальную квитанцию. Изменение тела при том же идентификаторе даёт 409.

Воркер подключается к `wss://<host>:8794/ocw/events` с подпротоколами `ocw` и значением
`OCW_WS_WORKER_KEY`. Укажите `OCW_WS_CERT`, `OCW_WS_KEY` и одинаковый `OCW_WORKER_ID` на обеих сторонах.
Сервер отклоняет второе подключение до закрытия первого (409) и отключает HTTP-публикацию при настройке WSS. `snapshot` содержит
состояние в payload, `event` передаёт пачку сессии, итог или ответ журнала. Сервер передаёт в `hello` подписки, открытые запросы журнала и `cursor`
(`workerId`, `workerEpoch`, `streamId`, `seq`) либо null. Первый пакет нового потока — полный снимок с seq=1.
В пределах потока идут последовательные номера. Пропуск, конфликт или старая эпоха закрывают соединение.
После переподключения повторяют неподтверждённые пакеты с тем же конвертом. Накопительное
`ack` следует за фиксацией данных и курсора в одной транзакции SQLite. Сервер сверяет последние
256 квитанций. У живого хвоста максимум 400 событий и 512 КиБ на задачу, для восстановления
после перезапуска используются последние 128 хвостов не старше 90 секунд. Итоги попыток хранятся
отдельно. Разовые запросы журналов остаются в памяти процесса. Адреса `/dev/command` и
`/dev/sse/command` принимают только ключ OCW admin, настроенный workerId и методы PauseExecutor
или ResumeExecutor с теми же правилами дедупликации, что у панели. Исполнитель задаётся в `payload.executorId`.
При запуске сервер не открывает базу Pack.

### Отдельная статистика прямой панели

Сервер предлагает `hello.payload.statisticsProtocol=statistics-v1` в обычном WSS
`/ocw/events`. Только подтверждение тем же полем в снимке включает раздельное чтение.
Без него панель использует полный снимок, как и с прежним Worker. Прежний
`GET /dev/stats` сохраняет формат `{stats}`. При раздельной передаче до первой
публикации он возвращает пустой массив. Старая панель, читающая только снимок,
не увидит вынесенные поля, поэтому обновите клиент до включения разделения.

- `GET /dev/worker/statistics?workerEpoch=N` использует авторизацию `GET /dev/worker`
  (Bearer с доступом сайта либо Firebase игрока и X-Firebase-AppCheck).
  Ответ 200 содержит `{workerEpoch,cursor:{streamId,seq,eventId},occurredAt,stats,passiveStats,qualityCases}`.
  При 204 дождитесь следующей публикации. При 409 перечитайте управляющий снимок.
  Запрашивайте последовательно, отбрасывайте другую эпоху и сравнивайте seq только
  внутри streamId. Возраст данных определяйте по occurredAt, отдельно от состояния управления.
- WSS `/ocw/statistics` использует тот же узел, токен и подпротоколы `ocw,token`,
  отдельное соединение после ACK согласованного снимка и тот же маркер в hello.
  Один кадр до 8 МиБ заменяет данные полностью. Конверт версии 1 с type=statistics,
  workerId, workerEpoch, streamId и eventId (UUID), seq и occurredAt содержит
  payload из трёх указанных полей. Новый поток начинает с seq=1 и новым streamId.
  Работник ждёт ACK до 8 секунд, обычный период публикации 60 секунд.
- Фоновый поток разбирает кадры и записывает снимок и курсор в отдельную
  `statistics.db`. ACK отправляется после фиксации и повторной проверки связи
  с управляющим соединением. Статистика не меняет stateVersion, свежесть, курсор
  и подписки управления. После перезапуска API ждёт новую полную публикацию.
  При обрыве источника в пределах эпохи доступна последняя принятая выборка.

Для сквозной проверки с поддерживающим разделение Worker добавьте
`OCW_TEST_STATISTICS=1` к команде direct-ocw-smoke с временным сертификатом.

## Переменные окружения

См. `.env.example`.

## Перенос состояния из pack server

При первом запуске OCW сервер копирует таблицы `worker_snapshot` и `worker_sessions` из
pack-server `dev.db` (`packDataDir` — по умолчанию `../pack-server/data` относительно `DATA_DIR` OCW).
Перед копированием делается резервная копия pack-базы в `<packDataDir>/dev-backup/`.
Перенос идемпотентный: повторный запуск не дублирует записи (отмечено в `ocw_meta`).

После переноса pack server больше не пишет в эти таблицы — его `/dev/*` маршруты временно
проксируются на OCW сервер через compatibility proxy (срок удаления ограничен; см. задачу #821).

## Переменные окружения

См. `.env.example`.

## TaskService v1 — встроенный трекер задач

TaskService v1 — встроенный трекер задач OCW сервера. Это автономное хранилище задач (профиль `builtin/sqlite` по умолчанию для нового развёртывания), которое один экземпляр OCW сервера владеет и единственный пишет в файл `<DATA_DIR>/dev.db` (node:sqlite). Pack server, сеть TFC и Supabase не нужны. Серверные ключи OCW (роли `admin`/`worker`/`site`) используются для доступа к API; они отдельны от pack-ключей.

TaskService объявляет версию контракта `task-service/v1` (заголовок `Task-Service-Version: v1` и поле `apiVersion` в теле ответа). Клиент проверяет major-версию перед вызовами; при несовпадении major — отказ с кодом `UNSUPPORTED_VERSION`.

### Методы TaskService v1

| Метод      | Что делает                                                                                                                                                                                              | Права            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `create`   | Создать задачу: `title` обязателен, также `body`, `kind` (`feature                                                                                                                                      | fix              | refactor | docs | infra | idea`), `area`, `priority`(0–3),`project`, `executor`, `checklist`, `dependsOn`, `idempotencyKey`. Возвращает `Task`с`id`, `rev`, `state`. | `admin`/`worker` |
| `read`     | Прочитать задачу по `id` с полным состоянием: `rev`, чек-лист, зависимости, ссылки на документы и артефакты, журнал (последние записи). Если задачи нет — `NOT_FOUND` (404).                            | любая роль ключа |
| `list`     | Список задач с фильтрами (`state`, `project`, `executor`, `kind`, `area`, `priority`, `queued`), сортировкой и пагинацией (`limit`/`offset`).                                                           | любая роль ключа |
| `update`   | Обновить задачу с оптимистичной блокировкой по `expectedRev`. Если текущая `rev` не совпадает — `REVISION_CONFLICT` (409). При успехе `rev` инкрементируется, `updatedAt` обновляется, запись в журнал. | `admin`/`worker` |
| `revision` | Вернуть текущую ревизию `{ id, rev, updatedAt }` без остального тела. Используется клиентом перед `update` для получения актуальной `expectedRev`.                                                      | любая роль ключа |

### Чек-лист, журнал, очередь

- **Чек-лист** — пункты `{ id, text, done, order? }`. Операции: добавить пункт, переключить `done = true/false`. Фиксируется в журнале как системное событие, `rev` инкрементируется. Порядок пунктов сохраняется.
- **Журнал** — append-only записи `{ id, kind, author?, text, createdAt }`, где `kind` — `comment` (комментарий), `status` (смена состояния, пишется автоматически), `note` (рабочая запись), `system` (чек-лист, зависимость, claim/heartbeat/finish/release). Записи не редактируются и не удаляются.
- **Очередь** — задачи в состоянии `queued` с отметкой `queued_at`, упорядочены по `queued_at`. Задача не может попасть в `queued`, пока все `dependsOn` не в состоянии `done`/`finished` (delivery-readiness).

### Жизненный цикл исполнения: claim → heartbeat → finish → release

| Переход                              | Метод                              | Кто может инициировать                 | Предварительное условие                                  |
| ------------------------------------ | ---------------------------------- | -------------------------------------- | -------------------------------------------------------- |
| — → `open`                           | `create`                           | автор задачи                           | `idempotencyKey` опционален                              |
| `open` → `queued`                    | `queue` / `update {state: queued}` | автор или право на `project`           | все `dependsOn` в `done`/`finished`                      |
| `open`/`queued` → `claimed`          | `claim`                            | `executor` или право на `project`      | задача не в `claimed`/`in-progress`/`finished`/`dropped` |
| `claimed` → `in-progress`            | `heartbeat`                        | только текущий claim-холдер            | аренда не истекла, `claimId` совпадает                   |
| `claimed`/`in-progress` → `finished` | `finish`                           | текущий claim-холдер или админ проекта | аренда не истекла, `claimId` совпадает, delivery-ready   |
| `claimed`/`in-progress` → `open`     | `release`                          | только claim-холдер                    | аренда не истекла, `claimId` совпадает                   |
| любое → `dropped`                    | `update {state: dropped}`          | только админ проекта                   | фиксируется в журнале с причиной                         |

`claim` — атомарная операция с арендой (lease/fencing token `claimId`) на время `claimTtl` (по умолчанию 10 мин). После истечения аренды без `heartbeat` задача автоматически возвращается в `open`, claim сбрасывается; старый владелец после `restart` или истечения аренды не может завершить задачу (`finish`/`release` с истёкшим `claimId` — `INSUFFICIENT_RIGHTS` 403).

### Ревизия и идемпотентность

- `rev` растёт при любом изменении задачи (смена `state`, чек-лист, поля, `dependsOn`, claim/heartbeat/finish/release). `rev` используется как `expectedRev` в последующих `update` — клиент должен прочитать актуальную ревизию (`revision`/`read`) и повторить с новой `expectedRev` при конфликте.
- Ключ идемпотентности `idempotencyKey` (заголовок `Idempotency-Key` / поле `CommandId` в командах claim/heartbeat/finish/release) обязателен для `create`, `claim`, `heartbeat`, `finish`, `release`. Повтор с тем же ключом в окне идемпотентности (24 ч) не дублирует действие — возвращает результат первого вызова. Тот же ключ с иными параметрами — `IDEMPOTENCY_REPLAY` (409). Ключ фиксируется в журнале (`kind=system`).

Управление задачами из командной строки без запущенного HTTP-сервера — см. раздел «TaskService CLI (builtin/sqlite)» выше (`task create/queue/watch/backup/restore/stats`).

## Профиль развёртывания и выбор adapter/backend

TaskService v1 разворачивается в одном из трёх профилей. Выбор задаётся **конфигурацией при развёртывании**, не динамически после сетевой ошибки или недоступности источника. При недоступности источника операция возвращает `SOURCE_UNAVAILABLE` (503) и не скрыто перенаправляется на второй backend — нет автоматического фоллбэка `builtin/sqlite → builtin/supabase` и наоборот, нет перенаправления `builtin → tfc` и обратно.

### Профили

| Профиль            | По умолчанию для нового | Хранилище                               | Credentials                  | Нужна сеть TFC     | Нужен Supabase | Нужен native DB копия в TFC |
| ------------------ | ----------------------- | --------------------------------------- | ---------------------------- | ------------------ | -------------- | --------------------------- |
| `builtin/sqlite`   | да                      | SQLite файл + миграции локальной службы | не требуются                 | нет                | нет            | нет                         |
| `builtin/supabase` | нет                     | Supabase (транзакции/RPC)               | service-role ключ на сервере | нет                | да             | нет                         |
| `external/tfc`     | нет                     | TFC dev tracker (внешний адаптер)       | credentials TFC              | да (для источника) | нет            | нет                         |

**`adapter=builtin, storage=sqlite`** — профиль по умолчанию для нового развёртывания. Нужен только файл хранилища SQLite и постоянный volume для файла БД. Credentials не требуются (локальный файл). Полный минимальный task flow (`create → read → list → update → revision → claim → heartbeat → finish`) проходит локально без сети TFC и без Supabase. Работает без TFC и без Supabase.

**`adapter=builtin, storage=supabase`** — нужен Supabase `service-role` ключ на сервере (секрет остаётся на сервере, не попадает на клиент/воркер). Проверяется workspace/project isolation (RLS/схемы Supabase). Сеть TFC не нужна. Локальный SQLite файл/volume не требуется.

**`adapter=tfc`** — внешний адаптер TFC dev tracker через тот же контракт `task-service/v1`. Нужна сеть TFC и credentials TFC. Локальный SQLite файл/volume и Supabase не нужны. Существующая рабочая установка TFC сохраняет явно `external/tfc`; обновление не переключает её на пустую native DB.

Переменные окружения профиля задач (все из `.env.example`):

| Переменная                            | Значение по умолчанию    | Назначение                                                        |
| ------------------------------------- | ------------------------ | ----------------------------------------------------------------- |
| `OCW_TASKS_STORAGE`                   | `sqlite`                 | `sqlite` \| `supabase` — выбирается при развёртывании             |
| `OCW_TASKS_DB_FILE`                   | `<DATA_DIR>/dev.db`      | файл хранилища задач (builtin/sqlite)                             |
| `OCW_TASKS_BUSY_TIMEOUT_MS`           | `5000`                   | busy retry при SQLITE_BUSY, мс                                    |
| `OCW_TASKS_RETENTION_DAYS`            | `14`                     | хранение записей задач, дни                                       |
| `OCW_TASKS_BACKUP_DIR`                | `<DATA_DIR>/task-backup` | директория резервных копий dev.db                                 |
| `OCW_TASKS_SUPABASE_URL`              | —                        | URL Supabase project (только для storage=supabase)                |
| `OCW_TASKS_SUPABASE_SERVICE_ROLE_KEY` | —                        | service-role ключ Supabase, только на сервере (не в логи/браузер) |

### Без обязательной миграции текущего TFC deployment

Существующая установка TFC сохраняет внешний источник (`external/tfc`) — обновление не переключает её на пустую native DB и не требует миграции. Новая установка получает `builtin/sqlite`. tasks.storage (хранилище задач) не равно analytics.storage (аналитическое хранилище): выбор хранилища задач независим от аналитики, отсутствие credentials аналитики не ломает task flow.

## Минимальные команды standalone deploy

### Установка

```bash
sudo mkdir -p /opt/tfc-ocw
sudo cp -r server/ocw-server/ /opt/tfc-ocw/
sudo mkdir -p /var/lib/tfc-ocw
sudo chmod 0700 /var/lib/tfc-ocw
```

### Первый ключ администратора OCW (отдельный от pack-ключей)

```bash
cd /opt/tfc-ocw
DATA_DIR=/var/lib/tfc-ocw node cli.mjs key add host --role admin
```

Ключ показывается один раз. Потеряли — выдайте новый и отзовите старый. Последний ключ администратора отозвать нельзя: сначала выдайте другой.

### Запуск сервера

```bash
DATA_DIR=/var/lib/tfc-ocw PORT=8791 node server.mjs
```

Или systemd служба `tfc-ocw` (см. `deploy/tfc-ocw.service`). Сервер слушает по умолчанию только локально (`127.0.0.1`); наружу смотрит отдельный прокси/мост.

### Работа с задачами (CLI, подзадача 11)

```bash
DATA_DIR=/var/lib/tfc-ocw node cli.mjs task create --key <ключ> --title "Название" --body "Описание" --kind feature --project site --priority 1
DATA_DIR=/var/lib/tfc-ocw node cli.mjs task queue --key <ключ> --id <id задачи>
DATA_DIR=/var/lib/tfc-ocw node cli.mjs task watch --key <ключ> --limit 20
DATA_DIR=/var/lib/tfc-ocw node cli.mjs task stats
```

Ключ OCW: `--key` или переменная окружения `OCW_KEY`.

### HTTP API `/tasks` через ключ OCW

```bash
curl -H "Authorization: Bearer <ключ OCW>" http://127.0.0.1:8791/tasks
```

### Бэкап и восстановление (бэкап dev.db в `<DATA_DIR>/task-backup`)

```bash
DATA_DIR=/var/lib/tfc-ocw node cli.mjs task backup
DATA_DIR=/var/lib/tfc-ocw node cli.mjs task restore <файл.bak>
```

Перед `restore` сервер OCW должен быть остановлен. Права на `dev.db` — `0600` (только владелец читает/пишет). Для сохранности после удаления контейнера `<DATA_DIR>` должен быть на постоянном volume, а бэкапы — отдельно от него.

## Важные ограничения

- `dev.db` — локальный файл SQLite, **один writer**: на одном `DATA_DIR` должен работать только один экземпляр OCW сервера.
- Не размещайте `dev.db` на общей сетевой FS: `node:sqlite` не поддерживает multiwriter (одновременную запись нескольких процессов в один файл).
- Сохранность после удаления контейнера: постоянный volume для `DATA_DIR` + регулярный `task backup` (бэкапы храните отдельно от volume).
- OCW ключи отдельные от pack-ключей: pack-ключ не открывает OCW API, OCW-ключ не открывает pack API.

### Миграции Supabase TaskService

Для отдельного проекта TaskService применяются по порядку `migrations/001_init.sql` и
`migrations/002_prepare_dependencies.sql`. Проект аналитики воркера не служит хранилищем задач.
Вторая миграция переводит время Unix в миллисекундах в `bigint`, добавляет `worker_may_take`
(по умолчанию `true`) и RPC `ts_prepare_dependencies`. Старые сигнатуры RPC заменяются;
на время миграции сервер TaskService останавливают. Каждая миграция применяется одной транзакцией
(например, `psql --single-transaction --set ON_ERROR_STOP=1 --file <миграция>`). RPC доступны только `service_role`.
Миграция 002 идемпотентна и явно выдаёт `service_role` минимальные права на таблицы и последовательности
TaskService. Включать автоматическую выдачу прав на новые таблицы `public` или давать доступ
`anon`/`authenticated` не требуется. На существующей выделенной установке с migration 002
повторно примените обновлённую 002 в окно обслуживания; она не отключает RLS и не меняет данные задач.
Ключ хранится только на сервере в `OCW_TASKS_SUPABASE_SERVICE_ROLE_KEY`.

`prepareDependencies` атомарно проверяет весь незавершённый граф, ставит предшественников перед
целью в начале очереди, сохраняя порядок остального хвоста. Повтор готового порядка возвращает
`changed=false` без изменения ревизий. Цикл, отсутствующий или недоступный предшественник,
запрет `workerMayTake` и устаревшая ревизия дают отказ без перестановки. Блокировка таблицы
исключает конкурентное изменение графа и очереди во время подготовки.

## Миграции аналитики OpenCode Worker

Аналитика (worker analytics/telemetry/derived metrics) живёт в отдельной схеме `analytics` с таблицами
`an_*` (`an_raw_events`, `an_requests`, `an_attempts`, `an_sessions`, `an_benchmark_runs`,
`an_benchmark_results`, `an_external_evidence`, `an_aggregates`, `an_policy_versions`,
`an_rating_snapshots`). Миграции — `server/ocw-server/migrations/003_analytics_schema.sql` и
`004_analytics_aggregates.sql` (после `002`) и `007_analytics_rating_views.sql` (снимки рейтингов Q/R/S и
представление `v_rating_snapshots_by_project`), применяются одной транзакцией и идемпотентны. Таблицы включают `row level security` с колонкой `project`
для изоляции (политики добавляются отдельно); ключи API и полные промпты не хранятся. `ts_*` таблицы
TaskService и схема `public` не затрагиваются.

## Реестр инстансов и адресация задач (#680)

В конфиге OCW сервера (`OCW_INSTANCES`, JSON) заведен реестр инстансов: у каждого `id`, `name`,
`role` (`primary`/`test`), `provider`, `modelPolicy`, `maxConcurrentTasks`. Валидация при старте:
уникальные `id`, ровно один основной (`primary`), `maxConcurrentTasks` целое >= 1. Без реестра
читается как один основной инстанс NVIDIA; невалидный реестр не позволяет серверу стартовать.

Живой снимок воркера (`PUT /dev/worker`) публикует `instances[]` — для каждого инстанса: `id`,
`имя`, `роль`, `провайдер`, `статус` (`idle`/`busy`/`paused`/`offline`), `current` (текущая
задача), `queueLen` (длина очереди). Снимок без `instances` читается без изменений — совместимость
со старыми клиентами.

Задачу можно адресовать инстансу через поле `executor` (TaskService v1 / TFC dev tracker). При
`claim` адресованная задача достаётся только Named инстансу (`instanceId` или имя ключа совпадает
с `executor` задачи), и запись в журнале называет инстанс. Неадресованные задачи берёт основной
инстанс; тестовый инстанс такие не берёт — решение самого воркера, сервер лишь обеспечивает
адресацию. `prepareDependencies` проверяет `project`/`executor` permissions для всей цепочки:
несовместимая адресация блокирует всю операцию без перестановки очереди.

Примечания из уточнения Jason (doc:118): worker-specific реестр/снимок/управление принадлежат
независимому OCW server (#760), отдельно от pack server. `executorId` и модель политики раздельны;
явная адресация сохраняется, выбор из разрешённых конфигураций делает #763. Gate #759 обязателен
при выдаче/claim. Не переносить игровые функции в OCW.

При adapter=tfc перезапуск OCW не освобождает назначения во внешнем трекере. Pack обрабатывает только истёкшие аренды с проверкой ревизии, идентификатора аренды и исполнителя. Массовый сброс через /dev/claims/reset отключён.

### Адресный запуск через TFC

Для изолированного профиля ordinary настройте два разных ключа роли worker.
В OCW укажите идентификатор ключа демона в `OCW_ADMISSION_KEY_ID`. Отдельный токен адаптера TFC
(`tfca_` и 32 случайных байта в base64url без заполнения) читается из
`OCW_PACK_ADMISSION_TOKEN_FILE` владельца процесса с режимом 0600 без ссылок.
Используйте HTTPS origin Pack или локальный loopback.
[Настройки Pack](../pack-server/README.md#изолированный-допуск-taskservice)
задают проект и хеш токена. Только старт и чтение квитанции используют этот токен.
Сверка и прочие запросы сохраняют прежнюю авторизацию. Без файла адаптер сохраняет
маршруты /dev с прежними ограничениями общих ролей. При отказе отдельного входа
автоматического перехода на общий ключ нет.
POST `/tasks/:encodedRef/start` сверяет версию и эпоху через gRPC, проверяет состояние исполнителя
по WSS и передаёт в TaskService допуск на срок до 15 секунд с момента снимка. Pack сверяет
проект, ревизию, поколение и зависимости в одной транзакции. Повтор с тем же claimIdentity
возвращает актуальную квитанцию. Смена параметров запрещена. После неопределённого результата
не выдавайте новый идентификатор попытки до сверки квитанции. Старый маршрут сохраняется до
переключения остальных профилей и приёмки #1055.

Сквозная проверка из корня tfc-server с локальной копией воркера, поддерживающей TaskService.
Сценарий использует временные БД, loopback и тестовый сертификат.

```sh
dir=$(mktemp -d)
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout "$dir/key" -out "$dir/cert" \
  -subj /CN=localhost -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
OCW_WORKER_DIR=/absolute/path/to/opencode-worker NODE_EXTRA_CA_CERTS="$dir/cert" \
  OCW_TEST_KEY="$dir/key" node test/fixtures/direct-ocw-smoke.mjs
```

### Потеря ответа при старте

При неопределённом исходе POST `/tasks/:encodedRef/start` клиент передаёт тот же запрос
на `/tasks/:encodedRef/start-receipt`. Эта операция только сверяет действующую квитанцию
и повторяет проверки WSS, gRPC, исполнителя и ревизии. Повторно назначить задачу она не может.
Для расследования после отключения предусмотрен POST `/tasks/:encodedRef/inspect-start`
с той же привязкой. Ответ с `recoveryOnly: true` не разрешает исполнение. Отсутствие квитанции
не доказывает, что запрос не дошёл. Устранение неопределённости не должно менять идентификатор попытки.

### Контроллер завершения

Отдельный ключ роли `site` с идентификатором `OCW_RECONCILIATION_KEY_ID` даёт контроллеру
доступ к `inspect-start` и операциям сверки версии 2. Этот ключ не выдаётся демону, браузеру
или модели. Право запуска контроллеру не требуется. При недоступности версии 2 контроллер
не переключается на общий PATCH, повтор запуска или снятие назначения.

Для адресного старта проверка исключительного владения очередью и независимое доказательство
исхода обязательны одновременно. На стенде они передаются серверу как защищённые локальные
источники. В рабочей конфигурации эти источники не подключены (#1082, #1090).
При неопределённом исходе задача сохраняет назначение. Успех со всеми отметками,
подтверждением доставки и отчётом допускает только передачу на проверку. Возврат в «Надо»
требует доказательства безопасного остатка. Сверка и отмена используют одну квитанцию.

В режиме v3 контроллер проверяет на `GET /tasks/reconciliation-capability` наличие
`admittedLaunch=invocation-v1`, `evidence=signed-pair-v1` и `launchFence=consume-once-v1`.
Демон передаёт одинаковое тело с UUID `invocation` в `start`, `start-receipt` и
`POST /tasks/:encodedRef/reconcile-launch` для freellmapi / ordinary-local-code-v1.
Только последний ответ с совпадающими `launch.claimIdentity` и `launch.invocation`
разрешает исполнение при сохранении допуска и отсутствии паузы. Потеря ответа
запрещает исполнение. Контроллер передаёт подписанные свидетельства через
`POST /tasks/:encodedRef/reconciliation-evidence`. Ключ контроллера не даёт права запуска.

### Отзыв завершения и состояние запуска v3

Для раздельного подтверждения требуется `reconciliation.revokeOutcome=terminal-launch-v1`.
У `POST reconciliation-revoke`, повторного `POST reconciliation-arm` после отзыва и
`GET reconciliation-control?claimIdentity=…` одинаковый ответ в поле `control`.
Если завершение уже зафиксировано, возвращаются `state=committed` и прежняя квитанция.
Иначе после фиксации отзыва `terminal=revoked` запрещает завершение через этот протокол.

| state        | launch.state | Что делать                                                                           |
| ------------ | ------------ | ------------------------------------------------------------------------------------ |
| revoked      | unused       | Разрешение закрыто до выдачи. Отложенный запуск запрещён.                            |
| stop-pending | consumed     | Разрешение израсходовано. Удерживать резерв до независимого подтверждения остановки. |
| stopped      | stopped      | Остановка подтверждена через `confirmStopped` по паре свидетельств.                  |
| unknown      | unknown      | Удерживать резерв и выяснить причину расхождения.                                    |

Контроллер сверяет оба состояния, `launch.claimIdentity` и `launch.invocation` со своим
намерением. При потере ответа читает состояние или повторяет только точный отзыв.
При отсутствии идентификаторов, несовпадении или ответе старого сервера сохраняет резерв.
В смешанной базе при отсутствии записи запуска результат также неизвестен. Чистый v2
сохраняет прежний ответ. Отзыв не меняет статус карточки и не разрешает повторное исполнение.

### Одноразовый запуск v3 через OCW

Из корня tfc-server с Node 24, OpenSSL 3 и локальным репозиторием Worker в
`OCW_REPO` запустите в отдельной оболочке:

```sh
(
  set -eu
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  git -C "${OCW_REPO:?}" archive b0f5dd7121ff0adcac0969ad129ba5fa5d3354f8 > "$dir/worker.tar"
  mkdir "$dir/worker"
  tar xf "$dir/worker.tar" -C "$dir/worker"
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout "$dir/key" -out "$dir/cert" \
    -subj /CN=localhost -addext "subjectAltName=DNS:localhost,IP:127.0.0.1"
  export OCW_WORKER_DIR="$dir/worker" NODE_EXTRA_CA_CERTS="$dir/cert" OCW_TEST_KEY="$dir/key"
  node test/fixtures/direct-ocw-smoke.mjs v3
  node test/fixtures/direct-ocw-smoke.mjs v3-lost
)
```

Оба режима теряют ответ Pack после записи старта, восстанавливают квитанцию и проверяют
повторную выдачу разрешения через клиент (409, одна выдача). В режиме `v3` две подписи
Ed25519 подтверждают моделируемую неудачу проверки. После потери ответа на завершение
клиент читает квитанцию возврата в todo. В `v3-lost` теряется сам ответ на reconcile-launch,
клиент получает unknown и задача остаётся doing. Теряется и первый ответ на отзыв.
Чтение подтверждает stop-pending, старый клиент сохраняет неопределённый исход. Сообщения об отсутствии квитанции до записи
и об отказе повторного запуска ожидаемы.

Реальны HTTP API OCW, WSS со снимком, GetState по gRPC mTLS и маршруты Pack с временной SQLite.
Тестовый HTTP-сервер Pack подставляет доверенного отправителя. Создание задачи и запись отчёта
идут напрямую через маршрутизатор Pack. Снимок, исключение конкурента, работа исполнителя,
артефакт и свидетельства моделируются в одном процессе. Ключи подписантов раздельные,
сертификат mTLS общий для обеих сторон. Реальный процесс задания не запускается.

### Закрытие записи панели

`OCW_PANEL_WRITES=closed` при запуске закрывает HTTP-запись снимка, запрос журнала
сессии, техработы, паузу и возобновление, включая исполнителей, /dev/command и
/dev/sse/command. После авторизации ответ — HTTP 409 с `code=OCW_DIRECT_CLOSED`.
Чтение квитанций, TaskService и приём WSS для наблюдения сохраняются. Остановка
самого источника WSS при возврате выполняется отдельно. Значение по умолчанию —
`open`. Порядок [смены канала управления](../pack-server/README.md#смена-канала-управления-ocw)
предусматривает период с закрытыми командами на обоих входах.

### Передача содержимого вложений TaskService

Изолированный контракт #1119 по умолчанию выключен. Для `OCW_TASKS_ADAPTER=tfc`
его открывает `OCW_ARTIFACT_TOKEN_SHA256` с SHA-256 выделенного токена в виде
64 строчных hex. Формат токена — префикс `ocwa_` и 32 случайных байта в base64url
без заполнения. Клиент передаёт `X-OCW-Artifact: Bearer <токен>` через защищённое
соединение. Исключите заголовок из журналов и перенаправлений. Для отзыва уберите
хеш и перезапустите API.

Токен храните отдельно от реестра ключей OCW и ключей Pack. Он разрешает только
чтение и запись содержимого вложений для всех доступных адаптеру задач.
Не сочетайте его с Authorization или Firebase App Check. Обычные ключи и Firebase
не открывают маршруты содержимого. Не выдавайте этот токен исполнителю, которому
нужен доступ только к отдельной задаче (#1055).
Адаптер использует `OCW_PACK_BASE` (HTTPS origin или loopback) и прежний
`OCW_PACK_TOKEN`. Pack самостоятельно проверяет права на вложения. Роль worker
не разрешает запись. Не повышайте права ключа для включения маршрута.

- `POST /tasks/:encodedRef/artifacts/content` принимает непустые байты с
  `Content-Length`, `X-File-Name` (encodeURIComponent имени без пути) и
  `X-File-Sha256` (64 строчных hex). Для задачи 12 ссылка
  `tfc:pack/pack:12` кодируется как `tfc%3Apack%2Fpack%3A12`. До четырёх
  одновременных передач по min(8 МиБ, OCW_MAX_BLOB_SIZE). Ограничения расширений,
  места и размера Pack сохраняются. Автор определяется ключом хранилища.
- Ответ 201 при создании и 200 при повторе содержит `{id,existed,artifact}`.
  Поля `artifact` совпадают со списком `GET /tasks/:encodedRef/artifacts`.
  Квитанция подтверждает размер и SHA-256 после обратного чтения. При сбое
  подтверждения запись могла состояться. Проверьте список, имя, размер и хеш.
  Повторы с одинаковой задачей, именем и хешем объединяются в процессе адаптера.
  Одновременные записи через разные процессы не имеют общей блокировки (#1055).
- `GET /tasks/:encodedRef/artifacts/:file_id/content` проверяет принадлежность
  файла задаче и SHA-256 перед выдачей байтов как application/octet-stream.
  Параметры запроса, удаление и произвольные адреса не поддерживаются.

Обычный JSON POST с метаданными не подтверждает сохранение байтов. Суточные
сводки используют отдельную авторизацию и доставку (#1065). Вложение не служит
свидетельством запуска или основанием для закрытия задачи. Отключение переноса сохраняет вложения в Pack.

### Снятие ожидающей задачи через TaskService

`POST /tasks/:id/withdraw` для builtin/sqlite выключен по умолчанию (404).
`OCW_QUEUE_WITHDRAW_ADMIN_ID` выбирает один существующий административный ключ OCW
по его id. Запрос требует этот ключ в Authorization Bearer. Настройка не выпускает
ключ и не меняет общие права администратора. Не передавайте ключ в браузер.
Firebase, App Check и ключи site или worker не дают доступа. Панель Firebase + TFC использует
отдельный выключенный контракт #1126, описанный ниже.
`OCW_PANEL_WRITES=closed` запрещает снятие (409 OCW_DIRECT_CLOSED).
Поддержка других адаптеров требует собственной атомарной операции (#1055).

Используйте идентификатор встроенного трекера из 32 строчных hex и ровно два поля
JSON — `expectedRev` и `expectedQueuedAt` из одной карточки. Снятие возможно только
из queued при действующем допуске и пустых полях аренды. Успех (200) возвращает
карточку open с новой ревизией, без времени постановки и с `workerMayTake=false`.
Назначение сохраняется. Администратор и действие записываются в журнал в той же
транзакции. Уже начатый захват проверяет прочитанную ревизию повторно при записи.

При несовпадении состояния (409) или потере ответа перечитайте карточку и журнал.
Операция не останавливает выполняющуюся задачу. Для повторной постановки потребуется
отдельно вернуть допуск. Удаление настройки отключает маршрут при следующем запуске
и сохраняет уже записанные запреты.

### Адресные команды очереди Firebase + TFC

По умолчанию запись выключена. Решение владельца по UID, проекту и списку
действий требуется отдельно (#1126). Общий PATCH по Firebase недоступен.
Только адаптер tfc с `OCW_PACK_QUEUE_TOKEN_FILE` поддерживает
`POST /tasks/queue/commands` и `GET /tasks/queue/capabilities`. Файл владельца процесса 0600 без ссылок содержит
отдельный токен адаптера. Условия на стороне [Pack](../pack-server/README.md#команды-очереди-из-taskservice).
При `OCW_PANEL_WRITES=closed` запрос отклоняется до отправки.

Браузер передаёт только Firebase ID (Bearer) и X-Firebase-AppCheck. Для команды
нужны проверенные `player=true` и `role=admin`. UID берётся из sub. Серверные
ключи остаются на сервере. Пример тела с условными значениями из одной карточки

```json
{
  "commandId": "c1bec11d-e655-47bf-8ccf-923634ea7931",
  "action": "enqueue",
  "project": "example",
  "tasks": [{ "id": "tfc:pack/pack:42", "expectedRev": 3, "expectedGeneration": 0 }]
}
```

`GET /tasks/queue/capabilities` возвращает `apiVersion: 'task-service/v1'`,
`actions`, `projects` (список разрешённых проектов или null для общей очереди),
`globalReorder` и `batchEnqueue`. Общий режим использует `project: '*'`
во всех командах. В нём можно добавить атомарный пакет в порядке запроса;
для requeue/withdraw передавайте одну задачу.

Берите `rev`, `queueGeneration` и `_externalStatus` из TaskService. Для reorder передавайте задачи
в желаемом порядке. При потере ответа повторяйте исходную команду с тем же UUID.
Ответ 200 содержит commandId, action, actor, project, replayed и tasks с TaskRef,
rev, queueGeneration, status источника, queuedAt и workerMayTake. При replayed=true
это историческая квитанция. Перечитайте очередь перед следующей правкой.
При 409 обновите снимок без автоматического повтора. Перенос между исполнителями
требует согласования с Worker (#1055), transfer возвращает 422 без записи.

### Парный контроллер внешнего адаптера

Для выделенного профиля задаются одновременно `OCW_PACK_PAIRED_CONTROLLER_FILE` (ключ контроллера
`tfcp_`, обычный файл владельца процесса 0600) и `OCW_PACK_ADMISSION_TOKEN_FILE` (отдельный ключ запуска).
Сверка и однократное подтверждение запуска идут через `/task-paired/v1` с заголовком
`X-TFC-Paired-Authority`. Ошибка этого канала не вызывает повтор через `/dev`. Ключ оператора
в адаптер не передаётся. При выключенном парном канале ограниченный запуск запрещён.

Для `bounded-docs-review-v1` текущая попытка должна совпадать в снимке исполнителя, провайдера
и списка экземпляров. При наличии activeByExecutor номер слота определяется
исполнителем (main — 0, freellmapi — 1), а провайдер и модель сверяются по каждой попытке.
Оба исполнителя могут использовать NVIDIA. В этом случае activeByProvider.nvidia равен null.
Для прежнего формата без activeByExecutor сохраняется исходная привязка. Подробности в
[протоколе загрузки](../test/paired-bootstrap.md).

Парный режим требует также `OCW_PACK_AUTHORITY_TOKEN_FILE`, `OCW_TASK_AUTHORITY_HTTP_FILE` и
разных статических ключей `OCW_ADMISSION_KEY_ID` (worker) и `OCW_RECONCILIATION_KEY_ID` (site).
Отзыв до расходования допуска подтверждается квитанцией `unused` с идентификатором исходного
вызова. После расходования допуска нужны свидетельства остановки или завершения.
