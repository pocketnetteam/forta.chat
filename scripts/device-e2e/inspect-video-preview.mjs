#!/usr/bin/env node
import { findWebviewSocket, connectCdp } from "./cdp-client.mjs";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const adb = `${process.env.LOCALAPPDATA}/Android/Sdk/platform-tools/adb.exe`;
const socket = await findWebviewSocket(adb);
const cdp = await connectCdp(adb, socket);

const layout = await cdp.evalJs(`(() => {
  const v = [...document.querySelectorAll('video')].find(el => el.src && el.src.startsWith('blob:'));
  if (!v) return { found: false };
  const r = v.getBoundingClientRect();
  const cs = getComputedStyle(v);
  return {
    found: true,
    rect: { x: r.x, y: r.y, w: r.width, h: r.height, top: r.top, bottom: r.bottom },
    display: cs.display,
    visibility: cs.visibility,
    opacity: cs.opacity,
    zIndex: cs.zIndex,
    objectFit: cs.objectFit,
    background: cs.backgroundColor,
    parentClass: v.parentElement?.className,
    parentRect: (() => { const p = v.parentElement.getBoundingClientRect(); return { w: p.width, h: p.height }; })(),
    paused: v.paused,
    readyState: v.readyState,
    currentTime: v.currentTime,
    hasControls: v.controls,
  };
})()`);
console.log("LAYOUT:", JSON.stringify(layout, null, 2));

const playResult = await cdp.evalJs(`(async () => {
  const v = [...document.querySelectorAll('video')].find(el => el.src && el.src.startsWith('blob:'));
  if (!v) return { ok: false, reason: 'no video' };
  try {
    v.muted = true;
    const p = v.play();
    if (p && p.then) await p;
    return {
      ok: true,
      paused: v.paused,
      currentTime: v.currentTime,
      readyState: v.readyState,
      videoWidth: v.videoWidth,
      videoHeight: v.videoHeight,
    };
  } catch (e) {
    return { ok: false, reason: String(e), name: e.name };
  }
})()`);
console.log("PLAY:", JSON.stringify(playResult, null, 2));

await cdp.disconnect();

// Fresh screenshot after play attempt
spawnSync(adb, ["shell", "screencap", "-p", "/sdcard/forta-screen2.png"], { encoding: "utf8" });
spawnSync(adb, ["pull", "/sdcard/forta-screen2.png", "C:/Users/maxgr/.cursor/projects/c-inetpub2025-forta-chat/agent-tools/android-screen-after-play.png"], { encoding: "utf8" });
console.log("screenshot pulled");
