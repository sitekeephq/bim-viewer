/**
 * Orbit navigation on top of camera-controls (That Open's OrthoPerspectiveCamera):
 *
 * - Wheel, trackpad and pinch zoom towards the model point under the cursor (or between the
 *   fingers), a fixed share of the distance to that point per notch, smoothed by camera-controls'
 *   transition. Eye and orbit target are scaled about the point, so the camera never passes
 *   through it or the target. camera-controls' own wheel / two-finger dolly scaled with the
 *   distance to the orbit target: with the target far behind a wall one notch flew through it.
 * - Orbiting turns around the selected elements' centre while something is selected, else around
 *   the model point under the pointer; a small marker shows the pivot while turning.
 *
 * The pivot is set with camera-controls' focal offset (the camera does not move). Once the camera
 * rests the offset is folded back into a plain eye / target pair on the view axis, so viewpoints,
 * saved views and the tools keep reading a camera without an offset.
 */
import CameraControls from "camera-controls";
import * as THREE from "three";
import {
  clampSensitivity,
  clampZoomFactor,
  choosePivot,
  fallbackZoomPoint,
  pinchZoomFactor,
  scaleAbout,
  wheelZoomFactor,
  ZOOM,
  ZOOM_SENSITIVITY_KEY,
  type V3,
} from "./camera-math.js";

export interface CameraNavHost {
  readonly controls: CameraControls;
  readonly camera: () => THREE.PerspectiveCamera | THREE.OrthographicCamera;
  readonly canvas: HTMLCanvasElement;
  readonly scene: THREE.Scene;
  /** Model point under a client position, or null. */
  raycast(clientX: number, clientY: number): Promise<THREE.Vector3 | null>;
  /** Centre of the selected elements' box, or null. */
  selectionCenter(): THREE.Vector3 | null;
  /** Bounding sphere of the loaded models, or null. */
  sceneSphere(): THREE.Sphere | null;
  /** Accent colour for the pivot marker. */
  markerColor(): string;
}

/** A cached zoom point stays valid while the cursor stays put during one wheel gesture. */
const GESTURE_MS = 600;
const CURSOR_SLOP_PX = 4;
/** Pivot marker radius as a share of the visible height. */
const MARKER_SCALE = 0.007;

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();

export class CameraNavigator {
  /** Pivot on the point under the pointer when nothing is selected (default on). */
  pivotOnCursor = true;
  private sensitivity = 1;
  private readonly marker: THREE.Mesh;
  private zoomPoint: { x: number; y: number; point: THREE.Vector3; at: number } | null = null;
  private pending: { factor: number; x: number; y: number } | null = null;
  private down: { x: number; y: number } | null = null;
  private readonly touches = new Map<number, { x: number; y: number }>();
  private pinch: { spread: number; point: THREE.Vector3 | null; token: number } | null = null;
  private pivotToken = 0;
  private hideTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    private readonly host: CameraNavHost,
    private readonly container: HTMLElement,
  ) {
    this.sensitivity = readSensitivity();
    this.marker = new THREE.Mesh(
      new THREE.SphereGeometry(1, 20, 14),
      new THREE.MeshBasicMaterial({ color: host.markerColor(), depthTest: false, depthWrite: false, transparent: true, opacity: 0.9 }),
    );
    this.marker.name = "orbit-pivot";
    this.marker.renderOrder = 20;
    this.marker.visible = false;
    this.marker.raycast = () => undefined;
    host.scene.add(this.marker);
    this.configure();
    // Capture on the container: runs before camera-controls' listeners on the canvas.
    container.addEventListener("wheel", this.onWheel, { capture: true, passive: false });
    container.addEventListener("pointerdown", this.onPointerDown, { capture: true });
    container.addEventListener("pointermove", this.onPointerMove, { capture: true });
    container.addEventListener("pointerup", this.onPointerUp, { capture: true });
    container.addEventListener("pointercancel", this.onPointerUp, { capture: true });
    host.controls.addEventListener("controlstart", this.onControlStart);
    host.controls.addEventListener("controlend", this.onControlEnd);
    host.controls.addEventListener("update", this.onUpdate);
    host.controls.addEventListener("rest", this.onRest);
  }

  /**
   * Two fingers pan; the pinch itself is ours (zoom about the point between the fingers).
   * That Open resets the touch actions when the projection changes: called again then.
   */
  configure() {
    const controls = this.host.controls;
    controls.touches.two = CameraControls.ACTION.TOUCH_TRUCK;
    // setOrbitPoint and the zoom's dollyTo are clamped by minDistance.
    controls.minDistance = Math.min(controls.minDistance, 1e-3);
  }

  get zoomSensitivity(): number {
    return this.sensitivity;
  }

  setZoomSensitivity(value: number) {
    this.sensitivity = clampSensitivity(value);
    try {
      localStorage.setItem(ZOOM_SENSITIVITY_KEY, String(this.sensitivity));
    } catch {
      // Storage blocked (private mode): the setting lasts for this page.
    }
  }

  /** Current orbit pivot: the selection's centre while something is selected, else null. */
  selectionPivot(): THREE.Vector3 | null {
    return this.host.selectionCenter();
  }

  // ------------------------------------------------------------------ zoom

  /** Zooms about a world point by `factor` (< 1 closer). Perspective: eye and target scale about it. */
  zoomAbout(point: THREE.Vector3, factor: number, smooth = true) {
    const controls = this.host.controls;
    const camera = this.host.camera();
    if (camera instanceof THREE.OrthographicCamera) return this.zoomOrtho(point, factor, smooth);
    const offset = controls.getFocalOffset(_v3, true);
    const eye = offset.lengthSq() > 1e-12 ? _v1.copy(camera.position) : controls.getPosition(_v1, true);
    const sphere = this.host.sceneSphere();
    const distance = eye.distanceTo(point);
    const maxDistance = sphere ? Math.max(sphere.radius * 10 + point.distanceTo(sphere.center), 1000) : Infinity;
    const f = clampZoomFactor(factor, distance, { minApproach: ZOOM.minApproach, maxDistance });
    if (f === 1) return;
    const target = controls.getTarget(_v2, true);
    const radius = controls.getPosition(new THREE.Vector3(), true).distanceTo(target);
    const t = scaleAbout(toV3(point), toV3(target), f);
    void controls.moveTo(t[0], t[1], t[2], smooth);
    void controls.dollyTo(radius * f, smooth);
    if (offset.lengthSq() > 1e-12) void controls.setFocalOffset(offset.x * f, offset.y * f, offset.z * f, smooth);
  }

  /** Orthographic (plan): zoom changes the camera's zoom; the target shifts so the point stays put. */
  private zoomOrtho(point: THREE.Vector3, factor: number, smooth: boolean) {
    const controls = this.host.controls as CameraControls & { _zoomEnd?: number };
    const camera = this.host.camera() as THREE.OrthographicCamera;
    const zoom = controls._zoomEnd ?? camera.zoom;
    const next = Math.min(1e4, Math.max(1e-3, zoom / factor));
    const f = zoom / next;
    if (Math.abs(f - 1) < 1e-9) return;
    const target = controls.getTarget(_v2, true);
    // Move only within the view plane.
    const forward = camera.getWorldDirection(_v3);
    const shift = _v1.copy(point).sub(target);
    shift.addScaledVector(forward, -shift.dot(forward)).multiplyScalar(1 - f);
    void controls.zoomTo(next, smooth);
    void controls.moveTo(target.x + shift.x, target.y + shift.y, target.z + shift.z, smooth);
  }

  private onWheel = (e: WheelEvent) => {
    if (this.disposed || e.target !== this.host.canvas || !this.host.controls.enabled) return;
    e.preventDefault();
    e.stopPropagation();
    const factor = wheelZoomFactor(e, this.sensitivity);
    if (factor === 1) return;
    const camera = this.host.camera();
    if (camera instanceof THREE.OrthographicCamera) {
      this.zoomAbout(this.cursorOnTargetPlane(e.clientX, e.clientY), factor);
      return;
    }
    const cached = this.zoomPoint;
    const now = performance.now();
    if (cached && now - cached.at < GESTURE_MS && Math.hypot(cached.x - e.clientX, cached.y - e.clientY) <= CURSOR_SLOP_PX) {
      cached.at = now;
      this.zoomAbout(cached.point, factor);
      return;
    }
    // Wait for the raycast (a few ms); notches meanwhile add up.
    if (this.pending) {
      this.pending.factor *= factor;
      return;
    }
    this.pending = { factor, x: e.clientX, y: e.clientY };
    const { x, y } = this.pending;
    void this.host
      .raycast(x, y)
      .catch(() => null)
      .then((hit) => {
        const pending = this.pending;
        this.pending = null;
        if (this.disposed || !pending) return;
        const point = hit ?? this.fallbackPoint(x, y);
        this.zoomPoint = { x, y, point, at: performance.now() };
        this.zoomAbout(point, pending.factor);
      });
  };

  /** Along the cursor ray at the orbit target's depth (nothing under the cursor). */
  private fallbackPoint(clientX: number, clientY: number): THREE.Vector3 {
    const camera = this.host.camera();
    const ray = this.rayThrough(clientX, clientY);
    const forward = camera.getWorldDirection(new THREE.Vector3());
    const target = this.host.controls.getTarget(new THREE.Vector3(), true);
    const p = fallbackZoomPoint(toV3(camera.position), toV3(ray.direction), toV3(forward), toV3(target), ZOOM.minApproach * 20);
    return new THREE.Vector3(...p);
  }

  private cursorOnTargetPlane(clientX: number, clientY: number): THREE.Vector3 {
    const camera = this.host.camera();
    const ray = this.rayThrough(clientX, clientY);
    const forward = camera.getWorldDirection(new THREE.Vector3());
    const target = this.host.controls.getTarget(new THREE.Vector3(), true);
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(forward, target);
    return ray.intersectPlane(plane, new THREE.Vector3()) ?? target;
  }

  private rayThrough(clientX: number, clientY: number): THREE.Ray {
    const rect = this.host.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(ndc, this.host.camera());
    return raycaster.ray;
  }

  // ------------------------------------------------------------------ pointers (pivot, pinch)

  private onPointerDown = (e: PointerEvent) => {
    if (e.target !== this.host.canvas) return;
    this.down = { x: e.clientX, y: e.clientY };
    if (e.pointerType !== "touch") return;
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.touches.size === 2) this.startPinch();
    else this.pinch = null;
  };

  private onPointerMove = (e: PointerEvent) => {
    if (e.pointerType !== "touch" || !this.touches.has(e.pointerId)) return;
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const pinch = this.pinch;
    if (!pinch || this.touches.size !== 2 || !this.host.controls.enabled) return;
    const spread = this.spread();
    const factor = pinchZoomFactor(pinch.spread, spread);
    pinch.spread = spread;
    if (factor === 1) return;
    const camera = this.host.camera();
    if (camera instanceof THREE.OrthographicCamera) {
      const mid = this.midpoint();
      this.zoomAbout(this.cursorOnTargetPlane(mid.x, mid.y), factor, false);
      return;
    }
    if (!pinch.point) {
      const mid = this.midpoint();
      pinch.point = this.fallbackPoint(mid.x, mid.y);
    }
    this.zoomAbout(pinch.point, factor, false);
  };

  private onPointerUp = (e: PointerEvent) => {
    if (e.pointerType !== "touch") return;
    this.touches.delete(e.pointerId);
    if (this.touches.size !== 2) this.pinch = null;
  };

  private startPinch() {
    const token = ++this.pivotToken;
    this.pinch = { spread: this.spread(), point: null, token };
    this.hideMarker();
    if (this.host.camera() instanceof THREE.OrthographicCamera) return;
    const mid = this.midpoint();
    void this.host
      .raycast(mid.x, mid.y)
      .catch(() => null)
      .then((hit) => {
        if (hit && this.pinch?.token === token && !this.pinch.point) this.pinch.point = hit;
      });
  }

  private spread(): number {
    const [a, b] = [...this.touches.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  }

  private midpoint(): { x: number; y: number } {
    const [a, b] = [...this.touches.values()];
    if (!a || !b) return a ?? { x: 0, y: 0 };
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  }

  private isRotating(): boolean {
    const action = this.host.controls.currentAction;
    return (action & CameraControls.ACTION.ROTATE) === CameraControls.ACTION.ROTATE || (action & CameraControls.ACTION.TOUCH_ROTATE) === CameraControls.ACTION.TOUCH_ROTATE;
  }

  private onControlStart = () => {
    // The camera moves: the cached zoom point is no longer under the cursor.
    this.zoomPoint = null;
    if (!this.isRotating() || this.host.camera() instanceof THREE.OrthographicCamera) return;
    const controls = this.host.controls;
    // Plan view and other modes that switch rotation off.
    if (controls.azimuthRotateSpeed === 0 && controls.polarRotateSpeed === 0) return;
    const token = ++this.pivotToken;
    const pivot = choosePivot({ selectionCenter: maybeV3(this.host.selectionCenter()), hit: null });
    if (pivot) {
      this.setPivot(new THREE.Vector3(...pivot.point));
      return;
    }
    if (!this.pivotOnCursor || !this.down) return;
    void this.host
      .raycast(this.down.x, this.down.y)
      .catch(() => null)
      .then((hit) => {
        if (this.disposed || token !== this.pivotToken || !hit || !this.isRotating()) return;
        this.setPivot(hit);
      });
  };

  /** Orbit around `point` from now on, without moving the camera. */
  setPivot(point: THREE.Vector3) {
    const controls = this.host.controls;
    const camera = this.host.camera();
    if (camera.position.distanceTo(point) < ZOOM.minApproach) return;
    const min = controls.minDistance;
    controls.minDistance = 1e-4;
    controls.setOrbitPoint(point.x, point.y, point.z);
    controls.minDistance = min;
    this.showMarker(point);
  }

  private onControlEnd = () => {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    // The turn eases out after release; "rest" hides it, this is the fallback.
    this.hideTimer = setTimeout(() => this.hideMarker(), 700);
  };

  private onUpdate = () => {
    if (!this.marker.visible) return;
    const camera = this.host.camera();
    const height =
      camera instanceof THREE.OrthographicCamera
        ? (camera.top - camera.bottom) / camera.zoom
        : 2 * camera.position.distanceTo(this.marker.position) * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
    this.marker.scale.setScalar(Math.max(1e-4, height * MARKER_SCALE));
  };

  private onRest = () => {
    if (this.host.controls.currentAction !== CameraControls.ACTION.NONE || this.touches.size) return;
    this.hideMarker();
    this.settle();
  };

  private showMarker(point: THREE.Vector3) {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
    this.marker.position.copy(point);
    (this.marker.material as THREE.MeshBasicMaterial).color.set(this.host.markerColor());
    this.marker.visible = true;
    this.onUpdate();
  }

  private hideMarker() {
    this.marker.visible = false;
  }

  /** True while the pivot marker shows (orbiting). */
  get markerVisible(): boolean {
    return this.marker.visible;
  }

  /**
   * Folds a pivot's focal offset back into a plain eye / target pair (target on the view axis at
   * the pivot's depth). Nothing moves on screen.
   */
  settle() {
    const controls = this.host.controls;
    const offset = controls.getFocalOffset(_v3, true);
    if (offset.lengthSq() < 1e-12) return;
    if (controls.currentAction !== CameraControls.ACTION.NONE) return;
    controls.update(0);
    const camera = this.host.camera();
    camera.updateMatrixWorld();
    const eye = camera.position.clone();
    const forward = camera.getWorldDirection(new THREE.Vector3());
    const target = controls.getTarget(new THREE.Vector3(), true);
    const depth = Math.max(ZOOM.minApproach * 2, target.clone().sub(eye).dot(forward));
    const t = eye.clone().addScaledVector(forward, depth);
    void controls.setFocalOffset(0, 0, 0, false);
    void controls.setLookAt(eye.x, eye.y, eye.z, t.x, t.y, t.z, false);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.hideTimer) clearTimeout(this.hideTimer);
    const c = this.container;
    c.removeEventListener("wheel", this.onWheel, { capture: true });
    c.removeEventListener("pointerdown", this.onPointerDown, { capture: true });
    c.removeEventListener("pointermove", this.onPointerMove, { capture: true });
    c.removeEventListener("pointerup", this.onPointerUp, { capture: true });
    c.removeEventListener("pointercancel", this.onPointerUp, { capture: true });
    const controls = this.host.controls;
    controls.removeEventListener("controlstart", this.onControlStart);
    controls.removeEventListener("controlend", this.onControlEnd);
    controls.removeEventListener("update", this.onUpdate);
    controls.removeEventListener("rest", this.onRest);
    this.marker.removeFromParent();
    this.marker.geometry.dispose();
    (this.marker.material as THREE.Material).dispose();
  }
}

function readSensitivity(): number {
  try {
    const raw = localStorage.getItem(ZOOM_SENSITIVITY_KEY);
    return raw === null ? 1 : clampSensitivity(Number(raw));
  } catch {
    return 1;
  }
}

function toV3(v: THREE.Vector3): V3 {
  return [v.x, v.y, v.z];
}

function maybeV3(v: THREE.Vector3 | null): V3 | null {
  return v ? toV3(v) : null;
}
