import { describe, expect, test } from "vite-plus/test";
import { createSignOut } from "./sign-out.ts";

const signOutWith = (deletingAccount: boolean) => {
  const sent: Array<() => void> = [];
  const navigated: Array<string> = [];
  const signOut = createSignOut({
    isDeletingAccount: () => deletingAccount,
    signOut: () => new Promise<void>((resolve) => sent.push(resolve)),
    navigate: (path) => navigated.push(path),
  });
  const respond = () => {
    for (const resolve of sent) {
      resolve();
    }
  };
  return { signOut, sent, navigated, respond };
};

describe("ログアウト", () => {
  test("ログアウトすると、サーバーのセッションを消してからホームへ移る", async () => {
    const { signOut, sent, navigated, respond } = signOutWith(false);

    const started = signOut.start();
    expect(signOut.signingOut()).toBe(true);
    expect(navigated).toEqual([]);
    respond();
    await started;

    expect(sent).toHaveLength(1);
    expect(navigated).toEqual(["/"]);
  });

  test("ログアウトしている間にもう一度押しても、二重に送らない", async () => {
    const { signOut, sent, respond } = signOutWith(false);

    const first = signOut.start();
    const second = signOut.start();
    respond();
    await Promise.all([first, second]);

    expect(sent).toHaveLength(1);
  });

  test("アカウントを消している間は、ログアウトしない（削除の要求を途中で止めない）", async () => {
    const { signOut, sent, navigated } = signOutWith(true);

    await signOut.start();

    expect(sent).toEqual([]);
    expect(navigated).toEqual([]);
    expect(signOut.signingOut()).toBe(false);
  });
});
