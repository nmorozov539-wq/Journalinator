import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "CompositionEvent", "Range", "NodeFilter"
]) {
  globalThis[key] = dom.window[key];
}

const { default: NoteEditor } = await import("../scripts/app/editor.mjs");
const { DraftStore } = await import("../scripts/editor/drafts.mjs");
const { noteBodyHash } = await import("../scripts/editor/session.mjs");
const { parseDocument } = await import("../scripts/document/parse.mjs");
const { createSocketTransport } = await import("../scripts/editor/socket-transport.mjs");

const NOTE_ID = "Note000000000001";
const SKIN = {
  paper: "amber",
  font: "handwritten",
  torn: false,
  backgroundImage: null,
  tiltSeed: 0
};

const STRINGS = {
  "JN.Editor.Toolbar": "Editing tools",
  "JN.Editor.Title": "Title",
  "JN.Editor.Divider": "Divider",
  "JN.Editor.Portrait": "Portrait",
  "JN.Editor.Layout": "Layout",
  "JN.Editor.Appearance": "Appearance",
  "JN.Editor.Done": "Done",
  "JN.Editor.EditingYou": "Editing · You",
  "JN.Editor.CopyText": "Copy text",
  "JN.Editor.AddTitleGhost": "Add title…",
  "JN.Editor.DividerInCode": "Move the cursor outside code or a comment to insert a divider.",
  "JN.Editor.CodeInsertBlocked": "Move the cursor outside code or a comment to insert an image.",
  "JN.Editor.Status.Opening": "Opening editor…",
  "JN.Editor.Status.Saved": "Saved",
  "JN.Editor.Status.Saving": "Saving…",
  "JN.Editor.Status.Offline": "Offline",
  "JN.Editor.Status.OfflineSaved": "Offline — saved locally",
  "JN.Editor.Status.StorageUnavailable": "Recovery copy unavailable in this browser.",
  "JN.Editor.Status.SaveFailed": "Couldn’t save. Your draft is kept on this device.",
  "JN.Editor.Status.GmEnded": "The GM ended this editing session. Your unsaved text is kept locally.",
  "JN.Editor.Status.LeaseLost": "Editing connection lost. Reopen the note to recover your draft.",
  "JN.Editor.Status.Locked": "Someone else is editing this note.",
  "JN.Editor.Status.ConflictChanged": "This note changed while you were editing. Copy your text before reopening or retrying.",
  "JN.Common.Close": "Close",
  "JN.Common.Cancel": "Cancel",
  "JN.Common.Retry": "Retry",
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
  "JN.Layout.Plain": "Plain",
  "JN.Layout.Profile": "Profile",
  "JN.Profile.Fallback": "Showing Plain until the structure is complete.",
  "JN.Profile.AddTitle": "Add title",
  "JN.Profile.InsertPortrait": "Insert portrait",
  "JN.Profile.ChooseImage": "Choose image",
  "JN.Profile.NeedsTitle": "Profile needs a title on the first line.",
  "JN.Profile.MoveTitle": "Move the title to the first line.",
  "JN.Profile.NeedsPortrait": "Profile needs a portrait after the title.",
  "JN.Profile.MovePortrait": "Move the portrait directly below the title or its divider.",
  "JN.Profile.CompletePortrait": "Complete the portrait image or choose an image."
};
const t = (key, data) => {
  const value = STRINGS[key] ?? key;
  if (!data) return value;
  return value.replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? ""));
};

function makeClock(start = 10000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms = 0) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { id, at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const timer of timers.values()) {
          if (timer.at > target) continue;
          if (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id)) next = timer;
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
      }
      now = target;
    }
  };
}

class MemoryStorage {
  constructor() { this.map = new Map(); }
  get length() { return this.map.size; }
  key(index) { return [...this.map.keys()][index] ?? null; }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(key, String(value)); }
  removeItem(key) { this.map.delete(key); }
}

async function settle(rounds = 30) {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

class FakeTransport {
  constructor(clock, note = {}) {
    this.clock = clock;
    this.note = {
      noteId: NOTE_ID,
      body: note.body ?? "# Title\nBody",
      revision: note.revision ?? 1,
      layout: note.layout ?? "plain",
      skin: note.skin ?? { ...SKIN },
      template: note.template ?? null,
      deleted: false
    };
    this.calls = [];
    this.beginImpl = null;
    this.saveImpl = null;
    this.appearanceImpl = null;
    this.endImpl = null;
    this.stateImpl = null;
    this._token = 0;
    this._lease = null;
  }

  now() { return this.clock.now(); }
  setTimeout(fn, ms) { return this.clock.setTimeout(fn, ms); }
  clearTimeout(id) { this.clock.clearTimeout(id); }

  lease(noteId = this.note.noteId) {
    this._token += 1;
    this._lease = {
      canvasId: "shared",
      noteId,
      userId: "user-1",
      clientSessionId: "tab-test",
      leaseToken: `lease-${this._token}`,
      gmEpoch: "epoch-1"
    };
    return { ...this._lease };
  }

  grant(overrides = {}) {
    return {
      type: "noteEditGranted",
      lease: this.lease(),
      revision: this.note.revision,
      body: this.note.body,
      layout: this.note.layout,
      skin: this.note.skin,
      template: this.note.template,
      deleted: false,
      ...overrides
    };
  }

  ackSave(args) {
    this.note.body = args.body;
    this.note.revision += 1;
    return {
      type: "noteSaveAck",
      revision: this.note.revision,
      sequence: args.sequence,
      bodyHash: noteBodyHash(args.body),
      accepted: true
    };
  }

  begin(args) {
    this.calls.push({ name: "begin", args });
    if (this.beginImpl) return this.beginImpl(args);
    return Promise.resolve(this.grant());
  }

  heartbeat(args) {
    this.calls.push({ name: "heartbeat", args });
    return Promise.resolve({
      type: "noteEditHeartbeatAck",
      leaseToken: args.lease.leaseToken,
      gmEpoch: args.lease.gmEpoch
    });
  }

  preview(args) {
    this.calls.push({ name: "preview", args });
  }

  save(args) {
    this.calls.push({ name: "save", args });
    if (this.saveImpl) return this.saveImpl(args);
    return Promise.resolve(this.ackSave(args));
  }

  appearance(args) {
    this.calls.push({ name: "appearance", args });
    if (this.appearanceImpl) return this.appearanceImpl(args);
    this.note.layout = args.layout;
    this.note.skin = args.skin;
    return Promise.resolve({
      type: "noteAppearanceAck",
      layout: args.layout,
      skin: args.skin
    });
  }

  end(args) {
    this.calls.push({ name: "end", args });
    if (this.endImpl) return this.endImpl(args);
    if (args.body !== undefined) this.ackSave(args);
    return Promise.resolve({
      type: "noteEditEnded",
      revision: this.note.revision,
      released: true
    });
  }

  state() {
    this.calls.push({ name: "state", args: {} });
    if (this.stateImpl) return this.stateImpl();
    return Promise.resolve({
      note: {
        noteId: this.note.noteId,
        revision: this.note.revision,
        body: this.note.body,
        layout: this.note.layout,
        skin: this.note.skin,
        template: this.note.template,
        deleted: false
      }
    });
  }
}

function makeDrafts(clock, storage = new MemoryStorage(), available = true) {
  if (!available) {
    return {
      isAvailable: () => false,
      load: () => null,
      save: () => false,
      remove: () => false,
      flushPending: () => false
    };
  }
  return new DraftStore({
    origin: "https://test.invalid",
    worldId: "world-1",
    userId: "user-1",
    canvasId: "shared",
    storage,
    now: clock.now,
    timers: clock
  });
}

function installSessionStorage() {
  globalThis.sessionStorage = new MemoryStorage();
}

function makeHooks() {
  let next = 1;
  const map = new Map();
  return {
    on(name, fn) {
      const id = next;
      next += 1;
      if (!map.has(name)) map.set(name, new Map());
      map.get(name).set(id, fn);
      return id;
    },
    off(name, id) { map.get(name)?.delete(id); },
    callAll(name, ...args) {
      for (const fn of [...(map.get(name)?.values() ?? [])]) fn(...args);
    }
  };
}

async function openEditor({
  body = "# Title\nBody",
  revision = 1,
  layout = "plain",
  skin = SKIN,
  transport = null,
  drafts = null,
  imageDialog = null,
  editorOptions = {},
  note = undefined
} = {}) {
  clearBody();
  installSessionStorage();
  const clock = makeClock();
  const fake = transport ?? new FakeTransport(clock, {
    body, revision, layout, skin,
    template: note?.system?.template ?? null
  });
  fake.clock = fake.clock ?? clock;
  const draftStore = drafts === null ? makeDrafts(clock) : drafts;
  const editor = new NoteEditor({
    transport: fake,
    drafts: draftStore,
    t,
    now: clock.now,
    imageDialog,
    ...editorOptions
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const result = await editor.open(NOTE_ID, {
    host,
    note: note === undefined
      ? { system: { body, revision, layout, skin, deleted: false } }
      : note
  });
  return { editor, fake, clock, drafts: draftStore, host, result };
}

function clearBody() {
  document.body.replaceChildren();
}

function textareaOf(editor) {
  return editor.element.querySelector(".jn-source-input");
}

function statusText(editor) {
  return editor.element.querySelector(".jn-editor-status-text")?.textContent ?? "";
}

function click(editor, selector) {
  const element = editor.element.querySelector(selector);
  assert.ok(element, `missing ${selector}`);
  element.click();
  return element;
}

function type(editor, value, start = value.length, end = start) {
  const textarea = textareaOf(editor);
  textarea.value = value;
  textarea.selectionStart = start;
  textarea.selectionEnd = end;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  return textarea;
}

function keydown(editor, key, extras = {}) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...extras
  });
  textareaOf(editor).dispatchEvent(event);
  return event;
}

function paste(editor, text) {
  const event = new Event("paste", { bubbles: true });
  Object.defineProperty(event, "clipboardData", {
    value: { getData: () => text }
  });
  textareaOf(editor).dispatchEvent(event);
  return event;
}

test("R4: the editor has no floating toolbar, add-title ghost, Done or Layout control", async () => {
  const { editor } = await openEditor();
  assert.equal(editor.element.querySelector(".jn-editor-toolbar"), null);
  assert.equal(editor.element.querySelector(".jn-editor-add-title"), null);
  assert.equal(editor.element.querySelector('[data-action="done"]'), null);
  assert.equal(editor.element.querySelector('[data-action="layout"]'), null);
  assert.equal(editor.element.querySelector('[data-action="title"]'), null);
  assert.equal(editor.element.querySelector('[data-action="divider"]'), null);
  assert.equal(editor.element.querySelector('[data-action="portrait"]'), null);
  assert.equal(editor.element.querySelector(".jn-editor-writer").textContent, "Editing · You");
  assert.ok(editor.element.querySelector(".jn-editor-status"));
});

test("R4: outside left-click flushes, closes and releases the existing edit lease", async () => {
  const { editor, fake } = await openEditor({ body: "# Title\nBody" });
  type(editor, "# Title\nChanged");
  const outside = document.createElement("div");
  document.body.appendChild(outside);
  outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  await settle();

  const names = fake.calls.map(call => call.name).filter(name => name === "save" || name === "end");
  assert.deepEqual(names, ["save", "end"], "pending content goes through the normal save then end");
  assert.equal(fake.calls.at(-1).args.template, null, "no template metadata is invented");
  assert.equal(editor.isEditing(), false);
  assert.equal(editor.element.querySelector(".jn-source-input"), null);
});

test("R4: note controls, popovers and the image picker are not outside clicks", async () => {
  const { editor, fake } = await openEditor();
  const controls = document.createElement("div");
  controls.className = "jn-note-controls";
  controls.dataset.noteId = NOTE_ID;
  const picker = document.createElement("div");
  picker.className = "jn-image-dialog";
  document.body.append(controls, picker);

  controls.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  picker.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  await settle();
  assert.equal(editor.isEditing(), true);
  assert.equal(fake.calls.some(call => call.name === "end"), false);

  // Another note's column is outside this note.
  const other = document.createElement("div");
  other.className = "jn-note-controls";
  other.dataset.noteId = "Note000000000099";
  document.body.appendChild(other);
  other.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  await settle();
  assert.equal(editor.isEditing(), false);
});

test("R25: camera button on the active card and token picker overlay are not outside clicks", async () => {
  const { editor } = await openEditor();
  const ownCard = document.createElement("div");
  ownCard.className = "jn-card";
  ownCard.dataset.id = NOTE_ID;
  const ownCamera = document.createElement("button");
  ownCamera.className = "jn-card-image-add";
  ownCard.append(ownCamera);
  const overlay = document.createElement("div");
  overlay.className = "jn-token-pick-overlay";
  const otherCard = document.createElement("div");
  otherCard.className = "jn-card";
  otherCard.dataset.id = "Note000000000099";
  const otherCamera = document.createElement("button");
  otherCamera.className = "jn-card-image-add";
  otherCard.append(otherCamera);
  document.body.append(ownCard, overlay, otherCard);

  ownCamera.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  overlay.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  await settle();
  assert.equal(editor.isEditing(), true, "own camera and picker overlay never dismiss the editor");

  otherCamera.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  await settle();
  assert.equal(editor.isEditing(), false, "another note's camera is still outside this editor");
});

test("R4: an outside click during IME composition is ignored, never prematurely committed", async () => {
  const { editor, fake } = await openEditor({ body: "# Title\nBody" });
  const textarea = textareaOf(editor);
  textarea.dispatchEvent(new Event("compositionstart"));
  const outside = document.createElement("div");
  document.body.appendChild(outside);
  outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  await settle();
  assert.equal(editor.isEditing(), true);
  assert.equal(fake.calls.some(call => call.name === "end"), false);

  textarea.dispatchEvent(new Event("compositionend"));
  await settle();
  assert.equal(editor.isEditing(), true);
});

test("R4: a failed outside save keeps the editor and its local draft", async () => {
  const { editor, fake, drafts } = await openEditor({ body: "# Title\nBody" });
  fake.saveImpl = () => Promise.resolve({
    type: "noteSaveRejected",
    reason: "invalid",
    revision: 1
  });
  fake.endImpl = () => Promise.resolve({
    type: "noteSaveRejected",
    reason: "sequenceOutOfOrder",
    revision: 1
  });
  type(editor, "# Title\nUnsaved");
  const outside = document.createElement("div");
  document.body.appendChild(outside);
  outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  await settle();

  assert.equal(editor.isEditing(), true);
  assert.equal(statusText(editor), "Couldn’t save. Your draft is kept on this device.");
  assert.equal(drafts.load(NOTE_ID, editor._sessionId)?.body, "# Title\nUnsaved");
});

test("R5: insertImage replaces the captured selection and keeps the caret after insertion", async () => {
  const calls = [];
  const imageDialog = options => {
    calls.push(options);
    return { src: "worlds/w/x.webp", alt: "X", markdown: "![X](worlds/w/x.webp)" };
  };
  const { editor } = await openEditor({ body: "alpha beta", imageDialog });
  const textarea = textareaOf(editor);
  textarea.setSelectionRange(6, 10);
  const inserted = await editor.insertImage();
  assert.equal(inserted, true);
  assert.equal(calls.at(-1).mode, "insert");
  assert.equal(textarea.value, "alpha ![X](worlds/w/x.webp)");
  assert.equal(textarea.selectionStart, "alpha ![X](worlds/w/x.webp)".length);
});

test("R5: cancelling the image picker restores the source selection and changes nothing", async () => {
  const imageDialog = () => null;
  const { editor } = await openEditor({ body: "alpha beta", imageDialog });
  const textarea = textareaOf(editor);
  textarea.setSelectionRange(6, 10);
  const inserted = await editor.insertImage();
  assert.equal(inserted, false);
  assert.equal(textarea.value, "alpha beta");
  assert.deepEqual([textarea.selectionStart, textarea.selectionEnd], [6, 10]);
});

test("R2: an untouched profile image slot is replaced instead of appended", async () => {
  const PROFILE = "# Your cool title\n\n![](image-link-here)\n\n## Your cool annotation";
  const template = { id: "profile", slots: { title: true, image: true, annotation: true } };
  const imageDialog = () => ({
    src: "worlds/w/portrait.webp",
    alt: "Portrait",
    markdown: "![Portrait](worlds/w/portrait.webp)"
  });
  const note = {
    system: {
      body: PROFILE, revision: 1, layout: "profile", skin: SKIN, template, deleted: false
    }
  };
  const { editor } = await openEditor({ body: PROFILE, layout: "profile", note, imageDialog });
  assert.equal(await editor.insertImage(), true);
  assert.equal(
    textareaOf(editor).value,
    "# Your cool title\n\n![Portrait](worlds/w/portrait.webp)\n\n## Your cool annotation"
  );
  assert.equal(editor._session.template.slots.image, false, "the replaced marker is cleared");
  assert.equal(editor._session.template.slots.title, true);
  assert.equal(editor._session.template.slots.annotation, true);
});

test("R2: selectPlaceholder selects the placeholder text, not its Markdown marker", async () => {
  const PROFILE = "# Your cool title\n\n![](image-link-here)\n\n## Your cool annotation";
  const template = { id: "profile", slots: { title: true, image: true, annotation: true } };
  const note = {
    system: {
      body: PROFILE, revision: 1, layout: "profile", skin: SKIN, template, deleted: false
    }
  };
  const { editor } = await openEditor({ body: PROFILE, layout: "profile", note });
  const textarea = textareaOf(editor);
  for (const [slot, text] of [
    ["title", "Your cool title"],
    ["image", "image-link-here"],
    ["annotation", "Your cool annotation"]
  ]) {
    assert.equal(editor.selectPlaceholder(slot), true, slot);
    assert.equal(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd), text);
  }
  assert.equal(editor.selectPlaceholder("unknown"), false);
});

test("R2: clicking a placeholder inside the editor selects its replacement text", async () => {
  const PROFILE = "# Your cool title\n\n![](image-link-here)\n\n## Your cool annotation";
  const template = { id: "profile", slots: { title: true, image: true, annotation: true } };
  const note = {
    system: {
      body: PROFILE, revision: 1, layout: "profile", skin: SKIN, template, deleted: false
    }
  };
  const { editor } = await openEditor({ body: PROFILE, layout: "profile", note });
  const textarea = textareaOf(editor);
  for (const [needle, text] of [
    ["Your cool title", "Your cool title"],
    ["image-link-here", "image-link-here"],
    ["## Your cool annotation", "Your cool annotation"]
  ]) {
    const offset = PROFILE.indexOf(needle) + (needle.startsWith("##") ? 3 : 4);
    textarea.setSelectionRange(offset, offset);
    textarea.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
    await settle(2);
    assert.equal(
      textarea.value.slice(textarea.selectionStart, textarea.selectionEnd),
      text,
      `${needle} selects only its replacement text`
    );
  }
});

test("status shows Opening editor, Saved, Saving and acknowledged save states", async () => {
  clearBody();
  installSessionStorage();
  const clock = makeClock();
  const fake = new FakeTransport(clock, { body: "# Title\nBody" });
  let releaseBegin;
  fake.beginImpl = () => new Promise(resolve => { releaseBegin = resolve; });
  const editor = new NoteEditor({
    transport: fake,
    drafts: makeDrafts(clock),
    t,
    now: clock.now
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const opening = editor.open(NOTE_ID, {
    host,
    note: { system: { body: "# Title\nBody", revision: 1, layout: "plain", skin: SKIN } }
  });
  await settle();
  assert.equal(statusText(editor), "Opening editor…");
  assert.equal(textareaOf(editor).readOnly, true);

  releaseBegin(fake.grant());
  await opening;
  assert.equal(statusText(editor), "Saved");
  assert.equal(textareaOf(editor).readOnly, false);

  let releaseSave;
  fake.saveImpl = args => new Promise(resolve => { releaseSave = () => resolve(fake.ackSave(args)); });
  type(editor, "# Title\nChanged", 14);
  clock.advance(700);
  await settle();
  assert.equal(statusText(editor), "Saving…");
  releaseSave();
  await settle();
  assert.equal(statusText(editor), "Saved");
});

test("offline keeps typing local and never claims a successful local write before it happens", async () => {
  clearBody();
  installSessionStorage();
  const clock = makeClock();
  const fake = new FakeTransport(clock, { body: "# Title\nBody" });
  fake.beginImpl = () => Promise.resolve({ type: "timeout" });
  const editor = new NoteEditor({
    transport: fake,
    drafts: makeDrafts(clock),
    t,
    now: clock.now
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  await editor.open(NOTE_ID, {
    host,
    note: { system: { body: "# Title\nBody", revision: 1, layout: "plain", skin: SKIN } }
  });
  assert.equal(statusText(editor), "Offline");
  assert.equal(textareaOf(editor).readOnly, false);

  type(editor, "# Title\nDraft");
  clock.advance(200);
  await settle();
  assert.equal(statusText(editor), "Offline — saved locally");
});

test("a rejected save keeps the editor open with Retry and Copy text", async () => {
  const { editor, fake, clock } = await openEditor({ body: "# Title\nBody" });
  fake.saveImpl = () => Promise.resolve({
    type: "noteSaveRejected",
    reason: "invalid",
    revision: 1
  });
  type(editor, "# Title\nChanged");
  clock.advance(700);
  await settle();
  assert.equal(statusText(editor), "Couldn’t save. Your draft is kept on this device.");
  assert.ok(editor.element.querySelector('.jn-editor-status-action[data-action="retry"]'));
  assert.ok(editor.element.querySelector('.jn-editor-status-action[data-action="copy"]'));
  assert.equal(editor.isEditing(), true);
});

test("a large paste flushes once and later keystrokes do not force new saves", async () => {
  const { editor, fake, clock } = await openEditor({ body: "# Title\nBody" });
  const pasted = "# Title\n" + "x".repeat(600);
  paste(editor, "x".repeat(600));
  type(editor, pasted);
  await settle();

  let saves = fake.calls.filter(call => call.name === "save");
  assert.equal(saves.length, 1, "the paste flush happens once");
  assert.deepEqual(
    saves[0].args.eventIds.filter(id => id.startsWith("paste-large:")).length,
    1
  );

  type(editor, `${pasted}y`);
  type(editor, `${pasted}yz`);
  await settle();
  saves = fake.calls.filter(call => call.name === "save");
  assert.equal(saves.length, 1, "later keystrokes do not force a save per keystroke");

  clock.advance(700);
  await settle();
  saves = fake.calls.filter(call => call.name === "save");
  assert.equal(saves.length, 2, "normal autosave still happens once");
  assert.deepEqual(saves[1].args.eventIds, []);
});

test("conflict Retry adopts an equal latest body and renders Saved", async () => {
  const { editor, fake, clock } = await openEditor({ body: "# Title\nBody" });
  fake.saveImpl = () => Promise.resolve({
    type: "noteSaveRejected",
    reason: "staleRevision",
    revision: 1
  });
  type(editor, "# Title\nChanged");
  clock.advance(700);
  await settle();
  assert.equal(statusText(editor), "Couldn’t save. Your draft is kept on this device.");
  assert.ok(editor.element.querySelector('.jn-editor-status-action[data-action="retry"]'));

  fake.stateImpl = () => Promise.resolve({
    note: {
      noteId: NOTE_ID,
      revision: 2,
      body: "# Title\nChanged",
      deleted: false
    }
  });
  click(editor, '.jn-editor-status-action[data-action="retry"]');
  await settle();
  assert.equal(statusText(editor), "Saved");
  assert.equal(editor.isEditing(), true);
});

test("conflict Retry keeps local text and shows the conflict hint when latest differs", async () => {
  const { editor, fake, clock } = await openEditor({ body: "# Title\nBody" });
  fake.saveImpl = () => Promise.resolve({
    type: "noteSaveRejected",
    reason: "staleRevision",
    revision: 1
  });
  type(editor, "# Title\nLocal change");
  clock.advance(700);
  await settle();

  fake.stateImpl = () => Promise.resolve({
    note: {
      noteId: NOTE_ID,
      revision: 2,
      body: "# Title\nSomeone else",
      deleted: false
    }
  });
  click(editor, '.jn-editor-status-action[data-action="retry"]');
  await settle();

  assert.equal(textareaOf(editor).value, "# Title\nLocal change");
  assert.equal(
    editor.element.querySelector(".jn-editor-hint").textContent,
    "This note changed while you were editing. Copy your text before reopening or retrying."
  );
  assert.ok(editor.element.querySelector('.jn-editor-status-action[data-action="copy"]'));
  assert.equal(fake.calls.filter(call => call.name === "save").length, 1,
    "no silent overwrite save");
});

test("storage failure never offers recovery and shows the browser-storage status", async () => {
  const { editor } = await openEditor({
    body: "# Title\nBody",
    drafts: makeDrafts(makeClock(), new MemoryStorage(), false)
  });
  assert.equal(statusText(editor), "Recovery copy unavailable in this browser.");
  assert.equal(document.body.querySelector(".jn-recovery"), null);
  assert.ok(editor.element.querySelector('.jn-editor-status-action[data-action="copy"]'));
});

test("forced and lost leases show the required writer copy and keep Close/Copy", async () => {
  let opened = await openEditor();
  let hooks = makeHooks();
  globalThis.Hooks = hooks;
  opened.editor.activate();
  hooks.callAll("journalinatorEditStateChanged", NOTE_ID, { lease: null });
  await settle();
  assert.equal(
    statusText(opened.editor),
    "Editing connection lost. Reopen the note to recover your draft."
  );
  assert.ok(opened.editor.element.querySelector('.jn-editor-status-action[data-action="close"]'));
  assert.ok(opened.editor.element.querySelector('.jn-editor-status-action[data-action="copy"]'));

  opened = await openEditor();
  hooks = makeHooks();
  globalThis.Hooks = hooks;
  opened.editor.activate();
  // The socket emits the mirror clear before the force-unlock hook in the same tick.
  hooks.callAll("journalinatorEditStateChanged", NOTE_ID, { lease: null });
  hooks.callAll("journalinatorNoteForceUnlocked", { noteId: NOTE_ID });
  await settle();
  assert.equal(
    statusText(opened.editor),
    "The GM ended this editing session. Your unsaved text is kept locally."
  );
});

test("a forced revocation reason renders the GM-ended state without a local force hook", async () => {
  const { editor } = await openEditor();
  const hooks = makeHooks();
  globalThis.Hooks = hooks;
  editor.activate();
  try {
    hooks.callAll("journalinatorEditStateChanged", NOTE_ID, {
      lease: null, preview: null, reason: "forced"
    });
    await settle();
    assert.equal(
      statusText(editor),
      "The GM ended this editing session. Your unsaved text is kept locally."
    );
    assert.equal(editor._session.state, "forced");
    assert.ok(editor.element.querySelector('.jn-editor-status-action[data-action="close"]'));
    assert.ok(editor.element.querySelector('.jn-editor-status-action[data-action="copy"]'));
  } finally {
    editor.deactivate();
    globalThis.Hooks = undefined;
  }
});

test("an expired revocation still renders the lease-lost state", async () => {
  const { editor } = await openEditor();
  const hooks = makeHooks();
  globalThis.Hooks = hooks;
  editor.activate();
  try {
    hooks.callAll("journalinatorEditStateChanged", NOTE_ID, {
      lease: null, preview: null, reason: "expired"
    });
    await settle();
    assert.equal(
      statusText(editor),
      "Editing connection lost. Reopen the note to recover your draft."
    );
    assert.equal(editor._session.state, "leaseLost");
  } finally {
    editor.deactivate();
    globalThis.Hooks = undefined;
  }
});

test("a rejected close with working storage keeps the server-failure copy and reason", async () => {
  const { editor, fake } = await openEditor({ body: "# Title\nBody" });
  fake.endImpl = () => Promise.resolve({
    type: "noteSaveRejected",
    reason: "sequenceOutOfOrder",
    revision: 1
  });
  type(editor, "# Title\nChanged");
  await editor.close({ reason: "done" });
  await settle();

  assert.equal(editor.isEditing(), true);
  assert.equal(statusText(editor), "Couldn’t save. Your draft is kept on this device.");
  assert.equal(editor._session.status().error, "sequenceOutOfOrder");
  assert.equal(editor._session.status().draftError, null);
  assert.ok(editor.element.querySelector('.jn-editor-status-action[data-action="retry"]'));
  assert.ok(editor.element.querySelector('.jn-editor-status-action[data-action="copy"]'));
});

test("a failed recovery write after rejection shows the storage-unavailable copy", async () => {
  const { editor, fake, clock, drafts } = await openEditor({ body: "# Title\nBody" });
  drafts.storage.setItem = () => { throw new Error("quota"); };
  fake.saveImpl = () => Promise.resolve({
    type: "noteSaveRejected",
    reason: "invalid",
    revision: 1
  });
  type(editor, "# Title\nChanged");
  clock.advance(700);
  await settle();

  assert.equal(editor._session.state, "rejected");
  assert.equal(editor._session.status().error, "invalid");
  assert.equal(editor._session.status().draftError, "unavailable");
  assert.equal(statusText(editor), "Recovery copy unavailable in this browser.");
  assert.equal(
    editor.element.querySelector('.jn-editor-status-action[data-action="retry"]'),
    null,
    "no Retry when the recovery write failed"
  );
  assert.ok(editor.element.querySelector('.jn-editor-status-action[data-action="copy"]'));
});

test("Ctrl/Cmd+S flushes without closing; Escape closes safely", async () => {
  const { editor, fake, clock } = await openEditor({ body: "# Title\nBody" });
  type(editor, "# Title\nChanged");
  const event = keydown(editor, "s", { ctrlKey: true });
  assert.equal(event.defaultPrevented, true);
  await settle();
  assert.equal(fake.calls.some(call => call.name === "save"), true);
  assert.equal(fake.calls.some(call => call.name === "end"), false);
  assert.equal(editor.isEditing(), true);

  keydown(editor, "Escape");
  await settle();
  assert.equal(fake.calls.some(call => call.name === "end"), true);
  assert.equal(editor.isEditing(), false);
  clock.advance(1000);
});

test("socket transport maps editor-session calls to the T4a commands", async () => {
  const replies = [];
  const writes = [];
  const notesStore = {
    getNote: () => ({ system: { body: "# Stored\nBody", revision: 9 } })
  };
  const transport = createSocketTransport({
    notesStore,
    clientSessionId: "page-session-1",
    requestEditReply: async message => {
      replies.push(message);
      if (message.type === "beginNoteEdit") return { type: "noteEditGranted" };
      if (message.type === "requestNoteEditState") {
        return {
          type: "noteEditState",
          notes: [{ noteId: NOTE_ID, revision: 9, deleted: false }]
        };
      }
      if (message.type === "saveNoteBody") return { type: "noteSaveAck" };
      if (message.type === "endNoteEdit") return { type: "noteEditEnded" };
      return { type: "noteAppearanceAck" };
    },
    requestWrite: message => { writes.push(message); },
    now: () => 1234
  });

  const lease = {
    canvasId: "shared",
    noteId: NOTE_ID,
    userId: "user-1",
    clientSessionId: "page-session-1",
    leaseToken: "token-1",
    gmEpoch: "epoch-1"
  };
  await transport.begin({ noteId: NOTE_ID });
  assert.equal(replies.at(-1).type, "beginNoteEdit");
  assert.equal(replies.at(-1).clientSessionId, "page-session-1");

  transport.preview({ noteId: NOTE_ID, lease, sequence: 1, body: "x" });
  await settle();
  assert.equal(writes.at(-1).type, "previewNoteBody");
  assert.equal(writes.at(-1).body, "x");

  const state = await transport.state({ noteId: NOTE_ID });
  assert.deepEqual(state.note, {
    noteId: NOTE_ID,
    revision: 9,
    body: "# Stored\nBody",
    deleted: false
  });

  await transport.save({
    noteId: NOTE_ID,
    lease,
    sequence: 2,
    baseRevision: 9,
    body: "changed",
    geometry: null,
    eventIds: []
  });
  assert.equal(replies.at(-1).type, "saveNoteBody");
  assert.equal(replies.at(-1).baseRevision, 9);

  await transport.appearance({ noteId: NOTE_ID, lease, layout: "profile", skin: SKIN });
  assert.equal(replies.at(-1).type, "saveNoteAppearance");

  await transport.end({
    noteId: NOTE_ID,
    lease,
    sequence: 3,
    baseRevision: 9,
    geometry: null,
    eventIds: []
  });
  assert.equal(replies.at(-1).type, "endNoteEdit");
  assert.equal(Object.hasOwn(replies.at(-1), "body"), false);
});

test("Done/outside close and Escape send one begin/end even when the ended revocation arrives before the ack", async () => {
  for (const how of ["done", "escape", "close"]) {
    const hooks = makeHooks();
    globalThis.Hooks = hooks;
    let begins = 0;
    let ends = 0;
    let requests = 0;
    const clock = makeClock();
    const fake = new FakeTransport(clock);
    const begin = fake.begin.bind(fake);
    fake.begin = args => {
      begins += 1;
      return begin(args);
    };
    fake.endImpl = () => {
      ends += 1;
      // The server broadcasts noteEditRevoked(reason: "ended") before it replies.
      hooks.callAll("journalinatorEditStateChanged", NOTE_ID, { lease: null, reason: "ended" });
      return Promise.resolve({
        type: "noteEditEnded",
        revision: fake.note.revision,
        released: true
      });
    };
    const { editor } = await openEditor({
      transport: fake,
      editorOptions: { onRequestEdit: () => { requests += 1; } }
    });
    editor.activate();
    try {
      if (how === "done") {
        // A second close while the first is in flight must not send a second end.
        void editor.close({ reason: "done" });
        void editor.close({ reason: "done" });
      } else if (how === "escape") {
        keydown(editor, "Escape");
      } else {
        void editor.close({ reason: "close" });
      }
      await settle();
      assert.equal(begins, 1, `${how}: exactly one lease was acquired`);
      assert.equal(ends, 1, `${how}: exactly one end was sent`);
      assert.equal(requests, 0, `${how}: the ended revocation never re-opens the editor`);
      assert.equal(editor.isEditing(), false);
      assert.equal(editor.element.querySelector(".jn-source-input"), null);
    } finally {
      editor.deactivate();
      globalThis.Hooks = undefined;
    }
  }
});

test("Done close flushes a pending save before releasing the lease", async () => {
  let closed = null;
  const { editor, fake } = await openEditor({
    body: "# Title\nBody",
    editorOptions: { onClose: info => { closed = info; } }
  });
  type(editor, "# Title\nChanged");
  await editor.close({ reason: "done" });
  await settle();

  const names = fake.calls.map(call => call.name).filter(name => name === "save" || name === "end");
  assert.deepEqual(names, ["save", "end"]);
  assert.equal(editor.isEditing(), false);
  assert.equal(closed?.noteId, NOTE_ID);
  assert.equal(closed?.reason, "done");
});

test("IME composition publishes nothing until compositionend", async () => {
  const { editor, fake, clock } = await openEditor({ body: "# Title\nBody" });
  const textarea = textareaOf(editor);
  textarea.dispatchEvent(new Event("compositionstart"));
  textarea.value = "# Title\nにほん";
  textarea.dispatchEvent(new Event("input"));
  clock.advance(4000);
  await settle();
  assert.equal(fake.calls.some(call => call.name === "preview"), false);
  assert.equal(fake.calls.some(call => call.name === "save"), false);

  textarea.dispatchEvent(new Event("compositionend"));
  clock.advance(800);
  await settle();
  assert.equal(fake.calls.some(call => call.name === "save"), true);
});

test("R5: pointerdown inside the native Foundry file picker never closes the editor", async () => {
  const { editor, fake } = await openEditor({ body: "# Title\nBody" });
  const picker = document.createElement("div");
  picker.id = "file-picker";
  const inner = document.createElement("button");
  inner.type = "button";
  picker.appendChild(inner);
  document.body.appendChild(picker);
  inner.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  await settle();
  assert.equal(editor.isEditing(), true);
  assert.equal(fake.calls.some(call => call.name === "end"), false);

  const classPicker = document.createElement("div");
  classPicker.className = "file-picker application";
  document.body.appendChild(classPicker);
  classPicker.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  await settle();
  assert.equal(editor.isEditing(), true);
});

test("R5: an image dialog resolving after the editor was forced closed neither throws nor inserts", async () => {
  let release;
  const imageDialog = () => new Promise(resolve => { release = resolve; });
  const { editor } = await openEditor({ body: "alpha", imageDialog });
  const textarea = textareaOf(editor);
  textarea.setSelectionRange(0, textarea.value.length);
  const pending = editor.insertImage();
  await settle();
  assert.equal(typeof release, "function", "the dialog is open");

  await editor.close({ reason: "forced" });
  await settle();
  assert.equal(editor.isEditing(), false);
  release({ src: "worlds/w/x.webp", alt: "X", markdown: "![X](worlds/w/x.webp)" });
  assert.equal(await pending, false);
  assert.equal(editor.element.querySelector(".jn-source-input"), null);
});

test("inspector Auto/manual borrow the active lease and preserve exact draft and caret", async () => {
  const { createAppearanceBridge } = await import("../scripts/app/journal-app/appearance-bridge.mjs");
  const { installFoundry, JournalEntryPage, makeContainers, makeUser } =
    await import("./fake-foundry.mjs");
  const body = "# Stored\n\nOriginal body";
  const raw = "# Draft  \n\n![portrait](image.png)\n\n- [ ] **raw** & <tags>\n\tindented\n";
  const { editor, fake, result } = await openEditor({ body });
  assert.equal(result.ok, true);
  const textarea = textareaOf(editor);
  textarea.value = raw;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus();
  textarea.setSelectionRange(11, 18);
  const lease = editor.appearanceLease;
  let shortLeases = 0;
  const globalKeys = [
    "game", "foundry", "ui", "Hooks", "CONFIG", "localStorage", "JournalEntry", "JournalEntryPage"
  ];
  const previousGlobals = new Map(globalKeys.map(key => [key, globalThis[key]]));
  const previousGame = globalThis.game;
  const gm = makeUser("EditorBridgeGM01", { isGM: true, name: "GM" });
  const env = installFoundry({ user: gm, users: [gm] });
  const containers = await makeContainers(env);
  await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
  const page = await JournalEntryPage.create({
    _id: NOTE_ID,
    name: `jn-note-${NOTE_ID}`,
    type: "fvtt-journalinator.note",
    system: {
      schemaVersion: 2,
      body,
      revision: 0,
      layout: "plain",
      skin: { ...SKIN },
      attachment: {
        mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
      },
      links: [],
      authorId: gm.id,
      createdAt: 1,
      updatedAt: 2,
      deleted: null,
      lastSave: null
    }
  }, { parent: containers.shared, keepId: true });
  globalThis.game.journalinator = { appearance: {
    apiVersion: 1,
    settings: {
      read: target => {
        const rawEnvelope = target?.kind === "note"
          ? page.system.appearance ?? null : null;
        return {
          stored: rawEnvelope?.values ?? null,
          effectiveInput: rawEnvelope?.values ?? {},
          revision: Number.isInteger(rawEnvelope?.revision) ? rawEnvelope.revision : 0,
          diagnostics: []
        };
      }
    },
    resolve: () => ({ value: null, diagnostics: [], requestedIds: {} }),
    subscribe: () => () => {}
  } };
  const canvas = {
    readOnly: false,
    callbacks: {},
    root: document.createElement("div"),
    isNoteLocked: () => false,
    rightInspector: { update() {}, ensureVisible() {} }
  };
  try {
    const bridge = createAppearanceBridge({
      _currentView: () => "shared",
      _sharedCanvas: () => canvas,
      _privateWorkspace: () => null,
      _sharedEditor: () => editor,
      _sharedWritable: () => true,
      _selectionNoteLocked: () => false,
      _noteRecord: () => page,
      _noteFor: () => page,
      _noteLocked: () => false,
      _warnLocked() {},
      _warnIncompatible() {},
      _withShortLease: async () => {
        shortLeases++;
        throw new Error("must not acquire or release editor lease");
      }
    });
    bridge.wireNoteControls();
    for (const rendererId of ["journalinator:plain", "journalinator:document", "journalinator:profile", "journalinator:auto"]) {
      assert.equal(await bridge.setNoteRenderers([{ noteId: NOTE_ID, rendererId }]), true);
      assert.equal(page.system.appearance.values.note.rendererId, rendererId);
    }
    assert.equal(await bridge.updateNoteAppearance([NOTE_ID], {
      note: { material: { font: "serif" } }
    }), true);
    assert.equal(canvas.callbacks.onUndoAppearance, undefined, "appearance has no separate undo path");
    assert.equal(page.system.appearance.values.note.material.font, "serif");
    assert.equal(shortLeases, 0);
    assert.equal(fake.calls.filter(call => call.name === "begin").length, 1);
    assert.equal(fake.calls.filter(call => call.name === "end").length, 0);
    assert.equal(editor.isEditing(), true);
    assert.equal(editor.appearanceLease, lease);
    assert.equal(textareaOf(editor), textarea);
    assert.equal(editor.draftBody, raw);
    assert.equal(textarea.value, raw);
    assert.deepEqual([textarea.selectionStart, textarea.selectionEnd], [11, 18]);
    assert.equal(document.activeElement, textarea);
    await editor.close();
    assert.equal(fake.note.body, raw, "finishing editing saves exactly the draft Markdown");
  } finally {
    for (const [key, value] of previousGlobals) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    globalThis.game = previousGame;
    await editor.close();
  }
});

test("one normal input renders the source mirror exactly once", async () => {
  const { editor } = await openEditor({ body: "# Title\nBody" });
  let renders = 0;
  const original = editor._source._renderMirror.bind(editor._source);
  editor._source._renderMirror = (...args) => { renders += 1; return original(...args); };
  try {
    type(editor, "# Title\nBody plus one line");
    assert.equal(renders, 1, "input + document-state update coalesce into one mirror rebuild");
    assert.equal(textareaOf(editor).value, "# Title\nBody plus one line");
    assert.equal(editor._session.body, "# Title\nBody plus one line");
    assert.ok(editor.parsed?.blocks?.length > 0, "the single render used the final parsed state");
  } finally {
    editor._source._renderMirror = original;
    await editor.close();
  }
});

test("appearance invalidations refresh only their target note unless the change is global", async () => {
  const { createAppearanceBridge } = await import("../scripts/app/journal-app/appearance-bridge.mjs");
  const previousGame = globalThis.game;
  let listener = null;
  const refreshed = [];
  let boardRefreshes = 0;
  let selectionSyncs = 0;
  const sharedCanvas = {
    callbacks: {},
    root: document.createElement("div"),
    refreshNote: noteId => { refreshed.push(noteId); return true; }
  };
  const privateCanvas = { callbacks: {}, root: document.createElement("div") };
  globalThis.game = {
    journalinator: {
      appearance: {
        apiVersion: 1,
        subscribe: (options, callback) => { listener = callback; return () => { listener = null; }; }
      }
    }
  };
  try {
    const bridge = createAppearanceBridge({
      _currentView: () => "shared",
      _sharedCanvas: () => sharedCanvas,
      _privateWorkspace: () => ({ canvas: privateCanvas }),
      _sharedEditor: () => ({ isEditing: () => false }),
      _sharedWritable: () => true,
      _selectionNoteLocked: () => false,
      _noteRecord: () => null,
      _withShortLease: async () => null,
      _refreshBoard: () => { boardRefreshes += 1; },
      _syncSelectionControls: () => { selectionSyncs += 1; }
    });
    bridge.subscribeChanges();
    assert.equal(typeof listener, "function");
    listener({
      types: ["change"],
      targets: [{ kind: "note", board: "shared", noteId: NOTE_ID }]
    });
    assert.deepEqual(refreshed, [NOTE_ID]);
    assert.equal(boardRefreshes, 0, "a note-scoped appearance change does not repaint the board");
    assert.ok(selectionSyncs > 0);

    listener({
      types: ["change"],
      targets: [{ kind: "shared-background", board: "shared" }]
    });
    assert.equal(boardRefreshes, 1, "non-note/global targets still use the full board path");

    listener({ types: ["palette"], targets: [{ kind: "note", board: "shared", noteId: NOTE_ID }] });
    assert.equal(boardRefreshes, 2, "palette/definition changes invalidate globally");
  } finally {
    globalThis.game = previousGame;
  }
});

test("canvas history controls retain the active text editor, draft, caret and native surface", async () => {
  const { editor, fake, host } = await openEditor();
  const journal = document.createElement("div");
  journal.className = "journalinator-root";
  host.replaceWith(journal); journal.append(host);
  const history = document.createElement("div");
  history.className = "jn-canvas-history-actions";
  history.innerHTML = '<button class="jn-canvas-undo">Undo</button><button class="jn-canvas-redo">Redo</button>';
  journal.append(history);
  const textarea = textareaOf(editor);
  textarea.value = "# Unsaved draft\n\nText history stays here.";
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.setSelectionRange(3, 10);
  const lease = editor.appearanceLease;
  for (const button of history.querySelectorAll("button")) {
    button.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    await settle();
    assert.equal(editor.isEditing(), true);
    assert.equal(textareaOf(editor), textarea);
    assert.equal(textarea.value, "# Unsaved draft\n\nText history stays here.");
    assert.equal(textarea.selectionStart, 3); assert.equal(textarea.selectionEnd, 10);
    assert.equal(editor.appearanceLease, lease);
  }
  assert.equal(fake.calls.some(call => call.name === "end"), false);
  await editor.close();
});

test("a newer authoritative grant replaces an untouched pre-lease surface", async () => {
  clearBody();
  installSessionStorage();
  const clock = makeClock();
  const fake = new FakeTransport(clock, { body: "STALE LOCAL TEXT", revision: 6 });
  let releaseBegin;
  fake.beginImpl = () => new Promise(resolve => { releaseBegin = resolve; });
  const editor = new NoteEditor({ transport: fake, drafts: makeDrafts(clock), t, now: clock.now });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const opening = editor.open(NOTE_ID, {
    host,
    note: { system: { body: "STALE LOCAL TEXT", revision: 6, layout: "plain", skin: SKIN } }
  });
  await settle();
  assert.equal(textareaOf(editor).value, "STALE LOCAL TEXT");

  releaseBegin(fake.grant({ body: "AUTHORITATIVE NEW TEXT", revision: 7 }));
  const result = await opening;
  assert.equal(result.ok, true);
  assert.equal(textareaOf(editor).value, "AUTHORITATIVE NEW TEXT",
    "the surface adopts the grant body, not the stale pre-open copy");
  assert.equal(editor._session.body, "AUTHORITATIVE NEW TEXT");
  assert.equal(editor._session.confirmedRevision, 7);
  await editor.close();
});

test("typing during acquisition is preserved even when the grant has newer text", async () => {
  clearBody();
  installSessionStorage();
  const clock = makeClock();
  const fake = new FakeTransport(clock, { body: "STALE LOCAL TEXT", revision: 6 });
  let releaseBegin;
  fake.beginImpl = () => new Promise(resolve => { releaseBegin = resolve; });
  const editor = new NoteEditor({ transport: fake, drafts: makeDrafts(clock), t, now: clock.now });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const opening = editor.open(NOTE_ID, {
    host,
    note: { system: { body: "STALE LOCAL TEXT", revision: 6, layout: "plain", skin: SKIN } }
  });
  await settle();
  type(editor, "STALE LOCAL TEXT!");
  releaseBegin(fake.grant({ body: "AUTHORITATIVE NEW TEXT", revision: 7 }));
  await opening;
  assert.equal(textareaOf(editor).value, "STALE LOCAL TEXT!");
  assert.equal(editor._session.body, "STALE LOCAL TEXT!");
  assert.equal(editor._session.dirty, true, "local typing remains an unsaved draft");
  await editor.close();
});

test("type-then-revert during acquisition is still a local action", async () => {
  clearBody();
  installSessionStorage();
  const clock = makeClock();
  const fake = new FakeTransport(clock, { body: "STALE LOCAL TEXT", revision: 6 });
  let releaseBegin;
  fake.beginImpl = () => new Promise(resolve => { releaseBegin = resolve; });
  const editor = new NoteEditor({ transport: fake, drafts: makeDrafts(clock), t, now: clock.now });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const opening = editor.open(NOTE_ID, {
    host,
    note: { system: { body: "STALE LOCAL TEXT", revision: 6, layout: "plain", skin: SKIN } }
  });
  await settle();
  type(editor, "STALE LOCAL TEXT!");
  assert.equal(editor._session.userEditedDuringAcquisition, true,
    "the first input is recorded during acquisition");
  type(editor, "STALE LOCAL TEXT");
  assert.equal(editor._session.userEditedDuringAcquisition, true,
    "reverting to the initial text does not erase the edit record");
  releaseBegin(fake.grant({ body: "AUTHORITATIVE NEW TEXT", revision: 7 }));
  await opening;
  assert.equal(textareaOf(editor).value, "STALE LOCAL TEXT",
    "body equality alone must not let the grant overwrite a deliberate edit");
  assert.equal(editor._session.body, "STALE LOCAL TEXT");
  await editor.close();
});

test("a late grant after close releases the lease instead of updating a discarded editor", async () => {
  clearBody();
  installSessionStorage();
  const clock = makeClock();
  const fake = new FakeTransport(clock, { body: "STALE LOCAL TEXT", revision: 6 });
  let releaseBegin;
  fake.beginImpl = () => new Promise(resolve => { releaseBegin = resolve; });
  const editor = new NoteEditor({ transport: fake, drafts: makeDrafts(clock), t, now: clock.now });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const opening = editor.open(NOTE_ID, {
    host,
    note: { system: { body: "STALE LOCAL TEXT", revision: 6, layout: "plain", skin: SKIN } }
  });
  await settle();
  await editor.close({ reason: "switch" });
  assert.equal(editor.isEditing(), false);
  assert.equal(editor.element.querySelector(".jn-source-input"), null);

  releaseBegin(fake.grant({ body: "AUTHORITATIVE NEW TEXT", revision: 7 }));
  await opening;
  await settle();
  assert.equal(editor.isEditing(), false, "a late grant never revives the closed editor");
  assert.equal(editor.element.querySelector(".jn-source-input"), null);
  assert.equal(fake.calls.some(call => call.name === "end"), true,
    "the discarded session releases its late lease");
});

test("discard closes a shared session locally without ending its lease or draft", async () => {
  const { editor, fake, drafts } = await openEditor({ body: "# Title\nBody" });
  type(editor, "# Title\nLocal only");
  const sessionId = editor._sessionId;
  const result = editor.discard({ reason: "pageRemoved" });
  await settle();
  assert.equal(result.ok, true);
  assert.equal(editor.isEditing(), false);
  assert.equal(editor.element.querySelector(".jn-source-input"), null);
  assert.equal(editor._session, null);
  assert.equal(fake.calls.some(call => call.name === "end"), false,
    "a local discard never sends an end for a lost page");
  assert.equal(drafts.load(NOTE_ID, sessionId)?.body, "# Title\nLocal only",
    "the local draft is preserved");
});

test("closing while open is still awaiting setup aborts it without requesting a lease", async () => {
  clearBody();
  installSessionStorage();
  const clock = makeClock();
  const fake = new FakeTransport(clock, { body: "# Title\nBody" });
  const editor = new NoteEditor({
    transport: fake,
    drafts: makeDrafts(clock),
    t,
    now: clock.now
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const opening = editor.open(NOTE_ID, {
    host,
    note: { system: { body: "# Title\nBody", revision: 1, layout: "plain", skin: SKIN, deleted: false } }
  });
  const closed = await editor.close({ reason: "switch" });
  assert.equal(closed.ok, true);
  const result = await opening;
  await settle();
  assert.equal(result?.ok, false, "the aborted open reports failure");
  assert.equal(editor.isEditing(), false);
  assert.equal(editor._session, null);
  assert.equal(editor.element.querySelector(".jn-source-input"), null);
  assert.equal(fake.calls.some(call => call.name === "begin"), false,
    "the aborted open never requests a lease");
});

test("socket transport state never fabricates confirmed text from cached replication", async () => {
  const replies = [];
  const notesStore = {
    getNote: () => ({ system: { body: "CACHED OLD", revision: 3 } })
  };
  let nextReply = null;
  const transport = createSocketTransport({
    notesStore,
    clientSessionId: "page-session-state",
    requestEditReply: async message => {
      replies.push(message);
      return nextReply;
    },
    requestWrite: () => {},
    now: () => 1
  });

  nextReply = { type: "timeout" };
  let state = await transport.state({ noteId: NOTE_ID });
  assert.equal(state.type, "timeout", "a timeout is never converted into cached success");

  nextReply = {
    type: "noteEditState",
    notes: [{ noteId: "AnotherNote000001", revision: 9, body: "WRONG", deleted: false }]
  };
  state = await transport.state({ noteId: NOTE_ID });
  assert.equal(state.type, "timeout", "a missing requested note entry stays uncertain");

  nextReply = {
    type: "noteEditState",
    notes: [{ noteId: NOTE_ID, revision: 7, body: "AUTHORITATIVE", deleted: false }]
  };
  state = await transport.state({ noteId: NOTE_ID });
  assert.deepEqual(state.note, {
    noteId: NOTE_ID,
    revision: 7,
    body: "AUTHORITATIVE",
    deleted: false
  });

  nextReply = {
    type: "noteEditState",
    notes: [{ noteId: NOTE_ID, revision: 7, deleted: false }]
  };
  state = await transport.state({ noteId: NOTE_ID });
  assert.equal(state.type, "timeout",
    "a new socket revision is not combined with an older replicated body");

  notesStore.getNote = () => ({ system: { body: "SAME SNAPSHOT", revision: 7 } });
  state = await transport.state({ noteId: NOTE_ID });
  assert.equal(state.note.body, "SAME SNAPSHOT",
    "a legacy body-free entry may reuse the page only at the exact same revision");

  nextReply = {
    type: "noteEditState",
    notes: [{ noteId: NOTE_ID, revision: 8, body: null, deleted: true }]
  };
  state = await transport.state({ noteId: NOTE_ID });
  assert.equal(state.note.deleted, true);
  assert.equal(state.note.body, null);
});

test("a socket state request that throws is an uncertain timeout", async () => {
  const transport = createSocketTransport({
    notesStore: { getNote: () => ({ system: { body: "CACHED", revision: 3 } }) },
    clientSessionId: "page-session-throw",
    requestEditReply: async () => { throw new Error("offline"); },
    requestWrite: () => {}
  });
  const state = await transport.state({ noteId: NOTE_ID });
  assert.equal(state.type, "timeout");
  assert.equal(state.note, undefined);
});
