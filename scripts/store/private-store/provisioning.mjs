/**
 * Trusted private provisioning record validation.
 *
 * Pure parsing and structural checks for the GM-owned parent registry, pending
 * provisioning records, workspace release intents and page-kind compatibility.
 * These helpers read only the container/page/roster inputs passed to them; all
 * writes, queues and recovery ordering stay in `../private-store.mjs`.
 */

import { t } from "../../i18n.mjs";
import { MODULE_ID } from "../write-mode.mjs";
import { OUTBOX_FLAG, outboxPageProblem } from "./outboxes.mjs";

const PRIVATE_FLAG = "private";
const PRIVATE_TYPE = "text";
const PROVISION_FLAG = "privateProvisioning";
export const WORKSPACE_RELEASE_FIELD = "workspaceRelease";

function level(name) {
  const fallback = { NONE: 0, OWNER: 3 }[name];
  const configured = Number(globalThis.CONST?.DOCUMENT_OWNERSHIP_LEVELS?.[name] ?? fallback);
  return Number.isFinite(configured) ? configured : fallback;
}

const NONE = () => level("NONE");
const OWNER = () => level("OWNER");

export function provisionError(user, key = "JN.Private.ProvisionBindingConflict") {
  return new Error(t(key, { user: user?.name ?? user?.id ?? "" }));
}

export function registryEntry(container, user) {
  const entries = container?.flags?.[MODULE_ID]?.[PROVISION_FLAG]?.entries;
  if (entries !== undefined && (entries === null || typeof entries !== "object" || Array.isArray(entries))) {
    throw provisionError(user);
  }
  const entry = entries?.[user.id];
  if (entry === undefined) return {};
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    throw provisionError(user);
  }
  return entry;
}

export function registryBinding(entry, field, user) {
  const value = entry[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value) throw provisionError(user);
  return value;
}

export function pendingProvision(entry, field, user, kind) {
  if (!Object.hasOwn(entry, field)) return null;
  const record = entry[field];
  if (!record || typeof record !== "object" || Array.isArray(record)
      || Object.keys(record).sort().join(",") !== "kind,pageId,userId"
      || typeof record.pageId !== "string" || !record.pageId
      || record.userId !== user.id || record.kind !== kind) {
    throw provisionError(user);
  }
  return record.pageId;
}

export function pageKindProblem(page, userId, kind) {
  if (!page || typeof page.id !== "string") return "missing";
  if (page.type !== PRIVATE_TYPE) return "type";
  const moduleFlags = page.flags?.[MODULE_ID];
  if (!moduleFlags || typeof moduleFlags !== "object" || Array.isArray(moduleFlags)) return "kind";
  if (kind === "workspace") {
    if (Object.hasOwn(moduleFlags, OUTBOX_FLAG)) return "kind";
    const flags = moduleFlags[PRIVATE_FLAG];
    if (!flags || typeof flags !== "object" || Array.isArray(flags)) return "kind";
    if (flags.ownerUserId !== userId || flags.pendingOwnerUserId
        || flags.state !== "active") return "kind";
    if (typeof flags.workspace !== "string" || !flags.workspace) return "kind";
    if (flags.provisioningState !== undefined && flags.provisioningState !== "initializing"
        && flags.provisioningState !== "ready") return "kind";
    return null;
  }
  if (kind === "outbox") {
    return outboxPageProblem(page, userId, { requireReady: false });
  }
  return "kind";
}

/**
 * Grants that an interrupted GM creation may legitimately have produced: the target user plus
 * at most the creating GM's explicit OWNER entry. Anything else is damaged and is refused
 * before any ownership write.
 */
export function pendingGrantProblem(page, userId, {
  users = globalThis.game?.users,
  currentUser = globalThis.game?.user
} = {}) {
  const ownership = page?.ownership;
  if (!ownership || typeof ownership !== "object" || Array.isArray(ownership)) return "permission";
  if (Object.hasOwn(ownership, "default") && Number(ownership.default) !== NONE()) return "permission";
  let owns = false;
  for (const [id, rawLevel] of Object.entries(ownership)) {
    if (id === "default") continue;
    const level = Number(rawLevel);
    if (!Number.isFinite(level)) return "permission";
    if (id === userId) {
      if (level !== OWNER()) return "permission";
      owns = true;
      continue;
    }
    const user = users?.get?.(id);
    const isGM = user?.isGM === true || (id === currentUser?.id && currentUser?.isGM === true);
    if (!isGM || level !== OWNER()) return "permission";
  }
  return owns ? null : "permission";
}

export function relatedProvisionPage(page, userId, kind) {
  const flags = page?.flags?.[MODULE_ID];
  if (!flags || typeof flags !== "object") return false;
  if (kind === "workspace") {
    const privateFlags = flags[PRIVATE_FLAG];
    return !!privateFlags && typeof privateFlags === "object"
      && (privateFlags.ownerUserId === userId || privateFlags.pendingOwnerUserId === userId);
  }
  const outboxFlags = flags[OUTBOX_FLAG];
  return !!outboxFlags && typeof outboxFlags === "object" && outboxFlags.ownerUserId === userId;
}

export function releaseRecord(entry, user) {
  if (!Object.hasOwn(entry, WORKSPACE_RELEASE_FIELD)) return null;
  const record = entry[WORKSPACE_RELEASE_FIELD];
  if (!record || typeof record !== "object" || Array.isArray(record)
      || Object.keys(record).sort().join(",") !== "action,pageId,userId"
      || typeof record.pageId !== "string" || !record.pageId
      || record.userId !== user.id
      || (record.action !== "detach" && record.action !== "decline"
        && record.action !== "remove")) {
    throw provisionError(user);
  }
  return record;
}

function registryUsers(users, userId) {
  return { id: userId, name: users?.get?.(userId)?.name ?? userId };
}

export function removalEvidenceUsers(container, pageId, {
  users = globalThis.game?.users
} = {}) {
  const rawEntries = container?.flags?.[MODULE_ID]?.[PROVISION_FLAG]?.entries;
  if (rawEntries === undefined) return [];
  if (rawEntries === null || typeof rawEntries !== "object" || Array.isArray(rawEntries)) {
    throw provisionError({ id: pageId, name: pageId });
  }
  const found = [];
  for (const [userId, entry] of Object.entries(rawEntries)) {
    if (entry === undefined) continue;
    const user = registryUsers(users, userId);
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw provisionError(user);
    }
    const release = releaseRecord(entry, user);
    if (release?.pageId === pageId && release.action === "remove") found.push(userId);
  }
  return found;
}

export function matchingReleaseUsers(container, pageId, {
  users = globalThis.game?.users
} = {}) {
  const rawEntries = container?.flags?.[MODULE_ID]?.[PROVISION_FLAG]?.entries;
  if (rawEntries === undefined) return [];
  if (rawEntries === null || typeof rawEntries !== "object" || Array.isArray(rawEntries)) {
    throw provisionError({ id: pageId, name: pageId });
  }
  const found = [];
  for (const [userId, entry] of Object.entries(rawEntries)) {
    if (entry === undefined) continue;
    const user = registryUsers(users, userId);
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw provisionError(user);
    }
    const release = releaseRecord(entry, user);
    if (release?.pageId === pageId) found.push(userId);
  }
  return found;
}
