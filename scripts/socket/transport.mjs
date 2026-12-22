import { canvasWriteGroup } from "../canvas-history.mjs";
import { withSharedCanvasHistory } from "./canvas-history.mjs";
import {
  CHANNEL, EDIT_COMMAND_TYPES, EDIT_REPLY_TYPES, CLIPBOARD_COMMAND_TYPES, MAX_NOTE_BODY_LENGTH,
  PRIVATE_WORKSPACE_TYPES, requestIdOf, sessionIdOf
} from "./core.mjs";
import {
  applyAuthorityReset, applyEditState, applyLeaseChanged, applyPreview, applyRevoked,
  authorityEpoch, clientSessionId, noteBodyHash
} from "../edit-session.mjs";
import { t } from "../i18n.mjs";
import {
  hasWriteAuthority, waitForWriteAuthority, writeAuthority, writeAuthorityProbePending
} from "./authority.mjs";
import { isDirectWriteMode } from "../store/write-mode.mjs";
import { receiveDirectEditSession } from "./direct-editor.mjs";
import { receiveLaser } from "./laser.mjs";

/** In-flight targeted protocol requests; only the transport owns their lifecycle. */
const pendingEditReplies = new Map();
/** Callers waiting for a correlated `writeApplied` acknowledgement. */
const pendingAppliedWrites = new Map();

/**
 * Same-request duplicate guard. A relayed command can arrive twice at the same GM account
 * (multiple sockets for one user) or a client may retry an uncertain request. Returning the
 * first result keeps non-idempotent commands such as `createNote` from running twice.
 */
const recentCommands = new Map();
const MAX_RECENT_COMMANDS = 500;
// Commands whose handlers already implement their own request-id replay (appearance, body
// sequences, clipboard operation ids) must still run so they can report `replayed`. Only
// creation-style commands, which would otherwise allocate a second document, are cached.
const DUPLICATE_SENSITIVE_COMMANDS = new Set(["createNote", "pasteNote"]);
function commandKey(message, senderUserId) {
  if (!DUPLICATE_SENSITIVE_COMMANDS.has(message?.type)) return null;
  return typeof message?.requestId === "string" && message.requestId
    ? JSON.stringify([game.world?.id, writeAuthority()?.tabId, authorityEpoch(), senderUserId,
        message.originClientSessionId, message.type, message.requestId]) : null;
}

/** The router's message handler, bound by the socket entry point after module evaluation. */
let messageHandler = null;
/** Local direct-mode dispatcher, bound by the socket façade to avoid an import cycle. */
let directDispatcher = null;

export function bindMessageHandler(handler) {
  messageHandler = typeof handler === "function" ? handler : null;
}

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

/**
 * Private workspace setup is not a shared-journal write. Even in direct mode a player still
 * needs the active GM to create, accept or decline the private journal page, so these three
 * commands keep using the normal relay instead of being swallowed by the direct dispatcher.
 * Private *saves* are owner-scoped and stay direct (see private-store).
 */
function relayedPrivateCommand(message) {
  return isDirectWriteMode() && PRIVATE_WORKSPACE_TYPES.has(message?.type);
}


/**
 * All GM-side write handling is serialized through this promise chain. Socket handlers are
 * async, so without it two messages can both read `page.system.blocks`/`links` before either
 * update lands, and the second whole-array write clobbers the first player's change. This is
 * what makes the spec's "the GM serializes writes" assumption true.
 */
let writeQueue = Promise.resolve();
let offlineNoticeAt = 0;
let currentWrite = null;

export function enqueueWrite(message, senderUserId) {
  const key = commandKey(message, senderUserId);
  if (key) {
    const cached = recentCommands.get(key);
    if (cached) return cached.promise;
  }
  const authority = writeAuthority();
  const task = writeQueue
    .then(async () => {
      // Wait for the startup leader/follower probe only once; a known follower fails fast.
      await waitForWriteAuthority();
      // A same-account GM follower must not execute the command the leader also received.
      if (writeAuthority() !== authority || !hasWriteAuthority()) return null;
      // A job can outlive the sender's active-GM status during a failover. Dropping it is
      // safer than letting a former GM apply world writes after the new GM takes over.
      if (game.users.activeGM?.id !== game.user.id) return null;
      if (!messageHandler) throw new Error("Journalinator: socket router is not bound");
      // Transport metadata is not part of any command's validated payload. Strict handlers
      // reject unknown keys, so strip routing and acknowledgement fields before dispatch.
      const dispatch = payload => {
        const command = { ...payload };
        delete command.originClientSessionId;
        delete command.expectApplied;
        delete command.forClientSessionId;
        return messageHandler(command, senderUserId);
      };
      currentWrite = { authority, senderUserId, message };
      try {
        const reply = await withSharedCanvasHistory(message, senderUserId, dispatch, {
          acknowledge: acknowledgeWriteApplied, publishState: publishCanvasHistoryState, notify: notifyUser
        });
        if (writeAuthority() !== authority || !hasWriteAuthority()
            || game.users.activeGM?.id !== game.user.id) return null;
        return reply && typeof reply === "object" && message.originClientSessionId
          ? { ...reply, forClientSessionId: message.originClientSessionId } : reply;
      } finally {
        currentWrite = null;
      }
    })
    .catch(err => {
      console.error("Journalinator: write failed", err);
      return null;
    });
  if (key) {
    recentCommands.set(key, { promise: task });
    void task.then(result => {
      const rejected = typeof result?.type === "string" && /(?:Rejected|Denied)$/.test(result.type);
      if ((result === null || result === false || rejected)
          && recentCommands.get(key)?.promise === task) {
        recentCommands.delete(key);
      }
    });
    if (recentCommands.size > MAX_RECENT_COMMANDS) {
      recentCommands.delete(recentCommands.keys().next().value);
    }
  }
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
  const message = currentWrite?.senderUserId === userId ? currentWrite.message : null;
  sendApplied(userId, {
    ...payload, ...(message?.originClientSessionId
      ? { originClientSessionId: message.originClientSessionId } : {})
  });
}

function sendApplied(userId, payload) {
  // Direct mode has no relay acknowledgement: the document write itself is the durable result.
  if (isDirectWriteMode()) return;
  if (!userId || !hasWriteAuthority() || game.users.activeGM?.id !== game.user.id) return;
  if (currentWrite && writeAuthority() !== currentWrite.authority) return;
  const message = { type: "writeApplied", forUserId: userId, ...payload };
  if (message.originClientSessionId) message.forClientSessionId = message.originClientSessionId;
  // A same-user request may originate in another tab of this browser profile. Only the
  // originating tab may treat it as a local completion; the others receive the relayed ack.
  if (userId === game.user.id
      && (!message.forClientSessionId || message.forClientSessionId === clientSessionId)) {
    resolvePendingApplied(message);
    Hooks.callAll("journalinatorWriteApplied", message);
    return;
  }
  game.socket.emit(CHANNEL, message, { recipients: [userId] });
}

/**
 * Canvas-history state is not an acknowledgement: the leader tab must also apply it locally
 * while same-account follower tabs receive the updated stacks. Normal sendApplied would treat
 * the leader's own user as local-only and never emit to the follower.
 */
function publishCanvasHistoryState(userId, payload) {
  if (isDirectWriteMode()) return;
  if (!userId || !hasWriteAuthority() || game.users?.activeGM?.id !== game.user.id) return;
  if (currentWrite && writeAuthority() !== currentWrite.authority) return;
  const origin = currentWrite?.senderUserId === userId
    ? currentWrite.message?.originClientSessionId : null;
  if (userId === game.user.id && origin && origin !== clientSessionId) {
    const message = { type: "writeApplied", forUserId: userId, ...payload };
    resolvePendingApplied(message);
    Hooks.callAll("journalinatorWriteApplied", message);
    game.socket?.emit?.(CHANNEL, { ...message, forClientSessionId: origin }, { recipients: [userId] });
    return;
  }
  sendApplied(userId, payload);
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
      if (isDirectWriteMode()) receiveDirectEditSession(message, senderUserId);
      return;
    }
    const activeGM = game.users.activeGM?.id ?? null;

    // A same-account GM-tab handover starts a new authority epoch. It is not a lease broadcast:
    // every client clears the old mirror first, then asks the new leader for a fresh snapshot.
    if (message.type === "noteEditAuthorityChanged") {
      if (senderUserId !== activeGM) return;
      applyAuthorityReset(message);
      return;
    }

    // Targeted protocol replies are resolved before the GM-only gate: a player never
    // handles writes, but it does receive its own acknowledgement.
    if (EDIT_REPLY_TYPES.has(message.type)) {
      if (senderUserId !== activeGM) return;
      if (message.forClientSessionId && message.forClientSessionId !== clientSessionId) return;
      if (message.forUserId !== game.user.id) return;
      if (message.type === "noteEditState") {
        applyEditState(message.notes, message.gmEpoch, { merge: message.partial === true });
      }
      resolvePendingEditReply(message);
      return;
    }

    // Direct-mode previews are ephemeral peer messages. They never write a document and never
    // grant authority; validate the sender identity and body bounds before displaying them.
    if (message.type === "directNotePreview") {
      if (!isDirectWriteMode()) return;
      if (!message || typeof message.noteId !== "string" || !message.noteId) return;
      if (message.userId !== senderUserId) return;
      if (!Number.isInteger(message.sequence) || message.sequence < 0) return;
      if (typeof message.body !== "string" || message.body.length > MAX_NOTE_BODY_LENGTH) return;
      applyPreview(message);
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
      // Another tab of the same user account receives the relay too; only the origin commits.
      if (message.forClientSessionId && message.forClientSessionId !== clientSessionId) return;
      resolvePendingApplied(message);
      Hooks.callAll("journalinatorWriteApplied", message);
      return;
    }

    // A direct-mode world never accepts the GM relay for shared writes. Keeping that entry point
    // closed is what makes the world's writer model single rather than dependent on GM presence.
    // Private workspace setup is the deliberate exception: it only touches the requester's own
    // private page and still requires a GM to create/accept/decline it.
    if (isDirectWriteMode() && !PRIVATE_WORKSPACE_TYPES.has(message.type)) {
      console.warn(`Journalinator: ignored relayed write '${message.type}' because direct mode is active.`);
      return;
    }

    if (!game.user.isGM) return;
    if (activeGM !== game.user.id) return;
    if (!hasWriteAuthority() && !writeAuthorityProbePending()) return;
    const task = enqueueWrite(message, senderUserId);
    if (message.expectApplied === true && requestIdOf(message.requestId)) {
      task.then(result => {
        if (result === null && !hasWriteAuthority()) return;
        replyApplied(senderUserId, message, result === true);
      });
    }
    if ((EDIT_COMMAND_TYPES.has(message.type) && message.type !== "previewNoteBody")
        || CLIPBOARD_COMMAND_TYPES.has(message.type) || message.type === "setCardLayers"
        || message.type === "privateSave") {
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

/** Resolve a caller waiting for `writeApplied` with the same request id. */
export function resolvePendingApplied(message) {
  if (message?.kind !== "applied" || typeof message.applied !== "boolean") return false;
  const requestId = message?.requestId;
  if (typeof requestId !== "string" || !requestId) return false;
  const pending = pendingAppliedWrites.get(requestId);
  if (!pending) return false;
  if (pending.forClientSessionId && message.forClientSessionId
      && pending.forClientSessionId !== message.forClientSessionId) return false;
  pendingAppliedWrites.delete(requestId);
  clearTimeout(pending.timer);
  pending.resolve(message.applied !== false);
  return true;
}

function replyApplied(userId, request, applied) {
  sendApplied(userId, {
    kind: "applied", applied, requestId: request.requestId,
    originClientSessionId: request.originClientSessionId
  });
}

/**
 * Fire a write and wait for the active GM's applied acknowledgement. Used where the caller
 * reports success, counts a batch or records an undo step. Commands without a handler ack
 * resolve false on timeout rather than assuming success.
 */
export function requestWriteApplied(message, { timeoutMs = 10000 } = {}) {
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
  if (isDirectWriteMode()) {
    return dispatchDirect(payload, { expectReply: false }).then(result =>
      result === true || (typeof result?.type === "string" && result.type.endsWith("Applied")));
  }
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      if (!pendingAppliedWrites.has(requestId)) return;
      pendingAppliedWrites.delete(requestId);
      resolve(false);
    }, Math.max(0, timeoutMs));
    timer.unref?.();
    pendingAppliedWrites.set(requestId, {
      resolve,
      timer,
      forClientSessionId: clientSessionId
    });
    const activeGM = game.users.activeGM;
    if (!activeGM) {
      warnNoGM();
      pendingAppliedWrites.delete(requestId);
      clearTimeout(timer);
      resolve(false);
      return;
    }
    const send = () => {
      if (activeGM.id === game.user.id && hasWriteAuthority()) {
        enqueueWrite(payload, game.user.id)
          .then(result => replyApplied(game.user.id, payload, result === true));
        return;
      }
      game.socket.emit(CHANNEL, payload, { recipients: [activeGM.id] });
    };
    if (activeGM.id === game.user.id && writeAuthorityProbePending()) {
      void waitForWriteAuthority().then(send);
    } else {
      send();
    }
  });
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
  // The requester may be another tab of this same GM account. The server fans a user-addressed
  // emit out to every socket for that user, so the origin tab can resolve it by request id.
  if (senderUserId === game.user.id
      && (!reply.forClientSessionId || reply.forClientSessionId === clientSessionId)) return;
  game.socket.emit(CHANNEL, reply, { recipients: [senderUserId] });
}
/**
 * Sends a protocol request and waits for the targeted reply with the same `requestId`.
 * A timeout resolves with `{type:"timeout",requestId}` instead of rejecting, because a
 * missing acknowledgement is uncertain (retry/reconcile), not proof of failure.
 */
export async function requestEditReply(message, { timeoutMs = 10000 } = {}) {
  const requestId = requestIdOf(message?.requestId) ?? foundry.utils.randomID();
  const payload = { ...message, requestId, originClientSessionId: clientSessionId };
  if ((payload.type === "beginNoteEdit" || payload.type === "createNote")
      && !sessionIdOf(payload.clientSessionId)) {
    payload.clientSessionId = clientSessionId;
  }

  if (isDirectWriteMode() && !relayedPrivateCommand(payload)) {
    return dispatchDirect(payload, { expectReply: true }).then(reply => {
      // Boolean handlers (cards, links, routes, labels) report a successful local write as
      // `true`. That is a confirmed applied result, not an uncertain timeout; API callers such as
      // the lab and clipboard validation need to distinguish it from a refusal.
      if (reply === true) return { type: "writeApplied", requestId, applied: true };
      if (reply === false || reply == null) return { type: "timeout", requestId };
      return reply;
    });
  }

  const activeGM = game.users.activeGM;
  if (!activeGM) return noActiveGMReply(payload);

  // During startup the leader probe may not have settled. Wait only in that window so a sole GM
  // applies the first request locally instead of emitting before its socket listener exists.
  if (writeAuthorityProbePending()) await waitForWriteAuthority();
  if (activeGM.id === game.user.id && hasWriteAuthority()) {
    const reply = await enqueueWrite(payload, game.user.id);
    if (reply?.type === "noteEditState") {
      applyEditState(reply.notes, reply.gmEpoch, { merge: reply.partial === true });
    }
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
  if (isDirectWriteMode() && !relayedPrivateCommand(message)) {
    return dispatchDirect(message, { expectReply: false });
  }
  const group = canvasWriteGroup();
  if (group && message.canvasHistoryGroup === undefined) message = { ...message, canvasHistoryGroup: group };
  message = { ...message, originClientSessionId: message.originClientSessionId ?? clientSessionId };
  const activeGM = game.users.activeGM;
  if (!activeGM) {
    warnNoGM();
    return Promise.resolve(false);
  }
  if (activeGM.id === game.user.id) {
    // Let the startup probe settle: a sole GM must apply locally after registering its listener,
    // while a follower forwards to whichever socket of that user holds the profile lock.
    const route = () => hasWriteAuthority()
      ? enqueueWrite(message, game.user.id)
      : game.socket.emit(CHANNEL, message, { recipients: [activeGM.id] });
    return writeAuthorityProbePending() ? waitForWriteAuthority().then(route) : route();
  }
  game.socket.emit(CHANNEL, message, { recipients: [activeGM.id] });
}
export { noteBodyHash };
