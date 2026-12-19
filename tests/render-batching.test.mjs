import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Element", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("RenderBatchGM0001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
foundry.utils.cleanHTML = html => html;
foundry.applications = {
  api: { DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null } }
};

const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { translateForAutoOrigin } = await import("../scripts/sizing/geometry.mjs");

const SKIN = Object.freeze({
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 1
});
const ATTACHMENT = Object.freeze({
  mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
});

function makeNote(id, body = "Body", extra = {}) {
  return {
    _id: id,
    id,
    name: `jn-note-${id}`,
    system: {
      schemaVersion: 2,
      body,
      revision: 0,
      layout: "plain",
      skin: { ...SKIN },
      attachment: { ...ATTACHMENT },
      links: [],
      authorId: gm.id,
      createdAt: 1,
      updatedAt: 1,
      deleted: null,
      ...extra
    }
  };
}

function manualCard(x, y, { width = 220, minHeight = 120, rotation = 0 } = {}) {
  const rad = rotation * Math.PI / 180;
  return {
    x,
    y,
    rotation,
    sizing: { mode: "manual", width, minHeight },
    autoSizeOrigin: {
      x: x + width / 2 + (minHeight / 2) * Math.sin(rad),
      y: y + minHeight / 2 - (minHeight / 2) * Math.cos(rad)
    },
    anchors: { main: { kind: "main", x: 0.5, y: 0 } }
  };
}

function layoutFor(notes, extra = {}) {
  return {
    cards: Object.fromEntries(notes.map((note, index) => [
      note._id, manualCard(40 + index * 300, 50)
    ])),
    labels: {},
    pins: {},
    pinLinks: {},
    subBoards: {},
    viewport: null,
    ...extra
  };
}

function mount(notes, layout) {
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800
  });
  canvas.pinsEnabled = true;
  if (layout) canvas.update(notes, layout);
  return canvas;
}

function cleanup(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

function installCardMeasurementProbe(measurements) {
  const proto = dom.window.HTMLElement.prototype;
  const savedWidth = Object.getOwnPropertyDescriptor(proto, "offsetWidth");
  const savedHeight = Object.getOwnPropertyDescriptor(proto, "offsetHeight");
  const log = [];
  function readAxis(el, axis) {
    if (!el.classList?.contains("jn-card")) {
      const saved = axis === "w" ? savedWidth : savedHeight;
      return saved?.get ? saved.get.call(el) : 0;
    }
    const cards = [...document.querySelectorAll(".jn-card")];
    log.push({
      type: axis === "w" ? "readWidth" : "readHeight",
      id: el.dataset.id,
      bodies: document.querySelectorAll(".jn-card .jn-note-body").length,
      sized: cards.filter(card => card.style.width && card.style.minHeight).length,
      positioned: cards.filter(card => card.style.left && card.style.top).length
    });
    const entry = measurements.get(el.dataset.id) ?? {};
    const measured = axis === "w" ? entry.w : entry.h;
    if (Number.isFinite(measured)) return measured;
    return axis === "w"
      ? (Number.parseFloat(el.style.width) || 220)
      : (Number.parseFloat(el.style.minHeight) || 120);
  }
  return {
    log,
    install() {
      Object.defineProperty(proto, "offsetWidth", {
        configurable: true,
        get() { return readAxis(this, "w"); }
      });
      Object.defineProperty(proto, "offsetHeight", {
        configurable: true,
        get() { return readAxis(this, "h"); }
      });
    },
    restore() {
      if (savedWidth) Object.defineProperty(proto, "offsetWidth", savedWidth);
      else delete proto.offsetWidth;
      if (savedHeight) Object.defineProperty(proto, "offsetHeight", savedHeight);
      else delete proto.offsetHeight;
    }
  };
}

function near(actual, expected, message, tolerance = 1e-6) {
  assert.ok(Math.abs(actual - expected) <= tolerance,
    `${message}: ${actual} vs ${expected}`);
}

test("bulk card render writes every card before measuring finished boxes and projecting pins", () => {
  const ids = ["BatchNoteA000001", "BatchNoteB000001", "BatchNoteC000001"];
  const notes = ids.map((id, index) => makeNote(id, `# Note ${index + 1}`));
  const heights = new Map([[ids[0], 126], [ids[1], 142], [ids[2], 158]]);
  const layout = layoutFor(notes, {
    cards: Object.fromEntries(ids.map((id, index) => [id, manualCard(20 + index * 260, 30)]))
  });
  const canvas = mount(null, null);
  const measurements = new Map(ids.map(id => [id, { w: 220, h: heights.get(id) }]));
  const probe = installCardMeasurementProbe(measurements);
  const projections = [];
  const originalProjection = canvas.pins.renderCardPins;
  canvas.pins.renderCardPins = function(...args) {
    projections.push({
      sizes: canvas.cardSizes.size,
      bodies: document.querySelectorAll(".jn-card .jn-note-body").length
    });
    return originalProjection.apply(this, args);
  };
  try {
    probe.install();
    canvas.update(notes, layout);

    const firstRead = probe.log[0];
    assert.ok(firstRead, "bulk render still measures finished boxes");
    assert.equal(firstRead.bodies, ids.length,
      "all card bodies must exist before the first box read");
    assert.equal(firstRead.sized, ids.length,
      "all card sizing styles must be written before measurement starts");
    assert.ok(projections.length >= ids.length);
    assert.ok(projections.every(entry => entry.sizes === ids.length),
      "attached pins project only after every finished paper box is cached");

    for (const id of ids) {
      const box = canvas.cardBox(id);
      assert.equal(box.w, 220);
      assert.equal(box.h, heights.get(id));
      const pin = canvas.root.querySelector(`[data-pin-ref="n:${id}:main"]`);
      assert.ok(pin, `main pin exists for ${id}`);
      const origin = layout.cards[id].autoSizeOrigin;
      near(Number.parseFloat(pin.style.left), origin.x, "main pin x follows finished paper");
      near(Number.parseFloat(pin.style.top), origin.y, "main pin y follows finished paper");
    }
  } finally {
    canvas.pins.renderCardPins = originalProjection;
    probe.restore();
    cleanup(canvas);
  }
});

test("bulk sizing measures every dirty card before moving any card", () => {
  const ids = ["GeomBatchA00001", "GeomBatchB00001"];
  const notes = ids.map(id => makeNote(id, "# Geometry"));
  const layout = layoutFor(notes, {
    cards: Object.fromEntries(ids.map((id, index) =>
      [id, manualCard(40 + index * 300, 50, { rotation: 12 })]))
  });
  const canvas = mount(null, null);
  const measurements = new Map(ids.map(id => [id, { w: 220, h: 120 }]));
  const probe = installCardMeasurementProbe(measurements);
  try {
    probe.install();
    canvas.update(notes, layout);
    for (const id of ids) measurements.set(id, { w: 220, h: 200 });
    for (const id of ids) {
      const el = canvas.cardEls.get(id);
      el.style.left = "";
      el.style.top = "";
    }
    probe.log.length = 0;
    for (const id of ids) canvas.sizingDirty.add(id);
    canvas.sizing.applyGeometry();

    const reads = probe.log.filter(entry =>
      entry.type === "readWidth" || entry.type === "readHeight");
    assert.equal(reads.length, ids.length * 2);
    assert.ok(reads.every(entry => entry.positioned === 0),
      "all dirty card box reads must finish before any card is positioned");

    for (const id of ids) {
      const card = layout.cards[id];
      const expected = translateForAutoOrigin({
        origin: card.autoSizeOrigin, w: 220, h: 200, rotation: 12
      });
      const el = canvas.cardEls.get(id);
      near(Number.parseFloat(el.style.left), expected.x, "card left uses measured height");
      near(Number.parseFloat(el.style.top), expected.y, "card top uses measured height");
      assert.equal(canvas.cardBox(id).h, 200);
    }
  } finally {
    probe.restore();
    cleanup(canvas);
  }
});

test("card pin projection replaces only the re-rendered note's pins", () => {
  const first = makeNote("PinBatchNoteA001", "# First");
  const second = makeNote("PinBatchNoteB001", "# Second");
  const notes = [first, second];
  const layout = layoutFor(notes);
  const canvas = mount(notes, layout);
  try {
    const firstRef = `n:${first._id}:main`;
    const secondRef = `n:${second._id}:main`;
    const firstPin = canvas.root.querySelector(`[data-pin-ref="${firstRef}"]`);
    const secondPin = canvas.root.querySelector(`[data-pin-ref="${secondRef}"]`);
    assert.ok(firstPin && secondPin);

    const changedFirst = {
      ...first,
      system: { ...first.system, body: "# First edited", revision: 1 }
    };
    canvas.update([changedFirst, second], layout);
    const replacedFirst = canvas.root.querySelector(`[data-pin-ref="${firstRef}"]`);
    assert.ok(replacedFirst);
    assert.notEqual(replacedFirst, firstPin, "the re-rendered note gets a fresh pin node");
    assert.equal(canvas.root.querySelector(`[data-pin-ref="${secondRef}"]`), secondPin,
      "an unrelated note's pin node is preserved");
    assert.equal(canvas.pinLayer.querySelectorAll(`[data-note-id="${first._id}"][data-anchor-id]`).length, 1);

    delete layout.cards[second._id].anchors;
    canvas.update([changedFirst, second], layout);
    assert.equal(canvas.root.querySelector(`[data-pin-ref="${secondRef}"]`), null,
      "removing anchors removes only that note's projected pins");
    assert.equal(canvas.pinLayer.querySelectorAll(`[data-note-id="${second._id}"][data-anchor-id]`).length, 0);
  } finally {
    cleanup(canvas);
  }
});

test("removed cards release pin tracking and re-added notes project clean pins", () => {
  const note = makeNote("PinTrackNote00001", "# Track");
  const layout = layoutFor([note]);
  const canvas = mount([note], layout);
  try {
    const ref = `n:${note._id}:main`;
    const firstPin = canvas.root.querySelector(`[data-pin-ref="${ref}"]`);
    assert.ok(firstPin);

    canvas.update([], layout);
    assert.equal(canvas.cardEls.has(note._id), false);
    assert.equal(canvas.root.querySelector(`[data-pin-ref="${ref}"]`), null);

    const readded = {
      ...note,
      system: { ...note.system, body: "# Track again", revision: 1 }
    };
    canvas.update([readded], layout);
    const pins = canvas.pinLayer.querySelectorAll(
      `[data-note-id="${note._id}"][data-anchor-id]`
    );
    assert.equal(pins.length, 1, "re-added note projects exactly one main pin");
    assert.notEqual(pins[0], firstPin, "re-added note uses a fresh pin node");
    assert.equal(pins[0].dataset.pinRef, ref);
  } finally {
    cleanup(canvas);
  }
});

test("zoom bursts reuse the measured root rect and invalidate on resize, scroll, host movement and frame expiry", async () => {
  const note = makeNote("ZoomCacheNote0001", "# Zoom");
  const layout = layoutFor([note]);
  const canvas = mount(null, null);
  const wrapper = document.createElement("div");
  canvas.canvasViewport.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0
  });
  let rect = { left: 120, top: 80, width: 1000, height: 600, right: 1120, bottom: 680 };
  let reads = 0;
  canvas.root.getBoundingClientRect = () => {
    reads += 1;
    return { ...rect };
  };
  const worldUnder = (view, bounds, clientX, clientY) => ({
    x: (clientX - bounds.left - view.x) / view.k,
    y: (clientY - bounds.top - view.y) / view.k
  });
  const assertApplied = () => {
    assert.equal(canvas.world.style.transform,
      `translate(${canvas.view.x}px, ${canvas.view.y}px) scale(${canvas.view.k})`,
      "public zoom state and transform update synchronously");
  };
  try {
    canvas.update([note], layout);
    canvas.setView({ x: 10, y: 20, k: 0.5 });
    reads = 0;

    canvas.viewport.zoomAt(300, 250, 0.8);
    assert.equal(reads, 1, "the first zoom reads the root rectangle once");
    assertApplied();
    const afterFirst = { ...canvas.view };
    near(afterFirst.x, -92, "first zoom anchor x");
    near(afterFirst.y, -70, "first zoom anchor y");
    near(afterFirst.k, 0.8, "first zoom scale");

    canvas.viewport.zoomAt(420, 310, 0.65);
    assert.equal(reads, 1, "a rapid zoom burst reuses the cached root rectangle");
    assertApplied();
    const afterSecond = { ...canvas.view };
    const firstAnchor = worldUnder(afterFirst, rect, 420, 310);
    const secondAnchor = worldUnder(afterSecond, rect, 420, 310);
    near(secondAnchor.x, firstAnchor.x, "cached zoom anchor x");
    near(secondAnchor.y, firstAnchor.y, "cached zoom anchor y");

    rect = { ...rect, left: 200, top: 140, right: 1200, bottom: 740 };
    canvas.root.style.left = "80px";
    const beforeStyleMove = { ...canvas.view };
    reads = 0;
    canvas.viewport.zoomAt(400, 300, 0.5);
    assert.equal(reads, 1, "root style movement refreshes the cached rectangle");
    assertApplied();
    near(worldUnder(canvas.view, rect, 400, 300).x,
      worldUnder(beforeStyleMove, rect, 400, 300).x, "host move anchor x");
    near(worldUnder(canvas.view, rect, 400, 300).y,
      worldUnder(beforeStyleMove, rect, 400, 300).y, "host move anchor y");

    document.body.append(wrapper);
    wrapper.append(canvas.root);
    rect = { ...rect, left: 150, top: 100, right: 1150, bottom: 700 };
    wrapper.style.left = "40px";
    const beforeAncestorMove = { ...canvas.view };
    reads = 0;
    canvas.viewport.zoomAt(380, 280, 0.45);
    assert.equal(reads, 1, "ancestor movement refreshes the cached rectangle");
    near(worldUnder(canvas.view, rect, 380, 280).x,
      worldUnder(beforeAncestorMove, rect, 380, 280).x, "ancestor move anchor x");
    near(worldUnder(canvas.view, rect, 380, 280).y,
      worldUnder(beforeAncestorMove, rect, 380, 280).y, "ancestor move anchor y");

    rect = { left: 40, top: 30, width: 900, height: 520, right: 940, bottom: 550 };
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    const beforeResize = { ...canvas.view };
    reads = 0;
    canvas.viewport.zoomAt(300, 200, 0.4);
    assert.equal(reads, 1, "window resize refreshes the cached rectangle");
    near(worldUnder(canvas.view, rect, 300, 200).x,
      worldUnder(beforeResize, rect, 300, 200).x, "resize anchor x");
    near(worldUnder(canvas.view, rect, 300, 200).y,
      worldUnder(beforeResize, rect, 300, 200).y, "resize anchor y");

    rect = { left: 70, top: 60, width: 900, height: 520, right: 970, bottom: 580 };
    dom.window.document.dispatchEvent(new dom.window.Event("scroll"));
    const beforeScroll = { ...canvas.view };
    reads = 0;
    canvas.viewport.zoomAt(320, 240, 0.35);
    assert.equal(reads, 1, "document scroll refreshes the cached rectangle");
    near(worldUnder(canvas.view, rect, 320, 240).x,
      worldUnder(beforeScroll, rect, 320, 240).x, "scroll anchor x");
    near(worldUnder(canvas.view, rect, 320, 240).y,
      worldUnder(beforeScroll, rect, 320, 240).y, "scroll anchor y");

    rect = { ...rect, left: 90, top: 75, right: 990, bottom: 595 };
    canvas.root.getBoundingClientRect = () => {
      reads += 1;
      return { ...rect };
    };
    const beforeReplacement = { ...canvas.view };
    reads = 0;
    canvas.viewport.zoomAt(350, 260, 0.5);
    assert.equal(reads, 1, "replacing the host measurement function refreshes the rectangle");
    near(worldUnder(canvas.view, rect, 350, 260).x,
      worldUnder(beforeReplacement, rect, 350, 260).x, "replacement anchor x");
    near(worldUnder(canvas.view, rect, 350, 260).y,
      worldUnder(beforeReplacement, rect, 350, 260).y, "replacement anchor y");

    // One animation frame expires the cache even when the rect changes with no style, class,
    // resize or scroll signal at all.
    rect = { ...rect, left: 60, top: 40, right: 960, bottom: 580 };
    await new Promise(resolve => dom.window.requestAnimationFrame(() => resolve()));
    const beforeFrameExpiry = { ...canvas.view };
    reads = 0;
    canvas.viewport.zoomAt(330, 220, 0.55);
    assert.equal(reads, 1, "frame expiry refreshes the rectangle without host signals");
    near(worldUnder(canvas.view, rect, 330, 220).x,
      worldUnder(beforeFrameExpiry, rect, 330, 220).x, "frame expiry anchor x");
    near(worldUnder(canvas.view, rect, 330, 220).y,
      worldUnder(beforeFrameExpiry, rect, 330, 220).y, "frame expiry anchor y");
  } finally {
    cleanup(canvas);
    wrapper.remove();
  }
});

test("zoom still returns the measured rect when frame expiry is unavailable or synchronous", () => {
  const win = dom.window;
  const originalRaf = win.requestAnimationFrame;
  const originalCancel = win.cancelAnimationFrame;
  const note = makeNote("ZoomFallbackNote001", "# Zoom fallback");
  const layout = layoutFor([note]);
  const canvas = mount(null, null);
  canvas.canvasViewport.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0
  });
  const rect = { left: 120, top: 80, width: 1000, height: 600, right: 1120, bottom: 680 };
  canvas.root.getBoundingClientRect = () => ({ ...rect });
  try {
    canvas.update([note], layout);
    canvas.setView({ x: 10, y: 20, k: 0.5 });

    win.requestAnimationFrame = undefined;
    win.cancelAnimationFrame = undefined;
    canvas.viewport.zoomAt(300, 250, 0.8);
    assert.equal(canvas.view.k, 0.8);
    near(canvas.view.x, -92, "missing-rAF zoom anchor x");
    near(canvas.view.y, -70, "missing-rAF zoom anchor y");

    win.requestAnimationFrame = callback => {
      callback(0);
      return 1;
    };
    win.cancelAnimationFrame = () => {};
    canvas.viewport.zoomAt(420, 310, 0.65);
    assert.equal(canvas.view.k, 0.65);
    near(canvas.view.x, -18.5, "synchronous-rAF zoom anchor x");
    near(canvas.view.y, -13.75, "synchronous-rAF zoom anchor y");
  } finally {
    win.requestAnimationFrame = originalRaf;
    win.cancelAnimationFrame = originalCancel;
    cleanup(canvas);
  }
});

test("canvas teardown removes viewport listeners and cancels pending zoom expiry across re-mounts", () => {
  const win = dom.window;
  const doc = win.document;
  const listenerIds = new WeakMap();
  let nextListenerId = 1;
  const listenerKey = listener => {
    if (listener && (typeof listener === "object" || typeof listener === "function")) {
      if (!listenerIds.has(listener)) listenerIds.set(listener, nextListenerId++);
      return `l${listenerIds.get(listener)}`;
    }
    return String(listener);
  };
  const active = new Map();
  const summarizeActive = () => {
    const groups = new Map();
    for (const [key, count] of active) {
      const group = key.split("|").slice(0, 3).join("|");
      groups.set(group, (groups.get(group) ?? 0) + count);
    }
    return JSON.stringify([...groups.entries()].sort());
  };
  const track = (targetName, delta) => (type, listener, options) => {
    const capture = typeof options === "boolean" ? options : !!options?.capture;
    const key = `${targetName}|${type}|${capture}|${listenerKey(listener)}`;
    const next = (active.get(key) ?? 0) + delta;
    if (next <= 0) active.delete(key);
    else active.set(key, next);
  };
  const saved = [];
  for (const [name, target] of [["window", win], ["document", doc]]) {
    for (const method of ["addEventListener", "removeEventListener"]) {
      const original = target[method];
      saved.push({ target, method, original });
      const record = track(name, method === "addEventListener" ? 1 : -1);
      target[method] = function(...args) {
        record(...args);
        return original.apply(this, args);
      };
    }
  }
  const originalRaf = win.requestAnimationFrame;
  const originalCancel = win.cancelAnimationFrame;
  let pendingFrameId = 0;
  const frames = new Map();
  const cancelled = [];
  win.requestAnimationFrame = callback => {
    const id = ++pendingFrameId;
    frames.set(id, callback);
    return id;
  };
  win.cancelAnimationFrame = id => {
    cancelled.push(id);
    frames.delete(id);
  };
  try {
    let liveCounts = null;
    for (let round = 0; round < 2; round += 1) {
      const canvas = new JournalCanvas({ onSelectNote() {} });
      document.body.append(canvas.root);
      canvas.root.getBoundingClientRect = () => ({
        left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600
      });
      canvas.canvasViewport.getBoundingClientRect = () => ({
        left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0
      });
      canvas.setView({ x: 0, y: 0, k: 0.5 });
      canvas.viewport.zoomAt(120, 140, 0.7);
      const scheduled = [...frames.keys()];
      assert.ok(scheduled.length >= 1, "zoom scheduled a frame-bounded cache expiry");
      const counts = summarizeActive();
      if (round === 0) liveCounts = counts;
      else assert.equal(counts, liveCounts, "re-mount registers no duplicate global listeners");
      canvas.disconnectGeometry();
      canvas.root.remove();
      assert.ok(scheduled.some(id => cancelled.includes(id)),
        "teardown cancels the pending zoom expiry callback");
      assert.equal(active.size, 0, "teardown removes every window/document listener");
    }
  } finally {
    for (const { target, method, original } of saved) target[method] = original;
    win.requestAnimationFrame = originalRaf;
    win.cancelAnimationFrame = originalCancel;
  }
});
