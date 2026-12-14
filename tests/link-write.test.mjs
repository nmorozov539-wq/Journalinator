import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyFoundryChanges, readLinks
} from "../scripts/board/link-store.mjs";
import {
  keyedBase, planAddLink, planDeleteLink, planPatchLink
} from "../scripts/board/link-write.mjs";

const LEGACY = () => ({
  links: [
    { id: "linkA00000000001", targetId: "note000000000002", label: "A", routeAnchors: [] },
    { id: "linkB00000000001", targetId: "note000000000003", label: "B", routeAnchors: [] }
  ],
  linkStorageVersion: 0,
  linkMap: {},
  linkTombstones: {}
});

function link(id, targetId, label) {
  return { id, targetId, label, routeAnchors: [], pins: [], createdBy: "user" };
}

test("adding a link on a legacy page migrates and adds in one change object", () => {
  const system = LEGACY();
  const plan = planAddLink({ system }, link("linkC00000000001", "note000000000004", "C"), {
    at: 10, by: "user"
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.migrated, true);
  const next = applyFoundryChanges(system, plan.changes);
  assert.equal(next.linkStorageVersion, 1);
  assert.deepEqual(readLinks(next).map(entry => entry.label), ["A", "B", "C"]);
});

test("two concurrent adds from the same legacy base both survive", () => {
  const system = LEGACY();
  const a = planAddLink({ system }, link("linkC00000000001", "note000000000004", "C"));
  const b = planAddLink({ system }, link("linkD00000000001", "note000000000005", "D"));
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  const first = applyFoundryChanges(system, a.changes);
  const second = applyFoundryChanges(first, b.changes);
  assert.deepEqual(readLinks(second).map(entry => entry.label), ["A", "B", "C", "D"]);
});

test("patching and deleting migrate first and only touch the requested link", () => {
  const system = LEGACY();
  const patch = planPatchLink({ system }, "linkA00000000001", { label: "A2" });
  assert.equal(patch.ok, true);
  const patched = applyFoundryChanges(system, patch.changes);
  assert.equal(readLinks(patched)[0].label, "A2");
  assert.equal(readLinks(patched)[1].label, "B");

  const remove = planDeleteLink({ system }, "linkA00000000001", { at: 5, by: "user" });
  assert.equal(remove.ok, true);
  const removed = applyFoundryChanges(system, remove.changes);
  assert.deepEqual(readLinks(removed).map(entry => entry.id), ["linkB00000000001"]);
  assert.ok(removed.linkTombstones.linkA00000000001);
});

test("unknown graph versions and tombstoned links are refused", () => {
  assert.equal(keyedBase({ system: { links: [], linkStorageVersion: 2 } }).ok, false);
  const system = LEGACY();
  const first = planDeleteLink({ system }, "linkA00000000001");
  const deleted = applyFoundryChanges(system, first.changes);
  const retry = planPatchLink({ system: deleted }, "linkA00000000001", { label: "no" });
  assert.equal(retry.ok, false);
  assert.equal(retry.reason, "tombstoned");
});
