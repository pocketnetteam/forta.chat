# Архитектура хранения данных и реактивности

## Обзор

Forta Chat использует **offline-first** архитектуру с двухуровневым хранением:

1. **Dexie (IndexedDB)** — единый источник истины для персистентных данных
2. **Pinia stores** — реактивный слой для Vue-компонентов (in-memory кэш)

Данные текут в одном направлении: **Matrix SDK → EventWriter → Dexie → liveQuery → Pinia → Vue UI**.

---

## 1. Слои хранения

### 1.1 Dexie (IndexedDB) — 15 таблиц (schema v20)

| Таблица | Назначение | Ключ | Индексы |
|---------|-----------|------|---------|
| `rooms` | Метаданные комнат | `id` | `updatedAt`, `membership`, `isDeleted` |
| `messages` | Сообщения | `++localId` | `eventId`, `clientId`, `[roomId+timestamp]`, `[roomId+status]`, `[roomId+decryptionStatus+timestamp]`, `senderId` |
| `users` | Профили пользователей | `address` | `updatedAt`, `aliasUpdatedAt` |
| `pendingOps` | Очередь отправки (offline) | `++id` | `[roomId+createdAt]`, `status`, `clientId`, `[status+nextAttemptAt]` |
| `syncState` | Точка синхронизации Matrix | `key` | — |
| `attachments` | Метаданные вложений | `++id` | `messageLocalId`, `status` |
| `decryptionQueue` | Очередь повторной расшифровки | `++id` | `eventId`, `roomId`, `status`, `[status+nextAttemptAt]` |
| `listenedMessages` | Прослушанные голосовые | `messageId` | — |
| `searchCache` | Кэш результатов поиска | `query` | `expiresAt` |
| `channels` | Подписки на каналы | `address` | `syncOrder`, `updatedAt` |
| `mediaCacheIndex` | Индекс кэша медиа | `mxc` | `accessedAt`, `roomId`, `category` |
| `mediaCacheBlobs` | Blob-данные кэша медиа | `mxc` | — |
| `callProviders` | Провайдеры звонков | `++id` | — |
| `aiChats` | Локальные AI-чаты | `id` | `updatedAt` |
| `aiMessages` | Сообщения AI-чатов | `++localId` | `id`, `[chatId+createdAt]` |

### 1.2 Pinia stores

| Store | Данные |
|-------|--------|
| `authStore` | credentials, sessions, matrixClient, registration |
| `chatStore` | rooms, sortedRooms, activeRoom, messages, watermarks |
| `userStore` | users / displayNames |
| `callStore` | WebRTC call state |
| `channelStore` | channel subscriptions |
| `themeStore` | theme, accent, typography, chat UI prefs |
| `localeStore` | locale |
| `torStore` | Tor status |
| `mediaStore` | media pipeline state |
| `localAiStore` / `aiChatStore` | local AI + AI chat UI |

### 1.3 localStorage (основные ключи)

| Ключ | Назначение |
|------|-----------|
| `forta-chat:sessions` / active session | multi-account sessions |
| `bastyon-chat-users` | кэш профилей (быстрый старт) |
| `chat_pinned_rooms[:addr]` | закреплённые комнаты (per-account) |
| `chat_muted_rooms[:addr]` | заглушённые комнаты (per-account) |
| `registration_pending` / `registration_profile` / `registration_phase` | незавершённая регистрация |
| `theme`, `accent_color`, `font_size`, … | настройки темы (`useThemeStore`) |

### 1.4 In-memory кэши

| Кэш | Назначение | Инвалидация |
|-----|-----------|-------------|
| `decryptedPreviewCache` | Расшифрованные превью | При новом lastMessage |
| `userDisplayNames` | Маппинг address → name | При обновлении профиля |
| `_chatRoomFromDexieCache` | Конвертированные комнаты | При изменении в Dexie |
| `roomFetchStates` | Статус загрузки комнат | При завершении fetch |
| `ProfileLoader.pending` | In-flight запросы профилей | При получении ответа |

---

## 2. Потоки данных

### 2.1 Matrix Sync → UI

```
Matrix /sync response
  ↓
chat-store парсит события (Room.timeline и др.)
  ↓
EventWriter.writeMessageBuffered() → WriteBuffer → flushBatch()
  └─ одна Dexie-транзакция [messages + rooms]:
      ├─ messageRepo.upsertFromServer()  ← dedup (clientId/eventId) + upsert
      ├─ ensureRoomExists()              ← комната гарантированно существует
      └─ updateRoomPreview()             ← lastMessage* метаданные комнаты
  ↓
liveQuery подписки срабатывают       ← Dexie observable API
  ↓
chatStore.rooms.value мутируется
  ↓
triggerRef(rooms)                    ← явный триггер Vue reactivity
  ↓
computeSortedRoomsFallback() / patchSortedRooms()
  ↓
sortedRooms обновляется
  ↓
ContactList.vue перерисовывает список
```

**Оптимизация для 100k+ комнат:**
- `patchSortedRooms()` — O(k) инкрементальная сортировка (только изменённые комнаты)
- `_suppressDexieRecompute` — подавляет каскадные пересортировки во время bulk-записи
- `_deferredChanges` — накапливает изменения, применяет одним batch

### 2.2 Отправка сообщения

```
Пользователь нажимает "Отправить"
  ↓
MessageRepository.createLocal() + SyncEngine.enqueue(type, roomId, payload)
  ├─ Dexie.messages.add()           ← оптимистичная вставка (status: "pending")
  └─ Dexie.pendingOps.add()         ← persisted offline (nextAttemptAt: 0)
  ↓
UI мгновенно показывает сообщение    ← через liveQuery
  ↓
SyncEngine обрабатывает очередь (строгий FIFO внутри комнаты,
до 3 комнат параллельно)
  ├─ шифрование (Pcrypto) → matrixService.sendEncryptedText()
  ├─ Успех → messageRepo.confirmSent() (status: "synced", eventId)
  ├─ Ошибка → retry с exponential backoff + jitter (1с → 30с,
  │  nextAttemptAt в БД — без блокировки очереди);
  │  после maxRetries (5) → status: "failed" + sendError
  └─ Ожидание, а не ошибка (попытки не тратятся, порядок чата сохраняется):
     клиент не готов, нет ключей собеседника (retryKeyFailures),
     сервер недоступен, пока падает и /sync (noteSyncState)
  ↓
Сеть вернулась, сменилась Wi-Fi ↔ мобильная или снова отвечает /sync →
retryAllFailed(): недавние "failed" и всё ждущее отправляется сразу
```

### 2.3 Push-уведомление → Открытие чата

```
FCM/APNs доставляет push
  ↓
PushDataPlugin (native) буферизует intent
  ↓
push-service.ts декодирует payload
  ├─ Фаза 1: Проверяет timeline (сообщение уже в Dexie?)
  ├─ Фаза 2: fetchRoomEvent() — целевой запрос одного события
  └─ Фаза 3: Ожидание sync до 15 секунд
  ↓
Показывает системное уведомление
  ↓
Тап по уведомлению:
  ├─ window.dispatchEvent('push:openRoom')
  ├─ matrixClient.retryImmediately()   ← форсированный sync
  └─ chatStore.setActiveRoom(roomId)
  ↓
ChatPage.vue загружает сообщения комнаты
```

### 2.4 Открытие комнаты

```
setActiveRoom(roomId)
  ↓
снапшот последней выдачи liveQuery (недавние комнаты) → первый кадр без скелетона
  ↓
MessageList: peek 1 строки в Dexie → decideRoomOpen()   (room-open-plan.ts)
  ├─ "cached"  → показать строки Dexie, сеть не на пути открытия
  ├─ "empty"   → история очищена, пустое состояние
  └─ "network" → loadRoomMessages под бюджетом 8 с (room-open-load.ts), затем «Повторить»
  ↓
liveQuery обновляет messages → ChatVirtualScroller рендерит
```

Скролл вверх листает `/messages` от `LocalRoom.paginationToken`, а не SDK scrollback. Дыры после
ограниченного `/sync` (`Room.timelineReset`) помечаются в `LocalRoom.gapToken` и закрываются в фоне
(`entities/chat/model/history-backfill.ts`; фоново — только открытый чат, видимые строки и 30 недавних
комнат, остальные — при открытии). План: [2026-09-28-chat-open-local-first.md](plans/2026-09-28-chat-open-local-first.md).

### 2.5 Загрузка профилей

```
Viewport скроллится → loadVisibleRooms()
  ↓
Собирает адреса из видимых комнат:
  ├─ room.members (для аватаров)
  ├─ systemMeta.senderAddr / targetAddr
  └─ Фильтрует: только отсутствующие в userStore
  ↓
userStore.enqueueProfiles(addresses)
  ↓
ProfileLoader (DataLoader-паттерн):
  ├─ Батч до 30 адресов
  ├─ requestIdleCallback для планирования
  ├─ PromisePool для дедупликации in-flight
  └─ PROFILE_LOADER_BATCH_ACTIVE sentinel
      подавляет промежуточные triggerRef
  ↓
API Bastyon → профили
  ↓
userStore.users обновляется
  ↓
  debouncedTrigger (100ms) → UI обновляется
```

### 2.6 Read Receipts

```
Сообщение появляется в viewport
  ↓
use-read-tracker.ts: IntersectionObserver (+ scroll/resize fallback)
ведёт high-water mark; flush батча раз в 2с
  ↓
chatStore.advanceInboundWatermark(roomId, highestTs)
  → commitReadWatermark():
  ├─ rooms.markAsRead() → watermark lastReadInboundTs в Dexie (мгновенный UI)
  └─ отправка receipt с троттлингом (cooldown 3с на комнату):
       sendReadReceiptIfVisible() → matrixService.sendReadReceipt()
       при ошибке / скрытой вкладке → очередь pendingReadWatermarks
  ↓
flushPendingReadWatermarks() — retry на sync-циклах и при возврате
в foreground (глобальный троттлинг 5с)
```

---

## 3. Реактивные паттерны

### 3.1 shallowRef + triggerRef

```typescript
const rooms = shallowRef<ChatRoom[]>([]);

// Мутация без создания нового массива (экономия GC):
rooms.value[idx] = updatedRoom;
triggerRef(rooms);  // явно уведомляем Vue
```

**Почему:** `ref()` на массиве 100k+ элементов создаёт deep proxy — каждая мутация O(n). `shallowRef` отслеживает только ссылку, `triggerRef` — ручной контроль.

### 3.2 liveQuery (Dexie → Pinia)

```typescript
// В chatStore:
const subscription = liveQuery(() =>
  db.rooms.orderBy('updatedAt').reverse().toArray()
).subscribe(dexieRooms => {
  rooms.value = dexieRooms.map(toChatRoom);
  triggerRef(rooms);
});
```

Dexie автоматически отслеживает, какие таблицы/индексы читаются в callback, и пере-вызывает его при изменениях.

### 3.3 Каскадная защита (batch writes)

```typescript
// Во время fullRoomRefresh (chat-store; массовые записи комнат):
_suppressDexieRecompute = true;
try {
  // ... bulk-запись rooms/messages в Dexie ...
} finally {
  _suppressDexieRecompute = false;
  // накопленные _deferredChanges применяются инкрементально
  // через patch-планировщик — одна пересортировка вместо N
}
```

### 3.4 Сортировка комнат

```typescript
// Полная пересортировка (инициализация / крупные батчи):
function computeSortedRoomsFallback(source: ChatRoom[], pinned: ReadonlySet<string>): ChatRoom[] {
  return [...source].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  });
}

// Инкрементальная (при каждом sync), через createPatchScheduler:
function patchSortedRooms(changes: RoomChange[]) {
  // O(k log n): удалить изменённые, вставить binary search
  for (const change of changes) {
    removeFromSorted(change);
    insertSorted(/* комната из change */);
  }
}
```

### 3.5 ProfileLoader sentinel

```typescript
// Подавление промежуточных ре-рендеров:
userStore._batchActive = PROFILE_LOADER_BATCH_ACTIVE;

for (const batch of chunks(addresses, 30)) {
  const profiles = await fetchBatch(batch);
  Object.assign(userStore.users.value, profiles);
  // НЕ вызываем triggerRef здесь
}

userStore._batchActive = null;
triggerRef(userStore.users);  // один ре-рендер в конце
```

---

## 4. Жизненный цикл приложения

### 4.1 Startup (холодный старт)

```
1. localStorage → userStore (мгновенные профили)
2. initChatDb() — Dexie open; since-токен хранится в IndexedDB-сторе самого
   SDK (matrix-js-sdk-v7:*), sync продолжается с него
3. matrixClient.startClient({ initialSyncLimit: 4, lazyLoadMembers: false })
4. Первый /sync ← сервер отправляет state для всех joined rooms
5. EventWriter → Dexie → liveQuery → rooms заполняются
6. roomsInitialized = true → скелетоны исчезают
7. ProfileLoader грузит имена видимых комнат
8. namesReady = true → имена появляются
```

### 4.2 Background → Foreground (Android)

```
App.addListener("appStateChange", ({ isActive }) => {
  if (isActive) {
    matrixClient.retryImmediately();  // bypass backoff
    chatStore.refreshRooms();          // инкрементальный refresh
    flushPendingReadWatermarks();      // отправить накопленные receipts
  }
});
```

### 4.3 Logout / Cleanup

```
authStore.logout()
  ├─ cleanup() пер-стора (chat, user, call, channel, aiChat)
  ├─ resetMatrixClientService()  ← destroy(): stopClient() + снятие слушателей
  ├─ clearAccountLocalStorage()  ← per-account ключи (не localStorage.clear())
  ├─ clearMediaCache() + deleteChatDb()   ← удаление всей базы Dexie
  └─ deleteLegacyCache()         ← старый IndexedDB "bastyon-chat-cache"
```

IndexedDB-стор самого Matrix SDK (`matrix-js-sdk-v7:*`) при logout не удаляется.

---

## 5. Серверные оптимизации

### Matrix Sync Filter

```typescript
const filter = {
  room: {
    timeline: {
      limit: 4,                        // до 4 событий на комнату (1 терял call
                                       // invites, 20 делал sync слишком тяжёлым)
      lazy_load_members: false,
    },
    state: {
      lazy_load_members: false,        // полный member-state: lazy-load ломал
                                       // canBeEncrypt() у свежих 1:1 чатов (Pcrypto)
      types: ["m.room.name", "m.room.avatar", "m.room.canonical_alias",
              "m.room.encryption", "m.room.member", "m.room.create",
              "m.room.topic", "m.room.history_visibility", "m.room.tombstone"],
    },
    ephemeral: { types: ["m.receipt", "m.typing"] },
    account_data: { types: ["m.fully_read", "m.tag", "m.bastyon.clear_history",
                            "m.bastyon.contact_aliases"] },
  },
  presence: { types: [] },             // без статусов онлайн
};
// startClient: { pollTimeout: 60000, initialSyncLimit: 4, lazyLoadMembers: false }
```

Это критично для 100k+ комнат — без фильтра каждый sync тащит полную timeline + все state events.

### Incremental Room Refresh

```typescript
// Вместо O(n) пересканирования всех комнат SDK:
async function incrementalRoomRefresh(changedRoomIds: string[]) {
  for (const id of changedRoomIds) {
    const sdkRoom = matrixClient.getRoom(id);
    if (sdkRoom) updateSingleRoom(sdkRoom);
  }
  patchSortedRooms(new Set(changedRoomIds));
}
```
