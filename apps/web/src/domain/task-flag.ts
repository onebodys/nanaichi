import { Result } from "@praha/byethrow";

/**
 * ToDo の機能フラグ（GLOSSARY、ADR 0038）。ToDo をその人に出すかどうかを、運営がユーザーの ID で決める。
 * オフの人には、ToDo の設定もタスクの画面も出さず、判断モデルも呼ばない。記録した設定とタスクは消さない。
 */
export type TaskFlag = Readonly<{ kind: "On" }> | Readonly<{ kind: "Off" }>;

/** ToDo の機能フラグがオフの人の、タスクの API と ToDo の設定を有効にする変更。断る */
export type TaskFlagOff = Readonly<{ kind: "TaskFlagOff" }>;

export const TaskFlag = {
  on: { kind: "On" } as const satisfies TaskFlag,
  off: { kind: "Off" } as const satisfies TaskFlag,

  /** Cloudflare Flagship の評価の結果や `GET /api/me` の `features.tasks`（真偽値）から戻す */
  of: (on: boolean): TaskFlag => (on ? TaskFlag.on : TaskFlag.off),

  /** オンでなければ `TaskFlagOff` */
  ensureOn: (flag: TaskFlag): Result.Result<void, TaskFlagOff> => {
    switch (flag.kind) {
      case "On":
        return Result.succeed();
      case "Off":
        return Result.fail({ kind: "TaskFlagOff" });
    }
  },
} as const;
