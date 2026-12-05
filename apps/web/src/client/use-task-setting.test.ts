import { describe, expect, test } from "vite-plus/test";
import { createTaskApi } from "./task-api.ts";
import { taskSettingViewOf } from "./use-task-setting.ts";

const api = createTaskApi({ onSignedOut: () => undefined });
const enabled = { kind: "Loaded", setting: { kind: "Enabled" } } as const;

describe("ToDo の設定の読み込みの様子", () => {
  test("タスクの API があれば、読み込んだ設定をそのまま出す", () => {
    expect(taskSettingViewOf(api, enabled)).toEqual(enabled);
    expect(taskSettingViewOf(api, { kind: "LoadFailed" })).toEqual({ kind: "LoadFailed" });
  });

  test("タスクの API がない（ToDo の機能フラグがオフなど）なら、ほかのタブで有効にした設定が届いても ToDo を使えない", () => {
    expect(taskSettingViewOf(undefined, enabled)).toEqual({ kind: "Unavailable" });
  });
});
