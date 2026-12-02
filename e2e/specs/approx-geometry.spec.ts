// "Yaklaşık geometri: Göster / Vurgula / Gizle": the host marks the elements a converter drew approximately
// (ViewerEngine.setApproximate, as SiteKeep does for Revit models); here the slab of the wall model is marked.
import type { Page } from "@playwright/test";
import { expect, isBackground, loadModels, lookAtWall, openViewer, pixel, screenOf, test, WALL, type Rgba } from "../support/fixtures";

const SHOTS = process.env.APPROX_SHOTS;

test.beforeEach(async ({ page }) => {
  await openViewer(page);
  await loadModels(page, "Duvar Modeli", "wall");
  await lookAtWall(page);
});

const same = (a: Rgba, b: Rgba) => a.every((v, i) => Math.abs(v - b[i]!) <= 3);

async function markSlab(page: Page) {
  await page.evaluate((guid) => window.__viewer!.setApproximate("wall", { [guid]: "box" }), WALL.slabGuid);
}

test("approximate elements can be shown, highlighted with a legend, or hidden", async ({ page }) => {
  const slab = await screenOf(page, "wall", WALL.slabFront);
  const face = await screenOf(page, "wall", WALL.faceCenter);
  const drawnSlab = await pixel(page, slab);
  const drawnWall = await pixel(page, face);

  await page.getByRole("button", { name: "Görünürlük", exact: true }).click();
  const panel = page.locator(".vt-panel[aria-label='Görünürlük']");
  // No marks, no switch.
  await expect(panel.getByTestId("approx-geometry")).toHaveCount(0);
  await markSlab(page);
  const modes = panel.getByRole("radiogroup", { name: "Yaklaşık geometri" });
  await expect(modes).toBeVisible();
  await expect(panel).toContainText("Dönüştürülmüş modellerde 1 eleman yaklaşık çizildi.");
  await expect(modes.getByRole("radio", { name: "Göster" })).toHaveAttribute("aria-checked", "true");

  await modes.getByRole("radio", { name: "Vurgula" }).click();
  await expect(page.getByTestId("approx-legend")).toHaveText("Yaklaşık geometri · 1");
  await expect.poll(async () => same(await pixel(page, slab), drawnSlab)).toBe(false);
  // Only the marked element changes.
  expect(same(await pixel(page, face), drawnWall)).toBe(true);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/viewer-vurgula.png` });

  await modes.getByRole("radio", { name: "Gizle" }).click();
  await expect(page.getByTestId("approx-legend")).toHaveCount(0);
  await expect.poll(async () => isBackground(await pixel(page, slab))).toBe(true);
  expect(isBackground(await pixel(page, face))).toBe(false);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/viewer-gizle.png` });

  await modes.getByRole("radio", { name: "Göster" }).click();
  await expect.poll(async () => same(await pixel(page, slab), drawnSlab)).toBe(true);
});

test("the properties panel says the geometry is approximate and why", async ({ page }) => {
  await markSlab(page);
  const slab = await screenOf(page, "wall", WALL.slabFront);
  await page.mouse.click(slab.x, slab.y);
  const props = page.getByRole("complementary", { name: "Özellikler" });
  await expect(props.getByTestId("props-approximate")).toContainText("yaklaşık (kayıt kutusu)");
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/viewer-ozellikler.png` });
  // The wall is drawn with its own shape: no such line.
  const face = await screenOf(page, "wall", WALL.faceCenter);
  await page.mouse.click(face.x, face.y);
  await expect(props.getByRole("heading", { name: "Duvar-01" })).toBeVisible();
  await expect(props.getByTestId("props-approximate")).toHaveCount(0);
});
