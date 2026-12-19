/**
 * Local per-player camera memory.
 *
 * Position and zoom belong to one browser profile, world, player and workspace. They are
 * intentionally stored in localStorage (with a safe in-memory fallback when storage is missing
 * or throws) and never touch journal documents, editor transport, autosave or undo history.
 *
 * Storage keys are versioned and unambiguous: the world, player, workspace kind and workspace
 * id are encoded as one JSON tuple, so a private page id can never collide with the shared
 * workspace or with another player/world.
 */

export const CAMERA_MEMORY_VERSION = 1;
export const CAMERA_MEMORY_SETTLE_MS = 150;
export const SHARED_WORKSPACE_ID = "shared";
const STORAGE_PREFIX = "fvtt-journalinator.camera";

/** In-memory fallback keyed by the same storage key as localStorage. */
const fallbackMemory = new Map();

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function storageFor(storage) {
  return storage !== undefined ? storage : defaultStorage();
}

function normalizeScope(scope) {
  return scope === "private" ? "private" : "shared";
}

function cameraNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Validate and normalize the persisted camera shape without coercing non-numbers. */
function cameraRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const x = cameraNumber(value.x);
  const y = cameraNumber(value.y);
  const k = cameraNumber(value.k !== undefined ? value.k : value.zoom);
  const width = cameraNumber(value.width);
  const height = cameraNumber(value.height);
  if (x === null || y === null || k === null || k <= 0) return null;
  if (width === null || width <= 0 || height === null || height <= 0) return null;
  return { x, y, k, width, height };
}

function parseStored(raw) {
  if (typeof raw !== "string" || !raw) return null;
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || data.version !== CAMERA_MEMORY_VERSION) return null;
  return cameraRecord(data);
}

function matchesRestoreView(record, loaded) {
  if (!loaded) return false;
  if (record.x === loaded.x && record.y === loaded.y && record.k === loaded.k) return true;
  // 13A's restore preserves the world point under the viewport center when the window size
  // changes or zoom clamps. Recognize that synchronous framing as a restore, not user intent.
  const centerX = (loaded.width / 2 - loaded.x) / loaded.k;
  const centerY = (loaded.height / 2 - loaded.y) / loaded.k;
  const expectedX = record.width / 2 - centerX * record.k;
  const expectedY = record.height / 2 - centerY * record.k;
  const tolerance = 1e-6 * Math.max(1, Math.abs(expectedX), Math.abs(expectedY));
  return Math.abs(record.x - expectedX) <= tolerance
    && Math.abs(record.y - expectedY) <= tolerance;
}

/**
 * Versioned, unambiguous localStorage key for one world/player/workspace camera.
 * `scope` separates the shared workspace from private workspace page ids.
 */
export function cameraStorageKey({
  worldId = "", userId = "", scope = "shared", workspaceId = ""
} = {}) {
  const kind = normalizeScope(scope);
  const tuple = [String(worldId ?? ""), String(userId ?? ""), kind, String(workspaceId ?? "")];
  return `${STORAGE_PREFIX}:v${CAMERA_MEMORY_VERSION}:${JSON.stringify(tuple)}`;
}

/**
 * CSS viewport size for a mounted canvas root. Uses the root rect and falls back to the
 * layout size; an unmeasured/detached root returns null so callers never save a fake view.
 */
export function measureCameraViewport(root) {
  if (!root) return null;
  let width = 0;
  let height = 0;
  try {
    const rect = root.getBoundingClientRect?.();
    width = Number(rect?.width ?? 0);
    height = Number(rect?.height ?? 0);
  } catch {
    width = 0;
    height = 0;
  }
  if (!(width > 0 && height > 0)) {
    width = Number(root.clientWidth ?? 0);
    height = Number(root.clientHeight ?? 0);
  }
  if (!(width > 0 && height > 0)) return null;
  return { width, height };
}

/** Read one local camera record, or null when missing, corrupt or incompatible. */
export function readCameraMemory({
  worldId = "", userId = "", scope = "shared", workspaceId = "", storage
} = {}) {
  const key = cameraStorageKey({ worldId, userId, scope, workspaceId });
  // A pending fallback written after a failed storage write is newer than whatever older
  // record remains readable in localStorage. Keep it authoritative until a successful write
  // clears it (writeCameraMemory deletes the key on success).
  const fallback = fallbackMemory.get(key);
  if (fallback) return { ...fallback };
  const rawStorage = storageFor(storage);
  if (rawStorage) {
    try {
      if (typeof rawStorage.getItem === "function") {
        const raw = rawStorage.getItem(key);
        if (raw !== null && raw !== undefined) return parseStored(raw);
      }
    } catch {
      // Storage is unreadable and there is no fallback value.
    }
  }
  return null;
}

/** Write one local camera record. Storage failures degrade to the in-memory fallback. */
export function writeCameraMemory(view, {
  worldId = "", userId = "", scope = "shared", workspaceId = "", storage
} = {}) {
  const record = cameraRecord(view);
  if (!record) return false;
  const key = cameraStorageKey({ worldId, userId, scope, workspaceId });
  const rawStorage = storageFor(storage);
  if (rawStorage) {
    try {
      if (typeof rawStorage.setItem === "function") {
        rawStorage.setItem(key, JSON.stringify({ version: CAMERA_MEMORY_VERSION, ...record }));
        fallbackMemory.delete(key);
        return true;
      }
    } catch {
      // Use the safe in-memory fallback below.
    }
  }
  fallbackMemory.set(key, record);
  return true;
}

/** Drop all in-memory fallback values. Tests only; localStorage values are untouched. */
export function resetCameraMemory() {
  fallbackMemory.clear();
}

/**
 * One workspace's camera memory plus debounced local saves.
 *
 * The workspace identity is captured per pending write, so a delayed save can never be
 * retargeted at another workspace. `flush()` writes the latest pending view synchronously;
 * `cancel()` drops it without writing (for removed workspaces/pages).
 */
export class CameraMemory {
  constructor({
    storage,
    worldId = "", userId = "", scope = "shared", workspaceId = "",
    settleMs = CAMERA_MEMORY_SETTLE_MS, timers = null
  } = {}) {
    this.storage = storage;
    this.settleMs = Number.isFinite(Number(settleMs)) && Number(settleMs) >= 0
      ? Number(settleMs)
      : CAMERA_MEMORY_SETTLE_MS;
    this.timers = timers ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: id => globalThis.clearTimeout(id)
    };
    this.pending = null;
    this.timer = null;
    this.timerToken = 0;
    this.restoreGuard = null;
    this.workspace = null;
    this.key = null;
    this.setWorkspace({ worldId, userId, scope, workspaceId }, { flush: false });
  }

  /** Change the target workspace, flushing any pending view for the previous one first. */
  setWorkspace({ worldId = "", userId = "", scope = "shared", workspaceId = "" } = {},
    { flush = true } = {}) {
    const next = {
      worldId: String(worldId ?? ""),
      userId: String(userId ?? ""),
      scope: normalizeScope(scope),
      workspaceId: String(workspaceId ?? "")
    };
    const current = this.workspace;
    if (current && current.worldId === next.worldId && current.userId === next.userId
        && current.scope === next.scope && current.workspaceId === next.workspaceId) {
      return false;
    }
    if (flush) this.flush();
    else this.cancel();
    this.restoreGuard = null;
    this.workspace = next;
    this.key = cameraStorageKey(next);
    return true;
  }

  /** Read the saved camera for this workspace, or null. */
  load() {
    if (!this.workspace) return null;
    const record = readCameraMemory({ ...this.workspace, storage: this.storage });
    if (record) {
      // Restoring a stored camera through setView() is initial framing, not a user view
      // change. Suppress only the synchronous callback from that restore.
      const guard = { record };
      this.restoreGuard = guard;
      const release = () => {
        if (this.restoreGuard === guard) this.restoreGuard = null;
      };
      if (typeof globalThis.queueMicrotask === "function") globalThis.queueMicrotask(release);
      else Promise.resolve().then(release);
    }
    return record;
  }

  /** Queue the latest user view; repeated transforms coalesce into one settled local write. */
  queue(view, size = null) {
    if (!this.workspace) return false;
    const record = cameraRecord({
      x: view?.x,
      y: view?.y,
      k: view?.k ?? view?.zoom,
      width: size?.width ?? view?.width,
      height: size?.height ?? view?.height
    });
    if (!record) return false;
    if (this.restoreGuard) {
      const restore = this.restoreGuard.record;
      this.restoreGuard = null;
      if (matchesRestoreView(record, restore)) return false;
    }
    const pending = { workspace: { ...this.workspace }, record };
    this.pending = pending;
    this.#clearTimer();
    const token = ++this.timerToken;
    let timerId = null;
    timerId = this.timers.setTimeout?.(() => {
      if (this.timer === timerId) this.timer = null;
      if (this.timerToken !== token || this.pending !== pending) return;
      this.pending = null;
      this.#writePending(pending);
    }, this.settleMs);
    this.timer = timerId ?? null;
    this.timer?.unref?.();
    return true;
  }

  /** Synchronously write the latest pending view for its captured workspace. */
  flush() {
    this.#clearTimer();
    this.timerToken += 1;
    const pending = this.pending;
    this.pending = null;
    if (!pending) return null;
    this.#writePending(pending);
    return { ...pending.record };
  }

  /** Drop a pending view without writing it; used when a workspace page is removed. */
  cancel() {
    this.#clearTimer();
    this.timerToken += 1;
    const hadPending = this.pending !== null;
    this.pending = null;
    return hadPending;
  }

  #writePending(pending) {
    writeCameraMemory(pending.record, {
      ...pending.workspace,
      storage: this.storage
    });
  }

  #clearTimer() {
    if (this.timer === null || this.timer === undefined) return;
    try {
      this.timers.clearTimeout?.(this.timer);
    } catch {
      // Best effort; the token check still prevents stale callbacks from writing.
    }
    this.timer = null;
  }
}
