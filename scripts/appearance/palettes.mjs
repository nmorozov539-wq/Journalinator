/**
 * Pure scene-palette extraction for appearance v1.
 *
 * The analyzer is deterministic and offline: pixels in, palette out. It reuses
 * the shared OKLab/OKLCH math from color.mjs and keeps the legacy 64×64 / six
 * cluster / eight iteration profile, but returns the new palette contract with
 * stable swatch IDs and suggested canvas/surface/accent roles.
 *
 * No DOM, canvas, Foundry globals or image loading participates here. The
 * asynchronous scene service owns decoding and caching.
 */
import { EXTRACTION_VERSION, PALETTE_VERSION, diagnostic } from "./types.mjs";
import { normalizeHex } from "./schema.mjs";
import {
  clamp, fromLch, gamutMap, labToHex, rgbToOklab, toLch
} from "./color.mjs";

export const PALETTE_PROFILE = Object.freeze({
  sampleSize: 64,
  clusters: 6,
  iterations: 8,
  mergeDistance: 0.025,
  alphaThreshold: 128,
  minSamples: 4,
  lightThreshold: 0.64,
  minAccentWeight: 0.015,
  minAccentChroma: 0.03,
  darkBg: Object.freeze([0.10, 0.24]),
  lightBg: Object.freeze([0.80, 0.93]),
  accentContrast: 3
});

export const PALETTE_ROLES = Object.freeze(["canvas", "surface", "accent"]);

const distance = (a, b) => Math.hypot(a.L - b.L, a.a - b.a, a.b - b.b);
const hueDistance = (a, b) => {
  const d = Math.abs(((a % 360) + 360) % 360 - ((b % 360) + 360) % 360);
  return Math.min(d, 360 - d);
};

function channelToLinear(value) {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function labLuminance(lab) {
  // labToHex clamps into sRGB; reuse the exact value the role will store.
  const hex = labToHex(lab);
  const rgb = normalizeHex(hex);
  if (!rgb) return 0;
  return 0.2126 * channelToLinear(parseInt(rgb.slice(1, 3), 16))
    + 0.7152 * channelToLinear(parseInt(rgb.slice(3, 5), 16))
    + 0.0722 * channelToLinear(parseInt(rgb.slice(5, 7), 16));
}

function labContrast(a, b) {
  const la = labLuminance(a), lb = labLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Mirrors the legacy scene-palette lightness walk (24 bounded steps). */
function ensureLabContrast(foreground, background, target, direction) {
  let color = { ...foreground };
  for (let step = 0; step < 24 && labContrast(color, background) < target; step += 1) {
    color = { ...color, L: clamp(color.L + direction * 0.02, 0.02, 0.98) };
  }
  return color;
}

function bytesOf(pixels) {
  if (pixels == null) return null;
  if (ArrayBuffer.isView(pixels)) return pixels;
  if (Array.isArray(pixels)) return pixels;
  if (typeof pixels === "object" && ArrayBuffer.isView(pixels.data)) return pixels.data;
  if (typeof pixels === "object" && Array.isArray(pixels.data)) return pixels.data;
  return null;
}

function clusterSamples(samples, k) {
  // Seed from the most populated coarse buckets, exactly like the legacy
  // analyzer: deterministic, robust against one-pixel outliers.
  const buckets = new Map();
  for (const point of samples) {
    const lch = toLch(point);
    const key = `${Math.round(lch.L * 12)}|${Math.round(lch.C * 30)}|${lch.C < 0.012 ? 0 : Math.round(lch.h / 30) % 12}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { L: 0, a: 0, b: 0, n: 0 };
      buckets.set(key, bucket);
    }
    bucket.L += point.L;
    bucket.a += point.a;
    bucket.b += point.b;
    bucket.n += 1;
  }

  const seeds = [];
  for (const bucket of [...buckets.values()].sort((x, y) => y.n - x.n)) {
    const center = { L: bucket.L / bucket.n, a: bucket.a / bucket.n, b: bucket.b / bucket.n };
    if (seeds.every(seed => distance(seed, center) > 0.05)) seeds.push(center);
    if (seeds.length === k) break;
  }
  while (seeds.length < k) {
    let farthest = null, farthestDistance = 0;
    for (const point of samples) {
      const nearest = Math.min(...seeds.map(seed => distance(seed, point)));
      if (nearest > farthestDistance) {
        farthestDistance = nearest;
        farthest = point;
      }
    }
    if (!farthest || farthestDistance < 0.01) break;
    seeds.push({ L: farthest.L, a: farthest.a, b: farthest.b });
  }

  let centers = seeds;
  for (let iteration = 0; iteration < PALETTE_PROFILE.iterations; iteration += 1) {
    const sums = centers.map(() => ({ L: 0, a: 0, b: 0, n: 0 }));
    for (const point of samples) {
      let index = 0, best = Infinity;
      for (let i = 0; i < centers.length; i += 1) {
        const d = distance(point, centers[i]);
        if (d < best) {
          best = d;
          index = i;
        }
      }
      const sum = sums[index];
      sum.L += point.L;
      sum.a += point.a;
      sum.b += point.b;
      sum.n += 1;
    }
    centers = centers.map((center, i) => sums[i].n
      ? { L: sums[i].L / sums[i].n, a: sums[i].a / sums[i].n, b: sums[i].b / sums[i].n }
      : center);
  }

  const counts = centers.map(() => 0);
  for (const point of samples) {
    let index = 0, best = Infinity;
    for (let i = 0; i < centers.length; i += 1) {
      const d = distance(point, centers[i]);
      if (d < best) {
        best = d;
        index = i;
      }
    }
    counts[index] += 1;
  }

  return centers
    .map((center, i) => ({
      ...center,
      weight: counts[i] / samples.length,
      ...toLch(center)
    }))
    .filter(cluster => cluster.weight > 0);
}

function weightedCentroid(a, b) {
  const weight = a.weight + b.weight;
  if (weight === 0) return { ...a, weight: 0 };
  return {
    L: (a.L * a.weight + b.L * b.weight) / weight,
    a: (a.a * a.weight + b.a * b.weight) / weight,
    b: (a.b * a.weight + b.b * b.weight) / weight,
    weight
  };
}

const hexOf = cluster => labToHex({ L: cluster.L, a: cluster.a, b: cluster.b });

/** Weight descending, then lower hex first for a deterministic tie break. */
function sortClusters(clusters) {
  return [...clusters].sort((a, b) => {
    if (b.weight !== a.weight) return b.weight - a.weight;
    const ha = hexOf(a), hb = hexOf(b);
    if (ha < hb) return -1;
    if (ha > hb) return 1;
    return 0;
  });
}

function mergeClusters(clusters) {
  let current = clusters.map(cluster => ({ ...cluster }));
  let changed = true;
  while (changed) {
    changed = false;
    const merged = [];
    const consumed = new Set();
    for (let i = 0; i < current.length; i += 1) {
      if (consumed.has(i)) continue;
      let base = { ...current[i] };
      for (let j = i + 1; j < current.length; j += 1) {
        if (consumed.has(j)) continue;
        if (distance(base, current[j]) < PALETTE_PROFILE.mergeDistance) {
          base = weightedCentroid(base, current[j]);
          consumed.add(j);
          changed = true;
        }
      }
      merged.push(base);
    }
    current = merged;
  }
  return current;
}

/**
 * Suggested roles reuse the legacy muted-surface/accent derivation. Canvas is
 * the quiet background, never simply s0/dominant.
 */
function deriveRoles(clusters) {
  if (!clusters.length) return null;
  const meanL = clusters.reduce((sum, cluster) => sum + cluster.L * cluster.weight, 0);
  const dominant = sortClusters(clusters)[0];
  const mode = dominant.L >= 0.60 && meanL >= PALETTE_PROFILE.lightThreshold ? "light" : "dark";
  const dark = mode === "dark";

  const vivid = [...clusters]
    .filter(cluster => cluster.C > 0.02)
    .sort((a, b) => (b.C * b.weight) - (a.C * a.weight));
  const hueSource = dominant.C > 0.012 ? dominant : (vivid[0] ?? dominant);
  const baseHue = hueSource.h;

  const bgL = dark
    ? clamp(0.12 + dominant.L * 0.22, ...PALETTE_PROFILE.darkBg)
    : clamp(0.91 - (1 - dominant.L) * 0.08, ...PALETTE_PROFILE.lightBg);
  const canvasLab = fromLch(
    bgL,
    Math.min(dark ? 0.035 : 0.02, dominant.C * 0.3 + 0.006),
    baseHue
  );
  const surfaceLab = fromLch(
    clamp(bgL + (dark ? 0.055 : 0.04), 0.05, 0.98),
    toLch(canvasLab).C * 0.9,
    baseHue
  );

  const candidates = clusters
    .filter(cluster => cluster.C >= PALETTE_PROFILE.minAccentChroma
      && cluster.weight >= PALETTE_PROFILE.minAccentWeight)
    .filter(cluster => distance(cluster, dominant) > 0.08 || cluster.C > 0.08)
    .map(cluster => ({
      ...cluster,
      score: cluster.C * Math.sqrt(cluster.weight) * (1 + hueDistance(cluster.h, baseHue) / 360)
    }))
    .sort((a, b) => b.score - a.score);

  const accentPick = candidates[0] ?? null;
  const accentHue = accentPick?.h ?? (dominant.C > 0.02 ? ((baseHue + 24) % 360) : 265);
  const accentChroma = clamp((accentPick?.C ?? 0.1) * 1.35, 0.08, 0.16);
  const accentL = accentPick?.L ?? (dark ? 0.70 : 0.48);
  let accentLab = fromLch(
    dark ? clamp(accentL, 0.64, 0.80) : clamp(accentL, 0.38, 0.56),
    accentChroma,
    accentHue
  );
  accentLab = ensureLabContrast(
    accentLab,
    surfaceLab,
    PALETTE_PROFILE.accentContrast,
    dark ? 1 : -1
  );

  return {
    canvas: labToHex(gamutMap(canvasLab)),
    surface: labToHex(gamutMap(surfaceLab)),
    accent: labToHex(gamutMap(accentLab))
  };
}

/**
 * Pure analysis of an RGBA pixel buffer. Returns a palette object or null.
 * Transparent pixels (alpha < 128) are ignored, matching the legacy analyzer.
 */
export function analyzePalettePixels(pixels, width = PALETTE_PROFILE.sampleSize, height = PALETTE_PROFILE.sampleSize) {
  const bytes = bytesOf(pixels);
  if (!bytes) return null;
  const limit = Math.min(bytes.length - (bytes.length % 4), Math.max(0, width) * Math.max(0, height) * 4 || bytes.length);
  const samples = [];
  for (let i = 0; i + 3 < limit; i += 4) {
    if (bytes[i + 3] < PALETTE_PROFILE.alphaThreshold) continue;
    samples.push(rgbToOklab(bytes[i], bytes[i + 1], bytes[i + 2]));
  }
  if (samples.length < PALETTE_PROFILE.minSamples) return null;

  let clusters = sortClusters(clusterSamples(samples, PALETTE_PROFILE.clusters));
  clusters = mergeClusters(clusters)
    .filter(cluster => cluster.weight > 0)
    .map(cluster => ({ ...cluster, ...toLch(cluster) }));
  if (!clusters.length) return null;

  const total = clusters.reduce((sum, cluster) => sum + cluster.weight, 0);
  clusters = sortClusters(clusters.map(cluster => ({
    ...cluster,
    weight: total > 0 ? cluster.weight / total : 0
  })));

  const swatches = clusters.map((cluster, index) => ({
    id: `s${index}`,
    color: hexOf(cluster),
    weight: cluster.weight
  }));
  const roles = deriveRoles(clusters);
  if (!roles) return null;

  return {
    version: PALETTE_VERSION,
    swatches,
    roles,
    source: { sceneId: null, sourceKey: null },
    extractionVersion: EXTRACTION_VERSION
  };
}

/**
 * Analyzes pixels and attaches source metadata. Always returns
 * `{palette, diagnostics}`; a transparent/unparseable buffer returns null plus
 * an explicit diagnostic rather than a fabricated palette.
 */
export function extractPalette(pixels, {
  width = PALETTE_PROFILE.sampleSize,
  height = PALETTE_PROFILE.sampleSize,
  source = null,
  sceneId = null,
  sourceKey = null
} = {}) {
  const bytes = bytesOf(pixels);
  if (!bytes) {
    return {
      palette: null,
      diagnostics: [diagnostic("invalid-input", "/palette", "palette pixels are not an RGBA buffer")]
    };
  }
  const palette = analyzePalettePixels(bytes, width, height);
  if (!palette) {
    return {
      palette: null,
      diagnostics: [diagnostic("invalid-input", "/palette", "no opaque pixels to extract a palette from")]
    };
  }
  palette.source = {
    sceneId: sceneId ?? source?.sceneId ?? source?.id ?? null,
    sourceKey: sourceKey ?? source?.sourceKey ?? null
  };
  return { palette, diagnostics: [] };
}

/**
 * Saved palettes are plain data. Copying detaches the saved colors from the
 * live source object: deleting/changing a scene never mutates a saved palette.
 */
export function copyPalette(palette) {
  if (!palette || typeof palette !== "object") return null;
  const swatches = Array.isArray(palette.swatches)
    ? palette.swatches.map(swatch => ({
      id: swatch.id,
      color: normalizeHex(swatch.color) ?? "#000000",
      weight: typeof swatch.weight === "number" ? swatch.weight : 0
    }))
    : [];
  const roles = {};
  for (const role of PALETTE_ROLES) {
    const hex = normalizeHex(palette.roles?.[role]);
    if (hex) roles[role] = hex;
  }
  return {
    version: PALETTE_VERSION,
    swatches,
    roles,
    source: {
      sceneId: palette.source?.sceneId ?? null,
      sourceKey: palette.source?.sourceKey ?? null
    },
    extractionVersion: palette.extractionVersion ?? EXTRACTION_VERSION
  };
}

export const copyPaletteForStorage = copyPalette;

/** Small deterministic LRU with optional in-flight deduplication. */
export function createLruCache(max = 8) {
  const limit = Math.max(1, Math.trunc(max));
  const entries = new Map();
  return {
    get size() { return entries.size; },
    has(key) { return entries.has(key); },
    get(key) {
      if (!entries.has(key)) return undefined;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, value) {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, value);
      while (entries.size > limit) entries.delete(entries.keys().next().value);
      return value;
    },
    delete(key) { return entries.delete(key); },
    clear() { entries.clear(); },
    keys() { return [...entries.keys()]; }
  };
}

/**
 * Completed-palette cache with in-flight dedupe. `load` returns the same
 * promise for concurrent consumers of one source key; rejected jobs are not
 * cached, so an explicit retry can start cleanly.
 */
export function createPaletteCache({ max = 8 } = {}) {
  const completed = createLruCache(max);
  const inFlight = new Map();
  return {
    get size() { return completed.size; },
    get inFlightSize() { return inFlight.size; },
    has(key) { return completed.has(key); },
    get(key) { return completed.get(key); },
    set(key, value) {
      if (value != null) completed.set(key, value);
      return value;
    },
    delete(key) { return completed.delete(key); },
    clear() {
      completed.clear();
      inFlight.clear();
    },
    async load(key, factory, { force = false } = {}) {
      if (!force && completed.has(key)) return completed.get(key);
      if (inFlight.has(key)) return inFlight.get(key);
      const promise = Promise.resolve()
        .then(factory)
        .then(value => {
          if (value != null) completed.set(key, value);
          return value;
        })
        .finally(() => {
          if (inFlight.get(key) === promise) inFlight.delete(key);
        });
      inFlight.set(key, promise);
      return promise;
    }
  };
}

/** Compares two palette role sets for tests or change detection. */
export function paletteRolesEqual(a, b) {
  return PALETTE_ROLES.every(role => a?.roles?.[role] === b?.roles?.[role]);
}

export { EXTRACTION_VERSION, PALETTE_VERSION };
