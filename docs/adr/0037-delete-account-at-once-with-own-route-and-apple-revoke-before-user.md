# アカウントはすぐ消し、自前の経路で UserDO と Apple のトークンを先に、D1 の user を最後に消す

App Store の審査の決まりは2つある。アカウントを作れるアプリは、アプリの中からアカウントを削除できること。Sign in with Apple を使うアプリは、削除のときに Apple のトークンを失効させること（Apple の `revoke`）。ADR 0036 の Consequences で、#7 に残していた（Issue #162 に切り出した）。

## 決めたこと

### すぐ消し、確かめは1回だけ

- 取り消せる期間（猶予）は置かない。消す前の書き出しも作らない（書き出しは #2 で別に考える）。
- 画面は、消えるもの（タイマーの記録・ジャーナル・タスク・設定、MCP の連携の許可、ほかの端末のログイン）を書いた確かめを1回出し、「削除する」で消す。もう一度のログインや文字の入力は求めない。
- Web は設定画面の、iPhone はアカウントの画面の、アカウントの欄に置く。Mac は凍結中なので置かない（ADR 0035）。

### Better Auth の `deleteUser` を使わず、`DELETE /api/account` を足す

- Better Auth の `deleteUser` は、パスワードもメールの確かめも使わない設定では、セッションが新しくないと（`session.freshAge`、既定で1日）断る。ログインしたのが1日より前の人は、もう一度ログインしないと消せない。`freshAge` を 0 にすると、ほかの「新しいセッションでないと断る」経路の確かめも一緒に外れる。
- `deleteUser` の `beforeDelete` で UserDO と Apple を消すには、Better Auth のインスタンスに Durable Object のバインディングを渡すことになり、`createAuth` が認証の外の都合を持つ。
- そこで `requireSession` の後ろ（app.ts）に `DELETE /api/account` を足す。ログインの確かめ・許可リスト・ユーザーごとのレート制限は、ほかの `/api/*` と同じものが効く。Web は cookie、アプリは Bearer で呼ぶ。
- ユースケースはサーバーの外の都合（UserDO・D1・Apple）を順に呼ぶだけで、純粋な判断を持たないので、`workflows/` にせず `server/account-routes.ts` に置く。

### 消す順番

途中で失敗しても、もう一度押せば消し切れるようにする。ログインを支える D1 の `user` を最後に消せば、それより前で失敗しても、まだログインしたまま同じ要求を送り直せる。

1. D1 の `account` から、Apple のトークン（refresh token、無ければ access token）を読む。
2. UserDO の記録をすべて消す（`deleteAllRecords`）。開いている同期の WebSocket を閉じ、自動終了の alarm を外し、`storage.deleteAll()` で SQLite ごと消してから、削除した印（`account_deleted` のテーブル）を置く。印がある UserDO は、休止から起き直してもテーブルを作り直さず、記録の読み書きを例外で断り（500）、同期の WebSocket も受けない（410）。D1 の `user` を消し終える前に認証を通った要求が、あとから届いて記録を書き戻したり、閉じたあとに同期の接続を開いたりしないようにするため。印はテーブル1つと時刻1つで、記録は含まない。印があれば、続けての削除は消し直さない（消し直すと印も消え、置き直す前に止まると、起き直した UserDO が記録を作り直せる）。削除と起き直しは、自動終了の alarm の TLA+ のモデル（`specs/auto-end-alarm`、`DeletedStaysEmpty`）でも確かめる。
3. Apple のトークンを失効させる（下の節）。
4. D1 の `user` の行を消す。`session`・`account`・MCP の OAuth の行（`oauthConsent`・`oauthRefreshToken` など）は外部キーの連鎖で、`nativeAuthCode` は `session` からの連鎖で一緒に消える。

2 と 3 は何度やっても同じ結果になる（消したものを消す、失効したものを失効させる）。

### Apple の失効は失敗しても進める

- `account` に `providerId = apple` の行がある人だけ、`https://appleid.apple.com/auth/revoke` を呼ぶ。client secret はログインと同じく鍵から作る（ADR 0036）。client_id は Services ID。
- 失効が断られても、届かなくても（10 秒で打ち切る）、client secret を作れなくても、アカウントは消す。失敗はログに残し、トークンと client secret は出さない（Apple の返す `error` の種類と HTTP のステータスだけ）。
- Apple の設定が無い環境（ローカル・PR のプレビュー・テスト）や設定が読めないときは呼ばずに消し、警告をログに出す。
- Google のトークンは失効させない（審査の決まりにない）。

### 消したあと

- 画面はログアウトと同じ流れになる。Web はホームに戻り、この端末の記録を開く（ADR 0019）。iPhone は手元のトークンを消して同期を閉じ、この端末の記録先に戻る。Watch は記録先の切り替えに付いてくる。
- ほかの端末の cookie と Bearer は、D1 の `session` が消えるので次の通信で 401 になり、ログインが切れた扱いになる。MCP のアクセストークンは JWT で D1 を引かずに確かめるが、MCP のルートは毎回 `user` を引くので、消したあとは 403 になる。
- 同じ Google や Apple のアカウントでまたログインすると、新しいユーザー ID の空のアカウントになる。UserDO はユーザー ID ごとなので、前の記録は見えない。

## Consequences

- 確かめが1回なので、ログインしたままの端末を他人に触られると、その人に消されうる。もう一度のログインを求めないと決めたことの裏返しで、取り消しもできない。
- 消す途中で失敗すると、記録だけ消えてアカウントとログインが残ることがある。その間は UserDO が削除した印を持つので、記録の読み書きは 500 で断られる。画面は失敗を出すので、もう一度押せば消し切れる。
- 失効させる Apple のトークンは、UserDO を消す前に D1 から読む。その後、D1 の `user` を消すまでの短い間に、同じ人が別の端末で Apple のログインを終えて Apple のアカウントをつなぐと、そのトークンは失効させずに消える。失効は失敗しても進めると決めた（試みる）ので、この競合は閉じない。閉じるには、消している間の Apple のつなぎを断る仕組みが Better Auth のフックに要る。
- D1 は外部キーの連鎖で消すので、Better Auth を上げて表や外部キーの形が変わると、消し残しが出うる。結合テスト（`account-api.workers.test.ts`、`mcp-api.workers.test.ts`）が、`user`・`session`・`account`・`nativeAuthCode`・MCP の行が残らないことを確かめる。
- 本物の Apple の失効は、手元では試せない。テストは、Apple の失効の先を偽物（`fake-sign-in-providers.ts`）にして、client secret の署名と `iss`・`sub`・`aud`・`kid`、送るトークンとその種類を確かめる。本物は、オーナーが本番で確かめる。
- iPhone の画面は XCUITest を足さず、オーナーが TestFlight で確かめる。

## Considered Options

- **Better Auth の `deleteUser` を使い、`session.freshAge` を 0 にする**: 消す経路を Better Auth に任せられるが、`freshAge` はほかの経路の確かめにも効き、UserDO を消すためにバインディングを `createAuth` に持ち込む。
- **D1 の `user` を先に消し、UserDO と Apple はあとで消す（`waitUntil` や再試行の仕組み）**: すぐログアウトさせられるが、UserDO や Apple で失敗すると、ログインできないまま記録とトークンが残り、もう一度押して消し切ることができない。
- **取り消せる期間を置く**: 誤って消したときに戻せるが、消すまでの記録の置き場所と、期間が過ぎたら消す仕組みが要る。オーナーはすぐ消すと決めた（2026-12-04）。
