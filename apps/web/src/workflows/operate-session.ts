import { Result } from "@praha/byethrow";
import * as v from "valibot";
import { schemaResult, type ValidationError } from "../domain/schema-result.ts";
import {
  SessionEventId,
  SessionOperationKind,
  type RecordedSessionEvent,
  type SessionOperation,
} from "../domain/session-event.ts";
import {
  Session,
  SessionId,
  type AppendSessionOperation,
  type FindSessionByEventId,
  type SessionSnapshot,
} from "../domain/session.ts";
import type { OperationRejected, TimerState } from "../domain/timer-state.ts";
import { loadOpenSession } from "./auto-end-session.ts";
import type { SnapshotDeps } from "./get-current-session.ts";
import { replayRecordedEvent, type EventIdConflict } from "./replay-recorded-event.ts";

/**
 * `POST /api/session/commands` の本文。開始の後にセッションへ行える操作を1つ送る。
 *
 * - `id`: 操作イベントの ID（クライアントが発行する）
 * - `kind`: 一時停止・再開・中断・集中の再開始・休憩スキップ・終了のどれか
 * - `session`: 操作するセッションの ID（画面が出しているセッション）
 */
const OperateSessionInputSchema = v.object({
  id: SessionEventId.schema,
  kind: SessionOperationKind.schema,
  session: SessionId.schema,
});
type OperateSessionInput = v.InferOutput<typeof OperateSessionInputSchema>;

/** セッションの外では操作できない */
type NoSessionInProgress = Readonly<{ kind: "NoSessionInProgress" }>;

/**
 * 操作したセッションとは別のセッションが開いている。画面の表示が古いうちに押された
 * （ほかの端末で終了して次のセッションを始めたなど）操作を、次のセッションに当てない
 */
type AnotherSessionInProgress = Readonly<{ kind: "AnotherSessionInProgress" }>;

export type OperateSessionError =
  | ValidationError
  | NoSessionInProgress
  | AnotherSessionInProgress
  | OperationRejected
  | EventIdConflict;

export type OperateSessionDeps = SnapshotDeps &
  Readonly<{
    findSessionByEventId: FindSessionByEventId;
    appendSessionOperation: AppendSessionOperation;
  }>;

const parseInput = schemaResult(OperateSessionInputSchema);

const ensureSessionInProgress = (
  open: Session | undefined,
): Result.Result<Session, NoSessionInProgress> =>
  open === undefined ? Result.fail({ kind: "NoSessionInProgress" }) : Result.succeed(open);

const ensureOperatedSession =
  (operated: SessionId) =>
  (open: Session): Result.Result<Session, AnotherSessionInProgress> =>
    open.id === operated ? Result.succeed(open) : Result.fail({ kind: "AnotherSessionInProgress" });

/** 受け付けた操作を記録する。終了したなら、セッションを閉じて現在のセッションでなくする */
const record =
  (deps: OperateSessionDeps, operation: RecordedSessionEvent<SessionOperation>) =>
  (operated: Readonly<{ session: Session; state: TimerState }>): Result.Result<void, never> => {
    deps.appendSessionOperation(operated.session.id, operation);
    if (operated.state.kind === "Ended") {
      deps.closeSession(operated.session.id, operated.state);
    }
    return Result.succeed();
  };

/**
 * セッションに操作を加える（一時停止・再開・中断・集中の再開始・休憩スキップ・終了）。
 *
 * 入力の検証 → 同じ操作が記録済みなら再送として扱う → 現在のセッションの読み込み
 * → 操作したセッションかの判断 → その状態でできる操作かの判断 → 記録。時刻は呼び出し側が渡す。
 */
export const operateSession =
  (deps: OperateSessionDeps) =>
  (raw: unknown, now: Date): Result.Result<SessionSnapshot, OperateSessionError> => {
    const operate = (
      input: OperateSessionInput,
    ): Result.Result<SessionSnapshot, OperateSessionError> => {
      const operation: RecordedSessionEvent<SessionOperation> = {
        kind: input.kind,
        id: input.id,
        at: now,
      };
      return Result.pipe(
        ensureSessionInProgress(loadOpenSession(deps)(now)),
        Result.andThen(ensureOperatedSession(input.session)),
        Result.andThen((session) => Session.operate(session, operation)),
        Result.andThrough(record(deps, operation)),
        Result.map(({ session }) => Session.snapshot(session, now, deps.currentRevision())),
      );
    };

    return Result.pipe(
      parseInput(raw),
      Result.andThen((input) => {
        const recorded = deps.findSessionByEventId(input.id);
        return recorded === undefined
          ? operate(input)
          : replayRecordedEvent(recorded, input.id, input.kind, now, deps.currentRevision());
      }),
    );
  };
