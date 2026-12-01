import { describe, expect, it } from "vitest";
import * as THREE from "three";
import {
  ZOOM,
  choosePivot,
  clampSensitivity,
  clampZoomFactor,
  clipPlanes,
  fallbackZoomPoint,
  fitDistance,
  isMacWheelTick,
  pinchZoomFactor,
  scaleAbout,
  walkSpeedForModel,
  wheelZoomFactor,
} from "../src/core/camera-math";
import { CameraNavigator, type CameraNavHost } from "../src/core/camera-nav";
import { WALK_SPEED } from "../src/tools/walk-math";

const wheel = (deltaY: number, deltaMode = 0, ctrlKey = false) => wheelZoomFactor({ deltaY, deltaMode, ctrlKey });

describe("wheel zoom step", () => {
  it("moves 15 % of the way to the point per mouse notch, the same on every distance", () => {
    expect(wheel(-100)).toBeCloseTo(0.85, 6);
    expect(wheel(-3, 1)).toBeCloseTo(0.85, 6); // Firefox lines
    expect(wheel(-1, 2)).toBeCloseTo(0.85, 6); // pages
    // One notch in and one out end where they started.
    expect(wheel(-100) * wheel(100)).toBeCloseTo(1, 9);
  });

  it("caps a burst at one notch per event (macOS flick, deltaY 500+)", () => {
    expect(wheel(-800)).toBeCloseTo(wheel(-100), 9);
    expect(wheel(2400)).toBeCloseTo(wheel(100), 9);
  });

  it("treats a macOS mouse tick (4.000244 px) as a notch and trackpad pixels as a fraction", () => {
    expect(isMacWheelTick(4.000244140625)).toBe(true);
    expect(isMacWheelTick(-12.000732421875)).toBe(true);
    expect(isMacWheelTick(4)).toBe(false);
    expect(wheel(-4.000244140625)).toBeCloseTo(0.85, 6);
    const trackpad = wheel(-4);
    expect(trackpad).toBeLessThan(1);
    expect(trackpad).toBeGreaterThan(0.99);
  });

  it("follows a trackpad pinch (ctrlKey) 1:1, bounded per event", () => {
    expect(wheel(-10, 0, true)).toBeCloseTo(Math.exp(-0.1), 6);
    expect(wheel(10, 0, true)).toBeCloseTo(Math.exp(0.1), 6);
    expect(wheel(-500, 0, true)).toBeCloseTo(1 / ZOOM.maxPinchFactor, 9);
  });

  it("scales the step with the sensitivity setting, clamped to 0.25–2", () => {
    expect(wheelZoomFactor({ deltaY: -100, deltaMode: 0, ctrlKey: false }, 2)).toBeCloseTo(0.7, 6);
    expect(wheelZoomFactor({ deltaY: -100, deltaMode: 0, ctrlKey: false }, 0.5)).toBeCloseTo(0.925, 6);
    expect(clampSensitivity(9)).toBe(2);
    expect(clampSensitivity(Number.NaN)).toBe(1);
    expect(wheel(0)).toBe(1);
  });

  it("pinches on touch screens by the finger spread", () => {
    expect(pinchZoomFactor(100, 120)).toBeCloseTo(100 / 120, 9);
    expect(pinchZoomFactor(100, 1000)).toBeCloseTo(1 / ZOOM.maxPinchFactor, 9);
    expect(pinchZoomFactor(0, 100)).toBe(1);
  });
});

describe("zoom about the point under the cursor", () => {
  it("never reaches or passes the point (nor the orbit target scaled with it)", () => {
    let d = 5;
    for (let i = 0; i < 200; i++) d *= clampZoomFactor(wheel(-100), d);
    expect(d).toBeGreaterThanOrEqual(ZOOM.minApproach - 1e-9);
    expect(clampZoomFactor(0.5, ZOOM.minApproach)).toBe(1);
  });

  it("bounds zooming out", () => {
    expect(clampZoomFactor(2, 900, { maxDistance: 1000 })).toBeCloseTo(1000 / 900, 9);
    expect(clampZoomFactor(2, 1200, { maxDistance: 1000 })).toBe(1);
  });

  it("scales eye and target about the point, so the point stays under the cursor", () => {
    const pivot = [0, 0, 0] as const;
    expect(scaleAbout(pivot, [10, 0, 0], 0.85)).toEqual([8.5, 0, 0]);
    const eye = scaleAbout([1, 2, 3], [11, 2, 3], 0.5);
    expect(eye).toEqual([6, 2, 3]);
  });

  it("zooms towards the cursor ray at the target depth when nothing is under it", () => {
    const p = fallbackZoomPoint([0, 0, 0], [0, 0, -1], [0, 0, -1], [0, 0, -40]);
    expect(p).toEqual([0, 0, -40]);
    const slanted = fallbackZoomPoint([0, 0, 0], [Math.SQRT1_2, 0, -Math.SQRT1_2], [0, 0, -1], [0, 0, -10]);
    expect(slanted[2]).toBeCloseTo(-10, 9);
    // Target behind the camera: a minimum depth.
    expect(fallbackZoomPoint([0, 0, 0], [0, 0, -1], [0, 0, -1], [0, 0, 5], 2)).toEqual([0, 0, -2]);
  });
});

describe("orbit pivot", () => {
  it("prefers the selection's centre, then the point under the cursor", () => {
    expect(choosePivot({ selectionCenter: [1, 2, 3], hit: [9, 9, 9] })).toEqual({ point: [1, 2, 3], source: "selection" });
    expect(choosePivot({ selectionCenter: null, hit: [9, 9, 9] })).toEqual({ point: [9, 9, 9], source: "cursor" });
    expect(choosePivot({ selectionCenter: null, hit: null })).toBeNull();
  });
});

describe("Sığdır framing", () => {
  const view = { forward: [0, 0, -1] as const, up: [0, 1, 0] as const, fovDeg: 60, aspect: 1, padding: 1 };

  it("fits a cube exactly to the vertical field of view", () => {
    const d = fitDistance([-1, -1, -1], [1, 1, 1], view);
    // Front face (z = +1) at depth d − 1 spans ±1: d − 1 = 1 / tan 30°.
    expect(d).toBeCloseTo(1 / Math.tan(Math.PI / 6) + 1, 6);
  });

  it("frames a 12 km line model tighter than its bounding sphere would", () => {
    const min = [0, 0, -2] as const;
    const max = [12000, 40, 300] as const;
    const wide = { ...view, forward: [0, -0.5, -1] as const, aspect: 16 / 9 };
    const d = fitDistance(min, max, wide);
    const radius = new THREE.Box3(new THREE.Vector3(...min), new THREE.Vector3(...max)).getBoundingSphere(new THREE.Sphere()).radius;
    const sphereFit = radius / Math.sin(Math.PI / 6);
    expect(d).toBeLessThan(sphereFit);
    expect(d).toBeGreaterThan(6000 / Math.tan(Math.PI / 6) / (16 / 9) - 1000);
  });

  it("handles a straight top-down view", () => {
    const d = fitDistance([-5, 0, -5], [5, 1, 5], { ...view, forward: [0, -1, 0] });
    expect(Number.isFinite(d)).toBe(true);
    expect(d).toBeGreaterThan(5);
  });
});

describe("clipping planes", () => {
  it("keeps 1 m near and 1000 m far for a building seen from outside", () => {
    expect(clipPlanes({ centerDistances: [200, 200], sphereRadius: 40, boxDistances: [160, 160], orbitDistance: 200 })).toEqual({ near: 1, far: 1000 });
  });

  it("does not cut a small part at the end of a 12 km line model", () => {
    // Camera 3 m from the model box at one end, 6 km from the centre.
    const { near, far } = clipPlanes({ centerDistances: [6000, 6000], sphereRadius: 6004, boxDistances: [3, 3], orbitDistance: 3 });
    expect(near).toBeLessThanOrEqual(0.03 + 1e-9);
    expect(far).toBeGreaterThan(12000);
    expect(far / near).toBeLessThanOrEqual(1e6 + 1e-6);
  });

  it("inside a tunnel follows the orbit distance", () => {
    const { near } = clipPlanes({ centerDistances: [2000, 2000], sphereRadius: 6000, boxDistances: [0, 0], orbitDistance: 1.5 });
    expect(near).toBeCloseTo(0.015, 6);
  });
});

describe("walk speed", () => {
  it("walks at human pace in a building and faster along a long line model", () => {
    expect(walkSpeedForModel(null, WALK_SPEED)).toBe(WALK_SPEED.default);
    expect(walkSpeedForModel(80, WALK_SPEED)).toBe(WALK_SPEED.default);
    expect(walkSpeedForModel(600, WALK_SPEED)).toBe(3);
    expect(walkSpeedForModel(12000, WALK_SPEED)).toBe(WALK_SPEED.max);
  });
});

describe("CameraNavigator zoom", () => {
  function setup(opts: { hit?: THREE.Vector3 | null; selection?: THREE.Vector3 | null } = {}) {
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    const state = { target: new THREE.Vector3(0, 0, -200), eye: new THREE.Vector3(0, 0, 0), offset: new THREE.Vector3() };
    camera.position.copy(state.eye);
    const listeners = new Map<string, () => void>();
    const controls = {
      enabled: true,
      currentAction: 0,
      minDistance: 0.3,
      azimuthRotateSpeed: 1,
      polarRotateSpeed: 1,
      touches: { two: 0 },
      getPosition: (out: THREE.Vector3) => out.copy(state.eye),
      getTarget: (out: THREE.Vector3) => out.copy(state.target),
      getFocalOffset: (out: THREE.Vector3) => out.copy(state.offset),
      moveTo: (x: number, y: number, z: number) => {
        const dir = state.eye.clone().sub(state.target);
        state.target.set(x, y, z);
        state.eye.copy(state.target).add(dir);
      },
      dollyTo: (r: number) => {
        const dir = state.eye.clone().sub(state.target).normalize();
        state.eye.copy(state.target).addScaledVector(dir, r);
      },
      setFocalOffset: () => undefined,
      setOrbitPoint: (x: number, y: number, z: number) => state.target.set(x, y, z),
      addEventListener: (type: string, fn: () => void) => listeners.set(type, fn),
      removeEventListener: () => undefined,
    };
    const canvas = document.createElement("canvas");
    canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON: () => ({}) });
    const container = document.createElement("div");
    container.appendChild(canvas);
    const host: CameraNavHost = {
      controls: controls as unknown as CameraNavHost["controls"],
      camera: () => camera,
      canvas,
      scene: new THREE.Scene(),
      raycast: async () => opts.hit ?? null,
      selectionCenter: () => opts.selection ?? null,
      sceneSphere: () => null,
      markerColor: () => "#3b6fb5",
    };
    const nav = new CameraNavigator(host, container);
    return { nav, state, canvas, controls, listeners };
  }

  it("one notch moves 15 % towards the wall under the cursor, not towards a target 200 m behind it", async () => {
    const { state, canvas } = setup({ hit: new THREE.Vector3(0, 0, -5) });
    canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, clientX: 50, clientY: 50, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(state.eye.z).toBeCloseTo(-0.75, 6);
    // The target moved with the same factor about the wall point: still in front of the camera.
    expect(state.target.z).toBeLessThan(state.eye.z);
  });

  it("orbits around the selection's centre", () => {
    const { listeners, controls, state } = setup({ selection: new THREE.Vector3(3, 1, -10) });
    controls.currentAction = 1; // ROTATE
    listeners.get("controlstart")!();
    expect(state.target.toArray()).toEqual([3, 1, -10]);
  });

  it("stores the zoom sensitivity", () => {
    const { nav } = setup();
    nav.setZoomSensitivity(5);
    expect(nav.zoomSensitivity).toBe(2);
    expect(localStorage.getItem("sitekeep.bimViewer.zoomSensitivity")).toBe("2");
    localStorage.removeItem("sitekeep.bimViewer.zoomSensitivity");
  });
});
