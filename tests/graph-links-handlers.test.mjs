/**
 * W3 — keyed link storage through the shared link handlers.
 *
 * These tests drive the real `handlers/links.mjs` code over the fake Foundry data layer, plus the
 * pure merge plans for interleaved stale writers. They assert the handler only emits keyed link and
 * anchor paths, migrates a legacy page in the same update as its change, and cannot resurrect a
 * tombstoned link.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readLinks } from "../scripts/board/link-store.mjs";
import { planAddLink, planDeleteLink, planPatchLink } from "../scripts/board/link-write.mjs";
import { installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const MODULE_ID = "fvtt-journalinator";
const NOTE_TYPE = `${MODULE_ID}.note`;
const gm = makeUser("GraphLinksGM00001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
const { handleCreateLink, handleDeleteLink, handleUpdateLink } =
  await import("../scripts/socket/handlers/links.mjs");

const legacyLink = (id, targetId, label = "") => ({
  id, targetId, label, routeAnchors: [], pins: [], createdBy: "user"
});

async function makeNote(system = {}) {
  return JournalEntryPage.create({
    name: `jn-note-${randomID()}`, type: NOTE_TYPE, system
  }, { parent: containers.shared });
}

function randomID() {
  return foundry.utils.randomID();
}

async function layoutPage() {
  return containers.shared.pages.get(containers.ids.layoutPage);
}

async function seedCard(noteId, anchors = { main: { kind: "main", x: 0.5, y: 0 } }) {
  const layout = await layoutPage();
  await layout.update({
    [`system.cards.${noteId}`]: {
      x: 0, y: 0, rotation: 0,
      sizing: { mode: "manual", width: 220, minHeight: 120 },
      anchors
    }
  });
}

/** Record every page.update payload so a test can assert no whole-array/map write happens. */
function trackUpdates(page) {
  const calls = [];
  const update = page.update.bind(page);
  page.update = async (changes, options) => {
    calls.push(structuredClone(changes));
    return update(changes, options);
  };
  return calls;
}

function assertOnlyKeyedPaths(calls) {
  for (const changes of calls) {
    for (const path of Object.keys(changes)) {
      assert.notEqual(path, "system.links");
      assert.notEqual(path, "system.linkMap");
      assert.ok(!path.endsWith(".links"), `whole link array written: ${path}`);
    }
  }
}

test("creating a link on a legacy page migrates and writes only keyed link paths", async () => {
  const legacyTarget = await makeNote();
  const target = await makeNote();
  const page = await makeNote({
    links: [legacyLink("legacyLink000001", legacyTarget.id, "Old")]
  });
  const calls = trackUpdates(page);

  assert.equal(await handleCreateLink(containers.shared, {
    sourceId: page.id, targetId: target.id
  }, gm.id), true);

  assert.equal(page.system.linkStorageVersion, 1);
  assert.equal(page.system.links.length, 1, "the legacy array is never rewritten");
  const links = readLinks(page);
  assert.deepEqual(links.map(link => link.label), ["Old", ""]);
  assert.equal(links[1].targetId, target.id);
  assert.equal(page.system.linkMap[links[1].id].targetId, target.id);
  assertOnlyKeyedPaths(calls);
  assert.ok(calls.some(changes => Object.keys(changes).some(path => path.startsWith("system.linkMap."))));
});

test("updating a legacy page migrates in the same write and keeps unrelated links intact", async () => {
  const targetA = await makeNote();
  const targetB = await makeNote();
  const page = await makeNote({
    links: [
      legacyLink("legacyLink000011", targetA.id, "A"),
      legacyLink("legacyLink000012", targetB.id, "B")
    ]
  });
  const calls = trackUpdates(page);

  assert.equal(await handleUpdateLink(containers.shared, {
    noteId: page.id, linkId: "legacyLink000011", fields: { label: "A2" }
  }, gm.id), true);

  assert.equal(page.system.linkStorageVersion, 1);
  assert.equal(page.system.links.length, 2, "legacy source array stays untouched");
  assert.deepEqual(readLinks(page).map(link => link.label), ["A2", "B"]);
  assertOnlyKeyedPaths(calls);
});

test("deleting a legacy page writes a tombstone before removing the key", async () => {
  const targetA = await makeNote();
  const targetB = await makeNote();
  const page = await makeNote({
    links: [
      legacyLink("legacyLink000021", targetA.id, "A"),
      legacyLink("legacyLink000022", targetB.id, "B")
    ]
  });
  const calls = trackUpdates(page);

  assert.equal(await handleDeleteLink(containers.shared, {
    noteId: page.id, linkId: "legacyLink000021"
  }, gm.id), true);

  assert.equal(page.system.linkStorageVersion, 1);
  assert.deepEqual(readLinks(page).map(link => link.id), ["legacyLink000022"]);
  assert.deepEqual(page.system.linkTombstones.legacyLink000021.reason, "deleted");
  assertOnlyKeyedPaths(calls);

  const update = calls.at(-1);
  const keys = Object.keys(update);
  const tombstone = keys.findIndex(path => path.startsWith("system.linkTombstones.legacyLink000021"));
  const removal = keys.indexOf("system.linkMap.-=legacyLink000021");
  assert.ok(tombstone >= 0 && removal > tombstone, "tombstone is written before the map removal");
});

test("a link write failure removes only the anchors created by that request", async () => {
  const source = await makeNote();
  const target = await makeNote();
  await seedCard(source.id, {
    main: { kind: "main", x: 0.5, y: 0 },
    keep: { kind: "minor", x: 0, y: 0.25 }
  });
  await seedCard(target.id);
  const layout = await layoutPage();
  const sourceBefore = structuredClone(layout.system.cards[source.id].anchors);
  const targetBefore = structuredClone(layout.system.cards[target.id].anchors);

  const fail = source.update.bind(source);
  source.update = async () => { throw new Error("page write failed"); };
  const consoleError = console.error;
  console.error = () => {};
  let ok;
  try {
    ok = await handleCreateLink(containers.shared, {
      sourceId: source.id, targetId: target.id,
      sourceAnchor: { x: 1, y: 0.5 }, targetAnchor: { x: 0, y: 0.5 }
    }, gm.id);
  } finally {
    source.update = fail;
    console.error = consoleError;
  }

  assert.equal(ok, false);
  assert.equal(source.system.linkStorageVersion, 0, "the link page is unchanged");
  assert.deepEqual(readLinks(source), []);
  assert.deepEqual(layout.system.cards[source.id].anchors, sourceBefore,
    "the pre-existing source anchors survive and only the new key is removed");
  assert.deepEqual(layout.system.cards[target.id].anchors, targetBefore);
});

test("an anchor write failure leaves the link page untouched", async () => {
  const source = await makeNote();
  const target = await makeNote();
  await seedCard(source.id);
  await seedCard(target.id);
  const layout = await layoutPage();
  const update = layout.update.bind(layout);
  layout.update = async () => { throw new Error("layout write failed"); };
  const consoleError = console.error;
  console.error = () => {};
  let ok;
  try {
    ok = await handleCreateLink(containers.shared, {
      sourceId: source.id, targetId: target.id,
      sourceAnchor: { x: 1, y: 0.5 }
    }, gm.id);
  } finally {
    layout.update = update;
    console.error = consoleError;
  }
  assert.equal(ok, false);
  assert.equal(source.system.linkStorageVersion, 0);
  assert.deepEqual(readLinks(source), []);
});

test("deleting a link wins over a late update and cannot be resurrected", async () => {
  const source = await makeNote();
  const target = await makeNote();
  assert.equal(await handleCreateLink(containers.shared, {
    sourceId: source.id, targetId: target.id
  }, gm.id), true);
  const link = readLinks(source)[0];

  assert.equal(await handleDeleteLink(containers.shared, {
    noteId: source.id, linkId: link.id
  }, gm.id), true);
  assert.deepEqual(readLinks(source), []);
  assert.ok(source.system.linkTombstones[link.id]);

  const calls = trackUpdates(source);
  assert.equal(await handleUpdateLink(containers.shared, {
    noteId: source.id, linkId: link.id, fields: { label: "late edit" }
  }, gm.id), false);
  assert.equal(calls.length, 0, "a refused stale update performs no page write");
  assert.deepEqual(readLinks(source), []);
  assert.ok(source.system.linkTombstones[link.id]);

  assert.equal(await handleDeleteLink(containers.shared, {
    noteId: source.id, linkId: link.id
  }, gm.id), false, "a repeated delete is an explicit no-op");
});

test("two stale clients adding different links both survive the legacy migration", async () => {
  const targetA = await makeNote();
  const targetB = await makeNote();
  const page = await makeNote({ links: [legacyLink("legacyLink000031", targetA.id, "Base")] });
  const staleA = structuredClone(page.system);
  const staleB = structuredClone(page.system);
  const first = planAddLink({ system: staleA }, legacyLink("staleAdd00000001", targetB.id, "First"));
  const second = planAddLink({ system: staleB }, legacyLink("staleAdd00000002", targetA.id, "Second"));
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);

  await page.update(first.changes);
  await page.update(second.changes);

  assert.equal(page.system.linkStorageVersion, 1);
  assert.deepEqual(readLinks(page).map(link => link.label), ["Base", "First", "Second"]);
});

test("same-link patches merge different fields and same-field writes are last-write-wins", async () => {
  const target = await makeNote();
  const page = await makeNote({});
  await page.update({
    "system.linkStorageVersion": 1,
    "system.linkMap.mergeLink0000001": legacyLink("mergeLink0000001", target.id, "Base")
  });
  const base = structuredClone(page.system);

  const label = planPatchLink({ system: base }, "mergeLink0000001", { label: "Labelled" });
  const color = planPatchLink({ system: base }, "mergeLink0000001", { color: "teal" });
  assert.equal(label.ok, true);
  assert.equal(color.ok, true);
  await page.update(label.changes);
  await page.update(color.changes);
  assert.equal(readLinks(page)[0].label, "Labelled");
  assert.equal(readLinks(page)[0].color, "teal");

  const first = planPatchLink({ system: base }, "mergeLink0000001", { label: "one" });
  const second = planPatchLink({ system: base }, "mergeLink0000001", { label: "two" });
  await page.update(first.changes);
  await page.update(second.changes);
  assert.equal(readLinks(page)[0].label, "two");
});

test("stale clients editing and deleting different links both survive", async () => {
  const targetA = await makeNote();
  const targetB = await makeNote();
  const page = await makeNote({});
  await page.update({
    "system.linkStorageVersion": 1,
    "system.linkMap.staleLink0000001": legacyLink("staleLink0000001", targetA.id, "A"),
    "system.linkMap.staleLink0000002": legacyLink("staleLink0000002", targetB.id, "B")
  });

  const editBase = structuredClone(page.system);
  const editA = planPatchLink({ system: editBase }, "staleLink0000001", { label: "A2" });
  const editB = planPatchLink({ system: editBase }, "staleLink0000002", { label: "B2" });
  await page.update(editA.changes);
  await page.update(editB.changes);
  assert.deepEqual(readLinks(page).map(link => link.label), ["A2", "B2"]);

  const deleteBase = structuredClone(page.system);
  const deleteA = planDeleteLink({ system: deleteBase }, "staleLink0000001", { at: 1, by: "a" });
  const deleteB = planDeleteLink({ system: deleteBase }, "staleLink0000002", { at: 2, by: "b" });
  await page.update(deleteA.changes);
  await page.update(deleteB.changes);
  assert.deepEqual(readLinks(page), []);
  assert.ok(page.system.linkTombstones.staleLink0000001);
  assert.ok(page.system.linkTombstones.staleLink0000002);
});

test("malformed legacy data and unknown storage versions are refused without writes", async () => {
  const target = await makeNote();
  const malformed = await makeNote();
  malformed.system.links = "not-an-array";
  const malformedCalls = trackUpdates(malformed);
  assert.equal(await handleCreateLink(containers.shared, {
    sourceId: malformed.id, targetId: target.id
  }, gm.id), false);
  assert.equal(malformedCalls.length, 0);
  assert.equal(malformed.system.linkStorageVersion, 0);

  const future = await makeNote({ linkStorageVersion: 2, links: [] });
  const futureCalls = trackUpdates(future);
  assert.equal(await handleCreateLink(containers.shared, {
    sourceId: future.id, targetId: target.id
  }, gm.id), false);
  assert.equal(futureCalls.length, 0);
});
