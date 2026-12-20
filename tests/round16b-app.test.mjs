import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser, JournalEntryPage } = await import("./fake-foundry.mjs");
const MODULE_ID = "fvtt-journalinator";
const gm = makeUser("Round16bAppGM001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env, {
  boards: { default: { x: 0, y: 0, width: 1200, height: 900, name: "Board 1", createdBy: gm.id } }
});
foundry.utils.cleanHTML = html => html;
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { this.closed = true; return this; }
    },
    DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
  },
  apps: { FilePicker: class { render() {} } }
};
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { startAppearanceRuntime, disposeAppearanceRuntime } = await import("../scripts/appearance/runtime.mjs");
const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { readCameraMemory, resetCameraMemory } = await import("../scripts/app/camera-memory.mjs");
const { boardArtworkCache } = await import("../scripts/board-raster.mjs");

async function mountApp() {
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
  return { app, host, redraw };
}

function stubCanvasRect(canvas, width = 1000, height = 600) {
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0
  });
  Object.defineProperties(canvas.root, {
    clientWidth: { value: width, configurable: true },
    clientHeight: { value: height, configurable: true }
  });
}

test("shared opening camera is scoped to the actual layout identity", async () => {
  resetCameraMemory();
  await startAppearanceRuntime();
  const originalIds = game.settings.get(MODULE_ID, "containerIds");
  let newLayout = null;
  let first = null;
  let second = null;
  let reopened = null;
  try {
    first = await mountApp();
    const firstCanvas = first.app._sharedCanvas();
    stubCanvasRect(firstCanvas);
    firstCanvas.hasCentered = true;
    firstCanvas.setView({ x: 12, y: 34, k: 0.8 });
    const saved = { ...firstCanvas.view };
    assert.deepEqual(saved, { x: 12, y: 34, k: 0.8 });
    await first.app._onClose();
    first = null;
    assert.equal(readCameraMemory({
      worldId: game.world.id, userId: gm.id, scope: "shared", workspaceId: "shared"
    }), null, "the obsolete unscoped shared camera key is never written");

    // A new layout in the same world/user must fit its first board, not inherit A's camera.
    newLayout = await JournalEntryPage.create({
      _id: "Round16bNewLayout",
      name: "__layout__",
      type: "fvtt-journalinator.layout",
      ownership: { default: -1, [gm.id]: 3 },
      system: {
        schemaVersion: 2,
        subBoards: {
          default: { x: 0, y: 0, width: 1200, height: 900, name: "Board 1", createdBy: gm.id }
        },
        cards: {}, labels: {}, pins: {}, pinLinks: {}, viewport: null
      }
    }, { parent: containers.shared, keepId: true });
    await game.settings.set(MODULE_ID, "containerIds", { ...originalIds, layoutPage: newLayout.id });
    second = await mountApp();
    const secondCanvas = second.app._sharedCanvas();
    stubCanvasRect(secondCanvas);
    secondCanvas.refreshGeometry();
    assert.equal(secondCanvas.hasCentered, true);
    assert.notDeepEqual(secondCanvas.view, saved,
      "a new layout identity ignores the previous layout's saved camera");
    const expected = {
      x: (1000 - 1200 * 552 / 900) / 2,
      y: 24,
      k: 552 / 900
    };
    assert.ok(Math.abs(secondCanvas.view.k - expected.k) < 1e-6,
      `new journal fits the first board: ${secondCanvas.view.k} vs ${expected.k}`);
    assert.ok(Math.abs(secondCanvas.view.x - expected.x) < 1e-6);
    assert.ok(Math.abs(secondCanvas.view.y - expected.y) < 1e-6);
    await second.app._onClose();
    second = null;

    // The same actual layout still restores the player's intentional saved view.
    await game.settings.set(MODULE_ID, "containerIds", originalIds);
    reopened = await mountApp();
    const reopenedCanvas = reopened.app._sharedCanvas();
    stubCanvasRect(reopenedCanvas);
    reopenedCanvas.refreshGeometry();
    assert.deepEqual(reopenedCanvas.view, saved,
      "same layout identity restores intentional pan/zoom");
  } finally {
    if (first) await first.app._onClose();
    if (second) await second.app._onClose();
    if (reopened) await reopened.app._onClose();
    await game.settings.set(MODULE_ID, "containerIds", originalIds);
    if (newLayout) await newLayout.delete();
    resetCameraMemory();
    disposeAppearanceRuntime();
    document.body.replaceChildren();
  }
});

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test("same-size shell renders keep Main and fresh Private board bitmaps visible", async () => {
  await startAppearanceRuntime();
  const originalCreate = globalThis.createImageBitmap;
  const originalContext = dom.window.HTMLCanvasElement.prototype.getContext;
  const originalAcquire = boardArtworkCache.acquire;
  const loads = [];
  const releases = [];
  globalThis.createImageBitmap = async () => ({ width: 1, height: 1, close() {} });
  dom.window.HTMLCanvasElement.prototype.getContext = function() {
    return { drawImage() {} };
  };
  boardArtworkCache.acquire = function(key) {
    loads.push(key);
    return {
      promise: Promise.resolve({ width: 1200, height: 900 }),
      release: () => releases.push(key)
    };
  };
  try {
    await privateStore.createFor(gm);
    for (const view of ["shared", "private"]) {
      loads.length = 0;
      releases.length = 0;
      const mounted = await mountApp();
      let canvas = null;
      try {
        if (view === "private") {
          mounted.app._setView("private");
          await mounted.redraw();
        }
        canvas = view === "private"
          ? mounted.app._privateWorkspace().canvas
          : mounted.app._sharedCanvas();
        stubCanvasRect(canvas);
        canvas.refreshGeometry();
        await flush();
        const bitmap = () => canvas.visualBoards.elements.get("default")
          ?.querySelector(".jn-board-bitmap");
        assert.equal(bitmap()?.hasAttribute("data-ready"), true, `${view} bitmap initially ready`);
        assert.equal(bitmap().width, 1200, `${view} bitmap width`);
        assert.equal(bitmap().height, 900, `${view} bitmap height`);
        const camera = { ...canvas.view };
        const acquired = loads.length;
        await mounted.redraw();
        await flush();
        assert.equal(canvas.root.isConnected, true);
        assert.equal(bitmap().hasAttribute("data-ready"), true,
          `${view} board bitmap stays painted after a same-size shell render`);
        assert.equal(bitmap().width, 1200);
        assert.equal(bitmap().height, 900);
        assert.deepEqual(canvas.view, camera, `${view} camera survives the shell render`);
        assert.equal(loads.length, acquired, `${view} shell render reuses the ready bitmap`);
      } finally {
        await mounted.app._onClose();
      }
    }
  } finally {
    boardArtworkCache.acquire = originalAcquire;
    dom.window.HTMLCanvasElement.prototype.getContext = originalContext;
    if (originalCreate === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = originalCreate;
    disposeAppearanceRuntime();
    document.body.replaceChildren();
  }
});

test("rendering and fitting preserve an existing empty desk without reseeding boards", async () => {
  await startAppearanceRuntime();
  const originalIds = game.settings.get(MODULE_ID, "containerIds");
  const layoutPage = containers.shared.pages.get(originalIds.layoutPage);
  const beforeShared = structuredClone(layoutPage.system);
  layoutPage.system.subBoards = {};
  layoutPage.system.cards = {};
  layoutPage.system.labels = {};
  layoutPage.system.pins = {};
  layoutPage.system.pinLinks = {};
  const page = await privateStore.createFor(gm);
  const empty = privateStore.read(page);
  empty.layout.subBoards = {};
  empty.layout.cards = {};
  empty.layout.labels = {};
  empty.layout.pins = {};
  empty.layout.pinLinks = {};
  await privateStore.save(page, empty, privateStore.flags(page).rev);
  const mounted = await mountApp();
  try {
    const canvas = mounted.app._sharedCanvas();
    stubCanvasRect(canvas);
    canvas.refreshGeometry();
    assert.equal(canvas.fitDesk(), false, "an empty existing desk has nothing to fit");
    assert.deepEqual(layoutPage.system.subBoards, {},
      "shared existing empty desk is not reseeded with a default board");
    mounted.app._setView("private");
    await mounted.redraw();
    const privateCanvas = mounted.app._privateWorkspace().canvas;
    stubCanvasRect(privateCanvas);
    privateCanvas.refreshGeometry();
    assert.equal(privateCanvas.fitDesk(), false, "existing empty private desk has nothing to fit");
    const stored = privateStore.read(page);
    assert.deepEqual(stored.layout.subBoards, {},
      "private existing empty desk is not reseeded with a default board");
    assert.deepEqual(stored.layout.cards, {});
  } finally {
    await mounted.app._onClose();
    layoutPage.system = beforeShared;
    await page.delete?.();
    await game.settings.set(MODULE_ID, "containerIds", originalIds);
    disposeAppearanceRuntime();
    document.body.replaceChildren();
  }
});
