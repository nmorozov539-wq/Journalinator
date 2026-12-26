import { makeNoteOnTestBoard, TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { test } from "node:test";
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

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const owner = makeUser("PrivateOwner00001", { name: "Owner" });
const other = makeUser("PrivateOther00001", { name: "Other" });
const env = installFoundry({ user: owner, users: [owner, other] });
const containers = await makeContainers(env);
foundry.utils.cleanHTML = html => html;
const STRINGS = {
  "JN.Editor.Title": "Title",
  "JN.Editor.Divider": "Divider",
  "JN.Editor.Portrait": "Portrait",
  "JN.Editor.Layout": "Layout",
  "JN.Editor.Appearance": "Appearance",
  "JN.Editor.Done": "Done",
  "JN.Selection.Edit": "Edit",
  "JN.Selection.AddImage": "Add image",
  "JN.Stamp.Add": "Place a stamp",
  "JN.Selection.Size": "Size",
  "JN.Selection.Layout": "Layout",
  "JN.Selection.Appearance": "Appearance",
  "JN.Selection.Auto": "Auto",
  "JN.Selection.More": "More",
  "JN.Selection.History": "History",
  "JN.Transfer.SendTo": "Send to…",
  "JN.Selection.Copy": "Copy",
  "JN.NoteControls.Auto": "Auto",
  "JN.NoteControls.AutoOn": "Auto rendering on",
  "JN.NoteControls.AutoOff": "Auto rendering off",
  "JN.NoteControls.AutoMixed": "Auto (mixed)",
  "JN.NoteControls.Material": "Material",
  "JN.NoteControls.Text": "Text",
  "JN.NoteControls.Effects": "Effects",
  "JN.NoteControls.AddImage": "Add image",
  "JN.NoteControls.Stamp": "Stamp",
  "JN.NoteControls.History": "History",
  "JN.NoteControls.Delete": "Delete",
  "JN.NoteControls.SavePreset": "Save as preset",
  "JN.NoteControls.NoStoredAppearance": "This note has no saved appearance to copy.",
  "JN.NoteControls.SingleNote": "Select one note.",
  "JN.NoteControls.AppearanceUnavailable": "Appearance is unavailable.",
  "JN.NoteAppearance.Mixed": "Mixed",
  "JN.NoteAppearance.Unavailable": "Unavailable",
  "JN.Common.Delete": "Delete",
  "JN.History.Title": "Note history",
  "JN.Search.EmptyNote": "Empty note",
  "JN.Search.ImageNote": "Image note"
};
const localize = game.i18n.localize;
game.i18n.localize = (key, data) => {
  const value = STRINGS[key] ?? localize(key, data);
  return data ? String(value).replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? "")) : value;
};
const dialogs = [];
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
      wait: async options => { dialogs.push(options); return null; }
    }
  }
};

const { privateStore } = await import("../scripts/store/private-store.mjs");
const { deskBindingIdentity } = await import("../scripts/store/desk-binding.mjs");
const { findPrivateCoordinator, PrivateEditCoordinator } = await import("../scripts/private/private-session.mjs");
const persistence = await import("../scripts/app/private-workspace/persistence.mjs");
const { readCameraMemory, resetCameraMemory } = await import("../scripts/app/camera-memory.mjs");
const { t } = await import("../scripts/i18n.mjs");
const { cardPinOrigin, originFromBox, mainPinWorld } = await import("../scripts/sizing/geometry.mjs");
const { containsCorkPoint } = await import("../scripts/visual-boards.mjs");
const { noteSearchLabel } = await import("../scripts/app/note-search.mjs");
const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");
const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
const { clipboardService } = await import("../scripts/clipboard-service.mjs");
const { createClipboardController } = await import("../scripts/app/journal-app/clipboard.mjs");

let userSequence = 0;
const users = new Map([[owner.id, owner], [other.id, other]]);
const baseGet = game.users.get;
game.users.get = id => users.get(id) ?? baseGet(id);
function freshUser() {
  userSequence += 1;
  const user = makeUser(`PrivateUiUser${String(userSequence).padStart(6, "0")}`, { name: `User ${userSequence}` });
  users.set(user.id, user);
  return user;
}

async function mountWorkspace(page, options = {}) {
  const workspace = new PrivateWorkspace(options);
  workspace.setPage(page);
  const slot = document.createElement("div");
  slot.className = "private-test-slot";
  slot.style.width = "900px";
  slot.style.height = "700px";
  document.body.append(slot);
  workspace.renderInto(slot);
  return { workspace, slot };
}

async function discard(workspace, slot) {
  await workspace.editor.close().catch(() => {});
  workspace.destroy();
  slot.remove();
}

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

function stubCanvasRect(canvas, width = 900, height = 700) {
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0
  });
}

function addNote(workspace, body, { layout = "plain", template = null, x = 20, y = 20 } = {}) {
  workspace.workspace.layout.subBoards = structuredClone(TEST_SUB_BOARDS);
  const { note, card } = makeNoteOnTestBoard(privateStore, {
    body, layout, template, x, y,
    cards: workspace.layout().cards,
    notes: workspace.workspace.notes
  });
  workspace.workspace.notes[note.id] = note;
  workspace.workspace.layout.cards[note.id] = card;
  return { note, card };
}

async function persist(workspace, page) {
  return privateStore.save(page, workspace.workspace, privateStore.flags(page).rev);
}

async function createPageFor(user) {
  // Client-originated workspace writes recheck the ambient user against the page owner.
  // These tests intentionally create a fresh owner per scenario; make that owner current.
  game.user = user;
  return privateStore.createFor(user);
}

async function mountJournalApp() {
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

function renderDialog(dialog) {
  const element = document.createElement("div");
  element.innerHTML = dialog.content;
  document.body.append(element);
  dialog.render(null, { element, close() {} });
  return element;
}

function click(element, { dbl = false } = {}) {
  const type = dbl ? "dblclick" : "pointerdown";
  element.dispatchEvent(new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: 20, clientY: 20, button: 0
  }));
  if (!dbl) {
    element.dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, clientX: 20, clientY: 20, button: 0
    }));
  }
}

async function waitFor(check, timeout = 1500) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return false;
}

test("private cards use the shared v2 card view with derived labels and Plain/Profile layout", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const plain = addNote(workspace, "# Field notes\n\nVisible body");
    const profile = addNote(workspace, "# Portrait\n\n![face](worlds/face.webp)\n\n## Caption\n\nText", {
      layout: "profile", x: 420
    });
    await persist(workspace, page);
    workspace.reloadWorkspace();

    const plainEl = workspace.canvas.cardEls.get(plain.note.id);
    const profileEl = workspace.canvas.cardEls.get(profile.note.id);
    assert.match(plainEl.className, /\bjn-card-plain\b/);
    assert.match(profileEl.className, /\bjn-card-profile\b/);
    assert.match(plainEl.querySelector(".jn-note-body").textContent, /Field notes/);
    assert.match(profileEl.querySelector(".jn-note-body").textContent, /Caption/);
    assert.equal(workspace.getNote(plain.note.id).name, "Field notes");
    assert.equal(workspace.getNote(profile.note.id).name, "Portrait");

    const system = workspace.getNote(plain.note.id).system;
    for (const removed of ["label", "kind", "style", "location", "secret", "presentation", "blocks"]) {
      assert.equal(Object.hasOwn(system, removed), false, `v2 view has no ${removed}`);
    }
    assert.equal(plainEl.querySelector(".journalinator-label"), null);
    assert.equal(plainEl.querySelector(".jn-private-delete"), null);
  } finally {
    await discard(workspace, slot);
  }
});

test("+ Note and empty double-click create one ordinary note directly without a stock menu", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const point = { x: 200, y: 200 };
    const menu = workspace.openCreationMenuAt(point);
    assert.equal(menu, null);
    assert.equal(document.querySelector(".jn-creation-menu"), null,
      "no stock Blank/Document/Profile menu is mounted");

    const opened = await waitFor(() => workspace.editor.isEditing);
    assert.equal(opened, true);
    const notes = workspace.notes();
    assert.equal(notes.length, 1);
    assert.equal(notes[0].system.body, "");
    assert.equal(notes[0].system.layout, "plain");
    assert.equal(notes[0].system.skin.paper, "amber");
    assert.equal(notes[0].system.template ?? null, null);

    const textarea = workspace.editor.editor.root.querySelector("textarea.jn-source-input");
    assert.equal(textarea.value, "");
    assert.equal(textarea.selectionStart, 0);
    assert.equal(document.activeElement, textarea);

    assert.equal(workspace.editor.editor.root.querySelector(".jn-editor-toolbar"), null);
    assert.equal(workspace.editor.editor.root.querySelector(".jn-editor-add-title"), null);
    assert.equal(workspace.editor.editor.root.querySelector('[data-action="done"]'), null);
    assert.equal(workspace.editor.editor.root.querySelector('[data-action="layout"]'), null);

    await workspace.editor.close();
    // Place the double-click beyond the created card so it lands on empty canvas.
    const box = workspace.canvas.cardBox(notes[0].id ?? notes[0]._id);
    const rect = workspace.canvas.root.getBoundingClientRect();
    const view = workspace.canvas.view;
    workspace.canvas.root.dispatchEvent(new MouseEvent("dblclick", {
      bubbles: true, cancelable: true, button: 0,
      clientX: rect.left + view.x + (box.x + Math.hypot(box.w, box.h) + 100) * view.k,
      clientY: rect.top + view.y + box.y * view.k
    }));
    assert.equal(document.querySelector(".jn-creation-menu"), null,
      "an empty-board double-click creates directly");
    assert.equal(await waitFor(() => workspace.notes().length === 2), true);
    assert.equal(await waitFor(() => workspace.editor.isEditing), true,
      "ordinary creation opens the in-place editor immediately");
    assert.equal(workspace.getSelectedNoteIds().length, 1);
    assert.equal(workspace.notes().filter(note => note.system.body === "").length, 2);
    assert.equal(workspace.notes().at(-1).system.skin.paper, "amber");
    const blankTextarea = workspace.editor.editor.root.querySelector("textarea.jn-source-input");
    assert.equal(blankTextarea.value, "");
    assert.equal(blankTextarea.selectionStart, 0);
    assert.equal(document.activeElement, blankTextarea);
  } finally {
    await discard(workspace, slot);
  }
});

test("private context creation keeps the clicked board when its final pin lands elsewhere", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const data = privateStore.read(page);
    data.layout.subBoards.second = { x: 1200, y: 0, width: 1200, height: 900,
      name: "Second", createdBy: user.id };
    await privateStore.save(page, data, privateStore.flags(page).rev);
    workspace.reloadWorkspace();
    const menu = workspace.openCreationMenuAt({ x: 1150, y: 200 });
    assert.equal(menu, null);
    await persistence.waitForWrites(workspace);
    assert.equal(Object.keys(privateStore.read(page).notes).length, 0);
  } finally {
    await discard(workspace, slot);
  }
});

test("quick creation makes a real heading, allows duplicates and keeps empty input Blank", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const position = { x: 10, y: 10 };
    await workspace.createFromQuery("Same title", position);
    assert.equal(workspace.editor.isEditing, true, "a titled quick create opens its editor");
    await workspace.createFromQuery("Same title", { x: 200, y: 10 });
    await workspace.createFromQuery("", { x: 400, y: 10 });
    assert.equal(workspace.editor.isEditing, true, "an empty quick create opens Blank in place");
    const notes = workspace.notes();
    assert.equal(notes.length, 3);
    assert.deepEqual(notes.map(note => note.system.body).sort(), ["", "# Same title", "# Same title"].sort());
    assert.deepEqual(notes.map(note => noteSearchLabel(note)).sort(), [
      "Empty note", "Same title", "Same title"
    ].sort());
    for (const note of notes) {
      if (note.system.body === "# Same title") assert.equal(note.system.layout, "plain");
    }
    const textarea = workspace.editor.editor.root.querySelector("textarea.jn-source-input");
    assert.equal(textarea.value, "", "the last created note is the empty Blank now being edited");
    assert.equal(document.activeElement, textarea);
  } finally {
    await discard(workspace, slot);
  }
});

test("a failed creation save leaves no orphan note or card", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  const save = privateStore.save.bind(privateStore);
  try {
    privateStore.save = async () => { throw new Error("simulated save failure"); };
    const created = await workspace.createFromTemplate("document", { x: 30, y: 30 });
    assert.equal(created, null);
    assert.equal(workspace.notes().length, 0);
    assert.equal(Object.keys(workspace.workspace.layout.cards).length, 0);
    assert.equal(workspace.editor.isEditing, false);
  } finally {
    privateStore.save = save;
    await discard(workspace, slot);
  }
});

test("the shared editor mounts on the private card, autosaves through the local transport and never uses socket", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const { note } = addNote(workspace, "# Draft\n\nStart");
    await persist(workspace, page);
    workspace.reloadWorkspace();
    const historyBefore = structuredClone(containers.history.pages.get(containers.ids.historyPage).system);
    const activityBefore = structuredClone(containers.shared.pages.get(containers.ids.activityPage).system);

    const result = await workspace.beginEditing(note.id);
    assert.equal(result.ok, true);
    const card = workspace.canvas.cardEls.get(note.id);
    assert.equal(card.classList.contains("jn-editing"), true);
    assert.ok(card.querySelector("textarea.jn-source-input"));
    assert.equal(workspace.canvas.editingNoteId, note.id);

    const textarea = card.querySelector("textarea.jn-source-input");
    textarea.value = "# Draft\n\nSaved privately";
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "y" }));
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(env.socketLog.length, 0, "preview/autosave never emits a socket message");

    const saved = await waitFor(() => {
      const current = privateStore.read(privateStore.findActive(user.id)).notes[note.id];
      return current.body === "# Draft\n\nSaved privately";
    });
    assert.equal(saved, true);
    assert.equal(env.socketLog.length, 0, "no shared socket traffic after autosave");
    assert.deepEqual(containers.history.pages.get(containers.ids.historyPage).system, historyBefore);
    assert.deepEqual(containers.shared.pages.get(containers.ids.activityPage).system, activityBefore);

    await workspace.editor.close();
    assert.equal(workspace.editor.isEditing, false);
    assert.equal(card.classList.contains("jn-editing"), false);
  } finally {
    await discard(workspace, slot);
  }
});

test("private layout/appearance and Auto use short local leases and v2 sizing", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const { note, card } = addNote(workspace, "# Style\n\nBody");
    await persist(workspace, page);
    workspace.reloadWorkspace();

    assert.equal(await workspace.applyAppearance([note.id], {
      layout: "profile", paper: "parchment", font: "serif", torn: true
    }), true);
    let stored = privateStore.read(privateStore.findActive(user.id)).notes[note.id];
    assert.equal(stored.layout, "profile");
    assert.equal(stored.skin.paper, "parchment");
    assert.equal(stored.skin.font, "serif");
    assert.equal(stored.skin.torn, true);
    assert.equal(stored.revision, 0, "appearance never changes the body revision");

    const before = { x: card.x, y: card.y };
    assert.equal(await workspace.resizeCard(note.id, 340, 260), true);
    let savedCard = privateStore.read(privateStore.findActive(user.id)).layout.cards[note.id];
    assert.deepEqual(savedCard.sizing, { mode: "manual", width: 340, minHeight: 260 });
    assert.equal(savedCard.x, before.x);
    assert.equal(savedCard.y, before.y);
    assert.equal(savedCard.sizing.width > 160, true);

    const originBefore = savedCard.autoSizeOrigin;
    assert.ok(originBefore && Number.isFinite(originBefore.x) && Number.isFinite(originBefore.y));
    assert.equal(await workspace.autoSizeNotes([note.id]), true);
    savedCard = privateStore.read(privateStore.findActive(user.id)).layout.cards[note.id];
    assert.deepEqual(savedCard.sizing, { mode: "auto", width: null, minHeight: null });
    assert.deepEqual(savedCard.autoSizeOrigin, originBefore, "Auto keeps the stable pin origin");

    const rendered = workspace.canvas.cardBox(note.id);
    assert.deepEqual(mainPinWorld(savedCard, rendered),
      { x: savedCard.autoSizeOrigin.x, y: savedCard.autoSizeOrigin.y });
  } finally {
    await discard(workspace, slot);
  }
});

test("private selection uses the direct shared right-side controls and History opens the shared dialog", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const { note } = addNote(workspace, "# Selected\n\nBody");
    await persist(workspace, page);
    workspace.reloadWorkspace();

    click(workspace.canvas.cardEls.get(note.id));
    const bar = workspace.canvas.root.querySelector(".jn-note-controls");
    assert.equal(bar.hidden, false);
    const order = [...bar.querySelectorAll(
      ":scope > .jn-note-control, :scope > .jn-note-control-wrap > .jn-note-control"
    )].map(button => button.querySelector(".jn-note-control-label").textContent);
    assert.deepEqual(order, [
      "Text", "Layer", "Stamp", "Send to…", "History", "Delete"
    ]);
    for (const removed of ["auto", "type", "edit", "appearance", "more", "copy", "layout", "material", "effects", "preset"]) {
      assert.equal(bar.querySelector(`[data-action="${removed}"]`), null, `${removed} is not in the column`);
    }
    assert.equal(bar.querySelector(".jn-lock-badge"), null, "private selection has no shared lock badge");

    bar.querySelector('[data-action="history"]').click();
    assert.ok(document.querySelector(".jn-history-dialog"));
    assert.equal(document.querySelector(".jn-history-dialog").textContent.includes("Note history"), true);
    document.querySelector(".jn-history-dialog .jn-history-close").click();
  } finally {
    await discard(workspace, slot);
  }
});

test("private trash uses derived labels/excerpts and never internal page or note names", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    addNote(workspace, "Visible body only");
    const empty = addNote(workspace, "", { x: 300 });
    workspace.workspace.layout.subBoards = structuredClone(TEST_SUB_BOARDS);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([empty.note.id]);
    dialogs.length = 0;
    await workspace.openTrash();
    const dialog = dialogs.at(-1);
    const element = document.createElement("div");
    element.innerHTML = dialog.content;
    document.body.append(element);
    dialog.render(null, { element, close() {} });
    assert.match(element.textContent, /Empty note/, "derived empty label, not the note id");
    assert.match(element.textContent, /Deleted by you/);
    assert.equal(element.textContent.includes(page.name), false);
    assert.equal(element.querySelector(".jn-trash-title").textContent, "Empty note");
    assert.equal(element.textContent.includes(empty.note.id), false);
    element.remove();

    await workspace.restoreTrash(workspace.workspace.trash[0].undoId);
    assert.ok(workspace.workspace.notes[empty.note.id]);
  } finally {
    await discard(workspace, slot);
  }
});

test("A7: private camera+ appends an image outside editing through the local lease path", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  let picks = 0;
  const { workspace, slot } = await mountWorkspace(page, {
    pickTokenArt: async () => { picks += 1; return "worlds/w/added.webp"; }
  });
  try {
    const { note } = addNote(workspace, "# Selected\n\nBody");
    await persist(workspace, page);
    workspace.reloadWorkspace();

    assert.equal(await workspace.addImageNote([note.id]), true);
    assert.equal(picks, 1, "the camera uses the injected token picker directly");
    assert.equal(document.querySelector(".jn-image-dialog"), null,
      "no intermediate URL/alt form is shown");

    const stored = privateStore.read(page).notes[note.id];
    assert.equal(stored.body, "# Selected\n\nBody\n\n![](worlds/w/added.webp)");
    assert.equal(stored.body.includes("blob:"), false);
    assert.equal(stored.revision, 1);
    workspace.canvas.root.querySelector(".jn-note-controls");
  } finally {
    await discard(workspace, slot);
  }
});

test("A7: repeated Camera+ clicks share one picker and insert one image", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  let picks = 0;
  let release;
  const picked = new Promise(resolve => { release = resolve; });
  const { workspace, slot } = await mountWorkspace(page, {
    pickTokenArt: () => { picks += 1; return picked; }
  });
  try {
    const { note } = addNote(workspace, "# Repeated\n\nBody");
    await persist(workspace, page);
    workspace.reloadWorkspace();

    const first = workspace.addImageNote([note.id]);
    const second = workspace.addImageNote([note.id]);
    assert.strictEqual(second, first, "a second click joins the pending image action");
    assert.equal(picks, 1, "the token picker opens only once");
    release("worlds/w/once.webp");
    assert.equal(await first, true);
    const stored = privateStore.read(page).notes[note.id];
    assert.equal(stored.body, "# Repeated\n\nBody\n\n![](worlds/w/once.webp)");
    assert.equal((stored.body.match(/!\[\]\(worlds\/w\/once\.webp\)/g) ?? []).length, 1,
      "the picked image is inserted only once");
  } finally {
    release?.(null);
    await discard(workspace, slot);
  }
});

test("A7: a denied private image write warns and leaves the stored body intact", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page, {
    pickTokenArt: async () => "worlds/w/denied.webp"
  });
  const originalSave = privateStore.save.bind(privateStore);
  try {
    const { note } = addNote(workspace, "# Denied\n\nBody");
    await persist(workspace, page);
    workspace.reloadWorkspace();
    const before = privateStore.read(page).notes[note.id].body;

    privateStore.save = async () => { throw new Error("permission denied"); };
    assert.equal(await workspace.addImageNote([note.id]), false);
    assert.equal(privateStore.read(page).notes[note.id].body, before);
    assert.equal(document.querySelector(".jn-image-dialog"), null);
  } finally {
    privateStore.save = originalSave;
    await discard(workspace, slot);
  }
});

test("A7: cancelling the private token picker writes nothing and opens no form", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page, {
    pickTokenArt: async () => null
  });
  try {
    const { note } = addNote(workspace, "# Cancel\n\nBody");
    await persist(workspace, page);
    workspace.reloadWorkspace();
    const before = privateStore.read(page).notes[note.id].body;

    assert.equal(await workspace.addImageNote([note.id]), false);
    assert.equal(document.querySelector(".jn-image-dialog"), null);
    assert.equal(privateStore.read(page).notes[note.id].body, before);
  } finally {
    await discard(workspace, slot);
  }
});

test("A7/R25: private camera revalidates the fresh grant body after the async picker", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  let release;
  const picked = new Promise(resolve => { release = resolve; });
  const { workspace, slot } = await mountWorkspace(page, {
    pickTokenArt: () => picked
  });
  try {
    const { note } = addNote(workspace, "# Selected\n\nOld");
    await persist(workspace, page);
    workspace.reloadWorkspace();

    const pending = workspace.addImageNote([note.id]);
    const current = privateStore.findById(page.id);
    const status = privateStore.inspectWorkspace(current);
    assert.equal(status.ok, true);
    const next = status.workspace;
    next.notes[note.id].body = "# Selected\n\nNewer";
    await privateStore.save(current, next, status.rev);

    release("worlds/w/fresh.webp");
    assert.equal(await pending, true);
    assert.equal(privateStore.read(page).notes[note.id].body,
      "# Selected\n\nNewer\n\n![](worlds/w/fresh.webp)",
      "the post-picker grant body is used instead of a pre-picker snapshot");
  } finally {
    release?.(null);
    await discard(workspace, slot);
  }
});

test("A7/R25: a rejecting private token picker writes nothing", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page, {
    pickTokenArt: async () => { throw new Error("unsupported"); }
  });
  try {
    const { note } = addNote(workspace, "# Reject\n\nBody");
    await persist(workspace, page);
    workspace.reloadWorkspace();
    const before = privateStore.read(page).notes[note.id].body;
    assert.equal(await workspace.addImageNote([note.id]), false);
    assert.equal(privateStore.read(page).notes[note.id].body, before);
  } finally {
    await discard(workspace, slot);
  }
});

test("A2/A5: private placeholder click opens that slot for replacement, not the click point", async () => {
  const { PROFILE_SEED } = await import("../scripts/templates.mjs");
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const { note } = addNote(workspace, PROFILE_SEED, {
      layout: "profile",
      template: { id: "profile", slots: { title: true, image: true, annotation: true } }
    });
    await persist(workspace, page);
    workspace.reloadWorkspace();

    const card = workspace.canvas.cardEls.get(note.id);
    const annotation = card.querySelector('[data-jn-placeholder="annotation"]');
    assert.ok(annotation);
    annotation.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, clientX: 120, clientY: 30, button: 0
    }));
    annotation.dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, clientX: 120, clientY: 30, button: 0
    }));
    annotation.dispatchEvent(new MouseEvent("click", {
      bubbles: true, cancelable: true, clientX: 120, clientY: 30, button: 0
    }));

    assert.equal(await waitFor(() => workspace.editor.isEditing), true);
    const textarea = workspace.editor.editor.root.querySelector("textarea.jn-source-input");
    assert.equal(
      await waitFor(() => textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)
        === "Your cool annotation"),
      true,
      "the annotation placeholder text, not the clicked caret, is selected"
    );
  } finally {
    await discard(workspace, slot);
  }
});

test("the view switch shows the real private desk name and escapes long names", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const longName = "The Extraordinarily Long <Suspicious> & Damp Notebook of Questionable Decisions";
  await privateStore.rename(page, longName);
  const { app, host } = await mountJournalApp();
  try {
    assert.equal(host.querySelector(".jn-view-label").textContent, "Main");
    const privateOption = host.querySelector('.jn-view-option[data-view="private"]');
    assert.equal(privateOption.textContent, longName,
      "the picker exposes the real desk name even while viewing Main");
    assert.equal(privateOption.querySelector("Suspicious"), null, "desk names are escaped");
    host.querySelector(".jn-view-switch").click();
    privateOption.click();
    assert.equal(await waitFor(() => app._currentView() === "private"), true);
    assert.equal(await waitFor(() => host.querySelector(".jn-view-label")?.textContent === longName), true,
      "the private view switch shows the actual desk name");
    const label = host.querySelector(".jn-view-label");
    assert.equal(label.querySelector("Suspicious"), null);
    assert.match(label.innerHTML, /&lt;Suspicious&gt;/);
    const summary = host.querySelector(".jn-view-switch");
    assert.match(summary.getAttribute("aria-label") ?? "", /The Extraordinarily Long <Suspicious>/,
      "the full longer name remains available as the accessible tooltip");
  } finally {
    app._onClose();
    host.remove();
    game.user = owner;
  }
});

test("the view picker offers Rename for an owned workspace and Create when none exists", async () => {
  const withoutWorkspace = freshUser();
  game.user = withoutWorkspace;
  const first = await mountJournalApp();
  try {
    assert.equal(first.host.querySelector(".jn-view-rename"), null);
    assert.ok(first.host.querySelector(".jn-view-create"), "a Create action replaces the dead Rename");
    env.notifications.length = 0;
    first.host.querySelector(".jn-view-create").click();
    assert.equal(env.notifications.at(-1)?.[0], "warn");
    assert.match(env.notifications.at(-1)?.[1] ?? "", /GM/);
  } finally {
    first.app._onClose();
    first.host.remove();
  }

  const withWorkspace = freshUser();
  const page = await createPageFor(withWorkspace);
  game.user = withWorkspace;
  const prompt = foundry.applications.api.DialogV2.prompt;
  foundry.applications.api.DialogV2.prompt = async () => "Renamed journal";
  const second = await mountJournalApp();
  try {
    assert.ok(second.host.querySelector(".jn-view-rename"));
    assert.equal(second.host.querySelector(".jn-view-create"), null);
    let details = second.host.querySelector(".jn-view-menu");
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
    await second.redraw();
    details = second.host.querySelector(".jn-view-menu");
    assert.equal(details.open, true, "an open view picker survives a rerender");
    assert.ok(details.querySelector(".jn-view-rename"), "Rename is not tied to transient privatePage state");

    details.querySelector(".jn-view-rename").click();
    await waitFor(() => privateStore.findActive(withWorkspace.id)?.name === "Renamed journal");
    assert.equal(privateStore.findActive(withWorkspace.id)?.name, "Renamed journal");
    assert.equal(second.host.querySelector(".jn-view-menu")?.open, true,
      "the picker reopens after the rename rerender");
    assert.equal(page.id, privateStore.findActive(withWorkspace.id)?.id);
  } finally {
    foundry.applications.api.DialogV2.prompt = prompt;
    second.app._onClose();
    second.host.remove();
    game.user = owner;
  }
});

test("private trash search filters rows without changing them and distinguishes empty states", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const harbor = addNote(workspace, "# Harbor\n\nLighthouse text", { x: 20 });
    const other = addNote(workspace, "# Other\n\nDocks", { x: 260 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([harbor.note.id]);
    await workspace.deleteNotes([other.note.id]);

    dialogs.length = 0;
    await workspace.openTrash();
    const element = renderDialog(dialogs.at(-1));
    const input = element.querySelector(".jn-trash-search");
    assert.ok(input, "private trash has one search field");
    input.focus();
    assert.match(element.textContent, /Harbor/);

    input.value = "lighthouse";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(document.activeElement, input, "search focus stays in the field");
    assert.match(element.textContent, /Harbor/);
    assert.equal(element.textContent.includes("Other"), false);

    input.value = "no-such-note";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    assert.match(element.textContent, /No deleted notes match/);
    assert.equal(workspace.workspace.trash.length, 2, "filtering never mutates trash data");
    element.remove();

    const emptyPage = await createPageFor(freshUser());
    const empty = await mountWorkspace(emptyPage);
    dialogs.length = 0;
    await empty.workspace.openTrash();
    const emptyElement = renderDialog(dialogs.at(-1));
    assert.match(emptyElement.textContent, /Trash is empty/);
    assert.equal(emptyElement.textContent.includes("No deleted notes match"), false);
    assert.equal(emptyElement.querySelector(".jn-trash-destination"), null,
      "empty trash has no destination select");
    emptyElement.remove();
    await discard(empty.workspace, empty.slot);
  } finally {
    await discard(workspace, slot);
  }
});

test("private label and stamp controls persist without undefined callbacks", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const { note } = addNote(workspace, "stamp target", { x: 40, y: 40 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    assert.equal(await workspace.addLabel({ x: 212, y: 218, text: "Secret" }), true);
    const labelId = Object.keys(workspace.workspace.layout.labels)
      .find(id => workspace.workspace.layout.labels[id].text === "Secret");
    assert.ok(labelId, "addLabel created a stored label");
    assert.deepEqual(
      [workspace.workspace.layout.labels[labelId].x, workspace.workspace.layout.labels[labelId].y],
      [212, 218]
    );

    assert.equal(await workspace.updateLabel(labelId, { x: 230, y: 240, size: 20 }), true);
    assert.deepEqual(
      [workspace.workspace.layout.labels[labelId].x, workspace.workspace.layout.labels[labelId].y,
        workspace.workspace.layout.labels[labelId].size],
      [230, 240, 20]
    );

    const prompt = foundry.applications.api.DialogV2.prompt;
    foundry.applications.api.DialogV2.prompt = async () => "Renamed";
    try {
      assert.equal(await workspace.editLabel(labelId), true);
    } finally {
      foundry.applications.api.DialogV2.prompt = prompt;
    }
    assert.equal(workspace.workspace.layout.labels[labelId].text, "Renamed");

    assert.equal(await workspace.attachStamp(note.id, "compass", "#53936b", "top-left"), true);
    const stamps = Object.entries(workspace.workspace.layout.labels)
      .filter(([, label]) => label.noteId === note.id && label.stamp === "compass");
    assert.equal(stamps.length, 1, "one legacy stamp per note");
    assert.equal(stamps[0][1].corner, "top-left");
    assert.equal(stamps[0][1].color, "#53936b");

    assert.equal(await workspace.attachStamp(note.id, "compass", "#b85347", "bottom-right"), true);
    const restyled = Object.entries(workspace.workspace.layout.labels)
      .filter(([, label]) => label.noteId === note.id && label.stamp === "compass");
    assert.equal(restyled.length, 1);
    assert.equal(restyled[0][1].corner, "bottom-right");
    assert.equal(restyled[0][1].color, "#b85347");

    workspace.reloadWorkspace();
    assert.equal(workspace.workspace.layout.labels[labelId].text, "Renamed");
    assert.equal(Object.values(workspace.workspace.layout.labels)
      .find(label => label.noteId === note.id)?.color, "#b85347");

    assert.equal(await workspace.updateLabel(restyled[0][0], { corner: "top-right", color: "#c79848" }), true);
    assert.equal(workspace.workspace.layout.labels[restyled[0][0]].corner, "top-right");
    assert.equal(await workspace.removeLabel(labelId), true);
    assert.equal(Object.hasOwn(workspace.workspace.layout.labels, labelId), false);
  } finally {
    await discard(workspace, slot);
  }
});

test("private label APIs reject unsafe ids and silent normalization loss", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const { note } = addNote(workspace, "stamp target", { x: 40, y: 40 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    const before = JSON.stringify(workspace.workspace.layout.labels ?? {});
    for (const dangerous of ["constructor", "__proto__", "toString", "label.1", "label/1"]) {
      assert.equal(await workspace.updateLabel(dangerous, { text: "pwned" }), false);
      assert.equal(await workspace.removeLabel(dangerous), false);
      assert.equal(await workspace.editLabel(dangerous), false);
      assert.equal(await workspace.attachStamp(dangerous, "compass"), false);
    }
    assert.equal(JSON.stringify(workspace.workspace.layout.labels ?? {}), before);
    assert.equal(typeof Object.prototype.text, "undefined");

    assert.equal(await workspace.addLabel({ x: 1, y: 2, color: "#123456" }), false,
      "a colour that normalization would drop is rejected");
    assert.equal(await workspace.addLabel({ x: 1, y: 2, size: "abc" }), false);

    assert.equal(await workspace.attachStamp(note.id, "compass", "#53936b", "top-left"), true);
    assert.equal(await workspace.attachStamp(note.id, "compass"), true);
    const stamp = Object.values(workspace.workspace.layout.labels)
      .find(label => label.noteId === note.id);
    assert.equal(stamp.corner, "top-left", "restyling without a corner preserves it");
    assert.equal(stamp.color, "#b85347", "restyling without an ink uses the canonical red");

    assert.equal(await workspace.addLabel({ x: 204, y: 205, text: "Free label" }), true);
    const labelId = Object.keys(workspace.workspace.layout.labels)
      .find(id => workspace.workspace.layout.labels[id].text === "Free label");
    assert.ok(labelId);
    const prompt = foundry.applications.api.DialogV2.prompt;
    foundry.applications.api.DialogV2.prompt = async () => "";
    try {
      assert.equal(await workspace.editLabel(labelId), true);
    } finally {
      foundry.applications.api.DialogV2.prompt = prompt;
    }
    assert.equal(Object.hasOwn(workspace.workspace.layout.labels, labelId), false,
      "clearing the text removes the label");
  } finally {
    await discard(workspace, slot);
  }
});

test("the open private editor coordinator is registered, reused and disposed", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const coordinatorCalls = [];
  const { workspace, slot } = await mountWorkspace(page, {
    onUpdateNoteAppearance: async (noteId, _patch, context) => {
      coordinatorCalls.push({
        registered: findPrivateCoordinator(page.id, noteId),
        lease: context?.lease ?? null,
        workspaceRevision: context?.workspaceRevision ?? null
      });
      // Real workspace CAS write, like the appearance adapter: this advances the page revision
      // and proves the open editor transport is refreshed afterwards.
      const current = privateStore.findById(page.id);
      const status = privateStore.inspectWorkspace(current);
      if (!status.ok) return false;
      const next = status.workspace;
      next.notes[noteId].layout = "profile";
      await privateStore.save(current, next, status.rev);
      return true;
    }
  });
  try {
    const { note } = addNote(workspace, "appearance while editing");
    await persist(workspace, page);
    workspace.reloadWorkspace();
    assert.equal(findPrivateCoordinator(page.id, note.id), null, "no coordinator before opening");

    const result = await workspace.beginEditing(note.id);
    assert.equal(result.ok, true);
    const coordinator = findPrivateCoordinator(page.id, note.id);
    assert.ok(coordinator, "the editor coordinator is registered for the appearance adapter");
    assert.equal(coordinator, workspace.editor.coordinator);

    assert.equal(await workspace.applyNoteAppearance(note.id, { layout: "profile" }), true);
    assert.equal(coordinatorCalls.length, 1);
    assert.equal(coordinatorCalls[0].registered, coordinator, "the short write reuses the editor coordinator");
    assert.equal(workspace.editor.isEditing, true, "the editor stays open");
    assert.equal(coordinator.state().byUs, true, "the editor still owns its local lock");

    // The borrowed write advanced the workspace revision; the editor transport must have been
    // refreshed or this autosave would be rejected as stale.
    const session = workspace.editor.editor._session;
    session.setBody("after borrowed appearance");
    const saved = await session.flush();
    assert.notEqual(saved.type, "noteSaveRejected",
      "the open editor can still save after a borrowed appearance write");

    await workspace.editor.close();
    assert.equal(findPrivateCoordinator(page.id, note.id), null, "close unregisters and disposes");
    assert.equal(coordinator.state().byUs, false, "the local lock is released");

    assert.equal(await workspace.applyNoteAppearance(note.id, { layout: "plain" }), true);
    assert.equal(findPrivateCoordinator(page.id, note.id), null,
      "a short write without an editor disposes its ephemeral coordinator");
  } finally {
    await discard(workspace, slot);
  }
});

test("a short write for another private note does not borrow the open editor's lock", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const a = addNote(workspace, "open note", { x: 20, y: 20 });
    const b = addNote(workspace, "other note", { x: 400, y: 20 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    assert.equal((await workspace.beginEditing(a.note.id)).ok, true);

    assert.equal(await workspace.applyAppearance([b.note.id], { layout: "profile" }), true);
    assert.equal(workspace.editor.isEditing, true, "the open note's editor is untouched");
    assert.equal(findPrivateCoordinator(page.id, b.note.id), null,
      "the other note's short lease is disposed, not left registered");
    const stored = privateStore.read(privateStore.findById(page.id));
    assert.equal(stored.notes[b.note.id].layout, "profile");
    assert.equal(workspace.editor.coordinator.noteId, a.note.id);

    const session = workspace.editor.editor._session;
    session.setBody("still editable after another note's write");
    const saved = await session.flush();
    assert.equal(saved.type, "noteSaveAck",
      "the open note remains savable after another note's short write");
    await workspace.editor.close();
    assert.equal(workspace.editor.isEditing, false);
  } finally {
    await discard(workspace, slot);
  }
});

test("private writes use one fresh snapshot, serialize and never clobber a newer revision", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  const { workspace: other, slot: otherSlot } = await mountWorkspace(page);
  try {
    const { note } = addNote(workspace, "base", { x: 10, y: 10 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    other.reloadWorkspace();
    const startRev = privateStore.flags(page).rev;

    // Delay the store write so two rapid writes would overlap without the queue.
    const originalSave = privateStore.save;
    privateStore.save = async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return originalSave.apply(privateStore, args);
    };
    let results;
    try {
      results = await Promise.all([
        workspace.addLabel({ x: 201, y: 202, text: "one" }),
        workspace.addLabel({ x: 203, y: 204, text: "two" })
      ]);
    } finally {
      privateStore.save = originalSave;
    }
    assert.deepEqual(results, [true, true]);
    assert.equal(privateStore.flags(page).rev, startRev + 2);
    const labels = Object.values(privateStore.read(page).layout.labels);
    assert.equal(labels.filter(label => label.text === "one").length, 1);
    assert.equal(labels.filter(label => label.text === "two").length, 1);

    // The other tab was mounted before those writes; its next write must apply to the fresh
    // snapshot and keep the first tab's labels instead of overwriting them.
    assert.equal(await other.addLabel({ x: 205, y: 206, text: "three" }), true);
    const after = privateStore.read(page).layout.labels;
    assert.equal(Object.values(after).filter(label => label.text === "one").length, 1);
    assert.equal(Object.values(after).filter(label => label.text === "three").length, 1);
    assert.equal(note.id, Object.keys(privateStore.read(page).notes)[0]);
  } finally {
    await discard(other, otherSlot);
    await discard(workspace, slot);
  }
});

test("a failed undo keeps its entry, and an incompatible page leaves the old pair intact", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const previousUser = game.user;
  game.user = user;
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const { note } = addNote(workspace, "delete me", { x: 10, y: 10 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([note.id]);
    assert.equal(workspace.canvasHistoryState().canUndo, true);

    const originalSave = privateStore.save;
    privateStore.save = async () => { throw new Error("simulated conflict"); };
    try {
      assert.equal(await workspace.undo(), false);
      assert.equal(workspace.canvasHistoryState().canUndo, true, "a failed undo keeps its entry");
    } finally {
      privateStore.save = originalSave;
    }
    assert.equal(await workspace.undo(), true);
    assert.equal(workspace.canvasHistoryState().canRedo, true, "a successful undo consumes the entry");
    assert.ok(workspace.workspace.notes[note.id]);

    const previousPage = workspace.page;
    const previousWorkspace = workspace.workspace;
    const incompatible = await createPageFor(freshUser());
    incompatible.flags["fvtt-journalinator"].private.workspace = JSON.stringify({ format: 2 });
    assert.throws(() => workspace.setPage(incompatible), /JN\.Private\.IncompatibleFormat/);
    assert.equal(workspace.page, previousPage, "a failed setPage keeps the previous page");
    assert.equal(workspace.workspace, previousWorkspace, "page and workspace stay paired");
  } finally {
    await discard(workspace, slot);
    game.user = previousUser;
  }
});

test("an explicit stale revision fails without writing, and a queued write cannot retarget a page switch", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    addNote(workspace, "base", { x: 10, y: 10 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    const before = privateStore.read(page);
    const stale = await workspace.persistWorkspace(() => {}, {
      expectedRev: 0, notify: false
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, "staleRevision");
    assert.deepEqual(privateStore.read(page), before, "a stale writer made no change");

    const second = await createPageFor(freshUser());
    const originalSave = privateStore.save;
    privateStore.save = async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return originalSave.apply(privateStore, args);
    };
    try {
      const pending = workspace.addLabel({ x: 207, y: 208, text: "old page" });
      workspace.setPage(second);
      const result = await pending;
      assert.equal(result, false, "a queued write is abandoned when the page changes");
    } finally {
      privateStore.save = originalSave;
    }
    assert.equal(Object.values(privateStore.read(second).layout.labels).length, 0,
      "the new page was not written");
    assert.equal(workspace.page.id, second.id);
  } finally {
    await discard(workspace, slot);
  }
});

test("a double delete does not leave a phantom undo entry", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const previousUser = game.user;
  game.user = user;
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const { note } = addNote(workspace, "delete once", { x: 10, y: 10 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    const results = await Promise.all([
      workspace.deleteNotes([note.id]),
      workspace.deleteNotes([note.id])
    ]);
    assert.deepEqual(results, [true, false]);
    assert.equal(workspace.canvasHistoryState().canUndo, true);
    assert.equal(workspace.workspace.trash.length, 1);
    assert.equal(await workspace.undo(), true);
    assert.ok(workspace.workspace.notes[note.id]);
    assert.equal(workspace.canvasHistoryState().canRedo, true);
  } finally {
    await discard(workspace, slot);
    game.user = previousUser;
  }
});

test("private copy/paste preserves template metadata across reload", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  const nativeClipboard = nativeClipboardForWorkspace(workspace);
  try {
    const template = { id: "profile", slots: { title: true, image: true, annotation: false } };
    const { note } = addNote(workspace, "# Template title\n\nBody", {
      layout: "profile", template, x: 10, y: 10
    });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    workspace.canvas.selection.setSelection([note.id], note.id, [], [], []);

    const copied = nativeClipboard.controller.prepareSelection();
    assert.equal(copied.ok, true, "native clipboard captures the private note");
    assert.deepEqual(clipboardService.current.transfer.notes[0].note.template, template,
      "private copy carries the template slots");

    const pasted = await nativeClipboard.controller.pasteState(
      clipboardService.current, nativeClipboard.host, workspace.canvas
    );
    assert.equal(pasted.ok, true);
    const [pastedId] = pasted.noteIds;
    assert.ok(pastedId);
    assert.notEqual(pastedId, note.id, "paste allocates a fresh id");
    assert.deepEqual(workspace.workspace.notes[pastedId].template, template);
    workspace.reloadWorkspace();
    assert.deepEqual(workspace.workspace.notes[pastedId].template, template,
      "template metadata survives persistence and reload");
  } finally {
    game.user = owner;
    nativeClipboard.cleanup();
    await discard(workspace, slot);
  }
});

test("private keyboard copy/paste uses the private clipboard", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const workspace = privateStore.read(page);
  const { note, card } = makeNoteOnTestBoard(privateStore, {
    body: "# Keyboard\n\nCopy me", layout: "profile",
    template: { id: "profile", slots: { title: true, image: true, annotation: false } },
    x: 200, y: 200, cards: workspace.layout.cards, notes: workspace.notes,
    subBoards: workspace.layout.subBoards
  });
  workspace.notes[note.id] = note;
  workspace.layout.cards[note.id] = card;
  await privateStore.save(page, workspace, privateStore.flags(page).rev);

  game.user = user;
  const { app, host } = await mountJournalApp();
  try {
    const before = Object.keys(privateStore.read(privateStore.findActive(user.id)).notes).length;
    host.querySelector('.jn-view-option[data-view="private"]')?.click();
    await new Promise(resolve => setTimeout(resolve, 20));

    const cardEl = app.element.querySelector(`.jn-card[data-id="${note.id}"]`);
    assert.ok(cardEl, "private card rendered");
    cardEl.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, button: 0, clientX: 30, clientY: 30
    }));
    cardEl.dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, button: 0, clientX: 30, clientY: 30
    }));

    const canvas = app.element.querySelector(".jn-canvas");
    app._privateWorkspace().canvas.newCardPosition = () => ({ x: 400, y: 300 });
    const data = {
      values: new Map(),
      setData(type, value) { this.values.set(type, String(value)); },
      getData(type) { return this.values.get(type) ?? ""; }
    };
    const copy = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(copy, "clipboardData", { value: data });
    canvas.dispatchEvent(copy);
    assert.equal(copy.defaultPrevented, true, "private object Copy is consumed");

    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: data });
    canvas.dispatchEvent(paste);
    assert.equal(paste.defaultPrevented, true, "private object Paste is consumed");

    const pasted = await waitFor(() =>
      Object.keys(privateStore.read(privateStore.findActive(user.id)).notes).length > before);
    assert.equal(pasted, true, "the private clipboard pasted a note");
    const notes = privateStore.read(privateStore.findActive(user.id)).notes;
    const copyNote = Object.values(notes).find(item => item.id !== note.id);
    assert.ok(copyNote);
    assert.equal(copyNote.body, note.body);
    assert.deepEqual(copyNote.template, note.template);
  } finally {
    app._onClose?.();
    game.user = owner;
    host.remove();
  }
});

test("private trash/undo keeps the note graph and permanent delete removes every orphan", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const previousUser = game.user;
  game.user = user;
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const target = addNote(workspace, "delete graph", { x: 20, y: 20 });
    const survivor = addNote(workspace, "survivor", { x: 400, y: 20 });
    const data = workspace.workspace;
    data.layout.cards[target.note.id].anchors.main = { kind: "main", x: 0.5, y: 0 };
    data.layout.pins.attachedPin = {
      noteId: target.note.id, x: 0.5, y: 0.5, isDefault: false
    };
    data.layout.pins.freePin = { noteId: "", x: 800, y: 400, isDefault: false };
    data.layout.pinLinks.pinEdge = {
      source: `n:${target.note.id}:main`,
      target: "p:freePin",
      color: "#6b5137", material: "thread", thickness: 1, slack: 1,
      pattern: "solid", ends: "none"
    };
    data.notes[survivor.note.id].links = [
      {
        id: "survivorlink00001", targetId: target.note.id,
        sourceAnchorId: "main", targetAnchorId: "main", direction: "one",
        routeAnchors: [{ noteId: target.note.id, anchorId: "main" }]
      },
      {
        id: "routeonly0000001", targetId: survivor.note.id,
        sourceAnchorId: "main", targetAnchorId: "main", direction: "one",
        routeAnchors: [{ noteId: target.note.id, anchorId: "main" }]
      },
      {
        id: "pinreflink000001", targetId: survivor.note.id,
        sourceAnchorId: "main", targetAnchorId: "main", direction: "one",
        sourcePinRef: "p:attachedPin", targetPinRef: ""
      }
    ];
    await persist(workspace, page);
    workspace.reloadWorkspace();
    assert.equal(await workspace.attachStamp(target.note.id, "compass", "#53936b", "top-left"), true);

    await workspace.deleteNotes([target.note.id]);
    workspace.reloadWorkspace();
    assert.equal(workspace.workspace.trash.length, 1);
    assert.ok(workspace.workspace.layout.pins.attachedPin, "attached pin survives soft delete");
    assert.ok(workspace.workspace.layout.pins.freePin);
    assert.ok(workspace.workspace.layout.pinLinks.pinEdge, "pin link survives soft delete");
    assert.equal(Object.values(workspace.workspace.layout.labels)
      .some(label => label.noteId === target.note.id), true, "stamp survives soft delete");

    assert.equal(await workspace.undo(), true);
    workspace.reloadWorkspace();
    assert.ok(workspace.workspace.notes[target.note.id]);
    assert.ok(workspace.workspace.layout.cards[target.note.id]);
    assert.ok(workspace.workspace.layout.pins.attachedPin);
    assert.ok(workspace.workspace.layout.pinLinks.pinEdge);
    assert.equal(workspace.workspace.notes[survivor.note.id].links.length, 3);

    await workspace.deleteNotes([target.note.id]);
    await workspace.emptyTrash();
    workspace.reloadWorkspace();
    assert.equal(workspace.workspace.trash.length, 0);
    assert.equal(workspace.workspace.layout.pins.attachedPin, undefined,
      "permanent delete removes the attached pin");
    assert.ok(workspace.workspace.layout.pins.freePin, "unrelated free pins remain");
    assert.equal(workspace.workspace.layout.pinLinks.pinEdge, undefined,
      "permanent delete removes the affected pin link");
    assert.equal(Object.values(workspace.workspace.layout.labels)
      .some(label => label.noteId === target.note.id), false,
    "permanent delete removes attached stamps");
    const survivorLinks = workspace.workspace.notes[survivor.note.id].links;
    assert.equal(survivorLinks.length, 1,
      "permanent delete removes links into the note and links to its removed pin");
    assert.equal(survivorLinks[0].id, "routeonly0000001");
    assert.deepEqual(survivorLinks[0].routeAnchors, [],
      "route waypoints into the deleted note are removed but the live link stays");
  } finally {
    await discard(workspace, slot);
    game.user = previousUser;
  }
});

test("private pin actions enforce reference scans, appearance transfer and local locks", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const { note } = addNote(workspace, "pin parity", { x: 20, y: 20 });
    const { note: other } = addNote(workspace, "pin target", { x: 400, y: 20 });
    const data = workspace.workspace;
    data.layout.cards[note.id].anchors.minorPinRefOnly = {
      kind: "minor", x: 0, y: 0.5
    };
    data.notes[other.id].links = [{
      id: "pinrefonly000001", targetId: note.id,
      sourceAnchorId: "main", targetAnchorId: "main",
      sourcePinRef: "", targetPinRef: `n:${note.id}:minorPinRefOnly`
    }];
    data.layout.cards[note.id].anchors.minorParityPin = {
      kind: "minor", x: 0.5, y: 1,
      appearance: {
        version: 1, revision: 1,
        values: { pin: { definitionId: "journalinator:pin-brass" } },
        lastWrite: null
      }
    };
    data.layout.pins.freeParityPin = { noteId: "", x: 800, y: 400, isDefault: false };
    data.layout.pinLinks.parityEdge = {
      source: `n:${note.id}:main`, target: "p:freeParityPin",
      color: "#6b5137", material: "thread", thickness: 1, slack: 1,
      pattern: "solid", ends: "none"
    };
    data.layout.pinLinks.parityMinorEdge = {
      source: `n:${note.id}:minorParityPin`, target: "p:freeParityPin",
      color: "#6b5137", material: "thread", thickness: 1, slack: 1,
      pattern: "solid", ends: "none"
    };
    await persist(workspace, page);
    workspace.reloadWorkspace();

    // A pin-link to the main anchor blocks disabling it.
    assert.ok(workspace.workspace.layout.pinLinks.parityEdge, "pin link survived reload");
    assert.equal(workspace.workspace.layout.pinLinks.parityEdge.source, `n:${note.id}:main`);
    assert.equal(workspace.workspace.notes[note.id].attachment.mainPinEnabled, true);
    // A pin-link to a minor anchor blocks removing it.
    assert.equal(await workspace.removeCardAnchor(note.id, "minorParityPin"), false);
    // A note-link pin ref (not an anchor id) also blocks removing that anchor.
    assert.equal(await workspace.removeCardAnchor(note.id, "minorPinRefOnly"), false);

    // Converting the minor to a board pin carries its appearance onto the new pin.
    assert.equal(await workspace.boardPinAction({
      type: "move", ref: `n:${note.id}:minorParityPin`, noteId: "", x: 900, y: 450
    }), true);
    const converted = Object.values(workspace.workspace.layout.pins)
      .find(pin => pin.x === 900 && pin.y === 450);
    assert.ok(converted, "converted anchor became a board pin");
    assert.deepEqual(converted.appearance.values.pin,
      { definitionId: "journalinator:pin-brass" }, "convertedAppearance is transferred");
    const rewired = workspace.workspace.layout.pinLinks.parityMinorEdge;
    assert.ok(rewired, "the minor pin-link survives conversion");
    assert.notEqual(rewired.source, `n:${note.id}:minorParityPin`,
      "the converted pin-link points at the new board pin");
    assert.match(rewired.source, /^p:/);

    // A lock held by the same user's other tab blocks private anchor/pin writes.
    game.user = user;
    const otherTab = new PrivateEditCoordinator({
      worldId: game.world?.id ?? "",
      userId: user.id,
      workspacePageId: page.id,
      noteId: note.id
    });
    assert.equal(otherTab.acquire().ok, true);
    try {
      assert.equal(await workspace.moveCardAnchor(note.id, "main", 0.5, 0), false);
      assert.equal(await workspace.addCardAnchor(note.id, { kind: "minor", x: 0, y: 0.5 }), null);
    } finally {
      otherTab.release();
      otherTab.dispose();
    }
  } finally {
    await discard(workspace, slot);
  }
});

test("private camera persists locally per workspace page and restores without touching the document", async () => {
  resetCameraMemory();
  const previousUser = game.user;
  const user = freshUser();
  const page = await createPageFor(user);
  const otherUser = freshUser();
  const otherPage = await createPageFor(otherUser);
  const peerData = privateStore.read(otherPage);
  peerData.layout.viewport = { x: 999, y: 888, zoom: 0.25 };
  await privateStore.save(otherPage, peerData, privateStore.flags(otherPage).rev);
  game.user = user;
  const identity = { worldId: game.world.id, userId: user.id, scope: "private", workspaceId: page.id };
  const savedView = { x: 140, y: -60, k: 0.75, width: 900, height: 700 };
  const { workspace, slot } = await mountWorkspace(page);
  try {
    stubCanvasRect(workspace.canvas);
    const beforeRev = privateStore.flags(page).rev;
    const beforeData = JSON.stringify(privateStore.read(page));
    workspace.canvas.setView({ x: 140, y: -60, k: 0.75 });
    assert.equal(await waitFor(() => readCameraMemory(identity)?.x === 140), true);
    assert.deepEqual(readCameraMemory(identity), savedView);
    assert.equal(workspace.canvasHistoryState().canUndo, false,
      "a camera move never creates a canvas-history step");
    assert.equal(privateStore.flags(page).rev, beforeRev,
      "camera motion never bumps the private workspace revision");
    assert.equal(JSON.stringify(privateStore.read(page)), beforeData,
      "camera motion never writes the private document");
    assert.equal(privateStore.read(page).layout.viewport, null);
    workspace.reloadWorkspace();
    assert.equal(workspace.workspace.layout.viewport, null);
    assert.deepEqual(workspace.canvas.callbacks.loadCamera(), savedView,
      "the host load callback returns the local camera record");

    // A different private page never inherits this camera and ignores a peer's stored viewport.
    game.user = otherUser;
    workspace.setPage(otherPage);
    assert.deepEqual(workspace.canvas.view, { x: 0, y: 0, k: 1 },
      "a page without local camera starts from the neutral view");
    assert.equal(workspace.canvas.hasCentered, false, "page switch resets initial framing");
    assert.equal(workspace.canvas.callbacks.loadCamera(), null,
      "stored private layout.viewport is never used as camera memory");
    assert.deepEqual(privateStore.read(otherPage).layout.viewport, { x: 999, y: 888, zoom: 0.25 },
      "a peer's stored viewport is left untouched and ignored");

    // Switching back restores this player's camera through the host callback.
    game.user = user;
    workspace.setPage(page);
    assert.deepEqual(workspace.canvas.callbacks.loadCamera(), savedView,
      "switching workspaces restores the player's local camera");
    assert.equal(privateStore.flags(page).rev, beforeRev);
    assert.equal(privateStore.read(page).layout.viewport, null);

    // A fresh host (close/reopen) reads the same local record.
    const reopened = await mountWorkspace(page);
    try {
      stubCanvasRect(reopened.workspace.canvas);
      assert.deepEqual(reopened.workspace.canvas.callbacks.loadCamera(), savedView);
      assert.equal(JSON.stringify(privateStore.read(page)), beforeData);
    } finally {
      await discard(reopened.workspace, reopened.slot);
    }
  } finally {
    await discard(workspace, slot);
    game.user = previousUser;
    resetCameraMemory();
  }
});

test("private camera host ignores unmounted and uninitialized view callbacks", async () => {
  resetCameraMemory();
  const previousUser = game.user;
  const user = freshUser();
  const page = await createPageFor(user);
  const identity = { worldId: game.world.id, userId: user.id, scope: "private", workspaceId: page.id };
  const { workspace, slot } = await mountWorkspace(page);
  try {
    stubCanvasRect(workspace.canvas);
    workspace.canvas.callbacks.onViewChange({ x: 10, y: 20, k: 0.8 });
    assert.equal(readCameraMemory(identity), null, "uninitialized canvas views are not stored");
    workspace.canvas.hasCentered = true;
    workspace.canvas.root.remove();
    workspace.canvas.callbacks.onViewChange({ x: 30, y: 40, k: 0.7 });
    assert.equal(readCameraMemory(identity), null, "unmounted canvas views are not stored");
    slot.append(workspace.canvas.root);
    workspace.canvas.setView({ x: 50, y: 60, k: 0.9 });
    assert.equal(await waitFor(() => readCameraMemory(identity)?.x === 50), true);
    assert.deepEqual(readCameraMemory(identity),
      { x: 50, y: 60, k: 0.9, width: 900, height: 700 });
  } finally {
    await discard(workspace, slot);
    game.user = previousUser;
    resetCameraMemory();
  }
});

test("a private document update reloads only its own confirmed page and keeps the editor", async () => {
  const user = freshUser();
  const previousUser = game.user;
  game.user = user;
  const page = await createPageFor(user);
  const otherPage = await createPageFor(freshUser());
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const { note } = addNote(workspace, "# Editable\n\nBody", { x: 10, y: 10 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    const begin = await workspace.beginEditing(note.id);
    assert.equal(begin.ok, true);
    const textarea = workspace.editor.editor.element.querySelector(".jn-source-input");
    assert.ok(textarea);
    textarea.value = "# Unsaved local\n\nKeep me";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));

    // An unrelated page update must not refresh, clear or rebuild this board.
    const otherBefore = privateStore.read(otherPage);
    const unrelated = workspace.reloadWorkspace({ pageId: otherPage.id });
    assert.equal(unrelated, false);
    assert.equal(workspace.page.id, page.id);
    assert.equal(workspace.editor.isEditing, true);

    // A confirmed update to this page is picked up without replacing the source editor.
    const confirmed = privateStore.read(page);
    confirmed.layout.cards[note.id].x = 77;
    await privateStore.save(page, confirmed, privateStore.flags(page).rev);
    workspace.reloadWorkspace({ pageId: page.id });
    assert.equal(workspace.workspace.layout.cards[note.id].x, 77);
    assert.equal(workspace.editor.isEditing, true);
    assert.equal(workspace.editor.editor.element.querySelector(".jn-source-input"), textarea,
      "the mounted source surface is retained");
    assert.equal(textarea.value, "# Unsaved local\n\nKeep me");
    assert.deepEqual(privateStore.read(otherPage), otherBefore);
  } finally {
    await workspace.editor.close().catch(() => {});
    workspace.handlePageRemoved(page.id);
    await discard(workspace, slot);
    game.user = previousUser;
  }
});

test("removing the active private page clears stale board state without writing", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const { note } = addNote(workspace, "gone with page", { x: 1, y: 2 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    const before = privateStore.read(page);
    assert.equal(workspace.handlePageRemoved(page.id), true);
    assert.equal(workspace.page, null);
    assert.equal(workspace.workspace, null);
    assert.equal(workspace.selectedNoteId, null);
    assert.deepEqual(privateStore.read(page), before, "removal is not a write");
    assert.equal(workspace.handlePageRemoved(page.id), false, "already cleared");
    assert.ok(note);
  } finally {
    await discard(workspace, slot);
  }
});

test("removing the active private page with a dirty editor tears down once without writing", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const { note } = addNote(workspace, "# Original\n\nBody", { x: 10, y: 10 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    assert.equal((await workspace.beginEditing(note.id)).ok, true);
    const privateEditor = workspace.editor;
    const inner = privateEditor.editor;
    const coordinator = privateEditor.coordinator;
    const session = inner._session;
    const calls = { release: 0, coordinatorDispose: 0, sessionDispose: 0, deactivate: 0 };
    const originalRelease = coordinator.release.bind(coordinator);
    coordinator.release = () => {
      calls.release += 1;
      return originalRelease();
    };
    const originalCoordinatorDispose = coordinator.dispose.bind(coordinator);
    coordinator.dispose = () => {
      calls.coordinatorDispose += 1;
      return originalCoordinatorDispose();
    };
    const originalSessionDispose = session.dispose.bind(session);
    session.dispose = () => {
      calls.sessionDispose += 1;
      return originalSessionDispose();
    };
    const originalDeactivate = inner.deactivate.bind(inner);
    inner.deactivate = () => {
      calls.deactivate += 1;
      return originalDeactivate();
    };
    const closed = [];
    const originalClosed = privateEditor.callbacks.onClosed;
    privateEditor.callbacks.onClosed = info => {
      closed.push(info);
      return originalClosed?.(info);
    };
    const textarea = inner.element.querySelector(".jn-source-input");
    textarea.value = "# Drafted\n\nKeep me";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    session.flushDraft();
    assert.ok([...env.storage.values()].some(value => String(value).includes("Drafted")),
      "the local draft was persisted before page removal");
    const before = JSON.stringify(privateStore.read(page));
    assert.equal(workspace.handlePageRemoved(page.id), true);
    assert.equal(workspace.page, null);
    assert.equal(privateEditor.isEditing, false);
    assert.equal(privateEditor.editor, null);
    assert.equal(privateEditor.coordinator, null);
    assert.equal(privateEditor.transport, null);
    assert.equal(privateEditor.noteId, null);
    assert.equal(findPrivateCoordinator(page.id, note.id), null);
    assert.equal(calls.release, 1, "page removal releases the local lock once");
    assert.equal(calls.coordinatorDispose, 1);
    assert.equal(calls.sessionDispose, 1);
    assert.equal(calls.deactivate, 1, "page removal deactivates the inner editor once");
    assert.equal(closed.length, 1);
    assert.equal(closed[0].noteId, note.id);
    assert.equal(closed[0].reason, "pageRemoved");
    assert.equal(JSON.stringify(privateStore.read(page)), before, "page removal writes nothing");
    assert.ok([...env.storage.values()].some(value => String(value).includes("Drafted")),
      "the local draft survives page removal");
  } finally {
    await discard(workspace, slot);
  }
});

test("a rejected private close vetoes switching notes and keeps the dirty editor mounted", async () => {
  const user = freshUser();
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  try {
    const first = addNote(workspace, "# A\n\nBody", { x: 10, y: 10 });
    const second = addNote(workspace, "# B\n\nBody", { x: 420, y: 10 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    assert.equal((await workspace.beginEditing(first.note.id)).ok, true);
    const privateEditor = workspace.editor;
    const inner = privateEditor.editor;
    const textarea = inner.element.querySelector(".jn-source-input");
    textarea.value = "# A\n\nChanged locally";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    // Another tab advances the workspace revision before the close flush/end.
    await privateStore.save(page, privateStore.read(page), privateStore.flags(page).rev);
    const result = await workspace.beginEditing(second.note.id);
    assert.equal(result?.ok, false, "switching notes is vetoed while close fails");
    assert.equal(result?.reason, "staleRevision");
    assert.equal(privateStore.read(page).notes[first.note.id].body, "# A\n\nBody",
      "the failed close never overwrote the confirmed body");
    assert.equal(workspace.editor, privateEditor);
    assert.equal(privateEditor.isEditing, true);
    assert.equal(privateEditor.noteId, first.note.id);
    assert.equal(privateEditor.editor, inner);
    assert.equal(workspace.canvas.editingNoteId, first.note.id,
      "the failed close leaves the original note marked as editing");
    assert.equal(workspace.canvas.cardEls.get(first.note.id).classList.contains("jn-editing"), true);
    assert.equal(workspace.canvas.cardEls.get(second.note.id).classList.contains("jn-editing"), false);
  } finally {
    await discard(workspace, slot);
  }
});

test("a private page switch flushes the captured local camera without retargeting or document writes", async () => {
  resetCameraMemory();
  const previousUser = game.user;
  const user = freshUser();
  const page = await createPageFor(user);
  const otherPage = await createPageFor(freshUser());
  game.user = user;
  const pageIdentity = { worldId: game.world.id, userId: user.id, scope: "private", workspaceId: page.id };
  const otherIdentity = { worldId: game.world.id, userId: user.id, scope: "private", workspaceId: otherPage.id };
  const { workspace, slot } = await mountWorkspace(page);
  try {
    stubCanvasRect(workspace.canvas);
    addNote(workspace, "base", { x: 10, y: 10 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    const pageBefore = JSON.stringify(privateStore.read(page));
    const pageRev = privateStore.flags(page).rev;
    const otherBefore = JSON.stringify(privateStore.read(otherPage));
    const otherRev = privateStore.flags(otherPage).rev;
    const originalSave = privateStore.save;
    let saveCalls = 0;
    privateStore.save = async (...args) => {
      saveCalls += 1;
      return originalSave.apply(privateStore, args);
    };
    try {
      // The settle timer has not fired yet when the page switches.
      workspace.canvas.setView({ x: 21, y: 22, k: 0.65 });
      workspace.setPage(otherPage);
      assert.deepEqual(readCameraMemory(pageIdentity),
        { x: 21, y: 22, k: 0.65, width: 900, height: 700 },
        "the page switch flushes the pending view to the captured old key");
      assert.equal(readCameraMemory(otherIdentity), null,
        "the old view is never written under the new page");
      await new Promise(resolve => setTimeout(resolve, 220));
      assert.equal(readCameraMemory(otherIdentity), null,
        "a delayed old timer cannot leak into the new page after the switch");
      assert.deepEqual(readCameraMemory(pageIdentity),
        { x: 21, y: 22, k: 0.65, width: 900, height: 700 });
      assert.equal(saveCalls, 0, "local camera motion and flush never call privateStore.save");
      assert.equal(JSON.stringify(privateStore.read(page)), pageBefore);
      assert.equal(JSON.stringify(privateStore.read(otherPage)), otherBefore);
      assert.equal(privateStore.flags(page).rev, pageRev);
      assert.equal(privateStore.flags(otherPage).rev, otherRev);
    } finally {
      privateStore.save = originalSave;
    }
  } finally {
    await discard(workspace, slot);
    game.user = previousUser;
    resetCameraMemory();
  }
});

test("private camera movement during an open editor never conflicts with autosave in either order", async () => {
  resetCameraMemory();
  const user = freshUser();
  const previousUser = game.user;
  game.user = user;
  const page = await createPageFor(user);
  const identity = { worldId: game.world.id, userId: user.id, scope: "private", workspaceId: page.id };
  const { workspace, slot } = await mountWorkspace(page);
  try {
    stubCanvasRect(workspace.canvas);
    const { note } = addNote(workspace, "# Original\n\nBody", { x: 10, y: 10 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    assert.equal((await workspace.beginEditing(note.id)).ok, true);
    const session = workspace.editor.editor._session;
    const historyBefore = workspace.canvasHistoryState();

    // Camera first: settle the local camera before the body autosave runs.
    workspace.canvas.setView({ x: 12, y: 34, k: 0.6 });
    assert.equal(await waitFor(() => readCameraMemory(identity)?.x === 12), true);
    assert.deepEqual(readCameraMemory(identity),
      { x: 12, y: 34, k: 0.6, width: 900, height: 700 });
    assert.deepEqual(workspace.canvasHistoryState(), historyBefore,
      "camera movement does not alter private canvas history");
    session.setBody("# Camera first\n\nSaved after camera");
    const firstAck = await session.flush({ reason: "test-camera-first" });
    assert.equal(firstAck.type, "noteSaveAck");
    let stored = privateStore.read(page);
    assert.equal(stored.notes[note.id].body, "# Camera first\n\nSaved after camera");
    assert.equal(stored.layout.viewport, null, "camera movement never writes the layout viewport");
    assert.equal(session.state, "editing");

    // Body first: camera settles while the body save is deferred; neither rev conflicts.
    const revBefore = privateStore.flags(page).rev;
    let releaseBody;
    const bodyGate = new Promise(resolve => { releaseBody = resolve; });
    const originalSave = privateStore.save;
    const savedRevs = [];
    let deferred = false;
    privateStore.save = async (...args) => {
      savedRevs.push(args[2]);
      if (!deferred) {
        deferred = true;
        await bodyGate;
      }
      return originalSave.apply(privateStore, args);
    };
    try {
      session.setBody("# Body first\n\nCamera settled during save");
      const bodyWrite = session.flush({ reason: "test-body-first" });
      await Promise.resolve();
      workspace.canvas.setView({ x: 44, y: 55, k: 0.75 });
      assert.equal(await waitFor(() => readCameraMemory(identity)?.x === 44), true);
      assert.equal(privateStore.flags(page).rev, revBefore,
        "settling the local camera never writes while an editor save is pending");
      releaseBody();
      const bodyAck = await bodyWrite;
      assert.equal(bodyAck.type, "noteSaveAck");
      stored = privateStore.read(page);
      assert.equal(stored.notes[note.id].body, "# Body first\n\nCamera settled during save");
      assert.equal(stored.layout.viewport, null);
      assert.equal(privateStore.flags(page).rev, revBefore + 1,
        "only the body autosave advances the workspace revision");
      assert.equal(savedRevs.length, 1, "camera movement enqueues no private document save");
      assert.deepEqual(readCameraMemory(identity),
        { x: 44, y: 55, k: 0.75, width: 900, height: 700 });
      assert.equal(session.state, "editing");
      assert.deepEqual(workspace.canvasHistoryState(), historyBefore);
    } finally {
      privateStore.save = originalSave;
    }
  } finally {
    await workspace.editor.close().catch(() => {});
    await discard(workspace, slot);
    game.user = previousUser;
    resetCameraMemory();
  }
});

test("ordinary pan while editing and app close flush final text and local camera without document viewport writes", async () => {
  resetCameraMemory();
  const user = freshUser();
  const previousUser = game.user;
  game.user = user;
  const page = await createPageFor(user);
  const identity = { worldId: game.world.id, userId: user.id, scope: "private", workspaceId: page.id };
  const { workspace, slot } = await mountWorkspace(page);
  let destroyed = false;
  try {
    stubCanvasRect(workspace.canvas);
    const { note } = addNote(workspace, "# Pan\n\nOriginal", { x: 10, y: 10 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    assert.equal((await workspace.beginEditing(note.id)).ok, true);
    const session = workspace.editor.editor._session;
    session.setBody("# Pan\n\nEdited while panning");
    const beforeRev = privateStore.flags(page).rev;
    const beforeBody = privateStore.read(page).notes[note.id].body;

    // A real canvas view change queues a coalesced local camera write, never a document write.
    workspace.canvas.setView({ x: 90, y: 70, k: 0.8 });
    assert.equal(await waitFor(() => readCameraMemory(identity)?.x === 90), true);
    assert.deepEqual(readCameraMemory(identity),
      { x: 90, y: 70, k: 0.8, width: 900, height: 700 });
    assert.equal(session.state, "editing", "ordinary panning does not stale the editor transport");
    assert.equal(privateStore.flags(page).rev, beforeRev, "panning does not save the document");
    assert.equal(privateStore.read(page).notes[note.id].body, beforeBody);
    assert.equal(privateStore.read(page).layout.viewport, null);

    // A pending local camera is flushed during app/workspace close after final editor text.
    workspace.canvas.setView({ x: 120, y: 80, k: 0.9 });
    await workspace.destroy();
    destroyed = true;
    const stored = privateStore.read(page);
    assert.equal(stored.notes[note.id].body, "# Pan\n\nEdited while panning",
      "close flushes the final editor text");
    assert.equal(stored.layout.viewport, null, "close never writes a document viewport");
    assert.ok(privateStore.flags(page).rev > beforeRev,
      "close saves the final editor text after the pending camera");
    assert.deepEqual(readCameraMemory(identity),
      { x: 120, y: 80, k: 0.9, width: 900, height: 700 },
      "close flushes the latest pending local camera");
    assert.equal(workspace.editor.isEditing, false);
  } finally {
    if (!destroyed) await discard(workspace, slot);
    slot.remove();
    game.user = previousUser;
    resetCameraMemory();
  }
});

test("shared JournalApp saves and loads local camera through its canvas callbacks without journal writes", async () => {
  resetCameraMemory();
  const previousUser = game.user;
  const user = freshUser();
  game.user = user;
  const { app, host } = await mountJournalApp();
  let closed = false;
  const identity = {
    worldId: game.world.id,
    userId: user.id,
    scope: "shared",
    workspaceId: deskBindingIdentity(containers.ids)
  };
  const layoutPage = game.journal.get(containers.ids.shared).pages.get(containers.ids.layoutPage);
  const canvas = app._sharedCanvas();
  try {
    stubCanvasRect(canvas, 1000, 800);
    const beforeSystem = JSON.stringify(layoutPage.system);
    const beforeFlags = JSON.stringify(layoutPage.flags);
    const socketBefore = env.socketLog.length;
    canvas.setView({ x: 160, y: -40, k: 0.8 });
    assert.equal(await waitFor(() => readCameraMemory(identity)?.x === 160), true);
    assert.deepEqual(readCameraMemory(identity),
      { x: 160, y: -40, k: 0.8, width: 1000, height: 800 });
    assert.deepEqual(canvas.callbacks.loadCamera(),
      { x: 160, y: -40, k: 0.8, width: 1000, height: 800 },
      "shared JournalApp wires the loadCamera callback");
    await Promise.resolve();
    assert.equal(JSON.stringify(layoutPage.system), beforeSystem,
      "shared camera motion never writes the journal layout document");
    assert.equal(JSON.stringify(layoutPage.flags), beforeFlags);
    assert.equal(env.socketLog.length, socketBefore,
      "camera motion does not enqueue a socket write or autosave");

    // App close flushes the latest pending camera locally.
    canvas.setView({ x: 175, y: -25, k: 0.9 });
    await app._onClose();
    closed = true;
    assert.deepEqual(readCameraMemory(identity),
      { x: 175, y: -25, k: 0.9, width: 1000, height: 800 });
    assert.equal(JSON.stringify(layoutPage.system), beforeSystem);
    assert.equal(env.socketLog.length, socketBefore);
  } finally {
    if (!closed) await app._onClose?.();
    game.user = previousUser;
    host.remove();
    resetCameraMemory();
  }
});

test("private layout moves, resizes, auto-size and deletion respect another tab's lock", async () => {
  const user = freshUser();
  const previousUser = game.user;
  game.user = user;
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  const otherTab = new PrivateEditCoordinator({
    worldId: game.world.id,
    userId: user.id,
    workspacePageId: page.id,
    noteId: "placeholder"
  });
  try {
    const { note } = addNote(workspace, "# Locked\n\nBody", { x: 10, y: 10 });
    await persist(workspace, page);
    workspace.reloadWorkspace();
    otherTab.noteId = note.id;
    // The key was built from the placeholder id, so use a coordinator with the real key.
    otherTab.dispose();
    const lock = new PrivateEditCoordinator({
      worldId: game.world.id,
      userId: user.id,
      workspacePageId: page.id,
      noteId: note.id
    });
    try {
      assert.equal(lock.acquire().ok, true);
      const before = privateStore.read(page);
      assert.equal(await workspace.moveCard(note.id, 200, 200), false);
      assert.equal(await workspace.resizeCard(note.id, 400, 300), false);
      assert.equal(await workspace.autoSizeNotes([note.id]), false);
      assert.equal(await workspace.deleteNotes([note.id]), false);
      assert.equal(privateStore.read(page).layout.cards[note.id].x, before.layout.cards[note.id].x);
      assert.ok(privateStore.read(page).notes[note.id]);
    } finally {
      lock.release();
      lock.dispose();
    }
  } finally {
    await discard(workspace, slot);
    game.user = previousUser;
  }
});

test("private visual-board actions reject notes locked by another tab", async () => {
  const user = freshUser();
  const previousUser = game.user;
  game.user = user;
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  let lock = null;
  try {
    const { note } = addNote(workspace, "# Board\n\nBody", { x: 40, y: 40 });
    workspace.workspace.layout.subBoards = {
      LockedBoard0001: {
        x: 0, y: 0, width: 600, height: 450, createdBy: user.id
      }
    };
    await persist(workspace, page);
    workspace.reloadWorkspace();
    lock = new PrivateEditCoordinator({
      worldId: game.world.id,
      userId: user.id,
      workspacePageId: page.id,
      noteId: note.id
    });
    assert.equal(lock.acquire().ok, true);
    const before = privateStore.read(page);
    const result = await workspace.canvas.callbacks.onVisualBoard?.({
      action: "move",
      id: "LockedBoard0001",
      dx: 50,
      dy: 60
    });
    assert.equal(result, false);
    assert.deepEqual(privateStore.read(page), before, "no partial visual-board write");
  } finally {
    lock?.release?.();
    lock?.dispose?.();
    await discard(workspace, slot);
    game.user = previousUser;
  }
});
test('private mixed motion saves card and loose pin together and rejects a stale retry',async()=>{
  const user=freshUser(), previousUser=game.user;
  game.user=user;
  const page=await createPageFor(user);
  const {workspace,slot}=await mountWorkspace(page);
  try {
    const {note,card}=addNote(workspace,'# Mixed motion');
    Object.assign(card,{x:900,y:200,boardId:'a',autoSizeOrigin:{x:950,y:200}});
    workspace.workspace.layout.subBoards={a:{x:0,y:0,width:1200,height:900,name:'A',createdBy:user.id},
      b:{x:1200,y:0,width:1200,height:900,name:'B',createdBy:user.id}};
    workspace.workspace.layout.pins.p={x:1100,y:400,noteId:'',boardId:'a'};
    await persist(workspace,page);workspace.reloadWorkspace();
    const motions=[{kind:'cards',id:note.id,x:1200,y:200,
      expected:{x:900,y:200,boardId:'a',origin:{x:950,y:200}}},
      {kind:'pins',id:'p',x:1400,y:400,expected:{x:1100,y:400,boardId:'a'}}];
    assert.equal(await workspace.canvas.callbacks.onLayoutMotion(motions),true);
    const saved=privateStore.read(page);
    assert.equal(saved.layout.cards[note.id].boardId,'b');
    assert.equal(saved.layout.pins.p.boardId,'b');
    assert.deepEqual(saved.layout.cards[note.id].autoSizeOrigin,{x:1250,y:200});
    assert.equal(await workspace.canvas.callbacks.onLayoutMotion(motions),false);
    assert.deepEqual(privateStore.read(page),saved);
  } finally {await discard(workspace,slot);game.user=previousUser;}
});

function restoreBoard(x = 0, y = 0, width = 1200, height = 900, name = "Board", ownerId = owner.id) {
  return { x, y, width, height, name, createdBy: ownerId };
}

function restoreBoards(ownerId = owner.id) {
  return { a: restoreBoard(0, 0, 1200, 900, "A", ownerId),
    b: restoreBoard(1400, 0, 1200, 900, "B", ownerId) };
}

function restoreCard(x, y, boardId, ownerId = owner.id, overrides = {}) {
  return {
    x, y, boardId,
    sizing: { mode: "manual", width: 240, minHeight: 140 },
    autoSizeOrigin: { x: x + 120, y },
    rotation: 0,
    ports: ["left", "right"],
    anchors: {
      main: { kind: "main", x: 0.5, y: 0, createdBy: ownerId },
      minor: { kind: "minor", x: 0.25, y: 0.75, createdBy: ownerId }
    },
    layer: 2,
    ...overrides
  };
}

function addRestoreNote(workspace, body, card, ownerId = owner.id) {
  const data = workspace.workspace;
  const made = privateStore.makeNote({
    body, layout: "plain",
    x: card?.x ?? 100, y: card?.y ?? 100,
    cards: data.layout.cards,
    notes: data.notes,
    subBoards: data.layout.subBoards
  });
  data.notes[made.note.id] = made.note;
  data.layout.cards[made.note.id] = card ? structuredClone(card) : made.card;
  if (!card) data.layout.cards[made.note.id].anchors.main.createdBy = ownerId;
  return made.note;
}

async function updateStoredWorkspace(page, mutate) {
  const status = privateStore.inspectWorkspace(page);
  const workspace = structuredClone(status.workspace);
  mutate(workspace);
  await privateStore.save(page, workspace, status.rev, { history: false });
}

function pinOnRestoreBoard(card, boardId, boards) {
  return containsCorkPoint(boards[boardId], cardPinOrigin(card));
}

async function withRestoreWorkspace(run, boards = null) {
  const user = freshUser();
  const previousUser = game.user;
  game.user = user;
  const page = await createPageFor(user);
  const { workspace, slot } = await mountWorkspace(page);
  workspace.workspace.layout.subBoards = boards ?? restoreBoards(user.id);
  try {
    await run({ user, page, workspace, slot });
  } finally {
    await discard(workspace, slot);
    game.user = previousUser;
  }
}

test("private restore relocates on a moved board and preserves card, history, pins and labels", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    const card = restoreCard(100, 100, "a", user.id, {
      sizing: { mode: "manual", width: 280, minHeight: 170 },
      autoSizeOrigin: { x: 260, y: 100 },
      rotation: 12
    });
    const note = addRestoreNote(workspace, "# Moved private", card, user.id);
    const historyEntry = {
      id: foundry.utils.randomID(), at: 100, authorId: user.id,
      revision: 0, body: "# Earlier private"
    };
    workspace.workspace.history[note.id] = [historyEntry];
    workspace.workspace.layout.pins.attached = {
      noteId: note.id, x: 0.5, y: 0.5, isDefault: false, createdBy: user.id
    };
    workspace.workspace.layout.labels.attached = {
      text: "", stamp: "flag", noteId: note.id, x: 0, y: 0,
      size: 16, color: "", corner: "tl"
    };
    await persist(workspace, page);
    workspace.reloadWorkspace();
    assert.equal(await workspace.deleteNotes([note.id]), true);
    const key = workspace.workspace.trash[0].undoId;

    await updateStoredWorkspace(page, data => {
      data.layout.subBoards.a = restoreBoard(3000, 2000, 1200, 900, "A", user.id);
    });
    workspace.reloadWorkspace();
    const restored = await workspace.restoreTrash(key);
    assert.equal(restored, true);
    const read = privateStore.read(page);
    assert.equal(read.trash.length, 0);
    assert.ok(read.notes[note.id]);
    const placed = read.layout.cards[note.id];
    assert.equal(placed.boardId, "a");
    assert.equal(pinOnRestoreBoard(placed, "a", read.layout.subBoards), true);
    assert.equal(placed.rotation, 12);
    assert.deepEqual(placed.sizing, card.sizing);
    assert.deepEqual(placed.anchors, card.anchors);
    assert.deepEqual(placed.ports, card.ports);
    assert.equal(placed.layer, 2);
    const dx = placed.x - card.x;
    const dy = placed.y - card.y;
    assert.deepEqual(placed.autoSizeOrigin, {
      x: card.autoSizeOrigin.x + dx, y: card.autoSizeOrigin.y + dy
    });
    assert.deepEqual(read.history[note.id].map(entry => entry.body), ["# Earlier private"]);
    assert.ok(read.layout.pins.attached);
    assert.ok(read.layout.labels.attached);
  });
});

test("private restore validates boards and explicit destinations without overwriting live cards", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    const woodCard = restoreCard(100, 0, "a", user.id, { autoSizeOrigin: { x: 220, y: 0 } });
    const wood = addRestoreNote(workspace, "# Wood", woodCard, user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([wood.id]);
    assert.equal(await workspace.restoreTrash(workspace.workspace.trash[0].undoId), true);
    const woodSaved = privateStore.read(page);
    assert.equal(pinOnRestoreBoard(woodSaved.layout.cards[wood.id], "a", woodSaved.layout.subBoards), true);

    const missing = addRestoreNote(workspace, "# Missing board", restoreCard(100, 100, "gone", user.id), user.id);
    const foreign = addRestoreNote(workspace, "# Foreign", restoreCard(100, 100, "foreign", user.id), user.id);
    const offBoard = addRestoreNote(workspace, "# Off board", {
      ...restoreCard(1300, 100, "a", user.id, { autoSizeOrigin: { x: 1300, y: 100 } })
    }, user.id);
    // Write the off-board card as unassigned so it cannot adopt a board implicitly.
    delete workspace.workspace.layout.cards[offBoard.id]?.boardId;
    await persist(workspace, page);
    workspace.reloadWorkspace();
    for (const id of [missing.id, foreign.id, offBoard.id]) {
      await workspace.deleteNotes([id]);
    }
    const trashKeys = new Map(workspace.workspace.trash.map(entry => [entry.note.id, entry.undoId]));
    for (const [id, key] of trashKeys) {
      const revBefore = privateStore.flags(page).rev;
      env.notifications.length = 0;
      assert.equal(await workspace.restoreTrash(key), false);
      const stored = privateStore.read(page);
      assert.equal(stored.notes[id], undefined);
      assert.ok(stored.trash.some(entry => entry.note.id === id), "failed restore keeps trash");
      assert.equal(privateStore.flags(page).rev, revBefore, "placement refusal writes no revision");
      assert.equal(env.notifications.at(-1)?.[1], t("JN.Trash.ChooseBoard"));
    }

    const explicit = addRestoreNote(workspace, "# Explicit", restoreCard(100, 100, "a", user.id), user.id);
    const occupant = addRestoreNote(workspace, "# Occupant", restoreCard(1500, 220, "b", user.id), user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([explicit.id]);
    const explicitKey = workspace.workspace.trash.find(entry => entry.note.id === explicit.id).undoId;
    const occupantBefore = structuredClone(privateStore.read(page).layout.cards[occupant.id]);
    env.notifications.length = 0;
    const restoredExplicit = await workspace.restoreTrash(explicitKey, {
      destination: { boardId: "b", point: { x: 1600, y: 220 } }
    });
    assert.equal(restoredExplicit, true);
    const afterExplicit = privateStore.read(page);
    const placed = afterExplicit.layout.cards[explicit.id];
    assert.equal(placed.boardId, "b");
    assert.equal(pinOnRestoreBoard(placed, "b", afterExplicit.layout.subBoards), true);
    assert.deepEqual(placed.anchors, restoreCard(100, 100, "a", user.id).anchors);
    assert.deepEqual(placed.sizing, restoreCard(100, 100, "a", user.id).sizing);
    assert.deepEqual(afterExplicit.layout.cards[occupant.id], occupantBefore);

    const wrong = addRestoreNote(workspace, "# Wrong destination", restoreCard(100, 100, "a", user.id), user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([wrong.id]);
    const wrongKey = workspace.workspace.trash.find(entry => entry.note.id === wrong.id).undoId;
    env.notifications.length = 0;
    assert.equal(await workspace.restoreTrash(wrongKey, {
      destination: { boardId: "b", point: { x: 220, y: 100 } }
    }), false);
    assert.ok(privateStore.read(page).trash.some(entry => entry.note.id === wrong.id));
    assert.equal(privateStore.read(page).notes[wrong.id], undefined);
    assert.equal(env.notifications.at(-1)?.[1], t("JN.Trash.ChooseBoard"));
  });
});

test("private grouped restore is all-or-none, preserves relative layout and never overwrites recreated notes", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    const first = addRestoreNote(workspace, "# Group one", restoreCard(100, 100, "a", user.id), user.id);
    const second = addRestoreNote(workspace, "# Group two", restoreCard(400, 100, "a", user.id), user.id);
    const occupant = addRestoreNote(workspace, "# Group occupant", restoreCard(100, 100, "a", user.id), user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    const occupantBefore = structuredClone(privateStore.read(page).layout.cards[occupant.id]);
    assert.equal(await workspace.deleteNotes([first.id, second.id]), true);
    const groupKey = workspace.workspace.trash[0].undoId;
    assert.equal(await workspace.restoreTrash(groupKey), true);
    const restored = privateStore.read(page);
    assert.ok(restored.notes[first.id]);
    assert.ok(restored.notes[second.id]);
    assert.equal(restored.layout.cards[second.id].x - restored.layout.cards[first.id].x, 300);
    assert.equal(restored.layout.cards[second.id].y - restored.layout.cards[first.id].y, 0);
    assert.deepEqual(restored.layout.cards[occupant.id], occupantBefore);

    // One valid member and one missing-board member: neither may be written partially.
    const onA = addRestoreNote(workspace, "# Board A", restoreCard(100, 300, "a", user.id), user.id);
    const onB = addRestoreNote(workspace, "# Board B", restoreCard(1600, 300, "b", user.id), user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    assert.equal(await workspace.deleteNotes([onA.id, onB.id]), true);
    const splitKey = workspace.workspace.trash[0].undoId;
    await updateStoredWorkspace(page, data => {
      data.layout.subBoards = { b: data.layout.subBoards.b };
    });
    workspace.reloadWorkspace();
    const beforeRefusal = privateStore.read(page);
    const revBefore = privateStore.flags(page).rev;
    env.notifications.length = 0;
    assert.equal(await workspace.restoreTrash(splitKey), false);
    assert.deepEqual(privateStore.read(page), beforeRefusal);
    assert.equal(privateStore.flags(page).rev, revBefore);
    assert.equal(privateStore.read(page).notes[onA.id], undefined);
    assert.equal(privateStore.read(page).notes[onB.id], undefined);
    assert.equal(env.notifications.at(-1)?.[1], t("JN.Trash.ChooseBoard"));
    await updateStoredWorkspace(page, data => {
      data.layout.subBoards.a = restoreBoard(0, 0, 1200, 900, "A", user.id);
    });
    workspace.reloadWorkspace();
    assert.equal(await workspace.restoreTrash(splitKey), true);
    assert.ok(privateStore.read(page).notes[onA.id]);
    assert.ok(privateStore.read(page).notes[onB.id]);

    // A live recreated note with the same id is never overwritten by a stale trash entry.
    const recreated = addRestoreNote(workspace, "# Recreated", restoreCard(600, 300, "a", user.id), user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([recreated.id]);
    const trashKey = workspace.workspace.trash.find(entry => entry.note.id === recreated.id).undoId;
    await updateStoredWorkspace(page, data => {
      const entry = data.trash.find(item => item.note.id === recreated.id);
      data.notes[recreated.id] = { ...structuredClone(entry.note), body: "# Recreated live", updatedAt: Date.now() };
      data.layout.cards[recreated.id] = restoreCard(620, 320, "a", user.id);
    });
    workspace.reloadWorkspace();
    const beforeConflict = privateStore.read(page);
    const conflictKey = beforeConflict.trash.find(entry => entry.note.id === recreated.id)?.undoId ?? trashKey;
    env.notifications.length = 0;
    assert.equal(await workspace.restoreTrash(conflictKey), false);
    const afterConflict = privateStore.read(page);
    assert.equal(afterConflict.notes[recreated.id].body, "# Recreated live");
    assert.deepEqual(afterConflict.layout.cards[recreated.id], restoreCard(620, 320, "a", user.id));
    assert.deepEqual(afterConflict, beforeConflict);
  });
});

test("private restore handles locks, canceled saves, concurrent occupants and dialog refusal", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    const note = addRestoreNote(workspace, "# Locked restore", restoreCard(100, 100, "a", user.id), user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([note.id]);
    const key = workspace.workspace.trash[0].undoId;
    const lock = new PrivateEditCoordinator({
      worldId: game.world.id, userId: user.id,
      workspacePageId: page.id, noteId: note.id
    });
    try {
      assert.equal(lock.acquire().ok, true);
      env.notifications.length = 0;
      assert.equal(await workspace.restoreTrash(key), false);
      assert.ok(privateStore.read(page).trash.some(entry => entry.note.id === note.id));
      assert.equal(env.notifications.at(-1)?.[1], t("JN.Lock.LockedAction"));
    } finally {
      lock.release();
      lock.dispose();
    }
    assert.equal(await workspace.restoreTrash(key), true);

    const canceled = addRestoreNote(workspace, "# Canceled", restoreCard(500, 100, "a", user.id), user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([canceled.id]);
    const canceledKey = workspace.workspace.trash.find(entry => entry.note.id === canceled.id).undoId;
    const originalUpdate = page.update.bind(page);
    page.update = async changes => {
      if (Object.keys(changes).some(key => key.endsWith(".workspace"))) return null;
      return originalUpdate(changes);
    };
    let canceledResult;
    try {
      canceledResult = await workspace.restoreTrash(canceledKey);
    } finally {
      page.update = originalUpdate;
    }
    assert.equal(canceledResult, false, "a canceled private save never claims success");
    assert.ok(privateStore.read(page).trash.some(entry => entry.note.id === canceled.id));
    assert.equal(privateStore.read(page).notes[canceled.id], undefined);
    assert.ok(workspace.workspace.trash.some(entry => entry.note.id === canceled.id),
      "local temporary trash remains after cancellation");

    const originalStoreSave = privateStore.save;
    privateStore.save = async () => false;
    let rejectedSave;
    try {
      rejectedSave = await workspace.restoreTrash(canceledKey);
    } finally {
      privateStore.save = originalStoreSave;
    }
    assert.equal(rejectedSave, false, "a rejected save callback is not success");
    assert.ok(workspace.workspace.trash.some(entry => entry.note.id === canceled.id));
    assert.ok(privateStore.read(page).trash.some(entry => entry.note.id === canceled.id));

    // A concurrent occupant saved by another tab is preserved; restore moves around it.
    const concurrentId = "ConcurrentOccupant01";
    await updateStoredWorkspace(page, data => {
      data.notes[concurrentId] = {
        ...structuredClone(data.trash.find(entry => entry.note.id === canceled.id).note),
        id: concurrentId, body: "# Concurrent occupant"
      };
      data.layout.cards[concurrentId] = restoreCard(500, 100, "a", user.id);
    });
    env.notifications.length = 0;
    const concurrentResult = await workspace.restoreTrash(canceledKey);
    assert.equal(concurrentResult, true);
    const afterConcurrent = privateStore.read(page);
    assert.deepEqual(afterConcurrent.layout.cards[concurrentId], restoreCard(500, 100, "a", user.id));
    assert.notDeepEqual(
      [afterConcurrent.layout.cards[canceled.id].x, afterConcurrent.layout.cards[canceled.id].y],
      [500, 100]
    );
    assert.equal(afterConcurrent.notes[concurrentId].body, "# Concurrent occupant");

    // Existing dialog callback stays open on placement refusal and warns ChooseDestination.
    const dialogNote = addRestoreNote(workspace, "# Dialog", restoreCard(100, 300, "gone", user.id), user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([dialogNote.id]);
    dialogs.length = 0;
    env.notifications.length = 0;
    await workspace.openTrash();
    const dialog = dialogs.at(-1);
    const element = document.createElement("div");
    element.innerHTML = dialog.content;
    let closed = false;
    dialog.render(null, { element, close() { closed = true; } });
    element.querySelector(".jn-trash-restore").click();
    assert.equal(await waitFor(() =>
      env.notifications.some(entry => entry[0] === "warn"
        && entry[1] === t("JN.Trash.ChooseBoard"))), true);
    assert.equal(closed, false, "the trash dialog stays open on placement refusal");
    assert.ok(privateStore.read(page).trash.some(entry => entry.note.id === dialogNote.id));

    await updateStoredWorkspace(page, data => {
      data.layout.subBoards.gone = restoreBoard(0, 0, 1200, 900, "Gone", user.id);
    });
    workspace.reloadWorkspace();
    dialogs.length = 0;
    await workspace.openTrash();
    const retryDialog = dialogs.at(-1);
    const retryElement = document.createElement("div");
    retryElement.innerHTML = retryDialog.content;
    let retryClosed = false;
    retryDialog.render(null, { element: retryElement, close() { retryClosed = true; } });
    retryElement.querySelector(".jn-trash-restore").click();
    assert.equal(await waitFor(() => retryClosed), true);
    assert.ok(privateStore.read(page).notes[dialogNote.id]);
  });
});

test("private trash dialog restores a group to a chosen board with sorted escaped options", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    const alphaId = "AlphaBoard000001";
    const betaId = "BetaBoard000001";
    const sameAId = "SameAaBoard0001";
    const sameBId = "SameBbBoard0002";
    const evilId = "EvilBoard000001";
    workspace.workspace.layout.subBoards = {
      [alphaId]: restoreBoard(0, 0, 1200, 900, "Alpha", user.id),
      [betaId]: restoreBoard(1400, 0, 1200, 900, "Beta", user.id),
      [sameAId]: restoreBoard(2800, 0, 1200, 900, "Same", user.id),
      [sameBId]: restoreBoard(4200, 0, 1200, 900, "Same", user.id),
      [evilId]: restoreBoard(5600, 0, 1200, 900, 'Zed <img src=x onerror=alert(1)> & "q"', user.id)
    };
    const first = addRestoreNote(workspace, "# Group one", restoreCard(100, 100, alphaId, user.id), user.id);
    const second = addRestoreNote(workspace, "# Group two", restoreCard(400, 100, alphaId, user.id), user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([first.id, second.id]);
    dialogs.length = 0;
    await workspace.openTrash();
    const element = document.createElement("div");
    document.body.append(element);
    element.innerHTML = dialogs.at(-1).content;
    let closed = false;
    dialogs.at(-1).render(null, { element, close() { closed = true; } });
    const select = element.querySelector("select.jn-trash-destination");
    assert.ok(select, "private trash has one destination select when entries exist");
    assert.equal(element.querySelectorAll("select").length, 1);
    const search = element.querySelector(".jn-trash-search");
    const results = element.querySelector(".jn-trash-results");
    assert.ok(search.compareDocumentPosition(select) & Node.DOCUMENT_POSITION_FOLLOWING);
    assert.ok(select.compareDocumentPosition(results) & Node.DOCUMENT_POSITION_FOLLOWING);
    assert.deepEqual([...select.options].map(option => [option.value, option.textContent]), [
      ["", t("JN.Trash.OriginalBoard")],
      [alphaId, "Alpha"],
      [betaId, "Beta"],
      [sameAId, "Same · SameAa"],
      [sameBId, "Same · SameBb"],
      [evilId, 'Zed <img src=x onerror=alert(1)> & "q"']
    ]);
    assert.equal(element.querySelector("img"), null, "malicious board name is escaped");
    select.value = betaId;
    search.value = "Group one";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(element.querySelector("select.jn-trash-destination"), select,
      "search preserves the destination control");
    assert.equal(select.value, betaId);
    element.querySelector(".jn-trash-restore").click();
    assert.equal(await waitFor(() => closed), true);
    const read = privateStore.read(page);
    assert.equal(read.trash.length, 0);
    assert.ok(read.notes[first.id]);
    assert.ok(read.notes[second.id]);
    const firstCard = read.layout.cards[first.id];
    const secondCard = read.layout.cards[second.id];
    assert.equal(firstCard.boardId, betaId);
    assert.equal(secondCard.boardId, betaId);
    assert.equal(secondCard.x - firstCard.x, 300);
    assert.equal(secondCard.y - firstCard.y, 0);
    assert.equal(pinOnRestoreBoard(firstCard, betaId, read.layout.subBoards), true);
    assert.equal(pinOnRestoreBoard(secondCard, betaId, read.layout.subBoards), true);
    element.remove();
  });
});

test("private trash dialog reports NoBoard for a missing saved board and keeps it recoverable", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    workspace.workspace.layout.subBoards = {
      AlphaBoard000001: restoreBoard(0, 0, 1200, 900, "Alpha", user.id)
    };
    const note = addRestoreNote(workspace, "# No board", restoreCard(100, 100, "AlphaBoard000001", user.id), user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([note.id]);
    await updateStoredWorkspace(page, data => { data.layout.subBoards = {}; });
    workspace.reloadWorkspace();
    dialogs.length = 0;
    env.notifications.length = 0;
    await workspace.openTrash();
    const element = document.createElement("div");
    document.body.append(element);
    element.innerHTML = dialogs.at(-1).content;
    let closed = false;
    dialogs.at(-1).render(null, { element, close() { closed = true; } });
    const select = element.querySelector("select.jn-trash-destination");
    assert.deepEqual([...select.options].map(option => [option.value, option.textContent]), [
      ["", t("JN.Trash.OriginalBoard")]
    ]);
    element.querySelector(".jn-trash-restore").click();
    assert.equal(await waitFor(() => env.notifications.some(entry =>
      entry[0] === "warn" && entry[1] === t("JN.Trash.NoBoard"))), true);
    assert.equal(env.notifications.some(entry => entry[1] === t("JN.Trash.ChooseBoard")), false);
    assert.equal(closed, false);
    const stored = privateStore.read(page);
    assert.equal(stored.notes[note.id], undefined);
    assert.equal(stored.layout.cards[note.id], undefined);
    assert.ok(stored.trash.some(entry => entry.note.id === note.id));
    element.remove();
  });
});

test("private trash dialog survives full and stale boards, guards double submit and keeps canceled writes", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    const alphaId = "AlphaBoard000001";
    const betaId = "BetaBoard000001";
    workspace.workspace.layout.subBoards = {
      [alphaId]: restoreBoard(0, 0, 1200, 900, "Alpha", user.id),
      [betaId]: restoreBoard(1400, 0, 1200, 900, "Beta", user.id)
    };
    const target = addRestoreNote(workspace, "# Target", restoreCard(100, 100, alphaId, user.id), user.id);
    const occupants = [1500, 1900, 2300].map((x, index) =>
      addRestoreNote(workspace, `# Occupant ${index}`, restoreCard(x, 220, betaId, user.id), user.id));
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([target.id]);
    await updateStoredWorkspace(page, data => {
      const columns = [1350, 1800, 2250];
      occupants.forEach((occupant, index) => {
        const card = data.layout.cards[occupant.id];
        card.x = columns[index];
        card.y = -300;
        card.sizing = { mode: "manual", width: 800, minHeight: 1600 };
        card.autoSizeOrigin = { x: columns[index] + 400, y: -300 };
      });
    });
    workspace.reloadWorkspace();
    const openDialog = async () => {
      dialogs.length = 0;
      await workspace.openTrash();
      const element = document.createElement("div");
      document.body.append(element);
      element.innerHTML = dialogs.at(-1).content;
      let closed = false;
      dialogs.at(-1).render(null, { element, close() { closed = true; } });
      return { element, isClosed: () => closed };
    };

    const view = await openDialog();
    const select = view.element.querySelector("select.jn-trash-destination");
    const search = view.element.querySelector(".jn-trash-search");
    select.value = betaId;
    search.value = "Target";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    env.notifications.length = 0;
    view.element.querySelector(".jn-trash-restore").click();
    assert.equal(await waitFor(() => env.notifications.some(entry =>
      entry[0] === "warn" && entry[1] === t("JN.Trash.ChooseBoard"))), true);
    assert.equal(view.isClosed(), false);
    assert.equal(select.value, betaId);
    assert.equal(search.value, "Target");
    assert.equal(privateStore.read(page).notes[target.id], undefined);
    assert.ok(privateStore.read(page).trash.some(entry => entry.note.id === target.id));

    await updateStoredWorkspace(page, data => { delete data.layout.subBoards[betaId]; });
    workspace.reloadWorkspace();
    env.notifications.length = 0;
    view.element.querySelector(".jn-trash-restore").click();
    assert.equal(await waitFor(() => env.notifications.some(entry =>
      entry[0] === "warn" && entry[1] === t("JN.Trash.ChooseBoard"))), true);
    assert.equal(view.isClosed(), false);
    assert.equal(privateStore.read(page).notes[target.id], undefined,
      "a stale selected board never falls back to the saved board");
    assert.equal(select.value, betaId);
    assert.equal(search.value, "Target");

    await updateStoredWorkspace(page, data => {
      data.layout.subBoards[betaId] = restoreBoard(3000, 1000, 1200, 900, "Beta", user.id);
    });
    workspace.reloadWorkspace();
    const originalRestore = workspace.restoreTrash.bind(workspace);
    let restoreCalls = 0;
    workspace.restoreTrash = (...args) => {
      restoreCalls += 1;
      return originalRestore(...args);
    };
    const button = view.element.querySelector(".jn-trash-restore");
    button.click();
    button.click();
    assert.equal(await waitFor(() => view.isClosed()), true);
    assert.equal(restoreCalls, 1, "double submit is guarded");
    const restored = privateStore.read(page);
    assert.ok(restored.notes[target.id]);
    assert.equal(restored.layout.cards[target.id].boardId, betaId);
    assert.equal(pinOnRestoreBoard(restored.layout.cards[target.id], betaId, restored.layout.subBoards), true);
    view.element.remove();
    workspace.restoreTrash = originalRestore;

    const canceled = addRestoreNote(workspace, "# Canceled", restoreCard(500, 300, alphaId, user.id), user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    await workspace.deleteNotes([canceled.id]);
    const originalUpdate = page.update.bind(page);
    page.update = async changes => {
      if (Object.keys(changes).some(key => key.endsWith(".workspace"))) return null;
      return originalUpdate(changes);
    };
    const currentRestore = workspace.restoreTrash.bind(workspace);
    let restoreFinished = false;
    workspace.restoreTrash = async (...args) => {
      const result = await currentRestore(...args);
      restoreFinished = true;
      return result;
    };
    try {
      const canceledView = await openDialog();
      env.notifications.length = 0;
      canceledView.element.querySelector(".jn-trash-restore").click();
      assert.equal(await waitFor(() => restoreFinished), true);
      assert.equal(canceledView.isClosed(), false, "a canceled write keeps the dialog open");
      assert.equal(env.notifications.some(entry =>
        entry[1] === t("JN.Trash.ChooseBoard") || entry[1] === t("JN.Trash.NoBoard")), false,
      "a canceled save is not mislabeled as a placement failure");
      assert.ok(privateStore.read(page).trash.some(entry => entry.note.id === canceled.id));
      assert.equal(privateStore.read(page).notes[canceled.id], undefined);
      canceledView.element.remove();
    } finally {
      page.update = originalUpdate;
      workspace.restoreTrash = currentRestore;
    }
  });
});

test("private visual-board history records create, rename, resize, move and delete with placement preflight", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    const note = addRestoreNote(workspace, "# Board history", restoreCard(100, 100, "a", user.id), user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    const onBoard = (action) => workspace.canvas.callbacks.onVisualBoard(action);

    assert.equal(await onBoard({ action: "rename", id: "a", name: "Quests" }), true);
    assert.equal(privateStore.read(page).layout.subBoards.a.name, "Quests");
    assert.equal(await workspace.undo(), true);
    assert.equal(privateStore.read(page).layout.subBoards.a.name, "A");
    assert.equal(await workspace.redo(), true);
    assert.equal(privateStore.read(page).layout.subBoards.a.name, "Quests");

    assert.equal(await onBoard({ action: "create", id: "c", board: restoreBoard(2800, 0, 1200, 900, "C", user.id) }), true);
    assert.equal(privateStore.read(page).layout.subBoards.c.createdBy, user.id);
    assert.equal(await workspace.undo(), true);
    assert.equal(privateStore.read(page).layout.subBoards.c, undefined);
    assert.equal(await workspace.redo(), true);
    assert.deepEqual(privateStore.read(page).layout.subBoards.c,
      restoreBoard(2800, 0, 1200, 900, "C", user.id));

    assert.equal(await onBoard({ action: "resize", id: "a", x: 0, y: 0, width: 1000, height: 900 }), true);
    assert.equal(privateStore.read(page).layout.subBoards.a.width, 1000);
    assert.equal(await workspace.undo(), true);
    assert.equal(privateStore.read(page).layout.subBoards.a.width, 1200);
    assert.equal(await workspace.redo(), true);
    assert.equal(privateStore.read(page).layout.subBoards.a.width, 1000);
    assert.equal(await workspace.undo(), true);
    assert.equal(privateStore.read(page).layout.subBoards.a.width, 1200);

    assert.equal(await onBoard({ action: "move", id: "a", dx: 20, dy: 30 }), true);
    let stored = privateStore.read(page);
    assert.deepEqual([stored.layout.subBoards.a.x, stored.layout.subBoards.a.y], [20, 30]);
    assert.deepEqual([stored.layout.cards[note.id].x, stored.layout.cards[note.id].y], [120, 130]);
    assert.deepEqual(stored.layout.cards[note.id].autoSizeOrigin, { x: 240, y: 130 });
    assert.equal(await workspace.undo(), true);
    stored = privateStore.read(page);
    assert.deepEqual([stored.layout.subBoards.a.x, stored.layout.subBoards.a.y], [0, 0]);
    assert.deepEqual([stored.layout.cards[note.id].x, stored.layout.cards[note.id].y], [100, 100]);
    assert.deepEqual(stored.layout.cards[note.id].autoSizeOrigin, { x: 220, y: 100 });
    assert.equal(stored.notes[note.id].body, "# Board history");
    assert.equal(await workspace.redo(), true);
    stored = privateStore.read(page);
    assert.deepEqual(stored.layout.cards[note.id].autoSizeOrigin, { x: 240, y: 130 });
    assert.equal(await workspace.undo(), true);

    // Redo delete must not remove a board that gained a member after Undo restored it.
    assert.equal(await onBoard({ action: "delete", id: "c" }), true);
    assert.equal(privateStore.read(page).layout.subBoards.c, undefined);
    assert.equal(await workspace.undo(), true);
    assert.ok(privateStore.read(page).layout.subBoards.c);
    await updateStoredWorkspace(page, data => {
      const occupant = privateStore.makeNote({
        body: "# Occupant", x: 3100, y: 100,
        cards: data.layout.cards, notes: data.notes, subBoards: data.layout.subBoards,
        requestedBoardId: "c"
      });
      data.notes[occupant.note.id] = occupant.note;
      data.layout.cards[occupant.note.id] = occupant.card;
    });
    workspace.reloadWorkspace();
    assert.equal(await workspace.redo(), false, "occupied board delete is refused on redo");
    assert.ok(privateStore.read(page).layout.subBoards.c);
    assert.ok(Object.values(privateStore.read(page).notes).some(item => item.body === "# Occupant"));
    await updateStoredWorkspace(page, data => {
      for (const [id, item] of Object.entries(data.notes)) {
        if (item.body === "# Occupant") {
          delete data.notes[id];
          delete data.layout.cards[id];
        }
      }
    });
    workspace.reloadWorkspace();
    assert.equal(await workspace.redo(), true);
    assert.equal(privateStore.read(page).layout.subBoards.c, undefined);
  });
});

test("private board move undo refuses to strand a new member and private trash undo refuses a moved board", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    const card = restoreCard(0, 100, "a", user.id, { autoSizeOrigin: { x: 30, y: 100 } });
    const note = addRestoreNote(workspace, "# Moved board", card, user.id);
    await persist(workspace, page);
    workspace.reloadWorkspace();
    assert.equal(await workspace.canvas.callbacks.onVisualBoard({
      action: "move", id: "a", dx: 200, dy: 0
    }), true);
    let stored = privateStore.read(page);
    assert.equal(stored.layout.subBoards.a.x, 200);
    assert.deepEqual(stored.layout.cards[note.id].autoSizeOrigin, { x: 230, y: 100 });
    await updateStoredWorkspace(page, data => {
      const newcomer = privateStore.makeNote({
        body: "# Newcomer", x: 1120, y: 450,
        cards: data.layout.cards, notes: data.notes, subBoards: data.layout.subBoards,
        requestedBoardId: "a"
      });
      data.notes[newcomer.note.id] = newcomer.note;
      data.layout.cards[newcomer.note.id] = newcomer.card;
    });
    workspace.reloadWorkspace();
    env.notifications.length = 0;
    assert.equal(await workspace.undo(), false, "undo move would strand the new member");
    stored = privateStore.read(page);
    assert.equal(stored.layout.subBoards.a.x, 200);
    assert.deepEqual(stored.layout.cards[note.id].autoSizeOrigin, { x: 230, y: 100 });
    assert.equal(env.notifications.at(-1)?.[1], t("JN.History.Stale"));
    assert.equal(workspace.canvasHistoryState().canUndo, true);
    await updateStoredWorkspace(page, data => {
      for (const [id, item] of Object.entries(data.notes)) {
        if (item.body === "# Newcomer") {
          delete data.notes[id];
          delete data.layout.cards[id];
        }
      }
    });
    workspace.reloadWorkspace();
    assert.equal(await workspace.undo(), true);
    stored = privateStore.read(page);
    assert.equal(stored.layout.subBoards.a.x, 0);
    assert.deepEqual(stored.layout.cards[note.id].autoSizeOrigin, { x: 30, y: 100 });

    // Trash on a boarded note: a concurrent board move makes restoring undo placement invalid.
    assert.equal(await workspace.deleteNotes([note.id]), true);
    assert.ok(privateStore.read(page).trash.some(entry => entry.note.id === note.id));
    await updateStoredWorkspace(page, data => {
      data.layout.subBoards.a = restoreBoard(3000, 2000, 1200, 900, "A", user.id);
    });
    workspace.reloadWorkspace();
    env.notifications.length = 0;
    assert.equal(await workspace.undo(), false, "trash undo never relocates or resurrects off-board");
    stored = privateStore.read(page);
    assert.equal(stored.notes[note.id], undefined);
    assert.ok(stored.trash.some(entry => entry.note.id === note.id));
    assert.equal(env.notifications.at(-1)?.[1], t("JN.History.Stale"));
    assert.equal(workspace.canvasHistoryState().canUndo, true);
    await updateStoredWorkspace(page, data => {
      data.layout.subBoards.a = restoreBoard(0, 0, 1200, 900, "A", user.id);
    });
    workspace.reloadWorkspace();
    assert.equal(await workspace.undo(), true);
    stored = privateStore.read(page);
    assert.ok(stored.notes[note.id]);
    assert.equal(stored.notes[note.id].body, "# Moved board");
    assert.equal(stored.layout.cards[note.id].boardId, "a");
    assert.deepEqual(stored.layout.cards[note.id].autoSizeOrigin, { x: 30, y: 100 });
  });
});

test("private replay respects locks and permission, converges without duplicate mutation and rejects failed board actions", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    await updateStoredWorkspace(page, data => {
      data.layout.subBoards = restoreBoards(user.id);
      const made = privateStore.makeNote({
        body: "# Private replay", x: 100, y: 100,
        cards: data.layout.cards, notes: data.notes, subBoards: data.layout.subBoards,
        requestedBoardId: "a"
      });
      data.notes[made.note.id] = made.note;
      data.layout.cards[made.note.id] = made.card;
    });
    workspace.reloadWorkspace();
    const noteId = Object.keys(workspace.workspace.notes)[0];
    const beforeBoard = structuredClone(privateStore.read(page).layout.subBoards);
    const revBefore = privateStore.flags(page).rev;
    const overlap = await workspace.canvas.callbacks.onVisualBoard({
      action: "create", id: "overlap", board: restoreBoard(1000, 0, 1200, 900, "Overlap", user.id)
    });
    assert.equal(overlap, false);
    assert.equal(workspace.canvasHistoryState().canUndo, false);
    assert.equal(privateStore.flags(page).rev, revBefore);
    const lock = new PrivateEditCoordinator({
      worldId: game.world.id, userId: user.id, workspacePageId: page.id, noteId
    });
    try {
      assert.equal(lock.acquire().ok, true);
      assert.equal(await workspace.canvas.callbacks.onVisualBoard({
        action: "move", id: "a", dx: 20, dy: 30
      }), false, "locked member rejects the board action");
      assert.equal(workspace.canvasHistoryState().canUndo, false);
      assert.deepEqual(privateStore.read(page).layout.subBoards, beforeBoard);
      assert.equal(privateStore.flags(page).rev, revBefore);
    } finally { lock.release(); lock.dispose(); }

    assert.equal(await workspace.moveCard(noteId, 300, 300), true);
    assert.equal(workspace.canvasHistoryState().canUndo, true);
    const otherTab = new PrivateEditCoordinator({
      worldId: game.world.id, userId: user.id, workspacePageId: page.id, noteId
    });
    try {
      assert.equal(otherTab.acquire().ok, true);
      assert.equal(await workspace.undo(), false);
      assert.equal(workspace.canvasHistoryState().canUndo, true);
      assert.equal(privateStore.read(page).layout.cards[noteId].x, 300);
    } finally { otherTab.release(); otherTab.dispose(); }

    const previousUser = game.user;
    game.user = other;
    try {
      assert.equal(await workspace.undo(), false, "a different user cannot spend the owner's history");
    } finally { game.user = previousUser; }
    assert.equal(workspace.canvasHistoryState().canUndo, true);

    const originalSave = privateStore.save;
    privateStore.save = async () => false;
    try {
      assert.equal(await workspace.undo(), false, "a rejected save consumes no history");
      assert.equal(workspace.canvasHistoryState().canUndo, true);
      assert.equal(privateStore.read(page).layout.cards[noteId].x, 300);
    } finally { privateStore.save = originalSave; }
    assert.equal(await workspace.undo(), true);
    assert.equal(privateStore.read(page).layout.cards[noteId].x, 100);
    assert.equal(privateStore.read(page).notes[noteId].body, "# Private replay");

    assert.equal(await workspace.moveCard(noteId, 500, 500), true);
    let interrupted = false;
    privateStore.save = async (...args) => {
      const result = await originalSave.apply(privateStore, args);
      if (!interrupted) {
        interrupted = true;
        throw new Error("lost acknowledgement");
      }
      return result;
    };
    let retrySaves = 0;
    try {
      env.notifications.length = 0;
      assert.equal(await workspace.undo(), false);
      assert.equal(interrupted, true);
      assert.equal(privateStore.read(page).layout.cards[noteId].x, 100,
        "the interrupted save actually landed the desired state");
      assert.equal(workspace.canvasHistoryState().canUndo, true);
      assert.equal(env.notifications.at(-1)?.[1], t("JN.History.Failed"));
      privateStore.save = async (...args) => {
        retrySaves += 1;
        return originalSave.apply(privateStore, args);
      };
      assert.equal(await workspace.undo(), true, "retry converges on the desired state");
      assert.equal(retrySaves, 0, "convergence performs no duplicate write");
      assert.equal(workspace.canvasHistoryState().canUndo, false);
      assert.equal(workspace.canvasHistoryState().canRedo, true);
      assert.equal(privateStore.read(page).layout.cards[noteId].x, 100);
      assert.equal(privateStore.read(page).notes[noteId].body, "# Private replay");
    } finally { privateStore.save = originalSave; }
  });
});

test("private board move refuses new members in overlapping corks and reassigned members; edge resize keeps positions", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    const note = addRestoreNote(workspace, "# Private board move", restoreCard(100, 100, "a", user.id), user.id);
    workspace.workspace.layout.pins.p = { x: 400, y: 400, noteId: "", isDefault: false, boardId: "a" };
    workspace.workspace.layout.labels.l = {
      x: 500, y: 500, noteId: "", stamp: "", text: "Keep", size: 14, color: "", boardId: "a"
    };
    await privateStore.save(page, workspace.workspace, privateStore.flags(page).rev, { history: false });
    workspace.reloadWorkspace();

    assert.equal(await workspace.canvas.callbacks.onVisualBoard({
      action: "move", id: "a", dx: 40, dy: 30
    }), true);
    let stored = privateStore.read(page);
    assert.deepEqual([stored.layout.subBoards.a.x, stored.layout.subBoards.a.y], [40, 30]);
    assert.deepEqual([stored.layout.cards[note.id].x, stored.layout.cards[note.id].y], [140, 130]);
    assert.deepEqual(stored.layout.cards[note.id].autoSizeOrigin, { x: 260, y: 130 });
    assert.deepEqual([stored.layout.pins.p.x, stored.layout.pins.p.y], [440, 430]);
    assert.deepEqual([stored.layout.labels.l.x, stored.layout.labels.l.y], [540, 530]);
    assert.equal(workspace.canvasHistoryState().canUndo, true);

    await updateStoredWorkspace(page, data => {
      const newcomer = privateStore.makeNote({
        body: "# New occupant", x: 300, y: 300,
        cards: data.layout.cards, notes: data.notes, subBoards: data.layout.subBoards,
        requestedBoardId: "a"
      });
      data.notes[newcomer.note.id] = newcomer.note;
      data.layout.cards[newcomer.note.id] = newcomer.card;
      data.layout.pins.newPin = { x: 300, y: 300, noteId: "", isDefault: false, boardId: "a" };
      data.layout.labels.newLabel = {
        x: 300, y: 300, noteId: "", stamp: "", text: "New", size: 14, color: "", boardId: "a"
      };
    });
    workspace.reloadWorkspace();
    env.notifications.length = 0;
    assert.equal(await workspace.undo(), false, "new members inside both corks block board undo");
    stored = privateStore.read(page);
    assert.deepEqual([stored.layout.subBoards.a.x, stored.layout.subBoards.a.y], [40, 30]);
    assert.deepEqual([stored.layout.cards[note.id].x, stored.layout.cards[note.id].y], [140, 130]);
    assert.equal(stored.layout.labels.l.text, "Keep");
    assert.equal(env.notifications.at(-1)?.[1], t("JN.History.Stale"));
    assert.equal(workspace.canvasHistoryState().canUndo, true);

    await updateStoredWorkspace(page, data => {
      for (const [id, item] of Object.entries(data.notes)) {
        if (item.body === "# New occupant") {
          delete data.notes[id];
          delete data.layout.cards[id];
        }
      }
      delete data.layout.pins.newPin;
      delete data.layout.labels.newLabel;
    });
    workspace.reloadWorkspace();
    assert.equal(await workspace.undo(), true, "removing new members allows safe retry");
    stored = privateStore.read(page);
    assert.deepEqual([stored.layout.subBoards.a.x, stored.layout.subBoards.a.y], [0, 0]);
    assert.deepEqual([stored.layout.cards[note.id].x, stored.layout.cards[note.id].y], [100, 100]);
    assert.deepEqual(stored.layout.cards[note.id].autoSizeOrigin, { x: 220, y: 100 });
    assert.deepEqual([stored.layout.pins.p.x, stored.layout.pins.p.y], [400, 400]);
    assert.deepEqual([stored.layout.labels.l.x, stored.layout.labels.l.y], [500, 500]);

    assert.equal(await workspace.redo(), true);
    await updateStoredWorkspace(page, data => {
      data.layout.cards[note.id].boardId = "b";
    });
    workspace.reloadWorkspace();
    assert.equal(await workspace.undo(), false, "reassigned recorded member blocks board undo");
    stored = privateStore.read(page);
    assert.equal(stored.layout.subBoards.a.x, 40);
    assert.equal(stored.layout.cards[note.id].boardId, "b");
    assert.equal(workspace.canvasHistoryState().canUndo, true);
    await updateStoredWorkspace(page, data => {
      data.layout.cards[note.id].boardId = "a";
    });
    workspace.reloadWorkspace();
    assert.equal(await workspace.undo(), true);
    assert.equal(privateStore.read(page).layout.subBoards.a.x, 0);

    assert.equal(await workspace.canvas.callbacks.onVisualBoard({
      action: "resize", id: "a", x: 200, y: 0, width: 1000, height: 900
    }), true);
    stored = privateStore.read(page);
    assert.deepEqual(
      [stored.layout.subBoards.a.x, stored.layout.subBoards.a.width,
        stored.layout.cards[note.id].x, stored.layout.cards[note.id].autoSizeOrigin.x,
        stored.layout.pins.p.x],
      [200, 1000, 100, 220, 400]);
    assert.equal(await workspace.undo(), true);
    stored = privateStore.read(page);
    assert.deepEqual(
      [stored.layout.subBoards.a.x, stored.layout.subBoards.a.width,
        stored.layout.cards[note.id].x, stored.layout.cards[note.id].autoSizeOrigin.x,
        stored.layout.pins.p.x, stored.layout.labels.l.text],
      [0, 1200, 100, 220, 400, "Keep"]);
    assert.equal(await workspace.redo(), true);
    stored = privateStore.read(page);
    assert.deepEqual(
      [stored.layout.subBoards.a.x, stored.layout.subBoards.a.width,
        stored.layout.cards[note.id].x, stored.layout.cards[note.id].autoSizeOrigin.x,
        stored.layout.pins.p.x],
      [200, 1000, 100, 220, 400]);
  });
});

test("private board replay verifies durable fresh state before consuming an already-desired cached page", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    await updateStoredWorkspace(page, data => {
      data.layout.subBoards = restoreBoards(user.id);
      const made = privateStore.makeNote({
        body: "# Durable board", x: 100, y: 100,
        cards: data.layout.cards, notes: data.notes, subBoards: data.layout.subBoards,
        requestedBoardId: "a"
      });
      data.notes[made.note.id] = made.note;
      data.layout.cards[made.note.id] = made.card;
    });
    workspace.reloadWorkspace();
    const noteId = Object.keys(workspace.workspace.notes)[0];
    const beforeRaw = privateStore.flags(page).workspace;
    assert.equal(await workspace.canvas.callbacks.onVisualBoard({
      action: "move", id: "a", dx: 200, dy: 0
    }), true);
    const moved = privateStore.read(page);
    assert.equal(moved.layout.subBoards.a.x, 200);
    assert.equal(moved.layout.cards[noteId].x, 300);

    const durable = {
      id: page.id, _id: page._id, name: page.name, type: page.type, parent: page.parent,
      ownership: structuredClone(page.ownership), flags: structuredClone(page.flags),
      system: structuredClone(page.system),
      async update() { throw new Error("detached snapshot must not be updated"); }
    };
    // The live embedded page is cached at the desired pre-move state while the durable snapshot
    // still holds the moved board. Consuming without a fresh durable check would lose the undo.
    page.flags["fvtt-journalinator"].private.workspace = beforeRaw;
    const originalUpdate = page.update;
    page.update = async function (changes) {
      const result = await originalUpdate.call(this, changes);
      durable.flags = structuredClone(this.flags);
      durable.ownership = structuredClone(this.ownership);
      durable.system = structuredClone(this.system);
      return result;
    };
    const originalDatabase = globalThis.JournalEntryPage.database;
    try {
      globalThis.JournalEntryPage.database = {
        async get() { throw new Error("fresh private read failed"); }
      };
      env.notifications.length = 0;
      assert.equal(await workspace.undo(), false, "fresh read failure is not proof of success");
      assert.equal(workspace.canvasHistoryState().canUndo, true);
      assert.equal(env.notifications.at(-1)?.[1], t("JN.History.Failed"));
      assert.equal(
        JSON.parse(durable.flags["fvtt-journalinator"].private.workspace).layout.subBoards.a.x,
        200, "the durable board was not consumed or rewritten on failed fresh verification"
      );

      globalThis.JournalEntryPage.database = {
        async get() { return [durable]; }
      };
      assert.equal(await workspace.undo(), true, "fresh durable board state drives the replay");
      const finalWorkspace = JSON.parse(
        durable.flags["fvtt-journalinator"].private.workspace
      );
      assert.equal(finalWorkspace.layout.subBoards.a.x, 0);
      assert.equal(finalWorkspace.layout.cards[noteId].x, 100);
      assert.equal(finalWorkspace.notes[noteId].body, "# Durable board");
      assert.equal(privateStore.read(page).layout.subBoards.a.x, 0);
      assert.equal(workspace.canvasHistoryState().canUndo, false);
      assert.equal(workspace.canvasHistoryState().canRedo, true);
    } finally {
      page.update = originalUpdate;
      if (originalDatabase === undefined) delete globalThis.JournalEntryPage.database;
      else globalThis.JournalEntryPage.database = originalDatabase;
    }
  });
});

test("private board delete no-op convergence after a lost acknowledgement does not duplicate a save", async () => {
  await withRestoreWorkspace(async ({ user, page, workspace }) => {
    await updateStoredWorkspace(page, data => {
      data.layout.subBoards = restoreBoards(user.id);
    });
    workspace.reloadWorkspace();
    assert.equal(await workspace.canvas.callbacks.onVisualBoard({
      action: "create", id: "c", board: restoreBoard(2800, 0, 1200, 900, "C", user.id)
    }), true);
    assert.equal(await workspace.canvas.callbacks.onVisualBoard({
      action: "delete", id: "c"
    }), true);
    assert.equal(await workspace.undo(), true);
    assert.ok(privateStore.read(page).layout.subBoards.c);

    const originalSave = privateStore.save;
    let interrupted = false;
    privateStore.save = async (...args) => {
      const result = await originalSave.apply(privateStore, args);
      if (!interrupted) {
        interrupted = true;
        throw new Error("lost board delete acknowledgement");
      }
      return result;
    };
    let retrySaves = 0;
    try {
      env.notifications.length = 0;
      assert.equal(await workspace.redo(), false);
      assert.equal(interrupted, true);
      assert.equal(privateStore.read(page).layout.subBoards.c, undefined,
        "the interrupted board delete actually landed");
      assert.equal(workspace.canvasHistoryState().canRedo, true);
      assert.equal(env.notifications.at(-1)?.[1], t("JN.History.Failed"));
      privateStore.save = async (...args) => {
        retrySaves += 1;
        return originalSave.apply(privateStore, args);
      };
      assert.equal(await workspace.redo(), true, "already-desired missing board converges");
      assert.equal(retrySaves, 0, "no duplicate private save on convergence");
      assert.equal(privateStore.read(page).layout.subBoards.c, undefined);
      assert.equal(workspace.canvasHistoryState().canRedo, false);
      assert.equal(workspace.canvasHistoryState().canUndo, true);
    } finally { privateStore.save = originalSave; }
  });
});

test("pending desk offer stays beside the active private desk and switches after acceptance", async () => {
  const user = freshUser();
  const previousUser = game.user;
  game.user = user;
  const active = await createPageFor(user);
  let offer = null;
  let second = null;
  const { app, host, redraw } = await mountJournalApp();
  try {
    app.rendered = true;
    app._setView("private");
    await redraw();
    assert.ok(host.querySelector(".jn-private-body .jn-canvas"), "the active desk is mounted");
    assert.equal(host.querySelector(".jn-private-offer"), null);

    offer = await privateStore.createStored();
    await privateStore.assign(offer, user.id);
    assert.equal(await waitFor(() => Boolean(host.querySelector(".jn-private-offer"))), true,
      "the pending offer appears without replacing the active desk");
    assert.equal(app._privateWorkspace().page?.id, active.id);
    assert.ok(host.querySelector(".jn-private-body .jn-canvas"),
      "the player keeps using the active desk while deciding");
    assert.equal(host.querySelector(".jn-private-gate"), null,
      "an active desk is not replaced by the pending-only gate");
    assert.ok(host.querySelector(".jn-private-offer .jn-private-accept"));
    assert.ok(host.querySelector(".jn-private-offer .jn-private-decline"));
    assert.match(host.querySelector(".jn-private-offer").textContent, /Private desk offer/);
    assert.ok(host.querySelector(".jn-private-offer").textContent.includes(offer.name));

    await privateStore.decline(offer, user.id);
    assert.equal(await waitFor(() => !host.querySelector(".jn-private-offer")), true,
      "declining removes the offer");
    assert.equal(app._privateWorkspace().page?.id, active.id);
    assert.equal(privateStore.isStored(offer), true);

    second = await privateStore.createStored();
    await privateStore.assign(second, user.id);
    assert.equal(await waitFor(() => Boolean(host.querySelector(".jn-private-offer"))), true);
    await privateStore.accept(second, user.id);
    assert.equal(await waitFor(() => app._privateWorkspace().page?.id === second.id
      && !host.querySelector(".jn-private-offer")), true,
      "accepting activates the offered desk and clears the offer");
    assert.equal(privateStore.isStored(active), true,
      "the replaced active desk returns to storage");
  } finally {
    await app._onClose?.();
    game.user = previousUser;
    host.remove();
    for (const page of [active, offer, second]) {
      if (page && privateStore.findById(page.id)) {
        await privateStore.remove(page).catch(() => {});
      }
    }
  }
});
