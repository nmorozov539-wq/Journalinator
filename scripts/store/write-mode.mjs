/**
 * Shared-journal write helpers.
 *
 * Independent editing is the only production write model: every participating player writes
 * the shared documents from their own client with ordinary Foundry page ownership. The old
 * world-scoped mode setting and its GM-relayed alternative were retired in Round 39a, so no
 * setting, upgrade prompt or relay switch exists here.
 */

export const MODULE_ID = "fvtt-journalinator";

/** True for ordinary players, including trusted players, but never an assistant/GM account. */
export function isParticipatingPlayer(user, roles = null) {
  if (!user || user.isGM) return false;
  const minimum = rolesOf(roles)?.PLAYER ?? 1;
  return Number.isFinite(user.role) ? user.role >= minimum : true;
}

/** True for private desk recipients: every non-observer user, including GMs. */
export function isPrivateDeskUser(user, roles = null) {
  if (!user || !user.id) return false;
  if (user.isGM === true) return true;
  const minimum = rolesOf(roles)?.PLAYER ?? 1;
  return Number.isFinite(user.role) ? user.role >= minimum : true;
}

function rolesOf(roles) {
  if (roles) return roles;
  try {
    return globalThis.CONST?.USER_ROLES ?? null;
  } catch {
    return null;
  }
}

function usersOf(users) {
  if (users) return users;
  try {
    return globalThis.game?.users ?? [];
  } catch {
    return [];
  }
}

/** Every non-GM user who should receive shared-note write grants. */
export function participatingPlayers(users = null, roles = null) {
  return [...usersOf(users)].filter(user => isParticipatingPlayer(user, roles));
}

export function participatingPlayerIds(users = null, roles = null) {
  return participatingPlayers(users, roles).map(user => user.id).filter(Boolean);
}

/** GM accounts are kept as explicit page owners for repair and rollback access. */
export function gmUsers(users = null) {
  return [...usersOf(users)].filter(user => user?.isGM === true && user.id);
}

export function gmUserIds(users = null) {
  return gmUsers(users).map(user => user.id);
}

/**
 * Explicit ownership map for a newly created shared page.
 *
 * `default` must be INHERIT, not NONE. Foundry's ownership field fills an omitted default with
 * NONE, which silently cuts every unnamed player off from the parent journal even though the
 * shared parent grants them OWNER. INHERIT keeps the parent grant available while explicit
 * entries still name the current players and GMs.
 */
export function sharedPageOwnership({ players = null, gms = null, level = 3 } = {}) {
  let inherit = -1;
  try {
    inherit = globalThis.CONST?.DOCUMENT_OWNERSHIP_LEVELS?.INHERIT ?? -1;
  } catch { /* use the v14 literal */ }
  const ownership = { default: inherit };
  for (const userId of [...participatingPlayerIds(players), ...gmUserIds(gms)]) {
    if (typeof userId === "string" && userId) ownership[userId] = level;
  }
  return ownership;
}

/** Effective level from a plain ownership map, independent of a live Foundry document. */
export function ownershipLevel(ownership, userId) {
  if (!ownership || typeof ownership !== "object" || !userId) return 0;
  if (Object.hasOwn(ownership, userId)) return Number(ownership[userId]) || 0;
  return Number(ownership.default) || 0;
}
