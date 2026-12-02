-- 同じログイン先の同じアカウントが重複して紐づかないようにする（ADR 0036）。
--
-- 0001-better-auth.sql の account には (providerId, accountId) の一意制約がない。
-- account.accountLinking.enabled を有効にすると、既存ユーザーへの初回連携が同時に走ったとき
-- D1 は対話トランザクション非対応のため同じ (providerId, accountId) の行が2件入りうる。
-- 重複行があると Better Auth の findAccountOwnerByKey が以後ずっと例外を投げ、そのログイン先で
-- ログインできなくなる。一意インデックスがあれば競合した片方だけ unable_to_link_account で
-- 安全に失敗し、以後のログインは壊れない。
-- これまで本番では Google だけで user.email が一意であり、重複があればすでに Google ログインが
-- 壊れていたため、既存データに重複はない前提で張る（万一重複があればデプロイ前にマイグレーションで止まる）。
--
-- 適用: `wrangler d1 migrations apply nanaichi --local` / `--remote`

create unique index "account_providerId_accountId_uidx" on "account" ("providerId", "accountId");
