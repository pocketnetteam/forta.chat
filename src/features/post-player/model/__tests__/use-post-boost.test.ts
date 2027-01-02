import { beforeEach, describe, expect, it, vi } from "vitest";
import { hexEncode } from "@/shared/lib/matrix/functions";
import { makeRoom } from "@/test-utils";
import type { ChatRoom } from "@/entities/chat/model/types";

const chat = vi.hoisted(() => ({ activeRoomId: "!group", sortedRooms: [] as unknown[] }));
vi.mock("@/entities/chat", () => ({ useChatStore: () => chat }));

import { usePostBoost } from "../use-post-boost";

const withAuthor = (more: Partial<ChatRoom> = {}): ChatRoom =>
  makeRoom({ id: "!author", members: [hexEncode("PMe"), hexEncode("PAuthor")], ...more });

describe("usePostBoost", () => {
  beforeEach(() => {
    chat.sortedRooms = [];
  });

  it("belongs to the author's chat, not to the one in which the post was seen", () => {
    chat.sortedRooms = [makeRoom({ id: "!group", isGroup: true, members: withAuthor().members }), withAuthor()];
    const { showDonateModal, boostAddress, boostRoomId, openBoost, closeBoost } = usePostBoost();
    openBoost("PAuthor");
    expect([showDonateModal.value, boostAddress.value, boostRoomId.value]).toEqual([true, "PAuthor", "!author"]);

    // A chat with the author that opens or goes later changes nothing any more.
    chat.sortedRooms = [];
    expect(boostRoomId.value).toBe("!author");
    closeBoost();
    expect([showDonateModal.value, boostAddress.value, boostRoomId.value]).toEqual([false, "", null]);
  });

  it("has no chat when the user has none with the author", () => {
    chat.sortedRooms = [makeRoom({ id: "!group", isGroup: true, members: withAuthor().members })];
    const { boostRoomId, openBoost } = usePostBoost();
    openBoost("PAuthor");
    expect(boostRoomId.value).toBeNull();
  });
});
