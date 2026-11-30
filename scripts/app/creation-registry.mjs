/**
 * App-level creation-entry registry.
 *
 * Creation entries describe a starting body/layout/template and a schematic
 * preview. They are JSON data only: no HTML, callbacks or executable content.
 * This registry is deliberately separate from the canonical appearance
 * definition registry; a renderer id merely names paint and must already exist
 * in `appearance.definitions`.
 *
 * The module has no Foundry or DOM dependency. The optional appearance facade
 * is only queried through `definitions.get("note-renderer", id)`.
 */
import { cloneJson, deepFreeze, isDefinitionId, isPlainObject } from "../appearance/schema.mjs";
import { mutationError } from "../appearance/types.mjs";
import { normalizeTemplateMeta, TEMPLATES, createNoteFromTemplate, templateMetadataFor } from "../templates.mjs";
import { normalizeCreationTypeId } from "../creation-provenance.mjs";

const ENTRY_FIELDS = Object.freeze(["id", "label", "description", "rendererId", "seed", "preview"]);
const SEED_FIELDS = Object.freeze(["body", "layout", "template"]);
const PREVIEW_FIELDS = Object.freeze(["variant", "heading", "lines", "image"]);
const LAYOUTS = Object.freeze(["plain", "profile"]);
const PREVIEW_VARIANTS = Object.freeze(["blank", "document", "profile", "custom"]);
const MAX_SEED_BODY_BYTES = 16 * 1024;
const BUILTIN_CREATION_IDS = Object.freeze(["blank", "document", "profile"]);

const BUILTIN_LABELS = Object.freeze({
  blank: "Blank",
  document: "Document",
  profile: "Profile"
});

const BUILTIN_DESCRIPTIONS = Object.freeze({
  blank: "Start with an empty scrap",
  document: "Start with a title",
  profile: "Start with a title and portrait"
});

const BUILTIN_RENDERER_IDS = Object.freeze({
  blank: "journalinator:auto",
  document: "journalinator:document",
  profile: "journalinator:profile"
});

const BUILTIN_PREVIEWS = Object.freeze({
  blank: Object.freeze({ variant: "blank", heading: false, lines: 0, image: false }),
  document: Object.freeze({ variant: "document", heading: true, lines: 4, image: false }),
  profile: Object.freeze({ variant: "profile", heading: true, lines: 2, image: true })
});

function invalid(path, message) {
  return { ok: false, error: mutationError("invalid", path, message) };
}

function registryError(error) {
  const wrapped = new Error(error?.message ?? "creation entry is invalid");
  wrapped.code = error?.code ?? "invalid";
  if (error?.path) wrapped.path = error.path;
  return wrapped;
}

function textBytes(value) {
  return new TextEncoder().encode(value).length;
}

/**
 * Validates and normalizes one creation entry. Missing preview fields and an
 * omitted seed template are defaulted deterministically; unknown keys reject.
 */
function validateCreationEntry(raw, { hasRenderer = null } = {}) {
  if (!isPlainObject(raw)) return invalid("creation", "creation entry must be a plain object");
  for (const key of Object.keys(raw)) {
    if (!ENTRY_FIELDS.includes(key)) return invalid(`creation.${key}`, `${key} is not allowed in a creation entry`);
  }

  const id = normalizeCreationTypeId(raw.id);
  if (!id) return invalid("creation.id", "creation id must be a lowercase slug of at most 80 characters");

  if (typeof raw.label !== "string" || !raw.label.trim() || raw.label.length > 120) {
    return invalid("creation.label", "label must be 1..120 characters");
  }
  const description = raw.description === undefined ? "" : raw.description;
  if (typeof description !== "string" || description.length > 240) {
    return invalid("creation.description", "description must be 0..240 characters");
  }

  if (!isDefinitionId(raw.rendererId)) {
    return invalid("creation.rendererId", "rendererId must be a definition id");
  }
  if (typeof hasRenderer === "function" && !hasRenderer(raw.rendererId)) {
    return invalid("creation.rendererId", `renderer ${raw.rendererId} is not registered`);
  }

  if (!isPlainObject(raw.seed)) return invalid("creation.seed", "seed must be a plain object");
  for (const key of Object.keys(raw.seed)) {
    if (!SEED_FIELDS.includes(key)) return invalid(`creation.seed.${key}`, `${key} is not allowed in a seed`);
  }
  const body = raw.seed.body === undefined ? "" : raw.seed.body;
  if (typeof body !== "string") return invalid("creation.seed.body", "seed body must be a string");
  if (textBytes(body) > MAX_SEED_BODY_BYTES) {
    return invalid("creation.seed.body", "seed body exceeds 16 KiB");
  }
  const layout = raw.seed.layout === undefined ? "plain" : raw.seed.layout;
  if (!LAYOUTS.includes(layout)) {
    return invalid("creation.seed.layout", `seed layout must be one of ${LAYOUTS.join(", ")}`);
  }
  let template = null;
  if (raw.seed.template !== undefined && raw.seed.template !== null) {
    template = normalizeTemplateMeta(raw.seed.template);
    if (!template) return invalid("creation.seed.template", "seed template metadata is invalid");
  }

  let previewInput = raw.preview;
  if (previewInput === undefined || previewInput === null) previewInput = {};
  if (!isPlainObject(previewInput)) return invalid("creation.preview", "preview must be a plain object");
  for (const key of Object.keys(previewInput)) {
    if (!PREVIEW_FIELDS.includes(key)) return invalid(`creation.preview.${key}`, `${key} is not allowed in a preview`);
  }
  const variant = previewInput.variant === undefined ? "blank" : previewInput.variant;
  if (!PREVIEW_VARIANTS.includes(variant)) {
    return invalid("creation.preview.variant", `preview variant must be one of ${PREVIEW_VARIANTS.join(", ")}`);
  }
  const heading = previewInput.heading === undefined ? false : previewInput.heading;
  if (typeof heading !== "boolean") return invalid("creation.preview.heading", "preview heading must be a boolean");
  const lines = previewInput.lines === undefined ? 0 : previewInput.lines;
  if (!Number.isInteger(lines) || lines < 0 || lines > 8) {
    return invalid("creation.preview.lines", "preview lines must be an integer 0..8");
  }
  const image = previewInput.image === undefined ? false : previewInput.image;
  if (typeof image !== "boolean") return invalid("creation.preview.image", "preview image must be a boolean");

  return {
    ok: true,
    value: {
      id,
      label: raw.label,
      description,
      rendererId: raw.rendererId,
      seed: { body, layout, template },
      preview: { variant, heading, lines, image }
    }
  };
}

/**
 * Builds the three built-in creation entries from the existing template
 * seeds. Built-ins go through the same public registration seam as providers.
 */
export function builtinCreationEntries() {
  return deepFreeze(TEMPLATES.map(template => {
    const created = createNoteFromTemplate(template.id);
    const preview = BUILTIN_PREVIEWS[template.id];
    return {
      id: template.id,
      label: BUILTIN_LABELS[template.id] ?? template.id,
      description: BUILTIN_DESCRIPTIONS[template.id] ?? "",
      rendererId: BUILTIN_RENDERER_IDS[template.id],
      seed: {
        body: created.body,
        layout: created.layout,
        template: templateMetadataFor(template.id)
      },
      preview: { variant: preview.variant, heading: preview.heading, lines: preview.lines, image: preview.image }
    };
  }));
}

/** Resolves the built-in creation id for a persisted template id, if any. */
export function creationTypeIdForTemplate(templateId) {
  const raw = typeof templateId === "string"
    ? templateId
    : (isPlainObject(templateId) ? templateId.id : null);
  const id = normalizeCreationTypeId(raw);
  return id && BUILTIN_CREATION_IDS.includes(id) ? id : null;
}

/**
 * Provenance for a note, in priority order: explicit creation metadata on the
 * note or its system block, then a valid built-in template id, then Blank.
 * Never infers a type from a renderer or Auto output.
 */
export function creationTypeForNote(note) {
  if (!isPlainObject(note)) return "blank";
  const direct = normalizeCreationTypeId(note.creationTypeId);
  if (direct) return direct;
  const system = isPlainObject(note.system) ? note.system : null;
  const fromSystemMetadata = normalizeCreationTypeId(system?.creationTypeId);
  if (fromSystemMetadata) return fromSystemMetadata;
  const fromSystemTemplate = creationTypeIdForTemplate(system?.template);
  if (fromSystemTemplate) return fromSystemTemplate;
  return creationTypeIdForTemplate(note.template) ?? "blank";
}

/**
 * @param {{
 *   appearance?: Object|null,
 *   builtinEntries?: Object[],
 *   hasRenderer?: ((id:string)=>boolean)|null
 * }} [options]
 */
export function createCreationEntryRegistry({ appearance = null, builtinEntries = [], hasRenderer = null } = {}) {
  const entries = new Map();
  const builtins = new Set();
  let revision = 0;

  const checker = typeof hasRenderer === "function"
    ? hasRenderer
    : (appearance && typeof appearance.definitions?.get === "function"
      ? id => Boolean(appearance.definitions.get("note-renderer", id))
      : null);

  function register(raw, { builtin = false } = {}) {
    const result = validateCreationEntry(raw, { hasRenderer: checker });
    if (!result.ok) throw registryError(result.error);
    const entry = result.value;
    if (entries.has(entry.id)) {
      throw registryError(mutationError("invalid", "creation.id", `creation entry ${entry.id} is already registered`));
    }
    const frozen = deepFreeze(cloneJson(entry));
    entries.set(entry.id, frozen);
    if (builtin) builtins.add(entry.id);
    revision += 1;
    return deepFreeze(cloneJson(frozen));
  }

  function unregister(id) {
    const normalized = normalizeCreationTypeId(id);
    if (!normalized || builtins.has(normalized) || !entries.has(normalized)) return false;
    entries.delete(normalized);
    revision += 1;
    return true;
  }

  function get(id) {
    const normalized = normalizeCreationTypeId(id);
    const stored = normalized ? entries.get(normalized) : null;
    return stored ? deepFreeze(cloneJson(stored)) : null;
  }

  function has(id) {
    const normalized = normalizeCreationTypeId(id);
    return Boolean(normalized && entries.has(normalized));
  }

  function list() {
    return [...entries.values()].map(entry => deepFreeze(cloneJson(entry)));
  }

  function isBuiltin(id) {
    const normalized = normalizeCreationTypeId(id);
    return Boolean(normalized && builtins.has(normalized));
  }

  for (const entry of builtinEntries) register(entry, { builtin: true });

  return Object.freeze({
    get revision() { return revision; },
    register,
    unregister,
    get,
    has,
    list,
    isBuiltin
  });
}

/** Registry with the three built-ins installed through the public register call. */
export function createBuiltinCreationRegistry(options = {}) {
  const registry = createCreationEntryRegistry({ ...options, builtinEntries: [] });
  for (const entry of builtinCreationEntries()) registry.register(entry, { builtin: true });
  return registry;
}
