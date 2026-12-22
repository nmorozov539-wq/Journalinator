/**
 * Detached note renderer host.
 *
 * The host owns parsing, renderer selection, sanitisation, measurement and
 * cleanup. A custom renderer owns only the body subtree; its output is always
 * sanitised and a failure falls back to readable Markdown.
 */
import { parseDocument } from "../../document/parse.mjs";
import { failClosedSanitizer, renderDocument } from "../../document/render.mjs";
import { cloneJson, deepFreeze, normalizeHex } from "../schema.mjs";
import { measureNote } from "./measurement.mjs";
import { resolveSilhouette, silhouetteCss } from "./silhouette.mjs";

const identity = value => String(value ?? "");
const MAX_HTML = 1024 * 1024;
const MAX_MEASURE_KEY = 256;

/** Existing note font stacks. This is a closed enum, never raw CSS input. */
const FONT_STACKS = Object.freeze({
  default: '"Alegreya", "Old Standard TT", Georgia, "Times New Roman", serif',
  serif: '"Old Standard TT", "IM Fell English", Georgia, "Times New Roman", serif',
  handwritten: '"Caveat", "Segoe Print", "Bradley Hand", "Comic Sans MS", cursive',
  display: '"IM Fell English", "Old Standard TT", Georgia, "Times New Roman", serif'
});

function cssUrl(value) {
  return `url("${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n\f]/g, " ")}")`;
}

function clampNumber(value, min, max, fallback = 0) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function rgba(hex, opacity) {
  const color = normalizeHex(hex) ?? "#000000";
  const alpha = clampNumber(opacity, 0, 1, 1);
  const red = parseInt(color.slice(1, 3), 16);
  const green = parseInt(color.slice(3, 5), 16);
  const blue = parseInt(color.slice(5, 7), 16);
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

/** FNV-1a over the integer seed, matching the deterministic skin bake. */
function seedFraction(seed) {
  let hash = 0x811c9dc5;
  for (const character of String(seed ?? "")) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) / 0x100000000;
}

function tiltDegrees(tilt) {
  if (!tilt || tilt.enabled === false) return null;
  const amplitude = clampNumber(tilt.amplitude, 0, 15, 0);
  if (!amplitude) return null;
  const angle = (seedFraction(tilt.seed) * 2 - 1) * amplitude;
  return Math.round(angle * 10) / 10;
}

function paintLayers(material) {
  const layers = [];
  const texture = material?.texture;
  const textureStrength = clampNumber(texture?.strength, 0, 1, 1);
  if (texture?.enabled && texture.asset?.src && texture.asset.status !== "failed" && textureStrength > 0) {
    const tileWidth = Number(texture.tileSize?.width) || Number(texture.asset.width) || 256;
    const tileHeight = Number(texture.tileSize?.height) || Number(texture.asset.height) || 256;
    const scale = clampNumber(texture.scale, 0.01, 16, 1);
    layers.push({
      kind: "texture",
      src: texture.asset.src,
      size: `${tileWidth * scale}px ${tileHeight * scale}px`,
      repeat: "repeat",
      strength: textureStrength,
      blend: texture.tintable === false ? "normal" : "multiply"
    });
  }
  const image = material?.image;
  const imageStrength = clampNumber(image?.strength, 0, 1, 1);
  if (image?.enabled && image.asset?.src && image.asset.status !== "failed" && imageStrength > 0) {
    layers.push({
      kind: "image",
      src: image.asset.src,
      size: "cover",
      repeat: "no-repeat",
      strength: imageStrength,
      blend: "normal"
    });
  }
  return layers;
}

function appendPaintLayers(document, paper, material) {
  const layers = paintLayers(material);
  for (const layer of [...layers].reverse()) {
    const node = document.createElement("div");
    node.setAttribute("data-jn-appearance-" + layer.kind, "");
    node.setAttribute("aria-hidden", "true");
    node.style.position = "absolute";
    node.style.inset = "0";
    node.style.pointerEvents = "none";
    node.style.zIndex = "0";
    node.style.backgroundImage = cssUrl(layer.src);
    node.style.backgroundSize = layer.size;
    node.style.backgroundRepeat = layer.repeat;
    node.style.opacity = String(layer.strength);
    node.style.mixBlendMode = layer.blend;
    paper.append(node);
  }
}

function shadowCss(layers) {
  if (!Array.isArray(layers) || !layers.length) return null;
  return layers.slice(0, 4).map(layer => {
    const x = clampNumber(layer?.x, -32, 32, 0);
    const y = clampNumber(layer?.y, -32, 32, 0);
    const blur = clampNumber(layer?.blur, 0, 64, 0);
    const spread = clampNumber(layer?.spread, -16, 16, 0);
    return `${x}px ${y}px ${blur}px ${spread}px ${rgba(layer?.color, layer?.opacity)}`;
  }).join(", ");
}

/**
 * Host-owned paper. Material colour/ink/font, texture or image wash and the
 * shared silhouette/tilt/shadow recipes all live on this element. The sanitised
 * renderer output is confined to the body child.
 */
function buildPaper(document, html, measurement, appearance) {
  const paper = document.createElement("div");
  paper.setAttribute("class", "jn-ap-note-paper");
  paper.setAttribute("data-jn-appearance-paper", "");

  const material = appearance.material ?? {};
  const effects = appearance.effects ?? {};
  const color = normalizeHex(material.color);
  const ink = normalizeHex(material.ink);
  const font = Object.hasOwn(FONT_STACKS, material.font) ? FONT_STACKS[material.font] : null;

  const measured = measurement?.measured === true;
  const width = Number.isFinite(measurement?.width) ? measurement.width : 300;
  const height = Number.isFinite(measurement?.height) ? measurement.height : 120;
  const padding = Number.isFinite(measurement?.policy?.padding) ? measurement.policy.padding : 20;
  const silhouette = resolveSilhouette({
    edge: effects.edge ?? {},
    seed: effects.tilt?.seed ?? 0,
    width,
    height
  });

  const style = [];
  if (color) style.push(`background-color: ${color}`);
  if (ink) {
    style.push(`--jn-note-ink: ${ink}`);
    if (appearance.presentationTheme === 'standard') {
      style.push(`--jn-paper-ink: ${ink}`);
      style.push(`--jn-paper-ink-soft: ${ink}`);
    }
    style.push(`color: ${ink}`);
  }
  if (font) {
    style.push(`--jn-note-font: ${font}`);
    style.push(`font-family: ${font}`);
  }

  style.push(`width: ${width}px`);
  if (measured) {
    style.push(`height: ${height}px`);
    if (silhouette.shape !== "rectangle") style.push(`clip-path: ${silhouetteCss(silhouette)}`);
  } else {
    // Without a real measurement, never trap readable content in a guessed
    // fixed-height clipping box. A CSS min-height still gives the paper a floor.
    style.push(`min-height: ${height}px`);
  }
  style.push(`padding: ${padding}px`);
  style.push(appearance.presentationTheme === "standard"
    ? "border: 1px solid rgba(180, 185, 210, 0.24)"
    : "border: 1px solid rgba(60, 43, 25, 0.16)");
  style.push(appearance.presentationTheme === "standard"
    ? "border-radius: 6px" : "border-radius: 2px 2px 6px 2px");
  style.push("box-sizing: border-box");
  style.push("position: relative");
  style.push("overflow: visible");

  const rotation = tiltDegrees(effects.tilt);
  if (rotation !== null) style.push(`transform: rotate(${rotation}deg)`);

  const shadow = shadowCss(effects.shadow?.layers);
  if (shadow) style.push(`box-shadow: ${shadow}`);
  // The host paints this outside the clipped paper so the silhouette cannot cut its shadow off.
  const shadowFilter = (effects.shadow?.layers ?? []).slice(0,4).map(layer =>
    `drop-shadow(${clampNumber(layer?.x,-32,32,0)}px ${clampNumber(layer?.y,-32,32,0)}px `
      + `${clampNumber(layer?.blur,0,64,0)/2}px ${rgba(layer?.color,layer?.opacity)})`).join(' ');
  paper.dataset.jnAppearanceShadow = shadowFilter || 'none';
  paper.dataset.jnAppearanceShadowScope = silhouette.shape === "rectangle" ? "paper" : "host";

  paper.setAttribute("style", style.join("; "));
  appendPaintLayers(document, paper, material);

  const bodyElement = document.createElement("div");
  bodyElement.setAttribute("data-jn-appearance-body", "");
  bodyElement.style.position = "relative";
  bodyElement.style.zIndex = "1";
  const template = document.createElement("template");
  template.innerHTML = html;
  bodyElement.append(template.content.cloneNode(true));
  paper.append(bodyElement);
  return paper;
}

function fallbackSanitizer() {
  const clean = globalThis.foundry?.utils?.cleanHTML;
  return typeof clean === "function" ? clean : failClosedSanitizer();
}

function sizingFor(effectiveId, parsed, registry) {
  const definition = registry?.get?.("note-renderer", effectiveId) ?? null;
  if (!effectiveId.startsWith("journalinator:") && definition?.defaults?.sizing) {
    return definition.defaults.sizing;
  }
  if (effectiveId === "journalinator:plain") {
    return { widths: [220, 300, 380], minHeight: 120, padding: 20 };
  }
  const explicitProfile = parsed?.presentation === "profile"
    && (parsed?.selectedLayout === "profile" || parsed?.template?.id === "profile");
  const presentation = explicitProfile ? "profile"
    : (parsed?.title?.present && !parsed.title.empty ? "document" : "blank");
  if (presentation === "profile" || presentation === "document") {
    return { widths: [300, 380], minHeight: 190, padding: 20 };
  }
  return { widths: [220, 300, 380], minHeight: 120, padding: 20 };
}

function makeFragment(document, html) {
  if (!document?.createElement) throw new Error("Journalinator: renderNote requires a document");
  const template = document.createElement("template");
  template.innerHTML = html;
  const fragment = document.createDocumentFragment();
  fragment.append(template.content.cloneNode(true));
  return fragment;
}

function diagnosticsFor(code, message, extra = {}) {
  return { code, message, ...extra };
}

function plainDocument(parsed) {
  const blocks = (parsed.blocks ?? []).map(block => {
    if (block.type === "title" || block.type === "caption") {
      return { ...block, type: "heading", level: block.level ?? 1 };
    }
    return block;
  });
  return {
    ...parsed,
    presentation: "blank",
    effectiveLayout: "plain",
    title: null,
    underline: null,
    profile: { portrait: null, caption: null, restStart: 0 },
    blocks,
    placeholderSlots: { title: false, image: false, annotation: false },
    placeholderRanges: { title: null, image: null, annotation: null }
  };
}

function builtinRender(rendererId, parsed, { sanitizer, readOnly, legacySelectedLayout, template }) {
  if (rendererId === "journalinator:profile" && parsed.effectiveLayout !== "profile") {
    return {
      ok: false,
      diagnostic: diagnosticsFor(
        "renderer-error",
        "Profile needs a title and portrait; showing readable Markdown.",
        { rendererId, reason: "incomplete-profile" }
      )
    };
  }
  if (rendererId === "journalinator:document" && !(parsed.title?.present && !parsed.title.empty)) {
    return {
      ok: false,
      diagnostic: diagnosticsFor(
        "renderer-error",
        "Document needs a title; showing readable Markdown.",
        { rendererId, reason: "incomplete-document" }
      )
    };
  }
  let selected = parsed;
  if (rendererId === "journalinator:plain") {
    selected = plainDocument(parsed);
  }
  const html = renderDocument(selected, {
    sanitizer: identity,
    interactiveTasks: !readOnly
  });
  return { ok: true, html, measureKey: `${rendererId}:v1`, effectiveRendererId: rendererId, parsed: selected };
}

const PLACEHOLDER_IMAGE_SRC = "image-link-here";

/** The untouched profile seed must stay inert in every fallback path. */
function suppressPlaceholderImages(html) {
  return String(html).replace(
    /<img\b[^>]*\bsrc\s*=\s*(["'])image-link-here\1[^>]*>/gi,
    '<span class="jn-placeholder jn-placeholder-image" role="img" aria-label="image-link-here">image-link-here</span>'
  );
}

function safeMarkdown(parsed, { sanitizer, readOnly, template }) {
  void sanitizer;
  const plain = parseDocument(parsed.body, { selectedLayout: "plain", template });
  return suppressPlaceholderImages(
    renderDocument(plain, { sanitizer: identity, interactiveTasks: !readOnly })
  );
}

/**
 * @param {{
 *   appearance: Object, body: string, noteId: string, readOnly?: boolean,
 *   template?: Object|null, legacySelectedLayout?: string,
 *   document: Document, sanitizer?: Function, measure?: Function,
 *   registry?: Object, registryRevision?: number, fontRevision?: number,
 *   imageRevision?: number, availableWidth?: number|null
 * }} input
 */
export function renderNote({
  appearance, body, noteId, readOnly = false, template = null,
  legacySelectedLayout = "plain", document, sanitizer, measure = null,
  registry = null, registryRevision = 0, fontRevision = 0, imageRevision = 0,
  availableWidth = null, parsed: suppliedParsed = null
}) {
  if (!appearance) throw new TypeError("Journalinator: renderNote requires resolved appearance");
  const diagnostics = [];
  const requested = appearance.rendererId ?? "journalinator:auto";
  const selectedLayout = requested === "journalinator:profile" ? "profile" : legacySelectedLayout;
  // Reuse a parse only when the caller proves it describes this exact body, selected layout
  // and template. A caller-side cache must never make rendered content or title behavior stale.
  const reusableParsed = suppliedParsed
    && suppliedParsed.body === (body ?? "")
    && suppliedParsed.selectedLayout === selectedLayout
    && JSON.stringify(suppliedParsed.template ?? null) === JSON.stringify(template ?? null)
    ? suppliedParsed : null;
  const parsed = reusableParsed ?? parseDocument(body ?? "", {
    selectedLayout, template
  });
  const registryRenderers = registry ?? null;
  const sanitize = typeof sanitizer === "function" ? sanitizer : fallbackSanitizer();
  // Without Showdown the only safe output is escaped plain text. Do not route through a custom
  // renderer that could return markup, and do not run the fail-closed sanitizer over text that
  // `renderDocument` already escaped (that would turn entities into visible `&amp;...`).
  const converterAvailable = Boolean(globalThis.showdown?.Converter);

  let effectiveRendererId = appearance.rendererId ?? "journalinator:auto";
  let measureKey = "";
  let html = "";
  let rendererParsed = parsed;
  // True when the returned HTML is already-escaped plain text from `renderDocument`; the host
  // must not run the fail-closed sanitizer over it again.
  let plainFallback = false;

  const autoCandidates = effectiveRendererId === "journalinator:auto"
    ? (Array.isArray(appearance.autoRenderers) ? appearance.autoRenderers : [])
    : [];

  for (const id of autoCandidates) {
    const callbacks = registryRenderers?.getRenderer?.(id) ?? null;
    if (!callbacks) {
      diagnostics.push(diagnosticsFor("missing-definition", `Auto renderer ${id} is not registered`, { id }));
      continue;
    }
    try {
      const supports = callbacks.supports?.(parsed);
      if (supports && typeof supports.then === "function") {
        diagnostics.push(diagnosticsFor("renderer-error", `Auto renderer ${id} returned a promise`, { id }));
        continue;
      }
      if (!supports) continue;
      if (callbacks.detect) {
        const detected = callbacks.detect(parsed);
        if (detected && typeof detected.then === "function") {
          diagnostics.push(diagnosticsFor("renderer-error", `Auto renderer ${id} detect returned a promise`, { id }));
          continue;
        }
        if (!detected) continue;
      }
    } catch (err) {
      diagnostics.push(diagnosticsFor("renderer-error", `Auto renderer ${id} detection failed`, { id, error: String(err) }));
      continue;
    }
    effectiveRendererId = id;
    break;
  }

  // Configured candidates retain their explicit priority. Remaining registered detectors
  // run in stable ID order, then built-in Profile > Document > Blank.
  if (effectiveRendererId === "journalinator:auto") {
    const configured = new Set(autoCandidates);
    for (const definition of [...(registryRenderers?.list?.({ kind: "note-renderer" }) ?? [])].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
      const id = definition.id;
      if (id.startsWith("journalinator:") || configured.has(id)) continue;
      const callbacks = registryRenderers.getRenderer?.(id);
      try {
        if (callbacks?.supports?.(parsed) === true && callbacks?.detect?.(parsed) === true) {
          effectiveRendererId = id;
          break;
        }
      } catch (error) {
        diagnostics.push(diagnosticsFor("renderer-error", `Auto renderer ${id} detection failed`, { id }));
      }
    }
    if (effectiveRendererId === "journalinator:auto") {
      // Ordinary notes never promote a title+image body to Profile. Only an
      // explicitly stored legacy Profile layout/template keeps that renderer.
      const explicitProfile = parsed.effectiveLayout === "profile"
        && (parsed.selectedLayout === "profile" || parsed.template?.id === "profile");
      effectiveRendererId = explicitProfile ? "journalinator:profile"
        : parsed.title?.present && !parsed.title.empty ? "journalinator:document" : "journalinator:plain";
    }
  }

  const builtIn = effectiveRendererId.startsWith("journalinator:");
  if (builtIn) {
    const rendered = builtinRender(effectiveRendererId, rendererParsed, {
      sanitizer, readOnly, legacySelectedLayout, template
    });
    if (!rendered.ok) {
      diagnostics.push(rendered.diagnostic);
      html = safeMarkdown(parsed, { sanitizer, readOnly, template });
      plainFallback = !converterAvailable;
      effectiveRendererId = "journalinator:plain";
      measureKey = "fallback-markdown:v1";
    } else {
      html = rendered.html;
      plainFallback = !converterAvailable;
      measureKey = rendered.measureKey;
      rendererParsed = rendered.parsed;
    }
  } else {
    const callbacks = registryRenderers?.getRenderer?.(effectiveRendererId) ?? null;
    const definition = registryRenderers?.get?.("note-renderer", effectiveRendererId) ?? null;
    if (!callbacks || !definition) {
      diagnostics.push(diagnosticsFor("missing-definition", `note renderer ${effectiveRendererId} is unavailable`, { id: effectiveRendererId }));
      html = safeMarkdown(parsed, { sanitizer, readOnly, template });
      plainFallback = !converterAvailable;
      effectiveRendererId = "journalinator:plain";
      measureKey = "fallback-markdown:v1";
    } else {
      let supported = false;
      try {
        const supportResult = callbacks.supports?.(parsed);
        if (supportResult && typeof supportResult.then === "function") {
          throw new Error("renderer supports callbacks must be synchronous");
        }
        supported = Boolean(supportResult);
      } catch (err) {
        diagnostics.push(diagnosticsFor("renderer-error", `renderer ${effectiveRendererId} support check failed`, { id: effectiveRendererId, error: String(err) }));
      }
      if (!supported) {
        diagnostics.push(diagnosticsFor("renderer-error", `renderer ${effectiveRendererId} does not support this body`, { id: effectiveRendererId }));
        html = safeMarkdown(parsed, { sanitizer, readOnly, template });
        plainFallback = !converterAvailable;
        effectiveRendererId = "journalinator:plain";
        measureKey = "fallback-markdown:v1";
      } else {
        try {
          const result = callbacks.render?.({
            parsed,
            readOnly,
            renderMarkdown: md => safeMarkdown(
              { ...parsed, body: String(md ?? "") }, { sanitizer, readOnly, template }
            )
          });
          if (result && typeof result.then === "function") {
            throw new Error("renderer callbacks must be synchronous");
          }
          if (typeof result?.html !== "string") throw new Error("renderer did not return html");
          if (result.html.length > MAX_HTML) throw new Error("renderer output exceeds 1 MiB");
          if (typeof result.measureKey !== "string" || result.measureKey.length > MAX_MEASURE_KEY) {
            throw new Error("renderer measureKey is invalid");
          }
          html = result.html;
          measureKey = result.measureKey;
        } catch (err) {
          diagnostics.push(diagnosticsFor("renderer-error", `renderer ${effectiveRendererId} failed`, {
            id: effectiveRendererId, error: String(err)
          }));
          html = safeMarkdown(parsed, { sanitizer, readOnly, template });
          plainFallback = !converterAvailable;
          effectiveRendererId = "journalinator:plain";
          measureKey = "fallback-markdown:v1";
        }
      }
    }
  }

  // The host sanitizes the final output once, even for trusted companion code. Plain text with
  // no markup needs no sanitizer and must not be escaped twice.
  if (!plainFallback && /[<>]/.test(html)) html = String(sanitize(html));
  const measurement = measureNote({
    appearance: {
      ...appearance,
      rendererId: effectiveRendererId,
      renderer: {
        definitionId: effectiveRendererId,
        sizing: sizingFor(effectiveRendererId, rendererParsed, registry)
      }
    },
    parsed: rendererParsed,
    html,
    rendererId: effectiveRendererId,
    measureKey,
    measure,
    availableWidth,
    registryRevision,
    fontRevision,
    imageRevision
  });
  measurement.effectiveRendererId = effectiveRendererId;

  const fragment = makeFragment(document, "");
  fragment.append(buildPaper(document, html, measurement, appearance));

  let disposed = false;
  return {
    fragment,
    html,
    measurement: deepFreeze(cloneJson(measurement)),
    diagnostics: cloneJson(diagnostics),
    effectiveRendererId,
    dispose() {
      if (disposed) return;
      disposed = true;
      try { fragment.replaceChildren?.(); } catch { /* fragment already detached/cleared */ }
    }
  };
}

export default renderNote;
