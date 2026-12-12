<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="GitHub stars" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS 및 Linux" />
  <img src="https://img.shields.io/badge/Claude%20Code-D97757?style=flat&amp;logo=claude&amp;logoColor=white" alt="Claude Code 지원" />
  <img src="https://img.shields.io/badge/Codex-10A37F?style=flat" alt="Codex 지원" />
  <img src="https://img.shields.io/badge/Cursor-000000?style=flat&amp;logo=cursor&amp;logoColor=white" alt="Cursor 지원" />
  <img src="https://img.shields.io/badge/Grok-000000?style=flat&amp;logo=x&amp;logoColor=white" alt="Grok 지원" />
  <a href="https://nexting.ai"><img src="https://img.shields.io/badge/nexting.ai-E85D26?style=flat" alt="nexting.ai" /></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="../../README.zh-CN.md">中文</a> · <a href="README.ja.md">日本語</a> · <strong>한국어</strong> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.pt.md">Português</a> · <a href="README.ru.md">Русский</a> · <a href="README.tr.md">Türkçe</a></sub>
</p>

<h2 align="center">지금 실행 중인 Agent를 위한 실시간 스케줄링.</h2>

<p align="center">
  오픈 소스. 여러분처럼 Agent를 스케줄링하는 능력을 Agent에게 — 각 Agent의 실시간 컨텍스트를 읽고, 그 일을 가장 잘 아는 Agent에게 작업을 맡깁니다.<br>
  휴대폰이나 링으로 한마디면 충분합니다. 인지 부하는 줄이고, 주의는 정말 중요한 일에.
</p>

<h3 align="center">
  <a href="#빠른-시작"><ins>빠른 시작</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#통제를-유지하는-방법">가드레일</a> ·
    <a href="#휴대폰에서-진행-확인과-승인">휴대폰 보드</a> ·
    <a href="#지원-agent-및-플랫폼">호환성</a> ·
    <a href="../../docs/README.md">문서</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/remote-control-agent-dark.png" alt="Nexting — 컴퓨터에서의 멀티 Agent 스케줄링, 휴대폰 제어, 웨어러블 입력" width="100%">
</p>

<details>
<summary>편집 없는 45초 Claude Code 터미널 녹화 보기</summary>
<p align="center">
  <img src="../../.github/assets/demo/hand-over.gif" alt="Claude Code 무편집 터미널 녹화: Codex에 작업을 넘기고, 작업 약속을 확인한 뒤, 다른 모델이 리뷰한 결과를 돌려받는 과정" width="100%">
</p>
<p align="center"><sub>실제 프로젝트에서 녹화(4분 대기 구간만 14배속): Codex가 파일 2개의 작업 범위를 밝히고 기능과 테스트를 구현하면, Grok Build가 읽기 전용으로 리뷰하고, Claude가 테스트 7/7 통과를 확인합니다.</sub></p>
</details>

---

코딩 Agent를 두 개 이상 구독하고 있다면, 매주 이런 불편을 겪고 있을 겁니다.

- **남아도는 쿼터**: 수요일이면 Claude는 한도에 걸리는데 Codex나 Grok은 아직 대부분 남아 있습니다. 터미널 사이에서 컨텍스트를 복사·붙여넣기하는 것도 금방 지칩니다.
- **병렬 작업 충돌**: 한 저장소에서 여러 Agent를 돌리면, 서로 어떤 파일을 건드리는지 아무도 모릅니다.
- **자리를 비울 수 없음**: 긴 작업은 5~10분이 걸리고, 잠깐 자리를 뜨면 승인 요청을 놓치거나 수정 방향이 어긋납니다.

**Nexting**은 오픈 소스 로컬 스케줄링 레이어입니다(MIT, **Nexting 계정 불필요 — 내 컴퓨터에서 내 CLI 로그인 그대로 실행**). 평소 쓰는 Agent에 설치하면 다음 기능이 생깁니다.

- **팀 쿼터와 실제 성과를 실시간으로**: 설치된 Agent, 각각의 5시간/주간 쿼터 잔량, 작업 중인지 여부, 작업 유형별 1회 통과율과 총비용을 확인할 수 있습니다. 모두 로컬에서 계산하며 추가 모델 호출은 없습니다.
- **범위가 정해진 위임과 교차 모델 리뷰**: 파일을 수정하기 전에 작업 Agent가 목표, 예상 소요 시간, 정확한 파일 목록을 밝힙니다. 파일 충돌은 자동으로 표시되고, 범위를 벗어나거나 예산을 넘는 수정은 승인할 때까지 일시 정지됩니다. 결과를 돌려주기 전에 다른 모델이 diff를 읽기 전용으로 리뷰합니다.
- **휴대폰 보드와 원격 승인**: 오픈 소스 모바일/웹 클라이언트를 종단 간 암호화로 페어링하면(VPS 불필요), 자리를 비워도 진행 상황을 실시간으로 보고 승인할 수 있습니다.

## 빠른 시작

**요구 사항**: macOS 또는 Linux · Node.js `^22.13.0 || >=24.0.0` · 본인 계정으로 로그인한 지원 코딩 Agent CLI 2개 이상(예: Claude Code와 Codex).

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

설치 스크립트는 로컬 MCP 서버를 빌드해 Claude Code와 Codex에 등록하고 Nexting Skill을 설치합니다(빌드된 CLI는 `nexting-mcp install` / `uninstall`도 지원하며, 제거하려면 `sh nexting/skills/nexting/install.sh --uninstall`을 실행하세요).

연습용 Git 프로젝트에서 Claude Code의 **새 대화**를 열고 순서대로 시도해 보세요. 두 번째 요청 후 파일 목록을 확인하고 계획을 승인하세요. 테스트가 끝나면 세 번째 요청을 보내세요.

- *“아직 쿼터가 남은 Agent는 누구야? Nexting에서 작업을 배정받은 Agent는 누구야?”*
- *“Codex에게 JavaScript로 slugify 함수와 node:test 테스트를 작성하게 해 줘. 먼저 변경할 파일 목록을 보여 주고 내 승인을 기다렸다가 작성해. 커밋은 하지 마.”*
- *“다른 모델에게 새 파일을 포함한 slugify 변경 사항을 읽기 전용으로 검토해 달라고 해 줘.”*
- *“다른 Agent에게 slugify에서 유니코드를 처리할 방안을 독립적으로 설계해 달라고 해 줘. 파일은 수정하지 말고 설계를 비교해 줘.”*

> 다른 MCP 클라이언트의 수동 설정과 프록시/콜드 스타트 문제 해결: [Scheduler Quickstart](../../docs/getting-started/quickstart-scheduler.md) ([中文](../../docs/zh/quickstart-scheduler.md)).

## 통제를 유지하는 방법

```text
나 ──► 메인 Agent (Claude Code / Codex / ...)
             │  nexting_status     실시간 쿼터, 작업 상태, 유형별 정확도
             │  nexting_dispatch   독립 작업 + 저장소 + 담당자 + 토큰 예산
             ▼
       로컬 스케줄러 (범위 검사, 파일 충돌 감지, 로컬 장부)
             │
    ┌────────┼─────────┐
    ▼        ▼         ▼
  Codex    Cursor    Grok Build …     각자 자기 로그인으로 로컬 실행
    │
    └─ 범위 선언 ► 구현 ► 독립 리뷰 ► 검증된 결과를 메인으로 반환
```

> **위임할 때와 직접 할 때:**
> 2분이면 끝나는 간단한 수정은 지금 쓰는 Agent에게 바로 맡기세요. 멀티 Agent 위임이 빛나는 건 **독립된 모듈, 병렬 작업 흐름, 여러 구독의 쿼터 분산, 독립적인 교차 모델 리뷰**입니다(가벼운 읽기 전용 조회는 자동으로 단일 단계 빠른 경로를 탑니다).
> 약속(pledge) 형식과 로컬 제어 소켓은 공개 사양입니다([spec/pledge.md](../../spec/pledge.md) · [spec/local-door.md](../../spec/local-door.md)). 자세한 내용은 [How it works](../../docs/concepts/how-it-works.md)와 [Benchmarks](../../docs/reference/benchmarks.md)를 참고하세요.

## 휴대폰에서 진행 확인과 승인

오픈 소스 모바일 또는 브라우저 클라이언트를 페어링하면, 터미널의 MCP가 작업을 배분하는 것과 **완전히 같은 로컬 장부**(`~/.nexting-harness/scheduler`)를 볼 수 있습니다. 어디서든 진행 상황을 확인하고, 승인 요청에 답하고, 세션을 이어 갈 수 있습니다.

- **VPS 불필요 (Connect 부트스트랩)**: 릴레이는 내 컴퓨터에서 실행되고, 가벼운 Cloudflare Worker(`packages/connect/`)가 고정 HTTPS 터널 URL을 제공합니다. 프롬프트, diff, 약속은 종단 간 암호화된 상태를 유지하며 부트스트랩 계층에서 복호화되지 않습니다. 재시작해도 다시 스캔할 필요 없이 재연결됩니다.
- **자체 호스팅 VPS / Tailscale**: `packages/relay/`를 내 Docker 호스트에서 실행하거나, `tailscale serve`로 비공개 노출해 제3자 개입 없이 운영할 수 있습니다.

설정 방법과 iOS/Android 빌드 안내: [Connect a Phone](../../docs/getting-started/connect-phone.md) ([中文](../../docs/zh/connect-phone.md)).

## 지원 Agent 및 플랫폼

| 영역 | 상태 | 세부 정보 |
| --- | --- | --- |
| **코딩 Agent** | **지원** | Claude Code, Codex, Cursor, Grok Build, OpenCode, Kimi Code, Pi |
| **기타 ACP / CLI Agent** | **탐지 지원 / 진행 중** | Antigravity, Hermes, OpenClaw, DeepSeek Harness 및 ACP 호환 Agent 전반 |
| **데스크톱 및 스케줄러** | **macOS 검증 완료** | Linux와 Windows 지원 진행 중 |
| **컴패니언 클라이언트** | **Web 및 iOS 빌드 가능** | 브라우저 클라이언트와 직접 빌드하는 iOS 클라이언트, Android 클라이언트는 실험 단계 |

엔진별 상세 검증 근거와 남은 검증 항목은 [Compatibility Matrix](../../docs/reference/compatibility.md)를 참고하세요. `agent-cast`, Orca, T3 Code, Autoloop과의 차이는 [How it differs](../../docs/concepts/comparison.md)에 정리되어 있습니다.

## 저장소 구성

| 영역 | 경로 | 역할 |
| --- | --- | --- |
| **Agent 진입점 (Skill + MCP)** | [skills/nexting/](../../skills/nexting/) · [packages/mcp/](../../packages/mcp/README.md) | Claude Code / Codex용 Skill과 로컬 MCP 서버(`install` / `uninstall` 지원) |
| **스케줄러 코어** | [packages/harness/](../../packages/harness/README.md) | 쿼터 추적, 범위/약속 검사, 파일 충돌 감지, 독립 리뷰, 토큰 장부 |
| **로컬 브리지 및 어댑터** | [packages/bridge/](../../packages/bridge/README.md) | 네이티브 CLI 및 ACP Agent 어댑터와 로컬 감독 데몬 |
| **휴대폰 터널 및 릴레이** | [packages/connect/](../../packages/connect/README.md) · [packages/relay/](../../packages/relay/) · [packages/push/](../../packages/push/) | VPS 없는 터널 부트스트랩, E2EE 릴레이, 자체 호스팅 APNs 게이트웨이([Connect a Phone](../../docs/getting-started/connect-phone.md)) |
| **오픈 컴패니언 클라이언트** | [apps/web/](../../apps/web/) · [apps/ios/](../../apps/ios/) · [apps/android/](../../apps/android/) | 브라우저 보드와 직접 빌드하는 모바일 클라이언트 |

<details>
<summary>공개 사양, 벤치마크, 오픈/클로즈드 경계, 하드웨어·생태계 모듈</summary>

- **사양 및 벤치마크**: [spec/](../../spec/)(약속 및 로컬 제어 사양) · [bench/](../../bench/)(재현 가능한 라우팅·가드레일 벤치마크)
- **비교 및 경계**: [How it differs](../../docs/concepts/comparison.md) · [오픈 소스와 상용의 경계](../../docs/concepts/open-vs-closed.md) ([中文](../../docs/zh/open-vs-closed.md))
- **하드웨어 및 생태계**: [devices/](../../devices/)(오픈 하드웨어 디바이스 SDK) · [hardware-opensource/](../../hardware-opensource/)(DIY 음성 PIN) · [plugin/](../../plugin/)(OpenClaw 채널 플러그인)

</details>

## 공식 앱과 하드웨어

개발자 한 명이 자기 컴퓨터에서 Agent를 스케줄링하고 감독하는 데 필요한 모든 것은 이곳에 MIT 라이선스로 공개되어 있습니다. 서명된 공식 앱, 여러 컴퓨터의 클라우드 오케스트레이션, 원격 데스크톱 제어, 모델 요금 통합 관리, 웨어러블 음성 입력이 필요하다면:

- **[Nexting App](https://nexting.ai)** (iPhone, Android, Mac, Windows): 계정, 관리형 동기화, 다중 컴퓨터 오케스트레이션, 원격 제어를 갖춘 서명된 공식 앱.
- **[Nexting Ring](https://nexting.ai/ring)**: 개발 중 — 휴대폰을 꺼내지 않고 메인 Agent와 대화할 수 있습니다.

## 기여 및 라이선스

Issue와 PR을 환영합니다. [CONTRIBUTING.md](../../CONTRIBUTING.md)와 [SECURITY.md](../../SECURITY.md)를 참고하세요.

[MIT License](../../LICENSE), Copyright Nexting AI, Inc. "Nexting" 이름과 아이콘은 상표입니다([NOTICE.md](../../NOTICE.md)). 모든 서드파티 Agent 및 모델 이름은 각 소유자에게 귀속됩니다.

> 일부 패키지 이름에는 내부 코드명 `pinclaw`가 남아 있으며, 공개 브랜드는 Nexting입니다.
