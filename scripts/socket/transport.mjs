/**
 * Independent shared-writing transport.
 *
 * Shared mutations never leave a client for an active GM: `requestWrite`, `requestWriteApplied`
 * and `requestEditReply` dispatch locally through `socket/direct.mjs`. This module keeps the
 * peer-visible edit/notification/laser listeners and forwards the narrow private-desk lifecycle
 * allowlist to the active GM's dedicated admin queue. The retired broad GM relay queue and
 * router binding no longer exist.
 */
import { canvasWriteGroup } from "../canvas-history.mjs";
import {
  CHANNEL, MAX_NOTE_BODY_LENGTH, requestIdOf, sessionIdOf
} from "./core.mjs";
import { enqueuePrivateAdmin, isPrivateAdminCommand, receivePrivateAdmin } from "./private-admin.mjs";
import {
  applyAuthorityReset, applyEditState, applyLeaseChanged, applyPreview, applyRevoked,
  clientSessionId, noteBodyHash
} from "../edit-session.mjs";
import { t } from "../i18n.mjs";
import {
  hasWriteAuthority, waitForWriteAuthority, writeAuthorityProbePending
} from "./authority.mjs";
import { receiveDirectEditSession } from "./direct-editor.mjs";
import { receiveLaser } from "./laser.mjs";

/** Local direct dispatcher, bound by the socket façade to avoid an import cycle. */
let directDispatcher = null;

export function bindDirectDispatcher(handler) {
  directDispatcher = typeof handler === "function" ? handler : null;
}

function dispatchDirect(message, options = {}) {
  if (!directDispatcher) return Promise.resolve(false);
  try {
    return Promise.resolve(directDispatcher(message, options));
  } catch (error) {
    console.error("Journalinator: direct write failed", error);
    return Promise.resolve(false);
  }
}

let offlineNoticeAt = 0;

/** Tell the user once in a while why an admin-only action needs a connected GM. */
export function warnNoGM() {
  const now = Date.now();
  if (now - offlineNoticeAt < 5000) return;
  offlineNoticeAt = now;
  ui.notifications?.warn(t("JN.TopBar.Offline"));
}

/** Shows a rejection to the requesting user. Socket broadcasts don't echo to the sender. */
export function notifyUser(userId, reason) {
  if (!userId) return;
  const text = reason.startsWith("Journalinator:") ? reason : `Journalinator: ${reason}`;
  if (userId === game.user.id) {
    ui.notifications?.warn(text);
    return;
  }
  // Addressed to the requester only: rejection reasons can name titles (e.g. a declassified
  // note's title that collided), which must not reach other clients.
  game.socket.emit(CHANNEL, { type: "writeRejected", forUserId: userId, reason: text }, { recipients: [userId] });
}

export function registerSocket() {
  game.socket.on(CHANNEL, (message, senderUserId) => {
    // Socket payloads are untrusted input. A malformed non-object must not abort this
    // client's listener before the type-specific gates below can ignore it.
    if (!message || typeof message !== "object" || typeof message.type !== "string") return;
    if (message.type === "laserPointer") {
      receiveLaser(message, senderUserId);
      return;
    }
    if (message.type === "directEditSession") {
      receiveDirectEditSession(message, senderUserId);
      return;
    }
    const activeGM = game.users.activeGM?.id ?? null;

    // A same-account GM-tab handover starts a new authority epoch for the mirrored edit state.
    if (message.type === "noteEditAuthorityChanged") {
      if (senderUserId !== activeGM) return;
      applyAuthorityReset(message);
      return;
    }

    // Direct-mode previews are ephemeral peer messages. They never write a document and never
    // grant authority; validate the sender identity and body bounds before displaying them.
    if (message.type === "directNotePreview") {
      if (!message || typeof message.noteId !== "string" || !message.noteId) return;
      if (message.userId !== senderUserId) return;
      if (!Number.isInteger(message.sequence) || message.sequence < 0) return;
      if (typeof message.body !== "string" || message.body.length > MAX_NOTE_BODY_LENGTH) return;
      applyPreview(message);
      return;
    }

    // Legacy edit mirror broadcasts are meaningful only from the current active GM. Keeping
    // this receiver preserves peer mirror compatibility; it never accepts shared writes.
    if (message.type === "notePreview") {
      if (senderUserId !== activeGM) return;
      applyPreview(message);
      return;
    }
    if (message.type === "noteEditLeaseChanged") {
      if (senderUserId !== activeGM) return;
      applyLeaseChanged(message);
      return;
    }
    if (message.type === "noteEditRevoked") {
      if (senderUserId !== activeGM) return;
      applyRevoked(message);
      return;
    }
    if (message.type === "noteEditState" && message.forUserId === game.user.id) {
      if (senderUserId !== activeGM) return;
      applyEditState(message.notes, message.gmEpoch, { merge: message.partial === true });
      return;
    }
    if (message.type === "writeRejected") {
      if (senderUserId !== activeGM) return;
      if (message.forUserId === game.user.id) ui.notifications?.warn(message.reason);
      return;
    }

    // Private desk lifecycle commands use their own narrow allowlisted queue on the active GM.
    if (isPrivateAdminCommand(message)) {
      receivePrivateAdmin(message, senderUserId);
      return;
    }
    console.warn(
      `Journalinator: ignored relayed write '${message.type}' because independent editing is active.`
    );
  });
}

/**
 * Fire a direct shared write and report whether it was explicitly applied. Callers that need
 * the full reply object use `requestEditReply`; this path never waits for a GM acknowledgement.
 */
export function requestWriteApplied(message) {
  const requestId = requestIdOf(message?.requestId) ?? foundry.utils.randomID();
  const group = canvasWriteGroup();
  const payload = {
    ...message,
    requestId,
    originClientSessionId: clientSessionId,
    expectApplied: true,
    ...(group && message.canvasHistoryGroup === undefined
      ? { canvasHistoryGroup: group } : {})
  };
  return dispatchDirect(payload, { expectReply: false }).then(result =>
    result === true || (typeof result?.type === "string" && result.type.endsWith("Applied")));
}

/** Sends the narrow private-admin allowlist to the active GM; everything else is local. */
function requestPrivateAdminWrite(message, { expectReply = false } = {}) {
  const requestId = requestIdOf(message?.requestId) ?? foundry.utils.randomID();
  const payload = {
    ...message,
    requestId,
    originClientSessionId: clientSessionId
  };
  const activeGM = game.users.activeGM;
  if (!activeGM) {
    if (!expectReply) warnNoGM();
    return expectReply
      ? { type: "timeout", requestId }
      : Promise.resolve(false);
  }
  if (writeAuthorityProbePending()) {
    return waitForWriteAuthority().then(() => requestPrivateAdminWrite(payload, { expectReply }));
  }
  if (activeGM.id === game.user.id && hasWriteAuthority()) {
    if (expectReply) {
      return enqueuePrivateAdmin(payload, game.user.id)
        .then(reply => reply ?? { type: "timeout", requestId });
    }
    return enqueuePrivateAdmin(payload, game.user.id);
  }
  if (expectReply) {
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve({ type: "timeout", requestId }),
        Math.max(0, 10000));
      timer.unref?.();
      // Private admin commands do not produce targeted replies; emit once to the active GM.
      game.socket.emit(CHANNEL, payload, { recipients: [activeGM.id] });
    });
  }
  game.socket.emit(CHANNEL, payload, { recipients: [activeGM.id] });
  return Promise.resolve(true);
}

/**
 * Sends a protocol request and waits for the targeted reply with the same `requestId`.
 * Shared commands dispatch locally; private-admin commands route to the narrow active-GM queue.
 */
export async function requestEditReply(message) {
  const requestId = requestIdOf(message?.requestId) ?? foundry.utils.randomID();
  const payload = { ...message, requestId, originClientSessionId: clientSessionId };
  if ((payload.type === "beginNoteEdit" || payload.type === "createNote")
      && !sessionIdOf(payload.clientSessionId)) {
    payload.clientSessionId = clientSessionId;
  }
  if (isPrivateAdminCommand(payload)) {
    return requestPrivateAdminWrite(payload, { expectReply: true });
  }
  return dispatchDirect(payload, { expectReply: true }).then(reply => {
    // Boolean handlers (cards, links, routes, labels) report a successful local write as `true`.
    // That is a confirmed applied result, not an uncertain timeout; API callers such as the lab
    // and clipboard validation distinguish it from a refusal.
    if (reply === true) return { type: "writeApplied", requestId, applied: true };
    if (reply === false || reply == null) return { type: "timeout", requestId };
    return reply;
  });
}

/** Fire-and-forget direct shared write, with the narrow private-admin route preserved. */
export function requestWrite(message) {
  if (isPrivateAdminCommand(message)) return requestPrivateAdminWrite(message);
  return dispatchDirect(message, { expectReply: false });
}

export { noteBodyHash };
