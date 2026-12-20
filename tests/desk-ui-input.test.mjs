import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

import { AppearancePanel } from "../scripts/app/appearance-panel.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
const { document, Event, MouseEvent } = dom.window;

function installEnvironment() {
  const store = new Map();
  let writes = 0;
  globalThis.localStorage = {
    getItem: key => store.has(key) ? store.get(key) : null,
    setItem: (key, value) => {
      writes += 1;
      store.set(key, String(value));
    },
    removeItem: key => { store.delete(key); }
  };
  globalThis.game = {
    world: { id: "world-input" },
    user: { id: "user-input", isGM: true },
    settings: { get: () => "fantasy", set: async () => true }
  };
  return { store, writes: () => writes };
}

function mountPanel() {
  const host = document.createElement("div");
  document.body.append(host);
  const panel = new AppearancePanel({ t: key => key });
  panel.mount(host);
  return { panel, host };
}

function pointerEvent(type, props = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, {
    pointerId: 1, pointerType: "mouse", button: 0, isPrimary: true,
    clientX: 10, clientY: 10, ...props
  });
  return event;
}

function stubCapture(button) {
  const captures = [];
  const releases = [];
  button.setPointerCapture = id => { captures.push(id); };
  button.releasePointerCapture = id => { releases.push(id); };
  return { captures, releases };
}

function clickButton(button, props = {}) {
  button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...props }));
}

test("primary mouse pointer capture survives a click layout shift and selects only once", () => {
  const env = installEnvironment();
  const { panel, host } = mountPanel();
  try {
    const button = host.querySelector('[data-ap-desk-surface="kraft"]');
    const capture = stubCapture(button);
    button.dispatchEvent(pointerEvent("pointerdown"));
    assert.deepEqual(capture.captures, [1], "primary mouse captures the pointer on the swatch");
    button.dispatchEvent(pointerEvent("pointerup"));
    assert.deepEqual(capture.releases, [1]);
    const selected = host.querySelector('[data-ap-desk-surface="kraft"]');
    assert.equal(selected.getAttribute("aria-pressed"), "true");
    assert.equal(env.writes(), 1);
    clickButton(selected);
    assert.equal(env.writes(), 1, "the native follow-up click does not select a second time");
  } finally {
    panel.destroy();
    host.remove();
  }
});

test("deliberate drag away, cancel and outside release do not select", () => {
  for (const scenario of ["drag", "cancel", "outside"]) {
    const env = installEnvironment();
    const { panel, host } = mountPanel();
    try {
      const button = host.querySelector('[data-ap-desk-surface="kraft"]');
      const capture = stubCapture(button);
      button.dispatchEvent(pointerEvent("pointerdown", { pointerId: 2 }));
      if (scenario === "drag") {
        document.dispatchEvent(pointerEvent("pointermove", { pointerId: 2, clientX: 120, clientY: 80 }));
        button.dispatchEvent(pointerEvent("pointerup", { pointerId: 2 }));
      } else if (scenario === "cancel") {
        button.dispatchEvent(pointerEvent("pointercancel", { pointerId: 2 }));
      } else {
        document.body.dispatchEvent(pointerEvent("pointerup", { pointerId: 2 }));
      }
      clickButton(button);
      assert.equal(host.querySelector('[data-ap-desk-surface="night"]').getAttribute("aria-pressed"), "true", scenario);
      assert.equal(env.writes(), 0, `${scenario} must not select`);
      assert.ok(capture.captures.includes(2));
    } finally {
      panel.destroy();
      host.remove();
    }
  }
});

test("touch scrolling is not captured or treated as a desk selection", () => {
  const env = installEnvironment();
  const { panel, host } = mountPanel();
  try {
    const button = host.querySelector('[data-ap-desk-surface="kraft"]');
    const capture = stubCapture(button);
    button.dispatchEvent(pointerEvent("pointerdown", { pointerType: "touch", pointerId: 3 }));
    document.dispatchEvent(pointerEvent("pointermove", { pointerType: "touch", pointerId: 3, clientY: 120 }));
    button.dispatchEvent(pointerEvent("pointercancel", { pointerType: "touch", pointerId: 3 }));
    assert.deepEqual(capture.captures, [], "touch scrolling keeps native pointer handling");
    assert.equal(host.querySelector('[data-ap-desk-surface="night"]').getAttribute("aria-pressed"), "true");
    assert.equal(env.writes(), 0);
  } finally {
    panel.destroy();
    host.remove();
  }
});

test("keyboard click activation remains intact", () => {
  const env = installEnvironment();
  const { panel, host } = mountPanel();
  try {
    const button = host.querySelector('[data-ap-desk-surface="azure"]');
    button.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    clickButton(button, { detail: 0 });
    assert.equal(host.querySelector('[data-ap-desk-surface="azure"]').getAttribute("aria-pressed"), "true");
    assert.equal(env.writes(), 1);
  } finally {
    panel.destroy();
    host.remove();
  }
});
