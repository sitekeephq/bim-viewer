import * as THREE from "three";
import { describe, expect, it } from "vitest";
import { RENDER_GRACE_MS, frameStamp, renderOnDemand, type OnDemandRenderer } from "../src/core/render-on-demand";

function setup() {
  let t = 0;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  scene.add(mesh);
  let drawn = 0;
  const renderer: OnDemandRenderer = {
    mode: 1,
    needsUpdate: false,
    // SimpleRenderer.update: MANUAL mode draws only when needsUpdate is set.
    update() {
      if (this.mode === 0 && !this.needsUpdate) return;
      this.needsUpdate = false;
      drawn++;
    },
    three: { domElement: { width: 100, height: 50 } as HTMLCanvasElement, clippingPlanes: [], getPixelRatio: () => 1 },
  };
  const od = renderOnDemand({ renderer, scene: () => scene, camera: () => camera, now: () => t });
  const tick = (n = 1) => {
    for (let i = 0; i < n; i++) {
      t += 16;
      renderer.update(0.016);
    }
  };
  return { scene, camera, mesh, renderer, od, tick, drawn: () => drawn, advance: (ms: number) => (t += ms) };
}

describe("render on demand", () => {
  it("stops drawing once nothing changes and draws again when the camera or the scene changes", () => {
    const s = setup();
    s.advance(RENDER_GRACE_MS);
    s.tick(3);
    const idle = s.drawn();
    s.tick(10);
    expect(s.drawn()).toBe(idle);

    s.camera.position.x += 1;
    s.tick();
    expect(s.drawn()).toBe(idle + 1);
    s.tick(5);
    expect(s.drawn()).toBe(idle + 1);

    s.mesh.visible = false;
    s.tick();
    s.mesh.visible = true;
    s.tick();
    s.mesh.material.opacity = 0.5;
    s.tick();
    s.scene.add(new THREE.Group());
    s.tick();
    s.mesh.geometry.attributes.position!.needsUpdate = true;
    s.tick();
    expect(s.drawn()).toBe(idle + 6);
  });

  it("draws for the grace period after invalidate, and at once when a tool calls update() itself", () => {
    const s = setup();
    s.advance(RENDER_GRACE_MS);
    s.tick(2);
    const idle = s.drawn();
    s.od.invalidate();
    s.tick(Math.floor(RENDER_GRACE_MS / 16));
    expect(s.drawn() - idle).toBeGreaterThanOrEqual(Math.floor(RENDER_GRACE_MS / 16) - 1);
    s.tick(3);
    const after = s.drawn();
    s.tick(3);
    expect(s.drawn()).toBe(after);
    s.renderer.update();
    expect(s.drawn()).toBe(after + 1);
  });

  it("restores the renderer on dispose", () => {
    const s = setup();
    expect(s.renderer.mode).toBe(0);
    s.od.dispose();
    expect(s.renderer.mode).toBe(1);
    const before = s.drawn();
    s.renderer.update(0.016);
    expect(s.drawn()).toBe(before + 1);
  });

  it("stamps the camera, canvas size and clipping planes", () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const three = { domElement: { width: 10, height: 10 } as HTMLCanvasElement, clippingPlanes: [new THREE.Plane()], getPixelRatio: () => 1 };
    const a = [...frameStamp(scene, camera, three)];
    three.clippingPlanes[0]!.constant = 2;
    expect(frameStamp(scene, camera, three)).not.toEqual(a);
  });
});
