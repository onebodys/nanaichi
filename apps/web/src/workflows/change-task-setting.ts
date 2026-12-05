import { Result } from "@praha/byethrow";
import { schemaResult, type ValidationError } from "../domain/schema-result.ts";
import { TaskFlag, type TaskFlagOff } from "../domain/task-flag.ts";
import { TaskSetting, type LoadTaskSetting, type SaveTaskSetting } from "../domain/task-setting.ts";

export type ChangeTaskSettingError = ValidationError | TaskFlagOff;

export type ChangeTaskSettingDeps = Readonly<{
  loadTaskSetting: LoadTaskSetting;
  saveTaskSetting: SaveTaskSetting;
}>;

/**
 * 変えた結果。
 *
 * - `Changed`: 新しい設定を記録した
 * - `Unchanged`: いまと同じ設定だったので、何も記録していない
 */
export type TaskSettingChangeResult =
  | Readonly<{ kind: "Changed"; setting: TaskSetting }>
  | Readonly<{ kind: "Unchanged"; setting: TaskSetting }>;

const parseInput = schemaResult(TaskSetting.schema);

/** ToDo の機能フラグがオフの人は、ToDo の設定を有効にできない（ADR 0038） */
const ensureAllowedBy =
  (flag: TaskFlag) =>
  (setting: TaskSetting): Result.Result<void, TaskFlagOff> => {
    switch (setting.kind) {
      case "Enabled":
        return TaskFlag.ensureOn(flag);
      case "Disabled":
        return Result.succeed();
    }
  };

const change =
  (deps: ChangeTaskSettingDeps, flag: TaskFlag) =>
  (setting: TaskSetting): TaskSettingChangeResult => {
    switch (flag.kind) {
      case "On": {
        const current = deps.loadTaskSetting();
        if (TaskSetting.equals(current, setting)) {
          return { kind: "Unchanged", setting: current };
        }
        deps.saveTaskSetting(setting);
        return { kind: "Changed", setting };
      }
      case "Off":
        // 無効にする変更だけがここに来る。オフの人には無効と見せているので、記録した設定は変えない（オンにすると元のまま出す）
        return { kind: "Unchanged", setting };
    }
  };

/**
 * ToDo の設定を変える（`PUT /api/settings/tasks`）。
 * 入力の検証 → ToDo の機能フラグがオフなら有効にはできない → いまの設定の読み込み → 同じなら何もしない → 記録
 */
export const changeTaskSetting =
  (deps: ChangeTaskSettingDeps) =>
  (raw: unknown, flag: TaskFlag): Result.Result<TaskSettingChangeResult, ChangeTaskSettingError> =>
    Result.pipe(
      parseInput(raw),
      Result.andThrough(ensureAllowedBy(flag)),
      Result.map(change(deps, flag)),
    );
