import { describe, expect, it } from "vitest";
import { createSightings } from "./sightings";

describe("a code in front of the camera", () => {
  it("counts once, however long it stays there", () => {
    const sightings = createSightings();
    expect(sightings.isNew("a", 0)).toBe(true);
    for (let now = 200; now < 60_000; now += 200) expect(sightings.isNew("a", now)).toBe(false);
  });

  it("does not count again after a blurred moment, but after it was taken away", () => {
    const sightings = createSightings();
    sightings.isNew("a", 0);
    expect(sightings.isNew(null, 200)).toBe(false);
    expect(sightings.isNew(null, 1_000)).toBe(false);
    expect(sightings.isNew("a", 1_600)).toBe(false);
    sightings.isNew(null, 2_000);
    sightings.isNew(null, 3_000);
    expect(sightings.isNew("a", 3_500)).toBe(true);
  });

  it("does not count again because the camera was off in between", () => {
    const sightings = createSightings();
    sightings.isNew("a", 0);
    expect(sightings.isNew("a", 600_000)).toBe(false);
  });

  it("counts another code at once", () => {
    const sightings = createSightings();
    sightings.isNew("a", 0);
    expect(sightings.isNew("b", 200)).toBe(true);
    expect(sightings.isNew("a", 400)).toBe(true);
  });
});
