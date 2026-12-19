import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
const doc = dom.window.document;
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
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
const { createActions } = await import("../scripts/app/journal-app/actions.mjs");
const { createActionDispatcher } = await import("../scripts/app/actions/dispatcher.mjs");
const { createActionRegistry } = await import("../scripts/app/actions/registry.mjs");
const { normalizeBinding } = await import("../scripts/app/actions/keybindings.mjs");

function canvasDouble({
  boards = [],
  selected = [],
  missingListBoards = false,
  missingFitDesk = false,
  missingFitBoard = false,
  fitDeskResult = true,
  fitBoardResult = true
} = {}) {
  const calls = [];
  let liveBoards = boards;
  const canvas = {
    calls,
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
    setBoards(next) { liveBoards = next; },
    setScopeBoards(next) { liveBoards = next; }
  };
  if (!missingListBoards) {
    canvas.listBoards = () => {
      calls.push(["listBoards"]);
      return liveBoards;
    };
  }
  if (!missingFitDesk) {
    canvas.fitDesk = () => {
      calls.push(["fitDesk"]);
      return fitDeskResult;
    };
  }
  if (!missingFitBoard) {
    canvas.fitBoard = id => {
      calls.push(["fitBoard", id]);
      return fitBoardResult;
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

function mountToolbar(host, controller = createTopbarController(host), options = {}) {
  const root = doc.createElement("div");
  root.className = "journalinator-root";
  root.innerHTML = `<aside class="journalinator-topbar journalinator-toolrail" role="toolbar">${toolbarMarkup(options)}</aside>`;
  doc.body.append(root);
  host.element = root;
  controller.bindFit(root);
  controller.bindShellControls(root);
  return { root, controller, rail: root.querySelector(".journalinator-toolrail") };
}

function cleanup(host, root) {
  host._toolrailDocCleanup?.();
  host._toolrailDocCleanup = null;
  root?.remove();
}

function navParts(root) {
  const details = root.querySelector(".journalinator-board-nav");
  return {
    details,
    summary: details?.querySelector(":scope > summary"),
    panel: details?.querySelector(".jn-board-nav-panel")
  };
}

function openNav(root) {
  const parts = navParts(root);
  parts.summary.click();
  return parts;
}

function fitCalls(canvas) {
  return canvas.calls.filter(([name]) => name.startsWith("fit"));
}

test("the navigation control renders near Fit notes in both workspaces with localized labels", () => {
  language = "en";
  const shared = canvasDouble({ boards: [] });
  const privateCanvas = canvasDouble({ boards: [] });
  const sharedHost = hostDouble({ shared });
  const sharedMount = mountToolbar(sharedHost);
  try {
    const rail = sharedMount.rail;
    const nav = rail.querySelector(".journalinator-board-nav");
    const fit = rail.querySelector(".journalinator-fit");
    assert.ok(nav, "shared navigation button exists");
    assert.ok(fit, "existing shared Fit button remains");
    assert.ok(nav.compareDocumentPosition(fit) & Node.DOCUMENT_POSITION_FOLLOWING,
      "navigation control sits beside the existing Fit notes tool");
    const { summary, panel } = navParts(sharedMount.root);
    assert.equal(summary.tagName, "SUMMARY");
    assert.match(summary.className, /journalinator-navigate/);
    assert.equal(summary.getAttribute("aria-label"), "Navigate boards");
    assert.equal(summary.getAttribute("aria-haspopup"), "menu");
    assert.equal(summary.getAttribute("aria-expanded"), "false");
    assert.equal(panel.getAttribute("role"), "menu");
    openNav(sharedMount.root);
    assert.equal(panel.querySelector(".jn-board-nav-fit-desk").textContent, "Fit desk");
  } finally {
    cleanup(sharedHost, sharedMount.root);
  }

  const privateHost = hostDouble({
    view: "private", shared, privateWorkspace: { page: { id: "p" }, canvas: privateCanvas }
  });
  const privateMount = mountToolbar(privateHost, createTopbarController(privateHost),
    { privateView: true, privatePage: true });
  try {
    const nav = privateMount.rail.querySelector(".journalinator-board-nav");
    assert.ok(nav, "private navigation button exists");
    assert.ok(privateMount.rail.querySelector(".journalinator-private-fit"), "existing private Fit remains");
    assert.equal(nav.querySelector("summary").getAttribute("aria-label"), "Navigate boards");
  } finally {
    cleanup(privateHost, privateMount.root);
  }

  language = "ru";
  const ruCanvas = canvasDouble({ boards: [] });
  const ruHost = hostDouble({ shared: ruCanvas });
  const ruMount = mountToolbar(ruHost);
  try {
    const { summary, panel } = navParts(ruMount.root);
    assert.equal(summary.getAttribute("aria-label"), "Перейти к доске");
    openNav(ruMount.root);
    assert.equal(panel.querySelector(".jn-board-nav-fit-desk").textContent, "Показать весь стол");
  } finally {
    language = "en";
    cleanup(ruHost, ruMount.root);
  }
});

test("shared menu lists live boards, escapes names, disambiguates duplicates and keeps selection", () => {
  const shared = canvasDouble({
    selected: ["note-a", "note-b"],
    boards: [
      { id: "board-1", name: "Alpha" },
      { id: "board-2", name: '<img src=x onerror="window.__xss=1"> & "quoted"' },
      { id: "board-3", name: "Empty board" },
      { id: "board-4", name: "Alpha" }
    ]
  });
  const host = hostDouble({ shared });
  const mount = mountToolbar(host);
  try {
    const beforeSelection = [...shared.selectedNoteIds];
    const { details, summary, panel } = openNav(mount.root);
    assert.equal(details.open, true);
    assert.equal(summary.getAttribute("aria-expanded"), "true");
    const items = [...panel.querySelectorAll(".jn-board-nav-board")];
    assert.equal(items.length, 4, "all boards are listed including the empty board");
    assert.deepEqual(items.map(item => item.dataset.boardId),
      ["board-1", "board-2", "board-3", "board-4"]);
    assert.equal(panel.querySelector("img"), null, "HTML-like board names are never parsed as markup");
    assert.equal(items[1].textContent, '<img src=x onerror="window.__xss=1"> & "quoted"');
    assert.equal(items[0].textContent, "Alpha · board-1", "duplicate names include their stable ID");
    assert.equal(items[3].textContent, "Alpha · board-4");
    assert.equal(items[2].textContent, "Empty board", "unique names stay unchanged");
    assert.equal(globalThis.window.__xss, undefined);

    const desk = panel.querySelector(".jn-board-nav-fit-desk");
    desk.click();
    assert.deepEqual(fitCalls(shared), [["fitDesk"]]);
    assert.equal(details.open, false, "selection closes the menu");
    assert.equal(panel.childElementCount, 0, "closed menu drops stale rows");
    assert.equal(doc.activeElement, summary, "focus returns to the trigger");
    assert.deepEqual([...shared.selectedNoteIds], beforeSelection, "selection is unchanged");
    assert.equal(host.syncCount, 0, "camera navigation does not resync note selection");

    const listCallsBefore = shared.calls.filter(([name]) => name === "listBoards").length;
    openNav(mount.root);
    assert.equal(shared.calls.filter(([name]) => name === "listBoards").length,
      listCallsBefore + 1, "the list is read live each time the menu opens");
    panel.querySelector('[data-board-id="board-3"]').click();
    assert.deepEqual(fitCalls(shared), [["fitDesk"], ["fitBoard", "board-3"]]);
    assert.deepEqual([...shared.selectedNoteIds], beforeSelection);
    assert.equal(shared.calls.some(([name]) => name === "fitNotes"), false);
  } finally {
    cleanup(host, mount.root);
  }
});

test("private controls target only the private canvas and absent private workspaces are safe", () => {
  const shared = canvasDouble({ boards: [{ id: "shared-board", name: "Shared" }] });
  const privateCanvas = canvasDouble({ boards: [{ id: "private-board", name: "Private" }] });
  const host = hostDouble({
    view: "private", shared, privateWorkspace: { page: { id: "p" }, canvas: privateCanvas }
  });
  const mount = mountToolbar(host, createTopbarController(host), { privateView: true, privatePage: true });
  try {
    const { panel } = openNav(mount.root);
    assert.deepEqual([...panel.querySelectorAll(".jn-board-nav-board")].map(item => item.dataset.boardId),
      ["private-board"]);
    panel.querySelector('[data-board-id="private-board"]').click();
    const reopened = openNav(mount.root);
    reopened.panel.querySelector(".jn-board-nav-fit-desk").click();
    assert.deepEqual(fitCalls(privateCanvas), [["fitBoard", "private-board"], ["fitDesk"]]);
    assert.deepEqual(fitCalls(shared), [], "shared camera is untouched in private scope");
  } finally {
    cleanup(host, mount.root);
  }

  const absentHost = hostDouble({ view: "private", shared, privateWorkspace: null });
  const absentMount = mountToolbar(absentHost, createTopbarController(absentHost),
    { privateView: true, privatePage: false });
  try {
    assert.equal(absentMount.rail.querySelector(".journalinator-board-nav"), null,
      "no private workspace means no dead navigation control in the private gate");
    const markupRoot = doc.createElement("div");
    markupRoot.innerHTML = `<aside class="journalinator-toolrail">${toolbarMarkup()}</aside>`;
    doc.body.append(markupRoot);
    const directHost = hostDouble({ view: "private", shared, privateWorkspace: null });
    directHost.element = markupRoot;
    const controller = createTopbarController(directHost);
    controller.bindShellControls(markupRoot);
    const { summary, panel } = openNav(markupRoot);
    assert.equal(summary.getAttribute("aria-label"), "Navigate boards");
    assert.equal(panel.querySelector(".jn-board-nav-empty").textContent, "No boards");
    assert.equal(panel.querySelector(".jn-board-nav-fit-desk").disabled, true);
    panel.querySelector(".jn-board-nav-fit-desk").click();
    assert.deepEqual(fitCalls(shared), [], "absent workspace cannot fit the shared camera");
    cleanup(directHost, markupRoot);
  } finally {
    cleanup(absentHost, absentMount.root);
  }
});

test("live list handles no boards, missing methods and peer rename without stale jumps", () => {
  const noBoards = canvasDouble({ boards: [] });
  const noBoardsHost = hostDouble({ shared: noBoards });
  const noBoardsMount = mountToolbar(noBoardsHost);
  try {
    const { panel } = openNav(noBoardsMount.root);
    assert.equal(panel.querySelectorAll(".jn-board-nav-board").length, 0);
    assert.equal(panel.querySelector(".jn-board-nav-empty").textContent, "No boards");
    const desk = panel.querySelector(".jn-board-nav-fit-desk");
    assert.equal(desk.disabled, false);
    desk.click();
    assert.deepEqual(fitCalls(noBoards), [["fitDesk"]]);
  } finally {
    cleanup(noBoardsHost, noBoardsMount.root);
  }

  const missing = canvasDouble({
    boards: [{ id: "a", name: "A" }], missingListBoards: true, missingFitDesk: true, missingFitBoard: true
  });
  const missingHost = hostDouble({ shared: missing });
  const missingMount = mountToolbar(missingHost);
  try {
    const { panel } = openNav(missingMount.root);
    assert.equal(panel.querySelector(".jn-board-nav-empty").textContent, "No boards");
    assert.equal(panel.querySelector(".jn-board-nav-fit-desk").disabled, true);
    assert.deepEqual(fitCalls(missing), []);
  } finally {
    cleanup(missingHost, missingMount.root);
  }

  const live = canvasDouble({ boards: [{ id: "a", name: "Old" }, { id: "b", name: "Gone" }] });
  const liveHost = hostDouble({ shared: live });
  const liveMount = mountToolbar(liveHost);
  try {
    let parts = openNav(liveMount.root);
    live.setBoards([{ id: "a", name: "Renamed by peer" }]);
    // The old button still refers to the deleted board ID; it must not jump anywhere.
    parts.panel.querySelector('[data-board-id="b"]').click();
    assert.deepEqual(fitCalls(live), [], "deleted board target is refused");

    parts = openNav(liveMount.root);
    assert.deepEqual([...parts.panel.querySelectorAll(".jn-board-nav-board")].map(item => item.textContent),
      ["Renamed by peer"], "reopening shows the peer rename from the live list");
    const ghost = doc.createElement("button");
    ghost.type = "button";
    ghost.dataset.boardId = "unknown-id";
    parts.panel.append(ghost);
    ghost.click();
    assert.deepEqual(fitCalls(live), [], "unknown ID is refused even when injected into the menu");
    parts = openNav(liveMount.root);
    parts.panel.querySelector('[data-board-id="a"]').click();
    assert.deepEqual(fitCalls(live), [["fitBoard", "a"]]);
  } finally {
    cleanup(liveHost, liveMount.root);
  }
});

test("stale actions after a workspace switch never fit the other canvas", () => {
  const shared = canvasDouble({ boards: [{ id: "same-id", name: "Shared board" }] });
  const privateCanvas = canvasDouble({ boards: [{ id: "same-id", name: "Private board" }] });
  const workspace = { page: { id: "p" }, canvas: privateCanvas };

  const boardHost = hostDouble({ shared, privateWorkspace: workspace });
  const boardMount = mountToolbar(boardHost);
  try {
    const { panel } = openNav(boardMount.root);
    boardHost._view = "private";
    panel.querySelector('[data-board-id="same-id"]').click();
    assert.deepEqual(fitCalls(shared), []);
    assert.deepEqual(fitCalls(privateCanvas), [],
      "shared menu target with a matching private ID does not jump in private scope");
  } finally {
    cleanup(boardHost, boardMount.root);
  }

  const deskHost = hostDouble({ shared, privateWorkspace: workspace });
  const deskMount = mountToolbar(deskHost);
  try {
    const { panel } = openNav(deskMount.root);
    deskHost._view = "private";
    panel.querySelector(".jn-board-nav-fit-desk").click();
    assert.deepEqual(fitCalls(shared), []);
    assert.deepEqual(fitCalls(privateCanvas), [],
      "shared Fit desk action is stale after switching to private");
  } finally {
    cleanup(deskHost, deskMount.root);
  }
});

test("keyboard opening, arrow navigation and Escape keep focus predictable", () => {
  const shared = canvasDouble({
    boards: [{ id: "a", name: "A" }, { id: "b", name: "B" }]
  });
  const host = hostDouble({ shared });
  const mount = mountToolbar(host);
  try {
    const { details, summary, panel } = navParts(mount.root);
    summary.focus();
    const down = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    summary.dispatchEvent(down);
    assert.equal(down.defaultPrevented, true);
    assert.equal(details.open, true);
    assert.equal(summary.getAttribute("aria-expanded"), "true");
    const desk = panel.querySelector(".jn-board-nav-fit-desk");
    const first = panel.querySelector('[data-board-id="a"]');
    const last = panel.querySelector('[data-board-id="b"]');
    assert.equal(doc.activeElement, desk, "ArrowDown opens and focuses the first item");
    desk.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    assert.equal(doc.activeElement, first);
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    assert.equal(doc.activeElement, last);
    last.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    assert.equal(doc.activeElement, desk, "Home focuses the first menu item, Fit desk");
    desk.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    assert.equal(doc.activeElement, last, "ArrowUp wraps inside the menu");
    last.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    assert.equal(doc.activeElement, desk, "ArrowDown wraps inside the menu");

    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    desk.dispatchEvent(escape);
    assert.equal(escape.defaultPrevented, true);
    assert.equal(details.open, false, "Escape closes the menu");
    assert.equal(panel.childElementCount, 0, "Escape clears the live rows");
    assert.equal(doc.activeElement, summary, "Escape restores focus to the trigger");
  } finally {
    cleanup(host, mount.root);
  }
});

test("explicit Enter and Space activation works with suppressed native activation and activates once", () => {
  const shared = canvasDouble({
    boards: [{ id: "a", name: "A" }]
  });
  const host = hostDouble({ shared });
  const mount = mountToolbar(host);
  const suppressNative = event => {
    if (event.key === "Enter" || event.key === " " || event.code === "Space") event.preventDefault();
  };
  doc.addEventListener("keydown", suppressNative, true);
  const keydown = (target, key, code, extra = {}) => {
    const event = new KeyboardEvent("keydown", {
      key, code, bubbles: true, cancelable: true, ...extra
    });
    target.dispatchEvent(event);
    return event;
  };
  try {
    const { details, summary, panel } = navParts(mount.root);
    summary.focus();

    const enterOpen = keydown(summary, "Enter", "Enter");
    assert.equal(enterOpen.defaultPrevented, true);
    assert.equal(details.open, true, "Enter opens the menu when Foundry suppresses the native default");
    assert.equal(doc.activeElement, summary, "summary activation keeps focus on the summary");
    const listCalls = shared.calls.filter(([name]) => name === "listBoards").length;
    summary.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(details.open, true, "the follow-up click from keyboard activation is ignored");
    assert.equal(shared.calls.filter(([name]) => name === "listBoards").length, listCalls,
      "double handling does not re-render the live list");

    keydown(summary, "Enter", "Enter");
    assert.equal(details.open, false, "Enter closes the open menu");
    summary.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(details.open, false, "the closing keyboard activation is not reopened by a click");

    keydown(summary, " ", "Space");
    assert.equal(details.open, true, "Space opens the menu from the focused summary");
    summary.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.equal(details.open, true, "Space activation is not double-handled");
    keydown(summary, " ", "Space");
    assert.equal(details.open, false, "Space closes the open menu");

    keydown(summary, "Enter", "Enter");
    keydown(summary, "Enter", "Enter", { repeat: true });
    assert.equal(details.open, true, "held Enter does not toggle repeatedly");
    keydown(summary, "Escape", "Escape");
    assert.equal(details.open, false);
    assert.equal(doc.activeElement, summary);

    keydown(summary, "ArrowDown", "ArrowDown");
    assert.equal(details.open, true);
    const desk = panel.querySelector(".jn-board-nav-fit-desk");
    assert.equal(doc.activeElement, desk, "ArrowDown opens and focuses Fit desk");
    keydown(desk, "ArrowDown", "ArrowDown");
    const board = panel.querySelector('[data-board-id="a"]');
    assert.equal(doc.activeElement, board, "a second ArrowDown focuses the named board");
    const itemEnter = keydown(board, "Enter", "Enter");
    assert.equal(itemEnter.defaultPrevented, true);
    assert.deepEqual(fitCalls(shared), [["fitBoard", "a"]], "Enter activates the focused board once");
    board.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.deepEqual(fitCalls(shared), [["fitBoard", "a"]], "a follow-up click cannot activate twice");
    assert.equal(details.open, false);
    assert.equal(doc.activeElement, summary);

    keydown(summary, "ArrowDown", "ArrowDown");
    const secondDesk = panel.querySelector(".jn-board-nav-fit-desk");
    assert.equal(doc.activeElement, secondDesk);
    keydown(secondDesk, " ", "Space");
    assert.deepEqual(fitCalls(shared), [["fitBoard", "a"], ["fitDesk"]],
      "Space activates the focused menu item once");
    secondDesk.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    assert.deepEqual(fitCalls(shared), [["fitBoard", "a"], ["fitDesk"]],
      "a follow-up click cannot double-activate the Space-selected item");
    assert.equal(details.open, false);
    assert.equal(doc.activeElement, summary);
  } finally {
    doc.removeEventListener("keydown", suppressNative, true);
    cleanup(host, mount.root);
  }
});

test("installed action dispatcher lets unmodified navigation activation keys reach the controls", () => {
  const shared = canvasDouble({
    boards: [{ id: "a", name: "A" }],
    selected: ["note-1"]
  });
  const host = hostDouble({ shared });
  let beginEdits = 0;
  host._beginEditing = () => {
    beginEdits += 1;
    return { ok: false };
  };
  const actions = createActions(host);
  actions.bind();
  const mount = mountToolbar(host);
  const keydown = (target, key, code) => {
    const event = new KeyboardEvent("keydown", {
      key, code, bubbles: true, cancelable: true
    });
    target.dispatchEvent(event);
    return event;
  };
  try {
    const { details, summary, panel } = navParts(mount.root);
    const reached = [];
    summary.addEventListener("keydown", event => reached.push(event.key));
    summary.focus();

    keydown(summary, "Enter", "Enter");
    assert.deepEqual(reached, ["Enter"], "Enter reaches the focused navigation summary");
    assert.equal(details.open, true, "the installed dispatcher does not consume Enter first");
    assert.equal(beginEdits, 0, "the Enter edit shortcut does not run on navigation controls");

    keydown(summary, "Enter", "Enter");
    assert.equal(details.open, false, "Enter still closes the navigation menu");
    keydown(summary, " ", "Space");
    assert.equal(details.open, true, "Space reaches the focused navigation summary");
    assert.equal(beginEdits, 0);

    keydown(summary, "ArrowDown", "ArrowDown");
    const desk = panel.querySelector(".jn-board-nav-fit-desk");
    assert.equal(doc.activeElement, desk);
    keydown(desk, "ArrowDown", "ArrowDown");
    const board = panel.querySelector('[data-board-id="a"]');
    assert.equal(doc.activeElement, board);
    keydown(board, "Enter", "Enter");
    assert.deepEqual(fitCalls(shared), [["fitBoard", "a"]],
      "Enter reaches and activates the focused menu button once");
    assert.equal(beginEdits, 0);
    assert.equal(doc.activeElement, summary);

    keydown(summary, "ArrowDown", "ArrowDown");
    const secondDesk = panel.querySelector(".jn-board-nav-fit-desk");
    assert.equal(doc.activeElement, secondDesk);
    keydown(secondDesk, " ", "Space");
    assert.deepEqual(fitCalls(shared), [["fitBoard", "a"], ["fitDesk"]],
      "Space reaches and activates the focused menu button once");
    assert.equal(beginEdits, 0);

    keydown(summary, "NumpadEnter", "NumpadEnter");
    assert.equal(details.open, true, "unmodified NumpadEnter also reaches the summary");
    keydown(summary, "NumpadEnter", "NumpadEnter");
    assert.equal(details.open, false);

    const fitButton = mount.root.querySelector(".journalinator-fit");
    let fitKeydowns = 0;
    fitButton.addEventListener("keydown", () => { fitKeydowns += 1; });
    fitButton.focus();
    const consumedElsewhere = keydown(fitButton, "Enter", "Enter");
    assert.equal(consumedElsewhere.defaultPrevented, true,
      "other targets still allow the installed dispatcher to consume matching shortcuts");
    assert.equal(fitKeydowns, 0, "the matching shortcut never reaches an ordinary focused button");
    assert.equal(beginEdits, 1, "the edit shortcut still runs on its existing targets");
  } finally {
    actions.dispose();
    cleanup(host, mount.root);
  }
});

test("dispatcher exempts only unmodified activation keys on navigation controls", () => {
  const root = doc.createElement("div");
  root.innerHTML = `<div class="journalinator-toolrail">
    <details class="journalinator-board-nav">
      <summary class="journalinator-navigate"></summary>
      <div class="jn-board-nav-panel"><button type="button" class="jn-board-nav-fit-desk" data-board-nav-action="fit-desk">Fit desk</button></div>
    </details>
    <button type="button" class="other-target">Other</button>
  </div>`;
  doc.body.append(root);
  const hits = [];
  const registry = createActionRegistry([
    {
      id: "test.activation", labelKey: "x", categoryKey: "x",
      defaultBindings: [
        normalizeBinding({ primary: false, shift: false, alt: false, code: "Enter", key: "Enter" }),
        normalizeBinding({ primary: false, shift: false, alt: false, code: "NumpadEnter", key: "NumpadEnter" }),
        normalizeBinding({ primary: false, shift: false, alt: false, code: "Space", key: " " })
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
  const dispatcher = createActionDispatcher({
    registry,
    host: { element: root },
    getPreferences: () => ({ version: 1, overrides: {} }),
    platform: { platform: "Linux x86_64" },
    document: doc
  });
  dispatcher.bind();
  const summary = root.querySelector("summary");
  const navButton = root.querySelector("button[data-board-nav-action]");
  const other = root.querySelector(".other-target");
  const fire = (target, init) => {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
  };
  try {
    for (const [target, init] of [
      [summary, { key: "Enter", code: "Enter" }],
      [summary, { key: "NumpadEnter", code: "NumpadEnter" }],
      [summary, { key: " ", code: "Space" }],
      [navButton, { key: "Enter", code: "Enter" }],
      [navButton, { key: " ", code: "Space" }]
    ]) {
      const event = fire(target, init);
      assert.equal(event.defaultPrevented, false,
        `dispatcher leaves ${init.key} on ${target.tagName} for the navigation control`);
    }
    assert.deepEqual(hits, [], "no global command runs for navigation activation keys");

    const modified = fire(summary, { key: "Enter", code: "Enter", ctrlKey: true });
    assert.equal(modified.defaultPrevented, true,
      "modified Enter on a navigation control is not exempt");
    assert.deepEqual(hits, ["modified"]);

    const otherEnter = fire(other, { key: "Enter", code: "Enter" });
    assert.equal(otherEnter.defaultPrevented, true, "ordinary targets keep Enter shortcuts");
    const otherSpace = fire(other, { key: " ", code: "Space" });
    assert.equal(otherSpace.defaultPrevented, true, "ordinary targets keep Space shortcuts");
    assert.deepEqual(hits, ["modified", "activation", "activation"]);
  } finally {
    dispatcher.dispose();
    root.remove();
  }
});

test("existing Fit notes, search field and rail scrolling behavior is preserved", () => {
  const shared = canvasDouble({ selected: ["selected-note"], boards: [] });
  const host = hostDouble({ shared });
  const mount = mountToolbar(host);
  try {
    const search = mount.root.querySelector(".journalinator-search");
    search.value = "keep this query";
    const fit = mount.root.querySelector(".journalinator-fit");
    fit.click();
    assert.deepEqual(fitCalls(shared), [["fitNotes", ["selected-note"]]]);
    assert.equal(host.syncCount, 1, "existing Fit notes still syncs selection controls");

    const rail = mount.rail;
    const { summary, panel } = navParts(mount.root);
    rail.getBoundingClientRect = () => ({ left: 0, right: 64, top: 0, bottom: 750, width: 64, height: 750 });
    summary.getBoundingClientRect = () => ({ left: 8, right: 56, top: 300, bottom: 334, width: 48, height: 34 });
    panel.getBoundingClientRect = () => ({ left: 0, right: 300, top: 0, bottom: 220, width: 300, height: 220 });
    openNav(mount.root);
    assert.equal(panel.style.position, "fixed", "menu uses the existing anchored rail popover placement");
    assert.equal(panel.style.left, "72px");
    rail.dispatchEvent(new Event("scroll"));
    assert.equal(panel.style.position, "fixed");
    assert.equal(mount.root.querySelector(".journalinator-search"), search);
    assert.equal(search.value, "keep this query");
    assert.deepEqual([...shared.selectedNoteIds], ["selected-note"]);
  } finally {
    cleanup(host, mount.root);
  }
});

test("rerender and close dispose menu listeners and stale rows", () => {
  const shared = canvasDouble({ boards: [{ id: "a", name: "A" }] });
  const host = hostDouble({ shared });
  const controller = createTopbarController(host);
  const first = mountToolbar(host, controller);
  let oldButton;
  let oldDetails;
  let oldPanel;
  try {
    const parts = openNav(first.root);
    oldButton = parts.panel.querySelector('[data-board-id="a"]');
    oldDetails = parts.details;
    oldPanel = parts.panel;
    const second = mountToolbar(host, controller);
    try {
      assert.equal(oldDetails.open, false, "rerender closes the previous menu");
      assert.equal(oldPanel.childElementCount, 0, "rerender clears previous menu rows");
      oldButton.click();
      assert.deepEqual(fitCalls(shared), [], "detached old controls cannot act after rerender");

      const next = openNav(second.root);
      next.panel.querySelector('[data-board-id="a"]').click();
      assert.deepEqual(fitCalls(shared), [["fitBoard", "a"]]);
      const openAgain = openNav(second.root);
      const openPanel = openAgain.panel;
      host._toolrailDocCleanup();
      assert.equal(openAgain.details.open, false, "app close cleanup closes an open menu");
      assert.equal(openPanel.childElementCount, 0, "app close cleanup clears menu rows");
    } finally {
      second.root.remove();
    }
  } finally {
    cleanup(host, first.root);
  }
});

test("action registry exposes camera-only fit desk and fit board commands without touching selection", async () => {
  const shared = canvasDouble({
    boards: [{ id: "a", name: "A" }], selected: ["note-a"]
  });
  const host = hostDouble({ shared });
  const actions = createActions(host);
  try {
    const desk = await actions.invoke("view.fitDesk");
    assert.equal(desk.status, "handled");
    const board = await actions.invoke("view.fitBoard", { boardId: "a" });
    assert.equal(board.status, "handled");
    const unknown = await actions.invoke("view.fitBoard", { boardId: "missing" });
    assert.equal(unknown.status, "not-applicable");
    const empty = await actions.invoke("view.fitBoard", { boardId: "" });
    assert.equal(empty.status, "not-applicable");
    assert.deepEqual(fitCalls(shared), [["fitDesk"], ["fitBoard", "a"]]);
    assert.deepEqual([...shared.selectedNoteIds], ["note-a"]);
    assert.equal(host.syncCount, 0);
  } finally {
    actions.dispose();
  }
});
