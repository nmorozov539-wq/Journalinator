/**
 * Narrow direct-mode pins and anchors.
 *
 * This module owns only the keyed layout writes for pins/anchors. It never replaces a whole
 * `anchors`, `pins` or `pinLinks` map and never snapshots/rolls back shared state: two clients
 * changing different anchors or different pins merge because they name different keys, and a
 * same-key write is last-write-wins (Foundry has no compare-and-set).
 *
 * Referenced main-pin redistribution, anchor-to-board conversion and cross-document merges
 * use durable operation plans. Ordinary direct pin/anchor writes are reversible through history.
 *
 * Every handler returns an explicit outcome:
 *   { type: "pinWrite", ok, status: "applied"|"partial"|"rejected", applied, failed, reason }
 * `applied`/`failed` are dotted layout paths. A normal keyed update is one Foundry document
 * update, so the ordinary outcomes are `applied` and `rejected`; `partial` is reported only when
 * a failed update can be observed to have landed some of its requested keys, never by writing a
 * rollback.
 */

import { anchorSide, collectAnchorRefs, projectToEdge, redistributionAnchor,
  validAnchorId } from "../anchors.mjs";
import { normalizePinLink, pinRef, resolvePin, validPinPosition } from "../board-pins.mjs";
import { cardPointAnchor } from "../card-ports.mjs";
import { cardAnchor, endpointWorld, freshAnchorId } from "../board/link-endpoints.mjs";
import { readLinks } from "../board/link-store.mjs";
import { planAddLink, planDeleteLink, planPatchLink } from "../board/link-write.mjs";
import { linkProjections } from "../board/link-anchors.mjs";
import {
  endpointPinRef, pinAddress, planPinMerge, readBoardPin, routePinRef
} from "../board/pin-merge.mjs";
import { validatedCreationAppearance } from "../appearance/creation-defaults.mjs";
import { MAX_CARD_ANCHORS, resolveAttachment } from "../presentation.mjs";
import {
  MODULE_ID, addMainAnchor, allSharedNoteList, cardBox, deepClone, isLiveSharedNotePage, layoutPage, pinsEnabled,
  sharedWorldWritable, unlockedOrReject
} from "./core.mjs";
import { directFailureReason } from "./direct-persistence.mjs";
import { commitDirectWrite } from "./direct-persistence.mjs";

const MAX_PINS = 2000;
const MAX_PIN_LINKS = 4000;
const PIN_LINK_UPDATE_FIELDS = new Set([
  "color", "secondaryColor", "material", "thickness", "slack", "pattern", "ends"
]);
const ANCHORS_SUFFIX = "anchors";
const PIN_OPERATIONS = "directPinOperations";

/** Compatibility identifier retained for callers that inspect an older capability reason. */
export const DIRECT_MAIN_PIN_UNSUPPORTED = "mainPinRedistributionRequiresTransaction";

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
    : from.main
      ? { kind: "main", noteId: from.noteId,
        before: layout?.system?.cards?.[from.noteId]?.anchors?.[from.anchorId] ?? from.value,
        attachmentBefore: shared.pages.get(from.noteId)?.system?.attachment?.mainPinEnabled }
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
  else add("note", source.noteId, "attachment.mainPinEnabled",
    source.attachmentBefore, false);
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
  const ref = source.kind === "pin" ? `p:${source.id}`
    : `n:${source.noteId}:${source.kind === "main" ? "main" : source.id}`;
  if (pinReferencedByNoteLink(shared, ref)
      || Object.values(layout.system.pinLinks ?? {}).some(link =>
        link?.source === ref || link?.target === ref)) return "sourceConflict";
  if (source.kind === "main") {
    const page = shared.pages.get(source.noteId);
    if (!page || !unlockedOrReject(source.noteId, senderUserId)) return "lockedNote";
    if (page.system.attachment?.mainPinEnabled === false) return null;
    const result = await commitDirectWrite({ pages: [[page,
      { "system.attachment.mainPinEnabled": false }]] });
    return result.ok ? null : "partialWrite";
  }
  const path = source.kind === "pin" ? `system.pins.-=${source.id}`
    : `system.cards.${source.noteId}.anchors.-=${source.id}`;
  const current = source.kind === "pin" ? layout.system.pins?.[source.id]
    : layout.system.cards?.[source.noteId]?.anchors?.[source.id];
  if (current === undefined) return null;
  if (!sameValue(current, source.before)) return "sourceConflict";
  return (await writeLayout(layout, { [path]: null })).ok ? null : "partialWrite";
}

async function handleDirectMergePins(shared, layout, live, action, senderUserId) {
  const operationId = action.undoId;
  if (!pinOperationKey(senderUserId, operationId)) return rejectedOutcome("invalidOperationId");
  let receipt = pinOperation(layout, senderUserId, operationId);
  if (receipt?.kind !== undefined
      && (receipt.kind !== "merge" || receipt.source !== action.source
        || receipt.target !== action.target)) return rejectedOutcome("operationConflict");
  if (receipt?.status === "applied") return appliedOutcome([], { replayed: true, operationId,
    historyChanges: mergeHistoryChanges(shared, layout, receipt.plan) });
  if (!receipt) {
    const cards = layout.system.cards ?? {};
    const boxes = new Map([...live].filter(([id]) => cards[id])
      .map(([id, page]) => [id, cardBox(page, cards[id])]));
    if (!resolvePin(action.source, layout.system, boxes)
        || !resolvePin(action.target, layout.system, boxes)) return rejectedOutcome("invalidPinEndpoint");
    const notes = new Map(allSharedNoteList(shared).map(page => [page.id, readLinks(page)]));
    const plan = planPinMerge({ layout: layout.system, live, notes,
      source: action.source, target: action.target });
    if (!plan || !unlockedOrReject(plan.owners, senderUserId)) return rejectedOutcome("lockedNote");
    const compact = mergePinPlan(plan, layout, shared);
    if (compact.links.length > 500 || compact.pinLinks.length > 500) {
      return rejectedOutcome("graphLimit");
    }
    receipt = { kind: "merge", status: "pending", source: action.source,
      target: action.target, userId: senderUserId, at: Date.now(), plan: compact };
    if (!await savePinOperation(layout, senderUserId, operationId, receipt)) {
      return rejectedOutcome("receiptWriteFailed");
    }
  }
  if (!unlockedOrReject(receipt.plan.owners, senderUserId)) return rejectedOutcome("lockedNote");
  for (const link of receipt.plan.links) {
    const reason = await applyMergeLink(shared, link, senderUserId, receipt.at);
    if (reason) return rejectedOutcome(reason, { operationId, partial: true });
  }
  for (const link of receipt.plan.pinLinks) {
    const reason = await applyMergePinLink(layout, link);
    if (reason) return rejectedOutcome(reason, { operationId, partial: true });
  }
  const sourceReason = await applyMergeSource(shared, layout, receipt.plan.source, senderUserId);
  if (sourceReason) return rejectedOutcome(sourceReason, { operationId, partial: true });
  receipt.status = "applied";
  if (!await savePinOperation(layout, senderUserId, operationId, receipt)) {
    return rejectedOutcome("receiptWriteFailed", { operationId, partial: true });
  }
  return appliedOutcome([], { operationId, merged: true,
    historyChanges: mergeHistoryChanges(shared, layout, receipt.plan) });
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
  let receipt = pinOperation(layout, senderUserId, operationId);
  if (receipt && (receipt.kind !== "convert" || receipt.source !== action.ref
      || receipt.noteId !== (action.noteId ?? "")
      || receipt.x !== action.x || receipt.y !== action.y)) {
    return rejectedOutcome("operationConflict");
  }
  if (receipt?.status === "applied") return appliedOutcome([], { replayed: true, operationId });
  if (!receipt) {
    const source = readBoardPin(action.ref, layout.system, live);
    if (!source || (source.pinId && (source.value?.isDefault || source.value?.noteId))) {
      return rejectedOutcome("invalidPinRef");
    }
    const targetPage = toNote ? live.get(action.noteId) : null;
    if (toNote && (!targetPage || !layout.system.cards?.[action.noteId]
        || !unlockedOrReject(action.noteId, senderUserId))) return rejectedOutcome("missingCard");
    if (!validPinPosition(toNote ? action.noteId : "", action.x, action.y)) {
      return rejectedOutcome("invalidCoordinates");
    }
    let targetRef, targetValue, path;
    if (toNote) {
      const anchors = layout.system.cards[action.noteId].anchors ?? {};
      if (Object.keys(anchors).length >= MAX_CARD_ANCHORS) return rejectedOutcome("anchorCapacity");
      const id = freshAnchorId(anchors, () => foundry.utils.randomID());
      if (!id) return rejectedOutcome("anchorIdUnavailable");
      targetRef = `n:${action.noteId}:${id}`;
      targetValue = { kind: "minor", x: action.x, y: action.y,
        createdBy: senderUserId, appearance: null };
      path = `system.cards.${action.noteId}.anchors.${id}`;
    } else {
      const id = freshPinId(safePinMap(layout));
      if (!id) return rejectedOutcome("pinIdUnavailable");
      targetRef = `p:${id}`;
      targetValue = { noteId: "", x: action.x, y: action.y,
        isDefault: false, createdBy: senderUserId, appearance: null };
      path = `system.pins.${id}`;
    }
    receipt = { kind: "convert", status: "pending", source: action.ref,
      target: targetRef, noteId: action.noteId ?? "", x: action.x, y: action.y,
      targetValue, path, userId: senderUserId, at: Date.now() };
    if (!await savePinOperation(layout, senderUserId, operationId, receipt)) {
      return rejectedOutcome("receiptWriteFailed");
    }
  }
  const path = receipt.path;
  const parts = path.split(".");
  const targetId = parts.at(-1);
  const current = receipt.target.startsWith("p:")
    ? layout.system.pins?.[targetId]
    : layout.system.cards?.[receipt.noteId]?.anchors?.[targetId];
  if (current !== undefined && !sameValue(current, receipt.targetValue)) {
    return rejectedOutcome("targetConflict", { operationId });
  }
  if (current === undefined) {
    const created = await writeLayout(layout, { [path]: receipt.targetValue });
    if (!created.ok) return rejectedOutcome("partialWrite", { operationId, partial: true });
  }
  const mergeId = `${operationId}_merge`;
  const merged = await handleDirectMergePins(shared, layout,
    new Map(allSharedNoteList(shared).filter(isLiveSharedNotePage).map(page => [page.id, page])),
    { type: "merge", source: receipt.source, target: receipt.target,
      undoId: mergeId }, senderUserId);
  if (!merged.ok) return rejectedOutcome(merged.reason, { operationId, partial: true });
  receipt.status = "applied";
  if (!await savePinOperation(layout, senderUserId, operationId, receipt)) {
    return rejectedOutcome("receiptWriteFailed", { operationId, partial: true });
  }
  const historyChanges = [
    { target: "layout", noteId: null, path: path.slice("system.".length),
      before: undefined,
      after: deepClone(path.split(".").slice(1).reduce(
        (value, key) => value?.[key], layout.system)) },
    ...(merged.historyChanges ?? [])
  ];
  return appliedOutcome([], { operationId, converted: true, targetRef: receipt.target,
    historyChanges });
}

function mainRedistributionPlan(shared, layout, page, senderUserId) {
  const cards = layout.system.cards ?? {};
  const original = cards[page.id];
  if (!original) return null;
  const hub = deepClone(original);
  const box = cardBox(page, hub);
  const mainRef = pinRef(page.id);
  const anchors = [];
  const links = [];
  const pinLinks = [];
  const owners = new Set([page.id]);
  const replacement = toward => {
    const edge = projectToEdge(box, toward);
    if (!edge) return null;
    const pick = redistributionAnchor(box, hub.anchors ?? {},
      cardPointAnchor(box, edge.point), { zoom: 1,
        snap: Math.max(12, resolveAttachment(page).minorSnapRadius ?? 0) });
    if (!pick) return null;
    if (pick.anchorId) return { ref: pinRef(page.id, pick.anchorId), anchor: pick.anchor };
    const anchor = { kind: "minor", x: pick.anchor.x, y: pick.anchor.y,
      createdBy: senderUserId, appearance: null };
    if (Object.keys(hub.anchors ?? {}).length >= MAX_CARD_ANCHORS) return null;
    const id = freshAnchorId(hub.anchors ?? {}, () => foundry.utils.randomID());
    if (!id) return null;
    hub.anchors = { ...(hub.anchors ?? {}), [id]: anchor };
    anchors.push({ id, before: undefined, after: anchor });
    return { ref: pinRef(page.id, id), anchor };
  };
  for (const owner of allSharedNoteList(shared)) {
    for (const link of readLinks(owner)) {
      const sourceMain = endpointPinRef(link, owner.id, "source") === mainRef;
      const targetMain = endpointPinRef(link, link.targetId, "target") === mainRef;
      const routeMain = (link.routeAnchors ?? []).some(entry => routePinRef(entry) === mainRef);
      if (!sourceMain && !targetMain && !routeMain) continue;
      let after = { ...link };
      if (routeMain) after.routeAnchors = (link.routeAnchors ?? [])
        .filter(entry => routePinRef(entry) !== mainRef);
      if (sourceMain) {
        const target = shared.pages.get(link.targetId);
        const targetCard = cards[link.targetId] ?? target?.system?.deleted?.lastCard;
        if (!target || !targetCard) return null;
        const point = endpointWorld(target, targetCard, link, "target");
        const pick = replacement(point);
        if (!pick) return null;
        after.sourcePinRef = pick.ref;
        after.sourceAnchorId = "";
        after.sourcePoint = { x: pick.anchor.x, y: pick.anchor.y };
        after.sourceSide = anchorSide(pick.anchor, box);
      }
      if (targetMain) {
        const sourceCard = cards[owner.id] ?? owner.system?.deleted?.lastCard;
        if (!sourceCard) return null;
        const point = endpointWorld(owner, sourceCard, link, "source");
        const pick = replacement(point);
        if (!pick) return null;
        after.targetPinRef = pick.ref;
        after.targetAnchorId = "";
        after.targetPoint = { x: pick.anchor.x, y: pick.anchor.y };
        after.targetSide = anchorSide(pick.anchor, box);
      }
      links.push({ ownerId: owner.id, id: link.id,
        before: deepClone(link), after: deepClone(after) });
      owners.add(owner.id);
      if (sourceMain) owners.add(link.targetId);
    }
  }
  const live = new Map(allSharedNoteList(shared).filter(isLiveSharedNotePage)
    .map(note => [note.id, note]));
  const boxes = new Map([...live].filter(([id]) => cards[id])
    .map(([id, note]) => [id, cardBox(note, cards[id])]));
  for (const [id, link] of Object.entries(layout.system.pinLinks ?? {})) {
    if (link?.source !== mainRef && link?.target !== mainRef) continue;
    if (!validAnchorId(id)) return null;
    const other = link.source === mainRef ? link.target : link.source;
    const point = resolvePin(other, layout.system, boxes);
    if (!point) return null;
    const pick = replacement(point);
    if (!pick) return null;
    pinLinks.push({ id, before: deepClone(link), after: {
      ...deepClone(link),
      [link.source === mainRef ? "source" : "target"]: pick.ref
    } });
    const owner = readBoardPin(other, layout.system, live)?.noteId;
    if (owner) owners.add(owner);
  }
  return { source: { kind: "main", noteId: page.id,
      attachmentBefore: page.system.attachment?.mainPinEnabled },
    anchors, links, pinLinks, owners: [...owners] };
}

function pendingMainOperation(layout, userId, noteId) {
  for (const [key, record] of Object.entries(layout.flags?.[MODULE_ID]?.[PIN_OPERATIONS] ?? {})) {
    if (record?.kind === "main-disable" && record.status === "pending"
        && record.userId === userId && record.noteId === noteId) {
      return { operationId: key.slice(userId.length + 1), receipt: record };
    }
  }
  return null;
}

async function handleDirectRedistributeMain(shared, layout, page, message, senderUserId) {
  const pending = pendingMainOperation(layout, senderUserId, page.id);
  const operationId = pending?.operationId ?? (validAnchorId(message.undoId)
    ? message.undoId : validAnchorId(message.operationId)
      ? message.operationId : foundry.utils.randomID());
  let receipt = pending?.receipt ?? pinOperation(layout, senderUserId, operationId);
  if (receipt && (receipt.kind !== "main-disable" || receipt.noteId !== page.id)) {
    return rejectedOutcome("operationConflict");
  }
  if (receipt?.status === "applied") return appliedOutcome([], { replayed: true, operationId });
  if (!receipt) {
    const plan = mainRedistributionPlan(shared, layout, page, senderUserId);
    if (!plan) return rejectedOutcome("invalidGraph");
    if (plan.links.length > 500 || plan.pinLinks.length > 500
        || !unlockedOrReject(plan.owners, senderUserId)) return rejectedOutcome("lockedNote");
    receipt = { kind: "main-disable", status: "pending", noteId: page.id,
      userId: senderUserId, at: Date.now(), plan };
    if (!await savePinOperation(layout, senderUserId, operationId, receipt)) {
      return rejectedOutcome("receiptWriteFailed");
    }
  }
  if (!unlockedOrReject(receipt.plan.owners, senderUserId)) return rejectedOutcome("lockedNote");
  for (const anchor of receipt.plan.anchors) {
    const current = layout.system.cards?.[page.id]?.anchors?.[anchor.id];
    if (current !== undefined && !sameValue(current, anchor.after)) {
      return rejectedOutcome("anchorConflict", { operationId, partial: true });
    }
    if (current === undefined) {
      const added = await writeLayout(layout,
        { [`system.cards.${page.id}.anchors.${anchor.id}`]: anchor.after });
      if (!added.ok) return rejectedOutcome("partialWrite", { operationId, partial: true });
    }
  }
  for (const link of receipt.plan.links) {
    const reason = await applyMergeLink(shared, link, senderUserId, receipt.at);
    if (reason) return rejectedOutcome(reason, { operationId, partial: true });
  }
  for (const link of receipt.plan.pinLinks) {
    const reason = await applyMergePinLink(layout, link);
    if (reason) return rejectedOutcome(reason, { operationId, partial: true });
  }
  const sourceReason = await applyMergeSource(shared, layout, receipt.plan.source, senderUserId);
  if (sourceReason) return rejectedOutcome(sourceReason, { operationId, partial: true });
  receipt.status = "applied";
  if (!await savePinOperation(layout, senderUserId, operationId, receipt)) {
    return rejectedOutcome("receiptWriteFailed", { operationId, partial: true });
  }
  const historyChanges = [
    ...receipt.plan.anchors.map(anchor => ({ target: "layout", noteId: null,
      path: `cards.${page.id}.anchors.${anchor.id}`, before: undefined,
      after: deepClone(layout.system.cards?.[page.id]?.anchors?.[anchor.id]) })),
    ...mergeHistoryChanges(shared, layout, receipt.plan)
  ];
  return appliedOutcome([], { noteId: page.id, enabled: false,
    operationId, redistributed: true, historyChanges });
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
  const changes = {
    [`system.cards.${targetId}.${ANCHORS_SUFFIX}.${anchorId}`]: {
      kind: "minor", x, y, createdBy: senderUserId,
      ...(appearance ? { appearance } : {})
    }
  };
  const write = await writeLayout(layout, changes);
  return write.ok
    ? { ...write, noteId: targetId, anchorId }
    : { ...write, noteId: targetId };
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
  const anchor = cardAnchor(card, message.anchorId);
  // The main pin is the note handle; moving it is card movement, not an anchor write.
  if (!anchor || anchor.kind !== "minor") return rejectedOutcome("notMinorAnchor");
  const changes = {
    [`system.cards.${targetId}.${ANCHORS_SUFFIX}.${message.anchorId}.x`]: x,
    [`system.cards.${targetId}.${ANCHORS_SUFFIX}.${message.anchorId}.y`]: y
  };
  const write = await writeLayout(layout, changes);
  return { ...write, noteId: targetId, anchorId: message.anchorId };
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
  const ref = anchorRef(targetId, message.anchorId);
  // Note links are a separate ticket: removing an anchor they still name would leave a dangling
  // endpoint, so the relay owner of link storage must do that removal instead.
  if (anchorReferencedByNoteLink(shared, targetId, message.anchorId)) {
    return rejectedOutcome("anchorReferencedByNoteLink");
  }
  const linkIds = pinLinkIdsFor(layout, ref);
  if (linkIds === null) return rejectedOutcome("unsafePinLinkId");
  const changes = {
    [`system.cards.${targetId}.${ANCHORS_SUFFIX}.-=${message.anchorId}`]: null,
    ...Object.fromEntries(linkIds.map(id => [`system.pinLinks.-=${id}`, null]))
  };
  const write = await writeLayout(layout, changes);
  return { ...write, noteId: targetId, anchorId: message.anchorId, removedPinLinkIds: linkIds };
}

/**
 * Add/move/delete a loose board pin and connect/update/delete a pin link.
 *
 * Entries are always one key: `system.pins.<id>` / `system.pinLinks.<id>`. Deletion of a pin also
 * deletes the keyed pin links that reference it in the same document update; it never rewrites a
 * note link array. A pin or anchor that a note link still references is refused so the relay link
 * path remains the single owner of that cleanup.
 */
export async function handleDirectBoardPinAction(shared, message, senderUserId) {
  if (!pinsEnabled()) return rejectedOutcome("pinsDisabled");
  if (!sharedWorldWritable(shared)) return rejectedOutcome("incompatible");
  const action = message?.action;
  if (!action || typeof action !== "object" || Array.isArray(action)) {
    return rejectedOutcome("invalidAction");
  }
  const type = action.type;
  if (!["add", "move", "delete", "connect", "updateLink", "deleteLink", "merge"].includes(type)) {
    return rejectedOutcome("unsupportedPinAction");
  }
  const context = layoutContext(shared);
  if (!context) return rejectedOutcome("missingLayout");
  const { layout, live, boxes } = context;

  if (type === "merge") {
    return handleDirectMergePins(shared, layout, live, action, senderUserId);
  }

  if (type === "add") {
    // Only loose board pins are direct-safe. A note-attached board pin is the legacy conversion
    // shape and overlaps anchor/card ownership, which this ticket deliberately does not take on.
    if (action.noteId) return rejectedOutcome("attachedPinUnsupported");
    if (!validPinPosition("", action.x, action.y)) return rejectedOutcome("invalidCoordinates");
    const pins = safePinMap(layout);
    if (Object.keys(pins).length >= MAX_PINS) return rejectedOutcome("pinLimit");
    let appearance;
    try {
      appearance = validatedCreationAppearance(action.appearance, { allowedCategories: ["pin"] });
    } catch {
      return rejectedOutcome("invalidAppearance");
    }
    const pinId = freshPinId(pins);
    if (!pinId) return rejectedOutcome("pinIdUnavailable");
    const changes = {
      [`system.pins.${pinId}`]: {
        noteId: "", x: action.x, y: action.y, isDefault: false,
        createdBy: senderUserId, ...(appearance ? { appearance } : {})
      }
    };
    const write = await writeLayout(layout, changes);
    return write.ok ? { ...write, pinId } : write;
  }

  if (type === "connect") {
    if (!pinEndpoints(layout, boxes, live, action.source, action.target)) {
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
    const changes = {
      [`system.pinLinks.${linkId}`]: {
        ...normalizePinLink({ source: action.source, target: action.target }, action.style),
        ...(appearance ? { appearance } : {})
      }
    };
    const write = await writeLayout(layout, changes);
    return write.ok ? { ...write, linkId } : write;
  }

  if (type === "updateLink") {
    if (!validAnchorId(action.linkId)) return rejectedOutcome("invalidPinLinkId");
    const pinLinks = safePinLinkMap(layout);
    if (!Object.hasOwn(pinLinks, action.linkId)) return rejectedOutcome("missingPinLink");
    const link = pinLinks[action.linkId];
    if (!link || typeof link !== "object") return rejectedOutcome("invalidPinLink");
    // Both endpoints must still exist and be live before a cosmetic edit is accepted.
    if (!readBoardPin(link.source, layout.system, live)
        || !readBoardPin(link.target, layout.system, live)
        || !pinEndpoints(layout, boxes, live, link.source, link.target)) {
      return rejectedOutcome("invalidPinEndpoint");
    }
    const fields = action.fields;
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      return rejectedOutcome("invalidPinLinkFields");
    }
    if (Object.keys(fields).some(key => !PIN_LINK_UPDATE_FIELDS.has(key))) {
      return rejectedOutcome("invalidPinLinkFields");
    }
    const next = normalizePinLink(link, fields);
    const changes = {};
    for (const key of PIN_LINK_UPDATE_FIELDS) {
      if (!Object.hasOwn(next, key) || sameValue(next[key], link[key])) continue;
      changes[`system.pinLinks.${action.linkId}.${key}`] = next[key];
    }
    const write = await writeLayout(layout, changes);
    return write.ok ? { ...write, linkId: action.linkId } : write;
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
      // Moving an `n:` anchor is handled by moveCardAnchor; converting it to a board pin rewrites
      // note links and is not part of this ticket.
      return rejectedOutcome(action.ref?.startsWith("n:")
        ? "pinConversionUnsupported" : "invalidPinRef");
    }
    if (action.noteId) return rejectedOutcome("attachedPinUnsupported");
    const pins = safePinMap(layout);
    const pin = Object.hasOwn(pins, address.pinId) ? pins[address.pinId] : null;
    if (!pin) return rejectedOutcome("missingPin");
    if (pin.isDefault) return rejectedOutcome("defaultPinNotMovable");
    if (pin.noteId) return rejectedOutcome("attachedPinUnsupported");
    if (!validPinPosition("", action.x, action.y)) return rejectedOutcome("invalidCoordinates");
    const changes = {
      [`system.pins.${address.pinId}.x`]: action.x,
      [`system.pins.${address.pinId}.y`]: action.y
    };
    const write = await writeLayout(layout, changes);
    return write.ok ? { ...write, pinId: address.pinId } : write;
  }

  if (type === "deleteLink") {
    if (!validAnchorId(action.linkId)) return rejectedOutcome("invalidPinLinkId");
    if (!Object.hasOwn(safePinLinkMap(layout), action.linkId)) {
      return rejectedOutcome("missingPinLink");
    }
    // Deleting the key is safe cleanup even if an endpoint was removed earlier; requiring the
    // endpoints to be live would make a dangling link impossible to remove.
    const changes = { [`system.pinLinks.-=${action.linkId}`]: null };
    const write = await writeLayout(layout, changes);
    return write.ok ? { ...write, linkId: action.linkId } : write;
  }

  // type === "delete"
  const ref = action.ref;
  const address = pinAddress(ref);
  if (!address?.pinId) {
    // Removing an anchor is a separate direct handler; conversion `n:` -> `p:` rewrites note
    // links and is not part of this ticket.
    return rejectedOutcome(ref?.startsWith("n:") ? "pinConversionUnsupported" : "invalidPinRef");
  }
  const pins = safePinMap(layout);
  const pin = Object.hasOwn(pins, address.pinId) ? pins[address.pinId] : null;
  if (!pin) return rejectedOutcome("missingPin");
  if (pin.isDefault) return rejectedOutcome("defaultPinUndeletable");
  if (pin.noteId) return rejectedOutcome("attachedPinUnsupported");
  if (pinReferencedByNoteLink(shared, ref)) return rejectedOutcome("pinReferencedByNoteLink");
  const linkIds = pinLinkIdsFor(layout, ref);
  if (linkIds === null) return rejectedOutcome("unsafePinLinkId");
  const changes = {
    [`system.pins.-=${address.pinId}`]: null,
    ...Object.fromEntries(linkIds.map(id => [`system.pinLinks.-=${id}`, null]))
  };
  const write = await writeLayout(layout, changes);
  return { ...write, pinId: address.pinId, removedPinLinkIds: linkIds };
}

/**
 * Toggle a main pin. Referenced disable records a recoverable graph plan before writing.
 */
export async function handleDirectSetMainPinEnabled(shared, message, senderUserId) {
  if (message?.enabled === false) return rejectedOutcome("mainPinPermanent");
  if (!pinsEnabled()) return rejectedOutcome("pinsDisabled");
  if (!sharedWorldWritable(shared)) return rejectedOutcome("incompatible");
  const page = shared.pages.get(message?.noteId);
  if (!isLiveSharedNotePage(page)) {
    return rejectedOutcome(shared.pages.get(message?.noteId) ? "noteNotLive" : "missingNote");
  }
  if (typeof message?.enabled !== "boolean") return rejectedOutcome("invalidEnabled");
  const layout = layoutPage(shared);
  const card = layout?.system?.cards?.[page.id];
  if (!card) return rejectedOutcome("missingCard");
  if (!unlockedOrReject(page.id, senderUserId)) return rejectedOutcome("lockedNote");
  const ref = anchorRef(page.id, "main");
  const boardLinkIds = pinLinkIdsFor(layout, ref);
  if (boardLinkIds === null) return rejectedOutcome("unsafePinLinkId");
  if (!message.enabled && (pinReferencedByNoteLink(shared, ref)
      || boardLinkIds.length > 0)) {
    return handleDirectRedistributeMain(shared, layout, page, message, senderUserId);
  }
  const paths = [];
  if (message.enabled && card.anchors?.main?.kind !== "main") {
    const minorCount = Object.values(card.anchors ?? {}).filter(anchor => anchor?.kind === "minor").length;
    if (minorCount >= MAX_CARD_ANCHORS) return rejectedOutcome("anchorCapacity");
    const main = addMainAnchor(card.anchors ?? {}, page.system.authorId ?? senderUserId).main;
    const path = `system.cards.${page.id}.anchors.main`;
    const layoutWrite = await writeLayout(layout, { [path]: main });
    if (!layoutWrite.ok) return layoutWrite;
    paths.push(path);
  }
  if (page.system.attachment?.mainPinEnabled !== message.enabled) {
    const path = "system.attachment.mainPinEnabled";
    const write = await commitDirectWrite({ pages: [[page, { [path]: message.enabled }]] });
    if (!write.ok) {
      return paths.length
        ? partialOutcome(write.failed?.reason ?? "writeFailed", paths, [path])
        : rejectedOutcome(write.failed?.reason ?? "writeFailed", { failed: [path] });
    }
    paths.push(path);
  }
  return appliedOutcome(paths, { noteId: page.id, enabled: message.enabled });
}

/** Documented, testable list of the direct pin surface. */
export function directPinCapabilities() {
  return {
    supported: [
      "addCardAnchor", "moveCardAnchor", "removeCardAnchor", "boardPinAction",
      "setMainPinEnabled"
    ],
    refused: ["attachedPinUnsupported", "undoPinChange"]
  };
}
