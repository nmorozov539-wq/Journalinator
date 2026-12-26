import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "CustomEvent", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("MapGM0000000000001", { isGM: true, name: "GM" });
const player = makeUser("MapPlayer000000001", { name: "Alex" });
const env = installFoundry({ user: gm, users: [gm, player] });

const INITIAL_BOARDS = {
  alpha: { x: 0, y: 0, width: 1200, height: 900, name: "Alpha", createdBy: gm.id },
  beta: { x: 3000, y: 400, width: 1200, height: 900, name: "Beta", createdBy: gm.id },
  dup1: { x: 0, y: 1800, width: 800, height: 600, name: "Same", createdBy: gm.id },
  dup2: { x: 1600, y: 1800, width: 800, height: 600, name: "Same", createdBy: gm.id },
  far: { x: 9000, y: -2500, width: 1000, height: 700, name: "Far board", createdBy: gm.id }
};
const containers = await makeContainers(env, { boards: INITIAL_BOARDS });
foundry.utils.cleanHTML = html => html;
foundry.applications = {
  api: {
    ApplicationV2: class {
      constructor() { this.element = null; }
      render() { return this; }
      close() { return this; }
    },
    DialogV2: { confirm: async () => true, prompt: async () => null, wait: async () => null }
  },
  apps: { FilePicker: class { render() {} } }
};

const { default: JournalApp } = await import("../scripts/app/journal-app.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { notesStore } = await import("../scripts/store/notes-store.mjs");

const EN = JSON.parse(readFileSync(new URL("../lang/en.json", import.meta.url), "utf8"));
const RU = JSON.parse(readFileSync(new URL("../lang/ru.json", import.meta.url), "utf8"));
const layoutPage = containers.shared.pages.get(containers.ids.layoutPage);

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
  app.rendered = true;
  return { app, host, redraw };
}

async function closeApp(app, host) {
  try { await app?._onClose?.(); } catch { /* best effort */ }
  host?.remove();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(check, timeout = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (check()) return true;
    await sleep(10);
  }
  return false;
}

function mapParts(host) {
  const nav = host.querySelector(".jn-board-map");
  return {
    nav,
    core: nav?.querySelector(".jn-board-map-core"),
    shell: nav?.querySelector(".jn-board-map-shell"),
    stage: nav?.querySelector(".jn-board-map-stage"),
    tiles: [...(nav?.querySelectorAll(".jn-board-map-tile") ?? [])]
  };
}

function pointer(target, type, extra = {}) {
  const event = new MouseEvent(type, {
    bubbles: type !== "pointerenter" && type !== "pointerleave",
    cancelable: true, button: 0, ...extra
  });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  target.dispatchEvent(event);
  return event;
}

afterEach(() => {
  document.body.replaceChildren();
});

test("real Main shell mounts one overlay outside the canvas and navigates without writes or canvas takeover", async () => {
  const { app, host } = await mountApp();
  try {
    const root = host.querySelector(".journalinator-root");
    const canvas = app._sharedCanvas();
    const parts = mapParts(host);
    assert.ok(root && canvas);
    assert.equal(host.querySelectorAll(".jn-board-map").length, 1);
    assert.equal(parts.nav.parentElement, root, "map is a direct overlay sibling");
    assert.equal(canvas.root.contains(parts.nav), false, "map is outside the canvas root");
    assert.equal(host.querySelector(".journalinator-board-nav, .journalinator-navigate"), null);
    assert.equal(host.querySelector("aside.journalinator-toolrail .jn-map-shell"), null);
    assert.deepEqual(parts.tiles.map(tile => tile.dataset.boardId),
      ["alpha", "beta", "dup1", "dup2", "far"]);
    const tips = new Map(parts.tiles.map(tile =>
      [tile.dataset.boardId, tile.querySelector(".jn-board-map-tip").textContent]));
    assert.equal(tips.get("dup1"), "Same · dup1");
    assert.equal(tips.get("dup2"), "Same · dup2");
    assert.equal(parts.stage.style.width, "184px");
    assert.equal(parts.stage.style.height, "98px");

    const writesBefore = env.socketLog.length;
    const layoutBefore = structuredClone(layoutPage.system);
    const settingsBefore = structuredClone([...env.settings.entries()]);
    const navCalls = [];
    const originalNavigateDesk = canvas.navigateDesk.bind(canvas);
    const originalNavigateBoard = canvas.navigateBoard.bind(canvas);
    canvas.navigateDesk = () => { navCalls.push(["desk"]); return originalNavigateDesk(); };
    canvas.navigateBoard = id => { navCalls.push([id]); return originalNavigateBoard(id); };

    pointer(parts.core, "pointerenter");
    assert.equal(parts.nav.classList.contains("open"), true);
    assert.equal(parts.shell.hasAttribute("inert"), false);
    assert.equal(parts.nav.querySelectorAll("[id]").length, 0, "no document-global ids");

    const tileBeta = parts.tiles.find(tile => tile.dataset.boardId === "beta");
    const tileAlpha = parts.tiles.find(tile => tile.dataset.boardId === "alpha");
    const viewBefore = { ...canvas.view };
    // Map pointerdown is isolated from canvas input takeover/drag capture.
    pointer(tileBeta, "pointerdown");
    assert.equal(canvas.input.hasActiveGesture(), false);
    assert.equal(canvas.root.hasPointerCapture?.(1) ?? false, false);
    pointer(tileBeta, "pointerup");
    assert.deepEqual(canvas.view, viewBefore, "pressing a tile never moves the camera");

    tileBeta.click();
    tileAlpha.click();
    await Promise.resolve();
    assert.deepEqual(navCalls, [["beta"], ["alpha"]], "rapid retarget uses 17a navigation in order");
    assert.equal(parts.nav.classList.contains("open"), true);
    const target = parts.tiles.find(tile => tile.classList.contains("is-target"));
    assert.equal(target?.dataset.boardId, "alpha");
    assert.equal(target?.getAttribute("aria-current"), "true");
    parts.core.click();
    await Promise.resolve();
    assert.equal(navCalls.at(-1)[0], "desk");

    assert.equal(env.socketLog.length, writesBefore, "navigation sends no socket write");
    assert.deepEqual(layoutPage.system, layoutBefore, "layout page is untouched");
    assert.deepEqual([...env.settings.entries()], settingsBefore, "settings are untouched");
    assert.deepEqual(notesStore.getAllNotes(), []);
    assert.equal(canvas.getSelectedNoteIds().length, 0, "selection is untouched");
    assert.equal(host.querySelector(".jn-note-editor"), null, "navigation opens no editor");
  } finally {
    await closeApp(app, host);
  }
});

test("peer board changes update the open map in place while note edits do not recompute it", async () => {
  const { app, host } = await mountApp();
  try {
    const canvas = app._sharedCanvas();
    const parts = mapParts(host);
    pointer(parts.core, "pointerenter");
    assert.equal(parts.nav.classList.contains("open"), true);
    const tileBeta = parts.tiles.find(tile => tile.dataset.boardId === "beta");
    const oldGeometry = [tileBeta.style.left, tileBeta.style.top, tileBeta.style.width, tileBeta.style.height].join("|");
    tileBeta.click();
    await Promise.resolve();
    assert.equal(tileBeta.classList.contains("is-target"), true);

    // Peer update lands through the normal layout-page hook and canvas.update path.
    await layoutPage.update({
      system: { subBoards: { beta: { x: 5200, y: 1400, name: "Beta peer" } } }
    });
    assert.ok(await waitFor(() => tileBeta.querySelector(".jn-board-map-tip").textContent === "Beta peer"),
      "peer update refreshes the open map without reopening");
    const afterPeer = mapParts(host);
    const movedBeta = afterPeer.tiles.find(tile => tile.dataset.boardId === "beta");
    assert.equal(movedBeta, tileBeta, "stable DOM identity survives peer updates");
    assert.notEqual([movedBeta.style.left, movedBeta.style.top, movedBeta.style.width, movedBeta.style.height].join("|"),
      oldGeometry, "peer move refreshes tile geometry");
    assert.equal(movedBeta.classList.contains("is-target"), false, "moved target is cleared as stale");
    assert.equal(afterPeer.nav.classList.contains("open"), true, "map remained open through the update");
    assert.equal(host.querySelectorAll(".jn-board-map").length, 1);

    // A note-content refresh does not dispatch a board-map recompute or replace tiles.
    const beforeTiles = afterPeer.tiles.map(tile => tile);
    const beforeStyle = movedBeta.getAttribute("style");
    notesStore; // keep the store module referenced without adding a note page
    const notes = canvas.notes;
    const layout = canvas.layout;
    canvas.update(notes, layout);
    const afterNote = mapParts(host);
    assert.deepEqual(afterNote.tiles, beforeTiles, "note refresh keeps the same tile DOM");
    assert.equal(afterNote.tiles.find(tile => tile.dataset.boardId === "beta").getAttribute("style"),
      beforeStyle, "unchanged board geometry is not recomputed from note edits");
    assert.equal(afterNote.nav.classList.contains("open"), true);
  } finally {
    await closeApp(app, host);
  }

  // Restore the mutated board so later files/tests in this process see the baseline fixture.
  await layoutPage.update({
    system: { subBoards: { beta: { ...INITIAL_BOARDS.beta } } }
  });
});

test("manual wheel and pan interventions clear the stale target while travel keeps it without rebuilding", async () => {
  const { app, host } = await mountApp();
  try {
    const canvas = app._sharedCanvas();
    const writesBefore = env.socketLog.length;
    const rect = { left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600, x: 0, y: 0 };
    const getRect = () => ({ ...rect });
    canvas.root.getBoundingClientRect = getRect;
    canvas.canvasViewport.getBoundingClientRect = getRect;
    Object.defineProperties(canvas.root, {
      clientWidth: { value: 1000, configurable: true },
      clientHeight: { value: 600, configurable: true }
    });
    Object.defineProperties(canvas.canvasViewport, {
      clientWidth: { value: 1000, configurable: true },
      clientHeight: { value: 600, configurable: true }
    });
    const parts = mapParts(host);
    pointer(parts.core, "pointerenter");
    const tileBeta = parts.tiles.find(tile => tile.dataset.boardId === "beta");
    const tileAlpha = parts.tiles.find(tile => tile.dataset.boardId === "alpha");
    let boardReads = 0;
    const originalList = canvas.listBoardRects.bind(canvas);
    canvas.listBoardRects = () => {
      boardReads += 1;
      return originalList();
    };
    tileBeta.click();
    await Promise.resolve();
    assert.equal(tileBeta.classList.contains("is-target"), true);
    assert.equal(tileBeta.getAttribute("aria-current"), "true");
    const readsAfterActivate = boardReads;
    const geometry = tileBeta.getAttribute("style");

    await sleep(80);
    assert.equal(canvas.cameraTravel.isActive(), true, "travel is still in flight");
    assert.equal(tileBeta.classList.contains("is-target"), true, "active target stays during travel");
    assert.equal(boardReads, readsAfterActivate, "camera travel frames do not rebuild the map");
    assert.ok(await waitFor(() => canvas.cameraTravel.isActive() === false, 2000),
      "navigation travel completes");
    assert.equal(tileBeta.classList.contains("is-target"), true, "target stays after completion");
    assert.equal(tileBeta.getAttribute("aria-current"), "true");
    assert.equal(boardReads, readsAfterActivate, "completion frames do not rebuild the map");
    assert.equal(tileBeta.getAttribute("style"), geometry, "tile DOM/geometry stays stable");

    // Wheel zoom is a manual camera intervention: the abandoned tile is no longer targeted.
    const wheel = new dom.window.Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperties(wheel, {
      deltaY: { value: -120 }, deltaMode: { value: 0 },
      clientX: { value: 500 }, clientY: { value: 300 },
      ctrlKey: { value: false }, altKey: { value: false }
    });
    canvas.root.dispatchEvent(wheel);
    assert.equal(host.querySelectorAll(".jn-board-map .is-target").length, 0,
      "wheel clears the stale target");
    assert.equal(tileBeta.hasAttribute("aria-current"), false);
    assert.equal(tileBeta.parentNode, parts.stage);
    assert.equal(parts.tiles.find(tile => tile.dataset.boardId === "beta"), tileBeta,
      "tile element is not rebuilt");
    assert.equal(boardReads, readsAfterActivate, "clearing target on wheel does not re-read layout");
    assert.equal(tileBeta.getAttribute("style"), geometry, "wheel clear reuses the same tile geometry");

    // Panning after a completed navigation is also a manual intervention.
    tileAlpha.click();
    await Promise.resolve();
    assert.ok(await waitFor(() => canvas.cameraTravel.isActive() === false, 2000));
    assert.equal(tileAlpha.classList.contains("is-target"), true);
    const readsAfterAlpha = boardReads;
    const panDown = new dom.window.MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, button: 2, clientX: 300, clientY: 200
    });
    Object.defineProperties(panDown, {
      pointerId: { value: 7 }, isPrimary: { value: true }, buttons: { value: 2 }
    });
    canvas.root.dispatchEvent(panDown);
    const panMove = new dom.window.MouseEvent("pointermove", {
      bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: 360, clientY: 240
    });
    Object.defineProperties(panMove, {
      pointerId: { value: 7 }, isPrimary: { value: true }
    });
    canvas.root.dispatchEvent(panMove);
    canvas.root.dispatchEvent(new dom.window.MouseEvent("pointerup", {
      bubbles: true, cancelable: true, button: 2, clientX: 360, clientY: 240
    }));
    assert.equal(host.querySelectorAll(".jn-board-map .is-target").length, 0,
      "pan clears the stale target");
    assert.equal(tileAlpha.hasAttribute("aria-current"), false);
    assert.equal(boardReads, readsAfterAlpha, "pan clear does not rebuild the map");
    assert.equal(env.socketLog.length, writesBefore, "manual camera takeover still writes nothing");
  } finally {
    await closeApp(app, host);
  }
});

test("Private workspace uses its own map and canvas; EN/RU and cream-paper themes stay localized and intact", async () => {
  await privateStore.createFor(gm);
  const { app, host, redraw } = await mountApp();
  const originalLocalize = game.i18n.localize;
  try {
    const shared = app._sharedCanvas();
    const sharedCalls = [];
    const originalSharedBoard = shared.navigateBoard.bind(shared);
    shared.navigateBoard = id => { sharedCalls.push(id); return originalSharedBoard(id); };
    app._setView("private");
    await redraw();

    const privateCanvas = app._privateWorkspace().canvas;
    const parts = mapParts(host);
    assert.ok(parts.nav, "private workspace keeps the same single map overlay");
    assert.equal(host.querySelectorAll(".jn-board-map").length, 1);
    assert.equal(host.querySelector(".journalinator-board-nav, .journalinator-navigate"), null);
    assert.ok(parts.tiles.length >= 1);
    assert.ok(parts.tiles.every(tile => tile.dataset.boardId === "default"));
    const privateCalls = [];
    const originalPrivateBoard = privateCanvas.navigateBoard.bind(privateCanvas);
    privateCanvas.navigateBoard = id => { privateCalls.push(id); return originalPrivateBoard(id); };
    pointer(parts.core, "pointerenter");
    parts.tiles[0].click();
    await Promise.resolve();
    assert.deepEqual(privateCalls, ["default"]);
    assert.deepEqual(sharedCalls, [], "private map never touches the shared canvas");

    // Theme switch (cream paper among the real board backgrounds) leaves the map shell present.
    const oldTheme = game.settings.get("fvtt-journalinator", "boardTheme");
    await game.settings.set("fvtt-journalinator", "boardTheme", "grey-paper");
    await redraw();
    assert.ok(host.querySelector(".jn-board-map"), "map survives a theme rerender");
    assert.equal(host.querySelectorAll(".jn-board-map").length, 1);

    // Russian localization applies to shell markup and dynamic tile labels without markup parsing.
    game.i18n.localize = (key, data) => {
      const text = RU[key] ?? EN[key] ?? key;
      return data ? text.replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? "")) : text;
    };
    await redraw();
    const ru = mapParts(host);
    assert.equal(ru.nav.getAttribute("aria-label"), "Карта досок");
    assert.equal(ru.core.getAttribute("aria-label"), "Карта досок. Нажмите, чтобы показать весь стол.");
    assert.equal(ru.core.title, "Карта досок. Нажмите, чтобы показать весь стол.");
    assert.equal(ru.stage.getAttribute("aria-label"), "Доски");
    assert.match(ru.tiles[0].getAttribute("aria-label"), /^Перейти к доске: .*клавиша 1$/);
    await game.settings.set("fvtt-journalinator", "boardTheme", oldTheme ?? "stylized");
  } finally {
    game.i18n.localize = originalLocalize;
    await closeApp(app, host);
  }
});

test("real shell shows the localized empty map and no writes when the desk has no boards", async () => {
  const savedBoards = structuredClone(layoutPage.system.subBoards);
  // Delete through the same document-update path used by board removal.
  const change = {
    system: { subBoards: Object.fromEntries(Object.keys(savedBoards).map(id => [`-=${id}`, null])) }
  };
  const { app, host } = await mountApp();
  try {
    const writesBefore = env.socketLog.length;
    await layoutPage.update(change);
    await waitFor(() => mapParts(host).tiles.length === 0, 500);
    const parts = mapParts(host);
    assert.equal(parts.tiles.length, 0);
    assert.equal(parts.stage.querySelector(".jn-board-map-empty").hidden, false);
    assert.equal(parts.stage.querySelector(".jn-board-map-empty").textContent, "No boards");
    pointer(parts.core, "pointerenter");
    assert.equal(parts.nav.classList.contains("open"), true);
    parts.core.click();
    await Promise.resolve();
    assert.equal(env.socketLog.length, writesBefore, "Fit desk on an empty desk writes nothing");
    assert.equal(host.querySelectorAll(".jn-board-map").length, 1);
  } finally {
    await closeApp(app, host);
    // Restore through the same document model for the remaining test file process.
    await layoutPage.update({ system: { subBoards: savedBoards } });
  }
});
