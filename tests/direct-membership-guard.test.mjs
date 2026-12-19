import { test } from "node:test";
import assert from "node:assert/strict";
import {
  installFoundry, makeContainers, makeUser, JournalEntryPage, FakePage
} from "./fake-foundry.mjs";
import { reconcileDirectPermissions } from "../scripts/store/direct-permissions.mjs";
import { MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT } from "../scripts/store/write-mode.mjs";
import {
  BOARD_GEOMETRY_RESERVATIONS_KEY, BOARD_GEOMETRY_TTL_MS,
  BOARD_RESERVATION_GEOMETRY, BOARD_RESERVATION_MEMBERSHIP,
  acquireBoardReservation, releaseBoardReservation
} from "../scripts/socket/direct-board-guard.mjs";
import { validateRestoredCardPlacement } from "../scripts/board/restore-placement.mjs";
import {
  clearDirectHistory, directHistoryState, replayDirectHistory
} from "../scripts/direct-history.mjs";

let socket = null;

const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};

const ALICE_ID = "MemberAlice00001";
const BOB_ID = "MemberBob0000001";
const GM_ID = "MemberGM00000001";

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

function board(x = 0, y = 0, width = 1200, height = 900, name = "Board") {
  return { x, y, width, height, name, createdBy: ALICE_ID };
}

function savedCard(x, y, boardId = "a") {
  return {
    x, y, boardId,
    sizing: { mode: "manual", width: 240, minHeight: 140 },
    autoSizeOrigin: { x: x + 120, y },
    rotation: 0,
    ports: ["left", "right"],
    anchors: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID }
    }
  };
}

function noteSystem({ body = "Note", deleted = null } = {}) {
  return {
    schemaVersion: 2,
    body,
    revision: 0,
    layout: "plain",
    skin: { ...SKIN },
    attachment: {
      mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
    },
    links: [],
    authorId: ALICE_ID,
    createdAt: 1,
    updatedAt: 1,
    deleted,
    lastSave: null
  };
}

async function waitFor(predicate, label = "condition") {
  for (let index = 0; index < 10000; index += 1) {
    if (predicate()) return;
    await turn();
  }
  throw new Error(`${label} was not reached`);
}

async function setupWorld({ boards = { a: board() } } = {}) {
  const gm = makeUser(GM_ID, { isGM: true, name: "GM" });
  const alice = makeUser(ALICE_ID, { name: "Alice" });
  const bob = makeUser(BOB_ID, { name: "Bob" });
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

  const originalJournal = game.journal;
  const originalDatabase = JournalEntryPage.database;
  const originalCreate = JournalEntryPage.create;
  const clients = new Map();
  const sharedToClient = new Map();
  let databaseHook = null;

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
      const hook = serverPage.id === serverLayout.id
        ? client.onLayoutWrite : client.onPageWrite;
      if (serverPage.id === serverLayout.id) client.layoutWrites.push(structuredClone(changes));
      else client.pageWrites.push({ id: serverPage.id, changes: structuredClone(changes) });
      if (hook) {
        const outcome = await hook(changes, { client, live, serverPage, write });
        if (outcome !== undefined) return outcome;
      }
      return write();
    };
    client.livePages.set(serverPage.id, live);
    client.shared.pages.set(serverPage.id, live);
    return live;
  }

  function makeClient(user) {
    const shared = {
      id: serverShared.id,
      name: serverShared.name,
      flags: structuredClone(serverShared.flags ?? {}),
      ownership: structuredClone(serverShared.ownership ?? {}),
      pages: new Map()
    };
    const client = {
      user, shared, layout: null,
      livePages: new Map(),
      layoutWrites: [],
      pageWrites: [],
      onLayoutWrite: null,
      onPageWrite: null,
      onCreate: null
    };
    for (const serverPage of serverShared.pages.values()) installPage(client, serverPage);
    client.layout = client.livePages.get(serverLayout.id);
    return client;
  }

  const aliceClient = makeClient(alice);
  const bobClient = makeClient(bob);
  clients.set(alice.id, aliceClient);
  clients.set(bob.id, bobClient);
  sharedToClient.set(aliceClient.shared, aliceClient);
  sharedToClient.set(bobClient.shared, bobClient);

  game.journal = {
    get(id) {
      if (id === serverShared.id) return clients.get(game.user?.id)?.shared ?? serverShared;
      return originalJournal.get?.(id);
    }
  };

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

  JournalEntryPage.create = async function create(data, { parent, keepId } = {}) {
    const client = sharedToClient.get(parent) ?? null;
    if (!client) return originalCreate.call(JournalEntryPage, data, { parent, keepId });
    const serverPage = await originalCreate.call(JournalEntryPage, data,
      { parent: serverShared, keepId });
    const live = installPage(client, serverPage);
    if (client.onCreate) await client.onCreate(live, serverPage);
    return live;
  };

  function syncClient(client) {
    const liveLayout = client.layout;
    liveLayout.system = structuredClone(serverLayout.system ?? {});
    liveLayout.flags = structuredClone(serverLayout.flags ?? {});
    liveLayout.ownership = structuredClone(serverLayout.ownership ?? {});
    const serverIds = new Set(serverShared.pages.keys());
    for (const [id, live] of [...client.livePages]) {
      if (id === serverLayout.id) continue;
      if (!serverIds.has(id)) {
        client.livePages.delete(id);
        client.shared.pages.delete(id);
        continue;
      }
      const serverPage = serverShared.pages.get(id);
      live.name = serverPage.name;
      live.type = serverPage.type;
      live.ownership = structuredClone(serverPage.ownership ?? {});
      live.flags = structuredClone(serverPage.flags ?? {});
      live.system = structuredClone(serverPage.system ?? {});
    }
    for (const serverPage of serverShared.pages.values()) {
      if (!client.livePages.has(serverPage.id)) installPage(client, serverPage);
    }
  }

  const syncClients = () => {
    for (const client of clients.values()) syncClient(client);
  };

  const reservations = () =>
    serverLayout.flags?.[MODULE_ID]?.[BOARD_GEOMETRY_RESERVATIONS_KEY] ?? {};

  const startReply = (client, message) => {
    game.user = client.user;
    return socket.requestEditReply(message);
  };

  const startWrite = (client, message) => {
    game.user = client.user;
    return socket.requestWrite(message);
  };

  async function createServerPage(data) {
    const page = await originalCreate.call(JournalEntryPage, data, {
      parent: serverShared, keepId: true
    });
    syncClients();
    return page;
  }

  const restore = () => {
    if (originalJournal === undefined) delete game.journal;
    else game.journal = originalJournal;
    if (originalDatabase === undefined) delete JournalEntryPage.database;
    else JournalEntryPage.database = originalDatabase;
    JournalEntryPage.create = originalCreate;
  };

  return {
    env, gm, alice, bob,
    containers, serverShared, serverLayout, clock,
    aliceClient, bobClient, aliceClientById: aliceClient, bobClientById: bobClient,
    clients, reservations, syncClient, syncClients, sync: () => syncClients(),
    setDatabaseHook: hook => { databaseHook = hook; },
    startReply, startWrite, createServerPage, restore,
    originalCreate
  };
}

function createMessage(requestId, x, y, extra = {}) {
  return {
    type: "createNote", requestId, body: "# Guarded note", layout: "plain",
    skin: SKIN, x, y, ...extra
  };
}

function boardMessage(action) {
  return { type: "visualBoard", ...action };
}

function publishKeyOf(changes) {
  const prefix = `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`;
  return Object.keys(changes).find(key =>
    key.startsWith(prefix) && !key.includes(".-="));
}

function assertNoReservations(w) {
  assert.deepEqual(Object.keys(w.reservations()), []);
}

function assertValidMembership(card, boards) {
  const check = validateRestoredCardPlacement(card, boards);
  assert.equal(check.ok, true, `card must have valid membership: ${check.reason}`);
}

test("reservation kinds coexist by kind and legacy records remain geometry", async () => {
  const w = await setupWorld();
  try {
    const legacy = {
      by: BOB_ID, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    w.serverLayout.flags = {
      [MODULE_ID]: {
        [BOARD_GEOMETRY_RESERVATIONS_KEY]: { LegacyKey0000001: legacy }
      }
    };
    w.syncClients();
    const blocked = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, preflight: true }
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "conflict");
    assert.equal(w.aliceClient.layoutWrites.length, 0,
      "a preflight conflict does not publish a claim");

    const membership = {
      kind: BOARD_RESERVATION_MEMBERSHIP,
      by: BOB_ID, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    w.serverLayout.flags = {
      [MODULE_ID]: {
        [BOARD_GEOMETRY_RESERVATIONS_KEY]: { MemberKey000001: membership }
      }
    };
    w.syncClients();
    const lease = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP }
    );
    assert.equal(lease.ok, true);
    assert.equal(lease.record.kind, BOARD_RESERVATION_MEMBERSHIP);
    assert.equal(w.reservations()[lease.key].kind, BOARD_RESERVATION_MEMBERSHIP);
    assert.ok(w.reservations().MemberKey000001, "membership writers coexist");
    const geometryBlocked = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_GEOMETRY, preflight: true }
    );
    assert.equal(geometryBlocked.ok, false);
    assert.equal(geometryBlocked.reason, "conflict",
      "geometry cannot coexist with a membership reservation");
    assert.equal(await releaseBoardReservation(w.aliceClient.layout, lease.key), true);
    assert.deepEqual(Object.keys(w.reservations()), ["MemberKey000001"],
      "release removes only the operation's own key");

    const malformed = {
      kind: "unknown",
      by: BOB_ID, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    w.serverLayout.flags = {
      [MODULE_ID]: {
        [BOARD_GEOMETRY_RESERVATIONS_KEY]: { BadKind000000001: malformed }
      }
    };
    w.syncClients();
    const before = structuredClone(w.serverLayout.flags);
    const rejected = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, preflight: true }
    );
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, "malformedFlags");
    assert.deepEqual(w.serverLayout.flags, before);
  } finally {
    w.restore();
  }
});

test("concurrent distinct membership placements coexist and both persist", async () => {
  const w = await setupWorld({ boards: { a: board(), b: board(1400, 0) } });
  try {
    const gates = { alice: deferred(), bob: deferred() };
    for (const [name, client] of [
      ["alice", w.aliceClient], ["bob", w.bobClient]
    ]) {
      client.onLayoutWrite = async (changes, { write }) => {
        const isPublish = !!publishKeyOf(changes);
        const result = await write();
        if (isPublish) await gates[name].promise;
        return result;
      };
    }
    const pendingAlice = w.startReply(w.aliceClient, createMessage(
      "CoexistCreate001", 200, 200, { boardId: "a" }
    ));
    const pendingBob = w.startReply(w.bobClient, createMessage(
      "CoexistCreate002", 1600, 200, { boardId: "b" }
    ));
    await waitFor(() => Object.keys(w.reservations()).length === 2
      && Object.values(w.reservations()).every(record =>
        record.kind === BOARD_RESERVATION_MEMBERSHIP), "two membership reservations");
    assert.equal(w.reservations()[Object.keys(w.reservations())[0]].kind,
      BOARD_RESERVATION_MEMBERSHIP);
    gates.alice.resolve();
    gates.bob.resolve();
    const [aliceReply, bobReply] = await Promise.all([pendingAlice, pendingBob]);
    assert.equal(aliceReply.type, "noteCreated");
    assert.equal(bobReply.type, "noteCreated");
    assert.notEqual(aliceReply.noteId, bobReply.noteId);
    assertValidMembership(w.serverLayout.system.cards[aliceReply.noteId],
      w.serverLayout.system.subBoards);
    assertValidMembership(w.serverLayout.system.cards[bobReply.noteId],
      w.serverLayout.system.subBoards);
    assert.equal(w.serverLayout.system.cards[aliceReply.noteId].boardId, "a");
    assert.equal(w.serverLayout.system.cards[bobReply.noteId].boardId, "b");
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("simultaneous geometry delete and membership create converge to a valid board or refusal", async () => {
  const w = await setupWorld();
  try {
    const held = deferred();
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      if (publishKeyOf(changes)) await held.promise;
      return result;
    };
    const createPending = w.startReply(w.aliceClient, createMessage(
      "InterleaveCreate01", 200, 200, { boardId: "a" }
    ));
    await waitFor(() => Object.keys(w.reservations()).length === 1);
    assert.equal(w.reservations()[Object.keys(w.reservations())[0]].kind,
      BOARD_RESERVATION_MEMBERSHIP);
    const deletePending = w.startWrite(w.bobClient, boardMessage({
      action: "delete", id: "a"
    }));
    await waitFor(() => w.bobClient.layoutWrites.length >= 1, "geometry publish");
    held.resolve();
    const [createReply, deleted] = await Promise.all([createPending, deletePending]);
    assertNoReservations(w);
    assert.equal(directHistoryState({ userId: BOB_ID, shared: w.bobClient.shared }).canUndo,
      deleted, "deletion history exists only for a confirmed board delete");
    if (createReply.type === "noteCreated") {
      assert.equal(deleted, false, "the geometry writer cannot delete the occupied board");
      assert.ok(w.serverLayout.system.subBoards.a);
      const card = w.serverLayout.system.cards[createReply.noteId];
      assert.equal(card.boardId, "a");
      assertValidMembership(card, w.serverLayout.system.subBoards);
    } else {
      assert.equal(createReply.type, "noteCreateRejected");
      if (deleted) {
        assert.equal(w.serverLayout.system.subBoards.a, undefined);
      } else {
        assert.ok(w.serverLayout.system.subBoards.a);
      }
    }
    for (const card of Object.values(w.serverLayout.system.cards ?? {})) {
      if (card?.boardId) {
        assert.ok(w.serverLayout.system.subBoards[card.boardId],
          "no card is left pointing at a deleted board");
      }
    }
  } finally {
    w.restore();
  }
});

test("stale caches refuse board-gone and board-moved createNote before page creation", async () => {
  const gone = await setupWorld();
  try {
    const deleted = await gone.startWrite(gone.bobClient, boardMessage({
      action: "delete", id: "a"
    }));
    assert.equal(deleted, true);
    const beforePages = gone.serverShared.pages.size;
    const reply = await gone.startReply(gone.aliceClient, createMessage(
      "StaleGoneCreate01", 200, 200, { boardId: "a" }
    ));
    assert.equal(reply.type, "noteCreateRejected");
    assert.equal(gone.serverShared.pages.size, beforePages,
      "no page is created from a stale board destination");
    assertNoReservations(gone);
  } finally {
    gone.restore();
  }

  const moved = await setupWorld();
  try {
    const movedBoard = await moved.startWrite(moved.bobClient, boardMessage({
      action: "move", id: "a", dx: 2000, dy: 0
    }));
    assert.equal(movedBoard, true);
    assert.equal(moved.serverLayout.system.subBoards.a.x, 2000);
    const beforePages = moved.serverShared.pages.size;
    const reply = await moved.startReply(moved.aliceClient, createMessage(
      "StaleMovedCreate1", 200, 200, { boardId: "a" }
    ));
    assert.equal(reply.type, "noteCreateRejected");
    assert.equal(moved.serverShared.pages.size, beforePages,
      "moved destination is not used from the stale local cache");
    assertNoReservations(moved);
  } finally {
    moved.restore();
  }
});

test("cancelled create card write releases its lease and retries with the same receipt", async () => {
  const w = await setupWorld();
  try {
    let cancelled = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (!cancelled && Object.keys(changes).some(key => key.startsWith("system.cards."))) {
        cancelled = true;
        return null;
      }
      return write();
    };
    const first = await w.startReply(w.aliceClient, createMessage(
      "CancelledCreate01", 200, 200, { boardId: "a" }
    ));
    assert.equal(cancelled, true);
    assert.equal(first.type, "noteCreateRejected");
    assert.equal(first.reason, "invalid");
    assertNoReservations(w);
    const receipts = [...w.serverShared.pages.values()].filter(page =>
      page.flags?.[MODULE_ID]?.creationRequest?.id === "CancelledCreate01");
    assert.equal(receipts.length, 1, "the receipt-bearing page is preserved");
    assert.equal(w.serverLayout.system.cards[receipts[0].id], undefined);

    w.aliceClient.onLayoutWrite = null;
    const retry = await w.startReply(w.aliceClient, createMessage(
      "CancelledCreate01", 200, 200, { boardId: "a" }
    ));
    assert.equal(retry.type, "noteCreated");
    assert.equal(retry.noteId, receipts[0].id, "retry repairs the same page");
    assert.ok(w.serverLayout.system.cards[retry.noteId]);
    assertValidMembership(w.serverLayout.system.cards[retry.noteId],
      w.serverLayout.system.subBoards);
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("expiry during create page creation refuses the stale card and keeps the receipt", async () => {
  const w = await setupWorld();
  try {
    let created = false;
    w.aliceClient.onCreate = async () => {
      if (created) return;
      created = true;
      w.clock.now += BOARD_GEOMETRY_TTL_MS + 1;
    };
    const first = await w.startReply(w.aliceClient, createMessage(
      "ExpiredCreate001", 200, 200, { boardId: "a" }
    ));
    assert.equal(first.type, "noteCreateRejected");
    assertNoReservations(w);
    const receipts = [...w.serverShared.pages.values()].filter(page =>
      page.flags?.[MODULE_ID]?.creationRequest?.id === "ExpiredCreate001");
    assert.equal(receipts.length, 1);
    assert.equal(w.serverLayout.system.cards[receipts[0].id], undefined,
      "no card is written after the lease expires");

    w.aliceClient.onCreate = null;
    const retry = await w.startReply(w.aliceClient, createMessage(
      "ExpiredCreate001", 200, 200, { boardId: "a" }
    ));
    assert.equal(retry.type, "noteCreated");
    assert.equal(retry.noteId, receipts[0].id);
    assert.ok(w.serverLayout.system.cards[retry.noteId]);
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("interrupted create retry refuses stale board and repairs after a fresh cache", async () => {
  const w = await setupWorld();
  try {
    let failed = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (!failed && Object.keys(changes).some(key => key.startsWith("system.cards."))) {
        failed = true;
        return null;
      }
      return write();
    };
    const first = await w.startReply(w.aliceClient, createMessage(
      "RetryFresh000001", 200, 200, { boardId: "a" }
    ));
    assert.equal(first.type, "noteCreateRejected");
    const receipt = [...w.serverShared.pages.values()].find(page =>
      page.flags?.[MODULE_ID]?.creationRequest?.id === "RetryFresh000001");
    assert.ok(receipt);
    assert.equal(w.serverLayout.system.cards[receipt.id], undefined);
    w.aliceClient.onLayoutWrite = null;

    const moved = await w.startWrite(w.bobClient, boardMessage({
      action: "move", id: "a", dx: 2000, dy: 0
    }));
    assert.equal(moved, true);
    const staleRetry = await w.startReply(w.aliceClient, createMessage(
      "RetryFresh000001", 200, 200, { boardId: "a" }
    ));
    assert.equal(staleRetry.type, "noteCreateRejected",
      "stale local board refuses recovery before writing a card");
    assert.equal(w.serverLayout.system.cards[receipt.id], undefined);
    const receiptCount = [...w.serverShared.pages.values()].filter(page =>
      page.flags?.[MODULE_ID]?.creationRequest?.id === "RetryFresh000001").length;
    assert.equal(receiptCount, 1);
    assertNoReservations(w);

    w.syncClients();
    const freshRetry = await w.startReply(w.aliceClient, createMessage(
      "RetryFresh000001", 2200, 200, { boardId: "a" }
    ));
    assert.equal(freshRetry.type, "noteCreated");
    assert.equal(freshRetry.noteId, receipt.id);
    assert.equal(w.serverLayout.system.cards[receipt.id].boardId, "a");
    assertValidMembership(w.serverLayout.system.cards[receipt.id],
      w.serverLayout.system.subBoards);
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("restore refuses stale board caches and recovers after a partial restore", async () => {
  const w = await setupWorld();
  try {
    const card = savedCard(100, 100, "a");
    const deleted = {
      at: w.clock.now, by: ALICE_ID, undoId: "RestoreUndo00001", lastCard: card
    };
    const page = await w.createServerPage({
      _id: "RestoreNote00001",
      name: "jn-note-RestoreNote00001",
      type: `${MODULE_ID}.note`,
      system: noteSystem({ body: "# Restore target", deleted })
    });
    assert.ok(page);

    // Pause the marker clear to produce a recoverable partial restore.
    let failClear = true;
    w.aliceClient.onPageWrite = async (changes, { write }) => {
      if (failClear && Object.hasOwn(changes, "system.deleted")) {
        failClear = false;
        throw new Error("marker clear rejected");
      }
      return write();
    };
    const first = await w.startReply(w.aliceClient, { type: "restoreNote", noteId: page.id });
    assert.equal(first.type, "noteRestorePartial");
    assert.equal(first.partial, true);
    assert.deepEqual(first.applied, { card: true, page: false });
    assert.ok(w.serverLayout.system.cards[page.id]);
    assert.ok(w.serverShared.pages.get(page.id).system.deleted);
    assertNoReservations(w);
    w.aliceClient.onPageWrite = null;

    // Move the board on the server; Alice's cache is stale and retry must refuse it.
    w.syncClient(w.bobClient);
    const moved = await w.startWrite(w.bobClient, boardMessage({
      action: "move", id: "a", dx: 2000, dy: 0
    }));
    assert.equal(moved, true);
    const staleRetry = await w.startReply(w.aliceClient, { type: "restoreNote", noteId: page.id });
    assert.equal(staleRetry.type, "noteRestoreRejected");
    assert.equal(staleRetry.ok, false);
    assert.ok(w.serverShared.pages.get(page.id).system.deleted,
      "stale cache refusal leaves the trash marker recoverable");
    assertNoReservations(w);

    w.syncClients();
    const restored = await w.startReply(w.aliceClient, { type: "restoreNote", noteId: page.id });
    assert.equal(restored.type, "noteRestoreApplied");
    assert.equal(w.serverShared.pages.get(page.id).system.deleted, null);
    assertValidMembership(w.serverLayout.system.cards[page.id],
      w.serverLayout.system.subBoards);
    assertNoReservations(w);

    const history = directHistoryState({ userId: ALICE_ID, shared: w.aliceClient.shared });
    assert.equal(history.canUndo, true, "only the confirmed restore enters history");
  } finally {
    w.restore();
  }
});

test("fresh restore refuses a board deleted after the local cache snapshot", async () => {
  const w = await setupWorld();
  try {
    const page = await w.createServerPage({
      _id: "DeletedBoardNot1",
      name: "jn-note-DeletedBoardNot1",
      type: `${MODULE_ID}.note`,
      system: noteSystem({
        body: "# Gone board", deleted: {
          at: w.clock.now, by: ALICE_ID, lastCard: savedCard(100, 100, "a")
        }
      })
    });
    const deleted = await w.startWrite(w.bobClient, boardMessage({
      action: "delete", id: "a"
    }));
    assert.equal(deleted, true);
    const beforeWrites = w.aliceClient.layoutWrites.length;
    const refused = await w.startReply(w.aliceClient, { type: "restoreNote", noteId: page.id });
    assert.equal(refused.type, "noteRestoreRejected");
    assert.equal(refused.failed.reason, "missingBoard");
    assert.ok(w.serverShared.pages.get(page.id).system.deleted);
    assert.equal(w.serverLayout.system.cards[page.id], undefined);
    assert.ok(w.aliceClient.layoutWrites.length > beforeWrites,
      "guard acquisition happened before the fresh destination refusal");
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("expired restore lease after the card write reports partial and retries cleanly", async () => {
  const w = await setupWorld();
  try {
    const page = await w.createServerPage({
      _id: "ExpiredRestore01",
      name: "jn-note-ExpiredRestore01",
      type: `${MODULE_ID}.note`,
      system: noteSystem({
        body: "# Expiring restore", deleted: {
          at: w.clock.now, by: ALICE_ID, lastCard: savedCard(100, 100, "a")
        }
      })
    });
    let expiredOnce = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      if (!expiredOnce && Object.keys(changes).some(key => key.startsWith("system.cards."))) {
        expiredOnce = true;
        w.clock.now += BOARD_GEOMETRY_TTL_MS + 1;
      }
      return result;
    };
    const first = await w.startReply(w.aliceClient, { type: "restoreNote", noteId: page.id });
    assert.equal(expiredOnce, true);
    assert.equal(first.type, "noteRestorePartial");
    assert.deepEqual(first.applied, { card: true, page: false });
    assert.ok(w.serverShared.pages.get(page.id).system.deleted);
    assert.ok(w.serverLayout.system.cards[page.id]);
    assertNoReservations(w);
    w.aliceClient.onLayoutWrite = null;

    const retry = await w.startReply(w.aliceClient, { type: "restoreNote", noteId: page.id });
    assert.equal(retry.type, "noteRestoreApplied");
    assert.equal(retry.cardReused, true);
    assert.equal(w.serverShared.pages.get(page.id).system.deleted, null);
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("geometry delete completes first and the waiting create refuses without a page", async () => {
  const w = await setupWorld();
  try {
    const held = deferred();
    w.bobClient.onLayoutWrite = async (changes, { write }) => {
      const isBoardDelete = Object.keys(changes).some(key =>
        key.startsWith("system.subBoards.-="));
      if (isBoardDelete) {
        await held.promise;
        return write();
      }
      return write();
    };
    const deletePending = w.startWrite(w.bobClient, boardMessage({
      action: "delete", id: "a"
    }));
    await waitFor(() => w.bobClient.layoutWrites.some(changes =>
      Object.keys(changes).some(key => key.startsWith("system.subBoards.-="))),
    "held geometry commit");
    const beforePages = w.serverShared.pages.size;
    const createPending = w.startReply(w.aliceClient, createMessage(
      "DeleteWinsCreate1", 200, 200, { boardId: "a" }
    ));
    await waitFor(() => w.aliceClient.layoutWrites.length >= 1);
    held.resolve();
    assert.equal(await deletePending, true);
    const reply = await createPending;
    assert.equal(reply.type, "noteCreateRejected");
    assert.equal(w.serverShared.pages.size, beforePages,
      "a refused create leaves no page from the deleted board");
    assert.deepEqual(w.serverLayout.system.subBoards, {});
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("restore waits for geometry, then refuses a board moved by the winner", async () => {
  const w = await setupWorld();
  try {
    const page = await w.createServerPage({
      _id: "MovedRestore0001",
      name: "jn-note-MovedRestore0001",
      type: `${MODULE_ID}.note`,
      system: noteSystem({
        body: "# Moved board", deleted: {
          at: w.clock.now, by: ALICE_ID, lastCard: savedCard(100, 100, "a")
        }
      })
    });
    const held = deferred();
    w.bobClient.onLayoutWrite = async (changes, { write }) => {
      if (Object.hasOwn(changes, "system.subBoards.a.x")) {
        await held.promise;
        return write();
      }
      return write();
    };
    const movePending = w.startWrite(w.bobClient, boardMessage({
      action: "move", id: "a", dx: 2000, dy: 0
    }));
    await waitFor(() => w.bobClient.layoutWrites.some(changes =>
      Object.hasOwn(changes, "system.subBoards.a.x")), "held board move");
    const restorePending = w.startReply(w.aliceClient, { type: "restoreNote", noteId: page.id });
    await waitFor(() => w.aliceClient.layoutWrites.length >= 1);
    held.resolve();
    assert.equal(await movePending, true);
    const reply = await restorePending;
    assert.equal(reply.type, "noteRestoreRejected");
    assert.equal(reply.ok, false);
    assert.ok(w.serverShared.pages.get(page.id).system.deleted,
      "trash stays recoverable after a stale destination refusal");
    assert.equal(w.serverLayout.system.cards[page.id], undefined);
    assert.equal(w.serverLayout.system.subBoards.a.x, 2000);
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("failed membership write releases only its own key and preserves a foreign member", async () => {
  const w = await setupWorld();
  try {
    const foreign = {
      kind: BOARD_RESERVATION_MEMBERSHIP,
      by: BOB_ID, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    w.serverLayout.flags = {
      [MODULE_ID]: {
        [BOARD_GEOMETRY_RESERVATIONS_KEY]: { ForeignMember001: foreign }
      }
    };
    w.syncClients();
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (Object.keys(changes).some(key => key.startsWith("system.cards."))) {
        throw new Error("synthetic card failure");
      }
      return write();
    };
    const originalError = console.error;
    console.error = () => {};
    let reply;
    try {
      reply = await w.startReply(w.aliceClient, createMessage(
        "OwnReleaseOnly01", 200, 200, { boardId: "a" }
      ));
    } finally {
      console.error = originalError;
    }
    assert.equal(reply.type, "noteCreateRejected");
    assert.deepEqual(w.reservations(), { ForeignMember001: foreign },
      "the failed operation removed only its own reservation key");
  } finally {
    w.restore();
  }
});

test("keyed membership claims validate bounded member identities without writing on bad input", async () => {
  const w = await setupWorld();
  try {
    const badMembers = [
      "cards:n",
      [],
      Array.from({ length: 201 }, (_, index) => ({ kind: "cards", id: `m${index}` })),
      [{ kind: "boards", id: "a" }],
      [{ kind: "cards", id: "bad.id" }],
      [{ kind: "cards", id: "n" }, { kind: "cards", id: "n" }],
      [{ kind: "cards", id: "n", extra: true }],
      [{ kind: "cards" }]
    ];
    for (const members of badMembers) {
      const result = await acquireBoardReservation(
        w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
        { kind: BOARD_RESERVATION_MEMBERSHIP, members }
      );
      assert.equal(result.ok, false, JSON.stringify(members));
      assert.equal(result.reason, "invalidMembers");
    }
    const geometryWithMembers = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_GEOMETRY, members: [{ kind: "cards", id: "n" }] }
    );
    assert.equal(geometryWithMembers.ok, false);
    assert.equal(geometryWithMembers.reason, "invalidMembers");
    assert.equal(w.aliceClient.layoutWrites.length, 0,
      "invalid member input refuses before publishing any reservation");
    assertNoReservations(w);

    const valid = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP,
        members: [{ kind: "pins", id: "p2" }, { kind: "cards", id: "n1" }] }
    );
    assert.equal(valid.ok, true);
    assert.deepEqual(w.reservations()[valid.key].members, [
      { kind: "cards", id: "n1" }, { kind: "pins", id: "p2" }
    ], "member identities live in the reservation record data with no member flag paths");
    assert.ok(Object.keys(w.reservations()).every(key => key !== "cards:n1"));
    assert.equal(await releaseBoardReservation(w.aliceClient.layout, valid.key), true);
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("keyed membership claims coexist for disjoint sets and conflict for overlapping sets", async () => {
  const w = await setupWorld({
    boards: { a: board(), b: board(1400, 0) }
  });
  try {
    const keyed = {
      kind: BOARD_RESERVATION_MEMBERSHIP,
      by: BOB_ID, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS,
      members: [{ kind: "cards", id: "n1" }]
    };
    w.serverLayout.flags = {
      [MODULE_ID]: { [BOARD_GEOMETRY_RESERVATIONS_KEY]: { KeyedForeign0001: keyed } }
    };
    w.syncClients();

    const beforeDisjoint = w.aliceClient.layoutWrites.length;
    const disjoint = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, members: [{ kind: "cards", id: "n2" }] }
    );
    assert.equal(disjoint.ok, true, "disjoint keyed membership reservations coexist");
    assert.ok(w.aliceClient.layoutWrites.length > beforeDisjoint);
    assert.ok(w.reservations()[disjoint.key]);
    assert.ok(w.reservations().KeyedForeign0001);
    assert.equal(await releaseBoardReservation(w.aliceClient.layout, disjoint.key), true);

    const beforeOverlap = w.aliceClient.layoutWrites.length;
    const overlap = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, members: [{ kind: "cards", id: "n1" }],
        preflight: true }
    );
    assert.equal(overlap.ok, false);
    assert.equal(overlap.reason, "conflict");
    assert.equal(w.aliceClient.layoutWrites.length, beforeOverlap,
      "an overlapping preflight conflict publishes nothing");

    const unkeyed = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, preflight: true }
    );
    assert.equal(unkeyed.ok, true, "unkeyed create/restore claims remain compatible with keyed members");
    assert.equal(await releaseBoardReservation(w.aliceClient.layout, unkeyed.key), true);

    const geometryBefore = w.aliceClient.layoutWrites.length;
    const geometry = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_GEOMETRY, preflight: true }
    );
    assert.equal(geometry.ok, false);
    assert.equal(geometry.reason, "conflict");
    assert.equal(w.aliceClient.layoutWrites.length, geometryBefore,
      "geometry conflicts with a live keyed membership claim");

    const { members: _reservedMembers, ...unkeyedRecord } = keyed;
    w.serverLayout.flags = {
      [MODULE_ID]: { [BOARD_GEOMETRY_RESERVATIONS_KEY]: {
        KeyedForeign0001: unkeyedRecord
      } }
    };
    w.syncClients();
    const keyedAgainstUnkeyed = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, members: [{ kind: "cards", id: "n1" }],
        preflight: true }
    );
    assert.equal(keyedAgainstUnkeyed.ok, true,
      "a keyed claim coexists with an unkeyed membership claim");
    assert.equal(await releaseBoardReservation(w.aliceClient.layout, keyedAgainstUnkeyed.key), true);
  } finally {
    w.restore();
  }
});

test("live membership blocks board geometry history replay without consuming the step", async () => {
  const w = await setupWorld();
  try {
    clearDirectHistory({ userId: ALICE_ID, shared: w.aliceClient.shared });
    const created = await w.startWrite(w.aliceClient, boardMessage({
      action: "create", id: "c", board: board(3000, 0, 1200, 900, "C")
    }));
    assert.equal(created, true);
    assert.equal(directHistoryState({
      userId: ALICE_ID, shared: w.aliceClient.shared
    }).canUndo, true);

    const foreign = {
      kind: BOARD_RESERVATION_MEMBERSHIP,
      by: BOB_ID, at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS
    };
    w.serverLayout.flags = {
      [MODULE_ID]: {
        [BOARD_GEOMETRY_RESERVATIONS_KEY]: { HistoryMember001: foreign }
      }
    };
    w.syncClients();
    const notices = [];
    const replayed = await replayDirectHistory("undo", {
      userId: ALICE_ID, shared: w.aliceClient.shared,
      notify: message => notices.push(message)
    });
    assert.equal(replayed, false, "geometry replay cannot enter while membership is live");
    assert.ok(w.serverLayout.system.subBoards.c, "the board creation is unchanged");
    assert.deepEqual(w.reservations(), { HistoryMember001: foreign },
      "the foreign membership claim is respected untouched");
    assert.equal(directHistoryState({
      userId: ALICE_ID, shared: w.aliceClient.shared
    }).canUndo, true, "refused replay keeps the history step available");
    assert.ok(notices.length > 0);

    w.serverLayout.flags = {};
    w.syncClients();
    assert.equal(await replayDirectHistory("undo", {
      userId: ALICE_ID, shared: w.aliceClient.shared,
      notify: () => {}
    }), true);
    assert.equal(w.serverLayout.system.subBoards.c, undefined);
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("simultaneous move and delete serialize without a stranded or recreated card", async () => {
  const w = await setupWorld();
  try {
    const noteId = "MoveDeleteNote01";
    await w.createServerPage({
      _id: noteId,
      name: `jn-note-${noteId}`,
      type: `${MODULE_ID}.note`,
      system: noteSystem({ body: "# Move delete race" })
    });
    w.serverLayout.system.cards[noteId] = savedCard(100, 100, "a");
    w.syncClients();
    const reached = deferred();
    const release = deferred();
    let held = false;
    w.bobClient.onLayoutWrite = async (changes, { write }) => {
      if (!held && Object.hasOwn(changes, `system.cards.${noteId}.x`)) {
        held = true;
        reached.resolve();
        await release.promise;
      }
      return write();
    };
    const moveTask = w.startWrite(w.bobClient, { type: "moveCard", noteId, x: 700, y: 700 });
    await reached.promise;
    const aliceWrites = w.aliceClient.layoutWrites.length;
    const deleteTask = w.startReply(w.aliceClient, { type: "deleteNote", noteId });
    await waitFor(() => w.aliceClient.layoutWrites.length > aliceWrites,
      "delete claim attempt");
    release.resolve();
    const [moved, deleted] = await Promise.all([moveTask, deleteTask]);
    assert.equal(moved, true);
    assert.equal(deleted.type, "noteDeleteApplied");
    const marker = w.serverShared.pages.get(noteId).system.deleted;
    assert.ok(marker, "the note is trashed after the serialized move");
    assert.equal(w.serverLayout.system.cards[noteId], undefined);
    assert.equal(marker.lastCard.x, 700, "trash stores the moved card, not a stale position");
    const lateMove = await w.startWrite(w.bobClient, { type: "moveCard", noteId, x: 100, y: 100 });
    assert.equal(lateMove, false, "a late move cannot recreate a trashed card");
    assert.equal(w.serverLayout.system.cards[noteId], undefined);
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("deleteNote claim blocks simultaneous moveCard and leaves no recreated card", async () => {
  const w = await setupWorld();
  try {
    const noteId = "DeleteMoveNote02";
    await w.createServerPage({
      _id: noteId,
      name: `jn-note-${noteId}`,
      type: `${MODULE_ID}.note`,
      system: noteSystem({ body: "# Delete move race" })
    });
    w.serverLayout.system.cards[noteId] = savedCard(120, 140, "a");
    w.syncClients();
    const entered = deferred();
    const release = deferred();
    w.aliceClient.onPageWrite = async (changes, { serverPage, write }) => {
      if (serverPage.id === noteId && Object.hasOwn(changes, "system.deleted")) {
        entered.resolve();
        await release.promise;
      }
      return write();
    };
    const deleteTask = w.startReply(w.aliceClient, { type: "deleteNote", noteId });
    await entered.promise;
    const owned = Object.values(w.reservations()).filter(record => record.by === ALICE_ID);
    assert.equal(owned.length, 1);
    assert.deepEqual(owned[0].members, [{ kind: "cards", id: noteId }]);
    const bobWrites = w.bobClient.layoutWrites.length;
    const moveTask = w.startWrite(w.bobClient, { type: "moveCard", noteId, x: 800, y: 800 });
    await waitFor(() => w.bobClient.layoutWrites.length > bobWrites, "move claim attempt");
    release.resolve();
    const [deleted, moved] = await Promise.all([deleteTask, moveTask]);
    assert.equal(deleted.type, "noteDeleteApplied");
    assert.equal(moved, false);
    assert.ok(w.serverShared.pages.get(noteId).system.deleted);
    assert.equal(w.serverLayout.system.cards[noteId], undefined);
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("restore card-reuse retry holds its keyed claim against a competing delete", async () => {
  const w = await setupWorld();
  try {
    const noteId = "RestoreDelete001";
    await w.createServerPage({
      _id: noteId,
      name: `jn-note-${noteId}`,
      type: `${MODULE_ID}.note`,
      system: noteSystem({
        body: "# Restore race",
        deleted: {
          at: w.clock.now, by: ALICE_ID, undoId: "RestoreRace00001",
          lastCard: savedCard(100, 100, "a")
        }
      })
    });
    w.syncClients();
    let failClear = true;
    w.aliceClient.onPageWrite = async (changes, { write }) => {
      if (failClear && Object.hasOwn(changes, "system.deleted")) {
        failClear = false;
        throw new Error("injected marker clear failure");
      }
      return write();
    };
    const partial = await w.startReply(w.aliceClient, { type: "restoreNote", noteId });
    assert.equal(partial.type, "noteRestorePartial");
    assert.ok(w.serverShared.pages.get(noteId).system.deleted);
    assert.ok(w.serverLayout.system.cards[noteId]);
    w.aliceClient.onPageWrite = null;
    w.syncClients();

    const entered = deferred();
    const release = deferred();
    w.aliceClient.onPageWrite = async (changes, { serverPage, write }) => {
      if (serverPage.id === noteId && Object.hasOwn(changes, "system.deleted")) {
        entered.resolve();
        await release.promise;
      }
      return write();
    };
    const restoreTask = w.startReply(w.aliceClient, { type: "restoreNote", noteId });
    await entered.promise;
    const owned = Object.values(w.reservations()).filter(record => record.by === ALICE_ID);
    assert.equal(owned.length, 1);
    assert.deepEqual(owned[0].members, [{ kind: "cards", id: noteId }],
      "card-reuse restore still holds the per-card claim");
    const bobWrites = w.bobClient.layoutWrites.length;
    const deleteTask = w.startReply(w.bobClient, { type: "deleteNote", noteId });
    await waitFor(() => w.bobClient.layoutWrites.length > bobWrites,
      "competing delete claim attempt");
    release.resolve();
    const [restored, removed] = await Promise.all([restoreTask, deleteTask]);
    assert.equal(restored.type, "noteRestoreApplied");
    assert.equal(removed.type, "noteDeleteRejected",
      "the competing delete cannot remove the card after restore wins");
    assert.equal(w.serverShared.pages.get(noteId).system.deleted, null);
    assert.ok(w.serverLayout.system.cards[noteId],
      "the restored live note keeps its card");
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});

test("restoreNote keyed claim serializes against same-card history replay", async () => {
  const w = await setupWorld();
  try {
    const noteId = "RestoreHistory01";
    await w.createServerPage({
      _id: noteId,
      name: `jn-note-${noteId}`,
      type: `${MODULE_ID}.note`,
      system: noteSystem({ body: "# History restore race" })
    });
    w.serverLayout.system.cards[noteId] = savedCard(100, 100, "a");
    w.syncClients();
    clearDirectHistory({ userId: ALICE_ID, shared: w.aliceClient.shared });
    const removed = await w.startReply(w.aliceClient, {
      type: "deleteNote", noteId, undoId: "HistoryUndo00001"
    });
    assert.equal(removed.type, "noteDeleteApplied");
    assert.equal(directHistoryState({
      userId: ALICE_ID, shared: w.aliceClient.shared
    }).canUndo, true);

    const entered = deferred();
    const release = deferred();
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (Object.hasOwn(changes, `system.cards.${noteId}`)) {
        entered.resolve();
        await release.promise;
      }
      return write();
    };
    const restoreTask = w.startReply(w.aliceClient, { type: "restoreNote", noteId });
    await entered.promise;
    const owned = Object.values(w.reservations()).filter(record => record.by === ALICE_ID);
    assert.equal(owned.length, 1);
    assert.deepEqual(owned[0].members, [{ kind: "cards", id: noteId }]);
    const writesBefore = w.aliceClient.layoutWrites.length;
    const notices = [];
    const historyTask = replayDirectHistory("undo", {
      userId: ALICE_ID, shared: w.aliceClient.shared,
      notify: message => notices.push(message)
    });
    await waitFor(() => w.aliceClient.layoutWrites.length > writesBefore,
      "history claim attempt");
    release.resolve();
    const [restored, replayed] = await Promise.all([restoreTask, historyTask]);
    assert.equal(restored.type, "noteRestoreApplied");
    assert.equal(replayed, false, "competing history replay refuses while the claim is held");
    assert.equal(w.serverShared.pages.get(noteId).system.deleted, null);
    assert.ok(w.serverLayout.system.cards[noteId]);
    assertNoReservations(w);
    w.aliceClient.onLayoutWrite = null;
  } finally {
    w.restore();
  }
});

test("deleteNote without undoId accepts Foundry-canonical null on the first write", async () => {
  const w = await setupWorld();
  try {
    const noteId = "FoundryNullUndo1";
    const page = await w.createServerPage({
      _id: noteId,
      name: `jn-note-${noteId}`,
      type: `${MODULE_ID}.note`,
      system: noteSystem({ body: "# Canonical trash marker" })
    });
    w.serverLayout.system.cards[noteId] = savedCard(100, 100, "a");
    w.syncClients();
    const originalUpdate = page.update.bind(page);
    page.update = async (changes, options) => {
      const result = await originalUpdate(changes, options);
      if (result !== null && result !== false && page.system?.deleted
          && !Object.hasOwn(page.system.deleted, "undoId")) {
        page.system.deleted.undoId = null;
      }
      return result;
    };
    try {
      const outcome = await w.startReply(w.aliceClient, { type: "deleteNote", noteId });
      assert.equal(outcome.type, "noteDeleteApplied",
        "the first write must not degrade to a partial conflict");
      assert.equal(outcome.ok, true);
      assert.equal(outcome.partial, false);
      assert.deepEqual(outcome.applied, { page: true, card: true });
      assert.equal(page.system.deleted.undoId, null);
      assert.equal(w.serverLayout.system.cards[noteId], undefined);
      assertNoReservations(w);
    } finally {
      page.update = originalUpdate;
    }
  } finally {
    w.restore();
  }
});

test("stale delete retry after a peer restore refuses and preserves the restored card", async () => {
  const w = await setupWorld();
  try {
    const noteId = "RestoredDontDie1";
    const page = await w.createServerPage({
      _id: noteId,
      name: `jn-note-${noteId}`,
      type: `${MODULE_ID}.note`,
      system: noteSystem({ body: "# Restore race" })
    });
    w.serverLayout.system.cards[noteId] = savedCard(100, 100, "a");
    w.syncClients();

    let failedCard = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (!failedCard && Object.hasOwn(changes, `system.cards.-=${noteId}`)) {
        failedCard = true;
        throw new Error("injected card removal failure");
      }
      return write();
    };
    const partial = await w.startReply(w.aliceClient, {
      type: "deleteNote", noteId, undoId: "StaleDelete00001"
    });
    assert.equal(partial.type, "noteDeletePartial");
    assert.ok(w.serverShared.pages.get(noteId).system.deleted);
    assert.ok(w.serverLayout.system.cards[noteId]);
    assert.ok(w.aliceClient.layout.system.cards[noteId],
      "Alice's stale cache still has the failed-removal card");
    assert.ok(w.serverShared.pages.get(noteId).system.deleted);
    w.aliceClient.onLayoutWrite = null;

    w.syncClient(w.bobClient);
    const restored = await w.startReply(w.bobClient, { type: "restoreNote", noteId });
    assert.equal(restored.type, "noteRestoreApplied");
    assert.equal(w.serverShared.pages.get(noteId).system.deleted, null);
    assert.ok(w.serverLayout.system.cards[noteId]);
    assert.ok(w.aliceClient.shared.pages.get(noteId).system.deleted,
      "Alice has not observed the peer restore");
    clearDirectHistory({ userId: ALICE_ID, shared: w.aliceClient.shared });

    const stale = await w.startReply(w.aliceClient, {
      type: "deleteNote", noteId, undoId: "StaleDelete00001"
    });
    assert.equal(stale.type, "noteDeleteRejected",
      "a stale delete retry must not remove a restored note's card");
    assert.equal(w.serverShared.pages.get(noteId).system.deleted, null);
    assert.ok(w.serverLayout.system.cards[noteId],
      "the restored card is preserved");
    assert.equal(page.system.deleted, null);
    assert.equal(directHistoryState({
      userId: ALICE_ID, shared: w.aliceClient.shared
    }).canUndo, false, "the refused stale delete creates no phantom history step");
    assertNoReservations(w);
  } finally {
    w.restore();
  }
});
