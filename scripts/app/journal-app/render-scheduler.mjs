/**
 * Journal app render scheduler.
 *
 * Owns pending shell-render coalescing (microtask), deferred shell refresh state and the
 * one-frame board refresh queue (including targeted dirty-card id union). All pending work is
 * cancelled or invalidated on close so a queued microtask/frame can never touch a closed app.
 * The controller receives narrow callbacks and never reads host private fields.
 */
export function createRenderScheduler({
  isClosing,
  shouldDeferShellRender,
  isShellRendered,
  isSharedBoardView,
  renderShell,
  refreshBoardImpl
}) {
  let renderScheduled = false;
  let shellRenderPending = false;
  let boardFrame = null;
  let boardDirtyCardIds = null;
  let generation = 0;

  function cancelBoardFrame() {
    if (boardFrame !== null) window.cancelAnimationFrame(boardFrame);
    boardFrame = null;
    boardDirtyCardIds = null;
  }

  function refreshBoard(dirtyCardIds = null) {
    cancelBoardFrame();
    if (isClosing()) return;
    refreshBoardImpl(dirtyCardIds);
  }

  function deferShellRender() {
    if (!shouldDeferShellRender()) return false;
    shellRenderPending = true;
    refreshBoard();
    return true;
  }

  function scheduleShellRender() {
    if (isClosing()) return;
    if (renderScheduled) return;
    if (deferShellRender()) return;
    renderScheduled = true;
    const token = generation;
    const run = () => {
      if (token !== generation) return;
      renderScheduled = false;
      if (isClosing() || !isShellRendered()) return;
      if (deferShellRender()) return;
      shellRenderPending = false;
      renderShell();
    };
    if (typeof queueMicrotask === "function") queueMicrotask(run);
    else globalThis.setTimeout?.(run, 0);
  }

  function resumeDeferredShellRender() {
    if (shellRenderPending) scheduleShellRender();
  }

  /** Coalesce board invalidations per frame; position-only card ids union, mixed updates fall back. */
  function scheduleBoardRefresh(positionIds = null) {
    if (isClosing()) return;
    const ids = Array.isArray(positionIds) && positionIds.length ? positionIds : null;
    if (boardFrame !== null) {
      if (ids && boardDirtyCardIds instanceof Set) {
        for (const id of ids) boardDirtyCardIds.add(id);
      } else if (!ids) {
        boardDirtyCardIds = null;
      }
      return;
    }
    boardDirtyCardIds = ids ? new Set(ids) : null;
    const token = generation;
    boardFrame = window.requestAnimationFrame(() => {
      if (token !== generation) return;
      boardFrame = null;
      const hint = boardDirtyCardIds;
      boardDirtyCardIds = null;
      if (isClosing()) return;
      if (isShellRendered() && isSharedBoardView()) {
        if (hint instanceof Set && hint.size) refreshBoard(hint);
        else refreshBoard();
      }
    });
  }

  /** A compatibility transition invalidates a pending narrow hint so the frame falls back to full. */
  function invalidatePendingBoardHint() {
    if (boardFrame !== null) boardDirtyCardIds = null;
  }

  /** Cancel all pending scheduled work; queued callbacks become no-ops through the generation token. */
  function cancel() {
    generation += 1;
    renderScheduled = false;
    shellRenderPending = false;
    cancelBoardFrame();
  }

  return {
    scheduleShellRender,
    resumeDeferredShellRender,
    refreshBoard,
    scheduleBoardRefresh,
    invalidatePendingBoardHint,
    cancel
  };
}
