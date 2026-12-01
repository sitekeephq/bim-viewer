import type { Page } from "@playwright/test";
import { cameraState, distance, expect, loadModels, lookAtWall, openViewer, screenOf, test, WALL, type Vec3 } from "../support/fixtures";

test.beforeEach(async ({ page }) => {
  await openViewer(page);
  await loadModels(page, "Duvar Modeli", "wall");
  await lookAtWall(page);
});

/** Box centre of the wall element (scene coordinates). */
function wallCenter(page: Page): Promise<Vec3> {
  return page.evaluate(async (guid) => {
    const model = window.__viewer!.fragments.list.get("wall")!;
    const [id] = await model.getLocalIdsByGuids([guid]);
    const box = await model.getMergedBox([id!]);
    const c = box.getCenter(new (box.min.constructor as new () => typeof box.min)());
    return [c.x, c.y, c.z] as Vec3;
  }, WALL.guid);
}

/** Screen position (client px) of a scene point. */
function project(page: Page, p: Vec3): Promise<{ x: number; y: number }> {
  return page.evaluate((pt) => {
    const v = window.__viewer!;
    const cam = v.world.camera.three;
    cam.updateMatrixWorld();
    const q = new (cam.position.constructor as new (x: number, y: number, z: number) => typeof cam.position)(...pt).project(cam);
    const r = v.world.renderer!.three.domElement.getBoundingClientRect();
    return { x: r.left + ((q.x + 1) / 2) * r.width, y: r.top + ((1 - q.y) / 2) * r.height };
  }, p);
}

const eye = (page: Page) => page.evaluate(() => window.__viewer!.world.camera.three.position.toArray() as Vec3);

test("selecting an element makes its box centre the orbit pivot without moving the camera", async ({ page }) => {
  const before = await eye(page);
  const face = await screenOf(page, "wall", WALL.faceCenter);
  await page.mouse.click(face.x, face.y);
  await expect(page.getByRole("complementary", { name: "Özellikler" })).toBeVisible();
  const center = await wallCenter(page);
  await expect.poll(() => page.evaluate(() => window.__viewer!.orbitPivot())).not.toBeNull();
  const pivot = (await page.evaluate(() => window.__viewer!.orbitPivot()))!;
  expect(distance(pivot, center)).toBeLessThan(1e-6);
  expect(distance(await eye(page), before)).toBeLessThan(1e-6);

  // Orbiting turns around the centre: it stays on the same pixel while the camera moves.
  const start = await project(page, center);
  const from = { x: face.x + 150, y: face.y + 60 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 120, from.y + 10, { steps: 8 });
  await expect.poll(() => page.evaluate(() => window.__viewer!.nav!.markerVisible)).toBe(true);
  await page.mouse.up();
  await page.waitForTimeout(1200);
  expect(distance(await eye(page), before)).toBeGreaterThan(0.5);
  const end = await project(page, center);
  expect(Math.hypot(end.x - start.x, end.y - start.y)).toBeLessThan(3);
  await expect.poll(() => page.evaluate(() => window.__viewer!.nav!.markerVisible)).toBe(false);
  // At rest the camera has no focal offset left (viewpoints read eye and target).
  const offset = await page.evaluate(() => window.__viewer!.world.camera.controls.getFocalOffset(window.__viewer!.world.camera.three.position.clone()).length());
  expect(offset).toBeLessThan(1e-6);
});

test("without a selection the orbit turns around the point under the pointer", async ({ page }) => {
  const right = await screenOf(page, "wall", WALL.faceRight);
  const point = await page.evaluate(async (p) => {
    const v = (await window.__viewer!.ifcToScene(p, "wall"))!;
    return [v.x, v.y, v.z] as Vec3;
  }, WALL.faceRight);
  const start = await project(page, point);
  await page.mouse.move(right.x, right.y);
  await page.mouse.down();
  await page.mouse.move(right.x - 100, right.y + 20, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(1200);
  const end = await project(page, point);
  expect(Math.hypot(end.x - start.x, end.y - start.y)).toBeLessThan(4);
});

test("a wheel notch moves a bounded share of the distance to the wall, even with the orbit point far behind it", async ({ page }) => {
  const face = await screenOf(page, "wall", WALL.faceCenter);
  const wall = await page.evaluate(async (p) => {
    const v = (await window.__viewer!.ifcToScene(p, "wall"))!;
    return [v.x, v.y, v.z] as Vec3;
  }, WALL.faceCenter);
  // Orbit target 200 m behind the wall (camera-controls used to dolly by the target distance).
  await page.evaluate(async () => {
    const c = window.__viewer!.world.camera.controls;
    const v = () => window.__viewer!.world.camera.three.position.clone();
    const e = c.getPosition(v());
    const target = c.getTarget(v());
    const dir = target.clone().sub(e).normalize();
    const t = e.clone().addScaledVector(dir, 200 + e.distanceTo(target));
    await c.setLookAt(e.x, e.y, e.z, t.x, t.y, t.z, false);
  });
  const before = distance(await eye(page), wall);
  const side = Math.sign((await eye(page))[2] - wall[2]);
  await page.mouse.move(face.x, face.y);
  // A macOS flick: one huge delta is still one notch.
  await page.mouse.wheel(0, -1200);
  await page.waitForTimeout(1200);
  const after = distance(await eye(page), wall);
  const step = (before - after) / before;
  expect(step).toBeGreaterThan(0.05);
  expect(step).toBeLessThan(0.2);
  // Many notches approach the wall but never pass it.
  for (let i = 0; i < 40; i++) await page.mouse.wheel(0, -100);
  await page.waitForTimeout(1500);
  const cam = await cameraState(page);
  const close = distance(await eye(page), wall);
  expect(close).toBeLessThan(1);
  expect(close).toBeGreaterThan(0.04);
  // Still on the slab side of the wall.
  expect(Math.sign((await eye(page))[2] - wall[2])).toBe(side);
  expect(cam.projection).toBe("perspective");
});

test("F frames the selection; without one it fits the model", async ({ page }) => {
  const face = await screenOf(page, "wall", WALL.faceCenter);
  await page.mouse.click(face.x, face.y);
  await expect(page.getByRole("complementary", { name: "Özellikler" })).toBeVisible();
  await page.evaluate(() => window.__viewer!.world.camera.controls.setLookAt(300, 200, 300, 0, 0, 0, false));
  await page.keyboard.press("f");
  const center = await wallCenter(page);
  await expect.poll(async () => distance((await cameraState(page)).target, center), { timeout: 5000 }).toBeLessThan(0.01);
  await expect.poll(async () => distance((await cameraState(page)).position, center), { timeout: 5000 }).toBeLessThan(25);
});

test("the zoom sensitivity setting is in the help panel and remembered", async ({ page }) => {
  await page.keyboard.press("?");
  const slider = page.getByRole("slider", { name: "Yakınlaştırma hassasiyeti" });
  await expect(slider).toBeVisible();
  await slider.fill("2");
  await expect.poll(() => page.evaluate(() => window.__viewer!.zoomSensitivity)).toBe(2);
  expect(await page.evaluate(() => localStorage.getItem("sitekeep.bimViewer.zoomSensitivity"))).toBe("2");
  await page.evaluate(() => localStorage.removeItem("sitekeep.bimViewer.zoomSensitivity"));
});
