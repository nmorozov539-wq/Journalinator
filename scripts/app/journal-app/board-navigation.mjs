/**
 * Temporary plain camera navigation controls: fit the desk or focus one named board.
 *
 * The menu is mounted as a rail `<details>` flyout so the existing viewport-anchored rail
 * placement keeps it out of the scrolling rail's overflow. The board list is read live whenever
 * the menu opens, and every action re-checks the captured workspace and live board ID before
 * calling the canvas camera methods. Nothing here writes journal data or changes selection.
 */
import { t } from "../../i18n.mjs";

const NAV_SELECTOR = ".journalinator-board-nav";
const PANEL_SELECTOR = ".jn-board-nav-panel";
const ITEM_SELECTOR = "button[data-board-nav-action], button[data-board-id]";

function boardListModel(boards) {
  if (!Array.isArray(boards)) return [];
  const seen = new Set();
  const normalized = [];
  for (const entry of boards) {
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawName = entry.name == null ? "" : String(entry.name);
    normalized.push({
      id,
      name: rawName.trim() ? rawName : t("JN.Board.DefaultName")
    });
  }
  const counts = new Map();
  for (const board of normalized) counts.set(board.name, (counts.get(board.name) ?? 0) + 1);
  return normalized.map(board => ({
    ...board,
    duplicate: (counts.get(board.name) ?? 0) > 1
  }));
}

function readBoardList(canvas) {
  if (!canvas || typeof canvas.listBoards !== "function") return [];
  try {
    return boardListModel(canvas.listBoards());
  } catch (error) {
    console.error("Journalinator: board navigation list failed", error);
    return [];
  }
}

function writableItems(panel) {
  return [...panel.querySelectorAll(ITEM_SELECTOR)].filter(button => !button.disabled);
}

function activationKey(event) {
  if (event.key === "Enter" || event.key === "NumpadEnter" || event.code === "NumpadEnter") return "Enter";
  if (event.key === " " || event.key === "Spacebar" || event.key === "Space"
      || event.code === "Space") return "Space";
  return "";
}

function armKeyboardClickGuard(entry, element) {
  const guard = { element };
  entry.keyboardGuard = guard;
  const clear = () => {
    if (entry.keyboardGuard === guard) entry.keyboardGuard = null;
  };
  const view = entry.ownerDocument?.defaultView;
  if (typeof view?.setTimeout === "function") view.setTimeout(clear, 0);
  else queueMicrotask(clear);
}

export function createBoardNavigationController(host) {
  let mounted = null;

  function activeScope() {
    let view = "shared";
    try {
      view = host._currentView?.() === "private" ? "private" : "shared";
    } catch {
      view = "shared";
    }
    let canvas = null;
    try {
      canvas = view === "private"
        ? host._privateWorkspace?.()?.canvas ?? null
        : host._sharedCanvas?.() ?? null;
    } catch {
      canvas = null;
    }
    return { view, canvas };
  }

  function sameWorkspace(captured, live) {
    return !!captured && !!live
      && captured.view === live.view && captured.canvas === live.canvas;
  }

  function render(entry) {
    const { details, panel, ownerDocument: doc } = entry;
    if (!details.open) return false;
    entry.scope = activeScope();
    const canvas = entry.scope.canvas;
    panel.replaceChildren();

    const heading = doc.createElement("div");
    heading.className = "jn-menu-heading";
    heading.setAttribute("role", "presentation");
    heading.textContent = t("JN.TopBar.NavigateBoards");
    panel.append(heading);

    const fitDesk = doc.createElement("button");
    fitDesk.type = "button";
    fitDesk.className = "jn-board-nav-fit-desk";
    fitDesk.dataset.boardNavAction = "fit-desk";
    fitDesk.setAttribute("role", "menuitem");
    fitDesk.textContent = t("JN.TopBar.FitDesk");
    if (!canvas || typeof canvas.fitDesk !== "function") {
      fitDesk.disabled = true;
      fitDesk.setAttribute("aria-disabled", "true");
    }
    panel.append(fitDesk);

    const boards = readBoardList(canvas);
    if (!boards.length) {
      const empty = doc.createElement("div");
      empty.className = "jn-board-nav-empty";
      empty.setAttribute("role", "presentation");
      empty.textContent = t("JN.TopBar.NoBoards");
      panel.append(empty);
      entry.renderedOpen = true;
      return true;
    }

    const canFitBoard = !!canvas && typeof canvas.fitBoard === "function";
    for (const board of boards) {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "jn-board-nav-board";
      button.dataset.boardId = board.id;
      button.setAttribute("role", "menuitem");
      // textContent escapes the displayed name; the stable ID lives in data-board-id.
      button.textContent = board.duplicate ? `${board.name} · ${board.id}` : board.name;
      if (!canFitBoard) {
        button.disabled = true;
        button.setAttribute("aria-disabled", "true");
      }
      panel.append(button);
    }
    entry.renderedOpen = true;
    return true;
  }

  function closeEntry(entry, restoreFocus = false) {
    if (!entry) return;
    const wasOpen = entry.details.open;
    entry.details.open = false;
    entry.summary.setAttribute("aria-expanded", "false");
    entry.panel.replaceChildren();
    entry.scope = null;
    entry.renderedOpen = false;
    if (restoreFocus && wasOpen) entry.summary.focus?.({ preventScroll: true });
  }

  function runFitDesk(captured) {
    const live = activeScope();
    if (!sameWorkspace(captured, live)) return false;
    const canvas = live.canvas;
    if (!canvas || typeof canvas.fitDesk !== "function") return false;
    if (host._actions?.invoke) {
      void host._actions.invoke("view.fitDesk", { source: "toolbar" });
      return true;
    }
    try {
      return canvas.fitDesk() === true;
    } catch (error) {
      console.error("Journalinator: fit desk failed", error);
      return false;
    }
  }

  function runFitBoard(captured, boardId) {
    const live = activeScope();
    if (!sameWorkspace(captured, live)) return false;
    const canvas = live.canvas;
    if (!canvas || typeof canvas.fitBoard !== "function" || !boardId) return false;
    // Re-read the live list so a deleted or unknown target never forwards to another board.
    if (!readBoardList(canvas).some(board => board.id === boardId)) return false;
    if (host._actions?.invoke) {
      void host._actions.invoke("view.fitBoard", { source: "toolbar", boardId });
      return true;
    }
    try {
      return canvas.fitBoard(boardId) === true;
    } catch (error) {
      console.error("Journalinator: fit board failed", error);
      return false;
    }
  }

  function activate(entry, button) {
    const captured = entry.scope;
    const action = button.dataset.boardNavAction ?? "";
    const boardId = button.dataset.boardId ?? "";
    closeEntry(entry, true);
    if (action === "fit-desk") runFitDesk(captured);
    else if (boardId) runFitBoard(captured, boardId);
  }

  function onPanelClick(entry, event) {
    const button = event.target?.closest?.(ITEM_SELECTOR);
    if (!button || !entry.panel.contains(button) || button.disabled) return;
    event.preventDefault();
    event.stopPropagation();
    activate(entry, button);
  }

  function openEntry(entry, focusLast = false, focusItem = true) {
    entry.details.open = true;
    entry.summary.setAttribute("aria-expanded", "true");
    render(entry);
    // The rail's existing scroll sync re-places fixed panels after a live list refresh.
    try {
      const view = entry.details.ownerDocument?.defaultView;
      const rail = entry.details.closest?.(".journalinator-toolrail");
      if (view?.Event && rail?.dispatchEvent) rail.dispatchEvent(new view.Event("scroll"));
    } catch { /* placement sync is best-effort */ }
    if (!focusItem) return;
    const items = writableItems(entry.panel);
    items[focusLast ? items.length - 1 : 0]?.focus?.({ preventScroll: true });
  }

  function moveFocus(entry, key) {
    const items = writableItems(entry.panel);
    if (!items.length) return;
    const index = items.indexOf(entry.details.ownerDocument.activeElement);
    let next = index;
    if (key === "Home") next = 0;
    else if (key === "End") next = items.length - 1;
    else if (key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % items.length;
    else if (key === "ArrowUp") next = index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length;
    items[next]?.focus?.({ preventScroll: true });
  }

  function onKeyDown(entry, event) {
    const onSummary = event.target === entry.summary || entry.summary.contains?.(event.target);
    const item = event.target?.closest?.(ITEM_SELECTOR);
    const onItem = !!item && entry.panel.contains(item);
    const activation = activationKey(event);
    if (activation) {
      if (!onSummary && !onItem) return;
      if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      // Foundry may cancel the native Enter/Space default before this handler runs, so handle
      // activation explicitly and suppress the matching synthetic click when one still follows.
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (onSummary) {
        armKeyboardClickGuard(entry, entry.summary);
        if (entry.details.open) {
          closeEntry(entry, false);
          host._topbar?.syncRailState?.();
        } else {
          openEntry(entry, false, false);
        }
      } else {
        if (item.disabled) return;
        armKeyboardClickGuard(entry, item);
        activate(entry, item);
      }
      return;
    }
    entry.keyboardGuard = null;
    if (event.key === "Escape" && entry.details.open) {
      event.preventDefault();
      event.stopPropagation();
      closeEntry(entry, true);
      host._topbar?.syncRailState?.();
      return;
    }
    if (!entry.details.open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        openEntry(entry, event.key === "ArrowUp");
      }
      return;
    }
    if (onSummary && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      moveFocus(entry, event.key);
      return;
    }
    if (!entry.panel.contains(event.target)) return;
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      moveFocus(entry, event.key);
    }
  }

  function bind(root) {
    dispose();
    const details = root?.querySelector?.(NAV_SELECTOR);
    const summary = details?.querySelector?.(":scope > summary");
    const panel = details?.querySelector?.(`:scope > ${PANEL_SELECTOR}`);
    if (!details || !summary || !panel) return null;
    const ownerDocument = details.ownerDocument;
    const entry = {
      details, summary, panel, ownerDocument, scope: null, renderedOpen: false,
      keyboardGuard: null, listeners: []
    };
    const listen = (target, type, handler, options) => {
      target.addEventListener(type, handler, options);
      entry.listeners.push([target, type, handler, options]);
    };
    listen(details, "pointerdown", () => { entry.keyboardGuard = null; }, true);
    listen(details, "click", event => {
      const guard = entry.keyboardGuard;
      if (!guard) return;
      const target = event.target === summary || summary.contains?.(event.target)
        ? summary
        : event.target?.closest?.(ITEM_SELECTOR);
      if (!target || target !== guard.element) return;
      event.preventDefault();
      event.stopPropagation();
      entry.keyboardGuard = null;
    }, true);
    listen(details, "click", event => {
      if (event.target === summary || summary.contains(event.target)) return;
      onPanelClick(entry, event);
    });
    listen(details, "keydown", event => onKeyDown(entry, event));
    listen(details, "toggle", () => {
      if (details.open) {
        summary.setAttribute("aria-expanded", "true");
        if (!entry.renderedOpen) render(entry);
      } else {
        summary.setAttribute("aria-expanded", "false");
        entry.panel.replaceChildren();
        entry.scope = null;
        entry.renderedOpen = false;
      }
    });
    listen(ownerDocument, "keydown", event => {
      if (event.key !== "Escape" || !details.open) return;
      if (details.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      closeEntry(entry, true);
      host._topbar?.syncRailState?.();
    }, true);
    listen(ownerDocument, "pointerdown", event => {
      if (!details.open || details.contains(event.target)) return;
      closeEntry(entry, false);
      host._topbar?.syncRailState?.();
    }, true);
    mounted = entry;
    if (details.open) render(entry);
    return entry;
  }

  function refresh(details) {
    const entry = mounted;
    if (!entry || (details && details !== entry.details)) return false;
    if (!entry.details.open) return false;
    if (entry.renderedOpen) return true;
    return render(entry);
  }

  function dispose() {
    const entry = mounted;
    mounted = null;
    if (!entry) return;
    for (const [target, type, handler, options] of entry.listeners) {
      target.removeEventListener(type, handler, options);
    }
    entry.listeners.length = 0;
    entry.details.open = false;
    entry.summary.setAttribute("aria-expanded", "false");
    entry.panel.replaceChildren();
    entry.scope = null;
    entry.renderedOpen = false;
    entry.keyboardGuard = null;
  }

  function close({ restoreFocus = false } = {}) {
    closeEntry(mounted, restoreFocus);
  }

  return { bind, refresh, dispose, close };
}
