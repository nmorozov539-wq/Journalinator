/**
 * Shared presentation primitives for the v2 card model.
 *
 * The active renderer reads `system.layout` + `system.skin` plus the Markdown body; the legacy
 * block/presentation/migration analysis was removed with that model. Only values that still
 * feed shared/private cards and links live here: the bounded anchor registry, attachment and
 * link-cosmetic normalization, and the width/height constants used by automatic sizing.
 */
import { isLinkColor, normalizeLinkColor } from "./link-colors.mjs";

export const PIN_STYLES = Object.freeze(["default", "enamel", "brass", "iron", "wood", "decorative", "wax"]);
export const LINK_MATERIALS = Object.freeze(["linen", "double"]);
export const LINK_PATTERNS = Object.freeze(["continuous", "interrupted", "alternating"]);
export const LINK_ENDS = Object.freeze(["standard", "loose"]);
export const LINK_THICKNESS = Object.freeze({ min: 0.8, max: 5, initial: 2.6 });
export const LINK_SLACK = Object.freeze({ min: 0, max: 0.25, initial: 0.09 });
export const MAIN_PIN = Object.freeze({ x: 0.5, y: 0 });
export const MAIN_SNAP_RADIUS = 24;
export const MINOR_SNAP_RADIUS = 6;
export const MAX_CARD_ANCHORS = 256;
export const MAX_CARD_ANCHOR_ID_LENGTH = 100;
const ANCHOR_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const RESERVED_ANCHOR_IDS = new Set(["__proto__", "prototype", "constructor"]);

function validAnchorId(value) {
  return typeof value === "string" && ANCHOR_ID_RE.test(value) && !RESERVED_ANCHOR_IDS.has(value);
}

export const DEFAULT_ATTACHMENT = Object.freeze({
  mainPinEnabled: true,
  mainSnapRadius: MAIN_SNAP_RADIUS,
  minorSnapRadius: MINOR_SNAP_RADIUS,
  pinStyle: "default"
});

/**
 * Keeps a card's anchor registry bounded and safe. Dotted/slashed, over-long and prototype
 * names are rejected, and there is exactly one canonical `main` key: any `kind:"main"` entry is
 * folded to `{ x: 0.5, y: 0 }` under `main` (the first valid main wins, later mains are dropped).
 * Minor anchors keep their clamped point. A minor may never occupy the reserved `main` key.
 */
export function sanitizeCardAnchors(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const minors = [];
  let main = null;
  for (const [id, anchor] of Object.entries(value)) {
    if (!validAnchorId(id)) continue;
    if (!anchor || typeof anchor !== "object" || Array.isArray(anchor)) continue;
    const kind = anchor.kind === "main" || anchor.kind === "minor" ? anchor.kind : null;
    if (!kind || !Number.isFinite(anchor.x) || anchor.x < 0 || anchor.x > 1) continue;
    if (!Number.isFinite(anchor.y) || anchor.y < 0 || anchor.y > 1) continue;
    if (kind === "main") {
      if (main) continue; // drop duplicate/legacy mains; only the first becomes canonical
      main = {
        kind: "main", x: MAIN_PIN.x, y: MAIN_PIN.y,
        createdBy: typeof anchor.createdBy === "string"
          ? anchor.createdBy.slice(0, MAX_CARD_ANCHOR_ID_LENGTH) : "",
        ...(anchor.appearance ? { appearance: anchor.appearance } : {})
      };
      continue;
    }
    if (id === "main") continue; // `main` is reserved for the canonical main anchor
    if (minors.length >= MAX_CARD_ANCHORS) continue;
    minors.push([id, {
      kind: "minor",
      x: anchor.x,
      y: anchor.y,
      createdBy: typeof anchor.createdBy === "string"
        ? anchor.createdBy.slice(0, MAX_CARD_ANCHOR_ID_LENGTH) : "",
      ...(anchor.appearance ? { appearance: anchor.appearance } : {})
    }]);
  }
  const clean = {};
  const budget = main ? MAX_CARD_ANCHORS - 1 : MAX_CARD_ANCHORS;
  for (const [id, anchor] of minors.slice(0, budget)) clean[id] = anchor;
  if (main) clean.main = main;
  return clean;
}

/**
 * Sanitizes a card's anchor registry and, when the note wants a main pin, adds the canonical main
 * anchor if the card has none. Existing valid minors are preserved. Callers without note context
 * pass `false` so a card cannot gain an anchor that has no owning note (e.g. a trash card whose
 * note is missing); the default `true` keeps the standalone card normalizers conventional.
 */
export function sanitizeCardAnchorsWithMain(value, mainPinEnabled = true, createdBy = "") {
  const anchors = sanitizeCardAnchors(value);
  if (!mainPinEnabled || Object.hasOwn(anchors, "main")) return anchors;
  // Keep the registry within the shared cap when it already holds the maximum number of minors.
  if (Object.keys(anchors).length >= MAX_CARD_ANCHORS) {
    const overflow = Object.keys(anchors).length - (MAX_CARD_ANCHORS - 1);
    for (const id of Object.keys(anchors).slice(0, overflow)) delete anchors[id];
  }
  return {
    ...anchors,
    main: {
      kind: "main", x: MAIN_PIN.x, y: MAIN_PIN.y,
      createdBy: typeof createdBy === "string" ? createdBy.slice(0, MAX_CARD_ANCHOR_ID_LENGTH) : ""
    }
  };
}

export function defaultLinkCosmetics() {
  return {
    material: "linen",
    thickness: LINK_THICKNESS.initial,
    slack: LINK_SLACK.initial,
    pattern: "continuous",
    ends: "standard",
    secondaryColor: ""
  };
}

/** Resolves the optional attachment block with safe defaults. */
export function resolveAttachment(note) {
  const system = note?.system ?? note ?? {};
  const stored = system.attachment && typeof system.attachment === "object" ? system.attachment : {};
  return {
    mainPinEnabled: typeof stored.mainPinEnabled === "boolean" ? stored.mainPinEnabled : true,
    mainSnapRadius: clampNumber(stored.mainSnapRadius, 0, 64, MAIN_SNAP_RADIUS),
    minorSnapRadius: clampNumber(stored.minorSnapRadius, 0, 32, MINOR_SNAP_RADIUS),
    pinStyle: PIN_STYLES.includes(stored.pinStyle) ? stored.pinStyle : "default"
  };
}

/** Link cosmetics resolve old `lineStyle` into the new pattern vocabulary. */
export function resolveLinkCosmetics(link = {}) {
  const defaults = defaultLinkCosmetics();
  return {
    material: LINK_MATERIALS.includes(link.material) ? link.material : defaults.material,
    thickness: clampNumber(link.thickness, LINK_THICKNESS.min, LINK_THICKNESS.max, defaults.thickness),
    slack: clampNumber(link.slack, LINK_SLACK.min, LINK_SLACK.max, defaults.slack),
    pattern: LINK_PATTERNS.includes(link.pattern)
      ? link.pattern : (link.lineStyle === "dashed" ? "interrupted" : defaults.pattern),
    ends: LINK_ENDS.includes(link.ends) ? link.ends : defaults.ends,
    secondaryColor: isLinkColor(link.secondaryColor) ? normalizeLinkColor(link.secondaryColor) : ""
  };
}

export const COMPACT_LIMITS = Object.freeze({
  maxWords: 100,
  maxLines: 14,
  maxLineLength: 120,
  maxUnbroken: 48
});

function clampNumber(value, min, max, fallback) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
