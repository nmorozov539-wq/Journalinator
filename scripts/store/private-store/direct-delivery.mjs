/**
 * GM-less direct private transfer delivery.
 *
 * Composed by the private store as its direct-delivery collaborator. This module owns validated
 * outbox snapshots, offer/decision persistence, synchronous cached inbox views and owner
 * maintenance plumbing. Shared workspace acceptance writes, revisions and locks stay in the
 * private store and are reached through a small explicit dependency object. Provisioning and
 * trusted parent bindings remain in `outboxes.mjs`.
 */

import { t } from "../../i18n.mjs";
import { stableStringify } from "../../clipboard-model.mjs";
import { getContainerIds } from "../containers.mjs";
import {
  MODULE_ID, isDirectWriteMode
} from "../write-mode.mjs";
import {
  DIRECT_OUTBOX_TRANSFERS_FLAG, DIRECT_TRANSFER_VERSION,
  activeProvisionedWorkspacePage, directDecisionFor, directOfferHandle, directTimestampExpired,
  directTransferError, forEachValidDirectOffer, parseDirectOfferHandle,
  readDirectOutbox, sameDirectOfferBinding, validDirectDecisionRecord, validDirectTransferId,
  validateDirectOffer
} from "./direct-transfers.mjs";
import {
  directDecisionStillLive, expiredDecisionCandidates, expiredOwnOfferIds,
  maintainDirectOutbox, scanFreshDirectOffers
} from "./direct-maintenance.mjs";
import {
  desiredOutboxOwnership, outboxPageProblem, sameOwnershipMap,
  scanProvisionRegistry, trustedOutboxGrantProblem
} from "./outboxes.mjs";
import {
  MAX_PENDING_PER_SENDER, MAX_PENDING_TRANSFERS
} from "./transfers.mjs";

function isRecordValue(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function allGameUsers() {
  const users = globalThis.game?.users;
  if (!users) return [];
  if (typeof users[Symbol.iterator] === "function") {
    try { return [...users]; } catch { /* fall back to values() */ }
  }
  if (typeof users.values === "function") return [...users.values()];
  return [];
}

function uniqueUserIds(users) {
  const seen = new Set();
  const ids = [];
  for (const user of users) {
    const id = user?.id;
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function userByIdentity(users, userId) {
  if (!users || typeof userId !== "string" || !userId) return null;
  if (typeof users.get === "function") {
    const user = users.get(userId);
    if (user) return user;
  }
  return allGameUsers().find(user => user?.id === userId) ?? null;
}

function directDecisionQueueKey(actorId) {
  return `direct-decision:${actorId}`;
}

function directDecisionLockName(actorId) {
  return `fvtt-journalinator:direct-decision:${JSON.stringify([game.world?.id, actorId])}`;
}

function withDirectDecisionLock(actorId, action) {
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== "function") return action();
  return locks.request(directDecisionLockName(actorId), { mode: "exclusive" }, action);
}

function directOfferQueueKey(recipientId) {
  return `direct-offer:${recipientId}`;
}

function directOfferLockName(recipientId) {
  return `fvtt-journalinator:direct-offer:${JSON.stringify([game.world?.id, recipientId])}`;
}

function withDirectOfferLock(recipientId, action) {
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== "function") return action();
  return locks.request(directOfferLockName(recipientId), { mode: "exclusive" }, action);
}

export class DirectDelivery {
  #store;
  #readPageFresh;
  #queuePageWrite;
  #withWorkspaceLock;
  #importAccepted;

  constructor({
    store, readPageFresh, queuePageWrite, withWorkspaceLock, importAccepted
  }) {
    this.#store = store;
    this.#readPageFresh = readPageFresh;
    this.#queuePageWrite = queuePageWrite;
    this.#withWorkspaceLock = withWorkspaceLock;
    this.#importAccepted = importAccepted;
  }

  #sharedId() {
    return getContainerIds()?.shared ?? null;
  }

  #validateOffer(raw, descriptor, {
    senderId, recipientId = null, offerId = null, now = Date.now(),
    checkExpiry = true, sharedId = null
  }) {
    return validateDirectOffer(raw, {
      senderId,
      recipientId,
      offerId,
      now,
      checkExpiry,
      sharedId,
      workspacePageId: descriptor.workspacePageId
    });
  }

  #existingOfferResult(state, offer, descriptor, senderId, now, sharedId) {
    if (!Object.hasOwn(state.offers, offer.id)) return null;
    const existing = this.#validateOffer(state.offers[offer.id], descriptor, {
      senderId,
      recipientId: offer.recipientId,
      offerId: offer.id,
      now,
      checkExpiry: true,
      sharedId
    });
    if (!existing.ok || existing.expired
        || !sameDirectOfferBinding({ offer: existing.offer }, { offer })) {
      throw directTransferError("stale", "JN.Transfer.Stale");
    }
    return { existing: true, ...existing };
  }

  #existingDecisionResult(state, handle, senderId, offerId, fingerprint, decision) {
    if (!Object.hasOwn(state.decisions, handle)) return null;
    const existing = validDirectDecisionRecord(state.decisions[handle], handle);
    if (!existing || existing.senderId !== senderId || existing.offerId !== offerId
        || existing.fingerprint !== fingerprint || existing.decision !== decision) {
      throw directTransferError("stale", "JN.Transfer.Stale");
    }
    return { existing: true, decision: existing };
  }

  #activeDirectWorkspace(userId, descriptor) {
    if (!descriptor) return null;
    let page = null;
    try { page = this.#store.activeFor(userId); } catch { return null; }
    if (!page) return null;
    return activeProvisionedWorkspacePage(page, userId, descriptor) ? page : null;
  }

  #validOutboxPage(page, userId) {
    return !outboxPageProblem(page, userId, { requireReady: true })
      && !trustedOutboxGrantProblem(page, userId)
      && sameOwnershipMap(page.ownership, desiredOutboxOwnership(userId));
  }

  /** Trusted outbox descriptor for an active, bound, owner-only participating player. */
  outbox(userId = game.user?.id) {
    if (typeof userId !== "string" || !userId) return null;
    if (userByIdentity(game.users, userId)?.isGM) return null;
    let descriptor = null;
    try { descriptor = this.#store.trustedOutbox(userId); } catch { descriptor = null; }
    if (!descriptor) return null;
    return this.#activeDirectWorkspace(userId, descriptor) ? descriptor : null;
  }

  trustedOutbox(userId, options = {}) {
    return this.#store.trustedOutbox(userId, options);
  }

  acceptedTransfers(page) {
    return this.#store.acceptedTransfers(page);
  }

  /** Fresh stored outbox snapshot validated against its bound sender and grants. */
  async freshOutboxPage(descriptor, userId) {
    const container = this.#store.container();
    if (!container || !descriptor) return null;
    const page = await this.#readPageFresh(container, descriptor.outboxPageId);
    if (!page || page.id !== descriptor.outboxPageId
        || !this.#validOutboxPage(page, userId)) return null;
    return page;
  }

  /** Validated fresh outbox page paired with its live update target, or null. */
  liveOutboxPage(descriptor, userId, freshPage) {
    if (!descriptor || !freshPage) return null;
    const container = this.#store.container();
    if (!container) return null;
    const live = container.pages?.get?.(descriptor.outboxPageId) ?? null;
    if (!live || live.id !== descriptor.outboxPageId || live.id !== freshPage.id
        || typeof live.update !== "function") return null;
    if (live.type !== freshPage.type
        || !sameOwnershipMap(live.ownership, freshPage.ownership)
        || !this.#validOutboxPage(live, userId)) return null;
    let bound = null;
    try { bound = this.#store.trustedOutboxByPage(descriptor.outboxPageId); }
    catch { bound = null; }
    if (!bound || bound.userId !== userId
        || bound.outboxPageId !== descriptor.outboxPageId) return null;
    return live;
  }

  async freshActiveWorkspace(actorId, descriptor) {
    let active = null;
    try { active = this.#store.activeFor(actorId); } catch { active = null; }
    if (!active || !descriptor || active.id !== descriptor.workspacePageId) return null;
    const container = this.#store.container();
    if (!container) return null;
    const page = await this.#readPageFresh(container, descriptor.workspacePageId);
    if (!page || page.id !== descriptor.workspacePageId) return null;
    if (this.#store.assignmentProblem(page, actorId)
        || !activeProvisionedWorkspacePage(page, actorId, descriptor)) return null;
    return page;
  }

  /** Fresh validated outbox state joined to its live page for a single narrow write. */
  async boundOutbox(actorId, outboxId) {
    const descriptor = this.outbox(actorId);
    if (!descriptor || descriptor.outboxPageId !== outboxId) return null;
    const page = await this.freshOutboxPage(descriptor, actorId);
    if (!page) return null;
    const state = readDirectOutbox(page);
    if (!state.ok || !state.offersRecord || !state.decisionsRecord) return null;
    const livePage = this.liveOutboxPage(descriptor, actorId, page);
    if (!livePage) return null;
    return { descriptor, page, state, livePage };
  }

  /** Fresh outbox state used only to verify a completed write. */
  async freshOutboxState(actorId, outboxId) {
    const descriptor = this.outbox(actorId);
    if (!descriptor || descriptor.outboxPageId !== outboxId) return null;
    const page = await this.freshOutboxPage(descriptor, actorId);
    if (!page) return null;
    const state = readDirectOutbox(page);
    if (!state.ok || !state.offersRecord || !state.decisionsRecord) return null;
    return { descriptor, state };
  }

  queueOutboxWrite(outboxId, action) {
    return this.#queuePageWrite(outboxId, () =>
      this.#withWorkspaceLock(outboxId, action));
  }

  withDecisionTurn(actorId, action) {
    return this.#queuePageWrite(directDecisionQueueKey(actorId), () =>
      withDirectDecisionLock(actorId, action));
  }

  #scanFreshOffers(recipientId, now, senderIds = null) {
    return scanFreshDirectOffers({
      senderIds: senderIds ?? uniqueUserIds(allGameUsers()),
      recipientId,
      now,
      sharedId: this.#sharedId(),
      delivery: this
    });
  }

  #recipientEligible(userId) {
    if (typeof userId !== "string" || !userId) return false;
    try {
      return this.#store.eligibleOutboxRecipients().some(item => item.userId === userId);
    } catch {
      return false;
    }
  }

  /**
   * Read one validated offer from a sender's own trusted outbox using a fresh stored page.
   * Returns `{ ok: false, reason }` when absent, malformed, tampered, missing or unbound.
   */
  async outboxOffer(senderId, operationId, { now = Date.now() } = {}) {
    if (game.user?.id !== senderId) return { ok: false, reason: "forbidden" };
    if (!validDirectTransferId(operationId)) return { ok: false, reason: "stale" };
    const descriptor = this.outbox(senderId);
    if (!descriptor) return { ok: false, reason: "stale" };
    const page = await this.freshOutboxPage(descriptor, senderId);
    if (!page) return { ok: false, reason: "stale" };
    const state = readDirectOutbox(page);
    if (!state.ok || !state.offersRecord) return { ok: false, reason: "stale" };
    if (!Object.hasOwn(state.offers, operationId)) return { ok: false, reason: "missing" };
    const validated = this.#validateOffer(state.offers[operationId], descriptor, {
      senderId,
      offerId: operationId,
      now,
      checkExpiry: true,
      sharedId: this.#sharedId()
    });
    return validated.ok ? validated : { ok: false, reason: "stale" };
  }

  /**
   * Writes one complete versioned offer under its operationId on the sender's own outbox.
   * Existing offers with the same operationId are verified and returned unchanged; they are
   * never replaced. Narrow keyed paths preserve unrelated flags and concurrent offers.
   */
  async addOffer(senderId, rawOffer) {
    if (!senderId || game.user?.id !== senderId) {
      throw directTransferError("forbidden", "JN.Transfer.NotYours");
    }
    const descriptor = this.outbox(senderId);
    if (!descriptor) throw directTransferError("noWorkspace", "JN.Transfer.NoPrivateSpace");
    const validated = validateDirectOffer(rawOffer, {
      senderId,
      offerId: rawOffer?.id,
      sharedId: this.#sharedId(),
      workspacePageId: descriptor.workspacePageId
    });
    if (!validated.ok) throw directTransferError("stale", "JN.Transfer.Stale");
    const outboxId = descriptor.outboxPageId;
    const recipientId = validated.offer.recipientId;
    return this.#queuePageWrite(directOfferQueueKey(recipientId), () =>
      withDirectOfferLock(recipientId, () =>
        this.#queuePageWrite(outboxId, () => this.#withWorkspaceLock(outboxId, () =>
          this.#writeOfferNow(senderId, outboxId, validated.offer)))));
  }

  async #writeOfferNow(senderId, outboxId, rawOffer) {
    const initial = await this.boundOutbox(senderId, outboxId);
    if (!initial) throw directTransferError("stale", "JN.Transfer.Stale");
    const now0 = Date.now();
    const sharedId0 = this.#sharedId();
    const validated = this.#validateOffer(rawOffer, initial.descriptor, {
      senderId,
      recipientId: rawOffer?.recipientId,
      offerId: rawOffer?.id,
      now: now0,
      checkExpiry: true,
      sharedId: sharedId0
    });
    if (!validated.ok) throw directTransferError("stale", "JN.Transfer.Stale");
    const offer = validated.offer;
    const existing0 = this.#existingOfferResult(
      initial.state, offer, initial.descriptor, senderId, now0, sharedId0);
    if (existing0) return existing0;
    if (!this.#recipientEligible(offer.recipientId)) {
      throw directTransferError("noDestination", "JN.Transfer.NoRecipients");
    }
    const scan = await this.#scanFreshOffers(offer.recipientId, now0);
    if (scan.incomplete || !scan.decisionsPresent) {
      throw directTransferError("stale", "JN.Transfer.Stale");
    }
    // Revalidate the bound live page after every fresh read/await before the update.
    const current = await this.boundOutbox(senderId, outboxId);
    if (!current) throw directTransferError("stale", "JN.Transfer.Stale");
    const { descriptor, state, livePage } = current;
    const now = Date.now();
    const sharedId = this.#sharedId();
    const finalValidated = this.#validateOffer(rawOffer, descriptor, {
      senderId,
      recipientId: rawOffer?.recipientId,
      offerId: rawOffer?.id,
      now,
      checkExpiry: true,
      sharedId
    });
    if (!finalValidated.ok) throw directTransferError("stale", "JN.Transfer.Stale");
    const finalOffer = finalValidated.offer;
    const existing = this.#existingOfferResult(
      state, finalOffer, descriptor, senderId, now, sharedId);
    if (existing) return existing;
    const handle = directOfferHandle(senderId, finalOffer.id);
    if (!handle) throw directTransferError("stale", "JN.Transfer.Stale");
    if (Object.hasOwn(scan.decisions, handle)) {
      // A deleted, previously decided operation identity is never reopened as a new offer.
      throw directTransferError("stale", "JN.Transfer.Stale");
    }
    if (!this.#recipientEligible(finalOffer.recipientId)) {
      throw directTransferError("noDestination", "JN.Transfer.NoRecipients");
    }

    // Cap checks use fresh other-sender snapshots plus this sender's final fresh outbox.
    const counts = { total: 0, bySender: {} };
    const addCount = countedSender => {
      counts.total += 1;
      counts.bySender[countedSender] = (counts.bySender[countedSender] ?? 0) + 1;
    };
    for (const item of scan.offers) {
      if (item.senderId === senderId) continue;
      if (directDecisionFor(scan.decisions, item.senderId, item.offerId)) continue;
      addCount(item.senderId);
    }
    for (const [offerId, raw] of Object.entries(state.offers)) {
      if (!validDirectTransferId(offerId)) continue;
      if (!isRecordValue(raw) || raw.senderId !== senderId
          || raw.recipientId !== finalOffer.recipientId) continue;
      if (directDecisionFor(scan.decisions, senderId, offerId)) continue;
      const checked = this.#validateOffer(raw, descriptor, {
        senderId,
        recipientId: finalOffer.recipientId,
        offerId,
        now,
        checkExpiry: true,
        sharedId
      });
      if (!checked.ok || checked.expired) continue;
      addCount(senderId);
    }
    if (counts.total >= MAX_PENDING_TRANSFERS) {
      throw directTransferError("inboxFull", "JN.Transfer.InboxFull",
        { max: MAX_PENDING_TRANSFERS });
    }
    if ((counts.bySender[senderId] ?? 0) >= MAX_PENDING_PER_SENDER) {
      throw directTransferError("senderInboxFull", "JN.Transfer.SenderInboxFull",
        { max: MAX_PENDING_PER_SENDER });
    }

    const pruneIds = expiredOwnOfferIds({
      actorId: senderId,
      offers: state.offers,
      now,
      sharedId,
      workspacePageId: descriptor.workspacePageId
    });
    const prefix = `flags.${MODULE_ID}.${DIRECT_OUTBOX_TRANSFERS_FLAG}`;
    const changes = {
      [`${prefix}.version`]: DIRECT_TRANSFER_VERSION,
      [`${prefix}.offers.${finalOffer.id}`]: finalOffer
    };
    for (const id of pruneIds) changes[`${prefix}.offers.-=${id}`] = null;
    let writeError = null;
    try {
      const updated = await livePage.update(changes);
      if (updated === null || updated === false) {
        throw directTransferError("stale", "JN.Transfer.Stale");
      }
    } catch (error) {
      writeError = error;
    }
    const after = await this.freshOutboxState(senderId, outboxId);
    if (!after) throw writeError ?? directTransferError("stale", "JN.Transfer.Stale");
    const stored = Object.hasOwn(after.state.offers, finalOffer.id)
      ? this.#validateOffer(after.state.offers[finalOffer.id], after.descriptor, {
        senderId,
        recipientId: finalOffer.recipientId,
        offerId: finalOffer.id,
        checkExpiry: false,
        sharedId
      })
      : null;
    const leftoverPrune = pruneIds.some(id => Object.hasOwn(after.state.offers, id));
    if (!stored?.ok || stored.fingerprint !== finalValidated.fingerprint
        || !sameDirectOfferBinding({ offer: stored.offer }, { offer: finalOffer })
        || leftoverPrune) {
      throw writeError ?? directTransferError("stale", "JN.Transfer.Stale");
    }
    return { existing: false, ...stored };
  }

  /**
   * One scan of the provisioning registry and private-page metadata for an all-sender inbox
   * pass. Per-sender outboxes reuse both indexes instead of rescanning every user/page pair.
   */
  #allOutboxLookup() {
    const container = this.#store.container?.();
    if (!container) return () => null;
    const scan = scanProvisionRegistry(container);
    if (!scan.ok) return () => null;
    const pagesByOwner = new Map();
    const duplicateOwners = new Set();
    try {
      for (const page of this.#store.pages()) {
        const owner = this.#store.flags(page)?.ownerUserId;
        if (typeof owner !== "string" || !owner) continue;
        if (pagesByOwner.has(owner)) duplicateOwners.add(owner);
        else pagesByOwner.set(owner, page);
      }
    } catch { return () => null; }
    const cache = new Map();
    return senderId => {
      if (cache.has(senderId)) return cache.get(senderId);
      let result = null;
      if (!duplicateOwners.has(senderId)) {
        try {
          const senderUser = globalThis.game?.users?.get?.(senderId);
          const descriptor = senderUser?.isGM ? null : this.#store.trustedOutbox(senderId, { scan });
          const page = pagesByOwner.get(senderId);
          if (descriptor && page
              && !this.#store.assignmentProblem(page, senderId)
              && activeProvisionedWorkspacePage(page, senderId, descriptor)) {
            result = descriptor;
          }
        } catch { result = null; }
      }
      cache.set(senderId, result);
      return result;
    };
  }

  #iterateOffers({
    senderIds, expectedRecipient = null, now = Date.now(),
    decisionsFor = null, skipDecided = true, onOffer, outboxFor = null
  }) {
    const sharedId = this.#sharedId();
    for (const senderId of senderIds) {
      if (expectedRecipient !== null && senderId === expectedRecipient) continue;
      try {
        const senderOutbox = outboxFor ? outboxFor(senderId) : this.outbox(senderId);
        if (!senderOutbox) continue;
        const state = readDirectOutbox(senderOutbox.page);
        if (!state.ok || !state.offersRecord) continue;
        const stopped = forEachValidDirectOffer({
          senderId,
          offers: state.offers,
          expectedRecipient,
          now,
          sharedId,
          workspacePageId: senderOutbox.workspacePageId,
          shouldSkip: skipDecided && decisionsFor
            ? ({ raw, senderId: offerSenderId, offerId, handle }) =>
              !!directDecisionFor(decisionsFor(raw, offerSenderId, offerId, handle),
                offerSenderId, offerId)
            : null,
          onOffer
        });
        if (stopped === false) return;
      } catch { /* Isolate one malformed sender/outbox. */ }
    }
  }

  /**
   * One fresh scan builds the live receipt index for retention. Each sender offer is validated
   * and hashed at most once per save, instead of once per retained receipt.
   */
  async liveReceiptSet(recipientId, now = Date.now()) {
    const live = new Set();
    if (typeof recipientId !== "string" || !recipientId) {
      return { live, incomplete: false };
    }
    try {
      const scan = await this.#scanFreshOffers(recipientId, now);
      for (const item of scan.offers) live.add(item.fingerprint);
      if (scan.decisionsPresent) {
        for (const [key, raw] of Object.entries(scan.decisions ?? {})) {
          const decision = validDirectDecisionRecord(raw, key);
          if (decision && !directTimestampExpired(decision.at, now)) {
            live.add(decision.fingerprint);
          }
        }
      }
      return { live, incomplete: scan.incomplete || !scan.decisionsPresent };
    } catch {
      return { live, incomplete: true };
    }
  }

  /**
   * Payload-free inbox for the authenticated current viewer only. Malformed records are isolated;
   * senders are derived from the trusted parent binding; summaries are recomputed from payloads.
   * Items are the next UI contract; note bodies/cards/attachments never leave this method.
   */
  inbox(viewerId = game.user?.id, { now = Date.now() } = {}) {
    if (typeof viewerId !== "string" || viewerId !== game.user?.id) return [];
    const viewerOutbox = this.outbox(viewerId);
    if (!viewerOutbox) return [];
    const viewerState = readDirectOutbox(viewerOutbox.page);
    const decisions = viewerState.ok && viewerState.decisionsRecord
      ? viewerState.decisions : null;
    const items = [];
    this.#iterateOffers({
      senderIds: uniqueUserIds(allGameUsers()),
      expectedRecipient: viewerId,
      now,
      outboxFor: this.#allOutboxLookup(),
      decisionsFor: () => decisions,
      onOffer: ({ senderId, offerId, handle, offer, summary, fingerprint }) => {
        items.push({
          id: handle,
          senderId,
          fromUserId: senderId,
          fromName: game.users?.get?.(senderId)?.name ?? t("JN.Common.Unknown"),
          operationId: offerId,
          fingerprint,
          count: summary.count,
          titles: [...summary.titles],
          droppedLinks: summary.droppedLinks,
          droppedWaypoints: summary.droppedWaypoints,
          createdAt: offer.createdAt
        });
      }
    });
    return items.sort((left, right) =>
      (left.createdAt - right.createdAt) || String(left.id).localeCompare(String(right.id)));
  }

  /**
   * Payload-free outgoing view for the sender's own trusted outbox. Terminal decisions live on
   * each recipient's outbox as narrow acknowledgements, so this never reads a recipient workspace.
   */
  outstandingOffers(userId = game.user?.id, { now = Date.now() } = {}) {
    if (typeof userId !== "string" || userId !== game.user?.id) return [];
    if (!this.outbox(userId)) return [];
    const decisionCache = new Map();
    const decisionsFor = offer => {
      const recipientId = offer?.recipientId;
      if (typeof recipientId !== "string" || !recipientId) return null;
      if (!decisionCache.has(recipientId)) {
        let decisions = null;
        try {
          const recipientOutbox = this.#store.trustedOutbox(recipientId);
          if (recipientOutbox) {
            const state = readDirectOutbox(recipientOutbox.page);
            if (state.ok && state.decisionsRecord) decisions = state.decisions;
          }
        } catch { /* Missing recipient outbox means no known decision. */ }
        decisionCache.set(recipientId, decisions);
      }
      return decisionCache.get(recipientId);
    };
    const items = [];
    this.#iterateOffers({
      senderIds: [userId],
      expectedRecipient: null,
      now,
      decisionsFor,
      onOffer: ({ senderId, offerId, handle, offer, summary, fingerprint }) => {
        items.push({
          id: handle,
          senderId,
          fromUserId: senderId,
          toUserId: offer.recipientId,
          toName: game.users?.get?.(offer.recipientId)?.name ?? t("JN.Common.Unknown"),
          operationId: offerId,
          fingerprint,
          count: summary.count,
          titles: [...summary.titles],
          droppedLinks: summary.droppedLinks,
          droppedWaypoints: summary.droppedWaypoints,
          createdAt: offer.createdAt
        });
      }
    });
    return items.sort((left, right) =>
      (left.createdAt - right.createdAt) || String(left.id).localeCompare(String(right.id)));
  }

  /** Payload-free pending counts used to enforce the historical recipient/sender inbox caps. */
  pendingOfferCounts(recipientId, { now = Date.now() } = {}) {
    const counts = { total: 0, bySender: {} };
    if (typeof recipientId !== "string" || !recipientId) return counts;
    let recipientDecisions = null;
    try {
      const recipientOutbox = this.#store.trustedOutbox(recipientId);
      if (recipientOutbox) {
        const state = readDirectOutbox(recipientOutbox.page);
        if (state.ok && state.decisionsRecord) recipientDecisions = state.decisions;
      }
    } catch { /* Damaged decision storage only means counts cannot discount it. */ }
    this.#iterateOffers({
      senderIds: uniqueUserIds(allGameUsers()),
      expectedRecipient: recipientId,
      now,
      outboxFor: this.#allOutboxLookup(),
      decisionsFor: () => recipientDecisions,
      onOffer: ({ senderId }) => {
        counts.total += 1;
        counts.bySender[senderId] = (counts.bySender[senderId] ?? 0) + 1;
      }
    });
    return counts;
  }

  async resolveOfferForDecision(transferId, expectedFingerprint, actorId, { now = Date.now() } = {}) {
    if (!actorId || actorId !== game.user?.id) {
      throw directTransferError("forbidden", "JN.Transfer.NotYours");
    }
    const parsed = parseDirectOfferHandle(transferId);
    if (!parsed) throw directTransferError("stale", "JN.Transfer.Stale");
    const { senderId, offerId } = parsed;
    if (senderId === actorId) throw directTransferError("stale", "JN.Transfer.Stale");
    const actorOutbox = this.outbox(actorId);
    if (!actorOutbox) throw directTransferError("noWorkspace", "JN.Transfer.NoPrivateSpace");
    const senderOutbox = this.outbox(senderId);
    if (!senderOutbox) throw directTransferError("stale", "JN.Transfer.Stale");
    const freshSenderPage = await this.freshOutboxPage(senderOutbox, senderId);
    if (!freshSenderPage) throw directTransferError("stale", "JN.Transfer.Stale");
    const senderState = readDirectOutbox(freshSenderPage);
    if (!senderState.ok || !senderState.offersRecord
        || !Object.hasOwn(senderState.offers, offerId)) {
      throw directTransferError("stale", "JN.Transfer.Stale");
    }
    const validated = this.#validateOffer(senderState.offers[offerId], senderOutbox, {
      senderId,
      recipientId: actorId,
      offerId,
      now,
      checkExpiry: true,
      sharedId: this.#sharedId()
    });
    if (!validated.ok) throw directTransferError("stale", "JN.Transfer.Stale");
    if (typeof expectedFingerprint !== "string"
        || expectedFingerprint !== validated.fingerprint) {
      throw directTransferError("changed", "JN.Transfer.Stale");
    }
    const freshActorPage = await this.freshOutboxPage(actorOutbox, actorId);
    if (!freshActorPage) throw directTransferError("stale", "JN.Transfer.Stale");
    const actorState = readDirectOutbox(freshActorPage);
    if (!actorState.ok || !actorState.decisionsRecord) {
      throw directTransferError("stale", "JN.Transfer.Stale");
    }
    let decision = null;
    if (Object.hasOwn(actorState.decisions, transferId)) {
      decision = validDirectDecisionRecord(actorState.decisions[transferId], transferId);
      if (!decision) throw directTransferError("stale", "JN.Transfer.Stale");
      if (decision.senderId !== senderId || decision.offerId !== offerId) {
        throw directTransferError("stale", "JN.Transfer.Stale");
      }
    }
    return {
      senderId, offerId, handle: transferId, actorId,
      senderOutbox, actorOutbox,
      offer: validated.offer, summary: validated.summary,
      fingerprint: validated.fingerprint, decision
    };
  }

  async writeDecision(
    actorId, senderId, offerId, fingerprint, decision, { now = Date.now() } = {}
  ) {
    if (actorId !== game.user?.id) {
      throw directTransferError("forbidden", "JN.Transfer.NotYours");
    }
    const descriptor = this.outbox(actorId);
    if (!descriptor) throw directTransferError("noWorkspace", "JN.Transfer.NoPrivateSpace");
    const handle = directOfferHandle(senderId, offerId);
    if (!handle) throw directTransferError("stale", "JN.Transfer.Stale");
    const outboxId = descriptor.outboxPageId;
    return this.#queuePageWrite(outboxId, () => this.#withWorkspaceLock(outboxId, async () => {
      const current = await this.boundOutbox(actorId, outboxId);
      if (!current) throw directTransferError("stale", "JN.Transfer.Stale");
      const { state, livePage } = current;
      const record = {
        version: DIRECT_TRANSFER_VERSION, senderId, offerId, fingerprint, decision, at: now
      };
      const clean = validDirectDecisionRecord(record, handle);
      if (!clean) throw directTransferError("stale", "JN.Transfer.Stale");
      const existing0 = this.#existingDecisionResult(
        state, handle, senderId, offerId, fingerprint, decision);
      if (existing0) return existing0;
      const candidates = expiredDecisionCandidates({
        actorId, decisions: state.decisions, now
      });
      const deletionStamps = new Map();
      let finalState = state;
      let finalLivePage = livePage;
      if (candidates.length) {
        const liveCache = new Map();
        const sharedId = this.#sharedId();
        for (const candidate of candidates) {
          const live = await directDecisionStillLive({
            decision: candidate.decision,
            now,
            sharedId,
            cache: liveCache,
            delivery: this
          });
          if (!live) deletionStamps.set(candidate.key, candidate.stamp);
        }
        // Re-read and revalidate the bound live page after the fresh liveness awaits.
        const re = await this.boundOutbox(actorId, outboxId);
        if (!re) throw directTransferError("stale", "JN.Transfer.Stale");
        const existing = this.#existingDecisionResult(
          re.state, handle, senderId, offerId, fingerprint, decision);
        if (existing) return existing;
        finalState = re.state;
        finalLivePage = re.livePage;
      }
      const prefix = `flags.${MODULE_ID}.${DIRECT_OUTBOX_TRANSFERS_FLAG}.decisions`;
      const changes = {
        [`flags.${MODULE_ID}.${DIRECT_OUTBOX_TRANSFERS_FLAG}.version`]: DIRECT_TRANSFER_VERSION,
        [`${prefix}.${handle}`]: clean
      };
      const prunedKeys = [];
      for (const [key, stamp] of deletionStamps) {
        if (!Object.hasOwn(finalState.decisions, key)) continue;
        if (stableStringify(finalState.decisions[key]) !== stamp) continue;
        changes[`${prefix}.-=${key}`] = null;
        prunedKeys.push(key);
      }
      let writeError = null;
      try {
        const updated = await finalLivePage.update(changes);
        if (updated === null || updated === false) {
          throw directTransferError("stale", "JN.Transfer.Stale");
        }
      } catch (error) {
        writeError = error;
      }
      const after = await this.freshOutboxState(actorId, outboxId);
      if (!after) throw writeError ?? directTransferError("stale", "JN.Transfer.Stale");
      const stored = Object.hasOwn(after.state.decisions, handle)
        ? validDirectDecisionRecord(after.state.decisions[handle], handle) : null;
      const leftoverPrune = prunedKeys.some(key =>
        Object.hasOwn(after.state.decisions, key));
      if (!stored || stored.senderId !== senderId || stored.offerId !== offerId
          || stored.fingerprint !== fingerprint || stored.decision !== decision
          || leftoverPrune) {
        throw writeError ?? directTransferError("stale", "JN.Transfer.Stale");
      }
      return { existing: false, decision: stored };
    }));
  }

  /**
   * Recipient-only acceptance. Validates the sender's trusted binding, current offer and displayed
   * fingerprint, imports into the recipient's active workspace with a durable receipt in the same
   * revision-checked update, then records a payload-free acknowledgement on the recipient outbox.
   * A persisted workspace receipt is authoritative if the acknowledgement write was interrupted.
   */
  async accept(transferId, expectedFingerprint, actorId = game.user?.id) {
    if (!actorId || actorId !== game.user?.id) {
      throw directTransferError("forbidden", "JN.Transfer.NotYours");
    }
    return this.withDecisionTurn(actorId, async () => {
      let resolved = await this.resolveOfferForDecision(
        transferId, expectedFingerprint, actorId);
      const workspacePage = await this.freshActiveWorkspace(actorId, resolved.actorOutbox);
      if (!workspacePage) {
        throw directTransferError("noWorkspace", "JN.Transfer.NoPrivateSpace");
      }
      // A competing decision or accept from an independent profile may have landed while the
      // workspace read was pending. Revalidate before importing any notes.
      resolved = await this.resolveOfferForDecision(
        transferId, expectedFingerprint, actorId);
      const summary = resolved.summary;
      const droppedLinks = summary.droppedLinks ?? 0;
      const droppedWaypoints = summary.droppedWaypoints ?? 0;
      const freshReceipt = this.#store.acceptedTransfers(workspacePage)
        .includes(resolved.fingerprint);
      if (resolved.decision) {
        if (resolved.decision.decision === "declined"
            || resolved.decision.fingerprint !== resolved.fingerprint) {
          throw directTransferError("stale", "JN.Transfer.Stale");
        }
        if (!freshReceipt) throw directTransferError("stale", "JN.Transfer.Stale");
        return {
          ...resolved, alreadyAccepted: true, count: summary.count,
          droppedLinks, droppedWaypoints
        };
      }
      let alreadyAccepted = freshReceipt;
      let count = summary.count;
      if (!alreadyAccepted) {
        const imported = await this.#importAccepted(
          workspacePage.id, actorId, resolved.fingerprint, resolved.offer.transfer);
        alreadyAccepted = imported.alreadyAccepted;
        if (!imported.alreadyAccepted) count = imported.count;
      }
      await this.writeDecision(
        actorId, resolved.senderId, resolved.offerId, resolved.fingerprint, "accepted");
      return { ...resolved, alreadyAccepted, count, droppedLinks, droppedWaypoints };
    });
  }

  /** Recipient-only decline. Persists only a narrow payload-free acknowledgement; imports nothing. */
  async decline(transferId, expectedFingerprint, actorId = game.user?.id) {
    if (!actorId || actorId !== game.user?.id) {
      throw directTransferError("forbidden", "JN.Transfer.NotYours");
    }
    return this.withDecisionTurn(actorId, async () => {
      const resolved = await this.resolveOfferForDecision(
        transferId, expectedFingerprint, actorId);
      const summary = resolved.summary;
      const droppedLinks = summary.droppedLinks ?? 0;
      const droppedWaypoints = summary.droppedWaypoints ?? 0;
      const workspacePage = await this.freshActiveWorkspace(actorId, resolved.actorOutbox);
      if (!workspacePage) {
        throw directTransferError("noWorkspace", "JN.Transfer.NoPrivateSpace");
      }
      const freshReceipt = this.#store.acceptedTransfers(workspacePage)
        .includes(resolved.fingerprint);
      if (resolved.decision) {
        if (resolved.decision.fingerprint !== resolved.fingerprint) {
          throw directTransferError("stale", "JN.Transfer.Stale");
        }
        if (resolved.decision.decision === "accepted" || freshReceipt) {
          throw directTransferError("stale", "JN.Transfer.Stale");
        }
        return {
          ...resolved, alreadyDeclined: true, count: summary.count,
          droppedLinks, droppedWaypoints
        };
      }
      if (freshReceipt) {
        // The workspace receipt is authoritative after an interrupted acknowledgement. Repair
        // the missing terminal acknowledgement as accepted, but never let decline succeed.
        await this.writeDecision(
          actorId, resolved.senderId, resolved.offerId, resolved.fingerprint, "accepted");
        throw directTransferError("stale", "JN.Transfer.Stale");
      }
      await this.writeDecision(
        actorId, resolved.senderId, resolved.offerId, resolved.fingerprint, "declined");
      return {
        ...resolved, alreadyDeclined: false, count: summary.count,
        droppedLinks, droppedWaypoints
      };
    });
  }

  /**
   * Owner-scoped direct maintenance: repair a missing accepted acknowledgement from a durable
   * workspace receipt without importing, then physically prune this actor's own valid expired
   * offers and decisions. Never writes another user's page, imports, or changes provisioning.
   */
  async maintain({ now = Date.now() } = {}) {
    return maintainDirectOutbox(this, {
      actorId: game.user?.id,
      now,
      sharedId: this.#sharedId(),
      direct: isDirectWriteMode(),
      users: uniqueUserIds(allGameUsers())
    });
  }
}
