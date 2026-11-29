/**
 * One silhouette recipe shared by detached paper, selection outline and thread
 * fade fixtures. Local points are normalized [0,1]; consumers transform them
 * with the same card geometry and rotation.
 */
import { tearPoints } from "../../tear.mjs";
import { deepFreeze, cloneJson } from "../schema.mjs";

export const RECTANGLE = Object.freeze([
  Object.freeze({ x: 0, y: 0 }),
  Object.freeze({ x: 1, y: 0 }),
  Object.freeze({ x: 1, y: 1 }),
  Object.freeze({ x: 0, y: 1 })
]);

function clippedPolygon(amount, width = 1, height = 1) {
  const shortest = Math.max(0, Math.min(1, amount)) * Math.min(width, height);
  const dx = width > 0 ? shortest / width : 0;
  const dy = height > 0 ? shortest / height : 0;
  if (!dx && !dy) return cloneJson(RECTANGLE);
  return [
    { x: dx, y: 0 }, { x: 1 - dx, y: 0 }, { x: 1, y: dy }, { x: 1, y: 1 - dy },
    { x: 1 - dx, y: 1 }, { x: dx, y: 1 }, { x: 0, y: 1 - dy }, { x: 0, y: dy }
  ];
}

/**
 * @param {{shape?:string, amount?:number}} edge
 * @param {number|string} seed
 * @param {number} width
 * @param {number} height
 */
export function resolveSilhouette({ edge = {}, seed = 0, width = 1, height = 1 } = {}) {
  const shape = edge.shape === "torn" || edge.shape === "clipped" ? edge.shape : "rectangle";
  const amount = Number.isFinite(edge.amount) ? Math.max(0, Math.min(0.2, edge.amount)) : 0;
  let points;
  if (shape === "torn") {
    points = tearPoints(seed, { depth: amount * 100, points: 9 })
      .slice(0, 256)
      .map(point => ({ x: Math.round(point.x * 100) / 10000, y: Math.round(point.y * 100) / 10000 }));
  } else if (shape === "clipped") {
    points = clippedPolygon(amount, width, height);
  } else {
    points = cloneJson(RECTANGLE);
  }
  return deepFreeze(cloneJson({
    shape,
    seed: typeof seed === "number" ? seed : 0,
    points: points.length > 256 ? points.slice(0, 256) : points
  }));
}

/** CSS clip-path polygon with percentages. */
export function silhouetteCss(silhouette) {
  const points = silhouette?.points ?? RECTANGLE;
  return `polygon(${points.map(({ x, y }) => `${(x * 100).toFixed(2)}% ${(y * 100).toFixed(2)}%`).join(", ")})`;
}

function rotate(point, center, degrees) {
  const radians = degrees * Math.PI / 180;
  const cos = Math.cos(radians), sin = Math.sin(radians);
  const dx = point.x - center.x, dy = point.y - center.y;
  return { x: center.x + dx * cos - dy * sin, y: center.y + dx * sin + dy * cos };
}

/**
 * World points for an SVG polygon. Existing canvas geometry applies rotation
 * around the card centre; the logical pin remains outside this polygon.
 */
export function silhouetteWorldPoints(silhouette, { x = 0, y = 0, w = 1, h = 1, rotation = 0 } = {}) {
  const center = { x: x + w / 2, y: y + h / 2 };
  return (silhouette?.points ?? RECTANGLE).map(point => {
    const world = { x: x + point.x * w, y: y + point.y * h };
    return rotate(world, center, rotation);
  });
}

export function silhouetteSvgPolygon(silhouette, geometry) {
  return silhouetteWorldPoints(silhouette, geometry)
    .map(point => `${point.x},${point.y}`).join(" ");
}
