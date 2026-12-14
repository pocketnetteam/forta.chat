---
name: device-ai-loop
description: Iterate on a local-ai (C:\inetpub2026\localai) bug that only reproduces through the real Capacitor/Android bridge, using Forta Chat as the live consumer app on a connected device. Use when the user reports an AI-chat/local-ai bug seen on a real device, asks to test local-ai changes on-device, or says "run cap:run and see the AI errors" / "fix the local-ai build errors on device".
---

# device-ai-loop

Full rules: [`docs/plans/llama2/device-ai-loop.md`](../../../docs/plans/llama2/device-ai-loop.md) —
read it once per session before the first iteration, it has the Windows gradlew gotcha, adb-tap
coordinate math, and the current manifest-placeholder blocker. This file is just the checklist.

## Steps

1. **Confirm a device is present**: `& "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe" devices -l`
   — need one `device` line. No device → stop and tell the user, don't guess at emulator setup.
2. **Change `local-ai` source**, then verify cheaply before touching the device:
   ```
   cd C:\inetpub2026\localai
   npm run lint && npm run typecheck && npm run test:unit && npm run test:integration && npm run build
   ```
3. **Redeploy** (symlinked `file:` dep — no relink needed): `cd C:\inetpub2025\forta.chat && npm run cap:run`.
   Installs to the device, launches, captures a 12s logcat smoke window automatically
   (`scripts/run-android-device.mjs`) and flags crash signals / local-ai-related lines.
4. **Exercise the actual flow** — sidebar → swipe the filter-tab strip left to reveal `AI` → open/create
   a chat → watch the model gate. If doing this hands-off, drive it via
   `scripts/device-e2e/cdp-client.mjs` (`clickByText()`/`visibleTexts()` against the WebView's real DOM
   over Chrome DevTools Protocol) — not `adb shell input tap` + screenshots, which the doc's "Driving
   the UI" section explains lost a lot of time to stale-screen flakiness that CDP doesn't have.
   `scripts/device-e2e/verify-local-ai-settings.mjs` is a working example to copy the pattern from.
5. **Read the full log**: `adb logcat -d -v time | Select-String "local-ai|llama|LocalAi|Sqlite|transaction|Capacitor/Console"`
   (also saved to `forta.chat/logs/android-smoke-<ts>.log`, gitignored).
6. **Diagnose the owning repo**: `[LocalAiClient]`/native-plugin error shapes/anything under
   `local-ai/src/adapters/**` or `src/core/**` → fix in **local-ai**. `[ai-chat-store]`/
   `[local-ai-store]`/`[AiModelGate]`/anything under forta.chat's `src/entities/local-ai/**` or
   `src/entities/ai-chat/**` → fix in **forta.chat**.
7. **Repeat from step 2** until the target flow is clean. For a bug fixed in `local-ai`, also log it in
   `C:\inetpub2026\localai\docs\decisions.md` (see that file's "First real-device run" entry for the
   expected format) — these bugs are invisible to `local-ai`'s own `pnpm test`, so the ledger is the
   only record they were ever found.

## Don't

- Don't trust a green `local-ai` `pnpm test` as proof something works on-device — it only proves the
  Node-fake paths are correct (see the library's own README caveat).
- Don't invent a working `manifestUrl` to unblock model download testing without asking first — it's a
  known placeholder (`decisions.md` item 1), and standing up even a temporary local manifest+model
  host is a scope decision, not an implementation detail.
