/**
 * Stage 5 canonical note stamp paint.
 *
 * Canonical stamps are decoration-only descendants of the card root. They paint through
 * `appearance.renderers.renderStamp` in the fixed bottom-right slot, keep the projected legacy
 * label (and its stored corner) authoritative until the host removes it, and never enter note
 * measurement, selection or hit geometry.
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
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("StampPaintGM0001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
const { registerSocket } = await import("../scripts/socket.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { renderStamp } = await import("../scripts/appearance/render/stamp.mjs");
const { STAMP_COLORS } = await import("../scripts/stamps.mjs");
registerSocket();

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const fakeRect = (w, h) => ({ left: 0, top: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0 });

const literal = value => ({ type: "literal", value });
const stampValue = overrides => ({
  enabled: true,
  definitionId: "journalinator:stamp-skull",
  ink: literal(STAMP_COLORS.red),
  size: 108,
  asset: { src: "modules/fvtt-journalinator/assets/stamps/skull.webp", status: "ready" },
  ...overrides
});

const makeNote = id => ({
  _id: id,
  name: `jn-note-${id}`,
  system: { body: "# Stamp", layout: "plain", skin: SKIN, authorId: gm.id, links: [], attachment: {} }
});
const manualCard = (x = 10, y = 20) => ({
  x, y, rotation: 0, anchors: {},
  sizing: { mode: "manual", width: 320, minHeight: 240 }
});
const layoutFor = note => ({ cards: { [note._id]: manualCard() }, labels: {}, pins: {}, pinLinks: {} });

function makeCanvas({ canonical = true, resolver = () => null } = {}) {
  const calls = [];
  const facade = {
    renderers: {
      renderStamp(input) {
        calls.push(input);
        return renderStamp(input);
      }
    },
    definitions: {
      get(kind, id) {
        if (kind !== "stamp") return null;
        if (id === "journalinator:stamp-skull") {
          return { id, kind, defaults: { asset: { src: "stamps/skull.webp", status: "ready" } } };
        }
        return null;
      },
      list({ kind } = {}) {
        return kind === "stamp" ? [] : [];
      }
    }
  };
  const canvas = new JournalCanvas({
    onSelectNote() {},
    ...(canonical ? { resolveStampAppearance: noteId => resolver(noteId) } : {})
  });
  if (canonical) canvas.setAppearance(facade, null);
  canvas.pinsEnabled = false;
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => fakeRect(1200, 800);
  return { canvas, calls };
}

function cleanup(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

function pointer(target, type, x = 20, y = 20) {
  target.dispatchEvent(new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0
  }));
}

const stampGroup = canvas => canvas.root.querySelector(".jn-card-canonical-stamp .jn-ap-stamp");

test("a canonical stamp paints through renderStamp in the fixed bottom-right slot", () => {
  const note = makeNote("StampPaintA");
  const notes = [note];
  const layout = layoutFor(note);
  let value = stampValue();
  const { canvas, calls } = makeCanvas({ resolver: () => value });
  canvas.update(notes, layout);

  const card = canvas.cardEls.get(note._id);
  const slot = card.querySelector(".jn-card-canonical-stamp");
  assert.ok(slot, "every card has a canonical stamp slot");
  assert.equal(slot.parentElement, card, "the slot hangs off the card root");
  assert.equal(slot.closest(".jn-card-paper"), null, "the slot is outside the paper");
  assert.equal(slot.closest(".jn-note-body"), null, "the slot is outside the measured body");
  assert.equal(slot.getAttribute("aria-hidden"), "true");
  assert.equal(slot.style.position, "absolute");
  assert.equal(slot.style.pointerEvents, "none");
  assert.equal(slot.style.overflow, "visible");
  assert.equal(slot.getAttribute("viewBox"), "222 148 108 108", "the viewBox follows the stamp box");
  assert.equal(slot.style.right,'-10px');assert.equal(slot.style.bottom,'-16px');
  assert.equal(slot.style.width,'108px');assert.equal(slot.style.height,'108px');

  const group = stampGroup(canvas);
  assert.ok(group, "renderStamp output is mounted");
  assert.equal(group.getAttribute("transform"), "translate(222 148)",
    "320 + 10 - 108 and 240 + 16 - 108");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slot, { width: 320, height: 240, corner: "bottom-right" });
  assert.equal(calls[0].appearance.size, 108);

  // Size changes keep the fixed outer corner and shift the inward origin by the size delta.
  value = stampValue({ size: 60 });
  canvas.update(notes, layout);
  const resized = stampGroup(canvas);
  assert.equal(resized.getAttribute("transform"), "translate(270 196)",
    "320 + 10 - 60 and 240 + 16 - 60");
  assert.equal(calls.at(-1).slot.corner, "bottom-right", "no corner control influences paint");
  assert.equal(slot.style.right,'-10px');assert.equal(slot.style.bottom,'-16px');
  assert.equal(slot.style.width,'60px');assert.equal(slot.style.height,'60px');

  cleanup(canvas);
});

test("legacy labels keep their stored corner and win until the label is gone", () => {
  const note = makeNote("StampLegacyA");
  const notes = [note];
  const labelId = "legacy-stamp-label";
  const layout = {
    ...layoutFor(note),
    labels: {
      [labelId]: {
        noteId: note._id,
        stamp: "skull",
        corner: "top-left",
        color: STAMP_COLORS.red
      }
    }
  };
  let resolverValue = stampValue({ legacyLabelId: labelId });
  const { canvas, calls } = makeCanvas({ resolver: () => resolverValue });
  canvas.update(notes, layout);

  const card = canvas.cardEls.get(note._id);
  const legacyImage = card.querySelector(".jn-card-stamps .jn-stamp");
  assert.ok(legacyImage, "the projected legacy image is still painted");
  assert.equal(legacyImage.dataset.sealCorner, "top-left");
  assert.equal(card.dataset.sealCorner, "top-left", "the stored visual corner is preserved");
  assert.equal(stampGroup(canvas), null, "the canonical renderer does not also paint");
  assert.equal(calls.length, 0, "renderStamp is not called while legacyLabelId exists");

  // The host removes the label after the first canonical write; only then does canonical paint.
  resolverValue = stampValue();
  canvas.update(notes, { ...layout, labels: {} });
  assert.equal(canvas.cardEls.get(note._id).querySelector(".jn-card-stamps .jn-stamp"), null);
  assert.ok(stampGroup(canvas), "a resolve without legacyLabelId uses the canonical stamp");
  assert.equal(calls.length, 1);

  cleanup(canvas);
});

test("missing definitions and assets paint nothing and retain the stored ID", () => {
  const note = makeNote("StampMissingA");
  const notes = [note];
  const layout = layoutFor(note);
  let value = stampValue({
    definitionId: "ext:missing-stamp",
    missing: true,
    asset: null
  });
  const { canvas, calls } = makeCanvas({ resolver: () => value });
  canvas.update(notes, layout);

  const slot = canvas.cardEls.get(note._id).querySelector(".jn-card-canonical-stamp");
  assert.equal(stampGroup(canvas), null, "no substitute square or fallback art is painted");
  assert.equal(canvas.cardEls.get(note._id).querySelector(".jn-card-stamps .jn-stamp"), null);
  assert.equal(slot.dataset.stampDefinition, "ext:missing-stamp", "the stored ID is retained");
  assert.equal(slot.dataset.stampMissing, "true");
  assert.equal(slot.children.length, 0);
  assert.equal(calls.length, 0, "the renderer is not asked to substitute missing art");

  value = stampValue({ asset: null });
  canvas.update(notes, layout);
  const assetless = canvas.cardEls.get(note._id).querySelector(".jn-card-canonical-stamp");
  assert.equal(stampGroup(canvas), null);
  assert.equal(assetless.dataset.stampDefinition, "journalinator:stamp-skull");
  assert.equal(assetless.dataset.stampMissing, "true");
  assert.equal(assetless.querySelector("rect"), null, "no ink rectangle is fabricated");
  assert.equal(calls.length, 0);

  cleanup(canvas);
});

test("stamps stay outside auto/manual measurement, hit geometry and selection", () => {
  const manual = makeNote("StampGeometryManual");
  const auto = makeNote("StampGeometryAuto");
  const notes = [manual, auto];
  const autoCard = {
    x: 360, y: 20, rotation: 0, anchors: {},
    sizing: { mode: "auto", width: null, minHeight: null }
  };
  const layout = {
    cards: {
      [manual._id]: manualCard(),
      [auto._id]: autoCard
    },
    labels: {}, pins: {}, pinLinks: {}
  };

  const without = makeCanvas({ canonical: false });
  without.canvas.update(notes, layout);
  const plainManual = without.canvas.cardEls.get(manual._id);
  const plainAuto = without.canvas.cardEls.get(auto._id);

  const withStamp = makeCanvas({ resolver: () => stampValue() });
  withStamp.canvas.update(notes, layout);
  const stampedManual = withStamp.canvas.cardEls.get(manual._id);
  const stampedAuto = withStamp.canvas.cardEls.get(auto._id);
  assert.ok(stampGroup(withStamp.canvas), "the comparison card actually paints a stamp");

  for (const [manualBox, stampedBox] of [
    [plainManual, stampedManual],
    [plainAuto, stampedAuto]
  ]) {
    const id = manualBox.dataset.id;
    assert.deepEqual(withStamp.canvas.cardBox(id), without.canvas.cardBox(id));
    assert.equal(stampedBox.style.width, manualBox.style.width);
    assert.equal(stampedBox.style.minHeight, manualBox.style.minHeight);
  }
  assert.deepEqual(withStamp.canvas.cardBox(manual._id),
    { x: 10, y: 20, w: 320, h: 240, rotation: 0 });
  assert.ok(withStamp.canvas.cardBox(auto._id).w > 0 && withStamp.canvas.cardBox(auto._id).h > 0,
    "the automatic card was measured in both canvases");

  pointer(stampedManual, "pointerdown");
  pointer(stampedManual, "pointerup");
  pointer(plainManual, "pointerdown");
  pointer(plainManual, "pointerup");
  assert.equal(withStamp.canvas.selectedNoteId, manual._id);
  assert.equal(without.canvas.selectedNoteId, manual._id);
  assert.equal(stampedManual.classList.contains("selected"), true);
  assert.equal(plainManual.classList.contains("selected"), true);
  assert.deepEqual(withStamp.canvas.cardBox(manual._id),
    { x: 10, y: 20, w: 320, h: 240, rotation: 0 },
    "selection uses the same card rectangle with or without a stamp");
  assert.equal(stampedManual.querySelectorAll("[data-stamp-corner]").length, 0,
    "the canonical path renders no corner control");

  cleanup(withStamp.canvas);
  cleanup(without.canvas);
});

test("without canonical callbacks the legacy stamp path is byte-for-byte unchanged", () => {
  const note = makeNote("StampLegacyFallback");
  const notes = [note];
  const labelId = "legacy-fallback";
  const layout = {
    ...layoutFor(note),
    labels: {
      [labelId]: {
        noteId: note._id,
        stamp: "compass",
        corner: "bottom-left",
        color: STAMP_COLORS.gold
      }
    }
  };
  const { canvas, calls } = makeCanvas({ canonical: false });
  canvas.update(notes, layout);

  const card = canvas.cardEls.get(note._id);
  const legacyImage = card.querySelector(".jn-card-stamps .jn-stamp");
  assert.ok(legacyImage);
  assert.equal(legacyImage.dataset.stampLabelId, labelId);
  assert.equal(legacyImage.dataset.sealCorner, "bottom-left");
  assert.equal(card.dataset.sealCorner, "bottom-left");
  const slot = card.querySelector(".jn-card-canonical-stamp");
  assert.equal(slot.children.length, 0, "no canonical paint occurs");
  assert.equal(slot.hasAttribute("data-stamp-definition"), false);
  assert.equal(calls.length, 0);

  cleanup(canvas);
});
