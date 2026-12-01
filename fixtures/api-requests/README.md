# 前の版のアプリのリクエストの例

Web・iPhone（Watch の頼みも iPhone が送る）・Mac の画面が API に送るリクエストの例。1つのファイルが1つのエンドポイントにあたる。前の版のアプリだけが送る形も消さずに残す（AGENTS.md「前の版のアプリのリクエストを断らない」、ADR 0034）。
`apps/web/src/server/previous-app-requests.workers.test.ts` が、すべての例を本番と同じ経路に送り、断られないことを確かめる。

```json
{
  "endpoint": "POST /api/session/commands",
  "requests": [
    { "name": "誰が送る、どんな形か（日本語）", "path": "/api/session/commands", "body": {} }
  ]
}
```

- `path` はクエリを含めて、画面が符号化して送るとおりに書く。本文のないリクエストは `body` を書かない。
- 例が前提にする記録（開いているセッション、パスの ID の記入やタスク）は、テストが今の版の API で用意する。サーバーが決める値（`session` に添える、開いているセッションの ID）は、テストがその値に差し替える。前提の要るエンドポイントを足したら、テストの `preparations` に用意を足す。
