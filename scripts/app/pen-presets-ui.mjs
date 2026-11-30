import { THREAD_PRESET_IDS, clampThreadSlack, threadPath } from "../link-thread.mjs";
import { builtInPresets, sameStyle } from "../link-pen.mjs";
import { renderLink } from "../appearance/render/link.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * The right-panel Link inspector's preset list: built-in presets, the player's saved presets
 * (with delete) and a "save current look" row. The toolbar uses the selection-only helpers
 * below instead. Pure markup plus one binder.
 */

const summary = (style, t) => {
  const material = t(`JN.Link.MaterialOption.${style.material}`);
  return `${material} · ${Number(style.thickness).toFixed(1)} px · ${Math.round(style.slack * 100)}%`;
};

export function renderPresetList({ pen, current, builtInLabel, t, esc }) {
  const row = (preset, name, removable) => {
    const on = sameStyle(preset.style, current)
      || (preset.builtIn && sameStyle({ ...current, ...preset.style, color: current.color, secondaryColor: current.secondaryColor,
        pattern: preset.style.pattern, ends: preset.style.ends }, current));
    return `<div class="jn-ft-preset-row${on ? " on" : ""}">
      <button type="button" class="jn-ft-preset" data-preset="${esc(preset.id)}"
        title="${esc(summary(preset.style, t))}" aria-pressed="${on}">${esc(name)}</button>
      ${removable ? `<button type="button" class="jn-ft-preset-delete" data-delete="${esc(preset.id)}"
        title="${esc(t("JN.Link.PresetDelete"))}" aria-label="${esc(t("JN.Link.PresetDelete"))}">✕</button>` : ""}
    </div>`;
  };
  const builtIns = builtInPresets().filter(preset => THREAD_PRESET_IDS.includes(preset.id))
    .map(preset => row(preset, builtInLabel(preset.id), false)).join("");
  const mine = pen.presets.map(preset => row({ ...preset, builtIn: false }, preset.name, true)).join("");
  return `
    <div class="jn-ft-presets" role="group" aria-label="${esc(t("JN.Link.Presets"))}">${builtIns}</div>
    ${mine ? `<div class="jn-ft-sub">${esc(t("JN.Link.PresetsMine"))}</div>
      <div class="jn-ft-presets jn-ft-presets-mine">${mine}</div>` : ""}
    <div class="jn-ft-save">
      <input type="text" class="jn-ft-preset-name" maxlength="40"
        placeholder="${esc(t("JN.Link.PresetName"))}" aria-label="${esc(t("JN.Link.PresetName"))}">
      <button type="button" class="jn-ft-preset-save">${esc(t("JN.Link.PresetSave"))}</button>
    </div>`;
}

export function bindPresetList(host, { apply, save, remove }) {
  host.querySelectorAll(".jn-ft-preset").forEach(button => {
    button.onclick = () => apply(button.dataset.preset);
  });
  host.querySelectorAll(".jn-ft-preset-delete").forEach(button => {
    button.onclick = () => remove(button.dataset.delete);
  });
  const name = host.querySelector(".jn-ft-preset-name");
  const commit = () => {
    const value = name.value.trim();
    if (!value) { name.focus?.(); return; }
    save(value);
  };
  host.querySelector(".jn-ft-preset-save").onclick = commit;
  name.onkeydown = event => {
    // Enter saves; keys typed here must not reach the canvas shortcuts (Backspace deletes).
    event.stopPropagation();
    if (event.key === "Enter") { event.preventDefault(); commit(); }
  };
}

/**
 * Short sample curve for the toolbar picker. The chord is fixed inside the
 * preview viewBox; only the sag follows the preset's clamped hang/slack so a
 * 0–25% link can never leave the tile.
 */
export function linkStylePreviewGeometry(style) {
  const start = { x: 12, y: 12 };
  const end = { x: 88, y: 12 };
  return threadPath(start, end, undefined, clampThreadSlack(style?.slack));
}

function presetIsCurrent(preset, current) {
  return sameStyle(preset.style, current)
    || (preset.builtIn && sameStyle({
      ...current,
      ...preset.style,
      color: current.color,
      secondaryColor: current.secondaryColor,
      pattern: preset.style.pattern,
      ends: preset.style.ends
    }, current));
}

function linkStyleRow(doc, {
  preset, name, current, t, resolveAppearance
}) {
  const on = presetIsCurrent(preset, current);
  const button = doc.createElement("button");
  button.type = "button";
  button.className = "jn-link-style-row";
  button.dataset.preset = preset.id;
  button.setAttribute("aria-pressed", on ? "true" : "false");
  button.title = summary(preset.style, t);

  const preview = doc.createElement("span");
  preview.className = "jn-link-style-preview";
  preview.setAttribute("aria-hidden", "true");
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "jn-link-style-svg");
  svg.setAttribute("viewBox", "0 0 100 44");
  svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
  svg.setAttribute("focusable", "false");
  try {
    // Built-ins keep the player's current dye, so preview exactly what applying
    // the row will produce instead of always showing the default palette.
    const previewStyle = preset.builtIn
      ? { ...preset.style, color: current?.color ?? "", secondaryColor: current?.secondaryColor ?? "" }
      : preset.style;
    const appearance = resolveAppearance?.(previewStyle);
    if (appearance) {
      const geometry = linkStylePreviewGeometry(previewStyle);
      const rendered = renderLink({
        appearance,
        path: geometry.path,
        start: geometry.start,
        end: geometry.end,
        document: doc
      });
      if (rendered?.fragment) svg.append(rendered.fragment);
    }
  } catch {
    // A failed preview never blocks selecting the style.
  }
  preview.append(svg);

  const label = doc.createElement("span");
  label.className = "jn-link-style-name";
  label.textContent = name;
  const check = doc.createElement("span");
  check.className = "jn-link-style-check";
  check.setAttribute("aria-hidden", "true");
  check.textContent = on ? "\u2713" : "";
  button.append(preview, label, check);
  return button;
}

/**
 * Toolbar Link style list: selection-only built-in and personal rows. Each row
 * paints through the canonical renderLink adapter; no save/delete controls.
 */
export function renderLinkStyleList({
  pen, current, builtInLabel, t, resolveAppearance
} = {}) {
  const doc = globalThis.document;
  const list = doc.createElement("div");
  list.className = "jn-link-style-list";
  list.setAttribute("role", "group");
  list.setAttribute("aria-label", t("JN.Pen.Styles"));
  for (const preset of builtInPresets().filter(item => THREAD_PRESET_IDS.includes(item.id))) {
    list.append(linkStyleRow(doc, {
      preset,
      name: builtInLabel(preset.id),
      current,
      t,
      resolveAppearance
    }));
  }
  for (const preset of pen.presets) {
    list.append(linkStyleRow(doc, {
      preset: { ...preset, builtIn: false },
      name: preset.name,
      current,
      t,
      resolveAppearance
    }));
  }
  return list;
}

/** Clicking a row applies that style once; the menu itself owns no preset writes. */
export function bindLinkStyleList(host, { apply } = {}) {
  host.querySelectorAll(".jn-link-style-row").forEach(button => {
    button.onclick = () => apply?.(button.dataset.preset);
  });
}
