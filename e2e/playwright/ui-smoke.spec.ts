import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  // Public download pages do not consume the legacy Bastyon script globals.
  // Stub them so page load is deterministic and independent of those bundles.
  await page.route("**/js/**", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: "",
    }),
  );

  // Keep the public landing page independent from GitHub availability and API limits.
  await page.route(
    "https://api.github.com/repos/pocketnetteam/forta.chat/releases/latest",
    (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ tag_name: "v1.2.3", assets: [] }),
      }),
  );
});

test("download landing opens the all-platforms page", async ({ page }) => {
  await page.goto("/#/download", { waitUntil: "commit" });

  await expect(
    page.getByRole("heading", { level: 1, name: "Your Fortress of Private Communication" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "All platforms" }).first().click();

  await expect(
    page.getByRole("heading", { level: 1, name: "Download Forta Chat" }),
  ).toBeVisible();
});

test("download landing can switch to Russian", async ({ page }) => {
  await page.goto("/#/download", { waitUntil: "commit" });

  await page.getByRole("button", { name: "RU", exact: true }).click();

  await expect(
    page.getByRole("heading", { level: 1, name: "Ваша крепость приватного общения" }),
  ).toBeVisible();
});

test("download landing fits the viewport without horizontal overflow", async ({ page }) => {
  await page.goto("/#/download", { waitUntil: "commit" });
  await expect(
    page.getByRole("heading", { level: 1, name: "Your Fortress of Private Communication" }),
  ).toBeVisible();

  const hasHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(hasHorizontalOverflow).toBe(false);
});

test("welcome gets started into sign in and validates an empty key", async ({ page }) => {
  await page.goto("/#/welcome", { waitUntil: "commit" });

  await page.getByRole("button", { name: "Get Started" }).click();
  await expect(
    page.getByRole("heading", { level: 1, name: "Sign In", exact: true }),
  ).toBeVisible();

  await expect(page.getByTestId("private-key-input")).toBeVisible();
  await page.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(page.getByText("Please enter a private key or mnemonic")).toBeVisible();
});
