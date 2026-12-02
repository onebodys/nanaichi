import { copyFile, mkdir } from "node:fs/promises";
import { test, type Device } from "@e2e-dev/mobile";
import { expect, type App, type Screen } from "e2e";

/** e2e.config.ts の app.bundleId */
const BUNDLE_ID = "app.nanaichi.ios";

/** 撮った画面の置き場所。CI が apps/web/scripts/screenshot-gallery.ts でここから一覧の HTML を作る */
const SCREENSHOT_DIR = ".e2e/screenshots";

/** 時計は8倍（e2e.config.ts）。そのフェーズの長さ（分）が過ぎるのを、操作の遅れを足して待つ長さ（ミリ秒） */
const phaseTimeout = (minutes: number) => (minutes * 60 * 1000) / 8 + 20_000;

/**
 * 起動の引数（デバッグのビルドにだけある起動のしかた、Shared/DeviceLaunch.swift と NanaichiPhone/NanaichiPhoneApp.swift）。
 * テスト用の記録を使い、時計を `origin` から8倍で進め、ジャーナルから集中への切り替わりを手動にし、通知を出さない設定で読む。
 * 8倍なら集中は53秒、ジャーナルは7.5秒、休憩は38秒。ジャーナルが終わっても切り替え待ちで止まるので、短いジャーナルの間に
 * 書ききれなくても先へ進まない。通知を出す設定のままだと、開始したときに許可を求める OS の画面が出て、その間は agent-device が
 * 画面を読めない。開き直しても時刻が続くよう、同じテストの中の起動には同じ `origin` を渡す。`reset` なら記録と設定を空にする
 */
const launchArguments = (options: {
  origin: number;
  reset: boolean;
  appearance: "Light" | "Dark";
}) =>
  Object.entries({
    NANAICHI_TIME_SCALE: "8",
    NANAICHI_TIME_ORIGIN: String(options.origin),
    NANAICHI_DATABASE: "e2e-phone.sqlite",
    NANAICHI_RESET_DATABASE: options.reset ? "1" : "0",
    NANAICHI_RESET_DEFAULTS: options.reset ? "1" : "0",
    NANAICHI_APPEARANCE: options.appearance,
    NANAICHI_MANUAL_ADVANCE: "JournalToFocus",
    NANAICHI_NOTIFICATION: "0",
  }).flatMap(([name, value]) => [`-${name}`, value]);

/** アプリを終了してから、`options` の起動のしかたで開く */
const launch = (device: Device, options: Parameters<typeof launchArguments>[0]) =>
  device.openApp(BUNDLE_ID, { relaunch: true, launchArguments: launchArguments(options) });

/** 画面を撮り、再試行しても同じ名前になる場所へコピーする */
const capture = async (app: App, name: string) => {
  const path = await app.screenshot(name);
  await mkdir(SCREENSHOT_DIR, { recursive: true });
  await copyFile(path, `${SCREENSHOT_DIR}/${name}.png`);
};

/**
 * 記入のシートのツールバーのボタン（`journal.send`・`journal.close`）。CI のシミュレーターでは、ツールバーの項目と中のボタンが
 * 同じ識別子で2つ出て識別子だけでは1つに決まらないので、ボタンの名前で探す
 */
const sheetButton = (screen: Screen, name: "送信" | "閉じる") =>
  screen.getByRole("button", { name });

/** ジャーナルに入って自動で開いた記入のシートを、書かずに閉じる */
const closeJournalSheet = async (screen: Screen) => {
  const close = sheetButton(screen, "閉じる");
  await expect(close).toBeVisible({ timeout: phaseTimeout(7) });
  await close.tap();
  await expect(close).toBeHidden();
};

// XCUITest の PhoneTimerTests.testOneRoundOnTheDeviceRecordStore と同じユースケース
test(
  "この端末の記録先で1ラウンドを進め、ジャーナルを記入し、開き直しても続き、終了するとまとめに記入が数えられる",
  { timeout: 15 * 60 * 1000 },
  async ({ app, device, screen }) => {
    const phase = screen.getByTestId("timer.phase");
    const position = screen.getByTestId("timer.position");
    // 最初の起動は app.open() で済ませておく。準備のすぐあとの CI のシミュレーターでは、引数を付けた device.openApp での
    // 最初の起動が操作の上限（30秒）を超えたり、ランナーの watchdog に当たったりした（#157）。最初を app.open() で開いて
    // いた前の版では、これで落ちなかった
    await app.open();
    const origin = Date.now();
    await launch(device, { origin, reset: true, appearance: "Light" });
    const start = screen.getByTestId("timer.start");
    await expect(start).toBeVisible({ timeout: 30_000 });
    await capture(app, "01-開始前");

    await start.tap();
    await expect(phase).toHaveText("集中");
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
    await sheetButton(screen, "送信").tap();
    await expect(body).toHaveValue("");
    await sheetButton(screen, "閉じる").tap();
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

    // 終了して開き直しても、同じ記録からセッションが続く（ダークの見た目もここで確かめる）
    await launch(device, { origin, reset: false, appearance: "Dark" });
    await expect(phase).toHaveText("集中", { timeout: 30_000 });
    await expect(position).toHaveText("2ラウンド目・1セット目");
    await capture(app, "09-開き直したあと（ダーク）");

    await screen.getByTestId("operation.End").tap();
    await expect(screen.getByTestId("summary.title")).toBeVisible();
    await expect(screen.getByTestId("summary.completedSets")).toHaveText("3");
    await expect(screen.getByTestId("summary.entries")).toHaveText("1");
    await expect(screen.getByTestId("summary.focusTime")).toHaveText("21分");
    await capture(app, "10-セッションのまとめ");
  },
);
