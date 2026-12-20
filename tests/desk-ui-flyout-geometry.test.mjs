import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

globalThis.foundry = {
  applications: { api: { DialogV2: {} } },
  utils: { escapeHTML: value => String(value ?? "") }
};
const { createTopbarController } = await import("../scripts/app/journal-app/topbar.mjs");

const box = (left, top, width, height) => ({
  left, top, width, height, right: left + width, bottom: top + height
});

function mountHarness() {
  const dom = new JSDOM("<!doctype html><body></body>", {
    pretendToBeVisual: true, url: "http://localhost/"
  });
  const { document, window } = dom.window;
  let now = 0;
  let nextTimer = 1;
  const timers = new Map();
  window.setTimeout = (fn, delay = 0) => {
    const id = nextTimer++;
    timers.set(id, { fn, due: now + Number(delay) });
    return id;
  };
  window.clearTimeout = id => { timers.delete(id); };
  const advance = ms => {
    now += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.due > now) continue;
      timers.delete(id);
      timer.fn();
    }
  };

  let nextFrame = 1;
  const frames = new Map();
  window.requestAnimationFrame = fn => {
    const id = nextFrame++;
    frames.set(id, fn);
    return id;
  };
  window.cancelAnimationFrame = id => { frames.delete(id); };
  const flushFrame = () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const fn of pending) fn();
  };

  const host = document.createElement("div");
  const appRoot = document.createElement("div");
  appRoot.className = "journalinator-root";
  const rail = document.createElement("aside");
  rail.className = "journalinator-toolrail";
  const groups = document.createElement("div");
  groups.className = "jn-rail-groups";
  const details = document.createElement("details");
  details.className = "jn-toolbar-dropdown jn-rail-popover journalinator-appearance";
  const summary = document.createElement("summary");
  summary.className = "jn-toolbar-icon jn-rail-button";
  summary.dataset.tool = "appearance";
  const panel = document.createElement("div");
  panel.className = "jn-toolbar-panel jn-ap-host jn-rail-popover-panel";
  panel.innerHTML = `<div class="jn-ap-panel jn-ap-menu"><div class="jn-ap-desk">
    <button type="button" class="jn-ap-desk-swatch" data-ap-desk-surface="kraft"
      data-ap-desk-swatch="kraft" data-id="kraft">Kraft</button>
  </div></div>`;
  details.append(summary, panel);
  groups.append(details);
  rail.append(groups);
  appRoot.append(rail);
  host.append(appRoot);
  document.body.append(host);

  appRoot.getBoundingClientRect = () => box(100, 50, 1200, 750);
  rail.getBoundingClientRect = () => box(120, 70, 55, 600);
  details.getBoundingClientRect = () => box(128, 428, 54, 54);
  let origin = { left: 100, top: 50 };
  let rectReads = 0;
  panel.getBoundingClientRect = () => {
    rectReads += 1;
    const left = Number.parseFloat(panel.style.left) || 0;
    const top = Number.parseFloat(panel.style.top) || 0;
    return box(origin.left + left, origin.top + top, 480, 300);
  };
  Object.defineProperty(panel, "offsetWidth", { configurable: true, value: 480 });
  Object.defineProperty(panel, "offsetHeight", { configurable: true, value: 300 });
  const switchToViewportContainingBlock = () => { origin = { left: 0, top: 0 }; };

  const controllerHost = {
    element: host,
    _currentView: () => "shared",
    _sharedCanvas: () => null,
    _privateWorkspace: () => null,
    _laser: { isArmed: () => false },
    _toolbarCollapsed: false,
    _undo: { undoLatest() {}, redoLatest() {} }
  };
  const controller = createTopbarController(controllerHost);
  controller.bindShellControls(host);
  const swatch = panel.querySelector("[data-ap-desk-surface]");
  return {
    document, window, host, rail, details, summary, panel, swatch, controllerHost: controllerHost,
    timers, frames, advance, flushFrame, switchToViewportContainingBlock,
    reads: () => rectReads, resetReads: () => { rectReads = 0; },
    cleanup: () => controllerHost._toolrailDocCleanup?.()
  };
}

function openAppearance(h) {
  h.summary.click();
  h.flushFrame();
  assert.equal(h.details.open, true);
  assert.equal(h.panel.getBoundingClientRect().left, 183, "initial panel clears the rail");
  assert.equal(h.panel.getBoundingClientRect().top, 428, "initial panel aligns to its summary");
}

test("Appearance flyout repairs deferred containing-block drift once without moving when correct", () => {
  const h = mountHarness();
  try {
    openAppearance(h);
    assert.equal(h.panel.style.left, "83px");
    assert.equal(h.panel.style.top, "378px");
    h.switchToViewportContainingBlock();
    assert.equal(h.panel.getBoundingClientRect().left, 83,
      "the transform switch leaves the old local offset covering the toolbar");
    h.flushFrame();
    assert.equal(h.panel.getBoundingClientRect().left, 83, "the immediate rAF does not invent new geometry");

    h.advance(250);
    assert.equal(h.panel.style.position, "fixed");
    assert.equal(h.panel.style.left, "183px");
    assert.equal(h.panel.style.top, "428px");
    assert.equal(h.panel.getBoundingClientRect().left, 183);
    assert.equal(h.panel.getBoundingClientRect().top, 428);
    assert.equal(h.timers.size, 1, "only the bounded 750ms check remains");

    h.resetReads();
    h.advance(500);
    assert.equal(h.reads(), 1, "the 750ms check measures but does not rerun place while correct");
    assert.equal(h.panel.style.left, "183px");
    assert.equal(h.panel.style.top, "428px");
    assert.equal(h.timers.size, 0, "no further timers remain");
  } finally {
    h.cleanup();
  }
});

test("Appearance deferred checks wait while the pointer is down, then react to focusin and swatch pointerup", () => {
  const h = mountHarness();
  try {
    openAppearance(h);
    h.switchToViewportContainingBlock();
    const pointer = (type, target = h.swatch) => {
      const event = new h.window.Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { pointerId: 1, pointerType: "mouse", button: 0, isPrimary: true });
      target.dispatchEvent(event);
    };

    pointer("pointerdown");
    h.advance(250);
    assert.equal(h.panel.style.left, "83px", "no zeroing or reposition while the pointer is down");
    assert.equal(h.panel.getBoundingClientRect().left, 83);

    h.swatch.dispatchEvent(new h.window.Event("focusin", { bubbles: true }));
    h.flushFrame();
    assert.equal(h.panel.style.left, "83px", "focusin rAF also waits for release");

    pointer("pointerup");
    h.flushFrame();
    assert.equal(h.panel.style.left, "183px");
    assert.equal(h.panel.style.top, "428px");
    assert.equal(h.panel.getBoundingClientRect().left, 183);

    h.advance(500);
    h.panel.style.left = "83px";
    h.panel.style.top = "378px";
    h.swatch.dispatchEvent(new h.window.Event("focusin", { bubbles: true }));
    h.flushFrame();
    assert.equal(h.panel.style.left, "183px", "focusin rAF repairs drift without another open timer");
    assert.equal(h.timers.size, 0);
  } finally {
    h.cleanup();
  }
});

test("Appearance deferred checks ignore closed, detached and cleaned-up flyouts", () => {
  const h = mountHarness();
  try {
    openAppearance(h);
    h.switchToViewportContainingBlock();
    h.summary.click();
    assert.equal(h.details.open, false);
    assert.equal(h.timers.size, 0, "closing cancels deferred checks");
    h.advance(750);
    assert.equal(h.panel.style.left, "83px", "closing before the timeout keeps the panel untouched");

    h.summary.click();
    h.flushFrame();
    h.panel.style.left = "83px";
    h.panel.style.top = "378px";
    h.panel.remove();
    h.advance(750);
    assert.equal(h.panel.style.left, "83px", "a detached panel is not repositioned");
    h.details.append(h.panel);

    h.summary.click();
    h.summary.click();
    h.flushFrame();
    h.panel.style.left = "83px";
    h.panel.style.top = "378px";
    const cleanup = h.controllerHost._toolrailDocCleanup;
    cleanup();
    assert.equal(h.timers.size, 0, "cleanup clears pending timers");
    assert.equal(h.frames.size, 0, "cleanup cancels pending frames");
    h.swatch.dispatchEvent(new h.window.Event("focusin", { bubbles: true }));
    h.advance(750);
    h.flushFrame();
    assert.equal(h.panel.style.left, "83px", "cleaned-up bindings never reposition later");
  } finally {
    h.cleanup();
  }
});
