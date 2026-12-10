/**
 * Canvas pin popover controller.
 *
 * Owns the screen-space selected-pin / future-pin appearance dropdown: pin styles,
 * the creator-or-hex colour model, saved colour shortcuts and their local editor.
 * Pin gesture handling stays with the canvas input controller; this module only
 * opens, renders, repositions and closes the surface.
 *
 * Saved colours are per-user shortcuts. Placed pins store the hex value itself and
 * are never repainted by editing or deleting a shortcut. Legacy pins that still
 * store a player id keep resolving that player's live colour until their next
 * authorised edit converts the reference in the appearance bridge.
 */
import { normalizeHex } from "../../appearance/schema.mjs";
import { t } from "../../i18n.mjs";
import {
  addSavedPinColor, getSavedPinColors, MAX_SAVED_PIN_COLORS, removeSavedPinColor,
  updateSavedPinColor
} from "../pin-colors.mjs";
import { PIN_SCREEN_HIT_SIZE } from "./pins.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";
const PIN_STYLE_ORDER = Object.freeze([
  "default", "enamel", "brass", "iron", "wood", "decorative", "wax"
]);

const hexToRgb = hex => {
  const value = normalizeHex(hex) ?? "#8d8d97";
  return [
    parseInt(value.slice(1, 3), 16),
    parseInt(value.slice(3, 5), 16),
    parseInt(value.slice(5, 7), 16)
  ];
};
const rgbToHex = (red, green, blue) => `#${[red, green, blue]
  .map(channel => Math.round(Math.max(0, Math.min(255, channel))).toString(16).padStart(2, "0"))
  .join("")}`;
const rgbToHsv = (red, green, blue) => {
  const r = red / 255, g = green / 255, b = blue / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
  let hue = 0;
  if (delta) {
    if (max === r) hue = ((g - b) / delta) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  return [hue, max ? delta / max : 0, max];
};
const hsvToRgb = (hue, saturation, value) => {
  const channel = offset => {
    const k = (offset + hue / 60) % 6;
    return value - value * saturation * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return [channel(5) * 255, channel(3) * 255, channel(1) * 255];
};
const luminance = hex => {
  const [red, green, blue] = hexToRgb(hex);
  return (0.299 * red + 0.587 * green + 0.114 * blue) / 255;
};
const same = values => values.length > 0 && values.every(value => value === values[0]);
const unique = values => [...new Set(values)];

/** Only the ruby gem artwork (Default/Enamel) is repainted by the renderer. */
function definitionColorable(definition) {
  const artwork = definition?.defaults?.artwork;
  return artwork?.type === "builtin" && (artwork.style === "default" || artwork.style === "enamel");
}

export function createPinPopoverController(host) {
  /**
   * Explicit selected-pin appearance command for host UI (for example a toolbar dropdown).
   * Tapping a pin never calls this automatically; it is opt-in and read-only aware.
   */
  function openAppearance(ref, anchor = null) {
    if (!ref || host.readOnly) return false;
    const pin = [...host.pinLayer.querySelectorAll("[data-pin-ref]")]
      .find(candidate => candidate.dataset.pinRef === ref) ?? anchor;
    const context = host.pins.contextForElement(pin);
    if (!context) return false;
    const resolved = host.pins.resolveAppearance(context);
    if (!resolved) return false;
    return openPopover({
      mode: "pin",
      context,
      contexts: [{ ref, context, resolved, pin }],
      anchor: pin ?? anchor,
      ref,
      resolved
    });
  }

  /** Opens the Pin dropdown for the current selection, or the future-pin default with none. */
  function openDefaults(anchor) {
    if (host.readOnly) return false;
    const refs = host.pins.selectionRefs();
    if (refs.length) return openSelectionAppearance(anchor);
    const resolved = host.pins.resolveDefault();
    if (!resolved) return false;
    return openPopover({
      mode: "default",
      anchor: anchor ?? null,
      resolved
    });
  }

  /** Opens the Pin dropdown for every selected pin ref without altering the selection. */
  function openSelectionAppearance(anchor = null) {
    if (host.readOnly) return false;
    const contexts = [];
    for (const ref of host.pins.selectionRefs()) {
      const pin = [...host.pinLayer.querySelectorAll("[data-pin-ref]")]
        .find(candidate => candidate.dataset.pinRef === ref);
      const context = host.pins.contextForElement(pin);
      if (!context) continue;
      contexts.push({
        ref, context, pin, resolved: host.pins.resolveAppearance(context)
      });
    }
    const display = contexts.find(item => item.resolved)?.resolved ?? null;
    if (!contexts.length || !display) return false;
    return openPopover({
      mode: "pin",
      contexts,
      ref: contexts.length === 1 ? contexts[0].ref : null,
      anchor: anchor ?? contexts[0].pin,
      resolved: display
    });
  }

  // --- Data seams ---------------------------------------------------------------------------

  function pinPopoverDefinitions() {
    const list = host.appearance?.definitions?.list;
    if (typeof list !== "function") return [];
    try {
      const values = list({ kind: "pin" });
      if (!Array.isArray(values)) return [];
      const rank = definition => {
        const style = String(definition?.id ?? "").replace(/^.*:pin-/, "");
        const index = PIN_STYLE_ORDER.indexOf(style);
        return index < 0 ? PIN_STYLE_ORDER.length : index;
      };
      return values
        .filter(definition => definition?.id)
        .sort((left, right) => rank(left) - rank(right)
          || String(left.id).localeCompare(String(right.id)));
    } catch {
      return [];
    }
  }

  function pinDefinitionLabel(definition) {
    if (!definition) return "";
    if (definition.labelKey) return t(definition.labelKey);
    const style = String(definition.id ?? "").replace(/^.*:pin-/, "");
    const key = `JN.Pin.Styles.${style.charAt(0).toUpperCase()}${style.slice(1)}`;
    const localized = t(key);
    if (localized !== key) return localized;
    return String(definition.label ?? definition.id ?? "");
  }

  function pinStoredForContext(context) {
    const resolve = host.callbacks?.resolvePinStored;
    if (typeof resolve !== "function") return null;
    try {
      const value = resolve(context);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  function pinDefaultStored() {
    const resolve = host.callbacks?.resolvePinDefaultStored;
    if (typeof resolve !== "function") return null;
    try {
      const value = resolve();
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  }

  function pinPlayers() {
    let list = null;
    const getPlayers = host.callbacks?.getPinPlayers;
    if (typeof getPlayers === "function") {
      try { list = getPlayers(); } catch { list = null; }
    }
    if (!list) {
      const users = globalThis.game?.users;
      if (users && typeof users[Symbol.iterator] === "function") list = [...users];
      else if (Array.isArray(users?.contents)) list = users.contents;
      else if (Array.isArray(users)) list = users;
    }
    if (list instanceof Map) list = [...list.values()];
    else if (!Array.isArray(list) && Array.isArray(list?.contents)) list = list.contents;
    else if (list && !Array.isArray(list) && typeof list[Symbol.iterator] !== "function") {
      list = Object.values(list);
    }
    const values = Array.isArray(list) ? list : list ? [...list] : [];
    return values
      .map(user => ({
        id: user?.id ?? user?._id ?? "",
        name: user?.name ?? user?.id ?? "",
        color: normalizeHex(user?.color)
      }))
      .filter(user => user.id && user.color);
  }

  // --- Current colour model -----------------------------------------------------------------

  function entryFor(stored, resolved) {
    const color = normalizeHex(stored?.color);
    if (color) return { kind: "explicit", hex: color, legacy: false, stored };
    const playerId = typeof stored?.playerId === "string" && stored.playerId
      ? stored.playerId : null;
    const resolvedColor = normalizeHex(resolved?.playerColor) ?? "#8d8d97";
    if (playerId) {
      return { kind: "explicit", hex: resolvedColor, legacy: true, playerId, stored };
    }
    return { kind: "creator", hex: resolvedColor, stored };
  }

  function pinColorState(state) {
    const entries = state.mode === "default"
      ? [{
          stored: pinDefaultStored(),
          resolved: host.pins.resolveDefault()
        }]
      : (state.contexts ?? []).map(item => ({
          stored: pinStoredForContext(item.context),
          resolved: item.resolved ?? host.pins.resolveAppearance(item.context)
        }));
    const colors = entries.map(entry => entryFor(entry.stored, entry.resolved));
    const definitions = entries.map(entry =>
      entry.stored?.definitionId ?? entry.resolved?.definitionId ?? null);
    const mode = same(colors.map(color => color.kind)) ? colors[0]?.kind ?? "creator" : "mixed";
    const hexes = colors.map(color => color.hex);
    const distinct = unique(hexes);
    const allCreator = mode === "creator";
    const allExplicit = mode === "explicit" && distinct.length === 1;
    const mixed = !allCreator && !allExplicit;
    const allDefinitions = same(definitions);
    const definitionId = allDefinitions ? definitions[0] : null;
    const definition = pinPopoverDefinitions().find(item => item.id === definitionId) ?? null;
    return {
      entries,
      colors,
      mode: mixed ? "mixed" : mode,
      hex: allExplicit ? distinct[0] : (allCreator ? distinct[0] ?? null : null),
      uniqueHexes: distinct,
      creatorColors: unique(colors.filter(color => color.kind === "creator").map(color => color.hex)),
      explicitColors: unique(colors.filter(color => color.kind === "explicit").map(color => color.hex)),
      mixed,
      allCreator,
      allExplicit,
      legacy: colors.some(color => color.legacy),
      definitionId,
      mixedDefinition: !allDefinitions,
      colorable: Boolean(definition && definitionColorable(definition)) && allDefinitions,
      definition
    };
  }

  function pinCardPlayerState(state) {
    const entries = state.mode === "default"
      ? [{
          stored: pinDefaultStored(),
          resolved: host.pins.resolveDefault()
        }]
      : (state.contexts ?? []).map(item => ({
          stored: pinStoredForContext(item.context),
          resolved: item.resolved ?? host.pins.resolveAppearance(item.context)
        }));
    const definitions = [];
    const players = [];
    for (const entry of entries) {
      const stored = entry.stored ?? null;
      definitions.push(stored?.definitionId ?? entry.resolved?.definitionId ?? null);
      players.push(Object.hasOwn(stored ?? {}, "playerId")
        ? stored.playerId
        : (entry.resolved?.playerId ?? null));
    }
    const sameDefinitions = same(definitions);
    const samePlayers = same(players);
    const colorState = pinColorState(state);
    return {
      entries,
      definitionId: sameDefinitions ? definitions[0] : null,
      playerId: samePlayers ? players[0] : null,
      playerColor: colorState.hex,
      mixedDefinition: !sameDefinitions,
      mixedPlayer: colorState.mixed || !samePlayers,
      singleStored: entries.length === 1 ? entries[0].stored ?? null : null,
      resolved: entries[0]?.resolved ?? null,
      colorState
    };
  }

  function pinPreview(definition, current, values = null) {
    const render = host.pins.pinRenderer();
    if (typeof render !== "function") return null;
    const stored = values && typeof values === "object" ? values : null;
    const defaults = definition?.defaults ?? {};
    const playerId = stored && Object.hasOwn(stored, "playerId")
      ? stored.playerId
      : (current?.playerId ?? null);
    const playerColor = normalizeHex(stored?.color)
      ?? (playerId && current?.playerId && playerId !== current.playerId
        ? null : current?.playerColor)
      ?? (playerId ? pinPlayers().find(entry => entry.id === playerId)?.color : null);
    const appearance = {
      definitionId: stored?.definitionId ?? definition?.id ?? current?.definitionId
        ?? "journalinator:pin-enamel",
      playerId,
      ...(playerColor ? { playerColor } : {}),
      artwork: defaults.artwork ?? current?.artwork ?? { type: "builtin", style: "enamel" },
      size: defaults.size ?? current?.size ?? { width: 88, height: 88 },
      attachment: defaults.attachment ?? current?.attachment ?? { x: 0.5, y: 0.5 }
    };
    let result;
    try {
      result = render({
        appearance, point: { x: 0, y: 0 }, zoom: 1, document: host.root.ownerDocument
      });
    } catch {
      return null;
    }
    if (!result?.fragment || !result.artBox) return null;
    const box = result.artBox;
    const svg = host.root.ownerDocument.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", "jn-pin-style-preview");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    svg.setAttribute("viewBox", `${box.x} ${box.y} ${box.width} ${box.height}`);
    svg.setAttribute("width", "36");
    svg.setAttribute("height", "36");
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    svg.append(result.fragment);
    return svg;
  }

  function pinSetStatus(key, { error = false, args = null } = {}) {
    const state = host.pinPopover;
    if (!state) return;
    state.status = { text: key ? t(key, args ?? undefined) : "", error };
    const status = host.pinPopoverElement?.querySelector(".jn-pin-menu-status");
    if (!status) return;
    status.textContent = state.status.text;
    status.dataset.state = error ? "error" : "ok";
    status.hidden = !state.status.text;
  }

  // --- Rendering ----------------------------------------------------------------------------

  function pinMakeStyleTile(doc, definition, current, selected) {
    const tile = doc.createElement("button");
    tile.type = "button";
    tile.className = "jn-pin-style-option" + (selected ? " jn-pin-style-selected" : "");
    tile.dataset.definitionId = definition.id;
    tile.setAttribute("aria-pressed", String(selected));
    const label = pinDefinitionLabel(definition);
    tile.setAttribute("title", label);
    tile.setAttribute("aria-label", label);
    const preview = pinPreview(definition, current);
    const holder = doc.createElement("span");
    holder.className = "jn-pin-preview-tile";
    if (preview) holder.append(preview);
    else holder.textContent = "?";
    const text = doc.createElement("span");
    text.className = "jn-pin-style-label";
    text.textContent = label;
    tile.append(holder, text);
    tile.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      writePinLook({ definitionId: definition.id });
    });
    return tile;
  }

  function savedEntryForHex(hex) {
    const state = host.pinPopover;
    const saved = getSavedPinColors();
    const preferred = state?.ui?.savedId;
    if (preferred) {
      const entry = saved.find(candidate => candidate.id === preferred && candidate.hex === hex);
      if (entry) return entry;
    }
    return saved.find(entry => entry.hex === hex) ?? null;
  }

  function splitBackground(colors) {
    const list = colors.slice(0, 4);
    if (list.length <= 1) return list[0] ?? null;
    const step = 100 / list.length;
    return `linear-gradient(135deg, ${list.map((color, index) =>
      `${color} ${index * step}% ${(index + 1) * step}%`).join(", ")})`;
  }

  function colorCaption(colorState, ui) {
    if (!colorState.colorable) {
      return colorState.mixedDefinition
        ? t("JN.Pin.MixedStyles")
        : t("JN.Pin.FixedColors", { style: pinDefinitionLabel(colorState.definition) });
    }
    if (colorState.mixed) return t("JN.Pin.MixedColors");
    if (colorState.mode === "creator") return t("JN.Pin.FollowsCreator");
    if (colorState.hex) {
      return colorState.hex.toUpperCase()
        + (ui.editorOpen ? "" : ` · ${t("JN.Pin.ClickAgainToEdit")}`);
    }
    return "";
  }

  function renderPinPopover() {
    const state = host.pinPopover;
    const el = host.pinPopoverElement;
    if (!state || !el) return false;
    const resolved = state.mode === "default"
      ? host.pins.resolveDefault()
      : state.resolved ?? state.contexts?.find(item => item.resolved)?.resolved;
    if (!resolved && state.mode === "default") {
      closePopover();
      return false;
    }
    if (state.mode === "pin") {
      state.contexts = (state.contexts ?? []).map(item => ({
        ...item,
        resolved: host.pins.resolveAppearance(item.context) ?? item.resolved
      }));
      state.resolved = state.contexts.find(item => item.resolved)?.resolved ?? resolved;
    }
    state.current = pinCardPlayerState(state);
    const current = state.current;
    const colorState = current.colorState;
    const doc = host.root.ownerDocument;
    const escape = value => globalThis.foundry?.utils?.escapeHTML?.(String(value ?? ""))
      ?? String(value ?? "");
    const definitions = pinPopoverDefinitions();
    const known = new Set(definitions.map(definition => definition.id));
    const missingId = current.definitionId && !known.has(current.definitionId)
      ? String(current.definitionId) : null;
    const selectedCount = state.mode === "pin" ? (state.contexts?.length ?? 0) : 0;
    const header = t(state.mode === "default" ? "JN.Pin.DefaultAppearance" : "JN.Pin.Appearance");
    const contextLabel = state.mode === "default"
      ? t("JN.Pin.ForNewPins")
      : t("JN.Pin.ForSelectedPins", { count: selectedCount });
    const styleLabel = t("JN.Pin.Style");
    const colorLabel = t("JN.Pin.Color");
    const status = state.status ?? { text: "", error: false };
    el.dataset.mode = state.mode;
    el.setAttribute("aria-label", header);
    el.innerHTML = `
      <section class="jn-pin-menu" aria-label="${escape(header)}">
        <div class="jn-pin-popover-head">
          <div class="jn-pin-menu-heading">
            <b class="jn-pin-popover-title">${escape(header)}</b>
            <span class="jn-pin-menu-context jn-pin-context-label">${escape(contextLabel)}</span>
          </div>
        </div>
        <div class="jn-pin-menu-scroll">
          <div class="jn-pin-menu-section-title">${escape(styleLabel)}</div>
          <div class="jn-pin-style-grid" role="group" aria-label="${escape(styleLabel)}"></div>
          <div class="jn-pin-color-section">
            <div class="jn-pin-menu-section-title">
              <span>${escape(colorLabel)}</span>
              <span class="jn-pin-color-caption"></span>
            </div>
            <div class="jn-pin-color-row" role="group" aria-label="${escape(colorLabel)}"></div>
            <div class="jn-pin-color-note" hidden></div>
            <div class="jn-pin-color-editor" hidden></div>
          </div>
        </div>
        <div class="jn-pin-menu-footer">
          <span class="jn-pin-menu-status" role="status" aria-live="polite"
            data-state="${status.error ? "error" : "ok"}"${status.text ? "" : " hidden"}>${escape(status.text)}</span>
        </div>
      </section>
    `;

    const grid = el.querySelector(".jn-pin-style-grid");
    for (const definition of definitions) {
      const selected = !current.mixedDefinition
        && String(definition.id) === String(current.definitionId ?? "");
      grid.append(pinMakeStyleTile(doc, definition, current, selected));
    }
    if (missingId) {
      const unavailable = doc.createElement("span");
      unavailable.className = "jn-pin-style-option jn-pin-style-unavailable jn-pin-style-selected";
      unavailable.dataset.definitionId = missingId;
      unavailable.setAttribute("title", `${t("JN.Pin.Unavailable")}: ${missingId}`);
      unavailable.setAttribute("aria-label", `${t("JN.Pin.Unavailable")}: ${missingId}`);
      unavailable.textContent = `${t("JN.Pin.Unavailable")}: ${missingId}`;
      grid.append(unavailable);
    }

    renderColorRow(doc, el, colorState, state);
    stylePinPopover(el);
    return true;
  }

  function renderColorRow(doc, el, colorState, state) {
    const row = el.querySelector(".jn-pin-color-row");
    const caption = el.querySelector(".jn-pin-color-caption");
    const note = el.querySelector(".jn-pin-color-note");
    const section = el.querySelector(".jn-pin-color-section");
    const ui = state.ui;
    const colorable = colorState.colorable;
    const saved = getSavedPinColors();
    row.replaceChildren();
    section.classList.toggle("is-disabled", !colorable);
    section.setAttribute("aria-disabled", String(!colorable));
    caption.textContent = colorCaption(colorState, ui);

    const makeSwatch = (hex, pressed, label, extra = "") => {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = `jn-pin-color-swatch${extra}`;
      button.setAttribute("aria-label", label);
      button.setAttribute("title", label);
      button.setAttribute("aria-pressed", String(pressed));
      const background = Array.isArray(hex) ? splitBackground(hex) : hex;
      if (background) button.style.background = background;
      button.disabled = !colorable;
      return button;
    };

    const creator = makeSwatch(
      colorState.creatorColors.length ? colorState.creatorColors : "#8d8d97",
      colorState.allCreator,
      t("JN.Pin.CreatorColor"),
      " jn-pin-creator-color"
    );
    creator.dataset.pinCreator = "true";
    const icon = doc.createElement("i");
    icon.className = "fa-solid fa-user";
    icon.setAttribute("aria-hidden", "true");
    if (colorState.creatorColors.length && luminance(colorState.creatorColors[0]) < 0.55) {
      icon.style.color = "#fff";
    }
    creator.append(icon);
    creator.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      state.ui = { savedId: null, editorOpen: false };
      void writePinLook({ playerId: null, color: null });
    });
    row.append(creator);

    const separator = doc.createElement("span");
    separator.className = "jn-pin-color-separator";
    row.append(separator);

    for (const entry of saved) {
      const chosen = !colorState.mixed && colorState.allExplicit
        && colorState.hex === entry.hex
        && (ui.savedId ? ui.savedId === entry.id : true);
      const button = makeSwatch(entry.hex, chosen, entry.hex.toUpperCase());
      button.dataset.savedColorId = entry.id;
      if (chosen && ui.editorOpen) button.classList.add("is-editing");
      button.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        if (colorState.mixed) return;
        const alreadyChosen = !colorState.mixed && colorState.allExplicit
          && colorState.hex === entry.hex
          && (ui.savedId ? ui.savedId === entry.id : true);
        if (alreadyChosen) {
          state.ui = { savedId: entry.id, editorOpen: !ui.editorOpen };
          if (state.ui.editorOpen) syncPickerFromHex(state, entry.hex);
          renderPinPopover();
          return;
        }
        state.ui = { savedId: entry.id, editorOpen: false };
        void writePinLook({ playerId: null, color: entry.hex });
      });
      row.append(button);
    }

    if (colorState.mixed) {
      const mixed = doc.createElement("span");
      mixed.className = "jn-pin-color-swatch jn-pin-color-mixed";
      mixed.setAttribute("aria-pressed", "true");
      mixed.setAttribute("role", "img");
      mixed.setAttribute("aria-label", t("JN.Pin.MixedColors"));
      mixed.setAttribute("title", t("JN.Pin.MixedColors"));
      const colors = colorState.uniqueHexes.length
        ? colorState.uniqueHexes
        : colorState.explicitColors.concat(colorState.creatorColors);
      mixed.style.background = splitBackground(colors) ?? "#8d8d97";
      row.append(mixed);
    } else if (colorState.allExplicit && colorState.hex && !saved.some(entry => entry.hex === colorState.hex)) {
      const custom = makeSwatch(colorState.hex, true, t("JN.Pin.CustomColor"));
      custom.classList.add("jn-pin-color-custom");
      custom.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        state.ui = { savedId: null, editorOpen: !ui.editorOpen };
        if (state.ui.editorOpen) syncPickerFromHex(state, colorState.hex);
        renderPinPopover();
      });
      row.append(custom);
    }

    const add = doc.createElement("button");
    add.type = "button";
    add.className = "jn-pin-color-add";
    add.setAttribute("aria-label", t("JN.Pin.AddColor"));
    add.title = saved.length >= MAX_SAVED_PIN_COLORS
      ? t("JN.Pin.ColorLimit")
      : t("JN.Pin.AddColor");
    add.innerHTML = '<i class="fa-solid fa-plus" aria-hidden="true"></i>';
    add.disabled = !colorable || colorState.mixed || saved.length >= MAX_SAVED_PIN_COLORS;
    add.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      const hex = colorState.mode === "creator"
        ? colorState.creatorColors[0] ?? colorState.hex ?? "#8d8d97"
        : colorState.hex;
      const entry = addSavedPinColor(hex);
      if (!entry) return;
      state.ui = { savedId: entry.id, editorOpen: true };
      syncPickerFromHex(state, entry.hex);
      renderPinPopover();
    });
    row.append(add);

    if (!saved.length) {
      note.hidden = false;
      note.textContent = t("JN.Pin.NoSavedColors");
    } else if (!colorable) {
      note.hidden = false;
      note.textContent = colorState.mixedDefinition
        ? t("JN.Pin.MixedStyles")
        : t("JN.Pin.FixedColors", { style: pinDefinitionLabel(colorState.definition) });
    } else {
      note.hidden = true;
      note.textContent = "";
    }

    renderColorEditor(doc, el, colorState, state);
  }

  function currentEditorHex(state) {
    const colorState = state.current?.colorState;
    if (!colorState) return null;
    const savedId = state.ui?.savedId;
    if (savedId) {
      const entry = getSavedPinColors().find(candidate => candidate.id === savedId);
      if (entry) return entry.hex;
    }
    return colorState.allExplicit ? colorState.hex : null;
  }

  function renderColorEditor(doc, el, colorState, state) {
    const editor = el.querySelector(".jn-pin-color-editor");
    const ui = state.ui;
    if (!colorState.colorable || colorState.mixed || !ui.editorOpen) {
      editor.hidden = true;
      editor.replaceChildren();
      return;
    }
    const hex = currentEditorHex(state);
    if (!hex) {
      editor.hidden = true;
      editor.replaceChildren();
      return;
    }
    const entry = ui.savedId
      ? getSavedPinColors().find(candidate => candidate.id === ui.savedId) ?? null : null;
    editor.hidden = false;
    editor.innerHTML = `
      <div class="jn-pin-color-editor-head">
        <span class="jn-pin-color-editor-label">${escapeHTML(t("JN.Pin.Editing"))}</span>
        <span class="jn-pin-color-preview" style="background:${escapeHTML(hex)}"></span>
        <input type="text" class="jn-pin-color-hex" maxlength="7" value="${escapeHTML(hex)}"
          aria-label="${escapeHTML(t("JN.Pin.HexColor"))}" placeholder="#e8943a">
        ${entry ? `<button type="button" class="jn-pin-color-delete" aria-label="${escapeHTML(t("JN.Pin.DeleteColor"))}"
          title="${escapeHTML(t("JN.Pin.DeleteColor"))}"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>` : ""}
      </div>
      <div class="jn-pin-color-sv" role="group" aria-label="${escapeHTML(t("JN.Pin.ColorPicker"))}">
        <i aria-hidden="true"></i>
      </div>
      <input type="range" class="jn-pin-color-hue" min="0" max="359" step="1"
        aria-label="${escapeHTML(t("JN.Pin.Hue"))}">
      <span class="jn-pin-color-error" role="status"></span>
    `;
    paintPicker(state, editor, hex, true);

    const sv = editor.querySelector(".jn-pin-color-sv");
    const marker = sv.querySelector("i");
    const hue = editor.querySelector(".jn-pin-color-hue");
    const hexInput = editor.querySelector(".jn-pin-color-hex");
    const error = editor.querySelector(".jn-pin-color-error");
    const preview = editor.querySelector(".jn-pin-color-preview");

    const applyHsv = () => {
      const [red, green, blue] = hsvToRgb(state.picker.h, state.picker.s, state.picker.v);
      const value = rgbToHex(red, green, blue);
      preview.style.background = value;
      hexInput.value = value;
      error.textContent = "";
      applyEditedColor(state, value);
    };

    const move = event => {
      const rect = sv.getBoundingClientRect();
      const width = rect.width || 1;
      const height = rect.height || 1;
      state.picker.s = Math.max(0, Math.min(1, (event.clientX - rect.left) / width));
      state.picker.v = 1 - Math.max(0, Math.min(1, (event.clientY - rect.top) / height));
      applyHsv();
      paintPicker(state, editor, null, false);
    };
    let dragging = false;
    sv.addEventListener("pointerdown", event => {
      dragging = true;
      sv.setPointerCapture?.(event.pointerId);
      move(event);
    });
    sv.addEventListener("pointermove", event => { if (dragging) move(event); });
    sv.addEventListener("pointerup", () => { dragging = false; });
    sv.addEventListener("pointercancel", () => { dragging = false; });

    hue.addEventListener("input", () => {
      state.picker.h = Number(hue.value) || 0;
      applyHsv();
      paintPicker(state, editor, null, false);
    });
    hexInput.addEventListener("input", () => {
      const raw = hexInput.value.trim();
      if (!raw) {
        error.textContent = "";
        return;
      }
      const value = normalizeHex(raw.startsWith("#") ? raw : `#${raw}`);
      if (!value) {
        error.textContent = t("JN.Pin.InvalidHex");
        return;
      }
      const [red, green, blue] = hexToRgb(value);
      const [h, s, v] = rgbToHsv(red, green, blue);
      state.picker.h = h;
      state.picker.s = s;
      state.picker.v = v;
      error.textContent = "";
      preview.style.background = value;
      paintPicker(state, editor, value, false);
      applyEditedColor(state, value);
    });
    const remove = editor.querySelector(".jn-pin-color-delete");
    remove?.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      if (!entry) return;
      removeSavedPinColor(entry.id);
      state.ui = { savedId: null, editorOpen: false };
      renderPinPopover();
    });
    void marker;
  }

  function escapeHTML(value) {
    return globalThis.foundry?.utils?.escapeHTML?.(String(value ?? "")) ?? String(value ?? "");
  }

  function syncPickerFromHex(state, hex) {
    const [red, green, blue] = hexToRgb(hex);
    const [h, s, v] = rgbToHsv(red, green, blue);
    state.picker = {
      h: s > 0.02 && v > 0.02 ? h : state.picker?.h ?? h,
      s,
      v
    };
  }

  function paintPicker(state, editor, hex, syncFromHex) {
    if (!state.picker) state.picker = { h: 0, s: 0, v: 0 };
    if (syncFromHex && hex) syncPickerFromHex(state, hex);
    const sv = editor.querySelector(".jn-pin-color-sv");
    const marker = sv?.querySelector("i");
    const hue = editor.querySelector(".jn-pin-color-hue");
    if (!sv || !marker) return;
    const hueValue = Math.round(state.picker.h) % 360;
    sv.style.background = `linear-gradient(to top, #000, rgba(0,0,0,0)),`
      + `linear-gradient(to right, #fff, hsl(${hueValue},100%,50%))`;
    marker.style.left = `${state.picker.s * 100}%`;
    marker.style.top = `${(1 - state.picker.v) * 100}%`;
    if (hue) hue.value = String(hueValue);
  }

  function applyEditedColor(state, hex) {
    const value = normalizeHex(hex);
    if (!value) return;
    const selectedId = state.ui?.savedId;
    if (selectedId) {
      updateSavedPinColor(selectedId, value);
      // A saved colour may update the active creation colour for future pins.
      // It never recolours already selected/placed pins.
      if (state.mode === "default") {
        pinSetStatus("");
        void writePinLook({ playerId: null, color: value }, { keepEditor: true });
      }
      const swatch = host.pinPopoverElement?.querySelector(
        `[data-saved-color-id="${selectedId}"]`);
      if (swatch) swatch.style.background = value;
      const preview = host.pinPopoverElement?.querySelector(".jn-pin-color-preview");
      if (preview) preview.style.background = value;
      return;
    }
    void writePinLook({ playerId: null, color: value }, { keepEditor: true });
  }

  function stylePinPopover(el) {
    Object.assign(el.style, {
      position: "absolute", zIndex: "40", boxSizing: "border-box",
      width: "280px", maxWidth: "calc(100% - 12px)", padding: "0", borderRadius: "10px",
      border: "1px solid var(--jn-ap-border, var(--jn-line, #4a3a3a))",
      background: "var(--jn-ap-panel, var(--jn-panel, #2b2a2e))",
      color: "var(--jn-ap-text, var(--jn-text, #f3eddf))",
      boxShadow: "0 8px 28px rgba(0, 0, 0, .48)", fontSize: "12px", lineHeight: "1.35",
      userSelect: "none", overflow: "hidden"
    });
  }

  function pinAnchorRect(anchor) {
    if (anchor?.getBoundingClientRect) {
      const rect = anchor.getBoundingClientRect();
      if (rect && (rect.width || rect.height)) return rect;
    }
    const rootRect = host.root.getBoundingClientRect();
    const state = host.pinPopover;
    const point = state?.mode === "pin" && state.ref ? host.pins.point(state.ref) : null;
    if (point) {
      const k = host.view.k || 1;
      const size = PIN_SCREEN_HIT_SIZE;
      return {
        left: (Number(rootRect.left) || 0) + host.view.x + point.x * k - size / 2,
        top: (Number(rootRect.top) || 0) + host.view.y + point.y * k - size / 2,
        width: size, height: size, right: 0, bottom: 0
      };
    }
    const width = Number(rootRect.width) || 0;
    return {
      left: (Number(rootRect.left) || 0) + Math.max(0, width - 328),
      top: (Number(rootRect.top) || 0) + 48, width: 0, height: 0, right: 0, bottom: 0
    };
  }

  function positionPinPopover(anchor) {
    const el = host.pinPopoverElement;
    if (!el || !host.pinPopover) return;
    stylePinPopover(el);
    const rootRect = host.root.getBoundingClientRect();
    const anchorRect = pinAnchorRect(anchor);
    const measured = el.getBoundingClientRect();
    const width = Number(measured?.width) || 320;
    const height = Number(measured?.height) || 320;
    const margin = 8;
    const gap = 8;
    const rootWidth = Number(rootRect.width) || 0;
    const rootHeight = Number(rootRect.height) || 0;
    const anchorLeft = anchorRect.left - rootRect.left;
    const anchorTop = anchorRect.top - rootRect.top;
    let left = anchorLeft + (Number(anchorRect.width) || 0) + gap;
    if (left + width > rootWidth - margin) left = anchorLeft - width - gap;
    const maxLeft = Math.max(margin, rootWidth - width - margin);
    left = Math.max(margin, Math.min(left, maxLeft));
    let top = anchorTop + (Number(anchorRect.height) || 0) / 2 - height / 2;
    const maxTop = Math.max(margin, rootHeight - height - margin);
    top = Math.max(margin, Math.min(top, maxTop));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    el.style.maxWidth = `${Math.max(240, Math.min(340, rootWidth - margin * 2))}px`;
    if (rootHeight > 0) el.style.maxHeight = `${Math.max(160, Math.min(620, rootHeight - margin * 2))}px`;
    el.style.overflow = "hidden";
  }

  function bindPinPopoverDismiss() {
    const doc = host.root.ownerDocument;
    host.pinPopoverDismiss = event => {
      if (!host.pinPopover) return;
      if (host.pinPopoverElement?.contains?.(event.target)) return;
      // The chevron/button is the menu's own trigger: its click handler toggles
      // the surface, so the capture-phase outside-press must not close it first.
      if (host.pinPopover?.anchor?.contains?.(event.target)) return;
      if (event.target?.closest?.("dialog, .dialog, .filepicker")) return;
      closePopover();
    };
    host.pinPopoverKeydown = event => {
      if (event.key !== "Escape" || !host.pinPopover) return;
      if (event.target?.closest?.("dialog, .dialog, .filepicker")) return;
      event.preventDefault();
      event.stopPropagation();
      closePopover({ restoreFocus: true });
    };
    doc.addEventListener("pointerdown", host.pinPopoverDismiss, true);
    doc.addEventListener("keydown", host.pinPopoverKeydown, true);
  }

  function openPopover({ mode, context = null, contexts = null, anchor = null, ref = null, resolved = null }) {
    const el = host.pinPopoverElement;
    if (!el) return false;
    closePopover();
    const list = Array.isArray(contexts) ? contexts.filter(item => item?.context) : null;
    host.pinPopover = {
      mode,
      context,
      contexts: list,
      anchor,
      ref,
      resolved,
      current: null,
      status: null,
      ui: { savedId: null, editorOpen: false },
      picker: { h: 0, s: 0, v: 0 }
    };
    el.hidden = false;
    el.dataset.mode = mode;
    if (!renderPinPopover()) return false;
    bindPinPopoverDismiss();
    positionPinPopover(anchor);
    return true;
  }

  function closePopover({ restoreFocus = false } = {}) {
    const doc = host.root.ownerDocument;
    if (host.pinPopoverDismiss) {
      doc.removeEventListener("pointerdown", host.pinPopoverDismiss, true);
      host.pinPopoverDismiss = null;
    }
    if (host.pinPopoverKeydown) {
      doc.removeEventListener("keydown", host.pinPopoverKeydown, true);
      host.pinPopoverKeydown = null;
    }
    const state = host.pinPopover;
    host.pinPopover = null;
    const el = host.pinPopoverElement;
    if (el) {
      el.hidden = true;
      el.replaceChildren();
      el.removeAttribute("style");
      delete el.dataset.mode;
    }
    host.callbacks?.onPinPopoverClosed?.();
    if (restoreFocus && state?.anchor?.isConnected) {
      state.anchor.focus?.({ preventScroll: true });
    }
  }

  function refreshPinPopover() {
    if (!host.pinPopover) return;
    const el = host.pinPopoverElement;
    const scrollTop = el?.querySelector?.(".jn-pin-menu-scroll")?.scrollTop ?? 0;
    const active = host.root.ownerDocument?.activeElement ?? null;
    let focus = null;
    if (el && active && el.contains(active)) {
      const sameTag = [...el.querySelectorAll(active.tagName)]
        .filter(node => node.className === active.className);
      const index = sameTag.indexOf(active);
      if (index >= 0) focus = { tag: active.tagName, className: active.className, index };
    }
    renderPinPopover();
    const scroll = el?.querySelector?.(".jn-pin-menu-scroll");
    if (scroll) scroll.scrollTop = scrollTop;
    if (focus && el) {
      const sameTag = [...el.querySelectorAll(focus.tag)]
        .filter(node => node.className === focus.className);
      sameTag[focus.index]?.focus?.({ preventScroll: true });
    }
    positionPinPopover(host.pinPopover?.anchor ?? null);
  }

  function updatePinTargets(fields) {
    const state = host.pinPopover;
    if (!state) return false;
    if (state.mode === "default") {
      const update = host.callbacks?.onUpdatePinDefault;
      if (typeof update !== "function") return false;
      try {
        return Promise.resolve(update(fields));
      } catch {
        return Promise.resolve(false);
      }
    }
    const contexts = (state.contexts ?? []).map(item => item.context);
    if (!contexts.length) return false;
    const batch = host.callbacks?.onUpdatePinAppearanceBatch;
    if (typeof batch === "function") {
      try {
        return Promise.resolve(batch(contexts, fields));
      } catch {
        return Promise.resolve(false);
      }
    }
    const update = host.callbacks?.onUpdatePinAppearance;
    if (typeof update !== "function") return Promise.resolve(false);
    return Promise.all(contexts.map(context => {
      try { return Promise.resolve(update(context, fields)); }
      catch { return Promise.resolve(false); }
    })).then(results => results.every(value => value !== false));
  }

  function writePinLook(fields, { keepEditor = false } = {}) {
    const state = host.pinPopover;
    if (!state) return false;
    pinSetStatus("");
    return Promise.resolve(updatePinTargets(fields)).then(ok => {
      if (host.pinPopover !== state) return false;
      if (!ok) {
        pinSetStatus("JN.Pin.ApplyFailed", { error: true });
        return false;
      }
      if (!keepEditor) state.ui = { savedId: state.ui?.savedId ?? null, editorOpen: false };
      refreshPinPopover();
      pinSetStatus("JN.Pin.Applied");
      return true;
    }).catch(() => {
      if (host.pinPopover === state) pinSetStatus("JN.Pin.ApplyFailed", { error: true });
      return false;
    });
  }

  function sync() {
    const state = host.pinPopover;
    if (!state) return;
    if (state.mode === "default") {
      refreshPinPopover();
      return;
    }
    const pins = [...host.pinLayer.querySelectorAll("[data-pin-ref]")];
    const contexts = [];
    for (const item of state.contexts ?? []) {
      const pin = pins.find(candidate => candidate.dataset.pinRef === item.ref);
      if (!pin) continue;
      contexts.push({
        ...item, pin, anchor: pin,
        resolved: host.pins.resolveAppearance(item.context) ?? item.resolved
      });
    }
    if (!contexts.length) {
      closePopover();
      return;
    }
    state.contexts = contexts;
    state.ref = contexts.length === 1 ? contexts[0].ref : null;
    state.anchor = contexts[0].pin;
    refreshPinPopover();
  }

  function reposition(anchor) {
    if (!host.pinPopover) return;
    positionPinPopover(anchor);
  }

  return {
    openAppearance, openDefaults, openSelectionAppearance, close: closePopover,
    sync, reposition
  };
}
