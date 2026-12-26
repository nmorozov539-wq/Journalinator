import { makeNoteOnTestBoard, TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true,
  url: "http://localhost/"
});
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection", "CSS"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { Hooks, JournalEntryPage, installFoundry, makeContainers, makeUser } =
  await import("./fake-foundry.mjs");
const gm = makeUser("CreationDefaultsGM01", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
foundry.utils.cleanHTML = html => html;
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { this.closed = true; return this; }
    },
    DialogV2: {
      confirm: async () => true,
      prompt: async () => null,
      wait: async () => null
    }
  },
  apps: { FilePicker: class { render() {} } }
};

const socket = await import("../scripts/socket.mjs");
const { directEditOwner } = await import("../scripts/socket/direct-editor.mjs");
const edit = await import("../scripts/edit-session.mjs");
const { default: JournalApp, quickCreateModel } =
  await import("../scripts/app/journal-app.mjs");
const { clipboardService } = await import("../scripts/clipboard-service.mjs");
const { createClipboardController } = await import("../scripts/app/journal-app/clipboard.mjs");
const { buildCreationPayload } = await import("../scripts/app/creation-menu.mjs");
const { viewerCreationAppearance } = await import("../scripts/appearance/creation-defaults.mjs");
const { createPreferencesAdapter } = await import("../scripts/appearance/adapters/preferences.mjs");
const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
socket.registerSocket();
edit.startEditResync();

const NOTE_TYPE = "fvtt-journalinator.note";
const SKIN = Object.freeze({
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
});

function nativeClipboardForWorkspace(workspace) {
  const element = document.createElement("div");
  document.body.append(element);
  const host = {
    element,
    _currentView: () => "private",
    _privateWorkspace: () => workspace,
    _sharedCanvas: () => workspace.canvas,
    _privateEditor: () => workspace.editor,
    _sharedEditor: () => null,
    _sharedWritable: () => false,
    _noteLocked: () => false
  };
  const controller = createClipboardController(host, { document });
  return {
    host,
    controller,
    cleanup() {
      controller.dispose();
      clipboardService.clear();
      element.remove();
    }
  };
}
const STORED_NOTE = Object.freeze({
  rendererId: "journalinator:auto",
  material: {
    definitionId: "creation-test:paper",
    color: { type: "swatch", id: "creation-test:swatch", fallback: "#eeddcc" },
    ink: { type: "literal", value: "#123456" },
    font: "serif"
  },
  effects: { tilt: { enabled: false } }
});
const SECOND_STORED_NOTE = Object.freeze({
  material: {
    definitionId: "creation-test:other-paper",
    color: { type: "literal", value: "#abcdef" }
  }
});
const RESOLVED_NOTE = Object.freeze({
  rendererId: "journalinator:auto",
  renderer: { id: "journalinator:auto", defaults: {} },
  material: { color: "#eeddcc", ink: "#123456" }
});

function creationEnvelope(note = STORED_NOTE) {
  return {
    version: 1,
    revision: 0,
    values: { note: structuredClone(note) },
    lastWrite: null
  };
}

function createMessage(fields = {}) {
  return {
    type: "createNote",
    body: "",
    layout: "plain",
    skin: { ...SKIN },
    x: 10,
    y: 20,
    ...fields
  };
}

async function quietErrors(fn) {
  const original = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = original;
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, timeoutMs = 1500) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await sleep(5);
  }
  return true;
}

async function mountApp() {
  game.user = gm;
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
  app._sharedCanvas().newCardPosition = () => ({ x: 200, y: 200 });
  return { app, host, redraw };
}

function closeApp(app, host) {
  app._onClose?.();
  host?.remove();
}

function fakeAppearance({ storedNote = STORED_NOTE, applyCalls = [] } = {}) {
  let current = storedNote;
  return {
    setStoredNote(note) { current = note; },
    api: {
      apiVersion: 1,
      settings: {
        read(target) {
          if (target?.kind === "viewer") {
            return {
              stored: current === null ? null : { placement: { note: structuredClone(current) } },
              effectiveInput: current === null ? {} : { placement: { note: structuredClone(current) } },
              revision: current === null ? 0 : 1,
              diagnostics: []
            };
          }
          const raw = containers.shared.pages.get(target?.noteId)?.system?.appearance ?? null;
          return {
            stored: raw?.values ?? null,
            effectiveInput: raw?.values ?? {},
            revision: raw?.revision ?? 0,
            diagnostics: []
          };
        },
        async apply(request) {
          applyCalls.push(request);
          return { ok: false, changed: false, error: { code: "storage-failed" } };
        }
      },
      resolve({ target } = {}) {
        if (target?.kind === "viewer") {
          return {
            value: { placement: { note: structuredClone(RESOLVED_NOTE) } },
            diagnostics: [], requestedIds: {}
          };
        }
        return { value: null, diagnostics: [], requestedIds: {} };
      },
      subscribe() { return () => {}; }
    }
  };
}

function chooseCreation(host, _entryId, { private: isPrivate = false } = {}) {
  const mainSelector = isPrivate ? ".journalinator-private-new" : ".journalinator-new";
  host.querySelector(mainSelector).click();
  const canvas = isPrivate
    ? host.querySelector(".journalinator-canvas-slot .jn-canvas")
    : host.querySelector(".jn-canvas");
  canvas.dispatchEvent(new MouseEvent("pointerdown", {
    bubbles: true, cancelable: true, button: 0, clientX: 420, clientY: 320
  }));
}

async function attemptSharedFailure(host, path, leaseEvents, app) {
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  const pagesBefore = new Set(containers.shared.pages.keys());
  const cardsBefore = new Set(Object.keys(layout.system.cards ?? {}));
  const warningsBefore = env.notifications.length;
  const leasesBefore = leaseEvents.length;
  if (path === "menu") {
    chooseCreation(host, "document");
  } else {
    await app._search.createFromSwitcher(`Shared ${path} failure ${warningsBefore}`);
  }
  await waitFor(() => env.notifications.length > warningsBefore
    || [...containers.shared.pages.keys()].some(id => !pagesBefore.has(id)));
  assert.equal([...containers.shared.pages.keys()].some(id => !pagesBefore.has(id)), false,
    `${path} must not create a page after a stored-default failure`);
  assert.equal(Object.keys(layout.system.cards ?? {}).some(id => !cardsBefore.has(id)), false,
    `${path} must not create a card after a stored-default failure`);
  assert.equal(leaseEvents.length, leasesBefore,
    `${path} must not acquire or release a lease after a stored-default failure`);
  assert.equal(env.notifications.slice(warningsBefore).some(([level]) => level === "warn"), true,
    `${path} reports the ordinary creation failure UX`);
}

test("creation-default helpers read stored placement values, never resolved display output", async () => {
  const {
    creationAppearanceForPlacement,
    viewerCreationAppearance,
    validatedCreationAppearance
  } = await import("../scripts/appearance/creation-defaults.mjs");

  const snapshot = {
    stored: { placement: { note: STORED_NOTE } },
    // A legacy/resolved projection must not become a creation write when stored data is absent.
    effectiveInput: { placement: { note: RESOLVED_NOTE } }
  };
  assert.deepEqual(creationAppearanceForPlacement(snapshot, "note"), creationEnvelope());
  assert.equal(creationAppearanceForPlacement({ stored: null, effectiveInput: snapshot.effectiveInput }, "note"), null);
  assert.throws(
    () => creationAppearanceForPlacement({ stored: { placement: { note: RESOLVED_NOTE } } }, "note"),
    /renderer|color/i,
    "invalid stored placement is a creation failure, not an unset default"
  );

  const reusable = creationAppearanceForPlacement({
    stored: { placement: { link: { materialId: "creation-test:link", thickness: 2 } } }
  }, "link");
  assert.equal(reusable.values.link.materialId, "creation-test:link");
  assert.equal(Object.hasOwn(reusable.values, "note"), false);

  let resolveCalls = 0;
  const appearance = {
    settings: { read: () => snapshot },
    resolve() { resolveCalls += 1; return { value: { placement: { note: RESOLVED_NOTE } } }; }
  };
  assert.deepEqual(viewerCreationAppearance(appearance, "note", gm.id), creationEnvelope());
  assert.equal(resolveCalls, 0);
  assert.throws(() => viewerCreationAppearance({
    settings: { read() { throw new Error("stored preference read failed"); } }
  }, "note", gm.id), /stored preference read failed/);
  assert.throws(() => validatedCreationAppearance(creationEnvelope(RESOLVED_NOTE)), /renderer|color/i);
});

test("menu and quick creation payloads carry optional appearance and preserve unset behavior", () => {
  const appearance = creationEnvelope();
  const menu = buildCreationPayload("document", {
    x: 12, y: 34, clientSessionId: "menu-tab", appearance
  });
  assert.deepEqual(menu.appearance, appearance);
  assert.equal(menu.body, "# Your cool title");
  assert.equal(menu.requestEdit, true);

  const quick = quickCreateModel("Harbor", {
    x: 5, y: 6, clientSessionId: "quick-tab", appearance
  });
  assert.deepEqual(quick.message.appearance, appearance);
  assert.equal(quick.message.body, "# Harbor");
  assert.equal(quick.message.skin.paper, "cream");

  for (const payload of [
    buildCreationPayload("blank", { appearance: null }),
    quickCreateModel("", { appearance: null }).message
  ]) {
    assert.equal(Object.hasOwn(payload, "appearance"), false,
      "an unset placement creates no appearance write");
  }
});

test("shared menu and quick creation propagate stored-read failures without creating or rejecting unhandled", async () => {
  const fake = fakeAppearance();
  const read = fake.api.settings.read;
  fake.api.settings.read = target => {
    if (target?.kind === "viewer") throw new Error("viewer preference read exploded");
    return read(target);
  };
  game.journalinator = { appearance: fake.api };
  const { app, host } = await mountApp();
  const leaseEvents = [];
  const beganId = Hooks.on("journalinatorNoteEditBegan", event => leaseEvents.push(["began", event.noteId]));
  const endedId = Hooks.on("journalinatorNoteEditEnded", event => leaseEvents.push(["ended", event.noteId]));
  try {
    await attemptSharedFailure(host, "menu", leaseEvents, app);
    await attemptSharedFailure(host, "quick", leaseEvents, app);
  } finally {
    Hooks.off("journalinatorNoteEditBegan", beganId);
    Hooks.off("journalinatorNoteEditEnded", endedId);
    closeApp(app, host);
    game.journalinator = {};
  }
});

test("shared menu and quick creation reject invalid stored placement without creating", async () => {
  const fake = fakeAppearance({ storedNote: RESOLVED_NOTE });
  game.journalinator = { appearance: fake.api };
  const { app, host } = await mountApp();
  const leaseEvents = [];
  const beganId = Hooks.on("journalinatorNoteEditBegan", event => leaseEvents.push(["began", event.noteId]));
  const endedId = Hooks.on("journalinatorNoteEditEnded", event => leaseEvents.push(["ended", event.noteId]));
  try {
    await attemptSharedFailure(host, "menu", leaseEvents, app);
    await attemptSharedFailure(host, "quick", leaseEvents, app);
  } finally {
    Hooks.off("journalinatorNoteEditBegan", beganId);
    Hooks.off("journalinatorNoteEditEnded", endedId);
    closeApp(app, host);
    game.journalinator = {};
  }
});

test("private menu and quick creation propagate stored-read failures before any workspace save", async () => {
  const owner = makeUser("PrivateReadFailure001", { name: "Read failure" });
  game.user = owner;
  const page = await privateStore.createFor(owner);
  const fake = fakeAppearance();
  fake.api.settings.read = () => { throw new Error("private viewer read exploded"); };
  const workspace = new PrivateWorkspace({
    resolveNoteCreationAppearance: () => viewerCreationAppearance(fake.api, "note", owner.id)
  });
  workspace.setPage(page);
  const save = privateStore.save;
  const callSave = save.bind(privateStore);
  let saves = 0;
  privateStore.save = async (...args) => { saves += 1; return callSave(...args); };
  const warningsBefore = env.notifications.length;
  try {
    assert.equal(await workspace.createFromTemplate("document"), null);
    assert.equal(await workspace.createFromQuery("Private quick read failure"), null);
    assert.equal(saves, 0);
    assert.equal(Object.keys(privateStore.read(page).notes).length, 0);
    assert.equal(Object.keys(privateStore.read(page).layout.cards).length, 0);
    assert.equal(workspace.editor.isEditing, false);
    assert.equal(env.notifications.slice(warningsBefore).filter(([level]) => level === "warn").length, 2);
  } finally {
    privateStore.save = save;
    workspace.destroy();
    game.user = gm;
  }
});

test("private menu and quick creation reject invalid stored placement before any workspace save", async () => {
  const owner = makeUser("PrivateInvalidDefault1", { name: "Invalid default" });
  game.user = owner;
  const page = await privateStore.createFor(owner);
  const fake = fakeAppearance({ storedNote: RESOLVED_NOTE });
  const workspace = new PrivateWorkspace({
    resolveNoteCreationAppearance: () => viewerCreationAppearance(fake.api, "note", owner.id)
  });
  workspace.setPage(page);
  const save = privateStore.save;
  const callSave = save.bind(privateStore);
  let saves = 0;
  privateStore.save = async (...args) => { saves += 1; return callSave(...args); };
  const warningsBefore = env.notifications.length;
  try {
    assert.equal(await workspace.createFromTemplate("profile"), null);
    assert.equal(await workspace.createFromQuery("Private quick invalid default"), null);
    assert.equal(saves, 0);
    assert.equal(Object.keys(privateStore.read(page).notes).length, 0);
    assert.equal(Object.keys(privateStore.read(page).layout.cards).length, 0);
    assert.equal(workspace.editor.isEditing, false);
    assert.equal(env.notifications.slice(warningsBefore).filter(([level]) => level === "warn").length, 2);
  } finally {
    privateStore.save = save;
    workspace.destroy();
    game.user = gm;
  }
});

test("createNote stores validated appearance before granting the existing creation lease", async () => {
  game.user = gm;
  game.journalinator = {};
  const appearance = creationEnvelope();
  const createdEvents = [];
  const hookId = Hooks.on("journalinatorNoteCreated", event => createdEvents.push(event));
  let reply;
  try {
    reply = await socket.requestEditReply(createMessage({
      body: "atomic appearance",
      appearance,
      requestEdit: true,
      clientSessionId: "atomic-create-tab"
    }));
    assert.equal(reply.type, "noteCreated");
    const page = containers.shared.pages.get(reply.noteId);
    assert.deepEqual(page.system.appearance, appearance);
    assert.deepEqual(reply.appearance, appearance,
      "the immediate creation reply carries the same canonical data");
    assert.equal(page.system.revision, 0);
    assert.equal(page.system.lastSave, null);
    assert.equal(Object.hasOwn(reply, "lease"), false,
      "direct creation stores appearance atomically and opens editing separately");

    const otherTab = await socket.requestEditReply({
      type: "beginNoteEdit", noteId: reply.noteId, clientSessionId: "other-create-tab"
    });
    assert.equal(otherTab.type, "noteEditGranted");
    const editedTab = await socket.requestEditReply({
      type: "beginNoteEdit", noteId: reply.noteId, clientSessionId: "atomic-create-tab"
    });
    assert.equal(editedTab.type, "noteEditDenied");
    assert.equal(editedTab.reason, "locked",
      "the first editor holds the direct peer lease");
    const events = createdEvents.filter(event => event.noteId === reply.noteId);
    assert.equal(events.length, 1);
    assert.equal(events[0].source, "create");
    assert.equal(events[0].body, "atomic appearance");
    assert.equal(events[0].revision, 0);
    reply = { ...reply, lease: otherTab.lease };
  } finally {
    if (reply?.lease) {
      await socket.requestEditReply({ type: "endNoteEdit", noteId: reply.noteId, lease: reply.lease });
    }
    Hooks.off("journalinatorNoteCreated", hookId);
  }
});

test("invalid appearance and failed creation persistence are rejected, never silently claimed", async () => {
  game.user = gm;
  const before = new Set(containers.shared.pages.keys());
  const invalid = creationEnvelope(RESOLVED_NOTE);
  const rejected = await socket.requestEditReply(createMessage({
    body: "resolved output must not persist", appearance: invalid
  }));
  assert.equal(rejected.type, "noteCreateRejected");
  assert.equal(rejected.reason, "invalid");
  assert.equal(containers.shared.pages.has(rejected.noteId), false);
  assert.deepEqual([...containers.shared.pages.keys()].filter(id => !before.has(id)), [],
    "invalid appearance cannot create an unstyled fallback page");

  const originalCreate = JournalEntryPage.create;
  let failed;
  try {
    JournalEntryPage.create = async (data, options) => {
      if (data.type === NOTE_TYPE && data.system?.body === "appearance storage failure") {
        throw new Error("simulated appearance persistence failure");
      }
      return originalCreate(data, options);
    };
    failed = await quietErrors(() => socket.requestEditReply(createMessage({
      body: "appearance storage failure",
      appearance: creationEnvelope(),
      requestEdit: true
    })));
  } finally {
    JournalEntryPage.create = originalCreate;
  }
  assert.equal(failed.type, "noteCreateRejected");
  assert.equal(failed.reason, "invalid");
  assert.equal(Object.hasOwn(failed, "lease"), false);
});

test("fresh createNote rejects empty, stale and unknown-version appearance while paste keeps copy compatibility", async () => {
  game.user = gm;
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  const outcomes = [];
  for (const [label, appearance] of [
    ["empty object", {}],
    ["stale revision", { ...creationEnvelope(), revision: 3 }],
    ["prior write", { ...creationEnvelope(), lastWrite: { by: gm.id } }],
    ["unknown version", { version: 99, values: { note: RESOLVED_NOTE }, arbitrary: "preserve?" }]
  ]) {
    const body = `strict creation ${label}`;
    const reply = await socket.requestEditReply(createMessage({
      body, appearance, requestEdit: true, clientSessionId: `strict-${label}`
    }));
    const page = [...containers.shared.pages.values()].find(candidate =>
      candidate.type === NOTE_TYPE && candidate.system.body === body);
    outcomes.push({
      label,
      type: reply.type,
      reason: reply.reason,
      page: Boolean(page),
      card: Boolean(page && layout.system.cards[page.id]),
      lease: Boolean(reply.lease || (page && edit.leaseFor(page.id)))
    });
    if (reply.lease && page) {
      await socket.requestEditReply({ type: "endNoteEdit", noteId: page.id, lease: reply.lease });
    }
    if (page) {
      await layout.update({ [`system.cards.-=${page.id}`]: null });
      await page.delete();
    }
  }
  assert.deepEqual(outcomes, [
    { label: "empty object", type: "noteCreateRejected", reason: "invalid", page: false, card: false, lease: false },
    { label: "stale revision", type: "noteCreateRejected", reason: "invalid", page: false, card: false, lease: false },
    { label: "prior write", type: "noteCreateRejected", reason: "invalid", page: false, card: false, lease: false },
    { label: "unknown version", type: "noteCreateRejected", reason: "invalid", page: false, card: false, lease: false }
  ]);

  const { buildClipboardTransfer } = await import("../scripts/private-transfer.mjs");
  const future = {
    version: 99,
    values: { note: RESOLVED_NOTE },
    arbitrary: "copy data remains opaque"
  };
  const sourceReply = await socket.requestEditReply(createMessage({
    body: "unknown-version paste compatibility source", x: 200, y: 200
  }));
  assert.equal(sourceReply.type, "noteCreated");
  const source = containers.shared.pages.get(sourceReply.noteId);
  source.system.appearance = future;
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout
  }, { noteIds: [source.id], freePinIds: [], fromUserId: gm.id });
  const pastedReply = await socket.requestEditReply({
    type: "clipboardPasteShared",
    operationId: "UnknownVersionPaste01",
    transfer,
    placement: { x: 260, y: 260 },
    offset: { x: 0, y: 0 }
  });
  assert.equal(pastedReply.type, "clipboardPasteApplied");
  const pasted = containers.shared.pages.get(pastedReply.noteIds[0]);
  assert.ok(pasted);
  assert.deepEqual(pasted.system.appearance, future);
});

test("JournalApp shared menu and quick creation copy stored defaults once without a lease gap", async () => {
  const applyCalls = [];
  const fake = fakeAppearance({ applyCalls });
  game.journalinator = { appearance: fake.api };
  const { app, host } = await mountApp();
  const leaseEvents = [];
  const beganId = Hooks.on("journalinatorEditStateChanged", (noteId, state) => {
    if (state?.lease) leaseEvents.push(["began", noteId]);
  });
  try {
    const pagesBefore = new Set(containers.shared.pages.keys());
    chooseCreation(host, "document");
    assert.equal(await waitFor(() => host.querySelector(".jn-editing textarea.jn-source-input")), true);
    const menuNote = [...containers.shared.pages.values()].find(page =>
      page.type === NOTE_TYPE && !pagesBefore.has(page.id));
    assert.ok(menuNote);
    assert.equal(menuNote.system.body, "", "direct creation makes the one ordinary note");
    assert.deepEqual(menuNote.system.appearance, creationEnvelope());
    assert.equal(await waitFor(() => directEditOwner(menuNote.id)?.userId === gm.id), true);
    assert.deepEqual(leaseEvents.filter(([, id]) => id === menuNote.id), [["began", menuNote.id]],
      "the creation grant continues directly into the editor");

    fake.setStoredNote(SECOND_STORED_NOTE);
    await app._search.createFromSwitcher("Quick creation default");
    assert.equal(await waitFor(() => [...containers.shared.pages.values()].some(page =>
      page.type === NOTE_TYPE && page.system.body === "# Quick creation default")), true);
    const quickNote = [...containers.shared.pages.values()].find(page =>
      page.type === NOTE_TYPE && page.system.body === "# Quick creation default");
    assert.deepEqual(quickNote.system.appearance, creationEnvelope(SECOND_STORED_NOTE));
    assert.deepEqual(menuNote.system.appearance, creationEnvelope(),
      "changing a later default never restyles the existing note");
    assert.equal(quickNote.system.revision, 0);
    assert.equal(applyCalls.length, 0,
      "creation never performs a post-create appearance mutation");
  } finally {
    Hooks.off("journalinatorEditStateChanged", beganId);
    closeApp(app, host);
    game.journalinator = {};
  }
});

test("Blank and empty-quick creation keep one editor lease and issue no post-create appearance command", async () => {
  const applyCalls = [];
  const fake = fakeAppearance({ applyCalls });
  game.journalinator = { appearance: fake.api };
  const { app, host } = await mountApp();
  const leaseEvents = [];
  const beganId = Hooks.on("journalinatorEditStateChanged", (noteId, state) => {
    if (state?.lease) leaseEvents.push(["began", noteId]);
  });
  const newNotes = before => [...containers.shared.pages.values()].filter(page =>
    page.type === NOTE_TYPE && !before.has(page.id));
  try {
    let before = new Set(containers.shared.pages.keys());
    chooseCreation(host, "blank");
    assert.equal(await waitFor(() => newNotes(before).length === 1
      && host.querySelector(".jn-editing textarea.jn-source-input")), true);
    const blank = newNotes(before)[0];
    assert.deepEqual(blank.system.appearance, creationEnvelope());
    assert.equal(await waitFor(() => directEditOwner(blank.id)?.userId === gm.id), true);
    assert.deepEqual(leaseEvents.filter(([, id]) => id === blank.id), [["began", blank.id]],
      "Blank acquires only the editor lease; no default-write lease precedes it");
    assert.equal(applyCalls.length, 0);

    before = new Set(containers.shared.pages.keys());
    await app._search.createFromSwitcher("");
    assert.equal(await waitFor(() => newNotes(before).length === 1
      && host.querySelector(".jn-editing textarea.jn-source-input")), true);
    const emptyQuick = newNotes(before)[0];
    assert.deepEqual(emptyQuick.system.appearance, creationEnvelope());
    assert.equal(await waitFor(() => directEditOwner(emptyQuick.id)?.userId === gm.id), true);
    assert.deepEqual(leaseEvents.filter(([, id]) => id === emptyQuick.id), [["began", emptyQuick.id]],
      "empty quick creation has no release/reacquire or helper-write lease");
    assert.equal(applyCalls.length, 0,
      "neither Blank path sends a post-create appearance command");
  } finally {
    Hooks.off("journalinatorEditStateChanged", beganId);
    closeApp(app, host);
    game.journalinator = {};
  }
});

test("JournalApp private fresh-note menu and quick creation mirror stored defaults", async () => {
  game.user = gm;
  const page = await privateStore.createFor(gm);
  const applyCalls = [];
  const fake = fakeAppearance({ applyCalls });
  game.journalinator = { appearance: fake.api };
  const { app, host, redraw } = await mountApp();
  try {
    host.querySelector('.jn-view-option[data-view="private"]').click();
    await redraw();
    chooseCreation(host, "profile", { private: true });
    assert.equal(await waitFor(() => host.querySelector(".jn-editing textarea.jn-source-input")), true);

    let notes = Object.values(privateStore.read(page).notes);
    assert.equal(notes.length, 1);
    assert.deepEqual(notes[0].appearance, creationEnvelope());
    const firstId = notes[0].id;

    fake.setStoredNote(SECOND_STORED_NOTE);
    await app._search.createFromSwitcher("Private quick default");
    assert.equal(await waitFor(() => Object.keys(privateStore.read(page).notes).length === 2), true);
    notes = Object.values(privateStore.read(page).notes);
    const quick = notes.find(note => note.body === "# Private quick default");
    assert.ok(quick);
    assert.deepEqual(quick.appearance, creationEnvelope(SECOND_STORED_NOTE));
    assert.deepEqual(privateStore.read(page).notes[firstId].appearance, creationEnvelope());
    for (const note of notes) {
      assert.equal(note.revision, 0);
      assert.equal(note.lastSave, null);
      assert.equal(privateStore.listHistory(page, note.id).length, 0,
        "creation appearance does not create body history");
    }
    assert.equal(applyCalls.length, 0,
      "private defaults are part of the original normalized workspace save");
  } finally {
    closeApp(app, host);
    game.journalinator = {};
  }
});

test("private copy/paste preserves copied appearance instead of applying fresh-note defaults", async () => {
  const owner = makeUser("PrivateCopyOwner0001", { name: "Copy owner" });
  game.user = owner;
  const page = await privateStore.createFor(owner);
  const workspace = new PrivateWorkspace({
    resolveNoteCreationAppearance: () => creationEnvelope(SECOND_STORED_NOTE)
  });
  workspace.setPage(page);
  const slot = document.createElement("div");
  slot.style.width = "900px";
  slot.style.height = "700px";
  document.body.append(slot);
  workspace.renderInto(slot);
  const nativeClipboard = nativeClipboardForWorkspace(workspace);
  try {
    const { note, card } = makeNoteOnTestBoard(privateStore, {
      body: "Copied private note",
      layout: "plain",
      skin: { ...SKIN },
      creationTypeId: "profile",
      appearance: creationEnvelope(),
      x: 0,
      y: 0
    });
    workspace.workspace.layout.subBoards = structuredClone(TEST_SUB_BOARDS);
    workspace.workspace.notes[note.id] = note;
    workspace.workspace.layout.cards[note.id] = card;
    await privateStore.save(page, workspace.workspace, privateStore.flags(page).rev);
    workspace.reloadWorkspace();
    workspace.canvas.selection.setSelection([note.id], note.id, [], [], []);

    const copied = nativeClipboard.controller.prepareSelection();
    assert.equal(copied.ok, true, "native clipboard captures the selected private note");
    const state = clipboardService.current;
    assert.ok(state?.transfer, "clipboard service holds the native graph transfer");
    assert.deepEqual(state.transfer.notes[0].note.appearance, creationEnvelope(),
      "native transfer carries the copied appearance");
    const pasted = await nativeClipboard.controller.pasteState(
      state, nativeClipboard.host, workspace.canvas
    );
    assert.equal(pasted.ok, true);
    assert.equal(pasted.noteIds.length, 1);
    const copiedNote = privateStore.read(page).notes[pasted.noteIds[0]];
    assert.deepEqual(copiedNote.appearance, creationEnvelope());
    assert.notDeepEqual(copiedNote.appearance, creationEnvelope(SECOND_STORED_NOTE));
    assert.equal(copiedNote.creationTypeId, "profile",
      "private copy/paste preserves creation provenance");
    assert.deepEqual(privateStore.read(page).notes[note.id].appearance, creationEnvelope());
  } finally {
    nativeClipboard.cleanup();
    workspace.destroy();
    slot.remove();
    game.user = gm;
  }
});

test("shared create stores and replies validated creation provenance outside appearance", async () => {
  game.user = gm;
  game.journalinator = {};
  const appearance = creationEnvelope();
  const createdEvents = [];
  const hookId = Hooks.on("journalinatorNoteCreated", event => createdEvents.push(event));
  let reply;
  try {
    reply = await socket.requestEditReply(createMessage({
      body: "provenance shared create",
      appearance,
      creationTypeId: "document",
      requestEdit: true,
      clientSessionId: "provenance-create-tab"
    }));
    assert.equal(reply.type, "noteCreated");
    assert.equal(reply.creationTypeId, "document");
    const page = containers.shared.pages.get(reply.noteId);
    assert.equal(page.system.creationTypeId, "document");
    assert.deepEqual(page.system.appearance, appearance);
    assert.equal(Object.hasOwn(page.system.appearance, "creationTypeId"), false,
      "provenance is note metadata, never part of the appearance envelope");
    const event = createdEvents.find(entry => entry.noteId === reply.noteId);
    assert.ok(event, "creation still fires the existing activity hook");
    assert.equal(event.creationTypeId, "document");
    assert.equal(Object.hasOwn(reply, "lease"), false);
    const grant = await socket.requestEditReply({
      type: "beginNoteEdit", noteId: reply.noteId, clientSessionId: "provenance-create-tab"
    });
    assert.equal(grant.type, "noteEditGranted");
    assert.equal(grant.lease.userId, gm.id,
      "provenance does not affect the direct editor lease");
    reply = { ...reply, lease: grant.lease };
  } finally {
    if (reply?.lease) {
      await socket.requestEditReply({ type: "endNoteEdit", noteId: reply.noteId, lease: reply.lease });
    }
    Hooks.off("journalinatorNoteCreated", hookId);
  }
});

test("invalid creation provenance is dropped without rejecting the note", async () => {
  game.user = gm;
  game.journalinator = {};
  for (const [index, value] of ["Document", "bad id", "x".repeat(81), 42, "", null].entries()) {
    const body = `invalid provenance ${index}`;
    const reply = await socket.requestEditReply(createMessage({ body, creationTypeId: value }));
    assert.equal(reply.type, "noteCreated", `${JSON.stringify(value)} must not reject the note`);
    assert.equal(Object.hasOwn(reply, "creationTypeId"), false);
    const page = containers.shared.pages.get(reply.noteId);
    assert.equal(Object.hasOwn(page.system, "creationTypeId"), false);
  }
});

test("private menu creation records provenance and preserves appearance", async () => {
  const owner = makeUser("PrivateProvenance001", { name: "Provenance owner" });
  game.user = owner;
  const page = await privateStore.createFor(owner);
  const workspace = new PrivateWorkspace({
    resolveNoteCreationAppearance: () => creationEnvelope()
  });
  workspace.setPage(page);
  try {
    const id = await workspace.createFromTemplate("document");
    assert.ok(id);
    const note = privateStore.read(page).notes[id];
    assert.equal(note.creationTypeId, "document");
    assert.deepEqual(note.appearance, creationEnvelope());
    assert.equal(note.revision, 0);
    assert.equal(note.lastSave, null);
    assert.equal(privateStore.noteView(page, note).system.creationTypeId, "document",
      "the private note view exposes provenance outside its appearance payload");

    const invalid = makeNoteOnTestBoard(privateStore, { body: "uppercase provenance", creationTypeId: "Document" });
    assert.equal(Object.hasOwn(invalid.note, "creationTypeId"), false);
    const valid = makeNoteOnTestBoard(privateStore, { body: "valid provenance", creationTypeId: "profile" });
    assert.equal(valid.note.creationTypeId, "profile");
    const absent = makeNoteOnTestBoard(privateStore, { body: "no provenance" });
    assert.equal(Object.hasOwn(absent.note, "creationTypeId"), false);
  } finally {
    workspace.destroy();
    game.user = gm;
  }
});

test("shared copy/paste carries template metadata and provenance through the native transfer", async () => {
  game.user = gm;
  game.journalinator = {};
  const { buildClipboardTransfer } = await import("../scripts/private-transfer.mjs");
  const layout = containers.shared.pages.get(containers.ids.layoutPage);
  const provenanceSource = await socket.requestEditReply(createMessage({
    body: "# Clipboard provenance", layout: "plain",
    template: { id: "document", slots: { title: true } },
    creationTypeId: "document", x: 200, y: 200
  }));
  assert.equal(provenanceSource.type, "noteCreated");
  assert.equal(containers.shared.pages.get(provenanceSource.noteId).system.creationTypeId, "document");
  const provenanceTransfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout
  }, { noteIds: [provenanceSource.noteId], freePinIds: [], fromUserId: gm.id });
  assert.equal(provenanceTransfer.notes[0].note.creationTypeId, "document");
  assert.equal(provenanceTransfer.notes[0].note.template.id, "document",
    "native transfer carries template metadata");
  const pasted = await socket.requestEditReply({
    type: "clipboardPasteShared", operationId: "ClipboardProv0001",
    transfer: provenanceTransfer, placement: { x: 500, y: 200 }, offset: { x: 0, y: 0 }
  });
  assert.equal(pasted.type, "clipboardPasteApplied");
  const pastedPage = containers.shared.pages.get(pasted.noteIds[0]);
  assert.equal(pastedPage.system.creationTypeId, "document");

  const fallbackSource = await socket.requestEditReply(createMessage({
    body: "# No provenance paste", layout: "plain", template: { id: "profile" }, x: 200, y: 260
  }));
  assert.equal(fallbackSource.type, "noteCreated");
  const plainTransfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout
  }, { noteIds: [fallbackSource.noteId], freePinIds: [], fromUserId: gm.id });
  assert.equal(plainTransfer.notes[0].note.template.id, "profile",
    "native transfer preserves template metadata without stored provenance");
  assert.equal(Object.hasOwn(plainTransfer.notes[0].note, "creationTypeId"), false,
    "the native transfer never invents creation provenance");
  const plainPasted = await socket.requestEditReply({
    type: "clipboardPasteShared", operationId: "ClipboardPlain0001",
    transfer: plainTransfer, placement: { x: 500, y: 260 }, offset: { x: 0, y: 0 }
  });
  assert.equal(plainPasted.type, "clipboardPasteApplied");
  const plain = containers.shared.pages.get(plainPasted.noteIds[0]);
  assert.equal(Object.hasOwn(plain.system, "creationTypeId"), false);
});
