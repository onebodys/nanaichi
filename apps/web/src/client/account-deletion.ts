import { Result } from "@praha/byethrow";
import type { BackendError } from "../domain/backend.ts";
import type { DeletedAccount } from "../domain/deleted-account.ts";

/**
 * アカウントの削除（GLOSSARY「アカウントの削除」、ADR 0037）の様子。消せたらページごとホームへ移るので、
 * 消し終えた様子はない（移るまで `Deleting` のまま）
 */
export type AccountDeletion =
  | Readonly<{ kind: "Idle" }>
  | Readonly<{ kind: "Deleting" }>
  | Readonly<{ kind: "Failed"; error: BackendError }>;

export type AccountDeletionDeps = Readonly<{
  /** `DELETE /api/account` を送る */
  request: () => Result.ResultAsync<DeletedAccount, BackendError>;
  /** ページを移る。消せたらホーム（この端末の記録）、ログインが切れていたらログイン画面 */
  navigate: (path: "/" | "/login") => void;
  /** ログアウトしている（ホームへ移るまで）。そのあいだは消し始めない */
  isSigningOut: () => boolean;
}>;

export type AccountDeletionStore = Readonly<{
  current: () => AccountDeletion;
  /** 様子が変わったら `listener` を呼ぶ。やめる関数を返す（React の `useSyncExternalStore` の形） */
  subscribe: (listener: () => void) => () => void;
  /** 消す。消している間とログアウトしている間は何もしない（二重に送らない） */
  start: () => Promise<void>;
}>;

/**
 * 設定画面を閉じても、開き直しても、消している様子と失敗を持ち続ける。消している間は、取り込みとログアウトを
 * させない（画面が `current` を見る）。消し終えたあと、飛んでいたほかの通信の 401 でログイン画面へ送らない
 */
export const createAccountDeletion = (deps: AccountDeletionDeps): AccountDeletionStore => {
  let state: AccountDeletion = { kind: "Idle" };
  const listeners = new Set<() => void>();
  const set = (next: AccountDeletion) => {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    current: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start: async () => {
      if (state.kind === "Deleting" || deps.isSigningOut()) {
        return;
      }
      set({ kind: "Deleting" });
      const result = await deps.request();
      if (Result.isSuccess(result)) {
        deps.navigate("/");
        return;
      }
      if (result.error.kind === "Rejected" && result.error.code === "UNAUTHENTICATED") {
        deps.navigate("/login");
        return;
      }
      set({ kind: "Failed", error: result.error });
    },
  };
};
