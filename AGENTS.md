# AGENTS.md — Forta Chat

> Canonical guide for AI agents working in this repo. Keep it current: when architecture or conventions change, update this file in the same session. `CLAUDE.md` only imports it. Detail lives in `docs/agent/*.md` and `docs/*.md`; keep this hub short.

## Project

**Forta Chat** is a decentralized E2E messenger on Matrix (fork `matrix-js-sdk-bastyon`) with local-first storage (Dexie), WebRTC calls, and login by Bastyon private key.

Platforms: Web, Electron (Windows / macOS / Linux), Android 7.0+ (minSdk 24), iOS 15+.

**Core value:** messages and media live on the device; sync and crypto work offline-first; UX is equally stable on Web, desktop, and mobile (including old Android WebView).

Constraints:
- Devices: Android API 24+ and iOS 15+; account for WebView / WKWebView differences.
- Approach: fixes and targeted improvements, no refactoring for its own sake.
- Data: Dexie is the single source of truth; do not duplicate server state in Pinia as a second source of truth.

## Support triage

For a potentially serious delivery failure, especially repeated failures across clients, leave the reply to the maintainer. Summarize the affected message types, clients, time window and evidence already available. Distinguish a queued message from a confirmed delivery failure. Avoid attributing a media failure to an older text issue without matching evidence.

## Stack

Vue 3 (Composition API) + Pinia + TypeScript (strict) + Vite + Vitest + Playwright (web E2E) + Tailwind. Capacitor 8 for Android/iOS, Electron 40 for desktop. Matrix SDK `matrix-js-sdk-bastyon`; Dexie (IndexedDB) for local-first storage; WebRTC for calls. Node.js 22+, JDK 21 for Gradle, Xcode 16+ for iOS.

Versions, plugins, config files, platform requirements: [docs/agent/stack.md](docs/agent/stack.md).

## Architecture

Feature-Sliced Design (FSD):
- `src/app/`: boot, providers, routing
- `src/pages/`: route containers
- `src/widgets/`: compositions (ChatSidebar, ChatWindow, layouts)
- `src/features/`: features (messaging, contacts, video-calls, auth, ...)
- `src/entities/`: domain entities (chat, matrix, auth, user, call, ...)
- `src/shared/`: utilities, UI components, composables, local-db (Dexie)

Key decisions:
- **Dexie = single source of truth**: all data is read from IndexedDB through `useLiveQuery`.
- **SyncEngine** (`shared/lib/local-db/sync-engine.ts`): offline-first outbound queue (FIFO, exponential backoff + jitter).
- Text, reply and media sends (photo, file, voice, circle, GIF) persist their local row and queue entry together, whether or not the client is ready. Only polls, votes and reactions are sent directly. Retries reuse the message UUID as the Matrix transaction ID. For own events without `unsigned.transaction_id`, match `chat.forta.send_id` within the same room and full Matrix sender identity.
- Only a failure that says something about the message uses up its attempts. Missing participant keys, a client that is not ready and a `/sync` outage are waits: they keep the order of the chat, and the outbox names them in the log (`[SyncEngine] room waits (…)`, ids and times only).
- An own message has its server ID (`$…`) only after the send was confirmed; until then the UI knows it by `clientId`. Edit and delete it through `EventWriter.editUnsentMessage` / `deleteUnsentMessage`, and never queue a job against a `clientId`: a lost answer may mean that the event has arrived.
- What is prepared for a chat belongs to that chat, not to the one that is open when it is ready: fix the room at the tap and never read `activeRoomId` after an `await`. Forwards live per chat in `entities/chat/model/forward-drafts.ts` until everything of them is in the outbox.
- **EventWriter** (`shared/lib/local-db/event-writer.ts`): transactional writes of Matrix events into Dexie.
- **ChatVirtualScroller** (`shared/ui/ChatVirtualScroller.vue`): custom virtual scroll (column-reverse).
- **Calls**: `useCallService()` is a facade over `features/video-calls/model/call-*.ts`; every call resource has one owner keyed by `callId`. Android camera acknowledgements also carry a request ID (details in architecture.md, "Calls").

Layers, data flow, key abstractions, cross-cutting concerns: [docs/agent/architecture.md](docs/agent/architecture.md). PIN lock, encrypted secrets, hidden chats and their threat model: [docs/pin-lock.md](docs/pin-lock.md). Deeper dives: [docs/local-first-architecture.md](docs/local-first-architecture.md), [docs/architecture-data-flow.md](docs/architecture-data-flow.md), [docs/webrtc-architecture.md](docs/webrtc-architecture.md).

## Conventions

- Do not use the Computer Use skill or tool (including CUA) to operate browsers, desktop apps, or mobile apps. Use repository tools, CLI, or service APIs/connectors instead. The documented Playwright and Maestro test suites remain available for automated E2E verification.
- `<script setup lang="ts">` everywhere; composables are `use-*.ts` modules; no `any` in application code; `@/` aliases instead of cross-module relative imports.
- Naming: components `PascalCase`, composables/files `kebab-case`, booleans `is/has/should/can`, handlers `handle*`/`on*`, constants `UPPER_SNAKE_CASE`.
- Tailwind utilities and CSS design tokens; no ad-hoc CSS.
- Errors: explicit `try-catch`, module-prefixed logs (`[App]`), user-facing text through i18n keys, no `console.log` in production code.
- Tests: `*.test.ts`, placed next to the source or in an adjacent `__tests__/` folder (both patterns are in use). Target 200-400 lines per file, split at 800.
- Mini-projects: create a roadmap in `docs/plans/` and a discoverable `next-step-<mini-project-name>` skill; keep the roadmap and plan index current as stages land.
- Tests run in Node by default; a file that needs a DOM starts with `// @vitest-environment happy-dom`. While iterating run single files (`npx vitest run <file>`); run the full suite in the background or with a 10-minute timeout, never two at once (details in conventions.md, "Tests").
- Browser UI E2E uses Playwright (`npm run test:e2e`) in desktop and mobile Chromium; setup, scope, and debugging: [docs/agent/playwright.md](docs/agent/playwright.md). Native Android E2E remains Maestro (`e2e/README.md`).
- No ESLint/Prettier in the repo; `vue-tsc` is the type gate.

Full list with examples and the quality checklist: [docs/agent/conventions.md](docs/agent/conventions.md).

## Commits

Conventional Commits: `fix:`, `feat:`, `docs:`, `refactor:`, `test:`, `perf:`, `chore:`.

## Definition of done

Run the full verification after every task, before committing:

1. `npm run build` (runs `vue-tsc --noEmit` + vite; a separate `vue-tsc` run is not needed)
2. `npm run test`
3. Kotlin tests when `android/` changed: `cd android && ./gradlew :app:testSideloadDebugUnitTest --rerun-tasks` (without `--rerun-tasks` Gradle reports BUILD SUCCESSFUL from cache without running the tests)
4. Code review of the diff with the `code-review` skill (`/code-review`) when the skill is available in the environment; pick the level by change size: `low`/`medium` for routine tasks, `high`/`max` for large changes, `ultra` for a PR before merge. Without the skill, review the whole diff yourself (self-review is an explicit substitute, not the skill running)

Do not commit until all checks pass. There is no separate `lint` script.

**Tests:** every feature or bug fix ships with tests (unit + regression). A feature without tests is not done.

**Fixes that cannot be verified automatically:** if correctness is not proven by a test, types, or the build (needs a real device, a system screen, or an upgrade over an old install), add an entry to [docs/manual-verification.md](docs/manual-verification.md) **in the same commit**. Format and examples are in that file. Without the entry such a fix counts as unfinished.

## Project skills

| Skill | Description | Path |
|-------|-------------|------|
| device-ai-loop | On-device iteration on local-ai bugs via Capacitor/Android (Forta Chat as the consumer). | `.claude/skills/device-ai-loop/SKILL.md` |
| next-step-qr-login | Continue the QR private-key login mini-project from its roadmap. | `.agents/skills/next-step-qr-login/SKILL.md` |
| next-step-qr-connect | Continue the mini-project on QR codes for people and for Bastywin on a computer. | `.agents/skills/next-step-qr-connect/SKILL.md` |

## Docs index

- Builds: [docs/android-local-build.md](docs/android-local-build.md), [docs/ios-local-build.md](docs/ios-local-build.md), [docs/vite-cold-start-optimization.md](docs/vite-cold-start-optimization.md)
- Calls: [docs/webrtc-architecture.md](docs/webrtc-architecture.md), [docs/webrtc-calls-troubleshooting.md](docs/webrtc-calls-troubleshooting.md), [docs/webrtc-logs-analysis.md](docs/webrtc-logs-analysis.md), [docs/webrtc-solution-proposal.md](docs/webrtc-solution-proposal.md), [docs/call-bug-reproduction-matrix.md](docs/call-bug-reproduction-matrix.md), [docs/call-fix-checklist.md](docs/call-fix-checklist.md), [docs/call-bugs-needing-you.md](docs/call-bugs-needing-you.md)
- Product and audits: [docs/ux-specification.md](docs/ux-specification.md), [docs/bastyon-chat-vs-forta-audit.md](docs/bastyon-chat-vs-forta-audit.md), [docs/emoji.md](docs/emoji.md), [docs/how-to-get-private-key.md](docs/how-to-get-private-key.md)
- Verification: [docs/manual-verification.md](docs/manual-verification.md) (open checks, grouped by area; checked ones go to [docs/manual-verification-archive.md](docs/manual-verification-archive.md)); browser UI E2E: [docs/agent/playwright.md](docs/agent/playwright.md); Android E2E (Maestro): [e2e/README.md](e2e/README.md)
- Plans: `docs/plans/`, status of each in [docs/plans/README.md](docs/plans/README.md) — update it when a plan's stage lands
