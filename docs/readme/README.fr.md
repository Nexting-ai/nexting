<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="Étoiles GitHub" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="Licence : MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS et Linux" />
  <img src="https://img.shields.io/badge/Claude%20Code-D97757?style=flat&amp;logo=claude&amp;logoColor=white" alt="Compatible avec Claude Code" />
  <img src="https://img.shields.io/badge/Codex-10A37F?style=flat" alt="Compatible avec Codex" />
  <img src="https://img.shields.io/badge/Cursor-000000?style=flat&amp;logo=cursor&amp;logoColor=white" alt="Compatible avec Cursor" />
  <img src="https://img.shields.io/badge/Grok-000000?style=flat&amp;logo=x&amp;logoColor=white" alt="Compatible avec Grok" />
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
  <a href="#démarrage-rapide"><ins>Démarrage rapide</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#comment-tout-reste-sous-contrôle">Garde-fous</a> ·
    <a href="#suivre-et-approuver-depuis-votre-téléphone">Tableau mobile</a> ·
    <a href="#agents-et-plateformes-pris-en-charge">Compatibilité</a> ·
    <a href="../../docs/README.md">Documentation</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/remote-control-agent-dark.png" alt="Nexting — planification multi-agents sur votre ordinateur, pilotage depuis le téléphone et saisie via un objet connecté" width="100%">
</p>

<details>
<summary>Voir l'enregistrement brut de 45 secondes du terminal Claude Code, sans montage</summary>
<p align="center">
  <img src="../../.github/assets/demo/hand-over.gif" alt="Enregistrement non monté du terminal dans Claude Code : confier une tâche à Codex, inspecter son engagement et récupérer un résultat relu par un autre modèle" width="100%">
</p>
<p align="center"><sub>Enregistré sur un vrai projet (attente de 4 minutes accélérée 14×) : Codex annonce un périmètre de 2 fichiers, implémente la fonctionnalité et les tests, Grok Build relit en lecture seule, et Claude vérifie que les 7/7 tests passent.</sub></p>
</details>

---

Si vous payez pour plusieurs agents de code, vous rencontrez sans doute les trois mêmes frictions chaque semaine :

- **Quota inutilisé** : Claude atteint sa limite dès le mercredi alors que Codex ou Grok ont encore l'essentiel de leur fenêtre, et copier-coller le contexte d'un terminal à l'autre devient vite pénible.
- **Modifications parallèles en conflit** : Lancer plusieurs agents sur un même dépôt, c'est n'en avoir aucun qui sache quels fichiers les autres sont en train de modifier.
- **Cloué à votre bureau** : Les tâches longues prennent 5 à 10 minutes, et s'absenter, c'est risquer de rater une validation ou de laisser une modification dériver.

**Nexting** est une couche de planification locale open source (MIT, **aucun compte Nexting requis : tout tourne sur votre machine avec vos propres connexions CLI**). Installez-le dans l'agent que vous utilisez déjà et vous obtenez :

- **Quota de l'équipe et performances réelles en direct** : Voyez quels agents sont installés, le quota restant de chacun sur 5 heures et sur la semaine, qui est occupé, ainsi que le taux de réussite du premier coup et le coût total de chaque agent par type de tâche. Tout est calculé localement, sans aucun appel de modèle supplémentaire.
- **Délégation cadrée et relecture croisée entre modèles** : Avant de modifier un fichier, l'agent chargé du travail annonce son objectif, une estimation du temps et la liste exacte des fichiers. Les conflits de fichiers sont signalés automatiquement ; les modifications hors périmètre ou hors budget sont mises en pause jusqu'à votre accord ; un autre modèle relit le diff en lecture seule avant de rendre la main.
- **Tableau mobile et validations à distance** : Associez le client mobile ou web open source via un chiffrement de bout en bout (sans VPS) pour suivre la progression en direct et valider les étapes loin de votre bureau.

## Démarrage rapide

**Prérequis** : macOS ou Linux · Node.js `^22.13.0 || >=24.0.0` · au moins deux CLI d'agents de code compatibles, connectées avec vos propres comptes (par ex. Claude Code et Codex).

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

L'installateur compile le serveur MCP local, l'enregistre auprès de Claude Code et de Codex, puis installe la Skill Nexting (la CLI compilée prend aussi en charge `nexting-mcp install` / `uninstall` ; pour désinstaller, lancez `sh nexting/skills/nexting/install.sh --uninstall`).

Ouvrez une **nouvelle conversation** dans Claude Code dans un projet Git de test. Après la deuxième demande, vérifiez la liste des fichiers, validez le plan et attendez la fin des tests avant de poursuivre.

- *« Quels agents ont encore du quota ? À qui Nexting a-t-il attribué des tâches ? »*
- *« Demande à Codex de créer une fonction slugify en JavaScript avec des tests node:test. Montre-moi les fichiers prévus et attends mon accord avant toute écriture. Ne fais pas de commit. »*
- *« Demande à un autre modèle de relire les changements de slugify, nouveaux fichiers compris, sans rien modifier. »*
- *« Demande à un autre agent une proposition indépendante pour gérer Unicode dans slugify. Compare les approches sans modifier les fichiers. »*

> Configuration manuelle pour d'autres clients MCP et dépannage proxy / démarrage à froid : [Scheduler Quickstart](../../docs/getting-started/quickstart-scheduler.md) ([中文](../../docs/zh/quickstart-scheduler.md)).

## Comment tout reste sous contrôle

```text
vous ──► votre agent principal (Claude Code / Codex / ...)
             │  nexting_status     quota en direct, occupation, précision par type
             │  nexting_dispatch   tâche autonome + dépôt + responsable + budget de tokens
             ▼
       planificateur local (contrôle du périmètre, détection des conflits, registre local)
             │
    ┌────────┼─────────┐
    ▼        ▼         ▼
  Codex    Cursor    Grok Build …     chacun s'exécute en local avec sa propre connexion
    │
    └─ annonce du périmètre ► implémentation ► relecture indépendante ► résultat vérifié renvoyé
```

> **Quand déléguer, quand le faire soi-même :**
> Pour une modification rapide de 2 minutes, laissez votre agent actif s'en charger directement. La délégation multi-agents prend tout son sens pour les **modules autonomes, les chantiers menés en parallèle, l'équilibrage des quotas entre plusieurs abonnements et les relectures indépendantes par un autre modèle** (les recherches légères en lecture seule passent automatiquement par un chemin rapide en une seule étape).
> Le format d'engagement (pledge) et le socket de contrôle local sont des spécifications ouvertes ([spec/pledge.md](../../spec/pledge.md) · [spec/local-door.md](../../spec/local-door.md)). Pour en savoir plus, consultez [How it works](../../docs/concepts/how-it-works.md) et [Benchmarks](../../docs/reference/benchmarks.md).

## Suivre et approuver depuis votre téléphone

Associez le client mobile ou navigateur open source pour consulter **exactement le même registre local** (`~/.nexting-harness/scheduler`) que celui qu'alimente le MCP de votre terminal : suivez la progression, répondez aux demandes de validation et reprenez vos sessions où que vous soyez.

- **Sans VPS (amorçage Connect)** : Le relais tourne sur votre propre ordinateur, tandis qu'un Cloudflare Worker léger (`packages/connect/`) fournit une URL de tunnel HTTPS stable. Prompts, diffs et engagements restent chiffrés de bout en bout et ne sont jamais déchiffrés au niveau de l'amorçage ; la reconnexion après un redémarrage se fait sans nouveau scan.
- **VPS auto-hébergé / Tailscale** : Exécutez `packages/relay/` sur votre propre hôte Docker, ou exposez-le en privé via `tailscale serve`, sans aucun tiers.

Étapes de configuration et instructions de compilation iOS/Android : [Connect a Phone](../../docs/getting-started/connect-phone.md) ([中文](../../docs/zh/connect-phone.md)).

## Agents et plateformes pris en charge

| Domaine | État | Détails |
| --- | --- | --- |
| **Agents de code** | **Pris en charge** | Claude Code, Codex, Cursor, Grok Build, OpenCode, Kimi Code, Pi |
| **Autres agents ACP / CLI** | **Détection / en cours** | Antigravity, Hermes, OpenClaw, DeepSeek Harness, ainsi que tout agent compatible ACP |
| **Bureau et planificateur** | **Vérifié sur macOS** | Prise en charge de Linux et Windows en cours |
| **Clients compagnons** | **Web et iOS compilables** | Client navigateur et client iOS à compiler soi-même ; le client Android est expérimental |

Pour le détail des vérifications par moteur et les points de qualification encore ouverts, consultez la [Compatibility Matrix](../../docs/reference/compatibility.md). Pour comparer Nexting à `agent-cast`, Orca, T3 Code et Autoloop, voir [How it differs](../../docs/concepts/comparison.md).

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

- **[Nexting App](https://nexting.ai)** (iPhone, Android, Mac, Windows) : applications officielles signées, avec comptes, synchronisation gérée, orchestration multi-ordinateurs et contrôle à distance.
- **[Nexting Ring](https://nexting.ai/ring)** : en développement — parlez à votre agent principal sans sortir votre téléphone.

## Contribuer et licence

Les issues et les PR sont les bienvenues : consultez [CONTRIBUTING.md](../../CONTRIBUTING.md) et [SECURITY.md](../../SECURITY.md).

[MIT License](../../LICENSE), Copyright Nexting AI, Inc. « Nexting » et ses icônes sont des marques déposées ([NOTICE.md](../../NOTICE.md)). Tous les noms d'agents et de modèles tiers appartiennent à leurs propriétaires respectifs.

> Certains noms de paquets conservent le nom de code interne `pinclaw` ; Nexting est la marque publique.
