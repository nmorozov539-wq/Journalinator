/**
 * Confirmed private workspace snapshot adoption.
 *
 * One seam owns the mounted `page`/`workspace` pair and its last adopted revision.
 * Page switches, reloads and delayed persistence acknowledgements all pass through
 * here so an older snapshot can never overwrite a newer confirmed one, and a stale
 * write result is still attributed to the page it was started for.
 */
import { privateStore } from "../../store/private-store.mjs";

const snapshotStates = new WeakMap();

function stateFor(ws) {
  let state = snapshotStates.get(ws);
  if (!state) {
    state = { pageId: ws?.page?.id ?? null, rev: workspaceRevision(ws?.page) };
    snapshotStates.set(ws, state);
  }
  return state;
}

/** Revision carried by the confirmed private page flags. */
export function workspaceRevision(page) {
  const raw = privateStore.flags(page)?.rev;
  return Number.isFinite(raw) ? raw : 0;
}

/** Read one current-schema snapshot or throw the typed incompatibility error. */
export function readWorkspaceSnapshot(page) {
  const workspace = privateStore.read(page);
  return { page, workspace, rev: workspaceRevision(page) };
}

/** Current tracked snapshot identity for a mounted workspace controller. */
export function workspaceSnapshotState(ws) {
  const state = stateFor(ws);
  return { pageId: state.pageId, rev: state.rev };
}

/**
 * Adopt one confirmed page/workspace pair. A same-page snapshot older than the last
 * adopted revision is refused so delayed async results cannot regress newer state.
 */
export function adoptWorkspaceSnapshot(ws, page, workspace, { rev = workspaceRevision(page) } = {}) {
  if (!ws) return false;
  if (!page || !workspace) return clearWorkspaceSnapshot(ws);
  const state = stateFor(ws);
  const samePage = state.pageId === page.id && ws.page?.id === page.id;
  if (samePage && Number.isFinite(state.rev) && Number.isFinite(rev) && rev < state.rev) {
    return false;
  }
  ws.page = page;
  ws.workspace = workspace;
  state.pageId = page.id;
  state.rev = Number.isFinite(rev) ? rev : 0;
  return true;
}

/** Drop the mounted snapshot; any delayed result for the old page then sees no page. */
export function clearWorkspaceSnapshot(ws) {
  if (!ws) return false;
  ws.page = null;
  ws.workspace = null;
  const state = stateFor(ws);
  state.pageId = null;
  state.rev = null;
  return true;
}
