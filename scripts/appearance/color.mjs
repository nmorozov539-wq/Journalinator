/**
 * Pure sRGB/OKLab colour math used by palette extraction, interface contrast
 * correction and detached renderers.
 *
 * Values are opaque sRGB hex strings; opacity is always a separate number.
 * No CSS parsing, canvas or browser colour profile participates here.
 */
import { hexToRgb, normalizeHex } from "./schema.mjs";

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const clamp01 = value => clamp(value, 0, 1);
const wrapHue = hue => ((hue % 360) + 360) % 360;

function channelToLinear(value) {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function linearToChannel(value) {
  const v = value <= 0.0031308 ? 12.92 * value : 1.055 * Math.max(value, 0) ** (1 / 2.4) - 0.055;
  return Math.round(clamp01(v) * 255);
}

export function rgbToOklab(r, g, b) {
  const lr = channelToLinear(r), lg = channelToLinear(g), lb = channelToLinear(b);
  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;
  const l_ = Math.cbrt(l), m_ = Math.cbrt(m), s_ = Math.cbrt(s);
  return {
    L: 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
  };
}

export function oklabToRgb({ L, a, b }) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ ** 3, m = m_ ** 3, s = s_ ** 3;
  return {
    r: linearToChannel(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: linearToChannel(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: linearToChannel(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)
  };
}

export function hexToLab(hex) {
  const rgb = hexToRgb(hex);
  return rgb ? rgbToOklab(rgb.r, rgb.g, rgb.b) : { L: 0, a: 0, b: 0 };
}

export function labToHex(lab) {
  const { r, g, b } = oklabToRgb(lab);
  return `#${[r, g, b].map(n => clamp(n, 0, 255).toString(16).padStart(2, "0")).join("")}`;
}

export function relativeLuminance(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  return 0.2126 * channelToLinear(rgb.r)
    + 0.7152 * channelToLinear(rgb.g)
    + 0.0722 * channelToLinear(rgb.b);
}

export function contrastRatio(a, b) {
  const la = relativeLuminance(a), lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function mixLab(a, b, t) {
  return { L: a.L + (b.L - a.L) * t, a: a.a + (b.a - a.a) * t, b: a.b + (b.b - a.b) * t };
}

export function mixHex(a, b, t) {
  return labToHex(mixLab(hexToLab(a), hexToLab(b), clamp01(t)));
}

/** Alpha-composites `foreground` over `background` in sRGB before ratio checks. */
export function compositeHex(foreground, background, alpha) {
  const fg = hexToRgb(foreground), bg = hexToRgb(background);
  if (!fg || !bg) return normalizeHex(foreground) ?? "#000000";
  const a = clamp01(alpha);
  const toHex = value => Math.round(clamp01(value / 255) * 255).toString(16).padStart(2, "0");
  return `#${toHex(fg.r * a + bg.r * (1 - a))}${toHex(fg.g * a + bg.g * (1 - a))}${toHex(fg.b * a + bg.b * (1 - a))}`;
}

export function toLch({ L, a, b }) {
  return { L, C: Math.hypot(a, b), h: wrapHue(Math.atan2(b, a) * 180 / Math.PI) };
}

export function fromLch(L, C, h) {
  return {
    L,
    a: C * Math.cos(h * Math.PI / 180),
    b: C * Math.sin(h * Math.PI / 180)
  };
}

function oklabToRgbRaw({ L, a, b }) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ ** 3, m = m_ ** 3, s = s_ ** 3;
  const channel = value => (value <= 0.0031308 ? 12.92 * value : 1.055 * Math.max(value, 0) ** (1 / 2.4) - 0.055) * 255;
  return {
    r: channel(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: channel(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: channel(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)
  };
}

/** Reduces chroma at fixed lightness/hue until the colour lies in sRGB. */
export function gamutMap(lab, iterations = 24) {
  const rgb = oklabToRgbRaw(lab);
  const inGamut = value => value.r >= -0.5 && value.r <= 255.5 && value.g >= -0.5 && value.g <= 255.5
    && value.b >= -0.5 && value.b <= 255.5;
  if (inGamut(rgb)) return lab;
  const { L, C, h } = toLch(lab);
  let low = 0, high = C;
  let best = { L, a: 0, b: 0 };
  for (let step = 0; step < iterations; step += 1) {
    const mid = (low + high) / 2;
    const candidate = fromLch(L, mid, h);
    if (inGamut(oklabToRgbRaw(candidate))) {
      best = candidate;
      low = mid;
    } else {
      high = mid;
    }
  }
  return best;
}

/**
 * Searches both lightness directions for the least-change candidate that meets
 * `target` against every background. Returns the original when it already passes.
 */
export function ensureContrastHex(foreground, backgrounds, target = 4.5, { steps = 24 } = {}) {
  const fg = normalizeHex(foreground) ?? "#000000";
  const surfaces = (Array.isArray(backgrounds) ? backgrounds : [backgrounds])
    .map(value => normalizeHex(value) ?? "#000000");
  const passes = color => surfaces.every(surface => contrastRatio(color, surface) >= target);
  if (passes(fg)) return { color: fg, adjusted: false, passes: true };
  const lab = hexToLab(fg);
  let best = null;
  for (const direction of [-1, 1]) {
    let low = lab.L;
    let high = direction > 0 ? 0.99 : 0.01;
    for (let step = 0; step < steps; step += 1) {
      const mid = (low + high) / 2;
      const candidate = labToHex(gamutMap({ ...lab, L: mid }));
      if (passes(candidate)) {
        high = mid;
        if (!best || Math.abs(mid - lab.L) < Math.abs(best.L - lab.L)) {
          best = { color: candidate, L: mid };
        }
      } else if (direction > 0) {
        low = mid;
      } else {
        low = mid;
      }
    }
  }
  if (best) return { color: best.color, adjusted: true, passes: true };
  const black = "#000000", white = "#ffffff";
  const blackPass = passes(black), whitePass = passes(white);
  if (blackPass) return { color: black, adjusted: true, passes: true };
  if (whitePass) return { color: white, adjusted: true, passes: true };
  return {
    color: contrastRatio(black, surfaces[0]) >= contrastRatio(white, surfaces[0]) ? black : white,
    adjusted: true,
    passes: false
  };
}

/** Per-surface corrected variants with a shared fallback for surfaces that cannot pass. */
export function contrastVariants(foreground, surfaces, target = 4.5) {
  const variants = {};
  const failures = [];
  for (const [name, surface] of Object.entries(surfaces)) {
    const result = ensureContrastHex(foreground, [surface], target);
    variants[name] = result.color;
    if (!result.passes) failures.push(name);
  }
  return { variants, failures };
}

/** Resolves a ColorValue against the registry/palette lookups supplied by the facade. */
export function resolveColorValue(value, {
  registry = null,
  paletteLookup = null,
  path = "",
  diagnostics = []
} = {}) {
  const fallback = normalizeHex(value?.fallback) ?? "#000000";
  if (value?.type === "literal") {
    return normalizeHex(value.value) ?? fallback;
  }
  if (value?.type === "swatch") {
    const definition = registry?.get?.("swatch", value.id) ?? null;
    const hex = normalizeHex(definition?.defaults?.color);
    if (hex) return hex;
    diagnostics.push({
      code: "missing-definition", path, message: `missing swatch ${value.id}`, id: value.id
    });
    return fallback;
  }
  if (value?.type === "palette") {
    const entry = typeof paletteLookup === "function" ? paletteLookup(value.paletteId) : null;
    // Saved palettes are library entries `{id,label,palette}`; accept either
    // that entry or a raw palette with a top-level `swatches` array.
    const palette = entry?.palette ?? entry;
    const swatch = palette?.swatches?.find?.(item => item.id === value.swatchId);
    const hex = normalizeHex(swatch?.color);
    if (hex) return hex;
    diagnostics.push({
      code: "missing-definition", path,
      message: `missing palette swatch ${value.paletteId}/${value.swatchId}`,
      id: value.paletteId
    });
    return fallback;
  }
  return fallback;
}

export { clamp, clamp01, wrapHue };
