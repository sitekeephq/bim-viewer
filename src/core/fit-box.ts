/**
 * Pure maths of "Fit" (ViewerEngine.fit): which part of the loaded geometry the camera frames.
 * The union of every model box is wrong when a few elements (or a whole model that alignment did
 * not bring next to the others) lie far from the rest: the union then spans kilometres and Fit
 * shrinks the model to a dot. Plain number arrays, so it can be unit tested without three.js.
 */

export type V3 = readonly [number, number, number];

export interface Box {
  min: V3;
  max: V3;
}

export const FIT = {
  /** A gap between two clusters of geometry counts only when it is wider than this (m). */
  minGap: 50,
  /** ...and wider than this many times the core spread (twice the interquartile range) of the geometry. */
  gapSpreads: 1,
  /** A cluster holding less than this share of the geometry is an outlier and left out. */
  minShare: 0.2,
} as const;

/** Finite, non-empty (min <= max on every axis). Box3.makeEmpty() has min = +Infinity. */
export function isUsableBox(b: Box): boolean {
  for (let i = 0; i < 3; i++) {
    const lo = b.min[i]!;
    const hi = b.max[i]!;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) return false;
  }
  return true;
}

/**
 * Box that Fit frames: the union of the boxes, minus clusters of boxes far away from where most
 * of them are. Each axis is split at wide gaps; of the clusters only those holding at least
 * `minShare` of the boxes (and always the biggest) are kept. Normal scenes are returned whole:
 * one model, several models close together, a 12 km line model (no gap there is wider than the
 * geometry itself). Null when no box is usable.
 */
export function robustFitBox(boxes: readonly Box[]): Box | null {
  let items = boxes.filter(isUsableBox);
  if (!items.length) return null;
  for (const axis of [0, 2, 1]) items = keepMainClusters(items, axis);
  return union(items);
}

function union(items: readonly Box[]): Box {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const b of items) {
    for (let i = 0; i < 3; i++) {
      if (b.min[i]! < min[i]!) min[i] = b.min[i]!;
      if (b.max[i]! > max[i]!) max[i] = b.max[i]!;
    }
  }
  return { min, max };
}

function keepMainClusters(items: Box[], axis: number): Box[] {
  if (items.length < 2) return items;
  const sorted = [...items].sort((a, b) => a.min[axis]! - b.min[axis]!);
  const centers = Float64Array.from(items, (b) => (b.min[axis]! + b.max[axis]!) / 2).sort();
  const q = (p: number) => centers[Math.min(centers.length - 1, Math.floor(p * centers.length))]!;
  const threshold = Math.max(FIT.minGap, FIT.gapSpreads * 2 * (q(0.75) - q(0.25)));

  // Sweep along the axis; a cluster ends where the next box starts further than `threshold` past its end.
  const clusters: Box[][] = [];
  let current: Box[] = [];
  let end = -Infinity;
  for (const b of sorted) {
    if (current.length && b.min[axis]! - end > threshold) {
      clusters.push(current);
      current = [];
      end = -Infinity;
    }
    current.push(b);
    end = Math.max(end, b.max[axis]!);
  }
  clusters.push(current);
  if (clusters.length === 1) return items;

  const biggest = Math.max(...clusters.map((c) => c.length));
  const kept: Box[] = [];
  for (const c of clusters) {
    if (c.length === biggest || c.length / items.length >= FIT.minShare) kept.push(...c);
  }
  return kept;
}
