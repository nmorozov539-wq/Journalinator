import { canvasWriteGroup } from "../canvas-history.mjs";
import { withSharedCanvasHistory } from "./canvas-history.mjs";
import {
  CHANNEL, EDIT_COMMAND_TYPES, EDIT_REPLY_TYPES, CLIPBOARD_COMMAND_TYPES, requestIdOf, sessionIdOf
} from "./core.mjs";
import {
  applyEditState, applyLeaseChanged, applyPreview, applyRevoked, clientSessionId, noteBodyHash
} from "../edit-session.mjs";
import { t } from "../i18n.mjs";
import { receiveLaser } from "./laser.mjs";

/** In-flight targeted protocol requests; only the transport owns their lifecycle. */
const pendingEditReplies = new Map();

/** The router's message handler, bound by the socket entry point after module evaluation. */
let messageHandler = null;

export function bindMessageHandler(handler) {
  messageHandler = typeof handler === "function" ? handler : null;
}


/**
 * All GM-side write handling is serialized through this promise chain. Socket handlers are
 * async, so without it two messages can both read `page.system.blocks`/`links` before either
 * update lands, and the second whole-array write clobbers the first player's change. This is
 * what makes the spec's "the GM serializes writes" assumption true.
 */
let writeQueue = Promise.resolve();
let offlineNoticeAt = 0;

export function enqueueWrite(message, senderUserId) {
  const task = writeQueue
    .then(() => {
      // A job can outlive the sender's active-GM status during a failover. Dropping it is
      // safer than letting a former GM apply world writes after the new GM takes over.
      if (game.users.activeGM?.id !== game.user.id) return null;
      if (!messageHandler) throw new Error("Journalinator: socket router is not bound");
      return withSharedCanvasHistory(message, senderUserId, command => messageHandler(command, senderUserId), {
        acknowledge: acknowledgeWriteApplied, notify: notifyUser
      });
    })
    .catch(err => {
      console.error("Journalinator: write failed", err);
      return null;
    });
  writeQueue = task.then(() => undefined, () => undefined);
  return task;
}

/** Tell the user once in a while why their edit did not apply while the board is read-only. */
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

/**
 * Tells the requesting client that a write actually landed. A client must not push an undo entry
 * for a request that was rejected or rolled back, otherwise Ctrl+Z would silently consume a stale
 * operation. The active GM is the only sender of this acknowledgement.
 */
export function acknowledgeWriteApplied(userId, payload) {
  if (!userId) return;
  const message = { type: "writeApplied", forUserId: userId, ...payload };
  if (userId === game.user.id) {
    Hooks.callAll("journalinatorWriteApplied", message);
    return;
  }
  game.socket.emit(CHANNEL, message, { recipients: [userId] });
}
export function registerSocket() {
  game.socket.on(CHANNEL, (message, senderUserId) => {
    if (message?.type === "laserPointer") {
      receiveLaser(message, senderUserId);
      return;
    }
    const activeGM = game.users.activeGM?.id ?? null;

    // Targeted protocol replies are resolved before the GM-only gate: a player never
    // handles writes, but it does receive its own acknowledgement.
    if (EDIT_REPLY_TYPES.has(message.type)) {
      if (senderUserId !== activeGM) return;
      if (message.forUserId !== game.user.id) return;
      if (message.type === "noteEditState") applyEditState(message.notes, message.gmEpoch);
      resolvePendingEditReply(message);
      return;
    }

    // Authority broadcasts are meaningful only from the current active GM. A late packet
    // from a former GM must not resurrect a lease or preview after failover.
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

    if (message.type === "writeRejected") {
      if (senderUserId !== activeGM) return;
      if (message.forUserId === game.user.id) ui.notifications?.warn(message.reason);
      return;
    }
    if (message.type === "writeApplied") {
      // Only the active GM may confirm a write, and only to the requester it names. The local
      // client uses this to commit undo entries; a rejected/rolled-back write sends no such ack.
      if (senderUserId !== activeGM) return;
      if (message.forUserId && message.forUserId !== game.user.id) return;
      Hooks.callAll("journalinatorWriteApplied", message);
      return;
    }

    if (!game.user.isGM) return;
    if (activeGM !== game.user.id) return;
    const task = enqueueWrite(message, senderUserId);
    if ((EDIT_COMMAND_TYPES.has(message.type) && message.type !== "previewNoteBody")
        || CLIPBOARD_COMMAND_TYPES.has(message.type) || message.type === 'setCardLayers') {
      task.then(reply => sendTargetedReply(reply, senderUserId));
    }
  });
}
export function noActiveGMReply(message) {
  const requestId = requestIdOf(message.requestId) ?? foundry.utils.randomID();
  const base = { requestId, forUserId: game.user.id };
  switch (message.type) {
    case "createNote":
      return { type: "noteCreateRejected", ...base, noteId: null, reason: "noActiveGM" };
    case "applyAppearance":
      return {
        type: "appearanceRejected", ...base,
        target: message.target ?? null, noteId: message.target?.noteId ?? null,
        reason: "noActiveGM", diagnostics: []
      };
    case "beginNoteEdit":
    case "saveNoteBody":
    case "saveNoteAppearance":
    case "endNoteEdit":
    case "forceUnlockNote":
      return {
        type: "noteEditDenied", ...base, noteId: message.noteId ?? null, reason: "noActiveGM"
      };
    case "requestNoteEditState":
      return {
        type: "noteEditState", ...base, gmEpoch: null, at: Date.now(), notes: []
      };
    default:
      return { type: "timeout", requestId };
  }
}

/** Resolves a targeted edit reply. Replies from a non-active GM are rejected by the caller. */
export function resolvePendingEditReply(message) {
  if (!message?.requestId) return false;
  const pending = pendingEditReplies.get(message.requestId);
  if (!pending || pending.forUserId !== message.forUserId) return false;
  pendingEditReplies.delete(message.requestId);
  clearTimeout(pending.timer);
  pending.resolve(message);
  return true;
}

export function sendTargetedReply(reply, senderUserId) {
  if (!reply || !reply.type || reply.type === "timeout") return;
  reply.forUserId = reply.forUserId ?? senderUserId;
  if (reply.forUserId !== senderUserId) return;
  if (senderUserId === game.user.id) return;
  game.socket.emit(CHANNEL, reply, { recipients: [senderUserId] });
}
/**
 * Sends a protocol request and waits for the targeted reply with the same `requestId`.
 * A timeout resolves with `{type:"timeout",requestId}` instead of rejecting, because a
 * missing acknowledgement is uncertain (retry/reconcile), not proof of failure.
 */
export async function requestEditReply(message, { timeoutMs = 10000 } = {}) {
  const requestId = requestIdOf(message?.requestId) ?? foundry.utils.randomID();
  const payload = { ...message, requestId };
  if ((payload.type === "beginNoteEdit" || payload.type === "createNote")
      && !sessionIdOf(payload.clientSessionId)) {
    payload.clientSessionId = clientSessionId;
  }

  const activeGM = game.users.activeGM;
  if (!activeGM) return noActiveGMReply(payload);

  if (activeGM.id === game.user.id) {
    const reply = await enqueueWrite(payload, game.user.id);
    if (reply?.type === "noteEditState") applyEditState(reply.notes, reply.gmEpoch);
    return reply ?? { type: "timeout", requestId };
  }

  return new Promise(resolve => {
    const timer = setTimeout(() => {
      if (!pendingEditReplies.has(requestId)) return;
      pendingEditReplies.delete(requestId);
      resolve({ type: "timeout", requestId });
    }, Math.max(0, timeoutMs));
    timer.unref?.();
    pendingEditReplies.set(requestId, {
      forUserId: game.user.id,
      resolve,
      timer
    });
    game.socket.emit(CHANNEL, payload, { recipients: [activeGM.id] });
  });
}

/**
 * Sends a write request to the active GM. If we are the active GM, applies it directly.
 *
 * Requests are addressed to the active GM only (the server's custom-socket relay honours
 * `recipients`, see dist/server/sockets.mjs handleCustomSocket). Plain emits are broadcast to
 * every client, which would hand a GM's declassification payload to players before the active
 * GM had accepted it.
 */
export function requestWrite(message) {
  const group = canvasWriteGroup();
  if (group && message.canvasHistoryGroup === undefined) message = { ...message, canvasHistoryGroup: group };
  const activeGM = game.users.activeGM;
  if (!activeGM) {
    warnNoGM();
    return Promise.resolve(false);
  }
  if (activeGM.id === game.user.id) {
    return enqueueWrite(message, game.user.id);
  }
  game.socket.emit(CHANNEL, message, { recipients: [activeGM.id] });
}
export { noteBodyHash };
