<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="GitHub-Sterne" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="Lizenz: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS und Linux" />
  <img src="https://img.shields.io/badge/Claude%20Code-D97757?style=flat&amp;logo=claude&amp;logoColor=white" alt="Funktioniert mit Claude Code" />
  <img src="https://img.shields.io/badge/Codex-10A37F?style=flat" alt="Funktioniert mit Codex" />
  <img src="https://img.shields.io/badge/Cursor-000000?style=flat&amp;logo=cursor&amp;logoColor=white" alt="Funktioniert mit Cursor" />
  <img src="https://img.shields.io/badge/Grok-000000?style=flat&amp;logo=x&amp;logoColor=white" alt="Funktioniert mit Grok" />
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
  <a href="#schnellstart"><ins>Schnellstart</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#wie-alles-unter-kontrolle-bleibt">Leitplanken</a> ·
    <a href="#vom-smartphone-aus-verfolgen-und-freigeben">Smartphone-Board</a> ·
    <a href="#unterstützte-agents-und-plattformen">Kompatibilität</a> ·
    <a href="../../docs/README.md">Dokumentation</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/remote-control-agent-dark.png" alt="Nexting – Multi-Agent-Scheduling auf dem Computer, Steuerung per Smartphone und Wearable-Eingabe" width="100%">
</p>

<details>
<summary>Die ungeschnittene 45-Sekunden-Terminalaufnahme in Claude Code ansehen</summary>
<p align="center">
  <img src="../../.github/assets/demo/hand-over.gif" alt="Ungeschnittene Terminalaufnahme in Claude Code: Arbeit an Codex übergeben, dessen Zusage prüfen und ein modellübergreifend reviewtes Ergebnis zurückbekommen" width="100%">
</p>
<p align="center"><sub>Aufgenommen an einem echten Projekt (4 Minuten Wartezeit, 14× beschleunigt): Codex legt einen Umfang von 2 Dateien fest, implementiert Feature und Tests, Grok Build reviewt schreibgeschützt, und Claude bestätigt, dass alle 7/7 Tests bestehen.</sub></p>
</details>

---

Wer für mehr als einen Coding-Agent bezahlt, kennt vermutlich jede Woche dieselben drei Reibungspunkte:

- **Ungenutztes Kontingent**: Claude ist am Mittwoch am Limit, während Codex oder Grok noch den Großteil ihres Fensters übrig haben – und Kontext zwischen Terminals hin- und herzukopieren nervt schnell.
- **Parallele Änderungen kollidieren**: Laufen mehrere Agents im selben Repo, weiß keiner, welche Dateien die anderen gerade anfassen.
- **An den Schreibtisch gefesselt**: Lange Aufgaben dauern 5–10 Minuten, und wer kurz weggeht, verpasst eine Freigabe oder lässt eine Änderung aus dem Ruder laufen.

**Nexting** ist eine Open-Source-Scheduling-Schicht für den lokalen Rechner (MIT, **kein Nexting-Konto nötig – läuft auf deinem eigenen Rechner mit deinen eigenen CLI-Logins**). Installiere sie in den Agent, mit dem du ohnehin arbeitest, und du bekommst:

- **Live-Kontingent des Teams und echte Erfolgsbilanz**: Sieh, welche Agents installiert sind, wie viel 5-Stunden- und Wochenkontingent jeder noch hat, wer gerade beschäftigt ist, sowie die Erstversuchs-Erfolgsquote und Gesamtkosten jedes Agents pro Aufgabentyp – lokal berechnet, ohne einen einzigen zusätzlichen Modellaufruf.
- **Delegation mit festem Umfang und modellübergreifendes Review**: Bevor ein Worker eine Datei ändert, nennt er Ziel, Zeitschätzung und die genaue Dateiliste. Dateikonflikte werden automatisch markiert; Änderungen außerhalb des Umfangs oder über Budget warten auf deine Freigabe; ein anderes Modell reviewt den Diff schreibgeschützt, bevor das Ergebnis zurückkommt.
- **Smartphone-Board und Freigaben aus der Ferne**: Koppele den Open-Source-Mobil- oder Web-Client per Ende-zu-Ende-Verschlüsselung – kein VPS nötig –, um den Fortschritt live zu verfolgen und Freigaben zu erteilen, auch wenn du nicht am Schreibtisch bist.

## Schnellstart

**Voraussetzungen**: macOS oder Linux · Node.js `^22.13.0 || >=24.0.0` · mindestens zwei unterstützte Coding-Agent-CLIs, angemeldet mit deinen eigenen Konten (z. B. Claude Code und Codex).

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

Der Installer baut den lokalen MCP-Server, registriert ihn bei Claude Code und Codex und installiert den Nexting-Skill (die gebaute CLI unterstützt außerdem `nexting-mcp install` / `uninstall`; zur Deinstallation führe `sh nexting/skills/nexting/install.sh --uninstall` aus).

Öffne in einem Git-Testprojekt eine **neue Unterhaltung** in Claude Code. Prüfe nach der zweiten Frage die Dateiliste, bestätige den Plan und warte vor der dritten Frage auf die Tests.

- *„Welche Agents haben noch Kontingent? Wem hat Nexting Aufgaben zugewiesen?“*
- *„Lass Codex eine JavaScript-Funktion slugify und Tests mit node:test schreiben. Zeig mir erst die geplanten Dateien. Warte vor dem Schreiben auf meine Zustimmung und erstelle keinen Commit.“*
- *„Lass ein anderes Modell die Änderungen an slugify einschließlich neuer Dateien prüfen, ohne etwas zu ändern.“*
- *„Bitte einen anderen Agent um einen unabhängigen Entwurf für Unicode in slugify. Vergleiche die Ansätze, ohne Dateien zu ändern.“*

> Manuelle Einrichtung für andere MCP-Clients sowie Fehlerbehebung bei Proxy und Kaltstart: [Scheduler-Schnellstart](../../docs/getting-started/quickstart-scheduler.md) ([中文](../../docs/zh/quickstart-scheduler.md)).

## Wie alles unter Kontrolle bleibt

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

> **Wann delegieren, wann selbst erledigen:**
> Eine schnelle 2-Minuten-Änderung überlässt du am besten direkt deinem aktiven Agent. Multi-Agent-Delegation spielt ihre Stärken bei **in sich abgeschlossenen Modulen, parallelen Arbeitssträngen, dem Ausgleich mehrerer Abo-Kontingente und unabhängigen modellübergreifenden Reviews** aus (einfache schreibgeschützte Abfragen nehmen automatisch einen einstufigen Schnellpfad).
> Das Zusageformat und der lokale Steuer-Socket sind offene Spezifikationen ([spec/pledge.md](../../spec/pledge.md) · [spec/local-door.md](../../spec/local-door.md)). Details unter [So funktioniert es](../../docs/concepts/how-it-works.md) und [Benchmarks](../../docs/reference/benchmarks.md).

## Vom Smartphone aus verfolgen und freigeben

Koppele den Open-Source-Mobil- oder Browser-Client, um **genau dasselbe lokale Ledger** (`~/.nexting-harness/scheduler`) zu sehen, in das deine Terminal-MCP-Aufträge schreiben – Fortschritt prüfen, Freigaben beantworten und Sitzungen von überall fortsetzen:

- **Ganz ohne VPS (Connect-Bootstrap)**: Das Relay läuft auf deinem eigenen Computer, während ein schlanker Cloudflare Worker (`packages/connect/`) eine stabile HTTPS-Tunnel-URL bereitstellt. Prompts, Diffs und Zusagen bleiben Ende-zu-Ende-verschlüsselt und werden auf der Bootstrap-Ebene nie entschlüsselt; nach Neustarts verbindet sich alles ohne erneutes Scannen wieder.
- **Eigener VPS / Tailscale**: Betreibe `packages/relay/` auf deinem eigenen Docker-Host oder stelle es privat über `tailscale serve` bereit – ganz ohne Dritte.

Einrichtungsschritte und Build-Anleitungen für iOS/Android: [Smartphone verbinden](../../docs/getting-started/connect-phone.md) ([中文](../../docs/zh/connect-phone.md)).

## Unterstützte Agents und Plattformen

| Bereich | Status | Details |
| --- | --- | --- |
| **Coding-Agents** | **Unterstützt** | Claude Code, Codex, Cursor, Grok Build, OpenCode, Kimi Code, Pi |
| **Weitere ACP-/CLI-Agents** | **Erkennung / in Arbeit** | Antigravity, Hermes, OpenClaw, DeepSeek Harness sowie jeder ACP-kompatible Agent |
| **Desktop & Scheduler** | **Auf macOS verifiziert** | Unterstützung für Linux und Windows in Arbeit |
| **Begleit-Clients** | **Web & iOS baubar** | Browser-Client und selbst gebauter iOS-Client; Android-Client ist experimentell |

Detaillierte Verifikationsnachweise pro Engine und offene Prüfpunkte findest du in der [Kompatibilitätsmatrix](../../docs/reference/compatibility.md). Wie sich Nexting von `agent-cast`, Orca, T3 Code und Autoloop unterscheidet, steht unter [Was Nexting anders macht](../../docs/concepts/comparison.md).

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

- **[Nexting App](https://nexting.ai)** (iPhone, Android, Mac, Windows): offizielle signierte Apps mit Konten, verwalteter Synchronisierung, Orchestrierung über mehrere Computer und Fernsteuerung.
- **[Nexting Ring](https://nexting.ai/ring)**: in Entwicklung – sprich mit deinem Lead-Agent, ohne das Smartphone herauszuholen.

## Mitwirken und Lizenz

Issues und PRs sind willkommen – siehe [CONTRIBUTING.md](../../CONTRIBUTING.md) und [SECURITY.md](../../SECURITY.md).

[MIT-Lizenz](../../LICENSE), Copyright Nexting AI, Inc. „Nexting“ und die zugehörigen Icons sind Marken ([NOTICE.md](../../NOTICE.md)). Alle Namen von Agents und Modellen Dritter gehören ihren jeweiligen Inhabern.

> Einige Paketnamen tragen noch den internen Codenamen `pinclaw`; Nexting ist die öffentliche Marke.
