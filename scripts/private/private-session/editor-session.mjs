/**
 * Composition of the shared headless editor, the local private transport and the
 * per-tab draft store for one owner-only private note.
 */

import { DraftStore } from "../../editor/drafts.mjs";
import { NoteEditorSession } from "../../editor/session.mjs";
import { PrivateEditCoordinator } from "./coordinator.mjs";
import { createPrivateTransport } from "./transport.mjs";

/**
 * Convenience constructor for T7b: shared `NoteEditorSession` + local transport +
 * per-tab `DraftStore` identity `{ origin, worldId, userId, canvasId: "private",
 * clientSessionId }`.
 */
export function createPrivateEditorSession({
  privateStore,
  pageProvider,
  workspacePage,
  noteId,
  userId,
  worldId = "",
  origin = "",
  storage,
  coordinator,
  now = () => Date.now(),
  timers,
  clientSessionId,
  onState,
  onError,
  onLeaseLost,
  onSaved
} = {}) {
  const localCoordinator = coordinator ?? new PrivateEditCoordinator({
    worldId,
    userId,
    workspacePageId: workspacePage?.id ?? "",
    noteId,
    storage,
    now,
    timers
  });
  const transport = createPrivateTransport({
    privateStore,
    pageProvider,
    workspacePage,
    noteId,
    userId,
    coordinator: localCoordinator,
    now,
    timers
  });
  const drafts = new DraftStore({
    origin,
    worldId,
    userId,
    canvasId: "private",
    storage,
    now,
    timers
  });
  return new NoteEditorSession({
    noteId,
    transport,
    drafts,
    clientSessionId: clientSessionId ?? localCoordinator.sessionId,
    now,
    timers,
    onState,
    onError,
    onLeaseLost,
    onSaved
  });
}
