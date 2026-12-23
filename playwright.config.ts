import { defineConfig } from "@playwright/test";

const isCi = Boolean(process.env.CI);
const isAuthSetup = process.env.PLAYWRIGHT_AUTH_SETUP === "1";

export default defineConfig({
  testDir: "./e2e/playwright",
  testMatch: isAuthSetup ? "**/auth-setup.spec.ts" : "**/*.spec.ts",
  ...(isAuthSetup ? {} : { testIgnore: ["**/auth-setup.spec.ts"] }),
  fullyParallel: false,
  forbidOnly: isCi,
  retries: isCi ? 1 : 0,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 120_000 },
  reporter: isAuthSetup ? "list" : [
    ["list"],
    ["html", { outputFolder: "playwright-report", open: "never" }],
  ],
  outputDir: "./test-results/playwright",
  use: {
    baseURL: "http://127.0.0.1:4173",
    locale: "en-US",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    testIdAttribute: "data-testid",
  },
  projects: [
    {
      name: "desktop-chromium",
      use: {
        browserName: "chromium",
        viewport: { width: 1440, height: 900 },
      },
    },
    {
      name: "mobile-chromium",
      use: {
        browserName: "chromium",
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 1,
        isMobile: true,
        hasTouch: true,
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 " +
          "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
      },
    },
  ],
  webServer: {
    command: "node ./node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port 4173 --strictPort",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: !isCi && !isAuthSetup,
    timeout: 120_000,
  },
});
