<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="Estrelas no GitHub" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="Licença: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS e Linux" />
  <img src="https://img.shields.io/badge/Claude%20Code-D97757?style=flat&amp;logo=claude&amp;logoColor=white" alt="Funciona com Claude Code" />
  <img src="https://img.shields.io/badge/Codex-10A37F?style=flat" alt="Funciona com Codex" />
  <img src="https://img.shields.io/badge/Cursor-000000?style=flat&amp;logo=cursor&amp;logoColor=white" alt="Funciona com Cursor" />
  <img src="https://img.shields.io/badge/Grok-000000?style=flat&amp;logo=x&amp;logoColor=white" alt="Funciona com Grok" />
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

<h3 align="center">
  <a href="#início-rápido"><ins>Início rápido</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#como-tudo-fica-sob-controle">Proteções</a> ·
    <a href="#acompanhe-e-aprove-pelo-celular">Painel no celular</a> ·
    <a href="#agents-e-plataformas-compatíveis">Compatibilidade</a> ·
    <a href="../../docs/README.md">Documentação</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/remote-control-agent-dark.png" alt="Nexting — agendamento de múltiplos agents no computador, controle pelo celular e entrada por wearable" width="100%">
</p>

<details>
<summary>Assista à gravação bruta de 45 segundos, sem edição, do terminal do Claude Code</summary>
<p align="center">
  <img src="../../.github/assets/demo/hand-over.gif" alt="Gravação sem edição do terminal no Claude Code: passar o trabalho para o Codex, conferir o compromisso dele e receber um resultado revisado por outro modelo" width="100%">
</p>
<p align="center"><sub>Gravado em um projeto real (espera de 4 minutos acelerada 14×): o Codex declara um escopo de 2 arquivos, implementa a funcionalidade e os testes, o Grok Build revisa em modo somente leitura e o Claude confirma que os 7/7 testes passam.</sub></p>
</details>

---

Se você paga por mais de um agent de programação, provavelmente esbarra nos mesmos três problemas toda semana:

- **Cota encalhada**: o Claude bate no limite na quarta-feira enquanto o Codex ou o Grok ainda têm boa parte da janela sobrando — e copiar e colar contexto entre terminais cansa rápido.
- **Edições paralelas colidem**: rodar vários agents no mesmo repositório significa que nenhum sabe quais arquivos os outros estão mexendo.
- **Preso à mesa**: tarefas longas levam de 5 a 10 minutos, e se afastar significa perder uma aprovação ou deixar uma edição sair do rumo.

**Nexting** é uma camada de agendamento local e open source (MIT, **não exige conta Nexting — roda na sua própria máquina com os seus próprios logins de CLI**). Instale no agent que você já usa e ganhe:

- **Cota da equipe em tempo real e histórico de verdade**: veja quais agents estão instalados, quanto resta da cota de 5 horas e semanal de cada um, quem está ocupado e a taxa de acerto na primeira tentativa e o custo total de cada agent por tipo de tarefa — tudo calculado localmente, sem nenhuma chamada extra a modelos.
- **Delegação com escopo e revisão entre modelos**: antes de editar um arquivo, o worker declara o objetivo, a estimativa de tempo e a lista exata de arquivos. Conflitos de arquivo são sinalizados automaticamente; edições fora do escopo ou acima do orçamento aguardam sua aprovação; outro modelo revisa o diff em modo somente leitura antes da entrega.
- **Painel no celular e aprovações remotas**: pareie o cliente open source mobile ou web com criptografia de ponta a ponta — sem precisar de VPS — para acompanhar o progresso ao vivo e aprovar etapas longe da mesa.

## Início rápido

**Requisitos**: macOS ou Linux · Node.js `^22.13.0 || >=24.0.0` · pelo menos duas CLIs de agents de programação compatíveis, logadas com suas próprias contas (por exemplo, Claude Code e Codex).

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

O instalador compila o servidor MCP local, registra-o no Claude Code e no Codex e instala o Skill do Nexting (a CLI compilada também aceita `nexting-mcp install` / `uninstall`; para desinstalar, rode `sh nexting/skills/nexting/install.sh --uninstall`).

Abra uma **nova conversa** no Claude Code em um projeto Git de teste. Após o segundo pedido, confira os arquivos previstos, aprove o plano e aguarde o fim dos testes antes de continuar.

- *“Quais agents ainda têm cota? Quem tem tarefas atribuídas pelo Nexting?”*
- *“Peça ao Codex uma função slugify em JavaScript com testes usando node:test. Mostre os arquivos previstos e aguarde minha aprovação antes de escrever. Não faça commit.”*
- *“Peça a outro modelo uma revisão somente leitura das mudanças em slugify, incluindo os arquivos novos.”*
- *“Peça a outro agent um plano independente para lidar com Unicode em slugify. Compare as propostas sem editar arquivos.”*

> Configuração manual para outros clientes MCP e solução de problemas de proxy/cold start: [Início rápido do agendador](../../docs/getting-started/quickstart-scheduler.md) ([中文](../../docs/zh/quickstart-scheduler.md)).

## Como tudo fica sob controle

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

> **Quando delegar e quando fazer direto:**
> Para uma edição rápida de 2 minutos, deixe o agent ativo resolver direto. A delegação entre vários agents brilha em **módulos autocontidos, frentes de trabalho paralelas, equilíbrio de cotas entre várias assinaturas e revisões independentes entre modelos** (consultas simples somente leitura usam automaticamente um caminho rápido de etapa única).
> O formato de compromisso e o socket de controle local são especificações abertas ([spec/pledge.md](../../spec/pledge.md) · [spec/local-door.md](../../spec/local-door.md)). Veja [Como funciona](../../docs/concepts/how-it-works.md) e [Benchmarks](../../docs/reference/benchmarks.md) para mais detalhes.

## Acompanhe e aprove pelo celular

Pareie o cliente open source mobile ou de navegador para ver **exatamente o mesmo registro local** (`~/.nexting-harness/scheduler`) que os despachos MCP do seu terminal — confira o progresso, responda às aprovações e continue sessões de qualquer lugar:

- **Zero VPS (bootstrap do Connect)**: o relay roda no seu próprio computador, enquanto um Cloudflare Worker leve (`packages/connect/`) fornece uma URL de túnel HTTPS estável. Prompts, diffs e compromissos permanecem criptografados de ponta a ponta e nunca são descriptografados na camada de bootstrap; a reconexão após reinícios acontece sem escanear de novo.
- **VPS próprio / Tailscale**: rode `packages/relay/` no seu próprio host Docker ou exponha-o de forma privada via `tailscale serve`, sem nenhum terceiro envolvido.

Passo a passo de configuração e instruções de build para iOS/Android: [Conectar um celular](../../docs/getting-started/connect-phone.md) ([中文](../../docs/zh/connect-phone.md)).

## Agents e plataformas compatíveis

| Área | Status | Detalhes |
| --- | --- | --- |
| **Agents de programação** | **Compatível** | Claude Code, Codex, Cursor, Grok Build, OpenCode, Kimi Code, Pi |
| **Outros agents ACP / CLI** | **Descoberta / em andamento** | Antigravity, Hermes, OpenClaw, DeepSeek Harness e qualquer agent compatível com ACP |
| **Desktop e agendador** | **Verificado no macOS** | Suporte a Linux e Windows em andamento |
| **Clientes complementares** | **Web e iOS compiláveis** | Cliente de navegador e cliente iOS compilado por você; o cliente Android é experimental |

Para evidências detalhadas de verificação por engine e itens de qualificação em aberto, veja a [Matriz de compatibilidade](../../docs/reference/compatibility.md). Para entender como o Nexting se compara ao `agent-cast`, Orca, T3 Code e Autoloop, veja [O que muda](../../docs/concepts/comparison.md).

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

## Apps oficiais e hardware

Tudo o que um desenvolvedor individual precisa para agendar e supervisionar agents no próprio computador está aqui sob licença MIT. Se você prefere apps oficiais assinados, orquestração em nuvem entre vários computadores, controle remoto da área de trabalho, cobrança gerenciada de modelos ou entrada por voz via wearable:

- **[Nexting App](https://nexting.ai)** (iPhone, Android, Mac, Windows): apps oficiais assinados com contas, sincronização gerenciada, orquestração entre vários computadores e controle remoto.
- **[Nexting Ring](https://nexting.ai/ring)**: em desenvolvimento — fale com seu agent principal sem tirar o celular do bolso.

## Contribuição e licença

Issues e PRs são bem-vindos — veja [CONTRIBUTING.md](../../CONTRIBUTING.md) e [SECURITY.md](../../SECURITY.md).

[Licença MIT](../../LICENSE), Copyright Nexting AI, Inc. "Nexting" e seus ícones são marcas registradas ([NOTICE.md](../../NOTICE.md)). Todos os nomes de agents e modelos de terceiros pertencem aos respectivos proprietários.

> Alguns nomes de pacotes ainda mantêm o codinome interno `pinclaw`; Nexting é a marca pública.
