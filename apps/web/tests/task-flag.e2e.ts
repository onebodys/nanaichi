/// <reference lib="dom" />
// ページの中で fetch を呼ぶので、ブラウザの型（DOM）を使う
import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";
import { setTaskFlag } from "./task-flag.ts";

const START_BUTTON = /^(次のセッションを)?開始$/;
const ME = /\/api\/me$/;

describe("ToDo の機能フラグ（ADR 0038）", { session: "taskFlagWatcher" }, () => {
  test("ホームは ToDo の機能フラグを読み終えるのを待たずに出て、オンの人には読み終えたあとに ToDo が出る", async ({
    app,
    browser,
    screen,
  }) => {
    await app.open("/");
    await setTaskFlag(browser, true);
    await browser.evaluate(async () => {
      await fetch("/api/settings/tasks", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "Enabled" }),
      });
      return null;
    });
    // フラグを読む `/api/me` の応答を、確かめ終えるまで止めておく
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await browser.route(ME, async (route) => {
      await gate;
      await route.fallback();
    });

    await app.open("/");

    await expect(screen.getByRole("button", { name: START_BUTTON })).toBeVisible();
    await expect(screen.getByRole("region", { name: "ToDo" })).toBeHidden();
    release();
    await expect(screen.getByRole("region", { name: "ToDo" })).toBeVisible();
    await browser.unroute(ME);
    await setTaskFlag(browser, false);
  });
});
