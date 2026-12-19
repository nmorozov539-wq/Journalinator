import { test } from "node:test";
import assert from "node:assert/strict";
import {
  installFoundry, makeContainers, makeUser, JournalEntryPage, FakePage
} from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import {
  MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT
} from "../scripts/store/write-mode.mjs";
import {
  BOARD_GEOMETRY_RESERVATIONS_KEY, BOARD_GEOMETRY_TTL_MS,
  BOARD_RESERVATION_MEMBERSHIP
} from "../scripts/socket/direct-board-guard.mjs";
import {
  captureMembershipBase, commitGuardedMembership
} from "../scripts/socket/direct-membership.mjs";
import {
  clearDirectHistory, directHistoryState, replayDirectHistory
} from "../scripts/direct-history.mjs";

const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};
let socket = null;

const deferred = () => {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
};
const turn = () => new Promise(resolve => setImmediate(resolve));
const systemKeys = changes => Object.keys(changes).filter(key => key.startsWith("system."));
const isPublish = changes => Object.keys(changes).some(key =>
  key.startsWith(`flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`)
  && !key.includes(".-="));

function board(x = 0, y = 0, name = "Board") {
  return { x, y, width: 1200, height: 900, name, createdBy: "MotionGuardGM001" };
}

function card(x, y, boardId = "a", origin = { x: x + 120, y }) {
  return {
    x, y, ...(boardId ? { boardId } : {}),
    sizing: { mode: "manual", width: 240, minHeight: 140 },
    autoSizeOrigin: origin,
    rotation: 0
  };
}

function detachedSnapshot(page) {
  return {
    id: page.id,
    _id: page._id,
    name: page.name,
    type: page.type,
    parent: page.parent,
    ownership: structuredClone(page.ownership ?? {}),
    flags: structuredClone(page.flags ?? {}),
    system: structuredClone(page.system ?? {}),
    async update() { throw new Error("detached snapshot must not be updated"); }
  };
}

async function waitFor(predicate, label = "condition") {
  for (let index = 0; index < 10000; index += 1) {
    if (predicate()) return;
    await turn();
  }
  throw new Error(`${label} was not reached`);
}

async function setupWorld({
  boards = { a: board(), b: board(1400, 0, "B") },
  cards = { MotionCard000001: card(100, 100) },
  pins = {},
  labels = {}
} = {}) {
  const gm = makeUser("MotionGuardGM001", { isGM: true, name: "GM" });
  const alice = makeUser("MotionGuardA0001", { name: "Alice" });
  const bob = makeUser("MotionGuardB0001", { name: "Bob" });
  const env = installFoundry({ user: gm, users: [gm, alice, bob] });
  const containers = await makeContainers(env, { boards });
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  assert.equal((await reconcileDirectPermissions()).ok, true);
  gm.active = false;
  if (!socket) socket = await import("../scripts/socket.mjs");
  const serverShared = containers.shared;
  const serverLayout = serverShared.pages.get(containers.ids.layoutPage);
  const clock = { now: 1_700_000_000_000 };
  game.time = { get serverTime() { return clock.now; } };
  serverLayout.system.cards = structuredClone(cards);
  serverLayout.system.pins = structuredClone(pins);
  serverLayout.system.labels = structuredClone(labels);
  for (const id of Object.keys(cards)) {
    await JournalEntryPage.create({
      _id: id,
      name: `jn-note-${id}`,
      type: `${MODULE_ID}.note`,
      system: {
        schemaVersion: 2, body: "# Motion", revision: 0, layout: "plain", skin: SKIN,
        attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default" },
        links: [], authorId: alice.id, createdAt: 1, updatedAt: 1, deleted: null, lastSave: null
      }
    }, { parent: serverShared, keepId: true });
  }

  const clients = new Map();
  const originalJournal = game.journal;
  game.journal = {
    get(id) {
      if (id === serverShared.id) return clients.get(game.user?.id)?.shared ?? serverShared;
      return originalJournal.get?.(id);
    }
  };
  const originalDatabase = JournalEntryPage.database;
  let databaseHook = null;
  JournalEntryPage.database = {
    async get(_DocumentClass, { query } = {}) {
      const id = query?._id;
      if (databaseHook) {
        const result = await databaseHook(id);
        if (result !== undefined) return result;
      }
      const page = id === serverLayout.id ? serverLayout : serverShared.pages.get(id) ?? null;
      return page ? [detachedSnapshot(page)] : [];
    }
  };

  function installPage(client, serverPage) {
    const live = new FakePage({
      _id: serverPage.id,
      name: serverPage.name,
      type: serverPage.type,
      ownership: structuredClone(serverPage.ownership ?? {}),
      flags: structuredClone(serverPage.flags ?? {}),
      system: structuredClone(serverPage.system ?? {})
    }, null);
    const baseUpdate = live.update.bind(live);
    live.update = async function update(changes) {
      const write = async () => {
        const result = await serverPage.update(changes);
        await baseUpdate(changes);
        return result === null || result === false ? result : live;
      };
      if (serverPage.id === serverLayout.id) {
        client.layoutWrites.push(structuredClone(changes));
        if (client.onLayoutWrite) {
          const outcome = await client.onLayoutWrite(changes, { client, live, write, serverPage });
          if (outcome !== undefined) return outcome;
        }
      } else {
        client.pageWrites.push({ id: serverPage.id, changes: structuredClone(changes) });
        if (client.onPageWrite) {
          const outcome = await client.onPageWrite(changes, { client, live, write, serverPage });
          if (outcome !== undefined) return outcome;
        }
      }
      return write();
    };
    client.livePages.set(serverPage.id, live);
    client.shared.pages.set(serverPage.id, live);
    return live;
  }

  function makeClient(user) {
    const shared = {
      id: serverShared.id, name: serverShared.name,
      flags: structuredClone(serverShared.flags ?? {}),
      ownership: structuredClone(serverShared.ownership ?? {}),
      pages: new Map()
    };
    const client = {
      user, shared, layout: null, livePages: new Map(),
      layoutWrites: [], pageWrites: [], onLayoutWrite: null, onPageWrite: null
    };
    for (const serverPage of serverShared.pages.values()) installPage(client, serverPage);
    client.layout = client.livePages.get(serverLayout.id);
    return client;
  }

  const aliceClient = makeClient(alice);
  const bobClient = makeClient(bob);
  clients.set(alice.id, aliceClient);
  clients.set(bob.id, bobClient);

  const syncClient = client => {
    for (const [id, live] of client.livePages) {
      const serverPage = id === serverLayout.id ? serverLayout : serverShared.pages.get(id);
      if (!serverPage) continue;
      live.flags = structuredClone(serverPage.flags ?? {});
      live.ownership = structuredClone(serverPage.ownership ?? {});
      live.system = structuredClone(serverPage.system ?? {});
    }
  };
  const syncClients = () => { for (const client of clients.values()) syncClient(client); };
  const reservations = () =>
    serverLayout.flags?.[MODULE_ID]?.[BOARD_GEOMETRY_RESERVATIONS_KEY] ?? {};
  const startWrite = (client, message) => {
    game.user = client.user;
    return socket.requestWrite(message);
  };
  const restore = () => {
    if (originalDatabase === undefined) delete JournalEntryPage.database;
    else JournalEntryPage.database = originalDatabase;
    if (originalJournal === undefined) delete game.journal;
    else game.journal = originalJournal;
  };

  return {
    env, gm, alice, bob, containers, serverShared, serverLayout, clock,
    aliceClient, bobClient, syncClient, syncClients, reservations,
    setDatabaseHook: hook => { databaseHook = hook; },
    startWrite, restore
  };
}

function motionCard(id, from, to, boardId = "a") {
  return {
    kind: "cards", id, x: to.x, y: to.y,
    expected: { x: from.x, y: from.y, boardId, origin: from.origin }
  };
}

const undo = (w, client, notices = []) => replayDirectHistory("undo", {
  userId: client === w.bobClient ? w.bob.id : w.alice.id,
  shared: client.shared,
  notify: message => notices.push(message)
});
const redo = (w, client, notices = []) => replayDirectHistory("redo", {
  userId: client === w.bobClient ? w.bob.id : w.alice.id,
  shared: client.shared,
  notify: message => notices.push(message)
});

test("actual layoutMotion dispatch moves mixed cards/pins/labels across boards with coherent undo/redo", async () => {
  const id = "MotionCard000001";
  const w = await setupWorld({
    cards: { [id]: card(100, 100) },
    pins: { p1: { x: 200, y: 300, noteId: "", boardId: "a" } },
    labels: { l1: { x: 250, y: 350, noteId: "", boardId: "a", text: "Keep" } }
  });
  try {
    game.user = w.alice;
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    const motions = [
      motionCard(id, { x: 100, y: 100, origin: { x: 220, y: 100 } },
        { x: 1500, y: 100 }),
      { kind: "pins", id: "p1", x: 1600, y: 300,
        expected: { x: 200, y: 300, boardId: "a" } },
      { kind: "labels", id: "l1", x: 1650, y: 500,
        expected: { x: 250, y: 350, boardId: "a" } }
    ];
    assert.equal(await w.startWrite(w.aliceClient, { type: "layoutMotion", motions }), true);
    const moved = w.serverLayout.system;
    assert.equal(moved.cards[id].boardId, "b");
    assert.equal(moved.cards[id].x, 1500);
    assert.deepEqual(moved.cards[id].autoSizeOrigin, { x: 1620, y: 100 });
    assert.equal(moved.pins.p1.boardId, "b");
    assert.equal(moved.pins.p1.x, 1600);
    assert.equal(moved.labels.l1.boardId, "b");
    assert.equal(moved.labels.l1.y, 500);
    assert.equal(moved.labels.l1.text, "Keep");
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(directHistoryState({ userId: w.alice.id, shared: w.aliceClient.shared }).canUndo, true);

    assert.equal(await undo(w, w.aliceClient), true);
    const restored = w.serverLayout.system;
    assert.deepEqual([restored.cards[id].x, restored.cards[id].y, restored.cards[id].boardId],
      [100, 100, "a"]);
    assert.deepEqual(restored.cards[id].autoSizeOrigin, { x: 220, y: 100 });
    assert.equal(restored.pins.p1.boardId, "a");
    assert.equal(restored.labels.l1.boardId, "a");
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(await redo(w, w.aliceClient), true);
    assert.equal(w.serverLayout.system.cards[id].boardId, "b");
    assert.equal(w.serverLayout.system.pins.p1.boardId, "b");
    assert.equal(w.serverLayout.system.labels.l1.boardId, "b");
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.ok(w.aliceClient.layoutWrites
      .filter(changes => systemKeys(changes).length)
      .every(changes => systemKeys(changes).every(key =>
        /^system\.(cards|pins|labels)\.[^.]+\.[^.]+$/.test(key))));
  } finally {
    w.restore();
  }
});

test("same-member layoutMotion contention has one winner and the stale loser creates no history", async () => {
  const id = "MotionCard000001";
  const w = await setupWorld({ cards: { [id]: card(100, 100) } });
  try {
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    clearDirectHistory({ userId: w.bob.id, shared: w.bobClient.shared });
    const from = { x: 100, y: 100, origin: { x: 220, y: 100 } };
    const aliceTask = w.startWrite(w.aliceClient, {
      type: "layoutMotion", motions: [motionCard(id, from, { x: 300, y: 100 })]
    });
    const bobTask = w.startWrite(w.bobClient, {
      type: "layoutMotion", motions: [motionCard(id, from, { x: 500, y: 100 })]
    });
    const [aliceOk, bobOk] = await Promise.all([aliceTask, bobTask]);
    assert.notEqual(aliceOk, bobOk, "overlapping member gestures cannot both commit");
    assert.equal(w.serverLayout.system.cards[id].x, aliceOk ? 300 : 500);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, aliceOk);
    assert.equal(directHistoryState({
      userId: w.bob.id, shared: w.bobClient.shared
    }).canUndo, bobOk);
  } finally {
    w.restore();
  }
});

test("disjoint member gestures publish and commit together without retention delay", async () => {
  const a = "MotionCard000001";
  const b = "MotionCard000002";
  const w = await setupWorld({
    cards: { [a]: card(100, 100), [b]: card(400, 100) }
  });
  try {
    const gate = deferred();
    for (const client of [w.aliceClient, w.bobClient]) {
      client.onLayoutWrite = async (changes, { write }) => {
        const result = await write();
        if (isPublish(changes)) await gate.promise;
        return result;
      };
    }
    const fromA = { x: 100, y: 100, origin: { x: 220, y: 100 } };
    const fromB = { x: 400, y: 100, origin: { x: 520, y: 100 } };
    const aliceTask = w.startWrite(w.aliceClient, {
      type: "layoutMotion", motions: [motionCard(a, fromA, { x: 150, y: 100 })]
    });
    const bobTask = w.startWrite(w.bobClient, {
      type: "layoutMotion", motions: [motionCard(b, fromB, { x: 450, y: 100 })]
    });
    await waitFor(() => Object.keys(w.reservations()).length === 2, "disjoint claims");
    assert.ok(Object.values(w.reservations()).every(record =>
      record.kind === BOARD_RESERVATION_MEMBERSHIP && Array.isArray(record.members)));
    gate.resolve();
    assert.deepEqual(await Promise.all([aliceTask, bobTask]), [true, true]);
    assert.equal(w.serverLayout.system.cards[a].x, 150);
    assert.equal(w.serverLayout.system.cards[b].x, 450);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("board-aware moveCard crosses boards, updates boardId and preserves boardless behavior", async () => {
  const assigned = "MotionCard000001";
  const unassigned = "MotionCard000002";
  const w = await setupWorld({
    cards: {
      [assigned]: card(100, 100),
      [unassigned]: card(50, 80, null, { x: 170, y: 80 })
    }
  });
  try {
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    assert.equal(await w.startWrite(w.aliceClient, {
      type: "moveCard", noteId: assigned, x: 1500, y: 100
    }), true);
    const moved = w.serverLayout.system.cards[assigned];
    assert.equal(moved.boardId, "b");
    assert.equal(moved.x, 1500);
    assert.deepEqual(moved.autoSizeOrigin, { x: 1620, y: 100 });
    assert.equal(await undo(w, w.aliceClient), true);
    assert.equal(w.serverLayout.system.cards[assigned].boardId, "a");
    assert.deepEqual(w.serverLayout.system.cards[assigned].autoSizeOrigin, { x: 220, y: 100 });
    assert.equal(await redo(w, w.aliceClient), true);
    assert.equal(w.serverLayout.system.cards[assigned].boardId, "b");

    assert.equal(await w.startWrite(w.aliceClient, {
      type: "moveCard", noteId: unassigned, x: 5000, y: 80
    }), true);
    const loose = w.serverLayout.system.cards[unassigned];
    assert.equal(loose.x, 5000);
    assert.equal(loose.boardId, undefined, "an unassigned card is never silently adopted");
    assert.deepEqual(loose.autoSizeOrigin, { x: 5120, y: 80 });
    assert.deepEqual(Object.keys(w.reservations()), []);

    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    assert.equal(await w.startWrite(w.aliceClient, {
      type: "moveCard", noteId: assigned, x: 5000, y: 100
    }), false, "an assigned card dropped off all corks is refused");
    assert.equal(w.serverLayout.system.cards[assigned].x, 1500);
    assert.equal(w.serverLayout.system.cards[assigned].boardId, "b");
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, false);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("moveCard refuses stale destination delete/move/resize without overwriting either side", async () => {
  for (const action of [
    { action: "delete", id: "b" },
    { action: "move", id: "b", dx: 2000, dy: 0 },
    { action: "resize", id: "b", width: 800, height: 900 }
  ]) {
    const id = "MotionCard000001";
    const w = await setupWorld({ cards: { [id]: card(100, 100) } });
    try {
      assert.equal(await w.startWrite(w.bobClient, { type: "visualBoard", ...action }), true,
        `${action.action} geometry commits first`);
      const beforeAliceSystemWrites = w.aliceClient.layoutWrites
        .filter(changes => systemKeys(changes).length).length;
      clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
      assert.equal(await w.startWrite(w.aliceClient, {
        type: "moveCard", noteId: id, x: 1500, y: 100
      }), false, `${action.action} makes the stale destination plan refuse`);
      assert.equal(w.serverLayout.system.cards[id].x, 100);
      assert.equal(w.serverLayout.system.cards[id].boardId, "a");
      assert.deepEqual(w.serverLayout.system.cards[id].autoSizeOrigin, { x: 220, y: 100 });
      assert.equal(w.aliceClient.layoutWrites
        .filter(changes => systemKeys(changes).length).length, beforeAliceSystemWrites,
      "stale refusal writes no member fields");
      assert.equal(directHistoryState({
        userId: w.alice.id, shared: w.aliceClient.shared
      }).canUndo, false);
      assert.deepEqual(Object.keys(w.reservations()), []);
    } finally {
      w.restore();
    }
  }
});

test("a destination board gesture and a member move never both commit and converge validly", async () => {
  for (const action of [
    { action: "delete", id: "b" },
    { action: "move", id: "b", dx: 2000, dy: 0 },
    { action: "resize", id: "b", width: 800, height: 900 }
  ]) {
    const id = "MotionCard000001";
    const w = await setupWorld({ cards: { [id]: card(100, 100) } });
    try {
      const gate = deferred();
      w.aliceClient.onLayoutWrite = async (changes, { write }) => {
        const result = await write();
        if (isPublish(changes)) await gate.promise;
        return result;
      };
      const moveTask = w.startWrite(w.aliceClient, {
        type: "layoutMotion",
        motions: [motionCard(id, { x: 100, y: 100, origin: { x: 220, y: 100 } },
          { x: 1500, y: 100 })]
      });
      await waitFor(() => Object.keys(w.reservations()).length === 1,
        "held member claim");
      const geometryTask = w.startWrite(w.bobClient, { type: "visualBoard", ...action });
      await waitFor(() => w.bobClient.layoutWrites.some(isPublish),
        "geometry publish attempt");
      gate.resolve();
      const [moved, geometry] = await Promise.all([moveTask, geometryTask]);
      assert.notEqual(moved, geometry, `${action.action}: conflicting gestures cannot both commit`);
      if (moved) {
        assert.equal(w.serverLayout.system.cards[id].boardId, "b");
        assert.equal(w.serverLayout.system.cards[id].x, 1500);
        assert.equal(w.serverLayout.system.subBoards.b.x, 1400);
        assert.equal(w.serverLayout.system.subBoards.b.width, 1200);
      } else {
        assert.equal(w.serverLayout.system.cards[id].boardId, "a");
        assert.equal(w.serverLayout.system.cards[id].x, 100);
        assert.equal(directHistoryState({
          userId: w.alice.id, shared: w.aliceClient.shared
        }).canUndo, false);
        if (action.action === "delete") assert.equal(w.serverLayout.system.subBoards.b, undefined);
        if (action.action === "move") assert.equal(w.serverLayout.system.subBoards.b.x, 3400);
        if (action.action === "resize") assert.equal(w.serverLayout.system.subBoards.b.width, 800);
      }
      assert.deepEqual(Object.keys(w.reservations()), []);
    } finally {
      w.restore();
    }
  }
});

test("motion guard compares the immutable original base, not the mutable live layout", async () => {
  const id = "MotionCard000001";
  const w = await setupWorld({ cards: { [id]: card(100, 100) } });
  try {
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      if (isPublish(changes)) {
        // Simulate a peer move that also refreshes Alice's local document while she waits.
        await w.serverLayout.update({ [`system.cards.${id}.x`]: 111 });
        w.aliceClient.layout.system.cards[id].x = 111;
      }
      return result;
    };
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    assert.equal(await w.startWrite(w.aliceClient, {
      type: "moveCard", noteId: id, x: 300, y: 100
    }), false);
    assert.equal(w.serverLayout.system.cards[id].x, 111, "the peer change is preserved");
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, false);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("setCardSizing uses canonical placement, updates boardId, and refuses off-board sizing", async () => {
  const id = "MotionCard000001";
  const w = await setupWorld({ cards: { [id]: card(100, 100) } });
  try {
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    const sizing = { mode: "manual", width: 300, minHeight: 200 };
    assert.equal(await w.startWrite(w.aliceClient, {
      type: "setCardSizing", noteId: id, sizing, autoSizeOrigin: { x: 1500, y: 100 }
    }), true);
    const resized = w.serverLayout.system.cards[id];
    assert.deepEqual(resized.sizing, sizing);
    assert.deepEqual(resized.autoSizeOrigin, { x: 1500, y: 100 });
    assert.equal(resized.boardId, "b");
    assert.equal(await undo(w, w.aliceClient), true);
    assert.equal(w.serverLayout.system.cards[id].boardId, "a");
    assert.deepEqual(w.serverLayout.system.cards[id].sizing,
      { mode: "manual", width: 240, minHeight: 140 });
    assert.deepEqual(w.serverLayout.system.cards[id].autoSizeOrigin, { x: 220, y: 100 });

    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    assert.equal(await w.startWrite(w.aliceClient, {
      type: "setCardSizing", noteId: id,
      sizing: { mode: "manual", width: 320, minHeight: 220 },
      autoSizeOrigin: { x: 5000, y: 100 }
    }), false);
    assert.deepEqual(w.serverLayout.system.cards[id].sizing,
      { mode: "manual", width: 240, minHeight: 140 });
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, false);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("moveCards validates the whole batch, refuses stale or locked members, and creates no partial history", async () => {
  const a = "MotionCard000001";
  const b = "MotionCard000002";
  const w = await setupWorld({ cards: { [a]: card(100, 100), [b]: card(400, 100) } });
  const edit = await import("../scripts/edit-session.mjs");
  let held = null;
  try {
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    assert.equal(await w.startWrite(w.aliceClient, {
      type: "moveCards",
      moves: [{ noteId: a, x: 150, y: 100 }, { noteId: b, x: 5000, y: 100 }]
    }), false, "one invalid destination refuses the whole group");
    assert.equal(w.serverLayout.system.cards[a].x, 100);
    assert.equal(w.serverLayout.system.cards[b].x, 400);
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, false);

    // Bob commits a change to one member while Alice's local cache remains stale.
    assert.equal(await w.startWrite(w.bobClient, {
      type: "moveCard", noteId: b, x: 450, y: 100
    }), true);
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    const systemWritesBefore = w.aliceClient.layoutWrites
      .filter(changes => systemKeys(changes).length).length;
    assert.equal(await w.startWrite(w.aliceClient, {
      type: "moveCards",
      moves: [{ noteId: a, x: 150, y: 100 }, { noteId: b, x: 500, y: 100 }]
    }), false);
    assert.equal(w.serverLayout.system.cards[a].x, 100, "no partial member write");
    assert.equal(w.serverLayout.system.cards[b].x, 450);
    assert.equal(w.aliceClient.layoutWrites
      .filter(changes => systemKeys(changes).length).length, systemWritesBefore);
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, false);
    assert.deepEqual(Object.keys(w.reservations()), []);

    // A lock granted while the reservation is being published refuses the batch before commit.
    w.syncClient(w.aliceClient);
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      if (isPublish(changes)) {
        held = edit.grantLease({ noteId: b, userId: w.bob.id, clientSessionId: "motion-lock" });
      }
      return result;
    };
    assert.equal(await w.startWrite(w.aliceClient, {
      type: "moveCards",
      moves: [{ noteId: a, x: 150, y: 100 }, { noteId: b, x: 500, y: 100 }]
    }), false);
    assert.ok(held?.lease);
    assert.equal(w.serverLayout.system.cards[a].x, 100);
    assert.equal(w.serverLayout.system.cards[b].x, 450);
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, false);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    if (held?.lease) edit.releaseLease(held.lease);
    w.restore();
  }
});

test("canceled commit leaves no history or member change and releases only its own key", async () => {
  const id = "MotionCard000001";
  const w = await setupWorld({ cards: { [id]: card(100, 100) } });
  try {
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (systemKeys(changes).length) return null;
      return write();
    };
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    assert.equal(await w.startWrite(w.aliceClient, {
      type: "layoutMotion",
      motions: [motionCard(id, { x: 100, y: 100, origin: { x: 220, y: 100 } },
        { x: 300, y: 100 })]
    }), false);
    assert.equal(w.serverLayout.system.cards[id].x, 100);
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, false);
    assert.deepEqual(Object.keys(w.reservations()), []);
    const flagPaths = w.aliceClient.layoutWrites.flatMap(changes =>
      Object.keys(changes).filter(key => key.startsWith("flags.")));
    assert.ok(flagPaths.length > 0);
    for (const path of flagPaths) {
      assert.match(path,
        new RegExp(`^flags\\.${MODULE_ID}\\.${BOARD_GEOMETRY_RESERVATIONS_KEY}\\.(?:-=)?[A-Za-z0-9_-]{1,64}$`));
    }
  } finally {
    w.restore();
  }
});

test("guard helper expiry and stale release remove only the own key and preserve foreign claims", async () => {
  const a = "MotionCard000001";
  const b = "MotionCard000002";
  const w = await setupWorld({ cards: { [a]: card(100, 100), [b]: card(400, 100) } });
  try {
    const expired = await commitGuardedMembership({
      shared: w.aliceClient.shared, layout: w.aliceClient.layout,
      actorId: w.alice.id, members: [{ kind: "cards", id: a }], boardIds: ["a"],
      validate: async () => {
        w.clock.now += BOARD_GEOMETRY_TTL_MS + 1;
        return { ok: true, changes: { [`system.cards.${a}.x`]: 300 } };
      }
    });
    assert.equal(expired.ok, false);
    assert.equal(expired.reason, "expired");
    assert.equal(w.serverLayout.system.cards[a].x, 100);
    assert.deepEqual(Object.keys(w.reservations()), []);

    const foreign = {
      kind: BOARD_RESERVATION_MEMBERSHIP,
      by: w.bob.id, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS,
      members: [{ kind: "cards", id: b }]
    };
    w.serverLayout.flags = {
      [MODULE_ID]: { [BOARD_GEOMETRY_RESERVATIONS_KEY]: { ForeignMember01: foreign } }
    };
    w.syncClients();
    const base = captureMembershipBase(w.aliceClient.layout.system,
      [{ kind: "cards", id: a }], ["a"]);
    await w.serverLayout.update({ [`system.cards.${a}.x`]: 111 });
    let validated = false;
    const stale = await commitGuardedMembership({
      shared: w.aliceClient.shared, layout: w.aliceClient.layout,
      actorId: w.alice.id, members: [{ kind: "cards", id: a }], boardIds: ["a"],
      base,
      validate: async () => { validated = true; return { ok: true, changes: {} }; }
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, "stale");
    assert.equal(validated, false, "a stale base refuses before intended-placement validation");
    assert.equal(w.serverLayout.system.cards[a].x, 111);
    assert.deepEqual(w.reservations(), { ForeignMember01: foreign },
      "the foreign disjoint claim is untouched while the stale own key is released");
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, false);
  } finally {
    w.restore();
  }
});

test("invalid motion inputs refuse before writes or history", async () => {
  const id = "MotionCard000001";
  const w = await setupWorld({ cards: { [id]: card(100, 100) } });
  try {
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    const writesBefore = w.aliceClient.layoutWrites.length;
    for (const message of [
      { type: "moveCard", noteId: id, x: NaN, y: 100 },
      { type: "moveCard", noteId: "missing0000000001", x: 100, y: 100 },
      { type: "moveCards", moves: [] },
      { type: "moveCards", moves: [{ noteId: id, x: 120, y: 100 }, { noteId: id, x: 140, y: 100 }] },
      { type: "layoutMotion", motions: [] },
      { type: "layoutMotion", motions: [{ kind: "cards", id, x: 120, y: 100,
        expected: { x: 999, y: 100, boardId: "a", origin: { x: 220, y: 100 } } }] },
      { type: "setCardSizing", noteId: id, sizing: { mode: "manual", width: 1, minHeight: 200 } },
      { type: "setCardSizing", noteId: id, sizing: { mode: "manual", width: 300, minHeight: 200 }, extra: true }
    ]) {
      assert.equal(await w.startWrite(w.aliceClient, message), false, JSON.stringify(message));
    }
    assert.equal(w.aliceClient.layoutWrites.length, writesBefore, "invalid inputs write nothing");
    assert.equal(w.serverLayout.system.cards[id].x, 100);
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, false);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("membership history replay refuses a live geometry reservation and stays available", async () => {
  const id = "MotionCard000001";
  const w = await setupWorld({ cards: { [id]: card(100, 100) } });
  try {
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    assert.equal(await w.startWrite(w.aliceClient, {
      type: "moveCard", noteId: id, x: 300, y: 100
    }), true);
    const geometry = {
      kind: "geometry", by: w.bob.id, at: w.clock.now,
      expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    w.serverLayout.flags = {
      [MODULE_ID]: { [BOARD_GEOMETRY_RESERVATIONS_KEY]: { GeometryBlock01: geometry } }
    };
    w.syncClients();
    const notices = [];
    assert.equal(await undo(w, w.aliceClient, notices), false);
    assert.equal(w.serverLayout.system.cards[id].x, 300);
    assert.deepEqual(w.reservations(), { GeometryBlock01: geometry });
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, true);
    assert.ok(notices.length > 0);
  } finally {
    w.restore();
  }
});

test("member history undo retry after an unverified write consumes no duplicate mutation", async () => {
  const id = "MotionCard000001";
  const w = await setupWorld({ cards: { [id]: card(100, 100) } });
  try {
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    assert.equal(await w.startWrite(w.aliceClient, {
      type: "moveCard", noteId: id, x: 1500, y: 100
    }), true);
    assert.equal(w.serverLayout.system.cards[id].boardId, "b");
    let failVerification = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      if (changes[`system.cards.${id}.boardId`] === "a") failVerification = true;
      return result;
    };
    w.setDatabaseHook(idRead => {
      if (failVerification && idRead === w.serverLayout.id) {
        failVerification = false;
        throw new Error("verification read failed");
      }
      return undefined;
    });
    const notices = [];
    const before = w.aliceClient.layoutWrites
      .filter(changes => systemKeys(changes).length).length;
    assert.equal(await undo(w, w.aliceClient, notices), false);
    assert.equal(w.serverLayout.system.cards[id].boardId, "a",
      "the narrow undo write landed but verification failed");
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, true, "unverified history stays available");
    assert.ok(notices.some(message => /could not be restored/.test(message)));
    const afterFailure = w.aliceClient.layoutWrites
      .filter(changes => systemKeys(changes).length).length;
    assert.equal(afterFailure, before + 1);

    assert.equal(await undo(w, w.aliceClient, notices), true);
    assert.equal(w.serverLayout.system.cards[id].x, 100);
    assert.equal(w.serverLayout.system.cards[id].boardId, "a");
    assert.equal(w.aliceClient.layoutWrites
      .filter(changes => systemKeys(changes).length).length, afterFailure,
    "retry performs no duplicate member write");
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canUndo, false);
    assert.equal(directHistoryState({
      userId: w.alice.id, shared: w.aliceClient.shared
    }).canRedo, true);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});
