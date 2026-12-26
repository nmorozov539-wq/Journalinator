/**
 * Round 41 common UI primitive characterization.
 *
 * These DOM interaction tests pin the dismissal, trigger, focus, IME and rebinding
 * contracts of the menu/popover surfaces before their shared mechanics are extracted.
 */
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true, url: "http://localhost/"
});
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "CompositionEvent", "Range", "NodeFilter", "getSelection"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("Round41PrimitiveGM1", { isGM: true, name: "GM" });
installFoundry({ user: gm, users: [gm], worldId: "round41-primitives-world" });
globalThis.foundry.applications = {
  api: {
    DialogV2: {
      confirm: async () => true,
      prompt: async () => null,
      wait: async () => null
    }
  },
  apps: { FilePicker: class { render() {} } }
};

const { createSelectionBar } = await import("../scripts/app/selection-bar.mjs");
const { createPinPopoverController } = await import("../scripts/app/canvas/pin-popover.mjs");
const { createTopbarController } = await import("../scripts/app/journal-app/topbar.mjs");
const { createAppearanceBridge } = await import("../scripts/app/journal-app/appearance-bridge.mjs");
const { createRightInspector } = await import("../scripts/app/canvas/right-inspector.mjs");
const { createTransferController } = await import("../scripts/app/journal-app/transfers.mjs");
const { openCreationPicker } = await import("../scripts/app/creation-menu.mjs");

const pointerdown = (target, bubbles = true) => {
  const event = new MouseEvent("pointerdown", { bubbles, cancelable: true, button: 0 });
  target.dispatchEvent(event);
  return event;
};

const keydown = (target, key, { isComposing = false, bubbles = true } = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles, cancelable: true });
  if (isComposing && !event.isComposing) {
    Object.defineProperty(event, "isComposing", { value: true });
  }
  return event;
};

const click = target => {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  target.dispatchEvent(event);
  return event;
};

afterEach(() => {
  document.body.replaceChildren();
});

function selectionBarHarness() {
  const layerButton = document.createElement("button");
  layerButton.type = "button";
  layerButton.className = "jn-note-control";
  layerButton.dataset.action = "layer";
  layerButton.dataset.label = "Layer";
  layerButton.setAttribute("aria-haspopup", "dialog");
  layerButton.setAttribute("aria-expanded", "false");
  const layerPopover = document.createElement("div");
  layerPopover.className = "jn-note-popover jn-note-layer-panel";
  layerPopover.hidden = true;
  layerPopover.innerHTML = '<button type="button" class="layer-inside">Inside</button>';
  const layerController = {
    button: layerButton,
    element: layerPopover,
    updateControl() {},
    close() {}
  };
  const bar = createSelectionBar({ t: key => key, layerController });
  document.body.append(bar.element);
  bar.update({
    notes: [{ _id: "round41-note", system: { layout: "plain", skin: { paper: "amber", font: "default" } } }]
  });
  return { bar, layerButton, layerPopover };
}

test("selection-bar popover toggles by click, dismisses outside without stealing focus and restores focus on Escape", () => {
  const { bar, layerButton, layerPopover } = selectionBarHarness();
  const outside = document.createElement("button");
  document.body.append(outside);
  try {
    assert.equal(layerPopover.hidden, true);
    const openEvent = click(layerButton);
    assert.equal(openEvent.defaultPrevented, true, "the trigger consumes its own click");
    assert.equal(layerPopover.hidden, false, "clicking the trigger opens the popover");
    assert.equal(layerButton.getAttribute("aria-expanded"), "true");

    const insideEvent = pointerdown(layerPopover.querySelector(".layer-inside"));
    assert.equal(insideEvent.defaultPrevented, false);
    assert.equal(layerPopover.hidden, false, "a pointer inside the panel does not dismiss it");
    pointerdown(layerButton);
    assert.equal(layerPopover.hidden, false, "the owning trigger does not pre-dismiss on pointerdown");

    outside.focus();
    pointerdown(outside);
    assert.equal(layerPopover.hidden, true, "outside pointerdown closes the popover");
    assert.equal(layerButton.getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement, outside, "outside dismissal leaves focus alone");

    click(layerButton);
    assert.equal(layerPopover.hidden, false);
    const composing = keydown(document, "Escape", { isComposing: true });
    document.dispatchEvent(composing);
    assert.equal(layerPopover.hidden, false, "Escape during IME composition is ignored");
    assert.equal(composing.defaultPrevented, false);

    let bubble = 0;
    const listener = () => { bubble += 1; };
    document.addEventListener("keydown", listener);
    const escape = keydown(layerPopover, "Escape");
    layerPopover.dispatchEvent(escape);
    document.removeEventListener("keydown", listener);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(bubble, 0, "handled Escape does not bubble to document listeners");
    assert.equal(layerPopover.hidden, true);
    assert.equal(layerButton.getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement, layerButton, "Escape returns focus to the trigger");

    click(layerButton);
    assert.equal(layerPopover.hidden, false);
    click(layerButton);
    assert.equal(layerPopover.hidden, true, "clicking the open trigger closes the popover again");

    layerButton.disabled = true;
    click(layerButton);
    assert.equal(layerPopover.hidden, true, "a disabled trigger cannot reopen the popover");
  } finally {
    bar.element.remove();
    outside.remove();
  }
});

function pinHarness() {
  const root = document.createElement("div");
  root.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600
  });
  const pinPopoverElement = document.createElement("div");
  pinPopoverElement.className = "jn-pin-popover";
  pinPopoverElement.hidden = true;
  const pinLayer = document.createElement("div");
  root.append(pinLayer, pinPopoverElement);
  document.body.append(root);
  const anchor = document.createElement("button");
  anchor.type = "button";
  anchor.textContent = "Pin trigger";
  document.body.append(anchor);
  const host = {
    root,
    readOnly: false,
    pinPopover: null,
    pinPopoverElement,
    pinLayer,
    view: { x: 0, y: 0, k: 1 },
    appearance: { definitions: { list: () => [] } },
    pins: {
      selectionRefs: () => [],
      resolveDefault: () => ({ definitionId: "round41:pin-default" }),
      resolveAppearance: () => ({ definitionId: "round41:pin" }),
      contextForElement: () => null,
      pinRenderer: () => null,
      point: () => null
    },
    callbacks: { resolvePinDefaultStored: () => null, resolvePinStored: () => null }
  };
  const controller = createPinPopoverController(host);
  return { host, root, anchor, pinPopoverElement, controller };
}

test("pin popover ignores IME, dialog/filepicker and trigger presses; Escape restores anchor focus", () => {
  const { host, anchor, pinPopoverElement, controller } = pinHarness();
  const outside = document.createElement("button");
  const dialog = document.createElement("div");
  dialog.className = "dialog";
  document.body.append(outside, dialog);
  try {
    assert.equal(controller.openDefaults(anchor), true);
    assert.equal(pinPopoverElement.hidden, false);

    pointerdown(anchor);
    assert.equal(host.pinPopover !== null, true, "pointerdown on the anchor leaves toggling to its click");
    pointerdown(pinPopoverElement);
    assert.equal(pinPopoverElement.hidden, false, "a pointer inside the popover does not dismiss it");

    pointerdown(dialog);
    assert.equal(host.pinPopover !== null, true, "a nested dialog pointer does not dismiss the popover");
    const dialogEscape = keydown(dialog, "Escape");
    dialog.dispatchEvent(dialogEscape);
    assert.equal(host.pinPopover !== null, true, "Escape inside a nested dialog belongs to the dialog");
    assert.equal(dialogEscape.defaultPrevented, false);

    const composing = keydown(pinPopoverElement, "Escape", { isComposing: true });
    pinPopoverElement.dispatchEvent(composing);
    assert.equal(host.pinPopover !== null, true, "Escape during IME composition is ignored");
    assert.equal(composing.defaultPrevented, false);

    let bubble = 0;
    const listener = () => { bubble += 1; };
    document.addEventListener("keydown", listener);
    const escape = keydown(pinPopoverElement, "Escape");
    pinPopoverElement.dispatchEvent(escape);
    document.removeEventListener("keydown", listener);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(bubble, 0);
    assert.equal(host.pinPopover, null);
    assert.equal(pinPopoverElement.hidden, true);
    assert.equal(document.activeElement, anchor, "Escape restores focus to the pin anchor");
    assert.equal(host.pinPopoverDismiss, null);
    assert.equal(host.pinPopoverKeydown, null);

    assert.equal(controller.openDefaults(anchor), true);
    outside.focus();
    pointerdown(outside);
    assert.equal(host.pinPopover, null, "outside pointerdown closes the pin popover");
    assert.equal(document.activeElement, outside, "outside dismissal leaves focus alone");

    host.readOnly = true;
    assert.equal(controller.openDefaults(anchor), false, "a read-only canvas cannot open the editor");
  } finally {
    controller.close();
  }
});

test("toolbar rail dropdowns dismiss from outside, keep precedence on Escape and clean up on rebind", () => {
  const root = document.createElement("div");
  root.innerHTML = `<div class="journalinator-root">
    <aside class="journalinator-toolrail">
      <div class="jn-toolbar-tools">
        <details class="jn-toolbar-dropdown jn-rail-popover journalinator-selection-mode">
          <summary class="jn-toolbar-icon jn-rail-button" data-tool="select" aria-expanded="false">
            <i aria-hidden="true"></i>
          </summary>
          <div class="jn-toolbar-panel">
            <button type="button" class="panel-inside">Inside</button>
          </div>
        </details>
      </div>
    </aside>
  </div>`;
  document.body.append(root);
  const outside = document.createElement("button");
  document.body.append(outside);
  const controllerHost = {
    element: root,
    _currentView: () => "shared",
    _sharedCanvas: () => null,
    _privateWorkspace: () => null,
    _laser: { isArmed: () => false },
    _toolbarCollapsed: false,
    _undo: { undoLatest() {}, redoLatest() {} },
    _selectionMode: "all",
    _excludeMainPins: false,
    _selectBoardsOnly: false,
    _query: "",
    _creation: { updateLabels() {} }
  };
  const controller = createTopbarController(controllerHost);
  try {
    controller.bindShellControls(root);
    const details = root.querySelector("details");
    const summary = details.querySelector("summary");
    const inside = details.querySelector(".panel-inside");
    assert.equal(details.open, false);
    assert.equal(summary.getAttribute("aria-expanded"), "false");

    click(summary);
    assert.equal(details.open, true);
    assert.equal(summary.getAttribute("aria-expanded"), "true");
    pointerdown(inside);
    assert.equal(details.open, true, "a pointer inside the open flyout keeps it open");

    outside.focus();
    pointerdown(outside);
    assert.equal(details.open, false, "outside pointerdown closes the rail flyout");
    assert.equal(summary.getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement, outside, "outside dismissal does not restore summary focus");

    click(summary);
    assert.equal(details.open, true);
    const composing = keydown(summary, "Escape", { isComposing: true });
    summary.dispatchEvent(composing);
    assert.equal(details.open, true, "Escape during IME composition leaves the flyout open");
    assert.equal(composing.defaultPrevented, false);

    let bubble = 0;
    const listener = () => { bubble += 1; };
    document.addEventListener("keydown", listener);
    const escape = keydown(summary, "Escape");
    summary.dispatchEvent(escape);
    document.removeEventListener("keydown", listener);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(bubble, 0, "the capture handler consumes Escape before bubble listeners");
    assert.equal(details.open, false);
    assert.equal(summary.getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement, summary, "Escape restores focus to the rail summary");

    click(summary);
    assert.equal(details.open, true);
    click(summary);
    assert.equal(details.open, false, "clicking the owning summary toggles it closed again");

    controllerHost._toolrailDocCleanup?.();
    click(summary);
    assert.equal(details.open, true);
    const staleEscape = keydown(summary, "Escape");
    summary.dispatchEvent(staleEscape);
    assert.equal(details.open, true, "cleanup removes the rail document listeners");
    assert.equal(staleEscape.defaultPrevented, false);
  } finally {
    controllerHost._toolrailDocCleanup?.();
    outside.remove();
  }
});

test("appearance bridge dropdown dismissal syncs state, ignores composition and disposes cleanly", () => {
  const root = document.createElement("div");
  root.innerHTML = `<details class="jn-toolbar-dropdown" open>
      <summary aria-expanded="true">Menu</summary>
      <div class="panel"><button type="button" class="inside">Inside</button></div>
    </details>
    <button type="button" class="outside">Outside</button>`;
  document.body.append(root);
  const bridge = createAppearanceBridge({ element: root });
  try {
    bridge.bindPanel(root);
    const details = root.querySelector("details");
    const summary = details.querySelector("summary");
    const inside = details.querySelector(".inside");
    const outside = root.querySelector(".outside");

    pointerdown(inside);
    assert.equal(details.open, true, "inside pointerdown leaves the dropdown open");
    const composing = keydown(summary, "Escape", { isComposing: true });
    summary.dispatchEvent(composing);
    assert.equal(details.open, true, "Escape during IME composition leaves the dropdown open");
    assert.equal(composing.defaultPrevented, false);

    let bubble = 0;
    const listener = () => { bubble += 1; };
    document.addEventListener("keydown", listener);
    const escape = keydown(summary, "Escape");
    summary.dispatchEvent(escape);
    document.removeEventListener("keydown", listener);
    assert.equal(escape.defaultPrevented, false, "the fallback keeps its bubble-phase contract");
    assert.equal(bubble, 0, "handled Escape is stopped before document bubble listeners");
    assert.equal(details.open, false);
    assert.equal(summary.getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement, summary, "Escape restores summary focus");

    details.open = true;
    summary.setAttribute("aria-expanded", "true");
    pointerdown(outside);
    assert.equal(details.open, false, "root pointerdown outside the dropdown closes it");
    assert.equal(summary.getAttribute("aria-expanded"), "false");

    details.open = true;
    summary.setAttribute("aria-expanded", "true");
    bridge.disposeDropdownDismissal();
    const disposedEscape = keydown(summary, "Escape");
    summary.dispatchEvent(disposedEscape);
    assert.equal(details.open, true, "dispose removes per-dropdown keydown listeners");
    assert.equal(disposedEscape.defaultPrevented, false);
    pointerdown(outside);
    assert.equal(details.open, true, "dispose removes the root pointerdown listener");

    bridge.bindPanel(root);
    summary.dispatchEvent(keydown(summary, "Escape"));
    assert.equal(details.open, false, "rebinding re-attaches dropdown dismissal");
  } finally {
    bridge.disposeDropdownDismissal();
  }
});

test("right inspector shares active panel exclusivity, IME handling, Escape focus and cleanup", () => {
  const root = document.createElement("div");
  document.body.append(root);
  const selectionBar = {
    element: document.createElement("div"),
    collapseSections() {},
    getSelectedIds: () => []
  };
  const host = {
    root,
    selectionBar,
    floatingToolbar: document.createElement("div"),
    floatingPopover: document.createElement("div"),
    backgroundLayer: document.createElement("div"),
    world: document.createElement("div"),
    layers: { updateControl() {} },
    inspector: { closePopover() {} },
    contextMenuController: { close() {} }
  };
  const inspector = createRightInspector(host);
  const panel = document.createElement("div");
  panel.textContent = "Panel";
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.textContent = "Trigger";
  const outside = document.createElement("button");
  outside.type = "button";
  outside.textContent = "Outside";
  root.append(panel, trigger);
  document.body.append(outside);
  const closeCalls = [];
  try {
    inspector.activate("probe", {
      panel,
      trigger,
      close: options => closeCalls.push(options)
    });
    assert.equal(inspector.activeOwner, "probe");
    pointerdown(panel);
    pointerdown(trigger);
    assert.equal(inspector.activeOwner, "probe", "panel and trigger presses keep the panel active");

    outside.focus();
    pointerdown(outside);
    assert.equal(inspector.activeOwner, null, "outside pointerdown closes the active panel");
    assert.deepEqual(closeCalls, [{ restoreFocus: false }]);
    assert.equal(document.activeElement, outside, "outside dismissal leaves focus alone");

    inspector.activate("probe", {
      panel,
      trigger,
      close: options => closeCalls.push(options)
    });
    const composing = keydown(panel, "Escape", { isComposing: true });
    panel.dispatchEvent(composing);
    assert.equal(inspector.activeOwner, "probe", "Escape during IME composition is ignored");
    assert.equal(composing.defaultPrevented, false);

    let bubble = 0;
    const listener = () => { bubble += 1; };
    document.addEventListener("keydown", listener);
    const escape = keydown(panel, "Escape");
    panel.dispatchEvent(escape);
    document.removeEventListener("keydown", listener);
    assert.equal(inspector.activeOwner, null);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(bubble, 0);
    assert.deepEqual(closeCalls.at(-1), { restoreFocus: true });
    assert.equal(document.activeElement, trigger, "Escape returns focus to the owning trigger");

    inspector.activate("probe", {
      panel,
      trigger,
      close: options => closeCalls.push(options)
    });
    inspector.destroy();
    assert.equal(inspector.activeOwner, null);
    pointerdown(outside);
    assert.equal(closeCalls.length, 3, "destroyed inspector ignores later document presses");
  } finally {
    inspector.destroy();
    outside.remove();
  }
});

test("transfer fallback panels keep trigger presses, ignore IME and restore trigger focus on Escape", () => {
  const root = document.createElement("div");
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "journalinator-shared-send";
  trigger.setAttribute("aria-expanded", "false");
  trigger.textContent = "Send";
  const panel = document.createElement("div");
  panel.className = "jn-transfer-popover journalinator-transfer-send";
  panel.hidden = true;
  panel.innerHTML = '<select><option value="a">A</option></select><button type="button">OK</button>';
  root.append(trigger, panel);
  document.body.append(root);
  const outside = document.createElement("button");
  document.body.append(outside);
  const controller = createTransferController({ element: root });
  try {
    controller.showPanel(panel, trigger);
    assert.equal(panel.hidden, false);
    assert.equal(trigger.getAttribute("aria-expanded"), "true");

    pointerdown(panel.querySelector("select"));
    assert.equal(panel.hidden, false, "inside pointerdown keeps the transfer panel open");
    pointerdown(trigger);
    assert.equal(panel.hidden, false, "the trigger pointerdown is left for click toggling");

    outside.focus();
    pointerdown(outside);
    assert.equal(panel.hidden, true);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(document.activeElement, outside);

    controller.showPanel(panel, trigger);
    const composing = keydown(panel.querySelector("select"), "Escape", { isComposing: true });
    panel.querySelector("select").dispatchEvent(composing);
    assert.equal(panel.hidden, false, "Escape during IME composition leaves the panel open");
    assert.equal(composing.defaultPrevented, false);

    let bubble = 0;
    const listener = () => { bubble += 1; };
    document.addEventListener("keydown", listener);
    const escape = keydown(panel.querySelector("select"), "Escape");
    panel.querySelector("select").dispatchEvent(escape);
    document.removeEventListener("keydown", listener);
    assert.equal(panel.hidden, true);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(escape.defaultPrevented, true);
    assert.equal(bubble, 0);
    assert.equal(document.activeElement, trigger, "Escape focuses the transfer trigger");
  } finally {
    controller.closePanels(root);
  }
});

const providerEntry = Object.freeze({
  id: "round41-provider",
  label: "Provider note",
  description: "Provider seed",
  rendererId: "journalinator:document",
  seed: { body: "# Provider", layout: "plain", template: null },
  preview: { variant: "custom", heading: true, lines: 2, image: false }
});

test("creation picker ignores its anchor press and composition, restores focus on Escape and dismisses outside", () => {
  const anchor = document.createElement("button");
  anchor.type = "button";
  document.body.append(anchor);
  const menu = openCreationPicker({
    anchor,
    entries: [providerEntry],
    selection: { type: "entry", id: "round41-provider" },
    t: key => key
  });
  assert.ok(menu);
  try {
    pointerdown(anchor);
    assert.equal(menu.element.isConnected, true, "the anchor press does not close its own picker");
    const composing = keydown(menu.element, "Escape", { isComposing: true });
    menu.element.dispatchEvent(composing);
    assert.equal(menu.element.isConnected, true, "Escape during IME composition is ignored");
    assert.equal(composing.defaultPrevented, false);

    let bubble = 0;
    const listener = () => { bubble += 1; };
    document.addEventListener("keydown", listener);
    const escape = keydown(menu.element, "Escape");
    menu.element.dispatchEvent(escape);
    document.removeEventListener("keydown", listener);
    assert.equal(menu.element.isConnected, false);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(bubble, 0);
    assert.equal(document.activeElement, anchor, "Escape restores focus to the picker anchor");

    const outsideMenu = openCreationPicker({
      anchor,
      entries: [providerEntry],
      selection: { type: "entry", id: "round41-provider" },
      t: key => key
    });
    pointerdown(document.body);
    assert.equal(outsideMenu.element.isConnected, false, "outside pointerdown closes the picker");
    pointerdown(anchor);
    assert.equal(outsideMenu.element.isConnected, false, "closed picker no longer listens outside");
  } finally {
    menu.close({ restoreFocus: false });
  }
});
