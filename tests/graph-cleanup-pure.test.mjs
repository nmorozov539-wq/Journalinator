import { test } from "node:test";
import assert from "node:assert/strict";
import { readLinks } from "../scripts/board/link-store.mjs";
import { planNoteLinkPrune, planRouteWaypointPrune } from "../scripts/board/graph.mjs";

function link(id, fields = {}) {
  return {
    id,
    targetId: "noteTarget000001",
    sourceAnchorId: "main",
    targetAnchorId: "main",
    label: id,
    routeAnchors: [],
    ...fields
  };
}

function keyedSystem(links) {
  const linkMap = {};
  for (const entry of links) linkMap[entry.id] = entry;
  return { links: [], linkStorageVersion: 1, linkMap, linkTombstones: {} };
}

test("route waypoint pruning reports one field patch per touched link", () => {
  const system = keyedSystem([
    link("linkRoute00000001", { routeAnchors: [{ noteId: "noteGone00000001", anchorId: "main" }] }),
    link("linkRoute00000002", {
      routeAnchors: [
        { noteId: "noteStay00000001", anchorId: "main" },
        { noteId: "noteGone00000001", anchorId: "minor" }
      ]
    }),
    link("linkRoute00000003", { routeAnchors: [{ noteId: "noteStay00000001", anchorId: "main" }] })
  ]);
  const plan = planRouteWaypointPrune(
    { id: "noteOwner00000001", links: readLinks(system) },
    ["noteGone00000001"]
  );
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.patches.map(entry => entry.id),
    ["linkRoute00000001", "linkRoute00000002"]);
  assert.deepEqual(plan.patches[0].fields, { routeAnchors: [] });
  assert.deepEqual(plan.patches[1].fields.routeAnchors,
    [{ noteId: "noteStay00000001", anchorId: "main" }]);
  assert.deepEqual(plan.patches[1].previous.routeAnchors, [
    { noteId: "noteStay00000001", anchorId: "main" },
    { noteId: "noteGone00000001", anchorId: "minor" }
  ]);
  assert.equal(plan.links.length, 3, "every link id survives route cleanup");
});

test("survivor pruning reports keyed deletes and route field patches", () => {
  const system = keyedSystem([
    link("linkSurvivor00001", { targetId: "noteGone00000001" }),
    link("linkSurvivor00002", {
      routeAnchors: [
        { noteId: "noteGone00000001", anchorId: "main" },
        { noteId: "noteStay00000001", anchorId: "main" }
      ]
    }),
    link("linkSurvivor00003", { label: "unrelated", sourcePinRef: "p:pinKeep000000001" })
  ]);
  const plan = planNoteLinkPrune(
    { id: "noteOwner00000001", links: readLinks(system) },
    ["noteGone00000001"],
    ["p:pinGone0000000001"]
  );
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.deletes, [{ id: "linkSurvivor00001" }]);
  assert.deepEqual(plan.patches.map(entry => entry.id), ["linkSurvivor00002"]);
  assert.deepEqual(plan.links.map(entry => entry.id),
    ["linkSurvivor00002", "linkSurvivor00003"]);
  assert.equal(plan.patches[0].fields.routeAnchors.length, 1);
});

test("pruning a projected keyed page never mutates the stored system", () => {
  const system = keyedSystem([
    link("linkSurvivor00001", { targetId: "noteGone00000001" })
  ]);
  const before = structuredClone(system);
  planNoteLinkPrune({ links: readLinks(system) }, ["noteGone00000001"]);
  assert.deepEqual(system, before);
});
