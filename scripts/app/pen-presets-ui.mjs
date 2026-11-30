import { THREAD_PRESET_IDS, clampThreadSlack, threadPath } from "../link-thread.mjs";
import { builtInPresets, sameStyle } from "../link-pen.mjs";
import { renderLink } from "../appearance/render/link.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * The right-panel Link inspector's legacy preset list: built-in presets, the player's saved
 * presets with a labeled overflow menu, and a separate Save as preset action. The action is
 * disabled here because the canonical panel owns saving a selected link. The toolbar uses the
 * selection-only helpers below instead. Pure markup plus one binder.
 */

const summary = (style, t) => {
  const material = t(`JN.Link.MaterialOption.${style.material}`);
  return `${material} · ${Number(style.thickness).toFixed(1)} px · ${Math.round(style.slack * 100)}%`;
};

export function renderPresetList({
  pen, current, builtInLabel, t, esc, canSave = false, saveReason = "", status = null
}) {
  const row = (preset, name, personal) => {
    const on = sameStyle(preset.style, current)
      || (preset.builtIn && sameStyle({ ...current, ...preset.style, color: current.color, secondaryColor: current.secondaryColor,
        pattern: preset.style.pattern, ends: preset.style.ends }, current));
    return `<div class="jn-ft-preset-row${on ? " on" : ""}${personal ? " jn-link-preset-row" : ""}"
        ${personal ? `data-preset-id="${esc(preset.id)}"` : ""}>
      <button type="button" class="jn-ft-preset" data-preset="${esc(preset.id)}"
        title="${esc(summary(preset.style, t))}" aria-pressed="${on}">${esc(name)}</button>
      ${personal ? `<button type="button" class="jn-link-preset-more" data-preset-more="${esc(preset.id)}"
          aria-haspopup="menu" aria-expanded="false"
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
  const builtIns = builtInPresets().filter(preset => THREAD_PRESET_IDS.includes(preset.id))
    .map(preset => row(preset, builtInLabel(preset.id), false)).join("");
  const mine = pen.presets.map(preset => row({ ...preset, builtIn: false }, preset.name, true)).join("");
  const statusMarkup = status
    ? `<div class="jn-link-preset-status${status.error ? " is-error" : ""}"
        role="status" aria-live="polite" data-error="${status.error ? "true" : "false"}">${esc(status.text)}</div>`
    : "";
  return `
    <div class="jn-ft-presets" role="group" aria-label="${esc(t("JN.Link.Presets"))}">${builtIns}</div>
    ${mine ? `<div class="jn-ft-sub">${esc(t("JN.Link.PresetsMine"))}</div>
      <div class="jn-ft-presets jn-ft-presets-mine">${mine}</div>` : ""}
    <div class="jn-ft-preset-save-row">
      <button type="button" class="jn-ft-preset-save jn-link-preset-save" data-preset-save
        ${canSave ? "" : "disabled"}
        ${!canSave && saveReason ? `title="${esc(saveReason)}"` : ""}>${esc(t("JN.Link.SaveAsPreset"))}</button>
      ${!canSave && saveReason ? `<span class="jn-link-preset-reason">${esc(saveReason)}</span>` : ""}
    </div>
    ${statusMarkup}`;
}

function bindOverflow(host, { rename, remove }) {
  const close = except => {
    host.querySelectorAll(".jn-link-preset-actions").forEach(actions => {
      if (actions === except) return;
      actions.hidden = true;
      actions.closest(".jn-link-preset-row")?.querySelector("[data-preset-more]")
        ?.setAttribute("aria-expanded", "false");
    });
  };
  host.querySelectorAll("[data-preset-more]").forEach(button => {
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      const actions = button.closest(".jn-link-preset-row")?.querySelector(".jn-link-preset-actions");
      if (!actions) return;
      const open = actions.hidden;
      close(actions);
      actions.hidden = !open;
      button.setAttribute("aria-expanded", String(open));
    };
  });
  host.querySelectorAll("[data-preset-rename]").forEach(button => {
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      rename?.(button.dataset.presetRename);
    };
  });
  host.querySelectorAll("[data-preset-delete]").forEach(button => {
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      remove?.(button.dataset.presetDelete);
    };
  });
}

export function bindPresetList(host, { apply, save, rename, remove } = {}) {
  host.querySelectorAll(".jn-ft-preset").forEach(button => {
    button.onclick = () => apply?.(button.dataset.preset);
  });
  bindOverflow(host, { rename, remove });
  const saveButton = host.querySelector("[data-preset-save]");
  if (saveButton && typeof save === "function" && !saveButton.disabled) {
    saveButton.onclick = () => save();
  }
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
