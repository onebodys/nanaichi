# ToDo は Cloudflare Flagship の機能フラグで、ユーザーの ID ごとに出す

最初の App Store 公開は無料にする（2026-12-04、オーナー決定）。ToDo（タスクとジャーナルからの完了、ADR 0026・0027）は有料会員だけのものにはせず、運営が決めた人にだけ出す。判断モデル（Workers AI）の費用と、ログインを開放（#168）したあとの負担を抑えるため（Issue #165）。

- **ToDo の機能フラグ**（GLOSSARY）は、Cloudflare Flagship のフラグ `tasks` に置く。Worker の binding `FLAGS`（wrangler.jsonc の `flagship`）で、`getBooleanValue("tasks", false, { userId })` として評価する（`server/task-flag.ts`）。
  - 当てる条件はユーザーの ID だけ（`userId in [...]` のルール）。context にもユーザーの ID だけを渡す。メールアドレスは PII なので、条件にも context にも使わない。
  - 評価できなければオフ。Flagship は、フラグがない・型が違うなどでは既定値（false）を返し、想定外の失敗では例外を投げる。例外と、1秒以内に答えないときもオフにする。
  - 切り替えは Flagship のダッシュボードか wrangler で行い、デプロイし直さない。反映には最大30秒ほどかかる。画面は読み込んだときにフラグを読むので、切り替えたあとは開き直す。
- **フラグと ToDo の設定の2段にする**。フラグがオンの人にだけ、設定に「ToDo を使う」が出る。使うかは今まで通り本人が ToDo の設定で選ぶ。判断モデルを呼ぶのは、フラグがオンで、ToDo の設定が有効のときだけ。
- **フラグがオフの人には、サーバーが断る**。画面を隠すだけにしない。
  - `GET /api/settings/tasks` は、記録した設定を読まずに `{ "kind": "Disabled" }` を返す。前の版のアプリにも「オフ」と見える。
  - `PUT /api/settings/tasks` で有効にしようとすると、403 の `TASK_FLAG_OFF` で断る。無効にする変更は 200 で無効を返し、記録した設定は変えず、同期メッセージも送らない。
  - タスクの API（`/api/tasks`、`/api/tasks/*`）は、UserDO を呼ぶ前に 403 の `TASK_FLAG_OFF` で断る（`requireTaskFlag`）。
  - 記入を書く（`POST /api/journal-entries`）ときは、フラグを待たずに書いて応答する。応答と書いた時刻（ADR 0010）が Flagship の遅れを受けないようにするため。Worker は応答のあとで（`waitUntil`）フラグを評価し、オンの人の記入だけ、UserDO にジャーナルからの完了を頼む（`completeTasksFromJournal`。UserDO は記入を ID で読み直して判断する）。オフの人の記入では UserDO を呼ばず、判断モデルも呼ばない。ログインを開放するとほとんどの人がオフになるので、記入ごとに UserDO の処理を増やさない。UserDO の中で評価しないのは、フラグの評価を Worker の1か所（`server/task-flag.ts`）にまとめるため。
  - 同期（`/api/ws`）でタスクの同期メッセージが届くのは、タスクの API か判断で記録を変えたときだけで、オフの人はどちらも通らない。MCP サーバーにタスクを読み書きするツールはない（ADR 0023）。
- **フラグがオフの人のデータは消さない**。ToDo の設定とタスクは残し、隠して断るだけにする。あとでオンにすると元のまま出る。
- **`GET /api/me` に `features: { tasks: boolean }` を足す**。前の版のアプリは知らない欄を読み飛ばす（Swift の `MeBody` も読まない欄は無視する）。
  - Web はページを読み込んだときに `/api/me` を読み、オンのときだけタスクの API を作る（`client/router.tsx`）。オフか、確かめられなければ、ホームの ToDo のパネルと設定の「ToDo」の項目を出さない。欄がない応答（欄を足す前のサーバー）もオフとして読む（`SignedInUserJsonSchema`）。
  - iPhone のアプリには ToDo の画面がない（ADR 0031）ので、変えるところがない。iPhone に ToDo を足すときは `features.tasks` を読み、欄がなければオフとして扱う。Mac のアプリは凍結中（ADR 0035）で変えない。フラグがオフの人には ToDo の設定が無効と見え、有効にしようとするとエラーになる。
- **ローカルの開発とテストは、ローカルのフラグストアで動く**。空から始まるので、フラグはオフ（既定値）になる。
  - Workers のテストは `getBooleanValue` だけを差し替え、オンにした人のほかは本物の binding（ローカルのフラグストア）に任せる（`workers-test-harness.ts` の `turnOnTaskFlagFor`・`breakTaskFlag`）。
  - 開発サーバーで ToDo を使うには、ローカルのフラグストアにフラグを作る。Local Explorer（`http://localhost:5173/cdn-cgi/local/explorer/`）の Flagship の画面か、その API で、`tasks` に自分のユーザー ID を当てるルールを足す。E2E（`tests/screenshots.e2e.ts`）は API でこれを行う（`tests/task-flag.ts`）。
- ADR 0027 の「無効のときに止めるのは画面と判断モデルだけ。タスクの API は無効でも呼べる」は、ToDo の設定については変えず、フラグについては改める。フラグがオフならタスクの API も断る。

## 料金

Flagship は 2026-05-26 から public beta（https://developers.cloudflare.com/changelog/post/2026-05-26-public-beta/）。2026-12-05 の時点で、docs に料金のページがなく（`/flagship/platform/pricing/` は 404、https://developers.cloudflare.com/flagship/llms.txt の目次にもない）、Free と Paid のどちらで使えるか、ベータ中に課金するかの記述もない。上限（https://developers.cloudflare.com/flagship/reference/limits/）にも評価の回数の上限はない。料金がまだ公表されていないことを承知で使う（オーナー決定）。

- GA で料金が公表され、有料になるか、評価の回数で課金されるとわかったら、この決定を見直す。
- 評価は `server/task-flag.ts` の `evaluateTaskFlag` だけが行う。ほかのしくみに替えるときは、ここを替えればよい（ルートと UserDO とワークフローは `TaskFlag` を受け取るだけ）。

## フラグを作り、オーナーを入れる手順

ユーザーの ID はリポジトリに書かない。手順だけをここに置く。wrangler は `pnpm cf` で呼ぶ（`apps/web` の wrangler）。wrangler のログインに `flagship:write` の権限が要る。なければ `pnpm cf login` でログインし直す。

1. app を作り、その ID を wrangler.jsonc の `flagship` の `app_id` に入れる（D1 の `database_id` と同じく秘密ではない）。

   ```sh
   pnpm cf flagship apps create nanaichi
   ```

2. 入れる人のユーザー ID を調べる。その人がログインした状態のブラウザで `https://nanaichi.app/api/me` を開き、`user.id` を読む。

3. フラグ `tasks` を作り、その ID を当てるルールを足す。既定はオフ。

   ```sh
   pnpm cf flagship flags create <APP_ID> tasks \
     --description "ToDo を出す人（ADR 0038）" \
     --rule "serve=on; when=userId in [<ユーザー ID>]"
   ```

   人を足すときと外すときは、ルールの条件を書き換える（`pnpm cf flagship flags rules update <APP_ID> tasks --priority 1 --when "userId in [<ID>,<ID>]"`）。最後の1人を外すときは、空の一覧にはせずルールを消す（`pnpm cf flagship flags rules delete <APP_ID> tasks --priority 1`）。また入れるときは、ルールを足し直す（`pnpm cf flagship flags update <APP_ID> tasks --add-rule "serve=on; when=userId in [<ユーザー ID>]"`）。ダッシュボード（Compute > Flagship）でもできる。

4. 当たっていることを確かめる。

   ```sh
   pnpm cf flagship flags evaluate <APP_ID> tasks --context userId=<ユーザー ID>   # on
   pnpm cf flagship flags evaluate <APP_ID> tasks --context userId=someone-else     # off
   ```

5. その人のブラウザで `https://nanaichi.app/api/me` を開き直し、`features.tasks` が `true` になっていることを見る（反映まで最大30秒ほど）。

CI のデプロイ（`wrangler deploy`、SETUP.md の API トークン）に Flagship の権限が要るかは、docs に書かれておらず確かめていない。デプロイが Flagship の binding で断られたら、API トークンに Flagship の読み取りの権限を足す。

オーナーは、このデプロイより前にフラグに入れておく。入れる前にデプロイすると、オーナーの画面からも ToDo が消える（記録は残り、入れると元のまま出る）。

## Consequences

- タスクの API と ToDo の設定と `/api/me` は、要求ごとに Flagship を1回評価する。記入の書き込みは、応答のあとに1回評価する。
- Web は、ホームをフラグを待たずに出し、`/api/me` を読み終えてから ToDo を出す（5 秒以内に答えなければオフ）。フラグがオンの人には、読み込みの直後に ToDo が現れる。
- 評価に失敗したり時間がかかったりすると、フラグがオンの人にもその要求の間は ToDo が出ない（オフとして動く）。記録は変わらない。
- 前の版のアプリ（Mac と、開いたままの Web のタブ）は、フラグがオフの人には ToDo の設定を無効と見せ、有効にしようとするとエラーを出す。タスクの API は 403 で断られる。
- API のエラーの種類に `TASK_FLAG_OFF`（403）が増える（TS の `API_ERROR_CODES`、Swift の `ApiErrorCode`）。
- ローカルの開発サーバーでは、フラグを作るまで ToDo が出ない。

## Considered Options

- 許可するユーザーの ID を secret や D1 の表に置く: 切り替えるたびに secret を入れ直すか、表を書き換える手段を作ることになる。割合での段階的な公開もあとから足せない。
- メールアドレスで当てる（許可リストと同じ形）: メールアドレスは PII で、Flagship に渡したくない。
- 画面で隠すだけにする: 前の版のアプリや API を直接呼べば使え、判断モデルの費用も止まらない。
- UserDO の中でフラグを評価する: フラグの評価が Worker と UserDO の2か所に分かれる。Worker で評価し、オンのときだけ UserDO に頼めば足りる。
- 記入を書く前にフラグを評価して UserDO に渡す: 記入の応答と書いた時刻が Flagship の遅れを待ち、オフの人の記入でも UserDO が判断の用意をし直していた。
