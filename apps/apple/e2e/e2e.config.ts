import type { E2EConfig } from "e2e";
import { mobile } from "@e2e-dev/mobile";

// iPhone のアプリを iOS のシミュレーターで動かす E2E テスト（https://e2e.tester.army、Issue #75）。
// アプリのビルドとシミュレーターの用意は scripts/e2e.sh がして、シミュレーターを E2E_IPHONE_SIMULATOR で渡す。
// agent.* のステップは使わないので、モデルの設定はない
export default {
  tests: "tests/**/*.e2e.ts",
  // markdown は `.e2e/summary.md` を書く。CI はこれを Step Summary に出す
  reporters: ["list", "markdown"],
  workers: 1,
  targets: [
    {
      name: "iphone",
      engine: mobile({ platform: "ios", device: process.env.E2E_IPHONE_SIMULATOR }),
      app: {
        bundleId: "app.nanaichi.ios",
        // 開くたびに、テスト用の記録を空にし、時計を8倍で進め、ジャーナルから集中への切り替わりを手動にし、通知を出さない
        // 設定にする（デバッグのビルドにだけある起動のしかた、Shared/DeviceLaunch.swift と NanaichiPhone/NanaichiPhoneApp.swift）。
        // 8倍なら集中は53秒、ジャーナルは7.5秒、休憩は38秒。ジャーナルが終わっても切り替え待ちで止まるので、短いジャーナルの間に
        // 書ききれなくても先へ進まない。通知を出す設定のままだと、開始したときに許可を求める OS の画面が出て、その間は
        // agent-device が画面を読めない
        launchArguments: Object.entries({
          NANAICHI_TIME_SCALE: "8",
          NANAICHI_DATABASE: "e2e-phone.sqlite",
          NANAICHI_RESET_DATABASE: "1",
          NANAICHI_RESET_DEFAULTS: "1",
          NANAICHI_APPEARANCE: "Light",
          NANAICHI_MANUAL_ADVANCE: "JournalToFocus",
          NANAICHI_NOTIFICATION: "0",
        }).flatMap(([name, value]) => [`-${name}`, value]),
      },
    },
  ],
} satisfies E2EConfig;
