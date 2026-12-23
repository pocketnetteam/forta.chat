# Browser UI checks with Playwright

Use Playwright for browser-level checks of the web UI, especially navigation,
responsive behavior, and interactions that span multiple Vue components.
Keep focused component and store logic in Vitest; Maestro continues to cover
the native Android WebView and device-only behavior.

## First run

```bash
npm install
npx playwright install chromium
npm run build
npm run test:e2e
```

The Playwright config serves the production build on
`http://127.0.0.1:4173`. Build after UI changes before running the browser
suite. Tests run in desktop Chromium (1440×900) and Android-sized mobile
Chromium (390×844). The first browser install is separate from `npm install`.

## Useful commands

```bash
npm run test:e2e                 # both viewports, headless
npm run test:e2e:ui               # Playwright's interactive test runner
npm run test:e2e:headed           # watch a regular browser run
npm run test:e2e:debug            # pause and inspect a test
npm run test:e2e:report           # open the last HTML report
npm run test:e2e:auth              # open Chromium for manual sign-in and save the session
npx playwright test -g "Russian"  # select a test by title
npx playwright show-trace <zip>   # inspect a retained failure trace
```

The `e2e/playwright` directory is isolated from Vitest's `src/**/*.test.ts`
collection. Tests should use accessible roles and labels first; use
`data-testid` only when the element has no stable user-facing name. Keep tests
independent of production accounts and external services by stubbing network
responses with `page.route`.

Failure screenshots, videos, and traces go to `test-results/playwright/`.
Those artifacts and the HTML report are ignored by Git. To add a screenshot
comparison for a stable visual contract, use `expect(page).toHaveScreenshot()`
and commit its generated baseline alongside the test.

## Authenticated browser flows

Before running an authenticated UI flow, check for
`playwright/.auth/user.json`. If it is missing or expired, run
`npm run test:e2e:auth`. Playwright opens a headed Chromium window at the welcome
screen; sign in there with a test account. The setup waits for the app to open
the chat and save an active Forta session, then writes a Playwright storage
state including local storage and IndexedDB. Re-run the authenticated test
after setup.

The saved state contains the account's private key and Matrix credentials in
browser storage. It is gitignored; treat it as a secret, use a throwaway test
account, and never commit or share the file. Do not ask the user to paste a
private key into chat. When an authenticated test has no valid saved state,
pause the test flow, ask the user to sign in through the opened browser, save
the state with `npm run test:e2e:auth`, then continue.

Authenticated specs can load the saved state with Playwright's built-in option:

```ts
test.use({ storageState: "playwright/.auth/user.json" });
```

## Scope and known limits

The starter smoke flow covers welcome/sign-in and public download pages. The
rest of the app boots Matrix state. Authenticated tests should use the ignored
local state created above with a throwaway test account, or a deliberate
service fixture; do not hardcode credentials or use a production account.
Changes to mobile WebView behavior still need the Android Maestro/device checks
because Chromium emulation does not model Capacitor plugins, system bars, or
keyboard ownership.
