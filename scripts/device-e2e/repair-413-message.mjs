#!/usr/bin/env node
import { findWebviewSocket, connectCdp } from "./cdp-client.mjs";

const adb = `${process.env.LOCALAPPDATA}/Android/Sdk/platform-tools/adb.exe`;
const ERROR = "HTTP 413 · File too large for the server";
const CLIENT_ID = "bdaa70b7-f434-4fb6-9198-dc56ce079443";

const socket = await findWebviewSocket(adb);
const cdp = await connectCdp(adb, socket);

const result = await cdp.evalJs(`(async () => {
  const ERROR = ${JSON.stringify(ERROR)};
  const CLIENT_ID = ${JSON.stringify(CLIENT_ID)};
  const dbs = await indexedDB.databases();
  const name = dbs.map(d => d.name).find(n => /chat|forta|bastyon/i.test(n || ''));
  if (!name) return { error: 'no db' };
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const out = { name, message: null, ops: null };
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['messages', 'pendingOps'], 'readwrite');
    const messages = tx.objectStore('messages');
    const ops = tx.objectStore('pendingOps');
    const idx = messages.index('clientId');
    const getReq = idx.get(CLIENT_ID);
    getReq.onsuccess = () => {
      const msg = getReq.result;
      if (!msg) { out.message = 'missing'; return; }
      msg.status = 'failed';
      msg.sendError = ERROR;
      delete msg.uploadProgress;
      delete msg.uploadPhase;
      messages.put(msg);
      out.message = { clientId: msg.clientId, status: msg.status, sendError: msg.sendError };
    };
    const opReq = ops.getAll();
    opReq.onsuccess = () => {
      const rows = (opReq.result || []).filter(o => o.clientId === CLIENT_ID);
      for (const op of rows) {
        if (op.id != null) ops.delete(op.id);
      }
      out.ops = { removed: rows.length, before: rows.map(o => o.status) };
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return out;
})()`);

console.log(JSON.stringify(result, null, 2));
await cdp.disconnect();
