/**
 * Canvas pin popover controller.
 *
 * Owns the screen-space selected-pin / future-pin appearance dropdown: its definitions and
 * presets, preview tiles, markup, positioning, dismissal/focus restore, refresh, target writes
 * and preset apply/save/rename/delete. Pin gesture handling stays with the canvas input
 * controller; this module only opens, renders, repositions and closes the surface.
 *
 * It reads and writes the host's public canvas state (`pinPopover`, `pinPopoverElement`,
 * `pinPopoverDismiss`, `pinPopoverKeydown`, `root`, `view`, `appearance`, `callbacks`, `layout`,
 * `pinLayer`, `pinSelectionStatus`) and calls documented pin-controller seams:
 *
 *   host.pins.contextForElement(pin)   pin ref -> resolution context
 *   host.pins.selectionRefs()          current pin selection
 *   host.pins.resolveAppearance(c)     canonical PinSettings
 *   host.pins.resolveDefault()         future-pin PinSettings
 *   host.pins.pinRenderer()            canonical pin renderer
 *   host.pins.point(ref)               live/attached pin point
 */
import { normalizeHex } from "../../appearance/schema.mjs";
import { t } from "../../i18n.mjs";
import { PIN_SCREEN_HIT_SIZE } from "./pins.mjs";

const SVG_NS = "http://www.w3.org/2000/svg";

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
      contexts.push({ ref, context, pin,
        resolved: host.pins.resolveAppearance(context) });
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

  // --- Selected-pin / future-pin popover -------------------------------------------------------
  // Screen-space, owned by the canvas root. Writes are immediate object writes; this surface
  // never stores x/y, attachment or anchor identity and never participates in undo.

  function pinPopoverDefinitions() {
    const list = host.appearance?.definitions?.list;
    if (typeof list !== "function") return [];
    try {
      const values = list({ kind: "pin" });
      return Array.isArray(values) ? values.filter(definition => definition?.id) : [];
    } catch {
      return [];
    }
  }

  function pinDefinitionLabel(definition) {
    if (!definition) return "";
    if (definition.labelKey) return t(definition.labelKey);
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

  function pinValueKey(value) {
    if (Array.isArray(value)) return `[${value.map(item => pinValueKey(item)).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.keys(value).sort().map(key =>
        `${JSON.stringify(key)}:${pinValueKey(value[key])}`).join(",")}}`;
    }
    return JSON.stringify(value ?? null);
  }

  function pinPresets() {
    const list = host.appearance?.presets?.list?.();
    if (!Array.isArray(list)) return [];
    return list.filter(preset => preset?.values?.pin
      && typeof preset.id === "string" && !preset.id.startsWith("journalinator:"));
  }

  function pinPersonalPresetId() {
    const userId = String(globalThis.game?.user?.id ?? "local").toLowerCase();
    const prefix = `user-${userId}:pin-`;
    let index = 1;
    const used = new Set((host.appearance?.presets?.list?.() ?? []).map(preset => preset?.id));
    while (used.has(`${prefix}${index}`)) index += 1;
    return `${prefix}${index}`;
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
    const same = values => values.length > 0 && values.every(value => value === values[0]);
    return {
      entries,
      definitionId: same(definitions) ? definitions[0] : null,
      playerId: same(players) ? players[0] : null,
      playerColor: same(players) ? (entries[0]?.resolved?.playerColor ?? null) : null,
      mixedDefinition: !same(definitions),
      mixedPlayer: !same(players),
      singleStored: entries.length === 1 ? entries[0].stored ?? null : null,
      resolved: entries[0]?.resolved ?? null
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
    const playerColor = playerId && current?.playerId && playerId !== current.playerId
      ? null : current?.playerColor;
    const resolvedPlayerColor = playerColor
      ?? (playerId ? pinPlayers().find(entry => entry.id === playerId)?.color : null);
    const appearance = {
      definitionId: stored?.definitionId ?? definition?.id ?? current?.definitionId
        ?? "journalinator:pin-enamel",
      playerId,
      ...(resolvedPlayerColor ? { playerColor: resolvedPlayerColor } : {}),
      artwork: defaults.artwork ?? current?.artwork ?? { type: "builtin", style: "enamel" },
      size: defaults.size ?? current?.size ?? { width: 56, height: 56 },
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

  function pinPopoverResolved() {
    const state = host.pinPopover;
    if (!state) return null;
    if (state.mode === "default") return host.pins.resolveDefault();
    return state.resolved
      ?? state.contexts?.find(item => item.resolved)?.resolved
      ?? null;
  }

  function pinPopoverSelected(definitionId, resolved) {
    return String(definitionId) === String(resolved?.definitionId ?? "");
  }

  function pinPresetSelected(preset, current) {
    if (!current || current.mixedDefinition || current.mixedPlayer) return false;
    const stored = current.singleStored;
    if (!stored) return false;
    const values = preset?.values?.pin ?? null;
    if (!values) return false;
    return pinValueKey(stored) === pinValueKey(values);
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

  function pinMakePreviewTile(doc, definition, current, values = null, unavailable = false) {
    const tile = doc.createElement("span");
    tile.className = "jn-pin-preview-tile";
    const preview = unavailable ? null : pinPreview(definition, current, values);
    if (preview) tile.append(preview);
    else {
      const fallback = doc.createElement("span");
      fallback.className = "jn-pin-preview-missing";
      fallback.textContent = "?";
      fallback.setAttribute("aria-hidden", "true");
      tile.append(fallback);
    }
    return tile;
  }

  function pinMakeStyleRow(doc, { id = null, preset = null, label, definition, current, selected, unavailable = false }) {
    const row = doc.createElement("button");
    row.type = "button";
    row.className = "jn-pin-style-option"
      + (selected ? " jn-pin-style-selected" : "")
      + (unavailable ? " jn-pin-style-unavailable" : "");
    if (id) row.dataset.definitionId = id;
    if (preset) row.dataset.presetId = preset.id;
    row.setAttribute("title", label);
    row.setAttribute("aria-label", label);
    row.setAttribute("aria-pressed", selected ? "true" : "false");
    row.append(pinMakePreviewTile(doc, definition, current,
      preset?.values?.pin ?? null, unavailable));
    const text = doc.createElement("span");
    text.className = "jn-pin-style-label";
    text.textContent = label;
    row.append(text);
    const check = doc.createElement("span");
    check.className = "jn-pin-style-check";
    check.setAttribute("aria-hidden", "true");
    check.textContent = selected ? "\u2713" : "";
    row.append(check);
    if (preset) {
      row.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        applyPinPreset(preset);
      });
    } else {
      row.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        writePinLook({ definitionId: id });
      });
    }
    return row;
  }

  function pinMakePresetRow(doc, preset, current) {
    const known = new Set(pinPopoverDefinitions().map(definition => definition.id));
    const values = preset.values.pin;
    const defId = values.definitionId ?? null;
    const missing = defId && !known.has(defId);
    const definition = defId ? pinPopoverDefinitions()
      .find(item => item.id === defId) : null;
    const label = missing
      ? `${preset.label ?? preset.id} \u2014 ${t("JN.Pin.MissingDefinition", { id: defId })}`
      : String(preset.label ?? preset.id);
    const selected = pinPresetSelected(preset, current);
    const holder = doc.createElement("div");
    holder.className = "jn-pin-preset-row";
    holder.dataset.presetId = preset.id;
    const row = pinMakeStyleRow(doc, {
      preset, label, definition, current, selected, unavailable: !!missing
    });
    row.classList.add("jn-pin-preset-option");
    const more = doc.createElement("button");
    more.type = "button";
    more.className = "jn-pin-preset-more";
    more.dataset.presetId = preset.id;
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.setAttribute("aria-label", t("JN.Pin.PresetMoreActions"));
    more.setAttribute("title", t("JN.Pin.PresetMoreActions"));
    more.textContent = "\u22ef";
    const actions = doc.createElement("div");
    actions.className = "jn-pin-preset-actions";
    actions.setAttribute("role", "menu");
    actions.hidden = true;
    const rename = doc.createElement("button");
    rename.type = "button";
    rename.setAttribute("role", "menuitem");
    rename.className = "jn-pin-preset-rename";
    rename.textContent = t("JN.Pin.PresetRename");
    rename.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      renamePinPreset(preset);
    });
    const remove = doc.createElement("button");
    remove.type = "button";
    remove.setAttribute("role", "menuitem");
    remove.className = "jn-pin-preset-delete";
    remove.textContent = t("JN.Pin.PresetDelete");
    remove.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      deletePinPreset(preset);
    });
    actions.append(rename, remove);
    more.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      const open = actions.hidden;
      actions.hidden = !open;
      more.setAttribute("aria-expanded", String(open));
    });
    holder.append(row);
    const userId = String(globalThis.game?.user?.id ?? "local").toLowerCase();
    if (preset.id.startsWith(`user-${userId}:`)) holder.append(more, actions);
    return holder;
  }

  function renderPinPopover() {
    const state = host.pinPopover;
    const el = host.pinPopoverElement;
    if (!state || !el) return false;
    const resolved = pinPopoverResolved();
    if (!resolved) {
      closePopover();
      return false;
    }
    state.resolved = resolved;
    if (state.mode === "pin") {
      state.contexts = (state.contexts ?? []).map(item => ({
        ...item,
        resolved: host.pins.resolveAppearance(item.context) ?? item.resolved
      }));
      state.resolved = state.contexts.find(item => item.resolved)?.resolved ?? resolved;
    } else {
      state.resolved = host.pins.resolveDefault() ?? resolved;
    }
    state.current = pinCardPlayerState(state);
    const current = state.current;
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
      <section class="jn-pin-menu">
        <div class="jn-pin-popover-head">
          <div class="jn-pin-menu-heading">
            <b class="jn-pin-popover-title">${escape(header)}</b>
            <span class="jn-pin-menu-context jn-pin-context-label">${escape(contextLabel)}</span>
          </div>
          <button type="button" class="jn-pin-popover-close" aria-label="${escape(t("JN.Toolbar.Close"))}"
            title="${escape(t("JN.Toolbar.Close"))}">\u00d7</button>
        </div>
        <div class="jn-pin-menu-scroll">
          <div class="jn-pin-menu-section-title">${escape(t("JN.Pin.RegisteredTypes"))}</div>
          <div class="jn-pin-style-list" role="group" aria-label="${escape(styleLabel)}"></div>
          <div class="jn-pin-preset-section" hidden>
            <div class="jn-pin-menu-section-title">${escape(t("JN.Pin.PersonalPresets"))}</div>
            <div class="jn-pin-preset-list" role="group" aria-label="${escape(t("JN.Pin.PersonalPresets"))}"></div>
          </div>
          <div class="jn-pin-color-section">
            <div class="jn-pin-menu-section-title">${escape(colorLabel)}</div>
            <div class="jn-pin-color-row" role="group" aria-label="${escape(colorLabel)}"></div>
          </div>
        </div>
        <div class="jn-pin-menu-footer">
          <button type="button" class="jn-pin-save-preset" hidden></button>
          <span class="jn-pin-menu-status" role="status" aria-live="polite"
            data-state="${status.error ? "error" : "ok"}"${status.text ? "" : " hidden"}>${escape(status.text)}</span>
        </div>
      </section>
    `;
    const close = el.querySelector(".jn-pin-popover-close");
    close.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      closePopover({ restoreFocus: true });
    });

    const list = el.querySelector(".jn-pin-style-list");
    for (const definition of definitions) {
      const label = pinDefinitionLabel(definition);
      const selected = !current.mixedDefinition && pinPopoverSelected(definition.id, current);
      list.append(pinMakeStyleRow(doc, {
        id: definition.id, label, definition, current, selected
      }));
    }
    if (missingId) {
      const label = `${t("JN.Pin.Unavailable")}: ${missingId}`;
      list.append(pinMakeStyleRow(doc, {
        id: missingId,
        label,
        definition: null,
        current,
        selected: !current.mixedDefinition,
        unavailable: true
      }));
    }

    const presets = pinPresets();
    const section = el.querySelector(".jn-pin-preset-section");
    const presetList = el.querySelector(".jn-pin-preset-list");
    if (presets.length) {
      section.hidden = false;
      for (const preset of presets) {
        presetList.append(pinMakePresetRow(doc, preset, current));
      }
    }

    const colorRow = el.querySelector(".jn-pin-color-row");
    for (const player of pinPlayers()) {
      const swatch = doc.createElement("button");
      swatch.type = "button";
      const selected = !current.mixedPlayer && String(current.playerId ?? "") === player.id;
      swatch.className = "jn-pin-player-swatch"
        + (selected ? " jn-pin-player-selected" : "");
      swatch.dataset.playerId = player.id;
      swatch.setAttribute("title", player.name);
      swatch.setAttribute("aria-label", player.name);
      swatch.setAttribute("aria-pressed", String(selected));
      swatch.style.background = player.color;
      const check = doc.createElement("span");
      check.className = "jn-pin-color-check";
      check.setAttribute("aria-hidden", "true");
      check.textContent = selected ? "\u2713" : "";
      swatch.append(check);
      swatch.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        writePinLook({ playerId: player.id });
      });
      colorRow.append(swatch);
    }
    const creator = doc.createElement("button");
    creator.type = "button";
    const creatorSelected = !current.mixedPlayer && current.playerId === null;
    creator.className = "jn-pin-creator-color"
      + (creatorSelected ? " jn-pin-player-selected" : "");
    creator.dataset.pinCreator = "true";
    creator.setAttribute("aria-pressed", String(creatorSelected));
    creator.textContent = t("JN.Pin.UseCreatorColor");
    creator.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      writePinLook({ playerId: null });
    });
    colorRow.append(creator);

    const save = el.querySelector(".jn-pin-save-preset");
    if (state.mode === "pin" && selectedCount === 1) {
      save.hidden = false;
      save.textContent = t("JN.Pin.SaveAsPreset");
      save.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        savePinPreset();
      });
    }

    stylePinPopover(el);
    return true;
  }

  function stylePinPopover(el) {
    Object.assign(el.style, {
      position: "absolute", zIndex: "40", boxSizing: "border-box",
      width: "280px", maxWidth: "calc(100% - 12px)", padding: "0", borderRadius: "8px",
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
      left: (Number(rootRect.left) || 0) + Math.max(0, width - 288),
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
    const width = Number(measured?.width) || 280;
    const height = Number(measured?.height) || 320;
    const margin = 6;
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
    el.style.maxWidth = `${Math.max(240, Math.min(300, rootWidth - margin * 2))}px`;
    if (rootHeight > 0) el.style.maxHeight = `${Math.max(160, Math.min(340, rootHeight - margin * 2))}px`;
    el.style.overflow = "hidden";
  }

  function bindPinPopoverDismiss() {
    const doc = host.root.ownerDocument;
    host.pinPopoverDismiss = event => {
      if (!host.pinPopover) return;
      if (host.pinPopoverElement?.contains?.(event.target)) return;
      // The chevron is the menu's own trigger: its click handler is responsible for toggling
      // the surface, so the capture-phase outside-press must not close it first.
      if (host.pinPopover?.anchor?.contains?.(event.target)) return;
      // Foundry's DialogV2 and FilePicker are body-mounted. A pointer press inside them must
      // not close the dropdown that launched the prompt; an ordinary app click outside the
      // popover must close it.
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
      status: null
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
      const same = [...el.querySelectorAll(active.tagName)]
        .filter(node => node.className === active.className);
      const index = same.indexOf(active);
      if (index >= 0) focus = { tag: active.tagName, className: active.className, index };
    }
    renderPinPopover();
    const scroll = el?.querySelector?.(".jn-pin-menu-scroll");
    if (scroll) scroll.scrollTop = scrollTop;
    if (focus && el) {
      const same = [...el.querySelectorAll(focus.tag)]
        .filter(node => node.className === focus.className);
      same[focus.index]?.focus?.({ preventScroll: true });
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

  function writePinLook(fields) {
    const state = host.pinPopover;
    if (!state) return false;
    pinSetStatus("");
    return Promise.resolve(updatePinTargets(fields)).then(ok => {
      if (host.pinPopover !== state) return false;
      if (!ok) {
        pinSetStatus("JN.Pin.ApplyFailed", { error: true });
        return false;
      }
      refreshPinPopover();
      pinSetStatus("JN.Pin.Applied");
      return true;
    }).catch(() => {
      if (host.pinPopover === state) pinSetStatus("JN.Pin.ApplyFailed", { error: true });
      return false;
    });
  }

  function applyPinPreset(preset) {
    const values = preset?.values?.pin;
    if (!values) return false;
    const fields = JSON.parse(JSON.stringify(values));
    return writePinLook(fields);
  }

  async function promptPinPresetName(title, initial = "") {
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    if (typeof DialogV2?.prompt !== "function") return null;
    const escape = value => globalThis.foundry?.utils?.escapeHTML?.(String(value ?? ""))
      ?? String(value ?? "");
    const value = await DialogV2.prompt({
      window: { title },
      content: `<input type="text" name="value" autofocus value="${escape(initial)}">`,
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

  async function savePinPreset() {
    const state = host.pinPopover;
    if (!state || state.mode !== "pin" || (state.contexts?.length ?? 0) !== 1) return false;
    const presets = host.appearance?.presets;
    if (!presets || typeof presets.register !== "function") {
      pinSetStatus("JN.Pin.PresetSaveFailed", { error: true });
      return false;
    }
    const name = await promptPinPresetName(t("JN.Pin.PresetNameTitle"),
      t("JN.Pin.PresetDefaultName"));
    if (!name || host.pinPopover !== state) return false;
    const stored = pinStoredForContext(state.contexts[0].context);
    // A preset must copy stored inputs, never resolved fallback paint. A pin that has never
    // been styled has no stored PinSettings yet, so there is nothing meaningful to save.
    if (!stored || typeof stored !== "object" || !Object.keys(stored).length) {
      pinSetStatus("JN.Pin.PresetSaveNoStored", { error: true });
      return false;
    }
    const preset = {
      version: 1,
      id: pinPersonalPresetId(),
      label: name,
      values: { pin: JSON.parse(JSON.stringify(stored)) },
      unset: []
    };
    try {
      await presets.register(preset, { persist: true });
      if (host.pinPopover !== state) return true;
      refreshPinPopover();
      pinSetStatus("JN.Pin.PresetSaved");
      return true;
    } catch {
      if (host.pinPopover === state) pinSetStatus("JN.Pin.PresetSaveFailed", { error: true });
      return false;
    }
  }

  async function renamePinPreset(preset) {
    const state = host.pinPopover;
    const presets = host.appearance?.presets;
    if (!state || !preset || typeof presets?.register !== "function") return false;
    const name = await promptPinPresetName(t("JN.Pin.PresetRenameTitle"),
      String(preset.label ?? preset.id));
    if (!name || host.pinPopover !== state) return false;
    try {
      await presets.register({ ...preset, label: name }, { persist: true });
      if (host.pinPopover !== state) return true;
      refreshPinPopover();
      pinSetStatus("JN.Pin.PresetRenamed");
      return true;
    } catch {
      if (host.pinPopover === state) pinSetStatus("JN.Pin.PresetRenameFailed", { error: true });
      return false;
    }
  }

  async function deletePinPreset(preset) {
    const state = host.pinPopover;
    const presets = host.appearance?.presets;
    if (!state || !preset || typeof presets?.remove !== "function") return false;
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    let confirmed = false;
    if (typeof DialogV2?.confirm === "function") {
      confirmed = await DialogV2.confirm({
        window: { title: t("JN.Pin.PresetDeleteTitle") },
        content: `<p>${globalThis.foundry?.utils?.escapeHTML?.(
          t("JN.Pin.PresetDeleteConfirm", { name: String(preset.label ?? preset.id) })
        ) ?? t("JN.Pin.PresetDeleteConfirm", { name: String(preset.label ?? preset.id) })}</p>`
      });
    }
    if (!confirmed || host.pinPopover !== state) return false;
    try {
      const removed = await presets.remove(preset.id);
      if (host.pinPopover !== state) return true;
      refreshPinPopover();
      pinSetStatus(removed ? "JN.Pin.PresetDeleted" : "JN.Pin.PresetDeleteFailed",
        { error: removed !== true });
      return removed === true;
    } catch {
      if (host.pinPopover === state) pinSetStatus("JN.Pin.PresetDeleteFailed", { error: true });
      return false;
    }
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
      contexts.push({ ...item, pin, anchor: pin,
        resolved: host.pins.resolveAppearance(item.context) ?? item.resolved });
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
