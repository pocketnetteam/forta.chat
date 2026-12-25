// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";
import { MessageStatus, MessageType } from "@/entities/chat/model/types";
import { useMessages } from "../use-messages";

const mocks = vi.hoisted(() => ({
  retry: vi.fn(),
  findOp: vi.fn(),
}));

vi.mock("@/entities/chat", async () => ({
  ...await vi.importActual<typeof import("@/entities/chat/model/types")>("@/entities/chat/model/types"),
  useChatStore: () => ({}),
}));
vi.mock("@/entities/auth", () => ({ useAuthStore: () => ({}) }));
vi.mock("@/shared/lib/connectivity", () => ({ useConnectivity: () => ({ isOnline: { value: true } }) }));
vi.mock("../use-file-download", () => ({}));
vi.mock("@/shared/lib/local-db", () => ({
  isChatDbReady: () => true,
  isFileTooLargeError: () => false,
  getChatDb: () => ({
    messages: { getByClientId: async () => ({ status: "failed", localBlobUrl: "blob:dead" }) },
    syncEngine: { retryOperation: mocks.retry },
    db: { pendingOps: { where: () => ({ equals: () => ({ filter: () => ({ first: mocks.findOp }) }) }) } },
  }),
}));

describe("Retry on a voice bubble after WebView restart", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["failed", "pending", "syncing"])("uses only the original %s send_file op", async status => {
    mocks.findOp.mockResolvedValue({ id: 8, status });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const scope = effectScope();
    try {
      const { retryMediaUpload } = scope.run(useMessages)!;
      await retryMediaUpload({
        id: "local", _key: "local", roomId: "!room:server", senderId: "me", content: "Audio",
        type: MessageType.audio, status: MessageStatus.failed, timestamp: Date.now(),
        fileInfo: { name: "voice.webm", type: "audio/webm", size: 12, url: "blob:dead" },
      });
      expect(mocks.findOp).toHaveBeenCalledOnce();
      if (status === "failed") expect(mocks.retry).toHaveBeenCalledWith(8);
      else expect(mocks.retry).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      scope.stop();
    }
  });
});
