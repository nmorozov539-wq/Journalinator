/**
 * Narrow direct-mode pins and anchors.
 *
 * This module owns only the keyed layout writes for pins/anchors. It never replaces a whole
 * `anchors`, `pins` or `pinLinks` map and never snapshots/rolls back shared state: two clients
 * changing different anchors or different pins merge because they name different keys, and a
 * same-key write is last-write-wins (Foundry has no compare-and-set).
 *
 * Anchor-to-board conversion and cross-document merges use durable operation plans.
 * Ordinary direct pin/anchor writes are reversible through history.
 *
 * Every handler returns an explicit outcome:
 *   { type: "pinWrite", ok, status: "applied"|"partial"|"rejected", applied, failed, reason }
 * `applied`/`failed` are dotted layout paths. A normal keyed update is one Foundry document
 * update, so the ordinary outcomes are `applied` and `rejected`; `partial` is reported only when
 * a failed update can be observed to have landed some of its requested keys, never by writing a
 * rollback.
 */

import { collectAnchorRefs,
  validAnchorId } from "../anchors.mjs";
import { normalizePinLink, pinRef, resolvePin, validPinPosition } from "../board-pins.mjs";
import { placeNewMember, resolvePlacement } from "../visual-boards.mjs";
import { cardAnchor, freshAnchorId } from "../board/link-endpoints.mjs";
import { readLinks } from "../board/link-store.mjs";
import { planAddLink, planDeleteLink, planPatchLink } from "../board/link-write.mjs";
import { linkProjections } from "../board/link-anchors.mjs";
import {
  endpointPinRef, pinAddress, planPinMerge, readBoardPin, routePinRef
} from "../board/pin-merge.mjs";
import { validatedCreationAppearance } from "../appearance/creation-defaults.mjs";
import { MAX_CARD_ANCHORS } from "../presentation.mjs";
import { allocatePathIds, planPinPath } from "../board/pin-path.mjs";
import {
  MODULE_ID, allSharedNoteList, cardBox, deepClone, fireThreadCreated, isLiveSharedNotePage, layoutPage,
  pinRefNoteIds, pinsEnabled, sharedWorldWritable, unlockedOrReject
} from "./core.mjs";
import { directFailureReason } from "./direct-persistence.mjs";
import { commitDirectWrite } from "./direct-persistence.mjs";
import { commitGuardedObjectWrite, objectRejected } from "./direct-objects.mjs";
import { sameGuardValue, verifyBoardReservation } from "./direct-board-guard.mjs";
import { commitGuardedMembership } from "./direct-membership.mjs";
import { historyChangesFromUpdate } from "./direct-history-changes.mjs";
import { planPinDeletionBatch, planPinNormalization } from "./handlers/pins.mjs";

const MAX_PINS = 2000;
const MAX_PIN_LINKS = 4000;
const PIN_LINK_UPDATE_FIELDS = new Set([
  "color", "secondaryColor", "material", "thickness", "slack", "pattern", "ends"
]);
const ANCHORS_SUFFIX = "anchors";
const PIN_OPERATIONS = "directPinOperations";

function appliedOutcome(applied, extra = {}) {
  return {
    type: "pinWrite", ok: true, status: "applied",
    applied: [...applied], failed: [], reason: null, ...extra
  };
}

function rejectedOutcome(reason, { applied = [], failed = [], ...extra } = {}) {
  return {
    type: "pinWrite", ok: false, status: "rejected",
    applied: [...applied], failed: [...failed], reason, ...extra
  };
}

function partialOutcome(reason, applied, failed, extra = {}) {
  return {
    type: "pinWrite", ok: false, status: "partial",
    applied: [...applied], failed: [...failed], reason, ...extra
  };
}

/**
 * Reads a dotted path that ends in either a normal key or a Foundry `-=key` deletion marker.
 * Returns whether the parent exists and whether the named key is still present.
 */
function pathState(root, path) {
  const parts = path.split(".");
  const last = parts.pop();
  let node = root;
  for (const part of parts) {
    if (!node || typeof node !== "object" || !Object.hasOwn(node, part)) {
      return { parent: null, key: null, present: false, value: undefined };
    }
    node = node[part];
  }
  if (!node || typeof node !== "object") {
    return { parent: null, key: null, present: false, value: undefined };
  }
  const key = last.startsWith("-=") ? last.slice(2) : last;
  return { parent: node, key, present: Object.hasOwn(node, key), value: node[key] };
}

function sameValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function pinOperationKey(userId, operationId) {
  return validAnchorId(userId) && validAnchorId(operationId)
    ? `${userId}_${operationId}` : null;
}

function pinOperation(layout, userId, operationId) {
  const key = pinOperationKey(userId, operationId);
  return key ? layout.flags?.[MODULE_ID]?.[PIN_OPERATIONS]?.[key] ?? null : null;
}

async function savePinOperation(layout, userId, operationId, record) {
  const key = pinOperationKey(userId, operationId);
  if (!key) return false;
  const changes = { [`flags.${MODULE_ID}.${PIN_OPERATIONS}.${key}`]: record };
  const records = layout.flags?.[MODULE_ID]?.[PIN_OPERATIONS] ?? {};
  const old = Object.entries(records).filter(([id, value]) => id !== key && value?.status === "applied")
    .sort((a, b) => (a[1]?.at ?? 0) - (b[1]?.at ?? 0));
  for (const [id] of old.slice(0, Math.max(0, old.length - 99))) {
    changes[`flags.${MODULE_ID}.${PIN_OPERATIONS}.-=${id}`] = null;
  }
  try {
    const result = await layout.update(changes);
    return result !== null && result !== false;
  } catch {
    return sameValue(pinOperation(layout, userId, operationId), record);
  }
}

function mergeLinkActions(plan) {
  const actions = [];
  for (const [ownerId, state] of plan.links) {
    const before = new Map(state.before.map(link => [link.id, link]));
    const after = new Map(state.after.map(link => [link.id, link]));
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      if (sameValue(before.get(id), after.get(id))) continue;
      actions.push({ ownerId, id, before: deepClone(before.get(id) ?? null),
        after: deepClone(after.get(id) ?? null) });
    }
  }
  // Create or retarget destination edges before removing their old owner. A partial write then
  // leaves an extra edge rather than losing the only copy of a thread.
  actions.sort((a, b) => Number(a.after === null) - Number(b.after === null));
  return actions;
}

function mergePinPlan(plan, layout, shared) {
  const from = plan.from;
  const pinLinks = [...plan.pinLinks].map(([id, state]) => ({
    id, before: deepClone(state.before), after: deepClone(state.after)
  }));
  const source = from.pinId
    ? { kind: "pin", id: from.pinId, before: deepClone(from.value) }
    : { kind: "anchor", noteId: from.noteId, id: from.anchorId,
        before: deepClone(from.value) };
  return { source, links: mergeLinkActions(plan), pinLinks, owners: plan.owners };
}

function mergeHistoryChanges(shared, layout, plan) {
  const changes = [];
  const add = (target, noteId, path, before, after) => {
    if (!sameValue(before, after)) changes.push({ target, noteId, path,
      before: deepClone(before), after: deepClone(after) });
  };
  for (const action of plan.links) {
    const base = `linkMap.${action.id}`;
    if (action.before === null || action.after === null) {
      add("note", action.ownerId, base, action.before ?? undefined, action.after ?? undefined);
      if (action.after === null) add("note", action.ownerId,
        `linkTombstones.${action.id}`, undefined,
        shared.pages.get(action.ownerId)?.system?.linkTombstones?.[action.id]);
    } else for (const key of new Set([...Object.keys(action.before), ...Object.keys(action.after)])) {
      add("note", action.ownerId, `${base}.${key}`, action.before[key], action.after[key]);
    }
  }
  for (const action of plan.pinLinks) {
    const base = `pinLinks.${action.id}`;
    if (action.after === null) add("layout", null, base, action.before, undefined);
    else for (const key of new Set([...Object.keys(action.before), ...Object.keys(action.after)])) {
      add("layout", null, `${base}.${key}`, action.before[key], action.after[key]);
    }
  }
  const source = plan.source;
  if (source.kind === "pin") add("layout", null, `pins.${source.id}`, source.before, undefined);
  else if (source.kind === "anchor") add("layout", null,
    `cards.${source.noteId}.anchors.${source.id}`, source.before, undefined);
  return changes;
}

async function applyMergeLink(shared, action, senderUserId, at) {
  const page = shared.pages.get(action.ownerId);
  if (!page || !unlockedOrReject(action.ownerId, senderUserId)) return "lockedNote";
  const current = readLinks(page).find(link => link.id === action.id) ?? null;
  if (sameValue(current, action.after)) {
    if (action.after === null) {
      const tombstone = page.system.linkTombstones?.[action.id];
      if (tombstone?.reason !== "pin-merge" || tombstone?.by !== senderUserId) {
        return "linkConflict";
      }
    }
    return null;
  }
  if (!sameValue(current, action.before)) return "linkConflict";
  let planned;
  if (action.after === null) {
    planned = planDeleteLink(page, action.id,
      { at, by: senderUserId, reason: "pin-merge" }, { at, by: senderUserId });
  } else if (action.before === null) {
    planned = planAddLink(page, action.after, { at, by: senderUserId });
  } else {
    const fields = {};
    for (const key of new Set([...Object.keys(action.before), ...Object.keys(action.after)])) {
      if (!sameValue(action.before[key], action.after[key])) fields[key] = action.after[key];
    }
    planned = planPatchLink(page, action.id, fields, { at, by: senderUserId });
  }
  if (!planned.ok) return planned.reason;
  try {
    const result = await page.update(planned.changes);
    return result === null || result === false ? "partialWrite" : null;
  } catch { return "partialWrite"; }
}

async function applyMergePinLink(layout, action) {
  const current = layout.system.pinLinks?.[action.id] ?? null;
  if (sameValue(current, action.after)) return null;
  if (!sameValue(current, action.before)) return "pinLinkConflict";
  const changes = {};
  if (action.after === null) changes[`system.pinLinks.-=${action.id}`] = null;
  else for (const key of new Set([...Object.keys(action.before), ...Object.keys(action.after)])) {
    if (sameValue(action.before[key], action.after[key])) continue;
    changes[action.after[key] === undefined
      ? `system.pinLinks.${action.id}.-=${key}`
      : `system.pinLinks.${action.id}.${key}`] = action.after[key] ?? null;
  }
  return (await writeLayout(layout, changes)).ok ? null : "partialWrite";
}

async function applyMergeSource(shared, layout, source, senderUserId) {
  const ref = source.kind === "pin" ? `p:${source.id}` : `n:${source.noteId}:${source.id}`;
  if (pinReferencedByNoteLink(shared, ref)
      || Object.values(layout.system.pinLinks ?? {}).some(link =>
        link?.source === ref || link?.target === ref)) return "sourceConflict";
  const path = source.kind === "pin" ? `system.pins.-=${source.id}`
    : `system.cards.${source.noteId}.anchors.-=${source.id}`;
  const current = source.kind === "pin" ? layout.system.pins?.[source.id]
    : layout.system.cards?.[source.noteId]?.anchors?.[source.id];
  if (current === undefined) return null;
  if (!sameValue(current, source.before)) return "sourceConflict";
  return (await writeLayout(layout, { [path]: null })).ok ? null : "partialWrite";
}

function mergePlanFromLocal(shared, layoutSystem, live, action, senderUserId) {
  if (!resolvePin(action.source, layoutSystem, boxesForSystem(live, layoutSystem))
      || !resolvePin(action.target, layoutSystem, boxesForSystem(live, layoutSystem))) {
    return { ok: false, reason: "invalidPinEndpoint" };
  }
  const notes = new Map(allSharedNoteList(shared).map(page => [page.id, readLinks(page)]));
  const plan = planPinMerge({ layout: layoutSystem, live, notes,
    source: action.source, target: action.target });
  if (!plan || !unlockedOrReject(plan.owners, senderUserId)) {
    return { ok: false, reason: "lockedNote" };
  }
  const compact = mergePinPlan(plan, layoutSystem, shared);
  if (compact.links.length > 500 || compact.pinLinks.length > 500) {
    return { ok: false, reason: "graphLimit" };
  }
  return { ok: true, plan, compact, owners: plan.owners };
}

async function leasedWriteAllowed(shared, layout, lease) {
  const verified = await verifyBoardReservation(shared, layout, lease);
  return verified.ok === true;
}

async function executePreparedMerge(shared, layout, receipt, senderUserId, leaseGuard = null) {
  const operationId = receipt.operationId;
  if (!unlockedOrReject(receipt.plan.owners, senderUserId)) return rejectedOutcome("lockedNote");
  const leaseLost = () => rejectedOutcome("leaseLost", { operationId, partial: true });
  if (leaseGuard && !(await leaseGuard())) return leaseLost();
  for (const link of receipt.plan.links) {
    const reason = await applyMergeLink(shared, link, senderUserId, receipt.at);
    if (reason) return rejectedOutcome(reason, { operationId, partial: true });
  }
  if (receipt.plan.links.length && leaseGuard && !(await leaseGuard())) return leaseLost();
  for (const link of receipt.plan.pinLinks) {
    const reason = await applyMergePinLink(layout, link);
    if (reason) return rejectedOutcome(reason, { operationId, partial: true });
  }
  if (receipt.plan.pinLinks.length && leaseGuard && !(await leaseGuard())) return leaseLost();
  const sourceReason = await applyMergeSource(shared, layout, receipt.plan.source, senderUserId);
  if (sourceReason) return rejectedOutcome(sourceReason, { operationId, partial: true });
  if (leaseGuard && !(await leaseGuard())) return leaseLost();
  receipt.status = "applied";
  if (!await savePinOperation(layout, senderUserId, operationId, receipt)) {
    return rejectedOutcome("receiptWriteFailed", { operationId, partial: true });
  }
  return appliedOutcome([], { operationId, merged: true,
    historyChanges: mergeHistoryChanges(shared, layout, receipt.plan) });
}

async function runDirectMergePins(shared, layout, live, action, senderUserId, leaseGuard = null) {
  const operationId = action.undoId;
  if (!pinOperationKey(senderUserId, operationId)) return rejectedOutcome("invalidOperationId");
  let receipt = pinOperation(layout, senderUserId, operationId);
  if (receipt?.kind !== undefined
      && (receipt.kind !== "merge" || receipt.source !== action.source
        || receipt.target !== action.target)) return rejectedOutcome("operationConflict");
  if (receipt?.status === "applied") return appliedOutcome([], { replayed: true, operationId,
    historyChanges: mergeHistoryChanges(shared, layout, receipt.plan) });
  if (!receipt) {
    const built = mergePlanFromLocal(shared, layout.system ?? {}, live, action, senderUserId);
    if (!built.ok) return rejectedOutcome(built.reason);
    receipt = { kind: "merge", status: "pending", operationId, source: action.source,
      target: action.target, userId: senderUserId, at: Date.now(), plan: built.compact };
    if (!await savePinOperation(layout, senderUserId, operationId, receipt)) {
      return rejectedOutcome("receiptWriteFailed");
    }
  } else {
    receipt = { ...receipt, operationId };
  }
  return executePreparedMerge(shared, layout, receipt, senderUserId, leaseGuard);
}

export async function handleDirectMergePins(shared, layout, live, action, senderUserId) {
  const operationId = action.undoId;
  if (!pinOperationKey(senderUserId, operationId)) return rejectedOutcome("invalidOperationId");
  const localReceipt = pinOperation(layout, senderUserId, operationId);
  if (localReceipt?.kind !== undefined
      && (localReceipt.kind !== "merge" || localReceipt.source !== action.source
        || localReceipt.target !== action.target)) return rejectedOutcome("operationConflict");
  if (localReceipt?.status === "applied") {
    return appliedOutcome([], { replayed: true, operationId,
      historyChanges: mergeHistoryChanges(shared, layout, localReceipt.plan) });
  }
  let localPlan = null;
  let localReceiptCandidate = null;
  if (localReceipt) {
    localReceiptCandidate = { ...localReceipt, operationId };
  } else {
    localPlan = mergePlanFromLocal(shared, layout.system ?? {}, live, action, senderUserId);
    if (!localPlan.ok) return rejectedOutcome(localPlan.reason);
    localReceiptCandidate = { kind: "merge", status: "pending", operationId,
      source: action.source, target: action.target, userId: senderUserId, at: Date.now(),
      plan: localPlan.compact };
  }
  const members = endpointMembers([action.source, action.target]);
  if (!members.length) return rejectedOutcome("invalidPinEndpoint");
  const result = await commitGuardedObjectWrite({
    shared, layout, actorId: senderUserId, members,
    lockNoteIds: localReceiptCandidate.plan.owners,
    validate: async ({ freshSystem, freshFlags }) => {
      const freshReceipt = pinOperation({ flags: freshFlags ?? {} }, senderUserId, operationId);
      if (localReceipt) {
        if (!sameValue(freshReceipt, localReceipt)) return { ok: false, reason: "stale" };
        const freshPlan = localReceipt.plan;
        const currentSource = freshPlan.source.kind === "pin"
          ? plainMap(freshSystem, "pins")[freshPlan.source.id]
          : freshPlan.source.noteId
            ? plainMap(plainMap(freshSystem, "cards")[freshPlan.source.noteId], "anchors")
              [freshPlan.source.id]
            : undefined;
        if (currentSource !== undefined
            && !sameValue(currentSource, freshPlan.source.before)) {
          return { ok: false, reason: "sourceConflict" };
        }
        if (!readBoardPin(localReceipt.target, freshSystem ?? {}, live)) {
          return { ok: false, reason: "invalidPinEndpoint" };
        }
        return { ok: true, plan: { receipt: localReceiptCandidate } };
      }
      const fresh = mergePlanFromLocal(
        shared, freshSystem ?? {}, live, action, senderUserId
      );
      if (!fresh.ok) return fresh;
      if (!sameGuardValue(fresh.compact, localPlan.compact)
          || !sameGuardValue(fresh.owners, localPlan.owners)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, plan: { built: fresh, receipt: localReceiptCandidate } };
    },
    apply: async ({ lease, plan }) => {
      const receipt = plan.receipt;
      const leaseGuard = () => leasedWriteAllowed(shared, layout, lease);
      if (!localReceipt) {
        if (!await savePinOperation(layout, senderUserId, operationId, receipt)) {
          return {
            ok: false, reason: "receiptWriteFailed",
            details: rejectedOutcome("receiptWriteFailed")
          };
        }
      }
      const outcome = await executePreparedMerge(
        shared, layout, receipt, senderUserId, leaseGuard
      );
      if (!outcome.ok) {
        return { ok: false, reason: outcome.reason ?? "rejected", details: outcome };
      }
      return { ok: true, claimReleased: false, result: outcome };
    }
  });
  if (result.ok) return result.result ?? appliedOutcome([], { operationId, merged: true });
  if (result.details && typeof result.details === "object") return result.details;
  return rejectedOutcome(result.reason ?? "rejected");
}

function freshConvertedPinId(pins) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const id = foundry.utils.randomID();
    if (validAnchorId(id) && !Object.hasOwn(pins ?? {}, id)) return id;
  }
  return null;
}

function convertTargetPathValue(system, receipt) {
  const parts = receipt.path.split(".");
  const targetId = parts.at(-1);
  const current = receipt.target.startsWith("p:")
    ? plainMap(system, "pins")[targetId]
    : plainMap(plainMap(system, "cards")[receipt.noteId], "anchors")[targetId];
  return { targetId, current };
}

function planConvertNew(shared, layoutSystem, live, action, senderUserId, forcedId = null) {
  const address = pinAddress(action.ref);
  if (!address) return { ok: false, reason: "invalidPinRef" };
  const toNote = typeof action.noteId === "string" && action.noteId !== "";
  if (toNote && address.noteId === action.noteId) {
    return { ok: false, reason: "invalidConversion" };
  }
  if (address.anchorId === "main") return { ok: false, reason: "mainPinNotMovable" };
  const source = readBoardPin(action.ref, layoutSystem, live);
  if (!source || (source.pinId && (source.value?.isDefault || source.value?.noteId))) {
    return { ok: false, reason: "invalidPinRef" };
  }
  const sourceNoteId = source.noteId || source.value?.noteId || "";
  const sourceNoteAuthor = sourceNoteId ? live.get(sourceNoteId)?.system?.authorId ?? "" : "";
  const creator = (typeof source.value?.createdBy === "string" && source.value.createdBy)
    || sourceNoteAuthor || senderUserId;
  const targetPage = toNote ? live.get(action.noteId) : null;
  if (toNote && (!targetPage || !plainMap(layoutSystem, "cards")[action.noteId])) {
    return { ok: false, reason: "missingCard" };
  }
  if (!validPinPosition(toNote ? action.noteId : "", action.x, action.y)) {
    return { ok: false, reason: "invalidCoordinates" };
  }
  let targetRef, targetValue, path, targetId;
  if (toNote) {
    const anchors = plainMap(plainMap(layoutSystem, "cards")[action.noteId], "anchors");
    if (Object.keys(anchors).length >= MAX_CARD_ANCHORS) {
      return { ok: false, reason: "anchorCapacity" };
    }
    targetId = forcedId ?? freshAnchorId(anchors, () => foundry.utils.randomID());
    if (!targetId || !validAnchorId(targetId) || Object.hasOwn(anchors, targetId)) {
      return { ok: false, reason: "anchorIdUnavailable" };
    }
    targetRef = `n:${action.noteId}:${targetId}`;
    targetValue = { kind: "minor", x: action.x, y: action.y,
      createdBy: creator, appearance: null };
    path = `system.cards.${action.noteId}.anchors.${targetId}`;
  } else {
    const pins = plainMap(layoutSystem, "pins");
    targetId = forcedId ?? freshConvertedPinId(pins);
    if (!targetId || Object.hasOwn(pins, targetId)) {
      return { ok: false, reason: "pinIdUnavailable" };
    }
    const boardId = placeNewMember(layoutSystem?.subBoards, action, "pins", action.boardId);
    if (!boardId) return { ok: false, reason: "invalidDestination" };
    targetRef = `p:${targetId}`;
    targetValue = { noteId: "", x: action.x, y: action.y,
      boardId, isDefault: false, createdBy: creator, appearance: null };
    path = `system.pins.${targetId}`;
  }
  return { ok: true, toNote, targetRef, targetValue, path, targetId };
}

function sourceValueForRef(system, ref) {
  const address = pinAddress(ref);
  if (address?.pinId) return plainMap(system, "pins")[address.pinId];
  if (address?.noteId) {
    return plainMap(plainMap(system, "cards")[address.noteId], "anchors")[address.anchorId];
  }
  return undefined;
}

function sourceMatchesLocal(freshSystem, ref, localValue) {
  const freshValue = sourceValueForRef(freshSystem, ref);
  if (localValue === undefined) return freshValue === undefined;
  return sameValue(freshValue, localValue);
}

function sourceCurrentValue(system, sourcePlan) {
  if (!sourcePlan) return undefined;
  if (sourcePlan.kind === "pin") return plainMap(system, "pins")[sourcePlan.id];
  if (sourcePlan.kind === "anchor" && sourcePlan.noteId) {
    return plainMap(plainMap(system, "cards")[sourcePlan.noteId], "anchors")[sourcePlan.id];
  }
  return undefined;
}

/** Convert an anchor to a free pin, or a free pin to a note anchor, using merge's retry plan. */
async function handleDirectConvertPin(shared, layout, live, action, senderUserId) {
  const operationId = action.undoId;
  if (!pinOperationKey(senderUserId, operationId)) return rejectedOutcome("invalidOperationId");
  const address = pinAddress(action.ref);
  if (!address) return rejectedOutcome("invalidPinRef");
  const toNote = typeof action.noteId === "string" && action.noteId !== "";
  if (toNote && address.noteId === action.noteId) return rejectedOutcome("invalidConversion");
  if (address.anchorId === "main") return rejectedOutcome("mainPinNotMovable");
  const localReceiptRaw = pinOperation(layout, senderUserId, operationId);
  if (localReceiptRaw && (localReceiptRaw.kind !== "convert"
      || localReceiptRaw.source !== action.ref
      || localReceiptRaw.noteId !== (action.noteId ?? "")
      || localReceiptRaw.x !== action.x || localReceiptRaw.y !== action.y)) {
    return rejectedOutcome("operationConflict");
  }
  if (localReceiptRaw?.status === "applied") {
    return appliedOutcome([], { replayed: true, operationId });
  }
  let localReceipt = localReceiptRaw;
  let localPlan = null;
  if (!localReceipt) {
    localPlan = planConvertNew(shared, layout.system ?? {}, live, action, senderUserId);
    if (!localPlan.ok) return rejectedOutcome(localPlan.reason);
    if (toNote && !unlockedOrReject(action.noteId, senderUserId)) {
      return rejectedOutcome("lockedNote");
    }
    localReceipt = {
      kind: "convert", status: "pending", source: action.ref,
      target: localPlan.targetRef, noteId: action.noteId ?? "", x: action.x, y: action.y,
      targetValue: localPlan.targetValue, path: localPlan.path,
      userId: senderUserId, at: Date.now()
    };
  } else {
    localReceipt = { ...localReceipt };
    const { current } = convertTargetPathValue(layout.system ?? {}, localReceipt);
    if (current !== undefined && !sameValue(current, localReceipt.targetValue)) {
      return rejectedOutcome("targetConflict", { operationId });
    }
  }
  const targetId = localReceipt.path.split(".").at(-1);
  const targetMember = localReceipt.target.startsWith("p:")
    ? { kind: "pins", id: targetId }
    : { kind: "cards", id: localReceipt.noteId };
  const members = endpointMembers([localReceipt.source, localReceipt.target]);
  for (const member of [memberForPinRef(localReceipt.source), targetMember]) {
    if (member) members.push(member);
  }
  const memberMap = new Map(members.map(member => [`${member.kind}:${member.id}`, member]));
  const lockNoteIds = [...new Set([address.noteId, action.noteId].filter(Boolean))];
  const boardIds = localReceipt.target.startsWith("p:")
    ? uniqueBoardIds([localReceipt.targetValue.boardId]) : [];
  const mergeId = `${operationId}_merge`;
  const localSourceSnapshot = sourceValueForRef(layout.system ?? {}, localReceipt.source);
  const result = await commitGuardedObjectWrite({
    shared, layout, actorId: senderUserId, members: [...memberMap.values()],
    boardIds, lockNoteIds,
    validate: async ({ freshSystem, freshFlags }) => {
      const freshReceipt = pinOperation(
        { flags: freshFlags ?? {} }, senderUserId, operationId
      );
      if (!sourceMatchesLocal(freshSystem ?? {}, localReceipt.source, localSourceSnapshot)) {
        return { ok: false, reason: "sourceConflict" };
      }
      if (localReceiptRaw) {
        if (!sameValue(freshReceipt, localReceiptRaw)) return { ok: false, reason: "stale" };
        const targetState = convertTargetPathValue(freshSystem ?? {}, localReceipt);
        if (targetState.current !== undefined
            && !sameValue(targetState.current, localReceipt.targetValue)) {
          return { ok: false, reason: "targetConflict" };
        }
        if (targetState.current === undefined) {
          if (localReceipt.target.startsWith("p:")) {
            if (placeNewMember(freshSystem?.subBoards, localReceipt.targetValue, "pins",
              localReceipt.targetValue.boardId) !== localReceipt.targetValue.boardId) {
              return { ok: false, reason: "invalidDestination" };
            }
          } else if (!plainMap(freshSystem, "cards")[localReceipt.noteId]) {
            return { ok: false, reason: "missingCard" };
          }
        }
        const mergeReceipt = pinOperation(
          { flags: freshFlags ?? {} }, senderUserId, mergeId
        );
        if (mergeReceipt?.plan?.source) {
          const source = sourceCurrentValue(freshSystem ?? {}, mergeReceipt.plan.source);
          if (mergeReceipt.status === "applied") {
            if (source !== undefined) return { ok: false, reason: "sourceConflict" };
          } else if (source !== undefined
              && !sameValue(source, mergeReceipt.plan.source.before)) {
            return { ok: false, reason: "sourceConflict" };
          }
        } else if (mergeReceipt?.status === "applied" && freshReceipt) {
          // A previously applied merge leaves its source removed.
        }
        return {
          ok: true,
          plan: { targetExists: targetState.current !== undefined, receipt: localReceipt }
        };
      }
      if (freshReceipt) return { ok: false, reason: "stale" };
      const freshPlan = planConvertNew(
        shared, freshSystem ?? {}, live, action, senderUserId, localPlan.targetId
      );
      if (!freshPlan.ok) return freshPlan;
      if (freshPlan.targetRef !== localReceipt.target
          || freshPlan.path !== localReceipt.path
          || !sameGuardValue(freshPlan.targetValue, localReceipt.targetValue)) {
        return { ok: false, reason: "stale" };
      }
      return {
        ok: true,
        plan: { targetExists: false, receipt: localReceipt }
      };
    },
    apply: async ({ lease, plan }) => {
      const receipt = plan.receipt;
      const leaseGuard = () => leasedWriteAllowed(shared, layout, lease);
      const leaseLost = () => ({
        ok: false, reason: "leaseLost",
        details: rejectedOutcome("leaseLost", { operationId, partial: true })
      });
      if (!localReceiptRaw) {
        if (!await savePinOperation(layout, senderUserId, operationId, receipt)) {
          return {
            ok: false, reason: "receiptWriteFailed",
            details: rejectedOutcome("receiptWriteFailed")
          };
        }
        if (!await leaseGuard()) return leaseLost();
      }
      if (!plan.targetExists) {
        const created = await writeLayout(layout, { [receipt.path]: receipt.targetValue });
        if (!created.ok) {
          return {
            ok: false, reason: "partialWrite",
            details: rejectedOutcome("partialWrite", { operationId, partial: true })
          };
        }
      }
      const merged = await runDirectMergePins(shared, layout,
        new Map(allSharedNoteList(shared).filter(isLiveSharedNotePage).map(page => [page.id, page])),
        { type: "merge", source: receipt.source, target: receipt.target,
          undoId: mergeId }, senderUserId, leaseGuard);
      if (!merged.ok) {
        return {
          ok: false, reason: merged.reason ?? "rejected",
          details: rejectedOutcome(merged.reason, { operationId, partial: true })
        };
      }
      if (!await leaseGuard()) return leaseLost();
      receipt.status = "applied";
      if (!await savePinOperation(layout, senderUserId, operationId, receipt)) {
        return {
          ok: false, reason: "receiptWriteFailed",
          details: rejectedOutcome("receiptWriteFailed", { operationId, partial: true })
        };
      }
      const historyChanges = [
        { target: "layout", noteId: null, path: receipt.path.slice("system.".length),
          before: undefined,
          after: deepClone(receipt.path.split(".").slice(1).reduce(
            (value, key) => value?.[key], layout.system)) },
        ...(merged.historyChanges ?? [])
      ];
      return {
        ok: true, claimReleased: false,
        result: appliedOutcome([], { operationId, converted: true,
          targetRef: receipt.target, historyChanges })
      };
    }
  });
  if (result.ok) {
    return result.result ?? appliedOutcome([], { operationId, converted: true });
  }
  if (result.details && typeof result.details === "object") return result.details;
  return rejectedOutcome(result.reason ?? "rejected");
}

/** Paths whose requested final state is not observable on the document. */
function unmetChanges(layout, changes) {
  const unmet = [];
  for (const [path, value] of Object.entries(changes)) {
    const state = pathState(layout ?? {}, path);
    if (path.split(".").at(-1).startsWith("-=")) {
      if (state.present) unmet.push(path);
      continue;
    }
    if (!state.present || !sameValue(state.value, value)) unmet.push(path);
  }
  return unmet;
}

/**
 * Applies one keyed layout update and reports exactly what is observable.
 *
 * On success the document update is the acknowledgement. On failure we inspect the requested
 * paths only: no snapshot is restored and no unrelated key is written. This is how a caller can
 * tell `rejected` (nothing landed) from `partial` (some keys landed) without this module ever
 * owning a broad rollback.
 */
async function writeLayout(layout, changes) {
  const paths = Object.keys(changes);
  if (!paths.length) return appliedOutcome([]);
  let result;
  try {
    result = await layout.update(changes);
  } catch (error) {
    const unmet = unmetChanges(layout, changes);
    const landed = paths.filter(path => !unmet.includes(path));
    const reason = directFailureReason(error);
    if (!unmet.length) return appliedOutcome(paths, { recovered: true });
    if (!landed.length) return rejectedOutcome(reason, { failed: paths });
    return partialOutcome(reason, landed, unmet);
  }
  // A resolved update without its document is uncertain, not proof of a write.
  if (result === null || result === false) return rejectedOutcome("uncertain", { failed: paths });
  return appliedOutcome(paths);
}

function anchorRef(noteId, anchorId) {
  return `n:${noteId}:${anchorId}`;
}

function safePinMap(layout) {
  return layout?.system?.pins && typeof layout.system.pins === "object"
    ? layout.system.pins : {};
}

function safePinLinkMap(layout) {
  return layout?.system?.pinLinks && typeof layout.system.pinLinks === "object"
    ? layout.system.pinLinks : {};
}

function freshPinId(pins) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const id = foundry.utils.randomID();
    if (validAnchorId(id) && !Object.hasOwn(pins, id)) return id;
  }
  return null;
}

function freshPinLinkId(pinLinks) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const id = foundry.utils.randomID();
    if (validAnchorId(id) && !Object.hasOwn(pinLinks, id)) return id;
  }
  return null;
}

/** A note-link reference means the relay path (which rewrites links) must do the removal. */
function anchorReferencedByNoteLink(shared, noteId, anchorId) {
  return !!collectAnchorRefs(linkProjections(allSharedNoteList(shared))).get(noteId)?.has(anchorId);
}

function pinReferencedByNoteLink(shared, ref) {
  for (const page of allSharedNoteList(shared)) {
    for (const link of readLinks(page)) {
      if (endpointPinRef(link, page.id, "source") === ref
          || endpointPinRef(link, link.targetId, "target") === ref
          || (link.routeAnchors ?? []).some(entry => routePinRef(entry) === ref)) {
        return true;
      }
    }
  }
  return false;
}

/** Pin links whose source/target names this ref. Their ids are path-safe or the op rejects. */
function pinLinkIdsFor(layout, ref) {
  const ids = [];
  for (const [id, link] of Object.entries(safePinLinkMap(layout))) {
    if (link?.source !== ref && link?.target !== ref) continue;
    if (!validAnchorId(id)) return null;
    ids.push(id);
  }
  return ids;
}

function layoutContext(shared) {
  const layout = layoutPage(shared);
  if (!layout) return null;
  const live = new Map(allSharedNoteList(shared).filter(isLiveSharedNotePage)
    .map(page => [page.id, page]));
  const cards = layout.system.cards ?? {};
  const boxes = new Map([...live].filter(([id]) => cards[id])
    .map(([id, page]) => [id, cardBox(page, cards[id])]));
  return { layout, live, boxes };
}

function pinEndpoints(layout, boxes, live, source, target) {
  if (typeof source !== "string" || typeof target !== "string" || source === target) return false;
  return !!readBoardPin(source, layout.system, live)
    && !!readBoardPin(target, layout.system, live)
    && !!resolvePin(source, layout.system, boxes)
    && !!resolvePin(target, layout.system, boxes);
}

/**
 * Add, move or remove one minor card anchor. Only `system.cards.<noteId>.anchors.<anchorId>...`
 * is written. The note-link point/side fallback is not refreshed here (link storage is a separate
 * ticket); anchor ids remain stable, so references stay valid.
 */
function cardAnchorIds(cards, noteId) {
  const card = cards?.[noteId];
  return card && typeof card === "object" && card.anchors && typeof card.anchors === "object"
    ? card.anchors : {};
}

function planAddCardAnchor(system, targetId, anchorId, x, y, appearance, senderUserId) {
  const card = system?.cards?.[targetId];
  if (!card || typeof card !== "object") return { ok: false, reason: "missingCard" };
  const anchors = cardAnchorIds(system.cards, targetId);
  if (Object.keys(anchors).length >= MAX_CARD_ANCHORS) {
    return { ok: false, reason: "anchorLimit" };
  }
  if (Object.hasOwn(anchors, anchorId)) {
    return { ok: false, reason: "anchorIdUnavailable" };
  }
  return {
    ok: true,
    changes: {
      [`system.cards.${targetId}.${ANCHORS_SUFFIX}.${anchorId}`]: {
        kind: "minor", x, y, createdBy: senderUserId,
        appearance: appearance ?? null
      }
    }
  };
}

export async function handleDirectAddCardAnchor(shared, message, senderUserId) {
  if (!pinsEnabled()) return rejectedOutcome("pinsDisabled");
  if (!sharedWorldWritable(shared)) return rejectedOutcome("incompatible");
  const noteId = message?.noteId;
  const page = shared.pages.get(noteId);
  if (!isLiveSharedNotePage(page)) {
    return rejectedOutcome(shared.pages.get(noteId) ? "noteNotLive" : "missingNote");
  }
  const targetId = page.id;
  if (message?.kind !== "minor") return rejectedOutcome("invalidAnchorKind");
  const { x, y } = message;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
    return rejectedOutcome("invalidCoordinates");
  }
  const context = layoutContext(shared);
  if (!context) return rejectedOutcome("missingLayout");
  const { layout } = context;
  const card = layout.system.cards?.[targetId];
  if (!card) return rejectedOutcome("missingCard");
  const anchors = card.anchors ?? {};
  if (Object.keys(anchors).length >= MAX_CARD_ANCHORS) return rejectedOutcome("anchorLimit");
  let appearance;
  try {
    appearance = validatedCreationAppearance(message.appearance, { allowedCategories: ["pin"] });
  } catch {
    return rejectedOutcome("invalidAppearance");
  }
  const anchorId = freshAnchorId(anchors, () => foundry.utils.randomID());
  if (!validAnchorId(anchorId) || anchorId === "main") return rejectedOutcome("anchorIdUnavailable");
  const localPlan = planAddCardAnchor(
    layout.system ?? {}, targetId, anchorId, x, y, appearance, senderUserId
  );
  if (!localPlan.ok) return rejectedOutcome(localPlan.reason);
  const result = await commitGuardedObjectWrite({
    shared, layout, actorId: senderUserId,
    members: [{ kind: "cards", id: targetId }],
    boardIds: typeof card.boardId === "string" && card.boardId ? [card.boardId] : [],
    lockNoteIds: [targetId],
    validate: async ({ freshSystem }) => {
      const freshPlan = planAddCardAnchor(
        freshSystem ?? {}, targetId, anchorId, x, y, appearance, senderUserId
      );
      if (!freshPlan.ok) return freshPlan;
      if (!sameGuardValue(freshPlan.changes, localPlan.changes)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, changes: freshPlan.changes, plan: { ...freshPlan, anchorId } };
    }
  });
  return result.ok
    ? { ...result, noteId: targetId, anchorId }
    : { ...result, noteId: targetId };
}

function planMoveCardAnchor(system, targetId, anchorId, x, y) {
  const card = system?.cards?.[targetId];
  if (!card || typeof card !== "object") return { ok: false, reason: "missingCard" };
  const anchor = cardAnchor(card, anchorId);
  if (!anchor || anchor.kind !== "minor") return { ok: false, reason: "notMinorAnchor" };
  return {
    ok: true,
    anchor: deepClone(anchor),
    changes: {
      [`system.cards.${targetId}.${ANCHORS_SUFFIX}.${anchorId}.x`]: x,
      [`system.cards.${targetId}.${ANCHORS_SUFFIX}.${anchorId}.y`]: y
    }
  };
}

export async function handleDirectMoveCardAnchor(shared, message, senderUserId) {
  if (!pinsEnabled()) return rejectedOutcome("pinsDisabled");
  if (!sharedWorldWritable(shared)) return rejectedOutcome("incompatible");
  const noteId = message?.noteId;
  const page = shared.pages.get(noteId);
  if (!isLiveSharedNotePage(page)) {
    return rejectedOutcome(shared.pages.get(noteId) ? "noteNotLive" : "missingNote");
  }
  const targetId = page.id;
  if (!validAnchorId(message?.anchorId)) return rejectedOutcome("invalidAnchorId");
  const { x, y } = message;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
    return rejectedOutcome("invalidCoordinates");
  }
  const context = layoutContext(shared);
  if (!context) return rejectedOutcome("missingLayout");
  const { layout } = context;
  const card = layout.system.cards?.[targetId];
  if (!card) return rejectedOutcome("missingCard");
  const localPlan = planMoveCardAnchor(layout.system ?? {}, targetId, message.anchorId, x, y);
  if (!localPlan.ok) return rejectedOutcome(localPlan.reason);
  const result = await commitGuardedObjectWrite({
    shared, layout, actorId: senderUserId,
    members: [{ kind: "cards", id: targetId }],
    boardIds: typeof card.boardId === "string" && card.boardId ? [card.boardId] : [],
    lockNoteIds: [targetId],
    validate: async ({ freshSystem }) => {
      const freshPlan = planMoveCardAnchor(
        freshSystem ?? {}, targetId, message.anchorId, x, y
      );
      if (!freshPlan.ok) return freshPlan;
      if (!sameGuardValue(freshPlan.anchor, localPlan.anchor)
          || !sameGuardValue(freshPlan.changes, localPlan.changes)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, changes: freshPlan.changes, plan: { ...freshPlan } };
    }
  });
  return { ...result, noteId: targetId, anchorId: message.anchorId };
}

function planRemoveCardAnchor(system, targetId, anchorId) {
  const card = system?.cards?.[targetId];
  if (!card || typeof card !== "object") return { ok: false, reason: "missingCard" };
  const anchor = cardAnchor(card, anchorId);
  if (!anchor || anchor.kind !== "minor") return { ok: false, reason: "notMinorAnchor" };
  const linkIds = pinLinkIdsFor({ system }, anchorRef(targetId, anchorId));
  if (linkIds === null) return { ok: false, reason: "unsafePinLinkId" };
  return {
    ok: true,
    anchor: deepClone(anchor),
    linkIds,
    changes: {
      [`system.cards.${targetId}.${ANCHORS_SUFFIX}.-=${anchorId}`]: null,
      ...Object.fromEntries(linkIds.map(id => [`system.pinLinks.-=${id}`, null]))
    }
  };
}

export async function handleDirectRemoveCardAnchor(shared, message, senderUserId) {
  if (!pinsEnabled()) return rejectedOutcome("pinsDisabled");
  if (!sharedWorldWritable(shared)) return rejectedOutcome("incompatible");
  const noteId = message?.noteId;
  const page = shared.pages.get(noteId);
  if (!isLiveSharedNotePage(page)) {
    return rejectedOutcome(shared.pages.get(noteId) ? "noteNotLive" : "missingNote");
  }
  const targetId = page.id;
  if (!validAnchorId(message?.anchorId)) return rejectedOutcome("invalidAnchorId");
  const context = layoutContext(shared);
  if (!context) return rejectedOutcome("missingLayout");
  const { layout } = context;
  const card = layout.system.cards?.[targetId];
  if (!card) return rejectedOutcome("missingCard");
  const anchor = cardAnchor(card, message.anchorId);
  if (!anchor || anchor.kind !== "minor") return rejectedOutcome("notMinorAnchor");
  // Note links are a separate ticket: removing an anchor they still name would leave a dangling
  // endpoint, so the relay owner of link storage must do that removal instead.
  if (anchorReferencedByNoteLink(shared, targetId, message.anchorId)) {
    return rejectedOutcome("anchorReferencedByNoteLink");
  }
  const localPlan = planRemoveCardAnchor(layout.system ?? {}, targetId, message.anchorId);
  if (!localPlan.ok) return rejectedOutcome(localPlan.reason);
  const result = await commitGuardedObjectWrite({
    shared, layout, actorId: senderUserId,
    members: [{ kind: "cards", id: targetId }],
    boardIds: typeof card.boardId === "string" && card.boardId ? [card.boardId] : [],
    lockNoteIds: [targetId],
    validate: async ({ freshSystem }) => {
      if (anchorReferencedByNoteLink(shared, targetId, message.anchorId)) {
        return { ok: false, reason: "anchorReferencedByNoteLink" };
      }
      const freshPlan = planRemoveCardAnchor(
        freshSystem ?? {}, targetId, message.anchorId
      );
      if (!freshPlan.ok) return freshPlan;
      if (!sameGuardValue(freshPlan.anchor, localPlan.anchor)
          || !sameGuardValue(freshPlan.changes, localPlan.changes)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, changes: freshPlan.changes, plan: { ...freshPlan } };
    }
  });
  return {
    ...result, noteId: targetId, anchorId: message.anchorId,
    removedPinLinkIds: localPlan.linkIds
  };
}

/**
 * Add/move/delete a loose board pin and connect/update/delete a pin link.
 *
 * Entries are always one key: `system.pins.<id>` / `system.pinLinks.<id>`. Deletion of a pin also
 * deletes the keyed pin links that reference it in the same document update; it never rewrites a
 * note link array. A pin or anchor that a note link still references is refused so the relay link
 * path remains the single owner of that cleanup.
 */
function plainMap(system, key) {
  return system?.[key] && typeof system[key] === "object" && !Array.isArray(system[key])
    ? system[key] : {};
}

function boxesForSystem(live, system) {
  const cards = plainMap(system, "cards");
  return new Map([...live].filter(([id]) => cards[id])
    .map(([id, page]) => [id, cardBox(page, cards[id])]));
}

function memberForPinRef(ref) {
  const address = pinAddress(ref);
  if (address?.pinId) return { kind: "pins", id: address.pinId };
  if (address?.noteId) return { kind: "cards", id: address.noteId };
  return null;
}

function endpointMembers(refs) {
  const map = new Map();
  for (const ref of refs) {
    const member = memberForPinRef(ref);
    if (member) map.set(`${member.kind}:${member.id}`, member);
  }
  return [...map.values()];
}

function lockNotesForRefPairs(refs, system) {
  const pins = plainMap(system, "pins");
  const ids = new Set();
  for (const ref of refs) {
    for (const id of pinRefNoteIds(ref, pins)) if (id) ids.add(id);
  }
  return [...ids];
}

function uniqueBoardIds(values) {
  return [...new Set(values.filter(id => typeof id === "string" && id))];
}

function planAddLoosePin(system, action, pinId, appearance, senderUserId) {
  if (!validPinPosition("", action.x, action.y)) {
    return { ok: false, reason: "invalidCoordinates" };
  }
  const pins = plainMap(system, "pins");
  if (Object.keys(pins).length >= MAX_PINS) return { ok: false, reason: "pinLimit" };
  if (Object.hasOwn(pins, pinId)) return { ok: false, reason: "pinIdUnavailable" };
  const boardId = placeNewMember(system?.subBoards, action, "pins", action.boardId);
  if (!boardId) return { ok: false, reason: "invalidDestination" };
  return {
    ok: true,
    boardId,
    boardIds: [boardId],
    changes: {
      [`system.pins.${pinId}`]: {
        boardId,
        createdBy: senderUserId,
        noteId: "",
        x: action.x,
        y: action.y,
        isDefault: false,
        appearance: appearance ?? null
      }
    }
  };
}

function planMoveLoosePin(system, pinId, action) {
  const pins = plainMap(system, "pins");
  const pin = Object.hasOwn(pins, pinId) ? pins[pinId] : null;
  if (!pin) return { ok: false, reason: "missingPin" };
  if (pin.isDefault) return { ok: false, reason: "defaultPinNotMovable" };
  if (pin.noteId) return { ok: false, reason: "attachedPinUnsupported" };
  if (!validPinPosition("", action.x, action.y)) {
    return { ok: false, reason: "invalidCoordinates" };
  }
  let boardId = null;
  if (pin.boardId) {
    boardId = resolvePlacement(system?.subBoards, action, pin.boardId, action.boardId);
    if (!boardId) return { ok: false, reason: "invalidDestination" };
  }
  // An intentionally unassigned pin remains unassigned when moved.
  const changes = {
    [`system.pins.${pinId}.x`]: action.x,
    [`system.pins.${pinId}.y`]: action.y,
    ...(boardId && boardId !== pin.boardId ? { [`system.pins.${pinId}.boardId`]: boardId } : {})
  };
  return {
    ok: true, pin: deepClone(pin), boardId,
    boardIds: uniqueBoardIds([pin.boardId, boardId]), changes
  };
}

function planConnectPins(system, action, linkId, appearance, live, senderUserId = "") {
  if (!pinEndpoints({ system }, boxesForSystem(live, system), live,
    action.source, action.target)) {
    return { ok: false, reason: "invalidPinEndpoint" };
  }
  const pinLinks = plainMap(system, "pinLinks");
  if (Object.keys(pinLinks).length >= MAX_PIN_LINKS) {
    return { ok: false, reason: "pinLinkLimit" };
  }
  const duplicate = Object.values(pinLinks).some(link =>
    (link?.source === action.source && link?.target === action.target)
    || (link?.source === action.target && link?.target === action.source));
  if (duplicate) return { ok: false, reason: "duplicatePinLink" };
  if (Object.hasOwn(pinLinks, linkId)) return { ok: false, reason: "pinLinkIdUnavailable" };
  return {
    ok: true,
    changes: {
      [`system.pinLinks.${linkId}`]: {
        ...normalizePinLink({ source: action.source, target: action.target,
          createdBy: senderUserId }, action.style),
        appearance: appearance ?? null
      }
    }
  };
}

function planUpdatePinLink(system, linkId, fields, live) {
  const pinLinks = plainMap(system, "pinLinks");
  if (!Object.hasOwn(pinLinks, linkId)) return { ok: false, reason: "missingPinLink" };
  const link = pinLinks[linkId];
  if (!link || typeof link !== "object") return { ok: false, reason: "invalidPinLink" };
  if (!readBoardPin(link.source, system, live)
      || !readBoardPin(link.target, system, live)
      || !pinEndpoints({ system }, boxesForSystem(live, system), live,
        link.source, link.target)) {
    return { ok: false, reason: "invalidPinEndpoint" };
  }
  const next = normalizePinLink(link, fields);
  const changes = {};
  for (const key of PIN_LINK_UPDATE_FIELDS) {
    if (!Object.hasOwn(next, key) || sameValue(next[key], link[key])) continue;
    changes[`system.pinLinks.${linkId}.${key}`] = next[key];
  }
  return { ok: true, changes, link: deepClone(link) };
}

function planDeletePinLink(system, linkId) {
  const pinLinks = plainMap(system, "pinLinks");
  if (!Object.hasOwn(pinLinks, linkId)) return { ok: false, reason: "missingPinLink" };
  return {
    ok: true, changes: { [`system.pinLinks.-=${linkId}`]: null },
    link: deepClone(pinLinks[linkId])
  };
}

function planDeleteLoosePin(system, pinId) {
  const pins = plainMap(system, "pins");
  const pin = Object.hasOwn(pins, pinId) ? pins[pinId] : null;
  if (!pin) return { ok: false, reason: "missingPin" };
  if (pin.isDefault) return { ok: false, reason: "defaultPinUndeletable" };
  const linkIds = pinLinkIdsFor({ system }, `p:${pinId}`);
  if (linkIds === null) return { ok: false, reason: "unsafePinLinkId" };
  return {
    ok: true,
    pin: deepClone(pin),
    linkIds,
    changes: {
      [`system.pins.-=${pinId}`]: null,
      ...Object.fromEntries(linkIds.map(id => [`system.pinLinks.-=${id}`, null]))
    }
  };
}

export async function handleDirectBoardPinAction(shared, message, senderUserId) {
  if (!pinsEnabled()) return rejectedOutcome("pinsDisabled");
  if (!sharedWorldWritable(shared)) return rejectedOutcome("incompatible");
  const action = message?.action;
  if (!action || typeof action !== "object" || Array.isArray(action)) {
    return rejectedOutcome("invalidAction");
  }
  const type = action.type;
  if (!["add", "move", "delete", "connect", "updateLink", "deleteLink", "merge", "path"].includes(type)) {
    return rejectedOutcome("unsupportedPinAction");
  }
  const context = layoutContext(shared);
  if (!context) return rejectedOutcome("missingLayout");
  const { layout, live } = context;

  if (type === "merge") {
    return handleDirectMergePins(shared, layout, live, action, senderUserId);
  }

  if (type === "path") {
    const specs = Array.isArray(action.pins) ? action.pins : null;
    if (!specs || specs.length > 24) return rejectedOutcome("invalidPinPath");
    let appearance, pinAppearance;
    try {
      appearance = validatedCreationAppearance(action.appearance, { allowedCategories: ["link"] });
      pinAppearance = validatedCreationAppearance(action.pinAppearance, { allowedCategories: ["pin"] });
    } catch { return rejectedOutcome("invalidAppearance"); }
    const sourceRef = typeof action.sourceRef === "string" ? action.sourceRef : "";
    const targetRef = typeof action.targetRef === "string" ? action.targetRef : "";
    const linkCount = Math.max(0, (sourceRef ? 1 : 0) + specs.length + (targetRef ? 1 : 0) - 1);
    const ids = allocatePathIds(layout.system ?? {}, { pins: specs.length, links: linkCount });
    if (!ids) return rejectedOutcome("invalidPinPathIds");
    const boxesFor = system => boxesForSystem(live, system);
    const localPlan = planPinPath({
      system: layout.system ?? {}, live, boxes: boxesForSystem(live, layout.system ?? {}),
      action, pinIds: ids.pinIds, linkIds: ids.linkIds,
      appearance, pinAppearance, authorId: senderUserId
    });
    if (!localPlan.ok) return rejectedOutcome(localPlan.reason);
    const changesFor = plan => ({
      ...Object.fromEntries(Object.entries(plan.pins).map(([id, pin]) => [`system.pins.${id}`, pin])),
      ...Object.fromEntries(Object.entries(plan.pinLinks).map(([id, link]) => [`system.pinLinks.${id}`, link]))
    });
    const localChanges = changesFor(localPlan);
    const members = dedupedMembers([
      ...localPlan.pinIds.map(id => ({ kind: "pins", id })),
      ...endpointMembers(localPlan.refs)
    ]);
    const result = await commitGuardedObjectWrite({
      shared, layout, actorId: senderUserId, members,
      boardIds: localPlan.boardIds,
      lockNoteIds: localPlan.lockNotes,
      validate: async ({ freshSystem }) => {
        const freshPlan = planPinPath({
          system: freshSystem ?? {}, live, boxes: boxesFor(freshSystem ?? {}),
          action, pinIds: ids.pinIds, linkIds: ids.linkIds,
          appearance, pinAppearance, authorId: senderUserId
        });
        if (!freshPlan.ok) return freshPlan;
        if (!sameGuardValue(changesFor(freshPlan), localChanges)) {
          return { ok: false, reason: "stale" };
        }
        return { ok: true, changes: changesFor(freshPlan), plan: freshPlan };
      }
    });
    return result.ok
      ? { ...result, pinIds: localPlan.pinIds, linkIds: localPlan.linkIds }
      : rejectedOutcome(result.reason ?? "rejected");
  }

  if (type === "add") {
    // Only loose board pins are direct-safe. A note-attached board pin is the legacy conversion
    // shape and overlaps anchor/card ownership, which this ticket deliberately does not take on.
    if (action.noteId) return rejectedOutcome("attachedPinUnsupported");
    if (!validPinPosition("", action.x, action.y)) return rejectedOutcome("invalidCoordinates");
    let appearance;
    try {
      appearance = validatedCreationAppearance(action.appearance, { allowedCategories: ["pin"] });
    } catch {
      return rejectedOutcome("invalidAppearance");
    }
    const pins = plainMap(layout.system, "pins");
    if (Object.keys(pins).length >= MAX_PINS) return rejectedOutcome("pinLimit");
    const pinId = freshPinId(pins);
    if (!pinId) return rejectedOutcome("pinIdUnavailable");
    const localPlan = planAddLoosePin(layout.system ?? {}, action, pinId, appearance, senderUserId);
    if (!localPlan.ok) return rejectedOutcome(localPlan.reason);
    const result = await commitGuardedObjectWrite({
      shared, layout, actorId: senderUserId,
      members: [{ kind: "pins", id: pinId }],
      boardIds: localPlan.boardIds,
      validate: async ({ freshSystem }) => {
        const freshPlan = planAddLoosePin(
          freshSystem ?? {}, action, pinId, appearance, senderUserId
        );
        if (!freshPlan.ok) return freshPlan;
        if (!sameGuardValue(freshPlan.changes, localPlan.changes)) {
          return { ok: false, reason: "stale" };
        }
        return { ok: true, changes: freshPlan.changes, plan: { ...freshPlan } };
      }
    });
    return result.ok ? { ...result, pinId } : result;
  }

  if (type === "connect") {
    if (!pinEndpoints(layout, boxesForSystem(live, layout.system), live,
      action.source, action.target)) {
      return rejectedOutcome("invalidPinEndpoint");
    }
    const pinLinks = safePinLinkMap(layout);
    if (Object.keys(pinLinks).length >= MAX_PIN_LINKS) return rejectedOutcome("pinLinkLimit");
    const duplicate = Object.values(pinLinks).some(link =>
      (link.source === action.source && link.target === action.target)
      || (link.source === action.target && link.target === action.source));
    if (duplicate) return rejectedOutcome("duplicatePinLink");
    let appearance;
    try {
      appearance = validatedCreationAppearance(action.appearance, { allowedCategories: ["link"] });
    } catch {
      return rejectedOutcome("invalidAppearance");
    }
    const linkId = freshPinLinkId(pinLinks);
    if (!linkId) return rejectedOutcome("pinLinkIdUnavailable");
    const localPlan = planConnectPins(layout.system ?? {}, action, linkId, appearance, live, senderUserId);
    if (!localPlan.ok) return rejectedOutcome(localPlan.reason);
    const result = await commitGuardedObjectWrite({
      shared, layout, actorId: senderUserId,
      members: endpointMembers([action.source, action.target]),
      lockNoteIds: lockNotesForRefPairs([action.source, action.target], layout.system),
      validate: async ({ freshSystem }) => {
        const freshPlan = planConnectPins(
          freshSystem ?? {}, action, linkId, appearance, live, senderUserId
        );
        if (!freshPlan.ok) return freshPlan;
        if (!sameGuardValue(freshPlan.changes, localPlan.changes)) {
          return { ok: false, reason: "stale" };
        }
        return { ok: true, changes: freshPlan.changes, plan: { ...freshPlan } };
      }
    });
    if (result.ok) {
      const pins = layout.system.pins ?? {};
      fireThreadCreated({
        noteId: pinRefNoteIds(action.source, pins)[0] ?? "",
        linkId,
        targetId: pinRefNoteIds(action.target, pins)[0] ?? "",
        authorId: senderUserId,
        kind: "pin-link",
        board: true
      });
    }
    return result.ok ? { ...result, linkId } : result;
  }

  if (type === "updateLink") {
    if (!validAnchorId(action.linkId)) return rejectedOutcome("invalidPinLinkId");
    const pinLinks = safePinLinkMap(layout);
    if (!Object.hasOwn(pinLinks, action.linkId)) return rejectedOutcome("missingPinLink");
    const link = pinLinks[action.linkId];
    if (!link || typeof link !== "object") return rejectedOutcome("invalidPinLink");
    if (!readBoardPin(link.source, layout.system, live)
        || !readBoardPin(link.target, layout.system, live)
        || !pinEndpoints(layout, boxesForSystem(live, layout.system), live,
          link.source, link.target)) {
      return rejectedOutcome("invalidPinEndpoint");
    }
    const fields = action.fields;
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      return rejectedOutcome("invalidPinLinkFields");
    }
    if (Object.keys(fields).some(key => !PIN_LINK_UPDATE_FIELDS.has(key))) {
      return rejectedOutcome("invalidPinLinkFields");
    }
    const localPlan = planUpdatePinLink(layout.system ?? {}, action.linkId, fields, live);
    if (!localPlan.ok) return rejectedOutcome(localPlan.reason);
    const result = await commitGuardedObjectWrite({
      shared, layout, actorId: senderUserId,
      members: endpointMembers([link.source, link.target]),
      lockNoteIds: lockNotesForRefPairs([link.source, link.target], layout.system),
      validate: async ({ freshSystem }) => {
        const freshPlan = planUpdatePinLink(
          freshSystem ?? {}, action.linkId, fields, live
        );
        if (!freshPlan.ok) return freshPlan;
        if (!sameGuardValue(freshPlan.link, localPlan.link)
            || !sameGuardValue(freshPlan.changes, localPlan.changes)) {
          return { ok: false, reason: "stale" };
        }
        return { ok: true, changes: freshPlan.changes, plan: { ...freshPlan } };
      }
    });
    return result.ok ? { ...result, linkId: action.linkId } : result;
  }

  if (type === "move") {
    const address = pinAddress(action.ref);
    if (address?.noteId && action.noteId === address.noteId) {
      return handleDirectMoveCardAnchor(shared, {
        noteId: address.noteId, anchorId: address.anchorId, x: action.x, y: action.y
      }, senderUserId);
    }
    if (address && (address.noteId || action.noteId)) {
      return handleDirectConvertPin(shared, layout, live, action, senderUserId);
    }
    if (!address?.pinId) {
      return rejectedOutcome(action.ref?.startsWith("n:")
        ? "pinConversionUnsupported" : "invalidPinRef");
    }
    if (action.noteId) return rejectedOutcome("attachedPinUnsupported");
    const localPlan = planMoveLoosePin(layout.system ?? {}, address.pinId, action);
    if (!localPlan.ok) return rejectedOutcome(localPlan.reason);
    const result = await commitGuardedObjectWrite({
      shared, layout, actorId: senderUserId,
      members: [{ kind: "pins", id: address.pinId }],
      boardIds: localPlan.boardIds,
      validate: async ({ freshSystem }) => {
        const freshPlan = planMoveLoosePin(
          freshSystem ?? {}, address.pinId, action
        );
        if (!freshPlan.ok) return freshPlan;
        if (!sameGuardValue(freshPlan.pin, localPlan.pin)
            || !sameGuardValue(freshPlan.changes, localPlan.changes)) {
          return { ok: false, reason: "stale" };
        }
        return { ok: true, changes: freshPlan.changes, plan: { ...freshPlan } };
      }
    });
    return result.ok ? { ...result, pinId: address.pinId } : result;
  }

  if (type === "deleteLink") {
    if (!validAnchorId(action.linkId)) return rejectedOutcome("invalidPinLinkId");
    const pinLinks = safePinLinkMap(layout);
    if (!Object.hasOwn(pinLinks, action.linkId)) {
      return rejectedOutcome("missingPinLink");
    }
    const link = pinLinks[action.linkId];
    const refs = link && typeof link === "object" ? [link.source, link.target] : [];
    const localPlan = planDeletePinLink(layout.system ?? {}, action.linkId);
    if (!localPlan.ok) return rejectedOutcome(localPlan.reason);
    const result = await commitGuardedObjectWrite({
      shared, layout, actorId: senderUserId,
      members: endpointMembers(refs),
      lockNoteIds: lockNotesForRefPairs(refs, layout.system),
      validate: async ({ freshSystem }) => {
        const freshPlan = planDeletePinLink(freshSystem ?? {}, action.linkId);
        if (!freshPlan.ok) return freshPlan;
        if (!sameGuardValue(freshPlan.link, localPlan.link)
            || !sameGuardValue(freshPlan.changes, localPlan.changes)) {
          return { ok: false, reason: "stale" };
        }
        return { ok: true, changes: freshPlan.changes, plan: { ...freshPlan } };
      }
    });
    return result.ok ? { ...result, linkId: action.linkId } : result;
  }

  // type === "delete"
  const ref = action.ref;
  const address = pinAddress(ref);
  if (!address?.pinId) {
    if (typeof ref !== "string" || !ref.startsWith("n:")) {
      return rejectedOutcome("invalidPinRef");
    }
    const [, , anchorId, extra] = ref.split(":");
    if (extra !== undefined || !validAnchorId(anchorId) || anchorId === "main") {
      return rejectedOutcome("pinConversionUnsupported");
    }
    // Card-anchor deletion also cleans dependent keyed note links and pin links, so reuse the
    // single guarded batch planner instead of rejecting every note-owned pin.
    return handleDirectDeletePins(shared, { refs: [ref] }, senderUserId);
  }
  if (pinReferencedByNoteLink(shared, ref)) return rejectedOutcome("pinReferencedByNoteLink");
  const localPlan = planDeleteLoosePin(layout.system ?? {}, address.pinId);
  if (!localPlan.ok) return rejectedOutcome(localPlan.reason);
  const result = await commitGuardedObjectWrite({
    shared, layout, actorId: senderUserId,
    members: [{ kind: "pins", id: address.pinId }],
    lockNoteIds: lockNotesForRefPairs([ref], layout.system),
    validate: async ({ freshSystem }) => {
      if (pinReferencedByNoteLink(shared, ref)) {
        return { ok: false, reason: "pinReferencedByNoteLink" };
      }
      const freshPlan = planDeleteLoosePin(freshSystem ?? {}, address.pinId);
      if (!freshPlan.ok) return freshPlan;
      if (!sameGuardValue(freshPlan.pin, localPlan.pin)
          || !sameGuardValue(freshPlan.changes, localPlan.changes)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, changes: freshPlan.changes, plan: { ...freshPlan } };
    }
  });
  return {
    ...result, pinId: address.pinId,
    removedPinLinkIds: localPlan.linkIds
  };
}

function pagePlanSignature(pageEntries) {
  return [...pageEntries.entries()].map(([id, [, changes]]) => [id, changes])
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
}

function dedupedMembers(members) {
  const map = new Map();
  for (const member of members) map.set(`${member.kind}:${member.id}`, member);
  return [...map.values()];
}

/**
 * Direct guarded bulk pin/anchor deletion. Validates every ref as one transaction, claims each
 * removed pin/anchor member (and lock owners), writes dependent keyed note-link page changes
 * before one narrow layout update that also removes its own claim key. No snapshot rollback.
 */
export async function handleDirectDeletePins(shared, message, senderUserId) {
  if (!pinsEnabled()) return rejectedOutcome("pinsDisabled");
  if (!sharedWorldWritable(shared)) return rejectedOutcome("incompatible");
  const layout = layoutPage(shared);
  if (!layout) return rejectedOutcome("missingLayout");
  const refs = message?.refs;
  const at = Date.now();
  const plan = planPinDeletionBatch(shared, layout, refs, senderUserId, { at });
  if (!plan.ok) return rejectedOutcome(plan.reason);
  const members = dedupedMembers(plan.removals.map(rem => rem.kind === "p"
    ? { kind: "pins", id: rem.id }
    : { kind: "cards", id: rem.ownerId }));
  const localPageSignature = pagePlanSignature(plan.pageEntries);
  const result = await commitGuardedMembership({
    shared, layout, actorId: senderUserId, members,
    lockNoteIds: plan.owners,
    validate: async ({ freshSystem }) => {
      const freshPlan = planPinDeletionBatch(
        shared, { system: freshSystem ?? {} }, refs, senderUserId, { at }
      );
      if (!freshPlan.ok) return freshPlan;
      if (!sameGuardValue(freshPlan.layoutChanges, plan.layoutChanges)
          || !sameGuardValue(pagePlanSignature(freshPlan.pageEntries), localPageSignature)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, changes: freshPlan.layoutChanges, plan: freshPlan };
    },
    apply: async ({ lease, plan: freshPlan, freshSystem }) => {
      // Capture the exact keyed before/after delta before the page/layout writes mutate state.
      const historyChanges = historyChangesFromUpdate(
        "layout", null, freshSystem ?? layout.system ?? {}, freshPlan.layoutChanges
      );
      for (const [ownerId, [page, changes]] of freshPlan.pageEntries) {
        historyChanges.push(...historyChangesFromUpdate(
          "note", ownerId, page.system, changes
        ));
      }
      for (const [, [page, changes]] of freshPlan.pageEntries) {
        try {
          const written = await page.update(changes);
          if (written === null || written === false) {
            return {
              ok: false, reason: "partialWrite",
              details: rejectedOutcome("partialWrite", {
                failed: Object.keys(freshPlan.layoutChanges)
              })
            };
          }
        } catch (error) {
          return {
            ok: false, reason: directFailureReason(error),
            details: rejectedOutcome(directFailureReason(error), {
              failed: Object.keys(freshPlan.layoutChanges)
            })
          };
        }
      }
      if (!await leasedWriteAllowed(shared, layout, lease)) {
        return {
          ok: false, reason: "leaseLost",
          details: rejectedOutcome("leaseLost", {
            failed: Object.keys(freshPlan.layoutChanges)
          })
        };
      }
      try {
        const updated = await layout.update({
          ...freshPlan.layoutChanges, [lease.releasePath]: null
        });
        if (updated === null || updated === false) {
          return {
            ok: false, reason: "uncertain",
            details: rejectedOutcome("uncertain", {
              failed: Object.keys(freshPlan.layoutChanges)
            })
          };
        }
      } catch (error) {
        return {
          ok: false, reason: directFailureReason(error),
          details: rejectedOutcome(directFailureReason(error), {
            failed: Object.keys(freshPlan.layoutChanges)
          })
        };
      }
      return {
        ok: true, claimReleased: true,
        result: appliedOutcome(Object.keys(freshPlan.layoutChanges), {
          removedRefs: Array.isArray(refs) ? [...refs] : [],
          historyChanges
        })
      };
    }
  });
  if (result.ok) return result.result;
  if (result.details && typeof result.details === "object") return result.details;
  return rejectedOutcome(result.reason ?? "rejected");
}

function normalizationMembers(layout, plan) {
  const members = new Map();
  const add = member => {
    if (member) members.set(`${member.kind}:${member.id}`, member);
  };
  for (const [path, value] of Object.entries(plan.layoutChanges ?? {})) {
    const parts = path.split(".");
    if (parts[1] === "cards" && parts[3] === "anchors" && typeof parts[2] === "string") {
      add({ kind: "cards", id: parts[2] });
    } else if (parts[1] === "pinLinks" && typeof parts[2] === "string") {
      const linkId = parts[2].startsWith("-=") ? parts[2].slice(2) : parts[2];
      const current = plainMap(layout.system, "pinLinks")[linkId];
      const refs = [current?.source, current?.target];
      if (parts[3] === "source" || parts[3] === "target") refs.push(value);
      for (const ref of refs) add(memberForPinRef(ref));
    }
  }
  for (const ownerId of plan.pageEntries?.keys?.() ?? []) {
    add({ kind: "cards", id: ownerId });
  }
  return [...members.values()];
}

/**
 * Direct guarded pin/anchor normalization. A clean board returns immediately with no claim or
 * write; only a genuinely dirty plan acquires a member claim, revalidates fresh, and writes
 * dependent link pages before one narrow final layout update after rechecking the lease.
 */
export async function handleDirectNormalizePins(shared, message, senderUserId) {
  if (!pinsEnabled()) return false;
  if (!sharedWorldWritable(shared)) return false;
  const layout = layoutPage(shared);
  if (!layout) return false;
  const at = Date.now();
  const plan = planPinNormalization(
    shared, layout, senderUserId, { canonicalAnchors: true, at }
  );
  if (!plan.ok) return false;
  if (plan.clean) return true;
  const members = normalizationMembers(layout, plan);
  if (!members.length) return false;
  const localPageSignature = pagePlanSignature(plan.pageEntries);
  const result = await commitGuardedMembership({
    shared, layout, actorId: senderUserId, members,
    lockNoteIds: plan.owners,
    validate: async ({ freshSystem }) => {
      const freshPlan = planPinNormalization(
        shared, { system: freshSystem ?? {} }, senderUserId, { canonicalAnchors: true, at }
      );
      if (!freshPlan.ok) return freshPlan;
      if (freshPlan.clean
          || !sameGuardValue(freshPlan.layoutChanges, plan.layoutChanges)
          || !sameGuardValue(pagePlanSignature(freshPlan.pageEntries), localPageSignature)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, changes: freshPlan.layoutChanges, plan: freshPlan };
    },
    apply: async ({ lease, plan: freshPlan }) => {
      for (const [, [page, changes]] of freshPlan.pageEntries) {
        try {
          const written = await page.update(changes);
          if (written === null || written === false) {
            return {
              ok: false, reason: "partialWrite",
              details: rejectedOutcome("partialWrite", {
                failed: Object.keys(freshPlan.layoutChanges)
              })
            };
          }
        } catch (error) {
          return {
            ok: false, reason: directFailureReason(error),
            details: rejectedOutcome(directFailureReason(error), {
              failed: Object.keys(freshPlan.layoutChanges)
            })
          };
        }
      }
      if (!await leasedWriteAllowed(shared, layout, lease)) {
        return {
          ok: false, reason: "leaseLost",
          details: rejectedOutcome("leaseLost", {
            failed: Object.keys(freshPlan.layoutChanges)
          })
        };
      }
      try {
        const updated = await layout.update({
          ...freshPlan.layoutChanges, [lease.releasePath]: null
        });
        if (updated === null || updated === false) {
          return {
            ok: false, reason: "uncertain",
            details: rejectedOutcome("uncertain", {
              failed: Object.keys(freshPlan.layoutChanges)
            })
          };
        }
      } catch (error) {
        return {
          ok: false, reason: directFailureReason(error),
          details: rejectedOutcome(directFailureReason(error), {
            failed: Object.keys(freshPlan.layoutChanges)
          })
        };
      }
      return { ok: true, claimReleased: true, result: true };
    }
  });
  return result.ok && result.result === true;
}

/**
 * Toggle a main pin. Referenced disable records a recoverable graph plan before writing.
 */
/** Documented, testable list of the direct pin surface. */
export function directPinCapabilities() {
  return {
    supported: [
      "addCardAnchor", "moveCardAnchor", "removeCardAnchor", "boardPinAction", "deletePins"
    ],
    refused: ["attachedPinUnsupported", "undoPinChange"]
  };
}
