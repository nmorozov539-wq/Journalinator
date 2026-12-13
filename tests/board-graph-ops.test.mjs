import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  GRAPH_OPS_SCHEMA_VERSION,
  LINK_OP_KINDS,
  LINK_OP_LIMITS,
  canonicalLinksForRead,
  compareOperations,
  createLinkOperation,
  jsonBytes,
  linksToOperationLog,
  operationLogMatchesLinks,
  parseOperationLog,
  planLinkWrite,
  projectOperationLog,
  replayOperationLog,
  serializeOperationLog,
  stableStringify,
  validateLinkOperation
} from "../scripts/board/graph-ops.mjs";

const fixture = JSON.parse(readFileSync(
  new URL("./fixtures/graph-ops-links.json", import.meta.url), "utf8"
));
const { noteId } = fixture;
const clone = value => JSON.parse(JSON.stringify(value));
const base = () => clone(fixture.links);
const linkById = (links, id) => links.find(link => link.id === id);

function updateOp(overrides = {}) {
  const linkId = overrides.linkId ?? fixture.links[0].id;
  return createLinkOperation({
    opId: "op-update",
    kind: LINK_OP_KINDS.UPDATE,
    noteId,
    linkId,
    order: 1,
    base: linkById(fixture.links, linkId),
    patch: { label: "Updated" },
    ...overrides
  });
}

function removeOp(overrides = {}) {
  const linkId = overrides.linkId ?? fixture.links[0].id;
  return createLinkOperation({
    opId: "op-remove",
    kind: LINK_OP_KINDS.REMOVE,
    noteId,
    linkId,
    order: 1,
    base: linkById(fixture.links, linkId),
    ...overrides
  });
}

function addOp(overrides = {}) {
  const linkId = overrides.linkId ?? "link000000000003";
  return createLinkOperation({
    opId: "op-add",
    kind: LINK_OP_KINDS.ADD,
    noteId,
    linkId,
    order: 1,
    link: {
      id: linkId,
      targetId: "note000000000004",
      sourceAnchorId: "",
      targetAnchorId: "",
      pins: [],
      routeAnchors: [],
      label: "New thread",
      direction: "none",
      color: "",
      lineStyle: "solid",
      origin: "drawn",
      edited: false,
      createdBy: "user000000000001"
    },
    ...overrides
  });
}

test("operation envelope adds, updates and removes one link at a time", () => {
  const added = planLinkWrite(base(), [addOp()]);
  assert.equal(added.ok, true);
  assert.equal(added.changed, true);
  assert.equal(added.links.length, 3);
  assert.deepEqual(added.applied, [
    { opId: "op-add", kind: LINK_OP_KINDS.ADD, linkId: "link000000000003", result: "applied" }
  ]);
  assert.deepEqual(added.links[2], addOp().link);

  const updated = planLinkWrite(base(), [updateOp({ patch: { label: "Changed", color: "#ff0000" } })]);
  assert.equal(updated.ok, true);
  assert.equal(updated.links[0].label, "Changed");
  assert.equal(updated.links[0].color, "#ff0000");
  assert.deepEqual(updated.links[1], fixture.links[1], "an unrelated link is untouched");
  assert.equal(updated.applied[0].result, "applied");

  const removed = planLinkWrite(base(), [removeOp()]);
  assert.equal(removed.ok, true);
  assert.equal(removed.links.length, 1);
  assert.deepEqual(removed.links[0], fixture.links[1]);
  assert.equal(removed.applied[0].result, "removed");
  assert.deepEqual(removed.cleanup.anchors.map(hint => [hint.noteId, hint.anchorId, hint.side]), [
    [noteId, "main", "source"],
    ["note000000000002", "main", "target"]
  ]);
});

test("planLinkWrite is pure: inputs are not mutated", () => {
  const current = base();
  const currentSnapshot = clone(current);
  const operations = [addOp(), updateOp({ opId: "op-pure-update" }), removeOp({ opId: "op-pure-remove", linkId: fixture.links[1].id })];
  const operationsSnapshot = clone(operations);
  const result = planLinkWrite(current, operations);
  assert.notEqual(result.links, current);
  assert.deepEqual(current, currentSnapshot);
  assert.deepEqual(operations, operationsSnapshot);
  assert.deepEqual(result.links, planLinkWrite(current, operations).links);
});

test("two stale clients changing different links both survive in either arrival order", () => {
  const opA = updateOp({ opId: "op-a", order: 1, linkId: fixture.links[0].id, patch: { label: "A" } });
  const opB = updateOp({ opId: "op-b", order: 2, linkId: fixture.links[1].id, patch: { label: "B" } });

  const batchAB = planLinkWrite(base(), [opA, opB]);
  const batchBA = planLinkWrite(base(), [opB, opA]);
  assert.equal(batchAB.ok, true);
  assert.deepEqual(batchAB.links, batchBA.links, "input array order cannot change the result");
  assert.equal(batchAB.links[0].label, "A");
  assert.equal(batchAB.links[1].label, "B");

  const sequentialAB = planLinkWrite(base(), [opA]);
  const afterAB = planLinkWrite(sequentialAB.links, [opB]);
  const sequentialBA = planLinkWrite(base(), [opB]);
  const afterBA = planLinkWrite(sequentialBA.links, [opA]);
  assert.deepEqual(afterAB.links, afterBA.links, "separate arrivals also merge");
  assert.equal(afterAB.links[0].label, "A");
  assert.equal(afterAB.links[1].label, "B");
  assert.equal(afterAB.ok, true);
  assert.equal(afterBA.ok, true);
});

test("same-link concurrent updates are last-writer-by-operation-order, losers conflict explicitly", () => {
  const opA = updateOp({ opId: "op-a", order: 1, patch: { label: "from-a" } });
  const opB = updateOp({ opId: "op-b", order: 2, patch: { color: "#00ff00" } });

  const batchAB = planLinkWrite(base(), [opA, opB]);
  const batchBA = planLinkWrite(base(), [opB, opA]);
  assert.deepEqual(batchAB.links, batchBA.links, "batch order is deterministic");
  assert.equal(batchAB.links[0].label, fixture.links[0].label, "no field-by-field merge");
  assert.equal(batchAB.links[0].color, "#00ff00");
  assert.equal(batchAB.applied.length, 1);
  assert.equal(batchAB.applied[0].opId, "op-b");
  assert.equal(batchAB.conflicts.length, 1);
  assert.equal(batchAB.conflicts[0].opId, "op-a");
  assert.equal(batchAB.conflicts[0].reason, "superseded-by-order");
  assert.equal(batchAB.conflicts[0].winnerOpId, "op-b");
  assert.equal(batchAB.ok, false);

  // Separate arrivals cannot know the other op's order. The second writer sees a stale base and
  // must report a conflict instead of silently overwriting the first writer.
  const first = planLinkWrite(base(), [opA]);
  const second = planLinkWrite(first.links, [opB]);
  assert.equal(second.links[0].label, "from-a");
  assert.equal(second.links[0].color, fixture.links[0].color);
  assert.equal(second.conflicts.length, 1);
  assert.equal(second.conflicts[0].reason, "stale-base");
  assert.equal(second.ok, false);
});

test("same-link same-order updates use opId as a deterministic tie-break", () => {
  const opA = updateOp({ opId: "op-a", order: 5, patch: { label: "a" } });
  const opB = updateOp({ opId: "op-b", order: 5, patch: { label: "b" } });
  const forward = planLinkWrite(base(), [opA, opB]);
  const reverse = planLinkWrite(base(), [opB, opA]);
  assert.deepEqual(forward.links, reverse.links);
  assert.equal(forward.links[0].label, "b");
  assert.equal(forward.applied[0].opId, "op-b");
  assert.equal(forward.conflicts[0].opId, "op-a");
});

test("same-link causal updates replay in order instead of being treated as concurrent", () => {
  const first = updateOp({ opId: "op-first", order: 1, patch: { label: "first" } });
  const second = updateOp({
    opId: "op-second",
    order: 2,
    base: { ...clone(fixture.links[0]), label: "first" },
    patch: { color: "#0000ff" }
  });
  const result = planLinkWrite(base(), [first, second]);
  assert.equal(result.ok, true);
  assert.equal(result.links[0].label, "first");
  assert.equal(result.links[0].color, "#0000ff");
  assert.deepEqual(result.applied.map(entry => entry.opId), ["op-first", "op-second"]);
  assert.deepEqual(result.conflicts, []);
});

test("simultaneous update versus delete always lets delete win without resurrection", () => {
  const update = updateOp({ opId: "op-late", order: 9, patch: { label: "late edit" } });
  const remove = removeOp({ opId: "op-delete", order: 1 });

  const updateThenDelete = planLinkWrite(base(), [update, remove]);
  const deleteThenUpdate = planLinkWrite(base(), [remove, update]);
  assert.deepEqual(updateThenDelete.links, deleteThenUpdate.links);
  assert.equal(linkById(updateThenDelete.links, fixture.links[0].id), undefined);
  assert.equal(updateThenDelete.applied.find(entry => entry.opId === "op-delete").result, "removed");
  assert.equal(updateThenDelete.conflicts.find(entry => entry.opId === "op-late").reason, "delete-wins");
  assert.equal(deleteThenUpdate.conflicts.find(entry => entry.opId === "op-late").reason, "delete-wins");
  assert.equal(updateThenDelete.ok, false);

  // Update arrives first, then a stale delete. Delete still wins, with a stale-base conflict.
  const updated = planLinkWrite(base(), [update]);
  const deletedAfterUpdate = planLinkWrite(updated.links, [remove]);
  assert.equal(linkById(deletedAfterUpdate.links, fixture.links[0].id), undefined);
  assert.equal(deletedAfterUpdate.conflicts[0].reason, "stale-base-delete-wins");

  // Delete arrives first, then a stale update. No link is recreated.
  const deletedFirst = planLinkWrite(base(), [remove]);
  const updateAfterDelete = planLinkWrite(deletedFirst.links, [update]);
  assert.equal(linkById(updateAfterDelete.links, fixture.links[0].id), undefined);
  assert.equal(updateAfterDelete.applied.length, 0);
  assert.equal(updateAfterDelete.rejected[0].reason, "missing-link");

  const tombstoned = planLinkWrite(deletedFirst.links, [update], {
    deletedLinkIds: [fixture.links[0].id]
  });
  assert.equal(tombstoned.rejected[0].reason, "link-deleted");
  assert.equal(linkById(tombstoned.links, fixture.links[0].id), undefined);
});

test("duplicate ids, duplicate targets and retries are handled explicitly", () => {
  const duplicateAddA = addOp({ opId: "op-add-a", order: 1, link: { ...addOp().link, label: "one" } });
  const duplicateAddB = addOp({ opId: "op-add-b", order: 2, link: { ...addOp().link, label: "two" } });
  const duplicate = planLinkWrite(base(), [duplicateAddA, duplicateAddB]);
  assert.equal(duplicate.links.length, 3);
  assert.equal(duplicate.links[2].label, "one");
  assert.equal(duplicate.rejected[0].reason, "duplicate-link-id");

  const duplicateTarget = planLinkWrite(base(), [
    addOp({ opId: "op-dup-target", link: { ...addOp().link, targetId: fixture.links[0].targetId } })
  ]);
  assert.equal(duplicateTarget.rejected[0].reason, "duplicate-target");
  assert.equal(duplicateTarget.links.length, fixture.links.length);

  const duplicatedCurrent = [clone(fixture.links[0]), clone(fixture.links[0])];
  const ambiguous = planLinkWrite(duplicatedCurrent, [updateOp()]);
  assert.deepEqual(ambiguous.diagnostics.duplicateIds, [fixture.links[0].id]);
  assert.equal(ambiguous.rejected[0].reason, "duplicate-link-id");
  assert.equal(ambiguous.links.length, 2);

  const added = planLinkWrite(base(), [addOp({ opId: "op-retry-add" })]);
  const addRetry = planLinkWrite(added.links, [addOp({ opId: "op-retry-add" })]);
  assert.equal(addRetry.ok, true);
  assert.equal(addRetry.changed, false);
  assert.deepEqual(addRetry.links, added.links);
  assert.equal(addRetry.applied[0].result, "unchanged");

  const updated = planLinkWrite(base(), [updateOp({ opId: "op-retry-update" })]);
  const updateRetry = planLinkWrite(updated.links, [updateOp({ opId: "op-retry-update" })]);
  assert.equal(updateRetry.ok, true);
  assert.equal(updateRetry.changed, false);
  assert.equal(updateRetry.applied[0].result, "unchanged");

  const removed = planLinkWrite(base(), [removeOp({ opId: "op-retry-remove" })]);
  const removeRetry = planLinkWrite(removed.links, [removeOp({ opId: "op-retry-remove" })]);
  assert.equal(removeRetry.ok, true);
  assert.equal(removeRetry.changed, false);
  assert.equal(removeRetry.applied[0].result, "unchanged");
});

test("endpoint deletion, route cleanup and anchor hints are explicit", () => {
  const live = [noteId, fixture.links[0].targetId, fixture.links[1].targetId];
  const addMissing = planLinkWrite(base(), [
    addOp({ opId: "op-missing-target", link: { ...addOp().link, targetId: "note000000000099" } })
  ], { liveNoteIds: live });
  assert.equal(addMissing.rejected[0].reason, "endpoint-deleted");

  const updateDeleted = planLinkWrite(base(), [updateOp()], {
    deletedNoteIds: [fixture.links[0].targetId]
  });
  assert.equal(updateDeleted.rejected[0].reason, "endpoint-deleted");
  assert.deepEqual(updateDeleted.links, fixture.links);

  const removeDeleted = planLinkWrite(base(), [removeOp()], {
    deletedNoteIds: [fixture.links[0].targetId]
  });
  assert.equal(removeDeleted.ok, true);
  assert.equal(linkById(removeDeleted.links, fixture.links[0].id), undefined);

  const reportOnly = planLinkWrite(base(), [], { deletedNoteIds: [fixture.links[0].targetId] });
  assert.deepEqual(reportOnly.cleanup.endpointLinks, [
    { linkId: fixture.links[0].id, targetId: fixture.links[0].targetId }
  ]);

  const routeDeleted = planLinkWrite(base(), [
    updateOp({
      opId: "op-route-deleted",
      patch: { routeAnchors: [{ noteId: "note000000000099", anchorId: "main" }] }
    })
  ], { deletedNoteIds: ["note000000000099"] });
  assert.equal(routeDeleted.rejected[0].reason, "route-waypoint-deleted");

  const addRouteDeleted = planLinkWrite(base(), [
    addOp({
      opId: "op-add-route-deleted",
      link: {
        ...addOp().link,
        routeAnchors: [{ noteId: "note000000000099", anchorId: "main" }]
      }
    })
  ], { deletedNoteIds: ["note000000000099"] });
  assert.equal(addRouteDeleted.rejected[0].reason, "route-waypoint-deleted");

  const clearAnchor = planLinkWrite(base(), [
    updateOp({ opId: "op-clear-anchor", patch: { sourceAnchorId: "" } })
  ]);
  assert.equal(clearAnchor.ok, true);
  assert.deepEqual(clearAnchor.cleanup.anchors, [
    { noteId, anchorId: "main", side: "source", reason: "changed-endpoint" }
  ]);
});

test("source note, note mismatch, tombstones and operation count are rejected safely", () => {
  const mismatched = planLinkWrite(base(), [
    updateOp({ opId: "op-other-note", noteId: "note000000000099" })
  ], { noteId });
  assert.equal(mismatched.rejected[0].reason, "note-mismatch");
  assert.deepEqual(mismatched.links, fixture.links);

  const sourceDeleted = planLinkWrite(base(), [updateOp({ opId: "op-source-deleted" })], {
    deletedNoteIds: [noteId]
  });
  assert.equal(sourceDeleted.rejected[0].reason, "source-deleted");
  assert.deepEqual(sourceDeleted.links, fixture.links);

  const addAfterTombstone = planLinkWrite(base(), [
    addOp({ opId: "op-resurrect", linkId: fixture.links[0].id })
  ], { deletedLinkIds: [fixture.links[0].id] });
  assert.equal(addAfterTombstone.rejected[0].reason, "duplicate-link-id");

  const tombstonedAdd = planLinkWrite(base().filter(link => link.id !== fixture.links[0].id), [
    addOp({ opId: "op-resurrect", linkId: fixture.links[0].id })
  ], { deletedLinkIds: [fixture.links[0].id] });
  assert.equal(tombstonedAdd.rejected[0].reason, "link-deleted");
});

test("bounded plans reject oversized, over-count and over-budget writes", () => {
  const linkOversize = planLinkWrite(base(), [addOp()], { limits: { maxLinkBytes: 100 } });
  assert.equal(linkOversize.rejected[0].reason, "link-oversize");
  assert.deepEqual(linkOversize.links, fixture.links);

  const tooMany = planLinkWrite(base(), [addOp({ opId: "op-a" }), addOp({ opId: "op-b" })], {
    limits: { maxOpsPerPlan: 1 }
  });
  assert.deepEqual(tooMany.rejected.map(entry => entry.reason), ["plan-ops-limit", "plan-ops-limit"]);
  assert.deepEqual(tooMany.links, fixture.links);

  const linkLimit = planLinkWrite(base(), [addOp()], { limits: { maxLinksPerNote: 2 } });
  assert.equal(linkLimit.rejected[0].reason, "link-limit");

  const noteOversize = planLinkWrite(base(), [addOp()], { limits: { maxNoteLinksBytes: 800 } });
  assert.equal(noteOversize.rejected[0].reason, "note-oversize");

  const opOversize = planLinkWrite(base(), [updateOp()], { limits: { maxOpBytes: 50 } });
  assert.equal(opOversize.rejected[0].reason, "operation-oversize");
  assert.deepEqual(opOversize.links, fixture.links);

  const normal = planLinkWrite(base(), [addOp()]);
  assert.equal(normal.ok, true);
  assert.equal(normal.sizes.currentBytes, jsonBytes(fixture.links));
  assert.equal(normal.sizes.nextBytes, jsonBytes(normal.links));
  assert.ok(normal.sizes.largestLinkBytes > 0);
  assert.ok(normal.sizes.largestOpBytes > jsonBytes(addOp().link));
  assert.ok(normal.sizes.largestLinkBytes >= jsonBytes(addOp().link));
  assert.deepEqual(normal.sizes.limits, LINK_OP_LIMITS);
});

test("a mixed plan is deterministic and reload/serialization round-trips", () => {
  const ops = [
    addOp({ opId: "op-add", order: 1 }),
    updateOp({ opId: "op-update", order: 2, patch: { label: "Rendered once" } }),
    removeOp({ opId: "op-remove", order: 3, linkId: fixture.links[1].id })
  ];
  const forward = planLinkWrite(base(), ops);
  const reverse = planLinkWrite(base(), ops.slice().reverse());
  assert.deepEqual(forward.links, reverse.links);
  // Removes are applied first so delete-wins is independent of input order.
  assert.deepEqual(forward.applied.map(entry => entry.opId), ["op-remove", "op-add", "op-update"]);

  const reloaded = JSON.parse(JSON.stringify(forward.links));
  assert.deepEqual(reloaded, forward.links);
  assert.equal(stableStringify(reloaded), stableStringify(forward.links));
  assert.equal(stableStringify({ b: 1, a: 2 }), stableStringify({ a: 2, b: 1 }));

  const replay = planLinkWrite(reloaded, ops);
  assert.deepEqual(replay.links, forward.links);
  assert.equal(replay.changed, false);
  assert.equal(replay.ok, true);
  assert.deepEqual(replay.applied.map(entry => entry.result), ["unchanged", "unchanged", "unchanged"]);
});

test("operation log round-trips the fixture and never replaces system.links on read", () => {
  const log = linksToOperationLog(fixture.links, { noteId, actorId: "user000000000001" });
  const serialized = serializeOperationLog(log);
  const parsed = parseOperationLog(serialized);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.log.schema, GRAPH_OPS_SCHEMA_VERSION);

  const replayed = replayOperationLog([], parsed.log);
  assert.equal(replayed.ok, true);
  assert.deepEqual(replayed.links, fixture.links);

  const projected = projectOperationLog(serialized);
  assert.equal(projected.ok, true);
  assert.deepEqual(projected.links, fixture.links);
  assert.equal(operationLogMatchesLinks(parsed.log, fixture.links), true);

  const read = canonicalLinksForRead(fixture.links, parsed.log);
  assert.equal(read.source, "system.links");
  assert.equal(read.verified, true);
  assert.deepEqual(read.links, fixture.links);

  const changed = clone(fixture.links);
  changed[0].label = "diverged";
  assert.equal(operationLogMatchesLinks(parsed.log, changed), false);
  const mismatched = canonicalLinksForRead(changed, parsed.log);
  assert.equal(mismatched.source, "system.links");
  assert.equal(mismatched.verified, false);
  assert.equal(mismatched.logMismatch, true);
  assert.deepEqual(mismatched.links, changed, "readers keep the canonical field");

  assert.equal(parseOperationLog({ schema: 99, noteId, ops: [] }).ok, false);
  assert.equal(parseOperationLog("not json").ok, false);
});

test("fixture operation log parses and replays to the same links", () => {
  const stored = JSON.parse(readFileSync(
    new URL("./fixtures/graph-ops-operation-log.json", import.meta.url), "utf8"
  ));
  const parsed = parseOperationLog(stored);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.log, linksToOperationLog(fixture.links, {
    noteId, actorId: "user000000000001"
  }));
  const replayed = replayOperationLog([], parsed.log);
  assert.equal(replayed.ok, true);
  assert.deepEqual(replayed.links, fixture.links);
});

test("invalid and prototype-shaped operations are rejected without touching links", () => {
  assert.equal(validateLinkOperation({ opId: "bad/id", kind: LINK_OP_KINDS.ADD }).ok, false);
  assert.equal(validateLinkOperation({
    ...updateOp({ opId: "op-id-change" }),
    patch: { id: "other" }
  }).ok, false);
  assert.equal(validateLinkOperation({
    ...updateOp({ opId: "op-target-change" }),
    patch: { targetId: "note000000000004" }
  }).ok, false);
  assert.equal(validateLinkOperation({
    ...addOp({ opId: "op-unknown-field" }),
    link: { ...addOp().link, evil: true }
  }).ok, false);

  const protoPatch = JSON.parse('{"__proto__":{"polluted":true},"label":"x"}');
  const proto = planLinkWrite(base(), [{
    schema: 1,
    opId: "op-proto",
    kind: LINK_OP_KINDS.UPDATE,
    noteId,
    linkId: fixture.links[0].id,
    order: 1,
    base: fixture.links[0],
    patch: protoPatch
  }]);
  assert.equal(proto.ok, false);
  assert.equal(proto.rejected[0].reason, "invalid-operation");
  assert.deepEqual(proto.links, fixture.links);
  assert.equal({}.polluted, undefined);

  const unvalidated = planLinkWrite(base(), [{ opId: "only-an-id" }]);
  assert.equal(unvalidated.ok, false);
  assert.equal(unvalidated.rejected[0].reason, "invalid-operation");
});

test("size costs are documented on a representative fixture", () => {
  const link = fixture.links[0];
  const add = addOp();
  const update = updateOp();
  const remove = removeOp();
  const removeWithoutBase = removeOp({ base: null });

  // Measured on the fixture: a full link is ~0.5 KB; an add op carries the full link plus the
  // envelope, an update carries the base link plus the patch, and a base-less remove is tiny.
  assert.ok(jsonBytes(link) < 2048, `link bytes: ${jsonBytes(link)}`);
  assert.ok(jsonBytes(add) < 4096, `add op bytes: ${jsonBytes(add)}`);
  assert.ok(jsonBytes(update) < 4096, `update op bytes: ${jsonBytes(update)}`);
  assert.ok(jsonBytes(remove) < 4096, `remove op bytes: ${jsonBytes(remove)}`);
  assert.ok(jsonBytes(removeWithoutBase) < 256,
    `base-less remove bytes: ${jsonBytes(removeWithoutBase)}`);
  assert.ok(jsonBytes(update) > jsonBytes(link), "update carries its base snapshot");
  assert.ok(compareOperations(
    { ...update, order: 1, opId: "op-a" },
    { ...update, order: 2, opId: "op-b" }
  ) < 0);
  assert.ok(compareOperations(
    { ...update, order: 1, opId: "op-b" },
    { ...update, order: 1, opId: "op-a" }
  ) > 0);
});
