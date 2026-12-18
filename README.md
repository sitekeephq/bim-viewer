# @sitekeephq/bim-viewer

Shared BIM viewer engine, tools and React HUD for 7Dimensions products. It owns
the Three.js / That Open lifecycle, Fragments loading, selection, BCF-compatible
viewpoints, plan/walk navigation, sections, measurements, visibility and the
view cube. Product APIs, routing, authentication and branding stay in hosts.

## Install

```bash
npm install @sitekeephq/bim-viewer
```

The package is published to GitHub Packages. The host needs an `.npmrc` with
`@sitekeephq:registry=https://npm.pkg.github.com` and a `NODE_AUTH_TOKEN`
that has `read:packages`.

React is a peer dependency. The renderer dependencies are package-owned so the
viewer can be introduced into products that still contain a legacy That Open
stack. Aligned hosts deduplicate the same versions during installation.

Copy the fragments worker to the host's public directory:

```bash
node node_modules/@sitekeephq/bim-viewer/scripts/copy-assets.mjs public
```

## Upgrading to 0.13.0

Use `@thatopen/components` 3.6.1 with `@thatopen/components-front` and
`@thatopen/fragments` 3.6.2. The tested converter uses web-ifc 0.0.78 and
the renderer uses Three.js 0.186.1. Deploy the matching worker with the
viewer and invalidate any cached copy of `fragments-worker.mjs`.

Upgrade readers before switching IFC conversion to Fragments 3.6.2. The
browser tests cover a cached 3.4.8 wall and newly converted fixtures.
For unreadable older fragments, regenerate from the original IFC.
The default renderer remains WebGL. No WebGPU or scan format change is
required for this upgrade.

## React

```tsx
import { ViewerCanvas } from "@sitekeephq/bim-viewer/react";
import "@sitekeephq/bim-viewer/styles.css";

export function ModelViewer() {
  return (
    <ViewerCanvas
      workerUrl="/fragments-worker.mjs"
      onReady={(engine) => void engine.load("model", "/models/site.frag")}
      onSelectionChange={(selection) => console.log(selection)}
    />
  );
}
```

`engine.load(id, url, onProgress)` reports the overall percent and the stage
(`downloading` by bytes, `reading`, `drawing`, `ready`). The promise resolves once
the model is in the scene; `ready` follows when every visible piece is drawn. The
download percent needs the size: `Content-Length`, or `X-Decoded-Length` when the
server compresses the response.

`extensions` add host-specific behavior without adding application dependencies
to the shared package:

```ts
import type { ViewerExtension } from "@sitekeephq/bim-viewer";

export const issuePins: ViewerExtension = {
  id: "cde-issue-pins",
  activate({ engine }) {
    engine.setPins([]);
    return () => engine.setPins([]);
  },
};
```

Keep extension arrays referentially stable in React (module constants or
`useMemo`), because changing the array intentionally recreates the viewer.

## Core API

Use `ViewerEngine.create(container, options)` directly outside React. Always
call `dispose()` when the host unmounts. The root export also includes complete
package-owned viewpoint/section/measurement types and `rebaseViewpoint`.

## Viewer tools and HUD

```tsx
import { ViewerToolsHud, useViewerTools } from "@sitekeephq/bim-viewer/react";
import { toolMoreItems } from "@sitekeephq/bim-viewer/tools";
import "@sitekeephq/bim-viewer/tools.css";

const viewerTools = useViewerTools(engine, {
  loaded: engine?.loadedIds ?? [],
  onFit: () => void engine?.fit(),
  storeyLoader: (modelId) => myApi.loadStoreys(modelId),
});

<ViewerToolsHud
  {...viewerTools}
  loaded={!!engine?.loadedIds.length}
  branding={<MyBrandMark />}
  aboutText="Viewer attribution and product information"
/>;
```

### Approximate geometry

From 0.11.0 a host can mark the elements a converter drew only approximately (SiteKeep: Revit models converted to
IFC, where some elements are their bounding box or a beam with a rectangle for its section):

```ts
engine.setApproximate(modelId, { [globalId]: "box", [otherId]: "beam_section" }); // null clears the model
```

Reason codes with their own text: `box`, `beam_box`, `beam_section`, `wall_extent` (others read as "not read
exactly"; `approxReasonLabel(code)`). The visibility panel then shows "Yaklaşık geometri: Göster / Vurgula / Gizle"
(`tools.setApproxMode("show" | "highlight" | "hide")`, `state.approxMode`, `state.approxCount`): "Vurgula" colours
them translucent sand (`APPROX_COLOR`) with a legend over the canvas, "Gizle" hides them ("Tümünü Göster" keeps
them hidden). A selected marked element has `selected.approximate`, and `PropertiesPanel` shows
"Geometri: yaklaşık (kayıt kutusu)". Marks set before a model is loaded apply once it is.

### Revit views

From 0.14.0 a host can hand the viewer the 3D views of a Revit model converted to IFC, as
[rvt-rs](https://github.com/sitekeephq/rvt-rs) writes them with `rvt-ifc --views-json` (schema
`rvt-rs/revit-views/1`): for each view its camera and the GlobalIds of the elements it hides (hidden elements and
categories turned off), and which view the model opens with (the first 3D view of the Publish Settings, else the
Starting View if it is a 3D view, else `{3D}`).

```ts
const views = parseRevitViews(json); // null when it is not such a list
await engine.setRevitViews(modelId, views, { label: "Model.rvt", camera: true }); // null clears the model
```

The model then opens in its default view: its hidden elements are hidden, and with `camera: true` the camera takes
the view's eye and direction (perspective views look from their eye, orthographic ones frame the visible model from
their direction). The visibility panel shows a "Revit views" picker (`RevitViewsPicker`): the published views first,
then the others, and "All elements"; `tools.selectRevitView(modelId, viewId | null)`, `state.revitViews`. One complete
IFC stays loaded, so switching views needs no new conversion. The view's phase filter, parameter filters and section
box are not applied (`view.not_applied`). Views set before a model is loaded apply once it is.

### Rendering and pausing

From 0.12.0 the viewer draws a frame only when something changed: the camera, the canvas size, the
clipping planes, anything in the scene (moved, shown, hidden, new geometry or material), a Fragments
update, input on the canvas, or a tool calling `renderer.update()` itself (`src/core/render-on-demand.ts`).
Before, every animation frame drew the whole scene, and the measurement tools' vertex pickers drew it
again on every mouse move even with no measurement tool on; a converted Revit model of 11 M triangles then
kept the GPU busy all the time and orbiting ran at about 20 fps (now about 57 on the same machine).
`ViewerEngine.create(container, { renderOnDemand: false })` draws every frame as before;
`engine.requestRender()` asks for frames after a change the viewer cannot see (a shader uniform).

A host that keeps the viewer mounted but hidden (another tab in front) pauses it:
`engine.setPaused(true)` stops the frame loop (no rendering, no camera updates, no shortcuts) and keeps
the model, camera and selection; `engine.setPaused(false)` draws again at once. `engine.triangleCount()`
gives the triangles of the loaded models, e.g. to decide whether a hidden viewer is worth keeping.

### Language

The tool rail, panels, hints, shortcut help, view cube, phone menu, properties panel, load errors and
measurement numbers are in English or Turkish. Set the language at start-up and whenever it changes
(re-render the HUD afterwards; React hosts do on their own language change):

```ts
import { setViewerLanguage } from "@sitekeephq/bim-viewer";
setViewerLanguage(i18n.language); // "tr…" → Turkish, anything else → English
```

The default is Turkish (as before 0.6.0). `SHORTCUT_HELP` and `MEASURE_KIND_LABELS` keep their Turkish
values; use `shortcutHelp()` and `measureKindLabel()` for the current language.

### Zoom

From 0.10.0 the navigator (`engine.nav`, `src/core/camera-nav.ts`) takes over the wheel and the
pinch: one mouse notch moves 15 % of the distance to the model point under the cursor (any
distance, any orbit target), a fast macOS flick counts as one notch, trackpad scrolling is
continuous, a trackpad pinch (ctrl + wheel) and a two-finger pinch on touch screens follow the
fingers, and the camera never reaches or passes the point. The steps are smoothed. Orbiting turns
around the selected elements' box centre while something is selected (`engine.orbitPivot()`),
otherwise around the point under the pointer; a small marker shows the pivot while turning. The
camera never jumps when the pivot changes. `F` frames the selection when there is one
(`engine.focusSelection()`), else fits the model; a double-click on a non-floor element frames it.
`engine.fit()` frames every corner of the models' box from the current view direction, so long
line models fill the screen. The zoom sensitivity (0.25–2) is in the help panel
(`engine.setZoomSensitivity`), stored per browser. Walking starts at a speed that grows with the
model size (human pace in a building, up to 6 m/s along a kilometres-long model).
`ViewerEngine.create(container, { zoomToCursor: false })` keeps the camera-controls defaults. The far clipping plane grows with the loaded models and the camera's
distance (from 0.6.1), so long models such as a 12 km line stay visible after Fit. From 0.6.2 the near
plane follows the camera distance too (clamped 0.001 to 1 m, far/near at most 1e6, perspective and
orthographic), so small models (a 0.4 m part) are no longer cut in half after Fit or a close zoom.

`PropertiesPanel` accepts a `classLabel` function for host localization.
`storeyLoader`, branding and about copy are optional; no product API or brand
module is imported by this package.

The `./tools` entry point exports `ViewerTools`, section/measurement/walk
controllers, pure storey/walk/shortcut helpers, viewpoint-extra serializers and
phone-menu descriptors. Generic 4D/5D simulation painting, cost heat maps and
canvas recording are exported from the same entry point; hosts provide schedule
and cost data.

## Model tree, search and saved views

Three side panels for the 3D viewer; the host decides where they go (they use the `tools.css` look).

```tsx
import { ModelTreePanel, ViewerSearchPanel, SavedViewsPanel, useLocalSelectionSets } from "@sitekeephq/bim-viewer/react";
import { viewIdFromUrl, withViewId } from "@sitekeephq/bim-viewer";

<ModelTreePanel engine={engine} loadedIds={loaded} onClose={close} />   // storey > class > type, checkboxes, zoom
<ViewerSearchPanel engine={engine} loadedIds={loaded} {...useLocalSelectionSets("sets:" + projectId)} />
<SavedViewsPanel engine={engine} loaded={ready} store={store} activeId={viewIdFromUrl(location.search)}
  onActiveChange={(id) => history.replaceState(null, "", withViewId(location.href, id))} />
```

- Tree: checkboxes hide / show a storey, class or type (tri-state); the name zooms to it; ArrowRight / ArrowLeft open and close, Space toggles, Esc closes.
- Search: Name, Tag or GlobalId; a property filter `Pset.Property = value` (also `!=`, `~` contains, `>`, `<`) whose matches can be selected, isolated or coloured; selection sets are lists of GlobalIds kept by the host (`sets`, `onSaveSet`, `onDeleteSet`).
- Saved views: `store` (list / save / remove) is the host's persistence; a view is an `IssueViewpoint` (camera, visibility, colours, sections, selection). `?view=<id>` is opened once the models are loaded; the link button copies `withViewId(location.href, id)`.
- Engine calls behind them: `elementIndex()`, `storeyOrder()`, `setItemsVisible()`, `focusItems()`, `selectItems()`, `showItems()`, `clearItems()`. The element index reads the properties of every element once per model, in chunks.

## Assets and styles

`styles.css` contains the canvas base styles. `tools.css` contains the reusable
HUD/tool styles and uses host theme variables such as `--primary`, `--surface`,
`--text`, `--border`, `--radius` and `--shadow`.

The worker URL is configurable through `ViewerEngine.create(..., { workerUrl })`
or `<ViewerCanvas workerUrl="..." />`. The default is
`/fragments-worker.mjs`.

## Scan viewer and IoT

`ScanViewer` reads its LAS / güzergah assets from `configureScanAssets(base)`
(default `/scans`). IoT data comes from a live API only when the host sets one,
with `configureIotApi("https://…/iot")` or the `VITE_IOT_API` build variable;
otherwise the bundled `/iot-sample.json` is used without any network call.
A host with a dense survey (`IotProfile`: one row every 25 cm per year) sets it with
`configureIotProfile("/iot-profile.json")` or `VITE_IOT_PROFILE` (or serves it as
the API's `/profile`): every surveyed position then becomes a point in the list,
the points layer and the heatmap, and the km range chart draws all of them.
Without one nothing is requested and the sample's sensors are used.
(Until 0.3.1 the default was `http://localhost:8080/iot`; hosts that relied on
it must now configure it.)

## Boundaries

- Shared: renderer lifecycle, fragments, camera, selection, viewpoints,
  navigation, generic coloring, sections/measurement/visibility tools, HUD and
  extension contracts.
- SiteKeep: issue, clash, schedule, comparison and model-set workflows.
- OpenBIM: LAS scans, route models, IoT sensors, heatmaps and project data.
- Never import a consumer's API client, store, route or domain DTO here.

## Development

```bash
npm install
npm run typecheck
npm test
npm run test:e2e
npm run build
```

`npm test` is Vitest: units for tools, engine (stubbed That Open), React HUD,
scan / IoT and simulation painting.

`npm run test:e2e` starts the playground (`npm run playground`, a host wired
like the CDE Viewer page) and runs Playwright against real Fragments built from
the IFC fixtures in `e2e/fixtures/ifc` (`npm run fixtures` rebuilds them after a
Fragments upgrade). Specs check what is drawn (canvas pixels), not only engine
state: loading and federation, selection and properties, sections, measurements,
navigation (orbit / walk / plan), BCF viewpoints across a reload, comparison /
4D / clash colours, remount and extension lifecycle, and the scan viewer.

`section-performance.spec.ts` loads one building as three discipline models
(`scripts/build-discipline-frags.mjs`) and checks the section box with fills:
cut meshes hold only their real segments and frames stay close to frames
without a box. The viewer compacts That Open's fixed-size section buffers before
each frame (`src/tools/section-meshes.ts`); without it every cut line drew
100 000 instances and multi-discipline section boxes stalled.

Projects follow the CDE harness: `chromium` (desktop), `iphone` (iPhone 13 in
Chromium, `mobile-*.spec.ts`: "⋯ Diğer" menu, touch measuring, joystick,
bottom sheets, no sideways scroll) and `safari` (WebKit iPhone smoke, CI only;
locally `E2E_SAFARI=1`). `e2e/support/fixtures.ts` fails a test on page errors,
console errors, failed requests and WebGL context loss. Known viewer bugs are
kept as `test.fail` so a fix shows up as an unexpected pass.

```bash
npx playwright install chromium webkit
npm run test:e2e
npx playwright test -c e2e/playwright.config.ts --project=iphone
```

## License

Copyright © 2026 7Dimensions OÜ. Licensed under the [GNU Affero General Public License v3.0](LICENSE)
(AGPL-3.0-only), like SiteKeep Community.
