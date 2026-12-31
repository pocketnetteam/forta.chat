# Feature plans & design docs

Dated design/implementation plans. They are **historical**: useful for context and decisions, not current runbooks.

For living docs use:

- [AGENTS.md](../../AGENTS.md) — stack, architecture rules, verification
- [docs/agent/architecture.md](../agent/architecture.md), [docs/architecture-data-flow.md](../architecture-data-flow.md)
- [docs/android-local-build.md](../android-local-build.md) / [docs/ios-local-build.md](../ios-local-build.md)
- [docs/manual-verification.md](../manual-verification.md) — what still waits for a check on a device

Commands inside plans (e.g. `npm run lint`, old paths like `com/bastyon/chat`, `Podfile` / `App.xcworkspace`) may be stale — follow `AGENTS.md` for current verification. Unticked checkboxes in a plan do not mean the work is open: most plans were never ticked. The table below is the status.

## Status index (checked against the code, 2026-12-17)

**Open work**

| Plan | State | What is open |
|---|---|---|
| [2026-12-31-qr-connect-roadmap](2026-12-31-qr-connect-roadmap.md) | stages 0–1 done (Bastywin pairing) | 2: my QR code, scanner, person card; 3: joint test with Bastywin, device QA (`manual-verification.md`) |
| [2026-12-15-qr-login-roadmap](2026-12-15-qr-login-roadmap.md) | stages 0–3 implemented; build + 6221 tests passed | 4: `/code-review` skill unavailable (self-review done); 5: device QA (`manual-verification.md`) |
| [2026-12-03-performance-reliability](2026-12-03-performance-reliability.md) | closed 2026-12-07: stages 1, 6, 7, 8, 10, 12 done | stages 5, 4 deferred to a message-window plan (audit item 3); manual check of stage 6 |
| [AVATAR-UPLOAD-PEERTUBE](AVATAR-UPLOAD-PEERTUBE.md) | plan only; bug still live | avatar upload still posts to `pocketnet.app:8092`, which timed out again on 2026-12-03 — changing an avatar never completes |
| [2026-11-17-keyboard-ownership-refactor](2026-11-17-keyboard-ownership-refactor.md) | code landed (phases 1–3) | device QA: bulk forward IME, caption focus, GIF/search overlays — see `manual-verification.md` |
| [2026-11-08-local-node-proxy-networking](2026-11-08-local-node-proxy-networking.md) | code landed (+ boot offer + CORS relay + SDK rpc bridge) | device/browser QA (Local covers Api.rpc; ping stays remote) — see `manual-verification.md` |
| [2026-10-14-firebase-fortachat-migration](2026-10-14-firebase-fortachat-migration.md) | code in `7c99fe38`, switched off (release stays on `forta-chat`) | app_id + configs swap, Sygnal/APNs check, device check, iOS duplicates |
| [2026-10-13-peertube-hls-player](2026-10-13-peertube-hls-player.md) | stages 0–6 in code (committed `5b288cfb`, `f961304f`) | 7: device checks (`manual-verification.md`) |
| [2026-10-13-sdk-upstream-sliding-sync](2026-10-13-sdk-upstream-sliding-sync.md) | plan only; stage 0 decided (cache variant A) | stages 1–8: fork rebase in `C:\inetpub2022\matrix-js-sdk`, local test on Forta, usage docs, npm publish (owner) |
| [2026-10-11-resumable-media-download](2026-10-11-resumable-media-download.md) | plan only | everything; section 8 first (confirm prod runs `rebase/v1.148.0`, nginx owner) |
| [2026-10-10-delete-account](2026-10-10-delete-account.md) | stages 1–3 done | 4 (check on a test account, `manual-verification.md`) |
| [2026-10-08-background-voice-playback](2026-10-08-background-voice-playback.md) | stages 0–5 done (stage 0: plan defaults) | 6 (Android FGS; device prototype first), 7 (iOS audio session; check stage 5 lock screen first), 8 |
| [2026-10-02-decrypt-priority-roadmap](2026-10-02-decrypt-priority-roadmap.md) | stages 0–3, 5 done | 4 (decrypt only visible bubbles on open), 6 (partly), 7 (`fullRoomRefresh` 35 s) |
| [2026-10-03-initial-sync-lazy-members](2026-10-03-initial-sync-lazy-members.md) | phase I done (`5ff01d6d`), phase II cancelled | slow first `/sync`: stage 1A (proxy timeout, server side), response composition, variant D |
| [2026-08-29-registration-actions-sdk-migration](2026-08-29-registration-actions-sdk-migration.md) | not started | everything (tracks A and B) |
| [2026-06-30-android-chat-open-send-fix](2026-06-30-android-chat-open-send-fix.md) | phase 1 superseded by 2026-09-28; partly | write path: tasks 2.2–2.4 (not in code; send hangs fixed separately in `676f16a9`, `b790bed9`) |
| [2026-06-30-maestro-android-e2e](2026-06-30-maestro-android-e2e.md) | done differently (`e2e/README.md`) | `03-room-switch` flow |
| [2026-09-18-calls-handoff](2026-09-18-calls-handoff.md) | branch merged (PR #253) | items without ✅ in «Открытые задачи»: CI build for real bug reports, TURN 443, release + report recount, OEM devices, Tor binary |
| [TURN-443-REQUEST](TURN-443-REQUEST.md) | request to homeserver admins | TURN over TLS on 443 |
| [ios/](ios/README.md) | source done; extension targets not wired | Share Extension + NSE Xcode targets missing from `App.xcodeproj`, Sygnal pushers, NSE decrypt, AASA check — see its status table |
| [electron/](electron/README.md) | shipping | user install doc, `electron.d.ts`, IPC tests, signing checks (`ci-desktop.md`) |
| [llama2/](llama2/README.md) | phases 1–7, perf tuning, multi-model done | device QA (`qa-checklist-phase7.md`), phase R (RAG) |
| [tor/forta-chat-tor-integration-plan](tor/forta-chat-tor-integration-plan.md) | phases done | unit tests for `TorRouteDecider.kt`; first-run defaults (product decision) |

**Done**

| Plan | Notes |
|---|---|
| [2026-09-28-chat-open-local-first](2026-09-28-chat-open-local-first.md) | stages 0–4; device measurements pending in `manual-verification.md` |


## Deleted plans

Removed 2026-12-03: `dexiemigration/general.md` (a draft for dropping Dexie, which contradicts the Dexie-first architecture and was never started), plus root-level leftovers `agent-changelog.md` (agent review log from 2026-03) and `scratch_full.diff` (a committed scratch diff). Read them with `git show b790bed9:<path>`.

Removed 2026-10-05: the plans dated 2026-02 … 2026-04 and `llama/` (the first local-AI plan, replaced by
`llama2/`). Of the dated plans, 28 were spot-checked as shipped or superseded (sticker packs from the youth-chat
pack were removed later, `8b0d0675`); 8 were never reconciled with the code: read-watermarks,
chat-list-consistency-fix, message-overlap-fix, perf-cascade-elimination, telegram-like-scroll, perf-first-launch,
fix-android-recording, perf-large-accounts. Restore any of them from
the last commit that had it:

```bash
git show 5ce16751:docs/plans/<file>.md          # read
git ls-tree -r --name-only 5ce16751 docs/plans   # full list
```
