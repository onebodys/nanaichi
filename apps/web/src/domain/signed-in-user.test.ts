import { describe, expect, test } from "vite-plus/test";
import * as v from "valibot";
import { SignedInUserJsonSchema } from "./signed-in-user.ts";

describe("ログインしている人（GET /api/me の応答）", () => {
  test("ユーザーの ID を読み、メールアドレスは読まない", () => {
    const parsed = v.safeParse(SignedInUserJsonSchema, {
      user: { id: "u1", name: "テスト", email: "someone@example.com", image: null },
    });

    expect(parsed.success && parsed.output).toEqual({ user: { id: "u1" } });
  });

  test.each([
    ["ユーザーがない", {}],
    ["ユーザーの ID がない", { user: { name: "テスト" } }],
  ])("%s応答は、形が違うとして通さない", (_, body) => {
    expect(v.safeParse(SignedInUserJsonSchema, body).success).toBe(false);
  });
});
