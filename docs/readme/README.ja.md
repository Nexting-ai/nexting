<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="GitHub stars" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS と Linux" />
  <a href="https://nexting.ai"><img src="https://img.shields.io/badge/nexting.ai-E85D26?style=flat" alt="nexting.ai" /></a>
</p>

<p align="center">
  <sub><a href="../../README.md">English</a> · <a href="../../README.zh-CN.md">中文</a> · <strong>日本語</strong> · <a href="README.ko.md">한국어</a> · <a href="README.es.md">Español</a> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a> · <a href="README.pt.md">Português</a> · <a href="README.ru.md">Русский</a> · <a href="README.tr.md">Türkçe</a></sub>
</p>

<h2 align="center">いま動いている Agent に、リアルタイムのスケジューリングを。</h2>

<p align="center">
  オープンソース。あなたと同じように Agent をスケジュールする力を Agent に——各 Agent のリアルタイムなコンテキストを読み取り、その仕事をいちばんよく知る Agent にタスクを渡します。<br>
  スマホやリングからひと言で十分。認知負荷は小さく、注意は本当に大切なことへ。
</p>

<h3 align="center">
  <a href="#クイックスタート"><ins>クイックスタート</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai/download"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#暴走させない仕組み">ガードレール</a> ·
    <a href="#スマホで進捗確認と承認">スマホボード</a> ·
    <a href="#対応-agent">対応 Agent</a> ·
    <a href="../../docs/README.md">ドキュメント</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/agent-scheduling.png" alt="Nexting ではどの Agent からでも別の Agent に作業を依頼できます。スマホでの遠隔操作と Nexting Ring からの入力にも対応しています。" width="100%">
</p>

<details>
<summary>3 つの Agent が分担する様子を見る · 12 秒</summary>

![Claude Code が Codex に依頼 · Codex が slugify 関数とテストを作成 · Grok が変更内容をレビュー · Claude Code がテスト全 7 件の成功を確認](../../.github/assets/demo/agent-handoff.ja.gif)

[元のターミナル録画を見る（待ち時間は早送り）](../../.github/assets/demo/hand-over.gif)

</details>

## クイックスタート

Nexting は各 CLI のログイン情報を使ってローカルで動作します。Nexting アカウントは不要です。

**必要環境** · macOS または Linux · Node.js `^22.13.0 || >=24.0.0` · この例では Claude Code と Codex にログインしておきます。

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

テスト用の Git リポジトリで Claude Code の**新しい会話**を開き、次のように依頼します。

> 記事のタイトルを URL スラッグに変換する JavaScript 関数とテストを Codex に書いてもらってください。まず変更予定のファイルを一覧で示し、私が承認するまで編集しないでください。コミットは不要です。

ファイルの一覧を確認してから、Codex に作業の開始を伝えます。

<details>
<summary>インストールの詳細、他のクライアント、アンインストール</summary>

インストーラーはローカルの MCP サーバーをソースからビルドし、インストール済みの Claude Code と Codex に登録して、Nexting スキルを追加します。他のクライアントの設定やトラブル対処は[セットアップガイド](../../docs/getting-started/quickstart-scheduler.md)をご覧ください。

インストーラーが管理するファイルと登録情報を削除するには、インストール時と同じディレクトリで次のコマンドを実行します。

```sh
sh nexting/skills/nexting/install.sh --uninstall
```

</details>

## 暴走させない仕組み

- **依頼前**に、各 Agent の稼働状況、残りの利用枠、類似タスクでの実績を比較できます。
- **編集中**はファイルの競合を通知します。作業範囲や予算を超えると、承認を待つために一時停止します。
- **完了前**に別のモデルが読み取り専用でレビューし、依頼元の Agent が結果を確認できます。

[仕組み](../../docs/concepts/how-it-works.md) · [ベンチマーク](../../docs/reference/benchmarks.md) · [タスク計画](../../spec/pledge.md) · [ローカル制御](../../spec/local-door.md)

## スマホで進捗確認と承認

スマホやブラウザをペアリングすると、進捗の確認、承認、会話の再開ができます。Connect なら VPS なしでエンドツーエンド暗号化を利用できます。

[スマホを接続](../../docs/getting-started/connect-phone.md) · [中継サーバーを自分で運用](../../packages/relay/)

<a name="対応-agent-とプラットフォーム"></a>

## 対応 Agent

Nexting は CLI から Agent を起動でき、**既存の会話履歴を読み込んで前回の続きから作業を再開**することもできます。

![Claude Code](../../.github/assets/agents/claude-code.svg)
![Codex](../../.github/assets/agents/codex.svg)
![Grok Build](../../.github/assets/agents/grok-build.svg)
![OpenCode](../../.github/assets/agents/opencode.svg)
![Kimi Code](../../.github/assets/agents/kimi-code.svg)
![Cursor](../../.github/assets/agents/cursor.svg)
![Pi](../../.github/assets/agents/pi.svg)

**連携機能を開発中の Agent**

![Antigravity](../../.github/assets/agents/antigravity.svg)
![DeepSeek Harness](../../.github/assets/agents/deepseek-harness.svg)
![OpenClaw](../../.github/assets/agents/openclaw.svg)
![Hermes](../../.github/assets/agents/hermes.svg)

[Agent 別のセッション対応状況](../../docs/reference/compatibility.md#3-agent-engine-matrix-bridge--phone-sessions) · [ツール比較](../../docs/concepts/comparison.md)

<details>
<summary>対応プラットフォーム</summary>

- **デスクトップ** · macOS で検証済みです。Linux と Windows への対応は進行中です。
- **クライアント** · Web 版と iOS 版は自分でビルドできます。Android 版は実験段階です。

</details>

## リポジトリの構成

| 分野 | パス | 役割 |
| --- | --- | --- |
| **Agent エントリ（Skill + MCP）** | [skills/nexting/](../../skills/nexting/) · [packages/mcp/](../../packages/mcp/README.md) | Claude Code / Codex 向けの Skill とローカル MCP サーバー（`install` / `uninstall` に対応） |
| **スケジューラーコア** | [packages/harness/](../../packages/harness/README.md) | クォータ追跡、範囲／宣言チェック、ファイル衝突検出、独立レビュー、トークン台帳 |
| **ローカルブリッジとアダプター** | [packages/bridge/](../../packages/bridge/README.md) | ネイティブ CLI・ACP Agent のアダプターとローカル監視デーモン |
| **スマホ用トンネルとリレー** | [packages/connect/](../../packages/connect/README.md) · [packages/relay/](../../packages/relay/) · [packages/push/](../../packages/push/) | VPS 不要のトンネルブートストラップ、E2EE リレー、セルフホスト APNs ゲートウェイ（[Connect a Phone](../../docs/getting-started/connect-phone.md)） |
| **オープンなコンパニオンクライアント** | [apps/web/](../../apps/web/) · [apps/ios/](../../apps/ios/) · [apps/android/](../../apps/android/) | ブラウザ版ボードと自前ビルドのモバイルクライアント |

<details>
<summary>オープン仕様、ベンチマーク、オープン／クローズドの境界、ハードウェア・エコシステム関連モジュール</summary>

- **仕様とベンチマーク**：[spec/](../../spec/)（宣言とローカル制御の仕様）· [bench/](../../bench/)（再現可能なルーティング・ガードレールのベンチマーク）
- **比較と境界**：[How it differs](../../docs/concepts/comparison.md) · [オープンと商用の境界](../../docs/concepts/open-vs-closed.md)（[中文](../../docs/zh/open-vs-closed.md)）
- **ハードウェアとエコシステム**：[devices/](../../devices/)（オープンハードウェアのデバイス SDK）· [hardware-opensource/](../../hardware-opensource/)（DIY 音声 PIN）· [plugin/](../../plugin/)（OpenClaw チャンネルプラグイン）

</details>

## 公式アプリとハードウェア

個人の開発者が自分の PC で Agent をスケジューリング・監督するのに必要なものは、すべてここで MIT ライセンスで公開しています。署名済みの公式アプリ、複数 PC のクラウド連携、リモートデスクトップ操作、モデル利用料の一括管理、ウェアラブルでの音声入力が必要な場合は、こちらをどうぞ。

- **[Nexting App](https://nexting.ai/download)**（iPhone、Android、Mac、Windows）：アカウント、マネージド同期、複数 PC の連携、リモート操作を備えた署名済みの公式アプリ。

  <a href="https://nexting.ai/download"><img src="../../.github/assets/download/desktop.png" alt="Mac・Windows 版をダウンロード" width="212" /></a> <a href="https://nexting.ai/ios"><img src="../../.github/assets/download/ios.png" alt="App Store からダウンロード" width="124" /></a> <a href="https://nexting.ai/android"><img src="../../.github/assets/download/android.png" alt="Android APK をダウンロード" width="124" /></a><br>オープンソース版 &nbsp; <a href="../../apps/ios/">iOS</a> · <a href="../../apps/android/">Android（実験版）</a> · <a href="../../apps/web/">Web</a>

- **[Nexting Ring](https://nexting.ai/ring)**：開発中。スマホを取り出さずにメインの Agent と話せます。

## コントリビューションとライセンス

Issue や PR を歓迎します。[CONTRIBUTING.md](../../CONTRIBUTING.md) と [SECURITY.md](../../SECURITY.md) をご覧ください。

[MIT License](../../LICENSE)、Copyright Nexting AI, Inc.「Nexting」の名称とアイコンは商標です（[NOTICE.md](../../NOTICE.md)）。サードパーティの Agent 名・モデル名はそれぞれの所有者に帰属します。

> 一部のパッケージ名には社内コードネーム `pinclaw` が残っていますが、公開ブランドは Nexting です。
