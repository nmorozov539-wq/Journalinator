/**
 * Toolbar Link style flyout.
 *
 * One large live preview painted with the canonical thread renderer, built-in
 * styles, personal presets and the shared fine-tune controls. Hover and keyboard
 * focus only change the preview; leaving the control restores the active style.
 * Colour remains a theme-slot choice so a theme change recolors every link.
 */
import { renderLink } from "../appearance/render/link.mjs";
import {
  applyPenPreset, builtInPresets, MAX_PEN_PRESETS, normalizePen,
  normalizePenStyle, removePenPreset, renamePenPreset, sameStyle, savePenPreset
} from "../link-pen.mjs";
import { getLinkPen, setLinkPen } from "../pen-store.mjs";
import { THREAD_PRESET_IDS, threadPath } from "../link-thread.mjs";
import { LINK_COLOR_SLOTS } from "../link-colors.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";
const SLOT_LABEL_KEYS = Object.freeze({
  "": "JN.Link.Color.default",
  link1: "JN.Link.Color.link1",
  link2: "JN.Link.Color.link2",
  link3: "JN.Link.Color.link3"
});
const ACCENT_LABEL_KEYS = Object.freeze({
  "": "JN.Link.Secondary.default",
  link1: "JN.Link.Secondary.link1",
  link2: "JN.Link.Secondary.link2",
  link3: "JN.Link.Secondary.link3"
});

function escapeHTML(value) {
  return globalThis.foundry?.utils?.escapeHTML?.(String(value ?? "")) ?? String(value ?? "");
}

function styleSummary(style, t) {
  const material = t(`JN.Link.MaterialOption.${style.material === "double" ? "double" : "linen"}`);
  return `${material} · ${Number(style.thickness).toFixed(1)} px · ${Math.round(style.slack * 100)}%`;
}

function builtinStyle(preset, current) {
  return normalizePenStyle({
    ...preset.style,
    color: current.color,
    secondaryColor: current.secondaryColor,
    pattern: "continuous",
    ends: "standard"
  });
}

/** Built-in identity checks structure only; colours belong to the theme slots. */
function matchesBuiltin(style, preset) {
  const current = normalizePenStyle(style);
  return current.material === preset.style.material
    && Math.abs(current.thickness - preset.style.thickness) < 0.05
    && Math.abs(current.slack - preset.style.slack) < 0.005
    && current.pattern === "continuous"
    && current.ends === "standard";
}

export function createLinkPenPanel({ panel, t, resolveAppearance }) {
  let ui = { fine: false, renaming: null, renameDraft: "", confirming: null, status: null, hover: null };
  let bound = false;

  const pen = () => normalizePen(getLinkPen());
  const store = next => setLinkPen(next);

  function matchPreset(current) {
    const state = pen();
    const personal = state.presets.find(preset => sameStyle(preset.style, current));
    if (personal) return { type: "personal", preset: personal };
    for (const preset of builtInPresets().filter(item => THREAD_PRESET_IDS.includes(item.id))) {
      if (matchesBuiltin(current, preset)) return { type: "builtin", preset };
    }
    return null;
  }

  function previewStyle() {
    if (ui.hover) return ui.hover.style;
    return pen().current;
  }

  function colorForSlot(slot, accent = false) {
    try {
      const style = { ...pen().current, [accent ? "secondaryColor" : "color"]: slot };
      const appearance = resolveAppearance?.(style);
      const hex = accent ? appearance?.secondaryColor : appearance?.color;
      if (typeof hex === "string" && /^#[0-9a-f]{6}$/i.test(hex)) return hex;
    } catch {
      // Fall through to the theme-slot CSS variable.
    }
    if (!slot) return accent ? "var(--jn-link-2, #d6a45c)" : "var(--jn-link-1, #6e0d02)";
    return `var(--jn-link-${slot.slice(-1)}, ${accent ? "#d6a45c" : "#a393f2"})`;
  }

  function previewName(style) {
    if (ui.hover) return ui.hover.name;
    const current = pen().current;
    const match = matchPreset(current);
    if (match?.type === "personal") return match.preset.name;
    if (match?.type === "builtin") return t(`JN.Link.Preset.${match.preset.id.charAt(0).toUpperCase()}${match.preset.id.slice(1)}`);
    return t("JN.Link.Custom");
  }

  function paintPreview() {
    const host = panel.querySelector(".jn-link-pen-preview");
    const label = panel.querySelector(".jn-link-pen-preview-label");
    if (!host) return;
    const style = previewStyle();
    host.replaceChildren();
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 280 80");
    svg.setAttribute("width", "100%");
    svg.setAttribute("height", "80");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", t("JN.Link.ActiveStyle"));
    try {
      const geometry = threadPath({ x: 22, y: 16 }, { x: 258, y: 16 }, undefined, style.slack);
      const appearance = resolveAppearance?.(style);
      if (appearance) {
        const rendered = renderLink({
          appearance,
          path: geometry.path,
          start: geometry.start,
          end: geometry.end,
          document: panel.ownerDocument
        });
        if (rendered?.fragment) svg.append(rendered.fragment);
      }
      for (const point of [{ x: 22, y: 16 }, { x: 258, y: 16 }]) {
        const pin = document.createElementNS(SVG_NS, "circle");
        pin.setAttribute("cx", String(point.x));
        pin.setAttribute("cy", String(point.y));
        pin.setAttribute("r", "5");
        pin.setAttribute("fill", "#3b82d6");
        pin.setAttribute("stroke", "#b08d57");
        pin.setAttribute("stroke-width", "2");
        svg.append(pin);
      }
    } catch {
      // A failed preview never blocks editing the pen.
    }
    host.append(svg);
    if (label) label.textContent = `${previewName(style)} · ${styleSummary(style, t)}`;
  }

  function actionMarkup(match) {
    if (ui.renaming && match?.type === "personal") {
      return `<input type="text" class="jn-pen-rename-input" maxlength="40"
          value="${escapeHTML(ui.renameDraft)}" aria-label="${escapeHTML(t("JN.Link.PresetName"))}">
        <button type="button" class="jn-inline-action" data-pen-action="rename-save">${escapeHTML(t("JN.Common.Save"))}</button>
        <button type="button" class="jn-inline-action" data-pen-action="rename-cancel">${escapeHTML(t("JN.Common.Cancel"))}</button>`;
    }
    if (ui.confirming && match?.type === "personal") {
      return `<span>${escapeHTML(t("JN.Link.DeleteConfirmShort", { name: match.preset.name }))}</span>
        <button type="button" class="jn-inline-action is-danger" data-pen-action="delete-confirm">${escapeHTML(t("JN.Common.Delete"))}</button>
        <button type="button" class="jn-inline-action" data-pen-action="delete-cancel">${escapeHTML(t("JN.Common.Cancel"))}</button>`;
    }
    if (match?.type === "personal" && !ui.renaming && !ui.confirming) {
      return `<button type="button" class="jn-inline-action" data-pen-action="rename">${escapeHTML(t("JN.Link.PresetRename"))}</button>
        <button type="button" class="jn-inline-action is-danger" data-pen-action="delete">${escapeHTML(t("JN.Common.Delete"))}</button>`;
    }
    return "";
  }

  function segment(name, options, current) {
    return `<div class="jn-pen-segment" role="group" aria-label="${escapeHTML(t(`JN.Link.${name}`))}">
      ${options.map(([value, label]) => `<button type="button" data-pen-${name.toLowerCase()}="${escapeHTML(value)}"
        aria-pressed="${current === value}">${escapeHTML(label)}</button>`).join("")}
    </div>`;
  }

  function render() {
    const state = pen();
    ui.hover = null;
    const current = state.current;
    const match = matchPreset(current);
    const personal = match?.type === "personal" ? match.preset : null;
    const builtins = builtInPresets().filter(preset => THREAD_PRESET_IDS.includes(preset.id));
    const colors = ["", ...LINK_COLOR_SLOTS];
    panel.innerHTML = `
      <div class="jn-popover-title">
        <b>${escapeHTML(t("JN.Pen.Title"))}</b>
        <small>${escapeHTML(t("JN.Link.PenForNew"))}</small>
      </div>
      <div class="jn-link-pen-preview-wrap">
        <div class="jn-link-pen-preview"></div>
        <span class="jn-link-pen-preview-label"></span>
      </div>
      <p class="jn-hint">${escapeHTML(t("JN.Link.WheelHint"))}</p>
      <div class="jn-find-label jn-pen-label">
        <span>${escapeHTML(t("JN.Pen.Styles"))}</span>
        <span class="jn-pen-style-state">${escapeHTML(match ? "" : t("JN.Link.Custom"))}</span>
      </div>
      <div class="jn-pen-builtins" role="group" aria-label="${escapeHTML(t("JN.Link.BuiltinGroup"))}">
        ${builtins.map(preset => `<button type="button" class="jn-pen-builtin" data-pen-builtin="${preset.id}"
          data-pen-hover="${preset.id}" aria-pressed="${match?.type === "builtin" && match.preset.id === preset.id}">
          ${escapeHTML(t(`JN.Link.Preset.${preset.id.charAt(0).toUpperCase()}${preset.id.slice(1)}`))}</button>`).join("")}
      </div>
      <div class="jn-find-label jn-pen-label">
        <span>${escapeHTML(t("JN.Link.Mine"))}</span>
        <span class="jn-pen-mine-actions">${actionMarkup(match)}</span>
      </div>
      <div class="jn-pen-mine" role="group" aria-label="${escapeHTML(t("JN.Link.PresetsMine"))}">
        ${state.presets.map(preset => `<button type="button" class="jn-pen-chip"
          data-pen-personal="${escapeHTML(preset.id)}" data-pen-hover="${escapeHTML(preset.id)}"
          aria-pressed="${personal?.id === preset.id}">${escapeHTML(preset.name)}</button>`).join("")}
        <button type="button" class="jn-pen-chip jn-pen-save" data-pen-action="save"
          ${personal || state.presets.length >= MAX_PEN_PRESETS ? "disabled" : ""}
          title="${escapeHTML(personal ? t("JN.Link.AlreadySaved") : t("JN.Link.SaveCurrent"))}">
          <i class="fa-solid fa-plus" aria-hidden="true"></i> ${escapeHTML(t("JN.Link.SaveCurrent"))}</button>
        ${!state.presets.length ? `<span class="jn-hint">${escapeHTML(t("JN.Link.NoPresets"))}</span>` : ""}
      </div>
      <div class="jn-find-label jn-pen-label"><span>${escapeHTML(t("JN.Link.MainColor"))}</span>
        <span class="jn-pen-color-caption">${escapeHTML(t(SLOT_LABEL_KEYS[current.color] ?? "JN.Link.Color.default"))}</span></div>
      <div class="jn-pen-colors" role="group" aria-label="${escapeHTML(t("JN.Link.MainColor"))}">
        ${colors.map(slot => `<button type="button" class="jn-pen-swatch" data-pen-color="${slot}"
          aria-pressed="${current.color === slot}" aria-label="${escapeHTML(t(SLOT_LABEL_KEYS[slot]))}"
          title="${escapeHTML(t(SLOT_LABEL_KEYS[slot]))}" style="background:${colorForSlot(slot)}"></button>`).join("")}
      </div>
      <div class="jn-find-label jn-pen-label" ${current.pattern === "alternating" ? "" : "hidden"}>
        <span>${escapeHTML(t("JN.Link.SecondaryColor"))}</span>
        <span class="jn-pen-accent-caption">${escapeHTML(t(ACCENT_LABEL_KEYS[current.secondaryColor] ?? "JN.Link.Secondary.default"))}</span>
      </div>
      <div class="jn-pen-colors" role="group" aria-label="${escapeHTML(t("JN.Link.SecondaryColor"))}"
        ${current.pattern === "alternating" ? "" : "hidden"}>
        ${colors.map(slot => `<button type="button" class="jn-pen-swatch" data-pen-accent="${slot}"
          aria-pressed="${current.secondaryColor === slot}" aria-label="${escapeHTML(t(ACCENT_LABEL_KEYS[slot]))}"
          title="${escapeHTML(t(ACCENT_LABEL_KEYS[slot]))}" style="background:${colorForSlot(slot, true)}"></button>`).join("")}
      </div>
      <button type="button" class="jn-pen-fine-toggle" data-pen-action="fine" aria-expanded="${ui.fine}">
        <span>${escapeHTML(t("JN.Link.FineTune"))}</span>
        <i class="fa-solid fa-chevron-${ui.fine ? "up" : "down"}" aria-hidden="true"></i>
      </button>
      <div class="jn-pen-fine" ${ui.fine ? "" : "hidden"}>
        <div class="jn-find-label jn-pen-label"><span>${escapeHTML(t("JN.Link.Thickness"))}</span>
          <span class="jn-pen-thickness-value">${Number(current.thickness).toFixed(1)} px</span></div>
        <input type="range" class="jn-pen-range" data-pen-thickness min="0.8" max="15" step="0.1"
          value="${current.thickness}" aria-label="${escapeHTML(t("JN.Link.Thickness"))}">
        <div class="jn-find-label jn-pen-label"><span>${escapeHTML(t("JN.Link.Slack"))}</span>
          <span class="jn-pen-hang-value">${Math.round(current.slack * 100)}%</span></div>
        <input type="range" class="jn-pen-range" data-pen-hang min="0" max="25" step="1"
          value="${Math.round(current.slack * 100)}" aria-label="${escapeHTML(t("JN.Link.Slack"))}">
        <div class="jn-find-label jn-pen-label"><span>${escapeHTML(t("JN.Link.Material"))}</span></div>
        ${segment("Material", [["linen", t("JN.Link.MaterialOption.linen")], ["double", t("JN.Link.MaterialOption.double")]], current.material)}
        <div class="jn-find-label jn-pen-label"><span>${escapeHTML(t("JN.Link.Pattern"))}</span></div>
        ${segment("Pattern", [
          ["continuous", t("JN.Link.PatternOption.continuous")],
          ["interrupted", t("JN.Link.PatternOption.interrupted")],
          ["alternating", t("JN.Link.PatternOption.alternating")]
        ], current.pattern)}
        <div class="jn-find-label jn-pen-label"><span>${escapeHTML(t("JN.Link.Ends"))}</span></div>
        ${segment("Ends", [["standard", t("JN.Link.EndOption.standard")], ["loose", t("JN.Link.EndOption.loose")]], current.ends)}
      </div>
      <div class="jn-pen-status" role="status" aria-live="polite">${escapeHTML(ui.status?.text ?? "")}</div>
    `;
    panel.querySelector(".jn-pen-status")?.toggleAttribute("hidden", !ui.status?.text);
    paintPreview();
    bindHover();
    if (ui.renaming) panel.querySelector(".jn-pen-rename-input")?.focus?.();
  }

  function setStatus(key, { error = false, args = null } = {}) {
    ui.status = key ? { text: t(key, args ?? undefined), error } : null;
  }

  function hoverFrom(button) {
    if (!button) return null;
    const current = pen().current;
    if (button.dataset.penBuiltin) {
      const preset = builtInPresets().find(item => item.id === button.dataset.penBuiltin);
      if (!preset) return null;
      return {
        name: t(`JN.Link.Preset.${preset.id.charAt(0).toUpperCase()}${preset.id.slice(1)}`),
        style: builtinStyle(preset, current)
      };
    }
    if (button.dataset.penPersonal) {
      const preset = pen().presets.find(item => item.id === button.dataset.penPersonal);
      if (!preset) return null;
      return { name: preset.name, style: preset.style };
    }
    return null;
  }

  function bindHover() {
    panel.querySelectorAll("[data-pen-hover]").forEach(button => {
      button.addEventListener("pointerenter", () => {
        ui.hover = hoverFrom(button);
        paintPreview();
      });
      button.addEventListener("pointerleave", () => {
        ui.hover = null;
        paintPreview();
      });
      button.addEventListener("focus", () => {
        ui.hover = hoverFrom(button);
        paintPreview();
      });
      button.addEventListener("blur", () => {
        ui.hover = null;
        paintPreview();
      });
    });
  }

  function updateStyle(fields) {
    store({ ...pen(), current: normalizePenStyle({ ...pen().current, ...fields }) });
    render();
    paintPreview();
  }

  function bind() {
    if (bound) return;
    bound = true;
    panel.addEventListener("click", event => {
      const builtin = event.target.closest?.("[data-pen-builtin]");
      if (builtin) {
        store(applyPenPreset(pen(), builtin.dataset.penBuiltin));
        ui.status = null;
        render();
        return;
      }
      const personal = event.target.closest?.("[data-pen-personal]");
      if (personal) {
        store(applyPenPreset(pen(), personal.dataset.penPersonal));
        ui.status = null;
        render();
        return;
      }
      const material = event.target.closest?.("[data-pen-material]");
      if (material) { updateStyle({ material: material.dataset.penMaterial }); return; }
      const pattern = event.target.closest?.("[data-pen-pattern]");
      if (pattern) { updateStyle({ pattern: pattern.dataset.penPattern }); return; }
      const ends = event.target.closest?.("[data-pen-ends]");
      if (ends) { updateStyle({ ends: ends.dataset.penEnds }); return; }
      const color = event.target.closest?.("[data-pen-color]");
      if (color) {
        updateStyle({ color: color.dataset.penColor });
        return;
      }
      const accent = event.target.closest?.("[data-pen-accent]");
      if (accent) {
        updateStyle({ secondaryColor: accent.dataset.penAccent });
        return;
      }
      const action = event.target.closest?.("[data-pen-action]")?.dataset.penAction;
      if (!action) return;
      if (action === "save") {
        const existing = pen();
        let name = t("JN.Link.PresetDefaultName");
        let index = 2;
        while (existing.presets.some(preset => preset.name === name)) {
          name = `${t("JN.Link.PresetDefaultName")} ${index}`;
          index += 1;
        }
        const next = savePenPreset(existing, name);
        store(next);
        const saved = next.presets.find(preset => preset.name === name);
        ui.renaming = saved?.id ?? null;
        ui.renameDraft = name;
        ui.confirming = null;
        setStatus("JN.Link.PresetSaved");
        render();
      } else if (action === "rename") {
        const match = matchPreset(pen().current);
        if (match?.type === "personal") {
          ui.renaming = match.preset.id;
          ui.renameDraft = match.preset.name;
          render();
        }
      } else if (action === "rename-save") {
        const input = panel.querySelector(".jn-pen-rename-input");
        const name = input?.value?.trim();
        if (ui.renaming && name) {
          store(renamePenPreset(pen(), ui.renaming, name));
          setStatus("JN.Link.PresetRenamed");
          ui.renaming = null;
          render();
        }
      } else if (action === "rename-cancel") {
        ui.renaming = null;
        render();
      } else if (action === "delete") {
        const match = matchPreset(pen().current);
        if (match?.type === "personal") {
          ui.confirming = match.preset.id;
          render();
        }
      } else if (action === "delete-confirm") {
        if (ui.confirming) store(removePenPreset(pen(), ui.confirming));
        ui.confirming = null;
        setStatus("JN.Link.PresetDeleted");
        render();
      } else if (action === "delete-cancel") {
        ui.confirming = null;
        render();
      } else if (action === "fine") {
        ui.fine = !ui.fine;
        render();
      }
    });
    panel.addEventListener("input", event => {
      if (event.target.matches("[data-pen-thickness]")) {
        store({ ...pen(), current: normalizePenStyle({ ...pen().current, thickness: Number(event.target.value) }) });
        const value = panel.querySelector(".jn-pen-thickness-value");
        if (value) value.textContent = `${Number(pen().current.thickness).toFixed(1)} px`;
        paintPreview();
        return;
      }
      if (event.target.matches("[data-pen-hang]")) {
        store({ ...pen(), current: normalizePenStyle({ ...pen().current, slack: Number(event.target.value) / 100 }) });
        const value = panel.querySelector(".jn-pen-hang-value");
        if (value) value.textContent = `${Math.round(pen().current.slack * 100)}%`;
        paintPreview();
        return;
      }
      if (event.target.matches(".jn-pen-rename-input")) {
        ui.renameDraft = event.target.value;
      }
    });
    panel.addEventListener("keydown", event => {
      if (!event.target.matches?.(".jn-pen-rename-input")) return;
      if (event.key === "Enter") {
        event.preventDefault();
        panel.querySelector('[data-pen-action="rename-save"]')?.click();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        ui.renaming = null;
        render();
      }
    });
  }

  bind();
  return { render, refresh: render, isDirty: () => false };
}

export function mountLinkPenPanel({ panel, t, resolveAppearance }) {
  const controller = createLinkPenPanel({ panel, t, resolveAppearance });
  controller.render();
  return controller;
}
