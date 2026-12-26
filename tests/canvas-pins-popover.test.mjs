/**
 * Characterization for the extracted pin and pin-popover controllers.
 *
 * Pins and the screen-space Pin dropdown moved out of JournalCanvas. This keeps the public
 * façade, deletion plan, popover scroll/focus retention across a write and focus restore on
 * close pinned to their behaviour while the pointer gesture state machine stays on the canvas.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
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
const gm = makeUser("CanvasPinGM0000001", { isGM: true, name: "GM" });
gm.color = "#3366cc";
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { renderPin } = await import("../scripts/appearance/render/pin.mjs");
const { resolvePin } = await import("../scripts/appearance/resolve/pin.mjs");
const { builtinDefinitions } = await import("../scripts/appearance/builtins.mjs");
const { boardPinRef, pinRef } = await import("../scripts/board-pins.mjs");

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const ATTACHMENT = { mainPinEnabled: true, snapRadius: 1, pinStyle: "enamel" };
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
      return definitions
        .filter(definition => !kind || definition.kind === kind)
        .map(definition => ({ ...definition }));
    },
    get(kind, id) {
      return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
    }
  },
  presets: { list: () => [], register: async () => null, remove: async () => false }
};
const colors = new Map([[gm.id, gm.color]]);
const resolveValue = raw => resolvePin(raw, {
  registry, playerColorFor: id => colors.get(id), creatorPlayerId: gm.id
}).value;
const keyFor = context => context.attached
  ? pinRef(context.noteId, context.anchorId)
  : boardPinRef(context.pinId);

const note = {
  _id: "canvasPinNote00001",
  name: "jn-note-canvas-pin",
  system: {
    body: "# Canvas pin", layout: "plain", skin: SKIN, authorId: gm.id, links: [],
    attachment: ATTACHMENT
  }
};
const layout = {
  cards: {
    [note._id]: {
      x: 10, y: 20, rotation: 0,
      anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } }
    }
  },
  labels: {},
  pins: { free1: { noteId: "", x: 700, y: 300, isDefault: false } },
  pinLinks: {}
};

function makeCanvas() {
  const stored = new Map([
    [pinRef(note._id, "main"), { definitionId: "journalinator:pin-enamel", playerId: null }],
    [boardPinRef("free1"), { definitionId: "journalinator:pin-enamel", playerId: null }]
  ]);
  let defaultStored = { definitionId: "journalinator:pin-brass", playerId: null };
  const writes = [];
  const defaultWrites = [];
  const resolveContext = context => {
    const raw = stored.get(keyFor(context))
      ?? { definitionId: "journalinator:pin-enamel", playerId: null };
    return { ...resolveValue(raw), definitionId: raw.definitionId ?? null };
  };
  const canvas = new JournalCanvas({
    onSelectNote() {},
    resolvePinAppearance: resolveContext,
    resolvePinStored: context => ({ ...(stored.get(keyFor(context)) ?? {}) }),
    resolvePinDefault: () => resolveValue(defaultStored),
    resolvePinDefaultStored: () => ({ ...defaultStored }),
    onUpdatePinAppearance(context, fields) {
      writes.push({ context, fields: { ...fields } });
      const key = keyFor(context);
      stored.set(key, { ...(stored.get(key) ?? {}), ...fields });
      return true;
    },
    onUpdatePinDefault(fields) {
      defaultWrites.push({ ...fields });
      defaultStored = { ...defaultStored, ...fields };
      return true;
    }
  });
  canvas.setAppearance(facade, null);
  canvas.pinsEnabled = true;
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800
  });
  canvas.update([note], layout);
  return { canvas, writes, defaultWrites };
}

const event = (target, type, x = 0, y = 0) => target.dispatchEvent(
  new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const cleanup = canvas => {
  canvas.disconnectGeometry();
  canvas.root.remove();
};

test("the canvas façade exposes the pin and pin-popover controller seams", () => {
  const { canvas } = makeCanvas();
  try {
    for (const name of [
      "renderCardPins", "renderBoardPins", "resolveAppearance", "point", "selectionRefs",
      "deletionPlan", "deletePins", "drawPinLinks", "visibleEndpointPin"
    ]) assert.equal(typeof canvas.pins[name], "function", `pins.${name} exists`);
    for (const name of ["openAppearance", "openDefaults", "openSelectionAppearance", "close", "sync"])
      assert.equal(typeof canvas.pinPopoverController[name], "function", `popover.${name} exists`);

    canvas.setSelectionMode({ mode: "pins", excludeMainPins: false });
    event(canvas.pinLayer.querySelector(`[data-pin-ref="${boardPinRef("free1")}"]`), "pointerdown", 700, 300);
    event(canvas.pinLayer.querySelector(`[data-pin-ref="${boardPinRef("free1")}"]`), "pointerup", 700, 300);
    assert.deepEqual(canvas.getSelectedPinRefs(), [boardPinRef("free1")]);
    const plan = canvas.getPinDeletionPlan();
    assert.deepEqual(plan.removable, [boardPinRef("free1")]);
    assert.deepEqual(plan, canvas.pins.deletionPlan(), "the public plan delegates without changing shape");
  } finally {
    cleanup(canvas);
  }
});

test("popover refresh keeps scroll and control focus, and close restores trigger focus", async () => {
  const { canvas, writes, defaultWrites } = makeCanvas();
  const anchor = document.createElement("button");
  anchor.type = "button";
  anchor.getBoundingClientRect = () => ({
    left: 20, top: 20, width: 28, height: 28, right: 48, bottom: 48
  });
  document.body.append(anchor);
  try {
    const ref = boardPinRef("free1");
    assert.equal(canvas.openPinAppearance(ref), true);

    const el = canvas.pinPopoverElement;
    const scroll = el.querySelector(".jn-pin-menu-scroll");
    const focusTarget = el.querySelector('[data-definition-id="journalinator:pin-brass"]');
    const focusClass = focusTarget.className;
    const focusIndex = [...el.querySelectorAll(`.${focusClass.split(" ")[0]}`)]
      .filter(node => node.className === focusClass).indexOf(focusTarget);
    scroll.scrollTop = 137;
    focusTarget.focus({ preventScroll: true });
    assert.equal(document.activeElement, focusTarget);
    // Pin colours are no longer editable here; the style grid remains the popover's control.
    assert.equal(el.querySelector(".jn-pin-color-section"), null);
    assert.equal(el.querySelector(".jn-pin-creator-color"), null);

    el.querySelector('.jn-pin-style-option[data-definition-id="journalinator:pin-enamel"]').click();
    await tick();
    assert.equal(writes.length, 1, "one click writes one pin target");
    assert.deepEqual(writes[0].fields, { definitionId: "journalinator:pin-enamel" });
    assert.equal(el.querySelector(".jn-pin-color-section"), null,
      "retired colour controls never return on refresh");
    assert.equal(el.querySelector(".jn-pin-menu-scroll").scrollTop, 137,
      "a rerender keeps the dropdown's scroll position");
    const rerendered = [...el.querySelectorAll(`.${focusClass.split(" ")[0]}`)]
      .filter(node => node.className === focusClass)[focusIndex];
    assert.equal(document.activeElement, rerendered,
      "a rerender restores focus to the matching control");
    canvas.closePinPopover();
    assert.equal(el.hidden, true);
    assert.equal(canvas.pinPopoverDismiss, null, "closing removes the dismiss listener");
    assert.equal(canvas.pinPopoverKeydown, null, "closing removes the Escape listener");

    canvas.pins.clearSelection();
    assert.equal(canvas.openPinDefaults(anchor), true);
    assert.equal(canvas.pinPopoverElement.dataset.mode, "default");
    assert.equal(canvas.pinPopoverElement.querySelector(".jn-pin-menu-context").textContent,
      "For new pins");
    canvas.pinPopoverElement.querySelector(".jn-pin-style-option").focus({ preventScroll: true });
    document.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true
    }));
    assert.equal(canvas.pinPopoverElement.hidden, true, "Escape closes the dropdown");
    assert.equal(document.activeElement, anchor, "Escape restores focus to the trigger");
    assert.equal(defaultWrites.length, 0, "closing does not write the future-pin default");
  } finally {
    anchor.remove();
    cleanup(canvas);
  }
});

test("closePinPopover forwards focus restoration to the pin popover controller", () => {
  const { canvas } = makeCanvas();
  const anchor = document.createElement("button");
  anchor.type = "button";
  document.body.append(anchor);
  try {
    canvas.pins.clearSelection();
    assert.equal(canvas.openPinDefaults(anchor), true);
    anchor.blur();
    canvas.closePinPopover({ restoreFocus: true });
    assert.equal(canvas.pinPopoverElement.hidden, true);
    assert.equal(document.activeElement, anchor,
      "the canvas seam preserves the caller's restore-focus request");
  } finally {
    anchor.remove();
    cleanup(canvas);
  }
});
