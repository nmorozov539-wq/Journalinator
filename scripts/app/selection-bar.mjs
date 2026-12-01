/**
 * Selected-note control column.
 *
 * A compact right-edge toolbar with one direct control per note action:
 * Auto, Material, Text, Effects, Add image, Stamp, History, Delete and
 * Save as preset. Edit, the combined Appearance popup, More, Send and Copy are
 * deliberately absent: editing is the existing double-click route and
 * send/copy remain on the top bar and keyboard shortcuts.
 *
 * The column owns DOM/local state only. Every mutation is a callback so
 * JournalApp can use the existing short lease, batch and permission paths.
 */

import { FONTS } from "../skins/registry.mjs";
import { normalizeHex } from "../appearance/schema.mjs";

const MIXED = Symbol("mixed");
const FONT_SAMPLE = "The quick brown fox jumps over the lazy dog.";
const NO_SHADOW = "journalinator:shadow-none";
const TORN_EDGE = "journalinator:edge-torn";
const RECTANGLE_EDGE = "journalinator:edge-rectangle";
const PAPER_SHADOW = "journalinator:shadow-paper";

const literal = value => ({ type: "literal", value });

function sameValue(a, b) {
  if (Array.isArray(a) || Array.isArray(b) || (a && typeof a === "object") || (b && typeof b === "object")) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return a === b;
}

function commonValue(values, getter) {
  if (!values.length) return MIXED;
  const first = getter(values[0]);
  return values.every(value => sameValue(getter(value), first)) ? first : MIXED;
}

function commonNoteValue(values, getter) {
  if (!values.length || values.some(value => !value)) return MIXED;
  return commonValue(values, getter);
}

function colorHex(value) {
  if (typeof value === "string") return normalizeHex(value) ?? value;
  if (value?.type === "literal") return normalizeHex(value.value) ?? value.value ?? null;
  return typeof value?.fallback === "string" ? normalizeHex(value.fallback) ?? value.fallback : null;
}

function definitionColor(definition) {
  return colorHex(definition?.defaults?.color);
}

function cssUrl(value) {
  return `url("${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n\f]/g, " ")}")`;
}

function makeElement(tag, className, text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null) node.textContent = text;
  return node;
}

function iconButton({ action, label, icon, className = "jn-note-control" }) {
  const element = document.createElement("button");
  element.type = "button";
  element.className = className;
  element.dataset.action = action;
  element.dataset.label = label;
  element.setAttribute("aria-label", label);
  element.setAttribute("title", label);
  const text = document.createElement("span");
  text.className = "jn-note-control-label";
  text.setAttribute("aria-hidden", "true");
  text.textContent = label;
  const glyph = document.createElement("i");
  glyph.className = `fa-solid ${icon}`;
  glyph.setAttribute("aria-hidden", "true");
  element.append(text, glyph);
  return element;
}

function makePopover({ action, label, className }) {
  const wrap = makeElement("div", "jn-note-control-wrap");
  const button = iconButton({ action, label, icon: "fa-circle" });
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");
  const popover = makeElement("div", `jn-note-popover ${className}`);
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", label);
  popover.hidden = true;
  wrap.append(button, popover);
  return { wrap, button, popover };
}

export function createSelectionBar({
  t = key => key,
  onAddImage,
  onStamp,
  onHistory,
  onDelete,
  resolveNoteAppearance = null,
  onUpdateNoteAppearance = null,
  resolveEffectiveRendererId = null,
  onSetNoteRenderers = null,
  onSaveNotePreset = null,
  hasStoredNoteAppearance = null,
  definitions: definitionsSource = null,
  appearance: appearanceFacade = null
} = {}) {
  let definitionsProvider = definitionsSource;
  let facade = appearanceFacade;
  let effectiveRendererResolver = resolveEffectiveRendererId;
  let rendererBatchWriter = onSetNoteRenderers;
  let presetSaver = onSaveNotePreset;
  let storedAppearanceCheck = hasStoredNoteAppearance;
  let definitionsCache = new Map();
  let appearanceCache = new Map();
  let appearanceCacheRevision = null;

  const definitionRevision = () => {
    try {
      return facade?.registry?.revision ?? facade?.definitions?.revision ?? facade?.revision ?? 0;
    } catch {
      return 0;
    }
  };

  const textFor = (key, fallback) => {
    let value = null;
    try { value = t?.(key); } catch { value = null; }
    return value && value !== key ? value : fallback;
  };

  const element = document.createElement("div");
  element.className = "jn-note-controls";
  element.setAttribute("role", "toolbar");
  element.setAttribute("aria-orientation", "vertical");
  element.setAttribute("aria-label", textFor("JN.Selection.Toolbar", "Note actions"));
  element.hidden = true;

  const notice = makeElement("div", "jn-selection-notice");
  notice.setAttribute("role", "status");
  notice.hidden = true;

  const feedback = makeElement("div", "jn-selection-feedback");
  feedback.setAttribute("role", "status");
  feedback.setAttribute("aria-live", "polite");
  feedback.hidden = true;

  const auto = iconButton({
    action: "auto", label: textFor("JN.NoteControls.Auto", "Auto"), icon: "fa-wand-magic-sparkles"
  });
  auto.classList.add("jn-ap-note-auto-button");
  auto.setAttribute("aria-pressed", "false");

  const material = makePopover({
    action: "material",
    label: textFor("JN.NoteControls.Material", "Material"),
    className: "jn-note-material-panel"
  });
  material.button.classList.add("jn-ap-note-material-button");
  const materialHeader = makeElement("div", "jn-note-popover-header");
  const materialTitle = makeElement("span", "jn-note-popover-title",
    textFor("JN.NoteControls.Material", "Material"));
  const materialMixed = makeElement("span", "jn-note-popover-mixed",
    textFor("JN.NoteAppearance.Mixed", "Mixed"));
  materialMixed.hidden = true;
  materialHeader.append(materialTitle, materialMixed);
  const materialList = makeElement("div", "jn-ap-note-materials jn-note-material-list");
  materialList.setAttribute("role", "radiogroup");
  materialList.setAttribute("aria-label", textFor("JN.NoteControls.Material", "Material"));
  material.popover.append(materialHeader, materialList);

  const text = makePopover({
    action: "text",
    label: textFor("JN.NoteControls.Text", "Text"),
    className: "jn-note-text-panel"
  });
  text.button.classList.add("jn-ap-note-text-button");
  const textHeader = makeElement("div", "jn-note-popover-header");
  const textTitle = makeElement("span", "jn-note-popover-title",
    textFor("JN.NoteControls.Text", "Text"));
  const textMixed = makeElement("span", "jn-note-popover-mixed",
    textFor("JN.NoteAppearance.Mixed", "Mixed"));
  textMixed.hidden = true;
  textHeader.append(textTitle, textMixed);
  const fontList = makeElement("div", "jn-ap-note-fonts jn-note-font-list");
  fontList.setAttribute("role", "radiogroup");
  fontList.setAttribute("aria-label", textFor("JN.NoteAppearance.Font", "Font"));
  const inkRow = makeElement("div", "jn-note-ink-row");
  inkRow.append(makeElement("span", "jn-note-ink-label", textFor("JN.NoteAppearance.Ink", "Ink")));
  const inkWell = makeElement("div", "jn-ap-note-ink-well jn-note-ink-well");
  const inkNative = document.createElement("input");
  inkNative.type = "color";
  inkNative.className = "jn-ap-note-ink-native";
  inkNative.setAttribute("aria-label", textFor("JN.NoteAppearance.Ink", "Ink"));
  const inkHex = document.createElement("input");
  inkHex.type = "text";
  inkHex.className = "jn-ap-note-ink-hex";
  inkHex.maxLength = 7;
  inkHex.spellcheck = false;
  inkHex.setAttribute("aria-label", textFor("JN.NoteAppearance.InkHex", "Ink hex"));
  const inkSwatches = makeElement("div", "jn-ap-note-ink-swatches jn-note-ink-swatches");
  inkWell.append(inkNative, inkHex, inkSwatches);
  inkRow.append(inkWell);
  text.popover.append(textHeader, fontList, inkRow);

  const effects = makePopover({
    action: "effects",
    label: textFor("JN.NoteControls.Effects", "Effects"),
    className: "jn-note-effects-panel jn-ap-note-effects-popover"
  });
  effects.button.classList.add("jn-ap-note-effects-button");
  const effectsHeader = makeElement("div", "jn-note-popover-header");
  const effectsTitle = makeElement("span", "jn-note-popover-title",
    textFor("JN.NoteControls.Effects", "Effects"));
  const effectsMixed = makeElement("span", "jn-note-popover-mixed",
    textFor("JN.NoteAppearance.Mixed", "Mixed"));
  effectsMixed.hidden = true;
  effectsHeader.append(effectsTitle, effectsMixed);
  const effectsBody = makeElement("div", "jn-note-effects-body jn-ap-note-effects-body");

  const effectGroup = (className, titleKey, fallback) => {
    const group = makeElement("div", `jn-ap-note-effect ${className}`);
    group.append(makeElement("div", "jn-ap-note-effect-title", textFor(titleKey, fallback)));
    return group;
  };
  const sliderRow = (labelText, input, readout) => {
    const row = makeElement("label", "jn-ap-note-slider");
    row.append(makeElement("span", "jn-ap-note-slider-label", labelText), readout, input);
    return row;
  };

  const textureGroup = effectGroup("jn-ap-note-texture", "JN.NoteAppearance.Texture", "Texture");
  const textureEnable = document.createElement("input");
  textureEnable.type = "checkbox";
  textureEnable.className = "jn-ap-note-texture-enabled";
  const textureEnableLabel = makeElement("label", "jn-ap-note-effect-toggle");
  textureEnableLabel.append(textureEnable, document.createTextNode(
    textFor("JN.NoteAppearance.Enable", "Enable")));
  const textureSelect = document.createElement("select");
  textureSelect.className = "jn-ap-note-texture-select";
  textureSelect.setAttribute("aria-label", textFor("JN.NoteAppearance.Texture", "Texture"));
  const textureThumb = makeElement("span", "jn-ap-note-texture-thumb");
  const textureScale = document.createElement("input");
  textureScale.type = "range";
  textureScale.min = "0.05";
  textureScale.max = "20";
  textureScale.step = "0.05";
  textureScale.className = "jn-ap-note-texture-scale";
  textureScale.setAttribute("aria-label", textFor("JN.NoteControls.Scale", "Scale"));
  const textureScaleValue = makeElement("span", "jn-ap-note-value", "1");
  const textureStrength = document.createElement("input");
  textureStrength.type = "range";
  textureStrength.min = "0";
  textureStrength.max = "1";
  textureStrength.step = "0.01";
  textureStrength.className = "jn-ap-note-texture-strength";
  textureStrength.setAttribute("aria-label", textFor("JN.NoteControls.Strength", "Strength"));
  const textureStrengthValue = makeElement("span", "jn-ap-note-value", "1");
  const texturePickRow = makeElement("div", "jn-ap-note-effect-pick");
  texturePickRow.append(textureThumb, textureSelect);
  textureGroup.append(
    textureEnableLabel,
    texturePickRow,
    sliderRow(textFor("JN.NoteControls.Scale", "Scale"), textureScale, textureScaleValue),
    sliderRow(textFor("JN.NoteControls.Strength", "Strength"), textureStrength, textureStrengthValue)
  );

  const tornGroup = effectGroup("jn-ap-note-torn", "JN.NoteAppearance.Torn", "Torn edge");
  const tornEnable = document.createElement("input");
  tornEnable.type = "checkbox";
  tornEnable.className = "jn-ap-note-torn-enabled";
  const tornEnableLabel = makeElement("label", "jn-ap-note-effect-toggle");
  tornEnableLabel.append(tornEnable, document.createTextNode(
    textFor("JN.NoteAppearance.Enable", "Enable")));
  const tornAmount = document.createElement("input");
  tornAmount.type = "range";
  tornAmount.min = "0.004";
  tornAmount.max = "0.2";
  tornAmount.step = "0.001";
  tornAmount.className = "jn-ap-note-torn-amount";
  tornAmount.setAttribute("aria-label", textFor("JN.NoteControls.Amount", "Amount"));
  const tornAmountValue = makeElement("span", "jn-ap-note-value", "0.024");
  tornGroup.append(
    tornEnableLabel,
    sliderRow(textFor("JN.NoteControls.Amount", "Amount"), tornAmount, tornAmountValue)
  );

  const tiltGroup = effectGroup("jn-ap-note-tilt", "JN.NoteAppearance.Tilt", "Tilt");
  const tiltEnable = document.createElement("input");
  tiltEnable.type = "checkbox";
  tiltEnable.className = "jn-ap-note-tilt-enabled";
  const tiltEnableLabel = makeElement("label", "jn-ap-note-effect-toggle");
  tiltEnableLabel.append(tiltEnable, document.createTextNode(
    textFor("JN.NoteAppearance.Enable", "Enable")));
  const tiltAmplitude = document.createElement("input");
  tiltAmplitude.type = "range";
  tiltAmplitude.min = "0";
  tiltAmplitude.max = "15";
  tiltAmplitude.step = "0.5";
  tiltAmplitude.className = "jn-ap-note-tilt-amplitude";
  tiltAmplitude.setAttribute("aria-label", textFor("JN.NoteControls.Amplitude", "Amplitude"));
  const tiltAmplitudeValue = makeElement("span", "jn-ap-note-value", "2");
  const tiltSeed = makeElement("span", "jn-ap-note-tilt-seed");
  const tiltReroll = makeElement("button", "jn-ap-note-tilt-reroll",
    textFor("JN.NoteAppearance.Reroll", "Re-roll"));
  tiltReroll.type = "button";
  const tiltSeedRow = makeElement("div", "jn-ap-note-seed-row");
  tiltSeedRow.append(tiltSeed, tiltReroll);
  tiltGroup.append(
    tiltEnableLabel,
    sliderRow(textFor("JN.NoteControls.Amplitude", "Amplitude"), tiltAmplitude, tiltAmplitudeValue),
    tiltSeedRow
  );

  const shadowGroup = effectGroup("jn-ap-note-shadow", "JN.NoteAppearance.Shadow", "Shadow");
  const shadowEnable = document.createElement("input");
  shadowEnable.type = "checkbox";
  shadowEnable.className = "jn-ap-note-shadow-enabled";
  const shadowEnableLabel = makeElement("label", "jn-ap-note-effect-toggle");
  shadowEnableLabel.append(shadowEnable, document.createTextNode(
    textFor("JN.NoteAppearance.Enable", "Enable")));
  const shadowSelect = document.createElement("select");
  shadowSelect.className = "jn-ap-note-shadow-select";
  shadowSelect.setAttribute("aria-label", textFor("JN.NoteAppearance.Shadow", "Shadow"));
  shadowGroup.append(shadowEnableLabel, shadowSelect);

  effectsBody.append(textureGroup, tornGroup, tiltGroup, shadowGroup);
  const effectsDone = makeElement("button", "jn-ap-note-effects-done",
    textFor("JN.NoteAppearance.Done", "Done"));
  effectsDone.type = "button";
  effects.popover.append(effectsHeader, effectsBody, effectsDone);

  const image = iconButton({
    action: "image", label: textFor("JN.NoteControls.AddImage", "Add image"), icon: "fa-camera"
  });
  const plus = makeElement("span", "jn-note-control-plus", "+");
  plus.setAttribute("aria-hidden", "true");
  image.appendChild(plus);

  const stamp = iconButton({
    action: "stamp", label: textFor("JN.NoteControls.Stamp", "Stamp"), icon: "fa-stamp"
  });
  const history = iconButton({
    action: "history", label: textFor("JN.NoteControls.History", "History"),
    icon: "fa-clock-rotate-left"
  });
  const remove = iconButton({
    action: "delete", label: textFor("JN.NoteControls.Delete", "Delete"), icon: "fa-trash-can"
  });
  const preset = iconButton({
    action: "preset", label: textFor("JN.NoteControls.SavePreset", "Save as preset"),
    icon: "fa-floppy-disk"
  });

  element.append(
    auto,
    material.wrap,
    text.wrap,
    effects.wrap,
    image,
    stamp,
    history,
    remove,
    preset,
    notice,
    feedback
  );

  const popovers = {
    material: { ...material, scroll: () => material.popover },
    text: { ...text, scroll: () => text.popover },
    effects: { ...effects, scroll: () => effectsBody }
  };

  let current = {
    ids: [], notes: [], lockedIds: [], readOnly: false, editingNoteId: null,
    signature: "none", open: null
  };

  const doc = () => element.ownerDocument ?? globalThis.document;
  let dismiss = null;
  let keydown = null;

  const removeDismiss = () => {
    if (dismiss) doc().removeEventListener("pointerdown", dismiss, true);
    if (keydown) doc().removeEventListener("keydown", keydown, true);
    dismiss = null;
    keydown = null;
  };

  const placePopover = entry => {
    const view = doc().defaultView;
    if (!view || !entry.popover || entry.popover.hidden) return;
    const trigger = entry.button.getBoundingClientRect();
    const panel = entry.popover.getBoundingClientRect();
    const width = view.innerWidth ?? 0;
    const height = view.innerHeight ?? 0;
    if (!width || !height) return;
    if (panel.width) {
      const left = trigger.left - panel.width - 7;
      const right = trigger.right + panel.width + 7;
      entry.popover.dataset.side = left < 8 && right <= width - 8 ? "right" : "left";
      const panelHeight = panel.height || Math.min(560, height - 16);
      let top = trigger.top;
      if (top + panelHeight > height - 8) top = height - 8 - panelHeight;
      if (top < 8) top = 8;
      entry.popover.style.top = `${Math.round(top - trigger.top)}px`;
    }
    entry.popover.style.maxHeight = `${Math.max(120, Math.min(560, height - 16))}px`;
  };

  const setOpen = open => {
    removeDismiss();
    current.open = open;
    for (const [name, entry] of Object.entries(popovers)) {
      const visible = open === name;
      entry.popover.hidden = !visible;
      entry.button.setAttribute("aria-expanded", String(visible));
      entry.wrap.classList.toggle("is-open", visible);
      if (visible) placePopover(entry);
    }
    if (!open) return;
    const entry = popovers[open];
    dismiss = event => {
      if (entry.wrap.contains(event.target) || element.contains(event.target)) return;
      setOpen(null);
    };
    keydown = event => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(null);
      entry.button.focus({ preventScroll: true });
    };
    doc().addEventListener("pointerdown", dismiss, true);
    doc().addEventListener("keydown", keydown, true);
  };

  const getIds = () => current.ids;

  const canonicalAvailable = () =>
    typeof resolveNoteAppearance === "function" && typeof onUpdateNoteAppearance === "function";

  const definitionsFor = kind => {
    const cache = definitionsCache;
    if (cache && cache.has(kind)) return cache.get(kind);
    const source = facade?.definitions ?? definitionsProvider;
    let value = [];
    let ok = true;
    try {
      if (typeof source?.list === "function") value = source.list({ kind }) ?? [];
      else if (typeof source === "function") value = source(kind) ?? [];
      else if (Array.isArray(source)) value = source.filter(definition => !kind || definition.kind === kind);
    } catch {
      ok = false;
      value = [];
    }
    if (cache && ok) cache.set(kind, value);
    return value;
  };

  const noteContext = () => ({
    notes: current.notes.map(note => ({
      noteId: note._id,
      legacySelectedLayout: note.system?.layout === "profile" ? "profile" : "plain"
    }))
  });

  const noteWriteQueue = [];
  let noteWriteBusy = false;
  let pendingRangeWrite = null;
  let rangeWriteTimer = null;
  const updateNoteDeferred = (patch, extraContext = null) => {
    pendingRangeWrite = { patch, extraContext };
    if (rangeWriteTimer !== null) globalThis.clearTimeout?.(rangeWriteTimer);
    rangeWriteTimer = globalThis.setTimeout?.(() => {
      rangeWriteTimer = null;
      const pending = pendingRangeWrite;
      pendingRangeWrite = null;
      if (pending) updateNote(pending.patch, pending.extraContext);
    }, 120);
    rangeWriteTimer?.unref?.();
  };
  const updateNote = (patch, extraContext = null) => {
    if (!canonicalAvailable() || !current.ids.length) return;
    // A locked or read-only selection rejects the whole cosmetic batch.
    if (current.readOnly || current.lockedIds.length > 0) return;
    noteWriteQueue.push({
      ids: [...current.ids],
      context: {
        ...noteContext(),
        ...(extraContext && typeof extraContext === "object" ? extraContext : {})
      },
      patch
    });
    const drain = () => {
      if (noteWriteBusy) return;
      const job = noteWriteQueue.shift();
      if (!job) return;
      noteWriteBusy = true;
      let result;
      try {
        result = onUpdateNoteAppearance(job.ids, { note: job.patch }, job.context);
      } catch {
        result = null;
      }
      if (!result || typeof result.then !== "function") {
        noteWriteBusy = false;
        drain();
        return;
      }
      Promise.resolve(result).finally(() => {
        noteWriteBusy = false;
        drain();
      });
    };
    // Start the first write synchronously; overlapping slider/colour events queue
    // so they cannot reuse/release the same short lease or race revisions.
    drain();
  };

  const markMixed = (node, mixed) => {
    if (!node) return;
    node.classList.toggle("is-mixed", mixed);
    node.dataset.mixed = mixed ? "true" : "false";
  };

  const setChecked = (input, value, mixed) => {
    if (!input) return;
    input.checked = value === true;
    input.indeterminate = mixed;
    if (mixed) input.setAttribute("aria-checked", "mixed");
    else input.removeAttribute("aria-checked");
  };

  const resolvedNotes = () => current.ids.map(noteId => {
    try {
      const value = resolveNoteAppearance(noteId);
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  });

  const materialDefinitions = () => definitionsFor("note-material")
    .filter(definition => definition && typeof definition.id === "string"
      && !/^journalinator:font-/.test(definition.id));
  const textureDefinitions = () => definitionsFor("texture")
    .filter(definition => definition && typeof definition.id === "string");
  const shadowDefinitions = () => definitionsFor("note-effect")
    .filter(definition => definition?.defaults?.type === "shadow")
    .filter(definition => definition.id !== NO_SHADOW);
  const swatchDefinitions = () => definitionsFor("swatch")
    .filter(definition => definition && typeof definition.id === "string");

  const setFeedback = (message, tone = "info") => {
    feedback.hidden = !message;
    feedback.textContent = message ?? "";
    feedback.dataset.tone = tone;
  };

  const setButtonState = (button, disabled, reason = "") => {
    const label = button.dataset.label ?? button.textContent ?? "";
    const stateLabel = button.dataset.stateLabel || label;
    button.disabled = disabled;
    button.setAttribute("aria-disabled", String(disabled));
    const title = disabled && reason ? `${label} — ${reason}` : stateLabel;
    button.setAttribute("aria-label", title);
    button.setAttribute("title", title);
  };

  const renderAuto = appearances => {
    const total = appearances.length;
    const autoCount = appearances
      .filter(value => value?.rendererId === "journalinator:auto").length;
    const on = total > 0 && autoCount === total;
    const mixed = autoCount > 0 && autoCount < total;
    auto.classList.toggle("is-selected", on);
    auto.classList.toggle("is-mixed", mixed);
    auto.dataset.mixed = mixed ? "true" : "false";
    auto.setAttribute("aria-pressed", String(on));
    const label = textFor("JN.NoteControls.Auto", "Auto");
    const state = mixed
      ? textFor("JN.NoteControls.AutoMixed", `${label} (mixed)`)
      : (on ? textFor("JN.NoteControls.AutoOn", `${label} on`)
        : textFor("JN.NoteControls.AutoOff", `${label} off`));
    auto.dataset.stateLabel = state;
    auto.setAttribute("aria-label", state);
    auto.setAttribute("title", state);
  };

  const bindMaterial = (card, definition, color, appearances) => {
    const selected = commonNoteValue(appearances,
      value => value?.material?.definitionId ?? null) === definition.id;
    card.classList.toggle("is-selected", selected);
    card.setAttribute("aria-checked", String(selected));
    card.setAttribute("aria-pressed", String(selected));
    card.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      const patch = { definitionId: definition.id };
      // Only the material changes. Existing ink and font stay independent.
      if (color) patch.color = literal(color);
      updateNote({ material: patch });
    });
  };

  const materialPreview = definition => {
    const preview = makeElement("span", "jn-ap-note-material-swatch jn-note-material-preview");
    const color = definitionColor(definition);
    if (color) preview.style.backgroundColor = color;
    const textureId = definition?.defaults?.texture?.definitionId;
    const texture = textureId
      ? textureDefinitions().find(candidate => candidate.id === textureId) : null;
    const src = texture?.defaults?.asset?.src;
    if (src) preview.style.backgroundImage = cssUrl(src);
    return preview;
  };

  const renderMaterial = appearances => {
    materialList.replaceChildren();
    const materials = materialDefinitions();
    const materialValue = commonNoteValue(appearances,
      value => value?.material?.definitionId ?? null);
    for (const definition of materials) {
      const card = makeElement("button", "jn-ap-note-material-card jn-note-material-row");
      card.type = "button";
      card.dataset.materialId = definition.id;
      card.setAttribute("role", "radio");
      const color = definitionColor(definition);
      card.append(
        materialPreview(definition),
        makeElement("span", "jn-ap-note-material-name jn-note-material-name", definition.label),
        makeElement("span", "jn-check", "\u2713")
      );
      bindMaterial(card, definition, color, appearances);
      materialList.append(card);
    }
    const missing = [...new Set(appearances
      .map(value => value?.material?.definitionId)
      .filter(id => typeof id === "string" && !materials.some(definition => definition.id === id)))];
    for (const id of missing) {
      const card = makeElement("button", "jn-ap-note-material-card jn-note-material-row jn-ap-note-material-unavailable");
      card.type = "button";
      card.disabled = true;
      card.dataset.materialId = id;
      card.setAttribute("role", "radio");
      card.setAttribute("aria-disabled", "true");
      const selected = materialValue === id;
      card.classList.toggle("is-selected", selected);
      card.setAttribute("aria-checked", String(selected));
      card.setAttribute("aria-pressed", String(selected));
      const reason = textFor("JN.NoteAppearance.Unavailable", "Unavailable");
      card.setAttribute("aria-label", `${id} (${reason})`);
      card.setAttribute("title", `${id} (${reason})`);
      card.append(
        makeElement("span", "jn-ap-note-material-swatch jn-note-material-preview"),
        makeElement("span", "jn-ap-note-material-name jn-note-material-name", `${id} (${reason})`),
        makeElement("span", "jn-check", "\u2713")
      );
      materialList.append(card);
    }
    const mixed = materialValue === MIXED;
    markMixed(materialList, mixed);
    materialMixed.hidden = !mixed;
    material.button.classList.toggle("is-mixed", mixed);
    const label = textFor("JN.NoteControls.Material", "Material");
    const title = mixed ? `${label} — ${textFor("JN.NoteAppearance.Mixed", "Mixed")}` : label;
    material.button.dataset.stateLabel = title;
    material.button.setAttribute("aria-label", title);
    material.button.setAttribute("title", title);
  };

  const renderInk = (appearances, mixed) => {
    const ink = commonNoteValue(appearances, value => colorHex(value?.material?.ink));
    const first = appearances.find(Boolean);
    const value = ink === MIXED
      ? (colorHex(first?.material?.ink) ?? "#000000")
      : (colorHex(ink) ?? "#000000");
    markMixed(inkWell, mixed);
    if (/^#[0-9a-f]{6}$/i.test(value)) {
      const normalized = value.toLowerCase();
      if (inkNative.value !== normalized) inkNative.value = normalized;
    }
    if (mixed) {
      if (inkHex.value !== "") inkHex.value = "";
      inkHex.placeholder = textFor("JN.NoteAppearance.Mixed", "Mixed");
    } else {
      if (inkHex.value !== value) inkHex.value = value;
      inkHex.placeholder = "";
    }
    inkSwatches.replaceChildren();
    for (const definition of swatchDefinitions()) {
      const color = definitionColor(definition);
      if (!color) continue;
      const swatch = makeElement("button", "jn-ap-note-ink-swatch");
      swatch.type = "button";
      swatch.dataset.swatchId = definition.id;
      swatch.style.backgroundColor = color;
      swatch.setAttribute("aria-label", definition.label);
      swatch.setAttribute("title", definition.label);
      swatch.setAttribute("aria-pressed", String(!mixed && color.toLowerCase() === value.toLowerCase()));
      swatch.classList.toggle("is-selected", !mixed && color.toLowerCase() === value.toLowerCase());
      swatch.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        updateNote({ material: { ink: literal(color) } });
      });
      inkSwatches.append(swatch);
    }
  };

  const renderText = appearances => {
    const font = commonNoteValue(appearances, value => value?.material?.font ?? null);
    const ink = commonNoteValue(appearances, value => colorHex(value?.material?.ink));
    const fontMixed = font === MIXED;
    const inkMixed = ink === MIXED;
    fontList.replaceChildren();
    for (const [id, definition] of Object.entries(FONTS)) {
      const choice = makeElement("button", "jn-ap-note-font-choice jn-note-font-row");
      choice.type = "button";
      choice.dataset.font = id;
      choice.setAttribute("role", "radio");
      const selected = font === id;
      choice.classList.toggle("is-selected", selected);
      choice.setAttribute("aria-checked", String(selected));
      choice.setAttribute("aria-pressed", String(selected));
      const sample = makeElement("span", "jn-ap-note-font-sample jn-note-font-sample", FONT_SAMPLE);
      sample.style.fontFamily = `var(${definition.stackToken})`;
      const name = makeElement("span", "jn-ap-note-font-name jn-note-font-name", t(definition.labelKey));
      choice.append(sample, name, makeElement("span", "jn-check", "\u2713"));
      choice.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        updateNote({ material: { font: id } });
      });
      fontList.append(choice);
    }
    markMixed(fontList, fontMixed);
    renderInk(appearances, inkMixed);
    const mixed = fontMixed || inkMixed;
    textMixed.hidden = !mixed;
    text.button.classList.toggle("is-mixed", mixed);
    const label = textFor("JN.NoteControls.Text", "Text");
    const title = mixed ? `${label} — ${textFor("JN.NoteAppearance.Mixed", "Mixed")}` : label;
    text.button.dataset.stateLabel = title;
    text.button.setAttribute("aria-label", title);
    text.button.setAttribute("title", title);
  };

  const syncOptions = (select, options) => {
    const existing = new Map([...select.options].map(option => [option.value, option]));
    const wanted = new Map();
    for (const option of options) wanted.set(option.value, option);
    for (const [value, option] of wanted) {
      let node = existing.get(value);
      if (!node) {
        node = document.createElement("option");
        node.value = value;
        select.append(node);
      }
      node.textContent = option.label;
      if (option.missing) node.dataset.missing = "true";
      else delete node.dataset.missing;
    }
    for (const [value, node] of existing) {
      if (!wanted.has(value)) node.remove();
    }
  };

  const setValue = (input, value) => {
    const next = String(value);
    if (input.value !== next) input.value = next;
  };

  const renderEffects = appearances => {
    const first = appearances.find(Boolean);
    const texture = commonNoteValue(appearances, value => value?.material?.texture ?? null);
    const edge = commonNoteValue(appearances, value => value?.effects?.edge ?? null);
    const tilt = commonNoteValue(appearances, value => value?.effects?.tilt ?? null);
    const shadow = commonNoteValue(appearances,
      value => value?.effects?.shadow?.definitionId ?? null);
    const firstTexture = first?.material?.texture ?? {};
    const firstEdge = first?.effects?.edge ?? {};
    const firstTilt = first?.effects?.tilt ?? {};
    const firstShadow = first?.effects?.shadow ?? {};

    const textureEnabled = texture === MIXED ? null : texture?.enabled === true;
    setChecked(textureEnable, textureEnabled === true, textureEnabled === null);
    markMixed(textureGroup, texture === MIXED);
    const textureId = texture === MIXED ? firstTexture.definitionId : texture?.definitionId ?? null;
    const textures = textureDefinitions();
    const textureOptions = textures.map(definition => ({
      value: definition.id, label: definition.label
    }));
    if (textureId && !textures.some(definition => definition.id === textureId)) {
      textureOptions.push({
        value: textureId,
        label: `${textureId} (${textFor("JN.NoteAppearance.Unavailable", "unavailable")})`,
        missing: true
      });
    }
    if (!textureId) {
      textureOptions.push({ value: "", label: textFor("JN.NoteAppearance.None", "None") });
    }
    syncOptions(textureSelect, textureOptions);
    setValue(textureSelect, textureId ?? "");
    const textureDefinition = textures.find(definition => definition.id === textureId) ?? null;
    const thumbSrc = textureDefinition?.defaults?.asset?.src ?? firstTexture.asset?.src ?? "";
    if (thumbSrc) {
      textureThumb.style.backgroundImage = cssUrl(thumbSrc);
      textureThumb.dataset.asset = thumbSrc;
    } else {
      textureThumb.style.backgroundImage = "";
      delete textureThumb.dataset.asset;
    }
    const scale = texture === MIXED ? firstTexture.scale : texture?.scale;
    const strength = texture === MIXED ? firstTexture.strength : texture?.strength;
    const scaleValue = Number.isFinite(scale) ? scale : 1;
    const strengthValue = Number.isFinite(strength) ? strength : 1;
    setValue(textureScale, scaleValue);
    setValue(textureStrength, strengthValue);
    textureScaleValue.textContent = String(scaleValue);
    textureStrengthValue.textContent = String(strengthValue);

    const torn = edge === MIXED ? firstEdge.shape === "torn" : edge?.shape === "torn";
    setChecked(tornEnable, torn === true, edge === MIXED);
    markMixed(tornGroup, edge === MIXED);
    const amount = edge === MIXED ? firstEdge.amount : edge?.amount;
    const amountValue = Number.isFinite(amount) && amount > 0 ? amount : 0.024;
    setValue(tornAmount, amountValue);
    tornAmountValue.textContent = String(amountValue);

    setChecked(tiltEnable, firstTilt.enabled !== false, tilt === MIXED);
    markMixed(tiltGroup, tilt === MIXED);
    const amplitude = Number.isFinite(firstTilt.amplitude) ? firstTilt.amplitude : 2;
    setValue(tiltAmplitude, amplitude);
    tiltAmplitudeValue.textContent = String(amplitude);
    tiltSeed.textContent = `${textFor("JN.NoteAppearance.Seed", "Seed")}: ${firstTilt.seed ?? 0}`;
    tiltSeed.dataset.seed = String(firstTilt.seed ?? 0);

    const shadowId = shadow === MIXED ? firstShadow.definitionId : shadow;
    setChecked(shadowEnable, !!shadowId && shadowId !== NO_SHADOW, shadow === MIXED);
    markMixed(shadowGroup, shadow === MIXED);
    const shadows = shadowDefinitions();
    const shadowOptions = shadows.map(definition => ({
      value: definition.id, label: definition.label
    }));
    if (shadowId && shadowId !== NO_SHADOW && !shadows.some(definition => definition.id === shadowId)) {
      shadowOptions.push({
        value: shadowId,
        label: `${shadowId} (${textFor("JN.NoteAppearance.Unavailable", "unavailable")})`,
        missing: true
      });
    }
    if (!shadowId || shadowId === NO_SHADOW) {
      shadowOptions.push({ value: NO_SHADOW, label: textFor("JN.NoteAppearance.None", "None") });
    }
    syncOptions(shadowSelect, shadowOptions);
    setValue(shadowSelect, shadowId ?? NO_SHADOW);

    const mixed = texture === MIXED || edge === MIXED || tilt === MIXED || shadow === MIXED;
    effectsMixed.hidden = !mixed;
    effects.button.classList.toggle("is-mixed", mixed);
    const label = textFor("JN.NoteControls.Effects", "Effects");
    const title = mixed ? `${label} — ${textFor("JN.NoteAppearance.Mixed", "Mixed")}` : label;
    effects.button.dataset.stateLabel = title;
    effects.button.setAttribute("aria-label", title);
    effects.button.setAttribute("title", title);
  };

  const renderCanonical = () => {
    const appearances = resolvedNotes();
    renderAuto(appearances);
    if (!canonicalAvailable()) {
      materialList.replaceChildren(makeElement("div", "jn-note-popover-empty",
        textFor("JN.NoteControls.AppearanceUnavailable", "Appearance is unavailable.")));
      fontList.replaceChildren();
      markMixed(inkWell, true);
      nodeEffectsEmpty();
      return;
    }
    renderMaterial(appearances);
    renderText(appearances);
    renderEffects(appearances);
  };

  const nodeEffectsEmpty = () => {
    markMixed(textureGroup, true);
    markMixed(tornGroup, true);
    markMixed(tiltGroup, true);
    markMixed(shadowGroup, true);
  };

  const renderDisabled = () => {
    const ids = getIds();
    const blocked = current.readOnly || current.lockedIds.length > 0;
    const single = ids.length === 1;
    const canonical = canonicalAvailable();
    const lockReason = current.readOnly
      ? textFor("JN.Selection.ReadOnly", "Read-only: controls are disabled.")
      : textFor("JN.Selection.LockedGroup", "A note in this selection is being edited.");
    const singleReason = textFor("JN.NoteControls.SingleNote", "Select one note.");
    const unavailableReason = canonical
      ? "" : textFor("JN.NoteControls.AppearanceUnavailable", "Appearance is unavailable.");
    const cosmeticReason = blocked ? lockReason : unavailableReason;

    setButtonState(auto, blocked || !canonical, cosmeticReason);
    setButtonState(material.button, blocked || !canonical, cosmeticReason);
    setButtonState(text.button, blocked || !canonical, cosmeticReason);
    setButtonState(effects.button, blocked || !canonical, cosmeticReason);
    setButtonState(image, blocked || !single, blocked ? lockReason : singleReason);
    setButtonState(stamp, blocked || !single, blocked ? lockReason : singleReason);
    setButtonState(history, blocked || !single, blocked ? lockReason : singleReason);
    setButtonState(remove, blocked || !ids.length, lockReason);
    let stored = true;
    if (single && typeof storedAppearanceCheck === "function") {
      try { stored = storedAppearanceCheck(ids[0]) === true; } catch { stored = false; }
    }
    const presetReason = blocked
      ? lockReason
      : (!single
        ? singleReason
        : (!stored
          ? textFor("JN.NoteControls.NoStoredAppearance", "This note has no saved appearance to copy.")
          : ""));
    setButtonState(preset, blocked || !single || !stored, presetReason);

    notice.hidden = !blocked;
    if (blocked) notice.textContent = current.readOnly
      ? textFor("JN.Selection.ReadOnly", "Read-only: controls are disabled.")
      : textFor("JN.Selection.LockedGroup", "A note in this selection is being edited.");
  };

  const captureFocus = () => {
    const active = doc().activeElement;
    if (!active || !element.contains(active)) return null;
    return {
      font: active.dataset?.font ?? null,
      materialId: active.dataset?.materialId ?? null,
      swatchId: active.dataset?.swatchId ?? null,
      action: active.dataset?.action ?? null
    };
  };

  const restoreFocus = token => {
    if (!token) return;
    let next = null;
    if (token.font) next = element.querySelector(`.jn-ap-note-font-choice[data-font="${token.font}"]`);
    if (!next && token.materialId) {
      next = element.querySelector(`.jn-ap-note-material-card[data-material-id="${token.materialId}"]`);
    }
    if (!next && token.swatchId) next = element.querySelector(`.jn-ap-note-ink-swatch[data-swatch-id="${token.swatchId}"]`);
    if (!next && token.action) next = element.querySelector(`[data-action="${token.action}"]`);
    try { next?.focus?.({ preventScroll: true }); } catch { /* focus is best effort */ }
  };

  const captureScroll = () => {
    const positions = {};
    for (const [name, entry] of Object.entries(popovers)) {
      if (!entry.popover.hidden) positions[name] = entry.scroll().scrollTop ?? 0;
    }
    return positions;
  };

  const restoreScroll = positions => {
    for (const [name, value] of Object.entries(positions ?? {})) {
      const entry = popovers[name];
      if (entry) entry.scroll().scrollTop = value;
    }
  };

  // --- Event handlers --------------------------------------------------------------------
  auto.addEventListener("click", async event => {
    event.preventDefault();
    event.stopPropagation();
    if (auto.disabled) return;
    const appearances = resolvedNotes();
    const allOn = appearances.length > 0
      && appearances.every(value => value?.rendererId === "journalinator:auto");
    let entries = [];
    if (!allOn) {
      entries = current.ids.map(noteId => ({ noteId, rendererId: "journalinator:auto" }));
    } else {
      // Freezing Auto must be all-or-nothing: a note whose effective renderer cannot be
      // resolved leaves the whole batch alone rather than freezing only a subset.
      let unresolved = false;
      for (const noteId of current.ids) {
        let rendererId = null;
        try { rendererId = effectiveRendererResolver?.(noteId) ?? null; } catch { rendererId = null; }
        if (typeof rendererId === "string" && rendererId) {
          entries.push({ noteId, rendererId });
        } else {
          unresolved = true;
        }
      }
      if (unresolved) {
        setFeedback(textFor("JN.NoteControls.AutoFailed", "Auto could not be changed."), "error");
        return;
      }
    }
    if (!entries.length) return;
    if (typeof rendererBatchWriter === "function") {
      try {
        const result = await rendererBatchWriter(entries);
        if (result === false) {
          setFeedback(textFor("JN.NoteControls.AutoFailed", "Auto could not be changed."), "error");
        } else {
          setFeedback("", "info");
        }
      } catch {
        setFeedback(textFor("JN.NoteControls.AutoFailed", "Auto could not be changed."), "error");
      }
      return;
    }
    // Compatibility fallback: one common renderer can still use the canonical bulk write.
    const renderers = [...new Set(entries.map(entry => entry.rendererId))];
    if (renderers.length === 1) updateNote({ rendererId: renderers[0] });
  });

  for (const [name, entry] of Object.entries(popovers)) {
    entry.button.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      if (entry.button.disabled) return;
      setOpen(current.open === name ? null : name);
    });
  }
  effectsDone.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    setOpen(null);
    effects.button.focus({ preventScroll: true });
  });

  const writeInk = value => {
    const color = normalizeHex(value);
    if (!color) return;
    updateNote({ material: { ink: literal(color) } });
  };
  inkNative.addEventListener("input", () => {
    const color = normalizeHex(inkNative.value);
    if (color) updateNoteDeferred({ material: { ink: literal(color) } });
  });
  inkHex.addEventListener("change", () => writeInk(inkHex.value));
  inkHex.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    writeInk(inkHex.value);
  });

  const currentTexture = () => resolvedNotes().find(Boolean)?.material?.texture ?? {};
  const writeTexture = patch => updateNote({ material: { texture: patch } });
  textureEnable.addEventListener("change", () => {
    const value = currentTexture();
    const textures = textureDefinitions();
    if (textureEnable.checked) {
      writeTexture({
        enabled: true,
        definitionId: value.definitionId ?? textures[0]?.id ?? null
      });
    } else {
      writeTexture({ enabled: false });
    }
  });
  textureSelect.addEventListener("change", () => {
    writeTexture({ enabled: true, definitionId: textureSelect.value || null });
  });
  textureScale.addEventListener("input", () => {
    textureScaleValue.textContent = textureScale.value;
    updateNoteDeferred({ material: { texture: { scale: Number(textureScale.value) } } });
  });
  textureStrength.addEventListener("input", () => {
    textureStrengthValue.textContent = textureStrength.value;
    updateNoteDeferred({ material: { texture: { strength: Number(textureStrength.value) } } });
  });

  const writeEdge = (shape, amount) => updateNote({
    effects: {
      edge: {
        definitionId: shape === "torn" ? TORN_EDGE : RECTANGLE_EDGE,
        amount: shape === "torn" ? Math.max(0, Math.min(0.2, Number(amount) || 0.024)) : 0
      }
    }
  });
  tornEnable.addEventListener("change", () => {
    writeEdge(tornEnable.checked ? "torn" : "rectangle", Number(tornAmount.value));
  });
  tornAmount.addEventListener("input", () => {
    tornAmountValue.textContent = tornAmount.value;
    updateNoteDeferred({ effects: { edge: {
      definitionId: TORN_EDGE,
      amount: Math.max(0, Math.min(0.2, Number(tornAmount.value) || 0.024))
    } } });
  });

  const currentTilt = () => resolvedNotes().find(Boolean)?.effects?.tilt ?? {};
  const writeTilt = patch => {
    const value = currentTilt();
    updateNote({
      effects: {
        tilt: {
          enabled: patch.enabled ?? value.enabled !== false,
          amplitude: patch.amplitude ?? value.amplitude ?? 2,
          seed: patch.seed ?? value.seed ?? 0
        }
      }
    });
  };
  tiltEnable.addEventListener("change", () => writeTilt({ enabled: tiltEnable.checked }));
  tiltAmplitude.addEventListener("input", () => {
    tiltAmplitudeValue.textContent = tiltAmplitude.value;
    const value = currentTilt();
    updateNoteDeferred({ effects: { tilt: {
      enabled: value.enabled !== false,
      amplitude: Number(tiltAmplitude.value),
      seed: value.seed ?? 0
    } } });
  });
  tiltReroll.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    writeTilt({ enabled: true, seed: randomSeed() });
  });

  shadowEnable.addEventListener("change", () => {
    const shadows = shadowDefinitions();
    if (shadowEnable.checked) {
      const resolved = resolvedNotes();
      const common = commonNoteValue(resolved,
        value => value?.effects?.shadow?.definitionId ?? null);
      const currentShadow = common === MIXED
        ? resolved.find(Boolean)?.effects?.shadow?.definitionId : common;
      const id = shadows.some(definition => definition.id === currentShadow)
        ? currentShadow
        : (shadows.find(definition => definition.id === PAPER_SHADOW)?.id ?? shadows[0]?.id ?? PAPER_SHADOW);
      updateNote({ effects: { shadow: { definitionId: id } } });
    } else {
      updateNote({ effects: { shadow: { definitionId: NO_SHADOW } } });
    }
  });
  shadowSelect.addEventListener("change", () => {
    updateNote({ effects: { shadow: { definitionId: shadowSelect.value } } });
  });

  const onAction = callback => event => {
    event.preventDefault();
    event.stopPropagation();
    if (callback) callback(getIds());
  };

  image.addEventListener("click", onAction(ids => {
    if (!image.disabled) onAddImage?.(ids);
  }));
  stamp.addEventListener("click", onAction(ids => {
    if (!stamp.disabled) onStamp?.(ids, stamp);
  }));
  history.addEventListener("click", onAction(ids => {
    if (!history.disabled) onHistory?.(ids[0]);
  }));
  remove.addEventListener("click", onAction(ids => {
    if (!remove.disabled) onDelete?.(ids);
  }));

  const promptPresetLabel = () => {
    const DialogV2 = globalThis.foundry?.applications?.api?.DialogV2;
    if (typeof DialogV2?.prompt === "function") {
      try {
        const result = DialogV2.prompt({
          window: { title: textFor("JN.NoteControls.SavePresetTitle", "Save note appearance as preset") },
          content: `<input type="text" name="value" autofocus maxlength="120" aria-label="${
            textFor("JN.NoteControls.PresetName", "Preset name")}">`,
          ok: {
            label: textFor("JN.Common.Save", "Save"),
            callback: (event, button) => button?.form?.elements?.value?.value ?? null
          },
          rejectClose: false
        });
        return Promise.resolve(result).then(value => (
          typeof value === "string" ? value : null
        ), () => null);
      } catch {
        return Promise.resolve(null);
      }
    }
    const view = doc().defaultView;
    if (typeof view?.prompt === "function") {
      try {
        return Promise.resolve(view.prompt(textFor("JN.NoteControls.PresetName", "Preset name"), ""));
      } catch {
        return Promise.resolve(null);
      }
    }
    return Promise.resolve(null);
  };

  preset.addEventListener("click", async event => {
    event.preventDefault();
    event.stopPropagation();
    if (preset.disabled) return;
    const ids = [...current.ids];
    if (ids.length !== 1) return;
    const label = await promptPresetLabel();
    if (typeof label !== "string" || !label.trim()) return;
    try {
      const result = typeof presetSaver === "function" ? await presetSaver(ids, label.trim()) : false;
      if (result === true || result?.ok === true) {
        setFeedback(textFor("JN.NoteControls.PresetSaved", "Preset saved."), "success");
      } else {
        setFeedback(textFor("JN.NoteControls.PresetFailed", "The preset could not be saved."), "error");
      }
    } catch {
      setFeedback(textFor("JN.NoteControls.PresetFailed", "The preset could not be saved."), "error");
    }
  });

  const api = {
    element,
    notice,
    feedback,
    buttons: {
      auto, material: material.button, text: text.button, effects: effects.button,
      image, stamp, history, delete: remove, preset
    },
    update({ notes = [], lockedIds = [], readOnly = false, editingNoteId = null } = {}) {
      const ids = notes.map(note => note._id);
      const definitionRev = String(definitionRevision());
      if (appearanceCacheRevision !== definitionRev) {
        appearanceCache.clear();
        appearanceCacheRevision = definitionRev;
      }
      const appearanceSignature = notes.map(note => {
        const noteKey = [
          note._id, note.system?.revision ?? 0, note.system?.layout ?? "",
          JSON.stringify(note.system?.skin ?? null),
          JSON.stringify(note.system?.template ?? null),
          String(note.system?.body ?? "").length
        ].join("|");
        const cached = appearanceCache.get(note._id);
        if (cached && cached.noteKey === noteKey && cached.revision === definitionRev) {
          return cached.key;
        }
        if (typeof resolveNoteAppearance !== "function") return "";
        try {
          const value = resolveNoteAppearance(note._id);
          const key = value?.key ?? JSON.stringify(value ?? null);
          appearanceCache.set(note._id, { noteKey, revision: definitionRev, key });
          return key;
        } catch {
          return "unavailable";
        }
      }).join(";");
      const signature = [
        ids.join(","),
        lockedIds.join(","),
        readOnly ? "1" : "0",
        editingNoteId ?? "",
        notes.map(note => `${note.system?.layout ?? "plain"}|${JSON.stringify(note.system?.skin ?? null)}`).join(";"),
        appearanceSignature,
        definitionRev,
        notes.length === 1 && typeof storedAppearanceCheck === "function"
          ? (() => { try { return storedAppearanceCheck(notes[0]._id) ? "1" : "0"; } catch { return "e"; } })()
          : ""
      ].join("::");
      const changed = signature !== current.signature;
      current = { ids, notes, lockedIds, readOnly, editingNoteId, signature, open: current.open };
      element.dataset.noteId = ids.length === 1 ? ids[0] : "";
      if (!ids.length) {
        setOpen(null);
        element.hidden = true;
        return false;
      }
      element.hidden = false;
      // Pan/zoom and other geometry-only updates keep the same signature: no option DOM work.
      if (!changed) return true;
      if (changed) definitionsCache = new Map();
      const focus = captureFocus();
      const scroll = captureScroll();
      renderCanonical();
      renderDisabled();
      restoreScroll(scroll);
      restoreFocus(focus);
      if (changed) setFeedback("", "info");
      return true;
    },
    /** Connect the appearance facade used to list registered definitions. */
    setAppearance(appearance) {
      facade = appearance ?? null;
      definitionsCache = new Map();
      this.invalidateAppearance();
      renderCanonical();
      renderDisabled();
      return api;
    },
    /** The next update must re-resolve appearance (definition/settings/draft change). */
    invalidateAppearance() {
      appearanceCache = new Map();
      appearanceCacheRevision = null;
      return api;
    },
    /** JournalApp adds the effective-renderer and preset callbacks after canvas construction. */
    configure(callbacks = {}) {
      definitionsCache = new Map();
      if (Object.hasOwn(callbacks, "resolveEffectiveRendererId")) {
        effectiveRendererResolver = callbacks.resolveEffectiveRendererId;
      }
      if (Object.hasOwn(callbacks, "onSetNoteRenderers")) {
        rendererBatchWriter = callbacks.onSetNoteRenderers;
      }
      if (Object.hasOwn(callbacks, "onSaveNotePreset")) {
        presetSaver = callbacks.onSaveNotePreset;
      }
      if (Object.hasOwn(callbacks, "hasStoredNoteAppearance")) {
        storedAppearanceCheck = callbacks.hasStoredNoteAppearance;
      }
      renderDisabled();
      return api;
    },
    /** The column is anchored by CSS to the canvas right edge; kept for the canvas call seam. */
    position() {},
    hide() {
      setOpen(null);
      element.hidden = true;
    },
    isOpen() {
      return current.open !== null;
    },
    getSelectedIds() {
      return [...current.ids];
    }
  };

  const randomSeed = () => {
    try {
      if (globalThis.crypto?.getRandomValues) {
        const buffer = new Uint32Array(1);
        globalThis.crypto.getRandomValues(buffer);
        if (buffer[0]) return buffer[0];
      }
    } catch { /* fall through to Math.random */ }
    return (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
  };

  return api;
}

export default createSelectionBar;
