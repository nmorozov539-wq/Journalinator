import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
const doc = dom.window.document;
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "CustomEvent", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

const EN = JSON.parse(readFileSync(new URL("../lang/en.json", import.meta.url), "utf8"));
const RU = JSON.parse(readFileSync(new URL("../lang/ru.json", import.meta.url), "utf8"));
let language = "en";
function localize(key, data) {
  const value = (language === "ru" ? RU : EN)[key] ?? key;
  return data ? value.replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? "")) : value;
}
function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}
globalThis.game = {
  i18n: { localize },
  tooltip: null,
  user: { id: "player-1", isGM: false },
  settings: { get: () => null, set: async () => {} },
  users: { get: () => null }
};
globalThis.foundry = {
  utils: { escapeHTML },
  applications: { api: { DialogV2: {} } }
};

const { renderToolbar, createTopbarController } = await import("../scripts/app/journal-app/topbar.mjs");
const {
  renderBoardMapHTML, createBoardNavigationController, BOARD_MAP_LEAVE_GRACE_MS
} = await import("../scripts/app/journal-app/board-navigation.mjs");
const { renderShellHTML } = await import("../scripts/app/journal-app/shell.mjs");
const { createActions } = await import("../scripts/app/journal-app/actions.mjs");
const { createActionDispatcher } = await import("../scripts/app/actions/dispatcher.mjs");
const { createActionRegistry } = await import("../scripts/app/actions/registry.mjs");
const { normalizeBinding } = await import("../scripts/app/actions/keybindings.mjs");
const { computeMapLayout } = await import("../scripts/app/journal-app/board-map-layout.mjs");

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function rectBoard(id, name, x = 0, y = 0, width = 1200, height = 900) {
  return { id, name, rect: { x, y, w: width, h: height } };
}

function canvasDouble({
  boards = [],
  selected = [],
  navigation = "navigate",
  missingListBoards = false,
  missingListRects = false,
  missingFitDesk = false,
  missingFitBoard = false,
  missingNavigateDesk = false,
  missingNavigateBoard = false,
  navigateResult = true
} = {}) {
  const calls = [];
  let liveBoards = boards.map(board => ({ ...board, rect: { ...board.rect } }));
  const canvas = {
    calls,
    root: doc.createElement("div"),
    readOnly: false,
    visualBoards: { armed: false, deactivate() {} },
    input: { cancelPinInteraction() {} },
    notePlacement: false,
    pinTool: false,
    linkPlacement: null,
    selectedNoteIds: new Set(selected),
    selectedNoteId: selected[0] ?? null,
    getSelectedNoteIds() { return [...this.selectedNoteIds]; },
    fitNotes(ids) { calls.push(["fitNotes", ids]); return true; },
    setBoards(next, { notify = true } = {}) {
      liveBoards = next.map(board => ({ ...board, rect: { ...board.rect } }));
      if (notify) {
        canvas.root.dispatchEvent(new dom.window.Event("journalinatorboardschange", { bubbles: true }));
      }
    }
  };
  canvas.root.className = "jn-canvas";
  if (!missingListBoards) {
    canvas.listBoards = () => {
      calls.push(["listBoards"]);
      return liveBoards.map(({ id, name }) => ({ id, name }));
    };
  }
  if (!missingListRects) {
    canvas.listBoardRects = () => {
      calls.push(["listBoardRects"]);
      return liveBoards.map(({ id, name, rect }) => ({ id, name, rect: { ...rect } }));
    };
  }
  if (navigation === "navigate") {
    if (!missingNavigateDesk) {
      canvas.navigateDesk = () => {
        calls.push(["navigateDesk"]);
        return navigateResult;
      };
    }
    if (!missingNavigateBoard) {
      canvas.navigateBoard = id => {
        calls.push(["navigateBoard", id]);
        return navigateResult;
      };
    }
  }
  if (!missingFitDesk) {
    canvas.fitDesk = () => {
      calls.push(["fitDesk"]);
      return true;
    };
  }
  if (!missingFitBoard) {
    canvas.fitBoard = id => {
      calls.push(["fitBoard", id]);
      return true;
    };
  }
  return canvas;
}

function hostDouble({ view = "shared", shared, privateWorkspace = null } = {}) {
  const host = {
    element: null,
    _view: view,
    _shared: shared,
    _private: privateWorkspace,
    _actions: null,
    _laser: { isArmed: () => false },
    _creation: {
      closeActiveMenu() { return false; },
      cancelShortcutPlacement() {},
      updateLabels() {}
    },
    _search: { clearAll() {} },
    _undo: { undoLatest() {}, redoLatest() {} },
    syncCount: 0,
    _currentView() { return this._view; },
    _sharedCanvas() { return this._shared; },
    _privateWorkspace() { return this._private; },
    _syncSelectionControls() { this.syncCount += 1; },
    render() {}
  };
  return host;
}

function toolbarMarkup({ privateView = false, privatePage = true } = {}) {
  return renderToolbar({
    context: {
      privatePage: privateView && privatePage ? { id: "private-page" } : null,
      appearanceAvailable: false,
      canManagePrivate: false
    },
    privateView,
    offline: false,
    incomingCount: 0,
    creationName: "",
    filterAuthors: new Set(),
    layoutFilter: null,
    selectionMode: "all",
    excludeMainPins: false,
    sharedPinActive: false,
    privatePinActive: false,
    searchPanel: '<div class="journalinator-search-wrap"><input class="journalinator-search" value=""></div>',
    query: ""
  });
}

function mountShell(host, controller = createTopbarController(host), options = {}) {
  const root = doc.createElement("div");
  root.className = "journalinator-root";
  root.innerHTML = `<aside class="journalinator-topbar journalinator-toolrail" role="toolbar">${toolbarMarkup(options)}</aside>
    <div class="journalinator-body"><div class="journalinator-canvas-slot"></div></div>
    ${renderBoardMapHTML()}`;
  doc.body.append(root);
  const slot = root.querySelector(".journalinator-canvas-slot");
  const canvas = host._currentView() === "private"
    ? host._privateWorkspace()?.canvas : host._sharedCanvas();
  if (canvas?.root) slot.append(canvas.root);
  host.element = root;
  controller.bindFit(root);
  controller.bindShellControls(root);
  return {
    root, controller, rail: root.querySelector(".journalinator-toolrail"),
    slot, map: root.querySelector(".jn-board-map"), canvas
  };
}

function cleanup(host, root) {
  host._toolrailDocCleanup?.();
  host._toolrailDocCleanup = null;
  root?.remove();
}

function mapParts(root) {
  const nav = root.querySelector(".jn-board-map");
  return {
    nav,
    core: nav?.querySelector(".jn-board-map-core"),
    shell: nav?.querySelector(".jn-board-map-shell"),
    stage: nav?.querySelector(".jn-board-map-stage"),
    tiles: [...(nav?.querySelectorAll(".jn-board-map-tile") ?? [])]
  };
}

function pointer(target, type, extra = {}) {
  const event = new dom.window.MouseEvent(type, {
    bubbles: type !== "pointerenter" && type !== "pointerleave",
    cancelable: true, button: 0, ...extra
  });
  Object.defineProperty(event, "pointerType", { value: extra.pointerType ?? "mouse" });
  target.dispatchEvent(event);
  return event;
}

function key(target, keyName, extra = {}) {
  const code = extra.code ?? (keyName === " " ? "Space"
    : /^[0-9]$/.test(keyName) ? `Digit${keyName}` : keyName);
  const event = new dom.window.KeyboardEvent("keydown", {
    key: keyName, code, bubbles: true, cancelable: true, ...extra
  });
  target.dispatchEvent(event);
  return event;
}

function keyup(target, keyName, extra = {}) {
  const event = new dom.window.KeyboardEvent("keyup", {
    key: keyName, bubbles: true, cancelable: true, ...extra
  });
  target.dispatchEvent(event);
  return event;
}

function hoverOpen(root) {
  const parts = mapParts(root);
  pointer(parts.core, "pointerenter");
  return parts;
}

function callsNamed(canvas, ...names) {
  return canvas.calls.filter(([name]) => names.includes(name));
}

test("shell renders one floating map sibling outside the canvas instead of a rail dropdown in EN/RU", () => {
  language = "en";
  const shared = canvasDouble({ boards: [rectBoard("a", "Alpha")] });
  const sharedHost = hostDouble({ shared });
  const sharedMount = mountShell(sharedHost);
  try {
    assert.equal(sharedMount.rail.querySelector(".journalinator-board-nav"), null);
    assert.equal(sharedMount.rail.querySelector(".journalinator-navigate"), null);
    assert.equal(sharedMount.rail.querySelector("details.journalinator-board-nav"), null,
      "the rail no longer carries the navigation dropdown");
    assert.equal(sharedMount.root.querySelectorAll(".jn-board-map").length, 1);
    const parts = mapParts(sharedMount.root);
    assert.equal(parts.nav.parentElement, sharedMount.root, "overlay is a direct shell sibling");
    assert.equal(sharedMount.slot.contains(parts.nav), false, "overlay sits outside the canvas body");
    assert.equal(parts.nav.querySelectorAll("[id]").length, 0, "map does not rely on document-global ids");
    assert.equal(parts.core.tagName, "BUTTON");
    assert.equal(parts.core.getAttribute("aria-label"), "Board map. Click to fit the desk.");
    assert.equal(parts.core.getAttribute("aria-expanded"), "false");
    assert.equal(parts.stage.getAttribute("role"), "group");
    assert.equal(parts.stage.getAttribute("aria-label"), "Boards");
    assert.equal(parts.shell.hasAttribute("inert"), true);
    assert.equal(parts.shell.getAttribute("aria-hidden"), "true");
    assert.equal(parts.core.querySelector(".jn-board-map-core-key").textContent, "0");
    assert.equal(parts.tiles[0].tabIndex, -1);
  } finally {
    cleanup(sharedHost, sharedMount.root);
  }

  const privateCanvas = canvasDouble({ boards: [rectBoard("p", "Private")] });
  const privateHost = hostDouble({
    view: "private", shared,
    privateWorkspace: { page: { id: "private-page" }, canvas: privateCanvas }
  });
  const privateMount = mountShell(privateHost, createTopbarController(privateHost),
    { privateView: true, privatePage: true });
  try {
    assert.equal(privateMount.rail.querySelector(".journalinator-private-fit"), null,
      "Fit is retired from the private rail");
    assert.equal(privateMount.rail.querySelector(".journalinator-board-nav"), null);
    const parts = mapParts(privateMount.root);
    assert.equal(parts.tiles.length, 1);
    assert.equal(parts.tiles[0].dataset.boardId, "p");
  } finally {
    cleanup(privateHost, privateMount.root);
  }

  language = "ru";
  const ruCanvas = canvasDouble({ boards: [] });
  const ruHost = hostDouble({ shared: ruCanvas });
  const ruMount = mountShell(ruHost);
  try {
    const parts = mapParts(ruMount.root);
    assert.equal(parts.nav.getAttribute("aria-label"), "Карта досок");
    assert.equal(parts.core.getAttribute("aria-label"), "Карта досок. Нажмите, чтобы показать весь стол.");
    assert.equal(parts.stage.getAttribute("aria-label"), "Доски");
    assert.equal(parts.stage.querySelector(".jn-board-map-empty").textContent, "Досок нет");
    hoverOpen(ruMount.root);
    assert.equal(parts.nav.classList.contains("open"), true);
    assert.equal(parts.shell.hasAttribute("inert"), false);
    assert.equal(parts.shell.getAttribute("aria-hidden"), "false");
  } finally {
    language = "en";
    cleanup(ruHost, ruMount.root);
  }

  const gateHtml = renderShellHTML({
    context: {
      privatePage: null, pendingPage: null, gmOnline: true, directWrite: false,
      sharedWritable: false, canManagePrivate: false, authors: [], appearanceAvailable: false
    },
    privateView: true, query: "", filterAuthors: new Set(), layoutFilter: null,
    selectionMode: "all", excludeMainPins: false, sharedPinActive: false,
    privatePinActive: false, creationName: "", incomingCount: 0, viewMenuOpen: false
  });
  assert.equal(gateHtml.includes("jn-board-map"), false,
    "the private gate without an active workspace has no map overlay");
});

test("spatial tiles key by stable ID with safe names, duplicates, long labels and full tooltips", () => {
  language = "en";
  const longName = "A very long board name ".repeat(8).trim();
  const shared = canvasDouble({
    selected: ["note-a", "note-b"],
    boards: [
      rectBoard("board-4", "Alpha"),
      rectBoard("board-1", "Alpha", 1400, 0),
      rectBoard("board-2", '<img src=x onerror="window.__xss=1"> & "quoted"', 0, 1000),
      rectBoard("board-3", longName, 1400, 1000)
    ]
  });
  const host = hostDouble({ shared });
  const mount = mountShell(host);
  try {
    const parts = mapParts(mount.root);
    assert.equal(parts.tiles.length, 4, "no list rows are rendered, only spatial tiles");
    assert.equal(parts.stage.querySelector("img"), null);
    assert.equal(dom.window.__xss, undefined);
    assert.equal(parts.stage.querySelector("ul, ol, [role='menu'], [role='menuitem']"), null);
    const byId = new Map(parts.tiles.map(tile => [tile.dataset.boardId, tile]));
    const tipOf = id => byId.get(id).querySelector(".jn-board-map-tip").textContent;
    assert.equal(tipOf("board-4"), "Alpha · board-4", "duplicate names include the stable ID");
    assert.equal(tipOf("board-1"), "Alpha · board-1");
    assert.equal(tipOf("board-2"), '<img src=x onerror="window.__xss=1"> & "quoted"');
    assert.equal(tipOf("board-3"), longName, "long names stay complete");
    assert.equal(byId.get("board-2").title, tipOf("board-2"));
    // Initial shortcut assignment follows deterministic board-ID order, not display order.
    assert.equal(byId.get("board-1").querySelector(".jn-board-map-key").textContent, "1");
    assert.equal(byId.get("board-2").querySelector(".jn-board-map-key").textContent, "2");
    assert.equal(byId.get("board-3").querySelector(".jn-board-map-key").textContent, "3");
    assert.equal(byId.get("board-4").querySelector(".jn-board-map-key").textContent, "4");
    assert.equal(byId.get("board-1").getAttribute("aria-label"),
      "Go to board: Alpha · board-1, shortcut 1");
    assert.equal(byId.get("board-3").getAttribute("aria-label"),
      `Go to board: ${longName}, shortcut 3`);
    // Stage and tile geometry are halved once from computeMapLayout; labels stay full size.
    const layout = computeMapLayout([
      { id: "board-4", x: 0, y: 0, w: 1200, h: 900 },
      { id: "board-1", x: 1400, y: 0, w: 1200, h: 900 },
      { id: "board-2", x: 0, y: 1000, w: 1200, h: 900 },
      { id: "board-3", x: 1400, y: 1000, w: 1200, h: 900 }
    ], 1024);
    assert.equal(parts.stage.style.width, `${layout.W / 2}px`);
    assert.equal(parts.stage.style.height, `${layout.H / 2}px`);
    assert.equal(parts.shell.style.width, `${layout.W / 2}px`);
    const firstLayoutTile = layout.tiles[0];
    const px = value => Number.parseFloat(value);
    assert.ok(Math.abs(px(parts.tiles[0].style.width) - firstLayoutTile.w / 2) < 0.01);
    assert.ok(Math.abs(px(parts.tiles[0].style.height) - firstLayoutTile.h / 2) < 0.01);
    assert.ok(Math.abs(px(parts.tiles[0].style.left) - firstLayoutTile.x / 2) < 0.01);
    assert.ok(Math.abs(px(parts.tiles[0].style.top) - firstLayoutTile.y / 2) < 0.01);
    assert.deepEqual([...shared.selectedNoteIds], ["note-a", "note-b"]);
    assert.equal(host.syncCount, 0);
  } finally {
    cleanup(host, mount.root);
  }

  language = "ru";
  const ru = canvasDouble({ boards: [rectBoard("a", "Альфа"), rectBoard("b", "Альфа")] });
  const ruHost = hostDouble({ shared: ru });
  const ruMount = mountShell(ruHost);
  try {
    const [first] = mapParts(ruMount.root).tiles;
    assert.equal(first.querySelector(".jn-board-map-tip").textContent, "Альфа · a");
    assert.equal(first.getAttribute("aria-label"), "Перейти к доске: Альфа · a, клавиша 1");
  } finally {
    language = "en";
    cleanup(ruHost, ruMount.root);
  }
});

test("hover and focus open without moving the camera; leave grace, reentry and mouse focus close predictably", async () => {
  const shared = canvasDouble({ boards: [rectBoard("a", "A"), rectBoard("b", "B", 1600, 0)] });
  const host = hostDouble({ shared });
  const mount = mountShell(host);
  try {
    const parts = mapParts(mount.root);
    assert.equal(callsNamed(shared, "navigateDesk", "navigateBoard", "fitDesk", "fitBoard").length, 0);
    pointer(parts.core, "pointerenter");
    assert.equal(parts.nav.classList.contains("open"), true);
    assert.equal(parts.core.getAttribute("aria-expanded"), "true");
    assert.equal(parts.shell.hasAttribute("inert"), false);
    assert.equal(parts.shell.getAttribute("aria-hidden"), "false");
    assert.ok(parts.tiles.every(tile => tile.tabIndex === 0));
    assert.equal(callsNamed(shared, "navigateDesk", "navigateBoard").length, 0,
      "revealing the map never moves the camera");

    pointer(parts.nav, "pointerleave");
    await sleep(120);
    assert.equal(parts.nav.classList.contains("open"), true, "leave grace keeps the map open");
    pointer(parts.nav, "pointerenter");
    await sleep(BOARD_MAP_LEAVE_GRACE_MS + 60);
    assert.equal(parts.nav.classList.contains("open"), true, "reentry cancels the pending close");

    pointer(parts.nav, "pointerleave");
    await sleep(BOARD_MAP_LEAVE_GRACE_MS + 60);
    assert.equal(parts.nav.classList.contains("open"), false);
    assert.equal(parts.shell.hasAttribute("inert"), true);
    assert.equal(parts.core.getAttribute("aria-expanded"), "false");
    assert.ok(parts.tiles.every(tile => tile.tabIndex === -1));

    // Keyboard-driven focus reveals the map without camera motion.
    key(doc.body, "Tab");
    parts.core.focus();
    assert.equal(parts.nav.classList.contains("open"), true);
    assert.equal(parts.nav.classList.contains("is-keyboard"), true);
    assert.equal(callsNamed(shared, "navigateDesk", "navigateBoard").length, 0);

    // A pointer-focused tile must not pin the map open after the pointer leaves.
    pointer(parts.nav, "pointerdown");
    pointer(parts.tiles[0], "pointerdown");
    parts.tiles[0].focus();
    assert.equal(parts.nav.classList.contains("is-keyboard"), false);
    pointer(parts.nav, "pointerleave");
    await sleep(BOARD_MAP_LEAVE_GRACE_MS + 60);
    assert.equal(parts.nav.classList.contains("open"), false,
      "mouse focus does not keep the map open indefinitely");
  } finally {
    cleanup(host, mount.root);
  }
});

test("core and tile activation use 17a navigation, keep the map open and retarget rapidly", async () => {
  const shared = canvasDouble({
    boards: [rectBoard("a", "A"), rectBoard("b", "B", 1600, 0), rectBoard("c", "C", 3200, 0)],
    selected: ["note-a"]
  });
  const host = hostDouble({ shared });
  host._actions = createActions(host);
  const mount = mountShell(host);
  try {
    const parts = mapParts(mount.root);
    hoverOpen(mount.root);
    parts.core.click();
    await Promise.resolve();
    assert.deepEqual(callsNamed(shared, "navigateDesk", "navigateBoard"), [["navigateDesk"]]);
    assert.equal(parts.core.classList.contains("is-target"), true);
    assert.equal(parts.nav.classList.contains("open"), true);

    parts.tiles[0].click();
    await Promise.resolve();
    parts.tiles[1].click();
    await Promise.resolve();
    assert.deepEqual(callsNamed(shared, "navigateDesk", "navigateBoard"), [
      ["navigateDesk"], ["navigateBoard", "a"], ["navigateBoard", "b"]
    ], "rapid retarget forwards every destination in order");
    assert.equal(parts.nav.classList.contains("open"), true, "clicking a tile keeps the map open");
    assert.equal(parts.tiles[0].classList.contains("is-target"), false);
    assert.equal(parts.tiles[0].hasAttribute("aria-current"), false);
    assert.equal(parts.tiles[1].classList.contains("is-target"), true);
    assert.equal(parts.tiles[1].getAttribute("aria-current"), "true");
    assert.equal(parts.core.classList.contains("is-target"), false);
    assert.deepEqual([...shared.selectedNoteIds], ["note-a"], "navigation never changes selection");
    assert.equal(host.syncCount, 0, "camera navigation does not resync note selection");
    assert.equal(shared.calls.some(([name]) => name === "fitNotes"), false);
  } finally {
    host._actions.dispose();
    cleanup(host, mount.root);
  }
});

test("keyboard navigation is scoped to the focused map and never leaks to global shortcuts or editors", async () => {
  const shared = canvasDouble({
    boards: [rectBoard("b", "Bee", 1600, 0), rectBoard("a", "Ay", 0, 0), rectBoard("c", "Cee", 3200, 0)]
  });
  const host = hostDouble({ shared });
  const mount = mountShell(host);
  try {
    const parts = mapParts(mount.root);
    const outside = doc.createElement("button");
    const input = doc.createElement("input");
    input.className = "jn-board-name-input";
    outside.type = "button";
    mount.root.append(outside, input);
    outside.focus();
    key(outside, "1");
    key(outside, "0");
    key(outside, "ArrowDown");
    assert.equal(callsNamed(shared, "navigateBoard", "navigateDesk").length, 0);
    assert.equal(parts.nav.classList.contains("open"), false, "keys outside the map do not open it");

    // Digits, Enter, Escape and arrows on an editable rename input are left untouched.
    input.focus();
    for (const [keyName, extra] of [["1", {}], ["0", {}], ["ArrowDown", {}],
      ["Escape", {}], ["Enter", {}], [" ", {}]]) {
      const event = key(input, keyName, extra);
      assert.equal(event.defaultPrevented, false, `editable input keeps ${keyName}`);
    }
    assert.equal(callsNamed(shared, "navigateBoard", "navigateDesk").length, 0);
    input.remove();
    outside.focus();

    parts.core.focus();
    assert.equal(parts.nav.classList.contains("open"), true, "focus reveals the map");
    assert.equal(doc.activeElement, parts.core);
    assert.equal(parts.nav.classList.contains("is-keyboard"), true);
    assert.equal(parts.tiles.every(tile => tile.tabIndex === 0), true,
      "every board is reachable by Tab while open");

    // DOM/tile order follows the live list (b, a, c).
    key(parts.core, "ArrowDown");
    assert.equal(doc.activeElement, parts.tiles[0]);
    key(parts.tiles[0], "ArrowRight");
    assert.equal(doc.activeElement, parts.tiles[1]);
    key(parts.tiles[1], "End");
    assert.equal(doc.activeElement, parts.tiles[2]);
    key(parts.tiles[2], "ArrowDown");
    assert.equal(doc.activeElement, parts.tiles[0], "arrows wrap inside the spatial tiles");
    key(parts.tiles[0], "Home");
    assert.equal(doc.activeElement, parts.tiles[0]);
    key(parts.tiles[0], "ArrowUp");
    assert.equal(doc.activeElement, parts.tiles[2], "ArrowUp wraps to the last tile");

    // Enter on a tile activates once; a follow-up synthetic click is suppressed.
    parts.tiles[1].focus();
    const enter = key(parts.tiles[1], "Enter");
    assert.equal(enter.defaultPrevented, true);
    assert.deepEqual(callsNamed(shared, "navigateBoard"), [["navigateBoard", "a"]]);
    parts.tiles[1].click();
    assert.deepEqual(callsNamed(shared, "navigateBoard"), [["navigateBoard", "a"]],
      "a follow-up click cannot activate the same shortcut twice");
    assert.equal(parts.nav.classList.contains("open"), true);

    // Stable slots follow sorted board IDs: a=1, b=2, c=3.
    key(parts.tiles[1], "2");
    key(parts.tiles[1], "0");
    key(parts.tiles[1], "9");
    assert.deepEqual(callsNamed(shared, "navigateBoard", "navigateDesk"), [
      ["navigateBoard", "a"], ["navigateBoard", "b"], ["navigateDesk"]
    ]);

    // Space activates the core Fit desk once and suppresses its click follow-up.
    parts.core.focus();
    const space = key(parts.core, " ");
    assert.equal(space.defaultPrevented, true);
    parts.core.click();
    assert.deepEqual(callsNamed(shared, "navigateDesk"), [["navigateDesk"], ["navigateDesk"]]);

    // Escape closes the surface, returns focus to the core without reopening, and never closes
    // the journal via a bubbling Escape.
    parts.tiles[0].focus();
    const escape = key(parts.tiles[0], "Escape");
    assert.equal(escape.defaultPrevented, true);
    assert.equal(parts.nav.classList.contains("open"), false);
    assert.equal(parts.core.getAttribute("aria-expanded"), "false");
    assert.equal(doc.activeElement, parts.core);
    await sleep(20);
    assert.equal(parts.nav.classList.contains("open"), false, "focus return does not reopen the map");
    const closedEscape = key(parts.core, "Escape");
    assert.equal(closedEscape.defaultPrevented, true);
    assert.equal(parts.nav.classList.contains("open"), false);

    // Keyboard reentry from the focused core reopens normally.
    key(parts.core, "ArrowDown");
    assert.equal(parts.nav.classList.contains("open"), true);
    assert.equal(doc.activeElement, parts.tiles[0]);

    // Alt reveals badges while focused on the control without stealing the OS key.
    const altDown = key(parts.tiles[0], "Alt");
    assert.equal(altDown.defaultPrevented, false, "Alt is not swallowed");
    assert.equal(parts.nav.classList.contains("alt-held"), true);
    keyup(parts.tiles[0], "Alt");
    assert.equal(parts.nav.classList.contains("alt-held"), false);

    // Leaving the map returns keys to the outside world (hotbar elsewhere).
    const beforeOutside = callsNamed(shared, "navigateBoard", "navigateDesk").length;
    outside.focus();
    await sleep(BOARD_MAP_LEAVE_GRACE_MS + 40);
    assert.equal(parts.nav.classList.contains("open"), false);
    key(outside, "1");
    key(outside, "0");
    assert.equal(callsNamed(shared, "navigateBoard", "navigateDesk").length, beforeOutside);
  } finally {
    cleanup(host, mount.root);
  }
});

test("closed-map digits never reopen or consume hotbar input; mouse auto-dismiss blurs core and Tab still opens", async () => {
  const shared = canvasDouble({
    boards: [rectBoard("a", "Ay", 0, 0), rectBoard("b", "Bee", 1600, 0)]
  });
  const host = hostDouble({ shared });
  const mount = mountShell(host);
  try {
    const parts = mapParts(mount.root);
    const outerKeys = [];
    const onOuterKey = event => outerKeys.push({
      key: event.key, prevented: event.defaultPrevented, target: event.target
    });
    doc.addEventListener("keydown", onOuterKey);
    try {
      // Mouse click on the core opens the map and focuses the pointer-driven control.
      pointer(parts.core, "pointerdown");
      parts.core.focus();
      parts.core.click();
      assert.equal(parts.nav.classList.contains("open"), true);
      assert.equal(doc.activeElement, parts.core);
      await Promise.resolve();
      assert.deepEqual(callsNamed(shared, "navigateDesk"), [["navigateDesk"]]);

      // Pointer leaves: auto-dismiss closes and releases mouse focus so Foundry hotbar gets keys.
      pointer(parts.nav, "pointerleave");
      await sleep(BOARD_MAP_LEAVE_GRACE_MS + 60);
      assert.equal(parts.nav.classList.contains("open"), false);
      assert.notEqual(doc.activeElement, parts.core,
        "pointer-focused core is blurred when the map auto-dismisses");
      outerKeys.length = 0;
      const closedDigit = key(doc.activeElement ?? doc.body, "2");
      assert.equal(closedDigit.defaultPrevented, false);
      assert.equal(outerKeys.length, 1);
      assert.equal(outerKeys[0].key, "2");
      assert.equal(outerKeys[0].prevented, false, "hotbar receives 2 unprevented");
      assert.deepEqual(callsNamed(shared, "navigateBoard"), []);
      assert.equal(parts.nav.classList.contains("open"), false, "closed map does not reopen on 2");

      // Escape returning focus to the closed core also leaves digits to the hotbar.
      key(doc.body, "Tab");
      parts.core.focus();
      assert.equal(parts.nav.classList.contains("open"), true, "Tab focus still opens the map");
      key(parts.core, "ArrowDown");
      const firstTile = doc.activeElement;
      assert.ok(parts.tiles.includes(firstTile));
      key(firstTile, "Escape");
      assert.equal(parts.nav.classList.contains("open"), false);
      assert.equal(doc.activeElement, parts.core);
      await sleep(20);
      assert.equal(parts.nav.classList.contains("open"), false, "focus return never reopens");
      outerKeys.length = 0;
      const afterEscapeDigit = key(parts.core, "2");
      assert.equal(afterEscapeDigit.defaultPrevented, false);
      assert.equal(outerKeys.length, 1);
      assert.equal(parts.nav.classList.contains("open"), false,
        "digits after Escape neither reopen nor get consumed");
      assert.deepEqual(callsNamed(shared, "navigateBoard"), []);

      // Tab focus from outside reopens as normal; open digits navigate once.
      parts.core.blur();
      key(doc.body, "Tab");
      parts.core.focus();
      assert.equal(parts.nav.classList.contains("open"), true);
      const openDigit = key(parts.core, "2");
      assert.equal(openDigit.defaultPrevented, true);
      assert.deepEqual(callsNamed(shared, "navigateBoard"), [["navigateBoard", "b"]]);
      assert.equal(parts.nav.classList.contains("open"), true);
    } finally {
      doc.removeEventListener("keydown", onOuterKey);
    }
  } finally {
    cleanup(host, mount.root);
  }
});

test("hover-open map handles digits and arrows before Foundry without moving focus", async () => {
  const shared = canvasDouble({
    boards: [rectBoard("b", "Bee", 1600, 0), rectBoard("a", "Ay", 0, 0),
      rectBoard("c", "Cee", 3200, 0)]
  });
  const host = hostDouble({ shared });
  const mount = mountShell(host);
  const foundryKeys = [];
  const onWindowKey = event => foundryKeys.push(event.key);
  dom.window.addEventListener("keydown", onWindowKey);
  try {
    const parts = mapParts(mount.root);
    const outside = doc.createElement("button");
    const input = doc.createElement("input");
    mount.root.append(outside, input);
    outside.focus();

    pointer(parts.core, "pointerenter");
    assert.equal(parts.nav.classList.contains("open"), true);
    assert.equal(doc.activeElement, outside, "hover reveals the map without stealing focus");

    const one = key(outside, "1");
    assert.equal(one.defaultPrevented, true);
    assert.deepEqual(callsNamed(shared, "navigateBoard"), [["navigateBoard", "a"]]);
    const two = key(doc.body, "2");
    assert.equal(two.defaultPrevented, true);
    assert.deepEqual(callsNamed(shared, "navigateBoard"), [
      ["navigateBoard", "a"], ["navigateBoard", "b"]
    ]);
    const zero = key(outside, "0");
    assert.equal(zero.defaultPrevented, true);
    assert.deepEqual(callsNamed(shared, "navigateDesk"), [["navigateDesk"]]);
    assert.equal(foundryKeys.length, 0, "Foundry's window keybindings never see consumed map keys");
    assert.equal(doc.activeElement, outside, "digit navigation leaves existing focus alone");

    const down = key(outside, "ArrowDown");
    assert.equal(down.defaultPrevented, true);
    assert.equal(doc.activeElement, parts.tiles[0], "an arrow enters spatial tile focus");
    key(parts.tiles[0], "ArrowRight");
    assert.equal(doc.activeElement, parts.tiles[1]);
    assert.equal(parts.nav.classList.contains("open"), true);

    outside.focus();
    const ctrlTwo = key(outside, "2", { ctrlKey: true });
    assert.equal(ctrlTwo.defaultPrevented, false);
    assert.deepEqual(foundryKeys, ["2"], "modified chords stay outside the map scope");

    input.focus();
    const typed = key(input, "3");
    assert.equal(typed.defaultPrevented, false);
    assert.deepEqual(foundryKeys, ["2", "3"], "typing fields keep their digits");
    assert.equal(callsNamed(shared, "navigateBoard").length, 2, "no board jumped while typing");

    outside.focus();
    pointer(parts.nav, "pointerleave");
    await sleep(BOARD_MAP_LEAVE_GRACE_MS + 60);
    assert.equal(parts.nav.classList.contains("open"), false);
    const afterLeave = key(outside, "1");
    assert.equal(afterLeave.defaultPrevented, false);
    assert.deepEqual(foundryKeys, ["2", "3", "1"], "closed map returns digits to Foundry");
    assert.equal(callsNamed(shared, "navigateBoard").length, 2);
  } finally {
    dom.window.removeEventListener("keydown", onWindowKey);
    cleanup(host, mount.root);
  }
});

test("shortcut assignments stay stable per workspace across rename, reorder, delete, refill and rerender", () => {
  const shared = canvasDouble({
    boards: [rectBoard("b", "Bee"), rectBoard("a", "Ay", 0, 1000), rectBoard("c", "Cee", 1400, 0)]
  });
  const privateCanvas = canvasDouble({ boards: [rectBoard("y", "Why"), rectBoard("x", "Ex")] });
  const host = hostDouble({
    shared, privateWorkspace: { page: { id: "private-page" }, canvas: privateCanvas }
  });
  const controller = createTopbarController(host);
  let mount = mountShell(host, controller);
  const slotsOf = root => Object.fromEntries(mapParts(root).tiles.map(tile => [
    tile.dataset.boardId, tile.querySelector(".jn-board-map-key").textContent || null
  ]));
  try {
    assert.deepEqual(slotsOf(mount.root), { b: "2", a: "1", c: "3" });
    const stableButton = mapParts(mount.root).tiles.find(tile => tile.dataset.boardId === "a");

    // Rename and reorder the live list: survivors keep their DOM node and assigned slot.
    shared.setBoards([
      rectBoard("c", "Renamed C", 1400, 0),
      rectBoard("b", "Bee two", 0, 0),
      rectBoard("a", "Ay two", 0, 1000)
    ]);
    const parts = mapParts(mount.root);
    assert.deepEqual(slotsOf(mount.root), { c: "3", b: "2", a: "1" });
    assert.equal(parts.tiles.find(tile => tile.dataset.boardId === "a"), stableButton,
      "existing tile DOM is reused by stable board ID");
    assert.equal(stableButton.querySelector(".jn-board-map-tip").textContent, "Ay two");
    assert.equal(stableButton.getAttribute("aria-label"), "Go to board: Ay two, shortcut 1");

    // Deleting b frees slot 2; new boards fill the lowest freed slots deterministically.
    shared.setBoards([
      rectBoard("c", "Renamed C", 1400, 0),
      rectBoard("a", "Ay two", 0, 1000),
      rectBoard("d", "Dee", 0, 0),
      rectBoard("e", "Eee", 1400, 1000),
      rectBoard("f", "Eff", 2800, 0),
      rectBoard("g", "Gee", 2800, 1000),
      rectBoard("h", "Aitch", 4200, 0),
      rectBoard("i", "Eye", 4200, 1000),
      rectBoard("j", "Jay", 5600, 0),
      rectBoard("k", "Kay", 5600, 1000),
      rectBoard("l", "Ell", 7000, 0)
    ]);
    const slots = slotsOf(mount.root);
    assert.equal(slots.a, "1");
    assert.equal(slots.c, "3");
    assert.equal(slots.d, "2", "freed slot 2 is filled first");
    assert.equal(slots.e, "4");
    assert.equal(slots.f, "5");
    assert.equal(slots.g, "6");
    assert.equal(slots.h, "7");
    assert.equal(slots.i, "8");
    assert.equal(slots.j, "9");
    assert.equal(slots.k, null, "boards beyond slot 9 get no digit badge");
    assert.equal(slots.l, null);
    const noKeyTile = mapParts(mount.root).tiles.find(tile => tile.dataset.boardId === "k");
    assert.equal(noKeyTile.querySelector(".jn-board-map-key").hidden, true);

    // Reorder without deleting does not renumber survivors; the unassigned live board l takes
    // the lowest freed slot (4) instead of moving any survivor.
    shared.setBoards([
      rectBoard("l", "Ell", 7000, 0),
      rectBoard("a", "Ay two", 0, 1000),
      rectBoard("d", "Dee", 0, 0),
      rectBoard("c", "Renamed C", 1400, 0)
    ]);
    assert.deepEqual(slotsOf(mount.root), { l: "4", a: "1", d: "2", c: "3" });

    // Same controller, new shell render: assignments persist.
    cleanup(host, mount.root);
    mount = mountShell(host, controller);
    assert.deepEqual(slotsOf(mount.root), { l: "4", a: "1", d: "2", c: "3" });

    // Private workspace has its own deterministic ID order and does not disturb shared slots.
    cleanup(host, mount.root);
    host._view = "private";
    mount = mountShell(host, controller, { privateView: true, privatePage: true });
    assert.deepEqual(slotsOf(mount.root), { y: "2", x: "1" });
    cleanup(host, mount.root);
    host._view = "shared";
    mount = mountShell(host, controller);
    assert.deepEqual(slotsOf(mount.root), { l: "4", a: "1", d: "2", c: "3" });
  } finally {
    cleanup(host, mount.root);
  }
});

test("live peer updates keep tiles current without reopen, clear stale targets and stay safe on no/missing boards", async () => {
  const shared = canvasDouble({ boards: [rectBoard("a", "A"), rectBoard("b", "B", 1600, 0)] });
  const host = hostDouble({ shared });
  const mount = mountShell(host);
  try {
    let parts = mapParts(mount.root);
    hoverOpen(mount.root);
    const buttonB = parts.tiles.find(tile => tile.dataset.boardId === "b");
    const oldLeft = parseFloat(buttonB.style.left);
    buttonB.click();
    assert.equal(buttonB.classList.contains("is-target"), true);

    // Moving the target board clears the stale target and repositions the same DOM tile.
    shared.setBoards([rectBoard("a", "A"), rectBoard("b", "B moved", 4200, 400)]);
    parts = mapParts(mount.root);
    const movedB = parts.tiles.find(tile => tile.dataset.boardId === "b");
    assert.equal(movedB, buttonB, "stable DOM tile survives a peer move");
    assert.equal(movedB.classList.contains("is-target"), false);
    assert.equal(movedB.hasAttribute("aria-current"), false);
    assert.notEqual(parseFloat(movedB.style.left), oldLeft);
    assert.equal(movedB.querySelector(".jn-board-map-tip").textContent, "B moved");

    // Rename keeps the same node; target selection updates labels live.
    movedB.click();
    shared.setBoards([rectBoard("a", "A"), rectBoard("b", "Peer rename", 4200, 400)]);
    assert.equal(movedB.querySelector(".jn-board-map-tip").textContent, "Peer rename");
    assert.equal(movedB.classList.contains("is-target"), true, "a rename does not clear a valid target");

    // Deleting the target drops both the tile and the stale target marker.
    shared.setBoards([rectBoard("a", "A")]);
    parts = mapParts(mount.root);
    assert.equal(parts.tiles.length, 1);
    assert.equal(parts.tiles[0].dataset.boardId, "a");
    assert.equal(parts.nav.querySelector(".is-target"), null);

    // A ghost tile for a deleted ID is refused; no stale jump occurs.
    shared.calls.length = 0;
    const ghost = doc.createElement("button");
    ghost.type = "button";
    ghost.className = "jn-board-map-tile";
    ghost.dataset.boardId = "deleted";
    parts.stage.append(ghost);
    ghost.click();
    assert.deepEqual(callsNamed(shared, "navigateBoard", "fitBoard"), []);
    ghost.remove();

    // No boards: empty localized state, core still fits the desk.
    shared.setBoards([]);
    parts = mapParts(mount.root);
    assert.equal(parts.tiles.length, 0);
    assert.equal(parts.stage.querySelector(".jn-board-map-empty").hidden, false);
    assert.equal(parts.stage.querySelector(".jn-board-map-empty").textContent, "No boards");
    parts.core.click();
    await Promise.resolve();
    assert.deepEqual(callsNamed(shared, "navigateDesk", "fitDesk"), [["navigateDesk"]]);
    assert.equal(parts.core.classList.contains("is-target"), false, "no stale desk target without boards");
  } finally {
    cleanup(host, mount.root);
  }

  // Missing list and navigation methods are safe.
  const missing = canvasDouble({
    boards: [{ id: "a", name: "A" }], missingListBoards: true, missingListRects: true,
    navigation: "none", missingFitDesk: true, missingFitBoard: true
  });
  const missingHost = hostDouble({ shared: missing });
  const missingMount = mountShell(missingHost);
  try {
    const parts = mapParts(missingMount.root);
    assert.equal(parts.tiles.length, 0);
    assert.equal(parts.stage.querySelector(".jn-board-map-empty").textContent, "No boards");
    parts.core.click();
    await Promise.resolve();
    assert.deepEqual(callsNamed(missing, "navigateDesk", "navigateBoard", "fitDesk", "fitBoard"), []);
  } finally {
    cleanup(missingHost, missingMount.root);
  }
});

test("stale navigation targets never act after a workspace switch; private targets stay private", async () => {
  const shared = canvasDouble({ boards: [rectBoard("same", "Shared")] });
  const privateCanvas = canvasDouble({ boards: [rectBoard("same", "Private")] });
  const workspace = { page: { id: "private-page" }, canvas: privateCanvas };
  const host = hostDouble({ shared, privateWorkspace: workspace });
  const mount = mountShell(host);
  try {
    let parts = mapParts(mount.root);
    hoverOpen(mount.root);
    parts.tiles[0].click();
    assert.deepEqual(callsNamed(shared, "navigateBoard"), [["navigateBoard", "same"]]);

    host._view = "private";
    shared.calls.length = 0;
    privateCanvas.calls.length = 0;
    parts.tiles[0].click();
    parts.core.click();
    await Promise.resolve();
    assert.deepEqual(callsNamed(shared, "navigateBoard", "navigateDesk"), [],
      "shared map never navigates the private canvas");
    assert.deepEqual(callsNamed(privateCanvas, "navigateBoard", "navigateDesk"), [],
      "stale shared target refuses a matching private ID");
  } finally {
    cleanup(host, mount.root);
  }

  const privateMount = mountShell(host, createTopbarController(host),
    { privateView: true, privatePage: true });
  try {
    privateCanvas.calls.length = 0;
    shared.calls.length = 0;
    const parts = mapParts(privateMount.root);
    hoverOpen(privateMount.root);
    parts.tiles[0].click();
    parts.core.click();
    await Promise.resolve();
    assert.deepEqual(callsNamed(privateCanvas, "navigateBoard", "navigateDesk"), [
      ["navigateBoard", "same"], ["navigateDesk"]
    ]);
    assert.deepEqual(callsNamed(shared, "navigateBoard", "navigateDesk"), []);
  } finally {
    cleanup(host, privateMount.root);
  }
});

test("action registry and dispatcher keep camera-only commands and exempt only scoped map keys", async () => {
  const shared = canvasDouble({
    boards: [rectBoard("a", "A")], selected: ["note-a"], navigation: "navigate"
  });
  const host = hostDouble({ shared });
  const actions = createActions(host);
  try {
    assert.equal((await actions.invoke("view.fitDesk")).status, "handled");
    assert.equal((await actions.invoke("view.fitBoard", { boardId: "a" })).status, "handled");
    assert.equal((await actions.invoke("view.fitBoard", { boardId: "missing" })).status, "not-applicable");
    assert.equal((await actions.invoke("view.fitBoard", { boardId: "" })).status, "not-applicable");
    assert.deepEqual(callsNamed(shared, "navigateDesk", "navigateBoard"), [
      ["navigateDesk"], ["navigateBoard", "a"]
    ]);
    assert.deepEqual([...shared.selectedNoteIds], ["note-a"]);
    assert.equal(host.syncCount, 0);
  } finally {
    actions.dispose();
  }

  // Fallback to fit methods when navigate commands are absent.
  const fitOnly = canvasDouble({
    boards: [rectBoard("b", "B")], navigation: "none", missingNavigateDesk: true, missingNavigateBoard: true
  });
  const fitHost = hostDouble({ shared: fitOnly });
  const fitActions = createActions(fitHost);
  try {
    assert.equal((await fitActions.invoke("view.fitDesk")).status, "handled");
    assert.equal((await fitActions.invoke("view.fitBoard", { boardId: "b" })).status, "handled");
    assert.deepEqual(callsNamed(fitOnly, "fitDesk", "fitBoard"), [["fitDesk"], ["fitBoard", "b"]]);
  } finally {
    fitActions.dispose();
  }

  // Installed action dispatcher lets map controls activate once through the map controller.
  const live = canvasDouble({ boards: [rectBoard("a", "A")], selected: ["note-a"] });
  const liveHost = hostDouble({ shared: live });
  liveHost._actions = createActions(liveHost);
  liveHost._actions.bind();
  const mount = mountShell(liveHost);
  try {
    const parts = mapParts(mount.root);
    parts.core.focus();
    key(parts.core, "Enter");
    assert.deepEqual(callsNamed(live, "navigateDesk"), [["navigateDesk"]]);
    key(parts.tiles[0], "Enter");
    assert.deepEqual(callsNamed(live, "navigateBoard"), [["navigateBoard", "a"]]);
    parts.tiles[0].click();
    assert.deepEqual(callsNamed(live, "navigateBoard"), [["navigateBoard", "a"]],
      "the dispatcher never double-activates the map");
    assert.equal(parts.nav.classList.contains("open"), true);
    const escape = key(parts.tiles[0], "Escape");
    assert.equal(escape.defaultPrevented, true);
    assert.equal(parts.nav.classList.contains("open"), false);
    assert.equal(doc.activeElement, parts.core);
  } finally {
    liveHost._actions.dispose();
    cleanup(liveHost, mount.root);
  }

  // Synthetic dispatcher proof: map-owned keys pass through; modified/other targets stay routed.
  const root = doc.createElement("div");
  root.className = "journalinator-root";
  root.innerHTML = `${renderBoardMapHTML()}
    <button type="button" class="other-target">Other</button>
    <input class="rename-input" value="Board">`;
  const tile = mapParts(root).tiles[0];
  const core = mapParts(root).core;
  const other = root.querySelector(".other-target");
  const input = root.querySelector(".rename-input");
  doc.body.append(root);
  const hits = [];
  const registry = createActionRegistry([
    {
      id: "test.activation", labelKey: "x", categoryKey: "x",
      defaultBindings: [
        normalizeBinding({ primary: false, shift: false, alt: false, code: "Enter", key: "Enter" }),
        normalizeBinding({ primary: false, shift: false, alt: false, code: "Space", key: " " }),
        normalizeBinding({ primary: false, shift: false, alt: false, code: "Digit1", key: "1" })
      ],
      run: () => { hits.push("activation"); return true; }
    },
    {
      id: "test.modified", labelKey: "x", categoryKey: "x",
      defaultBindings: [
        normalizeBinding({ primary: true, shift: false, alt: false, code: "Enter", key: "Enter" })
      ],
      run: () => { hits.push("modified"); return true; }
    }
  ]);
  const escapeCalls = [];
  const dispatcher = createActionDispatcher({
    registry,
    host: { element: root },
    getPreferences: () => ({ version: 1, overrides: {} }),
    platform: { platform: "Linux x86_64" },
    document: doc,
    onEscape: event => { escapeCalls.push(event.key); return false; }
  });
  dispatcher.bind();
  const nav = root.querySelector(".jn-board-map");
  try {
    for (const [target, keyName, extra] of [
      [tile ?? core, "Enter", {}], [core, " ", {}], [core, "ArrowDown", {}],
      [core, "Home", {}], [core, "End", {}], [core, "Alt", {}], [core, "Escape", {}]
    ]) {
      const event = key(target, keyName, extra);
      assert.equal(event.defaultPrevented, false, `map leaves ${keyName} to its own handler`);
    }
    // Closed map digits are not map-owned: the dispatcher keeps its normal key handling.
    const closedDigit = key(core, "1");
    assert.equal(closedDigit.defaultPrevented, true, "closed map digit is not exempt");
    assert.deepEqual(hits, ["activation"]);
    hits.length = 0;
    assert.deepEqual(escapeCalls, [], "map Escape never reaches the global escape controller");

    nav.classList.add("open");
    for (const keyName of ["1", "0"]) {
      const event = key(core, keyName);
      assert.equal(event.defaultPrevented, false, `open map leaves ${keyName} to its own handler`);
    }
    assert.deepEqual(hits, [], "open map digits stay in the map focus scope");
    const modified = key(core, "Enter", { ctrlKey: true });
    assert.equal(modified.defaultPrevented, true, "modified shortcuts stay with the dispatcher");
    assert.deepEqual(hits, ["modified"]);
    const otherEnter = key(other, "Enter");
    assert.equal(otherEnter.defaultPrevented, true, "ordinary buttons keep the dispatcher");
    const inputDigit = key(input, "1");
    assert.equal(inputDigit.defaultPrevented, false, "editable inputs keep their keys");
    assert.deepEqual(hits, ["modified", "activation"]);
  } finally {
    dispatcher.dispose();
    root.remove();
  }
});

test("rerender, resize and close clean up listeners, timers and duplicate overlays", async () => {
  const shared = canvasDouble({ boards: [rectBoard("a", "A"), rectBoard("b", "B", 1600, 0)] });
  const host = hostDouble({ shared });
  const controller = createTopbarController(host);
  const first = mountShell(host, controller);
  const oldParts = mapParts(first.root);
  const oldTile = oldParts.tiles[0];
  const second = mountShell(host, controller);
  try {
    assert.equal(oldParts.nav.classList.contains("open"), false);
    assert.equal(oldParts.shell.hasAttribute("inert"), true);
    oldTile.click();
    assert.deepEqual(callsNamed(shared, "navigateBoard"), [],
      "detached old map controls cannot act after rerender");
    assert.equal(second.root.querySelectorAll(".jn-board-map").length, 1);
    assert.equal(mapParts(second.root).tiles.length, 2, "no duplicate tiles after remount");
    oldParts.shell.remove();
    first.root.remove();

    // Viewport scaling recomputes only the stage/tile geometry.
    const root = second.root;
    root.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 700, right: 1000, bottom: 700 });
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    const wide = mapParts(second.root);
    assert.equal(wide.stage.style.width, "184px");
    assert.equal(wide.stage.style.height, "98px");
    root.getBoundingClientRect = () => ({ left: 0, top: 0, width: 375, height: 600, right: 375, bottom: 600 });
    dom.window.dispatchEvent(new dom.window.Event("resize"));
    const compact = mapParts(second.root);
    const compactLayout = computeMapLayout([
      { id: "a", x: 0, y: 0, w: 1200, h: 900 },
      { id: "b", x: 1600, y: 0, w: 1200, h: 900 }
    ], 375);
    assert.equal(compact.stage.style.width, `${compactLayout.W / 2}px`);
    assert.equal(compact.stage.style.height, "76px");

    // Open + leave grace then dispose: timer and listeners are cleaned, and close is safe.
    hoverOpen(second.root);
    pointer(compact.nav, "pointerleave");
    host._toolrailDocCleanup();
    host._toolrailDocCleanup = null;
    assert.equal(compact.nav.classList.contains("open"), false);
    assert.equal(compact.shell.hasAttribute("inert"), true);
    await sleep(BOARD_MAP_LEAVE_GRACE_MS + 40);
    assert.equal(compact.nav.classList.contains("open"), false);
    compact.tiles[0].click();
    assert.deepEqual(callsNamed(shared, "navigateBoard"), []);
  } finally {
    second.root.remove();
  }
});

test("styles port the approved navigation look scoped to the module with reduced-motion support", () => {
  const css = readFileSync(new URL("../styles/toolrail.css", import.meta.url), "utf8");
  const navCss = css.slice(css.indexOf("/* Compact bottom-centered spatial board map"));
  assert.ok(navCss.length > 0, "board map CSS block exists");
  assert.match(navCss, /\.journalinator-root \.jn-board-map\s*\{[^}]*position:\s*absolute/s);
  assert.match(navCss, /\.journalinator-root \.jn-board-map\s*\{[^}]*left:\s*50%/s);
  assert.match(navCss, /\.journalinator-root \.jn-board-map\s*\{[^}]*bottom:\s*16px/s);
  assert.match(navCss, /\.journalinator-root \.jn-board-map \.jn-board-map-core\s*\{[^}]*width:\s*48px[^}]*height:\s*48px/s);
  assert.match(navCss, /\.jn-board-map-ring\s*\{[^}]*width:\s*28px[^}]*height:\s*28px[^}]*border:\s*1px solid rgba\(255,\s*255,\s*255,\s*\.30\)/s);
  assert.match(navCss, /\.jn-board-map-dot\s*\{[^}]*width:\s*9px[^}]*height:\s*9px/s);
  assert.match(navCss, /--jn-map-ease:\s*cubic-bezier\(\.23,\s*1,\s*\.32,\s*1\)/);
  assert.match(navCss, /\.jn-board-map-shell\s*\{[^}]*transition:\s*transform 240ms cubic-bezier\(\.4,\s*0,\s*\.2,\s*1\)/s);
  assert.match(navCss, /\.jn-board-map\.open \.jn-board-map-shell\s*\{[^}]*transition:\s*transform 280ms var\(--jn-map-ease\)/s);
  assert.match(navCss, /\.jn-board-map-shade\s*\{[^}]*background:\s*radial-gradient/s);
  assert.match(navCss, /\.jn-board-map-tile\s*\{[^}]*min-height:\s*0[^}]*min-width:\s*0[^}]*box-sizing:\s*border-box[^}]*border:\s*1px solid rgba\(240,\s*243,\s*240,\s*\.30\)[^}]*background-color:\s*rgba\(218,\s*223,\s*221,\s*\.125\)/s,
    "Foundry's button min-height/min-width cannot stretch map tiles");
  assert.match(navCss, /\.jn-board-map-tip\s*\{[^}]*width:\s*max-content[^}]*inline-size:\s*max-content[^}]*max-width:\s*min\(220px,\s*calc\(100vw - 32px\)\)[^}]*white-space:\s*normal[^}]*overflow-wrap:\s*anywhere[^}]*text-align:\s*center/s,
    "tooltip uses max-content width so normal names never wrap one character per line, capped at 220px with wrapping only for long names");
  assert.match(navCss, /\.jn-board-map-core:focus[^{]*\{[^}]*outline:\s*none[^}]*box-shadow:\s*none/s,
    "inherited Foundry focus glow is neutralized on the core");
  assert.match(navCss, /\.jn-board-map-tile:focus:not\(:focus-visible\)\s*\{[^}]*outline:\s*none[^}]*box-shadow:/s,
    "pointer focus does not keep a Foundry orange glow");
  assert.equal(/\.jn-board-map-tile:focus-visible\s*\{[^}]*outline:\s*none[^}]*box-shadow:/s.test(navCss), true,
    "the custom focus-visible tile indicator remains");
  assert.match(navCss, /\.jn-board-map-key\s*\{[^}]*font:\s*700 10px\/1/s);
  assert.match(navCss, /\.jn-board-map-tile\.is-target\s*\{/);
  assert.match(navCss, /\.jn-board-map-tile:focus-visible\s*\{[^}]*box-shadow:/s);
  assert.match(navCss, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*\.jn-board-map-shell[\s\S]*transition-duration:\s*\.001ms !important/s);

  // Reproduce Foundry's global button rules against the real map geometry.
  const shadow = new JSDOM(`<!doctype html><style>
    button { min-height: 28px; min-width: 32px; box-sizing: border-box; }
    button:focus { box-shadow: 0 0 0 3px #ff6400; outline: 2px solid #ff6400; }
    ${navCss}
  </style><div class="journalinator-root"><div class="jn-board-map open">
    <button class="jn-board-map-core" type="button"></button>
    <div class="jn-board-map-shell"><div class="jn-board-map-stage">
      <button class="jn-board-map-tile" type="button" style="left:11.5px;top:11.5px;width:23px;height:17px"></button>
    </div></div>
  </div></div>`, { pretendToBeVisual: true });
  const tileStyle = shadow.window.getComputedStyle(shadow.window.document.querySelector(".jn-board-map-tile"));
  const coreStyle = shadow.window.getComputedStyle(shadow.window.document.querySelector(".jn-board-map-core"));
  assert.equal(Number.parseFloat(tileStyle.minHeight), 0, "tile ignores Foundry button min-height 28px");
  assert.equal(Number.parseFloat(tileStyle.minWidth), 0, "tile ignores Foundry button min-width");
  assert.equal(tileStyle.boxSizing, "border-box");
  assert.equal(Number.parseFloat(tileStyle.height), 17, "23x17 tile paints at 17px height");
  assert.equal(Number.parseFloat(coreStyle.width), 48);
  assert.equal(Number.parseFloat(coreStyle.height), 48, "the 48px core hit area is preserved");
  assert.equal(/^\s*\.nav\s*\{/m.test(navCss), false, "no global demo .nav selector is ported");
  assert.equal(/^\s*\.core\s*\{/m.test(navCss), false, "no global demo .core selector is ported");
  const constants = readFileSync(new URL("../scripts/app/journal-app/board-navigation.mjs", import.meta.url), "utf8");
  assert.match(constants, /BOARD_MAP_REVEAL_MS = 280/);
  assert.match(constants, /BOARD_MAP_CLOSE_MS = 240/);
  assert.match(constants, /BOARD_MAP_LEAVE_GRACE_MS = 240/);
});
