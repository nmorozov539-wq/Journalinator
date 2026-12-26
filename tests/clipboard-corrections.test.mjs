import { makeNoteOnTestBoard, workspaceOnTestBoard, TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
globalThis.document = dom.window.document;
globalThis.window = dom.window;
globalThis.CSS = { escape: value => String(value).replace(/[^a-zA-Z0-9_-]/g, char => `\\${char}`) };
for (const key of ["Event", "KeyboardEvent", "MouseEvent", "Node", "HTMLElement", "NodeFilter"]) {
  globalThis[key] = dom.window[key];
}
const gm = makeUser("CorrectionGM0001", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
foundry.applications = { api: { DialogV2: {
  confirm: async () => true, prompt: async () => null, wait: async () => null
} } };
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { buildClipboardTransfer, importPrivateTransfer } = await import("../scripts/private-transfer.mjs");
const { privateSourceExpectation, sharedSourceExpectation } = await import("../scripts/clipboard-model.mjs");
const { layoutPage } = await import("../scripts/socket/core.mjs");
const { clipboardService } = await import("../scripts/clipboard-service.mjs");
const { createClipboardController } = await import("../scripts/app/journal-app/clipboard.mjs");
const { createActions } = await import("../scripts/app/journal-app/actions.mjs");
const { LOCK_KEY_PREFIX } = await import("../scripts/private/private-session/coordinator.mjs");

function emptyWorkspace() {
  return { notes: {}, layout: { cards: {}, labels: {}, pins: {}, pinLinks: {},
    subBoards: TEST_SUB_BOARDS, viewport: null }, trash: [], history: {} };
}

function fakeCanvas(canvas = {}) {
  const root = document.createElement("main");
  root.tabIndex = 0;
  document.body.append(root);
  return {
    root,
    viewport: { toWorld: (x, y) => ({ x, y }) },
    newCardPosition: () => ({ x: 500, y: 400 }),
    getSelectedNoteIds: () => [],
    getSelectedPinRefs: () => [],
    getSelectedLabelIds: () => [],
    visualBoards: { selectedId: null },
    selection: { setSelection() {} },
    ...canvas
  };
}

async function sharedNote(body = "# Shared source") {
  return JournalEntryPage.create({
    name: `correction-${foundry.utils.randomID()}`,
    type: "fvtt-journalinator.note",
    system: { body, authorId: gm.id }
  }, { parent: containers.shared });
}

async function privateSource({ x = 100, y = 100 } = {}) {
  const page = await privateStore.createFor(gm);
  const status = privateStore.inspectWorkspace(page);
  const { note, card } = makeNoteOnTestBoard(privateStore, {
    body: "# Private source", layout: "plain", x, y,
    cards: status.workspace.layout.cards, notes: status.workspace.notes,
    subBoards: status.workspace.layout.subBoards
  });
  status.workspace.notes[note.id] = note;
  status.workspace.layout.cards[note.id] = card;
  await privateStore.save(page, status.workspace, status.rev);
  const workspace = privateStore.read(privateStore.findById(page.id));
  const transfer = buildClipboardTransfer({ kind: "private", workspace },
    { noteIds: [note.id], freePinIds: [], fromUserId: gm.id });
  const expectation = privateSourceExpectation(workspace, [note.id], []);
  const source = {
    kind: "private", pageId: page.id, userId: gm.id, worldId: game.world.id,
    noteIds: [note.id], freePinIds: []
  };
  return { page, note, workspace, transfer, expectation, source };
}

async function cleanupPage(page) {
  clipboardService.clear();
  if (page) await privateStore.remove(page).catch(() => {});
}

test("R1 closing the app during destination persistence keeps the original source", async () => {
  const { page, note, transfer, expectation, source } = await privateSource();
  const state = clipboardService.setCut({ origin: "private", transfer, expectation, source });
  let finish;
  let started;
  const began = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { finish = resolve; });
  const canvas = fakeCanvas();
  const destination = {
    page: { id: "DestinationPage01" },
    canvas,
    importClipboardTransfer: async () => {
      started();
      return pending;
    }
  };
  const host = { element: canvas.root, _currentView: () => "private", _privateWorkspace: () => destination };
  const controller = createClipboardController(host, { document });
  const originalSave = privateStore.save;
  let saves = 0;
  privateStore.save = async (...args) => { saves += 1; return originalSave.apply(privateStore, args); };
  try {
    const operation = controller.pasteState(state, host, canvas);
    await began;
    controller.onAppClose();
    finish({ ok: true, noteIds: ["DestinationNote1"], freePinRefs: [] });
    const result = await operation;
    assert.equal(result.cancelled, true);
    assert.equal(saves, 0, "no source cleanup after the app was closed");
    assert.ok(privateStore.read(privateStore.findById(page.id)).notes[note.id], "original remains");
    assert.equal(clipboardService.isCut, false);
  } finally {
    privateStore.save = originalSave;
    controller.dispose();
    await cleanupPage(page);
  }
});

test("R1 replacing the clipboard during destination persistence does not complete the old move", async () => {
  const { page, note, transfer, expectation, source } = await privateSource();
  const oldState = clipboardService.setCut({ origin: "private", transfer, expectation, source });
  let finish;
  let started;
  const began = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { finish = resolve; });
  const canvas = fakeCanvas();
  const destination = {
    page: { id: "DestinationPage02" },
    canvas,
    importClipboardTransfer: async () => { started(); return pending; }
  };
  const host = { element: canvas.root, _currentView: () => "private", _privateWorkspace: () => destination };
  const controller = createClipboardController(host, { document });
  try {
    const operation = controller.pasteState(oldState, host, canvas);
    await began;
    clipboardService.setCopy({
      transfer, expectation,
      source: { ...source, pageId: "AnotherSourcePage" }, origin: "private"
    });
    const newerIntent = clipboardService.current.intentId;
    finish({ ok: true, noteIds: ["DestinationNote2"], freePinRefs: [] });
    const result = await operation;
    assert.equal(result.cancelled, true);
    assert.equal(clipboardService.current.intentId, newerIntent, "new clipboard is untouched");
    assert.ok(privateStore.read(privateStore.findById(page.id)).notes[note.id], "old source remains");
  } finally {
    controller.dispose();
    await cleanupPage(page);
  }
});

test("R3 private-to-shared Cut validates locally, creates the destination and then removes the private source", async () => {
  const { page, note, transfer, expectation, source } = await privateSource();
  const state = clipboardService.setCut({ origin: "private", transfer, expectation, source });
  const canvas = fakeCanvas();
  const sharedCanvas = fakeCanvas();
  sharedCanvas.selection.setSelection = () => {};
  const host = {
    element: canvas.root,
    _currentView: () => "shared",
    _sharedCanvas: () => sharedCanvas,
    _sharedWritable: () => true,
    _privateWorkspace: () => null
  };
  const controller = createClipboardController(host, { document });
  try {
    const result = await controller.pasteState(state, host, sharedCanvas);
    assert.equal(result.ok, true);
    assert.ok(result.noteIds.length > 0, "shared destination copy was created");
    const newPage = notesStore.getSharedPage(result.noteIds[0]);
    assert.ok(newPage && newPage.system.deleted == null);
    const sourceAfter = privateStore.read(privateStore.findById(page.id));
    assert.equal(sourceAfter.notes[note.id], undefined, "private source was removed after confirmation");
    assert.ok(sourceAfter.trash.some(entry => entry.note?.id === note.id));
  } finally {
    controller.dispose();
    await cleanupPage(page);
  }
});

test("R4 a foreign-tab private lock rejects Cut before any clipboard intent is set", async () => {
  const { page, note, workspace, source } = await privateSource();
  const key = `${LOCK_KEY_PREFIX}${game.world.id}.${gm.id}.${page.id}.${note.id}`;
  localStorage.setItem(key, JSON.stringify({ sessionId: "foreign-session", gmEpoch: "local", at: Date.now() }));
  const canvas = fakeCanvas({
    getSelectedNoteIds: () => [note.id],
    isNoteLocked: () => false
  });
  const privateWorkspace = {
    page,
    workspace,
    layout: () => workspace.layout,
    canvas
  };
  const host = {
    element: canvas.root,
    _currentView: () => "private",
    _privateWorkspace: () => privateWorkspace,
    _privateEditor: () => ({ isEditing: false })
  };
  const controller = createClipboardController(host, { document });
  try {
    const result = controller.prepareSelection({ cut: true });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "locked");
    assert.equal(clipboardService.hasContent, false, "previous clipboard is preserved/unset");
  } finally {
    localStorage.removeItem(key);
    controller.dispose();
    await cleanupPage(page);
  }
});

test("R4 ownership loss clears the affected clipboard before destination writes", async () => {
  const { page, note, workspace, transfer, expectation, source } = await privateSource();
  const state = clipboardService.setCut({ origin: "private", transfer, expectation, source });
  await page.update({ "flags.fvtt-journalinator.private.ownerUserId": "other-user" });
  let imports = 0;
  const canvas = fakeCanvas();
  const destination = {
    page: { id: "DestinationPage03" }, canvas,
    importClipboardTransfer: async () => { imports += 1; return { ok: true, noteIds: [], freePinRefs: [] }; }
  };
  const host = { element: canvas.root, _currentView: () => "private", _privateWorkspace: () => destination };
  const controller = createClipboardController(host, { document });
  try {
    const result = await controller.pasteState(state, host, canvas);
    assert.equal(result.ok, false);
    assert.equal(imports, 0, "no destination write after ownership loss");
    assert.equal(clipboardService.hasContent, false, "affected clipboard cleared");
    assert.ok(privateStore.read(privateStore.findById(page.id)).notes[note.id], "source retained");
  } finally {
    controller.dispose();
    await cleanupPage(page);
  }
});

test("R8 plain public-token fallback resolves shared data while the destination is private and never consumes a pending Cut", async () => {
  const note = await sharedNote("# Public fallback");
  const { page, transfer, expectation, source } = await privateSource();
  const cut = clipboardService.setCut({ origin: "private", transfer, expectation, source });
  const cutIntent = cut.intentId;
  const canvas = fakeCanvas();
  const destinationData = workspaceOnTestBoard(emptyWorkspace());
  const destination = {
    page: { id: "DestinationPage04" },
    canvas,
    importClipboardTransfer: async (incoming, placement, offset) => {
      const imported = importPrivateTransfer(destinationData, incoming, gm.id,
        { placement, offset, preserveRelative: true });
      Object.assign(destinationData, imported.workspace);
      return { ok: true, noteIds: imported.imported, freePinRefs: [] };
    }
  };
  const host = { element: canvas.root, _currentView: () => "private", _privateWorkspace: () => destination };
  const controller = createClipboardController(host, { document });
  try {
    const fallback = controller.fallbackStateFromTokens(host, `@Journalinator[${note.id}]`);
    assert.ok(fallback, "fallback resolves shared notes from the private destination");
    assert.equal(fallback.source.kind, "shared");
    assert.equal(fallback.mode, "copy");
    const result = await controller.pasteState(fallback, host, canvas);
    assert.equal(result.ok, true);
    assert.equal(clipboardService.isCut, true);
    assert.equal(clipboardService.current.intentId, cutIntent, "pending Cut is not consumed");
    assert.equal(Object.keys(destinationData.notes).length, 1);
  } finally {
    controller.dispose();
    await cleanupPage(page);
  }
});

test("R9 repeated paste offsets exactly once per destination and resets for a different destination", async () => {
  const note = await sharedNote("# Offset source");
  const layout = notesStore.getLayout();
  await containers.shared.pages.get(containers.ids.layoutPage).update({
    "system.cards": {
      ...(layout?.cards ?? {}),
      [note.id]: { x: 100, y: 100, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    }
  });
  const source = {
    kind: "shared", pages: notesStore.getSharedNotes(), layout: notesStore.getLayout(),
    userId: gm.id, worldId: game.world.id
  };
  const transfer = buildClipboardTransfer({ kind: "shared", pages: source.pages, layout: source.layout },
    { noteIds: [note.id], fromUserId: gm.id });
  const state = clipboardService.setCopy({ origin: "shared", transfer, expectation: null, source });
  const canvas = fakeCanvas({
    root: Object.assign(document.createElement("main"), { tabIndex: 0 })
  });
  Object.defineProperty(canvas.root, "getBoundingClientRect", {
    value: () => ({ left: 0, top: 0, right: 1000, bottom: 1000, width: 1000, height: 1000 })
  });
  document.body.append(canvas.root);
  const data = emptyWorkspace();
  let pageId = "OffsetDestination1";
  const destination = {
    get page() { return { id: pageId }; },
    canvas,
    importClipboardTransfer: async (incoming, placement, offset) => {
      const imported = importPrivateTransfer(data, incoming, gm.id,
        { placement, offset, preserveRelative: true });
      Object.assign(data, imported.workspace);
      return { ok: true, noteIds: imported.imported, freePinRefs: imported.importedFreePins.map(id => `p:${id}`) };
    }
  };
  const host = { element: canvas.root, _currentView: () => "private", _privateWorkspace: () => destination };
  const controller = createClipboardController(host, { document });
  controller.bind();
  try {
    document.dispatchEvent(new MouseEvent("pointermove", {
      bubbles: true, clientX: 500, clientY: 400
    }));
    await controller.pasteState(state, host, canvas);
    const firstIds = Object.keys(data.notes);
    const firstCard = data.layout.cards[firstIds[0]];
    assert.equal(firstCard.x, 500, "first paste lands at the pointer");

    await controller.pasteState(clipboardService.current, host, canvas);
    const secondIds = Object.keys(data.notes).filter(id => id !== firstIds[0]);
    const secondCard = data.layout.cards[secondIds[0]];
    assert.equal(secondCard.x, 524, "second paste uses one 24px offset, not two");

    pageId = "OffsetDestination2";
    await controller.pasteState(clipboardService.current, host, canvas);
    const thirdIds = Object.keys(data.notes).filter(id => ![firstIds[0], secondIds[0]].includes(id));
    const thirdCard = data.layout.cards[thirdIds[0]];
    assert.equal(thirdCard.x, 500, "a different destination resets the repeat offset");
  } finally {
    controller.dispose();
    clipboardService.clear();
  }
});

test("R10 unrelated ProseMirror editors keep native paste; only the chat draft intercepts private markers", async () => {
  const canvas = fakeCanvas();
  const host = { element: canvas.root, _currentView: () => "shared", _sharedCanvas: () => canvas };
  const controller = createClipboardController(host, { document });
  const other = document.createElement("prose-mirror");
  other.id = "journal-page-body";
  const otherContent = document.createElement("div");
  otherContent.className = "editor-content";
  other.append(otherContent);
  document.body.append(other);
  const chat = document.createElement("prose-mirror");
  chat.id = "chat-message";
  const chatContent = document.createElement("div");
  chatContent.className = "editor-content";
  chat.append(chatContent);
  document.body.append(chat);
  function pasteEvent(target, plain) {
    const values = new Map([
      ["application/x-journalinator-clipboard", ""],
      ["text/plain", plain]
    ]);
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { getData: type => values.get(type) ?? "" }
    });
    Object.defineProperty(event, "target", { value: target });
    return event;
  }
  try {
    const otherEvent = pasteEvent(otherContent, "ordinary rich text");
    await controller.onPaste(otherEvent);
    assert.equal(otherEvent.defaultPrevented, false, "other ProseMirror keeps native paste");
    const chatEvent = pasteEvent(chatContent, "Journalinator clipboard abcdefgh12345678");
    await controller.onPaste(chatEvent);
    assert.equal(chatEvent.defaultPrevented, true, "chat rejects opaque private marker text");
  } finally {
    controller.dispose();
    other.remove();
    chat.remove();
  }
});


test("R7 note.editSelected routes Enter to the active private or shared editor and reports the truth", async () => {
  const canvas = fakeCanvas({ getSelectedNoteIds: () => ["PrivateNote0001"] });
  let privateCalls = 0;
  let sharedCalls = 0;
  const privateWorkspace = {
    canvas,
    page: { id: "PrivatePage00001" },
    workspace: emptyWorkspace(),
    async beginEditing(noteId) {
      privateCalls += 1;
      return noteId === "PrivateNote0001" ? { ok: true } : { ok: false };
    }
  };
  const host = {
    element: canvas.root,
    _currentView: () => "private",
    _privateWorkspace: () => privateWorkspace,
    _sharedCanvas: () => canvas,
    _sharedEditor: () => ({ isEditing: () => false }),
    _privateEditor: () => ({ isEditing: false }),
    _beginEditing: () => { sharedCalls += 1; return { ok: false }; }
  };
  const actions = createActions(host);
  try {
    const result = await actions.invoke("note.editSelected");
    assert.equal(result.status, "handled");
    assert.equal(privateCalls, 1);
    assert.equal(sharedCalls, 0, "private Enter never calls the shared-only editor seam");

    host._currentView = () => "shared";
    canvas.getSelectedNoteIds = () => ["SharedNote000001"];
    host._beginEditing = () => { sharedCalls += 1; return { ok: true }; };
    const shared = await actions.invoke("note.editSelected");
    assert.equal(shared.status, "handled");
    assert.equal(sharedCalls, 1);
  } finally {
    actions.dispose();
  }
});

test("R4 a private source edited after destination confirmation is retained and the Cut is disarmed", async () => {
  const { page, note, transfer, expectation, source } = await privateSource();
  const state = clipboardService.setCut({ origin: "private", transfer, expectation, source });
  const canvas = fakeCanvas();
  const destinationData = emptyWorkspace();
  const destination = {
    page: { id: "DestinationPage05" },
    canvas,
    async importClipboardTransfer(incoming, placement, offset) {
      // Simulate another tab changing the private source while the destination is persisting.
      const status = privateStore.inspectWorkspace(privateStore.findById(page.id));
      status.workspace.notes[note.id] = { ...status.workspace.notes[note.id], body: "# Changed later" };
      await privateStore.save(privateStore.findById(page.id), status.workspace, status.rev);
      const imported = importPrivateTransfer(destinationData, incoming, gm.id,
        { placement, offset, preserveRelative: true });
      Object.assign(destinationData, imported.workspace);
      return { ok: true, noteIds: imported.imported, freePinRefs: [] };
    }
  };
  const host = { element: canvas.root, _currentView: () => "private", _privateWorkspace: () => destination };
  const controller = createClipboardController(host, { document });
  try {
    const result = await controller.pasteState(state, host, canvas);
    assert.equal(result.ok, true);
    assert.equal(result.cleanupFailed, true, "cleanup is refused after a changed source");
    const sourceAfter = privateStore.read(privateStore.findById(page.id));
    assert.ok(sourceAfter.notes[note.id], "the changed source remains intact");
    assert.equal(sourceAfter.notes[note.id].body, "# Changed later");
    assert.equal(privateStore.read(privateStore.findById(page.id)).trash.length, 0);
    assert.equal(clipboardService.isCut, false, "the stale Cut intent is disarmed");
  } finally {
    controller.dispose();
    await cleanupPage(page);
  }
});

test("R5 free-pin-only Copy travels from the private canvas to the shared canvas", async () => {
  const page = await privateStore.createFor(gm);
  const status = privateStore.inspectWorkspace(page);
  status.workspace.layout.pins.privateFree = {
    noteId: "", x: 42, y: 64, isDefault: false
  };
  await privateStore.save(page, status.workspace, status.rev);
  const workspace = privateStore.read(privateStore.findById(page.id));
  const transfer = buildClipboardTransfer({ kind: "private", workspace },
    { noteIds: [], freePinIds: ["privateFree"], fromUserId: gm.id });
  const expectation = privateSourceExpectation(workspace, [], ["privateFree"]);
  const source = {
    kind: "private", pageId: page.id, userId: gm.id, worldId: game.world.id,
    noteIds: [], freePinIds: ["privateFree"]
  };
  const state = clipboardService.setCopy({ origin: "private", transfer, expectation, source });
  const canvas = fakeCanvas();
  const sharedCanvas = fakeCanvas();
  const host = {
    element: canvas.root, _currentView: () => "shared",
    _sharedCanvas: () => sharedCanvas, _sharedWritable: () => true,
    _privateWorkspace: () => null
  };
  const controller = createClipboardController(host, { document });
  try {
    const result = await controller.pasteState(state, host, sharedCanvas);
    assert.equal(result.ok, true);
    assert.equal(result.noteIds.length, 0);
    assert.equal(result.freePinRefs.length, 1);
    assert.ok(layoutPage(containers.shared).system.pins[result.freePinRefs[0].slice(2)]);
    assert.equal(layoutPage(containers.shared).system.pins[result.freePinRefs[0].slice(2)].noteId, "");
    assert.ok(privateStore.read(privateStore.findById(page.id)).layout.pins.privateFree,
      "Copy leaves the private source pin in place");
  } finally {
    controller.dispose();
    await cleanupPage(page);
  }
});

test("S2 close and clipboard replacement during destination import retain originals", async () => {
  const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");
  try {
    for (const variant of ["close", "copy", "cut"]) {
      const note = await sharedNote(`# S2 ${variant}`);
      const layout = notesStore.getLayout();
      await containers.shared.pages.get(containers.ids.layoutPage).update({
        "system.cards": {
          ...(layout?.cards ?? {}),
          [note.id]: { x: 40, y: 40, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
        }
      });
      const transfer = buildClipboardTransfer({
        kind: "shared", pages: notesStore.getSharedNotes(), layout: notesStore.getLayout()
      }, { noteIds: [note.id], fromUserId: gm.id });
      const expectation = sharedSourceExpectation(
        notesStore.getSharedNotes(), notesStore.getLayout(), [note.id], []
      );
      const source = {
        kind: "shared", userId: gm.id, worldId: game.world.id,
        noteIds: [note.id], freePinIds: []
      };
      const oldState = clipboardService.setCut({ origin: "shared", transfer, expectation, source });
      const privatePage = await privateStore.createFor(gm);
      const privateStatus = privateStore.inspectWorkspace(privatePage);
      privateStatus.workspace.layout.subBoards = structuredClone(TEST_SUB_BOARDS);
      await privateStore.save(privatePage, privateStatus.workspace, privateStatus.rev);
      const workspace = new PrivateWorkspace({});
      workspace.setPage(privatePage);
      let validations = 0;
      let release;
      let started;
      const pending = new Promise(resolve => { release = resolve; });
      const began = new Promise(resolve => { started = resolve; });
      const originalImport = workspace.importClipboardTransfer.bind(workspace);
      workspace.importClipboardTransfer = async (...args) => {
        validations += 1;
        started();
        await pending;
        return originalImport(...args);
      };
      const canvas = fakeCanvas();
      const host = {
        element: canvas.root, _currentView: () => "private",
        _privateWorkspace: () => workspace
      };
      const controller = createClipboardController(host, { document });
      let newerIntent = null;
      try {
        const operation = controller.pasteState(oldState, host, canvas);
        await began;
        if (variant === "close") {
          controller.onAppClose();
        } else if (variant === "copy") {
          const newer = clipboardService.setCopy({ transfer, expectation, source, origin: "shared" });
          newerIntent = newer.intentId;
        } else {
          const newer = clipboardService.setCut({ transfer, expectation, source, origin: "shared" });
          newerIntent = newer.intentId;
        }
        release();
        const result = await operation;
        assert.equal(result.cancelled, true,
          `${variant}: old operation reports cancellation ${JSON.stringify({ ok: result.ok, reason: result.reason })}`);
        assert.equal(validations, 1, `${variant}: destination copy was already confirmed`);
        assert.equal(notesStore.getSharedPage(note.id).system.deleted ?? null, null,
          `${variant}: shared original is retained`);
        assert.equal(clipboardService.isCut, variant === "cut",
          `${variant}: newer clipboard mode is untouched`);
        if (variant !== "close") {
          assert.equal(clipboardService.current.intentId, newerIntent,
            `${variant}: newer clipboard intent is untouched`);
        }
      } finally {
        controller.dispose();
        workspace.destroy();
        await cleanupPage(privatePage);
      }
    }
  } finally {
    clipboardService.clear();
  }
});

test("S3 attached stamp/label changes invalidate shared and private Cut fingerprints; unrelated labels do not", async () => {
  const shared = await sharedNote("# Stamp fingerprint");
  const layoutPageId = containers.ids.layoutPage;
  await containers.shared.pages.get(layoutPageId).update({
    "system.cards": {
      ...(notesStore.getLayout()?.cards ?? {}),
      [shared.id]: { x: 10, y: 10, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    },
    "system.labels": {}
  });
  const sharedExpect = () => sharedSourceExpectation(
    notesStore.getSharedNotes(), notesStore.getLayout(), [shared.id], []
  );
  const sharedBase = sharedExpect();
  const stamp = { noteId: shared.id, stamp: "compass", corner: "bottom-right", text: "", x: 0, y: 0, size: 12, color: "" };
  await containers.shared.pages.get(layoutPageId).update({ "system.labels.stampOne": stamp });
  const sharedAdded = sharedExpect();
  assert.notDeepEqual(sharedAdded, sharedBase, "added attached stamp invalidates shared expectation");
  await containers.shared.pages.get(layoutPageId).update({
    "system.labels.stampOne": { ...stamp, stamp: "banner", color: "#123456" }
  });
  const sharedChanged = sharedExpect();
  assert.notDeepEqual(sharedChanged, sharedAdded, "changed attached stamp invalidates shared expectation");
  await containers.shared.pages.get(layoutPageId).update({
    "system.labels.unrelated": { noteId: "", text: "unrelated", x: 20, y: 20, size: 12, color: "", stamp: "" }
  });
  assert.deepEqual(sharedExpect(), sharedChanged, "unrelated labels do not invalidate the shared Cut");
  await containers.shared.pages.get(layoutPageId).update({ "system.labels.-=stampOne": null });
  assert.notDeepEqual(sharedExpect(), sharedChanged, "removed attached stamp invalidates shared expectation");

  const { page, note, workspace } = await privateSource();
  try {
    const privateExpect = data => privateSourceExpectation(data, [note.id], []);
    const base = privateExpect(workspace);
    const addedData = structuredClone(workspace);
    addedData.layout.labels = { stampOne: { ...stamp, noteId: note.id } };
    const added = privateExpect(addedData);
    assert.notDeepEqual(added, base, "added attached stamp invalidates private expectation");
    const changedData = structuredClone(addedData);
    changedData.layout.labels.stampOne = { ...changedData.layout.labels.stampOne, stamp: "banner" };
    assert.notDeepEqual(privateExpect(changedData), added, "changed attached stamp invalidates private expectation");
    const unrelatedData = structuredClone(changedData);
    unrelatedData.layout.labels.unrelated = { noteId: "", text: "other", x: 0, y: 0, size: 12, color: "", stamp: "" };
    assert.deepEqual(privateExpect(unrelatedData), privateExpect(changedData),
      "unrelated labels do not invalidate the private Cut");
    const removedData = structuredClone(changedData);
    delete removedData.layout.labels.stampOne;
    assert.notDeepEqual(privateExpect(removedData), privateExpect(changedData),
      "removed attached stamp invalidates private expectation");
  } finally {
    await cleanupPage(page);
  }
});

test("S3 shared stamp edited before Paste rejects without destination writes", async () => {
  const note = await sharedNote("# Shared before stamp");
  const layoutPageId = containers.ids.layoutPage;
  await containers.shared.pages.get(layoutPageId).update({
    "system.cards": {
      ...(notesStore.getLayout()?.cards ?? {}),
      [note.id]: { x: 10, y: 10, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    },
    "system.labels": {}
  });
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: notesStore.getSharedNotes(), layout: notesStore.getLayout()
  }, { noteIds: [note.id], fromUserId: gm.id });
  const expectation = sharedSourceExpectation(
    notesStore.getSharedNotes(), notesStore.getLayout(), [note.id], []
  );
  const source = { kind: "shared", userId: gm.id, worldId: game.world.id, noteIds: [note.id], freePinIds: [] };
  const state = clipboardService.setCut({ origin: "shared", transfer, expectation, source });
  await containers.shared.pages.get(layoutPageId).update({
    "system.labels.stampOne": { noteId: note.id, stamp: "compass", corner: "bottom-right", text: "", x: 0, y: 0, size: 12, color: "" }
  });
  const canvas = fakeCanvas();
  let imports = 0;
  const destination = {
    page: { id: "S3BeforePrivate1" }, canvas,
    importClipboardTransfer: async () => { imports += 1; return { ok: true, noteIds: ["NoWrite"], freePinRefs: [] }; }
  };
  const host = { element: canvas.root, _currentView: () => "private", _privateWorkspace: () => destination };
  const controller = createClipboardController(host, { document });
  try {
    const result = await controller.pasteState(state, host, canvas);
    assert.equal(result.ok, false);
    assert.equal(imports, 0, "no destination bundle is created");
    assert.equal(notesStore.getSharedPage(note.id).system.deleted ?? null, null);
    assert.equal(clipboardService.isCut, false, "stale Cut is disarmed");
  } finally {
    controller.dispose();
  }
});

test("S3 shared stamp edited after destination confirmation retains the changed source", async () => {
  const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");
  const note = await sharedNote("# Shared after stamp");
  const layoutPageId = containers.ids.layoutPage;
  await containers.shared.pages.get(layoutPageId).update({
    "system.cards": {
      ...(notesStore.getLayout()?.cards ?? {}),
      [note.id]: { x: 10, y: 10, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    },
    "system.labels": {}
  });
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: notesStore.getSharedNotes(), layout: notesStore.getLayout()
  }, { noteIds: [note.id], fromUserId: gm.id });
  const expectation = sharedSourceExpectation(
    notesStore.getSharedNotes(), notesStore.getLayout(), [note.id], []
  );
  const source = { kind: "shared", userId: gm.id, worldId: game.world.id, noteIds: [note.id], freePinIds: [] };
  const state = clipboardService.setCut({ origin: "shared", transfer, expectation, source });
  const canvas = fakeCanvas();
  const privatePage = await privateStore.createFor(gm);
  const privateStatus = privateStore.inspectWorkspace(privatePage);
  privateStatus.workspace.layout.subBoards = structuredClone(TEST_SUB_BOARDS);
  await privateStore.save(privatePage, privateStatus.workspace, privateStatus.rev);
  const workspace = new PrivateWorkspace({});
  workspace.setPage(privatePage);
  const originalImport = workspace.importClipboardTransfer.bind(workspace);
  workspace.importClipboardTransfer = async (...args) => {
    await containers.shared.pages.get(layoutPageId).update({
      "system.labels.stampLater": { noteId: note.id, stamp: "banner", corner: "bottom-right", text: "", x: 0, y: 0, size: 12, color: "" }
    });
    return originalImport(...args);
  };
  const host = { element: canvas.root, _currentView: () => "private", _privateWorkspace: () => workspace };
  const controller = createClipboardController(host, { document });
  try {
    const result = await controller.pasteState(state, host, canvas);
    assert.equal(result.ok, true, JSON.stringify({ ok: result.ok, reason: result.reason }));
    assert.equal(result.cleanupFailed, true);
    assert.equal(notesStore.getSharedPage(note.id).system.deleted ?? null, null,
      "changed shared source remains live");
    assert.ok(notesStore.getLayout().labels.stampLater);
    assert.equal(clipboardService.isCut, false, "stale Cut is disarmed");
  } finally {
    controller.dispose();
    workspace.destroy();
    await cleanupPage(privatePage);
  }
});

test("S3 private stamp edited before and after destination confirmation follows the same Cut rules", async () => {
  const before = await privateSource();
  const beforeState = clipboardService.setCut({
    origin: "private", transfer: before.transfer, expectation: before.expectation, source: before.source
  });
  const beforeStatus = privateStore.inspectWorkspace(privateStore.findById(before.page.id));
  beforeStatus.workspace.layout.labels = {
    stampBefore: { noteId: before.note.id, stamp: "compass", corner: "bottom-right", text: "", x: 0, y: 0, size: 12, color: "" }
  };
  await privateStore.save(privateStore.findById(before.page.id), beforeStatus.workspace, beforeStatus.rev);
  const canvas = fakeCanvas();
  let beforeImports = 0;
  const beforeDestination = {
    page: { id: "S3PrivateBefore1" }, canvas,
    importClipboardTransfer: async () => { beforeImports += 1; return { ok: true, noteIds: [], freePinRefs: [] }; }
  };
  const beforeHost = { element: canvas.root, _currentView: () => "private", _privateWorkspace: () => beforeDestination };
  const beforeController = createClipboardController(beforeHost, { document });
  try {
    const result = await beforeController.pasteState(beforeState, beforeHost, canvas);
    assert.equal(result.ok, false);
    assert.equal(beforeImports, 0, "private stale Cut creates no destination");
    assert.ok(privateStore.read(privateStore.findById(before.page.id)).notes[before.note.id]);
  } finally {
    beforeController.dispose();
    await cleanupPage(before.page);
  }

  const after = await privateSource();
  const afterState = clipboardService.setCut({
    origin: "private", transfer: after.transfer, expectation: after.expectation, source: after.source
  });
  const afterCanvas = fakeCanvas();
  const data = emptyWorkspace();
  const afterDestination = {
    page: { id: "S3PrivateAfter01" }, canvas: afterCanvas,
    async importClipboardTransfer(incoming, placement, offset) {
      const status = privateStore.inspectWorkspace(privateStore.findById(after.page.id));
      status.workspace.layout.labels = {
        stampAfter: { noteId: after.note.id, stamp: "banner", corner: "bottom-right", text: "", x: 0, y: 0, size: 12, color: "" }
      };
      await privateStore.save(privateStore.findById(after.page.id), status.workspace, status.rev);
      const imported = importPrivateTransfer(data, incoming, gm.id,
        { placement, offset, preserveRelative: true });
      Object.assign(data, imported.workspace);
      return { ok: true, noteIds: imported.imported, freePinRefs: [] };
    }
  };
  const afterHost = { element: afterCanvas.root, _currentView: () => "private", _privateWorkspace: () => afterDestination };
  const afterController = createClipboardController(afterHost, { document });
  try {
    const result = await afterController.pasteState(afterState, afterHost, afterCanvas);
    assert.equal(result.ok, true);
    assert.equal(result.cleanupFailed, true);
    const source = privateStore.read(privateStore.findById(after.page.id));
    assert.ok(source.notes[after.note.id], "changed private source remains");
    assert.ok(source.layout.labels.stampAfter);
    assert.equal(clipboardService.isCut, false);
  } finally {
    afterController.dispose();
    await cleanupPage(after.page);
  }
});
