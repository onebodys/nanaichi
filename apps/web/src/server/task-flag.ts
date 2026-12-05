import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { Result } from "@praha/byethrow";
import { TaskFlag } from "../domain/task-flag.ts";
import { respond } from "./api-response.ts";
import { sessionOf, type AppEnv } from "./hono-context.ts";

/** Cloudflare Flagship のフラグのキー（ADR 0038）。ルールはユーザーの ID（`userId`）だけで当てる */
export const TASK_FLAG_KEY = "tasks";

/** Flagship が答えないときに、タスクの API と `/api/me` を待たせ続けないための上限。過ぎたらオフとして続ける */
export const TASK_FLAG_TIMEOUT_MS = 1_000;

/**
 * ToDo の機能フラグ（GLOSSARY）を、ユーザーの ID で評価する。評価できなければオフ（ADR 0038）。
 *
 * context にはユーザーの ID だけを渡す。メールアドレス（PII）は当てる条件にも context にも使わない。
 * Flagship は、フラグがない・型が違うなどの失敗では既定値（false）を返し、想定外の失敗では例外を投げる。
 * 例外と、上限の時間までに答えないときもオフにする
 */
export const evaluateTaskFlag = async (
  flags: Pick<Flagship, "getBooleanValue">,
  userId: string,
): Promise<TaskFlag> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<TaskFlag>((resolve) => {
    timer = setTimeout(() => {
      console.warn("ToDo の機能フラグの評価が時間内に終わらず、オフとした");
      resolve(TaskFlag.off);
    }, TASK_FLAG_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      flags.getBooleanValue(TASK_FLAG_KEY, false, { userId }).then(TaskFlag.of),
      timedOut,
    ]);
  } catch (error) {
    console.warn("ToDo の機能フラグを評価できず、オフとした", {
      error: error instanceof Error ? error.name : "unknown",
    });
    return TaskFlag.off;
  } finally {
    clearTimeout(timer);
  }
};

/** ログイン中のユーザーの ToDo の機能フラグ。`requireSession` を通ったリクエストでのみ呼ぶ */
export const taskFlagOf = (c: Context<AppEnv>): Promise<TaskFlag> =>
  evaluateTaskFlag(c.env.FLAGS, sessionOf(c).user.id);

/**
 * ToDo の機能フラグがオフの人のタスクの API を、UserDO を呼ばずに断る（403、ADR 0038）。
 * 記録したタスクには触れないので、オンにすると元のまま出る
 */
export const requireTaskFlag = createMiddleware<AppEnv>(async (c, next) => {
  const allowed = TaskFlag.ensureOn(await taskFlagOf(c));
  if (Result.isFailure(allowed)) {
    return respond(c, allowed);
  }
  await next();
});
