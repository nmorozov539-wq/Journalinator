/**
 * R8 characterization for the interactive hot paths (plan order 24).
 *
 * These tests pin the promises that previously lived only in the execution record: route hit
 * token reuse, link cosmetic caching, canonical spring slack, deleting a moving link, and the
 * bounded slider/colour write queue. The editor-parsed measurement bridge is covered separately
 * below so it can assert identity rather than timing.
 */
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

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const { makePerfBoard } = await import("./perf/fixture.mjs");
const gm = makeUser("R8Order24GM00001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
foundry.utils.cleanHTML = html => html;

const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { createWriteQueue } = await import("../scripts/app/selection-bar/write-queue.mjs");
const { parseDocument } = await import("../scripts/document/parse.mjs");
const { createCardView } = await import("../scripts/app/card-view.mjs");
const { registerEditorDocument, unregisterEditorDocument, getEditorDocument } =
  await import("../scripts/edit-session.mjs");
const { default: NoteEditor } = await import("../scripts/app/editor.mjs");

function mount() {
  const canvas = new JournalCanvas({
    onSelectNote() {},
    onRouteNoteOnLink() {}
  });
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800, x: 0, y: 0
  });
  document.body.append(canvas.root);
  return canvas;
}

function cleanup(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

const nextFrame = () => new Promise(resolve => dom.window.requestAnimationFrame(() => resolve()));

test("route hit testing reuses path tokens until the hit path actually changes", () => {
  const board = makePerfBoard({ noteCount: 4, linkCount: 2, pinCount: 0, stampCount: 0 });
  const canvas = mount();
  try {
    canvas.pinsEnabled = true;
    canvas.update(board.notes, board.layout);
    const [linkId, thread] = [...canvas.threads].find(([, item]) => item.hit);
    assert.ok(linkId && thread, "the link controller drew a hit path");
    thread.hitTokens = ["sentinel-token"];
    thread.hitTokensPath = thread.hit.getAttribute("d");

    const drag = { type: "card", readOnly: false, ids: [board.notes[3]._id],
      id: board.notes[3]._id, moved: 50 };
    canvas.routes.updateRouteDropTarget(drag, {}, 5);
    assert.deepEqual(thread.hitTokens, ["sentinel-token"],
      "an unchanged hit path does not reparse its SVG token stream");
    canvas.routes.clearRouteDrop();

    const changed = `${thread.hit.getAttribute("d")} M 0 0`;
    thread.hit.setAttribute("d", changed);
    canvas.routes.updateRouteDropTarget(drag, {}, 5);
    assert.equal(thread.hitTokensPath, changed, "a changed path refreshes the cache key");
    assert.notDeepEqual(thread.hitTokens, ["sentinel-token"], "the changed path is re-tokenized");
    canvas.routes.clearRouteDrop();
  } finally {
    cleanup(canvas);
  }
});

test("link cosmetics are cached per link and invalidate on a writable cosmetic field", () => {
  const board = makePerfBoard({ noteCount: 2, linkCount: 1, pinCount: 0, stampCount: 0 });
  const canvas = mount();
  try {
    canvas.update(board.notes, board.layout);
    const link = board.notes[0].system.links[0];
    const first = canvas.links.cosmeticsFor(link);
    assert.equal(canvas.links.cosmeticsFor(link), first,
      "an unchanged link reuses the resolved cosmetic object");
    link.material = "double";
    const changed = canvas.links.cosmeticsFor(link);
    assert.notEqual(changed, first, "a writable cosmetic field invalidates the cache entry");
    assert.equal(changed.material, "double");
  } finally {
    cleanup(canvas);
  }
});

test("a canonical hang supplies the slack used by the spring animation path", () => {
  const board = makePerfBoard({ noteCount: 2, linkCount: 1, pinCount: 0, stampCount: 0 });
  const canvas = mount();
  try {
    canvas.update(board.notes, board.layout);
    const note = board.notes[0];
    const link = note.system.links[0];
    const resolved = canvas.links.resolveThread({
      note, link, sourceSide: "right", targetSide: "left", canonical: { hang: 0.23 }
    }, canvas._boxMap(), false);
    assert.equal(resolved.slack, 0.23,
      "the canonical hang is passed through instead of the legacy cosmetic slack");
    assert.ok(resolved.motion, "the thread keeps its reusable spring state");
  } finally {
    cleanup(canvas);
  }
});

test("deleting a moving link removes its spring from the moving set without throwing", async () => {
  const board = makePerfBoard({ noteCount: 3, linkCount: 2, pinCount: 0, stampCount: 0 });
  // Manual sizing keeps the stored card x/y authoritative, so a card move retargets its threads.
  for (const card of Object.values(board.layout.cards)) {
    card.sizing = { mode: "manual", width: 300, minHeight: 190 };
  }
  const canvas = mount();
  const originalError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args);
  try {
    canvas.update(board.notes, board.layout);
    // A card move retargets the connected threads with animation, so at least one spring is live.
    const moved = structuredClone(board.layout);
    moved.cards[board.notes[1]._id].x += 180;
    canvas.update(board.notes, moved);
    assert.ok(canvas.movingThreads.size > 0, "the moved cards left springs animating");

    const removed = board.notes[0].system.links[0].id;
    const notes = board.notes.map(note => ({
      ...note,
      system: { ...note.system, links: (note.system.links ?? []).filter(link => link.id !== removed) }
    }));
    canvas.update(notes, moved);
    // Two frames cover the old request and the rebuilt pass; a missing thread must not throw.
    await nextFrame();
    await nextFrame();
    assert.equal(canvas.movingThreads.has(removed), false,
      "a deleted link is not left in the moving-thread set");
    assert.equal(errors.length, 0, "the animation frame completed without an exception");
  } finally {
    console.error = originalError;
    cleanup(canvas);
  }
});

test("slider/colour input updates immediately then coalesces trailing frames in one Undo group", async () => {
  const calls = [];
  const queue = createWriteQueue({
    getState: () => ({ ids: ["R8Order24Note001"], readOnly: false, lockedIds: [] }),
    canWrite: () => true,
    noteContext: () => ({ leaseToken: "lease-1" }),
    onUpdateNoteAppearance: (ids, patch, context) => {
      calls.push({ ids, patch, context });
      return true;
    }
  });
  for (let index = 0; index < 20; index += 1) {
    queue.updateNoteDeferred({ color: `#0000${String(index).padStart(2, "0")}` });
  }
  assert.equal(calls.length, 1, "the first frame updates immediately");
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.equal(calls.length, 2, "intermediate frames coalesce to the latest value");
  assert.equal(calls[0].context.historyGroup, calls[1].context.historyGroup);
  assert.equal(calls[1].patch.note.color, "#000019", "the latest slider value wins");

  queue.updateNote({ material: "double" });
  assert.equal(calls.length, 3, "an explicit change commits immediately");
  assert.equal(calls[2].patch.note.material, "double");
});

test("overlapping appearance writes stay serialized instead of racing revisions", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let released;
  const calls = [];
  const gate = new Promise(resolve => { released = resolve; });
  const queue = createWriteQueue({
    getState: () => ({ ids: ["R8Order24Note002"], readOnly: false, lockedIds: [] }),
    canWrite: () => true,
    noteContext: () => ({}),
    onUpdateNoteAppearance: (ids, patch) => {
      calls.push(patch.note.color);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return gate.then(() => { inFlight -= 1; });
    }
  });
  queue.updateNote({ color: "#111111" });
  queue.updateNote({ color: "#222222" });
  queue.updateNote({ color: "#333333" });
  assert.equal(calls.length, 1, "only one write starts while the first is in flight");
  released();
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(maxInFlight, 1, "the queue never runs two appearance writes at once");
  assert.deepEqual(calls, ["#111111", "#222222", "#333333"]);
});

test("the mounted editor's parse is reused for sizing without reparsing the same body", () => {
  const board = makePerfBoard({ noteCount: 2, linkCount: 0, pinCount: 0, stampCount: 0 });
  const canvas = mount();
  try {
    canvas.update(board.notes, board.layout);
    const note = board.notes[0];
    const card = canvas.cardEls.get(note._id);
    const input = document.createElement("textarea");
    input.className = "jn-source-input";
    input.value = note.system.body;
    card.append(input);
    canvas.setEditingNote(note._id);

    const parsed = parseDocument(note.system.body, {
      selectedLayout: "plain", template: note.system.template ?? null
    });
    registerEditorDocument(note._id, { element: card, body: note.system.body, selectedLayout: "plain", parsed });
    const reused = canvas.sizing.viewForAutoSize(note, canvas.cardViews.get(note._id), card);
    assert.equal(reused.parsed, parsed, "sizing reused the editor's exact parsed object");

    const fresh = createCardView(note, { card: null, measure: canvas.measure,
      availableWidth: null });
    assert.equal(reused.html, fresh.html, "the reused parse renders identical content");
    assert.deepEqual(reused.classes, fresh.classes, "layout/skin classes are unchanged");
    assert.equal(reused.effectiveLayout, fresh.effectiveLayout,
      "parse-dependent title/profile behavior is unchanged");

    input.value = `${note.system.body}\n\nnew line`;
    const reparsed = canvas.sizing.viewForAutoSize(note, canvas.cardViews.get(note._id), card);
    assert.notEqual(reparsed.parsed, parsed,
      "a body the editor has not parsed yet falls back to a fresh parse");
    assert.equal(reparsed.parsed.body, input.value);
  } finally {
    unregisterEditorDocument(board.notes[0]._id);
    cleanup(canvas);
  }
});

test("editor parse sharing falls back when the snapshot is outside the card or layout/template moved", () => {
  const board = makePerfBoard({ noteCount: 2, linkCount: 0, pinCount: 0, stampCount: 0 });
  const canvas = mount();
  try {
    canvas.update(board.notes, board.layout);
    const note = board.notes[0];
    const card = canvas.cardEls.get(note._id);
    const input = document.createElement("textarea");
    input.className = "jn-source-input";
    input.value = note.system.body;
    card.append(input);
    canvas.setEditingNote(note._id);

    const view = () => canvas.sizing.viewForAutoSize(note, canvas.cardViews.get(note._id), card);
    const parseFor = (selectedLayout, template) =>
      parseDocument(input.value, { selectedLayout, template });

    // A snapshot owned by an editor element outside the measured card is not this card's parse.
    const outside = document.createElement("div");
    document.body.append(outside);
    const outsideParsed = parseFor("plain", note.system.template ?? null);
    registerEditorDocument(note._id, {
      element: outside, body: input.value, selectedLayout: "plain", parsed: outsideParsed
    });
    const outsideView = view();
    assert.notEqual(outsideView.parsed, outsideParsed,
      "sizing reparses when the editor element is outside the card");
    assert.equal(outsideView.parsed.body, input.value);
    outside.remove();

    // A snapshot parsed for another selected layout must not supply the note's measurement.
    const profileParsed = parseFor("profile", note.system.template ?? null);
    registerEditorDocument(note._id, {
      element: card, body: input.value, selectedLayout: "profile", parsed: profileParsed
    });
    const layoutView = view();
    assert.notEqual(layoutView.parsed, profileParsed,
      "sizing reparses when the snapshot used a different selected layout");
    assert.equal(layoutView.parsed.selectedLayout, "plain");

    // Same body and layout, but a different normalized template still forces a fresh parse.
    const editorTemplate = {
      id: "profile", slots: { title: true, image: true, annotation: true }
    };
    note.system.template = {
      id: "profile", slots: { title: true, image: false, annotation: false }
    };
    const templateParsed = parseFor("plain", editorTemplate);
    registerEditorDocument(note._id, {
      element: card, body: input.value, selectedLayout: "plain", parsed: templateParsed
    });
    const templateView = view();
    assert.notEqual(templateView.parsed, templateParsed,
      "sizing reparses when the normalized template differs from the note's");
    assert.deepEqual(templateView.parsed.template, {
      id: "profile", slots: { title: true, image: false, annotation: false }
    });
  } finally {
    unregisterEditorDocument(board.notes[0]._id);
    cleanup(canvas);
  }
});

test("the editor publishes its input parse and clears it on close", () => {
  const noteId = "R8Order24Editor01";
  const body = "# Title\n\nBody with `code`.";
  const element = document.createElement("div");
  const editor = Object.create(NoteEditor.prototype);
  editor.root = element;
  editor.noteId = noteId;
  editor._parsed = null;
  editor._selectedLayout = "plain";
  editor._template = null;
  editor._session = { layout: "plain", template: null };
  editor._ui = { secondary: {}, hint: {} };
  editor._source = {
    getValue: () => body,
    updateParsed() {},
    destroy() {}
  };
  editor._onClose = null;
  editor._removeOutsideDismiss = () => {};
  editor._updateDocumentState();

  assert.equal(editor.parsed.body, body, "the public getter exposes the current parse");
  const entry = getEditorDocument(noteId);
  assert.equal(entry.parsed, editor.parsed, "the snapshot shares the editor's parse identity");
  assert.equal(entry.element, element);

  editor._finishClose({ reason: "r8", result: {} });
  assert.equal(editor.parsed, null);
  assert.equal(getEditorDocument(noteId), null, "closing removes the measurement snapshot");
});
