/**
 * Shared guarded direct-object writes for loose pins, labels, stamps and pin links.
 *
 * Every write acquires one keyed layout membership claim, rechecks the immutable affected base
 * and locks on the fresh authoritative snapshot, re-plans against that snapshot and commits one
 * narrow keyed layout update that also removes its own claim key. Disjoint member sets coexist;
 * overlapping CRUD, board geometry and undo conflict cooperatively.
 */

import {
  DEFAULT_STAMP_CORNER, attachedStampIds, isStampCorner, stampUrl
} from "../stamps.mjs";
import {
  MAX_LABEL_TEXT_LENGTH, clampLabelCoordinate, clampLabelSize, planLabelPatch,
  sanitizeLabelColor
} from "../board/labels.mjs";
import { hasOwnEntry, isSafeLabelId, own } from "../board/keys.mjs";
import { placeNewMember, resolvePlacement } from "../visual-boards.mjs";
import { t } from "../i18n.mjs";
import { DOCUMENT_ID_RE, MODULE_ID, layoutPage, sharedWorldWritable } from "./core.mjs";
import { directFailureReason } from "./direct-persistence.mjs";
import { notifyUser } from "./transport.mjs";
import { sameGuardValue } from "./direct-board-guard.mjs";
import { commitGuardedMembership } from "./direct-membership.mjs";

const LABEL_PATH_PREFIX = "labels.";

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function sameValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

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

function unmetChanges(document, changes) {
  const unmet = [];
  for (const [path, value] of Object.entries(changes)) {
    const state = pathState(document ?? {}, path);
    if (path.split(".").at(-1).startsWith("-=")) {
      if (state.present) unmet.push(path);
      continue;
    }
    if (!state.present || !sameValue(state.value, value)) unmet.push(path);
  }
  return unmet;
}

export function objectApplied(applied, extra = {}) {
  return {
    type: "pinWrite", ok: true, status: "applied",
    applied: [...applied], failed: [], reason: null, ...extra
  };
}

export function objectRejected(reason, { applied = [], failed = [], ...extra } = {}) {
  return {
    type: "pinWrite", ok: false, status: "rejected",
    applied: [...applied], failed: [...failed], reason, ...extra
  };
}

function objectPartial(reason, applied, failed, extra = {}) {
  return {
    type: "pinWrite", ok: false, status: "partial",
    applied: [...applied], failed: [...failed], reason, ...extra
  };
}

/**
 * Commit one narrow keyed layout mutation through a guarded membership claim while preserving the
 * pin writer's observable partial/rejected outcome contract. The claim key is part of the same
 * final update when the write succeeds; cancellation/error releases only this operation's claim.
 */
export async function commitGuardedObjectWrite({
  shared, layout, actorId, members, boardIds = [], base = null, lockNoteIds = [],
  operation = null, validate, apply = null, verify = null
} = {}) {
  let plannedChanges = null;
  const result = await commitGuardedMembership({
    shared, layout, actorId, members, boardIds, base, lockNoteIds, operation,
    validate: async input => {
      const validation = await validate(input);
      if (validation?.ok === true && isPlainObject(validation.changes)) {
        plannedChanges = validation.changes;
      }
      return validation;
    },
    apply, verify
  }).catch(error => ({ ok: false, thrown: error }));
  if (result.thrown) {
    if (apply) return objectRejected(directFailureReason(result.thrown));
    const changes = plannedChanges ?? {};
    const paths = Object.keys(changes);
    const unmet = unmetChanges(layout, changes);
    const landed = paths.filter(path => !unmet.includes(path));
    const reason = directFailureReason(result.thrown);
    if (paths.length && unmet.length && landed.length) {
      return objectPartial(reason, landed, unmet);
    }
    if (paths.length && !unmet.length) {
      return objectApplied(paths, { recovered: true });
    }
    return objectRejected(reason, { failed: paths });
  }
  if (apply) {
    if (result.ok) return result;
    if (result.details || result.result) return result;
    return result;
  }
  if (result.ok) {
    if (result.changed === false || result.plan?.noOp) {
      return objectApplied([], { noOp: true });
    }
    const changes = result.plan?.changes ?? plannedChanges ?? {};
    return objectApplied(Object.keys(changes));
  }
  if (result.reason === "rejected" || result.reason === "unverified") {
    const changes = plannedChanges ?? {};
    const paths = Object.keys(changes);
    const unmet = unmetChanges(layout, changes);
    const landed = paths.filter(path => !unmet.includes(path));
    if (paths.length && unmet.length && landed.length) {
      return objectPartial("uncertain", landed, unmet);
    }
    if (result.reason === "rejected") {
      return objectRejected("uncertain", { failed: paths });
    }
  }
  return objectRejected(result.reason ?? "rejected");
}

/* ------------------------------------------------------------------------------------------------
 * Direct labels and attached stamps
 * ---------------------------------------------------------------------------------------------- */

function labelWrite(ok, fields = {}) {
  return {
    ...fields,
    type: "labelWrite",
    ok,
    status: ok ? "applied" : "rejected",
    applied: ok ? [...(fields.applied ?? [])] : [],
    failed: ok ? [] : [...(fields.failed ?? [])],
    reason: ok ? null : (fields.reason ?? "rejected")
  };
}

function freshLabelId(labels) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const id = foundry.utils.randomID();
    if (isSafeLabelId(id) && !hasOwnEntry(labels, id)) return id;
  }
  return null;
}

function directLabelInput(message) {
  const stamp = message?.stamp ?? "";
  const noteId = message?.noteId ?? "";
  if (stamp !== "" && !stampUrl(stamp)) return { ok: false, reason: "invalidStamp" };
  if (noteId !== "") {
    if (!stamp || typeof noteId !== "string" || !DOCUMENT_ID_RE.test(noteId)) {
      return { ok: false, reason: "invalidNote" };
    }
  }
  if (message?.text !== undefined && typeof message.text !== "string") {
    return { ok: false, reason: "invalidText" };
  }
  const x = message?.x === undefined ? 0 : message.x;
  const y = message?.y === undefined ? 0 : message.y;
  const size = message?.size === undefined ? 14 : message.size;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(size)) {
    return { ok: false, reason: "invalidCoordinates" };
  }
  const color = sanitizeLabelColor(message?.color);
  if (color === null) return { ok: false, reason: "invalidColor" };
  if (message?.corner !== undefined && (!noteId || !isStampCorner(message.corner))) {
    return { ok: false, reason: "invalidCorner" };
  }
  return {
    ok: true,
    stamp,
    noteId,
    text: stamp ? "" : (message?.text ?? t("JN.Label.Default")).slice(0, MAX_LABEL_TEXT_LENGTH),
    x, y, size, color
  };
}

/** Build the exact keyed label changes from one authoritative layout snapshot. */
function planLabelAdd(system, input, labelId, senderUserId) {
  const labels = isPlainObject(system?.labels) ? system.labels : {};
  if (!isSafeLabelId(labelId)) return { ok: false, reason: "labelIdUnavailable" };
  const [existingRaw, ...duplicateRaw] = attachedStampIds(labels, input.noteId);
  const existingId = isSafeLabelId(existingRaw) ? existingRaw : null;
  const duplicates = duplicateRaw.filter(isSafeLabelId);
  if (hasOwnEntry(labels, labelId) && (!input.noteId || existingId !== labelId)) {
    return { ok: false, reason: "labelIdUnavailable" };
  }
  if (input.noteId && existingId && existingId !== labelId) {
    // A planned new stamp cannot silently adopt another client's created stamp row.
    return { ok: false, reason: "stale" };
  }
  let boardId = null;
  if (!input.noteId) {
    boardId = placeNewMember(system?.subBoards,
      { x: clampLabelCoordinate(input.x), y: clampLabelCoordinate(input.y) },
      "labels", input.boardId);
    if (!boardId) return { ok: false, reason: "invalidDestination" };
  }
  const existingLabel = existingId ? own(labels, existingId) : null;
  if (existingId && !isPlainObject(existingLabel)) {
    return { ok: false, reason: "invalidLabel" };
  }
  const corner = existingId
    ? (existingLabel?.corner ?? DEFAULT_STAMP_CORNER) : DEFAULT_STAMP_CORNER;
  const changes = {
    ...Object.fromEntries(duplicates.map(id => [`system.labels.-=${id}`, null])),
    [`system.labels.${labelId}`]: {
      boardId: boardId ?? "",
      text: input.text,
      x: clampLabelCoordinate(input.x),
      y: clampLabelCoordinate(input.y),
      size: clampLabelSize(input.size),
      color: input.color,
      stamp: input.stamp,
      noteId: input.noteId,
      corner
    }
  };
  return {
    ok: true,
    changes,
    boardId,
    labelId,
    removedLabelIds: duplicates,
    affectedLabelIds: [labelId, ...duplicates]
  };
}

function labelAddPlanFor(system, input, labelId, senderUserId) {
  const labels = isPlainObject(system?.labels) ? system.labels : {};
  // The first attempt chooses the id. A retry against fresh state keeps the same id only when
  // no peer stamp row appeared; otherwise planning refuses stale before any write.
  const [existingRaw] = attachedStampIds(labels, input.noteId);
  const existingId = isSafeLabelId(existingRaw) ? existingRaw : null;
  const effectiveId = input.noteId && existingId ? existingId : labelId;
  if (existingId && existingId !== labelId) return { ok: false, reason: "stale" };
  return planLabelAdd(system, input, effectiveId, senderUserId);
}

export async function handleDirectAddLabel(shared, message, senderUserId) {
  if (!sharedWorldWritable(shared)) {
    return labelWrite(false, { reason: "incompatible" });
  }
  const layout = layoutPage(shared);
  if (!layout) {
    if (message?.stamp) notifyUser(senderUserId, t("JN.Stamp.SaveFailed"));
    return labelWrite(false, { reason: "missingLayout" });
  }
  const input = directLabelInput(message);
  if (!input.ok) return labelWrite(false, { reason: input.reason });
  if (input.noteId) {
    const note = shared.pages.get(input.noteId);
    if (!note || note.type !== `${MODULE_ID}.note` || note.system.deleted) {
      return labelWrite(false, { reason: "missingNote" });
    }
  }
  const labels = isPlainObject(layout.system?.labels) ? layout.system.labels : {};
  const existingRaw = input.noteId
    ? attachedStampIds(labels, input.noteId).find(isSafeLabelId) ?? null : null;
  const labelId = existingRaw ?? freshLabelId(labels);
  if (!labelId) return labelWrite(false, { reason: "labelIdUnavailable" });
  const localPlan = labelAddPlanFor(layout.system ?? {}, input, labelId, senderUserId);
  if (!localPlan.ok) return labelWrite(false, { reason: localPlan.reason });
  const members = [
    ...(input.noteId ? [{ kind: "cards", id: input.noteId }] : []),
    ...localPlan.affectedLabelIds.map(id => ({ kind: "labels", id }))
  ];
  const result = await commitGuardedObjectWrite({
    shared, layout, actorId: senderUserId, members,
    boardIds: localPlan.boardId ? [localPlan.boardId] : [],
    lockNoteIds: input.noteId ? [input.noteId] : [],
    validate: async ({ freshSystem }) => {
      const freshPlan = planLabelAdd(freshSystem ?? {}, input, labelId, senderUserId);
      if (!freshPlan.ok) return freshPlan;
      if (!sameGuardValue(freshPlan.changes, localPlan.changes)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, changes: freshPlan.changes, plan: { ...freshPlan } };
    }
  });
  if (!result.ok) return labelWrite(false, result);
  return labelWrite(true, {
    ...result,
    labelId,
    affectedLabelIds: localPlan.affectedLabelIds,
    removedLabelIds: localPlan.removedLabelIds
  });
}

function planLabelUpdate(system, input) {
  const labelId = input.labelId;
  if (!isSafeLabelId(labelId)) return { ok: false, reason: "invalidLabelId" };
  const labels = isPlainObject(system?.labels) ? system.labels : {};
  if (!hasOwnEntry(labels, labelId)) return { ok: false, reason: "missingLabel" };
  const label = own(labels, labelId);
  if (!isPlainObject(label)) return { ok: false, reason: "invalidLabel" };
  const patch = planLabelPatch(input.message, {
    validateCorner: corner =>
      !!label.noteId && !!stampUrl(label.stamp) && isStampCorner(corner)
  });
  if (!patch) return { ok: false, reason: "invalidLabelFields" };
  if (!label.noteId && (Object.hasOwn(patch, "x") || Object.hasOwn(patch, "y"))) {
    if (label.boardId) {
      const boardId = resolvePlacement(system?.subBoards,
        { x: patch.x ?? label.x, y: patch.y ?? label.y },
        label.boardId, input.message.boardId);
      if (!boardId) return { ok: false, reason: "invalidDestination" };
      patch.boardId = boardId;
    } else if (typeof label.boardId === "string" && label.boardId !== "") {
      return { ok: false, reason: "invalidDestination" };
    }
    // Intentionally unassigned labels keep their unassigned placement when moved.
  }
  const changes = Object.fromEntries(Object.entries(patch)
    .map(([field, value]) => [`system.labels.${labelId}.${field}`, value]));
  const boardIds = [];
  if (typeof label.boardId === "string" && label.boardId) boardIds.push(label.boardId);
  if (patch.boardId) boardIds.push(patch.boardId);
  return {
    ok: true, changes, label: cloneJson(label), labelId,
    boardId: patch.boardId ?? null, boardIds
  };
}

export async function handleDirectUpdateLabel(shared, message, senderUserId) {
  if (!sharedWorldWritable(shared)) {
    return labelWrite(false, { reason: "incompatible" });
  }
  const layout = layoutPage(shared);
  if (!layout) return labelWrite(false, { reason: "missingLayout" });
  if (typeof message?.labelId !== "string") {
    return labelWrite(false, { reason: "invalidLabelId" });
  }
  const localPlan = planLabelUpdate(layout.system ?? {}, {
    labelId: message.labelId, message
  });
  if (!localPlan.ok) return labelWrite(false, { reason: localPlan.reason });
  const noteId = localPlan.label.noteId;
  if (noteId && (typeof noteId !== "string" || !DOCUMENT_ID_RE.test(noteId))) {
    return labelWrite(false, { reason: "invalidNote" });
  }
  const members = [
    ...(noteId ? [{ kind: "cards", id: noteId }] : []),
    { kind: "labels", id: localPlan.labelId }
  ];
  const result = await commitGuardedObjectWrite({
    shared, layout, actorId: senderUserId, members,
    boardIds: localPlan.boardIds,
    lockNoteIds: noteId ? [noteId] : [],
    validate: async ({ freshSystem }) => {
      const freshPlan = planLabelUpdate(freshSystem ?? {}, {
        labelId: message.labelId, message
      });
      if (!freshPlan.ok) return freshPlan;
      if (!sameGuardValue(freshPlan.label, localPlan.label)
          || !sameGuardValue(freshPlan.changes, localPlan.changes)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, changes: freshPlan.changes, plan: { ...freshPlan } };
    }
  });
  if (!result.ok) return labelWrite(false, result);
  return labelWrite(true, { ...result, labelId: localPlan.labelId });
}

function planLabelRemove(system, labelId) {
  if (!isSafeLabelId(labelId)) return { ok: false, reason: "invalidLabelId" };
  const labels = isPlainObject(system?.labels) ? system.labels : {};
  if (!hasOwnEntry(labels, labelId)) return { ok: false, reason: "missingLabel" };
  const label = own(labels, labelId);
  if (!isPlainObject(label)) return { ok: false, reason: "invalidLabel" };
  const ids = label.noteId && stampUrl(label.stamp)
    ? attachedStampIds(labels, label.noteId).filter(isSafeLabelId)
    : [labelId];
  const changes = Object.fromEntries(ids.map(id => [`system.labels.-=${id}`, null]));
  const members = [
    ...(label.noteId ? [{ kind: "cards", id: label.noteId }] : []),
    ...ids.map(id => ({ kind: "labels", id }))
  ];
  return {
    ok: true, changes, label: cloneJson(label), labelId, ids, members,
    noteId: typeof label.noteId === "string" && label.noteId ? label.noteId : null,
    boardIds: typeof label.boardId === "string" && label.boardId ? [label.boardId] : []
  };
}

export async function handleDirectRemoveLabel(shared, message, senderUserId) {
  if (!sharedWorldWritable(shared)) {
    return labelWrite(false, { reason: "incompatible" });
  }
  const layout = layoutPage(shared);
  if (!layout) return labelWrite(false, { reason: "missingLayout" });
  if (typeof message?.labelId !== "string") {
    return labelWrite(false, { reason: "invalidLabelId" });
  }
  const localPlan = planLabelRemove(layout.system ?? {}, message.labelId);
  if (!localPlan.ok) return labelWrite(false, { reason: localPlan.reason });
  if (localPlan.noteId && !DOCUMENT_ID_RE.test(localPlan.noteId)) {
    return labelWrite(false, { reason: "invalidNote" });
  }
  const result = await commitGuardedObjectWrite({
    shared, layout, actorId: senderUserId, members: localPlan.members,
    boardIds: localPlan.boardIds,
    lockNoteIds: localPlan.noteId ? [localPlan.noteId] : [],
    validate: async ({ freshSystem }) => {
      const freshPlan = planLabelRemove(freshSystem ?? {}, message.labelId);
      if (!freshPlan.ok) return freshPlan;
      if (!sameGuardValue(freshPlan.label, localPlan.label)
          || !sameGuardValue(freshPlan.changes, localPlan.changes)) {
        return { ok: false, reason: "stale" };
      }
      return { ok: true, changes: freshPlan.changes, plan: { ...freshPlan } };
    }
  });
  if (!result.ok) return labelWrite(false, result);
  return labelWrite(true, {
    ...result, labelId: localPlan.labelId, removedLabelIds: localPlan.ids
  });
}
