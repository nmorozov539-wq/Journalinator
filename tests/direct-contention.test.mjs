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
  BOARD_GEOMETRY_RESERVATIONS_KEY, BOARD_GEOMETRY_TTL_MS, BOARD_GEOMETRY_HOLD_SETTLE_MS,
  BOARD_GEOMETRY_RETRY_DELAYS_MS, BOARD_RESERVATION_MEMBERSHIP,
  acquireBoardReservation, releaseBoardReservation
} from "../scripts/socket/direct-board-guard.mjs";
import {
  clearDirectHistory, directHistoryState
} from "../scripts/direct-history.mjs";

const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};
const ALICE_ID = "ContendAlice0001";
const BOB_ID = "ContendBob000001";
const CAROL_ID = "ContendCarol0001";
const GM_ID = "ContendGM0000001";
const CARD_A = "ContendCard00001";
const CARD_B = "ContendCard00002";
const CARD_C = "ContendCard00003";
const PUBLISH_PREFIX = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`;
const LONG_TIMER_MS = 1000;
let socket = null;

function deferred() {
  let resolve;
  const promise = new Promise(res => { resolve = res; });
  return { promise, resolve };
}

const turn = () => new Promise(resolve => setImmediate(resolve));

async function waitFor(predicate, label = "condition") {
  for (let index = 0; index < 10000; index += 1) {
    if (predicate()) return;
    await turn();
  }
  throw new Error(`${label} was not reached`);
}

function board(x = 0, y = 0, name = "Board") {
  return { x, y, width: 1200, height: 900, name, createdBy: GM_ID };
}

function card(x, y, boardId = "a", origin = { x: x + 120, y }) {
  return {
    x, y, ...(boardId ? { boardId } : {}),
    sizing: { mode: "manual", width: 240, minHeight: 140 },
    autoSizeOrigin: origin,
    rotation: 0,
    ports: ["left", "right"],
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID } }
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

function noteSystem() {
  return {
    schemaVersion: 2, body: "# Contention note", revision: 0, layout: "plain", skin: SKIN,
    attachment: {
      mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
    },
    links: [], authorId: ALICE_ID, createdAt: 1, updatedAt: 1, deleted: null, lastSave: null
  };
}

function isPublish(changes) {
  return Object.keys(changes).some(key => key.startsWith(PUBLISH_PREFIX) && !key.includes(".-="));
}

function publishKeys(client) {
  return client.layoutWrites.flatMap(changes =>
    Object.keys(changes).filter(key => key.startsWith(PUBLISH_PREFIX) && !key.includes(".-=")));
}

function ownPublishKey(changes) {
  const path = Object.keys(changes).find(key =>
    key.startsWith(PUBLISH_PREFIX) && !key.includes(".-="));
  return path ? path.slice(PUBLISH_PREFIX.length) : null;
}

function motionCard(id, from, to, boardId = "a") {
  return {
    kind: "cards", id, x: to.x, y: to.y,
    expected: { x: from.x, y: from.y, boardId, origin: from.origin }
  };
}

function historyState(client, userId) {
  return directHistoryState({ userId, shared: client.shared });
}

/**
 * Wraps a new world in Foundry-like local document synchronization: when the server layout page
 * updates, every client's local layout flags receive the same update without firing extra hooks.
 * This lets the guard's post-subscribe local-flags recheck and exact layout hook events behave as
 * they do on a real client, while each test can still inspect independent writes and history.
 */
async function setupWorld({ boards = { a: board(), b: board(1400, 0, "B") }, cards = {} } = {}) {
  const gm = makeUser(GM_ID, { isGM: true, name: "GM" });
  const alice = makeUser(ALICE_ID, { name: "Alice" });
  const bob = makeUser(BOB_ID, { name: "Bob" });
  const carol = makeUser(CAROL_ID, { name: "Carol" });
  const env = installFoundry({ user: gm, users: [gm, alice, bob, carol] });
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
  serverLayout.system.pins = {};
  serverLayout.system.labels = {};
  serverLayout.system.pinLinks = {};
  for (const id of Object.keys(cards)) {
    await JournalEntryPage.create({
      _id: id,
      name: `jn-note-${id}`,
      type: `${MODULE_ID}.note`,
      system: noteSystem()
    }, { parent: serverShared, keepId: true });
  }

  const clients = new Map();
  const clientsByShared = new Map();
  let activeClient = null;
  const originalJournal = game.journal;
  const originalDatabase = JournalEntryPage.database;
  game.journal = {
    get(id) {
      if (id === serverShared.id) {
        return activeClient?.shared ?? clients.get(game.user?.id)?.shared ?? serverShared;
      }
      return originalJournal.get?.(id);
    }
  };
  JournalEntryPage.database = {
    async get(_DocumentClass, { query } = {}) {
      const id = query?._id;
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
          const outcome = await client.onLayoutWrite(changes, {
            client, live, write, serverPage
          });
          if (outcome !== undefined) return outcome;
        }
      } else if (client.onPageWrite) {
        client.pageWrites.push({ id: serverPage.id, changes: structuredClone(changes) });
        const outcome = await client.onPageWrite(changes, {
          client, live, write, serverPage
        });
        if (outcome !== undefined) return outcome;
      } else {
        client.pageWrites.push({ id: serverPage.id, changes: structuredClone(changes) });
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
    clientsByShared.set(shared, client);
    for (const serverPage of serverShared.pages.values()) installPage(client, serverPage);
    client.layout = client.livePages.get(serverLayout.id);
    return client;
  }

  const aliceClient = makeClient(alice);
  const bobClient = makeClient(bob);
  const carolClient = makeClient(carol);
  clients.set(alice.id, aliceClient);
  clients.set(bob.id, bobClient);
  clients.set(carol.id, carolClient);

  // Foundry client document mirror: every server update to the shared layout reaches each
  // client's local document/flags before later callbacks inspect them. This harness listener is
  // registered before per-test hook counters, so those count only guard listeners.
  Hooks.on("updateJournalEntryPage", page => {
    if (!page || page.id !== serverLayout.id || page.parent?.id !== serverShared.id) return;
    for (const client of clientsByShared.values()) {
      client.layout.flags = structuredClone(serverLayout.flags ?? {});
    }
  });

  const reservations = () =>
    serverLayout.flags?.[MODULE_ID]?.[BOARD_GEOMETRY_RESERVATIONS_KEY] ?? {};

  const startWrite = (client, message) => {
    game.user = client.user;
    activeClient = client;
    return socket.requestWrite(message);
  };

  const restore = () => {
    if (originalJournal === undefined) delete game.journal;
    else game.journal = originalJournal;
    if (originalDatabase === undefined) delete JournalEntryPage.database;
    else JournalEntryPage.database = originalDatabase;
    Hooks.reset();
  };

  return {
    env, gm, alice, bob, carol, containers, serverShared, serverLayout, clock,
    aliceClient, bobClient, carolClient, reservations, startWrite, restore,
    layoutId: serverLayout.id, sharedId: serverShared.id
  };
}

/** Count active guard hooks and total registrations made after this tracker starts. */
function trackGuardHooks() {
  const originalOn = Hooks.on;
  const originalOff = Hooks.off;
  const active = new Set();
  let registrations = 0;
  Hooks.on = function on(name, fn) {
    const id = originalOn.call(this, name, fn);
    if (name === "updateJournalEntryPage") {
      active.add(id);
      registrations += 1;
    }
    return id;
  };
  Hooks.off = function off(name, id) {
    if (name === "updateJournalEntryPage") active.delete(id);
    return originalOff.call(this, name, id);
  };
  return {
    active: () => active.size,
    registrations: () => registrations,
    restore: () => { Hooks.on = originalOn; Hooks.off = originalOff; }
  };
}

/** Record timers >= 1s and whether they actually fired; early-wake paths must clear them. */
function trackLongTimers() {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const pending = new Map();
  const requested = [];
  const fired = [];
  globalThis.setTimeout = function setTimeout(fn, delay = 0, ...args) {
    const ms = Number(delay);
    const isLong = ms >= LONG_TIMER_MS;
    requested.push(ms);
    const id = originalSetTimeout(() => {
      pending.delete(id);
      if (isLong) fired.push(ms);
      fn(...args);
    }, ms);
    if (isLong) pending.set(id, ms);
    return id;
  };
  globalThis.clearTimeout = function clearTimeout(id) {
    pending.delete(id);
    return originalClearTimeout(id);
  };
  return {
    longRequested: () => requested.filter(delay => delay >= LONG_TIMER_MS),
    fired: () => [...fired],
    pending: () => [...pending.values()],
    restore: () => {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  };
}

/**
 * Shorten only long contention timers while recording their original delays and whether they
 * fired. Used for fallback/expiry tests so they stay deterministic without multi-second sleeps.
 */
function scaleLongTimers(scaleTo = 100) {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const pending = new Map();
  const requested = [];
  const fired = [];
  globalThis.setTimeout = function setTimeout(fn, delay = 0, ...args) {
    const ms = Number(delay);
    const isLong = ms >= LONG_TIMER_MS;
    requested.push(ms);
    const id = originalSetTimeout(() => {
      pending.delete(id);
      if (isLong) fired.push(ms);
      fn(...args);
    }, isLong ? scaleTo : ms);
    if (isLong) pending.set(id, ms);
    return id;
  };
  globalThis.clearTimeout = function clearTimeout(id) {
    pending.delete(id);
    return originalClearTimeout(id);
  };
  return {
    longRequested: () => requested.filter(delay => delay >= LONG_TIMER_MS),
    fired: () => [...fired],
    pending: () => [...pending.values()],
    restore: () => {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  };
}

function clearedLayoutFlags(world, removedKey) {
  const flags = structuredClone(world.serverLayout.flags);
  const map = flags?.[MODULE_ID]?.[BOARD_GEOMETRY_RESERVATIONS_KEY];
  if (map) delete map[removedKey];
  return flags;
}

test("uncontended and disjoint member writes add no contention hooks or timers", async () => {
  const w = await setupWorld({ cards: { [CARD_A]: card(100, 100), [CARD_B]: card(400, 100) } });
  const hooks = trackGuardHooks();
  const timers = trackLongTimers();
  try {
    const first = await w.startWrite(w.aliceClient, {
      type: "layoutMotion",
      motions: [motionCard(CARD_A, { x: 100, y: 100, origin: { x: 220, y: 100 } },
        { x: 150, y: 100 })]
    });
    assert.equal(first, true);

    const gate = deferred();
    for (const client of [w.aliceClient, w.bobClient]) {
      client.onLayoutWrite = async (changes, { write }) => {
        const result = await write();
        if (isPublish(changes)) await gate.promise;
        return result;
      };
    }
    const aliceTask = w.startWrite(w.aliceClient, {
      type: "layoutMotion",
      motions: [motionCard(CARD_A, { x: 150, y: 100, origin: { x: 270, y: 100 } },
        { x: 200, y: 100 })]
    });
    const bobTask = w.startWrite(w.bobClient, {
      type: "layoutMotion",
      motions: [motionCard(CARD_B, { x: 400, y: 100, origin: { x: 520, y: 100 } },
        { x: 450, y: 100 })]
    });
    await waitFor(() => Object.keys(w.reservations()).length === 2, "disjoint claims");
    assert.ok(Object.values(w.reservations()).every(record =>
      record.kind === BOARD_RESERVATION_MEMBERSHIP && Array.isArray(record.members)));
    gate.resolve();
    const results = await Promise.all([aliceTask, bobTask]);
    assert.deepEqual(results, [true, true]);
    assert.equal(w.serverLayout.system.cards[CARD_A].x, 200);
    assert.equal(w.serverLayout.system.cards[CARD_B].x, 450);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(hooks.registrations(), 0,
      "uncontended and disjoint paths never subscribe contention listeners");
    assert.equal(hooks.active(), 0);
    assert.deepEqual(timers.longRequested(), [],
      "uncontended and disjoint paths schedule no settle or retry timers");
    assert.deepEqual(timers.fired(), []);
  } finally {
    timers.restore();
    hooks.restore();
    w.restore();
  }
});

test("same-card contention wakes both players early and stale loser does not republish", async () => {
  const w = await setupWorld({ cards: { [CARD_A]: card(100, 100) } });
  const hooks = trackGuardHooks();
  const timers = trackLongTimers();
  try {
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    clearDirectHistory({ userId: w.bob.id, shared: w.bobClient.shared });
    const from = { x: 100, y: 100, origin: { x: 220, y: 100 } };
    const aliceTask = w.startWrite(w.aliceClient, {
      type: "layoutMotion", motions: [motionCard(CARD_A, from, { x: 300, y: 100 })]
    });
    const bobTask = w.startWrite(w.bobClient, {
      type: "layoutMotion", motions: [motionCard(CARD_A, from, { x: 500, y: 100 })]
    });
    const [aliceOk, bobOk] = await Promise.all([aliceTask, bobTask]);
    assert.notEqual(aliceOk, bobOk, "overlapping card gestures cannot both commit");
    const winner = aliceOk ? w.aliceClient : w.bobClient;
    const loser = aliceOk ? w.bobClient : w.aliceClient;
    const winnerId = aliceOk ? w.alice.id : w.bob.id;
    const loserId = aliceOk ? w.bob.id : w.alice.id;
    assert.equal(w.serverLayout.system.cards[CARD_A].x, aliceOk ? 300 : 500);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(historyState(winner, winnerId).canUndo, true);
    assert.equal(historyState(loser, loserId).canUndo, false);
    assert.equal(publishKeys(winner).length, 1);
    assert.equal(publishKeys(loser).length, 1,
      "the stale retry preflight refuses before publishing another claim");
    assert.equal(hooks.active(), 0, "settle and backoff listeners were removed");
    assert.deepEqual(timers.fired(), [],
      "release events wake both players before the 1200ms hold or 1500ms+ backoff timers");
    assert.deepEqual(timers.pending(), []);
  } finally {
    timers.restore();
    hooks.restore();
    w.restore();
  }
});

test("board geometry competitor wakes after peer release and commits without long timers", async () => {
  const w = await setupWorld({ boards: { a: board(0, 0, "A") } });
  const hooks = trackGuardHooks();
  const timers = trackLongTimers();
  try {
    const gate = deferred();
    const clients = [w.aliceClient, w.bobClient];
    for (const client of clients) {
      client.onLayoutWrite = async (changes, { write }) => {
        const result = await write();
        if (isPublish(changes)) await gate.promise;
        return result;
      };
    }
    const aliceTask = w.startWrite(w.aliceClient, {
      type: "visualBoard", action: "create", id: "b", board: board(1400, 0, "B")
    });
    const bobTask = w.startWrite(w.bobClient, {
      type: "visualBoard", action: "create", id: "c", board: board(2800, 0, "C")
    });
    await waitFor(() => Object.keys(w.reservations()).length === 2, "geometry claims");
    const aliceKey = ownPublishKey(w.aliceClient.layoutWrites[0]);
    const bobKey = ownPublishKey(w.bobClient.layoutWrites[0]);
    const lowerClient = aliceKey < bobKey ? w.aliceClient : w.bobClient;
    const higherClient = lowerClient === w.aliceClient ? w.bobClient : w.aliceClient;
    gate.resolve();
    const results = await Promise.all([aliceTask, bobTask]);
    assert.deepEqual(results, [true, true]);
    assert.deepEqual(Object.keys(w.serverLayout.system.subBoards).sort(), ["a", "b", "c"]);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(publishKeys(lowerClient).length, 1);
    assert.equal(publishKeys(higherClient).length, 2,
      "the withdrawn geometry contender retries with a fresh preflight claim");
    assert.equal(hooks.active(), 0);
    assert.deepEqual(timers.fired(), [],
      "the board geometry path wakes on the holder release instead of its hold/backoff timers");
    assert.deepEqual(timers.pending(), []);
  } finally {
    timers.restore();
    hooks.restore();
    w.restore();
  }
});

test("stale board geometry loser avoids republishing at fresh retry preflight", async () => {
  const w = await setupWorld({
    boards: { a: board(0, 0, "A"), b: board(1400, 0, "B") }
  });
  const hooks = trackGuardHooks();
  const timers = trackLongTimers();
  try {
    clearDirectHistory({ userId: w.alice.id, shared: w.aliceClient.shared });
    clearDirectHistory({ userId: w.bob.id, shared: w.bobClient.shared });
    const gate = deferred();
    for (const client of [w.aliceClient, w.bobClient]) {
      client.onLayoutWrite = async (changes, { write }) => {
        const result = await write();
        if (isPublish(changes)) await gate.promise;
        return result;
      };
    }
    const aliceTask = w.startWrite(w.aliceClient, {
      type: "visualBoard", action: "move", id: "a", dx: 100, dy: 0
    });
    const bobTask = w.startWrite(w.bobClient, {
      type: "visualBoard", action: "move", id: "a", dx: 200, dy: 0
    });
    await waitFor(() => Object.keys(w.reservations()).length === 2, "move claims");
    gate.resolve();
    const [aliceOk, bobOk] = await Promise.all([aliceTask, bobTask]);
    assert.notEqual(aliceOk, bobOk, "same-board moves cannot both commit");
    const winner = aliceOk ? w.aliceClient : w.bobClient;
    const loser = aliceOk ? w.bobClient : w.aliceClient;
    const winnerId = aliceOk ? w.alice.id : w.bob.id;
    const loserId = aliceOk ? w.bob.id : w.alice.id;
    assert.equal(w.serverLayout.system.subBoards.a.x, aliceOk ? 100 : 200);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(historyState(winner, winnerId).canUndo, true);
    assert.equal(historyState(loser, loserId).canUndo, false);
    assert.equal(publishKeys(loser).length, 1,
      "the stale geometry gesture refuses at fresh preflight without a second publish/release");
    assert.equal(hooks.active(), 0);
    assert.deepEqual(timers.fired(), []);
    assert.deepEqual(timers.pending(), []);
  } finally {
    timers.restore();
    hooks.restore();
    w.restore();
  }
});

test("multiple contenders settle early with one winner, no stale publish and full cleanup", async () => {
  const w = await setupWorld({ cards: { [CARD_A]: card(100, 100) } });
  const hooks = trackGuardHooks();
  const timers = trackLongTimers();
  try {
    const gate = deferred();
    for (const client of [w.aliceClient, w.bobClient, w.carolClient]) {
      clearDirectHistory({ userId: client.user.id, shared: client.shared });
      client.onLayoutWrite = async (changes, { write }) => {
        const result = await write();
        if (isPublish(changes)) await gate.promise;
        return result;
      };
    }
    const from = { x: 100, y: 100, origin: { x: 220, y: 100 } };
    const tasks = [
      [w.aliceClient, w.startWrite(w.aliceClient, {
        type: "layoutMotion", motions: [motionCard(CARD_A, from, { x: 300, y: 100 })]
      })],
      [w.bobClient, w.startWrite(w.bobClient, {
        type: "layoutMotion", motions: [motionCard(CARD_A, from, { x: 500, y: 100 })]
      })],
      [w.carolClient, w.startWrite(w.carolClient, {
        type: "layoutMotion", motions: [motionCard(CARD_A, from, { x: 700, y: 100 })]
      })]
    ];
    await waitFor(() => Object.keys(w.reservations()).length === 3, "three contender claims");
    gate.resolve();
    const results = await Promise.all(tasks.map(([, task]) => task));
    assert.equal(results.filter(Boolean).length, 1, "exactly one contender commits");
    const winnerIndex = results.findIndex(Boolean);
    for (let index = 0; index < tasks.length; index += 1) {
      const [client] = tasks[index];
      const isWinner = index === winnerIndex;
      assert.equal(historyState(client, client.user.id).canUndo, isWinner);
      assert.equal(publishKeys(client).length, 1,
        isWinner ? "the winner publishes once" : "stale losers do not republish at preflight");
    }
    assert.equal(w.serverLayout.system.cards[CARD_A].x, [300, 500, 700][winnerIndex]);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(hooks.active(), 0, "all contender listeners were removed");
    assert.deepEqual(timers.fired(), []);
    assert.deepEqual(timers.pending(), []);
  } finally {
    timers.restore();
    hooks.restore();
    w.restore();
  }
});

test("canceled holder releases its claim, wakes the waiting peer and leaves no stale history", async () => {
  const w = await setupWorld({ boards: { a: board(0, 0, "A") } });
  const hooks = trackGuardHooks();
  const timers = trackLongTimers();
  try {
    const gate = deferred();
    for (const client of [w.aliceClient, w.bobClient]) {
      clearDirectHistory({ userId: client.user.id, shared: client.shared });
      let publish = true;
      client.onLayoutWrite = async (changes, { write }) => {
        const result = await write();
        if (publish && isPublish(changes)) {
          publish = false;
          await gate.promise;
        }
        return result;
      };
    }
    const aliceTask = w.startWrite(w.aliceClient, {
      type: "visualBoard", action: "create", id: "d", board: board(4200, 0, "D")
    });
    const bobTask = w.startWrite(w.bobClient, {
      type: "visualBoard", action: "create", id: "e", board: board(5600, 0, "E")
    });
    await waitFor(() => Object.keys(w.reservations()).length === 2
      && w.aliceClient.layoutWrites.length > 0
      && w.bobClient.layoutWrites.length > 0, "both geometry claims published");
    const aliceKey = ownPublishKey(w.aliceClient.layoutWrites[0]);
    const bobKey = ownPublishKey(w.bobClient.layoutWrites[0]);
    const holder = aliceKey < bobKey ? w.aliceClient : w.bobClient;
    const waiter = holder === w.aliceClient ? w.bobClient : w.aliceClient;
    const holderId = holder.user.id;
    const waiterId = waiter.user.id;
    // Cancel the retained holder's combined geometry commit write. Its finally path still
    // releases only its own claim, which must wake the waiting contender.
    holder.onLayoutWrite = async (changes, { write }) => {
      if (Object.keys(changes).some(key => key.startsWith("system."))) return null;
      return write();
    };
    gate.resolve();
    const [aliceOk, bobOk] = await Promise.all([aliceTask, bobTask]);
    const holderOk = holder === w.aliceClient ? aliceOk : bobOk;
    const waiterOk = waiter === w.aliceClient ? aliceOk : bobOk;
    assert.equal(holderOk, false, "canceled holder did not commit geometry");
    assert.equal(waiterOk, true, "waiting peer woke after the cancellation release and committed");
    assert.deepEqual(Object.keys(w.serverLayout.system.subBoards).sort(),
      ["a", waiter === w.aliceClient ? "d" : "e"]);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(historyState(holder, holderId).canUndo, false);
    assert.equal(historyState(waiter, waiterId).canUndo, true);
    assert.equal(hooks.active(), 0);
    assert.deepEqual(timers.fired(), []);
    assert.deepEqual(timers.pending(), []);
  } finally {
    timers.restore();
    hooks.restore();
    w.restore();
  }
});

test("stale lease expiry during retained hold refuses entry and preserves foreign claims", async () => {
  const w = await setupWorld();
  const hooks = trackGuardHooks();
  const timers = trackLongTimers();
  try {
    const liveRecord = {
      by: BOB_ID, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    const prefix = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`;
    let foreignKey = null;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (!foreignKey && isPublish(changes)) {
        const ownKey = ownPublishKey(changes);
        foreignKey = `${ownKey}zz`;
        changes[`${prefix}${foreignKey}`] = liveRecord;
      }
      return write();
    };
    game.user = w.alice;
    const pending = acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, members: [{ kind: "cards", id: CARD_A }] }
    );
    await waitFor(() => hooks.active() === 1, "retained holder listener");
    w.clock.now += BOARD_GEOMETRY_TTL_MS + 1;
    Hooks.callAll("updateJournalEntryPage", {
      id: w.layoutId, parent: { id: w.sharedId },
      flags: clearedLayoutFlags(w, foreignKey)
    }, {});
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.reason, "reservationNotConfirmed");
    assert.ok(result.retryable);
    assert.deepEqual(w.reservations(), { [foreignKey]: liveRecord },
      "only the expired own claim is released and the foreign record stays untouched");
    assert.deepEqual(Object.keys(w.serverLayout.system.subBoards).sort(), ["a", "b"],
      "the expired retained lease never entered a board write");
    assert.equal(hooks.active(), 0);
    assert.deepEqual(timers.fired(), [],
      "the own-claim change woke the holder early instead of waiting its settle timer");
    assert.deepEqual(timers.pending(), []);
  } finally {
    timers.restore();
    hooks.restore();
    w.restore();
  }
});

test("local flags recheck after subscribing covers a release that landed before hook delivery", async () => {
  const w = await setupWorld();
  const timers = trackLongTimers();
  const originalOn = Hooks.on;
  try {
    const liveRecord = {
      by: BOB_ID, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    const prefix = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`;
    let foreignKey = null;
    let layoutReads = 0;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (!foreignKey && isPublish(changes)) {
        const ownKey = ownPublishKey(changes);
        foreignKey = `${ownKey}zz`;
        changes[`${prefix}${foreignKey}`] = liveRecord;
      }
      return write();
    };
    const originalDatabase = JournalEntryPage.database;
    JournalEntryPage.database = {
      async get(_DocumentClass, { query } = {}) {
        if (query?._id === w.layoutId) layoutReads += 1;
        return originalDatabase.get(_DocumentClass, { query });
      }
    };
    let releasedBeforeSubscribe = false;
    Hooks.on = function on(name, fn) {
      if (name === "updateJournalEntryPage" && !releasedBeforeSubscribe) {
        releasedBeforeSubscribe = true;
        // The peer release landed on this client's local document just before the listener was
        // attached: no future hook event will arrive, so the post-subscribe local recheck must see it.
        const flags = w.serverLayout.flags;
        delete flags[MODULE_ID][BOARD_GEOMETRY_RESERVATIONS_KEY][foreignKey];
        w.aliceClient.layout.flags = structuredClone(flags);
      }
      return originalOn.call(this, name, fn);
    };
    game.user = w.alice;
    const lease = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, members: [{ kind: "cards", id: CARD_A }] }
    );
    assert.equal(releasedBeforeSubscribe, true);
    assert.equal(lease.ok, true, `early local recheck should acquire: ${lease.reason}`);
    assert.equal(layoutReads, 2, "only the initial collision read plus the mandatory renewed read");
    assert.equal(w.reservations()[foreignKey], undefined);
    assert.equal(w.reservations()[lease.key].kind, BOARD_RESERVATION_MEMBERSHIP);
    assert.deepEqual(timers.fired(), [],
      "the listener notifies through the local recheck instead of the settle timer");
    assert.deepEqual(timers.pending(), []);
    JournalEntryPage.database = originalDatabase;
    assert.equal(await releaseBoardReservation(w.aliceClient.layout, lease.key), true);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    Hooks.on = originalOn;
    timers.restore();
    w.restore();
  }
});

test("stale and reordered events bound fresh reads, honor the fallback deadline and clean up", async () => {
  const w = await setupWorld();
  const hooks = trackGuardHooks();
  const timers = scaleLongTimers(200);
  try {
    const liveRecord = {
      by: BOB_ID, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    const prefix = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`;
    let foreignKey = null;
    let layoutReads = 0;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (!foreignKey && isPublish(changes)) {
        const ownKey = ownPublishKey(changes);
        foreignKey = `${ownKey}zz`;
        changes[`${prefix}${foreignKey}`] = liveRecord;
      }
      return write();
    };
    const originalDatabase = JournalEntryPage.database;
    JournalEntryPage.database = {
      async get(_DocumentClass, { query } = {}) {
        if (query?._id === w.layoutId) layoutReads += 1;
        return originalDatabase.get(_DocumentClass, { query });
      }
    };
    game.user = w.alice;
    const pending = acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, members: [{ kind: "cards", id: CARD_A }] }
    );
    await waitFor(() => hooks.active() === 1, "retained holder listener");
    assert.equal(layoutReads, 1, "initial collision read only");
    const clearedFlags = clearedLayoutFlags(w, foreignKey);

    // Unrelated and malformed events must not wake or read early.
    Hooks.callAll("updateJournalEntryPage", {
      id: w.layoutId, parent: { id: "WrongSharedParent" }, flags: clearedFlags
    }, {});
    Hooks.callAll("updateJournalEntryPage", {
      id: "WrongLayoutPage01", parent: { id: w.sharedId }, flags: clearedFlags
    }, {});
    Hooks.callAll("updateJournalEntryPage", {
      id: w.layoutId, parent: { id: w.sharedId }
    }, {});
    Hooks.callAll("updateJournalEntryPage", {
      id: w.layoutId, parent: { id: w.sharedId }, flags: { [MODULE_ID]: "malformed" }
    }, {});
    for (let index = 0; index < 3; index += 1) await turn();
    assert.equal(layoutReads, 1, "unrelated or malformed events never trigger a fresh read");
    assert.equal(hooks.active(), 1);

    // A stale "cleared" event followed by a reordered "still present" event wakes once; the
    // mandatory fresh read still sees the live foreign claim and falls back to the original deadline.
    Hooks.callAll("updateJournalEntryPage", {
      id: w.layoutId, parent: { id: w.sharedId }, flags: clearedFlags
    }, {});
    Hooks.callAll("updateJournalEntryPage", {
      id: w.layoutId, parent: { id: w.sharedId },
      flags: structuredClone(w.serverLayout.flags)
    }, {});
    await waitFor(() => layoutReads === 2, "early stale fresh read");
    assert.equal(hooks.active(), 0, "the one-shot early wake listener is already cleaned up");
    // Further stale events during the fallback window cannot add reads.
    Hooks.callAll("updateJournalEntryPage", {
      id: w.layoutId, parent: { id: w.sharedId }, flags: clearedFlags
    }, {});
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.reason, "conflict");
    assert.equal(layoutReads, 3,
      "one confirmed collision read, one stale early probe, one fallback deadline recheck");
    assert.deepEqual(w.reservations(), { [foreignKey]: liveRecord });
    assert.equal(hooks.active(), 0);
    assert.ok(timers.fired().some(delay => delay >= LONG_TIMER_MS),
      "a stale early wake continues to the original wait deadline");
    assert.deepEqual(timers.pending(), []);
    JournalEntryPage.database = originalDatabase;
  } finally {
    timers.restore();
    hooks.restore();
    w.restore();
  }
});

test("delayed event after the original timer does not revive a cleaned listener", async () => {
  const w = await setupWorld();
  const hooks = trackGuardHooks();
  const timers = scaleLongTimers(20);
  try {
    const liveRecord = {
      by: BOB_ID, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    const prefix = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`;
    let foreignKey = null;
    let layoutReads = 0;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (!foreignKey && isPublish(changes)) {
        const ownKey = ownPublishKey(changes);
        foreignKey = `${ownKey}zz`;
        changes[`${prefix}${foreignKey}`] = liveRecord;
      }
      return write();
    };
    const originalDatabase = JournalEntryPage.database;
    JournalEntryPage.database = {
      async get(_DocumentClass, { query } = {}) {
        if (query?._id === w.layoutId) layoutReads += 1;
        return originalDatabase.get(_DocumentClass, { query });
      }
    };
    game.user = w.alice;
    const result = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, members: [{ kind: "cards", id: CARD_A }] }
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, "conflict");
    assert.equal(layoutReads, 2, "timer path performs only its original retained recheck");
    assert.ok(timers.fired().includes(BOARD_GEOMETRY_HOLD_SETTLE_MS),
      "missing release event uses the original settle timer");
    assert.deepEqual(w.reservations(), { [foreignKey]: liveRecord });
    assert.equal(hooks.active(), 0);
    // The delayed release event arrives after the operation exited.
    Hooks.callAll("updateJournalEntryPage", {
      id: w.layoutId, parent: { id: w.sharedId },
      flags: clearedLayoutFlags(w, foreignKey)
    }, {});
    for (let index = 0; index < 3; index += 1) await turn();
    assert.equal(layoutReads, 2, "a late event cannot revive the cleaned listener or add reads");
    assert.equal(hooks.active(), 0);
    assert.deepEqual(timers.pending(), []);
    JournalEntryPage.database = originalDatabase;
  } finally {
    timers.restore();
    hooks.restore();
    w.restore();
  }
});

test("missing or malformed hooks use the original settle and retry timers", async () => {
  const modes = [
    ["missing", () => undefined],
    ["malformed", () => ({ on: () => undefined, off: () => {} })]
  ];
  for (const [label, makeHooks] of modes) {
    const w = await setupWorld({ cards: { [CARD_A]: card(100, 100) } });
    const originalGlobalHooks = globalThis.Hooks;
    const timers = scaleLongTimers(10);
    try {
      globalThis.Hooks = makeHooks();
      const from = { x: 100, y: 100, origin: { x: 220, y: 100 } };
      const aliceTask = w.startWrite(w.aliceClient, {
        type: "layoutMotion", motions: [motionCard(CARD_A, from, { x: 300, y: 100 })]
      });
      const bobTask = w.startWrite(w.bobClient, {
        type: "layoutMotion", motions: [motionCard(CARD_A, from, { x: 500, y: 100 })]
      });
      const [aliceOk, bobOk] = await Promise.all([aliceTask, bobTask]);
      assert.notEqual(aliceOk, bobOk, `${label}: overlapping gestures still serialize`);
      assert.equal(w.serverLayout.system.cards[CARD_A].x, aliceOk ? 300 : 500);
      assert.deepEqual(Object.keys(w.reservations()), []);
      const fired = timers.fired();
      assert.ok(fired.includes(BOARD_GEOMETRY_HOLD_SETTLE_MS),
        `${label}: retained hold uses the original settle timer`);
      assert.ok(fired.some(delay => delay >= BOARD_GEOMETRY_RETRY_DELAYS_MS[0]),
        `${label}: withdrawn contender uses the original jittered retry delay`);
    } finally {
      globalThis.Hooks = originalGlobalHooks;
      timers.restore();
      w.restore();
    }
  }
});
