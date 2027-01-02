import { beforeEach, describe, expect, it, vi } from "vitest";
import { MatrixClientService } from "../matrix-client";

const getIgnoredUsers = vi.fn(() => ["@anna:test", "@spam:test"]);
const setIgnoredUsers = vi.fn(async (_ids: string[]) => ({}));
let service: MatrixClientService;

beforeEach(() => {
  vi.clearAllMocks();
  service = new MatrixClientService("test.invalid");
  (service as unknown as { client: object | null }).client = { getIgnoredUsers, setIgnoredUsers };
});

describe("unignoreMatrixUser", () => {
  it("takes one user off the list and leaves the others on it", async () => {
    await service.unignoreMatrixUser("@anna:test");
    expect(setIgnoredUsers).toHaveBeenCalledExactlyOnceWith(["@spam:test"]);
  });

  it("changes nothing when the list cannot be read: an empty one would unblock everybody", async () => {
    getIgnoredUsers.mockImplementationOnce(() => { throw new Error("damaged account data"); });
    await expect(service.unignoreMatrixUser("@anna:test")).rejects.toThrow();
    expect(setIgnoredUsers).not.toHaveBeenCalled();
  });

  it("tells the caller when the server refuses or nobody is signed in", async () => {
    setIgnoredUsers.mockRejectedValueOnce(new Error("offline"));
    await expect(service.unignoreMatrixUser("@anna:test")).rejects.toThrow("offline");
    (service as unknown as { client: object | null }).client = null;
    await expect(service.unignoreMatrixUser("@anna:test")).rejects.toThrow();
  });
});
