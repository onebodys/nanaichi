# 前の版のアプリのリクエストの例

Web・iPhone（Watch の頼みも iPhone が送る）・Mac のアプリが API に送るリクエストの例。1つのファイルが1つのエンドポイントにあたる。前の版のアプリだけが送る形も消さずに残す（AGENTS.md「前の版のアプリのリクエストを断らない」、ADR 0034）。
`apps/web/src/server/previous-app-requests.workers.test.ts` が、すべての例を本番と同じ経路に送り、断られないことを確かめる。

```json
{
  "endpoint": "POST /api/session/commands",
  "requests": [
    {
      "name": "どんな形か（日本語）",
      "apps": ["Web", "iPhone", "Mac"],
      "path": "/api/session/commands",
      "body": {}
    }
  ]
}
```

- `apps` は送るアプリ。Web は cookie で、iPhone・Mac は Bearer トークンで送る。ログインの前に送るエンドポイントは `"signedIn": false` にする。
- `path` はクエリを含めて、アプリが符号化して送るとおりに書く。本文のないリクエストは `body` を書かない。認証以外のヘッダーは `headers` に書き、Origin は本番の `https://nanaichi.app` にする（テストが送り先に差し替える）。
- 例が前提にする記録（操作できる状態のセッション、パスの ID の記入やタスク）は、テストが今の版の API で用意する。サーバーが決める値（`session` に添える開いているセッションの ID、ログインのコード）は、テストが差し替える。前提の要るエンドポイントや操作を足したら、テストの `preparations` と `operableStates` に用意を足す。
