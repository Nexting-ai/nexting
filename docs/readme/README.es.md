<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="Estrellas en GitHub" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="Licencia: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS y Linux" />
  <a href="https://nexting.ai"><img src="https://img.shields.io/badge/nexting.ai-E85D26?style=flat" alt="nexting.ai" /></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="../../README.zh-CN.md">中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <strong>Español</strong> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.pt.md">Português</a> · <a href="README.ru.md">Русский</a> · <a href="README.tr.md">Türkçe</a></sub>
</p>

<h2 align="center">Planificación en tiempo real para los agentes que ya usas.</h2>

<p align="center">
  Código abierto. Dale a tu agente la capacidad de planificar agentes como lo harías tú: lee el contexto en vivo de cada uno y entrega cada tarea al agente que mejor la conoce.<br>
  Basta una frase desde tu móvil o tu anillo: menos carga cognitiva, más atención para lo que importa.
</p>

<h3 align="center">
  <a href="#inicio-rápido"><ins>Inicio rápido</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai/download"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#cómo-se-mantiene-bajo-control">Salvaguardas</a> ·
    <a href="#sigue-y-aprueba-desde-el-móvil">Panel móvil</a> ·
    <a href="#agentes-compatibles">Agentes compatibles</a> ·
    <a href="../../docs/README.md">Documentación</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/agent-scheduling.png" alt="Con Nexting, cualquier agente puede delegar en otro. Controla el trabajo desde el móvil y da instrucciones con Nexting Ring." width="100%">
</p>

<details>
<summary>Tres agentes se reparten una tarea · 12 segundos</summary>

![Claude Code delega la tarea en Codex · Codex escribe slugify y sus pruebas · Grok revisa los cambios · Claude Code confirma que pasan las 7 pruebas](../../.github/assets/demo/agent-handoff.es.gif)

[Ver la grabación original del terminal con las esperas aceleradas](../../.github/assets/demo/hand-over.gif)

</details>

## Inicio rápido

Nexting se ejecuta en tu equipo con las cuentas que ya usas en la CLI. No necesitas una cuenta de Nexting.

**Requisitos** · macOS o Linux · Node.js `^22.13.0 || >=24.0.0` · Para este ejemplo, inicia sesión en Claude Code y Codex.

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

Abre una **conversación nueva** con Claude Code en un repositorio Git de prueba y envía este mensaje.

> Pide a Codex que escriba una función de JavaScript para convertir títulos de artículos en segmentos de URL y que añada pruebas. Muéstrame la lista de archivos y espera mi aprobación antes de editarlos. No hagas ningún commit.

Revisa la lista de archivos y autoriza a Codex a empezar.

<details>
<summary>Instalación, otros clientes y desinstalación</summary>

El instalador compila el servidor MCP local a partir del código fuente, lo registra en Claude Code y Codex si están instalados y añade la skill de Nexting. Consulta la [guía de configuración](../../docs/getting-started/quickstart-scheduler.md) para otros clientes y para solucionar problemas.

Para eliminar los archivos y registros que gestiona el instalador, ejecuta este comando desde el directorio donde lo iniciaste.

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

</details>

## Cómo se mantiene bajo control

- **Antes de delegar**, compara la disponibilidad, la cuota restante y los resultados de cada agente en tareas similares.
- **Durante la edición**, Nexting avisa de conflictos entre archivos. Si la tarea supera el alcance o el presupuesto acordados, se pausa hasta que la apruebes.
- **Antes de la entrega**, otro modelo puede revisar los cambios en modo de solo lectura. El agente que delegó la tarea comprueba el resultado.

[Cómo funciona](../../docs/concepts/how-it-works.md) · [Pruebas de rendimiento](../../docs/reference/benchmarks.md) · [Planes de trabajo](../../spec/pledge.md) · [Control local](../../spec/local-door.md)

## Sigue y aprueba desde el móvil

Vincula el móvil o el navegador para seguir el progreso, aprobar solicitudes y continuar la conversación. Connect ofrece cifrado de extremo a extremo sin necesidad de un VPS.

[Conectar el móvil](../../docs/getting-started/connect-phone.md) · [Alojar tu propio servidor de retransmisión](../../packages/relay/)

<a name="agentes-y-plataformas-compatibles"></a>

## Agentes compatibles

Nexting puede iniciar agentes desde la CLI o **leer y reanudar sesiones existentes** sin que tengas que empezar de cero.

![Claude Code](../../.github/assets/agents/claude-code.svg)
![Codex](../../.github/assets/agents/codex.svg)
![Grok Build](../../.github/assets/agents/grok-build.svg)
![OpenCode](../../.github/assets/agents/opencode.svg)
![Kimi Code](../../.github/assets/agents/kimi-code.svg)
![Cursor](../../.github/assets/agents/cursor.svg)
![Pi](../../.github/assets/agents/pi.svg)

**Integraciones en desarrollo**

![Antigravity](../../.github/assets/agents/antigravity.svg)
![DeepSeek Harness](../../.github/assets/agents/deepseek-harness.svg)
![OpenClaw](../../.github/assets/agents/openclaw.svg)
![Hermes](../../.github/assets/agents/hermes.svg)

[Sesiones por agente](../../docs/reference/compatibility.md#3-agent-engine-matrix-bridge--phone-sessions) · [Comparar herramientas](../../docs/concepts/comparison.md)

<details>
<summary>Plataformas compatibles</summary>

- **Escritorio** · Verificado en macOS. La compatibilidad con Linux y Windows está en desarrollo.
- **Clientes** · Puedes compilar los clientes web e iOS. El cliente de Android es experimental.

</details>

## Qué hay en este repositorio

| Área | Rutas | Qué hace |
| --- | --- | --- |
| **Entrada del agente (Skill + MCP)** | [skills/nexting/](../../skills/nexting/) · [packages/mcp/](../../packages/mcp/README.md) | Skill y servidor MCP local para Claude Code / Codex (admite `install` / `uninstall`) |
| **Núcleo del planificador** | [packages/harness/](../../packages/harness/README.md) | Seguimiento de cuota, comprobaciones de alcance y compromiso, detección de conflictos de archivos, revisión independiente y registro de tokens |
| **Bridge local y adaptadores** | [packages/bridge/](../../packages/bridge/README.md) | Adaptadores para CLI nativas y agentes ACP, y daemon supervisor local |
| **Túnel y relay para el móvil** | [packages/connect/](../../packages/connect/README.md) · [packages/relay/](../../packages/relay/) · [packages/push/](../../packages/push/) | Arranque de túnel sin VPS, relay con E2EE y pasarela APNs autoalojada ([Connect a Phone](../../docs/getting-started/connect-phone.md)) |
| **Clientes complementarios abiertos** | [apps/web/](../../apps/web/) · [apps/ios/](../../apps/ios/) · [apps/android/](../../apps/android/) | Panel en el navegador y clientes móviles de compilación propia |

<details>
<summary>Especificaciones abiertas, benchmarks, límites entre lo abierto y lo cerrado, y módulos de hardware / ecosistema</summary>

- **Especificaciones y benchmarks**: [spec/](../../spec/) (especificaciones de compromiso y control local) · [bench/](../../bench/) (benchmarks reproducibles de enrutamiento y salvaguardas)
- **Comparativas y límites**: [How it differs](../../docs/concepts/comparison.md) · [Límites entre lo abierto y lo comercial](../../docs/concepts/open-vs-closed.md) ([中文](../../docs/zh/open-vs-closed.md))
- **Hardware y ecosistema**: [devices/](../../devices/) (SDK abierto para dispositivos de hardware) · [hardware-opensource/](../../hardware-opensource/) (PIN de voz DIY) · [plugin/](../../plugin/) (plugin de canal para OpenClaw)

</details>

## Apps oficiales y hardware

Todo lo que un desarrollador necesita para planificar y supervisar agentes en su propio ordenador está aquí con licencia MIT. Si prefieres apps oficiales firmadas, orquestación en la nube entre varios ordenadores, control remoto del escritorio, facturación gestionada de modelos o entrada de voz desde un dispositivo ponible:

- **[Nexting App](https://nexting.ai/download)** (iPhone, Android, Mac, Windows): apps oficiales firmadas con cuentas, sincronización gestionada, orquestación entre varios ordenadores y control remoto.

  <a href="https://nexting.ai/download"><img src="../../.github/assets/download/desktop.png" alt="Descargar para Mac y Windows" width="212" /></a> <a href="https://nexting.ai/ios"><img src="../../.github/assets/download/ios.png" alt="Descargar en el App Store" width="124" /></a> <a href="https://nexting.ai/android"><img src="../../.github/assets/download/android.png" alt="Descargar el APK de Android" width="124" /></a><br>Clientes de código abierto &nbsp; <a href="../../apps/ios/">iOS</a> · <a href="../../apps/android/">Android (experimental)</a> · <a href="../../apps/web/">Web</a>

- **[Nexting Ring](https://nexting.ai/ring)**: en desarrollo; habla con tu agente principal sin sacar el móvil.

## Contribuir y licencia

Las issues y los PR son bienvenidos: consulta [CONTRIBUTING.md](../../CONTRIBUTING.md) y [SECURITY.md](../../SECURITY.md).

[MIT License](../../LICENSE), Copyright Nexting AI, Inc. "Nexting" y sus iconos son marcas registradas ([NOTICE.md](../../NOTICE.md)). Todos los nombres de agentes y modelos de terceros pertenecen a sus respectivos propietarios.

> Algunos nombres de paquetes conservan el nombre en clave interno `pinclaw`; Nexting es la marca pública.
