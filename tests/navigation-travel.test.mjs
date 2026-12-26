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
const gm = makeUser("TravelGM0000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env, { boards: {} });
foundry.utils.cleanHTML = html => html;
foundry.applications = {
  api: { DialogV2: { confirm: async () => true, wait: async () => null } }
};

const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const {
  MIN_ZOOM, MAX_ZOOM, FIT_MAX_ZOOM, nativeZoomLimit, computeFitBoundsTarget
} = await import("../scripts/app/canvas/viewport.mjs");
const { BOARD_FIT_MARGIN } = await import("../scripts/app/canvas/desk-camera.mjs");
const {
  easeCamera, planCameraTravel, viewToCameraPose, cameraPoseToView, cameraPoseAt,
  CAMERA_TRAVEL_MIN_MS, CAMERA_TRAVEL_MAX_MS
} = await import("../scripts/app/canvas/camera-travel.mjs");
const { renderBackground } = await import("../scripts/appearance/render/background.mjs");

const SKIN = Object.freeze({
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
});

function makeNote(id, body = "Body") {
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
      attachment: {
        mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
      },
      links: [],
      authorId: gm.id,
      createdAt: 1,
      updatedAt: 1
    }
  };
}

function board(x, y, width = 1200, height = 900, name = "Board") {
  return { x, y, width, height, name, createdBy: gm.id };
}

function baseLayout(subBoards = {}, extra = {}) {
  return { cards: {}, labels: {}, pins: {}, pinLinks: {}, subBoards, viewport: null, ...extra };
}

function manualCard(x, y, boardId, { width = 200, height = 100, rotation = 0 } = {}) {
  const rad = rotation * Math.PI / 180;
  return {
    x,
    y,
    ...(boardId === undefined ? {} : { boardId }),
    rotation,
    sizing: { mode: "manual", width, minHeight: height },
    autoSizeOrigin: {
      x: x + width / 2 + (height / 2) * Math.sin(rad),
      y: y + height / 2 - (height / 2) * Math.cos(rad)
    },
    anchors: { main: { kind: "main", x: 0.5, y: 0 } }
  };
}

function near(actual, expected, label = "", tolerance = 1e-6) {
  assert.ok(Math.abs(actual - expected) <= tolerance,
    `${label || "value"}: ${actual} vs ${expected}`);
}

function assertViewNear(actual, expected, label = "view", tolerance = 1e-6) {
  near(actual.x, expected.x, `${label}.x`, tolerance);
  near(actual.y, expected.y, `${label}.y`, tolerance);
  near(actual.k, expected.k, `${label}.k`, tolerance);
}

function refCubicBezier(x1, y1, x2, y2) {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const sx = t => ((ax * t + bx) * t + cx) * t;
  const sy = t => ((ay * t + by) * t + cy) * t;
  const dx = t => (3 * ax * t + 2 * bx) * t + cx;
  return x => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 6; i++) {
      const d = dx(t);
      if (Math.abs(d) < 1e-5) break;
      t -= (sx(t) - x) / d;
    }
    t = Math.min(1, Math.max(0, t));
    return sy(t);
  };
}

function installClock({ reducedMotion = false } = {}) {
  const win = dom.window;
  const original = {
    raf: win.requestAnimationFrame,
    cancel: win.cancelAnimationFrame,
    matchMedia: win.matchMedia,
    nowDescriptor: Object.getOwnPropertyDescriptor(win.performance, "now")
  };
  let now = 0;
  let sequence = 1;
  const frames = new Map();
  const listeners = new Set();
  let matches = !!reducedMotion;
  const query = {
    media: "(prefers-reduced-motion: reduce)",
    get matches() { return matches; },
    addEventListener(type, callback) { if (type === "change") listeners.add(callback); },
    removeEventListener(type, callback) { if (type === "change") listeners.delete(callback); },
    addListener(callback) { listeners.add(callback); },
    removeListener(callback) { listeners.delete(callback); }
  };
  win.requestAnimationFrame = callback => {
    const id = sequence++;
    frames.set(id, callback);
    return id;
  };
  win.cancelAnimationFrame = id => { frames.delete(id); };
  Object.defineProperty(win.performance, "now", { value: () => now, configurable: true });
  win.matchMedia = () => query;
  return {
    now: () => now,
    pending: () => frames.size,
    peek: () => frames.values().next().value ?? null,
    tick(ms) {
      now += ms;
      const callbacks = [...frames.values()];
      frames.clear();
      for (const callback of callbacks) callback(now);
    },
    runStale(callback, at = now + 16) {
      if (typeof callback === "function") callback(at);
    },
    setReducedMotion(value) {
      matches = !!value;
      for (const callback of [...listeners]) callback({ matches });
    },
    restore() {
      win.requestAnimationFrame = original.raf;
      win.cancelAnimationFrame = original.cancel;
      if (original.matchMedia === undefined) delete win.matchMedia;
      else win.matchMedia = original.matchMedia;
      if (original.nowDescriptor) {
        Object.defineProperty(win.performance, "now", original.nowDescriptor);
      } else {
        delete win.performance.now;
      }
    }
  };
}

function mount({
  notes = [], layout = baseLayout(), rect = { width: 1000, height: 600 }, callbacks = {},
  reducedMotion = false
} = {}) {
  const clock = installClock({ reducedMotion });
  const canvas = new JournalCanvas({ onSelectNote() {}, ...callbacks });
  const viewport = { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  const setViewport = next => {
    const width = next.width ?? viewport.width;
    const height = next.height ?? viewport.height;
    const left = next.left ?? viewport.left;
    const top = next.top ?? viewport.top;
    Object.assign(viewport, {
      left, top, width, height, right: left + width, bottom: top + height
    });
  };
  setViewport(rect);
  canvas.root.getBoundingClientRect = () => ({ ...viewport, x: viewport.left, y: viewport.top });
  let clientWidthReads = 0;
  let clientHeightReads = 0;
  Object.defineProperty(canvas.root, "clientWidth", {
    get() { clientWidthReads += 1; return viewport.width; }, configurable: true
  });
  Object.defineProperty(canvas.root, "clientHeight", {
    get() { clientHeightReads += 1; return viewport.height; }, configurable: true
  });
  document.body.append(canvas.root);
  canvas.update(notes, layout);
  const cleanup = () => {
    clock.restore();
    canvas.disconnectGeometry();
    canvas.root.remove();
  };
  return {
    canvas, clock, layout, notes, setViewport, cleanup,
    reads: {
      get clientWidth() { return clientWidthReads; },
      get clientHeight() { return clientHeightReads; },
      reset() { clientWidthReads = 0; clientHeightReads = 0; }
    }
  };
}

function withDPR(value, fn) {
  const original = window.devicePixelRatio;
  Object.defineProperty(window, "devicePixelRatio", { value, configurable: true });
  try { return fn(); } finally {
    Object.defineProperty(window, "devicePixelRatio", { value: original, configurable: true });
  }
}

test("navigateBoard/navigateDesk validate targets and land exactly on synchronous fit targets", () => {
  const layout = baseLayout({
    a: board(0, 0, 1200, 900, "A"),
    b: board(3000, 100, 1200, 900, "B"),
    wide: board(-200, 200, 8192, 8192, "Wide")
  });
  const changes = [];
  const env = mount({
    layout, rect: { width: 1000, height: 400 },
    callbacks: { onViewChange: view => changes.push(view) }
  });
  const { canvas, clock } = env;
  try {
    clock.tick(0);
    assert.equal(canvas.navigateBoard("missing"), false);
    assert.equal(canvas.navigateBoard(""), false);
    assert.equal(canvas.navigateBoard(null), false);

    assert.equal(canvas.fitBoard("b"), true);
    const boardTarget = { ...canvas.view };
    assert.equal(canvas.fitDesk(), true);
    const deskTarget = { ...canvas.view };
    assert.equal(canvas.fitBoard("wide"), true);
    const wideTarget = { ...canvas.view };
    assert.ok(wideTarget.k < MIN_ZOOM, "wide board fit uses below-floor overview");

    canvas.setView({ x: 0, y: 0, k: 0.5 });
    clock.tick(0);
    changes.length = 0;
    assert.equal(canvas.navigateBoard("b"), true);
    assert.equal(clock.pending(), 1, "a normal navigation schedules one animation frame");
    clock.tick(1000);
    assertViewNear(canvas.view, boardTarget, "board landing", 1e-9);
    assert.deepEqual(canvas.view, boardTarget, "exact final target is assigned");
    assert.deepEqual(changes, [boardTarget], "only the final pose is sent to local camera memory");

    canvas.setView({ x: 0, y: 0, k: 0.5 });
    clock.tick(0);
    changes.length = 0;
    assert.equal(canvas.navigateBoard("wide"), true);
    clock.tick(1000);
    assertViewNear(canvas.view, wideTarget, "wide board landing", 1e-9);
    assert.ok(canvas.view.k < MIN_ZOOM);
    const marginLeft = canvas.view.x + (-200) * canvas.view.k;
    const marginTop = canvas.view.y + 200 * canvas.view.k;
    const marginRight = canvas.view.x + (-200 + 8192) * canvas.view.k;
    const marginBottom = canvas.view.y + (200 + 8192) * canvas.view.k;
    assert.ok(marginLeft >= BOARD_FIT_MARGIN - 1e-6);
    assert.ok(marginTop >= BOARD_FIT_MARGIN - 1e-6);
    assert.ok(marginRight <= 1000 - BOARD_FIT_MARGIN + 1e-6);
    assert.ok(marginBottom <= 400 - BOARD_FIT_MARGIN + 1e-6);

    canvas.setView({ x: 10, y: 20, k: 0.75 });
    clock.tick(0);
    changes.length = 0;
    assert.equal(canvas.navigateDesk(), true);
    clock.tick(1000);
    assertViewNear(canvas.view, deskTarget, "desk landing", 1e-9);
    assert.deepEqual(canvas.view, deskTarget);
    assert.deepEqual(changes, [deskTarget]);

    const empty = mount({ layout: baseLayout() });
    try {
      assert.equal(empty.canvas.navigateDesk(), false, "an empty desk has no desk target");
      assert.equal(empty.canvas.navigateBoard("missing"), false);
      assert.equal(empty.canvas.fitDesk(), false);
    } finally { empty.cleanup(); }
  } finally {
    env.cleanup();
  }
});

test("navigation respects the per-DPR native maximum and CSS-scaled local viewport pixels", () => {
  withDPR(2, () => {
    const layout = baseLayout({ default: board(0, 0, 1200, 900, "Default") });
    const env = mount({ layout, rect: { width: 4000, height: 3000 } });
    try {
      assert.equal(env.canvas.fitBoard("default"), true);
      const target = { ...env.canvas.view };
      near(target.k, nativeZoomLimit(2), "fit target at DPR 2");
      env.canvas.setView({ x: 0, y: 0, k: 0.1 });
      const changes = [];
      env.canvas.callbacks.onViewChange = view => changes.push(view);
      assert.equal(env.canvas.navigateBoard("default"), true);
      env.clock.tick(1000);
      assert.deepEqual(env.canvas.view, target);
      assert.deepEqual(changes, [target]);
    } finally { env.cleanup(); }
  });

  const layout = baseLayout({ a: board(0, 0, 1200, 900, "Scaled") });
  const env = mount({ layout, rect: { width: 1000, height: 600 } });
  try {
    const local = { width: 1000, height: 600 };
    const scale = 1.5;
    const scaledRect = () => new dom.window.DOMRect(
      40, 20, local.width * scale, local.height * scale
    );
    env.canvas.canvasViewport.getBoundingClientRect = scaledRect;
    env.canvas.root.getBoundingClientRect = scaledRect;
    Object.defineProperties(env.canvas.root, {
      clientWidth: { value: local.width, configurable: true },
      clientHeight: { value: local.height, configurable: true }
    });
    assert.equal(env.canvas.fitBoard("a"), true);
    const target = { ...env.canvas.view };
    env.canvas.setView({ x: 50, y: 40, k: 0.5 });
    assert.equal(env.canvas.navigateBoard("a"), true);
    env.clock.tick(1000);
    assertViewNear(env.canvas.view, target, "scaled local-pixel landing", 1e-9);
  } finally { env.cleanup(); }
});

test("elapsed frames follow the reference easing, duration, lateral dip and exact landing", () => {
  const layout = baseLayout({
    a: board(0, 0, 1200, 900, "A"),
    b: board(4800, 0, 1200, 900, "B")
  });
  const changes = [];
  const env = mount({ layout, callbacks: { onViewChange: view => changes.push(view) } });
  const { canvas, clock } = env;
  try {
    assert.equal(canvas.fitBoard("b"), true);
    const target = { ...canvas.view };
    assert.equal(canvas.fitBoard("a"), true);
    const start = { ...canvas.view };
    changes.length = 0;
    const size = { width: 1000, height: 600 };
    const from = viewToCameraPose(start, size);
    const to = viewToCameraPose(target, size);
    const minScale = Math.min(from.scale, to.scale);
    const lateralPx = Math.abs(to.cx - from.cx) * minScale;
    const panPx = Math.hypot((to.cx - from.cx) * minScale, (to.cy - from.cy) * minScale);
    const zoomSpan = Math.abs(Math.log(to.scale / from.scale));
    const expectedDuration = Math.round(Math.max(320, Math.min(600,
      330 + panPx * 0.16 + zoomSpan * 70)));
    const expectedDip = lateralPx > 1000 * 0.36
      ? Math.min(0.10, (lateralPx / 1000 - 0.36) * 0.22) : 0;
    const plan = planCameraTravel(from, to, 1000);
    assert.equal(plan.duration, expectedDuration);
    assert.ok(plan.duration >= CAMERA_TRAVEL_MIN_MS && plan.duration <= CAMERA_TRAVEL_MAX_MS);
    assert.ok(expectedDip > 0 && expectedDip <= 0.10, "long lateral trip exercises the capped dip");
    near(plan.dip, expectedDip, "dip", 1e-12);
    const refEase = refCubicBezier(.15, 0, .1, 1);
    for (const sample of [0.1, 0.5, 0.85]) {
      near(easeCamera(sample), refEase(sample), `ease ${sample}`, 1e-12);
    }
    assert.equal(canvas.navigateBoard("b"), true);
    assert.equal(clock.pending(), 1);
    for (const elapsed of [50, 120, 260]) {
      clock.tick(elapsed);
      const t = Math.min(1, clock.now() / expectedDuration);
      const e = refEase(t);
      let scale = from.scale + (to.scale - from.scale) * e;
      if (expectedDip > 0) scale *= 1 - expectedDip * Math.sin(Math.PI * e);
      const expectedPose = {
        cx: from.cx + (to.cx - from.cx) * e,
        cy: from.cy + (to.cy - from.cy) * e,
        scale
      };
      const expectedView = cameraPoseToView(expectedPose, size);
      assertViewNear(canvas.view, expectedView, `frame at ${clock.now()}ms`, 1e-6);
      const world = canvas.viewport.toWorld(500, 300);
      near(world.x, expectedPose.cx, "viewport centre keeps world centre x", 1e-6);
      near(world.y, expectedPose.cy, "viewport centre keeps world centre y", 1e-6);
      assert.equal(changes.length, 0, "no local camera write during transient frames");
      assert.equal(clock.pending(), 1);
    }
    const remaining = expectedDuration - clock.now();
    if (remaining > 0) clock.tick(remaining);
    assert.deepEqual(canvas.view, target);
    assert.equal(clock.pending(), 0);
    assert.deepEqual(changes, [target]);
  } finally { env.cleanup(); }
});

test("rapid redirect retargets from the displayed pose and ignores the stale callback", () => {
  const layout = baseLayout({
    a: board(0, 0, 1200, 900, "A"),
    b: board(4000, 0, 1200, 900, "B"),
    c: board(0, 3000, 1200, 900, "C")
  });
  const changes = [];
  const env = mount({ layout, callbacks: { onViewChange: view => changes.push(view) } });
  const { canvas, clock } = env;
  try {
    assert.equal(canvas.fitBoard("c"), true);
    const targetC = { ...canvas.view };
    assert.equal(canvas.fitBoard("a"), true);
    changes.length = 0;
    assert.equal(canvas.navigateBoard("b"), true);
    clock.tick(100);
    const displayed = { ...canvas.view };
    const stale = clock.peek();
    assert.ok(stale, "old travel frame is pending");
    assert.equal(canvas.navigateBoard("c"), true);
    assert.deepEqual(canvas.view, displayed, "redirect does not jump before the next frame");
    assert.equal(clock.pending(), 1, "old frame is cancelled and new frame is scheduled");
    assert.deepEqual(changes, [displayed], "interrupted displayed pose is recorded once");
    clock.runStale(stale, 500);
    assert.deepEqual(canvas.view, displayed, "stale callback cannot move the retargeted camera");
    clock.tick(50);
    const from = viewToCameraPose(displayed, { width: 1000, height: 600 });
    const to = viewToCameraPose(targetC, { width: 1000, height: 600 });
    const plan = planCameraTravel(from, to, 1000);
    const expectedPose = cameraPoseAt(plan, 50);
    const expectedView = cameraPoseToView(expectedPose, { width: 1000, height: 600 });
    assertViewNear(canvas.view, expectedView, "retarget frame starts from displayed pose", 1e-6);
    clock.tick(1000);
    assert.deepEqual(canvas.view, targetC);
    assert.deepEqual(changes.at(-1), targetC);
    assert.ok(changes.length <= 2, "only interrupted displayed and final poses are written");
  } finally { env.cleanup(); }
});

test("wheel, pointer, editing and other commands take over immediately without stale callbacks", () => {
  const note = makeNote("TravelNote01");
  const layout = baseLayout({
    a: board(0, 0, 1200, 900, "A"),
    b: board(4000, 0, 1200, 900, "B")
  }, {
    cards: { [note._id]: manualCard(100, 100, "a") }
  });
  const changes = [];
  const env = mount({ notes: [note], layout, callbacks: { onViewChange: view => changes.push(view) } });
  const { canvas, clock } = env;
  try {
    assert.equal(canvas.fitBoard("a"), true);
    const home = { ...canvas.view };
    const startTravel = () => {
      canvas.setView(home);
      changes.length = 0;
      assert.equal(canvas.navigateBoard("b"), true);
      clock.tick(100);
      return { displayed: { ...canvas.view }, stale: clock.peek() };
    };

    // Plain wheel zoom takes over immediately.
    let state = startTravel();
    const wheel = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperties(wheel, {
      deltaY: { value: -120 }, deltaMode: { value: 0 }, clientX: { value: 500 },
      clientY: { value: 300 }, ctrlKey: { value: false }, altKey: { value: false }
    });
    canvas.root.dispatchEvent(wheel);
    const afterWheel = { ...canvas.view };
    assert.notDeepEqual(afterWheel, state.displayed, "wheel changes the camera right away");
    clock.runStale(state.stale, 700);
    assert.deepEqual(canvas.view, afterWheel, "stale travel callback cannot override wheel");

    // Pointer interaction cancels and records the displayed pose.
    state = startTravel();
    const pointer = new dom.window.MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, button: 0, clientX: 300, clientY: 200
    });
    Object.defineProperties(pointer, { pointerId: { value: 7 }, isPrimary: { value: true } });
    canvas.root.dispatchEvent(pointer);
    clock.runStale(state.stale, 800);
    assert.deepEqual(canvas.view, state.displayed, "pointer takeover leaves the displayed pose");
    assert.deepEqual(changes.at(-1), state.displayed);

    // Editing takes over and leaves notes/layout untouched.
    state = startTravel();
    const beforeNotes = structuredClone(canvas.notes);
    const beforeLayout = structuredClone(canvas.layout);
    canvas.setEditingNote(note._id);
    clock.runStale(state.stale, 900);
    assert.deepEqual(canvas.view, state.displayed);
    assert.deepEqual(canvas.notes, beforeNotes);
    assert.deepEqual(canvas.layout, beforeLayout);
    assert.equal(canvas.editingNoteId, note._id);
    canvas.setEditingNote(null);

    // Search/focus retargets the active travel and animates to its own destination.
    state = startTravel();
    const beforeFocus = { ...canvas.view };
    canvas.focusNote(note._id);
    assert.deepEqual(canvas.getSelectedNoteIds(), [note._id],
      "focusNote selects the note immediately");
    assert.equal(canvas.cameraTravel.isActive(), true,
      "focusNote animates with the existing camera travel");
    assert.deepEqual(canvas.view, beforeFocus,
      "focusNote does not jump the camera synchronously");
    clock.tick(1000);
    const focused = { ...canvas.view };
    const box = canvas._cardBox(note._id);
    near(focused.k, 1, "focus zooms below 100% up to 100%");
    near(focused.x, 500 - (box.x + box.w / 2) * focused.k, "focus x");
    near(focused.y, 300 - (box.y + box.h / 2) * focused.k, "focus y");
    clock.runStale(state.stale, 1000);
    assert.deepEqual(canvas.view, focused);
    assert.deepEqual(changes.at(-1), focused);
    assert.deepEqual(canvas.getSelectedNoteIds(), [note._id]);

    // Direct fit command is synchronous and cancels an active travel.
    state = startTravel();
    canvas.fitBoard("b");
    const fittedB = { ...canvas.view };
    clock.runStale(state.stale, 1100);
    assert.deepEqual(canvas.view, fittedB);
  } finally { env.cleanup(); }
});

test("focusNote raises below-100% zoom to 100%, keeps higher zoom, and zooms out only to fit", () => {
  const small = makeNote("FocusSmallNote1");
  const large = makeNote("FocusLargeNote1");
  const layout = baseLayout({
    default: board(0, 0, 1200, 900, "Default")
  }, {
    cards: {
      [small._id]: manualCard(100, 50, "default", { width: 220, height: 120 }),
      [large._id]: manualCard(100, 50, "default", { width: 1400, height: 900 })
    }
  });
  const env = mount({ notes: [small, large], layout, rect: { width: 1000, height: 600 } });
  const { canvas, clock } = env;
  try {
    canvas.setView({ x: 0, y: 0, k: 0.5 });
    canvas.focusNote(small._id);
    assert.equal(canvas.cameraTravel.isActive(), true);
    clock.tick(1000);
    assertViewNear(canvas.view, { x: 290, y: 190, k: 1 },
      "below 100% zooms up to 100% while centering");

    canvas.setView({ x: 0, y: 0, k: 1 });
    canvas.focusNote(small._id);
    clock.tick(1000);
    assertViewNear(canvas.view, { x: 290, y: 190, k: 1 },
      "100% zoom is kept while centering");

    const fitK = 600 / 900;
    const fittedLarge = {
      x: 500 - (100 + 700) * fitK,
      y: 300 - (50 + 450) * fitK,
      k: fitK
    };
    canvas.setView({ x: 0, y: 0, k: 1 });
    canvas.focusNote(large._id);
    clock.tick(1000);
    assertViewNear(canvas.view, fittedLarge,
      "an oversized note zooms out just enough to fit");

    canvas.setView({ x: 0, y: 0, k: 0.3 });
    canvas.focusNote(large._id);
    clock.tick(1000);
    assertViewNear(canvas.view, fittedLarge,
      "an oversized note also fits when starting below 100%");
  } finally { env.cleanup(); }

  withDPR(0.5, () => {
    const note = makeNote("FocusHighZoom01");
    const layout = baseLayout({
      default: board(0, 0, 1200, 900, "Default")
    }, {
      cards: { [note._id]: manualCard(100, 50, "default", { width: 220, height: 120 }) }
    });
    const high = mount({ notes: [note], layout, rect: { width: 1000, height: 600 } });
    try {
      high.canvas.setView({ x: 0, y: 0, k: 1.5 });
      high.canvas.focusNote(note._id);
      high.clock.tick(1000);
      assertViewNear(high.canvas.view, {
        x: 500 - (100 + 110) * 1.5,
        y: 300 - (50 + 60) * 1.5,
        k: 1.5
      }, "zoom above 100% is kept when the note fits");
    } finally { high.cleanup(); }
  });
});

test("reduced motion applies the exact target immediately and still notifies once", () => {
  const layout = baseLayout({
    a: board(0, 0, 1200, 900, "A"),
    b: board(4000, 0, 1200, 900, "B")
  });
  const changes = [];
  const env = mount({
    layout, reducedMotion: true,
    callbacks: { onViewChange: view => changes.push(view) }
  });
  const { canvas, clock } = env;
  try {
    assert.equal(canvas.fitBoard("b"), true);
    const target = { ...canvas.view };
    assert.equal(canvas.fitBoard("a"), true);
    changes.length = 0;
    assert.equal(canvas.navigateBoard("b"), true);
    assert.equal(clock.pending(), 0, "reduced motion schedules no animation frame");
    assert.deepEqual(canvas.view, target);
    assert.deepEqual(changes, [target]);
  } finally { env.cleanup(); }

  const mid = mount({ layout });
  try {
    assert.equal(mid.canvas.fitBoard("b"), true);
    const target = { ...mid.canvas.view };
    assert.equal(mid.canvas.fitBoard("a"), true);
    const changes2 = [];
    mid.canvas.callbacks.onViewChange = view => changes2.push(view);
    assert.equal(mid.canvas.navigateBoard("b"), true);
    mid.clock.tick(100);
    assert.notDeepEqual(mid.canvas.view, target);
    mid.clock.setReducedMotion(true);
    assert.deepEqual(mid.canvas.view, target, "reduced-motion change finishes immediately");
    assert.equal(mid.clock.pending(), 0);
    assert.deepEqual(changes2.at(-1), target);
  } finally { mid.cleanup(); }
});

test("resize cancels travel and leaves the displayed pose without stale callbacks", () => {
  const layout = baseLayout({
    a: board(0, 0, 1200, 900, "A"),
    b: board(4000, 0, 1200, 900, "B")
  });
  const changes = [];
  const env = mount({ layout, callbacks: { onViewChange: view => changes.push(view) } });
  const { canvas, clock } = env;
  try {
    assert.equal(canvas.fitBoard("a"), true);
    const home = { ...canvas.view };
    canvas.setView(home);
    changes.length = 0;
    assert.equal(canvas.navigateBoard("b"), true);
    clock.tick(100);
    const displayed = { ...canvas.view };
    const stale = clock.peek();
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    assert.deepEqual(canvas.view, displayed);
    assert.deepEqual(changes, [displayed]);
    clock.runStale(stale, 900);
    assert.deepEqual(canvas.view, displayed);
    assert.equal(clock.pending(), 0);

    // Root resize invalidation takes the same path.
    canvas.setView(home);
    changes.length = 0;
    assert.equal(canvas.navigateBoard("b"), true);
    clock.tick(90);
    const displayed2 = { ...canvas.view };
    const stale2 = clock.peek();
    canvas.root.dispatchEvent(new dom.window.Event("resize"));
    clock.runStale(stale2, 1200);
    assert.deepEqual(canvas.view, displayed2);
    assert.deepEqual(changes, [displayed2]);
  } finally { env.cleanup(); }
});

test("target board move/delete cancels while unrelated note and board changes continue", () => {
  const noteA = makeNote("TravelNoteA01");
  const noteB = makeNote("TravelNoteB01");
  const layout = baseLayout({
    a: board(0, 0, 1200, 900, "A"),
    b: board(4000, 0, 1200, 900, "B"),
    other: board(0, 3000, 1200, 900, "Other")
  }, {
    cards: {
      [noteA._id]: manualCard(100, 100, "a"),
      [noteB._id]: manualCard(100, 100, "b")
    }
  });
  const changes = [];
  const env = mount({
    notes: [noteA, noteB], layout,
    callbacks: { onViewChange: view => changes.push(view) }
  });
  const { canvas, clock } = env;
  try {
    assert.equal(canvas.fitBoard("b"), true);
    const targetB = { ...canvas.view };
    assert.equal(canvas.fitBoard("a"), true);
    const homeA = { ...canvas.view };
    canvas.setView(homeA);
    changes.length = 0;
    assert.equal(canvas.navigateBoard("b"), true);
    clock.tick(100);
    // Unrelated note text, target board rename and another board's move keep the travel.
    noteA.system.body = "Peer edited body";
    layout.subBoards.b.name = "Renamed B";
    layout.subBoards.other.x += 500;
    canvas.update([noteA, noteB], layout);
    assert.equal(clock.pending(), 1, "unrelated changes do not cancel or duplicate the frame");
    clock.tick(1000);
    assert.deepEqual(canvas.view, targetB);

    // Moving the target board itself invalidates the planned target.
    canvas.setView(homeA);
    changes.length = 0;
    assert.equal(canvas.navigateBoard("b"), true);
    clock.tick(100);
    const displayed = { ...canvas.view };
    const stale = clock.peek();
    layout.subBoards.b.x += 1000;
    canvas.update([noteA, noteB], layout);
    clock.runStale(stale, 900);
    assert.deepEqual(canvas.view, displayed);
    assert.deepEqual(changes, [displayed]);

    // Deleting the target board also cancels.
    assert.equal(canvas.fitBoard("b"), true);
    const targetMovedB = { ...canvas.view };
    assert.equal(canvas.fitBoard("a"), true);
    const home2 = { ...canvas.view };
    canvas.setView(home2);
    changes.length = 0;
    assert.equal(canvas.navigateBoard("b"), true);
    clock.tick(100);
    const displayed2 = { ...canvas.view };
    const stale2 = clock.peek();
    delete layout.subBoards.b;
    canvas.update([noteA, noteB], layout);
    clock.runStale(stale2, 1500);
    assert.deepEqual(canvas.view, displayed2);
    assert.deepEqual(changes, [displayed2]);

    // Desk target cancels on board movement too.
    layout.subBoards.b = board(4000, 0, 1200, 900, "B");
    canvas.update([noteA, noteB], layout);
    assert.equal(canvas.fitDesk(), true);
    const deskTarget = { ...canvas.view };
    canvas.setView(home2);
    changes.length = 0;
    assert.equal(canvas.navigateDesk(), true);
    clock.tick(100);
    const displayedDesk = { ...canvas.view };
    layout.subBoards.other.x += 400;
    canvas.update([noteA, noteB], layout);
    assert.deepEqual(changes, [displayedDesk]);
    assert.deepEqual(canvas.view, displayedDesk);
    assert.notDeepEqual(canvas.view, deskTarget);

    // A focused note cancels its travel when that note's card disappears.
    canvas.setView(homeA);
    changes.length = 0;
    canvas.focusNote(noteA._id);
    clock.tick(100);
    const displayedFocus = { ...canvas.view };
    const staleFocus = clock.peek();
    delete layout.cards[noteA._id];
    canvas.update([noteB], layout);
    clock.runStale(staleFocus, 2000);
    assert.deepEqual(canvas.view, displayedFocus);
    assert.deepEqual(changes, [displayedFocus]);
  } finally { env.cleanup(); }
});

test("travel frames reuse transforms and caches without geometry rebuilds or layout reads", () => {
  const notes = [];
  const cards = {};
  for (let index = 0; index < 20; index += 1) {
    const id = `TravelCard${String(index).padStart(2, "0")}`;
    const note = makeNote(id, `Body ${index}`);
    notes.push(note);
    const column = index % 5;
    const row = Math.floor(index / 5);
    cards[id] = manualCard(40 + column * 210, 40 + row * 140, "default");
  }
  const layout = baseLayout({
    default: board(0, 0, 1200, 900, "Default"),
    far: board(6000, 0, 1200, 900, "Far")
  }, { cards });
  const changes = [];
  const sideEffects = [];
  const env = mount({
    notes, layout,
    callbacks: {
      onViewChange: view => changes.push(view),
      onMoveCard: () => sideEffects.push("moveCard"),
      onMoveCards: () => sideEffects.push("moveCards"),
      onLayoutMotion: () => sideEffects.push("layoutMotion"),
      onUpdateNoteAppearance: () => sideEffects.push("appearance"),
      onBoardPinAction: () => sideEffects.push("pin")
    }
  });
  const { canvas, clock, reads } = env;
  try {
    assert.equal(canvas.fitBoard("far"), true);
    const farTarget = { ...canvas.view };
    assert.equal(canvas.fitBoard("default"), true);
    canvas.selection.setSelection([notes[0]._id], notes[0]._id);
    const selectionBefore = canvas.getSelectedNoteIds();
    const layoutBefore = JSON.stringify(layout);
    const notesBefore = JSON.stringify(notes);
    changes.length = 0;
    const rootZoomBefore = canvas.root.style.getPropertyValue("--jn-board-zoom");
    const rootPatternBefore = canvas.root.style.getPropertyValue("--jn-board-pattern-pos");
    assert.ok(rootZoomBefore);
    assert.ok(rootPatternBefore);
    assert.equal(canvas.navigateBoard("far"), true);
    assert.equal(canvas.visualBoards.viewportSize.width, 1000);
    assert.equal(canvas.root.style.getPropertyValue("--jn-board-zoom"), rootZoomBefore,
      "travel does not rewrite inherited root zoom");
    assert.equal(canvas.root.style.getPropertyValue("--jn-board-pattern-pos"), rootPatternBefore,
      "travel does not rewrite inherited root pattern phase");
    const namesLayer = canvas.visualBoards.nameLayer;
    const backgroundLayer = canvas.backgroundLayer;
    let refreshGeometry = 0;
    let visualBoardUpdate = 0;
    let backgroundPaint = 0;
    const paintArgs = [];
    let zoomComp = 0;
    let selectionSync = 0;
    let visibilityRefresh = 0;
    const original = {
      refreshGeometry: canvas.refreshGeometry.bind(canvas),
      visualUpdate: canvas.visualBoards.update.bind(canvas.visualBoards),
      paint: canvas.background.paint.bind(canvas.background),
      zoomComp: canvas._syncZoomComp.bind(canvas),
      selectionSync: canvas.selection.syncSelectionBar.bind(canvas.selection),
      visibility: canvas.visualBoards.refreshVisibility.bind(canvas.visualBoards)
    };
    canvas.refreshGeometry = () => { refreshGeometry += 1; return original.refreshGeometry(); };
    canvas.visualBoards.update = () => { visualBoardUpdate += 1; return original.visualUpdate(); };
    canvas.background.paint = (...args) => {
      backgroundPaint += 1;
      paintArgs.push(args[0]);
      return original.paint(...args);
    };
    canvas._syncZoomComp = () => { zoomComp += 1; return original.zoomComp(); };
    canvas.selection.syncSelectionBar = () => {
      selectionSync += 1; return original.selectionSync();
    };
    canvas.visualBoards.refreshVisibility = () => {
      visibilityRefresh += 1; return original.visibility();
    };
    reads.reset();
    const transforms = new Set();
    let frames = 0;
    for (const elapsed of [60, 120, 180]) {
      clock.tick(elapsed);
      frames += 1;
      transforms.add(canvas.world.style.transform);
      assert.match(canvas.world.style.transform, /^translate3d\(/,
        "travel frames use a compositor-friendly translate3d world transform");
      assert.equal(refreshGeometry, 0, "no geometry rebuild during travel");
      assert.equal(visualBoardUpdate, 0, "no board layer rebuild during travel");
      assert.equal(backgroundPaint, frames, "only the dedicated background layer repaints each frame");
      assert.deepEqual(paintArgs.at(-1), { width: 1000, height: 600 },
        "travel background painting receives the known measured viewport size");
      assert.equal(zoomComp, 0, "no pin mass sizing per travel frame");
      assert.equal(selectionSync, 0, "no overlay layout sync per travel frame");
      assert.ok(visibilityRefresh >= frames, "visual boards stay ready through travel");
      assert.equal(reads.clientWidth, 0, "no clientWidth layout read after frame writes");
      assert.equal(reads.clientHeight, 0, "no clientHeight layout read after frame writes");
      assert.equal(changes.length, 0, "no local camera writes mid-travel");
      assert.equal(canvas.root.style.getPropertyValue("--jn-board-zoom"), rootZoomBefore,
        "inherited root zoom stays untouched during travel frames");
      assert.equal(canvas.root.style.getPropertyValue("--jn-board-pattern-pos"), rootPatternBefore,
        "inherited root pattern phase stays untouched during travel frames");
      assert.equal(namesLayer.style.getPropertyValue("--jn-board-zoom"),
        String(canvas.view.k), "names layer receives the live zoom");
      assert.equal(backgroundLayer.style.getPropertyValue("--jn-board-zoom"),
        String(canvas.view.k), "background layer receives live grid zoom");
      assert.equal(backgroundLayer.style.getPropertyValue("--jn-board-pattern-pos"),
        `${canvas.view.x}px ${canvas.view.y}px`, "background layer receives live phase");
    }
    assert.equal(transforms.size, frames, "each elapsed frame updates the existing world transform");
    clock.tick(1000);
    assert.deepEqual(canvas.view, farTarget);
    assert.deepEqual(changes, [farTarget]);
    assert.equal(backgroundPaint, frames + 1, "final settlement paints the background once");
    assert.equal(canvas.root.style.getPropertyValue("--jn-board-zoom"), String(farTarget.k));
    assert.equal(namesLayer.style.getPropertyValue("--jn-board-zoom"), String(farTarget.k));
    assert.equal(backgroundLayer.style.getPropertyValue("--jn-board-zoom"), String(farTarget.k));
    assert.deepEqual(canvas.getSelectedNoteIds(), selectionBefore);
    assert.equal(JSON.stringify(layout), layoutBefore, "navigation never edits layout");
    assert.equal(JSON.stringify(notes), notesBefore, "navigation never edits notes");
    assert.deepEqual(sideEffects, [], "navigation invokes no write callbacks");
  } finally { env.cleanup(); }
});

test("displayed interruptions settle the current pose fully with one local camera write", () => {
  const layout = baseLayout({
    a: board(0, 0, 1200, 900, "A"),
    b: board(4000, 0, 1200, 900, "B")
  });
  const changes = [];
  const env = mount({ layout, callbacks: { onViewChange: view => changes.push(view) } });
  const { canvas, clock } = env;
  try {
    assert.equal(canvas.fitBoard("a"), true);
    const home = { ...canvas.view };
    changes.length = 0;
    assert.equal(canvas.navigateBoard("b"), true);
    clock.tick(100);
    const displayed = { ...canvas.view };
    const stale = clock.peek();
    assert.notDeepEqual(displayed, home);
    assert.equal(changes.length, 0);
    let transforms = 0;
    let zoomComp = 0;
    let toolbarSync = 0;
    let backgroundPaint = 0;
    const original = {
      applyTransform: canvas.viewport.applyTransform.bind(canvas.viewport),
      zoomComp: canvas._syncZoomComp.bind(canvas),
      toolbar: canvas._syncFloatingToolbar.bind(canvas),
      paint: canvas.background.paint.bind(canvas.background)
    };
    canvas.viewport.applyTransform = (...args) => {
      transforms += 1;
      return original.applyTransform(...args);
    };
    canvas._syncZoomComp = () => { zoomComp += 1; return original.zoomComp(); };
    canvas._syncFloatingToolbar = () => { toolbarSync += 1; return original.toolbar(); };
    canvas.background.paint = (...args) => {
      backgroundPaint += 1;
      return original.paint(...args);
    };
    const pointer = new dom.window.MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, button: 0, clientX: 300, clientY: 200
    });
    Object.defineProperties(pointer, { pointerId: { value: 9 }, isPrimary: { value: true } });
    canvas.root.dispatchEvent(pointer);
    assert.deepEqual(canvas.view, displayed, "interruption never jumps toward the target");
    assert.equal(transforms, 1, "interruption settles the displayed pose through one full pass");
    assert.equal(zoomComp, 1, "pin sizing settles immediately on interruption");
    assert.ok(toolbarSync >= 1, "screen-space toolbar settles on interruption");
    assert.ok(backgroundPaint >= 1, "background settles on interruption");
    assert.deepEqual(changes, [displayed], "one local camera write for the displayed pose");
    assert.equal(canvas.root.style.getPropertyValue("--jn-board-zoom"), String(displayed.k),
      "inherited root zoom is settled immediately");
    assert.equal(canvas.root.style.getPropertyValue("--jn-board-pattern-pos"),
      `${displayed.x}px ${displayed.y}px`, "inherited root phase is settled immediately");
    assert.equal(canvas.visualBoards.nameLayer.style.getPropertyValue("--jn-board-zoom"),
      String(displayed.k));
    clock.runStale(stale, 1200);
    assert.deepEqual(canvas.view, displayed, "stale callback cannot move the settled pose");
    assert.deepEqual(changes, [displayed], "stale callback cannot add a memory write");
  } finally { env.cleanup(); }
});

test("retarget skips the full settlement pass and continues from the displayed pose", () => {
  const layout = baseLayout({
    a: board(0, 0, 1200, 900, "A"),
    b: board(4000, 0, 1200, 900, "B"),
    c: board(0, 3000, 1200, 900, "C")
  });
  const changes = [];
  const env = mount({ layout, callbacks: { onViewChange: view => changes.push(view) } });
  const { canvas, clock } = env;
  try {
    assert.equal(canvas.fitBoard("c"), true);
    const targetC = { ...canvas.view };
    assert.equal(canvas.fitBoard("a"), true);
    const home = { ...canvas.view };
    changes.length = 0;
    assert.equal(canvas.navigateBoard("b"), true);
    clock.tick(100);
    const displayed = { ...canvas.view };
    assert.notDeepEqual(displayed, home);
    let transforms = 0;
    let zoomComp = 0;
    let toolbarSync = 0;
    const original = {
      applyTransform: canvas.viewport.applyTransform.bind(canvas.viewport),
      zoomComp: canvas._syncZoomComp.bind(canvas),
      toolbar: canvas._syncFloatingToolbar.bind(canvas)
    };
    canvas.viewport.applyTransform = (...args) => {
      transforms += 1;
      return original.applyTransform(...args);
    };
    canvas._syncZoomComp = () => { zoomComp += 1; return original.zoomComp(); };
    canvas._syncFloatingToolbar = () => { toolbarSync += 1; return original.toolbar(); };
    assert.equal(canvas.navigateBoard("c"), true);
    assert.equal(transforms, 0, "retarget does not run a full applyTransform settlement pass");
    assert.equal(zoomComp, 0, "retarget does not run pin mass sizing");
    assert.equal(toolbarSync, 0, "retarget does not run toolbar layout");
    assert.deepEqual(canvas.view, displayed, "new flight starts from the displayed pose");
    assert.deepEqual(changes, [displayed], "interrupted displayed pose is recorded once");
    clock.tick(80);
    assert.equal(transforms, 0, "transient frames never run the full settlement pass");
    clock.tick(1000);
    assert.equal(transforms, 1, "final landing settles once");
    assert.deepEqual(canvas.view, targetC);
    assert.deepEqual(changes, [displayed, targetC]);
  } finally { env.cleanup(); }
});

test("root ResizeObserver ignores its initial same-size callback and cancels on real size change", () => {
  const layout = baseLayout({
    a: board(0, 0, 1200, 900, "A"),
    b: board(4000, 0, 1200, 900, "B")
  });
  const originalResizeObserver = globalThis.ResizeObserver;
  const observers = [];
  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = new Set();
      observers.push(this);
    }
    observe(target) { this.targets.add(target); }
    unobserve(target) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
  }
  globalThis.ResizeObserver = FakeResizeObserver;
  const changes = [];
  const env = mount({ layout, callbacks: { onViewChange: view => changes.push(view) } });
  const { canvas, clock } = env;
  try {
    const rootObservers = observers.filter(observer => observer.targets.has(canvas.root));
    assert.ok(rootObservers.length > 0, "root ResizeObserver is installed");
    const notifyRoot = size => {
      for (const observer of rootObservers) {
        observer.callback([{ target: canvas.root, contentRect: { ...size } }]);
      }
    };
    assert.equal(canvas.fitBoard("a"), true);
    changes.length = 0;
    assert.equal(canvas.navigateBoard("b"), true);
    clock.tick(100);
    const displayed = { ...canvas.view };
    const stale = clock.peek();
    // Initial same-size observer delivery is not a real resize.
    notifyRoot({ width: 1000, height: 600 });
    assert.equal(canvas.cameraTravel.isActive(), true, "same-size observer does not cancel travel");
    assert.equal(clock.pending(), 1);
    assert.equal(changes.length, 0);
    // A real measured size change cancels, settles the displayed pose and ignores the old frame.
    notifyRoot({ width: 800, height: 500 });
    assert.equal(canvas.cameraTravel.isActive(), false);
    assert.equal(clock.pending(), 0);
    assert.deepEqual(canvas.view, displayed, "resize cancellation keeps the displayed pose");
    assert.deepEqual(changes, [displayed], "resize cancellation writes the displayed pose once");
    assert.equal(canvas.root.style.getPropertyValue("--jn-board-zoom"), String(displayed.k));
    assert.equal(canvas.root.style.getPropertyValue("--jn-board-pattern-pos"),
      `${displayed.x}px ${displayed.y}px`);
    clock.runStale(stale, 1200);
    assert.deepEqual(canvas.view, displayed);
    assert.deepEqual(changes, [displayed]);
  } finally {
    env.cleanup();
    if (originalResizeObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = originalResizeObserver;
  }
});

test("canonical background tracks travel live without layout reads and stays anchored", () => {
  const layout = baseLayout({
    a: board(0, 0, 1200, 900, "A"),
    b: board(4000, 0, 800, 600, "B")
  });
  const resolved = {
    color: "#332211",
    texture: {
      enabled: true,
      asset: { src: "memory://cork", status: "ready" },
      tileSize: { width: 256, height: 256 },
      scale: 1,
      strength: 1,
      tintable: false
    },
    picture: {
      enabled: true,
      asset: { src: "memory://cover", status: "ready", width: 400, height: 300 },
      mode: "cover",
      scale: 1,
      crop: { x: 0.5, y: 0.5 },
      brightness: 1,
      textureOverlay: false
    },
    lighting: {
      enabled: true,
      highlight: true,
      vignette: { color: "#000000", strength: 0.4, start: 40, end: 100 }
    },
    frame: { enabled: false, edges: {}, corners: {}, cornerOwner: "horizontal" }
  };
  const facade = {
    renderers: {
      renderBackground: input => renderBackground(input)
    }
  };
  const env = mount({ layout });
  const { canvas, clock, reads } = env;
  try {
    canvas.setAppearance(facade, resolved);
    assert.equal(canvas.fitBoard("a"), true);
    const texture = canvas.backgroundLayer.querySelector('[data-jn-bg-layer="texture"]');
    const picture = canvas.backgroundLayer.querySelector('[data-jn-bg-layer="picture"]');
    const lighting = canvas.backgroundLayer.querySelector('[data-jn-bg-layer="lighting"]');
    assert.ok(texture && picture && lighting);
    const pictureBefore = {
      position: picture.style.backgroundPosition,
      size: picture.style.backgroundSize
    };
    const lightingBefore = lighting.style.backgroundImage;
    const rootZoomBefore = canvas.root.style.getPropertyValue("--jn-board-zoom");
    assert.equal(canvas.navigateBoard("b"), true);
    reads.reset();
    const texturePositions = new Set();
    const textureSizes = new Set();
    let frames = 0;
    for (const elapsed of [70, 130]) {
      clock.tick(elapsed);
      frames += 1;
      assert.equal(reads.clientWidth, 0, "live background paint uses the known viewport width");
      assert.equal(reads.clientHeight, 0, "live background paint uses the known viewport height");
      const k = canvas.view.k;
      const expectedTile = `${256 * k}px`;
      assert.equal(texture.style.backgroundSize, `${expectedTile} ${expectedTile}`,
        "canonical texture tiles scale with live zoom");
      const mod = (value, size) => ((value % size) + size) % size;
      near(Number.parseFloat(texture.style.backgroundPosition.split(" ")[0]),
        mod(canvas.view.x, 256 * k), "canonical texture world phase x", 1e-6);
      near(Number.parseFloat(texture.style.backgroundPosition.split(" ")[1]),
        mod(canvas.view.y, 256 * k), "canonical texture world phase y", 1e-6);
      texturePositions.add(texture.style.backgroundPosition);
      textureSizes.add(texture.style.backgroundSize);
      assert.equal(picture.style.backgroundPosition, pictureBefore.position,
        "cover picture remains anchored to the viewport");
      assert.equal(picture.style.backgroundSize, pictureBefore.size);
      assert.equal(lighting.style.backgroundImage, lightingBefore,
        "lighting remains anchored and untouched");
      assert.equal(canvas.root.style.getPropertyValue("--jn-board-zoom"), rootZoomBefore,
        "canonical travel does not rewrite inherited root zoom");
    }
    assert.equal(frames, 2);
    assert.equal(texturePositions.size, 2, "world texture phase follows each travel frame");
    assert.equal(textureSizes.size, 2, "canonical texture size follows live zoom");
  } finally { env.cleanup(); }
});

test("detach, disconnect and dispose cancel pending frames without stale camera writes", () => {
  const layout = baseLayout({
    a: board(0, 0, 1200, 900, "A"),
    b: board(4000, 0, 1200, 900, "B")
  });
  {
    const changes = [];
    const env = mount({ layout, callbacks: { onViewChange: view => changes.push(view) } });
    try {
      assert.equal(env.canvas.fitBoard("a"), true);
      changes.length = 0;
      assert.equal(env.canvas.navigateBoard("b"), true);
      env.clock.tick(100);
      const displayed = { ...env.canvas.view };
      env.canvas.root.remove();
      env.clock.tick(50);
      assert.equal(env.clock.pending(), 0, "detached frame cancels its pending animation");
      assert.deepEqual(env.canvas.view, displayed);
      assert.deepEqual(changes, [], "detached cleanup does not emit a camera write");
    } finally { env.cleanup(); }
  }
  {
    const changes = [];
    const env = mount({ layout, callbacks: { onViewChange: view => changes.push(view) } });
    try {
      assert.equal(env.canvas.fitBoard("a"), true);
      changes.length = 0;
      assert.equal(env.canvas.navigateBoard("b"), true);
      env.clock.tick(100);
      const displayed = { ...env.canvas.view };
      const stale = env.clock.peek();
      env.canvas.disconnectGeometry();
      assert.equal(env.clock.pending(), 0);
      env.clock.runStale(stale, 900);
      assert.deepEqual(env.canvas.view, displayed);
      assert.deepEqual(changes, [], "disconnect cleanup cancels silently");
    } finally {
      env.clock.restore();
      env.canvas.root.remove();
    }
  }
  {
    const changes = [];
    const env = mount({ layout, callbacks: { onViewChange: view => changes.push(view) } });
    try {
      assert.equal(env.canvas.fitBoard("a"), true);
      changes.length = 0;
      assert.equal(env.canvas.navigateBoard("b"), true);
      env.clock.tick(100);
      const stale = env.clock.peek();
      const displayed = { ...env.canvas.view };
      env.canvas.dispose();
      assert.equal(env.clock.pending(), 0);
      env.clock.runStale(stale, 1000);
      assert.deepEqual(env.canvas.view, displayed);
      assert.deepEqual(changes, []);
    } finally { env.cleanup(); }
  }
});
