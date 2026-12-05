import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { Result } from "@praha/byethrow";
import * as v from "valibot";
import { AdvanceMode } from "../domain/advance-mode.ts";
import { SessionEventId } from "../domain/session-event.ts";
import { JournalCalendar } from "../domain/journal-calendar.ts";
import { JournalEntry, JournalEntryBody, JournalEntryId } from "../domain/journal-entry.ts";
import { Revision, Session, SessionId, type SessionSnapshot } from "../domain/session.ts";
import { Stats } from "../domain/stats.ts";
import { TagName } from "../domain/tag.ts";
import { TaggedEntries } from "../domain/tagged-entries.ts";
import { Timeline } from "../domain/timeline.ts";
import {
  checkSignedIn,
  createImportApi,
  getTaskFlag,
  TASK_FLAG_REQUEST_TIMEOUT_MS,
  createRemoteBackend,
  requestAccountDeletion,
} from "./remote-backend.ts";
import { ImportBatch } from "../domain/import.ts";
import type { OpenSyncSocket } from "./sync-connection.ts";
import { ACCOUNT_DELETED_CLOSE_CODE } from "../domain/deleted-account.ts";
import { SyncMessage } from "../domain/sync-message.ts";

const revision = v.parse(Revision.schema, 1);

const STARTED_AT = Date.UTC(2026, 9, 17, 0, 0, 0);
const at = (minutes: number) => new Date(STARTED_AT + minutes * 60_000);

const started = Session.start(
  v.parse(SessionId.schema, "00000000-0000-4000-8000-000000000000"),
  v.parse(SessionEventId.schema, "00000000-0000-4000-8000-000000000001"),
  at(0),
  [],
);

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const unauthenticatedFetch = async () => jsonResponse(401, { error: "UNAUTHENTICATED" });

/** サーバーと同じく、本文を JSON にして返す fetch。呼ばれたパスとリクエストを記録する */
const respondWith = (status: number, body: unknown) => {
  const paths: Array<string> = [];
  const requests: Array<RequestInit | undefined> = [];
  const fetchApi = async (path: string, init?: RequestInit) => {
    paths.push(path);
    requests.push(init);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return {
    client: createRemoteBackend({ fetchApi, onSignedOut: () => undefined }),
    paths,
    requests,
  };
};

describe("現在のセッションの取得", () => {
  test("GET /api/session/current を呼ぶ", async () => {
    const { client, paths } = respondWith(200, { kind: "NoSession", serverTime: at(0), revision });

    await client.getCurrentSession();

    expect(paths).toEqual(["/api/session/current"]);
  });

  test("セッションがなければ、セッションなしのスナップショットを時刻を Date に戻して返す", async () => {
    const snapshot: SessionSnapshot = { kind: "NoSession", serverTime: at(0), revision };
    const { client } = respondWith(200, snapshot);

    expect(await client.getCurrentSession()).toEqual(Result.succeed(snapshot));
  });

  test("セッション中なら、操作イベントとタイマーの状態を含むスナップショットを返す", async () => {
    const snapshot = Session.snapshot(started, at(3), revision);
    const { client } = respondWith(200, snapshot);

    const result = await client.getCurrentSession();

    expect(result).toEqual(Result.succeed(snapshot));
    expect(
      Result.isSuccess(result) && result.value.kind === "Session" && result.value.state,
    ).toMatchObject({
      kind: "Focus",
      remainingSeconds: 4 * 60,
    });
  });

  test("ログインしていなければ、UNAUTHENTICATED の Rejected を返す", async () => {
    const { client } = respondWith(401, { error: "UNAUTHENTICATED" });

    expect(await client.getCurrentSession()).toEqual(
      Result.fail({ kind: "Rejected", code: "UNAUTHENTICATED" }),
    );
  });

  test("応答がスナップショットのスキーマに合わなければ Broken を返す", async () => {
    const { client } = respondWith(200, { kind: "Session", serverTime: at(0) });

    expect(await client.getCurrentSession()).toEqual(Result.fail({ kind: "Broken" }));
  });

  test("知らない種類のエラーの応答は Broken を返す", async () => {
    const { client } = respondWith(500, { message: "Internal Server Error" });

    expect(await client.getCurrentSession()).toEqual(Result.fail({ kind: "Broken" }));
  });

  test("応答が JSON でなければ Broken を返す", async () => {
    const client = createRemoteBackend({
      fetchApi: async () => new Response("<!doctype html>", { status: 200 }),
      onSignedOut: () => undefined,
    });

    expect(await client.getCurrentSession()).toEqual(Result.fail({ kind: "Broken" }));
  });

  test("通信できなければ Unreachable を返す", async () => {
    const client = createRemoteBackend({
      fetchApi: async () => {
        throw new TypeError("Failed to fetch");
      },
      onSignedOut: () => undefined,
    });

    expect(await client.getCurrentSession()).toEqual(Result.fail({ kind: "Unreachable" }));
  });
});

const operationId = v.parse(SessionEventId.schema, "00000000-0000-4000-8000-000000000002");

describe("セッションの開始", () => {
  test("開始の操作イベントの ID を本文に入れて POST /api/session を呼ぶ", async () => {
    const { client, paths, requests } = respondWith(
      200,
      Session.snapshot(started, at(0), revision),
    );

    await client.startSession(operationId);

    expect(paths).toEqual(["/api/session"]);
    expect(requests[0]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ id: operationId }),
    });
  });

  test("開始したセッションのスナップショットを返す", async () => {
    const snapshot = Session.snapshot(started, at(0), revision);
    const { client } = respondWith(200, snapshot);

    expect(await client.startSession(operationId)).toEqual(Result.succeed(snapshot));
  });

  test("セッション中に開始すると、SESSION_ALREADY_IN_PROGRESS の Rejected を返す", async () => {
    const { client } = respondWith(409, { error: "SESSION_ALREADY_IN_PROGRESS" });

    expect(await client.startSession(operationId)).toEqual(
      Result.fail({ kind: "Rejected", code: "SESSION_ALREADY_IN_PROGRESS" }),
    );
  });
});

describe("セッションへの操作", () => {
  test("操作イベントの ID と操作の種類と操作するセッションを本文に入れて POST /api/session/commands を呼ぶ", async () => {
    const { client, paths, requests } = respondWith(
      200,
      Session.snapshot(started, at(1), revision),
    );

    await client.operateSession(operationId, "Pause", started.id);

    expect(paths).toEqual(["/api/session/commands"]);
    expect(requests[0]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ id: operationId, kind: "Pause", session: started.id }),
    });
  });

  test("その状態ではできない操作なら、OPERATION_REJECTED の Rejected を返す", async () => {
    const { client } = respondWith(409, {
      error: "OPERATION_REJECTED",
      operation: "SkipBreak",
      during: "Focus",
    });

    expect(await client.operateSession(operationId, "SkipBreak", started.id)).toEqual(
      Result.fail({ kind: "Rejected", code: "OPERATION_REJECTED" }),
    );
  });

  test("操作したセッションとは別のセッションが開いていれば、ANOTHER_SESSION_IN_PROGRESS の Rejected を返す", async () => {
    const { client } = respondWith(409, { error: "ANOTHER_SESSION_IN_PROGRESS" });

    expect(await client.operateSession(operationId, "End", started.id)).toEqual(
      Result.fail({ kind: "Rejected", code: "ANOTHER_SESSION_IN_PROGRESS" }),
    );
  });
});

const entryId = v.parse(JournalEntryId.schema, "00000000-0000-4000-8000-0000000000e1");

const readingTag = v.parse(TagName.schema, "読書");

const written = (() => {
  const result = JournalEntry.write({
    id: entryId,
    body: v.parse(JournalEntryBody.schema, "メモ"),
    tags: [readingTag],
    sessionId: started.id,
    state: Session.stateAt(started, at(3)),
    now: at(3),
  });
  if (Result.isFailure(result)) throw new Error("書けなかった");
  return result.value;
})();

/** 本文は `Sensitive` なので、比べるときは取り出した形にする */
/** 2026-10-17（`STARTED_AT` の日付） */
const calendarDate = () =>
  JournalCalendar.of({
    month: { year: 2026, month: 10 },
    writtenAts: [],
    now: at(0),
    timeZone: "Asia/Tokyo",
  }).today;

const unwrapped = (result: Result.Result<JournalEntry, unknown>) =>
  Result.isSuccess(result) ? JournalEntry.toJson(result.value) : result;

describe("ジャーナル記入", () => {
  test("記入の ID と本文とタグを本文に入れて POST /api/journal-entries を呼び、書いた記入を返す", async () => {
    const { client, paths, requests } = respondWith(200, JournalEntry.toJson(written));

    const result = await client.writeJournalEntry(entryId, "メモ", [readingTag]);

    expect(paths).toEqual(["/api/journal-entries"]);
    expect(requests[0]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ id: entryId, body: "メモ", tags: ["読書"] }),
    });
    expect(unwrapped(result)).toEqual(JournalEntry.toJson(written));
  });

  test("セッションの外で書くと、NO_SESSION_IN_PROGRESS の Rejected を返す", async () => {
    const { client } = respondWith(409, { error: "NO_SESSION_IN_PROGRESS" });

    expect(await client.writeJournalEntry(entryId, "メモ", [])).toEqual(
      Result.fail({ kind: "Rejected", code: "NO_SESSION_IN_PROGRESS" }),
    );
  });

  test("使えるタグの種類の上限を超えると、TAG_LIMIT_EXCEEDED の Rejected を返す", async () => {
    const { client } = respondWith(409, { error: "TAG_LIMIT_EXCEEDED", limit: 20 });

    expect(await client.writeJournalEntry(entryId, "メモ", [readingTag])).toEqual(
      Result.fail({ kind: "Rejected", code: "TAG_LIMIT_EXCEEDED" }),
    );
  });

  test("編集は PATCH /api/journal-entries/:id を呼び、書き直した記入を返す", async () => {
    const edited = JournalEntry.edit(
      written,
      { body: v.parse(JournalEntryBody.schema, "直した"), tags: [] },
      at(9),
    );
    const { client, paths, requests } = respondWith(200, JournalEntry.toJson(edited));

    const result = await client.editJournalEntry(entryId, "直した", []);

    expect(paths).toEqual([`/api/journal-entries/${entryId}`]);
    expect(requests[0]).toMatchObject({
      method: "PATCH",
      body: JSON.stringify({ body: "直した", tags: [] }),
    });
    expect(unwrapped(result)).toEqual(JournalEntry.toJson(edited));
  });

  test("削除は DELETE /api/journal-entries/:id を呼び、削除した時刻を返す", async () => {
    const { client, paths, requests } = respondWith(200, { id: entryId, deletedAt: at(9) });

    const result = await client.deleteJournalEntry(entryId);

    expect(paths).toEqual([`/api/journal-entries/${entryId}`]);
    expect(requests[0]).toMatchObject({ method: "DELETE" });
    expect(result).toEqual(Result.succeed({ id: entryId, deletedAt: at(9) }));
  });

  test("記入が見つからなければ、JOURNAL_ENTRY_NOT_FOUND の Rejected を返す", async () => {
    const { client } = respondWith(404, { error: "JOURNAL_ENTRY_NOT_FOUND" });

    expect(await client.deleteJournalEntry(entryId)).toEqual(
      Result.fail({ kind: "Rejected", code: "JOURNAL_ENTRY_NOT_FOUND" }),
    );
  });
});

describe("タイムライン", () => {
  const page = Timeline.page([{ session: started, entries: [written] }], 10, at(5));

  test("before を省けば GET /api/timeline を呼ぶ", async () => {
    const { client, paths } = respondWith(200, Timeline.toJson(page));

    await client.getTimeline();

    expect(paths).toEqual(["/api/timeline"]);
  });

  test("before を渡すと ISO 8601 の時刻をクエリに入れる", async () => {
    const { client, paths } = respondWith(200, Timeline.toJson(page));

    await client.getTimeline(at(0));

    expect(paths).toEqual([`/api/timeline?before=${encodeURIComponent(at(0).toISOString())}`]);
  });

  test("ページを検証し、時刻を Date に戻して返す", async () => {
    const { client } = respondWith(200, Timeline.toJson(page));

    const result = await client.getTimeline();

    expect(Result.isSuccess(result) && Timeline.toJson(result.value)).toEqual(
      Timeline.toJson(page),
    );
  });

  test("応答がページのスキーマに合わなければ Broken を返す", async () => {
    const { client } = respondWith(200, { sessions: [] });

    expect(await client.getTimeline()).toEqual(Result.fail({ kind: "Broken" }));
  });
});

describe("タグ", () => {
  test("GET /api/tags/usage を呼び、使っているタグとついている記入の数を返す", async () => {
    const { client, paths } = respondWith(200, { tags: [{ name: "読書", entryCount: 3 }] });

    const result = await client.getTagUsage();

    expect(paths).toEqual(["/api/tags/usage"]);
    expect(result).toEqual(Result.succeed({ tags: [{ name: "読書", entryCount: 3 }] }));
  });

  test("タグの削除は、名前を URL に入れて DELETE /api/tags/:name を呼び、付け替え先を本文で送る", async () => {
    const deletion = { kind: "Reassign", to: v.parse(TagName.schema, "本") } as const;
    const { client, paths, requests } = respondWith(200, { name: "読書", deletion });

    const result = await client.deleteTag(readingTag, deletion);

    expect(paths).toEqual([`/api/tags/${encodeURIComponent("読書")}`]);
    expect(requests[0]).toMatchObject({ method: "DELETE", body: JSON.stringify(deletion) });
    expect(result).toEqual(Result.succeed({ name: "読書", deletion }));
  });

  test("削除するタグが使われていなければ、TAG_NOT_FOUND の Rejected を返す", async () => {
    const { client } = respondWith(404, { error: "TAG_NOT_FOUND" });

    expect(await client.deleteTag(readingTag, { kind: "Detach" })).toEqual(
      Result.fail({ kind: "Rejected", code: "TAG_NOT_FOUND" }),
    );
  });

  test("GET /api/tags を呼び、使っているタグを最近使った順のまま返す", async () => {
    const { client, paths } = respondWith(200, { tags: ["読書", "設計"] });

    const result = await client.getTags();

    expect(paths).toEqual(["/api/tags"]);
    expect(result).toEqual(Result.succeed({ tags: ["読書", "設計"] }));
  });

  test("応答のタグが名前の規則に合わなければ Broken を返す", async () => {
    const { client } = respondWith(200, { tags: ["空白 を含む"] });

    expect(await client.getTags()).toEqual(Result.fail({ kind: "Broken" }));
  });
});

describe("スタッツ", () => {
  const report = Stats.of({
    records: { sessions: [started], entries: [] },
    period: "Week",
    now: at(30),
    timeZone: "Asia/Tokyo",
  });

  test("GET /api/stats に期間と端末のタイムゾーンを渡す", async () => {
    const { client, paths } = respondWith(200, report);

    await client.getStats("Week", "Asia/Tokyo");

    expect(paths).toEqual(["/api/stats?period=Week&timeZone=Asia%2FTokyo"]);
  });

  test("スタッツを、時刻を Date に戻して返す", async () => {
    const { client } = respondWith(200, report);

    expect(await client.getStats("Week", "Asia/Tokyo")).toEqual(Result.succeed(report));
  });

  test("応答がスキーマに合わなければ Broken を返す", async () => {
    const { client } = respondWith(200, { ...report, period: "Year" });

    expect(await client.getStats("Week", "Asia/Tokyo")).toEqual(Result.fail({ kind: "Broken" }));
  });
});

describe("ジャーナルのカレンダー", () => {
  const calendar = JournalCalendar.of({
    month: { year: 2026, month: 10 },
    writtenAts: [at(10)],
    now: at(30),
    timeZone: "Asia/Tokyo",
  });

  test("GET /api/journal-calendar に月と端末のタイムゾーンを渡し、カレンダーを返す", async () => {
    const { client, paths } = respondWith(200, calendar);

    expect(await client.getJournalCalendar({ year: 2026, month: 10 }, "Asia/Tokyo")).toEqual(
      Result.succeed(calendar),
    );
    expect(paths).toEqual(["/api/journal-calendar?month=2026-10&timeZone=Asia%2FTokyo"]);
  });

  test("応答がスキーマに合わなければ Broken を返す", async () => {
    const { client } = respondWith(200, { ...calendar, days: [{ kind: "Day" }] });

    expect(await client.getJournalCalendar({ year: 2026, month: 10 }, "Asia/Tokyo")).toEqual(
      Result.fail({ kind: "Broken" }),
    );
  });
});

describe("選んだ日の記入", () => {
  test("GET /api/journal-entries/by-date に日付と端末のタイムゾーンを渡し、記入を返す", async () => {
    const date = calendarDate();
    const { client, paths } = respondWith(
      200,
      JournalCalendar.entriesOnDateToJson({ date, entries: [written] }),
    );

    const result = await client.getEntriesOnDate(date, "Asia/Tokyo");

    expect(paths).toEqual(["/api/journal-entries/by-date?date=2026-10-17&timeZone=Asia%2FTokyo"]);
    expect(Result.isSuccess(result) && result.value.entries.map(JournalEntry.toJson)).toEqual([
      JournalEntry.toJson(written),
    ]);
  });
});

describe("タグのついた記入", () => {
  const page = TaggedEntries.page(readingTag, [written], 20);

  test("GET /api/journal-entries/by-tag にタグを渡し、1ページを返す", async () => {
    const { client, paths } = respondWith(200, TaggedEntries.toJson(page));

    const result = await client.getEntriesWithTag(readingTag);

    expect(paths).toEqual([`/api/journal-entries/by-tag?tag=${encodeURIComponent("読書")}`]);
    expect(Result.isSuccess(result) && result.value.next).toEqual({ kind: "End" });
  });

  test("続きは before に前のページのいちばん古い時刻を渡す", async () => {
    const { client, paths } = respondWith(200, TaggedEntries.toJson(page));

    await client.getEntriesWithTag(readingTag, at(5));

    expect(paths).toEqual([
      `/api/journal-entries/by-tag?tag=${encodeURIComponent("読書")}&before=${encodeURIComponent(at(5).toISOString())}`,
    ]);
  });

  test("ログインしていなければ、UNAUTHENTICATED の Rejected を返す", async () => {
    const { client } = respondWith(401, { error: "UNAUTHENTICATED" });

    expect(await client.getEntriesWithTag(readingTag)).toEqual(
      Result.fail({ kind: "Rejected", code: "UNAUTHENTICATED" }),
    );
  });
});

describe("フェーズの進め方", () => {
  const mode = { ...AdvanceMode.default, FocusToJournal: "Manual" } as const;

  test("GET /api/settings/advance-mode を呼び、いまの進め方を返す", async () => {
    const { client, paths } = respondWith(200, mode);

    expect(await client.getAdvanceMode()).toEqual(Result.succeed(mode));
    expect(paths).toEqual(["/api/settings/advance-mode"]);
  });

  test("変えるときは4つの切り替わりの進め方を本文に入れて PUT する", async () => {
    const { client, paths, requests } = respondWith(200, mode);

    expect(await client.changeAdvanceMode(mode)).toEqual(Result.succeed(mode));
    expect(paths).toEqual(["/api/settings/advance-mode"]);
    expect(requests[0]).toMatchObject({ method: "PUT", body: JSON.stringify(mode) });
  });

  test("応答の進め方が自動・手動のどちらでもなければ Broken を返す", async () => {
    const { client } = respondWith(200, { ...mode, BreakToFocus: "Sometimes" });

    expect(await client.getAdvanceMode()).toEqual(Result.fail({ kind: "Broken" }));
  });
});

describe("ログイン切れの知らせ", () => {
  test("UNAUTHENTICATED の応答なら、失敗を返す前に onSignedOut を呼ぶ", async () => {
    const calls: Array<string> = [];
    const backend = createRemoteBackend({
      fetchApi: async () =>
        new Response(JSON.stringify({ error: "UNAUTHENTICATED" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      onSignedOut: () => calls.push("signedOut"),
    });

    const result = await backend.getTags();
    calls.push("returned");

    expect(result).toEqual(Result.fail({ kind: "Rejected", code: "UNAUTHENTICATED" }));
    expect(calls).toEqual(["signedOut", "returned"]);
  });

  test("ほかの失敗では onSignedOut を呼ばない", async () => {
    const onSignedOut = vi.fn<() => void>();
    const backend = createRemoteBackend({
      fetchApi: async () =>
        new Response(JSON.stringify({ error: "TAG_NOT_FOUND" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
      onSignedOut,
    });

    await backend.getTags();

    expect(onSignedOut).not.toHaveBeenCalled();
  });
});

describe("同期メッセージの購読", () => {
  test("差し替えた WebSocket に届いた同期メッセージを、検証して handlers に渡す", () => {
    const received: Array<unknown> = [];
    let deliver: (data: unknown) => void = () => undefined;
    let open: () => void = () => undefined;
    const openSocket: OpenSyncSocket = ({ onOpen, onMessage }) => {
      open = onOpen;
      deliver = onMessage;
      return { send: () => undefined, close: () => undefined };
    };
    const backend = createRemoteBackend({ openSocket, onSignedOut: () => undefined });
    const onConnected = vi.fn<() => void>();

    const subscription = backend.subscribe({ onConnected, onMessage: (m) => received.push(m) });
    open();
    const message: SyncMessage = {
      kind: "SessionChanged",
      snapshot: Session.snapshot(started, at(1), revision),
    };
    deliver(SyncMessage.serialize(message));

    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(received).toEqual([message]);
    subscription.close();
  });

  /** 開いた WebSocket を数えて閉じられるようにし、`/api/me` に `answer` で答える */
  const subscribeAnswering = (answer: () => Promise<Response>) => {
    const sockets: Array<{ open: () => void; close: (code: number) => void }> = [];
    const openSocket: OpenSyncSocket = ({ onOpen, onClose }) => {
      sockets.push({ open: onOpen, close: onClose });
      return { send: () => undefined, close: () => undefined };
    };
    const latest = () => {
      const socket = sockets.at(-1);
      if (socket === undefined) {
        throw new Error("まだ開いていない");
      }
      return socket;
    };
    const paths: Array<string> = [];
    const onSignedOut = vi.fn<() => void>();
    const backend = createRemoteBackend({
      fetchApi: async (path) => {
        paths.push(path);
        return answer();
      },
      openSocket,
      onSignedOut,
    });
    const subscription = backend.subscribe({ onConnected: () => undefined, onMessage: () => {} });
    return { sockets, latest, paths, onSignedOut, subscription };
  };

  const unauthenticated = async () => jsonResponse(401, { error: "UNAUTHENTICATED" });

  describe("同期の接続が断られたときの確認（Issue #170）", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    test("アカウントの削除で閉じられ、/api/me が 401 なら、ログインが切れたことを知らせ、もう繋ぎ直さない", async () => {
      const sync = subscribeAnswering(unauthenticated);
      sync.latest().open();

      sync.latest().close(ACCOUNT_DELETED_CLOSE_CODE);

      expect(sync.paths).toEqual(["/api/me"]);
      await vi.waitFor(() => expect(sync.onSignedOut).toHaveBeenCalledTimes(1));
      vi.advanceTimersByTime(60_000);
      expect(sync.sockets).toHaveLength(1);
    });

    test("繋がる前に切れ（ハンドシェイクで断られ）、/api/me が 401 なら、ログインが切れたことを知らせる", async () => {
      const sync = subscribeAnswering(unauthenticated);

      sync.latest().close(1006);

      expect(sync.paths).toEqual(["/api/me"]);
      await vi.waitFor(() => expect(sync.onSignedOut).toHaveBeenCalledTimes(1));
    });

    test("繋がったあとのふつうの切断では、/api/me を確かめずに繋ぎ直す", () => {
      const sync = subscribeAnswering(unauthenticated);
      sync.latest().open();

      sync.latest().close(1006);
      vi.advanceTimersByTime(1000);

      expect(sync.paths).toEqual([]);
      expect(sync.sockets).toHaveLength(2);
      sync.subscription.close();
    });
  });
});

describe("ログインが続いているかの確認（GET /api/me、Issue #170）", () => {
  test("401 なら、ログインが切れていた", async () => {
    expect(await checkSignedIn(unauthenticatedFetch)).toEqual({ kind: "SignedOut" });
  });

  test.each([
    ["ログインが続いている（200）", async () => jsonResponse(200, { user: { id: "u1" } })],
    [
      "サーバーの障害（503、本文が JSON でない）",
      async () => new Response("unavailable", { status: 503 }),
    ],
    ["ほかの理由で断られた（429）", async () => jsonResponse(429, { error: "RATE_LIMITED" })],
    [
      "通じない",
      async (): Promise<Response> => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])("%sなら、ログインが切れたとは言えない", async (_, fetchApi) => {
    expect(await checkSignedIn(fetchApi)).toEqual({ kind: "NotSignedOut" });
  });

  test("確かめるのは /api/me", async () => {
    const paths: Array<string> = [];

    await checkSignedIn(async (path) => {
      paths.push(path);
      return jsonResponse(200, { user: { id: "u1" } });
    });

    expect(paths).toEqual(["/api/me"]);
  });
});

describe("ToDo の機能フラグ（GET /api/me の features.tasks、ADR 0038）", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("features.tasks が真ならオン、偽ならオフ", async () => {
    const onSignedOut = vi.fn();
    const answering = (tasks: boolean) => async () =>
      jsonResponse(200, { user: { id: "u1" }, features: { tasks } });

    expect(await getTaskFlag({ fetchApi: answering(true), onSignedOut })).toEqual({ kind: "On" });
    expect(await getTaskFlag({ fetchApi: answering(false), onSignedOut })).toEqual({
      kind: "Off",
    });
  });

  test("読むのは /api/me", async () => {
    const paths: Array<string> = [];

    await getTaskFlag({
      fetchApi: async (path) => {
        paths.push(path);
        return jsonResponse(200, { user: { id: "u1" }, features: { tasks: true } });
      },
      onSignedOut: vi.fn(),
    });

    expect(paths).toEqual(["/api/me"]);
  });

  test.each([
    [
      "features のない応答（欄を足す前のサーバー）",
      async () => jsonResponse(200, { user: { id: "u1" } }),
    ],
    [
      "サーバーの障害（503、本文が JSON でない）",
      async () => new Response("unavailable", { status: 503 }),
    ],
    [
      "通じない",
      async (): Promise<Response> => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])("%sなら、オフとして ToDo を出さない", async (_, fetchApi) => {
    expect(await getTaskFlag({ fetchApi, onSignedOut: vi.fn() })).toEqual({ kind: "Off" });
  });

  test("上限の時間までに答えなければ、待つのをやめてオフとする", async () => {
    vi.useFakeTimers();
    // 中断されるまで答えない fetch。中断されたら、ブラウザの fetch と同じく失敗する
    const silent = async (_path: string, init?: RequestInit): Promise<Response> =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError")));
      });

    const flag = getTaskFlag({ fetchApi: silent, onSignedOut: vi.fn() });
    await vi.advanceTimersByTimeAsync(TASK_FLAG_REQUEST_TIMEOUT_MS);

    expect(await flag).toEqual({ kind: "Off" });
  });

  test("上限の時間の直前に答えれば、その答えを使う", async () => {
    vi.useFakeTimers();
    let answer: (response: Response) => void = () => undefined;
    const late = async (): Promise<Response> =>
      new Promise((resolve) => {
        answer = resolve;
      });

    const flag = getTaskFlag({ fetchApi: late, onSignedOut: vi.fn() });
    await vi.advanceTimersByTimeAsync(TASK_FLAG_REQUEST_TIMEOUT_MS - 1);
    answer(jsonResponse(200, { user: { id: "u1" }, features: { tasks: true } }));

    expect(await flag).toEqual({ kind: "On" });
  });

  test("ログインが切れていたら、オフとし、ログインが切れたと知らせる", async () => {
    const onSignedOut = vi.fn();

    expect(await getTaskFlag({ fetchApi: unauthenticatedFetch, onSignedOut })).toEqual({
      kind: "Off",
    });
    expect(onSignedOut).toHaveBeenCalledOnce();
  });
});

describe("取り込みの束の送信", () => {
  const sessionId = v.parse(SessionId.schema, "00000000-0000-4000-8000-0000000000aa");
  const batch: ImportBatch = {
    sessions: [
      {
        id: sessionId,
        events: [
          {
            kind: "Start",
            id: v.parse(SessionEventId.schema, "00000000-0000-4000-8000-0000000000ab"),
            at: at(0),
          },
        ],
        entries: [],
        endedAt: at(10),
        endedBy: "AutoEnd",
      },
    ],
    advanceModeChanges: [],
  };

  const importApiReplying = (response: () => Response) => {
    const requests: Array<Readonly<{ path: string; init: RequestInit | undefined }>> = [];
    const onSignedOut = vi.fn<() => void>();
    const api = createImportApi({
      fetchApi: async (path, init) => {
        requests.push({ path, init });
        return response();
      },
      onSignedOut,
    });
    return { api, requests, onSignedOut };
  };

  test("束を POST /api/imports に送り、セッションごとの結果を Result で返す", async () => {
    const receipt = { outcomes: [{ sessionId, kind: "Imported" }] } as const;
    const { api, requests } = importApiReplying(() => Response.json(receipt));

    expect(await api.sendBatch(batch)).toEqual(Result.succeed(receipt));
    expect(requests.map(({ path, init }) => [path, init?.method])).toEqual([
      ["/api/imports", "POST"],
    ]);
    const body: unknown = JSON.parse(v.parse(v.string(), requests[0]?.init?.body));
    expect(body).toEqual(JSON.parse(JSON.stringify(ImportBatch.toJson(batch))));
  });

  test("429 なら Retry-After の秒数とともに RateLimited を返す", async () => {
    const { api } = importApiReplying(
      () => new Response(null, { status: 429, headers: { "retry-after": "3" } }),
    );

    expect(await api.sendBatch(batch)).toEqual(
      Result.fail({ kind: "RateLimited", retryAfterMs: 3000 }),
    );
  });

  test("429 で Retry-After が読めなければ 10 秒待つ", async () => {
    const { api } = importApiReplying(() => new Response(null, { status: 429 }));

    expect(await api.sendBatch(batch)).toEqual(
      Result.fail({ kind: "RateLimited", retryAfterMs: 10_000 }),
    );
  });

  test("ログインが切れていれば UNAUTHENTICATED の Rejected を返し、ログインが切れたと知らせる", async () => {
    const { api, onSignedOut } = importApiReplying(() =>
      Response.json({ error: "UNAUTHENTICATED" }, { status: 401 }),
    );

    expect(await api.sendBatch(batch)).toEqual(
      Result.fail({ kind: "Rejected", code: "UNAUTHENTICATED" }),
    );
    expect(onSignedOut).toHaveBeenCalledTimes(1);
  });

  test("応答の形が違えば Broken を返す", async () => {
    const { api } = importApiReplying(() => Response.json({ outcomes: [{ kind: "Imported" }] }));

    expect(await api.sendBatch(batch)).toEqual(Result.fail({ kind: "Broken" }));
  });
});

describe("アカウントの削除", () => {
  /** サーバーと同じく本文を JSON にして返す fetch で、アカウントを削除する。呼ばれたパスとリクエストを記録する */
  const deleteWith = (status: number, body: unknown) => {
    const requests: Array<Readonly<{ path: string; init: RequestInit | undefined }>> = [];
    let signedOut = 0;
    const result = requestAccountDeletion({
      fetchApi: async (path, init) => {
        requests.push({ path, init });
        return new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      },
      onSignedOut: () => {
        signedOut += 1;
      },
    });
    return { result, requests, signedOut: () => signedOut };
  };

  test("DELETE /api/account を送り、消し終えたら成功を返す", async () => {
    const { result, requests } = deleteWith(200, { deleted: true });

    expect(await result).toEqual(Result.succeed({ deleted: true }));
    expect(requests).toEqual([{ path: "/api/account", init: { method: "DELETE" } }]);
  });

  test("応答が消し終えた形でなければ Broken を返す", async () => {
    expect(await deleteWith(200, {}).result).toEqual(Result.fail({ kind: "Broken" }));
    expect(await deleteWith(200, { deleted: false }).result).toEqual(
      Result.fail({ kind: "Broken" }),
    );
  });

  test("ログインが切れていたら、ログイン切れを知らせて UNAUTHENTICATED の Rejected を返す", async () => {
    const { result, signedOut } = deleteWith(401, { error: "UNAUTHENTICATED" });

    expect(await result).toEqual(Result.fail({ kind: "Rejected", code: "UNAUTHENTICATED" }));
    expect(signedOut()).toBe(1);
  });
});
