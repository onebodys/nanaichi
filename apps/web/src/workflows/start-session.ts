import { Result } from "@praha/byethrow";
import * as v from "valibot";
import type { LoadAdvanceModeChanges } from "../domain/advance-mode.ts";
import { schemaResult, type ValidationError } from "../domain/schema-result.ts";
import { SessionEventId } from "../domain/session-event.ts";
import {
  Session,
  type FindSessionByEventId,
  type SaveStartedSession,
  type SessionId,
  type SessionSnapshot,
} from "../domain/session.ts";
import { loadOpenSession } from "./auto-end-session.ts";
import type { SnapshotDeps } from "./get-current-session.ts";
import { replayRecordedEvent, type EventIdConflict } from "./replay-recorded-event.ts";

/** `POST /api/session` の本文。`id` は開始の操作イベントの ID（クライアントが発行する） */
const StartSessionInputSchema = v.object({ id: SessionEventId.schema });
type StartSessionInput = v.InferOutput<typeof StartSessionInputSchema>;

/** 同時に持てるセッションは1つまで */
type SessionAlreadyInProgress = Readonly<{
  kind: "SessionAlreadyInProgress";
  sessionId: SessionId;
}>;

export type StartSessionError = ValidationError | SessionAlreadyInProgress | EventIdConflict;

export type StartSessionDeps = SnapshotDeps &
  Readonly<{
    findSessionByEventId: FindSessionByEventId;
    saveStartedSession: SaveStartedSession;
    loadAdvanceModeChanges: LoadAdvanceModeChanges;
  }>;

const parseInput = schemaResult(StartSessionInputSchema);

const ensureNoSessionInProgress = (
  open: Session | undefined,
): Result.Result<void, SessionAlreadyInProgress> =>
  open === undefined
    ? Result.succeed()
    : Result.fail({ kind: "SessionAlreadyInProgress", sessionId: open.id });

/**
 * 同じ開始の再送で、開始したセッションとは別のセッションが開いていれば断る。再送の判断より先に行い、
 * 終えたセッションの様子を次のセッションの変更の番号で返さない（返すと、画面は次のセッションの代わりに
 * 終えたセッションを出す。ADR 0034）
 */
const ensureNoOtherSession =
  (recorded: Session) =>
  (open: Session | undefined): Result.Result<void, SessionAlreadyInProgress> =>
    open === undefined || open.id === recorded.id
      ? Result.succeed()
      : Result.fail({ kind: "SessionAlreadyInProgress", sessionId: open.id });

/**
 * セッションを開始する（GLOSSARY の「開始」）。
 *
 * 入力の検証 → 同じ開始が記録済みなら再送として扱う（開始したセッションとは別のセッションが開いていれば断る）
 * → 現在のセッションがないことの確認 → 開始（そのときのフェーズの進め方で計算する） → 記録。
 * 自動終了の時刻を過ぎたセッションは、確認の前に閉じる（`loadOpenSession`）。
 *
 * 時刻と新しいセッションの ID は呼び出し側が渡す（ドメインとワークフローは時計と乱数を読まない）。
 */
export const startSession =
  (deps: StartSessionDeps) =>
  (
    raw: unknown,
    now: Date,
    newSessionId: SessionId,
  ): Result.Result<SessionSnapshot, StartSessionError> => {
    const start = (input: StartSessionInput): Result.Result<SessionSnapshot, StartSessionError> =>
      Result.pipe(
        ensureNoSessionInProgress(loadOpenSession(deps)(now)),
        Result.map(() => Session.start(newSessionId, input.id, now, deps.loadAdvanceModeChanges())),
        Result.andThrough((session) => Result.succeed(deps.saveStartedSession(session))),
        Result.map((session) => Session.snapshot(session, now, deps.currentRevision())),
      );

    const replay = (
      input: StartSessionInput,
      recorded: Session,
    ): Result.Result<SessionSnapshot, StartSessionError> =>
      Result.pipe(
        ensureNoOtherSession(recorded)(loadOpenSession(deps)(now)),
        Result.andThen(() =>
          replayRecordedEvent(recorded, input.id, "Start", now, deps.currentRevision()),
        ),
      );

    return Result.pipe(
      parseInput(raw),
      Result.andThen((input) => {
        const recorded = deps.findSessionByEventId(input.id);
        return recorded === undefined ? start(input) : replay(input, recorded);
      }),
    );
  };
