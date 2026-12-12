<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="Estrellas en GitHub" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="Licencia: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS y Linux" />
  <img src="https://img.shields.io/badge/Claude%20Code-D97757?style=flat&amp;logo=claude&amp;logoColor=white" alt="Funciona con Claude Code" />
  <img src="https://img.shields.io/badge/Codex-10A37F?style=flat" alt="Funciona con Codex" />
  <img src="https://img.shields.io/badge/Cursor-000000?style=flat&amp;logo=cursor&amp;logoColor=white" alt="Funciona con Cursor" />
  <img src="https://img.shields.io/badge/Grok-000000?style=flat&amp;logo=x&amp;logoColor=white" alt="Funciona con Grok" />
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
  <a href="#inicio-rápido"><ins>Inicio rápido</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#cómo-se-mantiene-bajo-control">Salvaguardas</a> ·
    <a href="#sigue-y-aprueba-desde-el-móvil">Panel móvil</a> ·
    <a href="#agentes-y-plataformas-compatibles">Compatibilidad</a> ·
    <a href="../../docs/README.md">Documentación</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/remote-control-agent-dark.png" alt="Nexting — planificación multiagente en tu ordenador, control desde el móvil y entrada desde dispositivos ponibles" width="100%">
</p>

<details>
<summary>Ver la grabación de terminal de Claude Code, 45 segundos sin editar</summary>
<p align="center">
  <img src="../../.github/assets/demo/hand-over.gif" alt="Grabación sin editar de la terminal en Claude Code: delegar trabajo en Codex, revisar su compromiso y recibir un resultado revisado por otro modelo" width="100%">
</p>
<p align="center"><sub>Grabado en un proyecto real (la espera de 4 minutos se aceleró 14×): Codex declara un alcance de 2 archivos, implementa la funcionalidad y las pruebas, Grok Build revisa en modo solo lectura y Claude verifica que pasan las 7/7 pruebas.</sub></p>
</details>

---

Si pagas por más de un agente de programación, probablemente te topes cada semana con los mismos tres problemas:

- **Cuota desaprovechada**: Claude llega a su límite el miércoles mientras a Codex o Grok les queda casi toda su ventana, y copiar y pegar contexto entre terminales cansa enseguida.
- **Ediciones en paralelo que chocan**: Si ejecutas varios agentes en el mismo repositorio, ninguno sabe qué archivos están tocando los demás.
- **Atado al escritorio**: Las tareas largas duran entre 5 y 10 minutos, y si te alejas te pierdes una aprobación o dejas que una edición se desvíe.

**Nexting** es una capa de planificación local de código abierto (MIT, **sin cuenta de Nexting: se ejecuta en tu propia máquina con tus propios inicios de sesión de CLI**). Instálalo en el agente con el que ya trabajas y obtendrás:

- **Cuota del equipo y rendimiento real en vivo**: Consulta qué agentes están instalados, cuánta cuota de 5 horas/semanal le queda a cada uno, quién está ocupado y la tasa de acierto a la primera y el coste total de cada agente por tipo de tarea. Todo se calcula localmente, sin llamadas extra a modelos.
- **Delegación con alcance definido y revisión entre modelos**: Antes de editar un archivo, el agente que hace el trabajo declara su objetivo, el tiempo estimado y la lista exacta de archivos. Los conflictos entre archivos se marcan automáticamente; las ediciones fuera de alcance o por encima del presupuesto se pausan hasta que las apruebes, y otro modelo revisa el diff en modo solo lectura antes de devolver el resultado.
- **Panel móvil y aprobaciones remotas**: Empareja el cliente móvil o web de código abierto con cifrado de extremo a extremo (sin necesidad de VPS) para seguir el progreso en vivo y aprobar pasos lejos del escritorio.

## Inicio rápido

**Requisitos**: macOS o Linux · Node.js `^22.13.0 || >=24.0.0` · al menos dos CLI de agentes de programación compatibles con sesión iniciada en tus propias cuentas (p. ej., Claude Code y Codex).

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

El instalador compila el servidor MCP local, lo registra en Claude Code y Codex e instala la Skill de Nexting (la CLI compilada también admite `nexting-mcp install` / `uninstall`; para desinstalar, ejecuta `sh nexting/skills/nexting/install.sh --uninstall`).

Abre una **conversación nueva** en Claude Code en un proyecto Git de prueba. Tras la segunda petición, revisa los archivos previstos, confirma el plan y espera a que terminen las pruebas antes de continuar.

- *“¿Qué agentes tienen cuota disponible? ¿Quién tiene tareas asignadas por Nexting?”*
- *“Pide a Codex una función slugify en JavaScript con pruebas en node:test. Muéstrame primero los archivos previstos y espera mi aprobación antes de escribir. No hagas commit.”*
- *“Pide a otro modelo que revise los cambios de slugify, incluidos los archivos nuevos, sin hacer modificaciones.”*
- *“Pide a otro agente un plan independiente para admitir Unicode en slugify. Compara los diseños sin editar archivos.”*

> Configuración manual para otros clientes MCP y solución de problemas de proxy o arranque en frío: [Scheduler Quickstart](../../docs/getting-started/quickstart-scheduler.md) ([中文](../../docs/zh/quickstart-scheduler.md)).

## Cómo se mantiene bajo control

```text
tú ──► tu agente principal (Claude Code / Codex / ...)
             │  nexting_status     cuota en vivo, estado de ocupación, acierto por tipo
             │  nexting_dispatch   tarea autocontenida + repo + responsable + presupuesto de tokens
             ▼
       planificador local (comprobación de alcance, detección de conflictos, registro local)
             │
    ┌────────┼─────────┐
    ▼        ▼         ▼
  Codex    Cursor    Grok Build …     cada uno se ejecuta en local con su propia sesión
    │
    └─ declara alcance ► implementa ► revisión independiente ► resultado verificado al principal
```

> **Cuándo delegar y cuándo hacerlo directamente:**
> Para un cambio rápido de 2 minutos, deja que tu agente activo se encargue. La delegación multiagente brilla en **módulos autocontenidos, líneas de trabajo en paralelo, reparto de cuota entre varias suscripciones y revisiones independientes con otro modelo** (las consultas ligeras de solo lectura usan automáticamente una ruta rápida de un solo paso).
> El formato de compromiso (pledge) y el socket de control local son especificaciones abiertas ([spec/pledge.md](../../spec/pledge.md) · [spec/local-door.md](../../spec/local-door.md)). Consulta [How it works](../../docs/concepts/how-it-works.md) y [Benchmarks](../../docs/reference/benchmarks.md) para más detalles.

## Sigue y aprueba desde el móvil

Empareja el cliente móvil o de navegador de código abierto para ver **exactamente el mismo registro local** (`~/.nexting-harness/scheduler`) que usa el MCP de tu terminal al repartir tareas: consulta el progreso, responde a las aprobaciones y continúa sesiones desde cualquier lugar.

- **Sin VPS (arranque con Connect)**: El relay se ejecuta en tu propio ordenador y un Cloudflare Worker ligero (`packages/connect/`) proporciona una URL de túnel HTTPS estable. Los prompts, diffs y compromisos permanecen cifrados de extremo a extremo y nunca se descifran en la capa de arranque; se reconecta tras reinicios sin volver a escanear.
- **VPS propio / Tailscale**: Ejecuta `packages/relay/` en tu propio host de Docker o publícalo de forma privada con `tailscale serve`, sin ningún tercero de por medio.

Pasos de configuración e instrucciones de compilación para iOS/Android: [Connect a Phone](../../docs/getting-started/connect-phone.md) ([中文](../../docs/zh/connect-phone.md)).

## Agentes y plataformas compatibles

| Área | Estado | Detalles |
| --- | --- | --- |
| **Agentes de programación** | **Compatibles** | Claude Code, Codex, Cursor, Grok Build, OpenCode, Kimi Code, Pi |
| **Otros agentes ACP / CLI** | **Detección / en curso** | Antigravity, Hermes, OpenClaw, DeepSeek Harness y cualquier agente compatible con ACP |
| **Escritorio y planificador** | **Verificado en macOS** | Compatibilidad con Linux y Windows en curso |
| **Clientes complementarios** | **Web e iOS compilables** | Cliente de navegador y cliente iOS de compilación propia; el cliente Android es experimental |

Para ver la verificación detallada de cada motor y los puntos de validación pendientes, consulta la [Compatibility Matrix](../../docs/reference/compatibility.md). Para saber en qué se diferencia Nexting de `agent-cast`, Orca, T3 Code y Autoloop, consulta [How it differs](../../docs/concepts/comparison.md).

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

- **[Nexting App](https://nexting.ai)** (iPhone, Android, Mac, Windows): apps oficiales firmadas con cuentas, sincronización gestionada, orquestación entre varios ordenadores y control remoto.
- **[Nexting Ring](https://nexting.ai/ring)**: en desarrollo; habla con tu agente principal sin sacar el móvil.

## Contribuir y licencia

Las issues y los PR son bienvenidos: consulta [CONTRIBUTING.md](../../CONTRIBUTING.md) y [SECURITY.md](../../SECURITY.md).

[MIT License](../../LICENSE), Copyright Nexting AI, Inc. "Nexting" y sus iconos son marcas registradas ([NOTICE.md](../../NOTICE.md)). Todos los nombres de agentes y modelos de terceros pertenecen a sus respectivos propietarios.

> Algunos nombres de paquetes conservan el nombre en clave interno `pinclaw`; Nexting es la marca pública.
