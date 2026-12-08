import { defineConfig } from "@playwright/test";

/**
 * 画面の E2E テスト（docs/testing は docs/project-handoff.md を参照）。
 * api / worker / web を起動した状態で実行する。Claude / YouTube は mock（API キーを渡さない）。
 * - E2E_BASE_URL: web の URL（既定 http://localhost:3000）
 * - E2E_EMAIL / E2E_PASSWORD: seed で作った OWNER（CI では実行ごとにランダムなパスワードを作る）
 * - PW_CHROMIUM_PATH: 既にある Chromium を使う場合のパス（省略時は playwright install したもの）
 */
const chromiumPath = process.env["PW_CHROMIUM_PATH"];

export default defineConfig({
  testDir: "tests",
  timeout: 180_000,
  expect: { timeout: 15_000 },
  retries: 0,
  workers: 1,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  outputDir: "test-results",
  use: {
    baseURL: process.env["E2E_BASE_URL"] ?? "http://localhost:3000",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    ...(chromiumPath ? { launchOptions: { executablePath: chromiumPath } } : {}),
  },
  projects: [
    {
      // スマホ幅（docs: 375px で横スクロールしないこと）
      name: "mobile-375",
      use: {
        browserName: "chromium",
        viewport: { width: 375, height: 812 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
});
