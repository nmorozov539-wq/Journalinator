import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "CompositionEvent", "Range", "NodeFilter"
]) {
  globalThis[key] = dom.window[key];
}

const { default: NoteEditor } = await import("../scripts/app/editor.mjs");
const { ImageEditor } = await import("../scripts/editor/image-editor.mjs");
const { noteBodyHash } = await import("../scripts/editor/session.mjs");
const { imageSections } = await import("../scripts/document/image-layout.mjs");
const captionOps = await import("../scripts/editor/image-caption.mjs");
const { manifestCss } = await import("./style-files.mjs");

const NOTE_ID = "NoteImageEditor001";
const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };

const STRINGS = {
  "JN.Image.Inline": "Inline",
  "JN.Image.Left": "Left",
  "JN.Image.Right": "Right",
  "JN.Image.Layout": "Layout",
  "JN.Image.Caption": "Write a caption…",
  "JN.Image.CaptionHint": "This line becomes the image caption",
  "JN.Image.Remove": "Remove image",
  "JN.Image.Source": "Markdown",
  "JN.Image.Edit": "Edit caption",
  "JN.Image.Done": "Done"
};
const t = key => STRINGS[key] ?? key;

class FakeTransport {
  constructor(body = "", layout = "plain") {
    this.note = {
      noteId: NOTE_ID, body, revision: 1, layout, skin: SKIN,
      template: null, deleted: false
    };
    this.token = 0;
    this.calls = [];
    this.beginImpl = null;
  }
  now() { return Date.now(); }
  setTimeout() { return 0; }
  clearTimeout() {}
  lease() {
    this.token += 1;
    return {
      canvasId: "shared", noteId: NOTE_ID, userId: "user-1",
      clientSessionId: "tab-image", leaseToken: `lease-${this.token}`, gmEpoch: "epoch-1"
    };
  }
  grant() {
    return {
      type: "noteEditGranted", lease: this.lease(), revision: this.note.revision,
      body: this.note.body, layout: this.note.layout, skin: this.note.skin,
      template: this.note.template, deleted: false
    };
  }
  begin(args) {
    this.calls.push({ name: "begin", args });
    if (this.beginImpl) return this.beginImpl(args);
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
        noteId: NOTE_ID, revision: this.note.revision, body: this.note.body,
        layout: this.note.layout, skin: this.note.skin,
        template: this.note.template, deleted: false
      }
    });
  }
}

async function openEditor(body = "![](worlds/w/a.webp)", {
  transport = null,
  imageDialog = null,
  note = undefined
} = {}) {
  document.body.replaceChildren();
  const fake = transport ?? new FakeTransport(body);
  const editor = new NoteEditor({ transport: fake, drafts: null, t, imageDialog, now: Date.now });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const resolved = note ?? {
    system: { body, revision: 1, layout: "plain", skin: SKIN, deleted: false }
  };
  const result = await editor.open(NOTE_ID, { host, note: resolved });
  return { editor, fake, host, result };
}

async function closeEditor(env) {
  await env.editor.close().catch(() => {});
  env.host.remove();
}

const sourceOf = editor => editor.element.querySelector(".jn-source-input");
const visualOf = editor => editor.element.querySelector(".jn-visual-editor");
const mediaOf = (editor, index = 0) => editor.element.querySelector(`.jn-image-media[data-image-index="${index}"]`);
const captionOf = (editor, index = 0) => mediaOf(editor, index)?.querySelector(".jn-image-caption-input");
const gapOf = (editor, index) => editor.element.querySelector(`.jn-image-text[data-gap-index="${index}"]`);

function setTextarea(element, value, start = value.length, end = start) {
  element.value = value;
  element.selectionStart = start;
  element.selectionEnd = end;
  element.dispatchEvent(new Event("input", { bubbles: true }));
  return element;
}

function keydown(element, key, extras = {}) {
  const event = new KeyboardEvent("keydown", {
    key, bubbles: true, cancelable: true, ...extras
  });
  element.dispatchEvent(event);
  return event;
}

test("pure caption ops only touch the target image and keep other lines intact", () => {
  const body = "# Title\n\n![](a/one.webp) <!--jn-image:left-->\nOld caption\n\nBody line\n\n![](a/two.webp)\nSecond caption\n\nTail";
  const updated = captionOps.setImageCaption(body, 0, "New *caption*");
  assert.equal(updated,
    "# Title\n\n![](a/one.webp) <!--jn-image:left-->\nNew *caption*\n\nBody line\n\n![](a/two.webp)\nSecond caption\n\nTail");
  assert.equal(captionOps.setImageCaption(body, 1, "Second caption"), body,
    "untouched image caption produces no rewrite");
  assert.equal(captionOps.setImageCaption(body, 0, ""),
    "# Title\n\n![](a/one.webp) <!--jn-image:left-->\n\nBody line\n\n![](a/two.webp)\nSecond caption\n\nTail");

  const noCaption = "Intro\n\n![](a/one.webp)\n\nAfter";
  assert.equal(captionOps.setImageCaption(noCaption, 0, "Fresh"),
    "Intro\n\n![](a/one.webp)\nFresh\n\nAfter");
  assert.equal(captionOps.setImageLayout(body, 0, "right"),
    "# Title\n\n![](a/one.webp) <!--jn-image:right-->\nOld caption\n\nBody line\n\n![](a/two.webp)\nSecond caption\n\nTail");
  assert.equal(captionOps.setImageLayout(body, 1, "left"),
    "# Title\n\n![](a/one.webp) <!--jn-image:left-->\nOld caption\n\nBody line\n\n![](a/two.webp) <!--jn-image:left-->\nSecond caption\n\nTail");
  assert.equal(captionOps.setImageLayout(body, 0, "inline"),
    "# Title\n\n![](a/one.webp)\nOld caption\n\nBody line\n\n![](a/two.webp)\nSecond caption\n\nTail");
});

test("pure Enter, Shift+Enter, blank-line detach, rejoin and photo removal", () => {
  const body = "![](a/one.webp)\nHello world\n\nBody text";
  assert.deepEqual(captionOps.finishCaption(body, 0, 6, 6), {
    body: "![](a/one.webp)\nHello \n\nworld\n\nBody text",
    caret: "![](a/one.webp)\nHello \n\n".length
  });
  assert.deepEqual(captionOps.finishCaption(body, 0, 5, 5), {
    body: "![](a/one.webp)\nHello\n\n world\n\nBody text",
    caret: "![](a/one.webp)\nHello\n\n".length
  });
  assert.deepEqual(captionOps.finishCaption(body, 0, "Hello world".length, "Hello world".length), {
    body, caret: "![](a/one.webp)\nHello world\n\n".length
  });
  assert.equal(captionOps.finishCaption("![](a/one.webp)\nCaption", 0, 7, 7).body,
    "![](a/one.webp)\nCaption\n\n");

  const continued = captionOps.continueCaption(body, 0, 5, 5);
  assert.equal(continued.body, "![](a/one.webp)\nHello\n world\n\nBody text");
  assert.equal(continued.body.slice(continued.caret - 1, continued.caret), "\n");

  assert.equal(captionOps.setImageCaption(body, 0, "Hello\n\nDetached"),
    "![](a/one.webp)\nHello\n\nDetached\n\nBody text");

  const rejoined = captionOps.rejoinFollowingParagraph(body, 0, body.indexOf("Body text"));
  assert.equal(rejoined.body, "![](a/one.webp)\nHello world\nBody text");
  assert.equal(rejoined.body.slice(rejoined.caret), "Body text");

  assert.equal(captionOps.removeImageKeepCaption(body, 0),
    "Hello world\n\nBody text");
  assert.equal(captionOps.removeImageKeepCaption("Intro\n\n![](a/one.webp) <!--jn-image:right-->\n\nAfter", 0),
    "Intro\n\nAfter");
  assert.equal(captionOps.setImageCaption("![](a/one.webp)\n\nBody", 0, "Line\n\nNext"),
    "![](a/one.webp)\nLine\n\nNext\n\nBody");
});

test("opening a note with a real image shows the visual photo editor by default", async () => {
  const body = "# Portrait\n\n![](worlds/w/a.webp) <!--jn-image:left-->\nKeeper *of* the **tide**\n\nBody text";
  const env = await openEditor(body);
  try {
    const { editor } = env;
    assert.equal(editor.root.dataset.editorMode, "visual");
    assert.equal(editor.element.querySelector(".jn-image-chrome").hidden, false);
    assert.equal(editor.element.querySelector(".jn-image-source-toggle").textContent, "Markdown");
    const visual = visualOf(editor);
    assert.ok(visual);
    assert.equal(visual.hidden, false);
    assert.equal(sourceOf(editor).value, body, "raw Markdown remains the source of truth");
    assert.equal(editor.element.querySelector(".jn-source").getAttribute("aria-hidden"), "true");

    const media = mediaOf(editor);
    assert.ok(media.classList.contains("layout-left"));
    assert.equal(media.dataset.layout, "left");
    const img = media.querySelector("img.jn-image-photo");
    assert.equal(img.getAttribute("src"), "worlds/w/a.webp");
    assert.equal(img.getAttribute("alt"), "");
    const caption = captionOf(editor);
    assert.equal(caption.value, "Keeper *of* the **tide**");
    assert.equal(caption.placeholder, "Write a caption…");

    const layoutButtons = [...media.querySelectorAll(".jn-image-layout-btn")];
    assert.deepEqual(layoutButtons.map(button => button.textContent), ["Inline", "Left", "Right"]);
    assert.equal(layoutButtons.find(button => button.dataset.layout === "left").getAttribute("aria-pressed"), "true");
    const remove = media.querySelector(".jn-image-remove-btn");
    assert.equal(remove.textContent, "Remove image");

    const preview = media.querySelector(".jn-image-caption-preview");
    assert.equal(preview.querySelector("em").textContent, "of");
    assert.equal(preview.querySelector(".jn-image-caption-mark").textContent, "*");
    assert.equal(media.querySelectorAll("img").length, 1, "captions never parse raw HTML");

    const gapBefore = gapOf(editor, 0);
    const gapAfter = gapOf(editor, 1);
    assert.equal(gapBefore.value, "# Portrait",
      "structural newline separators are trimmed from the visual text surface");
    assert.equal(gapAfter.value, "Body text");
    assert.equal(sourceOf(editor).value, body, "the stored source keeps exact separators");
  } finally {
    await closeEditor(env);
  }
});

test("per-image tools omit the caption toggle while empty and filled captions stay click-editable", async () => {
  const body = "![](worlds/w/a.webp)\n\nIntro\n\n![](worlds/w/b.webp)\nFilled *caption*";
  const env = await openEditor(body);
  try {
    const { editor } = env;
    for (const index of [0, 1]) {
      const media = mediaOf(editor, index);
      const tools = media.querySelector(".jn-image-tools");
      const buttons = [...tools.querySelectorAll("button")];
      assert.deepEqual(buttons.map(button => button.textContent),
        ["Inline", "Left", "Right", "Remove image"],
        `image ${index} keeps only layout and remove controls visible`);
      assert.equal(media.querySelector(".jn-image-caption-btn"), null);
      assert.equal(media.querySelector('[data-jn-image-action="caption"]'), null);
    }
    assert.doesNotMatch(manifestCss, /\.jn-image-caption-btn\b/,
      "removed caption toggle leaves no dead button styles");

    const emptyCaption = captionOf(editor, 0);
    const emptyWrap = mediaOf(editor, 0).querySelector(".jn-image-caption");
    assert.equal(emptyCaption.value, "");
    assert.equal(emptyCaption.placeholder, "Write a caption…");
    emptyWrap.click();
    assert.equal(document.activeElement, emptyCaption,
      "clicking an empty caption still focuses its textarea");
    assert.equal(emptyWrap.classList.contains("is-editing"), true);

    const filledCaption = captionOf(editor, 1);
    const filledWrap = mediaOf(editor, 1).querySelector(".jn-image-caption");
    assert.equal(filledCaption.value, "Filled *caption*");
    assert.equal(filledCaption.placeholder, "Write a caption…");
    filledWrap.querySelector(".jn-image-caption-preview").click();
    assert.equal(document.activeElement, filledCaption,
      "clicking a filled caption preview still focuses its textarea");
    assert.equal(filledWrap.classList.contains("is-editing"), true);
    assert.equal(sourceOf(editor).value, body, "focus clicks do not rewrite the stored body");
  } finally {
    await closeEditor(env);
  }
});

test("caption, layout and photo actions flow through the session body and save flow", async () => {
  const env = await openEditor("![](worlds/w/a.webp)\n\nBody text");
  try {
    const { editor, fake } = env;
    const caption = captionOf(editor);
    caption.focus();
    assert.ok(mediaOf(editor).querySelector(".jn-image-caption").classList.contains("is-editing"));
    setTextarea(caption, "A *new* caption");
    assert.equal(sourceOf(editor).value, "![](worlds/w/a.webp)\nA *new* caption\n\nBody text");
    assert.equal(editor._session.body, "![](worlds/w/a.webp)\nA *new* caption\n\nBody text");
    assert.equal(editor._session.dirty, true);
    assert.equal(gapOf(editor, 1).value, "Body text");

    await editor._session.flush({ reason: "test" });
    assert.equal(fake.note.body, "![](worlds/w/a.webp)\nA *new* caption\n\nBody text");

    mediaOf(editor).querySelector('[data-jn-image-action="layout-right"]').click();
    assert.equal(sourceOf(editor).value,
      "![](worlds/w/a.webp) <!--jn-image:right-->\nA *new* caption\n\nBody text");
    assert.equal(mediaOf(editor).dataset.layout, "right");
    assert.ok(mediaOf(editor).classList.contains("layout-right"));
    assert.equal(mediaOf(editor).querySelector('[data-jn-image-action="layout-right"]').getAttribute("aria-pressed"), "true");
    await editor._session.flush({ reason: "test" });
    assert.equal(fake.note.body,
      "![](worlds/w/a.webp) <!--jn-image:right-->\nA *new* caption\n\nBody text");

    await editor.close();
    assert.equal(fake.note.body.includes("A *new* caption"), true);

    document.body.replaceChildren();
    const reopened = new NoteEditor({ transport: fake, drafts: null, t });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const result = await reopened.open(NOTE_ID, {
      host,
      note: { system: { ...fake.note } }
    });
    assert.equal(result.ok, true);
    try {
      assert.equal(reopened.root.dataset.editorMode, "visual");
      assert.equal(captionOf(reopened).value, "A *new* caption");
      assert.equal(mediaOf(reopened).dataset.layout, "right");
    } finally {
      await reopened.close();
      host.remove();
    }
  } finally {
    env.host.remove();
  }
});

test("caption keyboard actions, rejoin, removal and multiple images stay independent", async () => {
  const body = "Intro\n\n![](a/one.webp)\nFirst caption\n\nMiddle text\n\n![](a/two.webp)\nSecond caption\n\nTail";
  const env = await openEditor(body);
  try {
    const { editor } = env;
    const first = captionOf(editor, 0);
    const second = captionOf(editor, 1);
    assert.equal(first.value, "First caption");
    assert.equal(second.value, "Second caption");

    // Enter finishes the caption with trailing text becoming a normal paragraph below.
    first.focus();
    first.setSelectionRange(6, 6);
    keydown(first, "Enter");
    assert.equal(sourceOf(editor).value,
      "Intro\n\n![](a/one.webp)\nFirst \n\ncaption\n\nMiddle text\n\n![](a/two.webp)\nSecond caption\n\nTail");
    const middle = gapOf(editor, 1);
    assert.equal(document.activeElement, middle);
    assert.equal(middle.selectionStart, 0, "caret starts the new normal paragraph");
    assert.equal(middle.value.startsWith("caption"), true,
      "leading structural blank lines are not shown in the visual text area");
    assert.equal(captionOf(editor, 1).value, "Second caption", "second image is untouched");

    // Shift+Enter continues the caption on a new line.
    const secondLatest = captionOf(editor, 1);
    secondLatest.focus();
    secondLatest.setSelectionRange(6, 6);
    keydown(secondLatest, "Enter", { shiftKey: true });
    assert.equal(sourceOf(editor).value,
      "Intro\n\n![](a/one.webp)\nFirst \n\ncaption\n\nMiddle text\n\n![](a/two.webp)\nSecond\n caption\n\nTail");
    const continued = captionOf(editor, 1);
    setTextarea(continued, "Second\ncaption");
    assert.equal(sourceOf(editor).value,
      "Intro\n\n![](a/one.webp)\nFirst \n\ncaption\n\nMiddle text\n\n![](a/two.webp)\nSecond\ncaption\n\nTail");

    // Backspace at the start of the following paragraph rejoins it to the caption.
    const beforeRejoin = sourceOf(editor).value;
    const middleNow = gapOf(editor, 1);
    assert.equal(middleNow.value.startsWith("caption"), true);
    middleNow.setSelectionRange(0, 0);
    keydown(middleNow, "Backspace");
    const rejoinedBody = beforeRejoin.replace("First \n\ncaption", "First \ncaption");
    assert.equal(sourceOf(editor).value, rejoinedBody);
    const rejoinedCaption = captionOf(editor, 0);
    assert.equal(document.activeElement, rejoinedCaption);
    assert.equal(rejoinedCaption.selectionStart, "First \n".length);

    // Backspace at caption start moves to the image boundary without touching text.
    const beforeBoundary = sourceOf(editor).value;
    rejoinedCaption.setSelectionRange(0, 0);
    keydown(rejoinedCaption, "Backspace");
    const figure = mediaOf(editor, 0).querySelector(".jn-image-frame");
    assert.equal(document.activeElement, figure);
    assert.equal(figure.dataset.selected, "true");
    assert.equal(sourceOf(editor).value, beforeBoundary);

    // Delete photo keeps the caption as ordinary text, and the other image stays.
    keydown(figure, "Delete");
    assert.equal(sourceOf(editor).value,
      beforeBoundary.replace("![](a/one.webp)\n", ""));
    assert.equal(captionOf(editor, 0).value, "Second\ncaption", "remaining image is now index 0");

    // Remove button on the remaining image also retains its caption text.
    mediaOf(editor, 0).querySelector(".jn-image-remove-btn").click();
    assert.equal(sourceOf(editor).value, beforeBoundary
      .replace("![](a/one.webp)\n", "")
      .replace("![](a/two.webp)\n", ""));
    assert.equal(editor.root.dataset.editorMode, "source",
      "without photos the ordinary raw editor is shown again");
  } finally {
    await closeEditor(env);
  }
});

test("Markdown escape hatch keeps the same raw textarea and returns to the visual surface", async () => {
  const env = await openEditor("![](worlds/w/a.webp)\nCaption\n\nBody");
  try {
    const { editor } = env;
    const textarea = sourceOf(editor);
    const toggle = editor.element.querySelector(".jn-image-source-toggle");
    toggle.click();
    assert.equal(editor.root.dataset.editorMode, "source");
    assert.equal(toggle.textContent, "Edit caption");
    assert.equal(toggle.getAttribute("aria-pressed"), "true");
    assert.equal(sourceOf(editor), textarea, "the source textarea is never rebuilt");
    assert.equal(textarea.getAttribute("aria-hidden"), null);
    assert.equal(visualOf(editor).hidden, true);
    assert.equal(document.activeElement, textarea);

    const edited = "![](worlds/w/a.webp) <!--jn-image:left-->\n*Captain* caption\n\nLong body ![](https://example.test/very/long/image/path/that/folds/nicely.webp)";
    setTextarea(textarea, edited);
    assert.equal(editor.root.dataset.editorMode, "source",
      "typing a photo into raw source keeps the escape hatch open");
    assert.equal(textarea.getAttribute("aria-hidden"), null);

    toggle.click();
    assert.equal(editor.root.dataset.editorMode, "visual");
    assert.equal(toggle.textContent, "Markdown");
    assert.equal(captionOf(editor).value, "*Captain* caption");
    assert.equal(mediaOf(editor).dataset.layout, "left");
    assert.equal(gapOf(editor, 1).value, "Long body ![](https://example.test/very/long/image/path/that/folds/nicely.webp)");
    assert.equal(sourceOf(editor), textarea);

    // Editing in the visual view updates the same raw textarea and session immediately.
    setTextarea(captionOf(editor), "Changed caption");
    assert.equal(textarea.value.includes("Changed caption"), true);
    assert.equal(editor._session.body.includes("Changed caption"), true);
  } finally {
    await closeEditor(env);
  }
});

test("IME composition in a caption is never cut short by input sync or an outside click", async () => {
  const env = await openEditor("![](worlds/w/a.webp)\n\nBody");
  try {
    const { editor } = env;
    const caption = captionOf(editor);
    caption.focus();
    caption.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    caption.value = "未確定";
    caption.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(sourceOf(editor).value, "![](worlds/w/a.webp)\n\nBody",
      "composing text is not committed early");

    const outside = document.createElement("div");
    document.body.appendChild(outside);
    outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    await Promise.resolve();
    assert.equal(editor.isEditing(), true, "outside click during IME composition is ignored");

    caption.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    assert.equal(sourceOf(editor).value, "![](worlds/w/a.webp)\n未確定\n\nBody");
    assert.equal(editor._session.body, "![](worlds/w/a.webp)\n未確定\n\nBody");
  } finally {
    await closeEditor(env);
  }
});

test("permissions: before the lease grant the visual surface is read-only and disabled", async () => {
  document.body.replaceChildren();
  const body = "![](worlds/w/a.webp)\nCaption";
  const fake = new FakeTransport(body);
  let release;
  fake.beginImpl = () => new Promise(resolve => { release = resolve; });
  const editor = new NoteEditor({ transport: fake, drafts: null, t, now: Date.now });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const opening = editor.open(NOTE_ID, {
    host,
    note: { system: { body, revision: 1, layout: "plain", skin: SKIN, deleted: false } }
  });
  try {
    for (let attempt = 0; attempt < 20 && !editor.element?.querySelector(".jn-source-input"); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    const caption = captionOf(editor);
    assert.equal(caption.readOnly, true);
    assert.equal(mediaOf(editor).querySelector(".jn-image-layout-btn").disabled, true);
    assert.equal(mediaOf(editor).querySelector(".jn-image-remove-btn").disabled, true);
    const before = sourceOf(editor).value;
    setTextarea(caption, "Should not write");
    assert.equal(sourceOf(editor).value, before, "read-only caption ignores visual input");
    caption.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", bubbles: true, cancelable: true
    }));
    assert.equal(sourceOf(editor).value, before);

    release(fake.grant());
    await opening;
    assert.equal(captionOf(editor).readOnly, false);
    assert.equal(mediaOf(editor).querySelector(".jn-image-layout-btn").disabled, false);
    setTextarea(captionOf(editor), "Now allowed");
    assert.equal(sourceOf(editor).value, "![](worlds/w/a.webp)\nNow allowed");
  } finally {
    await editor.close().catch(() => {});
    host.remove();
  }
});

test("freshly inserted standalone images open the visual photo editor immediately", async () => {
  const env = await openEditor("");
  try {
    const { editor, fake } = env;
    assert.equal(editor.root.dataset.editorMode, "source");
    assert.equal(editor.insertImageAsset("worlds/w/fresh.webp"), true);
    assert.equal(sourceOf(editor).value, "![](worlds/w/fresh.webp)");
    assert.equal(editor.root.dataset.editorMode, "visual");
    assert.ok(mediaOf(editor));
    assert.equal(mediaOf(editor).querySelector("img").getAttribute("src"), "worlds/w/fresh.webp");
    const caption = captionOf(editor);
    assert.equal(caption.value, "");
    caption.focus();
    setTextarea(caption, "Fresh caption");
    assert.equal(sourceOf(editor).value, "![](worlds/w/fresh.webp)\nFresh caption");
    await editor._session.flush({ reason: "test" });
    assert.equal(fake.note.body, "![](worlds/w/fresh.webp)\nFresh caption");
  } finally {
    await closeEditor(env);
  }
});

async function typeCharSlow(input, char, editor, delay = 4) {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  input.value = input.value.slice(0, start) + char + input.value.slice(end);
  const caret = start + char.length;
  input.selectionStart = caret;
  input.selectionEnd = caret;
  input.dispatchEvent(new Event("input", { bubbles: true }));
  if (editor) editor.render();
  if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  return input;
}

test("Foundry regression: layout Left, caption End, Shift+Enter then slow typing stays in caption", async () => {
  const initial = "# Mara Vey\n\n![Mara](modules/fvtt-journalinator/portrait.png)\nKeeper of the tide clock\n\nShe saw the bell.\n\nAnother clue.";
  const env = await openEditor(initial);
  try {
    // Escape closes, then reopen the same stored note.
    keydown(captionOf(env.editor), "Escape");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(env.editor.isEditing(), false);
    const reopened = await env.editor.open(NOTE_ID, {
      host: env.host,
      note: { system: { ...env.fake.note } }
    });
    assert.equal(reopened.ok, true);
    const { editor } = env;
    assert.equal(editor.root.dataset.editorMode, "visual");

    mediaOf(editor).querySelector('[data-jn-image-action="layout-left"]').click();
    const caption = captionOf(editor);
    mediaOf(editor).querySelector(".jn-image-caption-preview").click();
    assert.equal(document.activeElement, caption, "clicking the caption focuses its textarea");
    const end = caption.value.length;
    caption.setSelectionRange(end, end);
    keydown(caption, "Enter", { shiftKey: true });
    assert.equal(caption.value, "Keeper of the tide clock\n");
    assert.equal(caption.selectionStart, caption.value.length);
    assert.equal(document.activeElement, caption);
    assert.equal(sourceOf(editor).value,
      "# Mara Vey\n\n![Mara](modules/fvtt-journalinator/portrait.png) <!--jn-image:left-->\nKeeper of the tide clock\n\nShe saw the bell.\n\nAnother clue.",
      "a pending soft line does not rewrite or detach the stored caption");

    // Parsing/render between keystrokes must keep the caret and soft line.
    editor.render();
    assert.equal(captionOf(editor).value, "Keeper of the tide clock\n");
    assert.equal(captionOf(editor).selectionStart, "Keeper of the tide clock\n".length);
    assert.equal(document.activeElement, captionOf(editor));

    const live = captionOf(editor);
    for (const char of ["T", "e", "s", "t"]) {
      await typeCharSlow(live, char, editor);
      assert.equal(document.activeElement, live, `focus stays in caption after ${char}`);
    }
    assert.equal(captionOf(editor).value, "Keeper of the tide clock\nTest");
    assert.equal(captionOf(editor).selectionStart, "Keeper of the tide clock\nTest".length);
    assert.equal(sourceOf(editor).value,
      "# Mara Vey\n\n![Mara](modules/fvtt-journalinator/portrait.png) <!--jn-image:left-->\nKeeper of the tide clock\nTest\n\nShe saw the bell.\n\nAnother clue.");
    assert.equal(editor._session.body.includes("Test\n\nShe saw the bell."), true);
    assert.equal(gapOf(editor, 1).value, "She saw the bell.\n\nAnother clue.");
  } finally {
    await closeEditor(env);
  }
});

test("first typing in an empty caption, Enter then Backspace reattach, and trimmed gap mapping", async () => {
  const emptyEnv = await openEditor("![](worlds/w/a.webp)\n\nShe saw the bell.");
  try {
    const { editor } = emptyEnv;
    const caption = captionOf(editor);
    caption.focus();
    assert.equal(caption.value, "");
    await typeCharSlow(caption, "H", editor);
    await typeCharSlow(caption, "i", editor);
    assert.equal(caption.value, "Hi");
    assert.equal(sourceOf(editor).value, "![](worlds/w/a.webp)\nHi\n\nShe saw the bell.");
    assert.equal(document.activeElement, caption);
    assert.equal(caption.selectionStart, 2);
    assert.equal(gapOf(editor, 1).value, "She saw the bell.");

    // Enter finishes the caption into the existing paragraph; Backspace at its
    // start reattaches the paragraph as a caption line without extra blank lines.
    caption.setSelectionRange(2, 2);
    keydown(caption, "Enter");
    assert.equal(sourceOf(editor).value, "![](worlds/w/a.webp)\nHi\n\nShe saw the bell.");
    const following = gapOf(editor, 1);
    assert.equal(document.activeElement, following);
    assert.equal(following.selectionStart, 0);
    keydown(following, "Backspace");
    assert.equal(sourceOf(editor).value, "![](worlds/w/a.webp)\nHi\nShe saw the bell.");
    const rejoined = captionOf(editor);
    assert.equal(document.activeElement, rejoined);
    assert.equal(rejoined.value, "Hi\nShe saw the bell.");
    assert.equal(rejoined.selectionStart, "Hi\n".length);
  } finally {
    await closeEditor(emptyEnv);
  }

  const gapEnv = await openEditor("# Mara\n\n![M](a.png)\nCap\n\nShe saw the bell.\n\nAnother clue.");
  try {
    const { editor } = gapEnv;
    assert.equal(gapOf(editor, 0).value, "# Mara");
    assert.equal(gapOf(editor, 1).value, "She saw the bell.\n\nAnother clue.");
    setTextarea(gapOf(editor, 0), "# New title");
    assert.equal(sourceOf(editor).value,
      "# New title\n\n![M](a.png)\nCap\n\nShe saw the bell.\n\nAnother clue.");
    setTextarea(gapOf(editor, 1), "Changed body");
    assert.equal(sourceOf(editor).value,
      "# New title\n\n![M](a.png)\nCap\n\nChanged body");
    // A trailing newline typed into ordinary text is a pending line, not structural
    // whitespace: it survives a parse/render and the next line maps correctly.
    const titleGap = gapOf(editor, 0);
    titleGap.focus();
    titleGap.setSelectionRange(titleGap.value.length, titleGap.value.length);
    setTextarea(titleGap, "# New title\n");
    assert.equal(sourceOf(editor).value,
      "# New title\n\n\n![M](a.png)\nCap\n\nChanged body");
    editor.render();
    assert.equal(gapOf(editor, 0).value, "# New title\n");
    assert.equal(document.activeElement, gapOf(editor, 0));
    await typeCharSlow(gapOf(editor, 0), "S", editor);
    assert.equal(sourceOf(editor).value,
      "# New title\nS\n\n![M](a.png)\nCap\n\nChanged body");
  } finally {
    await closeEditor(gapEnv);
  }
});

test("Enter at caption end types a fresh paragraph before existing body; immediate Backspace rejoins", async () => {
  const body = "# Title\n\n![](a.webp)\nCaption\n\nShe saw the bell.\n\nAnother clue.";
  const env = await openEditor(body);
  try {
    const { editor } = env;
    const caption = captionOf(editor);
    caption.focus();
    caption.setSelectionRange(caption.value.length, caption.value.length);
    keydown(caption, "Enter");
    assert.equal(sourceOf(editor).value, body, "existing body is untouched by Enter");
    const paragraph = gapOf(editor, 1);
    assert.equal(document.activeElement, paragraph);
    assert.equal(paragraph.value, "\n\nShe saw the bell.\n\nAnother clue.");
    assert.equal(paragraph.selectionStart, 0);

    editor.render();
    assert.equal(gapOf(editor, 1).value, "\n\nShe saw the bell.\n\nAnother clue.");
    assert.equal(document.activeElement, gapOf(editor, 1));
    assert.equal(gapOf(editor, 1).selectionStart, 0);

    for (const char of "Body after caption.") {
      await typeCharSlow(gapOf(editor, 1), char, editor);
      assert.equal(document.activeElement, gapOf(editor, 1), `focus stays in new paragraph after ${char}`);
    }
    assert.equal(sourceOf(editor).value,
      "# Title\n\n![](a.webp)\nCaption\n\nBody after caption.\n\nShe saw the bell.\n\nAnother clue.");
    assert.equal(gapOf(editor, 1).value, "Body after caption.\n\nShe saw the bell.\n\nAnother clue.");
    assert.equal(gapOf(editor, 1).selectionStart, "Body after caption.".length);
  } finally {
    await closeEditor(env);
  }

  const rejoinEnv = await openEditor("![](a.webp)\nCaption\n\nShe saw the bell.\n\nAnother clue.");
  try {
    const { editor } = rejoinEnv;
    const caption = captionOf(editor);
    caption.focus();
    caption.setSelectionRange(caption.value.length, caption.value.length);
    keydown(caption, "Enter");
    const fresh = gapOf(editor, 1);
    assert.equal(fresh.value, "\n\nShe saw the bell.\n\nAnother clue.");
    assert.equal(fresh.selectionStart, 0);
    keydown(fresh, "Backspace");
    assert.equal(sourceOf(editor).value,
      "![](a.webp)\nCaption\nShe saw the bell.\n\nAnother clue.");
    const rejoined = captionOf(editor);
    assert.equal(document.activeElement, rejoined);
    assert.equal(rejoined.value, "Caption\nShe saw the bell.");
    assert.equal(rejoined.selectionStart, "Caption\n".length);
  } finally {
    await closeEditor(rejoinEnv);
  }
});

test("visual caption markup and CSS keep photos borderless and tooltips/tints non-intrusive", async () => {
  const env = await openEditor("![](worlds/w/a.webp)\n\nBody");
  try {
    const { editor } = env;
    const caption = captionOf(editor);
    caption.focus();
    setTextarea(caption, "Caption <img src=x onerror=alert(1)>");
    assert.equal(mediaOf(editor).querySelectorAll("img").length, 1,
      "caption text never becomes HTML");
    assert.equal(caption.value, "Caption <img src=x onerror=alert(1)>");

    const wrap = mediaOf(editor).querySelector(".jn-image-caption");
    const tooltip = wrap.querySelector(".jn-image-caption-tip");
    assert.equal(tooltip.textContent, "This line becomes the image caption");
    caption.blur();
    wrap.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    assert.equal(tooltip.classList.contains("is-visible"), true);
    assert.equal(tooltip.getAttribute("aria-hidden"), "false");
    wrap.dispatchEvent(new MouseEvent("mouseleave", { bubbles: true }));
    assert.equal(tooltip.classList.contains("is-visible"), false);
    assert.equal(tooltip.getAttribute("aria-hidden"), "true");
    caption.focus();
    assert.equal(tooltip.classList.contains("is-visible"), true,
      "focus also reveals the caption hint");

    assert.match(manifestCss, /\.jn-image-caption\s*\{[^}]*text-align:\s*left/s);
    assert.match(manifestCss, /\.jn-image-caption\s*\{[^}]*border:\s*0/s);
    assert.match(manifestCss, /\.jn-image-caption:hover[\s\S]*?background-color:\s*color-mix\([^;]*transparent/s);
    assert.match(manifestCss, /\.jn-image-caption-tip\s*\{[^}]*pointer-events:\s*none/s);
    assert.match(manifestCss, /\.jn-image-caption-tip\s*\{[^}]*background:\s*rgba\(/s);
    assert.match(manifestCss, /\.jn-image-media\.layout-left\s*\{[^}]*grid-template-columns:\s*42%/s);
    assert.match(manifestCss, /\.jn-image-media\.layout-right\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s*42%/s);
    assert.match(manifestCss, /@container jn-editor-note \(max-width:\s*299\.98px\)/s);
    assert.match(manifestCss, /\.jn-image-photo\s*\{[^}]*border:\s*0/s);
    assert.match(manifestCss, /\.jn-image-tools\s*\{[^}]*font-size:\s*14px/s);
    assert.match(manifestCss, /\.jn-image-layout-btn,\s*\.jn-note-editor \.jn-image-remove-btn\s*\{[^}]*min-height:\s*28px[^}]*color:\s*color-mix\(in srgb,\s*var\(--jn-paper-ink,\s*#3c2b19\)\s*90%/s);
    assert.match(manifestCss, /\.jn-image-tools\s*\{[^}]*flex-wrap:\s*wrap/s);
  } finally {
    await closeEditor(env);
  }
});

function defineScrollHeight(element, read) {
  let reads = 0;
  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    get() {
      reads += 1;
      return read(element);
    }
  });
  return () => reads;
}

test("hidden image fields keep their resize need and remeasure on reveal including captions", () => {
  document.body.replaceChildren();
  const editor = new ImageEditor({ t });
  document.body.appendChild(editor.root);
  try {
    editor.setVisible(false);
    editor.update("Intro\n\n![](worlds/w/a.webp)\nCaption\n\nBody text");
    const gap = editor.root.querySelector(".jn-image-text");
    const caption = editor.root.querySelector(".jn-image-caption-input");
    assert.ok(gap);
    assert.equal(caption.value, "Caption");
    assert.equal(editor._gaps[0].needsResize, true, "zero hidden measurement keeps gap pending");
    assert.equal(editor._blocks[0].needsResize, true, "zero hidden measurement keeps caption pending");
    const gapReads = defineScrollHeight(gap, () => editor.root.hidden ? 0 : 72);
    const captionReads = defineScrollHeight(caption, () => editor.root.hidden ? 0 : 54);
    gap.value = "Intro";
    gap.setSelectionRange(2, 4);
    caption.setSelectionRange(1, 3);
    gap.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    assert.equal(editor.isComposing(), true);

    editor.setVisible(true);
    assert.equal(gap.style.height, "72px");
    assert.equal(caption.style.height, "54px");
    assert.equal(editor._gaps[0].needsResize, false);
    assert.equal(editor._blocks[0].needsResize, false);
    assert.equal(gap.value, "Intro");
    assert.equal(gap.selectionStart, 2);
    assert.equal(gap.selectionEnd, 4);
    assert.equal(caption.value, "Caption");
    assert.equal(caption.selectionStart, 1);
    assert.equal(caption.selectionEnd, 3);
    assert.equal(editor.isComposing(), true, "reveal does not cancel IME composition");
    assert.ok(gapReads() > 0 && captionReads() > 0);
    gap.dispatchEvent(new Event("compositionend", { bubbles: true }));
    assert.equal(editor.isComposing(), false);
  } finally {
    editor.destroy();
    document.body.replaceChildren();
  }
});

test("image fields remeasure once on width change, preserve selection/IME and clean up on destroy", () => {
  const previousObserver = globalThis.ResizeObserver;
  const observers = [];
  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) { this.targets.push(target); }
    disconnect() { this.disconnected = true; }
    trigger(width, height = 100) {
      this.callback([{ target: this.targets[0], contentRect: { width, height } }]);
    }
  }
  globalThis.ResizeObserver = FakeResizeObserver;
  document.body.replaceChildren();
  const editor = new ImageEditor({ t });
  document.body.appendChild(editor.root);
  try {
    let rootWidth = 400;
    let gapHeight = 64;
    let captionHeight = 40;
    editor.root.getBoundingClientRect = () => ({
      width: rootWidth, height: 100, top: 0, left: 0, right: rootWidth, bottom: 100
    });
    editor.setVisible(false);
    editor.update("Intro\n\n![](worlds/w/a.webp)\nCaption\n\nBody text");
    const gap = editor.root.querySelector(".jn-image-text");
    const caption = editor.root.querySelector(".jn-image-caption-input");
    let gapReads = 0;
    let captionReads = 0;
    defineScrollHeight(gap, () => { gapReads += 1; return editor.root.hidden ? 0 : gapHeight; });
    defineScrollHeight(caption, () => { captionReads += 1; return editor.root.hidden ? 0 : captionHeight; });
    editor.setVisible(true);
    assert.equal(gap.style.height, "64px");
    assert.equal(caption.style.height, "40px");
    assert.equal(observers.length, 1);
    const observer = observers[0];
    assert.equal(observer.targets[0], editor.root);

    caption.focus();
    caption.setSelectionRange(1, 3);
    caption.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    gapReads = 0;
    captionReads = 0;
    observer.trigger(400);
    assert.equal(gapReads + captionReads, 0, "same width does not start a resize loop");

    rootWidth = 320;
    gapHeight = 96;
    captionHeight = 58;
    observer.trigger(320);
    assert.equal(gap.style.height, "96px");
    assert.equal(caption.style.height, "58px");
    assert.ok(gapReads > 0 && captionReads > 0);
    assert.equal(caption.value, "Caption");
    assert.equal(caption.selectionStart, 1);
    assert.equal(caption.selectionEnd, 3);
    assert.equal(editor.isComposing(), true, "width remeasure does not disturb composition");
    assert.equal(editor.root.querySelector(".jn-image-caption-input"), caption);

    const settledReads = gapReads + captionReads;
    observer.trigger(320);
    assert.equal(gapReads + captionReads, settledReads,
      "height-driven observer notifications at the same width are ignored");

    rootWidth = 280;
    gapHeight = 50;
    captionHeight = 30;
    window.dispatchEvent(new window.Event("resize"));
    assert.equal(gap.style.height, "50px");
    assert.equal(caption.style.height, "30px");

    const readsAtDestroy = gapReads + captionReads;
    editor.destroy();
    assert.equal(observer.disconnected, true);
    assert.equal(editor.root.childElementCount, 0);
    assert.equal(editor.isComposing(), false);
    observer.trigger(200);
    window.dispatchEvent(new window.Event("resize"));
    assert.equal(gapReads + captionReads, readsAtDestroy,
      "destroy disconnects resize observation and window listeners");
    assert.doesNotThrow(() => editor.setVisible(true));
  } finally {
    editor.destroy();
    if (previousObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = previousObserver;
    document.body.replaceChildren();
  }
});

test("typing resizes the active image field only and keeps caret, IME state and element identity", () => {
  document.body.replaceChildren();
  const editor = new ImageEditor({ t });
  document.body.appendChild(editor.root);
  try {
    editor.setVisible(false);
    editor.update("Intro\n\n![](worlds/w/a.webp)\nCaption\n\nBody text");
    const gapBefore = editor.root.querySelector('.jn-image-text[data-gap-index="0"]');
    const gapAfter = editor.root.querySelector('.jn-image-text[data-gap-index="1"]');
    const caption = editor.root.querySelector(".jn-image-caption-input");
    let beforeReads = 0;
    let afterReads = 0;
    let captionReads = 0;
    defineScrollHeight(gapBefore, element => {
      beforeReads += 1;
      return editor.root.hidden ? 0 : 30 + element.value.length;
    });
    defineScrollHeight(gapAfter, element => {
      afterReads += 1;
      return editor.root.hidden ? 0 : 30 + element.value.length;
    });
    defineScrollHeight(caption, element => {
      captionReads += 1;
      return editor.root.hidden ? 0 : 30 + element.value.length;
    });
    editor.setVisible(true);
    beforeReads = 0;
    afterReads = 0;
    captionReads = 0;

    gapBefore.focus();
    gapBefore.value = "Intro!";
    gapBefore.setSelectionRange(6, 6);
    gapBefore.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(editor._body, "Intro!\n\n![](worlds/w/a.webp)\nCaption\n\nBody text");
    assert.equal(editor.root.querySelector('.jn-image-text[data-gap-index="0"]'), gapBefore);
    assert.equal(editor.root.querySelector('.jn-image-text[data-gap-index="1"]'), gapAfter);
    assert.equal(document.activeElement, gapBefore);
    assert.equal(gapBefore.selectionStart, 6);
    assert.equal(gapBefore.selectionEnd, 6);
    assert.ok(beforeReads > 0, "the edited gap remeasures");
    assert.equal(afterReads, 0, "an unchanged inactive gap is not remeasured");
    assert.equal(captionReads, 0, "an unchanged caption is not remeasured");

    beforeReads = 0;
    afterReads = 0;
    captionReads = 0;
    caption.focus();
    caption.value = "Caption!";
    caption.setSelectionRange(8, 8);
    caption.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(editor._body, "Intro!\n\n![](worlds/w/a.webp)\nCaption!\n\nBody text");
    assert.equal(editor.root.querySelector(".jn-image-caption-input"), caption);
    assert.equal(document.activeElement, caption);
    assert.equal(caption.value, "Caption!");
    assert.equal(caption.selectionStart, 8);
    assert.equal(caption.selectionEnd, 8);
    assert.ok(captionReads > 0, "the edited caption remeasures");
    assert.equal(beforeReads, 0, "the unchanged gap is not remeasured");
    assert.equal(afterReads, 0, "the other unchanged gap is not remeasured");
  } finally {
    editor.destroy();
    document.body.replaceChildren();
  }
});
