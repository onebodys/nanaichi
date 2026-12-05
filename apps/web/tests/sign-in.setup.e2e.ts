import { test } from "@e2e-dev/web";
import { expect } from "e2e";

/**
 * ログイン済みの状態を `signedIn` という名前で保存する。ログインが要る画面のテストは
 * `{ session: "signedIn" }` を付ければ、ログイン済みの状態から始まる（docs/E2E.md）。
 *
 * Google は通さず、テスト用のログイン（/api/test/sign-in、ADR 0008）を開く。
 * メールアドレスは e2e.config.ts の `ALLOWED_EMAILS` に載せたもの。
 */
test.setup(
  "ログイン済みの状態を用意する",
  { sessions: ["signedIn"] },
  async ({ app, browser, session }) => {
    await app.open("/api/test/sign-in?email=e2e%40example.com");
    // ホームへ戻されればログインできている
    await expect(browser).toHaveURL("/");
    await session.save("signedIn");
  },
);

/**
 * ログアウトを確かめるテスト専用のログイン済みの状態。ログアウトするとサーバー側のセッションが消えるので、
 * `signedIn` を使い回すと、後に走るテストがログイン画面に飛ばされてしまう。
 */
test.setup(
  "ログアウトするテスト用のログイン済みの状態を用意する",
  { sessions: ["signedInToSignOut"] },
  async ({ app, browser, session }) => {
    await app.open("/api/test/sign-in?email=e2e%40example.com");
    await expect(browser).toHaveURL("/");
    await session.save("signedInToSignOut");
  },
);

/**
 * ジャーナル記入のテスト（tests/journal.e2e.ts）用のログイン済みの状態。タイマーのテストと並べて走っても
 * セッションが混ざらないよう、別のユーザーにする（UserDO はユーザーごと、ADR 0002）。
 */
test.setup(
  "ジャーナル記入のテスト用のログイン済みの状態を用意する",
  { sessions: ["journalWriter"] },
  async ({ app, browser, session }) => {
    await app.open("/api/test/sign-in?email=e2e-journal%40example.com");
    await expect(browser).toHaveURL("/");
    await session.save("journalWriter");
  },
);

/**
 * 同期のテスト（tests/sync.e2e.ts）用のログイン済みの状態。他のテストのセッションの操作が
 * 同期メッセージとして届かないよう、別のユーザーにする。
 */
test.setup(
  "同期のテスト用のログイン済みの状態を用意する",
  { sessions: ["syncWatcher"] },
  async ({ app, browser, session }) => {
    await app.open("/api/test/sign-in?email=e2e-sync%40example.com");
    await expect(browser).toHaveURL("/");
    await session.save("syncWatcher");
  },
);

/**
 * スクリーンショットのテスト（tests/screenshots.e2e.ts）用のログイン済みの状態。タイマーのテストと並べて走っても
 * セッションが混ざらないよう、別のユーザーにする。
 */
test.setup(
  "スクリーンショットのテスト用のログイン済みの状態を用意する",
  { sessions: ["screenshotTaker"] },
  async ({ app, browser, session }) => {
    await app.open("/api/test/sign-in?email=e2e-screenshot%40example.com");
    await expect(browser).toHaveURL("/");
    await session.save("screenshotTaker");
  },
);

/**
 * ToDo の機能フラグのテスト（tests/task-flag.e2e.ts）用のログイン済みの状態。フラグと ToDo の設定を変えるので、
 * ほかのテストと混ざらないよう別のユーザーにする
 */
test.setup(
  "ToDo の機能フラグのテスト用のログイン済みの状態を用意する",
  { sessions: ["taskFlagWatcher"] },
  async ({ app, browser, session }) => {
    await app.open("/api/test/sign-in?email=e2e-task-flag%40example.com");
    await expect(browser).toHaveURL("/");
    await session.save("taskFlagWatcher");
  },
);
