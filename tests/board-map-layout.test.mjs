import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeMapLayout, compressedAxis, hasOverlap, packGridTiles
} from "../scripts/app/journal-app/board-map-layout.mjs";

function board(id, x, y, width = 1200, height = 900) {
  return { id, name: id, rect: { x, y, w: width, h: height } };
}

function assertInside(tiles, W, H, pad = 0) {
  for (const tile of tiles) {
    assert.ok(tile.x >= pad - 1e-6, `tile left ${tile.x} >= ${pad}`);
    assert.ok(tile.y >= pad - 1e-6, `tile top ${tile.y} >= ${pad}`);
    assert.ok(tile.x + tile.w <= W - pad + 1e-6, `tile right <= ${W - pad}`);
    assert.ok(tile.y + tile.h <= H - pad + 1e-6, `tile bottom <= ${H - pad}`);
    assert.ok(tile.w > 0 && tile.h > 0);
  }
}

test("computeMapLayout keeps the reference double-resolution stage and responsive compact sizing", () => {
  const wide = computeMapLayout([], 620);
  assert.equal(wide.W, 368);
  assert.equal(wide.H, 196);
  assert.deepEqual(wide.tiles, []);
  assert.equal(wide.W / 2, 184);
  assert.equal(wide.H / 2, 98);

  const extras = computeMapLayout([], 1200);
  assert.equal(extras.W, 368);
  assert.equal(extras.H, 196);

  const compact = computeMapLayout([], 375);
  assert.equal(compact.W, Math.min(368, Math.max(248, 375 - 28)));
  assert.equal(compact.H, 152);
  assert.ok(compact.W / 2 < 184);

  const tiny = computeMapLayout([], 120);
  assert.equal(tiny.W, 248);
  assert.equal(tiny.H, 152);
});

test("zero, one, five and twenty boards always produce bounded, non-overlapping tiles", () => {
  const zero = computeMapLayout([], 1000);
  assert.equal(zero.tiles.length, 0);

  const one = computeMapLayout([board("only", 400, -300, 1200, 900)], 1000);
  assert.equal(one.tiles.length, 1);
  assertInside(one.tiles, one.W, one.H);
  const single = one.tiles[0];
  assert.ok(Math.abs((single.x + single.w / 2) - one.W / 2) < 1e-6, "single tile is centered");
  assert.ok(Math.abs((single.y + single.h / 2) - one.H / 2) < 1e-6);

  const five = computeMapLayout([
    board("pine", 20, 70, 560, 352),
    board("slate", 624, 16, 480, 322),
    board("umber", 1148, 62, 512, 356),
    board("plum", 120, 462, 520, 332),
    board("moss", 696, 448, 600, 356)
  ], 1000);
  assert.equal(five.tiles.length, 5);
  assertInside(five.tiles, five.W, five.H);
  assert.equal(hasOverlap(five.tiles, 0.5), false, "five boards separate by the collision gap");

  const twentyBoards = [];
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 5; c += 1) {
      const index = r * 5 + c;
      twentyBoards.push(board(`b${String(index).padStart(2, "0")}`,
        c * 1320 + (r % 2 ? 12 : 0), r * 960 + (c % 3) * 18, 520 + (index % 4) * 40, 320 + (index % 3) * 30));
    }
  }
  const twenty = computeMapLayout(twentyBoards, 1000);
  assert.equal(twenty.tiles.length, 20);
  assertInside(twenty.tiles, twenty.W, twenty.H);
  assert.equal(hasOverlap(twenty.tiles, 0.5), false, "dense fallback has no overlaps");
  const centers = new Set(twenty.tiles.map(tile =>
    `${Math.round(tile.x + tile.w / 2)}:${Math.round(tile.y + tile.h / 2)}`));
  assert.equal(centers.size, 20, "every dense tile has a distinct position");

  const compactTwenty = computeMapLayout(twentyBoards, 360);
  assert.equal(compactTwenty.tiles.length, 20);
  assertInside(compactTwenty.tiles, compactTwenty.W, compactTwenty.H);
  assert.equal(hasOverlap(compactTwenty.tiles, 0), false);
});

test("compressedAxis preserves relative order while capping far spacing only", () => {
  const far = [board("a", 0, 0), board("b", 10000, 0), board("c", 10500, 0)];
  const xs = compressedAxis(far, "x");
  assert.ok(xs[0] < xs[1] && xs[1] < xs[2], "relative order is preserved");
  assert.equal(xs[0], 0);
  const cap = 1200 * 0.58;
  assert.ok(Math.abs((xs[1] - (xs[0] + 1200)) - cap) < 1e-6, "far gap is capped at the median cap");
  assert.ok(Math.abs(xs[2] - xs[1] - 500) < 1e-6, "nearby small spacing is retained unchanged");

  const stacked = [board("a", 0, 0), board("b", 0, 5000), board("c", 0, 5350)];
  const ys = compressedAxis(stacked, "y");
  assert.ok(ys[0] < ys[1] && ys[1] < ys[2]);
  assert.ok(Math.abs((ys[1] - (ys[0] + 900)) - 900 * 0.72) < 1e-6);
  assert.ok(Math.abs(ys[2] - ys[1] - 350) < 1e-6);

  const relative = computeMapLayout([far[0], far[1]], 1000);
  const [first, second] = relative.tiles;
  assert.ok(first.x < second.x, "same row remains left-to-right");
  assert.ok(Math.abs(first.y - second.y) < 1e-6);

  // Nearby spacing on the vertical axis is preserved by the real layout too.
  const vertical = computeMapLayout([stacked[0], stacked[2]], 1000);
  assert.ok(vertical.tiles[0].y < vertical.tiles[1].y, "stacked order remains top-to-bottom");
  assert.ok(Math.abs(vertical.tiles[0].x - vertical.tiles[1].x) < 1e-6);
});

test("overlapping actual rects separate through the collision solver and dense fallback is deterministic", () => {
  const piled = [
    board("a", 100, 100), board("b", 100, 100), board("c", 100, 100),
    board("d", 100, 100), board("e", 100, 100), board("f", 100, 100)
  ];
  const separated = computeMapLayout(piled, 1000);
  assert.equal(separated.tiles.length, 6);
  assertInside(separated.tiles, separated.W, separated.H);
  assert.equal(hasOverlap(separated.tiles, 0.5), false, "stacked rectangles do not overlap after relaxation");

  const tiles = [
    { i: 0, x: 0, y: 0, ax: 0, ay: 0, w: 80, h: 50 },
    { i: 1, x: 0, y: 0, ax: 0, ay: 0, w: 60, h: 40 },
    { i: 2, x: 0, y: 0, ax: 0, ay: 0, w: 70, h: 45 },
    { i: 3, x: 0, y: 0, ax: 0, ay: 0, w: 65, h: 35 }
  ];
  const packed = packGridTiles(tiles, 240, 150, 11, 5);
  assert.equal(packed.length, 4);
  assert.equal(hasOverlap(packed, 0), false);
  assert.deepEqual(packGridTiles(tiles, 240, 150, 11, 5), packed, "packing is deterministic");
  assert.ok(packed.every(tile => tile.x >= 11 - 1e-6 && tile.y >= 11 - 1e-6));
  assert.ok(packed.every(tile => tile.x + tile.w <= 229 + 1e-6 && tile.y + tile.h <= 139 + 1e-6));

  const first = computeMapLayout(piled, 1000);
  const second = computeMapLayout(piled, 1000);
  assert.deepEqual(first, second, "layout output is deterministic for the same rects");
});
