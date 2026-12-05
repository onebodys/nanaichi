import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { TaskFlag } from "../domain/task-flag.ts";
import { TASK_FLAG_KEY, TASK_FLAG_TIMEOUT_MS, evaluateTaskFlag } from "./task-flag.ts";

/** Flagship の binding の偽物。`answer` の答えを返し、呼ばれた引数を記録する */
const flagsAnswering = (answer: () => Promise<boolean>) => ({
  getBooleanValue: vi.fn(
    (_flagKey: string, _defaultValue: boolean, _context?: FlagshipEvaluationContext) => answer(),
  ),
});

beforeEach(() => {
  // オフにした理由のログ。ここでは中身を確かめない
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ToDo の機能フラグの評価", () => {
  test("Flagship が真と答えた人はオン", async () => {
    expect(
      await evaluateTaskFlag(
        flagsAnswering(async () => true),
        "user-1",
      ),
    ).toEqual(TaskFlag.on);
  });

  test("Flagship が偽と答えた人はオフ", async () => {
    expect(
      await evaluateTaskFlag(
        flagsAnswering(async () => false),
        "user-1",
      ),
    ).toEqual(TaskFlag.off);
  });

  test("tasks のフラグを、既定値をオフにして、context にユーザーの ID だけを渡して評価する", async () => {
    const flags = flagsAnswering(async () => true);

    await evaluateTaskFlag(flags, "user-1");

    expect(flags.getBooleanValue).toHaveBeenCalledExactlyOnceWith(TASK_FLAG_KEY, false, {
      userId: "user-1",
    });
    expect(TASK_FLAG_KEY).toBe("tasks");
  });

  test("評価が例外を投げたらオフ", async () => {
    const flags = flagsAnswering(async () => {
      throw new Error("Flagship に届かない");
    });

    expect(await evaluateTaskFlag(flags, "user-1")).toEqual(TaskFlag.off);
  });

  test("評価が上限の時間までに終わらなければオフ", async () => {
    vi.useFakeTimers();
    const flags = flagsAnswering(() => new Promise<boolean>(() => undefined));

    const evaluated = evaluateTaskFlag(flags, "user-1");
    await vi.advanceTimersByTimeAsync(TASK_FLAG_TIMEOUT_MS);

    expect(await evaluated).toEqual(TaskFlag.off);
  });

  test("上限の時間の直前に答えれば、その答えを使う", async () => {
    vi.useFakeTimers();
    let answer: (on: boolean) => void = () => undefined;
    const flags = flagsAnswering(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    );

    const evaluated = evaluateTaskFlag(flags, "user-1");
    await vi.advanceTimersByTimeAsync(TASK_FLAG_TIMEOUT_MS - 1);
    answer(true);

    expect(await evaluated).toEqual(TaskFlag.on);
  });
});
