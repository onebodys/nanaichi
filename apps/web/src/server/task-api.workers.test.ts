import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  type MockInstance,
  test,
  vi,
} from "vite-plus/test";
import { Result } from "@praha/byethrow";
import * as v from "valibot";
import { schemaResult } from "../domain/schema-result.ts";
import { SyncMessageJsonSchema } from "../domain/sync-message.ts";
import {
  DAILY_DECISION_LIMIT,
  type DecisionUnavailable,
  type JudgeCompletedTasks,
} from "../domain/task-decision.ts";
import { TaskSettingJsonSchema } from "../domain/task-setting.ts";
import {
  DeletedTaskJsonSchema,
  Probability,
  TaskJsonSchema,
  TaskListJsonSchema,
} from "../domain/task.ts";
import { evaluateTaskFlag } from "./task-flag.ts";
import {
  backgroundWorkFinished,
  breakTaskFlag,
  eventually,
  listenSync,
  prepareDatabase,
  request,
  resetStorage,
  signInAs,
  taskFlagContexts,
  turnOffTaskFlagFor,
  turnOnTaskFlagFor,
} from "./workers-test-harness.ts";

// 時計の扱いは journal-api.workers.test.ts と同じ。alarm がすぐ鳴らないよう、本当の時計より先の時刻でテストする
const STARTED_AT = Date.UTC(2100, 0, 1, 12, 0, 0);
const DAY_MS = 24 * 60 * 60_000;
const ORIGIN = "http://localhost:5173";

let headers: Headers;
let userId: string;
const opened: Array<WebSocket> = [];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(STARTED_AT);
  await prepareDatabase();
  ({ headers, userId } = await signInAs("me@example.com"));
  // ToDo を使うのは ToDo の機能フラグがオンの人だけ（ADR 0038）。オフの人の振る舞いは「ToDo の機能フラグ」で確かめる
  turnOnTaskFlagFor(userId);
});

afterEach(async () => {
  for (const ws of opened.splice(0)) {
    ws.close();
  }
  startedWork?.mockRestore();
  startedWork = undefined;
  vi.useRealTimers();
  await resetStorage();
});

const cookie = () => headers.get("cookie") ?? "";
const withBody = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { cookie: cookie(), "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const createTask = (title: unknown, id: string = crypto.randomUUID()) =>
  request("/api/tasks", withBody("POST", { id, title }));
const renameTask = (id: string, title: unknown) =>
  request(`/api/tasks/${id}`, withBody("PATCH", { title }));
const completeTask = (id: string) => request(`/api/tasks/${id}/complete`, withBody("POST"));
const reopenTask = (id: string) => request(`/api/tasks/${id}/reopen`, withBody("POST"));
const deleteTask = (id: string) => request(`/api/tasks/${id}`, withBody("DELETE"));
const listTasks = () => request("/api/tasks", { headers });
const parseTask = (json: unknown) => v.parse(TaskJsonSchema, json);

const getTaskSetting = (h: Headers = headers) => request("/api/settings/tasks", { headers: h });
const putTaskSetting = (body: unknown) => request("/api/settings/tasks", withBody("PUT", body));
const enableTasks = () => putTaskSetting({ kind: "Enabled" });
const taskSettingNow = async () =>
  v.parse(TaskSettingJsonSchema, await (await getTaskSetting()).json());

const startSession = () => request("/api/session", withBody("POST", { id: crypto.randomUUID() }));
const writeEntry = (body: string, id: string = crypto.randomUUID()) =>
  request("/api/journal-entries", withBody("POST", { id, body }));

/** 作ったタスクの ID を返す */
const newTask = async (title: string): Promise<string> => {
  const res = await createTask(title);
  return parseTask(await res.json()).id;
};

const tasksNow = async () => v.parse(TaskListJsonSchema, await (await listTasks()).json()).tasks;

/** 同期の WebSocket を開き、届いた同期メッセージを順にためる */
const connect = async () => {
  const res = await request("/api/ws", {
    headers: { cookie: cookie(), upgrade: "websocket", origin: ORIGIN },
  });
  const ws = res.webSocket;
  if (ws === null) {
    throw new Error("WebSocket が返ってこなかった");
  }
  ws.accept();
  opened.push(ws);
  return listenSync(ws);
};
const decode = (data: string | undefined) =>
  schemaResult(SyncMessageJsonSchema)(JSON.parse(data ?? "null"));

const probability = (value: number) => v.parse(Probability.schema, value);

/** 判断モデルを偽物に差し替える。どのタスクにも `answer` の確率を答え、呼ばれた引数を記録する */
const replaceJudge = async (answer: (title: string) => number) => {
  const calls: Array<{ body: string; titles: Array<string> }> = [];
  const judge: JudgeCompletedTasks = async (body, openTasks) => {
    calls.push({ body: body.unwrap(), titles: openTasks.map(({ title }) => title) });
    return Result.succeed({
      judgments: openTasks.map(({ id, title }) => ({
        taskId: id,
        probability: probability(answer(title)),
      })),
      inputTokens: 321,
    });
  };
  await replaceJudgeWith(judge);
  return calls;
};

/** UserDO が `ctx.waitUntil` に渡した仕事。判断モデルを差し替えるときに見張り始める */
let startedWork: MockInstance<DurableObjectState["waitUntil"]> | undefined;

/** 判断モデルを差し替え、記入のあとに UserDO が始めるジャーナルからの完了を見張る */
const replaceJudgeWith = (judge: JudgeCompletedTasks) =>
  runInDurableObject(env.USER_DO.getByName(userId), (instance, state) => {
    instance.replaceTaskJudge(judge);
    startedWork ??= vi.spyOn(state, "waitUntil");
  });

/**
 * 判断モデルを差し替えてから書いた `written` 件の記入について、UserDO が始めたジャーナルからの完了が
 * すべて終わるのを待つ。判断モデルを呼ばないこと・呼び直さないことを確かめるときも、時間を区切って待たずに
 * この出来事を待つ（Issue #132）。完了は、Worker が記入の応答のあとで UserDO に頼むので、先にその仕事を待つ
 */
const completionsFinished = async (written = 1) => {
  if (startedWork === undefined) {
    throw new Error("先に replaceJudge で判断モデルを差し替える");
  }
  await backgroundWorkFinished();
  const works = startedWork.mock.calls.map(([work]) => work);
  // 見張れていない仕事があると、それを待たずに通ってしまうので、書いた記入の数だけ始まったことも確かめる
  expect(works).toHaveLength(written);
  await Promise.all(works);
};

const sqlOf = <T>(read: (sql: SqlStorage) => T) =>
  runInDurableObject(env.USER_DO.getByName(userId), (_, state) => read(state.storage.sql));

/** 判断を始めた記録が今日の分だけ `count` 件あることにする */
const fillDecisionRuns = (count: number, decidedAt: number) =>
  sqlOf((sql) => {
    for (let i = 0; i < count; i += 1) {
      sql.exec(
        "INSERT INTO task_decision_runs (entry_id, decided_at, outcome) VALUES (?, ?, 'Judged')",
        crypto.randomUUID(),
        decidedAt,
      );
    }
  });

describe("ログインしていないとき", () => {
  test.each([
    ["GET", "/api/tasks"],
    ["GET", "/api/settings/tasks"],
    ["PUT", "/api/settings/tasks"],
    ["POST", "/api/tasks"],
    ["PATCH", `/api/tasks/${crypto.randomUUID()}`],
    ["POST", `/api/tasks/${crypto.randomUUID()}/complete`],
    ["POST", `/api/tasks/${crypto.randomUUID()}/reopen`],
    ["DELETE", `/api/tasks/${crypto.randomUUID()}`],
  ])("%s %s は 401 を返す", async (method, path) => {
    const res = await request(path, { method });

    expect(res.status).toBe(401);
  });
});

describe("タスクを作る・読む", () => {
  test("作ったタスクは未完了で、一覧に作った順で出る", async () => {
    const first = await createTask("  README の更新  ");
    await createTask("ログイン画面のバグ修正");

    expect(first.status).toBe(200);
    expect(parseTask(await first.json())).toMatchObject({
      kind: "Open",
      title: "README の更新",
      createdAt: new Date(STARTED_AT),
    });
    expect((await tasksNow()).map(({ title }) => title)).toEqual([
      "README の更新",
      "ログイン画面のバグ修正",
    ]);
  });

  test("同じ ID で2回作っても1件だけ記録される", async () => {
    const id = crypto.randomUUID();

    await createTask("README の更新", id);
    const again = await createTask("README の更新", id);

    expect(again.status).toBe(200);
    expect(await tasksNow()).toHaveLength(1);
  });

  test.each([
    ["タイトルが空", { id: crypto.randomUUID(), title: "  " }],
    ["ID が UUID でない", { id: "x", title: "README の更新" }],
  ])("%sなら 400 を返し、作らない", async (_, body) => {
    const res = await request("/api/tasks", withBody("POST", body));

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "INVALID_REQUEST" });
    expect(await tasksNow()).toEqual([]);
  });
});

describe("タスクを変える", () => {
  test("タイトルを変えられる", async () => {
    const id = await newTask("READEME の更新");

    const res = await renameTask(id, "README の更新");

    expect(parseTask(await res.json())).toMatchObject({ id, title: "README の更新" });
    expect((await tasksNow()).map(({ title }) => title)).toEqual(["README の更新"]);
  });

  test("自分で完了にすると手動の完了になり、再開すると未完了に戻る", async () => {
    const id = await newTask("README の更新");
    vi.setSystemTime(STARTED_AT + 60_000);

    const completed = parseTask(await (await completeTask(id)).json());
    const reopened = parseTask(await (await reopenTask(id)).json());

    expect(completed).toMatchObject({
      kind: "Completed",
      completedAt: new Date(STARTED_AT + 60_000),
      completion: { kind: "Manual" },
    });
    expect(reopened).toMatchObject({ kind: "Open", id });
    expect(reopened).not.toHaveProperty("completion");
  });

  test("完了にしたタスクをもう一度完了にしても、最初に完了にした時刻のまま", async () => {
    const id = await newTask("README の更新");
    await completeTask(id);
    vi.setSystemTime(STARTED_AT + 60_000);

    const again = parseTask(await (await completeTask(id)).json());

    expect(again).toMatchObject({ kind: "Completed", completedAt: new Date(STARTED_AT) });
  });

  test("削除したタスクは一覧から消える", async () => {
    const id = await newTask("README の更新");

    const res = await deleteTask(id);

    expect(v.parse(DeletedTaskJsonSchema, await res.json())).toEqual({ id });
    expect(await tasksNow()).toEqual([]);
  });

  test.each([
    ["タイトルを変える", (id: string) => renameTask(id, "x")],
    ["完了にする", completeTask],
    ["再開する", reopenTask],
    ["削除する", deleteTask],
  ])("ないタスクを%sと 404 を返す", async (_, operate) => {
    const res = await operate(crypto.randomUUID());

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "TASK_NOT_FOUND" });
  });

  test("タスクの操作は、開いている画面へ同期メッセージで届く", async () => {
    const { received } = await connect();
    const id = await newTask("README の更新");
    await completeTask(id);
    await deleteTask(id);

    await eventually(() => expect(received).toHaveLength(3));
    expect(received.map((data) => decode(data))).toMatchObject([
      { type: "Success", value: { kind: "TaskSaved", task: { kind: "Open", id } } },
      { type: "Success", value: { kind: "TaskSaved", task: { kind: "Completed", id } } },
      { type: "Success", value: { kind: "TaskDeleted", deleted: { id } } },
    ]);
  });
});

describe("ToDo の設定", () => {
  test("変えたことがなければ無効", async () => {
    const res = await getTaskSetting();

    expect(res.status).toBe(200);
    expect(await taskSettingNow()).toEqual({ kind: "Disabled" });
  });

  test("有効にすると読み直しても有効で、開いている画面へ同期メッセージで届く", async () => {
    const { received } = await connect();

    const res = await enableTasks();

    expect(res.status).toBe(200);
    expect(v.parse(TaskSettingJsonSchema, await res.json())).toEqual({ kind: "Enabled" });
    expect(await taskSettingNow()).toEqual({ kind: "Enabled" });
    await eventually(() => expect(received).toHaveLength(1));
    expect(decode(received[0])).toMatchObject({
      type: "Success",
      value: { kind: "TaskSettingChanged", setting: { kind: "Enabled" } },
    });
  });

  test("有効にしてから無効に戻せる。いまと同じ設定にしても同期メッセージは送らない", async () => {
    const { received, flush } = await connect();

    await enableTasks();
    await enableTasks();
    await putTaskSetting({ kind: "Disabled" });

    expect(await taskSettingNow()).toEqual({ kind: "Disabled" });
    await flush();
    expect(received).toHaveLength(2);
  });

  test.each([
    ["種類が不明", { kind: "Maybe" }],
    ["本文が空", {}],
  ])("%sなら 400 を返し、設定は変わらない", async (_, body) => {
    const res = await putTaskSetting(body);

    expect(res.status).toBe(400);
    expect(await taskSettingNow()).toEqual({ kind: "Disabled" });
  });

  test("無効の間も、タスクは作れて、消えずに残る。有効に戻すと読める", async () => {
    await enableTasks();
    await newTask("README の更新");
    await putTaskSetting({ kind: "Disabled" });

    expect((await tasksNow()).map(({ title }) => title)).toEqual(["README の更新"]);
    await enableTasks();
    expect((await tasksNow()).map(({ title }) => title)).toEqual(["README の更新"]);
  });

  test("無効なら、未完了のタスクがあっても記入を書くときに判断モデルを呼ばず、判断の記録も残さない", async () => {
    await startSession();
    await newTask("ログイン画面のバグ修正");
    const calls = await replaceJudge(() => 0.99);

    const res = await writeEntry("ログイン画面のバグ修正が完了した");
    await completionsFinished();

    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
    expect(await sqlOf((sql) => sql.exec("SELECT * FROM task_decision_runs").toArray())).toEqual(
      [],
    );
    expect((await tasksNow())[0]?.kind).toBe("Open");
  });

  test("有効にすると、同じ記入の書き方で判断モデルを呼ぶ", async () => {
    await startSession();
    await newTask("ログイン画面のバグ修正");
    const calls = await replaceJudge(() => 0.5);
    await enableTasks();

    await writeEntry("ログイン画面のバグ修正が完了した");

    await eventually(() => expect(calls).toHaveLength(1));
  });
});

const MeFeaturesSchema = v.object({ features: v.object({ tasks: v.boolean() }) });
const tasksFeatureNow = async () =>
  v.parse(MeFeaturesSchema, await (await request("/api/me", { headers })).json()).features.tasks;

describe("ToDo の機能フラグ", () => {
  test("テストでオンにしていない人は、空のローカルのフラグストアで評価され、オフになる", async () => {
    const someone = await signInAs("someone@example.com");

    expect(await evaluateTaskFlag(env.FLAGS, someone.userId)).toEqual({ kind: "Off" });
    const res = await request("/api/me", { headers: someone.headers });
    expect(v.parse(MeFeaturesSchema, await res.json()).features).toEqual({ tasks: false });
  });

  test("GET /api/me は、ToDo の機能フラグの結果を features.tasks で返す", async () => {
    expect(await tasksFeatureNow()).toBe(true);

    turnOffTaskFlagFor(userId);

    expect(await tasksFeatureNow()).toBe(false);
  });

  test("評価は要求ごとに1回で、ユーザーの ID だけを渡し、メールアドレスは渡さない", async () => {
    await startSession();
    const id = await newTask("README の更新");
    await request("/api/me", { headers });
    await getTaskSetting();
    await enableTasks();
    await listTasks();
    await renameTask(id, "README を更新する");
    await writeEntry("README を更新した");
    await backgroundWorkFinished();

    expect(taskFlagContexts()).toEqual(Array.from({ length: 7 }, () => ({ userId })));
  });

  test("オフなら、有効にしてある ToDo の設定も無効と見える", async () => {
    await enableTasks();

    turnOffTaskFlagFor(userId);

    expect(await taskSettingNow()).toEqual({ kind: "Disabled" });
  });

  test("オフなら、ToDo の設定を有効にする変更を 403 で断り、設定は変わらない", async () => {
    turnOffTaskFlagFor(userId);

    const res = await enableTasks();

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "TASK_FLAG_OFF" });
    turnOnTaskFlagFor(userId);
    expect(await taskSettingNow()).toEqual({ kind: "Disabled" });
  });

  test("オフの人が ToDo の設定を無効にしても、記録した設定は変えず、同期メッセージも送らない", async () => {
    await enableTasks();
    const { received, flush } = await connect();
    turnOffTaskFlagFor(userId);

    const res = await putTaskSetting({ kind: "Disabled" });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ kind: "Disabled" });
    await flush();
    expect(received).toEqual([]);
    turnOnTaskFlagFor(userId);
    expect(await taskSettingNow()).toEqual({ kind: "Enabled" });
  });

  test.each([
    ["GET", "/api/tasks"],
    ["POST", "/api/tasks"],
    ["PATCH", `/api/tasks/${crypto.randomUUID()}`],
    ["POST", `/api/tasks/${crypto.randomUUID()}/complete`],
    ["POST", `/api/tasks/${crypto.randomUUID()}/reopen`],
    ["DELETE", `/api/tasks/${crypto.randomUUID()}`],
  ])("オフなら、%s %s を 403 で断る", async (method, path) => {
    turnOffTaskFlagFor(userId);

    const res = await request(
      path,
      withBody(method, method === "GET" ? undefined : { id: crypto.randomUUID(), title: "x" }),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "TASK_FLAG_OFF" });
  });

  test("オフの間も ToDo の設定とタスクは消えず、オンに戻すと元のまま読める", async () => {
    await enableTasks();
    const id = await newTask("README の更新");
    turnOffTaskFlagFor(userId);

    expect((await deleteTask(id)).status).toBe(403);
    expect((await listTasks()).status).toBe(403);

    turnOnTaskFlagFor(userId);
    expect(await taskSettingNow()).toEqual({ kind: "Enabled" });
    expect((await tasksNow()).map(({ title }) => title)).toEqual(["README の更新"]);
  });

  test("オフなら、ToDo の設定が有効で未完了のタスクがあっても、記入を書いたあとに UserDO にジャーナルからの完了を頼まず、判断モデルを呼ばない", async () => {
    await startSession();
    await enableTasks();
    await newTask("ログイン画面のバグ修正");
    const calls = await replaceJudge(() => 0.99);
    turnOffTaskFlagFor(userId);

    const res = await writeEntry("ログイン画面のバグ修正が完了した");
    await backgroundWorkFinished();

    expect(res.status).toBe(200);
    expect(startedWork?.mock.calls).toEqual([]);
    expect(calls).toEqual([]);
    expect(await sqlOf((sql) => sql.exec("SELECT * FROM task_decision_runs").toArray())).toEqual(
      [],
    );
    turnOnTaskFlagFor(userId);
    expect((await tasksNow())[0]?.kind).toBe("Open");
  });

  test("評価できなければオフとして動く。ToDo の設定は無効と見え、タスクの API は断り、記入は書けて判断モデルは呼ばない", async () => {
    await startSession();
    await enableTasks();
    await newTask("README の更新");
    const calls = await replaceJudge(() => 0.99);
    breakTaskFlag();

    expect(await tasksFeatureNow()).toBe(false);
    expect(await taskSettingNow()).toEqual({ kind: "Disabled" });
    expect((await listTasks()).status).toBe(403);
    expect((await enableTasks()).status).toBe(403);
    expect((await writeEntry("README を更新した")).status).toBe(200);
    await backgroundWorkFinished();
    expect(startedWork?.mock.calls).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("ジャーナルからの完了", () => {
  beforeEach(async () => {
    await startSession();
    await enableTasks();
  });

  test("確率が 0.95 の判断なら、タスクが完了になり、完了にした記入と確率が残り、画面へ知らせる", async () => {
    const id = await newTask("ログイン画面のバグ修正");
    const calls = await replaceJudge(() => 0.95);
    const { received } = await connect();
    const entryId = crypto.randomUUID();

    await writeEntry("ログイン画面のバグ修正が完了した、次は README の更新に取り掛かる", entryId);

    await eventually(async () => expect((await tasksNow())[0]?.kind).toBe("Completed"));
    expect((await tasksNow())[0]).toMatchObject({
      id,
      completion: { kind: "FromJournal", entryId, probability: 0.95 },
    });
    expect(calls).toEqual([
      {
        body: "ログイン画面のバグ修正が完了した、次は README の更新に取り掛かる",
        titles: ["ログイン画面のバグ修正"],
      },
    ]);
    await eventually(() =>
      expect(
        received
          .map((data) => decode(data))
          .filter(
            (message) =>
              Result.isSuccess(message) &&
              message.value.kind === "TaskSaved" &&
              message.value.task.kind === "Completed",
          ),
      ).toHaveLength(1),
    );
  });

  test("確率が 0.9 ちょうどの判断でも完了になる", async () => {
    await newTask("ログイン画面のバグ修正");
    await replaceJudge(() => 0.9);

    await writeEntry("ログイン画面のバグ修正が完了した");

    await eventually(async () => expect((await tasksNow())[0]?.kind).toBe("Completed"));
  });

  test("確率が 0.89 の判断なら、タスクは未完了のまま。答えは惜しいものとして残る", async () => {
    await newTask("ログイン画面のバグ修正");
    const calls = await replaceJudge(() => 0.89);
    const entryId = crypto.randomUUID();

    await writeEntry("ログイン画面のバグ修正をほぼ終えた", entryId);

    await eventually(async () =>
      expect(
        await sqlOf((sql) => sql.exec("SELECT outcome FROM task_decision_runs").toArray()),
      ).toEqual([{ outcome: "Judged" }]),
    );
    expect(calls).toHaveLength(1);
    expect((await tasksNow())[0]?.kind).toBe("Open");
    expect(
      await sqlOf((sql) => sql.exec("SELECT entry_id, probability FROM task_judgments").toArray()),
    ).toEqual([{ entry_id: entryId, probability: 0.89 }]);
  });

  test("判断では使ったトークンの数も記録に残る", async () => {
    await newTask("ログイン画面のバグ修正");
    await replaceJudge(() => 0.1);

    await writeEntry("調べている");

    await eventually(async () =>
      expect(
        await sqlOf((sql) => sql.exec("SELECT input_tokens FROM task_decision_runs").toArray()),
      ).toEqual([{ input_tokens: 321 }]),
    );
  });

  test("確率の高いタスクだけが完了になり、ほかのタスクは未完了のまま", async () => {
    await newTask("ログイン画面のバグ修正");
    await newTask("README の更新");
    await replaceJudge((title) => (title.includes("ログイン") ? 0.96 : 0.03));

    await writeEntry("ログイン画面のバグ修正が完了した");

    await eventually(async () =>
      expect((await tasksNow()).map(({ title, kind }) => [title, kind])).toEqual([
        ["ログイン画面のバグ修正", "Completed"],
        ["README の更新", "Open"],
      ]),
    );
  });

  test("未完了のタスクがなければ、判断モデルを呼ばず、判断の記録も残さない", async () => {
    const id = await newTask("ログイン画面のバグ修正");
    await completeTask(id);
    const calls = await replaceJudge(() => 0.99);

    const res = await writeEntry("何かをやり終えた");
    await completionsFinished();

    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
    expect(await sqlOf((sql) => sql.exec("SELECT * FROM task_decision_runs").toArray())).toEqual(
      [],
    );
  });

  test("今日の判断の回数が上限に達していたら、判断モデルを呼ばずに記入だけを書く", async () => {
    await newTask("ログイン画面のバグ修正");
    const calls = await replaceJudge(() => 0.99);
    await fillDecisionRuns(DAILY_DECISION_LIMIT, STARTED_AT - 60_000);

    const res = await writeEntry("ログイン画面のバグ修正が完了した");
    await completionsFinished();

    expect(res.status).toBe(200);
    expect(calls).toEqual([]);
    expect((await tasksNow())[0]?.kind).toBe("Open");
  });

  test("上限に1回足りなければ、判断モデルを呼ぶ", async () => {
    await newTask("ログイン画面のバグ修正");
    const calls = await replaceJudge(() => 0.99);
    await fillDecisionRuns(DAILY_DECISION_LIMIT - 1, STARTED_AT - 60_000);

    await writeEntry("ログイン画面のバグ修正が完了した");

    await eventually(() => expect(calls).toHaveLength(1));
  });

  test("前の日の判断は今日の回数に数えない", async () => {
    await newTask("ログイン画面のバグ修正");
    const calls = await replaceJudge(() => 0.99);
    // 12:00 の前日の同時刻。UTC の日付が変わる前の分は、今日の回数に入らない
    await fillDecisionRuns(DAILY_DECISION_LIMIT, STARTED_AT - DAY_MS);

    await writeEntry("ログイン画面のバグ修正が完了した");

    await eventually(() => expect(calls).toHaveLength(1));
  });

  test("同じ記入を再送しても、判断モデルを呼ぶのは1回だけ", async () => {
    await newTask("ログイン画面のバグ修正");
    const calls = await replaceJudge(() => 0.5);
    const entryId = crypto.randomUUID();

    await writeEntry("ログイン画面のバグ修正が完了した", entryId);
    await eventually(() => expect(calls).toHaveLength(1));
    await writeEntry("ログイン画面のバグ修正が完了した", entryId);
    await completionsFinished(2);

    expect(calls).toHaveLength(1);
  });

  test("判断モデルが使えなくても記入は書け、タスクは未完了のまま。使えなかったことが記録に残る", async () => {
    await newTask("ログイン画面のバグ修正");
    const unavailable: DecisionUnavailable = {
      kind: "DecisionUnavailable",
      reason: "RequestFailed",
    };
    await replaceJudgeWith(async () => Result.fail(unavailable));

    const res = await writeEntry("ログイン画面のバグ修正が完了した");

    expect(res.status).toBe(200);
    await eventually(async () =>
      expect(
        await sqlOf((sql) => sql.exec("SELECT outcome FROM task_decision_runs").toArray()),
      ).toEqual([{ outcome: "Unavailable" }]),
    );
    expect((await tasksNow())[0]?.kind).toBe("Open");
  });

  test("判断を待っている間に自分で完了にしたタスクは、そのまま手動の完了として残る", async () => {
    const id = await newTask("ログイン画面のバグ修正");
    let resolveRelease: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      resolveRelease = resolve;
    });
    await replaceJudgeWith(async (_, openTasks) => {
      await released;
      return Result.succeed({
        judgments: openTasks.map((task) => ({ taskId: task.id, probability: probability(0.99) })),
        inputTokens: 1,
      });
    });

    await writeEntry("ログイン画面のバグ修正が完了した");
    await completeTask(id);
    resolveRelease();

    await eventually(async () =>
      expect(
        await sqlOf((sql) => sql.exec("SELECT outcome FROM task_decision_runs").toArray()),
      ).toEqual([{ outcome: "Judged" }]),
    );
    expect((await tasksNow())[0]).toMatchObject({
      kind: "Completed",
      completion: { kind: "Manual" },
    });
  });

  test("本物の Workers AI につながっていないテストでは、判断モデルは使えず、記入だけが書ける", async () => {
    await newTask("ログイン画面のバグ修正");

    const res = await writeEntry("ログイン画面のバグ修正が完了した");

    expect(res.status).toBe(200);
    await eventually(async () =>
      expect(
        await sqlOf((sql) => sql.exec("SELECT outcome FROM task_decision_runs").toArray()),
      ).toEqual([{ outcome: "Unavailable" }]),
    );
    expect((await tasksNow())[0]?.kind).toBe("Open");
  });
});
