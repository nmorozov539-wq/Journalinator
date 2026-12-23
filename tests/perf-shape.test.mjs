import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Element", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const { makePerfBoard } = await import("./perf/fixture.mjs");
const gm = makeUser("PerfGM0000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
foundry.utils.cleanHTML = html => html;

const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { createSelectionBar } = await import("../scripts/app/selection-bar.mjs");

test("hotfix preserves paper width while long text makes it taller", () => {
  const board = makePerfBoard({ noteCount: 2, linkCount: 0, pinCount: 0, stampCount: 0 });
  const canvas = mount();
  canvas.measure = {
    heightAtWidth: ({ html, width }) => html.length > 1000 ? 900 : 200
  };
  try {
    canvas.update(board.notes, board.layout);
    const sizes = board.notes.map(note => ({ ...canvas.cardBox(note._id) }));
    assert.deepEqual(sizes.map(box => box.w), [440, 600]);
    for (const note of board.notes) note.system.body += "\n\n" + "Long new text ".repeat(200);
    canvas.update(board.notes, board.layout);
    for (const [i, note] of board.notes.entries()) {
      const box = canvas.cardBox(note._id);
      assert.equal(box.w, sizes[i].w);
      assert.ok(box.h > sizes[i].h);
    }
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

function mount() {
  const canvas = new JournalCanvas({ onSelectNote() {} });
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800, x: 0, y: 0
  });
  document.body.append(canvas.root);
  return canvas;
}

const changedViews = (before, after) => {
  let changed = 0;
  for (const [id, view] of after) {
    if (before.get(id) !== view) changed += 1;
  }
  return changed;
};

test("one note update re-renders one card and prunes stale selection", () => {
  const board = makePerfBoard();
  const canvas = mount();
  try {
    canvas.update(board.notes, board.layout);
    assert.equal(canvas.cardEls.size, 100);
    const views = new Map(canvas.cardViews);

    const target = board.notes[10];
    target.system.body = `${target.system.body}\n\nRemote edit`;
    target.system.revision = 1;
    canvas.update(board.notes, board.layout);
    assert.equal(changedViews(views, canvas.cardViews), 1,
      "only the changed note is re-rendered");
    assert.match(canvas.cardEls.get(target._id).querySelector(".jn-note-body").textContent,
      /Remote edit/);

    const removed = board.notes[20]._id;
    canvas.selectedNoteIds.add(removed);
    canvas.selectedNoteId = removed;
    canvas.update(board.notes.filter(note => note._id !== removed), board.layout);
    assert.equal(canvas.selectedNoteIds.has(removed), false,
      "a remotely deleted note is removed from selection");
    assert.equal(canvas.selectedNoteId, null);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("repeated identical updates replace zero card bodies", () => {
  const board = makePerfBoard();
  const canvas = mount();
  try {
    canvas.update(board.notes, board.layout);
    const views = new Map(canvas.cardViews);
    canvas.update(board.notes, board.layout);
    assert.equal(changedViews(views, canvas.cardViews), 0,
      "an unchanged board performs no card re-render");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("attachment pin style changes invalidate the card render key", () => {
  const board = makePerfBoard({ noteCount: 2, linkCount: 0, pinCount: 0, stampCount: 0 });
  const canvas = mount();
  canvas.pinsEnabled = true;
  try {
    board.notes[0].system.attachment = {
      mainPinEnabled: true, mainSnapRadius: 1, minorSnapRadius: 1, pinStyle: "enamel"
    };
    canvas.update(board.notes, board.layout);
    const card = canvas.cardEls.get(board.notes[0]._id);
    const before = card.dataset.pinStyle;
    board.notes[0].system.attachment.pinStyle = "brass";
    canvas.update(board.notes, board.layout);
    assert.notEqual(card.dataset.pinStyle, before,
      "a pin-style-only change re-renders the card's pins");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("an unchanged selection-bar signature performs no option rebuild", () => {
  let resolves = 0;
  const bar = createSelectionBar({
    t: key => key,
    resolveNoteAppearance: () => {
      resolves += 1;
      return { key: "stable", material: {}, effects: {}, renderer: {} };
    },
    onUpdateNoteAppearance: () => true
  });
  document.body.append(bar.element);
  const note = { _id: "StableNote000001", system: { layout: "plain", skin: {} } };
  try {
    bar.update({ notes: [note] });
    assert.ok(resolves > 0);
    resolves = 0;
    bar.update({ notes: [note] });
    assert.equal(resolves, 0,
      "a pan/zoom-equivalent update performs no appearance resolve");
  } finally {
    bar.element.remove();
  }
});

test("panning reuses cached background geometry instead of re-rendering", () => {
  let renders = 0;
  const facade = {
    renderers: {
      renderBackground: ({ viewport }) => {
        renders += 1;
        return {
          commands: [{
            type: "texture", layer: "texture", asset: { src: "cork", status: "ready" },
            tileWidth: 100, tileHeight: 100, offsetX: viewport.panX, offsetY: viewport.panY,
            opacity: 1, color: "#000000", tintable: false
          }],
          geometry: { viewport },
          diagnostics: []
        };
      }
    }
  };
  const canvas = mount();
  try {
    canvas.root.style.width = "1200px";
    canvas.root.style.height = "800px";
    canvas.setAppearance(facade, { color: "#111111" });
    const afterPaint = renders;
    assert.ok(afterPaint >= 1);
    canvas.setView({ x: 40, y: 30, k: 1 });
    canvas.setView({ x: 80, y: 60, k: 1 });
    canvas.setView({ x: 120, y: 90, k: 1 });
    assert.equal(renders, afterPaint, "pan-only frames reuse the static background geometry");
    canvas.setView({ x: 0, y: 0, k: 1.5 });
    const renderedPan = renders;
    canvas.setView({ x: 500, y: 350, k: 1.5 });
    const texture = canvas.backgroundLayer.querySelector('[data-jn-bg-layer="texture"]');
    assert.equal(renders, renderedPan, "fractional-zoom pan still reuses geometry");
    assert.equal(texture.style.backgroundPosition, "0px 50px",
      "fractional zoom uses the screen-space tile period, not zoom squared");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("an image load invalidates only its owning card", () => {
  const board = makePerfBoard({ noteCount: 2, linkCount: 0, pinCount: 0, stampCount: 0 });
  board.notes[0].system.body = "![art](assets/art.png)";
  const canvas = mount();
  try {
    canvas.update(board.notes, board.layout);
    for (const id of board.notes.map(note => note._id)) {
      canvas.cardSizes.set(id, { w: 220, h: 120 });
    }
    const version = canvas.imageVersion;
    const invalidated = [];
    const originalInvalidate = canvas.measure.invalidateOwner?.bind(canvas.measure);
    if (typeof canvas.measure.invalidateOwner === "function") {
      canvas.measure.invalidateOwner = id => {
        invalidated.push(id);
        return originalInvalidate(id);
      };
    }
    const image = canvas.cardEls.get(board.notes[0]._id).querySelector("img");
    assert.ok(image, "the image note rendered");
    image.dispatchEvent(new Event("load"));
    assert.equal(canvas.cardSizes.has(board.notes[0]._id), false,
      "the owner's measurement is invalidated");
    assert.equal(canvas.cardSizes.has(board.notes[1]._id), true,
      "an unrelated card keeps its measurement");
    assert.deepEqual(invalidated, [board.notes[0]._id],
      "the owning card's inner measurement cache is invalidated through the real load path");
    assert.equal(canvas.imageVersion, version,
      "a card image does not bump the global image revision");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

function countSetAttributes() {
  const original = Element.prototype.setAttribute;
  let count = 0;
  Element.prototype.setAttribute = function patched(name, value) {
    count += 1;
    return original.call(this, name, value);
  };
  return {
    get count() { return count; },
    restore() { Element.prototype.setAttribute = original; }
  };
}

function boardPinNodes(canvas) {
  return new Set(canvas.pinLayer.querySelectorAll(".jn-board-pin-control"));
}

function pinLinkNodes(canvas) {
  return new Set(canvas.pinLinksSvg.querySelectorAll("g[data-pin-link]"));
}

test("identical and geometry-only updates preserve stable board pins and pin-link nodes", () => {
  const board = makePerfBoard();
  const movingId = board.notes[10]._id;
  // Exercise a real movement path: an automatic card's settled origin would otherwise keep its
  // box at the old position even after stored x changes.
  board.layout.cards[movingId].sizing = { mode: "manual", width: 220, minHeight: 120 };
  const canvas = mount();
  try {
    canvas.update(board.notes, board.layout);
    const pinned = boardPinNodes(canvas);
    const pinLinked = pinLinkNodes(canvas);
    assert.equal(pinned.size, 40);
    assert.equal(pinLinked.size, 39);

    const counter = countSetAttributes();
    try {
      canvas.update(board.notes, board.layout);
    } finally {
      counter.restore();
    }
    assert.deepEqual(boardPinNodes(canvas), pinned,
      "an identical update replaces zero board pins");
    assert.deepEqual(pinLinkNodes(canvas), pinLinked,
      "an identical update replaces zero pin-link groups");

    // A single-card move updates dependent geometry but leaves unrelated threads and every
    // stable pin/pin-link node in place.
    let unrelatedLink = null;
    let unrelatedGroup = null;
    let dependentLink = null;
    for (const note of board.notes) {
      for (const entry of note.system.links ?? []) {
        if (note._id === movingId || entry.targetId === movingId) dependentLink ??= entry;
        else if (!unrelatedLink) {
          unrelatedLink = entry;
          unrelatedGroup = canvas.linkGroupEls.get(String(entry.id));
        }
      }
    }
    assert.ok(unrelatedLink && unrelatedGroup, "a thread unrelated to the moving card exists");
    assert.ok(dependentLink, "a thread dependent on the moving card exists");
    const beforePath = unrelatedGroup.querySelector(".jn-thread-layer")?.getAttribute("d");
    const dependentGroup = canvas.linkGroupEls.get(String(dependentLink.id));
    const beforeDependent = dependentGroup.querySelector(".jn-thread-layer")?.getAttribute("d");
    const beforeBox = { ...canvas.cardBox(movingId) };

    board.layout.cards[movingId].x += 137;
    board.layout.cards[movingId].y += 73;
    const moveCounter = countSetAttributes();
    try {
      canvas.update(board.notes, board.layout);
    } finally {
      moveCounter.restore();
    }
    const afterBox = canvas.cardBox(movingId);
    assert.equal(Math.round(afterBox.x - beforeBox.x), 137, "the benchmark/test card actually moved");
    assert.equal(Math.round(afterBox.y - beforeBox.y), 73, "the benchmark/test card moved vertically");
    assert.deepEqual(boardPinNodes(canvas), pinned,
      "a card move replaces zero board pins");
    assert.deepEqual(pinLinkNodes(canvas), pinLinked,
      "a card move replaces zero pin-link groups");
    assert.equal(canvas.linkGroupEls.get(String(unrelatedLink.id)), unrelatedGroup,
      "the unrelated thread keeps its node");
    assert.equal(unrelatedGroup.querySelector(".jn-thread-layer")?.getAttribute("d"), beforePath,
      "the unrelated thread keeps its path attributes");
    assert.notEqual(dependentGroup.querySelector(".jn-thread-layer")?.getAttribute("d"),
      beforeDependent, "a dependent thread follows the moved card");
    assert.ok(moveCounter.count < 400,
      `a single-card move should not rewrite the whole board (${moveCounter.count} setAttribute calls)`);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("a note content refresh keeps unrelated pins and pin links stable", () => {
  const board = makePerfBoard();
  const canvas = mount();
  try {
    canvas.update(board.notes, board.layout);
    const pinned = boardPinNodes(canvas);
    const pinLinked = pinLinkNodes(canvas);
    const target = board.notes[25];
    target.system.body = `${target.system.body}\n\nRemote edit`;
    target.system.revision = 4;
    const counter = countSetAttributes();
    try {
      canvas.update(board.notes, board.layout);
    } finally {
      counter.restore();
    }
    assert.deepEqual(boardPinNodes(canvas), pinned);
    assert.deepEqual(pinLinkNodes(canvas), pinLinked);
    assert.ok(counter.count < 900,
      `one note refresh should not rewrite every link/pin (${counter.count} setAttribute calls)`);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("settled geometry-only updates skip redundant viewport and toolbar work", () => {
  const board = makePerfBoard();
  const canvas = mount();
  let transforms = 0;
  let toolbars = 0;
  const originalTransform = canvas.viewport.applyTransform.bind(canvas.viewport);
  const originalToolbar = canvas.inspector.syncFloatingToolbar.bind(canvas.inspector);
  canvas.viewport.applyTransform = (...args) => { transforms += 1; return originalTransform(...args); };
  canvas.inspector.syncFloatingToolbar = (...args) => { toolbars += 1; return originalToolbar(...args); };
  try {
    canvas.update(board.notes, board.layout);
    transforms = 0;
    toolbars = 0;
    canvas.update(board.notes, board.layout);
    assert.equal(transforms, 0, "an unchanged camera is not re-applied");
    assert.ok(toolbars <= 1, `one logical update synchronizes the toolbar once (${toolbars})`);

    // Geometry-only live movement changes boxes without a camera change.
    const moved = board.notes[10]._id;
    const card = canvas.cardEls.get(moved);
    card.style.left = `${(Number.parseFloat(card.style.left) || 0) + 90}px`;
    transforms = 0;
    canvas.refreshGeometry();
    assert.equal(transforms, 0, "a geometry refresh keeps the already-applied camera");

    transforms = 0;
    canvas.setView({ x: 20, y: 30, k: 0.9 });
    assert.match(canvas.world.style.transform, /translate\(20px, 30px\) scale\(0\.9\)/,
      "an actual pan/zoom still applies the transform");
  } finally {
    canvas.viewport.applyTransform = originalTransform;
    canvas.inspector.syncFloatingToolbar = originalToolbar;
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("stored thread waypoints and attached board pins invalidate their own paths", () => {
  const ids = ["GeomNoteA0000001", "GeomNoteB0000001"];
  const skin = { paper: "cream", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
  const link = extra => ({
    id: "GeomLink00000001", targetId: ids[1], sourceAnchorId: "main", targetAnchorId: "main",
    direction: "one", materialId: "thread", thickness: 1, color: "#6b5137",
    secondaryColor: null, pattern: "solid", ends: "none", hang: false, slack: 1,
    ...extra
  });
  const notes = ids.map((id, index) => ({
    _id: id,
    system: {
      body: `# ${id}`, layout: "plain", skin, authorId: "GMuser0000000001",
      links: index === 0 ? [link({ pins: [{ x: 260, y: 120 }] })] : [],
      attachment: { mainPinEnabled: true, mainSnapRadius: 1, minorSnapRadius: 1, pinStyle: "enamel" }
    }
  }));
  const cards = Object.fromEntries(ids.map((id, index) => [id, {
    x: 40 + index * 320, y: 40, rotation: 0,
    sizing: { mode: "manual", width: 220, minHeight: 120 },
    anchors: { main: { kind: "main", x: 0.5, y: 0 } }
  }]));
  const pins = { GeomAttachedPin01: { id: "GeomAttachedPin01", noteId: ids[1], x: 0.5, y: 0.5 } };
  const layout = { cards, labels: {}, pins, pinLinks: {}, viewport: null };
  const canvas = mount();
  try {
    notes[0].system.links[0].sourcePinRef = "p:GeomAttachedPin01";
    canvas.update(notes, layout);
    const group = () => canvas.linkGroupEls.get("GeomLink00000001");
    const path = () => group().querySelector(".jn-thread-layer")?.getAttribute("d");
    const beforeWaypoint = path();
    notes[0].system.links[0].pins = [{ x: 320, y: 260 }];
    canvas.update(notes, layout);
    assert.notEqual(path(), beforeWaypoint, "a stored waypoint coordinate change redraws its path");

    const beforePin = path();
    pins.GeomAttachedPin01.x = 0.8;
    pins.GeomAttachedPin01.y = 0.2;
    canvas.update(notes, layout);
    assert.notEqual(path(), beforePin,
      "moving an attached board pin inside a stationary card redraws its thread");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("moving and resizing an isolated card preserve unrelated thread geometry", () => {
  const ids = ["IsoNoteA00000001", "IsoNoteB00000001", "IsoNoteC00000001"];
  const skin = { paper: "cream", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
  const notes = ids.map(id => ({
    _id: id,
    system: {
      body: `# ${id}`, layout: "plain", skin, authorId: "GMuser0000000001", links: [],
      attachment: { mainPinEnabled: true, mainSnapRadius: 1, minorSnapRadius: 1, pinStyle: "enamel" }
    }
  }));
  notes[1].system.links.push({
    id: "IsoLink000000001", targetId: ids[2], sourceAnchorId: "main", targetAnchorId: "main",
    direction: "one", materialId: "thread", thickness: 1, color: "#6b5137",
    secondaryColor: null, pattern: "solid", ends: "none", hang: false, slack: 1
  });
  const cards = Object.fromEntries(ids.map((id, index) => [id, {
    x: 40 + index * 320, y: 40, rotation: 0,
    sizing: { mode: "manual", width: 220, minHeight: 120 },
    anchors: { main: { kind: "main", x: 0.5, y: 0 } }
  }]));
  const layout = { cards, labels: {}, pins: {}, pinLinks: {}, viewport: null };
  const canvas = mount();
  try {
    canvas.update(notes, layout);
    const isolated = ids[0];
    const link = canvas.linkGroupEls.get("IsoLink000000001");
    const path = link.querySelector(".jn-thread-layer");
    const d = path.getAttribute("d");
    cards[isolated].x += 5000;
    canvas.update(notes, layout);
    cards[isolated].sizing = { mode: "manual", width: 460, minHeight: 120 };
    canvas.update(notes, layout);
    assert.equal(canvas.linkGroupEls.get("IsoLink000000001"), link);
    assert.equal(path.getAttribute("d"), d);
    assert.ok(canvas.svg.querySelector("mask"), "the shared fade mask remains mounted");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("card-move dependencies include routed notes and explicitly referenced pins", () => {
  const ids = ["DepNoteA00000001", "DepNoteB00000001", "DepNoteC00000001"];
  const skin = { paper: "cream", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
  const link = (id, extra = {}) => ({
    id, targetId: ids[1], sourceAnchorId: "main", targetAnchorId: "main",
    direction: "one", materialId: "thread", thickness: 1, color: "#6b5137",
    secondaryColor: null, pattern: "solid", ends: "none", hang: false, slack: 1,
    ...extra
  });
  const notes = ids.map((id, index) => ({
    _id: id,
    system: {
      body: `# ${id}`, layout: "plain", skin, authorId: "GMuser0000000001",
      links: index === 0 ? [
        link("DepLinkPlain00001"),
        link("DepLinkRouted0001", { routeAnchors: [{ noteId: ids[2], anchorId: "main" }] }),
        link("DepLinkPin000001", { sourcePinRef: "p:DepOwnedPin00001" }),
        link("DepLinkFree00001", { sourcePinRef: "p:DepFreePin000001" })
      ] : [],
      attachment: { mainPinEnabled: true, mainSnapRadius: 1, minorSnapRadius: 1, pinStyle: "enamel" }
    }
  }));
  const cards = Object.fromEntries(ids.map((id, index) => [id, {
    x: 40 + index * 320, y: 40, rotation: 0,
    sizing: { mode: "manual", width: 220, minHeight: 120 },
    anchors: { main: { kind: "main", x: 0.5, y: 0 } }
  }]));
  const pins = {
    DepOwnedPin00001: { id: "DepOwnedPin00001", noteId: ids[2], x: 0.5, y: 0.5 },
    DepFreePin000001: { id: "DepFreePin000001", noteId: null, x: 300, y: 500 }
  };
  const layout = { cards, labels: {}, pins, pinLinks: {}, viewport: null };
  const canvas = mount();
  try {
    canvas.update(notes, layout);
    const paths = () => Object.fromEntries([...canvas.linkGroupEls].map(([id, group]) => [
      id, group.querySelector(".jn-thread-layer")?.getAttribute("d")
    ]));
    const before = paths();

    // Moving C changes only the routed thread (and the owned pin's own point), not the
    // plain thread or the path driven by the free pin.
    cards[ids[2]].y += 140;
    canvas.update(notes, layout);
    const afterCardMove = paths();
    assert.equal(afterCardMove.DepLinkPlain00001, before.DepLinkPlain00001);
    assert.equal(afterCardMove.DepLinkFree00001, before.DepLinkFree00001);
    assert.notEqual(afterCardMove.DepLinkRouted0001, before.DepLinkRouted0001,
      "a moved routed-waypoint note updates its thread");
    assert.notEqual(afterCardMove.DepLinkPin000001, before.DepLinkPin000001,
      "a moved card owning an explicitly referenced pin updates that thread");

    // Moving the free pin updates only the thread that explicitly names it.
    const beforeFree = paths();
    pins.DepFreePin000001.x += 90;
    canvas.update(notes, layout);
    const afterFree = paths();
    assert.notEqual(afterFree.DepLinkFree00001, beforeFree.DepLinkFree00001);
    assert.equal(afterFree.DepLinkPlain00001, beforeFree.DepLinkPlain00001);
    assert.equal(afterFree.DepLinkRouted0001, beforeFree.DepLinkRouted0001);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("merging a pin repaints the existing thread toward the surviving pin", () => {
  const board = makePerfBoard({ noteCount: 6, linkCount: 4, pinCount: 4, stampCount: 0 });
  const canvas = mount();
  try {
    canvas.update(board.notes, board.layout);
    const [source, , survivor] = Object.keys(board.layout.pins);
    const id = Object.keys(board.layout.pinLinks)[0];
    const hit = canvas.pinLinkEls.get(id).hit;
    const before = hit.getAttribute("d");
    board.layout.pinLinks[id].source = `p:${survivor}`;
    delete board.layout.pins[source];
    canvas.update(board.notes, board.layout);
    assert.equal(canvas.pinLinkEls.get(id).hit, hit);
    assert.notEqual(hit.getAttribute("d"), before);
    const { x, y } = board.layout.pins[survivor];
    assert.ok(hit.getAttribute("d").startsWith(`M${x} ${y} `));
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("moving an illustrated board pin reuses its art and changing the style replaces it", async () => {
  const { renderPin } = await import("../scripts/appearance/render/pin.mjs");
  const board = makePerfBoard({ noteCount: 4, linkCount: 2, pinCount: 3, stampCount: 0 });
  const canvas = mount();
  const id = Object.keys(board.layout.pins)[0];
  const artSelector = ".jn-pin-appearance-art";
  let color = "#ff0000";
  canvas.appearance = { renderers: { renderPin } };
  canvas.callbacks.resolvePinAppearance = ({ pinId }) => pinId === id && color ? {
    definitionId: "test:pin",
    playerColor: color,
    size: { width: 40, height: 40 },
    attachment: { x: 0.5, y: 0.5 },
    artwork: {
      type: "layered",
      layers: [{ src: "base.svg", status: "ready" }],
      playerMask: { src: "mask.svg", status: "ready" }
    }
  } : null;
  try {
    canvas.update(board.notes, board.layout);
    const pin = canvas.pinLayer.querySelector(`[data-pin-ref="p:${id}"]`);
    const originalArt = pin.querySelector(artSelector);
    assert.ok(originalArt);
    for (let i = 0; i < 5; i++) {
      board.layout.pins[id].x += 20;
      canvas.update(board.notes, board.layout);
    }
    assert.deepEqual([...pin.querySelectorAll(artSelector)], [originalArt]);
    assert.equal(pin.style.left, `${board.layout.pins[id].x}px`);

    color = "#0000ff";
    canvas.update(board.notes, board.layout);
    assert.equal(pin.querySelectorAll(artSelector).length, 1);
    assert.notEqual(pin.querySelector(artSelector), originalArt);
    color = null;
    canvas.update(board.notes, board.layout);
    assert.equal(pin.querySelector(artSelector), null);
    assert.equal(pin.classList.contains("jn-pin-appearance"), false);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("a distant waypoint and its hit path move together on a stationary board", () => {
  const board = makePerfBoard({ noteCount: 6, linkCount: 4, pinCount: 0, stampCount: 0 });
  const canvas = mount();
  const link = board.notes[0].system.links[0];
  link.pins = [{ x: 500, y: 400 }];
  try {
    canvas.update(board.notes, board.layout);
    const group = canvas.linkGroupEls.get(link.id);
    const marker = group.querySelector("[data-pin-index]");
    const hit = canvas.linkHitEls.get(link.id);
    const original = hit.getAttribute("d");
    link.pins[0] = { x: 10000, y: 400 };
    canvas.update(board.notes, board.layout);
    assert.equal(canvas.linkGroupEls.get(link.id), group);
    assert.equal(marker.getAttribute("cx"), "10000");
    assert.notEqual(hit.getAttribute("d"), original);
    link.pins[0] = { x: 500, y: 400 };
    canvas.update(board.notes, board.layout);
    assert.equal(marker.getAttribute("cx"), "500");
    assert.equal(hit.getAttribute("d"), original);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("geometry-only frames skip link resolution, toolbar work and untouched threads", () => {
  const board = makePerfBoard();
  const movingId = board.notes[10]._id;
  board.layout.cards[movingId].sizing = { mode: "manual", width: 220, minHeight: 120 };
  const canvas = mount();
  const view = dom.window;
  const originalRaf = view.requestAnimationFrame;
  const originalCancel = view.cancelAnimationFrame;
  let queued = null;
  try {
    canvas.update(board.notes, board.layout);
    let resolves = 0;
    const resolve = canvas._resolveLinkAppearance.bind(canvas);
    canvas._resolveLinkAppearance = (...args) => { resolves += 1; return resolve(...args); };
    let toolbars = 0;
    const toolbar = canvas.inspector.syncFloatingToolbar.bind(canvas.inspector);
    canvas.inspector.syncFloatingToolbar = (...args) => { toolbars += 1; return toolbar(...args); };

    let dependent = null, unrelated = null, unrelatedGroup = null;
    for (const note of board.notes) {
      for (const link of note.system.links ?? []) {
        if (note._id === movingId || link.targetId === movingId) dependent ??= link;
        else if (!unrelated) {
          unrelated = link;
          unrelatedGroup = canvas.linkGroupEls.get(String(link.id));
        }
      }
    }
    assert.ok(dependent && unrelated && unrelatedGroup);
    const dependentGroup = canvas.linkGroupEls.get(String(dependent.id));
    const dependentPath = dependentGroup.querySelector(".jn-thread-layer");
    const beforeDependent = dependentPath.getAttribute("d");
    const beforeUnrelated = unrelatedGroup.querySelector(".jn-thread-layer").getAttribute("d");
    const beforeMask = canvas.maskShapeEls.get(movingId).getAttribute("points");
    const card = canvas.cardEls.get(movingId);
    const x = Number.parseFloat(card.style.left) || board.layout.cards[movingId].x;
    const y = Number.parseFloat(card.style.top) || board.layout.cards[movingId].y;

    // Run the real scheduled geometry pass: card pointermovement queues one rAF frame.
    view.requestAnimationFrame = callback => { queued = callback; return 4242; };
    view.cancelAnimationFrame = () => {};
    let geometryOnlySeen = null;
    const refresh = canvas.refreshGeometry.bind(canvas);
    canvas.refreshGeometry = options => {
      geometryOnlySeen = options;
      return refresh(options);
    };
    card.style.left = `${x + 137}px`;
    card.style.top = `${y + 73}px`;
    canvas.scheduleGeometry();
    assert.equal(typeof queued, "function", "the drag queued one geometry frame");
    queued(16);
    queued = null;

    assert.equal(geometryOnlySeen?.geometryOnly, true, "scheduled geometry marks itself geometry-only");
    assert.equal(toolbars, 0, "a geometry-only frame does not resynchronize the toolbar");
    assert.equal(canvas.linkGroupEls.get(String(dependent.id)), dependentGroup,
      "the moved card's thread keeps its SVG group");
    assert.notEqual(dependentPath.getAttribute("d"), beforeDependent,
      "the moved card's thread follows the new position");
    assert.equal(unrelatedGroup.querySelector(".jn-thread-layer").getAttribute("d"), beforeUnrelated,
      "an unrelated thread is not rebuilt or repainted");
    assert.notEqual(canvas.maskShapeEls.get(movingId).getAttribute("points"), beforeMask,
      "the fade mask silhouette follows the moved card");
    assert.equal(resolves, 0, "geometry-only frames do not resolve every link appearance");
  } finally {
    view.requestAnimationFrame = originalRaf;
    view.cancelAnimationFrame = originalCancel;
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("geometry-only card drags keep exact pointer position without layout reads or hover hit tests", () => {
  const board = makePerfBoard({ noteCount: 30, linkCount: 8, pinCount: 12, stampCount: 0 });
  const canvas = mount();
  const view = dom.window;
  const originalRaf = view.requestAnimationFrame;
  const originalCancel = view.cancelAnimationFrame;
  let queued = [];
  try {
    canvas.update(board.notes, board.layout);
    canvas.hasCentered = true;
    canvas.setView({ x: 0, y: 0, k: 1 });
    canvas.callbacks.onRouteNoteOnLink = () => {};
    const movingId = board.notes[10]._id;
    const card = canvas.cardEls.get(movingId);
    assert.ok(card);
    let layoutReads = 0;
    Object.defineProperty(canvas.root, "clientWidth", {
      configurable: true, get() { layoutReads += 1; return 1200; }
    });
    Object.defineProperty(canvas.root, "clientHeight", {
      configurable: true, get() { layoutReads += 1; return 800; }
    });
    Object.defineProperty(card, "offsetWidth", {
      configurable: true, get() { layoutReads += 1; return 300; }
    });
    Object.defineProperty(card, "offsetHeight", {
      configurable: true, get() { layoutReads += 1; return 160; }
    });
    let hitCalls = 0;
    const doc = canvas.root.ownerDocument;
    doc.elementFromPoint = () => { hitCalls += 1; return null; };
    let toolbars = 0;
    const toolbar = canvas._syncFloatingToolbar.bind(canvas);
    canvas._syncFloatingToolbar = (...args) => { toolbars += 1; return toolbar(...args); };
    let resolves = 0;
    const resolve = canvas._resolveLinkAppearance.bind(canvas);
    canvas._resolveLinkAppearance = (...args) => { resolves += 1; return resolve(...args); };
    view.requestAnimationFrame = callback => { queued.push(callback); return queued.length; };
    view.cancelAnimationFrame = () => {};
    const flushFrame = () => {
      const callbacks = queued;
      queued = [];
      for (const callback of callbacks) callback(16);
    };
    const pointerEvent = (target, type, x, y) => target.dispatchEvent(new MouseEvent(type, {
      bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y
    }));
    const originX = Number.parseFloat(card.style.left) || board.layout.cards[movingId].x;
    const originY = Number.parseFloat(card.style.top) || board.layout.cards[movingId].y;
    const initialLeft = card.style.left;
    const initialTop = card.style.top;
    const zoom = canvas.view.k;
    pointerEvent(card, "pointerdown", 300, 300);
    layoutReads = hitCalls = toolbars = resolves = 0;
    for (let step = 1; step <= 55; step++) {
      const x = 300 + step * 3;
      const y = 300 + (step % 9) * 2;
      pointerEvent(canvas.root, "pointermove", x, y);
      if (step === 1) {
        assert.equal(card.style.left, initialLeft,
          "the first 5px stays below the drag threshold");
        assert.equal(card.style.top, initialTop);
        assert.equal(queued.length, 0, "a sub-threshold move queues no live frame");
        flushFrame();
        continue;
      }
      assert.equal(card.style.left, `${originX + (step * 3) / zoom}px`,
        "card follows the cursor immediately on pointermove");
      assert.equal(card.style.top, `${originY + ((step % 9) * 2) / zoom}px`);
      flushFrame();
    }
    assert.equal(queued.length, 0, "one geometry frame is consumed per move");
    assert.equal(layoutReads, 0, "live drag geometry performs no layout reads");
    assert.equal(hitCalls, 0, "live card moves perform no elementFromPoint hit tests");
    assert.equal(toolbars, 0, "live drag frames do not resynchronize the toolbar");
    assert.equal(resolves, 0, "live drag frames do not resolve link appearance");
    canvas.callbacks.onRouteNoteOnLink = null;
    pointerEvent(canvas.root, "pointerup", 465, 310);
    flushFrame();
    assert.equal(hitCalls, 1, "drop restores hover with one hit test");
    assert.ok(toolbars >= 1, "drop settles the toolbar");
  } finally {
    view.requestAnimationFrame = originalRaf;
    view.cancelAnimationFrame = originalCancel;
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("geometry-only movement updates pins and pin links without touching stationary pins", () => {
  const board = makePerfBoard({ noteCount: 2, linkCount: 1, pinCount: 1, stampCount: 0 });
  const [back, front] = board.notes;
  const backId = back._id;
  const freePinId = Object.keys(board.layout.pins)[0];
  for (const note of [back, front]) {
    const card = board.layout.cards[note._id];
    card.rotation = 0;
    card.sizing = { mode: "manual", width: 220, minHeight: 120 };
    card.anchors = { main: { kind: "main", x: 0.5, y: 0 } };
  }
  Object.assign(board.layout.cards[backId], { x: 100, y: 100 });
  Object.assign(board.layout.cards[front._id], { x: 50, y: 70 });
  board.layout.pinLinks = {
    GeometryPinLink: { source: `n:${backId}:main`, target: `p:${freePinId}` }
  };
  const canvas = mount();
  try {
    canvas.pinsEnabled = true;
    canvas.update(board.notes, board.layout);
    const backPin = canvas.pinLayer.querySelector(`[data-pin-ref="n:${backId}:main"]`);
    const frontPin = canvas.pinLayer.querySelector(`[data-pin-ref="n:${front._id}:main"]`);
    const freePin = canvas.pinLayer.querySelector(`[data-pin-ref="p:${freePinId}"]`);
    const hit = canvas.pinLinkEls.get("GeometryPinLink")?.hit;
    assert.ok(backPin && frontPin && freePin && hit, "fixture rendered its pins and pin link");
    assert.equal(backPin.classList.contains("jn-pin-occluded"), true,
      "the rear card pin starts covered by the front card");
    const beforeBackLeft = backPin.style.left;
    const beforeFreeLeft = freePin.style.left;
    const beforeFrontLeft = frontPin.style.left;
    const beforePath = hit.getAttribute("d");
    let resolves = 0;
    const resolve = canvas._resolveLinkAppearance.bind(canvas);
    canvas._resolveLinkAppearance = (...args) => { resolves += 1; return resolve(...args); };

    const backCard = canvas.cardEls.get(backId);
    const originalLeft = backCard.style.left;
    backCard.style.left = `${Number.parseFloat(originalLeft) + 500}px`;
    canvas.refreshGeometry({ geometryOnly: true });

    assert.notEqual(backPin.style.left, beforeBackLeft, "the moving card's attached pin follows");
    assert.equal(freePin.style.left, beforeFreeLeft, "a stationary free pin is left untouched");
    assert.equal(frontPin.style.left, beforeFrontLeft, "an unrelated attached pin is left untouched");
    assert.equal(backPin.classList.contains("jn-pin-occluded"), false,
      "moving out from under the front card clears occlusion");
    assert.notEqual(hit.getAttribute("d"), beforePath, "the pin link path follows its moved endpoint");
    assert.equal(resolves, 0, "geometry-only pin links do not resolve appearance again");

    backCard.style.left = originalLeft;
    canvas.refreshGeometry({ geometryOnly: true });
    assert.equal(backPin.style.left, beforeBackLeft, "moving back restores the attached pin position");
    assert.equal(backPin.classList.contains("jn-pin-occluded"), true,
      "moving back under the front card restores occlusion");
    assert.equal(hit.getAttribute("d"), beforePath, "moving back restores the pin link path");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});
