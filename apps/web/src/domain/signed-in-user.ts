import * as v from "valibot";

/**
 * `GET /api/me` の応答のうち、Web が読むところ。Web は同期の接続が断られたときにログインが続いているかを
 * 確かめるのに使い（Issue #170）、中身は使わない。メールアドレス（PII）は読まない
 */
export const SignedInUserJsonSchema = v.object({ user: v.object({ id: v.string() }) });
