import { describe, expect, it } from "vitest";
import { isUsableBox, robustFitBox, type Box } from "../src/core/fit-box";

const box = (min: [number, number, number], max: [number, number, number]): Box => ({ min, max });
/** n small boxes spread along x from x0 to x1 (a line model). */
const line = (n: number, x0: number, x1: number, y = 0, z = 0): Box[] =>
  Array.from({ length: n }, (_, i) => {
    const x = x0 + ((x1 - x0) * i) / Math.max(1, n - 1);
    return box([x, y, z], [x + 1, y + 1, z + 1]);
  });

describe("robustFitBox", () => {
  it("returns null without usable boxes and skips empty / non-finite ones", () => {
    expect(robustFitBox([])).toBeNull();
    const empty = box([Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]);
    const nan = box([NaN, 0, 0], [1, 1, 1]);
    expect(isUsableBox(empty)).toBe(false);
    expect(isUsableBox(nan)).toBe(false);
    expect(robustFitBox([empty, nan])).toBeNull();
    expect(robustFitBox([empty, box([0, 0, 0], [2, 3, 4])])).toEqual(box([0, 0, 0], [2, 3, 4]));
  });

  it("keeps a normal model whole", () => {
    const items = [box([0, 0, 0], [10, 3, 10]), box([2, 3, 2], [8, 6, 8]), box([0, 6, 0], [10, 9, 10])];
    expect(robustFitBox(items)).toEqual(box([0, 0, 0], [10, 9, 10]));
  });

  it("keeps a 12 km line model whole, ends included", () => {
    const fit = robustFitBox(line(2000, 0, 12000))!;
    expect(fit.min[0]).toBe(0);
    expect(fit.max[0]).toBe(12001);
  });

  it("keeps models that lie close together (a station beside the route)", () => {
    const fit = robustFitBox([...line(500, 0, 4000), ...line(100, 1500, 1700, 0, 40)])!;
    expect(fit.max[2]).toBe(41);
    expect(fit.max[0]).toBe(4001);
  });

  it("keeps storeys with gaps between them (no 'cluster' under the minimum gap)", () => {
    const floors = [0, 1, 2, 3, 4].map((i) => box([0, i * 3, 0], [20, i * 3 + 0.3, 20]));
    expect(robustFitBox(floors)).toEqual(box([0, 0, 0], [20, 12.3, 20]));
  });

  it("drops a few stray elements at the origin of a model far from it", () => {
    // Model around 5 km east / 3 km north of the origin, 3 strays at 0,0,0.
    const model = line(300, 5_000_000, 5_000_400, 10, 3_000_000);
    const strays = [box([0, 0, 0], [1, 1, 1]), box([2, 0, 0], [3, 1, 1]), box([0, 0, 2], [1, 1, 3])];
    const fit = robustFitBox([...strays, ...model])!;
    expect(fit.min[0]).toBe(5_000_000);
    expect(fit.max[0]).toBe(5_000_401);
    expect(fit.min[2]).toBe(3_000_000);
  });

  it("drops a small model that alignment left far from the big one", () => {
    const route = line(1000, 0, 2000);
    const station = line(50, 900_000, 900_030, 0, 500_000); // 5 % of the geometry
    const fit = robustFitBox([...route, ...station])!;
    expect(fit.max[0]).toBe(2001);
    expect(fit.max[2]).toBe(1);
  });

  it("frames both when each holds a real share of the geometry", () => {
    const fit = robustFitBox([...line(100, 0, 100), ...line(60, 100_000, 100_100)])!;
    expect(fit.min[0]).toBe(0);
    expect(fit.max[0]).toBe(100_101);
  });

  it("drops a vertical outlier too", () => {
    const fit = robustFitBox([...line(200, 0, 100), box([0, 8000, 0], [1, 8001, 1])])!;
    expect(fit.max[1]).toBe(1);
  });
});
