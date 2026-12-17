/**
 * Blank / Document / Profile creation menu.
 *
 * The three entries are creation templates, never stored note types. Choosing one builds the
 * exact body/layout/skin payload and requests the editing lease in the same protocol message,
 * so a rejected creation never leaves an orphan card.
 */

import {
  TEMPLATES, createNoteFromTemplate, normalizeTemplateMeta, templateMetadataFor, templateSkin
} from "../templates.mjs";
import { bindOwnedAppearanceRoot } from "./appearance-roots.mjs";
import { validatedCreationAppearance } from "../appearance/creation-defaults.mjs";
import { normalizeCreationTypeId } from "../creation-provenance.mjs";
import { getLayout } from "../layouts/registry.mjs";
import { translateForAutoOrigin } from "../sizing/geometry.mjs";
import { FONTS, PAPERS, resolveSkin, seededSkin, tiltForSkin } from "../skins/registry.mjs";
import { STYLIZED_MATERIALS } from "../styles/themes.mjs";
import { mountOwnedPopup, removeOwnedPopup } from "./owned-popup.mjs";

export const CREATION_CHOICES = Object.freeze(TEMPLATES.map(template => Object.freeze({
  id: template.id,
  labelKey: template.labelKey,
  descriptionKey: template.descriptionKey,
  body: template.body,
  layout: template.layout,
  skin: templateSkin(template.id),
  template: templateMetadataFor(template.id),
  focus: template.focus
})));

export function getCreationChoice(id) {
  return CREATION_CHOICES.find(choice => choice.id === id) ?? CREATION_CHOICES[0];
}

/**
 * Card top-left that puts the unrotated top-centre main pin on `point`. Rotation is seeded
 * server-side from the permanent note id, so creation uses the unrotated top-centre approximation.
 */
export function creationPlacementForEntry(entry, point) {
  const seed = creationSeedForEntry(entry);
  const layout = getLayout(seed.layout);
  return translateForAutoOrigin({
    origin: point,
    w: layout.widths[0],
    h: layout.minHeight ?? 120,
    rotation: 0
  });
}

/**
 * Complete `createNote` protocol payload. The noteId is intentionally absent: the active GM
 * allocates it, then seeds the skin tilt from that permanent id.
 *
 * `creationTypeId` is optional note provenance outside the appearance envelope. An invalid or
 * absent id simply omits the field.
 */
export function buildCreationPayload(id, {
  x, y, clientSessionId, appearance = null, creationTypeId = null
} = {}) {
  const choice = getCreationChoice(id);
  const created = createNoteFromTemplate(choice.id);
  const creationAppearance = validatedCreationAppearance(appearance);
  const normalizedCreationTypeId = normalizeCreationTypeId(creationTypeId);
  return {
    type: "createNote",
    body: created.body,
    layout: created.layout,
    skin: created.skin,
    template: choice.template,
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    // Blank is created selected but never opens an editor or prompts for text.
    requestEdit: choice.id !== "blank",
    ...(creationAppearance ? { appearance: creationAppearance } : {}),
    ...(normalizedCreationTypeId ? { creationTypeId: normalizedCreationTypeId } : {}),
    ...(typeof clientSessionId === "string" && clientSessionId ? { clientSessionId } : {})
  };
}

const BUILTIN_LABEL_KEYS = Object.freeze({
  blank: "JN.Template.Blank",
  document: "JN.Template.Document",
  profile: "JN.Template.Profile"
});

const BUILTIN_HINT_KEYS = Object.freeze({
  blank: "JN.Template.BlankHint",
  document: "JN.Template.DocumentHint",
  profile: "JN.Template.ProfileHint"
});

/** Localized label for a registry entry without trusting provider copy for built-ins. */
export function creationEntryLabel(entry, t = key => key) {
  const key = BUILTIN_LABEL_KEYS[entry?.id];
  return key ? t(key) : String(entry?.label ?? entry?.id ?? "");
}

/** Localized description for a registry entry; third-party entries supply plain text. */
export function creationEntryDescription(entry, t = key => key) {
  const key = BUILTIN_HINT_KEYS[entry?.id];
  return key ? t(key) : String(entry?.description ?? "");
}

function builtinTemplate(entry) {
  const id = normalizeCreationTypeId(entry?.id);
  return TEMPLATES.find(template => template.id === id) ?? null;
}

/**
 * Materializes a registered entry's seed. Built-ins keep the exact historical
 * template payload (body/layout/skin/template/focus); a third-party entry uses its
 * validated seed and a safe default skin. Providers never supply skin markup.
 */
export function creationSeedForEntry(entry) {
  const customId = normalizeCreationTypeId(entry?.id);
  if (!customId) throw new TypeError("creation entry id is invalid");
  const template = builtinTemplate(entry);
  if (template) {
    const choice = getCreationChoice(template.id);
    return {
      id: choice.id,
      body: choice.body,
      layout: choice.layout,
      skin: choice.skin,
      template: choice.template,
      focus: choice.focus,
      requestEdit: choice.id !== "blank"
    };
  }
  const seed = entry?.seed;
  if (!seed || typeof seed !== "object") throw new TypeError("creation entry has no seed");
  const templateMeta = normalizeTemplateMeta(seed.template);
  return {
    id: customId,
    body: typeof seed.body === "string" ? seed.body : "",
    layout: seed.layout === "profile" ? "profile" : "plain",
    // A provider only names paint through `rendererId`; it cannot send a skin.
    skin: resolveSkin({}),
    template: templateMeta,
    focus: templateMeta?.slots?.title ? "after-title-marker" : "body-start",
    requestEdit: true
  };
}

/**
 * Complete `createNote` payload for one registered creation entry. The entry id is
 * note provenance outside the appearance envelope. `appearance` is copied once.
 */
export function buildCreationPayloadFromEntry(entry, {
  x, y, clientSessionId, appearance = null, creationTypeId = null, bodyOverride = null
} = {}) {
  const seed = creationSeedForEntry(entry);
  const creationAppearance = validatedCreationAppearance(appearance);
  const normalizedCreationTypeId = normalizeCreationTypeId(creationTypeId)
    ?? normalizeCreationTypeId(entry?.id);
  return {
    type: "createNote",
    body: typeof bodyOverride === "string" ? bodyOverride : seed.body,
    layout: seed.layout,
    skin: seed.skin,
    template: seed.template,
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    requestEdit: seed.requestEdit,
    ...(creationAppearance ? { appearance: creationAppearance } : {}),
    ...(normalizedCreationTypeId ? { creationTypeId: normalizedCreationTypeId } : {}),
    ...(typeof clientSessionId === "string" && clientSessionId ? { clientSessionId } : {})
  };
}

/**
 * Sends one registered-entry creation request. This is the same one-message atomic
 * path as {@link createNoteFromMenu}; only the seed source changes.
 */
export async function createNoteFromEntry({
  entry,
  x,
  y,
  clientSessionId,
  appearance = null,
  bodyOverride = null,
  creationTypeId = null,
  requestId = null,
  requestEditReply,
  onCreated
} = {}) {
  const seed = creationSeedForEntry(entry);
  const requestedCreationTypeId = normalizeCreationTypeId(creationTypeId)
    ?? normalizeCreationTypeId(entry?.id);
  const payload = buildCreationPayloadFromEntry(entry, {
    x, y, clientSessionId, appearance, creationTypeId: requestedCreationTypeId, bodyOverride
  });
  if (requestId) payload.requestId = requestId;
  if (typeof requestEditReply !== "function") return { ok: false, reason: "transport" };
  let reply;
  try {
    reply = await requestEditReply(payload);
  } catch (error) {
    return { ok: false, reason: "transport", error };
  }
  if (!reply || reply.type !== "noteCreated" || typeof reply.noteId !== "string") {
    return { ok: false, reason: reply?.reason ?? reply?.type ?? "rejected", reply };
  }
  const repliedCreationTypeId = normalizeCreationTypeId(reply.creationTypeId)
    ?? normalizeCreationTypeId(reply.note?.creationTypeId)
    ?? requestedCreationTypeId;
  const result = {
    ok: true,
    reply,
    template: {
      id: seed.id,
      label: String(entry?.label ?? seed.id),
      focus: seed.focus,
      template: seed.template
    },
    focus: seed.focus,
    note: {
      noteId: reply.noteId,
      revision: Number.isInteger(reply.revision) ? reply.revision : 0,
      body: typeof reply.body === "string" ? reply.body : seed.body,
      layout: reply.layout === "profile" ? "profile" : seed.layout,
      skin: reply.skin ?? seed.skin,
      template: Object.hasOwn(reply, "template") ? reply.template : seed.template,
      ...(repliedCreationTypeId ? { creationTypeId: repliedCreationTypeId } : {}),
      ...(reply.appearance && typeof reply.appearance === "object"
        ? { appearance: JSON.parse(JSON.stringify(reply.appearance)) } : {})
    }
  };
  await onCreated?.(result);
  return result;
}

/** Revision-zero creation envelope copied from one personal note preset. */
export function creationAppearanceFromPreset(preset) {
  if (!preset?.values?.note) return null;
  return validatedCreationAppearance({
    version: 1,
    revision: 0,
    values: { note: preset.values.note },
    lastWrite: null
  });
}

/** Personal note presets with a registered creation type, in stable label order. */
export function personalNotePresets(appearance, userId) {
  if (!appearance || typeof userId !== "string" || !userId
      || typeof appearance.presets?.list !== "function") return [];
  const prefix = `user-${userId.toLowerCase()}:`;
  let presets;
  try {
    presets = appearance.presets.list();
  } catch {
    return [];
  }
  return (Array.isArray(presets) ? presets : [])
    .filter(preset => preset && typeof preset.id === "string"
      && preset.id.startsWith(prefix)
      && preset.values?.note
      && normalizeCreationTypeId(preset.creationTypeId))
    .map(preset => ({
      ...preset,
      creationTypeId: normalizeCreationTypeId(preset.creationTypeId),
      label: String(preset.label ?? preset.id)
    }))
    .sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : a.id < b.id ? -1 : 1));
}

/**
 * Resolves a stored viewer selection to a live entry/preset. A missing provider is
 * reported, never silently replaced with another type.
 */
export function resolveCreationSelection(selection, { entries = [], presets = [] } = {}) {
  if (!selection || (selection.type !== "entry" && selection.type !== "preset")) {
    return { ok: false, reason: "missing", selection };
  }
  if (selection.type === "preset") {
    const preset = presets.find(candidate => candidate.id === selection.id) ?? null;
    if (!preset) return { ok: false, reason: "preset-missing", selection };
    const entry = entries.find(candidate => candidate.id === preset.creationTypeId) ?? null;
    if (!entry) return { ok: false, reason: "entry-missing", selection, preset };
    try {
      const appearance = creationAppearanceFromPreset(preset);
      if (!appearance) return { ok: false, reason: "preset-invalid", selection, entry, preset };
      return { ok: true, kind: "preset", entry, preset, appearance, creationTypeId: entry.id };
    } catch {
      return { ok: false, reason: "preset-invalid", selection, entry, preset };
    }
  }
  const entry = entries.find(candidate => candidate.id === selection.id) ?? null;
  if (!entry) return { ok: false, reason: "entry-missing", selection };
  return { ok: true, kind: "entry", entry, preset: null, appearance: null, creationTypeId: entry.id };
}

function colorHex(value, fallback) {
  if (typeof value === "string" && /^#[0-9a-f]{3,6}$/i.test(value)) {
    const text = value.length === 4
      ? `#${value[1]}${value[1]}${value[2]}${value[2]}${value[3]}${value[3]}` : value;
    return text.toLowerCase();
  }
  if (!value || typeof value !== "object") return fallback;
  const candidate = value.value ?? value.fallback;
  return typeof candidate === "string" && /^#[0-9a-f]{6}$/i.test(candidate)
    ? candidate.toLowerCase() : fallback;
}

function previewSkinFor(entry, preset) {
  const material = preset?.values?.note?.material;
  if (material) {
    return {
      paper: "cream",
      font: material.font,
      torn: false,
      backgroundImage: null,
      paperColor: colorHex(material.color, STYLIZED_MATERIALS.paper.document),
      ink: colorHex(material.ink, STYLIZED_MATERIALS.paper.ink)
    };
  }
  const builtinSkin = resolveSkin({
    paper: entry?.id === "profile" ? "parchment" : entry?.id === "document" ? "cream" : "amber",
    font: entry?.id === "profile" ? "serif" : entry?.id === "document" ? "default" : "handwritten",
    torn: false,
    backgroundImage: null,
    tiltSeed: 0
  });
  return {
    ...builtinSkin,
    paperColor: null,
    ink: STYLIZED_MATERIALS.paper.ink
  };
}

function previewGeometry(entry) {
  const layout = getLayout(entry?.seed?.layout ?? entry?.layout ?? "plain");
  return {
    layout: layout.id,
    width: layout.widths[0],
    height: layout.minHeight,
    ratio: layout.widths[0] / layout.minHeight
  };
}

function notePreviewNode(doc, { entry, preset = null }) {
  const variant = preset ? entry?.id ?? "document"
    : entry?.preview?.variant ?? entry?.id ?? "blank";
  const layout = previewGeometry(entry);
  const skin = previewSkinFor(entry, preset);
  const tilted = seededSkin(skin, `preview-${preset?.id ?? entry?.id ?? variant}`);
  const rotation = tiltForSkin(tilted);
  const paperToken = PAPERS[skin.paper]?.paperToken ?? PAPERS.amber.paperToken;
  const fontToken = FONTS[skin.font]?.stackToken ?? FONTS.default.stackToken;
  const paperColor = skin.paperColor ?? `var(${paperToken})`;
  const root = doc.createElement("span");
  root.className = `jn-note-preview jn-note-preview-${layout.layout}`;
  root.setAttribute("aria-hidden", "true");
  root.dataset.variant = variant;
  root.style.setProperty("--jn-preview-paper", paperColor);
  root.style.setProperty("--jn-preview-ink", skin.ink);
  root.style.setProperty("--jn-preview-font", `var(${fontToken})`);
  root.style.setProperty("--jn-preview-ratio", String(layout.ratio));
  root.style.setProperty("--jn-preview-rotate", `${rotation}deg`);

  const pin = doc.createElement("span");
  pin.className = "jn-note-preview-pin";
  const paper = doc.createElement("span");
  paper.className = "jn-note-preview-paper";
  if (variant === "blank") paper.classList.add("is-blank");
  else {
    const title = doc.createElement("span");
    title.className = "jn-note-preview-title";
    paper.append(title);
    if (variant === "profile") {
      const image = doc.createElement("span");
      image.className = "jn-note-preview-image";
      paper.append(image);
    }
    const lineCount = variant === "profile" ? 2 : 3;
    for (let index = 0; index < lineCount; index += 1) {
      const line = doc.createElement("span");
      line.className = "jn-note-preview-line";
      if (index === lineCount - 1 && variant !== "profile") line.classList.add("is-short");
      paper.append(line);
    }
  }
  root.append(pin, paper);
  return root;
}

function previewHint(entry, preset, defaulted, t) {
  const base = preset
    ? creationEntryLabel(entry, t)
    : creationEntryDescription(entry, t);
  return defaulted ? `${base} · ${t("JN.Creation.DefaultType")}` : base;
}

function starButton(doc, { pressed, label }) {
  const star = doc.createElement("button");
  star.type = "button";
  star.className = "jn-default-star";
  star.setAttribute("aria-pressed", String(pressed));
  star.setAttribute("aria-label", label);
  star.setAttribute("title", label);
  const icon = doc.createElement("i");
  icon.className = `${pressed ? "fa-solid" : "fa-regular"} fa-star`;
  icon.setAttribute("aria-hidden", "true");
  star.append(icon);
  return star;
}

function previewRow(doc, {
  type, id, entry = null, preset = null, selected, unavailable = false, plain = false, t
}) {
  const row = doc.createElement("button");
  row.type = "button";
  row.className = `jn-preview-row${plain ? " jn-preset-chip-main" : " jn-note-tile-main"}`;
  row.setAttribute("role", "menuitemradio");
  row.setAttribute("aria-checked", selected ? "true" : "false");
  row.tabIndex = selected ? 0 : -1;
  row.dataset.creationType = entry?.id ?? preset?.creationTypeId ?? "";
  if (type === "entry" && id) row.dataset.creationEntry = id;
  if (type === "preset" && id) row.dataset.creationPreset = id;
  if (unavailable) {
    row.classList.add("is-unavailable");
    row.setAttribute("aria-disabled", "true");
  }
  if (plain) {
    const swatch = doc.createElement("span");
    swatch.className = "jn-preset-chip-swatch";
    const material = preset?.values?.note?.material;
    swatch.style.background = colorHex(material?.color, `var(${PAPERS.cream.paperToken})`);
    row.append(swatch);
  } else {
    row.append(notePreviewNode(doc, { entry, preset }));
  }
  const title = doc.createElement("span");
  title.className = "jn-preview-title";
  const label = preset ? preset.label : creationEntryLabel(entry, t);
  const description = preset ? creationEntryLabel(entry, t) : creationEntryDescription(entry, t);
  const name = doc.createElement("span");
  name.className = "jn-preview-name";
  name.textContent = unavailable ? t("JN.Creation.UnavailableSelected", { name: label }) : label;
  title.appendChild(name);
  if (plain && description) {
    const hint = doc.createElement("small");
    hint.className = "jn-preview-hint";
    hint.textContent = description;
    title.appendChild(hint);
  }
  row.append(title);
  return row;
}


/**
 * Opens the New note picker: registered types first, then personal note presets
 * grouped by their registered creation type. Selecting a row calls `onSelect`
 * with `{type:'entry'|'preset', id}`; the picker itself creates nothing.
 */
export function openCreationPicker({
  anchor = null,
  clientX = 0,
  clientY = 0,
  entries = [],
  presets = [],
  selection = null,
  flatPresets = false,
  showDefaultToggle = false,
  defaultEnabled = false,
  onDefaultChange,
  onSelect,
  onClose,
  t = key => key
} = {}) {
  const doc = anchor?.ownerDocument ?? globalThis.document;
  const element = doc.createElement("div");
  element.className = "jn-creation-picker";
  element.setAttribute("role", "dialog");
  element.setAttribute("aria-label", t("JN.Creation.ChooseType"));
  const appearanceBinding = bindOwnedAppearanceRoot(
    globalThis.game?.journalinator?.appearance,
    element,
    globalThis.game?.user
  );
  const baseHint = t("JN.Creation.PickHint");
  const head = doc.createElement("div");
  head.className = "jn-creation-picker-head";
  const headTitle = doc.createElement("b");
  headTitle.textContent = t("JN.Creation.NewNoteButton");
  const hint = doc.createElement("small");
  hint.className = "jn-creation-hint";
  hint.textContent = baseHint;
  head.append(headTitle, hint);
  element.append(head);

  const selectionMatches = candidate => {
    if (!selection || !candidate) return false;
    return candidate.type === selection.type && candidate.id === selection.id;
  };
  let defaultSelection = showDefaultToggle && defaultEnabled ? selection : null;
  const defaultMatches = candidate => {
    if (!defaultSelection || !candidate) return false;
    return candidate.type === defaultSelection.type && candidate.id === defaultSelection.id;
  };

  const resolved = resolveCreationSelection(selection, { entries, presets });

  const tiles = doc.createElement("div");
  tiles.className = "jn-creation-tiles";
  tiles.setAttribute("role", "group");
  tiles.setAttribute("aria-label", t("JN.Creation.NoteTypes"));
  element.appendChild(tiles);

  if (!resolved.ok && selection) {
    const unavailable = doc.createElement("div");
    unavailable.className = "jn-creation-unavailable";
    unavailable.setAttribute("role", "status");
    unavailable.textContent = t("JN.Creation.Unavailable");
    element.appendChild(unavailable);
    const holder = doc.createElement("div");
    holder.className = "jn-note-tile";
    const row = previewRow(doc, {
      type: "unavailable", id: null, selected: true, unavailable: true,
      entry: {
        id: "", label: selection.label ?? selection.id ?? "",
        seed: { layout: "plain" }, preview: { variant: "custom" }
      },
      t
    });
    row.dataset.creationEntry = "";
    row.tabIndex = 0;
    holder.append(row);
    tiles.appendChild(holder);
  }

  const items = [];
  const decorateStar = (star, candidate) => {
    const pressed = defaultMatches(candidate);
    star.setAttribute("aria-pressed", String(pressed));
    const label = pressed ? t("JN.Creation.DefaultType") : t("JN.Creation.MakeDefault");
    star.setAttribute("aria-label", label);
    star.setAttribute("title", label);
    const icon = star.querySelector("i");
    if (icon) icon.className = `${pressed ? "fa-solid" : "fa-regular"} fa-star`;
  };
  const wire = (holder, row, star, candidate, entry) => {
    const setHint = (text = null) => {
      hint.textContent = text ?? previewHint(entry, candidate.type === "preset" ? presets.find(p => p.id === candidate.id) : null,
        defaultMatches(candidate), t);
    };
    if (showDefaultToggle) {
      const starElement = starButton(doc, {
        pressed: defaultMatches(candidate),
        label: defaultMatches(candidate) ? t("JN.Creation.DefaultType") : t("JN.Creation.MakeDefault")
      });
      star.replaceWith(starElement);
      star = starElement;
      star.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        const nextDefault = defaultMatches(candidate) ? null : {
          ...candidate,
          label: row.querySelector(".jn-preview-name")?.textContent ?? candidate.id
        };
        defaultSelection = nextDefault;
        onDefaultChange?.(Boolean(nextDefault), nextDefault);
        for (const item of items) decorateStar(item.star, item.candidate);
        hint.textContent = previewHint(entry,
          candidate.type === "preset" ? presets.find(p => p.id === candidate.id) : null,
          Boolean(defaultSelection), t);
      });
      const starHint = () => {
        hint.textContent = defaultMatches(candidate)
          ? t("JN.Creation.DefaultType") : t("JN.Creation.MakeDefault");
      };
      const starLeave = () => { hint.textContent = baseHint; };
      star.addEventListener("mouseenter", starHint);
      star.addEventListener("focus", starHint);
      star.addEventListener("mouseleave", starLeave);
      star.addEventListener("blur", starLeave);
    } else {
      star.remove();
      star = null;
    }
    row.addEventListener("mouseenter", () => setHint());
    row.addEventListener("focus", () => setHint());
    row.addEventListener("mouseleave", () => { hint.textContent = baseHint; });
    row.addEventListener("blur", () => { hint.textContent = baseHint; });
    items.push({ holder, row, star, candidate });
    return star;
  };

  for (const entry of entries) {
    const candidate = { type: "entry", id: entry.id };
    const tile = doc.createElement("div");
    tile.className = "jn-note-tile";
    if (defaultMatches(candidate)) tile.classList.add("is-default");
    const row = previewRow(doc, {
      type: "entry", id: entry.id, entry, selected: selectionMatches(candidate), t
    });
    const star = starButton(doc, { pressed: false, label: "" });
    tile.append(row, star);
    tiles.appendChild(tile);
    wire(tile, row, star, candidate, entry);
  }

  const presetList = presets.filter(Boolean);
  if (presetList.length) {
    const label = doc.createElement("div");
    label.className = "jn-creation-section-label";
    label.textContent = t("JN.Creation.MyPresets");
    const chips = doc.createElement("div");
    chips.className = "jn-creation-preset-chips";
    chips.setAttribute("role", "group");
    chips.setAttribute("aria-label", t("JN.Creation.MyPresets"));
    element.append(label, chips);
    for (const preset of presetList) {
      const entry = entries.find(candidate => candidate.id === preset.creationTypeId) ?? null;
      const candidate = { type: "preset", id: preset.id };
      const holder = doc.createElement("div");
      holder.className = "jn-note-preset-chip";
      if (defaultMatches(candidate)) holder.classList.add("is-default");
      const row = previewRow(doc, {
        type: "preset", id: preset.id, preset, entry,
        selected: selectionMatches(candidate), plain: true, t
      });
      const star = starButton(doc, { pressed: false, label: "" });
      holder.append(row, star);
      chips.appendChild(holder);
      wire(holder, row, star, candidate, entry);
    }
  } else if (flatPresets) {
    const empty = doc.createElement("div");
    empty.className = "jn-creation-preset-empty";
    empty.textContent = t("JN.Creation.NoPresets");
    element.appendChild(empty);
  }

  const rows = [...element.querySelectorAll(".jn-preview-row")];
  const allRows = rows;
  let closed = false;
  let removeOutside = null;
  const close = ({ restoreFocus = true } = {}) => {
    if (closed) return;
    closed = true;
    removeOutside?.();
    appearanceBinding.dispose();
    removeOwnedPopup(element);
    onClose?.();
    if (restoreFocus) anchor?.focus?.({ preventScroll: true });
  };

  const choose = row => {
    if (closed || !row || row.getAttribute("aria-disabled") === "true") return;
    const next = row.dataset.creationPreset
      ? { type: "preset", id: row.dataset.creationPreset, label: row.querySelector(".jn-preview-name")?.textContent ?? "" }
      : { type: "entry", id: row.dataset.creationEntry, label: row.querySelector(".jn-preview-name")?.textContent ?? "" };
    onSelect?.(next);
    close({ restoreFocus: true });
  };

  const focusRow = index => {
    if (!rows.length) return;
    const bounded = Math.max(0, Math.min(rows.length - 1, index));
    rows.forEach((row, rowIndex) => { row.tabIndex = rowIndex === bounded ? 0 : -1; });
    rows[bounded]?.focus({ preventScroll: true });
    rows[bounded]?.scrollIntoView?.({ block: "nearest" });
  };

  const onKeydown = event => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const current = allRows.indexOf(doc.activeElement?.closest?.(".jn-preview-row"));
      const visible = allRows.filter(row => !row.hidden);
      const currentIndex = visible.indexOf(allRows[current] ?? null);
      const delta = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
      const nextIndex = currentIndex < 0
        ? (delta > 0 ? 0 : visible.length - 1)
        : (currentIndex + delta + visible.length) % visible.length;
      const next = visible[nextIndex];
      if (next) {
        allRows.forEach(row => { row.tabIndex = row === next ? 0 : -1; });
        next.focus({ preventScroll: true });
        next.scrollIntoView?.({ block: "nearest" });
      }
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      const row = doc.activeElement?.closest?.(".jn-preview-row");
      if (!row || !element.contains(row)) return;
      event.preventDefault();
      event.stopPropagation();
      choose(row);
    }
  };

  for (const row of allRows) {
    row.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      choose(row);
    });
  }
  element.addEventListener("keydown", onKeydown);

  mountOwnedPopup(element, doc.body ?? anchor?.parentElement);
  const rect = anchor?.getBoundingClientRect?.();
  const left = Number.isFinite(clientX) && clientX
    ? clientX
    : (rect ? rect.right + 8 : 0);
  const top = Number.isFinite(clientY) && clientY
    ? clientY
    : (rect ? rect.top - 4 : 0);
  element.style.left = `${Math.max(8, left)}px`;
  element.style.top = `${Math.max(8, top)}px`;
  removeOutside = closeOnOutside(element, () => close(), anchor);

  const view = doc.defaultView;
  const box = element.getBoundingClientRect?.();
  if (view && box) {
    const scope = anchor?.closest?.(".journalinator-root")
      ?? doc.querySelector?.(".journalinator-root");
    const scopeRect = scope?.getBoundingClientRect?.() ?? null;
    const scoped = Number(scopeRect?.width) > 0 && Number(scopeRect?.height) > 0;
    const leftEdge = scoped ? Number(scopeRect.left) || 0 : 0;
    const topEdge = scoped ? Number(scopeRect.top) || 0 : 0;
    const width = scoped ? Number(scopeRect.width) : (view.innerWidth ?? 0);
    const height = scoped ? Number(scopeRect.height) : (view.innerHeight ?? 0);
    const maxLeft = Math.max(leftEdge + 8, leftEdge + width - (box.width ?? 0) - 8);
    const maxTop = Math.max(topEdge + 8, topEdge + height - (box.height ?? 0) - 8);
    const clampedTop = Math.max(topEdge + 8, Math.min(top, maxTop));
    element.style.left = `${Math.max(leftEdge + 8, Math.min(left, maxLeft))}px`;
    element.style.top = `${clampedTop}px`;
    element.style.maxHeight = `${Math.max(120, topEdge + height - clampedTop - 8)}px`;
  }

  const selectedRow = rows.find(row => row.getAttribute("aria-checked") === "true");
  focusRow(Math.max(0, rows.indexOf(selectedRow)));
  return { element, rows: allRows, items, close, choose };
}

/**
 * Sends one creation request. `onCreated` is only called for a `noteCreated` reply; a
 * `noteCreateRejected`, timeout or missing reply leaves the board untouched.
 */
export async function createNoteFromMenu({
  templateId,
  x,
  y,
  clientSessionId,
  appearance = null,
  creationTypeId = null,
  requestId = null,
  requestEditReply,
  onCreated
} = {}) {
  const choice = getCreationChoice(templateId);
  const requestedCreationTypeId = normalizeCreationTypeId(creationTypeId);
  const payload = buildCreationPayload(choice.id, {
    x, y, clientSessionId, appearance, creationTypeId: requestedCreationTypeId
  });
  if (requestId) payload.requestId = requestId;
  if (typeof requestEditReply !== "function") return { ok: false, reason: "transport" };
  let reply;
  try {
    reply = await requestEditReply(payload);
  } catch (error) {
    return { ok: false, reason: "transport", error };
  }
  if (!reply || reply.type !== "noteCreated" || typeof reply.noteId !== "string") {
    return { ok: false, reason: reply?.reason ?? reply?.type ?? "rejected", reply };
  }
  const repliedCreationTypeId = normalizeCreationTypeId(reply.creationTypeId)
    ?? normalizeCreationTypeId(reply.note?.creationTypeId)
    ?? requestedCreationTypeId;
  const result = {
    ok: true,
    reply,
    template: choice,
    focus: choice.focus,
    note: {
      noteId: reply.noteId,
      revision: Number.isInteger(reply.revision) ? reply.revision : 0,
      body: typeof reply.body === "string" ? reply.body : choice.body,
      layout: reply.layout === "profile" ? "profile" : "plain",
      skin: reply.skin ?? choice.skin,
      template: Object.hasOwn(reply, "template")
        ? reply.template
        : templateMetadataFor(choice.id),
      ...(repliedCreationTypeId ? { creationTypeId: repliedCreationTypeId } : {}),
      ...(reply.appearance && typeof reply.appearance === "object"
        ? { appearance: JSON.parse(JSON.stringify(reply.appearance)) } : {})
    }
  };
  await onCreated?.(result);
  return result;
}

function closeOnOutside(element, close, anchor = null) {
  const handler = event => {
    if (element.contains(event.target)) return;
    if (anchor?.contains?.(event.target)) return;
    close();
  };
  element.ownerDocument.addEventListener("pointerdown", handler, true);
  return () => element.ownerDocument.removeEventListener("pointerdown", handler, true);
}

/**
 * Opens the small anchored menu used by both `+ Note` and an empty-board double click.
 *
 * @param {Object} options
 * @param {Element|null} [options.anchor] Trigger element, or null for a board point.
 * @param {number} [options.clientX]
 * @param {number} [options.clientY]
 * @param {(id: string) => void} [options.onChoose]
 * @param {(key: string) => string} [options.t]
 */
export function openCreationMenu({
  anchor = null,
  clientX = 0,
  clientY = 0,
  onChoose,
  t = key => key
} = {}) {
  const doc = anchor?.ownerDocument ?? globalThis.document;
  const element = doc.createElement("div");
  element.className = "jn-creation-menu";
  element.setAttribute("role", "menu");
  element.setAttribute("aria-label", t("JN.Creation.MenuTitle"));
  const appearanceBinding = bindOwnedAppearanceRoot(
    globalThis.game?.journalinator?.appearance,
    element,
    globalThis.game?.user
  );

  const items = CREATION_CHOICES.map(choice => {
    const item = doc.createElement("button");
    item.type = "button";
    item.className = "jn-creation-choice";
    item.dataset.template = choice.id;
    item.setAttribute("role", "menuitem");
    const label = doc.createElement("span");
    label.className = "jn-creation-choice-label";
    label.textContent = t(choice.labelKey);
    const hint = doc.createElement("small");
    hint.className = "jn-creation-choice-hint";
    hint.textContent = t(choice.descriptionKey);
    item.append(label, hint);
    element.appendChild(item);
    return item;
  });

  let closed = false;
  let removeOutside = null;
  const close = ({ restoreFocus = true } = {}) => {
    if (closed) return;
    closed = true;
    removeOutside?.();
    appearanceBinding.dispose();
    removeOwnedPopup(element);
    doc.removeEventListener("keydown", onKeydown, true);
    if (restoreFocus) anchor?.focus?.({ preventScroll: true });
  };

  const choose = item => {
    if (closed) return;
    const id = item?.dataset?.template;
    close({ restoreFocus: false });
    if (id) onChoose?.(id);
  };

  const focusItem = index => {
    const bounded = Math.max(0, Math.min(items.length - 1, index));
    items[bounded]?.focus({ preventScroll: true });
  };

  const onKeydown = event => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "Enter") {
      const active = doc.activeElement?.closest?.(".jn-creation-choice");
      if (!active || !element.contains(active)) return;
      event.preventDefault();
      event.stopPropagation();
      choose(active);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const current = items.indexOf(doc.activeElement?.closest?.(".jn-creation-choice"));
      const delta = event.key === "ArrowDown" ? 1 : -1;
      focusItem(current < 0 ? (delta > 0 ? 0 : items.length - 1) : current + delta);
    }
  };

  for (const item of items) {
    item.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      choose(item);
    });
  }
  element.addEventListener("keydown", onKeydown);
  doc.addEventListener("keydown", onKeydown, true);

  mountOwnedPopup(element, doc.body ?? anchor?.parentElement);
  const rect = anchor?.getBoundingClientRect?.();
  const left = Number.isFinite(clientX) && clientX ? clientX : (rect?.left ?? 0);
  const top = Number.isFinite(clientY) && clientY ? clientY : (rect?.bottom ?? 0);
  element.style.left = `${Math.max(8, left)}px`;
  element.style.top = `${Math.max(8, top)}px`;
  removeOutside = closeOnOutside(element, () => close(), anchor);

  // Keep the menu inside the viewport (8 px inset) after its intrinsic size is known.
  const view = doc.defaultView;
  const rectBox = element.getBoundingClientRect?.();
  if (view && rectBox) {
    const maxLeft = Math.max(8, (view.innerWidth ?? 0) - (rectBox.width ?? 0) - 8);
    const maxTop = Math.max(8, (view.innerHeight ?? 0) - (rectBox.height ?? 0) - 8);
    element.style.left = `${Math.max(8, Math.min(left, maxLeft))}px`;
    element.style.top = `${Math.max(8, Math.min(top, maxTop))}px`;
  }

  focusItem(0);
  return { element, items, close, choose };
}

export default openCreationMenu;
