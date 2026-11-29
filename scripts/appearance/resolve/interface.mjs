/**
 * Interface domain resolver and colour-token derivation.
 *
 * The resolver never silently rewrites requested settings: it returns the
 * requested roles plus effective tokens and adjustment diagnostics. Ratios are
 * project acceptance thresholds, not a full accessibility certification.
 */
import { INTERFACE_DEFAULTS } from "../defaults.mjs";
import { cloneJson, deepFreeze } from "../schema.mjs";
import {
  compositeHex, contrastRatio, contrastVariants, ensureContrastHex, fromLch, gamutMap,
  hexToLab, labToHex, relativeLuminance, toLch
} from "../color.mjs";
import {
  collectDefinitionDependency, deepMerge, findDefinition, resolveColor
} from "./shared.mjs";

const SURFACE_ROLES = Object.freeze(["base", "panel", "raised", "control"]);

const DARK_DELTAS = Object.freeze({ panel: 0.025, raised: 0.05, control: 0.04 });
const LIGHT_DELTAS = Object.freeze({ panel: -0.015, raised: 0.02, control: -0.025 });

function shiftLightness(hex, delta) {
  const lab = hexToLab(hex);
  return labToHex(gamutMap({ ...lab, L: Math.min(0.98, Math.max(0.02, lab.L + delta)) }));
}

function liveSurfaces(palette, mode) {
  const surface = palette?.roles?.surface;
  if (!surface) return null;
  const deltas = mode === "light" ? LIGHT_DELTAS : DARK_DELTAS;
  return {
    base: surface,
    panel: shiftLightness(surface, deltas.panel),
    raised: shiftLightness(surface, deltas.raised),
    control: shiftLightness(surface, deltas.control),
    accent: palette?.roles?.accent ?? null
  };
}

export function resolveInterface(values = {}, context) {
  const diagnostics = [];
  const dependencies = { definitions: [], assets: [], palettes: [] };
  const requestedIds = {};

  const definition = findDefinition(
    context.registry, "interface", values.definitionId ?? INTERFACE_DEFAULTS.definitionId,
    diagnostics, "/definitionId", requestedIds
  );
  let result = deepMerge(INTERFACE_DEFAULTS, definition?.defaults ?? {}, diagnostics, "", requestedIds);
  delete result.definitionId;
  result = deepMerge(result, values, diagnostics, "", requestedIds);
  result.definitionId = definition
    ? (values.definitionId ?? INTERFACE_DEFAULTS.definitionId)
    : "journalinator:interface-stylized";
  collectDefinitionDependency(dependencies, "interface", result.definitionId);

  const requestedRoles = {};
  for (const role of Object.keys(result.roles)) {
    requestedRoles[role] = resolveColor(result.roles[role], context, `/roles/${role}`, diagnostics);
  }
  const requestedSemantic = {};
  for (const role of Object.keys(result.semantic)) {
    requestedSemantic[role] = resolveColor(result.semantic[role], context, `/semantic/${role}`, diagnostics);
  }

  const filled = (palette, role) => palette?.roles?.[role];
  let live = null;
  if (result.live) {
    const palette = context.livePalettes?.viewer ?? context.livePalettes?.[result.live.source] ?? null;
    if (palette) live = palette;
    else diagnostics.push({
      code: "live-fallback", path: "/live",
      message: `no live ${result.live.source} palette available`
    });
  }
  const liveMode = live ? (hexToLab(filled(live, "surface")).L >= 0.64 ? "light" : "dark") : result.mode;
  const effectiveSurfaces = live ? liveSurfaces(live, liveMode) : null;
  const surfaces = {};
  for (const role of SURFACE_ROLES) {
    surfaces[role] = effectiveSurfaces?.[role] ?? requestedRoles[role];
  }
  const accentBase = effectiveSurfaces?.accent ?? requestedRoles.accent;
  const surfaceList = Object.values(surfaces);

  const text = ensureContrastHex(requestedRoles.text, surfaceList, 4.5);
  const muted = ensureContrastHex(requestedRoles.mutedText, surfaceList, 4.5);
  const border = ensureContrastHex(requestedRoles.border, surfaceList, 3);
  const accent = ensureContrastHex(accentBase, surfaceList, 3);

  if (text.adjusted) {
    diagnostics.push({ code: "contrast-adjusted", path: "/roles/text", message: "text adjusted to reach 4.5" });
  }
  if (muted.adjusted && muted.passes) {
    diagnostics.push({ code: "contrast-adjusted", path: "/roles/mutedText", message: "muted text adjusted to reach 4.5" });
  } else if (!muted.passes) {
    diagnostics.push({
      code: "contrast-adjusted", path: "/roles/mutedText",
      message: "no shared muted text colour reaches 4.5 on every surface; per-surface variants are used"
    });
  }
  if (border.adjusted) {
    diagnostics.push({ code: "contrast-adjusted", path: "/roles/border", message: "border adjusted to reach 3" });
  }
  if (accent.adjusted) {
    diagnostics.push({ code: "contrast-adjusted", path: "/roles/accent", message: "accent adjusted to reach 3" });
  }

  const textVariants = contrastVariants(requestedRoles.text, surfaces, 4.5);
  const mutedVariants = contrastVariants(requestedRoles.mutedText, surfaces, 4.5);
  const borderVariants = contrastVariants(requestedRoles.border, surfaces, 3);
  const focusVariants = contrastVariants(accentBase, surfaces, 3);
  for (const failure of textVariants.failures) {
    diagnostics.push({
      code: "contrast-adjusted", path: `/roles/text/${failure}`,
      message: `no text colour reaches 4.5 on ${failure}`
    });
  }
  for (const failure of mutedVariants.failures) {
    diagnostics.push({
      code: "contrast-adjusted", path: `/roles/mutedText/${failure}`,
      message: `no muted text colour reaches 4.5 on ${failure}`
    });
  }
  for (const failure of borderVariants.failures) {
    diagnostics.push({
      code: "contrast-adjusted", path: `/roles/border/${failure}`,
      message: `no border colour reaches 3 on ${failure}`
    });
  }
  for (const failure of focusVariants.failures) {
    diagnostics.push({
      code: "contrast-adjusted", path: `/roles/accent/${failure}`,
      message: `no focus colour reaches 3 on ${failure}`
    });
  }

  const bestOn = fill => {
    const white = contrastRatio("#ffffff", fill);
    const black = contrastRatio("#000000", fill);
    if (white >= 4.5 || black >= 4.5) return white >= black ? "#ffffff" : "#000000";
    return white >= black ? "#ffffff" : "#000000";
  };
  const onAccent = bestOn(accent.color);
  const semanticTokens = {};
  const onSemantic = {};
  for (const [role, hex] of Object.entries(requestedSemantic)) {
    const corrected = ensureContrastHex(hex, surfaceList, 3);
    semanticTokens[role] = corrected.color;
    if (corrected.adjusted) {
      diagnostics.push({ code: "contrast-adjusted", path: `/semantic/${role}`, message: `${role} adjusted to reach 3` });
    }
    onSemantic[role] = bestOn(corrected.color);
  }

  const hover = compositeHex(accentBase, surfaces.control, 0.08);
  const pressed = compositeHex(accentBase, surfaces.control, 0.16);
  const selected = compositeHex(accentBase, surfaces.panel, 0.20);
  const selectedText = ensureContrastHex(requestedRoles.text, [selected], 4.5).color;
  const focus = accent.color;
  const outerCandidates = ["#ffffff", "#000000"]
    .map(color => ({
      color,
      score: Math.min(contrastRatio(color, focus), contrastRatio(color, surfaces.base))
    }))
    .sort((a, b) => b.score - a.score);
  const focusOuter = outerCandidates[0].score >= 3 ? outerCandidates[0].color
    : (outerCandidates[0].score >= outerCandidates[1].score ? outerCandidates[0].color : outerCandidates[1].color);
  const disabledText = compositeHex(requestedRoles.text, surfaces.control, 0.45);
  const disabledFill = compositeHex(surfaces.control, surfaces.base, 0.5);
  const dark = liveMode === "dark";

  const tokens = {
    base: surfaces.base,
    panel: surfaces.panel,
    raised: surfaces.raised,
    control: surfaces.control,
    text: textVariants.variants.base,
    mutedText: mutedVariants.variants.base,
    border: border.color,
    accent: accent.color,
    onBase: textVariants.variants.base,
    onPanel: textVariants.variants.panel,
    onRaised: textVariants.variants.raised,
    onControl: textVariants.variants.control,
    onAccent,
    onSuccess: onSemantic.success,
    onWarning: onSemantic.warning,
    onDanger: onSemantic.danger,
    onPrivateWorkspace: onSemantic.privateWorkspace,
    hover,
    pressed,
    selected,
    selectedText,
    focus,
    focusOuter,
    disabledText,
    disabledFill,
    shadow: { color: "#000000", alpha: dark ? 0.28 : 0.18 },
    backdrop: { color: "#000000", alpha: dark ? 0.50 : 0.35 },
    semantic: semanticTokens,
    surfaceText: textVariants.variants,
    surfaceMuted: mutedVariants.variants,
    surfaceBorder: borderVariants.variants,
    surfaceFocus: focusVariants.variants,
    alpha: {
      hover: 0.08, pressed: 0.16, selected: 0.20,
      disabledText: 0.45, disabledFill: 0.5,
      shadow: dark ? 0.28 : 0.18, backdrop: dark ? 0.50 : 0.35
    }
  };

  const value = {
    definitionId: result.definitionId,
    mode: result.mode,
    roles: requestedRoles,
    semantic: requestedSemantic,
    live: result.live ?? null,
    tokens: deepFreeze(cloneJson(tokens))
  };
  return {
    value: deepFreeze(cloneJson(value)),
    diagnostics,
    dependencies,
    requestedIds
  };
}

export { SURFACE_ROLES };
