/**
 * Helper rules for direct private transfer maintenance.
 *
 * Maintenance is strictly local-actor scoped: it repairs only a missing accepted acknowledgement
 * on the current user's own outbox from a durable workspace receipt, and physically prunes only
 * that user's own valid expired offers and decisions. Reads of other outboxes are fresh and
 * never followed by writes. Validation reuses the canonical offer/decision rules.
 */

import { stableStringify } from "../../clipboard-model.mjs";
import { MODULE_ID } from "../write-mode.mjs";
import {
  DIRECT_OUTBOX_TRANSFERS_FLAG, directOfferHandle,
  directTimestampExpired, forEachValidDirectOffer, isDirectReceiptId, readDirectOutbox,
  validDirectDecisionRecord, validateDirectOffer, validDirectTransferId
} from "./direct-transfers.mjs";

const OUTBOX_PREFIX = `flags.${MODULE_ID}.${DIRECT_OUTBOX_TRANSFERS_FLAG}`;
/** Small bound on concurrent fresh outbox snapshot reads during one scan. */
export const DIRECT_SCAN_CONCURRENCY = 4;

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function safeMethod(target, method, ...args) {
  try { return target?.[method]?.(...args) ?? null; } catch { return null; }
}

/**
 * Own valid offers on the actor's outbox whose bounded expiry has passed. A still-fresh timestamp
 * cannot be expired, so it skips full validation/hash; candidates past the bound are fully
 * validated before becoming a deletion target.
 */
export function expiredOwnOfferIds({
  actorId, offers, now = Date.now(), sharedId = null, workspacePageId = null
}) {
  const ids = [];
  if (!isRecord(offers)) return ids;
  for (const [offerId, raw] of Object.entries(offers)) {
    if (!validDirectTransferId(offerId)) continue;
    if (!isRecord(raw) || raw.senderId !== actorId) continue;
    if (!directTimestampExpired(raw.createdAt, now)) continue;
    const checked = validateDirectOffer(raw, {
      senderId: actorId,
      offerId,
      now,
      checkExpiry: true,
      sharedId,
      workspacePageId
    });
    if (checked.expired) ids.push(offerId);
  }
  return ids;
}

/** Valid decisions on the actor's outbox whose own timestamp has expired. */
export function expiredDecisionCandidates({ actorId, decisions, now = Date.now() }) {
  const candidates = [];
  if (!isRecord(decisions)) return candidates;
  for (const [key, raw] of Object.entries(decisions)) {
    const decision = validDirectDecisionRecord(raw, key);
    if (!decision || decision.senderId === actorId) continue;
    if (!directTimestampExpired(decision.at, now)) continue;
    candidates.push({ key, decision, stamp: stableStringify(decision) });
  }
  return candidates;
}

/** True while a valid unexpired sender offer still makes the decision reusable. */
export function decisionStillLiveInState({ decision, state, outbox, now, sharedId }) {
  if (!isRecord(state) || !state.ok || !state.offersRecord) return true;
  if (!Object.hasOwn(state.offers, decision.offerId)) return false;
  try {
    const checked = validateDirectOffer(state.offers[decision.offerId], {
      senderId: decision.senderId,
      offerId: decision.offerId,
      now,
      checkExpiry: true,
      sharedId,
      workspacePageId: outbox?.workspacePageId ?? null
    });
    return checked.ok && !checked.expired;
  } catch {
    return true;
  }
}

/** Bounded parallel fresh reads; failures stay isolated and result order matches input order. */
async function readOutboxesBounded(jobs, limit, delivery) {
  const results = new Array(jobs.length);
  let next = 0;
  const width = Math.max(1, Math.min(limit, jobs.length));
  const worker = async () => {
    while (true) {
      const index = next++;
      if (index >= jobs.length) return;
      const job = jobs[index];
      try {
        results[index] = await delivery.freshOutboxPage(job.outbox, job.userId);
      } catch {
        results[index] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  return results;
}

/**
 * Fresh scan of all sender outboxes for valid unexpired offers to one recipient, plus that
 * recipient's decisions. Validated outbox descriptors are read in small bounded parallel batches,
 * each offer payload is validated/hashed at most once per scan, and result ordering follows the
 * requested sender order even when remote reads complete out of order.
 */
export async function scanFreshDirectOffers({
  senderIds, recipientId, now = Date.now(), sharedId = null, delivery,
  concurrency = DIRECT_SCAN_CONCURRENCY
}) {
  const result = {
    offers: [],
    decisions: null,
    decisionsPresent: false,
    recipientUnavailable: false,
    senderUnavailable: false,
    incomplete: false
  };
  if (typeof recipientId !== "string" || !recipientId) {
    result.recipientUnavailable = true;
    result.incomplete = true;
    return result;
  }
  const recipientOutbox = safeMethod(delivery, "trustedOutbox", recipientId);
  if (!recipientOutbox) result.recipientUnavailable = true;
  const senderJobs = [];
  for (const senderId of senderIds ?? []) {
    if (typeof senderId !== "string" || !senderId || senderId === recipientId) continue;
    const outbox = safeMethod(delivery, "outbox", senderId);
    if (!outbox) continue;
    senderJobs.push({ senderId, userId: senderId, outbox });
  }
  const jobs = [];
  if (recipientOutbox) {
    jobs.push({ senderId: recipientId, userId: recipientId, outbox: recipientOutbox });
  }
  jobs.push(...senderJobs);
  const pages = await readOutboxesBounded(jobs, concurrency, delivery);
  let offset = 0;
  if (recipientOutbox) {
    const recipientPage = pages[offset++];
    if (!recipientPage) {
      result.recipientUnavailable = true;
    } else {
      const recipientState = readDirectOutbox(recipientPage);
      if (recipientState.ok && recipientState.decisionsRecord) {
        result.decisions = recipientState.decisions;
        result.decisionsPresent = true;
      } else {
        result.recipientUnavailable = true;
      }
    }
  }
  for (let index = 0; index < senderJobs.length; index++) {
    const { senderId, outbox } = senderJobs[index];
    const page = pages[offset + index];
    if (!page) {
      result.senderUnavailable = true;
      continue;
    }
    const state = readDirectOutbox(page);
    if (!state.ok || !state.offersRecord) continue;
    forEachValidDirectOffer({
      senderId,
      offers: state.offers,
      expectedRecipient: recipientId,
      now,
      sharedId,
      workspacePageId: outbox.workspacePageId,
      onOffer: ({ senderId: offerSenderId, offerId, handle, fingerprint }) => {
        result.offers.push({ senderId: offerSenderId, offerId, handle, fingerprint });
      }
    });
  }
  result.incomplete = result.recipientUnavailable || result.senderUnavailable;
  return result;
}

/**
 * Maps durable direct workspace receipts to missing accepted acknowledgements. Missing/changed
 * offers are left unresolved and conflicting decisions are reported, never overwritten.
 */
export function planAcceptedReceiptRepairs({ receipts, decisions, offers }) {
  const repairs = [];
  const conflicts = [];
  const byFingerprint = new Map();
  for (const item of offers ?? []) {
    const existing = byFingerprint.get(item.fingerprint);
    if (existing && (existing.senderId !== item.senderId || existing.offerId !== item.offerId)) {
      byFingerprint.set(item.fingerprint, { conflict: true });
      continue;
    }
    byFingerprint.set(item.fingerprint, item);
  }
  const seen = new Set();
  for (const receiptId of receipts ?? []) {
    if (!isDirectReceiptId(receiptId) || seen.has(receiptId)) continue;
    seen.add(receiptId);
    const match = byFingerprint.get(receiptId);
    if (!match) continue;
    if (match.conflict) {
      conflicts.push({ receiptId, reason: "ambiguous" });
      continue;
    }
    const handle = directOfferHandle(match.senderId, match.offerId);
    if (!handle) {
      conflicts.push({ receiptId, reason: "handle" });
      continue;
    }
    if (isRecord(decisions) && Object.hasOwn(decisions, handle)) {
      const decision = validDirectDecisionRecord(decisions[handle], handle);
      if (!decision || decision.senderId !== match.senderId || decision.offerId !== match.offerId) {
        conflicts.push({ receiptId, handle, reason: "decision" });
        continue;
      }
      if (decision.fingerprint !== receiptId) {
        conflicts.push({ receiptId, handle, reason: "changed" });
        continue;
      }
      if (decision.decision !== "accepted") {
        conflicts.push({ receiptId, handle, reason: "declined" });
        continue;
      }
      continue;
    }
    repairs.push({
      receiptId,
      senderId: match.senderId,
      offerId: match.offerId,
      handle
    });
  }
  return { repairs, conflicts };
}

/** Narrow keyed deletion patch for own outbox pruning; unrelated flags/records stay untouched. */
export function buildDirectOutboxPruneChanges({ offerIds = [], decisionKeys = [] }) {
  const changes = {};
  for (const offerId of offerIds) {
    changes[`${OUTBOX_PREFIX}.offers.-=${offerId}`] = null;
  }
  for (const key of decisionKeys) {
    changes[`${OUTBOX_PREFIX}.decisions.-=${key}`] = null;
  }
  return changes;
}

/**
 * Shared decision liveness check across a batch, using fresh sender outbox snapshots. A sender
 * outbox that exists but cannot be freshly read is kept as live (fail closed) so a retry is not
 * erased while its authority is unavailable.
 */
export async function directDecisionStillLive({
  decision, now, sharedId, cache, delivery
}) {
  let entry = cache.get(decision.senderId);
  if (!entry) {
    entry = (async () => {
      const outbox = safeMethod(delivery, "outbox", decision.senderId);
      if (!outbox) return { live: false };
      const page = await delivery.freshOutboxPage(outbox, decision.senderId);
      if (!page) return { live: true };
      const state = readDirectOutbox(page);
      if (!state.ok || !state.offersRecord) return { live: true };
      return { outbox, state };
    })();
    cache.set(decision.senderId, entry);
  }
  const resolved = await entry;
  if (Object.hasOwn(resolved, "live")) return resolved.live;
  return decisionStillLiveInState({
    decision, state: resolved.state, outbox: resolved.outbox, now, sharedId
  });
}

async function repairMissingAcceptedAcknowledgements({
  actorId, now, sharedId, users, delivery
}) {
  const outcome = { repaired: [], conflicts: [] };
  const initialOutbox = safeMethod(delivery, "outbox", actorId);
  if (!initialOutbox) return outcome;
  let workspace = null;
  try { workspace = await delivery.freshActiveWorkspace(actorId, initialOutbox); }
  catch { workspace = null; }
  if (!workspace) return outcome;
  const receipts = delivery.acceptedTransfers(workspace).filter(isDirectReceiptId);
  if (!receipts.length) return outcome;
  const scan = await scanFreshDirectOffers({
    senderIds: users,
    recipientId: actorId,
    now,
    sharedId,
    delivery
  });
  if (scan.incomplete || !scan.decisionsPresent) return outcome;
  const plan = planAcceptedReceiptRepairs({
    receipts,
    decisions: scan.decisions,
    offers: scan.offers
  });
  outcome.conflicts.push(...plan.conflicts);
  for (const candidate of plan.repairs) {
    let result = null;
    try {
      result = await delivery.withDecisionTurn(actorId, async () => {
        const current = safeMethod(delivery, "outbox", actorId);
        if (!current) return { conflict: "authority" };
        let currentWorkspace = null;
        try { currentWorkspace = await delivery.freshActiveWorkspace(actorId, current); }
        catch { currentWorkspace = null; }
        if (!currentWorkspace
            || !delivery.acceptedTransfers(currentWorkspace).includes(candidate.receiptId)) {
          return { conflict: "workspace" };
        }
        let resolved;
        try {
          resolved = await delivery.resolveOfferForDecision(
            candidate.handle, candidate.receiptId, actorId, { now });
        } catch (error) {
          return { conflict: error?.reason ?? "stale" };
        }
        if (resolved.decision) {
          if (resolved.decision.decision !== "accepted"
              || resolved.decision.fingerprint !== candidate.receiptId
              || resolved.decision.senderId !== candidate.senderId
              || resolved.decision.offerId !== candidate.offerId) {
            return { conflict: "decision" };
          }
          let latest = null;
          try { latest = await delivery.freshActiveWorkspace(actorId, current); }
          catch { latest = null; }
          if (!latest || !delivery.acceptedTransfers(latest).includes(candidate.receiptId)) {
            return { conflict: "workspace" };
          }
          return { already: true };
        }
        if (resolved.senderId !== candidate.senderId
            || resolved.offerId !== candidate.offerId
            || resolved.fingerprint !== candidate.receiptId) {
          return { conflict: "offer" };
        }
        let confirmed = null;
        try { confirmed = await delivery.freshActiveWorkspace(actorId, current); }
        catch { confirmed = null; }
        if (!confirmed || !delivery.acceptedTransfers(confirmed).includes(candidate.receiptId)) {
          return { conflict: "workspace" };
        }
        const written = await delivery.writeDecision(
          actorId, candidate.senderId, candidate.offerId,
          candidate.receiptId, "accepted", { now });
        return written?.existing ? { already: true } : { repaired: true };
      });
    } catch (error) {
      result = { conflict: error?.reason ?? "unavailable" };
    }
    if (result?.repaired) outcome.repaired.push(candidate.handle);
    else if (result?.conflict) {
      outcome.conflicts.push({ handle: candidate.handle, reason: result.conflict });
    }
  }
  return outcome;
}

async function pruneOwnDirectOutbox({
  actorId, now, sharedId, delivery
}) {
  const outcome = { prunedOffers: 0, prunedDecisions: 0 };
  const initial = safeMethod(delivery, "outbox", actorId);
  if (!initial?.outboxPageId) return outcome;
  const outboxId = initial.outboxPageId;
  return delivery.queueOutboxWrite(outboxId, async () => {
    const current = await delivery.boundOutbox(actorId, outboxId);
    if (!current) return outcome;
    const { descriptor, state } = current;

    const offerIds = expiredOwnOfferIds({
      actorId,
      offers: state.offers,
      now,
      sharedId,
      workspacePageId: descriptor.workspacePageId
    });
    const candidates = expiredDecisionCandidates({
      actorId, decisions: state.decisions, now
    });
    if (!offerIds.length && !candidates.length) return outcome;

    const checked = new Map();
    if (candidates.length) {
      const cache = new Map();
      for (const candidate of candidates) {
        const live = await directDecisionStillLive({
          decision: candidate.decision,
          now,
          sharedId,
          cache,
          delivery
        });
        if (!live) checked.set(candidate.key, candidate.stamp);
      }
    }

    // Re-read and revalidate after every await before the single narrow keyed write.
    const final = await delivery.boundOutbox(actorId, outboxId);
    if (!final) return outcome;
    const { descriptor: finalDescriptor, state: finalState, livePage } = final;

    const finalOffers = expiredOwnOfferIds({
      actorId,
      offers: finalState.offers,
      now,
      sharedId,
      workspacePageId: finalDescriptor.workspacePageId
    });
    const finalDecisions = [];
    for (const [key, stamp] of checked) {
      if (!Object.hasOwn(finalState.decisions, key)) continue;
      if (stableStringify(finalState.decisions[key]) !== stamp) continue;
      finalDecisions.push(key);
    }
    if (!finalOffers.length && !finalDecisions.length) return outcome;

    const changes = buildDirectOutboxPruneChanges({
      offerIds: finalOffers,
      decisionKeys: finalDecisions
    });
    let writeError = null;
    try {
      const updated = await livePage.update(changes);
      if (updated === null || updated === false) {
        throw new Error("Journalinator: direct outbox prune was not applied");
      }
    } catch (error) {
      writeError = error;
    }
    const after = await delivery.freshOutboxState(actorId, outboxId);
    if (!after) {
      throw writeError ?? new Error("Journalinator: direct outbox prune verification failed");
    }
    const leftover = finalOffers.some(id => Object.hasOwn(after.state.offers, id))
      || finalDecisions.some(key => Object.hasOwn(after.state.decisions, key));
    if (leftover) {
      throw writeError ?? new Error("Journalinator: direct outbox prune verification failed");
    }
    outcome.prunedOffers = finalOffers.length;
    outcome.prunedDecisions = finalDecisions.length;
    return outcome;
  });
}

/**
 * One owner maintenance pass: local actor only, no GM requirement, no imports, no regrants.
 */
export async function maintainDirectOutbox(delivery, {
  actorId, now = Date.now(), sharedId = null, direct = false, users = []
}) {
  const outcome = {
    skipped: false,
    repaired: [],
    conflicts: [],
    prunedOffers: 0,
    prunedDecisions: 0
  };
  if (!direct || typeof actorId !== "string" || !actorId) {
    outcome.skipped = true;
    return outcome;
  }
  const repair = await repairMissingAcceptedAcknowledgements({
    actorId, now, sharedId, users, delivery
  });
  outcome.repaired.push(...repair.repaired);
  outcome.conflicts.push(...repair.conflicts);
  const pruned = await pruneOwnDirectOutbox({
    actorId, now, sharedId, delivery
  });
  outcome.prunedOffers = pruned.prunedOffers;
  outcome.prunedDecisions = pruned.prunedDecisions;
  return outcome;
}
