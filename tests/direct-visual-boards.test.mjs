import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from "../scripts/store/write-mode.mjs";
import { handleVisualBoard, keyedBoardChanges } from "../scripts/socket/handlers/visual-boards.mjs";
import {
  BOARD_MIN_SIZE, BOARD_TEXTURE_SIZE, MAX_VISUAL_BOARDS, planBoardAction
} from "../scripts/visual-boards.mjs";

const gm = makeUser("BoardGM000000001", { isGM: true, name: "GM" });
const alice = makeUser("BoardAlice00001", { name: "Alice" });
const bob = makeUser("BoardBob0000001", { name: "Bob" });
const env = installFoundry({ user: gm, users: [gm, alice, bob] });
const containers = await makeContainers(env);
await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
const setup = await reconcileDirectPermissions();
assert.equal(setup.ok, true);
const socket = await import("../scripts/socket.mjs");
const direct = await import("../scripts/socket/direct.mjs");

globalThis.game.user = alice;

const rect = { x: 0, y: 0, width: 1200, height: 900 };

function layout() {
  return containers.shared.pages.get(containers.ids.layoutPage);
}

function system() {
  return layout().system;
}

function snapshot() {
  const s = system();
  return {
    subBoards: structuredClone(s.subBoards ?? {}),
    cards: structuredClone(s.cards ?? {}),
    labels: structuredClone(s.labels ?? {}),
    pins: structuredClone(s.pins ?? {})
  };
}

function restore(state) {
  const s = system();
  s.subBoards = structuredClone(state.subBoards);
  s.cards = structuredClone(state.cards);
  s.labels = structuredClone(state.labels);
  s.pins = structuredClone(state.pins);
}

function addBoard(id, board = rect, createdBy = alice.id) {
  system().subBoards[id] = { ...board, createdBy };
}

function addCard(id, x, y, extra = {}) {
  system().cards[id] = { x, y, ...extra };
}

function board(action, senderUserId = alice.id) {
  return handleVisualBoard(containers.shared, { type: "visualBoard", ...action }, senderUserId);
}

async function captureUpdate(fn) {
  const page = layout();
  const original = page.update;
  const calls = [];
  page.update = async function patched(changes, options) {
    calls.push(structuredClone(changes));
    return original.call(this, changes, options);
  };
  try {
    const result = await fn();
    return { result, calls };
  } finally {
    page.update = original;
  }
}

function assertKeyedPaths(changes) {
  const paths = Object.keys(changes);
  assert.ok(paths.length > 0, "one update carries the plan");
  for (const path of paths) {
    assert.match(path, /^system\./);
    assert.doesNotMatch(path, /^system\.(subBoards|cards|pins|labels)$/,
      "no whole-map write");
    if (path.includes(".-=")) {
      assert.match(path, /^system\.subBoards\.-=[A-Za-z0-9_-]{1,64}$/,
        "only one keyed board deletion");
      continue;
    }
    assert.doesNotMatch(path, /^system\.(subBoards|cards|pins|labels)\.[^.]*$/,
      "every entry targets a field, not a whole keyed object");
  }
}

beforeEach(() => {
  const s = system();
  s.subBoards = {};
  s.cards = {};
  s.labels = {};
  s.pins = {};
  s.pinLinks = {};
});

test("create, move, resize and delete write only keyed dotted paths", async () => {
  assert.equal(await board({ action: "create", id: "boardA", board: rect }), true);
  assert.deepEqual(system().subBoards.boardA,
    { ...rect, createdBy: alice.id });

  addCard("cardA", 100, 100);
  const moved = await captureUpdate(() => board({ action: "move", id: "boardA", dx: 50, dy: 75 }));
  assert.equal(moved.result, true);
  assert.equal(moved.calls.length, 1, "one document update");
  assertKeyedPaths(moved.calls[0]);
  assert.equal(system().cards.cardA.x, 150);
  assert.equal(system().cards.cardA.y, 175);
  assert.equal(system().subBoards.boardA.x, 50);
  assert.equal(system().subBoards.boardA.y, 75);

  const resized = await captureUpdate(() => board({
    action: "resize", id: "boardA", width: 700, height: 700
  }));
  assert.equal(resized.result, true);
  assertKeyedPaths(resized.calls[0]);
  assert.equal(system().subBoards.boardA.width, 700);
  assert.equal(system().subBoards.boardA.height, 700);
  assert.equal(system().cards.cardA.x, 150, "resize leaves cards alone");

  const deleted = await captureUpdate(() => board({ action: "delete", id: "boardA" }));
  assert.equal(deleted.result, true);
  assertKeyedPaths(deleted.calls[0]);
  assert.equal(Object.hasOwn(system().subBoards, "boardA"), false);
  assert.ok(system().cards.cardA, "deleting a board never deletes its members");
});

test("grouped movement shifts cards, auto origins and free decorations but not attached ones", async () => {
  addBoard("boardA");
  addCard("n", 50, 60, { autoSizeOrigin: { x: 100, y: 60 } });
  system().pins.p = { x: 400, y: 500, noteId: "" };
  system().pins.a = { x: 0.2, y: 0.8, noteId: "n" };
  system().labels.l = { x: 300, y: 400 };
  system().labels.s = { x: 0.5, y: 0.5, noteId: "n" };

  assert.equal(await board({ action: "move", id: "boardA", dx: 20, dy: 30 }), true);
  assert.deepEqual(system().cards.n, { x: 70, y: 90, autoSizeOrigin: { x: 120, y: 90 } });
  assert.deepEqual(system().pins.p, { x: 420, y: 530, noteId: "" });
  assert.deepEqual(system().pins.a, { x: 0.2, y: 0.8, noteId: "n" });
  assert.deepEqual(system().labels.l, { x: 320, y: 430 });
  assert.deepEqual(system().labels.s, { x: 0.5, y: 0.5, noteId: "n" });
});

test("independent boards move alone, including a nested board inside another frame", async () => {
  addBoard("outer", { x: 0, y: 0, width: 1200, height: 900 });
  addBoard("nested", { x: 200, y: 200, width: 600, height: 600 });
  addBoard("other", { x: 2000, y: 2000, width: 800, height: 800 });
  addCard("outerCard", 50, 50);
  addCard("nestedCard", 300, 300);
  addCard("otherCard", 2100, 2100);

  const outer = await captureUpdate(() => board({ action: "move", id: "outer", dx: 10, dy: 20 }));
  assert.equal(outer.result, true);
  assert.equal(system().cards.outerCard.x, 60);
  assert.equal(system().cards.outerCard.y, 70);
  assert.deepEqual(system().subBoards.nested, { x: 200, y: 200, width: 600, height: 600, createdBy: alice.id });
  assert.deepEqual(system().cards.nestedCard, { x: 300, y: 300 });
  assert.deepEqual(system().subBoards.other, { x: 2000, y: 2000, width: 800, height: 800, createdBy: alice.id });
  assert.deepEqual(system().cards.otherCard, { x: 2100, y: 2100 });
  assert.equal(Object.keys(outer.calls[0]).some(key => key.includes("nested") || key.includes("other")), false);

  assert.equal(await board({ action: "move", id: "other", dx: 50, dy: 50 }), true);
  assert.equal(system().cards.otherCard.x, 2150);
  assert.equal(system().cards.outerCard.x, 60, "the first board did not drift");
});

test("concurrent moves of different boards merge at keyed paths", async () => {
  addBoard("boardA", { x: 0, y: 0, width: 1200, height: 900 });
  addBoard("boardB", { x: 2000, y: 2000, width: 800, height: 800 });
  addCard("cardA", 100, 100);
  addCard("cardB", 2100, 2100);
  const base = structuredClone(system());
  const planA = planBoardAction(base, { action: "move", id: "boardA", dx: 10, dy: 10 }, alice.id);
  const planB = planBoardAction(base, { action: "move", id: "boardB", dx: 40, dy: 50 }, alice.id);
  const changesA = keyedBoardChanges(planA.patch);
  const changesB = keyedBoardChanges(planB.patch);
  assert.ok(changesA && changesB);

  await layout().update(changesA);
  await layout().update(changesB);

  assert.deepEqual(system().subBoards.boardA, { x: 10, y: 10, width: 1200, height: 900, createdBy: alice.id });
  assert.deepEqual(system().subBoards.boardB, { x: 2040, y: 2050, width: 800, height: 800, createdBy: alice.id });
  assert.deepEqual(system().cards.cardA, { x: 110, y: 110 });
  assert.deepEqual(system().cards.cardB, { x: 2140, y: 2150 });
});

test("same-card concurrent movement is explicitly last-write-wins", async () => {
  addBoard("boardA", { x: 0, y: 0, width: 1200, height: 900 });
  addCard("cardA", 100, 100);
  const base = structuredClone(system());
  const planLater = planBoardAction(base, { action: "move", id: "boardA", dx: 10, dy: 10 }, alice.id);
  const planLatest = planBoardAction(base, { action: "move", id: "boardA", dx: 100, dy: 200 }, alice.id);
  const first = keyedBoardChanges(planLater.patch);
  const second = keyedBoardChanges(planLatest.patch);

  await layout().update(first);
  await layout().update(second);
  assert.deepEqual(system().cards.cardA, { x: 200, y: 300 });
  assert.equal(system().subBoards.boardA.x, 100);

  restore({ subBoards: base.subBoards, cards: base.cards, labels: base.labels, pins: base.pins });
  await layout().update(second);
  await layout().update(first);
  assert.deepEqual(system().cards.cardA, { x: 110, y: 110 },
    "the later document update wins for the same card keys");
  assert.equal(system().subBoards.boardA.x, 10);
});

test("malformed, unauthorized and out-of-range actions write nothing", async () => {
  addBoard("boardA");
  addCard("cardA", 100, 100);
  const before = snapshot();
  const invalid = [
    null,
    { action: "create", id: "__proto__", board: rect },
    { action: "create", id: "constructor", board: rect },
    { action: "create", id: "bad.dot", board: rect },
    { action: "create", id: "x".repeat(65), board: rect },
    { action: "create", id: "boardA", board: rect },
    { action: "create", id: "new", board: { ...rect, width: BOARD_TEXTURE_SIZE + 1 } },
    { action: "create", id: "new", board: { ...rect, width: BOARD_MIN_SIZE - 1 } },
    { action: "create", id: "new", board: { ...rect, x: 100001 } },
    { action: "create", id: "new", board: { ...rect, width: NaN } },
    { action: "move", id: "boardA", dx: Infinity, dy: 0 },
    { action: "move", id: "boardA", dx: 99999, dy: 0 },
    { action: "move", id: "missing", dx: 1, dy: 1 },
    { action: "resize", id: "boardA", width: NaN, height: 600 },
    { action: "resize", id: "boardA", width: BOARD_TEXTURE_SIZE + 1, height: 600 },
    { action: "resize", id: "boardA", width: 700, height: BOARD_MIN_SIZE - 1 },
    { action: "delete", id: "missing" },
    { action: "unknown", id: "boardA" }
  ];
  for (const action of invalid) {
    assert.equal(await board(action), false, JSON.stringify(action));
    assert.deepEqual(snapshot(), before, JSON.stringify(action));
  }
});

test("only the creator or a GM may move, resize or delete a board", async () => {
  addBoard("boardA");
  assert.equal(await board({ action: "move", id: "boardA", dx: 5, dy: 5 }, bob.id), false);
  assert.equal(await board({ action: "resize", id: "boardA", width: 900, height: 900 }, bob.id), false);
  assert.equal(await board({ action: "delete", id: "boardA" }, bob.id), false);
  assert.deepEqual(system().subBoards.boardA, { ...rect, createdBy: alice.id });

  assert.equal(await board({ action: "move", id: "boardA", dx: 5, dy: 5 }, alice.id), true);
  assert.equal(await board({ action: "resize", id: "boardA", width: 900, height: 900 }, gm.id), true);
  assert.equal(await board({ action: "delete", id: "boardA" }, gm.id), true);
  assert.equal(Object.hasOwn(system().subBoards, "boardA"), false);

  assert.equal(await board({ action: "create", id: "playerBoard", board: rect }, bob.id), true,
    "any participant may create a board");
  assert.equal(system().subBoards.playerBoard.createdBy, bob.id);
});

test("the board count and board size stay bounded", async () => {
  for (let index = 0; index < MAX_VISUAL_BOARDS; index++) {
    addBoard(`b${index}`, { x: index, y: index, width: 480, height: 480 });
  }
  const before = snapshot();
  assert.equal(await board({ action: "create", id: "overflow", board: rect }), false);
  assert.deepEqual(snapshot(), before);

  assert.equal(await board({ action: "delete", id: "b0" }), true);
  assert.equal(await board({ action: "create", id: "afterDelete", board: rect }), true);
  assert.equal(Object.keys(system().subBoards).length, MAX_VISUAL_BOARDS);
});

test("direct board actions need no active GM and never emit a relay", async () => {
  gm.active = false;
  try {
    assert.equal(game.users.activeGM, null);
    const before = env.socketLog.length;
    assert.equal(await board({ action: "create", id: "offlineBoard", board: rect }, alice.id), true);
    addCard("offlineCard", 200, 200);
    assert.equal(await board({ action: "move", id: "offlineBoard", dx: 30, dy: 40 }, alice.id), true);
    assert.equal(system().cards.offlineCard.x, 230);
    assert.equal(env.socketLog.length, before, "the write stays local");
  } finally {
    gm.active = true;
  }
});

test("a failed update does not roll back unrelated keyed state", async () => {
  addBoard("boardA");
  addBoard("other", { x: 2000, y: 2000, width: 800, height: 800 });
  addCard("cardA", 100, 100);
  addCard("otherCard", 2100, 2100);
  const before = snapshot();
  const page = layout();
  const original = page.update;
  let calls = 0;
  page.update = async function failing(changes) {
    calls++;
    // Apply only the first field, then fail: the outcome is a visible partial write, never a
    // broad snapshot restore of any other board/card.
    const [first] = Object.entries(changes);
    await original.call(this, { [first[0]]: first[1] });
    throw new Error("simulated write failure");
  };
  try {
    const outcome = await board({ action: "move", id: "boardA", dx: 10, dy: 10 })
      .catch(() => false);
    assert.equal(outcome, false);
  } finally {
    page.update = original;
  }
  assert.equal(calls, 1, "no rollback write follows the failure");
  const after = snapshot();
  assert.equal(after.subBoards.boardA.x, before.subBoards.boardA.x + 10);
  assert.equal(after.subBoards.boardA.y, before.subBoards.boardA.y);
  assert.deepEqual(after.subBoards.other, before.subBoards.other);
  assert.deepEqual(after.cards.otherCard, before.cards.otherCard);
  assert.deepEqual(after.cards.cardA, before.cards.cardA);
});

test("the update guard refuses whole maps and non-keyed fields", () => {
  assert.equal(keyedBoardChanges(null), null);
  assert.equal(keyedBoardChanges({}), null);
  assert.equal(keyedBoardChanges({ subBoards: { a: rect } }), null);
  assert.equal(keyedBoardChanges({ cards: { a: { x: 1, y: 2 } } }), null);
  assert.equal(keyedBoardChanges({ "subBoards.a": rect }), null);
  assert.equal(keyedBoardChanges({ "cards.a.rotation": 1 }), null);
  assert.equal(keyedBoardChanges({ "pins.a.noteId": "n" }), null);
  assert.equal(keyedBoardChanges({ "labels.a.size": 12 }), null);
  assert.equal(keyedBoardChanges({ "cards.a.x": "1" }), null);
  assert.equal(keyedBoardChanges({ "cards.a.autoSizeOrigin": { x: 1 } }), null);
  assert.equal(keyedBoardChanges({ "subBoards.a.createdBy": 7 }), null);
  assert.equal(keyedBoardChanges({ "subBoards.a.x": 1, "cards.a.drag": 2 }), null);
  assert.deepEqual(keyedBoardChanges({ "cards.a.x": 1, "subBoards.-=b": null }),
    { "system.cards.a.x": 1, "system.subBoards.-=b": null });
});

test("direct dispatch advertises visualBoard once the controller patch is applied",
  { skip: direct.directCapabilities().supported.includes("visualBoard")
    ? false : "controller direct.mjs dispatch patch not applied yet" }, async () => {
    assert.equal(direct.directCapabilities().unsupported.includes("visualBoard"), false);
    addCard("dispatchCard", 200, 200);
    const before = env.socketLog.length;
    assert.equal(await socket.requestWrite({
      type: "visualBoard", action: "create", id: "dispatchBoard", board: rect
    }), true);
    assert.equal(await socket.requestWrite({
      type: "visualBoard", action: "move", id: "dispatchBoard", dx: 25, dy: 35
    }), true);
    assert.equal(system().cards.dispatchCard.x, 225);
    assert.equal(system().cards.dispatchCard.y, 235);
    assert.equal(env.socketLog.length, before, "no GM relay is used");
  });
