/**
 * Bounded UI smoke test.
 *
 * The focus here is integration between the real JournalApp/JournalCanvas/NoteEditor and the
 * fake Foundry client: mount, card rendering, creation, the in-place editor, whole-note lock
 * presentation, the history dialog and a private canvas. Detailed gesture and editor behaviour
 * lives in the focused jsdom suites; this file intentionally avoids the removed vault, secret,
 * block, note-kind and location surfaces.
 */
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

const { installFoundry, makeContainers, makeUser } = await import("../fake-foundry.mjs");
const gm = makeUser("SmokeGM0000000001", { isGM: true, name: "GM" });
const player = makeUser("SmokePlayer000001", { name: "Player" });
const env = installFoundry({ user: gm, users: [gm, player] });
await makeContainers(env);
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

const socket = await import("../../scripts/socket.mjs");
const edit = await import("../../scripts/edit-session.mjs");
const { notesStore } = await import("../../scripts/store/notes-store.mjs");
const { privateStore } = await import("../../scripts/store/private-store.mjs");
const { default: JournalApp } = await import("../../scripts/app/journal-app.mjs");
const { default: PrivateWorkspace } = await import("../../scripts/app/private-workspace.mjs");
socket.registerSocket();

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, timeoutMs = 1500) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) return false;
    await sleep(5);
  }
  return true;
}

async function createNote(body, { x = 20, y = 20, layout = "plain" } = {}) {
  const reply = await socket.requestEditReply({
    type: "createNote", body, layout, skin: SKIN, x, y, requestEdit: false
  });
  assert.equal(reply.type, "noteCreated");
  return reply.noteId;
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
  // The fake ApplicationV2 only stubs Foundry's public render(); point the app's own re-renders
  // at the same explicit render pass the test uses for the initial mount.
  app.render = redraw;
  await redraw();
  return { app, host, redraw };
}

function closeApp(app, host) {
  app._onClose?.();
  host?.remove();
}

test("the app mounts shared v2 cards and exposes no removed vault, secret or kind controls", async () => {
  const noteId = await createNote("# Smoke tavern\n\nA warm room.");
  const { app, host } = await mountApp();
  try {
    const card = host.querySelector(`.jn-card[data-id="${noteId}"]`);
    assert.ok(card, "the v2 note renders on the shared canvas");
    assert.equal(card.querySelector(".jn-note-title")?.textContent, "Smoke tavern");
    assert.match(card.querySelector(".jn-note-body")?.textContent ?? "", /A warm room/);
    assert.equal(card.querySelector(".jn-card-block"), null, "no legacy block DOM");
    assert.equal(host.querySelector(".journalinator-stats"), null);
    assert.equal(host.querySelector(".journalinator-kind"), null);
    assert.equal(host.querySelector(".journalinator-vault"), null);
    assert.equal(host.querySelector('[data-action="location"]'), null);
    assert.equal(host.querySelector(".jn-secret"), null);
    assert.equal(host.querySelectorAll(".jn-format-notice").length, 0,
      "current data never shows the incompatible-format notice");
  } finally {
    closeApp(app, host);
  }
});

test("empty-board double-click creates one ordinary note directly and mounts the in-place editor", async () => {
  const before = notesStore.getAllNotes().length;
  const { app, host } = await mountApp();
  try {
    const canvas = host.querySelector(".jn-canvas");
    assert.ok(canvas);
    canvas.dispatchEvent(new MouseEvent("dblclick", {
      bubbles: true, cancelable: true, clientX: 500, clientY: 350
    }));
    assert.equal(document.querySelector(".jn-creation-picker"), null,
      "double-click bypasses any chooser");
    const opened = await waitFor(() => host.querySelector(".jn-source-input"));
    assert.equal(opened, true, "ordinary creation mounts the in-place Markdown editor");
    assert.equal(notesStore.getAllNotes().length, before + 1);
    const created = notesStore.getAllNotes().at(-1);
    assert.equal(created.system.schemaVersion, 2);
    assert.equal(created.name, `jn-note-${created.id}`);
    assert.equal(created.system.body, "");
    assert.equal(created.system.creationTypeId, "blank");
    const card = host.querySelector(`.jn-card[data-id="${created.id}"]`);
    assert.ok(card.classList.contains("jn-editing"));
    const textarea = card.querySelector(".jn-source-input");
    assert.ok(textarea);
    assert.equal(textarea.value, "");
    assert.equal(textarea.selectionStart, 0);
    assert.equal(card.querySelector(".jn-editor-toolbar"), null,
      "R4 has no horizontal paper toolbar");
    assert.equal(card.querySelector(".jn-editor-add-title"), null);

    document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    await waitFor(() => host.querySelector(".jn-source-input") === null);
    const sharedCanvas = app._sharedCanvas();
    const boardRect = sharedCanvas.root.getBoundingClientRect();
    host.querySelector(".jn-canvas").dispatchEvent(new MouseEvent("dblclick", {
      bubbles: true, cancelable: true,
      clientX: boardRect.left + sharedCanvas.view.x + 900 * sharedCanvas.view.k,
      clientY: boardRect.top + sharedCanvas.view.y + 500 * sharedCanvas.view.k
    }));
    assert.equal(document.querySelector(".jn-creation-picker"), null,
      "a second direct double-click creates without a chooser");
    const secondEditing = await waitFor(() =>
      notesStore.getAllNotes().length === before + 2 && host.querySelector(".jn-card .jn-source-input"));
    assert.equal(secondEditing, true, "the second ordinary creation opens in place immediately");
    const second = notesStore.getAllNotes().at(-1);
    assert.equal(second.system.body, "");
    const secondTextarea = host.querySelector(`.jn-card[data-id="${second.id}"] .jn-source-input`);
    assert.equal(secondTextarea?.value, "");
    assert.equal(secondTextarea?.selectionStart, 0);
  } finally {
    app._onClose?.();
    host.remove();
  }
});

test("the New note button is one direct create control without a chevron menu", async () => {
  const before = notesStore.getAllNotes().length;
  const { app, host } = await mountApp();
  try {
    assert.equal(host.querySelector(".jn-note-split"), null);
    assert.equal(host.querySelector(".journalinator-new-menu"), null);

    host.querySelector(".journalinator-new").click();
    assert.equal(document.querySelector(".jn-creation-picker"), null,
      "the button arms placement without opening a menu");
    const canvas = host.querySelector(".jn-canvas");
    assert.equal(canvas.dataset.placingNote, "true");
    canvas.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, button: 0, clientX: 420, clientY: 320
    }));
    assert.equal(await waitFor(() => notesStore.getAllNotes().length === before + 1), true);
    const created = notesStore.getAllNotes().at(-1);
    assert.equal(created.system.creationTypeId, "blank");
    assert.equal(created.system.body, "");
    assert.equal(host.querySelector(".journalinator-new").getAttribute("aria-pressed"), "true",
      "the Note tool stays armed after placing");

    host.querySelector(".journalinator-new").dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true
    }));
    assert.equal(document.querySelector(".jn-creation-picker"), null,
      "right-clicking the note button opens no creation menu");
    const count = notesStore.getAllNotes().length;
    await sleep(20);
    assert.equal(notesStore.getAllNotes().length, count);
  } finally {
    closeApp(app, host);
  }
});

test("the compact tool rail keeps canvas history beside the inspector", async () => {
  const { app, host } = await mountApp();
  try {
    const rail = host.querySelector(".journalinator-toolrail");
    assert.ok(rail);
    assert.equal(rail.getAttribute("role"), "toolbar");
    assert.equal(rail.getAttribute("aria-orientation"), "vertical");
    assert.equal(rail.querySelector(".jn-toolbar-fold"), null);
    assert.ok(rail.querySelector(".journalinator-new"), "note creation remains reachable");
    const history = host.querySelector(".jn-canvas-history-actions");
    assert.ok(history, "canvas history remains reachable outside the rail");
    assert.equal(rail.contains(history), false);
    assert.ok(history.querySelector(".jn-canvas-undo"));
    assert.equal(history.querySelector(".jn-canvas-redo").disabled, true);
  } finally { closeApp(app, host); }
});

test("the rail groups tools in order with appearance and trash pinned at the bottom", async () => {
  const { app, host } = await mountApp();
  try {
    const groups = [...host.querySelectorAll(".jn-rail-groups > .jn-toolbar-group")];
    assert.ok(groups.length >= 3);
    const labels = groups.map(group => [...group.querySelectorAll("button, summary")]
      .map(button => button.className).join(" "));
    assert.match(labels[0], /journalinator-new/);
    assert.match(labels[0], /journalinator-add-pin/);
    assert.match(labels[0], /journalinator-sub-board/);
    assert.match(labels[1], /journalinator-laser/);
    assert.match(labels[2], /jn-search-trigger/);
    assert.doesNotMatch(labels[2], /journalinator-fit/);
    assert.equal(host.querySelector(".journalinator-fit, .journalinator-private-fit"), null);
    const bottom = host.querySelector(".jn-rail-bottom");
    assert.ok(bottom.querySelector(".journalinator-appearance, .journalinator-theme"));
    assert.ok(bottom.querySelector(".journalinator-trash"));
  } finally { closeApp(app, host); }
});


test("a remote whole-note lease shows the lock badge and refuses to mount a second editor", async () => {
  const noteId = await createNote("# Locked smoke\n\nRead only");
  edit.applyLeaseChanged({
    noteId,
    lease: {
      noteId, userId: player.id, userName: "Player", userColor: "#888888",
      clientSessionId: "player-other-tab", leaseToken: "smoke-peer-token", revision: 0
    }
  });
  const { app, host } = await mountApp();
  try {
    const card = host.querySelector(`.jn-card[data-id="${noteId}"]`);
    assert.ok(card);
    assert.equal(card.querySelector(".jn-lock-badge").hidden, false);
    assert.equal(card.querySelector(".jn-lock-text").textContent, "Player is editing");
    card.dispatchEvent(new MouseEvent("dblclick", {
      bubbles: true, cancelable: true, clientX: 10, clientY: 10
    }));
    await sleep(20);
    assert.equal(host.querySelector(".jn-source-input"), null,
      "the locked note cannot open an editor");
  } finally {
    edit.applyLeaseChanged({ noteId, lease: null });
    closeApp(app, host);
  }
});

test("selecting a card exposes the direct right-edge controls and History opens the shared dialog", async () => {
  const noteId = await createNote("# History smoke\n\nVersion one");
  const { app, host } = await mountApp();
  try {
    const card = host.querySelector(`.jn-card[data-id="${noteId}"]`);
    card.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, button: 0, clientX: 40, clientY: 40
    }));
    host.querySelector(".jn-canvas").dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, button: 0, clientX: 40, clientY: 40
    }));
    const bar = host.querySelector(".jn-note-controls");
    assert.equal(bar.hidden, false);
    const actions = [...bar.querySelectorAll(":scope > .jn-note-control, :scope > .jn-note-control-wrap > .jn-note-control")]
      .map(button => button.dataset.action);
    assert.deepEqual(actions, [
      "text", "layer", "stamp", "send", "history", "delete"
    ]);
    assert.equal(bar.querySelector('[data-action="material"]'), null);
    assert.equal(bar.querySelector('[data-action="effects"]'), null);
    assert.equal(bar.querySelector('[data-action="preset"]'), null);
    assert.equal(bar.querySelector('[data-action="auto"]'), null);
    assert.equal(bar.querySelector('[data-action="type"]'), null);
    assert.equal(bar.querySelector('[data-action="layout"]'), null);
    assert.equal(bar.querySelector('[data-action="edit"]'), null);
    assert.equal(bar.querySelector('[data-action="appearance"]'), null);
    assert.equal(bar.querySelector('[data-action="more"]'), null);
    assert.ok(bar.querySelector('[data-action="send"]'));
    assert.equal(bar.querySelector('[data-action="copy"]'), null);
    bar.querySelector('[data-action="history"]').click();
    const dialog = document.querySelector(".jn-history-dialog");
    assert.ok(dialog, "the history dialog is current UI");
    assert.match(dialog.textContent, /Note history/);
    dialog.querySelector(".jn-history-close").click();
    assert.equal(document.querySelector(".jn-history-dialog"), null);
  } finally {
    closeApp(app, host);
  }
});

test("a private workspace mounts v2 cards with derived titles and no shared-note name", async () => {
  const page = await privateStore.createFor(gm);
  const workspace = privateStore.read(page);
  const made = privateStore.makeNote({
    body: "# Private smoke\n\nWorkspace body", x: 200, y: 200,
    cards: workspace.layout.cards, subBoards: workspace.layout.subBoards
  });
  workspace.notes[made.note.id] = made.note;
  workspace.layout.cards[made.note.id] = made.card;
  await privateStore.save(page, workspace, privateStore.flags(page).rev ?? 0);

  const privateWorkspace = new PrivateWorkspace({});
  privateWorkspace.setPage(page);
  const slot = document.createElement("div");
  slot.style.width = "900px";
  slot.style.height = "700px";
  document.body.append(slot);
  try {
    privateWorkspace.renderInto(slot);
    const card = slot.querySelector(`.jn-card[data-id="${made.note.id}"]`);
    assert.ok(card, "private cards use the shared v2 card view");
    assert.equal(card.querySelector(".jn-note-title")?.textContent, "Private smoke");
    assert.equal(card.dataset.id, made.note.id);
    assert.equal(slot.textContent.includes(`jn-note-${made.note.id}`), false,
      "the internal page name is never shown");
  } finally {
    await privateWorkspace.editor?.close?.().catch(() => {});
    privateWorkspace.destroy();
    slot.remove();
    await page.delete?.();
  }
});
