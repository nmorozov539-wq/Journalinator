/**
 * Bounded note-appearance write queue.
 *
 * One canonical write is in flight at a time. Overlapping slider/colour events
 * queue so they cannot reuse or release the same short lease or race revisions.
 * Trailing slider/colour input collapses to the latest patch after 120 ms;
 * explicit change events call the immediate commit.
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
  let rangeWriteTimer = null;

  const updateNoteDeferred = (patch, extraContext = null) => {
    pendingRangeWrite = { patch, extraContext };
    if (rangeWriteTimer !== null) globalThis.clearTimeout?.(rangeWriteTimer);
    rangeWriteTimer = globalThis.setTimeout?.(() => {
      rangeWriteTimer = null;
      const pending = pendingRangeWrite;
      pendingRangeWrite = null;
      if (pending) updateNote(pending.patch, pending.extraContext);
    }, 120);
    rangeWriteTimer?.unref?.();
  };

  const updateNote = (patch, extraContext = null) => {
    const current = getState();
    if (!canWrite() || !current.ids.length) return;
    // A locked or read-only selection rejects the whole cosmetic batch.
    if (current.readOnly || current.lockedIds.length > 0) return;
    queue.push({
      ids: [...current.ids],
      context: {
        ...noteContext(),
        ...(extraContext && typeof extraContext === "object" ? extraContext : {})
      },
      patch
    });
    const drain = () => {
      if (busy) return;
      const job = queue.shift();
      if (!job) return;
      busy = true;
      let result;
      try {
        result = onUpdateNoteAppearance(job.ids, { note: job.patch }, job.context);
      } catch {
        result = null;
      }
      if (!result || typeof result.then !== "function") {
        busy = false;
        drain();
        return;
      }
      Promise.resolve(result).finally(() => {
        busy = false;
        drain();
      });
    };
    // Start the first write synchronously; overlapping slider/colour events queue
    // so they cannot reuse/release the same short lease or race revisions.
    drain();
  };

  return { updateNote, updateNoteDeferred };
}
