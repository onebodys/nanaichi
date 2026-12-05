import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import * as v from "valibot";
import { ACCOUNT_DELETED_CLOSE_CODE, DeletedAccountJsonSchema } from "../domain/deleted-account.ts";
import { SessionSnapshotJsonSchema } from "../domain/session.ts";
import { SignedInUserJsonSchema } from "../domain/signed-in-user.ts";
import { TaskListJsonSchema } from "../domain/task.ts";
import { TaskSettingJsonSchema } from "../domain/task-setting.ts";
import { TimelinePageJsonSchema } from "../domain/timeline.ts";
import { AdvanceModeJsonSchema } from "../domain/advance-mode.ts";
import {
  type Browser,
  fakeSignInProviders,
  type FakeSignInProviders,
  type Identity,
  openBrowser,
  type Provider,
} from "./fake-sign-in-providers.ts";
import {
  bearer,
  newPkce,
  returnFromGoogle,
  signInNatively,
  startNativeSignIn,
} from "./native-auth-test-flow.ts";
import { UserDO } from "./user-do.ts";
import {
  prepareDatabase,
  requestWith,
  resetStorage,
  signInAs,
  turnOnTaskFlagForEveryone,
} from "./workers-test-harness.ts";

/**
 * アカウントの削除（`DELETE /api/account`、GLOSSARY「アカウントの削除」、ADR 0037）。
 *
 * Google と Apple のログインは fake-sign-in-providers.ts の偽物で歩き、Apple のトークンの失効も同じ偽物が受ける。
 * Apple を設定した環境（`APPLE_*` を足した env）で、UserDO・D1・Apple の失効までを本物の経路で通す。
 */

// alarm がすぐ鳴らないよう、本当の時計より先の時刻でテストする（session-api.workers.test.ts と同じ）
const STARTED_AT = Date.UTC(2100, 0, 1, 0, 0, 0);

let providers: FakeSignInProviders;
let send: (path: string, init?: RequestInit) => Promise<Response>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(STARTED_AT);
  await prepareDatabase();
  providers = await fakeSignInProviders();
  send = requestWith(providers.appleBindings);
  // 消えることを確かめる記録にタスクと ToDo の設定を含める。タスクを使えるのは ToDo の機能フラグがオンの人だけ（ADR 0038）
  turnOnTaskFlagForEveryone();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await resetStorage();
});

const ORIGIN = "http://localhost:5173";
const EMAIL = "me@example.com";
const googleMe: Identity = { sub: "google-me", email: EMAIL };
const appleMe: Identity = { sub: "apple-me", email: EMAIL };

/** ログイン画面のボタン（login-page.tsx の `authClient.signIn.social`）。ログイン先の画面の URL を返す */
const pressSignIn = async (browser: Browser, provider: Provider): Promise<URL> => {
  const res = await browser.fetchFromPage("/api/auth/sign-in/social", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider, callbackURL: "/", errorCallbackURL: "/login" }),
  });
  if (res.status !== 200) {
    throw new Error(`ログインを始められなかった: ${res.status}`);
  }
  return new URL(v.parse(v.object({ url: v.string() }), await res.json()).url);
};

/** 画面から `provider` でログインしたブラウザ */
const signIn = async (provider: Provider, identity: Identity): Promise<Browser> => {
  const browser = openBrowser(send);
  await providers.signInAt(browser, await pressSignIn(browser, provider), identity);
  return browser;
};

const userIdOf = async (browser: Browser): Promise<string> => {
  const res = await browser.fetchFromPage("/api/me", { method: "GET" });
  // Web が同期の接続を断られたときに読むスキーマ（Issue #170）。実際の応答がこれに合うことも、ここで確かめる
  return v.parse(SignedInUserJsonSchema, await res.json()).user.id;
};

/** 設定のアカウントの欄の「アカウントを削除」から「削除する」を押したところ */
const deleteAccount = (browser: Browser) =>
  browser.fetchFromPage("/api/account", { method: "DELETE" });

const sendJson = (browser: Browser, method: string, path: string, body: unknown) =>
  browser.fetchFromPage(path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const read = async <T>(browser: Browser, path: string, schema: v.GenericSchema<unknown, T>) =>
  v.parse(schema, await (await browser.fetchFromPage(path, { method: "GET" })).json());

/** タイマー・ジャーナル・タスク・設定の記録を、画面と同じ API で作る */
const recordEverything = async (browser: Browser): Promise<void> => {
  const responses = [
    await sendJson(browser, "POST", "/api/session", { id: crypto.randomUUID() }),
    await sendJson(browser, "POST", "/api/journal-entries", {
      id: crypto.randomUUID(),
      body: "消える記入",
      tags: ["読書"],
    }),
    await sendJson(browser, "PUT", "/api/settings/tasks", { kind: "Enabled" }),
    await sendJson(browser, "POST", "/api/tasks", {
      id: crypto.randomUUID(),
      title: "消えるタスク",
    }),
    await sendJson(browser, "PUT", "/api/settings/advance-mode", {
      FocusToJournal: "Manual",
      JournalToFocus: "Auto",
      JournalToBreak: "Auto",
      BreakToFocus: "Auto",
    }),
  ];
  expect(responses.map((res) => res.status)).toEqual([200, 200, 200, 200, 200]);
};

/**
 * UserDO の要求が記録を書いたか、断られたか。`expect(...).rejects` で待つと、RPC の Promise の失敗が
 * 捕まえていないものとして報告されるので、`then` の2つ目で受ける
 */
const outcomeOf = (call: PromiseLike<unknown>): PromiseLike<"Written" | "Rejected"> =>
  call.then(
    () => "Written" as const,
    () => "Rejected" as const,
  );

/** UserDO に残っているテーブル（記録の行と削除した印）と自動終了の alarm */
const storageOf = (userId: string) =>
  runInDurableObject(env.USER_DO.getByName(userId), async (_, state) => ({
    tables: state.storage.sql
      .exec<{ name: string }>(
        `select name from sqlite_master where type = 'table'
           and name not like '\\_cf\\_%' escape '\\' and name not like 'sqlite\\_%' escape '\\'
           order by name`,
      )
      .toArray()
      .map(({ name }) => name),
    alarm: await state.storage.getAlarm(),
  }));

const countIn = async (sql: string, ...params: ReadonlyArray<string>): Promise<number> =>
  (await env.DB.prepare(sql)
    .bind(...params)
    .first<number>("n")) ?? 0;

/** D1 に残っている、そのユーザーの行の数 */
const authRowsOf = async (userId: string) => ({
  user: await countIn(`select count(*) as n from "user" where "id" = ?`, userId),
  session: await countIn(`select count(*) as n from "session" where "userId" = ?`, userId),
  account: await countIn(`select count(*) as n from "account" where "userId" = ?`, userId),
  nativeAuthCode: await countIn(`select count(*) as n from "nativeAuthCode"`),
});

/** D1 の account に置いた、そのユーザーの Apple のトークン */
const appleTokensIn = async (userId: string) =>
  env.DB.prepare(
    `select "refreshToken", "accessToken" from "account" where "userId" = ? and "providerId" = 'apple'`,
  )
    .bind(userId)
    .first<{ refreshToken: string | null; accessToken: string | null }>();

/** console.error と console.warn に出したものを集める。出したものを文字列で返す関数を返す */
const captureLogs = () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  return () => JSON.stringify([...error.mock.calls, ...warn.mock.calls]);
};

/** ログに、Apple のトークン・client secret（JWT）・.p8 の鍵が出ていない */
const expectNoAppleSecretsIn = (
  logs: string,
  tokens: Readonly<{ refreshToken: string | null; accessToken: string | null }> | null,
) => {
  for (const token of [tokens?.refreshToken, tokens?.accessToken]) {
    if (token !== null && token !== undefined && token !== "") {
      expect(logs).not.toContain(token);
    }
  }
  expect(logs).not.toMatch(/eyJ[\w-]+\./);
  expect(logs).not.toContain("PRIVATE KEY");
  const keyBody = providers.appleBindings.APPLE_PRIVATE_KEY.split("\n").find(
    (line) => line !== "" && !line.startsWith("-----"),
  );
  expect(keyBody).toBeDefined();
  expect(logs).not.toContain(keyBody);
};

/** ほかの端末（テスト用のログインで作った別のセッション）の cookie */
const cookieOfAnotherDevice = async (): Promise<string> =>
  (await signInAs(EMAIL)).headers.get("cookie") ?? "";

/** アプリのログインを始めてコードを受け取ったが、まだ引き換えていない（`nativeAuthCode` の行が残る） */
const leaveUnexchangedCode = async (): Promise<void> => {
  const { challenge } = await newPkce();
  const flow = await startNativeSignIn(send, env.DB, challenge);
  await returnFromGoogle(
    send,
    `${await cookieOfAnotherDevice()}; ${flow.cookie}`,
    flow.callbackURL,
  );
};

/** ほかの端末で同期の WebSocket を開く。`closed` は、閉じられたときのコードを待つ */
const openSyncOnAnotherDevice = async (): Promise<Readonly<{ closed: Promise<number> }>> => {
  const res = await send("/api/ws", {
    headers: { cookie: await cookieOfAnotherDevice(), upgrade: "websocket", origin: ORIGIN },
  });
  const ws = res.webSocket;
  if (ws === null) {
    throw new Error(`WebSocket が返ってこなかった: ${res.status}`);
  }
  const closed = new Promise<number>((resolve) => {
    ws.addEventListener("close", (event) => resolve(event.code));
  });
  ws.accept();
  return { closed };
};

describe("アカウントの削除", () => {
  test("ログインしていなければ断られる", async () => {
    const res = await send("/api/account", { method: "DELETE" });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "UNAUTHENTICATED" });
  });

  test("削除すると、アカウントの記録（タイマー・ジャーナル・タスク・設定）と自動終了の alarm が消え、開いている同期の接続が閉じる", async () => {
    const browser = await signIn("google", googleMe);
    const userId = await userIdOf(browser);
    await recordEverything(browser);
    const sync = await openSyncOnAnotherDevice();
    const before = await storageOf(userId);
    expect(before.tables).toContain("sessions");
    expect(before.alarm).not.toBeNull();

    const res = await deleteAccount(browser);

    expect(res.status).toBe(200);
    expect(v.parse(DeletedAccountJsonSchema, await res.json())).toEqual({ deleted: true });
    expect(await sync.closed).toBe(ACCOUNT_DELETED_CLOSE_CODE);
    expect(await storageOf(userId)).toEqual({ tables: ["account_deleted"], alarm: null });
  });

  test("削除し始める前に認証を通った要求があとから届いても、休止から起き直しても、消したアカウントの記録を作り直さない", async () => {
    const browser = await signIn("google", googleMe);
    const userId = await userIdOf(browser);
    await recordEverything(browser);
    expect((await deleteAccount(browser)).status).toBe(200);
    const stale = env.USER_DO.getByName(userId);

    expect(await outcomeOf(stale.startSession({ id: crypto.randomUUID() }))).toBe("Rejected");
    const upgrade = await stale.fetch("http://do/ws", { headers: { upgrade: "websocket" } });
    expect(upgrade.status).toBe(410);
    const restarted = await runInDurableObject(stale, async (_, state) => {
      const instance = new UserDO(state, env);
      return {
        write: await outcomeOf(instance.startSession({ id: crypto.randomUUID() })),
        ws: (await instance.fetch()).status,
      };
    });

    expect(restarted).toEqual({ write: "Rejected", ws: 410 });
    expect(await storageOf(userId)).toEqual({ tables: ["account_deleted"], alarm: null });
  });

  test("削除を2回送っても、2回目は削除した印を消し直さない", async () => {
    const browser = await signIn("google", googleMe);
    const userId = await userIdOf(browser);
    expect((await deleteAccount(browser)).status).toBe(200);
    const markOf = () =>
      runInDurableObject(env.USER_DO.getByName(userId), (_, state) =>
        state.storage.sql.exec("select rowid, deleted_at from account_deleted").toArray(),
      );
    const mark = await markOf();
    vi.setSystemTime(STARTED_AT + 60_000);

    await env.USER_DO.getByName(userId).deleteAllRecords();

    expect(mark).toHaveLength(1);
    expect(await markOf()).toEqual(mark);
  });

  test("UserDO を消したあとで失敗しても、同じログインでもう一度削除すれば、Apple の失効と D1 まで消し切る", async () => {
    const browser = await signIn("apple", appleMe);
    const userId = await userIdOf(browser);
    const tokens = await appleTokensIn(userId);
    await recordEverything(browser);
    // 経路が UserDO を消したところで止まった（Apple の失効も D1 の user もまだ）
    await env.USER_DO.getByName(userId).deleteAllRecords();
    expect((await browser.fetchFromPage("/api/me", { method: "GET" })).status).toBe(200);

    const res = await deleteAccount(browser);

    expect(res.status).toBe(200);
    expect(providers.appleRevocations()).toEqual([
      { token: tokens?.refreshToken, tokenTypeHint: "refresh_token" },
    ]);
    expect(await authRowsOf(userId)).toEqual({
      user: 0,
      session: 0,
      account: 0,
      nativeAuthCode: 0,
    });
    expect(await storageOf(userId)).toEqual({ tables: ["account_deleted"], alarm: null });
  });

  test("ほかのユーザーの記録・ログイン・Apple のトークンには触れない", async () => {
    const someone = await signIn("apple", { sub: "apple-someone", email: "someone@example.com" });
    const someoneId = await userIdOf(someone);
    await recordEverything(someone);
    const someoneTokens = await appleTokensIn(someoneId);
    const browser = await signIn("apple", appleMe);
    const tokens = await appleTokensIn(await userIdOf(browser));

    expect((await deleteAccount(browser)).status).toBe(200);

    expect(providers.appleRevocations()).toEqual([
      { token: tokens?.refreshToken, tokenTypeHint: "refresh_token" },
    ]);
    expect((await someone.fetchFromPage("/api/me", { method: "GET" })).status).toBe(200);
    expect(await countIn(`select count(*) as n from "user" where "id" = ?`, someoneId)).toBe(1);
    expect(await appleTokensIn(someoneId)).toEqual(someoneTokens);
    const storage = await storageOf(someoneId);
    expect(storage.tables).toContain("sessions");
    expect(storage.tables).not.toContain("account_deleted");
    expect(storage.alarm).not.toBeNull();
    expect((await read(someone, "/api/tasks", TaskListJsonSchema)).tasks).toHaveLength(1);
  });

  test("削除すると、D1 の user・session・account・引き換えていないアプリのログインのコードが残らない", async () => {
    const browser = await signIn("google", googleMe);
    const userId = await userIdOf(browser);
    await leaveUnexchangedCode();
    const before = await authRowsOf(userId);
    expect(Object.entries(before).filter(([, rows]) => rows === 0)).toEqual([]);

    expect((await deleteAccount(browser)).status).toBe(200);

    expect(await authRowsOf(userId)).toEqual({
      user: 0,
      session: 0,
      account: 0,
      nativeAuthCode: 0,
    });
  });

  test("削除すると、ほかの端末の cookie のセッションとアプリの Bearer トークンも使えなくなる", async () => {
    const browser = await signIn("google", googleMe);
    const otherBrowser = await cookieOfAnotherDevice();
    const appToken = await signInNatively(send, env.DB, cookieOfAnotherDevice);
    expect((await send("/api/me", { headers: { cookie: otherBrowser } })).status).toBe(200);
    expect((await send("/api/me", { headers: bearer(appToken) })).status).toBe(200);

    expect((await deleteAccount(browser)).status).toBe(200);

    expect((await send("/api/me", { headers: { cookie: otherBrowser } })).status).toBe(401);
    expect((await send("/api/me", { headers: bearer(appToken) })).status).toBe(401);
    expect((await browser.fetchFromPage("/api/me", { method: "GET" })).status).toBe(401);
  });

  test("アプリの Bearer トークンでも削除できる", async () => {
    await signIn("google", googleMe);
    const appToken = await signInNatively(send, env.DB, cookieOfAnotherDevice);

    const res = await send("/api/account", { method: "DELETE", headers: bearer(appToken) });

    expect(res.status).toBe(200);
    expect(await countIn(`select count(*) as n from "user"`)).toBe(0);
  });

  test.each(["google", "apple"] as const)(
    "削除したあと同じ %s のアカウントでまたログインすると、新しい空のアカウントになる",
    async (provider) => {
      const identity = provider === "google" ? googleMe : appleMe;
      const browser = await signIn(provider, identity);
      const deletedUserId = await userIdOf(browser);
      await recordEverything(browser);
      expect((await deleteAccount(browser)).status).toBe(200);

      const again = await signIn(provider, identity);

      expect(await userIdOf(again)).not.toBe(deletedUserId);
      expect((await read(again, "/api/session/current", SessionSnapshotJsonSchema)).kind).toBe(
        "NoSession",
      );
      expect((await read(again, "/api/timeline", TimelinePageJsonSchema)).sessions).toEqual([]);
      expect((await read(again, "/api/tasks", TaskListJsonSchema)).tasks).toEqual([]);
      expect(await read(again, "/api/settings/tasks", TaskSettingJsonSchema)).toEqual({
        kind: "Disabled",
      });
      expect(await read(again, "/api/settings/advance-mode", AdvanceModeJsonSchema)).toEqual({
        FocusToJournal: "Auto",
        JournalToFocus: "Auto",
        JournalToBreak: "Auto",
        BreakToFocus: "Auto",
      });
    },
  );
});

describe("Apple のトークンの失効", () => {
  test("Apple でログインした人を削除すると、正しい client secret で Apple の refresh token を失効させる", async () => {
    const browser = await signIn("apple", appleMe);
    const tokens = await appleTokensIn(await userIdOf(browser));

    expect((await deleteAccount(browser)).status).toBe(200);

    expect(tokens?.refreshToken).toMatch(/^refresh-/);
    expect(providers.appleRevocations()).toEqual([
      { token: tokens?.refreshToken, tokenTypeHint: "refresh_token" },
    ]);
  });

  test("Apple の refresh token が無ければ、access token を失効させる", async () => {
    const browser = await signIn("apple", appleMe);
    const userId = await userIdOf(browser);
    await env.DB.prepare(`update "account" set "refreshToken" = null where "userId" = ?`)
      .bind(userId)
      .run();
    const tokens = await appleTokensIn(userId);

    expect((await deleteAccount(browser)).status).toBe(200);

    expect(providers.appleRevocations()).toEqual([
      { token: tokens?.accessToken, tokenTypeHint: "access_token" },
    ]);
  });

  test("Google と Apple の両方でログインした人も、Apple のトークンを失効させる", async () => {
    await signIn("google", googleMe);
    const browser = await signIn("apple", appleMe);
    const tokens = await appleTokensIn(await userIdOf(browser));

    expect((await deleteAccount(browser)).status).toBe(200);

    expect(providers.appleRevocations()).toEqual([
      { token: tokens?.refreshToken, tokenTypeHint: "refresh_token" },
    ]);
  });

  test("Google だけでログインした人の削除では、Apple を呼ばない", async () => {
    const browser = await signIn("google", googleMe);

    expect((await deleteAccount(browser)).status).toBe(200);

    expect(providers.appleRevocations()).toEqual([]);
    expect(
      vi.mocked(globalThis.fetch).mock.calls.map(([input]) => new Request(input).url),
    ).not.toContain("https://appleid.apple.com/auth/revoke");
  });

  test.each(["Rejected", "Unreachable"] as const)(
    "Apple の失効が失敗しても（%s）アカウントは消し終え、ログにトークンを出さない",
    async (failure) => {
      const browser = await signIn("apple", appleMe);
      const userId = await userIdOf(browser);
      const tokens = await appleTokensIn(userId);
      providers.failAppleRevocations(failure);
      const logs = captureLogs();

      const res = await deleteAccount(browser);

      expect(res.status).toBe(200);
      expect(await authRowsOf(userId)).toMatchObject({ user: 0, session: 0, account: 0 });
      expect(providers.appleRevocations()).toEqual([]);
      expect(logs()).toContain("Apple のトークンを失効させ");
      expectNoAppleSecretsIn(logs(), tokens);
    },
  );

  test("Apple のトークンが refresh token も access token も無ければ、Apple を呼ばずに消す", async () => {
    const browser = await signIn("apple", appleMe);
    const userId = await userIdOf(browser);
    await env.DB.prepare(
      `update "account" set "refreshToken" = null, "accessToken" = '' where "userId" = ?`,
    )
      .bind(userId)
      .run();

    expect((await deleteAccount(browser)).status).toBe(200);

    expect(providers.appleRevocations()).toEqual([]);
    expect(
      vi.mocked(globalThis.fetch).mock.calls.map(([input]) => new Request(input).url),
    ).not.toContain("https://appleid.apple.com/auth/revoke");
    expect(await authRowsOf(userId)).toMatchObject({ user: 0, session: 0, account: 0 });
  });

  test.each([
    { problem: "Apple の設定が形に合わない", env: { APPLE_TEAM_ID: "not-a-team" } },
    {
      problem: "Apple の鍵が壊れていて client secret を作れない",
      env: { APPLE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----" },
    },
  ])(
    "$problem ときも、Apple を呼ばずに消し終え、ログに鍵とトークンを出さない",
    async ({ env: broken }) => {
      const browser = await signIn("apple", appleMe);
      const userId = await userIdOf(browser);
      const tokens = await appleTokensIn(userId);
      const cookie = await cookieOfAnotherDevice();
      const logs = captureLogs();

      const res = await requestWith({ ...providers.appleBindings, ...broken })("/api/account", {
        method: "DELETE",
        headers: { cookie },
      });

      expect(res.status).toBe(200);
      expect(providers.appleRevocations()).toEqual([]);
      expect(await authRowsOf(userId)).toMatchObject({ user: 0, session: 0, account: 0 });
      expect(logs()).toContain("Apple のトークンを失効させずにアカウントを消す");
      expectNoAppleSecretsIn(logs(), tokens);
    },
  );

  test("Apple を設定していない環境では、Apple のアカウントがあっても呼ばずに消す", async () => {
    const browser = await signIn("apple", appleMe);
    const userId = await userIdOf(browser);
    const cookie = await cookieOfAnotherDevice();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const res = await requestWith({})("/api/account", { method: "DELETE", headers: { cookie } });

    expect(res.status).toBe(200);
    expect(providers.appleRevocations()).toEqual([]);
    expect(await authRowsOf(userId)).toMatchObject({ user: 0, account: 0 });
  });
});
