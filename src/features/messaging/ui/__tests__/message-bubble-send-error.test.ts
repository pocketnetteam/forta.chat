import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { en } from "@/shared/lib/i18n/locales/en";
import { ru } from "@/shared/lib/i18n/locales/ru";

const bubble = readFileSync(resolve(__dirname, "../MessageBubble.vue"), "utf-8");
const icon = readFileSync(resolve(__dirname, "../MessageStatusIcon.vue"), "utf-8");
const contactList = readFileSync(resolve(__dirname, "../../../contacts/ui/ContactList.vue"), "utf-8");

/**
 * Tapping the red (!) on a failed own message shows why sending failed
 * (`message.sendError`). Source-level, matching the MessageBubble test style.
 */
describe("MessageBubble — send error behind the red (!)", () => {
  it("the failed icon is a button emitting failedClick only when clickable", () => {
    expect(icon).toMatch(/<button\s+v-else-if="isFailed && props\.clickableError"[\s\S]*?@click\.stop="emit\('failedClick'\)"/);
    expect(icon).toMatch(/failedClick: \[\];/);
  });

  it("every status icon in the bubble opens the error", () => {
    const icons = bubble.match(/<MessageStatusIcon [^>]*\/>/g) ?? [];
    expect(icons.length).toBeGreaterThan(0);
    for (const tag of icons) expect(tag).toMatch(/clickable-error @failed-click="toggleSendError"/);
  });

  it("chat-list preview keeps the plain icon (row stays clickable)", () => {
    expect(contactList).not.toMatch(/clickable-error/);
  });

  it("renders the stored error with an unknown-error fallback", () => {
    const block = bubble.match(/data-testid="send-error-details"[\s\S]*?<\/div>/)?.[0] ?? "";
    expect(block).toMatch(/message\.sendError \|\| t\('message\.sendErrorUnknown'\)/);
    expect(bubble).toMatch(/v-if="isFailed && props\.isOwn && isSendErrorShown"/);
  });

  it("413 failures show a size label and Delete instead of Retry", () => {
    expect(bubble).toContain("failedUploadLabel");
    expect(bubble).toContain("isServerFileTooLarge");
    expect(bubble).toContain("delete-failed-upload");
    expect(bubble).toContain("message.deleteFailedSend");
    expect(bubble).toMatch(
      /v-if="isServerFileTooLarge"[\s\S]*?emit\('cancelUpload', message\)[\s\S]*?v-else[\s\S]*?emit\('retryMedia', message\)/,
    );
    expect(en["errors.send.serverFileTooLarge"]).toBeTruthy();
    expect(ru["errors.send.serverFileTooLarge"]).toBeTruthy();
    expect(en["message.deleteFailedSend"]).toBeTruthy();
    expect(ru["message.deleteFailedSend"]).toBeTruthy();
  });

  it("has the labels in both locales", () => {
    expect(en["errors.send.attachmentMissing"]).toBeTruthy();
    expect(ru["errors.send.attachmentMissing"]).toBeTruthy();
    for (const key of ["message.sendErrorShow", "message.sendErrorTitle", "message.sendErrorUnknown"] as const) {
      expect(en[key]).toBeTruthy();
      expect(ru[key]).toBeTruthy();
    }
  });

  it("keeps the voice retry button visible against the outgoing accent background", () => {
    const audio = bubble.slice(bubble.indexOf("<VoiceMessage"), bubble.indexOf("<!-- File message -->"));
    const retry = audio.match(/<button [^>]*emit\('retryMedia', message\)[^>]*>/)?.[0];
    expect(retry).toContain("underline");
    expect(retry).not.toContain("text-color-bg-ac");
  });
});
