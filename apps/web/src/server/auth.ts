import { type BetterAuthPlugin, betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { bearer, jwt } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { Allowlist } from "../domain/allowlist.ts";
import { signAppleClientSecret } from "./apple-client-secret.ts";
import { servesMcpOn } from "./base-url.ts";
import {
  type AppleSignIn,
  type AppleSigningKey,
  type AuthConfig,
  describeValidationError,
} from "./env.ts";

/**
 * 許可リストに無いメールアドレスのユーザーを作らせない（Issue #2 の完了条件）。
 *
 * ここで拒否すれば `user` の行がそもそも作られないので、あとから使われることもない。
 * `body.code` を付けると、Better Auth が `errorCallbackURL` に `?error=<code>` を付けて
 * 戻してくれる（`callback.mjs` の `redirectOnError`）。画面はこれを見て理由を出す。
 */
export const guardUserCreation =
  (allowlist: Allowlist) =>
  async (user: { readonly email: string }): Promise<void> => {
    if (Allowlist.permits(allowlist, user.email)) {
      return;
    }

    throw APIError.from("FORBIDDEN", {
      code: "EMAIL_NOT_ALLOWED",
      message: "このメールアドレスでは登録できません",
    });
  };

/**
 * Bearer トークンを cookie の代わりに受ける、Better Auth の `bearer` プラグインのうち受ける側だけ（ADR 0029）。
 *
 * プラグインの `after` のフックは、セッションの cookie を設定する応答のすべてに `set-auth-token` の
 * ヘッダでトークンを載せる。画面の `get-session` などの応答にも載り、HttpOnly の cookie に入れた
 * トークンをページの JavaScript が読めてしまう。ネイティブアプリには使い捨てのコードと引き換えに
 * 渡す（native-auth-routes.ts）ので、`after` は外す。
 *
 * 署名のないトークンを受けると、D1 の `session.token` を読めただけでなりすませるので、署名つきだけを受ける。
 */
const acceptBearerToken = () => {
  const plugin = bearer({ requireSignature: true });
  return {
    id: plugin.id,
    version: plugin.version,
    hooks: { before: plugin.hooks.before },
  } satisfies BetterAuthPlugin;
};

/**
 * Apple のログインの画面の origin。Apple はログインを終えると、この origin のページから
 * `/api/auth/callback/apple` へフォームを POST して戻す（`response_mode=form_post`）。その POST に cookie が
 * 載っていると Better Auth は Origin を確かめるので、信頼する origin に入れる
 */
export const APPLE_SIGN_IN_ORIGIN = "https://appleid.apple.com";

/**
 * Apple の初回登録で名前が来なかったときの表示名。
 *
 * Apple は名前をその Apple ID の初回認可時の form_post にしか送らず、利用者が画面で名前を消すこともできる。
 * 名前が無いと Better Auth が `""` でユーザーを作り Web・iPhone の表示が空欄になるので、メールの `@` より前で補う
 */
const fallbackAppleNameOf = (email: string | undefined): string => {
  const local = email?.split("@")[0]?.trim() ?? "";
  return local !== "" ? local : "Apple";
};

/**
 * Apple のログイン（ADR 0036）。client secret は、Better Auth がインスタンスを作るときに呼ぶこの関数の中で
 * .p8 の鍵から作る（設定を非同期で作る形）。鍵を読めないなどで作れなくても、インスタンスを作れなくなって
 * Google のログインまで止まらないよう、Apple のログインだけを出さない
 */
const appleProvider = (key: AppleSigningKey) => async () => {
  try {
    return {
      clientId: key.clientId,
      clientSecret: await signAppleClientSecret(key, new Date()),
      mapProfileToUser: (profile: { readonly name: string; readonly email?: string }) =>
        profile.name.trim() === "" ? { name: fallbackAppleNameOf(profile.email) } : {},
    };
  } catch (error) {
    // jose のエラーの文面に鍵が入ることはないが、念のため種類だけを出す
    console.error("Apple の client secret を作れないので、Apple のログインを出さない", {
      error: error instanceof Error ? error.name : typeof error,
      howToFix: "APPLE_PRIVATE_KEY に .p8 の中身をそのまま登録し直す（docs/SETUP.md）",
    });
    return { clientId: key.clientId, clientSecret: "", enabled: false };
  }
};

/**
 * Apple の secret を登録していない環境（ローカル・PR のプレビュー・テスト）では、Apple のログインを出さない。
 * 足りない・形が違うときも Apple のログインだけを出さず、直し方をログに出す
 */
const appleProviderOf = (apple: AppleSignIn) => {
  switch (apple.kind) {
    case "Unconfigured":
      return {};
    case "Misconfigured":
      // 値そのものは出さず、どの項目をどう直すかだけを出す
      console.error("Apple のログインの設定が読み込めないので、Apple のログインを出さない", {
        problem: describeValidationError(apple.error),
      });
      return {};
    case "Configured":
      return { apple: appleProvider(apple.key) };
  }
};

/** MCP サーバーのパス（mcp-routes.ts）。アクセストークンはこの URL に宛てて発行する */
export const MCP_PATH = "/api/mcp";

/** MCP サーバーの URL。OAuth の resource（RFC 8707）で、アクセストークンの `aud` になる */
export const mcpResourceOf = (baseURL: string): string => `${baseURL}${MCP_PATH}`;

/**
 * MCP クライアントに許す範囲。記録の読み取りだけ（GLOSSARY「MCP サーバー」）。
 * 書き換える操作を足すときは、別の scope にして連携の許可で選べるようにする。
 */
export const MCP_READ_SCOPE = "journal:read";

/**
 * Better Auth のインスタンスを作る。
 *
 * Workers ではバインディング（env）がリクエスト時にしか手に入らないため、
 * モジュール直下のシングルトンにはせず、リクエストごとに1つ作る。
 * D1（Kysely アダプタ）はインスタンス生成時に DB へ問い合わせないので、
 * リクエストごとに作っても D1 への往復は増えない。
 */
export const createAuth = (config: AuthConfig, baseURL: string) =>
  betterAuth({
    database: config.database,
    secret: config.secret,
    // ホストはリクエストごとに base-url.ts が許可リストと突き合わせて決める。
    // Apple の origin は、Apple が設定済みで `/api/auth/callback/apple` へのフォームの POST のときだけ信頼する。
    // 静的配列で常時入れると、sign-out や callbackURL・MCP の動的クライアント登録にも Apple の origin が通ってしまう
    baseURL,
    trustedOrigins: (request) =>
      config.apple.kind === "Configured" &&
      request?.method === "POST" &&
      new URL(request.url).pathname === "/api/auth/callback/apple"
        ? [baseURL, APPLE_SIGN_IN_ORIGIN]
        : [baseURL],
    // ログインは Google と Apple。メール+パスワードは使わない。
    emailAndPassword: { enabled: false },
    socialProviders: {
      google: {
        clientId: config.googleClientId,
        clientSecret: config.googleClientSecret,
        prompt: "select_account",
      },
      ...appleProviderOf(config.apple),
    },
    // 同じメールアドレスで Google と Apple から入ると、同じユーザーにつなぐ（ADR 0036）。つなぐのは、ログイン先と
    // 作ってあるユーザーの両方がメールアドレスを確かめ済み（email_verified）のときだけ（Better Auth の既定）。
    // Apple の「メールを非公開」の中継用のアドレスはどのユーザーとも一致しないので、新しいユーザーとして作ろうとし、
    // 許可リストに無ければ断られる。つなぐための画面は作らない
    account: { accountLinking: { enabled: true } },
    databaseHooks: {
      user: { create: { before: guardUserCreation(config.allowlist) } },
    },
    // Better Auth はテストの中（NODE_ENV=test）では Origin と CSRF の確かめを既定で止める。本番と同じに確かめさせ、
    // テストで Apple のフォームの POST（`APPLE_SIGN_IN_ORIGIN`）を受けることを確かめられるようにする。本番では既定と同じ
    advanced: { disableOriginCheck: false },
    // jwt プラグインの `/token`（セッションから JWT を作る）は使わない。MCP のトークンは OAuth の `/oauth2/token` で出す
    disabledPaths: ["/token"],
    plugins: [
      // ネイティブアプリは cookie の代わりに `Authorization: Bearer <セッションのトークン>` を送る（ADR 0029）
      acceptBearerToken(),
      // アクセストークンを JWT にして、MCP のルートが D1 を引かずに署名で確かめられるようにする（ADR 0023）
      jwt(),
      // portless の `*.localhost` では MCP サーバーを出さない（base-url.ts の `servesMcpOn`）
      ...(servesMcpOn(baseURL)
        ? [
            mcp({
              resource: mcpResourceOf(baseURL),
              loginPage: "/login",
              consentPage: "/oauth/consent",
              scopes: ["openid", "offline_access", MCP_READ_SCOPE],
              // MCP クライアントは事前に登録できないので、動的登録（RFC 7591）を誰にでも開く。
              // 登録しただけでは何も読めず、ユーザーが連携の許可で選んだクライアントだけが読める（ADR 0023）
              allowDynamicClientRegistration: true,
              allowUnauthenticatedClientRegistration: true,
              // Claude Code などは手元で待ち受ける `http://localhost:<port>/callback` に戻させる。application_type を
              // 送らないクライアントも、loopback の http ならネイティブアプリとして登録できるよう推し量る（RFC 8252）
              clientRegistrationDefaultApplicationType: "infer",
            }),
          ]
        : []),
    ],
  });

export type Auth = ReturnType<typeof createAuth>;
