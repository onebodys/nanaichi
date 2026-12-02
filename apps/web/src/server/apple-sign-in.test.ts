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
 * アプリからの Apple のログイン（`/api/native-auth/*`）は native-auth-apple.test.ts で確かめる。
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

const me: Identity = {
  sub: "apple-me",
  email: "me@example.com",
  appleName: { firstName: "Nana", lastName: "Ichi" },
};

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

const UserSchema = v.object({
  user: v.object({ id: v.string(), name: v.string(), email: v.string() }),
});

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
    expect(await userOf(browser)).toMatchObject({ email: "me@example.com", name: "Nana Ichi" });
  });

  test("Apple の初回登録で名前が送られなくても、メールアドレスの @ より前を表示名にする", async () => {
    const browser = openBrowser(harness.request);

    const landed = await signIn("apple", { sub: "apple-me", email: "me@example.com" }, browser);

    expect(`${landed.pathname}${landed.search}`).toBe("/?from=login");
    expect(await userOf(browser)).toMatchObject({ email: "me@example.com", name: "me" });
  });

  test("Apple の画面でキャンセルすると、ユーザーを作らずにエラーつきでログイン画面に戻す", async () => {
    const browser = openBrowser(harness.request);
    const url = await pressSignIn(browser, "apple");

    const landed = await providers.cancelAt(browser, url);

    expect(landed.pathname).toBe("/login");
    expect(landed.searchParams.get("error")).toBe("user_cancelled_authorize");
    expect(await userOf(browser)).toBeUndefined();
    expect(await userCount()).toBe(0);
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

  test("Apple で作ったアカウント（2回目は名前なし）に、同じメールアドレスの Google で入っても同じアカウントになる", async () => {
    const firstApple = openBrowser(harness.request);
    await signIn("apple", me, firstApple);
    const firstUser = await userOf(firstApple);

    // 2回目以降の Apple は user（名前）を送らないが、最初の名前を保ったままログインできる
    const secondApple = openBrowser(harness.request);
    await signIn("apple", { sub: "apple-me", email: "me@example.com" }, secondApple);
    expect(await userOf(secondApple)).toMatchObject({ id: firstUser?.id, name: "Nana Ichi" });

    const google = openBrowser(harness.request);
    await signIn("google", { sub: "google-me", email: "me@example.com" }, google);

    const googleUser = await userOf(google);
    expect(googleUser?.id).toBe(firstUser?.id);
    expect(await providersOf(firstUser?.id ?? "")).toEqual(["apple", "google"]);
    expect(await userCount()).toBe(1);
  });

  test("メールアドレスが未検証の Apple アカウントは、同じメールアドレスの既存 Google アカウントにつながらない", async () => {
    const google = openBrowser(harness.request);
    await signIn("google", { sub: "google-me", email: "me@example.com" }, google);
    const googleUser = await userOf(google);

    for (const emailVerified of ["false", false] as const) {
      const apple = openBrowser(harness.request);
      const landed = await signIn(
        "apple",
        { sub: "apple-unverified", email: "me@example.com", emailVerified },
        apple,
      );

      expect(landed.pathname).toBe("/login");
      expect(landed.searchParams.get("error")).toBe("account_not_linked");
      expect(await userOf(apple)).toBeUndefined();
    }

    expect(await providersOf(googleUser?.id ?? "")).toEqual(["google"]);
    expect(await userCount()).toBe(1);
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

  test("account の (providerId, accountId) は一意で、同じ Apple アカウントを重複して紐づけられない", async () => {
    const google = openBrowser(harness.request);
    await signIn("google", { sub: "google-me", email: "me@example.com" }, google);
    const googleUser = await userOf(google);
    await signIn("apple", me);

    await expect(
      harness.database
        .prepare(
          `insert into "account" ("id", "accountId", "providerId", "userId", "createdAt", "updatedAt") values (?, ?, ?, ?, ?, ?)`,
        )
        .bind("dup-account-row", me.sub, "apple", googleUser?.id ?? "", "2026-12-02", "2026-12-02")
        .run(),
    ).rejects.toThrow(/UNIQUE/i);
  });

  test("既存 Google アカウントに Apple で同時に初回ログインしても重複行が入らず、以後の Apple ログインも壊れない", async () => {
    const google = openBrowser(harness.request);
    await signIn("google", { sub: "google-me", email: "me@example.com" }, google);
    const googleUser = await userOf(google);

    const apple1 = openBrowser(harness.request);
    const apple2 = openBrowser(harness.request);
    const url1 = await pressSignIn(apple1, "apple");
    const url2 = await pressSignIn(apple2, "apple");

    // 両方のトークン引き換えが終わるまで待ってから同時に Better Auth のリンク処理へ進める
    let arrived = 0;
    let release = () => {};
    const bothReady = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waitForBoth = async () => {
      arrived += 1;
      if (arrived === 2) {
        release();
      }
      await bothReady;
    };

    vi.spyOn(console, "error").mockImplementation(() => {});
    const [landed1, landed2] = await Promise.all([
      providers.signInAt(apple1, url1, me, { beforeTokenResponse: waitForBoth }),
      providers.signInAt(apple2, url2, me, { beforeTokenResponse: waitForBoth }),
    ]);

    const paths = [`${landed1.pathname}${landed1.search}`, `${landed2.pathname}${landed2.search}`];
    expect(paths).toContain("/?from=login");
    for (const path of paths) {
      expect(["/?from=login", "/login?error=unable_to_link_account"]).toContain(path);
    }
    expect(await providersOf(googleUser?.id ?? "")).toEqual(["apple", "google"]);

    // 重複行が入っていないので、以後の Apple ログインも問題なく通る
    const nextApple = openBrowser(harness.request);
    const nextLanded = await signIn("apple", { sub: me.sub, email: me.email }, nextApple);
    expect(`${nextLanded.pathname}${nextLanded.search}`).toBe("/?from=login");
    expect((await userOf(nextApple))?.id).toBe(googleUser?.id);
  });
});

describe("Apple からのフォームの POST の Origin", () => {
  /** SameSite=None の cookie（Cloudflare などが付ける）があれば、ほかのサイトからの POST にも cookie が載る */
  const postWithCookieFrom = (origin: string, path = "/api/auth/callback/apple") =>
    harness.request(path, {
      method: "POST",
      headers: {
        origin,
        cookie: "__cf_bm=x",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: "c", state: "s" }).toString(),
      redirect: "manual",
    });

  test("cookie が載っていても、Apple のページからの callback への POST は受けて GET に直す", async () => {
    const res = await postWithCookieFrom("https://appleid.apple.com");

    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("location") ?? "").pathname).toBe("/api/auth/callback/apple");
  });

  test("cookie が載ったほかのサイトからの POST は 403 で断る", async () => {
    const res = await postWithCookieFrom("https://evil.example");

    expect(res.status).toBe(403);
  });

  test("Apple の Origin でも、callback 以外の POST（sign-out など）は 403 で断る", async () => {
    const res = await harness.request("/api/auth/sign-out", {
      method: "POST",
      headers: {
        origin: "https://appleid.apple.com",
        cookie: "__cf_bm=x",
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
      redirect: "manual",
    });

    expect(res.status).toBe(403);
  });

  test("callbackURL に Apple の Origin を指定すると 403 で断る", async () => {
    const res = await openBrowser(harness.request).fetchFromPage("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "google",
        callbackURL: "https://appleid.apple.com/redirect",
      }),
    });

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

  test("Apple 未設定の環境では、Apple の Origin からの callback POST も 403 で断る", async () => {
    const res = await unconfigured.request("/api/auth/callback/apple", {
      method: "POST",
      headers: {
        origin: "https://appleid.apple.com",
        cookie: "__cf_bm=x",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code: "c", state: "s" }).toString(),
      redirect: "manual",
    });

    expect(res.status).toBe(403);
  });
});

describe("Apple の設定が足りない環境", () => {
  test("Apple のログインは出さず、Google・テスト用ログイン・既存セッションを止めず、無関係な経路ではエラーログを出さない", async () => {
    const { APPLE_KEY_ID: _, ...withoutKeyId } = providers.appleBindings;
    const partial = await startAuthHarness("me@example.com", {
      ...withoutKeyId,
      TEST_SIGN_IN: "enabled",
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // セッションの確認やテスト用ログインなど Apple と無関係な経路では console.error を出さない
      const testLogin = openBrowser(partial.request);
      const testLanded = await testLogin.open("/api/test/sign-in?email=me@example.com");
      const meRes = await testLogin.fetchFromPage("/api/me", { method: "GET" });
      const getSessionRes = await testLogin.fetchFromPage("/api/auth/get-session", {
        method: "GET",
      });

      expect(testLanded.pathname).toBe("/");
      expect(meRes.status).toBe(200);
      expect(getSessionRes.status).toBe(200);
      expect(logged).not.toHaveBeenCalled();

      // ログインの入口では Google は通しつつ Apple は 404 で、足りない項目をログに出す
      const page = openBrowser(partial.request);
      const google = await pressSignIn(page, "google");
      const apple = await page.fetchFromPage("/api/auth/sign-in/social", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "apple", callbackURL: "/" }),
      });

      expect(google.host).toBe("accounts.google.com");
      expect(apple.status).toBe(404);
      expect(JSON.stringify(logged.mock.calls)).toContain("APPLE_KEY_ID");
    } finally {
      await partial.dispose();
    }
  });
});

describe("Apple の鍵が読めない環境", () => {
  test("Apple のログインは出さず、Google のログインは止めず、無関係な経路ではエラーログを出さない", async () => {
    const broken = await startAuthHarness("me@example.com", {
      ...providers.appleBindings,
      APPLE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----",
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const signedIn = await broken.request("/api/me", {
        headers: await broken.signInAs("me@example.com"),
      });
      expect(signedIn.status).toBe(200);
      expect(logged).not.toHaveBeenCalled();

      const page = openBrowser(broken.request);
      const google = await pressSignIn(page, "google");
      const apple = await page.fetchFromPage("/api/auth/sign-in/social", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "apple", callbackURL: "/" }),
      });

      expect(google.host).toBe("accounts.google.com");
      expect(apple.status).toBe(404);
      expect(logged).toHaveBeenCalled();
    } finally {
      await broken.dispose();
    }
  });
});
