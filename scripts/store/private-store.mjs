/**
 * Owner-scoped private journal store.
 *
 * This module owns the private journal container/page lifecycle and the single
 * workspace CAS path (`rev` guard + per-page serialized writes). The persisted
 * workspace schema and pure normalization live in `./private-store/workspace.mjs`,
 * note projection/placement/creation in `./private-store/notes.mjs`, transfer
 * record rules in `./private-store/transfers.mjs` and the history persistence
 * adapters in `./private-store/history.mjs`. There is no shared socket or shared
 * CAS here.
 */

import { hasWriteAuthority } from "../socket/authority.mjs";
import { isDirectWriteMode } from "./write-mode.mjs";
import { recordPrivateCanvas } from "./private-store/canvas-history.mjs";
import { getContainerIds } from "./containers.mjs";
import { candidatePageId } from "./page-creation.mjs";
import { isParticipatingPlayer, isPrivateDeskUser } from "./write-mode.mjs";
import { randomDeskName } from "../private-desk-names.mjs";
import { DEFAULT_BOARD_ID, DEFAULT_BOARD_SIZE, placeNewMember } from "../visual-boards.mjs";
import { t } from "../i18n.mjs";
import { stableHash } from "../clipboard-model.mjs";
import { importPrivateTransfer } from "../private-transfer.mjs";
import {
  MAX_ACCEPTED_TRANSFERS, MAX_PENDING_PER_SENDER, MAX_PENDING_TRANSFERS,
  RESERVED_TRANSFER_IDS, TRANSFER_ID_RE,
  applyTransferSummary, cleanTransferRecords, partitionExpiredTransfers, validateTransferRecord
} from "./private-store/transfers.mjs";
import {
  activeProvisionedWorkspacePage, directTransferError, isDirectReceiptId
} from "./private-store/direct-transfers.mjs";
import { DirectDelivery } from "./private-store/direct-delivery.mjs";
import {
  PrivateIncompatibleFormat, emptyWorkspace, inspectWorkspace, requireCurrentWorkspace
} from "./private-store/workspace.mjs";
import {
  findFreeSpot, makePrivateNote, noteViewFor
} from "./private-store/notes.mjs";
import {
  checkpointHistoryIfDue as checkpointHistoryIfDueAdapter,
  deleteHistory as deleteHistoryAdapter,
  listHistory as listHistoryAdapter,
  recordHistory as recordHistoryAdapter,
  recordPreRestore as recordPreRestoreAdapter
} from "./private-store/history.mjs";
import {
  OUTBOX_FLAG, PROVISION_FLAG, OUTBOX_PROVISION_PENDING, WORKSPACE_PROVISION_PENDING,
  desiredOutboxOwnership, outboxPageProblem, pendingOutboxGrantProblem,
  trustedOutboxGrantProblem, scanProvisionRegistry, outboxSetupConflict,
  lookupTrustedOutbox, lookupTrustedOutboxByPage, listEligibleOutboxRecipients
} from "./private-store/outboxes.mjs";

const MODULE_ID = "fvtt-journalinator";
const PRIVATE_TYPE = "text";
const FLAG = "private";
const TRANSFERS_FLAG = "transfers";
const SENT_TRANSFERS_FLAG = "sentTransferReceipts";
const ASSIGNMENTS_FLAG = "pendingAssignments";
const WORKSPACE_RELEASE_FIELD = "workspaceRelease";
const MAX_NAME_LENGTH = 100;
const PROVISION_CANDIDATES = 16;

/** Per-page serialization for every private workspace save, across tabs/widgets in this client. */
const pageWriteTails = new Map();
let provisionTail = Promise.resolve();

function queuePageWrite(key, task) {
  const previous = pageWriteTails.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(() => undefined, () => undefined);
  pageWriteTails.set(key, tail);
  tail.then(() => {
    if (pageWriteTails.get(key) === tail) pageWriteTails.delete(key);
  }, () => {
    if (pageWriteTails.get(key) === tail) pageWriteTails.delete(key);
  });
  return run;
}
/**
 * Coordinate clients in one browser profile, including direct saves when the GM is offline.
 * The server read inside the lock catches a previous write even if its hook is still in flight.
 * Foundry has no conditional update, so independent profiles cannot share this lock.
 */
function workspaceLockName(pageId) {
  return `fvtt-journalinator:workspace:${JSON.stringify([game.world?.id, pageId])}`;
}

function withWorkspaceLock(pageId, action) {
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== "function") return action();
  return locks.request(workspaceLockName(pageId), { mode: "exclusive" }, action);
}

function rememberWorkspaceRevision(pageId, rev) {
  try {
    globalThis.localStorage?.setItem(workspaceLockName(pageId), String(rev));
  } catch { /* Foundry's document hook still refreshes the local copy. */ }
}

async function readWorkspacePage(page) {
  let recordedRevision = 0;
  try {
    recordedRevision = Number(globalThis.localStorage?.getItem(workspaceLockName(page.id)));
  } catch { /* Storage can be disabled. */ }
  // Online writes normally read the active GM's serialized state. A tab that just acquired
  // the lock may still need the server copy when the previous tab's update hook is in flight.
  const currentRev = Number(page.flags?.[MODULE_ID]?.[FLAG]?.rev ?? 0);
  if (game.users?.activeGM && !(recordedRevision > currentRev)) return page;
  const documentClass = page.constructor;
  const database = documentClass.database;
  if (typeof database?.get !== "function" || !page.parent) return page;
  const pages = await database.get(documentClass, {
    parent: page.parent, query: { _id: page.id }
  }, game.user);
  return pages.find(stored => stored.id === page.id) ?? null;
}

const NONE = () => CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE;
const OWNER = () => CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER;

/**
 * Exact ownership patch for a private page. Foundry recursively merges object updates, so
 * writing `ownership: { default: NONE }` alone leaves every previously granted user entry in
 * place. Emit explicit deletion markers for all non-target user ids first.
 */
/** Effective permission for one user id under Foundry's ownership map. */
function ownershipLevel(page, userId) {
  if (!userId || !page?.ownership) return 0;
  if (Object.hasOwn(page.ownership, userId)) return page.ownership[userId] ?? 0;
  return page.ownership.default ?? 0;
}

/**
 * Full desired private-page ownership map. Foundry v14 does not accept legacy
 * `ownership.-=<id>` keys inside its ownership ObjectField, so callers replace the whole map
 * non-recursively instead of emitting deletion keys.
 */
function desiredOwnership(page, ownerId = null) {
  const next = { default: NONE() };
  if (ownerId) next[ownerId] = OWNER();
  return next;
}

function isActiveGMWithAuthority() {
  return !!(game.user?.isGM && game.users?.activeGM?.id === game.user.id && hasWriteAuthority());
}

function userById(users, userId) {
  if (!users || typeof userId !== "string" || !userId) return null;
  if (typeof users.get === "function") {
    const user = users.get(userId);
    if (user) return user;
  }
  return [...(users ?? [])].find(user => user?.id === userId) ?? null;
}

function sameOwnership(left, right) {
  const a = left && typeof left === "object" ? left : {};
  const b = right && typeof right === "object" ? right : {};
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(key => Object.hasOwn(b, key) && Number(a[key]) === Number(b[key]));
}

async function updateOwnership(page, ownerId = null, intended = null) {
  if (!page || typeof page.update !== "function") return;
  const desired = intended ?? desiredOwnership(page, ownerId);
  if (sameOwnership(page.ownership, desired)) return;
  const updated = await page.update({ ownership: desired }, { recursive: false });
  if (updated === null || updated === false || !sameOwnership(page.ownership, desired)) {
    throw new Error(t("JN.Private.InconsistentAssignment"));
  }
}

/** Fresh stored page read. Foundry returns a detached snapshot usable only for verification. */
async function readPageFresh(container, id) {
  const DocumentClass = globalThis.JournalEntryPage;
  const database = DocumentClass?.database;
  if (typeof database?.get !== "function") return container.pages.get(id) ?? null;
  const pages = await database.get(DocumentClass, {
    parent: container, query: { _id: id }
  }, game.user);
  return pages?.find(candidate => candidate.id === id) ?? null;
}

class PrivateStore {
  #direct;

  constructor() {
    this.#direct = new DirectDelivery({
      store: this,
      readPageFresh,
      queuePageWrite,
      withWorkspaceLock,
      importAccepted: (pageId, actorId, receiptId, transfer) =>
        this.#importDirectAccepted(pageId, actorId, receiptId, transfer)
    });
  }

  /** The private journal container entry. Also hosts pending transfer flags. */
  container() {
    const ids = getContainerIds();
    return ids?.private ? game.journal.get(ids.private) ?? null : null;
  }

  pages() {
    return [...(this.container()?.pages ?? [])]
      .filter(page => page.flags?.[MODULE_ID]?.[FLAG]?.ownerUserId !== undefined
        || page.flags?.[MODULE_ID]?.[FLAG]?.state !== undefined
        || page.flags?.[MODULE_ID]?.[FLAG]?.workspace !== undefined);
  }

  outboxes() {
    const container = this.container();
    if (!container) return [];
    const scan = scanProvisionRegistry(container);
    if (!scan.ok) return [];
    const ids = new Set();
    for (const entry of Object.values(scan.entries)) {
      if (entry.outboxPageId) ids.add(entry.outboxPageId);
    }
    return [...(container.pages ?? [])].filter(page => ids.has(page.id));
  }

  provisioningRegistry() {
    return this.container()?.flags?.[MODULE_ID]?.[PROVISION_FLAG]?.entries ?? {};
  }

  #provisionError(user, key = "JN.Private.ProvisionBindingConflict") {
    return new Error(t(key, { user: user?.name ?? user?.id ?? "" }));
  }

  #registryEntry(user) {
    const entries = this.container()?.flags?.[MODULE_ID]?.[PROVISION_FLAG]?.entries;
    if (entries !== undefined && (entries === null || typeof entries !== "object" || Array.isArray(entries))) {
      throw this.#provisionError(user);
    }
    const entry = entries?.[user.id];
    if (entry === undefined) return {};
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw this.#provisionError(user);
    }
    return entry;
  }

  #registryBinding(entry, field, user) {
    const value = entry[field];
    if (value === undefined || value === null) return null;
    if (typeof value !== "string" || !value) throw this.#provisionError(user);
    return value;
  }

  #pendingProvision(entry, field, user, kind) {
    if (!Object.hasOwn(entry, field)) return null;
    const record = entry[field];
    if (!record || typeof record !== "object" || Array.isArray(record)
        || Object.keys(record).sort().join(",") !== "kind,pageId,userId"
        || typeof record.pageId !== "string" || !record.pageId
        || record.userId !== user.id || record.kind !== kind) {
      throw this.#provisionError(user);
    }
    return record.pageId;
  }

  #pageKindProblem(page, userId, kind) {
    if (!page || typeof page.id !== "string") return "missing";
    if (page.type !== PRIVATE_TYPE) return "type";
    const moduleFlags = page.flags?.[MODULE_ID];
    if (!moduleFlags || typeof moduleFlags !== "object" || Array.isArray(moduleFlags)) return "kind";
    if (kind === "workspace") {
      if (Object.hasOwn(moduleFlags, OUTBOX_FLAG)) return "kind";
      const flags = moduleFlags[FLAG];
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
  #pendingGrantProblem(page, userId) {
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
      const user = game.users?.get?.(id);
      const isGM = user?.isGM === true || (id === game.user?.id && game.user?.isGM === true);
      if (!isGM || level !== OWNER()) return "permission";
    }
    return owns ? null : "permission";
  }

  #relatedProvisionPage(page, userId, kind) {
    const flags = page?.flags?.[MODULE_ID];
    if (!flags || typeof flags !== "object") return false;
    if (kind === "workspace") {
      const privateFlags = flags[FLAG];
      return !!privateFlags && typeof privateFlags === "object"
        && (privateFlags.ownerUserId === userId || privateFlags.pendingOwnerUserId === userId);
    }
    const outboxFlags = flags[OUTBOX_FLAG];
    return !!outboxFlags && typeof outboxFlags === "object" && outboxFlags.ownerUserId === userId;
  }

  async #bindProvision(userId, patch, { clearReleasePageId = null } = {}) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const owner = game.users?.get?.(userId) ?? { id: userId, name: userId };
    const changes = {
      [`flags.${MODULE_ID}.${PROVISION_FLAG}.version`]: 1,
      ...Object.fromEntries(Object.entries(patch).map(([key, value]) =>
        [`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${userId}.${key}`, value]))
    };
    let retiredRelease = false;
    if (clearReleasePageId) {
      const release = this.#releaseRecord(this.#registryEntry(owner), owner);
      if (release?.pageId === clearReleasePageId) {
        changes[`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${userId}.-=${WORKSPACE_RELEASE_FIELD}`] =
          null;
        retiredRelease = true;
      }
    }
    const updated = await container.update(changes);
    const stored = this.provisioningRegistry()[userId] ?? {};
    if (updated === null || updated === false
        || Object.entries(patch).some(([key, value]) => stored[key] !== value)
        || (retiredRelease && stored && Object.hasOwn(stored, WORKSPACE_RELEASE_FIELD))) {
      throw this.#provisionError(owner);
    }
  }

  async #writeProvisionPending(user, field, pageId, kind) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const updated = await container.update({
      [`flags.${MODULE_ID}.${PROVISION_FLAG}.version`]: 1,
      [`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${user.id}.${field}`]:
        { pageId, userId: user.id, kind }
    });
    const stored = this.provisioningRegistry()[user.id]?.[field];
    if (updated === null || updated === false || !stored
        || stored.pageId !== pageId || stored.userId !== user.id || stored.kind !== kind) {
      throw this.#provisionError(user);
    }
  }

  async #clearProvisionPending(user, field) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const updated = await container.update({
      [`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${user.id}.-=${field}`]: null
    });
    const entry = this.provisioningRegistry()[user.id];
    if (updated === null || updated === false || (entry && Object.hasOwn(entry, field))) {
      throw this.#provisionError(user);
    }
  }

  async #finalizeProvision(user, bindingField, pageId, pendingField, bind = true) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const changes = {
      [`flags.${MODULE_ID}.${PROVISION_FLAG}.version`]: 1,
      [`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${user.id}.-=${pendingField}`]: null
    };
    if (bind) {
      changes[`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${user.id}.${bindingField}`] = pageId;
    }
    const updated = await container.update(changes);
    const entry = this.provisioningRegistry()[user.id];
    if (updated === null || updated === false || (entry && Object.hasOwn(entry, pendingField))
        || (bind && (!entry || entry[bindingField] !== pageId))) {
      throw this.#provisionError(user);
    }
  }

  #releaseRecord(entry, user) {
    if (!Object.hasOwn(entry, WORKSPACE_RELEASE_FIELD)) return null;
    const record = entry[WORKSPACE_RELEASE_FIELD];
    if (!record || typeof record !== "object" || Array.isArray(record)
        || Object.keys(record).sort().join(",") !== "action,pageId,userId"
        || typeof record.pageId !== "string" || !record.pageId
        || record.userId !== user.id
        || (record.action !== "detach" && record.action !== "decline"
          && record.action !== "remove")) {
      throw this.#provisionError(user);
    }
    return record;
  }

  #removalEvidenceUsers(pageId) {
    const rawEntries = this.container()?.flags?.[MODULE_ID]?.[PROVISION_FLAG]?.entries;
    if (rawEntries === undefined) return [];
    if (rawEntries === null || typeof rawEntries !== "object" || Array.isArray(rawEntries)) {
      throw this.#provisionError({ id: pageId, name: pageId });
    }
    const users = [];
    for (const [userId, entry] of Object.entries(rawEntries)) {
      if (entry === undefined) continue;
      const user = { id: userId, name: game.users?.get?.(userId)?.name ?? userId };
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        throw this.#provisionError(user);
      }
      const release = this.#releaseRecord(entry, user);
      if (release?.pageId === pageId && release.action === "remove") users.push(userId);
    }
    return users;
  }

  async #workspacePageExists(container, pageId) {
    if (container?.pages?.get?.(pageId)) return true;
    const fresh = await readPageFresh(container, pageId);
    return !!fresh && fresh.id === pageId;
  }

  async #writeRemovalIntents(pageId, userIds) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const unique = [...new Set((userIds ?? []).filter(id => typeof id === "string" && id))];
    if (!unique.length) return [];
    const changes = { [`flags.${MODULE_ID}.${PROVISION_FLAG}.version`]: 1 };
    for (const userId of unique) {
      changes[`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${userId}.${WORKSPACE_RELEASE_FIELD}`] =
        { pageId, userId, action: "remove" };
    }
    let writeError = null;
    try {
      await container.update(changes);
    } catch (error) {
      writeError = error;
    }
    const after = this.provisioningRegistry() ?? {};
    const confirmed = unique.every(userId => {
      const stored = after?.[userId]?.[WORKSPACE_RELEASE_FIELD];
      return stored && typeof stored === "object" && !Array.isArray(stored)
        && Object.keys(stored).sort().join(",") === "action,pageId,userId"
        && stored.pageId === pageId && stored.userId === userId
        && stored.action === "remove";
    });
    if (!confirmed) throw writeError ?? this.#provisionError({ id: pageId, name: pageId });
    return unique;
  }

  async #cancelRemovalIntents(pageId, priorReleases) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const current = this.provisioningRegistry() ?? {};
    const changes = {};
    const expected = [];
    for (const [userId, prior] of priorReleases) {
      const stored = current?.[userId]?.workspaceRelease;
      if (!stored || stored.pageId !== pageId || stored.userId !== userId
          || stored.action !== "remove") continue;
      if (prior) {
        changes[`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${userId}.${WORKSPACE_RELEASE_FIELD}`] =
          prior;
      } else {
        changes[`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${userId}.-=${WORKSPACE_RELEASE_FIELD}`] =
          null;
      }
      expected.push([userId, prior]);
    }
    if (!Object.keys(changes).length) return true;
    let writeError = null;
    try {
      await container.update(changes);
    } catch (error) {
      writeError = error;
    }
    const after = this.provisioningRegistry() ?? {};
    const failed = expected.some(([userId, prior]) => {
      const stored = after?.[userId]?.workspaceRelease;
      if (!prior) return stored?.pageId === pageId && stored?.action === "remove";
      return !stored || stored.action !== prior.action || stored.pageId !== prior.pageId
        || stored.userId !== prior.userId;
    });
    if (failed) throw writeError ?? this.#provisionError({ id: pageId, name: pageId });
    return true;
  }

  /**
   * Finalizes trusted removal evidence after a workspace page is genuinely gone. Bindings and
   * pending invitations may only be cleared when each affected user carries trusted parent
   * removal intent; an existing page always refuses so a canceled delete keeps its assignment.
   */
  async #finishRemovedWorkspace(pageId) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const rawEntries = container.flags?.[MODULE_ID]?.[PROVISION_FLAG]?.entries;
    if (rawEntries !== undefined
        && (rawEntries === null || typeof rawEntries !== "object" || Array.isArray(rawEntries))) {
      throw this.#provisionError({ id: pageId, name: pageId });
    }
    const entries = rawEntries ?? {};
    const evidenceUsers = new Set();
    const retireReleaseUsers = new Set();
    const bindingUsers = [];
    for (const [userId, entry] of Object.entries(entries)) {
      if (entry === undefined) continue;
      const user = { id: userId, name: game.users?.get?.(userId)?.name ?? userId };
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        throw this.#provisionError(user);
      }
      const release = this.#releaseRecord(entry, user);
      if (release?.pageId === pageId) {
        if (release.action === "remove") evidenceUsers.add(userId);
        else retireReleaseUsers.add(userId);
      }
      if (entry.workspacePageId === pageId) bindingUsers.push(userId);
      else if (entry.workspacePageId !== undefined && entry.workspacePageId !== null
          && typeof entry.workspacePageId !== "string") {
        throw this.#provisionError(user);
      }
    }
    for (const userId of bindingUsers) {
      if (!evidenceUsers.has(userId)) {
        throw this.#provisionError(game.users?.get?.(userId) ?? { id: userId, name: userId });
      }
    }
    const pending = this.pendingAssignments();
    const rawPendingEntries = pending?.entries;
    if (rawPendingEntries !== undefined
        && (rawPendingEntries === null || typeof rawPendingEntries !== "object"
          || Array.isArray(rawPendingEntries))) {
      throw this.#provisionError({ id: pageId, name: pageId });
    }
    const pendingEntries = rawPendingEntries ?? {};
    const hasPending = Object.hasOwn(pendingEntries, pageId);
    const pendingUser = hasPending ? pendingEntries[pageId] : null;
    if (hasPending && (typeof pendingUser !== "string" || !pendingUser
        || !evidenceUsers.has(pendingUser))) {
      throw this.#provisionError(game.users?.get?.(pendingUser) ?? { id: pageId, name: pageId });
    }
    if (await this.#workspacePageExists(container, pageId)) {
      throw this.#provisionError({ id: pageId, name: pageId });
    }
    const changes = {};
    for (const userId of bindingUsers) {
      changes[`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${userId}.workspacePageId`] = null;
    }
    const releaseUsers = new Set([...evidenceUsers, ...retireReleaseUsers]);
    for (const userId of releaseUsers) {
      changes[`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${userId}.-=${WORKSPACE_RELEASE_FIELD}`] =
        null;
    }
    if (hasPending) {
      changes[`flags.${MODULE_ID}.${ASSIGNMENTS_FLAG}.entries.-=${pageId}`] = null;
    }
    if (!Object.keys(changes).length) {
      return { cleared: [], released: [] };
    }
    let writeError = null;
    try {
      await container.update(changes);
    } catch (error) {
      writeError = error;
    }
    const after = this.provisioningRegistry() ?? {};
    const afterPending = this.pendingAssignments()?.entries ?? {};
    const failed = bindingUsers.some(userId => after?.[userId]?.workspacePageId === pageId)
      || [...releaseUsers].some(userId => {
        const release = after?.[userId]?.workspaceRelease;
        return release?.pageId === pageId;
      })
      || (hasPending && Object.hasOwn(afterPending, pageId));
    if (failed) throw writeError ?? this.#provisionError({ id: pageId, name: pageId });
    return { cleared: bindingUsers, released: [...releaseUsers] };
  }

  #matchingReleaseUsers(pageId) {
    const rawEntries = this.container()?.flags?.[MODULE_ID]?.[PROVISION_FLAG]?.entries;
    if (rawEntries === undefined) return [];
    if (rawEntries === null || typeof rawEntries !== "object" || Array.isArray(rawEntries)) {
      throw this.#provisionError({ id: pageId, name: pageId });
    }
    const users = [];
    for (const [userId, entry] of Object.entries(rawEntries)) {
      if (entry === undefined) continue;
      const user = { id: userId, name: game.users?.get?.(userId)?.name ?? userId };
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        throw this.#provisionError(user);
      }
      const release = this.#releaseRecord(entry, user);
      if (release?.pageId === pageId) users.push(userId);
    }
    return users;
  }

  async #writeWorkspaceRelease(user, pageId, action) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const updated = await container.update({
      [`flags.${MODULE_ID}.${PROVISION_FLAG}.version`]: 1,
      [`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${user.id}.${WORKSPACE_RELEASE_FIELD}`]:
        { pageId, userId: user.id, action }
    });
    const stored = this.provisioningRegistry()[user.id]?.[WORKSPACE_RELEASE_FIELD];
    if (updated === null || updated === false || !stored
        || Object.keys(stored).sort().join(",") !== "action,pageId,userId"
        || stored.pageId !== pageId || stored.userId !== user.id || stored.action !== action) {
      throw this.#provisionError(user);
    }
  }

  async #finishWorkspaceRelease(user, pageId, { allPageBindings = false } = {}) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const rawEntries = container.flags?.[MODULE_ID]?.[PROVISION_FLAG]?.entries;
    if (rawEntries !== undefined
        && (rawEntries === null || typeof rawEntries !== "object" || Array.isArray(rawEntries))) {
      throw this.#provisionError(user);
    }
    const entries = rawEntries ?? {};
    const changes = {
      [`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${user.id}.-=${WORKSPACE_RELEASE_FIELD}`]: null
    };
    const cleared = [];
    for (const [userId, binding] of Object.entries(entries)) {
      if (!allPageBindings && userId !== user.id) continue;
      if (binding && typeof binding === "object" && binding.workspacePageId === pageId) {
        changes[`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${userId}.workspacePageId`] = null;
        cleared.push(userId);
      }
    }
    const updated = await container.update(changes);
    const after = this.provisioningRegistry() ?? {};
    if (updated === null || updated === false
        || (after?.[user.id] && Object.hasOwn(after[user.id], WORKSPACE_RELEASE_FIELD))
        || cleared.some(userId => after?.[userId]?.workspacePageId === pageId)) {
      throw this.#provisionError(user);
    }
    return cleared;
  }

  async #recoverRemovedRelease(user, entry) {
    const release = this.#releaseRecord(entry, user);
    if (!release || release.action !== "remove") return false;
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    if (await this.#workspacePageExists(container, release.pageId)) {
      // A canceled delete or interrupted intent leaves the page alive: preserve the assignment.
      throw this.#provisionError(user);
    }
    await this.#finishRemovedWorkspace(release.pageId);
    return true;
  }

  async #recoverWorkspaceRelease(user) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const entry = this.#registryEntry(user);
    const release = this.#releaseRecord(entry, user);
    if (!release) return false;
    if (await this.#recoverRemovedRelease(user, entry)) return true;
    const page = container.pages.get(release.pageId) ?? null;
    if (!page) {
      throw this.#provisionError(user, "JN.Private.ProvisionWorkspaceMissing");
    }
    const pageFlags = page.flags?.[MODULE_ID];
    const flags = pageFlags?.[FLAG];
    const assignments = this.pendingAssignments()?.entries;
    if (page.id !== release.pageId || page.type !== PRIVATE_TYPE
        || !pageFlags || typeof pageFlags !== "object" || Array.isArray(pageFlags)
        || Object.hasOwn(pageFlags, OUTBOX_FLAG)
        || !flags || typeof flags !== "object" || Array.isArray(flags)
        || typeof flags.workspace !== "string" || !flags.workspace
        || !sameOwnership(page.ownership, desiredOwnership(page, null))
        || (assignments && Object.hasOwn(assignments, page.id))) {
      throw this.#provisionError(user);
    }
    if (flags.state === "orphaned") {
      if (flags.ownerUserId || flags.pendingOwnerUserId) throw this.#provisionError(user);
      await this.#finishWorkspaceRelease(user, page.id);
      return true;
    }
    const activePartial = release.action === "detach"
      && flags.state === "active" && flags.ownerUserId === release.userId
      && !flags.pendingOwnerUserId;
    const pendingPartial = (release.action === "detach" || release.action === "decline")
      && flags.state === "pending" && flags.pendingOwnerUserId === release.userId
      && !flags.ownerUserId;
    if (!activePartial && !pendingPartial) throw this.#provisionError(user);
    await this.#detachPage(page);
    await this.#finishWorkspaceRelease(user, page.id);
    return true;
  }

  #workspacePageData(user) {
    const fresh = emptyWorkspace();
    fresh.layout.subBoards = { [DEFAULT_BOARD_ID]: { x: 0, y: 0, ...DEFAULT_BOARD_SIZE,
      name: t("JN.Board.DefaultName"), createdBy: user.id } };
    return {
      name: this.uniqueName(this.defaultName()).slice(0, MAX_NAME_LENGTH),
      type: PRIVATE_TYPE,
      system: {},
      ownership: { default: NONE(), [user.id]: OWNER() },
      flags: {
        [MODULE_ID]: {
          [FLAG]: {
            ownerUserId: user.id, pendingOwnerUserId: null, state: "active", rev: 0,
            provisioningState: "initializing",
            workspace: JSON.stringify(fresh)
          }
        }
      }
    };
  }

  #storedWorkspacePageData(creatorId = "") {
    const fresh = emptyWorkspace();
    fresh.layout.subBoards = { [DEFAULT_BOARD_ID]: { x: 0, y: 0, ...DEFAULT_BOARD_SIZE,
      name: t("JN.Board.DefaultName"), createdBy: typeof creatorId === "string" ? creatorId : "" } };
    return {
      name: this.uniqueName(this.defaultName()).slice(0, MAX_NAME_LENGTH),
      type: PRIVATE_TYPE,
      system: {},
      ownership: desiredOwnership(null, null),
      flags: {
        [MODULE_ID]: {
          [FLAG]: {
            ownerUserId: null, pendingOwnerUserId: null, state: "orphaned", rev: 0,
            workspace: JSON.stringify(fresh)
          }
        }
      }
    };
  }

  #outboxPageData(user) {
    return {
      name: `${user.name ?? user.id} Outbox`, type: PRIVATE_TYPE,
      system: {}, ownership: desiredOutboxOwnership(user.id),
      flags: { [MODULE_ID]: { [OUTBOX_FLAG]: { ownerUserId: user.id, version: 1, ready: false } } }
    };
  }

  async #repairPendingOwnership(page, user, kind = "workspace") {
    if (kind === "outbox") {
      if (pendingOutboxGrantProblem(page, user.id)) throw this.#provisionError(user);
    } else if (this.#pendingGrantProblem(page, user.id)) {
      throw this.#provisionError(user);
    }
    const desired = kind === "outbox"
      ? desiredOutboxOwnership(user.id) : desiredOwnership(page, user.id);
    if (!sameOwnership(page.ownership, desired)) {
      await updateOwnership(page, user.id, desired);
    }
    if (!sameOwnership(page.ownership, desired)) {
      throw this.#provisionError(user);
    }
  }

  async #readCreatedWinner(container, id) {
    let winner = await readPageFresh(container, id);
    if (!winner) winner = await readPageFresh(container, id);
    return winner;
  }

  async #attemptProvisionCreate(user, container, pageId, pageData, kind) {
    try {
      const page = await JournalEntryPage.create({ ...pageData, _id: pageId },
        { parent: container, keepId: true });
      return { page };
    } catch (error) {
      const winner = await this.#readCreatedWinner(container, pageId);
      if (!winner) throw error;
      if (winner.id !== pageId || this.#pageKindProblem(winner, user.id, kind)) {
        return { page: null, conflict: winner };
      }
      return { page: winner };
    }
  }

  async #resumeProvisionedPage(user, container, kind, pageId, registeredId) {
    if (registeredId && registeredId !== pageId) throw this.#provisionError(user);
    const pendingField = kind === "workspace"
      ? WORKSPACE_PROVISION_PENDING : OUTBOX_PROVISION_PENDING;
    const pageData = kind === "workspace"
      ? this.#workspacePageData(user) : this.#outboxPageData(user);
    let page = container.pages.get(pageId) ?? null;
    if (!page) {
      await this.#writeProvisionPending(user, pendingField, pageId, kind);
      const outcome = await this.#attemptProvisionCreate(user, container, pageId, pageData, kind);
      if (!outcome.page) throw this.#provisionError(user);
      page = outcome.page;
    }
    if (page.id !== pageId || this.#pageKindProblem(page, user.id, kind)) {
      throw this.#provisionError(user);
    }
    if (kind === "workspace") {
      const state = this.flags(page).provisioningState;
      if (state !== "initializing" && state !== "ready") throw this.#provisionError(user);
      await this.#repairPendingOwnership(page, user);
      if (state === "initializing") {
        await page.update({ [`flags.${MODULE_ID}.${FLAG}.provisioningState`]: "ready" });
      }
      if (this.flags(page).provisioningState !== "ready"
          || this.assignmentProblem(page, user.id)
          || !sameOwnership(page.ownership, desiredOwnership(page, user.id))) {
        throw this.#provisionError(user);
      }
      await this.#finalizeProvision(user, "workspacePageId", page.id, pendingField,
        isPrivateDeskUser(user));
      return page;
    }
    await this.#repairPendingOwnership(page, user, "outbox");
    if (page.flags?.[MODULE_ID]?.[OUTBOX_FLAG]?.ready === false) {
      await page.update({ [`flags.${MODULE_ID}.${OUTBOX_FLAG}.ready`]: true });
    }
    if (!sameOwnership(page.ownership, desiredOutboxOwnership(user.id))
        || page.flags?.[MODULE_ID]?.[OUTBOX_FLAG]?.ready !== true) {
      throw this.#provisionError(user);
    }
    await this.#finalizeProvision(user, "outboxPageId", page.id, pendingField);
    return page;
  }

  async #createProvisionedPage(user, container, kind, { registeredId = null } = {}) {
    const pendingField = kind === "workspace"
      ? WORKSPACE_PROVISION_PENDING : OUTBOX_PROVISION_PENDING;
    const pageData = kind === "workspace"
      ? this.#workspacePageData(user) : this.#outboxPageData(user);
    const resume = (pageId, fixedId = null) =>
      this.#resumeProvisionedPage(user, container, kind, pageId, fixedId);
    if (registeredId) {
      await this.#writeProvisionPending(user, pendingField, registeredId, kind);
      const outcome = await this.#attemptProvisionCreate(
        user, container, registeredId, pageData, kind);
      if (!outcome.page) throw this.#provisionError(user);
      return resume(registeredId, registeredId);
    }
    const seed = kind === "workspace" ? user.id : `outbox:${user.id}`;
    let pendingWritten = false;
    for (let attempt = 0; attempt < PROVISION_CANDIDATES; attempt++) {
      const id = candidatePageId(seed, attempt);
      if (container.pages.get(id)) continue;
      if (await readPageFresh(container, id)) continue;
      await this.#writeProvisionPending(user, pendingField, id, kind);
      pendingWritten = true;
      const outcome = await this.#attemptProvisionCreate(user, container, id, pageData, kind);
      if (outcome.conflict) {
        if (this.#relatedProvisionPage(outcome.conflict, user.id, kind)) {
          throw this.#provisionError(user);
        }
        await this.#clearProvisionPending(user, pendingField);
        pendingWritten = false;
        continue;
      }
      if (!outcome.page) throw this.#provisionError(user);
      return resume(id);
    }
    if (pendingWritten) await this.#clearProvisionPending(user, pendingField);
    throw new Error("No unused page ID available");
  }

  async #ensureOutboxFor(user) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const scan = scanProvisionRegistry(container);
    if (!scan.ok || outboxSetupConflict(scan, user.id)) throw this.#provisionError(user);
    const entry = this.#registryEntry(user);
    const registeredId = this.#registryBinding(entry, "outboxPageId", user);
    const pendingId = this.#pendingProvision(
      entry, OUTBOX_PROVISION_PENDING, user, "outbox");
    if (registeredId && pendingId && registeredId !== pendingId) {
      throw this.#provisionError(user);
    }
    // Resolve only parent-bound/pending page ids. Editable outbox-like page metadata never
    // authorizes adoption or reader grants on its own.
    let outbox = null;
    if (registeredId) {
      const existing = container.pages.get(registeredId) ?? null;
      if (existing) {
        if (this.#pageKindProblem(existing, user.id, "outbox")) throw this.#provisionError(user);
        outbox = existing;
      }
    }
    if (!outbox && pendingId) {
      const existing = container.pages.get(pendingId) ?? null;
      if (existing) {
        if (this.#pageKindProblem(existing, user.id, "outbox")) throw this.#provisionError(user);
        outbox = existing;
      }
    }
    if (pendingId) {
      return this.#resumeProvisionedPage(user, container, "outbox", pendingId, registeredId);
    }
    if (outbox) {
      if (outbox.flags?.[MODULE_ID]?.[OUTBOX_FLAG]?.ready !== true
          || trustedOutboxGrantProblem(outbox, user.id)) {
        throw this.#provisionError(user);
      }
      const desired = desiredOutboxOwnership(user.id);
      if (!sameOwnership(outbox.ownership, desired)) {
        await updateOwnership(outbox, user.id, desired);
      }
      if (!sameOwnership(outbox.ownership, desired)
          || outbox.flags?.[MODULE_ID]?.[OUTBOX_FLAG]?.ready !== true) {
        throw this.#provisionError(user);
      }
      return outbox;
    }
    return this.#createProvisionedPage(user, container, "outbox", { registeredId });
  }

  /** GM-only setup. A registered missing workspace is evidence to repair, never a new desk. */
  async provisionEligible() {
    const run = provisionTail.then(() => this.#provisionEligibleOnce());
    provisionTail = run.catch(() => {});
    return run;
  }

  /**
   * Mode-change reader reconciliation for already trusted, ready, parent-bound outboxes only.
   * Serializes with provisioning, reads the current write mode, never creates pages/workspaces,
   * and leaves damaged bindings, offers, decisions and expiry untouched.
   */
  async reconcileOutboxReaders() {
    const run = provisionTail.then(() => this.#reconcileOutboxReadersOnce());
    provisionTail = run.catch(() => {});
    return run;
  }

  async #reconcileOutboxReadersOnce() {
    if (!isActiveGMWithAuthority()) {
      return { ok: false, reason: "notActiveGM", changed: 0, failures: [] };
    }
    const container = this.container();
    if (!container) {
      return { ok: false, reason: "missingContainer", changed: 0, failures: [] };
    }
    const scan = scanProvisionRegistry(container);
    if (!scan.ok) {
      return {
        ok: false,
        reason: "registry",
        changed: 0,
        failures: [{
          stage: "outbox",
          pageId: "",
          error: this.#provisionError({ id: "", name: "" })
        }]
      };
    }
    const direct = isDirectWriteMode();
    const failures = [];
    let changed = 0;
    for (const [userId, entry] of Object.entries(scan.entries)) {
      if (isDirectWriteMode() !== direct) {
        return { ok: false, reason: "modeChanged", changed, failures };
      }
      if (!isActiveGMWithAuthority()) {
        return { ok: false, reason: "notActiveGM", changed, failures };
      }
      if (!entry.outboxPageId) continue;
      const user = userById(game.users, userId);
      if (!user || !isParticipatingPlayer(user)) continue;
      const page = container.pages.get(entry.outboxPageId) ?? null;
      const error = this.#provisionError(user);
      if (outboxSetupConflict(scan, userId) || entry.outboxProvision || entry.workspaceProvision
          || !page || outboxPageProblem(page, userId, { requireReady: true })
          || trustedOutboxGrantProblem(page, userId)) {
        failures.push({ stage: "outbox", pageId: entry.outboxPageId, error });
        continue;
      }
      const desired = desiredOutboxOwnership(userId, { direct });
      if (sameOwnership(page.ownership, desired)) continue;
      try {
        await updateOwnership(page, userId, desired);
      } catch (failure) {
        failures.push({ stage: "outbox", pageId: page.id, error: failure });
        continue;
      }
      if (!sameOwnership(page.ownership, desired)) {
        failures.push({ stage: "outbox", pageId: page.id, error });
        continue;
      }
      changed += 1;
      if (isDirectWriteMode() !== direct) {
        return { ok: false, reason: "modeChanged", changed, failures };
      }
      if (!isActiveGMWithAuthority()) {
        return { ok: false, reason: "notActiveGM", changed, failures };
      }
    }
    return { ok: failures.length === 0, changed, failures };
  }

  async #provisionEligibleOnce() {
    if (!game.user?.isGM || game.users?.activeGM?.id !== game.user.id || !hasWriteAuthority()) return { failures: [] };
    const failures = [];
    for (const user of [...game.users].filter(user => isPrivateDeskUser(user))) {
      try { await this.provisionFor(user); }
      catch (error) { failures.push({ userId: user.id, error }); }
    }
    return { failures };
  }

  async provisionFor(user) {
    if (!game.user?.isGM || game.users?.activeGM?.id !== game.user.id || !hasWriteAuthority()) {
      throw new Error(t("JN.Private.ProvisionRequiresGM"));
    }
    if (!isPrivateDeskUser(user)) return null;
    await this.#recoverWorkspaceRelease(user);
    const workspace = await this.createFor(user);
    const outbox = isParticipatingPlayer(user) ? await this.#ensureOutboxFor(user) : null;
    return { workspace, outbox };
  }

  flags(page) {
    return page?.flags?.[MODULE_ID]?.[FLAG] ?? {};
  }

  /**
   * Recheck the queued save boundary, not the caller's earlier snapshot. A player may only save
   * the page that is still their active workspace and still grants them document OWNER. A GM is
   * an explicit authorized workflow: import/accept/orphan maintenance legitimately writes the
   * recipient's page from the GM client.
   */
  canSaveNow(page, user = game.user) {
    if (!user || !page) return false;
    return user.isGM || !this.assignmentProblem(this.findById(page.id), user.id);
  }

  state(page) {
    return this.flags(page).state ?? "orphaned";
  }

  ownerId(page) {
    return this.flags(page).ownerUserId ?? null;
  }

  findActive(userId) {
    return this.pages().find(page => this.ownerId(page) === userId && this.state(page) === "active") ?? null;
  }

  findPending(userId) {
    return this.pages().find(page => this.flags(page).pendingOwnerUserId === userId && this.state(page) === "pending") ?? null;
  }

  findById(pageId) {
    return this.pages().find(page => page.id === pageId) ?? null;
  }

  pendingAssignments() {
    return this.container()?.flags?.[MODULE_ID]?.[ASSIGNMENTS_FLAG];
  }

  /** Validated outbox descriptor for later direct transport, or null on any refusal. */
  trustedOutbox(userId, options = {}) {
    return lookupTrustedOutbox(userId, { container: this.container(), ...options });
  }

  /** Validated outbox descriptor looked up by page id through the trusted parent binding. */
  trustedOutboxByPage(pageId, options = {}) {
    return lookupTrustedOutboxByPage(pageId, { container: this.container(), ...options });
  }

  /** Peer recipients with trusted outboxes and active bound workspaces, without workspace reads. */
  eligibleOutboxRecipients(options = {}) {
    return listEligibleOutboxRecipients({ container: this.container(), ...options });
  }

  /** Trusted active-workspace-bound outbox descriptor, or null on any refusal. */
  directOutbox(userId = game.user?.id) {
    return this.#direct.outbox(userId);
  }

  directOutboxOffer(senderId, operationId, options = {}) {
    return this.#direct.outboxOffer(senderId, operationId, options);
  }

  addDirectOffer(senderId, rawOffer) {
    return this.#direct.addOffer(senderId, rawOffer);
  }

  directInbox(viewerId = game.user?.id, options = {}) {
    return this.#direct.inbox(viewerId, options);
  }

  directOutstandingOffers(userId = game.user?.id, options = {}) {
    return this.#direct.outstandingOffers(userId, options);
  }

  directPendingOfferCounts(recipientId, options = {}) {
    return this.#direct.pendingOfferCounts(recipientId, options);
  }

  acceptDirectTransfer(transferId, expectedFingerprint, actorId = game.user?.id) {
    return this.#direct.accept(transferId, expectedFingerprint, actorId);
  }

  declineDirectTransfer(transferId, expectedFingerprint, actorId = game.user?.id) {
    return this.#direct.decline(transferId, expectedFingerprint, actorId);
  }

  #liveEmbeddedWorkspacePage(pageId, freshPage, recipientId = null) {
    const container = this.container();
    if (!container || !freshPage) return null;
    const live = container.pages?.get?.(pageId) ?? null;
    if (!live || live.id !== pageId || live.id !== freshPage.id
        || typeof live.update !== "function") return null;
    if (live.type !== freshPage.type
        || !sameOwnership(live.ownership, freshPage.ownership)) return null;
    const liveFlags = this.flags(live);
    const freshFlags = this.flags(freshPage);
    for (const field of ["ownerUserId", "pendingOwnerUserId", "state", "provisioningState"]) {
      if (liveFlags[field] !== freshFlags[field]) return null;
    }
    if (recipientId) {
      let active = null;
      try { active = this.activeFor(recipientId); } catch { active = null; }
      if (!active || active.id !== pageId || this.assignmentProblem(live, recipientId)) {
        return null;
      }
    }
    return live;
  }

  async #verifyAcceptedPersisted(pageId, transferId, importedNoteIds, expectedRev, {
    requireWorkspaceNotes = false
  } = {}) {
    const container = this.container();
    if (!container) return null;
    const fresh = await readPageFresh(container, pageId);
    if (!fresh || fresh.id !== pageId) return null;
    const rev = Number.isFinite(this.flags(fresh).rev) ? this.flags(fresh).rev : 0;
    if (expectedRev !== null && rev !== expectedRev) return null;
    if (!this.acceptedTransfers(fresh).includes(transferId)) return null;
    const expectedIds = [...new Set((Array.isArray(importedNoteIds) ? importedNoteIds : [])
      .filter(id => typeof id === "string" && id && id.length <= 64))];
    const receiptNotes = this.acceptedTransferNoteIds(fresh, transferId);
    if (receiptNotes.length !== expectedIds.length
        || expectedIds.some(id => !receiptNotes.includes(id))) return null;
    if (requireWorkspaceNotes && expectedIds.length) {
      try {
        if (!this.workspaceHasNotes(fresh, expectedIds)) return null;
      } catch {
        return null;
      }
    }
    return fresh;
  }

  async #importDirectAccepted(pageId, actorId, receiptId, transfer) {
    return queuePageWrite(pageId, () => withWorkspaceLock(pageId, async () => {
      const container = this.container();
      if (!container) throw directTransferError("noWorkspace", "JN.Transfer.NoPrivateSpace");
      let active = null;
      try { active = this.activeFor(actorId); } catch { active = null; }
      if (!active || active.id !== pageId) {
        throw directTransferError("noWorkspace", "JN.Transfer.NoPrivateSpace");
      }
      const stored = await readPageFresh(container, pageId);
      if (!stored || stored.id !== pageId || this.assignmentProblem(stored, actorId)
          || !activeProvisionedWorkspacePage(stored, actorId)) {
        throw directTransferError("noWorkspace", "JN.Transfer.NoPrivateSpace");
      }
      if (this.acceptedTransfers(stored).includes(receiptId)) {
        return { alreadyAccepted: true, count: 0 };
      }
      const rev = Number.isFinite(this.flags(stored).rev) ? this.flags(stored).rev : 0;
      const workspace = this.read(stored);
      let result;
      try {
        result = importPrivateTransfer(workspace, transfer, actorId);
      } catch (error) {
        if (error?.message === t("JN.Board.ChooseDestination")) error.reason = "noDestination";
        throw error;
      }
      try {
        await this.#saveAcceptedNow(pageId, result.workspace, rev, receiptId,
          result.imported, actorId, { requireWorkspaceNotes: true });
      } catch (error) {
        const verified = await this.#verifyAcceptedPersisted(
          pageId, receiptId, result.imported, rev + 1, { requireWorkspaceNotes: true });
        if (!verified) throw error;
        rememberWorkspaceRevision(pageId, rev + 1);
      }
      return { alreadyAccepted: false, count: result.imported.length };
    }));
  }

  /** Migrate legacy pending invitations once, before accepting any socket requests. */
  async initializePendingAssignments() {
    const container = this.container();
    if (!container || this.pendingAssignments()?.version === 1) return;
    const entries = {};
    for (const page of this.pages()) {
      const flags = this.flags(page);
      if (flags.state !== "pending" || !flags.pendingOwnerUserId || flags.ownerUserId) continue;
      if (Object.keys(page.ownership ?? {}).some(id => ownershipLevel(page, id) >= OWNER())) continue;
      entries[page.id] = flags.pendingOwnerUserId;
    }
    await container.update({ [`flags.${MODULE_ID}.${ASSIGNMENTS_FLAG}`]: { version: 1, entries } });
  }

  async #writePendingAssignment(pageId, userId) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const key = `flags.${MODULE_ID}.${ASSIGNMENTS_FLAG}.entries.`;
    const updated = await container.update({ [key + (userId ? pageId : `-=${pageId}`)]: userId });
    const entries = this.pendingAssignments()?.entries ?? {};
    const applied = userId ? entries[pageId] === userId : !Object.hasOwn(entries, pageId);
    if (updated === null || updated === false || !applied) {
      throw new Error(t("JN.Private.InconsistentAssignment"));
    }
  }

  /**
   * Pending pages may hold either the clean pre-accept grants (`default: NONE` only) or the
   * exact result of an interrupted ownership grant (the invitee's own OWNER entry, nothing else).
   */
  #pendingOwnershipState(page, userId) {
    const ownership = page?.ownership;
    if (!ownership || typeof ownership !== "object" || Array.isArray(ownership)) return null;
    if (!Object.hasOwn(ownership, "default") || Number(ownership.default) !== NONE()) return null;
    let hasOwnerGrant = false;
    for (const [id, rawLevel] of Object.entries(ownership)) {
      if (id === "default") continue;
      const level = Number(rawLevel);
      if (!Number.isFinite(level) || id !== userId || level !== OWNER()) return null;
      hasOwnerGrant = true;
    }
    return { hasOwnerGrant };
  }

  /**
   * Why a stored assignment cannot safely be used as a destination. Active pages must name one
   * active owner and grant that user OWNER; pending pages must have no active owner yet.
   */
  assignmentProblem(page, userId, { pending = false } = {}) {
    if (!page || typeof userId !== "string" || !userId) return "missing";
    const flags = this.flags(page);
    if (game.user?.id !== userId && !game.users.get(userId)) return "user";
    if (pending) {
      if (flags.state !== "pending" || flags.pendingOwnerUserId !== userId
          || flags.ownerUserId) return "pending";
      const ownershipState = this.#pendingOwnershipState(page, userId);
      if (!ownershipState) return "permission";
      // The GM-owned parent is the invitation authority. Both its pending-assignment record
      // and its provisioning registry must be well formed before any retry is considered.
      const assignmentFlag = this.pendingAssignments();
      if (!assignmentFlag || typeof assignmentFlag !== "object" || Array.isArray(assignmentFlag)
          || assignmentFlag.version !== 1
          || !assignmentFlag.entries || typeof assignmentFlag.entries !== "object"
          || Array.isArray(assignmentFlag.entries)) return "permission";
      const scan = scanProvisionRegistry(this.container());
      if (!scan.ok) return "permission";
      const assignment = assignmentFlag.entries[page.id];
      if (assignment !== undefined) return assignment === userId ? null : "permission";
      // An interrupted accept may already have consumed the assignment entry and granted only
      // this invitee OWNER. That recovery is trusted only while the parent still binds the page
      // to the invitee's provisioning slot; otherwise fail closed for GM recovery.
      if (!ownershipState.hasOwnerGrant) return "permission";
      const entry = scan.entries[userId];
      return entry?.workspacePageId === page.id ? null : "permission";
    }
    const grants = Object.keys(page.ownership ?? {}).filter(id =>
      id !== "default" && ownershipLevel(page, id) >= OWNER());
    if (ownershipLevel(page, "default") >= OWNER()) return "permission";
    if (flags.state !== "active" || flags.ownerUserId !== userId
        || flags.pendingOwnerUserId) return "active";
    return grants.length === 1 && grants[0] === userId ? null : "permission";
  }

  /** Resolve one assignment. Reject conflicting flags even if one of the pages looks valid. */
  #assignedFor(userId, pending) {
    const pages = this.pages().filter(page => {
      const flags = this.flags(page);
      return pending
        ? flags.pendingOwnerUserId === userId
        : flags.ownerUserId === userId;
    });
    if (pages.length > 1) throw new Error(t("JN.Private.InconsistentAssignment"));
    const [page] = pages;
    if (!page || this.state(page) !== (pending ? "pending" : "active")) return null;
    if (this.assignmentProblem(page, userId, { pending })) {
      throw new Error(t("JN.Private.InconsistentAssignment"));
    }
    return page;
  }

  activeFor(userId) {
    return this.#assignedFor(userId, false);
  }

  pendingFor(userId) {
    return this.#assignedFor(userId, true);
  }

  /** Standalone `inspectWorkspace()` bound as a store method for callers/tests. */
  inspectWorkspace(page) {
    return inspectWorkspace(page);
  }

  /** Current workspace, or a typed incompatibility throw for old/corrupt data. */
  read(page) {
    const status = this.inspectWorkspace(page);
    if (!status.ok) {
      throw new PrivateIncompatibleFormat(status.reason, {
        format: status.format,
        rev: status.rev
      });
    }
    return status.workspace;
  }

  #verifiedTransfers(records) {
    const valid = {};
    for (const [id, record] of Object.entries(records)) {
      if (!record || typeof record !== "object" || Array.isArray(record)) continue;
      const receipt = this.sentTransferReceipt(id);
      if (receipt?.verified !== true
          || receipt.fromUserId !== record.fromUserId
          || receipt.toUserId !== record.toUserId
          || !Array.isArray(record.notes)) continue;
      let sourceIdsHash;
      let payloadHash;
      try {
        sourceIdsHash = stableHash(record.notes.map(entry => entry?.note?.id));
        payloadHash = stableHash({
          notes: record.notes, pinLinks: record.pinLinks,
          fromUserId: record.fromUserId, toUserId: record.toUserId
        });
      } catch {
        continue;
      }
      if (receipt.sourceIdsHash !== sourceIdsHash
          || receipt.payloadHash !== payloadHash) continue;
      valid[id] = record;
    }
    return valid;
  }

  /** Fresh verified records after optional cheap selection, so inbox reads hash only candidates. */
  #freshVerifiedTransfers(select = null) {
    const { fresh } = partitionExpiredTransfers(this.rawTransfers());
    if (!select) return this.#verifiedTransfers(fresh);
    const candidates = {};
    for (const [id, record] of Object.entries(fresh)) {
      if (record && typeof record === "object" && !Array.isArray(record) && select(id, record)) {
        candidates[id] = record;
      }
    }
    return this.#verifiedTransfers(candidates);
  }

  /**
   * Pending private-to-private copies, stored on the private container so they travel with the
   * journal data. Foundry sends journal flags to every client; private data here is plaintext and
   * UI-private, exactly like the private workspaces themselves. Transfers never enter the shared
   * journal or the secrets vault.
   */
  transfers() {
    return this.#freshVerifiedTransfers();
  }

  /** Valid transfer records before TTL filtering, so add/remove can physically drop old keys. */
  rawTransfers() {
    return cleanTransferRecords(this.container()?.flags?.[MODULE_ID]?.[TRANSFERS_FLAG]);
  }

  sentTransferReceipt(id) {
    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return null;
    return this.container()?.flags?.[MODULE_ID]?.[SENT_TRANSFERS_FLAG]?.[id] ?? null;
  }

  pendingTransfers(userId) {
    if (typeof userId !== "string" || !userId) return [];
    const valid = this.#freshVerifiedTransfers((_id, record) => record.toUserId === userId);
    return Object.values(valid)
      .filter(record => record && typeof record === "object" && record.toUserId === userId)
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  }

  transfer(id) {
    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return null;
    const raw = this.rawTransfers();
    if (!Object.hasOwn(raw, id)) return null;
    const { fresh } = partitionExpiredTransfers({ [id]: raw[id] });
    if (!Object.hasOwn(fresh, id)) return null;
    return this.#verifiedTransfers(fresh)[id] ?? null;
  }

  /** Stores one already-built transfer, enforcing the per-recipient pending cap and size bounds. */
  async addTransfer(record) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const notes = validateTransferRecord(record);

    const before = this.rawTransfers();
    const priorReceipt = this.sentTransferReceipt(record.id);
    const priorOffer = before[record.id] ?? null;
    const payloadHash = stableHash({ notes: record.notes, pinLinks: record.pinLinks,
      fromUserId: record.fromUserId, toUserId: record.toUserId });
    if (priorReceipt?.verified || priorReceipt && priorReceipt.payloadHash !== payloadHash
        || priorOffer && stableHash({ notes: priorOffer.notes, pinLinks: priorOffer.pinLinks,
          fromUserId: priorOffer.fromUserId, toUserId: priorOffer.toUserId }) !== payloadHash) {
      throw new Error(t("JN.Transfer.Stale"));
    }
    const { fresh: current, expired } = partitionExpiredTransfers(before);
    const pendingForRecipient = Object.values(current)
      .filter(item => item && typeof item === "object" && item.toUserId === record.toUserId).length;
    if (!priorOffer && pendingForRecipient >= MAX_PENDING_TRANSFERS) {
      throw new Error(t("JN.Transfer.InboxFull", { max: MAX_PENDING_TRANSFERS }));
    }
    const pendingFromSender = Object.values(current)
      .filter(item => item && typeof item === "object"
        && item.toUserId === record.toUserId && item.fromUserId === record.fromUserId).length;
    if (!priorOffer && pendingFromSender >= MAX_PENDING_PER_SENDER) {
      throw new Error(t("JN.Transfer.SenderInboxFull", { max: MAX_PENDING_PER_SENDER }));
    }

    const clean = applyTransferSummary(record, notes);
    const changes = {};
    for (const id of expired) {
      changes[`flags.${MODULE_ID}.${TRANSFERS_FLAG}.-=${id}`] = null;
    }
    if (!priorOffer) changes[`flags.${MODULE_ID}.${TRANSFERS_FLAG}.${clean.id}`] = clean;
    if (!priorReceipt) changes[`flags.${MODULE_ID}.${SENT_TRANSFERS_FLAG}.${clean.id}`] = {
      fromUserId: clean.fromUserId, toUserId: clean.toUserId,
      sourceIdsHash: stableHash(clean.notes.map(entry => entry.note.id)),
      payloadHash,
      verified: false,
      count: clean.summary.count,
      droppedLinks: clean.summary.droppedLinks ?? 0,
      droppedWaypoints: clean.summary.droppedWaypoints ?? 0,
      at: Date.now()
    };
    if (Object.keys(changes).length) {
      const written = await container.update(changes);
      if (written === null || written === false) throw new Error(t("JN.Transfer.Stale"));
    }
    if (!this.rawTransfers()[clean.id] || !this.sentTransferReceipt(clean.id)) {
      throw new Error(t("JN.Transfer.Stale"));
    }
    const marked = await container.update({
      [`flags.${MODULE_ID}.${SENT_TRANSFERS_FLAG}.${clean.id}.verified`]: true
    });
    if (marked === null || marked === false || !this.sentTransferReceipt(clean.id)?.verified
        || !this.transfer(clean.id)) throw new Error(t("JN.Transfer.Stale"));
    return clean;
  }

  /**
   * Deletes one pending transfer from the container.
   *
   * Foundry deep-merges object updates, so writing a smaller `transfers` object leaves omitted
   * keys in place. The deletion key (`transfers.-=<id>`) is what actually removes the entry on a
   * real server; re-reading afterwards catches a server that ignored the deletion.
   */
  async removeTransfer(id) {
    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return false;
    // Removal must see expired records too. `transfers()` is the UI's fresh-only view, so an
    // offer hidden by the expiration filter could otherwise never be physically removed.
    const current = this.rawTransfers();
    if (!Object.hasOwn(current, id)) return false;
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    await container.update({ [`flags.${MODULE_ID}.${TRANSFERS_FLAG}.-=${id}`]: null });
    if (Object.hasOwn(this.rawTransfers(), id)) {
      throw new Error(t("JN.Transfer.RemoveFailed"));
    }
    return true;
  }

  acceptedTransfers(page) {
    const value = this.flags(page)?.acceptedTransfers;
    return Array.isArray(value) ? value.filter(id => typeof id === "string" && TRANSFER_ID_RE.test(id)) : [];
  }

  /** Note ids saved alongside each acceptance receipt, used to detect a stale overwrite. */
  acceptedTransferNotes(page) {
    const value = this.flags(page)?.acceptedTransferNotes;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const clean = {};
    for (const [id, ids] of Object.entries(value)) {
      if (!TRANSFER_ID_RE.test(id) || RESERVED_TRANSFER_IDS.has(id) || !Array.isArray(ids)) continue;
      clean[id] = ids.filter(noteId => typeof noteId === "string" && noteId && noteId.length <= 64);
    }
    return clean;
  }

  acceptedTransferNoteIds(page, transferId) {
    const all = this.acceptedTransferNotes(page);
    return Object.hasOwn(all, transferId) ? all[transferId] : [];
  }

  workspaceHasNotes(page, noteIds) {
    if (!Array.isArray(noteIds) || !noteIds.length) return false;
    const workspace = this.read(page);
    return noteIds.every(id => {
      const card = workspace.layout?.cards?.[id];
      return Object.hasOwn(workspace.notes, id) && !!card?.boardId
        && placeNewMember(workspace.layout.subBoards, card, "cards", card.boardId) === card.boardId;
    });
  }

  /**
   * Saves the imported workspace and the acceptance receipt in one page update. If the later
   * transfer removal fails, a retry finds the receipt and only removes the pending record instead
   * of importing a duplicate copy. Receipts are capped so the page flag cannot grow forever.
   *
   * Acceptance itself runs in the active GM's serialized write queue, so a player save routed
   * through that queue cannot interleave the workspace write and offer removal. A GM's own
   * direct private save is the remaining exception (it does not use the socket queue). The
   * receipt is a durable commit marker: a later retry removes the offer even when the imported
   * notes were deliberately trashed or deleted.
   */
  async saveAccepted(page, workspace, expectedRev, transferId, importedNoteIds = [], recipientId = null) {
    return queuePageWrite(page.id, () =>
      withWorkspaceLock(page.id, () =>
        this.#saveAcceptedNow(page.id, workspace, expectedRev, transferId, importedNoteIds, recipientId)));
  }

  async #saveAcceptedNow(pageId, workspace, expectedRev, transferId, importedNoteIds, recipientId, options = {}) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    let activeRecipient = null;
    if (recipientId) {
      try { activeRecipient = this.activeFor(recipientId); } catch { activeRecipient = null; }
      if (!activeRecipient || activeRecipient.id !== pageId) {
        throw new Error(t("JN.Private.NotYours"));
      }
    }
    const stored = await readPageFresh(container, pageId);
    if (!stored || stored.id !== pageId
        || (recipientId && this.assignmentProblem(stored, recipientId))) {
      throw new Error(t("JN.Private.NotYours"));
    }
    const current = this.flags(stored);
    const rev = Number.isFinite(current.rev) ? current.rev : 0;
    if (expectedRev !== null && expectedRev !== rev) {
      throw new Error(t("JN.Private.SaveConflict"));
    }
    const clean = requireCurrentWorkspace(workspace, { rev });
    const receipts = this.acceptedTransfers(stored).filter(id => id !== transferId);
    receipts.push(transferId);
    // Keep an acceptance receipt until its relay/direct offer is removed or expires. Historical
    // receipts still age out, but live direct offers protect their receipt from cap rollover.
    const receiptIds = new Set(receipts);
    const offers = this.#freshVerifiedTransfers(id => receiptIds.has(id));
    const receiptOwner = recipientId ?? this.ownerId(stored);
    const now = Date.now();
    const needsDirectCheck = receipts.some(id =>
      isDirectReceiptId(id) && !Object.hasOwn(offers, id));
    const liveReceipts = needsDirectCheck && receiptOwner
      ? await this.#direct.liveReceiptSet(receiptOwner, now)
      : null;
    // liveReceiptSet performs asynchronous outbox reads. An independent profile can advance the
    // workspace revision while they run, so re-confirm the exact revision before writing.
    const latestStored = await readPageFresh(container, pageId);
    if (!latestStored || latestStored.id !== pageId
        || (recipientId && this.assignmentProblem(latestStored, recipientId))) {
      throw new Error(t("JN.Private.NotYours"));
    }
    const latestCurrent = this.flags(latestStored);
    const latestRev = Number.isFinite(latestCurrent.rev) ? latestCurrent.rev : 0;
    if (latestRev !== rev) throw new Error(t("JN.Private.SaveConflict"));
    let remainingHistory = MAX_ACCEPTED_TRANSFERS;
    const retained = receipts.reverse().filter(id => {
      if (Object.hasOwn(offers, id)) return true;
      if (receiptOwner && isDirectReceiptId(id)) {
        if (liveReceipts?.incomplete) return true;
        if (liveReceipts?.live.has(id)) return true;
      }
      if (!remainingHistory) return false;
      remainingHistory--;
      return true;
    }).reverse();
    const existingNotes = this.acceptedTransferNotes(stored);
    const notesByReceipt = structuredClone(existingNotes);
    for (const id of Object.keys(notesByReceipt)) {
      if (!retained.includes(id)) delete notesByReceipt[id];
    }
    notesByReceipt[transferId] = [...new Set(importedNoteIds.filter(id =>
      typeof id === "string" && id && id.length <= 64))];
    const changes = {
      [`flags.${MODULE_ID}.${FLAG}.workspace`]: JSON.stringify(clean),
      [`flags.${MODULE_ID}.${FLAG}.rev`]: rev + 1,
      [`flags.${MODULE_ID}.${FLAG}.acceptedTransfers`]: retained,
      [`flags.${MODULE_ID}.${FLAG}.acceptedTransferNotes`]: notesByReceipt
    };
    // Like every nested Foundry update, the receipt-note object merges rather than replaces.
    // Remove entries for receipts that fell out of the capped ring explicitly.
    for (const id of Object.keys(existingNotes)) {
      if (retained.includes(id)) continue;
      changes[`flags.${MODULE_ID}.${FLAG}.acceptedTransferNotes.-=${id}`] = null;
    }
    const livePage = this.#liveEmbeddedWorkspacePage(pageId, stored, recipientId);
    if (!livePage) throw new Error(t("JN.Private.NotYours"));
    const updated = await livePage.update(changes);
    if (updated === null || updated === false) {
      throw directTransferError("stale", "JN.Transfer.Stale");
    }
    const persisted = await this.#verifyAcceptedPersisted(
      pageId, transferId, importedNoteIds, rev + 1, options);
    if (!persisted) throw directTransferError("stale", "JN.Transfer.Stale");
    rememberWorkspaceRevision(pageId, rev + 1);
    return { workspace: clean, rev: rev + 1 };
  }

  /**
   * Imports a pending transfer into the recipient's private workspace.
   *
   * A recipient with only a pending offer activates that same page; otherwise an active page is
   * used, or one is created through the normal `createFor` path. The workspace save and the
   * acceptance receipt land together, then the transfer is removed. If removal fails, a retry
   * sees the receipt, skips the import and only deletes the stale pending record.
   *
   * If a stale owner save overwrites the imported notes immediately after our save, we re-read,
   * re-import once and save with the fresh revision. If the notes are still missing, the transfer
   * is kept and a localized retry error is raised rather than reporting success or silently
   * dropping the copy. Player saves are normally GM-serialized, so that window is limited to a
   * GM's own direct save or a cross-device GM split brain.
   */
  async acceptTransfer(transferId, userId) {
    const record = this.transfer(transferId);
    if (!record) throw new Error(t("JN.Transfer.Stale"));
    if (record.toUserId !== userId) throw new Error(t("JN.Transfer.NotYours"));
    const user = game.users.get(userId);
    if (!user) throw new Error(t("JN.Transfer.UserMissing"));
    let page = this.activeFor(userId);
    if (!page) {
      const pending = this.pendingFor(userId);
      if (pending) {
        await this.accept(pending, userId);
        page = pending;
      } else {
        page = await this.createFor(user);
      }
    }
    const summary = record.summary ?? {};
    // A stored acceptance receipt is a durable commit marker. The imported notes may since have
    // been trashed or permanently deleted on purpose; that must never re-import the whole offer.
    // Older receipts without the note-id map are treated the same way (committed).
    if (this.acceptedTransfers(page).includes(transferId)) {
      if (record.recoveryRequired) {
        const ids = this.acceptedTransferNoteIds(page, transferId);
        if (!ids.length || !this.workspaceHasNotes(page, ids)) {
          throw new Error(t("JN.Transfer.SaveRaced"));
        }
      }
      await this.removeTransfer(transferId);
      return {
        transfer: record,
        count: Array.isArray(record.notes) ? record.notes.length : 0,
        droppedLinks: Number.isFinite(summary.droppedLinks) ? summary.droppedLinks : 0,
        droppedWaypoints: Number.isFinite(summary.droppedWaypoints) ? summary.droppedWaypoints : 0,
        alreadyAccepted: true,
        page
      };
    }

    const result = importPrivateTransfer(this.read(page), record, userId);
    await this.saveAccepted(
      page, result.workspace, this.flags(page).rev ?? 0, transferId, result.imported, userId
    );
    page = this.findById(page.id) ?? page;
    if (!this.workspaceHasNotes(page, result.imported)) {
      // A write outside the authority overwrote the import. Keep the offer for recovery;
      // repeating the import here could duplicate a copy that was already committed.
      const container = this.container();
      if (container && this.transfer(transferId)) {
        await container.update({
          [`flags.${MODULE_ID}.${TRANSFERS_FLAG}.${transferId}.recoveryRequired`]: true
        });
      }
      throw new Error(t("JN.Transfer.SaveRaced"));
    }
    await this.removeTransfer(transferId);
    return {
      transfer: record,
      count: result.imported.length,
      droppedLinks: result.droppedLinks,
      droppedWaypoints: result.droppedWaypoints,
      page
    };
  }

  async declineTransfer(transferId, userId) {
    const record = this.transfer(transferId);
    if (!record) throw new Error(t("JN.Transfer.Stale"));
    if (record.toUserId !== userId) throw new Error(t("JN.Transfer.NotYours"));
    await this.removeTransfer(transferId);
    return {
      transfer: record,
      count: Array.isArray(record.notes) ? record.notes.length : 0
    };
  }

  /** Drops every pending transfer involving a removed user; workspace pages are kept separately. */
  async pruneTransfersForUser(userId) {
    if (typeof userId !== "string" || !userId) return 0;
    // Include expired stored records so removing a user also clears undeliverable old offers.
    const current = this.rawTransfers();
    const removedIds = [];
    for (const [id, record] of Object.entries(current)) {
      if (record?.fromUserId === userId || record?.toUserId === userId) removedIds.push(id);
    }
    if (!removedIds.length) return 0;
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const changes = {};
    for (const id of removedIds) {
      changes[`flags.${MODULE_ID}.${TRANSFERS_FLAG}.-=${id}`] = null;
    }
    await container.update(changes);
    const after = this.rawTransfers();
    if (removedIds.some(id => Object.hasOwn(after, id))) {
      throw new Error(t("JN.Transfer.RemoveFailed"));
    }
    return removedIds.length;
  }

  /** Physically drops every expired pending offer, including ones no UI read has touched. */
  async expireTransfers(now = Date.now()) {
    const { expired } = partitionExpiredTransfers(this.rawTransfers(), now);
    if (!expired.length) return 0;
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const changes = {};
    for (const id of expired) changes[`flags.${MODULE_ID}.${TRANSFERS_FLAG}.-=${id}`] = null;
    await container.update(changes);
    const after = this.rawTransfers();
    if (expired.some(id => Object.hasOwn(after, id))) {
      throw new Error(t("JN.Transfer.RemoveFailed"));
    }
    return expired.length;
  }

  /**
   * Owner-scoped direct maintenance: repair a missing accepted acknowledgement from a durable
   * workspace receipt without importing, then physically prune this actor's own valid expired
   * offers and decisions. Never writes another user's page, imports, or changes provisioning.
   */
  async maintainDirectTransfers({ now = Date.now() } = {}) {
    return this.#direct.maintain({ now });
  }

  /** Random silly names are stored once at creation; collisions get the usual numeric suffix. */
  defaultName() {
    const language = globalThis.game?.i18n?.lang ?? globalThis.game?.i18n?.language ?? "en";
    return randomDeskName({ language });
  }

  uniqueName(base, excludeId = null) {
    const clean = String(base ?? "").trim() || this.defaultName();
    const names = new Set(this.pages()
      .filter(page => page.id !== excludeId)
      .map(page => page.name.trim().toLowerCase()));
    if (!names.has(clean.toLowerCase())) return clean;
    let suffix = 2;
    while (names.has(`${clean} ${suffix}`.toLowerCase())) suffix++;
    return `${clean} ${suffix}`;
  }

  async createFor(user) {
    if (!user) throw new Error(t("JN.Private.UserMissing"));
    return queuePageWrite(`create:${user.id}`, () => this.createForOnce(user));
  }

  /** Create one empty stored desk for the GM-managed pool; it is not assigned to anyone. */
  async createStored() {
    return queuePageWrite("create:stored", async () => {
      const container = this.container();
      if (!container) throw new Error(t("JN.Private.ContainerMissing"));
      const creator = globalThis.game?.user?.id ?? "";
      for (let attempt = 0; attempt < 64; attempt += 1) {
        const id = candidatePageId(`stored:${creator}`, attempt);
        if (container.pages.get(id)) continue;
        if (await readPageFresh(container, id)) continue;
        try {
          const page = await JournalEntryPage.create({
            ...this.#storedWorkspacePageData(creator), _id: id
          }, { parent: container, keepId: true });
          if (page) return page;
        } catch (error) {
          const winner = await this.#readCreatedWinner(container, id);
          if (!winner) throw error;
          if (winner.id === id && this.state(winner) === "orphaned"
              && !this.ownerId(winner) && !this.flags(winner).pendingOwnerUserId) return winner;
        }
      }
      throw new Error("No unused page ID available");
    });
  }

  /** True when a desk is in the unassigned storage pool (not owned and not offered). */
  isStored(page) {
    return !!page && !this.ownerId(page) && !this.flags(page).pendingOwnerUserId
      && this.state(page) === "orphaned";
  }

  async createForOnce(user) {
    if (!user) throw new Error(t("JN.Private.UserMissing"));
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    let entry = this.#registryEntry(user);
    await this.#recoverRemovedRelease(user, entry);
    entry = this.#registryEntry(user);
    const registeredId = this.#registryBinding(entry, "workspacePageId", user);
    const pendingId = this.#pendingProvision(
      entry, WORKSPACE_PROVISION_PENDING, user, "workspace");
    if (registeredId && pendingId && registeredId !== pendingId) {
      throw this.#provisionError(user);
    }
    if (registeredId && !container.pages.get(registeredId)) {
      throw this.#provisionError(user, "JN.Private.ProvisionWorkspaceMissing");
    }
    if (pendingId) {
      const assignedOthers = this.pages().filter(page => {
        const flags = this.flags(page);
        return page.id !== pendingId
          && (flags.ownerUserId === user.id || flags.pendingOwnerUserId === user.id);
      });
      if (assignedOthers.length) throw new Error(t("JN.Private.InconsistentAssignment"));
      return this.#resumeProvisionedPage(user, container, "workspace", pendingId, registeredId);
    }
    const initializing = this.pages().filter(page => {
      const flags = this.flags(page);
      return (flags.ownerUserId === user.id || flags.pendingOwnerUserId === user.id)
        && flags.provisioningState === "initializing";
    });
    if (initializing.length) throw this.#provisionError(user);
    const active = this.activeFor(user.id);
    const pending = this.pendingFor(user.id);
    if (registeredId) {
      const assigned = active ?? pending;
      if (!assigned || assigned.id !== registeredId) throw this.#provisionError(user);
      if (active) {
        if (this.#pageKindProblem(active, user.id, "workspace")
            || !sameOwnership(active.ownership, desiredOwnership(active, user.id))) {
          throw this.#provisionError(user);
        }
      } else if (pending.type !== PRIVATE_TYPE || !this.flags(pending).workspace
          || !sameOwnership(pending.ownership, desiredOwnership(pending, null))) {
        throw this.#provisionError(user);
      }
      return assigned;
    }
    if (active) {
      if (this.#pageKindProblem(active, user.id, "workspace")
          || !sameOwnership(active.ownership, desiredOwnership(active, user.id))) {
        throw this.#provisionError(user);
      }
      if (isPrivateDeskUser(user)) {
        await this.#bindProvision(user.id, { workspacePageId: active.id });
      }
      return active;
    }
    if (pending) {
      if (pending.type !== PRIVATE_TYPE || !this.flags(pending).workspace
          || !sameOwnership(pending.ownership, desiredOwnership(pending, null))) {
        throw this.#provisionError(user);
      }
      if (isPrivateDeskUser(user)) {
        await this.#bindProvision(user.id, { workspacePageId: pending.id });
      }
      return pending;
    }
    return this.#createProvisionedPage(user, container, "workspace");
  }

  /**
   * CAS write of a validated current workspace. Anything older than format 3 or carrying a
   * non-v2 note is rejected before the document update, so old data can never be silently
   * replaced by an empty v2 workspace.
   */
  /** True when another client (or this profile's leader tab) must serialize this write. */
  shouldUseRemoteSave() {
    // Direct mode removes the GM queue for private saves too. Each owner's private page already
    // carries page-level OWNER, so the server can authorize the direct write without a GM.
    if (isDirectWriteMode()) return false;
    const activeGM = game.users?.activeGM;
    if (!activeGM) return false;
    if (activeGM.id !== game.user?.id) return true;
    return !hasWriteAuthority();
  }

  async save(page, workspace, expectedRev = null, options = {}) {
    if (remoteSaveHandler && !options.local && this.shouldUseRemoteSave()) {
      // Record history on the initiating owner client after a confirmed write. The GM's
      // history belongs to a different user, and the workspace hook can arrive before the ack.
      const owner = this.ownerId(page) === game.user?.id && this.state(page) === "active";
      const before = owner && options.history !== false
        ? options.inspected ?? this.inspectWorkspace(page) : null;
      const saved = await remoteSaveHandler({ page, workspace, expectedRev, options });
      if (before?.ok && before.rev === expectedRev) {
        recordPrivateCanvas(page, before.workspace, saved.workspace, options);
      }
      return saved;
    }
    return queuePageWrite(page.id, () => withWorkspaceLock(page.id, () =>
      this.#saveNow(page.id, workspace, expectedRev, options)));
  }

  async #saveNow(pageId, workspace, expectedRev = null, options = {}) {
    const page = this.findById(pageId);
    if (!page || (options.senderUserId && this.activeFor(options.senderUserId)?.id !== pageId)
        || (options.origin === "client" && !this.canSaveNow(page))) {
      throw new Error(t("JN.Private.NotOwner"));
    }
    const activeGMId = game.users?.activeGM?.id ?? null;
    const stored = await readWorkspacePage(page);
    const owner = options.senderUserId ?? (options.origin === "client" && !game.user?.isGM
      ? game.user?.id : null);
    if (!stored || (owner && this.assignmentProblem(stored, owner))) {
      throw new Error(t("JN.Private.NotOwner"));
    }
    if ((game.users?.activeGM?.id ?? null) !== activeGMId
        || (!options.local && remoteSaveHandler && this.shouldUseRemoteSave())) {
      throw new Error(t("JN.Private.SaveConflict"));
    }
    const current = this.flags(stored);
    const rev = Number.isFinite(current.rev) ? current.rev : 0;
    if (expectedRev !== null && expectedRev !== rev) {
      throw new Error(t("JN.Private.SaveConflict"));
    }
    // A caller that just inspected this exact revision may lend the snapshot back, avoiding a
    // second JSON parse/normalize pass. A different/missing revision is always re-inspected.
    const inspected = options.inspected;
    const before = inspected?.ok && Number(inspected.rev) === rev
      ? inspected
      : this.inspectWorkspace(stored);
    const clean = requireCurrentWorkspace(workspace, { rev });
    const expectedWorkspace = JSON.stringify(clean);
    // Re-read immediately before the write: an independent profile has no shared queue, so an
    // earlier read can be stale by the time its delayed write would apply.
    const latestContainer = this.container();
    const latestStored = latestContainer
      ? await readPageFresh(latestContainer, pageId) : page;
    if (!latestStored || latestStored.id !== pageId
        || (owner && this.assignmentProblem(latestStored, owner))) {
      throw new Error(t("JN.Private.NotOwner"));
    }
    const latestRevRaw = this.flags(latestStored).rev;
    const latestRev = Number.isFinite(latestRevRaw) ? latestRevRaw : 0;
    if (latestRev !== rev) throw new Error(t("JN.Private.SaveConflict"));
    const updated = await page.update({
      [`flags.${MODULE_ID}.${FLAG}.workspace`]: expectedWorkspace,
      [`flags.${MODULE_ID}.${FLAG}.rev`]: rev + 1
    });
    // A canceled or ignored update (null/false) must not claim success or clear local state.
    if (updated === null || updated === false) {
      throw new Error(t("JN.Private.SaveConflict"));
    }
    // Confirm the exact workspace revision landed before updating history, local state or replies.
    const container = this.container();
    const fresh = container ? await readPageFresh(container, pageId) : page;
    const freshFlags = this.flags(fresh);
    const freshRev = Number.isFinite(freshFlags.rev) ? freshFlags.rev : null;
    let persisted = !!fresh && fresh.id === pageId && freshRev === rev + 1;
    if (persisted) {
      const raw = freshFlags.workspace;
      if (typeof raw === "string") {
        if (raw === expectedWorkspace) persisted = true;
        else {
          try {
            persisted = JSON.stringify(
              requireCurrentWorkspace(JSON.parse(raw), { rev: rev + 1 })
            ) === expectedWorkspace;
          } catch {
            persisted = false;
          }
        }
      } else {
        persisted = false;
      }
    }
    if (!persisted) throw new Error(t("JN.Private.SaveConflict"));
    rememberWorkspaceRevision(pageId, rev + 1);
    if (!options.senderUserId && before.ok && this.ownerId(page) === game.user?.id && this.state(page) === "active") {
      const { inspected: _inspected, ...historyOptions } = options;
      recordPrivateCanvas(page, before.workspace, clean, historyOptions);
    }
    return { workspace: clean, rev: rev + 1 };
  }

  async rename(page, name) {
    const clean = String(name ?? "").trim();
    if (!clean) throw new Error(t("JN.Private.NameEmpty"));
    if (clean.length > MAX_NAME_LENGTH) throw new Error(t("JN.Private.NameTooLong", { max: MAX_NAME_LENGTH }));
    const owner = this.ownerId(page);
    const pendingOwner = this.flags(page).pendingOwnerUserId;
    const actorId = globalThis.game?.user?.id ?? null;
    if ((owner && owner !== actorId) || pendingOwner) {
      throw new Error(t("JN.Private.RenameAssigned"));
    }
    if (this.pages().some(other => other.id !== page.id
        && other.name.trim().toLowerCase() === clean.toLowerCase())) {
      throw new Error(t("JN.Private.NameTaken"));
    }
    await page.update({ name: clean });
    return clean;
  }

  #editAssignment(pageId, action) {
    return queuePageWrite(pageId, () => withWorkspaceLock(pageId, () => {
      const current = this.findById(pageId);
      if (!current) throw new Error(t("JN.Private.NotOwner"));
      return action(current);
    }));
  }

  async #commitPendingAssignment(pageId, userId,
    { bindTarget = true, expectedBinding = pageId } = {}) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const retiredReleases = this.#matchingReleaseUsers(pageId);
    const entries = this.provisioningRegistry() ?? {};
    const changes = {
      [`flags.${MODULE_ID}.${PROVISION_FLAG}.version`]: 1,
      [`flags.${MODULE_ID}.${ASSIGNMENTS_FLAG}.entries.${pageId}`]: userId
    };
    if (bindTarget) {
      changes[`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${userId}.workspacePageId`] = pageId;
    }
    const cleared = [];
    for (const [otherId, binding] of Object.entries(entries)) {
      if (otherId === userId) continue;
      if (binding && typeof binding === "object" && binding.workspacePageId === pageId) {
        changes[`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${otherId}.workspacePageId`] = null;
        cleared.push(otherId);
      }
    }
    for (const releaseUserId of retiredReleases) {
      changes[`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${releaseUserId}.-=${WORKSPACE_RELEASE_FIELD}`] =
        null;
    }
    const updated = await container.update(changes);
    const after = this.provisioningRegistry() ?? {};
    const owner = game.users?.get?.(userId) ?? { id: userId, name: userId };
    if (updated === null || updated === false
        || this.pendingAssignments()?.entries?.[pageId] !== userId
        || (after?.[userId]?.workspacePageId ?? null) !== (expectedBinding ?? null)
        || cleared.some(otherId => after?.[otherId]?.workspacePageId === pageId)
        || retiredReleases.some(releaseUserId =>
          after?.[releaseUserId] && Object.hasOwn(after[releaseUserId], WORKSPACE_RELEASE_FIELD))) {
      throw this.#provisionError(owner);
    }
  }

  async assign(page, userId) {
    return this.#editAssignment(page.id, async current => {
      if (this.state(current) === "active" || this.ownerId(current)) {
        throw new Error(t("JN.Private.DetachFirst"));
      }
      const target = game.users.get(userId);
      if (!target) throw new Error(t("JN.Private.UserMissing"));
      if (!isPrivateDeskUser(target)) throw new Error(t("JN.Private.UserMissing"));
      const targetEntry = this.#registryEntry(target);
      const registeredId = this.#registryBinding(targetEntry, "workspacePageId", target);
      const targetActive = this.activeFor(userId);
      const targetPending = this.pages().find(page => page.id !== current.id
        && this.flags(page).pendingOwnerUserId === userId) ?? null;
      if (registeredId && registeredId !== current.id) {
        if (!this.container()?.pages?.get(registeredId)) {
          throw this.#provisionError(target, "JN.Private.ProvisionWorkspaceMissing");
        }
        const boundActive = targetActive?.id === registeredId;
        // With no active desk, the registry binds the pending offer it provisioned or sent.
        // That offer may be replaced; an unrelated page must still fail closed.
        const boundPending = !targetActive && targetPending?.id === registeredId;
        if (!boundActive && !boundPending) {
          throw this.#provisionError(target);
        }
      }
      if (targetPending && targetPending.id !== current.id) {
        // One pending offer per player: a newer offer returns the old offer to storage.
        await this.#detachPage(targetPending);
      }
      this.#matchingReleaseUsers(current.id);
      await this.initializePendingAssignments();
      await updateOwnership(current);
      const updated = await current.update({
        [`flags.${MODULE_ID}.${FLAG}.ownerUserId`]: null,
        [`flags.${MODULE_ID}.${FLAG}.pendingOwnerUserId`]: userId,
        [`flags.${MODULE_ID}.${FLAG}.state`]: "pending"
      });
      if (updated === null || updated === false
          || this.state(current) !== "pending"
          || this.flags(current).pendingOwnerUserId !== userId
          || this.ownerId(current)
          || !sameOwnership(current.ownership, desiredOwnership(current, null))) {
        throw new Error(t("JN.Private.InconsistentAssignment"));
      }
      // The parent journal is GM-owned. A mutable page flag alone cannot authorize an invite.
      // An active desk keeps its provisioning binding while a replacement waits for confirmation.
      await this.#commitPendingAssignment(current.id, userId, targetActive
        ? { bindTarget: false, expectedBinding: registeredId ?? null }
        : { bindTarget: true, expectedBinding: current.id });
    });
  }

  async #detachPage(page) {
    if (this.pendingAssignments()?.entries?.[page.id]) await this.#writePendingAssignment(page.id, null);
    // Revoke page access before recording the orphaned state: a failed flag write must not leave
    // a removed/unassigned user able to read the workspace.
    await updateOwnership(page);
    const updated = await page.update({
      [`flags.${MODULE_ID}.${FLAG}.ownerUserId`]: null,
      [`flags.${MODULE_ID}.${FLAG}.pendingOwnerUserId`]: null,
      [`flags.${MODULE_ID}.${FLAG}.state`]: "orphaned"
    });
    if (updated === null || updated === false
        || this.state(page) !== "orphaned"
        || this.ownerId(page)
        || this.flags(page).pendingOwnerUserId
        || !sameOwnership(page.ownership, desiredOwnership(page, null))) {
      throw new Error(t("JN.Private.InconsistentAssignment"));
    }
  }

  async detach(page) {
    return this.#editAssignment(page.id, async current => {
      const ownerId = this.ownerId(current) ?? this.flags(current).pendingOwnerUserId;
      if (!ownerId) {
        await this.#detachPage(current);
        return;
      }
      const user = game.users?.get?.(ownerId) ?? { id: ownerId, name: ownerId };
      await this.#writeWorkspaceRelease(user, current.id, "detach");
      await this.#detachPage(current);
      await this.#finishWorkspaceRelease(user, current.id, { allPageBindings: true });
    });
  }

  async accept(page, userId) {
    return this.#editAssignment(page.id, async current => {
      if (this.assignmentProblem(current, userId, { pending: true })) {
        throw new Error(t("JN.Private.NotYours"));
      }
      const owner = game.users?.get?.(userId) ?? { id: userId, name: userId };
      const previousActive = this.activeFor(userId);
      const releaseRecord = this.#releaseRecord(this.#registryEntry(owner), owner);
      if (previousActive && previousActive.id !== current.id) {
        // Confirmed replacement: store the old desk before granting the offered one. It moves
        // back to the stored pool with its notes intact, never into deletion.
        await this.#writeWorkspaceRelease(owner, previousActive.id, "detach");
        await this.#detachPage(previousActive);
        await this.#finishWorkspaceRelease(owner, previousActive.id);
      } else if (releaseRecord) {
        this.#releaseRecord(this.#registryEntry(owner), owner);
      }
      // Ownership is the security boundary. Grant it before consuming the invitation or marking
      // the page active, then bind the trusted parent to this page as the durable retry witness.
      await updateOwnership(current, userId);
      await this.#bindProvision(userId, { workspacePageId: current.id },
        { clearReleasePageId: current.id });
      const assignment = this.pendingAssignments()?.entries?.[current.id];
      if (assignment !== undefined) await this.#writePendingAssignment(current.id, null);
      const updated = await current.update({
        [`flags.${MODULE_ID}.${FLAG}.ownerUserId`]: userId,
        [`flags.${MODULE_ID}.${FLAG}.pendingOwnerUserId`]: null,
        [`flags.${MODULE_ID}.${FLAG}.state`]: "active"
      });
      if (updated === null || updated === false
          || this.state(current) !== "active"
          || this.ownerId(current) !== userId
          || this.flags(current).pendingOwnerUserId
          || !sameOwnership(current.ownership, desiredOwnership(current, userId))) {
        throw new Error(t("JN.Private.InconsistentAssignment"));
      }
    });
  }

  async decline(page, userId) {
    return this.#editAssignment(page.id, async current => {
      if (this.assignmentProblem(current, userId, { pending: true })) {
        throw new Error(t("JN.Private.NotYours"));
      }
      const user = game.users?.get?.(userId) ?? { id: userId, name: userId };
      await this.#writeWorkspaceRelease(user, current.id, "decline");
      await this.#detachPage(current);
      await this.#finishWorkspaceRelease(user, current.id);
    });
  }

  async remove(page) {
    const pageId = typeof page?.id === "string" ? page.id : null;
    if (!pageId) throw new Error(t("JN.Private.NotOwner"));
    return queuePageWrite(pageId, () => withWorkspaceLock(pageId, async () => {
      const container = this.container();
      if (!container) throw new Error(t("JN.Private.ContainerMissing"));
      const current = this.findById(pageId);
      if (!current) {
        // A retry after an interrupted parent cleanup requires trusted removal evidence.
        const evidence = this.#removalEvidenceUsers(pageId);
        if (!evidence.length) throw new Error(t("JN.Private.NotOwner"));
        await this.#finishRemovedWorkspace(pageId);
        try { globalThis.localStorage?.removeItem(workspaceLockName(pageId)); } catch { /* best effort */ }
        return;
      }
      // Validate existing release records before writing any intent for this page.
      this.#matchingReleaseUsers(current.id);
      const pendingOwner = this.pendingAssignments()?.entries?.[current.id] ?? null;
      const bindings = this.provisioningRegistry() ?? {};
      const intentUsers = [];
      for (const [userId, binding] of Object.entries(bindings)) {
        if (binding && typeof binding === "object" && binding.workspacePageId === current.id) {
          intentUsers.push(userId);
        }
      }
      if (typeof pendingOwner === "string" && pendingOwner) intentUsers.push(pendingOwner);
      const priorReleases = new Map();
      for (const userId of new Set(intentUsers)) {
        const entry = bindings[userId];
        priorReleases.set(userId, entry && Object.hasOwn(entry, WORKSPACE_RELEASE_FIELD)
          ? structuredClone(entry[WORKSPACE_RELEASE_FIELD]) : null);
      }
      if (intentUsers.length) await this.#writeRemovalIntents(current.id, intentUsers);
      let deleteError = null;
      try {
        await current.delete();
      } catch (error) {
        deleteError = error;
      }
      if (await this.#workspacePageExists(container, current.id)) {
        // A canceled or failed delete keeps the page, its invitation and its trusted binding;
        // retire only our uncommitted removal intent so restart sees the same live assignment.
        await this.#cancelRemovalIntents(current.id, priorReleases);
        throw deleteError ?? new Error(t("JN.Private.InconsistentAssignment"));
      }
      await this.#finishRemovedWorkspace(current.id);
      try { globalThis.localStorage?.removeItem(workspaceLockName(current.id)); } catch { /* best effort */ }
    }));
  }

  /**
   * Keeps the workspace when a user disappears, but marks it ready for admin reassignment.
   * Every page is attempted even if one update fails, then offer cleanup runs separately so a
   * page rejection cannot strand transfers. Accumulated failures carry enough context to retry.
   */
  async orphanUser(userId) {
    const affected = this.pages().filter(page =>
      this.ownerId(page) === userId || this.flags(page).pendingOwnerUserId === userId);
    const failures = [];
    for (const page of affected) {
      try {
        await this.#editAssignment(page.id, current => this.#detachPage(current));
      } catch (error) {
        failures.push({ stage: "workspace", pageId: page.id, error });
      }
    }
    const container = this.container();
    if (container) {
      const scan = scanProvisionRegistry(container);
      if (!scan.ok) {
        failures.push({
          stage: "outbox", pageId: "", error: this.#provisionError({ id: userId, name: userId })
        });
      } else {
        const clearedPages = new Set();
        for (const [boundUserId, entry] of Object.entries(scan.entries)) {
          if (boundUserId !== userId || !entry.outboxPageId) continue;
          if (clearedPages.has(entry.outboxPageId)) continue;
          const outbox = container.pages.get(entry.outboxPageId) ?? null;
          if (!outbox) continue;
          clearedPages.add(outbox.id);
          try {
            if (outboxSetupConflict(scan, boundUserId)
                || outboxPageProblem(outbox, boundUserId, { requireReady: false })) {
              throw this.#provisionError({ id: userId, name: userId });
            }
            // Owner cleanup is retryable after a partial ownership or ready write.
            const alreadyCleared = sameOwnership(outbox.ownership, desiredOwnership(outbox, null));
            if (!alreadyCleared && trustedOutboxGrantProblem(outbox, boundUserId)) {
              throw this.#provisionError({ id: userId, name: userId });
            }
            await updateOwnership(outbox);
            if (outbox.flags?.[MODULE_ID]?.[OUTBOX_FLAG]?.ready !== false) {
              await outbox.update({ [`flags.${MODULE_ID}.${OUTBOX_FLAG}.ready`]: false });
            }
          } catch (error) {
            failures.push({ stage: "outbox", pageId: outbox.id, error });
          }
        }
        const remainingUsers = [...(globalThis.game?.users ?? [])]
          .filter(user => user?.id !== userId);
        for (const [boundUserId, entry] of Object.entries(scan.entries)) {
          if (boundUserId === userId || !entry.outboxPageId) continue;
          const outbox = container.pages.get(entry.outboxPageId) ?? null;
          if (!outbox || !outbox.ownership || !Object.hasOwn(outbox.ownership, userId)) continue;
          try {
            if (outboxSetupConflict(scan, boundUserId)
                || outbox.flags?.[MODULE_ID]?.[OUTBOX_FLAG]?.ready !== true
                || outboxPageProblem(outbox, boundUserId, { requireReady: true })
                || trustedOutboxGrantProblem(outbox, boundUserId)) {
              throw this.#provisionError({ id: userId, name: userId });
            }
            const desired = desiredOutboxOwnership(boundUserId, { users: remainingUsers });
            await updateOwnership(outbox, boundUserId, desired);
            if (!sameOwnership(outbox.ownership, desired)) {
              throw this.#provisionError({ id: userId, name: userId });
            }
          } catch (error) {
            failures.push({ stage: "outbox", pageId: outbox.id, error });
          }
        }
      }
    }
    // A removed user must not leave an undeliverable copy in someone's pending inbox. This is a
    // separate document, so it still runs when one or more workspace updates failed.
    try {
      await this.pruneTransfersForUser(userId);
    } catch (error) {
      failures.push({ stage: "transfers", userId, error });
    }
    if (failures.length) {
      const error = new Error(t("JN.Private.OrphanPartial", {
        count: failures.length, user: userId
      }));
      error.failures = failures;
      throw error;
    }
    return affected.length;
  }

  /** Repairs workspaces whose owner was removed while this GM was offline. */
  async orphanMissingUsers() {
    const existing = new Set([...game.users].map(user => user.id));
    const missing = new Set();
    for (const page of this.pages()) {
      const owner = this.ownerId(page);
      const pending = this.flags(page).pendingOwnerUserId;
      if (owner && !existing.has(owner)) missing.add(owner);
      if (pending && !existing.has(pending)) missing.add(pending);
    }
    const container = this.container();
    const scan = container ? scanProvisionRegistry(container) : null;
    if (scan?.ok) {
      for (const [userId, entry] of Object.entries(scan.entries)) {
        if ((entry.outboxPageId || entry.outboxProvision) && !existing.has(userId)) {
          missing.add(userId);
        }
      }
    }
    for (const record of Object.values(this.transfers())) {
      if (typeof record?.fromUserId === "string" && !existing.has(record.fromUserId)) {
        missing.add(record.fromUserId);
      }
      if (typeof record?.toUserId === "string" && !existing.has(record.toUserId)) {
        missing.add(record.toUserId);
      }
    }
    let count = 0;
    const failures = [];
    for (const userId of missing) {
      try {
        count += await this.orphanUser(userId);
      } catch (error) {
        // Keep repairing the remaining removed users; the caller receives every failure.
        failures.push({ stage: "user", userId, error, failures: error?.failures ?? [] });
      }
    }
    if (failures.length) {
      const error = new Error(t("JN.Private.OrphanPartial", {
        count: failures.length, user: failures.map(entry => entry.userId).join(", ")
      }));
      error.failures = failures;
      throw error;
    }
    return count;
  }

  /** v2 note view for the canvas; the name is derived from the body on read. */
  noteView(page, note) {
    return noteViewFor(note, this.ownerId(page));
  }

  noteViews(page, workspace = undefined) {
    const data = workspace === undefined ? this.read(page) : workspace;
    return Object.values(data.notes).map(note => this.noteView(page, note));
  }

  // --- Workspace-local recovery history ------------------------------------------------

  /** Newest-first private history for a note. Legacy workspaces read as `[]`. */
  listHistory(page, noteId) {
    return listHistoryAdapter(page, noteId);
  }

  /**
   * Appends one history snapshot in its own workspace update. Prefer the private transport's
   * combined body+history write when a note body changes; this method is for explicit captures.
   */
  async recordHistory(page, noteId, entry, options = {}) {
    return recordHistoryAdapter(this, page, noteId, entry, options);
  }

  /** Periodic checkpoint honoring the shared 60-second cooldown. */
  async checkpointHistoryIfDue(page, noteId, entry, options = {}) {
    return checkpointHistoryIfDueAdapter(this, page, noteId, entry, options);
  }

  /** Mandatory pre-restore capture, ignoring the cooldown. */
  async recordPreRestore(page, noteId, entry, options = {}) {
    return recordPreRestoreAdapter(this, page, noteId, entry, options);
  }

  /** Removes history only for permanently deleted notes. Trash keeps history. */
  async deleteHistory(page, noteIds, options = {}) {
    return deleteHistoryAdapter(this, page, noteIds, options);
  }

  // --- Placement and creation -----------------------------------------------------------

  /** Placement helper for the private canvas; matches the shared board placement rule. */
  findFreeSpot(cards, w, h, nearX, nearY, rotation = 0, notes = null) {
    return findFreeSpot(cards, w, h, nearX, nearY, rotation, notes);
  }

  /** Builds a fresh v2 private note and card with deterministic skin tilt. */
  makeNote(options = {}) {
    return makePrivateNote(options);
  }
}

export const privateStore = new PrivateStore();

/**
 * Optional GM-mediated save transport. When set, player-originated workspace writes go through
 * the active GM's serialized write queue instead of a direct page update. That is the only
 * supported way to order two clients writing the same page, because Foundry journal updates have
 * no compare-and-set option. With no active GM (single-client/offline) the local path is used.
 */
let remoteSaveHandler = null;

export function setPrivateSaveTransport(handler) {
  remoteSaveHandler = typeof handler === "function" ? handler : null;
}

let transferExpiryTimer = null;
let directMaintenanceTask = null;

/**
 * Startup and periodic maintenance. Relay expiry keeps its active-GM authority guard; direct
 * owner maintenance runs for any local actor without requiring a GM, repairs only that actor's
 * outbox state, and never overlaps a previous sweep. One module timer prevents duplicate sweeps.
 */
export function startPrivateTransferExpiry({ intervalMs = 60 * 60 * 1000 } = {}) {
  if (transferExpiryTimer) return transferExpiryTimer;
  const sweep = () => {
    if (!game.user) return;
    if (game.user.isGM && game.users?.activeGM?.id === game.user.id && hasWriteAuthority()) {
      void privateStore.expireTransfers().catch(error =>
        console.error("Journalinator: private transfer expiry failed", error));
    }
    if (!isDirectWriteMode() || directMaintenanceTask) return;
    let task = null;
    task = privateStore.maintainDirectTransfers()
      .catch(error => console.error("Journalinator: direct transfer maintenance failed", error))
      .finally(() => {
        if (directMaintenanceTask === task) directMaintenanceTask = null;
      });
    directMaintenanceTask = task;
  };
  sweep();
  transferExpiryTimer = setInterval(sweep, Math.max(60_000, intervalMs));
  transferExpiryTimer.unref?.();
  return transferExpiryTimer;
}

export { MAX_NAME_LENGTH };
export {
  WORKSPACE_FORMAT, NOTE_SCHEMA_VERSION, MAX_TITLE_LENGTH, PrivateIncompatibleFormat,
  isIncompatibleFormat, emptyWorkspace, normalizeNoteV2, normalizeWorkspace, inspectWorkspace
} from "./private-store/workspace.mjs";
export {
  MAX_PENDING_TRANSFERS, MAX_PENDING_PER_SENDER, TRANSFER_TTL_MS, MAX_TRANSFER_STORAGE,
  MAX_ACCEPTED_TRANSFERS, partitionExpiredTransfers
} from "./private-store/transfers.mjs";
export {
  lookupTrustedOutbox, lookupTrustedOutboxByPage, listEligibleOutboxRecipients
} from "./private-store/outboxes.mjs";
