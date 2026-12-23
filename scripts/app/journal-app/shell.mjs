/**
 * Journal app shell markup and shell navigation behavior.
 *
 * Builds the top-level topbar/body/transfer-popover HTML (including the incompatible and
 * no-workspace states) and owns the view switch and private workspace actions. The renderer is
 * pure; the controller works through the host's documented internal seams and
 * underscore-prefixed shell state.
 */
import { t } from "../../i18n.mjs";
import { requestWrite } from "../../socket.mjs";
import { privateStore } from "../../store/private-store.mjs";
import {
  incompatibleNoticeHTML,
  noGmBannerHTML,
  privateIncompatibleNoticeHTML
} from "../notices.mjs";
import { renderSearchBox } from "./search.mjs";
import { renderToolbar, renderUserBadge, renderViewSwitch, tooltipAttrs } from "./topbar.mjs";
import { renderBoardMapHTML } from "./board-navigation.mjs";

function privateBodyHTML(context, overlay) {
  if (context.privateIncompatible) {
    return `<div class="journalinator-body jn-format-notice-body">${overlay}${
      privateIncompatibleNoticeHTML(t)
    }</div>`;
  }
  if (context.privatePage) {
    const offer = context.pendingPage
      ? `<div class="jn-private-offer" role="region" aria-label="${t("JN.Private.PendingTitle")}">
          <i class="fa-solid fa-hourglass-half" aria-hidden="true"></i>
          <div class="jn-private-offer-copy">
            <strong>${t("JN.Private.PendingTitle")}</strong>
            <span>${t("JN.Private.PendingBody", { name: foundry.utils.escapeHTML(context.pendingPage.name) })}</span>
          </div>
          <div class="jn-private-offer-actions">
            <button type="button" class="jn-private-accept"${context.gmOnline ? "" : " disabled"}>${t("JN.Private.Accept")}</button>
            <button type="button" class="jn-private-decline"${context.gmOnline ? "" : " disabled"}>${t("JN.Private.Decline")}</button>
          </div>
        </div>`
      : "";
    return `<div class="journalinator-body jn-private-body">
      ${offer}
      <div class="journalinator-canvas-slot">${overlay}</div>
      <aside class="journalinator-editor"></aside>
    </div>`;
  }
  if (context.pendingPage) {
    const disabled = context.gmOnline ? "" : " disabled";
    return `<div class="journalinator-body jn-private-gate-wrap">
      ${overlay}
      <div class="jn-private-gate">
        <h3>${t("JN.Private.PendingTitle")}</h3>
        <p>${t("JN.Private.PendingBody", { name: foundry.utils.escapeHTML(context.pendingPage.name) })}</p>
        <div class="jn-private-gate-actions">
          <button type="button" class="jn-private-accept"${disabled}>${t("JN.Private.Accept")}</button>
          <button type="button" class="jn-private-decline"${disabled}>${t("JN.Private.Decline")}</button>
        </div>
      </div>
    </div>`;
  }
  const disabled = context.gmOnline ? "" : " disabled";
  return `<div class="journalinator-body jn-private-gate-wrap">
    ${overlay}
    <div class="jn-private-gate">
      <h3>${t("JN.Private.NoWorkspaceTitle")}</h3>
      <p>${context.gmOnline ? t("JN.Private.NoWorkspaceBody") : t("JN.Private.NeedGM")}</p>
      <div class="jn-private-gate-actions">
        <button type="button" class="jn-private-create"${disabled}>${t("JN.Private.Create")}</button>
      </div>
    </div>
  </div>`;
}

/**
 * Returns the complete `root.innerHTML` for one render. Keeps the original branch order:
 * shared-incompatible, private-incompatible, then the normal topbar/body/popover shell.
 */
export function renderShellHTML({
  context,
  privateView,
  query,
  filterAuthors,
  layoutFilter,
  selectionMode,
  excludeMainPins,
  selectBoardsOnly = false,
  sharedPinActive,
  privatePinActive,
  creationName,
  creationSelectionId = "",
  viewMenuOpen,
  incomingCount,
  toolbarCollapsed = false
}) {
  // Shared direct mode remains fully writable without a GM; direct private transfers also work
  // without an active GM, while the frozen relay path still requires one.
  const offline = privateView
    ? (!context.gmOnline && context.directWrite !== true)
    : !context.sharedWritable;
  const userBadge = renderUserBadge();
  const viewSwitch = renderViewSwitch({ privateView, viewMenuOpen });
  const canvasOverlay = "";
  const historyTools = `<div class="jn-canvas-history-actions" role="group" aria-label="${t("JN.TopBar.Undo")}">
      <button type="button" class="jn-canvas-undo" disabled title="${t("JN.TopBar.Undo")}" aria-label="${t("JN.TopBar.Undo")}"><i class="fa-solid fa-rotate-left" aria-hidden="true"></i></button>
      <button type="button" class="jn-canvas-redo" title="${t("JN.TopBar.Redo")}" aria-label="${t("JN.TopBar.Redo")}" disabled><i class="fa-solid fa-rotate-right" aria-hidden="true"></i></button>
    </div>`;


  if (!privateView && context.incompatible) {
    return `
      <aside class="journalinator-topbar journalinator-toolrail" role="toolbar" aria-orientation="vertical">
        ${userBadge}
        ${viewSwitch}
      </aside>
      <div class="journalinator-body jn-format-notice-body">${incompatibleNoticeHTML(t)}</div>`;
  }
  if (privateView && context.privatePage && context.privateIncompatible) {
    return `
      <aside class="journalinator-topbar journalinator-toolrail" role="toolbar" aria-orientation="vertical">
        ${userBadge}
        ${viewSwitch}
        ${context.canManagePrivate ? `<button type="button" class="jn-toolbar-icon journalinator-private-admin"
          ${tooltipAttrs(t("JN.Private.AdminTitle"))}><i class="fa-solid fa-user-shield" aria-hidden="true"></i></button>` : ""}
      </aside>
      <div class="journalinator-body jn-format-notice-body">${privateIncompatibleNoticeHTML(t)}</div>`;
  }

  return `
    <aside class="journalinator-topbar journalinator-toolrail" role="toolbar" aria-orientation="vertical" aria-label="${t("JN.Toolbar.Title")}">
      <div class="jn-rail-canvas-wrap">
        ${userBadge}
        ${viewSwitch}
      </div>
      <div class="jn-toolbar-tools">
        ${renderToolbar({
          context,
          privateView,
          offline,
          directWrite: context.directWrite === true,
          incomingCount,
          creationName,
          creationSelectionId,
          filterAuthors,
          layoutFilter,
          selectionMode,
          excludeMainPins,
          selectBoardsOnly,
          sharedPinActive,
          privatePinActive,
          searchPanel: renderSearchBox({
            privateView, query, authors: context.authors, filterAuthors, layoutFilter
          }),
          query
        })}
      </div>
    </aside>
    ${historyTools}
    <div class="jn-filter-indicator jn-filter-pill" role="status" aria-live="polite" hidden>
      <span class="jn-filter-pill-text"></span>
      <button type="button" class="jn-filter-pill-clear">${t("JN.Find.Clear")}</button>
    </div>
    <div class="jn-placement-chip" role="status" hidden>
      <span class="jn-placement-chip-text"></span>
      <button type="button" class="jn-placement-chip-cancel">${t("JN.Creation.CancelPlacement")}</button>
    </div>
    ${privateView ? `<div class="jn-private-chip" role="status">
      <i class="fa-solid fa-lock" aria-hidden="true"></i>
      <span>${t("JN.Private.Chip")}</span>
    </div>` : ""}
    ${!privateView && !context.sharedWritable ? noGmBannerHTML(t, context.directWrite) : ""}
    ${privateView && incomingCount ? `<button type="button" class="jn-transfer-banner journalinator-transfer-banner${offline ? " disabled" : ""}"
      ${offline ? "disabled" : ""}>
      <i class="fa-solid fa-inbox" aria-hidden="true"></i>
      ${t("JN.Transfer.InboxBanner", { count: incomingCount })}
    </button>` : ""}
    ${privateView ? privateBodyHTML(context, canvasOverlay) : `<div class="journalinator-body">
      <div class="journalinator-canvas-slot">${canvasOverlay}</div>
    </div>`}
    ${privateView && !context.privatePage ? "" : renderBoardMapHTML()}
    <div class="jn-transfer-popover journalinator-transfer-send" role="dialog"
      aria-labelledby="jn-transfer-send-title" hidden></div>
    ${privateView ? `
      <div class="jn-transfer-popover journalinator-transfer-inbox-panel" role="dialog"
        aria-labelledby="jn-transfer-inbox-title" hidden></div>` : ""}
  `;
}

export function createShellController(host) {
  function bindViewSwitch(root) {
    const viewMenu = root.querySelector(".jn-view-menu");
    viewMenu?.addEventListener("toggle", () => { host._viewMenuOpen = viewMenu.open; });
    root.querySelectorAll(".jn-view-option").forEach(option => {
      option.addEventListener("click", async () => {
        const next = option.dataset.view === "private" ? "private" : "shared";
        option.closest("details")?.removeAttribute("open");
        host._viewMenuOpen = false;
        if (next === host._currentView()) return;
        if (host._currentView() === "shared") {
          if (host._sharedEditor().isEditing()) {
            try {
              await host._sharedEditor().suspend();
            } catch (error) {
              console.error("Journalinator: shared editor did not suspend", error);
            }
          }
        } else {
          if (host._privateEditor().isEditing) {
            try {
              await host._privateEditor().close();
            } catch (error) {
              console.error("Journalinator: private editor did not close", error);
            }
            if (host._privateEditor().isEditing) return;
          }
        }
        host._setView(next);
        const previousView = next === "private" ? "shared" : "private";
        host._sharedCanvas().closePinPopover?.();
        host._privateWorkspace().canvas.closePinPopover?.();
        host._resetAppearancePanel();
        host._saveFindState?.(previousView);
        host._applyFindState?.(next);
        host._switcherOpen = false;
        host._switcherHighlight = 0;
        host._sharedCanvas().cancelLinkTool();
        host._privateWorkspace().canvas.cancelLinkTool();
        for (const canvas of [host._sharedCanvas(),host._privateWorkspace().canvas]) {
          canvas.cancelNotePlacement();
          canvas.visualBoards.deactivate();
          canvas.input.cancelPinInteraction();
        }
        host._sharedCanvas().deactivatePinTool();
        host._privateWorkspace().canvas.deactivatePinTool();
        host.render();
      });
    });
  }

  function bindPrivateActions(root) {
    root.querySelector(".jn-view-rename")?.addEventListener("click", async event => {
      event.stopPropagation();
      const page = privateStore.findActive(game.user.id);
      if (!page) return;
      const name = await foundry.applications.api.DialogV2.prompt({
        window: { title: t("JN.Private.RenameWorkspace") },
        content: `<input type="text" name="value" autofocus value="${foundry.utils.escapeHTML(page.name)}" maxlength="100">`,
        ok: { label: t("JN.Common.Save"), callback: (event, button) => button.form.elements.value.value.trim() },
        rejectClose: false
      });
      if (!name) return;
      try {
        await privateStore.rename(page, name);
        // Keep the view picker open through the rerender so the renamed canvas stays reachable.
        host._viewMenuOpen = true;
        await host.render();
        host.element?.querySelector?.(".jn-view-menu summary")?.focus?.({ preventScroll: true });
      } catch (err) { ui.notifications?.warn(err.message); }
    });
    root.querySelector(".jn-view-create")?.addEventListener("click", event => {
      event.stopPropagation();
      event.currentTarget.closest("details")?.removeAttribute("open");
      host._viewMenuOpen = false;
      if (!game.users.activeGM) return ui.notifications?.warn(t("JN.Private.NeedGM"));
      requestWrite({ type: "privateCreate" });
    });
    root.querySelector(".jn-private-create")?.addEventListener("click", () => {
      if (!game.users.activeGM) return ui.notifications?.warn(t("JN.Private.NeedGM"));
      requestWrite({ type: "privateCreate" });
    });
    root.querySelector(".jn-private-accept")?.addEventListener("click", async () => {
      if (!game.users.activeGM) return ui.notifications?.warn(t("JN.Private.NeedGM"));
      const editor = host._privateEditor?.();
      if (editor?.isEditing) {
        try {
          await editor.close();
        } catch (error) {
          console.error("Journalinator: private editor did not close before accepting the desk offer", error);
        }
        if (editor.isEditing) return;
      }
      requestWrite({ type: "privateAccept" });
    });
    root.querySelector(".jn-private-decline")?.addEventListener("click", () => {
      if (!game.users.activeGM) return ui.notifications?.warn(t("JN.Private.NeedGM"));
      requestWrite({ type: "privateDecline" });
    });
  }

  return { bindViewSwitch, bindPrivateActions };
}
