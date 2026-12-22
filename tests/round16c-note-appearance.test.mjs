import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "CompositionEvent", "Range", "NodeFilter", "getSelection"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;
const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const { reconcileDirectPermissions } = await import("../scripts/store/direct-permissions.mjs");
const {
  MODULE_ID, WRITE_MODE_DIRECT, WRITE_MODE_SETTING
} = await import("../scripts/store/write-mode.mjs");

const { createSelectionBar } = await import("../scripts/app/selection-bar.mjs");
const { createRegistry } = await import("../scripts/appearance/registry.mjs");
const { installGeneratedBuiltins } = await import("../scripts/appearance/builtins.mjs");

const t = key => key;
const literal = value => ({ type: "literal", value });
const registry = createRegistry();
installGeneratedBuiltins(registry);
registry.register({
  schemaVersion: 1,
  id: "ext:round16c-custom",
  provider: "ext",
  kind: "note-renderer",
  label: "Round16c custom",
  labelKey: null,
  preview: null,
  defaults: { sizing: { widths: [240, 320], minHeight: 130, padding: 20 } },
  renderer: {
    apiVersion: 1,
    supports: () => true,
    detect: () => true,
    render: ({ renderMarkdown }) => ({ html: renderMarkdown("round16c"), measureKey: "round16c" })
  }
});
const facade = {
  definitions: {
    list: options => registry.list(options),
    get: (kind, id) => registry.get(kind, id)
  }
};

function defaultAppearance() {
  return {
    rendererId: "journalinator:auto",
    autoRenderers: [],
    material: {
      definitionId: "journalinator:paper-amber",
      color: "#ead9b4",
      ink: "#3c2b19",
      font: "default",
      texture: { enabled: false, definitionId: null, scale: 1, strength: 1, asset: null },
      image: { enabled: false, asset: null, strength: 1 }
    },
    effects: {
      edge: { definitionId: "journalinator:edge-rectangle", shape: "rectangle", amount: 0 },
      tilt: { enabled: true, seed: 1, amplitude: 2 },
      shadow: { definitionId: "journalinator:shadow-none", layers: [] }
    }
  };
}

function applyNotePatch(target, patch) {
  const value = patch?.note ?? {};
  if (value.rendererId !== undefined) target.rendererId = value.rendererId;
  if (value.autoRenderers !== undefined) target.autoRenderers = [...value.autoRenderers];
  if (value.material) {
    target.material = { ...target.material, ...value.material };
    for (const key of ["color", "ink"]) {
      const color = value.material[key];
      if (color?.type === "literal") target.material[key] = color.value;
    }
  }
  if (value.effects?.edge) {
    target.effects.edge = {
      ...target.effects.edge,
      ...value.effects.edge,
      shape: value.effects.edge.definitionId === "journalinator:edge-torn"
        ? "torn"
        : "rectangle"
    };
  }
  if (value.effects?.tilt) target.effects.tilt = { ...target.effects.tilt, ...value.effects.tilt };
  if (value.effects?.shadow) {
    target.effects.shadow = { ...target.effects.shadow, ...value.effects.shadow };
  }
}

const click = node => node.dispatchEvent(
  new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
const change = (node, value) => {
  node.value = String(value);
  node.dispatchEvent(new dom.window.Event("change", { bubbles: true, cancelable: true }));
};
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test("nonstamp note controls refresh from the appearance envelope without a body revision", async () => {
  const resolved = defaultAppearance();
  let revision = 0;
  const note = {
    _id: "Round16cNote00001",
    system: {
      layout: "plain",
      revision: 0,
      skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
      appearance: { version: 1, revision: 0, values: {}, lastWrite: null }
    }
  };
  const commit = (patch, { sameRevision = false } = {}) => {
    applyNotePatch(resolved, patch);
    if (!sameRevision) revision += 1;
    note.system.appearance = {
      version: 1,
      revision,
      values: { note: structuredClone(patch?.note ?? {}) },
      lastWrite: { requestId: `round16c-req-${revision}-${Math.random()}`, actorId: "gm" }
    };
  };
  const calls = [];
  const bar = createSelectionBar({
    t,
    appearance: facade,
    resolveNoteAppearance: () => structuredClone(resolved),
    onUpdateNoteAppearance: (ids, patch) => {
      calls.push({ ids: [...ids], patch: structuredClone(patch) });
      commit(patch);
      return true;
    },
    onSetNoteRenderers: entries => {
      for (const entry of entries) commit({ note: { rendererId: entry.rendererId } });
      return true;
    },
    resolveEffectiveRendererId: () => "ext:round16c-custom",
    onSaveNotePreset: async () => ({ ok: true }),
    hasStoredNoteAppearance: () => true
  });
  document.body.append(bar.element);
  try {
    bar.update({ notes: [note] });
    click(bar.element.querySelector('[data-action="text"]'));
    const font = id => bar.element.querySelector(`.jn-ap-note-font-choice[data-font="${id}"]`);
    const selectedFont = () => [...bar.element.querySelectorAll(".jn-ap-note-font-choice.is-selected")]
      .map(node => node.dataset.font);

    assert.deepEqual(selectedFont(), ["default"]);
    click(font("serif"));
    await tick();
    bar.update({ notes: [note] });
    assert.deepEqual(selectedFont(), ["serif"], "first font write is reflected without invalidating manually");

    click(font("handwritten"));
    await tick();
    bar.update({ notes: [note] });
    assert.equal(revision, 2, "stored envelope reached revision 2");
    assert.deepEqual(selectedFont(), ["handwritten"],
      "second font write refreshes although the note body revision never moved");
    assert.equal(note.system.revision, 0, "cosmetic writes never bump the body revision");

    change(bar.element.querySelector(".jn-ap-note-ink-hex"), "#123456");
    await tick();
    bar.update({ notes: [note] });
    assert.equal(bar.element.querySelector(".jn-ap-note-ink-hex").value, "#123456");

    click(bar.element.querySelector('[data-action="material"]'));
    const parchment = bar.element.querySelector('[data-material-id="journalinator:paper-parchment"]');
    click(parchment);
    await tick();
    bar.update({ notes: [note] });
    assert.equal(bar.element.querySelector(
      '[data-material-id="journalinator:paper-parchment"]').getAttribute("aria-checked"), "true");

    click(bar.element.querySelector('[data-action="effects"]'));
    const torn = bar.element.querySelector(".jn-ap-note-torn-enabled");
    torn.checked = true;
    torn.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick();
    bar.update({ notes: [note] });
    assert.equal(bar.element.querySelector(".jn-ap-note-torn-enabled").checked, true);

    click(bar.element.querySelector('[data-action="type"]'));
    click(bar.element.querySelector('.jn-note-type-choice[data-renderer-id="ext:round16c-custom"]'));
    await tick();
    bar.update({ notes: [note] });
    assert.equal(bar.element.querySelector(
      '.jn-note-type-choice[data-renderer-id="ext:round16c-custom"]').getAttribute("aria-checked"), "true");

    click(bar.element.querySelector('[data-action="auto"]'));
    await tick();
    bar.update({ notes: [note] });
    assert.equal(bar.element.querySelector('[data-action="auto"]').getAttribute("aria-pressed"), "true");

    // A same-revision rewrite with a new request identity must also invalidate the cache.
    applyNotePatch(resolved, { note: { material: { font: "display" } } });
    note.system.appearance.lastWrite = { requestId: "round16c-lastwrite-only", actorId: "gm" };
    bar.update({ notes: [note] });
    assert.deepEqual(selectedFont(), ["display"]);
    assert.equal(note.system.revision, 0);
    assert.ok(calls.length >= 6);
  } finally {
    bar.element.remove();
  }
});

const flush = async () => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
};
const waitFor = async (check, timeout = 3000) => {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
};

test("direct Foundry GM note controls render repeated font, ink, paper, effects and type updates", async () => {
  const gm = makeUser("Round16cGM000001", { isGM: true, name: "GM" });
  const env = installFoundry({ user: gm, users: [gm] });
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
  await makeContainers(env);
  await game.settings.set(MODULE_ID, WRITE_MODE_SETTING, WRITE_MODE_DIRECT);
  assert.equal((await reconcileDirectPermissions()).ok, true);
  gm.active = false;
  const socket = await import("../scripts/socket.mjs");
  socket.registerSocket();
  const { startAppearanceRuntime, disposeAppearanceRuntime } =
    await import("../scripts/appearance/runtime.mjs");
  await startAppearanceRuntime();
  const registerRound16cRenderer = id => {
    game.journalinator.appearance.definitions.register({
      schemaVersion: 1,
      id,
      provider: "ext",
      kind: "note-renderer",
      label: id === "ext:round16c-alt" ? "Round16c alt" : "Round16c custom",
      labelKey: null,
      preview: null,
      defaults: { sizing: { widths: [240, 320], minHeight: 130, padding: 20 } },
      renderer: {
        apiVersion: 1,
        supports: () => true,
        detect: () => true,
        render: ({ renderMarkdown }) => ({ html: renderMarkdown("round16c"), measureKey: "round16c" })
      }
    });
  };
  for (const id of ["ext:round16c-custom", "ext:round16c-alt"]) {
    if (!game.journalinator.appearance.definitions.get("note-renderer", id)) {
      registerRound16cRenderer(id);
    }
  }
  const { NOTE_DEFAULTS } = await import("../scripts/appearance/defaults.mjs");
  const customAppearance = {
    version: 1,
    revision: 0,
    lastWrite: null,
    values: {
      note: {
        ...structuredClone(NOTE_DEFAULTS),
        rendererId: "ext:round16c-custom",
        autoRenderers: ["ext:round16c-custom", "journalinator:plain"]
      }
    }
  };
  const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
  const { createAppearanceBridge } = await import("../scripts/app/journal-app/appearance-bridge.mjs");
  const { notesStore } = await import("../scripts/store/notes-store.mjs");
  const { applyLeaseChanged, noteIsLocked, clientSessionId } =
    await import("../scripts/edit-session.mjs");
  const { default: NoteEditor } = await import("../scripts/app/editor.mjs");
  let canvas = null;
  let bridge = null;
  let editor = null;
  let shortLeases = 0;
  try {
    const created = await socket.requestEditReply({
      type: "createNote",
      body: "# Fresh note\n\nBody text",
      layout: "plain",
      skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
      appearance: customAppearance,
      x: 40, y: 60, requestEdit: false
    });
    assert.equal(created.type, "noteCreated");
    const noteId = created.noteId;
    const page = notesStore.getNote(noteId);
    const bodyBefore = page.system.body;
    const revisionBefore = page.system.revision;

    canvas = new JournalCanvas({
      onSelectNote() {},
      resolveNoteAppearance: id => bridge.resolveNoteAppearance(id),
      onUpdateNoteAppearance: (ids, patch, context) =>
        bridge.updateNoteAppearance(ids, patch, context),
      resolveEffectiveRendererId: id => bridge.resolveEffectiveRendererId(id),
      onSetNoteRenderers: entries => bridge.setNoteRenderers(entries),
      onSaveNotePreset: (ids, label, include) => bridge.saveNotePreset(ids, label, include),
      hasStoredNoteAppearance: id => bridge.hasStoredNoteAppearance(id),
      measure: payload => payload.kind === "text" ? 180 : (payload.kind === "height" ? 260 : null)
    });
    const host = {
      _currentView: () => "shared",
      _sharedCanvas: () => canvas,
      _privateWorkspace: () => ({ canvas: { callbacks: {} } }),
      _sharedEditor: () => editor,
      _sharedWritable: () => true,
      _selectionNoteLocked: id => noteIsLocked(id),
      _noteRecord: id => notesStore.getNote(id),
      _noteFor: id => notesStore.getNote(id),
      _noteLocked: id => noteIsLocked(id),
      _warnIncompatible() {},
      _warnLocked() {},
      _refreshBoard: () => {
        if (canvas.root.isConnected) {
          canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
        }
      },
      _syncSelectionControls() {},
      async _withShortLease(id, action) {
        shortLeases += 1;
        const grant = await socket.requestEditReply({
          type: "beginNoteEdit", noteId: id, clientSessionId
        });
        if (grant?.type !== "noteEditGranted" || !grant.lease) return null;
        try {
          return await action(grant.lease);
        } finally {
          await socket.requestEditReply({ type: "endNoteEdit", noteId: id, lease: grant.lease });
        }
      }
    };
    bridge = createAppearanceBridge(host);
    Hooks.on("journalinatorEditStateChanged", id => {
      if (canvas?.root?.isConnected) canvas.refreshNote?.(id);
    });
    bridge.applyCanvasCallbacks();
    bridge.wireNoteControls();
    bridge.subscribeChanges();
    canvas.setAppearance(game.journalinator.appearance, null);
    canvas.pinsEnabled = true;
    document.body.append(canvas.root);
    canvas.root.getBoundingClientRect = () => ({
      left: 0, top: 0, right: 1000, bottom: 700, width: 1000, height: 700, x: 0, y: 0
    });
    canvas.update(notesStore.getAllNotes(), notesStore.getLayout());
    canvas.selection.setSelection([noteId], noteId);
    const card = canvas.cardEls.get(noteId);
    const paper = card.querySelector(":scope > .jn-card-paper");
    const bar = canvas.selectionBar.element;

    bar.querySelector('[data-action="text"]').dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }));
    const fontChoice = id => bar.querySelector(`.jn-ap-note-font-choice[data-font="${id}"]`);
    fontChoice("serif").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(await waitFor(() => page.system.appearance?.revision === 1), true,
      "the serif write reached the stored envelope");
    await flush();
    assert.equal(page.system.appearance.revision, 1);
    assert.equal(page.system.appearance.values.note.material.font, "serif");
    assert.equal(fontChoice("serif").getAttribute("aria-checked"), "true");
    assert.match(paper.style.fontFamily || paper.getAttribute("style"), /Old Standard TT/);

    fontChoice("handwritten").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(await waitFor(() => page.system.appearance?.revision === 2), true,
      "the second font choice reaches the stored envelope");
    await flush();
    assert.equal(page.system.appearance.revision, 2);
    assert.equal(page.system.appearance.values.note.material.font, "handwritten");
    assert.equal(fontChoice("handwritten").getAttribute("aria-checked"), "true");
    assert.equal(fontChoice("serif").getAttribute("aria-checked"), "false");
    assert.match(paper.style.fontFamily || paper.getAttribute("style"), /Caveat/);

    const ink = bar.querySelector(".jn-ap-note-ink-hex");
    ink.value = "#123456";
    ink.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
    assert.equal(await waitFor(() => page.system.appearance?.revision === 3), true);
    await flush();
    assert.equal(page.system.appearance.revision, 3);
    assert.equal(page.system.appearance.values.note.material.ink.value, "#123456");
    assert.match(paper.getAttribute("style"), /#123456|rgb\(18, 52, 86\)/i);

    bar.querySelector('[data-action="material"]').dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }));
    bar.querySelector('[data-material-id="journalinator:paper-parchment"]').dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(await waitFor(() => page.system.appearance?.revision === 4), true);
    await flush();
    assert.equal(page.system.appearance.revision, 4);
    assert.equal(page.system.appearance.values.note.material.definitionId,
      "journalinator:paper-parchment");
    assert.match(paper.getAttribute("style"), /background-color/i);

    bar.querySelector('[data-action="effects"]').dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }));
    const torn = bar.querySelector(".jn-ap-note-torn-enabled");
    torn.checked = true;
    torn.dispatchEvent(new Event("change", { bubbles: true, cancelable: true }));
    assert.equal(await waitFor(() => page.system.appearance?.revision === 5), true);
    await flush();
    assert.equal(page.system.appearance.revision, 5);
    assert.equal(page.system.appearance.values.note.effects.edge.definitionId,
      "journalinator:edge-torn");
    assert.match(paper.getAttribute("style"), /clip-path/i);

    bar.querySelector('[data-action="type"]').dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }));
    bar.querySelector('.jn-note-type-choice[data-renderer-id="ext:round16c-alt"]').dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(await waitFor(() => page.system.appearance?.revision === 6), true);
    await flush();
    assert.equal(page.system.appearance.revision, 6);
    assert.equal(page.system.appearance.values.note.rendererId, "ext:round16c-alt");
    assert.equal(card.dataset.jnRenderer, "ext:round16c-alt");

    bar.querySelector('[data-action="auto"]').dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(await waitFor(() => page.system.appearance?.revision === 7), true);
    await flush();
    assert.equal(page.system.appearance.revision, 7);
    assert.equal(page.system.appearance.values.note.rendererId, "journalinator:auto");
    assert.equal(card.dataset.jnRenderer, "ext:round16c-custom");
    assert.equal(bar.querySelector('[data-action="auto"]').getAttribute("aria-pressed"), "true");
    assert.equal(page.system.revision, revisionBefore, "appearance writes never bump body revision");
    assert.equal(page.system.body, bodyBefore, "appearance writes never persist theme in note text");

    canvas.setEditingNote(noteId);
    editor = new NoteEditor({
      directShared: true,
      drafts: null,
      onClose: () => {}
    });
    assert.equal((await editor.open(noteId, { host: card, note: page })).ok, true);
    const editorRoot = card.querySelector(":scope > .jn-note-editor");
    const textarea = editorRoot?.querySelector(".jn-source-input");
    assert.ok(editorRoot && textarea, "the real source editor is mounted as a card child");
    assert.equal(editorRoot.parentElement, card);
    assert.equal(paper.parentElement, card);
    assert.notEqual(editorRoot, paper, "the editor is a sibling of the paper, not inside it");

    const draft = "# Draft while styling\n\nBody text";
    textarea.value = draft;
    textarea.selectionStart = 4;
    textarea.selectionEnd = 11;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.focus();
    textarea.setSelectionRange(4, 11);
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const leaseBefore = editor.appearanceLease;
    assert.ok(leaseBefore?.leaseToken, "the open editor owns the appearance lease");
    const shortBefore = shortLeases;

    bar.querySelector('[data-action="text"]').dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }));
    bar.querySelector('.jn-ap-note-font-choice[data-font="display"]').dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(await waitFor(() => page.system.appearance?.revision === 8), true,
      "styling during editing reaches the stored envelope");
    await flush();
    assert.equal(page.system.appearance.values.note.material.font, "display");
    assert.equal(shortLeases, shortBefore, "the cosmetic write reused the open editor lease");
    assert.equal(editor.isEditing(), true, "editing remains open");
    assert.equal(editor.appearanceLease?.leaseToken, leaseBefore.leaseToken,
      "the editor lease token is unchanged");
    assert.equal(editor._source.isComposing(), true, "IME composition is not interrupted");
    assert.equal(card.querySelector(":scope > .jn-note-editor .jn-source-input"), textarea,
      "the source textarea was not rebuilt");
    assert.equal(textarea.value, draft);
    assert.equal(textarea.selectionStart, 4);
    assert.equal(textarea.selectionEnd, 11);
    assert.equal(document.activeElement, textarea);
    assert.equal(editor.draftBody, draft);
    assert.equal(page.system.body, bodyBefore, "the appearance update does not save the draft");

    const paperInk = paper.style.getPropertyValue("--jn-note-ink").trim();
    const paperFont = paper.style.getPropertyValue("--jn-note-font").trim();
    assert.equal(card.style.getPropertyValue("--jn-paper-ink").trim(), paperInk,
      "the editing sibling receives the chosen ink");
    assert.equal(card.style.getPropertyValue("--jn-note-ink").trim(), paperInk);
    assert.equal(card.style.getPropertyValue("--jn-note-font").trim(), paperFont,
      "the editing sibling receives the chosen font");
    assert.match(paperFont, /IM Fell English/);

    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: draft }));
    await editor.close();
    assert.equal(page.system.body, draft, "closing saves only the user's draft text");
    assert.doesNotMatch(page.system.body, /IM Fell|Caveat|#123456|journalinator:paper/,
      "no theme value is persisted in user text");
    editor = null;
  } finally {
    canvas?.disconnectGeometry();
    canvas?.root.remove();
    applyLeaseChanged({ noteId: "none", lease: null });
    disposeAppearanceRuntime();
    document.body.replaceChildren();
  }
});
