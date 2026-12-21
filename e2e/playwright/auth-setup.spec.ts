import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { expect, test } from "@playwright/test";

const AUTH_STATE_FILE = resolve(process.cwd(), "playwright/.auth/user.json");
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

// The user enters a private key in this browser context; do not record page
// snapshots, screenshots, or video that could capture the credential.
test.use({ trace: "off", screenshot: "off", video: "off" });

test("sign in manually and save the authenticated browser state", async ({ page }) => {
  test.setTimeout(LOGIN_TIMEOUT_MS + 30_000);

  console.log(
    "Sign in in the opened Chromium window. The session is saved after Forta opens the chat.",
  );
  await page.goto("/#/welcome", { waitUntil: "commit" });

  await page.waitForFunction(
    () => {
      let sessions: unknown;
      let activeAddress: unknown;
      try {
        sessions = JSON.parse(localStorage.getItem("forta-chat:sessions") ?? "[]");
        activeAddress = JSON.parse(localStorage.getItem("forta-chat:activeAccount") ?? "null");
      } catch {
        return false;
      }

      if (
        !location.hash.startsWith("#/chat") ||
        !Array.isArray(sessions) ||
        typeof activeAddress !== "string"
      ) {
        return false;
      }

      return sessions.some((session: unknown) => {
        if (typeof session !== "object" || session === null) return false;
        const stored = session as { address?: unknown; privateKey?: unknown };
        return (
          stored.address === activeAddress &&
          typeof stored.privateKey === "string" &&
          stored.privateKey.length > 0
        );
      });
    },
    null,
    { timeout: LOGIN_TIMEOUT_MS },
  );

  await expect(page).toHaveURL(/#\/chat(?:$|[/?])/);
  await mkdir(dirname(AUTH_STATE_FILE), { recursive: true });
  await page.context().storageState({
    path: AUTH_STATE_FILE,
    indexedDB: true,
  });

  console.log("Authenticated Playwright state saved locally.");
});
