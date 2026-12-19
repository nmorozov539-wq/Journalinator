import { test } from "node:test";
import assert from "node:assert/strict";
import {
  JournalEntryPage, installFoundry, makeUser, FakePage
} from "./fake-foundry.mjs";
import { MODULE_ID, WRITE_MODE_DIRECT, WRITE_MODE_SETTING } from "../scripts/store/write-mode.mjs";
import {
  clearDirectHistory, directHistoryState, replayDirectHistory
} from "../scripts/direct-history.mjs";

const NOTE_TYPE = `${MODULE_ID}.note`;
const LAYOUT_TYPE = `${MODULE_ID}.layout`;
const ACTIVITY_TYPE = `${MODULE_ID}.activity`;
const HISTORY_TYPE = `${MODULE_ID}.history`;
const ALICE_ID = "BatchAlice000001";
const BOB_ID = "BatchBob00000001";
const GM_ID = "BatchGM000000001";
const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};
const ATTACHMENT = {
  mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
};

let sequence = 0;
let socket = null;

async function ensureSocket() {
  if (!socket) socket = await import("../scripts/socket.mjs");
  return socket;
}

function board(x = 0, y = 0, width = 1200, height = 900, name = "Board") {
  return { x, y, width, height, name, createdBy: GM_ID };
}

function card(x = 150, y = 100, boardId = "a") {
  return {
    x, y, boardId,
    sizing: { mode: "manual", width: 240, minHeight: 140 },
    autoSizeOrigin: { x: x + 120, y },
    rotation: 0,
    ports: ["left", "right"],
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: ALICE_ID } }
  };
}

function noteSystem(body) {
  return {
    schemaVersion: 2,
    body,
    revision: 0,
    layout: "plain",
    skin: { ...SKIN },
    attachment: { ...ATTACHMENT },
    links: [],
    authorId: ALICE_ID,
    createdAt: 1,
    updatedAt: 1,
    deleted: null,
    lastSave: null
  };
}

/**
 * Synthetic split/legacy world with raw indexed reads, live client caches and one server truth.
 * Database modes are broad (Foundry ignores the embedded-parent id filter) or filtered.
 */
async function setupWorld({
  desk = false, notes = [], cards = null, databaseMode = "broad", withShadow = desk
} = {}) {
  const worldId = `history-batch-${++sequence}`;
  const gm = makeUser(GM_ID, { isGM: true, name: "GM" });
  const alice = makeUser(ALICE_ID, { name: "Alice" });
  const bob = makeUser(BOB_ID, { name: "Bob" });
  const env = installFoundry({ user: alice, users: [gm, alice, bob], worldId });
  const shared = await JournalEntry.create({
    name: "Journalinator: Shared Journal",
    flags: { [MODULE_ID]: { container: "shared" } },
    ownership: { default: 0, [gm.id]: 3, [alice.id]: 3, [bob.id]: 3 }
  });
  const historyEntry = await JournalEntry.create({
    name: "Journalinator: History",
    flags: { [MODULE_ID]: { container: "history" } },
    ownership: { default: 0, [gm.id]: 3 }
  });
  const privateEntry = await JournalEntry.create({
    name: "Journalinator: Private Journals",
    flags: { [MODULE_ID]: { container: "private" } },
    ownership: { default: 0, [gm.id]: 3 }
  });
  const deskEntry = desk ? await JournalEntry.create({
    name: "Coordinator Desk",
    flags: { [MODULE_ID]: { container: "desk" } },
    ownership: { default: 2, [gm.id]: 3 }
  }) : null;
  const activityPage = await JournalEntryPage.create({
    name: "__activity__", type: ACTIVITY_TYPE, system: {}
  }, { parent: shared });
  const historyPage = await JournalEntryPage.create({
    name: "__history__", type: HISTORY_TYPE, system: {}
  }, { parent: historyEntry });

  const layoutId = "BatchLayout00001";
  const resolvedCards = cards ? structuredClone(cards) : {};
  for (const spec of notes) {
    await JournalEntryPage.create({
      _id: spec.id,
      name: `jn-note-${spec.id}`,
      type: NOTE_TYPE,
      ownership: spec.ownership ?? {
        default: -1, [gm.id]: 3, [alice.id]: 3, [bob.id]: 3
      },
      system: noteSystem(spec.body ?? `# ${spec.id}`)
    }, { parent: shared, keepId: true });
    if (!Object.hasOwn(resolvedCards, spec.id) && spec.card !== null) {
      resolvedCards[spec.id] = structuredClone(spec.card ?? card());
    }
  }
  const layout = await JournalEntryPage.create({
    _id: layoutId,
    name: "__layout__",
    type: LAYOUT_TYPE,
    ownership: { default: -1, [gm.id]: 3, [alice.id]: 3, [bob.id]: 3 },
    system: {
      schemaVersion: 2,
      subBoards: { a: board() },
      cards: resolvedCards,
      labels: {},
      pins: {},
      pinLinks: {},
      viewport: null
    }
  }, { parent: desk ? deskEntry : shared, keepId: true });

  const shadow = withShadow ? await JournalEntryPage.create({
    _id: layoutId,
    name: "__layout__",
    type: LAYOUT_TYPE,
    ownership: { default: 3, [gm.id]: 3 },
    system: {
      schemaVersion: 2,
      subBoards: { shadow: board(0, 0, 300, 300, "Shadow") },
      cards: {},
      labels: { shadowLabel: { noteId: "", text: "shadow", x: 1, y: 1 } },
      pins: {},
      pinLinks: {}
    }
  }, { parent: shared, keepId: true }) : null;

  const ids = {
    shared: shared.id,
    history: historyEntry.id,
    private: privateEntry.id,
    layoutPage: layout.id,
    activityPage: activityPage.id,
    historyPage: historyPage.id,
    ...(desk ? { desk: { version: 1, parentId: deskEntry.id, generation: 1 } } : {})
  };
  await game.settings.set(MODULE_ID, "containerIds", ids);
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  gm.active = false;

  const originalJournal = game.journal;
  const originalJournalGet = originalJournal.get;
  const hadDatabase = Object.hasOwn(JournalEntryPage, "database");
  const originalDatabase = JournalEntryPage.database;
  const hadFromSource = Object.hasOwn(JournalEntryPage, "fromSource");
  const originalFromSource = JournalEntryPage.fromSource;
  const reads = [];
  const hydrations = [];
  let currentMode = databaseMode;
  let databaseHook = null;
  let hydrationHook = null;

  const rawSource = page => {
    const system = typeof page.system?.toObject === "function"
      ? page.system.toObject() : page.system;
    return structuredClone({
      _id: page.id,
      name: page.name,
      type: page.type,
      ownership: page.ownership ?? {},
      flags: page.flags ?? {},
      system: system ?? {}
    });
  };
  const detachedSnapshot = (page, parent) => ({
    id: page.id,
    _id: page._id ?? page.id,
    name: page.name,
    type: page.type,
    parent,
    ownership: structuredClone(page.ownership ?? {}),
    flags: structuredClone(page.flags ?? {}),
    system: structuredClone(typeof page.system?.toObject === "function"
      ? page.system.toObject() : page.system ?? {}),
    async update() { throw new Error("detached database snapshot is not writable"); },
    async delete() { throw new Error("detached database snapshot is not deletable"); }
  });

  JournalEntryPage.fromSource = (source, opts) => {
    hydrations.push(source?._id ?? source?.id ?? null);
    if (typeof hydrationHook === "function") hydrationHook(source, opts);
    const hydrated = new FakePage(structuredClone(source), null);
    hydrated.update = async () => {
      throw new Error("detached database snapshot is not writable");
    };
    hydrated.delete = async () => {
      throw new Error("detached database snapshot is not deletable");
    };
    return hydrated;
  };
  JournalEntryPage.database = {
    async get(_DocumentClass, request = {}) {
      const parent = request.parent ?? null;
      const parentId = parent?.id ?? parent?._id ?? (typeof parent === "string" ? parent : null);
      const id = request.query?._id ?? null;
      const indexed = request.index === true;
      reads.push({ parentId, id, indexed });
      if (typeof databaseHook === "function") {
        const custom = await databaseHook({
          parentId, id, request, parent, indexed, reads,
          rawSource: page => rawSource(page),
          snapshot: page => detachedSnapshot(page, page.parent ?? parent)
        });
        if (custom !== undefined) return custom;
      }
      const source = parentId === shared.id ? shared
        : deskEntry && parentId === deskEntry.id ? deskEntry
          : originalJournalGet.call(originalJournal, parentId) ?? null;
      if (!source?.pages) return [];
      let pages = [...source.pages.values()];
      if (currentMode === "filtered") pages = pages.filter(page => page.id === id);
      return pages.map(page => indexed
        ? rawSource(page) : detachedSnapshot(page, parent ?? source));
    }
  };

  const clients = new Map();
  const clientsByParent = new Map();
  let activeClient = null;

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
      const isLayout = serverPage === layout && parentEntry === (desk ? client.desk : client.shared);
      if (isLayout) client.layoutWrites.push(structuredClone(changes));
      else client.pageWrites.push({ id: serverPage.id, changes: structuredClone(changes) });
      const result = await serverPage.update(changes);
      await baseUpdate(changes);
      return result === null || result === false ? result : live;
    };
    parentEntry.pages.set(serverPage.id, live);
    return live;
  }

  function makeClient(user) {
    const liveShared = {
      id: shared.id,
      name: shared.name,
      flags: structuredClone(shared.flags ?? {}),
      ownership: structuredClone(shared.ownership ?? {}),
      pages: new Map()
    };
    const liveDesk = desk ? {
      id: deskEntry.id,
      name: deskEntry.name,
      flags: structuredClone(deskEntry.flags ?? {}),
      ownership: structuredClone(deskEntry.ownership ?? {}),
      pages: new Map()
    } : null;
    const client = {
      user, shared: liveShared, desk: liveDesk, layout: null, shadow: null,
      layoutWrites: [], pageWrites: []
    };
    clientsByParent.set(liveShared, client);
    if (liveDesk) clientsByParent.set(liveDesk, client);
    for (const page of shared.pages.values()) installLivePage(client, page, liveShared);
    if (liveDesk) {
      for (const page of deskEntry.pages.values()) installLivePage(client, page, liveDesk);
    }
    client.layout = (liveDesk ?? liveShared).pages.get(layout.id);
    client.shadow = shadow ? liveShared.pages.get(shadow.id) : null;
    return client;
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
  }
  function syncClient(client) {
    syncCollection(client, shared, client.shared);
    if (desk) syncCollection(client, deskEntry, client.desk);
    client.layout = (client.desk ?? client.shared).pages.get(layout.id);
    client.shadow = shadow ? client.shared.pages.get(shadow.id) : null;
  }

  const aliceClient = makeClient(alice);
  const bobClient = makeClient(bob);
  clients.set(alice.id, aliceClient);
  clients.set(bob.id, bobClient);

  game.journal.get = function get(id) {
    if (id === shared.id) {
      return activeClient?.shared ?? clients.get(game.user?.id)?.shared ?? shared;
    }
    if (deskEntry && id === deskEntry.id) {
      return activeClient?.desk ?? clients.get(game.user?.id)?.desk ?? deskEntry;
    }
    return originalJournalGet.call(originalJournal, id);
  };

  const activate = client => {
    activeClient = client;
    game.user = client.user;
  };
  const startReply = (client, message) => {
    activate(client);
    return socket.requestEditReply(message);
  };
  const startWrite = (client, message) => {
    activate(client);
    return socket.requestWrite(message);
  };
  const resetCounters = () => {
    reads.length = 0;
    hydrations.length = 0;
    for (const client of clients.values()) {
      client.layoutWrites.length = 0;
      client.pageWrites.length = 0;
    }
  };
  const restore = () => {
    game.journal.get = originalJournalGet;
    if (hadDatabase) JournalEntryPage.database = originalDatabase;
    else delete JournalEntryPage.database;
    if (hadFromSource) JournalEntryPage.fromSource = originalFromSource;
    else delete JournalEntryPage.fromSource;
  };

  return {
    env, gm, alice, bob, shared, deskEntry, layout, shadow, ids, worldId,
    serverShared: shared, serverDesk: deskEntry, serverLayout: layout, serverShadow: shadow,
    aliceClient, bobClient, clients, activate, startReply, startWrite,
    syncClient, syncClients: () => { for (const client of clients.values()) syncClient(client); },
    reads, hydrations, rawSource, resetCounters, restore,
    setDatabaseMode: mode => { currentMode = mode; },
    setDatabaseHook: hook => { databaseHook = hook; },
    setHydrationHook: hook => { hydrationHook = hook; }
  };
}

async function ensureSocketReady() {
  await ensureSocket();
}

async function deleteNotes(world, client, noteIds, undoId = "BatchUndo0000001") {
  const reply = await world.startReply(client, { type: "deleteNotes", noteIds, undoId });
  assert.equal(reply?.type, "noteDeleteApplied",
    `${reply?.type ?? "missing"} ${reply?.reason ?? ""} ${JSON.stringify(reply?.failed ?? null)}`);
  assert.equal(directHistoryState({ userId: client.user.id, shared: client.shared }).canUndo, true);
  return reply;
}

function replay(world, client, direction = "undo") {
  world.activate(client);
  const notices = [];
  return replayDirectHistory(direction, {
    userId: client.user.id,
    shared: client.shared,
    notify: message => notices.push(message)
  }).then(ok => ({ ok, notices }));
}

function noteQueries(world, ids) {
  const wanted = new Set(ids);
  return world.reads.filter(read => wanted.has(read.id));
}

test("normal broad raw replay batches every requested note into one read per validation phase", async () => {
  await ensureSocketReady();
  const noteA = "BatchNoteA000001";
  const noteB = "BatchNoteB000001";
  const noteC = "BatchNoteC000001";
  const w = await setupWorld({
    notes: [
      { id: noteA, body: "# A" },
      { id: noteB, body: "# B" },
      { id: noteC, body: "# C" }
    ]
  });
  try {
    await deleteNotes(w, w.aliceClient, [noteA, noteB]);
    w.resetCounters();
    const undone = await replay(w, w.aliceClient, "undo");
    assert.equal(undone.ok, true, undone.notices.join("; "));
    assert.equal(w.serverShared.pages.get(noteA).system.deleted, null);
    assert.equal(w.serverShared.pages.get(noteB).system.deleted, null);
    assert.ok(w.serverLayout.system.cards[noteA]);
    assert.ok(w.serverLayout.system.cards[noteB]);

    const queries = noteQueries(w, [noteA, noteB, noteC]);
    assert.equal(queries.length, 3, "one note-parent read for each member-guard validation phase");
    assert.ok(queries.every(read => read.id === noteA && read.parentId === w.shared.id
      && read.indexed === true), "later notes reuse the first broad indexed result");
    assert.equal(w.reads[0].id, noteA, "notes are read before the separate layout read");
    assert.ok(w.reads.findIndex(read => read.id === w.layout.id) > 0);
    for (const id of [noteA, noteB]) {
      assert.equal(w.hydrations.filter(hydrated => hydrated === id).length, 3,
        `${id} hydrates once per phase`);
    }
    assert.equal(w.hydrations.includes(noteC), false,
      "an unrequested sibling is never hydrated");

    w.resetCounters();
    const redone = await replay(w, w.aliceClient, "redo");
    assert.equal(redone.ok, true, redone.notices.join("; "));
    assert.ok(w.serverShared.pages.get(noteA).system.deleted);
    assert.ok(w.serverShared.pages.get(noteB).system.deleted);
    assert.equal(w.serverLayout.system.cards[noteA], undefined);
    assert.equal(w.serverLayout.system.cards[noteB], undefined);
    assert.equal(noteQueries(w, [noteA, noteB, noteC]).length, 3,
      "the next call performs fresh note-parent reads rather than reusing a cache");
    assert.equal(w.hydrations.includes(noteC), false);
  } finally {
    w.restore();
  }
});

test("desk broad raw replay batches notes-parent reads and keeps desk layout reads separate after them", async () => {
  await ensureSocketReady();
  const noteA = "BatchNoteA000002";
  const noteB = "BatchNoteB000002";
  const noteC = "BatchNoteC000002";
  const w = await setupWorld({
    desk: true,
    notes: [
      { id: noteA, body: "# Desk A" },
      { id: noteB, body: "# Desk B" },
      { id: noteC, body: "# Desk C" }
    ]
  });
  try {
    await deleteNotes(w, w.aliceClient, [noteA, noteB]);
    const shadowBefore = structuredClone({ system: w.serverShadow.system, flags: w.serverShadow.flags });
    w.resetCounters();
    const undone = await replay(w, w.aliceClient, "undo");
    assert.equal(undone.ok, true, undone.notices.join("; "));
    assert.equal(w.serverShared.pages.get(noteA).system.deleted, null);
    assert.equal(w.serverShared.pages.get(noteB).system.deleted, null);
    assert.ok(w.serverLayout.system.cards[noteA]);
    assert.ok(w.serverLayout.system.cards[noteB]);

    const queries = noteQueries(w, [noteA, noteB, noteC]);
    assert.equal(queries.length, 3);
    assert.ok(queries.every(read => read.id === noteA && read.parentId === w.shared.id));
    assert.ok(w.reads.filter(read => read.id === w.layout.id)
      .every(read => read.parentId === w.deskEntry.id), "layout reads stay in the desk parent");
    assert.ok(w.reads.findIndex(read => read.id === w.layout.id) > 0);
    for (const id of [noteA, noteB]) {
      assert.equal(w.hydrations.filter(hydrated => hydrated === id).length, 3);
    }
    assert.equal(w.hydrations.includes(noteC), false);
    assert.equal(w.hydrations.filter(hydrated => hydrated === w.layout.id).length,
      w.reads.filter(read => read.id === w.layout.id).length,
      "only separate desk layout reads hydrate the layout target, never the shared shadow");
    assert.deepEqual({ system: w.serverShadow.system, flags: w.serverShadow.flags }, shadowBefore);
    assert.equal(w.aliceClient.layoutWrites.some(changes =>
      Object.keys(changes).some(key => key.startsWith("system."))), true);
    assert.equal(w.aliceClient.pageWrites.length, 2);
  } finally {
    w.restore();
  }
});

test("filtered backends fetch only absent note ids individually in normal and desk worlds", async () => {
  await ensureSocketReady();
  for (const desk of [false, true]) {
    const suffix = desk ? "000004" : "000003";
    const noteA = `BatchNoteA${suffix}`;
    const noteB = `BatchNoteB${suffix}`;
    const noteC = `BatchNoteC${suffix}`;
    const w = await setupWorld({
      desk,
      notes: [
        { id: noteA, body: "# Filtered A" },
        { id: noteB, body: "# Filtered B" },
        { id: noteC, body: "# Filtered C" }
      ]
    });
    try {
      await deleteNotes(w, w.aliceClient, [noteA, noteB, noteC]);
      w.setDatabaseMode("filtered");
      w.resetCounters();
      const undone = await replay(w, w.aliceClient, "undo");
      assert.equal(undone.ok, true, `${desk ? "desk" : "normal"}: ${undone.notices.join("; ")}`);
      for (const id of [noteA, noteB, noteC]) {
        assert.equal(w.serverShared.pages.get(id).system.deleted, null);
        assert.ok(w.serverLayout.system.cards[id]);
        assert.equal(w.reads.filter(read => read.id === id).length, 3,
          `${desk ? "desk" : "normal"}: ${id} fetched once per phase`);
        assert.equal(w.hydrations.filter(hydrated => hydrated === id).length, 3);
      }
      assert.equal(noteQueries(w, [noteA, noteB, noteC]).length, 9,
        "three notes over three validation phases, with no repeated present-id fetch");
      assert.ok(w.reads.filter(read => read.id === w.layout.id)
        .every(read => read.parentId === (desk ? w.deskEntry.id : w.shared.id)));
    } finally {
      w.restore();
    }
  }
});

test("single-note default replay keeps comparable reads and successful no-database fallback", async () => {
  await ensureSocketReady();
  for (const desk of [false, true]) {
    const noteId = desk ? "BatchSolo0000002" : "BatchSolo0000001";
    const w = await setupWorld({ desk, notes: [{ id: noteId, body: "# Solo" }] });
    try {
      await deleteNotes(w, w.aliceClient, [noteId]);
      w.resetCounters();
      const undone = await replay(w, w.aliceClient, "undo");
      assert.equal(undone.ok, true, undone.notices.join("; "));
      assert.equal(w.serverShared.pages.get(noteId).system.deleted, null);
      assert.ok(w.serverLayout.system.cards[noteId]);
      assert.equal(w.reads.filter(read => read.id === noteId).length, 3);
      assert.equal(w.hydrations.filter(hydrated => hydrated === noteId).length, 3);
      assert.equal(w.hydrations.includes(w.layout.id), true);

      await deleteNotes(w, w.aliceClient, [noteId]);
      w.resetCounters();
      delete JournalEntryPage.database;
      delete JournalEntryPage.fromSource;
      const fallback = await replay(w, w.aliceClient, "undo");
      assert.equal(fallback.ok, true, `no-database ${desk ? "desk" : "normal"}: `
        + fallback.notices.join("; "));
      assert.equal(w.serverShared.pages.get(noteId).system.deleted, null);
      assert.ok(w.serverLayout.system.cards[noteId]);
      assert.equal(w.reads.length, 0, "no database reader means no database calls");
    } finally {
      w.restore();
    }
  }
});

test("peer edits observed through a broad batch refuse replay without overwriting and refresh after repair", async () => {
  await ensureSocketReady();
  for (const desk of [false, true]) {
    const suffix = desk ? "000006" : "000005";
    const noteA = `BatchNoteA${suffix}`;
    const noteB = `BatchNoteB${suffix}`;
    const w = await setupWorld({
      desk,
      notes: [
        { id: noteA, body: "# Peer A" },
        { id: noteB, body: "# Peer B" }
      ]
    });
    try {
      await deleteNotes(w, w.aliceClient, [noteA, noteB]);
      const afterMarker = structuredClone(w.serverShared.pages.get(noteB).system.deleted);
      const serverB = w.serverShared.pages.get(noteB);
      // Change the authoritative server copy without syncing Alice's live cache.
      await serverB.update({ "system.deleted.peer": "changed-elsewhere" });
      assert.deepEqual(structuredClone(serverB.system.deleted), {
        ...afterMarker, peer: "changed-elsewhere"
      });
      w.resetCounters();
      const refused = await replay(w, w.aliceClient, "undo");
      assert.equal(refused.ok, false, `${desk ? "desk" : "normal"}: peer edit must refuse undo`);
      assert.ok(refused.notices.length > 0);
      assert.equal(w.serverShared.pages.get(noteB).system.deleted.peer, "changed-elsewhere");
      assert.ok(w.serverShared.pages.get(noteA).system.deleted, "other note stays trashed");
      assert.equal(w.serverLayout.system.cards[noteA], undefined);
      assert.equal(w.serverLayout.system.cards[noteB], undefined);
      assert.equal(w.aliceClient.layoutWrites.length, 0);
      assert.equal(w.aliceClient.pageWrites.length, 0);
      assert.equal(directHistoryState({ userId: ALICE_ID, shared: w.aliceClient.shared }).canUndo,
        true, "refused step remains available");
      assert.equal(noteQueries(w, [noteA, noteB]).length, 1,
        "first stale phase stops after one broad note-parent read");
      assert.equal(w.reads.some(read => read.id === noteB), false,
        "the broad result satisfies note B without an individual fetch");
      assert.equal(w.reads.length, 2, "the stale phase still reads layout separately after notes");
      assert.equal(w.reads[0].id, noteA);
      assert.equal(w.reads[1].id, w.layout.id);
      assert.equal(w.reads[1].parentId, desk ? w.deskEntry.id : w.shared.id);

      await serverB.update({ "system.deleted.-=peer": null });
      w.resetCounters();
      const repaired = await replay(w, w.aliceClient, "undo");
      assert.equal(repaired.ok, true, `${desk ? "desk" : "normal"}: ${repaired.notices.join("; ")}`);
      assert.equal(w.serverShared.pages.get(noteA).system.deleted, null);
      assert.equal(w.serverShared.pages.get(noteB).system.deleted, null);
      assert.ok(w.serverLayout.system.cards[noteA]);
      assert.ok(w.serverLayout.system.cards[noteB]);
      assert.equal(noteQueries(w, [noteA, noteB]).length, 3,
        "repair replay reads fresh note state in every validation phase");
    } finally {
      w.restore();
    }
  }
});

test("broad batch malformed, wrong-type, wrong-identity and missing targets fail closed without retry", async () => {
  await ensureSocketReady();
  for (const mode of ["malformed", "wrong-type", "wrong-identity", "missing"]) {
    const noteA = "BatchFailA000001";
    const noteB = "BatchFailB000001";
    const w = await setupWorld({
      notes: [
        { id: noteA, body: "# Fail A" },
        { id: noteB, body: "# Fail B" }
      ]
    });
    try {
      await deleteNotes(w, w.aliceClient, [noteA, noteB]);
      const stateBefore = structuredClone({
        a: w.serverShared.pages.get(noteA).system.deleted,
        b: w.serverShared.pages.get(noteB).system.deleted,
        cards: w.serverLayout.system.cards
      });
      if (mode === "malformed") {
        w.setHydrationHook(source => {
          if (source?._id === noteB) throw new Error("malformed note source");
        });
      }
      if (mode === "wrong-type") {
        w.setDatabaseHook(({ parentId, rawSource }) => {
          if (parentId !== w.shared.id) return undefined;
          return [...w.serverShared.pages.values()].map(page => {
            const source = rawSource(page);
            if (source._id === noteB) source.type = LAYOUT_TYPE;
            return source;
          });
        });
      }
      if (mode === "wrong-identity") {
        w.setDatabaseHook(({ parentId, rawSource }) => {
          if (parentId !== w.shared.id) return undefined;
          return [...w.serverShared.pages.values()].map(page => {
            if (page.id !== noteB) return rawSource(page);
            return {
              ...rawSource(page), id: noteB, _id: "BatchOther000001"
            };
          });
        });
      }
      if (mode === "missing") {
        w.setDatabaseHook(({ parentId, rawSource }) => {
          if (parentId !== w.shared.id) return undefined;
          return [...w.serverShared.pages.values()]
            .filter(page => page.id !== noteB)
            .map(page => rawSource(page));
        });
      }
      w.resetCounters();
      const result = await replay(w, w.aliceClient, "undo");
      assert.equal(result.ok, false, `${mode}: replay must fail closed`);
      assert.ok(result.notices.length > 0);
      assert.equal(w.reads.length, 1, `${mode}: only the initial broad note read occurs`);
      assert.equal(w.reads[0].id, noteA);
      assert.equal(w.reads.some(read => read.id === noteB), false,
        `${mode}: malformed or absent target is not retried`);
      assert.equal(w.aliceClient.layoutWrites.length, 0);
      assert.equal(w.aliceClient.pageWrites.length, 0);
      assert.deepEqual({
        a: w.serverShared.pages.get(noteA).system.deleted,
        b: w.serverShared.pages.get(noteB).system.deleted,
        cards: w.serverLayout.system.cards
      }, stateBefore);
      assert.equal(directHistoryState({ userId: ALICE_ID, shared: w.aliceClient.shared }).canUndo,
        true, `${mode}: failed replay keeps the step`);
    } finally {
      w.restore();
    }
  }
});

test("filtered fallback failures fail closed, do not refetch present notes and never retry bad targets", async () => {
  await ensureSocketReady();
  for (const mode of ["throw", "missing", "wrong-type", "malformed"]) {
    const noteA = "BatchFallbackA01";
    const noteB = "BatchFallbackB01";
    const w = await setupWorld({
      databaseMode: "filtered",
      notes: [
        { id: noteA, body: "# Fallback A" },
        { id: noteB, body: "# Fallback B" }
      ]
    });
    try {
      await deleteNotes(w, w.aliceClient, [noteA, noteB]);
      if (mode === "malformed") {
        w.setHydrationHook(source => {
          if (source?._id === noteB) throw new Error("malformed fallback source");
        });
      }
      w.setDatabaseHook(({ parentId, id, rawSource }) => {
        if (parentId !== w.shared.id) return undefined;
        if (id !== noteA && id !== noteB) return undefined;
        if (id === noteA) return [rawSource(w.serverShared.pages.get(noteA))];
        if (mode === "throw") throw new Error("fallback note read failed");
        if (mode === "missing") return [];
        const source = rawSource(w.serverShared.pages.get(noteB));
        if (mode === "wrong-type") source.type = LAYOUT_TYPE;
        return [source];
      });
      w.resetCounters();
      const result = await replay(w, w.aliceClient, "undo");
      assert.equal(result.ok, false, `${mode}: fallback failure must fail closed`);
      assert.ok(result.notices.length > 0);
      assert.deepEqual(w.reads.map(read => read.id), [noteA, noteB],
        `${mode}: present id is not refetched and the failed absent id is read only once`);
      assert.equal(w.aliceClient.layoutWrites.length, 0);
      assert.equal(w.aliceClient.pageWrites.length, 0);
      assert.ok(w.serverShared.pages.get(noteA).system.deleted);
      assert.ok(w.serverShared.pages.get(noteB).system.deleted);
      assert.ok(w.serverLayout.system.cards[noteA] === undefined);
      assert.ok(w.serverLayout.system.cards[noteB] === undefined);
      assert.equal(directHistoryState({ userId: ALICE_ID, shared: w.aliceClient.shared }).canUndo,
        true, `${mode}: failed replay keeps the step`);
    } finally {
      w.restore();
    }
  }
});
