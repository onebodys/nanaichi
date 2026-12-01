import { importPKCS8, SignJWT } from "jose";
import type { AppleSigningKey } from "./env.ts";

/** client secret の宛先（`aud`）。Apple の文書（Creating a client secret）のとおり */
export const APPLE_CLIENT_SECRET_AUDIENCE = "https://appleid.apple.com";

/**
 * 作った client secret の期限。Apple は最長 6 か月まで受けるが、Better Auth のインスタンスと一緒にリクエストごとに
 * 作り直すので（auth.ts）、そのリクエストのうちに使い切れば足りる。漏れても使える時間を短くする
 */
const LIFETIME_SECONDS = 10 * 60;

/**
 * Sign in with Apple の client secret を作る（ADR 0036）。
 *
 * Apple の client secret は、.p8 の鍵で署名した ES256 の JWT。半年で切れる値を secret に入れておくと、
 * オーナーが作り直して入れ直すことになるので、鍵からサーバーが作る。
 */
export const signAppleClientSecret = async (key: AppleSigningKey, now: Date): Promise<string> => {
  const issuedAt = Math.floor(now.getTime() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: key.keyId })
    .setIssuer(key.teamId)
    .setSubject(key.clientId)
    .setAudience(APPLE_CLIENT_SECRET_AUDIENCE)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + LIFETIME_SECONDS)
    .sign(await importPKCS8(key.privateKey.unwrap(), "ES256"));
};
