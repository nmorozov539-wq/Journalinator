import { TEST_SUB_BOARDS } from "./board-fixtures.mjs";
import { makeNoteOnTestBoard } from "./board-fixtures.mjs";
/**
 * W6 — clipboard/transfer link reads and Cut cleanup over keyed storage.
 *
 * The shared relay path must be correct for version-1 pages while paste/publish may create
 * version-0 destination pages. These tests drive the real handlers over the fake Foundry data
 * layer and assert:
 *   - a Cut only tombstones/deletes the links tied to the removed free pins and patches only the
 *     waypoint field of surviving links (never a whole `system.links` array on a keyed page);
 *   - a concurrent edit to another link survives;
 *   - source expectations hash adapter-resolved keyed links;
 *   - shared→private packing reads keyed links and preserves ids/labels/styles;
 *   - paste/publish create version-0 shared pages and record keyed-aware thread hooks;
 *   - operation-id replay never duplicates a pasted bundle or a Cut.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hooks, installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const MODULE_ID = "fvtt-journalinator";
const NOTE_TYPE = `${MODULE_ID}.note`;
const gm = makeUser("GraphTransferGM001", { isGM: true, name: "GM" });
const recipient = makeUser("GraphTransferUser1", { name: "Recipient" });
const env = installFoundry({ user: gm, users: [gm, recipient] });
const containers = await makeContainers(env, { boards: TEST_SUB_BOARDS });

const { readLinks } = await import("../scripts/board/link-store.mjs");
const {
  buildClipboardTransfer, buildSharedTransfer, countSharedTransferDrops, importPrivateTransfer
} = await import("../scripts/private-transfer.mjs");
const { sharedSourceExpectation, sameExpectation } = await import("../scripts/clipboard-model.mjs");
const {
  handleClipboardPasteShared, handleClipboardRemoveShared
} = await import("../scripts/socket/handlers/clipboard.mjs");
const { handlePublishPrivateMessage } = await import("../scripts/socket/handlers/transfers.mjs");
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { layoutPage } = await import("../scripts/socket/core.mjs");

function randomId() {
  return foundry.utils.randomID();
}

function keyedSystem(links) {
  return {
    links: [],
    linkStorageVersion: 1,
    linkMap: Object.fromEntries(links.map(link => [link.id, structuredClone(link)])),
    linkMigration: {
      version: 1, from: 0, at: 0, by: gm.id, count: links.length,
      ids: links.map(link => link.id)
    }
  };
}

async function makeNote(system = {}) {
  return JournalEntryPage.create({
    name: `jn-note-${randomId()}`, type: NOTE_TYPE, system
  }, { parent: containers.shared });
}

async function seedLayout(changes) {
  await containers.shared.pages.get(containers.ids.layoutPage).update(changes);
}

/** Record every page.update payload so a test can assert exactly which paths were written. */
function trackUpdates(page) {
  const calls = [];
  const update = page.update.bind(page);
  page.update = async (changes, options) => {
    calls.push(structuredClone(changes));
    return update(changes, options);
  };
  return calls;
}

function assertNoWholeLinkArray(calls) {
  for (const changes of calls) {
    for (const path of Object.keys(changes)) {
      assert.notEqual(path, "system.links", `whole link array written: ${path}`);
      assert.notEqual(path, "system.linkMap", `whole keyed map written: ${path}`);
      assert.ok(!path.endsWith(".links"), `whole link array written: ${path}`);
    }
  }
}

function linkFieldPaths(calls, prefix) {
  return calls.flatMap(changes => Object.keys(changes)).filter(path => path.startsWith(prefix));
}

test("a keyed Cut tombstones only the selected link and preserves another link's peer edit", async () => {
  const source = await makeNote(keyedSystem([{
    id: "cutSourceLink0001", targetId: "", label: "Source thread", routeAnchors: [],
    sourceAnchorId: "main", targetAnchorId: "main"
  }]));
  const target = await makeNote(keyedSystem([]));
  const owner = await makeNote(keyedSystem([
    {
      id: "doomedLink0000001", targetId: target.id, label: "Doomed", direction: "one",
      color: "#ff0000", lineStyle: "dashed", sourceAnchorId: "main", targetPinRef: "p:cutFreePin01",
      routeAnchors: [], createdBy: gm.id
    },
    {
      id: "keepLink000000001", targetId: target.id, label: "Keep", direction: "two",
      color: "#00ff00", lineStyle: "dotted", sourceAnchorId: "main", targetAnchorId: "main",
      routeAnchors: [{ noteId: source.id, anchorId: "main" }], createdBy: gm.id
    }
  ]));
  // Make the source thread point at the owner so the fixture is internally consistent.
  await source.update({ "system.linkMap.cutSourceLink0001.targetId": owner.id });

  await seedLayout({
    [`system.cards.${source.id}`]: { x: 0, y: 0, anchors: { main: { kind: "main", x: 0.5, y: 0 } } },
    [`system.cards.${owner.id}`]: { x: 300, y: 0, anchors: { main: { kind: "main", x: 0.5, y: 0 } } },
    "system.pins": {
      cutFreePin01: { noteId: "", x: 900, y: 500, isDefault: false }
    },
    "system.pinLinks": {}, "system.labels": {}
  });

  // A concurrent peer edit to the unrelated link, before the Cut is planned.
  await owner.update({ "system.linkMap.keepLink000000001.label": "Peer label" });

  const expectation = sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system, [source.id], ["cutFreePin01"]
  );
  assert.ok(expectation, "the keyed source expectation is readable");

  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage(containers.shared).system
  }, { noteIds: [source.id], freePinIds: ["cutFreePin01"], fromUserId: gm.id });
  const destinationOperationId = "cutKeyedPaste0001";
  const pasted = await handleClipboardPasteShared(containers.shared, {
    requestId: "cut-keyed-paste", operationId: destinationOperationId, transfer,
    placement: { x: 900, y: 900 }, offset: { x: 0, y: 0 },
    sourceExpectation: expectation, sourceNoteIds: [source.id],
    sourceFreePinIds: ["cutFreePin01"]
  }, gm.id);
  assert.equal(pasted.type, "clipboardPasteApplied");

  const ownerCalls = trackUpdates(owner);
  const sourceCalls = trackUpdates(source);
  const reply = await handleClipboardRemoveShared(containers.shared, {
    requestId: "cut-keyed-1", operationId: "cutKeyedOperation1",
    destinationOperationId, expectation, noteIds: [source.id], freePinIds: ["cutFreePin01"]
  }, gm.id);

  assert.equal(reply.type, "clipboardSourceRemoved");
  assert.equal(containers.shared.pages.get(source.id).system.deleted !== null, true);
  assert.deepEqual(readLinks(owner).map(link => link.id), ["keepLink000000001"],
    "only the link tied to the removed free pin is gone");
  const keep = readLinks(owner)[0];
  assert.equal(keep.label, "Peer label", "the peer edit to another link survives the Cut");
  assert.equal(keep.color, "#00ff00");
  assert.equal(keep.lineStyle, "dotted");
  assert.deepEqual(keep.routeAnchors, [], "the cut note's waypoint is removed from the survivor");
  assert.ok(owner.system.linkTombstones.doomedLink0000001, "the removed link is tombstoned");
  assert.equal(owner.system.linkMap.doomedLink0000001, undefined);
  assert.deepEqual(readLinks(source).map(link => link.id), ["cutSourceLink0001"],
    "soft-deleted source threads stay stored for restore/Undo");
  assert.deepEqual(readLinks(target), []);

  assertNoWholeLinkArray(ownerCalls);
  assertNoWholeLinkArray(sourceCalls);
  const ownerPaths = linkFieldPaths(ownerCalls, "system.");
  assert.ok(ownerPaths.includes("system.linkTombstones.doomedLink0000001"));
  assert.ok(ownerPaths.includes("system.linkMap.-=doomedLink0000001"));
  assert.ok(ownerPaths.includes("system.linkMap.keepLink000000001.routeAnchors"));
  const update = ownerCalls.at(-1);
  const keys = Object.keys(update);
  assert.ok(keys.indexOf("system.linkTombstones.doomedLink0000001")
    < keys.indexOf("system.linkMap.-=doomedLink0000001"), "tombstone precedes key removal");

  // A later concurrent edit on the surviving link still applies normally.
  await owner.update({ "system.linkMap.keepLink000000001.label": "Later peer edit" });
  assert.equal(readLinks(owner)[0].label, "Later peer edit");

  // Retrying the same operation id reports the original receipt and writes nothing new.
  const callsBeforeReplay = ownerCalls.length;
  const replay = await handleClipboardRemoveShared(containers.shared, {
    requestId: "cut-keyed-2", operationId: "cutKeyedOperation1",
    destinationOperationId, expectation, noteIds: [source.id], freePinIds: ["cutFreePin01"]
  }, gm.id);
  assert.equal(replay.replayed, true);
  assert.equal(ownerCalls.length, callsBeforeReplay, "a Cut retry never duplicates cleanup");
});

test("pasting a keyed source creates a version-0 destination and replay does not duplicate it", async () => {
  const pageA = await makeNote(keyedSystem([{
    id: "keyedPasteLink001", targetId: "", label: "Carried label", direction: "two",
    color: "#123456", lineStyle: "dashed", sourceAnchorId: "main", targetAnchorId: "main",
    routeAnchors: [], createdBy: gm.id
  }]));
  const pageB = await makeNote(keyedSystem([]));
  await pageA.update({ "system.linkMap.keyedPasteLink001.targetId": pageB.id });
  await seedLayout({
    "system.cards": {
      [pageA.id]: { x: 0, y: 0, anchors: { main: { kind: "main", x: 0.5, y: 0 } } },
      [pageB.id]: { x: 300, y: 0, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    },
    "system.pins": {}, "system.pinLinks": {}, "system.labels": {}
  });

  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout: layoutPage(containers.shared).system
  }, { noteIds: [pageA.id, pageB.id], fromUserId: gm.id });
  const packedA = transfer.notes.find(entry => entry.note.id === pageA.id);
  assert.equal(packedA.note.links[0].id, "keyedPasteLink001",
    "packing reads the keyed map and keeps the link id");
  assert.equal(packedA.note.links[0].label, "Carried label");
  assert.equal(packedA.note.links[0].color, "#123456");
  assert.equal(packedA.note.links[0].lineStyle, "dashed");

  const threads = [];
  const hookId = Hooks.on("journalinatorThreadCreated", event => threads.push(event));
  try {
    const pagesBefore = containers.shared.pages.size;
    const pasted = await handleClipboardPasteShared(containers.shared, {
      requestId: "paste-keyed-1", operationId: "pasteKeyedOperation1", transfer,
      placement: { x: 2000, y: 1500 }, offset: { x: 0, y: 0 }
    }, gm.id);
    assert.equal(pasted.type, "clipboardPasteApplied");
    assert.equal(pasted.noteIds.length, 2);
    const createdPages = pasted.noteIds.map(id => containers.shared.pages.get(id));
    const createdA = createdPages.find(page => page.system.links.length === 1);
    const createdB = createdPages.find(page => page.id !== createdA.id);
    assert.equal(createdA.system.linkStorageVersion, 0,
      "paste creates a legacy page; the adapter migrates it on the first link write");
    assert.equal(createdB.system.linkStorageVersion, 0);
    assert.deepEqual(createdA.system.linkMap ?? {}, {});
    const createdLinks = createdA.system.links;
    assert.equal(createdLinks.length, 1);
    assert.equal(createdLinks[0].targetId, createdB.id, "the internal target is remapped");
    assert.equal(createdLinks[0].label, "Carried label");
    assert.equal(createdLinks[0].color, "#123456");
    assert.equal(createdLinks[0].lineStyle, "dashed");
    assert.deepEqual(readLinks(createdA), createdLinks, "version-0 reads stay array-identical");
    assert.equal(threads.filter(event => event.noteId === createdA.id).length, 1,
      "the thread hook sees the pasted link");

    const replay = await handleClipboardPasteShared(containers.shared, {
      requestId: "paste-keyed-2", operationId: "pasteKeyedOperation1", transfer,
      placement: { x: 2000, y: 1500 }, offset: { x: 0, y: 0 }
    }, gm.id);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.noteIds, pasted.noteIds);
    assert.equal(containers.shared.pages.size, pagesBefore + 2, "replay allocates no second bundle");
  } finally {
    Hooks.off("journalinatorThreadCreated", hookId);
  }

  // linksHash follows the keyed map and ignores an unrelated page's change.
  const before = sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system, [pageA.id], []
  );
  await pageA.update({ "system.linkMap.keyedPasteLink001.label": "Changed after copy" });
  const afterSource = sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system, [pageA.id], []
  );
  assert.notEqual(afterSource.notes[0].linksHash, before.notes[0].linksHash,
    "a keyed link edit invalidates the source expectation");
  assert.equal(sameExpectation(afterSource, before), false);

  const stable = sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system, [pageB.id], []
  );
  await pageA.update({ "system.linkMap.keyedPasteLink001.color": "#abcdef" });
  const stableAfter = sharedSourceExpectation(
    containers.shared.pages, layoutPage(containers.shared).system, [pageB.id], []
  );
  assert.equal(sameExpectation(stableAfter, stable), true,
    "another page's keyed link change does not invalidate this source");
});

test("shared→private packing reads keyed links and the private record stays an array", async () => {
  const outside = await makeNote(keyedSystem([]));
  const beta = await makeNote(keyedSystem([]));
  const alpha = await makeNote(keyedSystem([
    {
      id: "keyedInternalLink1", targetId: "", label: "To beta", direction: "one",
      color: "#654321", lineStyle: "dashed", sourceAnchorId: "main", targetAnchorId: "main",
      routeAnchors: [], createdBy: gm.id
    },
    {
      id: "keyedExternalLink1", targetId: "", label: "Outside", direction: "two",
      routeAnchors: [], createdBy: gm.id
    }
  ]));
  await alpha.update({
    "system.linkMap.keyedInternalLink1.targetId": beta.id,
    "system.linkMap.keyedExternalLink1.targetId": outside.id
  });
  await seedLayout({
    "system.cards": {
      [alpha.id]: { x: 0, y: 0, anchors: { main: { kind: "main", x: 0.5, y: 0 } } },
      [beta.id]: { x: 300, y: 0, anchors: { main: { kind: "main", x: 0.5, y: 0 } } },
      [outside.id]: { x: 600, y: 0, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    },
    "system.pins": {}, "system.pinLinks": {}, "system.labels": {}
  });

  const drops = countSharedTransferDrops(containers.shared.pages, [alpha.id, beta.id]);
  assert.equal(drops.droppedLinks, 1, "the keyed external link is counted as dropped");

  const transfer = buildSharedTransfer(
    containers.shared.pages, layoutPage(containers.shared).system, [alpha.id, beta.id],
    { fromUserId: gm.id, toUserId: recipient.id }
  );
  const packedAlpha = transfer.notes.find(entry => entry.note.id === alpha.id);
  assert.equal(packedAlpha.note.links.length, 2,
    "packing carries every keyed outgoing link; selection filtering happens on import");
  const packedInternal = packedAlpha.note.links.find(link => link.id === "keyedInternalLink1");
  assert.ok(packedInternal);
  assert.equal(packedInternal.label, "To beta");
  assert.equal(packedInternal.color, "#654321");
  assert.equal(packedInternal.lineStyle, "dashed");

  const imported = importPrivateTransfer({
    notes: {},
    layout: { cards: {}, labels: {}, pins: {}, pinLinks: {}, subBoards: TEST_SUB_BOARDS, viewport: null },
    trash: [], history: {}
  }, transfer, recipient.id);
  const privateAlpha = imported.workspace.notes[imported.noteIdMap.get(alpha.id)];
  assert.ok(Array.isArray(privateAlpha.links), "the private workspace format remains an array");
  assert.equal(privateAlpha.links.length, 1);
  assert.notEqual(privateAlpha.links[0].id, "keyedInternalLink1",
    "private import assigns a fresh link id");
  assert.equal(privateAlpha.links[0].targetId, imported.noteIdMap.get(beta.id));
  assert.equal(privateAlpha.links[0].label, "To beta");
  assert.equal(privateAlpha.links[0].color, "#654321");
  assert.equal(privateAlpha.links[0].lineStyle, "dashed");
});

test("publishing a private note creates a version-0 shared page and records its thread", async () => {
  const page = await privateStore.createFor(gm);
  const workspace = privateStore.read(page);
  const first = makeNoteOnTestBoard(privateStore, {
    body: "# Publish keyed\n\nPrivate body", noteId: "PublishKeyed0001", x: 40, y: 40,
    cards: workspace.layout.cards
  });
  const second = makeNoteOnTestBoard(privateStore, {
    body: "Publish target body", noteId: "PublishKeyed0002", x: 400, y: 40,
    cards: { ...workspace.layout.cards, [first.note.id]: first.card }
  });
  first.note.links = [{
    id: "privatePublishLink1", targetId: second.note.id, label: "Private label",
    direction: "one", color: "link2", lineStyle: "dashed",
    routeAnchors: [{ noteId: second.note.id, anchorId: "main" }]
  }];
  workspace.notes[first.note.id] = first.note;
  workspace.notes[second.note.id] = second.note;
  workspace.layout.cards[first.note.id] = first.card;
  workspace.layout.cards[second.note.id] = second.card;
  await privateStore.save(page, workspace, privateStore.flags(page).rev ?? 0);
  const sourceBefore = JSON.stringify(privateStore.read(page));

  const threads = [];
  const hookId = Hooks.on("journalinatorThreadCreated", event => threads.push(event));
  try {
    await handlePublishPrivateMessage({ operationId: "GraphPublication01",
      noteIds: [first.note.id, second.note.id] }, gm.id);
  } finally {
    Hooks.off("journalinatorThreadCreated", hookId);
  }

  const published = [...containers.shared.pages.values()]
    .filter(candidate => candidate.type === NOTE_TYPE
      && candidate.system.body === first.note.body);
  assert.equal(published.length, 1);
  const created = published[0];
  const target = [...containers.shared.pages.values()]
    .find(candidate => candidate.type === NOTE_TYPE
      && candidate.system.body === second.note.body);
  assert.ok(target);
  assert.equal(created.system.linkStorageVersion, 0,
    "publish creates a legacy page; the adapter migrates it on the first link write");
  assert.equal(created.system.links.length, 1);
  const publishedLink = created.system.links[0];
  assert.equal(publishedLink.targetId, target.id, "the internal target is remapped");
  assert.equal(publishedLink.label, "Private label");
  assert.equal(publishedLink.color, "link2");
  assert.equal(publishedLink.lineStyle, "dashed");
  assert.deepEqual(readLinks(created), created.system.links);
  assert.equal(threads.filter(event => event.noteId === created.id).length, 1,
    "the publish thread hook reads the created page through the adapter");
  assert.equal(JSON.stringify(privateStore.read(page)), sourceBefore,
    "publishing never mutates the private source");
});
