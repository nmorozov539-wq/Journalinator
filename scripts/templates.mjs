import { resolveSkin, seededSkin } from "./skins/registry.mjs";

/**
 * Creation templates are declarative starting points, not stored note types.
 * `focus` names an editor destination. Document/Profile seeds contain visible
 * placeholder prose; the minimal `system.template` metadata records which slots
 * are still untouched so readers can dim them instead of treating them as
 * authored content.
 */

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Exact stored seed bodies for the Document and Profile creation templates. */
export const DOCUMENT_SEED = "# Your cool title";
export const PROFILE_SEED = [
  "# Your cool title",
  "",
  "![](image-link-here)",
  "",
  "## Your cool annotation"
].join("\n");

/** Slot markup as written in the seeds, used for exact untouched-source checks. */
export const TEMPLATE_SLOT_MARKUP = deepFreeze({
  title: "# Your cool title",
  image: "![](image-link-here)",
  annotation: "## Your cool annotation"
});

/** Visible placeholder copy inside the slot markup. */
export const TEMPLATE_SLOT_TEXT = deepFreeze({
  title: "Your cool title",
  image: "image-link-here",
  annotation: "Your cool annotation"
});

export const TEMPLATE_SLOT_NAMES = deepFreeze(["title", "image", "annotation"]);
export const TEMPLATE_IDS = deepFreeze(["document", "profile"]);

/** Localization keys C owns; A only exports them for lang/en.json + lang/ru.json. */
export const PLACEHOLDER_LABEL_KEYS = deepFreeze({
  title: "JN.Placeholder.Title",
  image: "JN.Placeholder.Image",
  annotation: "JN.Placeholder.Annotation"
});

/** English reader fallback when no localization resolver is injected. */
export const PLACEHOLDER_DEFAULT_TEXT = deepFreeze({
  title: TEMPLATE_SLOT_TEXT.title,
  image: "Image",
  annotation: TEMPLATE_SLOT_TEXT.annotation
});

const TEMPLATE_LIST = [
  {
    id: "blank",
    labelKey: "JN.Template.Blank",
    descriptionKey: "JN.Template.BlankHint",
    body: "",
    layout: "plain",
    paper: "amber",
    font: "handwritten",
    torn: false,
    focus: "body-start"
  },
  {
    id: "document",
    labelKey: "JN.Template.Document",
    descriptionKey: "JN.Template.DocumentHint",
    body: DOCUMENT_SEED,
    layout: "plain",
    paper: "cream",
    font: "default",
    torn: false,
    focus: "after-title-marker"
  },
  {
    id: "profile",
    labelKey: "JN.Template.Profile",
    descriptionKey: "JN.Template.ProfileHint",
    body: PROFILE_SEED,
    layout: "profile",
    paper: "parchment",
    font: "serif",
    torn: false,
    focus: "after-title-marker"
  }
];

export const TEMPLATES = deepFreeze(TEMPLATE_LIST);

/** Unknown ids fall back to Blank; use the id returned in a template object for checks. */
export function getTemplate(id) {
  return TEMPLATES.find(template => template.id === id) ?? TEMPLATES[0];
}

/** Exact seed body for a creation template (Blank is empty). */
export function templateSeedBody(id) {
  const template = getTemplate(id);
  return template.id === "blank" ? "" : template.body;
}

/**
 * Normalizes optional `system.template` metadata. Unknown ids or values become
 * null; slot flags are strict booleans and unknown keys are dropped. The result
 * is a fresh plain object safe to persist.
 */
export function normalizeTemplateMeta(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!TEMPLATE_IDS.includes(value.id)) return null;
  const slots = value.slots && typeof value.slots === "object" && !Array.isArray(value.slots)
    ? value.slots
    : {};
  return {
    id: value.id,
    slots: {
      title: slots.title === true,
      image: slots.image === true,
      annotation: slots.annotation === true
    }
  };
}

/** Alias with the same non-destructive contract used before persistence. */
export function sanitizeTemplateMeta(value) {
  return normalizeTemplateMeta(value);
}

/**
 * Metadata for a freshly seeded creation template. A supplied non-empty title
 * is authored content, so its slot marker is cleared; image/annotation markers
 * remain for Profile. Blank has no metadata, matching existing notes.
 */
export function templateMetadataFor(id, { title } = {}) {
  const template = getTemplate(id);
  if (template.id === "blank") return null;
  const hasTitle = String(title ?? "").trim().length > 0;
  return {
    id: template.id,
    slots: {
      title: !hasTitle,
      image: template.id === "profile",
      annotation: template.id === "profile"
    }
  };
}

function buildLines(source) {
  const lines = [];
  let start = 0;
  for (let i = 0; i <= source.length; i += 1) {
    if (i === source.length || source[i] === "\n") {
      lines.push({ start, end: i, text: source.slice(start, i) });
      start = i + 1;
    }
  }
  return lines;
}

function slotRange(line, markup, text) {
  const textOffset = markup.indexOf(text);
  const textStart = line.start + Math.max(0, textOffset);
  return {
    start: line.start,
    end: line.end,
    source: markup,
    textStart,
    textEnd: textStart + text.length,
    text,
    untouched: true
  };
}

/**
 * Locates the exact untouched seed source for each slot. Newlines are
 * normalised first. Only an exact seed line counts, so editing, clearing or
 * adding a title/annotation/image makes that slot non-placeholder.
 *
 * @param {string} body
 * @param {Object|null} template normalized or raw template metadata
 */
export function templateSlotRanges(body, template) {
  const meta = normalizeTemplateMeta(template);
  const empty = { title: null, image: null, annotation: null };
  if (!meta) return empty;

  const source = String(body ?? "").replace(/\r\n?/g, "\n");
  const lines = buildLines(source);
  const result = { title: null, image: null, annotation: null };

  const titleLine = lines[0];
  if (titleLine?.text === TEMPLATE_SLOT_MARKUP.title) {
    result.title = slotRange(titleLine, TEMPLATE_SLOT_MARKUP.title, TEMPLATE_SLOT_TEXT.title);
  }

  const imageIndex = lines.findIndex((line, index) => (
    index > 0 && line.text === TEMPLATE_SLOT_MARKUP.image
  ));
  if (imageIndex >= 0) {
    result.image = slotRange(
      lines[imageIndex],
      TEMPLATE_SLOT_MARKUP.image,
      TEMPLATE_SLOT_TEXT.image
    );
  }

  const annotationFrom = imageIndex >= 0 ? imageIndex + 1 : 1;
  const annotationIndex = lines.findIndex((line, index) => (
    index >= annotationFrom && line.text === TEMPLATE_SLOT_MARKUP.annotation
  ));
  if (annotationIndex >= 0) {
    result.annotation = slotRange(
      lines[annotationIndex],
      TEMPLATE_SLOT_MARKUP.annotation,
      TEMPLATE_SLOT_TEXT.annotation
    );
  }

  return result;
}

/**
 * Recomputes metadata after a body edit: a slot flag survives only while its
 * exact seed source is still present. C persists the returned object (or null).
 */
export function recomputeTemplateMeta(body, template) {
  const meta = normalizeTemplateMeta(template);
  if (!meta) return null;
  const ranges = templateSlotRanges(body, meta);
  return {
    id: meta.id,
    slots: {
      title: meta.slots.title && Boolean(ranges.title),
      image: meta.slots.image && Boolean(ranges.image),
      annotation: meta.slots.annotation && Boolean(ranges.annotation)
    }
  };
}

/**
 * Skin defaults for a template. With no note id the tilt seed is 0; with a note id
 * the seed is derived from that id so the eventual card is stable everywhere.
 */
export function templateSkin(id, { noteId } = {}) {
  const template = getTemplate(id);
  const skin = resolveSkin({
    paper: template.paper,
    font: template.font,
    torn: template.torn,
    backgroundImage: null,
    tiltSeed: 0
  });
  if (noteId === undefined || noteId === null || noteId === "") return skin;
  return seededSkin(skin, noteId);
}

function titleBody(template, title) {
  const value = String(title ?? "").trim();
  if (!value) return template.body;
  if (template.id === "profile") {
    return [
      `# ${value}`,
      "",
      TEMPLATE_SLOT_MARKUP.image,
      "",
      TEMPLATE_SLOT_MARKUP.annotation
    ].join("\n");
  }
  return `# ${value}`;
}

/**
 * Builds the persisted body/layout/skin and initial editor focus for a template.
 * Template slot metadata is available separately through `templateMetadataFor`.
 */
export function createNoteFromTemplate(id, { noteId, title } = {}) {
  const template = getTemplate(id);
  return {
    body: template.id === "blank" ? template.body : titleBody(template, title),
    layout: template.layout,
    skin: templateSkin(template.id, { noteId }),
    focus: template.focus
  };
}

/**
 * Quick-switcher creation: empty input is Blank; otherwise the typed text becomes
 * a first-line H1 on Plain/Cream. Duplicate titles are allowed and expected.
 */
export function createNoteFromQuery(query, { noteId } = {}) {
  const value = String(query ?? "").trim();
  if (!value) return createNoteFromTemplate("blank", { noteId });
  const skin = resolveSkin({
    paper: "cream",
    font: "default",
    torn: false,
    backgroundImage: null,
    tiltSeed: 0
  });
  return {
    body: `# ${value}`,
    layout: "plain",
    skin: noteId === undefined || noteId === null || noteId === ""
      ? skin
      : seededSkin(skin, noteId),
    focus: "body-start"
  };
}
