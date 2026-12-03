import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import config from "../vite.config.ts";

/**
 * 固定の時間を待たない（nanaichi/no-fixed-wait、AGENTS.md §1）が、vite.config.ts の設定どおりにテストのファイルに
 * 効き、アプリのコードに効かないことを確かめる。一時ディレクトリにリポジトリと同じ並びで固定の時間を待つファイルを置き、
 * その設定だけを効かせた Oxlint で検査する（dependency-direction.test.ts と同じやり方）
 */

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const vp = join(
  dirname(createRequire(import.meta.url).resolve("vite-plus/package.json")),
  "bin/vp",
);
const plugin = fileURLToPath(new URL("nanaichi-plugin.ts", import.meta.url));

/** vite.config.ts の上書きのうち、nanaichi/no-fixed-wait だけを取り出したもの */
const fixedWaitOverrides = (config.lint?.overrides ?? []).flatMap(({ files, rules }) => {
  const rule = rules?.["nanaichi/no-fixed-wait"];
  return rule === undefined ? [] : [{ files, rules: { "nanaichi/no-fixed-wait": rule } }];
});

/** リポジトリの直下からのパス */
const checked = [
  "apps/web/src/domain/probe.test.ts",
  "apps/web/src/client/probe.test.tsx",
  "apps/web/src/server/probe.workers.test.ts",
  "apps/web/src/server/workers-test-harness.ts",
  "apps/web/src/server/native-auth-test-flow.ts",
  "apps/web/src/client/probe-test-harness.ts",
  "apps/web/src/testing/golden.ts",
  "apps/web/tests/probe.e2e.ts",
  "apps/web/tests/page-clock.ts",
  "lint/probe.test.ts",
  "scripts/probe.test.ts",
];
const unchecked = [
  "apps/web/src/client/sync-connection.ts",
  "apps/web/src/client/load-retry.ts",
  "apps/web/src/server/user-do.ts",
  "apps/web/src/server/test-auth.ts",
  "apps/web/e2e.config.ts",
];

const source = "export const wait = () => new Promise((resolve) => setTimeout(resolve, 50));\n";

/** Oxlint の JSON の出力。ここで使う項目だけを書く */
type LintReport = { diagnostics: { code: string; filename: string }[] };

/** 設定の誤りなどで JSON が出なかったときは、Oxlint の stderr を添えて落とす */
const parseReport = (stdout: string, stderr: string): LintReport => {
  try {
    return JSON.parse(stdout);
  } catch (cause) {
    throw new Error(`vp lint の出力が JSON でない\nstdout: ${stdout}\nstderr: ${stderr}`, {
      cause,
    });
  }
};

/** 固定の時間を待つことで落とされたファイル（リポジトリの直下からのパス） */
const reported = new Set<string>();
let workDir = "";

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), "nanaichi-lint-"));
  const configPath = join(workDir, ".oxlintrc.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      jsPlugins: [{ name: "nanaichi", specifier: plugin }],
      overrides: fixedWaitOverrides,
    }),
  );
  const paths = [...checked, ...unchecked].map((file) => {
    const path = join(workDir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
    return path;
  });
  // vp lint は作業ディレクトリがワークスペースの中でないと動かないので、リポジトリの直下で動かす
  const lint = spawnSync(process.execPath, [vp, "lint", "-c", configPath, "-f", "json", ...paths], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (lint.error !== undefined) throw lint.error;
  for (const { code, filename } of parseReport(lint.stdout, lint.stderr).diagnostics) {
    if (code === "nanaichi(no-fixed-wait)") reported.add(filename.slice(workDir.length + 1));
  }
}, 30_000);

afterAll(() => {
  if (workDir !== "") rmSync(workDir, { recursive: true, force: true });
});

describe("固定の時間を待たない（vite.config.ts の nanaichi/no-fixed-wait）", () => {
  it.each(checked)("テストのファイル %s では落ちる", (file) => {
    expect(reported.has(file)).toBe(true);
  });

  it.each(unchecked)("アプリのコード %s では落ちない", (file) => {
    expect(reported.has(file)).toBe(false);
  });
});
