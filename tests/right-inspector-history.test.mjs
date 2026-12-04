import { test } from "node:test";
import assert from "node:assert/strict";
import { createWriteQueue } from "../scripts/app/selection-bar/write-queue.mjs";

test("queued slider frames retain their original selection and one group until change", async () => {
  let state = { ids: ["first"], lockedIds: [], readOnly: false };
  const calls = [];
  const queue = createWriteQueue({ getState: () => state, canWrite: () => true,
    noteContext: () => ({}), onUpdateNoteAppearance: (ids, patch, context) => calls.push({ ids, patch, context }) });
  queue.updateNoteDeferred({ material: { font: "serif" } });
  queue.updateNoteDeferred({ material: { font: "display" } });
  state = { ...state, ids: ["second"] };
  queue.finishAdjustment();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(call => call.ids), [["first"], ["first"]]);
  assert.equal(calls[0].context.historyGroup, calls[1].context.historyGroup);
  queue.updateNoteDeferred({ material: { font: "default" } });
  queue.finishAdjustment();
  assert.deepEqual(calls[2].ids, ["second"]);
  assert.notEqual(calls[2].context.historyGroup, calls[1].context.historyGroup);
});
