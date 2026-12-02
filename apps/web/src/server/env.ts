import { Result } from "@praha/byethrow";
import * as v from "valibot";
import { AllowlistSchema, type Allowlist } from "../domain/allowlist.ts";
import { schemaResult, type ValidationError } from "../domain/schema-result.ts";
import { Sensitive } from "../domain/sensitive.ts";
import { describeIssuePaths } from "./validation-error.ts";

declare global {
  /**
   * wrangler が生成するバインディング（`DB` / `USER_DO`）に、secret として登録する値を足す。
   * secret は wrangler.jsonc に書かないため `wrangler types` では生成されず、ここで宣言する。
   */
  interface Env {
    /** Better Auth の署名鍵。32文字以上。`wrangler secret put BETTER_AUTH_SECRET` で登録する */
    readonly BETTER_AUTH_SECRET: string;
    readonly GOOGLE_CLIENT_ID: string;
    readonly GOOGLE_CLIENT_SECRET: string;
    /** 許可リスト。カンマ区切りのメールアドレス。PII なので secret として登録する */
    readonly ALLOWED_EMAILS: string;
    /**
     * `enabled` のときだけテスト用のログイン（`test-sign-in.ts`）を開く。ローカルの開発サーバーと
     * E2E でだけ `.dev.vars` や `e2e.config.ts` から渡す。本番では登録しない（ADR 0008）
     */
    readonly TEST_SIGN_IN?: string;
    // Sign in with Apple（ADR 0036）の4つ。そろえて登録したときだけ Apple のログインを出し、1つもなければ
    // Apple なしで動く（ローカルの開発サーバー・PR のプレビュー・テスト）。docs/SETUP.md の手順で登録する
    /** Services ID。Web のログインで Apple に渡す client_id */
    readonly APPLE_CLIENT_ID?: string;
    /** Apple Developer のチーム ID */
    readonly APPLE_TEAM_ID?: string;
    /** Sign in with Apple のキー（.p8）の Key ID */
    readonly APPLE_KEY_ID?: string;
    /** そのキーの .p8 の中身（PKCS #8 の PEM） */
    readonly APPLE_PRIVATE_KEY?: string;
  }
}

const AuthEnvSchema = v.object({
  BETTER_AUTH_SECRET: v.pipe(v.string(), v.minLength(32)),
  GOOGLE_CLIENT_ID: v.pipe(v.string(), v.nonEmpty()),
  GOOGLE_CLIENT_SECRET: v.pipe(v.string(), v.nonEmpty()),
  ALLOWED_EMAILS: AllowlistSchema,
});

const APPLE_ENV_KEYS = [
  "APPLE_CLIENT_ID",
  "APPLE_TEAM_ID",
  "APPLE_KEY_ID",
  "APPLE_PRIVATE_KEY",
] as const;

/** チーム ID と Key ID は、Apple Developer が振る英大文字と数字の 10 文字 */
const AppleIdentifierSchema = v.pipe(v.string(), v.regex(/^[A-Z0-9]{10}$/));

const AppleEnvSchema = v.object({
  // Services ID は空白を含まない（例: app.nanaichi.web）
  APPLE_CLIENT_ID: v.pipe(v.string(), v.regex(/^\S+$/)),
  APPLE_TEAM_ID: AppleIdentifierSchema,
  APPLE_KEY_ID: AppleIdentifierSchema,
  // jose の importPKCS8 は先頭が `-----BEGIN PRIVATE KEY-----` であることを厳密に求め、
  // マーカーと空白以外の余計な文字を許さない。前後の空白・改行だけを除いたうえで形を確かめる
  APPLE_PRIVATE_KEY: v.pipe(
    v.string(),
    v.trim(),
    v.regex(/^-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----$/),
    v.transform(Sensitive.of),
  ),
});

/** Apple に渡す client secret（ES256 の JWT）を作るための値（apple-client-secret.ts） */
export type AppleSigningKey = Readonly<{
  /** Services ID。client secret の `sub` で、Apple に渡す client_id */
  clientId: string;
  /** client secret の `iss` */
  teamId: string;
  /** client secret のヘッダの `kid` */
  keyId: string;
  /** .p8 の中身。秘密の値なのでログに出ないよう包む */
  privateKey: Sensitive<string>;
}>;

/**
 * Sign in with Apple の設定。APPLE_* を1つも登録していなければ Apple のログインを出さない。
 * 足りない・形が違うときも Apple のログインだけを出さず、Google のログインとセッションは止めない（auth.ts）
 */
export type AppleSignIn =
  | Readonly<{ kind: "Unconfigured" }>
  | Readonly<{ kind: "Misconfigured"; error: ValidationError }>
  | Readonly<{ kind: "Configured"; key: AppleSigningKey }>;

/** 認証まわりで必要な設定とバインディング。境界で検証済みの値だけを持つ。 */
export type AuthConfig = Readonly<{
  secret: string;
  googleClientId: string;
  googleClientSecret: string;
  apple: AppleSignIn;
  allowlist: Allowlist;
  database: D1Database;
}>;

const parseAuthEnv = schemaResult(AuthEnvSchema);
const parseAppleEnv = schemaResult(AppleEnvSchema);

/**
 * 1つもなければ Apple なし。1つでもあれば4つとも検証し、足りない・形が違えば、どの項目かを持って
 * `Misconfigured` にする。ほかの secret と違って認証の設定全体を誤りにはしない。Apple を選んでいない人の
 * Google のログインや、ログイン済みのセッションまで止めることになるため
 */
export const parseAppleSignIn = (
  env: Readonly<Pick<Env, (typeof APPLE_ENV_KEYS)[number]>>,
): AppleSignIn => {
  if (APPLE_ENV_KEYS.every((key) => (env[key] ?? "") === "")) {
    return { kind: "Unconfigured" };
  }
  const parsed = parseAppleEnv(env);
  if (Result.isFailure(parsed)) {
    return { kind: "Misconfigured", error: parsed.error };
  }
  return {
    kind: "Configured",
    key: {
      clientId: parsed.value.APPLE_CLIENT_ID,
      teamId: parsed.value.APPLE_TEAM_ID,
      keyId: parsed.value.APPLE_KEY_ID,
      privateKey: parsed.value.APPLE_PRIVATE_KEY,
    },
  };
};

/**
 * バインディングから認証の設定を組み立てる。値はすべて実行時に外から来るため、
 * 型を信じずスキーマで検証する（kamae boundary-defense）。
 */
export const parseAuthConfig = (env: Env): Result.Result<AuthConfig, ValidationError> =>
  Result.pipe(
    parseAuthEnv(env),
    Result.map((parsed) => ({
      secret: parsed.BETTER_AUTH_SECRET,
      googleClientId: parsed.GOOGLE_CLIENT_ID,
      googleClientSecret: parsed.GOOGLE_CLIENT_SECRET,
      apple: parseAppleSignIn(env),
      allowlist: parsed.ALLOWED_EMAILS,
      database: env.DB,
    })),
  );

const APPLE_HOW_TO_FIX =
  "APPLE_* の4つを docs/SETUP.md の「Sign in with Apple」の手順でそろえて登録し直す（Apple を使わないなら4つとも消す）";

/**
 * 項目ごとに、設定されていなかったときに何をすればよいか。
 *
 * 「BETTER_AUTH_SECRET が不正」だけでは、未設定なのか短すぎるのか分からず、
 * 本番で 500 が出たときに原因へたどり着けない。値そのものは出せないので、
 * 代わりに直し方を出す。
 */
const HOW_TO_FIX: Readonly<Record<string, string>> = {
  BETTER_AUTH_SECRET: "32文字以上を `pnpm cf secret put BETTER_AUTH_SECRET` で登録する",
  GOOGLE_CLIENT_ID: "`pnpm cf secret put GOOGLE_CLIENT_ID` で登録する",
  GOOGLE_CLIENT_SECRET: "`pnpm cf secret put GOOGLE_CLIENT_SECRET` で登録する",
  ALLOWED_EMAILS: "許可するメールアドレスを `pnpm cf secret put ALLOWED_EMAILS` で登録する",
  APPLE_CLIENT_ID: APPLE_HOW_TO_FIX,
  APPLE_TEAM_ID: APPLE_HOW_TO_FIX,
  APPLE_KEY_ID: APPLE_HOW_TO_FIX,
  APPLE_PRIVATE_KEY: APPLE_HOW_TO_FIX,
};

/**
 * 検証エラーをログに出せる文字列にする。
 *
 * `issue.message` は入力値を含むことがあり、`ALLOWED_EMAILS` なら PII が、
 * `BETTER_AUTH_SECRET` なら鍵そのものがログに出てしまう。どの項目をどう直すかだけを返す。
 */
export const describeValidationError = (error: ValidationError): string =>
  describeIssuePaths(error)
    .map((path) => {
      const howToFix = HOW_TO_FIX[path];
      return howToFix === undefined ? path : `${path}（${howToFix}）`;
    })
    .join(", ");
