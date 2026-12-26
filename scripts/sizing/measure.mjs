/**
 * Deterministic automatic card measurement for v2 notes.
 *
 * A note never persists its automatic width or height. This module derives both from the
 * parsed body plus the selected/layout appearance:
 *
 * - presentation decides the steps: only an empty/short Blank may use the compact 220 px step
 *   (then 300/380); a longer untitled Blank and every Document/Profile start at 300 px and cap
 *   at 380 px. The chosen step is the smallest one that contains the longest *unbreakable* run
 *   plus 40 px horizontal padding. Prose is allowed to wrap, so a long paragraph does not force
 *   the widest card, but it does leave the compact step.
 * - height comes from measuring the rendered content at that width; it is never clipped.
 *   Blank keeps the 120 px floor; Document and Profile use a 190 px floor so untouched
 *   title/portrait placeholders start at a readable paper size. Explicit source line breaks
 *   therefore increase height through the normal rendered markup.
 *
 * `measure` is injectable. Tests pass a plain function; production uses the offscreen DOM
 * adapter created by `createDomMeasure()`. A function is called with:
 *
 *   measure({ kind: "text", text, style, skin, layout }) -> width (number)
 *   measure({ kind: "height", html, parsed, width, layout, skin, style }) -> height (number)
 *
 * An object with `textWidth(text, style, context)` / `heightAtWidth({...})` is accepted too.
 * Missing/failed measurement falls back to a deterministic character estimate, which keeps
 * jsdom and pre-font startup usable without producing random sizes.
 */

import { resolveLayout } from "../layouts/registry.mjs";
import { COMPACT_LIMITS } from "../presentation.mjs";
import { resolveSkin, skinToCssVars } from "../skins/registry.mjs";

/** Horizontal paper padding (20 px each side) added to intrinsic content width. */
export const SIZING_PADDING = 40;
export const AUTO_MAX_WIDTH = 380;
/** Compact width is reserved for an empty/short untitled Blank. */
export const AUTO_COMPACT_WIDTH = 220;
/** Document and Profile never start below 300 board pixels. */
export const AUTO_DOCUMENT_MIN_WIDTH = 300;
/** Blank may keep the historical 120 px paper floor. */
export const AUTO_MIN_HEIGHT = 120;
/** Document and Profile reserve room for untouched title/portrait placeholders. */
export const AUTO_MIN_HEIGHT_DOCUMENT = 190;
export const AUTO_MIN_HEIGHT_PROFILE = 190;
/** An image (or table/code block) keeps at least the 300 px Plain step. */
export const WIDE_CONTENT_MIN_INTRINSIC = 260;

export const SIZING_WIDTH_MIN = 160;
export const SIZING_WIDTH_MAX = 800;
export const SIZING_MIN_HEIGHT_MIN = 80;
export const SIZING_MIN_HEIGHT_MAX = 1600;

/** Width steps by effective layout, copied from the layout registry. */
export const AUTO_WIDTH_STEPS = Object.freeze({
  plain: Object.freeze(getWidths("plain")),
  profile: Object.freeze(getWidths("profile"))
});

/**
 * Width steps by inferred presentation. A short Blank keeps the compact step; a longer Blank
 * reuses the Document steps internally. Document drops every step below 300 so a titled note
 * can never collapse to the Blank width; Profile uses its own registry steps (already 300/380).
 */
export const AUTO_WIDTH_STEPS_BY_PRESENTATION = Object.freeze({
  blank: Object.freeze([...AUTO_WIDTH_STEPS.plain]),
  document: Object.freeze(
    AUTO_WIDTH_STEPS.plain.filter(step => step >= AUTO_DOCUMENT_MIN_WIDTH)
  ),
  profile: Object.freeze([...AUTO_WIDTH_STEPS.profile])
});

const PRESENTATION_POLICY = Object.freeze({
  blank: Object.freeze({
    presentation: "blank",
    layout: "plain",
    steps: AUTO_WIDTH_STEPS_BY_PRESENTATION.blank,
    minHeight: AUTO_MIN_HEIGHT
  }),
  document: Object.freeze({
    presentation: "document",
    layout: "plain",
    steps: AUTO_WIDTH_STEPS_BY_PRESENTATION.document,
    minHeight: AUTO_MIN_HEIGHT_DOCUMENT
  }),
  profile: Object.freeze({
    presentation: "profile",
    layout: "profile",
    steps: AUTO_WIDTH_STEPS_BY_PRESENTATION.profile,
    minHeight: AUTO_MIN_HEIGHT_PROFILE
  })
});

/**
 * A Blank that is no longer "empty/short" keeps its Blank height floor but loses the compact
 * 220 step. Same 300/380 steps as Document, still presentation `blank`.
 */
const EXTENDED_BLANK_POLICY = Object.freeze({
  presentation: "blank",
  layout: "plain",
  steps: AUTO_WIDTH_STEPS_BY_PRESENTATION.document,
  minHeight: AUTO_MIN_HEIGHT
});

function getWidths(id) {
  return resolveLayout(id).widths;
}

function isPresentation(value) {
  return value === "blank" || value === "document" || value === "profile";
}

/**
 * Presentation used by sizing. The parser owns the authoritative `presentation` field; until
 * every caller supplies it, the same value is inferred from the effective layout and title:
 *
 *   profile  -> valid Profile structure
 *   document -> first-line H1 with text (the Document/Profile placeholder counts)
 *   blank    -> everything else, including a cleared note
 *
 * An explicit `presentation` always wins, so tests can exercise pure sizing without the parser
 * inference wrapped around it.
 */
function ordinaryProfileHeuristic(parsed) {
  return parsed?.effectiveLayout === "profile"
    && parsed?.selectedLayout === "plain"
    && parsed?.template?.id !== "profile"
    && typeof parsed?.body === "string";
}

export function resolvePresentation(parsed, layout) {
  if (isPresentation(parsed?.presentation)
      && !(parsed.presentation === "profile" && ordinaryProfileHeuristic(parsed))) {
    return parsed.presentation;
  }
  const effective = parsed?.effectiveLayout
    ?? (typeof layout === "string" ? layout : layout?.id)
    ?? parsed?.selectedLayout
    ?? null;
  if (effective === "profile" && !ordinaryProfileHeuristic(parsed)) return "profile";
  return parsed?.title?.present && !parsed.title.empty ? "document" : "blank";
}

/**
 * True only while a Blank is still empty/short. Uses the existing COMPACT_LIMITS semantics over
 * the parsed visible blocks (comments and definitions are invisible). Long prose, many lines,
 * overlong lines/runs and fixed-content blocks lose the compact width; the width then follows
 * the 300/380 steps while the 120 px Blank height floor is retained.
 */
function isCompactBlankContent(parsed) {
  const blocks = Array.isArray(parsed?.blocks) ? parsed.blocks : [];
  const body = String(parsed?.body ?? "");
  let words = 0;
  let lines = 0;
  let longestLine = 0;
  let maxUnbroken = 0;
  let complex = false;

  const count = text => {
    for (const rawLine of String(text ?? "").split(/\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      lines += 1;
      longestLine = Math.max(longestLine, line.length);
      for (const token of line.split(/\s+/)) {
        const word = token.replace(/[^\p{L}\p{N}_-]/gu, "");
        if (!word) continue;
        words += 1;
        maxUnbroken = Math.max(maxUnbroken, word.length);
      }
    }
  };

  if (!blocks.length) count(body);
  for (const block of blocks) {
    if (!block || block.type === "comment" || block.type === "definition") continue;
    // Code and tables are fixed-content structures that never belong in a compact card.
    if (block.type === "code" || block.type === "table") {
      complex = true;
      continue;
    }
    // An image is wide content for step selection; its alt text is all the compact budget sees.
    if (block.type === "image") {
      count(block.alt ?? "");
      continue;
    }
    count(textOfBlock(parsed, block));
  }

  if (complex) return false;
  return words <= COMPACT_LIMITS.maxWords
    && lines <= COMPACT_LIMITS.maxLines
    && longestLine <= COMPACT_LIMITS.maxLineLength
    && maxUnbroken <= COMPACT_LIMITS.maxUnbroken;
}

function sizingPolicy(parsed, layout) {
  const presentation = resolvePresentation(parsed, layout);
  if (presentation === "blank" && !isCompactBlankContent(parsed)) {
    return EXTENDED_BLANK_POLICY;
  }
  return PRESENTATION_POLICY[presentation];
}

const TITLE_STYLE = Object.freeze({ size: 26, weight: 700, lineHeight: 1.15 });
const H2_STYLE = Object.freeze({ size: 20, weight: 700, lineHeight: 1.25 });
const BODY_STYLE = Object.freeze({ size: 16, weight: 400, lineHeight: 1.5 });
const CODE_STYLE = Object.freeze({
  size: 14, weight: 400, lineHeight: 1.4, family: "ui-monospace, SFMono-Regular, Menlo, monospace"
});

function finite(value) {
  return Number.isFinite(Number(value));
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round(value) {
  return Math.round(value);
}

// --- Manual sizing -------------------------------------------------------------------------

/** Fresh automatic sizing with no persisted width/height overrides. */
export function autoSizing() {
  return { mode: "auto", width: null, minHeight: null };
}

export function isAutomaticSizing(sizing) {
  return sizing?.mode !== "manual";
}

/** Clamps a user width to the manual range (160–800). */
export function clampSizingWidth(value, fallback = 300) {
  return finite(value) ? round(clamp(Number(value), SIZING_WIDTH_MIN, SIZING_WIDTH_MAX)) : fallback;
}

/** Clamps a user minimum height to the manual range (80–1600). */
export function clampSizingMinHeight(value, fallback = 120) {
  return finite(value)
    ? round(clamp(Number(value), SIZING_MIN_HEIGHT_MIN, SIZING_MIN_HEIGHT_MAX))
    : fallback;
}

/** True only for finite values inside the persisted manual bounds. */
export function validateManualSizing({ width, minHeight } = {}) {
  return finite(width) && finite(minHeight)
    && Number(width) >= SIZING_WIDTH_MIN && Number(width) <= SIZING_WIDTH_MAX
    && Number(minHeight) >= SIZING_MIN_HEIGHT_MIN && Number(minHeight) <= SIZING_MIN_HEIGHT_MAX;
}

/**
 * Normalizes a manual resize request. Out-of-range finite values are clamped rather than
 * rejected (the drag handler calls this every pointer move); non-finite values return null
 * so a broken gesture cannot persist a partial override.
 */
export function clampManualSizing({ width, minHeight } = {}) {
  if (!finite(width) || !finite(minHeight)) return null;
  return {
    mode: "manual",
    width: clampSizingWidth(width, 300),
    minHeight: clampSizingMinHeight(minHeight, 120)
  };
}

/**
 * Card sizing for rendering and mutation. Manual values are clamped to the supported range;
 * anything else is automatic, which clears every manual override.
 */
export function normalizeSizing(sizing) {
  if (sizing?.mode !== "manual") return autoSizing();
  return clampManualSizing({ width: sizing.width, minHeight: sizing.minHeight }) ?? autoSizing();
}

// --- Intrinsic text ------------------------------------------------------------------------

const BLOCK_PREFIX_RE = /^\s{0,3}(?:#{1,6}\s+|>\s?|(?:[-*+]|\d{1,9}[.)])\s+|\[[ xX]\]\s*)/;
const INLINE_MARKER_RE = /[*_~`]/g;

function cleanRun(text) {
  return String(text ?? "").replace(INLINE_MARKER_RE, "");
}

function textRuns(text) {
  const runs = [];
  for (const rawLine of String(text ?? "").split(/\n/)) {
    const line = rawLine.replace(BLOCK_PREFIX_RE, "").replace(/\|/g, " ");
    for (const part of line.split(/[ \t]+/)) {
      const run = cleanRun(part).trim();
      if (run) runs.push(run);
    }
  }
  return runs;
}

function codeLines(text) {
  const lines = String(text ?? "").split(/\n/);
  if (/^\s*(```|~~~)/.test(lines[0] ?? "")) lines.shift();
  if (/^\s*(```|~~~)/.test(lines[lines.length - 1] ?? "")) lines.pop();
  return lines;
}

function tableRuns(text) {
  const runs = [];
  for (const line of String(text ?? "").split(/\n/)) {
    if (/^\s*\|?\s*:?-{3,}/.test(line)) continue;
    for (const cell of line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|")) {
      runs.push(...textRuns(cell));
    }
  }
  return runs;
}

function styleForBlock(block) {
  if (block?.type === "title") return TITLE_STYLE;
  if (block?.type === "caption") return H2_STYLE;
  if (block?.type === "heading" && Number(block.level) <= 2) return H2_STYLE;
  if (block?.type === "code") return CODE_STYLE;
  return BODY_STYLE;
}

function textOfBlock(parsed, block) {
  if (typeof block?.text === "string") return block.text;
  if (block?.type === "image") return block.alt ?? "";
  const start = Number.isFinite(block?.start) ? block.start : 0;
  const end = Number.isFinite(block?.end) ? block.end : start;
  return String(parsed?.body ?? "").slice(start, end);
}

function fallbackTextWidth(text, style) {
  const value = String(text ?? "");
  const size = finite(style?.size) ? Number(style.size) : 16;
  const weight = Number(style?.weight) || 400;
  // Deliberately generous: a missing font metric must not choose a card that clips an
  // unbreakable run. The DOM adapter replaces this once fonts are ready.
  const factor = weight >= 600 ? 0.6 : 0.55;
  return value.length * size * factor;
}

function callTextMeasure(measure, text, style, context) {
  if (typeof measure === "function") {
    const result = measure({ kind: "text", text, style, ...context });
    if (finite(result)) return Math.max(0, Number(result));
    if (finite(result?.width)) return Math.max(0, Number(result.width));
    return fallbackTextWidth(text, style);
  }
  if (typeof measure?.textWidth === "function") {
    const result = measure.textWidth(text, style, context);
    if (finite(result)) return Math.max(0, Number(result));
    if (finite(result?.width)) return Math.max(0, Number(result.width));
    return fallbackTextWidth(text, style);
  }
  return fallbackTextWidth(text, style);
}

function callImageWidth(measure, src, context) {
  if (typeof measure === "function") {
    const result = measure({ kind: "image", src, ...context });
    return finite(result) ? Math.max(0, Number(result)) : null;
  }
  if (typeof measure?.imageWidth === "function") {
    const result = measure.imageWidth(src, context);
    return finite(result) ? Math.max(0, Number(result)) : null;
  }
  return null;
}

/**
 * Longest intrinsic content width in board pixels, excluding prose wrapping. Title, headings
 * and body runs use their real typography; images and fixed-content blocks contribute a
 * 300 px-step minimum plus any measured media width up to the automatic cap.
 */
export function intrinsicContentWidth({ parsed, layout, skin, measure, availableWidth } = {}) {
  const policy = sizingPolicy(parsed, layout);
  const definition = resolveLayout(policy.layout);
  const context = { skin: resolveSkin(skin), layout: definition.id };
  const body = String(parsed?.body ?? "");
  const blocks = Array.isArray(parsed?.blocks) ? parsed.blocks : [];
  let intrinsic = 0;
  let hasWideContent = false;

  const consider = (text, style) => {
    for (const run of textRuns(text)) {
      intrinsic = Math.max(intrinsic, callTextMeasure(measure, run, style, context));
    }
  };

  for (const block of blocks) {
    if (!block || block.type === "comment" || block.type === "definition") continue;
    if (block.type === "image") {
      hasWideContent = true;
      const natural = callImageWidth(measure, block.src, context);
      if (natural === null) {
        intrinsic = Math.max(intrinsic, WIDE_CONTENT_MIN_INTRINSIC);
      } else {
        intrinsic = Math.max(intrinsic,
          Math.min(AUTO_MAX_WIDTH, Math.max(WIDE_CONTENT_MIN_INTRINSIC, natural)));
      }
      continue;
    }
    if (block.type === "code") {
      hasWideContent = true;
      intrinsic = Math.max(intrinsic, WIDE_CONTENT_MIN_INTRINSIC);
      for (const line of codeLines(body.slice(block.start, block.end))) {
        if (!line) continue;
        intrinsic = Math.max(intrinsic,
          Math.min(AUTO_MAX_WIDTH, callTextMeasure(measure, line, CODE_STYLE, context)));
      }
      continue;
    }
    if (block.type === "table") {
      hasWideContent = true;
      intrinsic = Math.max(intrinsic, WIDE_CONTENT_MIN_INTRINSIC);
      for (const run of tableRuns(body.slice(block.start, block.end))) {
        // Cell padding + border; the table itself may scroll horizontally beyond the cap.
        intrinsic = Math.max(intrinsic,
          Math.min(AUTO_MAX_WIDTH, callTextMeasure(measure, run, BODY_STYLE, context) + 24));
      }
      continue;
    }
    const style = styleForBlock(block);
    const text = textOfBlock(parsed, block);
    if (block.type === "list" || block.type === "quote") {
      for (const run of textRuns(text)) {
        intrinsic = Math.max(intrinsic, callTextMeasure(measure, run, style, context));
      }
    } else {
      consider(text, style);
    }
  }

  // Images in reference definitions or raw image paragraphs are not always block entries.
  for (const src of parsed?.imageSources ?? []) {
    hasWideContent = true;
    const natural = callImageWidth(measure, src, context);
    intrinsic = Math.max(intrinsic, natural === null
      ? WIDE_CONTENT_MIN_INTRINSIC
      : Math.min(AUTO_MAX_WIDTH, Math.max(WIDE_CONTENT_MIN_INTRINSIC, natural)));
  }

  if (hasWideContent) intrinsic = Math.max(intrinsic, WIDE_CONTENT_MIN_INTRINSIC);
  return intrinsic;
}

function allowedSteps(steps, availableWidth) {
  const available = Number(availableWidth);
  if (!finite(available) || available <= 0) return steps;
  const fitting = steps.filter(step => step <= available);
  return fitting.length ? fitting : [steps[0]];
}

function chooseStep(steps, required) {
  return steps.find(step => step >= required) ?? steps[steps.length - 1];
}

/**
 * Chooses the smallest permitted automatic width containing the longest unbreakable run plus
 * 40 px padding. Content past the 380 px cap wraps (prose) or scrolls (tables/code); the card
 * never grows past the available inner width when one is supplied.
 */
export function measureIntrinsic({ parsed, layout, skin, measure, availableWidth } = {}) {
  const policy = sizingPolicy(parsed, layout);
  const definition = resolveLayout(policy.layout);
  const intrinsic = intrinsicContentWidth({ parsed, layout: definition, skin, measure, availableWidth });
  const steps = allowedSteps(policy.steps, availableWidth);
  return chooseStep(steps, intrinsic + SIZING_PADDING);
}

// --- Height --------------------------------------------------------------------------------

function fallbackHeight({ parsed, width, layout }) {
  const inner = Math.max(60, Number(width) - SIZING_PADDING);
  const blocks = Array.isArray(parsed?.blocks) ? parsed.blocks : [];
  let height = SIZING_PADDING + 2;
  const wrapped = (text, style) => {
    const per = Math.max(1, Math.floor(inner / Math.max(1, style.size * 0.55)));
    let lines = 0;
    for (const line of String(text ?? "").split(/\n/)) {
      lines += Math.max(1, Math.ceil(cleanRun(line).length / per));
    }
    return lines;
  };
  for (const block of blocks) {
    if (!block || block.type === "comment" || block.type === "definition") continue;
    if (block.type === "image") {
      height += block.type === "image" && layout === "profile" ? 220 : 180;
      continue;
    }
    if (block.type === "code") {
      const lines = Math.max(1, codeLines(parsed.body.slice(block.start, block.end)).length);
      height += lines * 20 + 16;
      continue;
    }
    if (block.type === "table") {
      const rows = Math.max(1, parsed.body.slice(block.start, block.end).split(/\n/).length);
      height += rows * 28;
      continue;
    }
    const style = styleForBlock(block);
    const text = textOfBlock(parsed, block);
    height += wrapped(text, style) * (style.size * style.lineHeight) + 2;
    if (block.type === "paragraph" || block.type === "list" || block.type === "quote") height += 8;
  }
  return height;
}

function callHeightMeasure(measure, payload) {
  if (typeof measure === "function") {
    const result = measure({ kind: "height", ...payload });
    if (finite(result)) return Math.max(0, Number(result));
    if (finite(result?.height)) return Math.max(0, Number(result.height));
    return null;
  }
  if (typeof measure?.heightAtWidth === "function") {
    const result = measure.heightAtWidth(payload);
    if (finite(result)) return Math.max(0, Number(result));
    if (finite(result?.height)) return Math.max(0, Number(result.height));
    return null;
  }
  if (typeof measure?.height === "function") {
    const result = measure.height(payload);
    if (finite(result)) return Math.max(0, Number(result));
    if (finite(result?.height)) return Math.max(0, Number(result.height));
    return null;
  }
  return null;
}

/**
 * Automatic card size: width from the deterministic presentation steps, height from rendered
 * content at that width (Blank floor 120, Document/Profile floor 190). No height cap and no
 * fixed-height body: content is never cropped.
 */
export function computeAutoSize({
  parsed, layout, skin, measure, availableWidth, html, ownerId = "", fixedWidth = null
} = {}) {
  const policy = sizingPolicy(parsed, layout);
  const definition = resolveLayout(policy.layout);
  const width = Number.isFinite(fixedWidth) && fixedWidth > 0 ? fixedWidth
    : measureIntrinsic({ parsed, layout: definition, skin, measure, availableWidth });
  const resolvedSkin = resolveSkin(skin);
  const measured = callHeightMeasure(measure, {
    html: typeof html === "string" ? html : undefined,
    parsed,
    ownerId,
    width,
    layout: definition.id,
    skin: resolvedSkin,
    style: BODY_STYLE
  });
  const height = Math.max(policy.minHeight,
    Math.ceil(measured ?? fallbackHeight({ parsed, width, layout: definition.id })));
  return { width, height };
}

// --- Cache ---------------------------------------------------------------------------------

/** Deterministic FNV-1a hash over UTF-16 code units. */
export function sizingHash(value) {
  const text = String(value ?? "");
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Cache identity for one automatic size. Body, presentation, the steps/minimum it implies,
 * appearance, available width and the font/image generations must all agree before a cached
 * size may be reused. `presentation` is part of the key because the same body may render as a
 * Document (300 px, 190 px floor) or a cleared Blank (220 px, 120 px floor). Placeholder text
 * lives in the hashed body, and the parser's untouched-slot markers are included because a
 * quiet template slot can render at a different height from the same authored-looking text.
 */
function placeholderSignature(parsed) {
  const slots = parsed?.placeholderSlots;
  if (!slots || typeof slots !== "object") return "";
  return Object.keys(slots)
    .sort()
    .map(key => `${key}:${slots[key] ? "1" : "0"}`)
    .join(",");
}

export function autoSizeCacheKey({
  parsed, layout, skin, availableWidth, fontVersion = 0, imageVersion = 0
} = {}) {
  const policy = sizingPolicy(parsed, layout);
  const definition = resolveLayout(policy.layout);
  const resolved = resolveSkin(skin);
  return [
    sizingHash(parsed?.body ?? ""),
    policy.presentation,
    placeholderSignature(parsed),
    definition.id,
    policy.steps.join(","),
    String(policy.minHeight),
    resolved.paper,
    resolved.font,
    resolved.torn ? "1" : "0",
    resolved.backgroundImage ?? "",
    finite(availableWidth) ? String(availableWidth) : "full",
    String(fontVersion ?? 0),
    String(imageVersion ?? 0)
  ].join("|");
}

// --- DOM measurement adapter ---------------------------------------------------------------

function setCssVars(element, vars) {
  for (const [property, value] of Object.entries(vars ?? {})) {
    element.style.setProperty(property, value);
  }
}

function numericFont(style) {
  const size = finite(style?.size) ? Number(style.size) : 16;
  const weight = Number(style?.weight) || 400;
  const family = style?.family || "inherit";
  return `${weight} ${size}px ${family}`;
}

/**
 * Offscreen measurement surface using the real card CSS and bundled fonts.
 *
 * `document.fonts.ready`/`loadingdone`, image load and ResizeObserver callbacks live in the
 * canvas; this adapter is deliberately synchronous and stateless between calls except for one
 * reusable hidden node. Tests never need it and should inject their own `measure` function.
 */
export function createDomMeasure({
  document: doc = globalThis.document,
  className = "jn-card-measure",
  fontRevision = () => 0,
  imageRevision = () => 0
} = {}) {
  let surface = null;
  let paper = null;
  let body = null;
  let contextKey = "";
  const textCache = new Map(); // bounded LRU: font/context/text -> width
  const heightCache = new Map(); // bounded LRU: context/owner/width/html -> height
  const ownerHeightKeys = new Map(); // owner note id -> Set(heightCache keys)
  const imageCache = new Map(); // src -> HTMLImageElement or decoded width
  const MAX_TEXT_ENTRIES = 2000;
  const MAX_HEIGHT_ENTRIES = 200;
  const MAX_IMAGE_ENTRIES = 200;

  const touch = (cache, key, value, limit) => {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > limit) cache.delete(cache.keys().next().value);
    return value;
  };
  const trackOwner = (ownerId, key) => {
    if (!ownerId) return;
    if (!ownerHeightKeys.has(ownerId)) ownerHeightKeys.set(ownerId, new Set());
    ownerHeightKeys.get(ownerId).add(key);
  };
  const revision = value => {
    try { return typeof value === "function" ? String(value() ?? 0) : String(value ?? 0); }
    catch { return "0"; }
  };

  const ensure = () => {
    if (surface?.isConnected) return surface;
    if (!doc?.createElement || !doc.body) return null;
    surface = doc.createElement("div");
    surface.className = `jn-card ${className} jn-card-plain`;
    surface.setAttribute("aria-hidden", "true");
    surface.style.position = "absolute";
    surface.style.left = "-100000px";
    surface.style.top = "0";
    surface.style.visibility = "hidden";
    surface.style.pointerEvents = "none";
    surface.style.transform = "none";
    surface.style.transition = "none";
    surface.style.contain = "layout style";
    paper = doc.createElement("div");
    paper.className = "jn-card-paper";
    body = doc.createElement("div");
    body.className = "jn-note-body";
    paper.append(body);
    surface.append(paper);
    doc.body.append(surface);
    contextKey = "";
    return surface;
  };

  const applyContext = ({ skin, layout } = {}) => {
    const node = ensure();
    if (!node) return null;
    const definition = resolveLayout(layout ?? "plain");
    const resolved = resolveSkin(skin);
    const key = `${definition.id}|${JSON.stringify(resolved)}`;
    if (key !== contextKey) {
      contextKey = key;
      node.classList.toggle("jn-card-profile", definition.id === "profile");
      node.classList.toggle("jn-card-plain", definition.id !== "profile");
      setCssVars(node, skinToCssVars(resolved));
    }
    return node;
  };

  return {
    /** Measures one unbreakable text run with the current skin font. */
    textWidth(text, style = {}, context = {}) {
      const node = applyContext(context);
      if (!node || !doc?.createElement) return fallbackTextWidth(text, style);
      const key = [
        contextKey, numericFont(style), style.family || "", String(style.lineHeight ?? 1.5),
        revision(fontRevision), String(text ?? "")
      ].join("\u0000");
      if (textCache.has(key)) {
        const cached = textCache.get(key);
        touch(textCache, key, cached, MAX_TEXT_ENTRIES);
        return cached;
      }
      const span = doc.createElement("span");
      span.style.position = "absolute";
      span.style.whiteSpace = "pre";
      span.style.visibility = "hidden";
      span.style.font = numericFont(style);
      span.style.fontFamily = style.family || "";
      span.style.lineHeight = String(style.lineHeight ?? 1.5);
      span.textContent = String(text ?? "");
      body.append(span);
      const width = span.getBoundingClientRect?.().width || span.offsetWidth || 0;
      span.remove();
      return touch(textCache, key, width > 0 ? width : fallbackTextWidth(text, style),
        MAX_TEXT_ENTRIES);
    },

    /** Natural media width when the browser exposes it; null keeps the 300 px-step minimum. */
    imageWidth(src) {
      if (!src || typeof Image !== "function") return null;
      let image = imageCache.get(src);
      if (typeof image === "number") return image;
      if (!image) {
        image = new Image();
        image.src = src;
        if (imageCache.size >= MAX_IMAGE_ENTRIES) imageCache.delete(imageCache.keys().next().value);
        imageCache.set(src, image);
      }
      const width = Number(image.naturalWidth);
      if (Number.isFinite(width) && width > 0) {
        touch(imageCache, src, width, MAX_IMAGE_ENTRIES);
        return width;
      }
      // A later pass may see the decoded width; canvas image-load invalidation also bumps
      // imageRevision, so this miss is never cached as a permanent negative.
      return null;
    },

    /** Rendered content height at a fixed card width, including paper padding. */
    heightAtWidth({ html, width, layout, skin, ownerId = "" } = {}) {
      const node = applyContext({ skin, layout });
      if (!node) return null;
      const cardWidth = Math.max(1, Number(width) || 220);
      const source = typeof html === "string" ? html : "";
      const key = [
        contextKey, String(ownerId), String(cardWidth), String(layout ?? ""),
        sizingHash(source), String(source.length),
        revision(fontRevision), revision(imageRevision)
      ].join("\u0000");
      if (heightCache.has(key)) {
        const cached = heightCache.get(key);
        touch(heightCache, key, cached, MAX_HEIGHT_ENTRIES);
        return cached.height;
      }
      node.style.width = `${cardWidth}px`;
      node.style.minHeight = "0";
      body.innerHTML = source;
      if (layout === "profile") {
        body.querySelector("img")?.classList.add("jn-profile-portrait");
      }
      const height = node.getBoundingClientRect?.().height || node.offsetHeight || 0;
      body.replaceChildren();
      if (heightCache.size >= MAX_HEIGHT_ENTRIES) {
        const oldest = heightCache.keys().next().value;
        const { ownerId: owner } = heightCache.get(oldest);
        const keys = ownerHeightKeys.get(owner);
        keys?.delete(oldest);
        if (keys?.size === 0) ownerHeightKeys.delete(owner);
        heightCache.delete(oldest);
      }
      trackOwner(ownerId, key);
      const entry = { ownerId, height: height > 0 ? height : null };
      return touch(heightCache, key, entry, MAX_HEIGHT_ENTRIES).height;
    },

    /**
     * Media decoded for one owning card changed (load/error/source replacement). Drop only that
     * card's cached heights; unrelated notes keep their measurements.
     */
    invalidateOwner(ownerId) {
      if (!ownerId) return false;
      const keys = ownerHeightKeys.get(ownerId);
      if (!keys) return false;
      for (const key of keys) heightCache.delete(key);
      ownerHeightKeys.delete(ownerId);
      return true;
    },

    /** Removes the hidden node; called when a canvas disconnects. */
    dispose() {
      surface?.remove();
      surface = paper = body = null;
      contextKey = "";
      textCache.clear();
      heightCache.clear();
      ownerHeightKeys.clear();
      imageCache.clear();
    }
  };
}

export default computeAutoSize;
