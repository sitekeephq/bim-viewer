/**
 * Element index of the loaded models for the model tree and the search panel: one record per
 * element with class, storey, type, Name, Tag, GlobalId and the "Pset.Property" values. The pure
 * parts (record building, property filter, search, tree) are unit tested; the async builder reads
 * That Open item data in chunks.
 */

export interface ElementRecord {
  modelId: string;
  localId: number;
  guid: string | null;
  /** IFC class, e.g. IFCWALL. */
  category: string;
  name: string | null;
  tag: string | null;
  storey: string | null;
  /** Name of the element's type (IsTypedBy), falling back to ObjectType. */
  typeName: string | null;
  /** "Pset_WallCommon.FireRating" -> "EI60". */
  props: Record<string, string>;
}

type Data = Record<string, unknown>;

function valueOf(attr: unknown): string | null {
  if (attr && typeof attr === "object" && "value" in attr) {
    const v = (attr as { value: unknown }).value;
    return v === null || v === undefined ? null : String(v);
  }
  return null;
}

/** Item data requested per element: attributes, property sets, storey and type. */
export const INDEX_DATA_CONFIG = {
  attributesDefault: true,
  relations: {
    IsDefinedBy: { attributes: true, relations: true },
    ContainedInStructure: { attributes: true, relations: false },
    IsTypedBy: { attributes: true, relations: false },
  },
  relationsDefault: { attributes: false, relations: false },
};

/** Builds a record from That Open item data (pure). */
export function recordFromData(modelId: string, localId: number, guid: string | null, data: Data): ElementRecord {
  const props: Record<string, string> = {};
  const defined = data.IsDefinedBy;
  if (Array.isArray(defined)) {
    for (const set of defined as Data[]) {
      const setName = valueOf(set.Name);
      if (!setName) continue;
      const list = (set.HasProperties ?? set.Quantities ?? []) as Data[];
      if (!Array.isArray(list)) continue;
      for (const p of list) {
        const pname = valueOf(p.Name);
        const pval =
          valueOf(p.NominalValue) ?? valueOf(p.LengthValue) ?? valueOf(p.AreaValue) ?? valueOf(p.VolumeValue) ?? valueOf(p.CountValue);
        if (pname && pval !== null) props[`${setName}.${pname}`] = pval;
      }
    }
  }
  let storey: string | null = null;
  const contained = data.ContainedInStructure;
  if (Array.isArray(contained)) {
    for (const s of contained as Data[]) {
      if (/storey/i.test(valueOf(s._category) ?? "")) {
        storey = valueOf(s.Name) ?? valueOf(s.LongName);
        break;
      }
    }
  }
  let typeName: string | null = null;
  const typed = data.IsTypedBy;
  if (Array.isArray(typed) && typed.length) typeName = valueOf((typed as Data[])[0]!.Name);
  return {
    modelId,
    localId,
    guid,
    category: (valueOf(data._category) ?? "IFCBUILDINGELEMENTPROXY").toUpperCase(),
    name: valueOf(data.Name),
    tag: valueOf(data.Tag),
    storey,
    typeName: typeName ?? valueOf(data.ObjectType),
    props,
  };
}

interface IndexableModel {
  getItemsIdsWithGeometry?(): Promise<number[]>;
  getLocalIds(): Promise<number[]>;
  getItemsData(ids: number[], config?: object): Promise<Data[]>;
  getGuidsByLocalIds(ids: number[]): Promise<(string | null)[]>;
}

/** Reads every element with geometry of a model into records, in chunks (cancellable). */
export async function indexModel(
  model: IndexableModel,
  modelId: string,
  opts: { chunk?: number; signal?: { aborted: boolean }; onProgress?: (done: number, total: number) => void } = {},
): Promise<ElementRecord[]> {
  const chunk = opts.chunk ?? 300;
  const ids = (await (model.getItemsIdsWithGeometry?.() ?? model.getLocalIds())) ?? [];
  const out: ElementRecord[] = [];
  for (let i = 0; i < ids.length; i += chunk) {
    if (opts.signal?.aborted) break;
    const part = ids.slice(i, i + chunk);
    const [data, guids] = await Promise.all([model.getItemsData(part, INDEX_DATA_CONFIG), model.getGuidsByLocalIds(part)]);
    part.forEach((id, k) => out.push(recordFromData(modelId, id, guids[k] ?? null, data[k] ?? {})));
    opts.onProgress?.(Math.min(i + chunk, ids.length), ids.length);
  }
  return out;
}

// ---------------------------------------------------------------------------- search & filter

/** Case and accent insensitive, Turkish dotted / dotless i included ("EI60" = "ei60" = "Eı60"). */
const fold = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/\u0131/g, "i");

/** Name, Tag or GlobalId contains the text (case and accent insensitive; GlobalId also exact). */
export function searchRecords(records: readonly ElementRecord[], query: string, limit = 500): ElementRecord[] {
  const q = fold(query.trim());
  if (!q) return [];
  const out: ElementRecord[] = [];
  for (const r of records) {
    if ((r.name && fold(r.name).includes(q)) || (r.tag && fold(r.tag).includes(q)) || (r.guid && fold(r.guid).includes(q))) {
      out.push(r);
      if (out.length >= limit) break;
    }
  }
  return out;
}

export type FilterOp = "=" | "!=" | "~" | ">" | "<";
export interface PropertyFilter {
  /** Property set; empty matches the property in any set. */
  pset: string;
  property: string;
  op: FilterOp;
  value: string;
}

/**
 * Parses "Pset_WallCommon.FireRating = EI60", "FireRating != EI30", "Name ~ beton" (contains),
 * "Pset.Height > 2.5". Returns null when the text is not a filter.
 */
export function parseFilter(text: string): PropertyFilter | null {
  const m = /^\s*([^=!~<>]+?)\s*(!=|=|~|>|<)\s*(.*?)\s*$/.exec(text);
  if (!m) return null;
  const left = m[1]!;
  const dot = left.indexOf(".");
  const pset = dot > 0 ? left.slice(0, dot).trim() : "";
  const property = (dot > 0 ? left.slice(dot + 1) : left).trim();
  if (!property) return null;
  return { pset, property, op: m[2] as FilterOp, value: m[3]!.replace(/^"(.*)"$/, "$1") };
}

function compare(actual: string, op: FilterOp, expected: string): boolean {
  const a = fold(actual);
  const e = fold(expected);
  switch (op) {
    case "=":
      return a === e;
    case "!=":
      return a !== e;
    case "~":
      return a.includes(e);
    default: {
      const x = Number(actual.replace(",", "."));
      const y = Number(expected.replace(",", "."));
      if (Number.isNaN(x) || Number.isNaN(y)) return false;
      return op === ">" ? x > y : x < y;
    }
  }
}

/** The value of the named property: Name / Tag / ObjectType-like attributes count as properties. */
export function propertyValues(r: ElementRecord, f: PropertyFilter): string[] {
  const out: string[] = [];
  const prop = fold(f.property);
  const set = fold(f.pset);
  for (const [key, value] of Object.entries(r.props)) {
    const dot = key.indexOf(".");
    if (fold(key.slice(dot + 1)) !== prop) continue;
    if (set && fold(key.slice(0, dot)) !== set) continue;
    out.push(value);
  }
  if (!set) {
    if (prop === "name" && r.name !== null) out.push(r.name);
    if (prop === "tag" && r.tag !== null) out.push(r.tag);
    if (prop === "globalid" && r.guid !== null) out.push(r.guid);
    if (prop === "class" || prop === "ifcclass") out.push(r.category);
    if (prop === "storey" && r.storey !== null) out.push(r.storey);
    if (prop === "type" && r.typeName !== null) out.push(r.typeName);
  }
  return out;
}

export function matchesFilter(r: ElementRecord, f: PropertyFilter): boolean {
  const values = propertyValues(r, f);
  // "!=" is true when the element has no such value at all or none equals it.
  if (f.op === "!=") return values.every((v) => compare(v, f.op, f.value));
  return values.some((v) => compare(v, f.op, f.value));
}

export function filterRecords(records: readonly ElementRecord[], f: PropertyFilter): ElementRecord[] {
  return records.filter((r) => matchesFilter(r, f));
}

/** Distinct "Pset.Property" names with how many elements have them (for the filter's suggestions). */
export function propertyNames(records: readonly ElementRecord[], limit = 200): { name: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const r of records) for (const key of Object.keys(r.props)) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit);
}

/** Groups records as `{ modelId, ids }` (what the engine's show / hide / focus calls take). */
export function toGroups(records: readonly ElementRecord[]): { modelId: string; ids: number[] }[] {
  const by = new Map<string, number[]>();
  for (const r of records) (by.get(r.modelId) ?? by.set(r.modelId, []).get(r.modelId)!).push(r.localId);
  return [...by.entries()].map(([modelId, ids]) => ({ modelId, ids }));
}

// ---------------------------------------------------------------------------- model tree

export type TreeKind = "storey" | "class" | "type";
export interface TreeNode {
  /** Stable key (path) for state: "s:Kat 1", "s:Kat 1/c:IFCWALL", ... */
  key: string;
  kind: TreeKind;
  label: string;
  count: number;
  /** Raw class (class and type nodes), so hosts can localize the label. */
  category?: string;
  ids: { modelId: string; ids: number[] }[];
  children: TreeNode[];
}

const collator = new Intl.Collator("tr-TR", { numeric: true, sensitivity: "base" });
export const NO_STOREY = "";
export const NO_TYPE = "";

/** Storey > class > type. Storeys keep the order of `storeyOrder` (bottom up), others sort by name. */
export function buildModelTree(records: readonly ElementRecord[], storeyOrder: readonly string[] = []): TreeNode[] {
  type Bucket = { recs: ElementRecord[] };
  const storeys = new Map<string, Bucket>();
  for (const r of records) {
    const k = r.storey ?? NO_STOREY;
    (storeys.get(k) ?? storeys.set(k, { recs: [] }).get(k)!).recs.push(r);
  }
  const rank = (s: string) => {
    const i = storeyOrder.indexOf(s);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  const node = (key: string, kind: TreeKind, label: string, recs: ElementRecord[], children: TreeNode[], category?: string): TreeNode => ({
    key,
    kind,
    label,
    count: recs.length,
    ...(category !== undefined && { category }),
    ids: toGroups(recs),
    children,
  });
  const group = <T>(recs: ElementRecord[], by: (r: ElementRecord) => T) => {
    const m = new Map<T, ElementRecord[]>();
    for (const r of recs) (m.get(by(r)) ?? m.set(by(r), []).get(by(r))!).push(r);
    return m;
  };
  const out: TreeNode[] = [];
  for (const [storey, { recs }] of storeys) {
    const sKey = `s:${storey}`;
    const classes: TreeNode[] = [];
    for (const [cat, crecs] of group(recs, (r) => r.category)) {
      const cKey = `${sKey}/c:${cat}`;
      const types: TreeNode[] = [];
      for (const [type, trecs] of group(crecs, (r) => r.typeName ?? NO_TYPE)) {
        types.push(node(`${cKey}/t:${type}`, "type", type, trecs, [], cat));
      }
      types.sort((a, b) => collator.compare(a.label, b.label));
      classes.push(node(cKey, "class", cat, crecs, types, cat));
    }
    classes.sort((a, b) => collator.compare(a.label, b.label));
    out.push(node(sKey, "storey", storey, recs, classes));
  }
  return out.sort((a, b) => {
    // Elements without a storey go last.
    if ((a.label === NO_STOREY) !== (b.label === NO_STOREY)) return a.label === NO_STOREY ? 1 : -1;
    return rank(a.label) - rank(b.label) || collator.compare(a.label, b.label);
  });
}

/** Keeps the nodes (and parents) whose label or a descendant's label contains the text. */
export function filterTree(nodes: readonly TreeNode[], text: string, labelOf: (n: TreeNode) => string = (n) => n.label): TreeNode[] {
  const q = fold(text.trim());
  if (!q) return nodes as TreeNode[];
  const walk = (n: TreeNode): TreeNode | null => {
    if (fold(labelOf(n)).includes(q)) return n;
    const kids = n.children.map(walk).filter((c): c is TreeNode => !!c);
    return kids.length ? { ...n, children: kids } : null;
  };
  return nodes.map(walk).filter((n): n is TreeNode => !!n);
}
