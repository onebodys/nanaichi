import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import * as v from "valibot";
import { ApiErrorBodyJsonSchema } from "../domain/api-error.ts";
import {
  exhaustRateLimit,
  limitRequestsTo,
  openSessionId,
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
  /** 本番の上限で確かめる。記入の重みがちょうど 10 であることを、上限の境目で確かめるため */
  beforeEach(() => {
    limitRequestsTo(USER_LIMIT);
  });

  /** ログインしてセッションを始める。記入はセッション中にしか書けない。Worker を通さず UserDO で始め、制限に数えないようにする */
  const signInDuringSession = async () => {
    const { headers, userId } = await signInAs("me@example.com");
    await env.USER_DO.getByName(userId).startSession({ id: crypto.randomUUID() });
    return { cookie: headers.get("cookie") ?? "", sessionId: await openSessionId(userId) };
  };

  const send = (cookie: string, method: string, path: string, body?: unknown) =>
    request(path, {
      method,
      headers: { cookie, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  /** ジャーナル記入を書く。判断モデル（ADR 0026）は、タスク設定がなければ呼ばれない */
  const write = (cookie: string, id: string = crypto.randomUUID()) =>
    send(cookie, "POST", "/api/journal-entries", { id, body: "設計を書いた", tags: [] });

  /** この端末の閉じたセッションの束（fixtures/api-requests/imports.post.json と同じ形） */
  const importBatch = () => {
    const sessionId = crypto.randomUUID();
    return {
      sessions: [
        {
          version: 1,
          id: sessionId,
          events: [
            { kind: "Start", id: crypto.randomUUID(), at: "2026-11-30T00:00:00.000Z" },
            { kind: "End", id: crypto.randomUUID(), at: "2026-11-30T00:30:00.000Z" },
          ],
          closing: { kind: "Closed", endedAt: "2026-11-30T00:30:00.000Z", endedBy: "End" },
          entries: [],
        },
      ],
      advanceModeChanges: [],
    };
  };

  test("記入は10回分に数え、記入10件で10秒の枠を使い切ると、次のリクエストは 429 になる", async () => {
    const { cookie } = await signInDuringSession();

    const written = [];
    for (let i = 0; i < 10; i++) {
      written.push((await write(cookie)).status);
    }
    const next = await send(cookie, "GET", "/api/session/current");

    expect(written).toEqual(Array.from({ length: 10 }, () => 200));
    expect(next.status).toBe(429);
    expect(next.headers.get("retry-after")).toBe("10");
  });

  test("記入でないリクエストは、取り込みや記入の編集も含めて1回分に数える。記入9件と記入でない10件で、ちょうど枠を使い切る", async () => {
    const { cookie, sessionId } = await signInDuringSession();
    const entryId = crypto.randomUUID();

    const written = [(await write(cookie, entryId)).status];
    for (let i = 0; i < 8; i++) {
      written.push((await write(cookie)).status);
    }
    // 重みを付けてしまいやすいもの（ほかの POST、記入と同じパスの POST でないもの）を先に送る。
    // どれかを 10 回分に数えると、あとのリクエストが上限を超えて 429 になる
    const others = [
      await send(cookie, "POST", "/api/session/commands", {
        id: crypto.randomUUID(),
        kind: "Pause",
        session: sessionId,
      }),
      await send(cookie, "POST", "/api/imports", importBatch()),
      await send(cookie, "PATCH", `/api/journal-entries/${entryId}`, {
        body: "書き直した",
        tags: [],
      }),
      await send(
        cookie,
        "GET",
        "/api/journal-entries/by-date?date=2026-11-30&timeZone=Asia%2FTokyo",
      ),
    ];
    for (let i = 0; i < 6; i++) {
      others.push(await send(cookie, "GET", "/api/session/current"));
    }
    const next = await send(cookie, "GET", "/api/session/current");

    expect(written).toEqual(Array.from({ length: 9 }, () => 200));
    expect(others.map((res) => res.status)).toEqual(Array.from({ length: 10 }, () => 200));
    expect(next.status).toBe(429);
  });
});

describe("ログイン前の入口の制限", () => {
  /** 接続元の IP。Cloudflare が付ける */
  const IP = "203.0.113.10";
  const from = (ip: string): Record<string, string> => ({ "cf-connecting-ip": ip });

  const signIn = (client = from(IP)) =>
    request("/api/auth/sign-in/social", {
      method: "POST",
      headers: { ...client, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ provider: "google", callbackURL: "/" }),
    });
  /** Google から戻ったリダイレクト。state は預けていないので、Better Auth はエラーの画面へ送る */
  const callback = (client = from(IP)) =>
    request("/api/auth/callback/google?code=code&state=state", {
      headers: client,
      redirect: "manual",
    });
  /** MCP の OAuth の動的クライアント登録（RFC 7591、mcp-api.workers.test.ts と同じ本文） */
  const register = (client = from(IP)) =>
    request("/api/auth/oauth2/register", {
      method: "POST",
      headers: { ...client, "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Test MCP Client",
        redirect_uris: ["http://localhost:33418/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });

  /** 登録された MCP クライアントの数。Better Auth に届いた登録だけが D1 に残る */
  const registeredClients = async () =>
    (await env.DB.prepare('SELECT COUNT(*) AS n FROM "oauthClient"').first<{ n: number }>())?.n;

  /** `send` を `times` 回送り、応答の状態コードを送った順に返す */
  const statusesOf = async (send: () => Promise<Response>, times: number) => {
    const statuses = [];
    for (let i = 0; i < times; i++) {
      statuses.push((await send()).status);
    }
    return statuses;
  };
  const repeated = (status: number, times: number) => Array.from({ length: times }, () => status);

  beforeEach(() => {
    limitRequestsTo(SIGN_IN_LIMIT);
  });

  // 通った回の状態コードは Better Auth が答えたもの（ログインの開始は Google の URL、コールバックはエラーの画面への
  // リダイレクト、登録は作ったクライアント）。パスがずれて Better Auth に届かなくなれば 404 になって落ちる
  test.each([
    ["Web のログインの開始", signIn, 200],
    ["Web のログインのコールバック", callback, 302],
    ["MCP の動的クライアント登録", register, 201],
  ])(
    "%sは、同じ IP から20回までは通り、21回目は 429 と RATE_LIMITED と Retry-After を返す",
    async (_, send, passedStatus) => {
      const passed = await statusesOf(() => send(), SIGN_IN_LIMIT);
      const rejected = await send();

      expect(passed).toEqual(repeated(passedStatus, SIGN_IN_LIMIT));
      expect(rejected.status).toBe(429);
      expect(rejected.headers.get("retry-after")).toBe("60");
      expect(v.parse(ApiErrorBodyJsonSchema, await rejected.json()).error).toBe("RATE_LIMITED");
    },
  );

  test("21回目の動的クライアント登録は Better Auth に届かず、クライアントは20件のまま増えない", async () => {
    await statusesOf(() => register(), SIGN_IN_LIMIT + 1);

    expect(await registeredClients()).toBe(SIGN_IN_LIMIT);
  });

  test("ログインの開始・コールバック・動的クライアント登録は、IP ごとに合わせて数える", async () => {
    const signIns = await statusesOf(() => signIn(), 10);
    const callbacks = await statusesOf(() => callback(), 10);

    const res = await register();

    expect(signIns).toEqual(repeated(200, 10));
    expect(callbacks).toEqual(repeated(302, 10));
    expect(res.status).toBe(429);
    expect(await registeredClients()).toBe(0);
  });

  test("制限は IP ごとに数え、ほかの IP からのログインには影響しない", async () => {
    await statusesOf(() => signIn(), SIGN_IN_LIMIT);

    const res = await signIn(from("203.0.113.11"));

    expect(res.status).toBe(200);
  });

  test("cf-connecting-ip がない・空のリクエスト（ローカルの開発とテスト）は、まとめて1つの接続元として数える", async () => {
    const withoutIp = await statusesOf(() => signIn({}), 10);
    const emptyIp = await statusesOf(() => signIn(from("")), 10);

    const res = await signIn({});
    const fromIp = await signIn();

    expect([...withoutIp, ...emptyIp]).toEqual(repeated(200, SIGN_IN_LIMIT));
    expect(res.status).toBe(429);
    expect(fromIp.status).toBe(200);
  });

  test("制限に達した IP からでも、get-session と /.well-known と ログイン後の /api は通る", async () => {
    const { headers } = await signInAs("me@example.com");
    await statusesOf(() => signIn(), SIGN_IN_LIMIT);
    const withIp = { cookie: headers.get("cookie") ?? "", ...from(IP) };

    const responses = await Promise.all([
      request("/api/auth/get-session", { headers: withIp }),
      request("/.well-known/oauth-authorization-server/api/auth", { headers: withIp }),
      request("/api/session/current", { headers: withIp }),
    ]);

    expect(responses.map((res) => res.status)).toEqual([200, 200, 200]);
  });
});
