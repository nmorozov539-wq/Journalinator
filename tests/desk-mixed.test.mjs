import { test } from "node:test";
import assert from "node:assert/strict";
import {
  JournalEntryPage, installFoundry, makeUser, FakePage
} from "./fake-foundry.mjs";
import { MODULE_ID, WRITE_MODE_DIRECT, WRITE_MODE_SETTING } from "../scripts/store/write-mode.mjs";
import {
  BOARD_GEOMETRY_RESERVATIONS_KEY, BOARD_GEOMETRY_TTL_MS, BOARD_RESERVATION_MEMBERSHIP,
  acquireBoardReservation, releaseBoardReservation
} from "../scripts/socket/direct-board-guard.mjs";
import {
  clipboardSnapshotFromLease, readFreshClipboardSnapshot
} from "../scripts/socket/direct-clipboard-guard.mjs";
import { directHistoryState, replayDirectHistory, clearDirectHistory } from "../scripts/direct-history.mjs";
import { buildClipboardTransfer } from "../scripts/private-transfer.mjs";
import { sharedSourceExpectation } from "../scripts/clipboard-model.mjs";
import { readLinks } from "../scripts/board/link-store.mjs";
import { privateStore } from "../scripts/store/private-store.mjs";

const NOTE_TYPE = `${MODULE_ID}.note`;
const LAYOUT_TYPE = `${MODULE_ID}.layout`;
const ACTIVITY_TYPE = `${MODULE_ID}.activity`;
const HISTORY_TYPE = `${MODULE_ID}.history`;
const ALICE_ID = "DeskMixAlice0001";
const BOB_ID = "DeskMixBob000001";
const GM_ID = "DeskMixGM0000001";
const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};
const ATTACHMENT = {
  mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
};

let sequence = 0;
let socket = null;

function board(x = 0, y = 0, width = 1200, height = 900, name = "Board") {
  return { x, y, width, height, name, createdBy: GM_ID };
}

function card(x = 150, y = 100, boardId = "dest") {
  return {
    x, y, boardId,
    sizing: { mode: "manual", width: 240, minHeight: 140 },
    autoSizeOrigin: { x: x + 120, y },
    rotation: 0,
    ports: ["left", "right"],
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID } }
  };
}

function noteSystem(body, { authorId = ALICE_ID, links = [] } = {}) {
  return {
    schemaVersion: 2,
    body,
    revision: 0,
    layout: "plain",
    skin: { ...SKIN },
    attachment: { ...ATTACHMENT },
    links,
    authorId,
    createdAt: 1,
    updatedAt: 1,
    deleted: null,
    lastSave: null
  };
}

function detachedSnapshot(page, parent) {
  return {
    id: page.id,
    _id: page._id ?? page.id,
    name: page.name,
    type: page.type,
    parent,
    ownership: structuredClone(page.ownership ?? {}),
    flags: structuredClone(page.flags ?? {}),
    system: structuredClone(page.system ?? {}),
    async update() { throw new Error("detached database snapshot is not writable"); }
  };
}

/**
 * Split-parent synthetic world with a notes/activity journal, a desk journal holding only the
 * layout page, and independent per-user live caches backed by one server truth.
 */
async function setupDeskWorld({
  notes = [{ id: "DeskMixSource001", body: "# Desk source" }],
  boards = { dest: board(0, 0, 1200, 900, "Dest"), src: board(1400, 0, 1200, 900, "Src") },
  cards = null,
  pins = {},
  labels = {},
  pinLinks = {},
  withShadow = true,
  databaseMode = "broad"
} = {}) {
  const worldId = `desk-mixed-${++sequence}`;
  const gm = makeUser(GM_ID, { isGM: true, name: "GM" });
  const alice = makeUser(ALICE_ID, { name: "Alice" });
  const bob = makeUser(BOB_ID, { name: "Bob" });
  const env = installFoundry({ user: alice, users: [gm, alice, bob], worldId });
  const shared = await JournalEntry.create({
    name: "Journalinator: Shared Journal",
    flags: { [MODULE_ID]: { container: "shared" } },
    ownership: { default: 0, [gm.id]: 3, [alice.id]: 3, [bob.id]: 3 }
  });
  const history = await JournalEntry.create({
    name: "Journalinator: History",
    flags: { [MODULE_ID]: { container: "history" } },
    ownership: { default: 0, [gm.id]: 3 }
  });
  const privateJournal = await JournalEntry.create({
    name: "Journalinator: Private Journals",
    flags: { [MODULE_ID]: { container: "private" } },
    ownership: { default: 0, [gm.id]: 3 }
  });
  const desk = await JournalEntry.create({
    name: "Coordinator Desk",
    flags: { [MODULE_ID]: { container: "desk" } },
    ownership: { default: 2, [gm.id]: 3 }
  });
  const activityPage = await JournalEntryPage.create({
    name: "__activity__", type: ACTIVITY_TYPE, system: {}
  }, { parent: shared });
  const historyPage = await JournalEntryPage.create({
    name: "__history__", type: HISTORY_TYPE, system: {}
  }, { parent: history });

  const layoutId = foundry.utils.randomID();
  const createdNotes = [];
  const resolvedCards = cards ? structuredClone(cards) : {};
  for (const spec of notes) {
    const id = spec.id ?? foundry.utils.randomID();
    const page = await JournalEntryPage.create({
      _id: id,
      name: `jn-note-${id}`,
      type: NOTE_TYPE,
      ownership: spec.ownership ?? {
        default: -1, [gm.id]: 3, [alice.id]: 3, [bob.id]: 3
      },
      system: noteSystem(spec.body, { links: spec.links ?? [] })
    }, { parent: shared, keepId: true });
    if (!Object.hasOwn(resolvedCards, id) && spec.card !== null) {
      resolvedCards[id] = structuredClone(spec.card ?? card(150, 100, "src"));
    }
    createdNotes.push(page);
  }
  const shadowSystem = {
    schemaVersion: 2,
    subBoards: { shadow: board(0, 0, 300, 300, "Shadow") },
    cards: {},
    labels: { shadowLabel: { noteId: "", text: "shadow", x: 1, y: 1, size: 12, color: "" } },
    pins: { shadowPin: { noteId: "", x: 5, y: 5, boardId: "shadow", isDefault: false } },
    pinLinks: {}
  };
  const layout = await JournalEntryPage.create({
    _id: layoutId,
    name: "__layout__",
    type: LAYOUT_TYPE,
    ownership: { default: -1, [gm.id]: 3, [alice.id]: 3, [bob.id]: 3 },
    system: {
      schemaVersion: 2,
      subBoards: structuredClone(boards),
      cards: resolvedCards,
      labels: structuredClone(labels),
      pins: structuredClone(pins),
      pinLinks: structuredClone(pinLinks),
      viewport: null
    }
  }, { parent: desk, keepId: true });

  let shadow = null;
  const shadowWrites = [];
  if (withShadow) {
    shadow = await JournalEntryPage.create({
      _id: layoutId,
      name: "__layout__",
      type: LAYOUT_TYPE,
      ownership: { default: 3, [gm.id]: 3 },
      system: shadowSystem
    }, { parent: shared, keepId: true });
    const baseShadowUpdate = shadow.update.bind(shadow);
    shadow.update = async function update(changes) {
      shadowWrites.push(structuredClone(changes));
      return baseShadowUpdate(changes);
    };
  }

  const ids = {
    shared: shared.id,
    history: history.id,
    private: privateJournal.id,
    layoutPage: layout.id,
    activityPage: activityPage.id,
    historyPage: historyPage.id,
    desk: { version: 1, parentId: desk.id, generation: 1 }
  };
  await game.settings.set(MODULE_ID, "containerIds", ids);
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  gm.active = false;

  const originalJournal = game.journal;
  const originalJournalGet = game.journal.get;
  const originalDatabase = Object.hasOwn(JournalEntryPage, "database")
    ? JournalEntryPage.database : undefined;
  const hadDatabase = Object.hasOwn(JournalEntryPage, "database");
  const originalCreate = JournalEntryPage.create;
  const originalTime = game.time;
  const clock = { now: 1_700_000_000_000 };
  game.time = { get serverTime() { return clock.now; } };

  let currentDatabaseMode = databaseMode;
  let databaseHook = null;
  const reads = [];

  const serverShared = shared;
  const serverDesk = desk;
  const serverLayout = layout;
  const serverShadow = shadow;

  JournalEntryPage.database = {
    async get(_DocumentClass, request = {}) {
      const parent = request.parent ?? null;
      const parentId = parent?.id ?? parent?._id ?? (typeof parent === "string" ? parent : null);
      const id = request.query?._id ?? null;
      reads.push({ parentId, id, indexed: request.index === true });
      if (typeof databaseHook === "function") {
        const custom = await databaseHook({
          parentId, id, request, parent, reads,
          snapshot: page => detachedSnapshot(page, page.parent ?? parent)
        });
        if (custom !== undefined) return custom;
      }
      const source = parentId === serverShared.id ? serverShared
        : parentId === serverDesk.id ? serverDesk
          : originalJournalGet.call(originalJournal, parentId) ?? null;
      if (!source || !source.pages) return [];
      let pages = [...source.pages.values()];
      if (currentDatabaseMode === "filtered") {
        pages = pages.filter(page => page.id === id);
      }
      return pages.map(page => detachedSnapshot(page, parent ?? source));
    }
  };

  const clients = new Map();
  const clientsByParent = new Map();
  let activeClient = null;

  function makeClient(user) {
    const liveShared = {
      id: serverShared.id,
      name: serverShared.name,
      flags: structuredClone(serverShared.flags ?? {}),
      ownership: structuredClone(serverShared.ownership ?? {}),
      pages: new Map()
    };
    const liveDesk = {
      id: serverDesk.id,
      name: serverDesk.name,
      flags: structuredClone(serverDesk.flags ?? {}),
      ownership: structuredClone(serverDesk.ownership ?? {}),
      pages: new Map()
    };
    const client = {
      user, shared: liveShared, desk: liveDesk, layout: null, shadow: null,
      layoutWrites: [], pageWrites: [], onLayoutWrite: null, onPageWrite: null,
      onCreate: null, liveShadow: null
    };
    clientsByParent.set(liveShared, client);
    for (const page of serverShared.pages.values()) installLivePage(client, page, liveShared);
    for (const page of serverDesk.pages.values()) installLivePage(client, page, liveDesk);
    client.layout = liveDesk.pages.get(serverLayout.id);
    client.shadow = serverShadow ? liveShared.pages.get(serverShadow.id) : null;
    return client;
  }

  function installLivePage(client, serverPage, parentEntry) {
    const live = new FakePage({
      _id: serverPage.id,
      name: serverPage.name,
      type: serverPage.type,
      ownership: structuredClone(serverPage.ownership ?? {}),
      flags: structuredClone(serverPage.flags ?? {}),
      system: structuredClone(serverPage.system ?? {})
    }, parentEntry);
    const baseUpdate = live.update.bind(live);
    live.update = async function update(changes) {
      const isLayout = parentEntry === client.desk && serverPage.id === serverLayout.id;
      if (isLayout) client.layoutWrites.push(structuredClone(changes));
      else client.pageWrites.push({ id: serverPage.id, changes: structuredClone(changes) });
      const write = async () => {
        const result = await serverPage.update(changes);
        await baseUpdate(changes);
        return result === null || result === false ? result : live;
      };
      const hook = isLayout ? client.onLayoutWrite : client.onPageWrite;
      if (typeof hook === "function") {
        const outcome = await hook(changes, {
          client, live, serverPage, write, parent: parentEntry
        });
        if (outcome !== undefined) return outcome;
      }
      return write();
    };
    parentEntry.pages.set(serverPage.id, live);
    return live;
  }

  function syncCollection(client, serverEntry, liveEntry) {
    for (const id of [...liveEntry.pages.keys()]) {
      if (!serverEntry.pages.has(id)) liveEntry.pages.delete(id);
    }
    for (const serverPage of serverEntry.pages.values()) {
      if (!liveEntry.pages.has(serverPage.id)) {
        installLivePage(client, serverPage, liveEntry);
        continue;
      }
      const live = liveEntry.pages.get(serverPage.id);
      live.name = serverPage.name;
      live.type = serverPage.type;
      live.ownership = structuredClone(serverPage.ownership ?? {});
      live.flags = structuredClone(serverPage.flags ?? {});
      live.system = structuredClone(serverPage.system ?? {});
      live.parent = liveEntry;
    }
    client.layout = client.desk.pages.get(serverLayout.id) ?? null;
    client.shadow = serverShadow ? client.shared.pages.get(serverShadow.id) ?? null : null;
  }

  function syncClient(client) {
    syncCollection(client, serverShared, client.shared);
    syncCollection(client, serverDesk, client.desk);
  }
  function syncClients() {
    for (const client of clients.values()) syncClient(client);
  }

  const aliceClient = makeClient(alice);
  const bobClient = makeClient(bob);
  clients.set(alice.id, aliceClient);
  clients.set(bob.id, bobClient);
  function addClient(user) {
    const client = makeClient(user);
    clients.set(user.id, client);
    return client;
  }

  game.journal.get = function get(id) {
    if (id === serverShared.id) {
      return activeClient?.shared ?? clients.get(game.user?.id)?.shared ?? serverShared;
    }
    if (id === serverDesk.id) {
      return activeClient?.desk ?? clients.get(game.user?.id)?.desk ?? serverDesk;
    }
    return originalJournalGet.call(originalJournal, id);
  };

  JournalEntryPage.create = async function create(data, { parent, keepId } = {}) {
    const client = clientsByParent.get(parent) ?? null;
    if (!client || parent !== client.shared) {
      return originalCreate.call(JournalEntryPage, data, { parent, keepId });
    }
    const serverPage = await originalCreate.call(JournalEntryPage, data, {
      parent: serverShared, keepId
    });
    const live = installLivePage(client, serverPage, client.shared);
    if (typeof client.onCreate === "function") await client.onCreate(live, serverPage);
    return live;
  };

  function activate(client) {
    activeClient = client;
    game.user = client.user;
  }
  const startReply = (client, message) => {
    activate(client);
    return socket.requestEditReply(message);
  };
  const startWrite = (client, message) => {
    activate(client);
    return socket.requestWrite(message);
  };

  const reservations = () =>
    serverLayout.flags?.[MODULE_ID]?.[BOARD_GEOMETRY_RESERVATIONS_KEY] ?? {};
  const receipts = () => serverLayout.flags?.[MODULE_ID]?.clipboardReceipts ?? {};

  const restore = () => {
    game.journal.get = originalJournalGet;
    if (hadDatabase) JournalEntryPage.database = originalDatabase;
    else delete JournalEntryPage.database;
    JournalEntryPage.create = originalCreate;
    if (originalTime === undefined) delete game.time;
    else game.time = originalTime;
  };

  const api = {
    env, gm, alice, bob, shared, desk, layout, shadow, activityPage, historyPage,
    ids, worldId, serverShared, serverDesk, serverLayout, serverShadow, layoutId,
    notes: createdNotes, noteIds: createdNotes.map(page => page.id),
    aliceClient, bobClient, addClient, clients, activate, startReply, startWrite,
    syncClient, syncClients, clock, reservations, receipts, shadowWrites,
    setDatabaseMode: mode => { currentDatabaseMode = mode; },
    setDatabaseHook: hook => { databaseHook = hook; },
    reads, restore
  };
  return api;
}

async function ensureSocket() {
  if (!socket) socket = await import("../scripts/socket.mjs");
  return socket;
}

function transferFor(world, noteIds, freePinIds = []) {
  const client = world.aliceClient;
  return buildClipboardTransfer({
    kind: "shared", pages: client.shared.pages, layout: client.layout.system
  }, { noteIds, freePinIds, fromUserId: ALICE_ID });
}

function expectationFor(world, noteIds, freePinIds = []) {
  const client = world.aliceClient;
  return sharedSourceExpectation(client.shared.pages, client.layout.system, noteIds, freePinIds);
}

function pasteRequest(operationId, transfer, x = 300, y = 300, extra = {}) {
  return {
    type: "clipboardPasteShared", operationId, transfer,
    placement: { x, y }, offset: { x: 0, y: 0 }, ...extra
  };
}

function countNotePages(serverShared, excluding = null) {
  return [...serverShared.pages.values()].filter(page =>
    page.type === NOTE_TYPE && (!excluding || page.id !== excluding)).length;
}

test("desk paste and creation keep notes in the notes parent and layout data in the desk parent without touching a same-id shadow", async () => {
  await ensureSocket();
  const w = await setupDeskWorld({ notes: [{ id: "DeskMixSource001", body: "# Source body" }] });
  try {
    const sourceId = "DeskMixSource001";
    const shadowBefore = structuredClone({ system: w.serverShadow.system, flags: w.serverShadow.flags });
    const shadowWritesBefore = w.shadowWrites.length;

    const created = await w.startReply(w.aliceClient, {
      type: "createNote", body: "# Created via desk", layout: "plain", skin: SKIN, x: 320, y: 220
    });
    assert.equal(created.type, "noteCreated", created.reason);
    const createdServer = w.serverShared.pages.get(created.noteId);
    assert.ok(createdServer && createdServer.type === NOTE_TYPE, "new note page lives in notes parent");
    assert.equal(w.serverDesk.pages.get(created.noteId), undefined, "notes parent pages are not written into desk");
    assert.ok(w.serverLayout.system.cards[created.noteId]?.boardId, "new card lives on the desk layout");
    assert.equal(w.serverShared.pages.get(w.layoutId).type, LAYOUT_TYPE,
      "the same-id shadow remains in the notes parent");

    const transfer = transferFor(w, [sourceId], []);
    const operationId = "DeskMixPaste00001";
    const request = pasteRequest(operationId, transfer, 420, 260);
    const pasted = await w.startReply(w.aliceClient, request);
    assert.equal(pasted.type, "clipboardPasteApplied", pasted.reason ?? "");
    assert.equal(pasted.noteIds.length, 1);
    const pastedId = pasted.noteIds[0];
    const pastedPage = w.serverShared.pages.get(pastedId);
    assert.ok(pastedPage && pastedPage.type === NOTE_TYPE, "pasted page is in notes parent");
    assert.equal(pastedPage.system.body, "# Source body");
    assert.ok(w.serverLayout.system.cards[pastedId]?.boardId, "pasted card is on the desk layout");
    assert.equal(w.serverDesk.pages.has(pastedId), false, "notes page is not created in desk parent");
    const pasteReceipt = w.receipts()[`${ALICE_ID}_${operationId}`];
    assert.equal(pasteReceipt?.type, "clipboardPasteApplied");
    assert.equal(pasteReceipt?.verified, true);
    assert.equal(w.serverShadow.flags?.[MODULE_ID]?.clipboardReceipts, undefined);
    assert.deepEqual(w.reservations(), {});

    const pagesBeforeReplay = w.serverShared.pages.size;
    const writesBeforeReplay = w.aliceClient.layoutWrites.length;
    const replayed = await w.startReply(w.aliceClient, request);
    assert.equal(replayed.type, "clipboardPasteApplied");
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.noteIds, pasted.noteIds);
    assert.equal(w.serverShared.pages.size, pagesBeforeReplay);
    assert.equal(w.aliceClient.layoutWrites.length, writesBeforeReplay,
      "verified paste replay performs no layout write");
    const conflict = await w.startReply(w.aliceClient, pasteRequest(operationId, transfer, 500, 300));
    assert.equal(conflict.type, "clipboardRejected");
    assert.equal(conflict.reason, "operation-conflict");

    // Direct publication uses the same mixed path and remains owner-scoped.
    w.activate(w.aliceClient);
    const privatePage = await privateStore.createFor(w.alice);
    const inspected = privateStore.inspectWorkspace(privatePage);
    const made = privateStore.makeNote({
      body: "# Private publication", noteId: "DeskMixPublish01", x: 120, y: 180,
      cards: inspected.workspace.layout.cards,
      subBoards: inspected.workspace.layout.subBoards
    });
    inspected.workspace.notes[made.note.id] = made.note;
    inspected.workspace.layout.cards[made.note.id] = made.card;
    await privateStore.save(privatePage, inspected.workspace, inspected.rev);
    const publishOperation = "DeskMixPublishOp1";
    const published = await w.startReply(w.aliceClient, {
      type: "publishPrivateNotes", noteIds: [made.note.id], operationId: publishOperation
    });
    assert.equal(published.type, "publishApplied", published.reason ?? "");
    assert.equal(published.noteIds.length, 1);
    const publishedId = published.noteIds[0];
    assert.equal(w.serverShared.pages.get(publishedId)?.system.body, "# Private publication");
    assert.ok(w.serverLayout.system.cards[publishedId]?.boardId);
    assert.equal(w.receipts()[`${ALICE_ID}_${publishOperation}`]?.verified, true);
    assert.ok(privateStore.inspectWorkspace(privatePage).workspace.notes[made.note.id],
      "private source remains untouched");

    const changed = privateStore.inspectWorkspace(privatePage);
    changed.workspace.notes[made.note.id].body = "# Edited after publish";
    await privateStore.save(privatePage, changed.workspace, changed.rev);
    const publishReplay = await w.startReply(w.aliceClient, {
      type: "publishPrivateNotes", noteIds: [made.note.id], operationId: publishOperation
    });
    assert.equal(publishReplay.type, "publishApplied");
    assert.equal(publishReplay.replayed, true);
    assert.deepEqual(publishReplay.noteIds, published.noteIds);
    const publishStatus = await w.startReply(w.aliceClient, {
      type: "clipboardStatus", operationId: publishOperation
    });
    assert.equal(publishStatus.found, true);

    assert.deepEqual({ system: w.serverShadow.system, flags: w.serverShadow.flags }, shadowBefore);
    assert.equal(w.shadowWrites.length, shadowWritesBefore, "the shadow page was never written");
    assert.equal(w.aliceClient.shared.pages.get(w.layoutId).type, LAYOUT_TYPE);
  } finally {
    w.restore();
  }
});

test("desk Cut cleans notes-parent link owners, the desk card and desk receipt with source safety", async () => {
  await ensureSocket();
  const sourceId = "DeskCutSource001";
  const peerId = "DeskCutPeer00001";
  const linkId = "DeskCutLink00001";
  const peerLink = {
    id: linkId, targetId: sourceId, sourceAnchorId: "main", targetAnchorId: "main",
    label: "cut link", direction: "none", color: "", lineStyle: "solid",
    origin: "drawn", edited: false, createdBy: ALICE_ID,
    routeAnchors: [{ noteId: sourceId, anchorId: "main" }]
  };
  const w = await setupDeskWorld({
    notes: [
      { id: sourceId, body: "# Cut source" },
      { id: peerId, body: "# Peer link owner", links: [peerLink] }
    ],
    cards: {
      [sourceId]: card(200, 120, "src"),
      [peerId]: card(520, 180, "src")
    }
  });
  try {
    const shadowBefore = structuredClone({ system: w.serverShadow.system, flags: w.serverShadow.flags });
    const expectation = expectationFor(w, [sourceId], []);
    const transfer = transferFor(w, [sourceId], []);
    const destinationOperationId = "DeskCutPaste0001";
    const paste = await w.startReply(w.aliceClient, pasteRequest(
      destinationOperationId, transfer, 700, 300, {
        sourceExpectation: expectation, sourceNoteIds: [sourceId], sourceFreePinIds: []
      }
    ));
    assert.equal(paste.type, "clipboardPasteApplied", paste.reason ?? "");
    assert.equal(paste.noteIds.length, 1);
    assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null);

    // A stale local expectation is refused before any destination page creation.
    const staleTransfer = transferFor(w, [peerId], []);
    const staleExpectation = expectationFor(w, [peerId], []);
    await w.serverShared.pages.get(peerId).update({ "system.body": "# Changed peer" });
    w.syncClients();
    const stalePaste = await w.startReply(w.aliceClient, pasteRequest(
      "DeskCutStale00001", staleTransfer, 900, 500, {
        sourceExpectation: staleExpectation, sourceNoteIds: [peerId], sourceFreePinIds: []
      }
    ));
    assert.equal(stalePaste.type, "clipboardRejected");
    assert.equal(stalePaste.reason, "stale-source");
    assert.equal(countNotePages(w.serverShared, sourceId), 2,
      "stale Cut source creates no destination page");
    // Restore original peer link state for the actual Cut.
    await w.serverShared.pages.get(peerId).update({ "system.body": "# Peer link owner" });
    w.syncClients();

    const removeRequest = {
      type: "clipboardRemoveShared", operationId: "DeskCutRemove0001",
      destinationOperationId, noteIds: [sourceId], freePinIds: [], expectation
    };
    const removed = await w.startReply(w.aliceClient, removeRequest);
    assert.equal(removed.type, "clipboardSourceRemoved", removed.reason ?? "");
    const sourcePage = w.serverShared.pages.get(sourceId);
    assert.ok(sourcePage.system.deleted, "source soft-trash marker is in the notes parent");
    assert.equal(w.serverShared.pages.get(sourceId).type, NOTE_TYPE);
    assert.equal(w.serverLayout.system.cards[sourceId], undefined,
      "source card removed from the desk layout");
    assert.deepEqual(readLinks(w.serverShared.pages.get(peerId))[0].routeAnchors, [],
      "external link owner in the notes parent had only its waypoint cleaned");
    assert.equal(readLinks(w.serverShared.pages.get(peerId))[0].id, linkId);
    assert.ok(w.serverShared.pages.get(paste.noteIds[0]), "Cut destination survives");
    assert.ok(w.serverLayout.system.cards[paste.noteIds[0]]);
    assert.equal(w.receipts()[`${ALICE_ID}_DeskCutRemove0001`]?.type, "clipboardSourceRemoved");
    assert.deepEqual({ system: w.serverShadow.system, flags: w.serverShadow.flags }, shadowBefore);
    assert.equal(w.shadowWrites.length, 0);
    assert.deepEqual(w.reservations(), {});

    const replay = await w.startReply(w.aliceClient, removeRequest);
    assert.equal(replay.type, "clipboardSourceRemoved");
    assert.equal(replay.replayed, true);
  } finally {
    w.restore();
  }
});

test("desk trash, restore and direct history replay route across parents without touching a same-id shadow", async () => {
  await ensureSocket();
  const noteId = "DeskTrashNote001";
  const w = await setupDeskWorld({
    notes: [{ id: noteId, body: "# Trash target" }],
    cards: { [noteId]: card(180, 140, "dest") }
  });
  try {
    const shadowBefore = structuredClone({ system: w.serverShadow.system, flags: w.serverShadow.flags });
    const shadowWritesBefore = w.shadowWrites.length;
    clearDirectHistory({ userId: ALICE_ID, shared: w.aliceClient.shared });

    const deleted = await w.startReply(w.aliceClient, {
      type: "deleteNote", noteId, undoId: "DeskTrashUndo0001"
    });
    assert.equal(deleted.type, "noteDeleteApplied", deleted.reason ?? "");
    assert.ok(w.serverShared.pages.get(noteId).system.deleted);
    assert.equal(w.serverLayout.system.cards[noteId], undefined);
    assert.equal(directHistoryState({ userId: ALICE_ID, shared: w.aliceClient.shared }).canUndo, true);

    w.activate(w.aliceClient);
    const notices = [];
    const undone = await replayDirectHistory("undo", {
      userId: ALICE_ID, shared: w.aliceClient.shared, notify: message => notices.push(message)
    });
    assert.equal(undone, true, notices.join("; "));
    assert.equal(w.serverShared.pages.get(noteId).system.deleted, null);
    assert.ok(w.serverLayout.system.cards[noteId], "undo restored the desk card");
    assert.equal(w.serverLayout.system.cards[noteId].x, 180);

    const redone = await replayDirectHistory("redo", {
      userId: ALICE_ID, shared: w.aliceClient.shared, notify: message => notices.push(message)
    });
    assert.equal(redone, true, notices.join("; "));
    assert.ok(w.serverShared.pages.get(noteId).system.deleted);
    assert.equal(w.serverLayout.system.cards[noteId], undefined);

    const restored = await w.startReply(w.aliceClient, { type: "restoreNote", noteId });
    assert.equal(restored.type, "noteRestoreApplied",
      `${restored.reason ?? ""} ${JSON.stringify(restored.failed ?? null)}`);
    assert.equal(w.serverShared.pages.get(noteId).system.deleted, null);
    assert.equal(w.serverLayout.system.cards[noteId].x, 180);
    assert.equal(w.serverLayout.system.cards[noteId].y, 140);

    assert.equal(w.serverShared.pages.get(w.layoutId).type, LAYOUT_TYPE);
    assert.deepEqual({ system: w.serverShadow.system, flags: w.serverShadow.flags }, shadowBefore);
    assert.equal(w.shadowWrites.length, shadowWritesBefore);
    assert.deepEqual(w.reservations(), {});
  } finally {
    w.restore();
  }
});

test("desk mixed reads fail closed for filtered, incomplete, ambiguous and malformed cross-parent results", async () => {
  await ensureSocket();
  const sourceId = "DeskMixSource001";
  for (const mode of ["filtered", "incomplete", "ambiguous", "malformed-sentinel", "malformed-grant",
    "desk-fail", "desk-malformed-grant", "stale-binding"]) {
    const w = await setupDeskWorld({
      notes: [{ id: sourceId, body: `# ${mode} source` }]
    });
    try {
      const shadowBefore = structuredClone({ system: w.serverShadow.system, flags: w.serverShadow.flags });
      const pagesBefore = w.serverShared.pages.size;
      const cardsBefore = Object.keys(w.serverLayout.system.cards).length;
      const receiptsBefore = Object.keys(w.receipts()).length;
      if (mode === "filtered") w.setDatabaseMode("filtered");
      if (mode === "incomplete") {
        w.setDatabaseHook(({ parentId, snapshot }) => {
          if (parentId !== w.serverShared.id) return undefined;
          const all = [...w.serverShared.pages.values()]
            .filter(page => page.id !== sourceId)
            .map(page => snapshot(page));
          return all;
        });
      }
      if (mode === "ambiguous") {
        w.setDatabaseHook(({ parentId, snapshot }) => {
          if (parentId !== w.serverShared.id) return undefined;
          const all = [...w.serverShared.pages.values()].map(page => snapshot(page));
          const sentinel = w.serverShared.pages.get(w.ids.activityPage);
          return [...all, snapshot(sentinel)];
        });
      }
      if (mode === "malformed-sentinel") {
        w.setDatabaseHook(({ parentId, snapshot }) => {
          if (parentId !== w.serverShared.id) return undefined;
          return [...w.serverShared.pages.values()].map(page => {
            const out = snapshot(page);
            if (page.id === w.ids.activityPage) out.type = NOTE_TYPE;
            return out;
          });
        });
      }
      if (mode === "malformed-grant") {
        w.setDatabaseHook(({ parentId, snapshot }) => {
          if (parentId !== w.serverShared.id) return undefined;
          return [...w.serverShared.pages.values()].map(page => {
            const out = snapshot(page);
            if (page.id === w.ids.activityPage) out.ownership = [];
            return out;
          });
        });
      }
      if (mode === "desk-fail") {
        w.setDatabaseHook(({ parentId }) => {
          if (parentId === w.serverDesk.id) throw new Error("desk parent read failed");
          return undefined;
        });
      }
      if (mode === "desk-malformed-grant") {
        w.setDatabaseHook(({ parentId, snapshot }) => {
          if (parentId !== w.serverDesk.id) return undefined;
          return [...w.serverDesk.pages.values()].map(page => {
            const out = snapshot(page);
            out.ownership = { default: 0, [GM_ID]: 3 };
            return out;
          });
        });
      }
      if (mode === "stale-binding") {
        w.setDatabaseHook(async ({ parentId, id }) => {
          if (parentId === w.serverShared.id && id === w.ids.activityPage) {
            const ids = game.settings.get(MODULE_ID, "containerIds");
            await game.settings.set(MODULE_ID, "containerIds", {
              ...ids, desk: { ...ids.desk, generation: ids.desk.generation + 1 }
            });
          }
          return undefined;
        });
      }
      const transfer = transferFor(w, [sourceId], []);
      const reply = await w.startReply(w.aliceClient, pasteRequest(
        `DeskFail${String(mode).replace(/[^A-Za-z0-9]/g, "").slice(0, 10)}01`, transfer
      ));
      assert.equal(reply.type, "clipboardRejected", `${mode}: must reject`);
      assert.equal(w.serverShared.pages.size, pagesBefore, `${mode}: no note page created`);
      assert.equal(Object.keys(w.serverLayout.system.cards).length, cardsBefore,
        `${mode}: no destination card written`);
      assert.equal(Object.keys(w.receipts()).length, receiptsBefore,
        `${mode}: no receipt written`);
      assert.deepEqual(w.reservations(), {}, `${mode}: own claim released`);
      assert.deepEqual({ system: w.serverShadow.system, flags: w.serverShadow.flags }, shadowBefore,
        `${mode}: shadow untouched`);
    } finally {
      w.restore();
    }
  }
});

test("desk empty notes inventory probe distinguishes a broad empty parent from a filtered backend", async () => {
  await ensureSocket();
  const w = await setupDeskWorld({ notes: [], withShadow: false, databaseMode: "filtered" });
  try {
    w.activate(w.aliceClient);
    const filtered = await readFreshClipboardSnapshot(w.aliceClient.shared, w.aliceClient.layout);
    assert.equal(filtered.ok, false, "filtered sentinel-only answer fails closed");
    assert.equal(filtered.reason, "filteredInventory");
    w.setDatabaseMode("broad");
    const broad = await readFreshClipboardSnapshot(w.aliceClient.shared, w.aliceClient.layout);
    assert.equal(broad.ok, true, broad.reason ?? "");
    assert.equal(broad.complete, true);
    assert.deepEqual(broad.pageIds, [], "broad empty notes parent has no note pages");
    assert.equal(w.serverLayout.system.cards && Object.keys(w.serverLayout.system.cards).length, 0);
  } finally {
    w.restore();
  }
});

test("desk slow note reads recheck the exact unexpired claim before destructive paste, trash and restore steps", async () => {
  await ensureSocket();
  const sourceId = "DeskMixSource001";
  // Paste and delete: remove the operation's own claim during the notes inventory read.
  for (const mode of ["paste", "delete", "expire"]) {
    const w = await setupDeskWorld({ notes: [{ id: sourceId, body: "# Slow source" }] });
    try {
      let removed = false;
      w.setDatabaseHook(async ({ parentId }) => {
        if (parentId !== w.serverShared.id || removed) return undefined;
        const owned = Object.entries(w.reservations())
          .filter(([, record]) => record?.by === ALICE_ID);
        if (!owned.length) return undefined;
        if (mode === "expire") {
          removed = true;
          w.clock.now += BOARD_GEOMETRY_TTL_MS + 1;
          return undefined;
        }
        removed = true;
        await w.serverLayout.update(Object.fromEntries(owned.map(([key]) => [
          `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.-=${key}`, null
        ])));
        return undefined;
      });
      if (mode === "paste") {
        const pagesBefore = w.serverShared.pages.size;
        const cardsBefore = Object.keys(w.serverLayout.system.cards).length;
        const reply = await w.startReply(w.aliceClient,
          pasteRequest("DeskSlowPaste0001", transferFor(w, [sourceId], [])));
        assert.equal(removed, true);
        assert.equal(reply.type, "clipboardRejected");
        assert.equal(w.serverShared.pages.size, pagesBefore, "no page created after lost claim");
        assert.equal(Object.keys(w.serverLayout.system.cards).length, cardsBefore);
        assert.deepEqual(w.receipts(), {});
        assert.deepEqual(w.reservations(), {});
      } else if (mode === "delete") {
        const reply = await w.startReply(w.aliceClient, {
          type: "deleteNote", noteId: sourceId, undoId: "DeskSlowDelete001"
        });
        assert.equal(removed, true);
        assert.equal(reply.type, "noteDeleteRejected");
        assert.equal(w.serverShared.pages.get(sourceId).system.deleted, null,
          "no marker written after lost claim");
        assert.ok(w.serverLayout.system.cards[sourceId], "no card removed after lost claim");
        assert.deepEqual(w.reservations(), {});
      } else {
        const pagesBefore = w.serverShared.pages.size;
        const cardsBefore = Object.keys(w.serverLayout.system.cards).length;
        const reply = await w.startReply(w.aliceClient,
          pasteRequest("DeskSlowExpire0001", transferFor(w, [sourceId], [])));
        assert.equal(removed, true);
        assert.equal(reply.type, "clipboardRejected");
        assert.equal(w.serverShared.pages.size, pagesBefore);
        assert.equal(Object.keys(w.serverLayout.system.cards).length, cardsBefore);
        assert.deepEqual(w.reservations(), {}, "expired own claim is released");
      }
    } finally {
      w.restore();
    }
  }

  // Restore: remove the exact claim during the post-acquire fresh note page read.
  const world = await setupDeskWorld({
    notes: [{ id: sourceId, body: "# Restore slow" }],
    cards: { [sourceId]: card(160, 130, "dest") }
  });
  try {
    const deleted = await world.startReply(world.aliceClient, {
      type: "deleteNote", noteId: sourceId, undoId: "DeskRestoreUndo01"
    });
    assert.equal(deleted.type, "noteDeleteApplied");
    let removed = false;
    world.setDatabaseHook(async ({ parentId, id }) => {
      if (parentId !== world.serverShared.id || id !== sourceId || removed) return undefined;
      const owned = Object.entries(world.reservations())
        .filter(([, record]) => record?.by === ALICE_ID);
      if (!owned.length) return undefined;
      removed = true;
      await world.serverLayout.update(Object.fromEntries(owned.map(([key]) => [
        `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.-=${key}`, null
      ])));
      return undefined;
    });
    const refused = await world.startReply(world.aliceClient, { type: "restoreNote", noteId: sourceId });
    assert.equal(removed, true);
    assert.equal(refused.type, "noteRestoreRejected");
    assert.ok(world.serverShared.pages.get(sourceId).system.deleted, "marker stays trashed");
    assert.equal(world.serverLayout.system.cards[sourceId], undefined,
      "card write refused after lost claim");
    assert.deepEqual(world.reservations(), {});
  } finally {
    world.restore();
  }
});

test("desk peer changes and stale layout claims are observed after slow reads and history replay rechecks its lease", async () => {
  await ensureSocket();
  const sourceId = "DeskMixSource001";
  const w = await setupDeskWorld({
    notes: [{ id: sourceId, body: "# Peer source" }],
    cards: { [sourceId]: card(160, 110, "src") }
  });
  try {
    // Peer moves the destination board while the operation's notes inventory read is pending.
    let moved = false;
    w.setDatabaseHook(async ({ parentId }) => {
      if (parentId !== w.serverShared.id || moved) return undefined;
      const owned = Object.entries(w.reservations())
        .filter(([, record]) => record?.by === ALICE_ID);
      if (!owned.length) return undefined;
      moved = true;
      await w.serverLayout.update({ "system.subBoards.dest.x": 4000 });
      return undefined;
    });
    const pagesBefore = w.serverShared.pages.size;
    const cardsBefore = Object.keys(w.serverLayout.system.cards).length;
    const reply = await w.startReply(w.aliceClient,
      pasteRequest("DeskPeerBoard0001", transferFor(w, [sourceId], [])));
    assert.equal(moved, true);
    assert.equal(reply.type, "clipboardRejected");
    assert.equal(w.serverLayout.system.subBoards.dest.x, 4000, "peer board move is preserved");
    assert.equal(w.serverShared.pages.size, pagesBefore, "no page created on stale board state");
    assert.equal(Object.keys(w.serverLayout.system.cards).length, cardsBefore);
    assert.deepEqual(w.receipts(), {});
    assert.deepEqual(w.reservations(), {});
  } finally {
    w.restore();
  }

  const historyWorld = await setupDeskWorld({
    notes: [{ id: sourceId, body: "# History source" }],
    cards: { [sourceId]: card(170, 120, "dest") }
  });
  try {
    clearDirectHistory({ userId: ALICE_ID, shared: historyWorld.aliceClient.shared });
    const deleted = await historyWorld.startReply(historyWorld.aliceClient, {
      type: "deleteNote", noteId: sourceId, undoId: "DeskHistDelete001"
    });
    assert.equal(deleted.type, "noteDeleteApplied");
    let removed = false;
    historyWorld.setDatabaseHook(async ({ parentId, id }) => {
      if (parentId !== historyWorld.serverShared.id || id !== sourceId || removed) return undefined;
      const owned = Object.entries(historyWorld.reservations())
        .filter(([, record]) => record?.by === ALICE_ID);
      if (!owned.length) return undefined;
      removed = true;
      await historyWorld.serverLayout.update(Object.fromEntries(owned.map(([key]) => [
        `flags.${MODULE_ID}.${BOARD_GEOMETRY_RESERVATIONS_KEY}.-=${key}`, null
      ])));
      return undefined;
    });
    historyWorld.activate(historyWorld.aliceClient);
    const notices = [];
    const refused = await replayDirectHistory("undo", {
      userId: ALICE_ID, shared: historyWorld.aliceClient.shared,
      notify: message => notices.push(message)
    });
    assert.equal(removed, true);
    assert.equal(refused, false, "history replay refuses after losing its lease during slow note read");
    assert.ok(historyWorld.serverShared.pages.get(sourceId).system.deleted,
      "source marker stays trashed");
    assert.equal(historyWorld.serverLayout.system.cards[sourceId], undefined,
      "card is not restored without the claim");
    assert.deepEqual(historyWorld.reservations(), {});
    assert.equal(directHistoryState({
      userId: ALICE_ID, shared: historyWorld.aliceClient.shared
    }).canUndo, true, "refused replay keeps the step available");

    historyWorld.setDatabaseHook(null);
    const repaired = await replayDirectHistory("undo", {
      userId: ALICE_ID, shared: historyWorld.aliceClient.shared, notify: message => notices.push(message)
    });
    assert.equal(repaired, true, notices.join("; "));
    assert.equal(historyWorld.serverShared.pages.get(sourceId).system.deleted, null);
    assert.ok(historyWorld.serverLayout.system.cards[sourceId]);
  } finally {
    historyWorld.restore();
  }
});

test("desk lease read is never reused as a note snapshot and stale peer caches cannot delete an occupied desk board", async () => {
  await ensureSocket();
  const sourceId = "DeskMixSource001";
  const w = await setupDeskWorld({
    notes: [{ id: sourceId, body: "# Claim source" }],
    cards: { [sourceId]: card(160, 110, "src") }
  });
  try {
    // A desk lease acquisition read only contains desk pages; it must not become the note snapshot.
    const lease = await acquireBoardReservation(w.aliceClient.shared, w.aliceClient.layout, ALICE_ID, {
      kind: BOARD_RESERVATION_MEMBERSHIP,
      members: [{ kind: "cards", id: sourceId }]
    });
    assert.equal(lease.ok, true, lease.reason ?? "");
    assert.equal(clipboardSnapshotFromLease(w.aliceClient.shared, w.aliceClient.layout, lease), null,
      "desk lease read is not a mixed note/layout snapshot");
    await releaseBoardReservation(w.aliceClient.layout, lease.key);
    assert.deepEqual(w.reservations(), {});

    // Bob's independent stale cache cannot delete a desk board occupied by a later paste.
    const pasted = await w.startReply(w.aliceClient,
      pasteRequest("DeskPeerPaste0001", transferFor(w, [sourceId], []), 300, 300));
    assert.equal(pasted.type, "clipboardPasteApplied", pasted.reason ?? "");
    const deleted = await w.startWrite(w.bobClient, {
      type: "visualBoard", action: "delete", id: "dest"
    });
    assert.equal(deleted, false, "stale peer delete refuses while a pasted card occupies the board");
    assert.ok(w.serverLayout.system.subBoards.dest);
    assert.ok(w.serverLayout.system.cards[pasted.noteIds[0]]);
    assert.deepEqual(w.reservations(), {});
    assert.equal(w.serverShadow.system.cards[pasted.noteIds[0]], undefined);
  } finally {
    w.restore();
  }
});
