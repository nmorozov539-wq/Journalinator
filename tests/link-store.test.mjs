import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LINK_STORAGE_VERSION,
  LINK_STORE_LIMITS,
  applyFoundryChanges,
  isTombstoned,
  linkDeleteChanges,
  linkPatchChanges,
  linkResolveTombstoneChanges,
  linkStoreSizeReport,
  linkUpsertChanges,
  materializeToLegacy,
  migratePageToKeyed,
  readLinks,
  readTombstones,
  simulateKeyedMerge
} from "../scripts/board/link-store.mjs";

const legacyFixture = JSON.parse(readFileSync(
  new URL("./fixtures/link-store-legacy.json", import.meta.url), "utf8"
));
const keyedFixture = JSON.parse(readFileSync(
  new URL("./fixtures/link-store-keyed.json", import.meta.url), "utf8"
));

const clone = value => JSON.parse(JSON.stringify(value));
const legacySystem = () => clone(legacyFixture.system);
const migrationChanges = () => migratePageToKeyed(legacySystem()).changes;

function keyedSystem() {
  return applyFoundryChanges(legacySystem(), migrationChanges());
}

function apply(system, changes) {
  return applyFoundryChanges(system, changes);
}

function newLink(id, targetId, overrides = {}) {
  return {
    id,
    targetId,
    sourceAnchorId: "",
    targetAnchorId: "",
    pins: [],
    routeAnchors: [],
    label: `Thread ${id}`,
    direction: "none",
    color: "",
    lineStyle: "solid",
    origin: "drawn",
    edited: false,
    createdBy: "user000000000001",
    ...overrides
  };
}

function idsOf(links) {
  return links.map(link => link.id);
}

test("readLinks reads legacy arrays and falls back safely on malformed keyed data", () => {
  const legacy = legacySystem();
  assert.deepEqual(readLinks(legacy), legacy.links);
  assert.deepEqual(readLinks({ system: legacy }), legacy.links);
  assert.deepEqual(readLinks({ links: legacy.links }), legacy.links);

  assert.deepEqual(readLinks(null), []);
  assert.deepEqual(readLinks({}), []);
  assert.deepEqual(readLinks({ system: null }), []);

  const malformedMap = {
    ...legacy,
    linkStorageVersion: 1,
    linkMap: "not-an-object"
  };
  assert.deepEqual(readLinks(malformedMap), legacy.links, "malformed keyed map falls back to legacy");

  const partial = {
    ...legacy,
    linkStorageVersion: 1,
    linkMap: {
      "bad id": { targetId: "note000000000009" },
      "link000000000009": 42,
      "link000000000010": { targetId: "note000000000010" }
    }
  };
  const links = readLinks(partial);
  assert.deepEqual(idsOf(links), ["link000000000010"]);
  assert.equal(links[0].id, "link000000000010", "the map key repairs a missing stored id");
});

test("migration writes each legacy link as its own keyed path", () => {
  const system = legacySystem();
  const before = clone(system);
  const plan = migratePageToKeyed(system, { at: 500, by: "user000000000001" });

  assert.equal(plan.ok, true);
  assert.equal(plan.changed, true);
  assert.deepEqual(system, before, "migration planning is pure");
  assert.deepEqual(Object.keys(plan.changes), [
    "system.linkMap.link000000000001",
    "system.linkMap.link000000000002",
    "system.linkMap.link000000000003",
    "system.linkStorageVersion",
    "system.linkMigration"
  ]);
  assert.deepEqual(plan.changes["system.linkMap.link000000000001"], legacyFixture.system.links[0]);
  assert.equal(Object.hasOwn(plan.changes, "system.linkMap"), false,
    "non-empty migration must not write the whole map");
  assert.deepEqual(plan.changes["system.linkMigration"], {
    version: 1,
    from: 0,
    at: 500,
    by: "user000000000001",
    count: 3,
    ids: ["link000000000001", "link000000000002", "link000000000003"]
  });

  const next = apply(system, plan.changes);
  assert.equal(next.linkStorageVersion, LINK_STORAGE_VERSION.KEYED);
  assert.deepEqual(next.linkMap, keyedFixture.system.linkMap);
  assert.deepEqual({ ...next.linkMigration, at: 0, by: "" }, keyedFixture.system.linkMigration);
  assert.deepEqual(next.links, legacyFixture.system.links, "the legacy array is preserved");
  assert.deepEqual(readLinks(next), legacyFixture.system.links);

  const standard = apply(system, migratePageToKeyed(system).changes);
  assert.deepEqual(standard.linkMigration, keyedFixture.system.linkMigration);
});

test("migration is idempotent at version 1", () => {
  const migrated = keyedSystem();
  const again = migratePageToKeyed(migrated);
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.equal(again.idempotent, true);
  assert.deepEqual(again.changes, {});
  assert.deepEqual(readLinks(migrated), legacyFixture.system.links);
});

test("materializeToLegacy round-trips the keyed links back to the legacy array", () => {
  const migrated = keyedSystem();
  const plan = materializeToLegacy(migrated);
  assert.equal(plan.ok, true);
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.links, legacyFixture.system.links);
  assert.deepEqual(Object.keys(plan.changes), ["system.links", "system.linkStorageVersion"]);

  const legacyAgain = apply(migrated, plan.changes);
  assert.equal(legacyAgain.linkStorageVersion, LINK_STORAGE_VERSION.LEGACY);
  assert.deepEqual(legacyAgain.links, legacyFixture.system.links);
  assert.deepEqual(readLinks(legacyAgain), legacyFixture.system.links);

  const second = materializeToLegacy(legacyAgain);
  assert.equal(second.changed, false);
  assert.deepEqual(second.changes, {});
});

test("migration and materialisation are deterministic across JSON reloads", () => {
  const migrated = keyedSystem();
  const reloaded = JSON.parse(JSON.stringify(migrated));
  const twice = JSON.parse(JSON.stringify(reloaded));

  assert.deepEqual(readLinks(reloaded), readLinks(migrated));
  assert.deepEqual(readLinks(twice), readLinks(migrated));
  assert.equal(JSON.stringify(readLinks(twice)), JSON.stringify(readLinks(reloaded)));
  assert.deepEqual(migratePageToKeyed(reloaded).changes, {});
  assert.deepEqual(materializeToLegacy(reloaded).links, legacyFixture.system.links);
});

test("empty legacy arrays migrate to an explicit empty keyed map", () => {
  const system = { schemaVersion: 2, links: [] };
  const plan = migratePageToKeyed(system);
  assert.equal(plan.ok, true);
  assert.equal(plan.record.count, 0);
  assert.deepEqual(Object.keys(plan.changes), [
    "system.linkMap",
    "system.linkStorageVersion",
    "system.linkMigration"
  ]);
  assert.deepEqual(plan.changes["system.linkMap"], {});

  const migrated = apply(system, plan.changes);
  assert.deepEqual(migrated.linkMap, {});
  assert.deepEqual(readLinks(migrated), []);
  assert.deepEqual(migratePageToKeyed(migrated).changes, {});

  const materialized = materializeToLegacy(migrated);
  assert.equal(materialized.changed, true);
  const back = apply(migrated, materialized.changes);
  assert.deepEqual(back.links, []);
  assert.equal(materializeToLegacy(back).changed, false);
});

test("a failed migration is inert and a retry overwrites stale keyed leftovers", () => {
  const broken = legacySystem();
  const originalLinks = clone(broken.links);
  broken.links = clone(broken.links);
  broken.links[1] = { id: broken.links[1].id };
  const failed = migratePageToKeyed(broken);
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "malformed-legacy-link");
  assert.deepEqual(failed.changes, {});

  broken.links = originalLinks;
  broken.linkMap = {
    "link000000000001": { ...broken.links[0], label: "stale", staleField: true },
    "link000000000099": { id: "link000000000099", targetId: "note000000000099" }
  };
  const retry = migratePageToKeyed(broken);
  assert.equal(retry.ok, true);
  assert.deepEqual(Object.keys(retry.changes).slice(0, 2), [
    "system.linkMap.-=link000000000001",
    "system.linkMap.-=link000000000099"
  ]);

  const next = apply(broken, retry.changes);
  assert.deepEqual(Object.keys(next.linkMap), [
    "link000000000001",
    "link000000000002",
    "link000000000003"
  ]);
  assert.deepEqual(next.linkMap, keyedFixture.system.linkMap);
});

test("linkUpsertChanges emits a keyed dotted update and rejects unsafe or tombstoned writes", () => {
  const system = keyedSystem();
  const link = newLink("link000000000004", "note000000000006");
  const changes = linkUpsertChanges(link.id, link, { system });
  assert.deepEqual(changes, {
    "system.linkStorageVersion": LINK_STORAGE_VERSION.KEYED,
    "system.linkMap.link000000000004": link
  });
  assert.deepEqual(apply(system, changes).linkMap[link.id], link);

  assert.equal(linkUpsertChanges(link.id, link, { system: legacySystem() }), null);
  assert.equal(linkUpsertChanges("bad id", link, { system }), null);
  assert.equal(linkUpsertChanges(link.id, { ...link, id: "other-id" }, { system }), null);

  const deleted = apply(system, linkDeleteChanges(
    "link000000000001",
    { at: 1, by: "user000000000001", reason: "delete" },
    { system }
  ));
  assert.equal(linkUpsertChanges("link000000000001", legacyFixture.system.links[0], {
    system: deleted
  }), null);

  const oversize = newLink("link000000000005", "note000000000007", {
    label: "x".repeat(LINK_STORE_LIMITS.maxLinkBytes)
  });
  assert.equal(linkUpsertChanges(oversize.id, oversize, { system }), null);
});

test("linkPatchChanges writes field paths and explicit field deletions", () => {
  const system = keyedSystem();
  const linkId = "link000000000001";
  const changes = linkPatchChanges(linkId, { label: "Patched", color: undefined }, { system });
  assert.deepEqual(changes, {
    "system.linkMap.link000000000001.label": "Patched",
    "system.linkMap.link000000000001.-=color": null
  });

  const next = apply(system, changes);
  assert.equal(next.linkMap[linkId].label, "Patched");
  assert.equal(Object.hasOwn(next.linkMap[linkId], "color"), false);

  assert.equal(linkPatchChanges(linkId, { label: "x" }, { system: legacySystem() }), null);
  assert.equal(linkPatchChanges("link000000000099", { label: "x" }, { system }), null);
  assert.equal(linkPatchChanges(linkId, { id: "other-id" }, { system }), null);

  const deleted = apply(system, linkDeleteChanges(
    linkId, { at: 1, by: "user000000000001", reason: "delete" }, { system }
  ));
  assert.equal(linkPatchChanges(linkId, { label: "late" }, { system: deleted }), null);
});

test("linkDeleteChanges writes the tombstone before deleting the map entry", () => {
  const system = keyedSystem();
  const linkId = "link000000000001";
  const changes = linkDeleteChanges(
    linkId,
    { at: 123, by: "user000000000001", reason: "user-delete" },
    { system }
  );
  assert.deepEqual(Object.keys(changes), [
    `system.linkTombstones.${linkId}`,
    `system.linkMap.-=${linkId}`
  ]);
  assert.deepEqual(changes[`system.linkTombstones.${linkId}`], {
    at: 123,
    by: "user000000000001",
    reason: "user-delete"
  });

  const next = apply(system, changes);
  assert.equal(isTombstoned(next, linkId), true);
  assert.equal(Object.hasOwn(next.linkMap, linkId), false);

  const resolve = linkResolveTombstoneChanges(linkId);
  assert.deepEqual(resolve, { [`system.linkTombstones.-=${linkId}`]: null });
  const resolved = apply(next, resolve);
  assert.equal(isTombstoned(resolved, linkId), false);
  assert.equal(Object.hasOwn(resolved.linkTombstones, linkId), false);

  assert.equal(linkDeleteChanges(linkId, { at: -1 }, { system }), null);
  const oneTombstone = apply(system, linkDeleteChanges(
    linkId, { at: 1, by: "u", reason: "r" }, { system }
  ));
  assert.equal(linkDeleteChanges(
    "link000000000004", { at: 1, by: "u", reason: "r" },
    { system: oneTombstone, limits: { maxTombstones: 1 } }
  ), null);
});

test("tombstones reject late add and update until explicitly resolved", () => {
  const system = keyedSystem();
  const linkId = "link000000000001";
  const deleted = apply(system, linkDeleteChanges(
    linkId, { at: 10, by: "user000000000001", reason: "delete" }, { system }
  ));

  assert.equal(linkUpsertChanges(linkId, legacyFixture.system.links[0], { system: deleted }), null);
  assert.equal(linkPatchChanges(linkId, { label: "late" }, { system: deleted }), null);
  assert.equal(isTombstoned(deleted, linkId), true);

  const resolved = apply(deleted, linkResolveTombstoneChanges(linkId));
  const readded = linkUpsertChanges(linkId, legacyFixture.system.links[0], { system: resolved });
  assert.ok(readded);
  const final = apply(resolved, readded);
  assert.deepEqual(readLinks(final).find(link => link.id === linkId), legacyFixture.system.links[0]);
  assert.equal(isTombstoned(final, linkId), false);
});

test("two stale clients adding different links both survive in either arrival order", () => {
  const base = keyedSystem();
  const first = newLink("link000000000004", "note000000000006");
  const second = newLink("link000000000005", "note000000000007");
  const firstChanges = linkUpsertChanges(first.id, first, { system: base });
  const secondChanges = linkUpsertChanges(second.id, second, { system: base });

  for (const updates of [[firstChanges, secondChanges], [secondChanges, firstChanges]]) {
    const result = simulateKeyedMerge(base, updates);
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(new Set(idsOf(result.links)), new Set([
      "link000000000001", "link000000000002", "link000000000003", first.id, second.id
    ]));
  }
});

test("two stale clients editing different links both survive in either arrival order", () => {
  const base = keyedSystem();
  const first = linkPatchChanges("link000000000001", { label: "Edited first" }, { system: base });
  const second = linkPatchChanges("link000000000002", { color: "blue" }, { system: base });

  for (const updates of [[first, second], [second, first]]) {
    const result = simulateKeyedMerge(base, updates);
    assert.deepEqual(result.rejected, []);
    assert.equal(result.links.find(link => link.id === "link000000000001").label, "Edited first");
    assert.equal(result.links.find(link => link.id === "link000000000002").color, "blue");
    assert.equal(result.links.find(link => link.id === "link000000000003").label, "Third thread");
  }
});

test("two stale clients deleting different links both survive in either arrival order", () => {
  const base = keyedSystem();
  const first = linkDeleteChanges(
    "link000000000001", { at: 1, by: "u1", reason: "delete" }, { system: base }
  );
  const second = linkDeleteChanges(
    "link000000000002", { at: 2, by: "u2", reason: "delete" }, { system: base }
  );

  for (const updates of [[first, second], [second, first]]) {
    const result = simulateKeyedMerge(base, updates);
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(idsOf(result.links), ["link000000000003"]);
    assert.equal(isTombstoned(result.system, "link000000000001"), true);
    assert.equal(isTombstoned(result.system, "link000000000002"), true);
  }
});

test("same-link different-field patches merge in either arrival order", () => {
  const base = keyedSystem();
  const linkId = "link000000000001";
  const label = linkPatchChanges(linkId, { label: "Merged label" }, { system: base });
  const color = linkPatchChanges(linkId, { color: "blue" }, { system: base });

  for (const updates of [[label, color], [color, label]]) {
    const result = simulateKeyedMerge(base, updates);
    const link = result.links.find(entry => entry.id === linkId);
    assert.equal(link.label, "Merged label");
    assert.equal(link.color, "blue");
    assert.equal(link.thickness, 7, "an untouched field is preserved");
  }
});

test("same-link same-field patches are last-write-wins", () => {
  const base = keyedSystem();
  const linkId = "link000000000001";
  const first = linkPatchChanges(linkId, { label: "first" }, { system: base });
  const second = linkPatchChanges(linkId, { label: "second" }, { system: base });

  const firstThenSecond = simulateKeyedMerge(base, [first, second]);
  assert.equal(firstThenSecond.links.find(link => link.id === linkId).label, "second");

  const secondThenFirst = simulateKeyedMerge(base, [second, first]);
  assert.equal(secondThenFirst.links.find(link => link.id === linkId).label, "first");
});

test("delete wins over a simultaneous edit and cannot resurrect", () => {
  const base = keyedSystem();
  const linkId = "link000000000001";
  const deletion = linkDeleteChanges(
    linkId, { at: 20, by: "user000000000001", reason: "delete" }, { system: base }
  );
  const lateEdit = linkPatchChanges(linkId, { label: "late edit" }, { system: base });
  const lateAdd = linkUpsertChanges(linkId, legacyFixture.system.links[0], { system: base });

  const deleteFirst = simulateKeyedMerge(base, [deletion, lateEdit, lateAdd]);
  assert.equal(deleteFirst.links.some(link => link.id === linkId), false);
  assert.equal(isTombstoned(deleteFirst.system, linkId), true);
  assert.ok(deleteFirst.rejected.some(entry => entry.reason === "tombstoned"));

  const editFirst = simulateKeyedMerge(base, [lateEdit, deletion]);
  assert.equal(editFirst.links.some(link => link.id === linkId), false);
  assert.equal(isTombstoned(editFirst.system, linkId), true);

  const addFirst = simulateKeyedMerge(base, [lateAdd, deletion]);
  assert.equal(addFirst.links.some(link => link.id === linkId), false);
  assert.equal(isTombstoned(addFirst.system, linkId), true);
});

test("a migration plan and a concurrent add both survive in either arrival order", () => {
  const migrated = keyedSystem();
  const migration = migratePageToKeyed(legacySystem());
  const added = newLink("link000000000004", "note000000000006");
  const addition = linkUpsertChanges(added.id, added, { system: migrated });

  const addThenMigrate = simulateKeyedMerge(migrated, [addition, migration.changes]);
  assert.deepEqual(addThenMigrate.rejected, []);
  assert.deepEqual(new Set(idsOf(addThenMigrate.links)), new Set([
    "link000000000001", "link000000000002", "link000000000003", added.id
  ]));
  assert.deepEqual(addThenMigrate.links.find(link => link.id === added.id), added);
  assert.equal(addThenMigrate.system.linkMigration.count, 3);

  const migrateThenAdd = simulateKeyedMerge(migrated, [migration.changes, addition]);
  assert.deepEqual(migrateThenAdd.rejected, []);
  assert.deepEqual(new Set(idsOf(migrateThenAdd.links)), new Set([
    "link000000000001", "link000000000002", "link000000000003", added.id
  ]));
  assert.deepEqual(migrateThenAdd.links.find(link => link.id === added.id), added);
});

test("same-id migration and add writes remain last-write-wins", () => {
  const migrated = keyedSystem();
  const migration = migratePageToKeyed(legacySystem());
  const linkId = "link000000000001";
  const replacement = linkUpsertChanges(
    linkId, { ...legacyFixture.system.links[0], label: "Replacement" }, { system: migrated }
  );

  const addThenMigrate = simulateKeyedMerge(migrated, [replacement, migration.changes]);
  assert.equal(addThenMigrate.links.find(link => link.id === linkId).label, "First thread");

  const migrateThenAdd = simulateKeyedMerge(migrated, [migration.changes, replacement]);
  assert.equal(migrateThenAdd.links.find(link => link.id === linkId).label, "Replacement");
});

test("malformed inputs are inert and never throw", () => {
  assert.deepEqual(readLinks(undefined), []);
  assert.deepEqual(readLinks("nope"), []);
  assert.deepEqual(readTombstones(null), {});
  assert.deepEqual(readTombstones({ linkTombstones: { "bad id": {}, ok: null } }), {});

  const failedNull = migratePageToKeyed(null);
  assert.equal(failedNull.ok, false);
  assert.deepEqual(failedNull.changes, {});

  const failedLinks = migratePageToKeyed({ links: "not-an-array" });
  assert.equal(failedLinks.ok, false);
  assert.deepEqual(failedLinks.changes, {});

  const failedDuplicate = migratePageToKeyed({
    links: [
      { id: "link000000000001", targetId: "note000000000002" },
      { id: "link000000000001", targetId: "note000000000003" }
    ]
  });
  assert.equal(failedDuplicate.ok, false);
  assert.deepEqual(failedDuplicate.changes, {});

  assert.equal(linkUpsertChanges(null, {}, {}), null);
  assert.equal(linkPatchChanges("bad id", { label: "x" }, {}), null);
  assert.equal(linkDeleteChanges("bad id", {}, {}), null);
  assert.equal(linkResolveTombstoneChanges("bad id"), null);

  const unsafe = applyFoundryChanges({}, {
    "system.linkMap.__proto__.polluted": true,
    "system.linkMap.link000000000001.label": "safe"
  });
  assert.equal(Object.hasOwn(unsafe.linkMap ?? {}, "link000000000001"), true);
  assert.equal({}.polluted, undefined);
});

test("size report covers per-link, map and tombstone bytes and over-limit flags", () => {
  const system = keyedSystem();
  const deleted = apply(system, linkDeleteChanges(
    "link000000000001", { at: 1, by: "u", reason: "delete" }, { system }
  ));
  const report = linkStoreSizeReport(deleted);

  assert.equal(report.version, LINK_STORAGE_VERSION.KEYED);
  assert.deepEqual(report.counts, { links: 2, map: 2, tombstones: 1, legacy: 3 });
  assert.equal(report.perLink.length, 2);
  assert.deepEqual(report.perLink.map(entry => entry.id), [
    "link000000000002", "link000000000003"
  ]);
  assert.deepEqual(report.perTombstone.map(entry => entry.id), ["link000000000001"]);
  assert.ok(report.bytes.map > 0);
  assert.ok(report.bytes.tombstones > 0);
  assert.ok(report.bytes.total > report.bytes.map);
  assert.deepEqual(report.over, {
    linkCount: false,
    linkBytes: false,
    mapBytes: false,
    tombstoneCount: false,
    tombstoneBytes: false,
    largestTombstoneBytes: false
  });

  assert.equal(linkStoreSizeReport(deleted, { limits: { maxLinks: 1 } }).over.linkCount, true);
  assert.equal(linkStoreSizeReport(deleted, { limits: { maxLinkBytes: 1 } }).over.linkBytes, true);
  assert.equal(linkStoreSizeReport(deleted, { limits: { maxTombstones: 0 } }).over.tombstoneCount, true);

  const failedLimit = migratePageToKeyed(legacySystem(), { limits: { maxLinks: 2 } });
  assert.equal(failedLimit.ok, false);
  assert.equal(failedLimit.reason, "link-limit");
  assert.deepEqual(failedLimit.changes, {});
});
