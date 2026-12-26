/**
 * Canvas stamp controller.
 *
 * Owns canonical note stamp resolution/render/paint, the canonical and legacy stamp picker
 * markup, stamp writes and the legacy stamp colour/corner helpers. It reads the host's public
 * canvas state (`appearance`, `callbacks`, `root`, `layout`, `notes`, `cardEls`, `contextMenu`,
 * `readOnly`) and calls documented host seams:
 *
 *   host._cardBox(noteId)                measured card box for the canonical slot viewBox
 *   host._openContextMenu(x, y, opts)    open the stamp picker (context-menu-owned)
 */
import { normalizeHex } from "../../appearance/schema.mjs";
import { amberInkFilter, isAmberStamp } from "../../appearance/render/amber-art.mjs";
import { t } from "../../i18n.mjs";
import {
  STAMP_COLORS, STAMP_IDS, stampUrl
} from "../../stamps.mjs";
import { setExpanded } from "../ui-primitives.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

export function createStampController(host) {
  function stampColor(color) {
    return Object.values(STAMP_COLORS).includes(color) ? color : STAMP_COLORS.red;
  }

  // --- Canonical note stamp ----------------------------------------------------------------
  // The host resolves one StampSettings value per note. A projected legacy label arrives with
  // `legacyLabelId`, so its existing image/corner stays authoritative until the host removes
  // the label. The canonical slot is fixed bottom-right, decoration-only and pointer-inert.

  function stampRenderer() {
    const render = host.appearance?.renderers?.renderStamp;
    return typeof render === "function" ? render : null;
  }

  function resolveStampAppearance(noteId) {
    const resolve = host.callbacks?.resolveStampAppearance;
    if (typeof resolve !== "function" || !host.appearance) return null;
    try {
      const value = resolve(noteId);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  function canonicalStampPickerAvailable() {
    return !!host.appearance
      && typeof host.callbacks?.resolveStampAppearance === "function"
      && typeof host.callbacks?.onUpdateStampAppearance === "function";
  }

  function builtinStampDefinitionId(definitionId) {
    const prefix = "journalinator:stamp-";
    if (typeof definitionId !== "string" || !definitionId.startsWith(prefix)) return null;
    const stamp = definitionId.slice(prefix.length);
    return STAMP_IDS.includes(stamp) ? stamp : null;
  }

  function stampDefinitionAvailable(definitionId) {
    if (!definitionId || builtinStampDefinitionId(definitionId)) return true;
    const definitions = host.appearance?.definitions;
    if (!definitions) return true;
    try {
      if (typeof definitions.get === "function") return !!definitions.get("stamp", definitionId);
      if (typeof definitions.list === "function") {
        return (definitions.list({ kind: "stamp" }) ?? []).some(definition => definition?.id === definitionId);
      }
    } catch {
      // A broken registry must not hide a paintable stamp; the renderer's asset result decides.
    }
    return true;
  }

  function stampDefinitionUnavailable(resolved) {
    if (!resolved) return false;
    if (resolved.missing === true) return true;
    return !stampDefinitionAvailable(resolved.definitionId);
  }

  function stampInkHex(value) {
    const candidate = typeof value === "string"
      ? value
      : value?.type === "literal" ? value.value : null;
    return normalizeHex(candidate) ?? STAMP_COLORS.red;
  }

  function stampSize(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 108;
    return Math.max(8, Math.min(512, Math.round(number)));
  }

  function legacyStampLabel(legacyLabelId) {
    return legacyLabelId ? host.layout.labels?.[legacyLabelId] ?? null : null;
  }

  /** Keep a legacy label's artwork when the first canonical write converts it to settings. */
  function stampDefault() {
    try {
      const value = host.callbacks?.resolveStampDefault?.();
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  function currentStampDefinitionId(resolved, legacyLabelId) {
    if (typeof resolved?.definitionId === "string" && resolved.definitionId) {
      return resolved.definitionId;
    }
    const stamp = legacyStampLabel(legacyLabelId)?.stamp;
    if (STAMP_IDS.includes(stamp)) return `journalinator:stamp-${stamp}`;
    return stampDefault()?.definitionId ?? null;
  }

  function currentStampInk(resolved, legacyLabelId) {
    if (resolved?.ink) return stampInkHex(resolved.ink);
    const legacy = legacyStampLabel(legacyLabelId)?.color;
    return stampInkHex(legacy ?? stampDefault()?.ink);
  }

  function currentStampSize(resolved) {
    return stampSize(resolved?.size ?? stampDefault()?.size);
  }

  function selectedStampId(resolved, legacyLabelId) {
    return builtinStampDefinitionId(resolved?.definitionId)
      ?? legacyStampLabel(legacyLabelId)?.stamp
      ?? null;
  }

  /** Complete StampSettings snapshot; every write preserves the fields it does not touch. */
  function stampFields(resolved, patch = {}, legacyLabelId = null) {
    const currentDefinitionId = currentStampDefinitionId(resolved, legacyLabelId);
    const has = key => Object.hasOwn(patch ?? {}, key);
    return {
      enabled: has("enabled") ? patch.enabled === true : resolved?.enabled === true || !!legacyLabelId,
      definitionId: has("definitionId") ? patch.definitionId : currentDefinitionId,
      ink: { type: "literal", value: has("ink")
        ? stampInkHex(patch.ink) : currentStampInk(resolved, legacyLabelId) },
      size: has("size") ? stampSize(patch.size) : currentStampSize(resolved)
    };
  }

  function updateCanonicalStamp(noteId, patch = {}, legacyLabelId = null) {
    const update = host.callbacks?.onUpdateStampAppearance;
    if (typeof update !== "function") return null;
    const fields = stampFields(resolveStampAppearance(noteId), patch, legacyLabelId);
    const context = legacyLabelId ? { legacyLabelId } : {};
    try {
      const result = update(noteId, fields, context);
      if (result && typeof result.catch === "function") result.catch(() => {});
      return result;
    } catch {
      return null;
    }
  }

  function canonicalStampSlot(el) {
    if (!el) return null;
    let svg = el.querySelector(".jn-card-canonical-stamp");
    if (!svg) {
      svg = host.root.ownerDocument.createElementNS(SVG_NS, "svg");
      svg.setAttribute("class", "jn-card-canonical-stamp");
      svg.setAttribute("aria-hidden", "true");
      el.append(svg);
    }
    // Absolute and pointer-inert: the slot never participates in paper measurement, hit
    // testing, selection or resize handles.
    svg.setAttribute("overflow", "visible");
    svg.style.position = "absolute";
    svg.style.left = "0";
    svg.style.top = "0";
    svg.style.width = "100%";
    svg.style.height = "100%";
    svg.style.overflow = "visible";
    svg.style.pointerEvents = "none";
    svg.style.zIndex = "4";
    return svg;
  }

  const stampPreviews = new Map();

  function notePaperColor(noteId) {
    const resolve = host.callbacks?.resolveNoteAppearance;
    if (typeof resolve !== "function") return null;
    try {
      const color = resolve(noteId)?.material?.color;
      const value = typeof color === "string" ? color : color?.value;
      return normalizeHex(value) ?? null;
    } catch {
      return null;
    }
  }

  function repaintStamp(noteId) {
    const note = host.notesById?.get(noteId);
    const el = host.cardEls?.get(noteId);
    if (note && el) paintCanonicalStamp(note, el);
  }

  /** Local-only size preview; the acknowledged write happens on change/end. */
  function previewStampSize(noteId, size) {
    const resolved = resolveStampAppearance(noteId);
    if (!resolved?.definitionId || resolved.enabled !== true) return false;
    stampPreviews.set(noteId, { ...resolved, size: stampSize(size) });
    repaintStamp(noteId);
    return true;
  }

  function cancelStampPreview(noteId) {
    if (!stampPreviews.delete(noteId)) return false;
    repaintStamp(noteId);
    return true;
  }

  function clearStampPreview(noteId) {
    if (!stampPreviews.delete(noteId)) return false;
    repaintStamp(noteId);
    return true;
  }

  function paintCanonicalStamp(note, el, { legacyStamp = false } = {}) {
    const svg = canonicalStampSlot(el);
    if (!svg) return;
    svg.replaceChildren();
    svg.removeAttribute("viewBox");
    delete svg.dataset.stampMissing;
    const actual = resolveStampAppearance(note?._id);
    let preview = stampPreviews.get(note?._id) ?? null;
    if (preview && actual && preview.definitionId === actual.definitionId
        && Number(preview.size) === Number(actual.size)) {
      // The document caught up with the local size preview.
      stampPreviews.delete(note._id);
      preview = null;
    }
    const resolved = preview ?? actual;
    const definitionId = typeof resolved?.definitionId === "string" ? resolved.definitionId : "";
    if (definitionId) svg.dataset.stampDefinition = definitionId;
    else delete svg.dataset.stampDefinition;
    if (!resolved) return;
    // A projected legacy label keeps its current image and stored visual corner unless an
    // explicit local preview (size drag) is being painted.
    if (!preview && (legacyStamp || resolved.legacyLabelId)) return;
    if (resolved.enabled !== true) return;
    if (stampDefinitionUnavailable(resolved)) {
      svg.dataset.stampMissing = "true";
      return;
    }
    if (!resolved.asset?.src || resolved.asset.status === "failed") {
      svg.dataset.stampMissing = "true";
      return;
    }
    const render = stampRenderer();
    if (typeof render !== "function") return;
    const box = host._cardBox(note._id);
    if (!(box.w > 0) || !(box.h > 0)) return;
    // The viewBox is the card box, so the renderer's outward offsets stay visible instead of
    // being clipped to the paper. Canonical stamps always use the fixed bottom-right slot.
    svg.setAttribute("viewBox", `0 0 ${box.w} ${box.h}`);
    let result = null;
    try {
      result = render({
        appearance: resolved,
        slot: { width: box.w, height: box.h, corner: "bottom-right" },
        document: host.root.ownerDocument
      });
    } catch {
      result = null;
    }
    if (!result?.fragment) {
      svg.dataset.stampMissing = "true";
      return;
    }
    if (result.box) {
      // Anchor the viewport itself, not just artwork coordinates in a card-sized SVG.
      // CSS right/bottom then follows the real card even during an in-place resize.
      const stamp=result.box;
      svg.style.left='auto';svg.style.top='auto';
      svg.style.right=`${box.w-stamp.x-stamp.width}px`;
      svg.style.bottom=`${box.h-stamp.y-stamp.height}px`;
      svg.style.width=`${stamp.width}px`;svg.style.height=`${stamp.height}px`;
      svg.setAttribute('viewBox',`${stamp.x} ${stamp.y} ${stamp.width} ${stamp.height}`);
      svg.setAttribute('preserveAspectRatio','xMaxYMax meet');
    }
    svg.append(result.fragment);
  }

  function stampSwatchDefinitions() {
    try {
      return (host.appearance?.definitions?.list?.({ kind: "swatch" }) ?? [])
        .map(definition => ({
          definition,
          color: normalizeHex(definition?.defaults?.color)
        }))
        .filter(entry => entry.color);
    } catch {
      return [];
    }
  }

  function canonicalStampPickerMarkup(resolved, legacyLabelId, options = {}) {
    const escape = value => globalThis.foundry?.utils?.escapeHTML?.(String(value ?? ""))
      ?? String(value ?? "");
    const selected = selectedStampId(resolved, legacyLabelId);
    const ink = currentStampInk(resolved, legacyLabelId);
    const size = currentStampSize(resolved);
    const unavailable = stampDefinitionUnavailable(resolved);
    const stampId = resolved?.definitionId ?? "";
    const hasStamp = !!(selected || (resolved?.enabled === true && stampId) || legacyLabelId);
    const selectedLabel = selected ? t(`JN.Stamp.${selected}`) : "";
    const baseHint = selectedLabel || t("JN.Stamp.Hint");
    const paper = typeof options.paper === "string" && normalizeHex(options.paper)
      ? normalizeHex(options.paper) : "";
    const warning = unavailable ? `
      <div class="jn-stamp-unavailable" role="alert" data-stamp-unavailable="${escape(stampId)}"
        title="${escape(t("JN.Stamp.MissingDefinition", { id: stampId }))}">
        <i class="fa-solid fa-circle-exclamation" aria-hidden="true"></i>
        <span>${escape(t("JN.Stamp.MissingDefinition", { id: stampId }))}</span>
      </div>` : "";
    const artworkUrl = stamp => {
      try { return new URL(stampUrl(stamp), host.root.ownerDocument.baseURI).href; }
      catch { return stampUrl(stamp); }
    };
    const artworkStyle = stamp => `--jn-stamp-url:url(&quot;${escape(artworkUrl(stamp))}&quot;);`
      + ` --jn-stamp-ink:${escape(ink)}`
      + (isAmberStamp(`journalinator:stamp-${stamp}`) ? `;filter:${escape(amberInkFilter(ink))}` : '');
    const artwork = STAMP_IDS.map(stamp => {
      const definitionId = `journalinator:stamp-${stamp}`;
      return `<button type="button" data-stamp-definition="${definitionId}"
        title="${escape(t(`JN.Stamp.${stamp}`))}" aria-label="${escape(t(`JN.Stamp.${stamp}`))}"
        aria-pressed="${stamp === selected}"><span class="jn-stamp-art${isAmberStamp(definitionId) ? ' jn-stamp-art-wax' : ''}" aria-hidden="true"
        style="${artworkStyle(stamp)}"></span></button>`;
    }).join("");
    const swatches = stampSwatchDefinitions().map(({ definition, color }) => {
      const label = definition.labelKey ? t(definition.labelKey) : definition.label ?? definition.id;
      return `<button type="button" data-stamp-swatch="${escape(definition.id)}"
        class="jn-stamp-swatch" title="${escape(label)}" aria-label="${escape(label)}"
        aria-pressed="${color === ink}" style="--jn-swatch:${escape(color)}">
        <span class="jn-stamp-swatch-check" aria-hidden="true">✓</span></button>`;
    }).join("");
    return `
      <div class="jn-canonical-stamp-picker" data-stamp-picker="canonical"
        ${paper ? `style="--jn-stamp-tile-paper:${escape(paper)}"` : ""}>
        <div class="jn-stamp-picker-head">
          <div class="jn-stamp-picker-heading">
            <b>${escape(t("JN.NoteControls.Stamp"))}</b>
            <span class="jn-stamp-hint" data-stamp-hint>${escape(baseHint)}</span>
          </div>
          <button type="button" class="jn-stamp-remove" data-action="remove-stamp"
            ${hasStamp ? "" : "hidden"}>${escape(t("JN.Stamp.Remove"))}</button>
        </div>
        ${warning}
        <div class="jn-stamp-picker" role="group" aria-label="${escape(t("JN.Stamp.Add"))}">
          ${artwork}
        </div>
        <div class="jn-stamp-colors" role="group" aria-label="${escape(t("JN.Appearance.Swatches"))}">
          ${swatches}
        </div>
        <label class="jn-stamp-size-field">
          <span>${escape(t("JN.Selection.Size"))}</span>
          <input type="range" data-stamp-size min="8" max="512" step="1" value="${size}"
            aria-label="${escape(t("JN.Selection.Size"))}">
          <output data-stamp-size-value>${size}</output>
        </label>
      </div>`;
  }

  function openPicker(noteId, trigger) {
    if (!noteId || !trigger) return;
    const menu = host.contextMenu;
    if (menu.classList.contains("jn-stamp-panel") && menu.style.display !== "none"
        && menu.dataset.noteId === noteId) {
      host.contextMenuController?.close?.();
      setExpanded(trigger, false);
      return;
    }
    host.selectionBar.collapseSections();
    host.inspector.closePopover();
    const rect = trigger.getBoundingClientRect();
    host._openContextMenu(rect.left, rect.bottom, { noteId, editStamp: true });
    if (host.rightInspector) {
      setExpanded(trigger, true);
      trigger.setAttribute("aria-haspopup", "dialog");
      menu.classList.add("jn-stamp-panel");
      menu.dataset.noteId = noteId;
      host.rightInspector.element.append(menu);
      host.rightInspector.activate("stamp", {
        panel: menu, trigger, close: () => host.contextMenuController?.close?.()
      });
    }
  }

  return {
    stampColor,
    paintCanonicalStamp,
    openPicker,
    resolveStampAppearance,
    canonicalStampPickerAvailable,
    stampSwatchDefinitions,
    currentStampInk,
    currentStampSize,
    canonicalStampPickerMarkup,
    updateCanonicalStamp,
    previewStampSize,
    cancelStampPreview,
    clearStampPreview,
    notePaperColor,
    stampSize
  };
}
