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
import { createOrFindPage } from "./page-creation.mjs";
import { isParticipatingPlayer } from "./write-mode.mjs";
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

const MODULE_ID = "fvtt-journalinator";
const PRIVATE_TYPE = "text";
const FLAG = "private";
const TRANSFERS_FLAG = "transfers";
const SENT_TRANSFERS_FLAG = "sentTransferReceipts";
const ASSIGNMENTS_FLAG = "pendingAssignments";
const PROVISION_FLAG = "privateProvisioning";
const OUTBOX_FLAG = "privateOutbox";
const MAX_NAME_LENGTH = 100;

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

function sameOwnership(left, right) {
  const a = left && typeof left === "object" ? left : {};
  const b = right && typeof right === "object" ? right : {};
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(key => Object.hasOwn(b, key) && Number(a[key]) === Number(b[key]));
}

async function updateOwnership(page, ownerId = null) {
  if (!page || typeof page.update !== "function") return;
  const desired = desiredOwnership(page, ownerId);
  if (sameOwnership(page.ownership, desired)) return;
  await page.update({ ownership: desired }, { recursive: false });
}

class PrivateStore {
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
    return [...(this.container()?.pages ?? [])].filter(page =>
      page.flags?.[MODULE_ID]?.[OUTBOX_FLAG]?.ownerUserId);
  }

  provisioningRegistry() {
    return this.container()?.flags?.[MODULE_ID]?.[PROVISION_FLAG]?.entries ?? {};
  }

  async #bindProvision(userId, patch) {
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    await container.update({
      [`flags.${MODULE_ID}.${PROVISION_FLAG}.version`]: 1,
      ...Object.fromEntries(Object.entries(patch).map(([key, value]) =>
        [`flags.${MODULE_ID}.${PROVISION_FLAG}.entries.${userId}.${key}`, value]))
    });
  }

  /** GM-only setup. A registered missing workspace is evidence to repair, never a new desk. */
  async provisionEligible() {
    const run = provisionTail.then(() => this.#provisionEligibleOnce());
    provisionTail = run.catch(() => {});
    return run;
  }

  async #provisionEligibleOnce() {
    if (!game.user?.isGM || game.users?.activeGM?.id !== game.user.id || !hasWriteAuthority()) return { failures: [] };
    const failures = [];
    for (const user of [...game.users].filter(isParticipatingPlayer)) {
      try { await this.provisionFor(user); }
      catch (error) { failures.push({ userId: user.id, error }); }
    }
    return { failures };
  }

  async provisionFor(user) {
    if (!game.user?.isGM || game.users?.activeGM?.id !== game.user.id || !hasWriteAuthority()) {
      throw new Error(t("JN.Private.ProvisionRequiresGM"));
    }
    if (!isParticipatingPlayer(user)) return null;
    const registered = this.provisioningRegistry()[user.id] ?? {};
    const assignedPages = this.pages().filter(page => {
      const flags = this.flags(page);
      return flags.ownerUserId === user.id || flags.pendingOwnerUserId === user.id;
    });
    if (assignedPages.length > 1) throw new Error(t("JN.Private.InconsistentAssignment"));
    const initializing = this.pages().filter(page => {
      const flags = this.flags(page);
      return flags.ownerUserId === user.id && flags.state === "active"
        && flags.provisioningState === "initializing";
    });
    if (initializing.length === 1) await this.createForOnce(user);
    // Both accessors reject duplicate or contradictory assignments before creation.
    const active = this.activeFor(user.id);
    const pending = this.pendingFor(user.id);
    const assigned = active ?? pending;
    if (registered.workspacePageId && !this.findById(registered.workspacePageId)) {
      throw new Error(t("JN.Private.ProvisionWorkspaceMissing", { user: user.name ?? user.id }));
    }
    if (registered.workspacePageId && assigned?.id !== registered.workspacePageId) {
      throw new Error(t("JN.Private.ProvisionBindingConflict", { user: user.name ?? user.id }));
    }
    const workspace = assigned ?? await this.createFor(user);
    if (!sameOwnership(workspace.ownership,
      desiredOwnership(workspace, this.state(workspace) === "active" ? user.id : null))) {
      throw new Error(t("JN.Private.ProvisionBindingConflict", { user: user.name ?? user.id }));
    }
    if (!registered.workspacePageId) await this.#bindProvision(user.id, { workspacePageId: workspace.id });

    const candidates = this.outboxes().filter(page =>
      page.flags[MODULE_ID][OUTBOX_FLAG].ownerUserId === user.id);
    if (candidates.length > 1 || (registered.outboxPageId && candidates.some(page =>
      page.id !== registered.outboxPageId))) {
      throw new Error(t("JN.Private.ProvisionBindingConflict", { user: user.name ?? user.id }));
    }
    let outbox = registered.outboxPageId
      ? this.container().pages.get(registered.outboxPageId) ?? null : candidates[0] ?? null;
    if (outbox && (outbox.type !== PRIVATE_TYPE
        || outbox.flags?.[MODULE_ID]?.[OUTBOX_FLAG]?.ownerUserId !== user.id)) {
      throw new Error(t("JN.Private.ProvisionBindingConflict", { user: user.name ?? user.id }));
    }
    if (!outbox) {
      const container = this.container();
      const { page } = await createOrFindPage({
        seed: registered.outboxPageId ?? `outbox:${user.id}`,
        read: async (id, freshRead) => {
          if (!freshRead) return container.pages.get(id) ?? null;
          const database = JournalEntryPage.database;
          if (typeof database?.get !== "function") return container.pages.get(id) ?? null;
          const pages = await database.get(JournalEntryPage, {
            parent: container, query: { _id: id }
          }, game.user);
          return pages.find(candidate => candidate.id === id) ?? null;
        },
        matches: page => page?.type === PRIVATE_TYPE
          && page.flags?.[MODULE_ID]?.[OUTBOX_FLAG]?.ownerUserId === user.id,
        create: id => JournalEntryPage.create({
          _id: id, name: `${user.name ?? user.id} Outbox`, type: PRIVATE_TYPE,
          system: {}, ownership: { default: NONE(), [user.id]: OWNER() },
          flags: { [MODULE_ID]: { [OUTBOX_FLAG]: { ownerUserId: user.id, version: 1, ready: false } } }
        }, { parent: container, keepId: true })
      });
      outbox = page;
      if (registered.outboxPageId && outbox.id !== registered.outboxPageId) {
        throw new Error(t("JN.Private.ProvisionBindingConflict", { user: user.name ?? user.id }));
      }
      await updateOwnership(outbox, user.id);
    }
    if (outbox.flags?.[MODULE_ID]?.[OUTBOX_FLAG]?.ready === false) {
      await updateOwnership(outbox, user.id);
      await outbox.update({ [`flags.${MODULE_ID}.${OUTBOX_FLAG}.ready`]: true });
    }
    if (!sameOwnership(outbox.ownership, desiredOwnership(outbox, user.id))) {
      throw new Error(t("JN.Private.ProvisionBindingConflict", { user: user.name ?? user.id }));
    }
    if (registered.outboxPageId !== outbox.id) await this.#bindProvision(user.id, { outboxPageId: outbox.id });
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
    await container.update({ [key + (userId ? pageId : `-=${pageId}`)]: userId });
  }

  /**
   * Why a stored assignment cannot safely be used as a destination. Active pages must name one
   * active owner and grant that user OWNER; pending pages must have no active owner yet.
   */
  assignmentProblem(page, userId, { pending = false } = {}) {
    if (!page || typeof userId !== "string" || !userId) return "missing";
    const flags = this.flags(page);
    if (game.user?.id !== userId && !game.users.get(userId)) return "user";
    const grants = Object.keys(page.ownership ?? {}).filter(id =>
      id !== "default" && ownershipLevel(page, id) >= OWNER());
    if (ownershipLevel(page, "default") >= OWNER()) return "permission";
    if (pending) {
      if (flags.state !== "pending" || flags.pendingOwnerUserId !== userId
          || flags.ownerUserId) return "pending";
      if (grants.length || this.pendingAssignments()?.entries?.[page.id] !== userId) return "permission";
      return null;
    }
    if (flags.state !== "active" || flags.ownerUserId !== userId
        || flags.pendingOwnerUserId) return "active";
    return grants.length === 1 && grants[0] === userId ? null : "permission";
  }

  /** Resolve one assignment. Reject conflicting flags even if one of the pages looks valid. */
  #assignedFor(userId, pending) {
    const pages = this.pages().filter(page => {
      const flags = this.flags(page);
      return flags.ownerUserId === userId || flags.pendingOwnerUserId === userId;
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

  /**
   * Pending private-to-private copies, stored on the private container so they travel with the
   * journal data. Foundry sends journal flags to every client; private data here is plaintext and
   * UI-private, exactly like the private workspaces themselves. Transfers never enter the shared
   * journal or the secrets vault.
   */
  transfers() {
    const fresh = partitionExpiredTransfers(this.rawTransfers()).fresh;
    return Object.fromEntries(Object.entries(fresh).filter(([id, record]) => {
      const receipt = this.sentTransferReceipt(id);
      return receipt?.verified === true
        && receipt.fromUserId === record.fromUserId
        && receipt.toUserId === record.toUserId
        && receipt.sourceIdsHash === stableHash(record.notes.map(entry => entry.note.id))
        && receipt.payloadHash === stableHash({ notes: record.notes,
          pinLinks: record.pinLinks, fromUserId: record.fromUserId,
          toUserId: record.toUserId });
    }));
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
    return Object.values(this.transfers())
      .filter(record => record && typeof record === "object" && record.toUserId === userId)
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  }

  transfer(id) {
    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return null;
    const all = this.transfers();
    return Object.hasOwn(all, id) ? all[id] : null;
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

  async #saveAcceptedNow(pageId, workspace, expectedRev, transferId, importedNoteIds, recipientId) {
    const page = this.findById(pageId);
    if (!page || (recipientId && this.activeFor(recipientId)?.id !== pageId)) {
      throw new Error(t("JN.Private.NotYours"));
    }
    const stored = await readWorkspacePage(page);
    if (!stored || (recipientId && this.assignmentProblem(stored, recipientId))) {
      throw new Error(t("JN.Private.NotYours"));
    }
    const current = this.flags(stored);
    const rev = Number.isFinite(current.rev) ? current.rev : 0;
    if (expectedRev !== null && expectedRev !== rev) {
      throw new Error(t("JN.Private.SaveConflict"));
    }
    const clean = requireCurrentWorkspace(workspace, { rev });
    const receipts = this.acceptedTransfers(page).filter(id => id !== transferId);
    receipts.push(transferId);
    // Keep an acceptance receipt until its offer is removed or expires. Ordinary historical
    // receipts still age out, so failed offer cleanup cannot cause an import to run twice.
    const offers = this.transfers();
    let remainingHistory = MAX_ACCEPTED_TRANSFERS;
    const retained = receipts.reverse().filter(id => {
      if (Object.hasOwn(offers, id)) return true;
      if (!remainingHistory) return false;
      remainingHistory--;
      return true;
    }).reverse();
    const notesByReceipt = this.acceptedTransferNotes(stored);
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
    for (const id of Object.keys(this.acceptedTransferNotes(stored))) {
      if (retained.includes(id)) continue;
      changes[`flags.${MODULE_ID}.${FLAG}.acceptedTransferNotes.-=${id}`] = null;
    }
    await page.update(changes);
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

  defaultName(user) {
    return t("JN.Private.DefaultName", { name: user?.name ?? t("JN.Common.Unknown") });
  }

  uniqueName(base, excludeId = null) {
    const clean = String(base ?? "").trim() || t("JN.Private.DefaultName", { name: t("JN.Common.Unknown") });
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

  async createForOnce(user) {
    if (!user) throw new Error(t("JN.Private.UserMissing"));
    const existing = this.findActive(user.id) ?? this.findPending(user.id);
    if (existing) {
      const flags = this.flags(existing);
      if (flags.provisioningState === "initializing" && flags.state === "active"
          && flags.ownerUserId === user.id && !flags.pendingOwnerUserId) {
        await updateOwnership(existing, user.id);
        await existing.update({ [`flags.${MODULE_ID}.${FLAG}.provisioningState`]: "ready" });
      }
      return existing;
    }
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const name = this.uniqueName(this.defaultName(user)).slice(0, MAX_NAME_LENGTH);
    const fresh = emptyWorkspace();
    fresh.layout.subBoards = { [DEFAULT_BOARD_ID]: { x: 0, y: 0, ...DEFAULT_BOARD_SIZE,
      name: t("JN.Board.DefaultName"), createdBy: user.id } };
    const read = async (id, freshRead) => {
      if (!freshRead) return container.pages.get(id) ?? null;
      const database = JournalEntryPage.database;
      if (typeof database?.get === "function") {
        const pages = await database.get(JournalEntryPage, {
          parent: container, query: { _id: id }
        }, game.user);
        return pages.find(page => page.id === id) ?? null;
      }
      return container.pages.get(id) ?? null;
    };
    const matches = page => {
      const flags = page?.flags?.[MODULE_ID]?.[FLAG];
      return !!flags && ((flags.state === "active" && flags.ownerUserId === user.id)
        || (flags.state === "pending" && flags.pendingOwnerUserId === user.id));
    };
    const { page: created, created: wasCreated } = await createOrFindPage({
      seed: user.id,
      read,
      matches,
      create: id => JournalEntryPage.create({
        _id: id,
        name,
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
      }, { parent: container, keepId: true })
    });
    if (!wasCreated && this.state(created) === "pending") return created;
    // Foundry may add the creating GM as an explicit OWNER even when the requested ownership
    // names only the player. A later GM-free direct save requires exactly one owner grant, so
    // normalize the created page before anyone starts using it as an active workspace.
    await updateOwnership(created, user.id);
    if (this.flags(created).provisioningState === "initializing") {
      await created.update({ [`flags.${MODULE_ID}.${FLAG}.provisioningState`]: "ready" });
    }
    if (this.assignmentProblem(created, user.id)) {
      throw new Error(t("JN.Private.NotOwner"));
    }
    return created;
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
    await page.update({
      [`flags.${MODULE_ID}.${FLAG}.workspace`]: JSON.stringify(clean),
      [`flags.${MODULE_ID}.${FLAG}.rev`]: rev + 1
    });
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

  async assign(page, userId) {
    return this.#editAssignment(page.id, async current => {
      if (this.state(current) === "active" || this.ownerId(current)) {
        throw new Error(t("JN.Private.DetachFirst"));
      }
      if (!game.users.get(userId)) throw new Error(t("JN.Private.UserMissing"));
      const other = this.findActive(userId) ?? this.findPending(userId);
      if (other && other.id !== current.id) throw new Error(t("JN.Private.AlreadyHas"));
      await this.initializePendingAssignments();
      await updateOwnership(current);
      await current.update({
        [`flags.${MODULE_ID}.${FLAG}.ownerUserId`]: null,
        [`flags.${MODULE_ID}.${FLAG}.pendingOwnerUserId`]: userId,
        [`flags.${MODULE_ID}.${FLAG}.state`]: "pending"
      });
      // The parent journal is GM-owned. A mutable page flag alone cannot authorize an invite.
      await this.#writePendingAssignment(current.id, userId);
      await this.#bindProvision(userId, { workspacePageId: current.id });
    });
  }

  async #detachPage(page) {
    if (this.pendingAssignments()?.entries?.[page.id]) await this.#writePendingAssignment(page.id, null);
    // Revoke page access before recording the orphaned state: a failed flag write must not leave
    // a removed/unassigned user able to read the workspace.
    await updateOwnership(page);
    await page.update({
      [`flags.${MODULE_ID}.${FLAG}.ownerUserId`]: null,
      [`flags.${MODULE_ID}.${FLAG}.pendingOwnerUserId`]: null,
      [`flags.${MODULE_ID}.${FLAG}.state`]: "orphaned"
    });
  }

  async detach(page) {
    return this.#editAssignment(page.id, async current => {
      const ownerId = this.ownerId(current) ?? this.flags(current).pendingOwnerUserId;
      await this.#detachPage(current);
      if (ownerId && this.provisioningRegistry()[ownerId]?.workspacePageId === current.id) {
        await this.#bindProvision(ownerId, { workspacePageId: null });
      }
    });
  }

  async accept(page, userId) {
    return this.#editAssignment(page.id, async current => {
      if (this.assignmentProblem(current, userId, { pending: true })) {
        throw new Error(t("JN.Private.NotYours"));
      }
      if (this.findActive(userId)) throw new Error(t("JN.Private.AlreadyHas"));
      // Consume the trusted invitation before the page becomes mutable by an owner.
      await this.#writePendingAssignment(current.id, null);
      // Ownership is the security boundary; grant it before marking the page active, so a
      // failed flag write leaves an inaccessible pending page rather than an active page with
      // no explicit owner.
      await updateOwnership(current, userId);
      await current.update({
        [`flags.${MODULE_ID}.${FLAG}.ownerUserId`]: userId,
        [`flags.${MODULE_ID}.${FLAG}.pendingOwnerUserId`]: null,
        [`flags.${MODULE_ID}.${FLAG}.state`]: "active"
      });
      await this.#bindProvision(userId, { workspacePageId: current.id });
    });
  }

  async decline(page, userId) {
    return this.#editAssignment(page.id, async current => {
      if (this.assignmentProblem(current, userId, { pending: true })) {
        throw new Error(t("JN.Private.NotYours"));
      }
      await this.#detachPage(current);
      if (this.provisioningRegistry()[userId]?.workspacePageId === current.id) {
        await this.#bindProvision(userId, { workspacePageId: null });
      }
    });
  }

  async remove(page) {
    return this.#editAssignment(page.id, async current => {
      if (this.pendingAssignments()?.entries?.[current.id]) {
        await this.#writePendingAssignment(current.id, null);
      }
      await current.delete();
      for (const [userId, binding] of Object.entries(this.provisioningRegistry())) {
        if (binding?.workspacePageId === current.id) {
          await this.#bindProvision(userId, { workspacePageId: null });
        }
      }
      try { globalThis.localStorage?.removeItem(workspaceLockName(current.id)); } catch { /* best effort */ }
    });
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
    for (const outbox of this.outboxes().filter(page =>
      page.flags[MODULE_ID][OUTBOX_FLAG].ownerUserId === userId)) {
      try {
        await updateOwnership(outbox);
        await outbox.update({ [`flags.${MODULE_ID}.${OUTBOX_FLAG}.ready`]: false });
      } catch (error) {
        failures.push({ stage: "outbox", pageId: outbox.id, error });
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
    for (const outbox of this.outboxes()) {
      const owner = outbox.flags[MODULE_ID][OUTBOX_FLAG].ownerUserId;
      if (owner && !existing.has(owner)) missing.add(owner);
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

/**
 * Authority-side maintenance sweep. Expired offers are removed from persisted flags even when no
 * client opens the inbox and no new transfer is created. Only the active GM tab that holds the
 * profile write lock runs it, so same-account tabs do not race the same deletions.
 */
export function startPrivateTransferExpiry({ intervalMs = 60 * 60 * 1000 } = {}) {
  if (transferExpiryTimer) return transferExpiryTimer;
  const sweep = () => {
    if (!game.user?.isGM || game.users?.activeGM?.id !== game.user.id || !hasWriteAuthority()) return;
    void privateStore.expireTransfers().catch(error =>
      console.error("Journalinator: private transfer expiry failed", error));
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
