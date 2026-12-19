import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Hooks, JournalEntryPage, installFoundry, makeContainers, makeUser
} from "./fake-foundry.mjs";

const MODULE_ID = "fvtt-journalinator";
const NOTE_TYPE = `${MODULE_ID}.note`;
const LAYOUT_TYPE = `${MODULE_ID}.layout`;
const ACTIVITY_TYPE = `${MODULE_ID}.activity`;
const HISTORY_TYPE = `${MODULE_ID}.history`;
const WRITE_MODE_SETTING = "sharedWriteMode";
const BACKUP_SETTING = "directModeOwnershipBackup";

let sequence = 0;
function testId(prefix) {
  sequence += 1;
  return `${prefix}${String(sequence).padStart(10, "0")}`;
}

function usersCollection(list) {
  const map = new Map(list.map(user => [user.id, user]));
  return {
    get: id => map.get(id),
    get activeGM() { return list.find(user => user.isGM && user.active) ?? null; },
    [Symbol.iterator]: () => map.values()
  };
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function snapshotOwnership(world) {
  return clone({
    shared: world.shared.ownership,
    desk: world.desk.ownership,
    layout: world.layout.ownership,
    activity: world.activityPage.ownership,
    historyPage: world.historyPage.ownership,
    history: world.history.ownership,
    private: world.private.ownership,
    notes: world.notes.map(note => note.ownership)
  });
}

/**
 * Fresh coordinator-provisioned split fixture: notes/activity in shared, layout alone in desk,
 * history in its own journal, GM-controlled OBSERVER desk parent, no pre-existing player grants.
 */
async function makeSplitWorld({
  noteCount = 1,
  sharedOwnership = null,
  deskOwnership = null,
  layoutOwnership = null,
  activityOwnership = null,
  historyPageOwnership = null
} = {}) {
  const worldId = `desk-provision-${++sequence}`;
  const gm = makeUser(testId("DeskProvGM"), { isGM: true, name: "GM" });
  const elin = makeUser(testId("DeskProvElin"), { name: "Elin", role: 1 });
  const mira = makeUser(testId("DeskProvMira"), { name: "Mira", role: 1 });
  const env = installFoundry({ user: gm, users: [gm, elin, mira], worldId });

  const shared = await JournalEntry.create({
    name: "Journalinator: Shared Journal",
    flags: { [MODULE_ID]: { container: "shared" } },
    ownership: sharedOwnership ?? { default: 0, [gm.id]: 3 }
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
    ownership: deskOwnership ?? { default: 2, [gm.id]: 3 }
  });

  const activityPage = await JournalEntryPage.create({
    name: "__activity__",
    type: ACTIVITY_TYPE,
    ownership: activityOwnership ?? { default: 0, [gm.id]: 3 },
    system: { schemaVersion: 2, activity: {} }
  }, { parent: shared });
  const historyPage = await JournalEntryPage.create({
    name: "__history__",
    type: HISTORY_TYPE,
    ownership: historyPageOwnership ?? { default: 0, [gm.id]: 3 },
    system: { schemaVersion: 2, snapshots: {} }
  }, { parent: history });
  const layout = await JournalEntryPage.create({
    name: "__layout__",
    type: LAYOUT_TYPE,
    ownership: layoutOwnership ?? { default: -1, [gm.id]: 3 },
    system: {
      schemaVersion: 2,
      subBoards: {
        a: { x: 0, y: 0, width: 1200, height: 900, name: "Board", createdBy: gm.id }
      },
      cards: {}, labels: {}, pins: {}, pinLinks: {}
    }
  }, { parent: desk });

  const notes = [];
  for (let index = 0; index < noteCount; index += 1) {
    notes.push(await JournalEntryPage.create({
      name: `jn-note-provision-${index}`,
      type: NOTE_TYPE,
      ownership: { default: -1, [gm.id]: 3 },
      system: { schemaVersion: 2, body: `# Note ${index}`, revision: 0 }
    }, { parent: shared }));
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
  const world = {
    env, gm, elin, mira, shared, history, private: privateJournal, desk,
    layout, activityPage, historyPage, notes, ids, worldId,
    setUsers(list) {
      globalThis.game.users = usersCollection(list);
    },
    setIds(next) {
      world.ids = next;
      return game.settings.set(MODULE_ID, "containerIds", next);
    },
    backup() {
      return game.settings.get(MODULE_ID, BACKUP_SETTING);
    }
  };
  return world;
}

async function enableDirect(world) {
  globalThis.game.user = world.gm;
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "direct");
  return reconcileDirectPermissions();
}

async function returnToRelay() {
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "gm-relay");
  return reconcileDirectPermissions();
}

const { reconcileDirectPermissions, restoreFromBackup, directModeWritable } =
  await import("../scripts/store/direct-permissions.mjs");

test("fresh split GM reconcile grants shared notes parent and layout page, protects hidden pages, and never writes the desk parent", async () => {
  const world = await makeSplitWorld({ noteCount: 2 });
  const writes = [];
  const watched = [
    ["activity", world.activityPage],
    ["historyPage", world.historyPage],
    ["layout", world.layout],
    ["shared", world.shared],
    ["desk", world.desk],
    ["private", world.private],
    ["history", world.history],
    ...world.notes.map((note, index) => [`note${index}`, note])
  ];
  for (const [label, document] of watched) {
    const original = document.update.bind(document);
    document.update = async function update(changes, options) {
      writes.push({
        label,
        id: this.id,
        parentId: this.parent?.id ?? null
      });
      return original(changes, options);
    };
  }

  let result;
  try {
    result = await enableDirect(world);
  } finally {
    for (const [, document] of watched) delete document.update;
  }
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.mode, "direct");
  assert.equal(result.players.includes(world.elin.id), true);
  assert.equal(result.players.includes(world.mira.id), true);

  for (const player of [world.elin, world.mira]) {
    assert.equal(world.shared.ownership[player.id], 3, "shared parent grants note creation");
    assert.equal(world.layout.ownership[player.id], 3, "layout page gets explicit OWNER");
    for (const note of world.notes) {
      assert.equal(note.ownership[player.id], 3, "notes receive shared OWNER rights");
    }
    assert.equal(Object.hasOwn(world.desk.ownership, player.id), false,
      "the desk parent is never granted to players");
    assert.equal(world.activityPage.ownership[player.id] ?? 0, 0,
      "protected activity stays capped");
    assert.equal(world.historyPage.ownership[player.id] ?? 0, 0,
      "protected history stays capped");
  }
  assert.deepEqual(world.desk.ownership, { default: 2, [world.gm.id]: 3 });
  assert.deepEqual(world.private.ownership, { default: 0, [world.gm.id]: 3 });
  assert.equal(world.layout.ownership.default, -1);
  assert.equal(world.layout.ownership[world.gm.id], 3);
  assert.equal(world.activityPage.ownership.default, 0);
  assert.equal(world.activityPage.ownership[world.gm.id], 3);
  assert.equal(world.historyPage.ownership.default, 0);
  assert.equal(world.historyPage.ownership[world.gm.id], 3);

  const backup = world.backup();
  assert.equal(backup.version, 2);
  assert.equal(backup.status, "active");
  assert.equal(backup.identity.deskParentId, world.desk.id);
  assert.equal(backup.identity.deskGeneration, 1);
  assert.equal(backup.identity.layoutPageId, world.layout.id);
  assert.equal(backup.identity.activityPageId, world.activityPage.id);
  assert.equal(backup.identity.historyPageId, world.historyPage.id);
  assert.equal(backup.documents.layout.id, world.layout.id);
  assert.deepEqual(backup.documents.layout.prior, { default: -1, [world.gm.id]: 3 });
  assert.ok(backup.documents.pages[world.activityPage.id]);
  assert.ok(backup.documents.pages[world.notes[0].id]);
  assert.ok(backup.documents.history);

  assert.equal(writes.some(write => write.label === "desk"), false,
    "desk parent ownership is never written");
  assert.equal(writes.some(write => write.label === "private"), false);
  assert.equal(writes.some(write => write.label === "history"), false);
  const layoutWrite = writes.find(write => write.label === "layout");
  assert.ok(layoutWrite);
  assert.equal(layoutWrite.id, world.layout.id);
  assert.equal(layoutWrite.parentId, world.desk.id, "layout writes go to the desk parent");
  const noteWrites = writes.filter(write => write.label.startsWith("note"));
  assert.equal(noteWrites.length, 2);
  assert.ok(noteWrites.every(write => write.parentId === world.shared.id),
    "note writes go to the notes parent");
  const indexOf = label => writes.findIndex(write => write.label === label);
  assert.ok(indexOf("activity") < indexOf("layout"));
  assert.ok(indexOf("historyPage") < indexOf("layout"));
  assert.ok(indexOf("layout") < indexOf("shared"));
  assert.ok(indexOf("note0") < indexOf("shared"));
  assert.equal(writes.filter(write => write.label === "shared").length, 1,
    "the shared parent is granted after protected pages, layout and notes");

  assert.equal(directModeWritable(world.elin), true,
    "players can write with page OWNER and shared parent OWNER while the desk parent is OBSERVER");
  assert.equal(directModeWritable(world.mira), true);
});

test("split reconcile supports new players, demotion, intentional overrides and exact rollback", async () => {
  const world = await makeSplitWorld({ noteCount: 2 });
  assert.equal((await enableDirect(world)).ok, true);
  const deskBefore = clone(world.desk.ownership);
  const privateBefore = clone(world.private.ownership);
  const historyBefore = clone(world.history.ownership);

  const zed = makeUser(testId("DeskProvZed"), { name: "Zed", role: 1 });
  world.setUsers([world.gm, world.elin, world.mira, zed]);
  const joined = await reconcileDirectPermissions();
  assert.equal(joined.ok, true, JSON.stringify(joined));
  assert.equal(world.shared.ownership[zed.id], 3);
  assert.equal(world.layout.ownership[zed.id], 3);
  assert.ok(world.notes.every(note => note.ownership[zed.id] === 3));
  assert.equal(Object.hasOwn(world.desk.ownership, zed.id), false);
  assert.equal(world.backup().documents.shared.grants[zed.id].present, false);
  assert.equal(world.backup().documents.layout.grants[zed.id].present, false);

  world.elin.role = 0;
  const demoted = await reconcileDirectPermissions();
  assert.equal(demoted.ok, true, JSON.stringify(demoted));
  for (const map of [world.shared.ownership, world.layout.ownership,
    ...world.notes.map(note => note.ownership)]) {
    assert.equal(Object.hasOwn(map, world.elin.id), false,
      "demoted player loses explicit shared/layout/note grants");
  }
  assert.equal(world.backup().documents.shared.grants[world.elin.id].applied, null);
  assert.equal(world.backup().documents.shared.grants[world.elin.id].written, true);
  assert.deepEqual(world.desk.ownership, deskBefore);

  // A deliberate GM change after a verified write survives reconcile and rollback.
  await world.shared.update({
    ownership: { ...world.shared.ownership, [world.mira.id]: 2 }
  }, { recursive: false });
  const overridden = await reconcileDirectPermissions();
  assert.equal(overridden.ok, true, JSON.stringify(overridden));
  assert.equal(world.shared.ownership[world.mira.id], 2,
    "reconcile preserves the intentional GM override");

  const restored = await returnToRelay();
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.restored, true);
  assert.equal(world.backup(), null);
  assert.equal(world.shared.ownership[world.mira.id], 2,
    "rollback preserves a change that no longer equals the applied level");
  assert.equal(Object.hasOwn(world.shared.ownership, world.elin.id), false);
  assert.equal(Object.hasOwn(world.shared.ownership, zed.id), false);
  for (const player of [world.elin, world.mira, zed]) {
    assert.equal(Object.hasOwn(world.layout.ownership, player.id), false);
    for (const note of world.notes) {
      assert.equal(Object.hasOwn(note.ownership, player.id), false);
    }
  }
  assert.equal(world.layout.ownership.default, -1);
  assert.deepEqual(world.activityPage.ownership, { default: 0, [world.gm.id]: 3 });
  assert.deepEqual(world.historyPage.ownership, { default: 0, [world.gm.id]: 3 });
  assert.deepEqual(world.desk.ownership, deskBefore);
  assert.deepEqual(world.private.ownership, privateBefore);
  assert.deepEqual(world.history.ownership, historyBefore);
});

test("stale desk generation or parent collision refuses rollback before changing anything", async () => {
  const world = await makeSplitWorld({ noteCount: 1 });
  assert.equal((await enableDirect(world)).ok, true);
  const savedBackup = clone(world.backup());
  const before = snapshotOwnership(world);
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "gm-relay");

  await world.setIds({
    ...world.ids,
    desk: { ...world.ids.desk, generation: 2 }
  });
  const staleGeneration = await reconcileDirectPermissions();
  assert.equal(staleGeneration.ok, false);
  assert.equal(staleGeneration.reason, "identityMismatch");
  assert.equal(staleGeneration.backupKept, true);
  assert.deepEqual(world.backup(), savedBackup);
  assert.deepEqual(snapshotOwnership(world), before,
    "a stale generation never restores or rewrites documents");

  const replacementDesk = await JournalEntry.create({
    name: "Replacement Desk",
    flags: { [MODULE_ID]: { container: "desk" } },
    ownership: { default: 2, [world.gm.id]: 3 }
  });
  const replacementLayout = await JournalEntryPage.create({
    _id: world.layout.id,
    name: "__layout__",
    type: LAYOUT_TYPE,
    ownership: { default: -1, [world.gm.id]: 3 },
    system: clone(world.layout.system)
  }, { parent: replacementDesk, keepId: true });
  await world.setIds({
    ...world.ids,
    desk: { version: 1, parentId: replacementDesk.id, generation: 2 }
  });
  const beforeReplacement = clone(replacementLayout.ownership);
  const staleParent = await reconcileDirectPermissions();
  assert.equal(staleParent.ok, false);
  assert.equal(staleParent.reason, "identityMismatch");
  assert.equal(staleParent.backupKept, true);
  assert.deepEqual(world.backup(), savedBackup);
  assert.deepEqual(snapshotOwnership(world), before);
  assert.deepEqual(replacementLayout.ownership, beforeReplacement,
    "rollback does not write the colliding replacement layout");

  await world.setIds(savedBackup ? {
    ...world.ids,
    desk: { version: 1, parentId: world.desk.id, generation: 1 }
  } : world.ids);
  const restored = await reconcileDirectPermissions();
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.restored, true);
  assert.equal(world.backup(), null);
});

test("legacy, partial and cross-mode backups cannot authorize split or legacy writes", async () => {
  // Legacy v1 backup in a split world.
  {
    const world = await makeSplitWorld();
    const before = snapshotOwnership(world);
    const legacy = {
      version: 1,
      at: 1,
      players: [world.elin.id, world.mira.id],
      gms: [world.gm.id],
      shared: { default: 0 },
      pages: {}
    };
    await game.settings.set(MODULE_ID, BACKUP_SETTING, legacy);
    await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "gm-relay");
    const result = await reconcileDirectPermissions();
    assert.equal(result.ok, false);
    assert.equal(result.reason, "deskUnsupported");
    assert.deepEqual(world.backup(), legacy);
    assert.deepEqual(snapshotOwnership(world), before);
  }

  // Partial / legacy-shaped v2 backups in a split world.
  for (const mutateIdentity of [
    identity => { delete identity.activityPageId; },
    identity => { delete identity.deskParentId; delete identity.deskGeneration; },
    identity => { identity.deskParentId = ""; identity.deskGeneration = null; }
  ]) {
    const world = await makeSplitWorld();
    assert.equal((await enableDirect(world)).ok, true);
    const backup = clone(world.backup());
    mutateIdentity(backup.identity);
    const before = snapshotOwnership(world);
    await game.settings.set(MODULE_ID, BACKUP_SETTING, backup);
    await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "gm-relay");
    const result = await reconcileDirectPermissions();
    assert.equal(result.ok, false);
    assert.equal(result.reason, "deskUnsupported", JSON.stringify(result));
    assert.equal(result.backupKept, true);
    assert.deepEqual(world.backup(), backup);
    assert.deepEqual(snapshotOwnership(world), before,
      "unsupported backup never authorizes restore writes");
  }

  // A backup missing required split records is incomplete even with a matching identity.
  for (const mutateDocuments of [
    backup => { delete backup.documents.layout; },
    backup => { delete backup.documents.pages[Object.keys(backup.documents.pages)
      .find(id => backup.documents.pages[id].type === ACTIVITY_TYPE)]; },
    backup => { delete backup.documents.shared; }
  ]) {
    const world = await makeSplitWorld();
    assert.equal((await enableDirect(world)).ok, true);
    const backup = clone(world.backup());
    mutateDocuments(backup);
    const before = snapshotOwnership(world);
    await game.settings.set(MODULE_ID, BACKUP_SETTING, backup);
    await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "gm-relay");
    const result = await reconcileDirectPermissions();
    assert.equal(result.ok, false);
    assert.equal(result.reason, "deskUnsupported", JSON.stringify(result));
    assert.deepEqual(world.backup(), backup);
    assert.deepEqual(snapshotOwnership(world), before);
  }

  // Split-shaped backup in a legacy world.
  {
    const gm = makeUser(testId("LegacyProvGM"), { isGM: true, name: "GM" });
    const elin = makeUser(testId("LegacyProvEl"), { name: "Elin", role: 1 });
    const env = installFoundry({ user: gm, users: [gm, elin], worldId: `legacy-provision-${++sequence}` });
    const containers = await makeContainers(env);
    containers.shared.ownership = { default: 0, [gm.id]: 3 };
    containers.shared.pages.get(containers.ids.layoutPage).ownership = { default: 0, [gm.id]: 3 };
    const before = clone({
      shared: containers.shared.ownership,
      layout: containers.shared.pages.get(containers.ids.layoutPage).ownership
    });
    const splitBackup = {
      version: 2,
      status: "active",
      at: 1,
      updatedAt: 1,
      identity: {
        worldId: game.world.id,
        sharedId: containers.ids.shared,
        layoutPageId: containers.ids.layoutPage,
        activityPageId: containers.ids.activityPage,
        historyId: containers.ids.history,
        historyPageId: containers.ids.historyPage,
        deskParentId: "ForeignDeskParent01",
        deskGeneration: 1
      },
      players: [elin.id],
      gms: [gm.id],
      documents: {}
    };
    await game.settings.set(MODULE_ID, BACKUP_SETTING, splitBackup);
    await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "gm-relay");
    const result = await reconcileDirectPermissions();
    assert.equal(result.ok, false);
    assert.equal(result.reason, "identityMismatch");
    assert.deepEqual(game.settings.get(MODULE_ID, BACKUP_SETTING), splitBackup);
    assert.deepEqual(clone({
      shared: containers.shared.ownership,
      layout: containers.shared.pages.get(containers.ids.layoutPage).ownership
    }), before);
  }
});

test("invalid split worlds refuse with deskUnsupported before changing anything", async () => {
  const variants = [
    ["desk default OWNER", async world => { world.desk.ownership = { default: 3, [world.gm.id]: 3 }; }],
    ["desk default NONE", async world => { world.desk.ownership = { default: 0, [world.gm.id]: 3 }; }],
    ["desk parent player ownership", async world => {
      world.desk.ownership = { default: 2, [world.gm.id]: 3, [world.elin.id]: 3 };
    }],
    ["desk parent without GM owner", async world => { world.desk.ownership = { default: 2 }; }],
    ["missing desk layout", async world => { world.desk.pages.delete(world.layout.id); }],
    ["wrong desk layout type", async world => { world.layout.type = NOTE_TYPE; }],
    ["wrong desk layout parent", async world => { world.layout.parent = world.shared; }],
    ["extra desk layout page", async world => {
      await JournalEntryPage.create({
        name: "__layout__",
        type: LAYOUT_TYPE,
        ownership: { default: -1, [world.gm.id]: 3 },
        system: {}
      }, { parent: world.desk });
    }],
    ["layout default OWNER", async world => {
      world.layout.ownership = { ...world.layout.ownership, default: 3 };
    }],
    ["overlapping container ids", async world => {
      await game.settings.set(MODULE_ID, "containerIds", {
        ...world.ids, private: world.shared.id
      });
    }],
    ["missing activity doc", async world => { world.shared.pages.delete(world.activityPage.id); }],
    ["missing history doc", async world => { world.history.pages.delete(world.historyPage.id); }],
    ["malformed activity grant", async world => { world.activityPage.ownership = []; }],
    ["protected default OWNER", async world => {
      world.activityPage.ownership = { default: 3, [world.gm.id]: 3 };
    }],
    ["malformed membership", async world => {
      const list = [world.gm, world.elin, world.elin];
      globalThis.game.users = {
        get: id => list.find(user => user.id === id),
        [Symbol.iterator]: () => list[Symbol.iterator]()
      };
    }],
    ["pre-existing player shared ownership", async world => {
      world.shared.ownership = { ...world.shared.ownership, [world.elin.id]: 3 };
    }],
    ["pre-existing layout non-owner entry", async world => {
      world.layout.ownership = { ...world.layout.ownership, [world.mira.id]: 0 };
    }],
    ["note page under wrong parent", async world => { world.notes[0].parent = world.desk; }]
  ];

  for (const [name, mutate] of variants) {
    const world = await makeSplitWorld({ noteCount: 1 });
    await mutate(world);
    const before = snapshotOwnership(world);
    const journalCount = world.env.journal.size;
    const sharedPageCount = world.shared.pages.size;
    await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "direct");
    const result = await reconcileDirectPermissions();
    assert.equal(result.ok, false, `${name}: must refuse`);
    assert.equal(result.reason, "deskUnsupported", `${name}: ${JSON.stringify(result)}`);
    assert.equal(world.backup(), null, `${name}: no backup is created`);
    assert.deepEqual(snapshotOwnership(world), before, `${name}: ownership is untouched`);
    assert.equal(world.env.journal.size, journalCount, `${name}: no container is created`);
    assert.equal(world.shared.pages.size, sharedPageCount, `${name}: no page is created`);
  }
});

test("split writes stay on configured parents through grant batch and rollback and skip invalid restore state", async () => {
  const world = await makeSplitWorld({ noteCount: 3 });
  assert.equal((await enableDirect(world)).ok, true);
  const zed = makeUser(testId("DeskProvZed"), { name: "Zed", role: 1 });
  world.setUsers([world.gm, world.elin, world.mira, zed]);

  const writes = [];
  const originals = [];
  const watch = (label, document) => {
    const original = document.update.bind(document);
    originals.push([document, original]);
    document.update = async function update(changes, options) {
      writes.push({ label, id: this.id, parentId: this.parent?.id ?? null });
      return original(changes, options);
    };
  };
  watch("shared", world.shared);
  watch("desk", world.desk);
  watch("layout", world.layout);
  watch("activity", world.activityPage);
  watch("historyPage", world.historyPage);
  for (const [index, note] of world.notes.entries()) watch(`note${index}`, note);
  let deskBatches = 0;
  let sharedBatches = 0;
  const batchIds = [];
  const originalDeskBatch = world.desk.updateEmbeddedDocuments;
  const originalSharedBatch = world.shared.updateEmbeddedDocuments;
  world.desk.updateEmbeddedDocuments = async (...args) => {
    deskBatches += 1;
    return originalDeskBatch.apply(world.desk, args);
  };
  world.shared.updateEmbeddedDocuments = async (...args) => {
    sharedBatches += 1;
    batchIds.push(args[1].map(update => update._id).sort());
    assert.equal(args[1].every(update => world.shared.pages.has(update._id)), true);
    return originalSharedBatch.apply(world.shared, args);
  };

  try {
    writes.length = 0;
    sharedBatches = 0;
    const joined = await reconcileDirectPermissions();
    assert.equal(joined.ok, true, JSON.stringify(joined));
    assert.equal(deskBatches, 0);
    assert.equal(sharedBatches, 1, "note page grants use one shared-parent batch");
    assert.equal(writes.some(write => write.label === "desk"), false);
    const layoutGrant = writes.filter(write => write.label === "layout");
    assert.ok(layoutGrant.length >= 1);
    assert.ok(layoutGrant.every(write => write.id === world.layout.id
      && write.parentId === world.desk.id));
    assert.ok(writes.find(write => write.label === "shared")?.parentId === null
      || writes.find(write => write.label === "shared")?.id === world.shared.id);

    writes.length = 0;
    sharedBatches = 0;
    batchIds.length = 0;
    const restored = await returnToRelay();
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.equal(restored.restored, true);
    assert.equal(world.backup(), null);
    assert.equal(deskBatches, 0);
    assert.equal(sharedBatches, 1, "rollback batches note restores on the shared parent");
    assert.deepEqual(batchIds[0], world.notes.map(note => note.id).sort(),
      "the batch contains only notes-parent pages");
    assert.equal(writes.some(write => write.label === "desk"), false);
    assert.ok(writes.filter(write => write.label === "layout")
      .every(write => write.id === world.layout.id && write.parentId === world.desk.id));
    assert.ok(writes.filter(write => write.label.startsWith("note"))
      .every(write => write.parentId === world.shared.id));
    assert.ok(writes.filter(write => write.label === "activity")
      .every(write => write.parentId === world.shared.id));
    assert.ok(writes.filter(write => write.label === "historyPage")
      .every(write => write.parentId === world.history.id));
  } finally {
    for (const [document, original] of originals) document.update = original;
    world.desk.updateEmbeddedDocuments = originalDeskBatch;
    world.shared.updateEmbeddedDocuments = originalSharedBatch;
  }

  const invalid = await makeSplitWorld({ noteCount: 2 });
  assert.equal((await enableDirect(invalid)).ok, true);
  const savedBackup = clone(invalid.backup());
  invalid.notes[0].parent = invalid.desk;
  const before = snapshotOwnership(invalid);
  const refused = await restoreFromBackup({
    shared: invalid.shared,
    history: invalid.history,
    ids: invalid.ids,
    backup: savedBackup,
    game
  });
  assert.equal(refused.verified, false);
  assert.equal(refused.reason, "deskUnsupported");
  assert.deepEqual(snapshotOwnership(invalid), before,
    "invalid parent state is rejected before any restore write");
});

test("legacy direct worlds without a desk setting keep their existing backup and rollback behavior", async () => {
  const gm = makeUser(testId("LegacyDefaultGM"), { isGM: true, name: "GM" });
  const elin = makeUser(testId("LegacyDefaultEl"), { name: "Elin", role: 1 });
  const env = installFoundry({
    user: gm, users: [gm, elin], worldId: `legacy-default-${++sequence}`
  });
  const containers = await makeContainers(env);
  containers.shared.ownership = { default: 0, [gm.id]: 3 };
  containers.shared.pages.get(containers.ids.layoutPage).ownership = { default: 0, [gm.id]: 3 };

  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "direct");
  const granted = await reconcileDirectPermissions();
  assert.equal(granted.ok, true, JSON.stringify(granted));
  assert.equal(containers.shared.ownership[elin.id], 3);
  assert.equal(containers.shared.pages.get(containers.ids.layoutPage).ownership[elin.id], 3);
  const backup = game.settings.get(MODULE_ID, BACKUP_SETTING);
  assert.equal(backup.identity.deskParentId, "");
  assert.equal(backup.identity.deskGeneration, null);
  assert.equal(Object.hasOwn(containers.ids, "desk"), false);

  const restored = await returnToRelay();
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.restored, true);
  assert.equal(game.settings.get(MODULE_ID, BACKUP_SETTING), null);
  assert.equal(Object.hasOwn(containers.shared.ownership, elin.id), false);
  assert.equal(Object.hasOwn(
    containers.shared.pages.get(containers.ids.layoutPage).ownership, elin.id
  ), false);
});

test("directModeWritable gates split writes on the raw active backup identity for players and GM", async () => {
  const world = await makeSplitWorld({ noteCount: 2 });
  assert.equal((await enableDirect(world)).ok, true);
  const validBackup = clone(world.backup());
  const players = [world.gm, world.elin, world.mira];
  const assertWritable = expected => {
    for (const user of players) {
      assert.equal(directModeWritable(user), expected,
        `${user.name} writable=${expected}`);
    }
  };

  assertWritable(true);
  const writeStates = [];

  const staleGeneration = clone(validBackup);
  staleGeneration.identity.deskGeneration = 2;
  writeStates.push(["stale generation", staleGeneration]);

  const wrongParent = clone(validBackup);
  wrongParent.identity.deskParentId = "WrongDeskParent01";
  writeStates.push(["wrong parent", wrongParent]);

  for (const key of [
    "worldId", "sharedId", "layoutPageId", "activityPageId", "historyId", "historyPageId"
  ]) {
    const wrong = clone(validBackup);
    wrong.identity[key] = "DifferentDocument01";
    writeStates.push([`wrong ${key}`, wrong]);
  }

  for (const key of ["worldId", "activityPageId", "deskParentId", "deskGeneration"]) {
    const partial = clone(validBackup);
    delete partial.identity[key];
    writeStates.push([`missing ${key}`, partial]);
  }

  const versionOne = clone(validBackup);
  versionOne.version = 1;
  writeStates.push(["legacy version", versionOne]);

  for (const status of ["restoring", "restore-incomplete", "unknown", undefined]) {
    const badStatus = clone(validBackup);
    if (status === undefined) delete badStatus.status;
    else badStatus.status = status;
    writeStates.push([`status ${String(status)}`, badStatus]);
  }

  for (const mutateDocuments of [
    backup => { delete backup.documents.layout; },
    backup => { delete backup.documents.history; },
    backup => { delete backup.documents.shared; },
    backup => { delete backup.documents.pages[world.activityPage.id]; }
  ]) {
    const partialDocuments = clone(validBackup);
    mutateDocuments(partialDocuments);
    writeStates.push(["partial documents", partialDocuments]);
  }

  for (const [name, rawBackup] of writeStates) {
    await game.settings.set(MODULE_ID, BACKUP_SETTING, rawBackup);
    assertWritable(false);
    assert.equal(directModeWritable(world.gm), false, `${name}: GM is not exempt`);
  }

  await game.settings.set(MODULE_ID, BACKUP_SETTING, validBackup);
  assertWritable(true);

  const originalGet = game.settings.get;
  game.settings.get = (moduleId, key, ...rest) => {
    if (moduleId === MODULE_ID && key === BACKUP_SETTING) {
      throw new Error("simulated backup read failure");
    }
    return originalGet.call(game.settings, moduleId, key, ...rest);
  };
  try {
    assertWritable(false);
    assert.equal(directModeWritable(world.gm), false,
      "a throwing backup read refuses GM writes too");
  } finally {
    game.settings.get = originalGet;
  }
  assertWritable(true);
});

test("split directModeWritable stays O(1) on backup records and does not read history or private data", async () => {
  const world = await makeSplitWorld({ noteCount: 2 });
  assert.equal((await enableDirect(world)).ok, true);
  const rawBackup = clone(world.backup());
  let noteTouched = false;
  const pages = rawBackup.documents.pages;
  rawBackup.documents.pages = new Proxy(pages, {
    get(target, property, receiver) {
      if (property === rawBackup.identity.activityPageId) {
        return Reflect.get(target, property, receiver);
      }
      noteTouched = true;
      throw new Error(`directModeWritable traversed note backup data: ${String(property)}`);
    },
    ownKeys(target) {
      noteTouched = true;
      throw new Error("directModeWritable iterated backup notes");
    }
  });
  world.env.settings.set(`${MODULE_ID}.${BACKUP_SETTING}`, rawBackup);
  world.env.journal.delete(world.history.id);
  world.env.journal.delete(world.private.id);

  assert.equal(directModeWritable(world.gm), true,
    "the GM gate needs only version, status, identity and required records");
  assert.equal(directModeWritable(world.elin), true,
    "player writes do not require hidden history or private containers");
  assert.equal(noteTouched, false, "backup note maps were not traversed");
});

test("directModeWritable refuses role-zero stale OWNER grants and preserves null-backup fixtures", async () => {
  const manual = await makeSplitWorld();
  manual.shared.ownership = { ...manual.shared.ownership, [manual.elin.id]: 3 };
  manual.layout.ownership = { ...manual.layout.ownership, [manual.elin.id]: 3 };
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "direct");
  assert.equal(manual.backup(), null);
  assert.equal(directModeWritable(manual.elin), true,
    "a null-backup manual fixture keeps its page-manager write behavior");
  assert.equal(directModeWritable(manual.gm), true);
  assert.equal(directModeWritable(manual.mira), false);

  manual.shared.ownership[manual.mira.id] = 3;
  manual.layout.ownership[manual.mira.id] = 3;
  manual.mira.role = 0;
  assert.equal(directModeWritable(manual.mira), false,
    "role zero is refused even when stale explicit OWNER entries remain");

  const active = await makeSplitWorld();
  assert.equal((await enableDirect(active)).ok, true);
  active.elin.role = 0;
  assert.equal(active.shared.ownership[active.elin.id], 3);
  assert.equal(active.layout.ownership[active.elin.id], 3);
  assert.equal(directModeWritable(active.elin), false,
    "role zero is refused under a valid active split backup despite stale OWNER");
  assert.equal(directModeWritable(active.mira), true);
  assert.equal(directModeWritable(active.gm), true);

  const gm = makeUser(testId("LegacyGateGM"), { isGM: true, name: "GM" });
  const alice = makeUser(testId("LegacyGateAlice"), { name: "Alice", role: 1 });
  const bob = makeUser(testId("LegacyGateBob"), { name: "Bob", role: 0 });
  const env = installFoundry({
    user: gm, users: [gm, alice, bob], worldId: `legacy-gate-${++sequence}`
  });
  const containers = await makeContainers(env);
  containers.shared.ownership = {
    default: 0, [gm.id]: 3, [alice.id]: 3, [bob.id]: 3
  };
  containers.shared.pages.get(containers.ids.layoutPage).ownership = {
    default: 0, [gm.id]: 3, [alice.id]: 3, [bob.id]: 3
  };
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, "direct");
  assert.equal(directModeWritable(alice), true, "default legacy behavior is preserved");
  assert.equal(directModeWritable(gm), true);
  assert.equal(directModeWritable(bob), false,
    "legacy direct mode also refuses nonparticipating role zero with stale OWNER");

  const originalGet = game.settings.get;
  game.settings.get = (moduleId, key, ...rest) => {
    if (moduleId === MODULE_ID && key === BACKUP_SETTING) {
      throw new Error("simulated legacy backup read failure");
    }
    return originalGet.call(game.settings, moduleId, key, ...rest);
  };
  try {
    assert.equal(directModeWritable(alice), false);
    assert.equal(directModeWritable(gm), false);
  } finally {
    game.settings.get = originalGet;
  }
});

test("sidebar hiding removes the exact configured desk parent and never the layout page", async () => {
  const world = await makeSplitWorld();
  const { registerSidebarHiding } = await import("../scripts/store/containers.mjs");
  const hadHtmlElement = Object.hasOwn(globalThis, "HTMLElement");
  const previousHtmlElement = globalThis.HTMLElement;
  try {
    globalThis.HTMLElement = class FakeHTMLElement {};
    registerSidebarHiding();
    const removed = [];
    const element = new globalThis.HTMLElement();
    element.querySelector = selector => {
      const match = /data-entry-id="([^"]+)"/.exec(selector);
      return { remove: () => { removed.push(match?.[1] ?? ""); } };
    };
    Hooks.callAll("renderJournalDirectory", {}, [element]);
    for (const id of [
      world.shared.id, world.history.id, world.private.id, world.desk.id
    ]) {
      assert.ok(removed.includes(id), `sidebar hides configured container ${id}`);
    }
    assert.equal(removed.includes(world.layout.id), false,
      "the layout page id is not treated as a container parent");
    assert.equal(removed.some(id => !id), false);
  } finally {
    if (hadHtmlElement) globalThis.HTMLElement = previousHtmlElement;
    else delete globalThis.HTMLElement;
  }
});
