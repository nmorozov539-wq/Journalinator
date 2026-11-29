/**
 * Asynchronous scene-palette extraction and authoritative world publication.
 *
 * Every dependency that touches Foundry/browser state is injected:
 * `sourceReader`, `loader`, `scheduler` and `snapshotPublisher`. This keeps the
 * service importable and testable offline. The service never polls: a refresh
 * is requested by an explicit call (normally from a hook burst deduplicated by
 * the runtime adapter).
 */
import { EXTRACTION_VERSION, PALETTE_VERSION, diagnostic } from "./types.mjs";
import { hexToRgb } from "./schema.mjs";
import { createLruCache, extractPalette } from "./palettes.mjs";

export const SCENE_SNAPSHOT_VERSION = 1;
export const VIEWER_STREAM = "viewer";
export const WORLD_STREAM = "world";
export const DEFAULT_SCENE_TIMEOUT = 8000;

const defaultScheduler = Object.freeze({
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: handle => globalThis.clearTimeout(handle)
});

function safeCall(fn, fallback = null) {
  if (typeof fn !== "function") return fallback;
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function normalizeSource(raw) {
  if (!raw || typeof raw !== "object") return null;
  const sceneId = raw.sceneId ?? raw.id ?? null;
  const src = raw.src ?? raw.image ?? raw.img ?? raw.background?.src ?? "";
  const color = raw.color ?? raw.backgroundColor ?? raw.background?.color ?? null;
  if (!sceneId && !src && !color) return null;
  return {
    sceneId: sceneId == null ? null : String(sceneId),
    src: typeof src === "string" ? src : "",
    color: typeof color === "string" ? color : null
  };
}

/** Local source identity: scene id + image + configured scene colour + version. */
export function buildSourceKey(source, extractionVersion = EXTRACTION_VERSION) {
  return JSON.stringify([
    source?.sceneId ?? null,
    source?.src ?? source?.image ?? "",
    source?.color ?? null,
    extractionVersion
  ]);
}

/**
 * Deterministic published key. Never expose the raw URL/image path in a shared
 * snapshot. Two independent 32-bit FNV-style passes keep collisions irrelevant
 * for a bounded per-world scene cache.
 */
export function hashSourceKey(value) {
  const text = typeof value === "string" ? value : buildSourceKey(value);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function plainPalette(palette) {
  if (!palette || typeof palette !== "object") return null;
  return {
    version: palette.version ?? PALETTE_VERSION,
    swatches: (palette.swatches ?? []).map(swatch => ({
      id: swatch.id,
      color: swatch.color,
      weight: swatch.weight
    })),
    roles: {
      canvas: palette.roles?.canvas,
      surface: palette.roles?.surface,
      accent: palette.roles?.accent
    },
    extractionVersion: palette.extractionVersion ?? EXTRACTION_VERSION
  };
}

/**
 * Creates the default world publisher. The caller supplies Foundry setting
 * access and the existing active-GM / edit-authority epoch accessors. Writes are
 * serialized so concurrent final results increment the persisted revision
 * monotonically; authority and optional generation checks run immediately
 * before the write.
 */
export function createWorldSnapshotPublisher({
  isActiveGM = () => false,
  getPublisherId = () => null,
  getAuthorityEpoch = () => null,
  readSnapshot = () => null,
  writeSnapshot = async () => undefined
} = {}) {
  const active = () => safeCall(isActiveGM, false) === true;
  const publisherId = () => safeCall(getPublisherId, null);
  const authorityEpoch = () => safeCall(getAuthorityEpoch, null);
  const read = () => safeCall(readSnapshot, null);

  let tail = Promise.resolve();
  return {
    isActiveGM: active,
    getPublisherId: publisherId,
    getAuthorityEpoch: authorityEpoch,
    readSnapshot: read,
    publish(descriptor = {}) {
      const run = async () => {
        if (!active()) return null;
        if (typeof descriptor.verify === "function" && descriptor.verify() !== true) return null;
        const current = read();
        const revision = Number.isInteger(current?.revision)
          ? current.revision + 1
          : 1;
        const palette = plainPalette(descriptor.palette);
        const snapshot = {
          version: SCENE_SNAPSHOT_VERSION,
          revision,
          sceneId: descriptor.sceneId ?? null,
          sourceKey: hashSourceKey(descriptor.sourceKey),
          publisherId: publisherId(),
          authorityEpoch: authorityEpoch(),
          status: palette && descriptor.status !== "fallback" ? "ready" : "fallback",
          palette
        };
        if (current && current.sourceKey === snapshot.sourceKey
            && current.status === snapshot.status
            && JSON.stringify(current.palette ?? null) === JSON.stringify(snapshot.palette ?? null)) {
          return current;
        }
        await writeSnapshot(snapshot);
        return snapshot;
      };
      const result = tail.then(run, run);
      tail = result.then(() => undefined, () => undefined);
      return result;
    }
  };
}

function snapshotPalette(snapshot) {
  if (!snapshot?.palette) return null;
  return {
    ...JSON.parse(JSON.stringify(snapshot.palette)),
    source: {
      sceneId: snapshot.sceneId ?? null,
      sourceKey: snapshot.sourceKey ?? null
    }
  };
}

function normalizePixels(value) {
  if (!value) return null;
  if (ArrayBuffer.isView(value)) {
    return { pixels: value, width: 64, height: 64 };
  }
  if (typeof value === "object") {
    const pixels = value.pixels ?? value.data;
    if (ArrayBuffer.isView(pixels)) {
      return {
        pixels,
        width: Number.isFinite(value.width) ? value.width : 64,
        height: Number.isFinite(value.height) ? value.height : 64
      };
    }
  }
  return null;
}

function syntheticColorPixels(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return null;
  const pixels = new Uint8ClampedArray(4 * 4 * 4);
  for (let i = 0; i < 16; i += 1) {
    pixels[i * 4] = rgb.r;
    pixels[i * 4 + 1] = rgb.g;
    pixels[i * 4 + 2] = rgb.b;
    pixels[i * 4 + 3] = 255;
  }
  return { pixels, width: 4, height: 4 };
}

function timeoutPromise(scheduler, ms, onTimeout) {
  let handle;
  const promise = new Promise((resolve, reject) => {
    handle = scheduler.setTimeout(() => {
      try {
        onTimeout?.();
      } finally {
        const error = new Error(`scene palette timed out after ${ms}ms`);
        error.code = "palette-timeout";
        reject(error);
      }
    }, ms);
  });
  return {
    promise,
    clear: () => {
      if (typeof scheduler.clearTimeout === "function") scheduler.clearTimeout(handle);
    }
  };
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

function idleState() {
  return {
    status: "idle",
    generation: 0,
    sourceKey: null,
    palette: null,
    diagnostics: []
  };
}

function sourceFor(reader, kind) {
  if (!reader) return null;
  let raw;
  if (typeof reader === "function") raw = reader(kind);
  else if (typeof reader.read === "function") raw = reader.read(kind);
  else if (kind === VIEWER_STREAM) {
    raw = typeof reader.readViewer === "function" ? reader.readViewer() : reader.viewer;
  } else {
    raw = typeof reader.readWorld === "function" ? reader.readWorld() : reader.world;
  }
  return normalizeSource(raw);
}

function withSource(palette, source, sourceKey) {
  if (!palette) return null;
  const copy = JSON.parse(JSON.stringify(palette));
  copy.source = {
    sceneId: source?.sceneId ?? null,
    sourceKey: sourceKey ?? null
  };
  return copy;
}

function analyzeWith(analyze, pixels, width, height, source, sourceKey) {
  const result = analyze
    ? analyze(pixels, { width, height, source, sourceKey })
    : extractPalette(pixels, { width, height, source, sourceKey });
  if (result == null) return { palette: null, diagnostics: [] };
  if (Object.prototype.hasOwnProperty.call(result, "palette")) {
    return {
      palette: result.palette ? withSource(result.palette, source, sourceKey) : null,
      diagnostics: result.diagnostics ?? []
    };
  }
  return { palette: withSource(result, source, sourceKey), diagnostics: [] };
}

/**
 * Creates the viewer/world extraction service.
 *
 * @param {{
 *   sourceReader: Object|Function,
 *   loader: Function,
 *   scheduler?: {setTimeout:Function,clearTimeout:Function},
 *   snapshotPublisher?: Object|null,
 *   analyze?: Function|null,
 *   timeoutMs?: number,
 *   cacheMax?: number,
 *   extractionVersion?: number
 * }} options
 */
export function createSceneService({
  sourceReader,
  loader,
  scheduler = defaultScheduler,
  snapshotPublisher = null,
  analyze = null,
  timeoutMs = DEFAULT_SCENE_TIMEOUT,
  cacheMax = 8,
  extractionVersion = EXTRACTION_VERSION
} = {}) {
  if (!sourceReader) throw new TypeError("createSceneService requires a sourceReader");
  if (typeof loader !== "function") throw new TypeError("createSceneService requires a loader");
  if (!scheduler || typeof scheduler.setTimeout !== "function") {
    throw new TypeError("createSceneService requires a scheduler with setTimeout/clearTimeout");
  }

  const completed = createLruCache(cacheMax);
  const failed = createLruCache(cacheMax);
  const jobs = new Map();
  let disposed = false;

  const streams = {
    [VIEWER_STREAM]: { name: VIEWER_STREAM, generation: 0, state: idleState(), job: null, pendingKey: null },
    [WORLD_STREAM]: { name: WORLD_STREAM, generation: 0, state: idleState(), job: null, pendingKey: null }
  };

  const publisher = snapshotPublisher;
  const publisherActive = () => (publisher ? safeCall(publisher.isActiveGM, false) === true : false);
  const publisherId = () => (publisher ? safeCall(publisher.getPublisherId, null) : null);
  const publisherEpoch = () => (publisher ? safeCall(publisher.getAuthorityEpoch, null) : null);
  const readSnapshot = () => (publisher ? safeCall(publisher.readSnapshot, null) : null);

  function ensureActive() {
    if (disposed) throw new Error("scene palette service is disposed");
  }

  function setState(stream, state) {
    stream.state = state;
    return cloneState(state);
  }

  function leaveJob(stream) {
    const job = stream.job;
    stream.job = null;
    if (!job) return;
    job.consumers.delete(stream.name);
    if (job.consumers.size === 0 && !job.settled) {
      job.stale = true;
      safeCall(() => job.controller?.abort());
    }
  }

  function current(stream, generation, key) {
    return !disposed
      && stream.generation === generation
      && stream.pendingKey === key;
  }

  function followerWorldState(generation) {
    const snapshot = readSnapshot();
    if (snapshot) {
      const palette = snapshotPalette(snapshot);
      return setState(streams[WORLD_STREAM], {
        status: snapshot.status === "fallback" || !palette ? "fallback" : "ready",
        generation,
        sourceKey: snapshot.sourceKey ?? null,
        palette,
        diagnostics: [diagnostic(
          "live-fallback", "/world", "no active GM; using the last published scene snapshot"
        )]
      });
    }
    return setState(streams[WORLD_STREAM], {
      status: "fallback",
      generation,
      sourceKey: null,
      palette: null,
      diagnostics: [diagnostic(
        "live-fallback", "/world", "no active GM and no published scene snapshot"
      )]
    });
  }

  async function runExtraction(source, sourceKey, job) {
    const diagnostics = [];
    let imageFailure = null;

    if (source.src) {
      const timeout = timeoutPromise(scheduler, timeoutMs, () => {
        safeCall(() => job.controller?.abort());
        job.timedOut = true;
      });
      try {
        const loaded = await Promise.race([
          Promise.resolve().then(() => loader(source, {
            signal: job.controller?.signal ?? null,
            sourceKey
          })),
          timeout.promise
        ]);
        const pixels = normalizePixels(loaded);
        if (pixels) {
          const analyzed = analyzeWith(analyze, pixels.pixels, pixels.width, pixels.height, source, sourceKey);
          diagnostics.push(...analyzed.diagnostics);
          if (analyzed.palette) {
            timeout.clear();
            return { palette: analyzed.palette, diagnostics };
          }
          imageFailure = true;
        } else {
          imageFailure = true;
        }
      } catch (error) {
        imageFailure = true;
        diagnostics.push(diagnostic(
          "missing-asset", "/palette", error?.code === "palette-timeout"
            ? "scene image extraction timed out"
            : "scene image could not be read",
          { reason: error?.message ?? String(error) }
        ));
      } finally {
        timeout.clear();
      }
    }

    if (source.color) {
      const synthetic = syntheticColorPixels(source.color);
      if (synthetic) {
        const analyzed = analyzeWith(analyze, synthetic.pixels, synthetic.width, synthetic.height, source, sourceKey);
        diagnostics.push(...analyzed.diagnostics);
        if (analyzed.palette) {
          if (imageFailure) {
            diagnostics.push(diagnostic(
              "missing-asset", "/palette", "scene image unavailable; using the configured scene colour"
            ));
          }
          return { palette: analyzed.palette, diagnostics };
        }
      }
    }

    diagnostics.push(diagnostic(
      "invalid-input", "/palette", "scene has no usable image or colour"
    ));
    return { palette: null, diagnostics };
  }

  function commit(stream, generation, sourceKey, result, context = {}) {
    if (!current(stream, generation, sourceKey)) return null;
    const status = result.palette ? "ready" : "fallback";
    return setState(stream, {
      status,
      generation,
      sourceKey,
      palette: result.palette,
      diagnostics: result.diagnostics ?? []
    });
  }

  function authoritativeWorldState(generation, diagnostics) {
    const snapshot = readSnapshot();
    if (snapshot) {
      const palette = snapshotPalette(snapshot);
      return setState(streams[WORLD_STREAM], {
        status: snapshot.status === "fallback" || !palette ? "fallback" : "ready",
        generation,
        sourceKey: snapshot.sourceKey ?? null,
        palette,
        diagnostics
      });
    }
    return setState(streams[WORLD_STREAM], {
      status: "fallback",
      generation,
      sourceKey: null,
      palette: null,
      diagnostics
    });
  }

  async function commitWorld(generation, sourceKey, source, result, captured) {
    if (!current(streams[WORLD_STREAM], generation, sourceKey)) return null;
    if (!publisher) {
      return setState(streams[WORLD_STREAM], {
        status: "fallback",
        generation,
        sourceKey,
        palette: null,
        diagnostics: [
          ...(result.diagnostics ?? []),
          diagnostic("live-fallback", "/world", "no world snapshot publisher configured")
        ]
      });
    }

    const verify = () => {
      if (!current(streams[WORLD_STREAM], generation, sourceKey)) return false;
      if (!publisherActive()) return false;
      if (publisherId() !== captured.publisherId) return false;
      if (publisherEpoch() !== captured.epoch) return false;
      const latestSource = sourceFor(sourceReader, WORLD_STREAM);
      const latestKey = latestSource
        ? buildSourceKey(latestSource, extractionVersion)
        : buildSourceKey(null, extractionVersion);
      return latestKey === sourceKey;
    };

    let snapshot = null;
    try {
      snapshot = await publisher.publish({
        sceneId: source?.sceneId ?? null,
        sourceKey,
        status: result.palette ? "ready" : "fallback",
        palette: result.palette,
        verify
      });
    } catch (error) {
      if (!current(streams[WORLD_STREAM], generation, sourceKey)) return null;
      // A failed write must not make the unpublished extraction the effective
      // shared colour. Keep the last durable snapshot authoritative.
      return authoritativeWorldState(generation, [
        ...(result.diagnostics ?? []),
        diagnostic("invalid-input", "/world", "world snapshot write failed", {
          reason: error?.message ?? String(error)
        }),
        diagnostic("live-fallback", "/world", "shared colour remains from the last published snapshot")
      ]);
    }

    if (!current(streams[WORLD_STREAM], generation, sourceKey)) return null;
    if (snapshot) {
      return setState(streams[WORLD_STREAM], {
        status: snapshot.status === "ready" && snapshot.palette ? "ready" : "fallback",
        generation,
        sourceKey,
        palette: result.palette,
        diagnostics: result.diagnostics ?? []
      });
    }

    // Authority/epoch/source changed while loading. Do not publish or claim
    // success; the durable snapshot stays authoritative and a follow-up refresh
    // will adopt it.
    return authoritativeWorldState(generation, [
      ...(result.diagnostics ?? []),
      diagnostic("live-fallback", "/world", "world publisher authority changed; result not published")
    ]);
  }

  async function refresh(streamName, { force = false } = {}) {
    ensureActive();
    const stream = streams[streamName];
    const generation = stream.generation + 1;
    stream.generation = generation;

    // Followers never read or derive the scene: the durable snapshot is the
    // only world source, even when the local client cannot read the asset.
    if (streamName === WORLD_STREAM && !publisherActive()) {
      leaveJob(stream);
      return followerWorldState(generation);
    }

    let source = null;
    try {
      source = sourceFor(sourceReader, streamName);
    } catch {
      source = null;
    }

    if (!source) {
      leaveJob(stream);
      const key = buildSourceKey(null, extractionVersion);
      stream.pendingKey = key;
      if (streamName === WORLD_STREAM && publisherActive()) {
        const captured = {
          publisherId: publisherId(),
          epoch: publisherEpoch()
        };
        return commitWorld(generation, key, null, {
          palette: null,
          diagnostics: [diagnostic("invalid-input", "/scene", "no active scene source")]
        }, captured);
      }
      return setState(stream, {
        status: "fallback",
        generation,
        sourceKey: null,
        palette: null,
        diagnostics: [diagnostic("invalid-input", "/scene", "no active scene source")]
      });
    }

    const sourceKey = buildSourceKey(source, extractionVersion);
    stream.pendingKey = sourceKey;

    // A repeated refresh for the same in-flight source joins the existing job.
    // A source change (or explicit force) marks the previous job stale and
    // cancels it when no other stream still consumes it.
    const existingJob = stream.job;
    if (force || !existingJob || existingJob.stale || existingJob.key !== sourceKey) {
      leaveJob(stream);
    }

    const captured = {
      publisherId: publisherId(),
      epoch: publisherEpoch()
    };
    const cacheHit = (!force && completed.has(sourceKey))
      ? { palette: completed.get(sourceKey), diagnostics: [] }
      : (!force && failed.has(sourceKey) ? failed.get(sourceKey) : null);
    if (cacheHit) {
      if (streamName === WORLD_STREAM) {
        return commitWorld(generation, sourceKey, source, cacheHit, captured);
      }
      return commit(stream, generation, sourceKey, cacheHit);
    }

    const previousPalette = stream.state.palette;
    setState(stream, {
      status: "loading",
      generation,
      sourceKey,
      palette: previousPalette,
      diagnostics: []
    });

    let job = jobs.get(sourceKey);
    if (!job || job.stale) {
      job = {
        key: sourceKey,
        controller: typeof AbortController === "function" ? new AbortController() : null,
        consumers: new Set(),
        stale: false,
        settled: false,
        timedOut: false
      };
      jobs.set(sourceKey, job);
      job.promise = runExtraction(source, sourceKey, job)
        .then(result => {
          job.settled = true;
          if (jobs.get(sourceKey) === job) jobs.delete(sourceKey);
          if (disposed || job.stale) return result;
          if (result.palette) {
            completed.set(sourceKey, result.palette);
            failed.delete(sourceKey);
          } else {
            failed.set(sourceKey, result);
          }
          return result;
        }, error => {
          job.settled = true;
          if (jobs.get(sourceKey) === job) jobs.delete(sourceKey);
          const result = {
            palette: null,
            diagnostics: [diagnostic("invalid-input", "/palette", "scene extraction failed", {
              reason: error?.message ?? String(error)
            })]
          };
          if (!disposed && !job.stale) failed.set(sourceKey, result);
          return result;
        });
    }
    job.consumers.add(stream.name);
    stream.job = job;

    const result = await job.promise;
    if (!current(stream, generation, sourceKey)) {
      // A duplicate refresh joined this same in-flight job under a newer generation.
      // Let that newer consumer commit before returning the shared final state.
      if (stream.pendingKey === sourceKey && stream.generation > generation) {
        for (let turn = 0; turn < 10 && stream.state.status === "loading"; turn += 1) {
          await Promise.resolve();
        }
      }
      return cloneState(stream.state);
    }

    if (streamName === WORLD_STREAM) {
      return commitWorld(generation, sourceKey, source, result, captured);
    }
    return commit(stream, generation, sourceKey, result);
  }

  return {
    get disposed() { return disposed; },
    getViewerState() { return cloneState(streams[VIEWER_STREAM].state); },
    getWorldState() { return cloneState(streams[WORLD_STREAM].state); },
    getState(streamName) {
      if (streamName !== VIEWER_STREAM && streamName !== WORLD_STREAM) return null;
      return cloneState(streams[streamName].state);
    },
    refreshViewer(options) { return refresh(VIEWER_STREAM, options); },
    refreshWorld(options) { return refresh(WORLD_STREAM, options); },
    refresh(options = {}) {
      const { viewer = true, world = true, ...rest } = options;
      const work = [];
      if (viewer) work.push(refresh(VIEWER_STREAM, rest));
      if (world) work.push(refresh(WORLD_STREAM, rest));
      return Promise.all(work);
    },
    readWorldSnapshot() {
      const snapshot = readSnapshot();
      return snapshot ? JSON.parse(JSON.stringify(snapshot)) : null;
    },
    clearCache() {
      completed.clear();
      failed.clear();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      streams[VIEWER_STREAM].generation += 1;
      streams[WORLD_STREAM].generation += 1;
      for (const stream of Object.values(streams)) {
        const job = stream.job;
        stream.job = null;
        stream.pendingKey = null;
        if (job) {
          job.stale = true;
          safeCall(() => job.controller?.abort());
        }
      }
      jobs.clear();
      completed.clear();
      failed.clear();
    }
  };
}
