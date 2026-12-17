<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="Étoiles GitHub" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="Licence : MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS et Linux" />
  <a href="https://nexting.ai"><img src="https://img.shields.io/badge/nexting.ai-E85D26?style=flat" alt="nexting.ai" /></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="../../README.zh-CN.md">中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <strong>Français</strong> · <a href="README.de.md">Deutsch</a> · <a href="README.pt.md">Português</a> · <a href="README.ru.md">Русский</a> · <a href="README.tr.md">Türkçe</a></sub>
</p>

<h2 align="center">Une planification en temps réel pour les agents que vous utilisez déjà.</h2>

<p align="center">
  Open source. Donnez à votre agent le pouvoir de planifier vos agents comme vous le feriez : il lit le contexte en direct de chacun et confie chaque tâche à l'agent qui la connaît le mieux.<br>
  Une phrase depuis votre téléphone ou votre bague suffit : moins de charge cognitive, plus d'attention pour l'essentiel.
</p>

<p align="center"><strong>Des agents qui voient grand.</strong></p>

<p align="center">
  <img src="../../.github/assets/agent-scheduling.png" alt="Avec Nexting, chaque agent peut déléguer à un autre. Pilotez le travail depuis votre téléphone et donnez vos instructions avec Nexting Ring." width="100%">
</p>

<details>
<summary>Trois agents se partagent une tâche · 12 secondes</summary>

![La tâche est confiée à Codex · Codex écrit la fonction slugify et ses tests · Grok examine les modifications · Les 7 tests ont réussi](../../.github/assets/demo/agent-handoff.fr.gif)

[Voir la capture originale du terminal (attente accélérée)](../../.github/assets/demo/hand-over.gif)

</details>

## Démarrage rapide

<a name="applications-officielles-et-matériel"></a>
<a name="applications-et-matériel"></a>

**[Nexting App](https://nexting.ai/download)** · Application officielle

<a href="https://nexting.ai/download"><img src="../../.github/assets/download/desktop.png" alt="Télécharger pour Mac et Windows" width="212" /></a> <a href="https://nexting.ai/ios"><img src="../../.github/assets/download/ios.png" alt="Télécharger dans l’App Store" width="124" /></a> <a href="https://nexting.ai/android"><img src="../../.github/assets/download/android.png" alt="Télécharger l’APK Android" width="124" /></a>

<a name="suivre-et-approuver-depuis-votre-téléphone"></a>

**Open source** · [MIT](../../LICENSE)

**[Télécharger le ZIP précompilé](https://github.com/Nexting-ai/nexting/releases/download/skill-v0.1.0/nexting-skill.zip)** · [tar.gz](https://github.com/Nexting-ai/nexting/releases/download/skill-v0.1.0/nexting-skill.tar.gz) · [SHA-256](https://github.com/Nexting-ai/nexting/releases/download/skill-v0.1.0/nexting-skill.sha256)

Décompressez l’archive et exécutez cette commande dans le dossier `nexting`.

```sh
sh install.sh
```

<a href="../../packages/harness/"><img src="../../.github/assets/source/scheduler.svg" alt="Planificateur" /></a> <a href="../../apps/web/"><img src="../../.github/assets/source/web.svg" alt="Web" /></a> <a href="../../apps/ios/"><img src="../../.github/assets/source/ios.svg" alt="iOS" /></a> <a href="../../apps/android/"><img src="../../.github/assets/source/android.svg" alt="Android (expérimental)" /></a>

**Démarrez une nouvelle conversation avec votre agent.**

> Demande à Codex de relire tes modifications.

<details>
<summary>Prérequis et détails de l’installation</summary>

macOS / Linux · Node.js `^22.13.0 || >=24.0.0`

Installez au moins deux agents compatibles et connectez-vous à chacun. Dans cet exemple, vous pouvez demander à Claude Code de confier la relecture à Codex.

Nexting fonctionne en local avec vos connexions CLI existantes. Aucun compte Nexting requis.

**Vérifier l’installation**

```sh
node ~/.nexting/mcp/nexting-mcp.mjs doctor
```

Pour désinstaller le paquet précompilé, exécutez `sh install.sh --uninstall` dans le dossier extrait.

**Installer à partir des sources (Git + npm)**

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

Le script compile le serveur MCP local à partir des sources, l’enregistre auprès de Claude Code et de Codex s’ils sont installés, puis installe le skill Nexting. Pour les autres clients et le dépannage, consultez le [guide de configuration](../../docs/getting-started/quickstart-scheduler.md).

Pour supprimer les fichiers et les enregistrements gérés par le script, exécutez cette commande dans le répertoire utilisé pour l’installation.

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

[Associer un téléphone](../../docs/getting-started/connect-phone.md) · [Héberger son propre relais](../../packages/relay/)

</details>

## Comment tout reste sous contrôle

- **Avant de déléguer**, comparez la disponibilité des agents, leurs quotas restants et leurs résultats sur des tâches similaires.
- **Pendant les modifications**, Nexting signale les conflits de fichiers et attend votre accord si la tâche dépasse le périmètre ou le budget prévu.
- **Avant la livraison**, un autre modèle peut examiner les changements en lecture seule. L’agent qui a délégué la tâche vérifie le résultat.

[Fonctionnement](../../docs/concepts/how-it-works.md) · [Mesures de performance](../../docs/reference/benchmarks.md) · [Plans de travail](../../spec/pledge.md) · [Contrôle local](../../spec/local-door.md)

<a name="agents-et-plateformes-pris-en-charge"></a>

## Agents pris en charge

Nexting peut lancer des agents en ligne de commande ou **lire et reprendre des sessions existantes** sans repartir de zéro.

![Claude Code](../../.github/assets/agents/claude-code.svg)
![Codex](../../.github/assets/agents/codex.svg)
![Grok Build](../../.github/assets/agents/grok-build.svg)
![OpenCode](../../.github/assets/agents/opencode.svg)
![Kimi Code](../../.github/assets/agents/kimi-code.svg)
![Cursor](../../.github/assets/agents/cursor.svg)
![Pi](../../.github/assets/agents/pi.svg)

**Intégrations en cours de développement**

![Antigravity](../../.github/assets/agents/antigravity.svg)
![DeepSeek Harness](../../.github/assets/agents/deepseek-harness.svg)
![OpenClaw](../../.github/assets/agents/openclaw.svg)
![Hermes](../../.github/assets/agents/hermes.svg)

[Sessions par agent](../../docs/reference/compatibility.md#3-agent-engine-matrix-bridge--phone-sessions) · [Comparer les outils](../../docs/concepts/comparison.md)

<details>
<summary>Plateformes prises en charge</summary>

- **Ordinateur** · Tests effectués sur macOS. La prise en charge de Linux et de Windows est en cours.
- **Clients** · Vous pouvez compiler les clients web et iOS. Le client Android est expérimental.
- **[Nexting Ring](https://nexting.ai/ring)** · En développement — Parlez à votre agent sans sortir votre téléphone.

</details>

## Contenu de ce dépôt

| Domaine | Chemins | Rôle |
| --- | --- | --- |
| **Point d'entrée de l'agent (Skill + MCP)** | [skills/nexting/](../../skills/nexting/) · [packages/mcp/](../../packages/mcp/README.md) | Skill et serveur MCP local pour Claude Code / Codex (prend en charge `install` / `uninstall`) |
| **Cœur du planificateur** | [packages/harness/](../../packages/harness/README.md) | Suivi des quotas, contrôles de périmètre et d'engagement, détection des conflits de fichiers, relecture indépendante et registre de tokens |
| **Bridge local et adaptateurs** | [packages/bridge/](../../packages/bridge/README.md) | Adaptateurs pour CLI natives et agents ACP, et démon superviseur local |
| **Tunnel et relais pour le téléphone** | [packages/connect/](../../packages/connect/README.md) · [packages/relay/](../../packages/relay/) · [packages/push/](../../packages/push/) | Amorçage de tunnel sans VPS, relais E2EE et passerelle APNs auto-hébergée ([Connect a Phone](../../docs/getting-started/connect-phone.md)) |
| **Clients compagnons ouverts** | [apps/web/](../../apps/web/) · [apps/ios/](../../apps/ios/) · [apps/android/](../../apps/android/) | Tableau de bord navigateur et clients mobiles à compiler soi-même |

<details>
<summary>Spécifications ouvertes, benchmarks, frontière entre open source et propriétaire, et modules matériel / écosystème</summary>

- **Spécifications et benchmarks** : [spec/](../../spec/) (spécifications d'engagement et de contrôle local) · [bench/](../../bench/) (benchmarks reproductibles de routage et de garde-fous)
- **Comparaisons et frontières** : [How it differs](../../docs/concepts/comparison.md) · [Frontière entre open source et commercial](../../docs/concepts/open-vs-closed.md) ([中文](../../docs/zh/open-vs-closed.md))
- **Matériel et écosystème** : [devices/](../../devices/) (SDK ouvert pour appareils matériels) · [hardware-opensource/](../../hardware-opensource/) (PIN vocal DIY) · [plugin/](../../plugin/) (plugin de canal OpenClaw)

</details>

## Contribuer et licence

Les issues et les PR sont les bienvenues : consultez [CONTRIBUTING.md](../../CONTRIBUTING.md) et [SECURITY.md](../../SECURITY.md).

[MIT License](../../LICENSE), Copyright Nexting AI, Inc. « Nexting » et ses icônes sont des marques déposées ([NOTICE.md](../../NOTICE.md)). Tous les noms d'agents et de modèles tiers appartiennent à leurs propriétaires respectifs.

> Certains noms de paquets conservent le nom de code interne `pinclaw` ; Nexting est la marque publique.
