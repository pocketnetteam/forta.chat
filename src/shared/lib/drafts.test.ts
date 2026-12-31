// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  getDraft, saveDraft, clearDraft, clearAllDrafts, onReturnedToDraft, returnToDraft, _resetMigration,
} from "./drafts";

describe("drafts", () => {
  beforeEach(() => {
    localStorage.clear();
    _resetMigration();
  });

  it("returns empty string for non-existent draft", () => {
    expect(getDraft("!room:server")).toBe("");
  });

  it("saves and retrieves a draft", () => {
    saveDraft("!room1:server", "Hello world");
    expect(getDraft("!room1:server")).toBe("Hello world");
  });

  it("clears a draft", () => {
    saveDraft("!room1:server", "draft text");
    clearDraft("!room1:server");
    expect(getDraft("!room1:server")).toBe("");
  });

  it("does not save empty/whitespace drafts", () => {
    saveDraft("!room1:server", "  ");
    expect(getDraft("!room1:server")).toBe("");
  });

  it("removes existing draft when saving empty text", () => {
    saveDraft("!room1:server", "some text");
    saveDraft("!room1:server", "");
    expect(getDraft("!room1:server")).toBe("");
  });

  it("keeps drafts independent across rooms", () => {
    saveDraft("!room1:server", "draft1");
    saveDraft("!room2:server", "draft2");
    expect(getDraft("!room1:server")).toBe("draft1");
    expect(getDraft("!room2:server")).toBe("draft2");
  });

  it("puts a text that could not be sent in front of the draft", () => {
    returnToDraft("!room1:server", "see you at five");
    expect(getDraft("!room1:server")).toBe("see you at five");
    returnToDraft("!room1:server", "hi");
    expect(getDraft("!room1:server")).toBe("hi\nsee you at five");
  });

  it("brings such a text back to the screen even with no space left to save it", () => {
    const shown = vi.fn();
    const unsubscribe = onReturnedToDraft(shown);
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("quota"); });
    expect(() => returnToDraft("!room1:server", "hi")).toThrow("quota");
    setItem.mockRestore();
    unsubscribe();
    expect(shown).toHaveBeenCalledWith("!room1:server", "hi");
  });

  it("migrates legacy single-key format on first access", () => {
    // Simulate legacy format
    localStorage.setItem("bastyon-chat:drafts", JSON.stringify({
      "!room1:server": "old draft 1",
      "!room2:server": "old draft 2",
    }));
    expect(getDraft("!room1:server")).toBe("old draft 1");
    expect(getDraft("!room2:server")).toBe("old draft 2");
    // Legacy key should be removed after migration
    expect(localStorage.getItem("bastyon-chat:drafts")).toBeNull();
  });

  it("recovers from corrupted legacy JSON in localStorage", () => {
    localStorage.setItem("bastyon-chat:drafts", "not valid json{{{");
    expect(getDraft("!room1:server")).toBe("");
  });

  it("overwrites previous draft for same room", () => {
    saveDraft("!room1:server", "first");
    saveDraft("!room1:server", "second");
    expect(getDraft("!room1:server")).toBe("second");
  });

  it("clearAllDrafts removes all draft keys", () => {
    saveDraft("!room1:mx", "hello");
    saveDraft("!room2:mx", "world");
    localStorage.setItem("unrelated-key", "keep");

    clearAllDrafts();

    expect(getDraft("!room1:mx")).toBe("");
    expect(getDraft("!room2:mx")).toBe("");
    expect(localStorage.getItem("unrelated-key")).toBe("keep");
  });
});
