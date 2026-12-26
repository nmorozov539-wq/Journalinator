/**
 * Keyed route/thred storage contract (Worker W4).
 *
 * These tests exercise the real relay route handlers against the fake Foundry document layer and
 * pin the narrow-write contract:
 * - every note-link read goes through `readLinks` (legacy and keyed pages behave identically);
 * - route insert/detach/clear-pins patch one link field, split adds per-page keys and tombstones
 *   the replaced id, and undo restores only the ids the operation recorded;
 * - no handler writes `system.links`, a whole `system.linkMap`, or restores a broad snapshot;
 * - a two-page split failure leaves no duplicate and a retry completes.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Hooks, installFoundry, makeContainers, makeUser
} from "./fake-foundry.mjs";
import {
  isTombstoned, migratePageToKeyed, readLinks, simulateKeyedMerge
} from "../scripts/board/link-store.mjs";
import { MODULE_ID } from "../scripts/store/write-mode.mjs";
import { t } from "../scripts/i18n.mjs";
import {
  handleClearThreadPins, handleDetachRouteNote, handleRouteNoteOnLink, handleUndoRouteSplit
} from "../scripts/socket/handlers/routes.mjs";

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const ATTACHMENT = {
  mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default"
};

function link(id, targetId, overrides = {}) {
  return {
    id,
    targetId,
    sourceAnchorId: "",
    targetAnchorId: "",
    sourcePoint: { x: 1, y: 0.5 },
    targetPoint: { x: 0, y: 0.5 },
    sourceSide: "right",
    targetSide: "left",
    pins: [],
    routeAnchors: [],
    label: "",
    direction: "none",
    color: "",
    lineStyle: "solid",
    origin: "drawn",
    edited: false,
    createdBy: "",
    ...overrides
  };
}

async function setup() {
  const gm = makeUser("RouteKeyedGM0001", { isGM: true, name: "GM" });
  const env = installFoundry({ user: gm, users: [gm] });
  const containers = await makeContainers(env);
  const shared = containers.shared;
  const layout = shared.pages.get(containers.ids.layoutPage);
  return { env, shared, layout, gm };
}

async function makeNote(shared, name, links = []) {
  return JournalEntryPage.create({
    name,
    type: `${MODULE_ID}.note`,
    system: {
      schemaVersion: 2,
      body: `# ${name}`,
      revision: 0,
      layout: "plain",
      skin: SKIN,
      attachment: ATTACHMENT,
      links,
      authorId: "",
      createdAt: 0,
      updatedAt: 0,
      deleted: null,
      lastSave: null,
      saveClaims: {}
    }
  }, { parent: shared });
}

function addCard(layout, noteId) {
  layout.system.cards[noteId] = {
    x: 10,
    y: 10,
    rotation: 0,
    sizing: { mode: "manual", width: 220, minHeight: 120 },
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: "" } }
  };
}

async function makeKeyed(page) {
  const plan = migratePageToKeyed(page.system, { at: 1, by: "gm" });
  assert.equal(plan.ok, true);
  await page.update(plan.changes);
  assert.equal(page.system.linkStorageVersion, 1);
  return page;
}

/** Records every dotted change a page receives without changing document behaviour. */
function trackUpdates(...pages) {
  const log = [];
  const originals = new Map();
  for (const page of pages) {
    const original = page.update.bind(page);
    originals.set(page, original);
    page.update = async changes => {
      log.push({ noteId: page.id, changes: structuredClone(changes) });
      return original(changes);
    };
  }
  return {
    log,
    restore() {
      for (const [page, original] of originals) page.update = original;
    }
  };
}

function assertKeyedOnly(log) {
  for (const entry of log) {
    for (const key of Object.keys(entry.changes)) {
      assert.notEqual(key, "system.links", "a route write never replaces the legacy array");
      assert.notEqual(key, "system.linkMap", "a route write never replaces the whole keyed map");
      assert.ok(
        key === "system.linkStorageVersion"
          || key === "system.linkMigration"
          || key.startsWith("system.linkMap.")
          || key.startsWith("system.linkTombstones."),
        `unexpected route write path: ${key}`
      );
    }
  }
}

function keyedChanges(log, noteId) {
  return log.filter(entry => entry.noteId === noteId).flatMap(entry => Object.keys(entry.changes));
}

function notified(env, key) {
  const text = `Journalinator: ${t(key)}`;
  return env.notifications.some(([, message]) => message === text);
}

async function routeMessage(handler, shared, message, gm) {
  return handler(shared, { type: "routeNoteOnLink", ...message }, gm.id);
}

test("concurrent route inserts on different links keep both keyed patches", async () => {
  const { shared, layout, gm } = await setup();
  const target = await makeNote(shared, "target");
  const waypointA = await makeNote(shared, "waypoint A");
  const waypointB = await makeNote(shared, "waypoint B");
  const source = await makeNote(shared, "source", [
    link("RouteLinkAlpha01", target.id),
    link("RouteLinkBeta001", target.id)
  ]);
  for (const note of [waypointA, waypointB]) addCard(layout, note.id);
  await makeKeyed(source);

  const base = structuredClone(source.system);
  const tracked = trackUpdates(source);
  try {
    await routeMessage(handleRouteNoteOnLink, shared, {
      sourceId: source.id, noteId: waypointA.id, linkId: "RouteLinkAlpha01", mode: "route", index: 0
    }, gm);
    await routeMessage(handleRouteNoteOnLink, shared, {
      sourceId: source.id, noteId: waypointB.id, linkId: "RouteLinkBeta001", mode: "route", index: 0
    }, gm);

    const links = new Map(readLinks(source).map(item => [item.id, item]));
    assert.deepEqual(links.get("RouteLinkAlpha01").routeAnchors,
      [{ noteId: waypointA.id, anchorId: "main" }]);
    assert.deepEqual(links.get("RouteLinkBeta001").routeAnchors,
      [{ noteId: waypointB.id, anchorId: "main" }]);
    assert.equal(keyedChanges(tracked.log, source.id).filter(key => key.includes("Alpha01")).length, 1);
    assert.ok(keyedChanges(tracked.log, source.id).every(key => !key.endsWith("RouteLinkAlpha01")),
      "each insert patches only its own link field, never a whole link object");

    // Replaying both writes on the pre-operation page models two clients planning from the same
    // base: different keys merge and neither route is lost.
    const merged = simulateKeyedMerge(base, tracked.log.map(entry => entry.changes));
    assert.deepEqual(merged.rejected, []);
    const mergedLinks = new Map(merged.links.map(item => [item.id, item]));
    assert.deepEqual(mergedLinks.get("RouteLinkAlpha01").routeAnchors,
      [{ noteId: waypointA.id, anchorId: "main" }]);
    assert.deepEqual(mergedLinks.get("RouteLinkBeta001").routeAnchors,
      [{ noteId: waypointB.id, anchorId: "main" }]);
    assertKeyedOnly(tracked.log);
  } finally {
    tracked.restore();
  }
});

test("a same-link route insert or detach that loses the field race reports a conflict", async () => {
  const { env, shared, layout, gm } = await setup();
  const target = await makeNote(shared, "target");
  const waypoint = await makeNote(shared, "waypoint");
  const source = await makeNote(shared, "source", [link("RouteConflict001", target.id)]);
  addCard(layout, waypoint.id);
  await makeKeyed(source);
  const acks = [];
  Hooks.on("journalinatorWriteApplied", message => acks.push(message));
  const original = source.update.bind(source);

  // A concurrent detach wins after our insert lands: the post-write check must not acknowledge
  // the request as if the new route survived.
  source.update = async changes => {
    const result = await original(changes);
    if (Object.keys(changes).some(key => key.endsWith(".routeAnchors"))) {
      source.system.linkMap.RouteConflict001.routeAnchors = [];
    }
    return result;
  };
  try {
    await routeMessage(handleRouteNoteOnLink, shared, {
      sourceId: source.id, noteId: waypoint.id, linkId: "RouteConflict001",
      mode: "route", index: 0, undoId: "conflict-insert"
    }, gm);
    assert.ok(notified(env, "JN.Route.Stale"), "the losing insert reports JN.Route.Stale");
    assert.equal(acks.some(message => message.undoId === "conflict-insert"), false,
      "a conflict never hands the client an undo token");
    assert.deepEqual(readLinks(source)[0].routeAnchors, []);
  } finally {
    source.update = original;
  }

  // A concurrent insert wins after our detach lands: the detach must report the lost field too.
  await source.update({
    "system.linkMap.RouteConflict001.routeAnchors": [{ noteId: waypoint.id, anchorId: "main" }]
  });
  const before = structuredClone(source.system.linkMap.RouteConflict001.routeAnchors);
  source.update = async changes => {
    const result = await original(changes);
    if (Object.keys(changes).some(key => key.endsWith(".routeAnchors"))) {
      source.system.linkMap.RouteConflict001.routeAnchors = before;
    }
    return result;
  };
  try {
    env.notifications.length = 0;
    await handleDetachRouteNote(shared, {
      type: "detachRouteNote", sourceId: source.id, noteId: waypoint.id,
      linkId: "RouteConflict001", undoId: "conflict-detach"
    }, gm.id);
    assert.ok(notified(env, "JN.Route.Stale"), "the losing detach reports JN.Route.Stale");
    assert.equal(acks.some(message => message.undoId === "conflict-detach"), false);
    assert.deepEqual(readLinks(source)[0].routeAnchors, before);
  } finally {
    source.update = original;
  }
});

test("a two-page split failure repairs only its ids and a retry leaves no duplicate or gap", async () => {
  const { env, shared, layout, gm } = await setup();
  const target = await makeNote(shared, "target");
  const other = await makeNote(shared, "other");
  const waypoint = await makeNote(shared, "waypoint", [link("UnrelatedNote001", other.id)]);
  const source = await makeNote(shared, "source", [link("SplitOriginal001", target.id)]);
  for (const note of [source, target, waypoint]) addCard(layout, note.id);
  const acks = [];
  Hooks.on("journalinatorWriteApplied", message => acks.push(message));
  delete JournalEntryPage.updateDocuments;

  const originalNoteUpdate = waypoint.update.bind(waypoint);
  let failures = 1;
  waypoint.update = async changes => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("simulated second-page failure");
    }
    return originalNoteUpdate(changes);
  };
  const tracked = trackUpdates(source);
  try {
    await routeMessage(handleRouteNoteOnLink, shared, {
      sourceId: source.id, noteId: waypoint.id, linkId: "SplitOriginal001",
      mode: "split", undoId: "split-fail"
    }, gm);
    assert.ok(notified(env, "JN.Route.Failed"), "the failed split tells the requester");
    assert.deepEqual(readLinks(source).map(item => item.id), ["SplitOriginal001"],
      "the source page is back to its single original link");
    assert.equal(isTombstoned(source, "SplitOriginal001"), false,
      "repair clears the tombstone it wrote for the replaced id");
    assert.deepEqual(readLinks(waypoint).map(item => item.id), ["UnrelatedNote001"],
      "the page whose write never landed keeps its stored link");
    assert.equal(acks.some(message => message.undoId === "split-fail"), false,
      "a failed split is not acknowledged");

    await routeMessage(handleRouteNoteOnLink, shared, {
      sourceId: source.id, noteId: waypoint.id, linkId: "SplitOriginal001",
      mode: "split", undoId: "split-retry"
    }, gm);
    assert.equal(acks.some(message => message.undoId === "split-retry"), false,
      "an independent write emits no relay acknowledgement");

    const sourceLinks = readLinks(source);
    assert.equal(sourceLinks.length, 1);
    assert.equal(sourceLinks[0].targetId, waypoint.id);
    assert.equal(isTombstoned(source, "SplitOriginal001"), true,
      "the replaced id is tombstoned by the successful split");
    const waypointLinks = readLinks(waypoint);
    assert.equal(waypointLinks.length, 2, "the unrelated link survives exactly once");
    assert.equal(waypointLinks.filter(item => item.id === "UnrelatedNote001").length, 1);
    assert.equal(waypointLinks.filter(item => item.targetId === target.id).length, 1,
      "the retry adds one C→B link, not two");
    assertKeyedOnly(tracked.log);
  } finally {
    waypoint.update = originalNoteUpdate;
    tracked.restore();
  }
});

test("undo of a split restores only its ids and leaves a later edit to another link intact", async () => {
  const { shared, layout, gm } = await setup();
  const target = await makeNote(shared, "target");
  const other = await makeNote(shared, "other");
  const waypoint = await makeNote(shared, "waypoint", [link("UndoNoteOther001", other.id)]);
  const source = await makeNote(shared, "source", [
    link("UndoSplitOld0001", target.id),
    link("UndoKeepLink001", other.id, { label: "keep" })
  ]);
  for (const note of [source, target, waypoint]) addCard(layout, note.id);
  await makeKeyed(source);
  await makeKeyed(waypoint);
  const acks = [];
  Hooks.on("journalinatorWriteApplied", message => acks.push(message));

  await routeMessage(handleRouteNoteOnLink, shared, {
    sourceId: source.id, noteId: waypoint.id, linkId: "UndoSplitOld0001",
    mode: "split", undoId: "undo-split-1"
  }, gm);
  const replacement = readLinks(source).find(item => item.targetId === waypoint.id).id;
  assert.equal(readLinks(source).length, 2);

  // A later edit to a different link on the same note must not block or be reverted by the undo.
  await source.update({ "system.linkMap.UndoKeepLink001.label": "later" });
  const tracked = trackUpdates(source, waypoint);
  try {
    await handleUndoRouteSplit(shared, { type: "undoRouteSplit", undoId: "undo-split-1" }, gm.id);
    const links = new Map(readLinks(source).map(item => [item.id, item]));
    assert.equal(links.has("UndoSplitOld0001"), true, "the replaced link is restored");
    assert.equal(links.has(replacement), false, "the replacement key is removed");
    assert.equal(links.get("UndoKeepLink001").label, "later", "the unrelated link edit survives");
    assert.equal(isTombstoned(source, "UndoSplitOld0001"), false,
      "restoring a deleted link clears its tombstone");
    assert.equal(isTombstoned(source, replacement), true);
    const undoneNoteLinks = readLinks(waypoint);
    assert.equal(undoneNoteLinks.length, 1);
    assert.equal(undoneNoteLinks[0].id, "UndoNoteOther001",
      "the split note keeps only its unrelated link");
    assert.equal(undoneNoteLinks.filter(item => item.targetId === target.id).length, 0);
    const touched = keyedChanges(tracked.log, source.id);
    assert.equal(touched.some(key => key.includes("UndoKeepLink001")), false,
      "undo never writes the unrelated link");
    assertKeyedOnly(tracked.log);
  } finally {
    tracked.restore();
  }
});

test("clearing thread pins and routing the same link touch disjoint fields", async () => {
  const { shared, layout, gm } = await setup();
  const target = await makeNote(shared, "target");
  const waypoint = await makeNote(shared, "waypoint");
  const source = await makeNote(shared, "source", [
    link("RoutePinLink0001", target.id, { pins: [{ x: 10, y: 20 }] })
  ]);
  addCard(layout, waypoint.id);
  await makeKeyed(source);
  const base = structuredClone(source.system);
  const tracked = trackUpdates(source);
  try {
    await routeMessage(handleRouteNoteOnLink, shared, {
      sourceId: source.id, noteId: waypoint.id, linkId: "RoutePinLink0001", mode: "route", index: 0
    }, gm);
    let stored = readLinks(source)[0];
    assert.deepEqual(stored.routeAnchors, [{ noteId: waypoint.id, anchorId: "main" }]);
    assert.deepEqual(stored.pins, [{ x: 10, y: 20 }], "routing never clears board pins");
    const routeChanges = tracked.log.at(-1).changes;

    await handleClearThreadPins(shared, {
      type: "clearThreadPins", noteId: source.id, linkId: "RoutePinLink0001"
    }, gm.id);
    stored = readLinks(source)[0];
    assert.deepEqual(stored.pins, [], "clear-pins empties only the pins field");
    assert.deepEqual(stored.routeAnchors, [{ noteId: waypoint.id, anchorId: "main" }],
      "clear-pins keeps the route waypoints");
    const clearChanges = tracked.log.at(-1).changes;

    // Both fields are independent: each interleaving keeps the other write.
    for (const order of [[routeChanges, clearChanges], [clearChanges, routeChanges]]) {
      const merged = simulateKeyedMerge(base, order);
      assert.deepEqual(merged.rejected, []);
      const mergedLink = merged.links[0];
      assert.deepEqual(mergedLink.routeAnchors, [{ noteId: waypoint.id, anchorId: "main" }]);
      assert.deepEqual(mergedLink.pins, []);
    }
    assertKeyedOnly(tracked.log);
  } finally {
    tracked.restore();
  }
});

test("keyed and legacy route readers produce the same route state", async () => {
  const { shared, layout, gm } = await setup();
  const target = await makeNote(shared, "target");
  const waypoint = await makeNote(shared, "waypoint");
  addCard(layout, waypoint.id);
  const legacy = await makeNote(shared, "legacy", [link("ParityLinkV0Only", target.id)]);
  const keyed = await makeNote(shared, "keyed", [link("ParityLinkV0Only", target.id)]);
  await makeKeyed(keyed);
  // Simulate a migrated page whose dormant legacy array is stale: the keyed map is authoritative.
  await keyed.update({ "system.links": [] });
  assert.deepEqual(readLinks(keyed).map(item => item.id), ["ParityLinkV0Only"]);

  for (const page of [legacy, keyed]) {
    await routeMessage(handleRouteNoteOnLink, shared, {
      sourceId: page.id, noteId: waypoint.id, linkId: "ParityLinkV0Only", mode: "route", index: 0
    }, gm);
    assert.deepEqual(readLinks(page)[0].routeAnchors,
      [{ noteId: waypoint.id, anchorId: "main" }],
      `${page.system.linkStorageVersion === 1 ? "keyed" : "legacy"} page routed identically`);
    await handleDetachRouteNote(shared, {
      type: "detachRouteNote", sourceId: page.id, noteId: waypoint.id,
      linkId: "ParityLinkV0Only"
    }, gm.id);
    assert.deepEqual(readLinks(page)[0].routeAnchors, []);
  }
});

test("route duplicate detection reads keyed links on the inserted note", async () => {
  const { env, shared, gm } = await setup();
  const target = await makeNote(shared, "target");
  const source = await makeNote(shared, "source", [link("DupSourceLink001", target.id)]);
  await makeKeyed(source);
  const conflict = await makeNote(shared, "conflict", [link("DupKeyedLink0002", target.id)]);
  await makeKeyed(conflict);
  // The conflict note's keyed map is the only record of its link to the target.
  await conflict.update({ "system.links": [] });
  env.notifications.length = 0;

  await routeMessage(handleRouteNoteOnLink, shared, {
    sourceId: source.id, noteId: conflict.id, linkId: "DupSourceLink001", mode: "split"
  }, gm);
  assert.ok(env.notifications.some(([, message]) => message === `Journalinator: ${t("JN.Route.DuplicateRelationship")}`),
    "the note's keyed link to the target blocks the split");
});

test("split uses updateDocuments with per-page plans and recovers from an atomic rejection", async () => {
  const { env, shared, layout, gm } = await setup();
  const target = await makeNote(shared, "target");
  const waypoint = await makeNote(shared, "waypoint");
  const source = await makeNote(shared, "source", [link("AtomicSplitOld001", target.id)]);
  for (const note of [source, target, waypoint]) addCard(layout, note.id);
  await makeKeyed(source);
  await makeKeyed(waypoint);
  const acks = [];
  Hooks.on("journalinatorWriteApplied", message => acks.push(message));
  const calls = [];
  let failures = 1;
  const originalUpdateDocuments = JournalEntryPage.updateDocuments;
  JournalEntryPage.updateDocuments = async (updates, { parent }) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error("simulated atomic rejection");
    }
    calls.push(structuredClone(updates));
    for (const update of updates) {
      const { _id, ...changes } = update;
      await parent.pages.get(_id).update(changes);
    }
  };
  try {
    await routeMessage(handleRouteNoteOnLink, shared, {
      sourceId: source.id, noteId: waypoint.id, linkId: "AtomicSplitOld001",
      mode: "split", undoId: "atomic-fail"
    }, gm);
    assert.ok(notified(env, "JN.Route.Failed"));
    assert.equal(acks.some(message => message.undoId === "atomic-fail"), false);
    assert.deepEqual(readLinks(source).map(item => item.id), ["AtomicSplitOld001"],
      "an atomic rejection leaves both pages untouched");
    assert.deepEqual(readLinks(waypoint), []);

    await routeMessage(handleRouteNoteOnLink, shared, {
      sourceId: source.id, noteId: waypoint.id, linkId: "AtomicSplitOld001",
      mode: "split", undoId: "atomic-ok"
    }, gm);
    assert.equal(acks.some(message => message.undoId === "atomic-ok"), false,
      "independent writes emit no relay acknowledgement");
    assert.equal(calls.length, 1, "one successful cross-page updateDocuments call");
    assert.equal(calls[0].length, 2, "one per-page plan for each page");
    for (const update of calls[0]) {
      assert.equal(Object.hasOwn(update, "system.links"), false);
      assert.equal(Object.hasOwn(update, "system.linkMap"), false);
      for (const key of Object.keys(update).filter(key => key !== "_id")) {
        assert.ok(key.startsWith("system.linkMap.") || key.startsWith("system.linkTombstones.")
          || key === "system.linkStorageVersion" || key === "system.linkMigration", key);
      }
    }
    assert.ok(calls[0].some(update => Object.hasOwn(update, "system.linkTombstones.AtomicSplitOld001")));
    assert.equal(readLinks(source).length, 1);
    assert.equal(readLinks(waypoint).length, 1);
  } finally {
    if (originalUpdateDocuments) JournalEntryPage.updateDocuments = originalUpdateDocuments;
    else delete JournalEntryPage.updateDocuments;
  }
});
