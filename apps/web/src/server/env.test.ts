import { exportPKCS8, generateKeyPair } from "jose";
import { describe, expect, test } from "vite-plus/test";
import type { ValidationError } from "../domain/schema-result.ts";
import { signAppleClientSecret } from "./apple-client-secret.ts";
import { describeIssuePaths } from "./validation-error.ts";
import { type AppleSignIn, describeValidationError, parseAppleSignIn } from "./env.ts";

/** valibot は検証に失敗した値を message に載せてくる。それがログに出ないことを確かめる。 */
const errorFor = (path: string, leakedValue: string): ValidationError => ({
  kind: "ValidationError",
  issues: [{ message: `Invalid length: Received "${leakedValue}"`, path: [path] }],
});

describe("設定エラーの説明", () => {
  test("どの項目が不正かを示す", () => {
    const described = describeValidationError(errorFor("BETTER_AUTH_SECRET", "short"));

    expect(described).toContain("BETTER_AUTH_SECRET");
  });

  test("直し方を示す", () => {
    const described = describeValidationError(errorFor("BETTER_AUTH_SECRET", "short"));

    expect(described).toContain("pnpm cf secret put BETTER_AUTH_SECRET");
  });

  test("秘密の値そのものは出さない", () => {
    const described = describeValidationError(errorFor("BETTER_AUTH_SECRET", "super-secret-value"));

    expect(described).not.toContain("super-secret-value");
  });

  test("メールアドレス（PII）も出さない", () => {
    const described = describeValidationError(errorFor("ALLOWED_EMAILS", "me@example.com"));

    expect(described).not.toContain("me@example.com");
    expect(described).toContain("ALLOWED_EMAILS");
  });
});

describe("Sign in with Apple の設定", () => {
  const PRIVATE_KEY =
    "-----BEGIN PRIVATE KEY-----\nMIGTAgEAMBMGByqGSM49AgEGCCqGSM49\n-----END PRIVATE KEY-----\n";
  const apple = {
    APPLE_CLIENT_ID: "app.nanaichi.web",
    APPLE_TEAM_ID: "TEAM123456",
    APPLE_KEY_ID: "KEY1234567",
    APPLE_PRIVATE_KEY: PRIVATE_KEY,
  };

  /** 設定の誤りなら、その中身（どの項目か）を返す。誤りでなければテストを落とす */
  const misconfiguredOf = (parsed: AppleSignIn) => {
    switch (parsed.kind) {
      case "Misconfigured":
        return parsed.error;
      case "Unconfigured":
      case "Configured":
        throw new Error(`設定の誤りにならなかった: ${parsed.kind}`);
    }
  };

  test("APPLE_* を1つも登録していなければ、Apple のログインを出さない設定になる", () => {
    expect(parseAppleSignIn({})).toEqual({ kind: "Unconfigured" });
  });

  test(".dev.vars の見本のように空の値だけなら、登録していないのと同じに扱う", () => {
    const parsed = parseAppleSignIn({
      APPLE_CLIENT_ID: "",
      APPLE_TEAM_ID: "",
      APPLE_KEY_ID: "",
      APPLE_PRIVATE_KEY: "",
    });

    expect(parsed).toEqual({ kind: "Unconfigured" });
  });

  test("4つそろえば Apple のログインを出し、鍵は伏せて持つ", () => {
    const parsed = parseAppleSignIn(apple);

    if (parsed.kind !== "Configured") {
      throw new Error("4つそろっているのに Apple の設定にならなかった");
    }
    expect(parsed.key).toMatchObject({
      clientId: "app.nanaichi.web",
      teamId: "TEAM123456",
      keyId: "KEY1234567",
    });
    expect(parsed.key.privateKey.unwrap()).toBe(PRIVATE_KEY.trim());
    expect(JSON.stringify(parsed)).not.toContain("BEGIN PRIVATE KEY");
  });

  test("鍵の前後に改行や空白があっても取り除いて読み込み、署名に使える", async () => {
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const pem = await exportPKCS8(privateKey);
    const parsed = parseAppleSignIn({ ...apple, APPLE_PRIVATE_KEY: `\n  ${pem}  \n` });

    if (parsed.kind !== "Configured") {
      throw new Error("前後の空白つきの鍵が Apple の設定にならなかった");
    }
    expect(parsed.key.privateKey.unwrap().startsWith("-----BEGIN PRIVATE KEY-----")).toBe(true);
    await expect(signAppleClientSecret(parsed.key, new Date())).resolves.toMatch(
      /^[^.]+\.[^.]+\.[^.]+$/,
    );
  });

  test("鍵のマーカーの前後に余計な文字が混ざっていれば設定の誤りにする", () => {
    const error = misconfiguredOf(
      parseAppleSignIn({ ...apple, APPLE_PRIVATE_KEY: `prefix\n${PRIVATE_KEY}` }),
    );

    expect(describeIssuePaths(error)).toEqual(["APPLE_PRIVATE_KEY"]);
  });

  test("APPLE_CLIENT_ID に空白が混ざっていれば設定の誤りにする", () => {
    for (const invalid of ["   ", " app.nanaichi.web ", "app nanaichi"]) {
      const error = misconfiguredOf(parseAppleSignIn({ ...apple, APPLE_CLIENT_ID: invalid }));
      expect(describeIssuePaths(error)).toEqual(["APPLE_CLIENT_ID"]);
    }
  });

  test("1つでも足りなければ、Apple を黙って消さずに設定の誤りにして、足りない項目を示す", () => {
    const { APPLE_KEY_ID: _, ...withoutKeyId } = apple;

    const error = misconfiguredOf(parseAppleSignIn(withoutKeyId));

    expect(describeIssuePaths(error)).toEqual(["APPLE_KEY_ID"]);
  });

  test("チーム ID が Apple Developer の形（英大文字と数字の 10 文字）でなければ、設定の誤りにする", () => {
    const error = misconfiguredOf(parseAppleSignIn({ ...apple, APPLE_TEAM_ID: "team-id" }));

    expect(describeIssuePaths(error)).toEqual(["APPLE_TEAM_ID"]);
  });

  test(".p8 の中身でなければ設定の誤りにし、直し方を示しても鍵そのものは出さない", () => {
    const error = misconfiguredOf(
      parseAppleSignIn({ ...apple, APPLE_PRIVATE_KEY: "secret-key-material" }),
    );

    const described = describeValidationError(error);
    expect(described).toContain("docs/SETUP.md");
    expect(described).not.toContain("secret-key-material");
  });
});
