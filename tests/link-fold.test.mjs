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

const { LinkFolds, FOLD_MIN_LENGTH } = await import("../scripts/editor/link-fold.mjs");
const { SourceSurface } = await import("../scripts/editor/source-surface.mjs");

const LONG = "https://example.com/assets/images/a-really-long-folder-name/portrait-of-the-villain-final-v2.webp";
const LINK = `![](${LONG})`;

// --- Pure module ------------------------------------------------------------------------

test("fold: long image URLs become a one-line stub, short ones are untouched", () => {
  const folds = new LinkFolds();
  const state = folds.fold(`# Title\n${LINK}\n## Caption`);
  assert.equal(state.segments.length, 1);
  const [seg] = state.segments;
  assert.equal(state.real.slice(seg.rs, seg.re), LONG);
  assert.equal(state.display.slice(seg.ds, seg.de), seg.stub);
  assert.ok(seg.stub.endsWith("\u2026"));
  assert.ok(seg.stub.length < 32);
  assert.equal(state.display, `# Title\n![](${seg.stub})\n## Caption`);

  const short = folds.fold("![](worlds/w/assets/a.webp)");
  assert.equal(short.segments.length, 0);
  assert.equal(short.display, short.real);
  assert.ok("worlds/w/assets/a.webp".length < FOLD_MIN_LENGTH);
});

test("fold: links with titles, whitespace or plain text are not folded", () => {
  const folds = new LinkFolds();
  for (const text of [`![](${LONG} "title")`, `[link](${LONG})`, LONG, `![a b](${LONG}`]) {
    assert.equal(folds.fold(text).display, text);
  }
});

test("stubs are unique per URL, even when URLs share a long prefix", () => {
  const folds = new LinkFolds();
  const a = `https://example.com/${"x".repeat(60)}/one.webp`;
  const b = `https://example.com/${"x".repeat(60)}/two.webp`;
  assert.notEqual(folds.stubFor(a), folds.stubFor(b));
  assert.equal(folds.stubFor(a), folds.stubFor(a));
  const prefix = "https://example.com/" + "y".repeat(30);
  const sA = folds.stubFor(prefix);
  const sB = folds.stubFor(prefix + "/longer");
  assert.notEqual(sA, sB);
});

test("offset mapping round-trips and snaps interior offsets to the stub edges", () => {
  const folds = new LinkFolds();
  const state = folds.fold(`ab\n${LINK}\ncd`);
  const [seg] = state.segments;
  assert.equal(folds.toDisplay(state, 0), 0);
  assert.equal(folds.toDisplay(state, seg.rs), seg.ds);
  assert.equal(folds.toDisplay(state, seg.re), seg.de);
  assert.equal(folds.toDisplay(state, seg.rs + 5, false), seg.ds);
  assert.equal(folds.toDisplay(state, seg.rs + 5, true), seg.de);
  assert.equal(folds.toReal(state, seg.de + 2), seg.re + 2);
  assert.equal(folds.toReal(state, state.display.length), state.real.length);
  assert.equal(folds.toReal(state, seg.ds + 3, false), seg.rs);
  assert.equal(folds.toReal(state, seg.ds + 3, true), seg.re);
});

test("snapSelection selects the whole link when the caret lands inside it", () => {
  const folds = new LinkFolds();
  const state = folds.fold(`x ${LINK}`);
  const [seg] = state.segments;
  assert.deepEqual(folds.snapSelection(state, seg.ds + 4, seg.ds + 4), { start: seg.ds, end: seg.de });
  assert.deepEqual(folds.snapSelection(state, 0, seg.ds + 4), { start: 0, end: seg.de });
  assert.deepEqual(folds.snapSelection(state, seg.ds, seg.ds), { start: seg.ds, end: seg.ds });
  assert.deepEqual(folds.snapSelection(state, seg.de, seg.de), { start: seg.de, end: seg.de });
});

test("reconcile: ordinary edits elsewhere keep the URL", () => {
  const folds = new LinkFolds();
  const state = folds.fold(`hello\n${LINK}\nworld`);
  const typed = state.display.replace("hello", "hello!!");
  const { real } = folds.reconcile(state, typed);
  assert.equal(real, `hello!!\n${LINK}\nworld`);
});

test("reconcile: deleting the whole selected stub removes the whole URL", () => {
  const folds = new LinkFolds();
  const state = folds.fold(`a\n${LINK}\nb`);
  const [seg] = state.segments;
  const typed = state.display.slice(0, seg.ds) + state.display.slice(seg.de);
  assert.equal(folds.reconcile(state, typed).real, "a\n![]()\nb");
});

test("reconcile: deleting one stub character (Backspace at its edge) removes the whole URL", () => {
  const folds = new LinkFolds();
  const state = folds.fold(`${LINK}!`);
  const [seg] = state.segments;
  const typed = state.display.slice(0, seg.de - 1) + state.display.slice(seg.de);
  assert.equal(folds.reconcile(state, typed).real, "![]()!");
  const front = state.display.slice(0, seg.ds) + state.display.slice(seg.ds + 1);
  assert.equal(folds.reconcile(state, front).real, "![]()!");
});

test("reconcile: replacing a selected stub swaps the URL for the new text", () => {
  const folds = new LinkFolds();
  const state = folds.fold(LINK);
  const [seg] = state.segments;
  const typed = state.display.slice(0, seg.ds) + "worlds/w/a.webp" + state.display.slice(seg.de);
  const out = folds.reconcile(state, typed);
  assert.equal(out.real, "![](worlds/w/a.webp)");
  assert.equal(out.caret, "![](worlds/w/a.webp".length);
});

test("reconcile: typing inside a stub never destroys the URL", () => {
  const folds = new LinkFolds();
  const state = folds.fold(LINK);
  const [seg] = state.segments;
  const typed = state.display.slice(0, seg.ds + 6) + "Z" + state.display.slice(seg.ds + 6);
  assert.equal(folds.reconcile(state, typed).real, `![](${LONG})Z`);
});

test("reconcile: removing the link syntax leaves the full URL, not a truncated stub", () => {
  const folds = new LinkFolds();
  const state = folds.fold(`![](${LONG})`);
  const typed = state.display.replace("![](", "![]");
  const { real } = folds.reconcile(state, typed);
  assert.equal(real, `![]${LONG})`);
  assert.equal(folds.fold(real).segments.length, 0);
});

test("reconcile: native undo that brings a stub back restores its URL", () => {
  const folds = new LinkFolds();
  const full = folds.fold(`a\n${LINK}\nb`);
  const removed = folds.fold("a\n\nb");
  // The textarea shows `a\n\nb`; undo puts `![](stub)` back.
  const undone = folds.reconcile(removed, full.display);
  assert.equal(undone.real, full.real);
  // Only the URL was deleted; undo reinserts just the stub between the parentheses.
  const hollow = folds.fold("![]()");
  assert.equal(folds.reconcile(hollow, full.display.split("\n")[1]).real, LINK);
  const justStub = "![](" + full.segments[0].stub + ")";
  assert.equal(folds.reconcile(hollow, justStub).real, LINK);
});

test("reconcile: pasting a new long link folds on the next fold()", () => {
  const folds = new LinkFolds();
  const state = folds.fold("");
  const out = folds.reconcile(state, LINK);
  assert.equal(out.real, LINK);
  assert.equal(out.caret, LINK.length);
  assert.equal(folds.fold(out.real).segments.length, 1);
});

test("reconcile: random single edits always round-trip through the display", () => {
  const folds = new LinkFolds();
  const base = `# T\n${LINK}\nmid ${LINK.replace("a-really", "another-really")} end\nlast`;
  const state = folds.fold(base);
  let seed = 12345;
  const rand = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let i = 0; i < 400; i += 1) {
    const a = rand(state.display.length + 1);
    const b = Math.min(state.display.length, a + rand(12));
    const text = ["", "x", "yz", "\n"][rand(4)];
    const typed = state.display.slice(0, a) + text + state.display.slice(b);
    const { real } = folds.reconcile(state, typed);
    // A URL is either intact or fully gone; a stub fragment must never leak into the text.
    assert.ok(!real.includes("\u2026"), `stub leaked for edit ${i}: ${JSON.stringify({ a, b, text })}`);
    // Whatever was edited, folding the result is stable and re-reconciles to itself.
    const again = folds.fold(real);
    assert.equal(folds.reconcile(again, again.display).real, real);
  }
});

// --- Surface integration ----------------------------------------------------------------

function makeSurface(options = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const surface = new SourceSurface(options);
  surface.mount(host);
  return { surface, textarea: surface.textarea };
}

function input(textarea, value, selection = value.length) {
  textarea.value = value;
  textarea.setSelectionRange(selection, selection);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

test("surface: the textarea and mirror show the folded link; getValue stays real", () => {
  const { surface, textarea } = makeSurface();
  surface.setValue(`# T\n${LINK}\ntext`);
  assert.equal(surface.getValue(), `# T\n${LINK}\ntext`);
  assert.ok(textarea.value.length < 60);
  assert.ok(!textarea.value.includes("portrait-of-the-villain"));
  const lines = [...surface.mirrorInner.querySelectorAll(".jn-source-line")];
  assert.equal(lines.length, 3, "the long link is one mirror line");
  assert.ok(lines[1].querySelector(".jn-source-fold"));
  assert.equal(lines[1].textContent, textarea.value.split("\n")[1]);
  document.body.replaceChildren();
});

test("surface: setValue then setSelection/getSelection use real offsets", () => {
  const { surface } = makeSurface();
  const value = `ab\n${LINK}\ncd`;
  surface.setValue(value);
  const end = value.length;
  surface.setSelection(end, end);
  assert.deepEqual(surface.getSelection(), { start: end, end, direction: "none" });
  const urlStart = value.indexOf(LONG);
  surface.setSelection(urlStart + 7);
  const inside = surface.getSelection();
  assert.equal(inside.start, urlStart);
  assert.equal(inside.end, urlStart + LONG.length);
  document.body.replaceChildren();
});

test("surface: clicking into a link selects all of it, and Delete removes the whole URL", () => {
  const seen = [];
  const { surface, textarea } = makeSurface({ onInput: event => seen.push(event.value) });
  surface.setValue(`pre\n${LINK}\npost`);
  surface.focus();
  const caret = textarea.value.indexOf("![](") + 8;
  textarea.setSelectionRange(caret, caret);
  textarea.dispatchEvent(new Event("click", { bubbles: true }));
  const selection = surface.getSelection();
  assert.equal(selection.start, surface.getValue().indexOf(LONG));
  assert.equal(selection.end, surface.getValue().indexOf(LONG) + LONG.length);

  // Simulate the browser deleting the selected (display) range.
  const { selectionStart: s, selectionEnd: e } = textarea;
  input(textarea, textarea.value.slice(0, s) + textarea.value.slice(e), s);
  assert.equal(surface.getValue(), "pre\n![]()\npost");
  assert.equal(seen.at(-1), "pre\n![]()\npost");
  assert.equal(textarea.value, "pre\n![]()\npost");
  document.body.replaceChildren();
});

test("surface: typing elsewhere does not rewrite the textarea (native undo survives)", () => {
  const { surface, textarea } = makeSurface();
  surface.setValue(`${LINK}\n`);
  let writes = 0;
  const proto = Object.getPrototypeOf(textarea);
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  Object.defineProperty(textarea, "value", {
    configurable: true,
    get() { return descriptor.get.call(this); },
    set(v) { writes += 1; descriptor.set.call(this, v); }
  });
  const base = textarea.value;
  // The test harness assigns the value to emulate typing; subtract those writes.
  for (const ch of ["h", "i", "!"]) {
    const next = textarea.value + ch;
    descriptor.set.call(textarea, next);
    textarea.setSelectionRange(next.length, next.length);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }
  assert.equal(writes, 0, "the surface never reassigned the textarea value");
  assert.equal(surface.getValue(), `${LINK}\nhi!`);
  assert.equal(textarea.value, base + "hi!");
  document.body.replaceChildren();
});

test("surface: completing a long link by typing the closing parenthesis folds it", () => {
  const { surface, textarea } = makeSurface();
  surface.setValue("");
  input(textarea, `![](${LONG}`);
  assert.equal(textarea.value, `![](${LONG}`, "unfinished link stays fully visible");
  input(textarea, `![](${LONG})`);
  assert.equal(surface.getValue(), LINK);
  assert.ok(textarea.value.length < 60, "closing the link folds it");
  assert.equal(textarea.selectionStart, textarea.value.length, "caret stays after the link");
  document.body.replaceChildren();
});

test("surface: replaceRange/insertText with real offsets replace the whole URL", () => {
  const { surface, textarea } = makeSurface();
  const value = `a\n${LINK}\nb`;
  surface.setValue(value);
  const from = value.indexOf(LONG);
  surface.replaceRange(from, from + LONG.length, "worlds/x/y.webp");
  assert.equal(surface.getValue(), "a\n![](worlds/x/y.webp)\nb");
  assert.equal(textarea.value, "a\n![](worlds/x/y.webp)\nb");

  surface.setValue(`a\n${LINK}\nb`);
  surface.replaceRange(0, 1, "ZZ");
  assert.equal(surface.getValue(), `ZZ\n${LINK}\nb`);
  document.body.replaceChildren();
});

test("surface: a very long link never grows the mirror beyond one line", () => {
  const { surface } = makeSurface();
  const huge = `![](https://example.com/${"segment/".repeat(60)}image.webp)`;
  surface.setValue(huge);
  assert.equal(surface.mirrorInner.querySelectorAll(".jn-source-line").length, 1);
  assert.ok(surface.textarea.value.length < 60);
  assert.equal(surface.getValue(), huge);
  document.body.replaceChildren();
});
