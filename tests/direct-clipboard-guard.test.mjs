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
  BOARD_GEOMETRY_RESERVATIONS_KEY, BOARD_GEOMETRY_TTL_MS, BOARD_RESERVATION_MEMBERSHIP,
  acquireBoardReservation, releaseBoardReservation, consumeAcquiredLayoutRead
} from "../scripts/socket/direct-board-guard.mjs";
import {
  clipboardSnapshotFromLease, rawNoteLinksClearlyEmpty
} from "../scripts/socket/direct-clipboard-guard.mjs";
import { buildClipboardTransfer, importPrivateTransfer } from "../scripts/private-transfer.mjs";
import { sharedSourceExpectation, stableHash } from "../scripts/clipboard-model.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";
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

test("stale independent cache Cut refuses a private destination removed changed or reassigned", async () => {
  for (const mode of ["removed", "changed", "reassigned"]) {
    const w = await setupWorld();
    try {
      const sourceId = "ClipSourceNote01";
      const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
        w.aliceClient.layout.system, [sourceId], []);
      const transfer = buildClipboardTransfer({
        kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
      }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
      game.user = w.alice;
      const privatePage = await privateStore.createFor(w.alice);
      const inspected = privateStore.inspectWorkspace(privatePage);
      assert.equal(inspected.ok, true, String(inspected.reason));
      const before = {
        notes: new Set(Object.keys(inspected.workspace.notes ?? {})),
        cards: new Set(Object.keys(inspected.workspace.layout?.cards ?? {})),
        labels: new Set(Object.keys(inspected.workspace.layout?.labels ?? {})),
        pins: new Set(Object.keys(inspected.workspace.layout?.pins ?? {})),
        pinLinks: new Set(Object.keys(inspected.workspace.layout?.pinLinks ?? {}))
      };
      const imported = importPrivateTransfer(inspected.workspace, transfer, ALICE_ID);
      const workspace = imported.workspace;
      const hashes = { notes: {}, cards: {}, labels: {}, pins: {}, pinLinks: {} };
      for (const id of imported.imported) {
        hashes.notes[id] = stableHash(workspace.notes[id]);
        hashes.cards[id] = stableHash(workspace.layout.cards[id]);
      }
      for (const kind of ["labels", "pins", "pinLinks"]) {
        for (const [id, value] of Object.entries(workspace.layout[kind] ?? {})) {
          if (!before[kind].has(id)) hashes[kind][id] = stableHash(value);
        }
      }
      const suffix = mode === "removed" ? "Rem" : mode === "changed" ? "Chg" : "Own";
      const destinationOperationId = `PrivateCutDst${suffix}01`;
      const cleanupOperationId = `PrivateCutCln${suffix}01`;
      workspace.clipboardReceipts = workspace.clipboardReceipts ?? {};
      workspace.clipboardReceipts[destinationOperationId] = {
        userId: ALICE_ID, sourceHash: stableHash(expectation),
        noteIds: imported.imported.slice(), freePinIds: imported.importedFreePins.slice(),
        hashes, at: Date.now()
      };
      await privateStore.save(privatePage, workspace, inspected.rev, { origin: "client" });
      const container = w.env.journal.get(w.containers.ids.private);
      const live = container.pages.get(privatePage.id);
      const freshSnapshot = {
        id: live.id, _id: live._id, name: live.name, type: live.type, parent: live.parent,
        ownership: structuredClone(live.ownership ?? {}),
        flags: structuredClone(live.flags ?? {}),
        system: structuredClone(live.system ?? {})
      };
      const stale = new FakePage({
        _id: live.id, name: live.name, type: live.type,
        ownership: structuredClone(live.ownership ?? {}),
        flags: structuredClone(live.flags ?? {}),
        system: structuredClone(live.system ?? {})
      }, container);
      container.pages.set(privatePage.id, stale);
      let hookResult;
      if (mode === "removed") {
        hookResult = [];
      } else {
        if (mode === "changed") {
          const parsed = JSON.parse(freshSnapshot.flags[MODULE_ID].private.workspace);
          parsed.notes[imported.imported[0]].body = "destination changed after receipt";
          freshSnapshot.flags[MODULE_ID].private.workspace = JSON.stringify(parsed);
        } else {
          freshSnapshot.flags[MODULE_ID].private.ownerUserId = BOB_ID;
          freshSnapshot.flags[MODULE_ID].private.pendingOwnerUserId = null;
          freshSnapshot.ownership = { default: 0, [BOB_ID]: 3 };
        }
        hookResult = [freshSnapshot];
      }
      w.setDatabaseHook(id => id === privatePage.id ? hookResult : undefined);
      const removed = await w.startReply(w.aliceClient, {
        type: "clipboardRemoveShared", operationId: cleanupOperationId,
        destinationOperationId, destinationPrivatePageId: privatePage.id,
        noteIds: [sourceId], freePinIds: [], expectation
      });
      assert.equal(removed.type, "clipboardRejected", `${mode} private destination must refuse Cut`);
      assert.equal(removed.reason, "destination-unconfirmed");
      assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null,
        "shared source remains intact");
      assert.ok(w.serverLayout.system.cards[sourceId]);
      assert.ok(stale.flags?.[MODULE_ID]?.private?.workspace
        ?.includes("clipboardReceipts"), "private cache was not mutated by Cut");
      assert.deepEqual(Object.keys(w.reservations()), []);
    } finally {
      w.restore();
    }
  }
});

test("Cut recovers a lost final receipt ack and replays without writes", async () => {
  const w = await setupWorld();
  try {
    const sourceId = "ClipSourceNote01";
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [sourceId], []);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
    const destinationOperationId = "AckCutPaste00001";
    const pasted = await w.startReply(w.aliceClient, pasteRequest(
      destinationOperationId, transfer, 100, 100, {
        sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
      }
    ));
    assert.equal(pasted.type, "clipboardPasteApplied");
    const operationId = "AckCutCleanup0001";
    let lost = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      const finalReceipt = Object.entries(changes).some(([key, value]) =>
        key.includes("clipboardReceipts") && value?.type === "clipboardSourceRemoved");
      if (!lost && finalReceipt) {
        lost = true;
        throw new Error("lost final Cut acknowledgement");
      }
      return result;
    };
    const request = {
      type: "clipboardRemoveShared", operationId,
      destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
    };
    const removed = await w.startReply(w.aliceClient, request);
    assert.equal(lost, true);
    assert.equal(removed.type, "clipboardSourceRemoved");
    assert.equal(removed.recovered, true);
    assert.ok(w.serverShared.pages.get(sourceId).system.deleted);
    assert.equal(w.serverLayout.system.cards[sourceId], undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);
    w.aliceClient.onLayoutWrite = null;
    const writesBefore = w.aliceClient.layoutWrites.length;
    const pageWritesBefore = w.aliceClient.pageWrites.length;
    const replay = await w.startReply(w.aliceClient, request);
    assert.equal(replay.type, "clipboardSourceRemoved");
    assert.equal(replay.replayed, true);
    assert.equal(w.aliceClient.layoutWrites.length, writesBefore,
      "fresh completed replay writes no layout");
    assert.equal(w.aliceClient.pageWrites.length, pageWritesBefore);
  } finally {
    w.restore();
  }
});

test("Cut refuses disconnected reads and retries the same operation after recovery", async () => {
  const w = await setupWorld();
  try {
    const sourceId = "ClipSourceNote01";
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [sourceId], []);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
    const destinationOperationId = "DropCutPaste0001";
    const pasted = await w.startReply(w.aliceClient, pasteRequest(
      destinationOperationId, transfer, 100, 100, {
        sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
      }
    ));
    assert.equal(pasted.type, "clipboardPasteApplied");
    const operationId = "DropCutCleanup001";
    let disconnected = false;
    w.setDatabaseHook(() => {
      if (disconnected) throw new Error("synthetic disconnect");
    });
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      if (!disconnected && Object.entries(changes).some(([key, value]) =>
        key.includes("clipboardReceipts") && value?.type === "clipboardSourcePending")) {
        disconnected = true;
      }
      return result;
    };
    const request = {
      type: "clipboardRemoveShared", operationId,
      destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
    };
    const dropped = await w.startReply(w.aliceClient, request);
    assert.equal(disconnected, true);
    assert.equal(dropped.type, "clipboardRejected");
    assert.equal(dropped.reason, "partial-source");
    assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null,
      "no destructive write occurs after the disconnected read");
    assert.equal(w.serverLayout.system.cards[sourceId].x, 1500);
    assert.deepEqual(Object.keys(w.reservations()), []);

    disconnected = false;
    w.aliceClient.onLayoutWrite = null;
    const repaired = await w.startReply(w.aliceClient, request);
    assert.equal(repaired.type, "clipboardSourceRemoved");
    assert.ok(w.serverShared.pages.get(sourceId).system.deleted);
    assert.equal(w.serverLayout.system.cards[sourceId], undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("cancelled Cut pending receipt writes nothing destructive and retries under the same operation", async () => {
  const w = await setupWorld();
  try {
    const sourceId = "ClipSourceNote01";
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [sourceId], []);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
    const destinationOperationId = "CancelCutPaste01";
    const pasted = await w.startReply(w.aliceClient, pasteRequest(
      destinationOperationId, transfer, 100, 100, {
        sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
      }
    ));
    assert.equal(pasted.type, "clipboardPasteApplied");
    const operationId = "CancelCutClean0001";
    let cancelled = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      if (!cancelled && Object.entries(changes).some(([key, value]) =>
        key.includes("clipboardReceipts") && value?.type === "clipboardSourcePending")) {
        cancelled = true;
        return null;
      }
      return write();
    };
    const request = {
      type: "clipboardRemoveShared", operationId,
      destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
    };
    const refused = await w.startReply(w.aliceClient, request);
    assert.equal(cancelled, true);
    assert.equal(refused.type, "clipboardRejected");
    assert.equal(refused.reason, "receipt-write-failed");
    assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null);
    assert.equal(w.receipts()[`${ALICE_ID}_${operationId}`], undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);

    w.aliceClient.onLayoutWrite = null;
    const repaired = await w.startReply(w.aliceClient, request);
    assert.equal(repaired.type, "clipboardSourceRemoved");
    assert.ok(w.serverShared.pages.get(sourceId).system.deleted);
    assert.equal(w.serverLayout.system.cards[sourceId], undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("Cut cleans one expired foreign claim and preserves a live disjoint claim", async () => {
  const w = await setupWorld();
  try {
    const sourceId = "ClipSourceNote01";
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [sourceId], []);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
    const destinationOperationId = "ExpireCutPaste01";
    const pasted = await w.startReply(w.aliceClient, pasteRequest(
      destinationOperationId, transfer, 100, 100, {
        sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
      }
    ));
    assert.equal(pasted.type, "clipboardPasteApplied");
    const liveKey = "ForeignLive00001";
    const expiredKey = "ForeignExpired1";
    const live = {
      kind: BOARD_RESERVATION_MEMBERSHIP, by: BOB_ID,
      at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS,
      members: [{ kind: "labels", id: "ForeignLabel0001" }]
    };
    const expired = {
      kind: BOARD_RESERVATION_MEMBERSHIP, by: BOB_ID,
      at: w.clock.now - 2 * BOARD_GEOMETRY_TTL_MS,
      expires: w.clock.now - BOARD_GEOMETRY_TTL_MS,
      members: [{ kind: "labels", id: "OldLabel00000001" }]
    };
    await w.serverLayout.update({
      [`flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.${liveKey}`]: live,
      [`flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.${expiredKey}`]: expired
    });
    const removed = await w.startReply(w.aliceClient, {
      type: "clipboardRemoveShared", operationId: "ExpireCutClean001",
      destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
    });
    assert.equal(removed.type, "clipboardSourceRemoved");
    assert.deepEqual(w.reservations(), { [liveKey]: live },
      "expired foreign claim is cleaned and the live disjoint claim stays untouched");
    assert.ok(w.serverShared.pages.get(sourceId).system.deleted);
  } finally {
    w.restore();
  }
});

test("peer edit to an affected external link refuses Cut repair without clobbering it", async () => {
  const w = await setupWorld({
    notes: [
      { id: "ClipSourceNote01", body: "clipboard source" },
      { id: "PeerLinkNote0001", body: "peer link owner" }
    ],
    cards: {
      ClipSourceNote01: card(1500, 100, "src"),
      PeerLinkNote0001: card(1600, 300, "src")
    }
  });
  try {
    const sourceId = "ClipSourceNote01";
    const peerId = "PeerLinkNote0001";
    const linkBefore = {
      id: "PeerCutLink00001", targetId: sourceId, sourceAnchorId: "main",
      targetAnchorId: "main", label: "original", direction: "none", color: "",
      lineStyle: "solid", origin: "drawn", edited: false, createdBy: ALICE_ID,
      routeAnchors: [{ noteId: sourceId, anchorId: "main" }]
    };
    await w.serverShared.pages.get(peerId).update({ "system.links": [linkBefore] });
    w.syncClients();
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [sourceId], []);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
    const destinationOperationId = "PeerCutPaste001";
    const pasted = await w.startReply(w.aliceClient, pasteRequest(
      destinationOperationId, transfer, 100, 100, {
        sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
      }
    ));
    assert.equal(pasted.type, "clipboardPasteApplied");
    let interrupted = false;
    w.aliceClient.onPageWrite = async (changes, { serverPage, write }) => {
      if (!interrupted && serverPage.id === peerId) {
        interrupted = true;
        throw new Error("interrupted link cleanup");
      }
      return write();
    };
    const request = {
      type: "clipboardRemoveShared", operationId: "PeerCutCleanup01",
      destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
    };
    const partial = await w.startReply(w.aliceClient, request);
    assert.equal(interrupted, true);
    assert.equal(partial.type, "clipboardRejected");
    assert.equal(partial.reason, "partial-source");
    assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null);
    w.aliceClient.onPageWrite = null;

    const peerEdit = {
      ...linkBefore,
      label: "peer edited",
      routeAnchors: [{ noteId: peerId, anchorId: "main" }]
    };
    await w.serverShared.pages.get(peerId).update({ "system.links": [peerEdit] });
    const conflict = await w.startReply(w.aliceClient, request);
    assert.equal(conflict.type, "clipboardRejected");
    assert.equal(conflict.reason, "source-conflict");
    assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null,
      "source stays intact while the graph changed");
    assert.deepEqual(w.serverShared.pages.get(peerId).system.links, [peerEdit],
      "the peer link edit is preserved");
    assert.deepEqual(Object.keys(w.reservations()), []);

    await w.serverShared.pages.get(peerId).update({ "system.links": [linkBefore] });
    const repaired = await w.startReply(w.aliceClient, request);
    assert.equal(repaired.type, "clipboardSourceRemoved");
    assert.ok(w.serverShared.pages.get(sourceId).system.deleted);
    assert.equal(w.serverLayout.system.cards[sourceId], undefined);
    assert.deepEqual(readLinks(w.serverShared.pages.get(peerId))[0].routeAnchors, [],
      "the original planned route cleanup still applies after the peer change is undone");
  } finally {
    w.restore();
  }
});

test("stale independent cache Cut refuses a shared destination removed or changed after paste", async () => {
  for (const mode of ["removed", "changed"]) {
    const w = await setupWorld();
    try {
      const sourceId = "ClipSourceNote01";
      const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
        w.aliceClient.layout.system, [sourceId], []);
      const transfer = buildClipboardTransfer({
        kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
      }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
      const destinationOperationId = `CutDestPaste${mode === "removed" ? "A" : "B"}001`;
      const pasted = await w.startReply(w.aliceClient, pasteRequest(
        destinationOperationId, transfer, 100, 100, {
          sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
        }
      ));
      assert.equal(pasted.type, "clipboardPasteApplied");
      const destId = pasted.noteIds[0];
      if (mode === "removed") {
        await w.serverLayout.update({ [`system.cards.-=${destId}`]: null });
      } else {
        await w.serverLayout.update({ [`system.cards.${destId}.x`]: 250 });
      }
      assert.ok(w.aliceClient.layout.system.cards[destId],
        "the stale cache still shows the original destination");
      const cleanupOperationId = `CutDestCleanup${mode === "removed" ? "A" : "B"}1`;
      const removed = await w.startReply(w.aliceClient, {
        type: "clipboardRemoveShared", operationId: cleanupOperationId,
        destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
      });
      assert.equal(removed.type, "clipboardRejected", `${mode} destination must refuse Cut`);
      assert.equal(removed.reason, "destination-unconfirmed");
      assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null,
        "the source remains intact after destination evidence changed");
      assert.ok(w.serverLayout.system.cards[sourceId]);
      assert.deepEqual(Object.keys(w.reservations()), []);
    } finally {
      w.restore();
    }
  }
});

test("multi-note Cut resumes after a marker interruption with bounded broad reads", async () => {
  const ids = [
    "ClipBatchNote001", "ClipBatchNote002", "ClipBatchNote003", "ClipBatchNote004"
  ];
  const w = await setupWorld({
    notes: ids.map(id => ({ id, body: `cut batch ${id}` })),
    cards: Object.fromEntries(ids.map((id, index) => [
      id, card(1500 + index * 40, 100, "src")
    ])),
    databaseMode: "broad"
  });
  try {
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, ids, []);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: ids, freePinIds: [], fromUserId: ALICE_ID });
    const destinationOperationId = "MultiCutPaste0001";
    const pasted = await w.startReply(w.aliceClient, pasteRequest(
      destinationOperationId, transfer, 100, 100, {
        sourceExpectation: expectation, sourceNoteIds: ids, sourceFreePinIds: []
      }
    ));
    assert.equal(pasted.type, "clipboardPasteApplied");
    let reads = 0;
    w.setDatabaseHook(() => { reads += 1; });
    let failureAt = 0;
    w.aliceClient.onPageWrite = async (changes, { serverPage, write }) => {
      if (Object.hasOwn(changes, "system.deleted")
          && serverPage.id === ids[1] && failureAt === 0) {
        failureAt = 1;
        throw new Error("injected second Cut marker interruption");
      }
      return write();
    };
    const operationId = "MultiCutCleanup001";
    const request = {
      type: "clipboardRemoveShared", operationId,
      destinationOperationId, noteIds: ids, freePinIds: [], expectation
    };
    const partial = await w.startReply(w.aliceClient, request);
    assert.equal(failureAt, 1);
    assert.equal(partial.type, "clipboardRejected");
    assert.equal(partial.reason, "partial-source");
    assert.ok(w.serverShared.pages.get(ids[0]).system.deleted);
    assert.equal(w.serverShared.pages.get(ids[1]).system.deleted, null);
    for (const id of ids) {
      assert.ok(w.serverLayout.system.cards[id], "cards wait for all markers");
    }
    assert.deepEqual(w.receipts()[`${ALICE_ID}_${operationId}`].markerNoteIds, [ids[0]]);
    assert.deepEqual(Object.keys(w.reservations()), []);

    w.aliceClient.onPageWrite = null;
    const repaired = await w.startReply(w.aliceClient, request);
    assert.equal(repaired.type, "clipboardSourceRemoved");
    for (const id of ids) {
      const marker = w.serverShared.pages.get(id).system.deleted;
      assert.ok(marker);
      assert.equal(marker.by, ALICE_ID);
      assert.equal(marker.undoId, operationId.slice(0, 16));
      assert.equal(w.serverLayout.system.cards[id], undefined);
    }
    assert.ok(reads <= 80, `multi-note Cut keeps broad reads bounded (got ${reads})`);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("completed Cut replay refuses a restored source instead of reporting phantom success", async () => {
  const w = await setupWorld();
  try {
    const sourceId = "ClipSourceNote01";
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [sourceId], []);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
    const destinationOperationId = "RestoreCutPaste01";
    const pasted = await w.startReply(w.aliceClient, pasteRequest(
      destinationOperationId, transfer, 100, 100, {
        sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
      }
    ));
    assert.equal(pasted.type, "clipboardPasteApplied");
    const request = {
      type: "clipboardRemoveShared", operationId: "RestoreCutClean01",
      destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
    };
    const removed = await w.startReply(w.aliceClient, request);
    assert.equal(removed.type, "clipboardSourceRemoved");
    w.syncClients();
    const restored = await w.startReply(w.aliceClient, { type: "restoreNote", noteId: sourceId });
    assert.equal(restored.type, "noteRestoreApplied");
    assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null);

    const replay = await w.startReply(w.aliceClient, request);
    assert.equal(replay.type, "clipboardRejected");
    assert.equal(replay.reason, "source-conflict");
    assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null,
      "the restored source stays live");
    assert.ok(w.serverLayout.system.cards[sourceId],
      "the restored source card stays present");
    const status = await w.startReply(w.aliceClient, {
      type: "clipboardStatus", operationId: "RestoreCutClean01"
    });
    assert.equal(status.found, false, "status does not report phantom applied state");
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("post-settle winner reuses only its renewed snapshot once while a conflict loser withdraws", async () => {
  const w = await setupWorld();
  let timer = null;
  try {
    game.user = w.alice;
    const member = { kind: "cards", id: "ClipSourceNote01" };
    const foreignRecord = () => ({
      kind: BOARD_RESERVATION_MEMBERSHIP, by: BOB_ID,
      at: w.clock.now, expires: w.clock.now + BOARD_GEOMETRY_TTL_MS,
      members: [member]
    });
    const baseUpdate = w.aliceClient.layout.update;
    let foreignKey = null;
    const cleared = Promise.withResolvers();
    w.aliceClient.layout.update = async function update(changes) {
      const publishKey = w.reservationPublishKey(changes);
      if (publishKey && foreignKey === null) {
        const ownKey = publishKey.slice(publishKey.lastIndexOf(".") + 1);
        // Lexicographically higher, so Alice retains the hold and wins after the peer withdraws.
        foreignKey = `${ownKey}z`;
        const next = {
          ...changes,
          [`flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.${foreignKey}`]: foreignRecord()
        };
        timer = setTimeout(async () => {
          try {
            await w.serverLayout.update({
              [`flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.-=${foreignKey}`]: null,
              [`flags.${MODULE_ID}.winnerMarker`]: "renewed"
            });
          } finally {
            cleared.resolve();
          }
        }, 50);
        return baseUpdate.call(this, next);
      }
      return baseUpdate.call(this, changes);
    };
    const lease = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, members: [member] }
    );
    assert.equal(lease.ok, true, `post-settle winner should acquire: ${lease.reason}`);
    await cleared.promise;
    assert.equal(lease.fresh.flags?.[MODULE_ID]?.winnerMarker, "renewed",
      "post-settle winner confirmed the renewed authoritative snapshot");
    const changedLease = {
      ...lease,
      fresh: { ...lease.fresh, flags: structuredClone(lease.fresh.flags) }
    };
    assert.equal(clipboardSnapshotFromLease(
      w.aliceClient.shared, w.aliceClient.layout, changedLease
    ), null, "a changed lease object cannot reuse the acquisition snapshot");
    const snapshot = clipboardSnapshotFromLease(
      w.aliceClient.shared, w.aliceClient.layout, lease
    );
    assert.ok(snapshot?.ok, "the confirmed post-settle lease exposes its renewed snapshot");
    assert.equal(snapshot.flags?.[MODULE_ID]?.winnerMarker, "renewed");
    assert.equal(clipboardSnapshotFromLease(
      w.aliceClient.shared, w.aliceClient.layout, lease
    ), null, "the acquisition snapshot is reusable only once");
    await releaseBoardReservation(w.aliceClient.layout, lease.key);
    assert.deepEqual(Object.keys(w.reservations()), []);

    w.aliceClient.layout.update = baseUpdate;
    let loserForeignKey = null;
    let loserInjected = false;
    w.aliceClient.layout.update = async function update(changes) {
      const publishKey = w.reservationPublishKey(changes);
      if (publishKey && !loserInjected) {
        loserInjected = true;
        const ownKey = publishKey.slice(publishKey.lastIndexOf(".") + 1);
        // Shorter prefix sorts lower, so Alice withdraws immediately instead of retaining.
        loserForeignKey = ownKey.slice(0, -1);
        return baseUpdate.call(this, {
          ...changes,
          [`flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.${loserForeignKey}`]:
            foreignRecord()
        });
      }
      return baseUpdate.call(this, changes);
    };
    const loser = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, members: [member] }
    );
    assert.equal(loser.ok, false);
    assert.equal(loser.reason, "conflict");
    assert.ok(w.reservations()[loserForeignKey],
      "the live lower-key foreign claim is preserved untouched");
    assert.equal(Object.values(w.reservations())
      .filter(record => record?.by === ALICE_ID).length, 0,
    "the loser withdrew only its own claim");
    assert.equal(consumeAcquiredLayoutRead(loser), null,
      "a failed contender exposes no reusable acquisition snapshot");
  } finally {
    if (timer) clearTimeout(timer);
    w.restore();
  }
});

test("expired reservation cleanup invalidates acquisition snapshot before clipboard move validation", async () => {
  const w = await setupWorld();
  try {
    const noteId = "ClipSourceNote01";
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [noteId], []);
    const expiredKey = "ForeignExpiredMove1";
    const expired = {
      kind: BOARD_RESERVATION_MEMBERSHIP, by: BOB_ID,
      at: w.clock.now - 2 * BOARD_GEOMETRY_TTL_MS,
      expires: w.clock.now - BOARD_GEOMETRY_TTL_MS,
      members: [{ kind: "labels", id: "OldMoveLabel0001" }]
    };
    await w.serverLayout.update({
      [`flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.${expiredKey}`]: expired
    });
    const originalX = w.serverLayout.system.cards[noteId].x;
    let mutated = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const result = await write();
      if (!mutated && Object.hasOwn(changes,
        `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.-=${expiredKey}`)) {
        mutated = true;
        await w.serverLayout.update({ [`system.cards.${noteId}.x`]: originalX + 50 });
      }
      return result;
    };
    const reply = await w.startReply(w.aliceClient, {
      type: "clipboardMoveShared", operationId: "ExpireMoveGuard01",
      noteIds: [noteId], freePinIds: [], expectation, dx: 100, dy: 0
    });
    assert.equal(mutated, true, "expired-key cleanup performed a write after its fresh read");
    assert.equal(reply.type, "clipboardRejected");
    assert.equal(reply.reason, "stale-source",
      "validation must read fresh state after the cleanup write");
    assert.equal(w.serverLayout.system.cards[noteId].x, originalX + 50,
      "the peer card change during cleanup is preserved");
    assert.equal(w.reservations()[expiredKey], undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("fallback layout reads never register a reusable acquisition snapshot", async () => {
  const w = await setupWorld();
  const database = JournalEntryPage.database;
  try {
    game.user = w.alice;
    delete JournalEntryPage.database;
    const lease = await acquireBoardReservation(
      w.aliceClient.shared, w.aliceClient.layout, ALICE_ID,
      { kind: BOARD_RESERVATION_MEMBERSHIP, members: [{ kind: "cards", id: "ClipSourceNote01" }] }
    );
    assert.equal(lease.ok, true, `fallback acquisition should succeed: ${lease.reason}`);
    assert.equal(lease.fresh.fallback, true);
    assert.equal(clipboardSnapshotFromLease(
      w.aliceClient.shared, w.aliceClient.layout, lease
    ), null, "fallback reads are not authoritative and cannot be reused");
    await releaseBoardReservation(w.aliceClient.layout, lease.key);
  } finally {
    JournalEntryPage.database = database;
    w.restore();
  }
});

test("raw link scan predicate skips only provably empty note link defaults", () => {
  const note = system => ({ _id: "RawLinkNote00001", type: `${MODULE_ID}.note`, system });
  assert.equal(rawNoteLinksClearlyEmpty(note({})), true);
  assert.equal(rawNoteLinksClearlyEmpty(note({ links: [] })), true);
  assert.equal(rawNoteLinksClearlyEmpty(note({
    links: [], linkStorageVersion: 0, linkMap: {}, linkTombstones: {}, linkMigration: null
  })), true);
  assert.equal(rawNoteLinksClearlyEmpty(note({
    links: [], linkStorageVersion: 1, linkMap: {}
  })), true);

  for (const [label, raw] of [
    ["legacy link array", note({ links: [{ id: "LegacyLink000001" }] })],
    ["keyed link map", note({
      links: [], linkStorageVersion: 1, linkMap: { KeyedLink0000001: { id: "KeyedLink0000001" } }
    })],
    ["keyed version without map", note({ links: [], linkStorageVersion: 1 })],
    ["tombstones", note({
      links: [], linkTombstones: { TombstoneLink001: { reason: "cut", at: 1, by: ALICE_ID } }
    })],
    ["migration record", note({ links: [], linkMigration: { ids: [] } })],
    ["malformed link array", note({ links: null })],
    ["unsupported storage version", note({ links: [], linkStorageVersion: 2 })],
    ["malformed link map", note({ links: [], linkMap: [] })],
    ["missing system", { _id: "RawLinkNote00002", type: `${MODULE_ID}.note`, system: null }],
    ["non-note page", { ...note({ links: [] }), type: `${MODULE_ID}.layout` }]
  ]) {
    assert.equal(rawNoteLinksClearlyEmpty(raw), false, `${label} must still hydrate`);
  }
});

test("deliberate restore after a marker before progress wins against the original Cut retry", async () => {
  const sourceId = "ClipSourceNote01";
  const peerId = "ClipPeerNote0001";
  const w = await setupWorld({
    notes: [
      { id: sourceId, body: "source" },
      { id: peerId, body: "peer" }
    ],
    cards: {
      [sourceId]: card(1500, 100, "src"),
      [peerId]: card(1600, 300, "src")
    }
  });
  try {
    const sourceLink = {
      id: "MarkerCutLink001", targetId: peerId, sourceAnchorId: "main", targetAnchorId: "main",
      label: "survives", direction: "none", color: "", lineStyle: "solid",
      origin: "drawn", edited: false, createdBy: ALICE_ID, routeAnchors: []
    };
    await w.serverShared.pages.get(sourceId).update({ "system.links": [sourceLink] });
    w.syncClients();
    const sourceCardBefore = structuredClone(w.serverLayout.system.cards[sourceId]);
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [sourceId], []);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
    const destinationOperationId = "MarkerCutPaste01";
    const pasted = await w.startReply(w.aliceClient, pasteRequest(
      destinationOperationId, transfer, 100, 100, {
        sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
      }
    ));
    assert.equal(pasted.type, "clipboardPasteApplied");
    const pagesAfterPaste = w.serverShared.pages.size;
    const operationId = "MarkerCutClean001";
    let interrupted = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const markerProgress = Object.entries(changes).some(([key, value]) =>
        key.includes("clipboardReceipts")
        && value?.type === "clipboardSourcePending"
        && Array.isArray(value.markerNoteIds));
      if (!interrupted && markerProgress) {
        interrupted = true;
        return null;
      }
      return write();
    };
    const request = {
      type: "clipboardRemoveShared", operationId,
      destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
    };
    const partial = await w.startReply(w.aliceClient, request);
    assert.equal(interrupted, true);
    assert.equal(partial.type, "clipboardRejected");
    assert.equal(partial.reason, "partial-source");
    assert.ok(w.serverShared.pages.get(sourceId).system.deleted,
      "the source marker landed before the progress write was interrupted");
    assert.ok(w.serverLayout.system.cards[sourceId], "the source card waits for durable progress");
    assert.equal(w.receipts()[`${ALICE_ID}_${operationId}`].markerNoteIds, undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);

    w.aliceClient.onLayoutWrite = null;
    const restored = await w.startReply(w.aliceClient, { type: "restoreNote", noteId: sourceId });
    assert.equal(restored.type, "noteRestoreApplied");
    assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null);
    assert.deepEqual(w.serverLayout.system.cards[sourceId], sourceCardBefore,
      "restore keeps the existing card");
    assert.deepEqual(readLinks(w.serverShared.pages.get(sourceId)), [sourceLink],
      "restore keeps the source link");
    assert.ok(sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [sourceId], []), "the restored source is live");

    const retried = await w.startReply(w.aliceClient, request);
    assert.equal(retried.type, "clipboardRejected",
      "the original interrupted removal must not report stale success");
    assert.equal(retried.reason, "source-conflict",
      "deliberate restore wins over the older pending Cut intent");
    assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null,
      "the restored source stays live");
    assert.deepEqual(w.serverLayout.system.cards[sourceId], sourceCardBefore,
      "the source card stays in place");
    assert.deepEqual(readLinks(w.serverShared.pages.get(sourceId)), [sourceLink],
      "the source link stays intact");
    assert.equal(w.serverShared.pages.size, pagesAfterPaste,
      "retrying the original Cut creates no duplicate destination");
    const receipt = w.receipts()[`${ALICE_ID}_${operationId}`];
    assert.equal(receipt.type, "clipboardSourcePending");
    assert.notEqual(receipt.type, "clipboardSourceRemoved");
    assert.deepEqual(Object.keys(w.reservations()), [],
      "the refused retry releases every reservation");

    const newCut = await w.startReply(w.aliceClient, {
      ...request, operationId: "MarkerNewCut00001"
    });
    assert.equal(newCut.type, "clipboardSourceRemoved",
      "a new deliberate Cut operation is not blocked by the refused original retry");
    assert.equal(w.serverLayout.system.cards[sourceId], undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("Cut interrupted after source markers before progress still retries without a restore", async () => {
  const w = await setupWorld();
  try {
    const sourceId = "ClipSourceNote01";
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [sourceId], []);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
    const destinationOperationId = "MarkerNoRestorePaste";
    const pasted = await w.startReply(w.aliceClient, pasteRequest(
      destinationOperationId, transfer, 100, 100, {
        sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
      }
    ));
    assert.equal(pasted.type, "clipboardPasteApplied");
    const operationId = "MarkerNoRestoreClean";
    let interrupted = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const markerProgress = Object.entries(changes).some(([key, value]) =>
        key.includes("clipboardReceipts")
        && value?.type === "clipboardSourcePending"
        && Array.isArray(value.markerNoteIds));
      if (!interrupted && markerProgress) {
        interrupted = true;
        return null;
      }
      return write();
    };
    const request = {
      type: "clipboardRemoveShared", operationId,
      destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
    };
    const partial = await w.startReply(w.aliceClient, request);
    assert.equal(interrupted, true);
    assert.equal(partial.type, "clipboardRejected");
    assert.equal(partial.reason, "partial-source");
    assert.ok(w.serverShared.pages.get(sourceId).system.deleted);
    assert.ok(w.serverLayout.system.cards[sourceId]);
    assert.equal(w.receipts()[`${ALICE_ID}_${operationId}`].markerNoteIds, undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);

    w.aliceClient.onLayoutWrite = null;
    const retried = await w.startReply(w.aliceClient, request);
    assert.equal(retried.type, "clipboardSourceRemoved");
    assert.equal(w.serverLayout.system.cards[sourceId], undefined);
    assert.equal(w.receipts()[`${ALICE_ID}_${operationId}`].type, "clipboardSourceRemoved");
    assert.equal(w.receipts()[`${ALICE_ID}_${operationId}`].markerNoteIds.includes(sourceId), true);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("peer link edit on a later Cut owner between validation and cleanup is not clobbered", async () => {
  const sourceId = "ClipSourceNote01";
  const peerAId = "PeerCutNote00001";
  const peerBId = "PeerCutNote00002";
  const w = await setupWorld({
    notes: [
      { id: sourceId, body: "source" },
      { id: peerAId, body: "peer A" },
      { id: peerBId, body: "peer B" }
    ],
    cards: {
      [sourceId]: card(1500, 100, "src"),
      [peerAId]: card(1600, 300, "src"),
      [peerBId]: card(1700, 500, "src")
    }
  });
  try {
    const linkBase = id => ({
      id, targetId: sourceId, sourceAnchorId: "main", targetAnchorId: "main",
      label: "original", direction: "none", color: "", lineStyle: "solid",
      origin: "drawn", edited: false, createdBy: ALICE_ID,
      routeAnchors: [{ noteId: sourceId, anchorId: "main" }]
    });
    const linkA = linkBase("PeerCutLinkA0001");
    const linkB = linkBase("PeerCutLinkB0001");
    await w.serverShared.pages.get(peerAId).update({ "system.links": [linkA] });
    await w.serverShared.pages.get(peerBId).update({ "system.links": [linkB] });
    w.syncClients();
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [sourceId], []);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
    const destinationOperationId = "PeerTwoCutPaste1";
    const pasted = await w.startReply(w.aliceClient, pasteRequest(
      destinationOperationId, transfer, 100, 100, {
        sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
      }
    ));
    assert.equal(pasted.type, "clipboardPasteApplied");
    const peerEdit = {
      ...linkB, label: "peer edited", routeAnchors: [{ noteId: peerBId, anchorId: "main" }]
    };
    let injected = false;
    w.aliceClient.onPageWrite = async (changes, { serverPage, write }) => {
      const linkWrite = Object.keys(changes).some(key =>
        key === "system.links" || key.startsWith("system.linkStorageVersion")
        || key.startsWith("system.linkMap"));
      if (!injected && serverPage.id === peerAId && linkWrite) {
        injected = true;
        await w.serverShared.pages.get(peerBId).update({ "system.links": [peerEdit] });
      }
      return write();
    };
    const request = {
      type: "clipboardRemoveShared", operationId: "PeerTwoCutClean1",
      destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
    };
    const result = await w.startReply(w.aliceClient, request);
    assert.equal(injected, true);
    assert.equal(result.type, "clipboardRejected");
    assert.equal(result.reason, "source-conflict");
    assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null,
      "the source stays live while a later owner conflicts");
    assert.deepEqual(readLinks(w.serverShared.pages.get(peerBId)), [peerEdit],
      "the peer link edit on the later owner is preserved");
    assert.deepEqual(Object.keys(w.reservations()), []);

    w.aliceClient.onPageWrite = null;
    await w.serverShared.pages.get(peerBId).update({ "system.links": [linkB] });
    const retried = await w.startReply(w.aliceClient, request);
    assert.equal(retried.type, "clipboardSourceRemoved");
    assert.equal(w.serverLayout.system.cards[sourceId], undefined);
    assert.deepEqual(readLinks(w.serverShared.pages.get(peerBId))[0].routeAnchors, []);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("Cut refuses a destination removed between validation and cleanup then retries without a duplicate", async () => {
  const w = await setupWorld();
  try {
    const sourceId = "ClipSourceNote01";
    const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
      w.aliceClient.layout.system, [sourceId], []);
    const transfer = buildClipboardTransfer({
      kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
    }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
    const destinationOperationId = "RemovedDestPaste1";
    const pasted = await w.startReply(w.aliceClient, pasteRequest(
      destinationOperationId, transfer, 100, 100, {
        sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
      }
    ));
    assert.equal(pasted.type, "clipboardPasteApplied");
    const destId = pasted.noteIds[0];
    const destCard = structuredClone(w.serverLayout.system.cards[destId]);
    const pagesAfterPaste = w.serverShared.pages.size;
    let removed = false;
    w.aliceClient.onLayoutWrite = async (changes, { write }) => {
      const pendingReceipt = Object.entries(changes).some(([key, value]) =>
        key.includes("clipboardReceipts") && value?.type === "clipboardSourcePending");
      const result = await write();
      if (!removed && pendingReceipt) {
        removed = true;
        await w.serverLayout.update({ [`system.cards.-=${destId}`]: null });
      }
      return result;
    };
    const request = {
      type: "clipboardRemoveShared", operationId: "RemovedDestClean1",
      destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
    };
    const refused = await w.startReply(w.aliceClient, request);
    assert.equal(removed, true);
    assert.equal(refused.type, "clipboardRejected");
    assert.equal(refused.reason, "destination-unconfirmed");
    assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null,
      "the source stays live when the destination disappears");
    assert.ok(w.serverLayout.system.cards[sourceId], "the source card stays in place");
    assert.equal(w.serverShared.pages.size, pagesAfterPaste, "no duplicate import appears");
    assert.deepEqual(Object.keys(w.reservations()), []);

    await w.serverLayout.update({ [`system.cards.${destId}`]: destCard });
    w.aliceClient.onLayoutWrite = null;
    const retried = await w.startReply(w.aliceClient, request);
    assert.equal(retried.type, "clipboardSourceRemoved");
    assert.equal(w.serverShared.pages.size, pagesAfterPaste, "retry imports nothing twice");
    assert.ok(w.serverLayout.system.cards[destId]);
    assert.equal(w.serverLayout.system.cards[sourceId], undefined);
    assert.deepEqual(Object.keys(w.reservations()), []);
  } finally {
    w.restore();
  }
});

test("Cut stops cleanly when sender access is revoked before markers or after marker progress", async () => {
  for (const revokeAt of ["before-markers", "after-markers"]) {
    const w = await setupWorld();
    let restoreUsers = null;
    try {
      const sourceId = "ClipSourceNote01";
      const expectation = sharedSourceExpectation(w.aliceClient.shared.pages,
        w.aliceClient.layout.system, [sourceId], []);
      const transfer = buildClipboardTransfer({
        kind: "shared", pages: w.aliceClient.shared.pages, layout: w.aliceClient.layout.system
      }, { noteIds: [sourceId], freePinIds: [], fromUserId: ALICE_ID });
      const destinationOperationId = `RevokedCutPaste${revokeAt === "before-markers" ? "A" : "B"}1`;
      const pasted = await w.startReply(w.aliceClient, pasteRequest(
        destinationOperationId, transfer, 100, 100, {
          sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
        }
      ));
      assert.equal(pasted.type, "clipboardPasteApplied");
      const originalUsersGet = game.users.get;
      restoreUsers = () => { game.users.get = originalUsersGet; };
      let revoked = false;
      const revoke = () => {
        if (revoked) return;
        revoked = true;
        game.users.get = id => id === ALICE_ID ? undefined : originalUsersGet.call(game.users, id);
      };
      w.aliceClient.onLayoutWrite = async (changes, { write }) => {
        const pendingReceipt = Object.entries(changes).some(([key, value]) =>
          key.includes("clipboardReceipts") && value?.type === "clipboardSourcePending");
        const result = await write();
        if (revokeAt === "before-markers" && pendingReceipt) revoke();
        return result;
      };
      w.aliceClient.onPageWrite = async (changes, { serverPage, write }) => {
        const result = await write();
        if (revokeAt === "after-markers" && serverPage.id === sourceId
            && Object.hasOwn(changes, "system.deleted")) {
          revoke();
        }
        return result;
      };
      const request = {
        type: "clipboardRemoveShared", operationId: `RevokedCut${revokeAt === "before-markers" ? "A" : "B"}000001`,
        destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
      };
      const interrupted = await w.startReply(w.aliceClient, request);
      assert.equal(revoked, true);
      assert.equal(interrupted.type, "clipboardRejected");
      assert.equal(interrupted.reason, "partial-source");
      if (revokeAt === "before-markers") {
        assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null);
      } else {
        assert.ok(w.serverShared.pages.get(sourceId).system.deleted);
      }
      assert.ok(w.serverLayout.system.cards[sourceId],
        "revocation never removes the source card without a completed Cut");
      assert.deepEqual(Object.keys(w.reservations()), []);
      restoreUsers();
      w.aliceClient.onLayoutWrite = null;
      w.aliceClient.onPageWrite = null;
      const retried = await w.startReply(w.aliceClient, request);
      assert.equal(retried.type, "clipboardSourceRemoved");
      assert.equal(w.serverLayout.system.cards[sourceId], undefined);
      assert.equal(w.serverShared.pages.get(sourceId).system.deleted?.undoId,
        request.operationId.slice(0, 16));
    } finally {
      restoreUsers?.();
      w.restore();
    }
  }
});
