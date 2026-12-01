import { Result } from "@praha/byethrow";
import * as v from "valibot";
import {
  JournalEntry,
  JournalEntryBody,
  JournalEntryId,
  type FindJournalEntry,
  type ListTagsOfOtherEntries,
  type NoSessionInProgress,
  type RecordedAfterSessionEnded,
  type SaveJournalEntry,
} from "../domain/journal-entry.ts";
import { JsonDateSchema } from "../domain/json-date.ts";
import { schemaResult, type ValidationError } from "../domain/schema-result.ts";
import { Session, SessionId, type FindSession } from "../domain/session.ts";
import { Tag, Tags, type TagLimitExceeded, type TagName } from "../domain/tag.ts";
import { loadOpenSession, type OpenSessionDeps } from "./auto-end-session.ts";
import { journalEntryNotFound, type JournalEntryNotFound } from "./journal-entry-not-found.ts";

/**
 * `POST /api/journal-entries` の本文。
 *
 * - `id`: ジャーナル記入の ID（クライアントが発行する、ADR 0010）。Watch の録音から来た記入は録音の ID
 * - `body`: 本文。前後の空白を落として空なら書けない
 * - `tags`: つけるタグ（ADR 0013）。タグに対応する前の画面からも書けるよう、省けばタグなし
 * - `recording`: Watch の録音から来た記入なら、録音した時刻（`recordedAt`）と録音したときのセッション（`session`）
 *   （GLOSSARY の「録音」、ADR 0031）。画面から書いた記入と、録音に対応する前のアプリは省く
 */
const WriteJournalEntryInputSchema = v.pipe(
  v.object({
    id: JournalEntryId.schema,
    body: JournalEntryBody.schema,
    tags: v.optional(Tags.schema, []),
    recording: v.optional(v.object({ recordedAt: JsonDateSchema, session: SessionId.schema })),
  }),
  v.transform(({ recording, ...input }): WriteJournalEntryInput => ({
    ...input,
    target: recording === undefined ? { kind: "OpenSession" } : { kind: "Recording", ...recording },
  })),
);

/**
 * 記入を書くセッションと時刻。`OpenSession` は受け付けた時刻にいま開いているセッション（ADR 0010）、
 * `Recording` は録音した時刻に録音したときのセッション（ADR 0031）
 */
type WriteTarget =
  | Readonly<{ kind: "OpenSession" }>
  | Readonly<{ kind: "Recording"; recordedAt: Date; session: SessionId }>;

type WriteJournalEntryInput = Readonly<{
  id: JournalEntryId;
  body: JournalEntryBody;
  tags: ReadonlyArray<TagName>;
  target: WriteTarget;
}>;

/** 録音したときのセッションが、この記録先にない（ログイン・ログアウトで記録先が替わった、取り込んで消したなど） */
type SessionNotFound = Readonly<{ kind: "SessionNotFound" }>;

export type WriteJournalEntryError =
  | ValidationError
  | NoSessionInProgress
  | RecordedAfterSessionEnded
  | SessionNotFound
  | TagLimitExceeded
  | JournalEntryNotFound;

export type WriteJournalEntryDeps = OpenSessionDeps &
  Readonly<{
    findSession: FindSession;
    findJournalEntry: FindJournalEntry;
    listTagsOfOtherEntries: ListTagsOfOtherEntries;
    saveJournalEntry: SaveJournalEntry;
  }>;

const parseInput = schemaResult(WriteJournalEntryInputSchema);

const ensureSessionInProgress = (
  open: Session | undefined,
): Result.Result<Session, NoSessionInProgress> =>
  open === undefined ? Result.fail({ kind: "NoSessionInProgress" }) : Result.succeed(open);

const ensureSessionFound = (found: Session | undefined): Result.Result<Session, SessionNotFound> =>
  found === undefined ? Result.fail({ kind: "SessionNotFound" }) : Result.succeed(found);

/**
 * 記入を書くセッション。画面から書いた記入は、受け付けた時刻に開いているセッション。録音から来た記入は、
 * 録音したときのセッション（終わっていても探す）。どちらも先に自動終了を確定させてから読む
 */
const sessionToWriteIn = (
  deps: WriteJournalEntryDeps,
  target: WriteTarget,
  now: Date,
): Result.Result<Session, NoSessionInProgress | SessionNotFound> => {
  const open = loadOpenSession(deps)(now);
  switch (target.kind) {
    case "OpenSession":
      return ensureSessionInProgress(open);
    case "Recording":
      return ensureSessionFound(deps.findSession(target.session));
  }
};

/**
 * セッション `session` の、書いた時刻のタイマーの状態に紐付けて書く。画面から書いた記入は受け付けた時刻に、
 * 録音から来た記入は録音した時刻に書く（録音した時刻が終了の時刻以前なら、終わったセッションにも書く）
 */
const entryIn = (
  input: WriteJournalEntryInput,
  session: Session,
  tags: ReadonlyArray<TagName>,
  now: Date,
): Result.Result<JournalEntry, NoSessionInProgress | RecordedAfterSessionEnded> => {
  switch (input.target.kind) {
    case "OpenSession":
      return JournalEntry.write({
        id: input.id,
        body: input.body,
        tags,
        sessionId: session.id,
        state: Session.stateAt(session, now),
        now,
      });
    case "Recording":
      return JournalEntry.writeRecorded({
        id: input.id,
        body: input.body,
        tags,
        session,
        recordedAt: input.target.recordedAt,
        now,
      });
  }
};

/**
 * ジャーナル記入を書く（GLOSSARY の「ジャーナル記入」）。
 *
 * 入力の検証 → 同じ ID の記入が記録済みなら再送として扱う → 書くセッションの読み込み（自動終了の確定を含む）
 * → 使っているタグの種類が上限を超えないかの確認 → 書いた時刻のタイマーの状態に紐付けて書く → 記録。
 * 画面から書く記入は、セッションの外では書けない。
 * 自動終了の時刻を過ぎたセッションは、読み込むときに閉じる（`loadOpenSession`）ので書けない。
 * Watch の録音から来た記入は、録音したときのセッションに録音した時刻で書く（ADR 0031）
 */
export const writeJournalEntry =
  (deps: WriteJournalEntryDeps) =>
  (raw: unknown, now: Date): Result.Result<JournalEntry, WriteJournalEntryError> => {
    const write = (input: WriteJournalEntryInput) =>
      Result.pipe(
        Result.do(),
        Result.bind("session", () => sessionToWriteIn(deps, input.target, now)),
        Result.bind("tags", () =>
          Tag.ensureWithinLimit({
            inUse: deps.listTagsOfOtherEntries(input.id),
            kept: [],
            tags: input.tags,
          }),
        ),
        Result.andThen(({ session, tags }) => entryIn(input, session, tags, now)),
        Result.andThrough((entry) => Result.succeed(deps.saveJournalEntry(entry))),
      );

    return Result.pipe(
      parseInput(raw),
      Result.andThen((input): Result.Result<JournalEntry, WriteJournalEntryError> => {
        const recorded = deps.findJournalEntry(input.id);
        if (recorded === undefined) {
          return write(input);
        }
        // 通信のやり直しで同じ記入が2回届いたら、1回目に記録したものを返す（ADR 0010）。録音の送り直しも同じ
        return recorded.kind === "Written"
          ? Result.succeed(recorded.entry)
          : Result.fail(journalEntryNotFound(input.id));
      }),
    );
  };
