/// <reference lib="dom" />
// ページの中で fetch を呼ぶので、ブラウザの型（DOM）を使う
import type { Browser } from "@e2e-dev/web";

type FlagshipApp = Readonly<{ id: string; bindings: ReadonlyArray<string> }>;
type FlagshipFlag = Readonly<{
  key: string;
  rules: ReadonlyArray<
    Readonly<{
      serve_variation?: unknown;
      conditions: ReadonlyArray<Readonly<{ attribute?: unknown; value?: unknown }>>;
    }>
  >;
}>;

/**
 * 開いているページでログインしている人の ToDo の機能フラグ（ADR 0038）を、開発サーバーのローカルのフラグストアで
 * オンかオフにする。Local Explorer の API（`/cdn-cgi/local/explorer/api/flagship`）で、フラグ `tasks` のルール
 * （`userId in [...]`）にこの人の ID を足すか、外す。ローカルのフラグストアは実行のあいだで残るので、ほかの人の ID は残す。
 * 画面は読み込んだときにフラグを読むので、切り替えたらページを開き直す
 */
export const setTaskFlag = (browser: Browser, on: boolean): Promise<null> =>
  browser.evaluate(async (turnOn: boolean) => {
    const api = "/cdn-cgi/local/explorer/api/flagship/apps";
    const send = async (path: string, method: string, body?: unknown) => {
      const res = await fetch(path, {
        method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!res.ok) {
        throw new Error(`${method} ${path} が ${res.status}: ${await res.text()}`);
      }
      const json: { result: unknown } = await res.json();
      return json.result;
    };
    const me: { user: { id: string } } = await (await fetch("/api/me")).json();
    const apps: ReadonlyArray<FlagshipApp> = await send(api, "GET").then((result) =>
      Array.isArray(result) ? result : [],
    );
    const appId = apps.find((app) => app.bindings.includes("FLAGS"))?.id;
    if (appId === undefined) {
      throw new Error("ローカルのフラグストアに FLAGS の app がない");
    }
    const flags: ReadonlyArray<FlagshipFlag> = await send(`${api}/${appId}/flags`, "GET").then(
      (result) => (Array.isArray(result) ? result : []),
    );
    const current = flags.find((flag) => flag.key === "tasks");
    // オンにしている人の ID。`on` を出すルールの `userId` の条件から読む。`in` は ID の配列、
    // Local Explorer で作った `equals` は ID の文字列
    const others = (current?.rules ?? [])
      .filter((rule) => rule.serve_variation === "on")
      .flatMap((rule) => rule.conditions)
      .filter((condition) => condition.attribute === "userId")
      .flatMap((condition) =>
        Array.isArray(condition.value) ? condition.value : [condition.value],
      )
      .filter((id): id is string => typeof id === "string" && id !== me.user.id);
    const ids = [...new Set(turnOn ? [...others, me.user.id] : others)];
    const rules =
      ids.length === 0
        ? []
        : [
            {
              priority: 1,
              conditions: [{ attribute: "userId", operator: "in", value: ids }],
              serve_variation: "on",
            },
          ];
    await (current === undefined
      ? send(`${api}/${appId}/flags`, "POST", {
          key: "tasks",
          enabled: true,
          default_variation: "off",
          variations: { on: true, off: false },
          rules,
        })
      : // Local Explorer で無効にしたり既定を on にしたりしてあっても、ルールだけで決まるように戻す
        send(`${api}/${appId}/flags/tasks`, "PATCH", {
          enabled: true,
          default_variation: "off",
          rules,
        }));
    return null;
  }, on);
