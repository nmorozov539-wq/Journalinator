/**
 * Repeatable local canvas operation-count benchmark.
 *
 * Usage: node tools/benchmark-canvas.mjs [--json]
 *
 * This is diagnostic tooling, not shipped code. It uses the same jsdom/fake-Foundry
 * setup and `tests/perf/fixture.mjs` board as the permanent perf-shape tests. Counts are
 * operations in this environment, not browser frame-rate measurements.
 */
import { JSDOM } from "jsdom";
import showdown from "showdown";
import assert from "node:assert/strict";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true, url: "http://localhost/"
});
for (const key of [
  "document", "window", "Node", "HTMLElement", "Element", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("../tests/fake-foundry.mjs");
const { makePerfBoard } = await import("../tests/perf/fixture.mjs");
const gm = makeUser("PerfGM0000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
foundry.utils.cleanHTML = html => html;

const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");

function mount() {
  const canvas = new JournalCanvas({ onSelectNote() {} });
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1200, height: 800,
    right: 1200, bottom: 800, x: 0, y: 0
  });
  document.body.append(canvas.root);
  return canvas;
}

function pinNodes(canvas) {
  return new Set(canvas.pinLayer.querySelectorAll(".jn-board-pin-control"));
}

function pinLinkNodes(canvas) {
  return new Set(canvas.pinLinksSvg.querySelectorAll("g[data-pin-link]"));
}

function cardViewCount(canvas) {
  return canvas.cardViews.size;
}

function measure(canvas, notes, layout) {
  const cardsBefore = new Map(canvas.cardViews);
  const pinsBefore = pinNodes(canvas);
  const pinLinksBefore = pinLinkNodes(canvas);
  let setAttributes = 0;
  let transforms = 0;
  let toolbars = 0;
  const originalSet = Element.prototype.setAttribute;
  const originalTransform = canvas.viewport.applyTransform.bind(canvas.viewport);
  const originalToolbar = canvas.inspector.syncFloatingToolbar.bind(canvas.inspector);
  Element.prototype.setAttribute = function patched(name, value) {
    setAttributes += 1;
    return originalSet.call(this, name, value);
  };
  canvas.viewport.applyTransform = (...args) => { transforms += 1; return originalTransform(...args); };
  canvas.inspector.syncFloatingToolbar = (...args) => { toolbars += 1; return originalToolbar(...args); };
  try {
    canvas.update(notes, layout);
  } finally {
    Element.prototype.setAttribute = originalSet;
    canvas.viewport.applyTransform = originalTransform;
    canvas.inspector.syncFloatingToolbar = originalToolbar;
  }
  let rebuilt = 0;
  for (const [id, view] of canvas.cardViews) if (cardsBefore.get(id) !== view) rebuilt += 1;
  const pinsAfter = pinNodes(canvas);
  const pinLinksAfter = pinLinkNodes(canvas);
  return {
    cardsRebuilt: rebuilt,
    cardCount: cardViewCount(canvas),
    setAttributes,
    boardPinsReplaced: [...pinsBefore].filter(node => !pinsAfter.has(node)).length
      + [...pinsAfter].filter(node => !pinsBefore.has(node)).length,
    pinLinkGroupsReplaced: [...pinLinksBefore].filter(node => !pinLinksAfter.has(node)).length
      + [...pinLinksAfter].filter(node => !pinLinksBefore.has(node)).length,
    applyTransformCalls: transforms,
    toolbarSyncCalls: toolbars
  };
}

const option = name => {
  const prefix = `--${name}=`;
  const found = process.argv.find(arg => arg.startsWith(prefix));
  return found ? Number(found.slice(prefix.length)) : undefined;
};
const board = makePerfBoard({
  noteCount: option("notes") ?? 100,
  linkCount: option("links") ?? 150,
  pinCount: option("pins") ?? 40
});
const movingNote = board.notes[Math.min(10, board.notes.length - 1)];
const movingId = movingNote._id;
// Force a real movement path. Automatic cards keep a stable origin, so changing stored x alone
// can leave the settled box where it was and silently measure no movement.
board.layout.cards[movingId].sizing = { mode: "manual", width: 220, minHeight: 120 };
const canvas = mount();
const results = {};
try {
  canvas.update(board.notes, board.layout); // warm
  results.identical = measure(canvas, board.notes, board.layout);
  results.geometryRefresh = (() => {
    let setAttributes = 0;
    const original = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function patched(name, value) {
      setAttributes += 1;
      return original.call(this, name, value);
    };
    try { canvas.refreshGeometry(); } finally { Element.prototype.setAttribute = original; }
    return { setAttributes };
  })();

  let dependentLink = null;
  let unrelatedLink = null;
  for (const note of board.notes) {
    for (const link of note.system.links ?? []) {
      if (note._id === movingId || link.targetId === movingId) dependentLink ??= link;
      else unrelatedLink ??= link;
    }
  }
  assert.ok(dependentLink && unrelatedLink, "fixture needs dependent and unrelated threads");
  const dependentPath = () => canvas.linkGroupEls.get(String(dependentLink.id))
    ?.querySelector(".jn-thread-layer")?.getAttribute("d");
  const unrelatedPath = () => canvas.linkGroupEls.get(String(unrelatedLink.id))
    ?.querySelector(".jn-thread-layer")?.getAttribute("d");
  const beforeDependent = dependentPath();
  const beforeUnrelated = unrelatedPath();
  const beforeBox = { ...canvas.cardBox(movingId) };
  const beforeMask = canvas.maskShapeEls.get(movingId)?.getAttribute("points");

  board.layout.cards[movingId].x += 137;
  board.layout.cards[movingId].y += 73;
  results.oneCardMoved = measure(canvas, board.notes, board.layout);
  const afterBox = canvas.cardBox(movingId);
  assert.equal(Math.round(afterBox.x - beforeBox.x), 137, "benchmark card actually moved horizontally");
  assert.equal(Math.round(afterBox.y - beforeBox.y), 73, "benchmark card actually moved vertically");
  assert.notEqual(dependentPath(), beforeDependent, "dependent path follows the moved card");
  assert.equal(unrelatedPath(), beforeUnrelated, "unrelated path stays unchanged");
  assert.notEqual(canvas.maskShapeEls.get(movingId)?.getAttribute("points"), beforeMask,
    "mask silhouette follows the moved card");

  const target = board.notes[Math.min(25, board.notes.length - 1)];
  target.system.body = `${target.system.body}\n\nRemote edit`;
  target.system.revision = 4;
  results.oneNoteRefresh = measure(canvas, board.notes, board.layout);
} finally {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

const node = process.version;
const rows = Object.entries(results);
if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ node, platform: process.platform, results }, null, 2));
} else {
  console.log(`Node ${node} ${process.platform}; fixture ${board.notes.length} notes / `
    + `${board.notes.reduce((count, note) => count + (note.system.links?.length ?? 0), 0)} links / `
    + `${Object.keys(board.layout.pins).length} pins / ${Object.keys(board.layout.pinLinks).length} pin links`);
  console.log("operation            cards  setAttr  pinsReplaced  pinLinksReplaced  transform  toolbar");
  for (const [name, row] of rows) {
    console.log([
      name.padEnd(20),
      String(row.cardsRebuilt ?? "-").padStart(5),
      String(row.setAttributes).padStart(7),
      String(row.boardPinsReplaced ?? "-").padStart(12),
      String(row.pinLinkGroupsReplaced ?? "-").padStart(16),
      String(row.applyTransformCalls ?? "-").padStart(9),
      String(row.toolbarSyncCalls ?? "-").padStart(8)
    ].join("  "));
  }
}
