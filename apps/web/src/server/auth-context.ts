import { Result } from "@praha/byethrow";
import type { Context } from "hono";
import type { Allowlist } from "../domain/allowlist.ts";
import { createAuth, type Auth } from "./auth.ts";
import { resolveBaseURL } from "./base-url.ts";
import { type AuthConfig, describeValidationError, parseAuthConfig } from "./env.ts";
import type { AppEnv } from "./hono-context.ts";

/**
 * リクエストのバインディングから、検証済みの認証の設定を返す。
 *
 * Workers のバインディングはリクエスト時にしか手に入らないのでモジュール直下では作れない。
 * 同じリクエスト内では1つを使い回し、設定の検証を繰り返さない。
 */
export const authConfigFor = (c: Context<AppEnv>): AuthConfig => {
  const cached = c.get("authConfig");
  if (cached !== undefined) {
    return cached;
  }

  const config = parseAuthConfig(c.env);
  if (Result.isFailure(config)) {
    // 設定漏れは想定内の失敗ではなく障害。どの項目が不正かだけを出し、値は出さない。
    throw new Error(`認証の設定が読み込めません: ${describeValidationError(config.error)}`);
  }

  c.set("authConfig", config.value);
  return config.value;
};

/**
 * Better Auth に `socialProviders.apple` を載せるリクエストか。
 *
 * Better Auth はインスタンスの初期化時に `socialProviders.apple()` を毎回待つ。セッションの確かめだけの
 * `/api/me` や `/.well-known/*` でも組み立てると、設定不備や鍵破損のときに Apple と無関係な全リクエストで
 * `console.error` が出続け、通常時も毎回鍵の読み込みと署名が走る。Apple のログインに関わる経路だけに絞る
 */
const needsAppleProvider = (requestUrl: string): boolean => {
  const url = new URL(requestUrl);
  return (
    url.pathname === "/api/auth/sign-in/social" ||
    url.pathname === "/api/auth/callback/apple" ||
    (url.pathname === "/api/native-auth/start" && url.searchParams.get("provider") === "apple")
  );
};

/**
 * リクエストに紐づく Better Auth のインスタンスを返す。
 *
 * 同じリクエスト内では1つを使い回し、アダプタの初期化を繰り返さない。
 */
export const authFor = (c: Context<AppEnv>): Auth => {
  const cached = c.get("auth");
  if (cached !== undefined) {
    return cached;
  }

  const config = authConfigFor(c);
  const auth = createAuth(
    needsAppleProvider(c.req.url) ? config : { ...config, apple: { kind: "Unconfigured" } },
    resolveBaseURL(c.req.url),
  );
  c.set("auth", auth);
  return auth;
};

export const allowlistFor = (c: Context<AppEnv>): Allowlist => authConfigFor(c).allowlist;
