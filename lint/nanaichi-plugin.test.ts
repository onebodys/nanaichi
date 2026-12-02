import { RuleTester } from "vite-plus/lint/plugins-dev";
import { describe, it } from "vite-plus/test";
import plugin from "./nanaichi-plugin.ts";

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });

const rule = (name: string) => {
  const found = plugin.rules[name];
  if (found === undefined) throw new Error(`ルール ${name} がない`);
  return found;
};

/** 1つのコードで、メッセージが1件出る invalid のケース */
const reported = (code: string, message: RegExp) => ({ code, errors: [{ message }] });

const dateNow = /Date\.now を使わず、時刻は引数で受け取る/;
const mathRandom = /Math\.random を使わず、乱数は引数で受け取る/;
const randomUUID = /crypto\.randomUUID を使わず、ID は引数で受け取る/;
const newDate = /引数なしの new Date\(\) で今の時刻を作らず/;
const callDate = /Date\(\) で今の時刻を作らず/;

tester.run("no-impure-domain", rule("no-impure-domain"), {
  valid: [
    "const at = (iso: string) => new Date(iso);",
    "const copy = (time: Date) => new Date(time.getTime());",
    "const at = (ms: number) => new globalThis.Date(ms);",
    "const floor = (n: number) => Math.floor(n);",
    "const parse = (iso: string) => Date.parse(iso);",
    "const { parse, UTC } = Date;",
    "const read = (key: string) => Date[key];",
    // 引数で受け取った時計や ID の発行は使ってよい
    "const stamp = (clock: { now: () => number }) => clock.now();",
    "const { now } = clock;",
    "const key = 'now'; const { [key]: now } = Date;",
    // ファイルの中で値として宣言したものはグローバルではない
    "const Date = { now: () => 0 }; const t = Date.now();",
    "const read = (crypto: { randomUUID: () => string }) => crypto.randomUUID();",
    "const globalThis = { crypto: { randomUUID: () => 'x' } }; const id = globalThis.crypto.randomUUID();",
    "const window = { Date: { now: () => 0 } }; const t = window.Date.now();",
  ],
  invalid: [
    reported("const now = () => Date.now();", dateNow),
    reported("const dice = () => Math.random();", mathRandom),
    reported("const id = () => crypto.randomUUID();", randomUUID),
    reported("const now = () => new Date();", newDate),
    reported("const now = () => new globalThis.Date();", newDate),
    // new なしの Date() は、引数があっても今の時刻の文字列を返す
    reported("const now = () => Date();", callDate),
    reported("const now = () => Date(0);", callDate),
    // グローバルのオブジェクトを通して
    reported("const id = () => globalThis.crypto.randomUUID();", randomUUID),
    reported("const id = () => self.crypto.randomUUID();", randomUUID),
    reported("const now = () => window.Date.now();", dateNow),
    reported("const now = () => global.Date.now();", dateNow),
    // 文字列のキー
    reported('const now = () => Date["now"]();', dateNow),
    reported("const now = () => Date[`now`]();", dateNow),
    reported('const now = () => globalThis["Date"].now();', dateNow),
    reported('const dice = () => Math["random"]();', mathRandom),
    reported('const id = () => crypto["randomUUID"]();', randomUUID),
    // オプショナルチェーン
    reported("const now = () => Date?.now();", dateNow),
    reported("const now = () => (Date?.now)();", dateNow),
    // 呼ばずに参照する
    reported("const stamp = (now = Date.now) => now();", dateNow),
    reported("const now = Date.now;", dateNow),
    reported("const now = () => Date.now.call(Date);", dateNow),
    // 分割代入で取り出す
    reported("const { now } = Date;", dateNow),
    reported("const { random: dice } = Math;", mathRandom),
    reported('const { "now": now } = Date;', dateNow),
    reported('const { ["randomUUID"]: id } = crypto;', randomUUID),
    reported("let now; ({ now } = Date);", dateNow),
    reported("const stamp = ({ now } = Date) => now();", dateNow),
    // 型だけの宣言は、グローバルの値を隠さない
    reported("type Date = number; const now = () => Date.now();", dateNow),
    reported("interface Date { x: number } const now = () => Date.now();", dateNow),
    reported('import type { Date } from "./date.ts"; const now = () => Date.now();', dateNow),
    reported('import { type Date } from "./date.ts"; const now = () => Date.now();', dateNow),
  ],
});

const shape = `type Shape = { kind: "Circle"; r: number } | { kind: "Square"; a: number };`;

/** `shape` を `discriminant` で分ける switch。`cases` は case と default の並び */
const area = (discriminant: string, cases: string) => `${shape}
const area = (shape: Shape) => {
  switch (${discriminant}) {
${cases}
  }
};`;

const kindError = { message: /判別可能な union の switch に default を書かない/ };

tester.run("no-default-in-kind-switch", rule("no-default-in-kind-switch"), {
  valid: [
    area(
      "shape.kind",
      `    case "Circle":
      return shape.r;
    case "Square":
      return shape.a;`,
    ),
    // 文字列や数値の switch は対象にしない
    `const label = (name: string) => {
  switch (name) {
    case "a":
      return "A";
    default:
      return "?";
  }
};`,
    `const sign = (n: number) => {
  switch (n) {
    case 0:
      return "zero";
    default:
      return "other";
  }
};`,
    // kind という名前でも、文字列でないリテラルで分ける switch は判別可能な union の switch ではない
    ...["0", "-1", "+1", "true", "null"].map(
      (value) => `const level = (kind: unknown) => {
  switch (kind) {
    case ${value}:
      return "match";
    default:
      return "other";
  }
};`,
    ),
    // byethrow の Result の判別子 type はライブラリの都合で、自分で定義する判別子ではない
    `const show = (result: { type: "Success" } | { type: "Failure" }) => {
  switch (result.type) {
    case "Success":
      return "ok";
    default:
      return "ng";
  }
};`,
  ],
  invalid: [
    {
      code: area(
        "shape.kind",
        `    case "Circle":
      return shape.r;
    default:
      return 0;`,
      ),
      errors: [{ ...kindError, line: 6 }],
    },
    // すべての kind を並べていても、default は書かない
    {
      code: area(
        "shape.kind",
        `    case "Circle":
      return shape.r;
    case "Square":
      return shape.a;
    default:
      return 0;`,
      ),
      errors: [kindError],
    },
    // 定数の case でも見る
    {
      code: `const CIRCLE = "Circle";
${area(
  "shape.kind",
  `    case CIRCLE:
      return 1;
    default:
      return 0;`,
)}`,
      errors: [kindError],
    },
    // 判別子の書き方を変えても見る
    ...[
      "shape?.kind",
      'shape["kind"]',
      "shape!.kind",
      "shape.kind satisfies string",
      "(shape.kind)",
    ].map((discriminant) => ({
      code: area(
        discriminant,
        `    default:
      return 0;`,
      ),
      errors: [kindError],
    })),
    {
      code: `${shape}
const area = ({ kind }: Shape) => {
  switch (kind) {
    default:
      return 0;
  }
};`,
      errors: [kindError],
    },
  ],
});

const typeImport = /型の位置の import\("x"\) は依存の方向の検査が見ない/;
const opaqueDynamicImport = /文字列リテラルでない動的 import は依存の方向の検査が見ない/;

tester.run("no-hidden-import", rule("no-hidden-import"), {
  valid: [
    'import type { Auth } from "better-auth";',
    'const load = () => import("./session.ts");',
    'const load = () => import("./session.ts", { with: { type: "json" } });',
  ],
  invalid: [
    reported('type Auth = import("better-auth").Auth;', typeImport),
    reported('type Hono = typeof import("hono");', typeImport),
    reported("const load = () => import(`better-auth`);", opaqueDynamicImport),
    reported("const load = (name: string) => import(name);", opaqueDynamicImport),
    reported('const load = () => import("better-" + "auth");', opaqueDynamicImport),
  ],
});

const fixedWait = (what: string) =>
  new RegExp(`テストは固定の時間を待たない。${what.replaceAll(".", "\\.")} を使わず`);

tester.run("no-fixed-wait", rule("no-fixed-wait"), {
  valid: [
    // 出来事を待つ
    "await eventually(() => expect(received).toHaveLength(1));",
    "await new Promise((resolve) => ws.addEventListener('message', resolve, { once: true }));",
    "await new Promise((resolve) => requestIdleCallback(resolve));",
    // 時計を持たない偽物の時間を進める
    "vi.advanceTimersByTime(50);",
    // ファイルの中で値として宣言したものはグローバルではない
    "const setTimeout = (run: () => void) => run(); setTimeout(() => {});",
    "const wait = (clock: { setTimeout: (run: () => void) => void }) => clock.setTimeout(() => {});",
    "const scheduler = { wait: async () => {} }; await scheduler.wait(10);",
    "const globalThis = { setTimeout: (run: () => void) => run() }; globalThis.setTimeout(() => {});",
    "const window = { scheduler: { wait: async () => {} } }; await window.scheduler.wait(10);",
    "const global = { setTimeout: () => {} }; const { setTimeout } = global;",
    // 型の位置は待たない
    "let timer: ReturnType<typeof setTimeout> | undefined;",
    "type Promised = typeof setTimeout.__promisify__;",
    'import type { TimerOptions } from "node:timers/promises";',
    'import { type TimerOptions } from "node:timers/promises";',
    'import type { setTimeout } from "node:timers";',
    'import { setTimeout } from "./fake-timers.ts";',
    'import { setImmediate } from "node:timers";',
    // 引数で受け取った時計から取り出すのはよい
    "const wait = (clock: { setTimeout: () => void }) => { const { setTimeout } = clock; };",
    "const { setTimeout } = clock;",
  ],
  invalid: [
    reported(
      "const settle = () => new Promise((resolve) => setTimeout(resolve, 50));",
      fixedWait("setTimeout"),
    ),
    reported(
      "await new Promise((resolve) => globalThis.setTimeout(resolve, 50));",
      fixedWait("setTimeout"),
    ),
    reported(
      "await new Promise((resolve) => window.setTimeout(resolve, 50));",
      fixedWait("setTimeout"),
    ),
    reported("const poll = setInterval(check, 20);", fixedWait("setInterval")),
    // 呼ばずに参照する
    reported("const sleep = promisify(setTimeout);", fixedWait("setTimeout")),
    reported(
      'import { setTimeout } from "node:timers/promises";',
      fixedWait("node:timers/promises"),
    ),
    reported('import { setTimeout } from "timers/promises";', fixedWait("timers/promises")),
    reported(
      'const { setTimeout } = await import("node:timers/promises");',
      fixedWait("node:timers/promises"),
    ),
    // node:timers から取り出す
    reported('import { setTimeout } from "node:timers";', fixedWait("setTimeout")),
    reported('import { setInterval as poll } from "timers";', fixedWait("setInterval")),
    reported('import * as timers from "node:timers";', fixedWait("node:timers")),
    reported('import timers from "timers";', fixedWait("timers")),
    reported('const timers = await import("node:timers");', fixedWait("node:timers")),
    // 分割代入でグローバルから取り出す
    reported("const { setTimeout: sleep } = globalThis;", fixedWait("setTimeout")),
    reported("const { setInterval } = window;", fixedWait("setInterval")),
    reported("let sleep; ({ setTimeout: sleep } = self);", fixedWait("setTimeout")),
    reported(
      "const wait = ({ setTimeout: sleep } = globalThis) => sleep;",
      fixedWait("setTimeout"),
    ),
    reported("await scheduler.wait(50);", fixedWait("scheduler.wait")),
    reported("await globalThis.scheduler.wait(50);", fixedWait("scheduler.wait")),
    reported("const { wait } = scheduler;", fixedWait("scheduler.wait")),
    reported("const { wait: sleep } = globalThis.scheduler;", fixedWait("scheduler.wait")),
    reported("await page.waitForTimeout(500);", fixedWait("waitForTimeout")),
    reported("await page?.waitForTimeout(500);", fixedWait("waitForTimeout")),
    // Node の global、文字列のキー、オプショナルチェーン
    reported(
      "await new Promise((resolve) => global.setTimeout(resolve, 50));",
      fixedWait("setTimeout"),
    ),
    reported("const { setTimeout } = global;", fixedWait("setTimeout")),
    reported(
      'await new Promise((resolve) => globalThis["setTimeout"](resolve, 50));',
      fixedWait("setTimeout"),
    ),
    reported(
      "await new Promise((resolve) => globalThis?.setTimeout(resolve, 50));",
      fixedWait("setTimeout"),
    ),
    // 式のないテンプレートリテラルの動的 import
    reported(
      "const { setTimeout } = await import(`node:timers/promises`);",
      fixedWait("node:timers/promises"),
    ),
    // 型だけの宣言は、グローバルの値を隠さない
    reported(
      "type setTimeout = number; await new Promise((resolve) => setTimeout(resolve, 50));",
      fixedWait("setTimeout"),
    ),
    reported(
      'import type { setTimeout } from "./x.ts"; await new Promise((resolve) => setTimeout(resolve, 50));',
      fixedWait("setTimeout"),
    ),
  ],
});

/** 環境（env）がグローバルとして宣言しているタイマー。宣言（defs）を持たない変数の参照になる */
const testerWithGlobals = new RuleTester({
  languageOptions: {
    parserOptions: { lang: "ts" },
    globals: { setTimeout: "readonly", setInterval: "readonly" },
  },
});

testerWithGlobals.run("no-fixed-wait（環境がグローバルを宣言している）", rule("no-fixed-wait"), {
  valid: ["const setTimeout = (run: () => void) => run(); setTimeout(() => {});"],
  invalid: [
    reported("await new Promise((resolve) => setTimeout(resolve, 50));", fixedWait("setTimeout")),
    reported("const poll = setInterval(check, 20);", fixedWait("setInterval")),
  ],
});
