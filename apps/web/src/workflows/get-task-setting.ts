import { Result } from "@praha/byethrow";
import type { TaskFlag } from "../domain/task-flag.ts";
import { TaskSetting, type LoadTaskSetting } from "../domain/task-setting.ts";

export type GetTaskSettingDeps = Readonly<{ loadTaskSetting: LoadTaskSetting }>;

/**
 * いまの ToDo の設定を返す（`GET /api/settings/tasks`）。想定内の失敗はない。
 * ToDo の機能フラグがオフの人には、記録した設定を読まずに無効を返す（ADR 0038）。前の版のアプリにも無効と見せる
 */
export const getTaskSetting =
  (deps: GetTaskSettingDeps) =>
  (flag: TaskFlag): Result.Result<TaskSetting, never> => {
    switch (flag.kind) {
      case "On":
        return Result.succeed(deps.loadTaskSetting());
      case "Off":
        return Result.succeed(TaskSetting.default);
    }
  };
