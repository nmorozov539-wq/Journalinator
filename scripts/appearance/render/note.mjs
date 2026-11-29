/**
 * Detached note renderer host.
 *
 * The host owns parsing, renderer selection, sanitisation, measurement and
 * cleanup. A custom renderer owns only the body subtree; its output is always
 * sanitised and a failure falls back to readable Markdown.
 */
import { parseDocument } from "../../document/parse.mjs";
import { renderDocument } from "../../document/render.mjs";
import { cloneJson, deepFreeze } from "../schema.mjs";
import { measureNote } from "./measurement.mjs";

const identity = value => String(value ?? "");
const MAX_HTML = 1024 * 1024;
const MAX_MEASURE_KEY = 256;

function fallbackSanitizer() {
  const clean = globalThis.foundry?.utils?.cleanHTML;
  return typeof clean === "function" ? clean : identity;
}

function sizingFor(effectiveId, parsed, registry) {
  const definition = registry?.get?.("note-renderer", effectiveId) ?? null;
  if (!effectiveId.startsWith("journalinator:") && definition?.defaults?.sizing) {
    return definition.defaults.sizing;
  }
  if (effectiveId === "journalinator:plain") {
    return { widths: [220, 300, 380], minHeight: 120, padding: 20 };
  }
  const presentation = parsed?.presentation
    ?? (parsed?.effectiveLayout === "profile" ? "profile"
      : (parsed?.title?.present && !parsed.title.empty ? "document" : "blank"));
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
      diagnostic: diagnosticsFor("renderer-error", "profile renderer requires title and portrait")
    };
  }
  if (rendererId === "journalinator:document" && !(parsed.title?.present && !parsed.title.empty)) {
    return {
      ok: false,
      diagnostic: diagnosticsFor("renderer-error", "document renderer requires a title")
    };
  }
  let selected = parsed;
  if (rendererId === "journalinator:auto") {
    selected = parseDocument(parsed.body, { selectedLayout: legacySelectedLayout, template });
  } else if (rendererId === "journalinator:plain") {
    selected = plainDocument(parseDocument(parsed.body, { selectedLayout: "plain", template }));
  }
  const html = renderDocument(selected, {
    sanitizer: identity,
    interactiveTasks: !readOnly
  });
  return { ok: true, html, measureKey: `${rendererId}:v1`, effectiveRendererId: rendererId, parsed: selected };
}

function safeMarkdown(parsed, { sanitizer, readOnly, template }) {
  void sanitizer;
  const plain = parseDocument(parsed.body, { selectedLayout: "plain", template });
  return renderDocument(plain, { sanitizer: identity, interactiveTasks: !readOnly });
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
  availableWidth = null
}) {
  if (!appearance) throw new TypeError("Journalinator: renderNote requires resolved appearance");
  const diagnostics = [];
  const parsed = parseDocument(body ?? "", { selectedLayout: legacySelectedLayout, template });
  const registryRenderers = registry ?? null;
  const sanitize = typeof sanitizer === "function" ? sanitizer : fallbackSanitizer();

  let effectiveRendererId = appearance.rendererId ?? "journalinator:auto";
  let measureKey = "";
  let html = "";
  let rendererParsed = parsed;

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

  const builtIn = effectiveRendererId.startsWith("journalinator:");
  if (builtIn) {
    const rendered = builtinRender(effectiveRendererId, parsed, {
      sanitizer, readOnly, legacySelectedLayout, template
    });
    if (!rendered.ok) {
      diagnostics.push(rendered.diagnostic);
      html = safeMarkdown(parsed, { sanitizer, readOnly, template });
      effectiveRendererId = "journalinator:plain";
      measureKey = "fallback-markdown:v1";
    } else {
      html = rendered.html;
      measureKey = rendered.measureKey;
      rendererParsed = rendered.parsed;
    }
  } else {
    const callbacks = registryRenderers?.getRenderer?.(effectiveRendererId) ?? null;
    const definition = registryRenderers?.get?.("note-renderer", effectiveRendererId) ?? null;
    if (!callbacks || !definition) {
      diagnostics.push(diagnosticsFor("missing-definition", `note renderer ${effectiveRendererId} is unavailable`, { id: effectiveRendererId }));
      html = safeMarkdown(parsed, { sanitizer, readOnly, template });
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
          effectiveRendererId = "journalinator:plain";
          measureKey = "fallback-markdown:v1";
        }
      }
    }
  }

  // The host sanitizes the final output once, even for trusted companion code.
  html = String(sanitize(html));
  const fragment = makeFragment(document, html);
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
