/**
 * Pure card view model for one v2 note.
 *
 * The card contains the parsed body exactly once. No label, heading, kind, image field,
 * location, blocks or secret data participates in rendering: appearance comes solely from
 * `system.layout` + `system.skin`, unless the host supplies resolved canonical note appearance
 * and the `renderNote` adapter. The canonical adapter owns only the rendered body/paper subtree;
 * the Markdown source and the card root remain host-owned.
 */

import { parseDocument } from "../document/parse.mjs";
import { renderDocument } from "../document/render.mjs";
import { resolveSkin, skinToCssVars, tiltForSkin } from "../skins/registry.mjs";
import { normalizeTemplateMeta } from "../templates.mjs";

function selectedLayoutOf(note) {
  return note?.system?.layout === "profile" ? "profile" : "plain";
}

function explicitLegacyProfile(parsed, selectedLayout) {
  return parsed?.effectiveLayout === "profile"
    && (parsed?.selectedLayout === "profile"
      || selectedLayout === "profile"
      || parsed?.template?.id === "profile");
}

function ordinaryLayout(parsed, selectedLayout) {
  if (explicitLegacyProfile(parsed, selectedLayout)) return "profile";
  return parsed?.effectiveLayout === "profile" ? "plain" : (parsed?.effectiveLayout ?? "plain");
}

function layoutForRenderer(rendererId, parsed, selectedLayout) {
  if (rendererId === "journalinator:profile") return "profile";
  if (rendererId === "journalinator:document") return "document";
  if (rendererId === "journalinator:plain") return "plain";
  return ordinaryLayout(parsed, selectedLayout);
}

/**
 * Hand the host paper element back detached from the renderer fragment. The fragment itself is
 * only a temporary carrier; the card keeps the single paper/body rectangle it already owns.
 */
function detachPaper(rendered) {
  const fragment = rendered?.fragment;
  if (!fragment) return null;
  const paper = fragment.firstElementChild ?? null;
  if (paper && typeof fragment.removeChild === "function") {
    try { fragment.removeChild(paper); } catch { /* already detached */ }
  }
  try { rendered.dispose?.(); } catch { /* disposal must never break a render */ }
  return paper;
}

/**
 * @param {Object} note Shared note page (`_id`, `system.body`, `system.layout`, `system.skin`).
 * @param {Object} [options]
 * @param {boolean} [options.readOnly] Disables interactive task checkboxes.
 * @param {{body?: string}|null} [options.preview] Ephemeral remote preview body.
 * @param {{rotation?: number, sizing?: Object}|null} [options.card] Layout card.
 * @param {(html: string) => string} [options.sanitizer]
 * @param {(key: string, data?: Object) => string} [options.t]
 * @param {Object|null} [options.appearance] Resolved canonical NoteSettings.
 * @param {Function|null} [options.renderNote] Host renderNote adapter.
 * @param {Document|null} [options.document] Document used to build detached renderer output.
 * @param {Function|Object|null} [options.measure] Existing sizing measurement seam.
 * @param {number|null} [options.availableWidth] Canvas width available to the card.
 * @param {Object|null} [options.parsed] Already-parsed body (for example from an open editor).
 *   Reused only when body, selected layout and normalized template all still match; otherwise
 *   the body is parsed normally so rendered content and title behavior cannot go stale.
 */
export function createCardView(note, {
  readOnly = false,
  preview = null,
  card = null,
  sanitizer = null,
  t = null,
  appearance = null,
  renderNote = null,
  document: documentFactory = null,
  measure = null,
  availableWidth = null,
  parsed: suppliedParsed = null
} = {}) {
  const system = note?.system ?? {};
  const selectedLayout = selectedLayoutOf(note);
  const body = preview && typeof preview.body === "string"
    ? preview.body
    : (typeof system.body === "string" ? system.body : "");
  const template = normalizeTemplateMeta(system.template);
  const parsed = suppliedParsed
    && suppliedParsed.body === body
    && suppliedParsed.selectedLayout === selectedLayout
    && JSON.stringify(suppliedParsed.template ?? null) === JSON.stringify(template ?? null)
    ? suppliedParsed
    : parseDocument(body, { selectedLayout, template });
  const skin = resolveSkin(note);
  const rotation = Number.isFinite(card?.rotation) ? card.rotation : tiltForSkin(skin);
  const cssVars = skinToCssVars(skin, { rotation });
  const sanitize = typeof sanitizer === "function"
    ? sanitizer
    : globalThis.foundry?.utils?.cleanHTML;

  let html = "";
  let paper = null;
  let measurement = null;
  let diagnostics = [];
  let effectiveRendererId = null;
  let requestedRendererId = appearance?.rendererId ?? null;
  let effectiveLayout = ordinaryLayout(parsed, selectedLayout);
  let canonical = false;

  if (appearance && typeof renderNote === "function") {
    try {
      const rendered = renderNote({
        appearance,
        body,
        parsed,
        noteId: note?._id ?? "",
        readOnly,
        legacySelectedLayout: selectedLayout,
        template: system.template,
        document: documentFactory ?? globalThis.document,
        sanitizer: typeof sanitize === "function" ? sanitize : undefined,
        measure,
        availableWidth: Number.isFinite(availableWidth) ? availableWidth : null
      });
      if (rendered && typeof rendered.html === "string") {
        canonical = true;
        html = rendered.html;
        measurement = rendered.measurement ?? null;
        diagnostics = Array.isArray(rendered.diagnostics) ? rendered.diagnostics : [];
        effectiveRendererId = rendered.effectiveRendererId ?? null;
        effectiveLayout = layoutForRenderer(effectiveRendererId, parsed, selectedLayout);
        paper = detachPaper(rendered);
      }
    } catch (error) {
      // A host adapter failure falls back to the readable legacy body and keeps that fact
      // visible to the card instead of blanking the note.
      diagnostics = [{
        code: "renderer-error",
        message: "note appearance renderer failed",
        error: String(error)
      }];
    }
  }

  if (!canonical) {
    html = renderDocument(parsed, {
      sanitizer: typeof sanitize === "function" ? sanitize : undefined,
      interactiveTasks: !readOnly,
      ...(typeof t === "function" ? { t } : {})
    });
  }

  const classes = [
    "jn-card",
    `jn-card-${effectiveLayout}`,
    ...(canonical ? [] : [
      `jn-skin-paper-${skin.paper}`,
      `jn-skin-font-${skin.font}`,
      skin.torn ? "jn-torn" : ""
    ]),
    selectedLayout === "profile" && effectiveLayout === "plain"
      ? "jn-profile-fallback"
      : ""
  ].filter(Boolean);

  return {
    body,
    parsed,
    skin,
    rotation,
    cssVars,
    classes,
    html,
    canonical,
    paper,
    measurement,
    diagnostics,
    effectiveRendererId,
    requestedRendererId,
    effectiveLayout
  };
}

export default createCardView;
