/**
 * Built-in appearance definitions projected from the current Journalinator
 * assets, themes, papers, pin styles, stamps and thread recipes.
 *
 * Registration is idempotent per registry and happens once during runtime init.
 * The old theme API keeps its own registry and picker untouched.
 */
import {
  BUILTIN_THEME_IDS, getTheme, STYLIZED_GRAIN_TILE,
  STYLIZED_MATERIALS, PAPER_FINE_GRAIN_TILE
} from "../styles/themes.mjs";
import { PAPERS, FONTS } from "../skins/registry.mjs";
import { PIN_STYLES } from "../presentation.mjs";
import { STAMP_COLORS, STAMP_IDS, stampUrl } from "../stamps.mjs";
import { projectLegacyBackground, projectLegacyInterface } from "./legacy.mjs";
import { literalColor } from "./schema.mjs";

const STYLIZED_ASSETS = "modules/fvtt-journalinator/assets/stylized";
const BOARD_ASSETS = "modules/fvtt-journalinator/assets/boards";

const BOARD_TEXTURES = Object.freeze({
  "dark-wood": { tile: `${BOARD_ASSETS}/absolute-bg-4k.webp`, width: 4096, height: 4096 },
  "cork-photo": { tile: `${BOARD_ASSETS}/cork-photo.webp`, width: 480, height: 480 },
  "grey-paper": { tile: `${BOARD_ASSETS}/grey-paper.webp`, width: 400, height: 400 },
  "slate-felt": { tile: `${BOARD_ASSETS}/slate-felt.webp`, width: 512, height: 512 },
  "green-baize": { tile: `${BOARD_ASSETS}/green-baize.webp`, width: 512, height: 512 },
  midnight: { tile: `${BOARD_ASSETS}/midnight.webp`, width: 512, height: 512 },
  umber: { tile: `${BOARD_ASSETS}/umber.webp`, width: 512, height: 512 },
  linen: { tile: `${BOARD_ASSETS}/linen.webp`, width: 400, height: 400 }
});

const PIN_STYLE_LABELS = Object.freeze({
  default: "Default pin",
  enamel: "Enamel pin",
  brass: "Brass pin",
  iron: "Iron pin",
  wood: "Wood pin",
  decorative: "Decorative pin",
  wax: "Wax seal pin"
});

const PAPER_MATERIALS = Object.freeze({
  cream: { color: STYLIZED_MATERIALS.paper.document, label: "Cream paper" },
  amber: { color: STYLIZED_MATERIALS.paper.memo, label: "Amber paper" },
  parchment: { color: STYLIZED_MATERIALS.paper.target, label: "Parchment paper" }
});

const FONT_LABELS = Object.freeze({
  default: "Default font", serif: "Serif font", handwritten: "Handwritten font", display: "Display font"
});

const STAMP_LABELS = Object.freeze({
  "sun-shield": "Sun shield", compass: "Compass", "crowned-helm": "Crowned helm",
  gauntlet: "Gauntlet", flag: "Flag", "round-shield": "Round shield", banner: "Banner",
  fortress: "Fortress", blades: "Blades", flame: "Flame", leaf: "Leaf", skull: "Skull",
  paw: "Paw", alchemy: "Alchemy", "sword-shield": "Sword and shield",
  "amber-fleur": "Amber: Лилия", "amber-griffin": "Amber: Грифон",
  "amber-laurel": "Amber: Лавр", "amber-star": "Amber: Звезда"
});

const LINEN_MATERIAL = Object.freeze({
  base: 3.4,
  layers: Object.freeze([
    { role: "shadow", widthFactor: 4.3, opacity: 0.5, dx: 0.7, dy: 1.5, dash: null, dashOffset: 0, color: "shadow" },
    { role: "dark", widthFactor: 3.4, opacity: 1, dx: 0, dy: 0, dash: null, dashOffset: 0, color: "primary" },
    { role: "core", widthFactor: 2.55, opacity: 1, dx: 0, dy: 0, dash: null, dashOffset: 0, color: "primary" },
    { role: "highlight", widthFactor: 1, opacity: 0.74, dx: 0, dy: -0.65, dash: null, dashOffset: 0, color: "highlight" },
    { role: "fine", widthFactor: 0.38, opacity: 0.7, dx: 0, dy: -0.9, dash: null, dashOffset: 0, color: "highlight" }
  ])
});

const DOUBLE_MATERIAL = Object.freeze({
  base: 3.9,
  layers: Object.freeze([
    { role: "shadow", widthFactor: 4.9, opacity: 0.55, dx: 0.8, dy: 1.6, dash: null, dashOffset: 0, color: "shadow" },
    { role: "dark", widthFactor: 3.9, opacity: 1, dx: 0, dy: 0, dash: null, dashOffset: 0, color: "primary" },
    { role: "strandA", widthFactor: 1.55, opacity: 1, dx: 0, dy: -0.65, dash: null, dashOffset: 0, color: "primary" },
    { role: "strandB", widthFactor: 1.55, opacity: 0.94, dx: 0, dy: 0.65, dash: null, dashOffset: 0, color: "primary" },
    { role: "highlightA", widthFactor: 0.8, opacity: 0.65, dx: 0, dy: -0.8, dash: [1.5, 2], dashOffset: 0, color: "highlight" },
    { role: "highlightB", widthFactor: 0.65, opacity: 0.45, dx: 0, dy: 0.6, dash: [1.5, 2], dashOffset: 1.75, color: "highlight" }
  ])
});

const PAPER_SHADOW = Object.freeze({
  type: "shadow",
  layers: Object.freeze([
    { x: 2, y: 5, blur: 4, spread: 0, color: "#000000", opacity: 0.35 },
    { x: 7, y: 12, blur: 12, spread: 0, color: "#000000", opacity: 0.18 }
  ])
});

const RENDERER_SIZING = Object.freeze({
  auto: { widths: [220, 300, 380], minHeight: 120, padding: 20 },
  plain: { widths: [220, 300, 380], minHeight: 120, padding: 20 },
  document: { widths: [300, 380], minHeight: 190, padding: 20 },
  profile: { widths: [300, 380], minHeight: 190, padding: 20 }
});

function stripDefinitionId(value) {
  const clone = { ...value };
  delete clone.definitionId;
  return clone;
}

function baseDefinition(id, kind, label, defaults, extra = {}) {
  return {
    schemaVersion: 1,
    id: `journalinator:${id}`,
    provider: "journalinator",
    kind,
    label,
    labelKey: null,
    preview: null,
    defaults,
    ...extra
  };
}

function rendererDefinition(id, label, sizing, callbacks) {
  return baseDefinition(id, "note-renderer", label, { sizing }, { renderer: callbacks });
}

/**
 * Built-in renderer callbacks only cover custom rendering needs. The detached
 * note host applies the exact legacy Auto/Plain/Document/Profile behaviour for
 * these built-in ids; the callbacks keep the registry contract uniform.
 */
const BUILTIN_RENDERERS = Object.freeze({
  auto: Object.freeze({
    apiVersion: 1,
    supports: () => true,
    detect: () => false,
    render: ({ renderMarkdown, parsed }) => ({ html: renderMarkdown(parsed.body), measureKey: "auto-v1" })
  }),
  plain: Object.freeze({
    apiVersion: 1,
    supports: () => true,
    detect: () => false,
    render: ({ renderMarkdown, parsed }) => ({ html: renderMarkdown(parsed.body), measureKey: "plain-v1" })
  }),
  document: Object.freeze({
    apiVersion: 1,
    supports: parsed => Boolean(parsed?.title?.present && !parsed.title.empty),
    detect: () => false,
    render: ({ renderMarkdown, parsed }) => ({ html: renderMarkdown(parsed.body), measureKey: "document-v1" })
  }),
  profile: Object.freeze({
    apiVersion: 1,
    supports: parsed => Boolean(parsed?.effectiveLayout === "profile"),
    detect: () => false,
    render: ({ renderMarkdown, parsed }) => ({ html: renderMarkdown(parsed.body), measureKey: "profile-v1" })
  })
});

/** All built-in definitions in stable registration order. */
export function builtinDefinitions() {
  const definitions = [];

  definitions.push(baseDefinition("texture-cork", "texture", "Cork tile", {
    asset: { src: `${STYLIZED_ASSETS}/cork.svg` },
    tintable: true,
    tileSize: { width: 320, height: 320 },
    scale: 1,
    strength: 1
  }));
  definitions.push(baseDefinition("texture-grain", "texture", "Paper grain", {
    asset: { src: STYLIZED_GRAIN_TILE },
    tintable: true,
    tileSize: { width: 256, height: 256 },
    scale: 1,
    strength: 0.18
  }));
  definitions.push(baseDefinition("texture-paper-fine", "texture", "Fine paper grain", {
    asset: { src: PAPER_FINE_GRAIN_TILE },
    tintable: true,
    tileSize: { width: 256, height: 256 },
    scale: 1,
    strength: 0.12
  }));

  for (const themeId of BUILTIN_THEME_IDS) {
    const theme = getTheme(themeId);
    const board = theme.materials?.board ?? {};
    const known = BOARD_TEXTURES[themeId];
    const tile = known?.tile ?? board.corkTile ?? `${STYLIZED_ASSETS}/cork.svg`;
    const width = known?.width ?? board.size ?? 320;
    const height = known?.height ?? board.size ?? 320;
    definitions.push(baseDefinition(`texture-board-${themeId}`, "texture", `${themeId} board`, {
      asset: { src: tile },
      tintable: false,
      tileSize: { width, height },
      scale: 1,
      strength: 1
    }));
  }

  for (const themeId of BUILTIN_THEME_IDS) {
    const theme = getTheme(themeId);
    const background = projectLegacyBackground(theme);
    definitions.push(baseDefinition(`background-${themeId}`, "background", `${themeId} background`,
      stripDefinitionId(background)));
  }

  definitions.push(baseDefinition("frame-none", "frame", "No frame", { enabled: false }));

  for (const themeId of BUILTIN_THEME_IDS) {
    const theme = getTheme(themeId);
    definitions.push(baseDefinition(`interface-${themeId}`, "interface", `${themeId} interface`,
      stripDefinitionId(projectLegacyInterface(theme))));
  }

  for (const id of Object.keys(RENDERER_SIZING)) {
    const label = `${id[0].toUpperCase()}${id.slice(1)} renderer`;
    definitions.push(rendererDefinition(id, label, RENDERER_SIZING[id], BUILTIN_RENDERERS[id]));
  }

  for (const [paper, info] of Object.entries(PAPER_MATERIALS)) {
    if (!Object.hasOwn(PAPERS, paper)) continue;
    definitions.push(baseDefinition(`paper-${paper}`, "note-material", info.label, {
      color: literalColor(info.color),
      texture: { enabled: false, definitionId: null, scale: 1, strength: 1 },
      image: { enabled: false, asset: null, strength: 1 },
      ink: literalColor(STYLIZED_MATERIALS.paper.ink),
      font: "default"
    }));
  }

  for (const font of Object.keys(FONTS)) {
    definitions.push(baseDefinition(`font-${font}`, "note-material", FONT_LABELS[font] ?? font, {
      font,
      color: literalColor(STYLIZED_MATERIALS.paper.memo),
      ink: literalColor(STYLIZED_MATERIALS.paper.ink)
    }));
  }

  definitions.push(baseDefinition("edge-rectangle", "note-effect", "Rectangle edge", {
    type: "edge", shape: "rectangle", amount: 0
  }));
  definitions.push(baseDefinition("edge-clipped", "note-effect", "Clipped edge", {
    type: "edge", shape: "clipped", amount: 0.05
  }));
  definitions.push(baseDefinition("edge-torn", "note-effect", "Torn edge", {
    type: "edge", shape: "torn", amount: 0.024
  }));
  definitions.push(baseDefinition("shadow-paper", "note-effect", "Paper shadow", PAPER_SHADOW));
  definitions.push(baseDefinition("shadow-none", "note-effect", "No shadow", {
    type: "shadow", layers: []
  }));
  definitions.push(baseDefinition("tilt-paper", "note-effect", "Paper tilt", {
    type: "tilt", amplitude: 2
  }));

  definitions.push(baseDefinition("link-linen", "link-material", "Waxed linen thread", LINEN_MATERIAL));
  definitions.push(baseDefinition("link-double", "link-material", "Double strand thread", DOUBLE_MATERIAL));

  for (const style of PIN_STYLES) {
    definitions.push(baseDefinition(`pin-${style}`, "pin", PIN_STYLE_LABELS[style] ?? `${style} pin`, {
      artwork: { type: "builtin", style: style === "default" ? "enamel" : style },
      size: { width: 56, height: 56 },
      attachment: { x: 0.5, y: 0.5 }
    }));
  }

  for (const stamp of STAMP_IDS) {
    const src = stampUrl(stamp);
    if (!src) continue;
    definitions.push(baseDefinition(`stamp-${stamp}`, "stamp", STAMP_LABELS[stamp] ?? stamp, {
      asset: { src },
      ink: literalColor(STAMP_COLORS.red),
      size: 108
    }));
  }

  const swatches = [
    ["swatch-accent", "Accent swatch", getTheme("stylized").colors.acc],
    ["swatch-panel", "Panel swatch", getTheme("stylized").colors.panel],
    ["swatch-ink", "Ink swatch", STYLIZED_MATERIALS.paper.ink],
    ["swatch-red", "Red swatch", STAMP_COLORS.red],
    ["swatch-gold", "Gold swatch", STAMP_COLORS.gold],
    ["swatch-green", "Green swatch", STAMP_COLORS.green]
  ];
  for (const [id, label, value] of swatches) {
    definitions.push(baseDefinition(id, "swatch", label, { color: value }));
  }

  return definitions;
}

/** Registers all built-ins once. Returns the number of new definitions. */
export function installGeneratedBuiltins(registry) {
  let count = 0;
  for (const definition of builtinDefinitions()) {
    if (registry.has(definition.kind, definition.id)) continue;
    registry.register(definition, { builtin: true });
    count += 1;
  }
  return count;
}
