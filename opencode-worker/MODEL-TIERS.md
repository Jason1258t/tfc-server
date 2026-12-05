# Тиры моделей worker

Это статическая политика сложности, а не сопоставимый рейтинг всех моделей на одном стенде.
Задача задаёт исходный тир через `modelTier` в конфигурации worker; автоматическая классификация задач
и переоценка рейтинга относятся к #537.

| Тир | Работа                                                       | Основная                                 | Резерв                                          |
| --- | ------------------------------------------------------------ | ---------------------------------------- | ----------------------------------------------- |
| S   | Архитектура, сложные изменения, длинные цепочки инструментов | `nvidia/nemotron-3.5-super-vl-120b-a12b` | `moonshotai/kimi-k3.1-pro`                      |
| A   | Обычная разработка и исправления с проверкой                 | `minimaxai/minimax-m3.1-flash`           | `thinkingmachines/inkling-2-small`              |
| B   | Небольшие локальные правки, скрипты, извлечение данных       | `nvidia/nemotron-3.5-lightning-30b-a3b`  | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` |
| C   | Простые вспомогательные операции с инструментами             | `nvidia/nemotron-3.5-bolt-e4b`           | Нет                                             |

S начинает с Super VL по выбору владельца. Kimi — резерв сложности, без утверждения о превосходстве Super.
A объединяет модели с опубликованными результатами реальной разработки. B — консервативная граница
для меньших универсальных моделей; C — для conversational/device agents. Принято: при понижении исходная
задача остаётся той же; качество выбранного тира не гарантируется. Переход всегда явно сообщается владельцу.

Источники и пределы сравнения:

- [NVIDIA Super/Lightning](https://research.nvidia.com/labs/nemotron/Nemotron-3.5-Super-and-Lightning/):
  Super — SWE-bench Pro 51,78%; разные настройки одиночного и параллельного запуска дают разные результаты.
  [Карточка Super VL](https://build.nvidia.com/nvidia/nemotron-3.5-super-vl-120b-a12b/modelcard)
  описывает coding и tool use. Эти результаты не сравниваются напрямую с DeepSWE v1.1.
- [Kimi](https://www.kimi.ai/blog/kimi-k3-1-pro): Terminal-Bench 4.0 — 65,7%; внутренний
  Kimi Code Bench 3.0 Long-horizon — 61,2%. Другие версии Terminal-Bench не эквивалентны.
- [MiniMax](https://www.minimax.io/blog/minimax-m31f): DeepSWE v1.1 — 73,7%.
- [Inkling](https://thinkingmachines.ai/news/inkling-2-small/): DeepSWE v1.1 — 72,1%,
  mini-swe-agent v2.4.6. Это coding-модель, а не «нет бенчмарков».
- [Lightning](https://build.nvidia.com/nvidia/nemotron-3.5-lightning-30b-a3b/modelcard):
  reasoning/tool-use модель; место B — консервативная политика, не доказанное отставание на общем coding-стенде.
- [Nano Omni](https://research.nvidia.com/labs/nemotron/files/NVIDIA-Nemotron-3-Omni-report.pdf):
  мультимодальная reasoning-модель с текстовыми оценками; аналогично B не означает равенства Lightning.
- [Bolt E4B](https://research.nvidia.com/labs/nemotron/Nemotron-3.5-Bolt-E4B-4GB/):
  предназначена для conversational/device agents; RelyToolBench 63,2% не является coding-бенчмарком.

В таблице семь моделей, поэтому C не имеет искусственного резерва. Порядок проверки тиров:

- S → A → B → C → ожидание;
- A → B → C → ожидание;
- B → C → A → ожидание;
- C → B → ожидание.

В каждом тире сначала основная модель, затем резерв; отсутствующие в каталоге пропускаются,
не отвечающие на контрольный запрос считаются недоступными для этой проверки. Повышение разрешено
только на один тир выше **исходного** B/C после исчерпания нижних вариантов. Неизвестные модели
не подмешиваются. Ожидание заканчивается при следующей успешной проверке; ручная пауза сохраняется.
