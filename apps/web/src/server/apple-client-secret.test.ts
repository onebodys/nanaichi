import { decodeProtectedHeader, exportPKCS8, generateKeyPair, jwtVerify } from "jose";
import { describe, expect, test } from "vite-plus/test";
import { Sensitive } from "../domain/sensitive.ts";
import { signAppleClientSecret } from "./apple-client-secret.ts";
import type { AppleSigningKey } from "./env.ts";

const NOW = new Date(Date.UTC(2030, 0, 1, 0, 0, 0));
const seconds = (date: Date) => date.getTime() / 1000;

const keyPair = async () => {
  const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
  const key: AppleSigningKey = {
    clientId: "app.nanaichi.web",
    teamId: "TEAM123456",
    keyId: "KEY1234567",
    privateKey: Sensitive.of(await exportPKCS8(privateKey)),
  };
  return { key, publicKey };
};

describe("Sign in with Apple の client secret", () => {
  test("Apple の文書のとおり、チーム ID を iss、Services ID を sub、Apple を aud にして、鍵で ES256 の署名を付ける", async () => {
    const { key, publicKey } = await keyPair();

    const secret = await signAppleClientSecret(key, NOW);

    const { payload } = await jwtVerify(secret, publicKey, {
      algorithms: ["ES256"],
      currentDate: NOW,
    });
    expect(payload).toMatchObject({
      iss: "TEAM123456",
      sub: "app.nanaichi.web",
      aud: "https://appleid.apple.com",
    });
  });

  test("ヘッダの kid は、鍵の Key ID", async () => {
    const { key } = await keyPair();

    const secret = await signAppleClientSecret(key, NOW);

    expect(decodeProtectedHeader(secret)).toEqual({ alg: "ES256", kid: "KEY1234567" });
  });

  test("期限は作ってから 10 分。リクエストごとに作り直すので、長く持たせない", async () => {
    const { key, publicKey } = await keyPair();

    const secret = await signAppleClientSecret(key, NOW);

    const { payload } = await jwtVerify(secret, publicKey, { currentDate: NOW });
    expect(payload.iat).toBe(seconds(NOW));
    expect(payload.exp).toBe(seconds(NOW) + 10 * 60);
  });

  test("別の鍵では署名を確かめられない", async () => {
    const { key } = await keyPair();
    const other = await keyPair();

    const secret = await signAppleClientSecret(key, NOW);

    await expect(jwtVerify(secret, other.publicKey, { currentDate: NOW })).rejects.toThrow();
  });
});
