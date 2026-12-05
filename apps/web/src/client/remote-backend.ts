import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Result } from "@praha/byethrow";
import { AdvanceModeJsonSchema } from "../domain/advance-mode.ts";
import { ApiErrorBodyJsonSchema } from "../domain/api-error.ts";
import { DeletedAccountJsonSchema, type DeletedAccount } from "../domain/deleted-account.ts";
import { ImportBatch, ImportReceiptJsonSchema, type ImportReceipt } from "../domain/import.ts";
import { schemaResult } from "../domain/schema-result.ts";
import { DeletedJournalEntryJsonSchema, JournalEntryJsonSchema } from "../domain/journal-entry.ts";
import {
  EntriesOnDateJsonSchema,
  JournalCalendar,
  JournalCalendarJsonSchema,
} from "../domain/journal-calendar.ts";
import { SessionSnapshotJsonSchema } from "../domain/session.ts";
import { SignedInUserJsonSchema } from "../domain/signed-in-user.ts";
import { StatsReportJsonSchema } from "../domain/stats.ts";
import { TaskFlag } from "../domain/task-flag.ts";
import { DeletedTagJsonSchema, TagListJsonSchema, TagUsageListJsonSchema } from "../domain/tag.ts";
import { TaggedEntriesPageJsonSchema } from "../domain/tagged-entries.ts";
import { TimelinePageJsonSchema } from "../domain/timeline.ts";
import type { Backend, BackendError } from "../domain/backend.ts";
import {
  connectSync,
  openBrowserSocket,
  type OpenSyncSocket,
  type SignInCheck,
} from "./sync-connection.ts";

export type Fetch = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * ブラウザの fetch。画面で fetch を直接呼んでよいのはこのファイルだけ（AGENTS.md §5、vite.config.ts の lint）。
 * 生の fetch を外に出すと検査をすり抜けられるので export しない。ほかの通信は `requestApi` を通す
 */
const browserFetch: Fetch = (path, init) => fetch(path, init);

type ReceivedResponse = Readonly<{ ok: boolean; body: unknown }>;

const send =
  (fetchApi: Fetch) =>
  (path: string, init: RequestInit | undefined): Result.ResultAsync<Response, BackendError> =>
    Result.try({
      try: () => fetchApi(path, init),
      catch: (): BackendError => ({ kind: "Unreachable" }),
    });

const receive = (response: Response): Result.ResultAsync<ReceivedResponse, BackendError> =>
  Result.try({
    try: async () => {
      const body: unknown = await response.json();
      return { ok: response.ok, body };
    },
    catch: (): BackendError => ({ kind: "Broken" }),
  });

const parseErrorBody = schemaResult(ApiErrorBodyJsonSchema);

const decode =
  <T>(schema: StandardSchemaV1<unknown, T>) =>
  (response: ReceivedResponse): Result.Result<T, BackendError> => {
    const unexpected: BackendError = { kind: "Broken" };

    if (response.ok) {
      return Result.pipe(
        schemaResult(schema)(response.body),
        Result.mapError(() => unexpected),
      );
    }
    return Result.pipe(
      parseErrorBody(response.body),
      Result.mapError(() => unexpected),
      Result.andThen((body): Result.Result<never, BackendError> =>
        Result.fail({ kind: "Rejected", code: body.error }),
      ),
    );
  };

const noticeSignedOut =
  (onSignedOut: () => void) =>
  (error: BackendError): void => {
    if (error.kind === "Rejected" && error.code === "UNAUTHENTICATED") {
      onSignedOut();
    }
  };

/** 通信層（fetch → スキーマ検証 → Result）。`fetchApi` を省くとブラウザの fetch を使う */
export const requestApi =
  (fetchApi: Fetch | undefined, onSignedOut: () => void) =>
  <T>(
    path: string,
    schema: StandardSchemaV1<unknown, T>,
    init?: RequestInit,
  ): Result.ResultAsync<T, BackendError> =>
    Result.pipe(
      send(fetchApi ?? browserFetch)(path, init),
      Result.andThen(receive),
      Result.andThen(decode(schema)),
      Result.inspectError(noticeSignedOut(onSignedOut)),
    );

export const sendJson = (
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  body: unknown,
): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const postJson = (body: unknown): RequestInit => sendJson("POST", body);

export type RemoteBackendDeps = Readonly<{
  fetchApi?: Fetch;
  openSocket?: OpenSyncSocket;
  /** ログインが切れていた（`UNAUTHENTICATED`）とき、失敗を返す前に呼ぶ */
  onSignedOut: () => void;
}>;

/** 同期の WebSocket の URL。SPA と API は同じ origin なので、ログインの cookie はそのまま送られる */
const syncUrl = (): string => {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/api/ws`;
};

/**
 * 同期の接続が断られたとき、ログインが続いているかを `GET /api/me` で確かめる（Issue #170）。
 * `onSignedOut` は同期の接続が、閉じていないことを確かめてから呼ぶので、ここでは呼ばない
 */
export const checkSignedIn = async (fetchApi: Fetch): Promise<SignInCheck> => {
  const result = await requestApi(fetchApi, () => undefined)("/api/me", SignedInUserJsonSchema);
  return Result.isFailure(result) &&
    result.error.kind === "Rejected" &&
    result.error.code === "UNAUTHENTICATED"
    ? { kind: "SignedOut" }
    : { kind: "NotSignedOut" };
};

/** ToDo の機能フラグを読む `GET /api/me` を待つ上限。ホームはこれを待ってから出るので、答えないときに出し続けない */
export const TASK_FLAG_REQUEST_TIMEOUT_MS = 5_000;

/**
 * ログインしている人の ToDo の機能フラグ（`GET /api/me` の `features.tasks`、ADR 0038）。
 * 確かめられなければ（通じない・上限の時間までに答えない・応答の形が違う）オフとし、ToDo を出さない。
 * ページを読み込み直せば確かめ直す
 */
export const getTaskFlag = async ({
  fetchApi = browserFetch,
  onSignedOut,
}: Readonly<{ fetchApi?: Fetch; onSignedOut: () => void }>): Promise<TaskFlag> => {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), TASK_FLAG_REQUEST_TIMEOUT_MS);
  try {
    const result = await requestApi(fetchApi, onSignedOut)("/api/me", SignedInUserJsonSchema, {
      signal: timeout.signal,
    });
    return Result.isSuccess(result) ? result.value.features.tasks : TaskFlag.off;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * SPA と API は同じ origin なので、ログインの cookie はそのまま送られる。
 */
export const createRemoteBackend = ({
  fetchApi = browserFetch,
  openSocket,
  onSignedOut,
}: RemoteBackendDeps): Backend => {
  const request = requestApi(fetchApi, onSignedOut);
  return {
    getCurrentSession: () => request("/api/session/current", SessionSnapshotJsonSchema),
    startSession: (id) => request("/api/session", SessionSnapshotJsonSchema, postJson({ id })),
    operateSession: (id, kind, session) =>
      request("/api/session/commands", SessionSnapshotJsonSchema, postJson({ id, kind, session })),
    writeJournalEntry: (id, body, tags) =>
      request("/api/journal-entries", JournalEntryJsonSchema, postJson({ id, body, tags })),
    editJournalEntry: (id, body, tags) =>
      request(
        `/api/journal-entries/${id}`,
        JournalEntryJsonSchema,
        sendJson("PATCH", { body, tags }),
      ),
    deleteJournalEntry: (id) =>
      request(`/api/journal-entries/${id}`, DeletedJournalEntryJsonSchema, { method: "DELETE" }),
    getTimeline: (before) =>
      request(
        before === undefined
          ? "/api/timeline"
          : `/api/timeline?${new URLSearchParams({ before: before.toISOString() }).toString()}`,
        TimelinePageJsonSchema,
      ),
    getTags: () => request("/api/tags", TagListJsonSchema),
    getTagUsage: () => request("/api/tags/usage", TagUsageListJsonSchema),
    deleteTag: (name, deletion) =>
      request(
        `/api/tags/${encodeURIComponent(name)}`,
        DeletedTagJsonSchema,
        sendJson("DELETE", deletion),
      ),
    getStats: (period, timeZone) =>
      request(
        `/api/stats?${new URLSearchParams({ period, timeZone }).toString()}`,
        StatsReportJsonSchema,
      ),
    getJournalCalendar: (month, timeZone) =>
      request(
        `/api/journal-calendar?${new URLSearchParams({ month: JournalCalendar.keyOfMonth(month), timeZone }).toString()}`,
        JournalCalendarJsonSchema,
      ),
    getEntriesOnDate: (date, timeZone) =>
      request(
        `/api/journal-entries/by-date?${new URLSearchParams({ date: date.key, timeZone }).toString()}`,
        EntriesOnDateJsonSchema,
      ),
    getEntriesWithTag: (tag, before) =>
      request(
        `/api/journal-entries/by-tag?${new URLSearchParams(
          before === undefined ? { tag } : { tag, before: before.toISOString() },
        ).toString()}`,
        TaggedEntriesPageJsonSchema,
      ),
    getAdvanceMode: () => request("/api/settings/advance-mode", AdvanceModeJsonSchema),
    changeAdvanceMode: (mode) =>
      request("/api/settings/advance-mode", AdvanceModeJsonSchema, sendJson("PUT", mode)),
    subscribe: (handlers) =>
      connectSync(handlers, openSocket ?? openBrowserSocket(syncUrl()), {
        check: () => checkSignedIn(fetchApi),
        onSignedOut,
      }),
  };
};

/**
 * アカウントの削除（`DELETE /api/account`、GLOSSARY「アカウントの削除」、ADR 0037）の通信。
 * アカウントの記録先でだけ使うので、`Backend` には載せない
 */
export const requestAccountDeletion = ({
  fetchApi,
  onSignedOut,
}: Omit<RemoteBackendDeps, "openSocket">): Result.ResultAsync<DeletedAccount, BackendError> =>
  requestApi(fetchApi, onSignedOut)("/api/account", DeletedAccountJsonSchema, {
    method: "DELETE",
  });

/** 取り込みの束を送って失敗したとき。429 だけは待てば通るので、待つ時間とともに分ける */
export type ImportCallError =
  | BackendError
  /** 429（送りすぎ）。`retryAfterMs` は Retry-After（秒）から。読めなければ 10 秒 */
  | Readonly<{ kind: "RateLimited"; retryAfterMs: number }>;

export type ImportApi = Readonly<{
  sendBatch: (batch: ImportBatch) => Result.ResultAsync<ImportReceipt, ImportCallError>;
}>;

const DEFAULT_RETRY_AFTER_MS = 10_000;

const retryAfterMsOf = (response: Response): number => {
  const seconds = Number(response.headers.get("retry-after") ?? Number.NaN);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : DEFAULT_RETRY_AFTER_MS;
};

/**
 * 取り込み（`POST /api/imports`、ADR 0020）の通信。`requestApi` と同じ fetch → スキーマ検証 → Result だが、
 * 429 は本文ではなくヘッダーを読むので、本文を読む前に分ける
 */
export const createImportApi = ({
  fetchApi = browserFetch,
  onSignedOut,
}: Omit<RemoteBackendDeps, "openSocket">): ImportApi => {
  const receiveReceipt = (
    response: Response,
  ): Result.ResultAsync<ImportReceipt, ImportCallError> =>
    response.status === 429
      ? Promise.resolve(
          Result.fail({ kind: "RateLimited", retryAfterMs: retryAfterMsOf(response) }),
        )
      : Result.pipe(
          receive(response),
          Result.andThen(decode(ImportReceiptJsonSchema)),
          Result.inspectError(noticeSignedOut(onSignedOut)),
        );
  return {
    sendBatch: (batch) =>
      Result.pipe(
        send(fetchApi)("/api/imports", postJson(ImportBatch.toJson(batch))),
        Result.andThen(receiveReceipt),
      ),
  };
};
