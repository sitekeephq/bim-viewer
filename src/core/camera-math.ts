/**
 * Pure maths of the orbit camera (camera-nav.ts): wheel / pinch → zoom factor, zoom about the
 * point under the cursor, which point the orbit pivots around, framing a box and the clipping
 * planes. Vectors are plain [x, y, z] arrays so the rules can be unit tested without three.js.
 */

export type V3 = readonly [number, number, number];

/** Zoom tuning. One wheel notch moves `step` of the way to the point under the cursor. */
export const ZOOM = {
  /** Share of the distance to the point under the cursor per wheel notch (sensitivity 1). */
  step: 0.15,
  /** At most this many notches per wheel event (macOS accelerates a fast flick to deltaY 500+). */
  maxNotchesPerEvent: 1,
  /** Closest the camera gets to the point under the cursor (m). */
  minApproach: 0.05,
  /** A pinch event scales the distance by at most this factor (and at least by its inverse). */
  maxPinchFactor: 1.25,
} as const;

/** Zoom sensitivity setting (multiplies ZOOM.step). Stored per browser (localStorage). */
export const ZOOM_SENSITIVITY = { min: 0.25, max: 2, default: 1, step: 0.25 } as const;
export const ZOOM_SENSITIVITY_KEY = "sitekeep.bimViewer.zoomSensitivity";

export function clampSensitivity(value: number): number {
  if (!Number.isFinite(value)) return ZOOM_SENSITIVITY.default;
  return Math.min(ZOOM_SENSITIVITY.max, Math.max(ZOOM_SENSITIVITY.min, value));
}

export interface WheelInput {
  deltaY: number;
  /** 0 pixels, 1 lines (Firefox mouse), 2 pages. */
  deltaMode: number;
  /** A trackpad pinch arrives as a wheel event with ctrlKey (Chrome, Safari, Firefox, Edge). */
  ctrlKey: boolean;
}

/**
 * Factor the distance to the zoom point is multiplied by for one wheel event: < 1 zooms in.
 * - Mouse wheel: one notch (100 px, 3 lines or 1 page) is one `step`; a burst is capped at one notch
 *   per event, so a flick on macOS no longer jumps half the way.
 * - Trackpad two-finger scroll: small pixel deltas, the same scale (100 px = one notch), continuous.
 * - Trackpad pinch (ctrlKey): the browser's pinch scale (exp(-deltaY / 100)), so the model follows
 *   the fingers 1:1, bounded per event.
 */
export function wheelZoomFactor(e: WheelInput, sensitivity = 1): number {
  if (!e.deltaY || !Number.isFinite(e.deltaY)) return 1;
  const sens = clampSensitivity(sensitivity);
  if (e.ctrlKey) {
    const f = Math.exp((e.deltaY / 100) * sens);
    return Math.min(ZOOM.maxPinchFactor, Math.max(1 / ZOOM.maxPinchFactor, f));
  }
  const perNotch = e.deltaMode === 1 ? 3 : e.deltaMode === 2 ? 1 : 100;
  // Chrome and Firefox on macOS report a mouse wheel tick as a multiple of 4.000244140625 px
  // (the same test as Mapbox GL): one notch, not 4 % of one as for trackpad scrolling.
  const macWheelTick = e.deltaMode === 0 && isMacWheelTick(e.deltaY);
  const raw = macWheelTick ? Math.sign(e.deltaY) : e.deltaY / perNotch;
  const notches = Math.max(-ZOOM.maxNotchesPerEvent, Math.min(ZOOM.maxNotchesPerEvent, raw));
  // In and out are symmetric in log space: one notch in and one out end where they started.
  const k = -Math.log(1 - ZOOM.step * sens);
  return Math.exp(notches * k);
}

const MAC_WHEEL_TICK = 4.000244140625;
export function isMacWheelTick(deltaY: number): boolean {
  if (!deltaY) return false;
  const n = Math.abs(deltaY) / MAC_WHEEL_TICK;
  return Math.abs(n - Math.round(n)) < 1e-6;
}

/** Two-finger pinch on a touch screen: distance factor from the finger spread (fingers apart → < 1). */
export function pinchZoomFactor(previousSpread: number, spread: number): number {
  if (!(previousSpread > 0) || !(spread > 0)) return 1;
  const f = previousSpread / spread;
  return Math.min(ZOOM.maxPinchFactor, Math.max(1 / ZOOM.maxPinchFactor, f));
}

/**
 * Bounds a zoom factor so the camera never gets closer than `minApproach` to the zoom point (it
 * never passes through it, nor through the orbit point, which is scaled by the same factor) and never
 * further than `maxDistance` from it.
 */
export function clampZoomFactor(factor: number, distance: number, opts: { minApproach?: number; maxDistance?: number } = {}): number {
  if (!Number.isFinite(factor) || factor <= 0 || !(distance > 0)) return 1;
  const minApproach = opts.minApproach ?? ZOOM.minApproach;
  const maxDistance = opts.maxDistance ?? Infinity;
  let f = factor;
  if (f < 1 && distance * f < minApproach) f = Math.min(1, minApproach / distance);
  if (f > 1 && distance * f > maxDistance) f = Math.max(1, maxDistance / distance);
  return f;
}

/** Scales `p` about `pivot`: pivot + factor · (p − pivot). Zooming moves eye and target this way. */
export function scaleAbout(pivot: V3, p: V3, factor: number): [number, number, number] {
  return [pivot[0] + (p[0] - pivot[0]) * factor, pivot[1] + (p[1] - pivot[1]) * factor, pivot[2] + (p[2] - pivot[2]) * factor];
}

/**
 * Point the orbit turns around: the selected elements' centre while something is selected, else
 * the model point under the cursor, else the current orbit target (null: keep it).
 */
export function choosePivot(opts: { selectionCenter: V3 | null; hit: V3 | null }): { point: V3; source: "selection" | "cursor" } | null {
  if (opts.selectionCenter) return { point: opts.selectionCenter, source: "selection" };
  if (opts.hit) return { point: opts.hit, source: "cursor" };
  return null;
}

/**
 * Zoom point when nothing is under the cursor: along the cursor ray, at the depth of the orbit
 * target (its distance along the view direction), never closer than `minDepth`. `ray` and
 * `forward` are unit vectors.
 */
export function fallbackZoomPoint(eye: V3, ray: V3, forward: V3, target: V3, minDepth = 1): [number, number, number] {
  const depth = Math.max(minDepth, dot(sub(target, eye), forward));
  const cos = Math.max(0.05, dot(ray, forward));
  const t = depth / cos;
  return [eye[0] + ray[0] * t, eye[1] + ray[1] * t, eye[2] + ray[2] * t];
}

/**
 * Distance from the box centre at which a perspective camera looking along `forward` (with `up`)
 * sees the whole box, with `padding` (1.1 = 10 % margin). Checks every corner, so a long line model
 * seen at an angle is framed tightly instead of by its bounding sphere.
 */
export function fitDistance(
  min: V3,
  max: V3,
  view: { forward: V3; up: V3; fovDeg: number; aspect: number; padding?: number; minDistance?: number },
): number {
  const f = normalize(view.forward);
  let side = cross(f, view.up);
  // Looking straight along `up` (plan view from the top): any horizontal side axis will do.
  if (Math.hypot(side[0], side[1], side[2]) < 1e-6) side = cross(f, Math.abs(f[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]);
  const right = normalize(side);
  const up = cross(right, f);
  const center: V3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const tanV = Math.tan(((view.fovDeg * Math.PI) / 180) / 2);
  const tanH = tanV * Math.max(1e-3, view.aspect);
  const pad = view.padding ?? 1.1;
  let d = view.minDistance ?? 0.5;
  for (let i = 0; i < 8; i++) {
    const c: V3 = [i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]];
    const rel = sub(c, center);
    const x = Math.abs(dot(rel, right));
    const y = Math.abs(dot(rel, up));
    const z = dot(rel, f);
    d = Math.max(d, (pad * x) / tanH - z, (pad * y) / tanV - z, -z + 0.1);
  }
  return d;
}

/** That Open's camera far plane (m); clipping only ever grows past it. */
export const DEFAULT_FAR = 1000;
/** That Open's perspective near plane (m); never larger. */
export const DEFAULT_NEAR = 1;
export const MIN_NEAR = 0.001;
/** Largest far/near ratio kept, so the depth buffer still separates surfaces. */
export const MAX_DEPTH_RATIO = 1e6;

/**
 * Near and far planes for the loaded models. Far reaches past the farthest model point from the
 * camera; near follows how close the nearest geometry can be: the distance to the models' box, or
 * inside it (a tunnel, a building) the orbit distance, which zooming keeps proportional to the
 * point being looked at. A 12 km line model zoomed onto a 0.4 m part at one end is no longer cut
 * by a 1 m near plane, and far/near stays within MAX_DEPTH_RATIO.
 */
export function clipPlanes(opts: {
  /** Camera distance to the models' bounding-sphere centre, now and where it is moving to. */
  centerDistances: number[];
  sphereRadius: number;
  /** Camera distance to the models' box (0 inside), now and where it is moving to. */
  boxDistances: number[];
  /** Orbit distance (camera to target). */
  orbitDistance: number;
  orthographic?: boolean;
}): { near: number; far: number } {
  const farthest = Math.max(...opts.centerDistances);
  const far = Math.max(DEFAULT_FAR, (farthest + opts.sphereRadius) * 1.2);
  const closest = Math.min(...opts.boxDistances);
  const basis = closest > 0 ? Math.max(closest, Math.min(opts.orbitDistance, Math.min(...opts.centerDistances))) : opts.orbitDistance;
  let near = Math.min(DEFAULT_NEAR, Math.max(MIN_NEAR, (Number.isFinite(basis) ? basis : 100) * 0.01));
  near = Math.max(near, far / MAX_DEPTH_RATIO);
  if (opts.orthographic) near = Math.min(near, 0.1);
  return { near, far };
}

/** Default walking speed (m/s) for the model size: human pace in a building, faster along a long line model. */
export function walkSpeedForModel(diagonal: number | null, range: { min: number; max: number; default: number }): number {
  if (!diagonal || !Number.isFinite(diagonal) || diagonal <= 150) return range.default;
  const v = range.default * (diagonal / 150) ** 0.5;
  return Math.min(range.max, Math.max(range.default, Math.round(v * 2) / 2));
}

function sub(a: V3, b: V3): [number, number, number] {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function dot(a: V3, b: V3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function cross(a: V3, b: V3): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function normalize(a: V3): [number, number, number] {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}
