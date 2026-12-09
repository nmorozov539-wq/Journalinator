/**
 * Canvas inspector controller.
 *
 * Owns the screen-space link/pen toolbar and popovers, the link pen store adapter and the
 * canonical LinkSettings resolution/field/renderer bridge they share. It reads the host's public
 * canvas state (`floatingToolbar`, `floatingPopover`, `floatingToolbarSignature`,
 * `floatingPopoverDismiss`, `floatingPopoverKeydown`, `floatingPopoverReturnFocus`,
 * `floatingPopoverAnchor`, `floatingPopoverId`, `selectedLinkId`, `linksById`, `pinTool`,
 * `readOnly`, `pen`, `previewPath`, `root`, `appearance`, `callbacks`, `notes`) and calls a
 * small, documented set of host seams:
 *
 *   host._syncSelectionBar()             refresh the right-edge note selection bar
 *   host._requestDeleteLink(link)        delete the inspected thread (selection-owned)
 *   host._closeLinkToolbar(options)      deselect/close the link inspector (selection-owned)
 *   host._refreshLinkPreviewStyle()      re-skin a live draw preview after a pen change
 */
import { literalColor, normalizeHex } from "../../appearance/schema.mjs";
import { t } from "../../i18n.mjs";
import { THREAD_PRESETS } from "../../link-thread.mjs";
import {
  applyPenPreset, normalizePen, PEN_STYLE_KEYS, removePenPreset, updatePenStyle
} from "../../link-pen.mjs";
import { LINK_COLOR_SLOTS, normalizeLinkColor } from "../../link-colors.mjs";
import { resolveLinkCosmetics } from "../../presentation.mjs";
import { bindPresetList, renderPresetList } from "../pen-presets-ui.mjs";
import { noteSearchLabel } from "../note-search.mjs";

const LINK_COLOR_OPTIONS = ["", ...LINK_COLOR_SLOTS];
// The runtime may publish full-look link presets later. Until it does, the three approved
// structural looks are synthesized here as sealed presets with theme-neutral literal dyes.
const BUILTIN_LINK_PRESET_DYES = Object.freeze({
  color: { type: "literal", value: "#b85d4d" },
  secondaryColor: { type: "literal", value: "#c7a45e" }
});
const BUILTIN_LINK_PRESET_IDS = Object.freeze(["journalinator:link-fine", "journalinator:link-standard",
  "journalinator:link-double"]);
const LINK_TOOL_GROUPS = Object.freeze({
  thread: { icon: "fa-sliders", label: "JN.Link.Thread" },
  shape: { icon: "fa-wave-square", label: "JN.Link.Shape" },
  material: { icon: "fa-reel", label: "JN.Link.Material" },
  presets: { icon: "fa-book-bookmark", label: "JN.Link.Presets" }
});
const MORE_ACTIONS = Object.freeze({ icon: "fa-ellipsis", label: "JN.Link.MoreActions" });

export function createInspectorController(host) {
  const linkWrites = [];
  let linkWriteBusy = false;
  function drainLinkWrites() {
    if (linkWriteBusy) return;
    const job = linkWrites.shift();
    if (!job) return;
    linkWriteBusy = true;
    let result;
    try { result = host.callbacks.onUpdateLinkAppearance(job.context, job.fields); }
    catch { result = null; }
    if (!result?.then) { linkWriteBusy = false; drainLinkWrites(); return; }
    Promise.resolve(result).catch(() => {}).finally(() => { linkWriteBusy = false; drainLinkWrites(); });
  }

  // --- Canonical link appearance ------------------------------------------------------------
  // The host resolves one LinkSettings value per link. The canvas never resolves a target,
  // reads a setting or substitutes a stored definition ID; when the callback or renderer is
  // absent the legacy thread renderer stays authoritative.

  function linkRenderer() {
    const render = host.appearance?.renderers?.renderLink;
    return typeof render === "function" ? render : null;
  }

  /** Resolve one link's canonical look, or null when the host has not cut this surface over. */
  function resolveLinkAppearance({ noteId, linkId, boardPin = false, link = null }) {
    const resolve = host.callbacks?.resolveLinkAppearance;
    if (typeof resolve !== "function" || !linkRenderer()) return null;
    try {
      const value = resolve({ noteId, linkId, boardPin, link });
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  /** Resolve the current pen style through its canonical look, if the host supplies one. */
  function resolvePenAppearance(style = null) {
    const resolve = host.callbacks?.resolvePenAppearance;
    if (typeof resolve !== "function" || !linkRenderer()) return null;
    try {
      const value = resolve(style ?? getPen().current);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  /** Detached canonical strokes for one path; null means the legacy renderer must paint. */
  function renderCanonicalLink(appearance, path, start = null, end = null) {
    const render = linkRenderer();
    if (!render || !appearance) return null;
    try {
      const result = render({
        appearance, path, start, end, document: host.root.ownerDocument
      });
      return result?.fragment ?? null;
    } catch {
      return null;
    }
  }

  /** The stroke placeholder is replaced by the rendered fragment inside the host group. */
  function canonicalStrokeMount() {
    return `<g class="jn-ap-link-mount"></g>`;
  }

  function canonicalHostMarkup(appearance, strokes) {
    return appearance ? canonicalStrokeMount() : strokes;
  }

  /** Replace a string-built placeholder with the detached renderer output after innerHTML. */
  function mountCanonicalLink(mountHost, appearance, path, start, end, { maskId = null, fallback = null } = {}) {
    const mount = mountHost?.querySelector?.(".jn-ap-link-mount");
    const fragment = renderCanonicalLink(appearance, path, start, end);
    if (!mount) return null;
    if (!fragment) {
      // Optional adapters are trusted, but a thrown renderer must not make a link vanish.
      if (fallback) {
        mount.insertAdjacentHTML("beforebegin", fallback);
        mount.remove();
      }
      return null;
    }
    const group = fragment.firstElementChild;
    if (!group) return null;
    // Host-only state stays on the renderer group: the shared mask and the CSS hooks used by
    // selection/fade/drop-target. Endpoint pins remain siblings and are never masked.
    group.classList.add("jn-link-strokes");
    if (maskId) group.setAttribute("mask", `url(#${maskId})`);
    mount.replaceWith(fragment);
    return group;
  }

  /** Resolved LinkSettings in the human-editable field shape used by the inspector. */
  function canonicalValues(appearance) {
    return {
      materialId: appearance?.materialId ?? "journalinator:link-linen",
      thickness: Number(appearance?.thickness) || 7,
      hang: Number.isFinite(Number(appearance?.hang)) ? Number(appearance.hang) : 0.09,
      color: colorHex(appearance?.color),
      secondaryColor: colorHex(appearance?.secondaryColor),
      pattern: appearance?.pattern ?? "continuous",
      ends: appearance?.ends ?? "standard"
    };
  }

  /** Accepts a resolved hex string or a ColorValue; the inspector always shows a hex. */
  function colorHex(value, fallback = "#000000") {
    if (typeof value === "string") return normalizeHex(value) ?? fallback;
    if (value?.type === "literal") return normalizeHex(value.value) ?? fallback;
    return fallback;
  }

  function canonicalColor(value) {
    if (typeof value === "string") return literalColor(value);
    if (value?.type === "literal") return literalColor(value.value);
    if (value?.type === "swatch") return value;
    if (value?.type === "palette") return value;
    return null;
  }

  /** Only the writable LinkSettings fields cross the callback boundary. */
  function canonicalFields(fields = {}) {
    const output = {};
    if (typeof fields.materialId === "string") output.materialId = fields.materialId;
    if (Number.isFinite(Number(fields.thickness))) output.thickness = Number(fields.thickness);
    if (Number.isFinite(Number(fields.hang))) output.hang = Number(fields.hang);
    if (Object.hasOwn(fields, "color")) {
      const color = canonicalColor(fields.color);
      if (color) output.color = color;
    }
    if (Object.hasOwn(fields, "secondaryColor")) {
      const color = canonicalColor(fields.secondaryColor);
      if (color) output.secondaryColor = color;
    }
    if (["continuous", "interrupted", "alternating"].includes(fields.pattern)) {
      output.pattern = fields.pattern;
    }
    if (["standard", "loose"].includes(fields.ends)) output.ends = fields.ends;
    return output;
  }

  /** Canonical map for the legacy pen store: colors stay slots until a pen write callback exists. */
  function penFieldsFromCanonical(fields = {}) {
    const output = {};
    if (typeof fields.materialId === "string") {
      output.material = /link-double$/.test(fields.materialId) ? "double" : "linen";
    }
    if (Number.isFinite(Number(fields.thickness))) output.thickness = Number(fields.thickness);
    if (Number.isFinite(Number(fields.hang))) output.slack = Number(fields.hang);
    if (["continuous", "interrupted", "alternating"].includes(fields.pattern)) {
      output.pattern = fields.pattern;
    }
    if (["standard", "loose"].includes(fields.ends)) output.ends = fields.ends;
    // Literal colors cannot be represented by the legacy pen slot vocabulary. Keep the current
    // slot rather than silently rewriting an arbitrary dye to a closest slot.
    if (typeof fields.color === "string") output.color = fields.color;
    if (typeof fields.secondaryColor === "string") output.secondaryColor = fields.secondaryColor;
    return output;
  }

  /** Raw saved material ID, used only to keep an unavailable row visible. */
  function storedMaterialId(link) {
    const value = link?.appearance?.values?.link?.materialId;
    return typeof value === "string" && value ? value : null;
  }

  function linkAppearanceContext(link) {
    const boardPin = !!link?.boardPinLink;
    return {
      noteId: boardPin ? null : (link?.sourceId ?? null),
      linkId: link?.id ?? null,
      boardPin,
      link
    };
  }

  function updateCanonicalLink(link, values, fields = {}, context = {}) {
    const update = host.callbacks?.onUpdateLinkAppearance;
    if (typeof update !== "function") return;
    // A canonical write is a complete snapshot: writing one field alone would make the
    // resolver ignore the link's remaining legacy cosmetics.
    const next = { ...(values ?? {}), ...(fields ?? {}) };
    const storedMaterial = storedMaterialId(link);
    if (storedMaterial && !Object.hasOwn(fields ?? {}, "materialId")) {
      next.materialId = storedMaterial;
    }
    const canonical = canonicalFields(next);
    if (!Object.keys(canonical).length) return;
    const previous = linkWrites.at(-1);
    const group = context.historyGroup;
    const job = { context: { ...linkAppearanceContext(link), ...context }, fields: canonical };
    if (group && previous?.context.historyGroup === group && previous.context.linkId === link.id) {
      linkWrites[linkWrites.length - 1] = job;
    } else linkWrites.push(job);
    drainLinkWrites();
  }

  function builtInLinkPresets() {
    const label = id => t(`JN.Link.Preset.${id[0].toUpperCase()}${id.slice(1)}`);
    return ["fine", "standard", "double"].map((id, index) => {
      const style = THREAD_PRESETS[id];
      return {
        id: BUILTIN_LINK_PRESET_IDS[index],
        label: label(id),
        builtIn: true,
        values: {
          link: {
            materialId: style.material === "double"
              ? "journalinator:link-double" : "journalinator:link-linen",
            thickness: style.thickness,
            hang: style.slack,
            color: { ...BUILTIN_LINK_PRESET_DYES.color },
            secondaryColor: { ...BUILTIN_LINK_PRESET_DYES.secondaryColor },
            pattern: "continuous",
            ends: "standard"
          }
        }
      };
    });
  }

  /** Runtime full-look presets plus the three sealed built-ins, without duplicate IDs. */
  function linkPresets() {
    const runtime = host.appearance?.presets?.list?.() ?? [];
    const presets = [];
    const seen = new Set();
    const builtInLabels = new Set();
    for (const preset of runtime) {
      if (!preset?.values?.link || seen.has(preset.id)) continue;
      seen.add(preset.id);
      const builtIn = String(preset.id).startsWith("journalinator:");
      if (builtIn) builtInLabels.add(String(preset.label ?? "").trim().toLowerCase());
      presets.push({
        id: preset.id,
        label: preset.label ?? preset.id,
        builtIn,
        values: preset.values,
        version: preset.version ?? 1,
        unset: Array.isArray(preset.unset) ? preset.unset : []
      });
    }
    for (const preset of builtInLinkPresets()) {
      if (seen.has(preset.id) || builtInLabels.has(preset.label.trim().toLowerCase())) continue;
      seen.add(preset.id);
      presets.unshift(preset);
    }
    return presets;
  }

  function personalLinkPresetId() {
    const userId = String(globalThis.game?.user?.id ?? "local").toLowerCase();
    const prefix = `user-${userId}:link-`;
    let index = 1;
    const used = new Set((host.appearance?.presets?.list?.() ?? []).map(preset => preset?.id));
    while (used.has(`${prefix}${index}`)) index += 1;
    return { id: `${prefix}${index}`, index };
  }

  /**
   * The complete writable LinkSettings already stored on the link, or null when the link only
   * has legacy cosmetics. A preset copies this snapshot; endpoints, geometry, owners and
   * authority never live under `appearance.values.link`.
   */
  function storedLinkPresetValues(link) {
    const stored = link?.appearance?.values?.link;
    if (!stored || typeof stored !== "object") return null;
    const fields = canonicalFields(stored);
    const required = ["materialId", "thickness", "hang", "color", "secondaryColor", "pattern", "ends"];
    return required.every(key => fields[key] !== undefined) ? fields : null;
  }

  // --- Floating contextual toolbar ---------------------------------------------------------
  // Screen-space overlay anchored to the canvas edge, never inside `.jn-world`. It only opens a
  // popover on demand, so selection sync is O(selected) and never builds controls per render.

  function floatingSelection() {
    const link = host.selectedLinkId ? host.linksById.get(host.selectedLinkId) : null;
    if (link) return { kind: "link", link, ids: [], notes: [] };
    return null;
  }

  function syncFloatingToolbar() {
    const selection = floatingSelection();
    const signature = selection
      ? (selection.kind === "link"
        ? `link:${selection.link.id}:${host.readOnly ? 1 : 0}:${selection.link.boardPinLink ? 1 : 0}:`
          + `${Array.isArray(selection.link.pins) ? selection.link.pins.length : 0}:`
          + `${Array.isArray(selection.link.routeAnchors) ? selection.link.routeAnchors.length : 0}`
        : "pen")
      : "none";
    if (signature === host.floatingToolbarSignature) {
      host._syncSelectionBar();
      return;
    }
    host.floatingToolbarSignature = signature;
    closeFloatingPopover();
    if (!selection) {
      host.floatingToolbar.hidden = true;
      host.floatingToolbar.replaceChildren();
      host._syncSelectionBar();
      return;
    }
    host.floatingToolbar.replaceChildren(...floatingButtons(selection));
    host.floatingToolbar.hidden = false;
    host._syncSelectionBar();
  }

  function floatingButton(group, definition, disabled) {
    const label = t(definition.label);
    const button = document.createElement("button");
    button.type = "button";
    button.className = `jn-ft-btn jn-ft-btn-${group}`;
    button.dataset.group = group;
    const accessible = disabled
      ? `${label} — ${t(host.readOnly ? "JN.Toolbar.ReadOnly" : "JN.Toolbar.Disabled")}`
      : label;
    button.setAttribute("aria-label", accessible);
    button.setAttribute("title", accessible);
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-controls", host.floatingPopoverId);
    button.setAttribute("aria-expanded", "false");
    button.disabled = !!disabled;
    button.innerHTML = `<span class="jn-ft-label" aria-hidden="true">${foundry.utils.escapeHTML(label)}</span>`
      + `<i class="fa-regular ${definition.icon}" aria-hidden="true"></i>`;
    if (!disabled) {
      button.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        openFloatingPopover(group, button);
      });
    }
    return button;
  }

  function linkHasMoreActions(link) {
    if (!link || link.boardPinLink) return false;
    const pins = Array.isArray(link.pins) && link.pins.length > 0
      && typeof host.callbacks.onClearThreadPins === "function";
    const routes = Array.isArray(link.routeAnchors) && link.routeAnchors.length > 0
      && typeof host.callbacks.onDetachRouteNote === "function";
    return pins || routes;
  }

  function floatingDeleteButton(link) {
    const label = t("JN.Link.Delete");
    const disabled = !!host.readOnly;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "jn-ft-btn jn-ft-btn-delete";
    button.dataset.group = "delete";
    const accessible = disabled ? `${label} — ${t("JN.Toolbar.ReadOnly")}` : label;
    button.setAttribute("aria-label", accessible);
    button.setAttribute("title", accessible);
    button.disabled = disabled;
    button.innerHTML = `<span class="jn-ft-label" aria-hidden="true">${foundry.utils.escapeHTML(label)}</span>`
      + `<i class="fa-solid fa-trash" aria-hidden="true"></i>`;
    if (!disabled) {
      button.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        host._requestDeleteLink(link);
        host._closeLinkToolbar();
      });
    }
    return button;
  }

  function floatingButtons(selection) {
    if (selection.kind === "link" || selection.kind === "pen") {
      const groups = Object.entries(LINK_TOOL_GROUPS);
      const buttons = groups.map(([group, definition]) =>
        floatingButton(group, definition, host.readOnly));
      if (selection.kind === "link" && linkHasMoreActions(selection.link)) {
        buttons.push(floatingButton("more", MORE_ACTIONS, host.readOnly));
      }
      if (selection.kind === "link") {
        const divider = document.createElement("div");
        divider.className = "jn-ft-divider";
        divider.setAttribute("aria-hidden", "true");
        buttons.push(divider, floatingDeleteButton(selection.link));
      }
      return buttons;
    }
    return [];
  }

  function openFloatingPopover(group, button) {
    const selection = floatingSelection();
    if (!selection) return;
    if (selection.kind === "link" && group === "more" && !linkHasMoreActions(selection.link)) return;
    if (selection.kind === "link" && !LINK_TOOL_GROUPS[group] && group !== "more") return;
    if (host.readOnly) return;

    if (!host.floatingPopover.hidden && host.floatingPopover.dataset.group === group) {
      closeFloatingPopover(); return;
    }
    const targetValue = linkTarget(selection);
    const payload = linkPopover(group, targetValue);
    if (!payload) return;

    closeFloatingPopover();
    const el = host.floatingPopover;
    el.dataset.group = group;
    el.setAttribute("aria-label", payload.title);
    el.innerHTML = `
      <div class="jn-ft-pop-head">
        <b>${foundry.utils.escapeHTML(payload.title)}</b>
      </div>
      <div class="jn-ft-pop-body">${payload.html}</div>
    `;
    el.hidden = false;
    host.floatingPopoverReturnFocus = button;
    host.floatingPopoverAnchor = button;
    button.setAttribute("aria-expanded", "true");
    button.after(el);
    if (host.rightInspector) {
      host.rightInspector.activate("link", {
        panel: el, trigger: button, close: () => closeFloatingPopover()
      });
    } else {
      positionFloatingPopover(button, el);
    }
    payload.bind(el);
    tagPopoverFocus(el);

    const target = el.querySelector(".jn-ft-pop-body select, .jn-ft-pop-body input, .jn-ft-pop-body button");
    if (target) target.focus?.({ preventScroll: true });
    else el.focus?.({ preventScroll: true });

    if (!host.rightInspector) {
      const doc = host.root.ownerDocument;
      host.floatingPopoverDismiss = event => {
        if (host.floatingPopover.hidden) return;
        if (host.floatingPopover.contains(event.target)
            || event.target.closest?.(".jn-floating-toolbar")) return;
        closeFloatingPopover();
      };
      host.floatingPopoverKeydown = event => {
        if (event.key !== "Escape" || host.floatingPopover.hidden) return;
        event.preventDefault();
        event.stopPropagation();
        closeFloatingPopover({ restoreFocus: true });
      };
      doc.addEventListener("pointerdown", host.floatingPopoverDismiss, true);
      doc.addEventListener("keydown", host.floatingPopoverKeydown, true);
    }
  }

  function closeFloatingPopover({ restoreFocus = false } = {}) {
    const doc = host.root.ownerDocument;
    host.rightInspector?.release("link");
    if (host.floatingPopoverDismiss) {
      doc.removeEventListener("pointerdown", host.floatingPopoverDismiss, true);
      host.floatingPopoverDismiss = null;
    }
    if (host.floatingPopoverKeydown) {
      doc.removeEventListener("keydown", host.floatingPopoverKeydown, true);
      host.floatingPopoverKeydown = null;
    }
    const returnFocus = host.floatingPopoverReturnFocus;
    returnFocus?.setAttribute("aria-expanded", "false");
    host.floatingPopoverReturnFocus = null;
    host.floatingPopoverAnchor = null;
    if (!host.floatingPopover.hidden || host.floatingPopover.childElementCount) {
      host.floatingPopover.hidden = true;
      host.floatingPopover.replaceChildren();
      host.floatingPopover.removeAttribute("style");
      delete host.floatingPopover.dataset.group;
    }
    if (restoreFocus && returnFocus?.isConnected) {
      returnFocus.focus({ preventScroll: true });
    }
  }

  /** Gives each popover control a stable key so a rebuild can restore focus to the same field. */
  function tagPopoverFocus(el) {
    const controls = el.querySelectorAll("button, select, input, textarea, a[href]");
    for (const [index, node] of [...controls].entries()) {
      const classes = typeof node.className === "string" ? node.className.trim().split(/\s+/).filter(Boolean) : [];
      const key = `pop-${index}-${classes.join("-") || node.tagName.toLowerCase()}`
        .replace(/[^A-Za-z0-9_-]+/g, "-");
      node.dataset.jnFocusKey = key;
    }
  }

  function positionFloatingPopover(button, el) {
    // In-flow inspector section; bounded by the shared scroll container.
    if (host.rightInspector) { host.rightInspector.positionPanel(button, el); return; }
    const rootRect = host.root.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    const gap = 6;
    const margin = 8;
    const width = Math.max(0, Math.min(230, rootRect.width - margin * 2));
    const heightCap = Math.max(0, Math.min(450, Math.floor(rootRect.height / 2), rootRect.height - margin * 2));
    el.style.removeProperty("max-width");
    el.style.width = `${width}px`;
    el.style.maxWidth = `${width}px`;
    el.style.maxHeight = `${heightCap}px`;
    const popoverRect = el.getBoundingClientRect();
    let left = buttonRect.left - rootRect.left - popoverRect.width - gap;
    left = Math.max(margin, Math.min(left, rootRect.width - popoverRect.width - margin));
    const top = Math.max(margin, Math.min(buttonRect.top - rootRect.top,
      rootRect.height - popoverRect.height - margin));
    el.style.left = `${left}px`;
    el.style.right = "auto";
    el.style.top = `${top}px`;
    el.style.bottom = "auto";
  }

  function selectField({ className, label, options, value, mixed }) {
    const safeLabel = foundry.utils.escapeHTML(label);
    const mixedOption = mixed
      ? `<option value="" selected>${foundry.utils.escapeHTML(t("JN.Toolbar.Mixed"))}</option>` : "";
    const choices = options.map(([option, text]) =>
      `<option value="${foundry.utils.escapeHTML(option)}"${!mixed && option === value ? " selected" : ""}>`
      + `${foundry.utils.escapeHTML(text)}</option>`).join("");
    return `<label class="jn-ft-field"><span>${safeLabel}</span>
      <select class="jn-ft-input ${className}" aria-label="${safeLabel}">${mixedOption}${choices}</select>
    </label>`;
  }

  // --- Link pen -----------------------------------------------------------------------------
  // The pen is the style new threads start with. It lives in a client setting shared by both
  // canvases; when no callback is wired (tests, embedded use) the canvas keeps its own copy.

  function getPen() {
    const stored = host.callbacks.getLinkPen?.();
    if (stored) return normalizePen(stored);
    return normalizePen(host.pen);
  }

  function setPen(pen) {
    host.pen = normalizePen(pen);
    host.callbacks.onLinkPenChange?.(host.pen);
    host._refreshLinkPreviewStyle();
  }

  /** What a right-panel control edits: the selected thread, or the pen when none is selected. */
  function linkTarget(selection) {
    if (selection.kind === "pen") {
      const pen = getPen();
      const canonical = resolvePenAppearance(pen.current);
      if (canonical) {
        const values = canonicalValues(canonical);
        // Colors stay in the legacy slot vocabulary because Stage 3 has no pen write callback;
        // the canonical pen value still drives the live preview.
        values.color = pen.current.color;
        values.secondaryColor = pen.current.secondaryColor;
        return {
          kind: "pen", link: null, canonical: true, legacyColors: true,
          appearance: canonical, values,
          update: fields => setPen(updatePenStyle(
            getPen(), penFieldsFromCanonical(fields)))
        };
      }
      return {
        kind: "pen", link: null, values: { ...pen.current },
        update: fields => setPen(updatePenStyle(getPen(), fields))
      };
    }
    const link = selection.link;
    const canonical = resolveLinkAppearance(linkAppearanceContext(link));
    if (canonical && typeof host.callbacks?.onUpdateLinkAppearance === "function") {
      const values = canonicalValues(canonical);
      return {
        kind: "link", link, canonical: true, appearance: canonical,
        missingMaterialId: (() => {
          const stored = storedMaterialId(link);
          if (!stored) return null;
          const list = host.appearance?.definitions?.list;
          if (typeof list !== "function") return stored;
          return list({ kind: "link-material" })
            .some(definition => definition.id === stored) ? null : stored;
        })(),
        values,
        update: (fields, context) => updateCanonicalLink(link, values, fields, context)
      };
    }
    return {
      kind: "link", link,
      values: { ...resolveLinkCosmetics(link), color: normalizeLinkColor(link.color) },
      update: fields => (link.boardPinLink
        ? host.callbacks.onBoardPinAction?.({ type: "updateLink", linkId: link.id, fields })
        : host.callbacks.onUpdateLink?.(link.sourceId, link.id, fields))
    };
  }

  /**
   * One shared color field. Canonical links accept a literal hex plus registered swatches;
   * legacy links keep their theme-slot vocabulary and never pretend to be arbitrary hex.
   */
  function colorControl({ target, commit, field, labelKey, legacyLabelPrefix }) {
    const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
    const canonical = !!target.canonical && !target.legacyColors;
    if (!canonical) {
      const current = () => target.values[field] ?? "";
      const buttons = LINK_COLOR_OPTIONS.map(slot => {
        const label = t(slot ? `${legacyLabelPrefix}.${slot}` : `${legacyLabelPrefix}.default`);
        return `<button type="button" class="jn-ft-swatch jn-ft-swatch-${slot || "default"}${slot === current() ? " on" : ""}"
          data-jn-link-color-slot="${esc(slot)}" data-field="${esc(field)}" title="${esc(label)}"
          aria-label="${esc(label)}" aria-pressed="${slot === current()}"></button>`;
      }).join("");
      return {
        html: `<div class="jn-ft-color-field" data-jn-link-color-field="${esc(field)}">
          <span class="jn-ft-sub">${esc(t(labelKey))}</span>
          <span class="jn-ft-colors" role="group" aria-label="${esc(t(labelKey))}">${buttons}</span>
          <p class="jn-ft-note">${esc(t("JN.Link.LegacyColorHint"))}</p>
        </div>`,
        bind: el => {
          const root = el.querySelector(`[data-jn-link-color-field="${field}"]`);
          if (!root) return;
          for (const button of root.querySelectorAll("[data-jn-link-color-slot]")) {
            button.onclick = event => {
              event.preventDefault();
              event.stopPropagation();
              const slot = button.dataset.jnLinkColorSlot ?? "";
              commit({ [field]: slot });
              for (const other of root.querySelectorAll("[data-jn-link-color-slot]")) {
                const on = other === button;
                other.classList.toggle("on", on);
                other.setAttribute("aria-pressed", String(on));
              }
            };
          }
        }
      };
    }
    const swatches = swatchDefinitions().map(definition => {
      const color = colorHex(definition?.defaults?.color);
      if (!color) return "";
      const label = definition.label ?? definition.id;
      return `<button type="button" class="jn-ap-color-swatch" data-jn-link-color-swatch="${esc(definition.id)}"
        data-field="${esc(field)}" title="${esc(label)}" aria-label="${esc(label)}"
        style="--jn-ap-swatch-color:${esc(color)};background-color:${esc(color)}"></button>`;
    }).join("");
    return {
      html: `<div class="jn-ft-color-field" data-jn-link-color-field="${esc(field)}">
        <span class="jn-ft-sub">${esc(t(labelKey))}</span>
        <div class="jn-ft-color-row">
          <div class="jn-ap-color-swatches jn-ft-color-swatches" role="group" aria-label="${esc(t(labelKey))}">${swatches}</div>
          <button type="button" class="jn-ft-color-custom" data-jn-link-color-open
            aria-label="${esc(t("JN.Link.CustomColor"))}" title="${esc(t("JN.Link.CustomColor"))}">
            <i class="fa-solid fa-eye-dropper" aria-hidden="true"></i>
          </button>
        </div>
        <div class="jn-ft-color-editor" data-jn-link-color-editor hidden>
          <input type="color" data-jn-link-color-native aria-label="${esc(t(labelKey))}">
          <input type="text" data-jn-link-color-hex maxlength="7" spellcheck="false"
            aria-label="${esc(t("JN.Appearance.Hex"))}">
          <span class="jn-ft-error" data-jn-link-color-error role="alert"></span>
        </div>
      </div>`,
      bind: el => {
        const root = el.querySelector(`[data-jn-link-color-field="${field}"]`);
        if (!root) return;
        const editor = root.querySelector("[data-jn-link-color-editor]");
        const native = root.querySelector("[data-jn-link-color-native]");
        const hex = root.querySelector("[data-jn-link-color-hex]");
        const error = root.querySelector("[data-jn-link-color-error]");
        const open = root.querySelector("[data-jn-link-color-open]");
        const current = () => colorHex(target.values[field], "#000000");
        const setColor = color => {
          root.style.setProperty("--jn-link-color", color);
          if (open) {
            open.style.setProperty("--jn-link-color", color);
            open.style.backgroundColor = color;
          }
          if (native && el.ownerDocument.activeElement !== native) native.value = color;
          if (hex && el.ownerDocument.activeElement !== hex) hex.value = color;
        };
        const sync = () => {
          const color = current();
          setColor(color);
          for (const swatch of root.querySelectorAll("[data-jn-link-color-swatch]")) {
            const definition = swatchDefinitions().find(entry => entry.id === swatch.dataset.jnLinkColorSwatch);
            const on = colorHex(definition?.defaults?.color) === color;
            swatch.classList.toggle("on", on);
            swatch.setAttribute("aria-pressed", String(on));
          }
        };
        const write = next => {
          const color = normalizeHex(next);
          if (!color) {
            if (error) error.textContent = t("JN.Link.HexError");
            return false;
          }
          if (error) error.textContent = "";
          commit({ [field]: literalColor(color) });
          sync();
          return true;
        };
        if (open) {
          open.onclick = event => {
            event.preventDefault();
            event.stopPropagation();
            if (!editor) return;
            editor.hidden = !editor.hidden;
            if (!editor.hidden) {
              const color = current();
              if (native) native.value = color;
              if (hex) hex.value = color;
              try { native?.focus?.({ preventScroll: true }); } catch { /* best effort */ }
            }
          };
        }
        if (native) {
          native.oninput = () => {
            const color = normalizeHex(native.value);
            if (!color) return;
            if (hex && el.ownerDocument.activeElement !== hex) hex.value = color;
            if (error) error.textContent = "";
            setColor(color);
          };
          native.onchange = () => write(native.value);
        }
        if (hex) {
          hex.oninput = () => {
            const color = normalizeHex(hex.value);
            if (!color) {
              if (error) error.textContent = hex.value.trim() ? t("JN.Link.HexError") : "";
              return;
            }
            if (error) error.textContent = "";
            if (native && el.ownerDocument.activeElement !== native) native.value = color;
            setColor(color);
          };
          hex.onchange = () => write(hex.value);
          hex.onblur = () => write(hex.value);
          hex.onkeydown = event => {
            if (event.key !== "Enter" || event.isComposing) return;
            event.preventDefault();
            write(hex.value);
          };
        }
        for (const swatch of root.querySelectorAll("[data-jn-link-color-swatch]")) {
          swatch.onclick = event => {
            event.preventDefault();
            event.stopPropagation();
            const definition = swatchDefinitions().find(entry => entry.id === swatch.dataset.jnLinkColorSwatch);
            write(colorHex(definition?.defaults?.color));
          };
        }
        sync();
      }
    };
  }

  function rangeControl(commit) {
    const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
    const live = true;
    // One commit per distinct value, even when an input event is followed by a change event.
    return (name, label, min, max, step, value, shown, toField) => ({
      title: label,
      html: `<label class="jn-ft-field"><span>${esc(label)}
          <output class="jn-ft-${name}-out">${shown(value)}</output></span>
          <input type="range" class="jn-ft-${name}" min="${min}" max="${max}" step="${step}" value="${value}"
            aria-label="${esc(label)}"></label>`,
      bind: el => {
        const input = el.querySelector(`.jn-ft-${name}`);
        const out = el.querySelector(`.jn-ft-${name}-out`);
        let last = Number(value);
        let historyGroup = {};
        const update = () => {
          const next = Number(input.value);
          out.textContent = shown(next);
          if (next === last) return;
          last = next;
          commit(toField(next), { historyGroup });
        };
        input.oninput = () => {
          const next = Number(input.value);
          out.textContent = shown(next);
          if (live && next !== last) {
            last = next;
            commit(toField(next), { historyGroup });
          }
        };
        input.onchange = () => { update(); historyGroup = {}; };
      }
    });
  }

  function threadPopover(target, commit) {
    const range = rangeControl(commit);
    const thickness = range("thickness", t("JN.Link.Thickness"), 0.8, 15, 0.1,
      Number(target.values.thickness).toFixed(1), value => `${Number(value).toFixed(1)} px`,
      value => ({ thickness: value }));
    const hang = (() => {
      const canonical = !!target.canonical;
      const current = canonical ? Number(target.values.hang) : Number(target.values.slack);
      return range("slack", t("JN.Link.Slack"), 0, 25, 1, Math.round(current * 100),
        value => `${Math.round(Number(value))}%`,
        value => (canonical ? { hang: value / 100 } : { slack: value / 100 }));
    })();
    const color = colorControl({
      target, commit, field: "color", labelKey: "JN.Link.ThreadMainColor", legacyLabelPrefix: "JN.Link.Color"
    });
    return {
      title: t("JN.Link.Thread"),
      html: `<div class="jn-ft-thread">
        ${thickness.html}${hang.html}${color.html}
      </div>`,
      bind: el => { thickness.bind(el); hang.bind(el); color.bind(el); }
    };
  }

  function shapePopover(target, commit) {
    const pattern = selectField({
      className: "jn-ft-pattern", label: t("JN.Link.Pattern"), value: target.values.pattern, mixed: false,
      options: ["continuous", "interrupted", "alternating"]
        .map(value => [value, t(`JN.Link.PatternOption.${value}`)])
    });
    const ends = selectField({
      className: "jn-ft-ends", label: t("JN.Link.Ends"), value: target.values.ends, mixed: false,
      options: ["standard", "loose"].map(value => [value, t(`JN.Link.EndOption.${value}`)])
    });
    const accent = colorControl({
      target, commit, field: "secondaryColor", labelKey: "JN.Link.SecondaryColor",
      legacyLabelPrefix: "JN.Link.Secondary"
    });
    return {
      title: t("JN.Link.Shape"),
      html: `${pattern}<div class="jn-ft-accent" ${target.values.pattern === "alternating" ? "" : "hidden"}>
        ${accent.html}</div>${ends}`,
      bind: el => {
        const accentBox = el.querySelector(".jn-ft-accent");
        el.querySelector(".jn-ft-pattern").onchange = event => {
          if (accentBox) accentBox.hidden = event.target.value !== "alternating";
          commit({ pattern: event.target.value });
          el.querySelector(".jn-ft-pattern").value = event.target.value;
        };
        el.querySelector(".jn-ft-ends").onchange = event => commit({ ends: event.target.value });
        accent.bind(el);
      }
    };
  }

  function linkPopover(group, target) {
    const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
    const values = target.values;
    // Keep the popover's own state truthful between writes: the document round-trip only
    // refreshes the board, never an open popover.
    const commit = (fields, context) => { Object.assign(values, fields); target.update(fields, context); };
    // Sliders update live; all frames in a drag share one appearance Undo group.
    const live = true;
    // One commit per distinct value, even when an input event is followed by a change event.
    const range = (name, label, min, max, step, value, shown, toField) => ({
      title: label,
      html: `<label class="jn-ft-field"><span>${esc(label)}
          <output class="jn-ft-${name}-out">${shown(value)}</output></span>
          <input type="range" class="jn-ft-${name}" min="${min}" max="${max}" step="${step}" value="${value}"
            aria-label="${esc(label)}"></label>`,
      bind: el => {
        const input = el.querySelector(`.jn-ft-${name}`);
        const out = el.querySelector(`.jn-ft-${name}-out`);
        let last = Number(value);
        let historyGroup = {};
        const update = () => {
          const next = Number(input.value);
          out.textContent = shown(next);
          if (next === last) return;
          last = next;
          commit(toField(next), { historyGroup });
        };
        input.oninput = () => {
          const next = Number(input.value);
          out.textContent = shown(next);
          if (live && next !== last) {
            last = next;
            commit(toField(next), { historyGroup });
          }
        };
        input.onchange = () => { update(); historyGroup = {}; };
      }
    });

    if (group === "thread") return threadPopover(target, commit);
    if (group === "shape") return shapePopover(target, commit);
    if (group === "more" || group === "actions") {
      return target.kind === "link" ? linkActionsPopover(target.link) : null;
    }
    if (group === "material") {
      if (target.canonical) return materialPopover(target, commit);
      return {
        title: t("JN.Link.Material"),
        html: selectField({
          className: "jn-ft-material", label: t("JN.Link.Material"), value: values.material, mixed: false,
          options: ["linen", "double"].map(value => [value, t(`JN.Link.MaterialOption.${value}`)])
        }),
        bind: el => {
          el.querySelector(".jn-ft-material").onchange = event => commit({ material: event.target.value });
        }
      };
    }
    if (group === "ends") {
      return {
        title: t("JN.Link.Ends"),
        html: selectField({
          className: "jn-ft-ends", label: t("JN.Link.Ends"), value: values.ends, mixed: false,
          options: ["standard", "loose"].map(value => [value, t(`JN.Link.EndOption.${value}`)])
        }),
        bind: el => {
          el.querySelector(".jn-ft-ends").onchange = event => commit({ ends: event.target.value });
        }
      };
    }
    if (group === "thickness") {
      return range("thickness", t("JN.Link.Thickness"), 0.8, 15, 0.1, values.thickness.toFixed(1),
        value => `${Number(value).toFixed(1)} px`, value => ({ thickness: value }));
    }
    if (group === "slack") {
      const canonical = !!target.canonical;
      const current = canonical ? Number(values.hang) : Number(values.slack);
      return range("slack", t("JN.Link.Slack"), 0, 25, 1, Math.round(current * 100),
        value => `${Math.round(Number(value))}%`,
        value => (canonical ? { hang: value / 100 } : { slack: value / 100 }));
    }
    if (group === "color") {
      const color = colorControl({
        target, commit, field: "color", labelKey: "JN.Link.ThreadMainColor",
        legacyLabelPrefix: "JN.Link.Color"
      });
      return { title: t("JN.Link.Color.default"), html: color.html, bind: color.bind };
    }
    if (group === "pattern") {
      if (target.canonical) {
        return {
          title: t("JN.Link.Pattern"),
          html: selectField({
            className: "jn-ft-pattern", label: t("JN.Link.Pattern"), value: values.pattern, mixed: false,
            options: ["continuous", "interrupted", "alternating"]
              .map(value => [value, t(`JN.Link.PatternOption.${value}`)])
          }),
          bind: el => {
            el.querySelector(".jn-ft-pattern").onchange = event => commit({ pattern: event.target.value });
          }
        };
      }
      const accent = LINK_COLOR_OPTIONS.map(slot => {
        const label = t(slot ? `JN.Link.Secondary.${slot}` : "JN.Link.Secondary.default");
        return `<button type="button" class="jn-ft-swatch jn-ft-swatch-${slot || "default"}${slot === values.secondaryColor ? " on" : ""}"
          data-color="${esc(slot)}" title="${esc(label)}" aria-label="${esc(label)}"
          aria-pressed="${slot === values.secondaryColor}"></button>`;
      }).join("");
      return {
        title: t("JN.Link.Pattern"),
        html: `${selectField({
          className: "jn-ft-pattern", label: t("JN.Link.Pattern"), value: values.pattern, mixed: false,
          options: ["continuous", "interrupted", "alternating"]
            .map(value => [value, t(`JN.Link.PatternOption.${value}`)])
        })}
          <div class="jn-ft-accent" ${values.pattern === "alternating" ? "" : "hidden"}>
            <span class="jn-ft-sub">${esc(t("JN.Link.SecondaryColor"))}</span>
            <span class="jn-ft-colors" role="group" aria-label="${esc(t("JN.Link.SecondaryColor"))}">${accent}</span>
          </div>`,
        bind: el => {
          const accentBox = el.querySelector(".jn-ft-accent");
          el.querySelector(".jn-ft-pattern").onchange = event => {
            accentBox.hidden = event.target.value !== "alternating";
            commit({ pattern: event.target.value });
          };
          el.querySelectorAll(".jn-ft-accent .jn-ft-swatch").forEach(button => {
            button.onclick = () => {
              commit({ secondaryColor: button.dataset.color });
              el.querySelectorAll(".jn-ft-accent .jn-ft-swatch").forEach(other => {
                const on = other === button;
                other.classList.toggle("on", on);
                other.setAttribute("aria-pressed", String(on));
              });
            };
          });
        }
      };
    }
    if (group === "presets") {
      return target.canonical
        ? canonicalPresetsPopover(target, commit)
        : presetsPopover(target, commit);
    }
    return null;
  }

  /** Legacy built-in and saved presets when the canonical link writer is unavailable. */
  function presetsPopover(target, commit) {
    const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
    const builtInLabel = id => t(`JN.Link.Preset.${id.charAt(0).toUpperCase()}${id.slice(1)}`);
    const saveReason = target.kind === "link"
      ? t("JN.Link.PresetSaveUnavailable")
      : t("JN.Link.PresetSaveSelectLink");
    return {
      title: t("JN.Link.Presets"),
      html: `<div class="jn-ft-presets-body"></div>`,
      bind: el => {
        const body = el.querySelector(".jn-ft-presets-body");
        let status = null;
        const draw = () => {
          const pen = getPen();
          body.innerHTML = renderPresetList({
            pen, current: target.values, builtInLabel, t, esc,
            canSave: false, saveReason, status
          });
          bindPresetList(body, {
            apply: id => {
              const next = applyPenPreset({ ...pen, current: target.values }, id).current;
              commit(Object.fromEntries(PEN_STYLE_KEYS.map(key => [key, next[key]])));
              draw();
            },
            rename: async id => {
              const preset = getPen().presets.find(item => item.id === id);
              if (!preset) return;
              const name = await promptLinkPresetName(
                t("JN.Link.PresetRenameTitle"), preset.name);
              if (!name || !body.isConnected) return;
              const next = normalizePen(getPen());
              next.presets = next.presets.map(item => item.id === id ? { ...item, name } : item);
              setPen(next);
              status = { text: t("JN.Link.PresetRenamed"), error: false };
              draw();
            },
            remove: async id => {
              const preset = getPen().presets.find(item => item.id === id);
              if (!preset || !body.isConnected) return;
              const confirmed = await confirmLinkPresetDelete(preset.name);
              if (!confirmed || !body.isConnected) return;
              setPen(removePenPreset(getPen(), id));
              status = { text: t("JN.Link.PresetDeleted"), error: false };
              draw();
            }
          });
        };
        draw();
      }
    };
  }

  // --- Canonical link inspector -------------------------------------------------------------

  function materialDefinitions() {
    try {
      return host.appearance?.definitions?.list?.({ kind: "link-material" }) ?? [];
    } catch {
      return [];
    }
  }

  function swatchDefinitions() {
    try {
      return (host.appearance?.definitions?.list?.({ kind: "swatch" }) ?? [])
        .filter(definition => !definition.provider || definition.provider === "journalinator");
    } catch {
      return [];
    }
  }

  /** Sample appearance for a registered material, keeping the edited link's dye and structure. */
  function sampleMaterialAppearance(definition, target) {
    const resolved = target.appearance ?? {};
    const values = target.values ?? {};
    return {
      ...resolved,
      materialId: definition?.id ?? resolved.materialId ?? "journalinator:link-linen",
      material: definition?.defaults ?? resolved.material ?? null,
      thickness: Number(values.thickness) || Number(resolved.thickness) || 7,
      color: colorHex(values.color, colorHex(resolved.color, "#b85d4d")),
      secondaryColor: colorHex(
        values.secondaryColor, colorHex(resolved.secondaryColor, "#c7a45e")),
      pattern: values.pattern ?? resolved.pattern ?? "continuous",
      ends: values.ends ?? resolved.ends ?? "standard"
    };
  }

  /** Fill one already-sized SVG sample slot with the same renderer used by real links. */
  function fillLinkSample(svg, appearance) {
    if (!svg || !appearance) return;
    const fragment = renderCanonicalLink(
      appearance, "M2 11 Q22 3 42 11",
      { x: 2, y: 11, nx: 1, ny: 0 }, { x: 42, y: 11, nx: -1, ny: 0 });
    if (fragment) svg.append(fragment);
  }

  function materialPopover(target, commit) {
    const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
    // The legacy pen store only represents the two built-in structural recipes;
    // do not offer an extension material that would be silently downgraded.
    const definitions = target.kind === "pen"
      ? materialDefinitions().filter(definition =>
          definition.id === "journalinator:link-linen" || definition.id === "journalinator:link-double")
      : materialDefinitions();
    const current = target.values.materialId;
    const labelFor = definition => {
      if (definition.id === "journalinator:link-linen") return t("JN.Link.MaterialOption.linen");
      if (definition.id === "journalinator:link-double") return t("JN.Link.MaterialOption.double");
      return definition.label ?? definition.id;
    };
    const rows = definitions.map(definition => {
      const label = labelFor(definition);
      return `<label class="jn-ft-material-option">
        <input type="radio" name="jn-ft-link-material" value="${esc(definition.id)}"
          ${definition.id === current ? "checked" : ""}>
        <svg class="jn-ft-material-sample" viewBox="0 0 44 14" width="44" height="14" aria-hidden="true"
          data-material-sample="${esc(definition.id)}"></svg>
        <span>${esc(label)}</span>
      </label>`;
    }).join("");
    const missing = target.missingMaterialId
      ? `<div class="jn-ft-diagnostic" data-material-missing="${esc(target.missingMaterialId)}">
          ${esc(t("JN.Toolbar.Disabled"))} · ${esc(target.missingMaterialId)}</div>`
      : "";
    return {
      title: t("JN.Link.Material"),
      html: `<div class="jn-ft-material-list" role="radiogroup" aria-label="${esc(t("JN.Link.Material"))}">
        ${rows}${missing}</div>`,
      bind: el => {
        for (const holder of el.querySelectorAll("[data-material-sample]")) {
          const definition = definitions.find(entry => entry.id === holder.dataset.materialSample);
          fillLinkSample(holder, sampleMaterialAppearance(definition, target));
        }
        el.querySelectorAll('input[name="jn-ft-link-material"]').forEach(input => {
          input.onchange = () => {
            if (input.checked) commit({ materialId: input.value });
          };
        });
      }
    };
  }

  async function promptLinkPresetName(title, initial = "") {
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    if (typeof DialogV2?.prompt !== "function") return null;
    const escape = value => globalThis.foundry?.utils?.escapeHTML?.(String(value ?? ""))
      ?? String(value ?? "");
    const value = await DialogV2.prompt({
      window: { title },
      content: `<input type="text" name="value" autofocus maxlength="120" value="${escape(initial)}">`,
      render: (_event, dialog) => {
        const input = dialog.element.querySelector('input[name="value"]');
        input?.focus();
        input?.select();
      },
      ok: {
        label: t("JN.Common.OK"),
        callback: (_event, button) => button.form.elements.value.value.trim()
      },
      rejectClose: false
    });
    return typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : null;
  }

  async function confirmLinkPresetDelete(name) {
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    if (typeof DialogV2?.confirm !== "function") return false;
    const escape = value => globalThis.foundry?.utils?.escapeHTML?.(String(value ?? ""))
      ?? String(value ?? "");
    return Boolean(await DialogV2.confirm({
      window: { title: t("JN.Link.PresetDeleteTitle") },
      content: `<p>${escape(t("JN.Link.PresetDeleteConfirm", { name: String(name ?? "") }))}</p>`
    }));
  }

  function canonicalPresetsPopover(target, commit) {
    const esc = text => foundry.utils.escapeHTML(String(text ?? ""));
    const label = text => esc(text);
    const userPrefix = `user-${String(globalThis.game?.user?.id ?? "local").toLowerCase()}:`;
    const row = preset => {
      const personal = !preset.builtIn && String(preset.id).startsWith(userPrefix);
      return `<div class="jn-link-preset-row${personal ? "" : " jn-link-preset-sealed"}"
          data-preset-id="${esc(preset.id)}">
        <button type="button" class="jn-ft-preset jn-ft-link-preset"
          data-jn-link-preset="${esc(preset.id)}"${preset.builtIn ? ' data-sealed="true"' : ""}>
          <svg class="jn-ft-material-sample" viewBox="0 0 44 14" width="44" height="14" aria-hidden="true"
            data-preset-sample="${esc(preset.id)}"></svg>
          <span>${label(preset.label)}</span>
          ${preset.builtIn ? `<small>${esc(t("JN.Appearance.Sealed"))}</small>` : ""}
        </button>
        ${personal ? `<button type="button" class="jn-link-preset-more"
            data-preset-more="${esc(preset.id)}" aria-haspopup="menu" aria-expanded="false"
            aria-label="${esc(t("JN.Link.PresetMoreActions"))}"
            title="${esc(t("JN.Link.PresetMoreActions"))}">\u22ef</button>
          <div class="jn-link-preset-actions" role="menu" hidden>
            <button type="button" role="menuitem" class="jn-link-preset-rename"
              data-preset-rename="${esc(preset.id)}">${esc(t("JN.Link.PresetRename"))}</button>
            <button type="button" role="menuitem" class="jn-link-preset-delete"
              data-preset-delete="${esc(preset.id)}">${esc(t("JN.Link.PresetDelete"))}</button>
          </div>` : ""}
      </div>`;
    };
    return {
      title: t("JN.Link.Presets"),
      html: `<div class="jn-ft-presets-body"></div>`,
      bind: el => {
        const body = el.querySelector(".jn-ft-presets-body");
        const service = host.appearance?.presets;
        const register = service?.register;
        const hasLink = target.kind === "link" && Boolean(target.link?.id);
        const canSave = hasLink && typeof register === "function";
        const saveReason = !hasLink
          ? t("JN.Link.PresetSaveSelectLink")
          : typeof register !== "function" ? t("JN.Link.PresetSaveUnavailable") : "";
        let status = null;
        const statusMarkup = () => status
          ? `<div class="jn-link-preset-status${status.error ? " is-error" : ""}"
              role="status" aria-live="polite" data-error="${status.error ? "true" : "false"}">${esc(status.text)}</div>`
          : "";
        const setStatus = (key, { error = false } = {}) => {
          status = { text: t(key), error };
          if (body.isConnected) draw();
        };
        const closeMenus = except => {
          body.querySelectorAll(".jn-link-preset-actions").forEach(actions => {
            if (actions === except) return;
            actions.hidden = true;
            actions.closest(".jn-link-preset-row")?.querySelector("[data-preset-more]")
              ?.setAttribute("aria-expanded", "false");
          });
        };
        const savePreset = async () => {
          if (!hasLink || typeof register !== "function") {
            setStatus("JN.Link.PresetSaveUnavailable", { error: true });
            return;
          }
          const name = body.querySelector(".jn-link-preset-name")?.value.trim().slice(0, 120);
          if (!name || !body.isConnected) return;
          const stored = storedLinkPresetValues(host.linksById.get(target.link.id) ?? target.link);
          if (!stored) {
            setStatus("JN.Link.PresetSaveNoStored", { error: true });
            return;
          }
          const { id } = personalLinkPresetId();
          const preset = {
            version: 1,
            id,
            label: name,
            values: { link: stored },
            unset: []
          };
          try {
            await register(preset, { persist: true });
            if (!body.isConnected) return;
            setStatus("JN.Link.PresetSaved");
          } catch {
            setStatus("JN.Link.PresetSaveFailed", { error: true });
          }
        };
        const renamePreset = async preset => {
          if (!preset || typeof register !== "function") return;
          const name = await promptLinkPresetName(
            t("JN.Link.PresetRenameTitle"), String(preset.label ?? preset.id));
          if (!name || !body.isConnected) return;
          try {
            await register({
              version: preset.version ?? 1,
              id: preset.id,
              label: name,
              values: preset.values,
              unset: preset.unset ?? []
            }, { persist: true });
            if (!body.isConnected) return;
            status = { text: t("JN.Link.PresetRenamed"), error: false };
            draw();
          } catch {
            setStatus("JN.Link.PresetRenameFailed", { error: true });
          }
        };
        const deletePreset = async preset => {
          if (!preset || typeof service?.remove !== "function") {
            setStatus("JN.Link.PresetDeleteFailed", { error: true });
            return;
          }
          const confirmed = await confirmLinkPresetDelete(preset.label ?? preset.id);
          if (!confirmed || !body.isConnected) return;
          try {
            const removed = await service.remove(preset.id);
            if (!body.isConnected) return;
            status = {
              text: t(removed === true ? "JN.Link.PresetDeleted" : "JN.Link.PresetDeleteFailed"),
              error: removed !== true
            };
            draw();
          } catch {
            setStatus("JN.Link.PresetDeleteFailed", { error: true });
          }
        };
        const draw = () => {
          const presets = linkPresets();
          const builtIns = presets.filter(preset => preset.builtIn);
          const personal = presets.filter(preset => !preset.builtIn);
          const matches = preset => {
            const fields = canonicalValues(preset.values.link);
            const current = canonicalValues(target.values);
            return Object.keys(fields).every(key => fields[key] === current[key]);
          };
          const selected = presets.find(matches);
          body.innerHTML = `
            <p class="jn-link-preset-current">${esc(t("JN.Link.CurrentPreset"))}: ${esc(selected?.label ?? t("JN.Link.Custom"))}</p>
            <div class="jn-ft-presets-built-in">${builtIns.map(row).join("")}</div>
            ${personal.length ? `<div class="jn-ft-sub">${esc(t("JN.Link.PresetsMine"))}</div>
              <div class="jn-ft-presets-mine">${personal.map(row).join("")}</div>` : ""}
            <details class="jn-compact-group jn-ft-preset-save-row"><summary>${esc(t("JN.Link.SaveAsPreset"))}</summary>
              <label class="jn-compact-field">${esc(t("JN.Link.PresetNameTitle"))}<input type="text" class="jn-link-preset-name" maxlength="120" aria-label="${esc(t("JN.Link.PresetNameTitle"))}" ${canSave ? "" : "disabled"}></label>
              <button type="button" class="jn-ft-preset-save jn-link-preset-save"
                data-jn-link-save-preset ${canSave ? "" : "disabled"}
                ${!canSave && saveReason ? `title="${esc(saveReason)}"` : ""}>${esc(t("JN.Common.Save"))}</button>
              ${!canSave && saveReason ? `<span class="jn-link-preset-reason">${esc(saveReason)}</span>` : ""}
            </details>
            ${statusMarkup()}`;
          for (const holder of body.querySelectorAll("[data-preset-sample]")) {
            const preset = presets.find(entry => entry.id === holder.dataset.presetSample);
            if (!preset) continue;
            const values = preset.values.link;
            const definition = materialDefinitions()
              .find(entry => entry.id === values.materialId);
            fillLinkSample(holder, {
              ...values,
              material: definition?.defaults ?? null,
              color: colorHex(values.color, "#b85d4d"),
              secondaryColor: colorHex(values.secondaryColor, "#c7a45e")
            });
          }
          for (const button of body.querySelectorAll("[data-jn-link-preset]")) {
            const on = button.dataset.jnLinkPreset === selected?.id;
            button.classList.toggle("on", on);
            button.setAttribute("aria-pressed", String(on));
            button.onclick = () => {
              const preset = presets.find(entry => entry.id === button.dataset.jnLinkPreset);
              if (!preset) return;
              commit(canonicalFields(preset.values.link));
              draw();
            };
          }
          for (const button of body.querySelectorAll("[data-preset-more]")) {
            button.onclick = event => {
              event.preventDefault();
              event.stopPropagation();
              const actions = button.closest(".jn-link-preset-row")
                ?.querySelector(".jn-link-preset-actions");
              if (!actions) return;
              const open = actions.hidden;
              closeMenus(actions);
              actions.hidden = !open;
              button.setAttribute("aria-expanded", String(open));
            };
          }
          for (const button of body.querySelectorAll("[data-preset-rename]")) {
            const preset = presets.find(entry => entry.id === button.dataset.presetRename);
            button.onclick = event => {
              event.preventDefault();
              event.stopPropagation();
              renamePreset(preset);
            };
          }
          for (const button of body.querySelectorAll("[data-preset-delete]")) {
            const preset = presets.find(entry => entry.id === button.dataset.presetDelete);
            button.onclick = event => {
              event.preventDefault();
              event.stopPropagation();
              deletePreset(preset);
            };
          }
          const saveButton = body.querySelector("[data-jn-link-save-preset]");
          if (saveButton) saveButton.onclick = savePreset;
        };
        draw();
      }
    };
  }

  /** Per-link non-delete actions: clear free pins and detach routed notes. */
  function linkActionsPopover(initial) {
    const link = initial;
    const extras = link.boardPinLink ? ""
      : `${clearBoardPinsButton(link)}${routeDetachButtons(link)}`;
    return {
      title: t("JN.Link.MoreActions"),
      html: `<div class="jn-ft-actions">${extras}</div>`,
      bind: el => {
        const done = () => closeFloatingPopover();
        const click = (selector, fn) => {
          const button = el.querySelector(selector);
          if (button) button.onclick = () => { fn(); done(); };
        };
        click(".jn-link-clear-pins", () => host.callbacks.onClearThreadPins?.(link.sourceId, link.id));
        el.querySelectorAll(".jn-link-detach").forEach(button => {
          button.onclick = () => {
            host.callbacks.onDetachRouteNote?.(link.sourceId, link.id, button.dataset.routeNoteId, foundry.utils.randomID());
            done();
          };
        });
      }
    };
  }

  /** Clear the free board waypoints when a split is blocked by them; route data is untouched. */
  function clearBoardPinsButton(link) {
    if (typeof host.callbacks.onClearThreadPins !== "function") return "";
    if (!Array.isArray(link.pins) || link.pins.length === 0) return "";
    return `<button type="button" class="jn-ft-action jn-link-clear-pins" title="${t("JN.Route.ClearPins")}">${t("JN.Route.ClearPins")}</button>`;
  }

  /** Optional detach action for each note routed through this thread (Route A waypoint). */
  function routeDetachButtons(link) {
    // Hidden links live in a separate store with their own route policy; only expose the plain
    // shared detach operation here rather than guessing at vault authority. Local/private
    // canvases have no route callback and therefore offer no false affordance.
    if (typeof host.callbacks.onDetachRouteNote !== "function") return "";
    const routed = Array.isArray(link.routeAnchors) ? link.routeAnchors : [];
    return routed.map(entry => {
      const note = host.notes.find(item => item._id === entry?.noteId);
      // The page name is an internal storage id in schema v2. Label the action with the same
      // derived title/excerpt every other surface uses, never `note.name` or the removed
      // `system.label`.
      const name = note ? noteSearchLabel(note) : "";
      const suffix = name ? ` · ${foundry.utils.escapeHTML(name)}` : "";
      return `<button type="button" class="jn-ft-action jn-link-detach" data-route-note-id="${foundry.utils.escapeHTML(String(entry?.noteId ?? ""))}"
        title="${t("JN.Route.Detach")}">${t("JN.Route.Detach")}${suffix}</button>`;
    }).join("");
  }

  return {
    syncFloatingToolbar,
    closePopover: closeFloatingPopover,
    positionPopover: positionFloatingPopover,
    getPen,
    setPen,
    resolveLinkAppearance,
    resolvePenAppearance,
    canonicalHostMarkup,
    mountCanonicalLink,
    linkAppearanceContext,
    canonicalValues,
    renderCanonicalLink,
    linkTarget,
    linkPopover,
    updateCanonicalLink
  };
}
