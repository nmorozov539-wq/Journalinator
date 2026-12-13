/**
 * GATED pure helpers for per-link operations on one shared note's `system.links` array.
 *
 * NOT IMPORTED BY RUNTIME CODE. The controller owns the storage contract; nothing here is wired
 * into direct mode, relay mode, handlers or document models. Keep it that way until
 * docs/GM-OFFLINE-OVERNIGHT-REPORT.md marks per-link writes enabled.
 *
 * ## Why this exists
 *
 * `system.links` is still an ArrayField and every current shared link write replaces the entire
 * array. Two clients on the same source note therefore last-write-wins each other even when they
 * touched different links. This module models a small operation envelope with a stable operation
 * id and a stable per-link id, then applies operations to the *current* array. Different links
 * merge; the same link produces an explicit conflict instead of a silent whole-array overwrite.
 *
 * ## Inventory — whole-object/whole-array rewrites and their lost-update risk
 *
 * (Read-only audit. None of these files are modified by this module or its tests.)
 *
 * - `scripts/socket/handlers/links.mjs`
 *   - `handleCreateLink` reads `page.system.links`, pushes and writes the whole array. An add
 *     from another client between read and write is dropped; duplicate detection only sees the
 *     stale local array, so two clients can both add the same target.
 *   - `handleUpdateLink` maps the whole stale array and writes it. An edit to a different link on
 *     the same note is lost.
 *   - `handleDeleteLink` filters the whole stale array and writes it. Another client's add or
 *     edit to a different link is lost.
 * - `scripts/socket/handlers/routes.mjs`
 *   - `handleRouteNoteOnLink` (route and split paths) rewrites whole `system.links` arrays and
 *     sometimes restores a full before-array on failure (lines ~106, 244-246, 329-330, 393-400,
 *     437-439, 483). Concurrent edits to other links are lost; the failure restore can undo a
 *     later writer.
 * - `scripts/socket/handlers/pins.mjs`
 *   - Pin merge/move/delete/normalize write whole `system.pins`, `system.pinLinks` and whole note
 *     `system.links` arrays (e.g. lines ~208, ~234, ~259, ~314, ~369, ~377, ~390, ~454, ~544,
 *     ~720, ~821). Whole `system.cards.<id>.anchors` maps are also replaced (~498), so a
 *     concurrent anchor add on the same card can be erased.
 * - `scripts/socket/handlers/labels.mjs`
 *   - Label add/remove use dotted `system.labels.<id>` writes (safe at the key level), but stamp
 *     dedupe deletes duplicate ids based on a stale read; a concurrent label add for the same
 *     note can be treated as a duplicate.
 * - `scripts/socket/handlers/appearance.mjs`
 *   - Direct appearance writes replace whole `system.links`, `system.pinLinks`, `system.cards`
 *     and `system.pins` maps from a stale snapshot (~99-121). Concurrent appearance changes to a
 *     different link/pin/card are lost.
 * - `scripts/socket/handlers/notes.mjs`
 *   - Trash/delete/restore rewrite whole note `system.links` arrays and whole layout maps
 *     (~269, ~330, ~460, ~466-474). A late edit can be overwritten or a deleted link revived.
 * - `scripts/socket/core.mjs`
 *   - `routeWaypointCleanup` snapshots whole link arrays.
 *   - `pruneSharedAnchors` promotes/merges anchors by rewriting whole `system.links` arrays for
 *     many notes (~436, ~456, ~473) and whole anchor maps from an older read.
 *   - `commitSharedGraph`/`restoreSharedGraph` restore whole layout and page snapshots
 *     (~715-757). This is the broad rollback that can revert another writer's later change.
 * - `scripts/socket/handlers/edit-session.mjs`, `clipboard.mjs`
 *   - Both call `commitSharedGraph`, so a failed multi-write can restore stale link arrays.
 * - `scripts/snapshots.mjs` (`maybeSnapshot`) and `scripts/history.mjs`
 *   - Read-append-write whole `system.snapshots.<noteId>` arrays. Concurrent snapshots for the
 *     same note can drop one; ring pruning rewrites the whole array.
 * - `scripts/data/note-model.mjs` / `layout-model.mjs`
 *   - `links` is an ArrayField (whole-array replace). `labels`, `pins`, `pinLinks`, `cards` and
 *     `subBoards` are keyed maps (Foundry merges keyed fields, but a whole-map assignment replaces
 *     the map). Visual-board writes use per-key dotted paths in `scripts/visual-boards.mjs`, but
 *     card membership changes rewrite `system.cards`.
 * - `scripts/store/private-store.mjs`
 *   - Private workspace saves replace the owner-scoped workspace blob. Private content is out of
 *     scope for this shared-link proof, but the same read-modify-write pattern applies.
 *
 * ## Operation envelope
 *
 * `{ schema, opId, kind, noteId, linkId, order, base, link, patch, actorId, at }`
 *
 * - `opId` is stable across retries. Duplicate op ids are rejected as ambiguous.
 * - `linkId` is the stable per-link id. An add may omit it only if `link.id` supplies it.
 * - `order` is a client-owned monotonic sequence (higher = later). Wall-clock `at` is
 *   informational only; ordering never depends on it.
 * - `base` is the exact link snapshot the client saw for update/remove. It is the per-link
 *   optimistic-concurrency token because the current schema has no per-link revision field.
 *   `base`/`link`/`patch` must be plain JSON data (deep-cloned), not live document proxies.
 * - `link` is the full link for add; `patch` is the sparse mutable-field set for update.
 *
 * ## Merge semantics
 *
 * - Ops are sorted by `(order, opId)`; input array order never changes the result.
 * - Different links: both edits survive in either arrival order, including sequential plans.
 * - Same link, multiple updates from the same base snapshot: the highest `(order, opId)` is the
 *   winner (deterministic last-writer-by-operation-order among concurrent ops). Losers are
 *   explicit `conflicts`. Updates with a different base are a causal chain and replay in order.
 * - Same link, update vs remove: remove always wins, even out of order, and a stale remove base
 *   is reported. An update after a delete is rejected/conflicted, never resurrected.
 * - A retried operation whose effect is already present is `applied` with result `unchanged`
 *   (idempotent), so reload/replay does not turn a successful write into a false conflict.
 * - No operation ever adds bookkeeping fields to a link. The returned `links` array is exactly
 *   what may be written to `system.links` today.
 * - The helper removes link-level and field-level loss. It cannot make the final read-plan-write
 *   atomic: Foundry has no compare-and-set for array fields, so the authority for one source note
 *   must still serialize that small read/merge/write step (or retry on a detected stale base).
 *
 * ## New representation (gated, not wired)
 *
 * The optional operation log below is an additive shadow representation:
 * `{ schema: 1, noteId, createdAt, ops: [...] }`. `linksToOperationLog` converts a current array
 * to a log, `replayOperationLog` projects it back, and `canonicalLinksForRead` deliberately keeps
 * `system.links` authoritative. Relay, reload, search and export therefore need no reader
 * changes while the log is merely mirrored. A real migration is explicitly out of scope:
 * rollback is "stop writing the optional log and keep using `system.links`" because the canonical
 * field is never removed or rewritten by these helpers.
 */
import { MAX_THREAD_PINS } from "../card-ports.mjs";
import { MAX_ROUTE_ANCHORS } from "../route-notes.mjs";
import { isSafeObjectKey } from "./keys.mjs";

export const GRAPH_OPS_SCHEMA_VERSION = 1;

export const LINK_OP_KINDS = Object.freeze({
  ADD: "link.add",
  UPDATE: "link.update",
  REMOVE: "link.remove"
});

const KIND_SET = new Set(Object.values(LINK_OP_KINDS));

/** Proposed bounds. Callers may override per plan for tests or a stricter policy. */
export const LINK_OP_LIMITS = Object.freeze({
  maxLinksPerNote: 512,
  maxNoteLinksBytes: 256 * 1024,
  maxLinkBytes: 8 * 1024,
  maxOpBytes: 16 * 1024,
  maxOpsPerPlan: 256
});

/** Fields an update patch may carry. `id`, `targetId` and `createdBy` are identity. */
export const LINK_MUTABLE_FIELDS = Object.freeze([
  "sourceSide", "targetSide", "sourcePoint", "targetPoint", "pins",
  "sourceAnchorId", "targetAnchorId", "sourcePinRef", "targetPinRef", "routeAnchors",
  "material", "thickness", "slack", "pattern", "ends", "secondaryColor",
  "label", "direction", "color", "lineStyle", "origin", "edited", "appearance"
]);

const MUTABLE_FIELD_SET = new Set(LINK_MUTABLE_FIELDS);
const ADD_FIELD_SET = new Set([...LINK_MUTABLE_FIELDS, "id", "targetId", "createdBy"]);

const textEncoder = typeof TextEncoder === "function" ? new TextEncoder() : null;

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const clone = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) clone[key] = cloneValue(entry);
    }
    return clone;
  }
  return value;
}

/** Deterministic JSON: object keys sorted, array order preserved. */
export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

/** UTF-8 bytes of a JSON value (or a pre-serialized string). */
export function jsonBytes(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (typeof text !== "string") return 0;
  if (textEncoder) return textEncoder.encode(text).length;
  return encodeURIComponent(text).replace(/%[0-9A-F]{2}|./g, "x").length;
}

function toIdSet(value) {
  if (value instanceof Set) return new Set([...value].filter(isSafeObjectKey));
  if (Array.isArray(value)) return new Set(value.filter(isSafeObjectKey));
  return new Set();
}

function sameValue(a, b) {
  return stableStringify(a) === stableStringify(b);
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Ascending operation order. Higher `order` (and then `opId`) is later. */
export function compareOperations(a, b) {
  if (a.order !== b.order) return a.order < b.order ? -1 : 1;
  return compareText(a.opId, b.opId);
}

function validateLinkShape(link, { noteId, linkId }) {
  if (!isPlainObject(link)) return "link must be a plain object";
  for (const key of Object.keys(link)) {
    if (!ADD_FIELD_SET.has(key)) return `unknown link field: ${key}`;
  }
  if (link.id !== linkId) return "link.id must match linkId";
  if (!isSafeObjectKey(link.targetId)) return "link.targetId must be a safe id";
  if (link.targetId === noteId) return "link.targetId must differ from the source note";
  if (link.pins !== undefined) {
    if (!Array.isArray(link.pins) || link.pins.length > MAX_THREAD_PINS) {
      return "link.pins is not a bounded array";
    }
  }
  if (link.routeAnchors !== undefined) {
    if (!Array.isArray(link.routeAnchors) || link.routeAnchors.length > MAX_ROUTE_ANCHORS) {
      return "link.routeAnchors is not a bounded array";
    }
    for (const entry of link.routeAnchors) {
      if (!isPlainObject(entry) || !isSafeObjectKey(entry.noteId)
          || typeof entry.anchorId !== "string" || entry.anchorId === "") {
        return "link.routeAnchors entries are malformed";
      }
    }
  }
  return null;
}

function validatePatchShape(patch) {
  if (!isPlainObject(patch)) return "patch must be a plain object";
  const keys = Object.keys(patch);
  if (!keys.length) return "patch must contain at least one field";
  for (const key of keys) {
    if (!MUTABLE_FIELD_SET.has(key)) return `patch field is not mutable: ${key}`;
  }
  if (patch.pins !== undefined) {
    if (!Array.isArray(patch.pins) || patch.pins.length > MAX_THREAD_PINS) {
      return "patch.pins is not a bounded array";
    }
  }
  if (patch.routeAnchors !== undefined) {
    if (!Array.isArray(patch.routeAnchors) || patch.routeAnchors.length > MAX_ROUTE_ANCHORS) {
      return "patch.routeAnchors is not a bounded array";
    }
    for (const entry of patch.routeAnchors) {
      if (!isPlainObject(entry) || !isSafeObjectKey(entry.noteId)
          || typeof entry.anchorId !== "string" || entry.anchorId === "") {
        return "patch.routeAnchors entries are malformed";
      }
    }
  }
  return null;
}

function normalizeOperation(raw) {
  if (!isPlainObject(raw)) return { error: "operation must be a plain object" };
  const schema = raw.schema ?? GRAPH_OPS_SCHEMA_VERSION;
  if (schema !== GRAPH_OPS_SCHEMA_VERSION) return { error: `unsupported operation schema: ${schema}` };
  if (!isSafeObjectKey(raw.opId)) return { error: "opId must be a safe stable id" };
  if (!KIND_SET.has(raw.kind)) return { error: `unknown operation kind: ${raw.kind}` };
  if (!isSafeObjectKey(raw.noteId)) return { error: "noteId must be a safe id" };
  const linkId = raw.linkId ?? raw.link?.id;
  if (!isSafeObjectKey(linkId)) return { error: "linkId must be a safe stable id" };
  const order = raw.order ?? 0;
  if (!Number.isSafeInteger(order) || order < 0) return { error: "order must be a non-negative integer" };
  const at = raw.at ?? 0;
  if (!Number.isFinite(at)) return { error: "at must be finite when present" };
  const actorId = raw.actorId === undefined ? "" : raw.actorId;
  if (typeof actorId !== "string") return { error: "actorId must be a string" };

  const operation = {
    schema: GRAPH_OPS_SCHEMA_VERSION,
    opId: raw.opId,
    kind: raw.kind,
    noteId: raw.noteId,
    linkId,
    order,
    actorId,
    at,
    base: null,
    link: null,
    patch: null
  };

  if (raw.kind === LINK_OP_KINDS.ADD) {
    if (raw.base !== undefined && raw.base !== null) return { error: "add operations must not carry a base" };
    const link = cloneValue(raw.link);
    if (!isPlainObject(link)) return { error: "add requires a link object" };
    if (link.id === undefined) link.id = linkId;
    if (link.id !== linkId) return { error: "link.id must match linkId" };
    const shapeError = validateLinkShape(link, { noteId: raw.noteId, linkId });
    if (shapeError) return { error: shapeError };
    operation.link = link;
    return { operation };
  }

  if (raw.kind === LINK_OP_KINDS.UPDATE) {
    if (!isPlainObject(raw.base)) return { error: "update requires the base link snapshot" };
    const base = cloneValue(raw.base);
    if (base.id !== undefined && base.id !== linkId) return { error: "base.id must match linkId" };
    if (!isPlainObject(raw.patch)) return { error: "update requires a patch object" };
    const patch = cloneValue(raw.patch);
    const patchError = validatePatchShape(patch);
    if (patchError) return { error: patchError };
    operation.base = base;
    operation.patch = patch;
    return { operation };
  }

  // remove
  if (raw.patch !== undefined && raw.patch !== null) return { error: "remove operations must not carry a patch" };
  if (raw.link !== undefined && raw.link !== null) return { error: "remove operations must not carry a link" };
  if (raw.base !== undefined && raw.base !== null) {
    if (!isPlainObject(raw.base)) return { error: "remove base must be a link snapshot or null" };
    const base = cloneValue(raw.base);
    if (base.id !== undefined && base.id !== linkId) return { error: "base.id must match linkId" };
    operation.base = base;
  }
  return { operation };
}

/** Validate one untrusted operation envelope without throwing. */
export function validateLinkOperation(raw) {
  const result = normalizeOperation(raw);
  return result.error ? { ok: false, error: result.error } : { ok: true, operation: result.operation };
}

/**
 * Build a normalized operation. Throws on programmer error; untrusted payloads should go through
 * `planLinkWrite`, which rejects them as metadata instead.
 */
export function createLinkOperation(input = {}) {
  const result = normalizeOperation({ schema: GRAPH_OPS_SCHEMA_VERSION, ...input });
  if (result.error) throw new TypeError(`Invalid link operation: ${result.error}`);
  return result.operation;
}

function findIndexById(links, linkId) {
  return links.findIndex(link => isPlainObject(link) && link.id === linkId);
}

function duplicateTargetIds(links) {
  const seen = new Set();
  const duplicates = new Set();
  for (const link of links) {
    if (!isPlainObject(link) || !isSafeObjectKey(link.targetId)) continue;
    if (seen.has(link.targetId)) duplicates.add(link.targetId);
    seen.add(link.targetId);
  }
  return [...duplicates];
}

function endpointProblem(targetId, noteId, { deletedNoteIds, liveNoteIds }) {
  if (!isSafeObjectKey(targetId)) return "invalid-target";
  if (targetId === noteId) return "self-link";
  if (deletedNoteIds.has(targetId)) return "endpoint-deleted";
  if (liveNoteIds && !liveNoteIds.has(targetId)) return "endpoint-deleted";
  return null;
}

function anchorHint(noteId, anchorId, side, reason) {
  return { noteId, anchorId, side, reason };
}

function pushAnchorHint(hints, noteId, anchorId, side, reason) {
  if (!isSafeObjectKey(noteId) || !isSafeObjectKey(anchorId)) return;
  if (hints.some(hint => hint.noteId === noteId && hint.anchorId === anchorId)) return;
  hints.push(anchorHint(noteId, anchorId, side, reason));
}

function operationMeta(raw) {
  if (!isPlainObject(raw)) return { opId: null, kind: null, linkId: null, noteId: null };
  return {
    opId: typeof raw.opId === "string" ? raw.opId : null,
    kind: typeof raw.kind === "string" ? raw.kind : null,
    linkId: typeof raw.linkId === "string" ? raw.linkId
      : (typeof raw.link?.id === "string" ? raw.link.id : null),
    noteId: typeof raw.noteId === "string" ? raw.noteId : null
  };
}

/**
 * Apply per-link operations to the current `system.links` array.
 *
 * Pure: neither `currentLinks` nor `ops` is mutated. Returns the exact next array plus applied,
 * rejected, conflict, cleanup and size metadata. `ok` is true only when every operation applied or
 * was idempotently unchanged. When false, `links` is still the deterministic next state for the
 * accepted operations; callers must inspect the metadata before persisting. Rejected/conflicted
 * operations never contribute a silent merge.
 *
 * Options:
 * - `noteId`: expected source note. Mixed/mismatched op notes are rejected.
 * - `liveNoteIds` / `deletedNoteIds`: endpoint deletion checks. A target not live is rejected.
 * - `deletedLinkIds`: tombstones. An add/update for an absent tombstoned id is rejected.
 * - `allowDuplicateTarget`: default false; duplicate target relationships are rejected.
 * - `limits`: override `LINK_OP_LIMITS`.
 */
export function planLinkWrite(currentLinks, ops, options = {}) {
  const limits = { ...LINK_OP_LIMITS, ...(options.limits ?? {}) };
  const current = Array.isArray(currentLinks) ? currentLinks : [];
  const rawOps = Array.isArray(ops) ? ops : [];
  const working = current.slice();
  const applied = [];
  const rejected = [];
  const conflicts = [];
  const cleanup = {
    anchors: [],
    endpointLinks: [],
    staleRouteWaypoints: [],
    note: "Anchor hints are advisory. Recheck every note's links before pruning an anchor map."
  };

  const resultBase = {
    schema: GRAPH_OPS_SCHEMA_VERSION,
    noteId: isSafeObjectKey(options.noteId) ? options.noteId : null,
    changed: false,
    links: working,
    applied,
    rejected,
    conflicts,
    cleanup,
    diagnostics: {
      duplicateIds: [],
      duplicateTargets: duplicateTargetIds(current),
      currentCount: current.length,
      nextCount: current.length,
      inputOpCount: rawOps.length,
      validOpCount: 0
    },
    sizes: {
      currentBytes: jsonBytes(current),
      nextBytes: jsonBytes(current),
      opBytesTotal: 0,
      largestOpBytes: 0,
      largestLinkBytes: 0,
      limits: { ...limits }
    },
    ok: false
  };

  if (!Array.isArray(ops)) {
    rejected.push({ opId: null, kind: null, linkId: null, reason: "ops-not-array" });
    return resultBase;
  }

  if (rawOps.length > limits.maxOpsPerPlan) {
    for (const raw of rawOps) {
      rejected.push({ ...operationMeta(raw), reason: "plan-ops-limit", detail: `max ${limits.maxOpsPerPlan}` });
    }
    return resultBase;
  }

  // Duplicate operation ids are ambiguous: a retry must reuse one id, not two different bodies.
  const opIdCounts = new Map();
  for (const raw of rawOps) {
    if (!isPlainObject(raw) || typeof raw.opId !== "string") continue;
    opIdCounts.set(raw.opId, (opIdCounts.get(raw.opId) ?? 0) + 1);
  }
  const duplicateOpIds = new Set(
    [...opIdCounts].filter(([, count]) => count > 1).map(([opId]) => opId)
  );

  const normalized = [];
  for (const raw of rawOps) {
    const meta = operationMeta(raw);
    if (meta.opId && duplicateOpIds.has(meta.opId)) {
      rejected.push({ ...meta, reason: "duplicate-operation-id" });
      continue;
    }
    const normalizedResult = normalizeOperation(raw);
    if (normalizedResult.error) {
      rejected.push({ ...meta, reason: "invalid-operation", detail: normalizedResult.error });
      continue;
    }
    normalized.push(normalizedResult.operation);
  }

  const noteIds = new Set(normalized.map(operation => operation.noteId));
  if (noteIds.size > 1) {
    for (const operation of normalized) {
      rejected.push({ ...operation, reason: "note-mismatch" });
    }
    return resultBase;
  }
  const singleNoteId = noteIds.size === 1 ? [...noteIds][0] : null;
  const optionNoteId = options.noteId;
  if (optionNoteId !== undefined
      && (!isSafeObjectKey(optionNoteId) || (singleNoteId !== null && singleNoteId !== optionNoteId))) {
    for (const operation of normalized) {
      rejected.push({ ...operation, reason: "note-mismatch" });
    }
    return resultBase;
  }
  const noteId = isSafeObjectKey(optionNoteId) ? optionNoteId : singleNoteId;
  resultBase.noteId = noteId;
  resultBase.diagnostics.validOpCount = normalized.length;
  resultBase.sizes.opBytesTotal = normalized.reduce(
    (total, operation) => total + jsonBytes(operation), 0
  );
  resultBase.sizes.largestOpBytes = normalized.reduce(
    (largest, operation) => Math.max(largest, jsonBytes(operation)), 0
  );
  for (const operation of normalized) {
    if (jsonBytes(operation) > limits.maxOpBytes) {
      rejected.push({ ...operation, reason: "operation-oversize" });
    }
  }
  const liveOperations = normalized.filter(operation =>
    !rejected.some(entry => entry.opId === operation.opId && entry.reason === "operation-oversize"));

  const deletedNoteIds = toIdSet(options.deletedNoteIds);
  const liveNoteIds = options.liveNoteIds === undefined || options.liveNoteIds === null
    ? null : toIdSet(options.liveNoteIds);
  if (noteId && (deletedNoteIds.has(noteId) || (liveNoteIds && !liveNoteIds.has(noteId)))) {
    for (const operation of liveOperations) {
      rejected.push({ ...operation, reason: "source-deleted" });
    }
    return resultBase;
  }

  const duplicateIds = new Set();
  const seenIds = new Set();
  for (const link of current) {
    if (!isPlainObject(link) || !isSafeObjectKey(link.id)) continue;
    if (seenIds.has(link.id)) duplicateIds.add(link.id);
    seenIds.add(link.id);
  }
  resultBase.diagnostics.duplicateIds = [...duplicateIds];

  const deletedLinkIds = toIdSet(options.deletedLinkIds);
  const deleteWins = new Set(
    liveOperations
      .filter(operation => operation.kind === LINK_OP_KINDS.REMOVE)
      .map(operation => operation.linkId)
  );

  // Same-link race resolution is per base snapshot. Updates that saw the same link state are
  // concurrent: highest (order, opId) wins and the rest conflict. Updates with different bases
  // are a causal chain and are replayed in order, so an operation log can replay its own writes.
  const updatesByLink = new Map();
  for (const operation of liveOperations) {
    if (operation.kind !== LINK_OP_KINDS.UPDATE || deleteWins.has(operation.linkId)) continue;
    const baseKey = stableStringify(operation.base);
    const byBase = updatesByLink.get(operation.linkId) ?? new Map();
    const list = byBase.get(baseKey) ?? [];
    list.push(operation);
    byBase.set(baseKey, list);
    updatesByLink.set(operation.linkId, byBase);
  }
  const supersededBy = new Map();
  for (const byBase of updatesByLink.values()) {
    for (const list of byBase.values()) {
      if (list.length < 2) continue;
      const winner = list.slice().sort((a, b) => compareOperations(b, a))[0];
      for (const operation of list) {
        if (operation.opId !== winner.opId) supersededBy.set(operation.opId, winner.opId);
      }
    }
  }

  const ordered = liveOperations.slice().sort(compareOperations);

  // Removes run first so "delete wins" is independent of arrival/order and never resurrects a
  // relationship through a simultaneous add/update in the same plan.
  for (const operation of ordered.filter(entry => entry.kind === LINK_OP_KINDS.REMOVE)) {
    if (duplicateIds.has(operation.linkId)) {
      rejected.push({ ...operation, reason: "duplicate-link-id" });
      continue;
    }
    const index = findIndexById(working, operation.linkId);
    if (index === -1) {
      // Idempotent retry: the delete already happened.
      applied.push({ opId: operation.opId, kind: operation.kind, linkId: operation.linkId, result: "unchanged" });
      continue;
    }
    const currentLink = working[index];
    if (operation.base && !sameValue(currentLink, operation.base)) {
      conflicts.push({
        opId: operation.opId,
        kind: operation.kind,
        linkId: operation.linkId,
        reason: "stale-base-delete-wins",
        base: operation.base,
        current: currentLink
      });
    }
    working.splice(index, 1);
    applied.push({ opId: operation.opId, kind: operation.kind, linkId: operation.linkId, result: "removed" });
    pushAnchorHint(cleanup.anchors, noteId, currentLink.sourceAnchorId, "source", "removed-link");
    pushAnchorHint(cleanup.anchors, currentLink.targetId, currentLink.targetAnchorId, "target", "removed-link");
  }

  for (const operation of ordered.filter(entry => entry.kind !== LINK_OP_KINDS.REMOVE)) {
    if (deleteWins.has(operation.linkId)) {
      conflicts.push({
        opId: operation.opId,
        kind: operation.kind,
        linkId: operation.linkId,
        reason: "delete-wins"
      });
      continue;
    }
    if (operation.kind === LINK_OP_KINDS.UPDATE && supersededBy.has(operation.opId)) {
      conflicts.push({
        opId: operation.opId,
        kind: operation.kind,
        linkId: operation.linkId,
        reason: "superseded-by-order",
        winnerOpId: supersededBy.get(operation.opId)
      });
      continue;
    }
    if (operation.kind === LINK_OP_KINDS.UPDATE) {
      applyUpdate(operation);
    } else {
      applyAdd(operation);
    }
  }

  function applyAdd(operation) {
    const link = operation.link;
    if (duplicateIds.has(operation.linkId)) {
      rejected.push({ ...operation, reason: "duplicate-link-id" });
      return;
    }
    const existingIndex = findIndexById(working, operation.linkId);
    if (existingIndex !== -1) {
      if (sameValue(working[existingIndex], link)) {
        applied.push({ opId: operation.opId, kind: operation.kind, linkId: operation.linkId, result: "unchanged" });
      } else {
        rejected.push({ ...operation, reason: "duplicate-link-id" });
      }
      return;
    }
    if (deletedLinkIds.has(operation.linkId)) {
      rejected.push({ ...operation, reason: "link-deleted" });
      return;
    }
    const endpointIssue = endpointProblem(link.targetId, noteId, { deletedNoteIds, liveNoteIds });
    if (endpointIssue) {
      rejected.push({ ...operation, reason: endpointIssue });
      return;
    }
    if (Array.isArray(link.routeAnchors)
        && link.routeAnchors.some(entry => deletedNoteIds.has(entry?.noteId))) {
      rejected.push({ ...operation, reason: "route-waypoint-deleted" });
      return;
    }
    if (!options.allowDuplicateTarget
        && working.some(entry => isPlainObject(entry) && entry.targetId === link.targetId)) {
      rejected.push({ ...operation, reason: "duplicate-target" });
      return;
    }
    if (working.filter(entry => isPlainObject(entry)).length >= limits.maxLinksPerNote) {
      rejected.push({ ...operation, reason: "link-limit" });
      return;
    }
    const linkBytes = jsonBytes(link);
    if (linkBytes > limits.maxLinkBytes) {
      rejected.push({ ...operation, reason: "link-oversize" });
      return;
    }
    if (jsonBytes([...working, link]) > limits.maxNoteLinksBytes) {
      rejected.push({ ...operation, reason: "note-oversize" });
      return;
    }
    working.push(cloneValue(link));
    applied.push({ opId: operation.opId, kind: operation.kind, linkId: operation.linkId, result: "applied" });
  }

  function applyUpdate(operation) {
    if (duplicateIds.has(operation.linkId)) {
      rejected.push({ ...operation, reason: "duplicate-link-id" });
      return;
    }
    const index = findIndexById(working, operation.linkId);
    if (index === -1) {
      rejected.push({
        ...operation,
        reason: deletedLinkIds.has(operation.linkId) ? "link-deleted" : "missing-link"
      });
      return;
    }
    const currentLink = working[index];
    const expected = { ...cloneValue(operation.base), ...cloneValue(operation.patch), id: operation.linkId };
    if (sameValue(currentLink, expected)) {
      // Retry of a write whose effect is already visible. Not a conflict.
      applied.push({ opId: operation.opId, kind: operation.kind, linkId: operation.linkId, result: "unchanged" });
      return;
    }
    if (!sameValue(currentLink, operation.base)) {
      conflicts.push({
        opId: operation.opId,
        kind: operation.kind,
        linkId: operation.linkId,
        reason: "stale-base",
        base: operation.base,
        current: currentLink,
        intended: expected
      });
      return;
    }
    const endpointIssue = endpointProblem(currentLink.targetId, noteId, { deletedNoteIds, liveNoteIds });
    if (endpointIssue) {
      rejected.push({ ...operation, reason: endpointIssue });
      return;
    }
    if (Object.hasOwn(operation.patch, "routeAnchors")
        && Array.isArray(operation.patch.routeAnchors)
        && operation.patch.routeAnchors.some(entry => deletedNoteIds.has(entry?.noteId))) {
      rejected.push({ ...operation, reason: "route-waypoint-deleted" });
      return;
    }
    const expectedBytes = jsonBytes(expected);
    if (expectedBytes > limits.maxLinkBytes) {
      rejected.push({ ...operation, reason: "link-oversize" });
      return;
    }
    const nextLinks = working.slice();
    nextLinks[index] = expected;
    if (jsonBytes(nextLinks) > limits.maxNoteLinksBytes) {
      rejected.push({ ...operation, reason: "note-oversize" });
      return;
    }
    working[index] = expected;
    applied.push({ opId: operation.opId, kind: operation.kind, linkId: operation.linkId, result: "applied" });
    if (currentLink.sourceAnchorId !== expected.sourceAnchorId) {
      pushAnchorHint(cleanup.anchors, noteId, currentLink.sourceAnchorId, "source", "changed-endpoint");
    }
    if (currentLink.targetAnchorId !== expected.targetAnchorId) {
      pushAnchorHint(cleanup.anchors, currentLink.targetId, currentLink.targetAnchorId, "target", "changed-endpoint");
    }
  }

  resultBase.links = working;
  resultBase.diagnostics.nextCount = working.length;
  resultBase.diagnostics.duplicateTargets = duplicateTargetIds(working);
  resultBase.sizes.nextBytes = jsonBytes(working);
  resultBase.sizes.largestLinkBytes = working.reduce(
    (largest, link) => Math.max(largest, isPlainObject(link) ? jsonBytes(link) : 0), 0
  );
  resultBase.changed = !sameValue(current, working);
  resultBase.ok = rejected.length === 0 && conflicts.length === 0;

  for (const link of working) {
    if (!isPlainObject(link)) continue;
    const endpointIssue = endpointProblem(link.targetId, noteId, { deletedNoteIds, liveNoteIds });
    if (endpointIssue === "endpoint-deleted") {
      cleanup.endpointLinks.push({ linkId: link.id ?? null, targetId: link.targetId });
    }
    if (Array.isArray(link.routeAnchors)) {
      for (const entry of link.routeAnchors) {
        if (deletedNoteIds.has(entry?.noteId)) {
          cleanup.staleRouteWaypoints.push({ linkId: link.id ?? null, noteId: entry.noteId });
        }
      }
    }
  }

  return resultBase;
}

/**
 * Convert the current links array into an additive operation-log shadow.
 * Deterministic op ids make a fixture conversion comparable across runs.
 */
export function linksToOperationLog(links, {
  noteId, actorId = "", at = 0
} = {}) {
  if (!isSafeObjectKey(noteId)) throw new TypeError("linksToOperationLog requires a safe noteId");
  if (!Array.isArray(links)) throw new TypeError("linksToOperationLog requires a links array");
  const ops = links.map((link, index) => {
    if (!isPlainObject(link) || !isSafeObjectKey(link.id)) {
      throw new TypeError(`linksToOperationLog: link ${index} has no safe id`);
    }
    const opId = `snap_${index + 1}_${link.id}`.slice(0, 200);
    return createLinkOperation({
      opId,
      kind: LINK_OP_KINDS.ADD,
      noteId,
      linkId: link.id,
      order: index + 1,
      link: cloneValue(link),
      actorId,
      at
    });
  });
  return { schema: GRAPH_OPS_SCHEMA_VERSION, noteId, createdAt: at, ops };
}

/** Validate an operation log. Accepts an object or serialized JSON. */
export function parseOperationLog(value) {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      return { ok: false, error: `operation log is not JSON: ${error.message}` };
    }
  }
  if (!isPlainObject(parsed)) return { ok: false, error: "operation log must be an object" };
  if (parsed.schema !== GRAPH_OPS_SCHEMA_VERSION) {
    return { ok: false, error: `unsupported operation log schema: ${parsed.schema}` };
  }
  if (!isSafeObjectKey(parsed.noteId)) return { ok: false, error: "operation log noteId is unsafe" };
  if (!Array.isArray(parsed.ops)) return { ok: false, error: "operation log ops must be an array" };
  const ops = [];
  for (const raw of parsed.ops) {
    const result = normalizeOperation(raw);
    if (result.error) return { ok: false, error: result.error };
    if (result.operation.noteId !== parsed.noteId) {
      return { ok: false, error: "operation log contains a different source note" };
    }
    ops.push(result.operation);
  }
  return {
    ok: true,
    log: {
      schema: GRAPH_OPS_SCHEMA_VERSION,
      noteId: parsed.noteId,
      createdAt: Number.isFinite(parsed.createdAt) ? parsed.createdAt : 0,
      ops
    }
  };
}

export function serializeOperationLog(log) {
  return stableStringify(log);
}

/** Replay a log against the current `system.links` array. */
export function replayOperationLog(baseLinks, log, options = {}) {
  const parsed = parseOperationLog(log);
  if (!parsed.ok) {
    return {
      ok: false,
      error: parsed.error,
      links: Array.isArray(baseLinks) ? baseLinks.slice() : [],
      applied: [],
      rejected: [{ opId: null, kind: null, linkId: null, reason: "invalid-operation-log", detail: parsed.error }],
      conflicts: []
    };
  }
  return planLinkWrite(baseLinks, parsed.log.ops, { ...options, noteId: parsed.log.noteId });
}

/** Project a log onto an empty board. Used only for fixture/migration proofs. */
export function projectOperationLog(log, options = {}) {
  return replayOperationLog([], log, options);
}

export function operationLogMatchesLinks(log, links) {
  const projected = projectOperationLog(log);
  return projected.ok && sameValue(projected.links, Array.isArray(links) ? links : []);
}

/**
 * Reader-compatibility proof: `system.links` stays authoritative. A shadow log is verified but
 * never substituted. If the two diverge, the caller keeps the canonical field and reports it.
 */
export function canonicalLinksForRead(systemLinks, log = null) {
  const links = Array.isArray(systemLinks) ? systemLinks : [];
  if (!log) return { links, source: "system.links", verified: false };
  const projected = projectOperationLog(log);
  if (!projected.ok) {
    return { links, source: "system.links", verified: false, logError: projected.error };
  }
  const verified = sameValue(projected.links, links);
  return {
    links,
    source: "system.links",
    verified,
    ...(verified ? {} : { logMismatch: true })
  };
}
