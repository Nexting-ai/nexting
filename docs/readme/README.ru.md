<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="Звёзды на GitHub" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="Лицензия: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS и Linux" />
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
  <a href="#быстрый-старт"><ins>Быстрый старт</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai/download"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#как-всё-остаётся-под-контролем">Защитные механизмы</a> ·
    <a href="#следите-и-одобряйте-с-телефона">Панель на телефоне</a> ·
    <a href="#поддерживаемые-агенты">Поддерживаемые агенты</a> ·
    <a href="../../docs/README.md">Документация</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/agent-scheduling.png" alt="В Nexting любой агент может передать задачу другому. Управляйте работой с телефона и давайте указания через Nexting Ring." width="100%">
</p>

<details>
<summary>Как три агента делят одну задачу · 12 секунд</summary>

![Задача передана Codex · Codex пишет функцию slugify и тесты · Grok проверяет изменения · Все 7 тестов пройдены](../../.github/assets/demo/agent-handoff.ru.gif)

[Посмотреть исходную запись терминала с ускоренной перемоткой ожидания](../../.github/assets/demo/hand-over.gif)

</details>

## Быстрый старт

Nexting работает на вашем компьютере и использует учётные записи, с которыми вы уже вошли в CLI. Аккаунт Nexting не нужен.

**Требования** · macOS или Linux · Node.js `^22.13.0 || >=24.0.0` · Для этого примера войдите в Claude Code и Codex.

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

В тестовом репозитории Git откройте **новый чат** в Claude Code и отправьте запрос.

> Попроси Codex написать функцию на JavaScript, которая преобразует заголовки статей в сегменты URL, и добавить тесты. Покажи список файлов и дождись моего согласия перед правкой. Не делай коммит.

Проверьте список файлов и разрешите Codex приступить к работе.

<details>
<summary>Установка, другие клиенты и удаление</summary>

Скрипт собирает локальный сервер MCP из исходного кода, регистрирует его в установленных Claude Code и Codex и добавляет навык Nexting. Настройка других клиентов и решение проблем описаны в [руководстве](../../docs/getting-started/quickstart-scheduler.md).

Чтобы удалить созданные скриптом файлы и записи о регистрации, выполните команду из того же каталога, где запускали установку.

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

</details>

## Как всё остаётся под контролем

- **Перед передачей задачи** сравните занятость агентов, остаток квоты и результаты похожих задач.
- **Во время работы** Nexting предупреждает о конфликтах файлов. Если агент выходит за рамки плана или бюджета, работа приостанавливается до вашего подтверждения.
- **Перед сдачей** другая модель может проверить изменения без права записи. Агент, передавший задачу, сверяет результат.

[Как это работает](../../docs/concepts/how-it-works.md) · [Бенчмарки](../../docs/reference/benchmarks.md) · [Планы задач](../../spec/pledge.md) · [Локальное управление](../../spec/local-door.md)

## Следите и одобряйте с телефона

Подключите телефон или браузер, чтобы следить за работой, подтверждать запросы и продолжать диалог. Connect поддерживает сквозное шифрование без собственного VPS.

[Подключить телефон](../../docs/getting-started/connect-phone.md) · [Развернуть свой ретранслятор](../../packages/relay/)

<a name="поддерживаемые-агенты-и-платформы"></a>

## Поддерживаемые агенты

Nexting может запускать агентов через CLI или **читать историю диалога и продолжать существующие сеансы**. Начинать заново не придётся.

![Claude Code](../../.github/assets/agents/claude-code.svg)
![Codex](../../.github/assets/agents/codex.svg)
![Grok Build](../../.github/assets/agents/grok-build.svg)
![OpenCode](../../.github/assets/agents/opencode.svg)
![Kimi Code](../../.github/assets/agents/kimi-code.svg)
![Cursor](../../.github/assets/agents/cursor.svg)
![Pi](../../.github/assets/agents/pi.svg)

**Интеграции на ранней стадии**

![Antigravity](../../.github/assets/agents/antigravity.svg)
![DeepSeek Harness](../../.github/assets/agents/deepseek-harness.svg)
![OpenClaw](../../.github/assets/agents/openclaw.svg)
![Hermes](../../.github/assets/agents/hermes.svg)

[Поддержка сеансов по агентам](../../docs/reference/compatibility.md#3-agent-engine-matrix-bridge--phone-sessions) · [Сравнение инструментов](../../docs/concepts/comparison.md)

<details>
<summary>Поддержка платформ</summary>

- **Компьютер** · Работа проверена на macOS. Поддержка Linux и Windows в разработке.
- **Клиенты** · Веб-клиент и приложение для iOS можно собрать самостоятельно. Версия для Android экспериментальная.

</details>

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

- **[Nexting App](https://nexting.ai/download)** (iPhone, Android, Mac, Windows): официальные подписанные приложения с аккаунтами, управляемой синхронизацией, оркестрацией нескольких компьютеров и удалённым управлением.

  <a href="https://nexting.ai/download"><img src="../../.github/assets/download/desktop.png" alt="Скачать для Mac и Windows" width="212" /></a> <a href="https://nexting.ai/ios"><img src="../../.github/assets/download/ios.png" alt="Загрузить в App Store" width="124" /></a> <a href="https://nexting.ai/android"><img src="../../.github/assets/download/android.png" alt="Скачать APK для Android" width="124" /></a><br>Клиенты с открытым исходным кодом &nbsp; <a href="../../apps/ios/">iOS</a> · <a href="../../apps/android/">Android (экспериментальная версия)</a> · <a href="../../apps/web/">Web</a>

- **[Nexting Ring](https://nexting.ai/ring)**: в разработке — общайтесь с ведущим агентом, не доставая телефон.

## Участие и лицензия

Issues и PR приветствуются — см. [CONTRIBUTING.md](../../CONTRIBUTING.md) и [SECURITY.md](../../SECURITY.md).

[Лицензия MIT](../../LICENSE), Copyright Nexting AI, Inc. «Nexting» и его значки являются товарными знаками ([NOTICE.md](../../NOTICE.md)). Все названия сторонних агентов и моделей принадлежат их владельцам.

> В названиях некоторых пакетов сохранилось внутреннее кодовое имя `pinclaw`; Nexting — публичный бренд.
