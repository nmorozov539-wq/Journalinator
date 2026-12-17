/**
 * Journal app Find panel controller.
 *
 * One surface now owns the quick switcher, the author/layout filters, the result
 * list and the "hidden by filter" status. Search and filters still share the same
 * dimming predicate; jump, create-from-query and Ctrl/Cmd+K keep their existing
 * behaviour. Query and filter state is kept per canvas by the host for this app
 * session only (no durable persistence).
 */
import { t } from "../../i18n.mjs";
import { requestEditReply } from "../../socket.mjs";
import { clientSessionId } from "../../edit-session.mjs";
import { notesStore } from "../../store/notes-store.mjs";
import { privateStore } from "../../store/private-store.mjs";
import {
  noteMatchesFilters, noteMatchesQuery, noteSearchLabel,
  noteSecondaryExcerpt
} from "../note-search.mjs";
import { createSharedNoteFromQuery } from "./creation.mjs";

const RESULT_LIMIT = 8;

export function renderSearchBox({
  privateView, query, authors = [], filterAuthors = new Set(), layoutFilter = null
}) {
  const label = t("JN.TopBar.Find");
  const escape = value => foundry.utils.escapeHTML(String(value ?? ""));
  const chips = values => values.join("");
  const authorChips = privateView ? "" : chips((authors ?? []).map(([id, user]) => {
    const pressed = filterAuthors.has(id) ? "true" : "false";
    return `<button type="button" class="jn-find-chip" data-find-chip="author:${escape(id)}"
      data-kind="author" data-value="${escape(id)}" aria-pressed="${pressed}">
      <span class="jn-find-author-dot" style="background:${escape(user.color ?? "transparent")}"></span>
      <span>${escape(user.name)}</span></button>`;
  }));
  const layoutChips = chips([["", "JN.Filter.All"], ["plain", "JN.Layout.Plain"], ["profile", "JN.Layout.Profile"]]
    .map(([id, key]) => `<button type="button" class="jn-find-chip" data-find-chip="layout:${escape(id)}"
      data-kind="layout" data-value="${escape(id)}"
      aria-pressed="${(layoutFilter ?? "") === id}">${t(key)}</button>`));
  return `<div class="journalinator-search-wrap">
    <input type="text" inputmode="search" autocomplete="off" class="journalinator-search"
      aria-label="${label}" placeholder="${t("JN.Find.Placeholder")}"
      value="${foundry.utils.escapeHTML(query)}">
    <div class="jn-find-section jn-find-authors-section"${privateView ? " hidden" : ""}>
      <div class="jn-find-label">${t("JN.Find.Authors")}</div>
      <div class="jn-find-chips jn-find-authors" role="group" aria-label="${t("JN.Find.Authors")}">${authorChips}</div>
    </div>
    <div class="jn-find-section">
      <div class="jn-find-label">${t("JN.Find.Layouts")}</div>
      <div class="jn-find-chips jn-find-layouts" role="group" aria-label="${t("JN.Find.Layouts")}">${layoutChips}</div>
    </div>
    <div class="jn-find-section">
      <div class="jn-find-label">${t("JN.Find.Notes")}</div>
      <div class="jn-switcher" role="listbox" aria-label="${t("JN.Find.Notes")}"></div>
    </div>
    <div class="jn-find-footer">
      <span class="jn-find-count"></span>
      <button type="button" class="jn-find-clear" hidden>${t("JN.Find.ClearAll")}</button>
    </div>
  </div>`;
}

export function createSearchController(host) {
  let pendingCreate = null;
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

  /** Existing ranking: query matches keep board order; the empty query shows recent first. */
  function switcherList(allNotes) {
    const q = host._query.trim().toLowerCase();
    const matching = allNotes.filter(n => matchesQuery(n, q) && matchesFilters(n));
    if (!q) return matching.slice().sort((a, b) => (b.system.updatedAt ?? 0) - (a.system.updatedAt ?? 0));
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
   * The board pill reports notes hidden by the combined query/filter predicate.
   * There is one predicate and one count, so a note can never be counted twice.
   */
  function updateFilterIndicator(root = host.element) {
    const indicator = root?.querySelector?.(".jn-filter-indicator");
    const trigger = root?.querySelector?.(".jn-find-trigger");
    const dot = trigger?.querySelector?.(".jn-rail-dot");
    const active = !!host._query.trim() || host._layoutFilter !== null
      || (host._currentView() !== "private" && host._filterAuthors.size > 0);
    if (dot) dot.hidden = !active;
    if (!indicator) return;
    if (!active) {
      indicator.hidden = true;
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
    const text = indicator.querySelector(".jn-filter-pill-text") ?? indicator;
    text.textContent = hidden > 0
      ? t("JN.Filter.HiddenCount", { count: hidden })
      : t("JN.Filter.Active");
    indicator.title = t("JN.Filter.IndicatorHint");
    root?.querySelector?.(".journalinator-find")?.classList.toggle("has-filter", active);
    root?.querySelector?.(".journalinator-find")?.classList.toggle("on",
      root.querySelector(".journalinator-find")?.open === true);
  }

  function currentAuthors(allNotes) {
    if (host._currentView() === "private") return [];
    return [...new Map(allNotes.map(n => [n.system.authorId, game.users.get(n.system.authorId)])).entries()]
      .filter(([, user]) => user)
      .map(([id, user]) => ({ id, name: user.name, color: user.color }));
  }

  function renderFindPanel(root, allNotes) {
    const panel = root.querySelector(".journalinator-search-wrap");
    if (!panel) return;
    const active = panel.ownerDocument.activeElement;
    const focusKey = active?.closest?.("[data-find-chip]")?.dataset.findChip ?? null;
    const authorsSection = panel.querySelector(".jn-find-authors-section");
    const authorHost = panel.querySelector(".jn-find-authors");
    const layoutHost = panel.querySelector(".jn-find-layouts");
    const privateView = host._currentView() === "private";
    if (authorsSection) authorsSection.hidden = privateView;
    if (authorHost) {
      authorHost.replaceChildren();
      for (const author of currentAuthors(allNotes)) {
        const chip = panel.ownerDocument.createElement("button");
        chip.type = "button";
        chip.className = "jn-find-chip";
        chip.dataset.findChip = `author:${author.id}`;
        chip.dataset.kind = "author";
        chip.dataset.value = author.id;
        chip.setAttribute("aria-pressed", String(host._filterAuthors.has(author.id)));
        const dot = panel.ownerDocument.createElement("span");
        dot.className = "jn-find-author-dot";
        dot.style.background = author.color ?? "transparent";
        const name = panel.ownerDocument.createElement("span");
        name.textContent = author.name;
        chip.append(dot, name);
        authorHost.append(chip);
      }
    }
    if (layoutHost) {
      layoutHost.replaceChildren();
      for (const [id, labelKey] of [["", "JN.Filter.All"], ["plain", "JN.Layout.Plain"], ["profile", "JN.Layout.Profile"]]) {
        const chip = panel.ownerDocument.createElement("button");
        chip.type = "button";
        chip.className = "jn-find-chip";
        chip.dataset.findChip = `layout:${id}`;
        chip.dataset.kind = "layout";
        chip.dataset.value = id;
        chip.setAttribute("aria-pressed", String((host._layoutFilter ?? "") === id));
        chip.textContent = t(labelKey);
        layoutHost.append(chip);
      }
    }
    const footer = panel.querySelector(".jn-find-count");
    const q = host._query.trim().toLowerCase();
    const matching = allNotes.filter(note => matchesQuery(note, q) && matchesFilters(note)).length;
    if (footer) footer.textContent = t("JN.Find.Shown", { visible: matching, total: allNotes.length });
    panel.querySelector(".jn-find-clear")?.toggleAttribute("hidden",
      !(host._query.trim() || host._layoutFilter !== null
        || (!privateView && host._filterAuthors.size)));
    if (focusKey) {
      [...panel.querySelectorAll("[data-find-chip]")]
        .find(element => element.dataset.findChip === focusKey)?.focus?.({ preventScroll: true });
    }
  }

  function renderSwitcher(root, allNotes) {
    const q = host._query.trim();
    const list = switcherList(allNotes).slice(0, RESULT_LIMIT);
    const totalMatches = switcherList(allNotes).length;
    const offerCreate = host._creation.canQuickCreate();
    const count = list.length + (offerCreate ? 1 : 0);
    host._switcherHighlight = Math.max(0, Math.min(host._switcherHighlight, Math.max(0, count - 1)));
    const escape = foundry.utils.escapeHTML;
    const dateText = value => Number.isFinite(value) && value > 0
      ? new Date(value).toLocaleDateString(game.i18n?.lang || undefined)
      : "";

    const el = root.querySelector(".jn-switcher");
    if (!el) return;
    el.innerHTML = list.map((n, i) => {
      const label = noteSearchLabel(n);
      const excerpt = noteSecondaryExcerpt(n);
      const author = game.users.get(n.system.authorId)?.name ?? "";
      const date = dateText(n.system.updatedAt || n.system.createdAt);
      const meta = [excerpt, author, date].filter(Boolean).join(" · ");
      return `
        <button type="button" class="jn-switcher-item${i === host._switcherHighlight ? " hi" : ""}"
          role="option" aria-selected="${i === host._switcherHighlight}" data-id="${escape(n._id)}">
          <span class="jn-dot" style="background:${escape(game.users.get(n.system.authorId)?.color ?? "#8d8d97")}"></span>
          <span class="jn-switcher-copy"><b>${escape(label)}</b>
          ${meta ? `<small>${escape(meta)}</small>` : ""}</span>
        </button>`;
    }).join("") + (totalMatches > list.length
      ? `<div class="jn-switcher-more">${t("JN.Find.More", { count: totalMatches - list.length })}</div>`
      : "") + (offerCreate
      ? `<button type="button" class="jn-switcher-item jn-switcher-create${list.length === host._switcherHighlight ? " hi" : ""}"
          role="option" aria-selected="${list.length === host._switcherHighlight}" data-create="1">
          <i class="fa-solid fa-plus" aria-hidden="true"></i>
          <span>${q ? t("JN.Switcher.Create", { title: escape(q) }) : t("JN.Switcher.CreateBlank")}</span>
        </button>`
      : "");
    if (!list.length && !offerCreate) {
      el.innerHTML = `<div class="jn-find-empty">${t("JN.Find.NoResults")}</div>`;
    }
    el.style.display = "block";
    renderFindPanel(root, allNotes);

    el.querySelectorAll(".jn-switcher-item").forEach(item => {
      item.addEventListener("click", ev => {
        ev.preventDefault();
        if (item.dataset.create) void createFromSwitcher(q);
        else selectFromSwitcher(item.dataset.id);
      });
    });
  }

  function selectFromSwitcher(noteId) {
    host._query = "";
    host._saveFindState?.();
    const search = host.element.querySelector(".journalinator-search");
    if (search) search.value = "";
    closeFind({ restoreFocus: false });
    if (host._currentView() === "private") host._privateWorkspace().focusNote(noteId);
    else host._sharedCanvas().focusNote(noteId);
    filterCanvasForSearch();
  }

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
      closeFind({ restoreFocus: false });
      return;
    }
    if (!host._sharedWritable()) {
      if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
      else host._warnIncompatible();
      return;
    }
    const position = pendingCreate?.position ?? host._sharedCanvas().newCardPosition();
    pendingCreate ??= { query, id: foundry.utils.randomID(), position };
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
    closeFind({ restoreFocus: false });
    filterCanvasForSearch();
  }

  /** Clears the active canvas query and filters. Results stay dimmed only while a filter exists. */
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
    const search = host.element.querySelector(".journalinator-search");
    if (search) search.value = "";
    closeFind({ restoreFocus: false });
    filterCanvasForSearch();
  }

  function findDetails(root = host.element) {
    return root?.querySelector?.(".journalinator-find") ?? null;
  }

  function openFindPanel({ restoreFocus = false } = {}) {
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

  function closeFind({ restoreFocus = true } = {}) {
    const root = host.element;
    const details = findDetails(root);
    if (!details) return false;
    const wasOpen = details.open;
    details.open = false;
    details.querySelector(":scope > summary")?.setAttribute("aria-expanded", "false");
    host._switcherOpen = false;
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
    const offerCreate = host._creation.canQuickCreate();
    const count = list.length + (offerCreate ? 1 : 0);

    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeFind({ restoreFocus: true });
      return;
    }
    if (!host._switcherOpen) return;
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

    const panel = root.querySelector(".journalinator-search-wrap");
    panel?.addEventListener("click", ev => {
      const chip = ev.target?.closest?.("[data-find-chip]");
      if (chip) {
        ev.preventDefault();
        if (chip.dataset.kind === "layout") {
          host._layoutFilter = chip.dataset.value || null;
        } else if (chip.dataset.kind === "author") {
          if (host._filterAuthors.has(chip.dataset.value)) host._filterAuthors.delete(chip.dataset.value);
          else host._filterAuthors.add(chip.dataset.value);
        }
        host._saveFindState?.();
        renderSwitcher(root, activeNotes());
        filterCanvasForSearch();
        updateFilterIndicator(root);
        return;
      }
      if (ev.target?.closest?.(".jn-find-clear")) {
        ev.preventDefault();
        clearAll();
      }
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
