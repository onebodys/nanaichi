import { useCallback, useEffect, useState } from "react";
import { Result } from "@praha/byethrow";
import type { TaskSetting } from "../domain/task-setting.ts";
import type { TaskApi } from "./task-api.ts";
import { storageFailedMessageOf } from "./storage-failed-text.ts";

/** タスクの API があるときの、ToDo の設定の読み込みの様子 */
type TaskSettingLoad =
  | Readonly<{ kind: "Loading" }>
  | Readonly<{ kind: "LoadFailed" }>
  | Readonly<{ kind: "Loaded"; setting: TaskSetting }>;

/**
 * ToDo の設定の読み込みの様子。
 * `Unavailable` は ToDo を使えない。この端末の記録先（アカウントでだけ使える、ADR 0026）か、ToDo の機能フラグがオフか、
 * まだフラグを読み終えていない（ADR 0038）
 */
export type TaskSettingView = Readonly<{ kind: "Unavailable" }> | TaskSettingLoad;

/**
 * タスクの API がなければ、読み込んだものや同期メッセージで届いたものがあっても `Unavailable`。
 * ToDo を使えないページに、ほかのタブで変えた設定を出さない
 */
export const taskSettingViewOf = (
  api: TaskApi | undefined,
  load: TaskSettingLoad,
): TaskSettingView => (api === undefined ? { kind: "Unavailable" } : load);

/**
 * ToDo の設定（GLOSSARY、ADR 0027）。アカウントの設定なので、サーバーに置いて読み書きする。
 *
 * - 変えたら、押した見た目がすぐ変わるよう先に手元を替え、送れなければ元に戻す
 * - 他のタブ・端末で変えたものは、同期メッセージで `receive` に届く
 * - タスクの API は、ToDo の機能フラグを読み終えてから渡る。渡ったら読み込む
 */
export const useTaskSetting = (api: TaskApi | undefined) => {
  const [load, setLoad] = useState<TaskSettingLoad>({ kind: "Loading" });
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);

  const refresh = useCallback(() => {
    if (api === undefined) {
      return;
    }
    void api.getTaskSetting().then((result) => {
      setLoad((current) =>
        Result.isSuccess(result)
          ? { kind: "Loaded", setting: result.value }
          : current.kind === "Loaded"
            ? current
            : { kind: "LoadFailed" },
      );
    });
  }, [api]);

  useEffect(refresh, [refresh]);

  const change = (setting: TaskSetting) => {
    if (api === undefined) {
      return;
    }
    const before = load;
    setLoad({ kind: "Loaded", setting });
    setErrorMessage(undefined);
    void api.changeTaskSetting(setting).then((result) => {
      if (Result.isSuccess(result)) {
        setLoad({ kind: "Loaded", setting: result.value });
        return;
      }
      setLoad(before);
      setErrorMessage(
        result.error.kind === "StorageFailed"
          ? storageFailedMessageOf(result.error)
          : "変更できませんでした。もう一度お試しください。",
      );
    });
  };

  return {
    view: taskSettingViewOf(api, load),
    errorMessage,
    change,
    refresh,
    receive: (setting: TaskSetting) => setLoad({ kind: "Loaded", setting }),
  };
};

export type TaskSettingState = ReturnType<typeof useTaskSetting>;
