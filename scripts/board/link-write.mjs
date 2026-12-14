/**
 * Migration-aware link write plans for shared handlers.
 *
 * Every shared link writer must migrate a legacy page to keyed storage in the same page update
 * that performs its change. This module composes `link-store.mjs` plans without ever writing a
 * whole `linkMap` object, so concurrent writers changing different ids/fields merge.
 */

import {
  applyFoundryChanges,
  migratePageToKeyed,
  planLinkDelete,
  planLinkPatch,
  planLinkUpsert
} from "./link-store.mjs";

function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function mergeChanges(...parts) {
  const changes = {};
  for (const part of parts) {
    if (!isObject(part)) continue;
    Object.assign(changes, part);
  }
  return changes;
}

/**
 * Return `{ok, system, changes}` where `system` is the projected post-migration system used for
 * validation and `changes` must be written with the caller's own changes in one update.
 */
export function keyedBase(page, { at = Date.now(), by = "" } = {}) {
  const system = page?.system;
  if (!isObject(system)) return { ok: false, reason: "missing-system" };
  const version = system.linkStorageVersion;
  if (version === 1) return { ok: true, system, changes: {} };
  // Unknown/future versions are not silently coerced to the legacy array or the v1 map.
  if (version !== undefined && version !== null && version !== 0) {
    return { ok: false, reason: "unsupported-graph-version" };
  }
  const plan = migratePageToKeyed(system, { at, by });
  if (!plan.ok) return { ok: false, reason: plan.reason };
  return {
    ok: true,
    system: applyFoundryChanges(system, plan.changes),
    changes: plan.changes,
    migrated: true
  };
}

/** Add (or merge-upsert) one link and any required page migration in one change object. */
export function planAddLink(page, link, options = {}) {
  const base = keyedBase(page, options);
  if (!base.ok) return base;
  const plan = planLinkUpsert(link?.id, link, {
    ...options,
    system: base.system,
    tombstones: base.system.linkTombstones
  });
  if (!plan.ok) return { ok: false, reason: plan.reason };
  return {
    ok: true,
    changes: mergeChanges(base.changes, plan.changes),
    system: base.system,
    link: plan.link,
    migrated: base.migrated === true
  };
}

/** Patch one existing link's fields (undefined emits an explicit field deletion). */
export function planPatchLink(page, linkId, fields, options = {}) {
  const base = keyedBase(page, options);
  if (!base.ok) return base;
  const plan = planLinkPatch(linkId, fields, {
    ...options,
    system: base.system,
    tombstones: base.system.linkTombstones
  });
  if (!plan.ok) return { ok: false, reason: plan.reason };
  return {
    ok: true,
    changes: mergeChanges(base.changes, plan.changes),
    system: base.system,
    fields: plan.fields,
    migrated: base.migrated === true
  };
}

/** Tombstone-first delete of one link. */
export function planDeleteLink(page, linkId, tombstone = {}, options = {}) {
  const base = keyedBase(page, options);
  if (!base.ok) return base;
  const plan = planLinkDelete(linkId, tombstone, {
    ...options,
    system: base.system,
    tombstones: base.system.linkTombstones
  });
  if (!plan.ok) return { ok: false, reason: plan.reason };
  return {
    ok: true,
    changes: mergeChanges(base.changes, plan.changes),
    system: base.system,
    tombstone: plan.tombstone,
    migrated: base.migrated === true
  };
}

/** Merge dependent keyed layout changes (anchors/pins) into a link plan's change object. */
export function withLayoutChanges(plan, layoutChanges) {
  if (!plan?.ok) return plan;
  return { ...plan, changes: mergeChanges(plan.changes, layoutChanges) };
}
