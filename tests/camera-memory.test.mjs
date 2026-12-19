import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CAMERA_MEMORY_VERSION,
  CameraMemory,
  cameraStorageKey,
  measureCameraViewport,
  readCameraMemory,
  resetCameraMemory,
  writeCameraMemory
} from "../scripts/app/camera-memory.mjs";

function mapStorage({ failGet = false, failSet = false } = {}) {
  const map = new Map();
  return {
    map,
    getItem(key) {
      if (failGet) throw new Error("storage read blocked");
      return map.get(key) ?? null;
    },
    setItem(key, value) {
      if (failSet) throw new Error("storage write blocked");
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    }
  };
}

function manualTimers() {
  let sequence = 0;
  const tasks = [];
  return {
    tasks,
    timers: {
      setTimeout(fn, ms) {
        const task = { id: ++sequence, fn, ms, cleared: false };
        tasks.push(task);
        return task;
      },
      clearTimeout(task) {
        if (task) task.cleared = true;
      }
    },
    last() {
      return tasks.at(-1);
    }
  };
}

const identity = {
  worldId: "world-1",
  userId: "player-1",
  scope: "shared",
  workspaceId: "shared"
};

const view = (x, y, k, width = 900, height = 700) => ({ x, y, k, width, height });

test("camera storage keys are versioned and unambiguous per world, player and workspace", () => {
  const shared = cameraStorageKey(identity);
  assert.match(shared, new RegExp(`:v${CAMERA_MEMORY_VERSION}:`));

  const variants = [
    cameraStorageKey({ ...identity, worldId: "world-2" }),
    cameraStorageKey({ ...identity, userId: "player-2" }),
    cameraStorageKey({ ...identity, scope: "private", workspaceId: "shared" }),
    cameraStorageKey({ ...identity, scope: "private", workspaceId: "page-1" }),
    cameraStorageKey({ ...identity, scope: "private", workspaceId: "page-2" })
  ];
  assert.equal(new Set([shared, ...variants]).size, variants.length + 1,
    "every scope/workspace/world/player combination has its own key");

  const colonA = cameraStorageKey({ worldId: "a:b", userId: "c", scope: "shared", workspaceId: "x" });
  const colonB = cameraStorageKey({ worldId: "a", userId: "b:c", scope: "shared", workspaceId: "x" });
  assert.notEqual(colonA, colonB, "tuple encoding prevents delimiter ambiguity");
});

test("camera memory round-trips a validated record in the scoped local storage key", () => {
  resetCameraMemory();
  const storage = mapStorage();
  const record = view(140, -60, 0.75);
  assert.equal(writeCameraMemory(record, { ...identity, storage }), true);

  const key = cameraStorageKey(identity);
  const stored = JSON.parse(storage.map.get(key));
  assert.equal(stored.version, CAMERA_MEMORY_VERSION);
  assert.deepEqual(stored, { version: CAMERA_MEMORY_VERSION, ...record });
  assert.deepEqual(readCameraMemory({ ...identity, storage }), record);

  for (const other of [
    { ...identity, worldId: "world-2" },
    { ...identity, userId: "player-2" },
    { ...identity, scope: "private", workspaceId: "shared" },
    { ...identity, scope: "private", workspaceId: "page-1" }
  ]) {
    assert.equal(readCameraMemory({ ...other, storage }), null, "records never cross scope");
  }
});

test("invalid or corrupt camera records are rejected without throwing", () => {
  resetCameraMemory();
  const storage = mapStorage();
  const key = cameraStorageKey(identity);

  for (const invalid of [
    null,
    {},
    view(NaN, 0, 1),
    view(0, Infinity, 1),
    view(0, 0, 0),
    view(0, 0, -1),
    view(0, 0, 1, 0, 700),
    view(0, 0, 1, 900, -2),
    { x: 1, y: 2, k: 1 }
  ]) {
    assert.equal(writeCameraMemory(invalid, { ...identity, storage }), false);
  }
  assert.equal(storage.map.size, 0);

  storage.map.set(key, "{not json");
  assert.equal(readCameraMemory({ ...identity, storage }), null);
  storage.map.set(key, JSON.stringify({ version: CAMERA_MEMORY_VERSION, x: 1, y: 2, k: 1, width: 0, height: 5 }));
  assert.equal(readCameraMemory({ ...identity, storage }), null);
  storage.map.set(key, JSON.stringify({
    version: CAMERA_MEMORY_VERSION + 1, x: 1, y: 2, k: 1, width: 800, height: 600
  }));
  assert.equal(readCameraMemory({ ...identity, storage }), null);
  storage.map.set(key, JSON.stringify({ x: 1, y: 2, k: 1, width: 800, height: 600 }));
  assert.equal(readCameraMemory({ ...identity, storage }), null);
});

test("camera record validation rejects null, boolean and string coordinate coercion", () => {
  resetCameraMemory();
  const storage = mapStorage();
  const key = cameraStorageKey(identity);
  for (const invalid of [
    { ...view(1, 2, 1), x: null },
    { ...view(1, 2, 1), y: null },
    { ...view(1, 2, 1), x: false },
    { ...view(1, 2, 1), y: true },
    { ...view(1, 2, 1), k: null },
    { ...view(1, 2, 1), k: null, zoom: 1 },
    { ...view(1, 2, 1), k: true },
    { ...view(1, 2, 1), width: null },
    { ...view(1, 2, 1), height: false },
    view("1", 2, 1),
    view(1, "2", 1),
    view(1, 2, "0.5"),
    { x: 1, y: 2, k: 1, width: "900", height: 700 },
    { ...view(1, 2, 1), k: undefined, zoom: null }
  ]) {
    assert.equal(writeCameraMemory(invalid, { ...identity, storage }), false);
    assert.equal(readCameraMemory({ ...identity, storage }), null);
  }
  assert.equal(storage.map.size, 0);

  for (const bad of [
    { version: CAMERA_MEMORY_VERSION, x: null, y: 2, k: 1, width: 800, height: 600 },
    { version: CAMERA_MEMORY_VERSION, x: 1, y: false, k: 1, width: 800, height: 600 },
    { version: CAMERA_MEMORY_VERSION, x: 1, y: 2, k: true, width: 800, height: 600 },
    { version: CAMERA_MEMORY_VERSION, x: 1, y: 2, k: 1, width: null, height: 600 },
    { version: CAMERA_MEMORY_VERSION, x: 1, y: 2, k: 1, width: 800, height: "600" }
  ]) {
    storage.map.set(key, JSON.stringify(bad));
    assert.equal(readCameraMemory({ ...identity, storage }), null);
  }
  storage.map.clear();
  assert.equal(writeCameraMemory({ x: 1, y: 2, zoom: 0.5, width: 800, height: 600 },
    { ...identity, storage }), true, "numeric zoom alias remains supported");
  assert.deepEqual(readCameraMemory({ ...identity, storage }), view(1, 2, 0.5, 800, 600));
});

test("missing or throwing storage safely falls back to in-memory per-player memory", () => {
  resetCameraMemory();
  const record = view(12, 34, 0.5);

  assert.equal(writeCameraMemory(record, { ...identity, storage: null }), true);
  assert.deepEqual(readCameraMemory({ ...identity, storage: null }), record);
  resetCameraMemory();

  const throwing = mapStorage({ failGet: true, failSet: true });
  assert.equal(writeCameraMemory(record, { ...identity, storage: throwing }), true);
  assert.deepEqual(readCameraMemory({ ...identity, storage: throwing }), record,
    "a throwing storage still restores the latest local camera in this session");
  assert.deepEqual(readCameraMemory({ ...identity, storage: mapStorage({ failGet: true }) }), record,
    "the fallback is shared across host instances for the same scoped key");
  assert.equal(readCameraMemory({ ...identity, userId: "player-2", storage: throwing }), null);
  resetCameraMemory();

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() { throw new Error("localStorage denied"); }
    });
    assert.equal(writeCameraMemory(record, identity), true);
    assert.deepEqual(readCameraMemory(identity), record);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
    resetCameraMemory();
  }
});

test("a failed write keeps the newest pending fallback over an older saved record", () => {
  resetCameraMemory();
  const storage = mapStorage();
  const older = view(10, 20, 0.5);
  assert.equal(writeCameraMemory(older, { ...identity, storage }), true);
  let quota = true;
  const quotaStorage = {
    map: storage.map,
    getItem(key) { return storage.map.get(key) ?? null; },
    setItem(key, value) {
      if (quota) throw new Error("quota exceeded");
      storage.map.set(key, String(value));
    },
    removeItem(key) { storage.map.delete(key); }
  };
  const latest = view(30, 40, 0.75);
  assert.equal(writeCameraMemory(latest, { ...identity, storage: quotaStorage }), true);
  assert.deepEqual(readCameraMemory({ ...identity, storage: quotaStorage }), latest,
    "the latest in-memory pending fallback wins over the older stored record");
  const reopened = new CameraMemory({
    ...identity, storage: quotaStorage, timers: manualTimers().timers
  });
  assert.deepEqual(reopened.load(), latest);
  quota = false;
  const after = view(50, 60, 0.9);
  assert.equal(writeCameraMemory(after, { ...identity, storage: quotaStorage }), true);
  assert.deepEqual(readCameraMemory({ ...identity, storage: quotaStorage }), after,
    "a successful write replaces the pending fallback");
  resetCameraMemory();
});

test("viewport measurement uses the mounted root size and rejects unmeasured roots", () => {
  assert.deepEqual(
    measureCameraViewport({ getBoundingClientRect: () => ({ width: 900, height: 700 }) }),
    { width: 900, height: 700 }
  );
  assert.deepEqual(
    measureCameraViewport({
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
      clientWidth: 1024,
      clientHeight: 768
    }),
    { width: 1024, height: 768 }
  );
  assert.equal(measureCameraViewport({
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    clientWidth: 0,
    clientHeight: 0
  }), null);
  assert.equal(measureCameraViewport({
    getBoundingClientRect() { throw new Error("detached"); },
    clientWidth: 640,
    clientHeight: 480
  }) !== null, true);
  assert.equal(measureCameraViewport(null), null);
});

test("CameraMemory coalesces rapid views into one settled local write and flushes latest", () => {
  resetCameraMemory();
  const storage = mapStorage();
  const clock = manualTimers();
  const memory = new CameraMemory({
    ...identity, storage, settleMs: 75, timers: clock.timers
  });

  assert.equal(memory.queue({ x: 1, y: 2, k: 0.5 }, { width: 800, height: 600 }), true);
  assert.equal(memory.queue({ x: 3, y: 4, k: 0.6 }, { width: 800, height: 600 }), true);
  assert.equal(memory.queue({ x: 5, y: 6, k: 0.7 }, { width: 800, height: 600 }), true);
  assert.equal(clock.tasks.length, 3);
  assert.equal(clock.tasks[0].cleared, true);
  assert.equal(clock.tasks[1].cleared, true);
  assert.equal(clock.tasks[2].cleared, false);
  assert.equal(clock.tasks[2].ms, 75);
  assert.equal(storage.map.size, 0, "nothing is written before the gesture settles");

  clock.last().fn();
  assert.equal(storage.map.size, 1);
  assert.deepEqual(readCameraMemory({ ...identity, storage }), view(5, 6, 0.7, 800, 600));
  assert.equal(memory.pending, null);

  assert.equal(memory.flush(), null);
  assert.equal(memory.queue({ x: 7, y: 8, k: 0.8 }, { width: 800, height: 600 }), true);
  const flushed = memory.flush();
  assert.deepEqual(flushed, view(7, 8, 0.8, 800, 600));
  assert.equal(clock.last().cleared, true);
  assert.deepEqual(readCameraMemory({ ...identity, storage }), flushed);
  clock.last().fn();
  assert.deepEqual(readCameraMemory({ ...identity, storage }), flushed,
    "a stale timer callback cannot write twice");
});

test("CameraMemory guards delayed writes on workspace changes and cancel", () => {
  resetCameraMemory();
  const storage = mapStorage();
  const clock = manualTimers();
  const pageA = { worldId: "world-1", userId: "player-1", scope: "private", workspaceId: "page-a" };
  const pageB = { ...pageA, workspaceId: "page-b" };
  const memory = new CameraMemory({ ...pageA, storage, settleMs: 50, timers: clock.timers });

  memory.queue({ x: 10, y: 20, k: 0.5 }, { width: 900, height: 700 });
  const taskA = clock.last();
  memory.setWorkspace(pageB);
  assert.deepEqual(readCameraMemory({ ...pageA, storage }), view(10, 20, 0.5, 900, 700),
    "switching workspaces flushes the pending view to its captured key");
  assert.equal(readCameraMemory({ ...pageB, storage }), null);
  assert.equal(taskA.cleared, true);

  memory.queue({ x: 30, y: 40, k: 0.6 }, { width: 900, height: 700 });
  const taskB = clock.last();
  taskA.fn();
  assert.equal(readCameraMemory({ ...pageB, storage }), null,
    "an old workspace timer cannot write the new workspace");
  assert.ok(memory.pending, "the new pending view is preserved");
  taskB.fn();
  assert.deepEqual(readCameraMemory({ ...pageB, storage }), view(30, 40, 0.6, 900, 700));
  assert.deepEqual(readCameraMemory({ ...pageA, storage }), view(10, 20, 0.5, 900, 700),
    "the new view is never retargeted onto the old workspace");

  memory.queue({ x: 50, y: 60, k: 0.7 }, { width: 900, height: 700 });
  const taskC = clock.last();
  assert.equal(memory.cancel(), true);
  assert.equal(taskC.cleared, true);
  taskC.fn();
  assert.deepEqual(readCameraMemory({ ...pageB, storage }), view(30, 40, 0.6, 900, 700));

  assert.equal(memory.queue({ x: 1, y: 2, k: 1 }, null), false,
    "unmeasured views are not queued");
  assert.equal(memory.queue({ x: 1, y: 2, k: 0 }, { width: 900, height: 700 }), false);
  assert.equal(memory.queue(null, { width: 900, height: 700 }), false);
});

test("load suppresses only the synchronous restore framing callback", async () => {
  resetCameraMemory();
  const storage = mapStorage();
  const saved = view(140, -60, 0.75);
  writeCameraMemory(saved, { ...identity, storage });
  const clock = manualTimers();
  const memory = new CameraMemory({ ...identity, storage, timers: clock.timers });
  assert.deepEqual(memory.load(), saved);
  assert.equal(memory.queue({ x: 140, y: -60, k: 0.75 }, { width: 900, height: 700 }), false,
    "matching restore framing is not treated as a user camera change");
  assert.equal(clock.tasks.length, 0);
  assert.deepEqual(readCameraMemory({ ...identity, storage }), saved);

  // A resized/clamped restore preserves the world center and is also ignored.
  assert.deepEqual(memory.load(), saved);
  const centerX = (saved.width / 2 - saved.x) / saved.k;
  const centerY = (saved.height / 2 - saved.y) / saved.k;
  const restoredWidth = 1200;
  const restoredHeight = 800;
  assert.equal(memory.queue({
    x: restoredWidth / 2 - centerX * 0.5,
    y: restoredHeight / 2 - centerY * 0.5,
    k: 0.5
  }, { width: restoredWidth, height: restoredHeight }), false,
    "a center-preserving resize/clamp restore is ignored");
  assert.equal(clock.tasks.length, 0);

  assert.deepEqual(memory.load(), saved);
  assert.equal(memory.queue({ x: 5, y: 6, k: 0.8 }, { width: 900, height: 700 }), true,
    "a different user transform in the same tick is still saved");
  memory.cancel();

  memory.load();
  await Promise.resolve();
  assert.equal(memory.queue({ x: 7, y: 8, k: 0.9 }, { width: 900, height: 700 }), true,
    "a load that does not frame synchronously does not swallow a later user move");
  memory.cancel();
});

test("a throwing storage CameraMemory restores across close and reopen in memory", () => {
  resetCameraMemory();
  const storage = mapStorage({ failGet: true, failSet: true });
  const closed = new CameraMemory({ ...identity, storage, timers: manualTimers().timers });
  closed.queue({ x: 11, y: 22, k: 0.4 }, { width: 800, height: 600 });
  closed.flush();
  const reopened = new CameraMemory({ ...identity, storage, timers: manualTimers().timers });
  assert.deepEqual(reopened.load(), view(11, 22, 0.4, 800, 600));
  resetCameraMemory();
});
