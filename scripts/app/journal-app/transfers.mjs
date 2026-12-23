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
import { isDirectWriteMode, isParticipatingPlayer } from "../../store/write-mode.mjs";
import { noteSearchLabel } from "../note-search.mjs";

export function createTransferController(host) {
  let transferDismiss = null;
  let transferInspector = null;
  let lastInboxSignature = null;
  const inboxBusy = new WeakMap();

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

  /** Validated direct peers for the current provisioned, active player, sorted by name. */
  function directPeerRecipients() {
    if (!isDirectWriteMode() || !game.user?.id) return [];
    let ownOutbox = null;
    try { ownOutbox = privateStore.directOutbox(game.user.id); } catch { ownOutbox = null; }
    if (!ownOutbox) return [];
    let descriptors = [];
    try { descriptors = privateStore.eligibleOutboxRecipients(); } catch { descriptors = []; }
    const seen = new Set();
    const recipients = [];
    for (const descriptor of Array.isArray(descriptors) ? descriptors : []) {
      const userId = descriptor?.userId;
      if (typeof userId !== "string" || !userId || userId === game.user.id || seen.has(userId)) {
        continue;
      }
      const user = game.users?.get?.(userId);
      if (!user || user.id !== userId || user.isGM || !isParticipatingPlayer(user)) continue;
      seen.add(userId);
      recipients.push(user);
    }
    return recipients.sort((left, right) =>
      String(left.name ?? left.id).localeCompare(String(right.name ?? right.id)));
  }

  function recipientDetails(user) {
    return [
      user.isGM ? t("JN.Transfer.GM") : "",
      user.active === false ? t("JN.Transfer.Offline") : ""
    ].filter(Boolean).join(", ");
  }

  function recipientOptions(recipients) {
    const escape = foundry.utils.escapeHTML;
    return recipients.map(user => {
      const details = recipientDetails(user);
      return `<option value="${escape(user.id)}">${escape(user.name ?? user.id)}${
        details ? ` (${escape(details)})` : ""}</option>`;
    }).join("");
  }

  function warnTransferFailure(result) {
    if (result?.type === "privateTransferRejected") {
      const message = typeof result.message === "string" && result.message.trim()
        ? result.message : t("JN.Transfer.Stale");
      ui.notifications?.warn(message);
      return;
    }
    ui.notifications?.warn(t("JN.Transfer.Stale"));
  }

  function refreshPrivateView() {
    if (host._currentView() !== "private") return;
    try {
      const pending = host.render?.();
      if (pending && typeof pending.catch === "function") {
        pending.catch(error => console.error("Journalinator: private view refresh failed", error));
      }
    } catch (error) {
      console.error("Journalinator: private view refresh failed", error);
    }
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
   * disabled until its source canvas has a sendable selection and at least one destination
   * exists for that source; the frozen relay path still requires an active GM.
   */
  function setButtonDisabled(button, disabled) {
    if (!button) return;
    button.disabled = disabled;
    button.setAttribute("aria-disabled", String(disabled));
    button.classList.toggle("disabled", disabled);
  }

  function syncSelectionControls() {
    const root = host.element;
    if (!root) return;
    const sharedCanvas = host._sharedCanvas();
    const privateWorkspace = host._privateWorkspace();
    const sharedSelection = sharedCanvas?.getSelectedNoteIds?.() ?? [];
    const privateSelection = privateWorkspace?.getSelectedNoteIds?.() ?? [];
    const sharedSelected = sharedSelection.length;
    const privateSelected = privateSelection.length;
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
    const directPeers = isDirectWriteMode() ? directPeerRecipients() : [];
    const privateSend = host._currentView() === "private" ? noteSend : null;
    if (privateSend) {
      const page = privateWorkspace?.page;
      const privateCanvas = privateWorkspace?.canvas;
      const privateReadOnly = privateCanvas?.readOnly === true;
      const privateLocked = privateSelection.some(id =>
        privateCanvas?.isNoteLocked?.(id) === true);
      const canPublish = !!host._sharedWritable?.();
      const canSend = (!offline || isDirectWriteMode()) && !!page && privateSelected > 0
        && !privateReadOnly && !privateLocked
        && (!isDirectWriteMode() || canPublish || directPeers.length > 0);
      setButtonDisabled(privateSend, !canSend);
      setIconLabel(privateSend, offline && !isDirectWriteMode()
        ? t("JN.Private.NeedGM")
        : (!page
          ? t("JN.Transfer.NoPrivateSpace")
          : (!privateSelected ? t("JN.Transfer.SelectNotes")
            : privateReadOnly
              ? t("JN.Selection.ReadOnly")
              : privateLocked
                ? t("JN.Selection.LockedGroup")
                : isDirectWriteMode() && !canPublish && !directPeers.length
                  ? t("JN.Notices.Incompatible") : t("JN.Transfer.SendTo"))));
    }

    const sharedSend = host._currentView() === "shared" ? noteSend : null;
    if (sharedSend) {
      const selection = sharedSelection;
      const sharedReadOnly = sharedCanvas?.readOnly === true;
      const locked = selection.some(id => host._noteLocked(id)
          || sharedCanvas?.isNoteLocked?.(id) === true)
        || (isDirectWriteMode() && directEditBlocked(selection));
      const sendable = locked ? [] : sharedSendableIds(selection);
      const hasOtherUser = [...(game.users ?? [])].some(user => user && user.id !== game.user.id);
      const ownDestination = !!privateStore.findActive(game.user.id);
      const hasDestination = isDirectWriteMode()
        ? ownDestination || directPeers.length > 0 : hasOtherUser || ownDestination;
      const writeBlocked = !notesStore.getSchemaStatus().current;
      const canChat = selection.length === 1 && !!sharedChatNote(selection[0]);
      const canSend = canChat || ((!offline || isDirectWriteMode()) && !writeBlocked
        && !sharedReadOnly && sendable.length > 0 && hasDestination);
      setButtonDisabled(sharedSend, !canSend);
      setIconLabel(sharedSend, canChat ? t("JN.Transfer.SendTo") : offline && !isDirectWriteMode()
        ? t("JN.Private.NeedGM")
        : (writeBlocked
          ? t("JN.Notices.Incompatible")
          : (sharedReadOnly
            ? t("JN.Selection.ReadOnly")
            : (locked
              ? t("JN.Transfer.Locked")
              : (!sendable.length
                ? t("JN.Transfer.SelectNotes")
                : (!hasDestination ? t(isDirectWriteMode()
                  ? "JN.Transfer.NoPrivateSpace" : "JN.Transfer.NoRecipients") : t("JN.Transfer.SendTo")))))));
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

  /** Minimal, payload-free incoming summaries for the current recipient only. */
  function readIncoming() {
    const userId = game.user?.id;
    if (!userId) return [];
    if (isDirectWriteMode()) {
      let records = [];
      try { records = privateStore.directInbox(userId); } catch { records = []; }
      return (Array.isArray(records) ? records : [])
        .filter(record => record && typeof record.id === "string" && record.id)
        .map(record => {
          const titles = Array.isArray(record.titles)
            ? record.titles.filter(title => typeof title === "string").slice(0, 20)
            : [];
          const fromUserId = typeof record.fromUserId === "string" && record.fromUserId
            ? record.fromUserId : record.senderId;
          return {
            id: record.id,
            fromUserId,
            fromName: game.users?.get?.(fromUserId)?.name ?? t("JN.Common.Unknown"),
            count: Number.isFinite(record.count) ? record.count : titles.length,
            titles,
            createdAt: Number.isFinite(record.createdAt) ? record.createdAt : 0,
            fingerprint: typeof record.fingerprint === "string" ? record.fingerprint : ""
          };
        });
    }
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

  function inboxSignature(items) {
    return JSON.stringify(items.map(item => [
      item.id, item.fingerprint ?? "", item.fromUserId, item.fromName,
      item.count, item.titles, item.createdAt
    ]));
  }

  /** Public badge/list input; receipt fingerprints stay internal to the panel snapshot. */
  function pendingIncoming() {
    const incoming = readIncoming();
    lastInboxSignature = inboxSignature(incoming);
    return incoming.map(item => ({
      id: item.id,
      fromUserId: item.fromUserId,
      fromName: item.fromName,
      count: item.count,
      titles: item.titles,
      createdAt: item.createdAt
    }));
  }

  function updateInboxBadge(root, count) {
    const button = root?.querySelector?.(".journalinator-private-inbox");
    if (button) {
      const label = count
        ? t("JN.Transfer.InboxCount", { count }) : t("JN.Transfer.Inbox");
      const text = foundry.utils.escapeHTML(String(label));
      if (game.tooltip) button.dataset.tooltip = text;
      else button.title = String(label);
      button.setAttribute("aria-label", text);
      let badge = button.querySelector(".jn-transfer-badge");
      if (count > 0) {
        if (!badge && button.ownerDocument) {
          badge = button.ownerDocument.createElement("span");
          badge.className = "jn-transfer-badge";
          badge.setAttribute("aria-hidden", "true");
          if (typeof button.append === "function") button.append(badge);
          else button.appendChild(badge);
        }
        if (badge) badge.textContent = String(count);
      } else badge?.remove?.();
    }
    const banner = root?.querySelector?.(".journalinator-transfer-banner");
    if (banner) {
      if (!count) banner.remove();
      else banner.innerHTML = `<i class="fa-solid fa-inbox" aria-hidden="true"></i>
      ${t("JN.Transfer.InboxBanner", { count })}`;
    }
  }

  /** Refresh the badge and an open inbox list in place from the current outbox state. */
  function refreshInbox(root = host.element) {
    if (!root) return;
    const incoming = readIncoming();
    const signature = inboxSignature(incoming);
    if (signature === lastInboxSignature) return;
    lastInboxSignature = signature;
    updateInboxBadge(root, incoming.length);
    const panel = root.querySelector?.(".journalinator-transfer-inbox-panel");
    if (panel && !panel.hidden) renderInboxContent(panel, incoming, root);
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
      refreshPrivateView();
      return;
    }
    if (message.action === "accepted") {
      ui.notifications?.info(t("JN.Transfer.Accepted", { count }));
      if (dropped) ui.notifications?.warn(dropped);
      // An accepted copy may have created this user's private page, so rebuild the private view.
      refreshPrivateView();
      return;
    }
    if (message.action === "declined") {
      ui.notifications?.info(t("JN.Transfer.Declined", { count }));
      refreshPrivateView();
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

  /** Keep a non-inspector transfer panel beside its trigger, clamped inside the app. */
  function positionTransferPanel(panel, trigger) {
    if (!panel || !trigger || typeof trigger.getBoundingClientRect !== "function") return;
    const anchor = trigger.getBoundingClientRect();
    if (!(anchor.width > 0 || anchor.height > 0)) return;
    const view = panel.ownerDocument?.defaultView;
    const parent = panel.offsetParent ?? panel.parentElement;
    const bounds = parent?.getBoundingClientRect?.();
    const hasBounds = bounds && bounds.width > 0 && bounds.height > 0;
    const appLeft = hasBounds ? bounds.left : 0;
    const appTop = hasBounds ? bounds.top : 0;
    const appRight = hasBounds ? bounds.right : (view?.innerWidth || 1024);
    const appBottom = hasBounds ? bounds.bottom : (view?.innerHeight || 768);
    const MARGIN = 8;
    const GAP = 8;
    panel.style.position = "fixed";
    panel.style.right = "auto";
    panel.style.bottom = "auto";
    panel.style.left = "0px";
    panel.style.top = "0px";
    const initial = panel.getBoundingClientRect();
    const sx = panel.offsetWidth > 0 && initial.width > 0 ? initial.width / panel.offsetWidth : 1;
    const sy = panel.offsetHeight > 0 && initial.height > 0 ? initial.height / panel.offsetHeight : 1;
    if (hasBounds) {
      panel.style.maxWidth = `${Math.max(0, appRight - appLeft - MARGIN * 2) / sx}px`;
    }
    const rect = panel.getBoundingClientRect();
    const width = rect.width || panel.offsetWidth || 340;
    const height = rect.height || panel.offsetHeight || 430;
    const rightSide = anchor.right + GAP;
    const leftSide = anchor.left - GAP - width;
    let left;
    if (rightSide + width <= appRight - MARGIN) left = rightSide;
    else if (leftSide >= appLeft + MARGIN) left = leftSide;
    else left = Math.max(appLeft + MARGIN, Math.min(anchor.left, appRight - MARGIN - width));
    const top = Math.max(appTop + MARGIN, Math.min(anchor.top, appBottom - MARGIN - height));
    panel.style.left = `${(left - rect.left) / sx}px`;
    panel.style.top = `${(top - rect.top) / sy}px`;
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
    positionTransferPanel(panel, trigger);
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

  function recheckSharedSend(selected) {
    if (host._currentView() !== "shared") return false;
    if (!notesStore.getSchemaStatus().current) {
      ui.notifications?.warn(t("JN.Notices.Incompatible"));
      return false;
    }
    if (selected.some(id => host._sharedCanvas()?.isNoteLocked?.(id)
        || host._noteLocked?.(id)
        || (isDirectWriteMode() && directEditBlocked([id])))) {
      ui.notifications?.warn(t("JN.Lock.LockedAction"));
      return false;
    }
    if (sharedSendableIds(selected).length !== selected.length) {
      ui.notifications?.warn(t("JN.Transfer.Unavailable"));
      return false;
    }
    return true;
  }

  function recheckPrivateSend(selected, openedPageId) {
    if (host._currentView() !== "private") return false;
    const workspace = host._privateWorkspace();
    if (!workspace?.page) {
      ui.notifications?.warn(t("JN.Transfer.NoPrivateSpace"));
      return false;
    }
    if (openedPageId && workspace.page.id !== openedPageId) {
      ui.notifications?.warn(t("JN.Transfer.Stale"));
      return false;
    }
    const notes = workspace.workspace?.notes ?? {};
    if (!selected.length || selected.some(id => !notes[id])) {
      ui.notifications?.warn(t("JN.Transfer.Unavailable"));
      return false;
    }
    if (isDirectWriteMode()) {
      let active = null;
      try { active = privateStore.findActive(game.user.id); } catch { active = null; }
      if (!active || active.id !== workspace.page.id) {
        ui.notifications?.warn(t("JN.Transfer.NoPrivateSpace"));
        return false;
      }
    }
    return true;
  }

  function recheckDirectRecipient(sharedSource, toUserId) {
    if (!isDirectWriteMode()) return true;
    if (toUserId === "__self__") {
      if (!sharedSource || !privateStore.findActive(game.user.id)) {
        ui.notifications?.warn(t("JN.Transfer.NoPrivateSpace"));
        return false;
      }
      return true;
    }
    if (toUserId === "__main__") return true;
    if (toUserId === game.user.id) {
      ui.notifications?.warn(t("JN.Transfer.Self"));
      return false;
    }
    if (!directPeerRecipients().some(user => user.id === toUserId)) {
      ui.notifications?.warn(t("JN.Transfer.NoRecipients"));
      return false;
    }
    return true;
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

    const direct = isDirectWriteMode();
    const sharedSource = sourceView === "shared";
    const requested = noteId
      ? [noteId]
      : (sharedSource
        ? host._sharedCanvas().getSelectedNoteIds()
        : host._privateWorkspace().getSelectedNoteIds());
    const canChat = sharedSource && requested.length === 1
      && host._sharedCanvas().getSelectedNoteIds().length === 1
      && !!sharedChatNote(requested[0]);
    const copyBlocked = (!game.users?.activeGM && !direct)
      || (sharedSource && requested.some(id => host._sharedCanvas()?.isNoteLocked?.(id)))
      || (sharedSource && direct && directEditBlocked(requested));
    if (!game.users?.activeGM && !direct && !canChat) {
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
    let openedPageId = null;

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
      const recipients = direct ? directPeerRecipients() : [...(game.users ?? [])]
        .filter(user => user && user.id !== game.user.id)
        .sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
      const selfOption = ownPage
        ? `<option value="__self__">${t("JN.Transfer.MyPrivateCanvas")}</option>` : "";
      options = selfOption + recipientOptions(recipients);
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
      openedPageId = workspace.page.id;
      selected = requested.filter(id => workspace.workspace?.notes?.[id]);
      if (!selected.length) return ui.notifications?.warn(t("JN.Transfer.None"));
      let recipients = [];
      let publication = true;
      if (direct) {
        publication = !!host._sharedWritable?.();
        recipients = directPeerRecipients();
      } else {
        recipients = [...(game.users ?? [])]
          .filter(user => user && user.id !== game.user.id)
          .sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
      }
      const mainOption = publication
        ? `<option value="__main__">${t("JN.Private.MainCanvas")}</option>` : "";
      options = mainOption + recipientOptions(recipients);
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

    const publishBlocked = !sharedSource && direct && !host._sharedWritable?.();
    const destinationHint = publishBlocked
      ? t("JN.Notices.Incompatible")
      : (!options
        ? t(sharedSource && direct ? "JN.Transfer.NoPrivateSpace" : "JN.Transfer.NoRecipients")
        : "");
    const destinationBlocked = copyBlocked || !options;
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
    const defaultCopyOnly = sharedSource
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
      <p class="jn-transfer-hint jn-transfer-copy-only">${defaultCopyOnly}</p>
      <p class="jn-transfer-warning">${t("JN.Transfer.LinksWarning")}</p>
      ${dropWarning}
      <div class="jn-transfer-actions">
        <button type="button" class="jn-transfer-cancel">${t("JN.Common.Cancel")}</button>
        <button type="button" class="jn-transfer-confirm" ${destinationBlocked ? "disabled" : ""}>${t("JN.Transfer.Send")}</button>
      </div>`;
    const recipientSelect = panel.querySelector(".jn-transfer-recipient");
    const copyOnlyHint = panel.querySelector(".jn-transfer-copy-only");
    const updateCopyOnlyHint = () => {
      if (!copyOnlyHint) return;
      const destination = recipientSelect?.value ?? "";
      copyOnlyHint.textContent = direct && destination
        && destination !== "__self__" && destination !== "__main__"
        ? t("JN.Transfer.PeerVisibility") : defaultCopyOnly;
    };
    recipientSelect?.addEventListener("change", updateCopyOnlyHint);
    updateCopyOnlyHint();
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
    let submitting = false;
    panel.querySelector(".jn-transfer-confirm")?.addEventListener("click", async () => {
      if (submitting) return;
      const confirm = panel.querySelector(".jn-transfer-confirm");
      const toUserId = panel.querySelector(".jn-transfer-recipient")?.value;
      if (!toUserId) return;
      if (!direct) {
        if (sharedSource) {
          const request = {
            type: "sendSharedToPrivate",
            toUserId: toUserId === "__self__" ? game.user.id : toUserId,
            noteIds: selected,
            operationId: offerIntent("shared", selected,
              toUserId === "__self__" ? game.user.id : toUserId)
          };
          requestWrite(request);
          closePanels(root);
          return;
        }
        if (toUserId === "__main__") {
          if (!host._sharedWritable()) {
            if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
            else host._warnIncompatible?.();
            return;
          }
          // One batch import so links between the selected notes are remapped together and
          // threads/activity are counted once.
          const pageId = host._privateWorkspace()?.page?.id;
          if (!pageId) return;
          const intent = publicationIntent(pageId, selected);
          requestWrite({ type: "publishPrivateNotes", noteIds: selected,
            operationId: intent.operationId });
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
        return;
      }
      submitting = true;
      if (confirm) confirm.disabled = true;
      let succeeded = false;
      try {
        if (sharedSource) {
          if (!recheckSharedSend(selected)) return;
          if (!recheckDirectRecipient(true, toUserId)) return;
          const targetId = toUserId === "__self__" ? game.user.id : toUserId;
          const request = {
            type: "sendSharedToPrivate",
            toUserId: targetId,
            noteIds: selected,
            operationId: offerIntent("shared", selected, targetId)
          };
          const result = await requestEditReply(request);
          const expected = targetId === game.user.id ? "imported" : "sent";
          if (result?.type === "privateTransferApplied"
              && result.kind === "privateTransfer" && result.action === expected) {
            onPrivateTransferApplied(result);
            succeeded = true;
            closePanels(root);
            return;
          }
          warnTransferFailure(result);
          return;
        }
        if (!recheckPrivateSend(selected, openedPageId)) return;
        if (toUserId === "__main__") {
          if (!host._sharedWritable()) {
            if (!game.users?.activeGM) ui.notifications?.warn(t("JN.Notices.NoGM"));
            else host._warnIncompatible?.();
            return;
          }
          // One batch import so links between the selected notes are remapped together and
          // threads/activity are counted once.
          const pageId = host._privateWorkspace()?.page?.id;
          if (!pageId) return;
          const intent = publicationIntent(pageId, selected);
          const result = await requestEditReply({ type: "publishPrivateNotes",
            noteIds: selected, operationId: intent.operationId });
          if (result?.type === "publishApplied") {
            completePublication(intent.operationId);
            ui.notifications?.info(t("JN.Transfer.ImportedSelf", { count: result.count ?? 0 }));
            succeeded = true;
            closePanels(root);
            return;
          }
          warnTransferFailure(result);
          return;
        }
        if (!recheckDirectRecipient(false, toUserId)) return;
        const result = await requestEditReply({
          type: "sendPrivateTransfer",
          toUserId,
          noteIds: selected,
          operationId: offerIntent(openedPageId, selected, toUserId)
        });
        if (result?.type === "privateTransferApplied"
            && result.kind === "privateTransfer" && result.action === "sent") {
          onPrivateTransferApplied(result);
          succeeded = true;
          closePanels(root);
          return;
        }
        warnTransferFailure(result);
      } catch (error) {
        console.error("Journalinator: direct transfer failed", error);
        ui.notifications?.warn(t("JN.Transfer.Stale"));
      } finally {
        submitting = false;
        if (!succeeded && panel.isConnected && confirm?.isConnected && !panel.hidden) {
          confirm.disabled = false;
        }
      }
    });
    const fallbackTrigger = sharedSource
      ? (root.querySelector(".jn-shared-send") ?? root.querySelector(".journalinator-shared-send"))
      : root.querySelector(".jn-private-send");
    showPanel(panel, trigger ?? fallbackTrigger, sourceCanvas?.rightInspector);
  }

  function busyInboxDecisions(panel) {
    let busy = inboxBusy.get(panel);
    if (!busy) {
      busy = new Set();
      inboxBusy.set(panel, busy);
    }
    return busy;
  }

  /** Render one inbox snapshot; buttons use only that snapshot's displayed offer token. */
  function renderInboxContent(panel, incoming, root) {
    const byId = new Map(incoming.map(item => [item.id, item]));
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
      </div>
      <div class="jn-transfer-list">${items || `<p class="jn-transfer-empty">${t("JN.Transfer.InboxEmpty")}</p>`}</div>`;
    panel.querySelectorAll(".jn-transfer-accept, .jn-transfer-decline").forEach(button => {
      button.addEventListener("click", async () => {
        const transferId = button.dataset.transferId;
        const item = byId.get(transferId);
        if (!transferId || !item || button.disabled) return;
        const accept = button.classList.contains("jn-transfer-accept");
        const action = accept ? "acceptPrivateTransfer" : "declinePrivateTransfer";
        if (!isDirectWriteMode()) {
          // Pending stays visible until the GM acknowledges; no optimistic removal or notice.
          requestWrite({ type: action, transferId });
          return;
        }
        const busy = busyInboxDecisions(panel);
        if (busy.has(transferId)) return;
        busy.add(transferId);
        const row = [...panel.querySelectorAll(".jn-transfer-accept, .jn-transfer-decline")]
          .filter(candidate => candidate.dataset.transferId === transferId);
        for (const candidate of row) candidate.disabled = true;
        let succeeded = false;
        try {
          const result = await requestEditReply({
            type: action,
            transferId: item.id,
            fingerprint: item.fingerprint
          });
          const expected = accept ? "accepted" : "declined";
          if (result?.type === "privateTransferApplied"
              && result.kind === "privateTransfer" && result.action === expected) {
            succeeded = true;
            onPrivateTransferApplied(result);
            refreshInbox(root);
          } else {
            warnTransferFailure(result);
          }
        } catch (error) {
          console.error("Journalinator: direct transfer decision failed", error);
          ui.notifications?.warn(t("JN.Transfer.Stale"));
        }
        busy.delete(transferId);
        if (!succeeded) {
          for (const candidate of row) {
            if (candidate.isConnected) candidate.disabled = false;
          }
        }
      });
    });
  }

  /** Recipient inbox: every pending copy addressed to this user, with Accept/Decline. */
  function openInboxPanel(root, trigger = null) {
    const panel = root.querySelector(".journalinator-transfer-inbox-panel");
    if (!panel) return;
    if (!isDirectWriteMode() && !game.users?.activeGM) {
      return ui.notifications?.warn(t("JN.Private.NeedGM"));
    }
    if (!panel.hidden) return closePanels(root);
    const incoming = readIncoming();
    lastInboxSignature = inboxSignature(incoming);
    renderInboxContent(panel, incoming, root);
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
    refreshInbox,
    transferDropWarning,
    onPrivateTransferApplied,
    closePanels,
    showPanel,
    openSendPanel,
    openInboxPanel,
    bind
  };
}
