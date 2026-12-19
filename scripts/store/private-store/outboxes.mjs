/**
 * Trusted private-outbox rules for GM-less transfer transport.
 *
 * The GM-owned private journal's provisioning registry is the only source of sender/recipient
 * identity. Page flags and ownership are owner-editable, so they are verified claims only and
 * never used to adopt a page or derive who owns an outbox. Direct-mode outboxes grant explicit
 * OBSERVER access to every other participating player (including offline trusted players), keep
 * NONE as the default and retain the bound participating sender as the sole OWNER. Workspaces and
 * the private parent are never broadened by these rules.
 */

import { getContainerIds } from "../containers.mjs";
import {
  MODULE_ID, isDirectWriteMode, isParticipatingPlayer, ownershipLevel
} from "../write-mode.mjs";

export const OUTBOX_FLAG = "privateOutbox";
export const PROVISION_FLAG = "privateProvisioning";
export const OUTBOX_PROVISION_PENDING = "outboxProvision";
export const WORKSPACE_PROVISION_PENDING = "workspaceProvision";

const PRIVATE_FLAG = "private";
const PRIVATE_TYPE = "text";

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function level(name) {
  const fallback = { NONE: 0, OBSERVER: 2, OWNER: 3 }[name];
  const configured = Number(
    globalThis.CONST?.DOCUMENT_OWNERSHIP_LEVELS?.[name] ?? fallback
  );
  return Number.isFinite(configured) ? configured : fallback;
}

const NONE = () => level("NONE");
const OBSERVER = () => level("OBSERVER");
const OWNER = () => level("OWNER");

function usersList(users) {
  if (!users) return [];
  if (typeof users.values === "function") {
    try { return [...users.values()]; } catch { /* fall through to iterable */ }
  }
  if (typeof users[Symbol.iterator] === "function") return [...users];
  return [];
}

function userById(users, userId) {
  if (!users || typeof userId !== "string" || !userId) return null;
  if (typeof users.get === "function") {
    const user = users.get(userId);
    if (user) return user;
  }
  return usersList(users).find(user => user?.id === userId) ?? null;
}

function isGMId(userId, users, currentUser) {
  const user = userById(users, userId);
  return user?.isGM === true || (userId === currentUser?.id && currentUser?.isGM === true);
}

function participatingIds(users) {
  const seen = new Set();
  const ids = [];
  for (const user of usersList(users)) {
    if (!isParticipatingPlayer(user)) continue;
    if (typeof user.id !== "string" || !user.id || seen.has(user.id)) continue;
    seen.add(user.id);
    ids.push(user.id);
  }
  return ids;
}

export function sameOwnershipMap(left, right) {
  const a = isRecord(left) ? left : {};
  const b = isRecord(right) ? right : {};
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(key => Object.hasOwn(b, key) && Number(a[key]) === Number(b[key]));
}

function ownerOnlyOwnership(ownerId) {
  return { default: NONE(), [ownerId]: OWNER() };
}

/** Full desired outbox ownership for one bound sender under the current roster. */
export function desiredOutboxOwnership(ownerId, {
  direct = undefined,
  users = undefined
} = {}) {
  const directMode = direct === undefined ? isDirectWriteMode() : !!direct;
  const roster = users === undefined ? globalThis.game?.users : users;
  const next = { default: NONE() };
  if (typeof ownerId === "string" && ownerId) next[ownerId] = OWNER();
  if (directMode) {
    for (const userId of participatingIds(roster)) {
      if (userId !== ownerId) next[userId] = OBSERVER();
    }
  }
  return next;
}

/** Structural validation for a page bound as an outbox. Never treats flags as identity proof. */
export function outboxPageProblem(page, ownerId, { requireReady = true } = {}) {
  if (!page || typeof page.id !== "string" || !page.id) return "missing";
  if (page.type !== PRIVATE_TYPE) return "type";
  const moduleFlags = page.flags?.[MODULE_ID];
  if (!isRecord(moduleFlags)) return "kind";
  if (Object.hasOwn(moduleFlags, PRIVATE_FLAG)) return "kind";
  const flags = moduleFlags[OUTBOX_FLAG];
  if (!isRecord(flags)) return "kind";
  if (typeof ownerId !== "string" || !ownerId || flags.ownerUserId !== ownerId) return "kind";
  if (flags.version !== 1) return "kind";
  if (typeof flags.ready !== "boolean") return "kind";
  if (requireReady && flags.ready !== true) return "ready";
  return null;
}

/**
 * Interrupted GM creation may legitimately leave the bound sender OWNER, a temporary creating
 * GM OWNER entry, and reader OBSERVER entries that still need roster normalization. Any extra
 * writer or changed default is damage and is refused before normalization.
 */
export function pendingOutboxGrantProblem(page, ownerId, {
  users = undefined,
  currentUser = undefined
} = {}) {
  const ownership = page?.ownership;
  if (!isRecord(ownership)) return "permission";
  if (Object.hasOwn(ownership, "default")) {
    const value = Number(ownership.default);
    if (!Number.isFinite(value) || value !== NONE()) return "permission";
  }
  if (typeof ownerId !== "string" || !ownerId) return "permission";
  if (!Object.hasOwn(ownership, ownerId)) return "permission";
  const ownerValue = Number(ownership[ownerId]);
  if (!Number.isFinite(ownerValue) || ownerValue !== OWNER()) return "permission";
  const roster = users === undefined ? globalThis.game?.users : users;
  const viewer = currentUser === undefined ? globalThis.game?.user : currentUser;
  for (const [id, raw] of Object.entries(ownership)) {
    if (id === "default" || id === ownerId) continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) return "permission";
    if (value === OBSERVER()) continue;
    if (value === OWNER() && isGMId(id, roster, viewer)) continue;
    return "permission";
  }
  return null;
}

/** Ready trusted outbox grants: NONE default, sole bound sender OWNER, other entries OBSERVER. */
export function trustedOutboxGrantProblem(page, ownerId) {
  const ownership = page?.ownership;
  if (!isRecord(ownership)) return "permission";
  if (!Object.hasOwn(ownership, "default")) return "permission";
  const defaultValue = Number(ownership.default);
  if (!Number.isFinite(defaultValue) || defaultValue !== NONE()) return "permission";
  if (typeof ownerId !== "string" || !ownerId) return "permission";
  if (!Object.hasOwn(ownership, ownerId)) return "permission";
  const ownerValue = Number(ownership[ownerId]);
  if (!Number.isFinite(ownerValue) || ownerValue !== OWNER()) return "permission";
  for (const [id, raw] of Object.entries(ownership)) {
    if (id === "default" || id === ownerId) continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value !== OBSERVER()) return "permission";
  }
  return null;
}

function addToMap(map, id, userId) {
  if (typeof id !== "string" || !id) return;
  let owners = map.get(id);
  if (!owners) {
    owners = [];
    map.set(id, owners);
  }
  if (!owners.includes(userId)) owners.push(userId);
}

/**
 * Parses only the trusted parent's provisioning registry. Returns normalized bindings plus maps
 * of page ids to their claimed parent-binding users. Malformed entries fail the whole scan.
 */
export function scanProvisionRegistry(container) {
  const outboxPageOwners = new Map();
  const workspacePageOwners = new Map();
  const pendingOutboxOwners = new Map();
  const pendingWorkspaceOwners = new Map();
  const raw = container?.flags?.[MODULE_ID]?.[PROVISION_FLAG]?.entries;
  if (raw === undefined) {
    return {
      ok: true, entries: {}, outboxPageOwners, workspacePageOwners,
      pendingOutboxOwners, pendingWorkspaceOwners
    };
  }
  if (!isRecord(raw)) return { ok: false, reason: "registry" };
  const entries = {};
  for (const [userId, rawEntry] of Object.entries(raw)) {
    if (rawEntry === undefined) continue;
    if (!isRecord(rawEntry)) return { ok: false, reason: "registry" };
    const entry = {
      outboxPageId: null, workspacePageId: null,
      outboxProvision: null, workspaceProvision: null
    };
    for (const field of ["outboxPageId", "workspacePageId"]) {
      const value = rawEntry[field];
      if (value === undefined || value === null) entry[field] = null;
      else if (typeof value === "string" && value) entry[field] = value;
      else return { ok: false, reason: "registry" };
    }
    for (const [field, kind] of [
      [OUTBOX_PROVISION_PENDING, "outbox"],
      [WORKSPACE_PROVISION_PENDING, "workspace"]
    ]) {
      if (!Object.hasOwn(rawEntry, field)) continue;
      const record = rawEntry[field];
      if (!isRecord(record) || Object.keys(record).sort().join(",") !== "kind,pageId,userId"
          || typeof record.pageId !== "string" || !record.pageId
          || record.userId !== userId || record.kind !== kind) {
        return { ok: false, reason: "registry" };
      }
      entry[field] = { pageId: record.pageId };
    }
    entries[userId] = entry;
    addToMap(outboxPageOwners, entry.outboxPageId, userId);
    addToMap(workspacePageOwners, entry.workspacePageId, userId);
    if (entry.outboxProvision) addToMap(pendingOutboxOwners, entry.outboxProvision.pageId, userId);
    if (entry.workspaceProvision) {
      addToMap(pendingWorkspaceOwners, entry.workspaceProvision.pageId, userId);
    }
  }
  return {
    ok: true, entries, outboxPageOwners, workspacePageOwners,
    pendingOutboxOwners, pendingWorkspaceOwners
  };
}

function hasAny(map, id) {
  return (map.get(id)?.length ?? 0) > 0;
}

function hasOther(map, id, userId) {
  return (map.get(id) ?? []).some(owner => owner !== userId);
}

/** Rejects ambiguous, duplicate or cross-kind parent bindings before provisioning writes. */
export function outboxSetupConflict(scan, userId) {
  if (!scan?.ok) return "registry";
  const entry = scan.entries[userId] ?? {
    outboxPageId: null, workspacePageId: null,
    outboxProvision: null, workspaceProvision: null
  };
  if (entry.outboxPageId) {
    const id = entry.outboxPageId;
    if ((scan.outboxPageOwners.get(id)?.length ?? 0) > 1) return "duplicate";
    if (hasAny(scan.workspacePageOwners, id)) return "cross-kind";
    if (hasOther(scan.pendingOutboxOwners, id, userId)
        || hasAny(scan.pendingWorkspaceOwners, id)) return "pending";
  }
  if (entry.workspacePageId) {
    const id = entry.workspacePageId;
    if ((scan.workspacePageOwners.get(id)?.length ?? 0) > 1) return "duplicate";
    if (hasAny(scan.outboxPageOwners, id)) return "cross-kind";
    if (hasOther(scan.pendingOutboxOwners, id, userId)
        || hasOther(scan.pendingWorkspaceOwners, id, userId)) return "pending";
  }
  if (entry.outboxProvision) {
    const id = entry.outboxProvision.pageId;
    if (entry.workspacePageId === id) return "cross-kind";
    if (entry.outboxPageId && entry.outboxPageId !== id) return "pending";
    if (hasOther(scan.outboxPageOwners, id, userId)
        || hasAny(scan.workspacePageOwners, id)
        || hasOther(scan.pendingOutboxOwners, id, userId)
        || hasAny(scan.pendingWorkspaceOwners, id)) return "pending";
  }
  if (entry.workspaceProvision) {
    const id = entry.workspaceProvision.pageId;
    if (entry.outboxPageId === id || entry.outboxProvision?.pageId === id) return "cross-kind";
    if (hasAny(scan.outboxPageOwners, id) || hasAny(scan.pendingOutboxOwners, id)) {
      return "cross-kind";
    }
    if (entry.workspacePageId && entry.workspacePageId !== id) return "pending";
    if (hasOther(scan.workspacePageOwners, id, userId)
        || hasOther(scan.pendingWorkspaceOwners, id, userId)) return "duplicate";
  }
  return null;
}

function lookupBindingProblem(scan, userId, pageId = null) {
  if (!scan?.ok) return "registry";
  const entry = scan.entries[userId];
  if (!entry) return "missing";
  if (entry.outboxProvision || entry.workspaceProvision) return "pending";
  if (!entry.outboxPageId) return "missing";
  if (pageId !== null && entry.outboxPageId !== pageId) return "binding";
  const id = entry.outboxPageId;
  if ((scan.outboxPageOwners.get(id)?.length ?? 0) !== 1) return "binding";
  if (hasAny(scan.workspacePageOwners, id)) return "cross-kind";
  if (hasAny(scan.pendingOutboxOwners, id) || hasAny(scan.pendingWorkspaceOwners, id)) {
    return "pending";
  }
  if (entry.workspacePageId) {
    const workspaceId = entry.workspacePageId;
    if ((scan.workspacePageOwners.get(workspaceId)?.length ?? 0) !== 1) return "binding";
    if (hasAny(scan.outboxPageOwners, workspaceId)) return "cross-kind";
    if (hasAny(scan.pendingOutboxOwners, workspaceId)
        || hasAny(scan.pendingWorkspaceOwners, workspaceId)) return "pending";
  }
  return null;
}

function resolveContainer(container) {
  if (container !== undefined) return container;
  try {
    const ids = getContainerIds();
    return ids?.private ? globalThis.game?.journal?.get?.(ids.private) ?? null : null;
  } catch {
    return null;
  }
}

function buildTrustedOutbox(scan, userId, {
  container, users, direct, viewer, pageId = null
}) {
  if (lookupBindingProblem(scan, userId, pageId)) return null;
  const user = userById(users, userId);
  if (!user || !isParticipatingPlayer(user)) return null;
  const entry = scan.entries[userId];
  const page = container?.pages?.get?.(entry.outboxPageId) ?? null;
  if (!page || page.id !== entry.outboxPageId) return null;
  if (outboxPageProblem(page, userId, { requireReady: true })) return null;
  if (trustedOutboxGrantProblem(page, userId)) return null;
  if (!sameOwnershipMap(page.ownership, desiredOutboxOwnership(userId, { direct, users }))) {
    return null;
  }
  if (!viewer) return null;
  if (!viewer.isGM) {
    if (!isParticipatingPlayer(viewer)) return null;
    if (Number(ownershipLevel(page.ownership, viewer.id)) < OBSERVER()) return null;
  }
  return {
    userId,
    ownerUserId: userId,
    outboxPageId: entry.outboxPageId,
    workspacePageId: entry.workspacePageId ?? null,
    page
  };
}

function workspacePageActiveProblem(page, userId) {
  if (!page || typeof page.id !== "string" || !page.id) return "missing";
  if (page.type !== PRIVATE_TYPE) return "type";
  const moduleFlags = page.flags?.[MODULE_ID];
  if (!isRecord(moduleFlags)) return "kind";
  if (Object.hasOwn(moduleFlags, OUTBOX_FLAG)) return "kind";
  const flags = moduleFlags[PRIVATE_FLAG];
  if (!isRecord(flags)) return "kind";
  if (typeof userId !== "string" || !userId || flags.ownerUserId !== userId) return "kind";
  if (flags.pendingOwnerUserId) return "kind";
  if (flags.state !== "active") return "kind";
  if (flags.provisioningState !== undefined && flags.provisioningState !== "ready") return "kind";
  // Presence is enough for discovery; never parse or otherwise read workspace contents here.
  if (!Object.hasOwn(flags, "workspace")) return "kind";
  if (!sameOwnershipMap(page.ownership, ownerOnlyOwnership(userId))) return "permission";
  return null;
}

function boundWorkspaceActive(scan, container, userId) {
  const entry = scan.entries[userId];
  if (!entry?.workspacePageId) return false;
  const id = entry.workspacePageId;
  if ((scan.workspacePageOwners.get(id)?.length ?? 0) !== 1) return false;
  if (hasAny(scan.outboxPageOwners, id)) return false;
  if (hasAny(scan.pendingOutboxOwners, id) || hasAny(scan.pendingWorkspaceOwners, id)) {
    return false;
  }
  const page = container?.pages?.get?.(id) ?? null;
  if (!page || page.id !== id) return false;
  return workspacePageActiveProblem(page, userId) === null;
}

/**
 * Validated lookup for future direct transport. Derives sender identity from the GM-owned
 * parent binding, verifies the page's unique/pending-free binding, type/kind/ready/owner/grants
 * and current participation, and returns a small descriptor or null on any refusal.
 */
export function lookupTrustedOutbox(userId, {
  container = undefined,
  users = undefined,
  direct = undefined,
  viewer = undefined,
  scan = null
} = {}) {
  if (typeof userId !== "string" || !userId) return null;
  const resolvedContainer = resolveContainer(container);
  if (!resolvedContainer) return null;
  const resolvedUsers = users === undefined ? globalThis.game?.users : users;
  const resolvedDirect = direct === undefined ? isDirectWriteMode() : !!direct;
  const resolvedViewer = viewer === undefined ? (globalThis.game?.user ?? null) : viewer;
  const registry = scan ?? scanProvisionRegistry(resolvedContainer);
  return buildTrustedOutbox(registry, userId, {
    container: resolvedContainer, users: resolvedUsers, direct: resolvedDirect,
    viewer: resolvedViewer
  });
}

/** Validated lookup by outbox page id; sender identity still comes only from the parent. */
export function lookupTrustedOutboxByPage(pageId, {
  container = undefined,
  users = undefined,
  direct = undefined,
  viewer = undefined,
  scan = null
} = {}) {
  if (typeof pageId !== "string" || !pageId) return null;
  const resolvedContainer = resolveContainer(container);
  if (!resolvedContainer) return null;
  const resolvedUsers = users === undefined ? globalThis.game?.users : users;
  const resolvedDirect = direct === undefined ? isDirectWriteMode() : !!direct;
  const resolvedViewer = viewer === undefined ? (globalThis.game?.user ?? null) : viewer;
  const registry = scan ?? scanProvisionRegistry(resolvedContainer);
  if (!registry?.ok) return null;
  const owners = registry.outboxPageOwners.get(pageId) ?? [];
  if (owners.length !== 1) return null;
  return buildTrustedOutbox(registry, owners[0], {
    container: resolvedContainer, users: resolvedUsers, direct: resolvedDirect,
    viewer: resolvedViewer, pageId
  });
}

/**
 * Lists peer recipients that have both a validated provisioned outbox and an active workspace
 * bound in the trusted parent. Workspace contents are never read and the current viewer is
 * excluded by default.
 */
export function listEligibleOutboxRecipients({
  container = undefined,
  users = undefined,
  direct = undefined,
  viewer = undefined,
  excludeUserId = undefined,
  includeSelf = false
} = {}) {
  const resolvedContainer = resolveContainer(container);
  if (!resolvedContainer) return [];
  const resolvedUsers = users === undefined ? globalThis.game?.users : users;
  const resolvedDirect = direct === undefined ? isDirectWriteMode() : !!direct;
  const resolvedViewer = viewer === undefined ? (globalThis.game?.user ?? null) : viewer;
  if (!resolvedViewer) return [];
  const scan = scanProvisionRegistry(resolvedContainer);
  if (!scan.ok) return [];
  const excluded = includeSelf ? null
    : (excludeUserId === undefined ? resolvedViewer.id : excludeUserId);
  const seen = new Set();
  const recipients = [];
  for (const user of usersList(resolvedUsers)) {
    if (!user || !isParticipatingPlayer(user)) continue;
    if (typeof user.id !== "string" || !user.id || seen.has(user.id)) continue;
    seen.add(user.id);
    if (excluded && user.id === excluded) continue;
    const lookup = buildTrustedOutbox(scan, user.id, {
      container: resolvedContainer, users: resolvedUsers, direct: resolvedDirect,
      viewer: resolvedViewer
    });
    if (!lookup) continue;
    if (!boundWorkspaceActive(scan, resolvedContainer, user.id)) continue;
    recipients.push(lookup);
  }
  return recipients;
}
