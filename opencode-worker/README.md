# Автономный OpenCode Worker

Независимый сервис для Ubuntu с systemd/cgroups v2 и Node 24+. Не использует код, очередь, runtime или каталоги
Minecraft Stand. Управление и исполнение находятся в разных systemd units: перезапуск API не прерывает агента.
Постоянные данные — SQLite, логи и артефакты на диске. npm-зависимостей у самого worker нет.

## Установка

Скопировать эту папку в отдельный каталог сервера и выполнить `sudo bash install.sh`. Установка создаёт пользователя
`ocworker`, код `/opt/opencode-worker`, runtime `/opt/ocw-tools`, собственный clone
`/var/lib/ocworker/projects/tfc-plans`, состояние `/var/lib/ocworker/control`, home `/var/lib/ocworker/agent`.
Включает linger и user service `ocw`. Для выделенного пользователя делегирует cpu/io/memory/pids; конфиги стенда,
Ollama, Docker, AutoLab и разделы дисков не меняет. Требуется доступ к npm и GitHub.

Секреты и файлы настройки с правами 0600:

- `agent/.config/ocw/config.json`: адрес, случайный token, projects (allowlist), модель, лимиты;
- `agent/.config/tfc/worker.env`: `TFC_PACK_URL`, `TFC_PACK_TOKEN`, `GOOGLE_APPLICATION_CREDENTIALS`,
  `TFC_FIRESTORE_KEY`, `TFC_HOSTING_KEY` и при необходимости PATH. Формат `KEY=value`, без shell expansion;
- `agent/.config/tfc/mcp-firestore.json`: ключ для работы MCP с Firestore;
- `agent/.config/tfc/site-deploy.json`: отдельный service account с Firebase Hosting Admin для деплоя сайта;
- `agent/.local/share/opencode/opencode.db`: учётные данные OpenCode 2, ключ NVIDIA вводится владельцем через CLI;
- `agent/.ssh/`: отдельный Git deploy key с записью в целевой репозиторий;
- `projects/tfc-plans/.env.local`: настройки сборки сайта.

Ключ NVIDIA вводится без аргумента с секретом и без записи в историю shell:

```bash
sudo -H -u ocworker sh -c 'cd "$HOME" && exec /opt/ocw-tools/bin/opencode auth login nvidia --standalone --method key'
```

После подключения worker обнаружит учётные данные автоматически (до 30 секунд). Модель определяется по
актуальному каталогу NVIDIA (`GET /v1/models`): worker выбирает доступную модель, проверяет её контрольным
запросом и записывает выбор в `config.json` и в список моделей глобального OpenCode config. Настроенную модель,
которая в каталоге ещё есть, worker не трогает. Пример параметров — `config.example.json`.
В `worker.env` `TFC_HOSTING_KEY` указывает на `site-deploy.json`, а `TFC_FIRESTORE_KEY` — на
`mcp-firestore.json`. Hosting и аренда выпуска в Firestore используют каждый свой ключ;
`GOOGLE_APPLICATION_CREDENTIALS` остаётся общим запасным ключом для скриптов.

Для управления user manager от администратора:

```bash
worker_uid=$(id -u ocworker)
sudo -u ocworker env XDG_RUNTIME_DIR=/run/user/$worker_uid \
  DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$worker_uid/bus systemctl --user status ocw
```

HTTP слушает только `127.0.0.1:8790`; можно настроить IPv4 Tailscale. Не публиковать API в интернет.
Авторизация Bearer, браузерные Origin запросы отклоняются. Открытый CORS отсутствует. CLI по SSH использует
`/home/master/.config/ocw/client.json`; удалённый клиент — свой файл с url/token (0600) или `OCW_URL`/`OCW_TOKEN`.
Для доступа с компьютера по умолчанию нужен SSH tunnel `ssh -L 8790:127.0.0.1:8790 master@test1a`.

## Команды

```bash
ocw add --project tfc-plans --text 'Dev-задача #430 «Название» — dev_get id=430 — http://localhost:5173/dev?task=430'
ocw add --project tfc-plans --file prompt.txt
ocw list
ocw current
ocw show ID
ocw logs ID --attempt 1
ocw cancel ID
ocw retry ID
ocw retry ID --resume
ocw history
ocw status
ocw resources
ocw model
ocw model --check
ocw pause
ocw resume
```

`--file -` читает stdin, `--json` выдаёт JSON, `--config` задаёт клиентский файл, `--url` меняет адрес.
`list/current/history` возвращают ID очереди, а не номер dev-задачи. Дубли активного номера в одном проекте запрещены.
Номер извлекается из `dev_get id=…`/`Dev-задача #…`; конфликт номеров отклоняется. Ссылка localhost не открывается.
`pause` останавливает запуск новых задач; текущая продолжает работу. `cancel` останавливает текущую.
`model` показывает выбранную модель и состояние каталога NVIDIA, `model --check` обновляет их сейчас.

HTTP: `POST /tasks {project,text}`, `GET /tasks?status=pending,blocked,running`, `GET /tasks/:id`,
`GET /tasks/:id/logs?attempt=1`, `POST /tasks/:id/cancel`, `POST /tasks/:id/retry`, `GET /status`, `GET /resources`,
`GET /model`, `POST /model/check`, `POST /pause`, `POST /resume`. Логи API возвращают последние 256 КиБ; полные
находятся в каталоге попытки.

## Исполнение и отмена

В изоляции Git использует только собственный `~/.ssh/config` через `GIT_SSH_COMMAND`: системные SSH config
не читаются, проверка ключа сервера остаётся включённой.

Задача атомарно занимается через dev tracker без takeover, затем получает собственные ветку/worktree и новую
OpenCode JSON-сессию. Используются стандартные навыки проекта, включая проверки, ship, push и deploy.
Если для нужного деплоя нет среды или доступа, агент обязан создать отдельную dev-задачу: что развернуть,
репозиторий/ветка/SHA или артефакт, назначение, команды, недостающие средства и способ проверки; связать с исходной
задачей и указать в отчёте. Отложенный деплой не объявляется выполненным.

Очередь различает pending/running/completed/failed/cancelled/blocked. `completed` означает нормальное завершение
сессии; фактическое состояние разработки, выпуска и отложенные действия находятся в отчёте и dev tracker.
Неудачная попытка сохраняет worktree. Обычный повтор создаёт новую попытку с отдельными логами и новым worktree.
`retry ID --resume` (HTTP `POST /tasks/:id/retry {"resume":true}`) продолжает последнюю сохранённую сессию
в прежнем worktree и ветке, включая незакоммиченные файлы. Номер сессии извлекается из журнала;
регистрация worktree, ветка и исходный коммит проверяются перед постановкой и запуском. Если worktree удалён
или ветка изменена, продолжение отклоняется. Новая попытка хранит отдельный журнал и связь с предыдущей;
агент получает указание сверить уже выполненные действия и закончить оставшееся. Fetch/reset и пересоздание
worktree при продолжении не выполняются.
Отмена идемпотентна: останавливает всю cgroup, сохраняет полный каталог (включая ignored/untracked) в tar.gz
и коммиты в Git bundle, затем удаляет зарегистрированный worktree. Ветка/архивный ref остаются доступны.
При ошибке сохранения worktree не удаляется. Архивы могут содержать секреты и зависимости: доступ только владельцу.
Отмена завершённой задачи не откатывает уже выполненные merge/push/deploy. Прерванную отмену нужно повторить.

SQLite lock запрещает второй daemon с той же БД даже на другом порту. После перезапуска API сверяет живые units
и результаты; попытка без результата становится failed, автоматически повторять неизвестные побочные эффекты нельзя.
Автоматические повторы ограничены `maxAttempts`, экспоненциальной задержкой с jitter и верхним пределом;
после вызовов инструментов агента требуется ручной retry, чтобы не повторить внешние действия. Ввод ключа не нужен для постановки задач: до настройки
провайдера задачи blocked.

## Ресурсы и обслуживание

По умолчанию: MemoryHigh=3G, MemoryMax=4G, swap максимум 256M, CPUQuota=400% обычно / 100% при нагрузке,
низкие CPU/I/O приоритеты, чтение HDD 20M/s, запись 10M/s. Вся группа потомков наследует ограничения.
Новые задачи ждут при Minecraft Java-процессах, MemAvailable < 6 GiB, memory PSI >= 10% или свободном swap < 512 MiB.
Возврат: MemAvailable >= 7 GiB и 15 секунд стабильного состояния. При MemAvailable < 1.5 GiB execution unit
замораживается; через 60 секунд устойчивой нехватки останавливается с сохранением worktree. API остаётся доступным.
Freeze не освобождает память; чужие службы без собственных лимитов могут исчерпать RAM независимо от worker.

Датчик читает /proc, узнаёт Minecraft по настраиваемому `minecraftPattern`, исключает Java внутри ocw cgroups.
Ошибки чтения памяти блокируют новые запуски. Таймаут без вывода — 1 час, активного исполнения — 12 часов;
критическая заморозка не входит в активное время. Лог попытки ограничен 32 МиБ. Старые worktree и артефакты
автоматически не удаляются, очищать после разбора вручную. Не удалять control/queue.db при работающих units.

OpenClaw не является зависимостью. Его удаление — отдельный шаг владельца/установщика после проверки worker;
установщик не удаляет чужие службы и пользовательские данные автоматически.

## Прокси OpenCode

В `worker.env` можно задать `HTTP_PROXY`, `HTTPS_PROXY` и `NO_PROXY`. Они передаются дочерним процессам OpenCode
(включая его private server), а не службе очереди, systemd user manager или системному окружению.
Для HTTPS допустим HTTP CONNECT proxy с учётными данными в URL; файл хранится с правами 0600.
`NO_PROXY` включает loopback и адреса TFC/Firebase/GitHub, которые должны ходить напрямую. Дочерние инструменты
агента наследуют эти переменные. Адрес прокси и его учётные данные редактируются в журнале попытки.

Собственные запросы worker к каталогу NVIDIA и контрольному запросу идут тем же прокси из `worker.env`: переменные
Node читаются при старте процесса, поэтому очередь поднимается без них, а прокси применяется к запросам worker
напрямую. Адреса из `NO_PROXY` обходятся.

## Модель NVIDIA

Модель worker берётся из актуального каталога провайдера `GET https://integrate.api.nvidia.com/v1/models`:
worker выбирает доступную модель для агента, подтверждает её контрольным запросом и записывает выбор в
`config.json` (`model`) и в список моделей глобального OpenCode config. Проверка каталога повторяется раз в
`modelCheckMs` (по умолчанию 15 минут) и по команде `ocw model --check`.

- `model: ""` — модель выбирается автоматически; в каталоге берётся первая доступная из списка предпочтений,
  затем coding-модель, затем любая диалоговая. Модели без диалога (эмбеддинги, стражи, перевод) не подходят.
- `model: "nvidia/…"` — модель закреплена владельцем; пока она есть в каталоге, worker её не меняет.
- `modelSource: "manual"` — закреплённую модель worker не заменяет молча: если её нет в каталоге, работа
  останавливается с ошибкой и перечнем доступных моделей. `auto` (по умолчанию) заменяет отсутствующую модель
  на доступную и пишет причину в `ocw status`.
- Каталог недоступен (сеть, прокси, ответ провайдера) — настройка не меняется; ошибка видна в `ocw status`.
  Если модель не настроена вовсе, работа не запускается до явного `model` в `config.json`.
- Ключ берётся из `NVIDIA_API_KEY` в `worker.env` или из учётных данных OpenCode; в журнал он не попадает.
- Прокси для каталога и контрольного запроса — `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` из `worker.env`.

Проверка этих сценариев без сети: `node server/opencode-worker/smoke.mjs`.

## Задачи по стенду на этом же сервере

Параметры `hostContext`, `workflowRepo` и `standRepo` передаются каждому агенту вместе с фактическим hostname.
На test1a worker знает о существующем Minecraft Stand под пользователем master, его read-only SDK и отдельной очереди.
Клон исходников ядра — `/var/lib/ocworker/agent/projects/minecraft-stand`, отдельный allowlist-проект `minecraft-stand`.
Задачи SDK выполняются в его собственном worktree по его AGENTS.md. Общие TFC навыки и dev tracker доступны из
TFC clone; его MCP Git-команды не применяются к внешнему репозиторию.

Живой sender-доступ выделенного пользователя к private socket/CAS master отслеживается в dev-задаче #468.
До этого агент может менять исходники и выполнять изолированные проверки; приёмка на настоящем стенде явно
остаётся заблокированной. Он не меняет чужую очередь, установленный выпуск или права доступа для обхода ограничения.
