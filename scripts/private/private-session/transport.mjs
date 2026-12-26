/**
 * Local `NoteEditTransport` for the shared headless `NoteEditorSession`.
 *
 * The workspace page is the unit of persistence. Every body save is one page
 * update containing the note and its history; workspace `rev` and note
 * `baseRevision` are checked first. Nothing here touches `game.socket`, shared
 * activity, shared history or a GM lease; previews are deliberately undefined.
 */

import { noteBodyHash, templateMetaForBody } from "../../editor/session.mjs";
import { isFont, isPaper } from "../../skins/registry.mjs";
import { isLayout } from "../../layouts/registry.mjs";
import { checkpointPrivateHistory } from "../../private/private-history.mjs";
import { LEASE_MS, defaultTimers, isObject } from "./coordinator.mjs";

export const MAX_BODY_LENGTH = 200_000;
const MAX_BACKGROUND_LENGTH = 2048;

function validSkin(skin) {
  if (!isObject(skin)) return false;
  if (!isPaper(skin.paper) || !isFont(skin.font)) return false;
  if (typeof skin.torn !== "boolean") return false;
  if (!Number.isInteger(skin.tiltSeed) || skin.tiltSeed < 0) return false;
  if (skin.backgroundImage !== null && skin.backgroundImage !== undefined) {
    if (typeof skin.backgroundImage !== "string"
        || skin.backgroundImage.length > MAX_BACKGROUND_LENGTH) return false;
  }
  return true;
}
function denied(noteId, reason, extra = {}) {
  return { type: "noteEditDenied", noteId, reason, ...extra };
}

function rejected(noteId, reason, extra = {}) {
  return { type: "noteSaveRejected", noteId, reason, ...extra };
}
/**
 * Local `NoteEditTransport` for `NoteEditorSession`.
 *
 * The workspace page is the unit of persistence. Every body save is one page
 * update containing the note and its history; workspace `rev` and note
 * `baseRevision` are checked first. Nothing here touches `game.socket`, shared
 * activity, shared history or a GM lease.
 */
export function createPrivateTransport({
  privateStore,
  pageProvider,
  workspacePage,
  noteId,
  userId,
  coordinator,
  now = () => Date.now(),
  timers
} = {}) {
  if (!privateStore || typeof privateStore.inspectWorkspace !== "function"
      || typeof privateStore.save !== "function") {
    throw new TypeError("createPrivateTransport requires privateStore");
  }
  if (typeof noteId !== "string" || !noteId) {
    throw new TypeError("createPrivateTransport requires a noteId");
  }
  if (!coordinator || typeof coordinator.acquire !== "function") {
    throw new TypeError("createPrivateTransport requires a coordinator");
  }

  const timerSource = timers ?? coordinator.timers ?? defaultTimers();
  const sessionId = coordinator.sessionId;
  let lease = null;
  let workspaceRev = null;
  let confirmedBody = "";
  let confirmedRevision = 0;
  let startCaptured = false;

  const pageNow = () => {
    if (typeof pageProvider === "function") return pageProvider() ?? workspacePage ?? null;
    return pageProvider ?? workspacePage ?? null;
  };
  const noteOf = workspace => workspace?.notes?.[noteId] ?? null;
  const currentNote = status => noteOf(status.workspace);

  const inspect = () => {
    const page = pageNow();
    if (!page) return { page: null, status: null };
    return { page, status: privateStore.inspectWorkspace(page) };
  };

  const lockLost = () => !coordinator.isHeldBy(sessionId);

  const stale = (note, extra = {}) => rejected(noteId, "staleRevision", {
    revision: Number.isInteger(note?.revision) ? note.revision : confirmedRevision,
    workspaceRev,
    ...extra
  });

  const cloneWorkspace = workspace => {
    const deepClone = globalThis.foundry?.utils?.deepClone;
    if (typeof deepClone === "function") return deepClone(workspace);
    return structuredClone(workspace);
  };

  // All workspace writes that can advance the page revision share one transport-local queue.
  // External viewport panning and the editor's autosave therefore cannot interleave their read
  // and CAS revision, even when the caller does not await the first write.
  let operationTail = Promise.resolve();
  const serialize = task => {
    const run = operationTail.then(task, task);
    operationTail = run.then(() => undefined, () => undefined);
    return run;
  };

  const saveBodyNow = async ({ sequence, baseRevision, body, final = false } = {}) => {
    if (!lease || lockLost()) return rejected(noteId, "leaseLost", { revision: confirmedRevision });
    if (!Number.isInteger(sequence) || sequence < 0) return rejected(noteId, "invalid");
    if (!Number.isInteger(baseRevision) || baseRevision < 0) return rejected(noteId, "invalid");
    if (typeof body !== "string") return rejected(noteId, "invalid");
    if (body.length > MAX_BODY_LENGTH) return rejected(noteId, "tooLarge");

    const { page, status } = inspect();
    if (!page) return rejected(noteId, "missing", { revision: confirmedRevision });
    if (!status?.ok) {
      return rejected(noteId, "incompatible", { revision: confirmedRevision });
    }
    const note = currentNote(status);
    if (!note) return rejected(noteId, "missing", { revision: confirmedRevision });
    if (note.deleted) return rejected(noteId, "trashed", { revision: note.revision });

    const bodyHash = noteBodyHash(body);
    const at = now();
    const nextTemplate = templateMetaForBody(body, note.template, {
      selectedLayout: note.layout === "profile" ? "profile" : "plain"
    });
    // An identical body is an acknowledgement, never a workspace write. This matches the
    // shared protocol's no-op ordering and keeps history/activity side effects absent.
    if (body === note.body) {
      confirmedBody = note.body;
      confirmedRevision = note.revision;
      return {
        type: "noteSaveAck",
        noteId,
        revision: note.revision,
        sequence,
        bodyHash,
        acceptedAt: at,
        workspaceRev: status.rev,
        ...(note.lastSave ? { receipt: cloneWorkspace(note.lastSave) } : {})
      };
    }

    if (workspaceRev !== null && status.rev !== workspaceRev) {
      return stale(note, { workspaceRev: status.rev });
    }
    if (baseRevision !== note.revision) return stale(note);

    let working = cloneWorkspace(status.workspace);
    const nextRevision = note.revision + 1;
    const previousBody = note.body;
    const previousRevision = note.revision;
    const needsStart = !startCaptured;

    // Session-start checkpoint of the confirmed pre-edit body. It is written in the
    // same page update as the first saved body.
    if (needsStart) {
      working = checkpointPrivateHistory(working, noteId, {
        body: previousBody,
        revision: previousRevision,
        authorId: userId,
        at
      }, { now: at, force: true, mutate: true }).workspace;
    }

    const lastSave = {
      requestId: `${sessionId}:${sequence}`,
      clientSessionId: sessionId,
      sequence,
      revision: nextRevision,
      bodyHash,
      at,
      eventIds: []
    };
    const savedNote = working.notes[noteId];
    savedNote.body = body;
    savedNote.revision = nextRevision;
    savedNote.updatedAt = at;
    savedNote.template = nextTemplate;
    savedNote.lastSave = lastSave;

    if (final) {
      working = checkpointPrivateHistory(working, noteId, {
        body,
        revision: nextRevision,
        authorId: userId,
        at
      }, { now: at, force: true, mutate: true }).workspace;
    } else {
      working = checkpointPrivateHistory(working, noteId, {
        body,
        revision: nextRevision,
        authorId: userId,
        at
      }, { now: at, mutate: true }).workspace;
    }

    try {
      const saved = await privateStore.save(page, working, status.rev, {
        inspected: status, history: false, origin: "client"
      });
      workspaceRev = saved.rev;
      confirmedBody = body;
      confirmedRevision = nextRevision;
      if (needsStart) startCaptured = true;
      return {
        type: "noteSaveAck",
        noteId,
        revision: nextRevision,
        sequence,
        bodyHash,
        acceptedAt: at,
        workspaceRev: saved.rev,
        receipt: cloneWorkspace(lastSave)
      };
    } catch (error) {
      if (error?.name === "JN.Private.IncompatibleFormat") {
        return rejected(noteId, "incompatible", { revision: note.revision });
      }
      const after = inspect();
      const afterNote = after.status?.ok ? currentNote(after.status) : null;
      if (afterNote && after.status.rev === status.rev
          && afterNote.revision === note.revision && afterNote.body === previousBody) {
        return rejected(noteId, "invalid", { revision: note.revision });
      }
      // A concurrent workspace writer won the CAS. Do not overwrite it.
      return stale(afterNote ?? note, {
        workspaceRev: after.status?.ok ? after.status.rev : workspaceRev
      });
    }
  };

  const captureFinal = async () => {
    const { page, status } = inspect();
    if (!page) return rejected(noteId, "missing", { revision: confirmedRevision });
    if (!status?.ok) return rejected(noteId, "incompatible", { revision: confirmedRevision });
    const note = currentNote(status);
    if (!note) return rejected(noteId, "missing", { revision: confirmedRevision });
    if (workspaceRev !== null && status.rev !== workspaceRev) {
      return stale(note, { workspaceRev: status.rev });
    }
    // A session that never saved and has no history yet should not mint a session-end
    // snapshot for an untouched (or appearance-only) new note.
    const existingHistory = status.workspace?.history?.[noteId];
    if (!startCaptured && !(Array.isArray(existingHistory) && existingHistory.length)) {
      return { ok: true, revision: note.revision, saved: false, workspaceRev: status.rev };
    }
    const result = checkpointPrivateHistory(status.workspace, noteId, {
      body: note.body,
      revision: note.revision,
      authorId: userId,
      at: now()
    }, { now: now(), force: true });
    if (!result.recorded) {
      return { ok: true, revision: note.revision, saved: false, workspaceRev: status.rev };
    }
    try {
      const saved = await privateStore.save(page, result.workspace, status.rev, {
        inspected: status, history: false, origin: "client"
      });
      workspaceRev = saved.rev;
      confirmedBody = note.body;
      confirmedRevision = note.revision;
      return { ok: true, revision: note.revision, saved: false, workspaceRev: saved.rev };
    } catch (error) {
      if (error?.name === "JN.Private.IncompatibleFormat") {
        return rejected(noteId, "incompatible", { revision: note.revision });
      }
      const after = inspect();
      return stale(after.status?.ok ? currentNote(after.status) : note, {
        workspaceRev: after.status?.ok ? after.status.rev : workspaceRev
      });
    }
  };

  const saveViewportNow = async value => {
    if (!value || !Number.isFinite(value.x) || !Number.isFinite(value.y)
        || !Number.isFinite(value.zoom) || value.zoom <= 0) {
      return { ok: false, reason: "invalid" };
    }
    const { page, status } = inspect();
    if (!page) return { ok: false, reason: "missing" };
    if (!status?.ok) return { ok: false, reason: "incompatible" };
    try {
      const next = cloneWorkspace(status.workspace);
      next.layout.viewport = { x: value.x, y: value.y, zoom: value.zoom };
      const saved = await privateStore.save(page, next, status.rev, {
        inspected: status, history: false, origin: "client"
      });
      workspaceRev = saved.rev;
      return { ok: true, rev: saved.rev };
    } catch (error) {
      // Viewport persistence is cosmetic; never let it rewrite note state or surface a conflict
      // as an editor save failure. The next pan retries against the fresh revision.
      return { ok: false, reason: error?.name === "JN.Private.IncompatibleFormat"
        ? "incompatible" : "storage-failed" };
    }
  };

  const endNow = async ({ noteId: requested, sequence, baseRevision, body } = {}) => {
    if (requested !== undefined && requested !== noteId) {
      return { type: "noteEditEnded", noteId, revision: confirmedRevision, saved: false, released: false };
    }
    if (!lease || lockLost()) {
      return { type: "noteEditEnded", noteId, revision: confirmedRevision, saved: false, released: false };
    }

    let saved = false;
    let revision = confirmedRevision;
    if (typeof body === "string") {
      if (!Number.isInteger(sequence) || sequence < 0
          || !Number.isInteger(baseRevision) || baseRevision < 0) {
        return rejected(noteId, "invalid", { released: false });
      }
      const { status } = inspect();
      const note = status?.ok ? currentNote(status) : null;
      if (note && body !== note.body) {
        const result = await saveBodyNow({ sequence, baseRevision, body, final: true });
        if (result.type !== "noteSaveAck") {
          // The authenticated close still owns the local lock. Release it so a failed final
          // flush cannot leave the note locked, but keep the rejection/draft visible.
          const released = coordinator.release();
          lease = null;
          return { ...result, released };
        }
        saved = true;
        revision = result.revision;
      }
    }

    const final = await captureFinal();
    if (final?.type === "noteSaveRejected" || final?.type === "noteAppearanceRejected") {
      const released = coordinator.release();
      lease = null;
      return { ...final, released };
    }
    revision = final?.revision ?? revision;
    const released = coordinator.release();
    lease = null;
    return {
      type: "noteEditEnded",
      noteId,
      revision,
      saved,
      released
    };
  };

  return {
    begin({ noteId: requested } = {}) {
      if (requested !== undefined && requested !== noteId) {
        return denied(noteId, "missing");
      }
      const { page, status } = inspect();
      if (!page) return denied(noteId, "missing");
      if (!status?.ok) return denied(noteId, "incompatible", { format: status?.format ?? null });
      const note = currentNote(status);
      if (!note) return denied(noteId, "missing");
      if (note.deleted) return denied(noteId, "trashed");

      if (lease && coordinator.isHeldBy(sessionId)) {
        return {
          type: "noteEditGranted",
          noteId,
          lease,
          revision: note.revision,
          body: note.body,
          layout: note.layout,
          skin: note.skin,
          template: note.template ?? null,
          deleted: false,
          lastSave: note.lastSave ?? null,
          expiresAt: now() + LEASE_MS,
          workspaceRev: status.rev
        };
      }

      const acquired = coordinator.acquire();
      if (!acquired.ok) {
        return denied(noteId, acquired.reason === "storage" ? "locked" : (acquired.reason ?? "locked"), {
          ...(acquired.holder ? { holder: acquired.holder } : {})
        });
      }

      lease = {
        canvasId: "private",
        noteId,
        userId,
        clientSessionId: sessionId,
        leaseToken: `local:${sessionId}`,
        gmEpoch: "local"
      };
      workspaceRev = status.rev;
      confirmedBody = note.body;
      confirmedRevision = note.revision;
      startCaptured = false;
      return {
        type: "noteEditGranted",
        noteId,
        lease,
        revision: note.revision,
        body: note.body,
        layout: note.layout,
        skin: note.skin,
        template: note.template ?? null,
        deleted: false,
        lastSave: note.lastSave ?? null,
        expiresAt: now() + LEASE_MS,
        workspaceRev: status.rev
      };
    },

    heartbeat({ lease: sent } = {}) {
      if (!lease || (sent && sent.leaseToken !== lease.leaseToken)) {
        return { type: "noteEditRevoked", noteId, reason: "expired", revision: confirmedRevision };
      }
      const result = coordinator.heartbeat();
      if (!result.ok) {
        return {
          type: "noteEditRevoked",
          noteId,
          reason: result.reason === "locked" ? "locked" : "expired",
          revision: confirmedRevision
        };
      }
      return {
        type: "noteEditHeartbeatAck",
        noteId,
        leaseToken: lease.leaseToken,
        gmEpoch: "local",
        revision: confirmedRevision,
        expiresAt: result.expiresAt
      };
    },

    /** Private previews are local only: no socket message and no shared activity. */
    preview() {
      return undefined;
    },

    save(args = {}) {
      const { noteId: requested } = args;
      if (requested !== undefined && requested !== noteId) return Promise.resolve(rejected(noteId, "missing"));
      return serialize(() => saveBodyNow(args));
    },

    /** Workspace-level viewport write serialized with editor autosave on this transport. */
    saveViewport(value) {
      return serialize(() => saveViewportNow(value));
    },

    end(args = {}) {
      return serialize(() => endNow(args));
    },

    appearance(args = {}) {
      return serialize(() => this.appearanceNow(args));
    },

    async appearanceNow({ noteId: requested, layout, skin } = {}) {
      if (requested !== undefined && requested !== noteId) return rejected(noteId, "missing");
      if (!lease || lockLost()) return rejected(noteId, "leaseLost", { revision: confirmedRevision });
      if (!isLayout(layout) || !validSkin(skin)) {
        return { type: "noteAppearanceRejected", noteId, reason: "invalid" };
      }
      const { page, status } = inspect();
      if (!page) return rejected(noteId, "missing", { revision: confirmedRevision });
      if (!status?.ok) {
        return { type: "noteAppearanceRejected", noteId, reason: "incompatible" };
      }
      const note = currentNote(status);
      if (!note) return rejected(noteId, "missing", { revision: confirmedRevision });
      if (note.deleted) return { type: "noteAppearanceRejected", noteId, reason: "trashed" };
      if (workspaceRev !== null && status.rev !== workspaceRev) {
        return { type: "noteAppearanceRejected", noteId, reason: "staleRevision",
          revision: note.revision, workspaceRev: status.rev };
      }

      const cleanSkin = {
        paper: skin.paper,
        font: skin.font,
        torn: skin.torn,
        backgroundImage: typeof skin.backgroundImage === "string" && skin.backgroundImage.trim()
          ? skin.backgroundImage : null,
        tiltSeed: skin.tiltSeed
      };
      if (note.layout === layout
          && note.skin.paper === cleanSkin.paper
          && note.skin.font === cleanSkin.font
          && note.skin.torn === cleanSkin.torn
          && (note.skin.backgroundImage ?? null) === cleanSkin.backgroundImage
          && note.skin.tiltSeed === cleanSkin.tiltSeed) {
        return {
          type: "noteAppearanceAck",
          noteId,
          layout,
          skin: note.skin,
          updatedAt: note.updatedAt,
          workspaceRev: status.rev,
          changed: false
        };
      }

      const next = cloneWorkspace(status.workspace);
      const savedNote = next.notes[noteId];
      const updatedAt = now();
      savedNote.layout = layout;
      savedNote.skin = cleanSkin;
      savedNote.updatedAt = updatedAt;
      try {
        const saved = await privateStore.save(page, next, status.rev, {
          inspected: status, origin: "client"
        });
        workspaceRev = saved.rev;
        return {
          type: "noteAppearanceAck",
          noteId,
          layout,
          skin: cleanSkin,
          updatedAt,
          workspaceRev: saved.rev,
          changed: true
        };
      } catch (error) {
        if (error?.name === "JN.Private.IncompatibleFormat") {
          return { type: "noteAppearanceRejected", noteId, reason: "incompatible" };
        }
        const after = inspect();
        return {
          type: "noteAppearanceRejected",
          noteId,
          reason: "staleRevision",
          revision: after.status?.ok ? currentNote(after.status)?.revision ?? note.revision : note.revision,
          workspaceRev: after.status?.ok ? after.status.rev : workspaceRev
        };
      }
    },

    state() {
      const { page, status } = inspect();
      if (!page || !status?.ok) return { type: "timeout", noteId };
      const note = currentNote(status);
      return {
        type: "noteEditState",
        noteId,
        gmEpoch: "local",
        at: now(),
        workspaceRev: status.rev,
        note: {
          noteId,
          revision: note?.revision ?? 0,
          body: note ? note.body : null,
          layout: note?.layout ?? "plain",
          template: note?.template ?? null,
          deleted: !note || !!note.deleted
        }
      };
    },

    now: () => now(),
    setTimeout: (fn, ms) => timerSource.setTimeout(fn, ms),
    clearTimeout: id => timerSource.clearTimeout(id),

    /** A borrowed writer (appearance/stamp) may have advanced the workspace CAS. */
    refreshWorkspaceRevision() {
      const { status } = inspect();
      if (!status?.ok) return null;
      workspaceRev = status.rev;
      return workspaceRev;
    },

    // Test/introspection helpers; not part of the editor protocol.
    get lease() { return lease; },
    get workspaceRev() { return workspaceRev; },
    get confirmedBody() { return confirmedBody; }
  };
}
