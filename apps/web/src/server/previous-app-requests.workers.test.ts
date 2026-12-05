// `import.meta.glob` の型。`vite/client` は画面向けの型（CSS などの import）も足すので、ImportMeta の型だけを読む
/// <reference types="vite/types/importMeta.d.ts" />
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import * as v from "valibot";
import { app } from "./app.ts";
import {
  newPkce,
  returnFromGoogle,
  signInNatively,
  startNativeSignIn,
} from "./native-auth-test-flow.ts";
import {
  prepareDatabase,
  request,
  resetStorage,
  signInAs,
  turnOffTaskFlagFor,
  turnOnTaskFlagFor,
} from "./workers-test-harness.ts";

/**
 * 前の版のアプリが送るリクエストの例（`fixtures/api-requests/`）を本番と同じ経路に送り、断られないことを確かめる。
 * API の要求を厳しくして前の版のアプリを断る変更（#144）は、ここで落ちる。
 */

const ExampleFileSchema = v.object({
  endpoint: v.string(),
  /** false ならログインせずに送る（ネイティブアプリのログインの流れ） */
  signedIn: v.optional(v.boolean(), true),
  requests: v.pipe(
    v.array(
      v.object({
        name: v.string(),
        apps: v.pipe(v.array(v.picklist(["Web", "iPhone", "Mac"])), v.minLength(1)),
        path: v.string(),
        headers: v.optional(v.record(v.string(), v.string()), {}),
        body: v.optional(v.unknown()),
      }),
    ),
    v.minLength(1),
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
 * ヘルスチェックとテスト用のログインはアプリが送らない。ネイティブのログインの callback は、Google から戻った
 * ブラウザが Better Auth のリダイレクトに従って開くもので、アプリが形を決めない
 */
const WITHOUT_EXAMPLES = [
  "GET /api/health",
  "GET /api/native-auth/callback",
  "GET /api/test/sign-in",
];

const endpointsOfApp = new Set(
  app.routes
    .filter(({ method, path }) => method !== "ALL" && path.startsWith("/api/"))
    .map(({ method, path }) => `${method} ${path}`),
);

/** `/api/tasks/:id/complete` のようなパスの形に、例のパス（クエリを除く）が合うか */
const matchesRoute = (route: string, path: string): boolean =>
  new RegExp(`^${route.replaceAll(/:[^/]+/g, "[^/]+")}$`).test(
    new URL(path, "http://localhost").pathname,
  );

/** 例の Origin は本番のもの。テストの送り先（workers-test-harness.ts）に差し替える */
const PRODUCTION_ORIGIN = "https://nanaichi.app";
const TEST_ORIGIN = "http://localhost:5173";

/** Web は cookie で、ネイティブアプリ（iPhone・Mac）は Bearer トークンで送る（ADR 0029） */
type Credential = "Cookie" | "Bearer" | "None";

const credentialsOf = (signedIn: boolean, example: Example): ReadonlyArray<Credential> => {
  if (!signedIn) {
    return ["None"];
  }
  return [
    ...(example.apps.includes("Web") ? ["Cookie" as const] : []),
    ...(example.apps.some((app) => app !== "Web") ? ["Bearer" as const] : []),
  ];
};

// セッションの操作の用意で時計を進める。alarm がすぐ鳴らないよう、本当の時計より先の時刻でテストする（session-api.workers.test.ts と同じ）
const STARTED_AT = Date.UTC(2100, 0, 1, 0, 0, 0);
const passTo = (minutes: number) => vi.setSystemTime(STARTED_AT + minutes * 60_000);

let cookie: string;
let userId: string;

/**
 * ログインして cookie を返す。ネイティブのログインの流れでは Google のログインの代わりに流れの途中で呼ぶ
 * （流れを始めたあとにログインしたセッションだけを受け付ける）
 */
const signIn = async (): Promise<string> => {
  const signedIn = await signInAs("me@example.com");
  userId = signedIn.userId;
  return signedIn.headers.get("cookie") ?? "";
};

const send = (
  method: string,
  path: string,
  init: Readonly<{ headers?: Readonly<Record<string, string>>; body?: unknown }> = {},
): Promise<Response> =>
  request(path, {
    method,
    redirect: "manual",
    headers: {
      ...init.headers,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });

/** 例を送る前に、今の版の API で記録を用意する。用意に失敗したら、例ではなく用意が悪い */
const given = async (method: string, path: string, body?: unknown): Promise<void> => {
  const res = await send(method, path, { headers: { cookie }, body });
  if (!res.ok) {
    throw new Error(`用意の ${method} ${path} が ${res.status}: ${await res.text()}`);
  }
};

const OpenSessionSchema = v.object({
  kind: v.literal("Session"),
  session: v.object({ id: v.string() }),
});
const openSessionId = async (): Promise<string> =>
  v.parse(
    OpenSessionSchema,
    await (await send("GET", "/api/session/current", { headers: { cookie } })).json(),
  ).session.id;

const startSession = () => given("POST", "/api/session", { id: crypto.randomUUID() });
const operate = async (kind: string) =>
  given("POST", "/api/session/commands", {
    id: crypto.randomUUID(),
    kind,
    session: await openSessionId(),
  });
const writeEntry = (id: string, tags: ReadonlyArray<string> = []) =>
  given("POST", "/api/journal-entries", { id, body: "用意した記入", tags });
const createTask = (id: string) => given("POST", "/api/tasks", { id, title: "用意したタスク" });

/** 操作の種類ごとに、その操作ができる状態にする（集中は7分、休憩は 25分〜30分 の位置） */
const operableStates: Readonly<Record<string, () => Promise<void>>> = {
  Pause: async () => {
    await startSession();
    passTo(1);
  },
  Resume: async () => {
    await startSession();
    passTo(1);
    await operate("Pause");
    passTo(2);
  },
  Abort: async () => {
    await startSession();
    passTo(1);
  },
  RestartFocus: async () => {
    await startSession();
    passTo(1);
    await operate("Abort");
    passTo(2);
  },
  SkipBreak: async () => {
    await startSession();
    passTo(26);
  },
  Advance: async () => {
    await given("PUT", "/api/settings/advance-mode", {
      FocusToJournal: "Manual",
      JournalToFocus: "Auto",
      JournalToBreak: "Auto",
      BreakToFocus: "Auto",
    });
    await startSession();
    passTo(9);
  },
  End: async () => {
    await startSession();
    passTo(1);
  },
};

/** パスの最後から `n` 番目の部分（`/api/tasks/:id/complete` の `:id` は 2） */
const segment = (path: string, n = 1): string =>
  decodeURIComponent(new URL(path, "http://localhost").pathname.split("/").at(-n) ?? "");

const OperationSchema = v.looseObject({ kind: v.string() });
const ShownSessionSchema = v.looseObject({ session: v.string() });
const RecordingSchema = v.looseObject({ recording: v.looseObject({ session: v.string() }) });
const ReassignSchema = v.looseObject({ kind: v.literal("Reassign"), to: v.string() });
const ExchangeSchema = v.looseObject({ code: v.string(), code_verifier: v.string() });

/**
 * 例が前提にする記録を用意する。サーバーが決める値（開いているセッションの ID、ログインのコード）は、例の値を差し替える。
 * 前提のいらないエンドポイントは書かない
 */
const preparations: Readonly<Record<string, (example: Example) => Promise<Example>>> = {
  "POST /api/session/commands": async (example) => {
    const kind = v.parse(OperationSchema, example.body).kind;
    const prepare = operableStates[kind];
    if (prepare === undefined) {
      throw new Error(`${kind} の操作ができる状態の用意がない`);
    }
    await prepare();
    // `session` を添えた例は、画面が出しているセッション（いま開いているもの）を添えたものとして送る
    const shown = v.safeParse(ShownSessionSchema, example.body);
    return shown.success
      ? { ...example, body: { ...shown.output, session: await openSessionId() } }
      : example;
  },
  "POST /api/journal-entries": async (example) => {
    await startSession();
    // 録音から来た記入の例は、録音したときのセッション（いま開いているもの）を添えたものとして送る
    const recorded = v.safeParse(RecordingSchema, example.body);
    return recorded.success
      ? {
          ...example,
          body: {
            ...recorded.output,
            recording: { ...recorded.output.recording, session: await openSessionId() },
          },
        }
      : example;
  },
  "PATCH /api/journal-entries/:id": async (example) => {
    await startSession();
    await writeEntry(segment(example.path), ["読書"]);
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
  // コードは、ログインを始めた code_challenge に対してサーバーが出すので、流れを歩いて得たものに差し替える
  "POST /api/native-auth/token": async (example) => {
    const { verifier, challenge } = await newPkce();
    const flow = await startNativeSignIn(request, env.DB, challenge);
    const params = await returnFromGoogle(
      request,
      `${await signIn()}; ${flow.cookie}`,
      flow.callbackURL,
    );
    const exchange = v.parse(ExchangeSchema, example.body);
    return {
      ...example,
      body: { ...exchange, code: params.get("code") ?? "", code_verifier: verifier },
    };
  },
};

/** 例の送り方どおりの認証のヘッダー。Origin は差し替える */
const headersFor = async (
  credential: Credential,
  example: Example,
): Promise<Readonly<Record<string, string>>> => {
  const headers = Object.fromEntries(
    Object.entries(example.headers).map(([name, value]) => [
      name,
      name === "origin" ? value.replace(PRODUCTION_ORIGIN, TEST_ORIGIN) : value,
    ]),
  );
  switch (credential) {
    case "Cookie":
      return { ...headers, cookie };
    case "Bearer":
      return {
        ...headers,
        authorization: `Bearer ${await signInNatively(request, env.DB, signIn)}`,
      };
    case "None":
      return headers;
  }
};

const casesOf = (signedIn: boolean, requests: ReadonlyArray<Example>) =>
  requests.flatMap((example) =>
    credentialsOf(signedIn, example).map((credential) => ({ example, credential })),
  );

/**
 * 例が前提にする記録を今の版の API で用意し、例の送り方どおりの認証で送る。
 * `beforeSend` は用意を終えてから送る前に呼ぶ（ToDo の機能フラグをオフにするなど）
 */
const sendExample = async (
  endpoint: string,
  example: Example,
  credential: Credential,
  beforeSend: () => void = () => undefined,
): Promise<Readonly<{ res: Response; body: unknown }>> => {
  const [method = ""] = endpoint.split(" ");
  const prepare = preparations[endpoint] ?? (async (unchanged: Example) => unchanged);
  const { path, body } = await prepare(example);
  const headers = await headersFor(credential, example);
  beforeSend();
  const res = await send(method, path, { headers, body });
  res.webSocket?.accept();
  res.webSocket?.close();
  return { res, body };
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  passTo(0);
  await prepareDatabase();
  cookie = await signIn();
  // 前の版のアプリは ToDo の機能フラグ（ADR 0038）を知らない。タスクの例は、フラグがオンの人として断られないことを確かめる。
  // オフの人への答えは、下の「ToDo の機能フラグがオフの人」で確かめる
  turnOnTaskFlagFor(userId);
});

afterEach(async () => {
  vi.useRealTimers();
  await resetStorage();
});

describe("前の版のアプリのリクエストの例", () => {
  test("アプリが送るエンドポイントには、どれも例が1つのファイルにある", () => {
    const endpoints = files.map(({ endpoint }) => endpoint);

    expect([...endpoints, ...WITHOUT_EXAMPLES].toSorted()).toEqual([...endpointsOfApp].toSorted());
  });

  test.each(files)(
    "$file の例は、どれもファイルのエンドポイントに送る",
    ({ endpoint, requests }) => {
      const [, route = ""] = endpoint.split(" ");

      expect(requests.filter(({ path }) => !matchesRoute(route, path))).toEqual([]);
    },
  );

  describe.each(files)("$file", ({ endpoint, signedIn, requests }) => {
    test.each(casesOf(signedIn, requests))(
      "$example.name（$credential）は断られない",
      async ({ example, credential }) => {
        const { res } = await sendExample(endpoint, example, credential);

        expect(res.status, `${res.status} ${await res.text()}`).toBeLessThan(400);
      },
    );
  });
});

/** ToDo の機能フラグに関わる例のファイル。オフの人への答えを、エンドポイントごとに決める */
const TASK_SETTING_FILES = ["settings-tasks.get.json", "settings-tasks.put.json"];
const isTaskApiFile = (file: string) => file.startsWith("tasks");
const isTaskFile = (file: string) => TASK_SETTING_FILES.includes(file) || isTaskApiFile(file);
const TaskSettingBodySchema = v.object({ kind: v.picklist(["Enabled", "Disabled"]) });

describe("ToDo の機能フラグがオフの人に、前の版のアプリが送る ToDo 以外の例", () => {
  describe.each(files.filter(({ file }) => !isTaskFile(file)))(
    "$file",
    ({ endpoint, signedIn, requests }) => {
      test.each(casesOf(signedIn, requests))(
        "$example.name（$credential）は断られない",
        async ({ example, credential }) => {
          const { res } = await sendExample(endpoint, example, credential, () =>
            turnOffTaskFlagFor(userId),
          );

          expect(res.status, `${res.status} ${await res.text()}`).toBeLessThan(400);
        },
      );
    },
  );
});

describe("ToDo の機能フラグがオフの人に、前の版のアプリが送る ToDo の例", () => {
  const cases = files
    .filter(({ file }) => isTaskFile(file))
    .flatMap(({ file, endpoint, signedIn, requests }) =>
      casesOf(signedIn, requests).map((c) => ({ file, endpoint, ...c })),
    );

  test.each(cases)(
    "$file の $example.name（$credential）は、ToDo を無効と見せるか 403 で断る",
    async ({ file, endpoint, example, credential }) => {
      // 用意（タスクを作るなど）はフラグがオンのうちに済ませ、オフにしてから例を送る
      const { res, body } = await sendExample(endpoint, example, credential, () =>
        turnOffTaskFlagFor(userId),
      );

      const setting = v.safeParse(TaskSettingBodySchema, body);
      const enabling = setting.success && setting.output.kind === "Enabled";
      expect({ status: res.status, body: await res.json() }).toEqual(
        isTaskApiFile(file) || enabling
          ? { status: 403, body: { error: "TASK_FLAG_OFF" } }
          : { status: 200, body: { kind: "Disabled" } },
      );
    },
  );
});
