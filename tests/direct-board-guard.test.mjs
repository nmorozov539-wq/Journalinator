import { test } from "node:test";
import assert from "node:assert/strict";
import {
  installFoundry, makeContainers, makeUser, JournalEntryPage, FakePage
} from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from "../scripts/store/write-mode.mjs";
import {
  BOARD_GEOMETRY_RESERVATIONS_KEY, BOARD_GEOMETRY_TTL_MS, BOARD_GEOMETRY_MAX_ATTEMPTS,
  BOARD_GEOMETRY_HOLD_SETTLE_MS, BOARD_GEOMETRY_RETRY_DELAYS_MS,
  BOARD_GEOMETRY_RETRY_JITTER_MS, boardGeometryRetryDelay
} from "../scripts/socket/direct-board-guard.mjs";
import { boardsOverlap } from "../scripts/visual-boards.mjs";
import { clearDirectHistory, directHistoryState, replayDirectHistory } from "../scripts/direct-history.mjs";

let socket = null;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const turn = () => new Promise(resolve => setImmediate(resolve));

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

async function setupWorld({ boards = {} } = {}) {
  const gm = makeUser("GuardGM000000001", { isGM: true, name: "GM" });
  const alice = makeUser("GuardAlice000001", { name: "Alice" });
  const bob = makeUser("GuardBob00000001", { name: "Bob" });
  const outsider = makeUser("GuardOutsider001", { role: 0, name: "Outsider" });
  const env = installFoundry({ user: gm, users: [gm, alice, bob, outsider] });
  const containers = await makeContainers(env, { boards });
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  assert.equal((await reconcileDirectPermissions()).ok, true);
  gm.active = false;
  if (!socket) socket = await import("../scripts/socket.mjs");
  const serverLayout = containers.shared.pages.get(containers.ids.layoutPage);
  const clock = { now: 1_700_000_000_000 };
  game.time = { get serverTime() { return clock.now; } };
  const clients = new Map();
  const originalJournal = game.journal;
  game.journal = {
    get(id) {
      if (id === containers.ids.shared) {
        return clients.get(game.user?.id)?.shared ?? containers.shared;
      }
      return originalJournal.get(id);
    }
  };
  let databaseHook = null;
  const originalDatabase = JournalEntryPage.database;
  JournalEntryPage.database = {
    async get(_DocumentClass, { query } = {}) {
      const id = query?._id;
      if (databaseHook) {
        const result = await databaseHook(id);
        if (result !== undefined) return result;
      }
      const page = serverLayout.id === id
        ? serverLayout
        : containers.shared.pages.get(id) ?? null;
      return page ? [detachedSnapshot(page)] : [];
    }
  };

  function makeClient(user) {
    const layout = new FakePage({
      _id: serverLayout.id,
      name: serverLayout.name,
      type: serverLayout.type,
      ownership: structuredClone(serverLayout.ownership ?? {}),
      system: structuredClone(serverLayout.system ?? {}),
      flags: structuredClone(serverLayout.flags ?? {})
    }, null);
    const localUpdate = layout.update.bind(layout);
    const shared = {
      id: containers.shared.id,
      name: containers.shared.name,
      flags: structuredClone(containers.shared.flags ?? {}),
      ownership: structuredClone(containers.shared.ownership ?? {}),
      pages: new Map([[layout.id, layout]])
    };
    const client = {
      user,
      shared,
      layout,
      writes: [],
      onWrite: null,
      sync() {
        layout.system = structuredClone(serverLayout.system ?? {});
        layout.flags = structuredClone(serverLayout.flags ?? {});
        layout.ownership = structuredClone(serverLayout.ownership ?? {});
      }
    };
    layout.update = async function update(changes) {
      client.writes.push(structuredClone(changes));
      if (client.onWrite) return client.onWrite(changes, { localUpdate });
      const result = await serverLayout.update(changes);
      await localUpdate(changes);
      return result === null || result === false ? result : layout;
    };
    return client;
  }

  const aliceClient = makeClient(alice);
  const bobClient = makeClient(bob);
  const outsiderClient = makeClient(outsider);
  clients.set(alice.id, aliceClient);
  clients.set(bob.id, bobClient);
  clients.set(outsider.id, outsiderClient);

  const boardsOnServer = () => serverLayout.system.subBoards ?? {};
  const reservations = () => serverLayout.flags?.[MODULE_ID]?.[BOARD_GEOMETRY_RESERVATIONS_KEY] ?? {};
  const syncClients = () => {
    for (const client of clients.values()) client.sync();
  };
  const setDatabaseHook = hook => { databaseHook = hook; };
  const restore = () => {
    if (originalDatabase === undefined) delete JournalEntryPage.database;
    else JournalEntryPage.database = originalDatabase;
  };

  return {
    env, gm, alice, bob, outsider,
    containers, serverLayout, clock,
    aliceClient, bobClient, outsiderClient,
    boardsOnServer, reservations, syncClients, setDatabaseHook, restore
  };
}

function startWrite(client, message) {
  game.user = client.user;
  return socket.requestWrite(message);
}

function boardMessage(action) {
  return { type: "visualBoard", ...action };
}

async function waitFor(predicate) {
  for (let index = 0; index < 5000; index += 1) {
    if (predicate()) return;
    await turn();
  }
  throw new Error("condition was not reached");
}

function assertNoReservations(w) {
  assert.deepEqual(Object.keys(w.reservations()), []);
}

function assertNarrowFlagWrites(client) {
  const flagKey = new RegExp(
    `^flags\\.${MODULE_ID}\\.${BOARD_GEOMETRY_RESERVATIONS_KEY}\\.(?:-=)?[A-Za-z0-9_-]{1,64}$`
  );
  for (const changes of client.writes) {
    for (const key of Object.keys(changes)) {
      if (key.startsWith("flags.")) {
        assert.match(key, flagKey, `narrow flag path: ${key}`);
        assert.notEqual(key, `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}`);
        assert.ok(!key.endsWith(".-="), "never deletes the whole reservation map");
      } else {
        assert.ok(key.startsWith("system."), `only geometry/system or flag keys: ${key}`);
      }
    }
  }
}

function assertNoOverlap(boards) {
  const list = Object.entries(boards);
  for (let left = 0; left < list.length; left += 1) {
    for (let right = left + 1; right < list.length; right += 1) {
      assert.equal(boardsOverlap(list[left][1], list[right][1]), false,
        `${list[left][0]} and ${list[right][0]} must not overlap`);
    }
  }
}

function historyState(client, userId) {
  return directHistoryState({ userId, shared: client.shared });
}

const emptyRect = (x = 0, y = 0, name = "Board") => ({
  x, y, width: 1200, height: 900, name
});

test("two independent stale clients cannot create overlapping boards", async () => {
  const w = await setupWorld();
  try {
    const rect = emptyRect();
    const first = await startWrite(w.aliceClient, {
      type: "visualBoard", action: "create", id: "a", board: rect
    });
    assert.equal(first, true);
    // Bob's cache never saw Alice's board. His own fresh-state check must still reject.
    const second = await startWrite(w.bobClient, {
      type: "visualBoard", action: "create", id: "b", board: rect
    });
    assert.equal(second, false);
    assert.deepEqual(Object.keys(w.boardsOnServer()), ["a"]);
    assert.equal(w.bobClient.layout.system.subBoards.b, undefined);
    assertNoReservations(w);
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, true);
    assert.equal(historyState(w.bobClient, w.bob.id).canUndo, false);
    assert.equal(w.env.socketLog.length, 0, "no GM relay message was emitted");
    assertNarrowFlagWrites(w.aliceClient);
    assertNarrowFlagWrites(w.bobClient);
  } finally {
    w.restore();
  }
});

test("reverse create order and simultaneous overlapping creates never commit both", async () => {
  const reverse = await setupWorld();
  try {
    const rect = emptyRect();
    assert.equal(await startWrite(reverse.bobClient, boardMessage({
      action: "create", id: "b", board: rect
    })), true);
    assert.equal(await startWrite(reverse.aliceClient, boardMessage({
      action: "create", id: "a", board: rect
    })), false);
    assert.deepEqual(Object.keys(reverse.boardsOnServer()), ["b"]);
    assertNoReservations(reverse);
    assert.equal(historyState(reverse.aliceClient, reverse.alice.id).canUndo, false);
    assert.equal(historyState(reverse.bobClient, reverse.bob.id).canUndo, true);
  } finally {
    reverse.restore();
  }

  const simultaneous = await setupWorld();
  try {
    const rect = emptyRect();
    const gates = { alice: deferred(), bob: deferred() };
    for (const [name, client] of [
      ["alice", simultaneous.aliceClient], ["bob", simultaneous.bobClient]
    ]) {
      let first = true;
      client.onWrite = async (changes, { localUpdate }) => {
        const resultPromise = simultaneous.serverLayout.update(changes);
        if (first) {
          first = false;
          await gates[name].promise;
        }
        const result = await resultPromise;
        await localUpdate(changes);
        return result === null || result === false ? result : client.layout;
      };
    }
    const pendingAlice = startWrite(simultaneous.aliceClient, boardMessage({
      action: "create", id: "a", board: rect
    }));
    const pendingBob = startWrite(simultaneous.bobClient, boardMessage({
      action: "create", id: "b", board: rect
    }));
    await waitFor(() =>
      simultaneous.aliceClient.writes.length === 1 && simultaneous.bobClient.writes.length === 1);
    assert.equal(Object.keys(simultaneous.reservations()).length, 2,
      "both operations published their own reservation before entering");
    game.user = simultaneous.alice;
    gates.alice.resolve();
    game.user = simultaneous.bob;
    gates.bob.resolve();
    const [aliceResult, bobResult] = await Promise.all([pendingAlice, pendingBob]);
    assert.equal(aliceResult && bobResult, false, "both overlapping creates cannot succeed");
    const boards = simultaneous.boardsOnServer();
    assert.ok(Object.keys(boards).length <= 1);
    assertNoOverlap(boards);
    assertNoReservations(simultaneous);
    assert.equal(historyState(simultaneous.aliceClient, simultaneous.alice.id).canUndo, aliceResult);
    assert.equal(historyState(simultaneous.bobClient, simultaneous.bob.id).canUndo, bobResult);
    assertNarrowFlagWrites(simultaneous.aliceClient);
    assertNarrowFlagWrites(simultaneous.bobClient);
  } finally {
    simultaneous.restore();
  }
});

test("retry delay schedule leaves a bounded window for real publish and read latency", () => {
  assert.equal(boardGeometryRetryDelay(0, 0), BOARD_GEOMETRY_RETRY_DELAYS_MS[0]);
  assert.equal(boardGeometryRetryDelay(1, 0), BOARD_GEOMETRY_RETRY_DELAYS_MS[1]);
  assert.equal(boardGeometryRetryDelay(2, 0), BOARD_GEOMETRY_RETRY_DELAYS_MS[2]);
  assert.equal(boardGeometryRetryDelay(99, 0),
    BOARD_GEOMETRY_RETRY_DELAYS_MS[BOARD_GEOMETRY_RETRY_DELAYS_MS.length - 1]);
  assert.equal(boardGeometryRetryDelay(0, -5), BOARD_GEOMETRY_RETRY_DELAYS_MS[0]);
  assert.equal(boardGeometryRetryDelay(0, 999),
    BOARD_GEOMETRY_RETRY_DELAYS_MS[0] + BOARD_GEOMETRY_RETRY_JITTER_MS);
  const totalWait = BOARD_GEOMETRY_RETRY_DELAYS_MS.slice(0, BOARD_GEOMETRY_MAX_ATTEMPTS - 1)
    .reduce((sum, delay) => sum + delay, 0);
  assert.ok(totalWait >= 5000, "preflight retries do not exhaust in 150ms");
  assert.ok(BOARD_GEOMETRY_TTL_MS >= 12000);
  assert.ok(BOARD_GEOMETRY_HOLD_SETTLE_MS < BOARD_GEOMETRY_TTL_MS);
});

test("simultaneous nonoverlapping creates make useful progress after contention", async () => {
  const w = await setupWorld();
  try {
    const publishPrefix = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`;
    const isPublish = changes => Object.keys(changes).some(key =>
      key.startsWith(publishPrefix) && !key.includes(".-="));
    const gates = { alice: deferred(), bob: deferred() };
    for (const [name, client] of [
      ["alice", w.aliceClient], ["bob", w.bobClient]
    ]) {
      let first = true;
      client.onWrite = async (changes, { localUpdate }) => {
        const resultPromise = w.serverLayout.update(changes);
        if (first) {
          first = false;
          await gates[name].promise;
        }
        const result = await resultPromise;
        await localUpdate(changes);
        if (isPublish(changes)) await new Promise(resolve => setTimeout(resolve, 0));
        return result === null || result === false ? result : client.layout;
      };
    }
    // Model a fresh snapshot captured at request time whose response arrives a network tick later.
    w.setDatabaseHook(id => {
      if (id !== w.serverLayout.id) return undefined;
      const snapshot = detachedSnapshot(w.serverLayout);
      return new Promise(resolve => setTimeout(() => resolve([snapshot]), 0));
    });
    const pendingAlice = startWrite(w.aliceClient, boardMessage({
      action: "create", id: "a", board: emptyRect(0, 0, "A")
    }));
    const pendingBob = startWrite(w.bobClient, boardMessage({
      action: "create", id: "b", board: emptyRect(1400, 0, "B")
    }));
    await waitFor(() =>
      w.aliceClient.writes.length === 1 && w.bobClient.writes.length === 1);
    game.user = w.alice;
    gates.alice.resolve();
    game.user = w.bob;
    gates.bob.resolve();
    const publishKeys = client => client.writes.flatMap(changes =>
      Object.keys(changes).filter(key =>
        key.startsWith(publishPrefix) && !key.includes(".-=")));
    const initialAliceKey = publishKeys(w.aliceClient)[0];
    const initialBobKey = publishKeys(w.bobClient)[0];
    const [aliceResult, bobResult] = await Promise.all([pendingAlice, pendingBob]);
    assert.equal(aliceResult, true, "Alice's nonoverlapping create progresses");
    assert.equal(bobResult, true, "Bob's nonoverlapping create progresses");
    assert.deepEqual(Object.keys(w.boardsOnServer()).sort(), ["a", "b"]);
    assertNoOverlap(w.boardsOnServer());
    assertNoReservations(w);
    const lowerKey = [initialAliceKey, initialBobKey].sort()[0];
    const lowerClient = initialAliceKey === lowerKey ? w.aliceClient : w.bobClient;
    const otherClient = lowerClient === w.aliceClient ? w.bobClient : w.aliceClient;
    assert.equal(publishKeys(lowerClient).length, 1,
      "only the lowest key retains and enters without republishing");
    assert.equal(publishKeys(otherClient).length, 2,
      "the non-lowest contender withdraws and retries with preflight");
  } finally {
    w.restore();
  }
});

test("slow simultaneous nonoverlapping creates progress while a pending claim is retained", async () => {
  const w = await setupWorld();
  try {
    const latency = 150;
    const delayed = () => new Promise(resolve => setTimeout(resolve, latency));
    for (const client of [w.aliceClient, w.bobClient]) {
      client.onWrite = async function onWrite(changes, { localUpdate }) {
        const result = await w.serverLayout.update(changes);
        await localUpdate(changes);
        await delayed();
        return result === null || result === false ? result : client.layout;
      };
    }
    w.setDatabaseHook(id => {
      if (id !== w.serverLayout.id) return undefined;
      const snapshot = detachedSnapshot(w.serverLayout);
      return new Promise(resolve => setTimeout(() => resolve([snapshot]), latency));
    });
    const pendingAlice = startWrite(w.aliceClient, boardMessage({
      action: "create", id: "a", board: emptyRect(0, 0, "A")
    }));
    const pendingBob = startWrite(w.bobClient, boardMessage({
      action: "create", id: "b", board: emptyRect(1400, 0, "B")
    }));
    const [aliceResult, bobResult] = await Promise.all([pendingAlice, pendingBob]);
    assert.equal(aliceResult, true, "Alice's nonoverlapping create progresses");
    assert.equal(bobResult, true, "Bob's nonoverlapping create progresses");
    assert.deepEqual(Object.keys(w.boardsOnServer()).sort(), ["a", "b"]);
    assertNoOverlap(w.boardsOnServer());
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("two board moves to the same space cannot both commit and stale retry refuses", async () => {
  const w = await setupWorld({
    boards: {
      a: { ...emptyRect(0, 0, "A"), createdBy: "GuardAlice000001" },
      b: { ...emptyRect(3000, 0, "B"), createdBy: "GuardAlice000001" }
    }
  });
  try {
    const holdAlice = deferred();
    let writes = 0;
    w.aliceClient.onWrite = async (changes, { localUpdate }) => {
      writes += 1;
      if (writes === 2) await holdAlice.promise;
      const result = await w.serverLayout.update(changes);
      await localUpdate(changes);
      return result === null || result === false ? result : w.aliceClient.layout;
    };
    const pendingAlice = startWrite(w.aliceClient, boardMessage({
      action: "move", id: "a", dx: 1500, dy: 0
    }));
    await waitFor(() => w.aliceClient.writes.length === 2);
    const pendingBob = startWrite(w.bobClient, boardMessage({
      action: "move", id: "b", dx: -1500, dy: 0
    }));
    await waitFor(() => w.bobClient.writes.length >= 1);
    assert.ok(Object.keys(w.reservations()).length >= 1, "Alice's reservation is live");
    game.user = w.alice;
    holdAlice.resolve();
    assert.equal(await pendingAlice, true);
    assert.equal(await pendingBob, false);
    const boards = w.boardsOnServer();
    assert.equal(boards.a.x, 1500);
    assert.equal(boards.b.x, 3000);
    assertNoOverlap(boards);
    assertNoReservations(w);
    assert.equal(historyState(w.bobClient, w.bob.id).canUndo, false);
    assertNarrowFlagWrites(w.aliceClient);
    assertNarrowFlagWrites(w.bobClient);
  } finally {
    w.restore();
  }
});

test("delete versus board motion cannot corrupt or remove a peer-moved board", async () => {
  const deleted = await setupWorld({
    boards: { a: { ...emptyRect(0, 0, "A"), createdBy: "GuardAlice000001" } }
  });
  try {
    assert.equal(await startWrite(deleted.aliceClient, boardMessage({
      action: "delete", id: "a"
    })), true);
    assert.equal(await startWrite(deleted.bobClient, boardMessage({
      action: "move", id: "a", dx: 200, dy: 0
    })), false, "a stale move does not recreate or move the deleted board");
    assert.deepEqual(deleted.boardsOnServer(), {});
    assertNoReservations(deleted);
  } finally {
    deleted.restore();
  }

  const moved = await setupWorld({
    boards: { a: { ...emptyRect(0, 0, "A"), createdBy: "GuardAlice000001" } }
  });
  try {
    assert.equal(await startWrite(moved.bobClient, boardMessage({
      action: "move", id: "a", dx: 200, dy: 0
    })), true);
    assert.equal(await startWrite(moved.aliceClient, boardMessage({
      action: "delete", id: "a"
    })), false, "a stale delete must not remove a board the peer moved");
    assert.equal(moved.boardsOnServer().a.x, 200);
    assertNoReservations(moved);
    assert.equal(historyState(moved.aliceClient, moved.alice.id).canUndo, false);
    assert.equal(historyState(moved.bobClient, moved.bob.id).canUndo, true);
  } finally {
    moved.restore();
  }
});

test("stale peer cache refuses a stale move without recomputing another gesture", async () => {
  const w = await setupWorld({
    boards: { a: { ...emptyRect(0, 0, "A"), createdBy: "GuardAlice000001" } }
  });
  try {
    const holdAlice = deferred();
    let writes = 0;
    w.aliceClient.onWrite = async (changes, { localUpdate }) => {
      writes += 1;
      if (writes === 2) await holdAlice.promise;
      const result = await w.serverLayout.update(changes);
      await localUpdate(changes);
      return result === null || result === false ? result : w.aliceClient.layout;
    };
    const pendingAlice = startWrite(w.aliceClient, boardMessage({
      action: "move", id: "a", dx: 100, dy: 0
    }));
    await waitFor(() => w.aliceClient.writes.length === 2);
    const pendingBob = startWrite(w.bobClient, boardMessage({
      action: "move", id: "a", dx: 200, dy: 0
    }));
    await waitFor(() => w.bobClient.writes.length >= 1);
    game.user = w.alice;
    holdAlice.resolve();
    assert.equal(await pendingAlice, true);
    assert.equal(await pendingBob, false);
    assert.equal(w.boardsOnServer().a.x, 100, "Bob never recomputed from the new position");
    assert.equal(historyState(w.bobClient, w.bob.id).canUndo, false);
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("nonoverlapping creates retry after conflict and both persist", async () => {
  const w = await setupWorld();
  try {
    const holdAlice = deferred();
    let writes = 0;
    w.aliceClient.onWrite = async (changes, { localUpdate }) => {
      writes += 1;
      if (writes === 2) await holdAlice.promise;
      const result = await w.serverLayout.update(changes);
      await localUpdate(changes);
      return result === null || result === false ? result : w.aliceClient.layout;
    };
    const pendingAlice = startWrite(w.aliceClient, boardMessage({
      action: "create", id: "a", board: emptyRect(0, 0, "A")
    }));
    await waitFor(() => w.aliceClient.writes.length === 2);
    const pendingBob = startWrite(w.bobClient, boardMessage({
      action: "create", id: "b", board: emptyRect(2000, 0, "B")
    }));
    await waitFor(() => w.bobClient.writes.length >= 1);
    game.user = w.alice;
    holdAlice.resolve();
    assert.equal(await pendingAlice, true);
    assert.equal(await pendingBob, true, "Bob's create succeeds after Alice releases");
    const boards = w.boardsOnServer();
    assert.deepEqual(Object.keys(boards).sort(), ["a", "b"]);
    assertNoOverlap(boards);
    assertNoReservations(w);
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, true);
    assert.equal(historyState(w.bobClient, w.bob.id).canUndo, true);
    const bobPublished = w.bobClient.writes.flatMap(changes =>
      Object.keys(changes).filter(key =>
        key.startsWith("flags.") && !key.includes(".-=")));
    assert.equal(new Set(bobPublished).size, bobPublished.length,
      "each published claim used a unique key");
    assert.ok(bobPublished.length >= 1 && bobPublished.length <= 2);
    assertNarrowFlagWrites(w.aliceClient);
    assertNarrowFlagWrites(w.bobClient);
  } finally {
    w.restore();
  }
});

test("cancellation and lost acknowledgements release the own key without phantom history", async () => {
  const w = await setupWorld();
  try {
    const normalWrite = async (client, changes, localUpdate) => {
      const result = await w.serverLayout.update(changes);
      await localUpdate(changes);
      return result === null || result === false ? result : client.layout;
    };

    // Canceled geometry update: no geometry landed, release removes our own flag.
    let writes = 0;
    w.aliceClient.onWrite = async (changes, { localUpdate }) => {
      writes += 1;
      if (writes === 2) return null;
      return normalWrite(w.aliceClient, changes, localUpdate);
    };
    assert.equal(await startWrite(w.aliceClient, boardMessage({
      action: "create", id: "c", board: emptyRect(0, 0, "C")
    })), false);
    assert.equal(w.boardsOnServer().c, undefined);
    assertNoReservations(w);
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, false);
    w.aliceClient.onWrite = null;

    // Lost acknowledgement after geometry landed but before the flag removal landed.
    writes = 0;
    w.aliceClient.onWrite = async (changes, { localUpdate }) => {
      writes += 1;
      if (writes === 2) {
        const geometry = Object.fromEntries(
          Object.entries(changes).filter(([key]) => key.startsWith("system."))
        );
        await w.serverLayout.update(geometry);
        await localUpdate(geometry);
        return null;
      }
      return normalWrite(w.aliceClient, changes, localUpdate);
    };
    assert.equal(await startWrite(w.aliceClient, boardMessage({
      action: "create", id: "d", board: emptyRect(3000, 0, "D")
    })), false);
    assert.ok(w.boardsOnServer().d, "geometry landed but was not confirmed to the caller");
    assertNoReservations(w);
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, false,
      "an unconfirmed write never creates a phantom undo step");
    w.aliceClient.onWrite = null;

    // Lost acknowledgement as a rejection after the combined write landed.
    writes = 0;
    w.bobClient.onWrite = async (changes, { localUpdate }) => {
      writes += 1;
      if (writes === 2) {
        await normalWrite(w.bobClient, changes, localUpdate);
        throw new Error("ack lost");
      }
      return normalWrite(w.bobClient, changes, localUpdate);
    };
    await assert.rejects(startWrite(w.bobClient, boardMessage({
      action: "create", id: "e", board: emptyRect(6000, 0, "E")
    })), /ack lost/);
    assert.ok(w.boardsOnServer().e);
    assertNoReservations(w);
    assert.equal(historyState(w.bobClient, w.bob.id).canUndo, false);
    w.bobClient.onWrite = null;

    // Lost acknowledgement on the reservation publish itself: never enter, release own key.
    writes = 0;
    w.aliceClient.onWrite = async (changes, { localUpdate }) => {
      writes += 1;
      if (writes === 1) {
        await w.serverLayout.update(changes);
        return null;
      }
      return normalWrite(w.aliceClient, changes, localUpdate);
    };
    assert.equal(await startWrite(w.aliceClient, boardMessage({
      action: "create", id: "f", board: emptyRect(9000, 0, "F")
    })), false);
    assert.equal(w.boardsOnServer().f, undefined);
    assertNoReservations(w);
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, false);
    assertNarrowFlagWrites(w.aliceClient);
    assertNarrowFlagWrites(w.bobClient);
  } finally {
    w.restore();
  }
});

test("a crashed reservation expires, is safely cleaned, and its stale contender aborts", async () => {
  const w = await setupWorld();
  try {
    const publishGate = deferred();
    let first = true;
    w.aliceClient.onWrite = async (changes, { localUpdate }) => {
      const result = await w.serverLayout.update(changes);
      if (first) {
        first = false;
        await publishGate.promise;
      }
      await localUpdate(changes);
      return result === null || result === false ? result : w.aliceClient.layout;
    };
    const pendingAlice = startWrite(w.aliceClient, boardMessage({
      action: "create", id: "a", board: emptyRect(0, 0, "A")
    }));
    await waitFor(() => w.aliceClient.writes.length === 1);
    const [stalledKey] = Object.keys(w.reservations());
    assert.ok(stalledKey, "Alice published a reservation before stalling");
    w.clock.now += BOARD_GEOMETRY_TTL_MS + 1;
    const pendingBob = startWrite(w.bobClient, boardMessage({
      action: "create", id: "b", board: emptyRect(0, 0, "B")
    }));
    assert.equal(await pendingBob, true, "the expired foreign key is ignored and cleaned");
    assert.deepEqual(Object.keys(w.boardsOnServer()), ["b"]);
    assertNoReservations(w);
    const cleanupPath = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.-=${stalledKey}`;
    assert.ok(w.bobClient.writes.some(changes =>
      Object.hasOwn(changes, cleanupPath) && changes[cleanupPath] === null));
    game.user = w.alice;
    publishGate.resolve();
    assert.equal(await pendingAlice, false, "the stale contender validates fresh state and aborts");
    assert.deepEqual(Object.keys(w.boardsOnServer()), ["b"]);
    assertNoReservations(w);
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, false);
    assert.equal(historyState(w.bobClient, w.bob.id).canUndo, true);
    assertNarrowFlagWrites(w.aliceClient);
    assertNarrowFlagWrites(w.bobClient);
  } finally {
    w.restore();
  }
});

test("malformed foreign flags block safely and are never edited", async () => {
  const w = await setupWorld();
  try {
    const malformed = {
      [MODULE_ID]: {
        clipboardReceipts: { keep: { id: "keep" } },
        boardGeometryReservations: {
          badRecord: "corrupt",
          farFuture: {
            by: w.bob.id, at: w.clock.now,
            expires: w.clock.now + BOARD_GEOMETRY_TTL_MS * 10
          },
          expiredValid: {
            by: w.bob.id, at: w.clock.now - 100, expires: w.clock.now - 50
          }
        }
      },
      otherNamespace: { keep: true }
    };
    w.serverLayout.flags = structuredClone(malformed);
    w.syncClients();
    assert.equal(await startWrite(w.aliceClient, boardMessage({
      action: "create", id: "a", board: emptyRect(0, 0, "A")
    })), false);
    assert.deepEqual(w.serverLayout.flags, malformed,
      "malformed records and unrelated flags are preserved exactly");
    assert.deepEqual(w.boardsOnServer(), {});
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, false);
    assertNarrowFlagWrites(w.aliceClient);

    const scalar = {
      [MODULE_ID]: {
        clipboardReceipts: { keep: { id: "keep" } },
        boardGeometryReservations: "corrupt"
      },
      otherNamespace: { keep: true }
    };
    w.serverLayout.flags = structuredClone(scalar);
    w.syncClients();
    w.aliceClient.writes.length = 0;
    assert.equal(await startWrite(w.aliceClient, boardMessage({
      action: "create", id: "b", board: emptyRect(2000, 0, "B")
    })), false);
    assert.equal(w.aliceClient.writes.length, 0, "a malformed local container refuses before writing");
    assert.deepEqual(w.serverLayout.flags, scalar);
    assert.deepEqual(w.boardsOnServer(), {});
  } finally {
    w.restore();
  }
});

test("expired cleanup and successful updates use only narrow exact flag paths", async () => {
  const w = await setupWorld();
  try {
    const expiredKey = "ExpiredForeign01";
    const unrelated = {
      clipboardReceipts: { keep: { id: "keep" } },
      otherModule: { keep: true }
    };
    w.serverLayout.flags = {
      [MODULE_ID]: {
        clipboardReceipts: structuredClone(unrelated.clipboardReceipts),
        boardGeometryReservations: {
          [expiredKey]: {
            by: w.bob.id, at: w.clock.now - BOARD_GEOMETRY_TTL_MS - 100,
            expires: w.clock.now - 100
          }
        }
      },
      otherNamespace: structuredClone(unrelated.otherModule)
    };
    w.syncClients();
    assert.equal(await startWrite(w.aliceClient, boardMessage({
      action: "create", id: "a", board: emptyRect(0, 0, "A")
    })), true);
    assertNoReservations(w);
    assert.deepEqual(w.serverLayout.flags[MODULE_ID].clipboardReceipts,
      unrelated.clipboardReceipts);
    assert.deepEqual(w.serverLayout.flags.otherNamespace, unrelated.otherModule);
    const cleanupPath = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.-=${expiredKey}`;
    assert.ok(w.aliceClient.writes.some(changes =>
      Object.hasOwn(changes, cleanupPath) && changes[cleanupPath] === null));
    assertNoOverlap(w.boardsOnServer());
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, true);
    assert.equal(w.env.socketLog.length, 0);
    assertNarrowFlagWrites(w.aliceClient);
  } finally {
    w.restore();
  }
});

test("an unresponsive lower-key holder is respected after retaining the pending claim", async () => {
  const w = await setupWorld();
  try {
    const publishPrefix = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`;
    const liveRecord = {
      by: w.bob.id, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    let foreignKey = null;
    const normalWrite = async (client, changes, localUpdate) => {
      const result = await w.serverLayout.update(changes);
      await localUpdate(changes);
      return result === null || result === false ? result : client.layout;
    };
    w.aliceClient.onWrite = async (changes, { localUpdate }) => {
      const result = await normalWrite(w.aliceClient, changes, localUpdate);
      const publishKey = Object.keys(changes).find(key =>
        key.startsWith(publishPrefix) && !key.includes(".-="));
      if (publishKey && !foreignKey) {
        const ownKey = publishKey.slice(publishPrefix.length);
        foreignKey = `${ownKey}zz`;
        await w.serverLayout.update({
          [`${publishPrefix}${foreignKey}`]: liveRecord
        });
        // Model Foundry applying the peer document update to local flags so the recheck sees
        // this still-live foreign claim instead of a stale absence.
        await localUpdate({ [`${publishPrefix}${foreignKey}`]: liveRecord });
      }
      return result;
    };
    let layoutReads = 0;
    w.setDatabaseHook(id => {
      if (id === w.serverLayout.id) layoutReads += 1;
      return undefined;
    });
    assert.equal(await startWrite(w.aliceClient, boardMessage({
      action: "create", id: "a", board: emptyRect(0, 0, "A")
    })), false);
    assert.ok(foreignKey);
    assert.deepEqual(w.reservations(), { [foreignKey]: liveRecord },
      "the unresponsive foreign holder is respected and untouched");
    assert.deepEqual(w.boardsOnServer(), {});
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, false);
    const ownPublished = w.aliceClient.writes.flatMap(changes =>
      Object.keys(changes).filter(key => !key.includes(".-=")));
    assert.equal(ownPublished.length, 1,
      "retry preflights see the live holder and do not publish another claim");
    assert.equal(w.aliceClient.writes.length, 2,
      "only the first attempt publishes and releases its own key");
    assert.equal(layoutReads, BOARD_GEOMETRY_MAX_ATTEMPTS + 1,
      "one retained re-read plus bounded preflight reads, no repeated flag writes");
    assert.ok(w.aliceClient.writes.every(changes =>
      !Object.keys(changes).some(key => key.includes(`.${foreignKey}`))));
    assertNarrowFlagWrites(w.aliceClient);
  } finally {
    w.restore();
  }
});

test("retained lowest claim re-reads the updated fresh layout after its peer releases", async () => {
  const w = await setupWorld();
  try {
    const publishPrefix = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`;
    const liveRecord = {
      by: w.bob.id, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    let foreignKey = null;
    const normalWrite = async (client, changes, localUpdate) => {
      const result = await w.serverLayout.update(changes);
      await localUpdate(changes);
      return result === null || result === false ? result : client.layout;
    };
    w.aliceClient.onWrite = async (changes, { localUpdate }) => {
      const result = await normalWrite(w.aliceClient, changes, localUpdate);
      const publishKey = Object.keys(changes).find(key =>
        key.startsWith(publishPrefix) && !key.includes(".-="));
      if (publishKey && !foreignKey) {
        const ownKey = publishKey.slice(publishPrefix.length);
        foreignKey = `${ownKey}zz`;
        await w.serverLayout.update({
          [`${publishPrefix}${foreignKey}`]: liveRecord
        });
      }
      return result;
    };
    let layoutReads = 0;
    w.setDatabaseHook(id => {
      if (id !== w.serverLayout.id) return undefined;
      layoutReads += 1;
      if (layoutReads === 2) {
        // The peer commits its board and releases its foreign claim during the retain window.
        void w.serverLayout.update({
          "system.subBoards.b.x": 0,
          "system.subBoards.b.y": 0,
          "system.subBoards.b.width": 1200,
          "system.subBoards.b.height": 900,
          "system.subBoards.b.name": "Peer",
          "system.subBoards.b.createdBy": w.bob.id,
          [`${publishPrefix}-=${foreignKey}`]: null
        });
      }
      return undefined;
    });
    assert.equal(await startWrite(w.aliceClient, boardMessage({
      action: "create", id: "a", board: emptyRect(0, 0, "A")
    })), false, "the updated fresh layout rejects overlap with the peer's committed board");
    assert.equal(layoutReads >= 2, true, "the retained claim performed a fresh re-read");
    assert.deepEqual(Object.keys(w.boardsOnServer()), ["b"]);
    assert.equal(w.boardsOnServer().b.x, 0);
    assertNoReservations(w);
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, false);
    assertNarrowFlagWrites(w.aliceClient);
  } finally {
    w.restore();
  }
});

test("retry preflight does not republish against an active holder", async () => {
  const w = await setupWorld();
  try {
    const publishGate = deferred();
    let first = true;
    w.aliceClient.onWrite = async (changes, { localUpdate }) => {
      const result = await w.serverLayout.update(changes);
      if (first) {
        first = false;
        await publishGate.promise;
      }
      await localUpdate(changes);
      return result === null || result === false ? result : w.aliceClient.layout;
    };
    const pendingAlice = startWrite(w.aliceClient, boardMessage({
      action: "create", id: "a", board: emptyRect(0, 0, "A")
    }));
    await waitFor(() => w.aliceClient.writes.length === 1);
    const [holderKey] = Object.keys(w.reservations());
    const pendingBob = startWrite(w.bobClient, boardMessage({
      action: "create", id: "b", board: emptyRect(1400, 0, "B")
    }));
    assert.equal(await pendingBob, false,
      "the contender safely refuses while the holder stays live");
    assert.equal(w.bobClient.writes.length, 2,
      "only the first conflicting attempt published and released its own key");
    assert.deepEqual(Object.keys(w.reservations()), [holderKey],
      "the active holder was not interrupted by another published retry claim");
    assert.equal(w.boardsOnServer().b, undefined);
    game.user = w.alice;
    publishGate.resolve();
    assert.equal(await pendingAlice, true, "the active holder still completes normally");
    assert.deepEqual(Object.keys(w.boardsOnServer()), ["a"]);
    assertNoReservations(w);
    assert.equal(await startWrite(w.bobClient, boardMessage({
      action: "create", id: "b", board: emptyRect(1400, 0, "B")
    })), true, "a later fresh retry makes progress after the holder releases");
    assert.deepEqual(Object.keys(w.boardsOnServer()).sort(), ["a", "b"]);
  } finally {
    w.restore();
  }
});

test("locks are revalidated after the reservation is published", async () => {
  const w = await setupWorld({
    boards: { a: { ...emptyRect(0, 0, "A"), createdBy: "GuardAlice000001" } }
  });
  const edit = await import("../scripts/edit-session.mjs");
  let held = null;
  try {
    w.serverLayout.system.cards = {
      n: { x: 100, y: 100, boardId: "a", autoSizeOrigin: { x: 220, y: 100 } }
    };
    w.syncClients();
    const publishGate = deferred();
    let first = true;
    w.aliceClient.onWrite = async (changes, { localUpdate }) => {
      const result = await w.serverLayout.update(changes);
      if (first) {
        first = false;
        await publishGate.promise;
      }
      await localUpdate(changes);
      return result === null || result === false ? result : w.aliceClient.layout;
    };
    const pending = startWrite(w.aliceClient, boardMessage({
      action: "move", id: "a", dx: 20, dy: 0
    }));
    await waitFor(() => w.aliceClient.writes.length === 1);
    held = edit.grantLease({ noteId: "n", userId: w.bob.id, clientSessionId: "guard-lock" });
    assert.ok(held.lease);
    game.user = w.alice;
    publishGate.resolve();
    assert.equal(await pending, false);
    assert.equal(w.boardsOnServer().a.x, 0);
    assert.equal(w.serverLayout.system.cards.n.x, 100);
    assertNoReservations(w);
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, false);
    assertNarrowFlagWrites(w.aliceClient);
  } finally {
    if (held?.lease) edit.releaseLease(held.lease);
    w.restore();
  }
});

test("expected direct permissions stay enforced and fallback live reads work", async () => {
  const w = await setupWorld();
  try {
    assert.equal(await startWrite(w.outsiderClient, boardMessage({
      action: "create", id: "a", board: emptyRect(0, 0, "A")
    })), false);
    assert.equal(w.outsiderClient.writes.length, 0);
    assert.deepEqual(w.boardsOnServer(), {});
    assertNoReservations(w);
    assert.equal(historyState(w.outsiderClient, w.outsider.id).canUndo, false);

    JournalEntryPage.database = undefined;
    assert.equal(await startWrite(w.aliceClient, boardMessage({
      action: "create", id: "a", board: emptyRect(0, 0, "A")
    })), true, "live embedded fallback works when database.get is absent");
    assert.ok(w.boardsOnServer().a);
    assertNoReservations(w);
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, true);
    assertNarrowFlagWrites(w.aliceClient);
  } finally {
    w.restore();
  }
});

test("peer reservation flag writes never create or consume local history steps", async () => {
  const w = await setupWorld();
  try {
    assert.equal(await startWrite(w.aliceClient, boardMessage({
      action: "create", id: "a", board: emptyRect(0, 0, "A")
    })), true);
    assert.equal(await startWrite(w.bobClient, boardMessage({
      action: "create", id: "b", board: emptyRect(0, 0, "B")
    })), false);
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, true);
    assert.equal(historyState(w.bobClient, w.bob.id).canUndo, false);
    const notices = [];
    assert.equal(await replayDirectHistory("undo", {
      userId: w.alice.id, shared: w.aliceClient.shared,
      notify: message => notices.push(message)
    }), true);
    assert.deepEqual(w.boardsOnServer(), {});
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, false,
      "Bob's flag traffic did not create a second step");
    assert.equal(historyState(w.aliceClient, w.alice.id).canRedo, true);
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("unguarded board rename is not serialized by a live geometry reservation", async () => {
  const w = await setupWorld({
    boards: { a: { ...emptyRect(0, 0, "A"), createdBy: "GuardAlice000001" } }
  });
  try {
    const publishGate = deferred();
    let first = true;
    w.aliceClient.onWrite = async (changes, { localUpdate }) => {
      const result = await w.serverLayout.update(changes);
      if (first) {
        first = false;
        await publishGate.promise;
      }
      await localUpdate(changes);
      return result === null || result === false ? result : w.aliceClient.layout;
    };
    const pendingCreate = startWrite(w.aliceClient, boardMessage({
      action: "create", id: "c", board: emptyRect(2000, 0, "C")
    }));
    await waitFor(() => w.aliceClient.writes.length === 1);
    assert.equal(Object.keys(w.reservations()).length, 1);
    assert.equal(await startWrite(w.bobClient, boardMessage({
      action: "rename", id: "a", name: "Peer"
    })), true);
    assert.equal(w.boardsOnServer().a.name, "Peer");
    assert.ok(w.bobClient.writes.every(changes =>
      Object.keys(changes).every(key => key.startsWith("system."))),
      "rename did not write reservation flags");
    game.user = w.alice;
    publishGate.resolve();
    assert.equal(await pendingCreate, true);
    assert.equal(w.boardsOnServer().a.name, "Peer");
    assert.ok(w.boardsOnServer().c);
    assertNoReservations(w);
    assertNarrowFlagWrites(w.aliceClient);
    assertNarrowFlagWrites(w.bobClient);
  } finally {
    w.restore();
  }
});

test("board geometry history replay shares reservations and refuses stale placement", async () => {
  const w = await setupWorld({
    boards: { a: { ...emptyRect(0, 0, "A"), createdBy: "GuardAlice000001" } }
  });
  try {
    assert.equal(await startWrite(w.aliceClient, boardMessage({
      action: "move", id: "a", dx: 3000, dy: 0
    })), true);
    assert.equal(w.boardsOnServer().a.x, 3000);
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, true);

    const liveKey = "HistoryBlock0001";
    const liveRecord = {
      by: w.bob.id, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    w.serverLayout.flags = {
      [MODULE_ID]: { boardGeometryReservations: { [liveKey]: liveRecord } }
    };
    w.syncClients();
    const notices = [];
    w.aliceClient.writes.length = 0;
    assert.equal(await replayDirectHistory("undo", {
      userId: w.alice.id, shared: w.aliceClient.shared,
      notify: message => notices.push(message)
    }), false, "a live foreign reservation blocks board history replay");
    assert.equal(w.boardsOnServer().a.x, 3000);
    assert.deepEqual(w.reservations(), { [liveKey]: liveRecord });
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, true);
    assert.ok(w.aliceClient.writes.every(changes =>
      Object.keys(changes).every(key => key.startsWith("flags."))));
    assertNarrowFlagWrites(w.aliceClient);

    w.serverLayout.flags = {};
    w.syncClients();
    w.bobClient.sync();
    assert.equal(await startWrite(w.bobClient, boardMessage({
      action: "create", id: "b", board: emptyRect(0, 0, "B")
    })), true);
    w.aliceClient.writes.length = 0;
    assert.equal(await replayDirectHistory("undo", {
      userId: w.alice.id, shared: w.aliceClient.shared,
      notify: message => notices.push(message)
    }), false, "undo cannot put Alice's board over Bob's fresh board");
    assert.equal(w.boardsOnServer().a.x, 3000);
    assert.equal(w.aliceClient.writes.length, 0, "stale placement refuses before any reservation write");
    assert.equal(historyState(w.aliceClient, w.alice.id).canUndo, true);
    assertNoOverlap(w.boardsOnServer());
    assertNoReservations(w);

    assert.equal(await startWrite(w.bobClient, boardMessage({
      action: "delete", id: "b"
    })), true);
    assert.equal(await replayDirectHistory("undo", {
      userId: w.alice.id, shared: w.aliceClient.shared,
      notify: message => notices.push(message)
    }), true);
    assert.equal(w.boardsOnServer().a.x, 0);
    assert.equal(historyState(w.aliceClient, w.alice.id).canRedo, true);
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});
