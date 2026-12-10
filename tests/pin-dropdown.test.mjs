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
const { resetSavedPinColors } = await import("../scripts/app/pin-colors.mjs");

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

test.afterEach(() => resetSavedPinColors());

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
    assert.equal(popover(h.canvas).querySelector(".jn-pin-save-preset"), null,
      "saved pin-preset controls are removed from this UI");

    popover(h.canvas).querySelector('[data-definition-id="journalinator:pin-wood"]').click();
    await tick();
    assert.deepEqual(h.defaultWrites.at(-1), { definitionId: "journalinator:pin-wood" });
    assert.equal(h.batchWrites.length, 0, "future-pin styling never writes a pin target");
    assert.equal(h.singleWrites.length, 0);
    assert.deepEqual(h.stored.get(pinRef(noteA._id, "main")),
      { definitionId: "journalinator:pin-enamel", playerId: null });

    popover(h.canvas).querySelector('[data-definition-id="journalinator:pin-enamel"]').click();
    await tick();
    popover(h.canvas).querySelector(".jn-pin-creator-color").click();
    await tick();
    assert.deepEqual(h.defaultWrites.at(-1), { playerId: null, color: null });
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

    // Brass artwork is fixed-colour, so colour controls are honestly disabled.
    assert.equal(popover(h.canvas).querySelector(".jn-pin-color-section")
      .getAttribute("aria-disabled"), "true");

    popover(h.canvas).querySelector('[data-definition-id="journalinator:pin-enamel"]').click();
    await tick();
    popover(h.canvas).querySelector(".jn-pin-creator-color").click();
    await tick();
    assert.deepEqual(h.batchWrites.at(-1).fields, { playerId: null, color: null });
    assert.equal(h.stored.get(pinRef(noteA._id, "main")).playerId, null,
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

test("saved pin colours apply hex values and fixed art disables the colour section", async () => {
  const { addSavedPinColor } = await import("../scripts/app/pin-colors.mjs");
  addSavedPinColor("#9b2335");
  const h = makeHarness();
  const anchor = toolbarAnchor();
  try {
    h.canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    clickPin(h.canvas, boardPinRef("free1"));
    h.canvas.openPinDefaults(anchor);
    popover(h.canvas).querySelector('[data-definition-id="journalinator:pin-enamel"]').click();
    await tick();
    const swatch = popover(h.canvas).querySelector("[data-saved-color-id]");
    swatch.click();
    await tick();
    assert.deepEqual(h.batchWrites.at(-1).fields, { playerId: null, color: "#9b2335" });
    assert.equal(h.stored.get(boardPinRef("free1")).color, "#9b2335");
    assert.equal(Object.hasOwn(h.stored.get(boardPinRef("free1")), "playerId"), true);

    popover(h.canvas).querySelector('[data-definition-id="journalinator:pin-brass"]').click();
    await tick();
    const section = popover(h.canvas).querySelector(".jn-pin-color-section");
    assert.equal(section.getAttribute("aria-disabled"), "true");
    assert.equal(popover(h.canvas).querySelector(".jn-pin-creator-color").disabled, true);
  } finally {
    cleanup(h.canvas, anchor);
  }
});

test("stored pin presets are left untouched but never rendered as controls", async () => {
  presetStore.set("user-pindropgm00000001:pin-1", {
    version: 1,
    id: "user-pindropgm00000001:pin-1",
    label: "Iron preset",
    values: { pin: { definitionId: "journalinator:pin-iron", playerId: null } },
    unset: []
  });
  const h = makeHarness();
  const anchor = toolbarAnchor();
  try {
    h.canvas.openPinDefaults(anchor);
    assert.equal(popover(h.canvas).querySelector(".jn-pin-preset-list"), null);
    assert.equal(popover(h.canvas).querySelector(".jn-pin-preset-section"), null);
    assert.equal(presetStore.size, 1, "legacy preset data is retained, not deleted");
    assert.equal(h.defaultWrites.length, 0, "opening the popover never writes");
  } finally {
    presetStore.clear();
    cleanup(h.canvas, anchor);
  }
});

test("mixed selections show no false selected type or colour", () => {
  const h = makeHarness();
  const anchor = toolbarAnchor();
  try {
    h.canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    h.stored.set(pinRef(noteA._id, "main"),
      { definitionId: "journalinator:pin-enamel", playerId: null, color: null });
    h.stored.set(boardPinRef("free2"),
      { definitionId: "journalinator:pin-iron", playerId: player.id });
    clickPin(h.canvas, pinRef(noteA._id, "main"));
    clickPin(h.canvas, boardPinRef("free2"), { ctrlKey: true });
    h.canvas.openPinDefaults(anchor);
    assert.equal(popover(h.canvas).querySelectorAll(".jn-pin-style-option.jn-pin-style-selected").length, 0,
      "a mixed type selection does not claim one value");
    assert.equal(popover(h.canvas).querySelector(".jn-pin-creator-color").getAttribute("aria-pressed"),
      "false");
    assert.ok(popover(h.canvas).querySelector(".jn-pin-color-mixed"),
      "mixed explicit/creator colours have an honest mixed state");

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

test("creator colours are dynamic while explicit colours stay literal", () => {
  const creator = resolveValue({ definitionId: "journalinator:pin-enamel", playerId: null, color: null }, gm.id);
  assert.equal(creator.playerId, gm.id, "creator mode resolves through the placing user");
  assert.equal(creator.playerColor, gm.color);
  const explicit = resolveValue({ definitionId: "journalinator:pin-enamel", playerId: null, color: "#123456" }, gm.id);
  assert.equal(explicit.playerId, null);
  assert.equal(explicit.color, "#123456");
  assert.equal(explicit.playerColor, "#123456", "literal hex is used without a user lookup");
  colors.set(gm.id, "#00ff00");
  const dynamic = resolveValue({ definitionId: "journalinator:pin-enamel", playerId: null, color: null }, gm.id);
  assert.equal(dynamic.playerColor, "#00ff00", "creator mode follows the creator's current colour");
  assert.equal(explicit.playerColor, "#123456", "an explicit hex never follows a user change");
  colors.set(gm.id, gm.color);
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
  assert.match(css, /\.jn-pin-style-option:focus-visible\s*\{[^}]*outline:\s*2px/);
  assert.match(css, /\.jn-pin-color-swatch\s*\{[^}]*border-radius:\s*50%/);
});
