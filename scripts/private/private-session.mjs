/**
 * Owner-only private note editing.
 *
 * Private canvases keep their existing permission path: there is no GM lease, no
 * socket traffic, no shared preview and no shared activity. Multiple tabs for one
 * user are coordinated with a localStorage lock and the workspace `rev` guard.
 * The text editor itself is the shared headless `NoteEditorSession`; the local
 * transport supplies synthetic `gmEpoch: "local"`.
 *
 * The implementation lives in `./private-session/`: the per-tab lock/coordinator,
 * the non-UI workspace mutation seam, the editor transport and the editor-session
 * composition. This path stays the public import for hosts and tests.
 */

export {
  HEARTBEAT_MS, LEASE_MS, LOCK_KEY_PREFIX, PrivateEditCoordinator,
  findPrivateCoordinator, registerPrivateCoordinator, unregisterPrivateCoordinator
} from "./private-session/coordinator.mjs";
export { persistPrivateWorkspace } from "./private-session/persist.mjs";
export { MAX_BODY_LENGTH, createPrivateTransport } from "./private-session/transport.mjs";
export { createPrivateEditorSession } from "./private-session/editor-session.mjs";
