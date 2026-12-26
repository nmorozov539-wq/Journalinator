/**
 * Per-client canvas history for direct-mode (GM-free) shared writes.
 *
 * Direct mode has no authoritative GM queue, so a shared canvas history cannot be stored on an
 * authority. Each client keeps its own in-memory stack for the writes *it* confirmed. The stack
 * is keyed by world, user and shared container, so two users (or a user with two separate
 * clients) never see or spend each other's steps. The private workspace keeps its existing
 * owner-local history and is deliberately not touched by this module.
 *
 * ## Recording boundary
 *
 * `beginDirectHistory(message, …)` captures the narrow values a command may change. The caller
 * runs the normal direct dispatcher and then calls `finishDirectHistory(token, result, …)`. Only
 * a confirmed write records an entry:
 *
 * - `false`/`null`, a `*Rejected`/`*Denied`/`*Partial` typed result and a thrown handler all
 *   discard the token, so a refused or half-durable write creates no undo step;
 * - an untyped `undefined`/`true` result (the existing card/label handlers) is confirmed by the
 *   captured values actually changing.
 *
 * The captured values are the exact keyed paths the direct command writes: card fields, one
 * label key, one card key, `deleted`, or keyed link/tombstone/anchor keys. No whole array/map or
 * snapshot is ever recorded or written back.
 *
 * ## Replay safety
 *
 * Before an Undo/Redo applies anything, every affected key must still equal the recorded
 * after-state (Undo) or before-state (Redo). One mismatch refuses the *whole* step with the
 * existing stale notice and keeps it on the stack. Writes then use the same narrow keyed paths;
 * a later, unrelated peer change is never overwritten.
 */

import { canvasWriteGroup, sameHistory } from "./canvas-history.mjs";
import { MODULE_ID } from "./store/write-mode.mjs";
import { directModeWritable } from "./store/direct-permissions.mjs";
import { isSafeObjectKey } from "./board/keys.mjs";
import { preflightHistoryPlacement } from "./board/history-placement.mjs";
import { applyFoundryChanges, readLinks } from "./board/link-store.mjs";
import { endpointPinRef, routePinRef } from "./board/pin-merge.mjs";
import { planBoardAction } from "./visual-boards.mjs";
import {
  captureLayoutBinding, deskBindingDeclared, deskBindingIdentity, resolveLayoutContext,
  verifyLayoutBinding
} from "./store/desk-binding.mjs";
import { allSharedNoteList, layoutPage, sharedWorldWritable } from "./socket/core.mjs";
import { DIRECT_ATTACHMENT_FIELDS } from "./socket/direct-attachment.mjs";
import { directEditBlocked } from "./socket/direct-editor.mjs";
import { routeUndoLinkTargets } from "./socket/handlers/routes.mjs";
import {
  acquireBoardGeometryReservation, boardGeometryNow, historyTouchesBoardGeometry,
  releaseBoardGeometryReservation, retryBoardReservationAfterConflict,
  verifyBoardReservation, waitBoardGeometryBackoff, BOARD_GEOMETRY_MAX_ATTEMPTS
} from "./socket/direct-board-guard.mjs";
import {
  captureMembershipBase, commitGuardedMembership, historyAffectedBoardIds,
  historyMemberIdentities
} from "./socket/direct-membership.mjs";
import { readDirectSharedPages, resolveDirectPageFromRead } from "./socket/direct-page-read.mjs";
import { assertUnlocked } from "./edit-session.mjs";
import { t } from "./i18n.mjs";
import {
  appearanceReplayUpdates, checkAppearanceReplay, historyGroupId, isAppearanceChange,
  setDirectAppearanceHistoryRecorder, verifyAppearanceReplay
} from "./direct-history-appearance.mjs";

/** Commands whose confirmed direct write is reversible through this module. */
export const DIRECT_HISTORY_TYPES = Object.freeze([
  "moveCard", "moveCards", "layoutMotion", "setCardSizing", "setCardLayers",
  "visualBoard",
  "addLabel", "updateLabel", "removeLabel",
  "deleteNote", "deleteNotes", "restoreNote", "setNoteAttachment",
  "createLink", "updateLink", "deleteLink",
  "routeNoteOnLink", "undoRouteSplit", "detachRouteNote", "clearThreadPins",
  "addCardAnchor", "moveCardAnchor", "removeCardAnchor", "boardPinAction", "deletePins",
  "createNote", "clipboardPasteShared", "clipboardMoveShared", "clipboardRemoveShared",
  "saveNoteAppearance"
]);

const TRACKED = new Set(DIRECT_HISTORY_TYPES);
/** Types whose handlers return their exact keyed historyChanges instead of probe diffs. */
const EXPLICIT_HISTORY_TYPES = new Set(["deletePins", "clipboardRemoveShared"]);
const ATTACHMENT_FIELDS = new Set(DIRECT_ATTACHMENT_FIELDS);
const NOTE_SKIN_FIELDS = Object.freeze(["paper", "font", "torn", "backgroundImage", "tiltSeed"]);
const HISTORY_LIMIT = 100;
/** Same bound as the shared write handlers; a refused oversized batch captures nothing. */
const MAX_HISTORY_MEMBERS = 50;

const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const safeId = value => isSafeObjectKey(value);
const plainObject = value => !!value && typeof value === "object" && !Array.isArray(value);

function systemOf(shared, target, noteId) {
  if (target === "layout") return layoutPage(shared)?.system ?? null;
  const page = shared?.pages?.get(noteId);
  return page?.type?.endsWith(".note") ? page.system : null;
}

function readPath(system, path) {
  let value = system;
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}

const fieldProbe = (target, noteId, path) => ({ kind: "value", target, noteId, path });
const anchorsProbe = (noteId, anchorId = null) => ({ kind: "anchors", noteId, anchorId });
const mapProbe = (map, ids = null) => ({ kind: "map", map, ids });
const labelsProbe = filter => ({ kind: "labels", filter });
const linkProbe = (noteId, mode, linkId = null, targetId = null) =>
  ({ kind: "link", noteId, mode, linkId, targetId });
const anchorsPruneProbe = () => ({ kind: "anchorsPrune" });

function cardFields(noteId, ...fields) {
  return fields.map(field => fieldProbe("layout", null, `cards.${noteId}.${field}`));
}

/**
 * Link writes may create or prune anchors on the endpoints and on route-waypoint cards. Those
 * anchor registries are separate keyed maps, so record each affected card at key granularity.
 */
function linkAnchorProbes(sourceId, link) {
  const probes = [];
  const seen = new Set();
  const add = noteId => {
    if (!safeId(noteId) || seen.has(noteId) || probes.length >= 25) return;
    seen.add(noteId);
    probes.push(anchorsProbe(noteId));
  };
  add(sourceId);
  add(link?.targetId);
  for (const entry of Array.isArray(link?.routeAnchors) ? link.routeAnchors : []) {
    add(entry?.noteId);
  }
  return probes;
}

/**
 * Narrow probe list for one command. Returning `null` means the command is either untracked or
 * already invalid before the dispatcher sees it; no token is captured in that case.
 */
function probesFor(message, shared, userId) {
  if (!message || !TRACKED.has(message.type)) return null;
  // The sender id is part of the link/anchor identity but not needed for capture; keep the
  // parameter so callers cannot accidentally record another user's command in this stack.
  if (!userId) return null;
  switch (message.type) {
    case "clipboardMoveShared": {
      const probes = [];
      for (const noteId of message.noteIds ?? []) {
        if (!safeId(noteId)) return null;
        probes.push(...cardFields(noteId, "x", "y", "autoSizeOrigin", "boardId"));
      }
      for (const pinId of message.freePinIds ?? []) {
        if (!safeId(pinId)) return null;
        for (const field of ["x", "y", "boardId"])
          probes.push(fieldProbe("layout", null, `pins.${pinId}.${field}`));
      }
      return probes;
    }
    case "moveCard": {
      if (!safeId(message.noteId)) return null;
      return cardFields(message.noteId, "x", "y", "autoSizeOrigin", "boardId");
    }
    case "moveCards": {
      if (!Array.isArray(message.moves) || !message.moves.length
          || message.moves.length > MAX_HISTORY_MEMBERS) return null;
      const probes = [];
      for (const move of message.moves) {
        if (!safeId(move?.noteId)) return null;
        probes.push(...cardFields(move.noteId, "x", "y", "autoSizeOrigin", "boardId"));
      }
      return probes;
    }
    case "layoutMotion": {
      if (!Array.isArray(message.motions) || !message.motions.length
          || message.motions.length > MAX_HISTORY_MEMBERS) return null;
      const probes = [];
      for (const motion of message.motions) {
        if (!safeId(motion?.id) || !['cards','pins','labels'].includes(motion.kind)) return null;
        if (motion.kind === 'cards') probes.push(...cardFields(motion.id, 'x', 'y', 'autoSizeOrigin', 'boardId'));
        else for (const field of ['x','y','boardId'])
          probes.push(fieldProbe('layout', null, `${motion.kind}.${motion.id}.${field}`));
      }
      return probes;
    }
    case "setCardSizing": {
      if (!safeId(message.noteId)) return null;
      return cardFields(message.noteId, "sizing", "autoSizeOrigin", "x", "y", "boardId");
    }
    case "setCardLayers": {
      if (!Array.isArray(message.entries) || !message.entries.length
          || message.entries.length > MAX_HISTORY_MEMBERS) return null;
      const probes = [];
      for (const entry of message.entries) {
        if (!safeId(entry?.noteId)) return null;
        probes.push(...cardFields(entry.noteId, "layer"));
      }
      return probes;
    }
    case "visualBoard": {
      if (!safeId(message.id) || typeof message.action !== "string") return null;
      const layout = layoutPage(shared);
      if (!layout) return null;
      const plan = planBoardAction(layout.system, message, userId);
      if (!plan) return null;
      if (message.action === "create" || message.action === "delete") {
        // One keyed board object is the narrow create/delete capture; field-level probes keep
        // move/resize/rename from overwriting unrelated board fields on replay.
        return [fieldProbe("layout", null, `subBoards.${message.id}`)];
      }
      const probes = [];
      for (const key of Object.keys(plan.patch)) {
        if (key.includes(".-=")) return null;
        probes.push(fieldProbe("layout", null, key));
      }
      return probes.length ? probes : null;
    }
    case "addLabel": {
      const noteId = typeof message.noteId === "string" ? message.noteId : "";
      if (noteId && !safeId(noteId)) return null;
      if (!noteId) return [labelsProbe({ newOnly: true })];
      return [labelsProbe({ noteId, stamp: message.stamp ?? "" })];
    }
    case "updateLabel": {
      if (!safeId(message.labelId)) return null;
      return [labelsProbe({ labelId: message.labelId })];
    }
    case "removeLabel": {
      if (!safeId(message.labelId)) return null;
      const label = layoutPage(shared)?.system?.labels?.[message.labelId];
      if (!label) return null;
      return [labelsProbe({
        labelId: message.labelId,
        noteId: label.noteId ?? "",
        stamp: label.stamp ?? ""
      })];
    }
    case "setNoteAttachment": {
      const noteIds = message.noteIds;
      if (!Array.isArray(noteIds) || !noteIds.length || noteIds.length > MAX_HISTORY_MEMBERS) {
        return null;
      }
      const fields = message.fields;
      if (!plainObject(fields)) return null;
      const fieldNames = Object.keys(fields);
      if (!fieldNames.length || fieldNames.some(field => !ATTACHMENT_FIELDS.has(field))) return null;
      const probes = [];
      const seen = new Set();
      for (const noteId of noteIds) {
        if (!safeId(noteId)) return null;
        if (seen.has(noteId)) continue;
        seen.add(noteId);
        for (const field of fieldNames) {
          probes.push(fieldProbe("note", noteId, `attachment.${field}`));
        }
      }
      return probes.length ? probes : null;
    }
    case "saveNoteAppearance": {
      if (!safeId(message.noteId)) return null;
      return [
        fieldProbe("note", message.noteId, "layout"),
        ...NOTE_SKIN_FIELDS.map(field => fieldProbe("note", message.noteId, `skin.${field}`))
      ];
    }
    case "routeNoteOnLink": {
      if (!safeId(message.sourceId) || !safeId(message.noteId)
          || !safeId(message.linkId)) return null;
      const sourcePage = shared.pages.get(message.sourceId);
      const existing = readLinks(sourcePage).find(link => link.id === message.linkId);
      if (!existing) return null;
      if (message.mode === "route") {
        return [linkProbe(message.sourceId, "existing", existing.id)];
      }
      if (message.mode === "split") {
        if (!safeId(existing.targetId)) return null;
        return [
          linkProbe(message.sourceId, "delete", existing.id),
          linkProbe(message.sourceId, "new", null, message.noteId),
          linkProbe(message.noteId, "new", null, existing.targetId),
          anchorsPruneProbe()
        ];
      }
      return null;
    }
    case "undoRouteSplit": {
      const targets = routeUndoLinkTargets(message.undoId, userId);
      if (!targets?.length || targets.length > 64) return null;
      if (targets.some(target => !safeId(target.noteId) || !safeId(target.linkId))) return null;
      return targets.map(target => linkProbe(target.noteId, "key", target.linkId));
    }
    case "detachRouteNote": {
      if (!safeId(message.sourceId) || !safeId(message.linkId)) return null;
      const page = shared.pages.get(message.sourceId);
      const existing = readLinks(page).find(link => link.id === message.linkId);
      if (!existing) return null;
      return [linkProbe(message.sourceId, "existing", existing.id)];
    }
    case "clearThreadPins": {
      if (!safeId(message.noteId) || !safeId(message.linkId)) return null;
      const page = shared.pages.get(message.noteId);
      const existing = readLinks(page).find(link => link.id === message.linkId);
      if (!existing) return null;
      return [linkProbe(message.noteId, "existing", existing.id)];
    }
    case "deleteNote":
    case "restoreNote": {
      if (!safeId(message.noteId)) return null;
      return [
        fieldProbe("note", message.noteId, "deleted"),
        fieldProbe("layout", null, `cards.${message.noteId}`)
      ];
    }
    case "deleteNotes": {
      if (!Array.isArray(message.noteIds) || !message.noteIds.length
          || message.noteIds.length > MAX_HISTORY_MEMBERS) return null;
      const probes = [];
      const seen = new Set();
      for (const noteId of message.noteIds) {
        if (!safeId(noteId) || seen.has(noteId)) return null;
        seen.add(noteId);
        probes.push(fieldProbe("note", noteId, "deleted"));
        probes.push(fieldProbe("layout", null, `cards.${noteId}`));
      }
      return probes;
    }
    case "addCardAnchor":
    case "moveCardAnchor":
    case "removeCardAnchor": {
      if (!safeId(message.noteId)) return null;
      const probes = [anchorsProbe(message.noteId, message.anchorId ?? null)];
      if (message.type === "removeCardAnchor") probes.push(mapProbe("pinLinks"));
      return probes;
    }
    case "boardPinAction": {
      const action = message.action;
      if (!action || typeof action !== "object") return null;
      if (action.type === "move" && action.ref?.startsWith("n:")) {
        const parts = action.ref.split(":");
        if (parts.length === 3 && safeId(parts[1]) && safeId(parts[2])
            && action.noteId === parts[1]) return [anchorsProbe(parts[1], parts[2])];
      }
      if (action.type === "path") {
        return [mapProbe("pins"), mapProbe("pinLinks")];
      }
      if (["add", "move", "delete"].includes(action.type)) {
        const probes = [mapProbe("pins")];
        if (action.type !== "delete") return probes;
        probes.push(mapProbe("pinLinks"));
        if (action.ref?.startsWith("n:")) {
          const [, noteId, anchorId] = action.ref.split(":");
          if (safeId(noteId) && safeId(anchorId)) probes.push(anchorsProbe(noteId, anchorId));
          for (const page of allSharedNoteList(shared)) {
            for (const link of readLinks(page)) {
              const sourceHit = endpointPinRef(link, page.id, "source") === action.ref;
              const targetHit = endpointPinRef(link, link.targetId, "target") === action.ref;
              if (sourceHit || targetHit) probes.push(linkProbe(page.id, "delete", link.id));
              else if ((link.routeAnchors ?? []).some(entry => routePinRef(entry) === action.ref)) {
                probes.push(linkProbe(page.id, "existing", link.id));
              }
            }
          }
        }
        return probes;
      }
      if (["connect", "updateLink", "deleteLink"].includes(action.type)) {
        return [mapProbe("pinLinks")];
      }
      return null;
    }
    case "createLink": {
      if (!safeId(message.sourceId) || !safeId(message.targetId)) return null;
      const sourcePage = shared.pages.get(message.sourceId);
      const existing = readLinks(sourcePage).find(link => link.targetId === message.targetId);
      return [
        linkProbe(message.sourceId, existing ? "existing" : "new", existing?.id ?? null,
          message.targetId),
        ...linkAnchorProbes(message.sourceId,
          existing ?? { targetId: message.targetId, routeAnchors: [] })
      ];
    }
    case "updateLink": {
      if (!safeId(message.noteId) || !safeId(message.linkId)) return null;
      const page = shared.pages.get(message.noteId);
      const existing = readLinks(page).find(link => link.id === message.linkId);
      if (!existing) return null;
      return [
        linkProbe(message.noteId, "existing", existing.id),
        ...linkAnchorProbes(message.noteId, existing)
      ];
    }
    case "deleteLink": {
      if (!safeId(message.noteId) || !safeId(message.linkId)) return null;
      const page = shared.pages.get(message.noteId);
      const existing = readLinks(page).find(link => link.id === message.linkId);
      if (!existing) return null;
      return [
        linkProbe(message.noteId, "delete", existing.id),
        ...linkAnchorProbes(message.noteId, existing)
      ];
    }
    default:
      return null;
  }
}

function anchorsPruneMap(shared) {
  const cards = layoutPage(shared)?.system?.cards ?? {};
  const result = {};
  for (const [noteId, card] of Object.entries(cards)) {
    if (!safeId(noteId) || !card?.anchors || typeof card.anchors !== "object") continue;
    const anchors = {};
    for (const [anchorId, anchor] of Object.entries(card.anchors)) {
      if (safeId(anchorId)) anchors[anchorId] = clone(anchor);
    }
    if (Object.keys(anchors).length) result[noteId] = anchors;
  }
  return result;
}

function readProbe(shared, probe) {
  if (probe.kind === "value") {
    return clone(readPath(systemOf(shared, probe.target, probe.noteId), probe.path));
  }
  if (probe.kind === "anchors") {
    return clone(layoutPage(shared)?.system?.cards?.[probe.noteId]?.anchors ?? {});
  }
  if (probe.kind === "anchorsPrune") {
    return anchorsPruneMap(shared);
  }
  if (probe.kind === "map") {
    return clone(layoutPage(shared)?.system?.[probe.map] ?? {});
  }
  if (probe.kind === "labels") {
    return { map: clone(layoutPage(shared)?.system?.labels ?? {}) };
  }
  if (probe.kind === "link") {
    const page = shared.pages.get(probe.noteId);
    const links = readLinks(page);
    const ids = links.map(link => link.id);
    const link = probe.mode === "new" ? undefined : links.find(item => item.id === probe.linkId);
    return {
      ids,
      link: clone(link),
      tombstone: probe.linkId
        ? clone(readPath(systemOf(shared, "note", probe.noteId),
          `linkTombstones.${probe.linkId}`))
        : undefined
    };
  }
  return undefined;
}

function change(target, noteId, path, before, after) {
  return { target, noteId, path, before, after };
}

function diffWholeMap(target, noteId, basePath, before, after) {
  const changes = [];
  const ids = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  for (const id of ids) {
    if (!safeId(id)) continue;
    const previous = before?.[id];
    const next = after?.[id];
    if (sameHistory(previous, next)) continue;
    changes.push(change(target, noteId, `${basePath}.${id}`, clone(previous), clone(next)));
  }
  return changes;
}

function diffLinkFields(noteId, linkId, before, after) {
  if (sameHistory(before, after)) return [];
  if (!plainObject(before) || !plainObject(after)) {
    return [change("note", noteId, `linkMap.${linkId}`, clone(before), clone(after))];
  }
  const changes = [];
  const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const field of fields) {
    if (!safeId(field)) continue;
    if (sameHistory(before[field], after[field])) continue;
    changes.push(change("note", noteId, `linkMap.${linkId}.${field}`,
      clone(before[field]), clone(after[field])));
  }
  return changes;
}

function labelMatches(id, value, beforeMap, afterMap, filter) {
  if (filter.labelId) {
    if (id === filter.labelId) return true;
    // A stamp removal also deletes duplicate stamp rows for the same note; a plain label
    // removal touches only its own id.
    if (!filter.stamp) return false;
  }
  if (filter.newOnly) {
    return !Object.hasOwn(beforeMap, id) && Object.hasOwn(afterMap, id);
  }
  const noteId = value?.noteId ?? "";
  const stamp = value?.stamp ?? "";
  return noteId === (filter.noteId ?? "") && stamp === (filter.stamp ?? "");
}

function diffProbe(shared, probe, before, result = null, message = null) {
  if (probe.kind === "value") {
    const after = readPath(systemOf(shared, probe.target, probe.noteId), probe.path);
    return sameHistory(before, after) ? []
      : [change(probe.target, probe.noteId, probe.path, clone(before), clone(after))];
  }
  if (probe.kind === "anchors") {
    const after = layoutPage(shared)?.system?.cards?.[probe.noteId]?.anchors ?? {};
    const changed = diffWholeMap("layout", null, `cards.${probe.noteId}.anchors`, before, after);
    const anchorId = probe.anchorId ?? result?.anchorId;
    return anchorId ? changed.filter(item => item.path.endsWith(`.${anchorId}`)) : changed;
  }
  if (probe.kind === "anchorsPrune") {
    // Route-split anchor cleanup only removes unreferenced minor anchor keys. Record removals
    // from the captured base state only; anchors added later (including peers) never enter it.
    const after = anchorsPruneMap(shared);
    const changes = [];
    for (const [noteId, anchors] of Object.entries(before ?? {})) {
      for (const [anchorId, anchor] of Object.entries(anchors ?? {})) {
        if (Object.hasOwn(after[noteId] ?? {}, anchorId)) continue;
        changes.push(change("layout", null, `cards.${noteId}.anchors.${anchorId}`,
          clone(anchor), undefined));
      }
    }
    return changes;
  }
  if (probe.kind === "map") {
    const after = layoutPage(shared)?.system?.[probe.map] ?? {};
    const changed = diffWholeMap("layout", null, probe.map, before, after);
    const action = message?.action;
    // A pin/anchor deletion may remove several pin links; every changed link belongs to that
    // single removed ref and must be part of the same undo entry.
    if (probe.map === "pinLinks" && action?.type === "delete" && action?.ref) return changed;
    const ids = new Set();
    if (probe.map === "pins") {
      if (result?.pinId) ids.add(result.pinId);
      if (action?.ref?.startsWith("p:")) ids.add(action.ref.slice(2));
      for (const id of result?.pinIds ?? []) ids.add(id);
    } else {
      if (result?.linkId) ids.add(result.linkId);
      if (action?.linkId) ids.add(action.linkId);
      for (const id of result?.linkIds ?? []) ids.add(id);
      for (const id of result?.removedPinLinkIds ?? []) ids.add(id);
    }
    return changed.filter(item => ids.has(item.path.slice(probe.map.length + 1)));
  }
  if (probe.kind === "labels") {
    const after = layoutPage(shared)?.system?.labels ?? {};
    const changes = [];
    const ids = new Set([...Object.keys(before.map), ...Object.keys(after)]);
    const explicit = [
      ...(typeof result?.labelId === "string" ? [result.labelId] : []),
      ...(Array.isArray(result?.affectedLabelIds) ? result.affectedLabelIds : []),
      ...(Array.isArray(result?.removedLabelIds) ? result.removedLabelIds : [])
    ];
    const allowed = explicit.length ? new Set(explicit) : null;
    for (const id of ids) {
      if (!safeId(id)) continue;
      if (allowed && !allowed.has(id)) continue;
      const previous = before.map[id];
      const next = after[id];
      if (sameHistory(previous, next)) continue;
      if (!labelMatches(id, previous ?? next, before.map, after, probe.filter)) continue;
      changes.push(change("layout", null, `labels.${id}`, clone(previous), clone(next)));
    }
    return changes;
  }
  if (probe.kind === "link") {
    const page = shared.pages.get(probe.noteId);
    const links = readLinks(page);
    if (probe.mode === "new") {
      const created = links.find(link => !before.ids.includes(link.id)
        && (!probe.targetId || link.targetId === probe.targetId));
      return created
        ? [change("note", probe.noteId, `linkMap.${created.id}`, undefined, clone(created))]
        : [];
    }
    const after = links.find(link => link.id === probe.linkId);
    if (probe.mode === "existing") {
      return after ? diffLinkFields(probe.noteId, probe.linkId, before.link, after) : [];
    }
    if (probe.mode === "key") {
      const changes = [];
      if (before.link !== undefined && !after) {
        changes.push(change("note", probe.noteId, `linkMap.${probe.linkId}`,
          clone(before.link), undefined));
      } else if (before.link === undefined && after) {
        changes.push(change("note", probe.noteId, `linkMap.${probe.linkId}`,
          undefined, clone(after)));
      } else if (before.link && after) {
        changes.push(...diffLinkFields(probe.noteId, probe.linkId, before.link, after));
      }
      const tombstone = readPath(systemOf(shared, "note", probe.noteId),
        `linkTombstones.${probe.linkId}`);
      if (!sameHistory(before.tombstone, tombstone)) {
        changes.push(change("note", probe.noteId, `linkTombstones.${probe.linkId}`,
          clone(before.tombstone), clone(tombstone)));
      }
      return changes;
    }
    // deleteLink: remove the exact map key and write the tombstone that made the delete durable.
    const changes = [];
    if (before.link !== undefined && !after) {
      changes.push(change("note", probe.noteId, `linkMap.${probe.linkId}`,
        clone(before.link), undefined));
    }
    const tombstone = readPath(systemOf(shared, "note", probe.noteId),
      `linkTombstones.${probe.linkId}`);
    if (!sameHistory(before.tombstone, tombstone)) {
      changes.push(change("note", probe.noteId, `linkTombstones.${probe.linkId}`,
        clone(before.tombstone), clone(tombstone)));
    }
    return changes;
  }
  return [];
}

/** True only for a result the direct dispatcher considers durable/applied. */
function confirmedWrite(result) {
  if (result === false || result === null) return false;
  if (result === true || result === undefined) return true;
  if (typeof result === "string") return !/(Rejected|Denied|Partial|Unavailable)$/.test(result);
  if (result.ok === false) return false;
  if (result.type === "pinWrite" || result.type === "labelWrite") return result.ok === true;
  if (result.type === "clipboardSourceRemoved" || result.type === "noteAppearanceAck") return true;
  if (typeof result.type === "string") return /Applied$/.test(result.type);
  return result.ok === true;
}

/* ------------------------------------------------------------------------------------------------
 * History stacks
 * ---------------------------------------------------------------------------------------------- */

const stacks = new Map();
const subscribers = new Set();

function historyKey(userId, shared) {
  const world = globalThis.game?.world?.id ?? "";
  return `${world}:${userId ?? ""}:${shared?.id ?? ""}:${deskBindingIdentity()}`;
}

function historyFor(userId, shared) {
  if (!userId || !shared?.id) return null;
  const key = historyKey(userId, shared);
  if (!stacks.has(key)) stacks.set(key, createDirectHistory());
  return stacks.get(key);
}

setDirectAppearanceHistoryRecorder(({ changes, userId, shared, group }) => {
  const history = historyFor(userId, shared);
  if (!history) return false;
  return history.record(changes, historyGroupId(group));
});

function notifyChanged() {
  for (const subscriber of [...subscribers]) {
    try { subscriber(); } catch (error) { console.error("Journalinator: direct history listener failed", error); }
  }
}

/** Subscribe to local stack changes so the canvas buttons can refresh their disabled state. */
export function subscribeDirectHistory(listener) {
  if (typeof listener !== "function") return () => {};
  subscribers.add(listener);
  return () => subscribers.delete(listener);
}

const changeKey = item => `${item.target}:${item.noteId ?? ""}:${item.path}`;

function createDirectHistory() {
  const past = [];
  const future = [];
  const pending = [];
  let busy = false;
  let tail = Promise.resolve();

  const state = () => ({ canUndo: !busy && past.length > 0, canRedo: !busy && future.length > 0, busy });

  const api = {
    state,
    clear() {
      if (busy) { pending.push(() => api.clear()); return; }
      past.length = future.length = 0;
      notifyChanged();
    },
    record(changes, group = null) {
      if (busy) {
        const copy = clone(changes);
        pending.push(() => api.record(copy, group));
        return true;
      }
      const incoming = (Array.isArray(changes) ? changes : [])
        .filter(item => item && typeof item.path === "string");
      if (!incoming.length) return false;
      const previous = past.at(-1);
      if (!future.length && previous) {
        const recordedKeys = new Map(previous.changes.map(item => [changeKey(item), item]));
        if (incoming.every(item => {
          const existing = recordedKeys.get(changeKey(item));
          return existing
            && sameHistory(existing.before, item.before)
            && sameHistory(existing.after, item.after);
        })) return true;
      }
      if (group && previous?.group === group && !future.length) {
        const byKey = new Map(previous.changes.map(item => [changeKey(item), item]));
        let compatible = true;
        for (const item of incoming) {
          const existing = byKey.get(changeKey(item));
          if (existing && !sameHistory(existing.after, item.before)) { compatible = false; break; }
        }
        if (compatible) {
          for (const item of incoming) {
            const key = changeKey(item);
            const existing = byKey.get(key);
            if (existing) existing.after = clone(item.after);
            else {
              const copy = clone(item);
              previous.changes.push(copy);
              byKey.set(key, copy);
            }
          }
          previous.changes = previous.changes.filter(item => !sameHistory(item.before, item.after));
          if (!previous.changes.length) past.pop();
          future.length = 0;
          notifyChanged();
          return true;
        }
      }
      past.push({ changes: clone(incoming), group });
      if (past.length > HISTORY_LIMIT) past.shift();
      future.length = 0;
      notifyChanged();
      return true;
    },
    replay(direction, apply) {
      const run = async () => {
        const source = direction === "redo" ? future : past;
        const destination = direction === "redo" ? past : future;
        const entry = source.at(-1);
        if (!entry) return false;
        busy = true;
        notifyChanged();
        try {
          if (await apply(clone(entry.changes), direction === "redo", entry) !== true) return false;
          source.pop();
          destination.push(entry);
          return true;
        } finally {
          busy = false;
          while (pending.length) pending.shift()();
          notifyChanged();
        }
      };
      const result = tail.then(run, run);
      tail = result.catch(() => false);
      return result;
    }
  };
  return api;
}

function applyKeys(path, value) {
  const parts = path.split(".");
  if (value === undefined) {
    const last = parts.pop();
    const parent = parts.length ? `system.${parts.join(".")}` : "system";
    return { [`${parent}.-=${last}`]: null };
  }
  return { [`system.${path}`]: clone(value) };
}

async function applyChanges(shared, changes, forward, {
  reservationReleasePath = null, binding = null
} = {}) {
  const layout = layoutPage(shared);
  if (!layout) throw new Error("missing layout");
  if (binding && !verifyLayoutBinding(binding, { shared, layout, requireWrite: true }).ok) {
    throw new Error("stale layout binding");
  }
  const layoutKeys = {};
  const noteWrites = new Map();
  const noteSystems = new Map();
  const noteMarkers = new Map();
  let layoutSystem = snapshotSystem(layout.system);
  for (const item of changes) {
    const desired = forward ? item.after : item.before;
    if (item.target === "layout") {
      const updates = isAppearanceChange(item)
        ? appearanceReplayUpdates(readPath(layoutSystem, item.path), item.path, desired)
        : { ok: true, changes: applyKeys(item.path, desired) };
      if (!updates.ok) throw new Error("invalid appearance history target");
      Object.assign(layoutKeys, updates.changes);
      layoutSystem = applyFoundryChanges(layoutSystem, updates.changes);
      continue;
    }
    const page = shared.pages.get(item.noteId);
    if (!page) throw new Error("missing note");
    const keys = noteWrites.get(page) ?? {};
    const projected = noteSystems.get(page) ?? snapshotSystem(page.system);
    const updates = isAppearanceChange(item)
      ? appearanceReplayUpdates(readPath(projected, item.path), item.path, desired)
      : { ok: true, changes: applyKeys(item.path, desired) };
    if (!updates.ok) throw new Error("invalid appearance history target");
    Object.assign(keys, updates.changes);
    noteWrites.set(page, keys);
    noteSystems.set(page, applyFoundryChanges(projected, updates.changes));
    if (item.path === "deleted") {
      noteMarkers.set(page, desired ? "trash" : "restore");
    }
  }
  if (reservationReleasePath) layoutKeys[reservationReleasePath] = null;
  const trashPages = [];
  const restorePages = [];
  const plainPages = [];
  for (const [page, keys] of noteWrites) {
    if (!Object.keys(keys).length) continue;
    const marker = noteMarkers.get(page);
    if (marker === "trash") trashPages.push([page, keys]);
    else if (marker === "restore") restorePages.push([page, keys]);
    else plainPages.push([page, keys]);
  }
  const writePages = async pages => {
    for (const [page, keys] of pages) {
      const result = await page.update(keys);
      if (result === null || result === false) throw new Error("uncertain note history write");
    }
  };
  const writeLayout = async () => {
    if (Object.keys(layoutKeys).length) {
      if (binding && !verifyLayoutBinding(binding, { shared, layout, requireWrite: true }).ok) {
        throw new Error("stale layout binding");
      }
      const result = await layout.update(layoutKeys);
      if (result === null || result === false) throw new Error("uncertain layout history write");
    }
  };
  // Trash writes the marker before removing the card; restore writes the card before clearing the
  // marker. A mixed step sets trash markers first, applies one layout update, then clears restore
  // markers. Other operations write their keyed note/link data before layout side effects.
  if (restorePages.length) {
    await writePages(trashPages);
    await writeLayout();
    await writePages(plainPages);
    await writePages(restorePages);
  } else {
    await writePages(trashPages);
    await writePages(plainPages);
    await writeLayout();
  }
}

/** Commands that make new objects: their ids are only known from the reply. */
const CREATES = new Set(["createNote", "clipboardPasteShared"]);

/**
 * History delta for newly created objects. Undo moves new notes to the trash, so text written
 * since is kept, and removes new pins, pin links and labels. Redo puts them all back.
 */
function creationChanges(shared, token, result) {
  // A replayed reply describes objects an earlier call already recorded.
  if (result.replayed) return [];
  const layout = layoutPage(shared);
  let noteIds = [result.noteId];
  let added = {};
  if (token.type === "clipboardPasteShared") {
    noteIds = result.noteIds ?? [];
    const key = `${token.userId}_${token.message.operationId}`;
    added = layout?.flags?.[MODULE_ID]?.clipboardReceipts?.[key]?.hashes ?? {};
  }
  const changes = [];
  const at = Date.now();
  const undoId = globalThis.foundry.utils.randomID();
  for (const noteId of noteIds) {
    const page = safeId(noteId) ? shared.pages.get(noteId) : null;
    const card = layout?.system?.cards?.[noteId];
    if (!page || !card) continue;
    const marker = { at, by: token.userId, lastCard: clone(card), undoId };
    changes.push(change("note", noteId, "deleted", marker, clone(page.system.deleted)));
    changes.push(change("layout", null, `cards.${noteId}`, undefined, clone(card)));
  }
  for (const map of ["labels", "pins", "pinLinks"]) {
    for (const id of Object.keys(added[map] ?? {})) {
      const value = layout?.system?.[map]?.[id];
      if (safeId(id) && value !== undefined)
        changes.push(change("layout", null, `${map}.${id}`, undefined, clone(value)));
    }
  }
  return changes;
}

/**
 * Capture the narrow before-state of a direct command. Returns `null` for untracked commands.
 * The caller must pass the token to `finishDirectHistory` after the dispatcher resolves.
 */
export function beginDirectHistory(message, { shared, userId } = {}) {
  if (!shared || !userId) return null;
  if (CREATES.has(message?.type) || EXPLICIT_HISTORY_TYPES.has(message?.type)) {
    return { type: message.type, message: clone(message), userId,
      sharedId: shared.id, group: canvasWriteGroup(), probes: [], before: [] };
  }
  if (message?.type === "boardPinAction" && (message.action?.type === "merge"
      || message.action?.type === "move" && (message.action?.noteId
        || message.action?.ref?.startsWith("n:"))
        && message.action?.noteId !== message.action?.ref?.split(":")?.[1])) {
    return { type: message.type, message: clone(message), userId,
      sharedId: shared.id, group: canvasWriteGroup(), probes: [], before: [] };
  }
  const probes = probesFor(message, shared, userId);
  if (!probes?.length) return null;
  return {
    type: message.type,
    message: clone(message),
    userId,
    sharedId: shared.id,
    group: canvasWriteGroup(),
    probes,
    before: probes.map(probe => readProbe(shared, probe))
  };
}

/** Record the confirmed delta. Refused/partial/unchanged writes never create an entry. */
export function finishDirectHistory(token, result, { shared, userId, notify } = {}) {
  if (!token || !shared || token.sharedId !== shared.id) return false;
  const confirmed = token.type === "createNote"
    ? result?.type === "noteCreated" : confirmedWrite(result);
  if (!confirmed) return false;
  const history = historyFor(token.userId, shared);
  if (!history) return false;
  if (CREATES.has(token.type)) {
    return history.record(creationChanges(shared, token, result), token.group);
  }
  const changes = [];
  for (let index = 0; index < token.probes.length; index += 1) {
    changes.push(...diffProbe(shared, token.probes[index], token.before[index], result,
      token.message));
  }
  if (Array.isArray(result?.historyChanges)) {
    const explicit = new Set(result.historyChanges.map(changeKey));
    const combined = changes.filter(item => !explicit.has(changeKey(item)))
      .concat(result.historyChanges);
    return history.record(combined, token.group);
  }
  if (!changes.length) return false;
  return history.record(changes, token.group);
}

/** Current button state for one user's shared direct stack. */
export function directHistoryState({ userId = globalThis.game?.user?.id, shared } = {}) {
  const history = historyFor(userId, shared);
  return history ? history.state() : { canUndo: false, canRedo: false, busy: false };
}

/** Drop a stack (tests, world/user teardown). */
export function clearDirectHistory({ userId = globalThis.game?.user?.id, shared } = {}) {
  const history = historyFor(userId, shared);
  history?.clear();
}

function snapshotSystem(system) {
  const source = typeof system?.toObject === "function" ? system.toObject() : system;
  return clone(source ?? {});
}

/**
 * Read a fresh database snapshot for verification only. Foundry returns detached snapshot
 * objects; writes still target the live embedded pages. When no database reader is available
 * (the synthetic test surface), the live embedded page remains the only readable state.
 */
async function freshPageSystem(shared, pageId, {
  targetKind = "note", layout = null, binding = null, pageRead = null
} = {}) {
  let live = null;
  let parent = shared;
  let context = null;
  if (targetKind === "layout") {
    context = resolveLayoutContext(shared, { binding, layout });
    if (!context.ok) {
      return {
        ok: false, missing: false,
        error: new Error(context.reason ?? "stale layout binding"),
        live: null, system: null
      };
    }
    if (context.mode === "desk") {
      live = context.layout;
      parent = context.layoutParent;
    } else {
      live = shared?.pages?.get?.(pageId) ?? null;
    }
  } else {
    live = shared?.pages?.get?.(pageId) ?? null;
  }
  if (!live) return { ok: false, missing: true, live: null, system: null };
  const read = pageRead ?? await readDirectSharedPages(parent, pageId);
  if (!read.ok) {
    return {
      ok: false, missing: false,
      error: read.error ?? new Error("fresh history read failed"),
      live, system: null
    };
  }
  if (targetKind === "layout" && binding
      && !verifyLayoutBinding(binding, { shared, layout, requireWrite: true }).ok) {
    return {
      ok: false, missing: false,
      error: new Error("stale layout binding"),
      live, system: null
    };
  }
  if (!read.database) {
    return { ok: true, missing: false, live, system: snapshotSystem(live.system) };
  }
  const target = resolveDirectPageFromRead(read, pageId, {
    expectedType: typeof live.type === "string" && live.type ? live.type : null
  });
  if (!target.ok) {
    if (target.reason === "readFailed") {
      return {
        ok: false, missing: false,
        error: target.error ?? new Error("fresh history read failed"),
        live, system: null
      };
    }
    return { ok: false, missing: true, live, system: null };
  }
  if (targetKind === "layout" && context?.mode === "desk"
      && target.page?.parent !== undefined && target.page?.parent !== null) {
    const targetParent = target.page.parent;
    const parentId = typeof targetParent === "string"
      ? targetParent : (targetParent.id ?? targetParent._id ?? null);
    if (parentId !== context.layoutParentId) {
      return {
        ok: false, missing: false,
        error: new Error("stale layout binding"),
        live, system: null
      };
    }
  }
  return { ok: true, missing: false, live, system: snapshotSystem(target.page.system) };
}

async function freshNoteSystems(shared, ids) {
  const notes = new Map();
  if (!ids.length) return { ok: true, missing: false, notes };
  // One broad embedded-parent answer can satisfy every requested note in this validation phase.
  // A filter-honoring backend returns only the queried note, so absent ids are read individually.
  const firstRead = await readDirectSharedPages(shared, ids[0]);
  const resolve = async (id, read) => {
    const fresh = await freshPageSystem(shared, id, { targetKind: "note", pageRead: read });
    if (!fresh.ok) return { ...fresh, notes: new Map() };
    notes.set(id, fresh.system);
    return null;
  };
  const firstFailed = await resolve(ids[0], firstRead);
  if (firstFailed) return firstFailed;
  if (!firstRead.database) {
    for (const id of ids.slice(1)) {
      const failed = await resolve(id, firstRead);
      if (failed) return failed;
    }
    return { ok: true, missing: false, notes };
  }
  const broad = firstRead.count > 1 || firstRead.ids.some(id => id !== ids[0]);
  for (const id of ids.slice(1)) {
    if (broad || firstRead.raw.has(id) || firstRead.pages.has(id)) {
      const failed = await resolve(id, firstRead);
      if (failed) return failed;
      continue;
    }
    const read = await readDirectSharedPages(shared, id);
    if (read.ok && !read.database) {
      return {
        ok: false, missing: false,
        error: new Error("fresh history read failed"), notes: new Map()
      };
    }
    const failed = await resolve(id, read);
    if (failed) return failed;
  }
  return { ok: true, missing: false, notes };
}

async function freshChangeSystems(shared, changes, { layoutSystem = null, binding = null } = {}) {
  const layout = layoutPage(shared);
  if (!layout) {
    return { ok: false, missing: true, layout: null, notes: new Map() };
  }
  if (binding && !verifyLayoutBinding(binding, { shared, layout, requireWrite: true }).ok) {
    return { ok: false, missing: true, layout: null, notes: new Map() };
  }
  // Desk notes and layout live in separate parent documents. Read note pages first so a later
  // layout read (or an explicit lease recheck in guarded replay) observes layout state after the
  // slower note reads rather than an earlier snapshot.
  const noteIds = [...new Set(changes.filter(item => item.target === "note")
    .map(item => item.noteId).filter(id => typeof id === "string"))];
  for (const id of noteIds) {
    if (!shared.pages.get(id)) {
      return { ok: false, missing: true, layout: null, notes: new Map() };
    }
  }
  let notes = new Map();
  if (noteIds.length) {
    const freshNotes = await freshNoteSystems(shared, noteIds);
    if (!freshNotes.ok) return { ...freshNotes, layout: null, notes: new Map() };
    notes = freshNotes.notes;
  }
  let layoutValue;
  if (layoutSystem !== null && layoutSystem !== undefined) {
    layoutValue = clone(layoutSystem);
  } else {
    const freshLayout = await freshPageSystem(shared, layout.id, {
      targetKind: "layout", layout, binding
    });
    if (!freshLayout.ok) return { ...freshLayout, layout: null, notes: new Map() };
    layoutValue = freshLayout.system;
  }
  if (binding && !verifyLayoutBinding(binding, { shared, layout, requireWrite: true }).ok) {
    return { ok: false, missing: true, layout: null, notes: new Map() };
  }
  return { ok: true, missing: false, layout: layoutValue, notes };
}

function applySnapshotPath(target, path, value) {
  const parts = path.split(".");
  const last = parts.pop();
  let node = target;
  for (const part of parts) {
    if (!node || typeof node !== "object") return;
    if (!node[part] || typeof node[part] !== "object") node[part] = {};
    node = node[part];
  }
  if (!node || typeof node !== "object") return;
  if (value === undefined) delete node[last];
  else node[last] = clone(value);
}

function affectedNoteIds(changes, shared = null) {
  const ids = new Set();
  const add = id => { if (typeof id === "string" && id) ids.add(id); };
  const visit = (value, depth = 0) => {
    if (depth > 6) return;
    if (typeof value === "string") {
      if (value.startsWith("n:")) {
        const split = value.indexOf(":", 2);
        if (split > 2) add(value.slice(2, split));
      }
      return;
    }
    if (!value || typeof value !== "object") return;
    if (typeof value.noteId === "string") add(value.noteId);
    if (typeof value.targetId === "string") add(value.targetId);
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      visit(child, depth + 1);
    }
  };
  const layoutSystem = shared ? layoutPage(shared)?.system ?? {} : {};
  const addPinRef = ref => {
    if (typeof ref !== "string") return;
    if (ref.startsWith("p:")) add(layoutSystem.pins?.[ref.slice(2)]?.noteId);
    else visit(ref);
  };
  for (const item of changes) {
    if (item.target === "note") {
      add(item.noteId);
      if (isAppearanceChange(item) && item.path.startsWith("linkMap.")) {
        const page = shared?.pages?.get?.(item.noteId);
        const linkId = item.path.split(".")[1];
        const link = readLinks(page).find(entry => entry?.id === linkId);
        if (link) {
          add(link.targetId);
          for (const anchor of Array.isArray(link.routeAnchors) ? link.routeAnchors : []) {
            add(anchor?.noteId);
          }
        }
      }
      continue;
    }
    const parts = item.path.split(".");
    if (parts[0] === "cards" && parts[1]) add(parts[1]);
    if (parts[0] === "pins" && parts[2] === "appearance") {
      add(layoutSystem.pins?.[parts[1]]?.noteId);
    }
    if (parts[0] === "pinLinks" && parts[2] === "appearance") {
      const link = layoutSystem.pinLinks?.[parts[1]];
      addPinRef(link?.source);
      addPinRef(link?.target);
    }
    if (["pins", "labels", "pinLinks"].includes(parts[0])) {
      visit(item.before);
      visit(item.after);
    }
  }
  return [...ids];
}

function hasLinkReferenceConflict(shared, layoutSystem, changes, forward) {
  const removingPinLinks = new Set(changes.filter(item => item.target === "layout"
    && item.path.startsWith("pinLinks.")
    && (forward ? item.after : item.before) === undefined)
    .map(item => item.path.split(".")[1]));
  const removedRefs = new Set();
  for (const item of changes) {
    const desired = forward ? item.after : item.before;
    if (item.target === "layout" && desired === undefined) {
      const pin = /^pins\.([A-Za-z0-9_-]+)$/.exec(item.path);
      const anchor = /^cards\.([A-Za-z0-9_-]+)\.anchors\.([A-Za-z0-9_-]+)$/.exec(item.path);
      if (pin) removedRefs.add(`p:${pin[1]}`);
      if (anchor) removedRefs.add(`n:${anchor[1]}:${anchor[2]}`);
    }
  }
  for (const ref of removedRefs) {
    const boardConflict = Object.entries(layoutSystem?.pinLinks ?? {}).some(([id, link]) => {
      if (removingPinLinks.has(id)) return false;
      const projected = { ...link };
      for (const item of changes) {
        if (item.target !== "layout" || !item.path.startsWith(`pinLinks.${id}.`)) continue;
        const field = item.path.slice(`pinLinks.${id}.`.length);
        const desired = forward ? item.after : item.before;
        if (desired === undefined) delete projected[field];
        else projected[field] = desired;
      }
      return projected.source === ref || projected.target === ref;
    });
    const noteConflict = [...(shared.pages?.values?.() ?? [])].some(page =>
      page.type?.endsWith(".note") && readLinks(page).some(link => {
        let projected = { ...link };
        for (const item of changes) {
          if (item.target !== "note" || item.noteId !== page.id
              || !item.path.startsWith(`linkMap.${link.id}`)) continue;
          const desired = forward ? item.after : item.before;
          if (item.path === `linkMap.${link.id}`) projected = desired;
          else if (projected) {
            const field = item.path.slice(`linkMap.${link.id}.`.length);
            if (desired === undefined) delete projected[field];
            else projected[field] = desired;
          }
        }
        return projected && (endpointPinRef(projected, page.id, "source") === ref
          || endpointPinRef(projected, projected.targetId, "target") === ref
          || (projected.routeAnchors ?? []).some(entry => routePinRef(entry) === ref));
      }));
    if (boardConflict || noteConflict) return true;
  }
  return false;
}

function evaluateReplayFresh(shared, changes, forward, fresh) {
  const pendingChanges = [];
  for (const item of changes) {
    // `forward` is true for redo, so the current document must still hold the recorded
    // before-state; undo requires the recorded after-state.
    const system = item.target === "layout" ? fresh.layout : fresh.notes.get(item.noteId);
    const current = readPath(system, item.path);
    if (isAppearanceChange(item)) {
      const checked = checkAppearanceReplay(current, item, forward);
      if (!checked.ok) return { ok: false, notice: "JN.History.Stale" };
      if (!checked.done) pendingChanges.push(item);
      continue;
    }
    const expected = forward ? item.before : item.after;
    const desired = forward ? item.after : item.before;
    if (sameHistory(current, desired)) continue; // An interrupted earlier replay landed this key.
    if (!sameHistory(current, expected)) return { ok: false, notice: "JN.History.Stale" };
    pendingChanges.push(item);
  }

  const layoutChanges = changes.filter(item => item.target === "layout")
    .map(item => ({ path: item.path, before: item.before, after: item.after }));
  const currentLayout = snapshotSystem(fresh.layout);
  const projectedLayout = clone(currentLayout);
  for (const item of changes) {
    if (item.target !== "layout" || isAppearanceChange(item)) continue;
    applySnapshotPath(projectedLayout, item.path,
      forward ? item.after : item.before);
  }
  const placement = preflightHistoryPlacement({
    current: currentLayout, next: projectedLayout, changes: layoutChanges
  });
  if (!placement.ok) return { ok: false, notice: "JN.History.Stale" };

  if (hasLinkReferenceConflict(shared, fresh.layout, changes, forward)) {
    return { ok: false, notice: "JN.History.Stale" };
  }
  return { ok: true, pendingChanges };
}

function replayVerifies(verified, changes, forward) {
  if (!verified.ok) return false;
  for (const item of changes) {
    const desired = forward ? item.after : item.before;
    const system = item.target === "layout"
      ? verified.layout : verified.notes.get(item.noteId);
    const current = readPath(system, item.path);
    if (isAppearanceChange(item)) {
      if (!verifyAppearanceReplay(current, item, forward)) return false;
      continue;
    }
    if (!sameHistory(current, desired)) return false;
  }
  return true;
}

/**
 * Undo/redo the newest local step. Every affected key is compared with the recorded expected
 * state first; one mismatch refuses the whole step and leaves it available for retry. Placement
 * is preflighted on the projected layout, notes/layout are written through the live embedded
 * pages, and fresh persisted snapshots verify the desired state before the step is consumed.
 * Board geometry replay uses the same short-lived layout flag guard as direct board commands.
 */
export function replayDirectHistory(direction, { userId = globalThis.game?.user?.id, shared,
  notify = message => globalThis.ui?.notifications?.warn?.(message) } = {}) {
  if (direction !== "undo" && direction !== "redo") return Promise.resolve(false);
  const history = historyFor(userId, shared);
  if (!history || !shared) return Promise.resolve(false);
  return history.replay(direction, async (changes, forward) => {
    if (!sharedWorldWritable(shared)) { notify(t("JN.History.Failed")); return false; }
    const layout = layoutPage(shared);
    if (!layout) { notify(t("JN.History.Stale")); return false; }
    const actor = globalThis.game?.users?.get?.(userId)
      ?? (globalThis.game?.user?.id === userId ? globalThis.game.user : null);
    if (changes.some(isAppearanceChange) && (!actor || !directModeWritable(actor))) {
      notify(t("JN.History.Failed"));
      return false;
    }
    const bindingState = captureLayoutBinding(shared, layout, {
      user: actor, requireWrite: true
    });
    if (!bindingState.ok) { notify(t("JN.History.Stale")); return false; }
    const freshSystems = (options = {}) => freshChangeSystems(shared, changes, {
      binding: bindingState, ...options
    });
    for (const item of changes) {
      if (item.target === "note" && !shared.pages.get(item.noteId)) {
        notify(t("JN.History.Stale")); return false;
      }
    }
    const guarded = historyTouchesBoardGeometry(changes);
    const memberIdentities = guarded ? [] : historyMemberIdentities(changes);
    const memberGuarded = !guarded && memberIdentities.length > 0;
    const preliminaryFresh = (guarded || memberGuarded)
      ? null : await freshSystems();
    if (!guarded && !memberGuarded) {
      if (!preliminaryFresh.ok) {
        notify(t(preliminaryFresh.missing ? "JN.History.Stale" : "JN.History.Failed"));
        return false;
      }
      const evaluated = evaluateReplayFresh(shared, changes, forward, preliminaryFresh);
      if (!evaluated.ok) { notify(t(evaluated.notice)); return false; }
      if (!evaluated.pendingChanges.length) return true;
      const affected = affectedNoteIds(changes, shared);
      if (affected.length && (!assertUnlocked(affected).ok || directEditBlocked(affected))) {
        notify(t("JN.Socket.LockedByOther"));
        return false;
      }
      try {
        await applyChanges(shared, evaluated.pendingChanges, forward, {
          binding: bindingState
        });
        const verified = await freshSystems();
        if (!replayVerifies(verified, changes, forward)) {
          notify(t("JN.History.Failed"));
          return false;
        }
        return true;
      } catch (error) {
        console.error("Journalinator: direct canvas history write failed", error);
        notify(t("JN.History.Failed"));
        return false;
      }
    }

    if (memberGuarded) {
      if (!globalThis.game?.users?.get?.(userId)) {
        notify(t("JN.History.Failed"));
        return false;
      }
      const freshBefore = await freshSystems();
      if (!freshBefore.ok) {
        notify(t(freshBefore.missing ? "JN.History.Stale" : "JN.History.Failed"));
        return false;
      }
      const beforeEvaluation = evaluateReplayFresh(shared, changes, forward, freshBefore);
      if (!beforeEvaluation.ok) { notify(t(beforeEvaluation.notice)); return false; }
      if (!beforeEvaluation.pendingChanges.length) return true;
      const boardIds = historyAffectedBoardIds(freshBefore.layout, changes);
      const base = captureMembershipBase(freshBefore.layout, memberIdentities, boardIds);
      const affected = affectedNoteIds(changes, shared);
      let result;
      try {
        result = await commitGuardedMembership({
          shared, layout, actorId: userId, binding: bindingState,
          members: memberIdentities, boardIds, base, lockNoteIds: affected,
          validate: async ({ freshSystem, lease }) => {
            const fresh = await freshSystems({
              layoutSystem: freshSystem
            });
            if (!fresh.ok) return { ok: false, reason: fresh.missing ? "stale" : "failed" };
            let replayLayout = fresh.layout;
            if (deskBindingDeclared()) {
              // Split-parent notes and layout reads are not atomic. Recheck this exact unexpired
              // claim and re-evaluate against layout state read after those slow note reads.
              const claim = await verifyBoardReservation(shared, layout, lease);
              if (!claim.ok) return { ok: false, reason: "stale" };
              replayLayout = claim.fresh?.system ?? {};
            }
            const evaluated = evaluateReplayFresh(shared, changes, forward, {
              ...fresh,
              layout: replayLayout
            });
            if (!evaluated.ok) return { ok: false, reason: "stale" };
            if (!evaluated.pendingChanges.length) return { ok: true, noOp: true };
            return { ok: true, plan: { pendingChanges: evaluated.pendingChanges } };
          },
          apply: async ({ lease, plan }) => {
            await applyChanges(shared, plan.pendingChanges, forward, {
              reservationReleasePath: lease.releasePath, binding: bindingState
            });
            return true;
          },
          verify: async () => {
            const verified = await freshSystems();
            return replayVerifies(verified, changes, forward);
          }
        });
      } catch (error) {
        console.error("Journalinator: direct canvas history write failed", error);
        notify(t("JN.History.Failed"));
        return false;
      }
      if (result.ok) return true;
      if (result.reason === "locked") notify(t("JN.Socket.LockedByOther"));
      else if (["stale", "expired", "missing"].includes(result.reason)) {
        notify(t("JN.History.Stale"));
      } else notify(t("JN.History.Failed"));
      return false;
    }

    if (!globalThis.game?.users?.get?.(userId)) { notify(t("JN.History.Failed")); return false; }
    const freshBefore = await freshSystems();
    if (!freshBefore.ok) {
      notify(t(freshBefore.missing ? "JN.History.Stale" : "JN.History.Failed"));
      return false;
    }
    const beforeEvaluation = evaluateReplayFresh(shared, changes, forward, freshBefore);
    if (!beforeEvaluation.ok) { notify(t(beforeEvaluation.notice)); return false; }
    if (!beforeEvaluation.pendingChanges.length) return true;

    const preflightCheck = ({ freshSystem }) => {
      // Layout-only deltas (board geometry replay) need no note reads to detect staleness.
      if (changes.some(item => item.target !== "layout")) return null;
      const evaluated = evaluateReplayFresh(shared, changes, forward, {
        ok: true, layout: freshSystem ?? {}, notes: new Map()
      });
      return evaluated.ok ? null : { ok: false, reason: "stale", retryable: false };
    };
    const acquire = options => acquireBoardGeometryReservation(shared, layout, userId, {
      ...options, binding: bindingState, preflightCheck
    });
    let nextLease = null;
    for (let attempt = 0; attempt < BOARD_GEOMETRY_MAX_ATTEMPTS; attempt += 1) {
      const lease = nextLease ?? await acquire({ preflight: attempt > 0 });
      nextLease = null;
      if (!lease.ok) {
        if (!lease.retryable || attempt + 1 >= BOARD_GEOMETRY_MAX_ATTEMPTS) {
          notify(t(lease.reason === "stale" ? "JN.History.Stale" : "JN.History.Failed"));
          return false;
        }
        nextLease = await retryBoardReservationAfterConflict({
          attempt, shared, layout, failure: lease, acquire
        });
        continue;
      }
      const release = () => releaseBoardGeometryReservation(layout, lease.key);
      if (!sharedWorldWritable(shared) || !globalThis.game?.users?.get?.(userId)) {
        await release();
        notify(t("JN.History.Failed"));
        return false;
      }
      const fresh = await freshSystems({
        layoutSystem: lease.fresh.system
      });
      if (!fresh.ok) {
        await release();
        notify(t(fresh.missing ? "JN.History.Stale" : "JN.History.Failed"));
        return false;
      }
      let replayLayout = fresh.layout;
      if (deskBindingDeclared()) {
        const claim = await verifyBoardReservation(shared, layout, lease);
        if (!claim.ok) {
          await release();
          notify(t("JN.History.Stale"));
          return false;
        }
        replayLayout = claim.fresh?.system ?? {};
      }
      const evaluated = evaluateReplayFresh(shared, changes, forward, {
        ...fresh,
        layout: replayLayout
      });
      if (!evaluated.ok) {
        await release();
        notify(t(evaluated.notice));
        return false;
      }
      if (!evaluated.pendingChanges.length) {
        await release();
        return true;
      }
      const affected = affectedNoteIds(changes, shared);
      if (affected.length && (!assertUnlocked(affected).ok || directEditBlocked(affected))) {
        await release();
        notify(t("JN.Socket.LockedByOther"));
        return false;
      }
      if (boardGeometryNow() >= lease.expires) {
        await release();
        if (attempt + 1 >= BOARD_GEOMETRY_MAX_ATTEMPTS) {
          notify(t("JN.History.Failed"));
          return false;
        }
        await waitBoardGeometryBackoff(attempt);
        nextLease = await acquire({ preflight: true });
        continue;
      }
      try {
        await applyChanges(shared, evaluated.pendingChanges, forward, {
          reservationReleasePath: lease.releasePath, binding: bindingState
        });
        const verified = await freshSystems();
        if (!replayVerifies(verified, changes, forward)) {
          await release();
          notify(t("JN.History.Failed"));
          return false;
        }
        return true;
      } catch (error) {
        await release();
        console.error("Journalinator: direct canvas history write failed", error);
        notify(t("JN.History.Failed"));
        return false;
      }
    }
    notify(t("JN.History.Failed"));
    return false;
  });
}
