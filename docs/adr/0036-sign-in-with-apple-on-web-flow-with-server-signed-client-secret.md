# Apple のログインは Web の流れのまま足し、client secret はサーバーが鍵から作り、同じメールアドレスなら同じユーザーにつなぐ

App Store に出すとき、Google のログインを置くなら Sign in with Apple も置く（ADR 0015・0028）。これまでログインは Google だけだった（Issue #131）。

## 決めたこと

### Web とアプリで同じ、Better Auth の Apple のログイン

- Better Auth の `socialProviders.apple` を足す。Apple に渡す client_id は Web 用の Services ID。画面（`/login` の「Appleでサインイン」）も iPhone のアプリも、この Web の流れを通る。
- アプリは純正の Apple のボタン（`ASAuthorizationAppleIDButton`）を使わず、Google と同じく `ASWebAuthenticationSession` で Apple のログインの画面を開く。ADR 0029 の流れ（使い捨てのコード、`?flow=` の印、Bearer）はそのまま使う。
- `GET /api/native-auth/start` に `provider` を足す。`google` か `apple` で、無ければ `google`（Apple を選べる前のアプリ）、知らない値は 400 `INVALID_REQUEST`。
- Mac のアプリは凍結しているので（Issue #140）、Google の「ログインして同期」のまま変えない。

### client secret はサーバーが鍵から作る

Apple の client secret は、Sign in with Apple のキー（.p8）で署名した ES256 の JWT で、最長 6 か月で切れる。作った値を secret に入れておくと、オーナーが半年ごとに作り直して入れ直すことになる。そこで secret には鍵そのものを入れ、サーバーが作る。

- secret は `APPLE_CLIENT_ID`（Services ID）・`APPLE_TEAM_ID`・`APPLE_KEY_ID`・`APPLE_PRIVATE_KEY`（.p8 の中身）の4つ。入れ方は docs/SETUP.md。
- Better Auth の、ログイン先の設定を非同期の関数で渡す形を使い、Apple のログインに関わる経路（`/api/auth/sign-in/social`・`/api/auth/callback/apple`・`/api/native-auth/start?provider=apple`）のリクエストだけで `socialProviders.apple` を組み立て、関数の中で JWT を作る（`auth-context.ts`・`apple-client-secret.ts`）。期限は 10 分。`iss` はチーム ID、`sub` は Services ID、`aud` は `https://appleid.apple.com`、ヘッダの `kid` は Key ID。セッションの確かめだけの `/api/me` や `/.well-known/*` では組み立てないので、設定不備や鍵破損のときに無関係な全リクエストでエラーログが出続けることもない。
- 4つとも無ければ Apple のログインを出さない（ローカルの開発サーバー・PR のプレビュー・テスト）。Google とテスト用のログインは今までどおり動く。
- 1つでもあれば4つとも検証し、足りない・形が違えば Apple のログインだけを出さず、どの項目をどう直すかをログに出す（値は出さない）。ほかの secret のように認証の設定全体を誤り（500）にはしない。Apple を選んでいない人の Google のログインや、ログイン済みのセッション・Bearer まで止めることになるため。`secret put` を1つずつ打つと、そのあいだ Apple の設定が足りない版が出るので、手順は4つを1回で入れる `secret bulk` にする。
- 鍵が読めずに JWT を作れないときは、Apple のログインだけを出さず、エラーをログに出す。Better Auth はインスタンスを作るときにすべてのログイン先の関数を待つので、ここで例外を投げると Google のログインも API もすべて止まる。
- 出していないログイン先を選ばれたら、画面は「ログインを始められませんでした。」と出し、アプリの `start` は流れの cookie を置かずに `nanaichi://auth/callback?error=SIGN_IN_FAILED` へ戻す（ブラウザに 500 の画面を残さない）。

### Apple はフォームの POST で戻る

Apple はログインを終えると、`appleid.apple.com` のページから `/api/auth/callback/apple` へフォームを POST する（`response_mode=form_post`）。

- Better Auth は、その POST の中身を同じ URL への GET のクエリに載せ替えてリダイレクトし、GET の側で state を確かめる。ほかのサイトからの POST には SameSite=Lax の cookie（Better Auth の state、ADR 0029 の流れの cookie）が載らないが、リダイレクトのあとのトップレベルの GET には載る。そのあとは Google と同じく、state に預けた callbackURL（アプリなら `?flow=` の印つき）へ戻すので、ADR 0029 の確かめ（cookie、印、`start` のあとのセッション、許可リスト）はそのまま効く。交換コードの扱い（60 秒・1回・code_verifier）も変わらない。
- `trustedOrigins` は関数形にし、Apple が設定済みで `POST /api/auth/callback/apple` のときだけ `https://appleid.apple.com` を信頼する。Better Auth は cookie が載った POST の Origin を確かめる。SameSite=None の cookie（Cloudflare などが付ける）があればこの POST にも載り、Apple の Origin を断ってしまう。一方、静的配列で常時信頼すると `sign-out` や `callbackURL`・MCP の動的クライアント登録にも Apple の Origin が広がってしまう。
- Better Auth はテストの中（NODE_ENV=test）では Origin と CSRF の確かめを既定で止める。`advanced.disableOriginCheck: false` を明示して、テストでも本番と同じに確かめる（本番では既定と同じ）。

### 同じメールアドレスなら同じユーザーにつなぐ

- Google と Apple で同じメールアドレスのアカウントから入ると、同じユーザー（同じアカウントの記録）になる。Better Auth の既定の、暗黙のつなぎ方を使う。つなぐのは、ログイン先が確かめ済み（`email_verified`）と言い、作ってあるユーザーのメールアドレスも確かめ済みのときだけ。設定には `account.accountLinking.enabled: true` を明示しておく。
- D1 は対話トランザクション非対応のため、既存ユーザーへの初回連携が同時に走ると同じ `(providerId, accountId)` の行が2件入りうる（重複すると Better Auth の `findAccountOwnerByKey` が以後のログインをすべて壊す）。`account` に `(providerId, accountId)` の一意インデックスを張り（`migrations/0004-account-provider-unique.sql`）、競合した片方だけ `unable_to_link_account` で安全に失敗させる。
- Apple は初回認可時の `form_post` にしか名前を送らず、利用者が名前を消すこともできる。名前が空のままユーザーを作ると Web・iPhone の表示が空欄になるので、`mapProfileToUser` でメールアドレスの `@` より前をフォールバックに使う。
- Apple の「メールを非公開」で来た中継用のアドレス（`…@privaterelay.appleid.com`）は、どのユーザーとも一致しないので別の人として扱う。許可リストに無ければ、ユーザーを作る前に断られる（Web は `/login?error=EMAIL_NOT_ALLOWED`、アプリは `EMAIL_NOT_ALLOWED`）。
- つなぐための画面（ログインしたまま、別のログイン先のアカウントを足す）は作らない。
- 許可リスト（`guardUserCreation`）は、ユーザーを作る直前のデータベースのフックなので、ログイン先によらず効く。

## Consequences

- 本物の Apple のログインは手元では試せない。Apple は戻り先に localhost や http を登録できない。テストは、Apple の画面とトークンのエンドポイント（Better Auth が `globalThis.fetch` で呼ぶ）だけを偽物にした結合テストで、フォームの POST から state の確かめ、ユーザーを作る・つなぐ、許可リスト、アプリのコードと引き換えまでを歩く（`fake-sign-in-providers.ts`、`apple-sign-in.test.ts`、`native-auth-apple.test.ts`）。偽の Apple は client secret の署名と `iss`・`sub`・`aud`・`kid` を確かめ、違えば本物と同じく `invalid_client` で断る。本物のログインは、オーナーが本番で確かめる。
- JWT の署名は、Apple のログインに関わる経路（`/api/auth/sign-in/social`・`/api/auth/callback/apple`・`/api/native-auth/start?provider=apple`）のリクエストごとに1回する。鍵の読み込みと ES256 の署名1回で、D1 などの往復はなく、手元の Node で1回あたり約 0.1 ms だった（2026-12-02）。重くなれば、isolate の中で期限まで使い回す。
- Apple は、その人が初めてログインしたときだけ名前とメールアドレスを `user` として POST に載せる。Better Auth が GET に載せ替えるので、そのリダイレクトの URL のクエリに名前とメールアドレスが入り、Workers Logs（`observability`）に残りうる。Better Auth の作りに頼っているところなので、ここでは変えない。
- Better Auth を上げて、POST を GET に載せ替える作りや state の置き方が変わると、Apple のログインのテストが落ちる。
- アカウントを消すとき（#7）は、Apple のトークンの失効（Apple の `revoke`）も要る。App Store に出す前に #7 で扱う。
- Apple のメールアドレスが中継用のものだと、Google のアカウントとはつながらない。同じ人でも、許可リストに中継用のアドレスを足せば別のアカウントになる。

## Considered Options

- **アプリは純正の Sign in with Apple（`ASAuthorizationAppleIDButton` と id_token）にする**: ブラウザの画面を挟まずに済むが、id_token を受けてセッションのトークンを渡す別の入口がサーバーに要り、ADR 0029 の流れと二本立てになる。Google と同じ流れにまとめる。
- **作った client secret を secret に入れる**: サーバーで署名しなくて済むが、6 か月で切れて、オーナーが作り直して入れ直すことになる。
- **作った client secret を isolate の中で使い回す**: リクエストごとの署名が減るが、状態を持つ。署名は軽いので、今は作り直す。
- **`APPLE_*` が足りない・形が違えば、認証の設定全体を誤りにする**（ほかの secret と同じ）: 入れ忘れにはすぐ気づけるが、Apple を選んでいない人のログインやセッションまで 500 で止まる。Apple のログインだけを出さず、直し方をログに出す。
- **Google と Apple を信頼するログイン先（`trustedProviders`）にしてつなぐ**: メールアドレスを確かめていなくてもつながってしまう。既定の、確かめ済みどうしだけをつなぐ形にする。
