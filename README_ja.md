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

## はじめ方

必要なのは Apple Silicon の Mac、Node.js 22.13 以降、pnpm 10 以降（または npm）です。スマホを接続する場合は、Mac とスマホに Tailscale を入れて同じ tailnet に参加させます。

1. **Nexus Desktop を入れる。** [最新のリリース](https://github.com/harukary/nexus/releases/latest)からダウンロードするか、`brew install --cask harukary/tap/nexus` を実行します。
2. **この Mac をセットアップする。** Settings → Hosts を開き、**Set up this Mac** を選びます。Host を導入・起動して、アプリを接続します。この時点ではエージェント CLI がなくても構いません。
3. **Providers でログインする。** 使うエージェントの **Login** を選びます。CLI が Mac にない場合は先に **Install**（導入済みで無効な場合は **Enable**）を選び、Settings → Hosts から Host を再起動します。
4. **スマホを接続する。** [App Store](https://apps.apple.com/app/id6842094244) または [Google Play](https://play.google.com/store/apps/details?id=com.harukary.nexus) から Nexus Mobile を入れます。Mac の Terminal で `~/.nexus/bin/nexusctl pair` を実行し、求められたら private HTTPS の設定を承認して、アプリで QR コードを読み取ります。

ペアリングにはワンタイムコードを使い、Daemon の管理者トークンを入力する必要はありません。

Terminal やソースからの導入、Linux での実行、コマンドラインでの認証は[セットアップ](docs/setup.md)を参照してください。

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
