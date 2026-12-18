/**
 * The 3D views of a Revit model converted to IFC (rvt-rs `rvt-ifc --views-json`, schema "rvt-rs/revit-views/1"):
 * every 3D view that is not a template, the one the model's Publish Settings (or its Starting View, or `{3D}`) open,
 * and for each view its camera and the GlobalIds of the elements it hides (elements hidden in the view, categories
 * turned off). The host hands the file to the engine per model (`ViewerEngine.setRevitViews`); the engine hides the
 * default view's elements and the viewer tools offer the other views ("Revit views" in the visibility panel).
 *
 * Coordinates are the IFC's: metres, Z up. The viewer's scene is (x, z, −y) plus the model's offset.
 */

export type RevitVec3 = [number, number, number];

export interface RevitViewCamera {
  /** The eye, IFC coordinates (metres). */
  eye: RevitVec3;
  /** Unit looking direction, IFC axes. */
  direction: RevitVec3;
  /** Unit up direction, IFC axes. */
  up: RevitVec3;
  /** The point looked at, where Revit stores one on the looking axis. */
  target?: RevitVec3;
  /** A camera (perspective) view; an orthographic 3D view otherwise. */
  perspective: boolean;
}

export interface RevitView {
  /** The view's Revit ElementId. */
  id: number;
  name: string;
  /** The view the model opens with. */
  default: boolean;
  /** In a set the model's Publish Settings tick. */
  published: boolean;
  publish_sets?: string[];
  /** The model's Starting View. */
  starting: boolean;
  camera: RevitViewCamera | null;
  /** GlobalIds of the elements the view hides. */
  hidden: string[];
  /** The view settings the hidden list does not take into account ("phase_filter", "view_filters", "section_box"). */
  not_applied?: string[];
}

export interface RevitViews {
  schema: string;
  /** ElementId of the view to open, null when there is none (every element shows). */
  default_view: number | null;
  /** Where the default comes from: the Publish Settings, the Starting View or Revit's default 3D view. */
  default_source: "publish" | "starting" | "default3d" | null;
  /** Published views first (in the order of their sets), then the Starting View, then the others by name. */
  views: RevitView[];
}

/** A Revit view as the picker lists it. */
export interface RevitViewItem {
  id: number;
  name: string;
  default: boolean;
  published: boolean;
  starting: boolean;
  hiddenCount: number;
}

/** One model's views in the picker. */
export interface RevitViewsRow {
  modelId: string;
  /** The host's name for the model (file name), when it gave one. */
  label: string | null;
  views: RevitViewItem[];
  /** The view shown, null for "All elements". */
  active: number | null;
}

const vec3 = (v: unknown): RevitVec3 | null =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n)) ? [v[0], v[1], v[2]] : null;

function camera(v: unknown): RevitViewCamera | null {
  if (!v || typeof v !== "object") return null;
  const c = v as Record<string, unknown>;
  const eye = vec3(c.eye);
  const direction = vec3(c.direction);
  const up = vec3(c.up);
  if (!eye || !direction || !up) return null;
  const target = vec3(c.target);
  return { eye, direction, up, ...(target && { target }), perspective: c.perspective === true };
}

/** The views file, checked; null when it is not one (another schema, no views). */
export function parseRevitViews(json: unknown): RevitViews | null {
  if (!json || typeof json !== "object") return null;
  const d = json as Record<string, unknown>;
  if (typeof d.schema !== "string" || !d.schema.startsWith("rvt-rs/revit-views/")) return null;
  if (!Array.isArray(d.views)) return null;
  const views: RevitView[] = [];
  for (const raw of d.views) {
    if (!raw || typeof raw !== "object") continue;
    const v = raw as Record<string, unknown>;
    if (typeof v.id !== "number" || typeof v.name !== "string") continue;
    views.push({
      id: v.id,
      name: v.name,
      default: v.default === true,
      published: v.published === true,
      ...(Array.isArray(v.publish_sets) && { publish_sets: v.publish_sets.filter((s): s is string => typeof s === "string") }),
      starting: v.starting === true,
      camera: camera(v.camera),
      hidden: Array.isArray(v.hidden) ? v.hidden.filter((g): g is string => typeof g === "string") : [],
      ...(Array.isArray(v.not_applied) && { not_applied: v.not_applied.filter((s): s is string => typeof s === "string") }),
    });
  }
  if (!views.length) return null;
  const def = typeof d.default_view === "number" && views.some((v) => v.id === d.default_view) ? d.default_view : null;
  const source = d.default_source === "publish" || d.default_source === "starting" || d.default_source === "default3d" ? d.default_source : null;
  return { schema: d.schema, default_view: def, default_source: def === null ? null : source, views };
}

/** The picker's items of a views file. */
export function revitViewItems(data: RevitViews): RevitViewItem[] {
  return data.views.map((v) => ({
    id: v.id,
    name: v.name,
    default: v.id === data.default_view,
    published: v.published,
    starting: v.starting,
    hiddenCount: v.hidden.length,
  }));
}

/** IFC direction (Z up) → scene direction (Y up): (x, z, −y). */
export function sceneDirection(d: RevitVec3): RevitVec3 {
  return [d[0], d[2], -d[1]];
}

/**
 * Where a perspective Revit view's camera looks: its stored target, else the point on the looking axis level with
 * the centre of what is shown (at least a metre ahead), so that orbiting turns about the model. Scene coordinates.
 */
export function lookTarget(eye: RevitVec3, direction: RevitVec3, center: RevitVec3 | null, target?: RevitVec3 | null): RevitVec3 {
  if (target) return target;
  const len = Math.hypot(...direction) || 1;
  const d: RevitVec3 = [direction[0] / len, direction[1] / len, direction[2] / len];
  let distance = 10;
  if (center) {
    const ahead = (center[0] - eye[0]) * d[0] + (center[1] - eye[1]) * d[1] + (center[2] - eye[2]) * d[2];
    distance = Math.max(1, ahead);
  }
  return [eye[0] + d[0] * distance, eye[1] + d[1] * distance, eye[2] + d[2] * distance];
}
