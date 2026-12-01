/**
 * Detached note measurement. The host returns a measured proposal only; it
 * never writes card geometry or binds live observers.
 */
import { cloneJson } from "../schema.mjs";

export function fnv1a(text) {
  const value = String(text ?? "");
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function htmlHash(html) {
  return fnv1a(html);
}

function estimateTextWidth(text, size = 16) {
  return String(text ?? "").length * size * 0.55;
}

const MAX_MEASURE_LINES = 400;
const MAX_MEASURE_CHARS = 20000;

function textRuns(parsed) {
  const body = String(parsed?.body ?? "").slice(0, MAX_MEASURE_CHARS);
  const runs = [];
  for (const line of body.split(/\n/)) {
    const clean = line.replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|(?:[-*+]|\d{1,9}[.)])\s+)/, "").replace(/[*_~`]/g, "").trim();
    if (!clean) continue;
    runs.push(clean);
    if (runs.length >= MAX_MEASURE_LINES) break;
  }
  return runs;
}

function intrinsicWidth(parsed, measure) {
  let width = 0;
  for (const run of textRuns(parsed)) {
    let measured = null;
    if (typeof measure === "function") {
      const result = measure({ kind: "text", text: run, style: { size: 16, weight: 400 } });
      measured = Number.isFinite(result) ? result : result?.width;
    } else if (typeof measure?.textWidth === "function") {
      const result = measure.textWidth(run, { size: 16, weight: 400 });
      measured = Number.isFinite(result) ? result : result?.width;
    }
    width = Math.max(width, Number.isFinite(measured) ? measured : estimateTextWidth(run));
  }
  return width;
}

function measuredHeight(measure, payload) {
  let result = null;
  if (typeof measure === "function") result = measure({ kind: "height", ...payload });
  else if (typeof measure?.heightAtWidth === "function") result = measure.heightAtWidth(payload);
  else if (typeof measure?.height === "function") result = measure.height(payload);
  const height = Number.isFinite(result) ? result : result?.height;
  return Number.isFinite(height) ? height : null;
}

export function sizingFor(appearance) {
  const sizing = appearance?.renderer?.sizing;
  if (sizing && Array.isArray(sizing.widths) && sizing.widths.length) {
    return {
      widths: [...sizing.widths],
      minHeight: Number.isFinite(sizing.minHeight) ? sizing.minHeight : 120,
      padding: Number.isFinite(sizing.padding) ? sizing.padding : 20
    };
  }
  const rendererId = appearance?.rendererId;
  if (rendererId === "journalinator:document" || rendererId === "journalinator:profile"
      || appearance?.effectiveLayout === "profile") {
    return { widths: [300, 380], minHeight: 190, padding: 20 };
  }
  return { widths: [220, 300, 380], minHeight: 120, padding: 20 };
}

export function measurementCacheKey({
  appearance, parsed, rendererId, measureKey = "", availableWidth = null,
  registryRevision = 0, fontRevision = 0, imageRevision = 0
}) {
  return [
    fnv1a(parsed?.body ?? ""),
    rendererId ?? appearance?.rendererId ?? "",
    measureKey,
    fnv1a(JSON.stringify(appearance?.material ?? {})),
    fnv1a(JSON.stringify(appearance?.effects ?? {})),
    Number.isFinite(availableWidth) ? String(availableWidth) : "full",
    fnv1a(JSON.stringify(sizingFor(appearance))),
    fnv1a(JSON.stringify(parsed?.template ?? null)),
    parsed?.effectiveLayout ?? "",
    fnv1a(JSON.stringify(parsed?.title ?? null)),
    String(registryRevision),
    String(fontRevision),
    String(imageRevision)
  ].join("|");
}

export function measureNote({
  appearance, parsed, html = "", rendererId = null,
  measureKey = "", measure = null, availableWidth = null,
  registryRevision = 0, fontRevision = 0, imageRevision = 0
} = {}) {
  const sizing = sizingFor(appearance);
  const intrinsic = intrinsicWidth(parsed, measure);
  const required = intrinsic + sizing.padding * 2;
  const fitting = Number.isFinite(availableWidth) && availableWidth > 0
    ? sizing.widths.filter(width => width <= availableWidth)
    : sizing.widths;
  const steps = fitting.length
    ? fitting
    : [Math.max(1, Math.floor(availableWidth))];
  const width = steps.find(step => step >= required) ?? steps[steps.length - 1];
  const measured = measuredHeight(measure, {
    html, parsed, width, layout: rendererId === "journalinator:profile" ? "profile" : "plain"
  });
  const height = Math.max(sizing.minHeight, Math.ceil(measured ?? sizing.minHeight));
  const key = measurementCacheKey({
    appearance, parsed, rendererId, measureKey, availableWidth, registryRevision, fontRevision, imageRevision
  });
  return {
    policy: cloneJson(sizing),
    measured: measured != null,
    width,
    height,
    htmlHash: htmlHash(html),
    measureKey,
    rendererId,
    key
  };
}

/** Fixed 128-entry LRU used by the host for measured proposals. */
export function createMeasurementCache(max = 128) {
  const entries = new Map();
  return {
    get(key) {
      if (!entries.has(key)) return null;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, value) {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, value);
      while (entries.size > max) entries.delete(entries.keys().next().value);
      return value;
    },
    clear() { entries.clear(); },
    get size() { return entries.size; }
  };
}
