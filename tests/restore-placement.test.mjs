import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeRestoreDestination, planRestoreGroup, planRestorePlacement,
  validateRestoredCardPlacement, validateRestoreDestination
} from "../scripts/board/restore-placement.mjs";
import { containsCorkPoint } from "../scripts/visual-boards.mjs";
import { cardPinOrigin, originFromBox } from "../scripts/sizing/geometry.mjs";

function board(x = 0, y = 0, width = 1200, height = 900, name = "Board") {
  return { x, y, width, height, name, createdBy: "test-user" };
}

function subBoards() {
  return { a: board(0, 0, 1200, 900, "A"), b: board(1400, 0, 1200, 900, "B") };
}

function card(x, y, overrides = {}) {
  return {
    x, y,
    boardId: "a",
    sizing: { mode: "manual", width: 240, minHeight: 140 },
    autoSizeOrigin: { x: x + 120, y },
    rotation: 0,
    ports: ["left", "right"],
    anchors: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: "test-user" },
      minor: { kind: "minor", x: 0.25, y: 0.75, createdBy: "test-user" }
    },
    layer: 2,
    ...overrides
  };
}

test("planner keeps an unoccupied saved location exactly on the same board", () => {
  const boards = subBoards();
  const saved = card(100, 100);
  const original = structuredClone(saved);
  const plan = planRestorePlacement({
    card: saved, cards: {}, subBoards: boards
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.boardId, "a");
  assert.equal(plan.moved, false);
  assert.deepEqual(plan.card, original);
  assert.deepEqual(saved, original, "input card is not mutated");
  assert.equal(containsCorkPoint(boards.a, cardPinOrigin(plan.card)), true);
});

test("moved and resized boards restore on the saved board, translating the rotated origin", () => {
  const box = { x: 200, y: 180, w: 300, h: 220, rotation: 30 };
  const origin = originFromBox(box, 30);
  const saved = card(200, 180, {
    sizing: { mode: "manual", width: 300, minHeight: 220 },
    rotation: 30,
    autoSizeOrigin: origin
  });
  const movedBoards = { a: board(5000, 3000, 1200, 900), b: board(8000, 3000, 1200, 900) };
  const plan = planRestorePlacement({ card: saved, cards: {}, subBoards: movedBoards });
  assert.equal(plan.ok, true);
  assert.equal(plan.boardId, "a");
  assert.equal(plan.moved, true);
  assert.equal(plan.card.rotation, 30);
  assert.deepEqual(plan.card.sizing, saved.sizing);
  assert.deepEqual(plan.card.anchors, saved.anchors);
  assert.deepEqual(plan.card.ports, saved.ports);
  assert.equal(plan.card.layer, 2);
  const dx = plan.card.x - saved.x;
  const dy = plan.card.y - saved.y;
  assert.deepEqual(plan.card.autoSizeOrigin, {
    x: saved.autoSizeOrigin.x + dx,
    y: saved.autoSizeOrigin.y + dy
  });
  assert.equal(containsCorkPoint(movedBoards.a, cardPinOrigin(plan.card)), true);
});

test("a missing original board is never silently replaced by another board", () => {
  const boards = { b: board(0, 0) };
  const saved = card(100, 100, { boardId: "gone" });
  const plan = planRestorePlacement({ card: saved, cards: {}, subBoards: boards });
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, "missingBoard");
  assert.equal(plan.card, null);
  // Even when the saved pin lies on another board's cork, restore refuses to adopt it.
  assert.equal(containsCorkPoint(boards.b, cardPinOrigin(saved)), true);
});

test("unassigned saved cards attach only where their saved main pin is on real cork", () => {
  const boards = subBoards();
  const { boardId, ...unassigned } = card(100, 100);
  const plan = planRestorePlacement({ card: unassigned, cards: {}, subBoards: boards });
  assert.equal(plan.ok, true);
  assert.equal(plan.boardId, "a");
  assert.equal(plan.card.boardId, "a");
  assert.equal(plan.card.x, 100);
  assert.equal(plan.card.y, 100);

  const wood = { ...unassigned, x: 100, y: 0, autoSizeOrigin: { x: 220, y: 0 } };
  const refused = planRestorePlacement({ card: wood, cards: {}, subBoards: boards });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "offBoard");
});

test("wood placements relocate on the saved board and damaged cards stay recoverable", () => {
  const boards = subBoards();
  const onWood = card(100, 0, { autoSizeOrigin: { x: 220, y: 0 } });
  const plan = planRestorePlacement({ card: onWood, cards: {}, subBoards: boards });
  assert.equal(plan.ok, true);
  assert.equal(plan.boardId, "a");
  assert.equal(containsCorkPoint(boards.a, cardPinOrigin(plan.card)), true);
  assert.notEqual(plan.card.y, 0);

  for (const damaged of [
    null, [], { ...card(100, 100), x: NaN }, { ...card(100, 100), autoSizeOrigin: { x: 1, y: Infinity } },
    { ...card(100, 100), rotation: NaN }, "broken"
  ]) {
    const result = planRestorePlacement({ card: damaged, cards: {}, subBoards: boards });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalidCard");
  }
});

test("explicit destination is validated and never switches boards implicitly", () => {
  const boards = subBoards();
  const saved = card(100, 100);
  const destination = { boardId: "b", point: { x: 1600, y: 220 } };
  const plan = planRestorePlacement({ card: saved, cards: {}, subBoards: boards, destination });
  assert.equal(plan.ok, true);
  assert.equal(plan.boardId, "b");
  assert.deepEqual(cardPinOrigin(plan.card), destination.point);
  assert.equal(containsCorkPoint(boards.b, destination.point), true);
  const dx = plan.card.x - saved.x;
  const dy = plan.card.y - saved.y;
  assert.deepEqual(plan.card.autoSizeOrigin, {
    x: saved.autoSizeOrigin.x + dx,
    y: saved.autoSizeOrigin.y + dy
  });
  assert.deepEqual(plan.card.anchors, saved.anchors);

  const missing = planRestorePlacement({
    card: saved, cards: {}, subBoards: boards,
    destination: { boardId: "missing", point: { x: 1600, y: 220 } }
  });
  assert.equal(missing.reason, "missingBoard");

  const wrongBoard = planRestorePlacement({
    card: saved, cards: {}, subBoards: boards,
    destination: { boardId: "b", point: { x: 220, y: 100 } }
  });
  assert.equal(wrongBoard.reason, "invalidDestination");

  const woodPoint = planRestorePlacement({
    card: saved, cards: {}, subBoards: boards,
    destination: { boardId: "b", point: { x: 1405, y: 5 } }
  });
  assert.equal(woodPoint.reason, "invalidDestination");

  assert.equal(normalizeRestoreDestination({ boardId: "b" }).ok, false);
  assert.equal(normalizeRestoreDestination({ boardId: "b", point: { x: 1, y: NaN } }).ok, false);
  const validated = validateRestoreDestination(destination, boards);
  assert.equal(validated.ok, true);
  assert.deepEqual(validated.destination, destination);
});

test("occupied saved and explicit points use bounded placement without moving existing cards", () => {
  const boards = subBoards();
  const saved = card(100, 100);
  const occupant = card(100, 100);
  const occupantBefore = structuredClone(occupant);
  const plan = planRestorePlacement({
    card: saved, cards: { occupant: occupant }, subBoards: boards
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.boardId, "a");
  assert.equal(plan.moved, true);
  assert.notDeepEqual([plan.card.x, plan.card.y], [100, 100]);
  assert.equal(containsCorkPoint(boards.a, cardPinOrigin(plan.card)), true);
  assert.deepEqual(occupant, occupantBefore);

  const explicitOccupant = card(1500, 220, { boardId: "b" });
  const destination = { boardId: "b", point: { x: 1600, y: 220 } };
  const explicitPlan = planRestorePlacement({
    card: saved, cards: { existing: explicitOccupant }, subBoards: boards, destination
  });
  assert.equal(explicitPlan.ok, true);
  assert.equal(explicitPlan.boardId, "b");
  assert.equal(containsCorkPoint(boards.b, cardPinOrigin(explicitPlan.card)), true);
  assert.notDeepEqual(cardPinOrigin(explicitPlan.card), destination.point);
  assert.deepEqual(explicitOccupant, card(1500, 220, { boardId: "b" }));
});

test("group restore translates together to preserve relative layout and is all-or-none", () => {
  const boards = subBoards();
  const first = card(100, 100);
  const second = card(400, 100);
  const occupant = card(100, 100);
  const plan = planRestoreGroup({
    entries: [{ id: "n1", card: first }, { id: "n2", card: second }],
    cards: { occupant },
    subBoards: boards
  });
  assert.equal(plan.ok, true);
  const placedFirst = plan.cards.n1;
  const placedSecond = plan.cards.n2;
  assert.equal(placedSecond.x - placedFirst.x, 300);
  assert.equal(placedSecond.y - placedFirst.y, 0);
  assert.equal(containsCorkPoint(boards.a, cardPinOrigin(placedFirst)), true);
  assert.equal(containsCorkPoint(boards.a, cardPinOrigin(placedSecond)), true);
  assert.deepEqual(occupant, card(100, 100));

  const broken = planRestoreGroup({
    entries: [
      { id: "n1", card: first },
      { id: "n2", card: { ...second, boardId: "gone" } }
    ],
    cards: {}, subBoards: boards
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.reason, "missingBoard");
  assert.deepEqual(broken.placements, []);
  assert.deepEqual(broken.cards, {});
});

test("validateRestoredCardPlacement accepts only assigned local cork placement", () => {
  const boards = subBoards();
  assert.equal(validateRestoredCardPlacement(card(100, 100), boards).ok, true);
  assert.equal(validateRestoredCardPlacement(card(100, 100, { boardId: "gone" }), boards).reason,
    "missingBoard");
  assert.equal(validateRestoredCardPlacement(
    card(100, 0, { autoSizeOrigin: { x: 220, y: 0 } }), boards
  ).reason, "offBoard");
});
