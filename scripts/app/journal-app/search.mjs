/**
 * Journal app Find panel controller.
 *
 * One surface owns the search field, the result list and the "hidden by search"
 * status. Search finds a note in the current desk by title, visible body text or
 * public author name, dims non-matching notes while a query is active, and jumps
 * with the canvas's standard focus/zoom behavior. The retired author and layout
 * filters stay in stored state for compatibility but never hide or dim notes.
 */
import { t } from "../../i18n.mjs";
import { requestEditReply } from "../../socket.mjs";
import { clientSessionId } from "../../edit-session.mjs";
import { notesStore } from "../../store/notes-store.mjs";
import { privateStore } from "../../store/private-store.mjs";
import {
  noteMatchesQuery, noteSearchLabel, noteSearchSnippet
} from "../note-search.mjs";
import { createSharedNoteFromQuery } from "./creation.mjs";

const RESULT_LIMIT = 5;

export function renderSearchBox({ query }) {
  const label = t("JN.TopBar.Find");
  return `<div class="journalinator-search-wrap">
    <input type="text" inputmode="search" autocomplete="off" class="journalinator-search"
      aria-label="${label}" placeholder="${t("JN.Find.Placeholder")}"
      value="${foundry.utils.escapeHTML(query)}">
    <div class="jn-switcher" role="listbox" aria-label="${t("JN.Find.Notes")}" hidden></div>
  </div>`;
}

export function createSearchController(host) {
  let pendingCreate = null;
  function matchesQuery(note, q) {
    if (!q) return true;
    const author = game.users.get(note.system.authorId)?.name ?? "";
    return noteMatchesQuery(note, q, author);
  }

  /**
   * Retired layout/author filter state is kept for data compatibility only; it can no
   * longer exclude a note from results or dim it on the board.
   */
  function matchesFilters() {
    return true;
  }

  function activeNotes() {
    if (host._currentView() === "private") {
      const page = privateStore.findActive(game.user.id);
      if (!page) return [];
      try {
        return privateStore.noteViews(page);
      } catch (error) {
        if (error?.name !== "JN.Private.IncompatibleFormat") {
          console.error("Journalinator: private note read failed", error);
        }
        return [];
      }
    }
    return notesStore.getSchemaStatus().current ? notesStore.getAllNotes() : [];
  }

  /** Empty query shows no list; otherwise matching notes keep board order. */
  function switcherList(allNotes) {
    const q = host._query.trim().toLowerCase();
    if (!q) return [];
    return allNotes.filter(note => matchesQuery(note, q));
  }

  function filterCanvasForSearch() {
    const q = host._query.trim().toLowerCase();
    const match = note => matchesQuery(note, q);
    if (host._currentView() === "private") host._privateWorkspace().setDimMatch(match);
    else host._sharedCanvas().setDimMatch(match);
    updateFilterIndicator();
  }

  /** The board pill reports notes dimmed by the active search query. */
  function updateFilterIndicator(root = host.element) {
    const indicator = root?.querySelector?.(".jn-filter-indicator");
    const trigger = root?.querySelector?.(".jn-find-trigger");
    const dot = trigger?.querySelector?.(".jn-rail-dot");
    const active = !!host._query.trim();
    if (dot) dot.hidden = !active;
    if (!indicator) return;
    if (!active) {
      indicator.hidden = true;
      delete indicator.dataset.hiddenCount;
      indicator.removeAttribute("title");
    } else {
      const q = host._query.trim().toLowerCase();
      const allNotes = activeNotes();
      const visible = allNotes.filter(note => matchesQuery(note, q)).length;
      const hidden = Math.max(0, allNotes.length - visible);
      indicator.hidden = false;
      indicator.dataset.hiddenCount = String(hidden);
      const text = indicator.querySelector(".jn-filter-pill-text") ?? indicator;
      text.textContent = hidden > 0
        ? t("JN.Filter.HiddenCount", { count: hidden })
        : t("JN.Filter.Active");
      indicator.title = t("JN.Filter.IndicatorHint");
    }
    root?.querySelector?.(".journalinator-find")?.classList.toggle("has-filter", active);
    root?.querySelector?.(".journalinator-find")?.classList.toggle("on",
      root?.querySelector?.(".journalinator-find")?.open === true);
  }

  /** Retained compatibility hook; the Find panel no longer renders filter chips. */
  function renderFindPanel(root, allNotes, matchingCount = null) {
    updateFilterIndicator(root);
    return matchingCount;
  }

  function renderSwitcher(root, allNotes) {
    const q = host._query.trim();
    const el = root.querySelector(".jn-switcher");
    if (!el) {
      renderFindPanel(root, allNotes, 0);
      return;
    }
    if (!q) {
      host._switcherHighlight = 0;
      el.replaceChildren();
      el.hidden = true;
      el.style.display = "none";
      renderFindPanel(root, allNotes, 0);
      return;
    }
    const matching = switcherList(allNotes);
    const list = matching.slice(0, RESULT_LIMIT);
    const totalMatches = matching.length;
    const count = list.length;
    host._switcherHighlight = Math.max(0, Math.min(host._switcherHighlight, Math.max(0, count - 1)));
    const escape = foundry.utils.escapeHTML;

    el.innerHTML = list.map((n, i) => {
      const label = noteSearchLabel(n);
      const snippet = noteSearchSnippet(n, q);
      const color = game.users.get(n.system.authorId)?.color ?? "#8d8d97";
      return `
        <button type="button" class="jn-switcher-item${i === host._switcherHighlight ? " hi" : ""}"
          role="option" aria-selected="${i === host._switcherHighlight}" data-id="${escape(n._id)}">
          <span class="jn-dot" style="background:${escape(color)}"></span>
          <span class="jn-switcher-copy"><b>${escape(label)}</b><small>${escape(snippet)}</small></span>
        </button>`;
    }).join("") + (totalMatches > list.length
      ? `<div class="jn-switcher-more">${t("JN.Find.More", { count: totalMatches - list.length })}</div>`
      : "") + (!list.length
      ? `<div class="jn-find-empty">${t("JN.Find.NoResults")}</div>`
      : "");
    el.hidden = false;
    el.style.display = "block";
    renderFindPanel(root, allNotes, totalMatches);

    el.querySelectorAll(".jn-switcher-item").forEach(item => {
      item.addEventListener("click", ev => {
        ev.preventDefault();
        selectFromSwitcher(item.dataset.id);
      });
    });
  }

  function selectFromSwitcher(noteId) {
    host._query = "";
    host._saveFindState?.();
    const search = host.element?.querySelector?.(".journalinator-search");
    if (search) search.value = "";
    closeFind({ restoreFocus: false, clearQuery: false });
    if (host._currentView() === "private") host._privateWorkspace().focusNote(noteId);
    else host._sharedCanvas().focusNote(noteId);
    filterCanvasForSearch();
  }

  /**
   * Dormant quick-create API retained for compatibility. The Find surface itself only
   * finds and jumps; it no longer offers a create row.
   */
  async function createFromSwitcher(title) {
    const query = String(title ?? "").trim();
    if (pendingCreate?.query !== query) pendingCreate = null;
    if (host._currentView() === "private") {
      const workspace = host._privateWorkspace();
      const created = await workspace.createFromQuery(query, { ...workspace.canvas.newCardPosition() });
      if (!created) {
        ui.notifications?.warn(t("JN.Board.ChooseDestination"));
        return;
      }
      host._query = "";
      host._saveFindState?.();
      closeFind({ restoreFocus: false, clearQuery: false });
      return;
    }
    if (!host._sharedWritable()) {
      if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
      else host._warnIncompatible();
      return;
    }
    const position = host._sharedCanvas().newCardPosition();
    pendingCreate ??= { query, id: foundry.utils.randomID() };
    let appearance;
    try {
      appearance = host._creation.noteCreationAppearance();
    } catch {
      ui.notifications?.warn(t("JN.Creation.Failed"));
      return null;
    }
    const result = await createSharedNoteFromQuery({
      query,
      x: position.x,
      y: position.y,
      requestId: pendingCreate.id,
      clientSessionId,
      appearance,
      requestEditReply,
      onCreated: host._creation.prepareCreationEdit()
    });
    if (!result.ok) {
      ui.notifications?.warn(t("JN.Board.ChooseDestination"));
      return;
    }
    pendingCreate = null;
    host._query = "";
    host._saveFindState?.();
    closeFind({ restoreFocus: false, clearQuery: false });
    filterCanvasForSearch();
  }

  /** Clears the active query and retired filters. Results stay dimmed only while a query exists. */
  function clearAll() {
    host._query = "";
    host._switcherOpen = true;
    host._switcherHighlight = 0;
    host._layoutFilter = null;
    host._filterAuthors.clear();
    host._saveFindState?.();
    const search = host.element.querySelector(".journalinator-search");
    if (search) search.value = "";
    const root = host.element;
    renderSwitcher(root, activeNotes());
    filterCanvasForSearch();
    updateFilterIndicator(root);
  }

  /** Backwards-compatible clear used by jump-to-note; it closes this panel without arming tools. */
  function clearSearch() {
    host._query = "";
    host._switcherOpen = false;
    host._saveFindState?.();
    const search = host.element?.querySelector?.(".journalinator-search");
    if (search) search.value = "";
    closeFind({ restoreFocus: false, clearQuery: false });
    filterCanvasForSearch();
  }

  function findDetails(root = host.element) {
    return root?.querySelector?.(".journalinator-find") ?? null;
  }

  function openFindPanel() {
    const root = host.element;
    const details = findDetails(root);
    const input = root?.querySelector?.(".journalinator-search");
    if (!details || !input) return false;
    details.open = true;
    details.querySelector(":scope > summary")?.setAttribute("aria-expanded", "true");
    input.focus();
    input.select?.();
    host._switcherOpen = true;
    renderSwitcher(root, activeNotes());
    return true;
  }

  function closeFind({ restoreFocus = true, clearQuery = true } = {}) {
    const root = host.element;
    const details = findDetails(root);
    const wasOpen = Boolean(details?.open);
    if (details && details.open) {
      details.open = false;
      details.querySelector(":scope > summary")?.setAttribute("aria-expanded", "false");
    }
    host._switcherOpen = false;
    if (clearQuery && host._query) {
      host._query = "";
      host._saveFindState?.();
      const search = root?.querySelector?.(".journalinator-search");
      if (search) search.value = "";
      renderSwitcher(root, activeNotes());
      filterCanvasForSearch();
      updateFilterIndicator(root);
    }
    if (restoreFocus && wasOpen) {
      details.querySelector(":scope > summary")?.focus?.({ preventScroll: true });
    }
    return wasOpen;
  }

  /** Ctrl/Cmd+K opens the active canvas Find panel without touching unrelated fields/windows. */
  function openSearch() {
    return openFindPanel();
  }

  function onSearchKeydown(ev) {
    if (ev.isComposing) return;
    const allNotes = activeNotes();
    const list = switcherList(allNotes).slice(0, RESULT_LIMIT);
    const q = host._query.trim();

    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeFind({ restoreFocus: true });
      return;
    }
    if (!host._switcherOpen) return;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      if (!q || !list.length) return;
      const dir = ev.key === "ArrowDown" ? 1 : -1;
      host._switcherHighlight = (host._switcherHighlight + dir + list.length) % list.length;
      renderSwitcher(host.element, allNotes);
      host.element.querySelector(".jn-switcher-item.hi")?.scrollIntoView?.({ block: "nearest" });
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (!q || !list.length) return;
      const target = list[host._switcherHighlight] ?? list[0];
      if (target) selectFromSwitcher(target._id);
    }
  }

  function bind(root) {
    const search = root.querySelector(".journalinator-search");
    search?.addEventListener("input", ev => {
      if (pendingCreate?.query !== ev.target.value.trim()) pendingCreate = null;
      host._query = ev.target.value;
      host._switcherOpen = true;
      host._switcherHighlight = 0;
      host._saveFindState?.();
      renderSwitcher(root, activeNotes());
      filterCanvasForSearch();
      updateFilterIndicator(root);
    });
    search?.addEventListener("focus", () => {
      host._switcherOpen = true;
      renderSwitcher(root, activeNotes());
    });
    search?.addEventListener("keydown", ev => onSearchKeydown(ev));

    const details = findDetails(root);
    details?.addEventListener("toggle", () => {
      if (details.open) return;
      if (!host._query && !host._switcherOpen) return;
      host._switcherOpen = false;
      if (!host._query) return;
      host._query = "";
      host._saveFindState?.();
      if (search) search.value = "";
      renderSwitcher(root, activeNotes());
      filterCanvasForSearch();
      updateFilterIndicator(root);
    });
    renderFindPanel(root, activeNotes());
  }

  /** Re-render the merged panel against current state without changing it. */
  function refresh() {
    const root = host.element;
    if (!root) return;
    renderSwitcher(root, activeNotes());
    updateFilterIndicator(root);
  }

  return {
    matchesQuery,
    matchesFilters,
    activeNotes,
    switcherList,
    filterCanvasForSearch,
    updateFilterIndicator,
    renderSwitcher,
    renderFindPanel,
    selectFromSwitcher,
    createFromSwitcher,
    clearSearch,
    clearAll,
    openSearch,
    openFindPanel,
    closeFind,
    onSearchKeydown,
    bind,
    bindFilters: () => {},
    refresh
  };
}
