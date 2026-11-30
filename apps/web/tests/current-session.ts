/** `cookie` でログインしているアカウントの、いまのセッションの ID。セッションがなければ undefined */
export const currentSessionId = async (
  baseUrl: string,
  cookie: string,
): Promise<string | undefined> => {
  const current: unknown = await (
    await fetch(new URL("/api/session/current", baseUrl), { headers: { cookie } })
  ).json();
  if (typeof current !== "object" || current === null || !("session" in current)) {
    return undefined;
  }
  const { session } = current;
  return typeof session === "object" &&
    session !== null &&
    "id" in session &&
    typeof session.id === "string"
    ? session.id
    : undefined;
};

/** 前の実行のセッションが残っていれば終了しておく（docs/E2E.md） */
export const endLeftoverSession = async (baseUrl: string, cookie: string): Promise<void> => {
  const session = await currentSessionId(baseUrl, cookie);
  if (session === undefined) {
    return;
  }
  await fetch(new URL("/api/session/commands", baseUrl), {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ id: crypto.randomUUID(), kind: "End", session }),
  });
};
