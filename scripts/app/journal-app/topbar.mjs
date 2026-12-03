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
import { getLinkPen, setLinkPen } from "../../pen-store.mjs";
import { applyPenPreset } from "../../link-pen.mjs";
import { bindLinkStyleList, renderLinkStyleList } from "../pen-presets-ui.mjs";
import { privateStore } from "../../store/private-store.mjs";
import { BOARD_BACKGROUND_IDS } from "../../styles/themes.mjs";
import { openPrivateAdmin } from "../private-admin.mjs";

/** Foundry's tooltip manager is instant and themed; fall back to the native title if it is missing. */
export function tooltipAttrs(label) {
  const text = foundry.utils.escapeHTML(label.replace(/^\+\s*/, ""));
  return `${game.tooltip ? `data-tooltip="${text}" data-tooltip-direction="DOWN"` : `title="${text}"`} aria-label="${text}"`;
}

function toolbarButton(className, icon, label, disabled = false, badge = null, pressed = false) {
  const count = Number.isFinite(badge) && badge > 0
    ? `<span class="jn-toolbar-badge" aria-hidden="true">${badge}</span>` : "";
  const glyph = icon === "laser-pointer"
    ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M3 17.5 11.5 9l4 4L7 21.5zM9.5 11l4 4M15.5 9l3-3"/>
        <path d="M18 2v1.5M21 5.5h1.5M20.5 3l1-1"/>
      </svg>`
    : `<i class="fa-solid ${icon}" aria-hidden="true"></i>`;
  return `<button type="button" class="jn-toolbar-icon ${className}${pressed ? " on" : ""}"${disabled ? " disabled" : ""}
    ${pressed ? 'aria-pressed="true"' : 'aria-pressed="false"'} ${tooltipAttrs(label)}>
    ${glyph}${count}</button>`;
}

/** Stored-layout filters only: All is represented by `null`. */
const NOTE_LAYOUT_FILTERS = Object.freeze([
  ["plain", "JN.Layout.Plain"],
  ["profile", "JN.Layout.Profile"]
]);

/** The selection-only Link style picker that sits beside the Pin tool. */
function penMenuMarkup(className, disabled = false) {
  const label = t("JN.Pen.Menu");
  return `<details class="jn-toolbar-dropdown jn-pen-menu ${className}">
    <summary class="jn-toolbar-icon" ${tooltipAttrs(label)}${disabled ? " inert" : ""}>
      <i class="fa-solid fa-bezier-curve" aria-hidden="true"></i></summary>
    <div class="jn-toolbar-panel jn-pen-panel">
      <div class="jn-menu-heading">${t("JN.Pen.Title")}</div>
      <div class="jn-pen-body"></div>
    </div>
  </details>`;
}

/** Fills the picker on open; selecting a row changes only the viewer's future link style. */
function bindPenMenu(root, className, { resolveAppearance } = {}) {
  const details = root.querySelector(`.${className}`);
  if (!details) return;
  const body = details.querySelector(".jn-pen-body");
  const builtInLabel = id => t(`JN.Link.Preset.${id.charAt(0).toUpperCase()}${id.slice(1)}`);
  const draw = () => {
    const pen = getLinkPen();
    body.replaceChildren(renderLinkStyleList({
      pen,
      current: pen.current,
      builtInLabel,
      t,
      resolveAppearance
    }));
    bindLinkStyleList(body, {
      apply: id => {
        const hadFocus = body.contains(body.ownerDocument.activeElement);
        setLinkPen(applyPenPreset(getLinkPen(), id));
        draw();
        if (hadFocus) {
          [...body.querySelectorAll(".jn-link-style-row")]
            .find(row => row.dataset.preset === id)?.focus({ preventScroll: true });
        }
      }
    });
  };
  details.addEventListener("toggle", () => { if (details.open) draw(); });
  draw();
}

export function renderUserBadge() {
  const escape = foundry.utils.escapeHTML;
  return `<b class="jn-current-user" title="${escape(game.user.name)}" aria-label="${escape(game.user.name)}"><span class="jn-dot" style="background:${escape(String(game.user.color ?? "#8d8d97"))}"></span></b>`;
}

export function renderViewSwitch({ privateView, viewMenuOpen }) {
  // Rename depends on an existing owned workspace, never a transient page read.
  let ownedPrivatePage = null;
  try { ownedPrivatePage = privateStore.findActive(game.user.id); } catch { ownedPrivatePage = null; }
  const viewLabel = privateView ? t("JN.Private.PrivateCanvas") : t("JN.Private.MainCanvas");
  const privateViewAction = ownedPrivatePage
    ? `<button type="button" class="jn-view-rename" title="${t("JN.Private.RenameWorkspace")}"
        aria-label="${t("JN.Private.RenameWorkspace")}"><i class="fa-solid fa-pen" aria-hidden="true"></i></button>`
    : `<button type="button" class="jn-view-create" title="${t("JN.Private.CreateShort")}"
        aria-label="${t("JN.Private.CreateShort")}"><i class="fa-solid fa-plus" aria-hidden="true"></i></button>`;
  return `<details class="jn-view-menu jn-toolbar-dropdown" aria-label="${t("JN.Private.ViewSwitch")}"${viewMenuOpen ? " open" : ""}>
        <summary class="jn-view-switch" ${tooltipAttrs(t("JN.Private.ViewSwitch"))}>${viewLabel}<i class="fa-solid fa-chevron-down" aria-hidden="true"></i></summary>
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
  filterAuthors,
  layoutFilter,
  selectionMode,
  excludeMainPins,
  sharedPinActive,
  privatePinActive,
  searchButton = ""
}) {
  const escape = foundry.utils.escapeHTML;
  const privatePage = context.privatePage;
  const trashLabel = t("JN.TopBar.Trash");
  const filters = (items, selected, kind) => items.map(([id, label, color]) =>
    `<label class="jn-menu-option"><input type="checkbox" data-kind="${kind}" value="${escape(id)}"
      ${selected.has(id) ? "checked" : ""}>${color ? `<span class="jn-dot" style="background:${escape(String(color))}"></span>` : ""}
      <span>${escape(label)}</span></label>`).join("");
  const layoutFilters = () => [
    ["", "JN.Filter.All"],
    ...NOTE_LAYOUT_FILTERS
  ].map(([id, labelKey]) => `<label class="jn-menu-option"><input type="radio"
    name="jn-layout-filter" data-kind="layout" value="${escape(id)}"
    ${(layoutFilter ?? "") === id ? "checked" : ""}><span>${escape(t(labelKey))}</span></label>`).join("");
  // Board background picker. A saved choice that is not offered (an old theme id) is shown as
  // the original cork, because that is what it renders with.
  const backgroundLabel = t("JN.Theme.Picker");
  const activeBackground = context.themeList.some(item => item.id === context.themeChoice)
    ? context.themeChoice : "stylized";
  const legacyThemePicker = `<details class="jn-toolbar-dropdown journalinator-theme" aria-label="${escape(backgroundLabel)}">
    <summary class="jn-toolbar-icon" ${tooltipAttrs(backgroundLabel)}><i class="fa-solid fa-palette" aria-hidden="true"></i></summary>
    <div class="jn-toolbar-panel">
      ${context.themeList.map(item => `<button type="button" class="jn-theme-option${activeBackground === item.id ? " on" : ""}"
        data-theme-id="${escape(item.id)}" aria-pressed="${activeBackground === item.id}">${escape(item.label)}</button>`).join("")}
    </div>
  </details>`;
  const appearanceLabel = t("JN.Appearance.Title");
  const appearancePicker = `<details class="jn-toolbar-dropdown journalinator-appearance" aria-label="${escape(appearanceLabel)}">
    <summary class="jn-toolbar-icon" ${tooltipAttrs(appearanceLabel)}><i class="fa-solid fa-palette" aria-hidden="true"></i></summary>
    <div class="jn-toolbar-panel jn-ap-host"></div>
  </details>`;
  const themePicker = context.appearanceAvailable ? appearancePicker : legacyThemePicker;
  const pinButton = ({ isPrivate, disabled, active }) => {
    const mainClass = isPrivate ? "journalinator-private-add-pin" : "journalinator-add-pin";
    const menuClass = isPrivate ? "journalinator-private-add-pin-menu" : "journalinator-add-pin-menu";
    const mainLabel = `${t("JN.Pin.Tool")} · ${t("JN.Pin.OptionsHint")}`;
    const menuLabel = t("JN.Pin.Appearance");
    return `<span class="jn-split-tool jn-pin-split">
      <button type="button" class="jn-toolbar-icon jn-split-main ${mainClass}"${disabled ? " disabled" : ""}
        aria-pressed="${active ? "true" : "false"}" ${tooltipAttrs(mainLabel)}>
        <i class="fa-solid fa-thumbtack" aria-hidden="true"></i></button>
      <button type="button" class="jn-toolbar-icon jn-split-more ${menuClass}"${disabled ? " disabled" : ""}
        aria-haspopup="dialog" aria-expanded="false" ${tooltipAttrs(menuLabel)}>
        <i class="fa-solid fa-chevron-down" aria-hidden="true"></i></button>
    </span>`;
  };
  const noteButton = ({ isPrivate, disabled }) => {
    const mainClass = isPrivate ? "journalinator-private-new" : "journalinator-new";
    const menuClass = isPrivate ? "journalinator-private-new-menu" : "journalinator-new-menu";
    const mainLabel = t("JN.Creation.NewNoteButton");
    const menuLabel = t("JN.Creation.ChooseType");
    return `<span class="jn-split-tool jn-note-split">
      <button type="button" class="jn-toolbar-icon jn-split-main ${mainClass}"${disabled ? " disabled" : ""}
        aria-pressed="false" ${tooltipAttrs(mainLabel)}><i class="fa-solid fa-note-sticky" aria-hidden="true"></i></button>
      <button type="button" class="jn-toolbar-icon jn-split-more ${menuClass}"${disabled ? " disabled" : ""}
        aria-haspopup="menu" aria-expanded="false" ${tooltipAttrs(menuLabel)}>
        <i class="fa-solid fa-chevron-down" aria-hidden="true"></i></button>
    </span>`;
  };
  const selectionModeMarkup = ({ isPrivate }) => {
    const pins = selectionMode === "pins";
    const group = t("JN.Selection.ModeGroup");
    return `<details class="jn-toolbar-dropdown journalinator-selection-mode${pins ? " on" : ""}"
      aria-label="${escape(t("JN.Selection.Mode"))}">
      <summary class="jn-toolbar-icon" ${tooltipAttrs(t("JN.Selection.Mode"))}>
        <i class="fa-solid fa-arrow-pointer" aria-hidden="true"></i></summary>
      <div class="jn-toolbar-panel jn-selection-mode-panel" role="group" aria-label="${escape(group)}">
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
  const sharedToolbar = `
    <div class="jn-toolbar-group">
      ${noteButton({ isPrivate: false, disabled: offline })}
      ${pinButton({ isPrivate: false, disabled: offline, active: sharedPinActive })}
      ${penMenuMarkup("journalinator-pen-menu", offline)}
      ${toolbarButton("journalinator-sub-board", "fa-vector-square", t("JN.TopBar.SubBoardSoon"), true)}
      ${toolbarButton("journalinator-laser", "laser-pointer", t("JN.TopBar.Laser"))}
    </div>
    <div class="jn-toolbar-group">
      <details class="jn-toolbar-dropdown journalinator-filters${filterAuthors.size || layoutFilter ? " on" : ""}">
        <summary class="jn-toolbar-icon" ${tooltipAttrs(t("JN.Filter.Title"))}><i class="fa-solid fa-filter" aria-hidden="true"></i></summary>
        <div class="jn-toolbar-panel">
          ${context.authors.length ? `<div class="jn-menu-heading">${t("JN.Filter.Authors")}</div>
            ${filters(context.authors.map(([id, u]) => [id, u.name, u.color]), filterAuthors, "author")}` : ""}
          <div class="jn-menu-heading">${t("JN.Filter.Layouts")}</div>
          ${layoutFilters()}
        </div>
      </details>
      ${selectionModeMarkup({ isPrivate: false })}
      ${themePicker}
    </div>
    <div class="jn-toolbar-group">
      ${searchButton}
      ${toolbarButton("journalinator-fit", "fa-expand", t("JN.TopBar.FitAll"))}
      ${toolbarButton("journalinator-trash", "fa-trash", trashLabel)}
    </div>`;
  const incomingLabel = incomingCount
    ? t("JN.Transfer.InboxCount", { count: incomingCount }) : t("JN.Transfer.Inbox");
  const inboxButton = `<button type="button" class="jn-toolbar-icon journalinator-private-inbox${offline ? " disabled" : ""}"
    aria-expanded="false"${offline ? " disabled" : ""} ${tooltipAttrs(incomingLabel)}>
    <i class="fa-solid fa-inbox" aria-hidden="true"></i>
    ${incomingCount ? `<span class="jn-transfer-badge" aria-hidden="true">${incomingCount}</span>` : ""}
  </button>`;
  const privateToolbar = `
    <div class="jn-toolbar-group">
      ${privatePage ? noteButton({ isPrivate: true, disabled: false }) : ""}
      ${privatePage ? pinButton({ isPrivate: true, disabled: false, active: privatePinActive }) : ""}
      ${privatePage ? penMenuMarkup("journalinator-private-pen-menu") : ""}
      ${toolbarButton("journalinator-sub-board", "fa-vector-square", t("JN.TopBar.SubBoardSoon"), true)}
      ${toolbarButton("journalinator-laser", "laser-pointer", t("JN.TopBar.Laser"))}
    </div>
    <div class="jn-toolbar-group">
      <details class="jn-toolbar-dropdown journalinator-filters${layoutFilter ? " on" : ""}">
        <summary class="jn-toolbar-icon" ${tooltipAttrs(t("JN.Filter.Title"))}><i class="fa-solid fa-filter" aria-hidden="true"></i></summary>
        <div class="jn-toolbar-panel">
          <div class="jn-menu-heading">${t("JN.Filter.Layouts")}</div>
          ${layoutFilters()}
        </div>
      </details>
      ${selectionModeMarkup({ isPrivate: true })}
      ${themePicker}
    </div>
    <div class="jn-toolbar-group">
      ${searchButton}
      ${privatePage ? toolbarButton("journalinator-private-fit", "fa-expand", t("JN.TopBar.FitAll")) : ""}
      ${privatePage ? toolbarButton("journalinator-trash", "fa-trash", trashLabel) : ""}
      ${inboxButton}
      ${context.canManagePrivate ? `<button type="button" class="jn-toolbar-icon journalinator-private-admin"
        ${tooltipAttrs(t("JN.Private.AdminTitle"))}><i class="fa-solid fa-user-shield" aria-hidden="true"></i></button>` : ""}
    </div>`;
  return privateView ? privateToolbar : sharedToolbar;
}

export function createTopbarController(host) {
  function bindShellControls(root) {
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
    root.querySelector(".jn-search-trigger")?.addEventListener("click", () => {
      const wrap = root.querySelector(".journalinator-search-wrap");
      if (!wrap) return;
      wrap.classList.toggle("is-open");
      if (wrap.classList.contains("is-open")) wrap.querySelector("input")?.focus();
    });
    root.querySelector(".jn-canvas-undo")?.addEventListener("click", () => host._undo.undoLatest());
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

  function bindCreation(root) {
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
      main.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        if (blocked()) return;
        ready();
        if (canvas?.notePlacement) canvas.cancelNotePlacement();
        else begin();
        syncPressed();
      });
      const openMenu = event => {
        if (event) {
          event.preventDefault();
          event.stopPropagation();
        }
        if (blocked()) return;
        ready();
        canvas?.cancelNotePlacement();
        syncPressed();
        host._creation.openSelectionMenu(menu ?? main);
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
      main.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        if (main.disabled) return;
        canvas.closePinPopover();
        menu?.setAttribute("aria-expanded", "false");
        canvas.togglePinTool();
      });
      menu?.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        if (menu.disabled) return;
        if (canvas.pinPopover) {
          canvas.closePinPopover();
          menu.setAttribute("aria-expanded", "false");
          return;
        }
        const opened = canvas.openPinDefaults(menu);
        menu.setAttribute("aria-expanded", String(opened === true));
      });
    }
  }

  function bindSelectionMode(root) {
    root.querySelectorAll(".journalinator-selection-mode input").forEach(input => {
      input.addEventListener("change", () => {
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
      if (host._currentView() === "private") host._privateWorkspace().openTrash();
      else host._openTrash();
    });
  }

  function bindFit(root) {
    root.querySelector(".journalinator-private-fit")?.addEventListener("click", () => {
      const ids = host._privateWorkspace().getSelectedNoteIds();
      host._privateWorkspace().canvas.fitNotes(ids.length ? ids : null);
      host._syncSelectionControls();
    });
    root.querySelector(".journalinator-fit")?.addEventListener("click", () => {
      const ids = host._sharedCanvas().getSelectedNoteIds();
      host._sharedCanvas().fitNotes(ids.length ? ids : null);
      host._syncSelectionControls();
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
