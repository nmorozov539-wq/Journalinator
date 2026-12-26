import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const STRINGS = {
  "JN.Selection.Toolbar": "Selection tools",
  "JN.Selection.Edit": "Edit",
  "JN.Selection.AddImage": "Add image",
  "JN.Stamp.Add": "Place a stamp",
  "JN.Selection.Size": "Size",
  "JN.Selection.Layout": "Layout",
  "JN.Selection.Appearance": "Appearance",
  "JN.Selection.Auto": "Auto",
  "JN.Selection.UseAutomaticSizing": "Use automatic sizing",
  "JN.Selection.More": "More",
  "JN.Selection.History": "History",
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
  "JN.Selection.LockedGroup": "Some selected notes are being edited. Nothing was changed.",
  "JN.Selection.ReadOnly": "Read-only: controls are disabled.",
  "JN.Layout.Plain": "Plain",
  "JN.Layout.Profile": "Profile",
  "JN.Skin.Paper": "Paper",
  "JN.Skin.Font": "Font",
  "JN.Skin.Torn": "Torn edges",
  "JN.Skin.BackgroundImage": "Background image",
  "JN.Skin.Choose": "Choose",
  "JN.Skin.Remove": "Remove",
  "JN.Skin.Paper.Cream": "Cream",
  "JN.Skin.Paper.Amber": "Amber",
  "JN.Skin.Paper.Parchment": "Parchment",
  "JN.Skin.Font.Default": "Default",
  "JN.Skin.Font.Serif": "Serif",
  "JN.Skin.Font.Handwritten": "Handwritten",
  "JN.Skin.Font.Display": "Display",
  "JN.Transfer.SendTo": "Send to…",
  "JN.Common.Delete": "Delete",
  "JN.Common.Cancel": "Cancel",
  "JN.Lock.Editing": "{name} is editing",
  "JN.Lock.SomeoneEditing": "Someone is editing",
  "JN.Lock.Unlock": "Unlock",
  "JN.Lock.UnlockNote": "Unlock note",
  "JN.Lock.EndTitle": "End {name}’s editing session?",
  "JN.Lock.EndBody": "Unsaved changes will remain on their device. The note will return to its last saved version.",
  "JN.Lock.Someone": "Someone",
  "JN.Lock.LockedAction": "Someone else is editing this note.",
  "JN.Editor.Toolbar": "Editing tools",
  "JN.Editor.EditingYou": "Editing · You"
};

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("GM00000000000001", { isGM: true, name: "GM" });
const editorUser = makeUser("Player0000000001", { name: "Alex" });
const env = installFoundry({ user: gm, users: [gm, editorUser] });
await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
game.i18n.localize = (key, data) => {
  const value = STRINGS[key] ?? key;
  return data ? value.replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? "")) : value;
};
foundry.utils.cleanHTML = html => html;
const dialogCalls = [];
foundry.applications = { api: { DialogV2: {
  confirm: async () => true,
  prompt: async () => null,
  wait: async options => { dialogCalls.push(options); return "unlock"; }
} } };

const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const editSession = await import("../scripts/edit-session.mjs");
const { receiveDirectEditSession } = await import("../scripts/socket/direct-editor.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { default: NoteEditor } = await import("../scripts/app/editor.mjs");

const BASE_SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

async function createNote({ body = "", layout = "plain", template = null, x = 10, y = 20 } = {}) {
  const reply = await socket.requestEditReply({
    type: "createNote", body, layout, skin: BASE_SKIN, template, x, y, requestEdit: false
  });
  assert.equal(reply.type, "noteCreated");
  return notesStore.getNote(reply.noteId);
}

function mountCanvas(notes, layout = notesStore.getLayout(), callbacks = {}) {
  const canvas = new JournalCanvas({ onSelectNote() {}, ...callbacks });
  document.body.append(canvas.root);
  canvas.update(notes, layout);
  return canvas;
}

function click(target, x = 20, y = 20, { ctrlKey = false, dbl = false } = {}) {
  const type = dbl ? "dblclick" : "pointerdown";
  target.dispatchEvent(new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ctrlKey
  }));
  if (!dbl) {
    target.dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ctrlKey
    }));
  }
}

let lockSequence = 0;

function lockMessage(noteId, action = "active") {
  lockSequence += 1;
  const token = lockSequence.toString(16).padStart(32, "0");
  return {
    type: "directEditSession",
    action,
    noteId,
    userId: editorUser.id,
    clientSessionId: "remote-session",
    token
  };
}

function lockNote(noteId) {
  receiveDirectEditSession(lockMessage(noteId), editorUser.id);
  return editSession.getNoteEditor(noteId);
}

function unlockNote(lease) {
  receiveDirectEditSession({
    type: "directEditSession",
    action: "release",
    noteId: lease.noteId,
    userId: lease.userId,
    clientSessionId: lease.clientSessionId,
    token: lease.leaseToken
  }, lease.userId);
}

function cleanup(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

test("note controls are a right-edge direct column without Edit, Appearance or More", async () => {
  const note = await createNote({ body: "# One" });
  const actions = [];
  const canvas = mountCanvas([note], notesStore.getLayout(), {
    onAddImage: ids => actions.push(["image", ids]),
    onSetAppearance: (ids, patch) => actions.push(["appearance", ids, patch]),
    onAutoSize: ids => actions.push(["auto", ids]),
    onDeleteNotes: ids => actions.push(["delete", ids])
  });
  try {
    click(canvas.cardEls.get(note._id));
    assert.equal(canvas.root.dataset.singleNoteSelected, "true",
      "the card's camera+ is available for one selected note");
    const bar = canvas.root.querySelector(".jn-note-controls");
    assert.equal(bar.hidden, false);
    assert.equal(bar.dataset.noteId, note._id);
    const controls = [...bar.querySelectorAll(":scope > .jn-note-control, :scope > .jn-note-control-wrap > .jn-note-control")];
    assert.deepEqual(
      controls.map(button => button.dataset.action),
      ["text", "layer", "stamp", "send", "history", "delete"]
    );
    assert.deepEqual(
      controls.map(button => button.querySelector(".jn-note-control-label").textContent),
      ["Text", "Layer", "Stamp", "Send to…", "History", "Delete"]
    );
    for (const removed of ["auto", "type", "edit", "appearance", "more", "copy", "size", "layout", "material", "effects", "preset"]) {
      assert.equal(bar.querySelector(`[data-action="${removed}"]`), null, `${removed} is not a note control`);
    }

    canvas.cardEls.get(note._id).querySelector(".jn-card-image-add").click();
    assert.deepEqual(actions.at(-1), ["image", [note._id]],
      "the card's top-left camera button runs the same add-image action");

    bar.querySelector('[data-action="stamp"]').click();
    assert.equal(canvas.contextMenu.style.display, "flex", "the stamp picker opens");
    assert.ok(canvas.contextMenu.querySelector(".jn-stamp-picker"),
      "the right menu offers the stamp picker");
    canvas.contextMenu.style.display = "none";

    bar.querySelector('[data-action="delete"]').click();
    assert.deepEqual(actions.at(-1), ["delete", [note._id]]);
  } finally { cleanup(canvas); }
});

test("attached stamps use the resolved glyph URL as their single mask", async () => {
  const note = await createNote({ body: "# Stamped" });
  const layout = structuredClone(notesStore.getLayout());
  layout.labels = {
    stamp1: { noteId: note._id, stamp: "alchemy", color: "#b85347", corner: "bottom-right" }
  };
  const canvas = mountCanvas([note], layout);
  try {
    const image = canvas.root.querySelector(".jn-card-stamps .jn-stamp");
    assert.ok(image, "the stamp renders on the note");
    assert.equal(image.classList.contains("jn-stamp"), true);
    const mask = image.style.getPropertyValue("--jn-stamp-url");
    assert.match(mask, /^url\("http:\/\/localhost\/modules\/fvtt-journalinator\/assets\/stamps\/alchemy\.webp"\)$/,
      "the mask uses the resolved absolute glyph URL");
    assert.equal(image.src.endsWith("/modules/fvtt-journalinator/assets/stamps/alchemy.webp"), true);
  } finally { cleanup(canvas); }
});

test("double-clicking the resize handle restores automatic sizing (no Size button)", async () => {
  const note = await createNote({ body: "# Auto" });
  const layout = structuredClone(notesStore.getLayout());
  const actions = [];
  const canvas = mountCanvas([note], layout, { onAutoSize: ids => actions.push(ids) });
  try {
    click(canvas.cardEls.get(note._id));
    assert.equal(canvas.root.querySelector('.jn-note-controls [data-action="size"]'), null);

    const manual = structuredClone(layout);
    manual.cards[note._id].sizing = { mode: "manual", width: 320, minHeight: 240 };
    canvas.layout = manual;
    canvas.update([note], manual);
    const card = canvas.cardEls.get(note._id);
    assert.match(card.className, /\bjn-sized\b/);
    assert.equal(card.style.width, "320px");

    card.querySelector(".jn-card-resize").dispatchEvent(new MouseEvent("dblclick", {
      bubbles: true, cancelable: true, clientX: 40, clientY: 40, button: 0
    }));
    assert.deepEqual(actions, [[note._id]]);
    assert.doesNotMatch(card.className, /\bjn-sized\b/);
    assert.equal(card.style.width, "440px", "immediate automatic preview retains the fixed note width");
  } finally { cleanup(canvas); }
});

test("a remotely locked note shows a badge, cannot be selected and hides the retired GM unlock", async () => {
  const note = await createNote({ body: "# Locked\n\n- [ ] task" });
  const lease = lockNote(note._id);
  const canvas = mountCanvas([note]);
  try {
    const card = canvas.cardEls.get(note._id);
    const badge = card.querySelector(".jn-lock-badge");
    assert.equal(badge.hidden, false);
    assert.equal(card.querySelector(".jn-lock-text").textContent, "Alex is editing");
    assert.match(card.className, /\bjn-being-edited\b/);
    assert.equal(card.querySelector(".jn-task-checkbox").disabled, true);

    click(card);
    assert.equal(canvas.getSelectedNoteIds().length, 0, "locked note is readable but not selectable");
    assert.equal(canvas.root.querySelector(".jn-note-controls").hidden, true);

    const unlock = card.querySelector(".jn-lock-unlock");
    assert.equal(unlock.hidden, true, "direct mode has no GM revocation control");
    assert.equal(unlock.textContent, "Unlock");
    assert.equal(lease.noteId, note._id);
    assert.equal(await canvas._confirmUnlock(note._id), false);
    assert.equal(dialogCalls.length, 0, "direct force unlock never opens the GM dialog");
    unlockNote(lease);
    canvas.update([note], notesStore.getLayout());
    assert.equal(card.querySelector(".jn-lock-badge").hidden, true,
      "the peer release clears the mirrored lease");
  } finally { cleanup(canvas); }
});

test("plain card presses defer pointer capture; editor controls and unlock keep their own events", async () => {
  const note = await createNote({ body: "# Pointer" });
  const canvas = mountCanvas([note]);
  try {
    const card = canvas.cardEls.get(note._id);
    let captured = 0;
    canvas.root.setPointerCapture = () => { captured += 1; };
    const body = card.querySelector(".jn-note-body");

    body.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, clientX: 10, clientY: 10, button: 0
    }));
    assert.equal(captured, 0, "a plain card press must not capture the pointer");

    card.dispatchEvent(new MouseEvent("pointermove", {
      bubbles: true, cancelable: true, clientX: 40, clientY: 40, button: 0
    }));
    assert.equal(captured, 1, "a real drag captures once the threshold is crossed");
    card.dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, clientX: 40, clientY: 40, button: 0
    }));

    const editor = document.createElement("div");
    editor.className = "jn-note-editor";
    const tool = document.createElement("button");
    tool.className = "jn-editor-tool";
    let clicks = 0;
    tool.addEventListener("click", () => { clicks += 1; });
    editor.appendChild(tool);
    card.appendChild(editor);
    const selected = [...canvas.getSelectedNoteIds()];
    tool.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, clientX: 20, clientY: 20, button: 0
    }));
    assert.equal(captured, 1, "editor presses are ignored by the canvas gesture path");
    assert.deepEqual(canvas.getSelectedNoteIds(), selected);
    tool.click();
    assert.equal(clicks, 1);

    lockNote(note._id, "Alex");
    canvas.update([note], notesStore.getLayout());
    const unlock = card.querySelector(".jn-lock-unlock");
    unlock.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, clientX: 20, clientY: 20, button: 0
    }));
    assert.equal(captured, 1, "the GM unlock button keeps its native click");
  } finally { cleanup(canvas); }
});

test("a canvas-retargeted double click opens the card under the point", async () => {
  const note = await createNote({ body: "# Double click" });
  const edits = [];
  const canvas = mountCanvas([note], notesStore.getLayout(), {
    onEditNote: (id, point) => edits.push([id, point])
  });
  const originalElementsFromPoint = document.elementsFromPoint;
  try {
    const card = canvas.cardEls.get(note._id);
    document.elementsFromPoint = () => [card.querySelector(".jn-note-body"), card, canvas.root];
    canvas.root.dispatchEvent(new MouseEvent("dblclick", {
      bubbles: true, cancelable: true, clientX: 120, clientY: 80, button: 0
    }));
    assert.deepEqual(edits, [[note._id, { clientX: 120, clientY: 80 }]]);

    const editor = document.createElement("div");
    editor.className = "jn-note-editor";
    card.appendChild(editor);
    editor.dispatchEvent(new MouseEvent("dblclick", {
      bubbles: true, cancelable: true, clientX: 120, clientY: 80, button: 0
    }));
    assert.equal(edits.length, 1, "editor double clicks never fall through to the board");
  } finally {
    if (originalElementsFromPoint === undefined) delete document.elementsFromPoint;
    else document.elementsFromPoint = originalElementsFromPoint;
    cleanup(canvas);
  }
});

test("direct mode hides GM force-unlock and refuses without sending any request", async () => {
  const note = await createNote({ body: "# Force me" });
  const lease = lockNote(note._id);
  const calls = [];
  const canvas = mountCanvas([note], notesStore.getLayout(), {
    requestEditReply: async message => {
      calls.push(message);
      return { type: "timeout" };
    }
  });
  try {
    const card = canvas.cardEls.get(note._id);
    const unlock = card.querySelector(".jn-lock-unlock");
    assert.equal(unlock.hidden, true, "the retired GM unlock control stays hidden");
    unlock.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(calls, [], "no forceUnlockNote request leaves the canvas");
    assert.equal(dialogCalls.length, 0, "no confirmation dialog opens in direct mode");
    assert.equal(await canvas._confirmUnlock(note._id), false);
    assert.equal(card.querySelector(".jn-lock-badge").hidden, false,
      "the peer lock remains visible");
    assert.equal(lease.noteId, note._id);
  } finally { cleanup(canvas); }
});

test("direct peer locks resolve the holder name from the user directory", async () => {
  const note = await createNote({ body: "# Stale mirror" });
  const lease = lockNote(note._id);
  assert.equal(lease.userName, "Alex", "the peer mirror is named from the directory");
  const canvas = mountCanvas([note], notesStore.getLayout(), {
    requestEditReply: async () => ({ type: "timeout" })
  });
  try {
    const card = canvas.cardEls.get(note._id);
    assert.equal(card.querySelector(".jn-lock-text").textContent, "Alex is editing");
    assert.equal(card.querySelector(".jn-lock-unlock").hidden, true);
    assert.equal(await canvas._confirmUnlock(note._id), false);
    assert.equal(dialogCalls.length, 0,
      "no forced-unlock dialog is offered for a direct peer lease");
  } finally { cleanup(canvas); }
});

test("free pins and unrelated unlocked notes stay usable beside a locked note", async () => {
  const a = await createNote({ body: "# A", x: 10, y: 20 });
  const b = await createNote({ body: "# B", x: 300, y: 20 });
  lockNote(a._id);
  const layout = structuredClone(notesStore.getLayout());
  layout.pins = { free1: { noteId: "", x: 700, y: 300, isDefault: false } };
  const canvas = mountCanvas([a, b], layout);
  try {
    assert.ok(canvas.root.querySelector('[data-pin-ref="p:free1"]'));
    click(canvas.cardEls.get(b._id), 320, 40);
    assert.deepEqual(canvas.getSelectedNoteIds(), [b._id]);
    assert.equal(canvas.root.querySelector(".jn-note-controls").hidden, false);
  } finally { cleanup(canvas); }
});

test("a mixed selection with a locked note disables every mutating group action", async () => {
  const a = await createNote({ body: "# A", x: 10, y: 20 });
  const b = await createNote({ body: "# B", x: 300, y: 20 });
  const canvas = mountCanvas([a, b]);
  try {
    click(canvas.cardEls.get(a._id));
    click(canvas.cardEls.get(b._id), 320, 40, { ctrlKey: true });
    assert.deepEqual(new Set(canvas.getSelectedNoteIds()), new Set([a._id, b._id]));
    assert.equal(canvas.root.dataset.singleNoteSelected, "false",
      "the card camera+ is not offered for a multi-selection");
    lockNote(a._id);
    canvas.update([a, b], notesStore.getLayout());
    const bar = canvas.root.querySelector(".jn-note-controls");
    for (const action of [
      "text", "layer", "stamp", "send", "history", "delete"
    ]) {
      assert.equal(bar.querySelector(`[data-action="${action}"]`).disabled, true, `${action} disabled`);
    }
    assert.equal(bar.querySelector('[data-action="auto"]'), null);
    assert.equal(bar.querySelector('[data-action="type"]'), null);
    assert.equal(bar.querySelector('[data-action="material"]'), null);
    assert.equal(bar.querySelector('[data-action="effects"]'), null);
    assert.equal(bar.querySelector('[data-action="preset"]'), null);
    assert.equal(bar.querySelector(".jn-selection-notice").hidden, false);
    assert.match(bar.querySelector(".jn-selection-notice").textContent, /being edited|locked/i);
  } finally { cleanup(canvas); }
});

test("group drag uses moveCards and the direct Delete sends one deleteNotes request", async () => {
  const a = await createNote({ body: "# A", x: 10, y: 20 });
  const b = await createNote({ body: "# B", x: 300, y: 20 });
  const moves = [];
  const deletes = [];
  const canvas = mountCanvas([a, b], notesStore.getLayout(), {
    onMoveCards: value => moves.push(value),
    onDeleteNotes: ids => deletes.push(ids)
  });
  try {
    click(canvas.cardEls.get(a._id));
    click(canvas.cardEls.get(b._id), 320, 40, { ctrlKey: true });
    const card = canvas.cardEls.get(a._id);
    card.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, clientX: 30, clientY: 30, button: 0
    }));
    canvas.root.dispatchEvent(new MouseEvent("pointermove", {
      bubbles: true, cancelable: true, clientX: 55, clientY: 45, button: 0
    }));
    canvas.root.dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, clientX: 55, clientY: 45, button: 0
    }));
    assert.equal(moves.length, 1);
    assert.deepEqual(new Set(moves[0].map(move => move.noteId)), new Set([a._id, b._id]));

    const bar = canvas.root.querySelector(".jn-note-controls");
    bar.querySelector('[data-action="delete"]').click();
    assert.deepEqual(deletes, [[a._id, b._id]]);
  } finally { cleanup(canvas); }
});

test("dragging an unselected card promotes it to the primary selection", async () => {
  const a = await createNote({ body: "# A", x: 10, y: 20 });
  const b = await createNote({ body: "# B", x: 300, y: 20 });
  const selected = [];
  const canvas = mountCanvas([a, b], notesStore.getLayout(), {
    onSelectNote: id => selected.push(id),
    onLayoutMotion: () => true
  });
  try {
    click(canvas.cardEls.get(a._id));
    assert.equal(canvas.selectedNoteId, a._id);
    const cardB = canvas.cardEls.get(b._id);
    cardB.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, clientX: 320, clientY: 30, button: 0
    }));
    canvas.root.dispatchEvent(new MouseEvent("pointermove", {
      bubbles: true, cancelable: true, clientX: 355, clientY: 45, button: 0
    }));
    canvas.root.dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, clientX: 355, clientY: 45, button: 0
    }));
    assert.deepEqual([...canvas.selectedNoteIds], [b._id]);
    assert.equal(canvas.selectedNoteId, b._id);
    assert.equal(selected.at(-1), b._id);
  } finally { cleanup(canvas); }
});

test("a read-only card drag clears its gesture without capturing the pointer", async () => {
  const note = await createNote({ body: "# Read only", x: 10, y: 20 });
  const canvas = mountCanvas([note], notesStore.getLayout(), {
    onMoveCards: () => { throw new Error("read-only drag must not write"); }
  });
  try {
    canvas.readOnly = true;
    let captures = 0;
    canvas.root.setPointerCapture = () => { captures += 1; };
    const card = canvas.cardEls.get(note._id);
    card.dispatchEvent(new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, clientX: 30, clientY: 30, button: 0
    }));
    canvas.root.dispatchEvent(new MouseEvent("pointermove", {
      bubbles: true, cancelable: true, clientX: 90, clientY: 65, button: 0
    }));
    assert.equal(canvas.input.hasActiveGesture(), true);
    canvas.root.dispatchEvent(new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, clientX: 90, clientY: 65, button: 0
    }));
    assert.equal(canvas.input.hasActiveGesture(), false);
    assert.equal(captures, 0);
  } finally { cleanup(canvas); }
});

test("double-click requests editing at the text point", async () => {
  const note = await createNote({ body: "# Edit me" });
  const requested = [];
  const canvas = mountCanvas([note], notesStore.getLayout(), {
    onEditNote: (id, point) => requested.push([id, point])
  });
  try {
    click(canvas.cardEls.get(note._id).querySelector(".jn-note-body"), 42, 55, { dbl: true });
    assert.equal(requested.length, 1);
    assert.equal(requested[0][0], note._id);
    assert.equal(requested[0][1].clientX, 42);
    assert.equal(requested[0][1].clientY, 55);
  } finally { cleanup(canvas); }
});

test("the editor focusAtPoint delegation moves the source caret", async () => {
  const note = await createNote({ body: "# Focus\n\nBody" });
  const lease = {
    canvasId: "shared", noteId: note._id, userId: gm.id, clientSessionId: "tab-test",
    leaseToken: "lease-test", gmEpoch: "epoch-test"
  };
  const noop = () => {};
  const transport = {
    begin: async () => ({
      type: "noteEditGranted", lease, revision: 0, body: note.system.body,
      layout: note.system.layout, skin: note.system.skin
    }),
    heartbeat: async () => ({ type: "noteEditHeartbeatAck", leaseToken: lease.leaseToken }),
    preview: noop,
    save: async () => ({ type: "noteSaveAck", revision: 1, sequence: 0 }),
    appearance: async () => ({ type: "noteAppearanceAck" }),
    end: async () => ({ type: "noteEditEnded", revision: 0, saved: false, released: true }),
    state: async () => ({ type: "noteEditState", notes: [] }),
    now: () => Date.now(),
    setTimeout: () => 0,
    clearTimeout: noop
  };
  const editor = new NoteEditor({ transport, drafts: null });
  const host = document.createElement("div");
  document.body.appendChild(host);
  try {
    const result = await editor.open(note._id, { host, note });
    assert.equal(result.ok, true);
    editor._source.caretOffsetFromPoint = () => 5;
    assert.equal(editor.focusAtPoint(100, 120), true);
    assert.equal(editor._source.getSelection().start, 5);
    assert.equal(document.activeElement, editor._source.textarea);
  } finally {
    await editor.close();
    host.remove();
  }
});

test("remote card updates never tear down the mounted editor DOM", async () => {
  const note = await createNote({ body: "# Original" });
  const canvas = mountCanvas([note]);
  try {
    const card = canvas.cardEls.get(note._id);
    const body = card.querySelector(".jn-note-body");
    const originalHtml = body.innerHTML;
    const editor = document.createElement("div");
    editor.className = "jn-note-editor";
    const marker = document.createElement("span");
    marker.dataset.editorMarker = "1";
    editor.appendChild(marker);
    card.appendChild(editor);
    canvas.setEditingNote(note._id);
    assert.match(card.className, /\bjn-editing\b/);

    const changed = { ...note, system: { ...note.system, body: "# Remote change" } };
    canvas.update([changed], notesStore.getLayout());
    assert.equal(card.querySelector("[data-editor-marker]"), marker, "editor node survives");
    assert.equal(body.innerHTML, originalHtml, "read body is not rebuilt under the editor");

    canvas.setEditingNote(null);
    canvas.update([changed], notesStore.getLayout());
    assert.match(card.querySelector(".jn-note-body").innerHTML, /Remote change/);
  } finally { cleanup(canvas); }
});

test("A2: clicking a rendered placeholder requests editing with that slot selected", async () => {
  const { PROFILE_SEED } = await import("../scripts/templates.mjs");
  const note = await createNote({
    body: PROFILE_SEED,
    layout: "profile",
    template: { id: "profile", slots: { title: true, image: true, annotation: true } }
  });
  const edits = [];
  const canvas = mountCanvas([note], notesStore.getLayout(), {
    onEditNote: (id, point, options) => edits.push({ id, point, options })
  });
  try {
    const card = canvas.cardEls.get(note._id);
    const slot = card.querySelector('[data-jn-placeholder="annotation"]');
    assert.ok(slot);
    slot.dispatchEvent(new MouseEvent("click", {
      bubbles: true, cancelable: true, clientX: 40, clientY: 55, button: 0
    }));
    assert.equal(edits.length, 1);
    assert.equal(edits[0].id, note._id);
    assert.equal(edits[0].options.slot, "annotation");
    assert.deepEqual(canvas.getSelectedNoteIds(), [note._id]);
  } finally { cleanup(canvas); }
});

test("A6: the note-control column stays available while editing and is not a paper toolbar", async () => {
  const note = await createNote({ body: "# Editable", template: null });
  const canvas = mountCanvas([note], notesStore.getLayout());
  try {
    click(canvas.cardEls.get(note._id));
    canvas.setEditingNote(note._id);
    const bar = canvas.root.querySelector(".jn-note-controls");
    assert.equal(bar.hidden, false);
    const image = canvas.cardEls.get(note._id).querySelector(".jn-card-image-add");
    assert.ok(image, "camera+ lives on the note while editing");
    assert.equal(image.disabled, false, "camera+ remains available inside editing");
    assert.equal(image.getAttribute("aria-label"), "Add image");
    assert.equal(bar.querySelector('[data-action="edit"]'), null);
    assert.equal(bar.querySelector('[data-action="appearance"]'), null);
    assert.equal(bar.querySelector('[data-action="more"]'), null);
    assert.equal(bar.querySelector('[data-action="size"]'), null);
    assert.equal(canvas.cardEls.get(note._id).querySelector(".jn-editor-toolbar"), null,
      "no horizontal paper toolbar exists");
    canvas.setEditingNote(null);
  } finally { cleanup(canvas); }
});
