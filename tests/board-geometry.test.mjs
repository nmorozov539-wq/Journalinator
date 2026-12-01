import { test } from "node:test";
import assert from "node:assert/strict";
import { cardBox, placementSize, rotatedCardBounds } from "../scripts/board/geometry.mjs";

test("shared card geometry treats manual, legacy and fallback sizes consistently", () => {
  assert.deepEqual(cardBox({ x: 4, y: 5, rotation: 12 }, { width: 300, height: 190 }), {
    x: 4, y: 5, w: 300, h: 190, rotation: 12
  });
  assert.deepEqual(cardBox({
    x: 1, y: 2, width: 280, height: 170,
    sizing: { mode: "manual", width: 320, minHeight: 210 }
  }), { x: 1, y: 2, w: 320, h: 210, rotation: 0 });
  assert.equal(cardBox({ sizing: { mode: "auto" } }).w, 220);
});

test("placement and rotated bounds share the same sizing rules", () => {
  assert.deepEqual(placementSize({ sizing: { mode: "manual", width: 400, minHeight: 240 } },
    { width: 300, height: 190 }), { width: 400, height: 240 });
  assert.deepEqual(placementSize({}, { width: 380, height: 190 }), { width: 380, height: 190 });
  const bounds = rotatedCardBounds({ x: 0, y: 0, rotation: 90 }, { width: 200, height: 100 });
  assert.ok(Math.abs(bounds.w - 100) < 1e-9);
  assert.ok(Math.abs(bounds.h - 200) < 1e-9);
  assert.ok(Math.abs(bounds.x - 50) < 1e-9);
  assert.ok(Math.abs(bounds.y + 50) < 1e-9);
});
