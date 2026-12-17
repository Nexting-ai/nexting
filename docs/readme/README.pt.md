<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="Estrelas no GitHub" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="Licença: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS e Linux" />
  <a href="https://nexting.ai"><img src="https://img.shields.io/badge/nexting.ai-E85D26?style=flat" alt="nexting.ai" /></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="../../README.zh-CN.md">中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <strong>Português</strong> · <a href="README.ru.md">Русский</a> · <a href="README.tr.md">Türkçe</a></sub>
</p>

<h2 align="center">Agendamento em tempo real para os agents que você já usa.</h2>

<p align="center">
  Open source. Dê ao seu agent o poder de agendar agents do jeito que você faria — ele lê o contexto ao vivo de cada um e entrega cada tarefa ao agent que melhor a conhece.<br>
  Uma frase no celular ou no anel basta: menos carga cognitiva, mais atenção para o que importa.
</p>

<p align="center"><strong>Agentes com ambição.</strong></p>

<p align="center">
  <img src="../../.github/assets/agent-scheduling.png" alt="Com o Nexting, qualquer agente pode delegar tarefas a outro. Controle o trabalho pelo celular e dê instruções com o Nexting Ring." width="100%">
</p>

<details>
<summary>Veja três agentes dividirem uma tarefa · 12 segundos</summary>

![Claude Code delega a tarefa ao Codex · Codex cria a função slugify e os testes · Grok revisa as alterações · Claude Code confirma que os 7 testes passaram](../../.github/assets/demo/agent-handoff.pt.gif)

[Ver a gravação original do terminal com a espera acelerada](../../.github/assets/demo/hand-over.gif)

</details>

## Início rápido

<a name="apps-oficiais-e-hardware"></a>
<a name="aplicativos-e-hardware"></a>

**[Nexting App](https://nexting.ai/download)** · Aplicativo oficial

<a href="https://nexting.ai/download"><img src="../../.github/assets/download/desktop.png" alt="Baixar para Mac e Windows" width="212" /></a> <a href="https://nexting.ai/ios"><img src="../../.github/assets/download/ios.png" alt="Baixar na App Store" width="124" /></a> <a href="https://nexting.ai/android"><img src="../../.github/assets/download/android.png" alt="Baixar o APK para Android" width="124" /></a>

<a name="acompanhe-e-aprove-pelo-celular"></a>

**Código aberto** · [MIT](../../LICENSE)

**[Baixar ZIP pré-compilado](https://github.com/Nexting-ai/nexting/releases/download/skill-v0.1.0/nexting-skill.zip)** · [tar.gz](https://github.com/Nexting-ai/nexting/releases/download/skill-v0.1.0/nexting-skill.tar.gz) · [SHA-256](https://github.com/Nexting-ai/nexting/releases/download/skill-v0.1.0/nexting-skill.sha256)

Extraia o arquivo e execute este comando na pasta `nexting`.

```sh
sh install.sh
```

<a href="../../packages/harness/"><img src="../../.github/assets/source/scheduler.svg" alt="Agendador" /></a> <a href="../../apps/web/"><img src="../../.github/assets/source/web.svg" alt="Web" /></a> <a href="../../apps/ios/"><img src="../../.github/assets/source/ios.svg" alt="iOS" /></a> <a href="../../apps/android/"><img src="../../.github/assets/source/android.svg" alt="Android (experimental)" /></a>

**Inicie uma nova conversa com seu agente.**

> Peça ao Codex para revisar suas alterações.

<details>
<summary>Requisitos e detalhes da instalação</summary>

macOS / Linux · Node.js `^22.13.0 || >=24.0.0`

Instale pelo menos dois agentes compatíveis e entre na conta de cada um. Neste exemplo, você pode pedir ao Claude Code que passe a revisão para o Codex.

O Nexting roda no seu computador com as contas que você já usa na CLI. Não é preciso criar uma conta no Nexting.

**Verificar a instalação**

```sh
node ~/.nexting/mcp/nexting-mcp.mjs doctor
```

Para desinstalar o pacote pré-compilado, execute `sh install.sh --uninstall` na pasta extraída.

**Instalar a partir do código-fonte (Git + npm)**

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

O instalador compila o servidor MCP local a partir do código-fonte, registra o servidor no Claude Code e no Codex se estiverem instalados e adiciona a skill do Nexting. Para configurar outros clientes ou resolver problemas, consulte o [guia de configuração](../../docs/getting-started/quickstart-scheduler.md).

Para remover os arquivos e registros gerenciados pelo instalador, execute o comando abaixo no mesmo diretório em que iniciou a instalação.

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

[Conectar o celular](../../docs/getting-started/connect-phone.md) · [Hospedar seu próprio relay](../../packages/relay/)

</details>

## Como tudo fica sob controle

- **Antes de delegar**, compare a disponibilidade, a cota restante e o desempenho dos agentes em tarefas semelhantes.
- **Durante a edição**, o Nexting avisa sobre conflitos entre arquivos. Se a tarefa ultrapassar o escopo ou o orçamento combinado, ela fica em pausa até você aprovar.
- **Antes da entrega**, outro modelo pode revisar as alterações sem editar arquivos. O agente que delegou a tarefa verifica o resultado.

[Como funciona](../../docs/concepts/how-it-works.md) · [Benchmarks](../../docs/reference/benchmarks.md) · [Planos de trabalho](../../spec/pledge.md) · [Controle local](../../spec/local-door.md)

<a name="agents-e-plataformas-compatíveis"></a>

## Agentes compatíveis

O Nexting pode iniciar agentes pela CLI ou **ler e retomar sessões existentes** sem que você precise começar do zero.

![Claude Code](../../.github/assets/agents/claude-code.svg)
![Codex](../../.github/assets/agents/codex.svg)
![Grok Build](../../.github/assets/agents/grok-build.svg)
![OpenCode](../../.github/assets/agents/opencode.svg)
![Kimi Code](../../.github/assets/agents/kimi-code.svg)
![Cursor](../../.github/assets/agents/cursor.svg)
![Pi](../../.github/assets/agents/pi.svg)

**Integrações em desenvolvimento**

![Antigravity](../../.github/assets/agents/antigravity.svg)
![DeepSeek Harness](../../.github/assets/agents/deepseek-harness.svg)
![OpenClaw](../../.github/assets/agents/openclaw.svg)
![Hermes](../../.github/assets/agents/hermes.svg)

[Sessões por agente](../../docs/reference/compatibility.md#3-agent-engine-matrix-bridge--phone-sessions) · [Comparar ferramentas](../../docs/concepts/comparison.md)

<details>
<summary>Plataformas compatíveis</summary>

- **Desktop** · Verificado no macOS. O suporte para Linux e Windows está em desenvolvimento.
- **Clientes** · Você pode compilar as versões web e iOS. O cliente Android é experimental.
- **[Nexting Ring](https://nexting.ai/ring)** · Em desenvolvimento — Fale com seu agente sem tirar o celular do bolso.

</details>

## O que tem neste repositório

| Área | Caminhos | O que faz |
| --- | --- | --- |
| **Entrada do agent (Skill + MCP)** | [skills/nexting/](../../skills/nexting/) · [packages/mcp/](../../packages/mcp/README.md) | Skill e servidor MCP local para Claude Code / Codex (aceita `install` / `uninstall`) |
| **Núcleo do agendador** | [packages/harness/](../../packages/harness/README.md) | Rastreamento de cota, verificação de escopo/compromisso, detecção de conflito de arquivos, revisão independente e registro de tokens |
| **Bridge local e adaptadores** | [packages/bridge/](../../packages/bridge/README.md) | Adaptadores nativos para agents CLI e ACP e daemon supervisor local |
| **Túnel e relay para o celular** | [packages/connect/](../../packages/connect/README.md) · [packages/relay/](../../packages/relay/) · [packages/push/](../../packages/push/) | Bootstrap de túnel sem VPS, relay E2EE e gateway APNs auto-hospedado ([Conectar um celular](../../docs/getting-started/connect-phone.md)) |
| **Clientes complementares abertos** | [apps/web/](../../apps/web/) · [apps/ios/](../../apps/ios/) · [apps/android/](../../apps/android/) | Painel no navegador e clientes mobile compilados por você |

<details>
<summary>Especificações abertas, benchmarks, limites entre aberto e comercial e módulos de hardware / ecossistema</summary>

- **Especificações e benchmarks**: [spec/](../../spec/) (especificações de compromisso e controle local) · [bench/](../../bench/) (benchmarks reproduzíveis de roteamento e proteções)
- **Comparações e limites**: [O que muda](../../docs/concepts/comparison.md) · [Limites entre aberto e comercial](../../docs/concepts/open-vs-closed.md) ([中文](../../docs/zh/open-vs-closed.md))
- **Hardware e ecossistema**: [devices/](../../devices/) (SDK aberto de dispositivos de hardware) · [hardware-opensource/](../../hardware-opensource/) (PIN de voz DIY) · [plugin/](../../plugin/) (plugin de canal do OpenClaw)

</details>

## Contribuição e licença

Issues e PRs são bem-vindos — veja [CONTRIBUTING.md](../../CONTRIBUTING.md) e [SECURITY.md](../../SECURITY.md).

[Licença MIT](../../LICENSE), Copyright Nexting AI, Inc. "Nexting" e seus ícones são marcas registradas ([NOTICE.md](../../NOTICE.md)). Todos os nomes de agents e modelos de terceiros pertencem aos respectivos proprietários.

> Alguns nomes de pacotes ainda mantêm o codinome interno `pinclaw`; Nexting é a marca pública.
