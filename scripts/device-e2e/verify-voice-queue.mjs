#!/usr/bin/env node
/**
 * Run from the repo root with the debug app open on Android.
 * Runs the working tree's queue in the WebView, in a disposable database.
 * No microphone, account data or Matrix requests. The transport injects an
 * unexpected AbortError while the first voice is being uploaded, then
 * acknowledges the event via sync while the PUT body stalls.
 */
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { connectCdp, findWebviewSocket } from "./cdp-client.mjs";

async function exercise({ ChatDatabase, MessageRepository, RoomRepository, SyncEngine, matrix,
  createSendTimeoutFetch, ownEventTransaction, withSendId }) {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const ctx = new AudioContext();
  const dest = ctx.createMediaStreamDestination();
  const tone = ctx.createOscillator();
  tone.connect(dest);
  tone.start();
  const record = async seconds => {
    const recorder = new MediaRecorder(dest.stream, { mimeType: "audio/webm;codecs=opus" });
    const chunks = [];
    recorder.ondataavailable = ev => chunks.push(ev.data);
    const done = new Promise((resolve, reject) => {
      recorder.onstop = resolve;
      recorder.onerror = reject;
    });
    recorder.start();
    await wait(seconds * 1000);
    recorder.stop();
    await done;
    return new File(chunks, "voice.webm", { type: recorder.mimeType });
  };

  const db = new ChatDatabase("test-voice-" + crypto.randomUUID());
  const messages = new MessageRepository(db);
  const engine = new SyncEngine(db, messages, new RoomRepository(db), async () => undefined);
  const roomId = "!test:invalid";
  const common = { roomId, senderId: "test" };
  const events = [];
  let uploads = 0;
  matrix.uploadContent = async blob => {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    if (!Number.isFinite(decoded.duration) || decoded.duration < 1) throw new Error("Unreadable recording");
    if (++uploads === 1) throw new DOMException("Transport interrupted", "AbortError");
    return "mxc://invalid/" + uploads;
  };
  let timedOut = false;
  matrix.sendEncryptedText = async (_room, content, txnId) => {
    events.push(content.msgtype);
    if (events.length === 1) {
      const eventId = "$test1";
      const senderMatrixId = "@test:invalid";
      const raw = {
        type: "m.room.message", event_id: eventId, sender: senderMatrixId, room_id: roomId,
        content: withSendId(content, txnId),
      };
      const clientId = ownEventTransaction(raw, eventId, roomId, senderMatrixId);
      if (!clientId || !await messages.rememberOwnEcho({ ...common, senderMatrixId, clientId, eventId })) {
        throw new Error("Unmatched server echo");
      }
      const send = createSendTimeoutFetch(async () => new Response(new ReadableStream({})), 500);
      try {
        await send("https://local.invalid/_matrix/client/v3/rooms/!test/send/m.room.message/test", { method: "PUT" });
      } catch (error) {
        timedOut = error.message.includes("timed out");
        throw error;
      }
    }
    return "$test" + events.length;
  };
  const voice = async file => {
    const row = await messages.createLocal({
      ...common, content: "Audio", type: "audio", uploadProgress: 0, localBlobUrl: "blob:old",
      fileInfo: { url: "blob:old", name: file.name, size: file.size, type: file.type },
    });
    const meta = { fileName: file.name, mimeType: file.type };
    const attachmentId = await db.attachments.add({
      messageLocalId: row.localId, ...meta, size: file.size, localBlob: file, status: "local",
    });
    await engine.enqueue("send_file", roomId, { ...meta, msgtype: "m.audio", attachmentId }, row.clientId);
    return row;
  };
  try {
    await ctx.resume();
    const [first, last] = await Promise.all([record(15), record(13)]);
    engine.setOnline(false);
    const head = await voice(first);
    await db.messages.update(head.localId, { timestamp: Date.now() - 180_000 });
    const markedFailed = await messages.recoverStuckMedia();
    // Simulate the inconsistent row already left on disk by a previous build.
    await messages.updateStatus({ clientId: head.clientId }, "failed");
    await messages.recoverStuckMedia();
    const restored = await messages.getByClientId(head.clientId);
    const recovered = restored.status === "pending" && restored.uploadProgress === 0;
    const text = await messages.createLocal({ ...common, content: "test" });
    await engine.enqueue("send_message", roomId, { content: text.content }, text.clientId);
    await voice(last);
    engine.setOnline(true);
    for (let i = 0; i < 100 && await db.pendingOps.count(); i++) await wait(100);
    const delivered = await messages.getByClientId(head.clientId);
    return {
      bytes: [first.size, last.size], markedFailed, recovered, uploads, events, timedOut,
      restoredUrl: delivered?.fileInfo?.url === "mxc://invalid/2" && !delivered.localBlobUrl,
      queue: (await db.pendingOps.toArray()).map(op => op.status),
      messages: (await db.messages.toArray()).map(row => row.status),
    };
  } finally {
    engine.dispose();
    tone.stop();
    dest.stream.getTracks().forEach(track => track.stop());
    await ctx.close();
    await db.delete();
  }
}

const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { ChatDatabase } from "@/shared/lib/local-db/schema";
      import { MessageRepository } from "@/shared/lib/local-db/message-repository";
      import { RoomRepository } from "@/shared/lib/local-db/room-repository";
      import { SyncEngine } from "@/shared/lib/local-db/sync-engine";
      import { matrix } from "@/entities/matrix";
      import { createSendTimeoutFetch } from "@/entities/matrix/model/send-transport";
      import { ownEventTransaction, withSendId } from "@/shared/lib/matrix/event-sender";
      export default (${exercise})({ ChatDatabase, MessageRepository, RoomRepository, SyncEngine, matrix,
        createSendTimeoutFetch, ownEventTransaction, withSendId });
    `,
  },
  bundle: true, write: false, format: "iife", globalName: "probe",
  plugins: [{
    name: "isolated-transport",
    setup(builder) {
      const stubs = {
        "@/entities/matrix": "export const matrix = {}; export const getMatrixClientService = () => matrix;",
        "@/entities/matrix/model/matrix-crypto": 'export const ENCRYPTION_REQUIRED_NO_KEYS = "no keys";',
        "create-hash": 'export default () => { throw Error("Hashing outside probe scope"); };',
      };
      builder.onResolve({ filter: /.*/ }, ({ path }) =>
        Object.hasOwn(stubs, path) ? { path, namespace: "stub" } : undefined);
      builder.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: stubs[path] }));
    },
  }],
});

const adb = "adb";
const socket = await findWebviewSocket(adb);
const port = Number(execFileSync(adb, ["forward", "tcp:0", "localabstract:" + socket], { encoding: "utf8" }));
try {
  const cdp = await connectCdp(adb, socket, port);
  try {
    const result = await cdp.evalJs(`(() => { ${bundle.outputFiles[0].text}\nreturn probe.default; })()`);
    console.log(JSON.stringify(result));
    if (!result.timedOut || !result.restoredUrl || result.markedFailed || !result.recovered || result.queue.length || result.events.join() !== "m.audio,m.text,m.audio"
      || result.messages.join() !== "synced,synced,synced" || result.uploads !== 3) process.exitCode = 1;
  } finally {
    await cdp.disconnect();
  }
} finally {
  execFileSync(adb, ["forward", "--remove", "tcp:" + port]);
}
