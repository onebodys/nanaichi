import { readdir, readFile } from "node:fs/promises";
import { convertV4MiniflareOptions, type DispatchFetch, Miniflare, Request } from "miniflare";
import { app } from "./app.ts";
import { createTestAuth } from "./test-auth.ts";

/**
 * 認証が絡む API を、Cloudflare や Google に繋がずにローカルで検証するためのテスト用の土台。
 *
 * - DB は miniflare の D1 を Node 上で動かし、本番と同じ `migrations/` を当てる
 *   （本物の D1 と同じ実装なので、SQL の方言の違いを気にしなくてよい）
 * - ログインは Google を通さず、Better Auth 公式の `testUtils` でユーザーとセッションを作る
 *   （`test-auth.ts`）
 */

const SECRET = "test-secret-value-that-is-long-enough";

/** アプリが許可しているホスト（`base-url.ts`）。ここ以外からのリクエストは 400 になる */
const ORIGIN = "http://localhost:5173";

// Worker 用の型（worker-configuration.d.ts）の URL は Node の URL と別物なので、パスは文字列で扱う
const MIGRATIONS_DIR = `${import.meta.dirname}/../../migrations`;

/**
 * workerd がもう閉じた keep-alive の接続に要求を書き込み、断られたか（Issue #102）。
 *
 * miniflare は Node から workerd への要求（D1 の呼び出しなど）を undici の Pool で送り、使い終わった
 * 接続を keep-alive で残す。workerd は 5 秒使われなかった接続を閉じるので、miniflare は 1 秒で
 * 自分から閉じるタイマーを掛けている。ところが CPU を取り合う高負荷では Node の処理が 5 秒以上
 * 進まないことがあり、そのタイマーより先に次の要求が同じ接続に書き込まれる。workerd は閉じた接続の
 * 要求を読まずに RST を返し、undici は `fetch failed`（cause が ECONNRESET。FIN を先に読めば
 * UND_ERR_SOCKET）で失敗する。
 */
const isStaleConnection = (error: unknown): boolean => {
  if (!(error instanceof TypeError) || !(error.cause instanceof Error)) {
    return false;
  }
  const code: unknown = Reflect.get(error.cause, "code");
  return code === "ECONNRESET" || code === "UND_ERR_SOCKET";
};

/**
 * 閉じた接続で断られた要求を、1度だけ送り直す。
 *
 * 断られた要求は workerd が読んでいないので、送り直しても D1 の書き込みが2回にはならない。
 * workerd が落ちた・止めたなど本当に通じないときは送り直しも失敗し、テストはそのエラーで落ちる。
 * 接続の使い回しを止める設定は miniflare になく（Pool は内部で作られ、fetch は `Connection: close` を
 * 送らない）、送り直すほかに手がない。
 */
export const retryOnStaleConnection =
  (dispatchFetch: DispatchFetch, onDispatch: () => void): DispatchFetch =>
  async (input, init) => {
    onDispatch();
    // 本文は1度しか読めないので、送り直す分を先に複製しておく
    const request = new Request(input, init);
    try {
      return await dispatchFetch(request.clone());
    } catch (error) {
      if (!isStaleConnection(error)) {
        throw error;
      }
      return dispatchFetch(request);
    }
  };

/** `migrations/*.sql` をファイル名の順に当てる。`wrangler d1 migrations apply` と同じ順序 */
const applyMigrations = async (db: D1Database): Promise<void> => {
  const files = (await readdir(MIGRATIONS_DIR)).filter((file) => file.endsWith(".sql")).toSorted();

  for (const file of files) {
    const sql = await readFile(`${MIGRATIONS_DIR}/${file}`, "utf8");
    const statements = sql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n")
      .split(";")
      .map((statement) => statement.trim())
      .filter((statement) => statement !== "");
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
};

export type AuthHarness = Readonly<{
  /**
   * 指定したメールアドレスのユーザーを作り、ログイン済みのセッションの cookie を返す。
   * 許可リストの照合（ユーザー作成時のガード）は通らないので、「あとから許可リストから
   * 外れたユーザー」も作れる。
   */
  signInAs: (email: string) => Promise<Headers>;
  /** アプリに対してリクエストする */
  request: (path: string, init?: RequestInit) => Promise<Response>;
  /** 開発サーバー以外のホスト（本番など）からとして、アプリに対してリクエストする */
  requestFrom: (origin: string, path: string, init?: RequestInit) => Promise<Response>;
  /** アプリがつないでいる D1。Better Auth が置いた行を読むのに使う */
  database: D1Database;
  /** miniflare を止める。`afterEach` などで必ず呼ぶ */
  dispose: () => Promise<void>;
}>;

/**
 * 空の D1 を用意し、許可リストが `allowedEmails` のアプリを動かす。
 * テストごとに作れば、テスト同士でユーザーやセッションが混ざらない。
 * `bindings` で、テスト用のログイン（`TEST_SIGN_IN`）や Apple のログインの secret（`APPLE_*`）を足せる。
 * 足さなければ、Apple を設定していない環境になる。
 */
export const startAuthHarness = async (
  allowedEmails: string,
  bindings: Readonly<
    Pick<
      Partial<Env>,
      "TEST_SIGN_IN" | "APPLE_CLIENT_ID" | "APPLE_TEAM_ID" | "APPLE_KEY_ID" | "APPLE_PRIVATE_KEY"
    >
  > = {},
): Promise<AuthHarness> => {
  // miniflare 5 は設定の形が変わったが、D1 を1つ動かすだけなら v4 形式の方が短く書ける。
  // 永続化を指定していないので D1 はメモリ上にでき、dispose で消える。
  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {}",
      d1Databases: ["DB"],
      // ToDo の機能フラグ（ADR 0038）。空のローカルのフラグストアで、いつもオフ（既定値）を返す
      flagship: { FLAGS: { app_id: "FLAGS" } },
    }),
  );
  // D1 などの呼び出しは、miniflare が起動の途中で受け取った dispatchFetch を通る。
  // 起動を待つ前に差し替えれば、その呼び出しにも送り直しが効く
  let dispatched = false;
  miniflare.dispatchFetch = retryOnStaleConnection(miniflare.dispatchFetch, () => {
    dispatched = true;
  });
  const openDatabase = async (): Promise<D1Database> => {
    const opened = await miniflare.getD1Database("DB");
    await applyMigrations(opened);
    if (!dispatched) {
      // miniflare の作りが変わって差し替えが効かなくなったら、黙って flaky に戻さずここで知らせる
      throw new Error(
        "miniflare の dispatchFetch の差し替えが D1 の呼び出しに効いていない（Issue #102）",
      );
    }
    return opened;
  };
  // 準備で失敗すると呼び出し元は dispose を受け取れないので、ここで workerd を止めてから投げ直す
  const db = await openDatabase().catch(async (error: unknown) => {
    await miniflare.dispose();
    throw error;
  });

  const env = {
    DB: db,
    FLAGS: await miniflare.getFlagshipBinding("FLAGS"),
    BETTER_AUTH_SECRET: SECRET,
    GOOGLE_CLIENT_ID: "test-google-client-id",
    GOOGLE_CLIENT_SECRET: "test-google-client-secret",
    ALLOWED_EMAILS: allowedEmails,
    // レート制限（ADR 0018）は Workers のテスト（rate-limit.workers.test.ts）で確かめるので、ここでは常に通す
    USER_RATE_LIMITER: { limit: async () => ({ success: true }) },
    NATIVE_AUTH_RATE_LIMITER: { limit: async () => ({ success: true }) },
    ...bindings,
  } satisfies Partial<Env>;

  const testAuth = createTestAuth({ database: db, secret: SECRET, baseURL: ORIGIN });

  return {
    signInAs: async (email) => (await testAuth.signInAs(email)).headers,
    request: async (path, init) => app.request(`${ORIGIN}${path}`, init, env),
    requestFrom: async (origin, path, init) => app.request(`${origin}${path}`, init, env),
    database: db,
    dispose: () => miniflare.dispose(),
  };
};
