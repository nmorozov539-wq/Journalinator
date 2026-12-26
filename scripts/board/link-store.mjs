/**
 * Keyed link storage core for GM-independent direct writes.
 *
 * NOT WIRED YET. This module is the pure storage adapter the controller will import into the
 * link handlers/readers. It deliberately does not touch `system.links` handling, sockets,
 * documents or schemas.
 *
 * ## Representation
 *
 * A note page keeps its legacy `system.links` array forever. While a page is in legacy mode
 * (`linkStorageVersion` absent or 0), that array is authoritative. A direct write migrates the
 * page once:
 *
 * - `system.linkStorageVersion`: 0 = legacy array, 1 = keyed map.
 * - `system.linkMap.<linkId>`: the exact link object. Link ids are stable and opaque.
 * - `system.linkTombstones.<linkId>`: `{ at, by, reason }`. A tombstone is written before the
 *   map entry is deleted, so a late add/update can be rejected instead of resurrecting a link.
 * - `system.linkMigration`: `{ version, from, at, by, count, ids }`, a reversible audit record.
 *   `ids` is the legacy order, so reads and materialisation stay deterministic across reloads
 *   and JSON serialisation.
 *
 * The legacy array is never rewritten by migration, and `materializeToLegacy` can write the
 * current keyed links back to it and return the page to version 0. Keyed fields are left in
 * place during rollback as a dormant backup; reactivating them is a migration, not a rollback.
 *
 * ## Merge guarantees and limits
 *
 * Foundry merges different object keys, so two clients changing different link ids both survive.
 * Field patches write dotted field paths, so two clients changing different fields of the same
 * link both survive. Same-field writes remain last-write-wins. Deletion writes a tombstone and
 * removes the map key; the caveat is that raw Foundry merge alone cannot stop a stale
 * `system.linkMap.<id>.<field>` update from recreating a partial object after the delete. Every
 * write path therefore checks `isTombstoned` against the *current* document before applying
 * changes. `simulateKeyedMerge` models that guarded path (and reports a rejected stale update)
 * rather than claiming the storage itself has compare-and-set.
 *
 * There is no server CAS. The adapter claims merge safety for different keys, field-level merge
 * for the same link, explicit tombstone rejection, and last-write-wins for the same field. It
 * does not claim serializable transactions.
 */
import {
  LINK_MUTABLE_FIELDS,
  LINK_OP_LIMITS,
  jsonBytes,
  stableStringify
} from "./graph-ops.mjs";
import { isSafeObjectKey } from "./keys.mjs";

export const LINK_STORAGE_VERSION = Object.freeze({
  LEGACY: 0,
  KEYED: 1
});

export const LINK_STORAGE_FIELDS = Object.freeze({
  version: "linkStorageVersion",
  map: "linkMap",
  tombstones: "linkTombstones",
  migration: "linkMigration"
});

/**
 * Bounds for the keyed representation. Link/map bounds follow `graph-ops.mjs` so a link accepted
 * by the operation planner is accepted here. Tombstones are small metadata records, but a page
 * full of deletes must still be bounded; unresolved tombstones are never silently dropped.
 */
export const LINK_STORE_LIMITS = Object.freeze({
  maxLinks: LINK_OP_LIMITS.maxLinksPerNote,
  maxLinkBytes: LINK_OP_LIMITS.maxLinkBytes,
  maxMapBytes: LINK_OP_LIMITS.maxNoteLinksBytes,
  maxTombstones: 512,
  maxTombstoneBytes: 1024,
  maxTombstoneMapBytes: 64 * 1024,
  maxFieldBytes: LINK_OP_LIMITS.maxLinkBytes,
  maxMigrationIds: LINK_OP_LIMITS.maxLinksPerNote
});

const MUTABLE_FIELD_SET = new Set(LINK_MUTABLE_FIELDS);
const MAX_ID_BYTES = 200;

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isPlainObject(value) {
  if (!isRecord(value)) return false;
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

/** Accept either `page` (something with `.system`) or the system object itself. */
function asSystem(value) {
  if (!isRecord(value)) return null;
  if (isRecord(value.system)) return value.system;
  return value;
}

function readVersion(system) {
  const raw = system?.[LINK_STORAGE_FIELDS.version];
  return Number.isInteger(raw) && raw >= 0 ? raw : LINK_STORAGE_VERSION.LEGACY;
}

function mapOf(value) {
  return isRecord(value) ? value : null;
}

function orderedMapIds(system, map) {
  const ids = [];
  const seen = new Set();
  const recorded = system?.[LINK_STORAGE_FIELDS.migration]?.ids;
  if (Array.isArray(recorded)) {
    for (const id of recorded) {
      if (!isSafeObjectKey(id) || seen.has(id) || !Object.hasOwn(map, id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  for (const id of Object.keys(map)) {
    if (!isSafeObjectKey(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function legacyLinks(system) {
  const links = Array.isArray(system?.links) ? system.links : [];
  return links.filter(isRecord);
}

function keyedLinks(system) {
  const map = mapOf(system?.[LINK_STORAGE_FIELDS.map]);
  if (!map) return legacyLinks(system);
  const links = [];
  for (const id of orderedMapIds(system, map)) {
    const value = map[id];
    if (!isRecord(value)) continue;
    // The map key is the identity authority. A missing/mismatched stored id is repaired in the
    // returned value without mutating the document.
    links.push(value.id === id ? value : { ...cloneValue(value), id });
  }
  return links;
}

/**
 * Read the authoritative links for a page/system, never throwing on malformed or legacy data.
 * Version 0/missing reads the legacy array; version >= 1 reads the keyed map in migration order,
 * with unknown later keys appended in object insertion order.
 */
export function readLinks(pageOrSystem) {
  const system = asSystem(pageOrSystem);
  if (!system) return [];
  if (readVersion(system) >= LINK_STORAGE_VERSION.KEYED) return keyedLinks(system);
  return legacyLinks(system);
}

/** Read tombstones as an object of valid id-keyed records. Always returns an object. */
export function readTombstones(pageOrSystem) {
  const system = asSystem(pageOrSystem);
  const source = mapOf(system?.[LINK_STORAGE_FIELDS.tombstones]);
  if (!source) return {};
  const tombstones = {};
  for (const id of Object.keys(source)) {
    if (!isSafeObjectKey(id)) continue;
    const value = source[id];
    if (!isRecord(value)) continue;
    tombstones[id] = cloneValue(value);
  }
  return tombstones;
}

/** True when the id has an own tombstone entry. Malformed entries still block resurrection. */
export function isTombstoned(pageOrSystem, linkId) {
  if (!isSafeObjectKey(linkId)) return false;
  const system = asSystem(pageOrSystem);
  const tombstones = mapOf(system?.[LINK_STORAGE_FIELDS.tombstones]);
  return !!tombstones && Object.hasOwn(tombstones, linkId) && tombstones[linkId] != null;
}

function tombstoneSource(options) {
  if (isRecord(options?.tombstones)) return options.tombstones;
  const system = asSystem(options?.system);
  return mapOf(system?.[LINK_STORAGE_FIELDS.tombstones]);
}

function tombstonedIn(options, linkId) {
  const source = tombstoneSource(options);
  if (!source || !isSafeObjectKey(linkId)) return false;
  return Object.hasOwn(source, linkId) && source[linkId] != null;
}

function normalizeTombstone(tombstone, options = {}) {
  const base = {
    at: Number.isFinite(options.at) && options.at >= 0 ? options.at : 0,
    by: typeof options.by === "string" ? options.by.slice(0, MAX_ID_BYTES) : "",
    reason: typeof options.reason === "string" ? options.reason.slice(0, MAX_ID_BYTES) : "deleted"
  };
  if (tombstone === undefined || tombstone === null || tombstone === true) {
    return { ok: true, tombstone: base };
  }
  if (!isRecord(tombstone)) return { ok: false, reason: "tombstone-not-object" };
  const at = tombstone.at ?? base.at;
  const by = tombstone.by ?? base.by;
  const reason = tombstone.reason ?? base.reason;
  if (!Number.isFinite(at) || at < 0) return { ok: false, reason: "tombstone-at-invalid" };
  if (typeof by !== "string" || by.length > MAX_ID_BYTES) {
    return { ok: false, reason: "tombstone-by-invalid" };
  }
  if (typeof reason !== "string" || reason.length > MAX_ID_BYTES) {
    return { ok: false, reason: "tombstone-reason-invalid" };
  }
  return { ok: true, tombstone: { at, by, reason } };
}

function linkProblem(linkId, link, limits) {
  if (!isRecord(link)) return "link-not-object";
  if (!isSafeObjectKey(linkId)) return "unsafe-link-id";
  for (const key of Object.keys(link)) {
    if (!isSafeObjectKey(key)) return "unsafe-link-field";
  }
  if (link.id !== linkId) return "link-id-mismatch";
  if (!isSafeObjectKey(link.targetId)) return "invalid-target-id";
  if (link.pins !== undefined && (!Array.isArray(link.pins) || link.pins.length > 64)) {
    return "pins-not-bounded";
  }
  if (link.routeAnchors !== undefined) {
    if (!Array.isArray(link.routeAnchors) || link.routeAnchors.length > 24) {
      return "route-anchors-not-bounded";
    }
    for (const entry of link.routeAnchors) {
      if (!isRecord(entry) || !isSafeObjectKey(entry.noteId) || typeof entry.anchorId !== "string") {
        return "route-anchor-malformed";
      }
    }
  }
  if (jsonBytes(link) > limits.maxLinkBytes) return "link-oversize";
  return null;
}

function fieldProblem(field, value, limits) {
  if (!MUTABLE_FIELD_SET.has(field)) return `field-not-mutable:${field}`;
  if (value === undefined) return null;
  if (field === "pins" && (!Array.isArray(value) || value.length > 64)) return "pins-not-bounded";
  if (field === "routeAnchors") {
    if (!Array.isArray(value) || value.length > 24) return "route-anchors-not-bounded";
    for (const entry of value) {
      if (!isRecord(entry) || !isSafeObjectKey(entry.noteId) || typeof entry.anchorId !== "string") {
        return "route-anchor-malformed";
      }
    }
  }
  if (jsonBytes(value) > limits.maxFieldBytes) return "field-oversize";
  return null;
}

function limitsWith(options) {
  return { ...LINK_STORE_LIMITS, ...(options?.limits ?? {}) };
}

function fail(reason, extra = {}) {
  return { ok: false, reason, changes: {}, ...extra };
}

function explicitVersionProblem(version) {
  if (version === undefined) return null;
  if (version !== LINK_STORAGE_VERSION.KEYED) return "unsupported-version";
  return null;
}

function currentMapBytes(system) {
  return jsonBytes(mapOf(system?.[LINK_STORAGE_FIELDS.map]) ?? {});
}

/**
 * Plan one keyed add/upsert. Returns `{ ok, changes }`; `changes` is a plain object suitable for
 * `page.update(changes)` with Foundry's dotted-path merge semantics. Existing fields absent from
 * `link` are *not* deleted (that is merge-upsert semantics); use a patch with `undefined` values
 * for explicit removals.
 */
export function planLinkUpsert(linkId, link, options = {}) {
  const limits = limitsWith(options);
  const version = options.version ?? LINK_STORAGE_VERSION.KEYED;
  const versionProblem = explicitVersionProblem(version);
  if (versionProblem) return fail(versionProblem);
  if (!isSafeObjectKey(linkId)) return fail("unsafe-link-id");
  if (!isRecord(link)) return fail("link-not-object");

  const normalized = cloneValue(link);
  if (normalized.id === undefined) normalized.id = linkId;
  const problem = linkProblem(linkId, normalized, limits);
  if (problem) return fail(problem);
  if (tombstonedIn(options, linkId)) return fail("tombstoned");

  const system = asSystem(options.system);
  if (system) {
    const systemVersion = readVersion(system);
    if (systemVersion !== LINK_STORAGE_VERSION.KEYED) return fail("page-not-migrated");
    const map = mapOf(system[LINK_STORAGE_FIELDS.map]) ?? {};
    const existing = map[linkId];
    if (existing === undefined && Object.keys(map).length >= limits.maxLinks) {
      return fail("link-limit");
    }
    const projected = existing === undefined
      ? normalized
      : { ...cloneValue(existing), ...normalized, id: linkId };
    const projectedProblem = linkProblem(linkId, projected, limits);
    if (projectedProblem) return fail(projectedProblem);
    if (jsonBytes({ ...map, [linkId]: projected }) > limits.maxMapBytes) {
      return fail("map-oversize");
    }
  }

  return {
    ok: true,
    changes: {
      [`system.${LINK_STORAGE_FIELDS.version}`]: LINK_STORAGE_VERSION.KEYED,
      [`system.${LINK_STORAGE_FIELDS.map}.${linkId}`]: normalized
    },
    link: normalized
  };
}

/** Dotted keyed update or `null` when the id/link/tombstone/version is rejected. */
export function linkUpsertChanges(linkId, link, options = {}) {
  const plan = planLinkUpsert(linkId, link, options);
  return plan.ok ? plan.changes : null;
}

/**
 * Plan a field-level patch. Each field becomes its own dotted path so Foundry merges concurrent
 * patches to different fields. `undefined` emits an explicit Foundry deletion (`-=field`).
 */
export function planLinkPatch(linkId, fields, options = {}) {
  const limits = limitsWith(options);
  const versionProblem = explicitVersionProblem(options.version);
  if (versionProblem) return fail(versionProblem);
  if (!isSafeObjectKey(linkId)) return fail("unsafe-link-id");
  if (!isRecord(fields) || Object.keys(fields).length === 0) return fail("patch-empty");
  if (Object.keys(fields).length > 64) return fail("patch-too-large");
  if (tombstonedIn(options, linkId)) return fail("tombstoned");

  const system = asSystem(options.system);
  let current = null;
  if (system) {
    if (readVersion(system) !== LINK_STORAGE_VERSION.KEYED) return fail("page-not-migrated");
    const map = mapOf(system[LINK_STORAGE_FIELDS.map]) ?? {};
    current = isRecord(map[linkId]) ? map[linkId] : null;
    if (!current) return fail("missing-link");
  }

  const changes = {};
  const projected = current ? cloneValue(current) : { id: linkId };
  for (const [field, value] of Object.entries(fields)) {
    const problem = fieldProblem(field, value, limits);
    if (problem) return fail(problem);
    if (value === undefined) {
      changes[`system.${LINK_STORAGE_FIELDS.map}.${linkId}.-=${field}`] = null;
      delete projected[field];
    } else {
      changes[`system.${LINK_STORAGE_FIELDS.map}.${linkId}.${field}`] = cloneValue(value);
      projected[field] = cloneValue(value);
    }
  }

  if (system) {
    const map = mapOf(system[LINK_STORAGE_FIELDS.map]) ?? {};
    const projectedProblem = linkProblem(linkId, projected, limits);
    if (projectedProblem) return fail(projectedProblem);
    if (jsonBytes({ ...map, [linkId]: projected }) > limits.maxMapBytes) {
      return fail("map-oversize");
    }
  }

  return { ok: true, changes, fields: Object.keys(changes) };
}

/** Field-level dotted changes or `null` when rejected. */
export function linkPatchChanges(linkId, fields, options = {}) {
  const plan = planLinkPatch(linkId, fields, options);
  return plan.ok ? plan.changes : null;
}

/**
 * Plan a delete: the tombstone is the first change after an optional version write, then the map
 * entry is removed. Keeping that order makes an interrupted update leave a tombstone rather than
 * an untracked deletion.
 */
export function planLinkDelete(linkId, tombstone, options = {}) {
  const limits = limitsWith(options);
  const versionProblem = explicitVersionProblem(options.version);
  if (versionProblem) return fail(versionProblem);
  if (!isSafeObjectKey(linkId)) return fail("unsafe-link-id");
  const normalized = normalizeTombstone(tombstone, options);
  if (!normalized.ok) return fail(normalized.reason);
  if (jsonBytes(normalized.tombstone) > limits.maxTombstoneBytes) {
    return fail("tombstone-oversize");
  }

  const system = asSystem(options.system);
  if (system) {
    if (readVersion(system) !== LINK_STORAGE_VERSION.KEYED) return fail("page-not-migrated");
    const tombstones = mapOf(system[LINK_STORAGE_FIELDS.tombstones]) ?? {};
    const already = Object.hasOwn(tombstones, linkId) && tombstones[linkId] != null;
    if (!already && Object.keys(tombstones).length >= limits.maxTombstones) {
      return fail("tombstone-limit");
    }
    if (jsonBytes({ ...tombstones, [linkId]: normalized.tombstone }) > limits.maxTombstoneMapBytes) {
      return fail("tombstone-map-oversize");
    }
  }

  const changes = {};
  if (options.version !== undefined) {
    changes[`system.${LINK_STORAGE_FIELDS.version}`] = LINK_STORAGE_VERSION.KEYED;
  }
  changes[`system.${LINK_STORAGE_FIELDS.tombstones}.${linkId}`] = normalized.tombstone;
  changes[`system.${LINK_STORAGE_FIELDS.map}.-=${linkId}`] = null;
  return { ok: true, changes, tombstone: normalized.tombstone };
}

/** Tombstone-first delete changes or `null` when rejected. */
export function linkDeleteChanges(linkId, tombstone, options = {}) {
  const plan = planLinkDelete(linkId, tombstone, options);
  return plan.ok ? plan.changes : null;
}

/**
 * Explicitly resolve/remove a tombstone. This is the only path that allows a later add/update
 * for the id; ordinary edits never clear a tombstone.
 */
export function linkResolveTombstoneChanges(linkId) {
  if (!isSafeObjectKey(linkId)) return null;
  return { [`system.${LINK_STORAGE_FIELDS.tombstones}.-=${linkId}`]: null };
}

/** Alias with the explicit "clear" wording used by some callers. */
export const linkClearTombstoneChanges = linkResolveTombstoneChanges;

/**
 * Plan migration of a legacy page to keyed storage.
 *
 * - Idempotent: version 1 is a no-op (`changed: false`, empty changes).
 * - Copies every legacy link in array order into `linkMap`; `linkMigration.ids` records that order.
 * - Leaves the legacy `links` array untouched and returns a rollback plan for audit.
 * - Refuses malformed/duplicate/oversized legacy data instead of partially migrating it.
 */
export function migratePageToKeyed(pageOrSystem, options = {}) {
  const limits = limitsWith(options);
  const system = asSystem(pageOrSystem);
  if (!system) return fail("system-not-object");

  const fromVersion = readVersion(system);
  if (fromVersion > LINK_STORAGE_VERSION.KEYED) return fail("unsupported-version");
  if (fromVersion === LINK_STORAGE_VERSION.KEYED) {
    if (!mapOf(system[LINK_STORAGE_FIELDS.map])) return fail("keyed-map-missing");
    return {
      ok: true,
      changed: false,
      idempotent: true,
      fromVersion,
      toVersion: LINK_STORAGE_VERSION.KEYED,
      changes: {},
      links: readLinks(system),
      record: isRecord(system[LINK_STORAGE_FIELDS.migration])
        ? cloneValue(system[LINK_STORAGE_FIELDS.migration])
        : null
    };
  }

  const legacy = system.links;
  if (legacy !== undefined && legacy !== null && !Array.isArray(legacy)) {
    return fail("legacy-links-not-array");
  }
  const sourceLinks = Array.isArray(legacy) ? legacy : [];
  if (sourceLinks.length > limits.maxLinks) return fail("link-limit");

  const map = {};
  const ids = [];
  for (let index = 0; index < sourceLinks.length; index += 1) {
    const link = sourceLinks[index];
    if (!isRecord(link)) {
      return fail("malformed-legacy-link", { detail: { index, problem: "not-object" } });
    }
    const linkId = link.id;
    if (!isSafeObjectKey(linkId)) {
      return fail("malformed-legacy-link", { detail: { index, problem: "invalid-id" } });
    }
    if (Object.hasOwn(map, linkId)) {
      return fail("duplicate-legacy-link-id", { detail: { index, linkId } });
    }
    const normalized = cloneValue(link);
    const problem = linkProblem(linkId, normalized, limits);
    if (problem) return fail("malformed-legacy-link", { detail: { index, linkId, problem } });
    if (isTombstoned(system, linkId) && options.allowTombstoned !== true) {
      return fail("tombstoned-legacy-link", { detail: { index, linkId } });
    }
    map[linkId] = normalized;
    ids.push(linkId);
  }
  if (jsonBytes(map) > limits.maxMapBytes) return fail("map-oversize");
  if (ids.length > limits.maxMigrationIds) return fail("migration-ids-limit");

  const record = {
    version: LINK_STORAGE_VERSION.KEYED,
    from: LINK_STORAGE_VERSION.LEGACY,
    at: Number.isFinite(options.at) && options.at >= 0 ? options.at : 0,
    by: typeof options.by === "string" ? options.by.slice(0, MAX_ID_BYTES) : "",
    count: ids.length,
    ids
  };

  const changes = {};
  // A failed earlier migration may have left keyed entries. Delete every safe existing key
  // before the per-link writes: Foundry merges plain objects, so this is what makes the copy
  // exact even when a stale keyed link had extra fields. Unsafe keys are left alone because they
  // cannot be expressed as dotted paths; readLinks ignores them.
  //
  // Deliberately do NOT assign the whole `linkMap` object here. A whole-map write planned from a
  // stale legacy snapshot would merge over a newer concurrent keyed add. Deleting only keys this
  // plan saw and writing each legacy link at its own key lets a concurrent add with a different
  // id survive in either arrival order. Same-id/same-field remains last-write-wins.
  const existingMap = mapOf(system[LINK_STORAGE_FIELDS.map]);
  if (existingMap) {
    for (const key of Object.keys(existingMap)) {
      if (isSafeObjectKey(key)) {
        changes[`system.${LINK_STORAGE_FIELDS.map}.-=${key}`] = null;
      }
    }
  }
  // An empty legacy page still needs a linkMap field so version 1 is readable and a second
  // migration is a true no-op. An empty-object merge cannot erase a concurrent keyed add.
  if (!existingMap && ids.length === 0) {
    changes[`system.${LINK_STORAGE_FIELDS.map}`] = {};
  }
  for (const id of ids) {
    changes[`system.${LINK_STORAGE_FIELDS.map}.${id}`] = map[id];
  }
  changes[`system.${LINK_STORAGE_FIELDS.version}`] = LINK_STORAGE_VERSION.KEYED;
  changes[`system.${LINK_STORAGE_FIELDS.migration}`] = record;

  const legacySnapshot = cloneValue(sourceLinks);
  return {
    ok: true,
    changed: true,
    idempotent: false,
    fromVersion,
    toVersion: LINK_STORAGE_VERSION.KEYED,
    changes,
    links: cloneValue(sourceLinks),
    map,
    record,
    legacyLinks: legacySnapshot,
    rollback: {
      changes: {
        [`system.links`]: legacySnapshot,
        [`system.${LINK_STORAGE_FIELDS.version}`]: LINK_STORAGE_VERSION.LEGACY
      },
      legacyLinks: legacySnapshot
    }
  };
}

/**
 * Plan a rollback/materialisation from keyed storage to the legacy array. Writes the current
 * links in read order and version 0. Keyed fields remain as a dormant backup; run a migration to
 * make them authoritative again. Idempotent at version 0.
 */
export function materializeToLegacy(pageOrSystem, options = {}) {
  const system = asSystem(pageOrSystem);
  if (!system) return fail("system-not-object");
  const fromVersion = readVersion(system);
  if (fromVersion > LINK_STORAGE_VERSION.KEYED) return fail("unsupported-version");
  const links = readLinks(system).map(cloneValue);
  const existing = Array.isArray(system.links) ? system.links : null;
  const unchanged = fromVersion === LINK_STORAGE_VERSION.LEGACY
    && existing !== null
    && stableStringify(existing) === stableStringify(links);
  if (unchanged) {
    return {
      ok: true,
      changed: false,
      fromVersion,
      toVersion: LINK_STORAGE_VERSION.LEGACY,
      changes: {},
      links
    };
  }
  return {
    ok: true,
    changed: true,
    fromVersion,
    toVersion: LINK_STORAGE_VERSION.LEGACY,
    changes: {
      "system.links": links,
      [`system.${LINK_STORAGE_FIELDS.version}`]: LINK_STORAGE_VERSION.LEGACY
    },
    links,
    materializedAt: Number.isFinite(options.at) && options.at >= 0 ? options.at : 0
  };
}

/**
 * Size report for bounds monitoring: bytes per link, the whole map, tombstones and the legacy
 * array, plus over-limit flags. Malformed values contribute zero rather than throwing.
 */
export function linkStoreSizeReport(pageOrSystem, options = {}) {
  const limits = limitsWith(options);
  const system = asSystem(pageOrSystem);
  const version = system ? readVersion(system) : LINK_STORAGE_VERSION.LEGACY;
  const links = readLinks(system);
  const map = mapOf(system?.[LINK_STORAGE_FIELDS.map]) ?? {};
  const tombstones = mapOf(system?.[LINK_STORAGE_FIELDS.tombstones]) ?? {};
  const legacy = Array.isArray(system?.links) ? system.links : [];

  const perLink = links.map(link => ({
    id: typeof link.id === "string" ? link.id : null,
    bytes: jsonBytes(link)
  }));
  const perTombstone = Object.keys(tombstones)
    .filter(isSafeObjectKey)
    .map(id => ({ id, bytes: jsonBytes(tombstones[id]) }));

  const linkBytes = perLink.reduce((total, entry) => total + entry.bytes, 0);
  const mapBytes = jsonBytes(map);
  const tombstoneBytes = jsonBytes(tombstones);
  const legacyBytes = jsonBytes(legacy);
  const largestLinkBytes = perLink.reduce((largest, entry) => Math.max(largest, entry.bytes), 0);
  const largestTombstoneBytes = perTombstone.reduce(
    (largest, entry) => Math.max(largest, entry.bytes), 0
  );

  return {
    version,
    counts: {
      links: links.length,
      map: Object.keys(map).filter(isSafeObjectKey).length,
      tombstones: perTombstone.length,
      legacy: legacy.length
    },
    bytes: {
      links: linkBytes,
      map: mapBytes,
      tombstones: tombstoneBytes,
      legacy: legacyBytes,
      total: legacyBytes + mapBytes + tombstoneBytes
    },
    largestLinkBytes,
    largestTombstoneBytes,
    perLink,
    perTombstone,
    limits: { ...limits },
    over: {
      linkCount: links.length > limits.maxLinks,
      linkBytes: largestLinkBytes > limits.maxLinkBytes,
      mapBytes: mapBytes > limits.maxMapBytes,
      tombstoneCount: perTombstone.length > limits.maxTombstones,
      tombstoneBytes: tombstoneBytes > limits.maxTombstoneMapBytes,
      largestTombstoneBytes: largestTombstoneBytes > limits.maxTombstoneBytes
    }
  };
}

function mergeRecord(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (key.startsWith("-=")) {
      delete target[key.slice(2)];
      continue;
    }
    if (value === undefined) continue;
    if (isPlainObject(value)) {
      if (!isPlainObject(target[key])) target[key] = {};
      mergeRecord(target[key], value);
    } else {
      target[key] = cloneValue(value);
    }
  }
  return target;
}

function safePathSegments(path) {
  if (typeof path !== "string" || path === "") return null;
  const parts = path.split(".");
  if (parts[0] !== "system" || parts.length < 2) return null;
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index];
    const name = part.startsWith("-=") ? part.slice(2) : part;
    if (!isSafeObjectKey(name)) return null;
  }
  return parts;
}

/**
 * Simulate Foundry's recursive dotted-path update on a copied system object. Arrays and scalars
 * replace; plain objects merge; `-=key` deletes. This is exported so tests can prove keyed merge
 * behaviour without a live Foundry document.
 */
export function applyFoundryChanges(pageOrSystem, changes) {
  const system = asSystem(pageOrSystem);
  if (!system) return {};
  const next = cloneValue(system);
  if (!isRecord(changes)) return next;

  for (const [path, value] of Object.entries(changes)) {
    const parts = safePathSegments(path);
    if (!parts) continue;
    let target = next;
    let valid = true;
    for (let index = 1; index < parts.length - 1; index += 1) {
      const part = parts[index];
      if (part.startsWith("-=")) {
        valid = false;
        break;
      }
      if (!isPlainObject(target[part])) target[part] = {};
      target = target[part];
    }
    if (!valid) continue;
    const last = parts[parts.length - 1];
    if (last.startsWith("-=")) {
      delete target[last.slice(2)];
    } else if (isPlainObject(value)) {
      if (!isPlainObject(target[last])) target[last] = {};
      mergeRecord(target[last], value);
    } else if (value !== undefined) {
      target[last] = cloneValue(value);
    }
  }
  return next;
}

function touchedLinkIds(changes) {
  const ids = new Set();
  if (!isRecord(changes)) return ids;
  for (const [path, value] of Object.entries(changes)) {
    const parts = typeof path === "string" ? path.split(".") : [];
    if (parts[0] !== "system" || parts[1] !== LINK_STORAGE_FIELDS.map) continue;
    if (parts.length === 2 && isRecord(value)) {
      for (const id of Object.keys(value)) {
        if (isSafeObjectKey(id)) ids.add(id);
      }
      continue;
    }
    if (parts.length < 3) continue;
    const id = parts[2].startsWith("-=") ? parts[2].slice(2) : parts[2];
    if (isSafeObjectKey(id)) ids.add(id);
  }
  return ids;
}

/**
 * Apply a sequence of keyed changes with the tombstone guard the real write path must use.
 *
 * This deliberately models a *guarded* Foundry merge: before each update, link ids it would
 * touch are checked against the current tombstones. A stale patch/add for a deleted id is
 * rejected instead of recreating a partial map entry. Delete updates are allowed because they
 * write the tombstone themselves. `updates` may be changes objects or `{ changes }` plans.
 */
export function simulateKeyedMerge(pageOrSystem, updates, options = {}) {
  let current = cloneValue(asSystem(pageOrSystem) ?? {});
  const guard = options.guardTombstones !== false;
  const applied = [];
  const rejected = [];
  const list = Array.isArray(updates) ? updates : [updates];

  list.forEach((update, index) => {
    const changes = isRecord(update?.changes) ? update.changes : update;
    if (!isRecord(changes)) {
      rejected.push({ index, reason: "changes-not-object" });
      return;
    }
    const ids = touchedLinkIds(changes);
    const writesTombstone = Object.keys(changes).some(path =>
      path.startsWith(`system.${LINK_STORAGE_FIELDS.tombstones}.`)
      || path === `system.${LINK_STORAGE_FIELDS.tombstones}`);
    if (guard && !writesTombstone) {
      const blocked = [...ids].filter(id => isTombstoned(current, id));
      if (blocked.length) {
        rejected.push({ index, reason: "tombstoned", linkIds: blocked });
        return;
      }
    }
    current = applyFoundryChanges(current, changes);
    applied.push({ index, linkIds: [...ids] });
  });

  return {
    system: current,
    links: readLinks(current),
    tombstones: readTombstones(current),
    applied,
    rejected
  };
}
