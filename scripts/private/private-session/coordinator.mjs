/**
 * Per-tab local private-note lock and appearance-write coordinator.
 *
 * The lock key is
 * `journalinator.private.lock.<worldId>.<userId>.<workspacePageId>.<noteId>` and the
 * value is `{ sessionId, gmEpoch: "local", at }`. A lock is live for `LEASE_MS`
 * after its last heartbeat. Another tab of the same user is reported as `locked`,
 * never silently shared. A `BroadcastChannel` (with a `storage` event fallback)
 * only provides prompt release notices; the stored lock record remains authority.
 * There is no GM lease and no socket traffic.
 */

import {
  nextEnvelopeFromPlan, planAppearancePatch, recentRequestReplay
} from "../../appearance/storage.mjs";
import { persistPrivateWorkspace } from "./persist.mjs";

export const LEASE_MS = 30_000;
export const HEARTBEAT_MS = 5_000;
export const LOCK_KEY_PREFIX = "journalinator.private.lock.";

/**
 * Live local coordinators by workspace/note. The appearance facade uses this
 * only to find an already-held editor lock; it never creates or steals one.
 */
const activeCoordinators = new Map();

function coordinatorKey(workspacePageId, noteId) {
  return `${workspacePageId}\u0000${noteId}`;
}

export function registerPrivateCoordinator(coordinator) {
  if (!coordinator?.workspacePageId || !coordinator?.noteId) return coordinator;
  activeCoordinators.set(coordinatorKey(coordinator.workspacePageId, coordinator.noteId), coordinator);
  return coordinator;
}

export function findPrivateCoordinator(workspacePageId, noteId) {
  return activeCoordinators.get(coordinatorKey(workspacePageId, noteId)) ?? null;
}

export function unregisterPrivateCoordinator(coordinator) {
  if (!coordinator?.workspacePageId || !coordinator?.noteId) return false;
  const key = coordinatorKey(coordinator.workspacePageId, coordinator.noteId);
  if (activeCoordinators.get(key) !== coordinator) return false;
  activeCoordinators.delete(key);
  return true;
}
export function isObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function randomId() {
  const foundryRandom = globalThis.foundry?.utils?.randomID;
  if (typeof foundryRandom === "function") return foundryRandom();
  const bytes = globalThis.crypto?.getRandomValues?.(new Uint8Array(16));
  if (bytes) {
    return [...bytes].map(byte => (byte % 36).toString(36)).join("");
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function defaultTimers() {
  return {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: id => globalThis.clearTimeout(id)
  };
}
function normalizeLock(value) {
  if (!isObject(value)) return null;
  if (typeof value.sessionId !== "string" || !value.sessionId) return null;
  if (!Number.isFinite(value.at)) return null;
  return {
    sessionId: value.sessionId,
    gmEpoch: "local",
    at: value.at
  };
}

function pageFlags(page, privateStore) {
  if (typeof privateStore?.flags === "function") return privateStore.flags(page) ?? {};
  return page?.flags?.["fvtt-journalinator"]?.private ?? {};
}

function pageWriteAllowed(page, userId) {
  if (!page || typeof userId !== "string" || !userId) return false;
  if (typeof page.testUserPermission === "function") {
    try {
      if (page.testUserPermission(userId, "OWNER") === true) return true;
    } catch {
      // Fall through to the ownership record.
    }
  }
  if (typeof page.canUserModify === "function") {
    const user = globalThis.game?.users?.get?.(userId) ?? { id: userId };
    try {
      if (page.canUserModify(user, "update") === true) return true;
    } catch {
      // Fall through to the ownership record.
    }
  }
  const level = page.ownership?.[userId];
  const owner = globalThis.CONST?.DOCUMENT_OWNERSHIP_LEVELS?.OWNER ?? 3;
  return Number.isFinite(level) && level >= owner;
}
/**
 * Per-tab local lock for one private note. Not a GM lease: `gmEpoch` is always
 * the literal `"local"`.
 */
export class PrivateEditCoordinator {
  constructor({
    worldId = "",
    userId = "",
    workspacePageId = "",
    noteId = "",
    storage = defaultStorage(),
    now = () => Date.now(),
    timers,
    sessionId,
    broadcast
  } = {}) {
    this.worldId = worldId == null ? "" : String(worldId);
    this.userId = userId == null ? "" : String(userId);
    this.workspacePageId = workspacePageId == null ? "" : String(workspacePageId);
    this.noteId = noteId == null ? "" : String(noteId);
    this.storage = storage ?? null;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.timers = timers ?? defaultTimers();
    this.sessionId = typeof sessionId === "string" && sessionId ? sessionId : randomId();
    this.key = LOCK_KEY_PREFIX
      + [this.worldId, this.userId, this.workspacePageId, this.noteId].join(".");

    this._heartbeatTimer = null;
    this._listeners = new Set();
    this._broadcast = null;
    this._broadcastHandler = null;
    this._storageHandler = null;
    this._disposed = false;

    this._setupNotices(broadcast);
  }

  // --- Storage helpers ------------------------------------------------------------------

  _readRaw() {
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(this.key);
      if (typeof raw !== "string") return null;
      return normalizeLock(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  _write(lock) {
    if (!this.storage) return { ok: false, reason: "storage" };
    try {
      this.storage.setItem(this.key, JSON.stringify(lock));
      return { ok: true };
    } catch {
      return { ok: false, reason: "storage" };
    }
  }

  _remove() {
    if (!this.storage) return false;
    try {
      this.storage.removeItem(this.key);
      return true;
    } catch {
      return false;
    }
  }

  _expired(lock, at = this.now()) {
    return !lock || at - lock.at >= LEASE_MS;
  }

  // --- Public API -----------------------------------------------------------------------

  /** Acquires when absent/expired. A live lock held by another session is `locked`. */
  acquire() {
    if (this._disposed) return { ok: false, type: "closed", reason: "closed" };
    const at = this.now();
    const current = this._readRaw();
    if (current && current.sessionId !== this.sessionId && !this._expired(current, at)) {
      return {
        ok: false,
        type: "locked",
        reason: "locked",
        holder: { sessionId: current.sessionId, at: current.at }
      };
    }
    const lock = { sessionId: this.sessionId, gmEpoch: "local", at };
    const written = this._write(lock);
    if (!written.ok) {
      return { ok: false, type: "unavailable", reason: written.reason ?? "storage" };
    }
    // Verify the write: a storage implementation that silently drops writes must not
    // make two tabs believe they both hold the note.
    const verify = this._readRaw();
    if (!verify || verify.sessionId !== this.sessionId) {
      return {
        ok: false,
        type: "locked",
        reason: "locked",
        holder: verify ? { sessionId: verify.sessionId, at: verify.at } : null
      };
    }
    this._armHeartbeat();
    return { ok: true, type: "acquired", lock, expiresAt: at + LEASE_MS };
  }

  /** Extends our lock. An expired or stolen lock is a loss, never a silent renewal. */
  heartbeat() {
    if (this._disposed) return { ok: false, type: "lost", reason: "closed" };
    const current = this._readRaw();
    if (!current || current.sessionId !== this.sessionId) {
      this._stopHeartbeat();
      return { ok: false, type: "lost", reason: current ? "locked" : "expired" };
    }
    const at = this.now();
    if (this._expired(current, at)) {
      this._stopHeartbeat();
      return { ok: false, type: "lost", reason: "expired" };
    }
    const lock = { sessionId: this.sessionId, gmEpoch: "local", at };
    const written = this._write(lock);
    if (!written.ok) {
      this._stopHeartbeat();
      return { ok: false, type: "lost", reason: written.reason ?? "storage" };
    }
    this._armHeartbeat();
    return { ok: true, type: "heartbeat", lock, expiresAt: at + LEASE_MS };
  }

  /** Releases only our own lock. A lock taken over by another tab is left untouched. */
  release() {
    const current = this._readRaw();
    this._stopHeartbeat();
    if (!current || current.sessionId !== this.sessionId) return false;
    const removed = this._remove();
    if (removed) this._notifyRelease();
    return removed;
  }

  /** Local observation of the lock, for UI status and tests. */
  state() {
    const lock = this._readRaw();
    const at = this.now();
    const expired = this._expired(lock, at);
    return {
      key: this.key,
      sessionId: this.sessionId,
      held: !!lock && !expired,
      byUs: !!lock && lock.sessionId === this.sessionId && !expired,
      expired: !!lock && expired,
      lock: lock ? { ...lock } : null,
      expiresAt: lock ? lock.at + LEASE_MS : null
    };
  }

  isHeldBy(sessionId) {
    const lock = this._readRaw();
    return !!lock && lock.sessionId === sessionId && !this._expired(lock);
  }

  /**
   * Appearance-envelope write for this coordinator's private note.
   *
   * This is deliberately separate from the existing layout/skin transport
   * `appearance()` method: that legacy protocol keeps its exact reply shapes and
   * behaviour. Callers must already hold this coordinator's local lock and pass
   * the authoritative workspace revision. The note envelope is written through
   * `persistPrivateWorkspace`, so body revision, body hash and history stay
   * untouched.
   */
  async applyAppearance({
    target, patch, expectedRevision = null, expectedWorkspaceRevision = null,
    requestId = null, page = null, privateStore = null,
    actorId = this.userId, now = () => Date.now()
  } = {}) {
    const id = typeof requestId === "string" && requestId ? requestId : randomId();
    const reject = (reason, extra = {}) => ({
      type: "appearanceRejected", noteId: this.noteId, requestId: id, reason, ...extra
    });
    if (this._disposed) return reject("leaseLost");
    if (!isObject(target) || target.kind !== "note" || target.board !== "private"
        || target.noteId !== this.noteId || target.workspaceId !== this.workspacePageId) {
      return reject("invalid");
    }
    if (typeof actorId !== "string" || actorId !== this.userId) return reject("forbidden");
    if (!this.state().byUs) return reject("leaseLost");
    if (!Number.isInteger(expectedWorkspaceRevision) || expectedWorkspaceRevision < 0) {
      return reject("invalid", { path: "expectedWorkspaceRevision" });
    }
    if (!page) return reject("missing");
    if (!privateStore || typeof privateStore.inspectWorkspace !== "function") {
      return reject("unavailable");
    }

    const flags = pageFlags(page, privateStore);
    if (flags.ownerUserId !== this.userId) return reject("forbidden");
    if ((flags.state ?? "orphaned") !== "active") return reject("forbidden");
    if (!pageWriteAllowed(page, this.userId)) return reject("forbidden");

    const status = privateStore.inspectWorkspace(page);
    if (!status?.ok) return reject("incompatible");
    const note = status.workspace?.notes?.[this.noteId];
    if (!note) return reject("missing");
    if (note.deleted) return reject("trashed");

    // Bounded idempotency: a retry of the most recent confirmed request is an
    // acknowledgement, even though its original expected workspaces rev is now old.
    const replay = recentRequestReplay(note.appearance, id);
    if (replay) {
      return {
        type: "appearanceApplied", noteId: this.noteId, requestId: id,
        changed: false, revision: replay.revision, workspaceRev: status.rev, diagnostics: []
      };
    }
    if (status.rev !== expectedWorkspaceRevision) {
      return reject("staleRevision", { workspaceRev: status.rev });
    }

    const plan = planAppearancePatch({
      target,
      rawEnvelope: note.appearance,
      patch,
      expectedRevision: expectedRevision === null ? null : (expectedRevision ?? 0),
      expectedWorkspaceRevision,
      leasePresent: true,
      actorId: this.userId,
      aggregateKey: `private-note:${this.workspacePageId}:${this.noteId}`
    });
    if (!plan.ok) return reject(plan.error.code, { path: plan.error.path });
    if (!plan.changed) {
      return {
        type: "appearanceApplied", noteId: this.noteId, requestId: id,
        changed: false, revision: plan.revision, workspaceRev: status.rev, diagnostics: []
      };
    }

    const envelope = nextEnvelopeFromPlan(plan, { requestId: id, actorId: this.userId });
    const updatedAt = now();
    try {
      const saved = await persistPrivateWorkspace({
        page,
        workspace: status.workspace,
        privateStore,
        expectedRev: expectedWorkspaceRevision,
        mutator: data => {
          const savedNote = data?.notes?.[this.noteId];
          if (!savedNote) throw new Error("private note disappeared");
          savedNote.appearance = envelope;
          savedNote.updatedAt = updatedAt;
        }
      });
      return {
        type: "appearanceApplied", noteId: this.noteId, requestId: id,
        changed: true, revision: envelope.revision, workspaceRev: saved.rev,
        diagnostics: []
      };
    } catch (error) {
      if (error?.name === "JN.Private.IncompatibleFormat") return reject("incompatible");
      const after = privateStore.inspectWorkspace(page);
      if (after?.ok && after.rev !== expectedWorkspaceRevision) {
        return reject("staleRevision", {
          workspaceRev: after.rev,
          revision: after.workspace?.notes?.[this.noteId]?.revision ?? note.revision
        });
      }
      return reject("storage-failed");
    }
  }

  /** Test/admin helper: removes the record without notifying, as if it expired. */
  forceExpire() {
    this._stopHeartbeat();
    return this._remove();
  }

  /** Release notices for the UI. Storage events and BroadcastChannel both feed this. */
  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._stopHeartbeat();
    this._listeners.clear();
    unregisterPrivateCoordinator(this);
    try {
      this._broadcast?.removeEventListener?.("message", this._broadcastHandler);
      this._broadcast?.close?.();
    } catch {
      // Notice channels are best-effort.
    }
    try {
      globalThis.removeEventListener?.("storage", this._storageHandler);
    } catch {
      // No DOM in Node.
    }
  }

  // --- Internals ------------------------------------------------------------------------

  _armHeartbeat() {
    this._stopHeartbeat();
    const setTimer = this.timers?.setTimeout;
    if (typeof setTimer !== "function") return;
    this._heartbeatTimer = setTimer(() => {
      this._heartbeatTimer = null;
      const result = this.heartbeat();
      if (!result.ok) this._emit({ type: "privateLockLost", reason: result.reason });
    }, HEARTBEAT_MS);
    this._heartbeatTimer?.unref?.();
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer == null) return;
    try {
      this.timers?.clearTimeout?.(this._heartbeatTimer);
    } catch {
      // Timers are best-effort.
    }
    this._heartbeatTimer = null;
  }

  _emit(notice) {
    for (const listener of [...this._listeners]) {
      try {
        listener(notice);
      } catch {
        // A UI listener must never break lock bookkeeping.
      }
    }
  }

  _notifyRelease() {
    const notice = {
      type: "privateLockReleased",
      key: this.key,
      sessionId: this.sessionId,
      at: this.now()
    };
    try {
      this._broadcast?.postMessage?.(notice);
    } catch {
      // Storage events may still deliver the change.
    }
    this._emit(notice);
  }

  _setupNotices(broadcast) {
    if (broadcast) {
      this._broadcast = broadcast;
    } else if (typeof globalThis.BroadcastChannel === "function") {
      try {
        this._broadcast = new globalThis.BroadcastChannel(this.key);
        this._broadcast.unref?.();
      } catch {
        this._broadcast = null;
      }
    }
    if (this._broadcast && typeof this._broadcast.addEventListener === "function") {
      this._broadcastHandler = event => {
        const data = event?.data;
        if (!isObject(data) || data.key !== this.key) return;
        if (data.sessionId === this.sessionId) return;
        if (data.type === "privateLockReleased") this._emit(data);
      };
      try {
        this._broadcast.addEventListener("message", this._broadcastHandler);
      } catch {
        this._broadcastHandler = null;
      }
    }
    if (typeof globalThis.addEventListener === "function") {
      this._storageHandler = event => {
        if (event?.key !== this.key) return;
        if (event.newValue === null || event.newValue === undefined) {
          this._emit({
            type: "privateLockReleased",
            key: this.key,
            sessionId: null,
            at: this.now()
          });
        }
      };
      try {
        globalThis.addEventListener("storage", this._storageHandler);
      } catch {
        this._storageHandler = null;
      }
    }
  }
}
