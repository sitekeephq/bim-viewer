// Approximate geometry of converted models (Revit → IFC): the host marks elements per model (ViewerEngine
// .setApproximate), the tools show, colour or hide them ("Yaklaşık geometri: Göster / Vurgula / Gizle") and the
// properties panel names the reason.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approxReasonLabel, setViewerLanguage } from "../src/i18n";
import type { SelectedItem } from "../src/core/ViewerEngine";
import { PropertiesPanel } from "../src/react/PropertiesPanel";
import { ApproxLegend, ViewerToolsHud } from "../src/react/ViewerToolsHud";
import { ViewerTools, type ToolsState } from "../src/tools/tools";
import { fakeModel, makeEngineStub } from "./helpers/engine-stub";

afterEach(() => {
  cleanup();
  setViewerLanguage("tr");
});

const flush = () => act(async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
});

function setup() {
  const stub = makeEngineStub([fakeModel({ id: "rvt", guids: { box1: 1, beam1: 2, wall1: 3 } }), fakeModel({ id: "ifc" })]);
  const tools = new ViewerTools(stub.engine);
  const hiderSet = vi.spyOn(stub.hider, "set");
  return { ...stub, tools, hiderSet };
}

describe("approximate geometry in the engine", () => {
  it("counts the marked elements of loaded models and gives their local ids", async () => {
    const { engine } = setup();
    expect(engine.approximateCount()).toBe(0);
    engine.setApproximate("rvt", { box1: "box", beam1: "beam_section", gone: "box" });
    engine.setApproximate("absent", { x: "box" });
    // Only loaded models count; a GlobalId the model does not have is skipped.
    expect(engine.approximateCount()).toBe(3);
    expect(await engine.approximateItems()).toEqual({ rvt: new Set([1, 2]) });
    expect(engine.approximateReason("rvt", "beam1")).toBe("beam_section");
    expect(engine.approximateReason("rvt", "wall1")).toBeNull();
    expect(engine.approximateReason("rvt", null)).toBeNull();
    engine.setApproximate("rvt", null);
    expect(engine.approximateCount()).toBe(0);
  });

  it("names the reason of a selected element", async () => {
    const { engine } = setup();
    engine.setApproximate("rvt", { box1: "box" });
    let selected: SelectedItem | null = null;
    engine.onSelect = (item) => (selected = item);
    await (engine as unknown as { emitSelection(map: Record<string, Set<number>>): Promise<void> }).emitSelection({ rvt: new Set([1]) });
    expect(selected!.approximate).toBe("box");
    await (engine as unknown as { emitSelection(map: Record<string, Set<number>>): Promise<void> }).emitSelection({ rvt: new Set([3]) });
    expect(selected!.approximate).toBeNull();
  });
});

describe("Yaklaşık geometri: Göster / Vurgula / Gizle", () => {
  it("shows them as drawn by default, colours them in Vurgula and hides them in Gizle", async () => {
    const { engine, tools, highlighter, hiderSet } = setup();
    engine.setApproximate("rvt", { box1: "box", beam1: "beam_box" });
    await flush();
    expect(tools.state.approxCount).toBe(2);
    expect(tools.state.approxMode).toBe("show");
    expect(highlighter.selection["approx-geometry"]).toBeUndefined();

    await tools.setApproxMode("highlight");
    expect(highlighter.styles.has("approx-geometry")).toBe(true);
    expect(highlighter.selection["approx-geometry"]).toEqual({ rvt: new Set([1, 2]) });
    expect(hiderSet).not.toHaveBeenCalled();

    await tools.setApproxMode("hide");
    expect(highlighter.selection["approx-geometry"]).toBeUndefined();
    expect(hiderSet).toHaveBeenLastCalledWith(false, { rvt: new Set([1, 2]) });

    // "Tümünü göster" shows what the person hid; the approximate elements stay hidden by their own switch.
    hiderSet.mockClear();
    await tools.showAll();
    expect(hiderSet.mock.calls).toEqual([[true], [false, { rvt: new Set([1, 2]) }]]);

    await tools.setApproxMode("show");
    expect(hiderSet).toHaveBeenLastCalledWith(true, { rvt: new Set([1, 2]) });
    expect(tools.state.approxMode).toBe("show");
    tools.dispose();
  });

  it("applies the mode again when the marks change", async () => {
    const { engine, tools, highlighter } = setup();
    await tools.setApproxMode("highlight");
    expect(tools.state.approxCount).toBe(0);
    engine.setApproximate("rvt", { wall1: "wall_extent" });
    await flush();
    expect(tools.state.approxCount).toBe(1);
    expect(highlighter.selection["approx-geometry"]).toEqual({ rvt: new Set([3]) });
    tools.dispose();
  });
});

describe("approximate geometry in the interface", () => {
  const state = (over: Partial<ToolsState>) => ({ approxMode: "show", approxCount: 0, hidden: false, hasSelection: false, xray: false, ...over }) as ToolsState;

  it("offers the switch in the visibility panel only when a model has approximate elements", async () => {
    const { tools } = setup();
    const { rerender } = render(<ViewerToolsHud tools={tools} state={{ ...tools.state, approxCount: 0 }} panel="visibility" setPanel={() => undefined} loaded />);
    expect(screen.queryByTestId("approx-geometry")).toBeNull();
    rerender(<ViewerToolsHud tools={tools} state={{ ...tools.state, approxCount: 4 }} panel="visibility" setPanel={() => undefined} loaded />);
    expect(screen.getByRole("radiogroup", { name: "Yaklaşık geometri" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Göster" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Dönüştürülmüş modellerde 4 eleman yaklaşık çizildi.")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Vurgula" }));
    await flush();
    expect(tools.state.approxMode).toBe("highlight");
    tools.dispose();
  });

  it("shows the legend in Vurgula only", () => {
    const { rerender } = render(<ApproxLegend state={state({ approxMode: "show", approxCount: 3 })} />);
    expect(screen.queryByTestId("approx-legend")).toBeNull();
    rerender(<ApproxLegend state={state({ approxMode: "highlight", approxCount: 3 })} />);
    expect(screen.getByTestId("approx-legend").textContent).toBe("Yaklaşık geometri · 3");
    rerender(<ApproxLegend state={state({ approxMode: "highlight", approxCount: 0 })} />);
    expect(screen.queryByTestId("approx-legend")).toBeNull();
  });

  it("says in the properties panel that the geometry is approximate and why", () => {
    const base: SelectedItem = { modelId: "rvt", localId: 1, globalId: "box1", category: "IFCMEMBER", name: "Tünel segmenti", storey: null, groups: [] };
    const { rerender } = render(<PropertiesPanel selected={{ ...base, approximate: "box" }} onClose={() => undefined} />);
    expect(screen.getByTestId("props-approximate").textContent).toContain("Geometri");
    expect(screen.getByTestId("props-approximate").textContent).toContain("yaklaşık (kayıt kutusu)");
    rerender(<PropertiesPanel selected={{ ...base, approximate: null }} onClose={() => undefined} />);
    expect(screen.queryByTestId("props-approximate")).toBeNull();
    setViewerLanguage("en");
    rerender(<PropertiesPanel selected={{ ...base, approximate: "beam_section" }} onClose={() => undefined} />);
    expect(screen.getByTestId("props-approximate").textContent).toContain("approximate (rectangular section instead of the beam's profile)");
  });

  it("names every reason in both languages and reads unknown codes as not exact", () => {
    for (const lang of ["tr", "en"]) {
      setViewerLanguage(lang);
      for (const r of ["box", "beam_box", "beam_section", "wall_extent", "something_new"]) expect(approxReasonLabel(r)).toMatch(/\S/);
    }
    setViewerLanguage("tr");
    expect(approxReasonLabel("something_new")).toBe("tam okunamadı");
  });
});
