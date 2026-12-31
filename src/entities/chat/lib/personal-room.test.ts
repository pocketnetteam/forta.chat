import { describe, expect, it } from "vitest";
import { hexEncode } from "@/shared/lib/matrix/functions";
import { makeRoom } from "@/test-utils";
import { findPersonalRoom } from "./personal-room";

const id = (address: string) => hexEncode(address).toLowerCase();
const ME = id("PMe");
const ANNA = id("PAnna");

describe("findPersonalRoom", () => {
  it("finds the first one-to-one chat with a person, also before they have joined", () => {
    const boss = makeRoom({ members: [ME, id("PBoss")] });
    const anna = makeRoom({ members: [ME, ANNA] });
    const invited = makeRoom({ members: [ME], invitedMembers: [ANNA] });
    expect(findPersonalRoom([boss, anna, invited], "PAnna")).toBe(anna);
    expect(findPersonalRoom([boss, invited], "PAnna")).toBe(invited);
  });

  it("does not take a group, an invitation not yet accepted, or somebody else's chat", () => {
    const rooms = [
      makeRoom({ members: [ME, ANNA], isGroup: true }),
      makeRoom({ members: [ME, ANNA], membership: "invite" }),
      makeRoom({ members: [ME, id("PBoss")] }),
    ];
    expect(findPersonalRoom(rooms, "PAnna")).toBeUndefined();
  });
});
