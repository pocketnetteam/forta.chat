#!/usr/bin/env node
import { findWebviewSocket, connectCdp } from "./cdp-client.mjs";

const adb = `${process.env.LOCALAPPDATA}/Android/Sdk/platform-tools/adb.exe`;
const socket = await findWebviewSocket(adb);
const cdp = await connectCdp(adb, socket);

const info = await cdp.evalJs(`(() => {
  const texts = (document.body.innerText || '').split('\\n').filter(Boolean).slice(-40);
  const failedBits = [...document.querySelectorAll('[class*="color-bad"], p, span, button')]
    .map(el => (el.textContent || '').trim())
    .filter(t => /fail|retry|large|413|connection|сервер|повтор|удал/i.test(t))
    .slice(0, 30);
  return { texts, failedBits };
})()`);
console.log(JSON.stringify(info, null, 2));

// Peek IndexedDB messages with failed status if Dexie is reachable
const dbInfo = await cdp.evalJs(`(async () => {
  try {
    const dbs = await indexedDB.databases();
    const names = dbs.map(d => d.name);
    // Open first forta/chat-looking DB
    const name = names.find(n => /chat|forta|matrix/i.test(n || '')) || names[0];
    if (!name) return { names, error: 'no db' };
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const storeNames = [...db.objectStoreNames];
    if (!storeNames.includes('messages')) {
      db.close();
      return { name, storeNames };
    }
    const failed = await new Promise((resolve, reject) => {
      const tx = db.transaction('messages', 'readonly');
      const store = tx.objectStore('messages');
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = (req.result || [])
          .filter(m => m.status === 'failed' || m.status === 'pending')
          .map(m => ({
            clientId: m.clientId,
            status: m.status,
            sendError: m.sendError ?? null,
            type: m.type,
            name: m.fileInfo?.name,
            size: m.fileInfo?.size,
            uploadProgress: m.uploadProgress,
          }))
          .slice(-10);
        resolve(rows);
      };
      req.onerror = () => reject(req.error);
    });
    let ops = [];
    if (storeNames.includes('pendingOps')) {
      ops = await new Promise((resolve, reject) => {
        const tx = db.transaction('pendingOps', 'readonly');
        const store = tx.objectStore('pendingOps');
        const req = store.getAll();
        req.onsuccess = () => resolve((req.result || []).map(o => ({
          type: o.type, status: o.status, clientId: o.clientId,
          errorMessage: o.errorMessage, retries: o.retries, maxRetries: o.maxRetries,
        })).slice(-10));
        req.onerror = () => reject(req.error);
      });
    }
    db.close();
    return { name, storeNames, failed, ops };
  } catch (e) {
    return { error: String(e) };
  }
})()`);
console.log("DB:", JSON.stringify(dbInfo, null, 2));
await cdp.disconnect();
