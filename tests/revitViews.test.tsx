// Revit views of converted models (rvt-rs --views-json): the host hands each model's views to the engine
// (ViewerEngine.setRevitViews), the model opens with its default view's elements hidden, the "Revit views" picker in
// the visibility panel switches views or shows every element, and "Show all" keeps what the view hides.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as THREE from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lookTarget, parseRevitViews, revitViewItems, sceneDirection, type RevitViews } from "../src/core/revit-views";
import { setViewerLanguage } from "../src/i18n";
import { ViewerToolsHud } from "../src/react/ViewerToolsHud";
import { ViewerTools } from "../src/tools/tools";
import { fakeModel, makeEngineStub } from "./helpers/engine-stub";

afterEach(() => {
  cleanup();
  setViewerLanguage("tr");
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });

const FILE = {
  schema: "rvt-rs/revit-views/1",
  revit_version: 2024,
  default_view: 20,
  default_source: "publish",
  publish: { status: "read", sets: [] },
  views: [
    {
      id: 20,
      name: "Coord - Walls",
      default: true,
      published: true,
      publish_sets: ["Coordination"],
      starting: false,
      camera: { eye: [10, 20, 5], direction: [0, 1, 0], up: [0, 0, 1], perspective: true },
      hidden: ["slab1", "beam1"],
      not_applied: ["phase_filter", "view_filters", "section_box"],
    },
    { id: 21, name: "Coord - Slabs", default: false, published: true, starting: false, camera: null, hidden: ["wall1"] },
    { id: 5, name: "{3D}", default: false, published: false, starting: true, camera: { eye: [1, 2, 3], direction: [-0.577, 0.577, -0.577], up: [0, 0, 1], perspective: false }, hidden: [] },
  ],
};

function setup() {
  const stub = makeEngineStub([fakeModel({ id: "rvt", guids: { slab1: 1, beam1: 2, wall1: 3 } }), fakeModel({ id: "ifc" })]);
  const controls = stub.engine.world.camera.controls as unknown as Record<string, unknown>;
  controls.setFocalOffset = async () => undefined;
  const setLookAt = vi.fn(async () => undefined);
  controls.setLookAt = setLookAt;
  const tools = new ViewerTools(stub.engine);
  const hiderSet = vi.spyOn(stub.hider, "set");
  return { ...stub, tools, hiderSet, setLookAt, data: parseRevitViews(FILE)! };
}

describe("the views file", () => {
  it("reads the views, the default and the hidden lists", () => {
    const data = parseRevitViews(FILE)!;
    expect(data.default_view).toBe(20);
    expect(data.default_source).toBe("publish");
    expect(data.views.map((v) => v.id)).toEqual([20, 21, 5]);
    expect(data.views[0]!.camera).toEqual({ eye: [10, 20, 5], direction: [0, 1, 0], up: [0, 0, 1], perspective: true });
    expect(data.views[1]!.camera).toBeNull();
    expect(revitViewItems(data)).toEqual([
      { id: 20, name: "Coord - Walls", default: true, published: true, starting: false, hiddenCount: 2 },
      { id: 21, name: "Coord - Slabs", default: false, published: true, starting: false, hiddenCount: 1 },
      { id: 5, name: "{3D}", default: false, published: false, starting: true, hiddenCount: 0 },
    ]);
  });

  it("refuses another file and a default that is not listed", () => {
    expect(parseRevitViews(null)).toBeNull();
    expect(parseRevitViews({ schema: "other/1", views: FILE.views })).toBeNull();
    expect(parseRevitViews({ ...FILE, views: [] })).toBeNull();
    const none = parseRevitViews({ ...FILE, default_view: 99 })!;
    expect(none.default_view).toBeNull();
    expect(none.default_source).toBeNull();
  });

  it("turns IFC directions into scene ones and looks at the model's depth", () => {
    expect(sceneDirection([1, 2, 3])).toEqual([1, 3, -2]);
    // Looking along +x from the origin at a model centred 30 m ahead.
    expect(lookTarget([0, 0, 0], [2, 0, 0], [30, 5, 0])).toEqual([30, 0, 0]);
    // Behind the eye: at least a metre ahead.
    expect(lookTarget([0, 0, 0], [1, 0, 0], [-5, 0, 0])).toEqual([1, 0, 0]);
    expect(lookTarget([0, 0, 0], [1, 0, 0], null, [4, 4, 4])).toEqual([4, 4, 4]);
  });
});

describe("Revit views in the engine and the tools", () => {
  it("opens a model with its default view's elements hidden and lists the views", async () => {
    const { engine, tools, hiderSet, data } = setup();
    await engine.setRevitViews("rvt", data, { label: "S02.rvt" });
    await flush();
    expect(hiderSet).toHaveBeenLastCalledWith(false, { rvt: new Set([1, 2]) });
    expect(tools.state.revitViews).toEqual([{ modelId: "rvt", label: "S02.rvt", views: revitViewItems(data), active: 20 }]);
    // A model that is not loaded is not listed.
    await engine.setRevitViews("absent", data);
    expect(engine.revitViews().map((r) => r.modelId)).toEqual(["rvt"]);
    tools.dispose();
  });

  it("switches views, shows every element and keeps the view's hiding on Show all", async () => {
    const { engine, tools, hiderSet, data } = setup();
    await engine.setRevitViews("rvt", data);
    hiderSet.mockClear();
    await tools.selectRevitView("rvt", 21);
    await flush();
    expect(hiderSet.mock.calls).toEqual([
      [true, { rvt: new Set([1, 2]) }],
      [false, { rvt: new Set([3]) }],
    ]);
    expect(tools.state.revitViews[0]!.active).toBe(21);

    hiderSet.mockClear();
    await tools.showAll();
    expect(hiderSet.mock.calls).toEqual([[true], [false, { rvt: new Set([3]) }]]);

    hiderSet.mockClear();
    await tools.selectRevitView("rvt", null);
    await flush();
    expect(hiderSet.mock.calls).toEqual([[true, { rvt: new Set([3]) }]]);
    expect(tools.state.revitViews[0]!.active).toBeNull();
    hiderSet.mockClear();
    await tools.showAll();
    expect(hiderSet.mock.calls).toEqual([[true]]);
    tools.dispose();
  });

  it("moves the camera to a camera view's eye only when asked", async () => {
    const { engine, tools, setLookAt, data } = setup();
    await engine.setRevitViews("rvt", data);
    expect(setLookAt).not.toHaveBeenCalled();
    await engine.setRevitViews("rvt", null);
    await engine.setRevitViews("rvt", data, { camera: true });
    // IFC (10, 20, 5) → scene (10, 5, −20), looking along IFC +y = scene −z.
    const [ex, ey, ez, tx, ty, tz] = setLookAt.mock.calls.at(-1) as unknown as number[];
    expect([ex, ey, ez]).toEqual([10, 5, -20]);
    expect(tx).toBeCloseTo(10);
    expect(ty).toBeCloseTo(5);
    expect(tz).toBeLessThan(-20);
    // An orthographic view frames the model from its direction.
    setLookAt.mockClear();
    await tools.selectRevitView("rvt", 5);
    expect(setLookAt).toHaveBeenCalled();
    tools.dispose();
  });

  it("clearing a model's views shows what they hid", async () => {
    const { engine, hiderSet, data } = setup();
    await engine.setRevitViews("rvt", data);
    hiderSet.mockClear();
    await engine.setRevitViews("rvt", null);
    expect(hiderSet.mock.calls).toEqual([[true, { rvt: new Set([1, 2]) }]]);
    expect(engine.revitViews()).toEqual([]);
  });

  it("keeps the view's hiding when the approximate elements are shown again", async () => {
    const { engine, tools, hiderSet, data } = setup();
    await engine.setRevitViews("rvt", data);
    engine.setApproximate("rvt", { beam1: "box", wall1: "box" });
    await tools.setApproxMode("hide");
    hiderSet.mockClear();
    await tools.setApproxMode("show");
    // beam1 is hidden by both: shown by the approximate switch, hidden again by the Revit view.
    expect(hiderSet.mock.calls).toEqual([
      [true, { rvt: new Set([2, 3]) }],
      [false, { rvt: new Set([1, 2]) }],
    ]);
    tools.dispose();
  });
});

describe("the Revit views picker", () => {
  it("shows only when a loaded model has views, published first, and switches the view", async () => {
    const { engine, tools, data } = setup();
    const { rerender } = render(<ViewerToolsHud tools={tools} state={tools.state} panel="visibility" setPanel={() => undefined} loaded />);
    expect(screen.queryByTestId("revit-views")).toBeNull();
    await engine.setRevitViews("rvt", data);
    await flush();
    rerender(<ViewerToolsHud tools={tools} state={tools.state} panel="visibility" setPanel={() => undefined} loaded />);
    const select = screen.getByRole("combobox", { name: "Revit görünümleri" }) as HTMLSelectElement;
    expect(select.value).toBe("20");
    const groups = [...select.querySelectorAll("optgroup")].map((g) => g.label);
    expect(groups).toEqual(["Yayınlanan", "Diğer 3B görünümler"]);
    expect([...select.options].map((o) => o.textContent)).toEqual(["Coord - Walls (ilk açılan)", "Coord - Slabs", "{3D} (başlangıç görünümü)", "Tüm elemanlar"]);
    expect(screen.getByText("Bu görünümde 2 eleman gizli.")).toBeTruthy();
    fireEvent.change(select, { target: { value: "" } });
    await flush();
    expect(tools.state.revitViews[0]!.active).toBeNull();
    tools.dispose();
  });

  it("has its texts in English", async () => {
    setViewerLanguage("en");
    const { engine, tools, data } = setup();
    await engine.setRevitViews("rvt", data);
    await flush();
    render(<ViewerToolsHud tools={tools} state={tools.state} panel="visibility" setPanel={() => undefined} loaded />);
    const select = screen.getByRole("combobox", { name: "Revit views" }) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Coord - Walls (opens first)", "Coord - Slabs", "{3D} (starting view)", "All elements"]);
    tools.dispose();
  });
});

// The scene offset of a model moves the camera with it.
describe("Revit camera and the model offset", () => {
  it("adds the model's offset to the eye", async () => {
    const stub = makeEngineStub([fakeModel({ id: "rvt", offset: [100, 0, 0], guids: { a: 1 }, box: new THREE.Box3(new THREE.Vector3(90, 0, -10), new THREE.Vector3(110, 5, 10)) })]);
    const controls = stub.engine.world.camera.controls as unknown as Record<string, unknown>;
    controls.setFocalOffset = async () => undefined;
    const setLookAt = vi.fn(async () => undefined);
    controls.setLookAt = setLookAt;
    await stub.engine.setRevitViews("rvt", parseRevitViews(FILE)!, { camera: true });
    const [ex] = setLookAt.mock.calls.at(-1) as unknown as number[];
    expect(ex).toBe(110);
  });
});
