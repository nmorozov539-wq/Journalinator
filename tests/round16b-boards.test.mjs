import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("Round16bGM000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env, { boards: {} });
foundry.utils.cleanHTML = html => html;
foundry.applications = { api: { DialogV2: { confirm: async () => true, wait: async () => null } } };

const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test("connected remount keeps bitmap artwork visible without camera reset or raster work", async () => {
  const { canvas, loads, releases, restoreContext } = bitmapCanvas({
    subBoards: { default: { x: 0, y: 0, width: 1200, height: 900, name: "Board 1", createdBy: gm.id } }
  });
  try {
    await flush();
    const layer = canvas.visualBoards;
    const bitmap = () => layer.elements.get("default")?.querySelector(".jn-board-bitmap");
    assert.equal(bitmap().hasAttribute("data-ready"), true);
    assert.equal(bitmap().width, 1200);
    assert.equal(bitmap().height, 900);
    const view = { ...canvas.view };
    const acquired = loads.length;

    canvas.root.remove();
    canvas.update(canvas.notes, canvas.layout, { deferGeometry: true });
    document.body.append(canvas.root);
    canvas.refreshGeometry();
    await flush();

    assert.equal(canvas.root.isConnected, true);
    assert.equal(bitmap().hasAttribute("data-ready"), true,
      "same-size shell remount restores the connected bitmap visibility");
    assert.equal(bitmap().width, 1200);
    assert.equal(bitmap().height, 900);
    assert.deepEqual(canvas.view, view, "remount does not reset the camera");
    assert.equal(loads.length, acquired, "remount reuses the existing artwork lease");
    assert.deepEqual(releases, [], "temporary detachment does not release the artwork lease");

    for (let index = 0; index < 3; index += 1) canvas.refreshGeometry();
    canvas.update(canvas.notes, canvas.layout);
    await flush();
    assert.deepEqual(canvas.view, view, "repeated geometry frames keep the camera");
    assert.equal(loads.length, acquired, "repeated geometry frames do no raster work");
    assert.equal(bitmap().hasAttribute("data-ready"), true);
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
    restoreContext();
  }
});

test("a board moved offscreen during a detached update releases on reconnect and restores when visible", async () => {
  const { canvas, loads, releases, restoreContext } = bitmapCanvas({
    subBoards: { default: { x: 0, y: 0, width: 1200, height: 900, name: "Board 1", createdBy: gm.id } }
  });
  try {
    await flush();
    const layer = canvas.visualBoards;
    const bitmap = () => layer.elements.get("default")?.querySelector(".jn-board-bitmap");
    assert.equal(bitmap().hasAttribute("data-ready"), true);
    const acquired = loads.length;
    canvas.root.remove();
    canvas.layout.subBoards.default.x = 5000;
    canvas.update(canvas.notes, canvas.layout, { deferGeometry: true });
    document.body.append(canvas.root);
    canvas.refreshGeometry();
    await flush();
    assert.equal(bitmap().hasAttribute("data-ready"), false);
    assert.equal(bitmap().width, 0);
    assert.equal(releases.length, 1, "offscreen board releases its lease once connected");
    canvas.layout.subBoards.default.x = 0;
    canvas.update(canvas.notes, canvas.layout);
    await flush();
    assert.equal(bitmap().hasAttribute("data-ready"), true);
    assert.equal(bitmap().width, 1200);
    assert.equal(loads.length, acquired + 1, "visible board acquires artwork once again");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
    restoreContext();
  }
});

function bitmapCanvas(layout) {
  const loads = [];
  const releases = [];
  const originalContext = dom.window.HTMLCanvasElement.prototype.getContext;
  const paints = [];
  dom.window.HTMLCanvasElement.prototype.getContext = function() {
    return { drawImage: (...args) => paints.push(args) };
  };
  const canvas = new JournalCanvas({
    onSelectNote() {},
    boardArtworkCache: {
      acquire(key) {
        loads.push(key);
        return {
          promise: Promise.resolve({ width: 1200, height: 900 }),
          release: () => releases.push(key)
        };
      }
    }
  });
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600
  });
  Object.defineProperties(canvas.root, {
    clientWidth: { value: 1000, configurable: true },
    clientHeight: { value: 600, configurable: true }
  });
  document.body.append(canvas.root);
  canvas.update([], layout);
  return { canvas, loads, releases, paints, restoreContext: () => {
    dom.window.HTMLCanvasElement.prototype.getContext = originalContext;
  } };
}
