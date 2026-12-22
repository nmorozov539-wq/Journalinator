import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

import { manifestCss } from "./style-files.mjs";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true,
  url: "http://localhost/"
});
for (const key of [
  "document", "window", "Node", "HTMLElement", "SVGElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "CompositionEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("GM00000000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
foundry.utils.cleanHTML = html => html;
foundry.applications = { api: { DialogV2: { confirm: async () => true, wait: async () => null } } };

const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { notesStore } = await import("../scripts/store/notes-store.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { NOTE_HOVER_DELAY_MS } = await import("../scripts/app/canvas/input.mjs");
const { default: NoteEditor } = await import("../scripts/app/editor.mjs");
const { noteBodyHash } = await import("../scripts/editor/session.mjs");
const { directPastedImageUrl } = await import("../scripts/image-url.mjs");
const { MAIN_ANCHOR_ID } = await import("../scripts/anchors.mjs");
const {
  resolveSilhouette, silhouetteWorldPoints
} = await import("../scripts/appearance/render/silhouette.mjs");

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

function measure({ kind, text, parsed, width }) {
  if (kind === "text") return String(text ?? "").length * 8;
  if (kind === "height") {
    const inner = Math.max(60, Number(width) - 40);
    let lines = 0;
    for (const line of String(parsed?.body ?? "").split("\n")) {
      lines += Math.max(1, Math.ceil((line.length * 8) / inner));
    }
    return 40 + lines * 24;
  }
  return null;
}

async function createNote({ body = "", layout = "plain", x = 10, y = 20 } = {}) {
  const reply = await socket.requestEditReply({
    type: "createNote", body, layout, skin: SKIN, x, y, requestEdit: false
  });
  assert.equal(reply.type, "noteCreated");
  return notesStore.getNote(reply.noteId);
}

function mountCanvas(notes, layout = notesStore.getLayout(), callbacks = {}) {
  const canvas = new JournalCanvas({ onSelectNote() {}, measure, ...callbacks });
  document.body.append(canvas.root);
  canvas.update(notes, layout);
  return canvas;
}

function cleanupCanvas(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitForHover = () => wait(NOTE_HOVER_DELAY_MS + 40);

class FakeTransport {
  constructor(noteId, body = "") {
    this.note = { noteId, body, revision: 1, layout: "plain", skin: SKIN, deleted: false };
    this.token = 0;
    this.calls = [];
  }
  now() { return Date.now(); }
  setTimeout() { return 0; }
  clearTimeout() {}
  lease() {
    this.token += 1;
    return {
      canvasId: "shared", noteId: this.note.noteId, userId: gm.id,
      clientSessionId: "tab-regressions", leaseToken: `lease-${this.token}`, gmEpoch: "epoch-1"
    };
  }
  grant() {
    return {
      type: "noteEditGranted", lease: this.lease(), revision: this.note.revision,
      body: this.note.body, layout: this.note.layout, skin: this.note.skin, deleted: false
    };
  }
  begin(args) {
    this.calls.push({ name: "begin", args });
    return Promise.resolve(this.grant());
  }
  heartbeat(args) {
    return Promise.resolve({
      type: "noteEditHeartbeatAck", leaseToken: args.lease.leaseToken, gmEpoch: args.lease.gmEpoch
    });
  }
  preview() {}
  save(args) {
    this.calls.push({ name: "save", args });
    this.note.body = args.body;
    this.note.revision += 1;
    return Promise.resolve({
      type: "noteSaveAck", revision: this.note.revision, sequence: args.sequence,
      bodyHash: noteBodyHash(args.body), accepted: true
    });
  }
  appearance(args) {
    this.note.layout = args.layout;
    this.note.skin = args.skin;
    return Promise.resolve({ type: "noteAppearanceAck", layout: args.layout, skin: args.skin });
  }
  end(args) {
    this.calls.push({ name: "end", args });
    if (args.body !== undefined) {
      this.note.body = args.body;
      this.note.revision += 1;
    }
    return Promise.resolve({ type: "noteEditEnded", revision: this.note.revision, released: true });
  }
  state() {
    return Promise.resolve({
      note: {
        noteId: this.note.noteId, revision: this.note.revision,
        body: this.note.body, deleted: false
      }
    });
  }
}

async function openEditorOnCanvas(note, canvas, body = note.system.body) {
  const fake = new FakeTransport(note._id, body);
  const editor = new NoteEditor({ transport: fake, drafts: null, t: key => key, now: Date.now });
  const card = canvas.cardEls.get(note._id);
  canvas.setEditingNote(note._id);
  card.classList.add("jn-editing");
  const result = await editor.open(note._id, {
    host: card,
    note: {
      system: {
        body, revision: note.system.revision, layout: note.system.layout,
        skin: note.system.skin, deleted: false
      }
    }
  });
  assert.equal(result.ok, true);
  return { editor, fake, card };
}

function pinHeight(element, read) {
  Object.defineProperty(element, "offsetHeight", { configurable: true, get: () => read() });
}

function pasteText(element, text) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
  element.dispatchEvent(event);
  return event;
}

function setSourceValue(editor, value) {
  const textarea = editor.element.querySelector(".jn-source-input");
  textarea.value = value;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  return textarea;
}

function shortcut(target, key, { ctrlKey = false, metaKey = false, shiftKey = false } = {}) {
  const event = new KeyboardEvent("keydown", {
    key, bubbles: true, cancelable: true, ctrlKey, metaKey, shiftKey
  });
  target.dispatchEvent(event);
  return event;
}

test("visual editor height measures visible content and controls, not the hidden source mirror", async () => {
  const body = "![](worlds/w/one.webp)\nFirst caption\n\nBody\n\n![](worlds/w/two.webp)\nSecond";
  const note = await createNote({ body });
  const layout = structuredClone(notesStore.getLayout());
  layout.cards[note._id].sizing = { mode: "manual", width: 320, minHeight: 240 };
  const canvas = mountCanvas([note], layout);
  let editor = null;
  try {
    const opened = await openEditorOnCanvas(note, canvas);
    editor = opened.editor;
    const { card } = opened;
    assert.equal(card.querySelector(".jn-note-editor").dataset.editorMode, "visual");
    const mirrorInner = card.querySelector(".jn-source-mirror-inner");
    const visual = card.querySelector(".jn-visual-editor");
    const chrome = card.querySelector(".jn-image-chrome");
    let mirrorHeight = 13336;
    let visualHeight = 684;
    let chromeHeight = 34;
    pinHeight(mirrorInner, () => mirrorHeight);
    pinHeight(visual, () => visualHeight);
    pinHeight(chrome, () => chromeHeight);

    canvas.sizingDirty.add(note._id);
    canvas.refreshGeometry();
    assert.equal(card.style.minHeight, "718px",
      "the visible visual editor plus its controls sets the paper floor");
    assert.equal(canvas._editorContentHeight(note, card), 718,
      "the hidden 1px source mirror cannot inflate the visual paper height");

    visualHeight = 920;
    canvas.sizingDirty.add(note._id);
    canvas.refreshGeometry();
    assert.equal(card.style.minHeight, "954px", "visible growth raises the paper");
    assert.equal(canvas._editorContentHeight(note, card), 954);

    visualHeight = 260;
    canvas.sizingDirty.add(note._id);
    canvas.refreshGeometry();
    assert.equal(card.style.minHeight, "294px",
      "visible shrink lowers the paper instead of staying at the grown height");
    assert.equal(canvas._editorContentHeight(note, card), 294);

    visualHeight = 100;
    canvas.sizingDirty.add(note._id);
    canvas.refreshGeometry();
    assert.equal(card.style.minHeight, "240px", "manual minimum still floors short content");

    const toggle = card.querySelector(".jn-image-source-toggle");
    toggle.click();
    assert.equal(card.querySelector(".jn-note-editor").dataset.editorMode, "source");
    mirrorHeight = 912;
    canvas.sizingDirty.add(note._id);
    canvas.refreshGeometry();
    assert.equal(canvas._editorContentHeight(note, card), 912,
      "source mode still measures the source mirror");
    assert.equal(card.style.minHeight, "912px");

    toggle.click();
    assert.equal(card.querySelector(".jn-note-editor").dataset.editorMode, "visual");
    canvas.sizingDirty.add(note._id);
    canvas.refreshGeometry();
    assert.equal(canvas._editorContentHeight(note, card), 134,
      "returning to visual mode ignores the source mirror again");
    assert.equal(card.style.minHeight, "240px");
  } finally {
    if (editor) await editor.close().catch(() => {});
    cleanupCanvas(canvas);
  }
});

test("two pictures: delete one, choose Right, type long text, stamp and reopen stays stable", async () => {
  const body = "![](worlds/w/one.webp)\nFirst caption\n\n![](worlds/w/two.webp)\nSecond caption\n\n";
  const note = await createNote({ body });
  const layout = structuredClone(notesStore.getLayout());
  layout.cards[note._id].sizing = { mode: "manual", width: 320, minHeight: 240 };
  delete layout.cards[note._id].autoSizeOrigin;
  layout.labels = {
    stamp1: { noteId: note._id, stamp: "alchemy", color: "#b85347", corner: "bottom-right" }
  };
  const canvas = mountCanvas([note], layout);
  let editor = null;
  try {
    let opened = await openEditorOnCanvas(note, canvas);
    editor = opened.editor;
    let card = canvas.cardEls.get(note._id);
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 2);
    const mirrorInner = card.querySelector(".jn-source-mirror-inner");
    const visual = card.querySelector(".jn-visual-editor");
    const chrome = card.querySelector(".jn-image-chrome");
    let visualHeight = 690;
    let chromeHeight = 34;
    pinHeight(mirrorInner, () => 13336);
    pinHeight(visual, () => visualHeight);
    pinHeight(chrome, () => chromeHeight);

    editor.element.querySelectorAll(".jn-image-media")[0]
      .querySelector(".jn-image-remove-btn").click();
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 1);
    assert.match(editor._session.body, /worlds\/w\/two\.webp/, "the remaining picture stays");
    assert.match(editor._session.body, /First caption/, "the removed picture keeps its caption text");

    editor.element.querySelector(".jn-image-media [data-jn-image-action='layout-right']").click();
    assert.match(editor._session.body, /!\[\]\(worlds\/w\/two\.webp\) <!--jn-image:right-->/);

    const longText = "Long visual paragraph ".repeat(45).trim();
    const gap = [...editor.element.querySelectorAll(".jn-image-text")].at(-1);
    gap.value = longText;
    gap.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(editor._session.body.includes(longText), true);
    assert.match(editor._session.body, /!\[\]\(worlds\/w\/two\.webp\) <!--jn-image:right-->/);

    visualHeight = 860;
    canvas.sizingDirty.add(note._id);
    canvas.refreshGeometry();
    assert.equal(card.style.minHeight, "894px", "long visual text grows the paper to visible content");
    assert.equal(canvas._editorContentHeight(note, card), 894,
      "the hidden source mirror never inflates the long visual note");
    assert.ok(card.querySelector(".jn-card-stamps .jn-stamp"),
      "the attached stamp stays rendered through the visual edits");

    await editor.close();
    card.querySelector(".jn-note-editor")?.remove();
    canvas.setEditingNote(null);
    editor = null;

    opened = await openEditorOnCanvas(note, canvas, opened.fake.note.body);
    editor = opened.editor;
    card = canvas.cardEls.get(note._id);
    assert.equal(card.querySelector(".jn-note-editor").dataset.editorMode, "visual");
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 1);
    assert.equal(editor.element.querySelector(".jn-image-media").dataset.layout, "right");
    assert.equal(editor._session.body.includes(longText), true);
    assert.ok(card.querySelector(".jn-card-stamps .jn-stamp"), "the stamp survives reopening");
    visualHeight = 860;
    pinHeight(card.querySelector(".jn-source-mirror-inner"), () => 13336);
    pinHeight(card.querySelector(".jn-visual-editor"), () => visualHeight);
    pinHeight(card.querySelector(".jn-image-chrome"), () => chromeHeight);
    canvas.sizingDirty.add(note._id);
    canvas.refreshGeometry();
    assert.equal(canvas._editorContentHeight(note, card), 894,
      "reopened visual height remains stable and excludes the hidden mirror");
  } finally {
    if (editor) await editor.close().catch(() => {});
    cleanupCanvas(canvas);
  }
});

test("direct pasted image URLs accept direct image types only and reject ambiguous text", () => {
  for (const extension of ["png", "jpg", "jpeg", "gif", "webp", "avif", "PNG", "JPEG", "Avif"]) {
    const input = `  https://Example.COM/photo.${extension}?size=large#hero  `;
    const expected = new URL(`https://Example.COM/photo.${extension}?size=large#hero`).href;
    assert.equal(directPastedImageUrl(input), expected, extension);
  }
  for (const value of [
    "https://example.com/gallery",
    "https://example.com/photo.png.html",
    "https://user:pass@example.com/photo.png",
    "https://user@example.com/photo.png",
    "https://example.com/photo name.png",
    "https://example.com/photo.png\ncopy",
    "see https://example.com/photo.png",
    "https://example.com/a.png https://example.com/b.png",
    "javascript:alert(1).png",
    "data:image/png;base64,AAAA.png",
    "file:///tmp/photo.png",
    "ftp://example.com/photo.png",
    "//example.com/photo.png",
    "worlds/w/photo.png",
    ""
  ]) {
    assert.equal(directPastedImageUrl(value), null, value);
  }
});

test("source paste converts, opens the visual editor and supports scoped undo/redo", async () => {
  const note = await createNote({ body: "Intro\n" });
  const layout = structuredClone(notesStore.getLayout());
  layout.cards[note._id].sizing = { mode: "manual", width: 320, minHeight: 240 };
  const canvas = mountCanvas([note], layout);
  let editor = null;
  try {
    const opened = await openEditorOnCanvas(note, canvas);
    editor = opened.editor;
    const textarea = editor.element.querySelector(".jn-source-input");
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    let inserts = 0;
    const originalInsert = editor._source.insertText.bind(editor._source);
    editor._source.insertText = (...args) => {
      inserts += 1;
      return originalInsert(...args);
    };
    const url = "https://Example.COM/A.Photo.PNG?q=1#h";
    const event = pasteText(textarea, url);
    const expected = "Intro\n\n![](https://example.com/A.Photo.PNG?q=1#h)";
    assert.equal(event.defaultPrevented, true);
    assert.equal(inserts, 1, "conversion uses the source surface input path");
    assert.equal(editor._source.getValue(), expected);
    assert.equal(editor._session.body, expected);
    assert.equal(editor.element.dataset.editorMode, "visual",
      "automatic paste switches into visual mode immediately");
    assert.equal(editor.element.querySelector(".jn-visual-editor").hidden, false);
    assert.equal(editor.element.querySelector(".jn-source").getAttribute("aria-hidden"), "true");
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 1);
    assert.equal(editor.element.querySelector(".jn-image-photo").getAttribute("src"),
      "https://example.com/A.Photo.PNG?q=1#h");
    assert.equal(editor._imageSourceMode, false);
    const afterFocus = document.activeElement;
    assert.equal(afterFocus.classList.contains("jn-image-text"), true,
      "focus moves to the text gap after the inserted image");
    assert.equal(afterFocus.value, "");
    assert.equal(editor._session.dirty, true);
    await editor._session.flush({ reason: "test" });
    assert.equal(opened.fake.note.body, expected, "normal save persists the converted Markdown");

    const undo = shortcut(afterFocus, "z", { ctrlKey: true });
    assert.equal(undo.defaultPrevented, true, "automatic paste undo is handled");
    assert.equal(editor._session.body, "Intro\n");
    assert.equal(editor._source.getValue(), "Intro\n");
    assert.equal(editor.element.dataset.editorMode, "source");
    assert.equal(editor.element.querySelector(".jn-visual-editor").hidden, true);
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 0);
    assert.equal(document.activeElement, textarea, "undo restores focus to the source surface");
    assert.equal(textarea.selectionStart, "Intro\n".length, "undo restores the original caret");
    await editor._session.flush({ reason: "test" });
    assert.equal(opened.fake.note.body, "Intro\n", "undo saves the restored surrounding text");

    const redo = shortcut(textarea, "z", { ctrlKey: true, shiftKey: true });
    assert.equal(redo.defaultPrevented, true, "automatic paste redo is handled");
    assert.equal(editor._session.body, expected);
    assert.equal(editor.element.dataset.editorMode, "visual");
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 1);
    assert.equal(document.activeElement.classList.contains("jn-image-text"), true,
      "redo restores focus after the image");
    await editor._session.flush({ reason: "test" });
    assert.equal(opened.fake.note.body, expected, "redo saves the converted Markdown again");
  } finally {
    if (editor) await editor.close().catch(() => {});
    cleanupCanvas(canvas);
  }
});

test("empty new note source paste then visual gap paste share scoped undo/redo and save", async () => {
  const note = await createNote({ body: "" });
  const canvas = mountCanvas([note], notesStore.getLayout());
  let editor = null;
  try {
    const opened = await openEditorOnCanvas(note, canvas);
    editor = opened.editor;
    assert.equal(editor.element.dataset.editorMode, "source");
    const textarea = editor.element.querySelector(".jn-source-input");
    textarea.focus();
    textarea.setSelectionRange(0, 0);
    const firstUrl = "http://127.0.0.1:30186/modules/fvtt-journalinator/portrait.png";
    const firstBody = `![](${firstUrl})`;
    const first = pasteText(textarea, firstUrl);
    assert.equal(first.defaultPrevented, true);
    assert.equal(editor._session.body, firstBody);
    assert.equal(editor.element.dataset.editorMode, "visual");
    assert.equal(editor.element.querySelector(".jn-image-photo").getAttribute("src"), firstUrl);
    const firstGap = document.activeElement;
    assert.equal(firstGap.classList.contains("jn-image-text"), true,
      "the following text gap receives focus immediately");
    assert.equal(firstGap.value, "");
    assert.equal(firstGap.selectionStart, 0);

    const secondUrl = "https://cdn.example.com/second.webp?size=2#main";
    const secondBody = `${firstBody}\n\n![](${secondUrl})`;
    const second = pasteText(firstGap, secondUrl);
    assert.equal(second.defaultPrevented, true);
    assert.equal(editor._session.body, secondBody);
    assert.deepEqual(
      [...editor.element.querySelectorAll(".jn-image-photo")].map(img => img.getAttribute("src")),
      [firstUrl, secondUrl]
    );
    assert.equal(document.activeElement.classList.contains("jn-image-text"), true);
    assert.equal(document.activeElement.value, "");
    await editor._session.flush({ reason: "test" });
    assert.equal(opened.fake.note.body, secondBody);

    const undoSecond = shortcut(document.activeElement, "z", { ctrlKey: true });
    assert.equal(undoSecond.defaultPrevented, true);
    assert.equal(editor._session.body, firstBody);
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 1);
    assert.equal(document.activeElement.classList.contains("jn-image-text"), true);
    await editor._session.flush({ reason: "test" });
    assert.equal(opened.fake.note.body, firstBody, "undoing the second paste saves the first image");

    const undoFirst = shortcut(document.activeElement, "z", { ctrlKey: true });
    assert.equal(undoFirst.defaultPrevented, true);
    assert.equal(editor._session.body, "");
    assert.equal(editor.element.dataset.editorMode, "source");
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 0);
    assert.equal(document.activeElement, textarea);
    assert.equal(textarea.selectionStart, 0);
    await editor._session.flush({ reason: "test" });
    assert.equal(opened.fake.note.body, "", "undoing the first paste restores the empty new note");

    const redoFirst = shortcut(textarea, "z", { ctrlKey: true, shiftKey: true });
    assert.equal(redoFirst.defaultPrevented, true);
    assert.equal(editor._session.body, firstBody);
    assert.equal(editor.element.dataset.editorMode, "visual");
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 1);
    assert.equal(document.activeElement.classList.contains("jn-image-text"), true);

    const redoSecond = shortcut(document.activeElement, "z", { ctrlKey: true, shiftKey: true });
    assert.equal(redoSecond.defaultPrevented, true);
    assert.equal(editor._session.body, secondBody);
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 2);
    assert.equal(document.activeElement.classList.contains("jn-image-text"), true);
    await editor._session.flush({ reason: "test" });
    assert.equal(opened.fake.note.body, secondBody, "redo saves both converted images again");
  } finally {
    if (editor) await editor.close().catch(() => {});
    cleanupCanvas(canvas);
  }
});

test("source paste leaves ordinary links, mixed text, unsafe values, code blocks and raw Markdown alone", async () => {
  const note = await createNote({ body: "Intro\n" });
  const canvas = mountCanvas([note], notesStore.getLayout());
  let editor = null;
  try {
    const opened = await openEditorOnCanvas(note, canvas);
    editor = opened.editor;
    const textarea = editor.element.querySelector(".jn-source-input");
    const rejected = [
      "https://example.com/gallery",
      "https://example.com/page.html",
      "https://user:pass@example.com/photo.png",
      "https://example.com/photo name.png",
      "javascript:alert(1).png",
      "data:image/png;base64,AAAA.png",
      "file:///tmp/photo.png",
      "see https://example.com/photo.png",
      "https://example.com/a.png\ncopy"
    ];
    for (const clipboard of rejected) {
      setSourceValue(editor, "Intro\n");
      const caret = textarea.value.length;
      textarea.setSelectionRange(caret, caret);
      const event = pasteText(textarea, clipboard);
      assert.equal(event.defaultPrevented, false, `ordinary paste stays native: ${clipboard}`);
      assert.equal(textarea.value, "Intro\n");
      assert.equal(editor._session.body, "Intro\n");
    }

    setSourceValue(editor, "Intro\n");
    textarea.setSelectionRange(3, 3);
    const nonEmptyLine = pasteText(textarea, "https://example.com/photo.png");
    assert.equal(nonEmptyLine.defaultPrevented, false, "a line containing text is not an empty line");
    assert.equal(textarea.value, "Intro\n");
    assert.equal(editor._session.body, "Intro\n");

    setSourceValue(editor, "```\n\n```");
    textarea.setSelectionRange(4, 4);
    const fenced = pasteText(textarea, "https://example.com/photo.png");
    assert.equal(fenced.defaultPrevented, false, "an empty line inside a fenced code block is not converted");
    assert.equal(textarea.value, "```\n\n```");
    assert.equal(editor._session.body, "```\n\n```");
  } finally {
    if (editor) await editor.close().catch(() => {});
    cleanupCanvas(canvas);
  }
});

test("explicit raw Markdown escape mode never auto-converts pasted image URLs", async () => {
  const body = "![](worlds/w/existing.webp)\n";
  const note = await createNote({ body });
  const canvas = mountCanvas([note], notesStore.getLayout());
  let editor = null;
  try {
    const opened = await openEditorOnCanvas(note, canvas);
    editor = opened.editor;
    assert.equal(editor.element.dataset.editorMode, "visual");
    editor.element.querySelector(".jn-image-source-toggle").click();
    assert.equal(editor.element.dataset.editorMode, "source");
    assert.equal(editor._imageSourceMode, true);
    const textarea = editor.element.querySelector(".jn-source-input");
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    const before = textarea.value;
    const event = pasteText(textarea, "https://example.com/photo.png");
    assert.equal(event.defaultPrevented, false, "raw Markdown keeps native paste");
    assert.equal(textarea.value, before);
    assert.equal(editor._session.body, body);
  } finally {
    if (editor) await editor.close().catch(() => {});
    cleanupCanvas(canvas);
  }
});

test("visual text paste creates a standalone image, keeps existing pictures, focus and save", async () => {
  const body = "![](worlds/w/existing.webp)\n\n";
  const note = await createNote({ body });
  const layout = structuredClone(notesStore.getLayout());
  layout.cards[note._id].sizing = { mode: "manual", width: 320, minHeight: 240 };
  const canvas = mountCanvas([note], layout);
  let editor = null;
  try {
    const opened = await openEditorOnCanvas(note, canvas);
    editor = opened.editor;
    const gaps = [...editor.element.querySelectorAll(".jn-image-text")];
    const gap = gaps.at(-1);
    assert.equal(gap.value, "", "the empty trailing visual text section is ready");
    gap.focus();
    gap.setSelectionRange(0, 0);
    const event = pasteText(gap, "https://cdn.example.com/Photo.WebP?size=2#main");
    const expected = "![](worlds/w/existing.webp)\n\n![](https://cdn.example.com/Photo.WebP?size=2#main)";
    const before = body;
    assert.equal(event.defaultPrevented, true);
    assert.equal(editor._session.body, expected);
    assert.equal(editor._source.getValue(), expected);
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 2,
      "the existing picture stays and the pasted image becomes a second picture");
    const photos = [...editor.element.querySelectorAll(".jn-image-photo")];
    assert.equal(photos[0].getAttribute("src"), "worlds/w/existing.webp");
    assert.equal(photos[1].getAttribute("src"), "https://cdn.example.com/Photo.WebP?size=2#main");
    assert.ok(editor.element.contains(document.activeElement),
      "focus stays in the visual editor after the structure update");
    assert.ok(document.activeElement.classList.contains("jn-image-text"),
      "focus lands in the text section after the inserted image");
    assert.equal(document.activeElement.selectionStart, 0);
    await editor._session.flush({ reason: "test" });
    assert.equal(opened.fake.note.body, expected, "normal save persists the new standalone image");

    const undo = shortcut(document.activeElement, "z", { ctrlKey: true });
    assert.equal(undo.defaultPrevented, true, "visual automatic paste undo is handled");
    assert.equal(editor._session.body, before);
    assert.equal(editor._source.getValue(), before);
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 1);
    assert.equal(document.activeElement.classList.contains("jn-image-text"), true,
      "undo returns focus to the original visual text section");
    await editor._session.flush({ reason: "test" });
    assert.equal(opened.fake.note.body, before, "undo saves the original picture and text");

    const redo = shortcut(document.activeElement, "z", { ctrlKey: true, shiftKey: true });
    assert.equal(redo.defaultPrevented, true, "visual automatic paste redo is handled");
    assert.equal(editor._session.body, expected);
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 2);
    assert.equal(document.activeElement.classList.contains("jn-image-text"), true);
    assert.equal(document.activeElement.selectionStart, 0);
    await editor._session.flush({ reason: "test" });
    assert.equal(opened.fake.note.body, expected);

    const typed = document.activeElement;
    typed.value = "typed after paste";
    typed.dispatchEvent(new Event("input", { bubbles: true }));
    const nativeUndo = shortcut(document.activeElement, "z", { ctrlKey: true });
    assert.equal(nativeUndo.defaultPrevented, false,
      "normal typing clears the scoped paste history and keeps native undo untouched");
    assert.match(editor._session.body, /typed after paste/);
  } finally {
    if (editor) await editor.close().catch(() => {});
    cleanupCanvas(canvas);
  }
});

test("visual paste on an interior empty text line keeps surrounding text standalone", async () => {
  const body = "![](worlds/w/a.webp)\n\nBefore\n\nAfter";
  const note = await createNote({ body });
  const canvas = mountCanvas([note], notesStore.getLayout());
  let editor = null;
  try {
    const opened = await openEditorOnCanvas(note, canvas);
    editor = opened.editor;
    const gap = [...editor.element.querySelectorAll(".jn-image-text")].at(-1);
    assert.equal(gap.value, "Before\n\nAfter");
    gap.focus();
    gap.setSelectionRange("Before\n".length, "Before\n".length);
    const event = pasteText(gap, "https://example.com/interior.jpg?x=1");
    const expected = "![](worlds/w/a.webp)\n\nBefore\n\n![](https://example.com/interior.jpg?x=1)\n\nAfter";
    assert.equal(event.defaultPrevented, true);
    assert.equal(editor._session.body, expected,
      "the inserted image gets blank-line separation and surrounding text is untouched");
    assert.equal(editor.element.querySelectorAll(".jn-image-media").length, 2);
    assert.ok(editor.element.contains(document.activeElement), "focus stays in the visual editor");

    const undo = shortcut(document.activeElement, "z", { ctrlKey: true });
    assert.equal(undo.defaultPrevented, true);
    assert.equal(editor._session.body, body);
    const restoredGap = [...editor.element.querySelectorAll(".jn-image-text")].at(-1);
    assert.equal(document.activeElement, restoredGap);
    assert.equal(restoredGap.selectionStart, "Before\n".length,
      "undo restores the caret within the surrounding text");
    const redo = shortcut(document.activeElement, "z", { ctrlKey: true, shiftKey: true });
    assert.equal(redo.defaultPrevented, true);
    assert.equal(editor._session.body, expected);
  } finally {
    if (editor) await editor.close().catch(() => {});
    cleanupCanvas(canvas);
  }
});

test("visual paste rejects captions, non-empty lines and code blocks", async () => {
  const body = "![](worlds/w/existing.webp)\n\n```\n\n```";
  const note = await createNote({ body });
  const canvas = mountCanvas([note], notesStore.getLayout());
  let editor = null;
  try {
    const opened = await openEditorOnCanvas(note, canvas);
    editor = opened.editor;
    const caption = editor.element.querySelector(".jn-image-caption-input");
    caption.focus();
    const captionEvent = pasteText(caption, "https://example.com/photo.png");
    assert.equal(captionEvent.defaultPrevented, false, "captions keep ordinary paste");
    assert.equal(editor._session.body, body);

    const gaps = [...editor.element.querySelectorAll(".jn-image-text")];
    const gap = gaps.at(-1);
    assert.equal(gap.value, "```\n\n```");
    gap.focus();
    gap.setSelectionRange(4, 4);
    const codeEvent = pasteText(gap, "https://example.com/photo.png");
    assert.equal(codeEvent.defaultPrevented, false, "empty code-block lines are rejected");
    assert.equal(gap.value, "```\n\n```");
    assert.equal(editor._session.body, body);

    gap.setSelectionRange(0, 0);
    const lineEvent = pasteText(gap, "https://example.com/photo.png");
    assert.equal(lineEvent.defaultPrevented, false, "non-empty lines are rejected");
    const ordinary = pasteText(gap, "not an image https://example.com/photo.png");
    assert.equal(ordinary.defaultPrevented, false);
    assert.equal(editor._session.body, body);
  } finally {
    if (editor) await editor.close().catch(() => {});
    cleanupCanvas(canvas);
  }
});

async function linkedFixture({
  bodyA = "# A\n\nBody",
  bodyB = "# B\n\nBody",
  link = {}
} = {}) {
  const b = await createNote({ body: bodyB, x: 520, y: 30 });
  const a = await createNote({ body: bodyA, x: 20, y: 30 });
  a.system.links = [{
    id: "mask-link",
    targetId: b._id,
    sourceAnchorId: MAIN_ANCHOR_ID,
    targetAnchorId: MAIN_ANCHOR_ID,
    ...link
  }];
  const layout = structuredClone(notesStore.getLayout());
  for (const note of [a, b]) {
    layout.cards[note._id].sizing = { mode: "manual", width: 220, minHeight: 120 };
    delete layout.cards[note._id].autoSizeOrigin;
  }
  return { a, b, notes: [a, b], layout };
}

function relatedEvent(type, relatedTarget = null) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "relatedTarget", { configurable: true, value: relatedTarget });
  return event;
}

function maskShapeOf(canvas, noteId) {
  return canvas.svg.querySelector(`.jn-thread-mask-shape[data-note-id="${noteId}"]`);
}

test("shared SVG mask fades only link strokes; pins, labels and hit targets stay outside it", async () => {
  const { a, b, notes, layout } = await linkedFixture({
    link: {
      hint: true,
      pins: [{ x: 300, y: 220 }]
    }
  });
  const canvas = mountCanvas(notes, layout);
  try {
    const mask = canvas.svg.querySelector("mask");
    assert.ok(mask, "one shared SVG fade mask is mounted");
    assert.equal(mask.id, canvas.threadMaskId);
    assert.match(mask.id, /^jn-thread-mask-/);
    assert.ok(mask.querySelector(".jn-thread-mask-bg"));
    assert.equal(mask.querySelectorAll(".jn-thread-mask-shape").length, 2);
    assert.ok(maskShapeOf(canvas, a._id));
    assert.ok(maskShapeOf(canvas, b._id));

    const group = canvas.linkGroupEls.get("mask-link");
    const strokes = group.querySelector(".jn-link-strokes");
    assert.ok(strokes);
    assert.equal(strokes.getAttribute("mask"), null,
      "links stay unmasked until a note is actually active");
    canvas.cardEls.get(a._id).dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    await waitForHover();
    assert.equal(strokes.getAttribute("mask"), `url(#${mask.id})`,
      "only active crossing threads receive the shared fade mask");
    assert.equal(group.hasAttribute("mask"), false, "the outer group is never masked");
    const endpoint = group.querySelector(".jn-thread-pin");
    const pinMarker = group.querySelector(".jn-board-pin");
    const label = group.querySelector(".jn-link-label");
    assert.ok(endpoint && pinMarker && label);
    for (const element of [endpoint, pinMarker, label]) {
      assert.equal(element.closest("[mask]"), null, "pins and labels stay unmasked");
    }
    const hit = canvas.linkHits.querySelector('.jn-link-hit[data-id="mask-link"]');
    assert.ok(hit);
    assert.equal(hit.hasAttribute("mask"), false);
    assert.equal(hit.closest("[mask]"), null, "hit targets stay unmasked");
    assert.equal(canvas.linkHits.querySelector("[mask]"), null);
  } finally {
    cleanupCanvas(canvas);
  }
});

test("hover, focus and editing toggle mask shape classes without rebuilding paths", async () => {
  const { a, b, notes, layout } = await linkedFixture();
  const canvas = mountCanvas(notes, layout);
  try {
    const mask = canvas.svg.querySelector("mask");
    const group = canvas.linkGroupEls.get("mask-link");
    const strokes = group.querySelector(".jn-link-strokes");
    const path = group.querySelector(".jn-thread-layer");
    const initialD = path.getAttribute("d");
    const cardA = canvas.cardEls.get(a._id);
    const cardB = canvas.cardEls.get(b._id);
    const shapeA = maskShapeOf(canvas, a._id);
    const shapeB = maskShapeOf(canvas, b._id);
    const active = id => maskShapeOf(canvas, id).classList.contains("jn-thread-mask-active");
    const masked = () => strokes.getAttribute("mask") === `url(#${mask.id})`;

    cardA.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    await wait(40);
    cardA.dispatchEvent(relatedEvent("pointerout", canvas.root));
    await waitForHover();
    assert.equal(canvas.hoverNoteId, null, "a quick fly-over never activates the fade");
    assert.equal(active(a._id), false);
    assert.equal(masked(), false);

    cardA.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    assert.equal(canvas.hoverNoteId, null, "hover waits before fading crossing threads");
    assert.equal(active(a._id), false);
    await waitForHover();
    assert.equal(canvas.hoverNoteId, a._id);
    assert.equal(active(a._id), true, "dwelling on paper fades crossing strokes");
    assert.equal(active(b._id), false);
    assert.equal(masked(), true, "the crossing thread receives the shared fade mask");
    assert.equal(canvas.svg.querySelector("mask"), mask, "hover reuses the mask node");
    assert.equal(canvas.linkGroupEls.get("mask-link"), group, "hover reuses the thread group");
    assert.equal(path.getAttribute("d"), initialD, "hover never rebuilds the path");

    cardB.dispatchEvent(relatedEvent("pointerover", cardA));
    assert.equal(canvas.hoverNoteId, null, "moving onto another paper restarts the dwell");
    assert.equal(active(a._id), false);
    assert.equal(active(b._id), false);
    await waitForHover();
    assert.equal(active(a._id), false);
    assert.equal(active(b._id), true, "dwelling on another paper moves the fade");
    assert.equal(masked(), true);

    cardB.querySelector(".jn-card-paper").dispatchEvent(relatedEvent("pointerout", cardB));
    assert.equal(active(b._id), true, "moving within the same paper keeps the fade");
    cardB.dispatchEvent(relatedEvent("pointerout", canvas.root));
    assert.equal(canvas.hoverNoteId, null);
    assert.equal(active(b._id), false, "leaving the paper clears the hover fade");
    assert.equal(masked(), false, "leaving the paper releases the thread mask");

    cardA.dispatchEvent(new Event("focusin", { bubbles: true }));
    assert.equal(canvas.focusedNoteId, a._id);
    assert.equal(active(a._id), true, "focused paper fades crossing strokes");
    assert.equal(masked(), true);
    cardA.querySelector(".jn-card-paper").dispatchEvent(relatedEvent("focusout", cardA));
    assert.equal(active(a._id), true, "focus moving within the same paper keeps the fade");
    cardA.dispatchEvent(relatedEvent("focusout", document.body));
    assert.equal(canvas.focusedNoteId, null);
    assert.equal(active(a._id), false, "focus leaving the paper clears the focus fade");
    assert.equal(masked(), false);

    canvas.setEditingNote(a._id);
    assert.equal(active(a._id), true, "the editing paper is faded");
    cardA.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    await waitForHover();
    assert.equal(canvas.hoverNoteId, a._id);
    canvas.setEditingNote(null);
    assert.equal(active(a._id), true, "hover survives ending the edit state");
    cardA.dispatchEvent(relatedEvent("pointerout", canvas.root));
    assert.equal(active(a._id), false);
    assert.equal(masked(), false);

    cardA.classList.add("jn-being-edited");
    canvas.links.syncMaskState();
    assert.equal(active(a._id), true, "a remotely locked paper fades crossing strokes");
    cardA.classList.remove("jn-being-edited");
    canvas.links.syncMaskState();
    assert.equal(active(a._id), false, "clearing the remote edit state clears the fade");
    assert.equal(canvas.svg.querySelector("mask"), mask);
    assert.equal(canvas.linkGroupEls.get("mask-link"), group);
    assert.equal(path.getAttribute("d"), initialD);
  } finally {
    cleanupCanvas(canvas);
  }
});

test("dwelling on a note leaves unrelated threads untouched and keeps path nodes stable", async () => {
  const { a, notes, layout } = await linkedFixture();
  const c = await createNote({ body: "# C", x: 520, y: 350 });
  const d = await createNote({ body: "# D", x: 520, y: 600 });
  c.system.links = [{
    id: "far-link",
    targetId: d._id,
    sourceAnchorId: MAIN_ANCHOR_ID,
    targetAnchorId: MAIN_ANCHOR_ID
  }];
  const expanded = structuredClone(notesStore.getLayout());
  for (const note of [...notes, c, d]) {
    expanded.cards[note._id].sizing = { mode: "manual", width: 220, minHeight: 120 };
    delete expanded.cards[note._id].autoSizeOrigin;
  }
  const canvas = mountCanvas([...notes, c, d], expanded);
  try {
    const mask = canvas.svg.querySelector("mask");
    const nearGroup = canvas.linkGroupEls.get("mask-link");
    const farGroup = canvas.linkGroupEls.get("far-link");
    const nearStrokes = nearGroup.querySelector(".jn-link-strokes");
    const farStrokes = farGroup.querySelector(".jn-link-strokes");
    const nearPath = nearGroup.querySelector(".jn-thread-layer");
    const farPath = farGroup.querySelector(".jn-thread-layer");
    const nearD = nearPath.getAttribute("d");
    const farD = farPath.getAttribute("d");

    canvas.cardEls.get(a._id).dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    await waitForHover();

    assert.equal(nearStrokes.getAttribute("mask"), `url(#${mask.id})`,
      "the thread crossing the hovered note gets the fade mask");
    assert.equal(farStrokes.getAttribute("mask"), null,
      "an unrelated thread never joins the fade mask");
    assert.equal(canvas.svg.querySelector("mask"), mask);
    assert.equal(canvas.linkGroupEls.get("mask-link"), nearGroup);
    assert.equal(canvas.linkGroupEls.get("far-link"), farGroup);
    assert.equal(nearPath.getAttribute("d"), nearD, "hover never rebuilds a path");
    assert.equal(farPath.getAttribute("d"), farD, "hover never touches unrelated paths");
    assert.equal(nearStrokes, nearGroup.querySelector(".jn-link-strokes"));
    assert.equal(farStrokes, farGroup.querySelector(".jn-link-strokes"));
  } finally {
    cleanupCanvas(canvas);
  }
});

test("visual editor hover, focus and editing keep its paper faded, then clear", async () => {
  const { a, b, notes, layout } = await linkedFixture({
    bodyA: "![](worlds/w/a.webp)\n\nVisual tail"
  });
  const canvas = mountCanvas(notes, layout);
  let editor = null;
  try {
    const opened = await openEditorOnCanvas(a, canvas);
    editor = opened.editor;
    assert.equal(editor.element.dataset.editorMode, "visual");
    const active = id => maskShapeOf(canvas, id).classList.contains("jn-thread-mask-active");
    assert.equal(active(a._id), true, "editing visual paper is faded before hover/focus");
    assert.equal(active(b._id), false);

    const visual = editor.element.querySelector(".jn-visual-editor");
    const caption = editor.element.querySelector(".jn-image-caption-input");
    visual.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    assert.equal(canvas.hoverNoteId, null, "editor hover also waits before activating");
    await waitForHover();
    assert.equal(canvas.hoverNoteId, a._id, "pointer over the visual editor is paper hover");
    assert.equal(active(a._id), true);
    visual.dispatchEvent(relatedEvent("pointerout", canvas.root));
    assert.equal(canvas.hoverNoteId, null);

    caption.dispatchEvent(new Event("focusin", { bubbles: true }));
    assert.equal(canvas.focusedNoteId, a._id, "focus inside the visual editor is paper focus");
    assert.equal(active(a._id), true);
    caption.dispatchEvent(relatedEvent("focusout", document.body));
    assert.equal(canvas.focusedNoteId, null);

    canvas.setEditingNote(null);
    assert.equal(active(a._id), false, "closing/clearing the edit state removes the fade");
    assert.equal(canvas.svg.querySelector("mask"), canvas.maskShapeEls.get(a._id).ownerSVGElement.querySelector("mask"));
  } finally {
    if (editor) await editor.close().catch(() => {});
    canvas.setEditingNote(null);
    cleanupCanvas(canvas);
  }
});

test("mask geometry updates in place when cards move, are added or torn", async () => {
  const { a, b, notes, layout } = await linkedFixture();
  const canvas = mountCanvas(notes, layout);
  try {
    const mask = canvas.svg.querySelector("mask");
    const group = canvas.linkGroupEls.get("mask-link");
    const path = group.querySelector(".jn-thread-layer");
    const shapeA = maskShapeOf(canvas, a._id);
    const shapeB = maskShapeOf(canvas, b._id);
    const beforeA = shapeA.getAttribute("points");
    const beforeB = shapeB.getAttribute("points");
    const beforeD = path.getAttribute("d");

    const moved = structuredClone(layout);
    moved.cards[b._id].x += 120;
    canvas.update(notes, moved);
    assert.equal(canvas.svg.querySelector("mask"), mask, "geometry keeps the shared mask node");
    assert.equal(canvas.linkGroupEls.get("mask-link"), group, "geometry keeps the thread group");
    assert.equal(maskShapeOf(canvas, a._id), shapeA, "geometry keeps mask polygons in place");
    assert.equal(maskShapeOf(canvas, b._id), shapeB);
    assert.equal(shapeA.getAttribute("points"), beforeA, "unrelated silhouette points are untouched");
    assert.notEqual(shapeB.getAttribute("points"), beforeB, "the moved paper silhouette follows its box");
    assert.notEqual(path.getAttribute("d"), beforeD, "thread geometry still updates");

    const bounds = {
      x: Number(mask.getAttribute("x")),
      y: Number(mask.getAttribute("y")),
      width: Number(mask.getAttribute("width")),
      height: Number(mask.getAttribute("height"))
    };
    for (const shape of [shapeA, shapeB]) {
      for (const pair of shape.getAttribute("points").trim().split(/\s+/)) {
        const [x, y] = pair.split(",").map(Number);
        assert.ok(x >= bounds.x && x <= bounds.x + bounds.width, "shape stays inside mask width");
        assert.ok(y >= bounds.y && y <= bounds.y + bounds.height, "shape stays inside mask height");
      }
    }

    const isolated = await createNote({ body: "# Isolated\n\nquiet", x: 900, y: 420 });
    const expandedLayout = structuredClone(notesStore.getLayout());
    for (const note of [...notes, isolated]) {
      expandedLayout.cards[note._id].sizing = { mode: "manual", width: 220, minHeight: 120 };
      delete expandedLayout.cards[note._id].autoSizeOrigin;
    }
    canvas.update([...notes, isolated], expandedLayout);
    assert.equal(canvas.linkGroupEls.get("mask-link"), group,
      "adding an isolated note keeps existing thread nodes");
    assert.equal(canvas.svg.querySelector("mask"), mask);
    assert.equal(mask.querySelectorAll(".jn-thread-mask-shape").length, 3,
      "the shared mask gains the isolated paper silhouette in place");
    assert.ok(maskShapeOf(canvas, isolated._id));

    const torn = structuredClone(expandedLayout);
    torn.cards[a._id].rotation = 0;
    notes[0].system.skin = { ...notes[0].system.skin, torn: true };
    canvas.update([...notes, isolated], torn);
    const tornPoints = maskShapeOf(canvas, a._id).getAttribute("points")
      .trim().split(/\s+/).map(pair => {
        const [x, y] = pair.split(",").map(Number);
        return { x, y };
      });
    const box = canvas.cardBox(a._id);
    const expected = silhouetteWorldPoints(resolveSilhouette({
      edge: { shape: "torn", amount: 0.024 }, seed: a._id, width: box.w, height: box.h
    }), { x: box.x, y: box.y, w: box.w, h: box.h, rotation: box.rotation });
    assert.equal(tornPoints.length, expected.length, "torn mask uses the shared silhouette recipe");
    for (let index = 0; index < expected.length; index += 1) {
      assert.ok(Math.abs(tornPoints[index].x - expected[index].x) < 0.01, "torn x point matches");
      assert.ok(Math.abs(tornPoints[index].y - expected[index].y) < 0.01, "torn y point matches");
    }
    const tornGroup = canvas.linkGroupEls.get("mask-link");
    const tornMask = canvas.svg.querySelector("mask");
    canvas.update(notes, torn);
    assert.equal(canvas.linkGroupEls.get("mask-link"), tornGroup,
      "removing the isolated note keeps existing thread nodes");
    assert.equal(canvas.svg.querySelector("mask"), tornMask,
      "removing the isolated note keeps the shared mask node");
    assert.equal(canvas.svg.querySelectorAll(".jn-thread-mask-shape").length, 2,
      "removing the isolated note prunes only its mask silhouette");
    assert.equal(maskShapeOf(canvas, isolated._id), null);
  } finally {
    cleanupCanvas(canvas);
  }
});

test("local thread overlay CSS uses the theme fade tokens and respects reduced motion", () => {
  assert.match(manifestCss, /\.jn-thread-mask-bg\s*\{[^}]*fill:\s*#fff/s);
  assert.match(manifestCss,
    /\.jn-thread-mask-shape\s*\{[^}]*fill:\s*#fff[^}]*transition:[^}]*var\(--jn-sc-thread-fade-time/s);
  assert.match(manifestCss,
    /\.jn-thread-mask-shape\.jn-thread-mask-active\s*\{[^}]*fill:\s*var\(--jn-sc-thread-fade-fill/s);
  assert.match(manifestCss,
    /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.jn-thread-mask-shape\s*\{[^}]*transition:\s*none/s);
});
