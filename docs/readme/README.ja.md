<h1 align="center">
  <a href="https://nexting.ai"><img src="../../.github/assets/nexting-logo.png" alt="Nexting" width="48" valign="middle" /></a> Nexting
</h1>

<p align="center">
  <a href="https://github.com/Nexting-ai/nexting"><img src="https://img.shields.io/github/stars/Nexting-ai/nexting?style=flat&amp;label=%E2%98%85&amp;color=E85D26" alt="GitHub stars" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-3DA639?style=flat" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.13%2B%20%2822.x%29%20%7C%2024%2B-5FA04E?style=flat&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js ^22.13.0 || >=24.0.0" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-4493F8?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS と Linux" />
  <img src="https://img.shields.io/badge/Claude%20Code-D97757?style=flat&amp;logo=claude&amp;logoColor=white" alt="Claude Code に対応" />
  <img src="https://img.shields.io/badge/Codex-10A37F?style=flat" alt="Codex に対応" />
  <img src="https://img.shields.io/badge/Cursor-000000?style=flat&amp;logo=cursor&amp;logoColor=white" alt="Cursor に対応" />
  <img src="https://img.shields.io/badge/Grok-000000?style=flat&amp;logo=x&amp;logoColor=white" alt="Grok に対応" />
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
  <a href="#クイックスタート"><ins>クイックスタート</ins></a> &nbsp;·&nbsp; <a href="https://nexting.ai"><ins>Nexting App →</ins></a>
</h3>

<p align="center">
  <sub>
    <a href="#暴走させない仕組み">ガードレール</a> ·
    <a href="#スマホで進捗確認と承認">スマホボード</a> ·
    <a href="#対応-agent-とプラットフォーム">対応状況</a> ·
    <a href="../../docs/README.md">ドキュメント</a>
  </sub>
</p>

<p align="center">
  <img src="../../.github/assets/remote-control-agent-dark.png" alt="Nexting — PC 上のマルチ Agent スケジューリング、スマホからの操作、ウェアラブル入力" width="100%">
</p>

<details>
<summary>無編集・45 秒の Claude Code ターミナル録画を見る</summary>
<p align="center">
  <img src="../../.github/assets/demo/hand-over.gif" alt="Claude Code の無編集ターミナル録画：作業を Codex に渡し、その宣言内容を確認し、別モデルのレビュー済み結果を受け取る" width="100%">
</p>
<p align="center"><sub>実際のプロジェクトで録画（4 分間の待ち時間のみ 14 倍速）：Codex が 2 ファイルの作業範囲を宣言して機能とテストを実装し、Grok Build が読み取り専用でレビュー、Claude が 7/7 のテスト合格を確認します。</sub></p>
</details>

---

複数のコーディング Agent に課金しているなら、毎週こんな摩擦にぶつかっているはずです。

- **クォータが余る**：水曜には Claude が上限に達するのに、Codex や Grok の枠はまだたっぷり残っている。ターミナル間でコンテキストをコピペするのもすぐ面倒になる。
- **並行作業が衝突する**：1 つのリポジトリで複数の Agent を走らせても、互いにどのファイルを触っているか分からない。
- **デスクから離れられない**：長いタスクは 5〜10 分かかり、席を外すと承認待ちを見逃したり、編集が意図からずれたりする。

**Nexting** はオープンソースのローカルスケジューリングレイヤーです（MIT、**Nexting アカウント不要。自分のマシンで、自分の CLI ログインのまま動きます**）。普段使っている Agent にインストールするだけで、次の機能が加わります。

- **チームのクォータと実績をリアルタイムに**：インストール済みの Agent、それぞれの 5 時間／週次クォータの残量、稼働中かどうか、タスク種別ごとの一発合格率と総コストを確認できます。すべてローカルで計算し、追加のモデル呼び出しはゼロです。
- **範囲を決めて委任し、別モデルでレビュー**：ファイルを編集する前に、作業担当の Agent が目的・所要時間の見込み・対象ファイルの一覧を宣言します。ファイルの衝突は自動で検出され、範囲外や予算超過の編集はあなたの承認まで一時停止。返却前には別のモデルが diff を読み取り専用でレビューします。
- **スマホボードとリモート承認**：オープンソースのモバイル／Web クライアントをエンドツーエンド暗号化でペアリング（VPS 不要）。席を離れていても進捗をリアルタイムで確認し、承認を出せます。

## クイックスタート

**必要環境**：macOS または Linux · Node.js `^22.13.0 || >=24.0.0` · 自分のアカウントでサインイン済みの対応コーディング Agent CLI を 2 つ以上（例：Claude Code と Codex）。

```sh
git clone --depth 1 https://github.com/Nexting-ai/nexting.git
sh nexting/skills/nexting/install.sh
```

インストーラーはローカル MCP サーバーをビルドし、Claude Code と Codex に登録して、Nexting の Skill をインストールします（ビルド済み CLI は `nexting-mcp install` / `uninstall` にも対応。アンインストールするには `sh nexting/skills/nexting/install.sh --uninstall` を実行）。

練習用の Git プロジェクトで Claude Code の**新しい会話**を開き、順番に試してください。2 番目の依頼の後でファイル一覧を確認し、計画を承認します。テストが終わってから 3 番目に進んでください。

- *「まだクォータが残っている Agent はどれ？ Nexting からタスクを割り当てられているのは誰？」*
- *「Codex に JavaScript で slugify 関数と node:test のテストを書いてもらって。先に変更予定のファイルを見せて、私の承認を待ってから書き始めて。コミットはしないで。」*
- *「新規ファイルを含む slugify の変更を、別のモデルに読み取り専用でレビューしてもらって。」*
- *「別の Agent に slugify で Unicode を扱う設計案を独立に考えてもらって。ファイルは編集せず、案を比較して。」*

> ほかの MCP クライアントの手動セットアップや、プロキシ／コールドスタートのトラブルシューティング：[Scheduler Quickstart](../../docs/getting-started/quickstart-scheduler.md)（[中文](../../docs/zh/quickstart-scheduler.md)）。

## 暴走させない仕組み

```text
あなた ──► メインの Agent（Claude Code / Codex / ...）
             │  nexting_status     残りクォータ、稼働状態、種別ごとの正確さ
             │  nexting_dispatch   独立したタスク + リポジトリ + 担当 + トークン予算
             ▼
       ローカルスケジューラー（範囲チェック、ファイル衝突検出、ローカル台帳）
             │
    ┌────────┼─────────┐
    ▼        ▼         ▼
  Codex    Cursor    Grok Build …     それぞれ自分のログインでローカル実行
    │
    └─ 範囲を宣言 ► 実装 ► 独立レビュー ► 検証済みの結果をメインへ返却
```

> **委任すべきか、直接やるべきか：**
> 2 分で終わる小さな修正なら、今使っている Agent にそのまま任せましょう。マルチ Agent への委任が真価を発揮するのは、**独立したモジュール、並行する作業ライン、複数サブスクリプションのクォータ配分、別モデルによる独立レビュー**です（軽い読み取り専用の調査は自動的に 1 ステップの高速パスで処理されます）。
> 宣言（pledge）フォーマットとローカル制御ソケットはオープンな仕様です（[spec/pledge.md](../../spec/pledge.md) · [spec/local-door.md](../../spec/local-door.md)）。詳しくは [How it works](../../docs/concepts/how-it-works.md) と [Benchmarks](../../docs/reference/benchmarks.md) を参照してください。

## スマホで進捗確認と承認

オープンソースのモバイル／ブラウザクライアントをペアリングすると、ターミナルの MCP が書き込むのと**まったく同じローカル台帳**（`~/.nexting-harness/scheduler`）を閲覧できます。どこからでも進捗を確認し、承認に答え、セッションを続けられます。

- **VPS 不要（Connect ブートストラップ）**：リレーは自分の PC 上で動き、軽量な Cloudflare Worker（`packages/connect/`）が安定した HTTPS トンネル URL を提供します。プロンプト、diff、宣言はエンドツーエンドで暗号化されたままで、ブートストラップ層で復号されることはありません。再起動後も再スキャンなしで再接続します。
- **セルフホスト VPS / Tailscale**：`packages/relay/` を自分の Docker ホストで動かすか、`tailscale serve` でプライベートに公開できます。第三者は一切関与しません。

セットアップ手順と iOS/Android のビルド方法：[Connect a Phone](../../docs/getting-started/connect-phone.md)（[中文](../../docs/zh/connect-phone.md)）。

## 対応 Agent とプラットフォーム

| 分野 | 状態 | 詳細 |
| --- | --- | --- |
| **コーディング Agent** | **対応済み** | Claude Code、Codex、Cursor、Grok Build、OpenCode、Kimi Code、Pi |
| **その他の ACP / CLI Agent** | **検出対応 / 開発中** | Antigravity、Hermes、OpenClaw、DeepSeek Harness、および ACP 互換の任意の Agent |
| **デスクトップとスケジューラー** | **macOS で検証済み** | Linux と Windows は対応中 |
| **コンパニオンクライアント** | **Web と iOS はビルド可能** | ブラウザクライアントと自前ビルドの iOS クライアント。Android クライアントは実験段階 |

エンジンごとの詳しい検証結果と未完了の検証項目は [Compatibility Matrix](../../docs/reference/compatibility.md) を参照してください。`agent-cast`、Orca、T3 Code、Autoloop との違いは [How it differs](../../docs/concepts/comparison.md) にまとめています。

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

- **[Nexting App](https://nexting.ai)**（iPhone、Android、Mac、Windows）：アカウント、マネージド同期、複数 PC の連携、リモート操作を備えた署名済みの公式アプリ。
- **[Nexting Ring](https://nexting.ai/ring)**：開発中。スマホを取り出さずにメインの Agent と話せます。

## コントリビューションとライセンス

Issue や PR を歓迎します。[CONTRIBUTING.md](../../CONTRIBUTING.md) と [SECURITY.md](../../SECURITY.md) をご覧ください。

[MIT License](../../LICENSE)、Copyright Nexting AI, Inc.「Nexting」の名称とアイコンは商標です（[NOTICE.md](../../NOTICE.md)）。サードパーティの Agent 名・モデル名はそれぞれの所有者に帰属します。

> 一部のパッケージ名には社内コードネーム `pinclaw` が残っていますが、公開ブランドは Nexting です。
