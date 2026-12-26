import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) if (dom.window[key]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("RightButtonGM0001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
foundry.utils.cleanHTML = html => html;
foundry.applications = { api: {
  ApplicationV2: class {
    constructor() { this.element = null; }
    render() { return this; }
    close() { return this; }
  },
  DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
}, apps: { FilePicker: class { render() {} } } };
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { startAppearanceRuntime, disposeAppearanceRuntime } = await import("../scripts/appearance/runtime.mjs");
const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");

async function mountApp() {
  await startAppearanceRuntime();
  const app = new JournalApp();
  const host = document.createElement("div");
  document.body.append(host);
  app.element = host;
  app._onFirstRender();
  const redraw = async () => {
    app._replaceHTML(await app._renderHTML(await app._prepareContext()), host);
    app._onRender();
  };
  app.render = redraw;
  await redraw();
  return { app, host, canvas: app._sharedCanvas() };
}

test.afterEach(async () => {
  disposeAppearanceRuntime();
  document.body.replaceChildren();
});

const pointer = (target, type, x, y, options = {}) => target.dispatchEvent(
  new MouseEvent(type, {
    bubbles: true, cancelable: true, clientX: x, clientY: y, ...options
  })
);
const contextmenu = (target, x, y) => {
  const event = new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y
  });
  target.dispatchEvent(event);
  return event;
};
const rightClick = (target, x, y) => {
  pointer(target, "pointerdown", x, y, { button: 2, buttons: 2 });
  pointer(target, "pointerup", x, y, { button: 2, buttons: 0 });
  return contextmenu(target, x, y);
};
const rightDrag = (target, canvas, from, to) => {
  pointer(target, "pointerdown", from[0], from[1], { button: 2, buttons: 2 });
  // Linux Chrome fires contextmenu on right press; it must never disarm or stop the drag.
  contextmenu(target, from[0], from[1]);
  pointer(canvas.root, "pointermove", to[0], to[1], { buttons: 2 });
  pointer(canvas.root, "pointerup", to[0], to[1], { button: 2, buttons: 0 });
};

test("board tool right click disarms, while right drag pans and leaves it armed", async () => {
  const { app, host, canvas } = await mountApp();
  try {
    host.querySelector(".journalinator-sub-board").click();
    assert.equal(canvas.visualBoards.armed, true);
    const before = { ...canvas.view };
    rightDrag(canvas.root, canvas, [100, 100], [140, 130]);
    assert.deepEqual([canvas.view.x - before.x, canvas.view.y - before.y], [40, 30]);
    assert.equal(canvas.visualBoards.armed, true, "right drag leaves the Board tool armed");
    rightClick(canvas.root, 700, 500);
    assert.equal(canvas.visualBoards.armed, false, "a right click disarms the Board tool");
  } finally {
    await app._onClose();
  }
});

test("link tool right drag pans with a contextmenu tail and right click disarms", async () => {
  const { app, host, canvas } = await mountApp();
  try {
    host.querySelector(".journalinator-link").click();
    assert.ok(canvas.linkPlacement);
    const before = { ...canvas.view };
    rightDrag(canvas.root, canvas, [100, 100], [130, 120]);
    assert.deepEqual([canvas.view.x - before.x, canvas.view.y - before.y], [30, 20]);
    assert.ok(canvas.linkPlacement, "right drag leaves the Link tool armed");
    rightClick(canvas.root, 700, 500);
    assert.equal(canvas.linkPlacement, null, "a right click disarms the Link tool");
  } finally {
    await app._onClose();
  }
});

test("laser right click cancels it and right drag pans over canvas objects and labels", async () => {
  const { app, host, canvas } = await mountApp();
  try {
    const laser = host.querySelector(".journalinator-laser");
    laser.click();
    assert.equal(app._laser.isArmed(), true);
    assert.equal(laser.getAttribute("aria-pressed"), "true");

    // Board name labels are protected UI for left clicks, but right drag still pans the camera.
    const boardName = canvas.root.querySelector(".jn-board-name");
    assert.ok(boardName);
    const before = { ...canvas.view };
    rightDrag(boardName, canvas, [200, 100], [250, 140]);
    assert.deepEqual([canvas.view.x - before.x, canvas.view.y - before.y], [50, 40],
      "right drag over a board label pans the camera");
    assert.equal(app._laser.isArmed(), true, "right drag leaves the laser armed");

    // A child that stops its own pointerdown must not lock right-drag panning either.
    const stopper = document.createElement("div");
    stopper.addEventListener("pointerdown", event => event.stopPropagation());
    canvas.root.append(stopper);
    const beforeStopper = { ...canvas.view };
    rightDrag(stopper, canvas, [300, 200], [325, 220]);
    assert.deepEqual([canvas.view.x - beforeStopper.x, canvas.view.y - beforeStopper.y], [25, 20],
      "right drag still pans over an element that stops pointerdown");
    stopper.remove();
    assert.equal(app._laser.isArmed(), true);

    const menu = rightClick(canvas.root, 700, 500);
    assert.equal(menu.defaultPrevented, true);
    assert.equal(app._laser.isArmed(), false, "a right click cancels the laser pointer");
    assert.equal(laser.getAttribute("aria-pressed"), "false");
  } finally {
    await app._onClose();
  }
});
