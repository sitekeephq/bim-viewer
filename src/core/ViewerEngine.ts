/**
 * Thin wrapper around That Open Components 3.x: one world, federated Fragments models,
 * click selection, properties, pins and BCF-style viewpoints.
 */
import { vt } from "../i18n.js";
import * as OBC from "@thatopen/components";
import * as OBF from "@thatopen/components-front";
import { LodMode } from "@thatopen/fragments";
import * as THREE from "three";
import { cutBaseUnderOverlaysIn } from "./overlay-groups.js";
import { renderOnDemand } from "./render-on-demand.js";
import { CameraNavigator } from "./camera-nav.js";
import { clipPlanes, DEFAULT_FAR, DEFAULT_NEAR, fitDistance } from "./camera-math.js";
import { robustFitBox, type Box } from "./fit-box.js";
import { indexModel, type ElementRecord } from "./element-index.js";
import { lookTarget, revitViewItems, sceneDirection, type RevitViewCamera, type RevitViews, type RevitViewsRow } from "./revit-views.js";
import { sortStoreys } from "../tools/storeys.js";
import { rebaseViewpoint, type IssueViewpoint, type LoadProgress, type LoadStage, type Vec3, type ViewerEngineOptions, type ViewpointMeasurement, type ViewpointSections, type ViewpointVisibility, type ViewRule } from "./types.js";

export interface SelectedItem {
  modelId: string;
  localId: number;
  globalId: string | null;
  category: string | null;
  name: string | null;
  /** Name of the IfcBuildingStorey the element is contained in, when known. */
  storey: string | null;
  /** Attribute groups for the properties panel: group name → [label, value][] */
  groups: { name: string; rows: [string, string][] }[];
  /**
   * Why the element is drawn only approximately (reason code the host gave with `setApproximate`, e.g. "box");
   * null or missing: drawn with its own shape, or not known.
   */
  approximate?: string | null;
}

type World = OBC.SimpleWorld<OBC.SimpleScene, OBC.OrthoPerspectiveCamera, OBC.SimpleRenderer>;

/** Viewer state that travels with viewpoints next to the camera: section planes / box and measurements (viewer/tools.ts). */
export interface ViewpointExtrasSource {
  save(): Promise<{ sections?: ViewpointSections; measurements?: ViewpointMeasurement[] }>;
  /** `hidden`: the viewpoint hides elements (BCF visibility), so the tools offer "show all". */
  apply(state: { sections?: ViewpointSections; measurements?: ViewpointMeasurement[]; hidden?: boolean }): Promise<void>;
  /** Elements were hidden or isolated with the tools: the viewpoint should save visibility. */
  visibilityChanged?(): boolean;
  dispose(): void;
}

/** Largest visibility exception list a viewpoint keeps (the server accepts 20 000). */
const MAX_VISIBILITY_GUIDS = 20000;

/**
 * Fragments scales its distance thresholds by `graphicsQuality * -1.5 + 2`.
 * At 4/3 that factor is 0, so a far camera no longer deletes small cladding
 * or draws it as wires. The red frame behind it was showing through, then
 * vanishing again on zoom. Frustum culling stays. 4/3 is not clamped.
 */
const SOLID_AT_ANY_DISTANCE = 4 / 3;

/** Overall percent at the end of downloading and of reading (the rest is drawing). */
const LOAD_SHARE = { download: 60, read: 80 } as const;
/** Time constant of the drawing percent (no count comes from the worker): ~63 % of the way after it. */
const DRAW_CREEP_MS = 4000;
/** Order of the Fragments worker's loading stages within "reading". */
const READ_STEPS: Record<string, number> = { decompressing: 0, parsing: 1, generating: 2 };
/** Longest wait for the first full draw of a loaded model. */
const DRAW_WAIT_MS = 20_000;

/** How far the ground grid sits under the lowest model (metres). */
const GRID_GAP = 0.1;

const _eye = new THREE.Vector3();
const _target = new THREE.Vector3();

export class ViewerEngine {
  /** Loads in flight, by model id (load). */
  private readonly loading = new Map<string, Promise<void>>();
  readonly components = new OBC.Components();
  readonly world: World;
  readonly fragments: OBC.FragmentsManager;
  readonly highlighter: OBF.Highlighter;
  /** Bounding sphere of the loaded models (placeGrid), for the far plane. */
  private sceneSphere: THREE.Sphere | null = null;
  private sceneBox: THREE.Box3 | null = null;
  /** Centre of the selected elements' box (the orbit pivot while something is selected). */
  private selectionCenter: THREE.Vector3 | null = null;
  private selectionToken = 0;
  /** Wheel / pinch zoom to the cursor and the orbit pivot (camera-nav.ts); null with zoomToCursor: false. */
  nav: CameraNavigator | null = null;
  private readonly pins = new THREE.Group();
  private readonly clashMarker = new THREE.Group();
  /** BCF lines / points of the applied viewpoint. */
  private readonly bcfLines = new THREE.Group();
  /** Highlighter styles used for BCF colouring (cleared on the next viewpoint). */
  private readonly bcfStyles = new Set<string>();
  /** Ground grid; kept under the models (placeGrid). */
  private readonly grid: OBC.SimpleGrid;
  /** Import offset of the first aligned model (model sets / clash view). */
  private baseOffset: THREE.Vector3 | null = null;
  private readonly aligned = new Set<string>();
  /** Element records per model (model tree and search), built on first use. */
  private readonly indexCache = new Map<string, Promise<ElementRecord[]>>();
  private pickHandler: ((e: MouseEvent) => void) | null = null;
  onSelect: (item: SelectedItem | null) => void = () => undefined;
  /** Approximate elements of converted models by model id: GlobalId → reason code (setApproximate). */
  private readonly approx = new Map<string, Record<string, string>>();
  private readonly approxListeners = new Set<() => void>();
  /** Revit views of converted models by model id (setRevitViews), the view shown and what it hides (local ids). */
  private readonly revit = new Map<string, { data: RevitViews; label: string | null; camera: boolean }>();
  private readonly revitActive = new Map<string, number | null>();
  private readonly revitHidden = new Map<string, number[]>();
  private readonly revitListeners = new Set<() => void>();
  private revitRun: Promise<void> = Promise.resolve();
  /** Sections and measurements saved with viewpoints; set by the viewer tools. */
  extras: ViewpointExtrasSource | null = null;
  /** Drawing on demand (render-on-demand.ts); null with renderOnDemand: false. */
  private onDemand: { invalidate(): void; dispose(): void } | null = null;

  private constructor(
    private readonly container: HTMLElement,
    private readonly options: ViewerEngineOptions,
  ) {
    const worlds = this.components.get(OBC.Worlds);
    this.world = worlds.create<OBC.SimpleScene, OBC.OrthoPerspectiveCamera, OBC.SimpleRenderer>();
    this.world.scene = new OBC.SimpleScene(this.components);
    this.world.scene.setup();
    this.world.scene.three.background = null;
    // preserveDrawingBuffer lets us take issue snapshots from the canvas. RendererWith2D also draws
    // the measurement labels (CSS2D). The That Open wordmark is switched off officially (white-label
    // option); the viewer shows our own mark and the About texts credit That Open (MIT).
    const renderer = new OBF.RendererWith2D(this.components, container, {
      antialias: true,
      preserveDrawingBuffer: true,
    });
    renderer.showLogo = this.options.showVendorLogo ?? false;
    // RendererWith2D sets an inline position: relative; the page's CSS positions the container.
    container.style.position = "";
    renderer.three2D.domElement.style.left = "0px";
    this.world.renderer = renderer;
    this.world.camera = new OBC.OrthoPerspectiveCamera(this.components);
    this.components.init();
    this.grid = this.components.get(OBC.Grids).create(this.world);
    this.world.scene.three.add(this.pins);
    this.world.scene.three.add(this.clashMarker);
    this.world.scene.three.add(this.bcfLines);
    // See-through highlights (X-ray, faded comparison / 4D, rule opacity) need the opaque base
    // groups cut under them before each frame (overlay-groups.ts).
    const scene = this.world.scene.three;
    const previous = scene.onBeforeRender;
    scene.onBeforeRender = (...args) => {
      cutBaseUnderOverlaysIn([...this.fragments.list.values()].map((model) => model.object));
      previous.apply(scene, args);
    };

    this.fragments = this.components.get(OBC.FragmentsManager);
    this.highlighter = this.components.get(OBF.Highlighter);
  }

  /**
   * camera-controls settings behind the navigator (camera-nav.ts), which takes over the wheel and
   * the pinch: middle-drag dolly towards the cursor, no distance limits (the navigator bounds the
   * zoom itself). `zoomToCursor: false` keeps the camera-controls defaults and no navigator.
   */
  private configureZoom() {
    if (this.options.zoomToCursor === false) return;
    const controls = this.world.camera.controls;
    controls.dollyToCursor = true;
    controls.infinityDolly = true;
    controls.minDistance = 1e-3;
    controls.maxDistance = Infinity;
    controls.dollySpeed = 1.2;
  }

  private createNavigator() {
    if (this.options.zoomToCursor === false) return;
    const canvas = this.world.renderer!.three.domElement;
    this.nav = new CameraNavigator(
      {
        controls: this.world.camera.controls,
        camera: () => this.world.camera.three as THREE.PerspectiveCamera | THREE.OrthographicCamera,
        canvas,
        scene: this.world.scene.three,
        raycast: async (x, y) => {
          if (!this.fragments.list.size) return null;
          const hit = await this.fragments.raycast({ camera: this.world.camera.three, mouse: new THREE.Vector2(x, y), dom: canvas });
          return hit ? new THREE.Vector3(hit.point.x, hit.point.y, hit.point.z) : null;
        },
        selectionCenter: () => this.selectionCenter,
        sceneSphere: () => this.sceneSphere,
        markerColor: () => cssColor("--primary", "#3b6fb5"),
      },
      this.container,
    );
  }

  static async create(
    container: HTMLElement,
    options: ViewerEngineOptions = {},
  ): Promise<ViewerEngine> {
    const engine = new ViewerEngine(container, options);
    await engine.init();
    return engine;
  }

  private async init() {
    // The worker is copied next to the app (scripts/copy-worker.mjs) so it works offline.
    this.fragments.init(this.options.workerUrl ?? "/fragments-worker.mjs");
    this.setupRenderOnDemand();
    this.watchFrameLoop();
    this.configureZoom();
    this.createNavigator();
    this.world.camera.controls.addEventListener("rest", () => this.fragments.core.update(true));
    this.world.camera.controls.addEventListener("update", () => {
      this.fitClipping();
      this.fragments.core.update();
    });
    // Plan view switches to the orthographic camera: models must cull and pick LODs with it.
    this.world.camera.projection.onChanged.add((camera: THREE.PerspectiveCamera | THREE.OrthographicCamera) => {
      this.fitClipping();
      this.nav?.configure();
      for (const model of this.fragments.list.values()) model.useCamera(camera);
      this.fragments.core.update(true);
    });
    this.fragments.list.onItemSet.add(({ value: model }) => {
      model.useCamera(this.world.camera.three);
      // Tiles arrive from the worker after the update that asked for them.
      model.onViewUpdated.add(() => this.requestRender());
      this.world.scene.three.add(model.object);
      this.fragments.core.update(true);
    });
    this.components.get(OBC.Raycasters).get(this.world);
    this.highlighter.setup({
      world: this.world,
      selectMaterialDefinition: { color: new THREE.Color("#e8a33d"), opacity: 1, transparent: false, renderedFaces: 0 },
    });
    this.highlighter.zoomToSelection = false;
    // Highlighter.updateColors awaits a forced Fragments update (forceUpdateFinish). With section
    // planes that fence can wait for a worker FINISH that only comes once the camera moves, so
    // highlightByID / clear (selection, viewpoints, clash, 4D, comparison) hung. The forced
    // update still runs after every colour change, it is just not awaited.
    this.highlighter.config.autoUpdateFragments = false;
    const updateColors = this.highlighter.updateColors.bind(this.highlighter);
    this.highlighter.updateColors = async () => {
      await updateColors();
      // Settled like the Highlighter's own call: dispose() clears the highlights after Fragments is gone.
      if (this.fragments.initialized) this.fragments.core.update(true).catch(() => undefined);
    };
    this.highlighter.events.select!.onHighlight.add((map) => {
      void this.updateSelectionCenter(map);
      void this.emitSelection(map);
    });
    this.highlighter.events.select!.onClear.add(() => {
      this.selectionToken++;
      this.selectionCenter = null;
      this.onSelect(null);
    });
  }

  /**
   * Draws only when something changed (a dense model kept the GPU busy on every frame and made orbiting
   * stutter). Fragments updates (they end every change of colour, visibility or tiles) and input on the
   * canvas draw for a short while besides what the frame stamp sees.
   */
  private setupRenderOnDemand() {
    if (this.options.renderOnDemand === false) return;
    const onDemand = renderOnDemand({
      renderer: this.world.renderer! as unknown as Parameters<typeof renderOnDemand>[0]["renderer"],
      scene: () => this.world.scene.three,
      camera: () => this.world.camera.three,
    });
    const core = this.fragments.core;
    const update = core.update.bind(core);
    // Forced updates follow a change (colour, visibility, a model in or out). Fragments also calls the
    // plain update itself on a timer while idle; the camera's own updates are in the frame stamp.
    core.update = (force?: boolean) => {
      if (force) this.requestRender();
      return update(force);
    };
    const input = ["pointerdown", "pointerup", "wheel", "keydown", "keyup", "dblclick"] as const;
    const invalidate = () => this.requestRender();
    for (const type of input) this.container.addEventListener(type, invalidate, { capture: true, passive: true });
    this.onDemand = {
      invalidate: onDemand.invalidate,
      dispose: () => {
        for (const type of input) this.container.removeEventListener(type, invalidate, { capture: true });
        onDemand.dispose();
      },
    };
  }

  private pausedState = false;
  /** Frames the components loop ran (counted by watchFrameLoop), to tell whether it still runs. */
  private frameTicks = 0;
  private loopWatched = false;

  /** True while the viewer is paused (setPaused): no frames, no shortcuts. */
  get paused(): boolean {
    return this.pausedState;
  }

  /** Counts the frames of That Open's loop (Components.update reschedules itself through `this.update`). */
  private watchFrameLoop() {
    if (this.loopWatched) return;
    this.loopWatched = true;
    const components = this.components as unknown as { enabled: boolean; update: () => void };
    const update = components.update;
    components.update = () => {
      if (components.enabled) this.frameTicks++;
      update();
    };
  }

  /**
   * Pauses the viewer while its page keeps it hidden (another tab in front): no animation frames, so no
   * rendering, no camera updates and no GPU work; the model, the camera and the selection stay as they are.
   * Resuming draws at once.
   */
  setPaused(paused: boolean): void {
    if (paused === !!this.pausedState) return;
    this.pausedState = paused;
    this.watchFrameLoop();
    const components = this.components as unknown as { enabled: boolean; update: () => void };
    // A disabled Components.update returns without asking for the next frame: the loop stops.
    components.enabled = !paused;
    if (paused) return;
    this.requestRender();
    // Restarted only when it stopped: a loop still running ticks first in the next frame.
    const seen = this.frameTicks;
    requestAnimationFrame(() => {
      if (this.frameTicks === seen && components.enabled) components.update();
    });
  }

  /** Triangles of the loaded models as drawn now (all tiles), e.g. to decide whether a hidden viewer is kept. */
  triangleCount(): number {
    let n = 0;
    for (const model of this.fragments.list.values()) {
      model.object.traverse((o) => {
        const g = (o as THREE.Mesh).isMesh ? (o as THREE.Mesh).geometry : null;
        if (g) n += Math.floor((g.index?.count ?? g.attributes.position?.count ?? 0) / 3);
      });
    }
    return n;
  }

  /** Draws the next frames (render on demand), for changes the frame stamp cannot see. */
  requestRender(): void {
    this.onDemand?.invalidate();
  }

  get loadedIds(): string[] {
    return [...this.fragments.list.keys()];
  }

  /**
   * Downloads and opens a Fragments model. `onProgress` gets the overall percent (0–100) and the
   * stage: downloading (by bytes when the size is known), reading (the Fragments worker decompresses
   * and parses it), drawing (the worker sends every visible piece) and ready. The promise resolves
   * when the model is in the scene (drawing has started); "ready" follows once it is fully drawn.
   * A second call for a model that is still loading waits for the first one instead of loading it twice.
   */
  load(modelId: string, url: string, onProgress?: (pct: number, progress: LoadProgress) => void): Promise<void> {
    if (this.fragments.list.has(modelId)) return Promise.resolve();
    const pending = this.loading.get(modelId);
    if (pending) return pending;
    const run = this.loadOnce(modelId, url, onProgress).finally(() => this.loading.delete(modelId));
    this.loading.set(modelId, run);
    return run;
  }

  private async loadOnce(modelId: string, url: string, onProgress?: (pct: number, progress: LoadProgress) => void): Promise<void> {
    let last = "";
    const report = (stage: LoadStage, pct: number, bytes?: { loaded: number; total: number | null }) => {
      const percent = Math.max(0, Math.min(100, Math.floor(pct)));
      // Called for every network chunk: passed on when the percent or the stage changes (and for
      // every chunk of a download of unknown size, whose bytes are the only progress there is).
      const key = `${stage}:${percent}`;
      if (key === last && !(bytes && !bytes.total)) return;
      last = key;
      onProgress?.(percent, { stage, percent, ...(bytes && { loaded: bytes.loaded, total: bytes.total }) });
    };
    report("downloading", 0, { loaded: 0, total: null });
    const res = await fetch(url, { credentials: "same-origin" });
    if (!res.ok) throw new Error(vt("load.failed", { status: res.status }));
    const buffer = await readBody(res, (loaded, total) =>
      report("downloading", total ? (loaded / total) * LOAD_SHARE.download : 0, { loaded, total }),
    );
    report("reading", LOAD_SHARE.download);
    this.fragments.core.settings.graphicsQuality = SOLID_AT_ANY_DISTANCE;
    try {
      await this.fragments.core.load(buffer, {
        modelId,
        camera: this.world.camera.three,
        onProgress: (e) => {
          const step = READ_STEPS[e.stage];
          if (step === undefined) return;
          const share = (LOAD_SHARE.read - LOAD_SHARE.download) / 3;
          report("reading", LOAD_SHARE.download + share * (step + Math.max(0, Math.min(1, e.progress))));
        },
      });
    } catch (error) {
      // The Fragments worker rejects with a string ("Error: Fragments: Malformed fragments data!").
      const detail = error instanceof Error ? error.message : String(error).replace(/^Error:\s*/, "");
      throw new Error(vt("load.unreadable", { detail }), { cause: error });
    }
    // After the worker has the model. On insert, setLodMode rejects with "Model not found".
    // Wires are the other way a far view draws the frame over the envelope.
    const loaded = this.fragments.list.get(modelId);
    if (loaded) await loaded.setLodMode(LodMode.ALL_GEOMETRY);
    this.placeGrid();
    // Marks the host gave before the model was there apply now.
    if (this.approx.has(modelId)) for (const fn of this.approxListeners) fn();
    // Revit views the host gave before the model was there: the default view's elements are hidden now.
    if (this.revit.has(modelId)) void this.queueRevit(() => this.openDefaultRevitView(modelId, false));
    report("drawing", LOAD_SHARE.read);
    // load() resolves here, so the host can fit the camera while the pieces arrive; the drawing
    // goes on and is reported until the worker has sent every piece the camera sees (a forced
    // update). Before, a large model looked loaded while its pieces were still arriving for
    // seconds. The worker sends no count, so the percent creeps towards 99 by time meanwhile.
    void this.reportDrawn(modelId, (pct) => report("drawing", pct)).then(() => report("ready", 100));
  }

  /** Waits (at most DRAW_WAIT_MS) until the loaded models are fully drawn; `tick` gets the creeping percent. */
  private async reportDrawn(modelId: string, tick: (pct: number) => void): Promise<void> {
    if (!this.fragments.list.has(modelId)) return;
    const start = Date.now();
    const timer = setInterval(() => {
      const t = (Date.now() - start) / DRAW_CREEP_MS;
      tick(LOAD_SHARE.read + (99 - LOAD_SHARE.read) * (1 - Math.exp(-t)));
    }, 250);
    try {
      // Capped: with section planes the forced update can wait for a camera move (see init).
      await settleWithin(this.fragments.core.update(true), DRAW_WAIT_MS);
    } finally {
      clearInterval(timer);
    }
  }

  async unload(modelId: string): Promise<void> {
    this.indexCache.delete(modelId);
    if (!this.fragments.list.has(modelId)) return;
    await this.highlighter.clear("select");
    await this.clearComparison();
    await this.fragments.core.disposeModel(modelId);
    this.aligned.delete(modelId);
    if (!this.aligned.size) this.baseOffset = null;
    this.placeGrid();
    this.fragments.core.update(true);
    if (this.approx.has(modelId)) for (const fn of this.approxListeners) fn();
    this.revitActive.delete(modelId);
    this.revitHidden.delete(modelId);
    if (this.revit.has(modelId)) this.emitRevit();
  }

  /**
   * The grid sits at y = 0, which is usually the ±0.00 slab: its lines then run through the slab
   * and its section fill and read as tile joints. Keep it just under the lowest loaded model.
   */
  private placeGrid() {
    let bottom = Infinity;
    const all = new THREE.Box3();
    for (const model of this.fragments.list.values()) {
      const box = model.box;
      if (!box.isEmpty()) {
        bottom = Math.min(bottom, box.min.y);
        all.union(box);
      }
    }
    this.grid.three.position.y = Number.isFinite(bottom) ? Math.min(0, bottom - GRID_GAP) : 0;
    this.sceneSphere = all.isEmpty() ? null : all.getBoundingSphere(new THREE.Sphere());
    if (this.sceneSphere && !Number.isFinite(this.sceneSphere.radius)) this.sceneSphere = null;
    this.sceneBox = this.sceneSphere ? all : null;
    this.fitClipping();
  }

  /**
   * Near and far planes for the loaded models (clipPlanes in camera-math.ts). Far reaches past the
   * farthest model point from where the camera is and where it is moving to (#158: Fit stands a
   * 12 km line model ~12 km away). Near follows the distance to the models' box, or inside it the
   * orbit distance, so a small part at one end of a long model is not cut (QA 1.0.1).
   */
  private fitClipping() {
    const camera = this.world.camera.three as THREE.PerspectiveCamera | THREE.OrthographicCamera;
    const sphere = this.sceneSphere;
    if (!camera) return;
    let far = DEFAULT_FAR;
    let near = DEFAULT_NEAR;
    if (sphere) {
      const controls = this.world.camera.controls;
      const next = controls.getPosition(_eye, true);
      const box = this.sceneBox ?? sphere.getBoundingBox(new THREE.Box3());
      const orbit = controls.getTarget ? next.distanceTo(controls.getTarget(_target, true)) : Infinity;
      ({ near, far } = clipPlanes({
        centerDistances: [camera.position.distanceTo(sphere.center), next.distanceTo(sphere.center)],
        sphereRadius: sphere.radius,
        boxDistances: [box.distanceToPoint(camera.position), box.distanceToPoint(next)],
        orbitDistance: orbit,
        orthographic: camera instanceof THREE.OrthographicCamera,
      }));
    }
    // Grow at once; shrink only when the plane is well past what is needed (no churn per frame).
    const farOk = camera.far >= far && camera.far <= far * 2;
    const nearOk = camera.near <= near && camera.near >= near / 2;
    if (farOk && nearOk) return;
    if (!farOk) camera.far = far;
    if (!nearOk) camera.near = near;
    camera.updateProjectionMatrix();
  }

  /** "Sığdır": frames every loaded model from the current view direction. */
  async fit(): Promise<void> {
    if (!this.fragments.list.size) return;
    const box = this.sceneBox;
    if (!box || box.isEmpty()) return this.world.camera.fitToItems();
    await this.frameBox((await this.fitBox()) ?? box, 1.1);
  }

  /**
   * What Fit frames: the loaded geometry without far-off outliers (fit-box.ts). The union of the
   * model boxes is inflated by stray elements (e.g. at the origin of a georeferenced model) or by a
   * model that alignment left far from the others, so Fit shrank everything to a dot. Uses the
   * per-element boxes (world space); a model that does not answer in time counts with its own box.
   */
  private async fitBox(): Promise<THREE.Box3 | null> {
    const boxes: Box[] = [];
    await Promise.all(
      [...this.fragments.list.values()].map(async (model) => {
        const own = (b: THREE.Box3): Box => ({ min: b.min.toArray(), max: b.max.toArray() });
        let items: THREE.Box3[] | undefined;
        try {
          const fetched = model.getBoxes?.();
          if (fetched) {
            await settleWithin(
              fetched.then((r) => (items = r)),
              FIT_BOXES_WAIT_MS,
            );
          }
        } catch {
          items = undefined;
        }
        if (items?.length) for (const b of items) boxes.push(own(b));
        else boxes.push(own(model.box));
      }),
    );
    const fit = robustFitBox(boxes);
    return fit ? new THREE.Box3(new THREE.Vector3(...fit.min), new THREE.Vector3(...fit.max)) : null;
  }

  /**
   * Frames a box from the current view direction: every corner inside the view (fitDistance), not
   * the bounding sphere, so a long line model seen at an angle fills the screen. Orthographic
   * cameras keep That Open's sphere fit.
   */
  async frameBox(box: THREE.Box3, padding = 1.15): Promise<void> {
    const camera = this.world.camera.three;
    const controls = this.world.camera.controls;
    if (!(camera instanceof THREE.PerspectiveCamera)) {
      await controls.fitToSphere(box.getBoundingSphere(new THREE.Sphere()), true);
      return;
    }
    this.nav?.settle();
    const eye = controls.getPosition(new THREE.Vector3(), true);
    const target = controls.getTarget(new THREE.Vector3(), true);
    const forward = target.clone().sub(eye);
    if (forward.lengthSq() < 1e-12) forward.set(-1, -1, -1);
    forward.normalize();
    const size = box.getSize(new THREE.Vector3());
    const distance = fitDistance(box.min.toArray(), box.max.toArray(), {
      forward: forward.toArray(),
      up: camera.up.toArray(),
      fovDeg: camera.fov,
      aspect: camera.aspect,
      padding,
      minDistance: Math.max(0.3, size.length() * 0.05),
    });
    const center = box.getCenter(new THREE.Vector3());
    const at = center.clone().addScaledVector(forward, -distance);
    await controls.setFocalOffset(0, 0, 0, false);
    await controls.setLookAt(at.x, at.y, at.z, center.x, center.y, center.z, true);
    this.fragments.core.update(true);
  }

  /** "Seçime odaklan": frames the selected elements; false when nothing is selected. */
  async focusSelection(): Promise<boolean> {
    const box = await this.selectionBox(this.highlighter.selection.select ?? {});
    if (!box) return false;
    await this.frameBox(box, 1.4);
    return true;
  }

  /** Orbit pivot while something is selected: the selection's box centre (null otherwise). */
  orbitPivot(): [number, number, number] | null {
    const c = this.selectionCenter;
    return c ? [c.x, c.y, c.z] : null;
  }

  /** Zoom sensitivity (0.25–2, default 1), remembered per browser. */
  get zoomSensitivity(): number {
    return this.nav?.zoomSensitivity ?? 1;
  }

  setZoomSensitivity(value: number) {
    this.nav?.setZoomSensitivity(value);
  }

  /** Box of all loaded models (scene coordinates), null when nothing is loaded. */
  sceneBounds(): THREE.Box3 | null {
    return this.sceneBox ? this.sceneBox.clone() : null;
  }

  private async selectionBox(map: OBC.ModelIdMap): Promise<THREE.Box3 | null> {
    const box = new THREE.Box3();
    for (const [modelId, ids] of Object.entries(map)) {
      const model = this.fragments.list.get(modelId);
      if (!model || !ids.size) continue;
      try {
        const b = await model.getMergedBox([...ids]);
        if (!b.isEmpty()) box.union(b);
      } catch {
        // Elements without geometry.
      }
    }
    return box.isEmpty() ? null : box;
  }

  private async updateSelectionCenter(map: OBC.ModelIdMap) {
    const token = ++this.selectionToken;
    const box = await this.selectionBox(map);
    if (token !== this.selectionToken) return;
    this.selectionCenter = box ? box.getCenter(new THREE.Vector3()) : null;
  }

  private async emitSelection(map: OBC.ModelIdMap) {
    const [modelId, ids] = Object.entries(map)[0] ?? [];
    const localId = ids ? [...ids][0] : undefined;
    if (!modelId || localId === undefined) return this.onSelect(null);
    const model = this.fragments.list.get(modelId);
    if (!model) return this.onSelect(null);
    const [data] = await model.getItemsData([localId], {
      attributesDefault: true,
      relations: {
        IsDefinedBy: { attributes: true, relations: true },
        HasProperties: { attributes: true, relations: false },
        ContainedInStructure: { attributes: true, relations: false },
      },
      relationsDefault: { attributes: false, relations: false },
    });
    const [globalId] = await model.getGuidsByLocalIds([localId]);
    this.onSelect({
      modelId,
      localId,
      globalId: globalId ?? null,
      category: valueOf(data?._category),
      name: valueOf(data?.Name),
      storey: storeyOf(data ?? {}),
      groups: toGroups(data ?? {}),
      approximate: this.approximateReason(modelId, globalId ?? null),
    });
  }

  // ------------------------------------------------------------------ approximate geometry

  /**
   * Marks the elements of a model that its converter drew only approximately (a Revit model converted to IFC:
   * bounding boxes, beams with a rectangle for their section), GlobalId → reason code ("box", "beam_box",
   * "beam_section", "wall_extent"; others read as "not read exactly"). Null or empty clears the model. The viewer
   * tools then offer "Yaklaşık geometri: Göster / Vurgula / Gizle" and the properties panel names the reason.
   */
  setApproximate(modelId: string, elements: Record<string, string> | null): void {
    if (elements && Object.keys(elements).length) this.approx.set(modelId, elements);
    else if (!this.approx.delete(modelId)) return;
    for (const fn of this.approxListeners) fn();
  }

  /** Called when the approximate elements change (the viewer tools apply their mode again). */
  onApproximateChange(fn: () => void): () => void {
    this.approxListeners.add(fn);
    return () => this.approxListeners.delete(fn);
  }

  /** Reason code of an element, null when it is drawn with its own shape (or nothing is known). */
  approximateReason(modelId: string, globalId: string | null): string | null {
    return (globalId && this.approx.get(modelId)?.[globalId]) || null;
  }

  /** Approximate elements of the loaded models. */
  approximateCount(): number {
    let n = 0;
    for (const id of this.fragments.list.keys()) n += Object.keys(this.approx.get(id) ?? {}).length;
    return n;
  }

  /** The approximate elements of the loaded models as local ids (for hiding or colouring them). */
  async approximateItems(): Promise<OBC.ModelIdMap> {
    const out: OBC.ModelIdMap = {};
    for (const [modelId, model] of this.fragments.list) {
      const guids = Object.keys(this.approx.get(modelId) ?? {});
      const ids = await localIds(model, guids);
      if (ids.length) out[modelId] = new Set(ids);
    }
    return out;
  }

  // ------------------------------------------------------------------ Revit views

  /**
   * The 3D views of a model converted from Revit (rvt-rs `--views-json`, revit-views.ts). The model opens with its
   * default view: the elements that view hides are hidden, and with `camera` the camera moves to the view's. Null
   * clears the model's views and shows what they hid. `label` names the model in the picker.
   */
  setRevitViews(modelId: string, data: RevitViews | null, opts: { label?: string | null; camera?: boolean } = {}): Promise<void> {
    if (data && data.views.length) {
      this.revit.set(modelId, { data, label: opts.label ?? null, camera: !!opts.camera });
      return this.queueRevit(() => this.openDefaultRevitView(modelId, !!opts.camera));
    }
    if (!this.revit.delete(modelId)) return this.revitRun;
    return this.queueRevit(async () => {
      await this.showRevitHidden(modelId);
      this.revitActive.delete(modelId);
      this.emitRevit();
    });
  }

  /** Called when the Revit views or the view shown change (the viewer tools render the picker). */
  onRevitViewsChange(fn: () => void): () => void {
    this.revitListeners.add(fn);
    return () => this.revitListeners.delete(fn);
  }

  /** The loaded models' Revit views for the picker, in load order. */
  revitViews(): RevitViewsRow[] {
    const rows: RevitViewsRow[] = [];
    for (const modelId of this.fragments.list.keys()) {
      const entry = this.revit.get(modelId);
      if (!entry) continue;
      rows.push({ modelId, label: entry.label, views: revitViewItems(entry.data), active: this.revitActive.get(modelId) ?? null });
    }
    return rows;
  }

  /**
   * Shows a model as its Revit view `viewId` shows it (null: every element, "All elements"): the previous view's
   * hidden elements come back and this view's are hidden; with `camera` the camera moves to the view's.
   */
  setRevitView(modelId: string, viewId: number | null, opts: { camera?: boolean } = {}): Promise<void> {
    return this.queueRevit(() => this.showRevitView(modelId, viewId, !!opts.camera));
  }

  /**
   * Hides again what the Revit views shown hide, after something showed every element ("Tümünü göster", a cleared
   * search or filter, a viewpoint without its own visibility).
   */
  reapplyRevitViews(): Promise<void> {
    return this.queueRevit(async () => {
      const hider = this.components.get(OBC.Hider);
      const map = this.toMap([...this.revitHidden].map(([modelId, ids]) => ({ modelId, ids })));
      if (Object.keys(map).length) await hider.set(false, map);
      this.fragments.core.update(true);
    });
  }

  /** The Revit views' hidden elements of the loaded models as local ids. */
  revitHiddenItems(): OBC.ModelIdMap {
    return this.toMap([...this.revitHidden].map(([modelId, ids]) => ({ modelId, ids })));
  }

  private queueRevit(fn: () => Promise<void>): Promise<void> {
    this.revitRun = this.revitRun.then(fn).catch(() => undefined);
    return this.revitRun;
  }

  private emitRevit() {
    for (const fn of this.revitListeners) fn();
  }

  private async openDefaultRevitView(modelId: string, camera: boolean) {
    const entry = this.revit.get(modelId);
    if (!entry || !this.fragments.list.has(modelId)) {
      this.emitRevit();
      return;
    }
    // A view picked before (the host gave the same model's views again) stays.
    const active = this.revitActive.has(modelId) ? this.revitActive.get(modelId)! : entry.data.default_view;
    await this.showRevitView(modelId, active, camera && active !== null);
  }

  private async showRevitHidden(modelId: string) {
    const ids = this.revitHidden.get(modelId);
    this.revitHidden.delete(modelId);
    if (ids?.length && this.fragments.list.has(modelId)) await this.components.get(OBC.Hider).set(true, { [modelId]: new Set(ids) });
  }

  private async showRevitView(modelId: string, viewId: number | null, camera: boolean) {
    const model = this.fragments.list.get(modelId);
    const entry = this.revit.get(modelId);
    if (!model || !entry) return;
    const view = viewId === null ? null : (entry.data.views.find((v) => v.id === viewId) ?? null);
    await this.showRevitHidden(modelId);
    const ids = view ? await localIds(model, view.hidden) : [];
    if (!this.fragments.list.has(modelId)) return;
    if (ids.length) await this.components.get(OBC.Hider).set(false, { [modelId]: new Set(ids) });
    this.revitHidden.set(modelId, ids);
    this.revitActive.set(modelId, view ? view.id : null);
    if (camera && view?.camera) await this.applyRevitCamera(modelId, view.camera);
    this.fragments.core.update(true);
    this.emitRevit();
  }

  /**
   * The camera of a Revit view: a camera (perspective) view from its own eye along its own direction; an
   * orthographic 3D view (such as {3D}) along its direction, framing what is shown. Roll is not kept (the
   * viewer's camera does not roll); the projection stays the viewer's.
   */
  private async applyRevitCamera(modelId: string, cam: RevitViewCamera) {
    const controls = this.world.camera.controls;
    const eye = await this.ifcToScene(cam.eye, modelId);
    if (!eye) return;
    const dir = new THREE.Vector3(...sceneDirection(cam.direction)).normalize();
    if (dir.lengthSq() < 1e-12) return;
    this.nav?.settle();
    if (cam.perspective) {
      const box = (await this.fitBox()) ?? this.sceneBox;
      const center = box && !box.isEmpty() ? box.getCenter(new THREE.Vector3()) : null;
      const target = cam.target ? await this.ifcToScene(cam.target, modelId) : null;
      const at = lookTarget(eye.toArray() as Vec3, dir.toArray() as Vec3, center ? (center.toArray() as Vec3) : null, target ? (target.toArray() as Vec3) : null);
      await controls.setFocalOffset(0, 0, 0, false);
      await controls.setLookAt(eye.x, eye.y, eye.z, at[0], at[1], at[2], false);
    } else {
      // The direction first, then frame the model from it.
      const at = eye.clone().add(dir);
      await controls.setLookAt(eye.x, eye.y, eye.z, at.x, at.y, at.z, false);
      const box = (await this.fitBox()) ?? this.sceneBox;
      if (box && !box.isEmpty()) await this.frameBox(box, 1.1);
    }
    this.fragments.core.update(true);
  }

  /** Current camera, loaded models and selection as an issue viewpoint (with a snapshot). */
  async viewpoint(): Promise<IssueViewpoint> {
    this.nav?.settle();
    const controls = this.world.camera.controls;
    const pos = controls.getPosition(new THREE.Vector3());
    const target = controls.getTarget(new THREE.Vector3());
    const selection: string[] = [];
    const sel = this.highlighter.selection.select ?? {};
    for (const [modelId, ids] of Object.entries(sel)) {
      const model = this.fragments.list.get(modelId);
      if (!model) continue;
      const guids = await model.getGuidsByLocalIds([...ids]);
      selection.push(...guids.filter((g): g is string => !!g));
    }
    this.world.renderer!.three.render(this.world.scene.three, this.world.camera.three);
    const snapshot = this.snapshot();
    const cam = this.world.camera.three;
    const ortho = this.world.camera.projection.current === "Orthographic";
    // BCF camera fields: the real image up (camera-controls never rolls), field of view, aspect and
    // for the orthographic camera the visible height.
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(cam.quaternion);
    const size = this.world.renderer!.getSize();
    const aspect = size.x > 0 && size.y > 0 ? size.x / size.y : undefined;
    const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
    let viewToWorldScale: number | undefined;
    if (ortho && cam instanceof THREE.OrthographicCamera && cam.zoom > 0) viewToWorldScale = r6((cam.top - cam.bottom) / cam.zoom);
    const visibility = await this.visibilityState();
    return {
      camera: {
        position: [pos.x, pos.y, pos.z],
        target: [target.x, target.y, target.z],
        projection: ortho ? "orthographic" : "perspective",
        up: [r6(up.x), r6(up.y), r6(up.z)],
        ...(!ortho && cam instanceof THREE.PerspectiveCamera && { fov: r6(cam.fov) }),
        ...(aspect && { aspect: r6(aspect) }),
        ...(viewToWorldScale && { viewToWorldScale }),
      },
      sceneOffset: await this.frameOffset(),
      fileVersionIds: this.loadedIds,
      selection,
      snapshot,
      ...(visibility && { visibility }),
      ...(await this.extrasState()),
    };
  }

  /**
   * The frame of the scene: scene = (x, z, −y) + offset for an IFC world point. Aligned models
   * (model sets, clashes) share the first aligned model's offset; otherwise the first loaded model's.
   */
  async frameOffset(): Promise<Vec3> {
    if (this.baseOffset) return [this.baseOffset.x, this.baseOffset.y, this.baseOffset.z];
    const first = [...this.fragments.list.values()][0];
    if (!first) return [0, 0, 0];
    const o = (await offsetOf(first)).add(first.object.position);
    return [o.x, o.y, o.z];
  }

  /** Hidden / isolated elements as BCF visibility (the shorter list), when the tools hid any. */
  private async visibilityState(): Promise<ViewpointVisibility | undefined> {
    if (!this.extras?.visibilityChanged?.()) return undefined;
    const hidden: string[] = [];
    const shown: string[] = [];
    for (const model of this.fragments.list.values()) {
      const off = await model.getItemsByVisibility(false);
      if (!off.length) continue;
      const on = await model.getItemsByVisibility(true);
      const isolated = on.length < off.length;
      const guids = (await model.getGuidsByLocalIds(isolated ? on : off)).filter((g): g is string => !!g);
      (isolated ? shown : hidden).push(...guids);
    }
    // One list for every model: "only these visible" (isolation) or "all but these" (hiding).
    if (shown.length && !hidden.length && shown.length <= MAX_VISIBILITY_GUIDS) return { defaultVisible: false, exceptions: shown };
    if (hidden.length && !shown.length && hidden.length <= MAX_VISIBILITY_GUIDS) return { defaultVisible: true, exceptions: hidden };
    return undefined;
  }

  /** Section planes / box and measurements for a viewpoint or saved view (empty fields left out). */
  async extrasState(): Promise<{ sections?: ViewpointSections; measurements?: ViewpointMeasurement[] }> {
    try {
      return (await this.extras?.save()) ?? {};
    } catch {
      return {};
    }
  }

  /** Restores the sections and measurements of a viewpoint; older viewpoints without them clear both. */
  async applyExtras(state: { sections?: ViewpointSections; measurements?: ViewpointMeasurement[]; hidden?: boolean }): Promise<void> {
    await this.extras?.apply(state);
  }

  private snapshot(): string {
    const src = this.world.renderer!.three.domElement;
    const scale = Math.min(1, 960 / src.width);
    const c = document.createElement("canvas");
    c.width = Math.round(src.width * scale);
    c.height = Math.round(src.height * scale);
    c.getContext("2d")!.drawImage(src, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.8);
  }

  /**
   * Applies an issue viewpoint (ours or imported from BCF): moved into this viewer's frame first,
   * then sections / measurements, camera (projection, field of view, orthographic scale; a straight
   * top view keeps the BCF up direction), visibility, colouring, lines and selection.
   */
  async applyViewpoint(input: IssueViewpoint): Promise<void> {
    const vp = rebaseViewpoint(input, await this.frameOffset());
    // Sections and measurements first: leaving the Plan view resets the projection and distance.
    await this.applyExtras({ sections: vp.sections, measurements: vp.measurements, hidden: !!vp.visibility });
    if (!vp.snapshotOnly) await this.applyCamera(vp.camera);
    await this.applyVisibility(vp.visibility);
    await this.applyColoring(vp.coloring ?? []);
    this.drawLines(vp.lines ?? []);
    await this.highlighter.clear("select");
    if (vp.selection?.length) {
      const map: OBC.ModelIdMap = {};
      for (const [modelId, model] of this.fragments.list) {
        const ids = (await model.getLocalIdsByGuids(vp.selection)).filter((x): x is number => x !== null);
        if (ids.length) map[modelId] = new Set(ids);
      }
      if (Object.keys(map).length) await this.highlighter.highlightByID("select", map, true, false);
    }
    this.fragments.core.update(true);
  }

  private async applyCamera(c: IssueViewpoint["camera"]) {
    const camera = this.world.camera;
    const controls = camera.controls;
    // Orthographic only for BCF-style viewpoints that carry a scale; older plan-view viewpoints keep the camera.
    if (c.projection === "orthographic" && c.viewToWorldScale && camera.projection.current !== "Orthographic") await camera.projection.set("Orthographic");
    if (c.projection === "perspective" && camera.projection.current !== "Perspective") await camera.projection.set("Perspective");
    const pos = new THREE.Vector3(...c.position);
    const target = new THREE.Vector3(...c.target);
    const dir = target.clone().sub(pos);
    const dist = dir.length();
    if (c.up && dist > 0 && Math.abs(dir.normalize().y) > 0.999) {
      // Straight up / down: camera-controls cannot roll, so move the eye a hair against the wanted
      // image up; the azimuth then follows it.
      const up = new THREE.Vector3(...c.up).setY(0);
      if (up.lengthSq() > 1e-12) pos.addScaledVector(up.normalize(), -dist * 1e-3);
    }
    await controls.setLookAt(pos.x, pos.y, pos.z, target.x, target.y, target.z, false);
    const three = camera.three;
    if (c.fov && three instanceof THREE.PerspectiveCamera && Math.abs(three.fov - c.fov) > 1e-3) {
      three.fov = Math.min(120, Math.max(10, c.fov));
      three.updateProjectionMatrix();
    }
    if (c.viewToWorldScale && three instanceof THREE.OrthographicCamera && three.top > three.bottom) {
      await controls.zoomTo((three.top - three.bottom) / c.viewToWorldScale, false);
    }
  }

  private async applyVisibility(v: ViewpointVisibility | undefined) {
    if (!this.fragments.list.size) return;
    const hider = this.components.get(OBC.Hider);
    await hider.set(true);
    // A viewpoint that hides nothing of its own, or only some elements, keeps the Revit views' hiding.
    if (!v || v.defaultVisible) await this.reapplyRevitViews();
    if (!v) return;
    const map: OBC.ModelIdMap = {};
    for (const [modelId, model] of this.fragments.list) {
      const ids = await localIds(model, v.exceptions);
      if (ids.length) map[modelId] = new Set(ids);
    }
    if (!Object.keys(map).length) return;
    if (v.defaultVisible) await hider.set(false, map);
    else await hider.isolate(map);
  }

  private async applyColoring(coloring: { color: string; guids: string[] }[]) {
    for (const style of this.bcfStyles) {
      if (this.highlighter.styles.has(style) && this.highlighter.selection[style]) await this.highlighter.clear(style);
    }
    for (const c of coloring) {
      const hex = c.color.length === 8 ? c.color.slice(2) : c.color;
      const alpha = c.color.length === 8 ? parseInt(c.color.slice(0, 2), 16) / 255 : 1;
      const style = `bcf-${c.color}`;
      if (!this.highlighter.styles.has(style)) {
        this.highlighter.styles.set(style, { color: new THREE.Color(`#${hex}`), opacity: alpha, transparent: alpha < 1, renderedFaces: 0 as const, priority: 1 });
      }
      this.bcfStyles.add(style);
      const map: OBC.ModelIdMap = {};
      for (const [modelId, model] of this.fragments.list) {
        const ids = await localIds(model, c.guids);
        if (ids.length) map[modelId] = new Set(ids);
      }
      if (Object.keys(map).length) await this.highlighter.highlightByID(style, map, false, false);
    }
  }

  /** BCF lines; a line whose ends coincide is drawn as a point. */
  private drawLines(lines: [Vec3, Vec3][]) {
    for (const child of [...this.bcfLines.children]) {
      const o = child as THREE.Mesh | THREE.LineSegments;
      o.geometry.dispose();
      (o.material as THREE.Material).dispose();
      this.bcfLines.remove(o);
    }
    if (!lines.length) return;
    const color = cssColor("--primary", "#3b6fb5");
    const segs: number[] = [];
    for (const [a, b] of lines) {
      if (a.every((v, i) => Math.abs(v - b[i]!) < 1e-9)) {
        const dot = new THREE.Mesh(new THREE.SphereGeometry(0.12, 12, 8), new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.9 }));
        dot.renderOrder = 10;
        dot.position.set(...a);
        this.bcfLines.add(dot);
      } else segs.push(...a, ...b);
    }
    if (segs.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(segs, 3));
      const line = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true }));
      line.renderOrder = 10;
      this.bcfLines.add(line);
    }
  }

  /** Waits for one click on the model and returns the hit point (for issue pins). */
  pickPoint(): Promise<{ point: [number, number, number]; modelId: string; globalId: string | null } | null> {
    this.cancelPick();
    this.highlighter.enabled = false;
    const canvas = this.world.renderer!.three.domElement;
    canvas.style.cursor = "crosshair";
    return new Promise((resolve) => {
      this.pickHandler = async (e: MouseEvent) => {
        // Fragments raycasting takes the pointer in client pixels and converts it itself.
        const mouse = new THREE.Vector2(e.clientX, e.clientY);
        const hit = await this.fragments.raycast({ camera: this.world.camera.three, mouse, dom: canvas });
        this.cancelPick();
        if (!hit) return resolve(null);
        const [globalId] = await hit.fragments.getGuidsByLocalIds([hit.localId]);
        resolve({ point: [hit.point.x, hit.point.y, hit.point.z], modelId: hit.fragments.modelId, globalId: globalId ?? null });
      };
      canvas.addEventListener("click", this.pickHandler, { once: true });
    });
  }

  cancelPick() {
    const canvas = this.world.renderer?.three.domElement;
    if (canvas && this.pickHandler) canvas.removeEventListener("click", this.pickHandler);
    this.pickHandler = null;
    if (canvas) canvas.style.cursor = "";
    this.highlighter.enabled = true;
  }

  /** Draws issue pins as small coloured spheres. */
  setPins(pins: { position: [number, number, number]; color: string }[]) {
    for (const child of [...this.pins.children]) {
      const m = child as THREE.Mesh;
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
      this.pins.remove(m);
    }
    for (const p of pins) {
      const mesh = new THREE.Mesh(
        new THREE.SphereGeometry(0.18, 16, 12),
        new THREE.MeshBasicMaterial({ color: p.color, depthTest: false, transparent: true, opacity: 0.9 }),
      );
      mesh.renderOrder = 10;
      mesh.position.set(...p.position);
      this.pins.add(mesh);
    }
  }

  /**
   * Version comparison colours (Collaboration Pro "change visualization"): in the new
   * version added elements are green and changed ones orange, the rest optionally faded;
   * the old version, when loaded, is ghosted with removed elements in red. Uses highlighter
   * styles so a click selection still shows on top and the colours come back afterwards.
   */
  async showComparison(opts: {
    newModelId: string;
    added: string[];
    changed: string[];
    fadeUnchanged: boolean;
    oldModelId?: string | null;
    removed: string[];
  }): Promise<{ added: number; changed: number; removed: number }> {
    this.ensureCompareStyles();
    await this.clearComparison();
    const counts = { added: 0, changed: 0, removed: 0 };
    const paint = async (style: string, modelId: string, ids: number[]) => {
      if (ids.length) await this.highlighter.highlightByID(style, { [modelId]: new Set(ids) }, true, false);
    };
    const newModel = this.fragments.list.get(opts.newModelId);
    if (newModel) {
      const added = await localIds(newModel, opts.added);
      const changed = await localIds(newModel, opts.changed);
      counts.added = added.length;
      counts.changed = changed.length;
      await paint("cmp-added", opts.newModelId, added);
      await paint("cmp-changed", opts.newModelId, changed);
      if (opts.fadeUnchanged) {
        const skip = new Set([...added, ...changed]);
        await paint("cmp-faded", opts.newModelId, (await geometryIds(newModel)).filter((id) => !skip.has(id)));
      }
    }
    const oldModel = opts.oldModelId ? this.fragments.list.get(opts.oldModelId) : undefined;
    if (oldModel && opts.oldModelId) {
      const removed = await localIds(oldModel, opts.removed);
      counts.removed = removed.length;
      const skip = new Set(removed);
      await paint("cmp-removed", opts.oldModelId, removed);
      await paint("cmp-ghost", opts.oldModelId, (await geometryIds(oldModel)).filter((id) => !skip.has(id)));
    }
    this.fragments.core.update(true);
    return counts;
  }

  async clearComparison(): Promise<void> {
    for (const style of COMPARE_STYLES) {
      if (this.highlighter.styles.has(style) && this.highlighter.selection[style]) await this.highlighter.clear(style);
    }
    this.fragments.core.update(true);
  }

  /** Selects (and zooms to) an element by GlobalId in the first of the given models that has it. */
  async focusGuid(guid: string, modelIds: string[]): Promise<boolean> {
    for (const id of modelIds) {
      const model = this.fragments.list.get(id);
      if (!model) continue;
      const [localId] = await model.getLocalIdsByGuids([guid]);
      if (localId === null || localId === undefined) continue;
      await this.highlighter.highlightByID("select", { [id]: new Set([localId]) }, true, true);
      return true;
    }
    return false;
  }

  /** Selects the elements with these GlobalIds in every loaded model (optionally zooming to them). */
  async selectGuids(guids: string[], zoom = true): Promise<number> {
    await this.highlighter.clear("select");
    const map: OBC.ModelIdMap = {};
    let count = 0;
    for (const [modelId, model] of this.fragments.list) {
      const ids = await localIds(model, guids);
      if (ids.length) {
        map[modelId] = new Set(ids);
        count += ids.length;
      }
    }
    if (count) await this.highlighter.highlightByID("select", map, true, zoom);
    this.fragments.core.update(true);
    return count;
  }

  /**
   * "Modele sor" results: colours the matches (theme accent) in the given models, optionally
   * isolates them and zooms to them. Returns how many elements were found in the loaded models.
   */
  async showMatches(groups: { modelId: string; guids: string[] }[], opts: { isolate?: boolean; zoom?: boolean } = {}): Promise<number> {
    const styles = this.highlighter.styles;
    const color = new THREE.Color(cssColor("--primary", "#3b6fb5"));
    styles.set("q-match", { color, opacity: 1, transparent: false, renderedFaces: 0 as const, priority: 3 });
    await this.clearMatches(false);
    const map: OBC.ModelIdMap = {};
    let count = 0;
    for (const g of groups) {
      const model = this.fragments.list.get(g.modelId);
      if (!model || !g.guids.length) continue;
      const ids = await localIds(model, g.guids);
      if (!ids.length) continue;
      const set = (map[g.modelId] ??= new Set());
      ids.forEach((id) => set.add(id));
      count += ids.length;
    }
    if (count) {
      await this.highlighter.highlightByID("q-match", map, true, false);
      if (opts.isolate) await this.components.get(OBC.Hider).isolate(map);
      if (opts.zoom) await this.world.camera.fitToItems(map);
    }
    this.fragments.core.update(true);
    return count;
  }

  async clearMatches(showAll = true): Promise<void> {
    if (this.highlighter.styles.has("q-match") && this.highlighter.selection["q-match"]) await this.highlighter.clear("q-match");
    if (showAll && this.fragments.list.size) {
      await this.components.get(OBC.Hider).set(true);
      await this.reapplyRevitViews();
    }
    this.fragments.core.update(true);
  }

  /** GlobalIds of the current selection per model (model id = file version id). */
  async selectedGuids(): Promise<{ modelId: string; guids: string[] }[]> {
    const out: { modelId: string; guids: string[] }[] = [];
    for (const [modelId, ids] of Object.entries(this.highlighter.selection.select ?? {})) {
      const model = this.fragments.list.get(modelId);
      if (!model || !ids.size) continue;
      const guids = (await model.getGuidsByLocalIds([...ids])).filter((g): g is string => !!g);
      if (guids.length) out.push({ modelId, guids });
    }
    return out;
  }

  /**
   * 4D colouring: elements grouped by status (not started ghosted, in progress orange,
   * complete green, late red); elements linked to no activity optionally faded.
   */
  async show4D(groups: Record<FourDStatus, string[]>, fadeUnlinked: boolean): Promise<Record<FourDStatus, number>> {
    this.ensure4DStyles();
    await this.clear4D();
    const counts = { not_started: 0, in_progress: 0, complete: 0, late: 0 } as Record<FourDStatus, number>;
    for (const [modelId, model] of this.fragments.list) {
      const linked = new Set<number>();
      for (const status of Object.keys(counts) as FourDStatus[]) {
        const ids = await localIds(model, groups[status]);
        ids.forEach((id) => linked.add(id));
        counts[status] += ids.length;
        if (ids.length) await this.highlighter.highlightByID(`4d-${status}`, { [modelId]: new Set(ids) }, true, false);
      }
      if (fadeUnlinked) {
        const rest = (await geometryIds(model)).filter((id) => !linked.has(id));
        if (rest.length) await this.highlighter.highlightByID("4d-unlinked", { [modelId]: new Set(rest) }, true, false);
      }
    }
    this.fragments.core.update(true);
    return counts;
  }

  async clear4D(): Promise<void> {
    for (const style of FOURD_STYLES) {
      if (this.highlighter.styles.has(style) && this.highlighter.selection[style]) await this.highlighter.clear(style);
    }
    this.fragments.core.update(true);
  }

  private ensure4DStyles() {
    const styles = this.highlighter.styles;
    if (styles.has("4d-late")) return;
    const def = (hex: string, opacity: number, priority: number) => ({
      color: new THREE.Color(hex),
      opacity,
      transparent: opacity < 1,
      renderedFaces: 0 as const,
      priority,
    });
    styles.set("4d-unlinked", def(FOURD_COLORS.not_started, 0.08, -3));
    styles.set("4d-not_started", def(FOURD_COLORS.not_started, 0.2, -2));
    styles.set("4d-in_progress", def(FOURD_COLORS.in_progress, 1, 1));
    styles.set("4d-complete", def(FOURD_COLORS.complete, 1, 1));
    styles.set("4d-late", def(FOURD_COLORS.late, 1, 2));
  }

  private ensureCompareStyles() {
    const styles = this.highlighter.styles;
    if (styles.has("cmp-added")) return;
    const def = (hex: string, opacity: number, priority: number) => ({
      color: new THREE.Color(hex),
      opacity,
      transparent: opacity < 1,
      renderedFaces: 0 as const,
      priority,
    });
    styles.set("cmp-faded", def(COMPARE_COLORS.unchanged, 0.25, -2));
    styles.set("cmp-ghost", def(COMPARE_COLORS.unchanged, 0.12, -2));
    styles.set("cmp-added", def(COMPARE_COLORS.added, 1, 1));
    styles.set("cmp-changed", def(COMPARE_COLORS.changed, 1, 1));
    styles.set("cmp-removed", def(COMPARE_COLORS.removed, 1, 1));
  }

  // ------------------------------------------------------------------ model coordination

  /**
   * Federation: Fragments models keep the offset web-ifc moved them by on import
   * (COORDINATE_TO_ORIGIN). Aligning puts every model back into the first aligned model's
   * frame, so files that share project coordinates overlap like on the server (clash tests).
   */
  async align(modelId: string): Promise<void> {
    const model = this.fragments.list.get(modelId);
    if (!model || this.aligned.has(modelId)) return;
    // Marked before the await: the viewer's load effect can call this twice for one model.
    this.aligned.add(modelId);
    const own = await offsetOf(model);
    if (!this.fragments.list.has(modelId)) return;
    if (!this.baseOffset) {
      this.baseOffset = own;
      return;
    }
    // web-ifc's offsets are translations: place the model at (base offset − own offset).
    model.object.position.copy(this.baseOffset.clone().sub(own));
    model.object.updateMatrix();
    model.object.updateMatrixWorld(true);
    this.placeGrid();
    this.fragments.core.update(true);
  }

  /** IFC world point (metres, Z up) → viewer scene coordinates of a loaded model. */
  async ifcToScene(point: [number, number, number], modelId: string): Promise<THREE.Vector3 | null> {
    const model = this.fragments.list.get(modelId);
    if (!model) return null;
    const [x, y, z] = point;
    const v = new THREE.Vector3(x, z, -y).add(await offsetOf(model));
    return v.applyMatrix4(model.object.matrixWorld);
  }

  cameraState(): { position: [number, number, number]; target: [number, number, number]; projection: "perspective" | "orthographic" } {
    this.nav?.settle();
    const controls = this.world.camera.controls;
    const pos = controls.getPosition(new THREE.Vector3());
    const target = controls.getTarget(new THREE.Vector3());
    return {
      position: [pos.x, pos.y, pos.z],
      target: [target.x, target.y, target.z],
      projection: this.world.camera.projection.current === "Orthographic" ? "orthographic" : "perspective",
    };
  }

  async setCamera(c: { position: [number, number, number]; target: [number, number, number] }): Promise<void> {
    await this.world.camera.controls.setLookAt(...c.position, ...c.target, true);
    this.fragments.core.update(true);
  }

  /** Saved-view rules by IFC class: hide, isolate or colour. modelFiles maps model (version) id → file id. */
  async applyRules(rules: ViewRule[], modelFiles: Record<string, string>): Promise<void> {
    await this.clearRules();
    for (const [modelId, model] of this.fragments.list) {
      const fileId = modelFiles[modelId];
      for (const rule of rules) {
        if (rule.fileIds?.length && (!fileId || !rule.fileIds.includes(fileId))) continue;
        const ids = rule.classes.length ? await idsOfClasses(model, rule.classes) : await model.getLocalIds();
        if (rule.action === "hide") {
          if (ids.length) await model.setVisible(ids, false);
        } else if (rule.action === "isolate") {
          await model.setVisible(undefined, false);
          if (ids.length) await model.setVisible(ids, true);
        } else if (ids.length) {
          await model.setColor(ids, new THREE.Color(rule.color ?? "#d92d20"));
          if (rule.opacity !== undefined && rule.opacity < 1) await model.setOpacity(ids, rule.opacity);
        }
      }
    }
    this.fragments.core.update(true);
  }

  async clearRules(): Promise<void> {
    for (const model of this.fragments.list.values()) {
      await model.resetVisible();
      await model.resetColor(undefined);
      await model.resetOpacity(undefined);
    }
    await this.reapplyRevitViews();
    this.fragments.core.update(true);
  }

  /**
   * Clash view: isolates the two elements, colours A red and B blue, marks the clash point
   * and zooms to them. Returns false when an element is not found in its model.
   */
  async showClash(opts: {
    a: { modelId: string; globalId: string };
    b: { modelId: string; globalId: string };
    point?: [number, number, number];
    isolate?: boolean;
  }): Promise<boolean> {
    await this.clearClash();
    const styles = this.highlighter.styles;
    if (!styles.has("clash-a")) {
      const def = (hex: string) => ({ color: new THREE.Color(hex), opacity: 1, transparent: false, renderedFaces: 0 as const, priority: 2 });
      styles.set("clash-a", def(CLASH_COLORS.a));
      styles.set("clash-b", def(CLASH_COLORS.b));
    }
    const map: OBC.ModelIdMap = {};
    let found = 0;
    for (const [key, side] of [
      ["clash-a", opts.a],
      ["clash-b", opts.b],
    ] as const) {
      const model = this.fragments.list.get(side.modelId);
      if (!model) continue;
      const [localId] = await model.getLocalIdsByGuids([side.globalId]);
      if (localId === null || localId === undefined) continue;
      found++;
      (map[side.modelId] ??= new Set()).add(localId);
      await this.highlighter.highlightByID(key, { [side.modelId]: new Set([localId]) }, true, false);
    }
    if (!found) return false;
    if (opts.isolate !== false) await this.components.get(OBC.Hider).isolate(map);
    let point: THREE.Vector3 | null = null;
    if (opts.point) {
      const p = await this.ifcToScene(opts.point, opts.a.modelId);
      point = p;
      if (p) {
        const mesh = new THREE.Mesh(
          new THREE.SphereGeometry(0.06, 16, 12),
          new THREE.MeshBasicMaterial({ color: "#f79009", depthTest: false, transparent: true, opacity: 0.95 }),
        );
        mesh.renderOrder = 11;
        mesh.position.copy(p);
        this.clashMarker.add(mesh);
      }
    }
    await this.frameClash(map, point);
    this.fragments.core.update(true);
    return found === 2;
  }

  /**
   * Frames the clash itself, not the two whole elements: a long pipe through a slab used to fit both
   * elements, so the clash was a few pixels on screen (#206). The sphere is centred on the clash point
   * (else the overlap of the two boxes, else the gap between them) and sized from the overlap, kept
   * between CLASH_FRAME.min and CLASH_FRAME.max metres; the view direction stays as it is.
   */
  private async frameClash(map: OBC.ModelIdMap, point: THREE.Vector3 | null): Promise<void> {
    const boxes: THREE.Box3[] = [];
    for (const [modelId, ids] of Object.entries(map)) {
      const model = this.fragments.list.get(modelId);
      if (!model) continue;
      for (const id of ids) {
        try {
          const box = await model.getMergedBox([id]);
          if (!box.isEmpty()) boxes.push(box);
        } catch {
          /* no geometry for this element: framed from the point or the other element */
        }
      }
    }
    const sphere = clashFrame(boxes, point);
    if (!sphere) return this.world.camera.fitToItems(map);
    await this.world.camera.controls.fitToSphere(sphere, true);
  }

  // ---------------------------------------------------------------- model tree and search

  /**
   * Element records (class, storey, type, Name, Tag, GlobalId, properties) of the loaded models
   * (or the given ones). Built once per model; pass `signal.aborted = true` to stop a long scan.
   */
  async elementIndex(opts: { modelIds?: string[]; onProgress?: (done: number, total: number) => void; signal?: { aborted: boolean } } = {}): Promise<ElementRecord[]> {
    const ids = opts.modelIds ?? this.loadedIds;
    const done = new Map<string, number>();
    const totals = new Map<string, number>();
    const parts = await Promise.all(
      ids.map(async (id) => {
        const model = this.fragments.list.get(id);
        if (!model) return [];
        let pending = this.indexCache.get(id);
        if (!pending) {
          pending = indexModel(model as never, id, {
            signal: opts.signal,
            onProgress: (d, t) => {
              done.set(id, d);
              totals.set(id, t);
              const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
              opts.onProgress?.(sum(done), sum(totals));
            },
          });
          this.indexCache.set(id, pending);
          // An aborted or failed scan must not stay cached as if it were complete.
          pending.then(
            () => opts.signal?.aborted && this.indexCache.get(id) === pending && this.indexCache.delete(id),
            () => this.indexCache.get(id) === pending && this.indexCache.delete(id),
          );
        }
        return pending;
      }),
    );
    return parts.flat();
  }

  /** Storey names bottom to top by elevation (all loaded models), for the model tree order. */
  async storeyOrder(): Promise<string[]> {
    const rows: { name: string; elevation: number | null }[] = [];
    for (const model of this.fragments.list.values()) {
      const ids = Object.values(await model.getItemsOfCategories([/^IFCBUILDINGSTOREY$/i])).flat();
      if (!ids.length) continue;
      const data = await model.getItemsData(ids, { attributesDefault: true, relationsDefault: { attributes: false, relations: false } });
      for (const d of data) {
        const name = valueOf(d.Name) ?? valueOf(d.LongName);
        const elevation = Number(valueOf(d.Elevation));
        if (name) rows.push({ name, elevation: valueOf(d.Elevation) === null || Number.isNaN(elevation) ? null : elevation });
      }
    }
    return sortStoreys(rows).map((r) => r.name);
  }

  private toMap(groups: { modelId: string; ids: number[] }[]): OBC.ModelIdMap {
    const map: OBC.ModelIdMap = {};
    for (const g of groups) {
      if (!this.fragments.list.has(g.modelId) || !g.ids.length) continue;
      const set = (map[g.modelId] ??= new Set());
      for (const id of g.ids) set.add(id);
    }
    return map;
  }

  /** Shows or hides elements (model tree checkboxes). */
  async setItemsVisible(groups: { modelId: string; ids: number[] }[], visible: boolean): Promise<void> {
    for (const g of groups) {
      const model = this.fragments.list.get(g.modelId);
      if (model && g.ids.length) await model.setVisible(g.ids, visible);
    }
    this.fragments.core.update(true);
  }

  /** Zooms the camera to the elements. */
  async focusItems(groups: { modelId: string; ids: number[] }[]): Promise<boolean> {
    const map = this.toMap(groups);
    if (!Object.keys(map).length) return false;
    await this.world.camera.fitToItems(map);
    this.fragments.core.update(true);
    return true;
  }

  /** Selects the elements (properties panel opens for the first one), optionally zooming to them. */
  async selectItems(groups: { modelId: string; ids: number[] }[], zoom = true): Promise<number> {
    await this.highlighter.clear("select");
    const map = this.toMap(groups);
    const count = Object.values(map).reduce((n, s) => n + s.size, 0);
    if (count) await this.highlighter.highlightByID("select", map, true, zoom);
    this.fragments.core.update(true);
    return count;
  }

  /**
   * Search / filter result: isolates the elements, or colours them (and fades the rest), and
   * optionally zooms to them. `clearItems()` brings everything back.
   */
  async showItems(groups: { modelId: string; ids: number[] }[], opts: { mode: "isolate" | "color"; color?: string; zoom?: boolean }): Promise<number> {
    await this.clearItems(false);
    const map = this.toMap(groups);
    const count = Object.values(map).reduce((n, s) => n + s.size, 0);
    if (!count) return 0;
    if (opts.mode === "isolate") {
      await this.components.get(OBC.Hider).isolate(map);
    } else {
      this.highlighter.styles.set("vt-filter", {
        color: new THREE.Color(opts.color ?? cssColor("--primary", "#3b6fb5")),
        opacity: 1,
        transparent: false,
        renderedFaces: 0 as const,
        priority: 3,
      });
      await this.highlighter.highlightByID("vt-filter", map, true, false);
    }
    if (opts.zoom) await this.world.camera.fitToItems(map);
    this.fragments.core.update(true);
    return count;
  }

  async clearItems(showAll = true): Promise<void> {
    if (this.highlighter.styles.has("vt-filter") && this.highlighter.selection["vt-filter"]) await this.highlighter.clear("vt-filter");
    if (showAll && this.fragments.list.size) {
      await this.components.get(OBC.Hider).set(true);
      await this.reapplyRevitViews();
    }
    this.fragments.core.update(true);
  }

  /** Shows every element again but keeps the clash colours (and what the Revit views shown hide). */
  async showAll(): Promise<void> {
    await this.components.get(OBC.Hider).set(true);
    await this.reapplyRevitViews();
    this.fragments.core.update(true);
  }

  async clearClash(): Promise<void> {
    for (const style of ["clash-a", "clash-b"]) {
      if (this.highlighter.styles.has(style) && this.highlighter.selection[style]) await this.highlighter.clear(style);
    }
    for (const child of [...this.clashMarker.children]) {
      const m = child as THREE.Mesh;
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
      this.clashMarker.remove(m);
    }
    if (this.fragments.list.size) await this.components.get(OBC.Hider).set(true);
    this.fragments.core.update(true);
  }

  dispose() {
    this.onDemand?.dispose();
    this.onDemand = null;
    this.nav?.dispose();
    this.nav = null;
    this.cancelPick();
    this.extras?.dispose();
    this.extras = null;
    this.components.dispose();
  }
}

/**
 * Translation web-ifc applied on import (COORDINATE_TO_ORIGIN): scene = IFC world (Y up) + offset.
 * Read from getCoordinates(): getCoordinationMatrix() hands out a cached matrix that is still
 * empty while a concurrent first call is pending.
 */
async function offsetOf(model: { getCoordinates(): Promise<number[]> }): Promise<THREE.Vector3> {
  const [x = 0, y = 0, z = 0] = await model.getCoordinates();
  return new THREE.Vector3(x, y, z);
}

export const CLASH_COLORS = { a: "#d92d20", b: "#2e90fa" };

/** A colour token of the app theme (light / dark) for three.js materials. */
export function cssColor(token: string, fallback: string): string {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
    return v || fallback;
  } catch {
    return fallback;
  }
}

/** Local ids of elements of the given IFC classes ("IfcWall" also matches IfcWallStandardCase). */
async function idsOfClasses(model: { getItemsOfCategories(c: RegExp[]): Promise<Record<string, number[]>> }, classes: string[]) {
  const res = await model.getItemsOfCategories(
    classes.map((c) => new RegExp(`^${c.trim().replace(/[^A-Za-z0-9_]/g, "")}(standardcase|elementedcase)?$`, "i")),
  );
  return Object.values(res).flat();
}

export const COMPARE_COLORS = { added: "#12b76a", changed: "#f79009", removed: "#d92d20", unchanged: "#9aa5b1" };
const COMPARE_STYLES = ["cmp-faded", "cmp-ghost", "cmp-added", "cmp-changed", "cmp-removed"];

export type FourDStatus = "not_started" | "in_progress" | "complete" | "late";
export const FOURD_COLORS: Record<FourDStatus, string> = {
  not_started: "#9aa5b1",
  in_progress: "#f79009",
  complete: "#12b76a",
  late: "#d92d20",
};
const FOURD_STYLES = ["4d-unlinked", "4d-not_started", "4d-in_progress", "4d-complete", "4d-late"];

async function localIds(model: { getLocalIdsByGuids(g: string[]): Promise<(number | null)[]> }, guids: string[]) {
  if (!guids.length) return [];
  return (await model.getLocalIdsByGuids(guids)).filter((x): x is number => x !== null && x !== undefined);
}

/**
 * All items of a model, for fading / ghosting. (getItemsIdsWithGeometry() did not settle
 * for small models in Fragments 3.4, so the plain local id list is used; items without
 * geometry are simply not drawn.)
 */
async function geometryIds(model: { getLocalIds(): Promise<number[]> }) {
  return model.getLocalIds();
}

function valueOf(attr: unknown): string | null {
  if (attr && typeof attr === "object" && "value" in attr) {
    const v = (attr as { value: unknown }).value;
    return v === null || v === undefined ? null : String(v);
  }
  return null;
}

type Data = Record<string, unknown>;

/** Name of the storey an element is directly contained in (ContainedInStructure). */
function storeyOf(data: Data): string | null {
  const list = data.ContainedInStructure;
  if (!Array.isArray(list)) return null;
  for (const s of list as Data[]) {
    if (/storey/i.test(valueOf(s._category) ?? "")) return valueOf(s.Name) ?? valueOf(s.LongName);
  }
  return null;
}

/** Turns That Open item data into readable groups: attributes, then one group per property set. */
function toGroups(data: Data): { name: string; rows: [string, string][] }[] {
  const groups: { name: string; rows: [string, string][] }[] = [];
  const attrs: [string, string][] = [];
  for (const [k, v] of Object.entries(data)) {
    if (Array.isArray(v)) continue;
    const val = valueOf(v);
    if (val !== null && !k.startsWith("_")) attrs.push([k, val]);
  }
  const cat = valueOf(data._category);
  if (cat) attrs.unshift([vt("props.class"), cat]);
  groups.push({ name: vt("props.attributes"), rows: attrs });

  for (const rel of ["IsDefinedBy", "ContainedInStructure"]) {
    const list = data[rel];
    if (!Array.isArray(list)) continue;
    for (const set of list as Data[]) {
      const name = valueOf(set.Name) ?? valueOf(set._category) ?? rel;
      const rows: [string, string][] = [];
      const props = (set.HasProperties ?? set.Quantities ?? []) as Data[];
      if (Array.isArray(props) && props.length) {
        for (const p of props) {
          const pname = valueOf(p.Name);
          const pval =
            valueOf(p.NominalValue) ?? valueOf(p.LengthValue) ?? valueOf(p.AreaValue) ?? valueOf(p.VolumeValue) ?? valueOf(p.CountValue);
          if (pname) rows.push([pname, pval ?? "—"]);
        }
      } else if (rel === "ContainedInStructure") {
        rows.push(["Konum", name]);
      }
      if (rows.length) groups.push({ name: rel === "ContainedInStructure" ? "Konum" : name, rows });
    }
  }
  return groups;
}

/** Radius limits (metres) of the sphere a clash is framed with. */
export const CLASH_FRAME = { min: 0.75, max: 6 } as const;

/**
 * The sphere to frame a clash with: centred on the clash point, else on the overlap of the boxes (hard
 * clash), else halfway between the boxes' nearest points (clearance clash); radius from the overlap or
 * gap size, clamped to CLASH_FRAME. Null without any box or point.
 */
export function clashFrame(boxes: readonly THREE.Box3[], point: THREE.Vector3 | null): THREE.Sphere | null {
  const [a, b] = boxes;
  let region: THREE.Box3 | null = null;
  if (a && b) {
    const overlap = a.clone().intersect(b);
    if (!overlap.isEmpty()) region = overlap;
    else {
      // Clearance clash: the box spanning the nearest points of the two boxes.
      const pa = a.clampPoint(b.getCenter(new THREE.Vector3()), new THREE.Vector3());
      const pb = b.clampPoint(pa, new THREE.Vector3());
      region = new THREE.Box3().setFromPoints([pa, pb]);
    }
  } else if (a) region = a.clone();
  if (!region && !point) return null;
  const center = point?.clone() ?? region!.getCenter(new THREE.Vector3());
  const size = region ? region.getSize(new THREE.Vector3()).length() : 0;
  const radius = Math.min(CLASH_FRAME.max, Math.max(CLASH_FRAME.min, size * 1.5));
  return new THREE.Sphere(center, radius);
}

/**
 * Reads a response body, reporting bytes as they arrive. The total is the decoded size the server
 * names (X-Decoded-Length, for a compressed response) or Content-Length when the body is not
 * compressed; null when unknown.
 */
export async function readBody(res: Response, onBytes: (loaded: number, total: number | null) => void): Promise<ArrayBuffer> {
  const header = (name: string) => {
    const n = Number(res.headers.get(name));
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const total = header("x-decoded-length") ?? (res.headers.get("content-encoding") ? null : header("content-length"));
  if (!res.body) {
    const buffer = await res.arrayBuffer();
    onBytes(buffer.byteLength, total ?? buffer.byteLength);
    return buffer;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onBytes(loaded, total);
  }
  const out = new Uint8Array(loaded);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out.buffer;
}

/** Waits for a promise, at most `ms`; a rejection counts as settled. */
/** Most Fit waits for the per-element boxes of one model before it uses the model box. */
const FIT_BOXES_WAIT_MS = 4000;

async function settleWithin(p: Promise<unknown> | unknown, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.resolve(p).catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}
