import type { Context } from "hono";
import { Hono } from "hono";
import type { DeletedAccount } from "../domain/deleted-account.ts";
import { appleTokensOf, revokeAppleTokens } from "./apple-token-revocation.ts";
import { authConfigFor } from "./auth-context.ts";
import { type AppEnv, sessionOf } from "./hono-context.ts";

/** D1 の `user` の行を消す。`session`・`account`・MCP の OAuth の行は外部キーの連鎖で、`nativeAuthCode` は `session` から連鎖して消える */
const deleteUserRow = async (db: D1Database, userId: string): Promise<void> => {
  await db.prepare(`delete from "user" where "id" = ?`).bind(userId).run();
};

/**
 * アカウントを削除する（GLOSSARY「アカウントの削除」、ADR 0037）。
 *
 * 途中で失敗しても、もう一度消せば消し切れるよう、ログインを支える D1 の `user` を最後に消す。
 * それより前の UserDO の記録と Apple のトークンは、何度消しても同じ結果になる。
 * Apple の失効は失敗しても進める（`revokeAppleTokens` がログに残す）。
 */
const deleteAccount = async (c: Context<AppEnv>, userId: string): Promise<void> => {
  const appleTokens = await appleTokensOf(c.env.DB, userId);
  await c.env.USER_DO.getByName(userId).deleteAllRecords();
  await revokeAppleTokens(authConfigFor(c).apple, appleTokens, new Date());
  await deleteUserRow(c.env.DB, userId);
};

/**
 * `DELETE /api/account`。ログインしているその人のアカウントを消す。確かめは画面が1回だけ出し、ここでは
 * もう一度のログインを求めない（Better Auth の `deleteUser` の「新しいセッションでないと断る」を使わない理由、ADR 0037）
 */
export const accountRoutes = new Hono<AppEnv>().delete("/account", async (c) => {
  await deleteAccount(c, sessionOf(c).user.id);
  return c.json({ deleted: true } satisfies DeletedAccount);
});
