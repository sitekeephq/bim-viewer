import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { CLASH_FRAME, clashFrame } from "../src/index.js";

const box = (min: [number, number, number], max: [number, number, number]) => new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max));

describe("clashFrame (#206: ?clash= frames the clash, not the whole elements)", () => {
  it("frames the overlap of a long pipe and a slab, not the 60 m pipe", () => {
    const pipe = box([-30, -0.1, 2.9], [30, 0.1, 3.1]);
    const slab = box([-5, -5, 2.8], [5, 5, 3.0]);
    const s = clashFrame([pipe, slab], null)!;
    expect(s.center.x).toBeCloseTo(0);
    expect(s.center.z).toBeCloseTo(2.95);
    expect(s.radius).toBeLessThanOrEqual(CLASH_FRAME.max);
    expect(s.radius).toBeGreaterThanOrEqual(CLASH_FRAME.min);
  });

  it("centres on the clash point when there is one", () => {
    const s = clashFrame([box([0, 0, 0], [1, 1, 1]), box([0.5, 0.5, 0.5], [2, 2, 2])], new THREE.Vector3(0.7, 0.7, 0.7))!;
    expect(s.center.toArray()).toEqual([0.7, 0.7, 0.7]);
  });

  it("frames the gap of a clearance clash", () => {
    const s = clashFrame([box([0, 0, 0], [1, 1, 1]), box([1.2, 0, 0], [2, 1, 1])], null)!;
    expect(s.center.x).toBeGreaterThan(1);
    expect(s.center.x).toBeLessThan(1.2);
    expect(s.radius).toBe(CLASH_FRAME.min);
  });

  it("keeps a minimum radius for tiny clashes and returns null without data", () => {
    expect(clashFrame([], new THREE.Vector3())!.radius).toBe(CLASH_FRAME.min);
    expect(clashFrame([], null)).toBeNull();
  });
});
