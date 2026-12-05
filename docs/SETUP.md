# セットアップ（Google・Apple のログイン / Cloudflare）

nanaichi を動かすために、リポジトリの外で1度だけ必要な作業をまとめる。
コード側の設定は `apps/web/wrangler.jsonc` と `apps/web/.dev.vars` に入っている。

## 1. Google Cloud Console

Google ログインに使う OAuth 2.0 クライアントを作る。

1. [Google Cloud Console](https://console.cloud.google.com/) でプロジェクトを作る
2. 「API とサービス」→「OAuth 同意画面」を設定する
   - ユーザーの種類: 外部
   - 公開ステータスは「テスト」のままでよい。その場合、**テストユーザーに自分の Google アカウントを追加**しておかないとログインできない
3. 「API とサービス」→「認証情報」→「認証情報を作成」→「OAuth クライアント ID」
   - アプリケーションの種類: **ウェブ アプリケーション**
   - 承認済みのリダイレクト URI に次の2つを登録する
     - `http://localhost:5173/api/auth/callback/google`（ローカル開発）
     - `https://nanaichi.app/api/auth/callback/google`（本番）
   - 承認済みの JavaScript 生成元に `https://nanaichi.app` を登録する

   本番の URL は `wrangler.jsonc` の `routes` のカスタムドメイン（`nanaichi.app`）で決まる（ADR 0021）。
   workers.dev の URL へのアクセスは、Worker が `https://nanaichi.app` の同じパスへ転送するので、
   Google には登録しない。ドメインを変えたら、Google 側と `apps/web/src/server/base-url.ts` の
   `CANONICAL_ORIGIN` の両方を直す。

   パスは Better Auth の既定（`/api/auth/callback/google`）。`apps/web/src/server/app.ts` が Hono の
   `basePath("/api")` に `/auth/*` を載せているため、この形になる。

4. 表示された**クライアント ID** と**クライアント シークレット**を控える

> リダイレクト URI が1文字でも違うと `redirect_uri_mismatch` で失敗する。
> ホストを変えたときは Google 側と `apps/web/src/server/base-url.ts` の `CANONICAL_ORIGIN` の両方を直す。

## 2. Cloudflare

`wrangler` にログインしていない状態から始める。

```bash
pnpm cf login
```

> **`wrangler` は必ず `apps/web` で実行する。** `wrangler.jsonc` はそこにしかなく、
> リポジトリ直下で実行すると
> `Required Worker name missing. Please specify the Worker name in your Wrangler configuration file...`
> になる（Worker が無いという意味ではない）。`pnpm cf` は `apps/web` で実行されるので、
> リポジトリのどこから叩いてもよい。

### D1 データベース

```bash
pnpm cf d1 create nanaichi
```

表示された `database_id` を `apps/web/wrangler.jsonc` の `d1_databases[0].database_id` に貼る
（初期値は `00000000-0000-0000-0000-000000000000` のプレースホルダ）。

### secret の登録

4つの値はリポジトリに置かない。本番用に登録する。Worker を先に作る必要はない
（初回の `secret put` で Worker が作られる）。

```bash
pnpm cf secret put BETTER_AUTH_SECRET   # openssl rand -base64 32 などで生成した32文字以上
pnpm cf secret put GOOGLE_CLIENT_ID
pnpm cf secret put GOOGLE_CLIENT_SECRET
pnpm cf secret put ALLOWED_EMAILS       # 例: me@example.com,partner@example.com
```

Apple のログインを出すなら、7章の4つ（`APPLE_*`）もまとめて登録する。登録しなければ Apple のログインは出ず、ほかはそのまま動く。

`ALLOWED_EMAILS` はメールアドレス（PII）なので `vars` ではなく secret にしている。
`wrangler.jsonc` に書くとリポジトリに残ってしまう。

登録できたかは `pnpm cf secret list` で確認できる（値は表示されない）。

### マイグレーションの適用

```bash
pnpm cf d1 migrations apply nanaichi --remote
```

### 支出の上限と通知（オーナー、ADR 0038）

費用が想定外に膨らんだら気づけるよう、Cloudflare の Spend Management で上限を付ける。**上限に達しても止めず、通知だけにする**。

| 対象                                                                | 月の上限 | 通知        |
| ------------------------------------------------------------------- | -------- | ----------- |
| Workers（リクエストと CPU 時間のうち、含まれる分を超えた分）        | $5       | 80% と 100% |
| Durable Objects（リクエストと実行時間のうち、含まれる分を超えた分） | $5       | 80% と 100% |

通知の 80% と 100% は Spend Management が決めている割合で、変えられない。

設定は `cf` CLI（Cloudflare の CLI。wrangler とは別のログイン）で行う。止めずに通知だけにする設定（`--action notification`）は CLI か API でしか作れない。ダッシュボード（**Billing** → **Spend Management** → **Workers** / **Durable Objects** の行の **Edit the spending limit**）で作るのは、上限で止める設定（`usage_block`）なので使わない。

```bash
npm install --global cf
cf auth login

# 先に、止める設定（action が usage_block のもの）がないかを見る。通知の設定は止める設定と並んで作れるが、
# 止める設定が有効なまま残っていると、通知があってもその金額で止まる
cf billing spend-policies list
# 止める設定があれば消す。<VERSION> は list で見えるそのポリシーの版
cf billing spend-policies delete <POLICY_ID> --if-match <VERSION>

# --action notification が「止めずに通知だけ」。usage_block にすると、上限で Worker が止まる
cf billing spend-policies create --name 'Workers $5 notification' --product-id workers \
  --enabled true --threshold-cents 500 --action notification --notification-email <オーナーのメールアドレス>
cf billing spend-policies create --name 'Durable Objects $5 notification' --product-id durable_objects \
  --enabled true --threshold-cents 500 --action notification --notification-email <オーナーのメールアドレス>

# 作ったものを確かめる。action が notification の2つだけがあればよい
cf billing spend-policies list
```

上限に含まれないもの:

- **Workers AI**（判断モデル、ADR 0026）。Spend Management の対象外。1日 10,000 ニューロンまでは料金に含まれ、超えた分は使った分だけ課金される。製品ごとの使用量の通知（**Notifications** → **Billable Usage**）は Workers AI を選べず、Professional 以上のプランが要る。アカウント全体の使用量に応じた費用で見る予算の通知（**Manage Account** → **Billing** → **Billable Usage** → **Create budget alert**）で、その月の使用量に応じた費用の合計が $10 を超えたらメールが届くようにする。Workers Paid の月額のような使用量によらない料金は数えないので、請求額が $10 を超えても届かないことがある。Workers AI が予算の通知に入るかは、ドキュメントに書かれていない。予算の通知も止めずに知らせるだけ
- **保存しているデータ**（D1、Durable Objects の SQLite）。Durable Objects の上限にも入らない
- **Workers Paid の月額**（$5）。上限はこの月額の外で数える

上限と通知は請求額の上限を保証しない。正しい金額は請求書で見る。

## 3. ローカル開発

```bash
cp apps/web/.dev.vars.example apps/web/.dev.vars   # 値を埋める
pnpm cf d1 migrations apply nanaichi --local
pnpm dev                                           # http://localhost:5173
```

### 判断モデル（Workers AI）をローカルで使うとき

タスクの自動完了（ADR 0026）は Workers AI の clef-flash を呼ぶ。AI のバインディングはローカルでも本物の Workers AI につながり、
呼ぶたびに無料枠（1日 10,000 ニューロン）を使うので、**開発サーバーは既定でつながない**（`vite.config.ts` の `remoteBindings`）。
つながないと、ジャーナル記入を書いても判断モデルは「使えない」と答えるだけで、記入には影響しない。タスクの追加・完了などは普通に動く。

本物の clef-flash を試したいときだけ、`wrangler login` 済みのアカウントで次のように起動する。

```bash
NANAICHI_REMOTE_AI=enabled pnpm dev
```

テスト（`vp test`）と E2E は、この環境変数に関わらず本物につながない。判断モデルは偽物に差し替えて確かめる。

### Orca の worktree で開発するとき

`.dev.vars` は git 管理外なので、Orca が作る worktree には入らない。リポジトリ直下の `orca.yaml` の
Setup Script が、worktree を作るときに元のチェックアウトの `apps/web/.env` を worktree の
`apps/web/.dev.vars` にコピーする（あわせて `vp install` と `vp hooks enable` も走らせる）。

- Git のフックは worktree ごとに、その worktree の `node_modules` の `vp` で動かす。`core.hooksPath` は
  worktree の間で共有される設定なので、Setup Script は `git config --worktree core.hooksPath` で
  その worktree だけの値（`<worktree>/.vite-hooks/_`）を置いてから `vp hooks enable` で振り分けを作る。
  共有の値は `vp hooks enable` が書く相対パス（`.vite-hooks/_`）のままにし、メインのチェックアウトは
  自分の `.vite-hooks/_` を使う。worktree を消しても、メインのフックはそのまま効く。
- `vp hooks status` で `core.hooksPath` がその worktree のパスを指し、`Dispatcher: installed` なら正しい。
  `Dispatcher: missing` なら、フックがメインのチェックアウトの `vp` で動いて workers のテストが
  落ちる（Issue #23）。Setup Script の初めの2行と `vp hooks enable` をその worktree で走らせ直す。

- 元のチェックアウトに `apps/web/.env` を置いておく（中身は `.dev.vars.example` と同じ形）。
  1Password Environments でマウントしたファイル（名前付きパイプ）でもよい。1Password Environments が
  `.env` という名前にしか対応していないため、元では `.env`、worktree では `.dev.vars` という名前にしている。
- `.env` がなければ何もしない。worktree にもう `.dev.vars` があれば上書きしない。
- Orca の設定画面（リポジトリの Hooks）に Setup Script が書いてあると、Orca はそちらだけを使い `orca.yaml` を読まない。
  設定画面の Setup Script は空にしておく（または実行するコマンドの取り方を `orca.yaml` を使うほうにする）。

`apps/web/src/server/base-url.ts` の `DEV_SERVER_HOSTS` は `localhost:5173` を前提にしている。
Vite が別のポートを使うとログインが 400 で弾かれる。

### MCP クライアントをつなぐ

MCP サーバー（ADR 0023）は `/api/mcp` にある。本番なら `https://nanaichi.app/api/mcp`、
ローカルなら `http://localhost:5173/api/mcp`。初めてつなぐとブラウザが開き、nanaichi へのログインと連携の許可を求められる。

```bash
# Claude Code
claude mcp add --transport http nanaichi https://nanaichi.app/api/mcp
# つないだら Claude Code の中で /mcp を開き、nanaichi の Authenticate を選ぶ

# MCP Inspector（ツールを1つずつ試す）
npx @modelcontextprotocol/inspector
# 画面の Add Servers → Add manually で、Transport を streamable-http、URL を上の URL にして Connect
```

MCP の仕様は MCP サーバーの URL を https か loopback（`localhost`・`127.0.0.1`）に限っているので、
portless の `http://*.localhost` では MCP サーバーを出さない（`/api/mcp` は 404）。ローカルで試すときは 5173 番で開く。
5173 番の `localhost` が別のアプリに使われていたら、`PORTLESS_URL=http://127.0.0.1:5173 PORT=5173 HOST=127.0.0.1`
を付けて起動し、`127.0.0.1:5173` で開く。ローカルでは Google のログインが通らないので、先にテスト用のログイン
（docs/E2E.md）でログインしてからつなぐ。

## 4. デプロイ

main への push で GitHub Actions（`.github/workflows/ci.yml`）が次の順に実行する。PR では `check` と `e2e` だけが走り、デプロイはしない。

1. `check` と `e2e` が並んで走る
   - `check`: `vp check` → `vp test` → `vp run -r build`
   - `e2e`: chromium を入れて `pnpm test:e2e`（[`E2E.md`](./E2E.md)）
2. `deploy-secrets`: `check` と `e2e` の両方が通ったときだけ走り、Actions secrets（`CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`）が登録されているかを確かめる
3. `deploy`: `vp run -r build` → 本番 D1 へのマイグレーション（`wrangler d1 migrations apply nanaichi --remote`）→ `wrangler deploy`

secrets が未登録のあいだは `deploy` がスキップされ、CI は緑のままになる。
`deploy-secrets` のログ（と実行結果の画面の注釈）に「Actions secrets（…）が未登録のため、デプロイしません」と出る。

Worker の secret（`BETTER_AUTH_SECRET` など、2章）は Cloudflare 側に残るため、デプロイのたびに登録し直す必要はない。
マイグレーションも適用済みのものは飛ばされるので、手作業で `--remote` を叩く必要はない（初回だけ2章で手で適用していてもよい）。

### PR ごとのプレビュー

PR を開くと、CI の `preview` が `wrangler versions upload --preview-alias pr-<番号>` でプレビューを作り、URL を PR にコメントする（ADR 0025）。
Worker は本番とは別の `nanaichi-preview` で、設定は `apps/web/wrangler.preview.jsonc`。

API トークンは本番とは別の `CLOUDFLARE_PREVIEW_API_TOKEN` を使う。PR のコードが動くジョブに、本番に触れる権限を渡さないため。カスタムトークンで、対象を「指定された Workers」の `nanaichi-preview` に絞り、Individual Workers の Editor だけを付ける。D1 などほかの権限は付けない。Actions secrets には `gh secret set CLOUDFLARE_PREVIEW_API_TOKEN` で登録する。

まだない Worker には `versions upload` ができないので、Worker を作るときに1回だけ手元でデプロイする（`apps/web` で実行する）。

```bash
vp run build
vp exec wrangler deploy -c wrangler.preview.jsonc
```

### API トークンの作成

GitHub Actions が Cloudflare を操作するための API トークンを作る。

1. Cloudflare ダッシュボードの右上のアイコン →「プロフィール」→「API トークン」→「トークンを作成」
2. 「カスタム トークンを作成」で次の権限を付ける（すべて「アカウント」の権限）

   | 権限                                  | レベル   | 使う場面                                                  |
   | ------------------------------------- | -------- | --------------------------------------------------------- |
   | Workers スクリプト（Workers Scripts） | 編集     | `wrangler deploy`（Worker・静的アセット・Durable Object） |
   | D1                                    | 編集     | `wrangler d1 migrations apply --remote`                   |
   | アカウント設定（Account Settings）    | 読み取り | wrangler がアカウントの情報を読む                         |

   「アカウント リソース」は nanaichi を置いているアカウントだけに絞る。
   テンプレート「Cloudflare Workers を編集」を使う場合は、D1 の編集権限が入っていないので足す。

3. 作成後に表示されるトークンを控える（1度しか表示されない）

**アカウント ID** は、ダッシュボードの「Workers & Pages」の右側、または `pnpm cf whoami` で確認できる。

### Actions secrets の登録

GitHub のリポジトリの「Settings」→「Secrets and variables」→「Actions」→「New repository secret」で2つ登録する。

| Name                    | Secret                  |
| ----------------------- | ----------------------- |
| `CLOUDFLARE_API_TOKEN`  | 上で作った API トークン |
| `CLOUDFLARE_ACCOUNT_ID` | アカウント ID           |

`gh` を使うなら次でもよい（値はプロンプトで入力する）。

```bash
gh secret set CLOUDFLARE_API_TOKEN
gh secret set CLOUDFLARE_ACCOUNT_ID
```

登録したあとの最初の main への push からデプロイされる。すぐに試したいときは、
Actions の画面で main の最新の「CI」を「Re-run all jobs」すればよい。
デプロイできたかは `https://nanaichi.app` を開いて確かめる。`deploy` ジョブのログの末尾には workers.dev の URL も出るが、
そこを開くと `https://nanaichi.app` へ転送される（ADR 0021）。

## 5. E2E テスト

`pnpm test:e2e` で chromium の E2E テストを実行する。詳しくは [`E2E.md`](./E2E.md)。
CI でも PR と main への push のたびに走り、落ちた main はデプロイしない（4章）。

## 6. iPhone と Watch のアプリを TestFlight で入れる（ADR 0032）

iPhone のアプリ（Watch のアプリを同梱）を App Store Connect に上げ、オーナーの iPhone の TestFlight アプリから入れる。
TestFlight の内部テストだけで、App Store には出さない。上げるのは手元の Mac からで、CI からは上げない。

### 1度だけの準備（オーナー）

1. Apple Developer Program に登録する（チーム ID `SBJFQKQZVC`。`apps/apple/project.yml` に書いてある）
2. App Store Connect でアプリを登録する。バンドル ID は `app.nanaichi.ios`、プラットフォームは iOS。Watch のアプリ（`app.nanaichi.ios.watchkitapp`）は同梱なので別に登録しない
3. App Store Connect の「ユーザとアクセス」→「統合」→「App Store Connect API」で、チームのキーを作る（アクセスは App Manager 以上）。
   ダウンロードした `AuthKey_<Key ID>.p8` を `~/.appstoreconnect/private_keys/` に置き、権限を 600 にする。**リポジトリには入れない**。
   Issuer ID は同じ画面の上に出る。毎回 `ASC_ISSUER_ID` で渡すか、`~/.appstoreconnect/issuer_id` に Issuer ID だけを書いて置く
4. この Mac のキーチェーンに、チームの配布用の証明書（Apple Distribution）を入れる。Xcode の Settings → Accounts でチームにログインし、
   Manage Certificates の + から Apple Distribution を作れば入る（2026-11-26 に、この Mac で鍵を作り App Store Connect API で1枚発行して入れた。
   期限は 2027-11-26）。App Manager の API キーはクラウド管理の配布用の証明書を使えないので、手元に証明書が要る
5. App Store Connect の TestFlight で内部テスターのグループを作り、自分を入れる。グループの「自動配信」をオンにしておくと、処理が終わったビルドがそのまま配られる。
   オフなら、上げるたびにグループの「ビルド」に処理が終わったビルドを足す（足すまで TestFlight のアプリに出ない）。iPhone に TestFlight アプリを入れる

### 上げる

```sh
cd apps/apple
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer ASC_ISSUER_ID=<Issuer ID> sh scripts/testflight.sh
```

- XcodeGen（`brew install xcodegen`）と Xcode が要る。`xcode-select` が Command Line Tools を指しているなら `DEVELOPER_DIR` で Xcode を選ぶ
- アーカイブ（Release）だけチームで自動署名する。開発用のプロビジョニングプロファイルは API キーで Xcode が作る
- 書き出しは手動の署名にする。App Store 向けのプロファイル（`nanaichi App Store <バンドル ID>`）がなければ、スクリプトが App Store Connect API で作り、
  `~/Library/Developer/Xcode/UserData/Provisioning Profiles/` に入れる。Watch のバンドル ID が未登録なら、それも登録する。
  証明書を作り直したら、古い証明書の入ったプロファイルを developer.apple.com の Profiles で消してから走らせる（作り直される）
- ビルド番号は上げた時刻（UTC の `yyyyMMddHHmm`）。同じ分に2回上げると番号が重なって断られるので、そのときは前より大きい番号を `BUILD_NUMBER` で渡す。バージョン（`MARKETING_VERSION`）は `project.yml` のもの
- 作ったものは `apps/apple/.testflight/` に置く（コミットしない）。上げたあと App Store Connect の処理が終わるまで待ち、終わると `altool` が状態を出す

### 入れる

1. 処理が終わり、ビルドが内部テスターのグループに入ると（自動配信がオフなら、グループに手で足す）、TestFlight のアプリにビルドが出る（内部テスターには審査なしで配られる）
2. iPhone の TestFlight アプリで nanaichi を開き、「インストール」を押す。iPhone のアプリが入る
3. ペアの Watch には Watch のアプリが自動で入る。入らなければ、iPhone の Watch アプリ →「マイウォッチ」→ nanaichi の「インストール」を押す

## 7. Sign in with Apple（ADR 0036）

Web（`/login`）と iPhone のアプリに「Appleでサインイン」を出すための、Apple Developer と Cloudflare の準備。
1度だけ行う。4つの secret が登録されるまで、Apple のボタンを押すと「ログインを始められませんでした。」（アプリは「ログインできませんでした。」）になり、Google のログインはそのまま使える。

### Apple Developer（オーナー）

[Certificates, Identifiers & Profiles](https://developer.apple.com/account/resources/identifiers/list) で行う。チーム ID は `SBJFQKQZVC`（`apps/apple/project.yml`）。

1. **App ID で Sign in with Apple を有効にする**: Identifiers の `app.nanaichi.ios` を開き、Capabilities の「Sign In with Apple」にチェックを入れ、「Enable as a primary App ID」のまま保存する。
   アプリは純正の Apple のボタンを使わず、ブラウザの画面で Apple のログインを開くので、アプリの entitlements は変えない。この App ID は、下の Services ID とキーをまとめる「主の App ID」として使う
   - Capability を変えて保存すると、既存の App Store 向けプロビジョニングプロファイル（`nanaichi App Store app.nanaichi.ios`）が **Invalid** になる。あとで TestFlight に上げる（6章の `sh scripts/testflight.sh`）前に、developer.apple.com の Profiles で Invalid になったそのプロファイルを消しておく（残したままだと同名のプロファイルを作ろうとして失敗する。ローカルの `~/Library/Developer/Xcode/UserData/Provisioning Profiles/` に古い `.mobileprovision` が残って書き出しで引っかかるときはそちらも消す）
2. **Web 用の Services ID を作る**: Identifiers の「+」→「Services IDs」。Description は `nanaichi Web` など、Identifier は `app.nanaichi.web` などにする（**これが `APPLE_CLIENT_ID`**）。
   作ったら開いて「Sign In with Apple」にチェックを入れ、「Configure」で次を登録してモーダルを Save する。**戻った親画面でも「Continue」→「Save」を押す**（押さないと Return URL が保存されない）
   - Primary App ID: `app.nanaichi.ios`
   - Domains and Subdomains: `nanaichi.app`
   - Return URLs: `https://nanaichi.app/api/auth/callback/apple`（1文字でも違うと Apple の画面で `invalid_request` になる）

   Apple は戻り先に localhost や http を登録できないので、ローカルの開発サーバーと PR のプレビューでは Apple のログインは通らない

3. **キー（.p8）を作る**: Keys の「+」。名前は `nanaichi Sign in with Apple` など。「Sign in with Apple」にチェックを入れ、「Configure」で Primary App ID に `app.nanaichi.ios` を選んで保存し、Register する。
   表示される **Key ID**（10 文字、**これが `APPLE_KEY_ID`**）を控え、`AuthKey_<Key ID>.p8` をダウンロードする。**ダウンロードは1回しかできない**。.p8 はリポジトリに入れず、1Password などに保管する

### secret の登録

4つを1回でまとめて入れる。`pnpm cf secret put` で1つずつ入れると、入れている途中の版（4つがそろっていない版）がデプロイされ、
そのあいだは Apple のログインが出ず、足りない項目のエラーがログに出る（Google のログインとセッションは止まらない。ADR 0036）。
`secret bulk` は標準入力の JSON をまとめて1つの版にする。.p8 の中身は `jq --rawfile` で改行ごと JSON の文字列にするので、ファイルに書き出さずに済む。

```bash
jq -n \
  --arg clientId app.nanaichi.web \
  --arg teamId SBJFQKQZVC \
  --arg keyId <Key ID> \
  --rawfile privateKey ~/Downloads/AuthKey_<Key ID>.p8 \
  '{APPLE_CLIENT_ID: $clientId, APPLE_TEAM_ID: $teamId, APPLE_KEY_ID: $keyId, APPLE_PRIVATE_KEY: $privateKey}' \
  | pnpm cf secret bulk
```

- `clientId` は2で作った Services ID、`keyId` は3の Key ID に置き換える
- 入ったかは `pnpm cf secret list` で `APPLE_CLIENT_ID`・`APPLE_TEAM_ID`・`APPLE_KEY_ID`・`APPLE_PRIVATE_KEY` の4つがあるかで確かめる（値は表示されない）
- 入れ終えたら、ダウンロードフォルダの .p8 を消す
- Apple の client secret（半年で切れる JWT）は、サーバーがこの鍵からリクエストごとに作る。作り直して入れ直す作業はない
- やめるときも4つを1回で消す: `jq -n '{APPLE_CLIENT_ID: null, APPLE_TEAM_ID: null, APPLE_KEY_ID: null, APPLE_PRIVATE_KEY: null}' | pnpm cf secret bulk`
- キーを作り直したら（漏れたときなど）、新しい Key ID と .p8 で同じコマンドをもう一度流し、古いキーを Keys で Revoke する

### 本番で確かめる

1. 許可リストで断られること（先に行う）: まだ nanaichi に入ったことのない Apple アカウントで「Appleでサインイン」を押し、Apple の画面で「メールを非公開」を選ぶ。
   `/login` に「このメールアドレスでは登録できません。」が出る（中継用のアドレスは許可リストに無いので、別の人として断る）。断ったときは nanaichi にユーザーもつながりも残らない
   - 2で同じ Apple アカウントを使うなら、Apple の設定（Apple アカウント →「Apple でサインイン」→ nanaichi →「使用を停止」）で止める。次のサインインで、またメールの選び方を聞かれる
   - **一度 nanaichi に入れた（つながった）Apple アカウントは、この確かめに使えない**。「使用を停止」しても Apple がその人に振る ID は変わらず、
     nanaichi は先にその ID でつながったアカウントを探すので、メールを非公開にしても前のアカウントでログインしてしまう
2. Web: `https://nanaichi.app/login` で「Appleでサインイン」を押す。Apple の画面で、Google のログインと同じメールアドレスの Apple アカウントでサインインし、メールは「共有」を選ぶ。
   ホームに戻り、Google でログインしていたときと同じ記録（スタッツ・タイムライン）が見えれば、同じアカウントにつながっている
3. iPhone: 手順 1 で Invalid になったプロファイルを developer.apple.com の Profiles で消してから、この変更を入れたビルドを TestFlight で入れ（6章）、アカウントの画面で「Appleでサインイン」を押す。Apple のログインを終えるとアカウントの画面にメールアドレスが出て、Web と同じ記録が同期される
4. 失敗したら `pnpm cf tail` でログを見る
   - Apple の画面に `invalid_request` などが出て先へ進めない: Services ID（`APPLE_CLIENT_ID`）と Return URL（親画面の Continue → Save まで終えたか）を確かめる
   - Apple の画面のあとで「ログインできませんでした。」になり、ログに `Failed to parse state`（Web は `?error=state_mismatch`、iPhone は `SIGN_IN_FAILED`）がある: Apple からのフォームの POST → 302 → GET で Better Auth の state の cookie（`SameSite=Lax`、期限 5 分）が載らなかった。時間が空きすぎた・別のブラウザで戻った以外では、Safari / WebKit の実機や `ASWebAuthenticationSession` がリダイレクトの連なりで cookie を落とした可能性がある
   - Apple の画面のあとで「ログインできませんでした。」になり、ログに `Failed to validate authorization code` がある: Apple が client secret を断った。チーム ID・Key ID・Services ID と、キーの Primary App ID を確かめる
   - ログに `Apple の client secret を作れないので、Apple のログインを出さない` がある: `APPLE_PRIVATE_KEY` に .p8 の中身がそのまま入っていない。上のコマンドで入れ直す
   - ログに `Apple のログインの設定が読み込めないので、Apple のログインを出さない` がある: 4つのうち足りないか形が違うものがある（`problem` に項目が出る）。上のコマンドで4つを入れ直す
