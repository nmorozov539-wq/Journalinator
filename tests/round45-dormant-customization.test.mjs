/**
 * Round 45 dormant customization round trip.
 *
 * Exercises the extracted non-DOM engine through canonical direct writes and the
 * public facade for a hibernated capability (note Material/Effects plus Save as
 * preset), while the visible selected-note column still omits those controls.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";
import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true,
  url: "http://localhost/"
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

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("Round45DormantGM1", { isGM: true, name: "GM" });
const alice = makeUser("Round45DormantA01", { name: "Alice" });
const env = installFoundry({ user: gm, users: [gm, alice], worldId: "round45-dormant-world" });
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
foundry.utils.cleanHTML = html => html;

const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");
const { MODULE_ID } = await import("../scripts/store/write-mode.mjs");
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });
await game.settings.set(MODULE_ID, "allowPlayersEditMainDesk", true);
assert.equal((await reconcileDirectPermissions()).ok, true);

const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { startAppearanceRuntime, disposeAppearanceRuntime } =
  await import("../scripts/appearance/runtime.mjs");
await startAppearanceRuntime();
after(() => disposeAppearanceRuntime());

const { createAppearanceBridge } = await import("../scripts/app/journal-app/appearance-bridge.mjs");
const { createAppearanceEngine } = await import("../scripts/app/journal-app/appearance-engine.mjs");
const { createSelectionBar } = await import("../scripts/app/selection-bar.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { viewerTarget } = await import("../scripts/appearance/target-builders.mjs");
const { viewerCreationAppearance } = await import("../scripts/appearance/creation-defaults.mjs");

globalThis.game.user = alice;
gm.active = false;

const layout = () => containers.shared.pages.get(containers.ids.layoutPage);
const notePage = noteId => notesStore.getNote(noteId);

let created = 0;
async function createNote(body = "# Round 45\n\nDormant round trip") {
  created += 1;
  const reply = await socket.requestEditReply({
    type: "createNote",
    body,
    layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    x: 40 + created * 30,
    y: 60 + created * 20,
    requestEdit: false
  });
  assert.equal(reply.type, "noteCreated", JSON.stringify(reply));
  return reply.noteId;
}

let sheet = null;
function canvasSheet() {
  const canvas = {
    callbacks: {},
    rightInspector: { update() {}, ensureVisible() {} },
    selectionBar: null
  };
  const host = {
    _currentView: () => "shared",
    _sharedCanvas: () => canvas,
    _privateWorkspace: () => null,
    _sharedEditor: () => null,
    _noteRecord: id => notePage(id),
    _noteFor: id => notePage(id),
    _noteLocked: () => false,
    _selectionNoteLocked: () => false,
    _sharedWritable: () => true,
    _warnIncompatible() {},
    _warnLocked() {},
    _refreshBoard() {},
    _syncSelectionControls() {},
    async _withShortLease(noteId, action) {
      const grant = await socket.requestEditReply({
        type: "beginNoteEdit", noteId, clientSessionId: "Round45DormantLease"
      });
      if (grant?.type !== "noteEditGranted" || !grant.lease) return null;
      try {
        return await action(grant.lease);
      } finally {
        await socket.requestEditReply({ type: "endNoteEdit", noteId, lease: grant.lease });
      }
    }
  };
  const bridge = createAppearanceBridge(host);
  const engine = createAppearanceEngine(host);
  const layerButton = document.createElement("button");
  layerButton.type = "button";
  layerButton.className = "jn-note-control";
  layerButton.dataset.action = "layer";
  layerButton.dataset.label = "Layer";
  const layerPopover = document.createElement("div");
  layerPopover.className = "jn-note-popover jn-note-layer-panel";
  layerPopover.hidden = true;
  const selectionBar = createSelectionBar({
    t: key => key,
    appearance: game.journalinator.appearance,
    layerController: {
      button: layerButton,
      element: layerPopover,
      updateControl() {},
      close() {}
    },
    resolveNoteAppearance: id => bridge.resolveNoteAppearance(id),
    onUpdateNoteAppearance: (ids, patch, context) => bridge.updateNoteAppearance(ids, patch, context),
    onSetNoteRenderers: entries => bridge.setNoteRenderers(entries),
    onSaveNotePreset: (ids, label, includeContent) =>
      bridge.saveNotePreset(ids, label, includeContent),
    resolveEffectiveRendererId: id => bridge.resolveEffectiveRendererId(id),
    hasStoredNoteAppearance: id => bridge.hasStoredNoteAppearance(id),
    onDelete() {},
    onStamp() {},
    onHistory() {},
    onAddImage() {}
  });
  canvas.selectionBar = selectionBar;
  bridge.wireNoteControls();
  document.body.append(selectionBar.element);
  return { host, canvas, bridge, engine, selectionBar, layerButton, layerPopover };
}

function sheetFor() {
  sheet ??= canvasSheet();
  return sheet;
}

function quietly(action) {
  const original = console.error;
  console.error = () => {};
  try { return action(); } finally { console.error = original; }
}

test("dormant Material and Effects write, resolve and stay absent from the note rail", async () => {
  const { bridge, engine, selectionBar, layerButton, layerPopover } = sheetFor();
  try {
    const noteId = await createNote();
    const page = notePage(noteId);
    const layoutBefore = structuredClone(layout().system);
    const socketsBefore = env.socketLog.length;

    assert.equal(await engine.updateNoteAppearance([noteId], {
      note: {
        material: {
          definitionId: "journalinator:paper-parchment",
          font: "serif"
        }
      }
    }), true);
    assert.equal(await bridge.updateNoteAppearance([noteId], {
      note: {
        effects: {
          edge: { definitionId: "journalinator:edge-torn", amount: 0.024 },
          tilt: { enabled: true, seed: 42, amplitude: 2 },
          shadow: { definitionId: "journalinator:shadow-paper" }
        }
      }
    }), true);

    const stored = page.system.appearance.values.note;
    assert.equal(stored.material.definitionId, "journalinator:paper-parchment");
    assert.equal(stored.material.font, "serif");
    assert.equal(stored.effects.edge.definitionId, "journalinator:edge-torn");
    assert.equal(stored.effects.tilt.enabled, true);
    assert.equal(stored.effects.tilt.seed, 42);
    assert.equal(stored.effects.shadow.definitionId, "journalinator:shadow-paper");
    assert.equal(page.system.revision, 0, "styling never bumps the note body revision");
    assert.deepEqual(layout().system, layoutBefore, "the board layout is untouched");
    assert.equal(env.socketLog.slice(socketsBefore)
      .filter(entry => entry.message?.type !== "directEditSession").length, 0,
    "dormant canonical writes stay direct with no relay traffic");

    const resolved = bridge.resolveNoteAppearance(noteId);
    assert.equal(resolved.material.definitionId, "journalinator:paper-parchment");
    assert.equal(resolved.material.font, "serif");
    assert.equal(resolved.effects.edge.definitionId, "journalinator:edge-torn");
    assert.equal(resolved.effects.tilt.enabled, true);
    assert.equal(resolved.effects.tilt.seed, 42);
    assert.equal(resolved.effects.shadow.definitionId, "journalinator:shadow-paper");

    selectionBar.update({
      notes: [{ _id: noteId, system: page.system }], lockedIds: [], readOnly: false
    });
    for (const action of ["material", "effects", "preset"]) {
      assert.equal(selectionBar.element.querySelector(`[data-action="${action}"]`), null,
        `${action} remains hibernated in the selected-note rail`);
    }
    assert.equal(selectionBar.buttons.material.isConnected, false);
    assert.equal(selectionBar.buttons.effects.isConnected, false);
    assert.equal(selectionBar.buttons.preset.isConnected, false);
    assert.equal(selectionBar.element.querySelector(".jn-note-material-panel"), null);
    assert.equal(selectionBar.element.querySelector(".jn-note-effects-panel"), null);
    assert.equal(selectionBar.element.querySelector(".jn-note-preset-panel"), null);
    assert.ok(selectionBar.element.querySelector('[data-action="text"]'),
      "the live Text control stays mounted");
    assert.ok(selectionBar.element.querySelector('[data-action="layer"]'),
      "the live Layer control stays mounted");
    void layerButton;
    void layerPopover;
  } finally {
    sheet.selectionBar.element.remove();
    sheet = null;
  }
});

test("Save as preset round-trips stored dormant values without leaking content into placement", async () => {
  const { bridge } = sheetFor();
  try {
    const noteId = await createNote("# Round 45 preset\n\nPrivate body text");
    assert.equal(await bridge.updateNoteAppearance([noteId], {
      note: {
        material: { font: "serif" },
        effects: {
          edge: { definitionId: "journalinator:edge-torn", amount: 0.024 },
          tilt: { enabled: true, seed: 7, amplitude: 2 }
        }
      }
    }), true);
    const saved = await bridge.saveNotePreset([noteId], "Round45 dormant look", false);
    assert.equal(saved.ok, true, JSON.stringify(saved.error ?? saved.reason));
    const preset = saved.preset;
    assert.equal(preset.values.note.effects.edge.definitionId, "journalinator:edge-torn");
    assert.equal(Object.hasOwn(preset.values.note, "body"), false,
      "the stored note appearance copies no body or geometry");
    assert.equal(Object.hasOwn(preset, "content"), false,
      "includeContent:false keeps preset content isolated");

    const facade = game.journalinator.appearance;
    const viewer = viewerTarget(alice.id);
    const applied = await quietly(() => facade.presets.apply({
      preset,
      destinations: { note: { target: viewer, placement: true } }
    }));
    assert.equal(applied.ok, true, JSON.stringify(applied.error ?? applied.failed?.[0]?.error));
    const storedPlacement = facade.settings.read(viewer).stored.placement.note;
    assert.deepEqual(storedPlacement, preset.values.note,
      "applying the personal preset copies values into viewer placement");
    assert.equal(Object.hasOwn(storedPlacement, "content"), false);

    const creation = viewerCreationAppearance(facade, "note", alice.id);
    assert.deepEqual(creation.values.note, preset.values.note,
      "creation defaults reuse the same stored placement contract");
  } finally {
    sheet.selectionBar.element.remove();
    sheet = null;
  }
});
