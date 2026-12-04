export type SignOutDeps = Readonly<{
  /** アカウントを消している（ADR 0037）。消している間にログアウトしてページを移ると、削除の要求が途中で止まりうる */
  isDeletingAccount: () => boolean;
  /** サーバーのセッションを消す（Better Auth の `signOut`） */
  signOut: () => Promise<unknown>;
  /** ページを移る。ログアウトしたらホーム（この端末の記録、ADR 0019） */
  navigate: (path: "/") => void;
}>;

export type SignOut = Readonly<{
  /** ログアウトしている（ホームへ移るまで）。そのあいだはアカウントの削除を始めない */
  signingOut: () => boolean;
  /** ログアウトする。ログアウトしている間と、アカウントを消している間は何もしない */
  start: () => Promise<void>;
}>;

export const createSignOut = (deps: SignOutDeps): SignOut => {
  let signingOut = false;
  return {
    signingOut: () => signingOut,
    start: async () => {
      if (signingOut || deps.isDeletingAccount()) {
        return;
      }
      signingOut = true;
      await deps.signOut();
      deps.navigate("/");
    },
  };
};
