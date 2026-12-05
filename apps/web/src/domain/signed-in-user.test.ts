import { describe, expect, test } from "vite-plus/test";
import * as v from "valibot";
import { SignedInUserJsonSchema } from "./signed-in-user.ts";

describe("ログインしている人（GET /api/me の応答）", () => {
  test("ユーザーの ID と ToDo の機能フラグを読み、メールアドレスは読まない", () => {
    const parsed = v.safeParse(SignedInUserJsonSchema, {
      user: { id: "u1", name: "テスト", email: "someone@example.com", image: null },
      features: { tasks: true },
    });

    expect(parsed.success && parsed.output).toEqual({
      user: { id: "u1" },
      features: { tasks: { kind: "On" } },
    });
  });

  test("features.tasks が偽なら、ToDo の機能フラグはオフ", () => {
    const parsed = v.safeParse(SignedInUserJsonSchema, {
      user: { id: "u1" },
      features: { tasks: false },
    });

    expect(parsed.success && parsed.output.features).toEqual({ tasks: { kind: "Off" } });
  });

  test("features のない応答（欄を足す前のサーバー）では、ToDo の機能フラグはオフ", () => {
    const parsed = v.safeParse(SignedInUserJsonSchema, { user: { id: "u1" } });

    expect(parsed.success && parsed.output.features).toEqual({ tasks: { kind: "Off" } });
  });

  test.each([
    ["ユーザーがない", {}],
    ["ユーザーの ID がない", { user: { name: "テスト" } }],
    ["features.tasks が真偽値でない", { user: { id: "u1" }, features: { tasks: "On" } }],
  ])("%s応答は、形が違うとして通さない", (_, body) => {
    expect(v.safeParse(SignedInUserJsonSchema, body).success).toBe(false);
  });
});
