import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Hooks, JournalEntryPage, installFoundry, makeUser
} from "./fake-foundry.mjs";

const MODULE_ID = "fvtt-journalinator";
const NOTE_TYPE = `${MODULE_ID}.note`;
const LAYOUT_TYPE = `${MODULE_ID}.layout`;
const ACTIVITY_TYPE = `${MODULE_ID}.activity`;
const HISTORY_TYPE = `${MODULE_ID}.history`;
const RESERVATIONS = `flags.${MODULE_ID}.boardGeometryReservations`;
const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};

let sequence = 0;
function testId(prefix) {
  sequence += 1;
  return `${prefix}${String(sequence).padStart(10, "0")}`;
}

function board(name = "Board") {
  return { x: 0, y: 0, width: 1200, height: 900, name, createdBy: "DeskGM0000000001" };
}

function card(x = 100, y = 100, boardId = "a") {
  return {
    x, y, boardId,
    sizing: { mode: "manual", width: 240, minHeight: 140 },
    autoSizeOrigin: { x: x + 120, y },
    rotation: 0
  };
}

/**
 * Build a synthetic split world: shared notes/activity journal, a separate registered desk
 * journal holding the layout page, and an optional same-id shadow under the notes parent.
 */
async function makeDeskWorld({
  withNote = false,
  omitDesk = false,
  deskDescriptor = undefined,
  layoutType = LAYOUT_TYPE,
  layoutOwnership = null,
  deskOwnership = null,
  sharedOwnership = null,
  shadow = false,
  removeDeskLayout = false,
  reparentLayoutToShared = false
} = {}) {
  const worldId = `desk-world-${++sequence}`;
  const gm = makeUser(testId("DeskGM"), { isGM: true, name: "GM" });
  const elin = makeUser(testId("DeskEl"), { name: "Elin", role: 1 });
  const mira = makeUser(testId("DeskMi"), { name: "Mira", role: 1 });
  const env = installFoundry({ user: gm, users: [gm, elin, mira], worldId });

  const shared = await JournalEntry.create({
    name: "Journalinator: Shared Journal",
    flags: { [MODULE_ID]: { container: "shared" } },
    ownership: sharedOwnership ?? { default: 0, [gm.id]: 3, [elin.id]: 3, [mira.id]: 3 }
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
    name: "__activity__", type: ACTIVITY_TYPE, system: {}
  }, { parent: shared });
  const historyPage = await JournalEntryPage.create({
    name: "__history__", type: HISTORY_TYPE, system: {}
  }, { parent: history });

  let note = null;
  if (withNote) {
    note = await JournalEntryPage.create({
      _id: "MotionCard000001",
      name: "jn-note-MotionCard000001",
      type: NOTE_TYPE,
      system: {
        schemaVersion: 2, body: "# Desk card", revision: 0, layout: "plain", skin: SKIN,
        attachment: {
          mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
        },
        links: [], authorId: elin.id, createdAt: 1, updatedAt: 1, deleted: null, lastSave: null
      }
    }, { parent: shared, keepId: true });
  }

  const cards = withNote ? { [note.id]: card(100, 100) } : {};
  const layoutSystem = {
    schemaVersion: 2,
    subBoards: { a: board() },
    cards,
    labels: {},
    pins: {},
    pinLinks: {}
  };
  const layout = await JournalEntryPage.create({
    name: "__layout__",
    type: layoutType,
    ownership: layoutOwnership ?? {
      default: -1, [gm.id]: 3, [elin.id]: 3, [mira.id]: 3
    },
    system: layoutSystem
  }, { parent: omitDesk ? shared : desk });
  if (reparentLayoutToShared) layout.parent = shared;
  if (removeDeskLayout) desk.pages.delete(layout.id);

  let shadowPage = null;
  if (shadow || removeDeskLayout) {
    shadowPage = await JournalEntryPage.create({
      _id: layout.id,
      name: "__layout__",
      type: LAYOUT_TYPE,
      ownership: { default: 3, [gm.id]: 3 },
      system: {
        schemaVersion: 2,
        subBoards: { shadow: board("Shadow") },
        cards: {},
        labels: { shadowLabel: { x: 1, y: 1, text: "shadow" } },
        pins: { shadowPin: { x: 1, y: 1, noteId: "" } },
        pinLinks: {}
      }
    }, { parent: shared, keepId: true });
  }

  const descriptor = deskDescriptor === undefined
    ? { version: 1, parentId: desk.id, generation: 1 }
    : deskDescriptor;
  const ids = {
    shared: shared.id,
    history: history.id,
    private: privateJournal.id,
    layoutPage: layout.id,
    activityPage: activityPage.id,
    historyPage: historyPage.id,
    ...(omitDesk ? {} : { desk: descriptor })
  };
  await game.settings.set(MODULE_ID, "containerIds", ids);
  await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);

  return {
    env, gm, elin, mira, shared, history, private: privateJournal, desk,
    layout, shadow: shadowPage, activityPage, historyPage, note, ids, worldId
  };
}

async function enableDirect() {
  // Independent editing is always active; no world mode setting is written.
}

function readContainerIds() {
  return game.settings.get(MODULE_ID, "containerIds");
}

async function mutateDescriptor(mutate) {
  const ids = readContainerIds();
  await game.settings.set(MODULE_ID, "containerIds", {
    ...ids,
    desk: mutate({ ...ids.desk })
  });
}

test("legacy worlds keep reading the layout page from the supplied shared container", async () => {
  const world = await makeDeskWorld({ omitDesk: true });
  const { layoutPage } = await import("../scripts/socket/core.mjs");
  const { notesStore } = await import("../scripts/store/notes-store.mjs");
  const lightweightShared = {
    id: world.shared.id,
    pages: new Map([[world.layout.id, { id: world.layout.id, type: LAYOUT_TYPE }]])
  };
  assert.equal(layoutPage(lightweightShared), lightweightShared.pages.get(world.layout.id));
  assert.equal(notesStore.getSharedLayout().schemaVersion, 2);
  assert.equal(Object.hasOwn(world.ids, "desk"), false);
});

test("desk binding routes layout reads away from a wrong same-id shared shadow", async () => {
  const world = await makeDeskWorld({ shadow: true });
  const { resolveDeskBinding, resolveLayoutPage } = await import("../scripts/store/desk-binding.mjs");
  const { layoutPage } = await import("../scripts/socket/core.mjs");
  const { notesStore } = await import("../scripts/store/notes-store.mjs");
  const { isSharedLayoutMetadataChange } = await import("../scripts/layout-metadata-change.mjs");
  const { sharedLayoutPage } = await import("../scripts/appearance/runtime/context.mjs");

  const binding = resolveDeskBinding({ ids: world.ids, game, user: world.gm });
  assert.equal(binding.ok, true);
  assert.equal(binding.mode, "desk");
  assert.equal(binding.layout, world.layout);
  assert.equal(resolveLayoutPage(world.shared, { ids: world.ids }), world.layout);
  assert.equal(layoutPage(world.shared), world.layout);
  assert.equal(notesStore.getLayout().subBoards.a.name, "Board");
  assert.equal(notesStore.getSchemaStatus().current, true);
  assert.equal(sharedLayoutPage(), world.layout);
  assert.equal(isSharedLayoutMetadataChange(world.layout, {
    [`${RESERVATIONS}.claim_1`]: {
      kind: "geometry", by: world.elin.id, at: 100, expires: 12100
    }
  }), true);
  assert.equal(isSharedLayoutMetadataChange(world.shadow, {
    [`${RESERVATIONS}.claim_1`]: {
      kind: "geometry", by: world.elin.id, at: 100, expires: 12100
    }
  }), false, "the same-id shared shadow is not the configured desk layout");
});

test("invalid, missing or same-parent desk bindings fail closed including for the GM", async () => {
  const { resolveDeskBinding, resolveLayoutPage } = await import("../scripts/store/desk-binding.mjs");
  const { notesStore } = await import("../scripts/store/notes-store.mjs");
  const { directModeWritable } = await import("../scripts/store/direct-permissions.mjs");

  const variants = [
    async world => mutateDescriptor(desk => ({ ...desk, extra: true })),
    async world => mutateDescriptor(desk => ({ ...desk, version: 2 })),
    async world => mutateDescriptor(desk => ({ ...desk, generation: 0 })),
    async world => mutateDescriptor(desk => ({ ...desk, generation: 1.5 })),
    async world => mutateDescriptor(desk => ({ ...desk, generation: "1" })),
    async world => mutateDescriptor(desk => ({ ...desk, parentId: world.shared.id }))
  ];
  for (const mutate of variants) {
    const world = await makeDeskWorld();
    await mutate(world);
    const ids = readContainerIds();
    assert.equal(resolveDeskBinding({ ids, game, user: world.gm }).ok, false);
    assert.equal(resolveLayoutPage(world.shared, { ids }), null);
    assert.equal(notesStore.getLayout(), null);
    assert.equal(notesStore.getSchemaStatus().current, false);
    await enableDirect();
    assert.equal(directModeWritable(world.gm), false, "GM is not exempt from validation");
  }

  const wrongType = await makeDeskWorld({ layoutType: NOTE_TYPE });
  assert.equal(resolveDeskBinding({ ids: wrongType.ids, game, user: wrongType.gm }).ok, false);
  assert.equal(resolveLayoutPage(wrongType.shared, { ids: wrongType.ids }), null);
  assert.equal(notesStore.getSchemaStatus().current, false);

  const wrongParent = await makeDeskWorld({ reparentLayoutToShared: true });
  assert.equal(resolveDeskBinding({ ids: wrongParent.ids, game, user: wrongParent.gm }).ok, false);
  assert.equal(resolveLayoutPage(wrongParent.shared, { ids: wrongParent.ids }), null);
  assert.equal(notesStore.getSchemaStatus().current, false);

  const missingParent = await makeDeskWorld({
    deskDescriptor: { version: 1, parentId: "MissingDesk00001", generation: 1 }
  });
  assert.equal(resolveDeskBinding({ ids: missingParent.ids, game, user: missingParent.gm }).ok, false);
  assert.equal(resolveLayoutPage(missingParent.shared, { ids: missingParent.ids }), null);
});

test("desk mode never falls back to a same-id shared shadow when desk layout is missing", async () => {
  const world = await makeDeskWorld({ shadow: true, removeDeskLayout: true });
  const { resolveLayoutPage } = await import("../scripts/store/desk-binding.mjs");
  const { notesStore } = await import("../scripts/store/notes-store.mjs");
  const { ensureContainers } = await import("../scripts/store/containers.mjs");
  const { reconcileDirectPermissions, DIRECT_BACKUP_SETTING } =
    await import("../scripts/store/direct-permissions.mjs");
  const { sharedLayoutPage } = await import("../scripts/appearance/runtime/context.mjs");

  assert.equal(world.shadow.id, world.layout.id);
  assert.equal(resolveLayoutPage(world.shared, { ids: world.ids }), null);
  assert.equal(notesStore.getLayout(), null);
  assert.equal(notesStore.getSchemaStatus().current, false);
  assert.equal(sharedLayoutPage(), null);

  const journalCount = world.env.journal.size;
  const sharedPageCount = world.shared.pages.size;
  const before = structuredClone({
    shared: world.shared.ownership,
    desk: world.desk.ownership,
    layout: world.layout.ownership
  });
  const ensured = await ensureContainers();
  assert.deepEqual(ensured, world.ids);
  assert.equal(world.env.journal.size, journalCount, "ensure does not create a desk/split container");
  assert.equal(world.shared.pages.size, sharedPageCount, "ensure does not recreate layout under shared");
  assert.equal(world.shared.pages.has(world.layout.id), true, "the shadow is never repaired or overwritten");

  await enableDirect();
  const reconciled = await reconcileDirectPermissions();
  assert.equal(reconciled.ok, false);
  assert.equal(reconciled.reason, "deskUnsupported");
  assert.equal(game.settings.get(MODULE_ID, DIRECT_BACKUP_SETTING), null);
  assert.deepEqual(world.shared.ownership, before.shared);
  assert.deepEqual(world.desk.ownership, before.desk);
  assert.deepEqual(world.layout.ownership, before.layout);
});

test("typed grants allow page OWNER under a visible non-owner desk parent and reject non-owner writes", async () => {
  const world = await makeDeskWorld();
  world.desk.ownership = { default: 2, [world.gm.id]: 3 };
  world.layout.ownership = { default: -1, [world.gm.id]: 3, [world.elin.id]: 3 };
  await enableDirect();
  const { directModeWritable } = await import("../scripts/store/direct-permissions.mjs");
  const { resolveDeskBinding } = await import("../scripts/store/desk-binding.mjs");
  const { notesStore } = await import("../scripts/store/notes-store.mjs");
  const { ensureContainers } = await import("../scripts/store/containers.mjs");
  const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");

  assert.equal(directModeWritable(world.elin), true,
    "explicit page OWNER works when the desk parent is only OBSERVER");
  assert.equal(directModeWritable(world.mira), false,
    "the page inherits OBSERVER from the desk parent, not OWNER");
  globalThis.game.user = world.mira;
  assert.equal(notesStore.getLayout().subBoards.a.name, "Board",
    "a visible non-owner parent still permits observing the layout page");
  assert.equal(resolveDeskBinding({ ids: world.ids, game, user: world.mira }).ok, true);
  globalThis.game.user = world.gm;
  assert.equal(directModeWritable(world.gm), true);

  world.layout.ownership[world.mira.id] = 0;
  globalThis.game.user = world.mira;
  assert.equal(notesStore.getLayout(), null);
  assert.equal(resolveDeskBinding({ ids: world.ids, game, user: world.mira }).ok, false);
  assert.equal(directModeWritable(world.mira), false);
  globalThis.game.user = world.gm;

  const ownershipBefore = structuredClone({
    shared: world.shared.ownership,
    desk: world.desk.ownership,
    layout: world.layout.ownership,
    activity: world.activityPage.ownership,
    history: world.historyPage.ownership
  });
  const journalCount = world.env.journal.size;
  await ensureContainers();
  const reconciled = await reconcileDirectPermissions();
  assert.equal(reconciled.reason, "deskUnsupported");
  assert.equal(world.env.journal.size, journalCount);
  assert.deepEqual({
    shared: world.shared.ownership,
    desk: world.desk.ownership,
    layout: world.layout.ownership,
    activity: world.activityPage.ownership,
    history: world.historyPage.ownership
  }, ownershipBefore, "desk worlds are not auto-provisioned or granted by reconciliation");
});

test("layoutMotion routes two fresh reads and both updates to the desk and history undo reads only desk", async () => {
  const world = await makeDeskWorld({ withNote: true, shadow: true });
  await enableDirect();
  world.gm.active = false;
  globalThis.game.user = world.elin;
  const socket = await import("../scripts/socket.mjs");
  const {
    clearDirectHistory, directHistoryState, replayDirectHistory
  } = await import("../scripts/direct-history.mjs");

  const reads = [];
  const previousDatabase = Object.hasOwn(JournalEntryPage, "database")
    ? JournalEntryPage.database : undefined;
  const hadDatabase = Object.hasOwn(JournalEntryPage, "database");
  JournalEntryPage.database = {
    async get(_DocumentClass, request) {
      if (request.parent !== world.desk) {
        throw new Error(`unexpected fresh-read parent ${request.parent?.id ?? "missing"}`);
      }
      reads.push({
        parent: request.parent,
        parentId: request.parent?.id ?? null,
        query: structuredClone(request.query ?? {})
      });
      if (request.query?._id !== world.layout.id) return [];
      return [{
        id: world.layout.id,
        _id: world.layout.id,
        name: world.layout.name,
        type: world.layout.type,
        parent: world.desk,
        ownership: structuredClone(world.layout.ownership ?? {}),
        flags: structuredClone(world.layout.flags ?? {}),
        system: structuredClone(world.layout.system ?? {}),
        async update() { throw new Error("detached snapshot must not be updated"); }
      }];
    }
  };

  const updates = [];
  const originalUpdate = world.layout.update.bind(world.layout);
  world.layout.update = async function update(changes) {
    updates.push({ page: this, pageId: this.id, changes: structuredClone(changes) });
    return originalUpdate(changes);
  };
  const originalShadowUpdate = world.shadow.update.bind(world.shadow);
  let shadowUpdates = 0;
  world.shadow.update = async function update(changes) {
    shadowUpdates += 1;
    return originalShadowUpdate(changes);
  };

  try {
    clearDirectHistory({ userId: world.elin.id, shared: world.shared });
    const motion = {
      kind: "cards", id: world.note.id, x: 300, y: 100,
      expected: {
        x: 100, y: 100, boardId: "a", origin: { x: 220, y: 100 }
      }
    };
    assert.equal(await socket.requestWrite({ type: "layoutMotion", motions: [motion] }), true);
    assert.equal(world.layout.system.cards[world.note.id].x, 300);
    assert.equal(world.layout.system.cards[world.note.id].y, 100);
    assert.deepEqual(world.layout.system.cards[world.note.id].autoSizeOrigin, { x: 420, y: 100 });
    assert.equal(shadowUpdates, 0, "the shared same-id shadow is never updated");
    assert.equal(world.shadow.system.cards[world.note.id], undefined);

    assert.equal(reads.length, 2, "reservation acquisition and post-commit verification each read once");
    assert.ok(reads.every(read => read.parent === world.desk && read.parentId === world.desk.id));
    assert.ok(reads.every(read => read.query._id === world.layout.id));
    assert.equal(updates.length, 2, "claim publish and combined move+release each write once");
    assert.ok(updates.every(update => update.pageId === world.layout.id));
    const prefix = `flags.${MODULE_ID}.boardGeometryReservations.`;
    const publishKey = Object.keys(updates[0].changes).find(key => key.startsWith(prefix));
    assert.ok(publishKey, "the first update publishes only its own claim");
    assert.deepEqual(Object.keys(updates[0].changes), [publishKey]);
    const claimKey = publishKey.slice(prefix.length);
    assert.equal(updates[1].changes[`${prefix}-=${claimKey}`], null, "the move update releases its own claim");
    assert.equal(updates[1].changes[`system.cards.${world.note.id}.x`], 300);
    assert.equal(updates[1].changes[`system.cards.${world.note.id}.y`], 100);
    assert.deepEqual(Object.keys(world.layout.flags?.[MODULE_ID]?.boardGeometryReservations ?? {}), []);
    assert.equal(directHistoryState({ userId: world.elin.id, shared: world.shared }).canUndo, true);

    reads.length = 0;
    updates.length = 0;
    const notices = [];
    assert.equal(await replayDirectHistory("undo", {
      userId: world.elin.id, shared: world.shared, notify: message => notices.push(message)
    }), true, notices.join("; "));
    assert.equal(world.layout.system.cards[world.note.id].x, 100);
    assert.ok(reads.length >= 2);
    assert.ok(reads.every(read => read.parent === world.desk && read.parentId === world.desk.id),
      "history layout verification reads the desk parent only");
    assert.ok(updates.every(update => update.pageId === world.layout.id),
      "history layout replay writes the desk page only");
    assert.equal(shadowUpdates, 0);
  } finally {
    world.layout.update = originalUpdate;
    world.shadow.update = originalShadowUpdate;
    if (hadDatabase) JournalEntryPage.database = previousDatabase;
    else delete JournalEntryPage.database;
  }
});

test("a replaced desk parent or stale binding is rejected across a pending reservation wait", async () => {
  const world = await makeDeskWorld({ withNote: true });
  await enableDirect();
  world.gm.active = false;
  globalThis.game.user = world.elin;
  const socket = await import("../scripts/socket.mjs");
  const {
    captureLayoutBinding, resolveDeskBinding, verifyLayoutBinding
  } = await import("../scripts/store/desk-binding.mjs");
  const { layoutPage } = await import("../scripts/socket/core.mjs");

  const staleSnapshot = captureLayoutBinding(world.shared, world.layout, {
    user: world.elin, requireWrite: true
  });
  assert.equal(staleSnapshot.ok, true);
  const newDesk = await JournalEntry.create({
    name: "Replacement Desk",
    flags: { [MODULE_ID]: { container: "desk" } },
    ownership: { default: 2, [world.gm.id]: 3 }
  });
  const newLayout = await JournalEntryPage.create({
    _id: world.layout.id,
    name: "__layout__",
    type: LAYOUT_TYPE,
    ownership: structuredClone(world.layout.ownership),
    system: structuredClone(world.layout.system)
  }, { parent: newDesk, keepId: true });

  let transitioned = false;
  const oldWrites = [];
  const originalUpdate = world.layout.update.bind(world.layout);
  world.layout.update = async function update(changes) {
    oldWrites.push(structuredClone(changes));
    const result = await originalUpdate(changes);
    if (!transitioned) {
      transitioned = true;
      world.env.journal.delete(world.desk.id);
      await game.settings.set(MODULE_ID, "containerIds", {
        ...readContainerIds(),
        desk: { version: 1, parentId: newDesk.id, generation: 2 }
      });
    }
    return result;
  };

  try {
    const motion = {
      kind: "cards", id: world.note.id, x: 300, y: 100,
      expected: {
        x: 100, y: 100, boardId: "a", origin: { x: 220, y: 100 }
      }
    };
    assert.equal(await socket.requestWrite({ type: "layoutMotion", motions: [motion] }), false);
    assert.equal(transitioned, true);
    assert.equal(world.layout.system.cards[world.note.id].x, 100,
      "the old desk page receives no system mutation after replacement");
    assert.equal(newLayout.system.cards[world.note.id].x, 100,
      "the replacement desk page is not written by the stale operation");
    assert.equal(Object.keys(world.layout.flags?.[MODULE_ID]?.boardGeometryReservations ?? {}).length, 0,
      "the rejected operation still releases its own claim");
    assert.ok(oldWrites.every(changes => !Object.keys(changes).some(key => key.startsWith("system."))));
    assert.equal(verifyLayoutBinding(staleSnapshot, {
      shared: world.shared, layout: world.layout, requireWrite: true
    }).ok, false);
    const current = resolveDeskBinding({
      ids: readContainerIds(), game, user: world.elin
    });
    assert.equal(current.ok, true);
    assert.equal(current.deskParent, newDesk);
    assert.equal(current.layout, newLayout);
    assert.equal(layoutPage(world.shared), newLayout);
  } finally {
    world.layout.update = originalUpdate;
  }
});

test("metadata filter, appearance preload and app hooks scope desk layout updates away from shadows", async () => {
  const world = await makeDeskWorld({ withNote: true, shadow: true });
  const { isSharedLayoutMetadataChange } = await import("../scripts/layout-metadata-change.mjs");
  const { persistedAppearanceTargets } = await import("../scripts/appearance/runtime/preload.mjs");
  world.layout.system.pins = {
    deskPin: { x: 10, y: 10, noteId: "", boardId: "a", appearance: { revision: 1 } }
  };
  const targets = persistedAppearanceTargets(MODULE_ID);
  assert.ok(targets.some(target => target.kind === "board-pin" && target.pinId === "deskPin"));
  assert.equal(targets.some(target => target.kind === "board-pin" && target.pinId === "shadowPin"), false,
    "preload reads desk pins and shared notes without inferring inventory from a shadow");
  assert.equal(isSharedLayoutMetadataChange(world.layout, {
    [`${RESERVATIONS}.claim_1`]: {
      kind: "geometry", by: world.elin.id, at: 100, expires: 12100
    }
  }), true);
  assert.equal(isSharedLayoutMetadataChange(world.shadow, {
    [`${RESERVATIONS}.claim_1`]: {
      kind: "geometry", by: world.elin.id, at: 100, expires: 12100
    }
  }), false);

  const { JSDOM } = await import("jsdom");
  const showdown = (await import("showdown")).default;
  const dom = new JSDOM("<!doctype html><body></body>", {
    pretendToBeVisual: true, url: "http://localhost/"
  });
  for (const key of [
    "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
    "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
  ]) {
    if (dom.window[key]) globalThis[key] = dom.window[key];
  }
  globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
  globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  globalThis.sessionStorage = dom.window.sessionStorage;
  globalThis.showdown = showdown;
  foundry.utils.cleanHTML = html => html;
  foundry.applications = {
    api: {
      ApplicationV2: class {
        constructor() { this.element = null; }
        render() { return this; }
        close() { return this; }
      },
      DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
    },
    apps: { FilePicker: class { render() {} } }
  };
  const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");

  const originalRaf = window.requestAnimationFrame;
  const originalCancel = window.cancelAnimationFrame;
  const pending = new Map();
  let nextFrame = 1;
  window.requestAnimationFrame = callback => {
    const id = nextFrame++;
    pending.set(id, callback);
    return id;
  };
  window.cancelAnimationFrame = id => { pending.delete(id); };
  const flush = () => {
    const callbacks = [...pending.values()];
    pending.clear();
    for (const callback of callbacks) callback();
  };
  const settle = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  const app = new JournalApp();
  const host = document.createElement("div");
  document.body.append(host);
  globalThis.game.user = world.gm;
  const redraw = async () => {
    app._replaceHTML(await app._renderHTML(await app._prepareContext()), host);
    app._onRender();
  };
  try {
    app.element = host;
    app._onFirstRender();
    app.render = redraw;
    await redraw();
    app.rendered = true;
    flush();
    const canvas = app._sharedCanvas();
    const originalCanvasUpdate = canvas.update;
    let updates = 0;
    canvas.update = function(...args) {
      updates += 1;
      return originalCanvasUpdate.apply(this, args);
    };
    try {
      await settle();
      flush();
      updates = 0;

      await world.layout.update({ [`system.cards.${world.note.id}.x`]: 180 });
      await settle();
      assert.equal(pending.size, 1, "a real desk layout update schedules the shared refresh");
      flush();
      assert.equal(updates, 1, "the desk layout page is scoped as shared");

      Hooks.callAll("updateJournalEntryPage", world.shadow, {
        _id: world.shadow.id,
        [`system.cards.${world.note.id}.x`]: 20
      });
      await settle();
      flush();
      assert.equal(updates, 1, "a same-id shadow under the notes parent is out of scope");

      Hooks.callAll("updateJournalEntryPage", world.layout, {
        [`${RESERVATIONS}.claim_1`]: {
          kind: "geometry", by: world.elin.id, at: 100, expires: 12100
        }
      });
      await settle();
      flush();
      assert.equal(updates, 1, "desk layout metadata still takes the fast path");
    } finally {
      canvas.update = originalCanvasUpdate;
    }
  } finally {
    await app._onClose();
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancel;
    document.body.replaceChildren();
  }
});
