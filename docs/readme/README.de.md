<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="GitHub-Sterne" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="Lizenz: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS und Linux" />
  <a href="https://nexting.ai"><img src="https://img.shields.io/badge/nexting.ai-E85D26?style=flat" alt="nexting.ai" /></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="../../README.zh-CN.md">中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a> · <strong>Deutsch</strong> · <a href="README.pt.md">Português</a> · <a href="README.ru.md">Русский</a> · <a href="README.tr.md">Türkçe</a></sub>
</p>

<h2 align="center">Live-Scheduling für die Agents, die du schon nutzt.</h2>

<p align="center">
  Open Source. Gib deinem Agent die Fähigkeit, Agents so zu steuern wie du – er liest den Live-Kontext jedes einzelnen und übergibt jede Aufgabe dem Agent, der sie am besten kennt.<br>
  Ein Satz von Smartphone oder Ring genügt: weniger kognitive Last, mehr Aufmerksamkeit für das Wesentliche.
</p>

<h3 align="center">
  <a href="#schnellstart"><ins>Schnellstart</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai/download"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#wie-alles-unter-kontrolle-bleibt">Leitplanken</a> ·
    <a href="#vom-smartphone-aus-verfolgen-und-freigeben">Smartphone-Board</a> ·
    <a href="#unterstützte-agents">Unterstützte Agents</a> ·
    <a href="../../docs/README.md">Dokumentation</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/agent-scheduling.png" alt="Mit Nexting kann jeder Agent Aufgaben an andere vergeben. Per Smartphone steuerst du die Arbeit aus der Ferne, per Nexting Ring gibst du Anweisungen." width="100%">
</p>

<details>
<summary>Drei Agents teilen sich eine Aufgabe · 12 Sekunden</summary>

![Die Aufgabe geht an Codex · Codex schreibt slugify und die Tests · Grok prüft die Änderungen · Alle 7 Tests bestanden](../../.github/assets/demo/agent-handoff.de.gif)

[Originalaufnahme im Terminal ansehen (Wartezeit beschleunigt)](../../.github/assets/demo/hand-over.gif)

</details>

## Schnellstart

Nexting läuft lokal mit deinen bestehenden CLI-Anmeldungen. Du brauchst kein Nexting-Konto.

**Voraussetzungen** · macOS oder Linux · Node.js `^22.13.0 || >=24.0.0` · Melde dich für dieses Beispiel bei Claude Code und Codex an.

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

Starte in einem Git-Testrepository einen **neuen Chat** mit Claude Code und probiere diese Anfrage aus.

> Lass Codex eine JavaScript-Funktion schreiben, die Artikeltitel in URL-Slugs umwandelt, und Tests dafür erstellen. Zeig mir zuerst die Dateiliste und warte vor dem Bearbeiten auf meine Freigabe. Erstelle keinen Commit.

Prüfe die Dateiliste und gib die Arbeit für Codex frei.

<details>
<summary>Installation, weitere Clients und Deinstallation</summary>

Das Installationsskript baut den lokalen MCP-Server aus dem Quellcode, registriert ihn bei den installierten Clients Claude Code und Codex und installiert den Nexting-Skill. Hilfe zu weiteren Clients und zur Fehlersuche findest du in der [Anleitung](../../docs/getting-started/quickstart-scheduler.md).

Führe im selben Verzeichnis wie bei der Installation folgenden Befehl aus, um die verwalteten Dateien und Registrierungen zu entfernen.

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

</details>

## Wie alles unter Kontrolle bleibt

- **Vor der Vergabe** kannst du Verfügbarkeit, Restkontingent und Ergebnisse bei ähnlichen Aufgaben vergleichen.
- **Während der Arbeit** meldet Nexting Dateikonflikte. Werden Umfang oder Budget überschritten, wartet die Aufgabe auf deine Freigabe.
- **Vor der Übergabe** kann ein anderes Modell die Änderungen im Lesemodus prüfen. Der ursprüngliche Agent kontrolliert das Ergebnis.

[Funktionsweise](../../docs/concepts/how-it-works.md) · [Benchmarks](../../docs/reference/benchmarks.md) · [Aufgabenpläne](../../spec/pledge.md) · [Lokale Steuerung](../../spec/local-door.md)

## Vom Smartphone aus verfolgen und freigeben

Kopple dein Smartphone oder deinen Browser, um den Fortschritt zu verfolgen, Anfragen freizugeben und den Chat fortzusetzen. Connect bietet Ende-zu-Ende-Verschlüsselung ohne eigenen VPS.

[Smartphone verbinden](../../docs/getting-started/connect-phone.md) · [Eigenes Relay betreiben](../../packages/relay/)

<a name="unterstützte-agents-und-plattformen"></a>

## Unterstützte Agents

Nexting kann Agents per CLI starten oder **bestehende Sitzungen lesen und fortsetzen**. So musst du nicht von vorn anfangen.

![Claude Code](../../.github/assets/agents/claude-code.svg)
![Codex](../../.github/assets/agents/codex.svg)
![Grok Build](../../.github/assets/agents/grok-build.svg)
![OpenCode](../../.github/assets/agents/opencode.svg)
![Kimi Code](../../.github/assets/agents/kimi-code.svg)
![Cursor](../../.github/assets/agents/cursor.svg)
![Pi](../../.github/assets/agents/pi.svg)

**Integrationen in der Erprobung**

![Antigravity](../../.github/assets/agents/antigravity.svg)
![DeepSeek Harness](../../.github/assets/agents/deepseek-harness.svg)
![OpenClaw](../../.github/assets/agents/openclaw.svg)
![Hermes](../../.github/assets/agents/hermes.svg)

[Sitzungsfunktionen je Agent](../../docs/reference/compatibility.md#3-agent-engine-matrix-bridge--phone-sessions) · [Tools vergleichen](../../docs/concepts/comparison.md)

<details>
<summary>Unterstützte Plattformen</summary>

- **Desktop** · Unter macOS geprüft. Die Unterstützung für Linux und Windows ist in Arbeit.
- **Clients** · Web- und iOS-Clients kannst du selbst bauen. Die Android-Version ist experimentell.

</details>

## Was in diesem Repository steckt

| Bereich | Pfade | Funktion |
| --- | --- | --- |
| **Agent-Einstieg (Skill + MCP)** | [skills/nexting/](../../skills/nexting/) · [packages/mcp/](../../packages/mcp/README.md) | Skill und lokaler MCP-Server für Claude Code / Codex (unterstützt `install` / `uninstall`) |
| **Scheduler-Kern** | [packages/harness/](../../packages/harness/README.md) | Kontingent-Tracking, Umfangs-/Zusageprüfung, Erkennung von Dateikonflikten, unabhängiges Review und Token-Ledger |
| **Lokale Bridge & Adapter** | [packages/bridge/](../../packages/bridge/README.md) | Native CLI- und ACP-Agent-Adapter sowie lokaler Supervisor-Daemon |
| **Smartphone-Tunnel & Relay** | [packages/connect/](../../packages/connect/README.md) · [packages/relay/](../../packages/relay/) · [packages/push/](../../packages/push/) | Tunnel-Bootstrap ohne VPS, E2EE-Relay und selbst gehostetes APNs-Gateway ([Smartphone verbinden](../../docs/getting-started/connect-phone.md)) |
| **Offene Begleit-Clients** | [apps/web/](../../apps/web/) · [apps/ios/](../../apps/ios/) · [apps/android/](../../apps/android/) | Browser-Board und selbst gebaute Mobil-Clients |

<details>
<summary>Offene Spezifikationen, Benchmarks, Grenzen zwischen Open Source und kommerziell sowie Hardware- und Ökosystem-Module</summary>

- **Spezifikationen & Benchmarks**: [spec/](../../spec/) (Spezifikationen für Zusagen und lokale Steuerung) · [bench/](../../bench/) (reproduzierbare Routing- und Leitplanken-Benchmarks)
- **Vergleiche & Grenzen**: [Was Nexting anders macht](../../docs/concepts/comparison.md) · [Grenzen zwischen Open Source und kommerziell](../../docs/concepts/open-vs-closed.md) ([中文](../../docs/zh/open-vs-closed.md))
- **Hardware & Ökosystem**: [devices/](../../devices/) (offenes Hardware-Geräte-SDK) · [hardware-opensource/](../../hardware-opensource/) (DIY-Sprach-PIN) · [plugin/](../../plugin/) (OpenClaw-Channel-Plugin)

</details>

## Offizielle Apps und Hardware

Alles, was ein einzelner Entwickler braucht, um Agents auf dem eigenen Computer zu planen und zu überwachen, steht hier unter MIT-Lizenz. Wenn du signierte offizielle Apps, Cloud-Orchestrierung über mehrere Computer, Remote-Desktop-Steuerung, verwaltete Modellabrechnung oder Spracheingabe per Wearable bevorzugst:

- **[Nexting App](https://nexting.ai/download)** (iPhone, Android, Mac, Windows): offizielle signierte Apps mit Konten, verwalteter Synchronisierung, Orchestrierung über mehrere Computer und Fernsteuerung.

  <a href="https://nexting.ai/download"><img src="../../.github/assets/download/desktop.png" alt="Für Mac und Windows herunterladen" width="212" /></a> <a href="https://nexting.ai/ios"><img src="../../.github/assets/download/ios.png" alt="Im App Store laden" width="124" /></a> <a href="https://nexting.ai/android"><img src="../../.github/assets/download/android.png" alt="Android-APK herunterladen" width="124" /></a><br>Open-Source-Clients &nbsp; <a href="../../apps/ios/">iOS</a> · <a href="../../apps/android/">Android (experimentell)</a> · <a href="../../apps/web/">Web</a>

- **[Nexting Ring](https://nexting.ai/ring)**: in Entwicklung – sprich mit deinem Lead-Agent, ohne das Smartphone herauszuholen.

## Mitwirken und Lizenz

Issues und PRs sind willkommen – siehe [CONTRIBUTING.md](../../CONTRIBUTING.md) und [SECURITY.md](../../SECURITY.md).

[MIT-Lizenz](../../LICENSE), Copyright Nexting AI, Inc. „Nexting“ und die zugehörigen Icons sind Marken ([NOTICE.md](../../NOTICE.md)). Alle Namen von Agents und Modellen Dritter gehören ihren jeweiligen Inhabern.

> Einige Paketnamen tragen noch den internen Codenamen `pinclaw`; Nexting ist die öffentliche Marke.
