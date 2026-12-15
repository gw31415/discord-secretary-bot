# discord-secretary-bot

内輪のサーバー向けの管理者Discord Botです。メンションして話しかけると、調べもの・サーバーの変更・自動化ルールの作成をしてくれます。

- **Botは Administrator 権限を持つが、書き込みは必ず1つの関門を通す**。関門は決定的なコードで、AIは提案するだけです。
- 読み取りは「そのチャンネルを見られる全員が読める範囲」に絞ります。
- LLMのキーとモデルは各自が `/settings` で登録します(Claude / OpenAI / OpenRouter / GLM Coding Plan / TypeSafe)。

設計の詳細は [設計書](https://claude.ai/artifact/BYS47AdWn4b39C2vpYPZDn) と [詳細仕様](https://claude.ai/artifact/5tXr46YfKP2TzKCeQeHLww) にあります。

## 使い方

| 入口 | できること |
|---|---|
| メンションで会話 | 質問・検索・Web・画像・コード実行。変更が必要なら変更案を出し、本人が承認すると実行 |
| 会話で「〜したら〜して」 | イベントルール(自動化)やギルドコマンドを作る。必要な変更と一緒に1回の承認で登録 |
| `/settings` | APIキー、モデル(言語モデル・判定モデルと用途別のモデル)、Webツール、読み取りの範囲 |
| `/settings` の「ルール」 | ルールの一覧・停止・再開・削除・ドライラン・実行履歴・監査ログ・緊急停止 |
| 会話に `.wasm` を添付 | 自分でビルドした Wasm モジュール(言語を問わず、対応する WASI コマンド)を一度だけ動かす、またはBotと相談しながら登録してルールやコマンドのコードとして使う。`/settings` の「Wasm」からも登録でき、一覧・名前変更・削除もそこで([docs/wasm.md](docs/wasm.md)) |
| 会話で「C で書いて」 | C/C++・Go・MoonBit・Zig・Nim・Python(MicroPython)のソースを Bot が別サービスのコンパイラで Wasm にし、試したりルールにしたりする([docs/languages.md](docs/languages.md)) |

使い方と API の詳しい説明は [docs/](docs/README.md) にあります。会話、`/settings`、ルール、JavaScript の API、Wasm の ABI、言語と SDK、書き込み操作の一覧に分けています。

## 全体の仕組み

### 書き込みの関門

どの入口から来た書き込みも、同じ5段を通ります。どの段で失敗しても書き込みは起きません。

```mermaid
flowchart TB
  A["対話モード<br/>エージェントがPlanを提案"] --> P
  B["イベントルール<br/>登録済みコードがPlanを生成"] --> P
  P["1. Plan(データ)<br/>前提状態 + 操作リスト"] --> S["2. スキーマ検証<br/>OpenAPI由来の型"]
  S --> R["3. 権限評価(決定的)<br/>allow照合・実効権限・ロール階層"]
  R --> C["4. 確認<br/>対話は実行ごと、ルールは登録時"]
  C --> E["5. 実行器<br/>前提を再検証 → 書き込み → 監査ログ"]
  E --> D[(Discord API)]
```

### エージェントのつながり

AI同士は直接やりとりせず、会話の文脈・`code_task`・Planというデータだけでつながります。ルールの実行時にLLMは使いません。

```mermaid
flowchart TB
  subgraph 対話
    M["メッセージ<br/>メンション(メンション付きの返信も)は判定なしで返答へ"] -->|起きている間の発言・メンションなしの返信| J["宛先判定(判定モデル)"]
    J -->|自分宛て| X["リアクション選択(任意)<br/>文で返すか絵文字だけか"]
    X -->|文で返すとき| RA["応答エージェント<br/>話し手のキー・権限・言語モデル"]
    RA <-->|code_task / コード| CA["コード用エージェント(任意)<br/>ルールごとに並行"]
    RA -->|propose_plan| EX["説明AI<br/>コードと操作表だけを読む"]
    EX --> DLG["確認ダイアログ<br/>本人だけが押せる"]
  end
  subgraph イベントルール
    EV["イベント・時刻・起動・コマンド"] --> EN["ルールエンジン<br/>debounce・回数上限・自動停止"]
    EN --> RC["ルールのコード(JS または Wasm)<br/>サンドボックスでPlanを返す"]
  end
  DLG -.->|承認したルールを登録| EN
  DLG -->|承認したPlan| G["関門(決定的なコード)"]
  RC -->|発火ごとのPlan| G
  G --> EXE["実行器(Discordへ書く唯一の場所)"]
```

| 役割 | モデル | 見るもの・できること |
|---|---|---|
| 宛先判定 | 会話を始めた人の判定モデル(Jev・gpt-6-luna も可) | 自分宛てかと確信度だけを返す |
| リアクション選択 | 話し手のリアクションモデル(任意、なければ判定モデル) | 文で返すか絵文字で済ませるか |
| 応答エージェント | 話し手の言語モデル | 読み取り・検索・Web・画像・`run_code`・`propose_plan`・`widen_read` など |
| コード用エージェント | 話し手のコード用モデル(任意) | `try_code` で試し `submit_code` で提出 |
| 説明AI | Planを作った人の言語モデル | コメントを除いたコードと操作表だけを読んで説明 |
| ルール実行 | なし | 登録済みのコード(事前コンパイルしたJS、またはアップロードされたWasm)を実行し、allowと所有者の権限で検査 |

### Planの状態

本人が「実行」を押したあとも、実行直前に前提と権限を取り直して再検証します。ルールのPlanは登録時の確認で実行待ちを飛ばします。

```mermaid
stateDiagram-v2
  [*] --> pending_approval: 検証通過
  [*] --> approved: ルール(登録時に確認済み)
  pending_approval --> approved: 本人が「実行」を押す
  pending_approval --> cancelled: 取り消し・期限切れ
  approved --> executing: 前提と権限を再検証
  approved --> aborted: 前提が変化
  executing --> succeeded: 全ステップ完了
  executing --> failed: 一部完了を含む
  failed --> executing: 再開
```

## 安全のための決まり

- **確認**: 戻せる操作は1クリック。戻せない操作(削除・キック・BAN・多数のDMなど)は対象名の入力が必要です。
- **ルール**: 許す操作(allow)をJSON Schemaで縛ります。Bot自身由来のイベントは既定で無視、1分10回まで、3回続けて失敗で自動停止、全ルールの緊急停止があります。作成者がサーバーを抜けるとその人のルールは止まります。
- **サンドボックス**: 実行器とコンパイラには [wasmsandbox](https://github.com/gw31415/wasmsandbox) を使い、コードはすべて Wasm として別スレッドで動きます。JavaScript は WASI 向けにビルドした QuickJS の上で、アップロードされたモジュールはそのまま動き、外へ出る口は `secretary.call` だけです。読み取りとPlanの出力しかできません(1回30秒・メモリ64MiB・`discord.get` 200回まで、同時に4つまで)。
- **キー**: AES-256-GCM のエンベロープ暗号化で保存し、LLMやログには渡しません。

## 技術構成

Node.js 24+ / TypeScript、pi-ai + pi-agent-core、@discordjs/core + ws、better-sqlite3、TypeBox、QuickJS-ng(WASI ビルド)。HTTPポートは開けず、すべてGatewayで受けます。

```
src/
  agent/     応答・判定・コード用エージェントとツール
  discord/   キャッシュ・実効権限・読み取り範囲・コマンド登録
  llm/       モデル一覧と /settings パネル
  plan/      Planの型・権限対応表(catalog.ts)・検証・確認ダイアログ・実行
  rules/     ルールのきっかけ・allow・エンジン・ルールの管理パネル
  wasm/      wasmsandbox の設定・Bot のツールと権限・モジュール管理
  sandbox.ts JavaScript を js-runner.wasm で動かす
wasm/js-runner/  JS エンジン(QuickJS)を Wasm にするビルド
examples/wasm/   Go のモジュールの例
compiler/        この Bot 用の言語パック・SDK (languages/<id>/)
```

## セットアップ

1. Discord Developer Portal でアプリを作り、`SERVER MEMBERS` と `MESSAGE CONTENT` の Intent を有効にする
2. `bot` と `applications.commands` のスコープ、Administrator 権限でサーバーに招待する
3. `.env.example` をもとに環境変数を設定して起動する

| 変数 | 内容 |
|---|---|
| `DISCORD_TOKEN` / `DISCORD_APPLICATION_ID` | Botトークンとアプリケーション ID |
| `DISCORD_GUILD_IDS` | 任意。使うサーバーをカンマ区切りで(空なら全サーバー) |
| `MASTER_KEY` | キー暗号化用の32バイト鍵(`openssl rand -base64 32`)。失うと登録済みキーは復号できない |
| `DB_PATH` | SQLiteのパス(既定 `data/bot.db`) |
| `WEB_SEARCH` | `off` で全員のWebツールを無効にする |
| `RUSTXNG_URL` / `RUSTXNG_USERS` | 任意。自前の RustXNG(例 `http://127.0.0.1:8888`)と、それをWebツールに選べる人の Discord ユーザーID(カンマ区切り)。両方あるときだけ選択肢に出る |

```sh
npm ci
npm start       # 起動時にギルドコマンドを一括登録
npm run check   # 型チェック
npm test        # テスト
```

## 本番と開発

1台で本番(`discord-secretary-bot@prod`)と開発(`@dev`)を systemd で動かし、`deploy/botctl` で操作します。本番に上げられるのは dev で動いているコミットだけで、起動に失敗すると元のコミットとDBに自動で戻ります。

```sh
botctl status | dev [branch] | promote | rollback | logs prod|dev [n] | install
```

置き場所(ホーム直下には何も置かない):

| もの | 場所 |
|---|---|
| コード(環境ごとの clone。消しても clone し直せる) | `~/.local/share/discord-secretary-bot/{prod,dev}` |
| DB(`bot.db`)と本番更新前のコピー(`backups/`、新しい 10 個だけ残す) | `~/.local/state/discord-secretary-bot/{prod,dev}` |
| 本番で動かしたコミットの履歴(`rollback` が使う) | `~/.local/state/discord-secretary-bot/prod-history` |
| `.env` | `/etc/discord-secretary-bot/{prod,dev}.env`(root:root 600) |

それぞれ専用のユーザー(`secretary-prod` / `secretary-dev`)で動きます。`.env` は root だけが読めるファイルにしてあり、systemd が起動のときに読んで環境変数として渡します。`DB_PATH` は unit が渡すので `.env` には書きません。Bot からは `.env` も、もう一方の環境も、ホームのほかのファイルも見えず、書けるのは自分の環境の state だけです。`.env` を作り直したときは `botctl install` をもう一度実行してください。botctl の node は mise の node を使い(`BOT_NODE` で変更可)、`install` のときに unit 用の `/opt/discord-secretary-bot/node` へ写します。

### RustXNG

Webツールの RustXNG は、同じサーバーの `127.0.0.1:8888` で動かします(外には公開しない)。ソースは非公開フォーク [gw31415/RustXNG](https://github.com/gw31415/RustXNG) の `main` です。上流(sahenjp/RustXNG)は消えており、0.27 以降は既定で使えるエンジンを大きく減らしているため、`main` は上流の最新から、その弱体化(エンジンの無効化・識別用 User-Agent の既定化)だけを戻したものです(手順はフォークの `FORK.md`)。

ビルドと実行は別のユーザーです。ビルドは `rustxng-build`(sudo なし、`/var/lib/rustxng-build` だけに書ける)、実行は `rustxng`(バイナリと設定を書き換えられない)が行います。フォークは非公開なので、デプロイする人が clone しておき、`build` はそこから `git archive` で渡します。

```sh
git clone https://github.com/gw31415/RustXNG.git ~/.local/share/rustxng   # 初回だけ。以後は git pull
sudo deploy/rustxng-install users                               # ユーザーを作る(初回だけ)
sudo deploy/rustxng-install build ~/.local/share/rustxng main   # rustxng-build でビルドする
sudo deploy/rustxng-install install                             # /opt/rustxng に置いて rustxng.service を起動する
```

`deploy/rustxng.toml` で、このサーバーから使えないエンジン(Google・Brave・Qwant など)を外し、DuckDuckGo だけを同じサーバーの squid(`127.0.0.1:3128`、親は家の Raspberry Pi。dotfiles の `oci/squid`)経由にしています。

使う環境の `.env` に `RUSTXNG_URL=http://127.0.0.1:8888` と `RUSTXNG_USERS=<DiscordユーザーID>` を足して、Bot を再起動します。

## バックアップと復元

サーバーの外、Cloudflare に毎日置きます。`backup/` の Worker(`discord-secretary-bot-backup`)が、R2 バケットと Secrets Store のシークレットをバインディングで1つにまとめています。DB と `MASTER_KEY` は片方だけでは役に立たないので、同じ Worker から一緒に取り出せるようにしてあります。

- R2: DB のコピー(`<env>/db/<日時>-<コミット>.db.gz`)と、秘密の値を空にした `.env`(`<env>/env.template`)。毎日 04:30 JST に `discord-secretary-bot-backup.timer` が SQLite のオンラインバックアップを gzip して置く。90日たったコピーは R2 が消す
- Secrets Store: 各環境の `DISCORD_TOKEN` と `MASTER_KEY`(`discord_secretary_bot_<env>_<キー>`)、アップロード用の `UPLOAD_TOKEN`、取り出し用の `RESTORE_TOKEN`。値は API からは読めず、Worker だけが読める。どのキーを Secrets Store に置くかは `backup/secrets.json` と `deploy/backup` の `ENV_SECRETS` で決める。そこに無いのに TOKEN・KEY・SECRET・PASSWORD を含むキーがあると、R2 に上げずに失敗する
- 毎回のバックアップで、R2 のテンプレートに Secrets Store の値を入れ直した `.env` がサーバーのものと一致するかをハッシュで確かめ、違えば失敗にする
- `UPLOAD_TOKEN` はサーバーの `/etc/discord-secretary-bot/backup-token`(root のみ)にもある。`RESTORE_TOKEN` は誰も持たない乱数で、復元のときだけ一時的に差し替える

```sh
CLOUDFLARE_ACCOUNT_ID=... deploy/backup install   # 初回だけ(cf にログインしたユーザーで。中で sudo する)
deploy/backup push      # .env の DISCORD_TOKEN・MASTER_KEY を変えたあとに Secrets Store を更新する
deploy/backup run       # 今すぐバックアップ
deploy/backup status    # タイマーと直近の結果
```

### 復元

サーバーが無くなっても、このリポジトリと Cloudflare のログインだけで戻せます。

```sh
git clone https://github.com/gw31415/discord-secretary-bot && cd discord-secretary-bot
cf auth login
export CLOUDFLARE_ACCOUNT_ID=... BACKUP_URL=https://discord-secretary-bot-backup.<subdomain>.workers.dev
deploy/backup restore prod ./restore-prod   # 最新の DB と .env を取り出す(dev も同じ)
```

`restore-prod/.env` を `/etc/discord-secretary-bot/prod.env` に、`restore-prod/data/bot.db` を `~/.local/state/discord-secretary-bot/prod/bot.db` に置いてから `botctl install` します(`.env` を root 所有の 0600 にし、`DB_PATH` の行があれば消します)。古い日付の DB が要るときは、`cf r2 objects list` で名前を探して `cf r2 objects get` で取り出せます(gzip を解く)。
