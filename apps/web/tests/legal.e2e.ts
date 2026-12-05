import { test } from "@e2e-dev/web";
import { expect } from "e2e";

// プライバシーポリシー（`/privacy`）と利用規約（`/terms`）。ログインしていなくても見られ、LP・ログイン画面・
// アカウントのメニューからたどれる（Issue #167）

const CONTACT = "hello@nanaichi.app";

test("未ログインで /privacy を開くと、プライバシーポリシーと問い合わせ先が出る", async ({
  app,
  browser,
  screen,
}) => {
  await app.open("/privacy");
  await expect(browser).toHaveURL("/privacy");
  await expect(
    screen.getByRole("heading", { level: 1, name: "プライバシーポリシー" }),
  ).toBeVisible();
  await expect(screen.getByRole("heading", { name: "11. アカウントの削除" })).toBeAttached();
  await expect(screen.getByRole("link", { name: CONTACT }).first()).toHaveAttribute(
    "href",
    `mailto:${CONTACT}`,
  );
  await expect(screen.getByRole("link", { name: "利用規約" }).first()).toHaveAttribute(
    "href",
    "/terms",
  );
});

test("未ログインで /terms を開くと、利用規約と問い合わせ先が出る", async ({
  app,
  browser,
  screen,
}) => {
  await app.open("/terms");
  await expect(browser).toHaveURL("/terms");
  await expect(screen.getByRole("heading", { level: 1, name: "利用規約" })).toBeVisible();
  await expect(screen.getByRole("heading", { name: "第12条（準拠法と裁判管轄）" })).toBeAttached();
  await expect(screen.getByRole("link", { name: CONTACT }).first()).toHaveAttribute(
    "href",
    `mailto:${CONTACT}`,
  );
  await expect(screen.getByRole("link", { name: "プライバシーポリシー" }).first()).toHaveAttribute(
    "href",
    "/privacy",
  );
});

test("LP のフッターから、プライバシーポリシー・利用規約・問い合わせ先へたどれる", async ({
  app,
  browser,
  screen,
}) => {
  await app.open("/lp");
  const legal = screen.getByRole("navigation", { name: "サービスについて" });
  await expect(legal.getByRole("link", { name: "利用規約" })).toHaveAttribute("href", "/terms");
  await expect(legal.getByRole("link", { name: `お問い合わせ: ${CONTACT}` })).toHaveAttribute(
    "href",
    `mailto:${CONTACT}`,
  );
  await legal.getByRole("link", { name: "プライバシーポリシー" }).tap();
  await expect(browser).toHaveURL("/privacy");
  await expect(
    screen.getByRole("heading", { level: 1, name: "プライバシーポリシー" }),
  ).toBeVisible();
});

test("ログイン画面から、プライバシーポリシーと利用規約を新しいタブで開ける", async ({
  app,
  screen,
}) => {
  await app.open("/login");
  const legal = screen.getByRole("navigation", { name: "サービスについて" });
  const privacy = legal.getByRole("link", { name: "プライバシーポリシー" });
  await expect(privacy).toHaveAttribute("href", "/privacy");
  await expect(privacy).toHaveAttribute("target", "_blank");
  await expect(privacy).toHaveAttribute("rel", "noopener");
  const terms = legal.getByRole("link", { name: "利用規約" });
  await expect(terms).toHaveAttribute("href", "/terms");
  await expect(terms).toHaveAttribute("target", "_blank");
  await expect(terms).toHaveAttribute("rel", "noopener");
});

test(
  "アカウントのメニューから、プライバシーポリシーと利用規約を新しいタブで開ける",
  { session: "signedIn" },
  async ({ app, screen }) => {
    await app.open("/");
    await screen.getByRole("button", { name: "アカウント" }).tap();
    const privacy = screen.getByRole("menuitem", { name: "プライバシーポリシー" });
    await expect(privacy).toHaveAttribute("href", "/privacy");
    await expect(privacy).toHaveAttribute("target", "_blank");
    await expect(privacy).toHaveAttribute("rel", "noopener");
    await expect(privacy).toHaveAttribute("rel", "noopener");
    const terms = screen.getByRole("menuitem", { name: "利用規約" });
    await expect(terms).toHaveAttribute("href", "/terms");
    await expect(terms).toHaveAttribute("target", "_blank");
    await expect(terms).toHaveAttribute("rel", "noopener");
    await expect(terms).toHaveAttribute("rel", "noopener");
  },
);

test("ログインしていなくても、設定画面からプライバシーポリシーと利用規約を新しいタブで開ける", async ({
  app,
  screen,
}) => {
  await app.open("/");
  await screen.getByRole("button", { name: "設定" }).tap();
  const legal = screen.getByRole("navigation", { name: "サービスについて" });
  const privacy = legal.getByRole("link", { name: "プライバシーポリシー" });
  await expect(privacy).toHaveAttribute("href", "/privacy");
  await expect(privacy).toHaveAttribute("target", "_blank");
  await expect(privacy).toHaveAttribute("rel", "noopener");
  const terms = legal.getByRole("link", { name: "利用規約" });
  await expect(terms).toHaveAttribute("href", "/terms");
  await expect(terms).toHaveAttribute("target", "_blank");
  await expect(terms).toHaveAttribute("rel", "noopener");
});

test(
  "ログインしていると、設定画面からもプライバシーポリシーと利用規約を開ける",
  { session: "signedIn" },
  async ({ app, screen }) => {
    await app.open("/");
    await screen.getByRole("button", { name: "設定" }).tap();
    const legal = screen.getByRole("navigation", { name: "サービスについて" });
    await expect(legal.getByRole("link", { name: "プライバシーポリシー" })).toHaveAttribute(
      "href",
      "/privacy",
    );
    await expect(legal.getByRole("link", { name: "利用規約" })).toHaveAttribute("href", "/terms");
  },
);
