<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="GitHub stars" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS 및 Linux" />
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
  <a href="#빠른-시작"><ins>빠른 시작</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai/download"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#통제를-유지하는-방법">가드레일</a> ·
    <a href="#휴대폰에서-진행-확인과-승인">휴대폰 보드</a> ·
    <a href="#지원-agent">지원 Agent</a> ·
    <a href="../../docs/README.md">문서</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/agent-scheduling.png" alt="Nexting에서는 어떤 Agent든 다른 Agent에 작업을 맡길 수 있습니다. 휴대폰 원격 제어와 Nexting Ring 입력도 지원합니다." width="100%">
</p>

<details>
<summary>Agent 세 개가 한 작업을 나누는 과정 · 12초</summary>

![Codex에 작업을 맡깁니다 · Codex가 slugify 함수와 테스트를 작성합니다 · Grok이 변경 사항을 검토합니다 · 테스트 7개가 모두 통과했습니다](../../.github/assets/demo/agent-handoff.ko.gif)

[원본 터미널 녹화 보기(대기 시간은 빠르게 재생)](../../.github/assets/demo/hand-over.gif)

</details>

## 빠른 시작

Nexting은 기존 CLI 로그인 정보를 사용해 로컬에서 실행됩니다. Nexting 계정은 필요하지 않습니다.

**필요 환경** · macOS 또는 Linux · Node.js `^22.13.0 || >=24.0.0` · 이 예제를 실행하려면 Claude Code와 Codex에 로그인하세요.

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

연습용 Git 저장소에서 Claude Code의 **새 대화**를 열고 아래와 같이 요청하세요.

> Codex에 글 제목을 URL 슬러그로 바꾸는 JavaScript 함수와 테스트를 작성하도록 맡겨 줘. 먼저 수정할 파일 목록을 보여 주고 내가 승인하면 편집을 시작해 줘. 커밋은 하지 마.

파일 목록을 검토한 뒤 Codex가 작업을 시작하도록 승인하세요.

<details>
<summary>설치 세부 정보, 다른 클라이언트 및 제거 방법</summary>

설치 스크립트는 소스에서 로컬 MCP 서버를 빌드하고, 이미 설치된 Claude Code와 Codex에 서버를 등록한 뒤 Nexting 스킬을 설치합니다. 다른 클라이언트 설정과 문제 해결 방법은 [설치 가이드](../../docs/getting-started/quickstart-scheduler.md)를 참고하세요.

설치 스크립트가 관리하는 파일과 등록 정보를 삭제하려면 설치 명령을 실행했던 디렉터리에서 아래 명령을 실행하세요.

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

</details>

## 통제를 유지하는 방법

- **작업을 맡기기 전**에 각 Agent의 작업 상태, 남은 할당량, 유사한 작업에서의 성과를 비교하세요.
- **편집 중**에 파일 충돌이 생기면 Nexting이 알려 줍니다. 정한 범위나 예산을 넘어가면 작업을 멈추고 승인을 기다립니다.
- **결과를 전달하기 전**에 다른 모델이 읽기 전용으로 검토할 수 있습니다. 작업을 맡긴 Agent가 결과를 확인합니다.

[작동 방식](../../docs/concepts/how-it-works.md) · [벤치마크](../../docs/reference/benchmarks.md) · [작업 계획](../../spec/pledge.md) · [로컬 제어](../../spec/local-door.md)

## 휴대폰에서 진행 확인과 승인

휴대폰이나 브라우저를 연결하면 진행 상황을 확인하고 요청을 승인하며 대화를 이어 갈 수 있습니다. Connect는 별도의 VPS 없이 종단 간 암호화를 지원합니다.

[휴대폰 연결](../../docs/getting-started/connect-phone.md) · [릴레이 직접 운영](../../packages/relay/)

<a name="지원-agent-및-플랫폼"></a>

## 지원 Agent

Nexting은 CLI로 Agent를 실행하거나 **기존 세션의 대화 기록을 읽고 이전 작업을 이어 갈 수 있습니다**.

![Claude Code](../../.github/assets/agents/claude-code.svg)
![Codex](../../.github/assets/agents/codex.svg)
![Grok Build](../../.github/assets/agents/grok-build.svg)
![OpenCode](../../.github/assets/agents/opencode.svg)
![Kimi Code](../../.github/assets/agents/kimi-code.svg)
![Cursor](../../.github/assets/agents/cursor.svg)
![Pi](../../.github/assets/agents/pi.svg)

**초기 연동 단계**

![Antigravity](../../.github/assets/agents/antigravity.svg)
![DeepSeek Harness](../../.github/assets/agents/deepseek-harness.svg)
![OpenClaw](../../.github/assets/agents/openclaw.svg)
![Hermes](../../.github/assets/agents/hermes.svg)

[Agent별 세션 지원 범위](../../docs/reference/compatibility.md#3-agent-engine-matrix-bridge--phone-sessions) · [도구 비교](../../docs/concepts/comparison.md)

<details>
<summary>지원 플랫폼</summary>

- **데스크톱** · macOS에서 검증했습니다. Linux와 Windows 지원은 개발 중입니다.
- **클라이언트** · 웹과 iOS 버전은 직접 빌드할 수 있습니다. Android 버전은 실험 단계입니다.

</details>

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

- **[Nexting App](https://nexting.ai/download)** (iPhone, Android, Mac, Windows): 계정, 관리형 동기화, 다중 컴퓨터 오케스트레이션, 원격 제어를 갖춘 서명된 공식 앱.

  <a href="https://nexting.ai/download"><img src="../../.github/assets/download/desktop.png" alt="Mac 및 Windows용 다운로드" width="212" /></a> <a href="https://nexting.ai/ios"><img src="../../.github/assets/download/ios.png" alt="App Store에서 다운로드" width="124" /></a> <a href="https://nexting.ai/android"><img src="../../.github/assets/download/android.png" alt="Android APK 다운로드" width="124" /></a><br>오픈 소스 클라이언트 &nbsp; <a href="../../apps/ios/">iOS</a> · <a href="../../apps/android/">Android (실험 버전)</a> · <a href="../../apps/web/">Web</a>

- **[Nexting Ring](https://nexting.ai/ring)**: 개발 중 — 휴대폰을 꺼내지 않고 메인 Agent와 대화할 수 있습니다.

## 기여 및 라이선스

Issue와 PR을 환영합니다. [CONTRIBUTING.md](../../CONTRIBUTING.md)와 [SECURITY.md](../../SECURITY.md)를 참고하세요.

[MIT License](../../LICENSE), Copyright Nexting AI, Inc. "Nexting" 이름과 아이콘은 상표입니다([NOTICE.md](../../NOTICE.md)). 모든 서드파티 Agent 및 모델 이름은 각 소유자에게 귀속됩니다.

> 일부 패키지 이름에는 내부 코드명 `pinclaw`가 남아 있으며, 공개 브랜드는 Nexting입니다.
