import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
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

const {
  Hooks, JournalEntryPage, installFoundry, makeContainers, makeUser
} = await import("./fake-foundry.mjs");

const MODULE_ID = "fvtt-journalinator";
const NOTE_TYPE = `${MODULE_ID}.note`;
const LAYOUT_TYPE = `${MODULE_ID}.layout`;
const RESERVATIONS = `flags.${MODULE_ID}.boardGeometryReservations`;
const SKIN = {
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
};

const INSTALLED_OPERATOR_VALUE = Symbol("OPERATOR_VALUE");

class InstalledForcedDeletion {
  constructor() {
    this[INSTALLED_OPERATOR_VALUE] = undefined;
  }
}

function patchFoundry() {
  foundry.utils.cleanHTML = html => html;
  foundry.data = {
    ...(foundry.data ?? {}),
    operators: {
      ...(foundry.data?.operators ?? {}),
      ForcedDeletion: InstalledForcedDeletion,
      OPERATOR_VALUE: INSTALLED_OPERATOR_VALUE
    }
  };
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
}

const initial = installFoundry({
  user: makeUser("DeskRenderGM00001", { isGM: true, name: "GM" }),
  users: [makeUser("DeskRenderGM00001", { isGM: true, name: "GM" })]
});
patchFoundry();
await makeContainers(initial);

const { classifySharedLayoutPositionChange, isSharedLayoutPositionChange, sharedLayoutPositionChangeCardIds } =
  await import("../scripts/layout-position-change.mjs");
const { createHookBridge } = await import("../scripts/appearance/runtime/hooks.mjs");
const { startAppearanceRuntime, disposeAppearanceRuntime } = await import("../scripts/appearance/runtime.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");

function board(name = "Board") {
  return { x: 0, y: 0, width: 1200, height: 900, name, createdBy: "DeskRenderGM00001" };
}

function card(x = 100, y = 100, boardId = "a") {
  return {
    x, y, ...(boardId ? { boardId } : {}),
    sizing: { mode: "manual", width: 220, minHeight: 140 },
    autoSizeOrigin: { x: x + 110, y },
    rotation: 0
  };
}

function makeNoteData(title, authorId) {
  return {
    schemaVersion: 2,
    body: `# ${title}\n\nBody for ${title}`,
    revision: 0,
    layout: "plain",
    skin: SKIN,
    attachment: {
      mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
    },
    links: [],
    authorId,
    createdAt: 1,
    updatedAt: 1,
    deleted: null,
    lastSave: null
  };
}

async function makeLegacyWorld(count = 6, { environment = null } = {}) {
  const gm = makeUser("DeskRenderGM00001", { isGM: true, name: "GM" });
  const alice = makeUser("DeskRenderAlice001", { name: "Alice" });
  const env = installFoundry({ user: gm, users: [gm, alice] });
  patchFoundry();
  const containers = (await makeContainers(env, { boards: { a: board() } }));
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  const notes = [];
  const cards = {};
  for (let index = 0; index < count; index += 1) {
    const id = `RenderCard${String(index + 1).padStart(6, "0")}`;
    const note = await JournalEntryPage.create({
      _id: id,
      name: `jn-note-${id}`,
      type: NOTE_TYPE,
      system: makeNoteData(`Card ${index + 1}`, alice.id)
    }, { parent: containers.shared, keepId: true });
    notes.push(note);
    cards[id] = card(60 + index * 170, 80);
  }
  layout.system.subBoards = { a: board() };
  layout.system.cards = cards;
  layout.system.labels = {};
  layout.system.pins = {};
  layout.system.pinLinks = {};
  return { env, gm, alice, containers, layout, notes, cards };
}

async function makeDeskWorld() {
  const gm = makeUser("DeskRenderDeskGM01", { isGM: true, name: "GM" });
  const alice = makeUser("DeskRenderDeskA001", { name: "Alice" });
  const env = installFoundry({ user: gm, users: [gm, alice] });
  patchFoundry();
  const shared = await globalThis.JournalEntry.create({
    name: "Journalinator: Shared Journal",
    flags: { [MODULE_ID]: { container: "shared" } },
    ownership: { default: 0, [gm.id]: 3, [alice.id]: 3 }
  });
  const history = await globalThis.JournalEntry.create({
    name: "Journalinator: History",
    flags: { [MODULE_ID]: { container: "history" } },
    ownership: { default: 0, [gm.id]: 3 }
  });
  const privateJournal = await globalThis.JournalEntry.create({
    name: "Journalinator: Private Journals",
    flags: { [MODULE_ID]: { container: "private" } },
    ownership: { default: 0, [gm.id]: 3 }
  });
  const desk = await globalThis.JournalEntry.create({
    name: "Coordinator Desk",
    flags: { [MODULE_ID]: { container: "desk" } },
    ownership: { default: 2, [gm.id]: 3, [alice.id]: 2 }
  });
  const activity = await JournalEntryPage.create({
    name: "__activity__", type: `${MODULE_ID}.activity`, system: {}
  }, { parent: shared });
  const historyPage = await JournalEntryPage.create({
    name: "__history__", type: `${MODULE_ID}.history`, system: {}
  }, { parent: history });
  const notes = [];
  const cards = {};
  for (let index = 0; index < 4; index += 1) {
    const id = `DeskCard${String(index + 1).padStart(8, "0")}`;
    const note = await JournalEntryPage.create({
      _id: id,
      name: `jn-note-${id}`,
      type: NOTE_TYPE,
      system: makeNoteData(`Desk Card ${index + 1}`, alice.id)
    }, { parent: shared, keepId: true });
    notes.push(note);
    cards[id] = card(80 + index * 200, 100, "a");
  }
  const layout = await JournalEntryPage.create({
    name: "__layout__",
    type: LAYOUT_TYPE,
    ownership: { default: -1, [gm.id]: 3, [alice.id]: 3 },
    system: {
      schemaVersion: 2,
      subBoards: { a: board() },
      cards,
      labels: {},
      pins: {},
      pinLinks: {}
    }
  }, { parent: desk });
  const ids = {
    shared: shared.id,
    history: history.id,
    private: privateJournal.id,
    layoutPage: layout.id,
    activityPage: activity.id,
    historyPage: historyPage.id,
    desk: { version: 1, parentId: desk.id, generation: 1 }
  };
  await game.settings.set(MODULE_ID, "containerIds", ids);
  return { env, gm, alice, shared, history, privateJournal, desk, layout, notes, ids };
}

function installRafQueue() {
  const originalRaf = window.requestAnimationFrame;
  const originalCancel = window.cancelAnimationFrame;
  const pending = new Map();
  let next = 1;
  window.requestAnimationFrame = callback => {
    const id = next++;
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
  return {
    pending, flush, settle,
    restore() {
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancel;
    }
  };
}

async function mountApp() {
  const app = new JournalApp();
  const host = document.createElement("div");
  document.body.append(host);
  app.element = host;
  app._onFirstRender();
  const redraw = async () => {
    app._replaceHTML(await app._renderHTML(await app._prepareContext()), host);
    app._onRender();
  };
  app.render = redraw;
  await redraw();
  return { app, host, redraw };
}

function spyCanvas(canvas) {
  const calls = { keys: [], renders: [], updates: [] };
  const originalKey = canvas.cards.cardRenderKey;
  const originalRender = canvas.cards.renderCard;
  const originalUpdate = canvas.update;
  canvas.cards.cardRenderKey = function(note, ...args) {
    calls.keys.push(note._id);
    return originalKey.call(this, note, ...args);
  };
  canvas.cards.renderCard = function(note, ...args) {
    calls.renders.push(note._id);
    return originalRender.call(this, note, ...args);
  };
  canvas.update = function(notes, layout, options) {
    calls.updates.push(options ?? null);
    return originalUpdate.call(this, notes, layout, options);
  };
  return {
    calls,
    reset() { calls.keys.length = 0; calls.renders.length = 0; calls.updates.length = 0; },
    restore() {
      canvas.cards.cardRenderKey = originalKey;
      canvas.cards.renderCard = originalRender;
      canvas.update = originalUpdate;
    }
  };
}

function positionShape(id, x, y, origin = undefined) {
  return {
    [`system.cards.${id}.x`]: x,
    [`system.cards.${id}.y`]: y,
    ...(origin ? { [`system.cards.${id}.autoSizeOrigin`]: origin } : {})
  };
}

function forcedDeletionOperator() {
  return new InstalledForcedDeletion();
}

function assertCleanup(canvas) {
  if (!canvas) return;
  canvas.disconnectGeometry();
  canvas.root.remove();
}

test("classifier accepts exact ordinary card position patches in flattened and nested shapes", async () => {
  const { layout, notes } = await makeLegacyWorld(2);
  const [a, b] = notes.map(note => note.id);
  const changes = {
    _id: layout.id,
    "_stats.modifiedTime": 123,
    "_stats.lastModifiedBy": "DeskRenderGM00001",
    ...positionShape(a, 240, 180, { x: 350, y: 180 }),
    [`${RESERVATIONS}.-=claim_1`]: null
  };
  assert.equal(isSharedLayoutPositionChange(layout, changes), true);
  assert.deepEqual(sharedLayoutPositionChangeCardIds(layout, changes), [a]);
  assert.deepEqual(classifySharedLayoutPositionChange(layout, changes), {
    kind: "cards", cardIds: [a]
  });

  assert.equal(isSharedLayoutPositionChange(layout, {
    _id: layout.id,
    _stats: { modifiedTime: 456, lastModifiedBy: "DeskRenderGM00001" },
    system: {
      cards: {
        [a]: { x: 10, y: 20 },
        [b]: { x: 30, y: 40, autoSizeOrigin: { x: 50, y: 40 } }
      }
    },
    flags: {
      [MODULE_ID]: { boardGeometryReservations: { "-=claim_1": null } }
    }
  }), true, "nested shape without an origin on one card is ordinary motion");
  assert.deepEqual(sharedLayoutPositionChangeCardIds(layout, {
    system: { cards: { [a]: { x: 10, y: 20 }, [b]: { x: 30, y: 40 } } }
  }), [a, b]);

  assert.equal(isSharedLayoutPositionChange(layout, {
    [`system.cards.${a}.x`]: 10,
    [`system.cards.${a}.y`]: 20,
    [`system.cards.${a}.autoSizeOrigin`]: { x: 120, y: 20 },
    flags: { [MODULE_ID]: { boardGeometryReservations: {} } }
  }), true, "an expanded removal map with no remaining entries is benign");
  assert.equal(isSharedLayoutPositionChange(layout, {
    system: { cards: { [a]: { x: 10, y: 20 } } },
    flags: { [MODULE_ID]: { boardGeometryReservations: {} } },
    _stats: { modifiedTime: 457, lastModifiedBy: "DeskRenderGM00001" }
  }), true, "the expanded commit/release hook shape stays position-only");
  assert.equal(isSharedLayoutPositionChange(layout, {
    system: { cards: { [a]: { x: 10, autoSizeOrigin: { x: 20 } } } }
  }), true, "a changed x axis with its matching origin axis is ordinary motion");
  assert.equal(isSharedLayoutPositionChange(layout, {
    system: { cards: { [a]: { y: 20, autoSizeOrigin: { y: 40 } } } }
  }), true, "a changed y axis with its partial origin is ordinary motion");
  assert.equal(isSharedLayoutPositionChange(layout, {
    ...positionShape(a, 10, 20),
    [`system.cards.${a}.autoSizeOrigin`]: { x: 30 }
  }), true, "a partial origin matching a changed axis is ordinary motion");
  assert.equal(isSharedLayoutPositionChange(layout, {
    ...positionShape(a, 10, 20),
    [`system.cards.${b}.x`]: 30,
    [`system.cards.${b}.autoSizeOrigin`]: { x: 40 }
  }), true, "multiple cards may change different axes");
});

test("classifier accepts observed Foundry nested single-axis ForcedDeletion payload", async () => {
  const { layout, notes } = await makeLegacyWorld(1);
  assert.equal(globalThis.foundry.data.operators.ForcedDeletion, InstalledForcedDeletion,
    "the test installs the real operator constructor path");
  assert.equal(globalThis.foundry.data.operators.OPERATOR_VALUE, INSTALLED_OPERATOR_VALUE,
    "the test installs the real operator symbol path");
  const id = notes[0].id;
  const operator = forcedDeletionOperator();
  assert.deepEqual(Object.keys(operator), [], "genuine operator has no enumerable keys");
  assert.deepEqual(Reflect.ownKeys(operator), [INSTALLED_OPERATOR_VALUE],
    "genuine operator stores only the OPERATOR_VALUE symbol");
  assert.equal(operator[INSTALLED_OPERATOR_VALUE], undefined,
    "genuine deletion operator stores an undefined symbol value");
  const observed = {
    system: { cards: { [id]: { x: 170, autoSizeOrigin: { x: 280 } } } },
    flags: {
      [MODULE_ID]: {
        boardGeometryReservations: {
          "3h51640k6f5h5j0k27122g201": operator
        }
      }
    },
    _stats: { modifiedTime: 1797698605723 },
    _id: layout.id
  };
  assert.equal(isSharedLayoutPositionChange(layout, observed), true);
  assert.deepEqual(sharedLayoutPositionChangeCardIds(layout, observed), [id]);
  assert.equal(isSharedLayoutPositionChange(layout, {
    ...observed,
    flags: {
      [MODULE_ID]: {
        boardGeometryReservations: {
          "3h51640k6f5h5j0k27122g201": {
            "__$OPERATOR$__": "ForcedDeletion", value: undefined
          }
        }
      }
    }
  }), true, "plain exact undefined deletion marker remains harmless");
  assert.equal(isSharedLayoutPositionChange(layout, {
    ...observed,
    flags: {
      [MODULE_ID]: {
        boardGeometryReservations: {
          "3h51640k6f5h5j0k27122g201": {
            "__$OPERATOR$__": "ForcedDeletion", value: "UNDEF"
          }
        }
      }
    }
  }), false, "plain UNDEF serialization sentinel is rejected");
  assert.equal(isSharedLayoutPositionChange(layout, {
    system: { cards: { [id]: { y: 190, autoSizeOrigin: { y: 300 } } } },
    flags: {
      [MODULE_ID]: {
        boardGeometryReservations: { claim_key: forcedDeletionOperator() }
      }
    },
    _stats: { modifiedTime: 1797698605724 },
    _id: layout.id
  }), true, "y-only ForcedDeletion shape is accepted");
  assert.equal(isSharedLayoutPositionChange(layout, {
    ...positionShape(id, 170, 180),
    [`${RESERVATIONS}.claim_key`]: forcedDeletionOperator()
  }), true, "flattened ForcedDeletion key removal is accepted");
});

test("classifier rejects mixed, membership, board, appearance, link, sizing and add/delete shapes", async () => {
  const { layout, notes } = await makeLegacyWorld(2);
  const [a, b] = notes.map(note => note.id);
  const good = positionShape(a, 240, 180, { x: 350, y: 180 });
  const reject = (changes, label, kind = "update") => {
    assert.equal(isSharedLayoutPositionChange(layout, changes, kind), false, label);
  };
  reject(null, "null");
  reject({}, "empty");
  reject({ _id: layout.id }, "id only");
  reject(good, "create hook", "create");
  reject(good, "delete hook", "delete");
  reject({ ...good, "system.cards.rotation": 10 }, "unknown system field");
  reject({ "system.cards.bad id.x": 1, "system.cards.bad id.y": 2 }, "unsafe card id");
  reject({ system: { cards: { "bad.id": { x: 1, y: 2 } } } }, "dotted nested id");
  reject({ "system.cards.__proto__.x": 1, "system.cards.__proto__.y": 2 }, "reserved id");
  reject({ ...good, [`system.cards.${a}.rotation`]: 12 }, "rotation");
  reject({ ...good, [`system.cards.${a}.sizing`]: { mode: "auto" } }, "sizing");
  reject({ ...good, [`system.cards.${a}.boardId`]: "b" }, "board transfer");
  reject({ ...good, "system.subBoards.a.x": 20 }, "sub-board mixed");
  reject({ ...good, [`system.pins.p1.x`]: 10 }, "pin mixed");
  reject({ ...good, [`system.labels.l1.x`]: 10 }, "label mixed");
  reject({ ...good, [`system.cards.${a}.anchors.anchor.appearance.revision`]: 2 }, "appearance");
  reject({ ...good, [`system.cards.${a}.ports`]: {} }, "ports");
  reject({ ...good, [`system.cards.${a}.layer`]: 2 }, "layer");
  reject({ ...good, [`system.cards.${a}.x`]: 241, [`system.cards.${a}.x.extra`]: 1 }, "nested field");
  reject({ ...good, [`system.cards.${a}.-=x`]: null }, "field deletion");
  reject({ ...good, [`system.cards.-=${b}`]: null }, "card deletion");
  reject({ [`system.cards.${a}.x`]: "10", [`system.cards.${a}.y`]: 20 }, "string coordinate");
  reject({ [`system.cards.${a}.x`]: Number.NaN, [`system.cards.${a}.y`]: 20 }, "nan coordinate");
  reject({ [`system.cards.${a}.x`]: Number.POSITIVE_INFINITY, [`system.cards.${a}.y`]: 20 }, "infinity coordinate");
  reject({ [`system.cards.${a}.x`]: 10 }, "single x axis without matching origin");
  reject({ [`system.cards.${a}.x`]: 10, [`${RESERVATIONS}.-=claim_1`]: null },
    "single x axis with claim release but no matching origin");
  reject({ [`system.cards.${a}.y`]: 10 }, "single y axis without matching origin");
  reject({ [`system.cards.${a}.x`]: 10, [`system.cards.${a}.autoSizeOrigin`]: { y: 2 } },
    "origin axis does not correspond to changed x");
  reject({ [`system.cards.${a}.x`]: 10, [`system.cards.${a}.autoSizeOrigin`]: { x: 1, y: 2 } },
    "origin includes unchanged y");
  reject({ [`system.cards.${a}.y`]: 10, [`system.cards.${a}.autoSizeOrigin`]: { x: 1 } },
    "origin includes unchanged x");
  reject({ [`system.cards.${a}.autoSizeOrigin`]: { x: 1 } }, "origin without changed position");
  reject({ [`system.cards.${a}.x`]: 10, [`system.cards.${a}.autoSizeOrigin`]: {} }, "empty origin");
  reject({ ...good, [`system.cards.${a}.autoSizeOrigin`]: { x: 1, y: 2, z: 3 } }, "origin extra key");
  reject({ ...good, [`system.cards.${a}.autoSizeOrigin`]: [1, 2] }, "origin array");
  reject({ [`system.cards.${a}.x`]: 10, [`system.cards.${a}.autoSizeOrigin`]: { x: Number.NaN } },
    "origin nonfinite axis");
  reject({ ...good, [`${RESERVATIONS}.claim_1`]: { kind: "membership" } }, "membership claim mixed");
  reject({ ...good, [`${RESERVATIONS}.-=claim_1`]: {} }, "non-null reservation removal");
  reject({ ...good, [`${RESERVATIONS}.-=bad.key`]: null }, "bad reservation key");
  reject({ ...good, flags: { [MODULE_ID]: {
    boardGeometryReservations: { claim_1: { kind: "membership" } }
  } } }, "nested membership claim mixed");
  reject({ ...good, flags: { [MODULE_ID]: {
    boardGeometryReservations: { claim_1: { "__$OPERATOR$__": "ForcedDeletion", value: "keep" } }
  } } }, "operator meaningful value");
  reject({ ...good, flags: { [MODULE_ID]: {
    boardGeometryReservations: { claim_1: {
      "__$OPERATOR$__": "ForcedDeletion", value: undefined, extra: true
    } }
  } } }, "operator extra key");
  reject({ ...good, flags: { [MODULE_ID]: {
    boardGeometryReservations: { claim_1: {
      "__$OPERATOR$__": "ForcedUpdate", value: undefined
    } }
  } } }, "wrong operator name");
  reject({ ...good, flags: { [MODULE_ID]: {
    boardGeometryReservations: { claim_1: { "__$OPERATOR$__": "ForcedDeletion" } }
  } } }, "operator missing value");
  reject({ ...good, flags: { [MODULE_ID]: {
    boardGeometryReservations: { claim_1: [] }
  } } }, "operator array");
  reject({ ...good, flags: { [MODULE_ID]: {
    boardGeometryReservations: { claim_1: { "__$OPERATOR$__": "ForcedDeletion", value: null } }
  } } }, "operator null value");
  reject({ ...good, flags: { [MODULE_ID]: {
    boardGeometryReservations: { claim_1: {
      constructor: { name: "ForcedDeletion" }, value: undefined
    } }
  } } }, "constructor-name lookalike object");
  class LocalForcedDeletion {}
  reject({ ...good, flags: { [MODULE_ID]: {
    boardGeometryReservations: { claim_1: new LocalForcedDeletion() }
  } } }, "different class with same constructor name");
  const operatorWithValue = forcedDeletionOperator();
  operatorWithValue.value = "keep";
  reject({ ...good, flags: { [MODULE_ID]: {
    boardGeometryReservations: { claim_1: operatorWithValue }
  } } }, "genuine instance with meaningful own value");
  class ForcedDeletionSubclass extends InstalledForcedDeletion {}
  reject({ ...good, flags: { [MODULE_ID]: {
    boardGeometryReservations: { claim_1: new ForcedDeletionSubclass() }
  } } }, "subclass instance is not the exact installed constructor");
  reject({ ...good, "flags.other-module.boardGeometryReservations.-=claim": null }, "other module flag");
  reject({ ...good, "flags.fvtt-journalinator.visualFlag": true }, "unrelated module flag");
  reject({ [`${RESERVATIONS}.-=claim_1`]: null }, "metadata only");
  reject({ [`${RESERVATIONS}.claim_1`]: { kind: "membership" } }, "membership publication only");
  reject({ ...good, "_stats": { modifiedTime: 1, createdTime: 2 } }, "stats extra field");
  reject({ ...good, "_stats.modifiedTime.extra": 1 }, "nested stats path");
  reject({ ...good, _id: "WrongDocument001" }, "wrong id");
  reject({ ...good, name: "Renamed layout" }, "name change");
  reject({ system: { cards: { [a]: { x: 1, y: 2 } }, pins: { p: { x: 1 } } } }, "nested mixed");
  reject({ system: { cards: { [a]: { x: 1, y: 2, boardId: "b" } } } }, "nested board transfer");
  reject({ system: { cards: {
    [a]: { x: 1, y: 2 },
    [b]: { x: 3, autoSizeOrigin: { y: 4 } }
  } } }, "nested mismatched origin");
});

test("classifier and hooks scope both legacy and 2a desk layouts to configured identity", async () => {
  const legacy = await makeLegacyWorld(1);
  const legacyNote = legacy.notes[0].id;
  const legacyChanges = positionShape(legacyNote, 220, 180, { x: 330, y: 180 });
  assert.equal(isSharedLayoutPositionChange(legacy.layout, legacyChanges), true,
    "legacy shared layout is recognized");
  assert.equal(isSharedLayoutPositionChange({
    id: legacy.layout.id,
    type: LAYOUT_TYPE,
    parent: { id: legacy.containers.private.id }
  }, legacyChanges), false, "wrong parent is never the configured layout");

  const desk = await makeDeskWorld();
  const noteId = desk.notes[0].id;
  const deskChanges = {
    _id: desk.layout.id,
    ...positionShape(noteId, 180, 140, { x: 290, y: 140 }),
    [`${RESERVATIONS}.-=claim_1`]: null,
    "_stats.modifiedTime": 124
  };
  assert.equal(isSharedLayoutPositionChange(desk.layout, deskChanges), true,
    "desk layout identity is accepted");
  const shadow = await JournalEntryPage.create({
    _id: desk.layout.id,
    name: "__layout__",
    type: LAYOUT_TYPE,
    ownership: { default: 3, [desk.gm.id]: 3 },
    system: { schemaVersion: 2, cards: {}, labels: {}, pins: {}, pinLinks: {} }
  }, { parent: desk.shared, keepId: true });
  assert.equal(isSharedLayoutPositionChange(shadow, deskChanges), false,
    "same-id shadow under notes parent is rejected");

  const emitted = [];
  let preloads = 0;
  const bridge = createHookBridge({
    moduleId: MODULE_ID,
    events: { emit: (type, payload) => emitted.push([type, payload]) },
    refreshSources: () => {},
    publishSharedInterface: () => Promise.resolve(),
    schedulePreload: () => { preloads += 1; }
  });
  bridge.connect();
  try {
    Hooks.callAll("updateJournalEntryPage", desk.layout, deskChanges);
    assert.equal(emitted.length, 0, "desk position-only update emits no global appearance event");
    assert.equal(preloads, 0, "desk position-only update schedules no preload");
    Hooks.callAll("updateJournalEntryPage", desk.layout, {
      ...positionShape(noteId, 190, 150),
      "system.cards.other.sizing": { mode: "auto" }
    });
    assert.equal(emitted.length, 1, "mixed desk update still refreshes appearance");
    assert.equal(preloads, 1, "mixed desk update still schedules preload");
  } finally {
    bridge.dispose();
  }
});

test("direct canvas targeted update only keys and renders hinted cards and refreshes geometry", async () => {
  const { notes, layout } = await makeLegacyWorld(6);
  const layoutSystem = layout.system;
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  try {
    canvas.update(notes, layoutSystem);
    const [a, b] = notes.map(note => note.id);
    canvas.selection.setSelection([b], b);
    const selectedClass = canvas.cardEls.get(b).className;
    const untouched = canvas.cardEls.get(a);
    const untouchedView = canvas.cardViews.get(a);
    const untouchedKey = canvas.cardRenderKeys.get(a);
    const before = canvas.cardEls.get(b).style.left;
    const beforeTop = canvas.cardEls.get(b).style.top;
    const spy = spyCanvas(canvas);

    layoutSystem.cards[b].x += 60;
    layoutSystem.cards[b].autoSizeOrigin = {
      ...layoutSystem.cards[b].autoSizeOrigin,
      x: layoutSystem.cards[b].autoSizeOrigin.x + 60
    };
    const result = canvas.update(notes, layoutSystem, { dirtyCardIds: new Set([b]) });
    assert.equal(result, true, "confirmed partial-axis hint is accepted");
    assert.deepEqual(spy.calls.keys, [b], "only the affected card recomputes its render key");
    assert.deepEqual(spy.calls.renders, [b], "only the affected card re-renders");
    assert.notEqual(canvas.cardEls.get(b).style.left, before, "moved card is repositioned");
    assert.equal(canvas.cardEls.get(b).style.top, beforeTop, "unchanged y keeps its position");
    assert.equal(canvas.cardEls.get(a), untouched, "untouched card DOM is preserved");
    assert.equal(canvas.cardViews.get(a), untouchedView, "untouched view cache is preserved");
    assert.equal(canvas.cardRenderKeys.get(a), untouchedKey, "untouched render key cache is preserved");
    assert.equal(canvas.cardEls.get(b).classList.contains("selected"), true,
      "selection survives the targeted update");
    assert.equal(canvas.cardEls.get(b).className.includes("selected"), selectedClass.includes("selected"));
    assert.equal(canvas.root.isConnected, true);
    spy.restore();
  } finally {
    assertCleanup(canvas);
  }
});

test("direct canvas falls back to full keys for stale hints and preserves previews", async () => {
  const { notes, layout } = await makeLegacyWorld(3);
  const layoutSystem = layout.system;
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  try {
    canvas.update(notes, layoutSystem);
    const [a, b, c] = notes.map(note => note.id);
    const spy = spyCanvas(canvas);
    const moveA = () => {
      Object.assign(layoutSystem.cards, {
        [a]: { ...layoutSystem.cards[a], x: layoutSystem.cards[a].x + 10 }
      });
    };
    const expectFull = (options, label) => {
      spy.reset();
      const result = canvas.update(notes, layoutSystem, options);
      assert.equal(result, false, label);
      assert.deepEqual([...spy.calls.keys].sort(), [a, b, c].sort(),
        "full fallback recomputes every card key");
    };

    moveA();
    spy.reset();
    assert.equal(canvas.update(notes, layoutSystem, { dirtyCardIds: new Set([a]) }), true,
      "settled hint remains narrow");
    assert.deepEqual(spy.calls.keys, [a]);
    canvas.autoPreviewIds.add(a);
    moveA();
    expectFull({ dirtyCardIds: new Set([a]) }, "preview reset invalidates the hint");
    canvas.autoPreviewIds.clear();
    layoutSystem.labels.extra = { x: 10, y: 10, text: "new" };
    moveA();
    expectFull({ dirtyCardIds: new Set([a]) }, "layout membership change invalidates the hint");
    delete layoutSystem.labels.extra;
    moveA();
    expectFull({ dirtyCardIds: new Set(["missing-card"]) }, "unknown hint id falls back");
    moveA();
    expectFull({ dirtyCardIds: new Set([a]), dimMatch: () => true },
      "a new filter predicate invalidates the hint");
    expectFull({ dirtyCardIds: new Set([a]), deferGeometry: true },
      "deferred geometry render invalidates the hint");
    spy.restore();
  } finally {
    assertCleanup(canvas);
  }
});

test("journal app coalesces position-only hints per frame, skips appearance refresh and redraws remote moves", async () => {
  const world = await makeLegacyWorld(6);
  await startAppearanceRuntime();
  const raf = installRafQueue();
  const { app } = await mountApp();
  let canvas = null;
  try {
    app.rendered = true;
    raf.flush();
    canvas = app._sharedCanvas();
    const layoutSystem = world.layout.system;
    const [a, b] = world.notes.map(note => note.id);
    const [c] = world.notes.slice(2).map(note => note.id);
    const spy = spyCanvas(canvas);
    const originalBackground = app._appearance.refreshBackground;
    let backgrounds = 0;
    app._appearance.refreshBackground = function(...args) {
      backgrounds += 1;
      return originalBackground.apply(this, args);
    };
    canvas.selection.setSelection([c], c);
    spy.reset();
    backgrounds = 0;

    const ax = layoutSystem.cards[a].x + 40;
    const ay = layoutSystem.cards[a].y;
    layoutSystem.cards[a].x = ax;
    layoutSystem.cards[a].autoSizeOrigin = {
      ...layoutSystem.cards[a].autoSizeOrigin,
      x: layoutSystem.cards[a].autoSizeOrigin.x + 40
    };
    Hooks.callAll("updateJournalEntryPage", world.layout, {
      system: { cards: { [a]: { x: ax, autoSizeOrigin: { x: layoutSystem.cards[a].autoSizeOrigin.x } } } },
      flags: { [MODULE_ID]: {
        boardGeometryReservations: { "3h51640k6f5h5j0k27122g201": forcedDeletionOperator() }
      } },
      _stats: { modifiedTime: 200 },
      _id: world.layout.id
    });
    assert.equal(raf.pending.size, 1, "first position update schedules one frame");

    const bx = layoutSystem.cards[b].x + 25;
    const by = layoutSystem.cards[b].y + 20;
    layoutSystem.cards[b].x = bx;
    layoutSystem.cards[b].y = by;
    Hooks.callAll("updateJournalEntryPage", world.layout, {
      _id: world.layout.id,
      ...positionShape(b, bx, by),
      "_stats.modifiedTime": 201
    });
    assert.equal(raf.pending.size, 1, "second position update coalesces into the same frame");
    raf.flush();
    assert.equal(spy.calls.updates.length, 1, "one board update per frame");
    assert.deepEqual(spy.calls.updates[0], { dirtyCardIds: new Set([a, b]) },
      "coalesced card ids union into one narrow hint");
    assert.deepEqual([...spy.calls.keys].sort(), [a, b].sort(),
      "only coalesced moved cards recompute keys");
    assert.deepEqual([...spy.calls.renders].sort(), [a, b].sort(),
      "only coalesced moved cards re-render");
    assert.equal(backgrounds, 0, "position-only targeted refresh skips global appearance refresh");
    assert.equal(canvas.cardEls.get(c).classList.contains("selected"), true,
      "unrelated selection survives remote moves");

    // A mixed update invalidates a pending position hint instead of narrowing it.
    spy.reset();
    backgrounds = 0;
    const ax2 = layoutSystem.cards[a].x + 10;
    layoutSystem.cards[a].x = ax2;
    Hooks.callAll("updateJournalEntryPage", world.layout, {
      ...positionShape(a, ax2, ay)
    });
    assert.equal(raf.pending.size, 1);
    layoutSystem.labels.l1 = { x: 40, y: 50, text: "label" };
    Hooks.callAll("updateJournalEntryPage", world.layout, {
      [`system.labels.l1.x`]: 40
    });
    raf.flush();
    assert.equal(spy.calls.updates.length, 1);
    assert.equal(spy.calls.updates[0], null, "mixed update runs a full update without hint");
    assert.equal(spy.calls.keys.length, 6, "full fallback recomputes every card key");
    assert.equal(backgrounds, 1, "full fallback still refreshes global appearance");
  } finally {
    if (canvas) assertCleanup(canvas);
    await app._onClose();
    disposeAppearanceRuntime();
    raf.restore();
  }
});

test("journal app targeted desk layout redraw works through configured desk identity", async () => {
  const world = await makeDeskWorld();
  await startAppearanceRuntime();
  const raf = installRafQueue();
  const { app } = await mountApp();
  let canvas = null;
  try {
    app.rendered = true;
    raf.flush();
    canvas = app._sharedCanvas();
    const note = world.notes[0];
    const other = world.notes[1];
    const spy = spyCanvas(canvas);
    const originalBackground = app._appearance.refreshBackground;
    let backgrounds = 0;
    app._appearance.refreshBackground = function(...args) {
      backgrounds += 1;
      return originalBackground.apply(this, args);
    };
    spy.reset();
    backgrounds = 0;
    const nextX = world.layout.system.cards[note.id].x + 50;
    const nextY = world.layout.system.cards[note.id].y + 20;
    world.layout.system.cards[note.id].x = nextX;
    world.layout.system.cards[note.id].y = nextY;
    world.layout.system.cards[note.id].autoSizeOrigin = {
      x: world.layout.system.cards[note.id].autoSizeOrigin.x + 50,
      y: world.layout.system.cards[note.id].autoSizeOrigin.y + 20
    };
    Hooks.callAll("updateJournalEntryPage", world.layout, {
      _id: world.layout.id,
      ...positionShape(note.id, nextX, nextY, world.layout.system.cards[note.id].autoSizeOrigin),
      [`${RESERVATIONS}.-=claim_2`]: null
    });
    assert.equal(raf.pending.size, 1, "desk position update schedules the shared board frame");
    raf.flush();
    assert.equal(spy.calls.updates.length, 1);
    assert.deepEqual(spy.calls.updates[0], { dirtyCardIds: new Set([note.id]) },
      "desk update supplies the narrow card hint");
    assert.deepEqual(spy.calls.keys, [note.id], "only the desk card recomputes its key");
    assert.deepEqual(spy.calls.renders, [note.id], "only the desk card re-renders");
    assert.equal(backgrounds, 0, "desk position-only update skips appearance refresh");
    assert.ok(canvas.cardEls.get(other.id), "other desk card remains mounted");
    await app._onClose();
  } finally {
    if (canvas) assertCleanup(canvas);
    disposeAppearanceRuntime();
    raf.restore();
  }
});
