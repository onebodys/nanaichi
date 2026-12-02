import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import * as v from "valibot";
import { NativeTokenJsonSchema } from "../domain/native-token.ts";
import { startAuthHarness, type AuthHarness } from "./auth-test-harness.ts";
import {
  type Browser,
  fakeSignInProviders,
  type FakeSignInProviders,
  type Identity,
  openBrowser,
} from "./fake-sign-in-providers.ts";
import { bearer, exchangeCode, newPkce } from "./native-auth-test-flow.ts";

/**
 * アプリ（iPhone）からの Apple のログイン（ADR 0029・0036）。`provider=apple` の `start` から、Apple がフォームの
 * POST で戻し、アプリにコードを渡し、トークンと引き換えるまで。Apple の画面とトークンのエンドポイントだけが偽物。
 * Google でも同じ確かめ（印・cookie・引き換え）は native-auth.test.ts にある。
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

const MeUserSchema = v.object({
  user: v.object({ id: v.string(), email: v.string() }),
});

/** アプリの `ASWebAuthenticationSession` が `start` を開き、Apple のログインの画面へ送られるまで */
const openStart = (browser: Browser, challenge: string) =>
  browser.open(
    `/api/native-auth/start?${new URLSearchParams({
      code_challenge: challenge,
      code_challenge_method: "S256",
      provider: "apple",
    }).toString()}`,
  );

/** `start` を開き、Apple で `identity` がログインして、アプリのスキームに戻るまで */
const signInWithApple = async (identity: Identity, browser = openBrowser(harness.request)) => {
  const pkce = await newPkce();
  const returned = await providers.signInAt(
    browser,
    await openStart(browser, pkce.challenge),
    identity,
  );
  return { ...pkce, returned };
};

describe("アプリから Apple でログインする", () => {
  test("provider=apple で開くと、Apple のログインの画面へ送る", async () => {
    const url = await openStart(openBrowser(harness.request), (await newPkce()).challenge);

    expect(url.origin).toBe("https://appleid.apple.com");
    expect(url.searchParams.get("response_mode")).toBe("form_post");
  });

  test("Apple からフォームの POST で戻っても、アプリには使い捨てのコードだけを渡す", async () => {
    const { returned } = await signInWithApple(me);

    expect(`${returned.protocol}//${returned.host}${returned.pathname}`).toBe(
      "nanaichi://auth/callback",
    );
    expect([...returned.searchParams.keys()]).toEqual(["code"]);
  });

  test("コードと code_verifier をトークンに引き換え、そのトークンで API を呼べる", async () => {
    const { returned, verifier } = await signInWithApple(me);

    const exchanged = await exchangeCode(
      harness.request,
      returned.searchParams.get("code") ?? "",
      verifier,
    );
    const { token } = v.parse(NativeTokenJsonSchema, await exchanged.json());
    const res = await harness.request("/api/me", { headers: bearer(token) });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ user: { email: "me@example.com" } });
  });

  test("Web で Google ログインしたアカウントに、iPhone から Apple で入ると Bearer の /api/me が同じ user.id を返す", async () => {
    const web = openBrowser(harness.request);
    const webStart = await web.fetchFromPage("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "google", callbackURL: "/?from=login" }),
    });
    const { url: googleUrl } = v.parse(v.object({ url: v.string() }), await webStart.json());
    await providers.signInAt(web, new URL(googleUrl), {
      sub: "google-me",
      email: "me@example.com",
    });
    const webMe = v.parse(
      MeUserSchema,
      await (await web.fetchFromPage("/api/me", { method: "GET" })).json(),
    );

    const { returned, verifier } = await signInWithApple(me);
    const exchanged = await exchangeCode(
      harness.request,
      returned.searchParams.get("code") ?? "",
      verifier,
    );
    const { token } = v.parse(NativeTokenJsonSchema, await exchanged.json());
    const nativeMeRes = await harness.request("/api/me", { headers: bearer(token) });
    const nativeMe = v.parse(MeUserSchema, await nativeMeRes.json());

    expect(nativeMeRes.status).toBe(200);
    expect(nativeMe.user.id).toBe(webMe.user.id);
  });

  test("Apple の画面でキャンセルすると、コードを渡さず SIGN_IN_FAILED を返し、流れの cookie も消す", async () => {
    const browser = openBrowser(harness.request);
    const url = await openStart(browser, (await newPkce()).challenge);

    const returned = await providers.cancelAt(browser, url);

    expect(`${returned.protocol}//${returned.host}${returned.pathname}`).toBe(
      "nanaichi://auth/callback",
    );
    expect(returned.searchParams.get("error")).toBe("SIGN_IN_FAILED");
    expect(returned.searchParams.has("code")).toBe(false);
    expect(browser.cookieNames()).not.toContain("nanaichi_native_sign_in");
  });

  test("許可リストに無いメールアドレスの Apple のアカウントには、コードを渡さず EMAIL_NOT_ALLOWED を返す", async () => {
    const { returned } = await signInWithApple({
      sub: "apple-outsider",
      email: "outsider@example.com",
    });

    expect(returned.searchParams.get("error")).toBe("EMAIL_NOT_ALLOWED");
  });

  test("メールを非公開にした中継用のアドレスも、許可リストに無ければ EMAIL_NOT_ALLOWED を返す", async () => {
    const { returned } = await signInWithApple({
      sub: "apple-me",
      email: "abc123@privaterelay.appleid.com",
      privateEmail: true,
    });

    expect(returned.searchParams.get("error")).toBe("EMAIL_NOT_ALLOWED");
  });
});

describe("Apple の設定が足りない環境でのアプリからのログイン", () => {
  test("provider=apple は流れの cookie を置かずに SIGN_IN_FAILED へ戻し、provider=google はエラーログを出さずに続けられる", async () => {
    const { APPLE_KEY_ID: _, ...withoutKeyId } = providers.appleBindings;
    const partial = await startAuthHarness("me@example.com", withoutKeyId);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const challenge = (await newPkce()).challenge;
      const googleRes = await partial.request(
        `/api/native-auth/start?${new URLSearchParams({
          code_challenge: challenge,
          code_challenge_method: "S256",
          provider: "google",
        }).toString()}`,
        { redirect: "manual" },
      );
      expect(googleRes.status).toBe(302);
      expect(new URL(googleRes.headers.get("location") ?? "").host).toBe("accounts.google.com");
      expect(logged).not.toHaveBeenCalled();

      const appleRes = await partial.request(
        `/api/native-auth/start?${new URLSearchParams({
          code_challenge: challenge,
          code_challenge_method: "S256",
          provider: "apple",
        }).toString()}`,
        { redirect: "manual" },
      );
      expect(appleRes.status).toBe(302);
      expect(appleRes.headers.get("location")).toBe(
        "nanaichi://auth/callback?error=SIGN_IN_FAILED",
      );
      expect(appleRes.headers.getSetCookie()).toEqual([]);
      expect(JSON.stringify(logged.mock.calls)).toContain("APPLE_KEY_ID");
      expect(warned).toHaveBeenCalled();
    } finally {
      await partial.dispose();
    }
  });
});

describe("Apple から戻ったときの確かめ", () => {
  test("Apple からの戻りを、start を開いていないブラウザに送り込んでも、コードを渡さない", async () => {
    const started = openBrowser(harness.request);
    const url = await openStart(started, (await newPkce()).challenge);
    const other = openBrowser(harness.request);

    const returned = await providers.signInAt(other, url, me);

    expect(returned.searchParams.get("error")).toBe("SIGN_IN_FAILED");
    expect(returned.searchParams.has("code")).toBe(false);
  });

  test("start のあと同じブラウザで、画面から Apple でログインして callback へ送られても、コードを渡さない", async () => {
    const browser = openBrowser(harness.request);
    await openStart(browser, (await newPkce()).challenge);
    // 画面のログイン（戻り先は `/`）は、この流れの印（flow）を持たない
    const page = await browser.fetchFromPage("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "apple", callbackURL: "/" }),
    });
    const { url } = v.parse(v.object({ url: v.string() }), await page.json());
    const landed = await providers.signInAt(browser, new URL(url), me);
    // 流れの cookie と、start のあとに作られたセッションがそろっている
    const cookies = browser.cookieNames();

    const returned = await browser.open("/api/native-auth/callback");

    expect(landed.pathname).toBe("/");
    expect(cookies).toEqual(
      expect.arrayContaining(["nanaichi_native_sign_in", "better-auth.session_token"]),
    );
    expect(returned.searchParams.get("error")).toBe("SIGN_IN_FAILED");
  });
});
