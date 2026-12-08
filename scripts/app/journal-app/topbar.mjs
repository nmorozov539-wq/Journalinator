/**
 * Journal app toolbar/topbar markup and toolbar behavior.
 *
 * The pure renderers (`renderToolbar`, `renderUserBadge`, `renderViewSwitch`) reproduce the
 * existing DOM byte-for-byte; `createTopbarController` owns the toolbar listeners that were
 * previously in JournalApp._onRender. The controller works through the host's documented
 * internal seams (`_currentView`, `_sharedCanvas`, `_privateWorkspace`, `_creation`,
 * `_openTrash`, `_syncSelectionControls`) and the underscore-prefixed toolbar state, so it never
 * touches another module's private class fields.
 */
import { t } from "../../i18n.mjs";
import { primaryLabel } from "../actions/keybindings.mjs";
import { privateStore } from "../../store/private-store.mjs";
import { BOARD_BACKGROUND_IDS } from "../../styles/themes.mjs";
import { openPrivateAdmin } from "../private-admin.mjs";
import { mountLinkPenPanel } from "../link-pen-panel.mjs";
import { visualStylePicker, canvasColorPicker, bindVisualStylePicker, readVisualStyle } from "../visual-style.mjs";

/** Foundry's tooltip manager is instant and themed; fall back to the native title if it is missing. */
export function tooltipAttrs(label) {
  const text = foundry.utils.escapeHTML(label.replace(/^\+\s*/, ""));
  return `${game.tooltip ? `data-tooltip="${text}" data-tooltip-direction="RIGHT"` : `title="${text}"`} aria-label="${text}"`;
}

function toolbarButton(className, icon, label, disabled = false, badge = null, pressed = false, tool = "") {
  const count = Number.isFinite(badge) && badge > 0
    ? `<span class="jn-toolbar-badge" aria-hidden="true">${badge}</span>` : "";
  const glyph = railIcon(icon === "laser-pointer" ? "fa-crosshairs" : icon);
  return `<button type="button" class="jn-toolbar-icon jn-rail-button ${className}${pressed ? " on" : ""}"${disabled ? " disabled" : ""}
    ${tool ? `data-tool="${tool}"` : ""}
    ${pressed ? 'aria-pressed="true"' : 'aria-pressed="false"'} ${tooltipAttrs(label)}>
    ${glyph}${count}</button>`;
}

function railIcon(icon) {
  // Use the reference silhouettes where a font glyph changes their meaning.
  const paths = {
    "fa-bezier-curve": '<circle cx="5" cy="18" r="2"/><circle cx="19" cy="6" r="2"/><path d="M7 18c7 0 3-12 10-12"/>',
    "fa-circle-half-stroke": '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/>'
  };
  if (paths[icon]) return `<svg class="jn-rail-glyph ${icon}" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
    aria-hidden="true">${paths[icon]}</svg>`;
  return `<i class="fa-regular ${icon}" aria-hidden="true"></i>`;
}

function railSplit({ className, mainClass, menuClass, icon, mainLabel, menuLabel, disabled = false,
  pressed = false }) {
  return `<span class="jn-split-tool jn-rail-split ${className}">
    <button type="button" class="jn-toolbar-icon jn-split-main ${mainClass}"${disabled ? " disabled" : ""}
      aria-pressed="${pressed ? "true" : "false"}" ${tooltipAttrs(mainLabel)}>
      ${railIcon(icon)}</button>
    <button type="button" class="jn-toolbar-icon jn-split-more ${menuClass}"${disabled ? " disabled" : ""}
      aria-haspopup="dialog" aria-expanded="false" ${tooltipAttrs(menuLabel)}>
      <i class="fa-solid fa-chevron-down" aria-hidden="true"></i></button>
  </span>`;
}

/** Stored-layout filters only: All is represented by `null`. */
const NOTE_LAYOUT_FILTERS = Object.freeze([
  ["plain", "JN.Layout.Plain"],
  ["profile", "JN.Layout.Profile"]
]);

/** The rail's Link style flyout. Selection-only: it never arms the drawing tool. */
function penMenuMarkup(className, disabled = false) {
  const label = t("JN.Pen.Menu");
  return `<details class="jn-toolbar-dropdown jn-rail-popover jn-pen-menu ${className}">
    <summary class="jn-toolbar-icon jn-rail-button" data-tool="link" aria-expanded="false"
      ${tooltipAttrs(label)}${disabled ? " inert" : ""}>
      ${railIcon("fa-bezier-curve")}</summary>
    <div class="jn-toolbar-panel jn-pen-panel jn-rail-popover-panel">
      <div class="jn-pen-body"></div>
    </div>
  </details>`;
}

/** Fills the picker on open; selecting a style changes only the viewer's future link pen. */
function bindPenMenu(root, className, { resolveAppearance } = {}) {
  const details = root.querySelector(`.${className}`);
  if (!details) return;
  const body = details.querySelector(".jn-pen-body");
  const draw = () => {
    if (body.jnPenPanel) {
      body.jnPenPanel.render();
      return;
    }
    body.jnPenPanel = mountLinkPenPanel({ panel: body, t, resolveAppearance });
  };
  details.addEventListener("toggle", () => { if (details.open) draw(); });
  draw();
}

export function renderUserBadge() {
  return "";
}

export function renderViewSwitch({ privateView, viewMenuOpen }) {
  // Rename depends on an existing owned workspace, never a transient page read.
  let ownedPrivatePage = null;
  try { ownedPrivatePage = privateStore.findActive(game.user.id); } catch { ownedPrivatePage = null; }
  const viewLabel = privateView ? t("JN.Private.PrivatePill") : t("JN.Private.MainPill");
  const privateViewAction = ownedPrivatePage
    ? `<button type="button" class="jn-view-rename" title="${t("JN.Private.RenameWorkspace")}"
        aria-label="${t("JN.Private.RenameWorkspace")}"><i class="fa-solid fa-pen" aria-hidden="true"></i></button>`
    : `<button type="button" class="jn-view-create" title="${t("JN.Private.CreateShort")}"
        aria-label="${t("JN.Private.CreateShort")}"><i class="fa-solid fa-plus" aria-hidden="true"></i></button>`;
  return `<details class="jn-view-menu jn-toolbar-dropdown${privateView ? " priv" : ""}" aria-label="${t("JN.Private.ViewSwitch")}"${viewMenuOpen ? " open" : ""}>
        <summary class="jn-view-switch jn-rail-canvas" ${tooltipAttrs(t("JN.Private.ViewSwitch"))}>
          <i class="fa-regular ${privateView ? "fa-lock" : "fa-users"} jn-view-glyph" aria-hidden="true"></i>
          <span class="jn-view-label">${viewLabel}</span>
          <i class="fa-solid fa-chevron-down" aria-hidden="true"></i></summary>
        <div class="jn-view-panel">
          <button type="button" class="jn-view-option${privateView ? "" : " on"}" data-view="shared">${t("JN.Private.MainCanvas")}</button>
          <div class="jn-view-private-row">
            <button type="button" class="jn-view-option${privateView ? " on" : ""}" data-view="private">${t("JN.Private.PrivateCanvas")}</button>
            ${privateViewAction}
          </div>
        </div>
      </details>`;
}

/**
 * Renders the `jn-toolbar-tools` contents for the current board. `context` is
 * JournalApp._prepareContext()'s result; the remaining options are the viewer's toolbar state.
 */
export function renderToolbar({
  context,
  privateView,
  offline,
  incomingCount,
  creationName,
  creationSelectionId = "",
  filterAuthors,
  layoutFilter,
  selectionMode,
  excludeMainPins,
  sharedPinActive,
  privatePinActive,
  searchPanel = "",
  query = ""
}) {
  const escape = foundry.utils.escapeHTML;
  const privatePage = context.privatePage;
  const trashLabel = t("JN.TopBar.Trash");
  // Board background picker. A saved choice that is not offered (an old theme id) is shown as
  // the original cork, because that is what it renders with.
  const backgroundLabel = t("JN.CanvasColor.Title");
  const activeBackground = context.themeList.some(item => item.id === context.themeChoice)
    ? context.themeChoice : "stylized";
  const legacyThemePicker = `<details class="jn-toolbar-dropdown jn-rail-popover journalinator-theme" aria-label="${escape(backgroundLabel)}">
    <summary class="jn-toolbar-icon jn-rail-button" data-tool="appearance" aria-expanded="false" ${tooltipAttrs(backgroundLabel)}>
      ${railIcon("fa-palette")}</summary>
    <div class="jn-toolbar-panel jn-rail-popover-panel">
      ${context.themeList.map(item => `<button type="button" class="jn-theme-option${activeBackground === item.id ? " on" : ""}"
        data-theme-id="${escape(item.id)}" aria-pressed="${activeBackground === item.id}">${escape(item.label)}</button>`).join("")}
    </div>
  </details>`;
  const appearanceLabel = t("JN.Appearance.Title");
  const appearancePicker = `<details class="jn-toolbar-dropdown jn-rail-popover journalinator-appearance" aria-label="${escape(appearanceLabel)}">
    <summary class="jn-toolbar-icon jn-rail-button" data-tool="appearance" aria-expanded="false" ${tooltipAttrs(appearanceLabel)}>
      ${railIcon("fa-circle-half-stroke")}</summary>
    <div class="jn-toolbar-panel jn-ap-host jn-rail-popover-panel"></div>
  </details>`;
  const railPicker = markup => markup
    .replace('class="jn-toolbar-dropdown ', 'class="jn-toolbar-dropdown jn-rail-popover ')
    .replace('class="jn-toolbar-icon"', 'class="jn-toolbar-icon jn-rail-button"')
    .replace('class="jn-toolbar-panel ', 'class="jn-toolbar-panel jn-rail-popover-panel ');
  const themePicker = readVisualStyle() === 'standard'
    ? railPicker(canvasColorPicker({t,escape,tooltipAttrs}))
    : legacyThemePicker;
  const stylePicker = railPicker(visualStylePicker({ t, escape, tooltipAttrs }));
  const pinButton = ({ isPrivate, disabled, active }) => {
    const mainClass = isPrivate ? "journalinator-private-add-pin" : "journalinator-add-pin";
    const menuClass = isPrivate ? "journalinator-private-add-pin-menu" : "journalinator-add-pin-menu";
    const mainLabel = `${t("JN.Pin.Tool")} · ${t("JN.Pin.OptionsHint")}`;
    const menuLabel = t("JN.Pin.Appearance");
    return railSplit({
      className: "jn-pin-split", mainClass, menuClass, icon: "fa-thumbtack",
      mainLabel, menuLabel, disabled, pressed: active
    });
  };
  const noteButton = ({ isPrivate, disabled }) => {
    const mainClass = isPrivate ? "journalinator-private-new" : "journalinator-new";
    const menuClass = isPrivate ? "journalinator-private-new-menu" : "journalinator-new-menu";
    const mainLabel = creationName
      ? `${t("JN.Creation.NewNoteButton")} · ${creationName}`
      : t("JN.Creation.NewNoteButton");
    const menuLabel = t("JN.Creation.ChooseType");
    return railSplit({
      className: "jn-note-split", mainClass, menuClass, icon: "fa-note-sticky",
      mainLabel, menuLabel, disabled, pressed: false
    });
  };
  const selectionModeMarkup = ({ isPrivate }) => {
    const pins = selectionMode === "pins";
    const group = t("JN.Selection.ModeGroup");
    return `<details class="jn-toolbar-dropdown jn-rail-popover journalinator-selection-mode${pins ? " on" : ""}"
      aria-label="${escape(t("JN.Selection.Mode"))}">
      <summary class="jn-toolbar-icon jn-rail-button" data-tool="select" aria-expanded="false"
        ${tooltipAttrs(t("JN.Selection.Mode"))}>${railIcon("fa-arrow-pointer")}</summary>
      <div class="jn-toolbar-panel jn-rail-popover-panel jn-selection-mode-panel" role="group" aria-label="${escape(group)}">
        <div class="jn-menu-heading">${escape(t("JN.Selection.Mode"))}</div>
        <label class="jn-menu-option${selectionMode === "all" ? " is-selected" : ""}"><input type="radio"
          name="jn-selection-mode-${isPrivate ? "private" : "shared"}" value="all"
          data-selection-mode="all"${selectionMode === "all" ? " checked" : ""}><span>${escape(t("JN.Selection.ModeAll"))}</span></label>
        <label class="jn-menu-option${selectionMode === "notes" ? " is-selected" : ""}"><input type="radio"
          name="jn-selection-mode-${isPrivate ? "private" : "shared"}" value="notes"
          data-selection-mode="notes"${selectionMode === "notes" ? " checked" : ""}><span>${escape(t("JN.Selection.ModeNotes"))}</span></label>
        <label class="jn-menu-option${pins ? " is-selected" : ""}"><input type="radio"
          name="jn-selection-mode-${isPrivate ? "private" : "shared"}" value="pins"
          data-selection-mode="pins"${pins ? " checked" : ""}><span>${escape(t("JN.Selection.ModePins"))}</span></label>
        <label class="jn-menu-option${selectionMode === "links" ? " is-selected" : ""}"><input type="radio"
          name="jn-selection-mode-${isPrivate ? "private" : "shared"}" value="links"
          data-selection-mode="links"${selectionMode === "links" ? " checked" : ""}><span>${escape(t("JN.Selection.ModeLinks"))}</span></label>
        <label class="jn-menu-option jn-selection-exclude"${pins ? "" : " hidden"}>
          <input type="checkbox" data-selection-exclude-main${excludeMainPins ? " checked" : ""}
            ${pins ? "" : " disabled"}><span>${escape(t("JN.Selection.ExcludeMainPins"))}</span></label>
      </div>
    </details>`;
  };
  const primary = primaryLabel();
  const filtersActive = Boolean(query?.trim() || filterAuthors.size || layoutFilter);
  const findMarkup = `<details class="jn-toolbar-dropdown jn-rail-popover journalinator-find journalinator-filters${filtersActive ? " has-filter" : ""}"
      aria-label="${escape(t("JN.TopBar.Find"))}">
    <summary class="jn-toolbar-icon jn-rail-button jn-find-trigger jn-search-trigger" data-tool="find" aria-expanded="false"
      ${tooltipAttrs(`${t("JN.TopBar.Find")} · ${primary}+K`)}>
      ${railIcon("fa-magnifying-glass")}
      <span class="jn-rail-dot" aria-hidden="true"${filtersActive ? "" : " hidden"}></span>
    </summary>
    ${searchPanel}
  </details>`;
  const fitLabel = privateView ? t("JN.TopBar.FitAll") : t("JN.TopBar.FitAll");
  const incomingLabel = incomingCount
    ? t("JN.Transfer.InboxCount", { count: incomingCount }) : t("JN.Transfer.Inbox");
  const inboxButton = `<button type="button" class="jn-toolbar-icon jn-rail-button journalinator-private-inbox${offline ? " disabled" : ""}"
    aria-expanded="false"${offline ? " disabled" : ""} ${tooltipAttrs(incomingLabel)}>
    ${railIcon("fa-inbox")}
    ${incomingCount ? `<span class="jn-transfer-badge" aria-hidden="true">${incomingCount}</span>` : ""}
  </button>`;
  const adminButton = context.canManagePrivate
    ? `<button type="button" class="jn-toolbar-icon jn-rail-button journalinator-private-admin"
        ${tooltipAttrs(t("JN.Private.AdminTitle"))}>${railIcon("fa-user-shield")}</button>`
    : "";
  const createGroup = privateView && !privatePage
    ? ""
    : `<div class="jn-toolbar-group jn-rail-group">
        ${noteButton({ isPrivate: privateView, disabled: privateView ? false : offline })}
        ${toolbarButton("journalinator-note-types", "fa-layer-group", t("JN.Creation.ChooseType"), privateView ? false : offline)}
        ${pinButton({ isPrivate: privateView, disabled: privateView ? false : offline, active: privateView ? privatePinActive : sharedPinActive })}
        ${penMenuMarkup(privateView ? "journalinator-private-pen-menu" : "journalinator-pen-menu", privateView ? false : offline)}
        ${toolbarButton("journalinator-sub-board", "fa-object-group", t("JN.Board.Tool"), privateView ? !privatePage : offline, null, false, "sub")}
      </div>`;
  const viewGroup = `<div class="jn-toolbar-group jn-rail-group">
      ${findMarkup}
      ${privateView
        ? (privatePage ? toolbarButton("journalinator-private-fit", "fa-expand", fitLabel) : "")
        : toolbarButton("journalinator-fit", "fa-expand", fitLabel)}
    </div>`;
  const bottomGroup = `<div class="jn-rail-bottom">
      ${privateView && privatePage ? inboxButton : ""}
      ${adminButton}
      ${context.appearanceAvailable ? appearancePicker : ""}
      ${themePicker}
      ${stylePicker}
      ${privateView
        ? (privatePage ? toolbarButton("journalinator-trash", "fa-trash", trashLabel) : "")
        : toolbarButton("journalinator-trash", "fa-trash", trashLabel)}
    </div>`;
  return `
    <div class="jn-rail-top">
      ${selectionModeMarkup({ isPrivate: privateView })}
    </div>
    <div class="jn-rail-groups">
      ${createGroup}
      <hr class="jn-rail-separator">
      <div class="jn-toolbar-group jn-rail-group">
        ${toolbarButton("journalinator-laser", "laser-pointer", t("JN.TopBar.Laser"), false, null, false, "laser")}
      </div>
      <hr class="jn-rail-separator">
      ${viewGroup}
    </div>
    ${bottomGroup}`;
}

export function createTopbarController(host) {
  const boardToolBindings = new WeakSet();
  const noteToolBindings = new WeakSet();
  const pinToolBindings = new WeakSet();
  function prepareTool(canvas, tool) {
    if (!canvas) return;
    if (tool !== 'laser') host._laser?.deactivate?.();
    if (tool !== 'note') canvas.cancelNotePlacement?.();
    if (tool !== 'pin') canvas.deactivatePinTool?.();
    if (tool !== 'board') canvas.visualBoards?.deactivate();
    canvas.cancelLinkTool?.();
    canvas.input?.cancelPinInteraction();
    canvas.closePinPopover?.();
    syncRailState();
  }
  function bindShellControls(root) {
    bindVisualStylePicker(root,{onStyleChange:()=>host.render()});
    root.querySelector('.journalinator-note-types')?.addEventListener('click', event => {
      event.preventDefault(); event.stopPropagation();
      const canvas = host._currentView() === 'private' ? host._privateWorkspace()?.canvas : host._sharedCanvas();
      prepareTool(canvas, 'selection');
      host._creation.closeActiveMenu();
      host._creation.openSelectionMenu(event.currentTarget);
    });
    bindToolrailFlyouts(root);
    bindFindClear(root);
    bindPlacementChip(root);
    root.querySelector(".jn-toolbar-fold")?.addEventListener("click", () => {
      host._toolbarCollapsed = !host._toolbarCollapsed;
      const bar = root.querySelector(".journalinator-topbar");
      bar?.classList.toggle("is-collapsed", host._toolbarCollapsed);
      const button = root.querySelector(".jn-toolbar-fold");
      button?.setAttribute("aria-expanded", String(!host._toolbarCollapsed));
      button?.setAttribute("aria-label", t(host._toolbarCollapsed ? "JN.TopBar.Expand" : "JN.TopBar.Collapse"));
      button?.setAttribute("title", t(host._toolbarCollapsed ? "JN.TopBar.Expand" : "JN.TopBar.Collapse"));
      const icon = button?.querySelector("i");
      if (icon) icon.className = `fa-solid fa-chevron-${host._toolbarCollapsed ? "down" : "up"}`;
    });
    root.querySelector(".jn-canvas-undo")?.addEventListener("click", () => host._undo.undoLatest());
    root.querySelector(".jn-canvas-redo")?.addEventListener("click", () => host._undo.redoLatest());
    root.querySelector(".journalinator-toolrail")?.addEventListener("click", () => {
      const view = root.ownerDocument?.defaultView;
      if (view?.queueMicrotask) view.queueMicrotask(syncRailState);
      else setTimeout(syncRailState, 0);
    });
    syncRailState();
  }

  function bindFindClear(root) {
    root.querySelector(".jn-filter-pill-clear")?.addEventListener("click", () => {
      host._search?.clearAll?.();
    });
  }

  function bindPlacementChip(root) {
    root.querySelector(".jn-placement-chip-cancel")?.addEventListener("click", () => {
      const canvas = host._currentView() === "private"
        ? host._privateWorkspace()?.canvas : host._sharedCanvas();
      canvas?.cancelNotePlacement?.();
      host._creation?.cancelShortcutPlacement?.();
      syncRailState();
    });
  }

  // Flyouts use viewport coordinates so the scrolling rail never clips their contents.
  function bindToolrailFlyouts(root) {
    const rail = root.querySelector('.journalinator-toolrail');
    if (!rail) return;
    const view = rail.ownerDocument.defaultView;
    const place = (panel, anchor) => {
      if (!panel || !anchor) return;
      const bounds = anchor.getBoundingClientRect();
      const railBounds = rail.getBoundingClientRect();
      const appBounds = (root.querySelector('.journalinator-root') ?? root).getBoundingClientRect?.() ?? {};
      const appWidth = Number(appBounds.width) || 0;
      const appHeight = Number(appBounds.height) || 0;
      const appLeft = appWidth > 0 ? Number(appBounds.left) || 0 : 0;
      const appTop = appHeight > 0 ? Number(appBounds.top) || 0 : 0;
      const vw = appWidth > 0 ? appWidth : (view.innerWidth || 1200);
      const vh = appHeight > 0 ? appHeight : (view.innerHeight || 750);
      panel.style.position = 'fixed';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      panel.style.left = '0px';
      panel.style.top = '0px';
      // Measure the containing transform before applying viewport constraints.
      // Both limits and offsets must be converted to local CSS pixels.
      const initial = panel.getBoundingClientRect();
      const sx = panel.offsetWidth > 0 && initial.width > 0 ? initial.width/panel.offsetWidth : 1;
      const sy = panel.offsetHeight > 0 && initial.height > 0 ? initial.height/panel.offsetHeight : 1;
      panel.style.maxWidth = `${Math.max(0, appWidth > 0
        ? appBounds.right - railBounds.right - 16 : vw - railBounds.right - 16)/sx}px`;
      panel.style.maxHeight = `${Math.max(0,vh-16)/sy}px`;
      const rect = panel.getBoundingClientRect();
      const left = Math.max(appLeft+8,Math.min(railBounds.right+8,
        appLeft+vw-(rect.width||300)-8));
      const top = Math.max(appTop+8,Math.min(bounds.top,
        appTop+vh-(rect.height||320)-8));
      panel.style.left = `${(left-rect.left)/sx}px`;
      panel.style.top = `${(top-rect.top)/sy}px`;
    };
    const sync = () => {
      rail.querySelectorAll('details[open]').forEach(details => {
        const summary = details.querySelector(':scope > summary');
        place(details.querySelector(':scope > .jn-toolbar-panel, :scope > .jn-view-panel, :scope > .journalinator-search-wrap'), details);
        summary?.setAttribute('aria-expanded', 'true');
      });
      rail.querySelectorAll('details:not([open]) > summary').forEach(summary => {
        summary.setAttribute('aria-expanded', 'false');
      });
    };
    const schedule = () => { sync(); view.requestAnimationFrame?.(sync); };
    rail.querySelectorAll('details').forEach(details=>details.addEventListener('toggle',() => {
      if (details.open && details.classList.contains('journalinator-find')) {
        details.querySelector('.journalinator-search')?.focus?.({ preventScroll: true });
      }
      schedule();
    }));
    rail.querySelectorAll('details > summary').forEach(summary => {
      summary.addEventListener('click', event => {
        event.preventDefault();
        const details = summary.parentElement;
        const open = !details.open;
        details.open = open;
        summary.setAttribute('aria-expanded', String(open));
        if (open && details.classList.contains('journalinator-find')) {
          details.querySelector('.journalinator-search')?.focus?.({ preventScroll: true });
        }
        schedule();
        syncRailState();
      });
    });
    rail.addEventListener('scroll',sync);
    rail.querySelector('.jn-rail-groups')?.addEventListener('scroll',sync);
    rail.addEventListener('focusin',schedule);
    // Outside pointer-down dismisses a flyout without moving focus itself.
    const outside = event => {
      const open = [...rail.querySelectorAll('details[open]')];
      if (!open.length) return;
      if (open.some(details => details.contains(event.target))) return;
      for (const details of open) {
        details.open = false;
        details.querySelector(':scope > summary')?.setAttribute('aria-expanded', 'false');
      }
      syncRailState();
    };
    const onKeyDown = event => {
      if (event.key !== 'Escape') return;
      const details = event.target?.closest?.('.journalinator-toolrail details[open]');
      if (!details) return;
      event.preventDefault();
      event.stopPropagation();
      details.open = false;
      details.querySelector(':scope > summary')?.setAttribute('aria-expanded', 'false');
      details.querySelector(':scope > summary')?.focus?.({ preventScroll: true });
      syncRailState();
    };
    const doc = rail.ownerDocument;
    doc.addEventListener('pointerdown', outside, true);
    doc.addEventListener('keydown', onKeyDown, true);
    host._toolrailDocCleanup?.();
    host._toolrailDocCleanup = () => {
      doc.removeEventListener('pointerdown', outside, true);
      doc.removeEventListener('keydown', onKeyDown, true);
    };
    // Lifecycle-owned observers follow the retained app window and disconnect on replacement/close.
    host._toolrailResizeObserver?.disconnect();
    if (typeof ResizeObserver === 'function') {
      host._toolrailResizeObserver = new ResizeObserver(sync);
      host._toolrailResizeObserver.observe(root);
      // Notices, search results and disclosures can resize an already-open panel.
      // Re-clamp it without requiring another tool click or window resize.
      rail.querySelectorAll('.jn-toolbar-panel, .jn-view-panel, .journalinator-search-wrap')
        .forEach(panel => host._toolrailResizeObserver.observe(panel));
    }
    schedule();
  }

  function syncRailState() {
    const root = host.element;
    if (!root) return;
    const canvas = host._currentView() === "private"
      ? host._privateWorkspace()?.canvas : host._sharedCanvas();
    const laser = host._laser?.isArmed?.() === true;
    const board = canvas?.visualBoards?.armed === true;
    const note = canvas?.notePlacement === true;
    const pin = canvas?.pinTool === true;
    const linkPlacement = Boolean(canvas?.linkPlacement);
    const none = !laser && !board && !note && !pin && !linkPlacement;
    const states = {
      select: none,
      note,
      pin,
      link: linkPlacement,
      sub: board,
      laser,
      find: root.querySelector('.journalinator-find')?.open === true,
      appearance: root.querySelector('.journalinator-appearance, .journalinator-theme')?.open === true
    };
    for (const [tool, active] of Object.entries(states)) {
      const button = root.querySelector(`[data-tool="${tool}"]`);
      if (!button) continue;
      button.classList.toggle('on', active);
      if (button.tagName === 'BUTTON') button.setAttribute('aria-pressed', String(active));
    }
    const select = root.querySelector('[data-tool="select"]');
    select?.classList.toggle('on', none);
    // Placement status chip mirrors the active canvas and current creation choice.
    const chip = root.querySelector('.jn-placement-chip');
    if (chip) {
      const active = note && canvas;
      chip.hidden = !active;
      if (active) {
        chip.querySelector('.jn-placement-chip-text').textContent = t("JN.Creation.Placing", {
          name: host._creation?.selectionName?.() ?? t("JN.Creation.NewNoteButton")
        });
      }
    }
    const find = root.querySelector('.journalinator-find');
    const dot = find?.querySelector('.jn-rail-dot');
    if (dot) dot.hidden = !(host._query?.trim() || host._layoutFilter !== null || host._filterAuthors?.size);
  }

  function bindThemePicker(root) {
    root.querySelectorAll(".journalinator-theme [data-theme-id]").forEach(option => {
      option.addEventListener("click", async () => {
        const id = option.dataset.themeId;
        option.closest("details")?.removeAttribute("open");
        if (!BOARD_BACKGROUND_IDS.includes(id)) return;
        if (game.settings.get("fvtt-journalinator", "boardTheme") === id) return;
        await game.settings.set("fvtt-journalinator", "boardTheme", id);
        host.render();
      });
    });
  }

  function syncBoardTool(active) {
    const canvas = host._currentView() === "private" ? host._privateWorkspace()?.canvas : host._sharedCanvas();
    active = canvas?.visualBoards?.armed === true;
    const button = host.element?.querySelector(".journalinator-sub-board");
    button?.classList.toggle("on", active);
    button?.setAttribute("aria-pressed", String(active));
    syncRailState();
  }
  function bindCreation(root) {
    const boardButton = root.querySelector(".journalinator-sub-board");
    if (boardButton && !boardToolBindings.has(boardButton)) {
      boardToolBindings.add(boardButton);
      boardButton.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        if (boardButton.disabled) return;
        const canvas = host._currentView() === "private" ? host._privateWorkspace()?.canvas : host._sharedCanvas();
        if (!canvas?.visualBoards) {
          ui.notifications?.warn(t("JN.Board.Reload"));
          return;
        }
        prepareTool(canvas, 'board');
        if (host._actions) host._actions.invoke("board.toggle", { source: "toolbar" });
        else canvas.visualBoards.toggle();
        syncBoardTool();
        syncRailState();
      });
    }
    syncBoardTool();
    const bindNoteTool = ({ mainSelector, menuSelector, canvas, ready, begin }) => {
      const main = root.querySelector(mainSelector);
      const menu = root.querySelector(menuSelector);
      if (!main) return;
      const blocked = () => main.disabled || menu?.disabled;
      const syncPressed = () => {
        const active = canvas?.notePlacement === true;
        main.classList.toggle("on", active);
        main.setAttribute("aria-pressed", String(active));
      };
      if (noteToolBindings.has(main)) { syncPressed(); return; }
      noteToolBindings.add(main);
      main.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        if (blocked()) return;
        host._creation.closeActiveMenu?.();
        prepareTool(canvas, 'note');
        ready();
        if (host._actions) host._actions.invoke("note.create", { source: "toolbar" });
        else if (canvas?.notePlacement) canvas.cancelNotePlacement();
        else begin();
        syncPressed();
        syncRailState();
      });
      const openMenu = event => {
        if (event) {
          event.preventDefault();
          event.stopPropagation();
        }
        if (blocked()) return;
        // The owning chevron toggles the picker; it never changes which tool is armed.
        if (host._creation.closeActiveMenu?.()) {
          syncRailState();
          return;
        }
        host._creation.openSelectionMenu(menu ?? main);
        syncRailState();
      };
      main.addEventListener("contextmenu", openMenu);
      menu?.addEventListener("click", openMenu);
      menu?.addEventListener("contextmenu", openMenu);
      syncPressed();
    };

    bindNoteTool({
      mainSelector: ".journalinator-private-new",
      menuSelector: ".journalinator-private-new-menu",
      canvas: host._privateWorkspace()?.canvas,
      ready: () => {
        host._privateWorkspace()?.canvas.deactivatePinTool();
        host._privateWorkspace()?.canvas.cancelLinkTool();
      },
      begin: () => host._creation.beginToolbarPrivatePlacement()
    });
    bindNoteTool({
      mainSelector: ".journalinator-new",
      menuSelector: ".journalinator-new-menu",
      canvas: host._sharedCanvas(),
      ready: () => {
        host._sharedCanvas().deactivatePinTool();
        host._sharedCanvas().cancelLinkTool();
      },
      begin: () => host._creation.beginToolbarPlacement()
    });
    host._creation.updateLabels();
  }

  function bindLabelsAndPins(root) {
    for (const [mainSelector, menuSelector, canvas] of [
      [".journalinator-private-add-pin", ".journalinator-private-add-pin-menu",
        host._privateWorkspace().canvas],
      [".journalinator-add-pin", ".journalinator-add-pin-menu", host._sharedCanvas()]
    ]) {
      const main = root.querySelector(mainSelector);
      const menu = root.querySelector(menuSelector);
      if (!main) continue;
      if (pinToolBindings.has(main)) continue;
      pinToolBindings.add(main);
      main.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        if (main.disabled) return;
        prepareTool(canvas, 'pin');
        canvas.closePinPopover();
        menu?.setAttribute("aria-expanded", "false");
        if (host._actions) host._actions.invoke("pin.toggle", { source: "toolbar" });
        else canvas.togglePinTool();
        syncRailState();
      });
      menu?.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        if (menu.disabled) return;
        if (canvas.pinPopover) {
          canvas.closePinPopover();
          menu.setAttribute("aria-expanded", "false");
          syncRailState();
          return;
        }
        const opened = canvas.openPinDefaults(menu);
        menu.setAttribute("aria-expanded", String(opened === true));
        syncRailState();
      });
    }
  }

  function bindSelectionMode(root) {
    root.querySelector('.journalinator-selection-mode > summary')?.addEventListener('click',()=>{
      const canvas = host._currentView() === 'private' ? host._privateWorkspace()?.canvas : host._sharedCanvas();
      prepareTool(canvas,'selection');
    });
    root.querySelectorAll(".journalinator-selection-mode input").forEach(input => {
      input.addEventListener("change", () => {
        const canvas = host._currentView() === 'private' ? host._privateWorkspace()?.canvas : host._sharedCanvas();
        prepareTool(canvas, 'selection');
        if (input.dataset.selectionMode) {
          host._selectionMode = ["all", "notes", "pins", "links"].includes(input.value) ? input.value : "all";
        } else if (Object.hasOwn(input.dataset, "selectionExcludeMain")) {
          host._excludeMainPins = input.checked;
        }
        syncSelectionModeControls();
        applySelectionModeToCanvases();
      });
    });
  }

  function bindPenMenus(root, { resolvePenPreview } = {}) {
    bindPenMenu(root, "journalinator-pen-menu", { resolveAppearance: resolvePenPreview });
    bindPenMenu(root, "journalinator-private-pen-menu", { resolveAppearance: resolvePenPreview });
  }

  function bindTrash(root) {
    root.querySelector(".journalinator-trash")?.addEventListener("click", () => {
      if (host._actions) host._actions.invoke("trash.open", { source: "toolbar" });
      else if (host._currentView() === "private") host._privateWorkspace().openTrash();
      else host._openTrash();
    });
  }

  function bindFit(root) {
    root.querySelector(".journalinator-private-fit")?.addEventListener("click", () => {
      if (host._actions) host._actions.invoke("view.fit", { source: "toolbar" });
      else {
        const ids = host._privateWorkspace().getSelectedNoteIds();
        host._privateWorkspace().canvas.fitNotes(ids.length ? ids : null);
        host._syncSelectionControls();
      }
    });
    root.querySelector(".journalinator-fit")?.addEventListener("click", () => {
      if (host._actions) host._actions.invoke("view.fit", { source: "toolbar" });
      else {
        const ids = host._sharedCanvas().getSelectedNoteIds();
        host._sharedCanvas().fitNotes(ids.length ? ids : null);
        host._syncSelectionControls();
      }
    });
  }

  function bindAdmin(root) {
    root.querySelector(".journalinator-private-admin")?.addEventListener("click", () => openPrivateAdmin());
  }

  /**
   * Stage 2 shell only: publish the viewer's selection mode to both canvases. A future
   * Pin-stage setter consumes it; plain properties stay harmless until then.
   */
  function applySelectionModeToCanvases() {
    const value = {
      mode: host._selectionMode,
      excludeMainPins: host._excludeMainPins
    };
    for (const canvas of [host._sharedCanvas(), host._privateWorkspace()?.canvas]) {
      if (!canvas) continue;
      if (typeof canvas.setSelectionMode === "function") {
        try {
          canvas.setSelectionMode(value);
          continue;
        } catch { /* fall through to the property contract */ }
      }
      canvas.selectionMode = value.mode;
      canvas.excludeMainPins = value.excludeMainPins;
    }
  }

  /**
   * Placement tools end Pins only. Publish that back to the toolbar radios without re-clearing
   * the canvas that just changed; the setter is idempotent for an unchanged mode.
   */
  function onCanvasSelectionModeChange(mode) {
    const next = ["all", "notes", "pins", "links"].includes(mode) ? mode : "all";
    if (host._selectionMode === next) return;
    host._selectionMode = next;
    applySelectionModeToCanvases();
    syncSelectionModeControls();
  }

  /** Mirrors the selection-mode fields into whichever toolbar is currently rendered. */
  function syncSelectionModeControls(root = host.element) {
    if (!root) return;
    const pins = host._selectionMode === "pins";
    root.querySelectorAll(".journalinator-selection-mode").forEach(details => {
      details.classList.toggle("on", pins);
      details.querySelectorAll("[data-selection-mode]").forEach(input => {
        input.checked = input.value === host._selectionMode;
        input.closest("label")?.classList.toggle("is-selected", input.checked);
      });
      const exclude = details.querySelector("[data-selection-exclude-main]");
      if (exclude) {
        exclude.checked = host._excludeMainPins;
        exclude.disabled = !pins;
        exclude.closest("label")?.toggleAttribute("hidden", !pins);
      }
    });
  }

  return {
    prepareTool,
    syncBoardTool,
    syncRailState,
    bindShellControls,
    bindThemePicker,
    bindCreation,
    bindLabelsAndPins,
    bindSelectionMode,
    bindPenMenus,
    bindTrash,
    bindFit,
    bindAdmin,
    applySelectionModeToCanvases,
    onCanvasSelectionModeChange,
    syncSelectionModeControls
  };
}
