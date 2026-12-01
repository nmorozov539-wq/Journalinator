/**
 * Stage 4 pin legacy projection: an attached pin without a canonical envelope must
 * inherit the owning note's attachment.pinStyle, not the anchor object's silence.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { createSharedAdapter } from "../scripts/appearance/adapters/shared.mjs";

const target = { kind: "anchor-pin", board: "shared", noteId: "n1", anchorId: "main" };
const layout = {
  type: "fvtt-journalinator.layout",
  system: {
    pins: { p1: { noteId: "", x: 10, y: 20, isDefault: false, appearance: null } },
    cards: {
      n1: { x: 10, y: 10, anchors: { main: { kind: "main", x: 0.5, y: 0 } } }
    }
  }
};
const note = {
  type: "fvtt-journalinator.note",
  system: { attachment: { pinStyle: "brass" }, deleted: null }
};

function adapter() {
  return createSharedAdapter({
    getLayoutPage: () => layout,
    getNotePage: id => id === "n1" ? note : null,
    getTheme: () => null,
    legacyThemeId: () => "stylized",
    requestEditReply: async () => ({ type: "appearanceApplied", changed: false, revision: 0 }),
    currentUserId: () => "gm1",
    isGM: () => true,
    hasActiveGM: () => true,
    randomID: () => "id"
  });
}

test("an anchor pin projects the note attachment.pinStyle when no envelope exists", () => {
  const read = adapter().read(target);
  assert.equal(read.effectiveInput.pin.definitionId, "journalinator:pin-brass");
});

test("board pins keep the legacy enamel projection", () => {
  const read = adapter().read({ kind: "board-pin", board: "shared", pinId: "p1" });
  assert.equal(read.effectiveInput.pin.definitionId, "journalinator:pin-enamel");
});
