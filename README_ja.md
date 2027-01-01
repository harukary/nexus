# HARUKARY Nexus

<img src="branding/nexus-icon.svg" alt="Nexus" width="96" />

**A meta-harness for Codex, Claude Code, Antigravity, and OpenCode.**

[![CI](https://github.com/harukary/nexus/actions/workflows/ci.yml/badge.svg)](https://github.com/harukary/nexus/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/harukary/nexus?label=release)](https://github.com/harukary/nexus/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md) · [Webサイト](https://nexus.harukary.com) · [ドキュメント](docs/README.md) · [リリース](https://github.com/harukary/nexus/releases) · [Discussions](https://github.com/harukary/nexus/discussions) · HARUKARY Nexus（以下、Nexus）

Nexus は既存のコーディングエージェントを置き換えず、その外側に共通の運用レイヤーを追加します。各バックエンド固有の実行方式を保ったまま、会話・共通指示と Skills・ツール・タスク・承認・イベント・ログをまとめて管理します。

<table>
  <tr>
    <td align="center"><img src="docs/assets/screenshots/approval.png" alt="スマホからコマンドの実行を承認・拒否" width="240" /></td>
    <td align="center"><img src="docs/assets/screenshots/projects.png" alt="Claude Code・Codex などの Project と Thread を一覧管理" width="240" /></td>
    <td align="center"><img src="docs/assets/screenshots/providers.png" alt="各プロバイダーの残り利用枠とリセット時刻を確認" width="240" /></td>
  </tr>
</table>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg" />
  <img src="docs/assets/architecture-light.svg" alt="Nexusの構成図: Desktop・Mobile・CLIがNexus（Sessions &amp; Context、Skills &amp; Tools、Tasks &amp; Approvals、Events &amp; Operations）とBackend adaptersを介してCodex・Claude Code・Antigravity・OpenCodeへ接続する。" width="800" />
</picture>

Nexus 自体は LLM を提供しません。モデルの利用資格、課金、認証、権限は各バックエンドの規約と設定に従います。

セルフホスト利用は Nexus アカウント不要で無料です。通知向けの任意の有料クラウドサービス **Nexus Connect** は [App Store](https://apps.apple.com/app/id6842094244)・[Google Play](https://play.google.com/store/apps/details?id=com.harukary.nexus) アプリ内で提供中です（EEA・英国では提供していません）。詳細は <https://nexus.harukary.com> を参照してください。

## なぜ Nexus か

多くのマルチエージェント UI がチャット画面の並列表示を中心にする中、Nexus は **エージェントの外側にある共通の運用レイヤー** にフォーカスしています。

- **Context と Skills を一度だけ管理**: 共通指示とオン/オフ可能な Skills を一元管理し、Codex・Claude Code・Antigravity・OpenCode へ同期配信します。
- **状態は CLI の外側に永続化**: Thread・承認・タスク・スケジュール・イベント・ログを Nexus 独自の SQLite に保持するため、特定のバックエンドセッションに縛られません。
- **Goal とバックグラウンド継続**: 目的を永続化し、バックグラウンド処理の完了を受けて自動的に継続できます（対応範囲は[バックエンド運用契約](docs/backend-harness-contract.md)を参照）。
- **制御された拡張ツール（任意）**: Thread ごとのブラウザ操作、macOS デスクトップ操作、QA 端末操作を個別にオン/オフして使えます。
- **独立した認証ディレクトリ**: `~/.nexus/` 配下に専用の設定ディレクトリを持つため、普段使っている各 CLI の個人環境を壊しません。

## 主な機能

- **バックエンド**: Codex、Claude Code、Antigravity、OpenCode を1か所から扱う。
- **共通 Context と Skills**: 共通の指示と Skills を一元管理し、各バックエンドへ配信する。Skill ごとに有効・無効を切り替えられる。
- **会話とタスク**: セッション、承認、タスク、スケジュール、イベント、ログをバックエンドの外側で永続管理する。
- **Goal と委譲**: 目的を永続化し、バックグラウンド作業の完了を受けて継続する。バックエンドごとの対応範囲は[バックエンド運用契約](docs/backend-harness-contract.md)を参照。
- **クライアント**: Desktop・Mobile・CLI が同じ Daemon と Thread を共有する。
- **拡張ツール（任意）**: ブラウザ、コンピューター、モバイル端末の操作。
- **自己管理**: Nexus 自身の設定変更やソース変更をエージェントに依頼できる。

## 必要環境

- Git、Node.js 22.13 以降、pnpm 10 以降。リリースパッケージはビルドに使われた Node.js メジャーバージョン（現在は 26）でのみ動作し、Git は不要
- 対応バックエンド CLI のうち少なくとも1つ
- リリースパッケージ（Apple Silicon）および常駐サービス（launchd）は macOS。ソースからの前景起動は macOS または Linux
- リリースインストーラーの検証に GitHub CLI（`gh`）

初回セットアップでは、インストール済みの CLI を Codex、Claude Code、OpenCode、Antigravity の順に検出します。

## インストール

### リリースパッケージ（macOS / Apple Silicon）

いちばん簡単なのは Nexus Desktop からの導入です。[アプリ](https://github.com/harukary/nexus/releases/latest)を入れて Settings → Connections の **Set up this Mac** を使うと、必要な環境を確認して Host を導入し、そのまま接続します。

Terminal から導入する場合:

最新の[リリース](https://github.com/harukary/nexus/releases/latest)からインストーラー（`runtime-package.mjs`）を取得し、対応する Node.js メジャーバージョンと pnpm で実行します。インストーラーは Host を取得し、依存パッケージをそれぞれのライセンスのもとで npm レジストリから導入します。

```bash
gh release download vX.Y.Z -R harukary/nexus -p runtime-package.mjs
gh release verify-asset vX.Y.Z runtime-package.mjs -R harukary/nexus
node runtime-package.mjs install "$HOME/.nexus" --start true
```

最初の2つのコマンド（GitHub CLI）で指定リリースのインストーラーを取得し、署名付き attestation を検証します（`vX.Y.Z` を対象バージョンに置き換えてください）。インストーラー自体は最新の安定版を導入します。

Host マシンで `nexusctl config set server.allowRemoteUpdate true` を実行して再起動すると、Desktop・Mobile クライアントから更新できます（初期設定はオフ）。

### ソースから常駐サービスとして導入

```bash
git clone https://github.com/harukary/nexus.git ~/workspace/nexus
cd ~/workspace/nexus
bash scripts/install.sh --start true
```

インストーラーは設定、checkout から分離された稼働用リリース、Context、CLI リンクを作成し、launchd サービスを起動します。この方式ではリモート更新は無効です。ローカルで更新・移行する前に既存の常駐サービスを停止してください。サーバーの起動成功とバックエンドの認証済み状態は別です。

### ソースから前景起動

```bash
git clone https://github.com/harukary/nexus.git
cd nexus
pnpm install --frozen-lockfile
pnpm run setup
```

`pnpm run setup` は初回実行時に `~/.nexus/.env`、`~/.nexus/.env.secret`、`~/.nexus/config.jsonc` を作成します。秘密値は `.env.secret` に保存され、既存設定は上書きされず標準出力にも表示されません。別の場所を使う場合は `NEXUS_HOME` を指定します。

## セットアップ

### 1. バックエンドを認証

Nexus 専用の認証ディレクトリを使ってログインします。既定の Codex の場合:

```bash
CODEX_HOME="$HOME/.nexus/.codex" codex login
```

- Claude Code: `CLAUDE_CONFIG_DIR="$HOME/.nexus/.claude" claude auth login`
- OpenCode（`@opencode/cli` v2）: `OPENCODE_CONFIG="$HOME/.nexus/.config/opencode/opencode.jsonc" opencode auth login`

既定バックエンドの変更は `./bin/nexusctl config set backends.default claude`、別バックエンドの有効化は `backends.<name>.enabled` を `true` に設定します。Codex・Claude の既定モデルはアプリのプロバイダ詳細（「Default model」）または `backends.<name>.model` で指定します（Thread ごとの指定が優先）。

稼働中のホストでは `nexusctl backends status` で各 CLI の導入・有効化状態を確認できます。未導入 CLI は `nexusctl backends install --backend claude --apply` で公式インストーラーから導入し、`nexusctl backends enable --backend claude --apply` で有効化します。更新は各 CLI 自身の更新コマンドに委譲されます。

Antigravity は初期設定で無効です。ACP 権限（`./bin/nexusctl backends permissions --backend antigravity`）を確認したうえで `./bin/nexusctl config set backends.antigravity.enabled true` を実行し、ホスト上で `agy acp --gemini-dir "<nexusHome>/.gemini" --login` により認証してください。MCP サーバーは `${NEXUS_CONTEXT_HOME}/user/config/antigravity/mcp_config.json` に定義できます。ターミナル Sandbox は全ツールのファイル操作を隔離するものではありません。詳細は[バックエンド運用契約](docs/backend-harness-contract.md)を参照してください。

### 2. 起動とクライアント接続

常駐インストーラーで起動済みなら `nexusctl status` で確認します。ソースから前景起動する場合は次を実行します。

```bash
pnpm build
pnpm dev
```

- **Desktop**: `brew install --cask harukary/tap/nexus`、[リリース](https://github.com/harukary/nexus/releases/latest)（macOS Apple Silicon）、または `apps/desktop/` からのビルド（詳細は [Nexus Desktop](apps/desktop/README.md)）で導入します。Connections からローカルの Nexus CLI とペアリングするか、別ホストの `nexusctl pair --json true` の QR payload を入力します。
- **Mobile**: [App Store](https://apps.apple.com/app/id6842094244) または [Google Play](https://play.google.com/store/apps/details?id=com.harukary.nexus) から導入するか、`apps/mobile/`（Expo / React Native）からビルドします。ホストとスマートフォンを同じ Tailscale tailnet に接続し、ホストで `nexusctl pair` を実行して必要に応じて private HTTPS 設定を承認し、アプリで QR コードを読み取ります。

ペアリングにはワンタイムコードを使い、Daemon の管理者トークンを直接入力する必要はありません。許可するディレクトリは `nexusctl project add .` で Project として登録します。

## コマンドラインインターフェース

| 用途 | 入口 | 例 |
|---|---|---|
| ホスト管理・接続・状態確認（ユーザー向け） | `nexusctl help` | `nexusctl pair`、`nexusctl goal show`、`nexusctl skills list --all`、`nexusctl usage summary` |
| 作業の実行・結果確認（エージェント向け） | `nexus help` | `nexus goal get`、`nexus task list`、`nexus browser snapshot -i` |

詳細は [CLI 入出力契約](docs/cli-output-contract.md) を参照してください。既存インストールの CLI リンクだけを再配置する場合:

```bash
bash scripts/install-cli.sh "${NEXUS_HOME:-$HOME/.nexus}" true false
```

## Thread

すべてのクライアントが同じ Thread と履歴を共有します。Daemon が受理した処理はクライアントを閉じても継続し、停止する場合は Stop 操作を使います。送信・分岐には呼び出し側が決めたリクエスト ID、編集・削除には現在の revision を指定し、復旧時に未確定の入力を自動で再送しません。

```bash
nexus thread list
nexus thread create --title "New thread" --request-id create-1
nexus thread send <thread-id> "Hello" --request-id request-1
nexus thread receipt <thread-id> request-1
```

### 利用量分析

Thread・Bot・Project・Skill・バックエンドごとのトークン負荷、キャッシュ効率、コンテキスト増加、Skill 利用状況と catalog tax を確認できます。

```bash
nexusctl usage summary --range 7d
nexusctl usage bots --range 7d
nexusctl usage threads --sort weighted --limit 20
nexusctl usage thread <thread-id>
nexusctl usage skills --range 30d
```

生の JSON を得るには `--json` または `--pretty` を指定します。詳細は [Usage Analytics 設計](docs/design/usage-analytics.md) を参照してください。

## 設定と Skills

設定の正本は `$NEXUS_HOME/config.jsonc` です。機密情報は Git 管理外に保ちます。

```bash
nexusctl paths
nexusctl config show
nexusctl skills list --all
nexusctl skills set browser disabled
nexusctl skills install owner/repository --path skills --skill chosen-skill
```

Nexus 本体に同梱されるのは運用用 Skills のみで、外部 Skill なしでも動作します。`auto` はモデルが自動選択、`manual` は明示指定時のみ、`disabled` は配信対象外です。初回セットアップ時に Skills を絞る場合:

```bash
node scripts/setup.mjs --list-skills
node scripts/setup.mjs --skills nexus-ops,subagents,browser
```

詳細は [Skills](docs/skills.md) を参照してください。

### 外部サービス連携（任意）

Codex Apps と外部 MCP サーバーは、各バックエンド独自の設定と認証を使用します。Codex Apps を有効にする場合は、`nexusctl paths` で確認した Codex Home を `CODEX_HOME` に指定して `codex features enable apps` を実行します。

### ブラウザ操作（任意）

`nexus browser` は固定版の agent-browser を使用し、Thread ごとにセッションとタブを管理します。macOS では単一の永続 Chrome プロファイル `nexus` を使い、操作のないタブは1時間後に自動で閉じます。ログイン状態を共有しない場合（および macOS 以外）は、すべてのコマンドに `--anonymous true` を指定してください。ログインは `nexusctl browser login` で行います。詳細は [Browser profiles](docs/browser-profiles.md) を参照してください。

### コンピューター操作（任意）

`./bin/nexus computer install-driver` を実行し、`cua-driver permissions grant` で macOS の権限を付与したうえで、`open -n -g -a CuaDriver --args serve` で起動し、`./bin/nexus computer status` で `ready:true` を確認します。

### モバイル端末操作（任意）

iPhone は Tailscale 経由の standalone `roamrunctl`、iOS Simulator は simctl と Maestro、Android は ADB で操作します。

```bash
./bin/nexus mobile doctor
./bin/nexus mobile list-devices
```

端末所有者が `nexusctl mobile pair --to <tailscale-device> --as <alias>` で iPhone をペアリングします。ペアリング情報はローカルマシンにのみ保存されます。

ブラウザー操作は初期設定で有効、コンピューター操作とモバイル端末操作は無効です。初回セットアップ時に有効化する場合は `pnpm run setup --enable computer,mobile`、後から変更する場合は `nexusctl features enable computer`、`nexusctl features enable mobile` を使用します（無効化は `disable`）。

**更新時の注意:** 以前はコンピューター操作とモバイル端末操作も初期設定で有効でした。`config.jsonc` に `features.computer` や `features.mobile` がない環境では、更新するとその機能が無効になります。使い続ける場合は対応する `nexusctl features enable` を実行してください。

## 開発

```bash
pnpm lint
pnpm test
pnpm build
```

テストは `tests/unit/`、`tests/integration/`、`tests/contracts/`、`tests/e2e/`（実バックエンド・クライアント検証。外部 LLM を呼ぶ E2E は明示的に有効化した場合のみ実行）に配置しています。

| パス | 内容 |
|---|---|
| `src/backends/` | バックエンドアダプター |
| `src/context/` | 共通 Context と Skill の配信 |
| `src/server/` | サーバーと HTTP API |
| `src/conversations/`, `src/stream/` | Thread の実行・履歴・出力 |
| `src/runtime/` | タスクとスケジュール |
| `src/storage/` | SQLite 永続化 |
| `global/` | 共通指示と Skills |

設計・仕様は [docs/README.md](docs/README.md)、変更履歴は[リリース](https://github.com/harukary/nexus/releases)、コントリビュートは [CONTRIBUTING.md](CONTRIBUTING.md) と [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)、セキュリティ報告は [SECURITY.md](SECURITY.md) を参照してください。

## ライセンス

ソースコードは MIT License（[LICENSE](LICENSE)）で提供されます。第三者コンポーネントには各ライセンスが適用されます（[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。本ライセンスは製品名やアイコンの使用権を付与しません。詳細は [TRADEMARKS.md](TRADEMARKS.md) を参照してください。
