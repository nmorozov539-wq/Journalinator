/**
 * Stage 5 canonical stamp picker.
 *
 * The note stamp menu becomes an immediate-write artwork grid, ink well and size slider when
 * the host supplies stamp callbacks and the appearance facade. The legacy color/corner picker
 * remains exactly as-is when those seams are absent.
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
const gm = makeUser("StampPickerGM001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
const { registerSocket } = await import("../scripts/socket.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { renderStamp } = await import("../scripts/appearance/render/stamp.mjs");
const { STAMP_COLORS, STAMP_IDS } = await import("../scripts/stamps.mjs");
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

const definitions = [
  {
    schemaVersion: 1, id: "journalinator:stamp-skull", provider: "journalinator",
    kind: "stamp", label: "Skull", defaults: { asset: { src: "stamps/skull.webp" }, size: 108 }
  },
  {
    schemaVersion: 1, id: "test:swatch-red", provider: "test",
    kind: "swatch", label: "Test red", defaults: { color: "#ff0000" }
  },
  {
    schemaVersion: 1, id: "test:swatch-blue", provider: "test",
    kind: "swatch", label: "Test blue", defaults: { color: "#0000ff" }
  }
];
const facade = {
  renderers: { renderStamp: input => renderStamp(input) },
  definitions: {
    get(kind, id) {
      return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
    },
    list({ kind } = {}) {
      return definitions.filter(definition => !kind || definition.kind === kind);
    }
  }
};

const makeNote = id => ({
  _id: id,
  name: `jn-note-${id}`,
  system: { body: "# Stamp", layout: "plain", skin: SKIN, authorId: gm.id, links: [], attachment: {} }
});
const layoutFor = (note, labels = {}) => ({
  cards: {
    [note._id]: {
      x: 10, y: 20, rotation: 0, anchors: {},
      sizing: { mode: "manual", width: 320, minHeight: 240 }
    }
  },
  labels, pins: {}, pinLinks: {}
});

function makeCanvas({ canonical = true, resolver = () => null } = {}) {
  const updates = [];
  const callbacks = {
    onSelectNote() {},
    ...(canonical ? {
      resolveStampAppearance: noteId => resolver(noteId),
      onUpdateStampAppearance(noteId, fields, context) {
        updates.push({ noteId, fields, context });
        return Promise.resolve();
      }
    } : {})
  };
  const canvas = new JournalCanvas(callbacks);
  if (canonical) canvas.setAppearance(facade, null);
  canvas.pinsEnabled = false;
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => fakeRect(1200, 800);
  return { canvas, updates };
}

function cleanup(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

function openPicker(canvas, noteId) {
  const trigger = document.createElement("button");
  trigger.getBoundingClientRect = () => ({
    left: 50, top: 60, right: 100, bottom: 80, width: 50, height: 20, x: 50, y: 60
  });
  document.body.append(trigger);
  canvas.openStampPicker(noteId, trigger);
  return canvas.root.querySelector(".jn-context-menu");
}

const click = target => target.dispatchEvent(new MouseEvent("click", {
  bubbles: true, cancelable: true, button: 0
}));
const flush = () => new Promise(resolve => setImmediate(resolve));

test("Set as default enables an unstamped note's working default and waits for acknowledgement", async () => {
  const note = makeNote("StampDefaultUnset");
  const { canvas, updates } = makeCanvas({ resolver: () => null });
  const writes = [];
  let acknowledge;
  canvas.callbacks.resolveStampDefault = () => stampValue({
    definitionId: "journalinator:stamp-compass", ink: literal(STAMP_COLORS.blue), size: 180
  });
  canvas.callbacks.onUpdateStampDefault = fields => {
    writes.push(fields);
    return new Promise(resolve => { acknowledge = resolve; });
  };
  canvas.update([note], layoutFor(note));
  const menu = openPicker(canvas, note._id);
  assert.equal(menu.querySelector("[data-stamp-size]").value, "180");
  const button = menu.querySelector('[data-action="default-stamp"]');
  const noticesBefore = env.notifications.length;
  click(button);
  assert.deepEqual(writes, [{
    enabled: true,
    definitionId: "journalinator:stamp-compass",
    ink: literal(STAMP_COLORS.blue),
    size: 180
  }]);
  assert.equal(button.disabled, true);
  assert.equal(menu.style.display, "flex", "the picker stays open until the write succeeds");
  assert.equal(env.notifications.length, noticesBefore);
  assert.equal(updates.length, 0, "setting a future default does not restyle this note");

  acknowledge(true);
  await flush();
  assert.equal(menu.style.display, "none");
  assert.equal(env.notifications.slice(noticesBefore).filter(([level]) => level === "info").length, 1);
  cleanup(canvas);
});

test("Set as default keeps the picker open and never claims a rejected or failed write", async () => {
  const note = makeNote("StampDefaultFailure");
  const { canvas } = makeCanvas({ resolver: () => stampValue() });
  let response = false;
  const writes = [];
  canvas.callbacks.onUpdateStampDefault = fields => {
    writes.push(fields);
    if (response === "throw") throw new Error("simulated failure");
    return Promise.resolve(response);
  };
  canvas.update([note], layoutFor(note));
  const menu = openPicker(canvas, note._id);
  const noticesBefore = env.notifications.length;
  const button = menu.querySelector('[data-action="default-stamp"]');
  click(button);
  await flush();
  assert.equal(menu.style.display, "flex");
  assert.equal(button.disabled, false);
  assert.equal(env.notifications.slice(noticesBefore).filter(([level]) => level === "info").length, 0);

  response = "throw";
  click(button);
  await flush();
  assert.equal(menu.style.display, "flex");
  assert.equal(writes.length, 2);
  assert.equal(env.notifications.slice(noticesBefore).filter(([level]) => level === "warn").length, 2);
  cleanup(canvas);
});

test("artwork grid writes a complete enabled snapshot and closes", () => {
  const note = makeNote("StampPickerArt");
  const { canvas, updates } = makeCanvas({
    resolver: () => stampValue({ size: 160, ink: literal(STAMP_COLORS.gold) })
  });
  canvas.update([note], layoutFor(note));
  const menu = openPicker(canvas, note._id);

  const selected = menu.querySelector('[data-stamp-definition="journalinator:stamp-skull"]');
  assert.equal(selected.getAttribute("aria-pressed"), "true", "current canonical definition is selected");
  assert.equal(menu.querySelectorAll("[data-stamp-definition]").length, STAMP_IDS.length);

  click(menu.querySelector('[data-stamp-definition="journalinator:stamp-compass"]'));
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0], {
    noteId: note._id,
    fields: {
      enabled: true,
      definitionId: "journalinator:stamp-compass",
      ink: { type: "literal", value: STAMP_COLORS.gold },
      size: 160
    },
    context: {}
  });
  assert.equal(menu.style.display, "none", "choosing artwork closes the picker");
  assert.equal(menu.innerHTML, "");

  cleanup(canvas);
});

test("ink well accepts native color and registry swatches as literal ink", () => {
  const note = makeNote("StampPickerInk");
  const { canvas, updates } = makeCanvas({ resolver: () => stampValue({ size: 160 }) });
  canvas.update([note], layoutFor(note));
  const menu = openPicker(canvas, note._id);

  const native = menu.querySelector("[data-stamp-ink]");
  assert.ok(native, "the ink well has a native color input");
  assert.equal(native.value, STAMP_COLORS.red);
  assert.ok(menu.querySelectorAll("[data-stamp-swatch]").length >= 2,
    "built-in registry swatches accompany the native well");
  assert.equal(menu.querySelectorAll("[data-stamp-color]").length, 0,
    "the legacy fixed palette is not the canonical ink control");

  native.value = "#112233";
  native.dispatchEvent(new Event("change", { bubbles: true }));
  assert.deepEqual(updates.at(-1).fields, {
    enabled: true,
    definitionId: "journalinator:stamp-skull",
    ink: { type: "literal", value: "#112233" },
    size: 160
  });

  click(menu.querySelector('[data-stamp-swatch="test:swatch-blue"]'));
  assert.deepEqual(updates.at(-1).fields, {
    enabled: true,
    definitionId: "journalinator:stamp-skull",
    ink: { type: "literal", value: "#0000ff" },
    size: 160
  });
  assert.equal(menu.style.display, "flex", "ink changes keep the picker open");

  cleanup(canvas);
});

test("size slider defaults to 108, previews locally and writes one integer snapshot on change", () => {
  const note = makeNote("StampPickerSize");
  const { canvas, updates } = makeCanvas({ resolver: () => null });
  canvas.update([note], layoutFor(note));
  const menu = openPicker(canvas, note._id);

  const slider = menu.querySelector("[data-stamp-size]");
  const readout = menu.querySelector("[data-stamp-size-value]");
  assert.ok(slider);
  assert.equal(slider.min, "8");
  assert.equal(slider.max, "512");
  assert.equal(slider.value, "108", "the default stamp size is 108");
  assert.equal(readout.textContent, "108");

  slider.value = "300";
  slider.dispatchEvent(new Event("input", { bubbles: true }));
  assert.equal(updates.length, 0, "dragging the slider does not write on every input");
  assert.equal(readout.textContent, "300", "the readout previews locally");

  slider.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].fields, {
    enabled: false,
    definitionId: null,
    ink: { type: "literal", value: STAMP_COLORS.red },
    size: 300
  });
  assert.equal(Number.isInteger(updates[0].fields.size), true);

  cleanup(canvas);
});

test("remove disables the stamp and passes the projected legacy label to the host", () => {
  const note = makeNote("StampPickerRemove");
  const labelId = "legacy-remove";
  const layout = layoutFor(note, {
    [labelId]: { noteId: note._id, stamp: "skull", corner: "top-right", color: STAMP_COLORS.blue }
  });
  const { canvas, updates } = makeCanvas({
    resolver: () => stampValue({ legacyLabelId: labelId, size: 108 })
  });
  canvas.update([note], layout);
  const menu = openPicker(canvas, note._id);

  click(menu.querySelector('[data-action="remove-stamp"]'));
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0], {
    noteId: note._id,
    fields: {
      enabled: false,
      definitionId: null,
      ink: { type: "literal", value: STAMP_COLORS.red },
      size: 108
    },
    context: { legacyLabelId: labelId }
  });
  assert.equal(menu.style.display, "none");

  cleanup(canvas);
});

test("a saved-but-missing definition shows a warning tile and is not painted", () => {
  const note = makeNote("StampPickerMissing");
  const { canvas } = makeCanvas({
    resolver: () => stampValue({
      definitionId: "ext:gone-stamp",
      asset: { src: "stamps/gone.webp", status: "ready" }
    })
  });
  canvas.update([note], layoutFor(note));

  assert.equal(canvas.cardEls.get(note._id).querySelector(".jn-ap-stamp"), null);
  const menu = openPicker(canvas, note._id);
  const warning = menu.querySelector("[data-stamp-unavailable]");
  assert.ok(warning, "the unavailable saved definition is visible in the picker");
  assert.equal(warning.dataset.stampUnavailable, "ext:gone-stamp");
  assert.match(warning.textContent, /ext:gone-stamp/, "the retained stored ID is shown");
  assert.ok(menu.querySelector('[data-stamp-picker="canonical"]'));

  cleanup(canvas);
});

test("the canonical picker renders no corner control", () => {
  const note = makeNote("StampPickerNoCorner");
  const { canvas } = makeCanvas({ resolver: () => stampValue() });
  canvas.update([note], layoutFor(note));
  const menu = openPicker(canvas, note._id);

  assert.equal(menu.querySelectorAll("[data-stamp-corner]").length, 0);
  assert.equal(menu.querySelector(".jn-stamp-corners"), null);
  assert.equal(menu.querySelector('[data-stamp-picker="canonical"]') !== null, true);

  cleanup(canvas);
});

test("without callbacks the legacy color/corner picker still renders", () => {
  const note = makeNote("StampPickerLegacy");
  const labelId = "legacy-picker";
  const layout = layoutFor(note, {
    [labelId]: { noteId: note._id, stamp: "compass", corner: "bottom-left", color: STAMP_COLORS.gold }
  });
  const { canvas, updates } = makeCanvas({ canonical: false });
  canvas.update([note], layout);
  const menu = openPicker(canvas, note._id);

  assert.equal(menu.querySelector(".jn-stamp-corners") !== null, true);
  assert.equal(menu.querySelectorAll("[data-stamp-corner]").length, 4);
  assert.equal(menu.querySelectorAll("[data-stamp]").length, STAMP_IDS.length);
  assert.equal(menu.querySelectorAll("[data-stamp-color]").length, Object.keys(STAMP_COLORS).length);
  assert.equal(menu.querySelector("[data-stamp-picker]"), null);
  assert.equal(menu.querySelectorAll("[data-stamp-definition]").length, 0);
  assert.equal(menu.querySelector("[data-stamp-ink]"), null);
  assert.equal(menu.querySelector("[data-stamp-size]"), null);
  assert.equal(updates.length, 0);

  cleanup(canvas);
});
