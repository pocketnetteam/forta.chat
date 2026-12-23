<div align="center">

**[English](README.md) · Русский**

<a href="https://forta.chat">
  <img src="public/forta-icon.png" alt="Forta Chat" width="120" height="120" />
</a>

# Forta Chat

**Децентрализованный мессенджер на протоколе Matrix с интеграцией Bastyon**

[![Latest Release](https://img.shields.io/github/v/release/pocketnetteam/forta.chat?style=flat-square&color=%232ea44f)](https://github.com/pocketnetteam/forta.chat/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/pocketnetteam/forta.chat/total?style=flat-square)](https://github.com/pocketnetteam/forta.chat/releases)
[![Stars](https://img.shields.io/github/stars/pocketnetteam/forta.chat?style=flat-square)](https://github.com/pocketnetteam/forta.chat/stargazers)
[![Issues](https://img.shields.io/github/issues/pocketnetteam/forta.chat?style=flat-square)](https://github.com/pocketnetteam/forta.chat/issues)
[![Vue 3](https://img.shields.io/badge/Vue-3.4-4FC08D?style=flat-square&logo=vue.js&logoColor=white)](https://vuejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.5-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Capacitor](https://img.shields.io/badge/Capacitor-8.2-119EFF?style=flat-square&logo=capacitor&logoColor=white)](https://capacitorjs.com/)
[![Electron](https://img.shields.io/badge/Electron-40-47848F?style=flat-square&logo=electron&logoColor=white)](https://www.electronjs.org/)

### [🌐 forta.chat](https://forta.chat) · [📥 Скачать](https://github.com/pocketnetteam/forta.chat/releases/latest) · [📖 Документация](#документация) · [🐛 Баги](https://github.com/pocketnetteam/forta.chat/issues) · [🔐 Bastyon](https://bastyon.com)

<br />

<a href="https://forta.chat">
  <img src="public/og-image.jpg" alt="Forta Chat preview" width="720" />
</a>

</div>

---

## О проекте

**Forta Chat** — это end-to-end шифрованный мессенджер с архитектурой **local-first**: все сообщения, медиа и метаданные хранятся в IndexedDB на вашем устройстве, а синхронизация с Matrix-сервером идёт в фоне. Авторизация выполняется через приватный ключ аккаунта [Bastyon](https://bastyon.com) — никаких логинов и паролей.

Работает в вебе на [forta.chat](https://forta.chat), на десктопе (Windows / macOS / Linux), на Android и iOS.

## Возможности

- 🔒 **E2E-шифрование** личных и групповых чатов (Pcrypto Bastyon: secp256k1 + AES-SIV, совместимо с чатом Bastyon)
- 📴 **Local-first**: Dexie (IndexedDB) как единственный источник правды, оффлайн-первая отправка через `SyncEngine` (FIFO + exponential backoff)
- 📞 **Звонки** 1:1 (аудио и видео) через WebRTC; в группах — внешние ссылки на звонок — см. [docs/webrtc-architecture.md](docs/webrtc-architecture.md)
- 🎙 **Медиа**: фото, видео, голосовые, видеокружки, файлы с crash-recovery загрузкой
- 🌐 **Публичные комнаты и инвайт-ссылки**, реакции, опросы, read-watermarks, редактирование/удаление
- 🔑 **Вход через Bastyon**: приватный ключ Bastyon-аккаунта — см. [docs/how-to-get-private-key.md](docs/how-to-get-private-key.md)
- 🖥 **Кросс-платформенность**: Web, Electron (Windows/macOS/Linux), Android 7.0+ (API 24+), iOS 15+

## Скачать

| Платформа | Ссылка |
|-----------|--------|
| 🌐 **Web** | [forta.chat](https://forta.chat) |
| 🤖 **Android (APK)** | [releases/latest](https://github.com/pocketnetteam/forta.chat/releases/latest) |
| 🪟 **Windows** | собирается локально — см. [Electron](#electron-десктоп) |
| 🍎 **macOS** | собирается локально — см. [Electron](#electron-десктоп) |
| 🐧 **Linux** | собирается локально — см. [Electron](#electron-десктоп) |

## Технологический стек

| Слой | Технология |
|------|-----------|
| UI | Vue 3 (Composition API, `<script setup>`) + TailwindCSS |
| State | Pinia |
| Роутинг | Vue Router 4 |
| Сборка | Vite 5 |
| Типы | TypeScript 5.5 (strict) + `vue-tsc` |
| Тесты | Vitest + `@vue/test-utils` + happy-dom + fake-indexeddb; Playwright для браузерного E2E |
| Хранилище | Dexie 4 (IndexedDB) |
| Чат-протокол | `matrix-js-sdk-bastyon` (Matrix fork от Bastyon) |
| Звонки | WebRTC |
| Десктоп | Electron 40 + electron-builder |
| Мобильный | Capacitor 8 (Android, iOS) |
| Крипто | `@noble/secp256k1`, `miscreant` (AEAD), `pbkdf2` |

## Быстрый старт

### Пререквизиты

- Node.js 22+
- npm 10+

### Установка

```bash
git clone https://github.com/pocketnetteam/forta.chat.git
cd forta.chat
npm install
```

### Dev-режим (web)

```bash
npm run dev
```

Откроется `http://localhost:5173`. Для авторизации понадобится приватный ключ Bastyon — инструкция: [docs/how-to-get-private-key.md](docs/how-to-get-private-key.md).

### Production-сборка

```bash
npm run build       # vue-tsc + vite build + минификация public JS
npm run preview     # превью собранной версии
```

### Тесты

```bash
npm run test        # one-shot
npm run test:watch  # watch-режим
npm run test:e2e    # Playwright: браузерный smoke для desktop и mobile Chromium
```

Для первого запуска Playwright установите Chromium: `npx playwright install chromium`, затем выполните `npm run build` перед `npm run test:e2e`.
Команды для интерактивной отладки и устройство E2E: [docs/agent/playwright.md](docs/agent/playwright.md).
Для авторизованных сценариев `npm run test:e2e:auth` откроет Chromium для ручного входа и сохранит локальную сессию.

## Сборка для платформ

### Electron (десктоп)

```bash
npm run electron:dev              # dev (vite + electron одновременно)
npm run electron:preview          # preview собранной версии в Electron
npm run electron:build            # сборка под текущую ОС
npm run electron:build:win        # Windows
npm run electron:build:mac        # macOS
npm run electron:build:linux      # Linux
```

Конфигурация — [electron-builder.json](electron-builder.json), main-процесс — [electron/main.cjs](electron/main.cjs).

### Android (Capacitor)

```bash
npm run cap:build   # vite build + cap sync android
npm run cap:open    # открыть проект в Android Studio
npm run cap:run     # запустить на подключённом устройстве
```

Полная инструкция по локальной сборке APK (debug/release, keystore, переменные окружения) — [docs/android-local-build.md](docs/android-local-build.md).

Capacitor-конфиг: [capacitor.config.ts](capacitor.config.ts) (`appId: com.forta.chat`). Версии SDK (`minSdk 24`, `targetSdk 36`) — в [android/variables.gradle](android/variables.gradle), не в `capacitor.config.ts`.

### iOS (Capacitor)

Требуется macOS 14+, Xcode 16+ и аккаунт Apple Developer. Нативные зависимости подключаются через Swift Package Manager (`ios/App/CapApp-SPM`), не CocoaPods. Сборка под iOS не работает на Windows и Linux.

```bash
npm run cap:build:ios   # vite build + cap sync ios + исправление имён SPM-продуктов
npm run cap:open:ios    # открыть ios/App/App.xcodeproj в Xcode
npm run cap:run:ios     # запустить в симуляторе / на устройстве
```

Push, звонки и Universal Links требуют реального устройства — на симуляторе доступна только проверка текстового чата.

Полная инструкция по локальной сборке: [docs/ios-local-build.md](docs/ios-local-build.md). Многоэтапный план iOS-порта: [docs/plans/ios/README.md](docs/plans/ios/README.md).

#### Известные отличия iOS

- **Tor:** не поставляется на iOS. Переключатель скрыт в настройках, JS-заглушки оставляют приложение работать через прямой HTTPS.
- **Авто-обновление:** скрыто — политика App Store запрещает установку бинарников внутри приложения. Обновления через TestFlight / App Store.
- **Локаль:** iOS использует системную локаль (`Bundle.main.preferredLocalizations`); смена языка внутри приложения вступает в силу после перезапуска.
- **WebRTC:** используется встроенный WebRTC из WKWebView; нативный WebRTC-прокси — только для Android.

## Архитектура

Проект организован по **Feature-Sliced Design**:

```
src/
├── app/         # точка входа, провайдеры, роутинг, boot
├── pages/       # route-контейнеры
├── widgets/     # композиции фич (ChatSidebar, ChatWindow, layouts)
├── features/    # messaging, auth, contacts, video-calls, search, ...
├── entities/    # auth, chat, matrix, user, call, channel, media, ...
└── shared/      # ui, lib, composables, local-db (Dexie), config
```

Ключевые абстракции:

- **`shared/lib/local-db/ChatDatabase`** — Dexie-схема, репозитории (`MessageRepository`, `RoomRepository`, `UserRepository`)
- **`shared/lib/local-db/sync-engine.ts`** — offline-first FIFO-очередь отправки
- **`shared/lib/local-db/event-writer.ts`** — транзакционная запись Matrix-событий в Dexie
- **`shared/lib/local-db/decryption-worker.ts`** — фоновая дешифровка с retry
- **`shared/ui/ChatVirtualScroller.vue`** — кастомный виртуальный скролл (column-reverse)

Глубокие описания:

- [docs/local-first-architecture.md](docs/local-first-architecture.md) — Dexie, SyncEngine, EventWriter, decryption
- [docs/architecture-data-flow.md](docs/architecture-data-flow.md) — потоки данных, реактивность, жизненный цикл
- [docs/webrtc-architecture.md](docs/webrtc-architecture.md) — звонки, signaling, AudioRouter
- [docs/ux-specification.md](docs/ux-specification.md) — UX-спецификация экранов и потоков

## Документация

| Файл | О чём |
|------|-------|
| [AGENTS.md](AGENTS.md) | Правила для разработки (стек, архитектура, конвенции, верификация) |
| [docs/manual-verification.md](docs/manual-verification.md) | Фиксы, ждущие проверки на устройстве |
| [docs/local-first-architecture.md](docs/local-first-architecture.md) | Local-first: Dexie, SyncEngine, EventWriter |
| [docs/architecture-data-flow.md](docs/architecture-data-flow.md) | Потоки данных и реактивность |
| [docs/ux-specification.md](docs/ux-specification.md) | UX-спецификация |
| [docs/webrtc-architecture.md](docs/webrtc-architecture.md) | Архитектура звонков |
| [docs/webrtc-calls-troubleshooting.md](docs/webrtc-calls-troubleshooting.md) | Траблшутинг звонков |
| [docs/webrtc-logs-analysis.md](docs/webrtc-logs-analysis.md) | Разбор логов WebRTC |
| [docs/webrtc-solution-proposal.md](docs/webrtc-solution-proposal.md) | Предложения по улучшению звонков |
| [docs/android-local-build.md](docs/android-local-build.md) | Локальная сборка Android APK |
| [docs/ios-local-build.md](docs/ios-local-build.md) | Локальная сборка iOS |
| [docs/how-to-get-private-key.md](docs/how-to-get-private-key.md) | Как получить приватный ключ Bastyon |
| [docs/plans/](docs/plans/README.md) | Дизайн-документы и планы фич, со сводкой статусов |

## Разработка

Перед коммитом обязательно прогнать полную верификацию:

```bash
npm run build              # сборка (уже включает vue-tsc --noEmit + vite)
npm run test               # тесты
```

Конвенции, TDD, code review и прочее — в [AGENTS.md](AGENTS.md). Отдельного `npm run lint` в репозитории нет.

Коммит-сообщения: [Conventional Commits](https://www.conventionalcommits.org/) (`fix:`, `feat:`, `refactor:`, `docs:`, `test:`, `perf:`, `chore:`).

## Юридическая информация

- [Политика конфиденциальности](https://forta.chat/privacy.html)
- [Условия использования](https://forta.chat/terms.html)
- [Child Safety Standards (CSAE)](https://forta.chat/csae.html)

## Ссылки

- 🌐 Сайт: [forta.chat](https://forta.chat)
- 📦 Репозиторий: [github.com/pocketnetteam/forta.chat](https://github.com/pocketnetteam/forta.chat)
- 📥 Релизы: [github.com/pocketnetteam/forta.chat/releases](https://github.com/pocketnetteam/forta.chat/releases)
- 🐛 Issues: [github.com/pocketnetteam/forta.chat/issues](https://github.com/pocketnetteam/forta.chat/issues)
- 🔐 Bastyon: [bastyon.com](https://bastyon.com)

<div align="center">
<sub>Made with ❤️ for decentralized communication</sub>
</div>
