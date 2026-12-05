import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import * as v from "valibot";
import { ApiErrorBodyJsonSchema } from "../domain/api-error.ts";
import {
  exhaustRateLimit,
  limitRequestsTo,
  prepareDatabase,
  request,
  resetStorage,
  signInAs,
} from "./workers-test-harness.ts";

/** テストでの上限。本番の上限（wrangler.jsonc）は Cloudflare が数えるので、少ない回数で確かめる（workers-test-harness.ts） */
const LIMIT = 3;

/** 本番のユーザーごとの上限（wrangler.jsonc の `USER_RATE_LIMITER`。wrangler-config.test.ts）。記入の重みを、本番の数で確かめる */
const USER_LIMIT = 100;
/** 本番のログイン前の入口の上限（wrangler.jsonc の `SIGN_IN_RATE_LIMITER`。wrangler-config.test.ts） */
const SIGN_IN_LIMIT = 20;

const ORIGIN = "http://localhost:5173";

beforeEach(async () => {
  await prepareDatabase();
});

afterEach(async () => {
  await resetStorage();
});

describe("UserDO へのリクエストの制限", () => {
  beforeEach(() => {
    limitRequestsTo(LIMIT);
  });

  test("上限の回数までは通り、超えると 429 と RATE_LIMITED と Retry-After を返す", async () => {
    const { headers } = await signInAs("me@example.com");

    const { passed, rejected } = await exhaustRateLimit(headers);

    expect(passed).toBe(LIMIT);
    expect(rejected.headers.get("retry-after")).toBe("10");
    expect(v.parse(ApiErrorBodyJsonSchema, await rejected.json()).error).toBe("RATE_LIMITED");
  });

  test("制限に達したあとのセッションの開始は UserDO に届かず、セッションは始まらない", async () => {
    const { headers, userId } = await signInAs("me@example.com");
    await exhaustRateLimit(headers);

    const res = await request("/api/session", {
      method: "POST",
      headers: { cookie: headers.get("cookie") ?? "", "content-type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID() }),
    });

    expect(res.status).toBe(429);
    const sessions = await runInDurableObject(env.USER_DO.getByName(userId), (_, state) =>
      state.storage.sql.exec("SELECT COUNT(*) AS n FROM sessions").one(),
    );
    expect(sessions["n"]).toBe(0);
  });

  test("制限はユーザーごとに数え、ほかのユーザーには影響しない", async () => {
    const me = await signInAs("me@example.com");
    const someone = await signInAs("someone@example.com");
    await exhaustRateLimit(me.headers);

    const res = await request("/api/session/current", { headers: someone.headers });

    expect(res.status).toBe(200);
  });

  test("同期の WebSocket の接続も数える", async () => {
    const { headers } = await signInAs("me@example.com");
    await exhaustRateLimit(headers);

    const res = await request("/api/ws", {
      headers: {
        cookie: headers.get("cookie") ?? "",
        upgrade: "websocket",
        origin: "http://localhost:5173",
      },
    });

    expect(res.status).toBe(429);
  });
});

describe("判断モデルを呼ぶ記入の重み", () => {
  /** ジャーナル記入を書く。判断モデル（ADR 0026）は、タスク設定がなければ呼ばれない */
  const write = (cookie: string) =>
    request("/api/journal-entries", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ id: crypto.randomUUID(), body: "設計を書いた", tags: [] }),
    });

  test("記入は10回分に数え、記入10件で10秒の枠を使い切ると、次のリクエストは 429 になる", async () => {
    limitRequestsTo(USER_LIMIT);
    const { headers, userId } = await signInAs("me@example.com");
    const cookie = headers.get("cookie") ?? "";
    // 記入はセッション中にしか書けない。Worker を通さず UserDO で始め、制限に数えないようにする
    await env.USER_DO.getByName(userId).startSession({ id: crypto.randomUUID() });

    const written = [];
    for (let i = 0; i < 10; i++) {
      written.push((await write(cookie)).status);
    }
    const next = await request("/api/session/current", { headers });

    expect(written).toEqual(Array.from({ length: 10 }, () => 200));
    expect(next.status).toBe(429);
    expect(next.headers.get("retry-after")).toBe("10");
  });

  test("記入でないリクエストは1回分に数える", async () => {
    limitRequestsTo(USER_LIMIT);
    const { headers } = await signInAs("me@example.com");

    const { passed } = await exhaustRateLimit(headers);

    expect(passed).toBe(USER_LIMIT);
  });
});

describe("ログイン前の入口の制限", () => {
  /** 接続元の IP。Cloudflare が付ける */
  const IP = "203.0.113.10";

  const signIn = (ip = IP) =>
    request("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "cf-connecting-ip": ip, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ provider: "google", callbackURL: "/" }),
    });
  /** Google から戻ったリダイレクト。state は預けていないので、Better Auth はエラーの画面へ送る */
  const callback = (ip = IP) =>
    request("/api/auth/callback/google?code=code&state=state", {
      headers: { "cf-connecting-ip": ip },
      redirect: "manual",
    });
  /** MCP の OAuth の動的クライアント登録（RFC 7591、mcp-api.workers.test.ts と同じ本文） */
  const register = (ip = IP) =>
    request("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "cf-connecting-ip": ip, "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Test MCP Client",
        redirect_uris: ["http://localhost:33418/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });

  /** `send` を `times` 回送り、応答の状態コードを送った順に返す */
  const statusesOf = async (send: () => Promise<Response>, times: number) => {
    const statuses = [];
    for (let i = 0; i < times; i++) {
      statuses.push((await send()).status);
    }
    return statuses;
  };

  beforeEach(() => {
    limitRequestsTo(SIGN_IN_LIMIT);
  });

  test.each([
    ["Web のログインの開始", signIn],
    ["Web のログインのコールバック", callback],
    ["MCP の動的クライアント登録", register],
  ])(
    "%sは、同じ IP から20回までは通り、21回目は 429 と RATE_LIMITED と Retry-After を返す",
    async (_, send) => {
      const passed = await statusesOf(() => send(), SIGN_IN_LIMIT);
      const rejected = await send();

      expect(passed).not.toContain(429);
      expect(rejected.status).toBe(429);
      expect(rejected.headers.get("retry-after")).toBe("60");
      expect(v.parse(ApiErrorBodyJsonSchema, await rejected.json()).error).toBe("RATE_LIMITED");
    },
  );

  test("ログインの開始・コールバック・動的クライアント登録は、IP ごとに合わせて数える", async () => {
    await statusesOf(() => signIn(), 10);
    await statusesOf(() => callback(), 10);

    const res = await register();

    expect(res.status).toBe(429);
  });

  test("制限は IP ごとに数え、ほかの IP からのログインには影響しない", async () => {
    await statusesOf(() => signIn(), SIGN_IN_LIMIT);

    const res = await signIn("203.0.113.11");

    expect(res.status).toBe(200);
  });

  test("制限に達した IP からでも、get-session と /.well-known と ログイン後の /api は通る", async () => {
    const { headers } = await signInAs("me@example.com");
    await statusesOf(() => signIn(), SIGN_IN_LIMIT);
    const withIp = { cookie: headers.get("cookie") ?? "", "cf-connecting-ip": IP };

    const responses = await Promise.all([
      request("/api/auth/get-session", { headers: withIp }),
      request("/.well-known/oauth-authorization-server/api/auth", { headers: withIp }),
      request("/api/session/current", { headers: withIp }),
    ]);

    expect(responses.map((res) => res.status)).toEqual([200, 200, 200]);
  });
});
