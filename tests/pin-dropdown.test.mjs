import { test } from "node:test";
import assert from "node:assert/strict";
import { manifestCss } from "./style-files.mjs";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true, url: "http://localhost/"
});
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) if (dom.window[key]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("PinDropGM00000001", { isGM: true, name: "GM" });
const player = makeUser("PinDropPlayer0001", { name: "Player" });
gm.color = "#3366cc";
player.color = "#cc3366";
const env = installFoundry({ user: gm, users: [gm, player] });
await makeContainers(env);
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { renderPin } = await import("../scripts/appearance/render/pin.mjs");
const { resolvePin } = await import("../scripts/appearance/resolve/pin.mjs");
const { builtinDefinitions } = await import("../scripts/appearance/builtins.mjs");
const { boardPinRef, pinRef } = await import("../scripts/board-pins.mjs");

const definitions = [...builtinDefinitions()];
const registry = {
  get(kind, id) {
    return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
  }
};
const facade = {
  renderers: { renderPin: input => renderPin(input) },
  definitions: {
    list({ kind } = {}) {
      return definitions.filter(definition => !kind || definition.kind === kind)
        .map(definition => ({ ...definition }));
    },
    get(kind, id) {
      return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
    }
  }
};
const colors = new Map([[gm.id, gm.color], [player.id, player.color]]);
const resolveValue = (raw, creatorPlayerId = null) => resolvePin(raw, {
  registry, playerColorFor: id => colors.get(id), creatorPlayerId
}).value;

let promptValue = null;
let confirmValue = true;
const promptCalls = [];
const confirmCalls = [];
foundry.applications = { api: { DialogV2: {
  prompt: async options => { promptCalls.push(options); return promptValue; },
  confirm: async options => { confirmCalls.push(options); return confirmValue; },
  wait: async () => null
} } };
foundry.utils.escapeHTML = value => String(value ?? "").replace(/[&<>"']/g, ch => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
}[ch]));

const presetStore = new Map();
const presetService = {
  list: () => [...presetStore.values()].map(preset => structuredClone(preset)),
  get: id => presetStore.has(id) ? structuredClone(presetStore.get(id)) : null,
  async register(preset) {
    presetStore.set(preset.id, structuredClone(preset));
    return structuredClone(preset);
  },
  async remove(id) {
    return presetStore.delete(id);
  }
};
const appearance = { ...facade, presets: presetService };

const noteA = {
  _id: "pinDropNoteA0001",
  name: "A",
  system: {
    style: "sticky", authorId: gm.id, blocks: [], links: [],
    attachment: { mainPinEnabled: true, pinStyle: "enamel" }
  }
};
const noteB = {
  _id: "pinDropNoteB0001",
  name: "B",
  system: {
    style: "sticky", authorId: gm.id, blocks: [], links: [],
    attachment: { mainPinEnabled: true, pinStyle: "enamel" }
  }
};
const card = (id, x, anchors) => ({
  x, y: 100, rotation: 0,
  sizing: { mode: "manual", width: 200, minHeight: 100 },
  anchors
});
const main = { kind: "main", x: 0.5, y: 0, createdBy: gm.id };
const layout = {
  cards: {
    [noteA._id]: card(noteA._id, 100, {
      main,
      minor: { kind: "minor", x: 0.5, y: 0.5, createdBy: gm.id }
    }),
    [noteB._id]: card(noteB._id, 600, { main })
  },
  labels: {},
  pins: {
    free1: { noteId: "", x: 950, y: 300, isDefault: false },
    free2: { noteId: "", x: 1050, y: 300, isDefault: false },
    owned: { noteId: noteA._id, x: 0.2, y: 0.8, isDefault: false }
  },
  pinLinks: {}
};

const refFor = context => context.attached
  ? pinRef(context.noteId, context.anchorId)
  : boardPinRef(context.pinId);

function makeHarness() {
  const stored = new Map([
    [pinRef(noteA._id, "main"), { definitionId: "journalinator:pin-enamel", playerId: null }],
    [pinRef(noteA._id, "minor"), { definitionId: "journalinator:pin-brass", playerId: gm.id }],
    [boardPinRef("free1"), { definitionId: "journalinator:pin-iron", playerId: null }],
    [boardPinRef("free2"), { definitionId: "journalinator:pin-enamel", playerId: player.id }],
    [boardPinRef("owned"), { definitionId: "journalinator:pin-wood", playerId: player.id }]
  ]);
  const defaultStored = { definitionId: "journalinator:pin-brass", playerId: gm.id };
  const batchWrites = [];
  const singleWrites = [];
  const defaultWrites = [];
  let lockedRef = null;
  const resolveContext = (context, creator = null) => {
    const raw = stored.get(refFor(context)) ?? { definitionId: "journalinator:pin-enamel", playerId: null };
    return { ...resolveValue(raw, creator), definitionId: raw.definitionId ?? null };
  };
  const canvas = new JournalCanvas({
    onSelectNote() {},
    resolvePinAppearance: context => resolveContext(context, context.attached ? gm.id : null),
    resolvePinStored: context => ({ ...(stored.get(refFor(context)) ?? {}) }),
    resolvePinDefault: () => resolveValue(defaultStored, gm.id),
    resolvePinDefaultStored: () => ({ ...defaultStored }),
    onUpdatePinAppearanceBatch(contexts, fields) {
      const refs = contexts.map(refFor);
      batchWrites.push({ contexts, refs, fields: { ...fields } });
      if (lockedRef && refs.includes(lockedRef)) return false;
      for (const ref of refs) stored.set(ref, { ...(stored.get(ref) ?? {}), ...fields });
      return true;
    },
    onUpdatePinAppearance(context, fields) {
      singleWrites.push({ context, fields: { ...fields } });
      stored.set(refFor(context), { ...(stored.get(refFor(context)) ?? {}), ...fields });
      return true;
    },
    onUpdatePinDefault(fields) {
      defaultWrites.push({ ...fields });
      Object.assign(defaultStored, fields);
      return true;
    }
  });
  canvas.setAppearance(appearance, null);
  canvas.pinsEnabled = true;
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800
  });
  canvas.update([noteA, noteB], layout);
  return {
    canvas, stored, defaultStored, batchWrites, singleWrites, defaultWrites,
    lock(ref) { lockedRef = ref; }
  };
}

const event = (target, type, x = 0, y = 0, options = {}) => target.dispatchEvent(
  new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...options
  }));
const clickPin = (canvas, ref, options = {}) => {
  const pin = canvas.pinLayer.querySelector(`[data-pin-ref="${ref}"]`);
  assert.ok(pin, `${ref} renders`);
  event(pin, "pointerdown", 0, 0, options);
  event(pin, "pointerup", 0, 0, options);
  return pin;
};
const popover = canvas => canvas.pinPopoverElement;
const toolbarAnchor = () => {
  const anchor = document.createElement("button");
  anchor.type = "button";
  anchor.getBoundingClientRect = () => ({
    left: 20, top: 20, width: 28, height: 28, right: 48, bottom: 48
  });
  document.body.append(anchor);
  return anchor;
};
const cleanup = (canvas, anchor) => {
  canvas.disconnectGeometry();
  canvas.root.remove();
  anchor?.remove();
};
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test("no selection edits only the viewer placement default", async () => {
  const h = makeHarness();
  const anchor = toolbarAnchor();
  try {
    h.canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    assert.equal(h.canvas.openPinDefaults(anchor), true);
    assert.equal(popover(h.canvas).dataset.mode, "default");
    assert.equal(popover(h.canvas).querySelector(".jn-pin-menu-context").textContent,
      "For new pins");
    assert.ok(popover(h.canvas).querySelector(".jn-pin-menu"));
    assert.ok(popover(h.canvas).querySelector(".jn-pin-save-preset").hidden);

    popover(h.canvas).querySelector('[data-definition-id="journalinator:pin-wood"]').click();
    await tick();
    assert.deepEqual(h.defaultWrites.at(-1), { definitionId: "journalinator:pin-wood" });
    assert.equal(h.batchWrites.length, 0, "future-pin styling never writes a pin target");
    assert.equal(h.singleWrites.length, 0);
    assert.deepEqual(h.stored.get(pinRef(noteA._id, "main")),
      { definitionId: "journalinator:pin-enamel", playerId: null });

    popover(h.canvas).querySelector(`[data-player-id="${player.id}"]`).click();
    await tick();
    assert.deepEqual(h.defaultWrites.at(-1), { playerId: player.id });
    assert.equal(h.batchWrites.length, 0);
  } finally {
    cleanup(h.canvas, anchor);
  }
});

test("one or many selected pins apply atomically through the batch callback and preserve the default", async () => {
  const h = makeHarness();
  const anchor = toolbarAnchor();
  try {
    h.canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    clickPin(h.canvas, pinRef(noteA._id, "main"));
    clickPin(h.canvas, boardPinRef("free1"), { ctrlKey: true });
    assert.equal(h.canvas.getSelectedPinRefs().length, 2);
    assert.equal(h.canvas.openPinDefaults(anchor), true);
    assert.equal(popover(h.canvas).querySelector(".jn-pin-menu-context").textContent,
      "For 2 selected pins");
    assert.equal(h.canvas.getSelectedPinRefs().length, 2,
      "opening the dropdown keeps the selected-pin state");
    assert.equal(popover(h.canvas).querySelector(".jn-pin-save-preset").hidden, true);

    popover(h.canvas).querySelector('[data-definition-id="journalinator:pin-brass"]').click();
    await tick();
    assert.equal(h.batchWrites.length, 1, "one batch write for the entire selection");
    assert.deepEqual(h.batchWrites[0].refs.sort(), [
      pinRef(noteA._id, "main"), boardPinRef("free1")
    ].sort());
    assert.deepEqual(h.batchWrites[0].fields, { definitionId: "journalinator:pin-brass" });
    assert.equal(h.defaultWrites.length, 0, "styling selected pins leaves the future default alone");
    assert.equal(h.stored.get(pinRef(noteA._id, "main")).definitionId, "journalinator:pin-brass");
    assert.equal(h.stored.get(boardPinRef("free1")).definitionId, "journalinator:pin-brass");

    popover(h.canvas).querySelector(`[data-player-id="${player.id}"]`).click();
    await tick();
    assert.deepEqual(h.batchWrites.at(-1).fields, { playerId: player.id });
    assert.equal(h.stored.get(pinRef(noteA._id, "main")).playerId, player.id,
      "main pins are styleable");

    const before = {
      main: { ...h.stored.get(pinRef(noteA._id, "main")) },
      free: { ...h.stored.get(boardPinRef("free1")) }
    };
    h.lock(boardPinRef("free1"));
    popover(h.canvas).querySelector('[data-definition-id="journalinator:pin-iron"]').click();
    await tick();
    assert.deepEqual(h.stored.get(pinRef(noteA._id, "main")), before.main,
      "a locked member rejects the whole batch");
    assert.deepEqual(h.stored.get(boardPinRef("free1")), before.free);
    assert.match(popover(h.canvas).querySelector(".jn-pin-menu-status").textContent,
      /Nothing was changed/);
  } finally {
    cleanup(h.canvas, anchor);
  }
});

test("Save selected pin as preset uses only stored pin inputs and cancel writes nothing", async () => {
  const h = makeHarness();
  const anchor = toolbarAnchor();
  try {
    h.canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    clickPin(h.canvas, boardPinRef("free1"));
    const stored = { ...h.stored.get(boardPinRef("free1")) };
    assert.equal(h.canvas.openPinDefaults(anchor), true);
    const save = popover(h.canvas).querySelector(".jn-pin-save-preset");
    assert.equal(save.hidden, false, "exactly one selected pin offers Save as preset");

    promptValue = "My Iron";
    save.click();
    await tick();
    assert.equal(promptCalls.length, 1);
    const [preset] = [...presetStore.values()];
    assert.ok(preset);
    assert.equal(preset.version, 1);
    assert.match(preset.id, new RegExp(`^user-${gm.id.toLowerCase()}:pin-`));
    assert.equal(preset.label, "My Iron");
    assert.deepEqual(preset.values.pin, stored);
    assert.deepEqual(preset.unset, []);
    for (const key of ["x", "y", "noteId", "anchorId", "pinId", "owner"]) {
      assert.equal(Object.hasOwn(preset.values.pin, key), false);
    }
    assert.ok(popover(h.canvas).querySelector(".jn-pin-preset-list").textContent.includes("My Iron"));

    promptValue = null;
    const count = presetStore.size;
    popover(h.canvas).querySelector(".jn-pin-save-preset").click();
    await tick();
    assert.equal(presetStore.size, count, "cancel writes no preset");

    clickPin(h.canvas, boardPinRef("free2"), { ctrlKey: true });
    h.canvas.closePinPopover();
    h.canvas.openPinDefaults(anchor);
    assert.equal(popover(h.canvas).querySelector(".jn-pin-save-preset").hidden, true,
      "multiple selected pins hide Save as preset");
  } finally {
    promptValue = null;
    presetStore.clear();
    cleanup(h.canvas, anchor);
  }
});

test("personal preset rows render previews, apply, rename, delete and retain missing ids", async () => {
  presetStore.clear();
  presetStore.set("user-pindropgm00000001:pin-1", {
    version: 1,
    id: "user-pindropgm00000001:pin-1",
    label: "Iron preset",
    values: { pin: { definitionId: "journalinator:pin-iron", playerId: null } },
    unset: []
  });
  presetStore.set("user-pindropgm00000001:pin-2", {
    version: 1,
    id: "user-pindropgm00000001:pin-2",
    label: "Gone art",
    values: { pin: { definitionId: "ext:missing-pin", playerId: gm.id } },
    unset: []
  });
  const h = makeHarness();
  const anchor = toolbarAnchor();
  try {
    h.canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    h.canvas.openPinDefaults(anchor);
    const rows = [...popover(h.canvas).querySelectorAll(".jn-pin-preset-row")];
    assert.equal(rows.length, 2, "personal saved pin appearances render second");
    const missing = rows.find(row => row.dataset.presetId.endsWith(":pin-2"));
    assert.ok(missing.querySelector(".jn-pin-style-unavailable"));
    assert.match(missing.textContent, /ext:missing-pin/);
    assert.ok(missing.querySelector(".jn-pin-preview-missing"));
    assert.ok(rows.filter(row => row.dataset.presetId.endsWith(":pin-1"))
      .every(row => row.querySelector(".jn-pin-preview-tile .jn-pin-style-preview")));

    const iron = popover(h.canvas).querySelector(
      '.jn-pin-preset-option[data-preset-id="user-pindropgm00000001:pin-1"]');
    iron.click();
    await tick();
    assert.deepEqual(h.defaultWrites.at(-1),
      { definitionId: "journalinator:pin-iron", playerId: null });
    assert.equal(h.stored.get(pinRef(noteA._id, "main")).definitionId,
      "journalinator:pin-enamel", "selecting a preset in default context does not restyle pins");

    const more = iron.closest(".jn-pin-preset-row").querySelector(".jn-pin-preset-more");
    more.click();
    assert.equal(iron.closest(".jn-pin-preset-row")
      .querySelector(".jn-pin-preset-actions").hidden, false);
    promptValue = "Renamed iron";
    iron.closest(".jn-pin-preset-row").querySelector(".jn-pin-preset-rename").click();
    await tick();
    assert.equal(presetStore.get("user-pindropgm00000001:pin-1").label, "Renamed iron");
    assert.deepEqual(presetStore.get("user-pindropgm00000001:pin-1").values.pin,
      { definitionId: "journalinator:pin-iron", playerId: null }, "rename changes only the label");

    const missingRow = popover(h.canvas).querySelector(
      '.jn-pin-preset-option[data-preset-id="user-pindropgm00000001:pin-2"]')
      .closest(".jn-pin-preset-row");
    missingRow.querySelector(".jn-pin-preset-more").click();
    confirmValue = true;
    const beforeDefaults = h.defaultWrites.length;
    missingRow.querySelector(".jn-pin-preset-delete").click();
    await tick();
    assert.equal(presetStore.has("user-pindropgm00000001:pin-2"), false);
    assert.equal(h.defaultWrites.length, beforeDefaults, "deleting a preset never restyles anything");
  } finally {
    promptValue = null;
    confirmValue = true;
    presetStore.clear();
    cleanup(h.canvas, anchor);
  }
});

test("mixed selections show no false selected type or color and single pins reflect their stored look", () => {
  const h = makeHarness();
  const anchor = toolbarAnchor();
  try {
    h.canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    h.stored.set(pinRef(noteA._id, "main"),
      { definitionId: "journalinator:pin-enamel", playerId: null });
    h.stored.set(boardPinRef("free2"),
      { definitionId: "journalinator:pin-iron", playerId: player.id });
    clickPin(h.canvas, pinRef(noteA._id, "main"));
    clickPin(h.canvas, boardPinRef("free2"), { ctrlKey: true });
    h.canvas.openPinDefaults(anchor);
    assert.equal(popover(h.canvas).querySelectorAll(".jn-pin-style-option.jn-pin-style-selected").length, 0,
      "a mixed type selection does not claim one value");
    assert.equal(popover(h.canvas).querySelector(".jn-pin-creator-color").getAttribute("aria-pressed"),
      "false");
    assert.equal([...popover(h.canvas).querySelectorAll(".jn-pin-player-swatch")]
      .some(swatch => swatch.getAttribute("aria-pressed") === "true"), false);

    h.canvas.closePinPopover();
    h.canvas.clearSelection();
    h.canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    clickPin(h.canvas, boardPinRef("free1"));
    h.canvas.openPinDefaults(anchor);
    assert.equal(popover(h.canvas).querySelector(
      '[data-definition-id="journalinator:pin-iron"]').getAttribute("aria-pressed"), "true");
    assert.equal(popover(h.canvas).querySelector(".jn-pin-creator-color").getAttribute("aria-pressed"),
      "true");
  } finally {
    cleanup(h.canvas, anchor);
  }
});

test("the pin popover root uses canonical appearance interface tokens", () => {
  const h = makeHarness();
  const anchor = toolbarAnchor();
  try {
    assert.equal(h.canvas.openPinDefaults(anchor), true);
    const el = popover(h.canvas);
    assert.match(el.style.background, /--jn-ap-panel/);
    assert.match(el.style.color, /--jn-ap-text/);
    assert.doesNotMatch(el.style.background, /--jn-sc-panel/,
      "the stale stylized-only token is not used for the menu surface");
  } finally {
    cleanup(h.canvas, anchor);
  }
});

test("the dropdown styles define a bounded scrolling surface with readable preview tiles", () => {
  const css = manifestCss;
  assert.match(css, /\.jn-pin-menu\s*\{[^}]*flex-direction:\s*column/);
  assert.match(css, /\.jn-pin-menu-scroll\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(css, /\.jn-pin-style-option\s*\{[^}]*min-height:\s*48px/);
  assert.match(css, /\.jn-pin-preview-tile\s*\{[^}]*background:\s*#f4ecdb/);
  assert.match(css, /\.jn-pin-preset-more\s*\{/);
  assert.match(css, /\.jn-pin-style-option:focus-visible\s*\{[^}]*outline:\s*2px/);
});
