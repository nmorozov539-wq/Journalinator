/**
 * Complete appearance defaults. The values reproduce the current Stylized
 * Canvas look where that look has a direct equivalent; they are data only.
 *
 * Definitions contribute their own defaults during resolution, then saved
 * overrides and bindings apply. These objects never mutate on resolution.
 */
import { STYLIZED_MATERIALS, STYLIZED_THEME } from "../styles/themes.mjs";
import { DEFAULT_NEW_LINK_COLOR } from "../link-colors.mjs";
import { literalColor, deepFreeze } from "./schema.mjs";

export const BACKGROUND_DEFAULTS = deepFreeze({
  definitionId: "journalinator:background-stylized",
  color: literalColor(STYLIZED_MATERIALS.board.cork),
  live: null,
  texture: {
    enabled: true,
    definitionId: "journalinator:texture-cork",
    scale: 1,
    strength: 1
  },
  picture: {
    enabled: false,
    asset: null,
    mode: "cover",
    scale: 1,
    crop: { x: 0.5, y: 0.5 },
    tint: null,
    brightness: 1,
    textureOverlay: false
  },
  lighting: {
    enabled: true,
    vignette: {
      color: literalColor("#080400"),
      strength: 0.55,
      start: 0.38,
      end: 1
    },
    highlight: true
  }
});

const color = value => literalColor(value);

export const INTERFACE_DEFAULTS = deepFreeze({
  definitionId: "journalinator:interface-stylized",
  mode: "dark",
  roles: {
    base: color(STYLIZED_THEME.colors.bg),
    panel: color(STYLIZED_THEME.colors.panel),
    raised: color(STYLIZED_THEME.colors.panel),
    control: color(STYLIZED_THEME.colors.panel),
    text: color(STYLIZED_THEME.colors.text),
    mutedText: color(STYLIZED_THEME.colors.muted),
    border: color(STYLIZED_THEME.colors.line),
    accent: color(STYLIZED_THEME.colors.acc)
  },
  semantic: {
    success: color("#53936b"),
    warning: color("#c79848"),
    danger: color(STYLIZED_THEME.colors.danger),
    privateWorkspace: color("#8b69a5")
  },
  live: null
});

export const NOTE_DEFAULTS = deepFreeze({
  rendererId: "journalinator:auto",
  autoRenderers: [],
  material: {
    definitionId: "journalinator:paper-amber",
    color: color(STYLIZED_MATERIALS.paper.memo),
    texture: {
      enabled: false,
      definitionId: null,
      scale: 1,
      strength: 1
    },
    image: {
      enabled: false,
      asset: null,
      strength: 1
    },
    ink: color(STYLIZED_MATERIALS.paper.ink),
    font: "default"
  },
  effects: {
    edge: { definitionId: "journalinator:edge-rectangle", amount: 0 },
    tilt: { enabled: true, seed: 0, amplitude: 2 },
    shadow: { definitionId: "journalinator:shadow-paper" }
  }
});

export const LINK_DEFAULTS = deepFreeze({
  materialId: "journalinator:link-linen",
  thickness: 7,
  hang: 0.09,
  color: color(DEFAULT_NEW_LINK_COLOR),
  secondaryColor: color(STYLIZED_THEME.links.colors.link2),
  pattern: "continuous",
  ends: "standard"
});

export const PIN_DEFAULTS = deepFreeze({
  definitionId: "journalinator:pin-enamel",
  playerId: null
});

export const STAMP_DEFAULTS = deepFreeze({
  enabled: false,
  definitionId: null,
  ink: color(STYLIZED_THEME.colors.danger),
  size: 108
});

/** Fallback paper shadow recipe shared by built-in definitions and missing-definition fallback. */
export const PAPER_SHADOW_EFFECT = deepFreeze({
  type: "shadow",
  layers: [
    { x: 2, y: 5, blur: 4, spread: 0, color: "#000000", opacity: 0.35 },
    { x: 7, y: 12, blur: 12, spread: 0, color: "#000000", opacity: 0.18 }
  ]
});

/** Standard enamel pin recipe shared by built-in definitions and missing-definition fallback. */
export const FALLBACK_PIN_RECIPE = deepFreeze({
  artwork: { type: "builtin", style: "enamel" },
  size: { width: 56, height: 56 },
  attachment: { x: 0.5, y: 0.5 }
});

export const VIEWER_DEFAULTS = deepFreeze({
  backgroundMode: "follow-shared",
  personalBackground: BACKGROUND_DEFAULTS,
  interface: INTERFACE_DEFAULTS,
  placement: {
    note: NOTE_DEFAULTS,
    link: LINK_DEFAULTS,
    pin: PIN_DEFAULTS,
    stamp: STAMP_DEFAULTS
  }
});

export const CATEGORY_DEFAULTS = Object.freeze({
  background: BACKGROUND_DEFAULTS,
  interface: INTERFACE_DEFAULTS,
  note: NOTE_DEFAULTS,
  link: LINK_DEFAULTS,
  pin: PIN_DEFAULTS,
  stamp: STAMP_DEFAULTS
});

export function defaultsForCategory(category) {
  return CATEGORY_DEFAULTS[category] ?? null;
}

/** Complete default values for one target descriptor, before document overrides. */
export function defaultsForTarget(target) {
  switch (target?.kind) {
    case "viewer": return VIEWER_DEFAULTS;
    case "shared-background":
    case "private-background": return BACKGROUND_DEFAULTS;
    case "shared-interface": return INTERFACE_DEFAULTS;
    case "note": return { note: NOTE_DEFAULTS, stamp: STAMP_DEFAULTS };
    case "note-link":
    case "pin-link": return LINK_DEFAULTS;
    case "anchor-pin":
    case "board-pin": return PIN_DEFAULTS;
    default: return null;
  }
}
