/**
 * Narrow direct-mode private-desk administration path.
 *
 * Private workspace create/accept/decline are owner-scoped store operations, not shared-journal
 * writes. In direct mode they must not enter the broad GM relay router or shared write queue:
 * this module owns their exact command allowlist, a dedicated serialized GM-side queue and the
 * authorization checks that used to be inherited from the shared relay.
 *
 * The active GM processes a request only for the verified socket sender, using the same private
 * handlers and notifications as before. Peer transfers and independent shared/private writes do
 * not pass through this module.
 */

import { hasWriteAuthority, waitForWriteAuthority, writeAuthority, writeAuthorityProbePending } from "./authority.mjs";
import { isPrivateDeskUser } from "../store/write-mode.mjs";
import {
  handlePrivateAccept, handlePrivateCreate, handlePrivateDecline
} from "./handlers/private.mjs";

/** Exact commands accepted by the narrow admin path. Nothing else may be routed here. */
export const PRIVATE_ADMIN_TYPES = new Set([
  "privateCreate", "privateAccept", "privateDecline"
]);

export function isPrivateAdminCommand(message) {
  return !!message
    && typeof message === "object"
    && !Array.isArray(message)
    && typeof message.type === "string"
    && PRIVATE_ADMIN_TYPES.has(message.type);
}

/** Dedicated serialization for private-desk admin commands only. */
let privateAdminTail = Promise.resolve();

function dispatchPrivateAdminCommand(message, senderUserId) {
  switch (message.type) {
    case "privateCreate":
      return handlePrivateCreate(null, { type: message.type }, senderUserId);
    case "privateAccept":
      return handlePrivateAccept(null, { type: message.type }, senderUserId);
    case "privateDecline":
      return handlePrivateDecline(null, { type: message.type }, senderUserId);
    default:
      return false;
  }
}

/**
 * Queue one already allowlisted admin command on the active GM tab. The authority snapshot and
 * active-GM checks mirror the surrounding transport lifecycle without sharing its write queue or
 * shared-journal history/router. Only the command type is forwarded; payload fields can never
 * choose another user or operation.
 */
export function enqueuePrivateAdmin(message, senderUserId) {
  if (!isPrivateAdminCommand(message)) return Promise.resolve(false);
  if (typeof senderUserId !== "string" || !senderUserId) return Promise.resolve(false);
  if (!game.users?.get?.(senderUserId)) return Promise.resolve(false);

  const authority = writeAuthority();
  const command = { type: message.type };
  const task = privateAdminTail.then(async () => {
    // Wait for the startup leader/follower probe only once; a known follower fails fast.
    await waitForWriteAuthority();
    if (writeAuthority() !== authority || !hasWriteAuthority()) return null;
    if (!game.user?.isGM || game.users?.activeGM?.id !== game.user.id) return null;

    // Re-resolve the verified sender at execution time: role changes or removed users must not
    // gain or keep a private desk through a request that was queued earlier.
    const sender = game.users?.get?.(senderUserId) ?? null;
    if (!sender || !isPrivateDeskUser(sender)) return false;

    const result = await dispatchPrivateAdminCommand(command, senderUserId);
    if (writeAuthority() !== authority || !hasWriteAuthority()
        || game.users?.activeGM?.id !== game.user.id) return null;
    return result;
  }).catch(error => {
    console.error("Journalinator: private admin write failed", error);
    return null;
  });
  privateAdminTail = task.then(() => undefined, () => undefined);
  return task;
}

/**
 * Socket receiver for direct-mode admin commands. Only the active GM tab with write authority
 * (or a tab still resolving its startup authority probe) may accept one.
 */
export function receivePrivateAdmin(message, senderUserId) {
  if (!isPrivateAdminCommand(message)) return false;
  if (!game.user?.isGM) return false;
  if (game.users?.activeGM?.id !== game.user.id) return false;
  if (!hasWriteAuthority() && !writeAuthorityProbePending()) return false;
  if (typeof senderUserId !== "string" || !senderUserId) return false;
  if (!game.users?.get?.(senderUserId)) return false;
  return enqueuePrivateAdmin(message, senderUserId);
}
