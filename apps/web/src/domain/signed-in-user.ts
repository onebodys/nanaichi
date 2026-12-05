import * as v from "valibot";
import { TaskFlag } from "./task-flag.ts";

/** ログインしている人のうち、Web が読むところ。ID と、その人に出す機能（ADR 0038）を持つ */
type SignedInUser = Readonly<{
  user: Readonly<{ id: string }>;
  features: Readonly<{ tasks: TaskFlag }>;
}>;

/**
 * `GET /api/me` の応答のうち、Web が読むところ。Web は同期の接続が断られたときにログインが続いているかを
 * 確かめるのと（Issue #170）、ToDo を出すかを決めるのに使う。メールアドレス（PII）は読まない
 */
export const SignedInUserJsonSchema: v.GenericSchema<unknown, SignedInUser> = v.object({
  user: v.object({ id: v.string() }),
  // `features` を足す前のサーバーの応答には、この欄がない。そのときは ToDo を出さない
  features: v.optional(v.object({ tasks: v.pipe(v.boolean(), v.transform(TaskFlag.of)) }), {
    tasks: false,
  }),
});
