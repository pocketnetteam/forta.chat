# WebRTC звонки — диагностика

## Цепочка соединения

1. **Исходящий звонок**: `startCall()` → `createNewMatrixCall(client, roomId)` → `call.placeVoiceCall()` / `placeVideoCall()` → SDK шлёт `m.call.invite` в комнату (или to-device).
2. **Входящий звонок**: сервер доставляет `m.call.invite` → SDK создаёт объект звонка и эмитит на клиенте событие `"Call.incoming"` → наш обработчик вызывает `handleIncomingCall()` → показ модалки и `answer()`.
3. **Соединение**: обмен SDP (offer/answer) и ICE-кандидатами через Matrix (room или to-device); при успехе состояние переходит в `Connected`.

## Возможные причины, почему звонки не соединяются

### 1. SDK не эмитит `Call.incoming` (входящие не приходят)

- В **matrix-js-sdk** (и ожидаемо в **matrix-js-sdk-bastyon**) событие `"Call.incoming"` выдаётся внутренним `CallEventHandler`, который подписывается на `m.call.invite` после синка.
- Если при создании клиента передаётся `disableVoip: true` (или по умолчанию в форке), то `CallEventHandler` не создаётся и входящие звонки не появятся.
- **Что сделано**: в опции создания клиента явно передаётся `disableVoip: false`.

### 2. Сервер не поддерживает или не проксирует VoIP-события

- События `m.call.invite`, `m.call.answer`, `m.call.candidates`, `m.call.hangup` должны доставляться сервером (room timeline и/или to-device).
- Если сервер matrix.pocketnet.app режет или не поддерживает эти типы событий, обмен SDP/ICE не завершится.
- **Проверка**: в консоли при исходящем звонке смотреть, уходит ли запрос и нет ли ошибок от API; на приёмной стороне — приходят ли в ленте события с типом `m.call.*`.

### 3. ICE/STUN/TURN

- TURN сервера SDK берёт через `client.getTurnServers()` (credы с homeserver'а, `/turnServer` / `.well-known`; в логе — «current turn creds expire in …»). Опции `iceCandidatePoolSize` / `fallbackICEServerAllowed` / явные `iceServers` (Google STUN) в `matrix-client.ts` закомментированы (PR #46): на Web запаса нет, на Android запасные Google STUN инжектит `rtc-peer-connection-proxy.ts`, если у звонка нет своих iceServers.
- Если оба абонента за симметричным NAT и TURN не настроен или недоступен, установка соединения может не пройти (диагностика: `webrtc-diagnostics.ts` пишет «ICE failed без relay» в отчёт о баге).

### 4. `createNewMatrixCall` возвращает `null`

- В upstream это происходит, когда `supportsMatrixCall()` возвращает false (нет `RTCPeerConnection`/`getUserMedia` или не secure context).
- **Проверка**: открывать чат по HTTPS (или localhost); в консоли не должно быть сообщения `"createNewMatrixCall returned null"`.

### 5. Проверка поддержки VoIP в клиенте

- В коде используется `client.supportsVoip()` (или запасной вариант `canSupportVoip`). Если в форке метод отсутствует или возвращает false, раньше мы блокировали старт звонка; теперь при созданном объекте звонка делаем только предупреждение в консоль и всё равно пытаемся инициировать звонок.

## Что смотреть в консоли при отладке

- При **исходящем** звонке: `[call-service] createNewMatrixCall returned null — WebRTC not available ...` (WebRTC недоступен), `[call-service] VoIP not supported by client but call created — attempting anyway` (предупреждение, попытка звонка всё равно выполняется), `[call-service] Failed to place call: ...` (ошибка размещения).
- При **входящем**: появляется ли лог `[call-service] handleIncomingCall: callId=...` — если нет, то либо не приходит `m.call.invite`, либо SDK не эмитит `"Call.incoming"`.
- Ошибки звонка: `[call-service] call error: <code> <message>` (например `ice_failed` = нужен TURN), `[call-service] PC connectiondead → hangup`.
- Состояния и ICE-статистика — не в консоли, а в диагностике отчёта о баге (`webrtc-diagnostics.ts`: ICE-состояние, GatheringState, байтовые счётчики, тип выбранной пары).

### Звонок с телефона (4G) на компьютер (WiFi)

На компьютере открой DevTools (F12) → Console, очисти лог. Позвони с телефона, прими на компе. Смотри: если в логах есть `call error: ice_failed` или в диагностике отчёта нет ни одного relay-кандидата — скорее всего нужен TURN. Сохрани отчёт о баге (он собирает ICE-факты автоматически) для настройки TURN или отладки.

## Внесённые изменения в коде

- **matrix-client.ts**: в опции создания Matrix-клиента добавлено `disableVoip: false`.
- **call-events.ts**: детальный вывод ошибки звонка (`call error: <code> <message>`); «мёртвое» соединение (событие `connectiondead` — ICE не восстановился за 20 с после restart) ловится и корректно рвёт звонок с тостом.
- **webrtc-diagnostics.ts**: опрос `getStats()` каждые 3 с — ICE/медиа-статистика и предупреждения для отчётов о баге (заменил ранние отладочные логи фаз соединения).

Подробный разбор логов при звонках Mobile ↔ Mac (успех только Mobile→Mac, фейл Mac→Mobile из‑за ICE + «impolite»): см. **docs/webrtc-logs-analysis.md**.
