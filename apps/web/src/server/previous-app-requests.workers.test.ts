// `import.meta.glob` の型。`vite/client` は画面向けの型（CSS などの import）も足すので、ImportMeta の型だけを読む
/// <reference types="vite/types/importMeta.d.ts" />
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import * as v from "valibot";
import { app } from "./app.ts";
import { prepareDatabase, request, resetStorage, signInAs } from "./workers-test-harness.ts";

/**
 * 前の版のアプリが送るリクエストの例（`fixtures/api-requests/`）を本番と同じ経路に送り、断られないことを確かめる。
 * API の要求を厳しくして前の版のアプリを断る変更（#144）は、ここで落ちる。
 */

const ExampleFileSchema = v.object({
  endpoint: v.string(),
  requests: v.array(
    v.object({
      name: v.string(),
      path: v.string(),
      body: v.optional(v.unknown()),
    }),
  ),
});
type Example = v.InferOutput<typeof ExampleFileSchema>["requests"][number];

const files = Object.entries(
  import.meta.glob<unknown>("../../../../fixtures/api-requests/*.json", {
    eager: true,
    import: "default",
  }),
).map(([path, content]) => ({
  file: path.slice(path.lastIndexOf("/") + 1),
  ...v.parse(ExampleFileSchema, content),
}));

/**
 * 例を置かない `/api` の下のエンドポイント（`/api/auth/*` と `/api/mcp` はメソッドを問わないので、もとから数えない）。
 * 画面からは送らないものと、ログインの流れや同期の WebSocket のように、それぞれのテストで確かめるもの
 */
const WITHOUT_EXAMPLES = [
  "GET /api/health",
  "GET /api/ws",
  "GET /api/native-auth/start",
  "GET /api/native-auth/callback",
  "POST /api/native-auth/token",
  "GET /api/test/sign-in",
];

const endpointsOfApp = new Set(
  app.routes
    .filter(({ method, path }) => method !== "ALL" && path.startsWith("/api/"))
    .map(({ method, path }) => `${method} ${path}`),
);

let headers: Headers;

const send = (method: string, path: string, body?: unknown): Promise<Response> =>
  request(path, {
    method,
    headers: {
      cookie: headers.get("cookie") ?? "",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** 例を送る前に、今の版の API で記録を用意する。用意に失敗したら、例ではなく用意が悪い */
const given = async (method: string, path: string, body?: unknown): Promise<void> => {
  const res = await send(method, path, body);
  if (!res.ok) {
    throw new Error(`用意の ${method} ${path} が ${res.status}: ${await res.text()}`);
  }
};

const startSession = () => given("POST", "/api/session", { id: crypto.randomUUID() });
const writeEntry = (id: string, tags: ReadonlyArray<string> = []) =>
  given("POST", "/api/journal-entries", { id, body: "用意した記入", tags });
const createTask = (id: string) => given("POST", "/api/tasks", { id, title: "用意したタスク" });

/** パスの最後から `n` 番目の部分（`/api/tasks/:id/complete` の `:id` は 2） */
const segment = (path: string, n = 1): string =>
  decodeURIComponent(new URL(path, "http://localhost").pathname.split("/").at(-n) ?? "");

const OpenSessionSchema = v.object({
  kind: v.literal("Session"),
  session: v.object({ id: v.string() }),
});
const ShownSessionSchema = v.looseObject({ session: v.string() });
const ReassignSchema = v.looseObject({ kind: v.literal("Reassign"), to: v.string() });

/**
 * 例が前提にする記録を用意する。サーバーが決める値（開いているセッションの ID）は、例の値を差し替える。
 * 前提のいらないエンドポイントは書かない
 */
const preparations: Readonly<Record<string, (example: Example) => Promise<Example>>> = {
  "POST /api/session/commands": async (example) => {
    await startSession();
    const current = v.parse(
      OpenSessionSchema,
      await (await send("GET", "/api/session/current")).json(),
    );
    // `session` を添えた例は、画面が出しているセッション（いま開いているもの）を添えたものとして送る
    const shown = v.safeParse(ShownSessionSchema, example.body);
    return shown.success
      ? { ...example, body: { ...shown.output, session: current.session.id } }
      : example;
  },
  "POST /api/journal-entries": async (example) => {
    await startSession();
    return example;
  },
  "PATCH /api/journal-entries/:id": async (example) => {
    await startSession();
    await writeEntry(segment(example.path));
    return example;
  },
  "DELETE /api/journal-entries/:id": async (example) => {
    await startSession();
    await writeEntry(segment(example.path));
    return example;
  },
  "DELETE /api/tags/:name": async (example) => {
    await startSession();
    // 付け替える例は、付け替える先のタグも使っているときに送る
    const reassign = v.safeParse(ReassignSchema, example.body);
    await writeEntry(crypto.randomUUID(), [
      segment(example.path),
      ...(reassign.success ? [reassign.output.to] : []),
    ]);
    return example;
  },
  "PATCH /api/tasks/:id": async (example) => {
    await createTask(segment(example.path));
    return example;
  },
  "POST /api/tasks/:id/complete": async (example) => {
    await createTask(segment(example.path, 2));
    return example;
  },
  "POST /api/tasks/:id/reopen": async (example) => {
    const id = segment(example.path, 2);
    await createTask(id);
    await given("POST", `/api/tasks/${id}/complete`);
    return example;
  },
  "DELETE /api/tasks/:id": async (example) => {
    await createTask(segment(example.path));
    return example;
  },
};

beforeEach(async () => {
  await prepareDatabase();
  ({ headers } = await signInAs("me@example.com"));
});

afterEach(async () => {
  await resetStorage();
});

describe("前の版のアプリのリクエストの例", () => {
  test("画面が送るエンドポイントには、どれも例が1つのファイルにある", () => {
    const endpoints = files.map(({ endpoint }) => endpoint);

    expect([...endpoints, ...WITHOUT_EXAMPLES].toSorted()).toEqual([...endpointsOfApp].toSorted());
  });

  describe.each(files)("$file", ({ endpoint, requests }) => {
    const [method = ""] = endpoint.split(" ");

    test.each(requests)("$name は断られない", async (example) => {
      const prepare = preparations[endpoint] ?? (async (unchanged: Example) => unchanged);
      const { path, body } = await prepare(example);

      const res = await send(method, path, body);

      expect(res.ok, `${res.status} ${await res.text()}`).toBe(true);
    });
  });
});
