import type { E2EConfig } from "e2e";
import { mobile } from "@e2e-dev/mobile";
import { launchArguments } from "./launch.ts";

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
        // app.open() のたびに、記録と設定を空にして開く（起動の引数は launch.ts）
        launchArguments: launchArguments({ reset: true, appearance: "Light" }),
      },
    },
  ],
} satisfies E2EConfig;
