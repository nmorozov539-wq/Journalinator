/**
 * Selected-note control column view.
 *
 * Builds the one-shot DOM (toolbar, popover panels and option rows) and owns
 * option labels, mixed/value state and delta updates. It attaches the cosmetic
 * control handlers (material/text/effects options) and delegates open/close,
 * focus/scroll and write scheduling to the popover and write-queue modules.
 */

import { FONTS } from "../../skins/registry.mjs";
import { normalizeHex } from "../../appearance/schema.mjs";
import {
  MIXED, NO_SHADOW, TORN_EDGE, RECTANGLE_EDGE, PAPER_SHADOW,
  literal, commonNoteValue, colorHex, definitionColor
} from "./model.mjs";
import { createPopoverController } from "./popover.mjs";
import { isDirectWriteMode } from "../../store/write-mode.mjs";

const FONT_SAMPLE = "Aa";
const TYPE_ICONS = Object.freeze({
  "journalinator:plain": "fa-note-sticky",
  "journalinator:document": "fa-file-lines",
  "journalinator:profile": "fa-id-card"
});
const typeIcon = id => TYPE_ICONS[id] ?? "fa-file";
const STOCK_RENDERER_IDS = new Set([
  "journalinator:auto", "journalinator:plain", "journalinator:document", "journalinator:profile"
]);
const isStockRendererId = id => typeof id === "string" && STOCK_RENDERER_IDS.has(id);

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
  glyph.className = `fa-regular ${icon}`;
  glyph.setAttribute("aria-hidden", "true");
  element.append(text, glyph);
  return element;
}

function makePopover({ action, label, className, icon = "fa-circle" }) {
  const wrap = makeElement("div", "jn-note-control-wrap");
  const button = iconButton({ action, label, icon });
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");
  const popover = makeElement("div", `jn-note-popover ${className}`);
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", label);
  popover.hidden = true;
  wrap.append(button, popover);
  return { wrap, button, popover };
}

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

export function createSelectionView({
  t,
  textFor,
  getState,
  canonicalAvailable,
  getStoredAppearanceCheck,
  resolveNotes,
  definitions,
  updateNote,
  updateNoteDeferred,
  rendererDefinitions,
  effectiveRenderer,
  layerController = null,
  onPopoverChange = null
}) {
  const {
    materialDefinitions,
    textureDefinitions,
    shadowDefinitions,
    swatchDefinitions
  } = definitions;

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
    action: "auto", label: textFor("JN.NoteControls.Auto", "Auto"), icon: "fa-bolt"
  });
  auto.classList.add("jn-ap-note-auto-button");
  auto.setAttribute("aria-pressed", "false");

  // Type is the compact renderer chooser. Auto is a separate direct toggle and is never
  // duplicated in this list.
  const type = makePopover({
    action: "type", label: textFor("JN.NoteControls.Type", "Type"),
    className: "jn-note-type-panel", icon: "fa-file"
  });
  type.button.classList.add("jn-ap-note-type-button");
  const typeHeader = makeElement("div", "jn-note-popover-header");
  const typeTitle = makeElement("span", "jn-note-popover-title",
    textFor("JN.NoteControls.Type", "Type"));
  const typeMixed = makeElement("span", "jn-note-popover-mixed",
    textFor("JN.NoteAppearance.Mixed", "Mixed"));
  typeMixed.hidden = true;
  typeHeader.append(typeTitle, typeMixed);
  const typeList = makeElement("div", "jn-note-type-list");
  typeList.setAttribute("role", "radiogroup");
  typeList.setAttribute("aria-label", textFor("JN.NoteControls.Type", "Type"));
  const typeStatus = makeElement("p", "jn-renderer-status");
  const typeHelp = makeElement("p", "jn-inspector-help",
    textFor("JN.NoteControls.RenderingHelp", "Auto detects registered Markdown patterns. A manual type turns Auto off. Markdown stays unchanged."));
  type.popover.append(typeHeader, typeList, typeStatus, typeHelp);

  const material = makePopover({
    action: "material",
    label: textFor("JN.NoteControls.Material", "Material"),
    className: "jn-note-material-panel", icon: "fa-scroll"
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
    className: "jn-note-text-panel", icon: "fa-t"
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
  text.popover.append(textHeader, inkRow, fontList);

  const effects = makePopover({
    action: "effects",
    label: textFor("JN.NoteControls.Effects", "Effects"),
    className: "jn-note-effects-panel jn-ap-note-effects-popover", icon: "fa-wand-magic-sparkles"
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
    const group = makeElement("details", `jn-ap-note-effect ${className}`);
    group.append(makeElement("summary", "jn-ap-note-effect-title", textFor(titleKey, fallback)));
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
  const effectsWarning = makeElement("div", "jn-effects-warning",
    textFor("JN.NoteControls.EffectsWarning", "Caution, unfinished part"));
  effectsWarning.setAttribute("role", "note");
  effects.popover.append(effectsHeader, effectsBody, effectsWarning);

  const stamp = iconButton({
    action: "stamp", label: textFor("JN.NoteControls.Stamp", "Stamp"), icon: "fa-stamp"
  });
  const send = iconButton({
    action: "send", label: textFor("JN.Transfer.SendTo", "Send"), icon: "fa-paper-plane"
  });
  const history = iconButton({
    action: "history", label: textFor("JN.NoteControls.History", "History"),
    icon: "fa-clock-rotate-left"
  });
  const remove = iconButton({
    action: "delete", label: textFor("JN.NoteControls.Delete", "Delete"), icon: "fa-trash-can"
  });
  const presetPanel = makePopover({
    action: "preset", label: textFor("JN.NoteControls.SavePreset", "Save as preset"),
    className: "jn-note-preset-panel", icon: "fa-bookmark"
  });
  const preset = presetPanel.button;
  const presetName = makeElement("input", "jn-note-preset-name");
  presetName.type = "text"; presetName.maxLength = 120;
  presetName.setAttribute("aria-label", textFor("JN.NoteControls.PresetName", "Preset name"));
  const nameLabel = makeElement("label", "jn-compact-field", textFor("JN.NoteControls.PresetName", "Preset name"));
  nameLabel.append(presetName);
  const presetContent = makeElement("input", "jn-note-preset-content");
  presetContent.type = "checkbox";
  const contentLabel = makeElement("label", "jn-compact-field", textFor("JN.NoteControls.IncludeContent", "Include content (note text only)"));
  contentLabel.append(presetContent);
  const presetSave = makeElement("button", "jn-note-preset-save", textFor("JN.Common.Save", "Save"));
  presetSave.type = "button";
  presetPanel.popover.append(nameLabel, contentLabel, presetSave);

  const divider = () => makeElement("div", "jn-note-control-divider");
  let layer = null;
  if (layerController?.button && layerController?.element) {
    const wrap = makeElement("div", "jn-note-control-wrap");
    wrap.append(layerController.button, layerController.element);
    layer = {
      wrap, button: layerController.button, popover: layerController.element,
      scroll: () => layerController.element,
      onClose: () => layerController.close?.()
    };
  }

  // Appearance Effects and Save-as-preset are hibernated: their controls and popovers remain
  // built and wired under the hood for later customization, but are never mounted in the rail.
  const rendererDivider = divider();
  // Auto/Type are only mounted for non-stock custom renderers; ordinary notes keep the
  // visible visual controls (material/text/layer/actions) without the dormant effects/preset UI.
  element.append(
    material.wrap,
    text.wrap,
    ...(layer ? [layer.wrap] : []),
    divider(),
    stamp,
    send,
    history,
    divider(),
    remove,
    notice,
    feedback
  );

  const groupControls = (title, node) => {
    const group = makeElement("section", "jn-text-section");
    group.append(makeElement("h4", "jn-text-section-label", title), node);
    return group;
  };
  text.popover.append(groupControls(textFor("JN.NoteAppearance.Ink", "Ink"), inkRow),
    groupControls(textFor("JN.NoteAppearance.Font", "Font"), fontList));

  const popovers = {
    type: { ...type, scroll: () => type.popover },
    material: { ...material, scroll: () => material.popover },
    text: { ...text, scroll: () => text.popover }
  };
  if (layer) popovers.layer = layer;

  const popover = createPopoverController({ element, entries: popovers, onOpenChange: onPopoverChange });
  const { setOpen } = popover;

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

  const rendererChoices = () => {
    const stock = [
      ["journalinator:plain", "JN.Layout.Plain", "Plain"]
    ];
    const choices = new Map(stock.map(([id, key, fallback]) => [id, {
      label: textFor(key, fallback), icon: typeIcon(id), unavailable: false
    }]));
    for (const definition of rendererDefinitions()) {
      if (!definition?.id || isStockRendererId(definition.id) || choices.has(definition.id)) continue;
      const label = definition.labelKey ? t(definition.labelKey) : definition.label;
      choices.set(definition.id, {
        label: label && label !== definition.labelKey ? label : (definition.label ?? definition.id),
        icon: typeIcon(definition.id), unavailable: false
      });
    }
    return choices;
  };

  const renderType = appearances => {
    const choices = rendererChoices();
    const rendererValues = appearances.map(value => value?.rendererId ?? null);
    const total = rendererValues.length;
    const autoCount = rendererValues.filter(value => value === "journalinator:auto").length;
    const allAuto = total > 0 && autoCount === total;
    const allManual = total > 0 && autoCount === 0;
    const manual = commonNoteValue(appearances, value => value?.rendererId);
    const effective = getState().ids.map(id => {
      try { return effectiveRenderer(id) ?? null; } catch { return null; }
    });
    const effectiveCommon = effective.length && effective.every(id => id === effective[0])
      ? effective[0] : MIXED;
    const displayed = allManual ? manual : effectiveCommon;
    if (typeof displayed === "string" && !choices.has(displayed)) {
      const reason = textFor("JN.NoteAppearance.Unavailable", "Unavailable");
      choices.set(displayed, {
        label: `${displayed} (${reason})`, icon: typeIcon(displayed), unavailable: true
      });
    }
    const mixed = displayed === MIXED || displayed == null;
    typeList.replaceChildren(...[...choices].map(([id, choice]) => {
      const row = makeElement("button", "jn-note-type-choice");
      row.type = "button";
      row.dataset.rendererId = id;
      row.setAttribute("role", "radio");
      const selected = !mixed && id === displayed;
      row.classList.toggle("is-selected", selected);
      row.setAttribute("aria-checked", String(selected));
      row.setAttribute("aria-pressed", String(selected));
      if (choice.unavailable) {
        row.disabled = true;
        row.classList.add("is-unavailable");
        row.setAttribute("aria-disabled", "true");
        row.setAttribute("title", choice.label);
      }
      const glyph = document.createElement("i");
      glyph.className = `fa-solid ${choice.icon}`;
      glyph.setAttribute("aria-hidden", "true");
      row.append(glyph, makeElement("span", "jn-note-type-label", choice.label));
      if (selected && allAuto) {
        row.append(makeElement("span", "jn-note-type-auto",
          textFor("JN.NoteControls.AutoTag", "auto")));
      }
      if (!choice.unavailable) {
        row.addEventListener("click", event => {
          event.preventDefault();
          event.stopPropagation();
          if (row.disabled) return;
          updateNote({ rendererId: id });
        });
      }
      return row;
    }));
    typeList.dataset.mixed = mixed ? "true" : "false";
    typeMixed.hidden = !mixed;
    type.button.classList.toggle("is-mixed", mixed);
    const shownLabel = mixed ? textFor("JN.NoteAppearance.Mixed", "Mixed")
      : (choices.get(displayed)?.label ?? displayed);
    const typeName = textFor("JN.NoteControls.Type", "Type");
    const title = mixed ? `${typeName} — ${shownLabel}` : `${typeName}: ${shownLabel}`;
    type.button.dataset.stateLabel = title;
    type.button.setAttribute("aria-label", title);
    type.button.setAttribute("title", title);
    const glyph = type.button.querySelector("i");
    if (glyph) glyph.className = `fa-solid ${mixed ? "fa-file" : typeIcon(displayed)}`;
    typeStatus.textContent = allAuto
      ? `${textFor("JN.NoteControls.AutoOn", "Auto rendering on")} → ${mixed ? shownLabel : choices.get(displayed)?.label ?? displayed}`
      : allManual
        ? `${textFor("JN.NoteControls.Manual", "Manual")}: ${mixed ? shownLabel : choices.get(displayed)?.label ?? displayed}`
        : `${textFor("JN.NoteControls.AutoMixed", "Auto (mixed)")} → ${mixed ? shownLabel : choices.get(displayed)?.label ?? displayed}`;

    const autoLabel = textFor("JN.NoteControls.Auto", "Auto");
    const autoMixed = autoCount > 0 && autoCount < total;
    const autoOn = total > 0 && autoCount === total;
    auto.classList.toggle("is-selected", autoOn);
    auto.classList.toggle("is-mixed", autoMixed);
    auto.dataset.mixed = autoMixed ? "true" : "false";
    auto.setAttribute("aria-pressed", String(autoOn));
    const state = autoMixed
      ? textFor("JN.NoteControls.AutoMixed", `${autoLabel} (mixed)`)
      : (autoOn ? textFor("JN.NoteControls.AutoOn", `${autoLabel} on`)
        : textFor("JN.NoteControls.AutoOff", `${autoLabel} off`));
    const help = textFor("JN.NoteControls.AutoHelp",
      "Auto chooses the note renderer from its content. Click to switch it on or off.");
    const autoText = auto.querySelector(".jn-note-control-label");
    if (autoText) autoText.textContent = state;
    auto.dataset.stateLabel = `${state} — ${help}`;
    auto.setAttribute("aria-label", `${state} — ${help}`);
    auto.setAttribute("title", `${state} — ${help}`);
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
    for (const [group, enabled] of [[textureGroup, textureEnable], [tornGroup, tornEnable],
      [tiltGroup, tiltEnable], [shadowGroup, shadowEnable]]) {
      group.classList.toggle("is-disabled", !enabled.checked && !enabled.indeterminate);
    }
    effectsMixed.hidden = !mixed;
    effects.button.classList.toggle("is-mixed", mixed);
    const label = textFor("JN.NoteControls.Effects", "Effects");
    const title = mixed ? `${label} — ${textFor("JN.NoteAppearance.Mixed", "Mixed")}` : label;
    effects.button.dataset.stateLabel = title;
    effects.button.setAttribute("aria-label", title);
    effects.button.setAttribute("title", title);
  };

  const hasNonStockRenderer = appearances => {
    const current = appearances.map(value => value?.rendererId).filter(Boolean);
    const effective = getState().ids.map(id => {
      try { return effectiveRenderer(id) ?? null; } catch { return null; }
    });
    return [...current, ...effective]
      .some(id => typeof id === "string" && id && !isStockRendererId(id));
  };

  const setRendererControlsVisible = visible => {
    if (visible) {
      if (auto.parentElement !== element) {
        element.insertBefore(rendererDivider, material.wrap);
        element.insertBefore(type.wrap, rendererDivider);
        element.insertBefore(auto, type.wrap);
      }
      return;
    }
    if (popover.openName() === "type") setOpen(null);
    auto.remove();
    type.wrap.remove();
    rendererDivider.remove();
  };

  const renderCanonical = () => {
    const appearances = resolveNotes();
    const showRendererControls = hasNonStockRenderer(appearances);
    setRendererControlsVisible(showRendererControls);
    if (showRendererControls) renderType(appearances);
    layerController?.updateControl?.();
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
    const state = getState();
    const ids = state.ids;
    const blocked = state.readOnly || state.lockedIds.length > 0;
    const single = ids.length === 1;
    const canonical = canonicalAvailable();
    const lockReason = state.readOnly
      ? textFor("JN.Selection.ReadOnly", "Read-only: controls are disabled.")
      : textFor("JN.Selection.LockedGroup", "A note in this selection is being edited.");
    const singleReason = textFor("JN.NoteControls.SingleNote", "Select one note.");
    const unavailableReason = canonical
      ? "" : textFor("JN.NoteControls.AppearanceUnavailable", "Appearance is unavailable.");
    const cosmeticReason = blocked ? lockReason : unavailableReason;

    for (const row of typeList.querySelectorAll(".jn-note-type-choice")) {
      row.disabled = blocked || !canonical || row.classList.contains("is-unavailable");
    }
    setButtonState(type.button, blocked || !canonical, cosmeticReason);
    setButtonState(auto, blocked || !canonical, cosmeticReason);
    setButtonState(material.button, blocked || !canonical, cosmeticReason);
    setButtonState(text.button, blocked || !canonical, cosmeticReason);
    setButtonState(effects.button, blocked || !canonical, cosmeticReason);
    layerController?.updateControl?.();
    setButtonState(stamp, blocked || !single, blocked ? lockReason : singleReason);
    const offlineBlocked = !isDirectWriteMode() && !globalThis.game?.users?.activeGM;
    setButtonState(send, blocked || !ids.length || offlineBlocked,
      blocked ? lockReason : "");
    send.classList.toggle("disabled", send.disabled);
    setButtonState(history, blocked || !single, blocked ? lockReason : singleReason);
    setButtonState(remove, blocked || !ids.length, lockReason);
    let stored = true;
    const storedAppearanceCheck = getStoredAppearanceCheck?.();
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
    presetSave.disabled = preset.disabled;
    presetName.disabled = preset.disabled;
    presetContent.disabled = preset.disabled;

    notice.hidden = !blocked;
    if (blocked) notice.textContent = state.readOnly
      ? textFor("JN.Selection.ReadOnly", "Read-only: controls are disabled.")
      : textFor("JN.Selection.LockedGroup", "A note in this selection is being edited.");
  };

  // --- Cosmetic control handlers ---------------------------------------------------------
  for (const [name, entry] of Object.entries(popovers)) {
    entry.button.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      if (entry.button.disabled) return;
      setOpen(popover.openName() === name ? null : name);
    });
  }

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

  const currentTexture = () => resolveNotes().find(Boolean)?.material?.texture ?? {};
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

  const currentTilt = () => resolveNotes().find(Boolean)?.effects?.tilt ?? {};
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
      const resolved = resolveNotes();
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

  return {
    element,
    notice,
    feedback,
    presetChoice: () => ({ label: presetName.value, includeContent: presetContent.checked }),
    buttons: {
      auto, type: type.button, material: material.button, text: text.button, effects: effects.button,
      ...(layer ? { layer: layer.button } : {}),
      stamp, send, history, delete: remove, preset, presetSave
    },
    setOpen,
    openName: popover.openName,
    isOpen: popover.isOpen,
    captureFocus: popover.captureFocus,
    restoreFocus: popover.restoreFocus,
    captureScroll: popover.captureScroll,
    restoreScroll: popover.restoreScroll,
    setFeedback,
    renderCanonical,
    renderDisabled
  };
}
