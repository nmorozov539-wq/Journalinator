/**
 * Journal app search, quick-switcher and filter controller.
 *
 * Owns the top-bar search input markup, the quick-switcher list/keyboard behavior, the
 * author/layout filter state transitions, the dim-match predicate used by both canvases, and
 * the "N hidden" status. The controller reads the host's underscore-prefixed search/filter
 * state and uses the documented seams `_currentView`, `_sharedCanvas`, `_privateWorkspace`,
 * `_sharedWritable`, `_warnIncompatible`, `_creation` and `_replacingHTML`.
 */
import { t } from "../../i18n.mjs";
import { requestEditReply } from "../../socket.mjs";
import { clientSessionId } from "../../edit-session.mjs";
import { notesStore } from "../../store/notes-store.mjs";
import { privateStore } from "../../store/private-store.mjs";
import {
  noteMatchesFilters, noteMatchesQuery, noteSearchLabel, noteSecondaryExcerpt
} from "../note-search.mjs";
import { createSharedNoteFromQuery } from "./creation.mjs";

export function renderSearchBox({ privateView, query }) {
  const label = t(privateView ? "JN.Private.Search" : "JN.TopBar.Search");
  return `<div class="journalinator-search-wrap${query ? " is-open" : ""}">
    <input type="text" inputmode="search" autocomplete="off" class="journalinator-search"
      aria-label="${label}"
      placeholder="${label}" value="${foundry.utils.escapeHTML(query)}">
    <div class="jn-switcher"></div>
  </div>`;
}

export function createSearchController(host) {
  function matchesQuery(note, q) {
    if (!q) return true;
    const author = game.users.get(note.system.authorId)?.name ?? "";
    return noteMatchesQuery(note, q, author);
  }

  function matchesFilters(note) {
    return noteMatchesFilters(note, {
      layout: host._layoutFilter,
      authorIds: host._currentView() === "private" ? null : host._filterAuthors
    });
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

  function switcherList(allNotes) {
    const q = host._query.trim().toLowerCase();
    const matching = allNotes.filter(n => matchesQuery(n, q) && matchesFilters(n));
    if (!q) return matching.slice().sort((a, b) => (b.system.updatedAt ?? 0) - (a.system.updatedAt ?? 0)).slice(0, 6);
    return matching;
  }

  function filterCanvasForSearch() {
    const q = host._query.trim().toLowerCase();
    const match = note => matchesQuery(note, q) && matchesFilters(note);
    if (host._currentView() === "private") host._privateWorkspace().setDimMatch(match);
    else host._sharedCanvas().setDimMatch(match);
    updateFilterIndicator();
  }

  /**
   * Small, non-interactive search/filter status in the top bar. Dimmed cards can look like
   * missing notes; this says how many live notes are hidden and disappears when no filter is on.
   */
  function updateFilterIndicator(root = host.element) {
    const indicator = root?.querySelector?.(".jn-filter-indicator");
    if (!indicator) return;
    const active = !!host._query.trim() || host._layoutFilter !== null || host._filterAuthors.size > 0;
    if (!active) {
      indicator.hidden = true;
      indicator.textContent = "";
      delete indicator.dataset.hiddenCount;
      indicator.removeAttribute("title");
      return;
    }
    const q = host._query.trim().toLowerCase();
    const allNotes = activeNotes();
    const visible = allNotes.filter(note => matchesQuery(note, q) && matchesFilters(note)).length;
    const hidden = Math.max(0, allNotes.length - visible);
    indicator.hidden = false;
    indicator.dataset.hiddenCount = String(hidden);
    indicator.textContent = hidden > 0
      ? t("JN.Filter.HiddenCount", { count: hidden })
      : t("JN.Filter.Active");
    indicator.title = t("JN.Filter.IndicatorHint");
  }

  function renderSwitcher(root, allNotes) {
    const q = host._query.trim();
    const list = switcherList(allNotes);
    const offerCreate = host._creation.canQuickCreate();
    const count = list.length + (offerCreate ? 1 : 0);
    host._switcherHighlight = Math.max(0, Math.min(host._switcherHighlight, Math.max(0, count - 1)));
    const escape = foundry.utils.escapeHTML;
    const dateText = value => Number.isFinite(value) && value > 0
      ? new Date(value).toLocaleDateString(game.i18n?.lang || undefined)
      : "";

    const el = root.querySelector(".jn-switcher");
    el.innerHTML = (q ? "" : `<div class="jn-switcher-heading">${t("JN.Switcher.Recent")}</div>`) +
      list.map((n, i) => {
        const label = noteSearchLabel(n);
        const excerpt = noteSecondaryExcerpt(n);
        const author = game.users.get(n.system.authorId)?.name ?? "";
        const date = dateText(n.system.updatedAt || n.system.createdAt);
        const meta = [excerpt, author, date].filter(Boolean).join(" · ");
        return `
        <div class="jn-switcher-item${i === host._switcherHighlight ? " hi" : ""}" data-id="${escape(n._id)}">
          <span class="jn-dot" style="background:${escape(game.users.get(n.system.authorId)?.color ?? "#8d8d97")}"></span>
          <b>${escape(label)}</b>
          ${meta ? `<small>${escape(meta)}</small>` : ""}
        </div>`;
      }).join("") +
      (offerCreate ? `<div class="jn-switcher-item jn-switcher-create${list.length === host._switcherHighlight ? " hi" : ""}" data-create="1">${
        q
          ? t("JN.Switcher.Create", { title: escape(q) })
          : t("JN.Switcher.CreateBlank")
      }</div>` : "");
    el.style.display = "block";

    el.querySelectorAll(".jn-switcher-item").forEach(item => {
      item.addEventListener("mousedown", ev => {
        ev.preventDefault(); // keep focus on the input through the click
        if (item.dataset.create) void createFromSwitcher(q);
        else selectFromSwitcher(item.dataset.id);
      });
    });
  }

  function selectFromSwitcher(noteId) {
    clearSearch();
    if (host._currentView() === "private") host._privateWorkspace().focusNote(noteId);
    else host._sharedCanvas().focusNote(noteId);
  }

  async function createFromSwitcher(title) {
    const query = String(title ?? "").trim();
    if (host._currentView() === "private") {
      clearSearch();
      await host._privateWorkspace().createFromQuery(query, { ...host._privateWorkspace().canvas.newCardPosition() });
      return;
    }
    if (!host._sharedWritable()) {
      if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
      else host._warnIncompatible();
      return;
    }
    const position = host._sharedCanvas().newCardPosition();
    clearSearch();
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
      clientSessionId,
      appearance,
      requestEditReply,
      onCreated: created => host._creation.onNoteCreated(created)
    });
    if (!result.ok) ui.notifications?.warn(t("JN.Creation.Failed"));
  }

  function clearSearch() {
    host._query = "";
    host._switcherOpen = false;
    const search = host.element.querySelector(".journalinator-search");
    search.value = "";
    search.blur();
    search.closest(".journalinator-search-wrap")?.classList.remove("is-open");
    host.element.querySelector(".jn-switcher").style.display = "none";
    filterCanvasForSearch();
  }

  /** Ctrl/Cmd+K opens the active canvas search without touching unrelated fields/windows. */
  function openSearch() {
    const input = host.element?.querySelector?.(".journalinator-search");
    if (!input) return false;
    input.closest(".journalinator-search-wrap")?.classList.add("is-open");
    input.focus();
    input.select();
    return true;
  }

  function onSearchKeydown(ev) {
    if (!host._switcherOpen || ev.isComposing) return;
    const allNotes = activeNotes();
    const list = switcherList(allNotes);
    const q = host._query.trim();
    const offerCreate = host._creation.canQuickCreate();
    const count = list.length + (offerCreate ? 1 : 0);

    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      if (!count) return;
      const dir = ev.key === "ArrowDown" ? 1 : -1;
      host._switcherHighlight = (host._switcherHighlight + dir + count) % count;
      renderSwitcher(host.element, allNotes);
      host.element.querySelector(".jn-switcher-item.hi")?.scrollIntoView?.({ block: "nearest" });
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (host._switcherHighlight < list.length) selectFromSwitcher(list[host._switcherHighlight]._id);
      else if (offerCreate) void createFromSwitcher(q);
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      clearSearch();
    }
  }

  function bind(root) {
    const search = root.querySelector(".journalinator-search");
    search?.addEventListener("input", ev => {
      host._query = ev.target.value;
      host._switcherOpen = true;
      host._switcherHighlight = 0;
      renderSwitcher(root, activeNotes());
      filterCanvasForSearch();
    });
    search?.addEventListener("focus", () => {
      host._switcherOpen = true;
      renderSwitcher(root, activeNotes());
    });
    search?.addEventListener("blur", () => {
      if (host._replacingHTML || !search.isConnected) return;
      host._switcherOpen = false;
      root.querySelector(".jn-switcher").style.display = "none";
    });
    search?.addEventListener("keydown", ev => onSearchKeydown(ev));
  }

  function bindFilters(root) {
    root.querySelectorAll(".journalinator-filters input").forEach(input => {
      input.addEventListener("change", () => {
        if (input.dataset.kind === "layout") {
          host._layoutFilter = input.value || null;
        } else {
          if (input.checked) host._filterAuthors.add(input.value);
          else host._filterAuthors.delete(input.value);
        }
        input.closest("details").classList.toggle("on",
          !!(host._filterAuthors.size || host._layoutFilter));
        filterCanvasForSearch();
        if (host._switcherOpen) renderSwitcher(root, activeNotes());
      });
    });
  }

  return {
    matchesQuery,
    matchesFilters,
    activeNotes,
    switcherList,
    filterCanvasForSearch,
    updateFilterIndicator,
    renderSwitcher,
    selectFromSwitcher,
    createFromSwitcher,
    clearSearch,
    openSearch,
    onSearchKeydown,
    bind,
    bindFilters
  };
}
