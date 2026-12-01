/**
 * R8 characterization for keyed card reconciliation (plan order 23).
 *
 * One changed note must not churn the DOM of unaffected cards, their pins, labels or stamps;
 * changed-card attachments are still keyed exactly once. The same pass must build the card-box
 * map once, and a projected legacy stamp keeps the marker that suppresses the canonical slot.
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
const gm = makeUser("R8Order23GM00001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
foundry.utils.cleanHTML = html => html;

const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");

const STAMP = (labelId, noteId) => ({
  [labelId]: {
    noteId,
    stamp: "compass",
    color: "#7a2e2e",
    corner: "top-right",
    x: 0.85,
    y: 0.15,
    size: 24,
    hidden: false
  }
});

function mount(board) {
  const canvas = new JournalCanvas({ onSelectNote() {} });
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800, x: 0, y: 0
  });
  document.body.append(canvas.root);
  canvas.pinsEnabled = true;
  canvas.update(board.notes, board.layout);
  return canvas;
}

function pinMap(canvas, noteId) {
  const map = new Map();
  for (const pin of canvas.pinLayer.querySelectorAll(`[data-note-id="${noteId}"][data-anchor-id]`)) {
    map.set(pin.dataset.anchorId, pin);
  }
  return map;
}

const stampFor = (canvas, noteId) =>
  canvas.cardEls.get(noteId).querySelector(":scope > .jn-card-stamps > .jn-stamp");

test("one changed card keeps every unaffected card, pin, label, stamp and link node", () => {
  const board = makePerfBoard({ noteCount: 3, linkCount: 2, pinCount: 0, stampCount: 0 });
  board.layout.labels = {
    ...STAMP("R8Order23StampA1", board.notes[0]._id),
    ...STAMP("R8Order23StampB1", board.notes[1]._id),
    R8Order23FreeLabel: { text: "Board label", x: 20, y: 30, size: 14, color: "" }
  };
  const canvas = mount(board);
  try {
    const noteA = board.notes[0]._id;
    const noteB = board.notes[1]._id;
    const noteC = board.notes[2]._id;

    const cards = new Map(canvas.cardEls);
    const pinsA = pinMap(canvas, noteA);
    const pinsB = pinMap(canvas, noteB);
    const pinsC = pinMap(canvas, noteC);
    const stampsA = stampFor(canvas, noteA);
    const stampsB = stampFor(canvas, noteB);
    const label = canvas.labelEls.get("R8Order23FreeLabel");
    const linkGroup = canvas.svg.querySelector(`g[data-id="${board.notes[0].system.links[0].id}"]`);
    assert.ok(stampsA && stampsB, "both attached legacy stamps rendered");
    assert.ok(label && linkGroup, "the free label and first thread rendered");

    let builds = 0;
    const original = canvas.cards.boxMap;
    canvas.cards.boxMap = (...args) => {
      if (!canvas.boxMapCache) builds += 1;
      return original(...args);
    };

    const changed = board.notes[0];
    changed.system.body = `${changed.system.body}\n\nRemote edit`;
    changed.system.revision = 1;
    canvas.update(board.notes, board.layout);

    assert.equal(builds, 1, "one geometry pass builds one card-box map");
    assert.equal(canvas.cardEls.get(noteA), cards.get(noteA),
      "the changed card keeps its root element");
    assert.equal(canvas.cardEls.get(noteB), cards.get(noteB));
    assert.equal(canvas.cardEls.get(noteC), cards.get(noteC));

    // Unaffected cards keep their attachment DOM identity, including the legacy stamp.
    for (const [anchorId, pin] of pinsB) {
      assert.equal(pinMap(canvas, noteB).get(anchorId), pin,
        `unchanged card B pin ${anchorId} keeps its node`);
    }
    for (const [anchorId, pin] of pinsC) {
      assert.equal(pinMap(canvas, noteC).get(anchorId), pin,
        `unchanged card C pin ${anchorId} keeps its node`);
    }
    assert.equal(stampFor(canvas, noteB), stampsB, "an unrelated stamp keeps its image node");
    assert.equal(canvas.labelEls.get("R8Order23FreeLabel"), label,
      "a free label keeps its element identity");
    assert.equal(canvas.svg.querySelector(`g[data-id="${board.notes[0].system.links[0].id}"]`), linkGroup,
      "a body-only change reuses the existing thread group");

    // The changed card's attachments are reconciled by key: one node per anchor/label.
    const changedPins = pinMap(canvas, noteA);
    assert.deepEqual([...changedPins.keys()].sort(), [...pinsA.keys()].sort(),
      "the changed card exposes the same attached-pin keys");
    assert.equal(changedPins.size, pinsA.size, "no attached pin is duplicated");
    const changedStamps = canvas.cardEls.get(noteA)
      .querySelectorAll(":scope > .jn-card-stamps > .jn-stamp");
    assert.equal(changedStamps.length, 1, "the changed card has exactly one legacy stamp");
    assert.equal(changedStamps[0].dataset.stampLabelId, "R8Order23StampA1");
    assert.equal(canvas.cardEls.get(noteA).dataset.jnLegacyStamp, "1",
      "the legacy-stamp identity marker survives the rerender");
    assert.equal(canvas.cardEls.get(noteA).dataset.sealCorner, "top-right",
      "the legacy seal corner survives the rerender");
    // Canonical-slot suppression for a projected legacy label is covered by
    // tests/appearance-stamp-paint.test.mjs ("legacy labels keep their stored corner and win
    // until the label is gone"). This fixture has no canonical stamp resolver, so counting
    // slot children here would only repeat the legacy-image assertion without exercising it.
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("a changed card reconciles its attached label and link set by key without churning other cards", () => {
  const board = makePerfBoard({ noteCount: 3, linkCount: 2, pinCount: 0, stampCount: 0 });
  const noteA = board.notes[0]._id;
  const noteB = board.notes[1]._id;
  const noteC = board.notes[2]._id;
  const oldLabelId = "R8Order23LabelA1";
  const newLabelId = "R8Order23LabelA2";
  board.layout.labels = {
    ...STAMP(oldLabelId, noteA),
    ...STAMP("R8Order23LabelB1", noteB),
    R8Order23FreeLabel: { text: "Board label", x: 20, y: 30, size: 14, color: "" }
  };
  const canvas = mount(board);
  try {
    const cards = new Map(canvas.cardEls);
    const pinsB = pinMap(canvas, noteB);
    const pinsC = pinMap(canvas, noteC);
    const stampB = stampFor(canvas, noteB);
    const stampOldA = stampFor(canvas, noteA);
    const freeLabel = canvas.labelEls.get("R8Order23FreeLabel");
    const oldLink = board.notes[0].system.links[0];
    const oldLinkId = oldLink.id;
    const oldGroup = canvas.svg.querySelector(`g[data-id="${oldLinkId}"]`);
    assert.ok(stampB && stampOldA && freeLabel && oldGroup, "initial attachments rendered");

    const newLink = { ...oldLink, id: "R8Order23LinkA2", targetId: noteC };
    board.notes[0].system.links = [newLink];
    delete board.layout.labels[oldLabelId];
    board.layout.labels[newLabelId] = {
      noteId: noteA, stamp: "skull", color: "#3b5b7a", corner: "bottom-left",
      x: 0.15, y: 0.85, size: 28, hidden: false
    };
    canvas.update(board.notes, board.layout);

    // Unaffected cards keep their roots and attachment nodes across the changed card's render.
    assert.equal(canvas.cardEls.get(noteB), cards.get(noteB));
    assert.equal(canvas.cardEls.get(noteC), cards.get(noteC));
    for (const [anchorId, pin] of pinsB) {
      assert.equal(pinMap(canvas, noteB).get(anchorId), pin,
        `unchanged card B pin ${anchorId} keeps its node`);
    }
    for (const [anchorId, pin] of pinsC) {
      assert.equal(pinMap(canvas, noteC).get(anchorId), pin,
        `unchanged card C pin ${anchorId} keeps its node`);
    }
    assert.equal(stampFor(canvas, noteB), stampB, "an unrelated attached label keeps its image node");
    assert.equal(canvas.labelEls.get("R8Order23FreeLabel"), freeLabel,
      "a free label keeps its element identity");

    // The changed card root survives; its attached label is keyed exactly once by the new id.
    const cardA = canvas.cardEls.get(noteA);
    assert.equal(cardA, cards.get(noteA), "the changed card keeps its root element");
    const stampsA = cardA.querySelectorAll(":scope > .jn-card-stamps > .jn-stamp");
    assert.equal(stampsA.length, 1, "the changed card has one attached label node");
    assert.equal(stampsA[0].dataset.stampLabelId, newLabelId);
    assert.notEqual(stampsA[0], stampOldA, "the changed label key produced a new image node");
    assert.equal(stampOldA.isConnected, false, "the removed label node is detached");
    assert.equal(cardA.querySelector(`[data-stamp-label-id="${oldLabelId}"]`), null,
      "the old label key is not left behind");
    assert.equal(cardA.dataset.jnLegacyStamp, "1");
    assert.equal(cardA.dataset.sealCorner, "bottom-left",
      "the changed label corner is applied");

    // Link nodes are keyed by link id: the removed thread is gone, the replacement is present,
    // and every live link has exactly one group and one hit path.
    const expectedLinkIds = board.notes
      .flatMap(note => (note.system.links ?? []).map(link => link.id))
      .sort();
    assert.deepEqual([...canvas.linkGroupEls.keys()].sort(), expectedLinkIds,
      "thread groups reconcile to the new link set");
    assert.deepEqual([...canvas.linkHitEls.keys()].sort(), expectedLinkIds,
      "hit paths reconcile to the new link set");
    assert.deepEqual([...canvas.threads.keys()].sort(), expectedLinkIds,
      "thread state reconciles to the new link set");
    for (const id of expectedLinkIds) {
      assert.equal(canvas.svg.querySelectorAll(`g[data-id="${id}"]`).length, 1,
        `link ${id} has exactly one thread group`);
      assert.equal(canvas.linkHits.querySelectorAll(`[data-id="${id}"]`).length, 1,
        `link ${id} has exactly one hit path`);
    }
    assert.equal(oldGroup.isConnected, false, "the removed link group is detached");
    assert.equal(canvas.svg.querySelector(`g[data-id="${oldLinkId}"]`), null,
      "the removed link key has no stale group");
    assert.equal(canvas.linkHits.querySelector(`[data-id="${oldLinkId}"]`), null,
      "the removed link key has no stale hit path");
    assert.equal(canvas.linksById.has(oldLinkId), false);
    assert.equal(canvas.linksById.get(newLink.id)?.sourceId, noteA);
    assert.equal(canvas.linksById.get(newLink.id)?.targetId, noteC);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("changed-card attachment keys do not churn unaffected cards on a pin-style change", () => {
  const board = makePerfBoard({ noteCount: 3, linkCount: 0, pinCount: 0, stampCount: 0 });
  const canvas = mount(board);
  try {
    const noteB = board.notes[1]._id;
    const beforePins = pinMap(canvas, noteB);
    const beforeCard = canvas.cardEls.get(noteB);
    board.notes[0].system.attachment = {
      ...board.notes[0].system.attachment,
      pinStyle: "brass"
    };
    canvas.update(board.notes, board.layout);
    assert.equal(canvas.cardEls.get(noteB), beforeCard,
      "a pin-style change on card A does not re-render card B");
    for (const [anchorId, pin] of beforePins) {
      assert.equal(pinMap(canvas, noteB).get(anchorId), pin,
        `card B pin ${anchorId} is untouched`);
    }
    assert.equal(canvas.cardEls.get(board.notes[0]._id).dataset.pinStyle, "brass",
      "the changed card's pin style is applied");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});
