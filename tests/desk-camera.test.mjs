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
const gm = makeUser("DeskCameraGM00001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env, { boards: {} });
foundry.utils.cleanHTML = html => html;
foundry.applications = {
  api: { DialogV2: { confirm: async () => true, wait: async () => null } }
};

const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const {
  MIN_ZOOM, MAX_ZOOM, FIT_MAX_ZOOM, nativeZoomLimit
} = await import("../scripts/app/canvas/viewport.mjs");
const { BOARD_FIT_MARGIN } = await import("../scripts/app/canvas/desk-camera.mjs");
const { PIN_WORLD_SIZE } = await import("../scripts/app/canvas/pins.mjs");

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

function mount({
  notes = [], layout = baseLayout(), rect = { width: 1000, height: 600 }, callbacks = {},
  clientSize = true
} = {}) {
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
  if (clientSize) {
    Object.defineProperty(canvas.root, "clientWidth", {
      get: () => viewport.width, configurable: true
    });
    Object.defineProperty(canvas.root, "clientHeight", {
      get: () => viewport.height, configurable: true
    });
  }
  document.body.append(canvas.root);
  canvas.update(notes, layout);
  const cleanup = () => {
    canvas.disconnectGeometry();
    canvas.root.remove();
  };
  return { canvas, setViewport, cleanup };
}

function near(actual, expected, label = "", tolerance = 1e-6) {
  assert.ok(Math.abs(actual - expected) <= tolerance,
    `${label || "value"}: ${actual} vs ${expected}`);
}

function expectedFit(bounds, rect, {
  margin = BOARD_FIT_MARGIN, minZoom = MIN_ZOOM, maxZoom = FIT_MAX_ZOOM
} = {}) {
  const usableWidth = Math.max(Number.EPSILON, rect.width - margin * 2);
  const usableHeight = Math.max(Number.EPSILON, rect.height - margin * 2);
  const raw = Math.min(usableWidth / bounds.w, usableHeight / bounds.h);
  const k = Math.min(maxZoom, Math.max(minZoom, raw));
  return {
    x: (rect.width - bounds.w * k) / 2 - bounds.x * k,
    y: (rect.height - bounds.h * k) / 2 - bounds.y * k,
    k
  };
}

function assertViewNear(actual, expected, label = "view", tolerance = 1e-6) {
  near(actual.x, expected.x, `${label}.x`, tolerance);
  near(actual.y, expected.y, `${label}.y`, tolerance);
  near(actual.k, expected.k, `${label}.k`, tolerance);
}

function withDPR(value, fn) {
  const original = window.devicePixelRatio;
  Object.defineProperty(window, "devicePixelRatio", { value, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(window, "devicePixelRatio", { value: original, configurable: true });
  }
}

test("listBoards is stable, includes empty and duplicate names, and fitBoard uses stable IDs", () => {
  const layout = baseLayout({
    b: board(3000, 0, 1200, 900, "Same"),
    a: board(0, 0, 1200, 900, "Same"),
    empty: board(-1000, 3000, 700, 600, "Empty"),
    bad: { x: Number.NaN, y: 0, width: 1200, height: 900, name: "Broken" }
  });
  const { canvas, cleanup } = mount({ layout });
  try {
    const expectedList = [
      { id: "a", name: "Same" },
      { id: "b", name: "Same" },
      { id: "empty", name: "Empty" }
    ];
    assert.deepEqual(canvas.listBoards(), expectedList);
    assert.deepEqual(canvas.listBoards(), expectedList, "the list order is stable across calls");
    assert.notEqual(canvas.listBoards(), canvas.listBoards(), "callers receive fresh arrays");

    const rect = { width: 1000, height: 600 };
    assert.equal(canvas.fitBoard("b"), true);
    assertViewNear(canvas.view,
      expectedFit({ x: 3000, y: 0, w: 1200, h: 900 }, rect));
    const before = { ...canvas.view };
    assert.equal(canvas.fitBoard("missing"), false);
    assert.equal(canvas.fitBoard("bad"), false);
    assert.deepEqual(canvas.view, before, "unknown or malformed boards leave the view untouched");
  } finally {
    cleanup();
  }
});

test("opening fits the measured default board with a narrow margin even with no cards", () => {
  const layout = baseLayout({
    a: board(5000, 5000, 1200, 900, "Far"),
    default: board(-200, 50, 1200, 900, "Default")
  });
  const { canvas, cleanup } = mount({ layout });
  try {
    assert.equal(canvas.hasCentered, true);
    const expected = expectedFit({ x: -200, y: 50, w: 1200, h: 900 },
      { width: 1000, height: 600 });
    assertViewNear(canvas.view, expected);
    near(expected.x + (-200) * expected.k, 132, "left margin");
    near(expected.y + 50 * expected.k, 24, "top margin");
    assert.equal(canvas.root.style.getPropertyValue("--jn-board-zoom"), String(expected.k));
  } finally {
    cleanup();
  }
});

test("opening falls back to the first valid board when no default board exists", () => {
  const layout = baseLayout({
    only: board(400, -300, 1200, 900, "Only"),
    broken: { x: Infinity, y: 0, width: 1200, height: 900, name: "Broken" }
  });
  const { canvas, cleanup } = mount({ layout });
  try {
    assert.equal(canvas.hasCentered, true);
    assertViewNear(canvas.view,
      expectedFit({ x: 400, y: -300, w: 1200, h: 900 }, { width: 1000, height: 600 }));
  } finally {
    cleanup();
  }
});

test("initial framing waits for a non-zero measured viewport before calling loadCamera", () => {
  let loads = 0;
  const { canvas, setViewport, cleanup } = mount({
    layout: baseLayout({ default: board(0, 0) }),
    rect: { width: 0, height: 0 },
    callbacks: { loadCamera: () => { loads += 1; return null; } }
  });
  try {
    assert.equal(canvas.hasCentered, false);
    assert.equal(loads, 0, "collapsed zero-size canvases are not treated as measured");
    assert.deepEqual(canvas.view, { x: 0, y: 0, k: 1 });

    setViewport({ width: 1000, height: 600 });
    canvas.refreshGeometry();
    assert.equal(canvas.hasCentered, true);
    assert.equal(loads, 1);
    assertViewNear(canvas.view,
      expectedFit({ x: 0, y: 0, w: 1200, h: 900 }, { width: 1000, height: 600 }));
  } finally {
    cleanup();
  }
});

test("valid stored cameras restore with center preserved across resize and clamped zoom", () => {
  const layout = baseLayout({ default: board(0, 0) });
  {
    const { canvas, cleanup } = mount({
      layout,
      rect: { width: 1000, height: 700 },
      callbacks: { loadCamera: () => ({ x: 100, y: 50, k: 0.5, width: 800, height: 600 }) }
    });
    try {
      assert.equal(canvas.hasCentered, true);
      assertViewNear(canvas.view, { x: 200, y: 100, k: 0.5 });
      near((500 - canvas.view.x) / canvas.view.k, 600, "world center x");
      near((350 - canvas.view.y) / canvas.view.k, 500, "world center y");
    } finally {
      cleanup();
    }
  }
  {
    const { canvas, cleanup } = mount({
      layout,
      rect: { width: 1000, height: 600 },
      callbacks: { loadCamera: () => ({ x: 100, y: 50, k: 4, width: 800, height: 600 }) }
    });
    try {
      assert.equal(canvas.view.k, MAX_ZOOM);
      assertViewNear(canvas.view, { x: 425, y: 237.5, k: 1 });
      near((500 - canvas.view.x) / canvas.view.k, 75, "clamped restore center x");
      near((300 - canvas.view.y) / canvas.view.k, 62.5, "clamped restore center y");
    } finally {
      cleanup();
    }
  }
});

test("malformed or off-desk stored cameras fall back to the default board fit", () => {
  const layout = baseLayout({ default: board(0, 0) });
  const expected = expectedFit({ x: 0, y: 0, w: 1200, h: 900 }, { width: 1000, height: 600 });
  const malformed = [
    { x: Number.NaN, y: 0, k: 1, width: 1000, height: 600 },
    { x: 0, y: 0, k: 0, width: 1000, height: 600 },
    { x: "10", y: 0, k: 1, width: 1000, height: 600 },
    { x: Infinity, y: 0, k: 1, width: 1000, height: 600 },
    { x: -50000, y: -50000, k: 1, width: 1000, height: 600 }
  ];
  for (const stored of malformed) {
    const { canvas, cleanup } = mount({
      layout,
      callbacks: { loadCamera: () => stored }
    });
    try {
      assert.equal(canvas.hasCentered, true);
      assertViewNear(canvas.view, expected, `fallback for ${JSON.stringify(stored)}`);
    } finally {
      cleanup();
    }
  }
});

test("a stored camera intersecting overhanging paper is restored outside the board frame", () => {
  const note = makeNote("OverhangRestore01");
  const layout = baseLayout({ default: board(0, 0) }, {
    cards: { [note._id]: manualCard(1500, 300, "default", { width: 200, height: 100 }) }
  });
  const { canvas, cleanup } = mount({
    notes: [note],
    layout,
    rect: { width: 100, height: 100 },
    callbacks: { loadCamera: () => ({ x: -1450, y: -300, k: 1, width: 100, height: 100 }) }
  });
  try {
    assertViewNear(canvas.view, { x: -1450, y: -300, k: 1 });
  } finally {
    cleanup();
  }
});

test("fitBoard includes rotated overhanging cards and the board's loose items only", () => {
  const note = makeNote("RotatedOverhang01");
  const layout = baseLayout({
    a: board(0, 0),
    b: board(5000, 0, 1200, 900, "B")
  }, {
    cards: {
      [note._id]: manualCard(1100, 50, "a", { width: 200, height: 100, rotation: 90 })
    },
    pins: {
      pinA: { x: 2000, y: 1000, boardId: "a", noteId: null },
      pinB: { x: 9000, y: 9000, boardId: "b", noteId: null }
    },
    labels: {
      labelA: { x: 2300, y: 500, text: "Loose A", size: 14, boardId: "a" },
      labelB: { x: 12000, y: 12000, text: "Loose B", size: 14, boardId: "b" }
    }
  });
  const { canvas, cleanup } = mount({ notes: [note], layout });
  try {
    const radius = PIN_WORLD_SIZE / 2;
    const expected = {
      x: 0,
      y: 0,
      w: 2300 + 14 * 0.65 * "Loose A".length,
      h: 1000 + radius
    };
    // First verify the rotated card AABB (x 1150..1250) rather than its unrotated width.
    const withoutLoose = baseLayout({ a: board(0, 0) }, {
      cards: { [note._id]: layout.cards[note._id] }
    });
    canvas.update([note], withoutLoose);
    assert.equal(canvas.fitBoard("a"), true);
    assertViewNear(canvas.view,
      expectedFit({ x: 0, y: 0, w: 1250, h: 900 }, { width: 1000, height: 600 }));
    canvas.update([note], layout);
    assert.equal(canvas.fitBoard("a"), true);
    assertViewNear(canvas.view, expectedFit(expected, { width: 1000, height: 600 }));

    const visible = canvas.visibleWorldBounds();
    assert.ok(visible.x <= 0 && visible.x + visible.w >= expected.x + expected.w,
      "board's loose pin and label stay inside the fitted view");
    assert.ok(visible.y <= 0 && visible.y + visible.h >= expected.h,
      "the loose pin extends the fitted vertical bounds");
    assert.ok(visible.x + visible.w < 9000,
      "another board's far loose pin does not widen fitBoard for this board");
    assert.ok(visible.y + visible.h < 12000,
      "another board's far loose label does not widen fitBoard for this board");
  } finally {
    cleanup();
  }
});

test("fitDesk frames empty boards, overhanging paper and loose items", () => {
  const note = makeNote("DeskOverhang0001");
  const layout = baseLayout({
    a: board(0, 0),
    empty: board(2000, 1200, 800, 600, "Empty")
  }, {
    cards: { [note._id]: manualCard(1100, 50, "a", { width: 200, height: 100, rotation: 90 }) },
    pins: {
      pinEmpty: { x: 3000, y: 2100, boardId: "empty", noteId: null }
    }
  });
  const { canvas, cleanup } = mount({ notes: [note], layout });
  try {
    assert.equal(canvas.fitDesk(), true);
    const visible = canvas.visibleWorldBounds();
    assert.ok(visible.x <= 0 && visible.y <= 0, "starts before the first board");
    assert.ok(visible.x + visible.w >= 3028, "includes empty board and loose pin on it");
    assert.ok(visible.y + visible.h >= 2128, "includes the loose pin's vertical extent");

    assert.equal(canvas.fitBoard("empty"), true);
    assertViewNear(canvas.view,
      expectedFit({ x: 2000, y: 1200, w: 1028, h: 928 }, { width: 1000, height: 600 }));
  } finally {
    cleanup();
  }
});

test("far-apart boards use a temporary Fit Desk overview below the ordinary wheel minimum", () => {
  const layout = baseLayout({
    farA: board(-100000, -100000, 1200, 900, "Far A"),
    farB: board(98800, 98800, 1200, 900, "Far B")
  });
  const changes = [];
  const { canvas, cleanup } = mount({
    layout,
    callbacks: { onViewChange: view => changes.push(view) }
  });
  try {
    assert.equal(canvas.fitDesk(), true);
    assert.ok(canvas.view.k > 0 && canvas.view.k < MIN_ZOOM,
      `Fit Desk overview zoom ${canvas.view.k} is below wheel minimum ${MIN_ZOOM}`);
    assert.ok(canvas.view.k <= nativeZoomLimit(1));
    const visible = canvas.visibleWorldBounds();
    assert.ok(visible.x <= -100000 && visible.x + visible.w >= 100000);
    assert.ok(visible.y <= -100000 && visible.y + visible.h >= 99700);
    const last = changes.at(-1);
    assert.deepEqual(Object.keys(last).sort(), ["k", "x", "y"],
      "onViewChange keeps the existing {x,y,k} shape");

    const overview = { ...canvas.view };
    canvas.viewport.zoomAt(500, 300, 0.001);
    assert.deepEqual(canvas.view, overview,
      "scrolling out from a below-floor overview cannot zoom in to the ordinary floor");
    assert.deepEqual(canvas.setView({ x: 0, y: 0, k: 0.001 }), { x: 0, y: 0, k: MIN_ZOOM });
    assert.equal(canvas.fitBounds({ x: 0, y: 0, w: 50000, h: 40000 }, { padding: 0 }), true);
    assert.equal(canvas.view.k, MIN_ZOOM, "ordinary fitting keeps the regular floor");
    assert.equal(canvas.fitDesk(), true);
    assert.ok(canvas.view.k < MIN_ZOOM, "Fit Desk may still show the distant overview");
  } finally {
    cleanup();
  }
});

test("fitting respects the per-DPR native maximum and restored views clamp to it", () => {
  withDPR(2, () => {
    const layout = baseLayout({ default: board(0, 0) });
    {
      const { canvas, cleanup } = mount({
        layout,
        rect: { width: 4000, height: 3000 }
      });
      try {
        const cap = nativeZoomLimit(2);
        near(canvas.view.k, cap, "opening fit at DPR 2");
        assert.equal(canvas.fitBoard("default"), true);
        near(canvas.view.k, cap, "fitBoard at DPR 2");
        assert.equal(canvas.fitDesk(), true);
        near(canvas.view.k, cap, "fitDesk at DPR 2");
        assert.deepEqual(canvas.setView({ x: 0, y: 0, k: 4 }), { x: 0, y: 0, k: cap });
        canvas.viewport.zoomAt(100, 100, 20);
        assert.equal(canvas.view.k, cap);
      } finally {
        cleanup();
      }
    }
    {
      const { canvas, cleanup } = mount({
        layout,
        rect: { width: 1000, height: 600 },
        callbacks: { loadCamera: () => ({ x: 100, y: 50, k: 4, width: 1000, height: 600 }) }
      });
      try {
        assert.equal(canvas.view.k, nativeZoomLimit(2));
      } finally {
        cleanup();
      }
    }
  });
});

test("note-only and malformed-board desks keep the legacy content fallback and existing navigation", async () => {
  const note = makeNote("OnlyNoteFallback1");
  const layout = baseLayout({
    broken: { x: 0, y: 0, width: 10, height: 10, name: "Broken" }
  }, {
    cards: { [note._id]: manualCard(100, 50, "broken", { width: 220, height: 120 }) }
  });
  const { canvas, cleanup } = mount({ notes: [note], layout });
  try {
    assert.equal(canvas.hasCentered, true);
    assertViewNear(canvas.view, { x: 290, y: 175, k: 1 },
      "legacy centerOnContent with no valid boards");

    canvas.focusNote(note._id);
    assert.deepEqual(canvas.getSelectedNoteIds(), [note._id], "focusNote selects the note");
    for (let waited = 0; waited < 100 && canvas.cameraTravel.isActive(); waited += 1) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(canvas.cameraTravel.isActive(), false, "focus travel settles");
    assertViewNear(canvas.view, { x: 290, y: 190, k: 1 }, "focusNote centers the card");

    assert.equal(canvas.fitNotes([note._id]), true);
    assertViewNear(canvas.view, { x: 290, y: 190, k: 1 }, "fitNotes keeps its existing fit");
    assert.deepEqual(canvas.getSelectedNoteIds(), [note._id],
      "fitting does not clear the current selection");
  } finally {
    cleanup();
  }
});

test("legacy note-only fallback waits for positive root client size even with a stub bounding rect", () => {
  const note = makeNote("OnlyNoteZeroClient");
  const layout = baseLayout({}, {
    cards: { [note._id]: manualCard(100, 50, undefined, { width: 220, height: 120 }) }
  });
  const { canvas, cleanup } = mount({
    notes: [note],
    layout,
    rect: { width: 1000, height: 600 },
    clientSize: false
  });
  try {
    assert.equal(canvas.hasCentered, false,
      "a stub bounding rect without positive client size does not auto-frame legacy content");
    assert.deepEqual(canvas.view, { x: 0, y: 0, k: 1 },
      "pin/world coordinates remain at the legacy origin before actual layout");
    Object.defineProperty(canvas.root, "clientWidth", {
      get: () => 1000, configurable: true
    });
    Object.defineProperty(canvas.root, "clientHeight", {
      get: () => 600, configurable: true
    });
    canvas.refreshGeometry();
    assert.equal(canvas.hasCentered, true);
    assertViewNear(canvas.view, { x: 290, y: 175, k: 1 },
      "legacy content centering runs once actual client size is available");
  } finally {
    cleanup();
  }
});

test("peer updates and rerenders never reset a user-moved camera", () => {
  const note = makeNote("PeerStableNote01");
  const layout = baseLayout({ default: board(0, 0) }, {
    cards: { [note._id]: manualCard(100, 100, "default") }
  });
  let loads = 0;
  const { canvas, setViewport, cleanup } = mount({
    notes: [note],
    layout,
    callbacks: { loadCamera: () => { loads += 1; return null; } }
  });
  try {
    assert.equal(loads, 1);
    assert.deepEqual(canvas.setView({ x: 12, y: -34, k: 0.8 }), { x: 12, y: -34, k: 0.8 });
    const moved = { ...canvas.view };

    note.system.body = "Peer edited body";
    note.system.revision = 1;
    layout.cards[note._id] = manualCard(700, 400, "default");
    layout.subBoards.default.x = 500;
    canvas.update([note], layout);
    assert.deepEqual(canvas.view, moved, "a document/peer update leaves the camera alone");

    canvas.refreshGeometry();
    setViewport({ width: 700, height: 500 });
    canvas.refreshGeometry();
    canvas.root.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    assert.deepEqual(canvas.view, moved, "resize and rerender keep the active camera");
    assert.equal(loads, 1, "loadCamera is not re-run for an active camera");
  } finally {
    cleanup();
  }
});

test("legitimate Fit Desk overviews restore below the wheel floor and corrupt tiny zooms refit the desk", () => {
  const layout = baseLayout({
    default: board(0, 0, 1200, 900, "Default"),
    farA: board(15000, 200, 1200, 900, "Far A"),
    farB: board(30000, 200, 1200, 900, "Far B")
  });
  const rect = { width: 1198, height: 682 };
  const deskBounds = { x: 0, y: 0, w: 31200, h: 1100 };
  const expectedDesk = expectedFit(deskBounds, rect, { minZoom: 0 });
  near(expectedDesk.x, 24, "fit desk x", 1e-9);
  near(expectedDesk.y, 320.7276, "fit desk y", 1e-3);
  near(expectedDesk.k, 0.036859, "fit desk k", 5e-7);
  let stored = null;
  {
    const { canvas, cleanup } = mount({
      layout,
      rect,
      callbacks: {
        onViewChange: view => { stored = { ...view, width: rect.width, height: rect.height }; }
      }
    });
    try {
      assert.equal(canvas.fitDesk(), true);
      assertViewNear(canvas.view, expectedDesk, "initial fit desk", 1e-9);
      assert.ok(stored && stored.k < MIN_ZOOM);
    } finally {
      cleanup();
    }
  }
  {
    const { canvas, cleanup } = mount({
      layout,
      rect,
      callbacks: { loadCamera: () => stored }
    });
    try {
      assert.equal(canvas.hasCentered, true);
      assertViewNear(canvas.view, expectedDesk, "same-size overview restore", 1e-9);
      assert.ok(canvas.view.k < MIN_ZOOM, "legitimate overview stays below the wheel floor");
      const visible = canvas.visibleWorldBounds();
      assert.ok(visible.x <= 0 && visible.x + visible.w >= 31200);
      assert.ok(visible.y <= 0 && visible.y + visible.h >= 1100);
    } finally {
      cleanup();
    }
  }
  {
    const corrupt = { x: 24, y: 320.7276, k: 0.000001, width: rect.width, height: rect.height };
    const { canvas, cleanup } = mount({
      layout,
      rect,
      callbacks: { loadCamera: () => corrupt }
    });
    try {
      assertViewNear(canvas.view, expectedDesk, "corrupt tiny zoom refits current desk", 1e-6);
      const visible = canvas.visibleWorldBounds();
      assert.ok(visible.x + visible.w >= 31200 && visible.y + visible.h >= 1100,
        "corrupt tiny zoom is rejected instead of showing an unusably empty overview");
    } finally {
      cleanup();
    }
  }
  {
    const resized = { width: 900, height: 550 };
    const expectedResized = expectedFit(deskBounds, resized, { minZoom: 0 });
    const stale = { ...stored, width: rect.width, height: rect.height };
    const { canvas, cleanup } = mount({
      layout,
      rect: resized,
      callbacks: { loadCamera: () => stale }
    });
    try {
      assertViewNear(canvas.view, expectedResized,
        "changed-dimension overview refits the current desk", 1e-6);
      const visible = canvas.visibleWorldBounds();
      assert.ok(visible.x + visible.w >= 31200 && visible.y + visible.h >= 1100);
    } finally {
      cleanup();
    }
  }
});

test("below-floor overview wheel, pan and resize interactions remain usable", () => {
  const layout = baseLayout({
    default: board(0, 0, 1200, 900, "Default"),
    farA: board(15000, 200, 1200, 900, "Far A"),
    farB: board(30000, 200, 1200, 900, "Far B")
  });
  const rect = { width: 1198, height: 682 };
  const deskBounds = { x: 0, y: 0, w: 31200, h: 1100 };
  const { canvas, setViewport, cleanup } = mount({ layout, rect });
  try {
    assert.equal(canvas.fitDesk(), true);
    const start = { ...canvas.view };
    assert.ok(start.k < MIN_ZOOM);

    canvas.viewport.zoomAt(400, 300, start.k * 0.5);
    assertViewNear(canvas.view, start, "scroll out below floor", 1e-12);

    const anchorBefore = canvas.viewport.toWorld(400, 300);
    const zoomIn = start.k * 1.2;
    canvas.viewport.zoomAt(400, 300, zoomIn);
    near(canvas.view.k, zoomIn, "below-floor zoom-in k", 1e-12);
    const anchorAfter = canvas.viewport.toWorld(400, 300);
    near(anchorAfter.x, anchorBefore.x, "below-floor zoom-in anchor x", 1e-6);
    near(anchorAfter.y, anchorBefore.y, "below-floor zoom-in anchor y", 1e-6);

    const ordinaryAnchor = canvas.viewport.toWorld(700, 450);
    canvas.viewport.zoomAt(700, 450, 0.12);
    near(canvas.view.k, 0.12, "above-floor zoom-in k", 1e-12);
    const ordinaryAfter = canvas.viewport.toWorld(700, 450);
    near(ordinaryAfter.x, ordinaryAnchor.x, "above-floor zoom-in anchor x", 1e-6);
    near(ordinaryAfter.y, ordinaryAnchor.y, "above-floor zoom-in anchor y", 1e-6);

    canvas.viewport.zoomAt(700, 450, 0.001);
    near(canvas.view.k, MIN_ZOOM, "ordinary wheel floor still applies above the floor", 1e-12);

    assert.equal(canvas.fitDesk(), true);
    const panned = { x: canvas.view.x + 37, y: canvas.view.y - 19, k: canvas.view.k };
    canvas.view.x = panned.x;
    canvas.view.y = panned.y;
    canvas.viewport.applyTransform();
    canvas.viewport.zoomAt(400, 300, panned.k * 0.5);
    assertViewNear(canvas.view, panned, "pan survives below-floor zoom out", 1e-9);

    setViewport({ width: 900, height: 540 });
    canvas.refreshGeometry();
    assertViewNear(canvas.view, panned, "active overview survives viewport resize", 1e-9);
    assert.equal(canvas.fitDesk(), true);
    assertViewNear(canvas.view,
      expectedFit(deskBounds, { width: 900, height: 540 }, { minZoom: 0 }),
      "explicit Fit Desk after resize", 1e-6);
  } finally {
    cleanup();
  }
});

test("fitBoard frames extreme aspect ratios with margin on all sides and may use a below-floor overview", () => {
  const rect = { width: 320, height: 240 };
  const cases = [
    { id: "wide", board: board(-150, -75, 8192, 480, "Wide") },
    { id: "tall", board: board(200, 400, 480, 8192, "Tall") },
    { id: "max", board: board(0, 0, 8192, 8192, "Max") }
  ];
  for (const { id, board: entry } of cases) {
    const { canvas, cleanup } = mount({ layout: baseLayout({ [id]: entry }), rect });
    try {
      assert.equal(canvas.fitBoard(id), true);
      const expected = expectedFit(
        { x: entry.x, y: entry.y, w: entry.width, h: entry.height }, rect, { minZoom: 0 }
      );
      assertViewNear(canvas.view, expected, `fitBoard ${id}`);
      assert.ok(canvas.view.k < MIN_ZOOM, `${id} fit may dip below the wheel floor`);
      const left = canvas.view.x + entry.x * canvas.view.k;
      const top = canvas.view.y + entry.y * canvas.view.k;
      const right = left + entry.width * canvas.view.k;
      const bottom = top + entry.height * canvas.view.k;
      assert.ok(left >= BOARD_FIT_MARGIN - 1e-6, `${id} left margin: ${left}`);
      assert.ok(top >= BOARD_FIT_MARGIN - 1e-6, `${id} top margin: ${top}`);
      assert.ok(right <= rect.width - BOARD_FIT_MARGIN + 1e-6, `${id} right margin: ${right}`);
      assert.ok(bottom <= rect.height - BOARD_FIT_MARGIN + 1e-6, `${id} bottom margin: ${bottom}`);
      const snugHorizontal = Math.abs(left - BOARD_FIT_MARGIN) < 1e-6
        && Math.abs(right - (rect.width - BOARD_FIT_MARGIN)) < 1e-6;
      const snugVertical = Math.abs(top - BOARD_FIT_MARGIN) < 1e-6
        && Math.abs(bottom - (rect.height - BOARD_FIT_MARGIN)) < 1e-6;
      assert.ok(snugHorizontal || snugVertical, `${id} touches the margin on its constrained axis`);
    } finally {
      cleanup();
    }
  }
});

test("opening and saved views frame a huge board below the wheel floor and restore on the same-size desk", () => {
  const layout = baseLayout({
    default: board(0, 0, 8192, 8192, "Huge")
  });
  const rect = { width: 320, height: 240 };
  let stored = null;
  {
    const { canvas, cleanup } = mount({
      layout, rect,
      callbacks: { onViewChange: view => { stored = { ...view, width: rect.width, height: rect.height }; } }
    });
    try {
      assert.equal(canvas.hasCentered, true);
      const expected = expectedFit({ x: 0, y: 0, w: 8192, h: 8192 }, rect, { minZoom: 0 });
      assertViewNear(canvas.view, expected, "opening huge board");
      assert.ok(canvas.view.k < MIN_ZOOM);
      assert.equal(canvas.fitBoard("default"), true);
      assert.ok(stored && stored.k < MIN_ZOOM);
    } finally {
      cleanup();
    }
  }
  {
    const { canvas, cleanup } = mount({
      layout, rect,
      callbacks: { loadCamera: () => stored }
    });
    try {
      assertViewNear(canvas.view, stored,
        "same-size saved Fit Board overview restores below the wheel floor", 1e-6);
      assert.ok(canvas.view.k < MIN_ZOOM);
      const visible = canvas.visibleWorldBounds();
      assert.ok(visible.x <= 0 && visible.y <= 0);
      assert.ok(visible.x + visible.w >= 8192 && visible.y + visible.h >= 8192);
    } finally {
      cleanup();
    }
  }
});

test("fitBoard uses local CSS viewport pixels when the application is CSS-scaled", () => {
  const entry = board(0, 0, 1200, 900, "Scaled");
  const { canvas, cleanup } = mount({
    layout: baseLayout({ a: entry }),
    rect: { width: 1000, height: 600 }
  });
  try {
    const local = { width: 1000, height: 600 };
    const scale = 1.5;
    const scaledRect = () => new dom.window.DOMRect(
      40, 20, local.width * scale, local.height * scale
    );
    canvas.canvasViewport.getBoundingClientRect = scaledRect;
    canvas.root.getBoundingClientRect = scaledRect;
    Object.defineProperties(canvas.root, {
      clientWidth: { value: local.width, configurable: true },
      clientHeight: { value: local.height, configurable: true }
    });
    assert.equal(canvas.fitBoard("a"), true);
    const expected = expectedFit({ x: 0, y: 0, w: 1200, h: 900 }, local);
    assertViewNear(canvas.view, expected, "CSS-scaled fitBoard");
    const screenLeft = 40 + (canvas.view.x + entry.x * canvas.view.k) * scale;
    const screenTop = 20 + (canvas.view.y + entry.y * canvas.view.k) * scale;
    const screenRight = screenLeft + entry.width * canvas.view.k * scale;
    const screenBottom = screenTop + entry.height * canvas.view.k * scale;
    assert.ok(screenLeft >= 40 + BOARD_FIT_MARGIN * scale - 1e-6);
    assert.ok(screenTop >= 20 + BOARD_FIT_MARGIN * scale - 1e-6);
    assert.ok(screenRight <= 40 + local.width * scale - BOARD_FIT_MARGIN * scale + 1e-6);
    assert.ok(screenBottom <= 20 + local.height * scale - BOARD_FIT_MARGIN * scale + 1e-6);
    const screenX = 40 + 500 * scale, screenY = 20 + 300 * scale;
    const before = canvas.viewport.toWorld(screenX, screenY);
    canvas.viewport.zoomAt(screenX, screenY, 0.8);
    const after = canvas.viewport.toWorld(screenX, screenY);
    near(after.x, before.x, "CSS-scaled zoom anchor x", 1e-6);
    near(after.y, before.y, "CSS-scaled zoom anchor y", 1e-6);
  } finally {
    cleanup();
  }
});

test("an explicit hasCentered reset reopens framing and asks loadCamera again", () => {
  const layout = baseLayout({ default: board(0, 0) });
  let loads = 0;
  const { canvas, cleanup } = mount({
    layout,
    callbacks: { loadCamera: () => { loads += 1; return null; } }
  });
  try {
    assert.equal(loads, 1);
    assert.equal(canvas.hasCentered, true);
    canvas.hasCentered = false;
    canvas.view = { x: 0, y: 0, k: 1 };
    layout.subBoards.other = board(4000, 2000, 1200, 900, "Other");
    canvas.update([], layout);
    assert.equal(loads, 2, "a workspace switch reset re-enters the opening framing path");
    assert.equal(canvas.hasCentered, true);
    assertViewNear(canvas.view,
      expectedFit({ x: 0, y: 0, w: 1200, h: 900 }, { width: 1000, height: 600 }),
      "default board is still preferred after the reset");
  } finally {
    cleanup();
  }
});
