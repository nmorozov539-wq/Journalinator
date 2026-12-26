import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of ["document", "HTMLElement", "Node", "Event", "KeyboardEvent", "MouseEvent"]) {
  globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.showdown = showdown;
const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const user = makeUser("CharGM000000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user, users: [user] });
await makeContainers(env);
const { registerSocket } = await import("../scripts/socket.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { MAIN_ANCHOR_ID, anchorWorld } = await import("../scripts/anchors.mjs");
registerSocket();

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const fakeRect = (w, h) => ({ left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0 });

const makeNote = (id, body, extra = {}) => ({
  _id: id,
  name: `jn-note-${id}`,
  system: { body, layout: "plain", skin: SKIN, authorId: user.id, links: [], ...extra }
});
const card = (x, y) => ({
  x, y, rotation: 0,
  sizing: { mode: "manual", width: 300, minHeight: 190 },
  anchors: { main: { kind: "main", x: 0.5, y: 0 } }
});
const layoutFor = (notes, extra = {}) => ({
  cards: Object.fromEntries(notes.map((note, index) => [note._id, card(10 + index * 340, 20)])),
  labels: {}, pins: {}, pinLinks: {}, ...extra
});

function mount(notes, layout) {
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => fakeRect(1200, 800);
  canvas.pinsEnabled = true;
  canvas.update(notes, layout);
  return canvas;
}
function cleanup(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

test("Links filter box-selects a thread without selecting its endpoint notes", () => {
  const b = makeNote("SelectLinkNoteB0001", "# B");
  const a = makeNote("SelectLinkNoteA0001", "# A", {
    links: [{ id: "select-link", targetId: b._id }]
  });
  const canvas = mount([a, b], layoutFor([a, b]));
  try {
    canvas.setSelectionMode({ mode: "links" });
    const hit = canvas.root.querySelector('.jn-link-hit[data-id="select-link"]');
    assert.ok(hit);
    hit.getBoundingClientRect = () => ({ left: 30, top: 30, right: 180, bottom: 60 });
    canvas.selection.finishSelection({ sx: 0, sy: 0, moved: 200, additive: false }, 200, 100);
    assert.deepEqual([...canvas.selectedLinkIds], ["select-link"]);
    assert.deepEqual([...canvas.selectedNoteIds], []);
    assert.equal(canvas.root.querySelector('g[data-id="select-link"]').classList.contains("jn-link-selected"), true);
  } finally { cleanup(canvas); }
});

test("removed links are pruned from a multi-link selection", () => {
  const b = makeNote("SelectLiveB00000001", "# B");
  const c = makeNote("SelectLiveC00000001", "# C");
  const first = { id: "multi-select-1", targetId: b._id };
  const second = { id: "multi-select-2", targetId: c._id };
  const a = makeNote("SelectLiveA00000001", "# A", { links: [first, second] });
  const notes = [a, b, c];
  const canvas = mount(notes, layoutFor(notes));
  try {
    canvas.selection.setSelection([], null, [], [], [first.id, second.id]);
    assert.deepEqual([...canvas.selectedLinkIds].sort(), [first.id, second.id]);

    const oneLeft = { ...a, system: { ...a.system, links: [second] } };
    canvas.update([oneLeft, b, c], layoutFor(notes));
    assert.deepEqual([...canvas.selectedLinkIds], [second.id]);

    const noneLeft = { ...a, system: { ...a.system, links: [] } };
    canvas.update([noneLeft, b, c], layoutFor(notes));
    assert.deepEqual([...canvas.selectedLinkIds], []);
    assert.equal(canvas.selectedLinkId, null);
  } finally { cleanup(canvas); }
});

test("a geometry-only link update keeps the signature and reuses the thread nodes", () => {
  const b = makeNote("CharLinkNoteB0001", "# B");
  const a = makeNote("CharLinkNoteA0001", "# A", {
    links: [{
      id: "char-link", targetId: b._id, sourceAnchorId: MAIN_ANCHOR_ID,
      targetAnchorId: MAIN_ANCHOR_ID
    }]
  });
  const notes = [a, b];
  const layout = layoutFor(notes);
  const canvas = mount(notes, layout);
  try {
    const group = canvas.svg.querySelector('g[data-id="char-link"]');
    const path = group.querySelector(".jn-thread-layer").getAttribute("d");
    const signature = canvas.linkSignature;
    assert.ok(group && path, "the link controller drew the thread");
    const mask = canvas.svg.querySelector("mask");
    assert.ok(mask, "the shared fade mask is mounted with the thread");

    const moved = structuredClone(layout);
    moved.cards[b._id].x += 120;
    canvas.update(notes, moved);
    const after = canvas.svg.querySelector('g[data-id="char-link"]');
    assert.equal(after, group, "the fast path reuses the same group node");
    assert.equal(canvas.linkSignature, signature, "a pure move does not change the link signature");
    assert.equal(canvas.svg.querySelector("mask"), mask, "the pure move keeps the mask node");
    assert.ok(after.querySelector(".jn-thread-layer").getAttribute("d") !== path,
      "the in-place geometry update still moved the path");
  } finally { cleanup(canvas); }
});

test("creating an isolated note keeps existing cards and threads mounted", () => {
  const b = makeNote("CharMaskNoteB0001", "# B");
  const a = makeNote("CharMaskNoteA0001", "# A", {
    links: [{ id: "mask-link", targetId: b._id }]
  });
  const notes = [a, b];
  const canvas = mount(notes, layoutFor(notes));
  try {
    const card = canvas.cardEls.get(a._id);
    const group = canvas.linkGroupEls.get("mask-link");
    const rendered = [];
    const renderCard = canvas.cards.renderCard;
    canvas.cards.renderCard = (note, ...args) => {
      rendered.push(note._id);
      return renderCard(note, ...args);
    };
    const added = makeNote("CharIsolated0001", "");
    const expanded = [...notes, added];
    canvas.update(expanded, layoutFor(notes));
    canvas.update(expanded, layoutFor(expanded));
    assert.deepEqual(rendered, [added._id]);
    assert.equal(canvas.cardEls.get(a._id), card);
    assert.equal(canvas.linkGroupEls.get("mask-link"), group);
    const shape = canvas.svg.querySelector(`.jn-thread-mask-shape[data-note-id="${added._id}"]`);
    assert.ok(shape, "the shared mask gains the isolated card without rebuilding the thread");
    assert.equal(shape.closest("mask"), canvas.svg.querySelector("mask"));
    const strokes = group.querySelector(".jn-link-strokes");
    assert.equal(strokes.getAttribute("mask"), null,
      "inactive links remain outside the shared fade mask");
    canvas.focusedNoteId = a._id;
    canvas.links.syncMaskState();
    assert.equal(strokes.getAttribute("mask"), null,
      "a link that does not cover the active note keeps no fade mask");
    assert.equal(canvas.linkHits.querySelector("[mask]"), null);
  } finally { cleanup(canvas); }
});

test("route availability and world points keep their rules and enablement reasons", () => {
  const c = makeNote("CharRouteNoteC0001", "# C");
  const b = makeNote("CharRouteNoteB0001", "# B");
  const a = makeNote("CharRouteNoteA0001", "# A", {
    links: [{ id: "route-link", targetId: b._id }]
  });
  const notes = [a, b, c];
  const layout = layoutFor(notes);
  const canvas = mount(notes, layout);
  try {
    const link = canvas.linksById.get("route-link");
    const boxes = canvas._boxMap();
    link.routeAnchors = [{ noteId: c._id, anchorId: MAIN_ANCHOR_ID }];
    const points = canvas.routes.routeWorldPoints(link, boxes);
    assert.equal(points.length, 1, "the routed main anchor resolves to one point");
    const expected = anchorWorld(boxes.get(c._id), layout.cards[c._id].anchors.main);
    assert.deepEqual({ x: points[0].x, y: points[0].y }, { x: expected.x, y: expected.y });

    canvas.pinsEnabled = false;
    assert.deepEqual(canvas.routes.routeWorldPoints(link, boxes), [],
      "a disabled pin feature never draws a route waypoint");
    const off = canvas.routes.routeAvailability(c, link);
    assert.equal(off.routeDisabled, true);
    assert.equal(off.routeReason, "JN.Route.PinsDisabled");

    canvas.pinsEnabled = true;
    link.origin = "typed";
    assert.equal(canvas.routes.routeAvailability(c, link).splitReason, "JN.Route.TypedBlocked");
    link.origin = "drawn";
    link.pins = [{ x: 1, y: 2 }];
    assert.equal(canvas.routes.routeAvailability(c, link).splitReason, "JN.Route.SplitHint");
    link.pins = [];
    assert.equal(canvas.routes.routeAvailability(c, link).routeDisabled, false);
  } finally { cleanup(canvas); }
});

test("the route chooser focuses the first enabled mode and reports the exact callback order", () => {
  const c = makeNote("CharChooserNoteC001", "# C");
  const b = makeNote("CharChooserNoteB001", "# B");
  const a = makeNote("CharChooserNoteA001", "# A", {
    links: [{ id: "chooser-link", targetId: b._id }]
  });
  const notes = [a, b, c];
  const calls = [];
  const canvas = mount(notes, layoutFor(notes));
  canvas.callbacks.onRouteNoteOnLink = (...args) => calls.push(args);
  try {
    canvas.update(notes, layoutFor(notes));
    const link = canvas.linksById.get("chooser-link");
    const group = canvas.svg.querySelector('g[data-id="chooser-link"]');
    canvas.routeDragNoteId = c._id;
    canvas.routes.setRouteDropTarget("chooser-link");
    assert.equal(canvas.routeDrop?.linkId, "chooser-link", "the drag hover names the thread");
    assert.ok(group.classList.contains("jn-link-drop-target"),
      "the hovered thread carries the drop-target class");
    assert.ok(canvas.routePreview, "the Route A preview exists while the hover is live");

    canvas.routes.openRouteChooser({
      linkId: "chooser-link", noteId: c._id, clientX: 300, clientY: 200
    });
    const chooser = canvas.root.querySelector(".jn-route-chooser");
    assert.ok(chooser?.isConnected, "the chooser is mounted on the canvas root, not just detached markup");
    assert.equal(document.activeElement, chooser.querySelector(".jn-route-through"),
      "focus starts on the first enabled choice");
    assert.equal(canvas.routeChooserTarget.linkId, "chooser-link");
    assert.equal(canvas.routeDrop?.linkId, "chooser-link",
      "opening the chooser keeps the identified drop target");

    chooser.querySelector(".jn-route-through").click();
    assert.deepEqual(calls.at(-1), [link.sourceId, "chooser-link", c._id, "route", 0, undefined],
      "route mode keeps source/link/note/mode/index/undo argument order");
    assert.equal(canvas.root.querySelector(".jn-route-chooser"), null, "choosing closes the chooser");
    assert.equal(canvas.routeDrop, null, "confirming a mode clears the drop target");
    assert.equal(canvas.routePreview, null, "confirming a mode removes the Route A preview");
    assert.equal(document.activeElement, canvas.root, "focus returns to the canvas when no trigger exists");

    // keepDrop is the chooser-internal path: close the dialog without discarding the hover.
    canvas.routes.setRouteDropTarget("chooser-link");
    canvas.routes.openRouteChooser({
      linkId: "chooser-link", noteId: c._id, clientX: 300, clientY: 200
    });
    assert.ok(canvas.root.querySelector(".jn-route-chooser")?.isConnected);
    canvas.routes.closeRouteChooser({ keepDrop: true });
    assert.equal(canvas.root.querySelector(".jn-route-chooser"), null, "keepDrop still closes the dialog");
    assert.equal(canvas.routeDrop?.linkId, "chooser-link", "keepDrop leaves the hover target armed");

    canvas.routes.openRouteChooser({
      linkId: "chooser-link", noteId: c._id, clientX: 300, clientY: 200
    });
    canvas.root.querySelector(".jn-route-split").click();
    const split = calls.at(-1);
    assert.equal(split[3], "split");
    assert.equal(typeof split[5], "string", "the split supplies a fresh undo id");
    assert.ok(split[5].length > 0);
    assert.equal(canvas.routeDrop, null, "the split choice also clears the drop target");
  } finally { cleanup(canvas); }
});
