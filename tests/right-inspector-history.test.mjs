import { test } from "node:test";
import assert from "node:assert/strict";
import { createAppearanceHistory, restorationPatch } from "../scripts/app/appearance-history.mjs";
import { applyPatchToValues, validatePatch } from "../scripts/appearance/schema/patches.mjs";
import { createWriteQueue } from "../scripts/app/selection-bar/write-queue.mjs";

const target = { kind: "note", board: "shared", noteId: "HistoryInspector1" };

test("one live slider gesture is one Undo and restores exact stored inheritance", async () => {
  const history = createAppearanceHistory();
  const original = { note: { rendererId: "journalinator:auto" } };
  let stored = structuredClone(original);
  const group = {};
  for (const amplitude of [1, 2, 4, 8]) {
    const next = { note: { ...stored.note, effects: { tilt: { amplitude } } } };
    history.record(target, stored, next, group);
    stored = next;
  }
  let applies = 0;
  assert.equal(await history.undo({ read: () => stored, apply: async (_target, patch) => {
    assert.equal(validatePatch(patch).ok, true);
    stored = applyPatchToValues(stored, patch); applies++; return true;
  } }), true);
  assert.equal(applies, 1);
  assert.deepEqual(stored, original);
  assert.equal(history.available, false);
});

test("Undo preserves later remote changes and retains a failed operation for retry", async () => {
  const history = createAppearanceHistory();
  const before = { note: { rendererId: "journalinator:auto" } };
  const after = { note: { rendererId: "journalinator:plain" } };
  history.record(target, before, after);
  let stored = { note: { rendererId: "journalinator:document" } };
  let calls = 0;
  const apply = async () => { calls++; return false; };
  assert.equal(await history.undo({ read: () => stored, apply }), false);
  assert.equal(calls, 0);
  stored = after;
  assert.equal(await history.undo({ read: () => stored, apply }), false);
  assert.equal(history.available, true);
  assert.equal(await history.undo({ read: () => stored, apply: async (_target, patch) => {
    stored = applyPatchToValues(stored, patch); return true;
  } }), true);
  assert.deepEqual(stored, before);
});

test("restoration patches restore colors and remove newly introduced controls without touching Markdown", () => {
  for (const before of [{}, { note: { material: { ink: { type: "literal", value: "#112233" } } } }]) {
    const after = { note: { rendererId: "journalinator:profile", material: {
      ink: { type: "literal", value: "#abcdef" }, font: "serif" } } };
    const patch = restorationPatch(before, after);
    assert.equal(validatePatch(patch).ok, true);
    assert.deepEqual(applyPatchToValues(after, patch), before);
    assert.doesNotMatch(JSON.stringify(patch), /body/);
  }
});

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
