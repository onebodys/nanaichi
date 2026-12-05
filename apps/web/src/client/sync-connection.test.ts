import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import * as v from "valibot";
import { SessionEventId } from "../domain/session-event.ts";
import { Revision, Session, SessionId } from "../domain/session.ts";
import { ACCOUNT_DELETED_CLOSE_CODE } from "../domain/deleted-account.ts";
import { SyncMessage } from "../domain/sync-message.ts";
import {
  connectSync,
  type OpenSyncSocket,
  type SignInCheck,
  type SignInWatch,
} from "./sync-connection.ts";

const revision = v.parse(Revision.schema, 1);

const at = (minutes: number) => new Date(Date.UTC(2026, 9, 17, 0, minutes, 0));
const started = Session.start(
  v.parse(SessionId.schema, "00000000-0000-4000-8000-000000000000"),
  v.parse(SessionEventId.schema, "00000000-0000-4000-8000-000000000001"),
  at(0),
  [],
);
const sessionChanged: SyncMessage = {
  kind: "SessionChanged",
  snapshot: Session.snapshot(started, at(1), revision),
};

/** サーバーの代わりに、開かれた WebSocket を記録し、テストからイベントを起こせるようにする */
const fakeServer = () => {
  const sockets: Array<{
    open: () => void;
    receive: (data: unknown) => void;
    /** 閉じられる。`code` を省くと、ブラウザがふつうの切断に付ける 1006 */
    drop: (code?: number) => void;
    sent: Array<string>;
    closed: boolean;
  }> = [];
  const openSocket: OpenSyncSocket = ({ onOpen, onMessage, onClose }) => {
    const socket = {
      open: onOpen,
      receive: onMessage,
      drop: (code = 1006) => onClose(code),
      sent: new Array<string>(),
      closed: false,
    };
    sockets.push(socket);
    return {
      send: (data) => socket.sent.push(data),
      close: () => {
        socket.closed = true;
      },
    };
  };
  const latest = () => {
    const socket = sockets.at(-1);
    if (socket === undefined) {
      throw new Error("まだ開いていない");
    }
    return socket;
  };
  return { sockets, latest, openSocket };
};

/** ログインが続いている（確かめても切れていない） */
const stillSignedIn: SignInWatch = {
  check: async () => ({ kind: "NotSignedOut" }),
  onSignedOut: () => undefined,
};

const handlers = () => ({ onConnected: vi.fn<() => void>(), onMessage: vi.fn() });

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("接続", () => {
  test("繋がったら読み込み直すよう知らせる", () => {
    const server = fakeServer();
    const on = handlers();
    connectSync(on, server.openSocket, stillSignedIn);

    expect(on.onConnected).not.toHaveBeenCalled();
    server.latest().open();

    expect(on.onConnected).toHaveBeenCalledTimes(1);
  });

  test("届いた同期メッセージを検証して渡す", () => {
    const server = fakeServer();
    const on = handlers();
    connectSync(on, server.openSocket, stillSignedIn);
    server.latest().open();

    server.latest().receive(SyncMessage.serialize(sessionChanged));

    expect(on.onMessage).toHaveBeenCalledWith(sessionChanged);
  });

  test.each([
    ["JSON でないもの", "not json"],
    ["スキーマに合わないもの", JSON.stringify({ kind: "Unknown" })],
    ["文字列でないもの", new ArrayBuffer(1)],
  ])("%s は捨てる", (_, data) => {
    const server = fakeServer();
    const on = handlers();
    connectSync(on, server.openSocket, stillSignedIn);
    server.latest().open();

    server.latest().receive(data);

    expect(on.onMessage).not.toHaveBeenCalled();
  });
});

describe("切断と繋ぎ直し", () => {
  test("切れたら1秒後に繋ぎ直し、繋がったらまた読み込み直すよう知らせる", () => {
    const server = fakeServer();
    const on = handlers();
    connectSync(on, server.openSocket, stillSignedIn);
    server.latest().open();

    server.latest().drop();
    vi.advanceTimersByTime(999);
    expect(server.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(server.sockets).toHaveLength(2);
    server.latest().open();

    expect(on.onConnected).toHaveBeenCalledTimes(2);
  });

  test("繋がらないまま失敗が続くと、間隔を倍にしながら最大30秒まで延ばす", () => {
    const server = fakeServer();
    connectSync(handlers(), server.openSocket, stillSignedIn);
    const waited: Array<number> = [];

    for (let i = 0; i < 7; i++) {
      const before = server.sockets.length;
      server.latest().drop();
      let ms = 0;
      while (server.sockets.length === before) {
        vi.advanceTimersByTime(1000);
        ms += 1000;
      }
      waited.push(ms);
    }

    expect(waited).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
  });

  test("繋がったら、次に切れたときの間隔は1秒に戻る", () => {
    const server = fakeServer();
    connectSync(handlers(), server.openSocket, stillSignedIn);
    server.latest().drop();
    vi.advanceTimersByTime(1000);
    server.latest().drop();
    vi.advanceTimersByTime(2000);
    server.latest().open();

    server.latest().drop();
    vi.advanceTimersByTime(1000);

    expect(server.sockets).toHaveLength(4);
  });

  test("25秒ごとに ping を送り、10秒以内に pong が返らなければ切って繋ぎ直す", () => {
    const server = fakeServer();
    connectSync(handlers(), server.openSocket, stillSignedIn);
    const first = server.latest();
    first.open();

    vi.advanceTimersByTime(25_000);
    expect(first.sent).toEqual(["ping"]);
    first.receive("pong");
    vi.advanceTimersByTime(25_000);
    expect(first.sent).toEqual(["ping", "ping"]);
    vi.advanceTimersByTime(10_000);

    expect(first.closed).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(server.sockets).toHaveLength(2);
  });

  test("捨てた接続から遅れて届いたメッセージや切断は無視する", () => {
    const server = fakeServer();
    const on = handlers();
    connectSync(on, server.openSocket, stillSignedIn);
    const first = server.latest();
    first.open();
    vi.advanceTimersByTime(35_000);

    first.receive(SyncMessage.serialize(sessionChanged));
    first.drop();
    vi.advanceTimersByTime(1000);

    expect(on.onMessage).not.toHaveBeenCalled();
    expect(server.sockets).toHaveLength(2);
  });
});

describe("ログインが続いているかの確認（Issue #170）", () => {
  /** 確かめの結果をテストが返せるようにする。`answer` は、いちばん古い答えていない確かめに答える */
  const connect = () => {
    const server = fakeServer();
    const pending: Array<(result: SignInCheck) => void> = [];
    const check = vi.fn(
      () =>
        new Promise<SignInCheck>((resolve) => {
          pending.push(resolve);
        }),
    );
    const onSignedOut = vi.fn<() => void>();
    const connection = connectSync(handlers(), server.openSocket, { check, onSignedOut });
    const answer = async (result: SignInCheck) => {
      const resolve = pending.shift();
      if (resolve === undefined) {
        throw new Error("確かめていない");
      }
      resolve(result);
      // 答えを受け取った続き（`connectSync` の中の `await` のあと）は、これより先に積まれている
      await Promise.resolve();
    };
    return { server, check, onSignedOut, connection, answer };
  };

  test("アカウントの削除で閉じられたら、繋ぎ直しを待ちながら、ログインが続いているかを確かめる", () => {
    const { server, check } = connect();
    server.latest().open();

    server.latest().drop(ACCOUNT_DELETED_CLOSE_CODE);

    expect(check).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(server.sockets).toHaveLength(2);
  });

  test("ログインが切れていたら、繋ぎ直しをやめてログインが切れたことを知らせる", async () => {
    const { server, onSignedOut, answer } = connect();
    server.latest().open();
    server.latest().drop(ACCOUNT_DELETED_CLOSE_CODE);

    await answer({ kind: "SignedOut" });

    expect(onSignedOut).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(server.sockets).toHaveLength(1);
  });

  test("削除の途中でまだログインが続いていれば、繋ぎ直し、次に断られたときに切れていればやめる", async () => {
    const { server, check, onSignedOut, answer } = connect();
    server.latest().open();
    server.latest().drop(ACCOUNT_DELETED_CLOSE_CODE);
    await answer({ kind: "NotSignedOut" });
    expect(onSignedOut).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    server.latest().drop();
    expect(check).toHaveBeenCalledTimes(2);
    await answer({ kind: "SignedOut" });

    expect(onSignedOut).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(server.sockets).toHaveLength(2);
  });

  test("繋がる前に切れたら（ハンドシェイクで断られたら）、繋ぎ直すたびに確かめる", async () => {
    const { server, check, answer } = connect();

    server.latest().drop();
    await answer({ kind: "NotSignedOut" });
    vi.advanceTimersByTime(1000);
    server.latest().drop();

    expect(check).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(2000);
    expect(server.sockets).toHaveLength(3);
  });

  test("確かめている間にまた断られても、重ねて確かめない", () => {
    const { server, check, connection } = connect();
    server.latest().drop();

    connection.check();
    server.latest().drop();

    expect(check).toHaveBeenCalledTimes(1);
  });

  test("画面に戻ってきて繋ぎ直し、また断られたときも確かめる", async () => {
    const { server, check, connection, answer } = connect();
    server.latest().drop();
    await answer({ kind: "NotSignedOut" });

    connection.check();
    server.latest().drop();

    expect(check).toHaveBeenCalledTimes(2);
  });

  test("確かめている間に閉じたら、あとから切れていたと分かっても知らせない", async () => {
    const { server, onSignedOut, connection, answer } = connect();
    server.latest().drop(ACCOUNT_DELETED_CLOSE_CODE);

    connection.close();
    await answer({ kind: "SignedOut" });

    expect(onSignedOut).not.toHaveBeenCalled();
  });

  test.each([
    ["ネットワークが切れた", 1006],
    ["デプロイで切れた", 1001],
    ["サーバーがふつうに閉じた", 1000],
  ])("繋がったあと%s（%i）なら、確かめずに繋ぎ直す", (_, code) => {
    const { server, check } = connect();
    server.latest().open();

    server.latest().drop(code);
    vi.advanceTimersByTime(1000);

    expect(check).not.toHaveBeenCalled();
    expect(server.sockets).toHaveLength(2);
  });

  test("pong が返らずに切ったときは確かめない", () => {
    const { server, check } = connect();
    server.latest().open();

    vi.advanceTimersByTime(35_000);

    expect(server.latest().closed).toBe(true);
    expect(check).not.toHaveBeenCalled();
  });

  test("捨てた接続から遅れてアカウントの削除の閉じるコードが届いても、確かめない", () => {
    const { server, check } = connect();
    const first = server.latest();
    first.open();
    vi.advanceTimersByTime(35_000);

    first.drop(ACCOUNT_DELETED_CLOSE_CODE);

    expect(check).not.toHaveBeenCalled();
  });

  test("閉じた接続に遅れてアカウントの削除の閉じるコードが届いても、確かめない", () => {
    const { server, check, connection } = connect();
    server.latest().open();
    connection.close();

    server.latest().drop(ACCOUNT_DELETED_CLOSE_CODE);

    expect(check).not.toHaveBeenCalled();
  });
});

describe("画面に戻ってきたときの確認", () => {
  test("繋ぎ直しを待っている間なら、待たずにすぐ繋ぎ直す", () => {
    const server = fakeServer();
    const connection = connectSync(handlers(), server.openSocket, stillSignedIn);
    server.latest().drop();

    connection.check();

    expect(server.sockets).toHaveLength(2);
    vi.advanceTimersByTime(30_000);
    expect(server.sockets).toHaveLength(2);
  });

  test("繋がっているなら ping を送って確かめる", () => {
    const server = fakeServer();
    const connection = connectSync(handlers(), server.openSocket, stillSignedIn);
    server.latest().open();

    connection.check();

    expect(server.latest().sent).toEqual(["ping"]);
  });
});

describe("閉じる", () => {
  test("閉じたら接続を閉じ、もう繋ぎ直さない", () => {
    const server = fakeServer();
    const connection = connectSync(handlers(), server.openSocket, stillSignedIn);
    server.latest().open();

    connection.close();
    server.latest().drop();
    vi.advanceTimersByTime(60_000);

    expect(server.latest().closed).toBe(true);
    expect(server.sockets).toHaveLength(1);
  });

  test("繋ぎ直しを待っている間に閉じたら、もう繋ぎ直さない", () => {
    const server = fakeServer();
    const connection = connectSync(handlers(), server.openSocket, stillSignedIn);
    server.latest().drop();

    connection.close();
    vi.advanceTimersByTime(60_000);

    expect(server.sockets).toHaveLength(1);
  });
});
