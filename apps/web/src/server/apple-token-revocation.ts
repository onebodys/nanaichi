import * as v from "valibot";
import { Sensitive } from "../domain/sensitive.ts";
import { signAppleClientSecret } from "./apple-client-secret.ts";
import { type AppleSignIn, describeValidationError } from "./env.ts";

/** Apple のトークンを失効させる先（Apple の文書「Revoke tokens」） */
export const APPLE_REVOKE_ENDPOINT = "https://appleid.apple.com/auth/revoke";

/** Apple が応えないときに、アカウントの削除を待たせる上限 */
const REVOKE_TIMEOUT_MS = 10_000;

/**
 * 失効させる Apple のトークン。Better Auth が Apple のログインのたびに D1 の `account` に置いたもの。
 * refresh token を失効させれば、そこから出した access token もまとめて失効する
 */
export type AppleToken =
  | Readonly<{ kind: "RefreshToken"; value: Sensitive<string> }>
  | Readonly<{ kind: "AccessToken"; value: Sensitive<string> }>;

const tokenTypeHintOf = (token: AppleToken): string => {
  switch (token.kind) {
    case "RefreshToken":
      return "refresh_token";
    case "AccessToken":
      return "access_token";
  }
};

const presentOrUndefined = (token: string | null): Sensitive<string> | undefined =>
  token === null || token === "" ? undefined : Sensitive.of(token);

const AppleAccountRowSchema = v.object({
  refreshToken: v.nullable(v.string()),
  accessToken: v.nullable(v.string()),
});

/** 行の refresh token を、無ければ access token を選ぶ。どちらも無ければ失効させるものはない */
const tokenOf = (row: v.InferOutput<typeof AppleAccountRowSchema>): AppleToken | undefined => {
  const refreshToken = presentOrUndefined(row.refreshToken);
  if (refreshToken !== undefined) {
    return { kind: "RefreshToken", value: refreshToken };
  }
  const accessToken = presentOrUndefined(row.accessToken);
  return accessToken === undefined ? undefined : { kind: "AccessToken", value: accessToken };
};

/** Apple でログインしたことがある人（`account` に `providerId = apple` の行がある）の、失効させるトークン */
export const appleTokensOf = async (
  db: D1Database,
  userId: string,
): Promise<ReadonlyArray<AppleToken>> => {
  const { results } = await db
    .prepare(
      `select "refreshToken", "accessToken" from "account" where "userId" = ? and "providerId" = 'apple'`,
    )
    .bind(userId)
    .all();
  return results.flatMap((row) => {
    const parsed = v.safeParse(AppleAccountRowSchema, row);
    if (!parsed.success) {
      // 検証のエラーの文面にはトークンが入りうるので出さない
      throw new Error("account の行が Apple のトークンの形でない");
    }
    const token = tokenOf(parsed.output);
    return token === undefined ? [] : [token];
  });
};

/** Apple が失敗の本文に入れる `error`（`invalid_client` など）。英小文字と `_` だけのものをログに出す */
const AppleErrorBodySchema = v.object({ error: v.pipe(v.string(), v.regex(/^[a-z_]{1,40}$/)) });

const appleErrorOf = async (res: Response): Promise<string> => {
  const body: unknown = await res.json().catch(() => undefined);
  const parsed = v.safeParse(AppleErrorBodySchema, body);
  return parsed.success ? parsed.output.error : "unknown";
};

const revokeOne = async (clientId: string, clientSecret: string, token: AppleToken) => {
  const tokenType = tokenTypeHintOf(token);
  try {
    const res = await fetch(APPLE_REVOKE_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        token: token.value.unwrap(),
        token_type_hint: tokenType,
      }).toString(),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error("Apple のトークンを失効させられなかったが、アカウントは消す", {
        tokenType,
        status: res.status,
        error: await appleErrorOf(res),
      });
    }
  } catch (error) {
    console.error("Apple のトークンを失効させる先に届かなかったが、アカウントは消す", {
      tokenType,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
};

/**
 * Apple のトークンを失効させる（App Store の審査の決まり、ADR 0037）。client secret はログインと同じく鍵から作る（ADR 0036）。
 *
 * 失敗してもアカウントの削除は進めるので、ここは例外を投げず、失敗をログに残すだけにする。ログにトークンや client secret は出さない。
 * Apple の設定が無い環境（ローカル・PR のプレビュー・テスト）では呼ばない
 */
export const revokeAppleTokens = async (
  apple: AppleSignIn,
  tokens: ReadonlyArray<AppleToken>,
  now: Date,
): Promise<void> => {
  if (tokens.length === 0) {
    return;
  }
  switch (apple.kind) {
    case "Unconfigured":
      console.warn("Apple の設定が無いので、Apple のトークンを失効させずにアカウントを消す");
      return;
    case "Misconfigured":
      console.error(
        "Apple の設定が読み込めないので、Apple のトークンを失効させずにアカウントを消す",
        {
          problem: describeValidationError(apple.error),
        },
      );
      return;
    case "Configured": {
      const clientSecret = await signAppleClientSecret(apple.key, now).catch((error: unknown) => {
        console.error(
          "Apple の client secret を作れないので、Apple のトークンを失効させずにアカウントを消す",
          {
            error: error instanceof Error ? error.name : typeof error,
            howToFix: "APPLE_PRIVATE_KEY に .p8 の中身をそのまま登録し直す（docs/SETUP.md）",
          },
        );
        return undefined;
      });
      if (clientSecret === undefined) {
        return;
      }
      for (const token of tokens) {
        await revokeOne(apple.key.clientId, clientSecret, token);
      }
    }
  }
};
