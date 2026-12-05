import type { KnipConfig } from "knip";

// Vite+ プラグイン（https://knip.dev/reference/plugins/vite-plus）は vite-plus が依存にあれば自動で有効になり、
// 各ワークスペースの vite.config.ts を読む。ここには誤検知の除外だけを書く。
export default {
  // 外部から取り込んだスキル（skills-lock.json で管理）。サンプルコードはどこからも import されない
  // Apple のネイティブアプリ（apps/apple）は Swift で、knip の対象ではない。Swift のビルド（.build/）が
  // 取ってくる依存（GRDB の SQLite の JS など）を、未使用のファイルとして数えてしまうので外す
  ignore: [".agents/**", "apps/apple/**"],
  workspaces: {
    ".": {
      // TLA+ の検査を走らせるスクリプト（スキル session-sync）。どこからも import されず、node で直接走らせる
      entry: ["formal/*/check.mjs"],
      // TLC は Java で動く。Java は npm の依存ではなく、PATH にあるものか mise で入れたものを使う
      ignoreBinaries: ["java"],
      // `vite` は vite-plus-core の別名（pnpm-workspace.yaml の catalog / overrides）。
      // コードからは import しないが、Vite+ が `vite` として解決できるようにルートにも置く
      ignoreDependencies: ["vite"],
    },
    "apps/web": {
      // E2E ランナー（e2e、docs/E2E.md）には knip のプラグインがないので、設定とテストを入口として教える
      // Service Worker（public/sw.js）は import されず、画面が URL で登録する（client/phase-notification.ts）
      // LP（landing.html）の入口は vite.config.ts の environments.client にあり、Vite+ プラグインが読まないので教える（ADR 0024）
      // この端末の記録先（device/index.ts）は、画面がまだ読み込んでいない。router から動的 import するまで入口として教える（Issue #85）
      // プレビューの Worker（preview-worker.ts）の入口は wrangler.preview.jsonc にあり、knip が読まないので教える（ADR 0025）
      // プライバシーポリシーと利用規約（privacy.html・terms.html）の CSS は HTML の <link> からだけ読まれ、knip が HTML を読まないので教える（Issue #167）
      entry: [
        "e2e.config.ts",
        "tests/**/*.e2e.ts",
        "public/sw.js",
        "src/client/landing/main.ts",
        "src/client/legal/legal.css",
        "src/device/index.ts",
        "src/server/preview-worker.ts",
      ],
      // `cloudflare:workers` は Workers ランタイムの組み込みモジュールで、npm パッケージではない
      ignoreDependencies: ["cloudflare"],
      // portless は公式の方針どおりプロジェクトの依存にせずグローバルに入れる（`dev:portless`、docs/E2E.md）
      ignoreBinaries: ["portless"],
    },
  },
} satisfies KnipConfig;
