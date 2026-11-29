/**
 * Pure legacy-to-appearance projections.
 *
 * Old theme, skin, link, pin and stamp data keeps its current shape and is
 * projected only for new API resolution. Nothing here mutates or migrates the
 * legacy fields; the old UI continues to read and write them independently.
 */
import { BUILTIN_THEME_IDS, COLOR_TOKENS } from "../styles/themes.mjs";
import { STYLIZED_MATERIALS } from "../styles/themes.mjs";
import { resolveSkin } from "../skins/registry.mjs";
import { PIN_STYLES, resolveLinkCosmetics } from "../presentation.mjs";
import { normalizeLinkColor } from "../link-colors.mjs";
import { attachedStampIds, STAMP_COLORS, STAMP_IDS } from "../stamps.mjs";
import { hexToRgb, literalColor, normalizeHex } from "./schema.mjs";
import { mixHex } from "./color.mjs";

const PAPER_DEFAULT = Object.freeze({ cream: "document", amber: "memo", parchment: "target" });

const PAPER_DEFINITION = Object.freeze({
  cream: "journalinator:paper-cream",
  amber: "journalinator:paper-amber",
  parchment: "journalinator:paper-parchment"
});

const FONT_NAMES = Object.freeze({
  default: "default", serif: "serif", handwritten: "handwritten", display: "display"
});

function resolveThemeColor(value, colors) {
  if (typeof value === "string" && COLOR_TOKENS.includes(value)) return colors?.[value] ?? "#000000";
  return normalizeHex(value) ?? "#000000";
}

function relativeLuminance(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  const channel = value => {
    const v = value / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

/** Built-in legacy theme ids map to their namespaced background/interface definitions. */
export function legacyThemeIds(theme) {
  const id = typeof theme === "string" ? theme : theme?.id;
  if (!id || !BUILTIN_THEME_IDS.includes(id)) return null;
  return {
    backgroundId: `journalinator:background-${id}`,
    interfaceId: `journalinator:interface-${id}`
  };
}

/** Material board part of a theme, never the interface or paper colours. */
export function projectLegacyBackground(theme) {
  if (!theme) return null;
  const ids = legacyThemeIds(theme);
  const board = theme.materials?.board ?? {};
  const colors = theme.colors ?? {};
  const color = resolveThemeColor(board.cork ?? theme.board?.color, colors);
  const textureSource = theme.id === "stylized"
    ? "journalinator:texture-cork"
    : `journalinator:texture-board-${theme.id}`;
  return {
    definitionId: ids?.backgroundId ?? "journalinator:background-stylized",
    color: literalColor(color),
    live: null,
    texture: {
      enabled: Boolean(board.corkTile),
      definitionId: board.corkTile ? textureSource : null,
      scale: 1,
      strength: 1
    },
    lighting: {
      enabled: true,
      vignette: {
        color: literalColor(normalizeHex(board.vignetteColor) ?? "#080400"),
        strength: 0.55,
        start: Math.max(0, Math.min(0.99, (board.vignetteStart ?? 0) / 100)),
        end: Math.max(0.01, Math.min(1, (board.vignetteEnd ?? 100) / 100))
      },
      highlight: true
    }
  };
}

/**
 * Interface roles from the effective theme. Raised/control begin at panel when
 * the old theme has no separate role. Requested values are literals.
 */
export function projectLegacyInterface(theme) {
  if (!theme) return null;
  const ids = legacyThemeIds(theme);
  const colors = theme.colors ?? {};
  const role = key => literalColor(resolveThemeColor(colors[key], colors));
  const base = role("bg");
  const panel = role("panel");
  return {
    definitionId: ids?.interfaceId ?? "journalinator:interface-stylized",
    mode: relativeLuminance(base.value) >= 0.64 ? "light" : "dark",
    roles: {
      base,
      panel,
      raised: panel,
      control: panel,
      text: role("text"),
      mutedText: role("muted"),
      border: role("line"),
      accent: role("acc")
    },
    semantic: {
      success: literalColor("#53936b"),
      warning: literalColor("#c79848"),
      danger: role("danger"),
      privateWorkspace: literalColor("#8b69a5")
    },
    live: null
  };
}

/** A legacy note skin projected onto note material/effects, retaining its enum layout in context. */
export function projectLegacyNote(system = {}) {
  const skin = resolveSkin(system);
  const paper = PAPER_DEFAULT[skin.paper] ?? "memo";
  const material = STYLIZED_MATERIALS.paper[paper] ?? STYLIZED_MATERIALS.paper.memo;
  return {
    rendererId: "journalinator:auto",
    autoRenderers: [],
    material: {
      definitionId: PAPER_DEFINITION[skin.paper] ?? "journalinator:paper-amber",
      color: literalColor(material),
      texture: {
        enabled: false,
        definitionId: null,
        scale: 1,
        strength: 1
      },
      image: {
        enabled: Boolean(skin.backgroundImage),
        asset: skin.backgroundImage ? { src: skin.backgroundImage } : null,
        strength: 1
      },
      ink: literalColor(STYLIZED_MATERIALS.paper.ink),
      font: FONT_NAMES[skin.font] ?? "default"
    },
    effects: {
      edge: {
        definitionId: skin.torn ? "journalinator:edge-torn" : "journalinator:edge-rectangle",
        amount: skin.torn ? 0.024 : 0
      },
      tilt: {
        enabled: true,
        seed: skin.tiltSeed,
        amplitude: 2
      },
      shadow: { definitionId: "journalinator:shadow-paper" }
    }
  };
}

function legacyColorLiteral(slot, theme, fallback) {
  const normalized = normalizeLinkColor(slot);
  if (normalized && theme?.links?.colors?.[normalized]) {
    return literalColor(resolveThemeColor(theme.links.colors[normalized], theme.colors ?? {}));
  }
  return literalColor(fallback);
}

/** Link cosmetics projected from the existing material/slack/slot vocabulary. */
export function projectLegacyLink(link = {}, theme = null, { boardPin = false } = {}) {
  const cosmetics = resolveLinkCosmetics(link);
  if (boardPin && link?.slack === undefined) cosmetics.slack = 0;
  const fallback = theme?.links?.colors?.link1 ?? STYLIZED_MATERIALS.threads.dyes[0];
  const secondaryFallback = theme?.links?.colors?.link2 ?? STYLIZED_MATERIALS.threads.dyes[1];
  return {
    materialId: cosmetics.material === "double"
      ? "journalinator:link-double" : "journalinator:link-linen",
    thickness: cosmetics.thickness,
    hang: cosmetics.slack,
    color: legacyColorLiteral(link.color || "link1", theme, fallback),
    secondaryColor: legacyColorLiteral(link.secondaryColor || "link2", theme, secondaryFallback),
    pattern: cosmetics.pattern,
    ends: cosmetics.ends
  };
}

/** Pin style projection; absent theme attachment falls back to enamel. */
export function projectLegacyPin(attachment = {}) {
  const style = PIN_STYLES.includes(attachment?.pinStyle) ? attachment.pinStyle : "default";
  return {
    definitionId: style === "default" ? "journalinator:pin-enamel" : `journalinator:pin-${style}`,
    playerId: null
  };
}

/**
 * The one current attached impression, projected with its actual painted size
 * (108) rather than the stored label size. Explicit `stamp.enabled=false` in a
 * canonical envelope suppresses this fallback before it is called.
 */
export function projectLegacyStamp(labels = {}, noteId = "", theme = null, context = {}) {
  if (!noteId) return null;
  const ids = attachedStampIds(labels, noteId);
  if (!ids.length) return null;
  const label = labels[ids[0]];
  if (!label || !STAMP_IDS.includes(label.stamp)) return null;
  const ink = STAMP_COLORS[label.color] ?? theme?.colors?.danger ?? "#b85347";
  return {
    enabled: true,
    definitionId: `journalinator:stamp-${label.stamp}`,
    ink: literalColor(mixHex(ink, "#1b0f08", 0.38)),
    size: 108,
    corner: context.corner ?? label.corner ?? "bottom-right",
    legacyLabelId: ids[0]
  };
}

/**
 * Viewer background choice projection. A non-default saved board theme becomes
 * personal mode; stylized/default projects follow-shared as the document
 * requires because the old setting cannot distinguish an explicit default.
 */
export function projectLegacyViewer(theme, legacyThemeId = "stylized") {
  if (!theme) return null;
  const background = projectLegacyBackground(theme);
  const personal = legacyThemeId && legacyThemeId !== "stylized";
  return {
    backgroundMode: personal ? "personal" : "follow-shared",
    personalBackground: background,
    interface: projectLegacyInterface(theme),
    placement: {
      note: projectLegacyNote({}),
      link: projectLegacyLink({}, theme),
      pin: projectLegacyPin({}),
      stamp: { enabled: false, definitionId: null, ink: literalColor("#b85347"), size: 108 }
    }
  };
}
