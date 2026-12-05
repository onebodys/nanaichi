import { Result } from "@praha/byethrow";
import { describe, expect, test } from "vite-plus/test";
import { TaskFlag } from "./task-flag.ts";

describe("ToDo の機能フラグ", () => {
  test("Flagship が真と答えればオン、偽と答えればオフ", () => {
    expect(TaskFlag.of(true)).toEqual({ kind: "On" });
    expect(TaskFlag.of(false)).toEqual({ kind: "Off" });
  });

  test("オンなら通し、オフなら TaskFlagOff で断る", () => {
    expect(TaskFlag.ensureOn(TaskFlag.on)).toEqual(Result.succeed());
    expect(TaskFlag.ensureOn(TaskFlag.off)).toEqual(Result.fail({ kind: "TaskFlagOff" }));
  });
});
