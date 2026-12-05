import { Result } from "@praha/byethrow";
import * as v from "valibot";
import type { LoadAdvanceModeChanges } from "../domain/advance-mode.ts";
import { schemaResult, type ValidationError } from "../domain/schema-result.ts";
import { SessionEventId } from "../domain/session-event.ts";
import {
  Session,
  type FindLatestSessionId,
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

/**
 * 同じ開始の再送で、開始したセッションのあとに別のセッションが始まっている（開いていても閉じていても）。
 * 画面の表示が古いうちに送り直された開始に、終えたセッションの様子を返さない
 */
type LaterSessionStarted = Readonly<{ kind: "LaterSessionStarted" }>;

export type StartSessionError =
  | ValidationError
  | SessionAlreadyInProgress
  | LaterSessionStarted
  | EventIdConflict;

export type StartSessionDeps = SnapshotDeps &
  Readonly<{
    findSessionByEventId: FindSessionByEventId;
    findLatestSessionId: FindLatestSessionId;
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
 * 同じ開始の再送で、開始したセッションが最新のセッションでなければ断る。再送の判断より先に行う。
 * 再送は記録したセッションの様子をいまの変更の番号で返すので、あとに始まったセッションがあると、終えたセッションの様子を
 * 次のセッションの変更の番号で返してしまう（画面は次のセッションの代わりに終えたセッションを出す。ADR 0034）
 */
const ensureLatestSession =
  (deps: StartSessionDeps) =>
  (recorded: Session): Result.Result<Session, LaterSessionStarted> =>
    deps.findLatestSessionId() === recorded.id
      ? Result.succeed(recorded)
      : Result.fail({ kind: "LaterSessionStarted" });

/**
 * セッションを開始する（GLOSSARY の「開始」）。
 *
 * 入力の検証 → 現在のセッションの読み込み（自動終了の時刻を過ぎたセッションは閉じる、`loadOpenSession`）
 * → 同じ開始が記録済みなら再送として扱う（開始したセッションのあとに別のセッションが始まっていれば断る）
 * → 現在のセッションがないことの確認 → 開始（そのときのフェーズの進め方で計算する） → 記録。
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
    const start = (
      input: StartSessionInput,
      open: Session | undefined,
    ): Result.Result<SessionSnapshot, StartSessionError> =>
      Result.pipe(
        ensureNoSessionInProgress(open),
        Result.map(() => Session.start(newSessionId, input.id, now, deps.loadAdvanceModeChanges())),
        Result.andThrough((session) => Result.succeed(deps.saveStartedSession(session))),
        Result.map((session) => Session.snapshot(session, now, deps.currentRevision())),
      );

    const replay = (
      input: StartSessionInput,
      recorded: Session,
    ): Result.Result<SessionSnapshot, StartSessionError> =>
      Result.pipe(
        ensureLatestSession(deps)(recorded),
        Result.andThen((session) =>
          replayRecordedEvent(session, input.id, "Start", now, deps.currentRevision()),
        ),
      );

    return Result.pipe(
      parseInput(raw),
      Result.andThen((input) => {
        const open = loadOpenSession(deps)(now);
        const recorded = deps.findSessionByEventId(input.id);
        return recorded === undefined ? start(input, open) : replay(input, recorded);
      }),
    );
  };
