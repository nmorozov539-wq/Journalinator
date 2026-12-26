import { test } from "node:test";
import { workspaceOnTestBoard } from "./board-fixtures.mjs";
import assert from "node:assert/strict";
import { Hooks, installFoundry, makeContainers, makeUser } from "./fake-foundry.mjs";

const gm = makeUser("ClipboardGM00001", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
const { buildClipboardTransfer, importPrivateTransfer } = await import("../scripts/private-transfer.mjs");

async function note(body) {
  return JournalEntryPage.create({
    name: `clip-${foundry.utils.randomID()}`,
    type: "fvtt-journalinator.note",
    system: { body, authorId: gm.id, attachment: { mainPinEnabled: true } }
  }, { parent: containers.shared });
}

function emptyWorkspace() {
  return { notes: {}, layout: { cards: {}, labels: {}, pins: {}, pinLinks: {}, viewport: null }, trash: [], history: {} };
}

test("clipboard graph carries internal threads, every attached pin, selected free pins and attached labels", async () => {
  const a = await note("# A\n\nAlpha");
  const b = await note("# B\n\nBeta");
  const c = await note("# C\n\nGamma");
  const cards = {
    [a.id]: { x: 100, y: 100, rotation: 0, sizing: { mode: "manual", width: 200, minHeight: 120 },
      anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } } },
    [b.id]: { x: 420, y: 100, rotation: 0, sizing: { mode: "manual", width: 200, minHeight: 120 },
      anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } } },
    [c.id]: { x: 720, y: 100, rotation: 0, sizing: { mode: "manual", width: 200, minHeight: 120 },
      anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } } }
  };
  const pins = {
    attachedUsed: { noteId: a.id, x: 0.5, y: 0.5, isDefault: false },
    attachedUnused: { noteId: a.id, x: 0.25, y: 0.75, isDefault: false },
    freeOne: { noteId: "", x: 1000, y: 500, isDefault: false },
    freeTwo: { noteId: "", x: 1200, y: 500, isDefault: false }
  };
  const pinLinks = {
    ab: { source: `n:${a.id}:main`, target: `n:${b.id}:main`, color: "#123456" },
    aFree: { source: `n:${a.id}:main`, target: "p:freeOne", color: "#654321" },
    freeOnly: { source: "p:freeOne", target: "p:freeTwo", color: "#abcdef" }
  };
  const labels = {
    stamp: { noteId: a.id, stamp: "compass", corner: "bottom-right", text: "", x: 0, y: 0, size: 12, color: "" },
    loose: { noteId: "", stamp: "", text: "loose", x: 10, y: 10, size: 12, color: "" }
  };
  const outgoing = { id: "aToB", targetId: b.id, sourceAnchorId: "main", targetAnchorId: "main",
    routeAnchors: [{ noteId: c.id, anchorId: "main" }] };
  const external = { id: "aToC", targetId: c.id, sourceAnchorId: "main", targetAnchorId: "main" };
  await containers.shared.pages.get(a.id).update({ "system.links": [outgoing, external] });
  await containers.shared.pages.get(containers.ids.layoutPage).update({
    "system.cards": cards, "system.pins": pins, "system.pinLinks": pinLinks, "system.labels": labels
  });

  const layout = {
    cards, pins, pinLinks, labels
  };
  const transfer = buildClipboardTransfer({
    kind: "shared", pages: containers.shared.pages, layout
  }, { noteIds: [a.id, b.id], freePinIds: ["freeOne"], fromUserId: gm.id });
  assert.equal(transfer.clipboardVersion, 1);
  assert.deepEqual(transfer.notes.map(entry => entry.note.id).sort(), [a.id, b.id].sort());
  assert.deepEqual(Object.keys(transfer.notes.find(entry => entry.note.id === a.id).pins).sort(),
    ["attachedUnused", "attachedUsed"], "all attached pins travel, including unused ones");
  assert.deepEqual(Object.keys(transfer.freePins), ["freeOne"]);
  assert.ok(transfer.pinLinks.ab, "thread between two selected notes");
  assert.ok(transfer.pinLinks.aFree, "thread to an explicitly selected free pin");
  assert.ok(!transfer.pinLinks.freeOnly, "unselected connected free pin is never pulled in");
  assert.deepEqual(Object.keys(transfer.notes.find(entry => entry.note.id === a.id).labels), ["stamp"]);
  assert.equal(transfer.summary.droppedWaypoints, 1, "unselected waypoint is counted as dropped");

  const imported = importPrivateTransfer(workspaceOnTestBoard(emptyWorkspace()), transfer, "recipient1", {
    placement: { x: 2000, y: 1500 }, offset: { x: 24, y: 24 }, preserveRelative: true
  });
  assert.equal(imported.imported.length, 2);
  assert.equal(imported.importedFreePins.length, 1);
  const newA = imported.workspace.notes[imported.noteIdMap.get(a.id)];
  assert.equal(newA.body, "# A\n\nAlpha");
  assert.notEqual(newA.id, a.id);
  assert.equal(imported.workspace.notes[imported.noteIdMap.get(a.id)].links.length, 1,
    "the external note link is omitted; the internal thread is kept");
  assert.deepEqual(imported.workspace.notes[imported.noteIdMap.get(a.id)].links[0].routeAnchors, [],
    "waypoint to an omitted note is dropped while the endpoint-to-endpoint thread survives");
  assert.equal(imported.droppedWaypoints, 1);
  const newPinLinkValues = Object.values(imported.workspace.layout.pinLinks);
  assert.equal(newPinLinkValues.length, 2);
  assert.ok(newPinLinkValues.every(link => !link.source.includes(a.id) && !link.target.includes(a.id)));
  assert.equal(Object.keys(imported.workspace.layout.pins).length, 3,
    "two attached pins and one selected free pin, without duplicate entities");
  const newCardA = imported.workspace.layout.cards[imported.noteIdMap.get(a.id)];
  const newCardB = imported.workspace.layout.cards[imported.noteIdMap.get(b.id)];
  assert.equal(newCardB.x - newCardA.x, 320, "relative arrangement is preserved by one translation");
  assert.equal(newCardB.y - newCardA.y, 0);
  assert.equal(newCardA.x, 2000 + 24, "bundle origin lands at the destination point plus offset");
  assert.equal(newCardA.y, 1500 + 24);
  const newFree = imported.workspace.layout.pins[imported.importedFreePins[0]];
  assert.equal(newFree.noteId, "");
  assert.equal(newFree.x, 1000 + (2000 - 100) + 24);
  assert.equal(newFree.y, 500 + (1500 - 100) + 24);
  assert.deepEqual(imported.workspace.layout.labels[
    Object.keys(imported.workspace.layout.labels)[0]
  ].noteId, newA.id);
});

test("copying one endpoint omits its external thread without changing the source graph", async () => {
  const a = await note("# Solo A");
  const b = await note("# Solo B");
  const cards = {
    [a.id]: { x: 0, y: 0, anchors: { main: { kind: "main", x: 0.5, y: 0 } } },
    [b.id]: { x: 300, y: 0, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
  };
  const pinLinks = { keepOutside: { source: `n:${a.id}:main`, target: `n:${b.id}:main` } };
  const before = structuredClone(pinLinks);
  const layout = { cards, pins: {}, pinLinks, labels: {} };
  const transfer = buildClipboardTransfer({ kind: "shared", pages: containers.shared.pages, layout },
    { noteIds: [a.id], freePinIds: [], fromUserId: gm.id });
  assert.deepEqual(transfer.pinLinks, {});
  assert.deepEqual(pinLinks, before, "source graph is not mutated by Copy");
});

test("selected free-pin-only bundles preserve pin threads and import fresh identities", async () => {
  const freeOne = `free${foundry.utils.randomID()}`;
  const freeTwo = `free${foundry.utils.randomID()}`;
  const layout = {
    cards: {},
    pins: {
      [freeOne]: { noteId: "", x: 10, y: 20, isDefault: false },
      [freeTwo]: { noteId: "", x: 220, y: 20, isDefault: false }
    },
    pinLinks: {
      wire: { source: `p:${freeOne}`, target: `p:${freeTwo}` }
    },
    labels: {}
  };
  const transfer = buildClipboardTransfer({ kind: "shared", pages: containers.shared.pages, layout },
    { noteIds: [], freePinIds: [freeOne, freeTwo], fromUserId: gm.id });
  assert.equal(transfer.notes.length, 0);
  assert.equal(Object.keys(transfer.freePins).length, 2);
  assert.equal(Object.keys(transfer.pinLinks).length, 1);
  const imported = importPrivateTransfer(workspaceOnTestBoard(emptyWorkspace()), transfer, "recipient1", {
    placement: { x: 100, y: 100 }, offset: { x: 0, y: 0 }
  });
  assert.equal(imported.imported.length, 0);
  assert.equal(imported.importedFreePins.length, 2);
  assert.equal(Object.keys(imported.workspace.layout.pinLinks).length, 1);
  const link = Object.values(imported.workspace.layout.pinLinks)[0];
  const ids = new Set(imported.importedFreePins.map(id => `p:${id}`));
  assert.ok(ids.has(link.source) && ids.has(link.target), "pin refs are remapped through actual owners");
});
