import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import * as v from "valibot";
import { startAuthHarness, type AuthHarness } from "./auth-test-harness.ts";
import {
  type Browser,
  fakeSignInProviders,
  type FakeSignInProviders,
  type Identity,
  openBrowser,
  type Provider,
} from "./fake-sign-in-providers.ts";

/**
 * 画面（`/login`）からの Apple のログイン（ADR 0036）。Apple の画面とトークンのエンドポイントだけを偽物にし、
 * Apple がフォームの POST で戻すところから、Better Auth がユーザーを作る・つなぐところまでを本物で通す。
 * アプリからのログイン（`/api/native-auth/*`）は native-auth.test.ts で確かめる。
 */

let providers: FakeSignInProviders;
let harness: AuthHarness;

beforeEach(async () => {
  providers = await fakeSignInProviders();
  harness = await startAuthHarness("me@example.com", providers.appleBindings);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await harness.dispose();
});

const me: Identity = { sub: "apple-me", email: "me@example.com" };

/** ログイン画面のボタン（login-page.tsx の `authClient.signIn.social`）。ログイン先の画面の URL を返す */
const pressSignIn = async (browser: Browser, provider: Provider): Promise<URL> => {
  const res = await browser.fetchFromPage("/api/auth/sign-in/social", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider, callbackURL: "/?from=login", errorCallbackURL: "/login" }),
  });
  if (res.status !== 200) {
    throw new Error(`ログインを始められなかった: ${res.status}`);
  }
  return new URL(v.parse(v.object({ url: v.string() }), await res.json()).url);
};

/** ログイン画面のボタンを押し、ログイン先で `identity` がログインして戻るまで。戻った先の画面の URL を返す */
const signIn = async (
  provider: Provider,
  identity: Identity,
  browser = openBrowser(harness.request),
) => providers.signInAt(browser, await pressSignIn(browser, provider), identity);

const UserSchema = v.object({ user: v.object({ id: v.string(), email: v.string() }) });

const userOf = async (browser: Browser) => {
  const res = await browser.fetchFromPage("/api/me", { method: "GET" });
  return res.status === 200 ? v.parse(UserSchema, await res.json()).user : undefined;
};

const providersOf = async (userId: string) =>
  (
    await harness.database
      .prepare(`select "providerId" from "account" where "userId" = ? order by "providerId"`)
      .bind(userId)
      .all<{ providerId: string }>()
  ).results.map(({ providerId }) => providerId);

const userCount = async () =>
  (await harness.database
    .prepare(`select count(*) as "count" from "user"`)
    .first<number>("count")) ?? 0;

describe("画面から Apple でログインする", () => {
  test("Apple のログインの画面へは、フォームの POST で戻すよう頼んで送る", async () => {
    const url = await pressSignIn(openBrowser(harness.request), "apple");

    expect(url.origin).toBe("https://appleid.apple.com");
    expect(url.searchParams.get("response_mode")).toBe("form_post");
    expect(url.searchParams.get("client_id")).toBe("app.nanaichi.test");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "http://localhost:5173/api/auth/callback/apple",
    );
  });

  test("Apple からフォームの POST で戻ると、ログインしてホームへ戻る", async () => {
    const browser = openBrowser(harness.request);

    const landed = await signIn("apple", me, browser);

    expect(`${landed.pathname}${landed.search}`).toBe("/?from=login");
    expect(await userOf(browser)).toMatchObject({ email: "me@example.com" });
  });

  test("許可リストに無いメールアドレスの Apple のアカウントは、理由つきでログイン画面に戻す", async () => {
    const landed = await signIn("apple", { sub: "apple-outsider", email: "outsider@example.com" });

    expect(landed.pathname).toBe("/login");
    expect(landed.searchParams.get("error")).toBe("EMAIL_NOT_ALLOWED");
    expect(await userCount()).toBe(0);
  });

  test("Apple から戻ったブラウザが、ログインを始めたブラウザでなければログインさせない", async () => {
    const started = openBrowser(harness.request);
    const url = await pressSignIn(started, "apple");
    // ログインを始めたブラウザの state の cookie を持たないブラウザに、Apple からの戻りを送り込む
    const other = openBrowser(harness.request);

    const landed = await providers.signInAt(other, url, me);

    expect(landed.pathname).toBe("/login");
    expect(landed.searchParams.get("error")).toBe("state_mismatch");
    expect(await userOf(other)).toBeUndefined();
  });
});

describe("Google と Apple のアカウントをつなぐ", () => {
  test("Google で作ったアカウントと同じメールアドレスの Apple のアカウントで入ると、同じアカウントになる", async () => {
    const google = openBrowser(harness.request);
    await signIn("google", { sub: "google-me", email: "me@example.com" }, google);
    const apple = openBrowser(harness.request);

    await signIn("apple", me, apple);

    const user = await userOf(apple);
    expect(user?.id).toBe((await userOf(google))?.id);
    expect(await providersOf(user?.id ?? "")).toEqual(["apple", "google"]);
  });

  test("Apple のメールを非公開にした中継用のアドレスは別の人として扱い、許可リストに無ければ断る", async () => {
    await signIn("google", { sub: "google-me", email: "me@example.com" });

    const landed = await signIn("apple", {
      sub: "apple-me",
      email: "abc123@privaterelay.appleid.com",
      privateEmail: true,
    });

    expect(landed.searchParams.get("error")).toBe("EMAIL_NOT_ALLOWED");
    expect(await userCount()).toBe(1);
  });
});

describe("Apple からのフォームの POST の Origin", () => {
  /** SameSite=None の cookie（Cloudflare などが付ける）があれば、ほかのサイトからの POST にも cookie が載る */
  const postWithCookieFrom = (origin: string) =>
    harness.request("/api/auth/callback/apple", {
      method: "POST",
      headers: {
        origin,
        cookie: "__cf_bm=x",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: "c", state: "s" }).toString(),
      redirect: "manual",
    });

  test("cookie が載っていても、Apple のページからの POST は受けて GET に直す", async () => {
    const res = await postWithCookieFrom("https://appleid.apple.com");

    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location") ?? "").pathname).toBe("/api/auth/callback/apple");
  });

  test("cookie が載ったほかのサイトからの POST は 403 で断る", async () => {
    const res = await postWithCookieFrom("https://evil.example");

    expect(res.status).toBe(403);
  });
});

describe("Apple を設定していない環境", () => {
  let unconfigured: AuthHarness;

  beforeEach(async () => {
    unconfigured = await startAuthHarness("me@example.com");
  });

  afterEach(async () => {
    await unconfigured.dispose();
  });

  test("Google のログインは今までどおり始められる", async () => {
    const url = await pressSignIn(openBrowser(unconfigured.request), "google");

    expect(url.host).toBe("accounts.google.com");
  });

  test("Apple のログインは始められず 404 を返す", async () => {
    const res = await openBrowser(unconfigured.request).fetchFromPage("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "apple", callbackURL: "/" }),
    });

    expect(res.status).toBe(404);
  });
});

describe("Apple の設定が足りない環境", () => {
  test("Apple のログインは出さず、Google のログインもログイン済みのセッションも止めない", async () => {
    const { APPLE_KEY_ID: _, ...withoutKeyId } = providers.appleBindings;
    const partial = await startAuthHarness("me@example.com", withoutKeyId);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const page = openBrowser(partial.request);
      const google = await pressSignIn(page, "google");
      const apple = await page.fetchFromPage("/api/auth/sign-in/social", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "apple", callbackURL: "/" }),
      });
      const signedIn = await partial.request("/api/me", {
        headers: await partial.signInAs("me@example.com"),
      });

      expect(google.host).toBe("accounts.google.com");
      expect(apple.status).toBe(404);
      expect(signedIn.status).toBe(200);
      // どの項目をどう直すかをログに出す
      expect(JSON.stringify(logged.mock.calls)).toContain("APPLE_KEY_ID");
    } finally {
      await partial.dispose();
    }
  });
});

describe("Apple の鍵が読めない環境", () => {
  test("Apple のログインは出さず、Google のログインは止めない", async () => {
    const broken = await startAuthHarness("me@example.com", {
      ...providers.appleBindings,
      APPLE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----",
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const page = openBrowser(broken.request);
      const google = await pressSignIn(page, "google");
      const apple = await page.fetchFromPage("/api/auth/sign-in/social", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "apple", callbackURL: "/" }),
      });

      expect(google.host).toBe("accounts.google.com");
      expect(apple.status).toBe(404);
    } finally {
      await broken.dispose();
    }
  });
});
