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
  BOARD_GEOMETRY_RESERVATIONS_KEY, BOARD_GEOMETRY_TTL_MS, BOARD_RESERVATION_MEMBERSHIP
} from "../scripts/socket/direct-board-guard.mjs";
import { buildClipboardTransfer } from "../scripts/private-transfer.mjs";
import { sharedSourceExpectation } from "../scripts/clipboard-model.mjs";
import { privateStore } from "../scripts/store/private-store.mjs";
import { makeNoteOnTestBoard } from "./board-fixtures.mjs";

const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};
const ALICE_ID = "ClipGuardAlice01";
const BOB_ID = "ClipGuardBob0001";
const GM_ID = "ClipGuardGM00001";
let socket = null;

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

function noteSystem(body, authorId = ALICE_ID) {
  return {
    schemaVersion: 2, body, revision: 0, layout: "plain", skin: { ...SKIN },
    attachment: {
      mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
    },
    links: [], authorId, createdAt: 1, updatedAt: 1, deleted: null, lastSave: null
  };
}

async function setupWorld({
  boards = { dest: board(0, 0, "Dest"), src: board(1400, 0, "Src") },
  notes = [{ id: "ClipSourceNote01", body: "clipboard source" }],
  cards = { ClipSourceNote01: card(1500, 100, "src") },
  pins = {},
  labels = {},
  databaseMode = "single"
} = {}) {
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
  serverLayout.system.cards = structuredClone(cards);
  serverLayout.system.pins = structuredClone(pins);
  serverLayout.system.labels = structuredClone(labels);
  serverLayout.system.pinLinks = {};
  const originalJournal = game.journal;
  const originalDatabase = JournalEntryPage.database;
  const originalCreate = JournalEntryPage.create;
  for (const entry of notes) {
    await originalCreate.call(JournalEntryPage, {
      _id: entry.id,
      name: `jn-note-${entry.id}`,
      type: `${MODULE_ID}.note`,
      ownership: { default: -1, [ALICE_ID]: 3, [BOB_ID]: 3, [GM_ID]: 3 },
      system: noteSystem(entry.body, entry.authorId ?? ALICE_ID)
    }, { parent: serverShared, keepId: true });
  }

  const clients = new Map();
  const clientsByShared = new Map();
  let activeClient = null;
  let databaseHook = null;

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
      if (databaseHook) {
        const result = await databaseHook(id);
        if (result !== undefined) return result;
      }
      if (databaseMode === "broad") {
        // Real Foundry ignores the embedded-parent id filter and answers with every page.
        return [...serverShared.pages.values()].map(detachedSnapshot);
      }
      const page = id === serverLayout.id ? serverLayout : serverShared.pages.get(id) ?? null;
      if (page) return [detachedSnapshot(page)];
      for (const entry of originalJournal?.values?.() ?? []) {
        const other = entry?.pages?.get?.(id) ?? null;
        if (other) return [detachedSnapshot(other)];
      }
      return [];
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
            client, live, serverPage, write
          });
          if (outcome !== undefined) return outcome;
        }
      } else {
        client.pageWrites.push({ id: serverPage.id, changes: structuredClone(changes) });
        if (client.onPageWrite) {
          const outcome = await client.onPageWrite(changes, {
            client, live, serverPage, write
          });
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
      layoutWrites: [], pageWrites: [], onLayoutWrite: null,
      onPageWrite: null, onCreate: null
    };
    clientsByShared.set(shared, client);
    for (const serverPage of serverShared.pages.values()) installPage(client, serverPage);
    client.layout = client.livePages.get(serverLayout.id);
    return client;
  }

  const aliceClient = makeClient(alice);
  const bobClient = makeClient(bob);
  clients.set(alice.id, aliceClient);
  clients.set(bob.id, bobClient);

  function addClient(user, { register = false } = {}) {
    const client = makeClient(user);
    if (register) clients.set(user.id, client);
    return client;
  }

  JournalEntryPage.create = async function create(data, { parent, keepId } = {}) {
    const client = clientsByShared.get(parent) ?? null;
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
  const syncClients = () => { for (const client of clientsByShared.values()) syncClient(client); };

  const reservations = () =>
    serverLayout.flags?.[MODULE_ID]?.[BOARD_GEOMETRY_RESERVATIONS_KEY] ?? {};
  const receipts = () => serverLayout.flags?.[MODULE_ID]?.clipboardReceipts ?? {};

  const startReply = (client, message) => {
    game.user = client.user;
    activeClient = client;
    return socket.requestEditReply(message);
  };
  const startWrite = (client, message) => {
    game.user = client.user;
    activeClient = client;
    return socket.requestWrite(message);
  };

  async function createServerPage(data) {
    const page = await originalCreate.call(JournalEntryPage, data, {
      parent: serverShared, keepId: true
    });
    return page;
  }

  const restore = () => {
    if (originalJournal === undefined) delete game.journal;
    else game.journal = originalJournal;
    if (originalDatabase === undefined) delete JournalEntryPage.database;
    else JournalEntryPage.database = originalDatabase;
    JournalEntryPage.create = originalCreate;
  };

  const reservationPublishKey = changes => Object.keys(changes).find(key =>
    key.startsWith(`flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.`)
    && !key.includes(".-="));

  return {
    env, gm, alice, bob, containers, serverShared, serverLayout, clock,
    aliceClient, bobClient, addClient, clientsByShared,
    reservations, receipts, reservationPublishKey, syncClient, syncClients,
    setDatabaseHook: hook => { databaseHook = hook; },
    startReply, startWrite, createServerPage, restore, originalCreate
  };
}

function pasteRequest(operationId, transfer, x, y, extra = {}) {
  return {
    type: "clipboardPasteShared", operationId, transfer,
    placement: { x, y }, offset: { x: 0, y: 0 }, ...extra
  };
}

const turn = () => new Promise(resolve => setImmediate(resolve));

async function waitFor(predicate, label = "condition") {
  for (let index = 0; index < 10000; index += 1) {
    if (predicate()) return;
    await turn();
  }
  throw new Error(`${label} was not reached`);
}

test("stale independent cache cannot paste onto a destination board deleted by a peer", async () => {
  const w = await setupWorld();
  try {
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
    assert.equal(await w.startWrite(w.bobClient, {
      type: "visualBoard", action: "delete", id: "dest"
    }), true);
    assert.equal(w.serverLayout.system.subBoards.dest, undefined);
    const beforePages = w.serverShared.pages.size;
    const reply = await w.startReply(
      w.aliceClient, pasteRequest("StaleDeletePaste1", transfer, 100, 100)
    );
    assert.equal(reply.type, "clipboardRejected", "a stale destination must not apply");
    assert.equal(w.serverShared.pages.size, beforePages,
      "no page is created for a deleted destination board");
    assert.deepEqual(w.receipts(), {}, "no pending or applied receipt is written");
    assert.deepEqual(Object.keys(w.reservations()), []);
    for (const card of Object.values(w.serverLayout.system.cards ?? {})) {
      if (card?.boardId) {
        assert.ok(w.serverLayout.system.subBoards[card.boardId],
          "no pasted card points at the deleted board");
      }
    }
  } finally {
    w.restore();
  }
});

test("stale independent cache cannot paste onto a destination board moved by a peer", async () => {
  const w = await setupWorld();
  try {
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
    assert.equal(await w.startWrite(w.bobClient, {
      type: "visualBoard", action: "move", id: "dest", dx: 3000, dy: 0
    }), true);
    assert.equal(w.serverLayout.system.subBoards.dest.x, 3000);
    const beforePages = w.serverShared.pages.size;
    const reply = await w.startReply(
      w.aliceClient, pasteRequest("StaleMovePaste001", transfer, 100, 100)
    );
    assert.equal(reply.type, "clipboardRejected", "a moved destination must not be used from cache");
    assert.equal(w.serverShared.pages.size, beforePages,
      "no page is created for a stale board position");
    assert.deepEqual(w.receipts(), {}, "no pending or applied receipt is written");
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("stale independent cache cannot paste onto a resized destination board", async () => {
  const w = await setupWorld();
  try {
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
    assert.equal(await w.startWrite(w.bobClient, {
      type: "visualBoard", action: "resize", id: "dest", width: 800, height: 900
    }), true);
    assert.equal(w.serverLayout.system.subBoards.dest.width, 800);
    const beforePages = w.serverShared.pages.size;
    const reply = await w.startReply(
      w.aliceClient, pasteRequest("StaleResizePaste01", transfer, 100, 100)
    );
    assert.equal(reply.type, "clipboardRejected");
    assert.equal(w.serverShared.pages.size, beforePages);
    assert.deepEqual(w.receipts(), {});
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("after paste wins, stale board delete/move/resize actions are refused with no orphan card", async () => {
  for (const action of [
    { action: "delete", id: "dest" },
    { action: "move", id: "dest", dx: 3000, dy: 0 },
    { action: "resize", id: "dest", width: 800, height: 900 }
  ]) {
    const w = await setupWorld();
    try {
      const transfer = buildClipboardTransfer({
        kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
      }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
      const pasted = await w.startReply(
        w.aliceClient, pasteRequest("PasteWins0000001", transfer, 100, 100)
      );
      assert.equal(pasted.type, "clipboardPasteApplied");
      const pastedId = pasted.noteIds[0];
      assert.equal(await w.startWrite(w.bobClient, { type: "visualBoard", ...action }), false,
        `${action.action} cannot apply from Bob's stale cache`);
      assert.ok(w.serverLayout.system.subBoards.dest, "destination board stays");
      if (action.action === "move") assert.equal(w.serverLayout.system.subBoards.dest.x, 0);
      if (action.action === "resize") assert.equal(w.serverLayout.system.subBoards.dest.width, 1200);
      assert.ok(w.serverLayout.system.cards[pastedId]);
      assert.equal(w.serverLayout.system.cards[pastedId].boardId, "dest");
      assert.deepEqual(Object.keys(w.reservations()), []);
      assert.ok(w.receipts()[`${ALICE_ID}_PasteWins0000001`]?.verified);
    } finally {
      w.restore();
    }
  }
});

test("concurrent paste holds its membership claim while a peer delete attempts the board", async () => {
  const w = await setupWorld();
  try {
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
    const hold = Promise.withResolvers();
    const reached = Promise.withResolvers();
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (Object.keys(changes).some(key => key.startsWith("system.cards."))) {
        reached.resolve();
        await hold.promise;
      }
      return write();
    };
    const pasteTask = w.startReply(
      w.aliceClient, pasteRequest("PasteHoldsClaim01", transfer, 100, 100)
    );
    await reached.promise;
    assert.equal(Object.keys(w.reservations()).length, 1, "paste claim is live before its final write");
    const deleteTask = w.startWrite(w.bobClient, {
      type: "visualBoard", action: "delete", id: "dest"
    });
    await waitFor(() => w.bobClient.layoutWrites.some(w.reservationPublishKey),
      "peer geometry publish attempt");
    hold.resolve();
    const [pasted, deleted] = await Promise.all([pasteTask, deleteTask]);
    assert.equal(pasted.type, "clipboardPasteApplied");
    assert.equal(deleted, false, "an occupied destination cannot be deleted by a waiting peer");
    assert.ok(w.serverLayout.system.subBoards.dest);
    assert.equal(w.serverLayout.system.cards[pasted.noteIds[0]].boardId, "dest");
    assert.ok(w.serverLayout.system.subBoards[w.serverLayout.system.cards[pasted.noteIds[0]].boardId]);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("same-user independent cache replays one completed paste and rejects different intent", async () => {
  const w = await setupWorld();
  try {
    const staleAlice = w.addClient(w.alice);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
    const operationId = "ReplayPaste000001";
    const first = await w.startReply(
      w.aliceClient, pasteRequest(operationId, transfer, 100, 100)
    );
    assert.equal(first.type, "clipboardPasteApplied");
    const pagesAfterFirst = w.serverShared.pages.size;
    const cardsAfterFirst = Object.keys(w.serverLayout.system.cards).length;

    const replay = await w.startReply(
      staleAlice, pasteRequest(operationId, transfer, 100, 100)
    );
    assert.equal(replay.type, "clipboardPasteApplied");
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.noteIds, first.noteIds);
    assert.equal(w.serverShared.pages.size, pagesAfterFirst, "no duplicate page on replay");
    assert.equal(Object.keys(w.serverLayout.system.cards).length, cardsAfterFirst);
    assert.equal(staleAlice.layoutWrites.length, 0, "confirmed replay writes nothing");
    assert.equal(staleAlice.pageWrites.length, 0);

    const conflict = await w.startReply(
      staleAlice, pasteRequest(operationId, transfer, 300, 300)
    );
    assert.equal(conflict.type, "clipboardRejected");
    assert.equal(conflict.reason, "operation-conflict");
    assert.equal(w.serverShared.pages.size, pagesAfterFirst);
    assert.equal(staleAlice.layoutWrites.length, 0);
    assert.equal(staleAlice.pageWrites.length, 0);
  } finally {
    w.restore();
  }
});

test("same-user independent paste sessions serialize under contention with one destination", async () => {
  const w = await setupWorld();
  try {
    const secondAlice = w.addClient(w.alice);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
    const request = pasteRequest("ContendedPaste001", transfer, 100, 100);
    const [left, right] = await Promise.all([
      w.startReply(w.aliceClient, request),
      w.startReply(secondAlice, request)
    ]);
    assert.equal(left.type, "clipboardPasteApplied");
    assert.equal(right.type, "clipboardPasteApplied");
    assert.deepEqual(left.noteIds, right.noteIds);
    assert.ok(left.replayed === true || right.replayed === true,
      "the losing session replays the committed destination");
    assert.equal(w.serverShared.pages.filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === "ContendedPaste001").length,
    1, "contention never duplicates the page");
    assert.equal(w.serverLayout.system.cards[left.noteIds[0]].boardId, "dest");
    assert.ok(w.receipts()[`${ALICE_ID}_ContendedPaste001`]?.verified);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("stale cached verified paste receipt cannot report phantom success after a peer removes the destination", async () => {
  const w = await setupWorld();
  try {
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, ["ClipSourceNote01"], []);
    const operationId = "PhantomPhantom001";
    const request = pasteRequest(operationId, transfer, 100, 100, {
      sourceExpectation: expectation, sourceNoteIds: ["ClipSourceNote01"], sourceFreePinIds: []
    });
    const first = await w.startReply(w.aliceClient, request);
    assert.equal(first.type, "clipboardPasteApplied");
    assert.ok(w.receipts()[`${ALICE_ID}_${operationId}`]?.verified);
    const pastedId = first.noteIds[0];
    await w.serverLayout.update({ [`system.cards.-=${pastedId}`]: null });
    const pagesBefore = w.serverShared.pages.size;
    const replayed = await w.startReply(w.aliceClient, request);
    assert.equal(replayed.type, "clipboardRejected");
    assert.equal(replayed.reason, "destination-changed");
    assert.equal(w.serverShared.pages.size, pagesBefore, "no duplicate page replaces the deletion");
    assert.equal(w.serverLayout.system.cards[pastedId], undefined,
      "the peer deletion is respected");
    assert.equal(w.serverShared.pages.get("ClipSourceNote01").system.deleted, null,
      "no cut cleanup is implied by a stale cached receipt");
    const status = await w.startReply(w.aliceClient, {
      type: "clipboardStatus", operationId
    });
    assert.equal(status.type, "clipboardStatusResult");
    assert.equal(status.found, false, "stale cached receipt is not reported as applied");
    assert.equal(status.status, "partial-destination");
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("paste expiry after page creation keeps the partial page and retries without a duplicate", async () => {
  const w = await setupWorld();
  try {
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
    const operationId = "ExpiryPaste000001";
    const request = pasteRequest(operationId, transfer, 100, 100);
    let expired = false;
    w.aliceClient.onCreate = async () => {
      if (expired) return;
      expired = true;
      w.clock.now += BOARD_GEOMETRY_TTL_MS + 1;
    };
    const partial = await w.startReply(w.aliceClient, request);
    assert.equal(expired, true);
    assert.equal(partial.type, "clipboardRejected");
    assert.equal(partial.reason, "partial-destination");
    const marked = w.serverShared.pages.filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId);
    assert.equal(marked.length, 1, "the receipt-marked page is retained for repair");
    assert.equal(w.serverLayout.system.cards[marked[0].id], undefined,
      "no card is written after the lease expires");
    assert.equal(w.receipts()[`${ALICE_ID}_${operationId}`]?.type, "clipboardPastePending");
    assert.deepEqual(Object.keys(w.reservations()), []);

    w.aliceClient.onCreate = null;
    const repaired = await w.startReply(w.aliceClient, request);
    assert.equal(repaired.type, "clipboardPasteApplied");
    assert.deepEqual(repaired.noteIds, [marked[0].id]);
    assert.equal(w.serverLayout.system.cards[marked[0].id].x, 100);
    assert.equal(w.serverLayout.system.cards[marked[0].id].boardId, "dest");
    assert.equal(w.receipts()[`${ALICE_ID}_${operationId}`]?.verified, true);
    assert.equal(w.serverShared.pages.filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId).length, 1);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("lost paste claim after page creation refuses the card but preserves a foreign claim and recovers", async () => {
  const w = await setupWorld();
  try {
    const foreignKey = "ForeignClipClaim1";
    const foreign = {
      kind: BOARD_RESERVATION_MEMBERSHIP, by: BOB_ID, at: w.clock.now,
      expires: w.clock.now + BOARD_GEOMETRY_TTL_MS,
      members: [{ kind: "labels", id: "ForeignLabel00001" }]
    };
    w.serverLayout.flags = {
      [MODULE_ID]: { [BOARD_GEOMETRY_RESERVATIONS_KEY]: { [foreignKey]: foreign } }
    };
    w.syncClients();
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
    const operationId = "LostClaimPaste001";
    const request = pasteRequest(operationId, transfer, 100, 100);
    let dropped = false;
    w.aliceClient.onCreate = async () => {
      if (dropped) return;
      dropped = true;
      const owned = Object.entries(w.reservations())
        .filter(([key, record]) => key !== foreignKey && record?.by === ALICE_ID);
      assert.equal(owned.length, 1);
      await w.serverLayout.update(Object.fromEntries(owned.map(([key]) => [
        `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.-=${key}`, null
      ])));
    };
    const partial = await w.startReply(w.aliceClient, request);
    assert.equal(dropped, true);
    assert.equal(partial.type, "clipboardRejected");
    assert.equal(partial.reason, "partial-destination");
    const marked = w.serverShared.pages.filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId);
    assert.equal(marked.length, 1);
    assert.equal(w.serverLayout.system.cards[marked[0].id], undefined,
      "no card is written after the membership claim is lost");
    assert.deepEqual(w.reservations(), { [foreignKey]: foreign },
      "only the operation's own claim is released");

    w.aliceClient.onCreate = null;
    const repaired = await w.startReply(w.aliceClient, request);
    assert.equal(repaired.type, "clipboardPasteApplied");
    assert.deepEqual(repaired.noteIds, [marked[0].id]);
    assert.ok(w.serverLayout.system.cards[marked[0].id]);
    assert.deepEqual(w.reservations(), { [foreignKey]: foreign });
  } finally {
    w.restore();
  }
});

test("cancelled paste final layout write releases its claim and repairs under the same operation", async () => {
  const w = await setupWorld();
  try {
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
    const operationId = "CancelPaste000001";
    const request = pasteRequest(operationId, transfer, 100, 100);
    let cancelled = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (!cancelled && Object.keys(changes).some(key => key.startsWith("system.cards."))) {
        cancelled = true;
        return null;
      }
      return write();
    };
    const refused = await w.startReply(w.aliceClient, request);
    assert.equal(cancelled, true);
    assert.equal(refused.type, "clipboardRejected");
    assert.equal(refused.reason, "partial-destination");
    const marked = w.serverShared.pages.filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId);
    assert.equal(marked.length, 1);
    assert.equal(w.serverLayout.system.cards[marked[0].id], undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);
    assert.equal(w.receipts()[`${ALICE_ID}_${operationId}`]?.type, "clipboardPastePending");

    w.aliceClient.onLayoutWrite = null;
    const repaired = await w.startReply(w.aliceClient, request);
    assert.equal(repaired.type, "clipboardPasteApplied");
    assert.equal(repaired.noteIds[0], marked[0].id);
    assert.ok(w.serverLayout.system.cards[marked[0].id]);
    assert.equal(w.receipts()[`${ALICE_ID}_${operationId}`]?.verified, true);
  } finally {
    w.restore();
  }
});

test("same-canvas move rejects peer motion, replays once, and refuses different intent after reload", async () => {
  const w = await setupWorld();
  try {
    const staleAlice = w.addClient(w.alice);
    const noteId = "ClipSourceNote01";
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [noteId], []);
    const request = {
      type: "clipboardMoveShared", operationId: "DirectMoveGuard01",
      noteIds: [noteId], freePinIds: [], expectation, dx: 100, dy: 0
    };
    const moved = await w.startReply(w.aliceClient, request);
    assert.equal(moved.type, "clipboardMoveApplied");
    assert.equal(w.serverLayout.system.cards[noteId].x, 1600);

    const replay = await w.startReply(staleAlice, request);
    assert.equal(replay.type, "clipboardMoveApplied");
    assert.equal(replay.replayed, true);
    assert.equal(replay.noteIds[0], noteId);
    assert.equal(w.serverLayout.system.cards[noteId].x, 1600);
    assert.equal(staleAlice.layoutWrites.length, 0, "verified move replay writes nothing");

    const conflict = await w.startReply(staleAlice, request);
    assert.equal(conflict.replayed, true, "same retry remains idempotent");
    const different = await w.startReply(staleAlice, { ...request, dx: 50, dy: 0 });
    assert.equal(different.type, "clipboardRejected");
    assert.equal(different.reason, "operation-conflict");
    assert.equal(w.serverLayout.system.cards[noteId].x, 1600);
    assert.equal(staleAlice.layoutWrites.length, 0);

    w.syncClient(w.bobClient);
    assert.equal(await w.startWrite(w.bobClient, {
      type: "moveCard", noteId, x: 1700, y: 100
    }), true);
    const staleReplay = await w.startReply(staleAlice, request);
    assert.equal(staleReplay.type, "clipboardRejected");
    assert.equal(staleReplay.reason, "destination-changed");
    assert.equal(w.serverLayout.system.cards[noteId].x, 1700,
      "a stale move receipt never overwrites later peer motion");
  } finally {
    w.restore();
  }
});

test("same-canvas move refuses a stale source after peer motion and cancels without history or claim", async () => {
  const w = await setupWorld();
  try {
    const noteId = "ClipSourceNote01";
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [noteId], []);
    assert.equal(await w.startWrite(w.bobClient, {
      type: "moveCard", noteId, x: 1650, y: 100
    }), true);
    const stale = await w.startReply(w.aliceClient, {
      type: "clipboardMoveShared", operationId: "StaleMoveGuard001",
      noteIds: [noteId], freePinIds: [], expectation, dx: 100, dy: 0
    });
    assert.equal(stale.type, "clipboardRejected");
    assert.equal(stale.reason, "stale-source");
    assert.equal(w.serverLayout.system.cards[noteId].x, 1650);
    assert.deepEqual(Object.keys(w.reservations()), []);

    w.syncClient(w.aliceClient);
    const freshExpectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [noteId], []);
    let cancelled = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (!cancelled && Object.keys(changes).some(key => key.startsWith("system.cards."))) {
        cancelled = true;
        return null;
      }
      return write();
    };
    const cancelledReply = await w.startReply(w.aliceClient, {
      type: "clipboardMoveShared", operationId: "CancelMoveGuard001",
      noteIds: [noteId], freePinIds: [], expectation: freshExpectation, dx: 100, dy: 0
    });
    assert.equal(cancelled, true);
    assert.equal(cancelledReply.type, "clipboardRejected");
    assert.equal(cancelledReply.reason, "uncertain-move");
    assert.equal(w.serverLayout.system.cards[noteId].x, 1650);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("concurrent clipboard move and peer motion on one card serialize to one winner", async () => {
  const w = await setupWorld();
  try {
    const noteId = "ClipSourceNote01";
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [noteId], []);
    const hold = Promise.withResolvers();
    const reached = Promise.withResolvers();
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      if (w.reservationPublishKey(changes)) {
        reached.resolve();
        await hold.promise;
      }
      return result;
    };
    const moveTask = w.startReply(w.aliceClient, {
      type: "clipboardMoveShared", operationId: "RaceMoveGuard0001",
      noteIds: [noteId], freePinIds: [], expectation, dx: 100, dy: 0
    });
    await reached.promise;
    const peerTask = w.startWrite(w.bobClient, {
      type: "moveCard", noteId, x: 1650, y: 100
    });
    await waitFor(() => w.bobClient.layoutWrites.some(w.reservationPublishKey),
      "peer motion publish attempt");
    hold.resolve();
    const [clipboard, peer] = await Promise.all([moveTask, peerTask]);
    const clipboardWon = clipboard.type === "clipboardMoveApplied";
    assert.equal(clipboardWon, peer === false,
      "exactly one of the overlapping member motions commits");
    assert.ok([1600, 1650].includes(w.serverLayout.system.cards[noteId].x),
      "the card moves once, never twice");
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("same-operation pastes with disjoint member kinds conflict by logical operation", async () => {
  const freePinId = "FreePinGuard0001";
  const w = await setupWorld({
    pins: { [freePinId]: { noteId: "", x: 1600, y: 200, boardId: "src", isDefault: false } }
  });
  try {
    const secondAlice = w.addClient(w.alice);
    const operationId = "DisjointSameOp01";
    const noteTransfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
    const pinTransfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: [], freePinIds: [freePinId], fromUserId: ALICE_ID });
    const hold = Promise.withResolvers();
    const reached = Promise.withResolvers();
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      if (w.reservationPublishKey(changes)) {
        reached.resolve();
        await hold.promise;
      }
      return result;
    };
    const firstTask = w.startReply(w.aliceClient,
      pasteRequest(operationId, noteTransfer, 100, 100));
    await reached.promise;
    assert.equal(Object.keys(w.reservations()).length, 1);
    const secondTask = w.startReply(secondAlice,
      pasteRequest(operationId, pinTransfer, 200, 200));
    try {
      await new Promise(resolve => setTimeout(resolve, 60));
      assert.equal(secondAlice.layoutWrites.some(changes => Object.keys(changes)
        .some(key => key.includes("clipboardReceipts") || key.startsWith("system."))), false,
      "a disjoint-kind peer may not write while the same logical operation is live");
    } finally {
      hold.resolve();
    }
    const [first, second] = await Promise.all([firstTask, secondTask]);
    const replies = [first, second];
    const applied = replies.filter(reply => reply.type === "clipboardPasteApplied");
    const rejected = replies.filter(reply => reply.type === "clipboardRejected");
    assert.equal(applied.length, 1, "exactly one conflicting-intent operation commits");
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason, "operation-conflict");
    const cards = Object.entries(w.serverLayout.system.cards)
      .filter(([id]) => id !== "ClipSourceNote01");
    const pastedPins = Object.keys(w.serverLayout.system.pins).filter(id => id !== freePinId);
    if (first.type === "clipboardPasteApplied") {
      assert.equal(cards.length, 1, "only the note paste card exists beyond its source");
      assert.equal(pastedPins.length, 0);
    } else {
      assert.equal(cards.length, 0, "only the source card remains");
      assert.equal(pastedPins.length, 1);
    }
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("supported paste with more than 200 attached labels succeeds without over-claiming them", async () => {
  const labels = Object.fromEntries(Array.from({ length: 201 }, (_, index) => [
    `LabelBulk${String(index).padStart(3, "0")}`, {
      noteId: "ClipSourceNote01", text: `label ${index}`, x: 0, y: 0, size: 12,
      color: "", stamp: "", corner: "bottom-right"
    }
  ]));
  const w = await setupWorld({ labels });
  try {
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ["ClipSourceNote01"], freePinIds: [], fromUserId: ALICE_ID });
    assert.equal(Object.keys(transfer.notes[0].labels).length, 201);
    const beforeLabels = Object.keys(w.serverLayout.system.labels).length;
    const pasted = await w.startReply(
      w.aliceClient, pasteRequest("BulkLabelsPaste01", transfer, 100, 100)
    );
    assert.equal(pasted.type, "clipboardPasteApplied");
    assert.equal(pasted.noteIds.length, 1);
    assert.equal(Object.keys(w.serverLayout.system.labels).length, beforeLabels + 201);
    assert.equal(Object.values(w.serverLayout.system.labels)
      .filter(label => label.noteId === pasted.noteIds[0]).length, 201);
    assert.equal(w.serverLayout.system.cards[pasted.noteIds[0]].boardId, "dest");
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("exceptionally large free-pin paste uses an exclusive geometry claim and succeeds", async () => {
  const pins = Object.fromEntries(Array.from({ length: 201 }, (_, index) => [
    `FreeBulkPin${String(index).padStart(3, "0")}`, {
      noteId: "", x: 1420 + index * 2, y: 200, boardId: "src", isDefault: false
    }
  ]));
  const w = await setupWorld({ pins, databaseMode: "broad" });
  try {
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: [], freePinIds: Object.keys(pins), fromUserId: ALICE_ID });
    assert.equal(Object.keys(transfer.freePins).length, 201);
    let claimedKind = null;
    const originalUpdate = w.aliceClient.layout.update;
    w.aliceClient.layout.update = async function update(changes) {
      const result = await originalUpdate.call(this, changes);
      const record = Object.values(w.reservations()).find(entry => entry?.by === ALICE_ID);
      if (record) claimedKind = record.kind;
      return result;
    };
    const pasted = await w.startReply(
      w.aliceClient, pasteRequest("BulkFreePinPaste01", transfer, 100, 100)
    );
    assert.equal(pasted.type, "clipboardPasteApplied");
    assert.equal(pasted.freePinIds.length, 201);
    assert.equal(claimedKind, "geometry", "large independent member sets use one exclusive claim");
    assert.ok(pasted.freePinIds.every(id =>
      w.serverLayout.system.pins[id]?.boardId === "dest"));
    assert.equal(w.receipts()[`${ALICE_ID}_BulkFreePinPaste01`]?.verified, true);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("multi-note paste batches page creation and keeps broad database reads bounded", async () => {
  const ids = Array.from({ length: 6 }, (_, index) => `ClipBatchNote00${index + 1}`);
  const notes = ids.map(id => ({ id, body: `batch body ${id}` }));
  const cards = Object.fromEntries(ids.map((id, index) => [
    id, card(1500 + index * 40, 100, "src")
  ]));
  const w = await setupWorld({ notes, cards, databaseMode: "broad" });
  const originalCreateDocuments = JournalEntryPage.createDocuments;
  try {
    let batches = 0;
    JournalEntryPage.createDocuments = async (sources, context) => {
      batches += 1;
      const created = [];
      for (const source of sources) {
        created.push(await JournalEntryPage.create(source, context));
      }
      return created;
    };
    let reads = 0;
    w.setDatabaseHook(() => { reads += 1; });
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ids, freePinIds: [], fromUserId: ALICE_ID });
    const pasted = await w.startReply(
      w.aliceClient, pasteRequest("MultiBatchPaste01", transfer, 100, 100)
    );
    assert.equal(pasted.type, "clipboardPasteApplied");
    assert.equal(pasted.noteIds.length, ids.length);
    assert.equal(batches, 1, "the whole missing batch is created in one backend call");
    assert.ok(reads <= 10, `full authoritative reads stay bounded (got ${reads})`);
    assert.ok(pasted.noteIds.every(id => w.serverLayout.system.cards[id]?.boardId === "dest"));
    assert.equal(w.receipts()[`${ALICE_ID}_MultiBatchPaste01`]?.verified, true);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    if (originalCreateDocuments === undefined) delete JournalEntryPage.createDocuments;
    else JournalEntryPage.createDocuments = originalCreateDocuments;
    w.restore();
  }
});

test("partial batch page creation and expiry preserve markers and repair without duplicates", async () => {
  const ids = ["ClipBatchNote001", "ClipBatchNote002"];
  const notes = ids.map(id => ({ id, body: `partial body ${id}` }));
  const cards = Object.fromEntries(ids.map((id, index) => [
    id, card(1500 + index * 40, 100, "src")
  ]));
  const first = await setupWorld({ notes, cards, databaseMode: "broad" });
  const originalCreateDocuments = JournalEntryPage.createDocuments;
  try {
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: first.aliceClient.shared.pages, layout: first.aliceClient.layout.system
    }, { noteIds: ids, freePinIds: [], fromUserId: ALICE_ID });
    const operationId = "PartialBatchPaste1";
    const request = pasteRequest(operationId, transfer, 100, 100);
    let calls = 0;
    JournalEntryPage.createDocuments = async (sources, context) => {
      calls += 1;
      const created = [];
      for (const source of sources) {
        if (created.length === 1) throw new Error("injected partial batch create");
        created.push(await JournalEntryPage.create(source, context));
      }
      return created;
    };
    const partial = await first.startReply(first.aliceClient, request);
    assert.equal(calls, 1);
    assert.equal(partial.type, "clipboardRejected");
    assert.equal(partial.reason, "partial-destination");
    const marked = [...first.serverShared.pages.values()].filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId);
    assert.equal(marked.length, 1, "the first created page stays marker-recoverable");
    assert.equal(first.serverLayout.system.cards[marked[0].id], undefined,
      "no destination card is written after a partial batch create");
    assert.equal(first.receipts()[`${ALICE_ID}_${operationId}`]?.type, "clipboardPastePending");
    assert.deepEqual(Object.keys(first.reservations()), []);

    JournalEntryPage.createDocuments = async (sources, context) => {
      calls += 1;
      const created = [];
      for (const source of sources) {
        created.push(await JournalEntryPage.create(source, context));
      }
      return created;
    };
    const repaired = await first.startReply(first.aliceClient, request);
    assert.equal(repaired.type, "clipboardPasteApplied");
    assert.equal(repaired.noteIds.length, 2);
    assert.ok(repaired.noteIds.includes(marked[0].id));
    assert.equal([...first.serverShared.pages.values()].filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId).length, 2);
    assert.equal(first.receipts()[`${ALICE_ID}_${operationId}`]?.verified, true);
    assert.ok(repaired.noteIds.every(id =>
      first.serverLayout.system.cards[id]?.boardId === "dest"));
  } finally {
    if (originalCreateDocuments === undefined) delete JournalEntryPage.createDocuments;
    else JournalEntryPage.createDocuments = originalCreateDocuments;
    first.restore();
  }

  const second = await setupWorld({ notes, cards, databaseMode: "broad" });
  try {
    JournalEntryPage.createDocuments = async (sources, context) => {
      const created = [];
      for (const source of sources) created.push(await JournalEntryPage.create(source, context));
      return created;
    };
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: second.aliceClient.shared.pages,
      layout: second.aliceClient.layout.system
    }, { noteIds: ids, freePinIds: [], fromUserId: ALICE_ID });
    const operationId = "BatchExpiryPaste01";
    const request = pasteRequest(operationId, transfer, 100, 100);
    let expired = false;
    second.aliceClient.onCreate = async () => {
      if (expired) return;
      expired = true;
      second.clock.now += BOARD_GEOMETRY_TTL_MS + 1;
    };
    const partial = await second.startReply(second.aliceClient, request);
    assert.equal(expired, true);
    assert.equal(partial.type, "clipboardRejected");
    assert.equal(partial.reason, "partial-destination");
    const marked = [...second.serverShared.pages.values()].filter(page =>
      page.flags?.[MODULE_ID]?.clipboardOperation?.operationId === operationId);
    assert.equal(marked.length, 2);
    assert.ok(marked.every(page => second.serverLayout.system.cards[page.id] === undefined));
    assert.deepEqual(Object.keys(second.reservations()), []);

    second.aliceClient.onCreate = null;
    const repaired = await second.startReply(second.aliceClient, request);
    assert.equal(repaired.type, "clipboardPasteApplied");
    assert.deepEqual(repaired.noteIds.slice().sort(), marked.map(page => page.id).sort());
    assert.ok(repaired.noteIds.every(id =>
      second.serverLayout.system.cards[id]?.boardId === "dest"));
    assert.equal(second.receipts()[`${ALICE_ID}_${operationId}`]?.verified, true);
  } finally {
    if (originalCreateDocuments === undefined) delete JournalEntryPage.createDocuments;
    else JournalEntryPage.createDocuments = originalCreateDocuments;
    second.restore();
  }
});

test("direct publication replays from a stale independent cache after source edits without a duplicate", async () => {
  const w = await setupWorld();
  try {
    game.user = w.alice;
    const page = await privateStore.createFor(w.alice);
    const inspected = privateStore.inspectWorkspace(page);
    const { note: source, card } = makeNoteOnTestBoard(privateStore, {
      body: "private guard publication body", layout: "plain", x: 120, y: 180,
      cards: inspected.workspace.layout.cards, notes: inspected.workspace.notes,
      subBoards: inspected.workspace.layout.subBoards
    });
    inspected.workspace.notes[source.id] = source;
    inspected.workspace.layout.cards[source.id] = card;
    await privateStore.save(page, inspected.workspace, inspected.rev);
    const staleAlice = w.addClient(w.alice);
    const before = w.serverShared.pages.size;
    const request = {
      type: "publishPrivateNotes", noteIds: [source.id],
      operationId: "PublicationGuard01"
    };
    const first = await w.startReply(w.aliceClient, request);
    assert.equal(first.type, "publishApplied");
    assert.equal(first.noteIds.length, 1);
    assert.equal(w.serverShared.pages.size, before + 1);
    const pastedId = first.noteIds[0];
    assert.equal(w.serverShared.pages.get(pastedId).system.body,
      "private guard publication body");

    const changed = privateStore.inspectWorkspace(page);
    changed.workspace.notes[source.id].body = "source edited after guarded publication";
    await privateStore.save(page, changed.workspace, changed.rev);
    const replayed = await w.startReply(staleAlice, request);
    assert.equal(replayed.type, "publishApplied");
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.noteIds, first.noteIds);
    assert.equal(w.serverShared.pages.size, before + 1);
    assert.equal(staleAlice.layoutWrites.length, 0, "confirmed publication replay writes nothing");
    assert.equal(staleAlice.pageWrites.length, 0);
    assert.equal(w.serverLayout.system.cards[pastedId].boardId !== undefined, true);
    assert.ok(w.serverLayout.system.subBoards[w.serverLayout.system.cards[pastedId].boardId]);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});
