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

<h3 align="center">
  <a href="#démarrage-rapide"><ins>Démarrage rapide</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai/download"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#comment-tout-reste-sous-contrôle">Garde-fous</a> ·
    <a href="#suivre-et-approuver-depuis-votre-téléphone">Tableau mobile</a> ·
    <a href="#agents-pris-en-charge">Agents pris en charge</a> ·
    <a href="../../docs/README.md">Documentation</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/agent-scheduling.png" alt="Avec Nexting, chaque agent peut déléguer à un autre. Pilotez le travail depuis votre téléphone et donnez vos instructions avec Nexting Ring." width="100%">
</p>

<details>
<summary>Trois agents se partagent une tâche · 12 secondes</summary>

![La tâche est confiée à Codex · Codex écrit la fonction slugify et ses tests · Grok examine les modifications · Les 7 tests ont réussi](../../.github/assets/demo/agent-handoff.fr.gif)

[Voir la capture originale du terminal (attente accélérée)](../../.github/assets/demo/hand-over.gif)

</details>

## Démarrage rapide

Nexting fonctionne en local avec vos connexions CLI existantes. Aucun compte Nexting requis.

**Prérequis** · macOS ou Linux · Node.js `^22.13.0 || >=24.0.0` · Pour cet exemple, connectez-vous à Claude Code et à Codex.

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

Dans un dépôt Git de test, ouvrez une **nouvelle conversation** avec Claude Code et envoyez cette demande.

> Demande à Codex de créer une fonction JavaScript qui transforme des titres d’articles en segments d’URL et d’ajouter des tests. Montre-moi la liste des fichiers et attends mon accord avant toute modification. Ne crée pas de commit.

Vérifiez la liste des fichiers avant de donner le feu vert à Codex.

<details>
<summary>Installation, autres clients et désinstallation</summary>

Le script compile le serveur MCP local à partir des sources, l’enregistre auprès de Claude Code et de Codex s’ils sont installés, puis installe le skill Nexting. Pour les autres clients et le dépannage, consultez le [guide de configuration](../../docs/getting-started/quickstart-scheduler.md).

Pour supprimer les fichiers et les enregistrements gérés par le script, exécutez cette commande dans le répertoire utilisé pour l’installation.

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

</details>

## Comment tout reste sous contrôle

- **Avant de déléguer**, comparez la disponibilité des agents, leurs quotas restants et leurs résultats sur des tâches similaires.
- **Pendant les modifications**, Nexting signale les conflits de fichiers et attend votre accord si la tâche dépasse le périmètre ou le budget prévu.
- **Avant la livraison**, un autre modèle peut examiner les changements en lecture seule. L’agent qui a délégué la tâche vérifie le résultat.

[Fonctionnement](../../docs/concepts/how-it-works.md) · [Mesures de performance](../../docs/reference/benchmarks.md) · [Plans de travail](../../spec/pledge.md) · [Contrôle local](../../spec/local-door.md)

## Suivre et approuver depuis votre téléphone

Associez votre téléphone ou votre navigateur pour suivre le travail, approuver les demandes et poursuivre la conversation. Connect assure le chiffrement de bout en bout sans VPS.

[Associer un téléphone](../../docs/getting-started/connect-phone.md) · [Héberger son propre relais](../../packages/relay/)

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

## Applications officielles et matériel

Tout ce dont un développeur a besoin pour planifier et superviser des agents sur son propre ordinateur est disponible ici sous licence MIT. Si vous préférez des applications officielles signées, l'orchestration cloud sur plusieurs ordinateurs, le contrôle du bureau à distance, une facturation des modèles gérée ou la saisie vocale via un objet connecté :

- **[Nexting App](https://nexting.ai/download)** (iPhone, Android, Mac, Windows) : applications officielles signées, avec comptes, synchronisation gérée, orchestration multi-ordinateurs et contrôle à distance.

  <a href="https://nexting.ai/download"><img src="../../.github/assets/download/desktop.png" alt="Télécharger pour Mac et Windows" width="212" /></a> <a href="https://nexting.ai/ios"><img src="../../.github/assets/download/ios.png" alt="Télécharger dans l’App Store" width="124" /></a> <a href="https://nexting.ai/android"><img src="../../.github/assets/download/android.png" alt="Télécharger l’APK Android" width="124" /></a><br>Clients open source &nbsp; <a href="../../apps/ios/">iOS</a> · <a href="../../apps/android/">Android (expérimental)</a> · <a href="../../apps/web/">Web</a>

- **[Nexting Ring](https://nexting.ai/ring)** : en développement — parlez à votre agent principal sans sortir votre téléphone.

## Contribuer et licence

Les issues et les PR sont les bienvenues : consultez [CONTRIBUTING.md](../../CONTRIBUTING.md) et [SECURITY.md](../../SECURITY.md).

[MIT License](../../LICENSE), Copyright Nexting AI, Inc. « Nexting » et ses icônes sont des marques déposées ([NOTICE.md](../../NOTICE.md)). Tous les noms d'agents et de modèles tiers appartiennent à leurs propriétaires respectifs.

> Certains noms de paquets conservent le nom de code interne `pinclaw` ; Nexting est la marque publique.
