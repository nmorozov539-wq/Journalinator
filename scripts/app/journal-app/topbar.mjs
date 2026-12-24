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
import { openPrivateAdmin } from "../private-admin.mjs";
import { mountLinkPenPanel } from "../link-pen-panel.mjs";
import { createBoardNavigationController } from "./board-navigation.mjs";

/** Foundry's tooltip manager is instant and themed; fall back to the native title if it is missing. */
export function tooltipAttrs(label) {
  const text = foundry.utils.escapeHTML(label.replace(/^\+\s*/, ""));
  return `${game.tooltip ? `data-tooltip="${text}" data-tooltip-direction="RIGHT"` : `title="${text}"`} aria-label="${text}"`;
}

/** Close any active or pending Foundry tooltip immediately. */
export function dismissTooltip() {
  const tooltip = globalThis.game?.tooltip;
  if (!tooltip) return;
  try { tooltip.clearPending?.(); } catch { /* best effort */ }
  try { tooltip.deactivate?.(); } catch { /* best effort */ }
}

/** Menus and panels are not tooltip targets: leaving the trigger hides its tooltip at once. */
function bindTooltipDismissal(root) {
  const doc = root?.ownerDocument ?? globalThis.document;
  if (!doc?.addEventListener) return () => {};
  const dismissIfLeftTrigger = event => {
    const active = globalThis.game?.tooltip?.element ?? null;
    if (!active) return;
    const target = event.target;
    if (target && (target === active || active.contains?.(target))) return;
    dismissTooltip();
  };
  doc.addEventListener("pointerover", dismissIfLeftTrigger, true);
  doc.addEventListener("pointerdown", dismissIfLeftTrigger, true);
  doc.addEventListener("focusin", dismissIfLeftTrigger, true);
  return () => {
    doc.removeEventListener("pointerover", dismissIfLeftTrigger, true);
    doc.removeEventListener("pointerdown", dismissIfLeftTrigger, true);
    doc.removeEventListener("focusin", dismissIfLeftTrigger, true);
  };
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

/**
 * Dormant Link tool split markup: the main button arms the tool, the chevron opens saved
 * presets. The visible rail now renders one direct button, so this stays under the hood.
 */
function penMenuMarkup(className, disabled = false) {
  const menuLabel = t("JN.Pen.Menu");
  const mainLabel = t("JN.Actions.LinkToggle");
  const privateView = className.includes("private");
  const mainClass = privateView ? "journalinator-private-link" : "journalinator-link";
  return `<span class="jn-split-tool jn-rail-split jn-link-split">
    <button type="button" class="jn-toolbar-icon jn-split-main ${mainClass}" data-tool="link"
      aria-pressed="false" ${tooltipAttrs(mainLabel)}${disabled ? " disabled" : ""}>
      ${railIcon("fa-bezier-curve")}</button>
    <details class="jn-toolbar-dropdown jn-rail-popover jn-pen-menu ${className}">
      <summary class="jn-toolbar-icon jn-rail-button jn-split-more" aria-haspopup="dialog"
        aria-expanded="false" ${tooltipAttrs(menuLabel)}${disabled ? " inert aria-disabled=\"true\"" : ""}>
        <i class="fa-solid fa-chevron-down" aria-hidden="true"></i></summary>
      <div class="jn-toolbar-panel jn-pen-panel jn-rail-popover-panel">
        <div class="jn-pen-body"></div>
      </div>
    </details>
  </span>`;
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
  const privateName = ownedPrivatePage?.name?.trim() || t("JN.Private.PrivatePill");
  const privateOptionLabel = ownedPrivatePage?.name?.trim() || t("JN.Private.PrivateCanvas");
  const viewLabel = privateView ? privateName : t("JN.Private.MainPill");
  const viewTooltip = privateView
    ? `${t("JN.Private.ViewSwitch")}: ${privateName}`
    : t("JN.Private.ViewSwitch");
  const escapedLabel = foundry.utils.escapeHTML(viewLabel);
  const escapedPrivateOption = foundry.utils.escapeHTML(privateOptionLabel);
  const privateViewAction = ownedPrivatePage
    ? `<button type="button" class="jn-view-rename" title="${t("JN.Private.RenameWorkspace")}"
        aria-label="${t("JN.Private.RenameWorkspace")}"><i class="fa-solid fa-pen" aria-hidden="true"></i></button>`
    : `<button type="button" class="jn-view-create" title="${t("JN.Private.CreateShort")}"
        aria-label="${t("JN.Private.CreateShort")}"><i class="fa-solid fa-plus" aria-hidden="true"></i></button>`;
  return `<details class="jn-view-menu jn-toolbar-dropdown${privateView ? " priv" : ""}" aria-label="${t("JN.Private.ViewSwitch")}"${viewMenuOpen ? " open" : ""}>
        <summary class="jn-view-switch jn-rail-canvas" ${tooltipAttrs(viewTooltip)}>
          <i class="fa-regular ${privateView ? "fa-lock" : "fa-users"} jn-view-glyph" aria-hidden="true"></i>
          <span class="jn-view-label">${escapedLabel}</span>
          <i class="fa-solid fa-chevron-down" aria-hidden="true"></i></summary>
        <div class="jn-view-panel">
          <button type="button" class="jn-view-option${privateView ? "" : " on"}" data-view="shared">${t("JN.Private.MainCanvas")}</button>
          <div class="jn-view-private-row">
            <button type="button" class="jn-view-option${privateView ? " on" : ""}" data-view="private">${escapedPrivateOption}</button>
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
  directWrite = false,
  incomingCount,
  creationName,
  creationSelectionId = "",
  filterAuthors,
  layoutFilter,
  selectionMode,
  excludeMainPins,
  selectBoardsOnly = false,
  sharedPinActive,
  privatePinActive,
  searchPanel = "",
  query = ""
}) {
  const escape = foundry.utils.escapeHTML;
  const privatePage = context.privatePage;
  const trashLabel = t("JN.TopBar.Trash");
  const appearanceLabel = t("JN.Appearance.Title");
  const appearancePicker = `<details class="jn-toolbar-dropdown jn-rail-popover journalinator-appearance" aria-label="${escape(appearanceLabel)}">
    <summary class="jn-toolbar-icon jn-rail-button" data-tool="appearance" aria-expanded="false" ${context.appearanceAvailable ? "" : "inert aria-disabled=\"true\""} ${tooltipAttrs(appearanceLabel)}>
      ${railIcon("fa-circle-half-stroke")}</summary>
    <div class="jn-toolbar-panel jn-ap-host jn-rail-popover-panel"></div>
  </details>`;
  // The Pin tool's dropdown/chevron is hibernated: the rail exposes one direct placement
  // button, while the dormant pin appearance handlers and markup paths stay under the hood.
  const pinButton = ({ isPrivate, disabled, active }) => {
    const mainClass = isPrivate ? "journalinator-private-add-pin" : "journalinator-add-pin";
    return toolbarButton(mainClass, "fa-thumbtack", t("JN.Pin.Tool"),
      disabled, null, active);
  };
  const noteButton = ({ isPrivate, disabled }) => {
    const mainClass = isPrivate ? "journalinator-private-new" : "journalinator-new";
    return toolbarButton(mainClass, "fa-note-sticky", t("JN.Creation.NewNoteButton"), disabled);
  };
  const selectionModeMarkup = ({ isPrivate }) => {
    const boards = selectBoardsOnly === true;
    const pins = !boards && selectionMode === "pins";
    const selected = mode => !boards && selectionMode === mode;
    const group = t("JN.Selection.ModeGroup");
    return `<details class="jn-toolbar-dropdown jn-rail-popover journalinator-selection-mode${pins || boards ? " on" : ""}"
      aria-label="${escape(t("JN.Selection.Mode"))}">
      <summary class="jn-toolbar-icon jn-rail-button" data-tool="select" aria-expanded="false"
        ${tooltipAttrs(t("JN.Selection.Mode"))}>${railIcon("fa-arrow-pointer")}</summary>
      <div class="jn-toolbar-panel jn-rail-popover-panel jn-selection-mode-panel" role="group" aria-label="${escape(group)}">
        <div class="jn-menu-heading">${escape(t("JN.Selection.Mode"))}</div>
        <label class="jn-menu-option${selected("all") ? " is-selected" : ""}"><input type="radio"
          name="jn-selection-mode-${isPrivate ? "private" : "shared"}" value="all"
          data-selection-mode="all"${selected("all") ? " checked" : ""}><span>${escape(t("JN.Selection.ModeAll"))}</span></label>
        <label class="jn-menu-option${selected("notes") ? " is-selected" : ""}"><input type="radio"
          name="jn-selection-mode-${isPrivate ? "private" : "shared"}" value="notes"
          data-selection-mode="notes"${selected("notes") ? " checked" : ""}><span>${escape(t("JN.Selection.ModeNotes"))}</span></label>
        <label class="jn-menu-option${pins ? " is-selected" : ""}"><input type="radio"
          name="jn-selection-mode-${isPrivate ? "private" : "shared"}" value="pins"
          data-selection-mode="pins"${pins ? " checked" : ""}><span>${escape(t("JN.Selection.ModePins"))}</span></label>
        <label class="jn-menu-option${selected("links") ? " is-selected" : ""}"><input type="radio"
          name="jn-selection-mode-${isPrivate ? "private" : "shared"}" value="links"
          data-selection-mode="links"${selected("links") ? " checked" : ""}><span>${escape(t("JN.Selection.ModeLinks"))}</span></label>
        <label class="jn-menu-option jn-selection-boards${boards ? " is-selected" : ""}">
          <input type="checkbox" data-selection-boards${boards ? " checked" : ""}><span>${escape(t("JN.Selection.OnlyBoards"))}</span></label>
        <label class="jn-menu-option jn-selection-exclude"${pins ? "" : " hidden"}>
          <input type="checkbox" data-selection-exclude-main${excludeMainPins ? " checked" : ""}
            ${pins ? "" : " disabled"}><span>${escape(t("JN.Selection.ExcludeMainPins"))}</span></label>
      </div>
    </details>`;
  };
  const primary = primaryLabel();
  const filtersActive = Boolean(query?.trim());
  const findMarkup = `<details class="jn-toolbar-dropdown jn-rail-popover journalinator-find journalinator-filters${filtersActive ? " has-filter" : ""}"
      aria-label="${escape(t("JN.TopBar.Find"))}">
    <summary class="jn-toolbar-icon jn-rail-button jn-find-trigger jn-search-trigger" data-tool="find" aria-expanded="false"
      ${tooltipAttrs(`${t("JN.TopBar.Find")} · ${primary}+K`)}>
      ${railIcon("fa-magnifying-glass")}
      <span class="jn-rail-dot" aria-hidden="true"${filtersActive ? "" : " hidden"}></span>
    </summary>
    ${searchPanel}
  </details>`;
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
  // Direct mode supports the keyed graph tools: link pen, pin tool and sub-boards. Only a
  // read-only/incompatible world disables them now; `directWrite` is retained for callers that
  // still want to mark the experimental mode.
  const graphDisabled = privateView ? false : offline;
  const linkButton = privateView ? "journalinator-private-link" : "journalinator-link";
  const createGroup = privateView && !privatePage
    ? ""
    : `<div class="jn-toolbar-group jn-rail-group">
        ${noteButton({ isPrivate: privateView, disabled: privateView ? false : offline })}
        ${pinButton({ isPrivate: privateView, disabled: graphDisabled, active: privateView ? privatePinActive : sharedPinActive })}
        ${toolbarButton(linkButton, "fa-bezier-curve", t("JN.Actions.LinkToggle"),
          graphDisabled, null, false, "link")}
        ${toolbarButton("journalinator-sub-board", "fa-object-group", t("JN.Board.Tool"), privateView ? !privatePage : offline, null, false, "sub")}
      </div>`;
  // Fit (all notes / selection) is intentionally retired from the rail for now. The board-map
  // circle already owns fit-all navigation, and the remaining selection-only case lost its
  // distinct identity. The action, canvas fit methods and bindFit wiring stay dormant below so
  // it can return without rewriting the navigation stack.
  const viewGroup = `<div class="jn-toolbar-group jn-rail-group">
      ${findMarkup}
    </div>`;
  const bottomGroup = `<div class="jn-rail-bottom">
      ${privateView && privatePage ? inboxButton : ""}
      ${adminButton}
      ${appearancePicker}
      ${privateView
        ? (privatePage ? toolbarButton("journalinator-trash", "fa-trash", trashLabel) : "")
        : toolbarButton("journalinator-trash", "fa-trash", trashLabel, offline)}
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
  const linkToolBindings = new WeakSet();
  const boardNavigation = createBoardNavigationController(host);
  function prepareTool(canvas, tool) {
    if (!canvas) return;
    if (tool !== 'laser') host._laser?.deactivate?.();
    if (tool !== 'note') canvas.cancelNotePlacement?.();
    if (tool !== 'pin') canvas.deactivatePinTool?.();
    if (tool !== 'board') canvas.visualBoards?.deactivate();
    if (tool !== 'link') canvas.cancelLinkTool?.();
    canvas.input?.cancelPinInteraction();
    canvas.closePinPopover?.();
    syncRailState();
  }
  function bindShellControls(root) {
    host._tooltipDocCleanup?.();
    host._tooltipDocCleanup = bindTooltipDismissal(root);
    bindToolrailFlyouts(root);
    boardNavigation.bind(root);
    const flyoutCleanup = host._toolrailDocCleanup;
    host._toolrailDocCleanup = () => {
      flyoutCleanup?.();
      boardNavigation.dispose();
    };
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
    const measurePlacement = anchor => {
      const bounds = anchor.getBoundingClientRect();
      const railBounds = rail.getBoundingClientRect();
      const appBounds = (root.querySelector('.journalinator-root') ?? root).getBoundingClientRect?.() ?? {};
      const appWidth = Number(appBounds.width) || 0;
      const appHeight = Number(appBounds.height) || 0;
      const appLeft = appWidth > 0 ? Number(appBounds.left) || 0 : 0;
      const appTop = appHeight > 0 ? Number(appBounds.top) || 0 : 0;
      const vw = appWidth > 0 ? appWidth : (view.innerWidth || 1200);
      const vh = appHeight > 0 ? appHeight : (view.innerHeight || 750);
      return { bounds, railBounds, appBounds, appWidth, appHeight, appLeft, appTop, vw, vh };
    };
    const constrainedPlacement = (rect, metrics) => {
      const left = Math.max(metrics.appLeft+8,Math.min(metrics.railBounds.right+8,
        metrics.appLeft+metrics.vw-(rect.width||300)-8));
      const top = Math.max(metrics.appTop+8,Math.min(metrics.bounds.top,
        metrics.appTop+metrics.vh-(rect.height||320)-8));
      return {
        left, top,
        minTop: metrics.appTop+8,
        maxBottom: metrics.appTop+metrics.vh-8
      };
    };
    const place = (panel, anchor) => {
      if (!panel || !anchor) return;
      const metrics = measurePlacement(anchor);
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
      panel.style.maxWidth = `${Math.max(0, metrics.appWidth > 0
        ? metrics.appBounds.right - metrics.railBounds.right - 16
        : metrics.vw - metrics.railBounds.right - 16)/sx}px`;
      panel.style.maxHeight = `${Math.max(0,metrics.vh-16)/sy}px`;
      const rect = panel.getBoundingClientRect();
      const { left, top } = constrainedPlacement(rect, metrics);
      panel.style.left = `${(left-rect.left)/sx}px`;
      panel.style.top = `${(top-rect.top)/sy}px`;
    };
    const appearanceChecks = {
      timers: new Set(),
      frame: null,
      frameRaf: false,
      disposed: false
    };
    const appearancePointers = new Set();
    const setViewTimeout = (fn, delay) => view.setTimeout
      ? view.setTimeout(fn, delay) : setTimeout(fn, delay);
    const clearViewTimeout = id => view.clearTimeout
      ? view.clearTimeout(id) : clearTimeout(id);
    const clearAppearanceTimers = () => {
      for (const id of appearanceChecks.timers) clearViewTimeout(id);
      appearanceChecks.timers.clear();
    };
    const cancelAppearanceFrame = () => {
      if (appearanceChecks.frame === null) return;
      if (appearanceChecks.frameRaf) view.cancelAnimationFrame?.(appearanceChecks.frame);
      else clearViewTimeout(appearanceChecks.frame);
      appearanceChecks.frame = null;
      appearanceChecks.frameRaf = false;
    };
    const clearAppearanceChecks = () => {
      clearAppearanceTimers();
      cancelAppearanceFrame();
      appearancePointers.clear();
    };
    const openAppearance = () => {
      if (appearanceChecks.disposed) return null;
      const details = rail.querySelector('.journalinator-appearance');
      if (!details?.open || !details.isConnected) return null;
      const panel = details.querySelector(':scope > .jn-toolbar-panel, :scope > .jn-view-panel, :scope > .journalinator-search-wrap');
      if (!panel?.isConnected) return null;
      return { details, panel };
    };
    // A fixed panel can change containing block after opening (for example when a scene
    // transform ends). Recheck only this flyout, without clicking or looping indefinitely.
    const checkAppearanceGeometry = () => {
      if (appearanceChecks.disposed || appearancePointers.size > 0) return;
      const open = openAppearance();
      if (!open) return;
      const { details, panel } = open;
      const metrics = measurePlacement(details);
      const rect = panel.getBoundingClientRect();
      const expected = constrainedPlacement(rect, metrics);
      const tolerance = 1;
      const leftDrift = Math.abs(rect.left - expected.left) > tolerance;
      const verticalOut = rect.top < expected.minTop - tolerance
        || rect.top > expected.maxBottom + tolerance
        || rect.bottom > expected.maxBottom + tolerance;
      if (leftDrift || verticalOut) place(panel, details);
    };
    const scheduleAppearanceFrameCheck = () => {
      if (appearanceChecks.disposed || appearanceChecks.frame !== null) return;
      const run = () => {
        appearanceChecks.frame = null;
        appearanceChecks.frameRaf = false;
        checkAppearanceGeometry();
      };
      if (typeof view.requestAnimationFrame === 'function') {
        appearanceChecks.frameRaf = true;
        appearanceChecks.frame = view.requestAnimationFrame(run);
      } else {
        appearanceChecks.frameRaf = false;
        appearanceChecks.frame = setViewTimeout(run, 0);
      }
    };
    const scheduleAppearanceOpenChecks = () => {
      if (appearanceChecks.disposed) return;
      clearAppearanceTimers();
      for (const delay of [250, 750]) {
        const id = setViewTimeout(() => {
          appearanceChecks.timers.delete(id);
          checkAppearanceGeometry();
        }, delay);
        appearanceChecks.timers.add(id);
      }
    };
    const syncAppearanceChecks = details => {
      if (!details?.classList?.contains('journalinator-appearance')) return;
      if (details.open) scheduleAppearanceOpenChecks();
      else clearAppearanceChecks();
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
      syncAppearanceChecks(details);
      schedule();
    }));
    const closeRailDetails = details => {
      if (details.classList.contains("journalinator-find") && host._search?.closeFind) {
        host._search.closeFind({ restoreFocus: false });
        return;
      }
      details.open = false;
      details.querySelector(':scope > summary')?.setAttribute('aria-expanded', 'false');
      syncAppearanceChecks(details);
    };
    rail.querySelectorAll('details > summary').forEach(summary => {
      summary.addEventListener('click', event => {
        event.preventDefault();
        const details = summary.parentElement;
        const open = !details.open;
        if (!open && details.classList.contains('journalinator-find') && host._search?.closeFind) {
          host._search.closeFind({ restoreFocus: false });
        } else {
          details.open = open;
          summary.setAttribute('aria-expanded', String(open));
          if (open && details.classList.contains('journalinator-find')) {
            details.querySelector('.journalinator-search')?.focus?.({ preventScroll: true });
          }
        }
        syncAppearanceChecks(details);
        schedule();
        syncRailState();
      });
    });
    rail.addEventListener('scroll',sync);
    rail.querySelector('.jn-rail-groups')?.addEventListener('scroll',sync);
    rail.addEventListener('focusin', event => {
      const target = event.target;
      const appearance = target?.closest?.('.journalinator-appearance');
      if (appearance?.open) {
        scheduleAppearanceFrameCheck();
        return;
      }
      const desk = target?.closest?.('.jn-ap-desk');
      if (desk?.closest?.('details')?.open) return;
      schedule();
    });
    const onAppearancePointerDown = event => {
      const appearance = event.target?.closest?.('.journalinator-appearance');
      if (!appearance?.open) return;
      const panel = appearance.querySelector(':scope > .jn-toolbar-panel, :scope > .jn-view-panel, :scope > .journalinator-search-wrap');
      if (!panel?.contains?.(event.target)) return;
      appearancePointers.add(event.pointerId ?? 1);
    };
    const onAppearancePointerRelease = event => {
      const id = event.pointerId ?? 1;
      appearancePointers.delete(id);
      if (event.type !== 'pointerup') return;
      const swatch = event.target?.closest?.('[data-ap-desk-surface]');
      const appearance = swatch?.closest?.('.journalinator-appearance');
      if (appearance?.open && rail.contains(appearance)) scheduleAppearanceFrameCheck();
    };
    rail.addEventListener('pointerdown', onAppearancePointerDown, true);
    // Outside pointer-down dismisses a flyout without moving focus itself.
    const outside = event => {
      const open = [...rail.querySelectorAll('details[open]')];
      if (!open.length) return;
      if (open.some(details => details.contains(event.target))) return;
      for (const details of open) closeRailDetails(details);
      syncRailState();
    };
    const onKeyDown = event => {
      if (event.key !== 'Escape') return;
      const details = event.target?.closest?.('.journalinator-toolrail details[open]');
      if (!details) return;
      event.preventDefault();
      event.stopPropagation();
      if (details.classList.contains('journalinator-find') && host._search?.closeFind) {
        host._search.closeFind({ restoreFocus: true });
      } else {
        details.open = false;
        details.querySelector(':scope > summary')?.setAttribute('aria-expanded', 'false');
        details.querySelector(':scope > summary')?.focus?.({ preventScroll: true });
      }
      syncAppearanceChecks(details);
      syncRailState();
    };
    const doc = rail.ownerDocument;
    doc.addEventListener('pointerdown', outside, true);
    doc.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('pointerup', onAppearancePointerRelease, true);
    doc.addEventListener('pointercancel', onAppearancePointerRelease, true);
    doc.addEventListener('lostpointercapture', onAppearancePointerRelease, true);
    host._toolrailDocCleanup?.();
    host._toolrailDocCleanup = () => {
      appearanceChecks.disposed = true;
      clearAppearanceChecks();
      rail.removeEventListener('pointerdown', onAppearancePointerDown, true);
      doc.removeEventListener('pointerdown', outside, true);
      doc.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('pointerup', onAppearancePointerRelease, true);
      doc.removeEventListener('pointercancel', onAppearancePointerRelease, true);
      doc.removeEventListener('lostpointercapture', onAppearancePointerRelease, true);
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
      appearance: root.querySelector('.journalinator-appearance')?.open === true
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
        const name = host._creation?.selectionName?.();
        chip.querySelector('.jn-placement-chip-text').textContent = t("JN.Creation.Placing", {
          name: name && name !== t("JN.Template.Blank") ? name : t("JN.Creation.NewNoteButton")
        });
      }
    }
    const find = root.querySelector('.journalinator-find');
    const dot = find?.querySelector('.jn-rail-dot');
    if (dot) dot.hidden = !host._query?.trim();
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
    const bindNoteTool = ({ mainSelector, canvas, ready, begin }) => {
      const main = root.querySelector(mainSelector);
      if (!main) return;
      const blocked = () => main.disabled;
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
      syncPressed();
    };

    bindNoteTool({
      mainSelector: ".journalinator-private-new",
      canvas: host._privateWorkspace()?.canvas,
      ready: () => {
        host._privateWorkspace()?.canvas.deactivatePinTool();
        host._privateWorkspace()?.canvas.cancelLinkTool();
      },
      begin: () => host._creation.beginToolbarPrivatePlacement()
    });
    bindNoteTool({
      mainSelector: ".journalinator-new",
      canvas: host._sharedCanvas(),
      ready: () => {
        host._sharedCanvas().deactivatePinTool();
        host._sharedCanvas().cancelLinkTool();
      },
      begin: () => host._creation.beginToolbarPlacement()
    });
    bindLinkTool({
      root,
      mainSelector: ".journalinator-private-link",
      canvas: host._privateWorkspace()?.canvas
    });
    bindLinkTool({
      root,
      mainSelector: ".journalinator-link",
      canvas: host._sharedCanvas()
    });
    host._creation.updateLabels();
  }

  function bindLinkTool({ root, mainSelector, canvas }) {
    const main = root.querySelector(mainSelector);
    if (!main || !canvas) return;
    if (linkToolBindings.has(main)) return;
    linkToolBindings.add(main);
    main.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      if (main.disabled) return;
      prepareTool(canvas, "link");
      if (host._actions) host._actions.invoke("link.toggle", { source: "toolbar" });
      else canvas.toggleLinkTool();
      syncRailState();
    });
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
      // The chevron/menu is hibernated with the Pin tool's direct button; its click path stays
      // wired if the menu markup is restored.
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
          host._selectBoardsOnly = false;
        } else if (Object.hasOwn(input.dataset, "selectionBoards")) {
          host._selectBoardsOnly = input.checked;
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

  /** Dormant while Fit is retired from the rail; kept for the action and future re-mount. */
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
      excludeMainPins: host._excludeMainPins,
      selectBoardsOnly: host._selectBoardsOnly === true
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
      canvas.selectBoardsOnly = value.selectBoardsOnly;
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
    const boards = host._selectBoardsOnly === true;
    const pins = !boards && host._selectionMode === "pins";
    root.querySelectorAll(".journalinator-selection-mode").forEach(details => {
      details.classList.toggle("on", pins || boards);
      details.querySelectorAll("[data-selection-mode]").forEach(input => {
        input.checked = !boards && input.value === host._selectionMode;
        input.closest("label")?.classList.toggle("is-selected", input.checked);
      });
      const boardsInput = details.querySelector("[data-selection-boards]");
      if (boardsInput) {
        boardsInput.checked = boards;
        boardsInput.closest("label")?.classList.toggle("is-selected", boards);
      }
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
    bindCreation,
    bindLabelsAndPins,
    bindSelectionMode,
    bindPenMenus,
    bindTrash,
    bindFit,
    bindAdmin,
    applySelectionModeToCanvases,
    onCanvasSelectionModeChange,
    syncSelectionModeControls,
    refreshBoardNavigation: () => boardNavigation.refresh(),
    boardNavigation
  };
}
