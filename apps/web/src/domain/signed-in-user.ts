import * as v from "valibot";

/** ログインしている人のうち、Web が読むところ。ID だけを持つ */
type SignedInUser = Readonly<{ user: Readonly<{ id: string }> }>;

/**
 * `GET /api/me` の応答のうち、Web が読むところ。Web は同期の接続が断られたときにログインが続いているかを
 * 確かめるのに使い（Issue #170）、中身は使わない。メールアドレス（PII）は読まない
 */
export const SignedInUserJsonSchema: v.GenericSchema<unknown, SignedInUser> = v.object({
  user: v.object({ id: v.string() }),
});
