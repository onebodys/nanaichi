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
        // 起動の引数（デバッグのビルドにだけある起動のしかた）は、開き直しても時刻が続くよう、テストが起動のたびに渡す
        // （tests/one-round.e2e.ts の launchArguments）
      },
    },
  ],
} satisfies E2EConfig;
