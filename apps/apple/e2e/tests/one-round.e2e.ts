import { copyFile, mkdir } from "node:fs/promises";
import { test, type Device } from "@e2e-dev/mobile";
import { expect, type App, type Screen } from "e2e";

/** 撮った画面の置き場所。CI が apps/web/scripts/screenshot-gallery.ts でここから一覧の HTML を作る */
const SCREENSHOT_DIR = ".e2e/screenshots";

/** 時計は8倍（e2e.config.ts）。そのフェーズの長さ（分）が過ぎるのを、操作の遅れを足して待つ長さ（ミリ秒） */
const phaseTimeout = (minutes: number) => (minutes * 60 * 1000) / 8 + 20_000;

/** 画面を撮り、再試行しても同じ名前になる場所へコピーする */
const capture = async (app: App, name: string) => {
  const path = await app.screenshot(name);
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  await copyFile(path, `${SCREENSHOT_DIR}/${name}.png`);
};

/**
 * 初めて開始したときに出る、通知の許可を求める OS の画面で許可する。テストの初めにアプリを入れ直すので、いつも出る。
 * 開始してから出るまでに十数秒かかることがある。出ている間は画面の要素を読めず（agent-device の snapshot が失敗する）、
 * expect で待てないので、30秒まで1秒ごとに許可し直す。出る前の失敗も report.json に device.alert の失敗として残る
 */
const allowNotifications = async (device: Device) => {
  for (let waited = 0; ; waited += 1_000) {
    try {
      await device.alert("accept");
      return;
    } catch (error) {
      if (waited >= 30_000) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
};

/** ジャーナルに入って自動で開いた記入のシートを、書かずに閉じる */
const closeJournalSheet = async (screen: Screen) => {
  const close = screen.getByTestId("journal.close");
  await expect(close).toBeVisible({ timeout: phaseTimeout(7) });
  await close.tap();
  await expect(close).toBeHidden();
};

// XCUITest の PhoneTimerTests.testOneRoundOnTheDeviceRecordStore と同じユースケース
test(
  "この端末の記録先で1ラウンドを進め、ジャーナルを記入して終了するとまとめに記入が数えられる",
  { timeout: 15 * 60 * 1000 },
  async ({ app, device, screen }) => {
    const phase = screen.getByTestId("timer.phase");
    const position = screen.getByTestId("timer.position");

    // 入れ直して通知の許可を答えていない状態に戻す（シミュレーターでは通知の許可を前もって与えられない。simctl privacy が断る）
    await device.installApp(undefined, { reinstall: true });
    await app.open();
    const start = screen.getByTestId("timer.start");
    await expect(start).toBeVisible({ timeout: 30_000 });
    await capture(app, "01-開始前");

    await start.tap();
    await expect(phase).toHaveText("集中");
    await allowNotifications(device);
    await expect(position).toHaveText("1ラウンド目・1セット目");
    await capture(app, "02-集中中");

    await screen.getByTestId("operation.Pause").tap();
    await expect(screen.getByTestId("timer.paused")).toBeVisible();
    await capture(app, "03-一時停止中");
    await screen.getByTestId("operation.Resume").tap();
    await expect(screen.getByTestId("timer.paused")).toBeHidden();

    // ジャーナルに入ると記入のシートが開く。書いて送り、シートを閉じると、ジャーナルが終わって集中を始めるのを待っている
    const body = screen.getByTestId("journal.body");
    await expect(body).toBeVisible({ timeout: phaseTimeout(7) });
    await body.fill("1セット目の振り返り");
    await expect(body).toHaveValue("1セット目の振り返り");
    await capture(app, "04-ジャーナルを書いている");
    await screen.getByTestId("journal.send").tap();
    await expect(body).toHaveValue("");
    await screen.getByTestId("journal.close").tap();
    await expect(body).toBeHidden();
    const advance = screen.getByTestId("operation.Advance");
    await expect(advance).toBeVisible({ timeout: phaseTimeout(1) });
    await expect(phase).toHaveText("切り替え待ち");
    await capture(app, "05-記入して切り替え待ち");
    await advance.tap();
    await expect(position).toHaveText("1ラウンド目・2セット目");
    await expect(phase).toHaveText("集中");

    // 2セット目のジャーナルのあとも切り替え待ちになるので進める。3セット目のジャーナルのあとは休憩に自動で入る
    await closeJournalSheet(screen);
    await expect(advance).toBeVisible({ timeout: phaseTimeout(1) });
    await advance.tap();
    await expect(position).toHaveText("1ラウンド目・3セット目");
    await closeJournalSheet(screen);
    await expect(phase).toHaveText("休憩", { timeout: phaseTimeout(1) });
    await capture(app, "06-休憩");
    await expect(position).toHaveText("2ラウンド目・1セット目", { timeout: phaseTimeout(5) });
    await expect(phase).toHaveText("集中");
    await capture(app, "07-次のラウンドの集中");

    await screen.getByTestId("operation.Abort").tap();
    await expect(phase).toHaveText("待機");
    await expect(screen.getByTestId("timer.idle")).toBeVisible();
    await capture(app, "08-中断して待機");
    await screen.getByTestId("operation.RestartFocus").tap();
    await expect(phase).toHaveText("集中");

    await screen.getByTestId("operation.End").tap();
    await expect(screen.getByTestId("summary.title")).toBeVisible();
    await expect(screen.getByTestId("summary.completedSets")).toHaveText("3");
    await expect(screen.getByTestId("summary.entries")).toHaveText("1");
    await expect(screen.getByTestId("summary.focusTime")).toHaveText("21分");
    await capture(app, "09-セッションのまとめ");
  },
);
