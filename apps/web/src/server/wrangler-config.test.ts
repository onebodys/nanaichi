import { experimental_readRawConfig, unstable_readConfig } from "wrangler";
import { expect, test } from "vite-plus/test";

/**
 * デプロイの設定のうち、miniflare のテストでは確かめられないもの（ADR 0021）。
 */
const config = unstable_readConfig({ config: `${import.meta.dirname}/../../wrangler.jsonc` });

test("nanaichi.app をカスタムドメインにしたまま workers.dev も開いておき、古い URL を転送できる", () => {
  expect(config.routes).toEqual([{ pattern: "nanaichi.app", custom_domain: true }]);
  // wrangler は routes があると workers.dev を既定で止める。止まると転送が届かない
  expect(config.workers_dev).toBe(true);
});

test("判断モデルの AI バインディングは本番の Worker にだけある（ADR 0026）", () => {
  expect(config.ai?.binding).toBe("AI");
  const { rawConfig } = experimental_readRawConfig({
    config: `${import.meta.dirname}/../../wrangler.preview.jsonc`,
  });
  expect(rawConfig).not.toHaveProperty("ai");
});

test("プレビューの Worker はバインディングを持たず、本番の D1 と UserDO に届かない", () => {
  const { rawConfig } = experimental_readRawConfig({
    config: `${import.meta.dirname}/../../wrangler.preview.jsonc`,
  });

  // バインディングの種類を列挙すると、新しい種類を見落とす。許可した項目だけを持つことを確かめる
  expect(Object.keys(rawConfig).toSorted()).toEqual([
    "$schema",
    "assets",
    "compatibility_date",
    "main",
    "name",
    "observability",
    "preview_urls",
    "workers_dev",
  ]);
  expect(rawConfig.name).toBe("nanaichi-preview");
  expect(rawConfig.assets).not.toHaveProperty("binding");
});

test("レート制限は、ユーザーごとに10秒100回、ネイティブアプリのログインとログイン前の入口は IP ごとに60秒10回と20回（ADR 0018・0029・0038）", () => {
  // rate-limit.ts の Retry-After と rate-limit.workers.test.ts の上限は、この値に合わせている
  expect(config.ratelimits).toEqual([
    { name: "USER_RATE_LIMITER", namespace_id: "1001", simple: { limit: 100, period: 10 } },
    { name: "NATIVE_AUTH_RATE_LIMITER", namespace_id: "1002", simple: { limit: 10, period: 60 } },
    { name: "SIGN_IN_RATE_LIMITER", namespace_id: "1003", simple: { limit: 20, period: 60 } },
  ]);
});
