# HARUKARY Nexus

<img src="branding/nexus-icon.svg" alt="Nexus" width="96" />

**A meta-harness for Codex, Claude Code, Antigravity, and OpenCode.**

[English](README.md) · HARUKARY Nexus（以下、Nexus）

Codex・Claude Code・Antigravity・OpenCodeの外側で動くメタハーネス。

nexusは、既存のコーディングエージェントを置き換えず、その外側に共通の運用レイヤーを追加します。バックエンドごとの実行方式を維持しながら、会話・Context・Skills・ツール・タスク・承認・イベント・ログをまとめて管理します。

```text
         Desktop / Mobile / CLI
                         |
              +----------+----------+
              |        Nexus       |
              | Sessions / Context  |
              | Skills / Tools      |
              | Tasks / Approvals   |
              | Events / Operations |
              +----------+----------+
                         |
                  Backend adapters
              /       |       |        \
           Codex  Claude Code Antigravity  OpenCode
```

## できること

- **バックエンドの切替**：Codex、Claude Code、Antigravity、OpenCodeを実行バックエンドとして接続する。
- **共通Context・Skills**：共通の指示やSkillsを管理し、各バックエンドに同期する。Skillsは個別に有効・無効を選択できる。
- **会話とタスク**：セッション、承認、タスク、定期実行、イベント、ログをバックエンドの外側で管理する。
- **Goalと委譲**：目的を永続化し、バックグラウンドタスクの完了を受けてidle時に継続する。バックエンドごとの対応範囲は[共通運用契約](docs/backend-harness-contract.md)を参照。
- **操作チャネル**：Desktop・Mobile・CLIは同じDaemonとThreadを扱う。管理・診断・復旧はホストのCLIと認証済みAPIから行う。
- **拡張ツール**：ブラウザ、コンピューター、モバイル端末など、必要な機能を設定して利用する。モバイル端末の初回接続は `mobile` Skillから案内する。
- **自己管理**：nexus自身の設定やソース変更をエージェントに依頼できる。

nexus自体はLLMを提供しません。モデルの利用資格、課金、認証、権限は各バックエンドの契約と設定に依存します。

## CLIの使い分け

| 利用場面 | 入口 | 例 |
|---|---|---|
| ユーザーによるホスト管理・接続・状態確認 | `nexusctl help` | `nexusctl pair`、`nexusctl goal show`、`nexusctl skills list --all` |
| エージェントによる作業の実行・結果確認 | `nexus help` | `nexus goal get`、`nexus task list`、`nexus browser snapshot -i` |

エージェント用の操作は `nexus help <tool>` で確認できます。権限は従来どおり実行環境と認証済みの操作経路で決まります。操作ごとの入口は[CLI入出力契約](docs/cli-output-contract.md)を参照してください。

既存のインストールを更新する場合は、更新済みのリポジトリから次を実行すると、CLIだけを配置できます。既定以外のインストールでは対象の `NEXUS_HOME` を指定してください。

```bash
bash scripts/install-cli.sh "${NEXUS_HOME:-$HOME/.nexus}" true false
nexus help
nexusctl help
```

この例は両コマンドを `~/.local/bin` にリンクします。従来の `agent` サブコマンドは廃止しました。既存のスクリプトや自動実行の定義も、作業用の `nexus` と管理用の `nexusctl` に合わせて更新してください。

## セットアップ

Git、Node.js 22.13以降、pnpm 10以降、使用するバックエンドのCLIが必要です。初回はインストール済みのCLIをCodex、Claude Code、OpenCode、Antigravityの順に検出します。

### macOSで常駐利用する場合

製品版はmacOS arm64向けの公開済みImmutable Releaseを使用します。公開されたインストーラー（`runtime-package.mjs`）を取得し、対応するNode.jsのメジャーバージョンとpnpmを用意して実行します。インストーラーはHostを取得し、依存パッケージをそれぞれのライセンスのもとでnpmレジストリから導入します。

```bash
gh release download vX.Y.Z -R harukary/nexus -p runtime-package.mjs
gh release verify-asset vX.Y.Z runtime-package.mjs -R harukary/nexus
node runtime-package.mjs install "$HOME/.nexus" --start true
```

最初の2つのコマンド（GitHub CLI）は、指定したリリースのインストーラーを取得し、署名付きの証明（attestation）を検証します。`vX.Y.Z`は対象のリリースに置き換えてください。インストーラー自体は最新の安定版を導入します。検証にはGitHub CLI（`gh`）が必要です。DesktopやMobileからの更新は初期設定では無効です。使う場合はHostのMacで`nexusctl config set server.allowRemoteUpdate true`を実行して再起動してください。

公開済み製品版がない場合、この経路は利用できません。開発用のソースから常駐起動する場合に限り、次を使用します。この方式のリモート更新は無効です。

```bash
git clone https://github.com/harukary/nexus.git ~/workspace/nexus
cd ~/workspace/nexus
bash scripts/install.sh --start true
```

インストーラーは設定・独立した稼働用リリース・Context・CLIリンクを用意し、launchdサービスを起動します。開発用checkoutを稼働中のプロセスから分離し、更新時は検証済みリリースへ切り替えます。既存の常駐サービスをローカルで更新・移行する場合は、事前に安全に停止してください。既存の設定とローカルコミットを保持し、別サービスが使用するポートやlaunchdの設定を上書きしません。初回のバックエンド認証は下記の手順で行います。サーバーの起動成功とモデルの認証済み状態は別です。

macOS Apple Silicon向けのDesktop開発版は、既存Daemonにローカル接続するか、別のホストにprivate HTTPSで接続できます。ビルド・接続・配布の詳細は [Nexus Desktop](apps/desktop/README.md) を参照してください。

モバイルを利用する場合はMacとスマートフォンを同じTailscale tailnetに接続し、Macで `nexusctl pair` を実行します。必要なprivate HTTPS設定を確認・承認し、NexusアプリでQRを読み取ります。Projectは任意の許可されたディレクトリで `nexusctl project add .` により登録できます。

### 開発用に前景起動する場合

```bash
git clone https://github.com/harukary/nexus.git
cd nexus
pnpm install --frozen-lockfile
pnpm run setup
```

`pnpm run setup` は `~/.nexus/.env`、`~/.nexus/.env.secret`、`~/.nexus/config.jsonc` を初回セットアップ時に作成します。秘密値はローカル方式の `.env.secret` に保管し、既存設定を上書きせず、標準出力にも表示しません。`NEXUS_HOME` で別の保存先も明示できます。

Browser / Computer / Mobile は独立した任意機能で、**初期設定ではすべてON**です。使わない機能を外したい場合は初回の `pnpm run setup` の代わりに次を実行します。外部ツールやmacOS権限は、その機能を利用する場合だけ導入してください。Browser の固定依存 `agent-browser` は optional dependency として導入され、セットアップと `nexus browser doctor` でバージョンと実行可否を確認します。

```bash
pnpm run setup --disable browser,computer,mobile
```

後から変更する場合は `./bin/nexusctl config set features.browser false` のように設定します。

Computerを使う場合は `./bin/nexus computer install-driver` で公式Cua Driver CLIを導入します。追加のMCP登録やシェルのPATH書き換えは行いません。Macで `cua-driver permissions grant` により許可を設定し、`open -n -g -a CuaDriver --args serve` で起動後、`./bin/nexus computer status` の `ready:true` を確認します。`running:true` だけでは操作権限は確認できません。詳細は [Computer Skill](global/skills/computer/SKILL.md) を参照してください。

### 1. バックエンドを認証

使うバックエンドを選び、nexus専用の認証ディレクトリでログインします。新規にCodexを導入する場合は公式Standalone Installerを推奨します。Nexusの更新操作は選択済みCLI自身の公式コマンド（Codex・Claude Code・Antigravityは `update`、OpenCodeは `upgrade`）へ委譲します。Nexus独自のパッケージマネージャー判定や別方式へのフォールバックは行いません。公式更新が非対応の環境では利用者が導入元の手順で更新してください。

稼働中のホストでは、Providersまたは `nexusctl backends status` で各CLIの導入・有効化状態を確認できます。未導入CLIは `nexusctl backends install --backend claude --apply` のように公式Installerで導入し、導入済みで無効なCLIは `nexusctl backends enable --backend claude --apply` で有効化します。既定Backendと認証情報は維持されます。新規導入はmacOS/Linuxの既定CLIパスに対応し、別の実行パスを明示設定している場合は手動で修復します。単独操作は受付を返し、`nexusctl backends operations <id>` で結果を確認できます。完了と必要な再起動まで待機する場合は `--wait` を指定し、再起動だけを省略する場合は `--wait --no-restart` を使います。Mobileでは再起動をホスト管理から実行します。

既定のCodexなら次のコマンドを実行します。

```bash
CODEX_HOME="$HOME/.nexus/.codex" codex login
```

Claudeを使う場合は `CLAUDE_CONFIG_DIR="$HOME/.nexus/.claude" claude auth login`、OpenCodeを使う場合は `OPENCODE_CONFIG="$HOME/.nexus/.config/opencode/opencode.jsonc" opencode auth login` を利用します。OpenCodeは `@opencode/cli` v2が対象です。バックエンドを変更するときは `./bin/nexusctl config set backends.default claude` のように設定します。有効化していないバックエンドは `backends.<名前>.enabled` を `true` にします。CodexとClaudeの既定モデルは、アプリのプロバイダ詳細画面の「Default model」、または `backends.<名前>.model` で指定します（Threadごとの指定が優先）。`default` を選ぶと設定を空にし、Claudeは `CLAUDE_MODEL_PRIMARY`、未指定ならCLIの既定を使います。

Antigravityの初期設定は無効です。Providersの詳細シート、または `./bin/nexusctl backends permissions --backend antigravity` でACP権限設定を確認・設定した後、`./bin/nexusctl config set backends.antigravity.enabled true` で有効にし、実行ホストの端末で `agy acp --login` を使用して認証します。モバイルアプリでは対応モデルと推論レベルを選べます。Desktop、Mobile、CLI、認証済みAPIからメッセージを送信できます。

AntigravityはネイティブCLIの作業環境と保存済み認証を使います。有効な共通・個人Skills、AGENTSルール、Promptsを配信します。Skillsの配信対象は全バックエンド共通の有効化設定に従います。MCPは `${NEXUS_CONTEXT_HOME}/user/config/antigravity/mcp_config.json` にネイティブの `mcpServers` 設定を置きます（任意）。既存の `nexusctl context publish` で選択したカスタマイズを公式Plugin形式に配信し、`nexusctl context check` で確認します。権限設定は `backends.antigravity.permissions` の `approvalPolicy`（`never` または `on-request`）と `terminalSandbox`（真偽値）で管理し、Codexとは独立しています。`never` はCLIの承認省略オプションを使い、`on-request` はネイティブの承認要求をNexusに登録します。ターミナルSandboxは全ツールのファイル操作を隔離するものではありません。Automation、Heartbeat、Goal、Subagentsに対応し、Goalにはネイティブ利用枠に基づく停止判定があります。詳細は[バックエンドの運用契約](docs/backend-harness-contract.md)を参照してください。

### 2. 起動とクライアントへの接続

常駐インストーラーで起動済みなら `nexusctl status` で確認します。開発用に設定のみを生成した場合は前景起動します。

```bash
pnpm build
pnpm dev
```

DesktopはConnectionsから既存のローカルNexus CLIを選択してペアリングします。別ホストは `nexusctl pair --json true` のQR payloadをDesktopへ入力します。MobileはQRを読み取ります。端末のペアリングには一時コードを使い、Daemonの管理者トークンを入力する必要はありません。

ホストの状態は `nexusctl status`、ログは `nexusctl logs`、会話操作・復旧は `nexus thread --help` で確認します。監視情報は認証済みAPIから取得します。Desktopのローカル接続には `nexusctl pair --local true --json true` を利用できます。認証情報をURLやログに含めないでください。

### Skillsの選択

初回セットアップでSkillsを限定する場合は、`pnpm run setup`の代わりに次を使います。

```bash
node scripts/setup.mjs --list-skills
node scripts/setup.mjs --skills nexus-ops,context-management,browser
```

`--skills all`は本体同梱Skills、`--skills none`はすべて無効です。任意の業務Skillは別のリポジトリやローカルディレクトリから選んで導入します。初期設定後もHomeのContextまたはCLIから変更できます。

製品版の常駐インストールは公開済みパッケージと `runtime-package.mjs` を使用します。インストール先は既定で `~/.nexus/` です。どちらの方式でも設定・認証情報はGit管理外に保持します。

## Threadの操作

Desktop・Mobile・CLIは同じThreadと履歴を扱います。クライアントを閉じてもDaemonで受理された実行は継続します。実行を止める場合はThreadのStop操作を使います。CLIから操作する場合は `nexus thread --help` でコマンドを確認してください。送信・分岐には呼出し側で決めたリクエストID、編集・削除には現在のrevisionを指定します。セッション復旧は明示的な操作で、未確定の入力を自動で再送しません。

```bash
nexus thread list
nexus thread rename current "New title"
nexus thread create --title "New thread" --request-id create-1
nexus thread snapshot <thread-id>
nexus thread send <thread-id> "Hello" --request-id request-1
nexus thread receipt <thread-id> request-1
nexusctl project list
nexusctl project worktrees <project-id>
```

詳細は [CLI入出力契約](docs/cli-output-contract.md) を参照してください。

## 設定とSkillsの選択

設定の正本は`$NEXUS_HOME/config.jsonc`です。機密情報はGit管理外の環境変数・設定ファイルに保持します。主な操作は次のとおりです。

```bash
nexusctl paths
nexusctl config show
nexusctl config set backends.claude.enabled true
nexusctl skills list --all
nexusctl skills set nexus-ops auto
nexusctl skills set context-management manual
nexusctl skills set browser disabled
nexusctl skills install owner/repository --path skills --skill chosen-skill
```

上記はインストール済みの`nexusctl`コマンドの例です。リポジトリ直下の`./bin/nexusctl`も、`NEXUS_HOME`が未指定なら `~/.nexus` を使用します。`pnpm run setup`後は`./bin/nexusctl paths`で対象を確認してください。別のインストール先を操作する場合のみ`NEXUS_HOME`を明示します。インストーラーが作る`nexus`コマンドはインストール先を明示して起動します。

Nexus本体には操作用のSkillsを同梱します。任意の業務Skillは外部導入し、ユーザーが所有するContextとして管理します。本体は外部Skillをインストールしなくても動作します。`auto`はモデルによる選択、`manual`は明示的な呼び出し専用、`disabled`は配信対象外です。機能を無効化している場合は関連Skillも無効になります。設定変更時はContextを再生成し、バックエンド側のキャッシュを更新します。CLIの `nexusctl skills list` で利用可能なSkillを確認できます。詳細は [Skills](docs/skills.md) を参照してください。

### 外部サービス連携（任意）

Codex Appsや外部MCPは利用するバックエンドのネイティブ設定・認証で接続します。Codex Appsは `nexusctl paths` で確認したCodex Homeを `CODEX_HOME` に指定し、`codex features enable apps` で有効化できます。利用できるAppsやツールの公開範囲はアカウント・プロバイダー・バックエンドに依存します。MCP設定は会話ごとに切り替えず、必要なプロジェクトではバックエンド標準のプロジェクト設定に置きます。遅延ロードは各バックエンドのネイティブ実装に任せます。

### ブラウザ操作（任意）

`nexus browser`は固定版agent-browserを使い、Thread・独立実行ごとにBrowserセッションと所有タブを管理します。macOSでは `nexus browser open URL` で単一の永続Profile `nexus` を使用し、所有タブごとに1時間操作がなければ自動で閉じ、全タブが閉じられるとセッションを終了します。最後の接続が閉じられるとChromeも正常終了します。認証状態を共有しない操作やmacOS以外では、全コマンドに `--anonymous true` を指定します。操作対象は `snapshot -i` のrefsで確認し、副作用のある操作は `--confirm-action true` をページコマンドの前に指定します。Thread外からは `--scope manual-work` のように明示的なscopeを使います。

macOSでは `nexusctl browser login` で専用Chromeを開き、ユーザーがログインします。自動操作も同じChromeを使うため、終了や再起動は不要です。Profile管理・データ境界・旧データの扱いは [Browser profiles](docs/browser-profiles.md)、操作手順は [browser Skill](global/skills/browser/SKILL.md) を参照してください。

### モバイル端末の操作（任意）

iPhone実機の遠隔操作には、GUIアプリを必要としないstandalone `roamrunctl` とTailscaleを使用します。iOS Simulatorはsimctl/Maestro、AndroidはADBで操作します。AppiumやWebDriverAgentは標準セットアップの必須条件ではありません。

```bash
./bin/nexus mobile doctor
./bin/nexus mobile list-devices
```

QA対象のiPhoneは所有者が `nexusctl mobile pair --to <tailscale-device> --as <alias>` で接続します。Nexusアプリをホストに接続するときは `nexusctl pair` を使います。端末操作は `nexus help mobile` を参照してください。運用方針は [mobile Skill](global/skills/mobile/SKILL.md) を参照してください。ペアリング情報は各ユーザーのローカル環境に保管し、nexusリポジトリには保存しません。

## nexus自身の設定と開発

nexusに対して、設定変更、Skillsの追加・無効化、nexus自身のソース変更を依頼できます。エージェントは現在稼働しているインストール先とリポジトリを調べ、対象の設定・ソースを特定して変更します。

設定保存、Context同期、バックエンド側の反映、常駐プロセスへの適用は別段階です。必要な再起動や権限承認を省略せず、結果を確認します。

## 開発

```bash
pnpm lint
pnpm test
pnpm build
```

テストは `tests/unit/`（純粋なロジック）、`tests/integration/`（HTTP・SQLite・CLIなどの実行境界）、`tests/contracts/`（命名・インターフェース規約）、`tests/e2e/`（実環境のバックエンド・クライアント検証）に配置します。`pnpm test` で全ての通常テストを実行し、外部LLMへの接続を要するE2Eは明示的に有効化した場合だけ実行します。

テストは外部契約、データ保護、権限、安全性、主要な失敗・復旧経路を優先します。振る舞いを検証せずに説明文や実装上の文字列を固定するテスト、同じ境界を繰り返すだけのテストは増やしません。

- `src/backends/`：バックエンドアダプター
- `src/context/`：共通Context・Skillsの同期
- `src/server/`：サーバーとHTTP API
- `src/conversations/`・`src/stream/`：Threadの実行と履歴・出力の投影
- `src/runtime/`：タスク・定期実行
- `src/storage/`：SQLiteによる永続化
- `global/`：共通指示とSkills

回帰確認の最短入口:

```bash
pnpm context:sync:check
pnpm context:sync:refresh
pnpm test:context-sync
pnpm verify:context-sync
pnpm verify:shared-context-sync
pnpm verify:all-context-sync
```

APIの一例：`GET /api/health`（稼働確認）、`GET /api/config`（設定取得）。APIへのアクセスには適切な認証が必要です。

ユーザー固有のContext、認証情報、ログ、ホスト固有の設定は公開ソースに含めません。外部公開や外部ツールの有効化は明示的に設定してください。

## ライセンス

オリジナルコードはMIT License（[LICENSE](LICENSE)）。第三者のソフトウェアには別のライセンスが適用されます（[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。
