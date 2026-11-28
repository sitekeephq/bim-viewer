import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildModelTree,
  filterRecords,
  filterTree,
  indexModel,
  parseFilter,
  propertyNames,
  recordFromData,
  searchRecords,
  type ElementRecord,
} from "../src/core/element-index";
import { viewIdFromUrl, withViewId } from "../src/core/view-link";
import { setViewerLanguage, vt } from "../src/i18n";
import { ModelTreePanel, hiddenState } from "../src/react/ModelTreePanel";
import { SavedViewsPanel } from "../src/react/SavedViewsPanel";
import { ViewerSearchPanel } from "../src/react/ViewerSearchPanel";
import type { ViewerEngine } from "../src/core/ViewerEngine";

afterEach(() => {
  cleanup();
  setViewerLanguage("tr");
});

const attr = (value: unknown) => ({ value });
const prop = (name: string, value: string) => ({ Name: attr(name), NominalValue: attr(value) });
const data = (over: Record<string, unknown>) => ({
  _category: attr("IFCWALL"),
  Name: attr("Duvar 1"),
  Tag: attr("T-1"),
  ContainedInStructure: [{ _category: attr("IFCBUILDINGSTOREY"), Name: attr("Kat 1") }],
  IsTypedBy: [{ Name: attr("Beton 20") }],
  IsDefinedBy: [{ Name: attr("Pset_WallCommon"), HasProperties: [prop("FireRating", "EI60"), prop("IsExternal", "true")] }],
  ...over,
});

const recs: ElementRecord[] = [
  recordFromData("m", 1, "G-1", data({})),
  recordFromData("m", 2, "G-2", data({ Name: attr("Duvar 2"), IsTypedBy: [{ Name: attr("Beton 30") }], IsDefinedBy: [{ Name: attr("Pset_WallCommon"), HasProperties: [prop("FireRating", "EI30")] }] })),
  recordFromData("m", 3, "G-3", data({ _category: attr("IFCDOOR"), Name: attr("Kapı"), Tag: attr("D-9"), IsTypedBy: [], ObjectType: attr("Çelik kapı"), IsDefinedBy: [] })),
  recordFromData("m", 4, "G-4", data({ Name: attr("Üst duvar"), ContainedInStructure: [{ _category: attr("IFCBUILDINGSTOREY"), Name: attr("Kat 2") }] })),
  recordFromData("m", 5, "G-5", data({ Name: attr("Çatı"), ContainedInStructure: [] })),
];

describe("element records", () => {
  it("reads class, storey, type and property values", () => {
    expect(recs[0]).toMatchObject({ category: "IFCWALL", storey: "Kat 1", typeName: "Beton 20", tag: "T-1", guid: "G-1" });
    expect(recs[0]!.props["Pset_WallCommon.FireRating"]).toBe("EI60");
    expect(recs[2]!.typeName).toBe("Çelik kapı");
  });

  it("indexes a model in chunks", async () => {
    const ids = [1, 2, 3, 4, 5];
    const getItemsData = vi.fn(async (part: number[]) => part.map(() => data({})));
    const progress: number[] = [];
    const out = await indexModel(
      { getLocalIds: async () => ids, getItemsData, getGuidsByLocalIds: async (p: number[]) => p.map((i) => `g${i}`) },
      "m",
      { chunk: 2, onProgress: (d) => progress.push(d) },
    );
    expect(out).toHaveLength(5);
    expect(getItemsData).toHaveBeenCalledTimes(3);
    expect(progress).toEqual([2, 4, 5]);
  });

  it("stops an aborted scan", async () => {
    const signal = { aborted: false };
    const out = await indexModel(
      { getLocalIds: async () => [1, 2, 3, 4], getItemsData: async (p: number[]) => { signal.aborted = true; return p.map(() => data({})); }, getGuidsByLocalIds: async (p: number[]) => p.map(() => null) },
      "m",
      { chunk: 2, signal },
    );
    expect(out).toHaveLength(2);
  });
});

describe("search and filter", () => {
  it("finds by Name, Tag and GlobalId, ignoring case and accents", () => {
    expect(searchRecords(recs, "duvar").map((r) => r.localId)).toEqual([1, 2, 4]);
    expect(searchRecords(recs, "KAPI").map((r) => r.localId)).toEqual([3]);
    expect(searchRecords(recs, "d-9").map((r) => r.localId)).toEqual([3]);
    expect(searchRecords(recs, "g-5").map((r) => r.localId)).toEqual([5]);
    expect(searchRecords(recs, "  ")).toEqual([]);
    expect(searchRecords(recs, "duvar", 2)).toHaveLength(2);
  });

  it("parses Pset.Property = value", () => {
    expect(parseFilter("Pset_WallCommon.FireRating = EI60")).toEqual({ pset: "Pset_WallCommon", property: "FireRating", op: "=", value: "EI60" });
    expect(parseFilter('FireRating != "EI30"')).toEqual({ pset: "", property: "FireRating", op: "!=", value: "EI30" });
    expect(parseFilter("Name ~ duvar")?.op).toBe("~");
    expect(parseFilter("no operator")).toBeNull();
    expect(parseFilter("= x")).toBeNull();
  });

  it("filters by property value", () => {
    const ids = (t: string) => filterRecords(recs, parseFilter(t)!).map((r) => r.localId);
    expect(ids("Pset_WallCommon.FireRating = ei60")).toEqual([1, 4, 5]);
    expect(ids("FireRating = EI30")).toEqual([2]);
    expect(ids("FireRating != EI60")).toEqual([2, 3]);
    expect(ids("Name ~ duvar")).toEqual([1, 2, 4]);
    expect(ids("Class = IFCDOOR")).toEqual([3]);
    expect(ids("Pset_Other.FireRating = EI60")).toEqual([]);
    expect(propertyNames(recs)[0]).toEqual({ name: "Pset_WallCommon.FireRating", count: 4 });
  });

  it("compares numbers with > and <", () => {
    const r = recordFromData("m", 9, null, data({ IsDefinedBy: [{ Name: attr("Q"), HasProperties: [prop("Height", "2,5")] }] }));
    expect(filterRecords([r], parseFilter("Q.Height > 2")!)).toHaveLength(1);
    expect(filterRecords([r], parseFilter("Q.Height < 2")!)).toHaveLength(0);
  });
});

describe("model tree", () => {
  const tree = buildModelTree(recs, ["Kat 1", "Kat 2"]);

  it("nests storey > class > type, bottom up, without storey last", () => {
    expect(tree.map((n) => n.label)).toEqual(["Kat 1", "Kat 2", ""]);
    const kat1 = tree[0]!;
    expect(kat1.count).toBe(3);
    expect(kat1.children.map((c) => c.label)).toEqual(["IFCDOOR", "IFCWALL"]);
    expect(kat1.children[1]!.children.map((t) => [t.label, t.count])).toEqual([["Beton 20", 1], ["Beton 30", 1]]);
    expect(kat1.ids).toEqual([{ modelId: "m", ids: [1, 2, 3] }]);
  });

  it("filters keeping parents of matches", () => {
    const hit = filterTree(tree, "beton 30");
    expect(hit).toHaveLength(1);
    expect(hit[0]!.children[0]!.children[0]!.label).toBe("Beton 30");
    expect(filterTree(tree, "")).toBe(tree);
  });

  it("computes the tri-state of a node", () => {
    const kat1 = tree[0]!;
    expect(hiddenState(kat1, new Map())).toBe(0);
    expect(hiddenState(kat1, new Map([["m", new Set([1])]]))).toBe(0.5);
    expect(hiddenState(kat1, new Map([["m", new Set([1, 2, 3])]]))).toBe(1);
  });
});

describe("view links", () => {
  it("reads and writes ?view=", () => {
    expect(viewIdFromUrl("https://x.org/p/1/viewer?a=1&view=abc#h")).toBe("abc");
    expect(viewIdFromUrl("?view=")).toBeNull();
    expect(viewIdFromUrl("/viewer")).toBeNull();
    expect(withViewId("https://x.org/viewer?a=1#h", "v 1")).toBe("https://x.org/viewer?a=1&view=v+1#h");
    expect(withViewId("/viewer?view=old&a=1", "new")).toBe("/viewer?view=new&a=1");
    expect(withViewId("/viewer?view=old", null)).toBe("/viewer");
  });
});

function fakeEngine(extra: Record<string, unknown> = {}) {
  return {
    elementIndex: vi.fn(async () => recs),
    storeyOrder: vi.fn(async () => ["Kat 1", "Kat 2"]),
    setItemsVisible: vi.fn(async () => undefined),
    focusItems: vi.fn(async () => true),
    selectItems: vi.fn(async () => 1),
    showItems: vi.fn(async () => 1),
    clearItems: vi.fn(async () => undefined),
    selectGuids: vi.fn(async () => 1),
    selectedGuids: vi.fn(async () => [{ modelId: "m", guids: ["G-1", "G-2"] }]),
    viewpoint: vi.fn(async () => ({ camera: { position: [0, 0, 0], target: [1, 0, 0], projection: "perspective" }, fileVersionIds: ["m"] })),
    applyViewpoint: vi.fn(async () => undefined),
    ...extra,
  };
}
const asEngine = (e: ReturnType<typeof fakeEngine>) => e as unknown as ViewerEngine;

describe("ModelTreePanel", () => {
  it("hides a storey with its checkbox and zooms to it", async () => {
    setViewerLanguage("en");
    const engine = fakeEngine();
    render(<ModelTreePanel engine={asEngine(engine)} loadedIds={["m"]} />);
    const box = await screen.findByLabelText("Show or hide Kat 1");
    fireEvent.click(box);
    expect(engine.setItemsVisible).toHaveBeenCalledWith([{ modelId: "m", ids: [1, 2, 3] }], false);
    await waitFor(() => expect(screen.getByRole("button", { name: "Show all" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Zoom to Kat 1" }));
    expect(engine.focusItems).toHaveBeenCalledWith([{ modelId: "m", ids: [1, 2, 3] }]);
    fireEvent.click(screen.getByRole("button", { name: "Show all" }));
    expect(engine.clearItems).toHaveBeenCalledWith(true);
  });

  it("expands with the keyboard and closes on Esc", async () => {
    setViewerLanguage("en");
    const onClose = vi.fn();
    render(<ModelTreePanel engine={asEngine(fakeEngine())} loadedIds={["m"]} onClose={onClose} />);
    const row = (await screen.findByLabelText("Show or hide Kat 1")).closest("[role=treeitem]")!;
    expect(row.getAttribute("aria-expanded")).toBe("false");
    fireEvent.keyDown(row, { key: "ArrowRight" });
    await waitFor(() => expect(row.getAttribute("aria-expanded")).toBe("true"));
    expect(screen.getByLabelText("Show or hide Wall")).toBeTruthy();
    fireEvent.keyDown(row, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("shows a read error instead of throwing", async () => {
    setViewerLanguage("en");
    const engine = fakeEngine({ elementIndex: vi.fn(async () => { throw new Error("boom"); }) });
    render(<ModelTreePanel engine={asEngine(engine)} loadedIds={["m"]} />);
    expect((await screen.findByRole("alert")).textContent).toContain("boom");
  });
});

describe("ViewerSearchPanel", () => {
  it("searches, isolates the results and saves a selection set", async () => {
    setViewerLanguage("en");
    const engine = fakeEngine();
    const onSaveSet = vi.fn();
    render(<ViewerSearchPanel engine={asEngine(engine)} loadedIds={["m"]} sets={[]} onSaveSet={onSaveSet} />);
    const box = screen.getByLabelText("Search elements");
    await waitFor(() => expect(engine.elementIndex).toHaveBeenCalled());
    fireEvent.change(box, { target: { value: "duvar" } });
    expect(await screen.findByText("3 elements")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Isolate" }).at(-1)!);
    expect(engine.showItems).toHaveBeenCalledWith([{ modelId: "m", ids: [1, 2, 4] }], { mode: "isolate", zoom: true });
    fireEvent.change(screen.getByLabelText("Name of the set"), { target: { value: "Duvarlar" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save selection" })));
    expect(onSaveSet).toHaveBeenCalledWith("Duvarlar", ["G-1", "G-2"]);
  });

  it("applies a property filter and reports a bad one", async () => {
    setViewerLanguage("en");
    const engine = fakeEngine();
    render(<ViewerSearchPanel engine={asEngine(engine)} loadedIds={["m"]} />);
    await waitFor(() => expect(engine.elementIndex).toHaveBeenCalled());
    const input = screen.getByLabelText("Property filter", { selector: "input" });
    fireEvent.change(input, { target: { value: "nonsense" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Colour" })[0]!);
    expect(screen.getByRole("alert").textContent).toContain("Pset.Property = value");
    fireEvent.change(input, { target: { value: "Pset_WallCommon.FireRating = EI30" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Colour" })[0]!);
    expect(engine.showItems).toHaveBeenCalledWith([{ modelId: "m", ids: [2] }], { mode: "color", zoom: true });
  });
});

describe("SavedViewsPanel", () => {
  const vp = { camera: { position: [0, 0, 0], target: [1, 0, 0], projection: "perspective" }, fileVersionIds: ["m"] } as never;

  it("opens the view of a ?view= link once the models are loaded", async () => {
    setViewerLanguage("en");
    const engine = fakeEngine();
    const store = { list: vi.fn(async () => [{ id: "v1", name: "Plan", viewpoint: vp }]), save: vi.fn(), remove: vi.fn() };
    const { rerender } = render(<SavedViewsPanel engine={asEngine(engine)} loaded={false} store={store} activeId="v1" />);
    await screen.findByText("Plan");
    expect(engine.applyViewpoint).not.toHaveBeenCalled();
    rerender(<SavedViewsPanel engine={asEngine(engine)} loaded store={store} activeId="v1" />);
    await waitFor(() => expect(engine.applyViewpoint).toHaveBeenCalledTimes(1));
  });

  it("says when the linked view does not exist", async () => {
    setViewerLanguage("en");
    const store = { list: vi.fn(async () => []), save: vi.fn(), remove: vi.fn() };
    render(<SavedViewsPanel engine={asEngine(fakeEngine())} loaded store={store} activeId="gone" />);
    expect((await screen.findByRole("alert")).textContent).toBe(vt("views.notFound"));
  });

  it("saves, copies the link and deletes", async () => {
    setViewerLanguage("en");
    const engine = fakeEngine();
    const store = {
      list: vi.fn(async () => [] as never[]),
      save: vi.fn(async (name: string) => ({ id: "n1", name, viewpoint: vp })),
      remove: vi.fn(async () => undefined),
    };
    const onActiveChange = vi.fn();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<SavedViewsPanel engine={asEngine(engine)} loaded store={store} onActiveChange={onActiveChange} linkFor={(id) => `https://x/v?view=${id}`} />);
    await screen.findByText("No saved views.");
    fireEvent.change(screen.getByLabelText("Name of the view"), { target: { value: "Kesit" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save this view" })));
    expect(store.save).toHaveBeenCalledWith("Kesit", expect.anything());
    expect(onActiveChange).toHaveBeenCalledWith("n1");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy the link of Kesit" })));
    expect(writeText).toHaveBeenCalledWith("https://x/v?view=n1");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Delete the view Kesit" })));
    expect(store.remove).toHaveBeenCalledWith("n1");
    expect(screen.queryByText("Kesit")).toBeNull();
  });

  it("shows a load error without throwing", async () => {
    const store = { list: vi.fn(async () => { throw new Error("offline"); }), save: vi.fn(), remove: vi.fn() };
    render(<SavedViewsPanel engine={asEngine(fakeEngine())} loaded store={store} />);
    expect((await screen.findByRole("alert")).textContent).toContain("offline");
  });
});
