import { describe, expect, test } from "vite-plus/test";
import { Result } from "@praha/byethrow";
import type { BackendError } from "../domain/backend.ts";
import type { DeletedAccount } from "../domain/deleted-account.ts";
import { createAccountDeletion } from "./account-deletion.ts";

/** 応答を `respond` で決める削除。送った回数と、移ったページを記録する */
const deletionWith = (signingOut = false) => {
  const sent: Array<(result: Result.Result<DeletedAccount, BackendError>) => void> = [];
  const navigated: Array<string> = [];
  const store = createAccountDeletion({
    request: () => new Promise((resolve) => sent.push(resolve)),
    navigate: (path) => navigated.push(path),
    isSigningOut: () => signingOut,
  });
  const respond = (result: Result.Result<DeletedAccount, BackendError>) => {
    for (const resolve of sent) {
      resolve(result);
    }
  };
  return { store, sent, navigated, respond };
};

describe("アカウントの削除の様子", () => {
  test("消している間に「削除する」をもう一度押しても、二重に送らない", async () => {
    const { store, sent, respond } = deletionWith();

    const first = store.start();
    const second = store.start();
    respond(Result.succeed({ deleted: true }));
    await Promise.all([first, second]);

    expect(sent).toHaveLength(1);
  });

  test("消せたらホームへ移り、移るまで消している様子のまま（ほかの通信の 401 でログイン画面へ送らない）", async () => {
    const { store, navigated, respond } = deletionWith();

    const started = store.start();
    expect(store.current()).toEqual({ kind: "Deleting" });
    respond(Result.succeed({ deleted: true }));
    await started;

    expect(navigated).toEqual(["/"]);
    expect(store.current()).toEqual({ kind: "Deleting" });
  });

  test("消せなければ失敗を持ち、もう一度消せる", async () => {
    const { store, sent, navigated, respond } = deletionWith();

    const started = store.start();
    respond(Result.fail({ kind: "Unreachable" }));
    await started;

    expect(store.current()).toEqual({ kind: "Failed", error: { kind: "Unreachable" } });
    expect(navigated).toEqual([]);
    void store.start();
    expect(sent).toHaveLength(2);
    expect(store.current()).toEqual({ kind: "Deleting" });
  });

  test("ログインが切れていたら、ログイン画面へ移る", async () => {
    const { store, navigated, respond } = deletionWith();

    const started = store.start();
    respond(Result.fail({ kind: "Rejected", code: "UNAUTHENTICATED" }));
    await started;

    expect(navigated).toEqual(["/login"]);
  });

  test("ログアウトしている間は、消し始めない", async () => {
    const { store, sent } = deletionWith(true);

    await store.start();

    expect(sent).toEqual([]);
    expect(store.current()).toEqual({ kind: "Idle" });
  });

  test("様子が変わるたびに知らせ、やめたら知らせない", async () => {
    const { store, respond } = deletionWith();
    const seen: Array<string> = [];
    const stop = store.subscribe(() => seen.push(store.current().kind));

    const started = store.start();
    respond(Result.fail({ kind: "Broken" }));
    await started;
    stop();
    void store.start();

    expect(seen).toEqual(["Deleting", "Failed"]);
  });
});
