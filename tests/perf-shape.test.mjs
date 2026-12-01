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
const gm = makeUser("PerfGM0000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
foundry.utils.cleanHTML = html => html;

const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { createSelectionBar } = await import("../scripts/app/selection-bar.mjs");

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
    const image = canvas.cardEls.get(board.notes[0]._id).querySelector("img");
    assert.ok(image, "the image note rendered");
    image.dispatchEvent(new Event("load"));
    assert.equal(canvas.cardSizes.has(board.notes[0]._id), false,
      "the owner's measurement is invalidated");
    assert.equal(canvas.cardSizes.has(board.notes[1]._id), true,
      "an unrelated card keeps its measurement");
    assert.equal(canvas.imageVersion, version,
      "a card image does not bump the global image revision");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});
