/**
 * Render on demand. That Open's renderer draws the whole scene on every animation frame (AUTO mode),
 * also when nothing moves. A converted Revit model with 11 M triangles then kept the GPU busy all the
 * time once it was loaded, and every extra render (a tool asking for one on mouse move) made orbiting
 * stutter. Here a frame is drawn only when something changed since the last one:
 *
 * - the camera, the canvas size, the clipping planes or anything in the scene moved, appeared, hid or
 *   changed its geometry / material (a stamp of numbers compared frame to frame; cheap: a few thousand
 *   numbers for a model of hundreds of tiles), or
 * - something asked for it: `invalidate()` (Fragments updates, input on the canvas) keeps drawing for a
 *   short grace period, for changes the stamp cannot see (shader uniforms, async work landing), or
 * - a tool called `renderer.update()` itself (no frame delta): drawn at once, as before.
 */
import type * as THREE from "three";

/** Frames are still drawn this long after an invalidation. */
export const RENDER_GRACE_MS = 600;

/** The part of That Open's renderer used here (SimpleRenderer). */
export interface OnDemandRenderer {
  mode: number;
  needsUpdate: boolean;
  update(delta?: number): void;
  three: { domElement: HTMLCanvasElement; clippingPlanes: THREE.Plane[]; getPixelRatio(): number };
}

export interface OnDemandHost {
  renderer: OnDemandRenderer;
  scene(): THREE.Scene;
  camera(): THREE.Camera;
  now?(): number;
}

type Stampable = THREE.Object3D & {
  isMesh?: boolean;
  isLine?: boolean;
  isPoints?: boolean;
  geometry?: THREE.BufferGeometry;
  material?: THREE.Material | THREE.Material[];
};

const groupIds = new WeakMap<object, number>();
let nextGroupId = 1;
/** Identity as a number (materials; groups, which Fragments rebuilds as a new array). */
function idOf(groups: object): number {
  let id = groupIds.get(groups);
  if (!id) groupIds.set(groups, (id = nextGroupId++));
  return id;
}

function pushMaterial(out: number[], m: THREE.Material) {
  const c = (m as THREE.Material & { color?: THREE.Color }).color;
  out.push(idOf(m), m.version, m.visible ? 1 : 0, m.opacity, c ? c.r + c.g * 2 + c.b * 4 : -1);
}

/** Everything about the frame that a render would show differently, as numbers. */
export function frameStamp(scene: THREE.Scene, camera: THREE.Camera, renderer: OnDemandRenderer["three"], out: number[] = []): number[] {
  out.length = 0;
  const canvas = renderer.domElement;
  out.push(canvas.width, canvas.height, renderer.getPixelRatio());
  out.push(...camera.position.toArray(), ...camera.quaternion.toArray(), ...camera.projectionMatrix.elements);
  out.push((camera as THREE.PerspectiveCamera).zoom ?? 1);
  for (const plane of renderer.clippingPlanes ?? []) out.push(plane.normal.x, plane.normal.y, plane.normal.z, plane.constant);
  const bg = scene.background as THREE.Color | null;
  out.push(bg && (bg as THREE.Color).isColor ? bg.getHex() : bg ? -2 : -1);
  scene.traverseVisible((object) => {
    const o = object as Stampable;
    out.push(o.id, o.children.length, ...o.position.toArray(), ...o.quaternion.toArray(), ...o.scale.toArray());
    if (!(o.isMesh || o.isLine || o.isPoints) || !o.geometry) return;
    const g = o.geometry;
    out.push(g.id, g.index?.version ?? -1, g.drawRange.start, g.drawRange.count, idOf(g.groups), g.groups.length);
    for (const name in g.attributes) out.push((g.attributes[name] as THREE.BufferAttribute).version ?? 0);
    const m = o.material;
    if (Array.isArray(m)) for (const one of m) pushMaterial(out, one);
    else if (m) pushMaterial(out, m);
  });
  return out;
}

function same(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && !(Number.isNaN(a[i]) && Number.isNaN(b[i]))) return false;
  return true;
}

/** Switches the renderer to drawing on demand; returns invalidate (draw for a short while) and dispose. */
export function renderOnDemand(host: OnDemandHost): { invalidate(): void; dispose(): void } {
  const { renderer } = host;
  const now = host.now ?? (() => performance.now());
  const original = renderer.update.bind(renderer);
  const previousMode = renderer.mode;
  let until = now() + RENDER_GRACE_MS;
  let last: number[] = [];
  let next: number[] = [];
  const invalidate = () => {
    until = Math.max(until, now() + RENDER_GRACE_MS);
  };
  // MANUAL: SimpleRenderer.update draws only when needsUpdate is set.
  renderer.mode = 0;
  renderer.update = (delta?: number) => {
    // The components loop passes the frame delta; a tool calling update() itself wants a frame now.
    const direct = delta === undefined;
    if (direct) invalidate();
    next = frameStamp(host.scene(), host.camera(), renderer.three, next);
    const changed = !same(next, last);
    if (direct || changed || renderer.needsUpdate || now() < until) {
      renderer.needsUpdate = true;
      original(delta);
      [last, next] = [next, last];
    }
  };
  return {
    invalidate,
    dispose() {
      renderer.update = original;
      renderer.mode = previousMode;
    },
  };
}
