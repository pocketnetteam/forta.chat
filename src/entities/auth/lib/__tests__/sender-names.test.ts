import { afterEach, describe, expect, it, vi } from "vitest";
import { collectSenderNames } from "../sender-names";
import { yieldToMain } from "@/shared/lib/yield-to-main";

vi.mock("@/shared/lib/yield-to-main", () => ({ yieldToMain: vi.fn(async () => undefined) }));

const sdkRoom = (...members: Array<[string, string]>) => ({
  getJoinedMembers: () => members.map(([userId, name]) => ({ userId, name })),
});
const matrixId = (hexId: string) => `@${hexId}:server`;
const collect = (
  sdkRooms: ReturnType<typeof sdkRoom>[],
  chatRooms: Array<{ members: string[] }> = [],
  profiles: Record<string, string> = {},
) => collectSenderNames({ sdkRooms, chatRooms, matrixId, profileName: (hexId) => profiles[hexId] ?? "" });

describe("collectSenderNames", () => {
  afterEach(() => vi.mocked(yieldToMain).mockClear());

  it("takes the first SDK name of a person and never a bare Matrix id", async () => {
    expect(
      await collect([
        sdkRoom(["@a:server", "Alice"], ["@b:server", "@b:server"]),
        sdkRoom(["@a:server", "Alice (2)"], ["@b:server", "Bob"], ["@c:server", ""]),
      ]),
    ).toEqual({ "@a:server": "Alice", "@b:server": "Bob" });
  });

  it("names the people the SDK leaves out from the stored chats, without overruling the SDK", async () => {
    expect(
      await collect([sdkRoom(["@a:server", "Alice"])], [{ members: ["a", "d"] }, { members: ["e"] }], {
        a: "Old Alice",
        d: "Dora",
      }),
    ).toEqual({ "@a:server": "Alice", "@d:server": "Dora" });
  });

  it("lets the screen draw between small portions of a big account", async () => {
    let inARow = 0;
    let most = 0;
    vi.mocked(yieldToMain).mockImplementation(async () => {
      inARow = 0;
    });
    const room = {
      getJoinedMembers: () => {
        most = Math.max(most, ++inARow);
        return [{ userId: "@me:server", name: "Me" }, { userId: "@a:server", name: "Alice" }];
      },
    };

    await collectSenderNames({
      sdkRooms: Array.from({ length: 5_000 }, () => room),
      chatRooms: Array.from({ length: 5_000 }, () => ({ members: ["me", "a"] })),
      matrixId,
      profileName: () => "",
    });

    expect(most).toBeLessThanOrEqual(150);
    expect(vi.mocked(yieldToMain).mock.calls.length).toBeGreaterThan(60);
  });

  it("does not pause for a small account", async () => {
    await collect(Array.from({ length: 40 }, () => sdkRoom(["@a:server", "Alice"])));
    expect(yieldToMain).not.toHaveBeenCalled();
  });
});
