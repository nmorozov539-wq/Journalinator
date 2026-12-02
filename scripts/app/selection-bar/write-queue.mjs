/**
 * Bounded note-appearance write queue.
 *
 * One canonical write is in flight at a time. Overlapping slider/colour events
 * queue so they cannot reuse or release the same short lease or race revisions.
 * The first slider frame applies immediately; subsequent frames coalesce every 120 ms.
 * Native change flushes the last frame and finishes its single Undo group.
 */

export function createWriteQueue({
  getState,
  canWrite,
  noteContext,
  onUpdateNoteAppearance
}) {
  const queue = [];
  let busy = false;
  let pendingRangeWrite = null;
  let gesture = null;
  let rangeWriteTimer = null;

  const updateNoteDeferred = (patch, extraContext = null) => {
    const first = gesture === null;
    gesture ??= {};
    const pending = { patch, extraContext: { ...extraContext, historyGroup: gesture },
      state: getState(), context: noteContext() };
    if (first) {
      updateNote(patch, pending.extraContext, pending.state, pending.context);
    } else {
      pendingRangeWrite = pending;
    }
    if (rangeWriteTimer !== null) return;
    const flush = () => {
      rangeWriteTimer = null;
      const latest = pendingRangeWrite;
      pendingRangeWrite = null;
      if (latest) updateNote(latest.patch, latest.extraContext, latest.state, latest.context);
    };
    rangeWriteTimer = globalThis.setTimeout?.(flush, 120);
    rangeWriteTimer?.unref?.();
  };

  const updateNote = (patch, extraContext = null, snapshot = null, savedContext = null) => {
    const current = snapshot ?? getState();
    if (!canWrite() || !current.ids.length) return;
    // A locked or read-only selection rejects the whole cosmetic batch.
    if (current.readOnly || current.lockedIds.length > 0) return;
    const ids = [...current.ids];
    const context = {
      ...(savedContext ?? noteContext()),
      ...(extraContext && typeof extraContext === "object" ? extraContext : {})
    };
    return runAction(() => onUpdateNoteAppearance(ids, { note: patch }, context));
  };

  function drain() {
    if (busy) return;
    const job = queue.shift();
    if (!job) return;
    busy = true;
    let result;
    try { result = job.action(); } catch { result = false; }
    const finish = value => {
      job.resolve(value); busy = false; drain();
    };
    if (result?.then) Promise.resolve(result).then(finish, () => finish(false));
    else finish(result);
  }

  function runAction(action) {
    return new Promise(resolve => { queue.push({ action, resolve }); drain(); });
  }

  const finishAdjustment = () => {
    if (rangeWriteTimer !== null) globalThis.clearTimeout?.(rangeWriteTimer);
    rangeWriteTimer = null;
    const pending = pendingRangeWrite; pendingRangeWrite = null;
    if (pending) updateNote(pending.patch, pending.extraContext, pending.state, pending.context);
    gesture = null;
  };
  return { updateNote, updateNoteDeferred, finishAdjustment, runAction };
}
