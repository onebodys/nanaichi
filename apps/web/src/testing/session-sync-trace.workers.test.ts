import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { Result } from "@praha/byethrow";
import {
  applyReceived,
  applySynced,
  initialLoading,
  type Loading,
} from "../client/snapshot-arrival.ts";
import { schemaResult } from "../domain/schema-result.ts";
import { type SessionSnapshot, SessionSnapshotJsonSchema } from "../domain/session.ts";
import { SyncMessage } from "../domain/sync-message.ts";
import {
  openSessionId,
  prepareDatabase,
  request,
  resetStorage,
  signInAs,
} from "../server/workers-test-harness.ts";

/**
 * 同期のモデル（formal/session-sync/SessionSync.tla）と実装が一致しているかを確かめるためのトレースを取る。
 *
 * 本物の UserDO（HTTP と同期の WebSocket）に、2つの画面として要求を送る。画面の側は、届いた
 * スナップショットの反映（client/snapshot-arrival.ts）を本物で動かす。React の配線（`use-session-timer.ts` が、いつ何を呼ぶか）はここで写している。
 *
 * どの応答・メッセージをいつ画面に渡すかはテストが決める。1手ごとにモデルのアクションの名前と、
 * そのときの値（UserDO が出したスナップショット、画面が見せているもの）を記録し、`task.meta` に残す。
 * `node formal/session-sync/check.mjs --trace` が JSON の報告から取り出して TLC に通す。
 *
 * server と client の両方を使うので、どちらにも属さない testing/ に置く。
 */

const STARTED_AT = Date.UTC(2100, 0, 1, 0, 0, 0);
const at = (ms: number) => vi.setSystemTime(STARTED_AT + ms);

const ORIGIN = "http://localhost:5173";
let cookie: string;
let userId: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(0);
  await prepareDatabase();
  const signedIn = await signInAs("me@example.com");
  cookie = signedIn.headers.get("cookie") ?? "";
  userId = signedIn.userId;
});

afterEach(async () => {
  vi.useRealTimers();
  await resetStorage();
});

type ScreenName = "s1" | "s2";

/** モデルの1手。使わない欄は空文字か 0 */
type Step = Readonly<{
  action: string;
  screen: ScreenName;
  result: string;
  cause: string;
  /**
   * UserDO が出したスナップショットのサーバーの時刻（ミリ秒）と、何番目の変更までを含むかと、変更の番号。
   * 変更の番号は行を変えるたびに進むので、モデルの `r` とは値が違う。`check.mjs` が大小の順だけを残す
   */
  ms: number;
  v: number;
  revision: number;
  /** 手のあとに画面が見せているもの */
  loading: string;
  shownMs: number;
  shownV: number;
  shownRevision: number;
}>;

/**
 * スナップショットが何番目の変更までを含むか（モデルの `v`）。このテストでは開始と操作しか送らず、
 * 終了もしないので、記録された操作イベントの数がそのまま変更の数になる
 */
const versionOf = (snapshot: SessionSnapshot): number => {
  switch (snapshot.kind) {
    case "NoSession":
      return 0;
    case "Session":
      return snapshot.session.events.length;
  }
};

const parseSnapshot = (body: unknown): SessionSnapshot =>
  Result.unwrap(schemaResult(SessionSnapshotJsonSchema)(body));

type LoadRequest = Readonly<{ cause: "Refresh" }>;
type LoadResponse = Readonly<{ request: LoadRequest; snapshot: SessionSnapshot }>;
type OpResponse =
  | Readonly<{ kind: "Ok"; snapshot: SessionSnapshot }>
  | Readonly<{ kind: "Rejected" }>;

/**
 * WebSocket に届いて、まだ画面に渡していない同期メッセージ。届いた順に取り出し、まだ届いていなければ届くまで待つ。
 *
 * `vi.waitFor`（`eventually`）で見に行くと、偽物の `Date` を使っている間は1回見に行くごとに時計が 50ms 進み
 * （`vi.waitFor` が `vi.advanceTimersByTime` を呼ぶ）、テストが決めたサーバーの時刻がずれる。マシンが混むほど
 * 見に行く回数が増え、待つ上限（10 秒）にも届きやすい（Issue #101）。そこで時間を区切って見に行かず、
 * 届いたことを受けて進める。届かないまま止まったときは、テストの時間の上限（`vitest.workers.config.ts`）が見つける
 */
const mailbox = () => {
  const arrived: Array<string> = [];
  const waiting: Array<(message: string) => void> = [];
  return {
    deliver: (message: string) => {
      const take = waiting.shift();
      if (take === undefined) {
        arrived.push(message);
      } else {
        take(message);
      }
    },
    take: (): Promise<string> => {
      const message = arrived.shift();
      return message === undefined
        ? new Promise((resolve) => waiting.push(resolve))
        : Promise.resolve(message);
    },
    /** 届いていて、まだ渡していないものを捨てる */
    discard: () => {
      arrived.splice(0);
    },
  };
};

type Screen = {
  readonly name: ScreenName;
  loading: Loading;
  readonly inbox: ReturnType<typeof mailbox>;
  socket: WebSocket | undefined;
};

/** トレースを記録しながら、画面と UserDO を1手ずつ動かす */
const recorder = () => {
  const steps: Array<Step> = [];
  const record = (step: Partial<Step> & Pick<Step, "action" | "screen">, screen?: Screen) => {
    const shown = screen?.loading.kind === "Loaded" ? screen.loading.received.snapshot : undefined;
    steps.push({
      result: "",
      cause: "",
      ms: 0,
      v: 0,
      revision: 0,
      loading: screen?.loading.kind ?? "",
      shownMs: shown?.serverTime.getTime() ?? 0,
      shownV: shown === undefined ? 0 : versionOf(shown),
      shownRevision: shown?.revision ?? 0,
      ...step,
    });
  };

  /** 画面を開く。モデルの初期状態と同じく、読み込みを1つ送り、同期の WebSocket を開き始める */
  const mount = (name: ScreenName): [Screen, LoadRequest] => {
    const screen: Screen = { name, loading: initialLoading, inbox: mailbox(), socket: undefined };
    return [screen, { cause: "Refresh" }];
  };

  const serveLoad = async (screen: Screen, req: LoadRequest): Promise<LoadResponse> => {
    const res = await request("/api/session/current", { headers: { cookie } });
    expect(res.status).toBe(200);
    const snapshot = parseSnapshot(await res.json());
    record({
      action: "ServeLoad",
      screen: screen.name,
      cause: req.cause,
      ms: snapshot.serverTime.getTime(),
      v: versionOf(snapshot),
      revision: snapshot.revision,
    });
    return { request: req, snapshot };
  };

  /** use-session-timer.ts の load の後半 */
  const receiveLoad = (screen: Screen, res: LoadResponse) => {
    screen.loading = applyReceived(screen.loading, {
      snapshot: res.snapshot,
      offset: { serverAheadMs: 0 },
    });
    record({ action: "ReceiveLoad", screen: screen.name, cause: res.request.cause }, screen);
  };

  /** use-session-timer.ts の send の前半（pending にする） */
  const operate = (screen: Screen) => {
    record({ action: "Operate", screen: screen.name }, screen);
  };

  const serveOp = async (screen: Screen, body: object): Promise<OpResponse> => {
    const operation = "kind" in body;
    const res = await request(operation ? "/api/session/commands" : "/api/session", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        id: crypto.randomUUID(),
        ...body,
        ...(operation ? { session: await openSessionId(userId) } : {}),
      }),
    });
    if (!res.ok) {
      record({ action: "ServeOp", screen: screen.name, result: "Rejected" });
      return { kind: "Rejected" };
    }
    const snapshot = parseSnapshot(await res.json());
    record({
      action: "ServeOp",
      screen: screen.name,
      result: "Ok",
      ms: snapshot.serverTime.getTime(),
      v: versionOf(snapshot),
      revision: snapshot.revision,
    });
    return { kind: "Ok", snapshot };
  };

  /** use-session-timer.ts の send の後半（成功なら反映） */
  const receiveOp = (screen: Screen, res: OpResponse) => {
    if (res.kind === "Ok") {
      screen.loading = applyReceived(screen.loading, {
        snapshot: res.snapshot,
        offset: { serverAheadMs: 0 },
      });
    }
    record({ action: "ReceiveOp", screen: screen.name, result: res.kind }, screen);
  };

  /** `GET /api/ws`。UserDO が受け入れたら、これより後の同期メッセージがこの接続に届く */
  const accept = async (screen: Screen) => {
    const res = await request("/api/ws", {
      headers: { cookie, upgrade: "websocket", origin: ORIGIN },
    });
    expect(res.status).toBe(101);
    const ws = res.webSocket;
    if (ws === null) {
      throw new Error("WebSocket が返ってこなかった");
    }
    ws.accept();
    ws.addEventListener("message", (event) => {
      if (screen.socket === ws && typeof event.data === "string") {
        screen.inbox.deliver(event.data);
      }
    });
    screen.socket = ws;
    record({ action: "Accept", screen: screen.name });
  };

  /** sync-connection.ts の onOpen → use-sync.ts の onConnected → timer.refresh() */
  const opened = (screen: Screen): LoadRequest => {
    const req: LoadRequest = { cause: "Refresh" };
    record({ action: "Opened", screen: screen.name });
    return req;
  };

  /** use-sync.ts の deliver → timer.receive */
  const receiveSync = async (screen: Screen) => {
    const message = SyncMessage.deserialize(await screen.inbox.take());
    if (message?.kind !== "SessionChanged") {
      throw new Error(`SessionChanged ではないメッセージが届いた: ${message?.kind ?? "読めない"}`);
    }
    screen.loading = applySynced(screen.loading, message.snapshot);
    record({ action: "ReceiveSync", screen: screen.name }, screen);
  };

  /** WebSocket が切れる。届いていないメッセージは捨てる */
  const disconnect = (screen: Screen) => {
    screen.socket?.close();
    screen.socket = undefined;
    screen.inbox.discard();
    record({ action: "Disconnect", screen: screen.name });
  };

  const reconnect = (screen: Screen) => record({ action: "Reconnect", screen: screen.name });

  return {
    steps,
    mount,
    serveLoad,
    receiveLoad,
    operate,
    serveOp,
    receiveOp,
    accept,
    opened,
    receiveSync,
    disconnect,
    reconnect,
  };
};

const shownVersion = (screen: Screen) =>
  screen.loading.kind === "Loaded" ? versionOf(screen.loading.received.snapshot) : undefined;

describe("同期のトレース（formal/session-sync で TLC に通す）", () => {
  test("2つの画面で開始と一時停止が HTTP と同期メッセージの両方で届き、切れた画面は繋ぎ直して追いつく", async ({
    task,
  }) => {
    const r = recorder();
    const [s1, s1Mount] = r.mount("s1");
    const [s2, s2Mount] = r.mount("s2");
    await r.accept(s1);
    await r.accept(s2);
    const s1Refresh = r.opened(s1);
    const s2Refresh = r.opened(s2);
    at(1);
    const s1MountRes = await r.serveLoad(s1, s1Mount);
    at(2);
    const s2MountRes = await r.serveLoad(s2, s2Mount);
    r.receiveLoad(s1, s1MountRes);
    r.receiveLoad(s2, s2MountRes);
    at(3);
    const s1RefreshRes = await r.serveLoad(s1, s1Refresh);
    at(4);
    const s2RefreshRes = await r.serveLoad(s2, s2Refresh);
    r.receiveLoad(s2, s2RefreshRes);
    r.receiveLoad(s1, s1RefreshRes);

    // 開始: 開始した画面には同期メッセージが応答より先に届く
    r.operate(s1);
    at(10);
    const started = await r.serveOp(s1, {});
    await r.receiveSync(s2);
    await r.receiveSync(s1);
    r.receiveOp(s1, started);

    // 一時停止: 応答が先、同じ変更の同期メッセージがあとから届く
    r.operate(s2);
    at(20);
    const paused = await r.serveOp(s2, { kind: "Pause" });
    r.receiveOp(s2, paused);
    await r.receiveSync(s1);
    await r.receiveSync(s2);

    // s1 が切れている間の再開は届かない。繋ぎ直して読み込み直すと追いつく
    r.disconnect(s1);
    r.operate(s2);
    at(30);
    const resumed = await r.serveOp(s2, { kind: "Resume" });
    r.receiveOp(s2, resumed);
    r.reconnect(s1);
    await r.accept(s1);
    const s1Again = r.opened(s1);
    at(40);
    r.receiveLoad(s1, await r.serveLoad(s1, s1Again));
    await r.receiveSync(s2);

    expect(shownVersion(s1)).toBe(3);
    expect(shownVersion(s2)).toBe(3);
    Object.assign(task.meta, { sessionSyncTrace: r.steps });
  });

  test("別の画面の開始と同じミリ秒に処理された読み込みが同期メッセージより後に届いても、変更の番号が古いので捨てられ、画面は開始の前に戻らない", async ({
    task,
  }) => {
    const r = recorder();
    const [s1, s1Mount] = r.mount("s1");
    const [s2, s2Mount] = r.mount("s2");
    at(1);
    r.receiveLoad(s1, await r.serveLoad(s1, s1Mount));
    at(2);
    r.receiveLoad(s2, await r.serveLoad(s2, s2Mount));
    await r.accept(s2);

    r.operate(s1);
    const s2Refresh = r.opened(s2);
    // Workers の時計は I/O まで進まないので、同時に届いた2つの要求は同じミリ秒に処理されうる
    at(10);
    const refreshed = await r.serveLoad(s2, s2Refresh);
    const started = await r.serveOp(s1, {});
    await r.receiveSync(s2);
    const afterSync = shownVersion(s2);
    r.receiveLoad(s2, refreshed);
    r.receiveOp(s1, started);

    // 読み込みと開始は同じサーバーの時刻だが、変更の番号は開始のほうが大きい（#51、ADR 0030）
    if (started.kind !== "Ok") {
      throw new Error("開始が断られた");
    }
    expect(refreshed.snapshot.serverTime).toEqual(started.snapshot.serverTime);
    expect(refreshed.snapshot.revision).toBeLessThan(started.snapshot.revision);
    expect(afterSync).toBe(1);
    expect(shownVersion(s2)).toBe(1);
    expect(shownVersion(s1)).toBe(1);
    Object.assign(task.meta, { sessionSyncTrace: r.steps });
  });

  test("読み込み中に届いた開始の同期メッセージは読み込めるまで待たされ、変更より前の読み込みが届いても画面は開始を見せる", async ({
    task,
  }) => {
    const r = recorder();
    const [s1, s1Mount] = r.mount("s1");
    const [s2, s2Mount] = r.mount("s2");
    await r.accept(s2);
    const s2Refresh = r.opened(s2);
    at(1);
    r.receiveLoad(s1, await r.serveLoad(s1, s1Mount));
    at(2);
    const s2MountRes = await r.serveLoad(s2, s2Mount);
    at(3);
    const s2RefreshRes = await r.serveLoad(s2, s2Refresh);

    r.operate(s1);
    at(10);
    const started = await r.serveOp(s1, {});
    r.receiveOp(s1, started);
    await r.receiveSync(s2);
    r.receiveLoad(s2, s2MountRes);
    r.receiveLoad(s2, s2RefreshRes);

    // 待たせた開始の同期メッセージのほうが、変更より前の読み込みより新しい（Issue #52）
    expect(shownVersion(s1)).toBe(1);
    expect(shownVersion(s2)).toBe(1);
    Object.assign(task.meta, { sessionSyncTrace: r.steps });
  });

  test("自分の開始の応答を待つ間に繋がって読み込み直すと、その間の別の画面の一時停止を同期メッセージで受け取れていなくても、読み込みで一時停止まで追いつく", async ({
    task,
  }) => {
    const r = recorder();
    const [s1, s1Mount] = r.mount("s1");
    const [s2, s2Mount] = r.mount("s2");
    at(1);
    r.receiveLoad(s1, await r.serveLoad(s1, s1Mount));
    at(2);
    r.receiveLoad(s2, await r.serveLoad(s2, s2Mount));

    // どちらの同期の WebSocket もまだ受け入れられていないので、同期メッセージは誰にも届かない
    r.operate(s1);
    at(10);
    const started = await r.serveOp(s1, {});
    r.operate(s2);
    at(20);
    const paused = await r.serveOp(s2, { kind: "Pause" });

    // s1 の開始はまだ応答待ち。繋がって読み込み直した応答（一時停止まで）が、開始の応答より先に届く
    await r.accept(s1);
    const s1Refresh = r.opened(s1);
    at(30);
    r.receiveLoad(s1, await r.serveLoad(s1, s1Refresh));
    const afterLoad = shownVersion(s1);
    r.receiveOp(s1, started);
    r.receiveOp(s2, paused);

    // 操作と重なった読み込みも変更の番号で比べるので、捨てずに使い、あとから届いた開始の応答のほうを捨てる（#54）
    expect(afterLoad).toBe(2);
    expect(shownVersion(s1)).toBe(2);
    expect(shownVersion(s2)).toBe(2);
    Object.assign(task.meta, { sessionSyncTrace: r.steps });
  });
});
