import { test } from "node:test";
import assert from "node:assert/strict";
import { applyNoteAppearanceMany } from "../scripts/app/private-workspace/appearance.mjs";

test("private applyNoteAppearanceMany reports a rejected target instead of unconditional success", async () => {
  const calls = [];
  const outcomes = new Map([
    ["PrivateNoteA", true],
    ["PrivateNoteB", false]
  ]);
  const ws = {
    applyNoteAppearance: async (noteId, patch, context) => {
      calls.push({ noteId, patch, context });
      return outcomes.get(noteId);
    }
  };
  assert.equal(await applyNoteAppearanceMany(ws, ["PrivateNoteA", "PrivateNoteB"], { layout: "profile" }, {
    historyGroup: { id: "one" }
  }), false, "a rejected private target makes the batch fail");
  assert.deepEqual(calls.map(call => call.noteId), ["PrivateNoteA", "PrivateNoteB"],
    "every requested private target is attempted once");
  assert.equal(calls[0].patch.layout, "profile");
  assert.equal(calls[0].context.historyGroup.id, "one");

  const allAccepted = {
    applyNoteAppearance: async () => true
  };
  assert.equal(await applyNoteAppearanceMany(allAccepted, ["PrivateNoteA"], { layout: "plain" }), true);
});
