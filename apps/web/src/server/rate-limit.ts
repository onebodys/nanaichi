import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { ApiErrorBody } from "../domain/api-error.ts";
import { sessionOf, type AppEnv } from "./hono-context.ts";

/** 制限の窓の長さ（秒）。wrangler.jsonc の `ratelimits` の `period` と同じ値 */
const USER_PERIOD_SECONDS = 10;
const NATIVE_AUTH_PERIOD_SECONDS = 60;
const SIGN_IN_PERIOD_SECONDS = 60;

/**
 * 判断モデル（Workers AI、ADR 0026）を呼ぶリクエストを、ほかのリクエストの何回分に数えるか（ADR 0038）。
 * Worker の段階ではタスク設定があるかわからないので、判断モデルを呼ばない記入も同じに数える
 */
const JUDGED_REQUEST_WEIGHT = 10;

const rejectIfOverLimit = async (
  c: Context<AppEnv>,
  limiter: RateLimit,
  key: string,
  periodSeconds: number,
  delta = 1,
): Promise<Response | undefined> => {
  const { success } = await limiter.limit({ key, delta });
  if (success) {
    return undefined;
  }
  return c.json({ error: "RATE_LIMITED" } satisfies ApiErrorBody, 429, {
    "Retry-After": String(periodSeconds),
  });
};

/**
 * ユーザーごとのリクエストの数を数え、制限（wrangler.jsonc の `ratelimits`）を超えていれば 429 の応答を返す（ADR 0018）。
 * 超えていなければ `undefined`。UserDO を呼ぶ前に確かめ、DO へのリクエストと課金が膨らまないようにする。
 */
export const rejectIfRateLimited = (
  c: Context<AppEnv>,
  userId: string,
): Promise<Response | undefined> =>
  rejectIfOverLimit(c, c.env.USER_RATE_LIMITER, userId, USER_PERIOD_SECONDS);

/**
 * まだユーザーが決まらない入口で数えるキー。接続元の IP。
 * Cloudflare を通るリクエストには必ず `cf-connecting-ip` が付く。付かない（空も含む）のはローカルの開発とテストだけで、まとめて数える
 */
const clientKeyOf = (c: Context<AppEnv>): string => {
  const ip = c.req.header("cf-connecting-ip");
  return ip === undefined || ip === "" ? "local" : ip;
};

/** 判断モデルを呼ぶのは記入（`POST /api/journal-entries`、journal-routes.ts）だけ */
const weightOf = (c: Context<AppEnv>): number =>
  c.req.method === "POST" && c.req.path === "/api/journal-entries" ? JUDGED_REQUEST_WEIGHT : 1;

/** 画面のセッションで使う `/api/*` の制限。`requireSession` の後ろにつなぐ（app.ts） */
export const limitRequestsPerUser = createMiddleware<AppEnv>(async (c, next) => {
  const rejected = await rejectIfOverLimit(
    c,
    c.env.USER_RATE_LIMITER,
    sessionOf(c).user.id,
    USER_PERIOD_SECONDS,
    weightOf(c),
  );
  if (rejected !== undefined) {
    return rejected;
  }
  await next();
});

/**
 * ネイティブアプリのログイン（`/api/native-auth/*`、ADR 0029）の制限。まだユーザーが決まらないので、接続元の IP で数える。
 * `start` は Better Auth の API を直接呼ぶので Better Auth のレート制限を通らず、1回ごとに D1 に state の行を書く。
 */
export const limitNativeAuthPerClient = createMiddleware<AppEnv>(async (c, next) => {
  const rejected = await rejectIfOverLimit(
    c,
    c.env.NATIVE_AUTH_RATE_LIMITER,
    clientKeyOf(c),
    NATIVE_AUTH_PERIOD_SECONDS,
  );
  if (rejected !== undefined) {
    return rejected;
  }
  await next();
});

/**
 * ログイン前の入口（Web のログインの開始・コールバック、MCP の動的クライアント登録）の制限（ADR 0038）。
 * まだユーザーが決まらないので、`limitNativeAuthPerClient` と同じく接続元の IP で数える
 */
export const limitSignInPerClient = createMiddleware<AppEnv>(async (c, next) => {
  const rejected = await rejectIfOverLimit(
    c,
    c.env.SIGN_IN_RATE_LIMITER,
    clientKeyOf(c),
    SIGN_IN_PERIOD_SECONDS,
  );
  if (rejected !== undefined) {
    return rejected;
  }
  await next();
});
