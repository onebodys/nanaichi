import { Result } from "@praha/byethrow";
import * as v from "valibot";
import { AdvanceModeChange, AdvanceModeChangeJsonSchema } from "./advance-mode.ts";
import { JsonDateSchema } from "./json-date.ts";
import {
  RecordedSessionEventsJsonSchema,
  SessionOperationKind,
  type RecordedSessionEvent,
  type RecordedSessionEvents,
  type SessionEventId,
  type SessionOperation,
} from "./session-event.ts";
import {
  autoEndDueAt,
  deriveSetOutcomes,
  deriveTimerState,
  TimerStateJsonSchema,
  type Ended,
  type OperationRejected,
  type SetOutcome,
  type TimerState,
} from "./timer-state.ts";

const SessionIdSchema = v.pipe(v.string(), v.uuid(), v.brand("SessionId"));
export type SessionId = v.InferOutput<typeof SessionIdSchema>;

export const SessionId = {
  schema: SessionIdSchema,
} as const;

/**
 * 記録されているセッション（GLOSSARY の「セッション」）。
 *
 * 終了したかどうかは持たない。自動終了は時刻から計算するので、記録の上でまだ閉じていなくても
 * 状態は終了でありうる。状態はいつも `Session.stateAt` で操作イベントと時刻から計算する（ADR 0003）。
 *
 * - `journalEntryTimes`: このセッションのジャーナル記入の時刻。自動終了の判断にだけ使う
 * - `advanceModeChanges`: このセッションの計算に要るフェーズの進め方の変更（時刻の順）。
 *   始めた時刻に効いていた変更と、セッションの間の変更（ADR 0016）
 */
export type Session = Readonly<{
  id: SessionId;
  events: RecordedSessionEvents;
  journalEntryTimes: ReadonlyArray<Date>;
  advanceModeChanges: ReadonlyArray<AdvanceModeChange>;
}>;

const RevisionSchema = v.pipe(v.number(), v.integer(), v.minValue(0), v.brand("Revision"));

/**
 * 変更の番号（GLOSSARY）。記録先がセッションの記録を変えるたびに進み、減らない（ADR 0030）。
 * 記録先の外では作らない（スナップショットの新旧を比べるのに使うだけ）
 */
export type Revision = v.InferOutput<typeof RevisionSchema>;

export const Revision = {
  schema: RevisionSchema,
} as const;

/**
 * ある時刻のセッションの様子。API の応答にそのまま使う。
 *
 * クライアントは `events` と `journalEntryTimes` と `advanceModeChanges` から自分で状態を計算し直し、
 * `serverTime` との差で端末の時計のずれを補正する（ADR 0003）。
 * `revision` は作ったときの変更の番号で、届いたものの新旧を決める（`SessionSnapshot.isOlder`、ADR 0030）。
 */
export type SessionSnapshot =
  | Readonly<{ kind: "NoSession"; serverTime: Date; revision: Revision }>
  | Readonly<{
      kind: "Session";
      serverTime: Date;
      revision: Revision;
      session: Session;
      state: TimerState;
    }>;

/** JSON にしたセッション（スナップショットやタイムラインの応答の一部）を検証して戻す */
export const SessionJsonSchema: v.GenericSchema<unknown, Session> = v.object({
  id: SessionIdSchema,
  events: RecordedSessionEventsJsonSchema,
  journalEntryTimes: v.array(JsonDateSchema),
  advanceModeChanges: v.array(AdvanceModeChangeJsonSchema),
});

/**
 * JSON にしたスナップショット（`GET /api/session/current` などの応答）を検証して戻す。
 *
 * サーバーは `SessionSnapshot` をそのまま JSON にして返し、クライアントはこれで検証してから使う
 * （AGENTS.md §5）。時刻は ISO 8601 の文字列から `Date` に戻る。
 */
export const SessionSnapshotJsonSchema: v.GenericSchema<unknown, SessionSnapshot> = v.variant(
  "kind",
  [
    v.object({
      kind: v.literal("NoSession"),
      serverTime: JsonDateSchema,
      revision: RevisionSchema,
    }),
    v.object({
      kind: v.literal("Session"),
      serverTime: JsonDateSchema,
      revision: RevisionSchema,
      session: SessionJsonSchema,
      state: TimerStateJsonSchema,
    }),
  ],
);

export const SessionSnapshot = {
  /**
   * 届いたスナップショット `received` が、手元のスナップショット `current` より古いか。
   *
   * 同じ変更が HTTP の応答と同期メッセージの両方で届き、順序が入れ替わることがある（ADR 0012）。
   * 変更の番号が小さいものは、それより後の変更を巻き戻してしまうので捨てる（ADR 0030）。
   * サーバーの時刻では決めない。同時に届いた要求は同じミリ秒に処理されうるので、変更の前と後で
   * 同じ時刻になることがある（Workers の時計は I/O まで進まない）。
   * 同じ番号なら同じ記録から作ったものなので、サーバーの時刻が前のものだけを古いとみなす。
   */
  isOlder: (received: SessionSnapshot, current: SessionSnapshot): boolean =>
    received.revision < current.revision ||
    (received.revision === current.revision &&
      received.serverTime.getTime() < current.serverTime.getTime()),
} as const;

export const Session = {
  /**
   * セッションを始める。1ラウンド目の1セット目の集中がすぐに始まる。
   * `advanceModeChanges` は進め方の変更履歴で、始めた時刻に効いている変更だけを持つ
   */
  start: (
    id: SessionId,
    startEventId: SessionEventId,
    now: Date,
    advanceModeChanges: ReadonlyArray<AdvanceModeChange>,
  ): Session => ({
    id,
    events: [{ kind: "Start", id: startEventId, at: now }],
    journalEntryTimes: [],
    advanceModeChanges: AdvanceModeChange.relevantSince(advanceModeChanges, now),
  }),

  /** 進め方を変えたあとのセッション。状態は変えた時刻から変わりうる（ADR 0016） */
  withAdvanceModeChange: (session: Session, change: AdvanceModeChange): Session => ({
    ...session,
    advanceModeChanges: [...session.advanceModeChanges, change],
  }),

  /**
   * 時刻 `now` のタイマーの状態。
   *
   * 記録済みの操作イベントは受け付けたときに検査しているので、計算できないのは
   * 記録が壊れているときだけ。想定内の失敗ではなく不変条件違反として例外にする。
   */
  stateAt: (session: Session, now: Date): TimerState => {
    const derived = deriveTimerState(
      session.events,
      now,
      session.journalEntryTimes,
      session.advanceModeChanges,
    );
    if (Result.isFailure(derived)) {
      throw new Error(`記録済みの操作イベントから状態を計算できない: ${derived.error.kind}`);
    }
    return derived.value;
  },

  /**
   * セッションに操作を加える。その時点の状態でできない操作なら `OperationRejected` を返す。
   *
   * 受け付けてよいかは、記録済みのイベントに足して計算し直せば判断できる（`deriveTimerState`）。
   */
  operate: (
    session: Session,
    operation: RecordedSessionEvent<SessionOperation>,
  ): Result.Result<Readonly<{ session: Session; state: TimerState }>, OperationRejected> => {
    const operated: Session = { ...session, events: [...session.events, operation] };
    const derived = deriveTimerState(
      operated.events,
      operation.at,
      operated.journalEntryTimes,
      operated.advanceModeChanges,
    );
    if (Result.isSuccess(derived)) {
      return Result.succeed({ session: operated, state: derived.value });
    }
    if (derived.error.kind === "OperationRejected") {
      return Result.fail(derived.error);
    }
    // 操作の時刻は記録済みのどのイベントより後なので、時刻の順が崩れるのは呼び出し側の誤り
    throw new Error(`操作イベントの時刻が記録済みのイベントより前になっている`);
  },

  /**
   * 時刻 `now` にできる操作。画面はこれで、押せるボタンだけを出す。
   *
   * できるかどうかの規則を二重に持たないよう、記録済みのイベントに足して計算し直せるかで判断する
   * （`operate` と同じ判断）。終了していれば、どの操作もできない。
   */
  availableOperations: (session: Session, now: Date): ReadonlyArray<SessionOperation["kind"]> =>
    SessionOperationKind.schema.options.filter((kind) =>
      Result.isSuccess(
        deriveTimerState(
          [...session.events, { kind, at: now }],
          now,
          session.journalEntryTimes,
          session.advanceModeChanges,
        ),
      ),
    ),

  /**
   * 時刻 `now` までに完了セットになったセットの、集中を終えた時刻（古い順）。
   * タイムラインで、完了セットをその集中を終えた時刻の日付に数えるのに使う
   */
  completedSetTimesAt: (session: Session, now: Date): ReadonlyArray<Date> =>
    Session.setOutcomesAt(session, now)
      .filter((set) => set.kind === "CompletedSet")
      .map((set) => set.at),

  /** 時刻 `now` までのセットの結末（完了セットと不成立セット）を古い順に。計算できないのは `stateAt` と同じく不変条件違反 */
  setOutcomesAt: (session: Session, now: Date): ReadonlyArray<SetOutcome> => {
    const derived = deriveSetOutcomes(
      session.events,
      now,
      session.journalEntryTimes,
      session.advanceModeChanges,
    );
    if (Result.isFailure(derived)) {
      throw new Error(
        `記録済みの操作イベントからセットの結末を計算できない: ${derived.error.kind}`,
      );
    }
    return derived.value;
  },

  /** 記入も操作もないまま過ぎれば自動終了する時刻 */
  autoEndDueAt: (session: Session): Date =>
    autoEndDueAt(session.events, session.journalEntryTimes, session.advanceModeChanges),

  snapshot: (session: Session, now: Date, revision: Revision): SessionSnapshot => ({
    kind: "Session",
    serverTime: now,
    revision,
    session,
    state: Session.stateAt(session, now),
  }),
} as const;

// ---------------------------------------------------------------------------
// ワークフローが使う読み書きの契約（kamae: 概念の隣に置き、1つの契約に1つの操作）
// ---------------------------------------------------------------------------

/** 記録の上でまだ閉じていないセッション。同時に持てるセッションは1つまでなので高々1つ */
export type FindOpenSession = () => Session | undefined;

/** ID からセッションを探す。閉じたセッションも見つかる（録音したときのセッションに記入するのに使う、ADR 0031） */
export type FindSession = (id: SessionId) => Session | undefined;

/** 操作イベントの ID から、そのイベントを含むセッションを探す（二重送信の判定に使う） */
export type FindSessionByEventId = (eventId: SessionEventId) => Session | undefined;

/**
 * 開始した時刻がいちばん新しいセッションの ID。開いていても閉じていてもよい。同じ時刻なら、あとに記録したもの。
 * セッションが1つもなければ undefined（開始の再送で、開始したあとに別のセッションが始まったかを見分けるのに使う）
 */
export type FindLatestSessionId = () => SessionId | undefined;

/** 開始したばかりのセッションを、開始の操作イベントとともに記録する */
export type SaveStartedSession = (session: Session) => void;

/** 受け付けた操作イベントを記録する */
export type AppendSessionOperation = (
  sessionId: SessionId,
  operation: RecordedSessionEvent<SessionOperation>,
) => void;

/** 終了したセッションを閉じる。閉じたセッションは現在のセッションではなくなる */
export type CloseSession = (sessionId: SessionId, ended: Ended) => void;

/**
 * 記録の今の変更の番号。スナップショットを作るときに読む。
 *
 * 記録先は、セッション・操作イベント・ジャーナル記入・フェーズの進め方の変更を書くたびに番号を進める。
 * 同じ読み書きの中では、書いたあとに読めば書いたあとの番号が返る（ADR 0030）
 */
export type CurrentRevision = () => Revision;
