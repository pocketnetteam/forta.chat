# Отчёт: исправление зависания отправки сообщений

> Integration note for #292. This report describes the original branch.
> The merged client retries a stale SENDING or QUEUED local echo only after
> confirming its scheduler queue is empty and moving it through NOT_SENT.
> Active encryption stays under SDK control. A group state retry reuses the
> same encrypted payload within the room instance. See the [current device
> probe requirements](../e2e/README.md#android-send-fault-probes) before
> repeating the historical device runs.

## Повторная проверка от 26.12.2026

На первом снимке Android в 13:28 у записи на 15 с видна ошибка. К 13:32
текст от 13:29 и следующее голосовое от 13:30 ещё ожидают отправки.
Это подтверждает ожидание в одной комнате. Состояние других комнат по
снимку неизвестно. На втором снимке у двух строк от 12:51 разные статусы.
На стороне получателя при проверке найдено одно событие. В отчётах за
22–24 декабря статус `CLOSED (code-level)` относится к прежним проверкам
кода. Журнала отправителя за эти минуты в них нет.

| Воспроизведённый сбой | Изменение | Проверка |
|---|---|---|
| После заголовков HTTP ответ зависает или транспорт игнорирует отмену. SDK удерживает очередь комнаты. | Таймаут в 15 с охватывает чтение ответа на PUT. | `send-transport.test.ts`, `send-transport-queue.test.ts` с MatrixScheduler |
| При повторе заново начиналась целая минута ожидания SDK или ключей. | Суммарное время ожидания хранится в операции. Подготовка комнаты ограничена 65 с за попытку. | `sync-engine-voice.test.ts` |
| При 401 сразу несколько запросов зависают на одном повторном входе. | Через 15 с запрос завершается с ошибкой. Поздний ответ не перезаписывает новую сессию. | `matrix-client-session-reuse.test.ts` |
| Подтверждение пришло через `/sync`, но ответ PUT потерялся. У записи осталась временная ссылка. | Сверяем комнату, полного отправителя и UUID сообщения. Завершаем отправку по подтверждению, берём URL и данные вложения из локальной базы. | `sync-engine-voice.test.ts`, `recover-stuck-media.test.ts` |
| Повтор мог добавить вторую задачу, а сбой при сохранении оставлял сообщение без задачи. | Обычный текст и голосовое сохраняются вместе с задачей. Повтор использует исходный идентификатор. | `messaging-pipeline.test.ts`, `persist-outgoing.test.ts` |

Два запуска `node scripts/device-e2e/verify-voice-queue.mjs` на P80
в отдельной базе WebView дали по три события в порядке «голосовое,
текст, голосовое». Все три строки получили `synced`, очередь опустела.
MediaRecorder записывал синтетический звук. Загрузка и подтверждение Matrix
имитировались.

В отдельном опыте WebView P80 выполнил настоящий PUT через `adb reverse`
на локальный HTTP-сервер. Сервер вернул 200 и начало JSON, оставив соединение
открытым. WebView получил заголовки, через 15,7 с сработал штатный таймаут.
Сервер зарегистрировал один PUT и закрытие соединения. При имитации
подтверждения через `/sync` URL записи восстановился, текст и второе
голосовое обработались, очередь опустела. Тест не обращался к серверу чата.

Точную причину сбоя у отправителя и происхождение красного
уведомления установить по этим данным нельзя. [Проверка с двумя клиентами](manual-verification.md#голосовое-после-обрыва-загрузки-на-android).

## Первоначальная проверка

**Даты:** 19–20.12.2026
**Устройство тестирования:** P80 (Android 13, WebView 159.0.8154.107), serial P80230321000407
**Статус:** исправлено, верифицировано юнит-тестами и на реальном устройстве; часть сценариев остаётся за ручной проверкой (см. §6)

---

## 1. Проблема

Пользовательский симптом: **«не могут отправляться сообщения и залипает отправка»** —
сообщение висит в статусе «отправляется…» бесконечно, без failed badge; все последующие
сообщения в том же чате не уходят (FIFO комнаты блокируется).

## 2. Причина (3 пути вечного зависания)

Симптом возникает, когда op застревает в статусе `syncing`. Watchdog каждые 6 минут
освобождает claim (`SYNCING_LEASE_MS`), очередь начинает **заново тот же самый hang** —
порочный круг без конца, при этом per-room FIFO блокирует все последующие сообщения комнаты.

### Путь 1 (главный, особенно Android): crypto-воркер умирает молча, таймаутов у текстового пути не было

`SyncEngine.syncSendMessage` ждал `roomCrypto.encryptEvent()` **без таймаута** (в
медиа-пути таймауты есть — 30 с/20 с — в текстовом не было асимметрии). Шифрование идёт
через crypto Web Worker, а `bridge.send()` вообще не имел таймаута живости: промис
разрешался только по ответу воркера, `onerror` или terminate. Если ОС отбирала процесс
воркера под нехваткой памяти (типично для Android WebView) или module-worker скрипт не
грузился без onerror — промис не сетлился **никогда**. Код сам признавал эту опасность в
комментарии (WEE-92 H1), но защита «caller-side timeout» существовала только для
медиа-пути.

### Путь 2: промис SDK `sendEvent` мог зависнуть без ограничения

Fetch-дедлайн 15 с (`createSendTimeoutFetch`) ограничивает только сам HTTP PUT — не
ожидание в очереди планировщика, не rate-limit backoff (SDK берёт `retry_after_ms` с
сервера **без ограничения**), не шифрование внутри SDK. Текстовый путь ждал
`sendEncryptedText()` без таймаута (медиа-путь ждал с 20 с).

### Путь 3: осиротевшее локальное эхо в SENDING/QUEUED/ENCRYPTING

При ретрае `sendRoomMessage` находил эхо в «in-flight» статусе → `SendInFlightError` →
мягкий опрос 60 с → сжигание ретраев → failed badge, **хотя сообщение можно было просто
отправить заново**. Очередь комнаты при этом клинила.

## 3. Что исправлено

| Файл | Изменение |
|---|---|
| `src/shared/lib/crypto-worker/bridge.ts` | Таймаут живости на каждый запрос: `WORKER_REQUEST_TIMEOUT_MS = 20 с` (encrypt/decrypt), `WORKER_FILE_TIMEOUT_MS = 120 с` (decryptFile). По истечении — reject с infra-префиксом (`Worker error: …`) → срабатывает **существующий** fallback на main-thread в `_encrypt`/`_decrypt`/`decryptFile`. Воркер, никогда не ответивший, уничтожается + `workerSupported = false` (дальше сразу main-thread). Задержки: таймаут воркера (20 с) < engine-таймаут шифрования (30 с) → fallback успевает раньше. |
| `src/shared/lib/local-db/sync-engine.ts` | `MESSAGE_ENCRYPT_TIMEOUT_MS = 30 с` и `SEND_EVENT_TIMEOUT_MS = 20 с` (переименован с `MEDIA_SEND_EVENT_TIMEOUT_MS`, общая константа) обёрнуты в `withTimeout` во всех текстовых путях: `syncSendMessage` (шифрование + обе ветки отправки), `syncEditMessage`, `syncSendTransfer`. Зависание → обычная retry-цепочка (backoff 1–30 с, maxRetries=5) → failed badge → FIFO разблокирован. |
| `src/entities/matrix/model/send-transport.ts` | Новая константа `STALE_LOCAL_ECHO_MS = 60 с` + комментарий-обоснование. |
| `src/entities/matrix/model/matrix-client.ts` | В `sendRoomMessage`: эхо, застрявшее в SENDING/QUEUED/ENCRYPTING дольше 60 с, **перевыставляется** (`resendEvent`) вместо мягкого опроса — сервер дедуплицирует по txnId, дубликат PUT безопасен. Без читаемого timestamp попытка считается живой (консервативно). |

Слои дополняют друг друга: воркер-таймаут (20 с) < engine-таймаут шифрования (30 с);
engine-таймаут отправки (20 с) > fetch-дедлайн SDK (15 с) → к моменту ретрая SDK уже
отметил NOT_SENT.

### Тесты (юнит)

| Файл | Покрытие |
|---|---|
| `src/shared/lib/crypto-worker/bridge-timeout.test.ts` (новый, 5 тестов) | таймаут never-answered запроса → infra-ошибка; teardown воркера, который никогда не отвечал + downgrade support; воркер, ранее ответивший, переживает одиночный таймаут; decryptFile — длинный кап; поздний ответ воркера после таймаута игнорируется. |
| `src/shared/lib/local-db/__tests__/sync-engine-text-timeouts.test.ts` (новый, 3 теста) | висящее `encryptEvent` → message eventually failed с `sendError` «Message encrypt timed out» (а не вечный спиннер); висящее `sendEncryptedText` → failed с «Send event timed out»; следующее сообщение в той же комнате не блокируется failed-головой. |
| `src/entities/matrix/model/matrix-client-send-retry.test.ts` (+2 теста, всего 8) | stale in-flight эхо (>60 с) → resend вместо soft-poll; свежий in-flight (<60 с) → SendInFlightError. |

Техническая деталь: в `sync-engine-text-timeouts.test.ts` `vi.useFakeTimers()` вызывается
с `toFake: [setTimeout, clearTimeout, setInterval, clearInterval, Date]` — **без
`setImmediate`**: fake-indexeddb диспетчеризует IDB-задачи через `globalThis.setImmediate`
(резолвится на время вызова), и его фейк вешает все Dexie-операции (дедлок, тесты падали
по 15 с таймауту).

## 4. Автоматическая верификация (полная)

- `npm run build` — exit 0 (vue-tsc чист + vite).
- `npm run test` — **700 файлов, 6250/6250 тестов пройдены**.
- Целевые тесты после финальных правок — 38/38.
- Строки новых таймаутов подтверждены в собранном бандле (`index-CIHcgKqd.js`).

## 5. Device-верификация (P80, Android 13)

Debug APK собран из рабочего дерева (`npm run cap:build` + `gradlew installSideloadDebug`),
установлен поверх существующей debug-сборки — сессия/логин сохранены. Тесты гонялись через
CDP (`scripts/device-e2e/`, домен Network для эмуляции сети), статусы отправлялись
проверялись напрямую в IndexedDB приложения (`bastyon-chat-*`, таблица `messages`) —
Dexie как источник истины, не по DOM-иконкам. Отправитель — чат **maxtest**
(`!McQPePpBDHyIOLfaPc:matrix.pocketnet.app`), разрешён владельцем устройства.

### Тест 1 — обычная отправка (регрессия хэппитх-пути)

Скрипт: `scripts/device-e2e/verify-send-device.mjs`

```
RESULT: SYNCED in 1.2s (maxtest room: true)
row: {"status":"synced","eventId":"$O1CG4n6WUCZkHr3Q6HKPjAITn9tpvFlAa-dqghcPqQU","sendError":null}
logcat interesting lines (0)
```

**Вывод:** отправка работает, воркер жив (ни одного `Worker error … timed out` /
`crypto worker unavailable`), ложных срабатываний новых таймаутов нет.

### Тест 2 — «полуоткрытый сокет» (главный сценарий бага)

Скрипт: `scripts/device-e2e/verify-send-network-hang.mjs`. Через
`Network.emulateNetworkConditions` задана задержка 20 с (> fetch-дедлайна SDK 15 с) —
PUT висит; отправлены два сообщения подряд (A, затем B в очередь за A по FIFO); через
35 с задержка сброшена («сеть восстановилась»).

```
--- results (total 41.8s since A sent) ---
A: SYNCED in 4.1s (maxtest room: true)  eventId $ueyFHpFHy6aKNRtgTo8m52jLpgQ1VjR8kx341AY7EDY
B: SYNCED in 2.1s (maxtest room: true)  eventId $3Y5VRHQWjXR5MOHPT6HrSlEVVcYOZdbrg9uW0tkC5FI

fetch-deadline hits (4):
  08:39:49 E/Capacitor/Console: Error sending event ConnectionError: fetch failed: Send event timed out after 15000ms
  08:39:49 W/Capacitor/Console: [SyncEngine] op attempt failed, will retry: …
  08:40:07 E/Capacitor/Console: Error sending event ConnectionError: fetch failed: Send event timed out after 15000ms
  08:40:07 W/Capacitor/Console: [SyncEngine] op attempt failed, will retry: …
worker-fallback lines (0):

VERDICT: A=synced B=synced deadlineFired=true workerClean=true
```

**Вывод:** дедлайн 15 с сработал на реальном устройстве (дважды — до-fix этот PUT висел
бесконечно), SyncEngine ретраил вместо зависания, после восстановления сети оба сообщения
доставлены, порядок в комнате (FIFO) сохранён, дублей нет, worker-fallback'ей ноль.

### Тест 3 — убийство процесса во время отправки

Скрипт: `scripts/device-e2e/verify-send-process-kill.mjs`. Отправка при зависшей сети
(задержка 20 с), ожидание статуса op `syncing`, затем `am force-stop`, перезапуск.

```
op before kill: {"status":"syncing","retries":0}
force-stopping the app mid-send…
--- после перезапуска и пробуждения устройства ---
kill-verify messages: [{"status":"synced","eventId":"$-E3JQjqnpDj-SicdP1N-QzSBU6pMwF9iVRckXN4I6CI","sendError":null}]
op for c78f2279: null   (операция убрана из очереди — доставлена)
```

**Вывод:** stranded-op (висевший в `syncing` после убийства процесса) восстановлен в
`pending` при старте (WEE-97), осиротевшее эхо SENDING пережито, сообщение доставлено с
настоящим eventId, очередь не заблокирована.

### Грабли, найденные в ходе device-тестов

1. **Экран погас → Android заморозил процесс** (`mWakefulness=Asleep`): CDP-запросы
   висли намертво, SyncEngine не логировал ничего. Это документированный грабли
   (`e2e/README.md` «Keep the screens on»: «a headless device with a dark screen lets
   Android freeze the app process»). В `verify-send-process-kill.mjs` добавлены
   `input keyevent KEYCODE_WAKEUP` + `svc power stayon true` на время прогона
   (конвенция `e2e-call.sh`); после тестов `stayon` возвращён в false.
2. **`process.exit(1)` в catch-хендлерах обрезает piped stdout** — строка «ERR» терялась,
   скрипт выглядел «мертвым тихо». Во всех трёх скриптах заменено на
   `process.exitCode = 1` (естественное завершение с flush).
3. **Экран под замком → Android убивает приложение как фоновое** (20.12.2026,
   вечерний прогон): при показанном keyguard приложение уходит в background, и P80
   (MTK) убивает его через ~минуту — `Killing … (adj 900): cached idle & background
   restricted`; CDP-запросы до этого виснут (замороженный рендерер). В скриптах
   `verify-send-worker-death.mjs` / `verify-send-radio-drop.mjs` проверка
   `mDreamingLockscreen` на старте и падают с понятным сообщением; на время прогона
   экран держит `svc power stayon true`.
4. **`am force-stop` + мгновенный рестарт → WebView не может запустить рендерер**
   (20.12.2026, P80): AMS отвечает `Unable to launch app … SandboxedProcessService0:
   process is bad`, в логе `cr_ChildProcessConn: Failed to establish the service
   connection` — страница остаётся на `https://localhost/`, рендерер не отвечает на
   CDP (`Runtime.enable` виснет). Сломанное состояние переживает перезапуски
   приложения и чинится только ребутом устройства. Cleanup worker-death-скрипта
   теперь выдерживает паузу 8 с между force-stop и рестартом.
5. **Сокет devtools появляется в `/proc/net/unix` сразу после холодного старта, но
   HTTP-сервер ещё не принимает соединения** — одиночный `connectCdp` виснет до
   дедлайна. Оба скрипта ретят подключение (4 попытки, пауза 5 с).
6. **Висящий `fetch`/WebSocket после CDP-таймаута держит node живым**: скрипт печатал
   `ERR`, но не завершался (простоял 9 минут). Финальный catch теперь форсит
   `process.exit(1)` через 1 с после ошибки — stdout к этому моменту уже слит.

## 6. Что осталось на ручную проверку

Запись в `docs/manual-verification.md` — раздел «Отправка текста не зависает навсегда:
мёртвый crypto-воркер, лимиты фаз, stale-echo», статус **◐ частично** (шаги 1–4 —
автопроверка на устройстве 20.12.2026). Обновление 20.12.2026 (вечер):

- **Шаг 3 — ВЫПОЛНЕН автоматически** (20.12.2026, P80 / Android 13, WebView 159):
  скрипт `scripts/device-e2e/verify-send-worker-death.mjs` смоделировал молчаливую
  смерть воркера в единственной точке, которой её видит bridge — CDP-стаб с
  kill-switch'ом подменяет только `crypto.worker` на объект, принимающий
  `postMessage` без ответа и без `onerror` (ровно как при отъеме процесса ОС).
  Итог: A (воркер жив) synced за 2.5 с; B (воркер молчит) — 20-с liveness-таймаут
  сработал на устройстве, main-thread fallback (`[pcrypto] crypto worker
  unavailable, encrypting on main thread`), synced за 58.8 с с настоящим eventId;
  C (повтор при мёртвом воркере) — synced за 24.4 с, FIFO не клинил. Вечного
  спиннера нет. VERDICT: pass.
- **Реальный radio-handover Wi‑Fi↔LTE** — на P80 физически невыполним: SIM отсутствует
  (`gsm.sim.state=ABSENT,ABSENT`), LTE-радиомодуля для handover нет. Подготовлен
  `scripts/device-e2e/verify-send-radio-drop.mjs` — ближайшая альтернатива: настоящее
  отключение радиомодуля `svc wifi disable` во время отправки (реальный обрыв TCP,
  не CDP-эмуляция), 40 с офлайна, возврат. **Прогон 20.12.2026 — VERDICT: pass**
  (два запуска, результаты совпали): A — синхронизировано через 55.8 с от отправки
  (через 8 с после возврата Wi-Fi), с настоящим eventId; B — синхронизировано за
  11.3 с, FIFO комнаты не клинил; в logcat — 5 backoff-ретраев во время офлайна
  (`[matrix] Sync error — backoff retry`, 2/4/8/16/30 с). Дедлайн 15 с здесь не
  срабатывает и не должен: при реальном обрыве радиомодуля fetch падает быстро
  (соединение гибнет), а не висит — дедлайн покрывает half-open socket
  (verify-send-network-hang.mjs). Полный Wi‑Fi↔LTE handover останется за
  человеком — нужен аппарат с SIM.
- **Старые WebView (Android 7–9)** — устройства нет (единственный тестовый аппарат —
  P80, Android 13, WebView 159). Остаётся за человеком.
- **Electron** — на десктопе Electron-профиль не залогинен (нет `matrix_session` в
  localStorage `%APPDATA%\forta-chat`); для прогона нужна сессия с логином. Остаётся
  за человеком (или после логина — тем же worker-death-скриптом, подключившись к
  Electron по remote-debugging port).

## 7. Изменённые файлы

**Исправление (не закоммичено на момент составления отчёта):**

- `src/shared/lib/crypto-worker/bridge.ts`
- `src/shared/lib/local-db/sync-engine.ts`
- `src/entities/matrix/model/send-transport.ts`
- `src/entities/matrix/model/matrix-client.ts`
- `src/shared/lib/crypto-worker/bridge-timeout.test.ts` (новый)
- `src/shared/lib/local-db/__tests__/sync-engine-text-timeouts.test.ts` (новый)
- `src/entities/matrix/model/matrix-client-send-retry.test.ts`
- `docs/manual-verification.md` (запись + итоги автопроверки)

**Device-инструменты (новые, по конвенции `scripts/device-e2e/verify-*.mjs`):**

- `scripts/device-e2e/verify-send-device.mjs` — хэппитх-отправка в чат + проверка статуса в Dexie.
- `scripts/device-e2e/verify-send-network-hang.mjs` — эмуляция зависшего PUT (CDP latency), ретраи, восстановление, FIFO.
- `scripts/device-e2e/verify-send-process-kill.mjs` — force-stop во время отправки, восстановление после перезапуска.
- `scripts/device-e2e/verify-send-worker-death.mjs` (новый, 20.12.2026) — молчаливая смерть crypto-воркера (CDP-стаб с kill-switch), main-thread fallback, повторная отправка при мёртвом воркере.
- `scripts/device-e2e/verify-send-radio-drop.mjs` (новый, 20.12.2026) — настоящее отключение Wi-Fi-радиомодуля (`svc wifi disable`) во время отправки, офлайн 40 с, восстановление, проверка FIFO.
- `scripts/device-e2e/cdp-client.mjs` — добавлен метод `send` (сырые CDP-команды, аддитивно).

Запуск device-тестов:

```bash
node scripts/device-e2e/verify-send-device.mjs            # [message] [timeoutMs]
node scripts/device-e2e/verify-send-network-hang.mjs
node scripts/device-e2e/verify-send-process-kill.mjs
```
