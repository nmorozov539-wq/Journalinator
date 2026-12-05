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

import { recordPrivateCanvas } from "./private-store/canvas-history.mjs";
import { getContainerIds } from "./containers.mjs";
import { t } from "../i18n.mjs";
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
const MAX_NAME_LENGTH = 100;

/** Per-page serialization for every private workspace save, across tabs/widgets in this client. */
const pageWriteTails = new Map();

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
const NONE = () => CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE;
const OWNER = () => CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER;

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

  flags(page) {
    return page?.flags?.[MODULE_ID]?.[FLAG] ?? {};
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
    return partitionExpiredTransfers(this.rawTransfers()).fresh;
  }

  /** Valid transfer records before TTL filtering, so add/remove can physically drop old keys. */
  rawTransfers() {
    return cleanTransferRecords(this.container()?.flags?.[MODULE_ID]?.[TRANSFERS_FLAG]);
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
    if (Object.hasOwn(before, record.id)) throw new Error(t("JN.Transfer.Stale"));
    const { fresh: current, expired } = partitionExpiredTransfers(before);
    const pendingForRecipient = Object.values(current)
      .filter(item => item && typeof item === "object" && item.toUserId === record.toUserId).length;
    if (pendingForRecipient >= MAX_PENDING_TRANSFERS) {
      throw new Error(t("JN.Transfer.InboxFull", { max: MAX_PENDING_TRANSFERS }));
    }
    const pendingFromSender = Object.values(current)
      .filter(item => item && typeof item === "object"
        && item.toUserId === record.toUserId && item.fromUserId === record.fromUserId).length;
    if (pendingFromSender >= MAX_PENDING_PER_SENDER) {
      throw new Error(t("JN.Transfer.SenderInboxFull", { max: MAX_PENDING_PER_SENDER }));
    }

    const clean = applyTransferSummary(record, notes);
    const changes = {};
    for (const id of expired) {
      changes[`flags.${MODULE_ID}.${TRANSFERS_FLAG}.-=${id}`] = null;
    }
    changes[`flags.${MODULE_ID}.${TRANSFERS_FLAG}.${clean.id}`] = clean;
    await container.update(changes);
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
    const current = this.transfers();
    if (!Object.hasOwn(current, id)) return false;
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    await container.update({ [`flags.${MODULE_ID}.${TRANSFERS_FLAG}.-=${id}`]: null });
    if (Object.hasOwn(this.transfers(), id)) {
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
    const notes = this.read(page).notes;
    return noteIds.every(id => Object.hasOwn(notes, id));
  }

  /**
   * Saves the imported workspace and the acceptance receipt in one page update. If the later
   * transfer removal fails, a retry finds the receipt and only removes the pending record instead
   * of importing a duplicate copy. Receipts are capped so the page flag cannot grow forever.
   *
   * This is a best-effort compare-and-set, not a server-side CAS: Foundry's journal update has no
   * last-writer guard, so a stale owner save can still land after this write. `acceptTransfer`
   * re-reads and re-imports once when that happens, but a write arriving after that verification
   * remains possible. The receipt also records the imported note ids so a later retry can tell a
   * confirmed import from a workspace that was overwritten.
   */
  async saveAccepted(page, workspace, expectedRev, transferId, importedNoteIds = []) {
    return queuePageWrite(page.id, () =>
      this.#saveAcceptedNow(page, workspace, expectedRev, transferId, importedNoteIds));
  }

  async #saveAcceptedNow(page, workspace, expectedRev, transferId, importedNoteIds = []) {
    const current = this.flags(page);
    const rev = Number.isFinite(current.rev) ? current.rev : 0;
    if (expectedRev !== null && expectedRev !== rev) {
      throw new Error(t("JN.Private.SaveConflict"));
    }
    const clean = requireCurrentWorkspace(workspace, { rev });
    const receipts = this.acceptedTransfers(page).filter(id => id !== transferId);
    receipts.push(transferId);
    while (receipts.length > MAX_ACCEPTED_TRANSFERS) receipts.shift();
    const notesByReceipt = this.acceptedTransferNotes(page);
    for (const id of Object.keys(notesByReceipt)) {
      if (!receipts.includes(id)) delete notesByReceipt[id];
    }
    notesByReceipt[transferId] = [...new Set(importedNoteIds.filter(id =>
      typeof id === "string" && id && id.length <= 64))];
    await page.update({
      [`flags.${MODULE_ID}.${FLAG}.workspace`]: JSON.stringify(clean),
      [`flags.${MODULE_ID}.${FLAG}.rev`]: rev + 1,
      [`flags.${MODULE_ID}.${FLAG}.acceptedTransfers`]: receipts,
      [`flags.${MODULE_ID}.${FLAG}.acceptedTransferNotes`]: notesByReceipt
    });
    return { workspace: clean, rev: rev + 1 };
  }

  /**
   * Imports a pending transfer into the recipient's private workspace.
   *
   * A recipient with only a pending offer activates that same page; otherwise an active page is
   * used, or one is created through the normal `createFor` path. The workspace save and the
   * acceptance receipt land together, then the transfer is removed. If removal fails, a retry
   * sees the receipt, confirms its imported note ids still exist, skips the import and only
   * deletes the stale pending record.
   *
   * If a stale owner save overwrites the imported notes after our save, we re-read, re-import once
   * and save with the fresh revision. If the notes are still missing, the transfer is kept and a
   * localized retry error is raised rather than reporting success or silently dropping the copy.
   * The remaining race is the unavoidable last-writer window after the final verification; this
   * is mitigation, not full CAS.
   */
  async acceptTransfer(transferId, userId) {
    const record = this.transfer(transferId);
    if (!record) throw new Error(t("JN.Transfer.Stale"));
    if (record.toUserId !== userId) throw new Error(t("JN.Transfer.NotYours"));
    const user = game.users.get(userId);
    if (!user) throw new Error(t("JN.Transfer.UserMissing"));
    let page = this.findActive(userId);
    if (!page) {
      const pending = this.findPending(userId);
      if (pending) {
        await this.accept(pending, userId);
        page = pending;
      } else {
        page = await this.createFor(user);
      }
    }
    const summary = record.summary ?? {};
    const receiptIds = this.acceptedTransferNoteIds(page, transferId);
    if (this.acceptedTransfers(page).includes(transferId)
        && (!receiptIds.length || this.workspaceHasNotes(page, receiptIds))) {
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

    const first = importPrivateTransfer(this.read(page), record, userId);
    // T11 replaces transfer payloads with body/layout/skin. Until then the legacy importer
    // produces old note shapes; refuse loudly rather than storing old blocks as private notes.
    requireCurrentWorkspace(first.workspace, { rev: this.flags(page).rev ?? 0 });
    await this.saveAccepted(
      page, first.workspace, this.flags(page).rev ?? 0, transferId, first.imported
    );
    page = this.findById(page.id) ?? page;
    let accepted = this.workspaceHasNotes(page, first.imported);
    let result = first;
    if (!accepted) {
      // A stale workspace save overwrote the imported notes. Try once more against the latest
      // page state and a fresh revision; if that still does not stick, keep the offer.
      result = importPrivateTransfer(this.read(page), record, userId);
      requireCurrentWorkspace(result.workspace, { rev: this.flags(page).rev ?? 0 });
      await this.saveAccepted(
        page, result.workspace, this.flags(page).rev ?? 0, transferId, result.imported
      );
      page = this.findById(page.id) ?? page;
      accepted = this.workspaceHasNotes(page, result.imported);
    }
    if (!accepted) throw new Error(t("JN.Transfer.SaveRaced"));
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
    const current = this.transfers();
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
    const after = this.transfers();
    if (removedIds.some(id => Object.hasOwn(after, id))) {
      throw new Error(t("JN.Transfer.RemoveFailed"));
    }
    return removedIds.length;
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
    const existing = this.findActive(user.id) ?? this.findPending(user.id);
    if (existing) return existing;
    const container = this.container();
    if (!container) throw new Error(t("JN.Private.ContainerMissing"));
    const name = this.uniqueName(this.defaultName(user)).slice(0, MAX_NAME_LENGTH);
    return JournalEntryPage.create({
      name,
      type: PRIVATE_TYPE,
      system: {},
      ownership: { default: NONE(), [user.id]: OWNER() },
      flags: {
        [MODULE_ID]: {
          [FLAG]: {
            ownerUserId: user.id, pendingOwnerUserId: null, state: "active", rev: 0,
            workspace: JSON.stringify(emptyWorkspace())
          }
        }
      }
    }, { parent: container });
  }

  /**
   * CAS write of a validated current workspace. Anything older than format 3 or carrying a
   * non-v2 note is rejected before the document update, so old data can never be silently
   * replaced by an empty v2 workspace.
   */
  async save(page, workspace, expectedRev = null, options = {}) {
    return queuePageWrite(page.id, () => this.#saveNow(page, workspace, expectedRev, options));
  }

  async #saveNow(page, workspace, expectedRev = null, options = {}) {
    const current = this.flags(page);
    const rev = Number.isFinite(current.rev) ? current.rev : 0;
    if (expectedRev !== null && expectedRev !== rev) {
      throw new Error(t("JN.Private.SaveConflict"));
    }
    // A caller that just inspected this exact revision may lend the snapshot back, avoiding a
    // second JSON parse/normalize pass. A different/missing revision is always re-inspected.
    const inspected = options.inspected;
    const before = inspected?.ok && Number(inspected.rev) === rev
      ? inspected
      : this.inspectWorkspace(page);
    const clean = requireCurrentWorkspace(workspace, { rev });
    await page.update({
      [`flags.${MODULE_ID}.${FLAG}.workspace`]: JSON.stringify(clean),
      [`flags.${MODULE_ID}.${FLAG}.rev`]: rev + 1
    });
    if (before.ok && this.ownerId(page) === game.user?.id && this.state(page) === "active") {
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

  async assign(page, userId) {
    const state = this.state(page);
    if (state === "active" || this.ownerId(page)) throw new Error(t("JN.Private.DetachFirst"));
    const target = game.users.get(userId);
    if (!target) throw new Error(t("JN.Private.UserMissing"));
    if (this.findActive(userId) || this.findPending(userId)) throw new Error(t("JN.Private.AlreadyHas"));
    await page.update({
      [`flags.${MODULE_ID}.${FLAG}.ownerUserId`]: null,
      [`flags.${MODULE_ID}.${FLAG}.pendingOwnerUserId`]: userId,
      [`flags.${MODULE_ID}.${FLAG}.state`]: "pending"
    });
  }

  async detach(page) {
    await page.update({
      [`flags.${MODULE_ID}.${FLAG}.ownerUserId`]: null,
      [`flags.${MODULE_ID}.${FLAG}.pendingOwnerUserId`]: null,
      [`flags.${MODULE_ID}.${FLAG}.state`]: "orphaned",
      ownership: { default: NONE() }
    });
  }

  async accept(page, userId) {
    if (this.flags(page).pendingOwnerUserId !== userId) throw new Error(t("JN.Private.NotYours"));
    if (this.findActive(userId)) throw new Error(t("JN.Private.AlreadyHas"));
    await page.update({
      [`flags.${MODULE_ID}.${FLAG}.ownerUserId`]: userId,
      [`flags.${MODULE_ID}.${FLAG}.pendingOwnerUserId`]: null,
      [`flags.${MODULE_ID}.${FLAG}.state`]: "active",
      ownership: { default: NONE(), [userId]: OWNER() }
    });
  }

  async decline(page, userId) {
    if (this.flags(page).pendingOwnerUserId !== userId) throw new Error(t("JN.Private.NotYours"));
    await page.update({
      [`flags.${MODULE_ID}.${FLAG}.pendingOwnerUserId`]: null,
      [`flags.${MODULE_ID}.${FLAG}.state`]: "orphaned"
    });
  }

  async remove(page) {
    await page.delete();
  }

  /** Keeps the workspace when a user disappears, but marks it ready for admin reassignment. */
  async orphanUser(userId) {
    const affected = this.pages().filter(page =>
      this.ownerId(page) === userId || this.flags(page).pendingOwnerUserId === userId);
    for (const page of affected) {
      await page.update({
        [`flags.${MODULE_ID}.${FLAG}.ownerUserId`]: null,
        [`flags.${MODULE_ID}.${FLAG}.pendingOwnerUserId`]: null,
        [`flags.${MODULE_ID}.${FLAG}.state`]: "orphaned",
        ownership: { default: NONE() }
      });
    }
    // A removed user must not leave an undeliverable copy in someone's pending inbox.
    await this.pruneTransfersForUser(userId);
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
    for (const record of Object.values(this.transfers())) {
      if (typeof record?.fromUserId === "string" && !existing.has(record.fromUserId)) {
        missing.add(record.fromUserId);
      }
      if (typeof record?.toUserId === "string" && !existing.has(record.toUserId)) {
        missing.add(record.toUserId);
      }
    }
    let count = 0;
    for (const userId of missing) count += await this.orphanUser(userId);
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

export { MAX_NAME_LENGTH };
export {
  WORKSPACE_FORMAT, NOTE_SCHEMA_VERSION, MAX_TITLE_LENGTH, PrivateIncompatibleFormat,
  isIncompatibleFormat, emptyWorkspace, normalizeNoteV2, normalizeWorkspace, inspectWorkspace
} from "./private-store/workspace.mjs";
export {
  MAX_PENDING_TRANSFERS, MAX_PENDING_PER_SENDER, TRANSFER_TTL_MS, MAX_TRANSFER_STORAGE,
  MAX_ACCEPTED_TRANSFERS, partitionExpiredTransfers
} from "./private-store/transfers.mjs";
