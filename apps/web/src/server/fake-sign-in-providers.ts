import { decodeProtectedHeader, exportPKCS8, generateKeyPair, jwtVerify, UnsecuredJWT } from "jose";
import { vi } from "vite-plus/test";
import { APPLE_CLIENT_SECRET_AUDIENCE } from "./apple-client-secret.ts";
import { APPLE_REVOKE_ENDPOINT } from "./apple-token-revocation.ts";
import { APPLE_SIGN_IN_ORIGIN } from "./auth.ts";

/**
 * Google と Apple のログイン（ADR 0036）を、本物につながずにテストで歩くための偽物。
 *
 * ログインの画面で人がアカウントを選ぶところと、トークンのエンドポイント（Better Auth がサーバーから
 * コードを引き換える先）と、Apple のトークンの失効の先（アカウントの削除、ADR 0037）だけを差し替える。
 * Better Auth の state の確かめ、Apple のフォームの POST を GET に直すリダイレクト、ユーザーを作る・つなぐところ、
 * 許可リストは本物のまま通る。
 * トークンのエンドポイントと失効の先はサーバーが `globalThis.fetch` で呼ぶので、そこだけを横取りする
 * （miniflare の D1 は undici で通信するので影響しない）。
 */

/** auth-test-harness.ts の GOOGLE_CLIENT_ID */
const GOOGLE_CLIENT_ID = "test-google-client-id";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const APPLE_TOKEN_ENDPOINT = "https://appleid.apple.com/auth/token";

const APPLE_CLIENT_ID = "app.nanaichi.test";
const APPLE_TEAM_ID = "TEAM123456";
const APPLE_KEY_ID = "KEY1234567";

export type Provider = "google" | "apple";

/** ログイン先でログインした人。`sub` はログイン先がその人に振る ID */
export type Identity = Readonly<{
  sub: string;
  email: string;
  /** メールアドレスが確かめ済みか。省略時は Google なら `true`、Apple なら `"true"` */
  emailVerified?: boolean | "true" | "false";
  /** Apple の「メールを非公開」を選んだ。メールアドレスは中継用のもの */
  privateEmail?: boolean;
  /** Apple が初回認可の form_post にだけ載せる名前。省略時は `user` フィールドを送らない */
  appleName?: Readonly<{ firstName?: string; lastName?: string }>;
}>;

/** Apple が受け付けた失効。`token` は Apple が出したトークンそのもの */
type AppleRevocation = Readonly<{ token: string; tokenTypeHint: string }>;

/** 失効の先の失敗のしかた。`Rejected` は Apple が断る（400）、`Unreachable` は届かない */
type RevocationFailure = "Rejected" | "Unreachable";

type SignInAtOptions = Readonly<{
  /** トークンを返す直前に待つフック。同時のコールバックの競合を再現するときに使う */
  beforeTokenResponse?: () => Promise<void>;
}>;

export type FakeSignInProviders = Readonly<{
  /** Apple を設定した環境にする secret（`startAuthHarness` に渡す） */
  appleBindings: Readonly<Pick<Env, "APPLE_CLIENT_ID" | "APPLE_TEAM_ID" | "APPLE_KEY_ID">> & {
    readonly APPLE_PRIVATE_KEY: string;
  };
  /**
   * ログイン先の画面で `identity` がログインし終え、ブラウザをこのサーバーへ戻すところ。
   * `authorizationURL` は、ログイン先へ送られたときの URL
   */
  signInAt: (
    browser: Browser,
    authorizationURL: URL,
    identity: Identity,
    options?: SignInAtOptions,
  ) => Promise<URL>;
  /**
   * ログイン先の画面でユーザーがキャンセルし、ブラウザをエラーつきで戻すところ。
   * Apple は `error=user_cancelled_authorize` をフォームの POST で戻す
   */
  cancelAt: (browser: Browser, authorizationURL: URL, error?: string) => Promise<URL>;
  /**
   * Apple が受け付けた失効。Apple の文書（Revoke tokens）の形で、正しい client secret とともに送られたものだけが入る
   */
  appleRevocations: () => ReadonlyArray<AppleRevocation>;
  /** これより後の失効を、`failure` のしかたで失敗させる */
  failAppleRevocations: (failure: RevocationFailure) => void;
}>;

/** リクエストを送る先（auth-test-harness.ts の `request`） */
type SendRequest = (path: string, init?: RequestInit) => Promise<Response>;

type Cookie = Readonly<{ name: string; value: string; path: string }>;

/**
 * cookie を持ち、同じサーバーの `/api/` へのリダイレクトをたどるブラウザ。
 * cookie はすべて SameSite=Lax（Better Auth と native-auth-routes.ts）なので、トップレベルの GET と
 * 同じサイトからの POST にだけ載せ、ほかのサイトのページからの POST には載せない
 */
export type Browser = Readonly<{
  /** トップレベルで開き、リダイレクトをたどる。止まった先（画面・アプリのスキーム・ほかのサイト）を返す */
  open: (path: string) => Promise<URL>;
  /** このサーバーのページから API を呼ぶ（画面の `authClient` と同じ。Origin を付ける） */
  fetchFromPage: (path: string, init: RequestInit) => Promise<Response>;
  /** ほかのサイト（`origin`）のページからフォームを POST し、リダイレクトをたどる */
  submitFormFrom: (origin: string, path: string, fields: Record<string, string>) => Promise<URL>;
  /** いま持っている cookie の名前 */
  cookieNames: () => ReadonlyArray<string>;
}>;

/** auth-test-harness.ts の ORIGIN */
const ORIGIN = "http://localhost:5173";

const isExpired = (attributes: ReadonlyArray<string>): boolean =>
  attributes.some((attribute) => /^max-age=0$/i.test(attribute.trim()));

export const openBrowser = (request: SendRequest): Browser => {
  const jar = new Map<string, Cookie>();

  const keep = (res: Response) => {
    for (const header of res.headers.getSetCookie()) {
      const [pair = "", ...attributes] = header.split(";");
      const name = pair.slice(0, pair.indexOf("="));
      const value = pair.slice(pair.indexOf("=") + 1);
      const path =
        attributes
          .map((attribute) => attribute.trim())
          .find((attribute) => attribute.toLowerCase().startsWith("path="))
          ?.slice("path=".length) ?? "/";
      if (isExpired(attributes) || value === "") {
        jar.delete(name);
      } else {
        jar.set(name, { name, value, path });
      }
    }
  };

  const cookieFor = (path: string): string =>
    [...jar.values()]
      .filter((cookie) => path.startsWith(cookie.path))
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");

  const withCookie = (path: string, headers: HeadersInit = {}): Headers => {
    const merged = new Headers(headers);
    const cookie = cookieFor(path);
    if (cookie !== "") {
      merged.set("cookie", cookie);
    }
    return merged;
  };

  /** 同じサーバーの `/api/` へのリダイレクトだけをたどる。画面のパスとアプリのスキームとほかのサイトで止まる */
  const follow = async (res: Response): Promise<URL> => {
    keep(res);
    const location = new URL(res.headers.get("location") ?? "", ORIGIN);
    if (
      res.status !== 302 ||
      location.origin !== ORIGIN ||
      !location.pathname.startsWith("/api/")
    ) {
      return location;
    }
    const path = `${location.pathname}${location.search}`;
    return follow(await request(path, { headers: withCookie(path), redirect: "manual" }));
  };

  return {
    open: async (path) =>
      follow(await request(path, { headers: withCookie(path), redirect: "manual" })),
    fetchFromPage: async (path, init) => {
      const headers = withCookie(path, init.headers);
      headers.set("origin", ORIGIN);
      const res = await request(path, { ...init, headers, redirect: "manual" });
      keep(res);
      return res;
    },
    submitFormFrom: async (origin, path, fields) =>
      follow(
        await request(path, {
          method: "POST",
          // ほかのサイトからのトップレベルの POST なので、SameSite=Lax の cookie は載らない
          headers: {
            origin,
            "content-type": "application/x-www-form-urlencoded",
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
          body: new URLSearchParams(fields).toString(),
          redirect: "manual",
        }),
      ),
    cookieNames: () => [...jar.keys()],
  };
};

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

const s256 = async (verifier: string): Promise<string> => {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
};

/** Better Auth はトークンのエンドポイントから受けた id_token の署名を確かめずに読むので、署名は付けない */
const idTokenOf = (provider: Provider, identity: Identity): string => {
  const now = seconds(new Date());
  switch (provider) {
    case "google":
      return new UnsecuredJWT({
        iss: "https://accounts.google.com",
        aud: GOOGLE_CLIENT_ID,
        sub: identity.sub,
        email: identity.email,
        email_verified: identity.emailVerified ?? true,
        name: "Google の名前",
        iat: now,
        exp: now + 3600,
      }).encode();
    case "apple":
      // Apple は email_verified と is_private_email を文字列で送ることがある
      return new UnsecuredJWT({
        iss: APPLE_SIGN_IN_ORIGIN,
        aud: APPLE_CLIENT_ID,
        sub: identity.sub,
        email: identity.email,
        email_verified: identity.emailVerified ?? "true",
        is_private_email: identity.privateEmail === true ? "true" : "false",
        iat: now,
        exp: now + 600,
      }).encode();
  }
};

const fail = (error: string) => Response.json({ error }, { status: 400 });

type IssuedGrant = Readonly<{
  provider: Provider;
  identity: Identity;
  clientId: string;
  redirectUri: string;
  codeChallenge: string | null;
  beforeTokenResponse: (() => Promise<void>) | undefined;
}>;

const expectedClientIdOf = (provider: Provider): string => {
  switch (provider) {
    case "google":
      return GOOGLE_CLIENT_ID;
    case "apple":
      return APPLE_CLIENT_ID;
  }
};

/**
 * 偽の Google と Apple を用意し、`globalThis.fetch` のうちトークンのエンドポイントへのものだけを横取りする。
 * テストの `afterEach` で `vi.restoreAllMocks()` を呼んで戻す
 */
export const fakeSignInProviders = async (): Promise<FakeSignInProviders> => {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const issued = new Map<string, IssuedGrant>();
  const revocations: Array<AppleRevocation> = [];
  let revocationFailure: RevocationFailure | undefined;

  /**
   * Apple が受ける client secret か。Apple の文書（Creating a client secret）の形で、この鍵で署名してあるか。
   * 違えば本物と同じく invalid_client で断るので、ログインのテストは client secret の作り方の誤りでも落ちる
   */
  const isAppleClientSecret = async (secret: string): Promise<boolean> => {
    try {
      const { payload } = await jwtVerify(secret, publicKey, {
        algorithms: ["ES256"],
        issuer: APPLE_TEAM_ID,
        subject: APPLE_CLIENT_ID,
        audience: APPLE_CLIENT_SECRET_AUDIENCE,
      });
      return decodeProtectedHeader(secret).kid === APPLE_KEY_ID && payload.exp !== undefined;
    } catch {
      return false;
    }
  };

  const tokenEndpoint = async (provider: Provider, request: Request) => {
    const form = new URLSearchParams(await request.text());
    const clientId = form.get("client_id") ?? "";
    const clientSecret = form.get("client_secret") ?? "";
    if (clientId !== expectedClientIdOf(provider)) {
      return fail("invalid_client");
    }
    if (provider === "apple" && !(await isAppleClientSecret(clientSecret))) {
      return fail("invalid_client");
    }
    // コードは1回だけ引き換えられる
    const code = form.get("code") ?? "";
    const grant = issued.get(code);
    issued.delete(code);
    if (
      grant === undefined ||
      grant.provider !== provider ||
      grant.clientId !== clientId ||
      (form.get("redirect_uri") ?? "") !== grant.redirectUri
    ) {
      return fail("invalid_grant");
    }
    if (grant.codeChallenge !== null) {
      const verifier = form.get("code_verifier") ?? "";
      if (verifier === "" || (await s256(verifier)) !== grant.codeChallenge) {
        return fail("invalid_grant");
      }
    }
    await grant.beforeTokenResponse?.();
    return Response.json({
      access_token: `access-${code}`,
      token_type: "Bearer",
      expires_in: 3600,
      id_token: idTokenOf(provider, grant.identity),
      // Apple はコードを引き換えると refresh token も返す。アカウントの削除で失効させる
      ...(provider === "apple" ? { refresh_token: `refresh-${code}` } : {}),
    });
  };

  /** Apple の失効の先。client_id と client secret が違えば、本物と同じく invalid_client で断る */
  const revokeEndpoint = async (request: Request) => {
    if (revocationFailure === "Unreachable") {
      throw new TypeError("fetch failed");
    }
    const form = new URLSearchParams(await request.text());
    if (
      form.get("client_id") !== APPLE_CLIENT_ID ||
      !(await isAppleClientSecret(form.get("client_secret") ?? ""))
    ) {
      return fail("invalid_client");
    }
    if (revocationFailure === "Rejected") {
      return fail("invalid_request");
    }
    revocations.push({
      token: form.get("token") ?? "",
      tokenTypeHint: form.get("token_type_hint") ?? "",
    });
    return new Response(null, { status: 200 });
  };

  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    switch (request.url) {
      case GOOGLE_TOKEN_ENDPOINT:
        return tokenEndpoint("google", request);
      case APPLE_TOKEN_ENDPOINT:
        return tokenEndpoint("apple", request);
      case APPLE_REVOKE_ENDPOINT:
        return revokeEndpoint(request);
      default:
        return realFetch(input, init);
    }
  });

  const providerOf = (authorizationURL: URL): Provider =>
    authorizationURL.origin === APPLE_SIGN_IN_ORIGIN ? "apple" : "google";

  return {
    appleBindings: {
      APPLE_CLIENT_ID,
      APPLE_TEAM_ID,
      APPLE_KEY_ID,
      APPLE_PRIVATE_KEY: await exportPKCS8(privateKey),
    },
    signInAt: async (browser, authorizationURL, identity, options) => {
      const provider = providerOf(authorizationURL);
      const code = `${provider}-code-${crypto.randomUUID()}`;
      const redirectUri = authorizationURL.searchParams.get("redirect_uri") ?? "";
      issued.set(code, {
        provider,
        identity,
        clientId: authorizationURL.searchParams.get("client_id") ?? "",
        redirectUri,
        codeChallenge: authorizationURL.searchParams.get("code_challenge"),
        beforeTokenResponse: options?.beforeTokenResponse,
      });
      const state = authorizationURL.searchParams.get("state") ?? "";
      const callbackPath = new URL(redirectUri).pathname;
      switch (provider) {
        case "google":
          // Google はトップレベルの GET で戻す
          return browser.open(`${callbackPath}?${new URLSearchParams({ code, state }).toString()}`);
        case "apple": {
          // Apple は自分のページからフォームを POST して戻す（`response_mode=form_post`）。
          // 名前は、その人が初めてログインしたときだけ `user` に載る（省略されることもある）
          const fields: Record<string, string> = { code, state };
          if (identity.appleName !== undefined) {
            fields["user"] = JSON.stringify({ name: identity.appleName });
          }
          return browser.submitFormFrom(APPLE_SIGN_IN_ORIGIN, callbackPath, fields);
        }
      }
    },
    cancelAt: async (browser, authorizationURL, error) => {
      const provider = providerOf(authorizationURL);
      const state = authorizationURL.searchParams.get("state") ?? "";
      const callbackPath = new URL(authorizationURL.searchParams.get("redirect_uri") ?? "")
        .pathname;
      switch (provider) {
        case "google":
          return browser.open(
            `${callbackPath}?${new URLSearchParams({ error: error ?? "access_denied", state }).toString()}`,
          );
        case "apple":
          return browser.submitFormFrom(APPLE_SIGN_IN_ORIGIN, callbackPath, {
            error: error ?? "user_cancelled_authorize",
            state,
          });
      }
    },
    appleRevocations: () => [...revocations],
    failAppleRevocations: (failure) => {
      revocationFailure = failure;
    },
  };
};
