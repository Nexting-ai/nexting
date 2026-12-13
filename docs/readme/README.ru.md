<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="Звёзды на GitHub" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="Лицензия: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS и Linux" />
  <img src="https://img.shields.io/badge/Claude%20Code-D97757?style=flat&amp;logo=claude&amp;logoColor=white" alt="Работает с Claude Code" />
  <img src="https://img.shields.io/badge/Codex-10A37F?style=flat" alt="Работает с Codex" />
  <img src="https://img.shields.io/badge/Cursor-000000?style=flat&amp;logo=cursor&amp;logoColor=white" alt="Работает с Cursor" />
  <img src="https://img.shields.io/badge/Grok-000000?style=flat&amp;logo=x&amp;logoColor=white" alt="Работает с Grok" />
  <a href="https://nexting.ai"><img src="https://img.shields.io/badge/nexting.ai-E85D26?style=flat" alt="nexting.ai" /></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="../../README.zh-CN.md">中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.pt.md">Português</a> · <strong>Русский</strong> · <a href="README.tr.md">Türkçe</a></sub>
</p>

<h2 align="center">Планирование в реальном времени для агентов, которые у вас уже работают.</h2>

<p align="center">
  Открытый исходный код. Дайте своему агенту умение планировать агентов так же, как это делаете вы: он читает живой контекст каждого и передаёт задачу тому агенту, который знает её лучше всех.<br>
  Достаточно одной фразы с телефона или кольца: меньше когнитивной нагрузки, больше внимания к главному.
</p>

<h3 align="center">
  <a href="#быстрый-старт"><ins>Быстрый старт</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#как-всё-остаётся-под-контролем">Защитные механизмы</a> ·
    <a href="#следите-и-одобряйте-с-телефона">Панель на телефоне</a> ·
    <a href="#поддерживаемые-агенты-и-платформы">Совместимость</a> ·
    <a href="../../docs/README.md">Документация</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/remote-control-agent-dark.png" alt="Nexting — планирование нескольких агентов на компьютере, управление с телефона и ввод с носимого устройства" width="100%">
</p>

<details>
<summary>Смотреть 45-секундную запись терминала Claude Code без монтажа</summary>
<p align="center">
  <img src="../../.github/assets/demo/hand-over.gif" alt="Запись терминала Claude Code без монтажа: передача работы Codex, проверка его обязательства и результат, проверенный другой моделью" width="100%">
</p>
<p align="center"><sub>Записано на реальном проекте (4 минуты ожидания ускорены в 14 раз): Codex заявляет область из 2 файлов, реализует функцию и тесты, Grok Build делает ревью в режиме только для чтения, а Claude подтверждает, что проходят все 7/7 тестов.</sub></p>
</details>

---

Если вы платите больше чем за одного агента для программирования, то наверняка каждую неделю сталкиваетесь с одними и теми же тремя проблемами:

- **Квота пропадает впустую**: к среде Claude упирается в лимит, а у Codex или Grok остаётся бо́льшая часть окна — и копировать контекст между терминалами быстро надоедает.
- **Параллельные правки конфликтуют**: когда в одном репозитории работают несколько агентов, ни один не знает, какие файлы трогают остальные.
- **Привязка к рабочему месту**: длинные задачи идут 5–10 минут, и стоит отойти — пропускаете запрос на одобрение или правка уходит не туда.

**Nexting** — открытый локальный слой планирования (MIT, **аккаунт Nexting не нужен — всё работает на вашей машине с вашими собственными входами в CLI**). Установите его в агента, с которым уже работаете, и получите:

- **Квоты команды в реальном времени и реальная статистика**: какие агенты установлены, сколько у каждого осталось 5-часовой и недельной квоты, кто сейчас занят, а также доля успеха с первой попытки и общая стоимость по типам задач для каждого агента — всё считается локально, без единого дополнительного вызова модели.
- **Делегирование с заданной областью и перекрёстное ревью**: прежде чем править файл, исполнитель заявляет цель, оценку времени и точный список файлов. Конфликты по файлам отмечаются автоматически; правки за пределами области или сверх бюджета ждут вашего одобрения; перед сдачей результата другая модель просматривает дифф в режиме только для чтения.
- **Панель на телефоне и удалённые одобрения**: подключите открытый мобильный или веб-клиент со сквозным шифрованием — VPS не нужен — и следите за ходом работы и одобряйте шаги, даже когда вы не за компьютером.

## Быстрый старт

**Требования**: macOS или Linux · Node.js `^22.13.0 || >=24.0.0` · как минимум два поддерживаемых CLI агентов для программирования, в которые вы вошли со своими аккаунтами (например, Claude Code и Codex).

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

Установщик собирает локальный MCP-сервер, регистрирует его в Claude Code и Codex и устанавливает Skill Nexting (собранный CLI также поддерживает `nexting-mcp install` / `uninstall`; для удаления, выполните `sh nexting/skills/nexting/install.sh --uninstall`).

Откройте **новый диалог** в Claude Code в тестовом Git-проекте. После второго запроса проверьте список файлов, подтвердите план и дождитесь окончания тестов перед третьим запросом.

- *«У каких агентов ещё есть квота? Кому Nexting назначил задачи?»*
- *«Поручи Codex написать функцию slugify на JavaScript и тесты с node:test. Сначала покажи список файлов и дождись моего согласия перед записью. Не делай коммит.»*
- *«Попроси другую модель проверить изменения в slugify, включая новые файлы, ничего не меняя.»*
- *«Попроси другого агента независимо предложить план поддержки Unicode в slugify. Сравни варианты, не изменяя файлы.»*

> Ручная настройка для других MCP-клиентов и решение проблем с прокси и холодным стартом: [Быстрый старт планировщика](../../docs/getting-started/quickstart-scheduler.md) ([中文](../../docs/zh/quickstart-scheduler.md)).

## Как всё остаётся под контролем

```text
you ──► your lead agent (Claude Code / Codex / ...)
             │  nexting_status     live quota, busy state, per-kind accuracy
             │  nexting_dispatch   self-contained task + repo + owner + token budget
             ▼
       local scheduler (scope checks, file-clash detection, local ledger)
             │
    ┌────────┼─────────┐
    ▼        ▼         ▼
  Codex    Cursor    Grok Build …     each runs locally under its own login
    │
    └─ state scope ► implement ► independent review ► verified result back to lead
```

> **Когда делегировать, а когда делать самому:**
> Быструю правку на 2 минуты пусть делает ваш текущий агент. Делегирование нескольким агентам раскрывается на **самодостаточных модулях, параллельных потоках работы, балансировке квот нескольких подписок и независимом ревью другой моделью** (лёгкие запросы только для чтения автоматически идут по быстрому одношаговому пути).
> Формат обязательства и локальный управляющий сокет — открытые спецификации ([spec/pledge.md](../../spec/pledge.md) · [spec/local-door.md](../../spec/local-door.md)). Подробности — в разделах [Как это работает](../../docs/concepts/how-it-works.md) и [Бенчмарки](../../docs/reference/benchmarks.md).

## Следите и одобряйте с телефона

Подключите открытый мобильный или браузерный клиент, чтобы видеть **тот же самый локальный журнал** (`~/.nexting-harness/scheduler`), в который пишут MCP-задачи из терминала, — проверяйте ход работы, отвечайте на запросы одобрения и продолжайте сессии откуда угодно:

- **Без VPS (bootstrap через Connect)**: relay работает на вашем компьютере, а лёгкий Cloudflare Worker (`packages/connect/`) даёт стабильный HTTPS-адрес туннеля. Промпты, диффы и обязательства остаются под сквозным шифрованием и никогда не расшифровываются на уровне bootstrap; после перезапусков соединение восстанавливается без повторного сканирования.
- **Свой VPS / Tailscale**: запустите `packages/relay/` на своём Docker-хосте или откройте доступ приватно через `tailscale serve` — без каких-либо третьих сторон.

Шаги настройки и инструкции по сборке для iOS/Android: [Подключение телефона](../../docs/getting-started/connect-phone.md) ([中文](../../docs/zh/connect-phone.md)).

## Поддерживаемые агенты и платформы

| Область | Статус | Подробности |
| --- | --- | --- |
| **Агенты для программирования** | **Поддерживаются** | Claude Code, Codex, Cursor, Grok Build, OpenCode, Kimi Code, Pi |
| **Другие ACP- / CLI-агенты** | **Обнаружение / в работе** | Antigravity, Hermes, OpenClaw, DeepSeek Harness, а также любой ACP-совместимый агент |
| **Десктоп и планировщик** | **Проверено на macOS** | Поддержка Linux и Windows в работе |
| **Клиенты-компаньоны** | **Web и iOS собираются** | Браузерный клиент и самостоятельно собранный iOS-клиент; Android-клиент экспериментальный |

Подробные результаты проверки по каждому движку и открытые пункты квалификации — в [матрице совместимости](../../docs/reference/compatibility.md). Чем Nexting отличается от `agent-cast`, Orca, T3 Code и Autoloop, описано в разделе [Чем мы отличаемся](../../docs/concepts/comparison.md).

## Что есть в этом репозитории

| Область | Пути | Назначение |
| --- | --- | --- |
| **Вход для агента (Skill + MCP)** | [skills/nexting/](../../skills/nexting/) · [packages/mcp/](../../packages/mcp/README.md) | Skill и локальный MCP-сервер для Claude Code / Codex (поддерживает `install` / `uninstall`) |
| **Ядро планировщика** | [packages/harness/](../../packages/harness/README.md) | Учёт квот, проверка области и обязательств, обнаружение конфликтов по файлам, независимое ревью и журнал токенов |
| **Локальный bridge и адаптеры** | [packages/bridge/](../../packages/bridge/README.md) | Нативные адаптеры для CLI- и ACP-агентов и локальный демон-супервизор |
| **Туннель и relay для телефона** | [packages/connect/](../../packages/connect/README.md) · [packages/relay/](../../packages/relay/) · [packages/push/](../../packages/push/) | Bootstrap туннеля без VPS, E2EE-relay и самостоятельно размещаемый APNs-шлюз ([Подключение телефона](../../docs/getting-started/connect-phone.md)) |
| **Открытые клиенты-компаньоны** | [apps/web/](../../apps/web/) · [apps/ios/](../../apps/ios/) · [apps/android/](../../apps/android/) | Панель в браузере и самостоятельно собираемые мобильные клиенты |

<details>
<summary>Открытые спецификации, бенчмарки, граница между открытой и коммерческой частью, модули оборудования и экосистемы</summary>

- **Спецификации и бенчмарки**: [spec/](../../spec/) (спецификации обязательств и локального управления) · [bench/](../../bench/) (воспроизводимые бенчмарки маршрутизации и защитных механизмов)
- **Сравнения и границы**: [Чем мы отличаемся](../../docs/concepts/comparison.md) · [Граница между открытой и коммерческой частью](../../docs/concepts/open-vs-closed.md) ([中文](../../docs/zh/open-vs-closed.md))
- **Оборудование и экосистема**: [devices/](../../devices/) (открытый SDK для аппаратных устройств) · [hardware-opensource/](../../hardware-opensource/) (самодельный голосовой PIN) · [plugin/](../../plugin/) (плагин канала OpenClaw)

</details>

## Официальные приложения и устройства

Всё, что нужно отдельному разработчику, чтобы планировать работу агентов на своём компьютере и следить за ней, доступно здесь под лицензией MIT. Если вам нужны подписанные официальные приложения, облачная оркестрация нескольких компьютеров, удалённое управление рабочим столом, управляемая оплата моделей или голосовой ввод с носимого устройства:

- **[Nexting App](https://nexting.ai)** (iPhone, Android, Mac, Windows): официальные подписанные приложения с аккаунтами, управляемой синхронизацией, оркестрацией нескольких компьютеров и удалённым управлением.
- **[Nexting Ring](https://nexting.ai/ring)**: в разработке — общайтесь с ведущим агентом, не доставая телефон.

## Участие и лицензия

Issues и PR приветствуются — см. [CONTRIBUTING.md](../../CONTRIBUTING.md) и [SECURITY.md](../../SECURITY.md).

[Лицензия MIT](../../LICENSE), Copyright Nexting AI, Inc. «Nexting» и его значки являются товарными знаками ([NOTICE.md](../../NOTICE.md)). Все названия сторонних агентов и моделей принадлежат их владельцам.

> В названиях некоторых пакетов сохранилось внутреннее кодовое имя `pinclaw`; Nexting — публичный бренд.
