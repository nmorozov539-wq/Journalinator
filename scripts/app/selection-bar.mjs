/**
 * Selected-note control column.
 *
 * R4 replaces the floating horizontal note toolbar with the existing right-side column
 * pattern used by the link inspector: small icon buttons at the canvas right edge, labels
 * appearing on hover/focus, and anchored popovers. The column owns only DOM/local state;
 * every mutation is a callback so JournalApp can use the existing short lease/write path.
 *
 * Offered controls: Edit, Add image (camera+), Appearance, More
 * (History/Send/Copy/Delete). Layout is intentionally absent: presentation is inferred from
 * the Markdown body. Sizing is automatic and restored by double-clicking the resize handle,
 * so the column carries no Size/Auto button. The link column is a separate, unchanged surface.
 */

import { FONTS, PAPERS, resolveSkin, isPaper, isFont } from "../skins/registry.mjs";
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

function colorHex(value) {
  if (typeof value === "string") return normalizeHex(value) ?? value;
  if (value?.type === "literal") return normalizeHex(value.value) ?? value.value ?? null;
  return typeof value?.fallback === "string" ? normalizeHex(value.fallback) ?? value.fallback : null;
}

function definitionColor(definition) {
  return colorHex(definition?.defaults?.color);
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

function menuButton({ label, action, role = "menuitem", pressed }) {
  const element = document.createElement("button");
  element.type = "button";
  element.className = "jn-selection-menu-item";
  element.dataset.action = action;
  element.setAttribute("role", role);
  if (typeof pressed === "boolean") element.setAttribute("aria-checked", String(pressed));
  element.textContent = label;
  return element;
}

export function createSelectionBar({
  t,
  onEdit,
  onAddImage,
  onStamp,
  onAppearance,
  onHistory,
  onSend,
  onCopy,
  onDelete,
  onChooseBackground,
  resolveNoteAppearance = null,
  onUpdateNoteAppearance = null,
  definitions: definitionsSource = null,
  appearance: appearanceFacade = null
} = {}) {
  let definitionsProvider = definitionsSource;
  let facade = appearanceFacade;
  const element = document.createElement("div");
  element.className = "jn-note-controls";
  element.setAttribute("role", "toolbar");
  element.setAttribute("aria-orientation", "vertical");
  element.setAttribute("aria-label", t("JN.Selection.Toolbar"));
  element.hidden = true;

  const notice = document.createElement("div");
  notice.className = "jn-selection-notice";
  notice.setAttribute("role", "status");
  notice.hidden = true;

  const edit = iconButton({ action: "edit", label: t("JN.Selection.Edit"), icon: "fa-pen" });

  const image = iconButton({
    action: "image",
    label: t("JN.Selection.AddImage"),
    icon: "fa-camera"
  });
  const plus = document.createElement("span");
  plus.className = "jn-note-control-plus";
  plus.setAttribute("aria-hidden", "true");
  plus.textContent = "+";
  image.appendChild(plus);

  const stamp = iconButton({
    action: "stamp",
    label: t("JN.Stamp.Add"),
    icon: "fa-stamp"
  });

  const appearanceWrap = document.createElement("div");
  appearanceWrap.className = "jn-note-control-wrap";
  const appearanceButton = iconButton({
    action: "appearance",
    label: t("JN.Selection.Appearance"),
    icon: "fa-palette"
  });
  appearanceButton.setAttribute("aria-haspopup", "dialog");
  appearanceButton.setAttribute("aria-expanded", "false");
  const appearancePopover = document.createElement("div");
  appearancePopover.className = "jn-note-popover jn-selection-popover jn-selection-appearance";
  appearancePopover.setAttribute("role", "dialog");
  appearancePopover.setAttribute("aria-label", t("JN.Selection.Appearance"));
  appearancePopover.hidden = true;
  appearanceWrap.append(appearanceButton, appearancePopover);

  const moreWrap = document.createElement("div");
  moreWrap.className = "jn-note-control-wrap";
  const moreButton = iconButton({
    action: "more",
    label: t("JN.Selection.More"),
    icon: "fa-ellipsis"
  });
  moreButton.setAttribute("aria-haspopup", "menu");
  moreButton.setAttribute("aria-expanded", "false");
  const moreMenu = document.createElement("div");
  moreMenu.className = "jn-note-popover jn-selection-popover jn-selection-more";
  moreMenu.setAttribute("role", "menu");
  moreMenu.hidden = true;
  moreWrap.append(moreButton, moreMenu);

  element.append(edit, image, stamp, appearanceWrap, moreWrap, notice);

  // --- Appearance rows ---------------------------------------------------------------
  const paperRow = document.createElement("div");
  paperRow.className = "jn-selection-row jn-selection-paper";
  paperRow.append(Object.assign(document.createElement("span"), {
    className: "jn-selection-row-label", textContent: t("JN.Skin.Paper")
  }));
  const paperGroup = document.createElement("div");
  paperGroup.className = "jn-selection-swatches";
  paperGroup.setAttribute("role", "radiogroup");
  paperGroup.setAttribute("aria-label", t("JN.Skin.Paper"));
  const paperButtons = new Map();
  for (const [id, paper] of Object.entries(PAPERS)) {
    const choice = menuButton({
      label: t(paper.labelKey), action: id, role: "radio", pressed: false
    });
    choice.className = "jn-selection-swatch";
    choice.dataset.paper = id;
    paperGroup.appendChild(choice);
    paperButtons.set(id, choice);
  }
  paperRow.appendChild(paperGroup);

  const fontRow = document.createElement("div");
  fontRow.className = "jn-selection-row jn-selection-font";
  fontRow.append(Object.assign(document.createElement("span"), {
    className: "jn-selection-row-label", textContent: t("JN.Skin.Font")
  }));
  const fontGroup = document.createElement("div");
  fontGroup.className = "jn-selection-fonts";
  fontGroup.setAttribute("role", "radiogroup");
  fontGroup.setAttribute("aria-label", t("JN.Skin.Font"));
  const fontButtons = new Map();
  for (const [id, font] of Object.entries(FONTS)) {
    const choice = menuButton({
      label: t(font.labelKey), action: id, role: "radio", pressed: false
    });
    choice.className = "jn-selection-font-choice";
    choice.dataset.font = id;
    fontGroup.appendChild(choice);
    fontButtons.set(id, choice);
  }
  fontRow.appendChild(fontGroup);

  const tornRow = document.createElement("label");
  tornRow.className = "jn-selection-row jn-selection-torn";
  const tornText = document.createElement("span");
  tornText.className = "jn-selection-row-label";
  tornText.textContent = t("JN.Skin.Torn");
  const tornInput = document.createElement("input");
  tornInput.type = "checkbox";
  tornInput.className = "jn-selection-torn-input";
  tornRow.append(tornText, tornInput);

  const backgroundRow = document.createElement("div");
  backgroundRow.className = "jn-selection-row jn-selection-background";
  backgroundRow.append(Object.assign(document.createElement("span"), {
    className: "jn-selection-row-label", textContent: t("JN.Skin.BackgroundImage")
  }));
  const backgroundActions = document.createElement("div");
  backgroundActions.className = "jn-selection-background-actions";
  const backgroundChoose = menuButton({
    label: t("JN.Skin.Choose"), action: "background-choose"
  });
  backgroundChoose.className = "jn-selection-background-choose";
  const backgroundRemove = menuButton({
    label: t("JN.Skin.Remove"), action: "background-remove"
  });
  backgroundRemove.className = "jn-selection-background-remove";
  backgroundActions.append(backgroundChoose, backgroundRemove);
  backgroundRow.appendChild(backgroundActions);

  const legacyRows = [paperRow, fontRow, tornRow, backgroundRow];
  appearancePopover.append(...legacyRows);

  // --- Canonical note appearance controls --------------------------------------------------
  // Present only when the host resolves canonical NoteSettings. Until then the legacy rows
  // above keep their exact DOM, order and behaviour.
  const textFor = (key, fallback) => {
    let value = null;
    try { value = t?.(key); } catch { value = null; }
    return value && value !== key ? value : fallback;
  };
  const canonical = makeElement("div", "jn-note-appearance-canonical");
  canonical.dataset.jnNoteAppearance = "";
  canonical.hidden = true;

  const typeRow = makeElement("div", "jn-selection-row jn-ap-note-type");
  typeRow.append(makeElement("span", "jn-selection-row-label", textFor("JN.NoteAppearance.Type", "Type")));
  const typeButton = makeElement("button", "jn-ap-note-type-button");
  typeButton.type = "button";
  typeButton.setAttribute("aria-haspopup", "true");
  typeButton.setAttribute("aria-expanded", "false");
  const typePanel = makeElement("div", "jn-ap-note-type-panel");
  typePanel.hidden = true;
  const typeGrid = makeElement("div", "jn-ap-note-type-grid");
  const autoBlock = makeElement("div", "jn-ap-note-auto");
  const autoHeader = makeElement("div", "jn-ap-note-auto-header");
  autoHeader.append(
    makeElement("span", "jn-ap-note-auto-title", textFor("JN.NoteAppearance.AutoOrder", "Auto order")),
    makeElement("span", "jn-ap-note-auto-mixed", textFor("JN.NoteAppearance.Mixed", "Mixed"))
  );
  const autoList = makeElement("div", "jn-ap-note-auto-list");
  autoBlock.append(autoHeader, autoList);
  typePanel.append(typeGrid, autoBlock);
  typeRow.append(typeButton, typePanel);

  const materialRow = makeElement("div", "jn-selection-row jn-ap-note-material");
  materialRow.append(makeElement("span", "jn-selection-row-label",
    textFor("JN.NoteAppearance.Material", "Material")));
  const materialGrid = makeElement("div", "jn-ap-note-materials");
  materialRow.append(materialGrid);

  const inkRow = makeElement("div", "jn-selection-row jn-ap-note-ink");
  inkRow.append(makeElement("span", "jn-selection-row-label", textFor("JN.NoteAppearance.Ink", "Ink")));
  const inkWell = makeElement("div", "jn-ap-note-ink-well");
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
  const inkSwatches = makeElement("div", "jn-ap-note-ink-swatches");
  inkWell.append(inkNative, inkHex, inkSwatches);
  inkRow.append(inkWell);

  const fontRowCanonical = makeElement("div", "jn-selection-row jn-ap-note-font");
  fontRowCanonical.append(makeElement("span", "jn-selection-row-label",
    textFor("JN.NoteAppearance.Font", "Font")));
  const fontList = makeElement("div", "jn-ap-note-fonts");
  fontRowCanonical.append(fontList);

  const effectsRow = makeElement("div", "jn-selection-row jn-ap-note-effects");
  effectsRow.append(makeElement("span", "jn-selection-row-label",
    textFor("JN.NoteAppearance.Effects", "Effects")));
  const effectsButton = makeElement("button", "jn-ap-note-effects-button",
    textFor("JN.NoteAppearance.Effects", "Effects"));
  effectsButton.type = "button";
  effectsButton.setAttribute("aria-expanded", "false");
  effectsRow.append(effectsButton);

  const effectsPopover = makeElement("div", "jn-ap-note-effects-popover");
  effectsPopover.setAttribute("role", "dialog");
  effectsPopover.setAttribute("aria-label", textFor("JN.NoteAppearance.Effects", "Effects"));
  effectsPopover.hidden = true;

  const effectGroup = (className, titleKey, fallback) => {
    const group = makeElement("div", `jn-ap-note-effect ${className}`);
    group.append(makeElement("div", "jn-ap-note-effect-title", textFor(titleKey, fallback)));
    return group;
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
  const textureStrength = document.createElement("input");
  textureStrength.type = "range";
  textureStrength.min = "0";
  textureStrength.max = "1";
  textureStrength.step = "0.01";
  textureStrength.className = "jn-ap-note-texture-strength";
  textureGroup.append(textureEnableLabel, textureThumb, textureSelect, textureScale, textureStrength);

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
  tornGroup.append(tornEnableLabel, tornAmount);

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
  const tiltSeed = makeElement("span", "jn-ap-note-tilt-seed");
  const tiltReroll = makeElement("button", "jn-ap-note-tilt-reroll",
    textFor("JN.NoteAppearance.Reroll", "Re-roll"));
  tiltReroll.type = "button";
  tiltGroup.append(tiltEnableLabel, tiltAmplitude, tiltSeed, tiltReroll);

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

  const effectsDone = makeElement("button", "jn-ap-note-effects-done",
    textFor("JN.NoteAppearance.Done", "Done"));
  effectsDone.type = "button";
  effectsPopover.append(textureGroup, tornGroup, tiltGroup, shadowGroup, effectsDone);

  canonical.append(typeRow, materialRow, inkRow, fontRowCanonical, effectsRow, effectsPopover);

  const historyItem = menuButton({ label: t("JN.Selection.History"), action: "history" });
  const sendItem = menuButton({ label: t("JN.Transfer.SendTo"), action: "send" });
  const copyItem = menuButton({ label: t("JN.Selection.Copy"), action: "copy" });
  const deleteItem = menuButton({ label: t("JN.Common.Delete"), action: "delete" });
  deleteItem.classList.add("jn-selection-delete");
  moreMenu.append(historyItem, sendItem, copyItem, deleteItem);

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

  const setOpen = open => {
    removeDismiss();
    current.open = open;
    appearancePopover.hidden = open !== "appearance";
    moreMenu.hidden = open !== "more";
    appearanceButton.setAttribute("aria-expanded", String(open === "appearance"));
    moreButton.setAttribute("aria-expanded", String(open === "more"));
    if (!open) return;
    const wrap = open === "appearance" ? appearanceWrap : moreWrap;
    dismiss = event => {
      if (wrap.contains(event.target) || element.contains(event.target)) return;
      setOpen(null);
    };
    keydown = event => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(null);
      (open === "appearance" ? appearanceButton : moreButton).focus({ preventScroll: true });
    };
    doc().addEventListener("pointerdown", dismiss, true);
    doc().addEventListener("keydown", keydown, true);
  };

  const getIds = () => current.ids;

  const renderAppearance = () => {
    const skins = current.notes.map(note => resolveSkin(note));
    const common = key => {
      const value = skins[0]?.[key];
      return skins.length > 0 && skins.every(skin => skin[key] === value) ? value : null;
    };
    const paper = common("paper");
    const font = common("font");
    for (const [id, choice] of paperButtons) {
      const checked = id === paper;
      choice.setAttribute("aria-checked", String(checked));
      choice.classList.toggle("is-selected", checked);
    }
    for (const [id, choice] of fontButtons) {
      const checked = id === font;
      choice.setAttribute("aria-checked", String(checked));
      choice.classList.toggle("is-selected", checked);
    }
    const torn = common("torn");
    tornInput.checked = torn === true;
    tornInput.indeterminate = torn === null;
    const background = common("backgroundImage");
    backgroundRemove.disabled = !background;
  };

  // --- Canonical appearance state and rendering -------------------------------------------
  const canonicalAvailable = () =>
    typeof resolveNoteAppearance === "function" && typeof onUpdateNoteAppearance === "function";

  const definitionsFor = kind => {
    const source = facade?.definitions ?? definitionsProvider;
    try {
      if (typeof source?.list === "function") return source.list({ kind }) ?? [];
      if (typeof source === "function") return source(kind) ?? [];
      if (Array.isArray(source)) return source.filter(definition => !kind || definition.kind === kind);
    } catch {
      return [];
    }
    return [];
  };

  const noteContext = () => ({
    notes: current.notes.map(note => ({
      noteId: note._id,
      legacySelectedLayout: note.system?.layout === "profile" ? "profile" : "plain"
    }))
  });

  const noteWriteQueue = [];
  let noteWriteBusy = false;
  const updateNote = (patch, extraContext = null) => {
    if (!canonicalAvailable() || !current.ids.length) return;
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
    // The first write starts synchronously; overlapping slider/colour events
    // queue, so they cannot reuse/release the same short lease or race revisions.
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

  const rendererPreview = definition => {
    const preview = makeElement("span", "jn-ap-note-type-preview");
    preview.dataset.previewFor = definition.id;
    const id = definition.id;
    if (id === "journalinator:profile") {
      preview.append(makeElement("span", "jn-ap-note-type-portrait"));
    }
    if (id === "journalinator:document") {
      preview.append(makeElement("span", "jn-ap-note-type-rule"));
    }
    for (let index = 0; index < 3; index += 1) {
      preview.append(makeElement("span", "jn-ap-note-type-line"));
    }
    if (id === "journalinator:auto") preview.classList.add("jn-ap-note-type-preview-auto");
    return preview;
  };

  const rendererDescription = definition => {
    switch (definition.id) {
      case "journalinator:auto": return textFor("JN.NoteAppearance.RendererAuto",
        "Uses the first enabled Auto renderer that matches.");
      case "journalinator:plain": return textFor("JN.NoteAppearance.RendererPlain",
        "Renders the body as ordinary Markdown.");
      case "journalinator:document": return textFor("JN.NoteAppearance.RendererDocument",
        "Renders a titled document.");
      case "journalinator:profile": return textFor("JN.NoteAppearance.RendererProfile",
        "Renders a title, portrait and caption.");
      default: return textFor("JN.NoteAppearance.RendererCustom", "Custom note renderer.");
    }
  };

  const makeOption = (select, value, label, { missing = false } = {}) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    if (missing) option.dataset.missing = "true";
    select.append(option);
    return option;
  };

  const rendererDefinitions = () => definitionsFor("note-renderer")
    .filter(definition => definition && typeof definition.id === "string");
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

  let canonicalState = {
    appearances: [], renderer: MIXED, material: MIXED, ink: MIXED, font: MIXED,
    texture: null, edge: null, tilt: null, shadow: MIXED, auto: []
  };

  const renderAutoList = (definitions, appearances, autoValue) => {
    autoList.replaceChildren();
    const mixed = autoValue === MIXED;
    const first = appearances.find(Boolean);
    const base = Array.isArray(autoValue) ? autoValue
      : (Array.isArray(first?.autoRenderers) ? first.autoRenderers : []);
    markMixed(autoBlock, mixed);
    autoHeader.querySelector(".jn-ap-note-auto-mixed").hidden = !mixed;
    const byId = new Map(definitions.map(definition => [definition.id, definition]));
    const ordered = [...base];
    for (const definition of definitions) {
      if (definition.id !== "journalinator:auto" && !ordered.includes(definition.id)) {
        ordered.push(definition.id);
      }
    }
    if (!ordered.length) {
      autoList.append(makeElement("div", "jn-ap-note-auto-empty",
        textFor("JN.NoteAppearance.NoAutoRenderers", "No registered renderers")));
      return;
    }
    for (const id of ordered) {
      const definition = byId.get(id) ?? null;
      const row = makeElement("div", "jn-ap-note-auto-row");
      row.dataset.rendererId = id;
      if (!definition) row.classList.add("jn-ap-note-auto-missing");
      const check = document.createElement("input");
      check.type = "checkbox";
      check.className = "jn-ap-note-auto-check";
      check.checked = base.includes(id);
      check.indeterminate = mixed;
      if (mixed) check.setAttribute("aria-checked", "mixed");
      check.setAttribute("aria-label", definition?.label ?? id);
      const name = makeElement("span", "jn-ap-note-auto-name",
        definition?.label ?? `${id} (${textFor("JN.NoteAppearance.Unavailable", "unavailable")})`);
      const up = makeElement("button", "jn-ap-note-auto-up", "\u2191");
      const down = makeElement("button", "jn-ap-note-auto-down", "\u2193");
      up.type = "button";
      down.type = "button";
      up.dataset.direction = "up";
      down.dataset.direction = "down";
      up.setAttribute("aria-label", textFor("JN.NoteAppearance.MoveUp", "Move up"));
      down.setAttribute("aria-label", textFor("JN.NoteAppearance.MoveDown", "Move down"));
      const enabledIndex = base.indexOf(id);
      up.disabled = enabledIndex <= 0;
      down.disabled = enabledIndex < 0 || enabledIndex >= base.length - 1;
      check.addEventListener("change", event => {
        event.preventDefault();
        event.stopPropagation();
        const next = check.checked
          ? [...base.filter(entry => entry !== id), id]
          : base.filter(entry => entry !== id);
        updateNote({ autoRenderers: next });
      });
      const move = direction => event => {
        event.preventDefault();
        event.stopPropagation();
        const index = base.indexOf(id);
        if (index < 0) return;
        const target = direction === "up" ? index - 1 : index + 1;
        if (target < 0 || target >= base.length) return;
        const next = [...base];
        [next[index], next[target]] = [next[target], next[index]];
        updateNote({ autoRenderers: next });
      };
      up.addEventListener("click", move("up"));
      down.addEventListener("click", move("down"));
      row.append(check, name, up, down);
      autoList.append(row);
    }
  };

  const renderCanonical = () => {
    const active = canonicalAvailable();
    canonical.hidden = !active;
    for (const row of legacyRows) row.hidden = active;
    if (!active) {
      canonical.remove();
      return;
    }
    if (canonical.parentElement !== appearancePopover) appearancePopover.append(canonical);

    const appearances = resolvedNotes();
    const first = appearances.find(Boolean) ?? null;
    const defs = rendererDefinitions();
    const renderer = commonValue(appearances, value => value?.rendererId ?? null);
    const material = commonValue(appearances, value => value?.material?.definitionId ?? null);
    const ink = commonValue(appearances, value => colorHex(value?.material?.ink));
    const font = commonValue(appearances, value => value?.material?.font ?? null);
    const texture = commonValue(appearances, value => value?.material?.texture ?? null);
    const edge = commonValue(appearances, value => value?.effects?.edge ?? null);
    const tilt = commonValue(appearances, value => value?.effects?.tilt ?? null);
    const shadow = commonValue(appearances, value => value?.effects?.shadow?.definitionId ?? null);
    const auto = commonValue(appearances, value => value?.autoRenderers ?? []);

    canonicalState = { appearances, renderer, material, ink, font, texture, edge, tilt, shadow, auto };

    // Type grid: structural previews for every registered renderer.
    typeGrid.replaceChildren();
    for (const definition of defs) {
      const card = makeElement("button", "jn-ap-note-type-card");
      card.type = "button";
      card.dataset.rendererId = definition.id;
      card.append(rendererPreview(definition));
      card.append(makeElement("span", "jn-ap-note-type-name", definition.label));
      card.append(makeElement("span", "jn-ap-note-type-description", rendererDescription(definition)));
      const selected = renderer === definition.id;
      card.classList.toggle("is-selected", selected);
      card.setAttribute("aria-pressed", String(selected));
      card.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        updateNote({ rendererId: definition.id });
        if (definition.id === "journalinator:auto") {
          typePanel.hidden = false;
          typeButton.setAttribute("aria-expanded", "true");
        }
      });
      typeGrid.append(card);
    }
    const missingRenderers = [...new Set(appearances
      .map(value => value?.rendererId)
      .filter(id => typeof id === "string" && !defs.some(definition => definition.id === id)))];
    for (const id of missingRenderers) {
      const card = makeElement("button", "jn-ap-note-type-card jn-ap-note-type-unavailable");
      card.type = "button";
      card.dataset.rendererId = id;
      card.append(rendererPreview({ id }));
      card.append(makeElement("span", "jn-ap-note-type-name", id));
      card.append(makeElement("span", "jn-ap-note-type-description",
        textFor("JN.NoteAppearance.RendererUnavailable", "Saved renderer is unavailable.")));
      if (renderer === id) {
        card.classList.add("is-selected");
        card.setAttribute("aria-pressed", "true");
      }
      typeGrid.append(card);
    }
    const rendererLabel = renderer === MIXED
      ? textFor("JN.NoteAppearance.Mixed", "Mixed")
      : (defs.find(definition => definition.id === renderer)?.label ?? renderer ?? "");
    typeButton.textContent = rendererLabel;
    typeButton.classList.toggle("is-mixed", renderer === MIXED);
    typeButton.dataset.rendererId = typeof renderer === "string" ? renderer : "";

    renderAutoList(defs, appearances, auto);

    // Material paper cards.
    materialGrid.replaceChildren();
    const materials = materialDefinitions();
    for (const definition of materials) {
      const card = makeElement("button", "jn-ap-note-material-card");
      card.type = "button";
      card.dataset.materialId = definition.id;
      const swatch = makeElement("span", "jn-ap-note-material-swatch");
      const color = definitionColor(definition);
      if (color) swatch.style.backgroundColor = color;
      card.append(swatch, makeElement("span", "jn-ap-note-material-name", definition.label));
      const selected = material === definition.id;
      card.classList.toggle("is-selected", selected);
      card.setAttribute("aria-pressed", String(selected));
      card.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        const patch = { definitionId: definition.id };
        if (color) patch.color = literal(color);
        // Material and font are independent. Preserve only common ink/font values;
        // a mixed selection must not be flattened to the first note.
        const currentInk = commonValue(appearances, value => colorHex(value?.material?.ink));
        if (currentInk && currentInk !== MIXED) patch.ink = literal(currentInk);
        const currentFont = commonValue(appearances, value => value?.material?.font ?? null);
        if (currentFont && currentFont !== MIXED) patch.font = currentFont;
        updateNote({ material: patch });
      });
      materialGrid.append(card);
    }
    const missingMaterials = [...new Set(appearances
      .map(value => value?.material?.definitionId)
      .filter(id => typeof id === "string" && !materials.some(definition => definition.id === id)))];
    for (const id of missingMaterials) {
      const card = makeElement("button", "jn-ap-note-material-card jn-ap-note-material-unavailable");
      card.type = "button";
      card.dataset.materialId = id;
      card.append(makeElement("span", "jn-ap-note-material-swatch"));
      card.append(makeElement("span", "jn-ap-note-material-name", id));
      if (material === id) {
        card.classList.add("is-selected");
        card.setAttribute("aria-pressed", "true");
      }
      materialGrid.append(card);
    }
    markMixed(materialGrid, material === MIXED);

    // Ink well.
    const inkValue = colorHex(ink) ?? colorHex(first?.material?.ink) ?? "#000000";
    const inkMixed = ink === MIXED;
    markMixed(inkWell, inkMixed);
    if (/^#[0-9a-f]{6}$/i.test(inkValue)) inkNative.value = inkValue.toLowerCase();
    inkHex.value = inkValue;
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
      swatch.classList.toggle("is-selected", color.toLowerCase() === inkValue.toLowerCase());
      swatch.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        updateNote({ material: { ink: literal(color) } });
      });
      inkSwatches.append(swatch);
    }

    // Font samples.
    fontList.replaceChildren();
    for (const [id, definition] of Object.entries(FONTS)) {
      const choice = makeElement("button", "jn-ap-note-font-choice");
      choice.type = "button";
      choice.dataset.font = id;
      const sample = makeElement("span", "jn-ap-note-font-sample", FONT_SAMPLE);
      sample.style.fontFamily = `var(${definition.stackToken})`;
      choice.append(sample, makeElement("span", "jn-ap-note-font-name", t(definition.labelKey)));
      const selected = font === id;
      choice.classList.toggle("is-selected", selected);
      choice.setAttribute("aria-pressed", String(selected));
      choice.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        updateNote({ material: { font: id } });
      });
      fontList.append(choice);
    }
    markMixed(fontList, font === MIXED);

    // Effects nested popover.
    const firstTexture = first?.material?.texture ?? {};
    const firstEdge = first?.effects?.edge ?? {};
    const firstTilt = first?.effects?.tilt ?? {};
    const firstShadow = first?.effects?.shadow ?? {};

    const textureEnabled = texture === MIXED ? null : texture?.enabled === true;
    setChecked(textureEnable, textureEnabled === true, textureEnabled === null);
    markMixed(textureGroup, texture === MIXED);
    textureSelect.replaceChildren();
    const textures = textureDefinitions();
    const textureId = texture === MIXED ? firstTexture.definitionId : texture?.definitionId ?? null;
    for (const definition of textures) {
      makeOption(textureSelect, definition.id, definition.label);
    }
    if (textureId && !textures.some(definition => definition.id === textureId)) {
      makeOption(textureSelect, textureId, `${textureId} (${textFor("JN.NoteAppearance.Unavailable", "unavailable")})`,
        { missing: true });
    }
    if (!textureId) makeOption(textureSelect, "", textFor("JN.NoteAppearance.None", "None"));
    textureSelect.value = textureId ?? "";
    const textureDefinition = textures.find(definition => definition.id === textureId) ?? null;
    const thumbSrc = textureDefinition?.defaults?.asset?.src ?? firstTexture.asset?.src ?? "";
    if (thumbSrc) {
      textureThumb.style.backgroundImage = `url("${String(thumbSrc).replace(/"/g, '\\"')}")`;
      textureThumb.dataset.asset = thumbSrc;
    } else {
      textureThumb.style.backgroundImage = "";
      delete textureThumb.dataset.asset;
    }
    const scale = texture === MIXED ? firstTexture.scale : texture?.scale;
    const strength = texture === MIXED ? firstTexture.strength : texture?.strength;
    textureScale.value = String(Number.isFinite(scale) ? scale : 1);
    textureStrength.value = String(Number.isFinite(strength) ? strength : 1);

    const torn = edge === MIXED ? firstEdge.shape === "torn" : edge?.shape === "torn";
    setChecked(tornEnable, torn === true, edge === MIXED);
    markMixed(tornGroup, edge === MIXED);
    const amount = edge === MIXED ? firstEdge.amount : edge?.amount;
    tornAmount.value = String(Number.isFinite(amount) && amount > 0 ? amount : 0.024);

    setChecked(tiltEnable, firstTilt.enabled !== false, tilt === MIXED);
    markMixed(tiltGroup, tilt === MIXED);
    tiltAmplitude.value = String(Number.isFinite(firstTilt.amplitude) ? firstTilt.amplitude : 2);
    tiltSeed.textContent = `${textFor("JN.NoteAppearance.Seed", "Seed")}: ${firstTilt.seed ?? 0}`;
    tiltSeed.dataset.seed = String(firstTilt.seed ?? 0);

    const shadowId = shadow === MIXED ? firstShadow.definitionId : shadow;
    setChecked(shadowEnable, !!shadowId && shadowId !== NO_SHADOW, shadow === MIXED);
    markMixed(shadowGroup, shadow === MIXED);
    shadowSelect.replaceChildren();
    const shadows = shadowDefinitions();
    for (const definition of shadows) makeOption(shadowSelect, definition.id, definition.label);
    if (shadowId && shadowId !== NO_SHADOW && !shadows.some(definition => definition.id === shadowId)) {
      makeOption(shadowSelect, shadowId, `${shadowId} (${textFor("JN.NoteAppearance.Unavailable", "unavailable")})`,
        { missing: true });
    }
    if (!shadowId || shadowId === NO_SHADOW) {
      makeOption(shadowSelect, NO_SHADOW, textFor("JN.NoteAppearance.None", "None"));
    }
    shadowSelect.value = shadowId ?? NO_SHADOW;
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

  // --- Canonical control events -----------------------------------------------------------
  typeButton.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    typePanel.hidden = !typePanel.hidden;
    typeButton.setAttribute("aria-expanded", String(!typePanel.hidden));
  });
  effectsButton.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    effectsPopover.hidden = !effectsPopover.hidden;
    effectsButton.setAttribute("aria-expanded", String(!effectsPopover.hidden));
  });
  effectsDone.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    effectsPopover.hidden = true;
    effectsButton.setAttribute("aria-expanded", "false");
  });

  const writeInk = value => {
    const color = normalizeHex(value);
    if (!color) return;
    updateNote({ material: { ink: literal(color) } });
  };
  inkNative.addEventListener("input", () => writeInk(inkNative.value));
  inkHex.addEventListener("change", () => writeInk(inkHex.value));
  inkHex.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    writeInk(inkHex.value);
  });

  const currentTexture = () => {
    const appearance = canonicalState.appearances.find(Boolean);
    return appearance?.material?.texture ?? {};
  };
  const writeTexture = patch => updateNote({ material: { texture: patch } });
  textureEnable.addEventListener("change", () => {
    const current = currentTexture();
    const textures = textureDefinitions();
    if (textureEnable.checked) {
      writeTexture({
        enabled: true,
        definitionId: current.definitionId ?? textures[0]?.id ?? null
      });
    } else {
      writeTexture({ enabled: false });
    }
  });
  textureSelect.addEventListener("change", () => {
    writeTexture({ enabled: true, definitionId: textureSelect.value || null });
  });
  textureScale.addEventListener("input", () => {
    writeTexture({ scale: Number(textureScale.value) });
  });
  textureStrength.addEventListener("input", () => {
    writeTexture({ strength: Number(textureStrength.value) });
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
    writeEdge("torn", Number(tornAmount.value));
  });

  const currentTilt = () => canonicalState.appearances.find(Boolean)?.effects?.tilt ?? {};
  const writeTilt = patch => {
    const current = currentTilt();
    updateNote({
      effects: {
        tilt: {
          enabled: patch.enabled ?? current.enabled !== false,
          amplitude: patch.amplitude ?? current.amplitude ?? 2,
          seed: patch.seed ?? current.seed ?? 0
        }
      }
    });
  };
  tiltEnable.addEventListener("change", () => writeTilt({ enabled: tiltEnable.checked }));
  tiltAmplitude.addEventListener("input", () => writeTilt({ amplitude: Number(tiltAmplitude.value) }));
  tiltReroll.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    writeTilt({ enabled: true, seed: randomSeed() });
  });

  shadowEnable.addEventListener("change", () => {
    const shadows = shadowDefinitions();
    if (shadowEnable.checked) {
      const current = canonicalState.shadow === MIXED
        ? canonicalState.appearances.find(Boolean)?.effects?.shadow?.definitionId
        : canonicalState.shadow;
      const id = shadows.some(definition => definition.id === current)
        ? current
        : (shadows.find(definition => definition.id === PAPER_SHADOW)?.id ?? shadows[0]?.id ?? PAPER_SHADOW);
      updateNote({ effects: { shadow: { definitionId: id } } });
    } else {
      updateNote({ effects: { shadow: { definitionId: NO_SHADOW } } });
    }
  });
  shadowSelect.addEventListener("change", () => {
    updateNote({ effects: { shadow: { definitionId: shadowSelect.value } } });
  });

  const renderDisabled = () => {
    const ids = getIds();
    const blocked = current.readOnly || current.lockedIds.length > 0;
    const editing = !!current.editingNoteId && ids.length === 1
      && ids[0] === current.editingNoteId;
    edit.disabled = current.readOnly || ids.length !== 1
      || (current.lockedIds.length > 0 && !editing);
    image.disabled = blocked || ids.length !== 1;
    stamp.disabled = blocked || ids.length !== 1;
    appearanceButton.disabled = blocked;
    moreButton.disabled = ids.length === 0;
    for (const item of [historyItem, sendItem, copyItem, deleteItem]) item.disabled = blocked;
    historyItem.disabled = current.readOnly || ids.length !== 1;
    notice.hidden = !(blocked && (current.lockedIds.length > 0));
    if (!notice.hidden) {
      notice.textContent = current.readOnly
        ? t("JN.Selection.ReadOnly")
        : t("JN.Selection.LockedGroup");
    }
    edit.setAttribute("aria-disabled", String(edit.disabled));
    image.setAttribute("aria-disabled", String(image.disabled));
    stamp.setAttribute("aria-disabled", String(stamp.disabled));
  };

  const onClick = callback => event => {
    event.preventDefault();
    event.stopPropagation();
    if (callback) callback(getIds());
  };

  edit.addEventListener("click", onClick(() => {
    if (!edit.disabled) onEdit?.(current.ids[0]);
  }));
  image.addEventListener("click", onClick(() => {
    if (!image.disabled) onAddImage?.(current.ids);
  }));
  stamp.addEventListener("click", onClick(() => {
    if (!stamp.disabled) onStamp?.(current.ids, stamp);
  }));
  appearanceButton.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    if (appearanceButton.disabled) return;
    setOpen(current.open === "appearance" ? null : "appearance");
  });
  moreButton.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    if (moreButton.disabled) return;
    setOpen(current.open === "more" ? null : "more");
  });

  for (const [id, choice] of paperButtons) {
    choice.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      if (choice.disabled || !isPaper(id)) return;
      onAppearance?.(current.ids, { paper: id });
    });
  }
  for (const [id, choice] of fontButtons) {
    choice.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      if (choice.disabled || !isFont(id)) return;
      onAppearance?.(current.ids, { font: id });
    });
  }
  tornInput.addEventListener("change", () => {
    if (tornInput.disabled) return;
    onAppearance?.(current.ids, { torn: tornInput.checked });
  });
  backgroundChoose.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    if (backgroundChoose.disabled) return;
    onChooseBackground?.(current.ids);
  });
  backgroundRemove.addEventListener("click", event => {
    event.preventDefault();
    event.stopPropagation();
    if (backgroundRemove.disabled) return;
    onAppearance?.(current.ids, { backgroundImage: null });
  });

  historyItem.addEventListener("click", onClick(() => {
    if (historyItem.disabled) return;
    setOpen(null);
    onHistory?.(current.ids[0]);
  }));
  sendItem.addEventListener("click", onClick(() => {
    if (sendItem.disabled) return;
    setOpen(null);
    onSend?.(current.ids[0]);
  }));
  copyItem.addEventListener("click", onClick(() => {
    if (copyItem.disabled) return;
    setOpen(null);
    onCopy?.(current.ids);
  }));
  deleteItem.addEventListener("click", onClick(() => {
    if (deleteItem.disabled) return;
    setOpen(null);
    onDelete?.(current.ids);
  }));

  return {
    element,
    /** Canonical controls can also be hosted by the future-note default editor. */
    appearancePopover,
    canonicalEditor: canonical,
    notice,
    buttons: { edit, image, stamp, appearance: appearanceButton, more: moreButton },
    update({ notes = [], lockedIds = [], readOnly = false, editingNoteId = null } = {}) {
      const ids = notes.map(note => note._id);
      const signature = [
        ids.join(","),
        lockedIds.join(","),
        readOnly ? "1" : "0",
        editingNoteId ?? "",
        notes.map(note => `${note.system?.layout ?? "plain"}|${JSON.stringify(note.system?.skin ?? null)}`).join(";")
      ].join("::");
      const changed = signature !== current.signature;
      current = { ids, notes, lockedIds, readOnly, editingNoteId, signature, open: current.open };
      element.dataset.noteId = ids.length === 1 ? ids[0] : "";
      if (changed && current.open) setOpen(null);
      renderAppearance();
      renderCanonical();
      renderDisabled();
      if (!ids.length) {
        element.hidden = true;
        return false;
      }
      element.hidden = false;
      return true;
    },
    /** Connect the appearance facade used to list registered definitions. */
    setAppearance(appearance) {
      facade = appearance ?? null;
      renderCanonical();
      return this;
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
}

export default createSelectionBar;
