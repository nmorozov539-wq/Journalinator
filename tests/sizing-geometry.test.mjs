import { test } from "node:test";
import assert from "node:assert/strict";

import {
  boxForAutoOrigin,
  mainPinWorld,
  moveOrigin,
  originFromBox,
  translateForAutoOrigin,
  validAutoOrigin
} from "../scripts/sizing/geometry.mjs";

const CARD = Object.freeze({
  rotation: 0,
  anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: "" } },
  attachment: { mainPinEnabled: true }
});

const ROTATIONS = [0, 1, -1, 14, -17, 23, 37.5, 90, 135, 180, 270, 359];

function assertNear(actual, expected, message, tolerance = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message}: ${actual} vs ${expected}`);
}

function assertPinAt(card, box, rotation, origin, label) {
  const world = mainPinWorld(card, box, rotation);
  assertNear(world.x, origin.x, `${label} pin x at ${rotation}deg`);
  assertNear(world.y, origin.y, `${label} pin y at ${rotation}deg`);
}

test("main pin stays fixed across Document/Profile growth and Blank shrink at every rotation", () => {
  const start = { x: 120, y: 60, w: 300, h: 190 };
  // Blank 220x120, Document/Profile 300x190, widened 380, long content, manual-like sizes.
  const sizes = [[300, 190], [380, 190], [380, 620], [300, 190], [220, 120], [300, 190]];
  for (const rotation of ROTATIONS) {
    const origin = originFromBox({ ...start, rotation }, rotation);
    const boxes = [];
    for (const [w, h] of sizes) {
      const box = { ...translateForAutoOrigin({ origin, w, h, rotation }), w, h, rotation };
      boxes.push(box);
      assertPinAt(CARD, box, rotation, origin, `${w}x${h}`);
    }
    // Repeated growth/shrink cycles return to the same top-left without accumulated drift.
    const returned = translateForAutoOrigin({ origin, w: start.w, h: start.h, rotation });
    assertNear(returned.x, start.x, `cycle x at ${rotation}deg`);
    assertNear(returned.y, start.y, `cycle y at ${rotation}deg`);
  }
});

test("boxForAutoOrigin keeps the pin invariant for rotation stored on the box", () => {
  for (const rotation of ROTATIONS) {
    const origin = { x: -42.25, y: 310.5 };
    for (const [w, h] of [[220, 120], [300, 190], [380, 190], [380, 800]]) {
      const box = boxForAutoOrigin({ origin, w, h, rotation });
      assert.equal(box.w, w);
      assert.equal(box.h, h);
      assert.equal(box.rotation, rotation);
      const world = mainPinWorld(CARD, box);
      assertNear(world.x, origin.x, `implicit rotation x ${w}x${h} at ${rotation}deg`);
      assertNear(world.y, origin.y, `implicit rotation y ${w}x${h} at ${rotation}deg`);
    }
  }
});

test("moving a card translates its origin without changing the pin offset", () => {
  for (const rotation of [0, 23, -17, 90, 180]) {
    const origin = originFromBox({ x: 10, y: 20, w: 300, h: 190, rotation }, rotation);
    const moved = moveOrigin(origin, 45, -20);
    const box = boxForAutoOrigin({ origin: moved, w: 380, h: 240, rotation });
    assertPinAt(CARD, box, rotation, moved, "moved");
    assertNear(moved.x, origin.x + 45, "origin dx");
    assertNear(moved.y, origin.y - 20, "origin dy");
  }
});

test("a disabled or missing main pin still uses the virtual top-center origin", () => {
  const box = { x: 30, y: 40, w: 300, h: 190, rotation: 0 };
  const origin = originFromBox(box, 0);
  for (const card of [
    CARD,
    { ...CARD, attachment: { mainPinEnabled: false } },
    { anchors: {}, attachment: { mainPinEnabled: true } }
  ]) {
    const world = mainPinWorld(card, box, 0);
    assertNear(world.x, origin.x, "virtual x");
    assertNear(world.y, origin.y, "virtual y");
  }
});

test("invalid origins are rejected and zero-size boxes do not produce NaN", () => {
  assert.equal(validAutoOrigin({ x: 0, y: 0 }), true);
  assert.equal(validAutoOrigin({ x: 0, y: Number.NaN }), false);
  assert.equal(validAutoOrigin(null), false);
  const box = boxForAutoOrigin({ origin: { x: 5, y: 8 }, w: 0, h: 0, rotation: 37 });
  assert.equal(Number.isFinite(box.x), true);
  assert.equal(Number.isFinite(box.y), true);
  assertPinAt(CARD, { ...box, w: 0, h: 0 }, 37, { x: 5, y: 8 }, "empty");
});
