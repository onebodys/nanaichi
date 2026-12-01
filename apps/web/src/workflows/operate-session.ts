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
 * - `session`: 操作するセッションの ID（画面が出しているセッション）。省いたら、いま開いているセッションに当てる
 *
 * `session` を省けるのは、#138 より前の版のアプリ（出す前から開いている Web のタブ、更新していない
 * iPhone・Mac のアプリ）が添えずに送ってくるから。省いた操作には、表示が古いうちに押すと次のセッションに
 * 当たる食い違い（#124）が残る
 */
const OperateSessionInputSchema = v.pipe(
  v.object({
    id: SessionEventId.schema,
    kind: SessionOperationKind.schema,
    session: v.optional(SessionId.schema),
  }),
  v.transform(({ id, kind, session }): OperateSessionInput => ({
    id,
    kind,
    target: session === undefined ? { kind: "OpenSession" } : { kind: "Named", session },
  })),
);

/**
 * 操作を当てるセッション。`Named` は添えたセッション、`OpenSession` はいま開いているセッション
 * （`session` を添えない前の版のアプリ）
 */
type OperationTarget =
  | Readonly<{ kind: "Named"; session: SessionId }>
  | Readonly<{ kind: "OpenSession" }>;

type OperateSessionInput = Readonly<{
  id: SessionEventId;
  kind: SessionOperation["kind"];
  target: OperationTarget;
}>;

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

/**
 * 操作したセッションとは別のセッションが開いていれば断る。再送の判断より先に行い、終えたセッションの様子を
 * 次のセッションの変更の番号で返さない（返すと、画面は次のセッションの代わりに終えたセッションを出す）
 */
const ensureNoOtherSession =
  (target: OperationTarget) =>
  (open: Session | undefined): Result.Result<Session | undefined, AnotherSessionInProgress> => {
    switch (target.kind) {
      case "OpenSession":
        return Result.succeed(open);
      case "Named":
        return open === undefined || open.id === target.session
          ? Result.succeed(open)
          : Result.fail({ kind: "AnotherSessionInProgress" });
    }
  };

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
 * 入力の検証 → 現在のセッションの読み込み → 操作したセッションとは別のセッションが開いていれば断る（添えていなければ確かめない）
 * → 同じ操作が記録済みなら再送として扱う（記録したセッションが違えば ID の衝突）
 * → その状態でできる操作かの判断 → 記録。時刻は呼び出し側が渡す。
 */
export const operateSession =
  (deps: OperateSessionDeps) =>
  (raw: unknown, now: Date): Result.Result<SessionSnapshot, OperateSessionError> => {
    const operate = (
      input: OperateSessionInput,
      open: Session | undefined,
    ): Result.Result<SessionSnapshot, OperateSessionError> => {
      const operation: RecordedSessionEvent<SessionOperation> = {
        kind: input.kind,
        id: input.id,
        at: now,
      };
      return Result.pipe(
        ensureSessionInProgress(open),
        Result.andThen((session) => Session.operate(session, operation)),
        Result.andThrough(record(deps, operation)),
        Result.map(({ session }) => Session.snapshot(session, now, deps.currentRevision())),
      );
    };

    const replay = (
      input: OperateSessionInput,
      recorded: Session,
      open: Session | undefined,
    ): Result.Result<SessionSnapshot, EventIdConflict | AnotherSessionInProgress> => {
      const replayed = () =>
        replayRecordedEvent(recorded, input.id, input.kind, now, deps.currentRevision());
      switch (input.target.kind) {
        // 添えていなければ、開いているセッションを添えたものとみなす。次のセッションが開いたあとに前のセッションの
        // 操作を送り直されても、前のセッションの様子を次のセッションの変更の番号で配らない。
        // 開いているセッションがなければ、終了の再送として前の答えを返す
        case "OpenSession":
          return open === undefined || open.id === recorded.id
            ? replayed()
            : Result.fail({ kind: "AnotherSessionInProgress" });
        case "Named":
          return recorded.id === input.target.session
            ? replayed()
            : Result.fail({ kind: "EventIdConflict", eventId: input.id });
      }
    };

    return Result.pipe(
      parseInput(raw),
      Result.andThen((input) =>
        Result.pipe(
          ensureNoOtherSession(input.target)(loadOpenSession(deps)(now)),
          Result.andThen((open) => {
            const recorded = deps.findSessionByEventId(input.id);
            return recorded === undefined ? operate(input, open) : replay(input, recorded, open);
          }),
        ),
      ),
    );
  };
