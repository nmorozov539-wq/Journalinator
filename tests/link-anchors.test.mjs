import { test } from "node:test";
import assert from "node:assert/strict";
import { planAnchorPrune } from "../scripts/board/link-anchors.mjs";

function note(id, links) {
  return { id, system: { links, linkStorageVersion: 0, linkMap: {}, linkTombstones: {} } };
}

test("unreferenced minors are deleted and referenced/main anchors survive", () => {
  const notes = [
    note("noteA", [{ id: "l1", targetId: "noteB", sourceAnchorId: "used", targetAnchorId: "main" }]),
    note("noteB", [])
  ];
  const layout = {
    system: {
      cards: {
        noteA: { anchors: { main: { kind: "main" }, used: { kind: "minor" }, stale: { kind: "minor" } } },
        noteB: { anchors: { main: { kind: "main" }, other: { kind: "minor" } } }
      }
    }
  };
  const changes = planAnchorPrune(notes, layout);
  assert.deepEqual(changes, {
    "system.cards.noteA.anchors.-=stale": null,
    "system.cards.noteB.anchors.-=other": null
  });
});

test("keyed notes are projected through the adapter before reference collection", () => {
  const notes = [note("noteA", []), note("noteB", [])];
  notes[0].system = {
    links: [],
    linkStorageVersion: 1,
    linkMap: {
      l1: { id: "l1", targetId: "noteB", sourceAnchorId: "keep", targetAnchorId: "" }
    },
    linkTombstones: {}
  };
  const layout = {
    system: { cards: { noteA: { anchors: { main: { kind: "main" }, keep: { kind: "minor" }, drop: { kind: "minor" } } } } }
  };
  const changes = planAnchorPrune(notes, layout);
  assert.deepEqual(changes, { "system.cards.noteA.anchors.-=drop": null });
});
