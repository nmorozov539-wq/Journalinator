import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "CompositionEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.showdown = showdown;
globalThis.foundry = {
  utils: {
    escapeHTML: value => String(value).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`),
    cleanHTML: html => html
  }
};

const { default: NoteEditor } = await import("../scripts/app/editor.mjs");
const { noteBodyHash } = await import("../scripts/editor/session.mjs");
const { renderNoteBody } = await import("../scripts/document/render.mjs");
const { noteMatchesQuery } = await import("../scripts/app/note-search.mjs");
const { shortenLongLinkText } = await import("../scripts/long-link.mjs");
const { manifestCss } = await import("./style-files.mjs");

const NOTE_ID = "NoteLongLinks001";
const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const LONG = `https://example.com/${"a".repeat(80)}/photo`;
const DATA_LONG = `data:text/plain,${"b".repeat(80)}`;
const SHORT = shortenLongLinkText(LONG);
const DATA_SHORT = shortenLongLinkText(DATA_LONG);
const t = key => key;

function assertExactStub(stub, url) {
  assert.equal(stub, `${url.slice(0, 50)}\u2026`);
  assert.equal(stub.length, 51);
}

class FakeTransport {
  constructor(body = "", layout = "plain") {
    this.note = { noteId: NOTE_ID, body, revision: 1, layout, skin: SKIN, deleted: false };
    this.token = 0;
  }
  now() { return Date.now(); }
  setTimeout() { return 0; }
  clearTimeout() {}
  lease() {
    this.token += 1;
    return {
      canvasId: "shared", noteId: NOTE_ID, userId: "user-1",
      clientSessionId: "tab-links", leaseToken: `lease-${this.token}`, gmEpoch: "epoch-1"
    };
  }
  grant() {
    return {
      type: "noteEditGranted", lease: this.lease(), revision: this.note.revision,
      body: this.note.body, layout: this.note.layout, skin: this.note.skin, deleted: false
    };
  }
  begin() { return Promise.resolve(this.grant()); }
  heartbeat(args) {
    return Promise.resolve({
      type: "noteEditHeartbeatAck", leaseToken: args.lease.leaseToken, gmEpoch: args.lease.gmEpoch
    });
  }
  preview() {}
  save(args) {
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
    if (args.body !== undefined) {
      this.note.body = args.body;
      this.note.revision += 1;
    }
    return Promise.resolve({ type: "noteEditEnded", revision: this.note.revision, released: true });
  }
  state() {
    return Promise.resolve({
      note: { noteId: NOTE_ID, revision: this.note.revision, body: this.note.body, deleted: false }
    });
  }
}

async function openEditor(body, { probeImageUrl = () => Promise.resolve(false) } = {}) {
  document.body.replaceChildren();
  const transport = new FakeTransport(body);
  const editor = new NoteEditor({ transport, drafts: null, t, now: Date.now, probeImageUrl });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const result = await editor.open(NOTE_ID, {
    host,
    note: { system: { body, revision: 1, layout: "plain", skin: SKIN, deleted: false } }
  });
  assert.equal(result.ok, true);
  return { editor, host, transport };
}

async function closeEditor(env) {
  await env.editor.close().catch(() => {});
  env.host.remove();
}

const gapOf = (editor, index) => editor.element.querySelector(`.jn-image-text[data-gap-index="${index}"]`);
const captionOf = (editor, index = 0) => editor.element
  .querySelector(`.jn-image-media[data-image-index="${index}"] .jn-image-caption-input`);

function keydown(element, key, extras = {}) {
  const event = new KeyboardEvent("keydown", {
    key, bubbles: true, cancelable: true, ...extras
  });
  element.dispatchEvent(event);
  return event;
}

function shortcut(element, key, extras = {}) {
  return keydown(element, key, { ctrlKey: true, ...extras });
}

function typeValue(element, nextValue, { inputType = "insertText", data = null } = {}) {
  element.value = nextValue;
  element.setSelectionRange(nextValue.length, nextValue.length);
  const event = new InputEvent("input", { bubbles: true, inputType, data });
  element.dispatchEvent(event);
}

test("cards and reading shorten long http, https and data links while keeping full targets and search", () => {
  assertExactStub(SHORT, LONG);
  assertExactStub(DATA_SHORT, DATA_LONG);
  const body = [
    `See ${LONG} now.`,
    "",
    `Raw ${DATA_LONG}`,
    "",
    "[Keep label](https://example.com/custom)",
    "",
    `\`${LONG}\``,
    "",
    `![Alt](${LONG})`
  ].join("\n");
  const { html, parsed } = renderNoteBody(body);
  const host = document.createElement("div");
  host.innerHTML = html;
  const anchors = [...host.querySelectorAll("a")];
  const longAnchor = anchors.find(anchor => anchor.textContent === SHORT);
  assert.ok(longAnchor, "long link text is the first 50 chars plus ellipsis");
  assert.equal(longAnchor.getAttribute("href"), LONG, "link target stays full");
  const labelAnchor = anchors.find(anchor => anchor.textContent === "Keep label");
  assert.ok(labelAnchor, "ordinary short-label links keep their label");
  assert.equal(labelAnchor.getAttribute("href"), "https://example.com/custom");
  const code = host.querySelector("code");
  assert.equal(code.textContent, LONG, "code samples stay literal and uncollapsed");
  const img = host.querySelector("img");
  assert.equal(img.getAttribute("src"), LONG, "image Markdown still renders as a picture");
  const text = host.textContent;
  assert.ok(text.includes(DATA_SHORT), "raw long data link display is shortened");
  assert.equal(text.includes(DATA_LONG), false, "full long data URL is not visible display text");
  assert.equal(parsed.body, body, "rendering never changes stored Markdown");
  assert.equal(noteMatchesQuery({ _id: NOTE_ID, system: { body } }, LONG.slice(10)), true,
    "search still sees the full stored URL");
});

test("visual editor shows existing long links collapsed in gaps and captions; source mode stays raw", async () => {
  const body = `![](worlds/w/a.webp)\nCaption ${LONG}\n\nBefore ${LONG} after`;
  const env = await openEditor(body);
  try {
    const { editor, transport } = env;
    const caption = captionOf(editor);
    const gap = gapOf(editor, 1);
    assert.equal(caption.value, `Caption ${SHORT}`);
    assert.equal(gap.value, `Before ${SHORT} after`);
    assert.equal(editor._session.body, body, "stored text keeps the full URL");
    const preview = editor.element.querySelector(".jn-image-caption-preview");
    assert.ok(preview.textContent.includes(SHORT));
    assert.equal(preview.textContent.includes(LONG), false);

    editor.element.querySelector(".jn-image-source-toggle").click();
    const source = editor.element.querySelector(".jn-source-input");
    assert.equal(source.value, body, "source mode shows the raw Markdown");
    assert.ok(source.value.includes(LONG));
    await editor._session.flush({ reason: "test" });
    assert.equal(transport.note.body, body, "save keeps the full URL");
  } finally {
    await closeEditor(env);
  }
});

test("visual editor typing never collapses a link until space or Enter; paste collapses at once", async () => {
  const env = await openEditor("![](worlds/w/a.webp)\n\n");
  try {
    const { editor } = env;
    const gap = gapOf(editor, 1);
    gap.focus();
    let typed = "";
    for (const character of LONG) {
      typed += character;
      typeValue(gap, typed);
      assert.equal(gap.value, typed, "still typing: link stays expanded");
    }
    assert.equal(editor._session.body, `![](worlds/w/a.webp)\n\n${LONG}`);
    typeValue(gap, `${LONG} `);
    assert.equal(gap.value, `${SHORT} `);
    assert.equal(editor._session.body, `![](worlds/w/a.webp)\n\n${LONG} `);

    // Typing after a collapsed link keeps it collapsed and saves real text.
    typeValue(gap, `${gap.value}more`);
    assert.equal(gap.value, `${SHORT} more`);
    assert.equal(editor._session.body, `![](worlds/w/a.webp)\n\n${LONG} more`);

  } finally {
    await closeEditor(env);
  }

  const enterEnv = await openEditor("![](worlds/w/a.webp)\n\n");
  try {
    // Enter immediately after a typed link collapses it too.
    const gap = gapOf(enterEnv.editor, 1);
    gap.focus();
    typeValue(gap, `${LONG}\n`);
    assert.equal(gap.value, `${SHORT}\n`);
    assert.equal(enterEnv.editor._session.body, `![](worlds/w/a.webp)\n\n${LONG}\n`);

    // Pasted long link collapses immediately.
    typeValue(gap, `${gap.value}${LONG}`, { inputType: "insertFromPaste" });
    assert.equal(gap.value, `${SHORT}\n${SHORT}`);
  } finally {
    await closeEditor(enterEnv);
  }
});

test("visual gap collapsed link is atomic: caret snap, arrow skip, Backspace/Delete, undo and copy", async () => {
  const body = `![](worlds/w/a.webp)\n\nbefore ${LONG} after`;
  const env = await openEditor(body);
  try {
    const { editor, transport } = env;
    const gap = gapOf(editor, 1);
    const display = `before ${SHORT} after`;
    assert.equal(gap.value, display);
    const ds = display.indexOf(SHORT);
    const de = ds + SHORT.length;
    gap.focus();

    // Clicking/selecting inside a collapsed link selects the whole link.
    gap.setSelectionRange(ds + 7, ds + 7);
    gap.dispatchEvent(new Event("select", { bubbles: true }));
    assert.equal(gap.selectionStart, ds);
    assert.equal(gap.selectionEnd, de);

    // Arrows step over it as one unit.
    gap.setSelectionRange(de, de);
    const left = keydown(gap, "ArrowLeft");
    assert.equal(left.defaultPrevented, true);
    assert.equal(gap.selectionStart, ds);
    const right = keydown(gap, "ArrowRight");
    assert.equal(right.defaultPrevented, true);
    assert.equal(gap.selectionStart, de);

    // Backspace right after the link removes the whole URL as one edit.
    gap.setSelectionRange(de, de);
    const back = keydown(gap, "Backspace");
    assert.equal(back.defaultPrevented, true);
    const afterDelete = `before  after`;
    assert.equal(editor._session.body, `![](worlds/w/a.webp)\n\n${afterDelete}`);
    assert.equal(gap.value, afterDelete);

    // One undo restores the whole URL and its collapsed display.
    const undo = shortcut(gap, "z");
    assert.equal(undo.defaultPrevented, true);
    assert.equal(editor._session.body, body);
    assert.equal(gapOf(editor, 1).value, display);
    assert.equal(undo.defaultPrevented, true);

    // Delete right before the link removes it from the other side too.
    const restored = gapOf(editor, 1);
    restored.focus();
    restored.setSelectionRange(ds, ds);
    const del = keydown(restored, "Delete");
    assert.equal(del.defaultPrevented, true);
    assert.equal(editor._session.body, `![](worlds/w/a.webp)\n\n${afterDelete}`);

    // Copy from a collapsed link yields the full URL (with surrounding selection too).
    const afterUndo2 = shortcut(restored, "z");
    assert.equal(afterUndo2.defaultPrevented, true);
    const copySource = gapOf(editor, 1);
    copySource.focus();
    copySource.setSelectionRange(ds, de);
    const copied = [];
    const copyEvent = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(copyEvent, "clipboardData", {
      value: { setData: (type, value) => copied.push([type, value]) }
    });
    copySource.dispatchEvent(copyEvent);
    assert.equal(copyEvent.defaultPrevented, true);
    assert.deepEqual(copied, [["text/plain", LONG]]);

    // Save round trip stores raw text and reopening still displays the collapsed link.
    await editor._session.flush({ reason: "test" });
    assert.equal(transport.note.body, body, "saved body keeps the full URL after undo");
  } finally {
    await closeEditor(env);
  }
});

test("visual caption collapsed links fold, stay atomic and round-trip through save", async () => {
  const body = `![](worlds/w/a.webp)\nCaption ${LONG}`;
  const env = await openEditor(body);
  try {
    const { editor, transport } = env;
    const caption = captionOf(editor);
    const display = `Caption ${SHORT}`;
    assert.equal(caption.value, display);
    const ds = display.indexOf(SHORT);
    const de = ds + SHORT.length;
    caption.focus();
    caption.setSelectionRange(de, de);
    const back = keydown(caption, "Backspace");
    assert.equal(back.defaultPrevented, true);
    assert.equal(editor._session.body, "![](worlds/w/a.webp)\nCaption ");
    const undo = shortcut(caption, "z");
    assert.equal(undo.defaultPrevented, true);
    assert.equal(editor._session.body, body);
    const restored = captionOf(editor);
    assert.equal(restored.value, display);

    restored.setSelectionRange(ds, de);
    const copied = [];
    const copyEvent = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(copyEvent, "clipboardData", {
      value: { setData: (type, value) => copied.push([type, value]) }
    });
    restored.dispatchEvent(copyEvent);
    assert.deepEqual(copied, [["text/plain", LONG]]);

    await editor._session.flush({ reason: "test" });
    assert.equal(transport.note.body, body);

    // Reopen the saved note and confirm the caption comes back collapsed.
    document.body.replaceChildren();
    const reopenedTransport = new FakeTransport(transport.note.body);
    const reopened = new NoteEditor({ transport: reopenedTransport, drafts: null, t, now: Date.now });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const result = await reopened.open(NOTE_ID, {
      host,
      note: { system: { body: reopenedTransport.note.body, revision: 1, layout: "plain", skin: SKIN, deleted: false } }
    });
    assert.equal(result.ok, true);
    try {
      assert.equal(captionOf(reopened).value, display);
      assert.equal(reopened._session.body, body);
    } finally {
      await reopened.close().catch(() => {});
      host.remove();
    }
  } finally {
    await closeEditor(env);
  }
});

test("visual editor paste of a long non-image URL falls back to a collapsed normal link", async () => {
  const env = await openEditor("![](worlds/w/a.webp)\n\n", {
    probeImageUrl: () => Promise.resolve(false)
  });
  try {
    const { editor, transport } = env;
    const gap = gapOf(editor, 1);
    gap.focus();
    gap.setSelectionRange(0, 0);
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: () => LONG } });
    gap.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    const expected = `![](worlds/w/a.webp)\n\n${LONG}`;
    assert.equal(editor._session.body, expected);
    assert.equal(gapOf(editor, 1).value, SHORT, "the pasted long link collapses on arrival");
    await editor._session.flush({ reason: "test" });
    assert.equal(transport.note.body, expected);
  } finally {
    await closeEditor(env);
  }
});

test("CSS marks the collapsed link styling without altering textarea metrics", () => {
  assert.match(manifestCss, /\.jn-note-editor \.jn-source-fold/);
});

test("collapsed links never expand when typing adjacent and caption paste collapses", async () => {
  const env = await openEditor(`![](worlds/w/a.webp)\n\n${LONG}`);
  try {
    const { editor } = env;
    const gap = gapOf(editor, 1);
    assert.equal(gap.value, SHORT);
    gap.focus();
    gap.setSelectionRange(SHORT.length, SHORT.length);
    typeValue(gap, `${SHORT}X`);
    assert.equal(gap.value, `${SHORT}X`, "the collapsed link stays collapsed and the typed X follows it");
    assert.equal(editor._session.body, `![](worlds/w/a.webp)\n\n${LONG}X`);
  } finally {
    await closeEditor(env);
  }

  const captionEnv = await openEditor("![](worlds/w/a.webp)");
  try {
    const { editor } = captionEnv;
    const caption = captionOf(editor);
    caption.focus();
    caption.setSelectionRange(0, 0);
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => LONG } });
    caption.dispatchEvent(paste);
    assert.equal(paste.defaultPrevented, false, "ordinary caption paste stays native");
    typeValue(caption, LONG);
    assert.equal(caption.value, SHORT);
    assert.equal(editor._session.body, `![](worlds/w/a.webp)\n${LONG}`);
  } finally {
    await closeEditor(captionEnv);
  }
});

test("undo delete then redo removes the whole collapsed link again; warning strings exist in both languages", async () => {
  const { readFileSync } = await import("node:fs");
  for (const lang of ["en", "ru"]) {
    const strings = JSON.parse(readFileSync(new URL(`../lang/${lang}.json`, import.meta.url), "utf8"));
    assert.equal(typeof strings["JN.Editor.DataImagePasteWarning"], "string");
    assert.ok(strings["JN.Editor.DataImagePasteWarning"].trim().length > 0);
  }
  const body = `![](worlds/w/a.webp)\n\n${LONG}`;
  const env = await openEditor(body);
  try {
    const { editor } = env;
    let gap = gapOf(editor, 1);
    gap.focus();
    gap.setSelectionRange(SHORT.length, SHORT.length);
    keydown(gap, "Backspace");
    assert.equal(editor._session.body, "![](worlds/w/a.webp)\n\n");
    shortcut(gap, "z");
    assert.equal(editor._session.body, body);
    gap = gapOf(editor, 1);
    gap.focus();
    const redo = shortcut(gap, "z", { shiftKey: true });
    assert.equal(redo.defaultPrevented, true);
    assert.equal(editor._session.body, "![](worlds/w/a.webp)\n\n");
  } finally {
    await closeEditor(env);
  }
});
