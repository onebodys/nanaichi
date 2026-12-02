/// <reference lib="dom" />
// 時計の差し替えはページの中で動くので、ブラウザの型（DOM）を使う
import type { Browser } from "@e2e-dev/web";

/**
 * ページの時計（`Date.now`）を進められるようにする初期化スクリプト（docs/E2E.md「時間の経過・音・通知のテスト」）。
 * `browser.addInitScript(installPageClock)` で入れ、`advanceClock` で進める。
 *
 * 画面は API の往復の前後で読んだ `Date.now()` の中間で時計のずれを測る（ClockOffset.measure）。
 * 往復の途中で時計を進めると、進めた分の半分だけずれを誤って測り、フェーズが進まない。
 * また同期の WebSocket が繋がると画面はスナップショットを読み込み直し、そこで測り直したずれが
 * 進めた分を打ち消す。そのため時計は「同期の WebSocket が繋がっていて、通信の途中でない」ときにだけ進める。
 */
export const installPageClock = () => {
  // 同じグループのテストでは初期化スクリプトが積み重なるので、2回目は何もしない
  if ("__advanceClock" in window) {
    return;
  }

  // 通信の途中か・同期の WebSocket が開いたかが変わるたびに、落ち着くのを待っているものへ知らせる
  const waiting = new Set<() => void>();
  const changed = () => {
    for (const wake of waiting) {
      wake();
    }
    waiting.clear();
  };
  const nextChange = () => new Promise<void>((resolve) => waiting.add(resolve));

  // 通信の途中かを数える。画面は応答の本文を読み終えてから時刻を読む（ClockOffset.measure）ので、
  // 本文が届き終わるまでを通信の途中とする。本文は写し（clone）で読み、画面が読む分には触らない
  let inFlight = 0;
  const realFetch = window.fetch.bind(window);
  window.fetch = (...args) => {
    inFlight += 1;
    const response = realFetch(...args);
    void response
      .then((res) => res.clone().arrayBuffer())
      .catch(() => undefined)
      .finally(() => {
        inFlight -= 1;
        changed();
      });
    return response;
  };

  // 開いている同期の WebSocket（`/api/ws`）を数える。開発サーバーの HMR の接続は数えない
  let openSockets = 0;
  class CountingWebSocket extends WebSocket {
    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      super(...args);
      if (new URL(this.url).pathname !== "/api/ws") {
        return;
      }
      let opened = false;
      this.addEventListener("open", () => {
        opened = true;
        openSockets += 1;
        changed();
      });
      this.addEventListener("close", () => {
        if (opened) {
          openSockets -= 1;
        }
      });
    }
  }
  Object.assign(window, { WebSocket: CountingWebSocket });

  // `Date` そのものを差し替えるとログインの判定まで巻き込むので、`now` だけにする
  const realNow = Date.now.bind(Date);
  let shift = 0;
  Date.now = () => realNow() + shift;

  /**
   * 画面がやることを終えて手が空くのを待つ。繋がった画面は、開いた知らせを受けたその場で読み込みを始め、
   * 届いた応答の後始末（時刻を読む・描画する・描画のあとの effect で読み込む）も手が空く前に終える。
   * MessageChannel で決まった数のタスクを譲る形にしないのは、描画から effect、読み込みまでが何タスクに
   * 分かれるかが React しだいで、譲る数が足りないと読み込みが始まる前に進めてしまうから。
   * 混んだマシンや見えていないタブでは手が空く時間がなかなか来ないので、`timeout` で待つ上限を決める。
   * 上限で起きても、落ち着いていなければ（`settled`）進めない
   */
  const idle = () =>
    new Promise<void>((resolve) => requestIdleCallback(() => resolve(), { timeout: 1000 }));
  const settled = (needsSocket: boolean) => (!needsSocket || openSockets > 0) && inFlight === 0;
  Object.assign(window, {
    __advanceClock: async (ms: number, needsSocket: boolean) => {
      // 時間を区切って見に行かず、通信か接続が変わるのを待って見直す（Issue #132）
      await idle();
      while (!settled(needsSocket)) {
        await nextChange();
        await idle();
      }
      shift += ms;
    },
  });
};

/**
 * ページの時計を `minutes` 分進める。同期の WebSocket が繋がり、通信が落ち着くのを待ってから進める。
 * この端末の記録先には同期の WebSocket がない（ADR 0019）ので、その画面では `{ socket: false }` を渡し、通信が落ち着くのだけを待つ
 */
export const advanceClock = (
  browser: Browser,
  minutes: number,
  { socket }: Readonly<{ socket: boolean }> = { socket: true },
) =>
  browser.evaluate<null>(`window.__advanceClock(${minutes * 60_000}, ${socket}).then(() => null)`);
