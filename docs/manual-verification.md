# Фиксы, ждущие ручной проверки

Сюда попадает фикс, корректность которого **нельзя подтвердить автоматически** —
тестами, типами или сборкой. Обычно это означает: нужен реальный аппарат, нужен
взгляд человека на экран, или проверяется поведение при обновлении поверх старой
установки.

Список **пополняется тем же коммитом, что и фикс** — см. правило в `AGENTS.md`,
раздел «Definition of done». Проверил — поставь дату и перенеси запись
вниз, в «Проверено»; удалять не надо, история проверок полезнее пустого списка.

Формат записи:

```
### Название
- Коммит: e67f3863
- Почему нужен человек: <что именно не проверяется автоматически>
- На чём: <эмулятор / реальный аппарат / конкретная модель>
- Шаги: <по пунктам>
- Статус: ☐ не проверено
```

---

## Ожидают проверки

### Soft keyboard ownership (bulk forward / caption / search overlays)
- Коммит: (коммит с `src/shared/lib/keyboard/` + ForwardPicker/MessageInput/Modal)
- Почему нужен человек: IME open/close и inset lift видны только на реальном WebView;
  unit-тесты покрывают policy и отсутствие autofocus, но не анимацию клавиатуры OEM.
- На чём: Android Capacitor (желательно Samsung + Xiaomi) и iOS.
- Шаги:
  1. Мультиселект нескольких файлов → Переслать.
     - **Ожидается:** ForwardPicker открывается **без** выезда клавиатуры; список чатов
       полностью виден; поиск открывает IME только после тапа в поле поиска.
  2. Выбрать целевой чат.
     - **Ожидается:** один спокойный переход; клавиатура открывается у caption-композера
       (не мигает open→close→open); bulk-preview виден.
  3. Edit / Reply в обычном чате — IME открывается на поле ввода.
  4. Emoji → вкладка GIF: сетка не перекрыта клавиатурой; поиск GIF — только по тапу.
  5. Donate / Bug report: поле ввода получает фокус (формам разрешён autofocus).
  6. Invite link modal: IME **не** открывается на readonly-поле.
- Статус: ☐ не проверено
### Desktop screen sharing consent and display selection
- Commit lookup: `git log -1 -- electron/display-capture.cjs`
- Devices: macOS with the system picker and a Windows or Linux desktop using the fallback dialog, with two displays.
- Steps: start a test call, select the second display and confirm the peer sees only that display. Stop sharing, request it again, and cancel. Confirm no new video reaches the peer and voice continues. Repeat after reloading the call window while the picker is open.
- Status: ☐ Native desktop picker checks pending.

### Starting an outgoing call on iOS 17.3
- Cold-launch Forta in the foreground on an iPhone running iOS 17.3.x. Place a voice call to a test peer with microphone permission already granted. Verify that the peer receives the invitation and both phones receive audio. Repeat after a fresh launch.
- During a separate test call, interrupt audio with a genuine cellular call, Siri or a system alarm. Verify that Forta ends the affected call, including during setup, and that a subsequent call can use the microphone. If the external interruption overlaps the very first microphone capture, record whether iOS marked the app inactive, a system call present, or WebKit capture inactive.
- Baseline on iPhone XR (iOS 17.3.1): in three fresh launches, acquiring the microphone without placing a call produced a native interruption within 1 ms of obtaining a live audio track. In a separate outgoing call, the interruption handler ended the call even when native audio routing had not started.
- On the same XR, remote audio playback could also interrupt an active host audio session. Holding only the remote audio element's stream assignment for 1.8 s moved the disconnection with it. Activating the host at the element's first `playing` event still failed. Activating it after a subsequent `timeupdate` showed that the same stream's clock had advanced preserved two-way audio. Check the first microphone capture and the start of remote playback separately.
- Check system call priority both while the invitation is ringing and after remote audio has started. An independent test CallKit provider with a generic handle can exercise system arbitration without a phone number. Verify that Forta's own incoming-call reports still follow the normal busy handling.
- On 2026-12-04 the signed release candidate on XR preserved the outgoing call on both cold launches despite the initial microphone interruption. Remote playback advanced by 0.245–0.249 s before native routing started. Both phones received audio. One connected call survived a background/foreground transition and the other recovered from a Samsung camera permission denial and a rapid off/on cycle.
- On the same XR, a signed diagnostic build added an independent local CallKit provider. Its incoming call ended the pending invitation before the Samsung answered and interrupted a separate established call. Both phones released the calls. On the stock build, reporting and clearing Forta's own incoming call during a pending invitation left the outgoing call ringing until normal timeout. Carrier calls, Siri and alarms coinciding with the very first microphone capture still require separate device checks.
- Returning from the background before the peer answered revealed another failure on that candidate. The host had activated audio while the call was ringing. On return, Forta received an interruption 22 ms after remote playback began and ended the call. On the corrected stock build, returning after 4.59 s in the background before the answer preserved the call and two-way video. In a separate cold launch Samsung answered while XR was still in the background. Audio counters on Samsung advanced in both directions before XR returned, and the same call remained connected after 18.85 s away.

### Camera recovery during an established voice call
- Commit lookup: `git log -1 -- patches/matrix-js-sdk-bastyon+23.2.5.patch`
- Hardware coverage: Android Camera2 and iOS WKWebView can handle competing capture sessions differently from synthetic cameras.
- Devices: an Android phone with the native call screen and an iPhone, paired with a test peer.
- Steps:
  1. Establish a voice call. On Android with camera permission initially absent, enable video and grant permission. Observe remote moving frames after the first tap and check that voice continues.
  2. Enable the other participant's camera. Repeat with both participants tapping together. Confirm two-way audio and moving video on both screens.
  3. Temporarily deny the camera, restore access, then retry on the same call. Verify that the button reflects the actual camera state and that the next call also has working audio and video.
  4. End the call while camera acquisition is pending. Verify that the camera indicator clears and that the next call can capture immediately.
  5. On Android, hold Camera2 open from a competing capture session, then request video in the voice call. Confirm the app reports the failed start, the remote party keeps receiving audio, and releasing the competing session allows an in-call retry to produce moving frames.
  6. Place the voice call from an iOS 17 device to Android. Enable the cameras together, then repeat in a fresh call with iOS about 700 ms behind Android. Confirm that both phones sent video offers, iOS applied the answer, and inbound audio bytes and decoded video frames advance on both phones. Check again after turning the iPhone camera off and back on. Local preview alone cannot establish that the other phone received video.
  7. Start a fresh voice call. Turn on the iPhone camera, wait for Android to receive frames, and turn the iPhone camera off. Now turn on the Android camera. The iPhone must display the Android video while its own camera stays off. Turn its camera back on and check two-way video and audio.
- Emulator coverage (2026-11-30): in an established API 35 Camera2-to-Chrome voice call, Chrome enabled video first. Tapping the Android call screen button and granting the first system camera permission issued one enable request. Both peers continued receiving audio and decoding video.
- Failure and retry (same emulator): CameraService refused the first capture while both peers continued receiving audio. After access was restored, tapping the same button again enabled two-way video on the existing call.
- Integration retest (2026-12-03): on Android API 35 and Chrome both camera orders kept two-way audio and advancing decoded video after a room negotiation reached the peer but its HTTP response failed 16 seconds later. The Android-first run and the Chrome-first run both ended the negotiation in stable state. The latter also included a real Camera2 denial and an in-call retry. These calls used local Matrix event delivery.
- A two-Chromium test delivered simultaneous offers. The peer performing SDP rollback kept its established call after successfully negotiating the alternative offer and receiving a late error for its superseded offer.
- Old WebKit regression (2026-12-04): during a simultaneous camera upgrade, a local relay delivered retransmissions before primary video packets. WebKit 17.4 rejected the answer in both baseline calls. With the fix, both calls reached stable signalling and both peers decoded video. In a separate post-negotiation loss test, Chromium retransmitted eight packets and WebKit received all eight.
- The same relay reproduced the failure on an incoming video offer after WebKit had already enabled its camera. The fixed SDK accepted that offer in both call directions, including after WebKit had released its local camera. The receiving SDK exposed a live video track to the app. A separate run delivered the first answer and subsequent offer in one Matrix batch.
- Physical devices (2026-12-04): iPhone XR on iOS 17.3.1 and Samsung SM-A528B passed both camera orders and two simultaneous upgrades (target tap offsets 0 and 700 ms). The iPhone received its peer's first video while its own camera was off, and both peers decoded new frames after turning it back on. Denying the actual Android camera permission preserved the call and two-way audio; granting it on the next tap restored video in that call.
- Ending the call from XR while Android's permission dialog was open dismissed the dialog and left Forta with no active camera client, including after a later grant. In the next call, a per-app Android camera policy denied access despite the runtime grant. Audio continued, and after the original policy was restored the same call carried video both ways. This exercised CameraService refusal; concurrent capture by a second physical app remains unverified.
- On iPhone XR, also let Samsung answer the voice call while the iPhone app is in the background. After returning, enable only the iPhone camera first. On RC2, capture requested audio and video 24 ms after the tap, despite the sender having a live microphone. The SDK stopped that track and switched the sender to a fresh microphone. About 300 ms after the switch the audio interruption handler ended the call. For a passing run, verify the original mic track and sender throughout the upgrade, advancing peer video frames and audio counters, and a second camera enable after releasing it.
- On RC3, video-only capture preserved the original live mic and sender, but the XR still ended the call 0.45 s after attaching the video track. A separate diagnostic build delayed the two new muted previews. The system interruption still arrived before either preview was attached, with both WebKit captures active. Preserving that call once allowed Samsung to decode 940 frames. A subsequent independent CallKit provider muted both WebKit captures without a second host interruption notification. Recheck external-call priority after a camera upgrade that survives a host interruption.
- On stock RC4, the XR survived the same background-answer / iPhone-first camera upgrade, kept the same microphone, and sent frames to Samsung. Releasing the XR camera for 1.8 s and reopening it, denying then granting the Samsung camera permission, toggling the XR mic and a 4.1 s background round trip all preserved the same call. A fresh call negotiated two crossed offers about 0.69 s apart and both phones received moving video. With the mic intentionally disabled before the first camera enable on a fresh foreground call, Samsung received video while muted and audio energy and samples increased after unmute.
- A signed diagnostic copy of RC4 added only an independent CallKit provider. After a successful camera handoff, the external call rang and the SDK was already ended in the next sample 222 ms later. The Samsung received a remote hangup. The normal signed app was restored afterward.
- On Samsung, with remote video off and the local preview visible, let the controls fade out. Tap the blank call background to reveal them. Repeat with a double tap at the former hangup position, including with system animations disabled. RC4 could leave the panel inaccessible and accept an invisible hangup. RC5 restored single taps; a physical 118 ms double tap with animations disabled still ended the call. After the fix, verify both gestures leave the same call connected and that a separate intentional hangup still works.
- After turning off the Samsung camera, query Android CameraService for this app during the call. RC4 kept Camera2 open for over two minutes after mute until hangup. Re-enable, confirm actual frames arrive on XR, turn it off again and verify zero camera clients while audio continues. Encoded frame counters alone cannot prove camera release.
- Final Samsung verification with system animations disabled: tapping the background or double tapping the hidden hangup position (106 ms between touch-downs) revealed the controls and kept the same peer connected. CameraService reported one Forta Camera2 client before OFF, zero while both peers continued exchanging voice, then one after ON. The XR received 72 new video frames before enabling its own camera. Both phones then received moving video. API 24 instrumentation additionally covered the original 110 ms touch-up to touch-down interval with animations both disabled and enabled.

### Выключенные входящие остаются выключенными после потери хранилища WebView
- Коммит: см. `git log -1 -S "resolveIncomingCallsEnabled" -- src/shared/lib/push/incoming-calls-setting.ts`
- Почему нужен человек: потеря только хранилища WebView при живых SharedPreferences/UserDefaults воспроизводится
  на аппарате; тесты проверяют логику (`incoming-calls-setting.test.ts`). Раньше JS после такой потери считал
  входящие включёнными, и звонок через /sync звонил, хотя пользователь их выключил (ревью звонков 2026-10-04, C05).
  iOS-часть (`IOSPushIntentPlugin.getIncomingCallsEnabled`) не собиралась в этой сессии — проверить сборкой под XR.
- На чём: Samsung SM-A528B (отладочная сборка из ветки чистки) ↔ веб TEST1; iPhone XR для iOS.
- Шаги:
  1. Настройки → «Входящие звонки» выключить. Остановить приложение.
  2. Убрать значение у JS: по CDP `localStorage.removeItem("forta-chat:incoming_calls_enabled")` и перезапустить
     приложение. Стирать весь Local Storage (`run-as … rm -rf 'app_webview/Default/Local Storage'`) — это и есть
     очистка хранилища ОС, но вместе с ней пропадает сессия: после неё войти заново.
  3. Открыть приложение, веб звонит.
     - **Ожидается:** телефон не звонит; в настройках переключатель «выключен».
     - **Раньше:** телефон звонил, переключатель показывал «включен».
- Статус: ☐ не проверено
- Статус: ☑ проверено 2026-10-08 на Samsung SM-A528B, отладочная сборка ветки: входящие выключены (JS и натив), стёрт весь Local Storage WebView — это разлогинило приложение, владелец вошёл заново. После входа JS-значение `"false"` взято из натива (раньше считалось бы «включено»). Звонок с веба: `FortaPush: Call push dropped: incoming calls are off` и `[call-service] incoming call ignored, incoming calls are off`, рингера и экрана нет, гейт зелёный (`.bench/runs/rel/c05-*`). Настройка возвращена во «включено». iOS-часть не собиралась.

### iOS: отклонённый на CallKit до прихода инвайта звонок не звонит снова
- Коммит: см. `git log -1 -- src/shared/lib/native-calls/native-call-bridge.decline.test.ts`
- Почему нужен человек: тест проверяет мост на имитации событий CallKit; что решение доживает до инвайта при
  холодном старте от VoIP-пуша, видно только на iPhone. Раньше `callDeclined` до появления MatrixCall вызывал
  `rejectCall` без звонка, iOS своего маркера не хранит — поздний инвайт звонил ещё раз (ревью звонков 2026-10-04, C08).
- На чём: iPhone XR (вход TEST3, приложение выгружено) ← звонок с веба или Samsung; нужен работающий шлюз VoIP-пушей.
- Шаги:
  1. Выгрузить Forta, позвонить на XR, на экране блокировки сразу нажать «Отклонить» в CallKit.
     - **Ожидается:** в консоли `Decline kept for the invite still to come`, затем `Pre-rejected incoming call`;
       звонящий получает отказ, повторного звонка нет.
     - **Раньше:** после запуска приложения тот же звонок звонил ещё раз.
- Статус: ☐ не проверено

### iOS: повторный VoIP-пуш после ответа не звонит заново и не обрывает разговор
- Коммит: см. `git log -1 -- ios/App/App/VoIPPushCoordinator.swift`
- Почему нужен человек: Swift-ветку проверяет только сборка; дубль VoIP-пуша приходит от APNs или шлюза. Раньше после
  передачи звука WebKit запись CallKit закрывалась, повторный пуш с тем же `call_id` показывал новый рингер, а
  «Отклонить» на нём завершал живой звонок (ревью звонков 2026-10-04, C07).
- На чём: iPhone XR ← звонок с веба, повторный пуш тем же `call_id` (тестовый отправитель VoIP-пушей стенда).
- Шаги:
  1. Ответить на звонок через CallKit, затем отправить повторный VoIP-пуш с тем же `call_id`.
     - **Ожидается:** в системном логе `[VoIPPush] already answered: ended call …`, нового рингера нет, разговор
       продолжается.
     - **Раньше:** появлялся второй рингер, «Отклонить» на нём завершал разговор.
- Статус: ☐ не проверено

### Звонок сразу после отбоя прошлого звонит
- Коммит: см. `git log -1 -- android/app/src/main/java/com/forta/chat/plugins/webrtc/ReleaseScopePolicy.kt`
- Почему нужен человек: правило и проводку закрывают `ReleaseScopePolicyTest`, `ReleaseScopeContractTest` и тест
  finalize-call, но что звонок действительно звонит, видно только на аппарате. Раньше закрытие соединений прошлого
  звонка (шаг 4 JS-финализации или фоновый поток `CallForegroundService`) шло через 60–300 мс после отбоя и закрывало
  соединение, которое SDK уже создал для инвайта следующего звонка: `setRemoteDescription: no PeerConnection`,
  инвайт молча отбрасывался, звонящий висел на «соединении» до своего таймаута (Samsung, 2026-10-08, сдвиг 4 с в
  `.bench/runs/rel/c09.sh`).
- На чём: Samsung SM-A528B ↔ веб TEST1 и TEST3, отладочная сборка ветки.
- Шаги:
  1. `OFFSETS="3800 4000 4000 4200 4400" .bench/runs/rel/c09.sh`: TEST1 звонит и сбрасывает на 5-й секунде, TEST3
     звонит так, что его инвайт приходит в первые сотни миллисекунд после отбоя.
     - **Ожидается:** экран входящего показывает TEST3 и звонит в каждом повторе, где инвайт пришёл после отбоя; в
       логкате `Closed N PeerConnection(s) of the ended call; kept [pc_…], created after it`; нет
       `setRemoteDescription: no PeerConnection`. Гейт после каждого повтора зелёный, микрофон после отбоя свободен.
     - **Раньше:** экран TEST3 не появлялся или сразу закрывался, `[call-service] incoming call already ended by the
       SDK (expired invite)`.
- Статус: ☐ не проверено
- Статус: ☑ проверено 2026-10-08 на Samsung SM-A528B, отладочная сборка с исправлением (`f5c60d41`): `OFFSETS="3800 4000 4000 4200 4400" .bench/runs/rel/c09.sh` — во всех 5 повторах экран показал TEST3 и звонил (28 → 21 с), TEST3 «соединение» до своего отбоя; в повторах 1, 2 и 5 инвайт попал в окно: `Closed 0 PeerConnection(s) of the ended call; kept [pc_2_…], created after it` (в повторе 5 — от обоих путей: шаг JS-финализации и поток сервиса). `no PeerConnection` / `expired invite` — 0. Гейт после каждого повтора зелёный (`.bench/runs/rel/c09-n1-*`).
- Статус: ☑ без регресса 2026-10-09 на Samsung SM-A528B, отладочная сборка ветки (`ed42bf68`): `OFFSETS="3800 4200 5000" .bench/runs/rel/c09.sh` — во всех 3 повторах экран показал TEST3 и звонил, «занято» и `no PeerConnection` — 0, гейт после каждого повтора зелёный (`.bench/runs/rel/full-1009b.log`).

### Поздний отбой прошлого звонка не закрывает экран входящего следующего
- Коммит: см. `git log -1 -- android/app/src/test/java/com/forta/chat/plugins/calls/IncomingScreenOwnershipContractTest.kt`
- Почему нужен человек: гонка между отложенным закрытием экрана для звонка A и intent'ом, который уже перерисовал
  тот же экран под звонок B, видна только на аппарате; контрактный тест фиксирует, что проверка владельца стоит
  внутри отложенного действия (ревью звонков 2026-10-04, C09).
- На чём: Samsung SM-A528B ↔ два веб-клиента (TEST1 и TEST3), сборка из ветки чистки.
- Шаги:
  1. TEST1 звонит на Samsung, через 3 с кладёт трубку; в ту же секунду звонит TEST3.
     - **Ожидается:** экран входящего показывает TEST3 и звонит; если в логе есть
       `Remote hangup for <A> skipped: screen now shows <B>` — защита сработала.
     - **Раньше:** экран и рингер звонка TEST3 закрывались отбоем TEST1.
  2. Повторить 5 раз; гейт стенда после каждого зелёный.
- Статус: ☐ не проверено (гонка редкая, наблюдать)
- Статус: ☑ без регресса 2026-10-08 на Samsung SM-A528B, отладочная сборка ветки (`324053c2`): TEST1 звонит и сбрасывает на 5-й секунде, прогретый TEST3 звонит со сдвигом 3,5 / 4 / 4,5 / 5 / 5,5 с от набора TEST1 (`.bench/runs/rel/c09.sh`). Сдвиги 4,5–5,5 с: экран показал TEST3 и звонил, отбой TEST1 его не закрыл; 3,5 с: инвайт TEST3 пришёл, пока звонил TEST1, — занято, как задумано. Сама гонка (`Remote hangup … skipped`) не поймалась — наблюдать дальше. Сдвиг 4 с вскрыл другую ошибку: инвайт TEST3 пришёл через 300 мс после отбоя TEST1, `CallForegroundService.onDestroy` звонка TEST1 закрыл все PeerConnection уже после того, как SDK создал соединение для TEST3, — `setRemoteDescription: no PeerConnection`, звонок TEST3 не зазвонил, у TEST3 «соединение» до отбоя (см. «Ожидают решения» в `docs/plans/2026-10-08-calls-next-session.md`). Гейт после каждого повтора зелёный.

### Поздняя остановка звука прошлого звонка не сбрасывает звук следующего
- Коммит: см. `git log -1 -- android/app/src/main/java/com/forta/chat/plugins/calls/AudioRouterOwnership.kt`
- Почему нужен человек: гонку закрывают тесты правила (`AudioRouterOwnershipTest`), проводки (`AudioRouterOwnerContractTest`)
  и моста (`native-call-bridge.audio-owner.test.ts`), но что звук звонка B действительно остаётся, видно только на
  аппарате. Раньше `stopAudioRouting` звонка A из очереди выполнялся после ответа на звонок B и возвращал MODE_NORMAL
  посреди разговора B (ревью звонков 2026-10-04, C02).
- На чём: Samsung SM-A528B ↔ веб TEST1, отладочная сборка из ветки чистки (нужен CDP).
- Шаги:
  1. По CDP задержать только доставку остановки в натив: `Capacitor.nativePromise` для `NativeCall.stopAudioRouting`
     сразу отвечает JS и шлёт вызов в натив через 30 с (`.bench/runs/rel/c02.sh`). Если JS ждёт задержанный
     вызов, финализация держит и `reportCallEnded`: слот Telecom звонка A остаётся ACTIVE, и звонок B по /sync
     пропускается как «занято» (`ensureIncomingCallVisible: ringer already up, skip`) — гонка не воспроизводится.
  2. Веб звонит, телефон отвечает, через 10 с веб кладёт трубку; сразу веб звонит снова, телефон отвечает.
     - **Ожидается:** в логкате `stop(<A>) — router owned by <B>, ignored`; у звонка B `dumpsys audio` =
       MODE_IN_COMMUNICATION до его отбоя, звук идёт, после отбоя B — MODE_NORMAL.
     - **Раньше:** через 8 с после ответа на B режим падал в MODE_NORMAL, звук пропадал.
  3. Регресс без задержки: серия из 5 звонков подряд, после каждого гейт стенда зелёный.
- Статус: ☐ не проверено
- Статус: ☑ проверено 2026-10-08 на Samsung SM-A528B, отладочная сборка ветки (`324053c2`): по CDP `Capacitor.nativePromise` задерживал `NativeCall.stopAudioRouting` на 30 с; звонок A 43 с, сразу звонок B. Остановка A ушла из JS в 12:03:28Z и дошла до натива в 15:03:58 (МСК) — через 9 с после соединения B: `stop(<A>) — router owned by <B>, ignored`. Режим во время B каждые 3 с — `MODE_IN_COMMUNICATION`, после отбоя B — `MODE_NORMAL`, гейт зелёный (`.bench/runs/rel/c02-*`).
- Статус: ☑ проверено 2026-10-09 на Samsung SM-A528B, отладочная сборка ветки (`ed42bf68`), задержка только нативной доставки (шаг 1): звонок A 43 с, сразу звонок B, B соединился около 19:01:58, остановка A дошла до натива в 19:02:11: `stop(<A>) — router owned by <B>, ignored`. Режим во время B каждые 3 с — `MODE_IN_COMMUNICATION`, после отбоя B — `MODE_NORMAL`, гейт зелёный (`.bench/runs/rel/c02-run.log`, `c02-logcat.txt`).

### Микрофон отпускается, если звонок кончился, пока шёл запрос микрофона
- Коммит: см. `git log -1 -S "releaseUnadoptedMedia" -- src/features/video-calls/model/call-events.ts`
- Почему нужен человек: тесты проверяют логику на моках, а то, что SDK кладёт поток в `MediaHandler.userMediaStreams`
  и не отдаёт его звонку, видно только в живом WebView. Раньше звонок, отменённый во время `getUserMedia`, оставлял
  микрофон занятым, и следующий звонок получал тот же поток (ревью звонков 2026-10-04, C03).
- На чём: Samsung SM-A528B ↔ веб TEST1, отладочная сборка из ветки чистки (нужен CDP).
- Шаги (отзывать разрешение не нужно: на Android системный запрос идёт в `ensureCallPermissions` до звонка, а гонку
  создаёт задержка `getUserMedia` SDK через CDP, `.bench/runs/rel/c03.sh in|out`, 15 с):
  1. `c03.sh in`: веб звонит, телефон отвечает, веб сбрасывает, пока ответ ждёт микрофон.
  2. `c03.sh out`: телефон звонит из чата, через 4 с кладёт трубку на нативном экране, пока набор ждёт микрофон.
     - **Ожидается:** в логе `the call ended while answering` или `Failed to place call` и
       `MediaHandler stopUserMediaStream()`; дорожки позднего потока `ended`; сразу после звонка гейт стенда зелёный —
       `MODE_NORMAL`, нет клиента AudioRecord у `com.forta.chat`.
     - **Раньше:** поздний поток оставался в `MediaHandler` живым (следующий звонок получал его же), а нативный старт
       звука для закончившегося звонка поднимал `MODE_IN_COMMUNICATION` уже после разборки.
- Статус: ☐ не проверено
- Статус: ☒ частично 2026-10-08 на сборке `f5c60d41` (до исправления режима): входящий — поток остановлен
  (`audio:ended`, `stopUserMediaStream`), но `ensureCommunicationMode(startLocalAudio)` поднял `MODE_IN_COMMUNICATION`
  через 9 с после разборки, режим держался ~27 с; исходящий — после отбоя `placeVoiceCall` упал (`Invalid ICE server
  configuration`), ветка ошибки отпускала только свои фиды: поток остался `audio:live`, режим ~40 с. Оба случая закрыты
  `releaseLateMedia` (поток + невзятые потоки `MediaHandler` + остановка маршрутизации с `callId`) — перепроверить
  (`.bench/runs/rel/c03-*`).
- Статус: ☑ проверено 2026-10-08 на Samsung SM-A528B, сборка с исправлением (`00a3cede`), `getUserMedia` SDK задержан на 15 с: входящий — веб сбросил, пока ответ ждал микрофон, `the call ended while answering` → `stopUserMediaStream`, дорожка `ended`, режим, поднятый поздним `ensureCommunicationMode(startLocalAudio)`, сброшен через 0,7 с (`stop() — inactive but device left in MODE_IN_COMMUNICATION, brute-resetting`); исходящий — отбой на нативном экране через 6 с, `Failed to place call` → тот же сброс потока и режима через 0,8 с. Гейт зелёный сразу и через 10 с в обоих (`.bench/runs/rel/c03-*`).
- Статус: ☑ без регресса 2026-10-09 на Samsung SM-A528B, отладочная сборка ветки (`ed42bf68`), `getUserMedia` SDK задержан на 15 с: входящий — `the call ended while answering`, поток `audio:ended`; исходящий — `Failed to place call`, поток `audio:ended`; гейт зелёный сразу и через 10 с (`.bench/runs/rel/full-1009b.log`).

### Local Node Proxy и переключатель прокси в Networking
- Коммит: (коммит с `src/entities/proxy/` + `src/shared/lib/pocketnet/local-node/`)
- Почему нужен человек: health ping и RPC к seed-нодам зависят от сети устройства; UI picker
  и Tor-секция ниже проверяются взглядом. Unit-тесты покрывают store/allowlist/routing на моках.
- На чём: Android (cleartext `usesCleartextTraffic=true`) и/или Electron; опционально localhost web.
- Шаги:
  1. Настройки → Сеть: над Tor виден блок «Прокси Pocketnet» с текущим значением и кнопкой «Сменить».
  2. Выбрать gateway `2.pocketnet.app` — статус становится reachable; профили/каналы грузятся.
  3. Выбрать **Local Node Proxy** — health «Локальные ноды готовы» (или ошибка, если ноды недоступны);
     открыть свой профиль / поиск пользователей — данные приходят без gateway `:8899`.
  4. Вернуть **Auto**, при доступных gateway — как раньше; Tor Never/Auto/Always не ломается.
  5. Регистрация нового аккаунта при режиме Local не зависает на captcha (идёт через remote Proxy16).
- Статус: ☐ не проверено

### Диалог перехода на Local Proxy при мёртвых gateway (pdirectdialog)
- Коммит: (коммит с `run-proxy-boot-offer` + `ProxyLocalOfferDialog`)
- Почему нужен человек: нужен реальный недоступный `:8899` и живые seed-ноды; unit-тесты мокают race.
- На чём: Android / Electron / **браузер localhost** (`npm run dev:local-node`); режим прокси **Auto** (не закреплённый gateway).
- Шаги:
  1. Заблокировать `*.pocketnet.app:8899` (hosts/firewall) так, чтобы Local Node Proxy (IP seeds) ещё отвечал.
  2. Холодный старт → через ~4 с decision (если remotes ещё молчат, Local жив) диалог «Внешние прокси не отвечают…»; пинги remotes не abort’ятся на 4 с — поздний ответ закрывает диалог и оставляет gateway.
  3. **Да** → в Networking выбран Local Node Proxy; профили грузятся.
  4. Повторный старт с тем же блоком после **Нет** — диалог больше не показывается до перезапуска приложения.
  5. Без блокировки remotes — диалог не появляется; sticky указывает на ответивший gateway.
  6. Браузер: `npm run dev:local-node` (Vite + CORS relay `:18081`); без relay Local RPC на IP падает с `relaydisabled` / upstream error.
- Статус: ☐ не проверено

### Пуши приходят на все Android-телефоны одного аккаунта
- Коммит: (коммит с `push_own_pushkey` в `src/shared/lib/push/push-service.ts`) и `b74ebd0b` (список своих pushkey
  по app_id); при слиянии upstream 1.13.8 обе проверки работают вместе
- Почему нужен человек: тесты проверяют, какие pusher'ы удаляются, на моках; что Sygnal
  действительно доставляет на оба устройства и что мёртвый pusher после переустановки сервер
  убирает сам, видно только на реальных аппаратах.
- На чём: два реальных Android с одним аккаунтом (или Android + эмулятор с Google Play).
- Шаги:
  1. Поставить новую сборку на оба, войти одним аккаунтом, открыть приложение сначала на A,
     потом на B.
  2. Закрыть приложение на обоих, прислать сообщение с третьего аккаунта.
     - **Ожидается:** пуш на A и на B (раньше — только на B, открытом последним).
  3. `getPushers()` в chrome://inspect: два `fortaandroid` с разными pushkey.
  4. На A: Настройки → Приложения → Forta → очистить данные, войти заново, прислать сообщение.
     - **Ожидается:** пуш на A (один звук) и на B; старый pusher A исчезает из `getPushers()`
       после первого пуша на него (FCM отклонил токен).
- Статус: ☐ не проверено

### Полноэкранные мобильные панели не уходят под навбар Android
- Коммит: (коммит с `src/app/__tests__/nav-bar-inset-panels.test.ts`)
- Почему нужен человек: отступ берётся из `--safe-area-inset-bottom`, которую подставляет
  MainActivity; тест проверяет только классы. Видно лишь на устройстве с навбаром (кнопки или жесты).
- На чём: Android с кнопочным навбаром и с жестами, iOS с home indicator.
- Шаги:
  1. Настройки → Мой профиль → прокрутить вниз: «Удалить аккаунт» целиком над навбаром; открыть
     клавиатуру в поле «Сайт» — форма прокручивается выше клавиатуры.
  2. Настройки → Оформление / Локальный ИИ / О приложении: последний элемент прокручивается выше навбара.
  3. Новая группа: последний пользователь в списке и последний участник на шаге с названием
     видны над навбаром, при открытой клавиатуре — над ней.
  4. Чат → вложения → Опрос: кнопка «Создать» над навбаром; при открытой клавиатуре лист поднят над ней.
  5. Регистрация (новый аккаунт): шаги не залезают под статус-бар и навбар.
- Проверено 2026-10-14 на P80230321000407 (Android 13, кнопочный навбар 48 px): шаг 1 без
  клавиатуры — «Delete account» над навбаром (до фикса был под ним).
- Статус: ☐ шаги 1 (клавиатура), 2–5 не проверены

### Service worker отдаёт ответ по заголовкам: прогресс загрузки видео, нет 30-секундных обрывов
- Коммит: (коммит с `countResponseBytes` в `public/service-worker.js`)
- Почему нужен человек: тест гоняет SW в vm на Node; живой SW обновляется только когда старый
  отпустит запросы (поверх старой установки новый висит в `waiting` до перезапуска приложения),
  а кольцо прогресса на медленной сети оценивает глаз. Electron-путь (`torAnswerElectron`) на
  устройстве не проверялся.
- На чём: Android (реальный аппарат, медленная сеть / мобильный интернет), Electron, веб.
- Шаги:
  1. Обновиться поверх старой сборки, перезапустить приложение; в DevTools SW должен содержать
     `countResponseBytes`.
  2. Видео в чате, которого нет в кэше (~15+ МБ), на медленной сети: тап «скачать» → кольцо
     заполняется, подпись «N МБ / 16.6 МБ» растёт; загрузка не обрывается через 30 с.
  3. Настройки → Tor/сеть: счётчики трафика растут как раньше (байты считаются в фоне).
- Проверено 2026-10-14 на P80230321000407 (Android, Wi-Fi): до фикса 4 попытки по 30 с
  (`fetch` в SW: заголовки 150 мс, тело 48 с — страница ждала тело целиком); после фикса
  страница получает заголовки за 103 мс, видео 16.6 МБ скачалось одной попыткой и играет.
  Шаг 2 — с троттлингом SW через CDP (300 КБ/с, HTTP-кэш WebView очищен): кольцо заполняется,
  подпись «2.0 MB / 16.6 MB». Повторная загрузка того же файла берётся из HTTP-кэша WebView за
  секунды — кольцо там мелькает, это не баг.
- Статус: ☑ шаги 1–2 проверены 2026-10-14; ☐ шаг 3 и Electron

### Видео: чёрный `poster` вместо заглушки WebView, оверлей не перекрывает Video.js
- Коммит: (коммит с `src/shared/lib/video-poster.ts`)
- Почему нужен человек: серую заглушку «play», которую Android WebView рисует на `<video>` без
  `poster`, видно только на реальном WebView; тест проверяет лишь, что атрибут стоит.
- На чём: Android 7 (старый WebView) и Android 14, iOS 15+.
- Шаги:
  1. Видео в чате: тап «скачать» → после загрузки до первого кадра нет серой иконки, кадр чёрный.
  2. Видео на паузе в Video.js: панель (play, перемотка, громкость, настройки, PiP, fullscreen)
     нажимается; поверх нет второй кнопки play и дубля длительности.
  3. Просмотрщик медиа, превью перед отправкой, «Хранилище», кружки, ленточные видео, плитки
     звонка: при открытии не мелькает серая заглушка.
- Проверено 2026-10-14 на P80230321000407 (Android): шаг 2 — после загрузки видна только панель
  Video.js, тап по её play запускает видео, перемотка идёт.
- Статус: ☐ шаги 1 и 3 не проверены

### Видео в чате: автозапуск после первого тапа, иконка «скачать», чёрная карточка
- Коммит: (коммит с `src/features/messaging/ui/VideoPlaceholderPattern.vue`)
- Почему нужен человек: `play()` вызывается после асинхронной загрузки файла, а не прямо в обработчике
  тапа; разрешит ли его WebView/WKWebView (политика автозапуска со звуком), тестом не проверить.
  Вид фона-паттерна и чёрной карточки в обеих темах тоже оценивает глаз.
- На чём: Android 7 (старый WebView), Android 14, iOS 15+, веб.
- Шаги:
  1. Видео, уже лежащее в кэше медиа: на заглушке иконка ▶; один тап → видео загружается и сразу
     играет, второй тап не нужен.
  2. Видео не в кэше: на заглушке иконка «скачать» (стрелка вниз); тап → кольцо прогресса →
     видео само начинает играть.
  3. Отмена загрузки на кольце, затем повторный тап: после загрузки снова автозапуск.
  4. Светлая и тёмная темы: карточка видео без подписи/ответа/пересылки чёрная, без синей
     обводки; паттерн (плёнка, цветное свечение) заметен, но не мешает кнопке.
- Статус: ☐ не проверено

### «Поделиться в другие приложения» из «Переслать в…» и галереи
- Коммит: (коммит с `src/features/messaging/model/use-external-share.ts`)
- Почему нужен человек: тесты проверяют, что уходит в `Share.share`, но не то, что системное меню
  открывается и чужие приложения принимают файлы из `cache/share-out` (FileProvider, MIME по расширению).
- На чём: Android 7 (старый WebView) и Android 14, iOS 15+.
- Шаги:
  1. Пост из ленты автора → «Переслать» → иконка «Поделиться» в шапке → Telegram/WhatsApp:
     уходит только ссылка `https://bastyon.com/post?s=…`, без текста.
  2. Текст с `bastyon://` и упоминанием → поделиться: ссылка вида `https://bastyon.com/…`,
     упоминание как `@Имя`; прочие ссылки не изменены.
  3. Фото с подписью в зашифрованном чате → поделиться: получатель видит картинку (не битый файл) и подпись.
  4. Видео ~100 МБ на Android 7 → поделиться: приложение не падает, видео открывается у получателя.
  5. Выделить текст + фото + опрос → «Переслать» → поделиться: несколько элементов, опрос — текстом.
  6. Закрыть системное меню без выбора: «Переслать в…» остаётся открытым.
  7. Галерея (полноэкранный просмотр) → кнопка «Поделиться» рядом с «Сохранить».
  8. Нерасшифрованное или неотправленное сообщение: в меню нет «Переслать». На вебе/Electron иконки «Поделиться» нет.
- Статус: ☐ не проверено

### Кошелёк в шапке чатов: логотип крутится при загрузке, красный при ошибке
- Коммит: (коммит с `src/widgets/sidebar/ui/WalletHeaderButton.vue`)
- Почему нужен человек: тесты проверяют классы, но не плавность вращения и то, что кнопка не меняет ширину.
- На чём: веб, Android (старый WebView).
- Шаги:
  1. Холодный старт: логотип крутится с первого кадра, пока не придёт баланс.
  2. Нажать на кнопку: сумма остаётся на месте, логотип делает хотя бы один полный оборот и
     останавливается ровно, без рывка назад.
  3. Отключить сеть и нажать: логотип красный, последняя сумма видна; после успешного обновления — обычный цвет.
- Статус: ☐ не проверено

### Каналы из кэша появляются вместе с чатами, а не после подключения Matrix
- Коммит: (коммит с `hydrateFromCachedDb` в `src/entities/channel/model/channel-store.ts`
  и `src/app/model/reveal-app.ts`)
- Почему нужен человек: тесты проверяют, что каналы читаются до `initChatDb` и что экран загрузки
  держится 350 мс поверх смонтированного приложения, но не то, что на экране комнаты и каналы появляются
  разом, без сдвига списка.
- На чём: веб (холодная перезагрузка), Android 7–9 (старый WebView, медленный IndexedDB), современный Android.
- Шаги:
  1. Аккаунт с подписками на каналы; открыть приложение, дождаться загрузки каналов, перезагрузить.
     - **Ожидается:** вкладка «Каналы» и строки каналов во «Все» видны сразу вместе с чатами из кэша,
       список не перестраивается, когда заканчивается подключение к Matrix.
  2. Переключить аккаунт на другой и обратно.
     - **Ожидается:** каналы прошлого аккаунта не мелькают.
  3. Новый аккаунт без кэша каналов.
     - **Ожидается:** каналы появляются после ответа `getsubscribeschannels`, как раньше.
- Статус: ☐ не проверено

### Модальные окна: нижний лист со свайпом на телефоне, полоса прокрутки у края экрана на десктопе
- Коммит: (коммит с `src/shared/ui/modal/use-swipe-dismiss.ts`)
- Почему нужен человек: раскладка, анимации и жест видны только на экране; тесты проверяют логику свайпа,
  но не то, как лист ведёт себя с реальным пальцем, клавиатурой и видеоплеером.
- На чём: Android 7–9 (старый WebView), современный Android, iPhone с вырезом, Electron/веб.
- Шаги:
  1. Телефон: открыть пост с видео («Открыть пост»). Окно на всю ширину, прижато к низу, сверху отступ от
     статус-бара; длинный пост не выше ~95% экрана.
  2. Потянуть лист вниз за видео или шапку — едет за пальцем, фон светлеет; отпустить далеко или резко —
     уезжает вниз с анимацией; отпустить чуть-чуть — возвращается.
  3. Прокрутить комментарии вниз и тянуть вниз — прокручивается список, лист не едет. Перемотка видео
     пальцем по горизонтали не закрывает окно.
  4. Крестик в правом верхнем углу листа и «Назад» на Android закрывают окно.
  5. Окна с полями (добавить аккаунт, донат, баг-репорт): при открытой клавиатуре поле видно, лист не
     уезжает за клавиатуру.
  6. Десктоп: пост шире прежнего, полоса прокрутки у правого края экрана (не обрезается скруглением),
     крестик в правом верхнем углу экрана; клик по фону и Esc закрывают.
  7. Корень окна с `contain: strict`: тень карточки, крестик в углу, видео во весь экран из поста и
     выпадающие элементы внутри окон не обрезаются и стоят на своих местах.
- Статус: ☐ не проверено

### matrix-js-sdk-bastyon 44.0.0 (upstream v44) вместо 23.2.5 и откат обратно
- Коммит: (коммит с `sync-store-reset.ts`); форк — ветка `bastyon` в `C:\inetpub2022\matrix-js-sdk`
- Почему нужен человек: SDK обновлён на 10 мажорных версий. Тесты форка и Forta проходят, сборка
  собирается, но звонки (ICE через реальные STUN/TURN), загрузки, старт из кэша, воркер стора на старом
  WebView и откат поверх новой базы видны только на устройстве. План:
  `docs/plans/2026-10-13-sdk-upstream-sliding-sync.md`, этап 2.
- На чём: Android 7–9 (старый WebView), современный Android, iPhone (iOS 15+), Electron, веб.
- Как поставить: `npx -y pnpm@12.3.4 --dir C:/inetpub2022/matrix-js-sdk pack`, затем в Forta
  `npm install --no-save C:/inetpub2022/matrix-js-sdk/matrix-js-sdk-bastyon-44.0.0.tgz`.
  `node_modules/matrix-js-sdk-bastyon/git-revision.txt` = HEAD ветки `bastyon`. Откат: `npm ci`.
  После каждой смены SDK удалить `node_modules/.vite` (или `npx vite --host --force`): Vite пересобирает
  зависимости только при смене lock-файла, а `--no-save` его не меняет — иначе dev-сервер отдаст старый SDK.
- Шаги:
  1. Запуск поверх установки с 23.2.5, затем перезапуск.
     - **Ожидается:** первый запуск — список чатов из кэша, без полного `/sync`; в консоли
       `LocalIndexedDBStoreBackend.connect: upgrading from 4`. Второй запуск — без «upgrading».
  2. Аудио- и видеозвонок в обе стороны (Forta ↔ Forta, Forta ↔ bastyon-chat на 23.x).
     - **Ожидается:** соединение есть. В консоли `createPeerConnection() iceServers` — 5 записей
       (2 `turn`, 2 `stun`, 1 `stunGlobal`), у обеих сторон одинаковые для одного звонка.
       Видео — фронтальная камера.
  3. Отправить картинку, файл, голосовое; сменить аватар.
     - **Ожидается:** загрузки проходят, прогресс есть (в DevTools запросы `/upload` идут через fetch,
       `access_token` в query).
  4. Отредактировать сообщение, ответить, поставить реакцию.
     - **Ожидается:** правка видна у обеих сторон (в том числе в bastyon-chat на 23.x).
  5. Android 7–9: запуск, в консоли нет ошибок воркера стора (`sync-store.worker`).
  6. iPhone на iOS 15–17.3 и Android с WebView < 119 (`chrome://version` / Настройки → WebView).
     - **Ожидается:** вход, список чатов, отправка, звонок работают; в консоли нет
       `Promise.withResolvers is not a function` / `WeakRef is not defined` (полифиллы форка `src/bastyon/runtime-polyfills.ts`).
  7. Перелогин при отозванном токене: войти, на сервере удалить устройство/токен (или подменить
     `accessToken` в кэше сессии), сделать любое действие.
     - **Ожидается:** в консоли `[matrix] access token rejected, logging in again`, действие проходит,
       выхода из аккаунта нет (патч `tokenRefreshFunction` в форке).
  8. Откат: вернуть 23.2.5 (`npm ci`), собрать, запустить поверх базы, созданной 44.
     - **Ожидается:** в консоли `matrix-js-sdk-v7:… was written by a newer SDK, rebuilding it`, затем
       полный `/sync`; чаты и сообщения на месте (Dexie не тронут), приложение работает.
- Статус: ☐ не проверено

### Мини-плеер голосовых: скрыт в своём чате, аватар, волна; волна в пузыре без «точек»
- Коммит: (коммит с `voice-waveform.ts`)
- Почему нужен человек: декодирование волны через `OfflineAudioContext` (webm/opus на iOS WKWebView,
  старый Android WebView) и вид волны в шапке на узком экране тестами не проверяются.
- На чём: Android 7–9, iPhone (iOS 15+), веб / Electron.
- Шаги:
  1. Открыть чат, запустить голосовое.
     - **Ожидается:** сверху мини-плеера нет. Перейти в другой чат / в список / в настройки — плеер
       появляется; вернуться в чат голосового — снова скрыт. Системные медиакнопки работают всё время.
  2. Мини-плеер в другом чате.
     - **Ожидается:** аватар чата (в личке — аватар собеседника), волна голосового, проигранная часть
       подсвечена; тап по волне перематывает. На экране 360 px имя обрезается, кнопки не съезжают.
  3. Голосовое от Bastyon / старое голосовое без волны, записанное другим клиентом; свежая загрузка
     приложения.
     - **Ожидается:** волна появляется сразу после загрузки файла, ещё до первого нажатия ▶, а не ряд
       одинаковых точек.
  4. Записать голосовое ~10 с, в конце 3 с молчать, отправить.
     - **Ожидается:** волна отражает всю запись (громкое начало, тихий конец), у получателя такая же.
- Статус: ☐ не проверено

### Назад из Контактов, Настроек и разделов настроек (роут `/chat?tab=…&section=…`)
- Коммит: (коммит с `use-sidebar-route-sync.ts`)
- Почему нужен человек: тесты гоняют роутер в happy-dom. Как системная кнопка «Назад» Android
  (обработчики меняют состояние, синхронизация делает `router.back()`) и кнопки мыши «Назад/Вперёд»
  в Electron ведут себя вместе, видно только на устройстве.
- На чём: Android (любой), Electron, веб.
- Шаги:
  1. Чаты → «Настройки» → «Мой профиль». Нажать «Назад» (системную / браузерную).
     - **Ожидается:** список настроек; ещё раз «Назад» — список чатов; ещё раз — приложение сворачивается
       (Android) или уходит со страницы (веб), без «пустых» нажатий.
  2. Чаты → «Контакты» → «Назад».
     - **Ожидается:** список чатов.
  3. Открыть раздел и закрыть стрелкой в шапке, затем «Назад».
     - **Ожидается:** стрелка возвращает к списку настроек, «Назад» после неё — к чатам.
  4. «Мой профиль»: внизу «Удалить аккаунт»; на главном экране настроек пункта больше нет.
- Статус: ☐ не проверено

### Видео у получателя: прогресс, ошибка, отмена, Tor
- Коммит: (коммит с `MediaDownloadProgress.vue`)
- Почему нужен человек: тесты проверяют состояния на моках `fetch` и TorFile. Как кольцо выглядит на
  настоящем видео, обрывает ли нативный `readTimeout` мёртвую Tor-цепочку и успевает ли слабый телефон
  расшифровать большое видео за новый, зависящий от размера лимит, видно только на аппарате.
- На чём: Android 7–9 (слабый, например Xiaomi), Tor включён; веб для сравнения.
- Шаги:
  1. Прислать себе видео 30–80 МБ, открыть чат на получателе.
     - **Ожидается:** до загрузки в углу размер («45.2 MB»). После нажатия кольцо заполняется, под ним
       «12.0 MB / 45.2 MB», затем «Расшифровка…», затем кадр и кнопка ▶.
  2. Во время загрузки нажать крестик в кольце.
     - **Ожидается:** снова кнопка ▶ с размером, без ошибки и тоста.
  3. Включить режим полёта посреди загрузки.
     - **Ожидается:** примерно через 30 с (Tor: до 60 с) после остановки байтов и повторов — «Не удалось
       скачать видео» и «Повторить», а не вечный спиннер и не кнопка ▶.
  4. Вернуть сеть, нажать «Повторить».
     - **Ожидается:** загрузка начинается заново и доходит до конца.
  5. Tor: два видео в чате, запустить оба.
     - **Ожидается:** у каждого своё кольцо, проценты не перескакивают между пузырями.
  6. Файл-документ 20+ МБ.
     - **Ожидается:** вместо размера во время загрузки «x MB / y MB», затем «Расшифровка…».
- Статус: ☐ не проверено

### iOS: нет кошелька PKOIN (правила App Store)
- Коммит: (коммит с `isPkoinWalletEnabled`)
- Почему нужен человек: флаг берётся из `Capacitor.getPlatform()` при загрузке; что на настоящем
  iPhone он выключает всё, видно только на сборке под iOS.
- На чём: iPhone (сборка из Xcode); для сравнения Android.
- Шаги:
  1. Шапка списка чатов и «Настройки».
     - **Ожидается:** нет баланса PKOIN и пункта «Кошелёк».
  2. Личный чат: скрепка и панель ввода.
     - **Ожидается:** нет пункта и кнопки «PKOIN».
  3. Пост в чате (карточка и полноэкранный просмотр).
     - **Ожидается:** нет кнопки буста (молния) и кнопки «PKOIN».
  4. Сообщение со ссылкой на транзакцию.
     - **Ожидается:** карточка транзакции с суммой показывается, как раньше.
  5. Android: всё из пунктов 1–3 на месте.
  6. iPhone: в консоли Safari Web Inspector есть запросы баланса (`txunspent`) — кошелёк работает
     в фоне, скрыт только показ.
- Статус: ☐ не проверено

### Удаление аккаунта (как в Pocketnet)
- Коммит: (коммит с `DeleteAccountButton.vue`)
- Почему нужен человек: удаление необратимо и идёт в живые сервисы — блокчейн (`accDel`), сервер
  Matrix (`/account/deactivate`), PeerTube-серверы. Тесты проверяют только запросы к мокам; принимает
  ли их реальный сервер, видно лишь на тестовом аккаунте.
- На чём: любой клиент (веб или Android), **только тестовый аккаунт** с небольшим балансом PKOIN.
- Шаги:
  1. Настройки → «Удалить аккаунт» → «Отмена».
     - **Ожидается:** ничего не происходит.
  2. Аккаунт без PKOIN: «Удалить аккаунт» → «Да».
     - **Ожидается:** текст про минимальный баланс PKOIN, аккаунт и чат работают.
  3. Аккаунт с PKOIN: «Удалить аккаунт» → «Да». Записать, сколько длится шаг «Удаление данных с
     видеосерверов» и что в консоли по `[peertube]` и `[deleteAccount]`.
     - **Ожидается:** шаги по очереди, затем тост об успехе и экран приветствия.
  4. Через 10 минут: `getuserprofile` для адреса возвращает `deleted: true`.
  5. Войти тем же ключом.
     - **Записать результат:** пускает ли Matrix (если пускает — сервер не принял `auth` из Pocketnet,
       деактивация не прошла) и что показывает приложение.
- Статус: ☐ не проверено

### Видео PeerTube: HLS-плеер Video.js в модалке поста, PiP
- Коммит: (коммит с `PeerTubePlayer.vue`); план `docs/plans/2026-10-13-peertube-hls-player.md`
- Почему нужен человек: HLS, автокачество, PiP и запасной плеер проверены только в headless Chrome
  (эмуляция Pixel/iPhone, сборка с `chrome60`). Настоящие WebView (старый Android, WKWebView), звук,
  системное окно PiP Android и iOS тестами не видны.
- На чём: Chrome desktop, Electron, Android 12+ (Pixel), Android 7 со старым WebView, iPhone с последней
  iOS, iPhone/симулятор iOS 15–16.3, iPhone Safari (мобильный веб).
- Шаги:
  1. Канал с видео (например OTYKEN): тап по видео в ленте.
     - **Ожидается:** открывается модалка поста, видео стартует само, со звуком. В ленте ничего не играет,
       на всех платформах. Нет надписи «Watching this video may reveal your IP address» (это был iframe).
  2. В модалке: панель управления на русском (при русском языке приложения), перемотка, настройки →
     качество: «Авто» и список качеств; на медленной сети (DevTools throttling, Tor) качество снижается.
  3. Закрыть модалку на середине, открыть снова.
     - **Ожидается:** продолжает с места остановки.
  4. Запустить голосовое, затем видео в модалке.
     - **Ожидается:** голосовое встаёт на паузу.
  5. Fullscreen из панели, затем «Назад» на Android.
     - **Ожидается:** выход из fullscreen, модалка остаётся.
  6. PiP:
     - Chrome/Electron: кнопка PiP → системное окно, видео играет.
     - Android 8+: кнопка PiP → приложение уходит в окно PiP, в окне только видео, без интерфейса чата;
       развернуть окно → плеер на своём месте в модалке, видео играет; закрыть окно (крестик / смахнуть) →
       приложение в фоне, **звук видео остановился**, без падений.
       Повторить на вертикальном видео (720×960).
     - Android 7: кнопки PiP нет.
     - iPhone: кнопка PiP → системное окно; свернуть приложение — видео продолжает в окне (записать
       результат: если нет — нужен audio session, этап 7 плана background-voice-playback).
  7. Android 7 со старым WebView и iOS < 16.4: видео играет в простом плеере (mp4), без панели Video.js.
  8. Без сети открыть пост с видео → «Видео не воспроизводится здесь» и «Повторить»; включить сеть,
     нажать «Повторить» → видео играет.
  9. Вертикальное видео (OTYKEN, 720×960): в модалке плеер на всю ширину, по высоте не больше ~70% экрана,
     по бокам чёрные полосы; горизонтальное — на всю ширину без полос. Кнопки Cast/PiP/fullscreen
     слева сверху, не под крестиком модалки.
  10. Видео-вложение в чате (переслать видео): после загрузки играет в том же плеере (панель Video.js,
     русские подписи), постер и длительность как раньше; Android 7 / iOS < 16.4 — нативные контролы.
  11. Одно звучание: играет видео в модалке → запустить голосовое → видео на паузе; играет видео в чате →
     запустить другое видео → первое на паузе; во время звонка запуск видео не глушит звонок.
  12. Телефон: тап по центру видео — пауза/продолжение; тап по краю — панель показывается/прячется.
     Кнопки трансляции нет. В DevTools → Network при открытии канала один запрос `rpc-ex/getprofilefeed`
     и ни одного `api/v1/videos/…` для видео этой страницы.
  13. Видео в чате: на телефоне пузырь видео почти во всю ширину чата (~97%), вертикальное видео не выше
     ~60% экрана; своё видео прижато вправо, чужое влево. На десктопе видео крупнее прежнего (до 640px).
     Картинки — прежнего размера.
- Статус: ☐ не проверено

### Голосовое в системных медиа-контролах (Media Session)
- Коммит: (коммит с `use-voice-media-session.ts`)
- Почему нужен человек: системный оверлей, медиаклавиши и экран блокировки тестами не видны;
  заодно это вход в этап 7 плана — показывает ли WKWebView «Сейчас играет» сам.
- На чём: Electron (Windows/macOS), Chrome, iPhone с iOS 15 и последней, Android (ожидается: ничего).
- Шаги:
  1. Electron/Chrome: запустить голосовое, нажать медиаклавиши пауза/плей и «следующий».
     - **Ожидается:** пауза и продолжение; «следующий» переходит к следующему непрослушанному.
       В системном оверлее (Windows: громкость; Chrome: кнопка медиа) — имя автора, чат, аватар.
  2. iPhone: запустить голосовое, заблокировать экран сразу (приложение на экране до блокировки).
     - **Записать результат:** есть ли на экране блокировки «Сейчас играет» с автором, работают ли
       пауза и перемотка. Если нет — этап 7 делает `MPNowPlayingInfoCenter` нативно.
  3. Старый Android WebView (7.x): запустить голосовое.
     - **Ожидается:** играет как раньше, без ошибок в консоли.
- Статус: ☐ не проверено

### Голосовое встаёт на паузу при звонке, записи и видео
- Коммит: (коммит с `interruptVoicePlayback`)
- Почему нужен человек: тесты шлют события `play`/`volumechange` руками; что реальные
  плееры (кружок, MediaViewer, лента, звонок) их шлют и что звуки не накладываются, слышно
  только на устройстве.
- На чём: веб (Chrome), реальный Android, iPhone.
- Шаги: во время голосового по очереди:
  1. Принять входящий звонок (и отдельно: только звонок звенит).
     - **Ожидается:** голосовое на паузе, после звонка само не продолжается.
  2. Начать запись голосового, затем кружка.
     - **Ожидается:** голосовое на паузе до открытия микрофона, в записи его не слышно.
  3. Прослушать превью записанного голосового.
  4. Тапнуть по кружку в ленте (он играл без звука), открыть видео в MediaViewer, запустить
     видео поста.
     - **Ожидается:** на шагах 3–4 голосовое встаёт на паузу. Кружки, играющие без звука при
       прокрутке, голосовое не трогают.
- Статус: ☐ не проверено

### VoIP-pusher iOS регистрируется под app_id своей среды APNs
- Коммит: (коммит с `ApsEnvironment` в `VoIPPushCoordinator.swift`)
- Почему нужен человек: Swift-часть не собирается и не тестируется на Windows; среда
  читается из `embedded.mobileprovision`, который есть только в подписанной сборке на
  устройстве. Нужен Sygnal с блоками `fortaios.voip` и `fortaios.voip.sandbox` (план 2).
- На чём: реальный iPhone; сборка из Xcode и сборка из TestFlight.
- Шаги:
  1. Сборка из Xcode (Debug или Release), войти, в Safari Web Inspector `getPushers()`.
     - **Ожидается:** VoIP-pusher с `app_id: fortaios.voip.sandbox`.
  2. Закрыть приложение свайпом, позвонить с другого устройства.
     - **Ожидается:** экран CallKit; в логах Sygnal запрос в `fortaios.voip.sandbox`
       без ошибки APNs.
  3. Сборка из TestFlight поверх, повторить шаги 1–2.
     - **Ожидается:** `app_id: fortaios.voip`, звонок приходит.
  4. Выйти из аккаунта.
     - **Ожидается:** VoIP-pusher своей среды удалён из `getPushers()`.
- Статус: ☐ не проверено

### Голосовое играет вне чата: мини-плеер, цепочка, переход к сообщению
- Коммит: (коммит с `voice-queue.ts` и `VoicePlayerBar.vue`)
- Почему нужен человек: тесты проверяют модель плеера на подставном `Audio`; что `<audio>`
  реально звучит после ухода из чата, что blob-URL не отзывается на настоящем WebView и что
  прокрутка к сообщению попадает в нужный пузырь, видно только на экране.
- На чём: веб (Chrome), Electron, реальный Android, iPhone. Приложение на экране (фон —
  этапы 6–7 плана, ещё не сделаны).
- Шаги:
  1. В чате с тремя непрослушанными чужими голосовыми запустить первое, перейти в другой чат.
     - **Ожидается:** звук не прерывается; сверху полоса мини-плеера с автором и чатом.
  2. Не возвращаясь, дождаться конца первого.
     - **Ожидается:** сами играют второе и третье; свои голосовые и прослушанные пропускаются;
       после последнего полоса исчезает.
  3. Во время воспроизведения открыть настройки, профиль, AI-чат.
     - **Ожидается:** звук идёт, полоса видна на каждом экране и не закрывает шапки.
  4. Тап по полосе с экрана настроек (десктоп и мобильный).
     - **Ожидается:** открывается чат голосового, лента прокручена к нему, пузырь подсвечен.
  5. Пауза, скорость 1.5x, закрыть — с полосы. Перезапустить приложение, запустить голосовое.
     - **Ожидается:** кнопки работают; скорость осталась 1.5x.
  6. Вернуться в чат из шага 1.
     - **Ожидается:** у проигранных голосовых нет синей точки «не прослушано».
  7. Во время воспроизведения выйти из аккаунта.
     - **Ожидается:** звук останавливается, полоса пропадает.
- Статус: ☐ не проверено

### Переход на Firebase `fortachat`: пуши без дублей после обновления
- Коммит: (коммит с `PushSender.kt` и app_id `fortaandroid2`/`fortaios2`)
- **Отложено (2026-10-14):** промежуточный релиз остался на старом проекте, app_id откатены на
  `fortaandroid`/`fortaios`. Проверять после включения по
  `docs/plans/2026-10-14-firebase-fortachat-migration.md`.
- Почему нужен человек: проверяется обновление поверх установленной релизной версии, которая
  зарегистрировала pusher `fortaandroid` через старый Firebase-проект; то, что
  `RemoteMessage.from` у реального FCM-пуша — номер отправителя проекта, тестами не проверить.
- На чём: реальный Android с установленной релизной версией (старый `google-services.json`).
- Шаги:
  1. На релизной версии войти, убедиться, что пуши приходят. В `getPushers()` есть
     `fortaandroid`.
  2. Поставить новую сборку поверх, **не открывая** её, прислать сообщение.
     - **Ожидается:** пуш приходит (через старый pusher, свой ещё не зарегистрирован).
  3. Открыть приложение, дождаться регистрации, прислать сообщение с другого устройства.
     - **Ожидается:** один звук и одна вибрация на сообщение; в `adb logcat -s FortaPush`
       нет `Push dropped: foreign sender` для пушей нового проекта.
  4. `getPushers()` в chrome://inspect.
     - **Ожидается:** есть `fortaandroid2`, `fortaandroid` с токеном этого устройства удалён;
       `fortaandroid` других устройств аккаунта на месте.
  5. Если на шаге 4 старый pusher ещё виден (удаление не успело): прислать сообщение.
     - **Ожидается:** в logcat `Push dropped: foreign sender <номер старого проекта>`, звук один.
- Статус: ☐ не проверено

### Перезагрузка доходит до `/sync` без лишних запросов (токен, хост, фильтр на 3 дня)
- Коммит: (коммит с `matrix-session-cache.ts`)
- Почему нужен человек: тесты проверяют порядок вызовов на подставном SDK; реальный набор
  запросов к matrix.pocketnet.app и Bastyon-прокси и поведение при отозванном токене видны
  только в DevTools Network против живого сервера.
- На чём: веб (DevTools → Network, Fetch/XHR) + реальный Android (chrome://inspect).
- Шаги:
  1. Залогиниться, перезагрузить страницу.
     - **Ожидается:** до `sync?filter=…` нет `login`, `versions` без токена (ping), `POST filter`;
       есть `versions?access_token`, `pushrules` (один раз за старт), `sync`. `turnServer`,
       `capabilities` — параллельно.
  2. В той же перезагрузке посмотреть Bastyon-запросы.
     - **Ожидается:** `ping` прокси первым; после него вместе `getnodeinfo` (один),
       профиль, `getsubscribeschannels`, `peertubeserversList`; `sync` Matrix не ждёт их.
       Картинки старых peertube-видео в ленте с исправленными адресами.
  3. Отозвать токен: в localStorage испортить `accessToken` внутри `matrix_session:<адрес>`,
     перезагрузить.
     - **Ожидается:** первый authed-запрос 401, затем один `login`, запрос повторён, чат
       синкается без выхода из аккаунта; в localStorage новый токен.
  4. Удалить из localStorage `forta-chat-self-profile:<адрес>` и `matrix_session:<адрес>`, перезагрузить.
     - **Ожидается:** как раньше: профиль грузится до Matrix, `login` и `POST filter` есть.
  5. Выйти из аккаунта.
     - **Ожидается:** ключ `matrix_session:<адрес>` удалён; повторный вход делает `login`.
  6. Медленная нода на `getsubscribeschannels` (видно, если ответ > 10 с).
     - **Ожидается:** запрос не `(canceled)` на 10 с; рядом уходит запрос ко второй ноде,
       берётся первый ответ, второй отменяется.
  7. `getmissedinfo`: перезагрузка через < 2 мин после последнего `new block` в сокете —
     вызова нет; закрыть вкладку на 10+ мин и открыть — один вызов с блоком из
     `blockchain_ws_block:<адрес>` (не `1`); удалить этот ключ — вызова нет вовсе.
  8. Перезагрузка с непрочитанными в группах.
     - **Ожидается:** у «Чаты» крутится спиннер с ~1,5 с старта до первого живого `/sync`
       (кэш SDK его не гасит); у вкладки «Группы» число групп с непрочитанными (без заглушённых).
- Статус: ☐ не проверено

### Спиннер у «Чаты» при догоняющем синке после паузы > 2 мин
- Коммит: (коммит с `checkSyncFreshness` в `use-sync-status.ts`)
- Почему нужен человек: тесты проверяют логику порога; реальный холодный старт из кэша SDK
  и возврат приложения из фона (Android/iOS, сон ноутбука) видны только вживую.
- На чём: веб + реальный Android.
- Шаги:
  1. Закрыть Forta, подождать > 2 мин (лучше — получить за это время сообщения), открыть.
     - **Ожидается:** рядом с «Чаты» крутится спиннер, пока список догоняет; гаснет после синка.
  2. Свернуть приложение на Android на > 2 мин, вернуться.
     - **Ожидается:** то же; при возврате через < 2 мин спиннера нет.
  3. Обычная работа в открытом приложении несколько минут.
     - **Ожидается:** спиннер не появляется сам по себе.
- Статус: ☐ не проверено

### Публикации и транзакции грузятся через psdk (кэш IndexedDB)
- Коммит: (коммит с `shareToPostData` в `app-initializer.ts`)
- Почему нужен человек: тесты проверяют маппинг на подставных объектах; реальные pShare из
  sdk.js (статьи v2, репосты, картинки) и кэш IndexedDB видны только вживую.
- На чём: веб.
- Шаги:
  1. Открыть чат со ссылками на обычный пост, статью (article) и репост.
     - **Ожидается:** карточки такие же, как раньше: заголовок, текст/превью статьи, картинки,
       вложенный оригинал у репоста; «Открыть» показывает полный пост/статью.
  2. Перезагрузить страницу и снова открыть этот чат.
     - **Ожидается:** карточки постов появляются сразу (из IndexedDB `share`), без долгого скелетона.
  3. Ссылка на транзакцию в мемпуле (только что отправленную).
     - **Ожидается:** «Ожидает подтверждения», а не «Подтверждений: 1», пока нет блока.
- Статус: ☐ не проверено

### Перевод PKOIN уходит ссылкой `bastyon://i?stx=`, а не JSON
- Коммит: (коммит с `buildTransferMessageBody`)
- Почему нужен человек: тесты проверяют тело сообщения; как его покажут другие клиенты
  (Bastyon, старые сборки Forta) и как выглядят старые JSON-переводы в ленте, видно только вживую.
- На чём: веб Forta + Bastyon (веб или Android) у собеседника.
- Шаги:
  1. В Forta отправить PKOIN через «Поддержать» с комментарием и без.
     - **Ожидается:** в Forta у обеих сторон карточка транзакции (сумма/отправитель/получатель из
       блокчейна), комментарий — текстом над ней; в Bastyon — его обычное превью ссылки на транзакцию.
  2. Открыть чат со старыми переводами, отправленными прежней Forta (JSON).
     - **Ожидается:** вместо старой карточки — карточка транзакции по txid; в списке чатов
       «💸 Перевод PKOIN» без суммы.
- Статус: ☐ не проверено

### Превью транзакции по ссылке: опрос ноды и подтверждения; реальная высота блока
- Коммит: (коммит с `use-transaction-loader.ts` и `nodeInfoHeight` в `app-initializer.ts`)
- Почему нужен человек: тесты проверяют разбор ответа ноды и расписание опроса; задержка
  распространения транзакции между нодами и шифрование с реальной высотой блока видны только вживую.
- На чём: веб + второй клиент (другой аккаунт, желательно подключённый к другой ноде).
- Шаги:
  1. Отправить PKOIN и сразу прислать ссылку на транзакцию (`…?stx=<txid>`) в чат.
     - **Ожидается:** у получателя карточка сначала в скелетоне, затем (до 5 минут) появляются
       сумма, отправитель и получатель; сдача отправителю не показывается.
  2. Открыть старую транзакцию, например `e73b6de43150c6e958b4354db7213237ab64ac6968007b9a67c921bf07a2edd1`.
     - **Ожидается:** «Подтверждений: N», где N совпадает с обозревателем bastyon.com (±1), и дата.
  3. В консоли после входа: нет `getBlockHeight via SDK returned 0`, есть
     `[auth] Pcrypto block height set to <~4 млн>`.
  4. Переписка 1:1 и в группе в обе стороны после этого изменения.
     - **Ожидается:** новые сообщения расшифровываются у обеих сторон (в т.ч. в старом клиенте Bastyon).
- Статус: ☐ не проверено

### Галерея картинок публикации в чате
- Коммит: (коммит с `PostImageGallery.vue`)
- Почему нужен человек: тесты проверяют логику листания и закрытия; реальные
  жесты (свайп, pinch, свайп вниз) и системная кнопка «Назад» видны только на аппарате.
- На чём: реальный Android-аппарат + веб/Electron.
- Шаги:
  1. В чате открыть сообщение с публикацией Bastyon, у которой несколько картинок.
     - **Ожидается:** на картинке значок с числом фото; тап открывает полноэкранную
       галерею со счётчиком «1 / N».
  2. Свайпнуть влево/вправо; на десктопе — стрелки на экране и на клавиатуре.
     - **Ожидается:** листаются картинки этой публикации, на краях листание останавливается.
  3. Увеличить фото pinch'ем и повести пальцем.
     - **Ожидается:** фото двигается, а не перелистывается.
  4. Закрыть свайпом вниз, крестиком, Esc и системной кнопкой «Назад» (Android).
     - **Ожидается:** закрывается только галерея, чат остаётся открыт.
  5. Нажать «Открыть» у публикации, в модалке тапнуть по картинке, затем Esc / «Назад».
     - **Ожидается:** галерея открывается поверх модалки; закрывается только галерея.
- Статус: ☐ не проверено

### Повтор неотправленного сообщения не оставляет дубль у отправителя
- Коммит: (коммит с `removeEchoDuplicates` в `message-repository.ts`)
- Почему нужен человек: тест проверяет склейку строк в Dexie; сам сценарий
  (сервер принял событие, а SDK получил таймаут) воспроизводится только на
  нестабильной сети.
- На чём: реальный Android-аппарат на слабой сети (или DevTools throttling «Slow 3G» в вебе).
- Шаги:
  1. На плохой сети отправить сообщение так, чтобы оно стало «не доставлено»,
     дождаться, пока сеть вернётся и придёт sync.
  2. Нажать повтор (или дождаться автоповтора после восстановления сети).
     - **Ожидается:** в чате у отправителя одно сообщение с галочкой, без копии
       рядом; у получателя тоже одно.
- Статус: ☐ не проверено

### Заглушённая на другом устройстве группа не пищит в вебе
- Коммит: (коммит с `mutedRoomIdsFromPushRules`)
- Почему нужен человек: тесты проверяют разбор push rules и обработку
  `m.push_rules`; звук в фоновой вкладке и синхронизация между двумя
  устройствами одного аккаунта видны только вживую.
- На чём: веб (Chrome) + второе устройство (Android или другой браузер) с тем же аккаунтом.
- Шаги:
  1. Открыть веб, уйти на другую вкладку. На телефоне заглушить группу.
     - **Ожидается:** через несколько секунд новое сообщение в этой группе не даёт
       писка и баннера в вебе, без перезагрузки страницы; в списке чатов у группы
       иконка «без звука».
  2. Перезагрузить веб (или открыть в новом браузере, где группа не глушилась).
     - **Ожидается:** группа сразу отмечена заглушённой, писка нет.
  3. На телефоне снять заглушение с группы.
     - **Ожидается:** в вебе иконка «без звука» пропадает без перезагрузки, новое
       сообщение в группе при фоновой вкладке снова пищит.
  4. В вебе быстро заглушить и сразу разглушить группу.
     - **Ожидается:** через несколько секунд группа остаётся разглушённой (не
       «перескакивает» обратно), после перезагрузки — тоже.
- Статус: ☐ не проверено

### Фото в чат уменьшаются до 2048 px (JPEG q=0.85)
- Коммит: (коммит с `optimizeChatImage`)
- Почему нужен человек: тесты подменяют canvas и `Image`; реальное качество картинки,
  поворот по EXIF (фото с телефона, снятое вертикально) и вес файла видны только на
  настоящем браузере и WebView.
- На чём: Android (реальный аппарат, фото с камеры), iOS, веб (Chrome).
- Шаги:
  1. Отправить в чат вертикальное фото с камеры телефона (4000+ px, несколько МБ).
     - **Ожидается:** у получателя фото не повёрнуто набок, без заметных артефактов;
       в «Сохранить»/скачать файл — длинная сторона 2048 px, вес обычно 0.3–1 МБ.
  2. Отправить PNG-скриншот с прозрачностью, GIF и анимированный WebP (стикер) больше 500 КБ.
     - **Ожидается:** прозрачность сохранена (нет чёрного фона), GIF и WebP анимированы.
  3. Переслать уже отправленное фото в другой чат.
     - **Ожидается:** вес и качество те же, что у оригинального сообщения.
  4. Отправить то же фото «как файл».
     - **Ожидается:** уходит оригинал без уменьшения.
- Статус: ☐ не проверено

### «Отменить» у неотправленного текстового сообщения
- Коммит: 356f33a4
- Почему нужен человек: тесты проверяют удаление из Dexie, очереди и откат превью;
  вид кнопок в красной полосе и нажатие пальцем на телефоне видно только глазами.
- На чём: веб (Chrome) и Android.
- Шаги:
  1. Отправить текст так, чтобы он упал (например, отключить сеть до исчерпания
     попыток), дождаться «Нажмите для повтора».
     - **Ожидается:** рядом кнопка «Отменить»; обе кнопки помещаются в пузырь, не
       переносятся криво, тап по каждой срабатывает отдельно.
  2. Нажать «Отменить».
     - **Ожидается:** сообщение исчезает без плашки «Сообщение удалено»; в списке
       чатов превью вернулось к предыдущему сообщению (или пусто, если других нет).
  3. Перезапустить приложение, включить сеть.
     - **Ожидается:** отменённое сообщение не появилось и не ушло собеседнику.
- Статус: ☐ не проверено

### Фоновый добор истории только для «тёплых» комнат
- Коммит: eccf0a52
- Почему нужен человек: тесты проверяют выбор комнат и одну пачку ключей; число
  запросов `getuserprofile` на старте видно только на большом аккаунте в Network.
- На чём: веб (Chrome), аккаунт с тысячами чатов.
- Шаги:
  1. Перезапустить приложение, в DevTools → Network отфильтровать `getuserprofile`.
     - **Ожидается:** после первого sync — несколько запросов (одна пачка ключей до 70
       адресов), а не непрерывный поток запросов с одним адресом минутами.
  2. Открыть давно не открывавшийся чат, где после офлайна были новые сообщения.
     - **Ожидается:** пропущенные сообщения догружаются при открытии, дыры в ленте нет.
  3. Уйти в офлайн на время, вернуться: в открытом чате и верхних строках списка
     пропущенные сообщения появляются без открытия других чатов.
- Статус: ☐ не проверено

### Хранилище Matrix SDK в Web Worker (с откатом на основной поток)
- Коммит: 1d6188d7
- Почему нужен человек: тесты проверяют пробу воркера и откат на моках; загрузится ли
  воркер по `capacitor://` / `file://` и есть ли `indexedDB` внутри воркера на старом
  WebView и в WKWebView, видно только на устройстве. Выигрыш на старте — только в профиле.
- На чём: Android 7 со старым WebView (Chrome 60–79) и с обновлённым, iOS 15+, Electron, веб (Chrome).
- Шаги:
  1. Запустить приложение, в консоли найти `IndexedDB worker is ready` (воркер включился)
     или `[matrix] sync store worker unavailable, using the main-thread store` (откат).
     - **Ожидается:** на современном WebView, iOS и в вебе — воркер; где воркер не грузится —
       откат, и приложение работает как раньше. После отката следующий запуск на том же
       WebView пробу не повторяет (ключ `matrix-sync-store-worker-unsupported-ua` в localStorage).
  2. На любом из вариантов: список чатов и сообщения появляются, новые сообщения приходят,
     после перезапуска приложение стартует из кэша (без полной синхронизации с нуля).
  3. Electron: то же, что в п. 1–2 (воркер из `file://` может не грузиться — тогда должен быть откат).
  4. Профиль старта (Performance) на большом аккаунте с воркером.
     - **Ожидается:** нет отдельного Task `loadSyncData` (~240 ms) и `getSavedSync` → `deepCopy`
       (~300 ms) в основном потоке; длинный Task `syncFromCache` короче примерно на эти 0.3 s.
  5. Смена Matrix-сервера (failover) или повторный вход.
     - **Ожидается:** в DevTools → Sources → Threads не копятся воркеры `sync-store.worker`.
- Статус: ☐ не проверено

### Ссылки на комментарий Bastyon, рамка репоста, цвет ссылок в своих сообщениях
- Коммит: f49f1103
- Почему нужен человек: тесты проверяют разбор ссылки и разбор ответа `getcomments`
  на моках; что нода отдаёт комментарий по id в формате `['', '', address, [id]]`
  и как выглядит блок комментария в карточке, видно только вживую.
- На чём: веб (Chrome), Android (реальный аппарат).
- Шаги:
  1. Открыть чат со старыми сообщениями-ссылками вида
     `https://bastyon.com/daniel_satchkov?s=<post>&address=…&commentid=<comment>`.
     - **Ожидается:** вместо голой ссылки карточка поста, под текстом поста — блок
       комментария: аватар и имя автора, дата, текст, картинка (если есть).
     - **Раньше:** синяя ссылка без превью.
  2. Ссылка на ответ (в Бастионе «Поделиться» у комментария-ответа, в ссылке есть `parentid`).
     - **Ожидается:** над комментарием строка «Ответ на комментарий <имя>» и начало
       родительского комментария.
  3. Кнопка под карточкой («Перейти к комментарию» вместо «Открыть») и тап по блоку комментария.
     - **Ожидается:** открывается пост, список прокручивается к комментарию и подсвечивает его;
       ответ (его нет в списке верхнего уровня) вставлен сразу после родителя.
  4. Превью чата в списке и цитата ответа на такое сообщение.
     - **Ожидается:** «💬 Bastyon comment» вместо длинной ссылки.
  5. Репост (как у Daniel_Satchkov → _Konspirolog_).
     - **Ожидается:** карточка репоста и внутри неё карточка оригинала на всю ширину,
       без третьей рамки-подложки между ними.
  6. Ссылки и упоминания в своих (синих) сообщениях: светлая и тёмная тема, другой акцентный цвет.
     - **Ожидается:** почти белый светло-голубой, читается на пузыре; в чужих — прежний акцентный.
- Статус: ☐ не проверено

### Ссылки bastyon:// — карточка профиля и копирование с реальным доменом
- Коммит: a8d3bd82
- Почему нужен человек: тесты проверяют разбор ссылок и текст для буфера; вид карточки,
  резолв имени через `getuseraddress` и реальный буфер обмена видны только вживую.
- На чём: веб (Chrome), Android (реальный аппарат).
- Шаги:
  1. Отправить в чат `bastyon://kleine_viogelein?ref=pagmrr7irwgghwe3xusfvumdaedwtwrdn2`.
     - **Ожидается:** скелетон, затем карточка «Канал Bastyon» с аватаром, именем, описанием;
       тап по ней открывает профиль внутри Forta.
  2. Отправить `bastyon://nosuchuser_12345` и `bastyon://faq`.
     - **Ожидается:** обычные ссылки `https://bastyon.com/…`, открываются в браузере.
  3. Отправить `https://bastyon.com/kleine_viogelein`.
     - **Ожидается:** та же карточка профиля, без дублирующего OG-превью.
  4. Скопировать сообщение из шага 1 (меню → Копировать) и через выделение нескольких сообщений.
     - **Ожидается:** в буфере `https://bastyon.com/kleine_viogelein?ref=…`, не `bastyon://`.
  5. Регресс: ссылки `bastyon://post?s=…` и `bastyon://collection?c=…` по-прежнему дают карточки
     поста и коллекции.
  6. Отправить `https://bastyon.com/welcome?publicroom=<id публичной комнаты>` (ссылка «поделиться»
     из старого чата Bastyon).
     - **Ожидается:** карточка «Приглашение в групповой чат»; «Присоединиться» открывает окно входа
       с превью комнаты. Если вы уже участник — название, число участников и кнопка «Открыть чат».
     - Две такие ссылки в одном чате не мешают друг другу (карточки сами комнату не запрашивают).
  7. Отправить `bastyon://welcome?connect=<адрес>` и `bastyon://i?stx=<txid перевода>`.
     - **Ожидается:** карточка профиля этого адреса; карточка «Транзакция PKOIN», которая открывает
       explorer.pocketnet.app.
  8. У поста в канале: меню → «Копировать ссылку»; у карточки поста и в плеере — «Поделиться».
     - **Ожидается:** в буфере и в пересланном сообщении `https://bastyon.com/post?s=…`, а пересланное
       сообщение рисуется карточкой поста.
- Статус: ☐ не проверено

### Шифрование не ждёт загрузки своего профиля (свои ключи из локального кэша)
- Коммит: 867cc0f4
- Почему нужен человек: тесты проверяют выбор источника ключей на заглушках; что при зависшем
  прокси сообщения уходят сразу после старта, видно только вживую.
- На чём: Android (реальный аппарат), веб (Chrome).
- Шаги:
  1. Запустить приложение один раз с рабочей сетью, открыть любой личный чат.
     - **Ожидается:** в localStorage `forta-chat-self-profile:<адрес>` появились `keys` (12) и `id`.
  2. DevTools → Network → **Block request URL** для `1.pocketnet.app` и `2.pocketnet.app` (или
     отключить узлы иначе). Перезапустить приложение, открыть личный чат, отправить сообщение.
     - **Ожидается:** сообщение уходит без «peer keys unavailable»; в логе нет
       `[pcrypto] getusersinfo timed out` для этого чата (если ключи собеседника есть в кэше SDK).
  3. Снять блокировку, нажать «Повторить» в баннере ключей собеседника (если он появлялся).
     - **Ожидается:** ключи загружаются из сети, сообщения отправляются.
- Статус: ☐ не проверено

### Свой профиль грузится короткой формой getuserprofile
- Коммит: 7f16d3af
- Почему нужен человек: тест проверяет параметры RPC и кэш в песочнице; что правка профиля на
  реальной цепочке не теряет поля, видно только вживую.
- На чём: веб (Chrome), Android.
- Шаги:
  1. DevTools → Network, перезагрузить страницу, найти `getuserprofile` со своим адресом.
     - **Ожидается:** параметры `[[адрес], "1"]`, в ответе нет `subscribers` / `subscribes` / `blocking`.
  2. Заполнить в профиле «О себе», сайт и язык, сохранить. Потом поменять только имя, снова сохранить
     и подождать подтверждения.
     - **Ожидается:** «О себе», сайт, язык и адреса для доната остались (проверить в Bastyon).
  3. Включить офлайн, перезагрузить приложение.
     - **Ожидается:** своё имя и аватар на месте, сессия работает.
- Статус: ☐ не проверено

### Список чатов не пересчитывает имена всех комнат на каждое событие; Room.myMembership не дёргается на старте
- Коммит: 7f16d3af
- Почему нужен человек: тесты проверяют мемо имён и гейт `chatsReady` на заглушках; выигрыш по
  времени и отсутствие регрессий (имена, заявки, кик) на большом аккаунте видны только вживую.
- На чём: веб (Chrome) на большом аккаунте (тысячи заявок), Android.
- Шаги:
  1. Performance → запись со старта (перезагрузка страницы), дождаться загрузки списка.
     - **Ожидается:** нет повторяющихся ~35–40 мс задач из `ContactList.vue` (computed имён) на
       каждый receipt/патч; нет тысяч вызовов `onMyMembership` до первого `PREPARED`.
  2. Проверить имена в «Личные», «Группы», «Заявки».
     - **Ожидается:** имена те же, что до фикса; скелетоны имён не висят дольше ~20 с.
  3. Переименовать контакт (локальный алиас).
     - **Ожидается:** имя в списке меняется сразу.
  4. Пока приложение закрыто, кикнуть себя из группы с другого аккаунта; открыть приложение.
     - **Ожидается:** группа помечается как «вас исключили», как и раньше.
- Статус: ☐ не проверено

### Превью видимых чатов расшифровываются первыми
- Коммит: 2d5319a8
- Почему нужен человек: тесты проверяют порядок и фильтр на заглушках; эффект на большом аккаунте
  (сотни комнат, тысячи заявок, медленная нода) виден только вживую.
- На чём: веб (Chrome) на большом аккаунте, Android.
- Шаги:
  1. Полностью перезапустить приложение, открыть вкладку «Личные».
     - **Ожидается:** превью видимых строк расшифровываются за несколько секунд, не дожидаясь
       `[PERF] fullRoomRefresh` в консоли; «Зашифрованное сообщение» в видимых строках не висит.
  2. Прокрутить список вниз.
     - **Ожидается:** превью новых строк расшифровываются по мере появления.
  3. Открыть чат, вернуться к списку.
     - **Ожидается:** превью этого чата расшифровано.
- Статус: ☐ не проверено

### Сбой загрузки своего профиля на старте не ломает сессию
- Коммит: 0d0531c6
- Почему нужен человек: тесты проверяют порядок вызовов и логику повтора; что SDK без профиля
  действительно работает (подписанные запросы, кошелёк) и профиль догружается сам, видно только вживую.
- На чём: веб (Chrome), Android.
- Шаги:
  1. DevTools → Network → правой кнопкой по `getuserprofile` → **Block request URL**. Перезагрузить
     страницу (сессия уже залогинена).
     - **Ожидается:** список чатов и Matrix грузятся; в консоли
       `[auth] fetchUserInfo: initializeAndFetchUserData failed (non-fatal)`.
  2. Открыть кошелёк / любую функцию, которой нужна подпись (например, профиль, донат).
     - **Ожидается:** работает, нет ошибок про отсутствующий `user.keys` / `signature`.
  3. Снять блокировку URL, подождать до ~1 мин.
     - **Ожидается:** без перезагрузки подтягивается своё имя и аватар (настройки, заголовок окна).
- Статус: ☐ не проверено

### Нет ложного баннера «Peer hasn't published encryption keys» при открытии чата
- Коммит: 982d90c7
- Почему нужен человек: тесты проверяют статус `loading` и повтор запроса ключей на заглушках;
  реальное поведение на холодном старте (медленная нода, Tor на Android, таймаут `getusersinfo`)
  видно только на устройстве.
- На чём: Android (реальный аппарат), веб (Chrome).
- Шаги:
  1. Полностью закрыть приложение, запустить и сразу открыть личный чат с собеседником, у которого
     есть ключи (например, sun_flower).
     - **Ожидается:** баннера «Peer hasn't published encryption keys yet» нет, даже пока сообщения
       ещё грузятся. Сообщения расшифровываются без ожидания в минуты.
  2. Повторить с отключённой на старте сетью, открыть чат и подождать ~30 с.
     - **Ожидается:** первые ~20 с баннера нет; затем баннер «Не удалось загрузить ключи шифрования —
       проверьте соединение…» (не «Собеседник ещё не опубликовал…») с кнопкой «Повторить».
       Включить сеть: баннер пропадает, сообщения расшифровываются в пределах ~30 с или сразу по «Повторить».
  3. Регресс: открыть чат с аккаунтом, который действительно не публиковал ключи.
     - **Ожидается:** баннер появляется после ответа сервера, кнопка Retry работает.
- Статус: ☐ не проверено

### Превью коллекции Bastyon в сообщении
- Коммит: 60d33a69
- Почему нужен человек: тесты проверяют разбор ссылки, маппинг данных и карточку на моках;
  реальная загрузка коллекции с ноды через vendor `psdk.collection` (обновлённые `sdk.js`/`kit.js`)
  и внешний вид карточки в обеих темах проверяются только вживую.
- На чём: веб (Chrome) и Android (реальный аппарат).
- Шаги:
  1. В Bastyon открыть коллекцию → «Поделиться» → отправить ссылку `https://bastyon.com/collection?c=…` в чат Forta.
     - **Ожидается:** в сообщении карточка: обложка (или иконка), «Коллекция», название, описание
       (до 3 строк), автор с аватаркой, «Публикаций: N», кнопка «Открыть в Bastyon». Публикации
       коллекции не загружаются (во вкладке Network нет запросов по их txid).
  2. Отправить ссылку на коллекцию с OG-превью (https).
     - **Ожидается:** под карточкой нет второй карточки-превью ссылки.
  3. Нажать на автора, затем «Открыть в Bastyon».
     - **Ожидается:** открывается профиль автора; коллекция открывается в Bastyon / браузере.
  4. Отправить ссылку на удалённую коллекцию и на несуществующий txid.
     - **Ожидается:** «Коллекция удалена» / «Коллекция не найдена» с кнопкой «Повторить».
  5. Посмотреть превью чата в списке чатов.
     - **Ожидается:** вместо ссылки — «🗂 Bastyon collection».
- Статус: ☐ не проверено

### Ползунок вкладок «Все / Личные / Группы» не отстаёт, выбранная вкладка переживает перезагрузку
- Коммит: de31238f
- Почему нужен человек: тесты проверяют, что после свайпа и при тапе прогресс сбрасывается, а
  индикатор встаёт под выбранную вкладку; плавность движения за пальцем и отсутствие рывков
  при плавной прокрутке видны только глазами, особенно в Android WebView.
- На чём: веб (Chrome) и Android (реальный аппарат).
- Шаги:
  1. Свайпнуть список чатов, затем тапнуть по другой вкладке (например «Личные» → «Все»).
     - **Ожидается:** ползунок сразу едет под нажатую вкладку и не возвращается к старой.
  2. Медленно свайпать список пальцем.
     - **Ожидается:** ползунок идёт за пальцем без задержки, после отпускания встаёт ровно под
       вкладку.
  3. Тапнуть «Все» → «Группы» (через одну вкладку).
     - **Ожидается:** ползунок едет прямо к «Группам», без промежуточной остановки на «Личных».
  4. Выбрать «Группы», перезагрузить страницу / перезапустить приложение.
     - **Ожидается:** открыта вкладка «Группы», ползунок под ней.
  5. Если есть заявки: выбрать «Заявки», перезагрузить.
     - **Ожидается:** после загрузки списка открывается вкладка «Заявки».
- Статус: ☐ не проверено

### Аватарки в списке чатов не мигают при входящих сообщениях
- Коммит: cd600e0b
- Почему нужен человек: тесты проверяют, что RecycleScroller получает тот же массив, пока порядок
  строк не менялся, и что Avatar сбрасывает ошибку загрузки при смене src; само мигание картинок
  видно только в Android WebView на реальных аватарках.
- На чём: Android (реальный аппарат), второй клиент — веб или Electron.
- Шаги:
  1. На Android открыть список чатов. С компьютера отправить в чат, который уже вверху списка,
     5–10 сообщений с интервалом ~2 с.
     - **Ожидается:** аватарки во всех строках остаются на месте, превью и счётчик обновляются.
  2. Отправить сообщение в чат не из первой строки (он поднимется наверх).
     - **Ожидается:** строки переставились, аватарки показаны у всех (допустима разовая
       перезагрузка картинки, но не исчезновение до следующего сообщения).
- Статус: ☐ не проверено

### Шифрование совпадает с pcrypto.js bastyon-chat: старые сообщения, общий ключ группы, смена аккаунта
- Коммит: cd600e0b
- Почему нужен человек: криптография проверена тестами на настоящих ключах secp256k1, но
  (1) ожидание эха state-события `m.room.encryption` (до 5 с, как в оригинале) зависит от
  задержки /sync реального homeserver; (2) совместимость со старой историей и с живым
  клиентом bastyon-chat проверяется только на реальных чатах; (3) сброс crypto-воркера при
  смене аккаунта — на живой сессии без перезагрузки.
- На чём: веб или Electron, плюс любой Android; второй участник — в bastyon-chat.
- Шаги:
  1. Открыть старый личный чат (сообщения до появления поля `version`, т.е. 2023 г. и ранее).
     - **Ожидается:** старые сообщения расшифрованы, без «не удалось расшифровать».
  2. Создать новую группу из 3 человек, написать первым (создаётся общий ключ).
     - **Ожидается:** сообщение уходит с первой попытки; второй и третий участники (в т.ч. в
       bastyon-chat) его читают.
  3. В bastyon-chat написать в эту же группу.
     - **Ожидается:** сообщение расшифровано в Forta Chat.
  4. Отправить файл/картинку в личный чат с участником из bastyon-chat и получить от него.
     - **Ожидается:** обе стороны открывают вложение.
  5. Не перезагружая страницу, переключиться на второй аккаунт, у которого есть личный чат с
     первым; открыть этот чат.
     - **Ожидается:** сообщения первого аккаунта у второго расшифрованы (раньше — `emptykey`
       до перезагрузки).
- Статус: ☐ не проверено

### Вставка ячеек из Excel/Word вставляет текст, а не картинку
- Коммит: 95a281b5
- Почему нужен человек: тест имитирует набор форматов буфера (`text/plain` + `text/html`/`text/rtf`
  + `image/png`), а реальный набор зависит от ОС, версии Office и WebView.
- На чём: браузер и Electron на Windows и macOS; Android (Excel/Sheets → вставка в поле ввода).
- Шаги:
  1. Скопировать одну ячейку и диапазон ячеек в Excel, вставить в поле ввода чата.
     - **Ожидается:** в поле появляется текст (диапазон — через табуляцию), вложение не создаётся.
  2. Скопировать абзац в Word, вставить.
     - **Ожидается:** текст, без картинки.
  3. В браузере «Копировать изображение» на любой картинке; сделать скриншот в буфер; скопировать
     файл-картинку в проводнике/Finder. Вставить каждый.
     - **Ожидается:** во всех трёх случаях картинка уходит во вложения, как раньше.
- Статус: ☐ не проверено

### Ссылки в публикациях Bastyon подсвечены и открываются снаружи
- Коммит: 84859c56
- Почему нужен человек: открытие Custom Tab / SFSafariViewController через
  `@capacitor/browser` и `shell.openExternal` в Electron в тестах замоканы; нужен
  реальный WebView, чтобы убедиться, что приложение не уходит со своей страницы.
- На чём: реальный аппарат Android (желательно WebView старой версии), iPhone, Electron, браузер.
- Шаги:
  1. Переслать в чат пост Bastyon, в тексте которого есть голый URL (`https://…`, `www.…`)
     и ссылка, оформленная автором (статья Editor.js).
     - **Ожидается:** в карточке поста в чате URL подсвечен цветом-акцентом и подчёркнут.
  2. Тапнуть по ссылке в карточке.
     - **Ожидается:** Android/iOS — открывается in-app browser поверх приложения, назад
       возвращает в тот же чат; веб — новая вкладка; Electron — системный браузер. Модалка
       поста при этом не открывается.
  3. Открыть пост (модалка), тапнуть по ссылкам в тексте статьи, в т.ч. по оформленной автором.
     - **Ожидается:** то же, что в шаге 2; WebView приложения не навигируется на сайт.
- Статус: ☐ не проверено

### Непрерывность истории в Dexie: дыры после офлайна (план 2026-09-28, этап 3)
- Коммит: 22f63b10
- Почему нужен человек: настоящая дыра появляется только от limited `/sync` сервера
  (много событий в комнате, пока клиент офлайн), а токены `/context` и `/messages` — от
  реального сервера. Тесты проверяют логику на фейке SDK и fake-indexeddb.
- Что уже проверено (веб, 2026-09-28): из Dexie группы удалено 30 сообщений в середине,
  дыра помечена реальным токеном `/context`; фоновая догрузка вернула все 30 одним
  `/messages`, текст и реакции совпали, метка снята. Прокрутка вверх идёт `/context` →
  `/messages` от токена в Dexie, у начала комнаты `hasMoreHistory=false` и запросы прекращаются.
- На чём: реальный аппарат Android + второй аккаунт (или второй аппарат).
- Шаги:
  1. Выключить сеть на 10 минут; со второго аккаунта отправить в общую группу 30 сообщений,
     на одно из ранних поставить реакцию, одно отредактировать. Включить сеть, открыть группу.
     - **Ожидается:** сначала видны сохранённые сообщения и плашка «обновление»; через
       несколько секунд — все 30 без пропусков, с реакцией и правкой.
  2. Перезапустить приложение, прокрутить группу вверх на 200 сообщений.
     - **Ожидается:** в пределах сохранённой истории сети нет (в `[room-open]`/logcat нет
       `/messages`), за её пределами — по одному `/messages` на страницу, без повторной
       загрузки уже виденных страниц.
  3. Очистить историю в чате, повторить шаг 1.
     - **Ожидается:** догружаются только сообщения после очистки.
  4. Группа со сменой участников: догруженные старые сообщения расшифрованы
     (`getusersinfobytime`), удалённые показаны как «Сообщение удалено».
- Статус: ☐ не проверено

### Открытие чата из Dexie: замеры повторного входа (план 2026-09-28, этапы 0–2)
- Коммиты: 202ecc62 (этап 0, замеры), bb4b931e (этап 1, открытие без сети), 2afbd342 (этап 2),
  2c97598c (этап 4, мгновенный повторный вход)
- Почему нужен человек: время до показа и число фоновых записей зависят от скорости аппарата
  и WebView; тесты проверяют ветвление, но не миллисекунды на слабом Android.
- Как мерить: `node scripts/device-e2e/measure-room-open.mjs "<часть имени чата>" 5` (сам
  включает флаг `forta-chat:perf`). В каждой строке `[room-open]`: `peek` — строк в Dexie,
  `branch` — ветка, `first-emission`/`settled` — мс от входа, `dexie:rw:open` / `net:scrollback` /
  `net:event` — записи и запросы за время открытия; строка `tail+5s` — то же через 5 с после
  показа (фоновая догрузка и prefetch). Быстрый темп: добавить аргументы `800 300`.
- Гипотеза этапа 0 («данные есть, а ветка `network`») подтверждается, если на повторном входе
  `peek=1`, а `branch=network`.
- На чём: P80 (Android, sideload debug), 2026-09-28, до правки (этап 0):

  | Чат, темп | Ветка (6 входов) | settled, мс | tail+5s: записи / scrollback |
  |---|---|---|---|
  | «Тест новых релизов», обычный | все `cached` | 808 холодный; 482–556 | 2, 2, 3, 4, 5, 9 / 1–2 на каждый вход |
  | «Тест TOR», 99+ непрочитанных | все `cached` | 698 холодный; 500–584 | 2, 2, 2, 2, 3, 3 / 1–3 на каждый вход |
  | «Тест новых релизов», 800/300 мс | все `cached` | растёт 542 → 881 (peek 187 → 521) | — |

  Итог «до»: на P80 ветка `network` на повторном входе не воспроизвелась — 2-секундный порог
  не превышен, но чтение замедляется под очередью записей, а фоновая работа растёт с каждым
  входом (записи реакций) и каждый вход делает `scrollback`. Нужен замер на слабом аппарате
  (Android 7–9, 2–3 ГБ ОЗУ), где жалобы на скелетон.
- P80, 2026-09-28, после этапов 1–2 (тот же скрипт):

  | Чат, темп | Ветка (6 входов) | settled, мс | tail+5s: записи / scrollback |
  |---|---|---|---|
  | «Тест новых релизов», обычный | все `cached` | 724 холодный; 428–534 | холодный 1 / 1, повторные 0 / 0 |
  | «Тест TOR», 99+ непрочитанных | все `cached` | 576 холодный; 491–597 | холодный 1 / 1, повторные 0 / 0 |
  | «Тест новых релизов», 800/300 мс, 9 входов | все `cached` | 485–641, не растёт | — |

  Итог «после» на P80: повторный вход без новых сообщений — 0 записей и 0 запросов (приёмка
  этапа 2), время показа в быстром темпе больше не растёт. Первый вход в комнату за сеанс
  по-прежнему догружает историю (короткий таймлайн SDK после запуска) — это уберёт этап 3.
  Остаётся проверить на слабом аппарате и режим полёта (шаги ниже).
- P80, 2026-09-28, после этапа 4 (снапшот последней выдачи): повторный вход — `branch=snapshot`,
  сообщения видимы через 220–340 мс после тапа (вместе с отрисовкой 50 пузырей и анимацией
  перехода), скелетона нет; `tail+5s` — 0 записей / 0 запросов. «Тест TOR»: так же, 0 / 0.
  Замер времени до видимости: `performance.now()` от тапа до первого кадра со строками
  `[data-message-id]` при `opacity: 1`.
  Шаг для человека: войти в недавний чат с непрочитанными — баннер «Новые сообщения» на
  месте (снапшот при непрочитанных не используется для показа без чтения Dexie).
- Шаги после этапов 1–2 (заполнить таблицу «после» тем же скриптом):
  1. Группа, 5 повторных входов в обычном и быстром темпе.
     - **Ожидается:** ветка `cached`, нет скелетона дольше ~0,5 с, нет белого экрана.
  2. Повторный вход без новых сообщений.
     - **Ожидается:** `tail+5s` — `dexie:rw:open=0 net:scrollback=0` (этап 2).
  3. Режим полёта, вход в чат с историей.
     - **Ожидается:** сообщения показываются сразу, без скелетона и без «Повторить».
  4. Режим полёта, вход в чат без строк в Dexie (новый контакт).
     - **Ожидается:** через ~8 с скелетон сменяется текстом «Сообщения не загрузились» и
       кнопкой «Повторить»; после включения сети «Повторить» загружает сообщения.
- Статус: ☐ не проверено

### Чат не оживает после того, как Matrix SDK материализовал комнату
- Коммит: 13f4f2ed
- Почему нужен человек: воспроизводится только на аппарате — нужны настоящая
  скорость первичной синхронизации в WebView, настоящий объём комнат у аккаунта и
  настоящее зашифрованное медиа. Тесты закрепляют механику
  (`chat-store-sdk-room-recovery.test.ts` — что `checkPeerKeys` сам регистрирует
  комнату и что после появления комнаты в SDK путь открытия проигрывается заново;
  `wait-for-crypto.test.ts` — что ожидание крипты активное и всё ещё укладывается в
  таймаут), но саму связку «медиа расшифровалось без перезахода» не проходит ни один.
- Причина: `getMatrixClientService().getRoom(roomId)` возвращал `null` (matrix-js-sdk
  создаёт Room лениво — холодный старт, медленный WebView, много комнат), и вся
  SDK-зависимая половина чата молча становилась no-op: `loadRoomMessages` выходил по
  «room not found», `ensureRoomCrypto` возвращал `undefined`, `pcrypto.rooms[roomId]`
  не появлялся никогда. Dexie-половина при этом рисовалась нормально, поэтому чат
  выглядел открытым и просто не наполнялся, а любое расшифрование медиа падало в
  `CryptoNotReadyError` с тостом «Encryption keys are still loading». Перезаход не
  помогал: эти пути запускаются только открытием комнаты, и второй заход упирался в то
  же самое. Теперь `checkPeerKeys` регистрирует комнату сам, ожидание крипты в
  загрузке медиа делает то же вместо пассивного поллинга, а при отсутствии комнаты в
  SDK заводится наблюдатель, который до 60 с ждёт её появления и переигрывает путь
  открытия.
- На чём: реальный Android, аккаунт с заметным числом комнат (чем больше, тем надёжнее
  ловится ленивая материализация); подойдёт Samsung SM-A528B.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. Убить приложение, открыть заново и сразу, не дожидаясь прогрузки списка, зайти в
     приватный чат с зашифрованным медиа (картинка/голосовое).
     - **Ожидается:** в логе `[chat-store] sdk room materialized, replaying open path:`
       с этим roomId, после чего сообщения появляются и медиа открывается само.
     - **Раньше:** `[chat-store] loadRoomMessages: room not found:`, скелетоны не
       сменяются сообщениями, тап по медиа даёт тост «Encryption keys are still
       loading», и выход-заход ничего не меняет.
  3. Повторить через тап по пушу на холодный старт — тот же лог, тот же результат.
  4. Регресс: при уже прогруженном списке зайти в тот же чат.
     - **Ожидается:** `sdk room materialized` в логе НЕ появляется (наблюдатель не
       заводится, когда комната уже есть), чат открывается как раньше.
- Статус: ☐ не проверено


### Тап по пушу открывает чат, а не пустой экран «Выберите чат»
- Коммит: f1ab1854
- Почему нужен человек: гонка воспроизводится только на аппарате — нужен настоящий пуш,
  настоящий холодный старт и настоящая скорость первичной синхронизации в WebView.
  Тесты закрепляют обе половины фикса (`chat-store-active-room-dexie.test.ts` — что
  активная комната берётся из Dexie, когда Matrix SDK её ещё не материализовал;
  `ChatWindow.test.ts` — что окно держит скелетон, а не подсказку «выберите чат»), но
  сам путь «пуш → MainActivity → pushOpenRoom → ChatPage» ни один из них не проходит.
- Причина: после тапа по пушу `activeRoomId` выставлялся сразу, а объект комнаты брался
  только из списка `rooms`, который перестраивается из Matrix SDK (тот материализует
  комнаты лениво). Если комнаты там ещё не было, `activeRoom` оказывался пустым, и при
  уже поднятом `roomsInitialized` окно показывало «Select a chat to start messaging» —
  на мобильном это тупик: сайдбар скрыт, тап выглядит проигнорированным. Теперь комната
  доезжает из Dexie (тот же источник, из которого рисуется список чатов), а если её нет
  нигде — окно 15 секунд держит скелетон и только потом откатывается к подсказке.
- На чём: реальный Android-аппарат; желательно повторить на iPhone (путь тапа общий — тот же
  `push:openRoom`).
- Шаги:
  1. Выгрузить приложение из памяти, попросить написать в групповой чат, тапнуть по пушу.
     - **Ожидается:** открывается сам чат. Допустим короткий скелетон сообщений, но не
       экран «Выберите чат».
  2. То же со свёрнутым, но живым приложением.
     - **Ожидается:** тот же чат, сразу.
  3. Групповой чат, в который вас только что добавили (локально о нём ещё ничего нет),
     первое сообщение — тапнуть по пушу.
     - **Ожидается:** скелетон, который в течение нескольких секунд сменяется чатом,
       когда синхронизация довезёт комнату.
  4. Тап по пушу в личном чате.
     - **Ожидается:** без изменений — чат открывается как раньше.
- Известный остаток: если комната не приедет за 15 секунд (нет сети), пользователь увидит
  подсказку «Выберите чат» с кнопкой «назад» — это запасной выход, а не нормальный сценарий.
- Статус: ☐ не проверено

### Пуш из группового чата помечен названием группы
- Коммит: f1ab1854
- Почему нужен человек: правило вёрстки уведомления закреплено тестами
  (`message-notification-content.test.ts`, `push-service-group-notification.test.ts`,
  `GroupPushNotificationTest.kt`), но сами тесты проверяют чистые функции. Что в шторке
  действительно стоит название группы, видно только на аппарате: заголовок собирают три
  разных рендерера (Kotlin при холодном старте, JS при замене расшифрованного уведомления,
  iOS NSE), и флаг `isGroup` они берут из нативного кеша, который наполняется из Dexie
  при синхронизации. iOS-часть вдобавок не собирается и не тестируется локально — нужен
  Xcode и реальное устройство.
- Причина: в FCM/APNs-пейлоаде нет признака группового чата, поэтому заголовком всегда было
  имя отправителя — пуш из группы выглядел ровно как личный. Теперь JS зеркалит
  `rooms.isGroup` в нативное хранилище (`PushData.cacheGroupRooms`), и групповой пуш
  показывается как `заголовок = название группы`, `текст = «Отправитель: сообщение»`
  (на iOS автор уходит в `subtitle`). Личные чаты не меняются.
- На чём: реальный Android-аппарат (обязательно проверить холодный старт — приложение
  полностью выгружено из памяти) и реальный iPhone.
- Шаги:
  1. Установить сборку, войти, дождаться синхронизации списка чатов (это наполняет
     нативный кеш `room_is_group_*`), затем свернуть приложение.
     - **Ожидается:** ничего не видно, шаг подготовительный.
  2. Попросить участника группового чата написать в группу, приложение свёрнуто, но живо.
     - **Ожидается:** в шторке заголовок — название группы, текст — «Имя: сообщение».
  3. Выгрузить приложение из памяти (свайп из списка задач) и повторить шаг 2.
     - **Ожидается:** то же самое. Это путь, где JS не просыпается и заголовок собирает
       Kotlin, — именно здесь была исходная жалоба.
  4. Повторить шаги 2–3 для личного чата.
     - **Ожидается:** заголовок — имя собеседника, текст — само сообщение, без префикса
       с именем (поведение как раньше).
  5. Проверить группу в шифрованной комнате: дождаться, пока JS заменит уведомление
     расшифрованным текстом.
     - **Ожидается:** после замены заголовок остаётся названием группы, а имя автора
       не дублируется в тексте дважды.
  6. Свежесозданная группа, первое сообщение до следующей синхронизации.
     - **Ожидается:** уведомление приходит со старой вёрсткой (имя отправителя) — флаг
       ещё не доехал до нативного кеша; это допустимая деградация, а не баг.
  7. iOS: повторить шаги 2 и 4.
     - **Ожидается:** у группы в баннере первой строкой название группы, второй — автор;
       у личного чата вторая строка пустая (раньше там дублировалось имя из заголовка).
- Известный остаток: обновление поверх старой установки — флаги появятся только после
  первой синхронизации списка комнат; до неё уведомления выглядят как раньше.
- Статус: ☐ не проверено

**Не в релизе 1.13.9 (`dbf8c20`).** Записи отсюда и до «iOS: VoIP-пуш для звонка, который уже показан, не
убивает приложение» — октябрьские фиксы ветки `fix/bughunt-2026-10` (коммиты после `371b2dd6`). В тестовом APK
1.13.9 и на forta.chat их нет: проверять только на сборке из этой ветки, на релизный прогон они не входят.

### Отклонение входящего пишет в историю одну запись
- Коммит: см. `git log -1 -S "Before reject(): the SDK ends the call" -- src/features/video-calls/model/call-service.ts`
- Почему нужен человек: сценарий в настоящем браузере с настоящей кнопкой. `call.reject()` синхронно завершает звонок
  в SDK, а подключённый обработчик State добавлял запись «пропущенный» (и сигнал завершения) до того, как
  `rejectCall` добавлял «отклонённый».
- На чём: дев-сборка, TEST3 (Chrome headless, `.bench/web/runs/decline-run.sh`, кнопка «Decline») ← звонок с Samsung
  (TEST2, кнопка «Голосовой звонок» по CDP).
- Статус: ☑ проверено 2026-10-05 A/B: старый код — `declined, missed, missed`; с правкой — `declined`.

### iOS: файлы, скачанные через Tor, сохраняются с правильным расширением
- Коммит: см. `git log -1 -- ios/App/App/IOSTorFilePlugin.swift`
- Почему нужен человек: Tor и файловая система iPhone. Плагин «переименовывал» файл, которого ещё не было (тело
  пишется после), переименование всегда падало, и любая загрузка через Tor сохранялась как `download_….bin`.
- Шаги: XR, Tor включён → открыть фото и PDF из чата → путь в логе (`filePath`) кончается на `.jpg` / `.pdf`,
  «Сохранить» и «Поделиться» открывают файл.
- Статус: ☐ не проверено (сборка под XR проходит)
- Статус: ⊘ шаги пока невыполнимы (ревью 2026-10-08): на iOS Tor не поставляется — `hasTor = (isAndroid || isElectron) && !isIOS`, раздела «Сеть» нет. Проверить, когда Tor появится на iOS; до тех пор исправление `58c8f342` подтверждено только сборкой и тестом Swift-помощника.

### iOS: после выхода и входа в том же запуске пуши регистрируются
- Коммит: см. `git log -1 -- ios/App/App/AppDelegate.swift`
- Почему нужен человек: APNs/FCM — только на iPhone. Событие `registration` шло только из делегата Firebase, а тот
  срабатывает при выдаче токена — на старте, до подписки JS, и не повторяется для того же токена. Вход после выхода
  без перезапуска не получал токен и не регистрировал пушер. Теперь каждый `register()` отдаёт текущий FCM-токен.
- Шаги: XR → выйти → войти (без перезапуска) → в логе `registration` и `POST /pushers/set` 200; `getPushers` с
  другого клиента показывает пушер `fortaios` с токеном XR.
- Статус: ☐ не проверено (сборка проходит; XR был заблокирован, CDP не отвечал)

### Звонки и уведомления на Android 7.0–8.1
- Коммит: см. `git log -1 -- android/app/src/test/java/com/forta/chat/Android7ApiGuardContractTest.kt`
- Почему нужен человек: нужен аппарат или эмулятор с Android 7.x (образа API 24/25 на стенде нет). minSdk 24, но lint
  находил 43 вызова API 26/28 без проверки: служба звонка падала в `onCreate` (`NotificationChannel`) — процесс
  умирал на каждом звонке; рингер бросал исключение до `play()` (`Ringtone.setLooping`, API 28) и молчал на 7.0–8.1;
  `startForegroundService`, `AudioFocusRequest`, вибрация, Tor (`Process.isAlive`), очистка уведомлений
  (`Notification.channelId`) — то же. Теперь `./gradlew :app:lintSideloadDebug` — 0 ошибок NewApi.
- Шаги: на Android 7.x — входящий звонок звонит и вибрирует, «Принять» соединяет, в разговоре есть звук, отбой без
  падения; открыть чат с уведомлением — уведомление снимается; включить Tor.
- Статус: ☐ частично. 2026-10-05 эмулятор Android 7.0 (API 24, `google_apis` arm64, `adb root`, компоненты
  запускались напрямую тем же интентом, что шлёт приложение). Старая сборка: запуск службы звонка —
  `FATAL EXCEPTION: main … NoClassDefFoundError: android/app/NotificationChannel`; рингер — `vibration failed …
  NoClassDefFoundError: android/os/VibrationEffect`. С правкой: служба в foreground с уведомлением, `Audio focus
  requested (GAIN, legacy)`, вибрация с паттерном `[0, 1000, 1000]`, рингтон звучит. Уточнение: рингтон на API 24
  играл и раньше — `Ringtone.setLooping` там уже есть как скрытый метод, тезис «рингер молчал» был неверен.
  Остаток: весь сценарий звонка — системный WebView эмулятора (Chrome 53) не грузит приложение (белый экран,
  `SyntaxError`, нет `window.Capacitor`); нужен Android 7 с обновлённым WebView (Play Store).

### «Принять» в момент отбоя звонящего не оставляет фантомный звонок
- Коммит: см. `git log -1 -S "releaseOrphanedNativeAnswer" -- src/shared/lib/native-calls/native-call-bridge.ts`
- Почему нужен человек: гонка нажатия с отбоем и Telecom — только на устройстве. Нажатие «Принять» через ~1 с после
  отбоя звонящего: Telecom-соединение становилось ACTIVE, а /sync приносил приглашение вместе с отбоем — SDK звонка
  не создавал. Ожидание в мосте заканчивалось предупреждением, соединение висело ещё ~50 с, и каждый новый звонок
  отклонялся (`while … is established — not ringing`).
- На чём: Samsung SM-A528B ↔ дев-сборка TEST3; `.bench/web/runs/accept-after-hangup.sh` (холодный старт, отбой по
  сигнальному файлу, «Принять» через 0,8 с).
- Статус: ☑ проверено 2026-10-05 A/B: старый код — `endTime: 0` у соединения после таймаута, следующий звонок —
  `is established — not ringing`; с правкой — `releasing a native answer no call arrived for` → `onDisconnect`,
  следующий звонок звонит. Остаток: 30 с ожидания до освобождения остаются.

### Поворот телефона во время входящего не перезапускает звонок рингера
- Коммит: см. `git log -1 -- android/app/src/test/java/com/forta/chat/plugins/calls/RingerRecreateContractTest.kt`
- Почему нужен человек: поворот экрана и тёмная тема — системные настройки, по adb их не трогаю. У экрана входящего не
  было `configChanges`: поворот пересоздавал его, старый экран останавливал рингер (заглушение кнопкой громкости
  забывалось), новый звонил заново с новым 30-секундным сроком.
- Шаги: входящий → кнопка громкости (тишина) → повернуть телефон (автоповорот включён) → тишина сохраняется, экран
  входящего на месте; без заглушения — звонок не начинается заново.
- Статус: ☐ не проверено (контрактный тест)

### Обновление статуса звонка из фона не роняет приложение
- Коммит: см. `git log -1 -- android/app/src/test/java/com/forta/chat/plugins/calls/CallServiceBackgroundStartContractTest.kt`
- Почему нужен человек: ограничения фоновых запусков Android 12+ — только на устройстве. `updateStatus` и `stop`
  службы звонка вызывали `startService` без защиты: из фона без работающей службы Android бросал
  `BackgroundServiceStartNotAllowedException` в потоке плагинов, и процесс падал. Экземпляр, созданный ради
  запоздалого обновления, оставался запущенным и считался живым звонком.
- На чём: Samsung SM-A528B, Android 14; CDP `NativeWebRTC.updateCallStatus` через 75 с после блокировки экрана.
- Статус: ☑ проверено 2026-10-05 A/B: старая сборка — `FATAL EXCEPTION: CapacitorPlugins … BackgroundServiceStart
  NotAllowedException` (00:46:42); с правкой — `updateStatus(stale) with no call service running — skipped`, процесс
  жив, служб нет. Остаток: реальный путь через `stop()` (пропущенный звонок в кармане, отбой звонящего).

### Экран звонка, открытый заново, помнит выключенный микрофон и длительность
- Коммит: см. `git log -1 -- android/app/src/test/java/com/forta/chat/plugins/calls/CallActivityReopenContractTest.kt`
- Почему нужен человек: Activity и уведомление — только на устройстве. `isMuted` и счётчик жили в экземпляре экрана:
  после «Назад» и нажатия на уведомление о звонке кнопка показывала «микрофон включён» при выключенном треке, а
  таймер начинал с 00:00. Заодно: таймер запускается один раз (каждое ICE CONNECTED/COMPLETED добавляло ещё одну
  цепочку — после обрыва сети таймер шёл в 2–3 раза быстрее), а уходящий экран больше не снимает колбэки нового.
- На чём: Samsung SM-A528B ↔ дев-сборка TEST3; `.bench/web/runs/reopen.sh`.
- Статус: ☐ частично. 2026-10-05 A/B: выключить микрофон на экране звонка → «Назад» → уведомление. Старый код —
  «Выкл. микрофон» (т.е. показан включённым) и `00:05`; с правкой — «Вкл. микрофон» и `00:40`. Остаток: таймер после
  настоящего обрыва сети (перезапуск ICE состояние не меняет) и быстрый перезвон сразу после отбоя.

### Принятый с пуша звонок с истёкшим приглашением не блокирует следующие звонки
- Коммит: см. `git log -1 -S "dropEndedInvite" -- src/features/video-calls/model/call-service.ts`
- Почему нужен человек: гонка таймера истечения приглашения SDK (60 с) с медленным холодным стартом. Ветка «уже
  принят на рингере» не проверяла, что SDK завершил звонок: ставился CallInfo «входящий», `answerCall` выходил, и
  ничто его не снимало — все следующие звонки шли как «уже в звонке» до перезапуска.
- На чём: Android, медленный телефон или задержанный FCM.
- Шаги: телефон в авиарежиме → позвонить ему, через 50 с выключить авиарежим → принять на рингере, как только
  появится → если звонок уже истёк: экран звонка закрывается, следующий звонок проходит.
- Статус: ☐ не проверено (покрыто юнит-тестом)

### Звонок сразу после прошлого не наследует его «микрофон выключен» и свёрнутое окно
- Коммит: см. `git log -1 -S "if (!callStore.hasLiveCall) callStore.clearCall();" -- src/features/video-calls/model/call-service.ts`
- Почему нужен человек: видимое состояние кнопок и окна. Новый звонок в течение 1,5–3 с после прошлого отменял
  отложенную очистку — единственный сброс mute, свёрнутости, таймера, закреплённой плитки. Звонок начинался с кнопкой
  «микрофон выключен» при включённом микрофоне и со свёрнутым окном.
- На чём: дев-сборка, TEST3 (`.bench/web/slot-reset.mjs`) ↔ Samsung (TEST2).
- Статус: ☑ проверено 2026-10-05 A/B: выключить микрофон, свернуть, отбой, через 0,4 с новый звонок. Старый код —
  `storeMuted:true, sdkMuted:false, minimized:true`; с правкой — всё `false`.

### Выключенный микрофон не включается при смене микрофона или камеры
- Коммит: см. `git log -1 -S "newTrack.enabled = !call.isMicrophoneMuted()" -- src/features/video-calls/model/call-service.ts`
- Почему нужен человек: реальные устройства ввода и то, что слышит собеседник. Новый трек `getUserMedia` включён, а
  SDK выключает микрофон через `track.enabled = false`: смена микрофона в меню звонка (или подстановка сохранённого
  при соединении) возвращала звук собеседнику, хотя кнопка показывала «выключен». С камерой — то же.
- На чём: дев-сборка, TEST3 (Chrome headless, `.bench/web/mute-switch.mjs`) ↔ Samsung (TEST2).
- Статус: ☑ проверено 2026-10-05 A/B: выключить микрофон → «Fake Audio Input 1»; старый код — отправитель
  `enabled:true`, с правкой — `enabled:false`, SDK и кнопка «выключен». Остаток: настоящая гарнитура в Electron.

### Открытие приложения во время входящего звонка не глушит рингер
- Коммит: см. `git log -1 -- android/app/src/main/java/com/forta/chat/plugins/calls/ColdStartSweep.kt`
- Почему нужен человек: жизненный цикл процесса и Activity — только на устройстве. `CallPlugin.load()` идёт при
  каждом новом мосте, и «холодная» зачистка безусловно останавливала рингер: если процесс пережил свою Activity
  (`exitApp`, смахивание), открытие приложения во время входящего звонка выключало звук звонка.
- На чём: Samsung SM-A528B ↔ дев-сборка TEST3 (`call-out-dev.mjs`); `App.exitApp()` по CDP, процесс жив (тот же pid),
  звонок, затем `am start …/.MainActivity`.
- Статус: ☑ проверено 2026-10-04 A/B: старый код — `endCall reason=COLD_START … actions=[STOP_RINGER]`,
  `IncomingRinger: stop` через 4 с после открытия; с правкой — зачистки нет, рингер звонит до своих 30 с.

### Громкость разговора, выставленная кнопками, не откатывается после звонка
- Коммит: см. `git log -1 -- android/app/src/main/java/com/forta/chat/plugins/calls/FocusDuckVolume.kt`
- Почему нужен человек: громкость потока и аудиофокус — только на устройстве. Служба звонка запоминала громкость при
  первом запросе фокуса и записывала её обратно при отбое и при каждом возврате фокуса: громкость, выставленная
  кнопками во время звонка, пропадала. Приглушение при чужом звуке поднимало тихий звонок до 30 %. Теперь
  возвращается только то, что приглушила сама служба, и только если пользователь не менял громкость.
- На чём: Samsung SM-A528B ↔ дев-сборка TEST3 (`call-out-dev.mjs`), громкость через `cmd media_session volume
  --stream 0 --set`.
- Статус: ☑ проверено 2026-10-04 A/B: до звонка 3 → в разговоре 6 → после отбоя: старый код 3, с правкой 6.
  Приглушение (DUCK) по adb не вызвать — покрыто юнит-тестами.

### Баннер «Непрочитанные» виден, когда последнее прочитанное — удалённая запись звонка
- Коммит: см. `git log -1 -- src/entities/chat/lib/dedupe-call-events.ts`
- Почему нужен человек: нужны два аккаунта и реальная отметка о прочтении. Отметка часто указывает на запись звонка;
  если её удалить у себя (или удалена первая из двух записей одного звонка), строки в ленте нет и баннер не
  появлялся. Теперь отметка переносится на ближайшую показанную строку перед ней.
- Шаги: A звонит B, оба кладут трубку → B открывает чат (отметка на записи звонка) → B удаляет запись звонка у
  себя → выходит из чата → A пишет два сообщения → B открывает чат: баннер «2 непрочитанных» над ними.
- Статус: ☐ не проверено (логика покрыта юнит-тестами)

### iOS: VoIP-пушер регистрируется один раз и только для текущего аккаунта
- Коммит: см. `git log -1 -- src/shared/lib/push/push-service.ts`
- Почему нужен человек: PushKit-токен и смена аккаунта — только на iPhone. Каждый вход в аккаунт добавлял ещё пару
  слушателей `voipTokenReceived`, и каждый держал клиент своего входа: при смене токена VoIP-пушер ставился и на
  прошлые аккаунты (после выхода — тоже). Один неудачный `setPusher` оставлял убитое приложение без звонков
  CallKit до перезапуска. Теперь слушатели заменяются при `init()` и снимаются при выходе, клиент берётся текущий,
  регистрация повторяется 3 раза; выход во время паузы между повторами отменяет повтор.
- На чём: iPhone XR, два аккаунта.
- Шаги: войти A → выйти → войти B → `getPushers` у A: нет `fortaios.voip` с токеном XR; у B — один. Затем режим
  полёта на время входа → после выхода из режима VoIP-пушер у B есть (повтор).
- Статус: ☐ не проверено (нужен ключ второго аккаунта; покрыто юнит-тестами)

### Демонстрация экрана, остановленная кнопкой браузера, снимается и в звонке
- Коммит: см. `git log -1 -- src/features/video-calls/model/screen-share-end.ts`
- Почему нужен человек: панель Chrome «Прекратить показ» — UI браузера, headless её не нажать. SDK не слушает
  `ended` у дорожки захвата: после остановки браузером кнопка оставалась «идёт демонстрация», собеседник видел
  застывший кадр. Теперь `ended` снимает демонстрацию тем же путём, что и кнопка в звонке.
- На чём: дев-сборка, TEST3 (Chrome headless, `.bench/web/c8-screenshare.mjs`) ↔ Samsung (TEST2).
- Статус: ☐ частично. 2026-10-04 A/B с имитацией (`track.stop()` + событие `ended`): старый код —
  `storeSharing:true, sdkSharing:true` после остановки; с правкой — оба `false`, звонок `connected`. Остаток:
  нажать настоящую «Прекратить показ» в Chrome или Electron.

### Уничтожение моста во время звонка освобождает Telecom-соединение
- Коммит: см. `git log -1 -- android/app/src/main/java/com/forta/chat/plugins/calls/CallPlugin.kt`
- Почему нужен человек: Telecom и жизненный цикл Activity — только на устройстве. При `recreate()` после смерти
  рендерера WebView (или другом уничтожении моста) peer connection закрывались, а Telecom-соединение оставалось
  ACTIVE — пока жил процесс, новые звонки шли как «занято». Теперь `CallPlugin.handleOnDestroy` освобождает живой
  звонок путём смахивания задачи (`releaseOnTaskRemoved`: нативный `m.call.hangup` + отключение).
- Статус: ☐ частично. 2026-10-04 на Samsung: `App.exitApp()` во время звонка — «Bridge destroyed with a live call
  — released it», `CallHangupSignal … HTTP 200`, у звонящего `ended` через 1 с. Но при `exitApp` трубку кладёт и
  JS (`unload`); смерть рендерера, ради которой правка, по adb не воспроизвести (`chrome://crash` WebView не
  открывает, убить изолированный процесс без root нельзя).

### Встречный вызов не оставляет звонок без обработчиков и Telecom-соединение висеть
- Коммит: см. `git log -1 -- src/entities/call/model/call-store.ts`
- Почему нужен человек: гонка двух вызовов и Telecom — только на устройствах. До правки (Samsung, 2026-10-04 20:26):
  Samsung набрал TEST3 в ту же секунду, что TEST3 набрал его; входящий занял слот, отложенная очистка слота сняла
  все обработчики с исходящего (`clearCall` → `removeAllListeners`), экрана звонка не было (`activeCall: null`), а
  Telecom-соединение `TC@11` висело в DIALING 30 минут — новые звонки шли как «занято». Теперь очистка не трогает
  звонок, занявший слот позже; входящий во время набора отклоняется как «занято»; CallInfo прошлого звонка не
  достаётся следующему входящему.
- На чём: Samsung SM-A528B ↔ дев-сборка TEST3 (`call-out-dev.mjs`), нажатие «Голосовой звонок» по CDP сразу после
  старта набора у TEST3.
- Статус: ☐ частично. 19:54: исходящий Samsung завершил Telecom, входящий от TEST3 позвонил со своим экраном, после
  всех отбоев в Telecom нет живых соединений (TC@19–22 с `endTime`). Довести встречный вызов до разговора по adb
  не удалось (нажатия попадали не туда) — нужен ручной прогон: двое звонят друг другу одновременно → один из
  звонков соединяется, у второго нет «висящего» экрана, следующий звонок проходит.

### iOS: VoIP-пуш для звонка, который уже показан, не убивает приложение
- Коммит: см. `git log -1 -- ios/App/App/VoIPPushCoordinator.swift`
- Почему нужен человек: PushKit и CallKit — только на iPhone. Если JS уже показал звонок из /sync (или пуш пришёл
  повторно), форк CallKit-плагина отвечал сразу, не сообщая CallKit; iOS считает такой VoIP-пуш несообщённым и
  убивает приложение (а после нескольких раз перестаёт доставлять VoIP). Теперь координатор видит синхронный ответ
  и сообщает-завершает заглушку (`[VoIPPush] already shown: ended call`).
- Шаги: Forta открыта на XR, входящий звонок из /sync показан (CallKit звонит) → VoIP-пуш с тем же `call_id`
  (`apns-voip.mjs`) → в `idevicesyslog` `already shown: ended call`, нет «never posted» / «Killing app», исходный
  звонок продолжает звонить.
- Статус: ☐ сборка компилируется; проверка на XR ждёт отправителя VoIP-пушей (`apns.env` и скрипт стёрты ночной
  очисткой — нужен ключ APNs владельца).

### Клавиатура не закрывает поле ввода на Android
- Коммит: de40a1c0
- Почему нужен человек: тест (`keyboard-inset-utilities.test.ts`) закрепляет само правило CSS,
  но `max()` поверх переменных не вычисляет ни happy-dom, ни сборка. Что поле ввода реально
  встаёт над клавиатурой, видно только на аппарате: значения `--app-bottom-inset` приходят из
  `MainActivity.injectAllCssVars`, а высота IME и панели навигации у каждой прошивки своя.
- Причина: WebView при открытии IME не уменьшается — `MainActivity` работает edge-to-edge
  (`setDecorFitsSystemWindows(false)`) и возвращает `WindowInsetsCompat.CONSUMED`, — поэтому
  блоки с текстовым полем должны освобождать место сами. `.safe-bottom` на Android брал только
  `--safe-area-inset-bottom`, который при открытой клавиатуре нативный код обнуляет, так что
  отступ получался нулевой и клавиатура вставала поверх поля ввода. Теперь `.safe-bottom`,
  `.safe-y` и `.safe-all` берут `max(--app-bottom-inset, --safe-area-inset-bottom)` — одно
  правило на обе платформы, без отдельной ветки `.is-ios`.
- На чём: реальный аппарат с Android; отдельно проверить устройство с экранными кнопками
  навигации и устройство с жестовой навигацией — панель навигации входит в `--app-bottom-inset`.
- Шаги:
  1. Открыть чат, нажать на поле ввода.
     - **Ожидается:** поле ввода и кнопка отправки остаются видимыми над клавиатурой,
       история сообщений ужимается, а не уезжает под неё.
  2. Закрыть клавиатуру.
     - **Ожидается:** список возвращается на всю высоту, между полем ввода и панелью
       навигации нет лишнего пустого зазора (иначе отступ считается дважды).
  3. Повернуть экран с открытой клавиатурой и обратно.
     - **Ожидается:** отступ пересчитывается, поле ввода остаётся видимым.
  4. Повторить шаги 1–2 на экране входа (`AuthLayout`, поле приватного ключа), в подписи к
     медиа (`MediaPreview`) и в композере AI-чата (`AiComposer`).
     - **Ожидается:** то же поведение, поля не перекрыты.
  5. Открыть модалку с полем ввода (она использует `.safe-all`).
     - **Ожидается:** диалог центрируется в видимой части, поле не перекрыто.
  6. Проверить iOS: поведение клавиатуры не изменилось. Там `--app-bottom-inset` равен высоте
     клавиатуры (`useIOSKeyboardCssVar`), то есть ровно тому, что раньше давало
     `--keyboardheight` в правиле `.is-ios .safe-bottom`.
- Известный остаток: bottom sheet (`.pb-safe`) и телепортированные оверлеи без `.safe-*`
  клавиатуру по-прежнему не учитывают — это было и до правки, отдельной задачей.
- Статус: ☐ шаг 1 (чат и подпись к фото) проверен 2026-09-29 на Samsung SM-A528B — запись «Поле ввода над
  клавиатурой на Android (регрессия `fb0e6650`)» в «Проверено»; шаги 2–6 (жестовая навигация, поворот, вход,
  AI-чат, модалка, iOS) не проверены

### Разговор переживает завершение предыдущего звонка
- Коммит: `00ddc636`
- Почему нужен человек: проверяется гонка жизненного цикла сервиса — ОС решает,
  когда выполнить отложенный `onDestroy`. Воспроизводится только на реальном
  планировщике, и охотнее на прошивках, которые тормозят завершение сервисов.
- На чём: реальный аппарат, желательно Xiaomi / HONOR / realme.
- Шаги:
  1. Завершить звонок и **сразу** (в течение секунды-двух) начать новый.
  2. Второй звонок обязан соединиться и сохранить звук — старый экземпляр сервиса
     не должен сбросить аудиорежим и закрыть соединения нового.
  3. Повторить 5–10 раз: гонка не срабатывает каждый раз.
- Измерено 2026-09-10 на Samsung SM-A528B ↔ веб TEST1, Wi-Fi, сборка
  `01fedeed` (`scratchpad/run-redial.sh`, логи `scratchpad/runs/redial-*`,
  `redial2-*`): две серии по 10 циклов «Samsung кладёт трубку с экрана звонка и
  сразу набирает снова». Новый `launchCallUI` шёл через 1,6–2,2 с после
  `endCall` предыдущего звонка; исключение — набор после несоединившегося
  цикла, там скрипт сам ждал 5 с. Соединились 10 из 10 во второй серии и 9 из
  10 в первой. В каждом соединившемся звук шёл в обе стороны: через 7 с после
  соединения у телефона 18–23 КБ входящего звука при `totalAudioEnergy`
  1,6–2,3, у веба входящий поток 2,9–3,9 КБ/с с ненулевой энергией. Через 30 с
  после каждой серии — `MODE_NORMAL`.
  Несоединившийся цикл 4 первой серии — не эта гонка. На телефоне invite ушёл
  через 3,3 с после `endCall`, Telecom перевёл звонок в DIALING, и до нашего
  отбоя через 48 с других `endCall` не было. Сервер держал hangup прошлого
  звонка 12,7 с и invite 9,3 с, а у веба `handleIncomingCall` так и не
  появился. Почему — узкий фильтр лога веба тогда не сохранил, строк SDK в нём
  не было. Во второй серии фильтр расширен; задержка сервера повторилась
  слабее (5,1 с на hangup, 2,0 с на invite), и звонок соединился за 13 с.
  **Чего это не доказывает:** строк `ACTION_STOP for start generation … ignored`
  и `… on a superseded instance` ноль в обеих сериях. Отложенный `onDestroy`
  старого экземпляра на Samsung ни разу не наложился на новый звонок, то есть
  сама гонка не сработала. Нужен Xiaomi / HONOR / realme.
- Измерено 2026-09-21 на Samsung SM-A528B (`scratchpad/run-outredial.sh` + `web/answer-loop.mjs`: телефон кладёт
  трубку и через ~1 с набирает снова, веб отвечает сам):
  - `outredial1`, без вмешательства, 5 циклов: 5 из 5 соединились, экран звонка на месте, строк защиты нет.
  - `outredial2`, `dismissCallUI` прошлого звонка задержан на 5 с по CDP (обёртка `Capacitor.nativePromise`, снята
    после прогона), то есть finalize прошлого звонка переживает следующий набор: в каждом из 4 перезвонов
    `[call-service] previous call still finalizing after 2000 ms — dialling anyway`, затем `launchCallUI`, а через 2 с
    поздние шаги прошлого звонка — `dismissCallUI … screen left up`, `ACTION_STOP for start generation 6 ignored`,
    `closeAllPeerConnections … skipped`. 5 из 5 соединились, через 5 с сверху `CallActivity`, звук у веба в обе
    стороны, после серии `MODE_NORMAL`.
  **Что остаётся:** отложенный ОС `onDestroy` старого экземпляра сервиса (`media release from onDestroy skipped`) на
  Samsung не возникает и внедрить его снаружи нельзя — для него по-прежнему нужен Xiaomi / HONOR / realme.
- Статус: ☐ логика защиты проверена на Samsung с внедрённой гонкой 2026-09-21; отложенный `onDestroy` ждёт другого
  аппарата
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — серия 10 голосовых звонков веб TEST1 → Samsung TEST2 (плюс 12 звонков в прогонах fzweb/fz9): все соединились за 13,6–20,7 с, после каждого `dumpsys audio` = MODE_NORMAL, в Telecom нет живых Connection, микрофон свободен (`.bench/runs/rel/s*-gate.log`).

### Пустые каналы уведомлений не возвращаются после обновления
- Коммит: `fb0e6650`
- Почему нужен человек: проверяется путь обновления поверх установки, где старые
  каналы уже созданы. Чистая установка этот сценарий не воспроизводит.
- На чём: аппарат или эмулятор со **старой** сборкой, поверх которой ставится новая.
- Шаги:
  1. Поставить старую сборку, запустить, дойти до чата — каналы `messages` и
     `calls` появятся.
  2. Обновиться на новую сборку, запустить, свернуть, запустить снова.
  3. Настройки → Приложения → Forta Chat → Уведомления: пустых каналов быть не
     должно.
  4. Позвонить на этот аппарат — входящий обязан звонить, канал
     `incoming_call_v2` не затронут.
- Измерено 2026-09-10 на Samsung SM-A528B, после установки сегодняшней сборки
  поверх предыдущих: `dumpsys notification` знает у `com.forta.chat` ровно два
  канала — `active_call` («Активный звонок», importance 2) и `incoming_calls`
  («Входящие звонки», importance 4). Ни `messages`, ни `calls` — легаси-идшники
  из `LEGACY_*_CHANNEL_IDS` — на аппарате не заведены, пустых каналов нет.
  Входящий звонок в том же прогоне звонил.
  **Чего это не доказывает:** `messages_v2` и `incoming_call_v2` создаёт
  FCM-сервис, а на sideload-сборке пуша нет (`google-services.json`
  отсутствует), поэтому именно путь «v1.x создал `calls` → новая сборка его
  удалила» тут не воспроизводится. Нужна пара «release-сборка v1.x → release из
  CI».
- Статус: ☐ не проверено

### Переключатель движка WebRTC меняет поведение
- Коммит: `d0261dc2`
- Почему нужен человек: смысл переключателя — сравнить два движка на конкретном
  проблемном аппарате. На эмуляторе сравнивать нечего.
- На чём: аппарат, на котором воспроизводится жалоба на звук.
- Шаги:
  1. Настройки → раздел звонков → переключить движок на WebView.
  2. Позвонить, оценить звук.
  3. Вернуть нативный, позвонить снова.
  4. Отправить отчёт о проблеме — выбранный движок должен попасть в диагностику.
- Статус: ☐ не проверено

### Таймлайн аудио доезжает в реальном отчёте
- Коммит: `e8b1954c`
- Почему нужен человек: проверяется сквозной путь до задачи в трекере, а не только
  формирование строки.
- На чём: любой аппарат или эмулятор с настроенной отправкой отчётов.
- Шаги:
  1. Позвонить, завершить звонок.
  2. Отправить отчёт о проблеме.
  3. В созданной задаче найти секцию с таймлайном аудио и убедиться, что события
     режима и маршрутизации записаны.
- Статус: ☐ не проверено
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-08 — настоящий отчёт из CI-сборки: greenShirtMystery/forta-bugs#1441. Раздел «Audio timeline» есть и описывает последний звонок: `start voice`, `MODE_IN_COMMUNICATION`, `route telecom EARPIECE`, отбой `force_stop teardown DISCONNECT` на 36 856 мс.

### Факты ICE и Tor в отчёте
- Коммит: e9ec3f09
- Почему нужен человек: тесты доказывают счётчики, предупреждение,
  провайдера и строки отчёта. Не доказано: что на реальной сети
  (Samsung на сотовой) relay-кандидаты действительно собираются и отчёт
  с аппарата доходит с этими строками (отчёты уходят только из CI-сборки
  с токеном), и что homeserver вообще отдаёт TURN — это `curl` к
  `/voip/turnServer` у владельца.
- На чём: Samsung на сотовой ↔ Pixel на Wi-Fi, CI-сборка. Шаги — F30 в
  `docs/call-fix-checklist.md`.
- Шаги:
  1. 30 с разговора, отчёт с Samsung: строки `ICE candidates` и
     `ICE result` в разделе Call diagnostics.
  2. Tor включён: тост при наборе и при ответе; строка `Tor` в отчёте.
  3. `curl … /voip/turnServer`: есть ли `turns:` на 443/tcp.
- Измерено 2026-09-10, шаг 3 — без `curl`, по конфигурации живого звонка у
  веба (`pc.getConfiguration().iceServers`; учётные данные отброшены до
  записи, лог `scratchpad/runs/fx-out-web.jsonl`). STUN зашит в
  `matrix-js-sdk-bastyon` (`checkTurnServers`: случайные `relayN.expressturn.com`
  плюс metered, twilio, cloudflare), TURN приходит от homeserver через
  `/voip/turnServer` (`res.uris`):
  ```
  turn:relay18.expressturn.com:3478?transport=udp
  turn:relay2.expressturn.com:3478?transport=tcp
  ```
  **`turns:` нет, TURN на 443/tcp нет** — в сети, где открыт только 443,
  relay-кандидатов не соберётся. Выборка одна: набор может меняться от ответа
  к ответу. Сам relay рабочий: в звонке 15:24 UTC (`fx3-out-web.jsonl`) пара
  у веба сошлась как `srflx/relay` — телефон говорил через TURN. Шаги 1–2
  (отчёт с CI-сборки, тост Tor) по-прежнему открыты.
- Измерено 2026-09-10, половина шага 2: Samsung, Tor «Всегда» через Snowflake,
  исходящий звонок вебу (лог `scratchpad/runs/tor-file-events.log`, скрипт
  `scratchpad/run-tor3.sh`). `Toast.vue` закрывается сам через 3 с, поэтому
  тост ловил `MutationObserver` на `[role=status]`, а не опрос текста. Тост
  появился через 1,2 с после набора, но по-английски — «Calls don't go through
  Tor: the other party can see your IP address.» — при русском интерфейсе.
  Причина: `tRaw` читал только сохранённую локаль и без неё отвечал
  по-английски, а стор локали берёт русский из языка устройства и ничего не
  сохраняет. Именно так на телефоне, где язык вручную не выбирали. Исправлено в
  `7416cdc3`, тесты в `tRaw.test.ts`; русский тост на аппарате после фикса не
  перепроверен. Тост при ответе и строка `Tor` в отчёте не проверены.
- Измерено 2026-09-15 без владельца, шаг 2 без отчёта: Samsung SM-A528B ↔ веб TEST1, сборка
  `822c9220`, Wi-Fi. Скрипт `scratchpad/run-tor-toast.sh`, логи `scratchpad/runs/tor-toast1-*`.
  Tor «Всегда» через Snowflake поднялся за 138 с. `MutationObserver` на `[role=status]` сохранял
  только тексты со словом «Tor».
  - Набор: через 1,8 с после нажатия «Голосовой звонок» появился тост «Звонки идут мимо Tor:
    собеседник может видеть ваш IP-адрес.» — по-русски, починка `7416cdc3` на аппарате работает.
    Звонок соединился через 3 с.
  - Ответ: веб позвонил, на рингере нажато «Принять». Тот же русский тост пришёл через 0,3 с после
    `onAnswer`, соединение — через 2 с.
  - Строка `Tor` в отчёте не проверена: отчёт сразу публикуется, без согласия владельца его не
    отправляем.
- Статус: ☐ шаг 2 — тосты при наборе и ответе прошли на Samsung 2026-09-15, строка `Tor` в отчёте
  не проверена; шаг 3 — `turns:` на 443 нет (2026-09-10, по конфигурации звонка у веба); шаг 1
  ждёт отчёта с CI-сборки
- Статус: ◐ релиз dbf8c20 (тест 1.13.9) 2026-10-08 — шаг 1: в #1441 строка `ICE candidates | relay=0 host=1 srflx=0 (TURN servers: ?)` есть. Шаг 2 не пройден: при Tor «Всегда» отчёт дважды не отправился («Не удалось отправить», токен действителен — проверено GET к репозиторию, HTTP 200), после выключения Tor ушёл сразу; поэтому строка `Tor during calls` в отчёте только `off`. Открыто: отчёты о багах не уходят при включённом Tor.

### Full-screen intent и качелька громкости
- Коммит: 1adc0949
- Почему нужен человек: contract-тест доказывает `STREAM_RING` и гейт
  API 34, vitest — баннер, composable и поле отчёта. Не доказано: что
  системный экран действительно открывается и что после включения
  разрешения экран входящего снова поднимается на заблокированном
  аппарате; что качелька во время ринга реально глушит рингтон (нужен
  аппарат с Android 14+; эмуляторного прогона не было).
- На чём: Pixel (Android 14+) и Samsung, обе сборки. Шаги — F31 в
  `docs/call-fix-checklist.md`.
- Шаги:
  1. Выключить «Полноэкранные уведомления» для Forta Chat, открыть
     Настройки → Уведомления: баннер и кнопка → системный экран; включить
     → баннер исчезает.
  2. Отчёт из приложения при выключенном разрешении: строка
     `Full-screen intent | REVOKED`.
  3. Во время ринга нажать «громкость −» или «громкость +».
     **Ожидается:** рингтон и вибрация замолкают сразу, экран входящего и
     обратный отсчёт остаются, звонок без ответа завершается по сроку (30 с).
     Уровень громкости звонка при этом не меняется: пока звонок в Telecom
     звонит, система отдаёт качельку на `silenceRinger`, как штатная
     звонилка.
- Измерено 2026-09-10 на Samsung SM-A528B (Android 14), сборка `f83b30e7` с
  FCM, звонящий — веб TEST1. Логи и скриншоты `scratchpad/runs/volrock1-*`,
  `scratchpad/runs/fsi-*`; скрипт `scratchpad/run-volume-rocker.sh`.
  - **Шаг 1 провален: пока экран «Уведомления» открыт, баннер не следует за
    разрешением.** Кнопка открывает системный экран
    (`com.android.settings/.Settings$AppManageFullScreenIntentsActivity`), но
    статус читается только при монтировании (`onMounted` →
    `detectFullScreenIntent` в `NotificationSettings.vue`), а возврат из
    системного экрана его не перечитывает. Время UTC, скрипт
    `scratchpad/run-fsi-retest.sh`, скриншоты `scratchpad/runs/fsiretest-*.png`:
    ```
    20:59:23Z владелец выключил разрешение (appops deny)
    21:00:59Z вернулся в приложение: {"view":true,"banner":false,"status":{"allowed":false,"manageable":true}}
    21:01:05Z «Уведомления» открыты заново: {"view":true,"banner":true,"status":{"allowed":false,"manageable":true}}
    21:01:06Z «Разрешить полноэкранные уведомления» → системный экран
    21:01:39Z владелец включил разрешение (appops allow)
    21:01:58Z вернулся в приложение: {"view":true,"banner":true,"status":{"allowed":true,"manageable":true}}
    21:02:07Z через 9 с: {"view":true,"banner":true,"status":{"allowed":true,"manageable":true}}
    ```
    - Проба читает DOM (`[data-testid="fsi-banner"]`) через CDP и тут же
      спрашивает плагин (`PushData.getFullScreenIntentStatus()`).
    - Ошибка в обе стороны: после выключения баннера нет, после включения он
      висит с текстом «Android отключил полноэкранные уведомления». Верное
      состояние появляется только при повторном открытии экрана.
    - `openFullScreenIntentSettings()` резолвится сразу после `startActivity`;
      при возврате в логе `Capacitor/AppPlugin: No listeners found for event
      resume`.
    - Первая попытка (20:43Z) не засчитана: владелец нажал «Назад» в
      приложении через 0,7 с после возврата, и экран закрылся до пробы.
    - Починка — отдельным шагом, отложена владельцем (стадия 7) вместе с
      шагом 3: перечитывать статус, когда приложение снова становится активным.
  - Шаг 2 не проверялся: отчёт из приложения сразу публикуется issue на
    GitHub, и владелец решил его не отправлять. С плагина снято значение, из
    которого строится строка: при выключенном разрешении
    `getFullScreenIntentStatus` → `{"allowed":false,"manageable":true}`.
  - **Шаг 3 провален: во время ринга качелька не меняет громкость и не глушит
    рингтон.** Приложение открыто, экран не заблокирован, разрешение выдано;
    сверху `IncomingCallActivity` (поверх него heads-up «Входящий вызов»),
    `STREAM_RING` = 7.
    ```
    23:48:56.498 I/WindowManager: interceptKeyBeforeQueueing: VOLUME key-down while ringing: Silence ringer!
    23:48:56.521 I/Telecom: Call: Send silence to connection service for call [Call id=TC@169, state=RINGING, tpac=ComponentInfo{com.forta.chat/com.forta.chat.plugins.calls.CallConnectionService}, …]
    23:48:56.523 I/TelecomFramework: CallConnectionService: silence TC@169_1
    23:48:56.570 D/AS.AudioService: adjustSuggestedStreamVolume() stream=2, flags=4116, caller=android, volControlStream=-1, userSelect=false
    23:48:56.579 D/AS.AudioService: adjustStreamVolume() stream=0, dir=0, flags=4116, caller=android
    23:48:56.601 D/vol.VolumeDialogControl: onVolumeChangedW stream = 0, flags = 4112, lastAudibleStreamVolume = 8, changed = false, showUI = false, dualAudio = false
    23:49:06.305 I/WindowManager: interceptKeyBeforeQueueing: VOLUME key-down while ringing: Silence ringer!
    ```
    - Пока наш self-managed звонок в Telecom в состоянии RINGING, система
      забирает нажатие качельки раньше окна и вызывает `silenceRinger`. До
      `AudioService` доходит только отпускание клавиши — с `dir=0`, поэтому
      `volumeControlStream = STREAM_RING` из `1adc0949` громкость не меняет.
    - Telecom передаёт `silence` в `CallConnectionService`, но `CallConnection`
      не переопределяет `onSilence()`, и рингтон играет дальше: до отбоя в
      23:49:09 в логе нет ни одного `IncomingRinger: stop`.
    - «Громкость −» (23:48:56) и «громкость +» (23:49:06) не сдвинули ни один
      поток: `STREAM_RING` 7 → 7 → 7, панель громкости не появилась. На слух
      не проверено: владелец не слушал.
    - Для звонка, зарегистрированного в Telecom, ожидание шага невыполнимо:
      платформа отдаёт качельку на `silenceRinger`, как в штатной звонилке.
      Починка — отдельным шагом, отложена владельцем (стадия 7): `onSilence()`
      глушит рингтон и вибрацию, не снимая 30-секундный срок рингера
      (`IncomingRinger.stop` снимает и его); ожидание шага 3 переписать.
- Починка шага 1 — `be63a993`, 2026-09-11. Экран «Уведомления» перечитывает
  разрешение, когда приложение снова становится активным (`appStateChange` в
  `NotificationSettings.vue`; подписка снимается при закрытии экрана).
  Перепроверка — `scratchpad/run-fsi-retest.sh` на APK с починкой: после
  возврата из системного экрана баннер следует за разрешением в обе стороны
  без повторного открытия «Уведомлений».
- Починка шага 3 — `66a5afbc`, 2026-09-11. `CallConnection.onSilence()` вызывает
  `IncomingRinger.silence()`: тот глушит рингтон и вибрацию и больше ничего не
  трогает — экран рингера, его 30-секундный срок и 45-секундный backstop
  соединения остаются. Если рингер того же звонка поднимут повторно (тап по
  уведомлению), заглушённый звонок не зазвонит снова. Перепроверка —
  `scratchpad/run-volume-rocker.sh` на APK с починкой: сразу после
  `Silence ringer!` в логе `CallConnection: onSilence` и
  `IncomingRinger: silence callId=…`, экран входящего на месте до отбоя.
  Прогнать дважды: при открытом приложении и при свёрнутом. На push-пути
  уведомление канала `incoming_call_v2` само один раз проигрывает рингтон
  (звук канала, `TYPE_RINGTONE`), и `onSilence` его не останавливает. Если
  после нажатия звук продолжается до конца мелодии — это он, отдельная
  задача.
- Перепроверено 2026-09-14 (UTC) на Samsung SM-A528B (Android 14), сборка `044f25f5`
  с FCM, звонящий — веб TEST1; разрешение переключал владелец.
  - **Шаг 1 прошёл** (`be63a993`; `scratchpad/run-fsi-retest.sh`, события
    `scratchpad/runs/fsiretest-events.log`, скриншоты `fsiretest-*.png`). Баннер
    следует за разрешением в обе стороны сразу после возврата, без повторного
    открытия «Уведомлений»:
    ```
    17:59:20Z «Уведомления» открыты: {"view":true,"banner":false,"status":{"allowed":true,"manageable":true}}
    17:59:44Z владелец выключил разрешение (appops deny) и вернулся в приложение
    17:59:44Z проба: {"view":true,"banner":true,"status":{"allowed":false,"manageable":true}}
    17:59:50Z «Разрешить полноэкранные уведомления» → системный экран
    17:59:57Z владелец включил разрешение (appops allow)
    18:00:00Z вернулся, проба: {"view":true,"banner":false,"status":{"allowed":true,"manageable":true}}
    18:00:08Z через 8 с: {"view":true,"banner":false,"status":{"allowed":true,"manageable":true}}
    ```
    Когда баннер уходит, на его место поднимается блок «Не слышно уведомлений?»
    с такой же жёлтой рамкой и синей кнопкой. Владелец сначала принял его за
    баннер; по снимку экрана это другой блок с другим текстом.
  - **Шаг 3 прошёл** при открытом приложении (`66a5afbc`, `volrock2`) и при
    свёрнутом (`volrock3`: звонок пришёл пушем, на экране были и полноэкранный
    рингер, и плашка сверху). Скрипт `scratchpad/run-volume-rocker.sh`, время по
    часам телефона (`volrock3`):
    ```
    23:37:45.298 I/WindowManager: interceptKeyBeforeQueueing: VOLUME key-down while ringing: Silence ringer!
    23:37:45.300 D/CallConnection: onSilence: callId=1789418260568RAXRVSPxXbUExMll
    23:37:45.320 D/IncomingRinger: silence callId=1789418260568RAXRVSPxXbUExMll (deadline kept)
    ```
    - Владелец в обоих прогонах слышал, что рингтон замолчал сразу; при
      свёрнутом — «даже раньше, чем полностью исчезла плашка». Звук канала
      `incoming_call_v2` после нажатия не доигрывал.
    - `STREAM_RING` до и после нажатия 15. Через 5 с после нажатия экран
      входящего и отсчёт на месте.
    - При открытом приложении звонок закрылся по сроку рингера: `no answer in
      30s … auto-rejecting` через 30 с после `arm`. При свёрнутом — отбоем веба
      (`Dismissing incoming call screen (remote hangup)`).
  - Шаг 2 не перепроверялся: отчёт из приложения сразу публикует issue.
- Измерено 2026-09-17 без владельца, Pixel-половина шага 3 (`ee6e99a3`, два звонка).
  Samsung SM-A528B (Android 14) звонит на Pixel 9 (Android 17), оба по Wi-Fi, APK `ee6e99a3`. Скрипт
  `scratchpad/run-pixel-shade.sh`, логи `scratchpad/runs/pshade0-*` и `pshade1-*`. Время по часам Pixel (они на 1,2 с
  впереди Samsung).
  - Шаг 3 прошёл, 2 из 2. «Громкость −» (`adb input keyevent KEYCODE_VOLUME_DOWN`) через 4–6 с после начала ринга:
    `IncomingRinger: silence callId=… (deadline kept)`, вибрация отменена через 2–3 мс (история `vibrator_manager`:
    `cancelled_by_user`, конец в 19:02:25.110 и 19:06:23.031). Экран входящего остался сверху, режим `MODE_RINGTONE`.
    Звонок без ответа закончился на 30-й секунде ринга — `no answer in 30s … auto-rejecting`, `endCall reason=REJECT`.
    Через 30 с на обоих `MODE_NORMAL`.
  - Громкость звонка после двух нажатий — 5 из 7 (`STREAM_RING streamVolume:5`); значение до прогона не снималось.
- Измерено 2026-09-17 с владельцем, Pixel-половина шагов 1–2. Pixel 9 (Android 17), APK `ee6e99a3`. Скрипт
  `scratchpad/run-pixel-fsi.sh`, лог `scratchpad/runs/pfsi1-*`, скриншоты `pfsi1-*.png`.
  - Шаг 1 прошёл в обе стороны, без повторного открытия «Notifications».
    - Владелец выключил разрешение на системном экране и вернулся «Назад»: баннер есть с первой проверки после
      возврата, плагин — `{"allowed":false,"manageable":true}`.
    - Кнопка баннера (`fsi-open`) открыла системный экран
      (`com.android.settings/.spa.SpaActivity`). Владелец включил разрешение и вернулся: баннера нет с первой проверки,
      `{"allowed":true}`.
  - Шаг 2 — без отправки отчёта. При выключенном разрешении плагин вернул `{"allowed":false,"manageable":true}`; из
    этого значения отчёт строит строку `| Full-screen intent | REVOKED |` (`collect-call-diagnostics.ts`, формат строки —
    `bug-report-sender.test.ts`).
- Статус: ☐ Pixel: шаги 1–3 прошли 2026-09-17; Samsung: шаги 1 и 3 прошли 2026-09-14, шаг 2 не проверен
- Статус: ◐ релиз dbf8c20 (тест 1.13.9) 2026-10-08 — строка `Full-screen intent | allowed` в #1441 есть; вариант `REVOKED` не проверен: для него нужно отозвать разрешение в системных настройках, стенд это не трогал.

### Electron: Tor в режиме «Всегда» после неудачного старта, отмена загрузок через Tor
- Коммит: (коммит с `electron/tor/transports.test.ts` и `fetch-handler.test.ts`)
- Почему нужен человек: тесты гоняют `transports.cjs`, `fetch-handler.cjs` и `receiver.js` с
  подставным Tor и каналами. Настоящий процесс tor не запускают. Не проверяют и главное: передаёт
  ли Chromium в Service Worker отмену fetch со страницы (`request.signal` и `cancel()` тела ответа).
- На чём: собранный Electron (Windows или macOS), сеть с доступом к GitHub (первое скачивание tor).
- Шаги:
  1. Настройки → Сеть → «Всегда», дождаться «Подключено». Отключить сеть до 100 % при первом
     скачивании (или переименовать `userData/tor/tor[.exe]`, чтобы старт упал), затем вернуть сеть
     и включить Tor снова.
     - **Ожидается:** после подключения сообщения и аватары грузятся. Раньше до перезапуска приложения
       все запросы падали с `Failed to fetch`.
  2. При «Подключено» в режиме «Всегда» перезапустить приложение и сразу открыть чат.
     - **Ожидается:** первые запросы не висят по 60 с.
  3. В режиме «Всегда» начать скачивание большого вложения (видео ≥ 50 MB) и закрыть его или
     уйти из чата. В DevTools main-процесса (`--inspect`) или в мониторе сети процесса.
     - **Ожидается:** трафик прекращается через секунды. Раньше файл докачивался до конца.
  4. В режиме «Всегда» выключить Wi-Fi посреди скачивания большого файла.
     - **Ожидается:** скачивание падает с ошибкой, окна «A JavaScript error occurred in the main
       process» нет.
  5. Режим «Авто», хост, у которого первый прямой запрос падает по таймауту (заблокировать
     `api.bastyon.com` в hosts на 0.0.0.0 после старта).
     - **Ожидается:** следующие запросы к нему идут через Tor (щит показывает Tor-трафик), без
       30-минутного ожидания.
- Статус: ☐ не проверено

### Медиа и голосовые не висят часами после смены сети
- Коммит: (коммит с `src/entities/matrix/model/send-transport.ts`)
- Почему нужен человек: зависший PUT отправки события возникает на «полуоткрытом» сокете при
  переключении Wi‑Fi ↔ мобильная сеть; unit-тесты проверяют таймаут, повтор по txnId и повторное
  использование загрузки на моках, но не реальный сетевой стек WebView.
- На чём: реальный Android-аппарат с Wi‑Fi и мобильной сетью.
- Шаги:
  1. Отправить в чат фото, сразу за ним голосовое; в момент, когда фото дошло до 100 %,
     выключить Wi‑Fi (телефон переходит на мобильную сеть).
     - **Ожидается:** не позже чем через ~1 мин фото уходит (без повторной загрузки с 0 %),
       за ним голосовое. Раньше оба висели с часиками и 0 % до перезапуска.
  2. Повторить, но вместо переключения включить режим полёта на 30 с и выключить.
     - **Ожидается:** после возврата сети оба сообщения уходят; в logcat нет
       `addPendingEvent called on an event with known txnId`.
  3. Пока в чате A сообщение висит без сети, отправить текст в чат B после возврата сети.
     - **Ожидается:** чат B не ждёт чат A.
- Статус: ☐ не проверено

---

## Проверено

### Lazy-loading участников, фаза I: код при `lazyLoadMembers: false`
- Коммит: 5ff01d6d
- Почему нужен человек: тесты проверяют загрузку участников на моках с выключенным и
  включённым флагом и одну пачку ключей; что при `false` реальный SDK не шлёт `/members`,
  а `getuserprofile` уходит пачками на большом аккаунте, видно только в Network.
  План: `docs/plans/2026-10-03-initial-sync-lazy-members.md`, контрольная точка перед фазой II.
- На чём: веб (Chrome) на аккаунте с тысячами чатов; Android (реальный аппарат) для пушей.
- Шаги:
  1. В DevTools → Network фильтр `/members`. Пройти: старт, скролл списка, открытие нескольких
     чатов, отправка в 1:1 и в группу, исходящий звонок, удаление чата, открытие «Информация»
     группы, офлайн → онлайн.
     - **Ожидается:** ни одного запроса `/members` за всю сессию.
  2. Logpoint в `public/js/lib/client/sdk.js` перед `queue[key].a.push({`:
     `console.trace('[enqueue]', key, load.length, load.join(','))`. Перезагрузить, подождать
     ~40 с, проскроллить список, уйти в офлайн и вернуться.
     - **Ожидается:** записи `userInfoLight` с десятками адресов, а не поток записей с одним.
  3. Превью в списке расшифровываются, имена и аватары на месте, заблокированные пользователи
     скрыты. Отправка в 1:1 и группу — собеседник читает. Звонок соединяется. Удаление чата
     удаляет его и у собеседника.
  4. Android: пуш при выгруженном приложении (WebView не запущен).
     - **Ожидается:** в заголовке имя собеседника или группы, не `#<хэш>` и не Matrix ID.
- Статус: ☑ проверено 2026-10-03 владельцем. Заодно замер: первый `/sync` 20–22 МБ, обрывается
  по 504 примерно через 60 с (прокси).

### Экран звонка, открытый из уведомления, показывает звонок, а не пустой шаблон
- Коммит: см. `git log -1 -- android/app/src/main/java/com/forta/chat/plugins/calls/CallForegroundService.kt`
- Почему нужен человек: уведомление и Activity — только на устройстве. Нажатие на уведомление о текущем звонке после
  закрытия экрана звонка создавало `CallActivity` без extras: «Unknown», видеозвонок (запрос камеры на голосовом) и
  «Соединение…» до конца звонка. Теперь в intent идут имя, тип и id звонка, а экран узнаёт о соединении из
  `CallActivity.mediaConnected`.
- Статус: ☑ проверено 2026-10-04 на Samsung (звонок из дев-сборки TEST3): до — «Соединение…» при идущем звонке;
  после — имя test23438111, голосовой, идёт таймер. Остаток: таймер считает от открытия экрана, не от начала звонка.

### Звук собеседника не пропадает после сворачивания окна звонка (веб, iOS, Electron)
- Коммит: см. `git log -1 -- src/features/video-calls/ui/CallWindow.vue`
- Почему нужен человек: воспроизведение медиа — в настоящем браузере. Скрытый `<video>` со звуком собеседника лежал
  внутри `v-if="show"`: свернул звонок — элемент удалён; развернул — новый без потока.
- На чём: дев-сборка, TEST3 (Chrome headless, `.bench/web/call-minimize.mjs`) звонит Samsung (TEST2), ответ с экрана
  блокировки; сворачивание и разворачивание через `callStore.minimized`.
- Статус: ☑ проверено 2026-10-04. Старый код: свернуто — элемента нет; развернуто — `hasStream:false, paused:true`.
  С правкой: в обоих состояниях элемент в DOM, поток привязан (1 аудиодорожка), не на паузе.

### «Завершить» в уведомлении о звонке завершает звонок у собеседника
- Коммит: см. `git log -1 -- android/app/src/main/java/com/forta/chat/plugins/calls/CallForegroundService.kt`
- Почему нужен человек: действие уведомления — системный UI. Раньше `ACTION_HANGUP` закрывал экран звонка и
  останавливал сервис, но JS не узнавал: `m.call.hangup` не уходил, собеседник оставался в тихом звонке. Теперь
  действие идёт тем же путём, что кнопка на экране звонка (`onNativeHangup`).
- На чём: Samsung SM-A528B, звонок из дев-сборки TEST3 (`call-out-dev.mjs`, держит 150 с).
- Статус: ☑ проверено 2026-10-04: нажатие «Завершить» в развёрнутом уведомлении в 17:21:56 — у звонящего `ended`
  в 17:21:57.

### Экран блокировки не снимается чужим запуском и возвращается после звонка
- Коммит: см. `git log -1 -- android/app/src/main/java/com/forta/chat/KeyguardLiftGate.kt`
- Почему нужен человек: экран блокировки и окна поверх него — только на устройстве с PIN. `MainActivity`
  экспортирована и показывалась поверх блокировки по одному лишь extra `push_call_accept`; флаги не снимались
  никогда. Теперь снять блокировку можно только сразу после «Принять» в `IncomingCallActivity` (одноразовая
  отметка `KeyguardLiftGate` в процессе), флаги снимаются в `onStop`.
- На чём: Samsung SM-A528B с PIN, звонок из дев-сборки TEST3 (`.bench/web/call-out-dev.mjs`), чат TEST3 ↔ TEST2.
- Статус: ☑ проверено 2026-10-04. До: `am start -n com.forta.chat/.MainActivity --ez push_call_accept true` при
  `deviceLocked=1` — список чатов поверх блокировки, и снова после гашения и включения экрана. После: та же команда —
  экран блокировки (`mKeyguardOccluded=false`, в логе «keyguard left in place»). Ответ с экрана блокировки:
  `MainActivity` → через 2 с экран звонка, у звонящего `connected`; после отбоя — экран блокировки, не чаты.

### Поле ввода над клавиатурой на Android (регрессия `fb0e6650`)
- Коммит: исправление upstream `de40a1c0` (pocketnetteam/forta.chat#252, CSS: `.safe-bottom` берёт
  `--app-bottom-inset`); собственная правка `9b140e0f` (отступ окна в `MainActivity`) отменена при слиянии,
  иначе поле поднималось бы дважды.
- Почему нужен человек: раскладка с клавиатурой. Причина регрессии: `fb0e6650` удалил
  `@capacitor-community/safe-area`, нативная часть которого отступала окно на высоту клавиатуры
  (edge-to-edge, `adjustResize` не работает).
- На чём: Samsung SM-A528B, клавиатура 306 CSS px; базовая сборка 66ae28ce — отдельный пакет `.baseline`.
- Статус: ☑ проверено 2026-09-29. Базовая: окно 446, поле над клавиатурой; ветка до исправления: поле ввода
  748–792 под клавиатурой; после слияния с upstream: окно 800, поле ввода 394–438 и подпись к фото 394–434 над
  клавиатурой (верх клавиатуры 446), без клавиатуры 700–744 / 740.

### Меню сообщения открывается целиком после закрытия свайпом
- Коммит: см. `git log -1 -- src/shared/ui/bottom-sheet/BottomSheet.vue`
- Почему нужен человек: жесты перетаскивания листа — только на телефоне. `BottomSheet` после закрытия свайпом не
  сбрасывал смещение, а инлайн-`transform` перекрывает анимацию входа: следующее меню открывалось сдвинутым вниз
  («будто не до конца»). Ошибка с марта, в базовой сборке файл тот же. Заодно: `touchcancel` возвращает лист,
  лист не тянется, пока его список прокручен.
- На чём: Samsung SM-A528B, чат TEST2 ↔ TEST1, жесты `adb shell input swipe`.
- Статус: ☑ проверено 2026-09-29. До правки: после свайпа вниз меню открылось с `translateY(250.764px)`, видно 174
  из 425 px (скриншот). С правкой: 3 прогона «открыть → свайп вниз → открыть» — всегда `translateY(0px)`, лист
  целиком; меню карточки звонка при открытой клавиатуре — целиком (136 px); нажатие с прокруткой меню не
  открывает (3/3).

### Переключатель «Входящие звонки» (forta-bugs#1388), iOS
- Коммит: см. `git log -1 -- ios/App/App/VoIPPushCoordinator.swift`
- Почему нужен человек: VoIP-пуш и CallKit — только на iPhone. Выключено: `VoIPPushCoordinator` сообщает звонок
  отдельному `CXProvider` и сразу завершает (как для вышедшего аккаунта), лог `[VoIPPush] incoming calls off:
  ended call`. Сборка для симулятора компилируется.
- На чём: iPhone XR, пуш `apns-voip.mjs` (см. «iOS: VoIP-звонок на вышедший аккаунт…»).
- Шаги: выключить в Настройки → Уведомления, убить Forta, пуш → `incoming calls off: ended call`, телефон не
  звонит; включить → пуш → CallKit звонит.
- Статус: ☑ проверено 2026-09-28 на XR (iOS 17.3.1, Forta открыта, «Фокус» выключен). Включено (01:21:47):
  `CallKit displayed call`. Выключено в настройках (01:23:34): `incoming calls off: ended call` через 84 мс, телефон
  не звонил, приложение не убито. Нативная копия приходит при старте (`PushData setIncomingCallsEnabled` в консоли).
  С включённым «Сном» CallKit отклоняет звонок сам (`error 3`) — это не наше.

### Удаление записи о звонке (forta-bugs#1091)
- Коммит: см. `git log -1 -- src/features/messaging/ui/CallEventCard.vue`
- Почему нужен человек: долгое нажатие на карточке звонка проверяется только на телефоне. У карточки не было меню
  совсем — удалить звонок было нельзя. Теперь долгое нажатие / правый клик открывает меню «Удалить»; удаляются
  все события звонка (`planCallRecordDeletion`), «у всех» — только свои (чужой hangup сервер не даст отозвать), и
  кнопка «у всех» видна, лишь если в звонке есть своё событие. Удалённая карточка больше не рисуется
  (`dedupeCallEvents`).
- На чём: Samsung SM-A528B, TEST2, чат с TEST1 (записи о звонках с веба TEST1).
- Статус: ☑ проверено 2026-09-26 по CDP (экран заблокирован, события — `contextmenu` на карточке): меню из одного
  пункта «Удалить», окно «Удалить звонок» с одной кнопкой «Удалить у меня» (звонок TEST1), после нажатия
  карточек 17 → 16. Первая попытка показала, что удалённая запись оставалась карточкой — исправлено в том же
  коммите. Не проверено руками: долгое нажатие пальцем (не открывает ли оно заодно обратный звонок — покрыто
  тестом `call-record-menu.test.ts`) и «Удалить у всех» для своего звонка.

### Переключатель «Входящие звонки» (forta-bugs#1388), Android
- Коммит: см. `git log -1 -- src/shared/lib/push/incoming-calls-setting.ts`
- Почему нужен человек: пуш FCM и экран входящего живут в нативной части, тестами не покрыты.
  Настройки → Уведомления → «Звонки» → «Входящие звонки». Выключено: Forta не звонит и не отклоняет (Bastyon и
  другие устройства звонят как обычно). JS — `isIncomingCallsEnabled` в `call-service` и `push-service`; нативная
  копия — `IncomingCallsStore` (SharedPreferences), её читает `FortaFirebaseMessagingService`.
- На чём: Samsung SM-A528B (TEST2, экран заблокирован), звонок с веба TEST1 (`.bench/web/call-out.mjs`).
- Статус: ☑ проверено 2026-09-26. Выключено, приложение живо (11:40:31): `Call push dropped: incoming calls are
  off` и `[call-service] incoming call ignored`, экрана входящего нет. Выключено, процесс убит (11:41:18): тот же
  отказ FCM. Включено, процесс убит (11:44:04): `Started IncomingCallActivity`. Значение переживает перезапуск: JS
  при старте отдаёт его нативной части (`setIncomingCallsEnabled` в logcat).

### Прогресс отправки файла без Tor и клиент Matrix вслед за Tor из настроек
- Коммиты: см. `git log -2 -- public/service-worker.js src/app/providers/initializers/tor-matrix-proxy.ts`
- Почему нужен человек: прогресс отправки зависит от движка WebView и service worker'а — в тестах их нет.
  SDK грузит файлы через `fetch` (без прогресса), теперь загрузка с прогрессом идёт через XMLHttpRequest. На
  Android и в Electron service worker перехватывает каждый запрос, и тогда прогресса нет даже у XHR: страница
  спрашивает маршрут Tor и, если загрузка идёт напрямую, помечает URL `forta_direct=1`, а service worker
  статическим маршрутом (Chromium 123+) отдаёт её сети мимо себя. Клиент Matrix раньше узнавал о Tor только при
  старте; теперь `syncMatrixTorProxy` ведёт `setTorProxyUrl` весь сеанс.
- На чём: Samsung SM-A528B, TEST2, чат с TEST1.
- Шаги: без Tor отправить файл 20 МБ → процент на пузыре растёт; включить Tor в настройках → в консоли
  `[TOR] Matrix proxy applied`, файл 1 МБ уходит через Tor (URL без флага); выключить → `Matrix proxy cleared`.
- Статус: ☑ проверено 2026-09-26. Без статического маршрута (только пропуск в `onFetch`) событий прогресса не было
  ни одного; с ним пузырь 5 → 30 → 50 → 71 → 93 → 100 % за 13 с. Tor поднялся за 35 с: `Matrix proxy applied`,
  файл 1 МБ ушёл через Tor (HTTP 200); выключение — `Matrix proxy cleared`. Старые WebView (< 123) остаются
  при 0 % до конца, как раньше. Веб (дев-сборка, TEST3, без service worker'а): файл 8 МБ, события прогресса
  13 → 100 %, HTTP 200. iOS (XR, 2026-09-28, JS через `pymobiledevice3 webinspector cdp`): файл 15 МБ, пузырь
  13 → 97 % вровень со стором; первая попытка оборвалась на 97 % сетевой ошибкой (XHR status 0), повтор
  `uploadWithRetry` ушёл (HTTP 200); повторный прогон — одна попытка, 76 с, HTTP 200. Фото 4,3 МБ владельца ушло.

### Файлы идут через TorFile и показывают прогресс, когда Tor включили без перезапуска
- Коммит: см. `git log -1 -- android/app/src/main/java/com/forta/chat/plugins/tor/TorPlugin.kt`
- Почему нужен человек: маршрут файла (плагин TorFile или service worker) и прогресс на экране видны только в
  приложении на телефоне с живым Tor. Раньше `TorPlugin.configure` не отдавал порты, `torService.reconfigure` не
  запоминал порт обратного прокси, и Tor, включённый в настройках, никогда не пускал файлы через TorFile — они шли
  через service worker с прогрессом 0 %. Отдельно (тест `message-list-memo.test.ts`) строка сообщения не
  перерисовывалась при смене `uploadProgress`: `v-memo` в `MessageList.vue` перечислял поля вручную.
- На чём: Samsung SM-A528B, аккаунт TEST2, чат с TEST1, Tor «Всегда» без мостов, включён по CDP
  (`tor.setMode("always")`) после старта с «Никогда».
- Шаги: старт без Tor → включить Tor → дождаться подключения → отправить файл 6 МБ → в logcat `TorFile upload`,
  процент на пузыре растёт.
- Статус: ☑ проверено 2026-09-25. До правки `v-memo` (15:45): файл впервые пошёл через TorFile, стор дошёл до 95 %,
  пузырь всё время «0%». После (15:56): Tor подключился за 40 с, пузырь 3 → 9 → … → 95 % вровень со стором,
  файл отправлен к 15:57:32. Попутно: три загрузки 6 МБ в 15:45–15:52 оборвались (HTTP 502 ровно через 120 с —
  таймаут обратного прокси, затем `Broken pipe`), 19.09 такой файл ушёл за 48 с — медленная цепочка Tor. Без Tor
  прогресс остаётся 0 % до конца: SDK грузит через `fetch`, у которого нет прогресса отправки (не брали).

### iOS: VoIP-звонок на вышедший аккаунт сообщается CallKit и сразу завершается
- Коммит: см. `git log -1 -- ios/App/App/VoIPPushCoordinator.swift`
- Почему нужен человек: PushKit-пуш и реакция `callservicesd` проверяются только на iPhone; выход и вход —
  ключом владельца. Выход удаляет пушеры на сервере, но без сети VoIP-пушер остаётся, а VoIP-пуш нельзя
  проигнорировать: iOS убивает приложение и перестаёт доставлять VoIP, если о пуше не сообщили CallKit. Теперь
  JS пишет метку сессии (`PushData.markLoggedOut` / `markSessionActive`, `UserDefaults`), и
  `VoIPPushCoordinator` при метке «вышел» сообщает звонок через отдельный `CXProvider`
  (`SignedOutCallSink`, не в «Недавних») и сразу завершает его.
- На чём: iPhone XR, пуш своим скриптом (`apns-voip.mjs`) — так имитируется пушер, оставшийся после выхода.
- Шаги:
  1. Вход в TEST3, Forta убита, пуш → CallKit звонит (обычный путь не сломан).
  2. Выход, Forta убита, «Фокус» выключен, пуш → в `idevicesyslog` `[VoIPPush] signed out: ended call`, телефон
     не звонит, нет «never posted» / «Killing app».
  3. Снова вход в TEST3, Forta убита, пуш → CallKit звонит.
- Статус: ☑ проверено 2026-09-25. Шаг 1 — 14:17 (`CallKit displayed call`). Шаг 2 — 15:11:58: `signed out:
  ended call` через 65 мс после пуша, телефон не звонил, приложение не убито (при включённом «Фокусе» в 15:01
  CallKit отклонил отчёт с `error 3` — тоже без убийства). Шаг 3 — 15:22:39: после входа `CallKit displayed call`.

### iOS: звук в обе стороны в звонке, принятом на CallKit
- Коммит: см. `git log -1 -- src/shared/lib/native-calls/native-call-bridge.ios.ts`
- Почему нужен человек: слышимость и работу микрофона под CallKit проверяет
  только ухо на реальном iPhone; RTP-счётчики здесь не показатель — в звонках
  4–17 (2026-09-23/24) байты с веба приходили, а слышно не было ничего, и с
  iPhone уходило 0 байт. Причина: аудиосессия, которую CallKit активирует для
  приложения при «Принять», не даёт работать отдельной сессии процесса WebKit
  GPU (он и играет, и пишет звук в WKWebView). Отпускать CallKit **после**
  ответа поздно (звонок 17 — глухо); **до** ответа, т.е. до `getUserMedia`,
  — звук в обе стороны (звонок 19). Отпускание даёт приложению прерывание
  аудиосессии, которое сторож `audio-watchdog` принимал за телефонный звонок и
  вешал трубку (звонок 18) — теперь прерывание в первые 5 с после нашего
  отпускания игнорируется.
- На чём: iPhone XR, iOS 17.3.1; звонок с веба (`call-peer.mjs`, тон с Mac).
- Шаги:
  1. Входящий звонок → «Принять» на CallKit. Ожидается: экран CallKit исчезает
     сразу, разговор продолжается в Forta; собеседника слышно; собеседник
     слышит iPhone (на вебе `aIn` растёт, в консоли `audio: … up` > 0).
  2. Заблокировать экран на 20 с посреди разговора, разблокировать — разговор
     и звук должны сохраниться (CallKit-записи больше нет, приложение держит
     только `audio` background mode).
  3. Свернуть Forta на 20 с посреди разговора, вернуться — то же.
  4. Положить трубку с веба — iPhone завершает разговор; положить трубку с
     iPhone — веб завершает.
- Проверено 2026-09-24: шаг 1 (звонок 19: iPhone → веб 17,6 КБ за 30 с, веб →
  iPhone 46 КБ, владелец слышал Mac, звонок шёл 30 с). Шаг 2 (звонок 20, 60 с):
  iPhone передавал все 60 с, включая блокировку (up 1,8 → 61,8 КБ), владелец
  слышал Mac через блокировку; звонок пережил смену ICE-пары host → relay →
  srflx. Шаг 3 (звонок 21): звук через сворачивание, владелец слышал. Шаг 4:
  отбой с iPhone дошёл до веба < 1 с (`m.call.hangup` → `ended_by_peer`),
  отбой с веба завершал iPhone в звонках 19–20.
- Что считается провалом: в шаге 1 глухо в любую сторону; в шагах 2–3 звук
  пропадает и не возвращается — тогда нужен другой способ держать приложение
  живым без CallKit-записи.
- Известный пробел: при холодном старте (приложение запущено нажатием
  «Принять» на CallKit, ответ идёт через `getPendingAnswer`) слушатель
  `callAccepted` ещё не подключён, и отпускание случится только из
  `startAudioRouting` — после ответа, т.е. поздно. Закрыто: отпускание добавлено
  в `getPendingAnswer` (`1089e068`), холодный старт проверен 24.09 14:08 — звук в
  обе стороны после запуска пушем.
- Статус: ☑ шаги 1–4 и холодный старт проверены 2026-09-24

### iOS: нативные плагины приложения зарегистрированы в Capacitor 8
- Коммит: см. `git log -1 -- ios/App/App/MainViewController.swift`
- Почему нужен человек: регистрация плагинов происходит только в живом
  `CAPBridgeViewController` на устройстве или в симуляторе; тестов на Swift в
  проекте нет. До правки все четыре плагина из таргета App (`IOSCallAudio`,
  `IOSVoIPPush`, `PushData`, `TorFile`) отвечали JS `UNIMPLEMENTED`: Capacitor 8
  регистрирует только классы из `packageClassList` (npm-плагины), а макрос
  `CAP_PLUGIN` сам ничего не регистрирует. Следствия: микрофон ни разу не
  запрашивался у iOS и принятый на CallKit звонок тут же отклонялся с
  «доступ к микрофону не разрешён»; VoIP-токен не доходил до JS.
- На чём: iPhone XR, iOS 17.3.1, сборка из Xcode 16.4.
- Шаги:
  1. Запустить с консолью: `xcrun devicectl device process launch --console
     --terminate-existing --device <id> com.forta.chat`. В консоли не должно быть
     `{"code":"UNIMPLEMENTED"}` для `IOSCallAudio`, `PushData`, `IOSVoIPPush`.
  2. Входящий звонок с веба → принять на CallKit. Ожидается: системный запрос
     микрофона (первый раз), затем `answerCall: SDK call.answer resolved`,
     `ICE connection: connected`; звук с веба слышен на iPhone.
  3. В Настройки → Forta Chat появился пункт «Микрофон».
- Проверено 2026-09-23: шаги 1–3 прошли (8 звонков; `requestRecordPermission`
  → `{"granted":true}`, ICE connected, звук с веба на iPhone). **Открыто и не
  относится к этой правке:** микрофон iPhone молчит — WebKit переводит захват в
  `muted` через 0,4 с после старта (`captureStateChanged 2048 → 8192`), 0 байт
  исходящего аудио; не зависит от активации нашей `AVAudioSession`. Разбор —
  в `docs/plans/2026-09-18-calls-handoff.md`, раздел «iPhone».
- Статус: ☑ проверено 2026-09-23 (кроме VoIP-токена — ждёт записи про VoIP-push)

### iOS: категория аудиосессии выставлена до ответа CallKit и совместима с WebKit
- Коммит: см. `git log -1 -- ios/App/App/IOSCallAudioPlugin.swift`
- Почему нужен человек: поведение `audiomxd` при активации сессии CallKit видно
  только в системном логе устройства. До правки активация сессии приложения
  (CallKit по нажатию «Принять» — с категорией по умолчанию, или наша
  `start()` без `.mixWithOthers`) прерывала сессию процесса WebKit GPU
  (`cmsInterruptSession … INTERRUPTING … com.apple.WebKit`, 19:35:26 в логе
  2026-09-23), и та оставалась неактивной до конца звонка.
- На чём: iPhone XR, `idevicesyslog` во время звонка.
- Шаги: принять звонок на CallKit; в логе `audiomxd(MediaExperience)` для
  `App(<pid>)` активация должна быть `[Mixable]`, а для `com.apple.WebKit(<pid>)`
  — `Skipping begin interruption … insufficient priority`, без `INTERRUPTING`
  сессии WebKit.
- Проверено 2026-09-23: так и есть (звонки 6 и 8). Само исходящее аудио это не
  вернуло — см. открытый вопрос выше.
- Статус: ☑ проверено 2026-09-23

### iOS: VoIP-push сообщает CallKit о звонке до `completion()`
- Коммит: см. `git log -1 -- ios/App/App/IOSVoIPPushPlugin.swift`
- Почему нужен человек: PushKit-пуш нельзя отправить ни в симулятор (`simctl push`
  доставляет только обычные APNs), ни в тесте; правило Apple «`reportNewIncomingCall`
  до `completion()`» проверяет сама iOS на реальном аппарате. Раньше нативный
  обработчик слал `NotificationCenter`-уведомление, которое никто не слушал, и
  CallKit узнавал о звонке только из JS после старта WebView — на холодном
  старте это секунды после `completion()`, iOS убивает процесс и перестаёт
  доставлять VoIP-пуши этой установке. Теперь обработчик вызывает
  `showIncomingCall` плагина `@capgo/capacitor-incoming-call-kit` сам и ставит
  `completion()` в очередь позади него.
- На чём: реальный iPhone (XR), сборка из Xcode, VoIP-пушер зарегистрирован
  (`fortaios.voip`). До 2026-09-24 пушер не регистрировался вовсе:
  `push-service` звал Android-метод `PushData.isFcmAvailable()`, на iOS
  получал `UNIMPLEMENTED` и выходил до регистрации и APNs, и VoIP — исправлено
  (проба только не на iOS; `push-service-ios-register.test.ts`). После правки
  в консоли: `IOSVoIPPush getToken` → токен, два `POST /pushers/set` → 200.
  **Заблокировано сервером (2026-09-24 02:47):** при убитом приложении и
  заблокированном XR звонок с веба не дал в системном логе ни одного пуша
  (ни PushKit, ни APNs; Pixel в том же аккаунте зазвонил через FCM). Шлюз
  пушей `matrix.pocketnet.app` не настроен для `fortaios` / `fortaios.voip` —
  нужен запрос админам homeserver'а по `docs/plans/ios/SYGNAL-CONFIG-REQUEST.md`
  с APNs-ключом команды. Обход для проверки: свой пуш через `.p8` (`scratchpad/apns-voip.mjs`).
  **03:27 и 03:40 24.09:** пуш доходит, iOS запускает Forta и убивает через 0,5 с — «never posted an
  incoming call»: на холодном старте отчёт не доходит до `callservicesd`. Плагин CallKit форкнут
  (`j-bitmaker/capacitor-incoming-call-kit#8.2.1-forta.1`, отчёт inline на main thread) — не хватило.
  После этого XR в бане: «will not be launched … failed to report an incoming call too many times»,
  снимается удалением приложения + перезагрузкой. План — handoff, раздел «iPhone», 03:55 24.09.
  **04:30 24.09 — переделано:** `PKPushRegistry` теперь создаётся в
  `AppDelegate.didFinishLaunching` (`VoIPPushCoordinator.swift`), отчёт в CallKit идёт
  напрямую и синхронно через публичный `IncomingCallKit.shared.reportIncomingCall`
  форка `8.2.1-forta.2`, `completion()` сразу после; `IOSVoIPPushPlugin` — только
  токен и события для JS (очередь до загрузки плагина). Собирается под симулятор и
  устройство; на XR не проверено — устройство в бане до удаления + перезагрузки.
  Ожидаемые строки в `idevicesyslog`: `[VoIPPush] push received`, `reported call`,
  `CallKit displayed call`; в `callservicesd` — `reportNewIncomingCallWithUUID`.
- **Проверено 24.09 14:08 (XR, после удаления приложения + перезагрузки, пуш нашим
  скриптом):** Forta убита → пуш → `runningboardd` запускает Forta (0,3 с) →
  `[VoIPPush] push received` → `reported call` → `callservicesd:
  reportNewIncomingCallWithUUID` → `Starting ringing timer` → «Принять» в 14:08:16 →
  веб получил `m.call.answer` в 14:08:21 → connected, звук в обе стороны (с iPhone
  11,4 КБ, на iPhone 90 КБ за 28 с). Ни одного «never posted». Ещё три прогона
  (13:52, 14:03, 14:05) — то же до экрана CallKit; провалы 13:54/13:59 — пуш не
  дошёл из-за обрывов связи iPhone с APNs (`apsd: Connection closed`), не наше.
  Для продакшена всё ещё нужен шлюз homeserver'а (`SYGNAL-CONFIG-REQUEST.md`).
- Шаги:
  1. Убить Forta (смахнуть из переключателя), заблокировать iPhone.
  2. Позвонить с веба. **Ожидается:** экран CallKit появляется, в `idevicesyslog`
     нет строки `Killing app because it never posted an incoming call`.
  3. Принять на экране CallKit — разговор поднимается; в логе плагина один
     `incomingCallDisplayed` на этот `call_id`, а не два.
  4. Повторить шаги 1–2 ещё дважды подряд: пуши продолжают приходить (бан
     iOS не наложен).
- Что считается провалом: экрана CallKit нет, либо в системном логе есть строка
  про `never posted an incoming call`, либо второй/третий звонок по шагу 4 не
  доставлен.
- Статус: ☑ проверено 2026-09-24 (см. выше; шаг 4 — четыре доставки подряд)

### iOS: метка получает возраст и перестаёт быть вечной
- Коммит: `f0387d90`
- Почему нужен человек: правка опирается на то, как ведёт себя `getActiveCalls()`
  в `@capgo/capacitor-incoming-call-kit` — как долго CallKit продолжает отдавать
  завершённый звонок и в каком состоянии. Логика проштампована юнит-тестами
  (`native-call-bridge.ios.test.ts`, блок «marker age»), само поведение CallKit
  — нет. Аппарата на iOS нет.
- На чём: реальный iPhone, сборка из Xcode.
- Шаги:
  1. Позвонить на iPhone и отклонить звонок с экрана CallKit.
  2. Подождать больше минуты, позвонить снова **из той же комнаты**.
     **Ожидается:** телефон звонит. **Раньше:** метка отказа не имела времени
     записи, сопоставление по комнате не старело никогда, и следующий звонок
     мог быть отклонён без звонка.
  3. Контроль холодного старта: убить приложение, позвонить, принять на экране
     CallKit — приложение должно поднять разговор (метке в этот момент
     несколько секунд, TTL 60 с её не трогает).
- Что считается провалом: звонок из шага 3 не поднимается — значит штамп
  ставится слишком рано (не в момент первого наблюдения, а раньше) или CallKit
  отдаёт звонок с большой задержкой, и 60 с не хватает.
- Проверено 2026-09-24 (iPhone XR, звонки 22–23 с веба): шаг 1 — отклонено на
  CallKit, веб получил `m.call.reject` через ~10 с; шаг 2 — повтор из той же
  комнаты через 65 с зазвонил, принят, звук в обе стороны. Шаг 3 — 24.09 14:08:
  убитое приложение поднято VoIP-пушем, принято на CallKit, разговор поднялся
  (см. запись «iOS: VoIP-push сообщает CallKit…»).
- Статус: ☑ шаги 1–3 проверены 2026-09-24

### Выход из аккаунта останавливает пуши и звонки (Android)
- Коммит: см. `git log -1 -- android/app/src/main/java/com/forta/chat/plugins/push/PushSession.kt`
- Почему нужен человек: пушер на homeserver'е, FCM-токен и доставка пуша в
  нативный сервис живут вне тестов; вход в аккаунт — ключом владельца.
  Раньше `logout()` только останавливал Matrix-клиент: пушер устройства
  оставался на сервере, FCM-токен — прежним, а `FortaFirebaseMessagingService`
  показывал звонок, не спрашивая, вошёл ли кто-нибудь (Pixel после выхода из
  TEST3 продолжал звонить, 2026-09-24). Теперь выход до сброса клиента:
  (1) отмечает в нативной части «вышел» — сервис отбрасывает любой пуш
  (`PushSessionPolicy`); (2) удаляет пушеры устройства (`kind: null`);
  (3) удаляет FCM-токен. Запуск без сессии делает (1) и (3) — это чинит
  установки, вышедшие из аккаунта старой сборкой.
- На чём: Pixel 9 `57150DLAQ001B6`, веб TEST1 звонит на TEST3 (`test23438111`).
- Шаги:
  1. Старая сборка, из TEST3 вышли: звонок с веба → Pixel звонит (воспроизведено
     24.09 14:41: `Push received … m.call.invite` → `IncomingCallActivity`, Telecom).
  2. Новая сборка поверх, запуск без входа: `shared_prefs/forta_push_session.xml`
     = `logged_out`, вызваны `PushData.markLoggedOut` и `PushNotifications.unregister`.
     Звонок с веба → пуш приходит и отбрасывается, рингера нет.
  3. Вход в TEST3 → `markSessionActive`, новый токен, пушер `fortaandroid` на сервере;
     звонок с веба → Pixel звонит.
  4. Выход → звонок с веба → ни пуша, ни рингера; пушера `fortaandroid` этого
     устройства на сервере нет.
- Статус: ☑ проверено 2026-09-24. Шаг 1 — 14:41 (старая сборка звонит). Шаг 2 —
  15:00–15:01: флаг `logged_out`, `markLoggedOut` + `unregister` при запуске; звонок →
  `Push dropped: signed out` для `m.call.invite` и `m.call.hangup`, рингера нет. Шаг 3 —
  15:15: после входа у TEST3 один пушер `fortaandroid` с новым токеном (старый пушер
  Pixel исчез), звонок → `IncomingCallActivity`. Шаг 4 — 15:16: `logout()` за 220 мс,
  `POST /pushers/set` → 200, `unregister`, флаг `logged_out`; звонок в 15:16:39 → в
  logcat Pixel ни одной строки `FortaPush`.

### Мнемоника, набранная с клавиатуры телефона, входит
- Коммит: `bf8f2438`
- Почему нужен человек: контрактный тест доказывает атрибуты полей. Что Gboard перестал править слова и что вход
  проходит с реальной клавиатуры, видно только на аппарате.
- Найдено 2026-09-22 на Pixel 9 (Android 17, Gboard): Maestro набирал верную 12-словную мнемонику посимвольно, приложение
  отвечало «Invalid private key or mnemonic»; та же строка, поданная в поле через DOM, входила мгновенно. У поля не были
  отключены автозамена и автокапитализация. Пользователей, вводящих мнемонику вручную с телефона, это бьёт так же.
- Измерено 2026-09-22 (E2E `Sign in with a test account` на сборке с починкой): вход прошёл за 46 с, до починки — провал
  на той же мнемонике; 3 из 4 однодевайсных сценариев зелёные.
- Шаги: на телефоне с Gboard ввести мнемонику вручную на экране входа и в «Добавить аккаунт» — ни одно слово не
  подменяется, первая буква не капитализируется, вход проходит.
- Проверено владельцем 2026-09-23 на Pixel 9 (Gboard, сборка ветки): мнемоника набрана вручную по словам — без подсказок
  и подмен, первая буква строчная, текст в поле совпал слово в слово, вход прошёл. Поле в «Добавить аккаунт» живым
  вводом не проверялось (та же правка, контрактный тест).
- Статус: ☑ проверено 2026-09-23 (E2E 2026-09-22 + ручной ввод владельца)

### В «Аккаунтах вызовов» значится Forta Chat
- Коммит: `9e5adff6`
- Почему нужен человек: экран системный, автотестом не читается.
- На чём: реальный аппарат — на эмуляторе раздел бывает скрыт.
- Шаги:
  1. Настройки → Приложения → Аккаунты вызовов (путь зависит от прошивки).
  2. Убедиться, что запись называется «Forta Chat», а не «Bastyon Chat».
  3. **Важно:** проверить именно на аппарате, где приложение стояло до обновления —
     идентификатор аккаунта намеренно не менялся, входящие должны работать как
     раньше.
- Пробовал закрыть через adb 2026-09-10 — не выходит, и вот почему, чтобы не
  пробовать снова: `dumpsys telecom` (в том числе с `--noredact`) печатает
  аккаунт как `ComponentInfo{com.forta.chat/…CallConnectionService}, ***` —
  подпись скрыта, в дампе её нет вовсе. Системный экран по
  `android.telecom.action.CHANGE_PHONE_ACCOUNTS` на этой прошивке показывает
  только SIM-аккаунты («SIM 1», «SIM 2», «Приоритетная SIM-карта для вызовов»),
  self-managed в него не попадают. Нужен человек и путь Samsung-настроек.
  Косвенно: аккаунт зарегистрирован и рабочий — все звонки этой сессии прошли
  через него.
- Измерено 2026-09-12 на Samsung SM-A528B (Android 14), сборка `f83b30e7` с FCM,
  с разрешения владельца. Экраны открывал через adb, текст читал дампом интерфейса.
  - «Учетные записи для вызовов» (`CHANGE_PHONE_ACCOUNTS`, внутри «Настроек
    вызовов» Samsung): «Приоритетная SIM-карта для вызовов», «SIM 1», «SIM 2» и
    пункт «Активные уч. записи для вызовов».
  - «Активные уч. записи для вызовов» открывает «Аккаунты для звонков», тот же
    экран, что `com.android.server.telecom/.settings.EnableAccountPreferenceActivity`.
    Список пуст.
  - `SHOW_CALL_ACCOUNT_SETTINGS` на этой прошивке никто не обрабатывает. В самих
    «Настройках вызовов» пункта аккаунтов нет, есть только «Другие параметры
    вызова» и «Дополнительные услуги».
  - Итог: self-managed аккаунт Forta Chat на Samsung не показан ни в одном списке
    аккаунтов для звонков, поэтому шаги 1–2 здесь не проверить. Шаг 3 не
    проверялся: неизвестно, стояла ли на аппарате сборка старше `9e5adff6`.
  - Нужен аппарат, прошивка которого показывает self-managed аккаунты.
- Измерено 2026-09-22 на Pixel 9 (Android 17, штатный AOSP-экран `com.android.phone/.settings.PhoneAccountSettingsActivity`),
  с чистой установкой релиза 1.11.1 и входом владельца:
  - Шаги 1–2 неисполнимы и здесь. Раздел «Calling accounts → Third party apps» показывает только WhatsApp и Meet;
    Forta, а с ней Signal, Slack, Teams и 3CX, в списке нет. По `dumpsys telecom` у показанных аккаунтов есть
    `SuppVideo Video` (у Meet/Signal/WhatsApp ещё `TransactOps`), у скрытых — только `SelfManaged`. Подпись аккаунта
    в дампе скрыта (`***`) даже с `--noredact`. Вывод: имя «Forta Chat» пользователь ни на Samsung, ни на Pixel не
    видит; проверять его нечем, и запись сводится к шагу 3.
  - Шаг 3, половина: поверх 1.11.1 поставлена сборка ветки (`adb install -r`, та же отладочная подпись) — в Telecom
    по-прежнему ровно одна запись `com.forta.chat/…CallConnectionService`, второй аккаунт не появился. Входящий
    звонок после обновления не проверен: сессия на Pixel была стёрта `clearState` из E2E-сценариев ещё на 1.11.1,
    после повторного входа владельца (TEST1) звонящего не нашлось — Samsung отключён, веб-профиль тот же TEST1.
  - Шаг 3, вторая половина, 2026-09-22 (`pixel-upgrade-call2`): владелец вошёл на обновлённом Pixel (TEST1), Samsung
    позвонил — `reportIncomingCall` → `onCreateIncomingConnection` в 04:44:21 через прежний аккаунт, рингер поднят
    (`IncomingCallActivity`, `MODE_RINGTONE`), отбой со стороны Samsung → `endCall reason=DISCONNECT`, `MODE_NORMAL`.
    Приём не нажимался (uiautomator на Pixel экран звонка не читает); для шага достаточно, что входящий дошёл и звонил.
- Статус: ☑ шаг 3 проверен 2026-09-22 (Pixel, поверх 1.11.1); шаги 1–2 недостижимы на обеих прошивках — имя аккаунта
  системные экраны не показывают

### Громкая связь: отказ и пин ручного выбора
- Коммит: 62581806
- Почему нужен человек: `AudioRoutePolicyTest` доказывает таблицу
  решений, `AudioRoutePinContractTest` — отказ без старта роутера и reject
  до JS, vitest — откат переключателя и тост. Не доказано: слышимая смена
  маршрута на реальном динамике/наушнике и поведение с настоящей
  Bluetooth-гарнитурой (на эмуляторе нет ни того, ни другого), а также
  прошивки, игнорирующие оба API переключения (OnePlus #1334).
- На чём: Samsung ↔ Pixel, обе сборки, Bluetooth-гарнитура. Шаги и логи —
  F29 в `docs/call-fix-checklist.md`.
- Шаги:
  1. Ранний тап «динамик» до соединения: кнопка откатывается, тост
     «Не удалось переключить звук…», в логе `refused: router inactive`.
  2. В разговоре динамик вкл → выкл → вкл: маршрут слышимо меняется.
  3. Динамик включён, подключить гарнитуру: звук остаётся на динамике;
     выключить динамик — уходит в гарнитуру; отключить гарнитуру —
     fallback.
- Измерено 2026-09-10 на Samsung SM-A528B (лог
  `scratchpad/runs/audio-143137.log`), шаг 2 — на уровне фреймворка:
  ```
  14:32:37.012 AudioRouter: setDevice: SPEAKER (pinned)
  14:32:37.017 AudioLifecycle: setCommunicationDevice(SPEAKER): true
  14:32:58.017 AudioRouter: setDevice: EARPIECE (pinned)
  14:32:58.021 AudioLifecycle: setCommunicationDevice(EARPIECE): true
  14:33:08.198 AudioRouter: setDevice: SPEAKER (pinned)
  14:33:08.210 AudioLifecycle: setCommunicationDevice(SPEAKER): true
  ```
  Система подтверждает каждый выбор своим `AS.AudioDeviceBroker … role:output
  type:speaker` / `type:earpiece`, то есть пин доезжает до HAL и маршрут
  действительно меняется туда-обратно. Шторка при этом закрывается, тоста нет.
  **Шаг 1 достать не удалось:** роутер поднимается за ~1,5 с после `onAnswer`
  (`isActive:true` в 14:32:27.9), а самый ранний тап по шторке пришёлся на
  14:32:37 — окно отказа к этому моменту давно закрыто. Отказ остаётся
  доказанным только тестами.
  **Остаётся человеку:** слышимость и Bluetooth-гарнитура (шаг 3).
- Измерено 2026-09-11 на Samsung SM-A528B, сборка `f83b30e7` с FCM (логи
  `scratchpad/runs/early-pick1-*`, `early-pick2-*`, `early-spk4-*`; время —
  часы телефона, UTC+3).
  - Шаг 1. Во время звонка на Android на экране нативная шторка «Аудио». До
    соединения окно отказа на этом аппарате закрыто: роутер активен раньше,
    чем экран звонка принимает нажатия, и «Динамик» до соединения
    применяется (`setDevice: SPEAKER (pinned)` за 822 мс до
    `reportCallConnected`). Сам отказ достигнут в окне после teardown:
    `refused: router inactive` и русский тост — выдержка в записи «Нативная
    шторка выбора звука сообщает об отказе» («Проверено»). Откат
    JS-переключателя эти прогоны не проверяли.
  - Шаг 2 — ещё раз на уровне фреймворка, три выбора в одном звонке:
    ```
    01:52:12.865 AudioRouter: setDevice: SPEAKER (pinned)
    01:52:12.868 AS.AudioDeviceBroker: setCommunicationRouteForClient … type:speaker
    01:52:23.234 AudioRouter: setDevice: EARPIECE (pinned)
    01:52:23.237 AS.AudioDeviceBroker: setCommunicationRouteForClient … type:earpiece
    01:52:31.600 AudioRouter: setDevice: SPEAKER (pinned)
    01:52:31.602 AS.AudioDeviceBroker: setCommunicationRouteForClient … type:speaker
    ```
- Измерено 2026-09-13 на Samsung SM-A528B с AirPods Pro 2, сборка `0bdde967` с FCM
  (`scratchpad/run-stage3-route.sh`, логи `scratchpad/runs/route3b-*`, `route3d-*`;
  время — часы телефона, UTC+3). **Выбор «Динамик» не включает громкий динамик.**
  - Прежние блоки «Измерено» ошибочны: строка `AS.AudioDeviceBroker
    setCommunicationRouteForClient … type:speaker` — только запрос приложения.
    Аудиорежимом звонка владеет Telecom (`mAudioModeOwner … mUid=1000`), и звуковая
    политика после каждого выбора оставляет трубку:
    ```
    02:12:39.467 AudioRouter: setDevice: SPEAKER (pinned)
    02:12:39.471 AudioLifecycle: setCommunicationDevice(SPEAKER): true
    02:12:39.471 APM_AudioPolicyManager: getNewOutputDevices selected devices {AUDIO_DEVICE_OUT_EARPIECE, @:}
    ```
    В звонках 2026-09-10 (`audio-143137.log`) и 2026-09-13 — 16 выборов и ни одного
    `selected devices {AUDIO_DEVICE_OUT_SPEAKER}` за время разговора; Telecom ни разу
    не входил в `ActiveSpeakerRoute`. Владелец слышал писк из верхней части телефона
    при любом выборе.
  - Шаг 2 не проходит — см. выше.
  - Шаг 3 не проверить, пока динамик не работает. Гарнитуру переключает сам Telecom:
    при подключении AirPods он уводит звонок в них (`SWITCH_BLUETOOTH` →
    `ActiveBluetoothRoute`; звук в AirPods подтвердил владелец) независимо от выбора в
    приложении. С подключёнными AirPods звуковая политика после выборов «Динамик» и
    «Динамик телефона» оставляет Bluetooth; при отключении AirPods звонок возвращается
    в трубку.
  - Починку владелец отдал без его участия: маршрут должен идти через соединение
    Telecom.
- Статус: ☑ закрыто 2026-09-22 (`4adc0eec`, `ca6710fe`, `air3`); прежде поведение шагов покрыто проверками других записей: отказ и русский тост — «Нативная шторка выбора
  звука сообщает об отказе»; слышимое переключение динамика и динамик, который остаётся при подключении AirPods, —
  «"Динамик" переключает звук через Telecom» (`4adc0eec`); уход в трубку без AirPods — `ca6710fe`/`4af24d71`.
  Выключение динамика переключателем при подключённых AirPods измерено 2026-09-22 (`air3`, владелец с AirPods Pro 2):
  вкл 03:12:13 → `ActiveSpeakerRoute`; выкл 03:12:29 → `setAudioRoute(BLUETOOTH)` → `ActiveBluetoothRoute` через 11 мс,
  `onCallEndpointChanged -> BLUETOOTH`; повтор 03:12:33 / 03:12:36 — 9 мс. Звук возвращался в AirPods, не в трубку.
  Откат переключателя при отказе роутера на аппарате не воспроизводим (окно отказа закрыто), покрыт vitest.
  Закрыто 2026-09-22.
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — нативный экран звонка Samsung, «Аудиовыход»: «Динамик» → Telecom `route: SPEAKER`, «Динамик телефона» → `route: EARPIECE`, снова «Динамик» → `SPEAKER`; режим всё время MODE_IN_COMMUNICATION, после отбоя MODE_NORMAL (`speaker-*.log`, `batch6.log`).

### Освобождение осиротевшего слота не рвёт звонок, который сняли параллельно
- Коммит: `0acd1dae`
- Почему нужен человек: гонку закрывает то, что проверка состояния и разрыв
  выполняются одним сообщением главного лупера — тем же, куда Telecom доставляет
  `onAnswer`. Юнит-тесты закрывают правило
  (`DisplacedConnectionPolicyTest.mayReleaseUnpresented`) и проводку
  (`IncomingCallSurfaceContractTest`), но сам ответ по Bluetooth или из системного
  экрана звонка воспроизводится только на живом аппарате.
- На чём: реальный аппарат с подключённой Bluetooth-гарнитурой.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. Позвонить с веба, не отвечать, смахнуть приложение во время звонка.
  3. Открыть приложение и сразу позвонить с веба ещё раз — так, чтобы
    `ensureIncomingCallVisible` попал на осиротевший слот.
  4. В момент второго звонка снять трубку **кнопкой на гарнитуре**.
     **Ожидается:** либо разговор идёт, либо в логе
     `Unpresented slot <callId> is no longer ringing (state=4) — leaving it alone`.
     **Недопустимо:** `Releasing an unpresented connection` сразу после
     `onAnswer` того же callId — это обрыв только что принятого разговора.
- Измерено 2026-09-13 на Samsung SM-A528B с AirPods Pro 2, сборка `0bdde967` с FCM
  (`scratchpad/run-stage3-orphan.sh orphan3a`, логи `scratchpad/runs/orphan3a-*`;
  время — часы телефона). Сценарий пошёл не по шагам записи: строки `Releasing an
  unpresented connection` не было, но нашлись два других дефекта.
  - Смахивание во время звонка A (02:38:03) глушит рингтон приложения, а соединение
    остаётся звонящим (`releaseOnTaskRemoved` оставляет его до таймаута) — в AirPods
    звенит дальше. Нажатие на ножку принимает его без экрана и без JS:
    ```
    02:38:14.298 BluetoothInCallService: BT - answering call(false)
    02:38:14.316 CallConnection: onAnswer: callId=17892562779348W0Y1OwUYehE4uAe
    02:38:14.318 CallConnection: onAnswer: JS listener not wired, queued for replay
    ```
    Отбой собеседника до телефона не дошёл: звонок висел в Telecom ACTIVE
    (`MODE_IN_COMMUNICATION`), холодный старт приложения его не тронул
    (`COLD_START … otherCallLive=true … actions=[]`), следующий входящий получил
    «занято». Снято `am force-stop` в 02:44.
  - Звонок B из той же комнаты соединился без ответа пользователя: JS применил
    отложенный ответ на A к B по совпадению комнаты, и микрофон телефона 41 с уходил
    собеседнику:
    ```
    02:38:19.947 [NativeCallBridge] Pending answer queued, waiting for matrixCall: 17892562779348W0Y1OwUYehE4uAe room: <room>
    02:38:20.138 [call-service] handleIncomingCall: callId=1789256297487pwCMsMV2ry9FSHda, type=voice
    02:38:21.942 [call-service] Pre-accepted incoming call, skipping ringer: 1789256297487pwCMsMV2ry9FSHda
    02:38:23.571 IncomingCallActivity: Call answered elsewhere — silencing ringer
    ```
  - Обе починки владелец отдал без его участия; запись перепроверить после них.
- Измерено 2026-09-22 с владельцем на Samsung SM-A528B (Android 14) с AirPods Pro 2, звонящий — веб TEST1,
  скрипт `scratchpad/run-airpods.sh` (`air4`, время телефона): рингер 03:17:04; владелец смахнул Forta в 03:17:13
  (`IncomingRinger: stop`, соединение в Telecom осталось звонить); холодный старт в 03:17:35, `ensureIncomingCallVisible:
  ringer already up, skip` в 03:17:39 — слот тот же; ножка в 03:17:40.286 — `BT - answering call(false)`, `onAnswer`
  через 22 мс, `matrixCall ready, answering (matchById=true)` через 0,3 с, `setAudioRoute(BLUETOOTH)`. Разговор 43 с,
  звук в обе стороны, `endCall reason=DISCONNECT` от веба, `MODE_NORMAL`. Строк `Releasing an unpresented connection` и
  `Unpresented slot` нет; оба дефекта прогона 2026-09-13 (зависший ACTIVE, авто-ответ на следующий звонок) не
  повторились. Ответ с ножки прошёл и в `air2`, `air3` (3 из 3).
- Статус: ☑ проверено 2026-09-22 (`air4`)

### Ответ из шторки и с экрана блокировки переживает 30-ю секунду
- Коммит: `d606afdc`
- Почему нужен человек: контракт-тесты доказывают, что рингтон/вибрация/дедлайн
  принадлежат `IncomingRinger`, что каждый путь ответа его останавливает и что
  интенты шторки несут нужные флаги и `roomId`. Не доказано без аппарата: что
  системная шторка действительно доставляет тап через `onNewIntent` на всех
  OEM-лаунчерах, что keyguard с PIN отпускает WebView после `onNewIntent`, и
  путь FCM при убитом процессе (push на эмуляторе нет). На эмуляторе
  подтверждён только цикл рингера: `arm` → 30 с → `auto-rejecting` → `stop` →
  Telecom REJECT → teardown; тап по Answer в шторке на софтверном рендере до
  PendingIntent не доходит (SystemUI в ANR).
- На чём: Samsung и Pixel; для убитого процесса и keyguard — CI-сборка (push).
  Шаги и логи — F26 в `docs/call-fix-checklist.md`.
- Шаги:
  1. Pixel звонит, на Pixel нажать Home во время ринга, принять из шторки,
     слушать 45 с: рингтон замолкает в момент ответа, звонок жив.
  2. То же с заблокированным экраном (PIN): звонок соединяется без ручной
     разблокировки или после подтверждения PIN, но не висит в «Соединение…».
  3. Убитый процесс (CI-сборка): смахнуть Forta из недавних, позвонить,
     принять из шторки при выключенном экране — соединяется.
  4. Отклонить из шторки при живом процессе — у звонящего «отклонён» ≤ 3 с.
- Измерено 2026-09-10 (UTC) на Samsung SM-A528B (Android 14), сборка
  `f83b30e7` с FCM, процесс жив, звонящий — веб TEST1. Скрипт
  `scratchpad/run-shade.sh`: во время ринга Home, шторка раскрывается
  (`cmd statusbar expand-notifications`), кнопка уведомления в SystemUI
  нажимается через `adb input tap`. Логи `scratchpad/runs/shade-*`, время
  телефона местное.
  - Шаг 1 проходит на Samsung. «Ответить» в шторке дошло до рингера через
    `onNewIntent`, рингтон остановлен через 39 мс, звонок прожил 45 с:
    ```
    00:25:11.875 D/IncomingCallActivity: onNewIntent: dispatching action=accept on resident instance
    00:25:11.875 D/IncomingCallActivity: Accept pressed
    00:25:11.914 D/IncomingRinger: stop callId=1789075497936ZA6datkny0aIGO8K
    00:25:11.914 D/CallConnection: onAnswer: callId=1789075497936ZA6datkny0aIGO8K, roomId=!XfcsFwyJkEXLRTnPzc:matrix.pocketnet.app
    00:25:12.240 I/Capacitor/Console: [NativeCallBridge] matrixCall ready, answering (matchById=true, matchByRoom=false): 1789075497936ZA6datkny0aIGO8K
    ```
    - У веба `connected/stable` через 6 с после нажатия; за следующие 45 с
      входящие байты 497 → 106 040, энергия звука 2,66 — звук с телефона идёт.
    - Через 6 и через 45 с сверху `CallActivity`, режим
      `MODE_IN_COMMUNICATION`. Веб положил трубку в 00:26:04 (`onDisconnect` →
      `CallTeardown: endCall reason=DISCONNECT`), после этого `MODE_NORMAL`.
    - Pixel-половина не закрыта.
  - Шаг 4 проходит на Samsung: веб узнал об отказе через 615 мс после
    «Отклонить» в шторке (`onRejectReceived` в консоли веба,
    2026-09-10T21:26:55.771Z). Время нажатия снято часами того же Mac до
    `adb input tap`, так что 615 мс — верхняя граница.
    ```
    00:26:55.071 D/IncomingCallActivity: onNewIntent: dispatching action=decline on resident instance
    00:26:55.071 D/IncomingCallActivity: Decline pressed
    00:26:55.102 D/IncomingRinger: stop callId=1789075603043SyKbQrIfRk0MEnA3
    00:26:55.103 D/CallConnection: onReject: callId=1789075603043SyKbQrIfRk0MEnA3, roomId=!XfcsFwyJkEXLRTnPzc:matrix.pocketnet.app
    00:26:55.104 I/CallTeardown: endCall reason=REJECT callId=1789075603043SyKbQrIfRk0MEnA3 State(audioMode=1, otherCallLive=false, …)
    ```
    После отказа `MODE_NORMAL`.
  - Шаг 2 проходит на Samsung: экран заблокирован (PIN) и погашен, звонок
    соединился и 45 с шёл с таймером, без «Соединение…». Скрипт
    `scratchpad/run-lock.sh`, логи `scratchpad/runs/lock-answer1-*`; блокирует
    телефон и отвечает владелец.
    ```
    01:10:52.229 D/CallConnectionService: onCreateIncomingConnection: callId=1789078251029fRuckoxwKqjG1sOJ, caller=test3823818, …
    01:10:52.354 I/ActivityTaskManager: Activity requesting to dismiss Keyguard: ActivityRecord{… com.forta.chat/.plugins.calls.IncomingCallActivity …}
    01:10:53.285 D/IncomingRinger: arm callId=1789078251029fRuckoxwKqjG1sOJ
    01:11:02.455 D/IncomingCallActivity: Accept pressed
    01:11:02.473 D/IncomingRinger: stop callId=1789078251029fRuckoxwKqjG1sOJ
    01:11:02.474 D/CallConnection: onAnswer: callId=1789078251029fRuckoxwKqjG1sOJ, roomId=!XfcsFwyJkEXLRTnPzc:matrix.pocketnet.app
    01:11:02.807 I/Capacitor/Console: [NativeCallBridge] matrixCall ready, answering (matchById=true, matchByRoom=false): …
    ```
    - Рингер поднялся поверх блокировки: `IncomingCallActivity` сверху при
      `isKeyguardShowing=true`. Ответ — кнопкой «Принять» на рингере.
    - У веба `connected/stable` в 22:11:06.883Z (UTC), через 4,4 с после
      «Принять». К этому моменту блокировка уже снята
      (`isKeyguardShowing=false`), сверху `CallActivity`. Чем владелец снял
      её при ответе (PIN или биометрия), он не помнит.
    - Каждые 5 с на экране звонка идёт таймер (00:10 → 01:35) и кнопки
      «Выкл. микрофон», «Вкл. видео», «Динамик телефона»; входящие байты у
      веба 11 541 → 216 335.
    - Веб положил трубку в 01:12:43 (`onDisconnect` → `CallTeardown: endCall
      reason=DISCONNECT`), после этого `MODE_NORMAL`.
- Измерено 2026-09-17 без владельца, Pixel-половина шагов 1 и 4 (`ee6e99a3`, три звонка на шаг 1 и два на шаг 4).
  Samsung SM-A528B (Android 14) звонит на Pixel 9 (Android 17), оба по Wi-Fi, APK `ee6e99a3`. Скрипт
  `scratchpad/run-pixel-shade.sh`, логи `scratchpad/runs/pshade0-*` и `pshade1-*`. Время по часам Pixel (они на 1,2 с
  впереди Samsung).
  - Шаг 1 прошёл, 3 из 3. Во время ринга Pixel получал Home, сверху был лаунчер. «Answer» в развёрнутой шторке дошло
    до рингера, рингтон остановлен через 21–29 мс, оба телефона сообщили о соединении через 1–2 с. Через 45 с на Pixel
    сверху `CallActivity`, режим `MODE_IN_COMMUNICATION`, завершений звонка нет. После отбоя через 30 с на обоих
    `MODE_NORMAL`:
    ```
    18:59:52.477 D/IncomingCallActivity: onNewIntent: dispatching action=accept on resident instance
    18:59:52.477 D/IncomingCallActivity: Accept pressed
    18:59:52.498 D/IncomingRinger: stop callId=…
    ```
  - Шаг 4 прошёл в первом круге, во втором уложился в 3,1 с. «Decline» в шторке: `onReject` и `m.call.reject` через
    25–50 мс после нажатия, `endCall reason=REJECT`. Samsung получил `onRejectReceived()` через 0,4 с (первый круг) и
    3,1 с (второй) — во втором сервер отвечал на `PUT m.call.reject` 2 978 мс, в первом 216 мс. Через 30 с на обоих
    `MODE_NORMAL`.
  - Не проверены на Pixel: шаг 2 (экран блокировки с PIN) и шаг 3 (убитый процесс, выключенный экран) — PIN вводит
    владелец.
- Измерено 2026-09-17 с владельцем, Pixel-половина шагов 2 и 3. Samsung SM-A528B звонит на Pixel 9 (Android 17, PIN),
  оба по Wi-Fi, APK `ee6e99a3`. Скрипт `scratchpad/run-pixel-lock.sh`, логи `scratchpad/runs/plock1-*` (шаг 2) и
  `plock2-*` (шаг 3). Время по часам Pixel.
  - Шаг 2 прошёл. Приложение живо, Pixel заблокирован, экран погашен. Звонок поднял экран входящего поверх экрана
    блокировки, владелец ответил через 6 с. Оба телефона сообщили о соединении через 3 с после ответа, сверху
    `CallActivity`, экран блокировки снят. Через 20 с разговор жив (`MODE_IN_COMMUNICATION` на обоих). После отбоя
    Samsung через 30 с на обоих `MODE_NORMAL`.
  - Шаг 3 прошёл. Владелец смахнул Forta из недавних, процесс завершился, Pixel заблокирован и погашен. Звонок пришёл
    пушем через 2,6 с после отправки invite, владелец ответил на экране входящего через 5 с, ещё при показанном экране
    блокировки. WebView ещё не было, ответ отложили и повторили, когда JS поднялся. Холодный старт увидел живой звонок и
    не тронул его. Соединение — через 7 с после ответа:
    ```
    19:34:21.705 D/FortaPush: WebView not alive, skipping JS forward
    19:34:26.081 D/IncomingCallActivity: Accept pressed
    19:34:26.123 W/CallConnection: onAnswer: JS listener not wired, queued for replay
    19:34:26.546 I/CallTeardown: endCall reason=COLD_START callId=… State(audioMode=3, otherCallLive=true, …) actions=[]
    19:34:31.838 I/Capacitor/Console: [call-service] Pre-accepted incoming call, skipping ringer: …
    19:34:33.133 D/NativeWebRTCManager: [pc_…] ICE connection state: CONNECTED
    ```
    Через 20 с разговор жив. Отбой Samsung пришёл пушем, соединение закрылось через 6 мс, через 30 с на обоих
    `MODE_NORMAL`.
- Измерено 2026-09-21 с владельцем на Samsung SM-A528B (Android 14, PIN), звонящий — веб TEST1, скрипт
  `scratchpad/run-owner-lock.sh` (со стенда только звонок и логи; экрана блокировки и PIN стенд не касается):
  - Шаг 2, `lockA1`: телефон заблокирован, процесс жив. Рингер с 22:15:50, владелец ответил кнопкой уведомления —
    `onNewIntent: dispatching action=accept on resident instance` в 22:16:02.571, `IncomingRinger: stop` через 33 мс,
    `matrixCall ready, answering` через 0,36 с, веб `connected` в 22:16:05. Разговор 49 с, на 10-й…40-й секунде сверху
    `CallActivity` поверх блокировки (`showing=false occluded=true`), `MODE_IN_COMMUNICATION`, у веба входящий звук
    1,8 → 54 КБ, исходящий 31 → 124 КБ. После отбоя веба `endCall reason=DISCONNECT`, `MainActivity`, `MODE_NORMAL`.
  - Шаг 3, `lockB1`: Forta смахнута, процесса нет, телефон заблокирован. Пуш поднял рингер в 22:18:43 (через 2 с после
    набора), ответ в 22:18:58.784, `stop` через 21 мс, `onAnswer: JS listener not wired, queued for replay`; после
    холодного старта `[call-service] Pre-accepted incoming call, skipping ringer` в 22:19:04.7, веб `connected` в
    22:19:07 — через 8 с после нажатия. Разговор 49 с, звук в обе стороны (45 и 124 КБ), затем `MODE_NORMAL`.
- Статус: ☑ Pixel: шаги 1–4 прошли 2026-09-17; Samsung: шаги 1 и 4 — 2026-09-10, шаги 2–3 — 2026-09-21 (`lockA1`,
  `lockB1`)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — ответ из шторки («Ответить» в уведомлении, приложение в фоне): соединился за 18,2 с, разговор 42,9 с (дольше 30-й секунды), отбой с веба, гейт зелёный (`shade-web.jsonl`, `shade-shade.png`).
### Отредактированное сообщение в группе не становится «[encrypted]»
- Коммит: `466338aa`
- Почему нужен человек: `edit-content.test.ts` и `parse-edit.test.ts` доказывают форму события и запасную расшифровку.
  Что настоящая групповая комната шифрует общим ключом и что старый клиент читает новую правку, видно только на двух
  живых клиентах.
- Найдено по отчётам: «после редактирования сообщение становится зашифрованным» — #1300, #1303, #1310, #1319, #1320,
  #1321, #1329, #1344, #1364, #1367, #1381 (11 отчётов от 4 человек, сентябрь 2026, версия 1.12.2; #1320: «для всех, и
  для меня тоже», #1344: «не во всех чатах»). Причина: `syncEditMessage` копировал во внешнее содержимое правки `body`,
  `block` и `version`, но не `hash`. Группы шифруют общим ключом комнаты и называют его по `hash`; без него читатель
  принимает правку за событие «один на один», расшифровка падает, в базу пишется «[encrypted]». В чатах на двоих `hash`
  нет, поэтому ломались только группы. Запасной отправитель в `use-messages.ts` (когда локальная база недоступна)
  вдобавок клал в `m.new_content` открытый текст рядом с шифротекстом.
- Что изменилось: оба отправителя строят содержимое через `buildEditContent` — внешнее содержимое несёт всё шифрованное
  событие, `m.new_content` — оно же. Читатель (`parseEditBody`) при неудаче расшифровывает `m.new_content`: так читаются
  и уже отправленные сломанные правки, и правки от необновлённых клиентов.
- На чём: Samsung SM-A528B (сборка с починкой) ↔ веб TEST1 на проде forta.chat (старый код). Группа
  `!MCrmrVgwhmlcsAMjMf:matrix.pocketnet.app` создана с веба через SDK (`m.set.encrypted`), веб управлялся через
  `scratchpad/web/web-repl.mjs`, режим правки включался записью в `chat.editingMessage`.
- Измерено 2026-09-21:
  - Старый веб отправил и отредактировал сообщение. Событие правки: снаружи `block, body, m.new_content, m.relates_to,
    msgtype` — `hash` нет; в `m.new_content` — `block, body, hash, msgtype`. Сам старый веб показывает `[encrypted]`
    (ошибка воспроизведена на проде), телефон с починкой — «web EDITED 183037».
  - Телефон отправил и отредактировал сообщение. Событие правки: снаружи `block, body, hash, m.new_content,
    m.relates_to, msgtype`, в `m.new_content` — шифрованное событие, текста в открытом виде нет. Старый веб показывает
    «phone EDITED 183218», телефон — то же.
- Статус: ☑ проверено 2026-09-21

### Зависший звонок отпускается при возврате в приложение
- Коммит: `00ddc636`
- Почему нужен человек: нужен именно тот случай, когда таймер соединения не успел
  сработать — Doze, замороженный процесс или заблокированный полноэкранный
  интент. На эмуляторе Doze симулируется, но поведение Telecom отличается.
- На чём: реальный аппарат.
- Шаги:
  1. Дождаться входящего звонка с заблокированным полноэкранным интентом (или
     заблокировать его в настройках уведомлений) и **не** трогать уведомление.
  2. Дождаться, пока звонящий положит трубку, свернуть приложение на минуту.
  3. Открыть приложение. В `adb logcat -s CallConnectionService` должна быть
     строка про освобождение зависшего соединения.
  4. Проверить регулировку громкости медиа — она обязана работать. До фикса
     ползунок оставался в режиме звонка.
- Разобрано 2026-09-10, на стенде (Samsung по USB) **воспроизвести нечем**, и
  вот почему — чтобы следующий не тратил прогон: подметание требует соединения
  в состоянии `STATE_RINGING`, у которого `ringingSinceMs` старше 45 с
  (`StaleCallPolicy.isStaleRinging`). До этого возраста его гасит любой из двух
  таймеров главного лупера — 30-секундный дедлайн `IncomingRinger` и
  45-секундный `armRingTimeout`. Чтобы не сработал ни один, процесс должен быть
  заморожен или CPU уснуть: Doze через `dumpsys deviceidle force-idle` на
  подключённом по USB аппарате не даёт CPU уснуть, а `am force-stop` убивает и
  само соединение вместе с процессом. Нужен настоящий сон устройства (аппарат
  без провода, экран выключен) либо прошивка, которая замораживает процесс —
  то есть человек и время, а не adb.
- Разобрано 2026-09-21, ещё два довода. Заморозка процесса сигналом (`run-as … kill -STOP`) случай не воспроизводит:
  таймеры `Handler` идут по `uptimeMillis`, которое при SIGSTOP продолжает расти, поэтому после разморозки просроченный
  30-секундный дедлайн рингера выполняется раньше, чем `onResume` дойдёт до подметания, и подметать уже нечего. В
  настоящем сне `uptimeMillis` стоит, а `ringingSinceMs` считается по `elapsedRealtime` — только там подметание и
  срабатывает. И сам сценарий с тех пор закрыт с другой стороны: с правилом пушей для `m.call.hangup` отбой звонящего
  будит телефон и снимает соединение (`Call ended remotely`), так что подметание осталось страховкой на случай
  потерянного пуша. Рекомендация: закрыть решением владельца, не тратя прогон с отключённым кабелем.
- Статус: ☑ закрыто решением владельца 2026-09-21 без прогона: по USB случай недостижим, сценарий закрывает пуш об отбое

### Принятый звонок не оставляет значка непрочитанного
- Коммит: `01055ef3`
- Почему нужен человек: `call-hangup-unread.test.ts` доказывает правило (приглашение вычитается, если на звонок есть
  ответ этого аккаунта; пропущенный остаётся). Что сервер считает именно так и что значок в списке чатов сходится,
  видно только на аппарате.
- Найдено 2026-09-18 с владельцем (`ownerb4`): после звонка, принятого в Bastyon, у чата оставалось «1» — приглашение,
  которое считает стандартное правило Matrix для звонков; отметка о прочтении во время звонка не двигается.
- Что изменилось: значок вычитает `m.call.invite` собеседника, если в ленте есть `m.call.answer` этого аккаунта с тем
  же `call_id` — с этого устройства или с другого. Для пропущенного звонка приглашение остаётся. Страницы `/messages`
  для разрыва ленты теперь запрашивают и `m.call.invite`, `m.call.answer`.
- На чём: Samsung SM-A528B ↔ веб TEST1, чат закрыт (`activeRoomId = null`), счётчик перед прогоном 0, читается по CDP
  из `sortedRooms` после конца звонка.
- Измерено 2026-09-21: звонок принят в Forta, 8 с разговора, веб положил трубку (`badge1`) — счётчик **0**, лента
  звонок увидела (последнее событие 13:22:09 UTC). Звонок без ответа, веб отменил через 10 с (`badge2`) — счётчик **1**.
- Не проверено на аппарате: ответ на другом устройстве (нужен владелец и Bastyon) — правило то же, покрыто тестом
  «is taken back together with the select_answer and the hangup».
- Статус: ☑ проверено 2026-09-21 (`badge1`, `badge2`)

### Tor работает после удаления libconjure.so
- Коммит: `9b425964`
- Почему нужен человек: автотест подтверждает лишь отсутствие ссылок в коде, но не
  работоспособность демона.
- На чём: реальный аппарат, желательно в сети с блокировками.
- Шаги:
  1. Включить Tor в настройках, дождаться статуса «работает».
  2. Отправить сообщение и позвонить через Tor.
  3. Проверить подключение мостов obfs4 и snowflake.
- Измерено 2026-09-10 на Samsung SM-A528B (Android 14), Wi-Fi, сборки
  `87e8dd1b` и `a9bb63ca`. Логи `scratchpad/runs/tor-*` и `tor-fixed2-*`,
  скрипты `scratchpad/run-tor.sh` и `run-tor2.sh`: Tor включается через стор
  приложения, как переключателем в настройках.
- Шаг 1: демон без `libconjure.so` поднимается. Режим «Всегда» на ru-локали
  сам выбирает Snowflake:
  ```
  19:52:20.711 TorManager: [BOOT] T+835ms torrc written mode=ALWAYS bridge=SNOWFLAKE snowflakeBinExists=true
  19:54:01.349 TorManager: [BOOT] T+101475ms Bootstrap 100%
  19:54:01.351 TorManager: [BOOT] T+101478ms Tor ready, starting reverse proxy
  ```
  Во втором запуске — 100% за 67 с. Оба раза проверка выхода вернула
  `isTor: true`.
- Шаг 2 на `87e8dd1b` провалился: service worker ронял каждый запрос с телом,
  сообщение не дошло, звонок не соединился (запись «Запросы приложения идут
  через Tor на Android»). На `a9bb63ca` сообщение с телефона веб получил через
  6 с, счётчик «Всего, Tor» вырос с 0 до 43 947 байт при неизменном прямом, а
  звонок соединился через 8 с после набора. Ошибок `duplex` — 0 на 38
  запросов через Tor.
- Шаг 3: Snowflake работает (выше). Без моста демон за 7 минут не ушёл дальше
  `Bootstrap 10%` — прямой Tor в этой сети, видимо, блокируется, и о демоне это
  не говорит. obfs4 из приложения не выбрать: `TorBridgeType` — только
  `none | snowflake`, хотя `libobfs4proxy.so` в APK есть. obfs4 и сеть с
  блокировками остаются непроверенными.
- Измерено 2026-09-17 без владельца на Samsung SM-A528B, APK `5dbad8be`, Wi-Fi. Скрипты
  `scratchpad/run-tor-message.sh` и `run-tor-session.sh`, логи `scratchpad/runs/tormsg1-*`, `tor4-*`.
  - Шаг 1 прошёл: режим «Всегда» → демон `RUNNING` за 15–26 с, индикатор «Connected». Проверка приложения
    (`verify`) отвечает `isTor: true`.
  - Шаг 2 прошёл: сообщение, отправленное кнопкой отправки при включённом Tor, получило статус `sent`; голосовой
    звонок на веб TEST1 соединился за 9 с, медиа шли в обе стороны (веб: `conn: connected`), отбой через Tor
    (`tor=true`) сервер принял с HTTP 200.
  - Шаг 3 (мосты obfs4 и snowflake) не проверялся: нужна сеть, где Tor блокируют.
  - Выключение вернуло режим «Никогда» и статус «Off».
- Измерено 2026-09-21 на Samsung SM-A528B: в этот день сеть стенда блокировала прямой Tor — без мостов загрузка стояла
  на 10 %, `connections died in state handshaking (TLS) … write client hello` (19 отказов за 3 мин). С мостом snowflake
  Tor поднялся за 35 с (`broker rendezvous peer received`, `new bridge descriptor 'crusty6'`, 95 % на 34-й секунде); через
  него отправлены файлы 1 МБ (12 с) и 6 МБ (54–102 с). Застревание snowflake на 75 % 19 сентября — перебор
  добровольных прокси (`trying a new proxy: timeout waiting for DataChannel`), в тот день сеть Tor не блокировала и
  без мостов он поднимался за 17 с. В логе Tor предупреждение `This version of Tor will eventually stop working` —
  бинарник пора обновить. obfs4 по-прежнему не выбрать из приложения.
- Статус: ☑ шаги 1–2 прошли 2026-09-17; шаг 3 — snowflake в блокирующей сети проверен 2026-09-21, obfs4 недоступен в
  интерфейсе
### Файлы отправляются и скачиваются при включённом Tor (Android)
- Коммит: `36c9a6e9`
- Почему нужен человек: `TorFileProxyContractTest` и `matrix-client-media-upload-endpoint.test.ts` доказывают форму
  адреса и источник токена. Что локальный прокси действительно отвергает `CONNECT` и принимает адрес в пути, и что
  файл проходит через Tor целиком, видно только на аппарате с поднятым Tor.
- Найдено 2026-09-19 на Samsung SM-A528B (Tor «всегда», без мостов; с мостом snowflake загрузка в этой сети встала на
  75 %). Две ошибки на одном пути:
  1. `TorFilePlugin.kt` ходил к локальному прокси `127.0.0.1:8181` как к обычному HTTP-прокси
     (`Proxy(Proxy.Type.HTTP, …)`). Для https-адреса это `CONNECT host:443`, а прокси — обратный и ждёт цель в пути.
     Вызов плагина старой сборки по CDP: `Download failed: unexpected end of stream on null` через 42 мс. Через плагин
     идёт **каждое** скачивание при активном Tor (`shouldUseNativeTorDownload`) и отправка файлов от 5 МБ — то есть под
     Tor на Android не открывался ни один файл.
  2. `getMediaUploadEndpoint` брал токен из `client.credentials.accessToken`; SDK кладёт туда только `userId`, и
     функция всегда бросала `No access token`. Отправка 6 МБ до плагина не доходила: в логе циклы
     `Filesystem writeFile → getUri → deleteFile` без единого `TorFile upload`, сообщение висело в «отправляется».
- Что изменилось: плагин открывает `http://127.0.0.1:8181/{encodeURIComponent(url)}` (`CallHangupSignal.torUrl`, та же
  форма, что у сервис-воркера и отбоя при смахивании); токен берётся через `client.getAccessToken()`.
- На чём: Samsung SM-A528B, чат с TEST1; Tor включался и файл прикреплялся по CDP (`tor.setMode("always")`,
  `DataTransfer` в скрытый `input[type=file]`), после проверки настройки возвращены (`neveruse`, snowflake).
- Шаги:
  1. Включить Tor, дождаться «подключено». Отправить файл больше 5 МБ.
     - **Ожидается:** в логе `pluginId: TorFile, methodName: upload`, события `progress`, сообщение становится
       отправленным.
     - **Раньше:** сообщение вечно «отправляется», вызова плагина нет.
  2. Открыть полученный или отправленный файл (скачивание).
     - **Ожидается:** файл скачивается; **раньше:** `Download failed: unexpected end of stream`.
- Измерено 2026-09-19 на сборке с починкой: `TorFile.download` адреса `/_matrix/client/versions` — 1211 байт за 3 с;
  файл 6 МБ отправлен за 48 с, статус `sent`, адрес `/_matrix/media/…`; тот же файл скачан плагином обратно —
  6 291 472 байта за 89 с (зашифрованный, на 16 байт больше исходного).
- Индикатор отправки (`670dbb1b`, 2026-09-21). Плагин сообщает байты, отданные локальному прокси: тот забирает
  файл за секунду и дальше ~45–100 с проталкивает его через Tor, а сколько уже ушло с телефона, не сообщает никто.
  Теперь кольцо идёт по ожидаемому времени для файла такого размера (100 КБ/с), не обгоняет передачу прокси и не
  доходит до полного, пока сервер не ответил (`estimateTorUploadPercent`). Измерено на Samsung, 6 МБ через snowflake:
  1 % на 3-й секунде, 29 % на 21-й, 57 % на 39-й, 95 % на 66-й, «отправлено» на 69-й.
- Замечено, не чинилось: плагин используется, только если Tor был включён при запуске приложения. После включения Tor
  в настройках без перезапуска `torService` не знает порта прокси, и файлы идут обычным путём через сервис-воркер —
  отправка и скачивание работают, но индикатор стоит на 0 % до конца (у `fetch` нет прогресса отправки).
- Статус: ☑ проверено 2026-09-19

### Поздний stop прошлого звонка не гасит следующий
- Коммит: `706e8f96`
- Почему нужен человек: порядок доставки intent'ов сервису и отложенный `onDestroy` —
  решения ОС. Тесты (`CallStartLedgerTest`, `CallForegroundServiceDestroyContractTest`,
  `finalize-call.test.ts`, `call-service.test.ts`) доказывают правило и проводку, а не
  поведение сервиса на аппарате. Прежняя защита по поколению ловила только stop,
  *отправленный* до следующего start; в реальной гонке finalize прошлого звонка ещё идёт
  по нативным шагам, когда JS уже сделал `launchCallUI` для нового, и stop прошлого,
  выданный после, совпадал с текущим поколением и гасил новый звонок. Теперь stop
  называет свой звонок и выдаётся против поколения его собственного start; глобальный
  teardown `onDestroy`/`onTaskRemoved` и worker `closeAllPeerConnections` пропускаются,
  если start следующего звонка уже выдан; набор ждёт незавершённый finalize до 2 с.
  Telecom-слот push-звонка носит `$event_id`, а не Matrix-id, под которым JS запустил
  сервис: при `reportCallConnected` этот id алиасится на Matrix-id, чтобы stop из
  `onDisconnect` слота тоже был против поколения своего звонка. Коммитом `e24045ae`
  (`closeAllPeerConnections({ callId })`) ключуется и шаг 4 finalize: натив пропускает
  закрытие PeerConnection для звонка, который уже сменил более новый `launchCallUI`,
  так что finalize, доживший до нового звонка (после 2-секундного ожидания набора или
  на пути ответа на входящий), не закрывает его соединение.
- На чём: Samsung SM-A528B ↔ веб TEST1, серия перезвонов как в записи «Разговор
  переживает завершение предыдущего звонка» (`scratchpad/run-redial.sh`).
- Шаги:
  1. 10 циклов: Samsung кладёт трубку, веб перезванивает через 0,3–0,8 с после
     `endCall` — раньше прежних 1,6–2,2 с, чтобы finalize прошлого звонка ещё шёл.
  2. У каждого второго звонка звук в обе стороны и уведомление звонка на месте.
     В `adb logcat -s CallForegroundService`: для перезвона нет `Service stopped`
     до его завершения; ожидаются `ACTION_STOP for start generation N ignored` и/или
     `media release from onDestroy skipped — a newer call started`.
  3. В логе WebView нет `[call-service] previous call still finalizing` при живой
     странице: finalize укладывается в 2 с.
  4. Ответ на входящий сразу после завершения предыдущего: веб кладёт трубку и в
     течение 1 с звонит снова, Samsung отвечает как можно быстрее. У второго звонка
     звук и видео в обе стороны; в `adb logcat -s WebRTCPlugin` либо нет
     `closeAllPeerConnections … skipped`, либо есть, и звонок при этом жив.
- Измерено 2026-09-18 на Samsung SM-A528B ↔ веб TEST1 (экран держит `stay_on_while_plugged_in`, он уже был включён;
  скрипты `scratchpad/run-redial.sh` + `web/redial.mjs`):
  - `redial2`, шаг 1, 10 циклов, трубку кладёт Samsung, веб перезванивает сразу, как видит конец звонка: 10 из 10
    соединились, звук в обе стороны. Быстрее не получается: приглашение доходит через 1,8–2,0 с после `endCall`, а
    finalize прошлого звонка к этому времени закончен (`Service stopped` +0,8 с). Строк защиты нет — гонки нет.
  - `redial4`, шаг 4, 10 циклов, трубку кладёт веб и перезванивает через 0,3 с: приглашение у JS через +1,2 с после
    `endCall`, ответ +3,0 с, `launchCallUI` +3,9 с; finalize прошлого — +0,7…1,1 с. 10 из 10, звук в обе стороны,
    `previous call still finalizing` нет (шаг 3). На живой странице гонка на этом телефоне недостижима.
  - `redial5`, гонка внедрена: по CDP `dismissCallUI` задержан на 6 с (обёртка `Capacitor.nativePromise`, снята после
    прогона), так что шаги 3–4 finalize прошлого звонка приходят после `launchCallUI` следующего:
    ```
    19:44:08.589 To native: NativeWebRTC launchCallUI                     ← звонок B
    19:44:10.791 To native: NativeWebRTC dismissCallUI {"callId":"…jIMFmdFL6uTER3ph"}   ← finalize звонка A
    19:44:10.804 W/CallForegroundService: ACTION_STOP for start generation 37 ignored — a newer call started (generation 38)
    19:44:10.817 W/WebRTCPlugin: closeAllPeerConnections for …jIMFmdFL6uTER3ph skipped — a newer call started
    ```
    Сервис и соединение звонка B уцелели — починка `706e8f96`/`e24045ae` работает на аппарате. **Найден остаток:** тот
    же поздний `dismissCallUI` закрыл экран звонка B (`CallActivity … f}` в 19:44:10.797, сверху `MainActivity` при
    живом разговоре) — закрытие экрана не было привязано к звонку. Починено `c0fcf794`: `dismissCallUI` для звонка,
    который сменил более новый `launchCallUI`, экран не трогает
    (`CallForegroundServiceDestroyContractTest.aStaleDismiss_leavesTheNewCallsScreenUp`).
  - `redial6`, та же внедрённая гонка на сборке с починкой, 5 циклов: в каждом перезвоне
    `dismissCallUI for <A>: screen left up — a newer call started`, `ACTION_STOP … ignored`,
    `closeAllPeerConnections … skipped`; через 5 с после соединения сверху `CallActivity`, звук в обе стороны
    (`aIn` до 22 КБ, `aOut` ~24 КБ за 9 с), после серии `MainActivity`, `MODE_NORMAL`.
- Статус: ☑ проверено 2026-09-18 (`redial2`, `redial4` — без гонки; `redial5`, `redial6` — с внедрённой гонкой)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — серия 10 голосовых звонков веб TEST1 → Samsung TEST2 (плюс 12 звонков в прогонах fzweb/fz9): все соединились за 13,6–20,7 с, после каждого `dumpsys audio` = MODE_NORMAL, в Telecom нет живых Connection, микрофон свободен (`.bench/runs/rel/s*-gate.log`).


### Forta перестаёт звонить, когда на звонок ответили на другом устройстве (#809 п. 2)
- Коммит: `eca48624`
- Почему нужен человек: `SelectAnswerPolicyTest` и `SelectAnswerContractTest` доказывают решение «ответили здесь или
  нет» и его место в обработчике пушей. Приходит ли пуш о `m.call.select_answer`, что в нём лежит и гаснет ли рингер за
  замороженной страницей — видно только на аппарате. Ответ в Bastyon на заблокированном телефоне невозможен, нужен
  владелец у разблокированного Samsung.
- Найдено 2026-09-18 (`dualb6`, `dualb7`): страница Forta заморожена в фоне, на звонок ответили в Bastyon тем же
  аккаунтом; `m.call.select_answer` доходит только через синхронизацию JS, и Forta звонит до таймаута 30 с.
- Решение владельца 2026-09-18 — вариант А: правило пушей аккаунта `com.forta.call.select_answer`
  (`call-select-answer-push-rule.ts`), ставит приложение на Android после регистрации пушера.
- Проба шлюза (`saprobe3`, временное правило на тестовом аккаунте, снято): пуш приходит через ~1 с после ответа, в
  данных только `call_id`, `event_id`, `msg_type`, `room_id`, `room_name`, `sender`, `sender_display_name`, `type`,
  `unread` — **`selected_party_id` и `party_id` шлюз не передаёт**. Прежний обработчик принимал этот пуш за отбой:
  ```
  16:30:39.287 D/CallConnection: onAnswer: callId=1789738236679Y2vT2PRId6KoNcgF
  16:30:41.532 D/FortaPush: Call ended remotely (type=m.call.select_answer), tearing down incoming UI
  16:30:41.536 D/CallConnection: onDisconnect: 1789738236679Y2vT2PRId6KoNcgF
  ```
- Что изменилось: устройство, которое ответило, определяется без бэкенда — по слоту Telecom. Любой ответ на этом
  телефоне проходит через `CallConnection.onAnswer` и сразу делает соединение ACTIVE; пуш о `select_answer` для звонка,
  чьё соединение ACTIVE, только пересылается в JS (`SelectAnswerPolicy.answeredHere`). Соединение ещё RINGING —
  ответили не здесь, рингер и слот снимаются прежним путём отбоя. Одновременный ответ на двух устройствах остаётся за
  JS: страница, которая только что ответила, работает и слышит выбор звонящего из синхронизации. Список чатов вычитает
  `select_answer` собеседника из непрочитанного, с датой собственного правила (`call-hangup-unread.ts`).
- Известное ограничение: сборка Android без `SelectAnswerPolicy` на том же аккаунте принимает этот пуш за отбой и
  рвёт звонки, на которые отвечает. Касается аккаунтов с двумя Android-устройствами, из которых обновлено одно.
- На чём: Samsung SM-A528B ↔ веб TEST1; для шага 2 — Bastyon на том же Samsung тем же аккаунтом. Скрипты
  `scratchpad/run-sa-answer-here.sh` и `scratchpad/run-dual-bastyon-answer.sh` (перед нажатием в Bastyon проверять
  `dumpsys window policy`: `showing=true occluded=true` — телефон заблокирован, хотя `isKeyguardShowing=false`).
- Шаги:
  1. Правило стоит. Веб звонит, на Samsung ответить в Forta, говорить 15 с, веб кладёт трубку.
     - **Ожидается:** строка `select_answer for <id>: answered on this device, leaving it`; `onDisconnect` только после
       отбоя веба; звук идёт весь разговор.
     - **Раньше:** `onDisconnect` через 2 с после ответа (`saprobe3`).
  2. Forta свернуть на 2 мин. Веб звонит, Forta звонит; ответить в Bastyon.
     - **Ожидается:** через 1–2 с после ответа `select_answer for <id>: answered on another device`,
       `Call ended remotely (type=m.call.select_answer)`, `IncomingRinger: stop`; аудиорежим не `MODE_RINGTONE`; Forta
       не звонит ни во время разговора, ни после него.
     - **Раньше:** `no answer in 30s … auto-rejecting` через 30 с (`dualb6`, `dualb7`).
  3. После шага 1 открыть список чатов: счётчик комнаты вырос только на сообщения, не на принятый звонок.
- Измерено 2026-09-18 без владельца (`sahere1`, APK с починкой; правило приложение поставило само —
  `[PushService] Call select_answer push rule added`): ответ в 16:38:58.229, пуш в 16:39:03.235 —
  `answered on this device, leaving it`; разговор шёл до отбоя веба в 16:39:21, у веба `aOut` 4995 → 55393 байт.
- Измерено 2026-09-18 с владельцем (`ownerb1`, процесс Forta убит, звонок пришёл пушем, владелец ответил в Forta):
  `Accept pressed` в 18:17:41.138, пуш в 18:17:48.491 — `answered on this device, leaving it`; разговор шёл до отбоя
  веба. Шаг 1 подтверждён и с холодного старта.
- Измерено 2026-09-18 с владельцем (`ownerb3`, процесс Forta убит, Bastyon запущен, владелец ответил в Bastyon): рингер
  Forta с 18:23:00.707, веб соединился в 18:23:10;
  ```
  18:23:10.047 I/FortaPush: select_answer for 1789744979182SUl51Q6azQdOLyCR: answered on another device
  18:23:10.047 D/FortaPush: Call ended remotely (type=m.call.select_answer), tearing down incoming UI
  18:23:10.075 D/IncomingRinger: stop callId=1789744979182SUl51Q6azQdOLyCR
  18:23:10.092 I/CallTeardown: endCall reason=DISCONNECT
  ```
  Рингер снят через 28 мс после пуша; во время разговора сверху Bastyon, `MODE_IN_COMMUNICATION`; после отбоя и через
  35 с Forta не звонила, `MODE_NORMAL`. В прогоне `ownerb2` никто не ответил, и Forta отклонила звонок по таймауту 30 с,
  как раньше. Вариант «страница Forta заморожена в фоне» отдельно не гоняли: пуш-путь от состояния страницы не зависит.
- Измерено 2026-09-18 с владельцем (`ownerb4`, шаг 3): владелец обнулил счётчик чата и свернул Forta; веб позвонил,
  владелец ответил в Bastyon (пуш в 19:07:04.701 — `answered on another device`, рингер снят через 21 мс). Замороженная
  страница звонка не видела; после вывода Forta на список чатов (чат не открывали) счётчик комнаты по CDP — **1**. Сервер
  посчитал три события собеседника: `m.call.invite` (правило по умолчанию), `m.call.select_answer` (новое правило, пуш
  пришёл) и `m.call.hangup`. Без вычитания `select_answer` было бы 2. Единица — приглашение: так принятый на другом
  устройстве звонок считался и до этой правки (`hcount-rule`), новое правило значок не увеличило.
- Статус: ☑ шаги 1–3 проверены 2026-09-18 (`sahere1`, `ownerb1`, `ownerb3`, `ownerb4`)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-06 — TEST2 на Samsung и на вебе (forta.chat). Шаг «ответ на другом устройстве»: Forta 2 мин в фоне, TEST1 звонит, ответ на вебе TEST2 в 17:30:10.513 → на телефоне пуш 17:30:11.571 `select_answer … answered on another device`, `Call ended remotely (type=m.call.select_answer)`, `IncomingRinger: stop` через 1,07 с после ответа; после — MODE_NORMAL, Telecom пуст. Шаг «ответ здесь»: ответ на Samsung → `select_answer … answered on this device, leaving it`, разговор до отбоя веба через 15 с, веб TEST2 перестал звонить в момент `select_answer` (`sel.log`, `selans-*`, `selhere-*`).

### Forta, открытая из «Недавних», не звонит по завершённому звонку
- Коммит: `612fbb4e`
- Почему нужен человек: `RingerRelaunchPolicyTest` доказывает распознавание флага и место проверки в `onCreate`.
  Что Android действительно перезапускает рингер из карточки «Недавних» и что с починкой открывается приложение —
  видно только на аппарате.
- Найдено 2026-09-18 с владельцем (`ownerb3`): Forta была убита, рингер поднял пуш, на звонок ответили в Bastyon
  (18:23:10, рингер снят). В 18:25:01 владелец открыл Forta из «Недавних» — «а там звонок идёт»:
  ```
  18:25:01.085 I/HoneySpace.TaskView: onClick, tasks = [[id=21005 …
  18:25:01.106 I/ActivityTaskManager: START u0 {flg=0x34100000 cmp=com.forta.chat/.plugins.calls.IncomingCallActivity (has extras)}
  18:25:01.259 D/IncomingRinger: arm callId=1789744979182SUl51Q6azQdOLyCR
  18:25:31.259 W/IncomingRinger: no answer in 30s for 1789744979182SUl51Q6azQdOLyCR — auto-rejecting
  ```
  Когда рингер поднят пушем при мёртвом приложении, `IncomingCallActivity` — корень задачи, и задача хранит её intent
  с `callId` после `finish()`. Нажатие на карточку запускает рингер заново. От правила `select_answer` не зависит:
  то же после отбоя звонящего и после отклонения.
- Что изменилось: `IncomingCallActivity.onCreate` при `FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY` (в логе `0x00100000` в
  `flg=0x34100000`; запуски для звонка — `0x14000000` и `0x34000000`) открывает `MainActivity` и закрывается, не трогая
  рингер.
- На чём: Samsung SM-A528B ↔ веб TEST1, скрипт `scratchpad/run-recents-relaunch.sh` (нужен разблокированный телефон).
- Шаги:
  1. Forta смахнуть из «Недавних» (процесса нет). Веб звонит и через 12 с отменяет. Открыть Forta из «Недавних».
     - **Ожидается:** `onCreate: relaunched from Recents for <id> — opening the app`, сверху `MainActivity`, второго
       `IncomingRinger: arm` нет, `MODE_NORMAL`.
     - **Раньше:** рингер на 30 с (`ownerb3`).
- Измерено 2026-09-18 (`recents4`, APK `612fbb4e`, телефон разблокировал владелец): пуш поднял рингер в 18:42:02,
  скрипт ушёл в Bastyon, веб отменил звонок (рингер снят в 18:42:12), задача Forta осталась в «Недавних». Нажатие на
  карточку в 18:42:37.558 → `START … flg=0x34100000 … IncomingCallActivity` → в .637
  `onCreate: relaunched from Recents for 1789746121240rnYxIpYrFbfCKTcp — opening the app` → `MainActivity`; второго
  `IncomingRinger: arm` нет, `MODE_NORMAL`. Если рингер закрылся, будучи сверху (`recents3`), Android сам убирает
  задачу из «Недавних» — ошибка проявлялась только когда с рингера ушли в другое приложение.
- Статус: ☑ проверено 2026-09-18 (`recents4`)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — веб отменил через 3 с после набора: рингер Samsung не остался, у TEST2 в чате запись «Входящий звонок — Пропущен 20:33» (`cancel-history.png`), гейт зелёный; следующие звонки проходят (`redial`).

### Отменённый звонок не звонит снова, когда страница поздно получает пуш о входящем
- Коммит: `e059cc1e`
- Почему нужен человек: `ReportIncomingCancelledContractTest` доказывает, что `reportIncomingCall` сверяется с
  `CancelledCallStore` раньше, чем регистрирует звонок в Telecom. Гонку «пуш об отбое раньше, чем замороженная страница
  дочитала пуш о входящем» видно только на аппарате.
- Найдено 2026-09-18 на Samsung SM-A528B (`dual0`, стенд «Forta и Bastyon на одном телефоне», но от Bastyon не
  зависит). Forta долго была в фоне, веб TEST1 позвонил и через 25 с отменил:
  ```
  03:42:22.941 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
  03:42:23.406 I/Capacitor/Console: [interop:push] call push → ring
  03:42:23.416 I/Capacitor/Console: [NativeCallBridge] Call ended natively: 1789692117463HFvmhBQ6RgqGVaxK
  03:42:23.479 D/CallPlugin: reportIncomingCall: test3823818 (1789692117463HFvmhBQ6RgqGVaxK)
  03:42:23.701 D/CallConnectionService: onCreateIncomingConnection: callId=1789692117463HFvmhBQ6RgqGVaxK, …
  03:42:53.878 W/IncomingRinger: no answer in 30s for 1789692117463HFvmhBQ6RgqGVaxK — auto-rejecting
  ```
  Страница, приостановленная в фоне, прочла пуш о входящем уже после пуша об отбое, и JS зарегистрировал мёртвый звонок
  снова — телефон звонил ещё 30 с. Пуш-путь такой повтор отсекает (`CancelledCallStore`), путь через JS — нет. Похоже
  на жалобы «после завершения продолжает звонить Forta» (#809).
- Что изменилось: `CallPlugin.reportIncomingCall` не регистрирует звонок, который пуш-путь уже отметил завершённым.
- На чём: Samsung SM-A528B ↔ веб TEST1, скрипт `scratchpad/run-dual-observe.sh` (веб звонит, не дожидается ответа и
  отменяет через 25 с).
- Шаги:
  1. Свернуть Forta и подождать 2 мин, чтобы страница заморозилась. Веб звонит и через 25 с отменяет.
     - **Ожидается:** после `Call ended remotely` при позднем `call push → ring` строка
       `reportIncomingCall(<id>): the call already ended — not ringing`; повторного `onCreateIncomingConnection` и
       `IncomingRinger arm` нет; через 5 с сверху `MainActivity`, `MODE_NORMAL`.
     - **Раньше:** второй рингер ещё на 30 с (`dual0`).
- Измерено 2026-09-18 без владельца (`dual2`, APK `e059cc1e`): Forta 2 мин в фоне, веб отменил звонок в 03:50:45.
  Пуш об отбое закрыл рингер в 03:50:45.359; страница прочла пуш о входящем в 03:50:45.463 и вызвала
  `reportIncomingCall` в .487 — `the call already ended — not ringing`. Через 5 с сверху `MainActivity`, `MODE_NORMAL`,
  второго рингера нет.
- Найдено 2026-09-18 там же (`dualb6`, Forta 2 мин в фоне, звонок принят в Bastyon на том же телефоне): Forta звонила
  до таймаута рингера, отклонила звонок (`endCall reason=REJECT`), и через секунду страница прочла пуш о входящем и
  зазвонила второй раз — отклонение на этом телефоне в `CancelledCallStore` не попадало. Починено следующим коммитом:
  `onReject` (кнопка «Отклонить» и таймаут рингера) тоже отмечает звонок завершённым
  (`ReportIncomingCancelledContractTest.onReject_marksTheCallCancelled`).
- Измерено 2026-09-18 (`dualb7`, тот же сценарий на сборке с починкой): рингер отклонил звонок по таймауту в
  15:33:23.807, страница через 0,3 с вызвала `reportIncomingCall` — `the call already ended — not ringing`; второго
  звонка нет.
- Статус: ☑ шаг 1 проверен 2026-09-18 (отмена звонящим — `dual2`, отклонение по таймауту — `dualb7`)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — веб отменил через 3 с после набора: рингер Samsung не остался, у TEST2 в чате запись «Входящий звонок — Пропущен 20:33» (`cancel-history.png`), гейт зелёный; следующие звонки проходят (`redial`).

### Статус Tor опрашивается без повторной регистрации плагина
- Коммит: `fb151495`
- Почему нужен человек: `stores.test.ts` доказывает, что опрос не регистрирует плагин заново на подменённом Capacitor.
  Что предупреждение пропало из лога и индикатор Tor по-прежнему следует за демоном, видно только на аппарате.
- Найдено 2026-09-17 при разборе логов стенда (Samsung SM-A528B): каждые 2 с, всё время работы приложения и даже при
  Tor «Никогда», в logcat шло `Capacitor plugin "Tor" already registered. Cannot register plugins twice.`, следом ответ
  `getStatus`. Опрос статуса (`pollNativeStatus`, раз в 2 с) каждый раз заново вызывал `registerPlugin("Tor")`. Работе
  это не мешало — Capacitor отдаёт тот же плагин, — но строки вытесняли полезное из короткого буфера logcat.
- Что изменилось: опрос берёт статус через `torService.getStatus()`, у которого один зарегистрированный плагин. Частота
  опроса и разбор статуса не менялись.
- На чём: Android-аппарат с APK этого коммита, `adb logcat`.
- Шаги:
  1. Запустить приложение, Tor «Никогда», 1 мин.
     - **Ожидается:** строки `Capacitor plugin "Tor" already registered` нет.
     - **Раньше:** каждые 2 с.
  2. Включить Tor «Всегда», дождаться подключения, выключить.
     - **Ожидается:** индикатор Tor показывает подключение с процентами и возвращается в «выключен», как раньше.
- Измерено 2026-09-17 без владельца: Samsung SM-A528B (Android 14, WebView 151), APK `ee6e99a3`, Tor «Никогда».
  - Шаг 1 прошёл (`scratchpad/runs/torwarn1-phone.log`): холодный старт, 75 с logcat — строк `Capacitor plugin "Tor"
    already registered` 0 (до починки — каждые 2 с). Опрос статуса продолжается: 37 ответов `getStatus`
    (`"state":"STOPPED"`) за то же время.
  - Шаг 2 прошёл 2026-09-17 (`tormsg1`, `tor4`): «Всегда» → индикатор «Connected» и статус `started` за 15–26 с,
    «Никогда» → «Off» и `stopped`. За оба прогона в логе 0 строк `Capacitor plugin "Tor" already registered`.
- Статус: ☑ шаги 1–2 проверены 2026-09-17

### Собеседник узнаёт об отбое сразу, когда приложение смахнули посреди разговора
- Коммит: `696470e2`
- Почему нужен человек: `CallHangupSignalTest` доказывает цель и запрос (`PUT …/send/m.call.hangup`, `party_id` этого
  устройства, токен не попадает в строку), `CallHangupSignalContractTest` — где цель берётся, отправляется и
  забывается, `call-hangup-context.test.ts` — что JS отдаёт. Уходит ли запрос, пока система закрывает задачу, и
  принимает ли собеседник такой отбой, видно только на двух аппаратах.
- Найдено 2026-09-17 на стенде Samsung ↔ Pixel (`pamode2`, запись «Аудиорежим сбрасывается без JS-финализации»):
  после смахивания Forta из недавних посреди разговора второй телефон 29 с оставался в беззвучном звонке, пока звонок
  не закрывал сторож соединения. Смахивание уничтожает WebView, JS не успевает отправить `m.call.hangup`, а нативная
  часть отбой не отправляла.
- Что изменилось:
  - Пока звонок набирается и когда соединился, нативная часть читает из страницы через `evaluateJavascript`
    `window.__fortaCallHangupContext(callId)`. JS отдаёт комнату, звонок, `device_id` клиента (это `party_id` SDK),
    адрес сервера, токен доступа и признак Tor. Через данные вызова плагина это не передаётся: Capacitor пишет их в
    logcat отладочных сборок.
  - Токен хранится только в памяти до конца звонка и в лог не пишется.
  - При смахивании в разговоре `releaseOnTaskRemoved` сама отправляет `m.call.hangup` (через `127.0.0.1:8181`, если
    клиент ходит через Tor). Процесс не завершается, пока запрос в пути.
  - Сообщения о звонках в этих комнатах не шифруются SDK, поэтому запрос совпадает с тем, что отправил бы JS.
- На чём: Samsung SM-A528B (Android 14) ↔ Pixel 9 (Android 17), оба по Wi-Fi, APK с этим коммитом. Скрипт
  `scratchpad/run-pair-amode.sh` (`ONLY="swipe swipe_sam"`).
- Шаги:
  1. Samsung звонит, Pixel отвечает, через 10 с Forta на Pixel смахивают из недавних.
     - **Ожидается:** на Pixel `Task removed while a connection was live`, затем
       `CallHangupSignal: m.call.hangup for … → HTTP 200`; у Samsung `onHangupReceived()` и `endCall` в пределах
       ~2 с после смахивания. Через 30 с на обоих `MODE_NORMAL`.
     - **Раньше:** Samsung закрывал звонок через 29 с (`pamode2`).
  2. То же наоборот: Pixel звонит, Forta смахивают на Samsung.
  3. Свежий процесс: приложение остановлено и запущено заново, звонок на веб TEST1, Forta смахивают из недавних,
     пока веб ещё звонит (`scratchpad/run-dial-swipe.sh`).
     - **Ожидается:** цель отбоя взята уже при наборе, у веба `onHangupReceived()` в пределах секунды после
       смахивания.
     - **Раньше:** при наборе из свежего процесса контекста не было (`hswipe1`), отбой не ушёл бы.
  4. Tor «Всегда»: звонок и смахивание в разговоре при включённом Tor (`scratchpad/run-tor-session.sh`).
     - **Ожидается:** в логе `m.call.hangup … → HTTP 200 (attempt 1, tor=true)`, у веба звонок закрывается.
- Измерено 2026-09-17 без владельца (`hswipe1`, два круга; часы Pixel на 1,2 с впереди Samsung, задержки пересчитаны на
  одни часы):
  - Шаг 1 прошёл, 2 из 2. `m.call.hangup` ушёл с HTTP 200, Samsung получил отбой через 1,9 и 0,3 с после смахивания
    (до починки — 29 с):
    ```
    20:00:48.220 W/CallConnectionService: Task removed while a connection was live — disconnecting 1789664426232snoYqUcME9QvXMJM
    20:00:48.515 I/CallHangupSignal: m.call.hangup for 1789664426232snoYqUcME9QvXMJM → HTTP 200 (attempt 1)
    20:00:51.296 I/IdleProcessExit: Call over and nothing left to present — ending the process (call service destroyed)
    ```
  - Шаг 2 прошёл, 2 из 2: Pixel получил отбой через 0,55 и 0,45 с после смахивания на Samsung.
  - Процесс завершался через 3 с после ответа сервера — отправка успевала. Через 30 с после каждого звонка на обоих
    `MODE_NORMAL`.
  - Один раз (первый звонок после установки, Samsung звонит) при наборе JS не отдал контекст
    (`no hangup context from JS`); после соединения цель взята, отбой ушёл. Починено `6c459594`: провайдер ставится
    при старте звонка, а натив повторяет запрос через 2 с.
- Измерено 2026-09-17 без владельца, шаг 4 (`tor2`–`tor4`, Samsung ↔ веб TEST1). Шаг вскрыл две ошибки починки, обе
  исправлены:
  - Признак Tor приходил из JS и был ложным: страница знает только прокси, настроенный при входе, а Tor включали
    посреди сессии (`tor2`: цель отбоя с `viaTorProxy=false` при работающем демоне). Отбой ушёл бы мимо Tor и раскрыл
    бы адрес. Теперь маршрут решает натив — по сохранённому режиму, состоянию демона и `TorRouteDecider`, как и
    остальной трафик приложения.
  - Запрос к прокси шёл как к обычному HTTP-прокси, и прокси его не принял (`tor3`: две попытки, `IOException`).
    Локальный прокси принимает адрес в пути — `http://127.0.0.1:8181/{encodeURIComponent(url)}`, как в
    `public/service-worker.js`. После правки (`tor4`):
    ```
    23:46:29.173 W/CallConnectionService: Task removed while a connection was live — disconnecting 1789677966046kZ6lzTqWb6QM5ife
    23:46:29.853 I/CallHangupSignal: m.call.hangup for 1789677966046kZ6lzTqWb6QM5ife → HTTP 200 (attempt 1, tor=true)
    ```
    Веб закрыл звонок сразу после этого.
- Измерено 2026-09-17 без владельца, шаг 3 (`dswipe4`, APK `6c459594`): Samsung ↔ веб TEST1. Процесс остановлен и
  запущен заново, набор через 8 с после старта — цель отбоя взята через 4 с при наборе
  (`hangup target ready`). Смахивание, пока веб звонил:
  ```
  22:53:37.797 W/CallConnectionService: Task removed while a connection was live — disconnecting 1789674804228eEQ19IL1f8H6l0ty
  22:53:38.098 I/CallHangupSignal: m.call.hangup for 1789674804228eEQ19IL1f8H6l0ty → HTTP 200 (attempt 1)
  ```
  У веба `onHangupReceived()` в 22:53:38.065 (часы Mac), рингер погас — меньше секунды после смахивания.
  - Замечено на стенде: пока телефон заблокирован, экран звонка показан поверх блокировки, и система игнорирует
    «Домой» и «Недавние» — смахнуть приложение в это время нельзя (`dswipe2`, `dswipe3`).
  - Не закрыто этой починкой: `kill -9` процесса посреди разговора — отправлять отбой некому, собеседник по-прежнему
    ждёт ~35 с.
- Статус: ☑ шаги 1–4 проверены 2026-09-17
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — смахивание из «Недавних» на 10-й секунде разговора: `CallHangupSignal: m.call.hangup … HTTP 200` через 0,9 с, веб увидел завершение через 1,3 с, задачи нет, MODE_NORMAL, Telecom пуст (`swipe-logcat.txt`, `swipe-web.jsonl`).
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-06 — то же под Tor «Всегда»: смахивание посреди разговора, `CallHangupSignal: m.call.hangup … HTTP 200 (attempt 1, tor=true)` через 2,4 с, веб увидел завершение через 3 с (`torswipe-logcat.txt`); отбой нативной части идёт через Tor, как и весь трафик приложения (`5dbad8be`).

### Слот Telecom по callId
- Коммит: dac97dcb
- Почему нужен человек: contract-тест доказывает вложенные extras и
  проверку id у трёх читателей, `CallSlotPolicyTest` — правило. Не
  доказано: что Telecom на реальных прошивках доносит вложенный bundle
  (лог `onCreateOutgoingConnection: callId=<непустой>`) и что второй
  входящий во время разговора больше не рвёт разговор (нужна третья
  сторона).
- На чём: Pixel ↔ Samsung + веб как третий звонящий, обе сборки. Шаги —
  F32 в `docs/call-fix-checklist.md`.
- Шаги:
  1. Исходящий с Pixel: в логе непустой callId.
     ✅ 2026-09-09 на Samsung SM-A528B (Android 14):
     `onCreateOutgoingConnection: callId=1788954840884hVNAUhH8ehEk5JZ7`.
  2. Второй входящий с веба в разговоре: «занято» второму, разговор
     живёт, строка `leaving it` в логе; после конца — `MODE_NORMAL`.
     Измерено 2026-09-10 на Samsung SM-A528B ↔ веб TEST1 + веб
     `test23438111`, сборка `f83b30e7` с FCM (логи
     `scratchpad/runs/3way-decline2-*`, `3way-accept1-*`).
     - «Занято» второму — да: JS отправил `m.call.reject` через 21 мс после
       приглашения, обе регистрации в Telecom получили `reporting busy`.
     - Разговор жив, после конца — `MODE_NORMAL`.
     - Строки
       `reportCallEnded(<id второго>): slot holds <id первого>, leaving it` нет
       ни в одном прогоне. В этом сценарии ей и неоткуда взяться: ветка
       `hasLiveCall` в `call-service.ts` отклоняет второй звонок без
       `finalizeCall` (так задумано, см. комментарий там), поэтому
       `reportCallEnded` для него не вызывается. Проверку id в
       `reportCallEnded` на аппарате ничто не задело — её доказывает только
       `CallSlotContractTest`.
- Измерено 2026-09-17 без владельца на текущей сборке (`busyring2`, APK `6c459594`): Samsung ↔ веб TEST1 (A) +
  веб `test23438111` (B), скрипт `scratchpad/run-busy-ring.sh`. A в разговоре, B звонит через 35 с:
  ```
  22:57:13.902 I/FortaPush: Call 1789675033169HiiwhCks4Mzfg38E while 1789674997347q6QaNvlNVAzMZPNA is established — not ringing
  22:57:13.933 W/CallConnectionService: Incoming call while a call is established — reporting busy
  ```
  Экран входящего для B не поднимался, рингер не armed, разговор A жив (входящие байты 25 406 → 27 666 за 10 с).
  После отбоя A — `endCall reason=DISCONNECT`, затем `MODE_NORMAL`.
- Статус: ☑ шаг 1 проверен 2026-09-09; шаг 2 проверен 2026-09-10 и повторно 2026-09-17. Строка
  `reportCallEnded(<id>): slot holds <id>, leaving it` на аппарате недостижима: `hasLiveCall` в `call-service.ts`
  отклоняет второй звонок без `finalizeCall`, поэтому `reportCallEnded` для него не вызывается. Саму проверку id
  держит `CallSlotContractTest`

### Событие о завершившемся звонке не роняет текущий (push-путь)
- Коммит: `0acd1dae`
- Почему нужен человек: `callEnded`/`callDeclined` для соединения, созданного из
  пуша, приходят с `call_id`, в который этот homeserver кладёт event_id — он
  никогда не равен Matrix callId. Сверка идёт по комнате, а сам push-путь на
  локальной сборке недоступен: `google-services.json` в ней нет, все локальные
  звонки идут через `/sync`, где идентификаторы совпадают. Нужен release-APK из
  CI.
- На чём: реальный аппарат, release-сборка из CI (workflow «Android Test APK»).
- Шаги:
  1. Свернуть приложение, дождаться звонка через пуш (рингер из FCM).
  2. Отклонить звонок с нативного рингера.
     **Ожидается:** звонок завершается, в логе **нет** строки
     `callDeclined names … — ignoring` (отказ обязан дойти: id несравним, но
     комната совпадает).
  3. Известный незакрытый случай — записан здесь, чтобы не искать заново: два
     звонка **в одной комнате** внахлёст, где завершившийся создан из пуша. Их
     нечем различить, событие проходит, и JS кладёт трубку более новому звонку.
- Измерено 2026-09-10 на Samsung SM-A528B, локальная сборка с
  `google-services.json` (`scratchpad/runs/push-decline-*`,
  `push-decline-home-*`):
  - Предпосылка записи на этом homeserver сейчас не держится: `call_id` в пуше
    равен Matrix callId (`Call invite: callId=1789062887111e0D8kGYsMSy6q8ZN,
    eventId=$24trg…`), event_id приходит отдельным полем. Сверка по комнате,
    ради которой запись заведена, в обоих прогонах не понадобилась — id
    совпали точно.
  - Шаг 2, JS мёртв (приложение смахнуто): рингер из FCM, «Отклонить» →
    `onReject`; после холодного старта `[call-service] Pre-rejected incoming
    call, calling reject()` и `m.call.reject` через 4,1 с после `onReject`.
    Строк `— ignoring` нет. Событие в JS не приходило — отказ доехал меткой, а
    не через слушатель.
  - Шаг 2, JS жив (Home): `onReject` → `[NativeCallBridge] Call declined:
    <id>` через 25 мс → `m.call.reject` ещё через 13 мс. Строк `— ignoring`
    нет. Попутно найден дубль регистрации в Telecom — см. «Повторная
    регистрация звонящего вызова не завершает его в JS».
  - Не проверено: сам путь с несравнимыми id (event_id против callId) — на
    этом homeserver его сейчас не воспроизвести; шаг 3.
- Статус: ☑ шаг 2 прошёл 2026-09-10 в обе стороны (JS жив и JS мёртв), строк `— ignoring` нет. Шаг 3 и путь с
  несравнимыми id закрыты решением 2026-09-17 как недостижимые на этом homeserver: `call_id` в пуше равен Matrix
  callId

### Завершение соседнего соединения не роняет звонок в той же комнате
- Коммит: `06389f92`
- Почему нужен человек: нужны два соединения **в одной комнате**, наложенные во
  времени, где завершившееся создано пушем (его id — event_id, с Matrix callId
  не сравним). Юнит-тесты закрывают правило; воспроизведение требует пуша.
- На чём: реальный аппарат, release-сборка из CI, второй аккаунт.
- Что именно закрыто: если JS усыновил свой звонок по метке с **точным**
  совпадением id — то есть соединение под ним заведено по Matrix callId
  (маршрут `/sync`), — то push-событие о завершении из той же комнаты заведомо
  про другое соединение и отбрасывается.
  Обратный случай (свой звонок тоже создан пушем) **не закрыт сознательно**:
  сопоставить его по комнате — значит угадать, а неверно записанный ключ
  навсегда заглушил бы teardown собственного звонка, то есть привёл бы к
  «залипанию в режиме звонка» — худшей из двух ошибок. Подробности в шапке
  `native-call-event-scope.ts`.
- Шаги:
  1. Звонок из комнаты R по `/sync` (приложение открыто), принять.
  2. Пока разговор идёт, добиться push-соединения из той же комнаты R (второй
     входящий, Telecom отвечает BUSY) и дождаться его завершения.
  3. **Ожидается:** разговор жив; в логе `callEnded names $… , but JS holds …`.
     **Раньше:** событие о чужом push-соединении нельзя было отличить от
     события о своём звонке (одна комната), и JS клал трубку.
  4. Обратная проверка, что teardown не потерян: принять звонок и завершить его
     **с гарнитуры или из системного экрана звонка** (не из приложения) — JS
     обязан завершить звонок, аудиорежим вернуться в `MODE_NORMAL`.
- Измерено 2026-09-10 на Samsung SM-A528B, сборка `f83b30e7` с FCM (логи
  `scratchpad/runs/3way-decline2-*`, `3way-accept1-*`).
  - Шаги 1–3 на этом homeserver не воспроизводятся. Пуш теперь несёт Matrix
    callId, а не event_id (см. «Повторная регистрация звонящего вызова…»):
    соединение из пуша заведено под тем же id, что и звонок в JS. Id события
    и звонка сравнимы, и `nativeCallEventAppliesTo` решает по точному
    равенству раньше, чем доходит до ветки `nativeKey`, ради которой фикс.
    Эта ветка срабатывает только для id вида `$…`.
  - Второй входящий во время разговора соединения не создаёт вовсе: Telecom
    отвечает BUSY на обе регистрации, так что `callEnded` о нём не приходит.
  - Шаг 4 (завершить с гарнитуры) переносится в сессию с AirPods.
- Статус: ☒ шаги 1–3 на этом homeserver недостижимы (решение 2026-09-17): пуш несёт Matrix callId, а не event_id,
  поэтому ветка сравнения по комнате не включается, и второй входящий в разговоре соединения не создаёт вовсе —
  Telecom отвечает BUSY. Правило закрыто юнит-тестами; вернуться, если homeserver начнёт присылать event_id. Шаг 4
  (завершение с гарнитуры) — 2026-09-22 (`air2`) на связке AirPods Pro 2 + Samsung Android 14 не выполним: нажатие и
  удержание ножки в разговоре гарнитура отвечает отрывистыми гудками отказа, в системном логе ни `BT - hanging up`, ни
  иной команды от гарнитуры нет (ответ с ножки тем же сервисом `BluetoothInCallService` работает). Это уровень
  Android/гарнитуры, не Forta; шаг закрыт как недостижимый на этой связке

### Решение на рингере не теряется из-за метки другого звонка
- Коммит: `f6c12385`
- Почему нужен человек: состояние собирается только через пуш и только когда
  Telecom **отказал** новому звонку (BUSY, потому что слот занят разговором) —
  на локальной отладочной сборке пуша нет. Правило (`PendingCallMarker.seeded`)
  закрыто юнит-тестами; на аппарате проверяется, что путь действительно такой.
- На чём: реальный аппарат, release-сборка из CI, три аккаунта.
- Шаги:
  1. Аккаунт A звонит, ответить, говорить (метка звонка A стоит и не снимется,
     пока разговор идёт).
  2. Аккаунт B звонит из **другой** комнаты — приходит пуш, рингер поверх
     разговора, Telecom отвечает BUSY.
  3. Нажать «Принять» на рингере B.
     **Ожидается:** метка `pendingAnswer` теперь принадлежит звонку B. Если
     сразу после этого WebView перезапустится (или процесс переживёт перезапуск
     JS), при старте в логе `Pending answer queued` должен стоять **id звонка
     B**.
     **Раньше:** `seedPendingAnswerIfEmpty` видел непустую метку A и не писал
     ничего — решение пользователя терялось, а при следующем старте JS
     переигрывалась метка звонка A.
  4. Проверить, что обычный путь не сломан: одиночный входящий по пушу,
     «Принять» → звонок отвечается, в логе одна метка со своим id.
  5. Зеркальная половина того же дефекта — стирание чужой метки. Пока метка
     звонка A не прочитана, показать рингер звонка B и **отклонить** его (а во
     втором прогоне — дать звонящему B положить трубку самому, чтобы сработал
     `dismissByRemote`).
     **Ожидается:** метка звонка A на месте; при следующем старте JS
     переигрывает именно её.
     **Раньше:** обе ветки делали `pendingAnswer = PendingCallMarker.NONE`
     без разбора и выбрасывали ответ, который пользователь уже дал.
- Измерено 2026-09-10 на Samsung SM-A528B ↔ веб TEST1 + веб `test23438111`,
  сборка `f83b30e7` с FCM (логи `scratchpad/runs/3way-accept1-*`,
  `3way-decline2-*`).
  - Шаги 1–2 проходят: A в разговоре, пуш B из другой комнаты, рингер поверх,
    BUSY.
  - Шаги 3 и 5 на этой сборке так, как описаны, не воспроизводятся: во время
    разговора метки звонка A уже нет. `reportCallConnected` снимает её, как
    только ответ ушёл в сеть (`retirePendingMarkersForCall(it.callId, null)` в
    `CallPlugin.kt`). В `3way-accept1` это случилось через 2,4 с после
    `onAnswer` A (22:38:06.189 → 22:38:08.599), а «Принять» на рингере B нажато
    через 41 с. Метка B ложится в пустой слот — старый
    `seedPendingAnswerIfEmpty` сделал бы то же самое, так что прогон фикс не
    отличает. С «Отклонить» (`3way-decline2`) то же: метка A снята задолго до
    нажатия. Окно в 2,4 с между ответом A и соединением через adb не поймать:
    второй пуш и тап занимают больше.
  - Шаг 4 проходит: одиночный входящий по пушу (A) отвечен с рингера,
    `matrixCall ready, answering (matchById=true, matchByRoom=false)`.
- Статус: ☒ на этом homeserver шаги 3 и 5 недостижимы (решение 2026-09-17). Метку звонка A снимает
  `reportCallConnected` через 2,4 с после ответа, а второй пуш и тап на рингере занимают больше; через adb в это окно
  не попасть. Шаги 1, 2 и 4 прошли 2026-09-10. Правило закрыто `PendingCallMarker.seeded`; вернуться, если метка
  начнёт жить весь разговор

### Перезвон сразу после звонка доходит и звонит
- Коммит: `d8a52a0d`
- Почему нужен человек: то, что `finalizeCall` зовёт `retirePendingMarkers`
  первым шагом, что гашение матчит и callId, и roomId, и что комната
  передаётся только когда в ней нет другого живого звонка, закрыто
  юнит-тестами
  (`native-call-bridge.pending-marker.test.ts`, `finalize-call.test.ts`,
  `PendingCallMarkerTest`, `PendingMarkerStampContractTest`). Не закрыто ничем:
  что метод плагина реально доезжает до Kotlin через Capacitor, и что сквозные
  сценарии на аппарате действительно чинятся.
- На чём: реальный аппарат + второй собеседник (веб-клиент годится).
- Шаги:
  1. **Сторона отказа.** Позвонить и не отвечать, дать рингеру сработать на
     30-й секунде (`no answer in 30s … auto-rejecting` -> `onReject`).
     Перезвонить из той же комнаты через 10-15 секунд. Аппарат обязан
     зазвонить: `onCreateIncomingConnection` с новым callId и
     `IncomingRinger: arm`, без строки `[call-service] Pre-rejected incoming
     call` — до фикса она была именно здесь.
  2. **Сторона ответа.** Позвонить, снять трубку, поговорить пару секунд,
     положить. Перезвонить из той же комнаты через 10-15 секунд. Аппарат
     обязан **зазвонить**, а не снять трубку сам: в логе не должно быть
     `[call-service] Pre-accepted incoming call, skipping ringer`. Это тот
     самый симптом «я не снимал трубку — она сама снялась».
  3. В обоих случаях в логе рядом с завершением видно
     `NativeCall … retirePendingMarkers`.
  4. **Известный остаток, чинить не в этой правке.** Если Telecom пришлёт
     `onAnswer` повторно уже после того, как `finalizeCall` отработал для
     этого callId, метка перезапишется, а повторный `finalizeCall` для того же
     callId — no-op в течение 30 секунд, и гасить будет некому. Живёт до
     истечения TTL метки, то есть не дольше минуты.
  5. **Второй известный остаток, чинить не в этой правке.** Правило «в комнате
     нет другого живого звонка» опирается на то, что JS узнал о новом звонке
     раньше, чем завершился старый. Нативный экран может опередить: если
     пользователь примет второй звонок до того, как JS о нём услышал, и ровно
     тогда завершится первый, метка второго будет стёрта. Последствие мягче
     исходных симптомов — телефон зазвонит повторно, а не снимет трубку сам.
     Воспроизвести на стенде не удалось: нужен реальный стык Telecom и FCM.
  7. **Проверено 2026-09-10** на Samsung SM-A528B, шаги 1-3 (лог
     `scratchpad/runs/accept-race-144354.log`) — четыре звонка подряд **из
     одной комнаты**, попеременно ответ и отказ, каждый следующий звонил сам:

     ```
     14:44:30.898 arm  …VrMIzeK7aqGX8i9X
     14:45:00.705 onAnswer …VrMIzeK7aqGX8i9X          ← ответили
     14:45:45.502 arm  …MvY7EdAW4s0uR7AL              ← перезвон ЗВОНИТ (шаг 2)
     14:46:15.493 onAnswer …MvY7EdAW4s0uR7AL
     14:47:02.469 arm  …H8ujNKvZge7F72SD
     14:47:32.471 Decline pressed → onReject          ← авто-отказ на 30-й с
     14:48:17.481 arm  …tYEweeg1Vl6fvMiw              ← перезвон ЗВОНИТ (шаг 1)
     ```

     Ни одной строки `Pre-accepted` / `Pre-rejected` во всём логе. Шаг 3 тоже
     виден напрямую — метод действительно доезжает до Kotlin через Capacitor:
     `To native (Capacitor plugin): pluginId: NativeCall, methodName:
     retirePendingMarkers` с `methodData: {"callId":"…","roomId":"…"}` рядом с
     каждым завершением. Поправка к шагу 1: авто-отказ пишет не `no answer in
     30s`, а `Decline pressed` — это отсчёт `IncomingCallActivity`, который
     зовёт `decline()`.
  6. **Только на сборке из CI.** Повторить шаги 1-2 так, чтобы звонок пришёл
     через push: приложение убито, экран заблокирован. Это отдельный путь —
     соединение тогда ключуется event_id, и до правки гашение на нём было бы
     инертным. Локальная отладочная сборка сюда не годится: в ней нет
     `google-services.json`, а значит нет и FCM, и все локальные прогоны идут
     через `/sync`, где идентификаторы совпадают.
- Шаг 6 (перезвон по пушу) не проверен: прогон 2026-09-10
  (`scratchpad/runs/push-redial-reject-*`, сборка `f83b30e7` с FCM) упёрся в
  другой дефект. Первый звонок пришёл пушем в процесс, оставшийся от прошлого
  push-звонка, чей рингер смахнули из «недавних». Система убила процесс через
  14 мс после `Push received`: уведомление уже выставлено, а до
  `IncomingCallActivity` и `addNewIncomingCall` дело не дошло, звонок не
  зазвонил.
  ```
  21:32:57.974 D/FortaPush(21491): Push received: …
  21:32:57.977 I/FortaPush(21491): Call invite: callId=1789065175857OSZU7xbKuVQkSyKg, …
  21:32:57.981 I/NotificationManager(21491): com.forta.chat: notify(2075940556, forta_push, Notification(channel=incoming_call_v2 …
  21:32:57.988 I/ActivityManager: Killing 21491:com.forta.chat/u0a294 (adj 905): remove task
  21:32:58.013 W/ActivityManager: Scheduling restart of crashed service com.forta.chat/.FortaFirebaseMessagingService in 1000ms for start-requested
  ```
  Сервис поднялся в новом процессе, но сообщение повторно не пришло. Второй
  звонок прогона попал уже в новый процесс, зазвонил и отклонился по 30-секундному
  сроку — перезвон проверять было не на чем. Задач приложения в «недавних» в
  момент убийства не было и никто их не удалял; похоже на отложенное системой
  убийство за задачу рингера, смахнутую, пока процесс был занят звонком.
  Воспроизведено повторно (`push-hangup2-*` → `kill-repro1-*`, скрипты
  `run-push-hangup.sh` и `run-push-kill-repro.sh`): `Killing 25771 … remove
  task` через 3 мс после `notify`, ни `onCreateIncomingConnection`, ни `arm`.
  Починка — `33868ae2`, запись «Процесс со смахнутым звонком не съедает
  следующий push-звонок».
  Перепроверено 2026-09-14 на сборке `044f25f5` (`ph2` → `kr2`): процесс со
  смахнутым рингером завершился сам через 3 с после `Ring timeout`, следующий
  push-звонок поднял новый процесс и зазвонил (`onCreateIncoming=1 arm=1`).
- Шаг 6 с заблокированным экраном проверен 2026-09-10 (UTC) на Samsung
  SM-A528B (Android 14), сборка `f83b30e7` с FCM, звонящий — веб TEST1.
  Скрипт `scratchpad/run-push-redial-lock.sh`, логи
  `scratchpad/runs/push-redial-lock-{reject,answer}-*`. Приложение не
  смахивается из «недавних» — это задевает дефект выше: Home и `am kill`,
  процесс мёртв, телефон блокирует владелец. Оба звонка каждой пары пришли
  пушем: A — в мёртвый процесс, B — в процесс, поднятый пушем A. Рингер
  поднимался поверх блокировки.
  - **Сторона отказа.** На 30-й секунде рингер сам отклонил A; B через 21 с
    зазвонил:
    ```
    01:15:17.593 I/FortaPush: Call invite: callId=1789078516251WNPN7RSrv2KYhrzU, …
    01:15:18.111 D/IncomingRinger: arm callId=1789078516251WNPN7RSrv2KYhrzU
    01:15:48.112 W/IncomingRinger: no answer in 30s for 1789078516251WNPN7RSrv2KYhrzU — auto-rejecting
    01:15:48.134 D/CallConnection: onReject: callId=1789078516251WNPN7RSrv2KYhrzU, roomId=!XfcsFwyJkEXLRTnPzc:matrix.pocketnet.app
    01:15:54.360 I/Capacitor/Console: [call-service] Pre-rejected incoming call, calling reject(): 1789078516251WNPN7RSrv2KYhrzU
    01:16:08.908 I/FortaPush: Call invite: callId=17890785682588A5chUn7rfzoyZeL, …
    01:16:09.122 D/IncomingRinger: arm callId=17890785682588A5chUn7rfzoyZeL
    ```
    `Pre-rejected` назвал только A: JS после холодного старта отправил отказ
    за A по его собственной метке. Для B — `arm`, ни `Pre-rejected`, ни
    `Pre-accepted`, ни `onAnswer`; веб положил B примерно через 24 с.
  - **Сторона ответа.** «Принять» на рингере A (`adb input tap`) при
    заблокированном экране; веб положил A в 01:18:40; B через 13 с зазвонил,
    а не ответился сам:
    ```
    01:18:03.506 D/IncomingRinger: arm callId=17890786812305IsmC4Ol2lkj2x57
    01:18:13.642 D/CallConnection: onAnswer: callId=17890786812305IsmC4Ol2lkj2x57, roomId=!XfcsFwyJkEXLRTnPzc:matrix.pocketnet.app
    01:18:19.824 I/Capacitor/Console: [call-service] Pre-accepted incoming call, skipping ringer: 17890786812305IsmC4Ol2lkj2x57
    01:18:21.214 D/Capacitor/Console: sendEvent of type m.call.answer in !XfcsFwyJkEXLRTnPzc:matrix.pocketnet.app …
    01:18:40.679 I/CallTeardown: endCall reason=DISCONNECT callId=17890786812305IsmC4Ol2lkj2x57 …
    01:18:53.975 I/FortaPush: Call invite: callId=1789078733276ij6MxAfkf1NqzpnM, …
    01:18:54.192 D/IncomingRinger: arm callId=1789078733276ij6MxAfkf1NqzpnM
    ```
    `Pre-accepted` назвал только A — это его собственный ответ, доведённый
    JS после холодного старта: от «Принять» до `m.call.answer` 7,6 с, у веба
    `connected/stable`. Для B — `arm`, ни `onAnswer`, ни `Pre-accepted`; веб
    положил B примерно через 24 с.
  - Гашение меток видно на каждом завершении (`To native … pluginId:
    NativeCall, methodName: retirePendingMarkers`).
- Статус: ☑ шаги 1-3 проверены на реальном Samsung SM-A528B (Android 14,
  WebView 151) 2026-09-09, звонящий — веб-клиент из той же комнаты, ответ на
  входящий подан через `adb input tap`.
  **Сторона ответа**, 21:17:46-21:18:20: `onCreateIncomingConnection` ->
  `IncomingRinger: arm` -> `onAnswer` -> при завершении
  `NativeCall.retirePendingMarkers {"callId":"1788977864809EhmZOJxf82ayh361",
  "roomId":"!XfcsFwyJkEXLRTnPzc:matrix.pocketnet.app"}` -> перезвон через 13 с
  дал `onCreateIncomingConnection` с новым callId и `arm`, строки
  `Pre-accepted incoming call, skipping ringer` нет. Это тот самый симптом
  «я не снимал трубку — она сама снялась».
  **Сторона отказа**, 21:19:33-21:20:16: `arm` -> `no answer in 30s …
  auto-rejecting` -> `onReject` -> `CallTeardown: endCall reason=REJECT …
  audioMode=1 … actions=[]` -> `retirePendingMarkers` с той же парой ключей ->
  перезвон через 12 с зазвонил, строки `Pre-rejected incoming call` нет.
  В обоих прогонах `roomId` в запросе присутствует — правило «в комнате нет
  другого живого звонка» разрешило широкий матч, а это ровно та ветка, без
  которой гашение было бы инертным на push-пути.
  Шаг 4 (остаток) ☐ не проверен. Push-шаг (6 в списке) проверен 2026-09-10
  с заблокированным экраном на сборке `f83b30e7` с FCM — блок выше.
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — три звонка подряд с одной страницы с паузой 1 с после отбоя: все три соединились (18,7 / 14,1 / 14,1 с), рингер каждый раз, гейт зелёный (`redial-web.jsonl`).

### Возраст метки pendingAnswer/pendingReject доезжает до JS
- Коммит: `e67f3863`
- Почему нужен человек: политика сопоставления покрыта
  `pending-call-marker.test.ts`, а прошивка стамп-сеттеров —
  `PendingMarkerStampContractTest`. Не покрыто ничем: что `ret.put("atMs", Long)`
  на JSObject доезжает в WebView числом, а не строкой, и что сквозной сценарий
  действительно чинится на аппарате.
- На чём: реальный аппарат + второй собеседник (веб-клиент годится).
- Шаги:
  1. Позвонить на аппарат и **не отвечать** — дать рингеру самому сработать на
     30-й секунде. В логе должно быть
     `IncomingRinger: no answer in 30s … — auto-rejecting` и `onReject`
     (именно этот путь пишет метку; если звонящий положил трубку первым, будет
     `reason=DISCONNECT` и метки не будет — тогда повторить).
  2. Подождать больше минуты и позвонить снова из той же комнаты.
  3. Аппарат обязан **зазвонить**: в логе есть `onCreateIncomingConnection`
     с новым callId и `IncomingRinger: arm`. Строки
     `[call-service] Pre-rejected incoming call` быть не должно.
  4. Отдельно: сразу после шага 1 позвонить снова в пределах минуты — тут
     старое поведение допустимо и звонок может быть отклонён по roomId; это
     осознанный компромисс ради холодного старта из пуша.
- Статус: ☑ шаги 1-3 проверены на реальном Samsung SM-A528B (Android 14,
  WebView 151) 2026-09-09, звонящий — веб-клиент из той же комнаты.
  Шаг 1, 19:11:26-19:11:57: `onCreateIncomingConnection callId=…VHB5Prgj7wvcs3uW`,
  `IncomingRinger: arm`, затем `no answer in 30s … auto-rejecting` -> `onReject`
  -> `CallTeardown: endCall reason=REJECT … audioMode=1 … actions=[]`. Живое
  приложение при этом само отправило `m.call.reject` через
  `[NativeCallBridge] Call declined`, так что метку никто не потребил — ровно
  то состояние, из которого раньше ломался следующий звонок.
  Шаги 2-3, 19:15:37 (метке 3 минуты, то есть больше TTL): `handleIncomingCall`
  прошёл насквозь без строки `Pre-rejected incoming call`, дальше
  `onCreateIncomingConnection callId=…tw7II5UU5wJ1O0sv` + `IncomingRinger: arm`
  + `MODE_RINGTONE` — аппарат зазвонил. `atMs` доезжает до JS числом: иначе
  сравнение возраста не сработало бы и звонок был бы отклонён по roomId.
  Шаг 4 проверен там же, 19:20:29-19:21:12, и подтвердил компромисс в полный
  рост: звонок А зазвонил и авто-сбросился в 19:20:59, перезвон через 13 секунд
  дал `[call-service] Pre-rejected incoming call, calling reject():
  …wZRHj3xutBX8VHfI` без `onCreateIncomingConnection` и без рингера. То есть
  «не успел взять трубку, звонящий сразу перезвонил» = второй звонок молча не
  доходит. Приложение при этом было живым и уже отправило `m.call.reject` само
  через слушатель `callDeclined`, так что метка была чистым остатком.
  Починено гашением обеих меток в `finalizeCall` — единственной точке, через
  которую проходит любой путь завершения. Гасится по callId **или** roomId:
  соединение, созданное из пуша, ключуется `data["call_id"] ?: data["event_id"]`,
  а этот homeserver кладёт в `call_id` именно event_id, который с Matrix
  callId не совпадает никогда — так что по одному callId гашение на push-пути
  было бы полностью инертным, а push и есть основная поверхность звонка.
  Проверка — в записи «Перезвон сразу после звонка доходит и звонит».

### Одна камера на исходящий видеозвонок
- Коммит: 4c23a27b
- Почему нужен человек: `TrackAttachPolicyTest` доказывает правило выбора
  соединений, `TrackAttachContractTest` — что `CallActivity` только
  привязывает превью, что `startLocalVideo` под `mediaLock` и что все
  `addTrack` локальных треков идут через одну точку.
  Не доказано: что гонка main-поток (`CallActivity`) ↔ plugin-поток
  (`startLocalMedia`) на реальном аппарате перестала открывать камеру дважды,
  и что картинка и звук в видеозвонке доходят в обе стороны на реальных
  камерах и OEM-энкодерах. Эмулятор: прогон 2026-09-08 (исходящий
  видеозвонок callA→callB, подсчёт `Local video started` в logcat) не
  завершён — хост дважды зависал и перезагрузился до ответа callB;
  эмуляторного подтверждения нет, только тесты.
- На чём: Samsung ↔ Pixel, обе сборки, реальная камера. Шаги и логи — F28
  в `docs/call-fix-checklist.md`.
- Шаги:
  1. 3 видеозвонка Pixel→Samsung и 3 Samsung→Pixel по 20 с.
  2. У звонящего в логе ровно одна `Local video started with camera` на
     звонок и по одной `attached video track` на соединение; нет ошибок
     камеры.
  3. Все 6 звонков с картинкой и звуком в обе стороны.
- Измерено 2026-09-10 на Samsung SM-A528B (Android 14) ↔ веб TEST1, сборка с
  `87e8dd1b`: до этого коммита исходящий видеозвонок с Android не соединялся
  вовсе (запись «Исходящий видеозвонок с Android соединяется»). Логи
  `scratchpad/runs/video-out3-*` и `video-say-*`, скрипт
  `scratchpad/run-video-out.sh`. Только Samsung→веб, 4 звонка по 20 с.
- Шаг 2, звонящий Samsung: в каждом звонке ровно одна
  `Local video started with camera` и одна `attached video track` (соединение
  одно), `startLocalVideo(reuse)` нет:
  ```
  19:14:33.353 NativeWebRTCManager: Local video started with camera: 1 (peerId=, pcs=0)
  19:14:33.522 NativeWebRTCManager: [pc_1_1789056873369] createPeerConnection: attached video track
  19:14:57.718 CameraCapturer: Stop capture done
  19:14:57.720 Camera2Session: Stop camera2 session on camera 1
  ```
  Камера открывается раньше соединения (`pcs=0`) и цепляется к нему в
  `createPeerConnection`. `CameraAccessException` — 0, строк
  `Camera2Session`/`CameraCapturer` с `error`/`failed` — 0. `notifyError` с
  кодами 4 и 5 (10–12 на звонок) приходят только через 53–109 мс после
  `Stop capture done` — кадры, застигнутые остановкой. Строки `CHIUSECASE` —
  шум HAL Qualcomm, не ошибки. Второй `Stop capture done` в той же
  миллисекунде пишет `dispose` с `No session open`, а не вторая камера.
- Шаг 3, Samsung→веб: у веба за 20 с 262–266 декодированных кадров, разрешение
  доходит до 640×360 (звонок 1) и 960×540 (звонки 2–4). У телефона через 12 с
  после соединения 243–248 кадров и 34,7–37,5 КБ звука от веба. Звук с
  телефона в тихой комнате — 1,9–2,0 КБ за 20 с: видеозвонок идёт на громкой
  связи, шумоподавление Samsung глушит тишину, работает DTX. С `say` рядом с
  телефоном (звонок 4) — 54,4 КБ за 20 с, 3 795 Б/с, прирост энергии +0,41.
- Измерено 2026-09-15 (UTC) без владельца на Samsung SM-A528B (Android 14), сборка
  `0249bf72` с FCM; Samsung принимает. Три входящих видеозвонка с веба TEST1, скрипты
  `scratchpad/run-video-in.sh` и `run-video-in2.sh`:
  - `vin1` — push-звонок при убитом процессе;
  - `vin2` — звонок на холодном старте и второй звонок в том же процессе.
  - **Шаг 2 со стороны принимающего прошёл.** В каждом звонке ровно одна
    `Local video started with camera` и одна `attached video track`. Камера открывается,
    когда соединение уже есть (`pcs=1`), и цепляется к нему в `startLocalVideo`.
    `CameraAccessException` и строк `Camera2Session` с `error`/`failed` нет:
    ```
    15:43:51.689 D/NativeWebRTCManager: [pc_1_…] startLocalVideo: attached video track
    15:43:51.689 D/NativeWebRTCManager: Local video started with camera: 1 (peerId=, pcs=1)
    ```
  - **Шаг 3 — наполовину.** Веб декодировал видео телефона (765, 1223 и 1209 кадров за
    звонок) и получал его звук. Видео веба до экрана телефона не доходило — это отдельный
    дефект, запись «Видео собеседника показывается во входящем видеозвонке».
  - После той починки (сборка `822c9220`, прогоны `vin4` и `vin5`) видео веба на экране
    принимающего Samsung есть: 79–81 кадр собеседника за 4 с.
- Измерено 2026-09-17 без владельца: Samsung SM-A528B (Android 14) ↔ Pixel 9 (Android 17), оба по Wi-Fi (на Pixel
  включён VPN владельца), APK `ee6e99a3` на обоих. Скрипт `scratchpad/run-pair-video.sh`, логи
  `scratchpad/runs/pvideo0-*`–`pvideo3-*`. Звонящий кладёт трубку через 20 с после соединения; медиа читались через
  `getStats` звонка на обоих телефонах через 12 с после соединения.
  - Шаги 1–2 прошли: 7 видеозвонков (4 Pixel→Samsung, 3 Samsung→Pixel). В каждом звонке на каждом телефоне ровно одна
    `Local video started with camera` и одна `attached video track`, ошибок камеры (`CameraAccessException`,
    `Camera2Session` с `error`/`failed`) — 0. После отбоя на обоих `MODE_NORMAL`.
  - Шаг 3 — в 5 звонках из 7 картинка и звук в обе стороны:

    | звонок | кадров за 12 с: звонящий получил / принимающий получил | звук, байт: звонящий получил / принимающий получил |
    |---|---|---|
    | Pixel→Samsung 1 | 311 (640×360) / 302 (480×270) | 43 471 / 8 671 |
    | Pixel→Samsung 2 | 298 / 281 | 6 482 / 10 049 |
    | Pixel→Samsung 3 | 295 / 218 | 48 592 / 6 353 |
    | Samsung→Pixel 2 | 305 (960×540) / 298 (640×360) | 7 346 / 24 298 |
    | Samsung→Pixel 3 | 215 / 278 (480×270) | 2 156 / 1 446 |

  - В двух звонках (`pvideo0`, `pvideo3`) картинка пропала через 8–10 с после соединения, и оба раза это сеть:
    - в `pvideo0` у Pixel отключился Wi-Fi (`[WIFI] disconnected`, переподключение через 14 с, сигнал был −82 dBm);
    - в `pvideo3` Samsung писал `Poor Link` (−72 dBm) и переподключился к точке доступа за 5 с до обрыва ICE.

    Приложение в обоих случаях начинало перезапуск ICE. Звонок клали через 10 с после обрыва, восстановление не
    дожидалось.
  - Ещё один звонок (Samsung→Pixel 1) не соединился: нажатие Accept скриптом по координатам не дошло до кнопки
    (`input tap` есть, `Accept pressed` нет). Звонок закончился на 30-й секунде как неотвеченный, `REJECT`.
- Статус: ☑ шаги 1–3 проверены: Samsung → веб 2026-09-10, принимающий Samsung 2026-09-15, Samsung ↔ Pixel 2026-09-17
  (5 звонков без обрыва сети — картинка и звук в обе стороны)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — исходящий видеозвонок Samsung → веб (Инфо → Ещё → Видеозвонок): веб принял, соединение за 2 с после ответа, за 36 с веб получил 7,5 МБ видео и отправил 1,1 МБ, на телефоне видео собеседника во весь экран и своё превью (`videoout-web.jsonl`, `videoout-call.png`), гейт зелёный.

### Аудиорежим сбрасывается без JS-финализации: убитый процесс, FCM-hangup, серия звонков
- Коммит: `07dd6ee8`
- Почему нужен человек: юнит-тесты доказывают, что каждый нативный хук завершения
  зовёт `CallTeardown.endCall`, а политика выдаёт нужные действия; androidTest —
  что `forceStop` возвращает `MODE_NORMAL` на эмуляторе. Не доказано: что
  OEM-прошивка (Samsung) не переустанавливает режим после нашего сброса, что после
  смерти процесса во время ринга не остаётся `MODE_RINGTONE`, и путь FCM-hangup
  при убитом процессе — push на эмуляторе нет. На эмуляторе подтверждено: штатное
  завершение → `actions=[]`; `kill -9` во время набора → новый процесс на
  cold-start увидел `audioMode=3` и открытый маркер и сделал
  `forceStop(teardown COLD_START)` через 1,1 с после смерти процесса; `kill -9`
  во время ринга → MODE_RINGTONE сброшен системой через 3 с, ничего не висит.
- На чём: Samsung и Pixel, CI-сборка (push). Шаги и логи — F25 в
  `docs/call-fix-checklist.md`.
- Шаги:
  1. Серия из 10 звонков Samsung↔Pixel: положил я / положил собеседник / не
     ответил 45 с / отклонил / смахнул из недавних во время разговора. После
     каждого через 30 с `adb shell dumpsys audio | grep -A3 "Audio mode"` →
     `MODE_NORMAL`.
  2. FCM-hangup при убитом процессе: на Pixel во время ринга смахнуть приложение
     из недавних, на Samsung положить трубку. В `adb logcat -s CallTeardown` на
     Pixel — `endCall reason=REMOTE_HANGUP`; через 30 с режим `MODE_NORMAL`.
  3. Cold-start: убить процесс Pixel во время разговора, открыть приложение —
     в логе `endCall reason=COLD_START … sessionMarkerOpen=true`; режим
     `MODE_NORMAL`.
  4. Redial сразу после завершения: у второго звонка есть звук в обе стороны.
- Измерено 2026-09-10 на Samsung SM-A528B (Android 14) ↔ веб TEST1, Wi-Fi,
  сборка `87e8dd1b`. Вместо Pixel — веб, поэтому шаг 2 (FCM) и половина Pixel
  не проверены. Логи `scratchpad/runs/amode-*` и `amode2-*`, скрипты
  `scratchpad/run-audio-reset.sh` и `run-audio-reset2.sh`.
- Шаг 1: 12 звонков, по два на каждый способ завершения. Через 30 с после
  каждого — `MODE_NORMAL`, все 12 раз:

  | как закончился | `endCall` на Samsung | `audioMode` |
  |----------------|----------------------|-------------|
  | положил я | `DISCONNECT` | 3 |
  | положил собеседник (веб через 8 с) | `DISCONNECT` | 3 |
  | Samsung звонит, веб не отвечает | `DISCONNECT` после `onRejectReceived()` | 3 |
  | веб звонит, Samsung не отвечает | `REJECT`, затем `DISCONNECT` | 1 |
  | отклонил | `REJECT` | 1 |
  | смахнул из недавних в разговоре | `DISCONNECT` | 3 |

  Без ответа звонок кончается на 30-й секунде, а не на 45-й: исходящий
  отклоняет рингер веба, входящий — `IncomingRinger` («no answer in 30s …
  auto-rejecting» → `REJECT`). Во втором входящем JS-таймер сработал на
  ~130 мс раньше (`[call-service] rejectCall` → `m.call.reject`), и натив
  закрыл экран как «Remote hangup» → `DISCONNECT`. Смахивание:
  ```
  19:28:13.787 CallConnectionService: Task removed while a connection was live — disconnecting 1789057672080M4rGBvM3I4aDSrQI
  19:28:13.788 CallTeardown: endCall reason=DISCONNECT callId=1789057672080M4rGBvM3I4aDSrQI State(audioMode=3, …)
  19:28:46.146 CallTeardown: endCall reason=COLD_START callId=null State(audioMode=0, … sessionMarkerOpen=false …) actions=[]
  ```
  Ещё 3 попытки второго круга не в счёт: после смахивания приложение
  открылось на списке чатов, скрипт не нашёл кнопку звонка, и звонков не было.
- Шаг 3, `kill -9` в принятом входящем разговоре:
  ```
  19:41:55.652 Telecom: ServiceDeathRecipient: binderDied: ConnectionService …CallConnectionService died.
  19:41:55.652 AS.AudioService: SetModeDeathHandler client died
  19:41:55.655 Telecom: TC@119: SET_DISCONNECTED … Reason: (CS_DEATH)
  19:41:55.667 ActivityManager: Scheduling restart of crashed service com.forta.chat/.plugins.calls.CallConnectionService in 1000ms for connection
  19:41:56.707 CallTeardown(19991): endCall reason=COLD_START callId=null State(audioMode=0, otherCallLive=false, foregroundServiceRunning=false, routerActive=false, sessionMarkerOpen=true, ringingCallId=null) actions=[]
  ```
  Через 30 с — `MODE_NORMAL`. Строка из шага есть, но режим на Samsung
  сбросила система: Telecom разорвал звонок по смерти сервиса, `AudioService`
  снял режим умершего клиента. Новый процесс поднялся как перезапуск упавшего
  `CallConnectionService`, ещё до ручного открытия, и увидел `audioMode=0` —
  сбрасывать было нечего. Ветку `forceStop`, которую эмулятор отработал при
  `audioMode=3`, этот аппарат не проверил.
- Шаг 4 закрывает серия перезвонов из записи «Разговор переживает завершение
  предыдущего звонка» (сборка `01fedeed`): 19 из 20 звонков соединились через
  1,6–2,2 с после `endCall` прошлого, в каждом звук шёл в обе стороны;
  двадцатый потерян в задержке сервера.
- Шаг 2 (FCM-hangup) — измерено 2026-09-10 на Samsung SM-A528B ↔ веб TEST1,
  сборка `f83b30e7` с `google-services.json` (лог `scratchpad/runs/push-hangup-*`,
  скрипт `run-push-hangup.sh`). Приложение смахнуто до звонка, звонок пришёл
  пушем, рингер смахнут во время звонка, веб положил трубку через 25 с после
  набора. **Сам путь шага не отработал: пуш о hangup до телефона не дошёл.**
  Веб отправил `m.call.hangup` в 21:26:05.450 по часам телефона, а
  `FortaPush: Push received` — строка, которую сервис пишет на любой пуш, — за
  прогон одна: invite в 21:25:43.210. Во всех семи push-прогонах этого дня
  (`push-*`) пуш приходил ровно один — invite, и в обоих прогонах с ответом
  (`push-accept-home*`), где веб клал трубку сам, пуша о hangup тоже не было.
  Вероятная причина — правила пушей homeserver не уведомляют о `m.call.hangup`
  (стандартные правила Matrix звонят только на `m.call.invite`); не проверено.
  Что было вместо: рингер смолк при смахивании (`IncomingRinger stop` в
  21:25:51.759), а соединение Telecom оставалось в RINGING до 45-секундной
  страховки — `Ring timeout` → `onReject` в 21:26:28.339,
  `endCall reason=REJECT` при `audioMode=1`. Через 30 с — `MODE_NORMAL`.
- Шаг 2, проверка гипотезы о правилах пушей — 2026-09-14 (время по часам телефона)
  на Samsung SM-A528B ↔ веб `test23438111`, сборка `044f25f5` с FCM, с разрешения
  владельца. На аккаунте телефона `Testtest11223344` временно добавлено правило
  `underride/com.forta.call.hangup`: `event_match type=m.call.hangup → notify`
  (скрипт `scratchpad/web/push-rule.mjs`). Прогон `run-push-hangup.sh pr2`, логи
  `scratchpad/runs/pr2-*`. **С правилом пуш о hangup дошёл, и нативная ветка
  отработала:**
  ```
  20:38:39.345 I/FortaPush: Call invite: callId=1789407517969taSfG5y4YVmGH9tF, …
  20:39:02.795 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
  20:39:02.802 I/CallTeardown: endCall reason=DISCONNECT callId=1789407517969taSfG5y4YVmGH9tF State(audioMode=1, …)
  20:39:05.860 I/IdleProcessExit: Call over and nothing left to present — ending the process (disconnect 1789407517969taSfG5y4YVmGH9tF)
  ```
  - Рингер закрылся через 7 мс после пуша. В прогоне `pr1` за 4 минуты до этого
    правило ещё не было добавлено (первая попытка не нашла токен): пуша о hangup
    не было, соединение закрыла 45-секундная страховка (`Ring timeout`).
  - Соединение принадлежало слоту, поэтому teardown пошёл через его
    `onDisconnect` (`reason=DISCONNECT`), а не через
    `CallTeardown.endCall(REMOTE_HANGUP)`. Через 30 с — `MODE_NORMAL`.
  - Побочный эффект: `GET /_matrix/client/v3/notifications` показывает этот
    hangup как уведомление с `read=false`, то есть он попадает в серверный
    счётчик непрочитанного.
  - Правило удалено сразу после прогона (`DELETE` → 200, повторный `GET` → 404).
- Шаг 2, счётчик непрочитанного при правиле — 2026-09-15, 01:03–01:08 по часам
  телефона, та же модель и сборка, веб TEST1 (`test3823818`), приложение открыто на
  списке чатов. Скрипт `scratchpad/run-hangup-counter.sh`, логи
  `scratchpad/runs/hcount-norule-*` и `hcount-rule-*`. Бейдж чата с TEST1 — это
  серверный `getUnreadNotificationCount("total")`. Он читался из `aria-label`
  строки списка и из хранилища чатов, значения совпали во всех замерах.

  | Звонок от TEST1 | Без правила | С правилом |
  |---|---|---|
  | Пропущенный, TEST1 кладёт трубку через ~10 с | 0 → 1 | 2 → 4 |
  | Принятый, TEST1 кладёт трубку | 1 → 2 | 4 → 6 |

  - С правилом hangup-пуш дошёл в обоих звонках (`Call ended remotely`). У
    принятого звонка соединение закрылось через 2 мс после пуша, `MODE_NORMAL`
    вернулся. У пропущенного JS закрыл звонок на 50 мс раньше пуша, и пуш повторно
    вызвал `endCall reason=REMOTE_HANGUP` для уже закрытого звонка; видимых
    последствий нет.
  - `/notifications` за эти 20 минут: 4 invite и 2 hangup, все `notify`,
    `read=false`.
  - Вывод: правило добавляет +1 к бейджу за каждый звонок, завершённый
    собеседником. Пропущенный звонок показывает «2» при одной записи в чате.
    Правило действует на весь аккаунт, поэтому то же увидят другие клиенты.
    Правило снова удалено (`DELETE` → 200, `GET` → 404). Ставить ли его из
    приложения — решение владельца.
  - Правило для `m.call.select_answer` ставить нельзя. Вызывающий шлёт это событие
    на каждый принятый звонок, а нативная ветка `FortaFirebaseMessagingService`
    на него закрывает соединение того же callId, так что принятый звонок
    оборвётся. Вывод сделан по коду SDK и приложения, на аппарате не проверялся.
- Шаг 2 на сборке `822c9220` — 2026-09-15, 18:25 по часам телефона, без владельца. Правило
  hangup-пушей поставило само приложение (`8dff0a4b`). Samsung SM-A528B ↔ веб TEST1, скрипт
  `scratchpad/run-push-hangup.sh`, логи `scratchpad/runs/ph3-*`.
  - Процесс убит до звонка, invite пришёл пушем, рингер смахнут во время звонка. Процесс,
    поднятый пушем, смахивание пережил.
  - Веб положил трубку через 25 с после набора. Пуш о hangup дошёл, соединение закрылось через
    2 мс:
    ```
    18:25:55.707 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
    18:25:55.709 D/CallConnection: onDisconnect: 1789485930890aBK8GF8RJvIJ0JXk
    18:25:55.733 I/CallTeardown: endCall reason=DISCONNECT callId=1789485930890aBK8GF8RJvIJ0JXk State(audioMode=1, otherCallLive=false, …)
    ```
  - Как и в `pr2`, teardown прошёл через `onDisconnect` соединения, поэтому в логе
    `reason=DISCONNECT`, а не `REMOTE_HANGUP` из текста шага. Через 30 с — `MODE_NORMAL`,
    процесс завершился сам.
- Измерено 2026-09-17 без владельца: Samsung SM-A528B (Android 14) ↔ Pixel 9 (Android 17), оба по Wi-Fi, APK
  `ee6e99a3` на обоих, у Pixel аккаунт `test1122334455667788`. Пуши на обоих приходят. Скрипт
  `scratchpad/run-pair-amode.sh`, логи `scratchpad/runs/pamode2-*` (шаги 1 и 3, два круга) и `pamode3-*` (шаг 2, два
  круга). Время по часам телефонов.
  - Шаг 1 прошёл: 12 звонков, по два на каждый способ завершения. Через 30 с после каждого — `MODE_NORMAL` на обоих
    телефонах, все 12 раз:

    | как закончился | `endCall` на Samsung | `endCall` на Pixel |
    |---|---|---|
    | Pixel звонит, Samsung отвечает, Pixel кладёт трубку | `DISCONNECT`, режим 3 | `DISCONNECT`, режим 3 |
    | Samsung звонит, Pixel отвечает, Samsung кладёт трубку | `DISCONNECT`, 3 | `DISCONNECT`, 3 |
    | Pixel звонит, Samsung не отвечает | `REJECT` на 30-й с, 1 | `DISCONNECT` после `onRejectReceived()`, 3 |
    | Samsung звонит, Pixel не отвечает | `DISCONNECT`, 3 | `REJECT` на 30-й с, 1 |
    | Pixel отклоняет | `DISCONNECT`, 3 | `REJECT`, 1 |
    | Pixel смахнут из недавних в разговоре | `DISCONNECT` через 29 с | `DISCONNECT` сразу (`Task removed while a connection was live`) |

  - Шаг 3 прошёл, и на Pixel отработала ветка, которую Samsung не задел. После `kill -9` процесса Pixel в разговоре
    Telecom разорвал звонок (`CS_DEATH`), но режим система не сняла. Новый процесс поднялся через 0,7–0,8 с, увидел
    `audioMode=3` и сбросил его сам, в обоих кругах:
    ```
    18:13:32.083 Telecom: ServiceDeathRecipient: binderDied: ConnectionService …CallConnectionService died
    18:13:32.874 CallTeardown: endCall reason=COLD_START callId=… State(audioMode=3, … sessionMarkerOpen=true, ringingCallId=null) actions=[FORCE_STOP_ROUTER]
    18:13:32.881 AudioLifecycle: forceStop(teardown COLD_START) complete
    ```
    Через 2 с после этого — `MODE_NORMAL`, через 30 с — тоже.
  - Шаг 2 прошёл, в двух вариантах по два раза: Forta смахнута из недавних, пока Pixel звонит, и процесс Pixel убит,
    пока Pixel звонит. Через 6–9 с Samsung отменял звонок кнопкой на экране вызова. Во всех четырёх пуш о hangup дошёл,
    соединение на Pixel закрылось через 1,0–1,6 с после отмены. Через 30 с на обоих `MODE_NORMAL`:
    ```
    18:26:28.664 FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
    18:26:28.669 CallTeardown: endCall reason=DISCONNECT callId=… State(audioMode=1, …) actions=[]
    ```
    После `kill -9` звонок не теряется: новый процесс через 5–6 с снова ставит рингер (`handleIncomingCall` →
    `reportIncomingCall` → `IncomingRinger arm`). Как и в `pr2`/`ph3`, строка teardown — `DISCONNECT`.
  - Замечено, не дефект этой записи (смахивание починено отдельно — запись «Собеседник узнаёт об отбое сразу, когда
    приложение смахнули посреди разговора»): собеседник узнаёт о смахивании или смерти процесса только по обрыву
    соединения.
    Pixel после смахивания и после `kill -9` не отправляет `m.call.hangup` — JS уже нет. Samsung оставался в беззвучном
    звонке 29 с после смахивания и 35 с после `kill -9` (оба круга), потом звонок закрывал сторож соединения.
- Статус: ☑ шаги 1–4 проверены: Samsung ↔ веб 2026-09-10 и 2026-09-15, Samsung ↔ Pixel 2026-09-17 (шаги 1–3, ветка
  `forceStop` при `audioMode=3` — на Pixel)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — серия 10 голосовых звонков веб TEST1 → Samsung TEST2 (плюс 12 звонков в прогонах fzweb/fz9): все соединились за 13,6–20,7 с, после каждого `dumpsys audio` = MODE_NORMAL, в Telecom нет живых Connection, микрофон свободен (`.bench/runs/rel/s*-gate.log`).

### Видео собеседника в веб-версии занимает весь экран
- Коммит: `a549d635`
- Почему нужен человек: `VideoTile.test.ts` проверяет классы элемента; какой размер картинка получает в настоящем
  звонке, видно только в браузере.
- Отчёт forta-bugs#936: в веб-версии на экране FHD картинка видеозвонка около 30% экрана.
- Причина: после `loadedmetadata` плитка с `object-fit: contain` ставила видео `width/height: auto` с
  `max-width/max-height: 100%` и `aspect-ratio` (WEE-45). Элемент с размерами `auto` рисуется в разрешении потока и не
  растягивается: 640×480 на 1920×1080 — 33% ширины, 640×360 — треть экрана.
- Что изменилось: видео в режиме `contain` всегда занимает всю плитку, картинка вписывается с сохранением пропорций.
  Событие `aspectchange` для превью (WEE-53) осталось.
- На чём: два профиля Chrome (Playwright, `channel: chrome`, окно 1920×1080, фейковая камера 640×360), скрипты
  `scratchpad/web/dial-video-936.mjs` и `answer-936.mjs`: TEST1 на `npm run dev` звонит с видео аккаунту телефона в
  профиле `profile-phone` на forta.chat (старый код).
- Шаги:
  1. Видеозвонок, через 5–30 с после соединения замерить `<video>` собеседника (`getBoundingClientRect` и вписанную
     картинку).
     - **Ожидается:** на стороне с починкой элемент 1920×1080, картинка во всю высоту окна.
     - **Раньше:** элемент 640×360.
- Измерено 2026-09-17 без владельца (`web936-2`): на forta.chat (старый код) видео собеседника — элемент 640×360 во все
  шесть замеров за 30 с; на локальной сборке с починкой — 1920×1080, картинка 1920×1080 во все шесть замеров. Своё
  видео (PiP, `cover`) на обеих сторонах 160×90 — не изменилось. Та же вёрстка в отдельной странице: поток 640×480 в
  окне 1920×1080 до починки 640×480 (33%), после — картинка 1440×1080.
- Статус: ☑ шаг 1 проверен 2026-09-17
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — демонстрация экрана с веба в сторону Samsung: кнопка «Демонстрация экрана» запустила захват (outVideo 355 КБ за 8 с), на нативном экране звонка Samsung показан кадр демонстрации (`share-call.png`), остановка и отбой без остатка, гейт зелёный.

### Звонок переживает короткий обрыв сети при отправке перезапуска ICE
- Коммит: `9d1f1036`
- Почему нужен человек: `voip-send-retry.test.ts` доказывает правило на подменённом звонке, `call-service.test.ts` —
  что повтор ставится на каждый звонок. Уходит ли предложение, когда сеть оживает, и переживает ли звонок настоящую
  смену сети, видно только на аппарате.
- Найдено 2026-09-17 на стадии 6 (`wifioff-vpn2`, Samsung SM-A528B с VPN ↔ веб TEST1). Wi-Fi выключился, предложение
  перезапуска ушло сразу, но VPN ещё не пропускал трафик. `PUT m.call.negotiate` упал через 5 с, и SDK положил трубку
  (`gotLocalOffer() failed to send invite`, `signalling_timeout`), хотя ICE сам ждёт 30 с. Кандидаты SDK бросает после
  нескольких быстрых повторов тем же `signalling_timeout`. Решение владельца — «2. А».
- Что изменилось: `m.call.negotiate` (предложения и ответы перезапуска) и `m.call.candidates` повторяются, если
  отправка упала с `ConnectionError`, звонок ещё идёт и не прошло 30 с — столько SDK ждёт ICE. Паузы 1, 2, 4, 8 с.
  Без сети повтор ждёт события `online`. Последняя попытка — на исходе 30 с. Ошибки сервера и остальные события
  звонка (`invite`, `answer`, `hangup`, `select_answer`) идут по-старому. На веб это тоже действует.
- Остаточное:
  - Повтор отправляет событие с новым `txnId`. Если запрос дошёл до сервера, а ответ потерялся, собеседник получит
    событие дважды. Второе такое же предложение SDK обработает как повторное согласование. Проверено пробами
    2026-09-17 — безвредно, см. «Измерено» ниже.
  - Каждая неудачная попытка оставляет в комнате локальное событие со статусом «не отправлено», как и повторы
    кандидатов в самом SDK. На экран не попадает: строки звонка приложение рисует только из `m.call.invite`,
    `answer`, `select_answer` и `hangup` (по коду).
  - Пока отправка повторяется, SDK считает предложение в пути. Если собеседник в это время тоже перезапускает ICE,
    столкновение разрешает SDK. Проба встречного перезапуска нашла, что на входящем звонке Android столкновение не
    разрешалось, — починено `c2ed5f98`, отдельная запись.
- На чём: Samsung SM-A528B ↔ веб TEST1 (`scratchpad/run-cell.sh`, `OUTAGE_AT`, `phone-send-outage.mjs`); для шага 3 —
  сеть, которая после смены оживает быстрее 30 с.
- Шаги:
  1. Без владельца: звонок телефон→веб по Wi-Fi, через DevTools запросы `send/m.call.negotiate` и
     `send/m.call.candidates` 12 с отклоняются, как без сети, и вызывается `restartIce`.
     - **Ожидается:** строки `[voip-retry] m.call.negotiate … retrying`, после снятия блокировки предложение уходит,
       у веба меняется ufrag телефона, звонок продолжается, звук без остановок.
     - **Раньше:** `gotLocalOffer() failed to send invite`, звонок завершается через секунды.
  2. То же с блокировкой на 40 с.
     - **Ожидается:** после ~30 с повторов SDK кладёт трубку (`signalling_timeout`) — граница повтора.
  3. С владельцем: смена сети посреди звонка, после которой трафик идёт в пределах ~20 с (Wi-Fi → LTE без долгого
     переподключения VPN или SIM без «белых списков»).
     - **Ожидается:** звонок не обрывается, после оживания сети предложение уходит, звук возвращается.
  4. Регресс: обычный звонок — строк `[voip-retry]` нет.
- Измерено 2026-09-17 без владельца, Samsung SM-A528B (Wi-Fi + VPN) ↔ веб TEST1, APK `b29ae21f`
  (`OUTAGE_AT=10`, `phone-send-outage.mjs`):
  - `outage12-1` — шаг 1 прошёл. Блокировка 12 с, `restartIce` при `connected`:
    ```
    +0.6 s  [NativeRTCProxy] restartIce: firing negotiationneeded for the restart offer
    +0.7 s  [voip-retry] m.call.negotiate … failed without a connection, retrying (30 s left)
    +2.7 s  [voip-retry] m.call.candidates … failed without a connection, retrying (30 s left)
    +7.7 s  [voip-retry] m.call.negotiate … retrying (23 s left)
    +16.4 s onNegotiateReceived() set remote description: answer
    ```
    8 отклонённых отправок, после снятия блокировки предложение ушло следующей попыткой. У веба ufrag телефона
    сменился один раз, ICE `connected` все секунды, входящий звук рос каждую секунду, звонок дожил до отбоя.
  - `outage40-1` — шаг 2 прошёл. Блокировка 40 с: 12 повторов, на 30,5 с `gotLocalOffer() failed to send invite`,
    `signalling_timeout`, звонок завершён — граница повтора.
  - `outage-regress1` — шаг 4 прошёл: обычный звонок, строк `[voip-retry]` нет.
  - Не проверен шаг 3 — настоящая смена сети с владельцем.
- Измерено 2026-09-17 без владельца, остаточный дубль события, APK с `6b1b88cc` (`scratchpad/run-cell.sh`):
  - Телефон шлёт дубль (`dup-send1`, 2 звонка телефон→веб, `DUP_AT=10`, `phone-dup-send.mjs`): запрос
    `m.call.negotiate` дошёл до сервера (200), странице сообщили об обрыве сети, повтор отправил то же предложение
    перезапуска ещё раз. Веб получил его дважды и ответил дважды; телефон применил первый ответ, на втором
    `onNegotiateReceived() failed to complete negotiation` (уже `stable`). ufrag телефона у веба сменился один раз,
    звонок дожил до отбоя через 35 с после пробы, звук веба на телефон шёл всё время (82–85 КБ за разговор).
  - Телефон получает дубль (`webdup-out1000`, `webdup-out0`, `webdup-in0`: веб перезапускает ICE и шлёт своё
    предложение дважды с зазором 1 с и 0 с, в исходящем и входящем звонке). Телефон оба раза применил предложение и
    ответил (`setRemoteDescription success`, `createAnswer success`, `setLocalDescription success`), веб применил
    первый ответ, второй отклонил (`InvalidStateError`). Все три звонка дожили до отбоя, звук шёл.
  - Итог: дубль предложения стоит одного лишнего ответа и предупреждения в логе, звонок не рвёт.
- Измерено 2026-09-17 с владельцем, шаг 3 (`wifion-in2`, см. запись `c2ed5f98`): смена сети LTE → Wi-Fi посреди
  входящего звонка прошла — предложение перезапуска ушло через 0,4 с, ответ пришёл, звонок продолжился. Но отправка ни
  разу не упала, строк `[voip-retry]` нет: Wi-Fi поднялся, пока LTE ещё работал. Повтор при настоящей смене сети не
  понадобился и не проверен; для него нужна смена Wi-Fi → LTE, при которой сеть оживает за ~20 с.
- Статус: ☑ шаги 1, 2, 4 проверены 2026-09-17; шаг 3 закрыт решением владельца 2026-09-17 («4. закрывай»). В исходном
  обрыве (`wifioff-vpn2`) `PUT m.call.negotiate` упал с `ConnectionError: fetch failed: Failed to fetch` — той же ошибкой,
  что имитировалась в шагах 1–2. Настоящая смена сети добавила бы только скорость, с которой сеть оживает, а на неё
  приложение не влияет.
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-08 — настоящая смена сети на Samsung (SIM MegaFon): звонок веб → телефон, на 15-й секунде `svc wifi disable` — телефон на LTE, пара ICE у веба пропала (входящий звук стоял ~5 с), через ~10 с новая пара `srflx/srflx` и звук пошёл; через 37 с `svc wifi enable` — за 5–9 с пара `host/host`, без паузы звука. Звонок 97 с в состоянии `connected` до отбоя веба, гейт зелёный (`lte-web.jsonl`, `lte-logcat.txt`).
- Статус: ☑ ветка чистки `refactor/calls-cleanup-2026-10` (отладочная сборка `324053c2`) 2026-10-08 — тот же сценарий на SIM MegaFon: Wi-Fi выкл → в консоли `[call-service] network none→cellular, restartIce` через 0,2 с (код перенесён в `call-engine-setup.ts`), у веба через 5 с пара `srflx/srflx`, звук почти без паузы; Wi-Fi вкл → `host/prflx`, звук без перерыва; звонок 98 с `connected`, гейт зелёный (`.bench/runs/rel/lte-branch-*`).

### Перезапуск ICE на Android доходит до собеседника
- Коммиты: `ace70bd4`, `e0ddfb5d` (предложение ждёт сети), `59a4d321` (одно предложение на перезапуск)
- Почему нужен человек: тест `rtc-peer-connection-proxy-ice-restart.test.ts` доказывает правило прокси. После
  нативного `restartIce` прокси шлёт SDK `negotiationneeded`: сразу при `stable`, иначе при возврате в `stable`; без
  сети — по событию `online`; при ошибке, закрытии и повторном вызове — нет. Кладёт ли libwebrtc в следующее предложение новые ICE-данные, отвечает ли
  веб и переживает ли звонок смену сети, видно только на аппарате, а Wi-Fi выключает владелец.
- Найдено 2026-09-17 на стадии 6 (`cell-wifioff1`, Samsung SM-A528B ↔ веб TEST1): владелец выключил Wi-Fi посреди
  звонка.
  ```
  00:46:27.626 W/Capacitor/Console: [call-service] network none→cellular, restartIce
  00:46:27.629 D/NativeWebRTCManager: [pc_4_…] onRenegotiationNeeded (suppressed)
  00:46:27.629 D/NativeWebRTCManager: [pc_4_…] restartIce: invoked PeerConnection.restartIce()
  ```
  `m.call.negotiate` после этого телефон не создавал. У LTE этой SIM в тот момент не было интернета (запросы к серверу
  и `ping` падали), поэтому этот звонок оборвался бы и так: через 7 с SDK не смог отправить ICE-кандидаты
  (`Giving up on this call`, `signalling_timeout`).
- Причина: `restartIce` в прокси только передавал вызов в libwebrtc. Нативный слой глушит `onRenegotiationNeeded` —
  оно срабатывает и на наши собственные операции с дорожками, — и SDK не узнавал, что нужно новое предложение. Так
  не работал ни один путь восстановления: обработчик смены сети в `call-service.ts` и оба сторожа ICE в прокси
  (10 с в `disconnected`, сразу в `failed`). Спасти звонок мог только собеседник. Так было и раньше.
- Что изменилось: после успешного нативного `restartIce` прокси сам шлёт `negotiationneeded`, и SDK отправляет
  `m.call.negotiate` с перезапуском ICE. Если сигнализация не в `stable`, событие ждёт возврата в `stable`. Пока ICE
  ни разу не соединился, предложения нет, как и раньше: посреди установки звонка оно бы помешало (найдено на ревью).
- Что изменилось во втором коммите: пока телефон офлайн (`navigator.onLine === false`), предложение ждёт события
  `online`. Без сети WebView отклоняет запрос сразу, а SDK кладёт трубку, если предложение не ушло
  (`gotLocalOffer`). SDK просит перезапуск через 2 с после `disconnected`, поэтому после первого коммита короткий обрыв
  Wi-Fi без другой сети обрывал бы звонок за секунды. До первого коммита такой звонок мог ждать сеть до 30 с. Найдено
  при разборе `cell-wifioff1`, на аппарате ещё не видели. Перезапуск сразу после отправки отложенного предложения
  (обработчик смены сети, сторож) считается тем же перезапуском, и антидребезг его гасит.
- Что изменилось в третьем коммите: пока предложение перезапуска ждёт сети или `stable`, новый `restartIce` не
  перезапускает ICE в libwebrtc ещё раз, а только просит отправить ждущее предложение. Найдено на аппарате
  (`offline-restart1`, APK `e0ddfb5d`). При возврате сети обработчик смены сети вызвал `restartIce`, прошёл
  антидребезг (8 с после первого) и запустил второй нативный перезапуск. Ждущее предложение ушло по `online`, а
  завершение второго перезапуска отправило ещё одно:
  ```
  02:05:23.942 [call-service] network none→wifi, restartIce
  02:05:23.950 NativeWebRTCManager: restartIce: invoked PeerConnection.restartIce()
  02:05:23.955 [NativeRTCProxy] restartIce: firing negotiationneeded for the restart offer
  02:05:23.960 [NativeRTCProxy] restartIce: firing negotiationneeded for the restart offer
  02:05:25.232 NativeWebRTCManager: setRemoteDescription failed: Failed to set remote answer sdp: Called in wrong state: stable
  ```
  Веб применил оба предложения (ufrag телефона у веба `oxLp → o27U → 5ko0`), телефон не применил второй ответ. Звук
  шёл в обе стороны без перерыва, звонок дожил до отбоя, но после перезапуска стороны разошлись в ICE-данных.
- Остаточное:
  - Одновременный перезапуск с обеих сторон (веб тоже перезапускает ICE после разрыва): столкновение предложений
    разрешает SDK. Раньше с нативной стороны такого столкновения не бывало вовсе — перезапуск ничего не отправлял.
    Проба 2026-09-17 (`glare-in1`) показала, что на входящем звонке столкновение не разрешалось: нативный libwebrtc
    не откатывает своё предложение сам. Починено `c2ed5f98`, запись «Встречный перезапуск ICE на входящем звонке
    Android завершается».
  - Переход на видео в тот же момент, что и перезапуск, даёт два предложения подряд: SDK отправит второе, не дождавшись
    ответа на первое (ревью). Надёжно склеить их можно только, следя за созданием предложения внутри SDK. Проба
    2026-09-17 (`restart-video1`, 2 звонка): телефон отклонил первый ответ и применил второй, ufrag телефона у веба
    сменился дважды, веб получил 357 кадров видео, звонок дожил до отбоя — безвредно.
  - SDK кладёт трубку, если за ~5 с не смог отправить кандидаты (`sendCandidateQueue`, 7 попыток). Если HTTP после
    смены сети оживает дольше, звонок оборвётся раньше, чем перезапуск дойдёт до собеседника. Закрыто `9d1f1036`:
    кандидаты повторяются до 30 с.
  - Предложение перезапуска, которое не ушло из-за сети, SDK считает концом звонка (`gotLocalOffer`): трубка кладётся
    через ~5 с, хотя ICE-таймаут дал бы до 30 с. Закрыто `9d1f1036`: предложение повторяется до 30 с.
  - Сеть есть, а сервер Matrix через неё недоступен: `navigator.onLine` истинно, предложение уходит, запрос
    отклоняется, и SDK сразу кладёт трубку. Раньше такой звонок обрывался через ~7 с на кандидатах, итог тот же. Так
    работает, например, режим «белых списков» у оператора: на SIM МегаФон стенда 2026-09-17 с телефона открывались
    ya.ru, vk.com, gosuslugi.ru и mail.ru, а google.com, github.com, `matrix.pocketnet.app` и `forta.chat` — нет
    (`curl` exit 7, Android пометил сеть как сеть без интернета).
- На чём: Samsung SM-A528B ↔ веб TEST1 (`scratchpad/run-cell.sh`, `CUE_AT`). Для шагов 1–2 нужна SIM, через мобильный
  интернет которой доступен сервер Matrix. На SIM стенда 2026-09-17 он недоступен (см. «Остаточное»).
- Шаги:
  1. Звонок телефон→веб по Wi-Fi, через ~20 с разговора владелец выключает Wi-Fi на телефоне.
     - **Ожидается:** в логе телефона `network …→cellular, restartIce`, затем
       `restartIce: firing negotiationneeded for the restart offer` и отправленный `m.call.negotiate`; веб отвечает, ICE
       снова `connected`, звук в обе стороны возвращается в пределах ~10 с, звонок не обрывается.
     - **Раньше:** после `onRenegotiationNeeded (suppressed)` предложения нет.
  2. То же при звонке веб→телефон.
  3. Wi-Fi пропадает, а другой сети нет: звонок по Wi-Fi при выключенных мобильных данных. Владелец выключает Wi-Fi
     на ~10 с и включает снова.
     - **Ожидается:** `restartIce: offline, the restart offer waits for the network`; после возврата Wi-Fi одна строка
       `firing negotiationneeded for the restart offer` и отправленный `m.call.negotiate`; звук возвращается, звонок
       не обрывается (если ICE не соединился за 20–30 с, трубку кладёт SDK или сторож прокси `connectiondead`).
     - **После первого коммита:** предложение уходит без сети, `gotLocalOffer() failed to send`, звонок обрывается.
     - Без владельца проверяется половина: офлайн через CDP `Network.emulateNetworkConditions` и `restartIce` из
       консоли в звонке по Wi-Fi — пока офлайн, предложения нет, после возврата сети оно одно и звонок жив.
  4. Регресс: обычный звонок без смены сети.
     - **Ожидается:** строки `firing negotiationneeded for the restart offer` нет, лишнего `m.call.negotiate` нет.
- Измерено 2026-09-17 без владельца, Samsung SM-A528B ↔ веб TEST1 по Wi-Fi, APK `59a4d321` (`scratchpad/run-cell.sh`).
  Настоящей смены сети не было: у SIM стенда сервер недоступен.
  - `offline-restart2` — половина шага 3 без владельца (`OFFLINE_AT=12`, `phone-offline-restart.mjs`). На 8 с офлайн
    через CDP, `restartIce` при `connected`:
    ```
    +0.66 s  [NativeRTCProxy] restartIce: offline, the restart offer waits for the network
    +8.67 s  [call-service] network none→wifi, restartIce
    +8.67 s  [NativeRTCProxy] restartIce: firing negotiationneeded for the restart offer
    +9.32 s  onNegotiateReceived() set remote description: answer
    ```
    Нативный перезапуск один, предложение одно, ошибок `setRemoteDescription` нет. Ufrag телефона у веба сменился
    один раз, ICE у веба `connected` все секунды, входящий звук у веба рос каждую секунду, звонок дожил до отбоя.
  - `restart-wifi1` — перезапуск без офлайна (`RESTART_AT=12`): одно предложение, ufrag у веба сменился один раз,
    `connected` без перерыва, звук без остановок. Шаги 1–2 это подтверждают только наполовину: новые ICE-данные
    доходят до веба, но сеть не менялась.
  - `regress-plain1` — шаг 4: строк `restartIce: invoked` и `firing negotiationneeded…` нет, ufrag не менялся.
- Измерено 2026-09-17 с владельцем, та же APK. Владелец включил на телефоне VPN, и сервер стал доступен по LTE
  через туннель. Звонки телефон→веб, веб в Wi-Fi Mac.
  - `wifion-vpn1` — **обратный шаг 1, LTE → Wi-Fi, прошёл.** Звонок шёл через VPN по LTE (пара у веба
    `srflx/udp ↔ srflx/udp`), на 43-й секунде владелец включил Wi-Fi:
    ```
    03:00:19.949 [call-service] network cellular→wifi, restartIce
    03:00:19.956 [NativeRTCProxy] restartIce: firing negotiationneeded for the restart offer
    03:00:22.946 FetchHttpApi: <-- PUT …/send/m.call.negotiate/… [2657ms 200]
    03:00:23.433 onNegotiateReceived() set remote description: answer
    ```
    У веба в 03:00:23 ufrag телефона сменился (`DyH0 → f6Kj`), пара стала `host/udp ↔ prflx/udp` (напрямую по
    Wi-Fi, мимо VPN). ICE `connected` все секунды, входящий и исходящий звук у веба росли каждую секунду, звонок дожил
    до отбоя через 120 с. Без первого коммита звонок остался бы на пути через VPN.
  - `wifioff-vpn2` — шаг 1, Wi-Fi → LTE, звонок оборвался из-за сети, код отработал как задумано. Через 0,01 с после
    `network wifi→unknown, restartIce` ушло предложение, но VPN переподключался к LTE около 2 мин: запросы к серверу
    падали с 02:55:37 минимум до 02:57:03, первый успешный — 02:57:41. `PUT m.call.negotiate` упал через 5 с, SDK
    завершил звонок (`gotLocalOffer() failed to send`, `signalling_timeout`). ICE-таймаут SDK (30 с) такой разрыв
    тоже не пережил бы.
  - `wifioff-vpn1` не в счёт: звонок начался сразу после включения Wi-Fi, VPN переключался, приглашение висело 30 с
    и не ушло.
  - Не проверены: шаг 1 без долгого разрыва сети (SIM без «белых списков»), шаг 2 и шаг 3 с настоящим выключением
    Wi-Fi.
- Статус: ☑ шаг 4, обратный шаг 1 (LTE → Wi-Fi, `wifion-vpn1`) и половина шага 3 (офлайн через DevTools) проверены
  2026-09-17; LTE → Wi-Fi во входящем прошёл ещё и в `wifion-in2` (запись `c2ed5f98`). Шаги 1–2 в направлении
  Wi-Fi → LTE и шаг 3 с настоящим выключением Wi-Fi закрыты решением владельца 2026-09-17 («1. Б», «4. закрывай»).
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-08 — см. «Звонок переживает короткий обрыв сети…»: Wi-Fi выключен посреди разговора, телефон на LTE MegaFon, перезапуск ICE дошёл до веба — через ~10 с новая пара `srflx/srflx`, звук снова идёт; звонок не оборвался.

### ICE-кандидаты до answer доходят до соединения
- Коммит: d4ae4282
- Почему нужен человек: юнит-тесты доказывают буферизацию и порядок на
  двойнике peer connection и подключение буфера в `onPeerConnectionCreated`.
  Не доказано: что на реальном нативном движке (libwebrtc в WebRTCPlugin) и
  на реальном WebView `remoteDescription` появляется ровно к моменту, когда
  буфер сбрасывается, и что доля «Соединение… → обрыв» между сетями реально
  падает. На эмуляторах прогон до ICE-пути не дошёл: звонок заканчивался в
  пределах 10 с после ринга.
- На чём: Samsung (сотовая) ↔ Pixel (Wi-Fi), обе сборки. Шаги и логи — F27
  в `docs/call-fix-checklist.md`.
- Шаги:
  1. 5 звонков Samsung→Pixel с мгновенным ответом, 5 обратно.
  2. У звонящего в логе есть `[ice-buffer] holding candidate` и
     `remote description set, adding N held candidate(s)`, нет
     `failed to add remote ICE candidate`.
  3. Все 10 звонков соединяются в пределах 5 с после ответа.
- Измерено 2026-09-10 на Samsung SM-A528B ↔ веб TEST1, обе стороны в одной
  Wi-Fi, сборки `0f262954` и `01fedeed` (код буфера в них одинаковый; логи
  `scratchpad/runs/fx-*`, `fx3-*`, `reneg-*`, `redial*`): 25 соединившихся
  звонков — 22 Samsung→веб (веб отвечал сразу, как появлялась кнопка) и 3
  веб→Samsung (Samsung отвечал тапом через adb). Строк `[ice-buffer]` нет ни
  в logcat, ни в консоли веба: кандидаты ни разу не пришли раньше answer,
  держать буферу было нечего; `failed to add remote ICE candidate` — ни одной.
  До соединения: у звонящего Samsung 0,0–0,6 с после того, как answer
  применился (`onSignalingChange: STABLE`), у отвечающего — 2,7 с от `onAnswer`
  во всех трёх. **Шаг 2 на одной сети не достаётся** — нужен прогон на
  сотовой, последний пункт плана.
- Измерено 2026-09-17 на сотовой: Samsung SM-A528B по LTE через VPN владельца (у SIM стенда «белые списки», без VPN
  сервер недоступен) ↔ веб TEST1 в Wi-Fi Mac, APK `59a4d321` (`scratchpad/run-cell.sh`, логи `vpn-cell1`,
  `vpn-ice-out1`, `vpn-ice-in1`). 11 звонков: 6 Samsung→веб (веб отвечал сразу) и 5 веб→Samsung (ответ тапом через adb).
  - Строк `[ice-buffer]` снова нет ни в logcat, ни в консоли веба, `failed to add remote ICE candidate` — ни одной.
    Кандидаты ни разу не пришли раньше answer, **шаг 2 не достался и на сотовой**. SDK отправляет кандидаты только
    после своего answer, поэтому с отвечающей стороной на этом же SDK гонки, скорее всего, не бывает.
  - Соединились 10 из 11. Samsung→веб: 2–3 с от «Принять» у веба до `connected` (опрос раз в секунду).
    Веб→Samsung: от `onAnswer` до `ICE connection state: CONNECTED` у телефона 5,8; 5,2; 2,9 и 4,2 с — **два из
    четырёх дольше 5 с шага 3** (по Wi-Fi было 2,7 с). В эти секунды входит ответ JS (запуск микрофона, answer), а
    сеть шла через VPN.
  - `vpn-ice-in1` звонок 2 не соединился: ответ ушёл за 0,3 с, но ICE телефона через 15 с `FAILED`, у веба ICE так и
    остался `new`; через 30 с приложение само положило трубку («stuck in connecting»). Кандидатов до answer не было.
    В этом процессе на каждый входящий звонок создавались два звонка SDK и два нативных соединения
    (`duplicate Call.incoming ignored`): одновременно работали два цикла `/sync` — починено `860dd940`. Причина
    провала другая: ответ телефона ушёл без кандидатов, запись «Кандидаты ICE телефона доходят до собеседника в ответе
    и приглашении» (`6b1b88cc`).
- Статус: ☑ шаги 1 и 3 проверены: на Wi-Fi 2026-09-10, на LTE через VPN 2026-09-17 после `6b1b88cc` (`lte-in1`, 5 из 5
  за 3–4 с). Шаг 2 закрыт решением владельца 2026-09-17 («4. закрывай») как недостижимый: отвечающая сторона на том же
  SDK шлёт кандидаты только после ответа — ни одной строки `[ice-buffer]` за 37 звонков, из них 11 по LTE.

### Звонок дольше минуты узнаёт об отбое после нескольких звонков подряд
- Коммит: `e137334a`
- Почему нужен человек: `silent-audio-track.test.ts` и тест прокси доказывают, что заглушки звука всех звонков берутся
  из одного `AudioContext`. Сколько звуковых потоков держит Chromium, запускается ли тон страницы и не замерзает ли
  скрытая страница, видно только на аппарате.
- Найдено 2026-09-17 с владельцем (`wifion-in1`, `wifion-in2`, Samsung SM-A528B ↔ веб TEST1, APK с `c2ed5f98`).
  - В обоих входящих страница замолчала через ~61 с после ответа (последняя строка консоли в 13:08:55 и 13:19:31). Отбой
    веба в 13:20:35 не обработан: через 5 мин сверху всё ещё экран звонка, а JS, разбуженный через DevTools, считал звонок
    `connected`.
  - Перед этим на звонке и ответе Chromium писал `Number of opened output audio streams 10 exceed the max allowed number
    10` и `The AudioContext encountered an error from the audio device`, затем `[page-awake-tone] the tone was suspended,
    resuming it`. Тон, который держит скрытую страницу звучащей, не запускался, и через минуту Chromium её замораживал.
  - На свежем процессе (`aleak2`, 6 входящих по 15 с): звонки 1–3 без ошибок, в звонке 4 — 3 ошибки лимита и
    приостановленный тон, в звонке 5 — 5, в звонке 6 — 6. В процессе, который прожил много звонков, ошибки были в каждом.
- Причина: прокси нативного WebRTC создавал `AudioContext` для каждой заглушки — для звукового трека собеседника и для
  звука из `getUserMedia`, два на звонок — и не закрывал их. `stop()` трека контекст не закрывает. Каждый контекст держит
  один из 10 звуковых потоков Chromium, так что через три звонка лимит кончался. Звонки короче минуты не страдали: страница
  замерзает только через минуту.
- Что изменилось: все заглушки берутся из одного беззвучного источника (`silent-audio-track.ts`) — один `AudioContext`
  на процесс, каждому звонку отдаётся выключенная копия трека. Если контекст закрыт или трек источника закончился,
  источник создаётся заново.
- На чём: Samsung SM-A528B ↔ веб TEST1, Wi-Fi (`scratchpad/run-cell.sh`), процесс приложения перезапущен
  (`am force-stop`) перед шагом 1.
- Шаги:
  1. Без владельца: 6 входящих по 15 с на свежем процессе (`DIR=in CYCLES=6 TALK=15`).
     - **Ожидается:** ни в одном звонке нет `exceed the max allowed number 10`, `The AudioContext encountered an error` и
       `[page-awake-tone] the tone was suspended`; все звонки соединяются.
     - **Раньше:** с 4-го звонка 3, 5, 6 ошибок лимита и приостановленный тон (`aleak2`).
  2. Без владельца: в том же процессе ещё 6 входящих, затем входящий голосовой на 100 с, веб кладёт трубку.
     - **Ожидается:** консоль страницы пишет весь звонок (нет паузы дольше 8 с после 60-й секунды); после отбоя веба экран
       звонка закрывается сам, сверху `MainActivity`.
     - **Раньше:** консоль замолкала через ~61 с, экран звонка оставался после отбоя (`wifion-in1`, `wifion-in2`).
  3. Регресс без владельца: исходящий видеозвонок в том же процессе.
     - **Ожидается:** звонок соединяется, у веба кадры телефона и звук, у телефона видео собеседника.
- Измерено 2026-09-17 без владельца, Samsung SM-A528B (Android 14, WebView 151) ↔ веб TEST1, Wi-Fi, APK `7a9ef45f`, один
  процесс приложения с холодного старта до конца (время по часам телефона):
  - Шаг 1 прошёл (`aleak3`): 6 входящих из 6 соединились, строк `exceed the max allowed number 10`,
    `The AudioContext encountered an error` и `[page-awake-tone] the tone was suspended` — 0 (до починки в звонках 4–6
    было 3, 5 и 6 ошибок, `aleak2`).
  - Шаг 2 прошёл. Ещё 6 входящих (`aleak4`) — 0 ошибок. 13-й звонок процесса (`aleak5`) длился 101 с: консоль страницы
    писала каждые 10 с без пауз до самого отбоя (24–31 строка за 10 с). Веб положил трубку в 16:03:10; телефон:
    `endCall reason=DISCONNECT` в 16:03:10.412, `dismissCallUI` через 6 мс, сверху `MainActivity`.
  - Шаг 3 прошёл (`vout-leak1`, исходящий видеозвонок, 14-й звонок процесса): у веба кадры телефона (149 → 328 за 6 с)
    и звук, у телефона `remote_video` 79–80 кадров за 4 с, своё видео 108–120; после отбоя `MODE_NORMAL`, сверху
    `MainActivity`. Ошибок лимита — 0.
- Статус: ☑ шаги 1–3 проверены 2026-09-17
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — свежий процесс, 8 входящих по 15 с, затем 116 с с отбоем с телефона: веб получил `m.call.hangup` через 90 мс (`fz9.log`); свежий процесс, 2 коротких, 100 с с отбоем с веба: телефон завершил через 0,8 с по JS (`endCall reason=DISCONNECT`), пуш `REMOTE_HANGUP` пришёл на 14 с позже как no-op (`fzweb.log`). Один раз в серии (138 с, 9-й звонок процесса) веб узнал об отбое только по таймауту ICE через 37 с (`s5-web.jsonl`) — не воспроизвелось, Wi-Fi стенда −79 дБм; наблюдать.

### Кандидаты ICE телефона доходят до собеседника в ответе и приглашении
- Коммит: `6b1b88cc`
- Почему нужен человек: `sdp-local-candidates.test.ts` и `rtc-peer-connection-proxy-local-candidates.test.ts`
  доказывают сборку описания на подменённом мосте. Получает ли собеседник кандидаты телефона и соединяется ли звонок,
  где прямой путь без них невозможен, видно только на аппарате.
- Найдено 2026-09-17 при разборе `vpn-ice-in1` (Samsung SM-A528B по LTE через VPN ↔ веб TEST1 в Wi-Fi). Звонок 2 не
  соединился. Все шесть кандидатов телефона (host, srflx, два relay) собрались до отправки ответа, SDK написал
  `sendAnswer() discarding 6 candidates that will be sent in answer`, отдельного `m.call.candidates` не было. У веба
  ответ применился (`stable`, ufrag телефона), но ICE 30 с оставался `new`: удалённых кандидатов у него не было ни
  одного. В звонках 1, 3–5 соединение шло только через relay-кандидат, который собрался после ответа и ушёл отдельным
  событием.
- Причина: SDK берёт ответ и приглашение из `peerConn.localDescription` и выбрасывает накопленные кандидаты — в браузере
  они уже в описании. У нативного движка SDP из `createAnswer`/`createOffer` кандидатов не содержит, а прокси отдавал
  это SDP как есть. Кандидаты, собранные до отправки, не доходили до собеседника никогда. В одной Wi-Fi-сети это не
  видно: веб узнаёт адрес телефона из входящих проверок связи.
- Что изменилось: прокси запоминает кандидаты из `onIceCandidate` и отдаёт `localDescription` и
  `currentLocalDescription` с ними в конце своей медиасекции, как браузер. Кандидаты прошлого поколения ICE (другой
  `ufrag`) после перезапуска в описание не попадают. Нативный движок получает своё SDP без изменений.
- Попутно замерено в том же прогоне (не чинилось): от «Принять» до отправки ответа 1,6–2,4 с. Из них 0,4–0,5 с —
  `probeAudioAvailability`, а пауза SDK в 200 мс перед ответом растягивается до 0,6–0,95 с: смена режима звука роняет
  тон страницы (`The AudioContext encountered an error`), скрытая беззвучная страница получает таймеры раз в секунду.
  В звонке 5 тон не упал — пауза 205 мс.
- На чём: Samsung SM-A528B ↔ веб TEST1 (`scratchpad/run-cell.sh`), для шага 5 — LTE через VPN владельца.
- Шаги:
  1. Без владельца: 3 звонка веб→Samsung по Wi-Fi, ответ тапом.
     - **Ожидается:** в `remoteDescription` веба есть строки `a=candidate:` телефона, их не меньше, чем N в
       `sendAnswer() discarding N candidates`; звонок соединяется, звук в обе стороны.
     - **Раньше:** в ответе ни одной строки `a=candidate:`.
  2. Без владельца: 3 звонка Samsung→веб.
     - **Ожидается:** в приглашении, которое получил веб, не меньше кандидатов, чем N в
       `gotLocalOffer() discarding N candidates`, остальные приходят событиями `m.call.candidates`.
  3. Без владельца: перезапуск ICE посреди звонка (`RESTART_AT`).
     - **Ожидается:** в новом предложении только кандидаты с новым ufrag телефона, старого ufrag нет; звонок
       продолжается.
  4. Регресс без владельца: видеозвонок в обе стороны (повторное согласование) соединяется, картинка и звук есть.
  5. С владельцем: серия входящих по LTE через VPN, как `vpn-ice-in1`.
     - **Ожидается:** соединяются все звонки, у веба в паре выбран кандидат телефона из ответа.
- Измерено 2026-09-17 без владельца, Samsung SM-A528B (Wi-Fi + VPN) ↔ веб TEST1 в Wi-Fi Mac, APK с `6b1b88cc`
  (`scratchpad/run-cell.sh`; веб считает кандидаты в событиях звонка, которые получил от телефона: в SDP
  `m.call.invite`/`answer`/`negotiate` и в `m.call.candidates`). В `remoteDescription` Chrome дописывает и
  кандидаты, пришедшие отдельными событиями, поэтому счёт идёт по событиям, а не по описанию.
  - Шаг 1 прошёл (`cand-in1`, `cand-in2`): 6 входящих из 6 соединились. В `cand-in2` в каждом из трёх звонков
    `sendAnswer() discarding 1 candidates`, и в `m.call.answer`, который получил веб, ровно 1 кандидат
    (`answer:1`). До починки в ответе не было бы ни одного.
  - Шаг 2 прошёл (`cand-out1`, `cand-out2`): 6 исходящих из 6 соединились. У исходящего SDK отправляет приглашение
    раньше первого кандидата: во всех шести `gotLocalOffer() discarding 0`, в приглашении 0 кандидатов, все пришли
    событиями `m.call.candidates` (4 + 1, 7, 4 + 1 …). Здесь терять было нечего и до починки.
  - Шаг 3 прошёл (`cand-out1`, `cand-out2`, перезапуск на 10-й секунде): в каждом из шести звонков ufrag телефона у
    веба сменился один раз, кандидатов старого поколения в описании веба 0, новые пришли `m.call.candidates`, звонок
    продолжился, исходящий звук веба рос до отбоя.
  - Шаг 4 прошёл (`video-plain1`): включение камеры посреди голосового звонка дало одно `m.call.negotiate` с 9
    кандидатами того же поколения, ответ применился, телефон отправил 168 кадров за 15 с, веб декодировал 364.
  - Звук: веб отправил телефону 22–27 КБ за 12–15 с разговора и 50–58 КБ за 28–30 с; от телефона пришло 1,6–7,3 КБ —
    пакеты тишины, телефон лежал в тихой комнате. На слух не проверялось.
- Измерено 2026-09-17 с владельцем, шаг 5: Samsung SM-A528B по LTE через VPN (Wi-Fi выключен) ↔ веб TEST1 в Wi-Fi
  Mac, APK с `c2ed5f98` (`lte-in1`, 5 входящих, ответ тапом через adb, разговор 20 с).
  - Все 5 соединились через 3–4 с после ответа (в `vpn-ice-in1` до починки звонок 2 не соединился, два других — дольше
    5 с).
  - `sendAnswer() discarding 5 candidates` в четырёх звонках, `discarding 4` в одном; в `m.call.answer`, который получил
    веб, столько же кандидатов (`answer:5`, `answer:4`).
  - У веба во всех пяти звонках выбрана пара `srflx/udp ↔ srflx/udp`. В звонках 2 и 5 телефон не прислал ни одного
    отдельного `m.call.candidates`, так что кандидат телефона в паре пришёл в ответе.
  - Строк `[voip-retry]`, `wrong state`, `failed to complete negotiation` нет. Звук: веб отправил телефону 33–36 КБ за
    20 с, от телефона пришло 2–4 КБ тишины.
- Статус: ☑ шаги 1–5 проверены 2026-09-17
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-08 — настоящая смена сети на Samsung (SIM MegaFon): звонок веб → телефон, на 15-й секунде `svc wifi disable` — телефон на LTE, пара ICE у веба пропала (входящий звук стоял ~5 с), через ~10 с новая пара `srflx/srflx` и звук пошёл; через 37 с `svc wifi enable` — за 5–9 с пара `host/host`, без паузы звука. Звонок 97 с в состоянии `connected` до отбоя веба, гейт зелёный (`lte-web.jsonl`, `lte-logcat.txt`).
- Статус: ☑ ветка чистки `refactor/calls-cleanup-2026-10` (отладочная сборка `324053c2`) 2026-10-08 — тот же сценарий на SIM MegaFon: Wi-Fi выкл → в консоли `[call-service] network none→cellular, restartIce` через 0,2 с (код перенесён в `call-engine-setup.ts`), у веба через 5 с пара `srflx/srflx`, звук почти без паузы; Wi-Fi вкл → `host/prflx`, звук без перерыва; звонок 98 с `connected`, гейт зелёный (`.bench/runs/rel/lte-branch-*`).

### Встречный перезапуск ICE на входящем звонке Android завершается
- Коммит: `c2ed5f98`
- Почему нужен человек: `rtc-peer-connection-proxy-glare.test.ts` доказывает порядок вызовов на подменённом мосте,
  `SdpTypesTest` — что `rollback` доходит до libwebrtc как откат. Принимает ли нативный libwebrtc откат и сходятся ли
  стороны после столкновения, видно только на аппарате.
- Найдено 2026-09-17 без владельца при проверке остаточных рисков `9d1f1036` (`glare-in1`, Samsung SM-A528B ↔ веб
  TEST1, звонок веб→телефон). Телефон и веб перезапустили ICE почти одновременно:
  ```
  04:42:16.439 [NativeRTCProxy] restartIce: firing negotiationneeded for the restart offer
  04:42:17.228 NativeWebRTCManager: setRemoteDescription failed: Failed to set remote offer sdp: Called in wrong state: have-local-offer
  04:42:17.234 onNegotiateReceived() failed to complete negotiation Error: setRemoteDescription failed
  ```
  Веб в тот же момент: `ignoring colliding negotiate event because we're impolite`. Ни один перезапуск не завершился,
  обе стороны остались в `have-local-offer`; ufrag телефона у веба не сменился. Сеть в прогоне не менялась, поэтому
  звук шёл, но при настоящем разрыве ICE не восстановился бы, и через 30 с звонок закончился бы.
- Причина: по правилам согласования в SDK на входящем звонке телефон — «вежливая» сторона: встречное предложение он
  принимает, а своё откатывает. Браузер откатывает неявно внутри `setRemoteDescription`, нативный API libwebrtc — нет,
  а прокси отката не делал; `WebRTCPlugin` тип `rollback` вообще не знал. SDK на обеих сторонах перезапускает ICE через
  2 с после разрыва, поэтому при смене сети во входящем звонке такое столкновение — обычный случай. В исходящем звонке
  телефон «невежливый», встречное предложение игнорирует, а веб откатывает своё сам — там всё работало.
- Что изменилось: если чужое предложение приходит, пока наше висит в `have-local-offer`, прокси сначала откатывает
  своё (`setLocalDescription` с типом `rollback`), возвращает прежнее локальное описание и потом применяет чужое.
  Незавершённый `setLocalDescription` он дожидается, два одновременных чужих предложения применяет по очереди.
  Перезапуск ICE, ждущий `stable`, до применения чужого предложения не уходит, а если применить его не удалось, уходит
  сразу.
- На чём: Samsung SM-A528B ↔ веб TEST1 (`scratchpad/run-cell.sh`: `RESTART_AT` — перезапуск на телефоне, `WEB_DUP_AT`
  с большим `WEB_DUP_GAP_MS` — перезапуск на вебе); для шага 4 — смена сети с владельцем.
- Шаги:
  1. Без владельца: 5 входящих (`DIR=in`) со встречным перезапуском на 7–8-й секунде.
     - **Ожидается:** в звонках, где предложения столкнулись (у веба `ignoring colliding negotiate event`), в логе
       телефона `rolling back our offer for the peer's offer`, затем `setRemoteDescription success`, телефон
       отправил ответ; у веба ufrag телефона сменился; `Called in wrong state: have-local-offer` нет; звонок и звук
       продолжаются.
     - **Раньше:** `setRemoteDescription failed … have-local-offer`, ufrag не менялся.
  2. Регресс без владельца: 3 исходящих (`DIR=out`) со встречным перезапуском — отката нет, SDK телефона
     игнорирует предложение веба, веб отвечает на предложение телефона.
  3. Регресс без владельца: обычный перезапуск и включение камеры посреди звонка — строки отката нет.
  4. С владельцем: входящий звонок, посреди разговора выключить Wi-Fi (или включить, если звонок шёл по LTE).
     - **Ожидается:** звонок восстанавливается, звук возвращается.
- Измерено 2026-09-17 без владельца, Samsung SM-A528B (Wi-Fi + VPN) ↔ веб TEST1, APK с `c2ed5f98`
  (`scratchpad/run-cell.sh`, `RESTART_AT=7`, `WEB_DUP_AT=8`):
  - Шаг 1 прошёл (`glare-in2`, 5 входящих). Предложения столкнулись в трёх звонках: у веба `ignoring colliding
    negotiate event because we're impolite`, у телефона —
    ```
    04:59:44.098 [NativeRTCProxy] restartIce: firing negotiationneeded for the restart offer
    04:59:48.680 [NativeRTCProxy] setRemoteDescription: rolling back our offer for the peer's offer
    04:59:48.708 onNegotiateReceived() set remote description: offer
    04:59:48.729 onNegotiateReceived() create an answer
    ```
    и у веба следом `set remote description: answer`. ufrag телефона у веба сменился (`bem+ → an5t`, `SpQo → Rrpi`,
    `i/Y0 → 1pDy`), строк `Called in wrong state` нет. В двух других звонках перезапуски разошлись по времени на
    ~1 с и прошли по очереди без отката. Все 5 звонков дожили до отбоя, веб отправил телефону 56–60 КБ звука.
  - Шаг 2 прошёл. В `glare-out1` и `glare-out2` (3 исходящих) настоящего столкновения не вышло: предложения
    расходились на ~1 с и прошли по очереди. После сдвига перезапуска телефона на 0,3 с (`glare-out3`, 4 исходящих,
    `RESTART_AT=7.3`) предложения столкнулись в звонках 2 и 3:
    ```
    05:13:47.079 [NativeRTCProxy] restartIce: firing negotiationneeded for the restart offer
    05:13:47.691 onNegotiateReceived() ignoring colliding negotiate event because we're impolite
    05:13:47.882 onNegotiateReceived() set remote description: answer
    ```
    Веб принял предложение телефона (`set remote description: offer`) и ответил; ufrag телефона у веба сменился один
    раз (`CAEc → 8bJe`, `zguO → 176D`). Строк отката и `Called in wrong state` у телефона нет. Все 4 звонка дожили до
    отбоя в `connected`/`stable`; звук как в звонках без столкновения: веб отправил телефону 58–59 КБ, от телефона
    ~3 КБ тишины.
  - Шаг 3 прошёл: включение камеры (`regress-video2`) — одно `m.call.negotiate`, веб получил 249 кадров; обычный
    перезапуск во входящих (`regress-restart2`, 2 звонка) — ufrag сменился один раз. Строк отката нет.
- Измерено 2026-09-17 с владельцем, шаг 4: входящий голосовой, Samsung по LTE через VPN ↔ веб TEST1 в Wi-Fi Mac, APK с
  `c2ed5f98` (`wifion-in2`, разговор 120 с). Через ~50 с разговора владелец включил Wi-Fi, время по часам телефона:
  ```
  13:19:21.662 [call-service] network cellular→wifi, restartIce
  13:19:21.669 [NativeRTCProxy] restartIce: firing negotiationneeded for the restart offer
  13:19:22.038 gotLocalOffer() discarding 0 candidates that will be sent in offer
  13:19:28.383 onNegotiateReceived() set remote description: answer
  ```
  - Пара ICE ушла на Wi-Fi уже в 13:19:22 (`prflx↔host`), до ответа на предложение. У веба ufrag телефона сменился один
    раз, пара `host/udp ↔ prflx/udp`. Звук от телефона пропал на ~2 с и вернулся, звонок дожил до отбоя веба на 120-й
    секунде.
  - Веб в этот раз сам не перезапускал ICE, столкновения не было — строки отката нет; `[voip-retry]` нет. Откат при
    столкновении проверен шагом 1.
  - Отбой веба телефон не обработал: страница замёрзла через 62 с после ответа, за ~10 с после смены сети. К смене сети
    это не относится — то же в `wifion-in1` без смены сети. Причина — утечка звуковых потоков, отдельная запись «Звонок
    дольше минуты узнаёт об отбое после нескольких звонков подряд».
- Статус: ☑ шаги 1–4 проверены 2026-09-17
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-08 — настоящая смена сети на Samsung (SIM MegaFon): звонок веб → телефон, на 15-й секунде `svc wifi disable` — телефон на LTE, пара ICE у веба пропала (входящий звук стоял ~5 с), через ~10 с новая пара `srflx/srflx` и звук пошёл; через 37 с `svc wifi enable` — за 5–9 с пара `host/host`, без паузы звука. Звонок 97 с в состоянии `connected` до отбоя веба, гейт зелёный (`lte-web.jsonl`, `lte-logcat.txt`).
- Статус: ☑ ветка чистки `refactor/calls-cleanup-2026-10` (отладочная сборка `324053c2`) 2026-10-08 — тот же сценарий на SIM MegaFon: Wi-Fi выкл → в консоли `[call-service] network none→cellular, restartIce` через 0,2 с (код перенесён в `call-engine-setup.ts`), у веба через 5 с пара `srflx/srflx`, звук почти без паузы; Wi-Fi вкл → `host/prflx`, звук без перерыва; звонок 98 с `connected`, гейт зелёный (`.bench/runs/rel/lte-branch-*`).

### Второй звонок перерисовывает экран входящего
- Коммит: `e3079e09`
- Почему нужен человек: нужны три аккаунта — на аппарат звонит A, и пока экран
  входящего висит, звонит B. На стенде из двух эмуляторов третьего нет, а
  привязка вьюх Android-юнит-тестом не проверяется.
- На чём: реальный аппарат + два звонящих аккаунта.
- Шаги:
  1. Позвонить с аккаунта A, не отвечать — экран входящего на месте.
  2. Через 10–15 секунд позвонить с аккаунта B на тот же аппарат.
  3. На экране обязано смениться имя, тип звонка и инициалы на аккаунт B,
     а обратный отсчёт — начаться заново с 30. До фикса `setIntent()` подменял
     звонок «под капотом»: на экране оставался A, а зелёная кнопка отвечала B.
  4. Нажать «Принять» — соединиться должно именно с B.
- Измерено 2026-09-10 на Samsung SM-A528B (Android 14), три стороны: веб TEST1
  (A) и веб `test23438111` (B). Сборка `f83b30e7` с FCM, приложение на экране
  (JS жив), `USE_FULL_SCREEN_INTENT` не выдан. Логи `scratchpad/runs/rebind2-*`,
  скрипт `scratchpad/run-rebind.sh`: B заранее открывает чат и звонит по
  файлу-триггеру через 8 с после появления рингера A. Первый прогон
  (`rebind1-*`) не засчитан: B дозвонился через 7 с после того, как рингер A
  сам отклонил звонок на 30-й секунде.
  - Шаги 1–2 проходят: рингер A на экране (`test3823818`), B позвонил через
    21 с после начала звонка A.
  - Шаг 3 проходит в той части, что видна этой парой аккаунтов. В 22:47:41.653
    в логе `onNewIntent: second call 1789069660105wNd11mr5fMJ9bMkp displacing
    1789069639285hgNn3nMdc8lxRzqJ on screen`. Через 3 с на экране
    `test23438111` и отсчёт `28s` — у A оставалось бы ~7 с. Инициалы у обоих
    аккаунтов одинаковые («TE»), тип звонка у обоих голосовой, так что их смену
    не увидеть.
  - **Шаг 4 провален: пока приложение открыто, «Принять» не может соединить
    с B.**
    ```
    22:47:41.397 I/Capacitor/Console: [call-service] handleIncomingCall: callId=1789069660105wNd11mr5fMJ9bMkp, roomId=!NDxNWedLDBbmFoqirc:matrix.pocketnet.app, type=voice
    22:47:41.401 I/Capacitor/Console: [call-service] handleIncomingCall: already in call, rejecting
    22:47:41.653 D/IncomingCallActivity: onNewIntent: second call 1789069660105wNd11mr5fMJ9bMkp displacing 1789069639285hgNn3nMdc8lxRzqJ on screen
    22:47:41.739 E/CallConnectionService: onCreateIncomingConnectionFailed
    22:47:41.760 E/CallConnectionService: onCreateIncomingConnectionFailed
    22:47:52.211 I/Capacitor/Console: [call-service] rejectCall: invoked, hasCall=true
    22:47:52.261 D/IncomingCallActivity: Dismissing incoming call screen (remote hangup)
    22:47:52.262 D/CallConnection: onDisconnect: 1789069639285hgNn3nMdc8lxRzqJ
    ```
    - JS отклонил B через 4 мс после приглашения по `/sync`: `hasLiveCall` в
      `call-store.ts` считает живым и ещё звонящий A. Экран перерисовался на B
      через 250 мс после отказа — пользователю показан звонящий, которому уже
      отказано, со свежим отсчётом.
    - Telecom не принял регистрацию B (`onCreateIncomingConnectionFailed` ×2),
      слот по-прежнему держит A в RINGING. Комментарий в `onNewIntent` («its
      Telecom connection was still RINGING, and onCreateIncomingConnection
      released it») здесь не выполняется: до `onCreateIncomingConnection` B не
      дошёл.
    - Нажатие в этом окне никого бы не соединило. `IncomingAcceptPolicy`
      отвечает слоту только с тем же id, поэтому «Принять» ушло бы в JS как
      ответ на B, а B JS уже отклонил.
    - В 22:47:52, через 32 с после приглашения A, сработал 30-секундный таймер
      JS для A (`call-service.ts`, «Auto-reject after 30s»). Он отклонил A и
      закрыл рингер, показывавший B, — через 11 с после перерисовки вместо
      обещанных 30. Нажать было не на что (`no btn_accept on screen`); обоим
      звонящим пришёл отказ.
  - Вариант с убитым JS, когда рингер поднимает только пуш, не проверен. Сборка
    предупреждает, что без full-screen intent входящий будет только heads-up.
    Повторить на стадии, где владелец выдаёт это разрешение.
- После `27541373` звонок из другой комнаты экран не перерисовывает, и шаги 3–4
  этой записи верны только для повторного звонка из той же комнаты. Проверка
  новой логики — запись «Второй звонок из другой комнаты не забирает экран у
  звонящего».
  - Повторный звонок из той же комнаты проверен в той записи, шаг 3 (`srr1`, 2026-09-15):
    новый звонок получил свой рингер, «Принять» ответило на него.
- Статус: ☒ шаг 4 провален 2026-09-10 и больше не повторяется в этом виде: `27541373` решил иначе, звонок из
  другой комнаты экран звонящего не перерисовывает. Новое поведение проверено 2026-09-15 в записи «Второй звонок
  из другой комнаты не забирает экран у звонящего», перерисовка для той же комнаты — там же (`srr1`).
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — во время разговора веб TEST1 ↔ Samsung TEST2 позвонил TEST3 (дев-сборка, комната `!eoAhqQOIRYibcOJofP`): у TEST3 `connecting` → `ended` за 1 с (занято), первый разговор дожил до отбоя веба на 62-й секунде, экран входящего не появлялся, Telecom после — пуст, MODE_NORMAL (`second-t3.log`, `second-web.jsonl`).

### «Динамик» переключает звук через Telecom
- Коммит: `4adc0eec`
- Почему нужен человек: тесты доказывают три вещи. Устройства переводятся в
  маршруты Telecom (`TelecomAudioRouteTest`). Правило пина действует и для смены
  маршрута самим Telecom (`AudioRoutePolicyTest`). Проводка на месте
  (`TelecomAudioRouteContractTest`): выбор уходит в соединение Telecom —
  `requestCallEndpointChange` на Android 14+, `setAudioRoute` раньше, — а маршрут,
  о котором сообщил Telecom, показывается в интерфейсе. Слышно ли громкий динамик и
  как ведёт себя настоящая гарнитура, видно только на аппарате.
- На чём: реальный Android 14+; отдельно — Android 13 или ниже (путь
  `setAudioRoute`). Годится Samsung SM-A528B с AirPods Pro 2 ↔ веб TEST1
  (`scratchpad/run-stage3-route.sh`).
- Найдено 2026-09-13 при проверке «Громкая связь: отказ и пин ручного выбора».
  Аудиорежимом звонка владеет Telecom, и `setCommunicationDevice` из `AudioRouter`
  игнорировался: за 16 выборов «Динамик» звуковая политика ни разу не выбрала
  громкий динамик.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`. Голосовой звонок с веба, ответить на
     телефоне.
  2. «Аудио» → «Динамик».
     - **Ожидается:** звук из решётки на нижнем торце. В логе
       `requestCallEndpointChange(SPEAKER): done`, у Telecom
       `Entering state ActiveSpeakerRoute`, у звуковой политики
       `selected devices {AUDIO_DEVICE_OUT_SPEAKER`. Значок «Аудио» — динамик.
     - **Раньше:** звук оставался в верхней части телефона, Telecom не выходил из
       `ActiveEarpieceRoute`.
  3. «Аудио» → «Динамик телефона» — звук снова в верхней части телефона; ещё раз
     «Динамик» — снова внизу.
  4. При включённом динамике подключить AirPods.
     - **Ожидается:** звук остаётся на динамике или возвращается на него через
       мгновение, в логе `asking for SPEAKER` (в сборках до «Видеозвонок возвращается
       на громкий динамик…» — `restoring pinned SPEAKER`).
     - Выбрать AirPods — звук в AirPods; убрать AirPods в кейс — звук в верхней
       части телефона.
  5. Видеозвонок: звук сразу из решётки на нижнем торце, в логе
     `requestCallEndpointChange(SPEAKER): done` после `start(video)`.
  6. Переключатель динамика в окне звонка приложения — то же, что шаг 2.
- Измерено 2026-09-15 (UTC) с владельцем на Samsung SM-A528B (Android 14), сборка
  `044f25f5` с FCM, AirPods Pro 2. Голосовой звонок с веба TEST1 (`route4`,
  `scratchpad/run-stage3-route.sh`), видеозвонки с телефона (`rearmirror1`) и с веба
  (`route7v`, тот же скрипт с `VIDEO=1`), разговор с ответом ножкой (`ho-talkopen2`);
  логи в `scratchpad/runs/`, время по часам телефона.
  - **Шаги 2–3 прошли** (`route4`). Каждый выбор на шторке доходит до Telecom и
    звуковой политики; владелец слышал звук снизу после «Динамик» и сверху после
    «Динамик телефона»:
    ```
    03:01:08.728 D/AudioRouter: setDevice: SPEAKER (pinned)
    03:01:09.450 I/Telecom: … Entering state ActiveSpeakerRoute: CSW.rCEC->CARSM.pM_USER_SWITCH_SPEAKER(cfc)@Gx0
    03:01:09.458 V/APM_AudioPolicyManager: getNewOutputDevices selected devices {AUDIO_DEVICE_OUT_SPEAKER, @:}
    03:01:09.481 D/CallConnection: requestCallEndpointChange(SPEAKER): done
    03:01:18.520 D/AudioRouter: setDevice: EARPIECE (pinned)
    03:01:18.522 I/Telecom: … Entering state ActiveEarpieceRoute: CSW.rCEC->CARSM.pM_USER_SWITCH_EARPIECE(cfc)@GyA
    03:01:18.570 V/APM_AudioPolicyManager: getNewOutputDevices selected devices {AUDIO_DEVICE_OUT_EARPIECE, @:}
    ```
  - **Шаг 4, подключение AirPods — прошло.** Telecom сам увёл звонок в гарнитуру,
    приложение вернуло закреплённый динамик за 0,9 с (на слух владелец этот момент
    отдельно не подтверждал):
    ```
    03:02:30.167 I/Telecom: … Entering state ActiveBluetoothRoute: BSR.oR->CARSM.pM_BT_ACTIVE_DEVICE_PRESENT->…
    03:02:31.014 D/AudioRouter: Telecom moved the call to BLUETOOTH — restoring pinned SPEAKER
    03:02:31.889 I/Telecom: … Entering state ActiveSpeakerRoute: …->CSW.rCEC->CARSM.pM_USER_SWITCH_SPEAKER(cast)@E-E-…
    03:02:31.905 D/CallConnection: requestCallEndpointChange(SPEAKER): done
    ```
  - **Шаг 4, «Выбрать AirPods» — провалено.** С динамика выбор AirPods ничего не
    меняет, 5 раз из 5 (03:02:44, 03:03:22, 03:03:49, 03:04:13, 03:04:26). Telecom
    отвечает успехом через 15–30 мс, но в `ActiveBluetoothRoute` не переходит,
    гарнитуру не подключает (`connectAudio()` нет), звуковая политика остаётся на
    динамике:
    ```
    03:03:49.576 D/AudioRouter: setDevice: BLUETOOTH (pinned)
    03:03:49.589 V/APM_AudioPolicyManager: getNewOutputDevices selected devices {AUDIO_DEVICE_OUT_SPEAKER, @:}
    03:03:49.605 D/CallConnection: requestCallEndpointChange(BLUETOOTH): done
    03:04:10.060 D/AudioRouter: setDevice: SPEAKER (pinned)
    ```
    С «Динамика телефона» тот же выбор сработал 4 раза из 5:
    ```
    03:03:44.295 D/AudioRouter: setDevice: BLUETOOTH (pinned)
    03:03:44.311 I/BluetoothHeadset: connectAudio()
    03:03:44.314 I/Telecom: … Entering state ActiveBluetoothRoute: CSW.rCEC->CARSM.pM_USER_SWITCH_BLUETOOTH->BRM.pM_100->CARSM.pM_BT_AUDIO_CONNECTED…
    03:03:44.346 D/CallConnection: onCallEndpointChanged: 1789430434328qlnkDJlanqHMlEBQ -> BLUETOOTH
    ```
    Владелец: с «Динамика» на AirPods звук иногда не переключался, а через «Динамик
    телефона» иногда переключался. До нашего `onError` отказ не доходит, поэтому в логе
    приложения провала не видно.
  - Шаг 4, «убрать AirPods в кейс» — прошло по логу в голосовом звонке
    (`ho-talkopen2`): после выбора AirPods и кейса звонок перешёл в трубку и у Telecom,
    и у звуковой политики. На вопрос, откуда звук после кейса, владелец ответил только,
    что звук был в наушниках, пока они были подключены:
    ```
    03:51:16.700 D/AudioRouter: setDevice: BLUETOOTH (pinned)
    03:51:27.951 I/Telecom: … Entering state ActiveEarpieceRoute: BSR.oR->BRM.pM_201->CARSM.pM_BT_AUDIO_DISCONNECTED@HTc
    03:51:27.976 V/APM_AudioPolicyManager: getNewOutputDevices selected devices {AUDIO_DEVICE_OUT_EARPIECE, @:}
    03:51:28.951 D/CallConnection: onCallEndpointChanged: 1789433316759339IPRcYQc8yeL5A -> EARPIECE
    ```
  - **Шаг 5 прошёл.** В трёх видеозвонках (два с телефона в `rearmirror1`, один с веба в
    `route7v`) динамик запрошен сразу после `start(video)`, Telecom и звуковая политика
    согласны. После `rearmirror1` владелец ответил «скорее сверху»; в `route7v` владелец
    закрыл пальцем решётку на нижнем торце, и звук заметно стих — он шёл снизу:
    ```
    03:41:46.630 D/AudioLifecycle: start(video): set mode=MODE_IN_COMMUNICATION, initial active=SPEAKER
    03:41:47.175 I/Telecom: … Entering state ActiveSpeakerRoute: CSW.rCEC->CARSM.pM_USER_SWITCH_SPEAKER(cfc)@HLI
    03:41:47.416 D/CallConnection: requestCallEndpointChange(SPEAKER): done
    03:41:47.505 V/APM_AudioPolicyManager: getOutput() stream 0 selected devices {AUDIO_DEVICE_OUT_SPEAKER, @:}, output 13
    ```
    Попытки `route5v` и `route6v` не в счёт: веб не нашёл кнопку видеозвонка (в личном
    чате она в «Инфо» → «Ещё»), потом звонок пропустили и рингер закрылся по своему
    30-секундному сроку.
  - **Видеозвонок после AirPods — провалено** (остаточный риск этой записи). В `route7v`
    AirPods подключились посреди видеозвонка, звук ушёл в них. Когда AirPods убрали в
    кейс, Telecom сам перевёл звонок в трубку, и приложение до конца звонка динамик
    обратно не запросило; владелец: звук «скорее сверху»:
    ```
    03:42:32.731 I/Telecom: … Entering state ActiveBluetoothRoute: BSR.oR->CARSM.pM_BT_ACTIVE_DEVICE_PRESENT->…
    03:42:33.665 D/CallConnection: onCallEndpointChanged: 1789432898580IiStHgeULYUe0Fy4 -> BLUETOOTH
    03:42:59.011 I/Telecom: … Entering state ActiveEarpieceRoute: BSR.oR->BRM.pM_201->CARSM.pM_BT_AUDIO_DISCONNECTED@HNA
    03:42:59.036 V/APM_AudioPolicyManager: getNewOutputDevices selected devices {AUDIO_DEVICE_OUT_EARPIECE, @:}
    03:42:59.707 D/CallConnection: onCallEndpointChanged: 1789432898580IiStHgeULYUe0Fy4 -> EARPIECE
    ```
  - **Шаг 6 прошёл** (`route4`): кнопка громкой связи в окне звонка приложения (нажата
    через CDP, `scratchpad/run-route-toggle.sh`) увела звонок в трубку и вернула на
    динамик; владелец слышал, как звук ушёл наверх и вернулся вниз:
    ```
    03:01:36.670 D/AudioRouter: setDevice: EARPIECE (pinned)
    03:01:36.675 I/Telecom: … Entering state ActiveEarpieceRoute: CSW.rCEC->CARSM.pM_USER_SWITCH_EARPIECE(cfc)@GzA
    03:01:37.510 D/CallConnection: requestCallEndpointChange(EARPIECE): done
    03:01:44.126 D/AudioRouter: setDevice: SPEAKER (pinned)
    03:01:44.922 I/Telecom: … Entering state ActiveSpeakerRoute: CSW.rCEC->CARSM.pM_USER_SWITCH_SPEAKER(cfc)@Gzk
    03:01:44.928 D/CallConnection: requestCallEndpointChange(SPEAKER): done
    ```
  - Android 13 и ниже (путь `setAudioRoute`) не проверялся — нет аппарата.
- Статус: ☑ шаги 2, 3, 5, 6 и первая половина шага 4 (динамик остаётся при подключении AirPods) прошли 2026-09-15.
  Провал второй половины шага 4 закрыт починками: выбор AirPods с динамика — `2646c129`, 9 из 9 с первого нажатия
  2026-09-16; видеозвонок после ухода AirPods — `ca6710fe` и `4af24d71`, проверены 2026-09-15 и 2026-09-16.
  Android 13 и ниже (путь `setAudioRoute`) не проверялся — нет аппарата.
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — нативный экран звонка Samsung, «Аудиовыход»: «Динамик» → Telecom `route: SPEAKER`, «Динамик телефона» → `route: EARPIECE`, снова «Динамик» → `SPEAKER`; режим всё время MODE_IN_COMMUNICATION, после отбоя MODE_NORMAL (`speaker-*.log`, `batch6.log`).

### Выбор AirPods с громкого динамика доходит до гарнитуры
- Коммит: `07e20893`
- Почему нужен человек: тесты доказывают правило (`AudioRoutePolicyTest`) и проводку
  (`TelecomAudioRouteContractTest`). Пока Telecom на громком динамике, выбор Bluetooth
  сначала переводит звонок в трубку. Когда Telecom сообщает о трубке, приложение просит
  гарнитуру. Подключит ли Telecom после этого AirPods, видно только на аппарате.
- На чём: реальный Android 14 (API 34+) с AirPods; годится Samsung SM-A528B ↔ веб TEST1.
- Найдено 2026-09-15 при проверке «"Динамик" переключает звук через Telecom», шаг 4
  (`route4`). С громкого динамика приходило `requestCallEndpointChange(BLUETOOTH): done`,
  но Telecom так и не обработал `USER_SWITCH_BLUETOOTH` — 5 из 5. Из трубки тот же выбор
  давал `USER_SWITCH_BLUETOOTH` и `connectAudio()`.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. AirPods подключены к телефону. Позвонить телефону с веба TEST1, принять, «Аудио» →
     «Динамик» — звук внизу.
  3. «Аудио» → AirPods.
     - **Ожидается:** в логе `setDevice: BLUETOOTH via EARPIECE — Telecom is on SPEAKER`.
       У Telecom `USER_SWITCH_EARPIECE` и `Entering state ActiveEarpieceRoute`, затем
       `Telecom moved the call to EARPIECE — asking for BLUETOOTH`, `USER_SWITCH_BLUETOOTH`,
       `connectAudio()` и `Entering state ActiveBluetoothRoute`. Звук в AirPods; перед
       этим трубка звучит коротко.
     - **Раньше:** `requestCallEndpointChange(BLUETOOTH): done`, звук оставался на
       динамике.
  4. Повторить шаги 2–3 ещё четыре раза — AirPods каждый раз.
  5. Регресс, из трубки: «Аудио» → «Динамик телефона», затем AirPods. Сразу
     `USER_SWITCH_BLUETOOTH`, строки `via EARPIECE` нет.
  6. Регресс, видеозвонок: шаги 2–3 с видеозвонком. Звук в AirPods: правило видеозвонка
     не возвращает звук на динамик посреди перехода.
- Измерено 2026-09-15 с владельцем на Samsung SM-A528B (Android 14), сборка `49a2281b`, AirPods
  Pro 2. Скрипт `scratchpad/run-airpods-route.sh`, логи `scratchpad/runs/airpods*`, время по часам
  телефона (МСК). Выбор засчитан, если за ним у Telecom есть
  `USER_SWITCH_BLUETOOTH` и `Entering state ActiveBluetoothRoute`.
  - **Шаги 3–6 провалены.** Переход через трубку выполняется каждый раз, а гарнитуру Telecom
    подключает не всегда. Промах оставляет звук в трубке — ровно остаточный риск ниже.
    - `airpods1`, голосовой: с «Динамика» — 4 из 7 (шаги 3–4), прямо из трубки — 1 из 4 (шаг 5).
      Владелец насчитал «2–3 раза» в AirPods, в остальные разы писк оставался в верхнем динамике.
    - `airpods2`, видеозвонок (шаг 6): с «Динамика» — 0 из 4. Повторный выбор AirPods через 3–10 с
      после промаха — 4 из 4, «Динамик» → «Динамик телефона» → AirPods — 2 из 2.
  - Промахи одинаковы: наш приёмник пишет `done`, а Telecom `USER_SWITCH_BLUETOOTH` не
    обрабатывает. После первого выбора в `airpods2` за 4 с — ни `USER_SWITCH_BLUETOOTH`, ни
    `Entering state`:
    ```
    20:41:25.605 D/AudioRouter: setDevice: BLUETOOTH via EARPIECE — Telecom is on SPEAKER
    20:41:25.612 I/Telecom: … Entering state ActiveEarpieceRoute: CSW.rCEC->CARSM.pM_USER_SWITCH_EARPIECE(cfc)@EIo
    20:41:26.487 D/CallConnection: onCallEndpointChanged: 1789493951074OYP7WbadZdXmDZLL -> EARPIECE
    20:41:26.487 D/AudioRouter: Telecom moved the call to EARPIECE — asking for BLUETOOTH
    20:41:26.539 D/CallConnection: requestCallEndpointChange(BLUETOOTH): done
    ```
  - Все 31 выбор гарнитуры в `route4`, `airpods1` и `airpods2` подчиняются одному правилу.
    - Когда выбор другого маршрута снял звук с гарнитуры (`DISCONNECT_BT`, `BT_AUDIO_LOST`),
      Telecom молча отбрасывает запросы гарнитуры через `requestCallEndpointChange`.
    - Отбрасывает, пока не пройдёт переключение между двумя маршрутами без гарнитуры, начатое хотя
      бы за ~2 с до запроса. Время с потери гарнитуры не важно: прямые повторы без такого
      переключения промахивались и через 42 с.
    - Переход через трубку просит гарнитуру через 0,6–1,0 с после своего же переключения, поэтому
      и промахивается. Механизм внутри Samsung Telecom не выяснен.
  - **Пробная сборка** (`airpods-exp1`, голосовой): `49a2281b` с правкой вне репозитория — на
    Android 14 запрос гарнитуры идёт через `setAudioRoute(ROUTE_BLUETOOTH)` в обход
    `CallEndpointController`, без перехода через трубку.
    - 5 выборов AirPods из 5 сработали с первого нажатия: 3 с «Динамика» и 2 с «Динамика
      телефона», каждый через 8–14 с после того, как выбор другого маршрута снял звук с гарнитуры.
      Такие прямые запросы через `requestCallEndpointChange` не сработали ни разу: 5 в `route4`
      и 3 в `airpods1`.
    - `USER_SWITCH_BLUETOOTH` приходил через 0–3 мс после запроса, `ActiveBluetoothRoute` — через
      11–19 мс:
      ```
      21:25:35.717 I/Telecom: … Entering state ActiveSpeakerRoute
      21:25:36.093 I/Telecom: BluetoothRouteManager: … received message: BT_AUDIO_LOST.
      21:25:45.611 D/CallConnection: requestAudioRoute(BLUETOOTH): setAudioRoute experiment
      21:25:45.614 I/Telecom: CallAudioRouteStateMachine: Message received: USER_SWITCH_BLUETOOTH=1102, arg1=0
      21:25:45.628 I/Telecom: … Entering state ActiveBluetoothRoute
      21:25:46.825 D/CallConnection: onCallEndpointChanged: 17894966957965x8ycyGxII0hTJz4 -> BLUETOOTH
      ```
    - AirPods в кейсе в конце звонка — звонок в трубке (`Entering state ActiveEarpieceRoute` в
      21:27:58.410).
- Остаточное: если Telecom дойдёт до трубки, но гарнитуру не подключит, звук останется в
  трубке, а значок «Аудио» покажет AirPods.
- Статус: ☒ провалено 2026-09-15 (`airpods1`, `airpods2`): переход через трубку подключает AirPods не всегда.
  Заменено `2646c129` (запись «Выбор AirPods доходит до гарнитуры с любого маршрута», проверена 2026-09-16:
  9 выборов из 9 с первого нажатия); переход через трубку убран, шаги 3–6 в этом виде не повторить.
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-08 — см. `2646c129`: с громкого динамика AirPods выбираются с первого нажатия 3 раза из 3.

### Медленный вход в Matrix не запускает второй клиент
- Коммит: `860dd940`
- Почему нужен человек: тест `matrix-client-stale-init.test.ts` доказывает правило на подменённом SDK. Опоздавшая
  попытка `init()` не ставит свой клиент и не трогает `ready`/`error`. Новый клиент останавливает прежний. Что на
  аппарате остаётся один цикл `/sync` и один звонок SDK на входящий, видно только на телефоне с медленной сетью.
- Найдено 2026-09-17 на стадии 6 (Samsung SM-A528B, LTE через VPN, `vpn-ice-in1`). В процессе, запущенном около
  02:28 на медленной сети, шли два цикла `/sync` (пары запросов с разницей в миллисекунды). Каждый входящий звонок
  создавал два звонка SDK и два нативных соединения (`pc_9`, `pc_10`, `duplicate Call.incoming ignored`), один из
  пяти звонков не соединился. Холодный старт на быстрой сети дубля не дал (`vpn-cold1`).
- Причина: `connectMatrixWithRetry` даёт `init()` 45 с, но по таймауту попытка не останавливается. Её вход ждал
  дальше, повтор запускал клиент, а когда первый вход возвращался, та же попытка запускала второй клиент рядом.
  Воспроизведено без владельца (`slow-login2`, `scratchpad/phone-slow-login.mjs`: первый `POST /login` удержан 60 с
  через DevTools):
  ```
  03:08:56.932 [slow-login] holding the first login request for 60000 ms
  03:09:41.830 [auth] Matrix connect attempt 1 failed: … timed out after 45000ms
  03:09:43.632 FetchHttpApi: <-- POST …/login [668ms 200]
  03:09:57.638 FetchHttpApi: <-- POST …/login [60705ms 200]
  ```
  Дальше два независимых цикла `/sync`: запросы уходят в :44 и в :58 каждой минуты.
- Что изменилось: каждый `init()` и каждая сборка клиента в `MatrixClientService` получают номер. Сборка, которую
  опередила более новая, после входа, после запуска хранилища и после `startClient` бросает свой клиент (запущенный —
  останавливает). Опоздавший `init()` не пишет `client`, `ready`, `error` и `building`. Ставя новый клиент, сервис
  останавливает прежний, если тот ещё работает: иначе поздний успех последней попытки, от которой хранилище
  авторизации уже отказалось, оставался бы рядом с клиентом следующего повтора. Если сборку `init()` опередила сборка
  восстановления, `init()` не затирает её клиент пустым значением (найдено на ревью).
- Остаточное: опоздавшая попытка всё равно доводит свой вход до конца. При сохранённом `device_id` сервер выдаёт ещё
  один токен того же устройства, клиент им не пользуется.
- На чём: Samsung SM-A528B, любая сеть (`scratchpad/phone-slow-login.mjs`, logcat).
- Шаги:
  1. `DELAY_MS=60000 node phone-slow-login.mjs` при открытом приложении, logcat пишется.
     - **Ожидается:** `attempt 1 failed: … timed out`, потом успешный вход повтора, после возврата первого входа
       `[matrix] a newer client build started while this login was waiting, dropping it`. Дальше один цикл `/sync`:
       следующий запрос уходит только после ответа на предыдущий.
     - **Раньше:** два цикла `/sync` со сдвигом (`slow-login2`).
  2. Звонок веб→телефон после шага 1.
     - **Ожидается:** одно нативное соединение на звонок, строки `duplicate Call.incoming ignored` нет, звонок
       соединяется.
  3. Регресс: холодный старт на быстрой сети — Matrix готов, один цикл `/sync`, звонок проходит.
- Измерено 2026-09-17 без владельца на Samsung SM-A528B (Wi-Fi + VPN владельца), APK `3827e072`:
  - `slow-login3` — шаг 1: первый вход удержан 60 с, попытка 1 отвалилась по таймауту в 03:28:45, вход повтора —
    03:28:47, удержанный вход вернулся в 03:29:01 и отброшен (`[matrix] a newer client build started while this
    login was waiting, dropping it`). За 2 минуты после этого один цикл `/sync`: одновременно не больше одного
    запроса, следующий уходит только после ответа на предыдущий (на APK до починки — два цикла, `slow-login2`).
  - `slow-login3-call` — шаг 2: то же удержание без перезагрузки страницы, затем звонок веб→телефон. Одно нативное
    соединение, `duplicate Call.incoming ignored` нет, у веба `connected` через 3 с после ответа.
  - `cold-regress1` — шаг 3: холодный старт без задержек, один цикл `/sync`, звонок телефон→веб соединился.
- Статус: ☑ шаги 1–3 прошли 2026-09-17

### Проба эхоподавителя не срабатывает ложно на здоровом аппарате
- Коммиты: `3cc4feee`, `5cd50126`
- Почему нужен человек: проба обращается к аудио-HAL с сессией 0, к которой не
  привязан живой захват. HAL, включающий подавление только против реального
  потока, может ответить «нет контроля» — и здоровый аппарат будет помечен как
  сломанный. На эмуляторе этого слоя нет вообще.
- На чём: реальный аппарат **вне** списка `BROKEN_HW_AEC_VENDORS` — Samsung,
  Pixel, OnePlus, Motorola.
- Шаги:
  1. Поставить сборку, позвонить.
  2. `adb logcat -s AudioRouter` — найти строку решения о микрофоне.
  3. Убедиться, что на здоровом аппарате принудительное включение микрофона
     **не** применяется, и что звук в разговоре нормальный, без эха.
- Измерено 2026-09-10 на Samsung SM-A528B (лог
  `scratchpad/runs/audio-143137.log`) — и ожидание шага 3 оказалось строже,
  чем контракт кода:
  ```
  14:32:15.728 NativeWebRTCManager: Audio processing: vendor=samsung brand=samsung hardwareAEC=true
  14:32:29.015 AudioLifecycle: [vendor=SAMSUNG] explicit setMicrophoneMute(false) on start
  ```
  То есть путь WebRTC оставил аппаратный AEC (это главное — на здоровом
  Samsung софтверный AEC не навязан), а вот проба `queryHardwareAecAvailability`
  всё-таки ответила «нет контроля» и включила вендорную поблажку с unmute.
  Сам `AudioRouter` это и предсказывает в комментарии: проба «can say a healthy
  device has broken HW AEC, never the reverse», и это считается безопасным,
  потому что единственное следствие — `setMicrophoneMute(false)`, который
  только освобождает захват. Проверено, что конфликта с нашим mute нет:
  `setMicrophoneMute` встречается **только** в `AudioRouter`, приложение глушит
  микрофон через WebRTC-дорожку.
  **Остаётся человеку:** слышимость и отсутствие эха.
- Измерено 2026-09-17 с владельцем, Samsung SM-A528B (Android 14), APK с кодом `47f25f43`; веб TEST1 в Chrome на
  MacBook Pro (`scratchpad/run-echo.sh`, `web/echo-call.mjs`).
  - Схема: приложение перезапускается, телефон звонит вебу, веб отвечает сам. Вместо микрофона веб по кругу играет
    WAV: фраза «Раз, два, три. Проверка эха» (2,7 с) и 3 с тишины. Звук веба идёт в AirPods Pro на Mac. Звонок 30 с
    на трубке, затем `NativeCall.setAudioDevice(speaker)` — тот же нативный вызов, что и шторка «Аудио», — 60 с на
    громкой связи. Раз в 100 мс веб пишет уровень отправленного (`media-source` `audioLevel`) и принятого от телефона
    (`inbound-rtp` `audioLevel`) звука.
  - Решение о звуке то же, что 2026-09-10 (`echo-owner2`):
    ```
    00:15:19.746 D/NativeWebRTCManager: Audio processing: vendor=samsung brand=samsung hardwareAEC=true
    00:15:20.004 D/AudioLifecycle: [vendor=SAMSUNG] explicit setMicrophoneMute(false) on start
    00:15:57.568 D/AudioRouter: setDevice: SPEAKER (pinned)
    00:15:58.523 D/CallConnection: onCallEndpointChanged: … -> SPEAKER
    ```
  - **Эха нет — на слух.** Владелец в AirPods на громкой связи: «тихо, фраза не повторялась» (`echo-owner2`). Фразу из
    динамика телефона «хорошо слышно» (`echo-owner1`).
  - **Эха нет — по уровням** (`echo-owner2`, уровни усреднены по положению внутри 5,7-секундного круга WAV). На громкой
    связи, 10 кругов: веб говорит первые ~2,7 с круга, а принятый звук этот рисунок не повторяет — громче всего он в
    паузе (4,75–5,25 с), бугра со сдвигом 0,3–1 с после фразы нет. Судя по форме, это звуки в комнате. На трубке, 4
    круга: почти тишина, один короткий всплеск. В `echo-owner1` на громкой связи от телефона почти ноль весь круг, а
    пока звучит фраза веба, принятый уровень в ~10 раз ниже, чем в паузе: телефон приглушает микрофон, пока играет
    собеседник.
  - `echo-owner1` на слух не в счёт. AirPods остались подключены к Samsung: звонок открыл на них A2DP и SCO, а SCO
    закрылся только при переключении на динамик. Mac тем временем играл веб через свои динамики. Фраза, которую
    владелец слышал в AirPods, — обычный звук звонка через Bluetooth телефона, не эхо. Скрипт теперь останавливается,
    если вывод Mac не Bluetooth или телефон забрал звонок в Bluetooth.
  - Проба на Samsung по-прежнему отвечает «нет контроля» и включает `setMicrophoneMute(false)` — в рамках контракта
    `AudioRouter` («can say a healthy device has broken HW AEC, never the reverse»). Программный эхоподавитель не
    навязан (`hardwareAEC=true`), звук и эхоподавление в порядке.
- Статус: ☑ шаги 1–3 прошли 2026-09-17: эха на громкой связи нет, звук слышно; ложное «нет контроля» пробы на Samsung
  ограничено снятием mute, как и описано выше

### Счётчик и превью нового сообщения появляются в строке списка чатов вместе
- Коммит: `2765e44d`
- Почему нужен человек: тесты доказывают правило (`chat-store-inbound-row-order.test.ts`,
  `room-repository-push-preview.test.ts`, `push-preview-wiring.test.ts`). Реальный порядок синхронизации, пуша и
  записи в Dexie и то, что строка на глаз больше не показывает промежуточное состояние, видно только на аппарате.
- Найдено 2026-09-16 при проверке записи «Реакция на последнее сообщение…» (`react-dry3`, `react-owner1`), разобрано
  записью порядка на Samsung (`order1`, `order2`: строка опрашивалась раз в 10–20 мс, записи в Dexie — хуком).
  - `order2`: +0 мс — строка со счётчиком +1, но с id, текстом и 👍 прошлого сообщения; +78 мс — пуш записал
    «Новое сообщение» и +1 к счётчику; +143 мс — `EventWriter` записал настоящее превью; +401 мс — строка в итоговом
    виде.
  - `order1` (прошлым сообщением был звонок): строка с id нового сообщения, превью «📞 Голосовой звонок» и
    счётчиком 2 вместо 1, через 0,4 с — правильная.
- Причина: три пути.
  - `addMessage` прибавлял 1 к счётчику сразу в список, а превью приходит через запись в Dexie и 220-миллисекундное
    окно объединения изменений списка.
  - Пуш о сообщении, которое синхронизация уже доставила, писал заглушку и прибавлял 1 ещё раз.
  - Заглушка пуша заменяла текст, время, отправителя и id, но оставляла реакцию, данные звонка, системный шаблон и
    тип прошлого сообщения.
  - Так было и раньше.
- Что изменилось:
  - прибавка от входящего сообщения идёт в список через то же окно объединения, что и превью;
  - пуш не пишет заглушку, если стор уже получил это событие (`chatStore.hasMessage`);
  - `addMessage` не прибавляет, если заглушка пуша для этого события уже в Dexie;
  - заглушка сбрасывает реакцию, данные звонка, шаблон и статус расшифровки, тип по умолчанию — текст;
  - окно объединения при сбросе берёт комнату из `dexieRoomMap`, а не объект, лежавший в очереди. Найдено на ревью:
    прибавка кладёт объект комнаты в очередь, собственная запись прибавки в Dexie заменяет его без видимого
    изменения, чтение сбрасывает счётчик у нового объекта — и старый из очереди через ~220 мс возвращал счётчик
    уже открытому чату (тест «a room read right after the message arrived…»).
- На чём: Samsung SM-A528B ↔ веб TEST1, приложение открыто на списке чатов.
- Шаги:
  1. Последнее сообщение в чате с TEST1 — с реакцией. Веб присылает новое сообщение; строка опрашивается через
     DevTools раз в 10 мс.
     - **Ожидается:** счётчик меняется в том же кадре, что id и текст, 👍 пропадает тогда же; состояния «новый
       счётчик + старый id» нет.
  2. То же, когда последним был звонок.
     - **Ожидается:** превью звонка не остаётся рядом с новым счётчиком; счётчик не бывает больше числа новых
       сообщений.
  3. Свернуть приложение (Home), веб присылает сообщение, через ~5 с вернуться.
     - **Ожидается:** счётчик +1, а не +2, после возврата.
  4. Веб присылает сообщение, и чат с TEST1 открывается сразу, в пределах ~0,2 с, затем возврат к списку через 2 с.
     - **Ожидается:** в открытом чате и после возврата счётчик 0, не возвращается к 1.
- Измерено 2026-09-16, APK из рабочего дерева с этой правкой и двумя соседними («Отступы экрана…», «Реакция в строке…»),
  Samsung SM-A528B ↔ веб TEST1 (`scratchpad/run-row-order.sh`). Перед каждым прогоном скрипт открывает и закрывает чат с
  TEST1, чтобы счётчик был 0. Строка списка опрашивается через DevTools раз в 10 мс, записи в Dexie — хуком
  `updating`; в `roworder-bg2` и `roworder-text3` ещё записывались вызовы `hasMessage` и заглушки пуша. Время — мс от
  включения записи; строка — «счётчик | id | реакция | текст».
  - **Шаг 1 прошёл** (`roworder-text2`). До: «0 | Y1z5vs | 👍 | 👍list check 225331». Dexie: `unreadCount` в 4904,
    превью, id и `lastMessageReaction` в 5059. Строка: одна смена в 5314 — «1 | IzVxHQ | - | row order 225409 1».
    Промежуточных состояний нет, заглушки пуша нет.
  - **Шаг 2 прошёл** (`roworder-call1`, телефон позвонил вебу, веб ответил и положил трубку через 8 с). До:
    «0 | tIcKIM | - | 📞 Голосовой звонок». Dexie: `unreadCount` в 3726, превью, тип, id, `lastMessageCallInfo` и
    `lastMessageSystemMeta` в 3884. Строка: одна смена в 4142 — «1 | MYCzrY | - | row order 225514 1».
  - **Шаг 3 прошёл** в обоих порядках пуша и синхронизации:
    - `roworder-bg1`: счётчик 0 → 1, строка сменилась одним кадром после возврата; заглушки пуша нет.
    - `roworder-bg2`: пуш пришёл раньше синхронизации — `hasMessage DrrNKw -> false` и заглушка в 6559, запись в Dexie
      с `unreadCount` и сброшенной реакцией в 6567. Синхронизация в 7503 записала только превью, отправителя и время,
      без счётчика. После возврата «1 | DrrNKw | - | row order 230735 1».
    - `roworder-text3` (приложение открыто): синхронизация раньше — `unreadCount` в 4159, пуш в 4212 отсечён
      (`hasMessage 0niDSM -> true`), заглушки нет, итог 1.
  - **Шаг 4 прошёл** (`roworder-open1`). «1 | yX4Bww | - | row order 225803 1» в 4870, чат открыт в 4872 (запись
    открывает его в том же опросе), «0» в 4917, запись счётчика в Dexie в 4931. Через 2 с возврат к списку: «0 | yX4Bww
    | - | row order 225803». Через 10 с после отправки счётчик 0, к 1 не возвращался.
- Статус: ☑ шаги 1–4 прошли 2026-09-16

### Отступы экрана не бросают ошибку до загрузки страницы
- Коммит: `d17ae6e4`
- Почему нужен человек: Kotlin-тест (`SafeAreaInjectionContractTest`) закрепляет проверку в строке скрипта; что
  ошибки в консоли больше нет, видно только в logcat холодного старта, а воспроизводится она не на каждом.
- Найдено 2026-09-16: на части холодных стартов Samsung в logcat
  `File: https://localhost/ - Line 3 - Msg: Uncaught TypeError: Cannot read properties of null (reading 'style')`
  (`reconn1`; в `styleerr1` не было).
- Причина: `MainActivity.injectAllCssVars` вызывается из слушателя отступов и `onResume` и может выполнить скрипт,
  пока у страницы ещё нет `document.documentElement`. Следующий впрыск через 500 мс переменные всё равно ставил
  (`styleerr1`: `--safe-area-inset-top` 29px, `--safe-area-inset-bottom` 48px), так что вреда не видно — только
  ошибка в логе и в консоли, которую собирает отчёт об ошибке.
- На чём: Samsung SM-A528B, `am kill` и запуск, 10 раз подряд.
- Шаги:
  1. Холодный старт 10 раз, logcat с запуска.
     - **Ожидается:** строки `reading 'style'` нет ни разу; после загрузки `--safe-area-inset-top` и
       `--safe-area-inset-bottom` на `document.documentElement` заданы.
- Измерено 2026-09-16, Samsung SM-A528B:
  - До правки: в сохранённых логах прошлых прогонов этого стенда 99 холодных стартов, ошибка — в 23 логах.
  - `styleerr2`, первая APK с правкой: 10 холодных стартов, `reading 'style'` — 0.
  - `styleerr3`, APK из рабочего дерева со всеми тремя правками строки списка: 20 холодных стартов
    (`am force-stop`, запуск, 12 с; logcat пишется в файл весь прогон — кольцевой буфер Samsung короче минуты).
    `reading 'style'` — 0, `Uncaught` — 0, `FATAL EXCEPTION` — 0.
  - После последнего старта `--safe-area-inset-top` 29px, `--safe-area-inset-bottom` 48px.
  - Итого 30 чистых стартов из 30. При прежней частоте (~1 из 4) случайно получить 30 чистых — меньше 0,1 %.
- Статус: ☑ шаг 1 прошёл 2026-09-16 (30 холодных стартов)

### Реакция в строке списка чатов не пропадает после открытия чата
- Коммит: `47f25f43`
- Почему нужен человек: тест доказывает правило репозитория (`room-repository-last-message-reaction.test.ts`):
  повторная запись того же последнего сообщения реакцию сохраняет, новое последнее сообщение — сбрасывает. Какие пути
  на аппарате перезаписывают превью при открытии чата и что строка сохраняет эмодзи, видно только на телефоне.
- Найдено 2026-09-16 при проверке записи «Счётчик и превью нового сообщения…» (`roworder-text1`): после открытия и
  закрытия чата с TEST1 👍 пропал из строки.
  - `react-pre2`: хук Dexie показал через 277 мс после открытия запись только `lastMessageReaction: null`.
  - `react-pre3`: это `updateLastMessage` с тем же id и текстом последнего сообщения — дважды, через 307 и 581 мс
    после открытия (загрузка истории → `EventWriter` → превью).
- Причина: `updateLastMessage` сбрасывал реакцию при каждой записи, считая любую запись новым последним сообщением.
  Так было и раньше.
- На чём: Samsung SM-A528B ↔ веб TEST1 (`run-react-list.sh`).
- Шаги:
  1. Веб отправляет сообщение и ставит на него 👍, в строке TEST1 «👍текст». Открыть чат, через 3 с вернуться к списку.
     - **Ожидается:** в строке по-прежнему «👍текст».
  2. Веб отправляет новое сообщение.
     - **Ожидается:** 👍 пропадает, в строке новый текст.
  3. Перезапуск приложения (`am kill`, запуск) после шага 1.
     - **Ожидается:** 👍 в строке остаётся.
- Измерено 2026-09-16, APK из рабочего дерева с этой правкой, Samsung SM-A528B ↔ веб TEST1
  (`scratchpad/run-react-keep.sh`, строка и реакция в сторе читаются через DevTools):
  - **Шаг 1 прошёл** (`react-keep2`). После реакции строка «👍list check 225849 1», в сторе 👍. Чат открыт на 3 с,
    возврат к списку: «👍list check 225849», в сторе 👍, id последнего сообщения тот же (`qqIjr8`). То же в сбросах
    перед прогонами `roworder-text2` и `roworder-bg2`: чат открыт и закрыт, 👍 остался.
  - **Шаг 2 прошёл** (`roworder-text2`, запись «Счётчик и превью…»): новое сообщение сбросило 👍 в том же кадре,
    что сменились id и текст.
  - **Шаг 3 прошёл** (`react-keep2`). Приложение на экране, поэтому вместо `am kill` — `am force-stop` и запуск. Через
    3 с после запуска строка «👍list check 225849», в сторе 👍; 90 с опроса после этого — без изменений, хотя
    синхронизация после старта снова пишет превью.
- Статус: ☑ шаги 1–3 прошли 2026-09-16

### Matrix подключается сам, когда после запуска без сети появилась сеть
- Коммит: `ebb3b351`
- Почему нужен человек: тесты доказывают правило (`matrix-reconnect.test.ts`) и то, что стор его подключает
  (`matrix-reconnect-wiring.test.ts`).
  - После неудачного запуска Matrix `initMatrix()` повторяется, когда `onConnectivityChange` сообщает о сети или
    приложение возвращается на экран (`visibilitychange` и на Android `appStateChange`). Условия: вход выполнен,
    Matrix не готов, запуск не идёт.
  - Если запуск начался без сети, а к его провалу сеть уже появилась, её событие прошло раньше подписки — тогда
    один повтор через 2 с.
  - Успех и выход из аккаунта снимают подписку.
  - Сообщает ли Samsung о возврате сети, успевает ли сеть заработать к повтору и срабатывает ли возврат в
    приложение, видно только на аппарате, а авиарежим переключает владелец.
- Найдено 2026-09-16 при проверке шага 2 записи «Ранний звонок ждёт подключения к Matrix…» (`offline1`, `online2`,
  Samsung SM-A528B): приложение запущено в авиарежиме, после выключения авиарежима 91 с без `matrixReady`; после
  перезапуска — 6 с.
- Причина: `initMatrix()` делает три попытки подключения с паузами 1 и 2 с. Без сети они кончаются за 3 с, а экран
  загрузки к этому времени уже закрыт — список чатов показан из Dexie, кнопки «Повторить» нет. Больше `initMatrix()`
  никто не вызывал: сообщения не приходили и не уходили, звонки не шли, пока приложение не перезапустить. Так было
  и раньше.
- Остаточное:
  - Повтор только по событиям. Если сеть есть, а сервер Matrix не отвечает (сервер лежит, сеть без интернета),
    повтор будет при следующей смене сети или возврате в приложение. Периодического таймера нет намеренно: каждая
    попытка открывает ещё одно подключение к хранилищу файлов.
  - Выход из аккаунта или смена аккаунта во время уже начатого повтора не отменяет его: `initMatrix()` отдаёт
    идущий запуск, а он читает адрес и ключ заново на каждом шаге. Так было и раньше при повторных запусках из
    регистрации; повтор по событию делает совпадение вероятнее, но окно — секунды без сети.
- На чём: Samsung SM-A528B (Android 14) ↔ веб TEST1, `scratchpad/run-early-offline.sh`.
- Шаги:
  1. Авиарежим, Wi-Fi выключен. Home, `am kill`, запуск; в логе
     `[auth] Matrix client NOT ready after 3 attempt(s)`.
  2. Не трогая приложение, выключить авиарежим (Wi-Fi включён).
     - **Ожидается:** в логе `[auth] network or app is back, retrying the Matrix start`, `matrixReady` true без
       перезапуска; сообщение с веба приходит в список чатов; «Голосовой звонок» дозванивается до веба.
     - **Раньше:** `matrixReady` false, пока приложение не перезапустить.
  3. Повторить шаг 1, затем свернуть приложение (Home), выключить авиарежим, через ~10 с вернуться в приложение.
     - **Ожидается:** Matrix готов после возврата (повтор по сети или по возврату приложения), без перезапуска.
  4. Регресс: обычный запуск с сетью.
     - **Ожидается:** строки `retrying the Matrix start` нет, Matrix готов как раньше.
- Измерено 2026-09-16, APK `c46d24ba`, Samsung SM-A528B ↔ веб TEST1 (`run-reconnect.sh`,
  `run-reconnect-round.sh`). Авиарежим и Wi-Fi переключал владелец, скрипт только проверял сеть пингом; logcat
  идёт с запуска без сети. Время по часам телефона.
  - **Шаг 4 прошёл** (`reconn-normal1`, без владельца): запуск с сетью, `matrixReady` через 6 с, строки
    `retrying the Matrix start` нет.
  - Без владельца проверено, что оба сигнала возврата приходят: Home → `visibilitychange` hidden и `appStateChange`
    false; возврат → `appStateChange` true и `visibilitychange` visible.
  - **Шаги 1–2 прошли** (`reconn1`, приложение открыто, процесс тот же — pid не менялся). Сеть вернулась около
    21:47:14 (пинг), повтор через секунду, Matrix готов через 2,6 с, телефон дозвонился до веба, веб ответил:
    ```
    21:41:34.132 E/Capacitor/Console: [auth] Matrix client NOT ready after 3 attempt(s): ConnectionError: fetch failed: Failed to fetch
    21:47:15.022 I/Capacitor/Console: [auth] network or app is back, retrying the Matrix start
    21:47:17.635 I/Capacitor/Console: [matrix-client] CallEventHandler started eagerly, SDK auto-start unregistered
    21:47:26.794 D/CallActivity: CallActivity created: test3823818, type=voice
    21:47:27.446 D/CallConnectionService: onCreateOutgoingConnection: callId=1789584446074dxlKRC0kRHmW6JHV, callee=test3823818
    ```
  - **Шаг 3 прошёл** (`reconn2`, процесс тот же). Приложение свёрнуто в 21:51:03, сеть вернулась в 21:58:31 — через
    7 мин в фоне, страница к этому времени заморожена, и повтора в фоне не было. Скрипт открыл приложение в
    21:58:43, повтор через 1 с, Matrix готов через 2,4 с, звонок в веб прошёл. Какой из сигналов запустил повтор —
    отложенное сообщение о сети или возврат приложения — по логу не различить: второй отсекается идущим запуском.
    ```
    21:51:01.506 E/Capacitor/Console: [auth] Matrix client NOT ready after 3 attempt(s): ConnectionError: fetch failed: Failed to fetch
    21:58:44.030 I/Capacitor/Console: [auth] network or app is back, retrying the Matrix start
    21:58:46.425 I/Capacitor/Console: [matrix-client] CallEventHandler started eagerly, SDK auto-start unregistered
    21:58:53.666 D/CallActivity: CallActivity created: test3823818, type=voice
    ```
  - В обоих кругах ошибки в логе только за время без сети (`Failed to fetch`), после повтора — ни одной; одно
    `CallActivity created` на круг.
  - Не воспроизводилось: повтор через 2 с для запуска, который начался без сети и провалился, когда сеть уже
    вернулась, — владелец включал сеть после провала; правило покрыто тестом.
- Статус: ☑ шаги 1–4 прошли 2026-09-16

### Ранний звонок ждёт подключения к Matrix вместо тихого провала
- Коммит: `77f3cd2e`
- Почему нужен человек: тесты доказывают правило (`call-service.test.ts`,
  `wait-until.test.ts`): до `matrixReady` набор ждёт до 10 с без запроса
  микрофона, по таймауту — тост, повторный тап во время ожидания игнорируется.
  Проверяется тайминг холодного старта — окно, когда кнопка звонка уже видна, а
  `matrixReady` ещё false; в тестах оно смоделировано fake-таймерами, реальную
  длину окна и смену тоста экраном звонка видно только на аппарате.
- На чём: Samsung SM-A528B (Android 14), холодный старт после `am kill`
  (не force-stop), веб TEST1 как собеседник.
- Найдено 2026-09-15 на стенде: тап по «Видеозвонок» через ~13 с после запуска
  ничего не делал, в логе только `[call-service] No Matrix client`.
- Шаги:
  1. `am kill com.forta.chat`, запустить, открыть диалог и в первые ~3–5 с нажать
     «Видеозвонок» / «Голосовой звонок».
     - **Ожидается:** тост «Подключаемся к серверу, звонок начнётся
       автоматически…», запроса микрофона нет; в логе
       `[call-service] Matrix not ready — waiting up to 10000 ms`; через
       несколько секунд открывается экран исходящего звонка, вебу приходит invite.
     - **Раньше:** ничего, в логе только `[call-service] No Matrix client`.
  2. Авиарежим, повторить п.1.
     - **Ожидается:** через 10 с тост «Не удалось подключиться к серверу.
       Попробуйте позвонить чуть позже.», экрана звонка нет, в логе
       `Matrix not ready after wait — call dropped`; после выключения авиарежима
       повторный тап дозванивается.
     - **Раньше:** тишина.
  3. В п.1 нажать кнопку дважды во время ожидания.
     - **Ожидается:** один исходящий звонок, в логе один
       `startCall ignored — outgoing call already in progress`.
- Измерено 2026-09-16 без владельца на Samsung SM-A528B (Android 14), сборка `ed78978d`, Wi-Fi.
  Скрипт `scratchpad/run-early-call.sh`: Home, `am kill`, запуск, чат TEST1 и кнопка «Голосовой звонок»
  нажимаются через DevTools, как только появляются; веб TEST1 отвечает и через 8 с кладёт трубку. Логи
  `scratchpad/runs/early1-*`, `early2-*`, время по часам телефона.
  - **Шаг 1 прошёл** (`early1`). Кнопка нажата через 3 с после запуска, `matrixReady` в этот момент
    false. Тост «Подключаемся к серверу, звонок начнётся автоматически…» был на экране все 2 с опроса. Разрешение
    на микрофон запрошено только после готовности Matrix; экран звонка открылся через 8,3 с после начала
    ожидания, веб ответил:
    ```
    16:24:07.216 W/Capacitor/Console: [call-service] Matrix not ready — waiting up to 10000 ms
    16:24:15.119 I/Capacitor/Console: [matrix-client] CallEventHandler started eagerly, SDK auto-start unregistered
    16:24:15.164 V/Capacitor/Plugin: To native (Capacitor plugin): … pluginId: NativeCall, methodName: requestAudioPermission
    16:24:15.535 D/CallActivity: CallActivity created: test3823818, type=voice
    16:24:16.222 D/CallConnectionService: onCreateOutgoingConnection: callId=1789565055248PfDEHI73rDmgyBV8, callee=test3823818
    ```
  - **Шаг 3 прошёл** (`early2`, второе нажатие через 400 мс). Ожидание длилось 0,7 с, второе нажатие
    пришлось на него: один `startCall ignored`, одно исходящее соединение, веб ответил.
    ```
    16:25:30.949 W/Capacitor/Console: [call-service] Matrix not ready — waiting up to 10000 ms
    16:25:31.375 W/Capacitor/Console: [call-service] startCall ignored — outgoing call already in progress
    16:25:31.632 D/CallActivity: CallActivity created: test3823818, type=voice
    16:25:31.813 D/CallConnectionService: onCreateOutgoingConnection: callId=1789565131404MAEJkQYBrrnPshjU, callee=test3823818
    ```
  - Шаг 2 требует авиарежима — это системная настройка телефона, стенд её не меняет.
- Измерено 2026-09-16 с владельцем, шаг 2, та же сборка (`scratchpad/run-early-offline.sh`). Авиарежим и Wi-Fi
  переключал владелец, скрипт только проверял сеть пингом.
  - **Без сети прошло** (`offline1`): Home, `am kill`, запуск в авиарежиме с выключенным Wi-Fi, кнопка нажата через
    4 с. Тост «Подключаемся к серверу…» сразу, через 10 с — «Не удалось подключиться к серверу. Попробуйте позвонить
    чуть позже.», экрана звонка нет:
    ```
    18:18:56.327 W/Capacitor/Console: [call-service] Matrix not ready — waiting up to 10000 ms
    18:19:06.337 E/Capacitor/Console: [call-service] Matrix not ready after wait — call dropped
    ```
  - **После возврата сети провалено** (`online2`; в `online1` скрипт не дошёл до нажатия). Авиарежим выключен, Wi-Fi
    включён, приложение то же, открыто: `matrixReady` false все 91 с ожидания, звонить нечем. Причина — отдельный
    дефект: запуск Matrix сдался за 3 с (`[auth] Matrix client NOT ready after 3 attempt(s)` в 18:18:59) и больше не
    повторялся. После перезапуска приложения Matrix готов через 6 с, звонок ушёл. Починка — запись «Matrix
    подключается сам, когда после запуска без сети появилась сеть».
  - **Шаг 2 после возврата сети прошёл** на APK `c46d24ba` с починкой переподключения (`reconn1`, запись «Matrix
    подключается сам…»): запуск в авиарежиме, Matrix не подключился; после выключения авиарежима в том же процессе,
    без перезапуска, нажатие «Голосовой звонок» дозвонилось до веба через 9 с после готовности Matrix. Набор без
    сети в этом процессе не повторяли — он проверен в `offline1` на `ed78978d`, а починка его путь не трогает.
- Статус: ☑ шаги 1–3 прошли 2026-09-16

### Реакция на последнее сообщение появляется в списке чатов
- Коммит: `c241bbca`, `61093c02`
- Почему нужен человек: тесты доказывают, что оба кэша пропускают реакцию дальше
  (`chat-store-sidebar-call-preview.test.ts`, «shows a reaction added to the last message»;
  `last-message-row-key.test.ts`, `contact-list-row-cache.test.ts`). Что эмодзи правда появляется в строке на
  телефоне, а соседние строки не мигают, видно только глазами.
- Найдено 2026-09-16 при подготовке шага 3 записи «Превью звонка в списке чатов совпадает с последним звонком»
  (`react-dry`): веб отправил текст и поставил на него 👍.
  В Dexie у комнаты `lastMessageReaction` 👍, а в `sortedRooms` реакции нет, строка списка показывала только
  текст.
- Причина: реакция меняет у комнаты только `lastMessageReaction`, а строку списка держат два кэша, и ни один её не
  учитывал. Так было и раньше.
  - `_chatRoomFromDexieCache` в `chat-store.ts` возвращал комнату без реакции — `c241bbca`.
  - На APK `c241bbca` (`react-dry2`) реакция дошла до `sortedRooms`, но строка осталась без неё: кэш строк в
    `ContactList.vue` сравнивал только время, статус, текст, отправителя и поля комнаты. Теперь он сравнивает и
    `lastMessageRowKey` — реакцию и всё, что `formatPreview` читает у звонка, системного события, опроса,
    перевода, ссылки на звонок и удалённого сообщения. Заодно строка следует за звонком, который стал
    пропущенным на месте, без нового события.
- На чём: Samsung SM-A528B ↔ веб TEST1 (`web/send-and-react.mjs`).
- Шаги:
  1. Телефон открыт на списке чатов. Веб отправляет текст, через ~10 с ставит на него реакцию.
     - **Ожидается:** в строке TEST1 сначала текст, затем перед ним эмодзи реакции, без перезапуска.
  2. Во время шага 1 листать список чатов вверх-вниз.
     - **Ожидается:** соседние строки не мигают и не перескакивают.
- Измерено 2026-09-16 (`run-react-list.sh`, строка TEST1 и `sortedRooms` читаются через CDP):
  - `react-dry2`, APK `c241bbca`: 👍 дошло до `sortedRooms` через 2 с после реакции, строка осталась без него.
  - `react-dry3`, APK `61093c02`: 👍 перед текстом через 1 с после реакции.
  - `react-owner1`, APK `61093c02`, владелец у телефона: текст через 2 с после отправки, 👍 перед ним через 1 с после
    реакции. Шаг 2: владелец листал список, соседние строки не мигали и не прыгали.
  - Попутно, в обоих прогонах на `61093c02`: около секунды между приходом сообщения и новым превью строка
    показывает новый счётчик непрочитанного со старым текстом и старой реакцией. Владелец о нём не сообщил.
- Статус: ☑ шаги 1–2 прошли 2026-09-16

### Превью звонка в списке чатов совпадает с последним звонком
- Коммит: `a17cb213`
- Почему нужен человек: тесты доказывают обе половины.
  - Изменение строки комнаты приходит в список с вложенными объектами целиком (`room-changes.test.ts`).
  - Список перерисовывает строку, когда у того же события меняются только данные звонка
    (`chat-store-sidebar-call-preview.test.ts`; тест падает без любой из двух половин).
  - В каком порядке синхронизация пишет превью комнаты и что строка на телефоне правда меняет цвет, видно
    только на аппарате.
- Найдено 2026-09-16 при проверке `ae5b00b1` (`missed3`, Samsung, приложение открыто).
  - Сначала веб звонил и отменял до ответа, затем позвонил снова, телефон ответил, через ~20 с веб положил
    трубку.
  - Превью комнаты в Dexie — принятый звонок: `missed: false`, `system.voiceCall`.
  - В списке чатов осталось красное «📞 Пропущенный голосовой звонок». В `sortedRooms` были eventId и время
    нового отбоя, но callInfo и шаблон прошлого звонка.
- Причина:
  - Хук Dexie `updating` отдаёт изменения вложенного объекта путями (`lastMessageCallInfo.missed`), а
    `observeRoomChanges` склеивал их как `{...obj, ...mods}`, и вложенный объект оставался от прошлого звонка.
  - Проверка видимых изменений и кэш строки списка не смотрели на данные звонка, поэтому перезапись того же
    отбоя как пропущенного список тоже не показывал.
  - Так было и раньше: принятый звонок после пропущенного по таймауту. С `ae5b00b1` пропущенным стал каждый
    отменённый звонок, и дефект стал частым.
- На чём: Samsung SM-A528B ↔ веб TEST1.
- Шаги:
  1. Приложение открыто на списке чатов. Веб звонит и через ~10 с отменяет (телефон не отвечает), затем звонит
     снова, телефон отвечает, через ~15 с веб кладёт трубку.
     - **Ожидается:** у TEST1 в списке чатов превью обычного звонка, не красное; после перезапуска приложения —
       то же.
  2. Обратный порядок: принятый звонок, затем отменённый.
     - **Ожидается:** превью красное «📞 Пропущенный голосовой звонок».
  3. Регресс: после звонка прийти обычному сообщению и реакции на него.
     - **Ожидается:** превью показывает текст, затем реакцию; соседние строки не мигают при прокрутке списка.
- Измерено 2026-09-16, APK `a17cb213`, Samsung ↔ веб TEST1 (`run-missed-call.sh`):
  - Шаг 1:
    - `missed4`: веб отменил звонок, превью красное;
    - `missed5`: следующий звонок телефон принял, веб положил трубку через 22 с после набора; превью
      «📞 Голосовой звонок», не красное, совпадает со строкой в Dexie;
    - после Home, `am kill` и запуска превью то же, и через 8 с тоже.
  - Шаг 2: `missed3` (принятый, на прошлой APK) → `missed4` (отменённый) — превью красное «📞 Пропущенный
    голосовой звонок». Так же после принятого `missed5` и отклонённого `missed6` исходящий отменённый
    `missedout1` дал красное превью.
  - Шаг 3 на APK `a17cb213` не снят: скрипт отправки с веба не нашёл поле ввода, а мигание строк видно только
    глазами.
- Измерено 2026-09-16, шаг 3 (`run-react-list.sh`, веб — `web/send-and-react.mjs`; строка читается через CDP):
  - `react-dry2`, APK `c241bbca`: последним в комнате был пропущенный звонок; через 1 с после отправки превью
    сменилось на текст сообщения. Реакция в строку не попала — второй кэш, запись «Реакция на последнее
    сообщение появляется в списке чатов».
  - `react-owner1`, APK `61093c02`, владелец смотрел на телефон: текст через 2 с после отправки, 👍 перед ним через
    1 с после реакции. Владелец листал список: соседние строки не мигали.
- Статус: ☑ шаги 1–3 прошли 2026-09-16

### Экран звонка закрывается после отбоя собеседника, даже если JS молчит
- Коммит: `b2e20e0c`
- Почему нужен человек: тесты доказывают правило и проводку, но не сам экран.
  - Правило (`CallScreenBackstopPolicyTest`): экран закрывает только отбой с тем же callId, пуш без `call_id`
    живой звонок не трогает, JS даётся 5 с.
  - Проводка (`CallScreenBackstopContractTest`): страховку ставит только `m.call.hangup`, экран знает свой
    callId и после перезапуска через SINGLE_TOP.
  - Что активити и правда закрывается поверх замёрзшей страницы, а живой JS успевает раньше, видно только на
    аппарате.
- Решение владельца 2026-09-16 («Е1»): сделать нативную страховку. Раньше экран звонка закрывал только JS
  (`dismissCallUI`) и кнопка «Завершить» в уведомлении. Страница, которую Chromium заморозил за экраном
  звонка, отбой не обрабатывает. Пуш об отбое освобождал соединение Telecom и звук, но закончившийся звонок
  оставался на экране. Тон страницы (`822c9220`, `2b81bd85`) такую заморозку предотвращает; страховка —
  на случай, когда тон не помог.
- На чём: Samsung SM-A528B ↔ веб TEST1; правило пушей для `m.call.hangup` ставит приложение (`8dff0a4b`).
- Шаги:
  1. Входящий голосовой звонок от веба, телефон отвечает. JS на телефоне останавливается через CDP
     (`Debugger.pause`). Через ~15 с веб кладёт трубку.
     - **Ожидается:** в logcat `Call ended remotely (type=m.call.hangup)` и `endCall reason=DISCONNECT` с тем же
       callId. Через 5 с — `call screen for <callId> still open 5000 ms after the hangup push, closing it`, экран
       звонка закрывается, наверху MainActivity. После снятия паузы JS завершает звонок сам: `finalizeCall`, без
       ошибок.
  2. Регресс, JS жив: тот же звонок без паузы.
     - **Ожидается:** экран закрывается сразу по отбою, строки `still open … closing it` нет.
  3. Регресс, видеозвонок с паузой JS, как в шаге 1.
     - **Ожидается:** экран закрывается через 5 с, камера и микрофон освобождены.
- Остаточное:
  - Отбой, который не дошёл пушем (нет сети у FCM), страховку не ставит.
  - Отказ `m.call.reject` и `select_answer` экран не закрывают: пуш о выборе ответа называет звонок, который
    это устройство могло только что принять.
  - Настоящую заморозку Chromium стенд не воспроизводит: её предотвращает тон страницы. JS на шагах 1 и 3
    остановлен через CDP, это та же тишина JS, но не та же причина.
- Измерено 2026-09-16, APK `b2e20e0c`, Samsung SM-A528B (Android 14, WebView 151) ↔ веб TEST1 в headless Chrome,
  `run-backstop.sh` (пауза JS — `phone-pause.mjs`, `Debugger.pause` до сигнала). Звонок веба, «Принять» на рингере,
  веб кладёт трубку через 15 с после соединения.
  - Шаг 1 (`backstop1`, голосовой):
    - JS остановлен через 1 с после соединения;
    - пуш об отбое в 17:19:03.824, в ту же миллисекунду `onDisconnect` и `endCall reason=DISCONNECT` того же callId;
    - в 17:19:08.854 (через 5,03 с) `call screen for … still open 5000 ms after the hangup push, closing it`;
      наверху MainActivity, звук `MODE_NORMAL`;
    - пауза снята через 30 с после пуша: JS завершил звонок сам, `dismissCallUI` прошёл без ошибок, экран звонка не
      вернулся.
  - Шаг 2 (`backstop2`, голосовой, JS жив): пуш в 17:20:45.783, `dismissCallUI` от JS через 0,76 с, строки страховки
    нет.
  - Шаг 3 (`backstop3`, видео, JS остановлен):
    - пуш в 17:22:32.385, страховка закрыла экран через 5,05 с;
    - ещё при остановленном JS остановка сервиса звонка (`fgs_stop`, через 3,1 с после пуша) закрыла нативное
      соединение, запись с микрофона и камеру (`CameraCapturer: dispose` в 17:22:36.146);
    - после снятия паузы JS завершил звонок без ошибок.
- Статус: ☑ шаги 1–3 прошли 2026-09-16
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — экран Samsung выключен через 5 с после ответа, веб положил трубку на 127-й секунде (20:17:46.77Z): телефон завершил через 0,47 с (`endCall reason=DISCONNECT` 23:17:47.235), гейт зелёный (`screenoff-logcat.txt`).

### Звонок, который звонящий отменил до ответа, показан пропущенным
- Коммит: `ae5b00b1`
- Почему нужен человек: тесты доказывают правило и проводку.
  - Отбой пропущен, если он `invite_timeout` или звонящий положил трубку до любого ответа
    (`call-outcome.test.ts`).
  - Все три места, где из отбоя строится запись о звонке, смотрят на приглашение и ответы в комнате:
    живая синхронизация — поведенческий тест в `chat-store.test.ts`, превью списка чатов и загрузка
    истории — `chat-store-missed-call-wiring.test.ts`.
  - Запись, сохранённая без приглашения в поле зрения, позже помечается пропущенной и никогда обратно
    (`missed-call-row-repair.test.ts`).
  - Какие события звонка реально лежат в комнате на этом homeserver и сколько их отдаёт синхронизация
    после разрыва (лимит 4), видно только на живом сервере.
- На чём: Samsung SM-A528B ↔ веб TEST1, любой сервер `matrix.pocketnet.app`.
- Решение владельца 2026-09-16 («Д1»): отменённый звонящим звонок показывать как пропущенный, как в
  Telegram и WhatsApp. Раньше пропущенным был только звонок, у которого истекло время ожидания.
- Шаги:
  1. Приложение на телефоне открыто на списке чатов. Веб TEST1 звонит телефону и через ~10 с сам кладёт
     трубку, телефон не отвечает.
     - **Ожидается:** в чате с TEST1 на телефоне карточка «Входящий звонок · Пропущен»; в списке чатов
       превью пропущенного звонка красным. У веба — «Исходящий звонок · Пропущен».
     - **Раньше:** «Входящий звонок · Завершён», превью обычного звонка.
  2. То же, но приложение на телефоне убито (`am kill`) до звонка: звонок приходит пушем, веб отменяет,
     потом приложение открывается и открывается чат с TEST1.
     - **Ожидается:** карточка «Пропущен» — сразу или после открытия чата, когда загрузка истории увидит
       приглашение.
  3. Регресс: веб звонит, телефон отвечает, через ~10 с веб кладёт трубку.
     - **Ожидается:** «Входящий звонок» с длительностью или «Завершён», не «Пропущен».
  4. Регресс: телефон отклоняет входящий кнопкой «Отклонить» — ни у кого не «Пропущен».
- Остаточное:
  - У самого звонящего отменённый звонок тоже подписан «Исходящий звонок · Пропущен» — так же, как его
    звонок без ответа по таймауту до правки. Отдельной подписи «Отменён» нет.
  - Если приглашение так и не попало в поле зрения (разрыв таймлайна и чат не открывали), запись остаётся
    «Завершён».
  - Превью списка чатов, уже сохранённое в Dexie, починка записи не меняет: оно обновится со следующим
    событием или обновлением комнаты.
  - Записи о звонках, сохранённые до правки, не пересчитываются, пока их событие не будет записано снова.
- Измерено 2026-09-16, Samsung SM-A528B (Android 14, WebView 151) ↔ веб TEST1 в headless Chrome; APK
  `ae5b00b1`, затем `a17cb213`. Скрипты `run-missed-call.sh` и `run-missed-outgoing.sh`: запись читается из
  Dexie и через CDP с карточки и строки списка.
  - Шаг 1 (`missed1`, приложение открыто):
    - веб отменил звонок через 10 с после набора, рингер телефона звонил 5,7 с;
    - строка отбоя в Dexie — `missed: true`, `system.missedVoiceCall`;
    - новая карточка «Входящий звонок · Пропущен», красная.
  - Шаг 2 (`missed2`): процесс убит `am kill`, звонок пришёл пушем, через 7,6 с звона пуш об отбое закрыл рингер.
    После запуска: строка отбоя `missed: true`, превью в списке красное «📞 Пропущенный голосовой звонок»,
    новая карточка «Пропущен».
  - Шаг 3 (`missed3` на `ae5b00b1`, `missed5` на `a17cb213`):
    - телефон ответил, веб положил трубку; строка — `missed: false`, `system.voiceCall`, карточка
      «Звонок завершён»;
    - на `ae5b00b1` превью в списке осталось красным от прошлого звонка — отдельный дефект, починен в
      `a17cb213` (запись ниже);
    - на `a17cb213` превью обычное.
  - Шаг 4 (`missed6`): «Отклонить» на рингере. «Пропущен» не появился ни в строках, ни в превью.
    - Отказ приходит событием `m.call.reject`, а не отбоем, и записи о звонке не даёт вовсе — ни у
      отклонившего, ни в строках Dexie.
    - Так было и до правки.
  - Сторона звонящего (`missedout1`): телефон позвонил TEST1, веба в сети не было, через 10 с — «Завершить»
    на экране звонка. Строка `missed: true`, карточка «Исходящий звонок · Пропущен», превью красное.
    - Запись у звонящего в браузере не снята: веб-профиль открывает forta.chat без правки.
    - Правило то же (`call-outcome.ts`), платформа другая.
- Статус: ☑ шаги 1–4 прошли 2026-09-16; сторона звонящего проверена на телефоне
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — веб отменил через 3 с после набора: рингер Samsung не остался, у TEST2 в чате запись «Входящий звонок — Пропущен 20:33» (`cancel-history.png`), гейт зелёный; следующие звонки проходят (`redial`).

### Выбор AirPods доходит до гарнитуры с любого маршрута
- Коммит: `2646c129`
- Почему нужен человек: тесты доказывают правило и проводку.
  - На Android 14 запрос Bluetooth-гарнитуры идёт через `setAudioRoute(ROUTE_BLUETOOTH)`, а не через
    `requestCallEndpointChange`; динамик и трубка — по-прежнему через endpoint (`TelecomAudioRouteTest`,
    `TelecomAudioRouteContractTest`).
  - Выбор просит само выбранное устройство: перехода через трубку из `07e20893` больше нет
    (`TelecomAudioRouteContractTest`).
  - Подключит ли Telecom гарнитуру, видно только на аппарате с AirPods.
- На чём: реальный Android 14 (API 34+) с AirPods; годится Samsung SM-A528B ↔ веб TEST1
  (`scratchpad/run-airpods-route.sh`, видеозвонок — `VIDEO=1`). На Android 13 и ниже гарнитура и раньше
  шла через `setAudioRoute`.
- Найдено 2026-09-15 при проверке `07e20893` с владельцем (`airpods1`, `airpods2`).
  - Когда выбор другого маршрута снял звук с гарнитуры, Telecom на Samsung молча отбрасывал
    `requestCallEndpointChange(BLUETOOTH)` — до переключения между двумя маршрутами без гарнитуры,
    начатого хотя бы за ~2 с до запроса. Переход через трубку просил гарнитуру слишком рано: с «Динамика»
    AirPods подключались 4 из 7 и 0 из 4.
  - Пробная сборка с `setAudioRoute` (`airpods-exp1`) подключила AirPods 5 из 5 с первого нажатия.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. AirPods подключены к телефону. Голосовой звонок с веба TEST1, принять, «Аудио» → «Динамик» — звук
     внизу.
  3. «Аудио» → AirPods.
     - **Ожидается:** в логе `setDevice: BLUETOOTH (pinned)` и `setAudioRoute(BLUETOOTH)`. У Telecom в
       пределах ~50 мс `USER_SWITCH_BLUETOOTH` и `Entering state ActiveBluetoothRoute`, затем
       `onCallEndpointChanged: … -> BLUETOOTH`. Звук в AirPods, трубка перед этим не звучит. Строк
       `via EARPIECE` и `requestCallEndpointChange(BLUETOOTH)` нет.
     - **Раньше:** `setDevice: BLUETOOTH via EARPIECE`, `requestCallEndpointChange(BLUETOOTH): done` — и
       часто звук оставался в трубке.
  4. Повторить шаги 2–3 ещё четыре раза подряд — AirPods каждый раз.
  5. Из трубки: «Аудио» → «Динамик телефона», затем AirPods — как в шаге 3. Ещё четыре раза.
  6. Видеозвонок: шаги 2–3 — звук в AirPods. Убрать AirPods в кейс — звук на громком динамике
     (`routing to SPEAKER`, как в записи «Видеозвонок с выбранными вручную AirPods…»).
  7. Регресс: «Динамик» и «Динамик телефона» по-прежнему дают `requestCallEndpointChange(SPEAKER): done`
     и `requestCallEndpointChange(EARPIECE): done`, звук там, где выбран.
- Измерено 2026-09-16 с владельцем на Samsung SM-A528B (Android 14), сборка `ed78978d` (с `2646c129`),
  AirPods Pro 2. Скрипт `scratchpad/run-airpods-route.sh`, логи `scratchpad/runs/airpods5-*` (голосовой
  звонок) и `airpods6-*` (видеозвонок), время по часам телефона (МСК).
  - **Шаги 2–5 прошли** (`airpods5`): 9 выборов AirPods из 9 подключили гарнитуру с первого нажатия —
    4 с «Динамика» и 5 с «Динамика телефона». Пятый выбор с «Динамика» пришёлся на видеозвонок
    (`airpods6`, шаг 6). Владелец: звук переходил в AirPods с первого нажатия каждый раз.
    - Каждый раз `setDevice: BLUETOOTH (pinned)` и `setAudioRoute(BLUETOOTH)`, у Telecom
      `USER_SWITCH_BLUETOOTH` через 1–26 мс, дальше `onCallEndpointChanged: … -> BLUETOOTH`. Аудиополитика
      вывела звонок в `AUDIO_DEVICE_OUT_BLUETOOTH_SCO`. Строк `via EARPIECE` и
      `requestCallEndpointChange(BLUETOOTH)` за звонок нет.
    - `Entering state ActiveBluetoothRoute` пришёл через 17–142 мс в 7 случаях, через 414 мс и 3,4 с — в
      двух. В медленном случае Telecom передал запрос Bluetooth-стеку через 4 мс, а тот подключал звук
      гарнитуры 3,1 с.
    ```
    15:43:01.934 D/AudioRouter: setDevice: BLUETOOTH (pinned)
    15:43:01.934 D/CallConnection: setAudioRoute(BLUETOOTH)
    15:43:01.960 I/Telecom: CallAudioRouteStateMachine: Message received: USER_SWITCH_BLUETOOTH=1102, arg1=0
    15:43:02.076 I/Telecom: Event: RecordEntry TC@1: AUDIO_ROUTE, Entering state ActiveBluetoothRoute
    15:43:02.881 D/CallConnection: onCallEndpointChanged: 1789562456013iJfwwDgOjgAfESR5 -> BLUETOOTH
    15:43:03.131 V/APM_AudioPolicyManager: getNewOutputDevices selected devices {AUDIO_DEVICE_OUT_BLUETOOTH_SCO, …}
    ```
  - **Шаг 6 прошёл** (`airpods6`, повтор `airpods8`, видеозвонки): «Динамик», затем AirPods —
    `USER_SWITCH_BLUETOOTH` через 1 мс, `ActiveBluetoothRoute` через 24 мс. После кейса Telecom ушёл в
    трубку, приложение попросило динамик, и через 2,6 с после `BT_AUDIO_DISCONNECTED` звонок был на
    громком динамике до отбоя. На слух — в записи «Видеозвонок с выбранными вручную AirPods возвращается на
    динамик, когда они уходят».
  - **Шаг 7 прошёл** (`airpods5`): 4 выбора «Динамика» и 5 «Динамика телефона» —
    `requestCallEndpointChange(SPEAKER): done` и `requestCallEndpointChange(EARPIECE): done`, аудиополитика
    выводила звук в `AUDIO_DEVICE_OUT_SPEAKER` и `AUDIO_DEVICE_OUT_EARPIECE`.
  - Попутно: разговор 4,5 мин, пауз в JS дольше 3 с нет; после отбоя веба экран звонка закрылся сам через
    1 с, сверху `MainActivity`, `MODE_NORMAL`.
- Остаточное:
  - `setAudioRoute` не называет гарнитуру: при двух Bluetooth-гарнитурах Telecom подключит свою активную.
    В интерфейсе и так один пункт Bluetooth.
  - Механизм отказа внутри Samsung Telecom не выяснен. Путь `setAudioRoute` для гарнитуры проверен только
    на Samsung с Android 14: другие производители и Android 15 и новее не проверялись.
  - Если Telecom гарнитуру всё же не подключит, значок «Аудио» покажет AirPods, пока Telecom не сообщит
    свой маршрут. Так было и раньше.
- Статус: ☑ проверено 2026-09-16 на сборке `ed78978d` с AirPods, шаги 2–7 (`airpods5`, `airpods6`,
  `airpods8`)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-08 — AirPods на Samsung, голосовой звонок: «Динамик» → AirPods три раза и «Динамик телефона» → AirPods два раза; каждый выбор — `setDevice: BLUETOOTH (pinned)`, Telecom `route: BLUETOOTH` с первого нажатия (`apA-logcat.txt`, `airpods.log`). Попутно: выбранный вручную «Динамик» не перехвачен вернувшимися AirPods (`Telecom moved the call to BLUETOOTH — asking for SPEAKER`, `apC-logcat.txt`).

### Видеозвонок с выбранными вручную AirPods возвращается на динамик, когда они уходят
- Коммит: `4af24d71`
- Почему нужен человек: тесты доказывают правило (`AudioRoutePolicyTest`) в обоих порядках —
  Telecom сообщает первым или список устройств первым. Выведет ли Telecom после этого звук
  на громкий динамик, видно только на аппарате с Bluetooth-гарнитурой.
- На чём: реальный Android 14 (API 34+) с AirPods; годится Samsung SM-A528B ↔ веб TEST1.
- Найдено 2026-09-15 на ревью записи «Выбор AirPods с громкого динамика доходит до
  гарнитуры», по логу `route7v`. Когда гарнитура уходит, Telecom сообщает о трубке
  (`onCallEndpointChanged … EARPIECE`) примерно за 200 мс до того, как список устройств её
  теряет (`Devices removed: [BT_SCO, BT_SCO]`). Этот отчёт снимал закрепление AirPods. Трубка
  оставалась в списке устройств, и приложение не находило причины просить динамик —
  видеозвонок оставался в трубке. Раньше до этого почти не доходило: выбрать AirPods с
  динамика не получалось.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. AirPods подключены к телефону. Видеозвонок с веба TEST1, принять, «Аудио» → «Динамик»,
     затем «Аудио» → AirPods. Звук в AirPods.
  3. Убрать AirPods в кейс и закрыть крышку.
     - **Ожидается:** у Telecom `Entering state ActiveEarpieceRoute`, затем в логе
       `Devices changed: available=[EARPIECE, SPEAKER], active=EARPIECE, pinned=BLUETOOTH` и
       `Devices changed: routing to SPEAKER (pinned=null)`. Дальше
       `requestCallEndpointChange(SPEAKER): done` и `Entering state ActiveSpeakerRoute`; APM
       выбирает `AUDIO_DEVICE_OUT_SPEAKER`, звук из громкого динамика.
     - **Раньше:** в строке `Devices changed` стоит `pinned=null`, строки
       `routing to SPEAKER` нет, звук в трубке.
  4. Регресс, голосовой звонок: шаги 2–3 с голосовым звонком. Звук остаётся в трубке,
     строки `routing to` нет.
  5. Регресс, без выбора вручную: шаги записи «Видеозвонок возвращается на громкий динамик,
     когда гарнитура уходит» — там по-прежнему `Telecom moved the call to EARPIECE — asking
     for SPEAKER`.
- Измерено 2026-09-15 с владельцем на Samsung SM-A528B (Android 14), сборка `49a2281b`, AirPods
  Pro 2. Скрипт `scratchpad/run-airpods-route.sh`, логи `scratchpad/runs/airpods*`, время по часам
  телефона (МСК).
  - **Шаг 2 прошёл со второй попытки** (`airpods2`, видеозвонок): с «Динамика» AirPods с первого
    выбора не подключались (провал записи «Выбор AirPods с громкого динамика доходит до
    гарнитуры»), повторный выбор подключал их 4 раза из 4.
  - **Шаг 3 прошёл по логу** (`airpods2`). Закрепление AirPods пережило отчёт Telecom о трубке;
    список устройств его снял и вернул видеозвонок на динамик:
    ```
    20:44:14.421 I/Telecom: … Entering state ActiveEarpieceRoute: BSR.oR->BRM.pM_201->CARSM.pM_BT_AUDIO_DISCONNECTED@ENg
    20:44:15.057 D/CallConnection: onCallEndpointChanged: 1789493951074OYP7WbadZdXmDZLL -> EARPIECE
    20:44:15.364 D/AudioRouter: Devices changed: available=[EARPIECE, SPEAKER], active=EARPIECE, pinned=BLUETOOTH
    20:44:15.364 D/AudioRouter: Devices changed: routing to SPEAKER (pinned=null)
    20:44:16.201 I/Telecom: … Entering state ActiveSpeakerRoute: CSW.rCEC->CARSM.pM_USER_SWITCH_SPEAKER(cfc)@EOA
    20:44:16.424 V/APM_AudioPolicyManager: getNewOutputDevices selected devices {AUDIO_DEVICE_OUT_SPEAKER, @:}
    20:44:16.563 D/CallConnection: requestCallEndpointChange(SPEAKER): done
    ```
    На слух не подтверждено: скрипт веба ушёл из звонка раньше, когда истёк его срок, и
    собеседника к этому моменту уже не было слышно.
  - **Шаг 4 прошёл** (`airpods1`, голосовой звонок). AirPods выбраны вручную
    (`USER_SWITCH_BLUETOOTH` в 20:18:23). После кейса закрепление снято без смены маршрута, строк
    `routing to` за весь звонок нет. Владелец: звук «сверху».
    ```
    20:18:23.093 D/CallConnection: onCallEndpointChanged: 17894924515009BhjKQHiUu54VaPa -> BLUETOOTH
    20:18:35.576 I/Telecom: … Entering state ActiveEarpieceRoute: BSR.oR->BRM.pM_201->CARSM.pM_BT_AUDIO_DISCONNECTED@EAc
    20:18:35.615 V/APM_AudioPolicyManager: getNewOutputDevices selected devices {AUDIO_DEVICE_OUT_EARPIECE, @:}
    20:18:36.300 D/CallConnection: onCallEndpointChanged: 17894924515009BhjKQHiUu54VaPa -> EARPIECE
    20:18:36.569 D/AudioRouter: Devices changed: available=[EARPIECE, SPEAKER], active=EARPIECE, pinned=BLUETOOTH
    20:18:36.994 D/AudioRouter: Devices changed: available=[EARPIECE, SPEAKER], active=EARPIECE, pinned=null
    ```
  - **Шаг 5 прошёл** — см. «Видеозвонок возвращается на громкий динамик, когда гарнитура уходит»
    (`airpods3b`, `vin2`).
- Измерено 2026-09-16 с владельцем на Samsung SM-A528B (Android 14), сборка `ed78978d`, AirPods Pro 2
  (`scratchpad/runs/airpods6-*`, видеозвонок, время по часам телефона).
  - **Шаги 2–3 прошли по логу.** С «Динамика» AirPods подключились с первого выбора (`2646c129`). После
    кейса — та же цепочка, что в `airpods2`: закрепление пережило отчёт Telecom о трубке, список устройств
    его снял и вернул звонок на динамик. До отбоя через 38 с маршрут больше не менялся, аудиополитика и
    драйвер держали динамик (`AUDIO_DEVICE_OUT_SPEAKER`).
    ```
    15:51:41.826 I/Telecom: CallAudioRouteStateMachine: Message received: BT_AUDIO_DISCONNECTED=1301, arg1=0
    15:51:41.832 I/Telecom: Event: RecordEntry TC@3: AUDIO_ROUTE, Entering state ActiveEarpieceRoute
    15:51:42.860 D/CallConnection: onCallEndpointChanged: 1789563049052P125w6D4p2XQ2rdx -> EARPIECE
    15:51:43.224 D/AudioRouter: Devices changed: available=[EARPIECE, SPEAKER], active=EARPIECE, pinned=BLUETOOTH
    15:51:43.224 D/AudioRouter: Devices changed: routing to SPEAKER (pinned=null)
    15:51:43.254 V/APM_AudioPolicyManager: getNewOutputDevices selected devices {AUDIO_DEVICE_OUT_SPEAKER, @:}
    15:51:44.451 I/Telecom: Event: RecordEntry TC@3: AUDIO_ROUTE, Entering state ActiveSpeakerRoute
    15:51:44.506 D/CallConnection: requestCallEndpointChange(SPEAKER): done
    ```
  - **Шаг 3 на слух прошёл со второго раза.** После `airpods6` владелец ответил: звук «из трубки сверху
    (очень вероятно)». Трубка звучала около 1,4 с — от `BT_AUDIO_DISCONNECTED` до переключения на динамик.
  - Повтор тем же сценарием (`airpods8`): Telecom ушёл в трубку в 16:07:05.838, `routing to SPEAKER` — в
    16:07:07.349, `ActiveSpeakerRoute` — в 16:07:08.579. До отбоя через 5,7 мин аудиополитика выбирала
    только `AUDIO_DEVICE_OUT_SPEAKER`. Владелец после кейса закрывал пальцем решётку на нижнем торце:
    «все подтвердилось так, как ты написал. снизу идет звук» — в прошлый раз просто не обратил внимания.
- Остаточное: если гарнитура отвалится от звонка, но останется в списке устройств (сбой
  SCO), звонок останется в трубке — так было и до правки.
- Статус: ☑ проверено: шаги 2, 4, 5 — 2026-09-15; шаг 3 — 2026-09-16 по логу и на слух (`airpods8`)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-08 — видеозвонок, «Динамик» → AirPods, AirPods в кейс: `Devices changed: available=[EARPIECE, SPEAKER], active=EARPIECE, pinned=BLUETOOTH`, `Devices changed: routing to SPEAKER (pinned=null)`, `requestCallEndpointChange(SPEAKER): done`, Telecom `route: SPEAKER` (`apB-logcat.txt`, `airpods2.log`). Шаг 5, без выбора вручную: AirPods в кейс дважды → `Telecom moved the call to EARPIECE — asking for SPEAKER`, звук на громком динамике (`airpods.log`, первый прогон части B).
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-08 — шаг 4, голосовой звонок: AirPods выбраны вручную (`setDevice: BLUETOOTH (pinned)`), AirPods в кейс → `Devices changed: … active=EARPIECE, pinned=BLUETOOTH`, затем `pinned=null`, строки `routing to` нет, Telecom `route: EARPIECE` (`apD-logcat.txt`, `airpods3.log`).

### Страница приложения не замирает в нативном звонке дольше минуты
- Коммит: `822c9220`
- Почему нужен человек: тесты доказывают правило.
  - Перед каждым запуском нативного экрана звонка страница включает неслышный тон: синус 20 Гц
    около −57 dBFS (`page-awake-tone.test.ts`, `call-service.test.ts`).
  - `finalizeCall` выключает тон последним шагом (`finalize-call.test.ts`).
  - Контрактный тест не даёт запустить экран звонка в обход.
  - Звонок, который завершился раньше, чем открылся его экран, тон уже не включит
    (`page-awake-tone.test.ts`).
  - Замораживает ли Chromium страницу за экраном звонка, решает WebView на аппарате. Не слышен ли
    тон, можно проверить только на слух.
- На чём: реальный Android с WebView 151 — Samsung SM-A528B (WebView 151.0.7922.199) ↔ веб
  TEST1. Скрипты: `scratchpad/run-freeze-nocdp.sh` (без DevTools),
  `scratchpad/run-freeze-probe.sh` (проба `web/phone-freeze-probe.js`).
- Найдено 2026-09-15 без владельца, при проверке `d6542843`.
  - Нативный экран звонка закрывает страницу, а звук звонка играет в нативном движке. Для
    Chromium страница скрыта и беззвучна, и ровно через 60 с он её замораживает
    (`kStopInBackground`). Таймеры стоят, ответы плагинов в JS не доходят.
  - Когда собеседник кладёт трубку, натив завершает звонок: `endCall reason=DISCONNECT`, камера
    и аудиорежим отпущены. Экран звонка при этом остаётся открытым, пока его не закроют вручную.
  - Воспроизвелось 4 из 4 звонков дольше минуты, входящие видео и голосовые, включая `nocdp1`
    без единого подключения DevTools. Там последняя строка JS пришла через 58,9 с после
    открытия экрана, а `endCall` — через 92,6 с, когда JS уже молчал.
  - Раньше длинные звонки не зависали, но все они шли с AirPods; почему — не выяснено.
- Шаги:
  1. Входящий голосовой звонок с веба на открытое приложение (`run-freeze-nocdp.sh`,
     `TALK=90`): разговор 90 с, потом веб кладёт трубку.
     - **Ожидается:** строки `Capacitor/Console` идут весь разговор без пауз дольше 8 с.
       Через несколько секунд после отбоя экран звонка закрывается сам, сверху `MainActivity`.
     - **Раньше:** последняя строка JS примерно через 60 с после `CallActivity created`, экран
       звонка висит после отбоя.
  2. Входящий видеозвонок с пробой (`run-freeze-probe.sh`, `SCEN=talk`, `TALK=100`).
     - **Ожидается:** строки `[freeze-probe] freeze` нет, heartbeat пробы каждые 5 с до конца
       звонка, экран звонка закрывается после отбоя.
     - **Раньше:** `[freeze-probe] freeze` ровно через 60 с после `visibilitychange vis=hidden`.
  3. Исходящий звонок с телефона вебу дольше минуты, веб кладёт трубку — экран звонка
     закрывается сам.
  4. Home посреди разговора, через минуту веб кладёт трубку — звонок у телефона завершается:
     аудиорежим `MODE_NORMAL`, уведомления звонка нет.
  5. После звонка отправить приложение на Home (`run-freeze-probe.sh`, `AFTER_HOME=1`).
     - **Ожидается:** тон выключен — примерно через 60 с проба пишет `[freeze-probe] freeze`, как
       у любой скрытой страницы.
     - Плееры в `dumpsys audio` этого не покажут: после звонка у WebView остаются запущенные
       беззвучные потоки (`AAudio started USAGE_MEDIA`).
  6. Владелец, на слух: разговор через динамик, трубку и AirPods — ни гула, ни щелчка при
     открытии и закрытии экрана звонка.
- Измерено 2026-09-15 на Samsung SM-A528B (Android 14, WebView 151) ↔ веб TEST1, Wi-Fi, сборка
  `822c9220`. Скрипты `scratchpad/run-freeze-nocdp.sh`, `run-freeze-probe.sh`,
  `run-freeze-out.sh`, логи `scratchpad/runs/tone-*`.
  - Шаг 1 прошёл (`tone-nocdp1`, входящий голосовой, DevTools к процессу не подключался).
    - Экран звонка открылся в 17:45:02, веб положил трубку через 92 с. Пауз в JS дольше 8 с за
      весь звонок нет.
    - `endCall`, `[finalize-call]` и `dismissCallUI` пришли в пределах 300 мс. Сразу после
      отбоя сверху `MainActivity`, `MODE_NORMAL`.
    - До починки в том же сценарии (`nocdp1`) JS замолчал на 59-й секунде, и экран звонка
      остался открытым.
  - Шаг 2 прошёл (`tone-probe1`, входящий видеозвонок с пробой).
    - Экран звонка скрывал страницу 102 с: `[freeze-probe] freeze` нет, 41 heartbeat без
      пауз.
    - Отбой веба: `[finalize-call]` через 5 мс после `endCall reason=DISCONNECT`, камера
      отпущена, сверху `MainActivity`.
  - Шаг 4 прошёл (`tone-home1`, входящий голосовой, Home на 20-й секунде разговора).
    - Веб положил трубку через 71 с после ухода приложения в фон. `[finalize-call]` пришёл через
      0,65 с после `endCall`, `dismissCallUI` — через 1,1 с.
    - Пауз в JS дольше 8 с нет. Сразу после отбоя `MODE_NORMAL`, `CallForegroundService` не
      запущен.
  - Шаг 5 прошёл (`tone-probe1`): Home через 15 с после звонка, `[freeze-probe] freeze` через
    76 с после ухода в фон. Страница снова замерзает — тон выключен. Это на 16 с позже, чем
    60 с в `freeze-voice1`; откуда разница, не выяснено.
  - Шаг 3 прошёл (`tone-out3`, исходящий видеозвонок в том же процессе, что и холодный `vin4`).
    - Разговор 96 с, пауз в JS дольше 8 с нет.
    - Веб положил трубку: `[finalize-call]` через 4 мс после `endCall`, сразу после отбоя сверху
      `MainActivity`, `MODE_NORMAL`.
  - Шаг 3, первая попытка (`tone-out2`, исходящий голосовой): скрипт веба не нашёл свою кнопку
    отбоя и просто закрылся.
    - JS телефона сам довёл звонок до конца, через 2,5 мин после открытия экрана.
    - ICE ушёл в `disconnected` через 5 с, JS дважды перезапустил ICE и через 30 с положил
      трубку по таймеру «ICE disconnected for too long».
    - Пауз в JS нет, экран звонка закрылся, `MODE_NORMAL`.
- Измерено 2026-09-15 с владельцем на Samsung SM-A528B (Android 14), сборка `49a2281b`, AirPods
  Pro 2. Скрипт `scratchpad/run-airpods-route.sh`, логи `scratchpad/runs/airpods*`, время по часам
  телефона (МСК).
  - **Шаг 6 прошёл** (`airpods1`, голосовой звонок 5 мин через громкий динамик, трубку и AirPods).
    Владелец: гула и щелчков не заметил; писк временами звучал глуше или острее — в зависимости от
    маршрута.
  - **Найдено: заморозка вернулась** (`airpods4`, входящий голосовой, AirPods убраны в кейс через
    37 с после открытия экрана звонка, дальше экран не трогали).
    - Последняя строка JS пришла через 58,9 с после `CallActivity created`, дальше JS молчал
      3 мин 17 с.
    - Отбой собеседника дошёл пушем, натив завершил звонок, а экран звонка остался открытым. JS
      ожил, когда владелец коснулся экрана, и тогда же закрыл экран:
      ```
      21:18:08.247 D/CallConnection: onAnswer: callId=1789496282703p4c4iwRVNRfs0iLM
      21:18:09.400 D/CallActivity: CallActivity created: test3823818, type=voice
      21:18:46.527 I/Telecom: … Entering state ActiveEarpieceRoute: BSR.oR->BRM.pM_201->CARSM.pM_BT_AUDIO_DISCONNECTED@Egs
      21:19:08.326 I/Capacitor/Console: … {"progress":0,"isReady":false,"state":"STOPPED"}
      21:19:20.752 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
      21:19:20.764 I/CallTeardown: endCall reason=DISCONNECT callId=1789496282703p4c4iwRVNRfs0iLM …
      21:22:25.936 I/Capacitor/Console: … {"peerId":"pc_5_1789496283892","state":"disconnected"}
      21:22:26.199 V/Capacitor/Plugin: To native (Capacitor plugin): … pluginId: NativeWebRTC, methodName: dismissCallUI
      ```
    - В `airpods1`, `airpods2` (по 5 мин) и `airpods-exp1` (3,5 мин) пауз в JS дольше 5 с нет. Там
      AirPods убирали в кейс под конец звонка, через минуты после открытия экрана; в `airpods4` —
      до минутной отметки.
    - Причина, разобранная 2026-09-16, — не уход AirPods: у тона на старте звонка сбойнуло
      звуковое устройство, и тон остался приостановленным. Подробности и починка — в записи «Тон
      страницы возвращается после сбоя звукового устройства».
- Остаточное:
  - Тон включается только на Android: заморозка — механизм Chromium. На iOS нет нативного экрана
    NativeWebRTC, веб и Electron показывают звонок на самой странице.
  - После звонка свёрнутое приложение по-прежнему замирает через минуту, как любая скрытая
    страница. Звонки в это время приходят пушем.
  - Заморозку и её причину разбирали только на WebView 151.
- Статус: ☑ проверено: шаги 1–6 — 2026-09-15. Заморозку в `airpods4` вызвал сбой звукового устройства у
  тона; починка и её проверка с AirPods 2026-09-16 — в записи «Тон страницы возвращается после сбоя
  звукового устройства».
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — то же, что у `e137334a`: отбой на 100-й и 116-й секунде нативного звонка обработан за ≤ 0,9 с с обеих сторон (`fzweb.log`, `fz9.log`); консоль в релизной сборке не пишется, проверка по поведению.

### Тон страницы возвращается после сбоя звукового устройства
- Коммит: `2b81bd85`
- Почему нужен человек: тесты доказывают правило (`page-awake-tone.test.ts`).
  - Приостановленный тон через секунду возобновляется, серия приостановок даёт одно возобновление.
  - Тон, который не возобновляется, заменяется новым; после отбоя тон не возвращается.
  - Когда Chromium приостанавливает контекст и снова ли считает страницу звучащей, решает WebView на
    аппарате. Настоящий сбой устройства на старте звонка ловится только с гарнитурой.
- На чём: Samsung SM-A528B (Android 14, WebView 151) ↔ веб TEST1. Скрипт
  `scratchpad/run-tone-drop.sh`, пробы `web/phone-freeze-probe.js` и `web/phone-tone-drop-probe.js`.
  Вторая проба через 10 с после создания приостанавливает каждый контекст с осциллятором — так
  Chromium поступает с контекстом при сбое устройства.
- Найдено 2026-09-15 с владельцем (`airpods4`, сборка `49a2281b`, время по часам телефона), причина
  разобрана 2026-09-16 без владельца.
  - Звонок начался уже в AirPods. Поток тона открылся в 21:18:09.291, а через 6 мс наш
    `AudioLifecycle.start(voice)` поставил `MODE_IN_COMMUNICATION` и `setCommunicationDevice(BT_SCO)`.
  - В 21:18:09.324 WebView написал в консоль «The AudioContext encountered an error from the audio
    device or the WebAudio renderer». По коду Chromium (`AudioContext::HandleRenderError`) такой
    контекст останавливается и переходит в `suspended`, а сам не возобновляется. Тон возобновлял
    только следующий вызов `holdPageAwake`.
  - Страница замёрзла через 58,9 с после открытия экрана звонка. Отбой собеседника дошёл пушем,
    натив завершил звонок, а экран звонка висел ещё 3 мин.
  - В `airpods1` и `airpods2` маршрут посреди звонка переключали много раз — такой ошибки в
    консоли не было ни разу.
  - Без AirPods то же воспроизводится пробой (`tonedrop1`, сборка `2646c129`, входящий голосовой).
    Проба приостановила тон через 9,8 с после открытия экрана звонка, `[freeze-probe] freeze`
    пришёл через 90 с после этого, отбой веба — через 2,6 с после заморозки.
- Шаги:
  1. `run-tone-drop.sh` — входящий голосовой, веб кладёт трубку через 100 с.
     - **Ожидается:** примерно через 1 с после `[tone-probe] ctxN state=suspended` идут
       `[page-awake-tone] the tone was suspended, resuming it` и `ctxN state=running`.
       `[freeze-probe] freeze` нет, heartbeat пробы каждые 5 с до отбоя. После отбоя веба экран
       звонка закрывается сам, сверху `MainActivity`.
     - **Раньше:** тон остаётся `suspended`, через 90 с `[freeze-probe] freeze`, отбой не
       обрабатывается (`tonedrop1`).
  2. То же с `MODE=video`.
  3. Владелец, с AirPods: входящий голосовой звонок, который начинается уже в AirPods (как
     `airpods4`). Разговор дольше 2 мин без касаний экрана, потом веб кладёт трубку.
     - **Ожидается:** если в логе есть «The AudioContext encountered an error», примерно через 1 с
       после неё — `[page-awake-tone] the tone was suspended, resuming it`. Пауз в JS дольше 8 с
       нет, после отбоя экран звонка закрывается сам.
- Измерено 2026-09-16 без владельца на Samsung SM-A528B (Android 14, WebView 151) ↔ веб TEST1, Wi-Fi,
  сборка `2b81bd85`. Скрипт `scratchpad/run-tone-drop.sh`, логи `scratchpad/runs/tonedrop*`, время
  по часам телефона.
  - Шаг 1 прошёл (`tonedrop2`, входящий голосовой, веб положил трубку через 100 с).
    - Проба приостановила тон через 9,8 с после открытия экрана звонка, в 01:58:33.049. Через 1 мс
      пришло `[page-awake-tone] the tone was suspended, resuming it`, через 1,02 с контекст снова
      `running`.
    - Экран звонка скрывал страницу 103 с: `[freeze-probe] freeze` нет, пауз в heartbeat дольше 8 с
      нет.
    - Отбой веба JS обработал сам через 92,6 с после приостановки — позже, чем страница замёрзла в
      `tonedrop1` (90 с). `endCall reason=DISCONNECT`, `[finalize-call]` и `dismissCallUI` пришли в
      пределах 16 мс, пуш об отбое — через 65 мс после `endCall`. Сразу после отбоя сверху
      `MainActivity`, `MODE_NORMAL`.
    - Второй контекст, который приостановила проба, — заглушка трека в прокси WebRTC. Он так и
      остался `suspended`: он беззвучный и страницу не держит.
  - Шаг 2 прошёл (`tonedrop3`, входящий видеозвонок, веб положил трубку через 150 с).
    - Проба приостановила тон через 9,7 с после открытия экрана звонка, контекст снова `running`
      через 1,01 с.
    - Экран звонка скрывал страницу 154 с: `[freeze-probe] freeze` нет, пауз в heartbeat дольше 8 с
      нет.
    - Отбой веба JS обработал через 144 с после приостановки: `dismissCallUI` через 113 мс после
      `endCall reason=DISCONNECT`, пуш об отбое — через 329 мс. Сразу после отбоя сверху
      `MainActivity`, `MODE_NORMAL`.
- Измерено 2026-09-16 с владельцем на Samsung SM-A528B (Android 14, WebView 151), сборка `ed78978d`
  (с `2b81bd85`), AirPods Pro 2. Скрипты `scratchpad/run-tone-airpods.sh` и `run-airpods-route.sh`, логи
  `scratchpad/runs/airpods5-*`–`airpods8-*`, время по часам телефона (МСК).
  - **Шаг 3 прошёл** (`airpods7`, входящий голосовой). Звонок начался уже в AirPods
    (`ActiveBluetoothRoute` до ответа), владелец принял его и 2,5 мин не касался экрана.
    - Экран звонка скрывал страницу 152 с: 446 строк JS в консоли, самая длинная пауза — 2 с.
    - Отбой веба: `endCall reason=DISCONNECT` через 3 мс после `onDisconnect`, `dismissCallUI` — через
      164 мс. Сразу после отбоя сверху `MainActivity`, `MODE_NORMAL`. Владелец: экран закрылся сам.
    ```
    15:58:42.478 I/Telecom: Event: RecordEntry TC@5: AUDIO_ROUTE, Entering state ActiveBluetoothRoute
    15:58:49.329 D/CallConnection: onAnswer: callId=1789563520342hPYxXORGq5HbgrhQ, roomId=!…
    15:58:50.709 D/CallActivity: CallActivity created: test3823818, type=voice
    16:01:22.393 D/CallConnection: onDisconnect: 1789563520342hPYxXORGq5HbgrhQ
    16:01:22.396 I/CallTeardown: endCall reason=DISCONNECT callId=1789563520342hPYxXORGq5HbgrhQ …
    16:01:22.560 V/Capacitor/Plugin: To native (Capacitor plugin): … pluginId: NativeWebRTC, methodName: dismissCallUI
    ```
  - Ещё три звонка той же сессии с AirPods: `airpods5` (голосовой, 4,5 мин), `airpods6` (видео, 1,2 мин),
    `airpods8` (видео, 6,5 мин). В каждом самая длинная пауза JS — не больше 3 с, после отбоя веба экран
    звонка закрылся сам.
  - Сбой звукового устройства во время звонка, как в `airpods4`, не повторился ни в одном из четырёх
    звонков. Поэтому строки `[page-awake-tone] the tone was suspended, resuming it` нет: возобновление тона
    после настоящего сбоя на аппарате не наблюдалось.
  - В `airpods8` «The AudioContext encountered an error» пришла один раз — через 2,2 с после
    `endCall reason=DISCONNECT`, пока натив сбрасывал аудиорежим. Главный поток был занят больше 2 с,
    строки консоли пришли пачкой, так что какой контекст сбойнул, не видно. Предупреждения тона нет,
    отбой обработан, экран закрылся.
- Остаточное:
  - Возобновление после приостановки проверено только пробой (`suspend()`). Настоящий сбой устройства
    посреди звонка за четыре звонка с AirPods (`airpods5`–`airpods8`) не повторился.
  - Если на каком-то WebView сбой устройства не переводит контекст в `suspended`, тон там
    по-прежнему может замолчать незаметно.
  - Если устройство сбоит при каждом запуске, тон пробует снова раз в секунду до конца звонка, с
    предупреждением в консоли на каждую попытку.
- Статус: ☑ проверено 2026-09-16: шаги 1–2 без владельца (`tonedrop2`, `tonedrop3`), шаг 3 с владельцем
  и AirPods (`airpods7`); настоящий сбой устройства посреди звонка не повторился

### Видеозвонок возвращается на громкий динамик, когда гарнитура уходит
- Коммит: `ca6710fe`
- Почему нужен человек: тесты доказывают правило (`AudioRoutePolicyTest`) и проводку
  (`TelecomAudioRouteContractTest`). Если Telecom переводит видеозвонок в трубку, а
  устройство вручную не выбрано, приложение снова просит громкий динамик. Куда
  на самом деле идёт звук после ухода гарнитуры, видно только на аппарате с Telecom и
  Bluetooth-гарнитурой.
- На чём: реальный Android 14 (API 34+) с AirPods или другой Bluetooth-гарнитурой;
  годится Samsung SM-A528B ↔ веб TEST1. Путь Android 13 и ниже (`setAudioRoute`) не
  проверялся — нет аппарата.
- Найдено 2026-09-15 при проверке «"Динамик" переключает звук через Telecom», шаг 4
  (`route7v`). После `BT_AUDIO_DISCONNECTED` Telecom перешёл в `ActiveEarpieceRoute`,
  пина не было (`pinned=null`), и динамик больше никто не запросил.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. AirPods подключены к телефону. Видеозвонок с веба TEST1, принять. Звук уходит в
     AirPods — Telecom переключает сам.
  3. Не трогая выбор звука, убрать AirPods в кейс.
     - **Ожидается:** в логе `Entering state ActiveEarpieceRoute`, затем `Telecom moved
       the call to EARPIECE — asking for SPEAKER`, `requestCallEndpointChange(SPEAKER):
       done` и `Entering state ActiveSpeakerRoute`. APM выбирает
       `AUDIO_DEVICE_OUT_SPEAKER`, звук из громкого динамика.
     - **Раньше:** звук оставался в трубке.
  4. Регресс, голосовой звонок: шаги 2–3 с голосовым звонком. Звук остаётся в трубке,
     строки `asking for SPEAKER` нет.
  5. Регресс, выбор вручную: видеозвонок без гарнитуры, в «Аудио» выбрать трубку. Звук
     остаётся в трубке, строки `asking for SPEAKER` нет.
- Остаточное: трубка, выбранная вручную, держится, пока не подключится гарнитура — так
  было и раньше. Когда гарнитура уйдёт, видеозвонок вернётся на динамик.
- Измерено 2026-09-15 (UTC) без владельца на Samsung SM-A528B (Android 14), сборка
  `0249bf72` с FCM. Прогон `vin2`, фаза pick (`scratchpad/run-video-in2.sh`), гарнитуры нет.
  Часы телефона — UTC+3.
  - **Шаг 5 прошёл.** Трубку выбрал переключатель громкой связи в окне звонка приложения
    (нажат через CDP); шторкой «Аудио» не проверялось. Входящий видеозвонок в уже запущенном
    процессе принят и, как положено видеозвонку, ушёл на динамик:
    ```
    15:45:19.322 I/Telecom: … requestCallEndpointChange TC@35_1 Динамик
    15:45:19.787 I/Telecom: … Entering state ActiveSpeakerRoute
    15:45:28.629 D/AudioRouter: setDevice: EARPIECE (pinned)
    15:45:28.634 I/Telecom: … Entering state ActiveEarpieceRoute: CSW.rCEC->CARSM.pM_USER_SWITCH_EARPIECE
    15:45:29.199 D/CallConnection: requestCallEndpointChange(EARPIECE): done
    ```
    До отбоя в 15:46:02 строк `asking for SPEAKER` нет, других `Entering state Active…` тоже:
    звонок 34 с оставался в трубке.
- Измерено 2026-09-15 с владельцем на Samsung SM-A528B (Android 14), сборка `49a2281b`, AirPods
  Pro 2. Скрипт `scratchpad/run-airpods-route.sh`, логи `scratchpad/runs/airpods*`, время по часам
  телефона (МСК). Видеозвонок — с `VIDEO=1`.
  - **Шаг 2 прошёл** (`airpods3b`, видеозвонок с веба). Telecom сам перевёл звонок в AirPods ещё
    до ответа, выбора вручную нет:
    ```
    21:14:50.629 I/Telecom: … Entering state ActiveBluetoothRoute
    21:14:55.027 D/CallConnection: onAnswer: callId=1789496088629RnUEa09TimPN7Ez0
    21:14:56.308 D/AudioRouter: Devices changed: available=[EARPIECE, SPEAKER, BLUETOOTH], active=BLUETOOTH, pinned=null
    ```
  - **Шаг 3 прошёл** (`airpods3b`). AirPods убраны в кейс через 27 с после ответа. Отчёт Telecom
    о трубке дошёл до приложения через 0,66 с, динамик запрошен в ту же миллисекунду. Владелец:
    звук «снизу».
    ```
    21:15:22.483 I/Telecom: … Entering state ActiveEarpieceRoute: BSR.oR->BRM.pM_201->CARSM.pM_BT_AUDIO_DISCONNECTED@EZY
    21:15:23.145 D/CallConnection: onCallEndpointChanged: 1789496088629RnUEa09TimPN7Ez0 -> EARPIECE
    21:15:23.145 D/AudioRouter: Telecom moved the call to EARPIECE — asking for SPEAKER
    21:15:23.382 V/APM_AudioPolicyManager: getNewOutputDevices selected devices {AUDIO_DEVICE_OUT_SPEAKER, @:}
    21:15:24.171 I/Telecom: … Entering state ActiveSpeakerRoute
    21:15:24.234 D/CallConnection: requestCallEndpointChange(SPEAKER): done
    ```
    Первая попытка `airpods3` не в счёт: звонок не приняли, рингер закрылся по своему
    30-секундному сроку.
  - **Шаг 4 прошёл** (`airpods4`, голосовой звонок). AirPods убраны в кейс через 38 с после
    ответа. Звонок перешёл в трубку у Telecom и у звуковой политики, строк `asking for SPEAKER` до
    конца звонка в 21:19:20 нет. Владелец: звук «сверху».
    ```
    21:18:46.527 I/Telecom: … Entering state ActiveEarpieceRoute: BSR.oR->BRM.pM_201->CARSM.pM_BT_AUDIO_DISCONNECTED@Egs
    21:18:46.533 V/APM_AudioPolicyManager: getNewOutputDevices selected devices {AUDIO_DEVICE_OUT_EARPIECE, @:}
    21:18:47.539 D/CallConnection: onCallEndpointChanged: 1789496282703p4c4iwRVNRfs0iLM -> EARPIECE
    21:18:47.795 D/AudioRouter: Devices changed: available=[EARPIECE, SPEAKER], active=EARPIECE, pinned=null
    ```
- Статус: ☑ проверено 2026-09-15: шаги 2–4 на сборке `49a2281b` с AirPods (`airpods3b`,
  `airpods4`), шаг 5 на `0249bf72` (`vin2`)

### Быстрая смена режима или моста Tor применяется в порядке нажатий
- Коммит: `49a2281b`
- Почему нужен человек: контрактный тест (`TorCommandOrderContractTest`) доказывает проводку.
  - Все запуски и остановки Tor в `TorPlugin` идут через одну очередь. Каждая команда очереди
    ловит исключение и отклоняет вызов: на этом потоке исключение никто не ловит, и оно
    завершило бы приложение.
  - `startTor` запускает процесс Tor до возврата, поэтому остановка, поставленная сразу за
    запуском, его застаёт. Обратный прокси запускается так же.
  - Каждый запуск получает номер под той же блокировкой, что и остановка. Выход процесса и его
    строки о загрузке меняют состояние, только пока номер их запуска последний и Tor
    запускается или работает. «Bootstrapped 100%», прочитанная после остановки или нового
    запуска, не возвращает `RUNNING`.
  - `RUNNING` ставится, только если обратный прокси запустился.
  - Порядок на аппарате, живой процесс Tor и сохранённый режим видны только на телефоне: в
    юнит-тестах нет ни Capacitor, ни бинарника Tor.
- На чём: реальный Android; годится Samsung SM-A528B ↔ веб TEST1.
- Найдено 2026-09-15 без владельца, при проверке тоста Tor (`tor-toast1`, сборка `822c9220`).
  - Скрипт возвращал исходные настройки: мост «нет», через 72 мс режим «Никогда». `configure`
    выполнял каждый вызов в отдельном потоке.
  - Оба потока дождались выхода старого Tor. Затем перезапуск из первого вызова поднял Tor снова
    (`torrc written mode=ALWAYS bridge=NONE`) и сохранил ALWAYS поверх NEVER из второго.
  - Приложение показывало «Никогда», а Tor грузился без моста, и выбор маршрута запросов читал
    ALWAYS — до следующей смены настроек или перезапуска.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`. Tor «Всегда» через Snowflake, дождаться
     «Подключено». Затем подряд, без ожидания: мост «нет» и режим «Никогда».
     - **Ожидается:** последний `State →` в логе `TorManager` — `STOPPED`, после него нет
       `torrc written`. Процесса `libtor.so` нет, `Tor.getSettings()` отвечает
       `mode: neveruse`.
     - **Раньше:** `State → STOPPED` дважды, затем `STARTING` и
       `torrc written mode=ALWAYS bridge=NONE`, процесс `libtor.so` жив.
  2. Tor включён. Подряд режим «Авто» и режим «Всегда».
     - **Ожидается:** последний `torrc written` — `mode=ALWAYS`, `Tor.getSettings()` отвечает
       `always`, Tor доходит до «Подключено», процесс `libtor.so` один.
  3. Регресс: включить «Всегда», дождаться «Подключено», сообщение вебу доходит. Выключить —
     `Tor process exited`, `State → STOPPED`, процесса нет.
  4. Регресс: холодный старт с сохранённым «Никогда» — Tor не запускается; с «Всегда» —
     запускается сам и доходит до «Подключено».
- Измерено 2026-09-15 без владельца на Samsung SM-A528B (Android 14), сборка `49a2281b`, Wi-Fi,
  мост Snowflake. Скрипт `scratchpad/run-tor-race.sh`, прогон `tor-race1`. Обе смены уходят из JS
  в одном такте; время в выдержках — по часам телефона (МСК).
  - **Шаг 1 прошёл.** Вызовы `configure` пришли с разницей 2 мс. Перезапуск из первого вызова
    начался, и следующая команда очереди сразу его остановила:
    ```
    19:14:25.458 Tor.configure "mode":"always" "bridgeType":"NONE"
    19:14:25.460 Tor.configure "mode":"neveruse" "bridgeType":"NONE"
    19:14:25.462 State → STOPPING
    19:14:25.552 Tor process exited with code 0
    19:14:25.554 State → STOPPED
    19:14:25.557 State → STARTING
    19:14:25.563 [BOOT] T+8ms torrc written mode=ALWAYS bridge=NONE snowflakeBinExists=true
    19:14:25.567 State → STOPPING
    19:14:25.569 Tor process exited with code 143
    19:14:25.571 State → STOPPED
    ```
    За следующие 20 с — ни `State →`, ни `torrc written`. Процессов `libtor.so` — 0,
    `Tor.getSettings()` → `neveruse`, `getStatus()` → `STOPPED`.
  - **Шаг 2 прошёл.** «Авто» и «Всегда» пришли с разницей 4 мс: `torrc written mode=AUTO`,
    остановка через 5 мс, `torrc written mode=ALWAYS bridge=SNOWFLAKE`, `State → RUNNING` через
    16 с. `getSettings()` → `always`, процесс `libtor.so` один.
  - **Шаг 3 прошёл**, отдельный скрипт `scratchpad/run-tor-msg.sh`, прогон `tor-msg1`.
    - «Всегда» через Snowflake, `RUNNING` через 60 с.
    - Сообщение с телефона дошло до веба через 5 с. Счётчик «Всего, Tor» вырос с 0 до 52 460
      байт, прямой стоял на 35 807. `isUseWithTor` — 34 вызова, ошибок `duplex` — 0.
    - Выключение в `tor-race1`: `State → STOPPING`, `Tor process exited with code 0` и
      `State → STOPPED` за 94 мс, процессов `libtor.so` — 0.
  - **Шаг 4 прошёл.** Home, `am kill`, запуск.
    - С «Всегда»: `loaded mode=ALWAYS`, `startDaemon mode=always`, `RUNNING` через 75 с
      (Snowflake долго стоял на 10 %), процесс один.
    - С «Никогда»: `loaded mode=NEVER`, `torrc written` — 0, процессов нет.
  - Обратный прокси при каждом `RUNNING` запускается раньше смены состояния
    (`Starting proxy on 127.0.0.1:8181` в 19:17:06.578, `State → RUNNING` в 19:17:06.583) и
    завершается с каждой остановкой. Код выхода 141 был и на сборке `822c9220`.
- Остаточное:
  - Остановка ждёт выхода процесса без срока. Tor и обратный прокси выходят по SIGTERM, но
    зависший процесс задержал бы все следующие команды очереди. Ожидание со сроком у `Process`
    есть только с API 26, а minSdk — 24.
  - Если Tor упал сам, состояние уже `STOPPED`, и `stopTor` не трогает обратный прокси. Так было
    и до правки.
  - `startDaemon`, который перебила остановка, ждёт готовности Tor все 120 с и только потом
    отвечает JS отказом. Так было и до правки.
  - Если обратный прокси не запустился, Tor остаётся в `STARTING`: приложение показывает
    подключение, а `startDaemon` отвечает отказом через 120 с. До правки такой сбой ронял
    приложение.
- Статус: ☑ проверено 2026-09-15 на сборке `49a2281b`, шаги 1–4 (`tor-race1`, `tor-msg1`)

### Видео собеседника показывается во входящем видеозвонке
- Коммит: `d6542843`
- Почему нужен человек: тесты доказывают правило (`RemoteVideoSinksTest`). Рендерер
  собеседника держится на тех объектах треков, что пришли в `onAddTrack`. Снимает его только
  собственный экран, и только пока он текущий. Закрытое соединение забывает свои треки.
  Контрактный тест (`CallVideoViewsContractTest`) запрещает нативному коду перечислять
  transceivers и receivers. Доходят ли кадры собеседника до экрана звонка, видно только на
  аппарате: рендерер, GL-контекст и декодер есть только там.
- На чём: реальный Android с нативным движком WebRTC; годится Samsung SM-A528B ↔ веб TEST1 с
  фейковой камерой Chrome (`scratchpad/run-video-in2.sh`).
- Найдено 2026-09-15 без владельца, шаг 2 записи «Видео собеседника показывается на нативном
  экране звонка» (APK `0249bf72`, прогоны `vin1`, `vin2`). Во входящем видеозвонке веб
  отправил телефону 570 кадров, а у телефона `EglRenderer: remote_video … Frames received: 0`
  весь звонок. Так было и на холодном старте, и во втором звонке в том же процессе.
  - Первая причина. Во входящем звонке трек приходит раньше экрана звонка. `CallActivity`
    привязывал рендерер через список transceivers соединения, а сразу за этим
    `hasRemoteVideoTracks()` запрашивал список снова. WebRTC SDK при каждом запросе
    освобождает объекты прошлого списка, а освобождённый `VideoTrack` снимает все рендереры,
    добавленные через него. Рендерер отвязывался в ту же миллисекунду. Исходящий звонок не
    страдал: там экран открывается раньше трека, и рендерер привязывался в `onAddTrack`.
  - Вторая причина. Менеджер помнил рендерер закрытого экрана. Во втором звонке трек из
    `onAddTrack` сначала получал этот освобождённый рендерер: 807 строк
    `remote_video Dropping frame - Not initialized or already released`.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`. Свернуть приложение, убить процесс
     (`am kill com.forta.chat`). Видеозвонок с веба на телефон, принять.
     - **Ожидается:** на телефоне видео собеседника. В логе с первых секунд соединения
       `SurfaceEglRenderer: remote_video: Reporting first rendered frame`, дальше
       `EglRenderer: remote_video … Frames received:` больше нуля.
     - **Раньше:** `Frames received: 0` весь звонок.
  2. Второй входящий видеозвонок в том же процессе.
     - **Ожидается:** то же, строк `remote_video Dropping frame - Not initialized or already
       released` нет.
     - **Раньше:** `Frames received: 0` и сотни строк `Dropping frame - Not initialized or
       already released`.
  3. Регресс, исходящий: видеозвонок с телефона вебу — видео собеседника, как в шаге 1
     записи «Видео собеседника показывается на нативном экране звонка».
  4. Регресс, камера собеседника: веб выключает камеру посреди входящего видеозвонка — на
     телефоне заглушка; включает — видео снова.
- Измерено 2026-09-15 на Samsung SM-A528B (Android 14) ↔ веб TEST1 с фейковой камерой Chrome,
  Wi-Fi.
  - `vin3`: сборка до правок ревью — они касались только того, что трек забывается в
    `onRemoveTrack`. Холодный старт по пушу, два входящих видеозвонка в одном процессе.
    - Шаг 1: первый кадр собеседника через 2,7 с после открытия экрана звонка, дальше 80 кадров
      за 4 с.
    - Шаг 2: во втором звонке первый кадр через 1,9 с, дальше 77–81 кадр за 4 с до отбоя. Строк
      `remote_video … Not initialized or already released` нет, в `vin2` их было 807.
    - Шаг 4: веб выключил камеру — 0 кадров за 4 с, включил — снова 79–80. Все 14 строк
      `remote_video … No surface` пришлись на эти два переключения.
  - `freeze-talk1`: сборка `d6542843`, приложение открыто, входящий видеозвонок. Один первый
    кадр, около 80 кадров за 4 с, строк `Not initialized or already released` и `No surface` — 0.
  - `tone-probe1`: сборка `822c9220` (правка в ней есть), входящий видеозвонок в процессе, где
    до этого открывались два экрана голосовых звонков.
    - Трек пришёл за 13 с до экрана, первый кадр — через 1,1 с после его открытия.
    - 80 кадров за 4 с все 100 с разговора, потерь нет.
  - `vin4`: сборка `822c9220`, холодный старт по пушу. «Принять» нажат на рингере раньше, чем
    проснулся JS, и звонок пошёл по пути «Pre-accepted».
    - Шаг 1: трек пришёл за 1,1 с до `initVideoRenderers`, рендерер привязан. Первый кадр через
      1,5 с после `muted:false`, дальше 80 кадров за 4 с; своё видео — 96–99 кадров за 4 с.
    - Шаг 4: веб выключил камеру — `muted:true`, 0 кадров; включил — `muted:false`, снова
      78–80. Все 50 строк `remote_video … No surface` пришлись на время с выключенной камерой.
    - Строк `Not initialized or already released` нет.
  - `tone-out3`: сборка `822c9220`, исходящий видеозвонок в том же процессе, что и `vin4`.
    - Шаг 3 прошёл: экран звонка открылся за 6 с до трека. Первый кадр собеседника через 0,2 с
      после `onAddTrack: video`, дальше 78–81 кадр за 4 с до отбоя.
    - Строк `Dropping frame` нет ни у своего видео, ни у собеседника.
  - `vin5`: сборка `822c9220`, второй входящий видеозвонок в том же процессе — третий экран
    видеозвонка после `vin4` и `tone-out3`.
    - Шаг 2 прошёл: трек пришёл за 11,6 с до экрана, рендерер привязан при открытии. Первый кадр
      через 1,6 с после открытия экрана, дальше 79–81 кадр за 4 с до отбоя.
    - Строк `remote_video … Dropping frame` нет, `Not initialized or already released` — тоже.
- Остаточное: рендерер своего превью с закрытого экрана менеджер тоже помнит до следующего
  видеозвонка. Первые полсекунды кадры своей камеры уходят в освобождённый рендерер
  (`local_video Dropping frame - Not initialized or already released`, 14 строк в `vin2`),
  потом экран привязывает новый. На картинку это не влияет.
- Статус: ☑ проверено 2026-09-15 на сборке `822c9220`, шаги 1–4 (`vin4`, `vin5`, `tone-out3`)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — входящий видеозвонок веб → Samsung (экран блокировки, первый видеозвонок после переустановки): разрешение камеры выдано на ответе, соединение за 24 с, на нативном экране видео собеседника во весь экран и своё превью в углу (`videoin-call.png`), 32 с разговора, гейт зелёный.

### Своё видео в первом видеозвонке после холодного старта
- Коммит: `19a2a4cb`
- Почему нужен человек: контракт-тест доказывает только, что GL-контекст
  создаётся при первом обращении и фабрика WebRTC берёт тот же. Рисуются ли
  окошко своего видео и видео собеседника в первом звонке после холодного
  старта, видно только на аппарате.
- На чём: реальный Android; годится Samsung SM-A528B ↔ веб TEST1
  (`scratchpad/run-rear-camera.sh` на холодном старте).
- Найдено 2026-09-12 (`rearcam2`): в первом видеозвонке после холодного старта
  окошко своего видео чёрное весь звонок.
  - По часам телефона `initVideoRenderers: eglBase is null!` в 16:06:14.652, а
    `Initialized with HW acceleration` — только в 16:06:15.304.
  - Экран звонка открывался раньше, чем плагин создавал фабрику и вместе с ней
    контекст. Рендереры в этом звонке не настраивались вовсе, ни свой, ни
    собеседника; повторная попытка была только в `toggleVideo`.
- Шаги:
  1. Свернуть приложение, убить процесс (`am kill com.forta.chat`), открыть
     приложение, дождаться списка чатов и позвонить вебу видеозвонком.
     - **Ожидается:** в логе нет `initVideoRenderers: eglBase is null!`,
       `initVideoRenderers: renderers initialized` идёт раньше
       `Initialized with HW acceleration`. Окошко своего видео показывает
       камеру; после ответа веба на экране видео собеседника (вместе с
       записью «Видео собеседника показывается на нативном экране звонка»).
     - **Раньше:** `eglBase is null!` и чёрное окошко весь звонок.
  2. Второй видеозвонок в том же процессе — окошко и видео собеседника
     по-прежнему есть: контекст один на процесс.
  3. Входящий видеозвонок с веба на холодном старте — окошко своего видео и
     видео собеседника есть.
  4. Регресс WEE-47: до первого звонка после холодного старта `RECORD_AUDIO`
     без `(running)`; голосовой звонок соединяется, звук в обе стороны.
- Измерено 2026-09-14 (UTC) на Samsung SM-A528B (Android 14), сборка `044f25f5` с
  FCM. `scratchpad/run-rear-camera-cold.sh`: Home, `am kill com.forta.chat`, затем
  `run-rear-camera.sh`. Логи `scratchpad/runs/rearcold2-*` и `rearwarm2-*`.
  - **Шаг 1 прошёл.** Процесс 4469 убит в 23:53:42 по часам телефона, новый процесс
    5689 набрал вебу видеозвонок. `eglBase is null` — ни одной строки, рендереры
    настроены раньше фабрики, окошко своего видео рисует с первых секунд; владелец
    видел изображение сразу:
    ```
    23:54:00.773 D/CallActivity: initVideoRenderers: initializing, remoteView visible=false
    23:54:00.786 D/CallActivity: initVideoRenderers: renderers initialized, remote renderer attached
    23:54:01.415 D/NativeWebRTCManager: Initialized with HW acceleration
    23:54:01.486 D/NativeWebRTCManager: Local video started with camera: 1 (peerId=, pcs=0)
    23:54:03.416 I/org.webrtc.Logging: SurfaceEglRenderer: local_video: Reporting first rendered frame.
    23:54:08.798 I/org.webrtc.Logging: EglRenderer: local_videoDuration: 4002 ms. Frames received: 99. Dropped: 0. Rendered: 98. …
    ```
    Видео собеседника в том же звонке есть — см. «Видео собеседника показывается
    на нативном экране звонка».
  - **Шаг 2 прошёл** (`rearwarm2`, тот же процесс 5689): `initVideoRenderers:
    renderers initialized`, первые кадры своего и чужого видео, своё — 15–25
    кадров/с, собеседник — 13–20; `eglBase is null` нет.
  - Шаги 3–4 не проверялись.
  - Попутно, `rearcold1`: скрипт нажал видеозвонок через 13 с после холодного
    старта, и звонок молча не ушёл — `[call-service] No Matrix client`, без
    сообщения пользователю. Эта починка тут ни при чём: `startCall` выходит, ничего
    не показав, пока клиент Matrix не создан. Вынесено отдельной задачей; скрипт
    теперь ждёт `matrixReady`.
- Измерено 2026-09-15 (UTC) без владельца на Samsung SM-A528B (Android 14), сборка
  `0249bf72` с FCM. Прогоны `vin1` и `vin2` (`scratchpad/run-video-in.sh`,
  `run-video-in2.sh`), снимков экрана нет. Часы телефона — UTC+3.
  - **Шаг 3: своё видео есть, видео собеседника нет.** Входящий видеозвонок на холодном
    старте (`vin2`):
    - `Initialized with HW acceleration` — 15:43:50.193, `initVideoRenderers` — 15:43:51.422,
      строки `eglBase is null` нет;
    - `Local video started with camera: 1` — одна на звонок, `local_video` рисовал 120 кадров
      за 4 с до отбоя, веб декодировал 1223 кадра телефона;
    - видео собеседника — 0 кадров. Контекст тут ни при чём: это отдельный дефект, запись
      «Видео собеседника показывается во входящем видеозвонке». Эта половина шага ждёт той
      починки.
  - **Шаг 4 прошёл** (`vin1`):
    - процесс убит, приложение открыто, Matrix готов; до звонка `RECORD_AUDIO` без
      `(running)`, последний доступ — 52 с назад;
    - голосовой звонок с веба соединился. Веб отправлял звук (`bytesSent` 810 → 76 200) и
      получал звук телефона (`bytesReceived` 351 → 3133). Энергия с телефона ~3·10⁻⁷: в
      комнате никто не говорил;
    - после отбоя `RECORD_AUDIO` снова без `(running)`.
- Измерено 2026-09-15 (UTC) без владельца на Samsung SM-A528B (Android 14), сборка `822c9220`,
  прогон `vin4`.
  - **Шаг 3 прошёл.** Входящий видеозвонок по пушу на холодном старте, «Принять» нажат раньше,
    чем проснулся JS.
    - Строки `eglBase is null` нет.
    - Первый кадр своего видео через 0,8 с после открытия экрана, дальше 96–99 кадров за 4 с.
    - Первый кадр собеседника через 1,8 с, дальше 80 кадров за 4 с.
  - На этом пути фабрика создана раньше экрана (`Initialized with HW acceleration` за 1,2 с до
    `initVideoRenderers`), поэтому гонку из шага 1 он не повторяет.
- Статус: ☑ проверено: шаги 1–2 — 2026-09-14, шаги 3–4 — 2026-09-15
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — входящий видеозвонок веб → Samsung (экран блокировки, первый видеозвонок после переустановки): разрешение камеры выдано на ответе, соединение за 24 с, на нативном экране видео собеседника во весь экран и своё превью в углу (`videoin-call.png`), 32 с разговора, гейт зелёный.

### Видео собеседника показывается на нативном экране звонка
- Коммит: `1c4ff317`
- Почему нужен человек: тесты доказывают две вещи. Прокси складывает аудио и
  видео одного msid в один `MediaStream`, а `call-service` сообщает экрану
  звонка, что видео пошло. Показывает ли `CallActivity` картинку собеседника
  вместо заглушки, видно только на аппарате.
- На чём: реальный Android с нативным движком WebRTC; годится Samsung
  SM-A528B ↔ веб TEST1 с фейковой камерой Chrome
  (`scratchpad/run-rear-camera.sh`).
- Найдено 2026-09-12 при проверке «Тыловая камера не зеркалится» (`rearcam2`,
  `rearcam3`). Кадры собеседника приходили, а на экране оставалась заглушка «TE».
  Через ~50 мс после `onAddTrack: video` JS присылал
  `updateRemoteVideoState {"muted":true}`, и `CallActivity` прятал
  `remote_video`: `surfaceDestroyed`, дальше
  `EglRenderer: remote_video Dropping frame - No surface` до конца звонка.
  - Причина. Прокси создавал новый `MediaStream` на каждый трек. SDK строил фид
    из потока с одним аудиотреком, а второй поток отбрасывал
    (`pushRemoteFeed() ignoring stream because we already have a feed for it`).
  - Итог: `isVideoMuted()` оставался true весь звонок, и новое значение экрану
    не отправлялось.
- Шаги:
  1. Видеозвонок с телефона вебу, веб отвечает с камерой, приложение уже
     запущено (тёплый старт). На холодном старте этот шаг проверяется только
     вместе с записью «Своё видео в первом видеозвонке после холодного старта»
     (`19a2a4cb`): до неё `CallActivity` при первом видеозвонке не привязывал
     рендерер собеседника вовсе.
     - **Ожидается:** на телефоне видео собеседника вместо заглушки. В логе
       после `onAddTrack: video` последний `updateRemoteVideoState` —
       `{"muted":false}`, серии `remote_video Dropping frame - No surface`
       после соединения нет.
     - **Раньше:** заглушка с инициалами весь звонок, последний
       `updateRemoteVideoState` — `{"muted":true}`.
  2. То же во входящем видеозвонке с веба на телефон.
  3. Веб выключает камеру посреди звонка — на телефоне заглушка; включает —
     видео снова. Выключенная камера собеседника по-прежнему прячет картинку.
  4. Голосовой звонок: у телефона экран голосового режима, в логе нет
     `updateRemoteVideoState` с `{"muted":false}`.
- Измерено 2026-09-14 (UTC) на Samsung SM-A528B (Android 14), сборка `044f25f5` с
  FCM. Видеозвонок телефон → веб TEST1 с фейковой камерой Chrome, скрипт
  `scratchpad/run-rear-camera.sh`. Логи и кадры — `scratchpad/runs/rearcold2-*`
  (первый видеозвонок после холодного старта) и `rearwarm2-*` (второй в том же
  процессе); кадры остаются локально.
  - **Шаг 1 прошёл в обоих прогонах.** Владелец видел движущуюся зелёную картинку
    веба вместо заглушки, снимки экрана показывают то же. По часам телефона
    (`rearcold2`):
    ```
    23:54:06.710 D/NativeWebRTCManager: [pc_1_…] onAddTrack: video
    23:54:06.749 V/Capacitor: … pluginId: NativeWebRTC, methodName: updateRemoteVideoState, methodData: {"muted":true}
    23:54:06.750 V/Capacitor: … pluginId: NativeWebRTC, methodName: updateRemoteVideoState, methodData: {"muted":false}
    23:54:07.683 I/org.webrtc.Logging: SurfaceEglRenderer: remote_video: Reporting first rendered frame.
    23:54:07.684 I/org.webrtc.Logging: SurfaceEglRenderer: remote_video: Reporting frame resolution changed to 640x360 with rotation 0
    ```
    - После первых секунд `remote_video` рисовал 12–20 кадров/с до отбоя, строк
      `Dropping frame - No surface` нет.
    - В `rearwarm2` так же: последнее значение `{"muted":false}`, 13–20 кадров/с,
      ни одного `Dropping frame`.
  - Шаги 2–4 не проверялись.
- Измерено 2026-09-15 (UTC) без владельца на Samsung SM-A528B (Android 14), сборка
  `0249bf72` с FCM. Входящие звонки с веба TEST1 с фейковой камерой Chrome, скрипты
  `scratchpad/run-video-in.sh` (`vin1`) и `run-video-in2.sh` (`vin2`). Снимков экрана нет:
  на них попадает фронтальная камера телефона. Часы телефона — UTC+3.
  - **Шаг 2 провален.** Это новый дефект, запись «Видео собеседника показывается во
    входящем видеозвонке». JS свою часть сделал: после `onAddTrack: video` пришло
    `{"muted":false}`. Но рендерер собеседника за весь звонок не получил ни одного кадра
    (`vin2`, холодный старт):
    ```
    15:43:50.266 D/NativeWebRTCManager: [pc_1_…] onAddTrack: video
    15:43:51.428 D/CallActivity: initVideoRenderers: renderers initialized, remote renderer attached
    15:43:51.708 V/Capacitor: … methodName: updateRemoteVideoState, methodData: {"muted":false}
    15:43:55 … 15:44:35 EglRenderer: remote_video … Frames received: 0   (каждые 4 с)
    ```
    - Веб за этот звонок закодировал и отправил 570 кадров (`framesEncoded`), своя камера
      телефона рисовала 30 кадров/с.
    - Во втором звонке в том же процессе (`vin2`, фаза pick) — тоже 0 кадров. Вдобавок 807
      строк `remote_video Dropping frame - Not initialized or already released`.
    - В `vin1` (холодный push-звонок) — 0 кадров при 521 отправленном.
  - **Шаг 3: сигнал JS прошёл, картинку не проверить.** Веб выключил камеру в 12:44:06Z и
    включил в 12:44:18Z; между ними `framesEncoded` стоял на 270. У телефона
    `{"muted":true}` пришло в 15:44:07.032, `{"muted":false}` — в 15:44:19.113. Вернётся ли
    картинка после включения, станет видно после починки выше.
  - **Шаг 4 прошёл** (`vin1`, голосовой звонок): единственный `updateRemoteVideoState` у
    телефона — `{"muted":true}` в 15:41:46.363, строки `{"muted":false}` нет. Экран
    голосового режима подтверждён только логом.
- Измерено 2026-09-15 (UTC) без владельца на Samsung SM-A528B (Android 14), сборка `822c9220` —
  в ней есть починка `d6542843`. Прогоны `vin4` и `vin5`, снимков экрана нет. Часы телефона —
  UTC+3.
  - **Шаг 2 прошёл.**
    - Холодный старт по пушу (`vin4`): после `onAddTrack: video` пришло `{"muted":false}`, первый
      кадр собеседника через 1,5 с, дальше 80 кадров за 4 с.
    - Второй входящий в том же процессе (`vin5`): 79–81 кадр за 4 с.
    - Строк `remote_video … No surface` при включённой камере веба нет.
  - **Шаг 3 прошёл** (`vin4`).
    - Веб выключил камеру — `{"muted":true}` и 0 кадров. Все 50 строк `remote_video … No surface`
      пришлись на это время: вид собеседника спрятан.
    - Включил — `{"muted":false}`, снова 78–80 кадров за 4 с.
    - Заглушку глазами не смотрели.
- Статус: ☑ проверено: шаг 1 — 2026-09-14 (владелец видел картинку), шаги 2–4 — 2026-09-15 по
  логу
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — входящий видеозвонок веб → Samsung (экран блокировки, первый видеозвонок после переустановки): разрешение камеры выдано на ответе, соединение за 24 с, на нативном экране видео собеседника во весь экран и своё превью в углу (`videoin-call.png`), 32 с разговора, гейт зелёный.

### Отчёт JS о завершённом звонке закрывает только его рингер
- Коммит: `efdeb9bc`
- Почему нужен человек: контрактный тест (`ReportCallEndedContractTest`) доказывает
  проводку: `reportCallEnded` передаёт `callId` в `dismissIfShowing`, правило —
  `RemoteHangupPolicy`. Что обычный отбой по-прежнему закрывает рингер, видно только на
  аппарате. Пока у аккаунта нет правила hangup-пушей, рингер после отбоя собеседника
  закрывает именно этот путь.
- На чём: реальный Android; годится Samsung SM-A528B ↔ веб TEST1.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. Приложение свёрнуто, процесс жив. Позвонить телефону с веба TEST1, не отвечать,
     через 5–10 с положить трубку на вебе.
     - **Ожидается:** рингер и экран входящего закрываются вскоре после отбоя. В логе
       `IncomingRinger: stop callId=<callId>` и `Dismissing incoming call screen (remote
       hangup)` с тем же callId, что в `onCreateIncomingConnection:`.
  3. То же при открытом приложении.
  4. Сам фикс на стенде не воспроизвести. Нужен просроченный invite из другой комнаты,
     который пришёл через /sync без отбоя в той же пачке, пока нативный рингер звонит
     для другого звонка. JS завершает такой invite (`incoming call already ended by the
     SDK (expired invite)`), и раньше это закрывало чужой рингер.
- Измерено 2026-09-15 (UTC) без владельца на Samsung SM-A528B (Android 14), сборка `0249bf72` с
  FCM (`scratchpad/run-js-end.sh jsend1`, логи `scratchpad/runs/jsend1-*` и `hcount-gap1-*`; время
  в выдержках по часам телефона). У аккаунта теперь стоит правило hangup-пушей, поэтому к отбою
  приходят оба сигнала — `reportCallEnded` из JS и hangup-пуш; в выдержках видно, какой был первым.
  - **Шаг 2 прошёл.** Приложение свёрнуто кнопкой «Домой», процесс жив. JS закрыл рингер своего
    звонка раньше пуша:
    ```
    15:27:11.991 D/CallConnectionService: onCreateIncomingConnection: callId=1789475230860kNehyCyzUxIhf9Uz, caller=test3823818, roomId=!…
    15:27:20.518 V/Capacitor: callback: 79360735, pluginId: NativeCall, methodName: reportCallEnded, methodData: {"callId":"1789475230860kNehyCyzUxIhf9Uz"}
    15:27:20.538 D/IncomingRinger: stop callId=1789475230860kNehyCyzUxIhf9Uz
    15:27:20.538 D/IncomingCallActivity: Dismissing incoming call screen (remote hangup)
    15:27:20.540 I/CallTeardown: endCall reason=DISCONNECT callId=1789475230860kNehyCyzUxIhf9Uz …
    15:27:20.566 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
    ```
    Пуш пришёл через 28 мс и завершил уже закрытый звонок (`endCall reason=REMOTE_HANGUP`).
    Через 8 с после отбоя — `MainActivity`, `MODE_NORMAL`.
  - **Шаг 3 прошёл.** Приложение открыто на списке чатов. `reportCallEnded` с тем же callId пришёл
    за 8 мс до пуша (в `hcount-gap1` — за 15 мс), рингер и экран закрылись по этому callId:
    ```
    15:28:07.532 V/Capacitor: callback: 79360797, pluginId: NativeCall, methodName: reportCallEnded, methodData: {"callId":"1789475277944IHCsc1XemhZR1uuk"}
    15:28:07.540 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
    15:28:07.540 D/IncomingCallActivity: Dismissing incoming call screen (remote hangup)
    15:28:07.543 I/CallTeardown: endCall reason=DISCONNECT callId=1789475277944IHCsc1XemhZR1uuk …
    15:28:07.570 D/IncomingRinger: stop callId=1789475277944IHCsc1XemhZR1uuk
    ```
    Какой из двух сигналов закрыл экран здесь, по логу не разделить: оба пришли в пределах 8 мс.
  - Шаг 4 на стенде не воспроизводится (см. сам шаг).
- Статус: ☑ проверено 2026-09-15 (шаги 2–3); шаг 4 на стенде не воспроизводится

### Приложение ставит правило hangup-пушей, отбой собеседника не растит счётчик
- Коммит: `8dff0a4b`
- Почему нужен человек: тесты доказывают правило и дату его появления
  (`call-hangup-push-rule.test.ts`), подсчёт отбоев (`call-hangup-unread.test.ts`), установку
  после регистрации пушера (`push-service-hangup-rule.test.ts`) и проводку счётчика
  (`chat-store-hangup-unread-wiring.test.ts`, `chat-store-unread-and-status.test.ts`). Примет ли
  сервер правило, придёт ли hangup-пуш и совпадёт ли вычитание с серверным счётчиком, видно
  только на аппарате с настоящим сервером.
- На чём: реальный Android, сборка с FCM; годится Samsung SM-A528B ↔ веб TEST1. Правила
  аккаунта читает и меняет `scratchpad/web/push-rule.mjs` (профиль `profile-phone`, не
  открывать во время звонков), счётчик — `scratchpad/run-hangup-counter.sh`.
- Найдено 2026-09-14 и 2026-09-15. Без правила `m.call.hangup` отбой звонящего до телефона не
  доходит, и звонок при мёртвом JS звонит свои 30 с (`pr1`). С правилом пуш закрывает рингер за
  миллисекунды (`pr2`), но сервер считает отбой непрочитанным: звонок, завершённый
  собеседником, даёт +2 вместо +1 (`hcount-norule`, `hcount-rule`, `hcount-rule2`). Владелец
  выбрал: правило ставит приложение, а отбои вычитаются из счётчика Forta.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. Снять с аккаунта телефона правило, поставленное вручную (`MODE=remove`), и убедиться, что
     его нет (`MODE=show`).
  3. Установить сборку, открыть приложение и дождаться регистрации пушера.
     - **Ожидается:** в логе `[PushService] Call hangup push rule added`. `MODE=show`
       показывает `com.forta.call.hangup` в `underride`: `enabled: true`, условие
       `type = m.call.hangup`, действие `notify`.
  4. Перезапустить приложение. Строки `rule added` нет: правило уже стоит.
  5. Процесс жив, комната с TEST1 не открыта. Позвонить с веба TEST1, не отвечать, положить
     трубку на вебе.
     - **Ожидается:** рингер закрывается по `Call ended remotely (type=m.call.hangup)`,
       счётчик комнаты растёт на 1.
     - **Раньше:** с правилом без вычитания +2 (`hcount-rule2`: 7 → 9); без правила +1, но
       при мёртвом JS рингер звонил 30 с.
  6. Позвонить с веба TEST1, принять на телефоне, положить трубку на вебе. Счётчик +1, раньше
     +2 (9 → 11).
  7. Открыть комнату и вернуться в список: счётчик 0. Следующий пропущенный звонок снова даёт +1.
  8. Мёртвый JS: завершить процесс (`adb shell am kill com.forta.chat`), пропущенный звонок с
     веба TEST1, затем открыть приложение. Рингер закрыт пушем, счётчик +1.
- Остаточное:
  - Правило общее для аккаунта. Bastyon, Element и другие клиенты того же аккаунта, а также
    бейдж iOS от шлюза пушей считают каждый отбой собеседника (+1 за звонок).
  - Переключатель аккаунтов показывает серверный счётчик без вычитания.
  - Отбой, которого нет в живом таймлайне комнаты, или отправленный раньше, чем это устройство
    впервые увидело правило, остаётся в счётчике.
  - Правила кэшируются при запуске. Если правило снять с другого клиента, телефон вычитает
    отбои до перезапуска.
  - Выключенное пользователем правило приложение не включает.
- Измерено 2026-09-15 (UTC) без владельца на Samsung SM-A528B (Android 14), сборка
  `8dff0a4b` с FCM. Логи `scratchpad/runs/v2-launch-phone.log`, `v2-restart-phone.log`,
  `hcount-app1-*`; время по часам телефона.
  - **Шаг 2 прошёл.** Правило, поставленное вручную, снято: `DELETE` → 200, затем `GET` →
    404 `M_NOT_FOUND`.
  - **Шаг 3 прошёл.** Через 9 с после запуска:
    ```
    14:24:31.246 I/Capacitor/Console: [PushService] Call hangup push rule added
    ```
    `MODE=show` вернул `{"conditions":[{"kind":"event_match","key":"type","pattern":"m.call.hangup"}],"actions":["notify"],"rule_id":"com.forta.call.hangup","default":false,"enabled":true}`.
  - **Шаг 4 прошёл.** Приложение смахнуто и запущено снова. За 60 с `rule added` — 0,
    `Could not ensure` — 0, JS живой (245 строк консоли).
  - **Шаг 5 прошёл.** Процесс жив, пропущенный звонок с веба TEST1. Счётчик комнаты 11 → 12,
    строка списка и стор совпадают:
    ```
    14:27:04.907 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
    14:27:04.908 D/CallConnection: onDisconnect: 17894716102498zKEKvztoCryU5GT
    14:27:04.910 I/CallTeardown: endCall reason=DISCONNECT callId=17894716102498zKEKvztoCryU5GT …
    ```
  - **Шаг 6 прошёл.** Принятый звонок, трубку положил веб. Счётчик 12 → 13. Звонок закрыл JS
    (`onDisconnect` в 14:28:06.735), hangup-пуш пришёл через 100 мс и завершил уже закрытый
    звонок (`endCall reason=REMOTE_HANGUP`).
  - Для сравнения: на сборке `87ebfd68` с тем же правилом было +2 за звонок (`hcount-rule2`:
    7 → 9 → 11), без правила +1 (`hcount-norule`).
  - **Шаг 7 прошёл** (`scratchpad/run-hangup-counter-dead.sh hdead1`). Комната TEST1 открыта
    через CDP, счётчик 15 → 0 и после выхода 0. Пропущенный звонок дал 0 → 1, через 20 с тоже 1.
  - **Шаг 8 прошёл.** Приложение смахнуто, процесс завершён. Пропущенный звонок пришёл пушем,
    отбой закрыл рингер, и процесс завершился сам:
    ```
    14:33:31.489 D/IncomingRinger: arm callId=1789472009768PO28jeY1sXfp73dw
    14:33:44.429 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
    14:33:44.459 D/IncomingRinger: stop callId=1789472009768PO28jeY1sXfp73dw
    14:33:47.561 I/IdleProcessExit: Call over and nothing left to present — ending the process (disconnect 1789472009768PO28jeY1sXfp73dw)
    ```
    После открытия приложения счётчик 1 → 2, через 20 с тоже 2. Сервер по комнате считает 4
    непрочитанных уведомления (`/notifications`: два `m.call.invite` и два `m.call.hangup`).
    Дата правила на телефоне 11:24:31 — момент установки.
  - **Найдено: после холодного старта отбой более раннего звонка возвращается в счётчик.**
    Между `hcount-app1` (13) и `hdead1` (15) счётчик вырос на 2 за один принятый звонок из
    `hangup-other2`, начавшийся с холодного старта JS. Причина — окно таймлайна. Фильтр
    синхронизации отдаёт не больше 4 событий комнаты за ответ (`timeline.limit: 4`,
    `initialSyncLimit: 4` в `matrix-client.ts`). Если событий больше, ответ приходит с
    разрывом, и живой таймлайн начинается заново с последних четырёх. Один звонок — это
    invite, кандидаты, ответ и отбой. Отбои старше окна не видны и остаются в счётчике, пока
    комнату не прочитают.
  - **Подтверждено** (`scratchpad/run-hangup-counter-burst.sh hburst1`, 11:42–11:45 UTC).
    Приложение смахнуто, три пропущенных звонка с веба TEST1. Каждый закрыт hangup-пушем,
    процесс после каждого завершался сам. После открытия приложения счётчик 2 → 9, через 20 с
    тоже 9: +7 вместо +3, без вычитания было бы +6. `/notifications` показывает за пять звонков
    шагов 7–8 и `hburst1` 10 непрочитанных (пять `m.call.invite`, пять `m.call.hangup`). Бейдж 9:
    вычтен один отбой — последний, попавший в окно. Починка — запись «Отбои за разрывом живого
    таймлайна не остаются в счётчике».
- Статус: ☑ проверено 2026-09-15 (шаги 2–8); найденный остаток — отбои за разрывом таймлайна —
  починен и проверен в `0249bf72`
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — экран Samsung выключен через 5 с после ответа, веб положил трубку на 127-й секунде (20:17:46.77Z): телефон завершил через 0,47 с (`endCall reason=DISCONNECT` 23:17:47.235), гейт зелёный (`screenoff-logcat.txt`).

### Отбои за разрывом живого таймлайна не остаются в счётчике
- Коммит: `0249bf72`
- Почему нужен человек: тесты доказывают подсчёт отбоев из `/messages`
  (`call-hangup-unread.test.ts`), обход разрыва по страницам, кэш и ограничение параллельных
  запросов (`hangup-gap-counter.test.ts`), запрос с фильтром (`matrix-client-room-hangups.test.ts`)
  и проводку в `roomUnreadCount` (`chat-store-hangup-unread-wiring.test.ts`). Отдаёт ли сервер
  отбои по фильтру и сходится ли бейдж с серверным счётчиком после ограниченной синхронизации,
  видно только на аппарате с настоящим сервером.
- На чём: реальный Android, сборка с FCM; годится Samsung SM-A528B ↔ веб TEST1
  (`scratchpad/run-hangup-counter-burst.sh`, `scratchpad/run-hangup-counter.sh`).
- Найдено 2026-09-15 на записи «Приложение ставит правило hangup-пушей…» (`hburst1`). Три
  пропущенных звонка при мёртвом JS дали 2 → 9 вместо 2 → 5. Фильтр синхронизации держит 4
  события комнаты. После разрыва живой таймлайн начинается с последних событий, и вычитались
  только отбои в нём.
- Как работает. Сервер считает непрочитанным всё после настоящей квитанции о прочтении, даже
  если между ними есть свои события: принятый звонок с правилом давал +2 (`hcount-rule`). Если
  события квитанции нет в живом таймлайне, приложение в фоне листает `/messages` назад от
  начала таймлайна с фильтром `m.call.hangup`. Обход идёт до времени события квитанции или до
  даты правила. Отбои собеседника оттуда вычитаются вместе с видимыми, и бейдж пересчитывается,
  когда подсчёт готов. Запрос уходит только для комнаты, где в живом таймлайне есть события
  звонка. Одновременно считаются не больше трёх комнат, до 5 страниц по 50 отбоев.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`. Правило стоит (`MODE=show`). Открыть комнату TEST1 и
     вернуться в список, записать счётчик N (обычно 0).
  2. `run-hangup-counter-burst.sh <run> 3`: приложение смахнуто, три пропущенных звонка с веба
     TEST1, затем приложение открывается.
     - **Ожидается:** счётчик N → N+3 не позже чем через 20 с после открытия и дальше не
       меняется. В логе нет `[hangup-gap-counter]`, в `/notifications` 6 новых (три
       `m.call.invite`, три `m.call.hangup`).
     - **Раньше:** 2 → 9 (`hburst1`).
  3. Регресс, процесс жив: `run-hangup-counter.sh` — пропущенный звонок и принятый, по +1 за
     каждый.
  4. Открыть комнату TEST1: счётчик 0, после выхода 0.
- Остаточное:
  - Пока `/messages` не ответил, бейдж показывает отбои за разрывом (обычно доли секунды после
    синхронизации).
  - Если время события квитанции или страницу отбоев получить не удалось, неподсчитанные отбои
    остаются в счётчике, пока не сменится разрыв или квитанция.
  - Если после звонков собеседник прислал больше трёх других событий, звонка в живом таймлайне
    нет, и отбои за разрывом остаются в счётчике.
  - Больше 250 отбоев за одним разрывом вычитаются не все.
  - Другие клиенты аккаунта, бейдж iOS и переключатель аккаунтов — как в записи `8dff0a4b`.
- Измерено 2026-09-15 (UTC) без владельца на Samsung SM-A528B (Android 14), сборка `0249bf72` с
  FCM. Логи `scratchpad/runs/unread-read1-*`, `notif-after-gapfix.jsonl`.
  - **Холодный старт на остатке `hburst1`** (`scratchpad/run-unread-read.sh unread-read1`, без
    звонков и нажатий). До установки сборки бейдж TEST1 был 9 при серверных 10. Это два звонка
    шагов 7–8 и три звонка `hburst1` после квитанции: пять `m.call.invite` и пять `m.call.hangup`.
    - После запуска Matrix готов через 7 с. Счётчик в строке списка и в сторе — 5, через 20 и 40 с
      тоже 5: 10 − 5 отбоев.
    - WebView отправил два запроса `/messages` с фильтром `m.call.hangup` (141 и 244 мс) через
      3–4 с после загрузки страницы. Строк `[hangup-gap-counter]` в логе нет.
    - `/notifications` после прогона: по TEST1 пять пар invite/hangup после квитанции (11:32,
      11:33 и три в 11:43–11:44), последнее уведомление в 11:44:35, новых нет. Пары 10:48, 11:08 и
      11:29 — звонки B с третьего профиля в другой комнате (`busyring1`, `hangup-other1`,
      `hangup-other2`). Лишнего вычитания нет: бейдж равен числу непрочитанных invite.
  - **Шаг 2 прошёл** (`scratchpad/run-hangup-counter-burst.sh hburst2`, 12:14–12:17 UTC).
    Приложение смахнуто, три пропущенных звонка с веба TEST1. Каждый поднял рингер пушем и был
    закрыт hangup-пушем, процесс после каждого завершался сам. После открытия приложения счётчик
    5 → 8, через 20 и 40 с тоже 8: +3. На `8dff0a4b` те же три звонка дали +7 (`hburst1`).
    Запросов `/messages` с фильтром `m.call.hangup` после запуска — 3 (128–231 мс), все через
    3 с после загрузки страницы.
    Выдержка по часам телефона (МСК), первый звонок и холодный старт:
    ```
    15:14:40.037 D/IncomingRinger: arm callId=1789474477826ydIUZDf4MIcNInef
    15:14:49.466 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
    15:14:52.599 I/IdleProcessExit: Call over and nothing left to present — ending the process (disconnect 1789474477826ydIUZDf4MIcNInef)
    15:16:18.756 I/CallTeardown: endCall reason=COLD_START callId=null State(audioMode=0, otherCallLive=false, …)
    ```
  - **Шаг 3 прошёл** (`scratchpad/run-hangup-counter.sh hcount-gap1`, 12:17–12:20 UTC). Процесс
    жив, приложение на списке чатов. Пропущенный звонок закрыт hangup-пушем, счётчик 8 → 9.
    Принятый: у веба `connected/stable`, трубку положил веб, счётчик 9 → 10. По +1 за звонок, как
    на `8dff0a4b` (`hcount-app1`).
  - **Сверка с сервером** (`notif-after-regress.jsonl`). По TEST1 после квитанции 10
    `m.call.invite` и 10 `m.call.hangup`: пять пар до сборки, три `hburst2` и две `hcount-gap1`.
    Сервер считает 20, бейдж 10 = 20 − 10.
  - **Шаг 4 прошёл** (12:21–12:22 UTC). Комната TEST1 открыта через CDP: счётчик 10 → 0, после
    выхода 0, через 20 с тоже 0.
- Статус: ☑ проверено 2026-09-15 (шаги 2–4)

### Отбой из пуша закрывает только свой звонок
- Коммит: `239b4d77`
- Почему нужен человек: тесты доказывают правило (`RemoteHangupPolicyTest`,
  `CallTeardownPolicyTest`) и проводку (`RemoteHangupContractTest`,
  `push-service-call-signal.test.ts`). Hangup-пуш доходит до телефона, только если у
  аккаунта есть правило пушей для `m.call.hangup`: без правила этот путь недостижим
  («Аудиорежим», шаг 2). Что отбой одного звонка не глушит другой, видно только на
  аппарате с правилом.
- На чём: реальный Android, сборка с FCM, правило `m.call.hangup → notify` на тестовом
  аккаунте телефона — ставится только с согласия владельца. Годится Samsung SM-A528B ↔
  веб TEST1 и третий профиль `profile3`.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. Регресс: позвонить телефону с веба TEST1, не отвечать, положить трубку на вебе.
     - **Ожидается:** в логе `Call ended remotely (type=m.call.hangup)`, рингер и экран
       входящего закрываются сразу, уведомление звонка исчезает. Превью комнаты не
       меняется на заглушку нового сообщения, счётчик непрочитанного от отбоя не
       растёт.
  3. Отбой чужого звонка во время ринга, JS не поднят (как в `sr-dead1`): свернуть
     приложение и завершить процесс (`adb shell am kill com.forta.chat`). Позвонить
     телефону с веба TEST1 (звонок A) и не отвечать. Пока A звонит, позвонить с третьего
     профиля (звонок B): экран остаётся за A, а у третьего профиля B звонит дальше —
     отклонить его некому. Положить трубку B. При живом JS шаг не воспроизвести: JS
     отклоняет B сразу, и отбоя от третьего профиля не бывает.
     - **Ожидается:** в логе `Call ended remotely (type=m.call.hangup)` для B. Рингтон и
       экран A остаются, `IncomingRinger: stop callId=<callId A>` нет. «Принять»
       соединяет A, звук в обе стороны.
     - **Раньше:** отбой B закрыл бы рингер и экран A — пуш снимал всё, что звонит.
- Измерено 2026-09-15 (UTC) без владельца на Samsung SM-A528B (Android 14), сборка
  `87ebfd68` с FCM. Правило `m.call.hangup → notify` поставлено на аккаунт телефона вручную
  с согласия владельца (`scratchpad/web/push-rule.mjs`). Скрипты
  `scratchpad/run-hangup-other.sh hangup-other1` и `scratchpad/run-hangup-counter.sh
  hcount-rule2`, логи `scratchpad/runs/hangup-other1-*` и `hcount-rule2-*`, время по часам
  телефона.
  - **Шаг 3 — отбой B не тронул A; «Принять» не проверено.** Процесс завершён до звонков.
    Звонок A с веба TEST1 поднял рингер, звонок B с третьего профиля экран не забрал, отбой
    B пришёл пушем и закрыл только B:
    ```
    14:08:06.012 D/IncomingRinger: arm callId=1789470483721f3IWkzBFx7GQPhit
    14:08:19.112 I/FortaPush: Second call 1789470497984KoaBcezyE4B6TTyj from !… while 1789470483721f3IWkzBFx7GQPhit rings — leaving the screen to that call
    14:08:23.578 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
    14:08:23.578 W/FortaPush: hangup for 1789470497984KoaBcezyE4B6TTyj: slot holds 1789470483721f3IWkzBFx7GQPhit, leaving it
    14:08:23.589 I/CallTeardown: endCall reason=REMOTE_HANGUP callId=1789470497984KoaBcezyE4B6TTyj State(… otherCallLive=true …)
    14:08:36.013 W/IncomingRinger: no answer in 30s for 1789470483721f3IWkzBFx7GQPhit — auto-rejecting
    ```
    До 30-секундного срока A строки `IncomingRinger: stop callId=<callId A>` нет. Через 11 с
    после отбоя B экран всё ещё показывал A (`countdown="3s"`). Тап «Принять» скрипт сделал
    через 2 с после срока A: два снимка экрана подряд заняли 11 с. Соединение A и звук не
    проверены; после срока JS отклонил A как обычно (`Pre-rejected incoming call`).
  - **Шаг 2 — рингер закрыт пушем; счётчик растёт.** Процесс жив, пропущенный звонок с веба
    TEST1:
    ```
    14:10:16.758 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
    14:10:16.774 I/CallTeardown: endCall reason=DISCONNECT callId=1789470602142OmhaeIPGzk0c7Por …
    14:10:16.790 I/CallTeardown: endCall reason=REMOTE_HANGUP callId=1789470602142OmhaeIPGzk0c7Por …
    ```
    Счётчик комнаты в списке чатов (строка и стор совпадают): 7 → 9 после пропущенного, 9 → 11
    после принятого, трубку оба раза клал веб. С правилом каждый звонок даёт +2, без правила
    было +1 (`hcount-norule`): сервер считает отбой непрочитанным. Вычитание отбоев из счётчика —
    запись «Приложение ставит правило hangup-пушей, отбой собеседника не растит счётчик». Превью
    комнаты не снималось.
- Измерено 2026-09-15 (UTC) без владельца на той же Samsung, сборка `8dff0a4b` — правило
  ставит само приложение. Скрипт `scratchpad/run-hangup-other.sh hangup-other2` исправлен:
  звонок B набирается сразу, как только появился рингер A, отбой ищется в собственном логе
  прогона, а проверка экрана и тап идут по одному снимку. Логи
  `scratchpad/runs/hangup-other2-*`.
  - **Шаг 3 прошёл.** Процесс завершён до звонков:
    ```
    14:29:41.033 D/IncomingRinger: arm callId=1789471778765wb97AG91G7Z5Mt1G
    14:29:49.345 I/FortaPush: Second call 1789471788260k6MaiP85hZsKETOv from !… while 1789471778765wb97AG91G7Z5Mt1G rings — leaving the screen to that call
    14:29:53.854 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
    14:29:53.857 W/FortaPush: hangup for 1789471788260k6MaiP85hZsKETOv: slot holds 1789471778765wb97AG91G7Z5Mt1G, leaving it
    14:29:53.862 I/CallTeardown: endCall reason=REMOTE_HANGUP callId=1789471788260k6MaiP85hZsKETOv State(… otherCallLive=true …)
    14:29:59.134 D/IncomingCallActivity: Accept pressed
    14:29:59.168 D/IncomingRinger: stop callId=1789471778765wb97AG91G7Z5Mt1G
    14:29:59.168 D/CallConnection: onAnswer: callId=1789471778765wb97AG91G7Z5Mt1G, roomId=!…
    14:30:04.145 I/Capacitor/Console: [call-service] Pre-accepted incoming call, skipping ringer: 1789471778765wb97AG91G7Z5Mt1G
    14:30:05.317 D/Capacitor/Console: sendEvent of type m.call.answer in !…
    ```
    Через 5 с после отбоя B экран показывал A (`countdown="13s"`). Строка
    `IncomingRinger: stop` для A появилась только от «Принять». JS поднялся холодным стартом и
    ответил через 6 с после тапа. У веба A за звонок входящие байты выросли 3877 → 14 314,
    накопленная энергия входящего звука 1,8e-5 → 3,8e-5: звук с телефона шёл, а байт мало,
    потому что микрофон телефона тихий (DTX). Исходящих байт 128 272. Звонок закрыл отбой
    веба (`Call ended remotely` → `onDisconnect`).
  - **Шаг 2: рингер и счётчик прошли** на той же сборке (запись «Приложение ставит правило
    hangup-пушей…», шаги 5–6, `hcount-app1`). Пропущенный звонок закрыт пушем, счётчик растёт
    на 1 за звонок, отбой его не увеличивает. Превью комнаты ещё не снималось.
- Измерено 2026-09-15 (UTC) без владельца на той же Samsung, сборка `0249bf72`
  (`scratchpad/run-hangup-counter.sh hcount-gap1`, логи `scratchpad/runs/hcount-gap1-*`).
  - **Шаг 2 прошёл.** Процесс жив, приложение на списке чатов, пропущенный звонок с веба TEST1.
    Пуш закрыл звонок за 5 мс:
    ```
    15:18:07.807 D/FortaPush: Call ended remotely (type=m.call.hangup), tearing down incoming UI
    15:18:07.810 D/CallConnection: onDisconnect: 1789474672921blKIBIWbxua1ckhQ
    15:18:07.812 I/CallTeardown: endCall reason=DISCONNECT callId=1789474672921blKIBIWbxua1ckhQ …
    ```
    Строка TEST1 в списке чатов после звонка — «📞 Голосовой звонок», счётчик 8 → 9. В сторе
    последнее сообщение — запись звонка (`isCall: true`), заглушки нового сообщения на экране нет.
    Через 3 минуты после звонка активных уведомлений Forta нет (`dumpsys notification`); что
    уведомление снялось в момент отбоя, отдельно не снималось.
- Статус: ☑ проверено 2026-09-15 (шаги 2–3)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — экран Samsung выключен через 5 с после ответа, веб положил трубку на 127-й секунде (20:17:46.77Z): телефон завершил через 0,47 с (`endCall reason=DISCONNECT` 23:17:47.235), гейт зелёный (`screenoff-logcat.txt`).

### Превью задней камеры на нативном экране звонка не зеркалится
- Коммит: `2612eaee`
- Почему нужен человек: контракт-тест доказывает только одно. Зеркало превью
  ставит менеджер по камере, которая сейчас открыта: при старте камеры, при
  привязке окошка и после переключения. Как превью выглядит, видно только на
  аппарате с настоящими объективами.
- На чём: реальный Android; годится Samsung SM-A528B ↔ веб TEST1
  (`scratchpad/run-rear-camera.sh`).
- Найдено 2026-09-12 на шаге 2 записи «Тыловая камера не зеркалится»
  (`rearcam3`): на нативном экране звонка превью задней камеры было зеркальным.
  - `CallActivity.initVideoRenderers` один раз ставил
    `localVideoView.setMirror(true)`, а `switchCamera()` зеркало не трогал.
  - Собеседник получал незеркальную картинку с обеих камер.
- Шаги:
  1. Видеозвонок с телефона вебу; в окошке своего видео фронтальная камера.
     **Ожидается:** превью зеркальное — поднятая правая рука в окошке справа,
     как в зеркале.
  2. Переключить на заднюю камеру и навести на текст.
     - **Ожидается:** в окошке текст читается нормально, в логе
       `Camera switched, front: false`.
     - **Раньше:** текст задом наперёд.
  3. Переключить обратно на фронтальную — превью снова зеркальное.
  4. У веба картинка с обеих камер незеркальная, текст читается: зеркалится
     только превью.
  5. Завершить звонок на задней камере и позвонить снова. Звонок начинается с
     фронтальной, превью зеркальное.
- Измерено 2026-09-14 (UTC) на Samsung SM-A528B (Android 14), сборка `044f25f5` с
  FCM, те же прогоны `rearcold2` и `rearwarm2` (`scratchpad/run-rear-camera.sh`).
  Камера переключалась через `NativeWebRTC.switchCamera` — тот же `switchCamera()`
  менеджера, что у кнопки. Владелец держал перед камерой обложку книги с крупным
  текстом; кадры остаются локально.
  - Шаг 1 прошёл: на фронтальной камере текст в окошке зеркальный — владелец.
  - **Шаг 2 прошёл** в обоих прогонах: `Camera switched, front: false`, текст в
    окошке читается нормально — владелец и снимки экрана `back-phone.png`.
  - Шаг 3 прошёл: после `Camera switched, front: true` превью снова зеркальное
    (снимок `rearwarm2-shots/front2-phone.png`).
  - Шаг 4 прошёл: у веба кадры с фронтальной и задней камеры незеркальные, текст
    читается (`rearcold2-shots/front-frame.png`, `back-frame.png`).
  - Шаг 5 не проверялся: оба звонка завершились на фронтальной камере.
- Измерено 2026-09-15 (UTC), тот же аппарат и сборка, без владельца
  (`scratchpad/run-rear-redial.sh`, логи `scratchpad/runs/rearredial1-*`).
  - **Шаг 5, камера — прошло.** Видеозвонок вебу, переключение на заднюю, отбой на
    задней кнопкой в JS. Через 26 с второй видеозвонок снова начался с
    фронтальной:
    ```
    01:40:29.429 D/NativeWebRTCManager: Local video started with camera: 1 (peerId=, pcs=0)
    01:40:39.198 D/NativeWebRTCManager: Camera switched, front: false
    01:40:45.285 D/CallConnection: onDisconnect: 1789425628227lDiYdBwm0HNdae93
    01:41:37.515 D/NativeWebRTCManager: Local video started with camera: 1 (peerId=, pcs=0)
    ```
    Камера 1 на этом аппарате — `CAMERA_FACING_FRONT` (`CameraManagerGlobal`).
  - Шаг 5, зеркало превью — не проверено: менеджер не пишет зеркало в лог, снимок
    экрана не делали. Нужен взгляд на окошко во втором звонке.
  - Попутно: второй звонок открыл экран через 23 с после `CallActivity created`, в
    первом — через 0,5 с. Держала система, не приложение: в эти секунды
    `system_server` писал `Slow dispatch took 30084ms android.bg` и `Long monitor
    contention … ProxyManager.updateTimeoutsIfNeeded`. После паузы звонок ушёл
    через 0,8 с.
- Измерено 2026-09-15 (UTC) с владельцем, тот же аппарат и сборка, AirPods в кейсе
  (`scratchpad/run-rear-redial.sh`, логи `scratchpad/runs/rearmirror1-*`).
  - **Шаг 5 прошёл целиком.** Первый видеозвонок скрипт переключил на заднюю камеру и
    завершил на ней; второй через 24,5 с снова начался с фронтальной:
    ```
    03:21:08.549 D/NativeWebRTCManager: Local video started with camera: 1 (peerId=, pcs=0)
    03:21:18.298 D/NativeWebRTCManager: Camera switched, front: false
    03:21:23.349 D/CallConnection: onDisconnect: 1789431667571ruM74sa7i1ZQDsVp
    03:21:47.874 D/NativeWebRTCManager: Local video started with camera: 1 (peerId=, pcs=0)
    ```
    Во втором звонке владелец смотрел на окошко своего видео и выбрал ответ «лицо,
    поднятая правая рука справа, как в зеркале» — превью фронтальной камеры зеркальное.
- Статус: ☑ шаги 1–4 проверены 2026-09-14, шаг 5 — 2026-09-15
- Статус: ◐ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — исходящий видеозвонок Samsung → веб, кнопка «Камера» (`btn_flip`): `CameraCapturer: switchCamera done`, `Camera switched, front: false`, звонок продолжился, веб за 42 с принял 8,2 МБ видео (`flip-web.jsonl`). Зеркальность тыльного превью по картинке не оценить: телефон лежит экраном вверх, тыльная камера видит стол, превью чёрное (`flip-front2.png`). Правило зеркала покрыто тестом `SelfViewMirror`.

### Звонок, принятый без JS, не висит ACTIVE бесконечно
- Коммит: `b10bc69f`
- Почему нужен человек: тесты доказывают правило (`StaleCallPolicyTest`) и
  проводку (`AnswerAdoptionContractTest`). Ответ, который JS не подхватил за
  90 с, отпускается через `onDisconnect`; сообщение JS о соединении снимает
  таймер; при возврате в приложение то же правило проверяется ещё раз. Что
  Telecom действительно завершает такой звонок, отпускает аудиорежим и
  следующий звонок звонит, видно только на аппарате с гарнитурой.
- На чём: реальный Android с Bluetooth-гарнитурой; годится Samsung SM-A528B с
  AirPods Pro 2 ↔ веб TEST1, сборка с FCM (`scratchpad/run-stage3-orphan.sh`).
- Найдено 2026-09-13 при проверке «Освобождение осиротевшего слота не рвёт
  звонок, который сняли параллельно» (`orphan3a`).
  - Звонок A смахнули во время звонка. `releaseOnTaskRemoved` оставляет
    звонящее соединение таймауту ринга, и оно звенело в AirPods.
  - Нажатие на ножку приняло его без JS (`BT - answering call`). `onAnswer` снял
    таймаут ринга, других таймеров у соединения не было.
  - Отбой веба до телефона не дошёл, холодный старт соединение не тронул
    (`COLD_START … otherCallLive=true … actions=[]`). Звонок висел ACTIVE до
    `am force-stop` через 6 минут, следующий входящий получил «занято».
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. Позвонить с веба, не отвечать, смахнуть приложение во время звонка. Пока
     звенит в гарнитуре, принять нажатием на ножку. Приложение не открывать,
     веб кладёт трубку.
     - **Ожидается:** через ~90 с после `onAnswer` в логе
       `Answered call was never picked up by JS — releasing <callId>`, затем
       `onDisconnect`. В `adb shell dumpsys telecom | grep 'Call id=TC@'` нет
       звонка в `state=ACTIVE`, режим звука — `MODE_NORMAL`.
     - **Раньше:** звонок висел `state=ACTIVE` до `am force-stop`, режим
       `MODE_IN_COMMUNICATION`.
  3. После освобождения позвонить с веба ещё раз — телефон звонит, в логе нет
     `reporting busy`.
  4. То же, что шаг 2, но открыть приложение сразу после нажатия на ножку.
     Соединение отпускается тем же сроком: JS не находит звонок, веб уже
     положил трубку. Звонок, пришедший раньше этого срока, получает «занято».
  5. Регресс холодного старта из пуша: убить процесс (`am kill com.forta.chat`),
     позвонить с веба, принять на экране входящего до загрузки приложения и
     разговаривать больше 2 минут. Звонок не рвётся, в логе нет
     `never picked up by JS`.
  6. Регресс при открытом приложении: принять входящий нажатием на ножку и
     разговаривать больше 2 минут — звонок не рвётся.
- Измерено 2026-09-15 (UTC) с владельцем на Samsung SM-A528B (Android 14), сборка
  `044f25f5` с FCM, AirPods Pro 2 (`scratchpad/run-headset-orphan.sh`, логи
  `scratchpad/runs/ho-{release2,reopen1,talkcold1,talkopen2}-*`, время по часам
  телефона).
  - **Шаги 2–3 прошли** (`ho-release2`). Скрипт смахнул приложение во время звонка,
    владелец принял звонок нажатием на ножку, приложение не открывали, веб положил
    трубку через 10 с:
    ```
    03:57:47.972 I/BluetoothInCallService: BT - answering call(false)
    03:57:47.988 D/CallConnection: onAnswer: callId=1789433849914nzJ1eGcjfMn5Z7y9, roomId=!…
    03:59:17.992 W/CallConnection: Answered call was never picked up by JS — releasing 1789433849914nzJ1eGcjfMn5Z7y9
    03:59:17.993 D/CallConnection: onDisconnect: 1789433849914nzJ1eGcjfMn5Z7y9
    03:59:21.033 I/IdleProcessExit: Call over and nothing left to present — ending the process (disconnect 1789433849914nzJ1eGcjfMn5Z7y9)
    03:59:42.911 D/IncomingRinger: arm callId=1789433981221smT8nO91pGA1FYfL
    ```
    Звонок отпущен через 90,0 с после `onAnswer`, затем в Telecom нет живых звонков,
    режим `MODE_NORMAL`. Перезвон поднял новый процесс пушем и зазвонил, `reporting
    busy` нет. Владелец: после нажатия в наушниках, похоже, тишина; второй звонок
    звонил.
  - Первая попытка (`ho-release1`) не в счёт: скрипт считал строки в кольцевом буфере
    `adb logcat -d`, старая строка `arm` вытеснилась, и он сбросил звонящий звонок как
    незазвонивший. Теперь скрипт считает по своему файлу лога.
  - **Шаг 4 прошёл** (`ho-reopen1`, подробности — в записи «Отложенный ответ на один
    звонок не принимает следующий из той же комнаты»). Приложение открыто сразу после
    нажатия, JS ждал звонок до `Timed out waiting for matrixCall`. Соединение отпущено
    тем же сроком — `04:06:10.681 W/CallConnection: Answered call was never picked up by
    JS — releasing 17894342616195kOdJDHdVurwedgx`, через 90,0 с после `onAnswer`
    в 04:04:40.680. Звонок B в 04:05:03 получил «занято». Строка освобождения — из
    параллельного потока `scratchpad/runs/rearwarm1-phone.log`: лог `ho-reopen1`
    закончился в 04:05:45.
  - **Шаг 5 прошёл** (`ho-talkcold1`, строки — в той же записи): процесс поднят пушем,
    «Принять» до загрузки JS, `reportCallConnected` через 8,5 с после `onAnswer`,
    2,5 минуты разговора без `never picked up by JS`, отбой веба — `onDisconnect`
    в 04:13:04.406.
  - **Шаг 6 прошёл** (`ho-talkopen2`): приложение открыто, ответ ножкой, JS подхватил
    звонок через 0,3 с, 2,5 минуты разговора без `never picked up by JS`; владелец
    слышал звук до конца:
    ```
    03:48:56.385 I/BluetoothInCallService: BT - answering call(false)
    03:48:56.409 D/CallConnection: onAnswer: callId=1789433316759339IPRcYQc8yeL5A, roomId=!…
    03:48:56.725 I/Capacitor/Console: [NativeCallBridge] matrixCall ready, answering (matchById=true, matchByRoom=false): 1789433316759339IPRcYQc8yeL5A
    03:48:59.417 V/Capacitor: … methodName: reportCallConnected, methodData: {"callId":"1789433316759339IPRcYQc8yeL5A"}
    03:51:39.305 D/CallConnection: onDisconnect: 1789433316759339IPRcYQc8yeL5A
    ```
  - Попутно в `ho-talkopen2`: один звонок зарегистрирован в Telecom дважды — пушем и
    через 0,1 с из JS (`reportIncomingCall` в 03:48:38.162). Вторую регистрацию (`TC@69`)
    отклонил сервис звонков приложения (`Reason: (duplicate-incoming)`), звонок `TC@68`
    звонил дальше.
- Статус: ☑ шаги 2–6 проверены 2026-09-15
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — процесс убит (`am kill`, приложение в фоне), звонок с веба: пуш поднял процесс, рингер, ответ, соединение за 17,2 с, гейт зелёный (`coldpush-web.jsonl`). Первая попытка (20:37) не прозвонила: FCM на слабом Wi-Fi стенда (RSSI −79) доставил пуш через 2 мин 46 с — сеть, не приложение.

### Процесс со смахнутым звонком не съедает следующий push-звонок
- Коммит: `33868ae2`
- Почему нужен человек: тесты доказывают правило (`IdleProcessExitPolicyTest`)
  и проводку (`IdleProcessExitContractTest`). Когда звонок закончился, процесс
  проверяет себя через 3 с. Если у приложения нет задачи с активити, соединения
  Telecom, звонящего рингера, запущенных сервисов и push-звонка за последние
  10 с, он сбрасывает
  SharedPreferences на диск и завершается. Что отложенное системой убийство
  уходит вместе с процессом и следующий push-звонок звонит, видно только на
  аппарате с FCM.
- На чём: Samsung SM-A528B ↔ веб TEST1, сборка с FCM, экран разблокирован;
  скрипты `scratchpad/run-push-hangup.sh` и `scratchpad/run-push-kill-repro.sh`.
- Найдено 2026-09-10 в шаге 6 записи «Перезвон сразу после звонка доходит и
  звонит» (`push-hangup2-*` → `kill-repro1-*`).
  - Рингер push-звонка смахнули из «недавних», пока Telecom держал звонок.
    Убить процесс сразу система не может и откладывает убийство (`remove
    task`). В Android 14 эту отметку ничего не снимает: она срабатывает при
    следующей смене группы планирования процесса.
  - В `kill-repro1` это был `startActivity` рингера следующего push-звонка:
    `Killing 25771 … remove task` в ту же миллисекунду, через 11 мс после
    `Call invite:`. До Telecom и рингера дело не дошло, звонок не зазвонил.
  - Эксперимент с `excludeFromRecents` пропущен: `RecentTasks.isInVisibleRange`
    в Android 14 оставляет в «недавних» самую свежую задачу, даже исключённую,
    так что рингер на экране по-прежнему можно смахнуть.
- Шаги:
  1. `run-push-hangup.sh ph1`: звонок приходит пушем в мёртвый процесс, рингер
     смахивают во время звонка, веб кладёт трубку.
     - **Ожидается:** через ~3 с после `Ring timeout` в логе `IdleProcessExit:
       Call over and nothing left to present — ending the process (reject
       <callId>)`, затем система пишет о смерти процесса; `adb shell pidof
       com.forta.chat` пуст.
     - **Раньше:** процесс оставался жить без интерфейса.
  2. Сразу после — `run-push-kill-repro.sh kr1`.
     - **Ожидается:** `leftover process: ''`, для callId нового звонка
       `onCreateIncoming=1 arm=1`, телефон звонит.
     - **Раньше:** `Killing … remove task` через 3–14 мс после `Call invite:`,
       звонок не звонил.
  3. Перезвон в окне проверки: повторить шаг 1, но веб звонит снова через 1–2 с
     после `Ring timeout`. **Ожидается:** в логе `staying after reject …` с
     `hasConnection=true` или `recentCallPush=true`, `ending the process` нет,
     телефон звонит.
  4. Регресс, приложение открыто: позвонить с веба, ответить, положить трубку.
     **Ожидается:** в логе `staying after disconnect … uiTaskRunning=true`,
     процесс тот же, приложение не перезагружается.
  5. Регресс, приложение свёрнуто кнопкой Home (не смахнуто): позвонить,
     отклонить на рингере. **Ожидается:** процесс тот же (`uiTaskRunning=true`),
     при открытии приложение не грузится заново.
  6. Регресс меток: убить процесс (`am kill com.forta.chat`), позвонить, нажать
     «Отклонить» на рингере. **Ожидается:** в логе телефона `Pre-rejected
     incoming call` с callId этого звонка, веб получает отказ, `ending the
     process` не раньше этой строки.
  7. Ответ гарнитурой без JS (шаг 2 записи «Звонок, принятый без JS, не висит
     ACTIVE бесконечно»). **Ожидается:** через ~3 с после `Answered call was
     never picked up by JS — releasing` в логе `ending the process`, следующий
     звонок звонит.
- Остаточный риск:
  - Процесс, поднятый пушем, теперь завершается после каждого звонка, у
    которого не осталось интерфейса. Следующий пуш запускает процесс заново —
    это обычный холодный путь push-звонка.
  - Обработанный push-звонок держит процесс 10 с, пока Telecom создаёт
    соединение. Пуш, чей приёмник уже сработал, а сервис FCM ещё не запущен,
    в проверку не попадает: если завершение придётся ровно на эти
    миллисекунды, звонок потеряется.
  - Если Telecom не принял соединение и рингер не поднялся, проверку ничто не
    запускает: помеченный системой процесс может остаться.
- Измерено 2026-09-14 (UTC) на Samsung SM-A528B (Android 14), сборка `044f25f5` с
  FCM, звонящий — веб `test23438111`. Логи
  `scratchpad/runs/{ph2,pr1,kr2,idle4,idle5,idle6}-*`, время по часам телефона.
  - **Шаг 1 прошёл** дважды (`ph2`, `pr1`). Приложение смахнуто до звонка, звонок
    поднял процесс пушем, рингер смахнут во время звонка, веб положил трубку
    (`ph2`):
    ```
    20:16:37.551 I/ActivityManager: Start proc 11223:com.forta.chat/u0a294 for broadcast {com.forta.chat/com.google.firebase.iid.FirebaseInstanceIdReceiver}
    20:16:37.966 I/FortaPush: Call invite: callId=1789406196233i3LD2lHHvmFEt5l1, …
    20:17:23.118 W/CallConnection: Ring timeout — no answer or decline reached us, rejecting 1789406196233i3LD2lHHvmFEt5l1
    20:17:23.146 I/CallTeardown: endCall reason=REJECT callId=1789406196233i3LD2lHHvmFEt5l1 State(…)
    20:17:26.220 I/IdleProcessExit: Call over and nothing left to present — ending the process (reject 1789406196233i3LD2lHHvmFEt5l1)
    20:17:26.272 I/ActivityManager: Process com.forta.chat (pid 11223) has died: cch+5 CEM (178,1603)
    ```
    В конце `pidof` пуст, `MODE_NORMAL`. В `pr1` так же: `ending the process`
    через 3,1 с после `endCall`.
  - **Шаг 2 прошёл** (`kr2`, сразу после `ph2`): `leftover process: ''`, звонок
    поднял новый процесс 11645, для его callId `onCreateIncoming=1 arm=1
    started-activity=1`, убийств `remove task` нет — телефон зазвонил.
  - Шаг 3 не проверялся.
  - Шаг 4 проверен в варианте со свёрнутым кнопкой Home приложением, а не
    открытым (`idle4`): ответ на рингере, отбой, затем `staying after call
    service destroyed (attempt 0): Snapshot(uiTaskRunning=true,
    hasConnection=false, …)`, процесс 11645 до и после звонка. В строке стоит
    причина последнего из событий, запустивших проверку.
  - **Шаг 5 прошёл** (`idle5`): Home, «Отклонить» на рингере — `endCall
    reason=REJECT`, `staying after call service destroyed … uiTaskRunning=true`,
    процесс тот же.
  - **Шаг 6 прошёл** (`idle6`); процесс убит смахиванием, а не `am kill`:
    ```
    20:23:49.165 I/ActivityManager: Killing 11645:com.forta.chat/u0a294 (adj 900): remove task
    20:24:08.708 I/ActivityManager: Start proc 13840:com.forta.chat/u0a294 for broadcast {com.forta.chat/com.google.firebase.iid.FirebaseInstanceIdReceiver}
    20:24:19.636 D/CallConnection: onReject: callId=1789406647752ePOjTWa13FWAhANT, roomId=!…
    20:24:22.663 D/IdleProcessExit: staying after reject 1789406647752ePOjTWa13FWAhANT (attempt 0): Snapshot(uiTaskRunning=true, …)
    20:24:24.334 I/Capacitor/Console: [call-service] Pre-rejected incoming call, calling reject(): 1789406647752ePOjTWa13FWAhANT
    ```
    Дальше `sendEvent of type m.call.reject`, сервер ответил, у веба соединение
    закрыто. Процесс не завершался: «Отклонить» поднимает `MainActivity`, задача
    жива.
  - Шаг 7 не проверялся — нужны AirPods.
  - Попутно: после автоотклонения по 30-секундному сроку рингер тоже поднимает
    `MainActivity`, и процесс законно остаётся — приложение само появляется на
    экране после пропущенного push-звонка. Так было и до починки.
- Измерено 2026-09-15 (UTC), тот же аппарат и сборка, без владельца. Логи
  `scratchpad/runs/idle-redial{1,2}-*` (`scratchpad/run-idle-redial.sh`): первым
  звонит веб TEST1 и кладёт трубку через 25 с, перезванивает веб `test23438111`.
  - **Шаг 3 прошёл** (`idle-redial2`). Приложение смахнуто, звонок A поднял
    процесс пушем, рингер смахнут во время звонка. Перезвон B пришёл через 0,8 с
    после `Ring timeout`, внутри трёхсекундного окна проверки:
    ```
    01:43:52.836 W/CallConnection: Ring timeout — no answer or decline reached us, rejecting 1789425786001ICmpTJAxvkiHrXuV
    01:43:53.636 I/FortaPush: Call invite: callId=1789425832559rlC6hjWlpoHMvgni, …
    01:43:53.677 D/CallConnectionService: onCreateIncomingConnection: callId=1789425832559rlC6hjWlpoHMvgni, caller=test23438111, roomId=!…
    01:43:53.902 D/IncomingRinger: arm callId=1789425832559rlC6hjWlpoHMvgni
    01:43:55.878 D/IdleProcessExit: staying after reject 1789425786001ICmpTJAxvkiHrXuV (attempt 0): Snapshot(uiTaskRunning=true, hasConnection=true, ringerArmed=true, busyServices=0, recentCallPush=true)
    ```
    `ending the process` нет, процесс 19703 тот же до конца прогона, B звонил до
    30-секундного срока рингера.
  - Первая попытка (`idle-redial1`) окно не задела: перезвон запускался через 1 с
    после `Ring timeout`, а веб тратит ~3,5 с от команды до пуша. Процесс успел
    завершиться (`ending the process` через 3,1 с после `Ring timeout`), пуш B
    поднял новый процесс, и B всё равно зазвонил (`onCreateIncoming=1 arm=1`).
    Во второй попытке перезвон запускался через 43 с после `onCreateIncoming` A:
    `Ring timeout` наступает через 45 с.
  - Попутно в `idle-redial1`: во время звонка B на телефоне нажали кнопки питания
    и громкости. Дважды `silence callId=… (deadline kept)`: звонок затих и
    закрылся по своему 30-секундному сроку.
- Измерено 2026-09-15 (UTC) с владельцем, тот же аппарат и сборка, AirPods Pro 2
  (`scratchpad/run-headset-orphan.sh`, логи `scratchpad/runs/ho-release2-*` и
  `ho-talkopen2-*`).
  - **Шаг 7 прошёл** (`ho-release2`, подробности — в записи «Звонок, принятый без JS,
    не висит ACTIVE бесконечно»). Через 3,0 с после освобождения звонка процесс
    завершился сам, следующий звонок поднял новый процесс и зазвонил:
    ```
    03:59:17.992 W/CallConnection: Answered call was never picked up by JS — releasing 1789433849914nzJ1eGcjfMn5Z7y9
    03:59:21.033 I/IdleProcessExit: Call over and nothing left to present — ending the process (disconnect 1789433849914nzJ1eGcjfMn5Z7y9)
    03:59:21.141 I/ActivityManager: Process com.forta.chat (pid 19703) has died: cch+15 CEM (278,1870)
    03:59:42.092 I/ActivityManager: Start proc 26802:com.forta.chat/u0a294 for broadcast {com.forta.chat/com.google.firebase.iid.FirebaseInstanceIdReceiver}
    03:59:42.911 D/IncomingRinger: arm callId=1789433981221smT8nO91pGA1FYfL
    ```
  - **Шаг 4 прошёл** с открытым приложением (`ho-talkopen2`): звонок принят ножкой, веб
    положил трубку — `03:51:43.731 D/IdleProcessExit: staying after call service
    destroyed (attempt 0): Snapshot(uiTaskRunning=true, hasConnection=false, …)`,
    процесс 19703 до и после звонка. В строке причина последнего триггера: сервис
    звонка остановился примерно через 1,4 с после `onDisconnect` и перезапустил
    3-секундную проверку. Строка из шага дословно есть в `ho-reopen1` (приложение
    открыто, соединение отпущено страховкой): `04:06:13.697 D/IdleProcessExit: staying
    after disconnect 17894342616195kOdJDHdVurwedgx (attempt 0):
    Snapshot(uiTaskRunning=true, …)`.
- Статус: ☑ шаги 1–7 проверены (1, 2, 5, 6 — 2026-09-14; 3, 4, 7 — 2026-09-15)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — процесс убит (`am kill`, приложение в фоне), звонок с веба: пуш поднял процесс, рингер, ответ, соединение за 17,2 с, гейт зелёный (`coldpush-web.jsonl`). Первая попытка (20:37) не прозвонила: FCM на слабом Wi-Fi стенда (RSSI −79) доставил пуш через 2 мин 46 с — сеть, не приложение.

### Второй звонок из другой комнаты не забирает экран у звонящего
- Коммит: `27541373`
- Почему нужен человек: тесты доказывают правило (`SecondRingPolicyTest`) и
  проводку (`SecondRingContractTest`). Пока рингер звонит для звонка из другой
  комнаты, пуш второго звонка только передаётся в JS: без уведомления, без
  экрана входящего и без регистрации в Telecom. Что экран остаётся у первого
  звонка и «Принять» соединяет с ним, видно только на аппарате с тремя
  аккаунтами.
- На чём: Samsung SM-A528B, веб TEST1 (A) и веб `test23438111` (B), сборка с
  FCM, `scratchpad/run-rebind.sh`.
- Найдено 2026-09-10 в шаге 4 записи «Второй звонок перерисовывает экран
  входящего» (`rebind2`). JS отклонил B через 4 мс (`hasLiveCall` считает живым
  и звонящий A), а пуш через 250 мс перерисовал рингер на B. Telecom не принял
  B, пока A в RINGING, «Принять» никого не соединило бы, и 30-секундный таймер
  A закрыл экран с B через 11 с.
- Решение: звонящий звонок оставляет экран себе, второму звонку JS отказывает,
  как и раньше. Повторный звонок из той же комнаты по-прежнему перерисовывает
  экран: hangup-пуш сюда не приходит, и с убитым JS старый рингер иначе прятал
  бы новый звонок до своего срока.
- Шаги:
  1. `run-rebind.sh rb3`: звонит A, через 8 с после рингера A звонит B.
     - **Ожидается:** в логе `Second call <B> from <комната B> while <A> rings —
       leaving the screen to that call`, строки `onNewIntent: second call` нет,
       на экране по-прежнему `test3823818`, отсчёт не сброшен.
     - **Раньше:** экран перерисовывался на B.
  2. В том же прогоне нажать «Принять» до 30-й секунды A. **Ожидается:**
     соединение с A, звук в обе стороны; веб B получил отказ.
  3. Повторный звонок: A звонит, веб A кладёт трубку и сразу звонит снова (до
     10 с). **Ожидается:** телефон звонит для нового звонка, «Принять»
     соединяет.
  4. С убитым JS (нужен выданный full-screen intent): `am kill com.forta.chat`,
     A звонит пушем, затем B. **Ожидается:** рингер остаётся у A, в логе строка
     из шага 1.
- Остаточный риск:
  - Второй живой звонок из той же комнаты (групповая комната) перерисовывает
    экран, как раньше.
  - Если Telecom не принял звонящий звонок, его комната неизвестна — экран
    перерисовывается, как раньше.
  - С убитым JS отказать второму звонку некому: у звонящего B звонит до своего
    срока.
- Перепроверено 2026-09-15 (01:15–01:22 по часам телефона) на Samsung SM-A528B
  (Android 14), сборка `044f25f5` с FCM. A — веб TEST1 (`test3823818`), B — веб
  третьего аккаунта (`test23438111`). Скрипты `scratchpad/run-second-ring.sh`
  (режимы open и dead) и `scratchpad/run-same-room-redial.sh`, логи
  `scratchpad/runs/sr-open1-*`, `srr1-*`, `sr-dead1-*`.
  - Шаг 1 прошёл (`sr-open1`, приложение открыто):
    ```
    01:16:28.317 I/FortaPush: Second call 1789424187105Y0LS530b1JSbcB9o from <комната B> while 1789424165800hTf3W6AjlGPoURgm rings — leaving the screen to that call
    01:16:28.360 E/CallConnectionService: onCreateIncomingConnectionFailed
    01:16:28.390 I/Capacitor/Console: [call-service] handleIncomingCall: already in call, rejecting
    ```
    Строки `onNewIntent: second call` нет. Экран до конца показывал
    `test3823818` с отсчётом A. Веб B получил отказ: его соединение закрылось
    через 2 с.
  - Шаг 2 в `sr-open1` не проверен из-за стенда. Скрипт заметил рингер A, когда
    до срока оставалась 21 с, и дошёл до «Принять» уже после 30-секундного
    срока A (`no answer in 30s … auto-rejecting`). Тайминг скрипта исправлен.
  - Шаг 3 прошёл (`srr1`). TEST1 отменил звонок через 10 с и перезвонил через
    3 с. Новый звонок получил свой рингер (`arm callId=1789424332005…`, на
    экране отсчёт 27 с). «Принять» ответило на него: `onAnswer` для нового
    звонка — 1, для первого — 0. У веба второе соединение `connected/stable`.
  - Шаг 4 прошёл (`sr-dead1`): приложение смахнуто, процесса нет, оба звонка
    пришли пушем.
    ```
    01:20:51.129 D/IncomingRinger: arm callId=17894244491805a2cR4zQRNNSaFAg
    01:21:03.669 I/FortaPush: Second call 17894244626355bLrpJq0xD0QsV4Z from <комната B> while 17894244491805a2cR4zQRNNSaFAg rings — leaving the screen to that call
    01:21:15.235 D/CallConnection: onAnswer: callId=17894244491805a2cR4zQRNNSaFAg, …
    01:21:15.238 W/CallConnection: onAnswer: JS listener not wired, queued for replay
    ```
    Рингер остался у A: при нажатии «Принять» на экране был `test3823818` с
    отсчётом 7 с. «Принять» соединило A, у веба A `connected/stable`.
  - В `sr-dead1` веб B так и не получил отказ, хотя JS поднялся через 5 с после
    ответа и обработал оба приглашения (`handleIncomingCall` для B и для A).
    Звонок B висел без ответа до конца окна скрипта (60 с) — это остаточный
    риск, описанный выше.
  - **Шаг 2 прошёл** (`sr-audio1`, 01:46–01:48, `scratchpad/run-second-ring-audio.sh`).
    Приложение открыто. A звонит с веба и снимает статистику звука; B звонит, когда
    у A на экране остаётся ~24 с.
    ```
    01:47:05.324 I/FortaPush: Second call 1789426024284Kcqh6YV2zvSJLx8t from <комната B> while 1789426014383vot1YMawURVWKPzf rings — leaving the screen to that call
    01:47:05.355 E/CallConnectionService: onCreateIncomingConnectionFailed
    01:47:05.360 I/Capacitor/Console: [call-service] handleIncomingCall: already in call, rejecting
    01:47:13.612 D/CallConnection: onAnswer: callId=1789426014383vot1YMawURVWKPzf, …
    01:47:13.918 I/Capacitor/Console: [NativeCallBridge] matrixCall ready, answering (matchById=true, matchByRoom=false): 1789426014383vot1YMawURVWKPzf
    01:47:15.940 D/Capacitor/Console: sendEvent of type m.call.answer in <комната A> …
    ```
    - При нажатии «Принять» на экране `test3823818` с отсчётом 13 с, строк
      `onNewIntent: second call` нет.
    - Звук у веба A через 8 и 16 с после ответа: `inEnergy` 0,034 → 0,119,
      получено 10,7 → 25,0 кБ, отправлено 15,0 → 40,3 кБ.
    - Веб B получил отказ: его соединение `closed/closed`. Через 20 с после обоих
      звонков `MODE_NORMAL`.
    - Энергию на стороне телефона из logcat не снять (см. «Микрофон отпускается
      после исходящего звонка без ответа»). Поэтому «звук в обе стороны»
      подтверждён со стороны веба: байты идут в обе стороны, энергия — от телефона
      к вебу.
- Статус: ☑ шаги 1–4 проверены 2026-09-15 на Samsung SM-A528B, сборка `044f25f5`
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — во время разговора веб TEST1 ↔ Samsung TEST2 позвонил TEST3 (дев-сборка, комната `!eoAhqQOIRYibcOJofP`): у TEST3 `connecting` → `ended` за 1 с (занято), первый разговор дожил до отбоя веба на 62-й секунде, экран входящего не появлялся, Telecom после — пуст, MODE_NORMAL (`second-t3.log`, `second-web.jsonl`).

### Микрофон отпускается после исходящего звонка без ответа
- Коммит: `77402000`
- Почему нужен человек: запись держит нативный модуль звука libwebrtc
  (`WebRtcAudioRecordExternal`), а не WebView. Контракт-тест доказывает только
  порядок вызовов: запись выключается перед `close()` последнего соединения и
  включается снова для каждого нового. Что `setAudioRecording(false)` в самом
  деле останавливает `AudioRecord` у соединения в HAVE_LOCAL_OFFER и что
  следующий звонок не уходит без звука, видно только на аппарате.
- На чём: реальный Android; годится Samsung SM-A528B ↔ веб TEST1
  (`scratchpad/run-mic-leak.sh`, `scratchpad/run-mic-scope.sh`).
- Найдено 2026-09-11 при проверке «Микрофон освобождается после смахивания».
  Исходящий звонок, на который не ответили, оставлял запись включённой в каждом
  прогоне (`micleak1`, `micscope1`, `micscope2`): `RECORD_AUDIO` — `(running)`,
  у pid приложения активная входная дорожка `VOICE_COMMUNICATION` в
  `dumpsys media.audio_flinger`, индикатор микрофона горел без звонка, пока
  приложение не смахнули. В логе `startRecording` сразу после HAVE_LOCAL_OFFER
  и ни одного `stopRecording`. Соединение, дошедшее до STABLE, останавливало
  запись внутри `close()` (`micscope3`).
- Шаги:
  1. Исходящий голосовой звонок с телефона собеседнику, у которого веб закрыт;
     дождаться завершения по таймауту (~60 с). **Ожидается:** в логе
     `Audio recording stopped before close`, следом
     `WebRtcAudioRecordExternal: stopRecording`; через 5 с после закрытия экрана
     звонка `cmd appops get com.forta.chat RECORD_AUDIO` без `(running)`, у pid
     приложения нет активной входной дорожки в `dumpsys media.audio_flinger`.
     **Раньше:** `(running)` до смахивания приложения.
  2. То же, но трубку кладёт телефон через ~10 с. **Ожидается** то же, что в
     шаге 1.
  3. Сразу после шага 1 или 2, не смахивая приложение: входящий звонок с веба.
     **Ожидается:** пока звонит, `RECORD_AUDIO` без `(running)` — соединение
     входящего создаётся уже на ринге, и включение записи на нём не должно
     поднимать микрофон до ответа. Принять — звук в обе стороны (energy > 0 у
     веба и у телефона).
  4. Затем исходящий звонок вебу, веб отвечает. **Ожидается:** звук в обе
     стороны, в логе нет `Could not enable audio recording`. Выключатель записи
     общий для всех соединений: если новое соединение его не подняло, звонок
     уходит без звука.
  5. Регресс отвеченных звонков: `run-mic-scope.sh` с `LEGS="in out"` — звук в
     обе стороны, после завершения запись закрыта.
- Измерено 2026-09-15 (UTC) на Samsung SM-A528B (Android 14), сборка `044f25f5` с
  FCM, собеседник — веб TEST1, приложение открыто. Логи
  `scratchpad/runs/{micleak3,micnext1}-*`, время по часам телефона.
  - **Шаг 1 прошёл** (`micleak3`): веб закрыт, звонок закончился сам через 60 с.
    ```
    01:26:20.967 I/org.webrtc.Logging: WebRtcAudioRecordExternal: startRecording
    01:27:21.214 I/org.webrtc.Logging: WebRtcAudioRecordExternal: stopRecording
    01:27:21.434 I/org.webrtc.Logging: WebRtcAudioRecordExternal: doAudioRecordStateCallback: STOP
    01:27:21.443 D/NativeWebRTCManager: [pc_2_1789424780697] Audio recording stopped before close
    01:27:21.469 D/NativeWebRTCManager: [pc_2_1789424780697] PeerConnection closed (remaining: 0)
    ```
    Строки идут в обратном порядке против шага, и это не расхождение:
    `setAudioRecording(false)` ждёт остановки рекордера, а строка пишется после
    возврата. Сразу после закрытия экрана звонка и ещё 40 с, замер каждые 5 с:
    `RECORD_AUDIO` без `(running)`, `duration=+1m0s459ms` не растёт.
    `dumpsys media.audio_flinger` в этом прогоне не снимался; в `micnext1` тот же
    сценарий дал 0 входных дорожек у pid приложения.
  - **Шаг 2 прошёл** (`micleak3`): телефон положил трубку через 13 с.
    `stopRecording` в 01:28:23.407, `Audio recording stopped before close` в
    01:28:23.616, `PeerConnection closed (remaining: 0)` в 01:28:23.657. 40 с
    `RECORD_AUDIO` без `(running)`, `duration=+12s738ms` не растёт.
  - **Шаг 3 прошёл** (`micnext1`): сразу после звонка без ответа, приложение не
    смахивали.
    - Пока звонило, 5 замеров из 5: `RECORD_AUDIO` без `(running)`, у pid 0
      входных дорожек. Запись включилась только после ответа: `onAnswer` в
      01:31:30.248, `startRecording` в 01:31:31.363.
    - Звук с телефона у веба первые ~24 с шёл тишиной Opus DTX (~85 Б/с, энергия
      около 1e-8), потом настоящий: энергия 2,6e-4 → 4,6e-4, ~1,6 кБ/с. Веб
      отправлял ~3 кБ/с.
    - Энергию на стороне телефона снять не удалось: отчёты `getStats` в logcat
      обрезаны на ~4000 символов, и записи входящего звука в них не попадают.
    - После отбоя 0 входных дорожек сразу, `duration=+50s29ms` 30 с не растёт.
    - Попутно: регистрация входящего пришла дважды за 27 мс, сработала защита
      `Duplicate incoming registration … keeping the connection that already
      rings` (`f83b30e7`).
  - **Шаг 4 прошёл** (`micnext1`): исходящий вебу, веб ответил. Энергия у веба
    0,15 → 0,285 за 20 с, ~2,5 кБ/с. За весь прогон `Could not enable audio
    recording` — 0; `Audio recording stopped before close` и `stopRecording` —
    по 3 на 3 звонка.
  - **Шаг 5 прошёл** (`micscope4`, `LEGS="in out"`).
    - Входящий: ответ на рингере, разговор 1 мин 55 с, трубку положил веб.
      Энергия у веба 0,04 → 1,0. После отбоя 0 входных дорожек сразу,
      `duration=+1m55s116ms` 30 с не растёт.
    - Исходящий: веб ответил, телефон положил трубку через 25 с. Энергия у веба
      0,001 → 0,018. После отбоя 0 входных дорожек сразу, `duration=+24s303ms`
      не растёт.
  - **Попутно — полсекундный повторный старт записи после отбоя**, 1 звонок из 7
    (шаг 4 `micnext1`):
    ```
    01:34:06.959 I/org.webrtc.Logging: WebRtcAudioRecordExternal: stopRecording
    01:34:08.969 E/org.webrtc.Logging: WebRtcAudioRecordExternal: Join of AudioRecordJavaThread timed out
    01:34:09.267 I/org.webrtc.Logging: WebRtcAudioRecordExternal: createAudioRecordOnMOrHigher
    01:34:09.268 D/NativeWebRTCManager: [pc_6_1789425218853] Audio recording stopped before close
    01:34:09.317 V/APM_AudioPolicyManager: startInput input:318, session:9561)
    01:34:09.814 V/APM_AudioPolicyManager: stopInput portId 533
    ```
    - Остановка ждала поток записи 2 с. В ту же миллисекунду, когда освобождение
      закончилось, был создан новый `AudioRecord`, и вход запустился на 0,5 с.
      `appops` это видит: через 5 с после отбоя `duration=+497ms`.
    - Кто вызвал создание, по логу не видно: строки `initRecording(` перед ним нет.
      В остальных 6 звонках остановка не ждала потока и запись не пересоздавалась.
    - Следующие 86 с, до звонка из шага 5: 0 входных дорожек, `RECORD_AUDIO` без
      `(running)`. Созданный объект пролежал до этого звонка, и тот переиспользовал
      сессию 9561 без нового `createAudioRecordOnMOrHigher`; звук у веба был.
    - Мигал ли индикатор микрофона эти полсекунды, не проверялось.
- Статус: ☑ шаги 1–5 проверены 2026-09-15 на Samsung SM-A528B, сборка `044f25f5`;
  попутно — полсекундный повторный старт записи после одного отбоя
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — исходящий с Samsung без ответа: `reportOutgoingCall` 23:28:06, аудио `start(voice)` → таймаут 23:29:08, `stop()` + `endCall reason=DISCONNECT`, экран звонка закрылся, после — MODE_NORMAL и ни одного клиента AudioRecord у `com.forta.chat` (`unanswered-logcat.txt`, `unanswered-gate.log`).

### Тыловая камера не зеркалится
- Коммит: `3ac40372`
- Почему нужен человек: эмулятор отдаёт синтетическую камеру — проверяется логика
  выбора, но не картинка. Нужен настоящий объектив.
- На чём: любой реальный Android.
- Шаги:
  1. Видеозвонок, переключиться на заднюю камеру.
  2. Навести на любой текст — он должен читаться нормально, не зеркально.
  3. Переключиться на фронтальную — она **должна** зеркалиться, это селфи-режим.
- Измерено 2026-09-12 на Samsung SM-A528B (Android 14), сборка `f83b30e7` с FCM:
  видеозвонок телефон → веб TEST1 (у веба фейковая камера Chrome), камера
  переключалась через `NativeWebRTC.switchCamera` — тот же `switchCamera()`
  менеджера, что у кнопки. В кадре упаковка с надписью «babyfox»; владелец
  смотрел на экран телефона. Логи и кадры — `scratchpad/runs/rearcam2-*` и
  `rearcam3-*`, остаются локально (в кадре владелец).
  - Шаг 1 прошёл: камера переключается в обе стороны
    (`Camera switched, front: false`, затем `true`).
  - Шаг 2 **провален** на нативном экране звонка. На задней камере надпись в
    окошке своего видео задом наперёд — это видели владелец и снимок экрана.
    `CallActivity.initVideoRenderers` один раз ставит
    `localVideoView.setMirror(true)`, а `flipCamera()` только вызывает
    `switchCamera()`, зеркало не меняется. Починка `3ac40372` меняла выбор
    зеркала только в `CallWindow.vue`, а на Android поверх него открыт нативный
    `CallActivity`. Собеседник получает незеркальную картинку с обеих камер:
    кадры у веба читаются нормально.
  - Шаг 3 прошёл: фронтальная камера зеркалится и до задней, и после неё.
  - Попутно, `rearcam2`: в первом видеозвонке после холодного старта окошко
    своего видео чёрное весь звонок (снимок экрана и глаза владельца). По часам
    телефона `initVideoRenderers: eglBase is null!` в 16:06:14.652, а
    `Initialized with HW acceleration` — только в 16:06:15.304. Экран звонка
    открывается раньше, чем фабрика WebRTC создаёт `EglBase`, а второй вызов
    `initVideoRenderers` есть только в `toggleVideo`. В уже запущенном процессе
    (`rearcam3`) окошко работает.
  - Попутно, `rearcam3`: видео собеседника на телефоне не показывается, на экране
    остаётся заглушка «TE». Кадры 640×360 приходят (`onAddTrack: video`, первый
    кадр отрисован), затем `EglRenderer: remote_video Dropping frame - No surface`.
    Причина не разобрана.
  - Все три дефекта владелец отложил в стадию 7. Починены без владельца
    2026-09-12, у каждого своя запись с шагами проверки:
    - «Превью задней камеры на нативном экране звонка не зеркалится»
      (`2612eaee`);
    - «Своё видео в первом видеозвонке после холодного старта» (`19a2a4cb`);
    - «Видео собеседника показывается на нативном экране звонка» (`1c4ff317`).
- Перепроверено 2026-09-14 (UTC) на той же модели, сборка `044f25f5` с FCM, после
  починки `2612eaee`. Прогоны `rearcold2` и `rearwarm2`, подробности — в записи
  «Превью задней камеры на нативном экране звонка не зеркалится».
  - Шаг 1 прошёл: `Camera switched, front: false`, затем `true`.
  - Шаг 2 прошёл: на задней камере текст в окошке читается нормально — владелец и
    снимки экрана.
  - Шаг 3 прошёл: на фронтальной камере превью зеркальное — владелец и снимок
    экрана после обратного переключения.
- Статус: ✅ проверено 2026-09-14 на Samsung SM-A528B (Android 14), сборка `044f25f5`
- Статус: ◐ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — исходящий видеозвонок Samsung → веб, кнопка «Камера» (`btn_flip`): `CameraCapturer: switchCamera done`, `Camera switched, front: false`, звонок продолжился, веб за 42 с принял 8,2 МБ видео (`flip-web.jsonl`). Зеркальность тыльного превью по картинке не оценить: телефон лежит экраном вверх, тыльная камера видит стол, превью чёрное (`flip-front2.png`). Правило зеркала покрыто тестом `SelfViewMirror`.

### Микрофон освобождается после смахивания приложения из «недавних»
- Коммит: `00ddc636`
- Почему нужен человек: индикатор доступа к микрофону — системный, рисуется вне
  приложения. Юнит-тест доказывает, что `closeAllPeerConnections()` вызывается на
  обоих путях завершения сервиса, но не то, что аудио-HAL действительно отпустил
  захват.
- На чём: реальный аппарат с Android 12+ (у более старых нет индикатора).
- Шаги:
  1. Позвонить, дождаться соединения.
  2. Смахнуть приложение из «недавних» прямо во время разговора.
  3. Индикатор микрофона в статус-баре обязан погаснуть сразу; в
     Настройки → Конфиденциальность → Панель управления Forta не должен
     значиться как использующий микрофон.
  4. Сразу же позвонить снова — звук должен быть в обе стороны (протёкшая
     дорожка отравляла следующий звонок).
- Проверено 2026-09-11 на Samsung SM-A528B (Android 14), сборка `f83b30e7` с
  FCM. Звонит веб TEST1 из той же комнаты, Wi-Fi, телефон разблокирован.
  Скрипт `scratchpad/run-mic-swipe.sh` (жест — `scratchpad/swipe-away.sh`),
  прогоны `micswipe2`, `micswipe3` и `micswipe4`, логи
  `scratchpad/runs/micswipe*-*`. Время в выдержках — часы телефона (UTC+3),
  отметки скрипта — UTC.
  - Шаги 1-2 (`micswipe3`). Телефон принял звонок, у веба `connected/stable`,
    `cmd appops get com.forta.chat RECORD_AUDIO` — `(running)`. Через 16 с
    после ответа приложение смахнуто из «недавних»:
    ```
    18:44:48.501 IncomingCallActivity: Accept pressed
    18:44:48.505 CallConnection: onAnswer: callId=1789141484491OHhZhJ6TG0EJHQxT
    18:45:04.606 HoneySpace.TaskListViewModel: onTaskRemoved : 20851
    18:45:04.710 CallConnection: onDisconnect: 1789141484491OHhZhJ6TG0EJHQxT
    18:45:04.712 CallTeardown: endCall reason=DISCONNECT callId=1789141484491OHhZhJ6TG0EJHQxT
    ```
  - Шаг 3. Первая же проверка, через 1-2 с после смахивания, видит закрытую
    запись: `RECORD_AUDIO … duration=+14s898ms` без `(running)`. Так же при
    каждой следующей проверке до перезвона. В `micswipe2` то же:
    `duration=+50s837ms` через 2 с после смахивания. В `micswipe4` —
    `duration=+16s184ms` через 2 с: это отрезок от `startRecording`
    (19:09:13.124) до `endCall reason=DISCONNECT` (19:09:29.457), то есть
    запись закрылась в момент teardown. Владелец в `micswipe2` и `micswipe3`
    видел, как зелёная точка индикатора гаснет сразу после смахивания. На
    обрезках статус-бара (`micswipe3-bar-talking.png`,
    `micswipe3-bar-after-swipe.png`) точки нет даже в разговоре, поэтому на
    этом Samsung индикатор подтверждает только глаз.
    «Панель конфиденциальности» владелец в настройках Samsung не нашёл. Тот же
    журнал доступа к микрофону открыт интентом
    `android.intent.action.REVIEW_PERMISSION_HISTORY` в 18:50, после прогона.
    Последняя запись Forta Chat — «18:45, 2 минуты»: разговор и перезвон
    одним интервалом, отметки «используется сейчас» нет.
  - Шаг 4 (`micswipe3`, `micswipe4`). Веб кладёт трубку брошенного звонка:
    после смахивания `m.call.hangup` отправить некому, см. «Известное
    ограничение» в записи «Смахивание приложения завершает звонок в Telecom».
    Сразу после этого веб перезванивает. Оба раза звонок пришёл в тот же
    процесс (pid 4430) через 27-30 с после смахивания, JS поднялся заново,
    ответил владелец. `micswipe3`:
    ```
    18:45:31.973 FortaPush: Started IncomingCallActivity for test3823818
    18:45:34.683 IncomingCallActivity: Accept pressed
    18:45:34.909 CallTeardown: endCall reason=COLD_START callId=null State(audioMode=3, otherCallLive=true, …)
    18:45:37.220 NativeWebRTCManager: onTrack: audio
    18:45:38.653 WebRtcAudioTrackExternal: startPlayout
    18:45:38.749 WebRtcAudioRecordExternal: Number of active recording sessions: 0
    18:45:38.749 WebRtcAudioRecordExternal: startRecording
    18:46:04.744 CallTeardown: endCall reason=DISCONNECT callId=1789141530915h3gzOYLCYnIdnAK2
    ```
    Запись нового звонка оба раза стартовала без чужих активных сессий
    (`Number of active recording sessions: 0`). Звук идёт в обе стороны:
    - телефон → веб: у веба за 22 с после соединения входящий поток 22,8 КБ,
      `totalAudioEnergy` выросла с 0 до 0,47 (`micswipe3`, владелец говорил).
      В `micswipe4` за те же 22 с — 13,2 КБ и 0,04;
    - веб → телефон (`micswipe4`, `getStats` в WebView телефона): через ~9 с
      после соединения входящий поток телефона 29,2 КБ при энергии 2,66,
      через ~21 с — 66,4 КБ и 5,93. В первом звонке того же прогона, до
      смахивания, было 30,6 КБ и 2,88.
    После отбоя — `MODE_NORMAL`, запись `RECORD_AUDIO` закрыта:
    `duration=+25s961ms` в `micswipe3` и `+24s521ms` в `micswipe4`. Это
    отрезки от `startRecording` до `endCall` — 26,0 и 24,6 с. Через 40 с
    запись по-прежнему закрыта. В `micswipe3` владелец видел, что точка снова
    погасла. В `micswipe2` перезвон пришёл уже в новый процесс и остался без
    ответа, там шаг 4 не засчитан.
    Попутно: в `micswipe4` звук пошёл через 30 с после «Принять», а в
    `micswipe3` — через 4 с. Холодный старт JS заново логинится в Matrix, и
    сервер ответил на `POST /_matrix/client/v3/login` за 26 103 мс (в
    `micswipe3` — за 503 мс). Приложение в это время ничего не ждало, задержка
    на стороне сервера.
- Статус: ☑ проверено 2026-09-11 на Samsung SM-A528B (шаги 1-4)

### Нативная шторка выбора звука сообщает об отказе
- Коммит: `556c8450`
- Почему нужен человек: тост рисует система, и нужен именно тот момент, когда
  `AudioRouter` ещё (или уже) не запущен — между ответом и первым аудиокадром,
  и после teardown. Контрактный тест доказывает только проводку: что ветка
  отказа есть и что строка переведена.
- На чём: реальный аппарат (проверялось на Samsung SM-A528B).
- Шаги:
  1. Принять звонок и сразу же, до появления «Соединение установлено», открыть
     шторку «Аудио» и выбрать «Динамик».
     **Ожидается:** либо маршрут переключается (звук идёт из динамика), либо
     появляется тост «Не удалось переключить звук. Попробуйте после
     соединения.» — молча шторка закрываться не должна.
     **Раньше:** шторка закрывалась в любом случае, галочка оставалась на
     прежнем устройстве, и пользователь не понимал, нажалось ли вообще (кластер
     O08).
  2. То же самое во время установившегося разговора — там маршрут обязан
     переключиться без тоста.
  3. На русской локали проверить, что тост по-русски.
- Измерено 2026-09-10 на Samsung SM-A528B (лог `scratchpad/runs/audio-143137.log`):
  шаг 2 проходит — три выбора подряд применились (`setDevice: … (pinned)` →
  `setCommunicationDevice(…): true`), шторка закрылась, тоста не было.
  Шаг 1 достать не удалось: роутер поднимается через ~1,5 с после `onAnswer`, а
  самый быстрый тап через adb (`uiautomator dump` + tap) — через ~8 с, окно
  отказа к этому моменту закрыто. Ветка отказа остаётся доказанной только
  тестами.
- Проверено 2026-09-11 на Samsung SM-A528B (Android 14), сборка `f83b30e7` с
  FCM. Звонит веб TEST1 из той же комнаты, Wi-Fi, телефон разблокирован.
  Скрипты `scratchpad/run-early-pick2.sh` (шаг 1) и
  `scratchpad/run-early-speaker3.sh` (шаг 3), логи
  `scratchpad/runs/early-pick2-*` и `scratchpad/runs/early-spk4-*`. Время в
  выдержках — часы телефона (UTC+3).
  - Шаг 1 — ветка «маршрут переключается»: «Динамик» выбран до соединения.
    ```
    01:55:24.548 IncomingCallActivity: Accept pressed
    01:55:25.736 To native: NativeCall, methodName: startAudioRouting
    01:55:25.778 AudioLifecycle: setCommunicationDevice(EARPIECE): true
    01:55:25.929 WindowManager: Changing focus from null to Window{… CallActivity}
    01:55:26.736 WindowManager: Changing focus … to Window{… PopupWindow}
    01:55:26.894 AudioRouter: setDevice: SPEAKER (pinned)
    01:55:26.896 AS.AudioDeviceBroker: setCommunicationRouteForClient … type:speaker
    01:55:26.897 AudioLifecycle: setCommunicationDevice(SPEAKER): true
    01:55:27.716 To native: NativeCall, methodName: reportCallConnected
    ```
    Ветку отказа в этот момент через интерфейс не достать. После
    `call.answer()` JS вызывает `launchCallUI` и `startAudioRouting` с
    разницей в 1 мс, и роутер активен за ~150 мс до того, как экран звонка
    получает фокус. Тап до конца анимации открытия система не доставляет
    (`InputDispatcher: … waiting because NOT_VISIBLE`, прогон `early-pick1`).
  - Шаг 3 — окно после teardown. Шторка открыта в разговоре, веб кладёт
    трубку, «Динамик» нажимает наблюдатель на телефоне по строке
    `stopAudioRouting`:
    ```
    01:49:34.953 To native: NativeCall, methodName: stopAudioRouting
    01:49:34.974 To native: NativeCall, methodName: reportCallEnded
    01:49:34.997 W/AudioRouter: setDevice(SPEAKER) refused: router inactive
    01:49:35.007 I/Toast: show: caller = com.forta.chat.plugins.calls.CallActivity.showAudioRouteSheet$lambda$26:630
    01:49:35.037 WindowManager: Changing focus from Window{… PopupWindow … EXITING} to Window{… CallActivity}
    01:49:35.104 To native: NativeWebRTC, methodName: dismissCallUI
    01:49:35.260 WindowManager: Changing focus from Window{… CallActivity} to null
    ```
    На скриншотах `scratchpad/runs/early-spk4-td1-shot1.png` и `-shot2.png`
    тост по-русски: «Не удалось переключить звук. Попробуйте после
    соединения.» Шторка не закрылась молча: отказ, тост, затем закрытие.
    Окно узкое: от `stopAudioRouting` до ухода `CallActivity` проходит
    40–540 мс (логи `amode-*`), нажатие пришло через 44 мс.
  - Шаг 2 — блок «Измерено» выше, тоста там не было.
- Статус: ☑ проверено 2026-09-11 на Samsung SM-A528B (шаги 1-3)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — нативный экран звонка Samsung, «Аудиовыход»: «Динамик» → Telecom `route: SPEAKER`, «Динамик телефона» → `route: EARPIECE`, снова «Динамик» → `SPEAKER`; режим всё время MODE_IN_COMMUNICATION, после отбоя MODE_NORMAL (`speaker-*.log`, `batch6.log`).

### Баннер непрочитанного переживает схлопывание записей о звонке
- Коммит: `2d639194`
- Проверено 2026-09-10. Устройство A — Samsung SM-A528B, сборка `f83b30e7`.
  Устройство B — веб-профиль `profile-phone` того же аккаунта
  `Testtest11223344`. Вторая сторона комнаты — веб TEST1. Wi-Fi.
- Скрипты `scratchpad/run-banner-dbl.sh` и `run-banner-dbl2.sh`, логи
  `scratchpad/runs/bannerdbl1-*` и `bannerdbl2-*`. После каждого шага через CDP
  читались:
  - отметка прочтения из Dexie (`lastReadInboundTs`);
  - сырой список событий (`chat.activeMessages`);
  - что из него отрисовано (`[data-message-id]`).
- Отступление от шага 1: звонил TEST1, а телефон отвечал. Чтобы записи
  схлопнулись, трубку клали обе стороны в одно мгновение — по таймерам внутри
  страниц.
- `bannerdbl1` проверяет путь самого фикса.
  - Звонок `1789070888336OyiDyC4olCHDIy5v` оставил три записи: локальное эхо
    своего сброса (отрисовано), сброс TEST1 `$1lPPVYznx5dZ6` (ts
    1789070914641) и серверную копию своего сброса `$bpPffxZ92SV8W`. Две
    последние схлопнуты и не отрисованы.
  - Перед открытием комнаты `lastReadInboundTs = 1789070914641`, то есть
    отметка указывала ровно на схлопнутую запись; `unreadCount: 3`.
  - После открытия разделитель один — «3 unread messages». Под ним ровно три
    новых сообщения, сам он стоит сразу за уцелевшей записью о звонке (скриншот
    `bannerdbl1-phone.png`).
  - Здесь телефон вышел из комнаты после звонка. Его собственная фиксация
    отметки при уходе дала бы то же значение, что и чтение на B, поэтому
    источник отметки этот прогон не различает.
- `bannerdbl2` проверяет, что отметка приходит именно с другого устройства.
  - Телефон вышел из комнаты посреди разговора: `lastReadInboundTs =
    1789070975348`, это последнее сообщение прошлого прогона.
  - После сброса звонка значение не изменилось, а `unreadCount` стал 1.
  - После чтения комнаты на B: `lastReadInboundTs = 1789071303085` — сброс
    TEST1 `$ozQ9ZMQsWinlT`, `unreadCount: 0`. Больше это значение взяться было
    неоткуда: телефон был вне комнаты и в фоне.
  - После трёх сообщений и открытия — «3 unread messages», под разделителем три
    сообщения.
  - Схлопывания здесь не случилось. Таймер на телефоне сработал на ~0,8 с
    позже, звонок к тому времени уже закончился по сбросу с веба, и запись о
    звонке одна.
- Баннер берёт только отметку из Dexie, так что два прогона вместе закрывают
  цепочку. Чтение на B ставит отметку на запись о звонке (`bannerdbl2`), а
  отметка на схлопнутой записи даёт разделитель на уцелевшей (`bannerdbl1`).
- Не засчитаны:
  - `banner1`: на прод forta.chat нет `data-testid` композера (они появились в
    `0d2a8ccd`), сообщения не ушли.
  - `banner2`: комната осталась открытой в свёрнутом приложении, и новые
    сообщения оно отметило прочитанными само, так что разделителя не было. Это
    отдельный дефект. Проба 2026-09-10: приложение в комнате → Home (сверху
    лаунчер) → TEST1 прислал сообщение → через 15 с `lastReadInboundTs` сдвинулся
    на его ts при `unreadCount: 0`.
  - `banner3`: разделитель был, но звонок оставил одну запись, так что путь
    фикса не проверялся.

### Карточка «Как прошёл звонок?» не перекрывает поле ввода в вебе
- Коммит: `278333ca`
- Проверено 2026-09-10 в вебе на `npm run dev`: рабочее дерево на HEAD, в нём
  изменён только `docs/`. Headless Chrome, профиль TEST1, открыт чат с
  `Testtest11223344`. Скрипт `scratchpad/web/card-check.mjs` поднимает
  карточку сниппетом из шага 2 и меряет её рамку относительно композера.
  Замеры — `scratchpad/runs/card1/card-check.json`, там же скриншоты
  `card-1280.png`, `card-1280-closed.png` и `card-700.png`.
- Шаги 1–3, окно 1280×900:
  - карточка внутри дока (`.shrink-0.px-2.pb-2`) и над полем ввода: низ
    карточки на 831 px, строка композера начинается с 840;
  - по горизонтали карточка занимает 328–1272 px при колонке чата 320–1280 и
    иконках композера примерно 340–1260, то есть края совпадают с точностью до
    внутреннего отступа;
  - центр поля ввода кликабелен: `elementFromPoint` попадает в `textarea`;
  - на скриншоте список сообщений не зажат, последний звонок целиком виден над
    карточкой, ✕ читается.
- Шаг 4: ✕ убрал карточку (`cardGone: true`); `[role="dialog"]` на странице
  было 1, стало 0. Формы баг-репорта на скриншоте после закрытия нет.
- Шаг 5, окно 700×900: карточка снова в нижнем оверлее (`inDock: false`),
  шириной 384 px по центру и поверх поля ввода — как мобильная вёрстка до
  фикса.

### «Принять» на чужом рингере не снимает трубку текущего разговора
- Коммит: `675baf71`
- Проверено 2026-09-10 на Samsung SM-A528B (Android 14), три стороны: веб TEST1
  (A) и веб `test23438111` (B, другая комната), Wi-Fi. Сборка `f83b30e7` с
  `android/app/google-services.json` (FCM) — отладочная, не release из CI. Логи
  `scratchpad/runs/3way-accept1-*`, скрипт
  `scratchpad/run-3way.sh <run> accept`. Время телефона местное (+03:00).
- Шаг 1: на звонок A ответили кнопкой «Принять» (`onAnswer` в 22:38:06.189), у
  веба A `connected/stable`.
- Шаг 2: пуш B пришёл посреди разговора, рингер B поднялся поверх
  (`Started IncomingCallActivity for test23438111` в 22:38:35.149). Telecom
  отказал обеим регистрациям B, от FCM и от JS. Строки
  `createFailedConnection(BUSY)` в логе нет — отказ виден по строке
  `Incoming call while a call is established — reporting busy`, она есть
  дважды (22:38:35.329 и 22:38:35.394). JS отклонил B по `/sync` ещё раньше, в
  22:38:34.791.
- Шаг 3, «Принять» на рингере B:
  ```
  22:38:49.326 D/IncomingCallActivity: Accept pressed
  22:38:49.358 W/IncomingCallActivity: accept: slot holds 1789069074532fSNz10ZIaXjoEK2D in state 4, not this ringer's 1789069113812kma4xqVWU7ZIDkE7 — answering via JS
  22:38:49.372 I/Capacitor/Console: [NativeCallBridge] Call answered: 1789069113812kma4xqVWU7ZIDkE7 room: !NDxNWedLDBbmFoqirc:matrix.pocketnet.app
  ```
  Разговор с A не прервался и не перезапустился: повторного `onAnswer` для A
  нет, у веба A одно соединение на весь звонок, трафик — 168527 → 203571 байт
  за 10 с после нажатия. JS 30 с ждал звонок B и сдался
  (`Timed out waiting for matrixCall` в 22:39:19.547): B к тому времени уже был
  отклонён. Слот держал настоящий Matrix callId, а не `$…` — на этом
  homeserver пуш теперь несёт callId (см. «Повторная регистрация звонящего
  вызова…»), так что здесь хватило бы и проверки по id.
- Шаг 4: разговор с A завершили кнопкой в приложении
  (`endCall reason=DISCONNECT` в 22:39:05.822), через 30 с `MODE_NORMAL`.
  Перезвон из комнаты A в 22:39:58 — телефон зазвонил
  (`IncomingRinger: arm callId=1789069197903t842sd8JOmd8b7Hy`).
  `matrixCall ready, answering` и `Pre-accepted` для этого звонка нет; он
  закончился, когда веб положил трубку через 20 с.
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — во время разговора веб TEST1 ↔ Samsung TEST2 позвонил TEST3 (дев-сборка, комната `!eoAhqQOIRYibcOJofP`): у TEST3 `connecting` → `ended` за 1 с (занято), первый разговор дожил до отбоя веба на 62-й секунде, экран входящего не появлялся, Telecom после — пуст, MODE_NORMAL (`second-t3.log`, `second-web.jsonl`).

### Второй входящий не кладёт трубку идущему разговору
- Коммит: `e3079e09`
- Проверено 2026-09-10 на Samsung SM-A528B (Android 14), три стороны: веб TEST1
  (A) и веб третьего аккаунта `test23438111` (B), Wi-Fi, сборка `f83b30e7` с
  `android/app/google-services.json` (FCM). Логи
  `scratchpad/runs/3way-decline2-*`, скрипт
  `scratchpad/run-3way.sh <run> decline`. Время телефона местное (+03:00), веба —
  UTC.
- Первый прогон (`3way-decline-*`) не засчитан из-за стенда: телефон ещё не
  вступил в комнату B, приглашение висело, а разговор A закрыл таймер
  веб-скрипта.
- Шаги 1–2: на звонок A ответили кнопкой «Принять» на рингере (`onAnswer` в
  22:34:57.403), у веба A `connected/stable`. B позвонил посреди разговора.
- Шаг 3: разговор с A жив до конца. Входящий трафик у веба A — 176673 → 212536
  байт за 10 с после нажатия на рингере B; до «Завершить» строк завершения A в
  логе нет.
- Шаг 4: обе регистрации B в Telecom, от FCM и от JS, получили отказ:
  ```
  22:35:26.407 D/CallConnectionService: onCreateIncomingConnection: callId=1789068925069fb9QolQPvrtzMl3B, caller=test23438111, …
  22:35:26.408 W/CallConnectionService: Incoming call while a call is established — reporting busy
  22:35:26.446 D/CallConnectionService: onCreateIncomingConnection: callId=1789068925069fb9QolQPvrtzMl3B, caller=test23438111, …
  22:35:26.446 W/CallConnectionService: Incoming call while a call is established — reporting busy
  ```
  Отказ звонящему отправил JS, а не Telecom. Приглашение пришло по `/sync` в
  22:35:25.837, через 21 мс — `handleIncomingCall: already in call, rejecting`
  и `m.call.reject`, пуш пришёл позже, в 22:35:26.198. У веба B
  `onRejectReceived()` через 1,1 с после отправки приглашения, соединение
  `closed/closed` — в пустоту B не звонил.
- Шаг 5: рингер B всё равно поднял FCM. «Отклонить» → в 22:35:40.456
  `decline ignored: slot holds an established call, not this ringer`; разговор
  с A продолжился (шаг 3).
- Шаг 6: «Завершить» на экране звонка в приложении (клик по кнопке через CDP в
  WebView, не пальцем) → `m.call.hangup` в 22:35:56.795 →
  `endCall reason=DISCONNECT callId=1789068885580OYCATbPI7EOtmLYx
  State(audioMode=3, …)` в 22:35:56.841. Через 30 с `dumpsys audio` показал
  `Actual mode = MODE_NORMAL` — это прямое чтение режима вместо ползунка
  громкости.

### Повторная регистрация звонящего вызова не завершает его в JS
- Коммит: `f83b30e7`
- Проверено 2026-09-10 на Samsung SM-A528B (Android 14) ↔ веб TEST1, Wi-Fi,
  сборка с этим коммитом и `android/app/google-services.json` (FCM). Логи
  `scratchpad/runs/push-decline-home2-*`, `push-accept-home2-*` и
  `push-decline2-*`, скрипт `scratchpad/run-push-decline.sh` — он же считает
  `onCreateIncoming`, `displaced` (`Displacing a stale connection`) и
  `duplicate-kept` (`Duplicate incoming registration`).
- **До фикса** на том же стенде (`push-decline-home-*`, `push-accept-home-*`):
  при свёрнутом приложении каждый входящий по пушу регистрировался в Telecom
  дважды, вторая регистрация вытесняла первую, и JS получал завершение звонка,
  который ещё звонил:
  ```
  20:54:48.586 D/CallConnectionService: onCreateIncomingConnection: callId=1789062887111e0D8kGYsMSy6q8ZN, …
  20:54:48.600 D/CallConnectionService: onCreateIncomingConnection: callId=1789062887111e0D8kGYsMSy6q8ZN, …
  20:54:48.605 I/CallTeardown: endCall reason=DISCONNECT callId=1789062887111e0D8kGYsMSy6q8ZN …
  20:54:48.632 I/Capacitor/Console: [NativeCallBridge] Call ended natively: 1789062887111e0D8kGYsMSy6q8ZN
  20:54:48.839 D/IncomingRinger: arm callId=1789062887111e0D8kGYsMSy6q8ZN
  ```
  Трубку JS не положил только потому, что `setMatrixCall` в этот момент ещё
  ждал секундную проверку других вкладок.
- Шаги 1–2 (Home, звонок с веба), `push-decline-home2`:
  ```
  21:18:15.421 I/FortaPush: Call invite: callId=1789064294161qSa7ruda43EXqiBj, eventId=$Uze1vCIj…
  21:18:15.575 D/CallConnectionService: onCreateIncomingConnection: callId=1789064294161qSa7ruda43EXqiBj, …
  21:18:15.605 D/CallConnectionService: onCreateIncomingConnection: callId=1789064294161qSa7ruda43EXqiBj, …
  21:18:15.605 W/CallConnectionService: Duplicate incoming registration for 1789064294161qSa7ruda43EXqiBj — keeping the connection that already rings
  21:18:16.255 D/IncomingRinger: arm callId=1789064294161qSa7ruda43EXqiBj
  ```
  Счётчики `onCreateIncoming=2 displaced=0 duplicate-kept=1`; `Call ended
  natively` до нажатия — ни одного. В `push-accept-home2` то же самое:
  регистрации через 22 мс одна за другой, `duplicate-kept=1`, `displaced=0`.
- Шаг 3 («Отклонить»): `onReject` в 21:18:26.434 → `[NativeCallBridge] Call
  declined` через 23 мс → `m.call.reject` ещё через 32 мс; у веба соединение
  закрылось (`closed/closed`). Строк `— ignoring` нет.
- Шаг 4 («Принять», `push-accept-home2`): `onAnswer` в 21:20:15.175 → `Call
  answered` через 21 мс → `reportCallConnected` через 2,5 с; у веба
  `connected/stable`. Единственный `Call ended natively` — в 21:20:48.088,
  после того как веб положил трубку.
- Шаг 5 (приложение смахнуто, JS мёртв), `push-decline2`: одна
  `onCreateIncomingConnection`, счётчики `onCreateIncoming=1 displaced=0
  duplicate-kept=0`. «Отклонить» → `onReject` в 21:22:42.118 → холодный старт
  → `[call-service] Pre-rejected incoming call, calling reject()` и
  `m.call.reject` через 4,0 с; у веба `closed/closed`.

### Запросы приложения идут через Tor на Android
- Коммит: `a9bb63ca`
- Проверено 2026-09-10 на Samsung SM-A528B (Android 14) ↔ веб TEST1, Wi-Fi,
  сборка с этим коммитом, Tor «Всегда» через Snowflake. Логи
  `scratchpad/runs/tor-fixed2-*`, `tor-file-*`, `tor-file-download-web.jsonl` и
  `direct-after-tor-*`, скрипты `scratchpad/run-tor2.sh`, `run-tor3.sh`,
  `run-direct-msg.sh` и `web/fetch-file.mjs`. Перед каждым прогоном скрипт
  убеждался, что страница на новом service worker: в ассете есть правка,
  `waiting` пуст. После установки APK новый воркер сначала застрял в
  `waiting`, и прогон проверил бы старый код.
- **До фикса** на том же стенде (логи `tor-*`): Tor поднялся через Snowflake за
  100 с, проверка выхода вернула `isTor: true`, но service worker ронял каждый
  запрос с телом, который пускал через Tor:
  ```
  19:54:21.976 chromium: "Uncaught (in promise) TypeError: Failed to execute 'fetch' on 'WorkerGlobalScope': The `duplex` member must be specified for a request with a streaming body", source: https://localhost/service-worker.js?platform=capacitor&appVersion=dev (0)
  ```
  32 такие ошибки на 36 запросов через Tor: RPC нод pocketnet, Matrix, ping.
  Сообщение с телефона веб за 180 с не получил, звонок не соединился, за
  2,5 минуты через Tor прошло 360 байт. Демон при этом работал — ломался
  только путь запросов приложения.
- Счётчики «Статистика сети» считают только байты **ответов**
  (`responseBuffer.byteLength` в воркере), тело запроса в них не попадает.
- Шаг 1 (Tor «Всегда»): в обоих прогонах статус «Подключён» и проверка выхода
  `isTor: true`; в `tor-file` от записи torrc до `Tor ready` — 17,5 с.
- Шаг 2 (сообщение): веб получил его через 6 с, «Всего, Tor» выросло с 0 до
  43 947 байт при неизменном прямом. Ошибок `duplex` — 0 на 38 запросов через
  Tor.
- Шаг 3 (звонок): соединился через 8 с после набора в `tor-fixed2` и через 7 с
  в `tor-file`. Тост «Звонки идут мимо Tor» к этому фиксу не относится, он
  разобран в записи «Факты ICE и Tor в отчёте».
- Шаг 4 (файл): 256 КБ, меньше 5-мегабайтного порога нативного TorFile, так что
  загрузка идёт через воркер. Воркер спросил маршрут у Tor для самой загрузки,
  и та завершилась:
  ```
  20:25:38.309 Capacitor/Console: FetchHttpApi: --> POST https://matrix.pocketnet.app/_matrix/media/v3/upload?…
  20:25:38.314 Capacitor: callback: 55065632, pluginId: Tor, methodName: isUseWithTor, methodData: {"url":"https:\/\/matrix.pocketnet.app\/_matrix\/media\/v3\/upload?…
  20:25:45.456 Capacitor/Console: FetchHttpApi: <-- POST https://matrix.pocketnet.app/_matrix/media/v3/upload?…
  ```
  За окно загрузки «Всего, Tor» выросло на 4 492 байта, прямой счётчик стоял
  на 43 295 — ответ загрузки пришёл через Tor. Ошибок `duplex` нет. Веб увидел
  файл через 10 с, а скачивание кнопкой в его пузыре (штатный путь: загрузка,
  расшифровка, `<a download>`) дало 262 144 байта без единого расхождения с
  отправленным образцом.
- Шаг 5 (вернуть «Никогда»): сообщение дошло до веба через 5 с, прямой счётчик
  вырос с 55 600 до 58 862 байт, «Всего, Tor» осталось 74 839.
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-06 — Tor «Всегда», процесс перезапущен (`am kill`): Tor готов через 12,7 с; сообщение с телефона дошло до сервера в ту же секунду (`origin_server_ts` 02:46:27.8), «Всего, Tor» 5,5 → 14,1 КБ, «Всего, прямой» не изменился (167,6 КБ — набран до готовности Tor, см. ниже). Звонок веб → Samsung под Tor соединился за 18,6 с (`torcall-web.jsonl`). Открыто: (1) в режиме «Всегда» до готовности Tor запросы идут напрямую — правило `TorRouteDecider` с июля (`ca30651c`), не регрессия, решение владельца; (2) после включения «Всегда» в настройках без перезапуска счётчик 6 минут показывал «Всего, Tor» 0 Б при +394 КБ прямого, включая два звонка, — подтвердить на отладочной сборке.

### Исходящий видеозвонок с Android соединяется
- Коммит: `87e8dd1b`
- Проверено 2026-09-10 на Samsung SM-A528B (Android 14) ↔ веб TEST1, Wi-Fi,
  сборка с этим коммитом. Логи `scratchpad/runs/video-out3-*`, `video-say-*` и
  `reneg-fixed-*`, скрипты `scratchpad/run-video-out.sh` и `run-reneg-out.sh`.
- **До фикса** на том же стенде (логи `video-out-*`, `video-out2-*`): все 4
  исходящих видеозвонка мёртвые. Прокси стрелял `negotiationneeded` на каждый
  из двух треков, и SDK вслед за invite через 1,2–5,4 с отправлял
  `m.call.negotiate` со вторым offer. Веб, ещё звоня, применял его и отвечал
  сам, а нажатие «Принять» падало:
  `gotCallFeedsForAnswer() failed to create answer: InvalidStateError` — звонок
  у веба завершался. Телефон через 15–16 с после ответа получал ICE `FAILED` и
  клал трубку с `ice_failed`; в одном звонке ICE на 0,2 с дошёл до `CONNECTED`,
  но кадров у веба не было ни в одном. Голосовых это не касалось: один трек —
  одно событие.
- Шаги 1–2, 4 видеозвонка с телефона. В каждом одна
  `addTrack: firing negotiationneeded`, один invite и ни одного
  `m.call.negotiate` до ответа; `ice_failed` — 0:
  ```
  19:14:33.380 Capacitor/Console: [NativeRTCProxy] addTrack: firing negotiationneeded (iceState=new)
  19:14:33.907 Capacitor/Console: sendEvent of type m.call.invite in !XfcsFwyJkEXLRTnPzc:matrix.pocketnet.app …
  19:14:36.846 Capacitor/Console: Call 1789056872277ovCfqMJH4kv4dBaj onAnswerReceived() running …
  ```
  Строки `m.call.negotiate` у веба есть только при загрузке, за 6–7 с до
  первого звонка: `CallEventHandler … discarding possible call event as we
  don't have a call` — это старые события, не эти звонки.
- Шаг 3: у веба ни одной `failed to create answer` и `InvalidStateError`,
  ответы на 4 звонка из 4. За 20 с у веба 262–266 декодированных кадров,
  разрешение до 960×540. У телефона через 12 с после соединения 243–248 кадров
  и 34,7–37,5 КБ звука от веба. Звук с телефона проверен речью: в тихой
  комнате у веба ~100 Б/с (DTX на громкой связи), с `say` рядом с телефоном —
  3 795 Б/с, прирост энергии +0,41. Подробности — в записи «Одна камера на
  исходящий видеозвонок».
- Шаг 4, голосовой звонок с телефона, камера через 13 с после соединения:
  ```
  19:50:50.682 NativeWebRTCManager: [pc_4_1789059029939] startLocalVideo: attached video track
  19:50:51.122 Capacitor/Console: [NativeRTCProxy] addTrack: firing negotiationneeded (iceState=connected)
  19:50:51.161 NativeWebRTCManager: [pc_4_1789059029939] onSignalingChange: HAVE_LOCAL_OFFER
  19:50:51.177 Capacitor/Console: sendEvent of type m.call.negotiate in !XfcsFwyJkEXLRTnPzc:matrix.pocketnet.app …
  19:50:52.852 NativeWebRTCManager: [pc_4_1789059029939] onSignalingChange: STABLE
  ```
  Первый кадр у веба через 0,6 с после `STABLE`, за 30 с 374 кадра, разрешение
  от 320×180 до 960×540. На весь звонок два `negotiationneeded`: при наборе и
  при включении камеры.
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — исходящий видеозвонок Samsung → веб (Инфо → Ещё → Видеозвонок): веб принял, соединение за 2 с после ответа, за 36 с веб получил 7,5 МБ видео и отправил 1,1 МБ, на телефоне видео собеседника во весь экран и своё превью (`videoout-web.jsonl`, `videoout-call.png`), гейт зелёный.

### Микрофон не глохнет на исходящем звонке
- Коммит: `01fedeed`
- Проверено 2026-09-10 на Samsung SM-A528B (Android 14) ↔ веб TEST1, сборка
  с этим коммитом. Логи `scratchpad/runs/fx3-out-*` и `fx3-in-*`, скрипты
  `scratchpad/run-fx-out.sh`, `run-fx-in.sh`, окна посчитаны
  `scratchpad/fx-analyze.py`.
- **До фикса** на том же стенде: все 4 исходящих из логов (09-09 14:54 и
  14:57, 09-10 17:31 и 17:37) — `Focus: TRANSIENT_LOSS — muting mic` за
  40–80 мс до `onCreateOutgoingConnection`, у веба ~87 Б/с при энергии ~1e-8
  на весь звонок. Из ~20 отвеченных входящих не замьючен ни один.
- Шаги 1–3, исходящий с телефона:
  ```
  18:24:20.270 WebRTCAudio: Audio focus requested (GAIN), result=1
  18:24:20.797 WebRTCAudio: Audio focus requested (GAIN), result=2
  18:24:21.145 WebRTCAudio: Focus: TRANSIENT_LOSS — muting mic
  18:24:21.224 CallConnectionService: onCreateOutgoingConnection: callId=17890538601591oTGEyh4x8bahK7x
  18:24:21.225 WebRTCAudio: Unmuting the mic a focus loss muted: Telecom took the outgoing call
  ```
  Потеря фокуса по-прежнему приходит раньше соединения, так что на этой
  прошивке работает ветка снятия мьюта, а не `mic stays on`.
- Шаг 4, входящее аудио у веба по секундам (UTC):

  | окно | Б/с | прирост энергии |
  |------|-----|-----------------|
  | до речи, микрофон открыт | 3753 | +0,05 |
  | `say`, микрофон открыт | 3795 | +0,80 |
  | `say` после тапа «Микрофон» (15:24:47) | 0 | +0,00 |
  | `say` после второго тапа (15:25:01) | 4007 | +0,42 |

  Счётчик байт стоял на 62 151 ровно от первого тапа до второго. Телефон к
  45-й секунде отправил 106 204 Б; до фикса было 3 105 Б к 27-й. Первый
  прогон на промежуточной сборке (18:05) дал ту же картину: 0 Б/с под
  мьютом, счётчик стоял на 80 616.
- Шаг 5, входящий от веба: у веба `matrix_ready` до набора, телефон зазвонил через 7 с, ответ
  тапом по `btn_accept`. `Audio focus requested (GAIN), result=2` дважды,
  мьюта нет; у веба 3754–3779 Б/с, энергия растёт на `say`; телефон принял
  52 952 Б при энергии 4,80.
- Не проверено на аппарате: GAIN на звонке без Telecom, где фокус держит само
  приложение, — на стенде не воспроизвести, остаётся за `FocusLossMuteTest`.
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — исходящий с Samsung без ответа: `reportOutgoingCall` 23:28:06, аудио `start(voice)` → таймаут 23:29:08, `stop()` + `endCall reason=DISCONNECT`, экран звонка закрылся, после — MODE_NORMAL и ни одного клиента AudioRecord у `com.forta.chat` (`unanswered-logcat.txt`, `unanswered-gate.log`).

### Кнопка приёма не роняет приложение на границе таймаута
- Коммит: `00ddc636`
- Проверено 2026-09-10 на Samsung SM-A528B (лог
  `scratchpad/runs/accept-race-144354.log`, скрипт
  `scratchpad/run-accept-race.sh`).
- **Сначала прогон был мимо.** Запись велела жать на 44–46-й секунде — это
  граница `armRingTimeout`. Но пока экран входящего на виду, первым срабатывает
  собственный 30-секундный дедлайн `IncomingRinger` (`autoDecline` →
  `decline()`), и все три тапа пришлись в активность, которой уже пятнадцать
  секунд как не было: «процесс выжил» без единого нажатия по кнопке. Настоящая
  граница — 30 с; 45 с остаются страховкой для случая, когда рингер не запущен.
- Четыре попытки вокруг неё, тап резолвится по `id/btn_accept` из живой
  иерархии, координаты не запоминаются:

  | # | `arm` | что произошло | Δ |
  |---|-------|---------------|---|
  | 1 | 14:44:30.898 | `onAnswer` 14:45:00.705 | **29,807 с** |
  | 2 | 14:45:45.502 | `onAnswer` 14:46:15.493 | **29,991 с** |
  | 3 | 14:47:02.469 | `Decline pressed` 14:47:32.471 → `onReject` | **30,002 с** |
  | 4 | 14:48:17.481 | `onAnswer` 14:48:47.505 | **30,024 с** |

  Дедлайн взят с обеих сторон: в №2 тап выиграл за 9 мс до него, в №4 ответ
  прошёл через 24 мс **после** номинальных 30 с, в №3 таймер выиграл и тап не
  нашёл кнопки. Во всех четырёх pid не менялся (20787), `FATAL EXCEPTION` нет.
  `[callee-crash-guard] step=connection.onAnswer failed` не появилось ни разу —
  запись допускает эту строку, но не требует: Telecom в этих попытках ни разу
  не бросил, а защита на то и стоит, чтобы бросок не убивал процесс.

### Приложение открывается с первого раза после смахивания во время звонка
- Коммит: `ec716f7c`
- Почему нужен человек: смерть рендерера WebView наступает только после
  системного жеста смахивания на живом аппарате — `onRenderProcessGone` не
  вызывается ни из юнит-теста, ни из сборки. Тесты закрывают таблицу решений
  (`WebViewRecoveryPolicyTest`) и проводку слушателя
  (`WebViewRecoveryContractTest`), но не поведение системы.
- На чём: реальный аппарат. Воспроизводилось на Samsung SM-A528B, Android 14,
  WebView 151.0.7922.199.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. Позвонить с веба на телефон и **не отвечать** — оставить звонить.
  3. Смахнуть приложение вверх из «недавних», пока оно звонит.
  4. Дождаться `CallConnection onReject` (бэкстоп `armRingTimeout`, ~45 с).
  5. Открыть приложение с иконки **один раз**.
     **Ожидается:** приложение открывается и JS поднимается —
     строки `Capacitor/Console` идут в течение нескольких секунд. В логе
     допустима строка `WebView render process gone … -> DISCARD_STALE`.
     **Раньше:** `chromium: Renderer process (N) crash detected (code -1)`,
     процесс исчезал, ни одной строки `Capacitor/Console`, и приложение
     открывалось только со второго нажатия.
  6. Позвонить с веба ещё раз — телефон должен зазвонить.
- Что считается провалом: `-> LET_SYSTEM_KILL` в этом сценарии (означает, что
  сработала защита от цикла, а не обычное восстановление) или повторяющиеся
  `-> RECREATE_ACTIVITY` подряд.
- Статус: ☑ проверено 2026-09-10 на Samsung SM-A528B. Смахивание во время
  звонка, приложение остаётся закрытым, затем **одно** нажатие на иконку:
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — смахивание из «Недавних» на 10-й секунде разговора: `CallHangupSignal: m.call.hangup … HTTP 200` через 0,9 с, веб увидел завершение через 1,3 с, задачи нет, MODE_NORMAL, Telecom пуст (`swipe-logcat.txt`, `swipe-web.jsonl`).

  ```
  04:23:22.616 ActivityManagerService.removeTask, taskId = 20801
  04:23:37.310 W/MainActivity: WebView render process gone (didCrash=false)
               -> RECREATE_ACTIVITY
  04:23:38     JS поднялся с ПЕРВОГО нажатия (Capacitor/Console пошли снова)
  ```

  `LET_SYSTEM_KILL` не встретился, повторных `RECREATE_ACTIVITY` нет.

### Осиротевшее соединение не глушит входящий звонок по /sync
- Коммит: `5b26b5db`
- Почему нужен человек: нужно состояние, в котором Telecom держит RINGING-слот,
  а рингера нет ни на экране, ни в звуке. Юнит-тесты закрывают решение
  (`IncomingSurfacePolicyTest`) и проводку (`IncomingCallSurfaceContractTest`),
  но само состояние создаётся только системным смахиванием.
- На чём: реальный аппарат, Samsung SM-A528B.
- Шаги:
  1. Позвонить с веба, не отвечать, смахнуть приложение во время звонка.
  2. Сразу открыть приложение (до истечения 45-секундного бэкстопа).
  3. Позвонить с веба ещё раз, **не дожидаясь** `onReject`.
     **Ожидается:** `ensureIncomingCallVisible: releasing an unpresented slot
     <старый callId>`, затем `onCreateIncomingConnection` с новым callId и
     `IncomingRinger: arm` — телефон звонит. Звонок должен **продолжать**
     звонить: раньше он умирал через 116 мс от `callEnded` предыдущего звонка.
     **Раньше:** `ensureIncomingCallVisible: ringer already up, skip` и тишина
     до конца бэкстопа.
  4. Контроль, что «занято» не сломалось: во время **разговора** позвонить с
     третьего аккаунта — второй звонящий должен получить занято, разговор не
     должен прерваться.
- Статус: ☑ проверено 2026-09-10 на Samsung SM-A528B (шаги 1-3; шаг 4 —
  контроль «занято» — остаётся за третьим аккаунтом, его на стенде нет):

  ```
  04:23:42.169 W/CallPlugin: ensureIncomingCallVisible: releasing an
               unpresented slot 1789003395419Kx1lXi4RapEDWOQL
  04:23:42.169 D/CallConnection: onDisconnect: 1789003395419Kx1lXi4RapEDWOQL
  04:23:42.178 [NativeCallBridge] callEnded names 1789003395419… — ignoring
  04:23:42.229 onCreateIncomingConnection: callId=1789003417314UErm7BsdtQr5e8Va
  04:23:42.475 D/IncomingRinger: arm callId=1789003417314UErm7BsdtQr5e8Va
  04:24:04     звонок всё ещё жив спустя 20 с
  ```

  До правки этот же прогон давал `arm` и через 116 мс `onDisconnect` того же
  callId. Повторено 2026-09-10 на сборке **после** ужесточения гонки (главный
  лупер + `mayReleaseUnpresented`) — освобождение по-прежнему срабатывает, слот
  был RINGING:

  ```
  12:48:19.223 W/CallPlugin: releasing an unpresented slot 17890336720117RNZJYviWfKvNUBe
  12:48:19.236 [NativeCallBridge] callEnded names 17890336720117RNZJYviWfKvNUBe
               in !XfcsFwyJkEXLRTnPzc…, but JS holds … — ignoring
  12:48:19.294 onCreateIncomingConnection: callId=1789033693915hQX5VJmcjoBM5pZP
  12:48:19.543 D/IncomingRinger: arm callId=1789033693915hQX5VJmcjoBM5pZP
  ```

  Ни одного `onDisconnect`/`onReject` по новому callId до конца лога (22 с).

### Смахивание приложения завершает звонок в Telecom, и следующий звонок звонит
- Коммит: `a38e3082` (в паре с `1c994c32` и `f4b76c53`)
- Почему нужен человек: смахивание из «недавних» — системный жест, его нельзя
  выполнить из юнит-теста; состояние соединения живёт в Telecom
  (`dumpsys telecom`), а не в приложении. Контрактные тесты доказывают только,
  что `onTaskRemoved` вызывает `releaseOnTaskRemoved` в нужном месте.
- На чём: реальный аппарат. Воспроизводилось на Samsung SM-A528B, Android 14.
- Шаги:
  1. Запустить `adb logcat -v time > /tmp/run.log &` (именно потоком: `logcat -d`
     выгружает весь буфер и отстаёт на минуту).
  2. Позвонить с веба на телефон, принять на телефоне, поговорить ~7 секунд.
  3. Смахнуть приложение вверх из «недавних».
     **Ожидается** в течение секунды после `removeTask`:
     `CallConnection onDisconnect: <callId>` и
     `CallTeardown: endCall reason=DISCONNECT`. В `adb shell dumpsys telecom`
     соединение должно быть `DISCONNECTED`.
     **Раньше** там не было ни одной из этих строк, а соединение оставалось
     `ACTIVE` до перезапуска процесса.
  4. Подождать ~25 секунд, открыть приложение.
     **Ожидается:** `endCall reason=COLD_START … otherCallLive=false`;
     строки `Pending answer queued, waiting for matrixCall` быть не должно.
  5. Позвонить с веба ещё раз.
     **Ожидается:** `onCreateIncomingConnection` с **новым** callId,
     `IncomingRinger: arm`, `MODE_RINGTONE` — телефон звонит.
     **Не должно быть:** `ensureIncomingCallVisible: ringer already up, skip`,
     `matrixCall ready, answering (matchByRoom=true)`,
     `answerCall: begin` без нажатия на «Принять».
  6. Отдельный прогон: смахнуть приложение **во время звонка**, не отвечая, и
     позвонить снова. Телефон должен зазвонить. Здесь `onTaskRemoved` не
     срабатывает (сервис переднего плана стартует только после ответа), сироту
     подбирает `armRingTimeout` — ожидание до 45 секунд допустимо.
- Известное ограничение, не баг: WebView при смахивании уничтожается, поэтому
  `m.call.hangup` отправить некому — звонящий на вебе будет видеть «соединение»
  до истечения своего invite lifetime (~60 с). Отдельная задача, требует
  нативного сигналинга.
- Статус: ✅ проверено 2026-09-10 на Samsung SM-A528B (Android 14,
  WebView 151.0.7922.199)
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — смахивание из «Недавних» на 10-й секунде разговора: `CallHangupSignal: m.call.hangup … HTTP 200` через 0,9 с, веб увидел завершение через 1,3 с, задачи нет, MODE_NORMAL, Telecom пуст (`swipe-logcat.txt`, `swipe-web.jsonl`).
- Прогон 1 — основной сценарий (смахивание во время разговора):
  ```
  01:54:59.319 removeTask, taskId = 20781
  01:54:59.648 CallConnection onDisconnect: 1788994481551mCLgX9uZdaj9oo66
  01:54:59.650 CallTeardown endCall reason=DISCONNECT callId=1788994481551…
  01:55:30.726 CallTeardown endCall reason=COLD_START … otherCallLive=false
  01:55:34.806 onCreateIncomingConnection: callId=1788994532677G1ONyGGHydJBlzyO
  01:55:35.018 IncomingRinger: arm callId=1788994532677…
  01:56:05.018 IncomingRinger: no answer in 30s
  ```
  Соединение рвётся через 329 мс после смахивания. Второй звонок позвонил и
  честно истёк по таймауту: `answerCall: begin` в логе ровно один — на первом
  звонке, который приняли руками. Ни `ringer already up`, ни `matchByRoom=true`,
  ни `Pending answer queued` не появились.
- Прогон 2 — шаг 6 (смахивание во время звонка, без ответа):
  ```
  02:15:43.326 IncomingRinger: arm callId=1788995740662TwmRmy7Uz7oJ7TFp
  02:15:47.269 removeTask, taskId = 20789
  02:16:27.907 CallConnection onReject: callId=1788995740662…   ← armRingTimeout
  02:22:46.662 CallTeardown endCall reason=COLD_START … otherCallLive=false
  02:24:02.794 onCreateIncomingConnection: callId=1788996240822beLBbNIIUaq7jGWa
  02:24:03.065 IncomingRinger: arm callId=1788996240822…
  ```
  Бэкстоп — 44,6 с после `arm`; воспроизведён трижды (44,6 / ~41 / ~40 с).
  Слот пуст на COLD_START в том самом процессе, который держал сироту, — то
  есть застрявшее соединение следующий звонок уже не глушит.
- Найдено попутно, **отдельный баг, этим фиксом не закрыт**: если смахнуть
  приложение **во время звонка**, процесс остаётся жить (Telecom держит
  RINGING-соединение), и рендерер WebView успевает умереть. Первое открытие
  приложения после этого гибнет сразу: `Loading app at https://localhost` →
  `App started` → `chromium: Renderer process (N) crash detected (code -1)` →
  процесс исчезает, ни одной строки `Capacitor/Console`. Второе нажатие на
  иконку открывает приложение нормально (JS поднимается за ~3 с).
  Воспроизведено 3 раза из 3; в сценарии с отвеченным звонком, где
  `onTaskRemoved` срабатывает и процесс умирает штатно, этого нет. Пока
  приложение не поднято, входящие по `/sync` не доходят.

- Перепроверено 2026-09-10 на сборке, которая несёт освобождение осиротевшего
  слота и сверку событий по callId: обе правки трогают тот же слот и тот же
  retire меток, поэтому регрессия прогонялась целиком.

  ```
  12:56:14     onAnswer (принято тапом по btn_accept)
  12:56:26.430 ActivityManagerService.removeTask
  12:56:26.821 D/CallConnection: onDisconnect            ← 391 мс
  12:56:26.824 CallTeardown: endCall reason=DISCONNECT callId=…pxgxtIqnl2JkYLG4
  12:56:34.778 CallTeardown: endCall reason=COLD_START … otherCallLive=false
  12:56:44     перезвон: onCreateIncomingConnection + IncomingRinger arm
  ```

  Ни одного `answerCall: begin` без тапа, ни `Pre-accepted`, ни `Pre-rejected`
  — то есть и `d8a52a0d` (перезвон звонит, а не снимается сам) держится.
  Замечание для стенда: тап по «Принять» надо брать из иерархии
  (`uiautomator dump`, `id/btn_accept`), а ждать ответа — по `onAnswer: callId=`;
  паттерн вида `"CallConnection: onAnswer"` не совпадает никогда, потому что
  logcat печатает `D/CallConnection(<pid>):`.

- Перепроверено ещё раз 2026-09-10 на сборке с правкой меток и сверкой событий
  по ключу соединения (лог `scratchpad/runs/regress-145000.log`):

  ```
  14:50:33.973 onAnswer callId=17890410215680q5q4iNOi9oskM8G
  14:50:34.284 [NativeCallBridge] matrixCall ready, answering (matchById=true, matchByRoom=false)
  14:50:46.520 ActivityManagerService.removeTask
  14:50:46.871 onDisconnect                              ← 351 мс
  14:50:46.873 CallTeardown endCall reason=DISCONNECT
  14:50:54.895 CallTeardown endCall reason=COLD_START … otherCallLive=false
  14:51:04.394 IncomingRinger arm callId=1789041062568JQqv2Sl3GBrPbG7Q   ← перезвон звонит
  ```

  Единственный `answerCall: begin` во всём логе — у звонка, который приняли
  тапом, и он пришёл через `matchById=true`: это ровно та ветка, которая теперь
  запоминает ключ соединения, то есть путь пройден на живом аппарате, а не
  только в тестах. У перезвона ни `matrixCall ready`, ни `answerCall: begin`.

### Отложенный ответ на один звонок не принимает следующий из той же комнаты
- Коммит: `d25ea8a8`
- Почему нужен человек: юнит-тесты доказывают правило. Отложенный ответ или
  отказ с настоящим Matrix callId подходит только своему звонку, а по комнате
  сопоставляется лишь метка с event_id или без id. Что следующий звонок после
  ответа гарнитурой на смахнутый звонок звонит, а не соединяется сам, видно
  только на аппарате: нужны смахивание, ответ по Bluetooth без JS и холодный
  старт.
- На чём: реальный Android с Bluetooth-гарнитурой; годится Samsung SM-A528B с
  AirPods Pro 2 ↔ веб TEST1, сборка с FCM (`scratchpad/run-stage3-orphan.sh`).
- Найдено 2026-09-13 при проверке «Освобождение осиротевшего слота не рвёт
  звонок, который сняли параллельно» (`orphan3a`).
  - Звонок A смахнули во время звонка, нажатие на ножку AirPods приняло его без
    JS. На следующем старте `wire()` взял отложенный ответ с настоящим callId A.
  - Через 6 с пришёл звонок B из той же комнаты. `consumePendingAnswerCallId`
    сопоставил метку A с B по комнате: `matchesPendingCallMarker` сравнивал
    комнату для любой метки моложе жизни invite.
  - B соединился без участия пользователя, микрофон телефона 41 с уходил
    собеседнику.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. Позвонить с веба, не отвечать, смахнуть приложение во время звонка. Пока
     звонок звенит в гарнитуре, принять его нажатием на ножку.
  3. Открыть приложение и сразу позвонить с веба ещё раз из того же чата.
     - **Ожидается:** второй звонок сам не соединяется. В логе нет
       `Pre-accepted incoming call` с callId второго звонка, у веба нет
       соединения без нажатия на телефоне.
     - **Раньше:** `Pre-accepted incoming call, skipping ringer: <callId B>`
       через ~2 с после `handleIncomingCall`, звонок соединялся, звук с
       микрофона телефона шёл вебу.
     - Первый звонок, принятый без JS, держит слот Telecom до 90 с (запись
       «Звонок, принятый без JS, не висит ACTIVE бесконечно»), и второй звонок в
       это время получает «занято».
  4. Регресс холодного старта из пуша: свернуть приложение, убить процесс
     (`am kill com.forta.chat`), позвонить с веба и принять на экране
     входящего до загрузки приложения. **Ожидается:** в логе
     `Pre-accepted incoming call` или `matrixCall ready, answering
     (matchById=true` с callId этого же звонка, звук в обе стороны. Метку с event_id (пуш без `call_id`) этот сервер не шлёт — тот
     путь закрыт только тестами.
- Измерено 2026-09-15 (UTC) с владельцем на Samsung SM-A528B (Android 14), сборка
  `044f25f5` с FCM, AirPods Pro 2 (`scratchpad/run-headset-orphan.sh`, логи
  `scratchpad/runs/ho-reopen1-*` и `ho-talkcold1-*`, время по часам телефона).
  - **Шаги 2–3 прошли** (`ho-reopen1`). Скрипт смахнул приложение во время звонка A,
    владелец принял его нажатием на ножку, скрипт сразу открыл приложение, веб
    положил трубку и тут же позвонил снова (B):
    ```
    04:04:40.659 I/BluetoothInCallService: BT - answering call(false)
    04:04:40.680 D/CallConnection: onAnswer: callId=17894342616195kOdJDHdVurwedgx, roomId=!…
    04:04:41.924 I/CallTeardown: endCall reason=COLD_START callId=null State(audioMode=3, otherCallLive=true, …)
    04:04:44.553 I/Capacitor/Console: [NativeCallBridge] Pending answer queued, waiting for matrixCall: 17894342616195kOdJDHdVurwedgx room: !…
    04:05:03.084 W/CallConnectionService: Incoming call while a call is established — reporting busy
    04:05:14.937 W/Capacitor/Console: [NativeCallBridge] Timed out waiting for matrixCall: 17894342616195kOdJDHdVurwedgx
    ```
    За 35 с после звонка B без нажатий: `Pre-accepted incoming call` — 0, ответов JS и
    `onAnswer` — 0, `reporting busy` — 2 (регистрации пуша и JS). Отложенный ответ с
    callId A ждал только A и истёк. Владелец: приложение открылось само, второй звонок
    звонил, на него не отвечали.
  - Попутно: для B, уже получившего «занято», пуш через 160 мс всё равно поднял рингер
    (`IncomingRinger: arm callId=1789434302209xTlBSEljOZ394BXp`), и звонок звонил 30 с до
    `no answer in 30s … auto-rejecting`. Вынесено отдельной задачей, починено в `13ea87bf`.
  - **Шаг 4 прошёл** (`ho-talkcold1`). Приложение смахнуто до звонка (`Killing 26802 …
    remove task`), звонок поднял процесс пушем, скрипт нажал «Принять» до загрузки JS:
    ```
    04:10:19.949 I/ActivityManager: Start proc 31219:com.forta.chat/u0a294 for broadcast {com.forta.chat/com.google.firebase.iid.FirebaseInstanceIdReceiver}
    04:10:31.017 D/IncomingCallActivity: Accept pressed
    04:10:31.037 D/CallConnection: onAnswer: callId=1789434618863TSC8C4IF4PqxoKFK, roomId=!…
    04:10:35.749 D/Capacitor/Console: FetchHttpApi: <-- POST …/_matrix/client/v3/login [538ms 200]
    04:10:37.509 I/Capacitor/Console: [call-service] Pre-accepted incoming call, skipping ringer: 1789434618863TSC8C4IF4PqxoKFK
    04:10:39.547 V/Capacitor: … methodName: reportCallConnected, methodData: {"callId":"1789434618863TSC8C4IF4PqxoKFK"}
    ```
    Разговор шёл 2,5 минуты, у веба `connected/stable`. От телефона к вебу звук дошёл:
    энергия 0,0027 к 60-й секунде, дальше не росла (14,8 КБ за 150 с — в основном
    тишина). Звук веба в AirPods владелец подтвердил: «Да, звук в airpods был».
- Статус: ☑ шаги 2–4 проверены 2026-09-15
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — процесс убит (`am kill`, приложение в фоне), звонок с веба: пуш поднял процесс, рингер, ответ, соединение за 17,2 с, гейт зелёный (`coldpush-web.jsonl`). Первая попытка (20:37) не прозвонила: FCM на слабом Wi-Fi стенда (RSSI −79) доставил пуш через 2 мин 46 с — сеть, не приложение.

### Звонок во время разговора не выводит рингер, который нельзя принять
- Коммит: `13ea87bf`
- Почему нужен человек: контрактный тест (`EstablishedCallRingContractTest`)
  доказывает проводку. Ветка приглашения в пуш-сервисе смотрит слот Telecom раньше,
  чем занимает и показывает звонок. Если там идёт разговор, пуш только передаётся в
  JS. Что второй звонок не выводит экран входящего и не звонит поверх разговора,
  видно только на аппарате с настоящим Telecom и пушем.
- На чём: реальный Android, сборка с FCM; годится Samsung SM-A528B ↔ веб TEST1 и
  третий профиль `profile3`.
- Найдено 2026-09-15 при проверке «Отложенный ответ на один звонок не принимает
  следующий из той же комнаты» (`ho-reopen1`). Звонок A держал слот ACTIVE. Пуш
  звонка B запустил экран входящего (`Started IncomingCallActivity`), его
  регистрация в Telecom получила «занято», а через 161 мс экран взвёл рингер. Принять
  B было нельзя, он звонил 30 с до `no answer in 30s … auto-rejecting`.
- Шаги:
  1. `adb logcat -v time > /tmp/run.log &`.
  2. Позвонить телефону с веба TEST1, принять, разговаривать.
  3. Не кладя трубку, позвонить телефону с третьего профиля.
     - **Ожидается:** в логе `Call <callId B> while <callId A> is established — not
       ringing`. Для B нет `Started IncomingCallActivity` и `IncomingRinger: arm`.
       Экран разговора ничто не перекрывает, звук A идёт дальше. Второй звонящий
       получает отказ от JS, как и раньше.
     - **Раньше:** экран входящего B поверх разговора, рингтон 30 с,
       `no answer in 30s … auto-rejecting`.
  4. Регресс: без разговора звонок из пуша звонит как раньше —
     `Started IncomingCallActivity`, `IncomingRinger: arm`, «Принять» соединяет.
- Измерено 2026-09-15 (UTC) без владельца на Samsung SM-A528B (Android 14), сборка
  `87ebfd68` с FCM (`scratchpad/run-busy-ring.sh busyring1`, логи
  `scratchpad/runs/busyring1-*`, время по часам телефона).
  - **Шаги 2–3 прошли.** Веб TEST1 позвонил, скрипт принял звонок A на экране входящего.
    Через 12 с, не кладя трубку, позвонил третий профиль (звонок B):
    ```
    13:48:56.586 I/Capacitor/Console: [call-service] handleIncomingCall: already in call, rejecting
    13:48:56.646 I/FortaPush: Call 1789469335534X0rnZt1BrrA6AJVY while 1789469293197rvUo9qXm6wfEWYmB is established — not ringing
    13:48:56.686 W/CallConnectionService: Incoming call while a call is established — reporting busy
    ```
    За 35 с после B: `Started IncomingCallActivity` +0, `IncomingRinger: arm` +0,
    `no answer in 30s` +0, кнопок рингера на экране нет. У третьего профиля соединение
    закрылось через секунду (`closed/closed`). A оставался `connected/stable`, байты от
    телефона шли дальше.
  - **Шаг 4 прошёл** на самом звонке A: без разговора пуш поднял экран входящего и рингер,
    «Принять» соединило.
    ```
    13:48:14.342 D/FortaPush: Started IncomingCallActivity for …
    13:48:14.598 D/IncomingRinger: arm callId=1789469293197rvUo9qXm6wfEWYmB
    13:48:24.945 D/CallConnection: onAnswer: callId=1789469293197rvUo9qXm6wfEWYmB, roomId=!…
    ```
- Статус: ☑ шаги 2–4 проверены 2026-09-15
- Статус: ☑ релиз dbf8c20 (тест 1.13.9) 2026-10-05 — во время разговора веб TEST1 ↔ Samsung TEST2 позвонил TEST3 (дев-сборка, комната `!eoAhqQOIRYibcOJofP`): у TEST3 `connecting` → `ended` за 1 с (занято), первый разговор дожил до отбоя веба на 62-й секунде, экран входящего не появлялся, Telecom после — пуст, MODE_NORMAL (`second-t3.log`, `second-web.jsonl`).
