/**
 * Bounded image-asset service for the appearance API.
 *
 * Validates AssetRef through the shared schema, routes relative paths through an
 * injected `getRoute`, and owns a status cache keyed by resolved URL. Images are
 * loaded through an injected factory, four at a time, with an injected timeout.
 * Nothing here stores blobs or base64; failures are cached until an explicit
 * refresh or a different URL is requested.
 */
import { validateAssetRef } from "./schema.mjs";

export const ASSET_CONCURRENCY = 4;
export const ASSET_TIMEOUT = 8000;
export const ASSET_COMPLETED_LIMIT = 64;

const defaultScheduler = Object.freeze({
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: handle => globalThis.clearTimeout(handle)
});

const FORBIDDEN_RESOLVED_SCHEME = /^(?:data|blob|file|javascript):/i;

function unknownStatus() {
  return { status: "unknown", width: null, height: null, revision: 0 };
}

function failedStatus(revision = 0) {
  return { status: "failed", width: null, height: null, revision };
}

function decodedDimension(value) {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : null;
}

/**
 * @param {{
 *   getRoute?: Function,
 *   createImage?: Function,
 *   scheduler?: {setTimeout:Function,clearTimeout:Function},
 *   timeoutMs?: number,
 *   concurrency?: number,
 *   maxCompleted?: number,
 *   onInvalidate?: Function|null
 * }} options
 */
export function createAssetService({
  getRoute = value => value,
  createImage = () => new globalThis.Image(),
  scheduler = defaultScheduler,
  timeoutMs = ASSET_TIMEOUT,
  concurrency = ASSET_CONCURRENCY,
  maxCompleted = ASSET_COMPLETED_LIMIT,
  onInvalidate = null
} = {}) {
  if (!scheduler || typeof scheduler.setTimeout !== "function") {
    throw new TypeError("asset service requires a scheduler with setTimeout/clearTimeout");
  }

  const statuses = new Map();
  const revisions = new Map();
  const terminal = new Map();
  const jobs = new Map();
  const queue = [];
  let active = 0;
  let disposed = false;
  let serviceRevision = 0;

  const limit = Math.max(1, Math.trunc(maxCompleted));
  const parallel = Math.max(1, Math.trunc(concurrency));

  function revisionFor(key) {
    return revisions.get(key) ?? 0;
  }

  function setStatus(key, status, width = null, height = null) {
    if (disposed && status === "loading") return null;
    serviceRevision += 1;
    revisions.set(key, serviceRevision);
    const snapshot = { status, width, height, revision: serviceRevision };
    statuses.set(key, snapshot);
    pruneStatuses();
    // Only successful completions consume the bounded completed LRU. Failures
    // stay cached until an explicit refresh or a different URL is requested.
    if (status === "ready") remember(key, snapshot);
    return snapshot;
  }

  function pruneStatuses() {
    while (statuses.size > limit * 2) {
      let removed = false;
      for (const key of statuses.keys()) {
        if (jobs.get(key)?.started) continue;
        statuses.delete(key);
        revisions.delete(key);
        terminal.delete(key);
        removed = true;
        break;
      }
      if (!removed) break;
    }
  }

  function remember(key, snapshot) {
    terminal.delete(key);
    terminal.set(key, snapshot);
    while (terminal.size > limit) {
      const oldest = terminal.keys().next().value;
      const oldSnapshot = terminal.get(oldest);
      terminal.delete(oldest);
      if (statuses.get(oldest) === oldSnapshot) statuses.delete(oldest);
    }
  }

  function invalidate(key, snapshot, detail = null) {
    if (typeof onInvalidate !== "function") return;
    try {
      onInvalidate({
        type: "asset",
        src: key,
        status: snapshot,
        ...(detail ? { error: detail } : {})
      });
    } catch {
      // Listener failures are isolated from the load pipeline.
    }
  }

  function checkRef(ref) {
    const value = typeof ref === "string" ? { src: ref } : ref;
    return validateAssetRef(value);
  }

  function routeSrc(src) {
    let routed;
    if (/^https:/i.test(src)) routed = src;
    else {
      try {
        routed = getRoute(src);
      } catch {
        return null;
      }
    }
    if (typeof routed !== "string" || !routed.trim()) return null;
    const text = routed.trim();
    if (FORBIDDEN_RESOLVED_SCHEME.test(text)) return null;
    return text;
  }

  function keyFor(ref) {
    if (typeof ref === "string" && ref.startsWith("/")) {
      // Already-routed status lookup; never accepted as an AssetRef setting.
      return FORBIDDEN_RESOLVED_SCHEME.test(ref) ? null : ref;
    }
    const checked = checkRef(ref);
    if (!checked.ok) return null;
    return routeSrc(checked.value.src);
  }

  function pump() {
    while (!disposed && active < parallel && queue.length) {
      const start = queue.shift();
      active += 1;
      start();
    }
  }

  function cleanupJob(job) {
    if (job.timer != null) {
      if (typeof scheduler.clearTimeout === "function") scheduler.clearTimeout(job.timer);
      job.timer = null;
    }
    if (job.image) {
      try {
        job.image.onload = null;
        job.image.onerror = null;
      } catch {
        // A frozen test image is allowed; clearing is best-effort.
      }
    }
  }

  function settle(job, snapshot) {
    if (job.settled) return;
    job.settled = true;
    cleanupJob(job);
    if (jobs.get(job.key) === job) jobs.delete(job.key);
    if (active > 0) active -= 1;
    job.resolve(snapshot);
    pump();
  }

  function fail(job, error) {
    if (job.settled) return;
    if (disposed) {
      settle(job, failedStatus(revisionFor(job.key)));
      return;
    }
    const snapshot = setStatus(job.key, "failed");
    invalidate(job.key, snapshot, {
      code: error?.code ?? "asset-load-failed",
      message: error?.message ?? String(error)
    });
    settle(job, snapshot);
  }

  function succeed(job, image) {
    const width = decodedDimension(image?.naturalWidth ?? image?.width);
    const height = decodedDimension(image?.naturalHeight ?? image?.height);
    if (width == null || height == null) {
      fail(job, new Error("image loaded without dimensions"));
      return;
    }
    const snapshot = setStatus(job.key, "ready", width, height);
    invalidate(job.key, snapshot);
    settle(job, snapshot);
  }

  function start(job) {
    if (disposed) {
      settle(job, failedStatus(revisionFor(job.key)));
      return;
    }
    job.started = true;
    setStatus(job.key, "loading");
    let image;
    try {
      image = createImage();
    } catch (error) {
      fail(job, error);
      return;
    }
    job.image = image;
    job.timer = scheduler.setTimeout(() => {
      fail(job, Object.assign(new Error("asset load timed out"), { code: "asset-timeout" }));
    }, timeoutMs);

    image.onload = () => succeed(job, image);
    image.onerror = () => fail(job, new Error("asset failed to load"));
    try {
      if ("crossOrigin" in image || image.crossOrigin !== undefined) image.crossOrigin = "anonymous";
      if ("decoding" in image || image.decoding !== undefined) image.decoding = "async";
      image.src = job.url;
    } catch (error) {
      fail(job, error);
    }
  }

  function load(ref, { force = false } = {}) {
    if (disposed) return Promise.resolve(failedStatus(0));
    const checked = checkRef(ref);
    if (!checked.ok) {
      const snapshot = failedStatus(0);
      invalidate(String(ref), snapshot, checked.error);
      return Promise.resolve(snapshot);
    }
    const url = routeSrc(checked.value.src);
    if (!url) {
      const snapshot = failedStatus(0);
      invalidate(checked.value.src, snapshot, {
        code: "asset-route-failed",
        message: "asset URL could not be resolved"
      });
      return Promise.resolve(snapshot);
    }

    const existing = statuses.get(url);
    if (!force && existing && (existing.status === "ready" || existing.status === "failed")) {
      return Promise.resolve(existing);
    }
    if (jobs.has(url)) return jobs.get(url).promise;
    if (existing && existing.status === "loading") {
      // A loading status without a job means a previous disposal; start clean.
    }

    const job = { key: url, url, image: null, timer: null, settled: false, resolve: null };
    const promise = new Promise(resolve => { job.resolve = resolve; });
    job.promise = promise;
    jobs.set(url, job);
    setStatus(url, "loading");
    queue.push(() => start(job));
    pump();
    return promise;
  }

  return {
    get disposed() { return disposed; },
    get revision() { return serviceRevision; },
    validate(ref) { return checkRef(ref); },
    resolveUrl(ref) { return keyFor(ref); },
    get(ref) {
      const url = keyFor(ref);
      if (!url) return null;
      const snapshot = statuses.get(url);
      return snapshot ? { ...snapshot } : null;
    },
    getStatus(ref) {
      const url = keyFor(ref);
      if (!url) return unknownStatus();
      return statuses.get(url) ? { ...statuses.get(url) } : unknownStatus();
    },
    status: statuses,
    load,
    refresh(ref) { return load(ref, { force: true }); },
    preload(refs = []) {
      return Promise.all((Array.isArray(refs) ? refs : []).map(ref => load(ref)));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const job of jobs.values()) {
        cleanupJob(job);
        if (!job.settled) {
          job.settled = true;
          job.resolve(failedStatus(revisionFor(job.key)));
        }
      }
      jobs.clear();
      queue.length = 0;
      active = 0;
      statuses.clear();
      revisions.clear();
      terminal.clear();
    }
  };
}
