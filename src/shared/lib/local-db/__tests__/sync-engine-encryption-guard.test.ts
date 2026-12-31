import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

/**
 * Source-contract guards for the use-messages legacy send paths and the
 * shared ENCRYPTION_REQUIRED_NO_KEYS tag. SyncEngine plaintext-refusal
 * behaviour is covered at runtime by messaging-pipeline.test.ts (scenarios
 * 1–4, 12); keep this file for the legacy UI path that the pipeline harness
 * does not drive.
 */
const getMatrixCryptoSource = () =>
  readFileSync(
    resolve(__dirname, "../../../../entities/matrix/model/matrix-crypto.ts"),
    "utf-8",
  );

const getSyncEngineSource = () =>
  readFileSync(resolve(__dirname, "../sync-engine.ts"), "utf-8");

const getUseMessagesSource = () =>
  readFileSync(
    resolve(__dirname, "../../../../features/messaging/model/use-messages.ts"),
    "utf-8",
  );

describe("PcryptoRoomInstance.requiresEncryption — public-room discriminator", () => {
  it("declares requiresEncryption() on the interface", () => {
    const source = getMatrixCryptoSource();
    const ifaceIdx = source.indexOf("export interface PcryptoRoomInstance {");
    expect(ifaceIdx).toBeGreaterThan(-1);
    const ifaceEnd = source.indexOf("}", ifaceIdx);
    const section = source.slice(ifaceIdx, ifaceEnd);
    expect(section).toContain("requiresEncryption()");
  });

  it("implements requiresEncryption() on the per-room object", () => {
    const source = getMatrixCryptoSource();
    const roomIdx = source.indexOf("const room: PcryptoRoomInstance = {");
    expect(roomIdx).toBeGreaterThan(-1);
    const section = source.slice(roomIdx, roomIdx + 4000);
    expect(section).toContain("requiresEncryption(): boolean");
    expect(section).toMatch(/requiresEncryption\(\):\s*boolean\s*{[\s\S]{0,600}getIsChatPublic/);
  });
});

describe("use-messages legacy path guards plaintext fallback", () => {
  it("sendMessage legacy path refuses plaintext when encryption is required", () => {
    const source = getUseMessagesSource();
    // Locate the legacy sendText call (line ~254 in original, may shift).
    const legacyHeaderIdx = source.indexOf("// ── Legacy path");
    expect(legacyHeaderIdx).toBeGreaterThan(-1);
    const end = source.indexOf("/** Drain queued messages", legacyHeaderIdx);
    const section = source.slice(legacyHeaderIdx, end > -1 ? end : legacyHeaderIdx + 3000);
    expect(section).toContain("requiresEncryption");
  });

  it("offline drain path refuses plaintext when encryption is required", () => {
    const source = getUseMessagesSource();
    const fnIdx = source.indexOf("drainOfflineQueue");
    expect(fnIdx).toBeGreaterThan(-1);
    const end = source.indexOf("/** Send a file", fnIdx);
    const section = source.slice(fnIdx, end > -1 ? end : fnIdx + 3000);
    expect(section).toContain("requiresEncryption");
  });

  it("sendForward legacy path refuses plaintext when encryption is required", () => {
    const source = getUseMessagesSource();
    // The sendForward legacy fallback writes `{ body: trimmed, msgtype: "m.text" }`
    // then calls sendEncryptedText — effectively plaintext. Guard precedes it.
    const fnIdx = source.indexOf("[sendForward] Legacy path failed");
    expect(fnIdx).toBeGreaterThan(-1);
    // Walk backwards from the catch message to the start of the try block.
    const tryIdx = source.lastIndexOf("try {", fnIdx);
    const section = source.slice(tryIdx, fnIdx);
    expect(section).toContain("requiresEncryption");
  });

  it("editMessage legacy path refuses plaintext when encryption is required", () => {
    const source = getUseMessagesSource();
    const fnIdx = source.indexOf("const editMessage = async");
    expect(fnIdx).toBeGreaterThan(-1);
    const end = source.indexOf("const deleteMessage =", fnIdx);
    const section = source.slice(fnIdx, end > -1 ? end : fnIdx + 4000);
    expect(section).toContain("requiresEncryption");
  });

  it("forwardMessages (bulk forward) refuses plaintext when encryption is required", () => {
    const source = getUseMessagesSource();
    // Bulk-forward lives inside forwardMessages, identified by the
    // "Legacy fallback — direct encrypted/plaintext send to target room." marker.
    const fnIdx = source.indexOf("Legacy fallback — direct encrypted/plaintext send to target room");
    expect(fnIdx).toBeGreaterThan(-1);
    const section = source.slice(fnIdx, fnIdx + 2000);
    expect(section).toContain("requiresEncryption");
  });

  it("sendTransferMessage goes through the guarded sendMessage path", () => {
    const source = getUseMessagesSource();
    // A transfer is a plain stx-link message now: it must reuse sendMessage
    // (whose legacy path refuses plaintext) rather than a send of its own.
    const fnIdx = source.indexOf("const sendTransferMessage = async");
    expect(fnIdx).toBeGreaterThan(-1);
    const end = source.indexOf("const sendPoll =", fnIdx);
    const section = source.slice(fnIdx, end > -1 ? end : fnIdx + 4000);
    expect(section).toContain("sendMessage(");
    expect(section).not.toMatch(/matrixService\.sendText/);
  });
});

describe("shared error tag ensures consistent log grep", () => {
  it("exports ENCRYPTION_REQUIRED_NO_KEYS from matrix-crypto", () => {
    const source = getMatrixCryptoSource();
    expect(source).toContain('export const ENCRYPTION_REQUIRED_NO_KEYS');
  });

  it("every sync-engine throw uses the shared tag", () => {
    const source = getSyncEngineSource();
    const throws = source.match(/throw new Error\(`\$\{ENCRYPTION_REQUIRED_NO_KEYS\}/g) ?? [];
    // One per sync path: syncSendMessage, syncSendFile, syncEditMessage, syncSendTransfer
    expect(throws.length).toBe(4);
  });

  it("every use-messages throw uses the shared tag", () => {
    const source = getUseMessagesSource();
    const throws = source.match(/throw new Error\(`\$\{ENCRYPTION_REQUIRED_NO_KEYS\}/g) ?? [];
    // sendMessage legacy (also carries transfers), drainOfflineQueue, sendReply legacy,
    // sendForward legacy, editMessage legacy, forwardMessages bulk — 6 sites.
    expect(throws.length).toBe(6);
  });
});

describe("use-messages completes the participants before deciding to encrypt", () => {
  // With lazy-loaded members canBeEncrypt() reads an incomplete list unless
  // the room's members are loaded first (getSendCrypto → ensureMembers).
  it("every legacy send takes its room crypto from getSendCrypto", () => {
    const source = getUseMessagesSource();
    const helperIdx = source.indexOf("const getSendCrypto = async");
    expect(helperIdx).toBeGreaterThan(-1);
    const helperEnd = source.indexOf("\n  };", helperIdx);
    expect(source.slice(helperIdx, helperEnd)).toContain("ensureMembers");

    const outside = source.slice(0, helperIdx) + source.slice(helperEnd);
    expect(outside).not.toMatch(/pcrypto\?\.rooms\[/);
    const decisions = (source.match(/roomCrypto\?\.canBeEncrypt\(\)/g) ?? []).length;
    const lookups = (source.match(/await getSendCrypto\(/g) ?? []).length;
    expect(lookups).toBeGreaterThan(0);
    expect(decisions).toBeGreaterThanOrEqual(lookups);
  });
});
