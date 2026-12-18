/**
 * Journal app transfer surfaces.
 *
 * Owns the shared sendable-id filter, pending incoming transfer summaries, drop warnings, the
 * private-transfer applied notices, the selection Send/Fit control state and the send/inbox
 * popovers (open, close, Escape/outside dismissal and their per-render listeners). The
 * controller reads the host's documented seams (`_currentView`, `_sharedCanvas`,
 * `_privateWorkspace`, `_noteLocked`, `_sharedWritable`, `_warnIncompatible`, `_warnLocked`)
 * and never touches another module's private class fields.
 */
import { sendNoteToChat, sharedChatNote } from "../../chat.mjs";
import { t } from "../../i18n.mjs";
import { requestEditReply, requestWrite } from "../../socket.mjs";
import { notesStore } from "../../store/notes-store.mjs";
import { privateStore } from "../../store/private-store.mjs";
import { countSharedTransferDrops, countTransferDrops } from "../../private-transfer.mjs";
import { directEditBlocked } from "../../socket/direct-editor.mjs";
import { isDirectWriteMode } from "../../store/write-mode.mjs";
import { noteSearchLabel } from "../note-search.mjs";

export function createTransferController(host) {
  let transferDismiss = null;
  let transferInspector = null;

  const publicationPrefix = `journalinator.publish.v1:${game.world?.id ?? ""}:${game.user?.id ?? ""}:`;
  const offerPrefix = `journalinator.offer.v1:${game.world?.id ?? ""}:${game.user?.id ?? ""}:`;
  function publicationKey(pageId, noteIds) {
    return `${publicationPrefix}${pageId}:${[...noteIds].sort().join(",")}`;
  }
  function publicationIntent(pageId, noteIds) {
    const key = publicationKey(pageId, noteIds);
    try {
      const saved = JSON.parse(globalThis.sessionStorage?.getItem(key) ?? "null");
      if (saved?.operationId) return { key, operationId: saved.operationId };
    } catch { /* Start a fresh intent when storage is corrupt. */ }
    const operationId = `${foundry.utils.randomID()}${foundry.utils.randomID()}`.slice(0, 32);
    try { globalThis.sessionStorage?.setItem(key, JSON.stringify({ operationId })); }
    catch { /* The current session can still retry while open. */ }
    return { key, operationId };
  }
  function completePublication(operationId) {
    const storage = globalThis.sessionStorage;
    if (!storage) return;
    try {
      for (let index = storage.length - 1; index >= 0; index--) {
        const key = storage.key(index);
        if (!key?.startsWith(publicationPrefix)) continue;
        if (JSON.parse(storage.getItem(key) ?? "null")?.operationId === operationId) {
          storage.removeItem(key);
        }
      }
    } catch { /* The server receipt still prevents a duplicate publication. */ }
  }
  function offerIntent(pageId, noteIds, toUserId) {
    const key = `${offerPrefix}${pageId}:${toUserId}:${[...noteIds].sort().join(",")}`;
    try {
      const saved = JSON.parse(globalThis.sessionStorage?.getItem(key) ?? "null");
      if (saved?.operationId) return saved.operationId;
    } catch { /* Start a fresh intent when storage is corrupt. */ }
    const operationId = `${foundry.utils.randomID()}${foundry.utils.randomID()}`.slice(0, 32);
    try { globalThis.sessionStorage?.setItem(key, JSON.stringify({ operationId })); }
    catch { /* The sender can still retry while this page remains open. */ }
    return operationId;
  }
  function completeOffer(operationId) {
    const storage = globalThis.sessionStorage;
    if (!storage) return;
    try {
      for (let index = storage.length - 1; index >= 0; index--) {
        const key = storage.key(index);
        if (key?.startsWith(offerPrefix)
            && JSON.parse(storage.getItem(key) ?? "null")?.operationId === operationId) {
          storage.removeItem(key);
        }
      }
    } catch { /* The durable offer receipt still prevents a duplicate. */ }
  }

  /** Update an icon button's tooltip/accessible name after a selection change without re-rendering. */
  function setIconLabel(button, label) {
    if (!button) return;
    const text = foundry.utils.escapeHTML(String(label ?? ""));
    if (game.tooltip) {
      button.dataset.tooltip = text;
      button.dataset.tooltipDirection = "DOWN";
      button.removeAttribute("title");
    } else {
      button.title = String(label ?? "");
    }
    button.setAttribute("aria-label", text);
  }

  /**
   * Selection changes are canvas-local (no app re-render), so the fit/send controls are updated
   * in place. The fit label switches between "all" and "selection". Each Send button stays
   * disabled until its source canvas has a sendable selection, an active GM is online and at
   * least one destination exists for that source.
   */
  function syncSelectionControls() {
    const root = host.element;
    if (!root) return;
    const sharedSelected = host._sharedCanvas()?.getSelectedNoteIds?.().length ?? 0;
    const privateSelected = host._privateWorkspace()?.getSelectedNoteIds?.().length ?? 0;
    const sharedFit = root.querySelector(".journalinator-fit");
    const privateFit = root.querySelector(".journalinator-private-fit");
    if (sharedFit) {
      setIconLabel(sharedFit, t(sharedSelected
        ? "JN.TopBar.FitSelection" : "JN.TopBar.FitAll"));
    }
    if (privateFit) {
      setIconLabel(privateFit, t(privateSelected
        ? "JN.TopBar.FitSelection" : "JN.TopBar.FitAll"));
    }
    const offline = !game.users?.activeGM;
    const noteSend = root.querySelector('.jn-note-controls [data-action="send"]');
    const privateSend = host._currentView() === "private" ? noteSend : null;
    if (privateSend) {
      const page = host._privateWorkspace()?.page;
      const canSend = (!offline || isDirectWriteMode()) && !!page && privateSelected > 0
        && (!isDirectWriteMode() || !!host._sharedWritable?.());
      privateSend.disabled = !canSend;
      privateSend.classList.toggle("disabled", !canSend);
      setIconLabel(privateSend, offline && !isDirectWriteMode()
        ? t("JN.Private.NeedGM")
        : (!page
          ? t("JN.Transfer.NoPrivateSpace")
          : (!privateSelected ? t("JN.Transfer.SelectNotes")
            : isDirectWriteMode() && !host._sharedWritable?.()
              ? t("JN.Notices.Incompatible") : t("JN.Transfer.SendTo"))));
    }

    const sharedSend = host._currentView() === "shared" ? noteSend : null;
    if (sharedSend) {
      const selection = host._sharedCanvas()?.getSelectedNoteIds?.() ?? [];
      const locked = selection.some(id => host._noteLocked(id))
        || (isDirectWriteMode() && directEditBlocked(selection));
      const sendable = locked ? [] : sharedSendableIds(selection);
      const hasOtherUser = [...(game.users ?? [])].some(user => user && user.id !== game.user.id);
      const ownDestination = !!privateStore.findActive(game.user.id);
      const hasDestination = isDirectWriteMode() ? ownDestination : hasOtherUser || ownDestination;
      const writeBlocked = !notesStore.getSchemaStatus().current;
      const canChat = selection.length === 1 && !!sharedChatNote(selection[0]);
      const canSend = canChat || ((!offline || isDirectWriteMode()) && !writeBlocked
        && sendable.length > 0 && hasDestination);
      sharedSend.disabled = !canSend;
      sharedSend.classList.toggle("disabled", !canSend);
      setIconLabel(sharedSend, canChat ? t("JN.Transfer.SendTo") : offline && !isDirectWriteMode()
        ? t("JN.Private.NeedGM")
        : (writeBlocked
          ? t("JN.Notices.Incompatible")
          : (locked
            ? t("JN.Transfer.Locked")
            : (!sendable.length
              ? t("JN.Transfer.SelectNotes")
              : (!hasDestination ? t(isDirectWriteMode()
                ? "JN.Transfer.NoPrivateSpace" : "JN.Transfer.NoRecipients") : t("JN.Transfer.SendTo"))))));
    }
  }

  /** Live shared note ids from a selection. Locked notes are rejected by the caller. */
  function sharedSendableIds(ids) {
    const requested = (Array.isArray(ids) ? ids : []).filter(id => typeof id === "string" && id);
    return requested.filter(id => {
      const page = notesStore.getSharedPage(id);
      return !!page && !page.system.deleted;
    });
  }

  /** Minimal, payload-free view of this client's pending incoming transfers. */
  function pendingIncoming() {
    const userId = game.user?.id;
    if (!userId) return [];
    return privateStore.pendingTransfers(userId)
      .filter(record => record && record.toUserId === userId)
      .map(record => {
        const titles = Array.isArray(record.summary?.titles)
          ? record.summary.titles.filter(title => typeof title === "string").slice(0, 20)
          : [];
        return {
          id: record.id,
          fromUserId: record.fromUserId,
          fromName: game.users.get(record.fromUserId)?.name ?? t("JN.Common.Unknown"),
          count: Number.isFinite(record.summary?.count) ? record.summary.count : titles.length,
          titles,
          createdAt: Number.isFinite(record.createdAt) ? record.createdAt : 0
        };
      });
  }

  /** Summarises links/route waypoints the GM had to drop while copying. */
  function transferDropWarning(message) {
    const links = Number.isFinite(message?.droppedLinks) ? message.droppedLinks : 0;
    const waypoints = Number.isFinite(message?.droppedWaypoints) ? message.droppedWaypoints : 0;
    const parts = [];
    if (links > 0) parts.push(t("JN.Transfer.LinksDropped", { count: links }));
    if (waypoints > 0) parts.push(t("JN.Transfer.WaypointsDropped", { count: waypoints }));
    return parts.join(" ");
  }

  /** Success notices for cross-user copies; deliberately never pushes an undo entry. */
  function onPrivateTransferApplied(message) {
    if (message?.kind === "publish" && message.action === "published") {
      completePublication(message.operationId);
      ui.notifications?.info(t("JN.Transfer.ImportedSelf", { count: message.count ?? 0 }));
      return;
    }
    if (!message || message.kind !== "privateTransfer") return;
    const count = Number.isFinite(message.count) ? message.count : 0;
    const dropped = transferDropWarning(message);
    if (message.action === "sent") {
      completeOffer(message.operationId);
      const name = game.users.get(message.toUserId)?.name ?? t("JN.Common.Unknown");
      ui.notifications?.info(t("JN.Transfer.SendSuccess", { count, name }));
      if (dropped) ui.notifications?.warn(dropped);
      return;
    }
    if (message.action === "imported") {
      completeOffer(message.operationId);
      ui.notifications?.info(t("JN.Transfer.ImportedSelf", { count }));
      if (dropped) ui.notifications?.warn(dropped);
      if (host._currentView() === "private") host.render();
      return;
    }
    if (message.action === "accepted") {
      ui.notifications?.info(t("JN.Transfer.Accepted", { count }));
      if (dropped) ui.notifications?.warn(dropped);
      // An accepted copy may have created this user's private page, so rebuild the private view.
      if (host._currentView() === "private") host.render();
      return;
    }
    if (message.action === "declined") {
      ui.notifications?.info(t("JN.Transfer.Declined", { count }));
      if (host._currentView() === "private") host.render();
    }
  }

  function closePanels(root = host.element) {
    for (const panel of root?.querySelectorAll?.(".jn-transfer-popover") ?? []) panel.hidden = true;
    for (const button of root?.querySelectorAll?.(
      ".journalinator-private-send, .journalinator-shared-send, .jn-shared-send, "
      + '.jn-note-controls [data-action="send"], .journalinator-private-inbox, .journalinator-transfer-banner'
    ) ?? []) button.setAttribute("aria-expanded", "false");
    transferInspector?.release("send");
    transferInspector = null;
    transferDismiss?.();
    transferDismiss = null;
  }

  /** Shows one screen-space transfer panel and installs Escape/outside-click dismissal. */
  function showPanel(panel, trigger, rightInspector = null) {
    if (!panel) return;
    closePanels();
    const inspector = trigger?.closest?.('.jn-right-inspector') ? rightInspector : null;
    panel.classList.toggle("jn-inspector-send-panel", Boolean(inspector));
    for (const property of ["width", "min-width", "max-width", "max-height", "left", "right", "top", "bottom"]) {
      panel.style.removeProperty(property);
    }
    panel.hidden = false;
    trigger?.setAttribute("aria-expanded", "true");
    if (inspector) {
      transferInspector = inspector;
      inspector.activate("send", { panel, trigger, close: () => closePanels() });
      const target = panel.querySelector("select:not([disabled]), button:not(.jn-transfer-close):not([disabled])");
      target?.focus?.({ preventScroll: true });
      return;
    }
    const doc = panel.ownerDocument;
    const dismiss = event => {
      if (event.type === "keydown") {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        closePanels();
        trigger?.focus?.();
        return;
      }
      if (panel.contains(event.target) || trigger?.contains?.(event.target)) return;
      closePanels();
    };
    doc.addEventListener("pointerdown", dismiss, true);
    doc.addEventListener("keydown", dismiss, true);
    transferDismiss = () => {
      doc.removeEventListener("pointerdown", dismiss, true);
      doc.removeEventListener("keydown", dismiss, true);
    };
    const focusTarget = panel.querySelector("select:not([disabled])") ?? panel.querySelector("button, input");
    focusTarget?.focus?.();
  }

  /**
   * Sender popover, source-aware: the private workspace offers the Main Canvas plus other users,
   * while the shared canvas offers each user's private canvas (including the sender's own when an
   * active private page exists). Every path creates an independent copy and leaves the source.
   */
  function openSendPanel(root, trigger = null, noteId = null, sourceView = host._currentView()) {
    const panel = root.querySelector(".journalinator-transfer-send");
    if (!panel) return;
    if (!panel.hidden) return closePanels(root);

    const sharedSource = sourceView === "shared";
    const requested = noteId
      ? [noteId]
      : (sharedSource
        ? host._sharedCanvas().getSelectedNoteIds()
        : host._privateWorkspace().getSelectedNoteIds());
    const canChat = sharedSource && requested.length === 1
      && host._sharedCanvas().getSelectedNoteIds().length === 1
      && !!sharedChatNote(requested[0]);
    const copyBlocked = (!game.users?.activeGM && !isDirectWriteMode())
      || (sharedSource && requested.some(id => host._sharedCanvas()?.isNoteLocked?.(id)))
      || (sharedSource && isDirectWriteMode() && directEditBlocked(requested));
    if (!game.users?.activeGM && !isDirectWriteMode() && !canChat) {
      return ui.notifications?.warn(t("JN.Private.NeedGM"));
    }
    const sourceCanvas = sharedSource ? host._sharedCanvas() : host._privateWorkspace().canvas;
    sourceCanvas?.selectionBar?.collapseSections();
    sourceCanvas?.inspector?.closePopover();
    sourceCanvas?.contextMenuController?.close();
    let selected;
    let titles;
    let drops;
    let options;

    if (sharedSource) {
      if (!notesStore.getSchemaStatus().current) {
        return ui.notifications?.warn(t("JN.Notices.Incompatible"));
      }
      if (!canChat && (requested.some(id => host._sharedCanvas()?.isNoteLocked?.(id))
          || (isDirectWriteMode() && directEditBlocked(requested)))) {
        return ui.notifications?.warn(t("JN.Lock.LockedAction"));
      }
      selected = sharedSendableIds(requested);
      if (!selected.length) {
        return ui.notifications?.warn(requested.length
          ? t("JN.Transfer.Unavailable") : t("JN.Transfer.None"));
      }
      if (selected.length < requested.length) {
        ui.notifications?.warn(t("JN.Transfer.Unavailable"));
      }
      const ownPage = privateStore.findActive(game.user.id);
      const recipients = (isDirectWriteMode() ? [] : [...(game.users ?? [])])
        .filter(user => user && user.id !== game.user.id)
        .sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
      const details = user => [
        user.isGM ? t("JN.Transfer.GM") : "",
        user.active === false ? t("JN.Transfer.Offline") : ""
      ].filter(Boolean).join(", ");
      const selfOption = ownPage
        ? `<option value="__self__">${t("JN.Transfer.MyPrivateCanvas")}</option>` : "";
      options = selfOption + recipients.map(user => `<option value="${
        foundry.utils.escapeHTML(user.id)
      }">${foundry.utils.escapeHTML(user.name ?? user.id)}${
        details(user) ? ` (${foundry.utils.escapeHTML(details(user))})` : ""}</option>`).join("");
      // Keep the panel available as a plain explanation when the only direct destination is
      // missing. Single-note chat remains usable from the same panel.
      titles = selected
        .map(id => {
          const page = notesStore.getSharedPage(id);
          return page ? noteSearchLabel(page) : "";
        })
        .filter(Boolean);
      drops = countSharedTransferDrops(notesStore.getSharedNotes(), selected);
    } else {
      const workspace = host._privateWorkspace();
      if (!workspace.page) return ui.notifications?.warn(t("JN.Transfer.NoPrivateSpace"));
      selected = requested.filter(id => workspace.workspace?.notes?.[id]);
      if (!selected.length) return ui.notifications?.warn(t("JN.Transfer.None"));
      const recipients = (isDirectWriteMode() ? [] : [...(game.users ?? [])])
        .filter(user => user && user.id !== game.user.id)
        .sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
      const details = user => [
        user.isGM ? t("JN.Transfer.GM") : "",
        user.active === false ? t("JN.Transfer.Offline") : ""
      ].filter(Boolean).join(", ");
      options = `<option value="__main__">${t("JN.Private.MainCanvas")}</option>`
        + recipients.map(user => `<option value="${foundry.utils.escapeHTML(user.id)}">${
          foundry.utils.escapeHTML(user.name ?? user.id)
        }${details(user) ? ` (${foundry.utils.escapeHTML(details(user))})` : ""}</option>`).join("");
      titles = selected
        .map(id => {
          const note = workspace.workspace?.notes?.[id];
          if (!note) return "";
          try {
            return noteSearchLabel(privateStore.noteView(workspace.page, note));
          } catch {
            return "";
          }
        })
        .filter(Boolean);
      drops = countTransferDrops(workspace.workspace, selected);
    }

    const destinationHint = !options
      ? t(sharedSource && isDirectWriteMode()
        ? "JN.Transfer.NoPrivateSpace" : "JN.Transfer.NoRecipients")
      : (!sharedSource && isDirectWriteMode() && !host._sharedWritable?.()
        ? t("JN.Notices.Incompatible") : "");
    const destinationBlocked = copyBlocked || !options
      || (!sharedSource && isDirectWriteMode() && !host._sharedWritable?.());
    const dropParts = [];
    if (drops.droppedLinks > 0) {
      dropParts.push(t("JN.Transfer.LinksDropped", { count: drops.droppedLinks }));
    }
    if (drops.droppedWaypoints > 0) {
      dropParts.push(t("JN.Transfer.WaypointsDropped", { count: drops.droppedWaypoints }));
    }
    const dropWarning = dropParts.length
      ? `<p class="jn-transfer-warning jn-transfer-drops">${dropParts.join(" ")}</p>` : "";
    const copyHint = sharedSource
      ? t("JN.Transfer.SharedCopyHint") : t("JN.Transfer.CopyHint");
    const copyOnly = sharedSource
      ? t("JN.Transfer.SharedCopyOnly") : t("JN.Transfer.CopyOnly");
    panel.innerHTML = `
      <div class="jn-transfer-head">
        <h4 id="jn-transfer-send-title">${t("JN.Transfer.Title")}</h4>
        <button type="button" class="jn-transfer-close" aria-label="${t("JN.Common.Close")}">×</button>
      </div>
      ${canChat ? `<button type="button" class="jn-transfer-chat"><i class="fa-solid fa-comment" aria-hidden="true"></i> ${t("JN.Chat.ToChat")}</button>` : ""}
      <label class="jn-transfer-field"><span>${t("JN.Transfer.Recipient")}</span>
        <select class="jn-transfer-recipient" ${destinationBlocked ? "disabled" : ""}>${options}</select>
      </label>
      ${destinationHint ? `<p class="jn-transfer-warning jn-transfer-destination-hint">${destinationHint}</p>` : ""}
      <p class="jn-transfer-count">${t("JN.Transfer.SelectedCount", { count: selected.length })}</p>
      ${titles.length ? `<p class="jn-transfer-titles">${titles.map(foundry.utils.escapeHTML).join(", ")}</p>` : ""}
      <p class="jn-transfer-hint">${copyHint}</p>
      <p class="jn-transfer-hint">${copyOnly}</p>
      <p class="jn-transfer-warning">${t("JN.Transfer.LinksWarning")}</p>
      ${dropWarning}
      <div class="jn-transfer-actions">
        <button type="button" class="jn-transfer-cancel">${t("JN.Common.Cancel")}</button>
        <button type="button" class="jn-transfer-confirm" ${destinationBlocked ? "disabled" : ""}>${t("JN.Transfer.Send")}</button>
      </div>`;
    panel.querySelector(".jn-transfer-chat")?.addEventListener("click", async event => {
      const ids = host._sharedCanvas().getSelectedNoteIds();
      if (host._currentView() !== "shared" || ids.length !== 1 || ids[0] !== requested[0]) {
        closePanels(root);
        return;
      }
      event.currentTarget.disabled = true;
      try {
        await sendNoteToChat(ids[0]);
        closePanels(root);
      } catch (error) {
        console.error("Journalinator: note could not be sent to chat", error);
        ui.notifications?.warn(t("JN.Chat.SendFailed"));
        const button = panel.querySelector(".jn-transfer-chat");
        if (button) button.disabled = false;
      }
    });
    panel.querySelector(".jn-transfer-close")?.addEventListener("click", () => closePanels(root));
    panel.querySelector(".jn-transfer-cancel")?.addEventListener("click", () => closePanels(root));
    panel.querySelector(".jn-transfer-confirm")?.addEventListener("click", () => {
      const toUserId = panel.querySelector(".jn-transfer-recipient")?.value;
      if (!toUserId) return;
      if (sharedSource) {
        const request = {
          type: "sendSharedToPrivate",
          toUserId: toUserId === "__self__" ? game.user.id : toUserId,
          noteIds: selected,
          operationId: offerIntent("shared", selected,
            toUserId === "__self__" ? game.user.id : toUserId)
        };
        if (isDirectWriteMode()) {
          void requestEditReply(request).then(result => {
            if (result?.type === "privateTransferApplied") onPrivateTransferApplied(result);
          });
        } else requestWrite(request);
        closePanels(root);
        return;
      }
      if (toUserId === "__main__") {
        if (!host._sharedWritable()) {
          if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
          else host._warnIncompatible();
          return;
        }
        // One batch import so links between the selected notes are remapped together and
        // threads/activity are counted once.
        const pageId = host._privateWorkspace()?.page?.id;
        if (!pageId) return;
        const intent = publicationIntent(pageId, selected);
        if (isDirectWriteMode()) {
          void requestEditReply({ type: "publishPrivateNotes", noteIds: selected,
            operationId: intent.operationId }).then(result => {
              if (result?.type !== "publishApplied") return;
              completePublication(intent.operationId);
              ui.notifications?.info(t("JN.Transfer.ImportedSelf", { count: result.count ?? 0 }));
            });
        } else {
          requestWrite({ type: "publishPrivateNotes", noteIds: selected,
            operationId: intent.operationId });
        }
        closePanels(root);
        return;
      }
      if (!game.users?.activeGM) return ui.notifications?.warn(t("JN.Private.NeedGM"));
      // No optimistic notice: the active GM's writeApplied acknowledgement is the only success.
      const pageId = host._privateWorkspace()?.page?.id;
      if (!pageId) return;
      requestWrite({ type: "sendPrivateTransfer", toUserId, noteIds: selected,
        operationId: offerIntent(pageId, selected, toUserId) });
      closePanels(root);
    });
    const fallbackTrigger = sharedSource
      ? (root.querySelector(".jn-shared-send") ?? root.querySelector(".journalinator-shared-send"))
      : root.querySelector(".jn-private-send");
    showPanel(panel, trigger ?? fallbackTrigger, sourceCanvas?.rightInspector);
  }

  /** Recipient inbox: every pending copy addressed to this user, with Accept/Decline. */
  function openInboxPanel(root, trigger = null) {
    const panel = root.querySelector(".journalinator-transfer-inbox-panel");
    if (!panel) return;
    if (!game.users?.activeGM) return ui.notifications?.warn(t("JN.Private.NeedGM"));
    if (!panel.hidden) return closePanels(root);
    const incoming = pendingIncoming();
    const items = incoming.map(item => {
      const date = item.createdAt
        ? new Date(item.createdAt).toLocaleDateString(game.i18n?.lang || undefined)
        : "—";
      return `
        <article class="jn-transfer-item" data-transfer-id="${foundry.utils.escapeHTML(item.id)}">
          <div class="jn-transfer-from">${t("JN.Transfer.Incoming", {
            name: foundry.utils.escapeHTML(item.fromName)
          })}</div>
          <div class="jn-transfer-meta">${t("JN.Transfer.ItemMeta", {
            count: item.count, date: foundry.utils.escapeHTML(date)
          })}</div>
          ${item.titles.length ? `<div class="jn-transfer-titles">${
            item.titles.map(foundry.utils.escapeHTML).join(", ")
          }</div>` : ""}
          <div class="jn-transfer-item-actions">
            <button type="button" class="jn-transfer-decline" data-transfer-id="${foundry.utils.escapeHTML(item.id)}">${t("JN.Transfer.Decline")}</button>
            <button type="button" class="jn-transfer-accept" data-transfer-id="${foundry.utils.escapeHTML(item.id)}">${t("JN.Transfer.Accept")}</button>
          </div>
        </article>`;
    }).join("");
    panel.innerHTML = `
      <div class="jn-transfer-head">
        <h4 id="jn-transfer-inbox-title">${t("JN.Transfer.Inbox")}</h4>
        <button type="button" class="jn-transfer-close" aria-label="${t("JN.Common.Close")}">×</button>
      </div>
      <div class="jn-transfer-list">${items || `<p class="jn-transfer-empty">${t("JN.Transfer.InboxEmpty")}</p>`}</div>`;
    panel.querySelector(".jn-transfer-close")?.addEventListener("click", () => closePanels(root));
    panel.querySelectorAll(".jn-transfer-accept, .jn-transfer-decline").forEach(button => {
      button.addEventListener("click", () => {
        const transferId = button.dataset.transferId;
        if (!transferId) return;
        // Pending stays visible until the GM acknowledges; no optimistic removal or notice.
        requestWrite({
          type: button.classList.contains("jn-transfer-accept")
            ? "acceptPrivateTransfer" : "declinePrivateTransfer",
          transferId
        });
      });
    });
    showPanel(panel, trigger ?? root.querySelector(".journalinator-private-inbox"));
  }

  /** Per-render send/inbox/banner listeners, installed in the original order. */
  function bind(root) {
    root.querySelector(".journalinator-private-send")?.addEventListener("click", event => {
      openSendPanel(root, event.currentTarget, null, "private");
    });
    root.querySelector(".journalinator-shared-send")?.addEventListener("click", event => {
      openSendPanel(root, event.currentTarget, null, "shared");
    });
    root.querySelector(".journalinator-private-inbox")?.addEventListener("click", event => {
      openInboxPanel(root, event.currentTarget);
    });
    root.querySelector(".journalinator-transfer-banner")?.addEventListener("click", event => {
      // Pass the banner itself as the trigger: the dismiss listener must recognise it as part of
      // the open panel, or pointerdown closes the panel and this click reopens it immediately.
      openInboxPanel(root, event.currentTarget);
    });
  }

  return {
    setIconLabel,
    syncSelectionControls,
    sharedSendableIds,
    pendingIncoming,
    transferDropWarning,
    onPrivateTransferApplied,
    closePanels,
    showPanel,
    openSendPanel,
    openInboxPanel,
    bind
  };
}
