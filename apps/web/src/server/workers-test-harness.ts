import {
  applyD1Migrations,
  createExecutionContext,
  reset,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import * as v from "valibot";
import { vi } from "vite-plus/test";
import { SessionSnapshotJsonSchema } from "../domain/session.ts";
import { app } from "./app.ts";
import { createTestAuth } from "./test-auth.ts";

/**
 * Durable Object を含む API を、Workers ランタイム（workerd）の上で検証するためのテスト用の土台。
 *
 * `auth-test-harness.ts` の Workers 版。Node では UserDO を動かせないので、セッションの API は
 * こちらで確かめる。D1 と UserDO は vitest-plugin が miniflare でローカルに用意する。
 * ログインは Google を通さず、Better Auth 公式の `testUtils` でユーザーとセッションを作る（`test-auth.ts`）。
 */

declare global {
  namespace Cloudflare {
    interface Env {
      /** vitest.workers.config.ts が渡す D1 のマイグレーション */
      readonly TEST_MIGRATIONS: ReadonlyArray<{ name: string; queries: string[] }>;
      // secret（env.ts）。vitest.workers.config.ts の `bindings` が渡す
      readonly BETTER_AUTH_SECRET: string;
      readonly GOOGLE_CLIENT_ID: string;
      readonly GOOGLE_CLIENT_SECRET: string;
      readonly ALLOWED_EMAILS: string;
    }
  }
}

/** アプリが許可しているホスト（`base-url.ts`）。ここ以外からのリクエストは 400 になる */
const ORIGIN = "http://localhost:5173";

/** 空の D1 に本番と同じマイグレーションを当てる。`beforeEach` で呼ぶ */
export const prepareDatabase = async (): Promise<void> => {
  await applyD1Migrations(env.DB, [...env.TEST_MIGRATIONS]);
};

/**
 * 指定したメールアドレスのユーザーを作り、ログイン済みのセッションの cookie とユーザー ID を返す。
 * 許可リスト（vitest.workers.config.ts の `ALLOWED_EMAILS`）に載っているメールアドレスを使う。
 */
export const signInAs = async (
  email: string,
): Promise<Readonly<{ headers: Headers; userId: string }>> => {
  const { headers, userId } = await createTestAuth({
    database: env.DB,
    // vitest.workers.config.ts が渡す `BETTER_AUTH_SECRET` と同じ値
    secret: "test-secret-value-that-is-long-enough",
    baseURL: ORIGIN,
  }).signInAs(email);
  return { headers, userId };
};

/**
 * テストでのレート制限（ADR 0018）。miniflare の本物のレート制限は、窓が実時間の区切りで、テストから時計を動かせない。
 * マシンが混むと、使い切るまでのあいだに区切りをまたいで数が 0 に戻ったり、使い切るのが時間の上限に間に合わなかったりして、
 * 負荷しだいで結果が変わる（Issue #92）。そこで、時刻を見ずに数だけで決める偽物に差し替える。
 * 上限はテストが `limitRequestsTo` で決め、決めていないテストでは常に通す（auth-test-harness.ts と同じ）。
 * 本番の上限と窓（wrangler.jsonc の `ratelimits`）は Cloudflare が数えるもので、ここでは確かめない。
 * 確かめるのは、アプリがリクエストごとに正しいキーで数えさせ、断られたら UserDO を呼ばずに 429 を返すこと。
 */
const rateLimit = {
  limit: Number.POSITIVE_INFINITY,
  /** 制限の種類とキーごとの、通した回数 */
  counts: new Map<string, number>(),
};

const fakeRateLimiter = (name: string): RateLimit => ({
  limit: async ({ key }) => {
    const counted = `${name}:${key}`;
    const passed = rateLimit.counts.get(counted) ?? 0;
    if (passed >= rateLimit.limit) {
      return { success: false };
    }
    rateLimit.counts.set(counted, passed + 1);
    return { success: true };
  },
});

/**
 * テストでの ToDo の機能フラグ（ADR 0038）。ふだんは本物の binding（wrangler.jsonc の `flagship`）が、空のローカルの
 * フラグストアで評価し、既定値のオフを返す。テストはユーザーごとにオンにでき（`turnOnTaskFlagFor`）、評価の失敗も起こせる
 * （`breakTaskFlag`）。そのために `getBooleanValue` だけを差し替え、オンにした人のほかは本物に任せる
 */
type TaskFlagEvaluation =
  | Readonly<{ kind: "ByUserId" }>
  | Readonly<{ kind: "OnForEveryone" }>
  | Readonly<{ kind: "Throws" }>;

const taskFlags: {
  onFor: Set<string>;
  evaluation: TaskFlagEvaluation;
  /** 評価に渡された context。メールアドレスを渡していないことを確かめる */
  contexts: Array<FlagshipEvaluationContext>;
} = { onFor: new Set(), evaluation: { kind: "ByUserId" }, contexts: [] };

const fakeFlags = (real: Flagship): Flagship =>
  new Proxy(real, {
    get: (target, property) =>
      property === "getBooleanValue"
        ? async (flagKey: string, defaultValue: boolean, context?: FlagshipEvaluationContext) => {
            taskFlags.contexts.push(context ?? {});
            switch (taskFlags.evaluation.kind) {
              case "Throws":
                throw new Error("Flagship に届かない（テストの偽物）");
              case "OnForEveryone":
                return true;
              case "ByUserId": {
                const userId = context?.["userId"];
                return typeof userId === "string" && taskFlags.onFor.has(userId)
                  ? true
                  : target.getBooleanValue(flagKey, defaultValue, context);
              }
            }
          }
        : Reflect.get(target, property),
  });

/** このテストのあいだ、ユーザー `userId` の ToDo の機能フラグをオンにする。`afterEach` の `resetStorage` で戻る */
export const turnOnTaskFlagFor = (userId: string): void => {
  taskFlags.onFor.add(userId);
};

/**
 * このテストのあいだ、すべてのユーザーの ToDo の機能フラグをオンにする。フラグではなくタスクの記録を確かめるテストで、
 * ログインのたびにユーザーが変わるときに使う。`resetStorage` で戻る
 */
export const turnOnTaskFlagForEveryone = (): void => {
  taskFlags.evaluation = { kind: "OnForEveryone" };
};

/** オンにしたユーザー `userId` の ToDo の機能フラグを、オフ（ローカルのフラグストアの既定値）に戻す */
export const turnOffTaskFlagFor = (userId: string): void => {
  taskFlags.onFor.delete(userId);
};

/** このテストのあいだ、ToDo の機能フラグの評価を、オンにした人も含めて例外にする。`resetStorage` で戻る */
export const breakTaskFlag = (): void => {
  taskFlags.evaluation = { kind: "Throws" };
};

/** ToDo の機能フラグの評価に渡された context（評価した順） */
export const taskFlagContexts = (): ReadonlyArray<FlagshipEvaluationContext> => [
  ...taskFlags.contexts,
];

const testEnv: Env = {
  ...env,
  USER_RATE_LIMITER: fakeRateLimiter("user"),
  NATIVE_AUTH_RATE_LIMITER: fakeRateLimiter("native-auth"),
  FLAGS: fakeFlags(env.FLAGS),
};

/** このテストのあいだ、レート制限の上限を、制限の種類とキーごとに `limit` 回にする。`afterEach` の `resetStorage` で戻る */
export const limitRequestsTo = (limit: number): void => {
  rateLimit.limit = limit;
};

/** アプリへのリクエストに渡した ExecutionContext。応答のあとに Worker が続ける仕事（`waitUntil`）を待つのに使う */
const executionContexts: Array<ExecutionContext> = [];

const executionContext = (): ExecutionContext => {
  const ctx = createExecutionContext();
  executionContexts.push(ctx);
  return ctx;
};

/**
 * それまでのリクエストで、Worker が応答のあとに続けている仕事（`waitUntil`）がすべて終わるのを待つ。
 * 記入を書いたあとのジャーナルからの完了を UserDO に頼むのは、この仕事（journal-routes.ts、ADR 0038）
 */
export const backgroundWorkFinished = async (): Promise<void> => {
  await Promise.all(executionContexts.splice(0).map((ctx) => waitOnExecutionContext(ctx)));
};

/**
 * D1 と UserDO の中身を消し、レート制限の上限と数と、ToDo の機能フラグを戻す。
 * テスト同士でユーザーやセッションが混ざらないよう `afterEach` で呼ぶ。応答のあとの仕事が残っていれば、終わるのを待ってから消す
 */
export const resetStorage = async (): Promise<void> => {
  await backgroundWorkFinished();
  rateLimit.limit = Number.POSITIVE_INFINITY;
  rateLimit.counts.clear();
  taskFlags.onFor.clear();
  taskFlags.evaluation = { kind: "ByUserId" };
  taskFlags.contexts.length = 0;
  return reset();
};

/**
 * アプリにリクエストする。`origin` を変えれば本番などのホストからとして送れる。
 * レート制限を偽物にした `testEnv` で呼ぶので、Worker の default export（index.ts）ではなく `app` を直接呼ぶ
 */
export const request = (path: string, init?: RequestInit, origin = ORIGIN): Promise<Response> =>
  Promise.resolve(app.fetch(new Request(`${origin}${path}`, init), testEnv, executionContext()));

/**
 * `bindings` を足した環境でアプリにリクエストする。Apple のログインの secret（`APPLE_*`）を足して、
 * Apple を設定した環境にするときに使う（fake-sign-in-providers.ts の `appleBindings`）
 */
export const requestWith =
  (bindings: Readonly<Partial<Env>>) =>
  (path: string, init?: RequestInit): Promise<Response> =>
    Promise.resolve(
      app.fetch(
        new Request(`${ORIGIN}${path}`, init),
        { ...testEnv, ...bindings },
        executionContext(),
      ),
    );

/**
 * 画面が出しているセッションの ID。操作の本文の `session` に添える。画面と同じく、いまのセッションを読んで決める。
 * セッションがなければ、どのセッションでもない ID
 */
export const shownSessionId = async (headers: HeadersInit): Promise<string> => {
  const snapshot = v.parse(
    SessionSnapshotJsonSchema,
    await (await request("/api/session/current", { headers })).json(),
  );
  return snapshot.kind === "Session" ? snapshot.session.id : crypto.randomUUID();
};

/**
 * ユーザー `userId` のいま開いているセッションの ID を、UserDO の記録から直接読む。`shownSessionId` と違い要求を送らないので、
 * 要求ごとに UserDO を1回通る前提のトレースで使う。開いているセッションがなければ、どのセッションでもない ID
 */
export const openSessionId = (userId: string): Promise<string> =>
  runInDurableObject(
    env.USER_DO.getByName(userId),
    (_, state) =>
      state.storage.sql
        .exec<{ id: string }>("SELECT id FROM sessions WHERE ended_at IS NULL")
        .toArray()[0]?.id ?? crypto.randomUUID(),
  );

/**
 * `headers` で数えられるレート制限を使い切る。通った回数と、弾かれた応答を返す。
 * 既定はログイン中のユーザーの制限（ADR 0018）で、`path` を変えればほかの制限も使い切れる。
 * 上限は先に `limitRequestsTo` で決めておく。1回ずつ送り、弾かれるまで続ける
 */
export const exhaustRateLimit = async (
  headers: Headers,
  path = "/api/session/current",
): Promise<Readonly<{ passed: number; rejected: Response }>> => {
  if (rateLimit.limit === Number.POSITIVE_INFINITY) {
    throw new Error("先に limitRequestsTo で上限を決める");
  }
  for (let passed = 0; passed <= rateLimit.limit; passed++) {
    const res = await request(path, { headers, redirect: "manual" });
    if (res.status === 429) {
      return { passed, rejected: res };
    }
  }
  throw new Error("レート制限に達しなかった");
};

/**
 * 非同期に起きることを、起きるまで待って確かめる。`vi.waitFor` の既定の上限（1 秒）では、
 * マシンが混んでいるとき（push 時のフックが並行して走るなど）に、正しく動いていても時間切れで落ちる（Issue #31）。
 * 上限は振る舞いの検証ではなく、起きないまま止まったテストを見つけるためのもの（`vitest.workers.config.ts` の
 * `testTimeout` と同じ考え方）
 */
export const eventually = <T>(assertion: () => T | Promise<T>): Promise<T> =>
  vi.waitFor(assertion, { timeout: 10_000 });

/**
 * 同期の WebSocket に届いた同期メッセージ（文字列）を、届いた順にためる。`pong` はためない。
 *
 * `flush` は、それまでに UserDO がこの接続へ送った同期メッセージがすべて届くのを待つ。`ping` を送り、`pong` が
 * 返るのを待つ。UserDO は要求に応える前に同期メッセージを送り（user-do.ts の `#execute`）、WebSocket は送った順に
 * 届くので、`pong` より前に送られたものは `pong` より先に届いている。「届かない」ことを確かめるときも、
 * 時間を区切って待たずにこの出来事を待つ（Issue #132）。`pong` が届く前に接続が切れたら、テストの時間の上限まで
 * 待たずにその場で失敗する
 */
export const listenSync = (ws: WebSocket) => {
  const received: Array<string> = [];
  const waitingPongs: Array<Readonly<{ resolve: () => void; reject: (error: Error) => void }>> = [];
  ws.addEventListener("message", (event) => {
    const data = typeof event.data === "string" ? event.data : "(binary)";
    if (data === "pong") {
      waitingPongs.shift()?.resolve();
      return;
    }
    received.push(data);
  });
  const failWaiting = (reason: string) => () => {
    for (const { reject } of waitingPongs.splice(0)) {
      reject(new Error(reason));
    }
  };
  ws.addEventListener("close", failWaiting("pong が届く前に同期の WebSocket が閉じた"));
  ws.addEventListener("error", failWaiting("pong が届く前に同期の WebSocket でエラーが起きた"));
  const flush = () =>
    new Promise<void>((resolve, reject) => {
      waitingPongs.push({ resolve, reject });
      ws.send("ping");
    });
  return { received, flush };
};
