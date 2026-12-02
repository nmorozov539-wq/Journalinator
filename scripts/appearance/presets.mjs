/**
 * Appearance presets: validation, registration and explicit-destination apply.
 *
 * A preset is JSON data only:
 *
 *   {version:1, id, label, values:{background?,interface?,note?,link?,pin?,stamp?}, unset:[], creationTypeId?, content?}
 *
 * Personal note creation presets may carry plain note text in `content`.
 * Applying a preset to an existing target copies appearance values only; it never creates a
 * live link to the preset. `creationTypeId` is optional note provenance
 * metadata, permitted only with `values.note`; it is never copied into
 * appearance values or a target. Built-ins are protected, session
 * registrations are provider-owned, and personal registrations live in the
 * injected client library under `user-<lowercase-user-id>:<local-id>`.
 *
 * `plan` is synchronous and pure with respect to persistence. It uses the
 * injected transport's synchronous `plan` only. `apply` performs a fresh plan,
 * revalidates each aggregate immediately before writing and then calls the
 * injected group writer sequentially. A preflight failure writes nothing.
 *
 * Transport contract (implemented by the coordinator from the concrete
 * adapters):
 *
 *   transport.plan(request) -> synchronous settings-style plan
 *   transport.applyGroup(group, {requestId}) -> Promise<receipt>
 *
 * The request is `{target,patch,expectedRevision,expectedWorkspaceRevision,
 * lease,aggregateKey}`. The group is a stable-key aggregate containing
 * `{key,aggregate,targets,writes,categories,changes,expectedRevisions}`.
 */
import {
  CATEGORY_KEYS, LIMITS, PRESET_VERSION, mutationError
} from "./types.mjs";
import {
  canonicalTarget, cloneJson, deepFreeze, isDefinitionId, isPlainObject, jsonBytes,
  validateCategoryValues, validatePatch, validateTarget
} from "./schema.mjs";
import { normalizeCreationTypeId } from "../creation-provenance.mjs";

const TARGET_KINDS_FOR_CATEGORY = Object.freeze({
  background: Object.freeze(["viewer", "shared-background", "private-background"]),
  interface: Object.freeze(["viewer", "shared-interface"]),
  note: Object.freeze(["viewer", "note"]),
  link: Object.freeze(["viewer", "note-link", "pin-link"]),
  pin: Object.freeze(["viewer", "anchor-pin", "board-pin"]),
  stamp: Object.freeze(["viewer", "note"])
});

const PRESET_FIELDS = Object.freeze(["version", "id", "label", "values", "unset", "creationTypeId", "content"]);
const PARTIAL_SKIP_CODES = new Set([
  "invalid", "forbidden", "locked", "unavailable", "incompatible",
  "missing-target", "unsupported-version"
]);

const LOCAL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/;

function invalid(path, message) {
  return { ok: false, error: mutationError("invalid", path, message) };
}

function pointerParts(pointer) {
  return pointer.slice(1).split("/").map(part => part.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function collectLeafPaths(value, parts, output) {
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (!entries.length) output.push(parts);
    for (const [key, child] of entries) collectLeafPaths(child, [...parts, key], output);
    return;
  }
  output.push(parts);
}

function pathsOverlap(a, b) {
  const shortest = Math.min(a.length, b.length);
  for (let index = 0; index < shortest; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/**
 * Validates and clones a preset. `values` uses the normal category validators,
 * so geometry/content keys are rejected rather than silently accepted.
 */
export function validatePreset(raw) {
  if (!isPlainObject(raw)) return invalid("preset", "preset must be an object");
  for (const key of Object.keys(raw)) {
    if (!PRESET_FIELDS.includes(key)) return invalid(`preset.${key}`, `${key} is not allowed in a preset`);
  }
  if (raw.version !== PRESET_VERSION) {
    return {
      ok: false,
      error: mutationError("unsupported-version", "preset.version", `preset version must be ${PRESET_VERSION}`)
    };
  }
  if (!isDefinitionId(raw.id)) return invalid("preset.id", "preset id must match the definition id pattern");
  if (typeof raw.label !== "string" || !raw.label.trim() || raw.label.length > LIMITS.label) {
    return invalid("preset.label", `label must be 1..${LIMITS.label} characters`);
  }
  if (!isPlainObject(raw.values)) return invalid("preset.values", "preset values must be an object");
  const values = {};
  for (const [category, value] of Object.entries(raw.values)) {
    if (!CATEGORY_KEYS.includes(category)) {
      return invalid(`preset.values.${category}`, `${category} is not a preset category`);
    }
    const validated = validateCategoryValues(category, value);
    if (!validated.ok) return validated;
    if (jsonBytes(value) > LIMITS.envelopeBytes) {
      return invalid(`preset.values.${category}`, `${category} exceeds the 32 KiB target patch limit`);
    }
    values[category] = cloneJson(value);
  }
  const unsetInput = raw.unset ?? [];
  if (!Array.isArray(unsetInput)) return invalid("preset.unset", "preset unset must be an array");
  const unsetCheck = validatePatch({ set: {}, unset: unsetInput }, { allowedRoots: CATEGORY_KEYS });
  if (!unsetCheck.ok) return unsetCheck;
  const unset = unsetCheck.value.unset;

  const setLeafPaths = [];
  for (const category of Object.keys(values)) {
    collectLeafPaths(values[category], [category], setLeafPaths);
  }
  for (const pointer of unset) {
    const parts = pointerParts(pointer);
    if (!CATEGORY_KEYS.includes(parts[0])) {
      return invalid("preset.unset", `${pointer} must start with a preset category`);
    }
    if (setLeafPaths.some(path => pathsOverlap(path, parts))) {
      return invalid("preset", `set and unset paths overlap at ${pointer}`);
    }
  }

  let creationTypeId;
  if (raw.creationTypeId !== undefined) {
    const normalized = normalizeCreationTypeId(raw.creationTypeId);
    if (!normalized) {
      return invalid("preset.creationTypeId", "creationTypeId must be a lowercase slug of at most 80 characters");
    }
    if (!Object.hasOwn(values, "note")) {
      return invalid("preset.creationTypeId", "creationTypeId requires a note appearance value");
    }
    creationTypeId = normalized;
  }
  let content;
  if (raw.content !== undefined) {
    if (!raw.id.startsWith("user-") || !creationTypeId || typeof raw.content !== "string"
        || new TextEncoder().encode(raw.content).length > 65536) {
      return invalid("preset.content", "content requires a personal note creation preset and must be at most 64 KiB");
    }
    content = raw.content;
  }

  const clean = {
    version: PRESET_VERSION,
    id: raw.id,
    label: raw.label,
    values,
    unset,
    ...(creationTypeId ? { creationTypeId } : {}),
    ...(content !== undefined ? { content } : {})
  };
  if (jsonBytes(clean) > LIMITS.presetBytes) {
    return invalid("preset", "preset exceeds 128 KiB");
  }
  return { ok: true, value: clean };
}

/** Personal IDs lowercase only the `user-<id>` namespace. */
export function personalPresetId(userId, localId) {
  const namespace = `user-${String(userId).toLowerCase()}`;
  return `${namespace}:${String(localId)}`;
}

function authoritativeTargetKey(target) {
  const result = validateTarget(target);
  return result.ok ? canonicalTarget(result.value) : null;
}

function normalizeDestination(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, error: mutationError("invalid", "destination", "destination must be an object") };
  }
  if (Object.hasOwn(raw, "target")) {
    for (const key of Object.keys(raw)) {
      if (!["target", "placement"].includes(key)) {
        return invalid(`destination.${key}`, `${key} is not allowed in a destination`);
      }
    }
    if (raw.placement !== undefined && typeof raw.placement !== "boolean") {
      return invalid("destination.placement", "placement must be boolean");
    }
    return { ok: true, target: raw.target, placement: raw.placement === true };
  }
  // A bare target descriptor is accepted for convenience; placement categories
  // still require the explicit `{target,placement:true}` form below.
  return { ok: true, target: raw, placement: false };
}

function categoryCompatibility(category, target, placement) {
  if (!TARGET_KINDS_FOR_CATEGORY[category].includes(target.kind)) {
    return invalid("destination.target.kind", `${category} cannot be applied to ${target.kind}`);
  }
  if (category === "background" || category === "interface") {
    if (placement) return invalid("destination.placement", `${category} does not use viewer placement`);
    return { ok: true };
  }
  if (target.kind === "viewer") {
    if (!placement) {
      return invalid("destination.placement", `${category} to a viewer requires explicit placement:true`);
    }
    return { ok: true };
  }
  if (placement) return invalid("destination.placement", `${category} placement is only valid for a viewer target`);
  return { ok: true };
}

function setAtPath(root, value) {
  const parts = root.split("/");
  const output = {};
  let cursor = output;
  for (let index = 0; index < parts.length - 1; index += 1) {
    cursor[parts[index]] = {};
    cursor = cursor[parts[index]];
  }
  cursor[parts[parts.length - 1]] = value;
  return output;
}

function mergeSets(target, source) {
  const result = isPlainObject(target) ? target : {};
  for (const [key, value] of Object.entries(source ?? {})) {
    result[key] = isPlainObject(value) && isPlainObject(result[key])
      ? mergeSets(result[key], value)
      : cloneJson(value);
  }
  return result;
}

function fragmentFor(category, destination, preset) {
  const viewer = destination.target.kind === "viewer";
  let root;
  if (viewer) {
    if (category === "background") root = "personalBackground";
    else if (category === "interface") root = "interface";
    else root = `placement/${category}`;
  } else {
    root = category;
  }

  const set = {};
  if (Object.hasOwn(preset.values, category)) {
    Object.assign(set, setAtPath(root, cloneJson(preset.values[category])));
    if (viewer && category === "background") {
      set.backgroundMode = "personal";
      set.followGM = false;
    } else if (viewer && category === "interface") {
      set.followGM = false;
    }
  }
  const unset = [];
  for (const pointer of preset.unset) {
    const parts = pointerParts(pointer);
    if (parts[0] !== category) continue;
    const mapped = [root.split("/")[0], ...parts.slice(1)];
    if (root.includes("/")) {
      mapped.splice(0, 1, ...root.split("/"));
    }
    unset.push(`/${mapped.join("/")}`);
  }
  return { category, set, unset, target: destination.target };
}

function aggregateFor(target) {
  if (target.kind === "viewer") return { aggregate: "viewer", key: `viewer:${target.userId}` };
  if (target.kind === "shared-background") return { aggregate: "shared-background", key: "shared-background" };
  if (target.kind === "shared-interface") return { aggregate: "shared-interface", key: "shared-interface" };
  if (target.kind === "private-background") {
    return { aggregate: "private-workspace", key: `private:${target.workspaceId}` };
  }
  if (target.board === "private") {
    return { aggregate: "private-workspace", key: `private:${target.workspaceId}` };
  }
  switch (target.kind) {
    case "note": return { aggregate: "shared-note", key: `note:shared:${target.noteId}` };
    case "note-link": return { aggregate: "shared-note-link", key: `note-link:shared:${target.noteId}:${target.linkId}` };
    case "pin-link": return { aggregate: "shared-pin-link", key: `pin-link:shared:${target.linkId}` };
    case "anchor-pin": return { aggregate: "shared-anchor-pin", key: `anchor-pin:shared:${target.noteId}:${target.anchorId}` };
    case "board-pin": return { aggregate: "shared-board-pin", key: `board-pin:shared:${target.pinId}` };
    default: return { aggregate: "invalid", key: `invalid:${target.kind ?? "unknown"}` };
  }
}

function expectedRevisionMap(raw, label) {
  const map = new Map();
  if (raw === undefined || raw === null) return { ok: true, map };
  if (!Array.isArray(raw)) return { ok: false, error: mutationError("invalid", label, `${label} must be an array`) };
  for (const entry of raw) {
    if (!isPlainObject(entry)) return { ok: false, error: mutationError("invalid", label, `${label} entries must be objects`) };
    if (!Number.isInteger(entry.revision) || entry.revision < 0) {
      return { ok: false, error: mutationError("invalid", `${label}.revision`, "revision must be a non-negative integer") };
    }
    const key = authoritativeTargetKey(entry.target);
    if (!key) return { ok: false, error: mutationError("invalid", `${label}.target`, "expected revision target is invalid") };
    if (map.has(key)) {
      return { ok: false, error: mutationError("invalid", label, "duplicate or contradictory expected revision") };
    }
    map.set(key, entry.revision);
  }
  return { ok: true, map };
}

function workspaceRevisionMap(raw) {
  const map = new Map();
  if (raw === undefined || raw === null) return { ok: true, map };
  if (!Array.isArray(raw)) {
    return { ok: false, error: mutationError("invalid", "expectedWorkspaceRevisions", "expectedWorkspaceRevisions must be an array") };
  }
  for (const entry of raw) {
    if (!isPlainObject(entry) || typeof entry.workspaceId !== "string" || !entry.workspaceId
        || !Number.isInteger(entry.revision) || entry.revision < 0) {
      return { ok: false, error: mutationError("invalid", "expectedWorkspaceRevisions", "invalid expected workspace revision") };
    }
    if (map.has(entry.workspaceId)) {
      return { ok: false, error: mutationError("invalid", "expectedWorkspaceRevisions", "duplicate expected workspace revision") };
    }
    map.set(entry.workspaceId, entry.revision);
  }
  return { ok: true, map };
}

function leaseMap(raw) {
  const map = new Map();
  if (raw === undefined || raw === null) return { ok: true, map };
  if (!Array.isArray(raw)) return { ok: false, error: mutationError("invalid", "leases", "leases must be an array") };
  for (const entry of raw) {
    if (!isPlainObject(entry)) return { ok: false, error: mutationError("invalid", "leases", "lease entries must be objects") };
    const key = authoritativeTargetKey(entry.target);
    if (!key) return { ok: false, error: mutationError("invalid", "leases.target", "lease target is invalid") };
    if (map.has(key)) return { ok: false, error: mutationError("invalid", "leases", "duplicate lease target") };
    map.set(key, entry.lease ?? null);
  }
  return { ok: true, map };
}

function includedCategories(preset) {
  const categories = new Set(Object.keys(preset.values));
  for (const pointer of preset.unset) categories.add(pointerParts(pointer)[0]);
  return CATEGORY_KEYS.filter(category => categories.has(category));
}

function capability(groups, input) {
  return {
    atomic: groups.length <= 1,
    groupCount: groups.length,
    allowPartial: Boolean(input?.allowPartial),
    allowNonAtomic: Boolean(input?.allowNonAtomic)
  };
}

function requestIdFrom(randomID) {
  const generated = typeof randomID === "function" ? randomID() : null;
  return typeof generated === "string" && generated.length > 0 ? generated : `preset-${Date.now()}`;
}

function receiptError(error) {
  return error ?? mutationError("storage-failed", "group", "appearance group write failed");
}

/**
 * @param {{
 *   builtins?: Object[],
 *   library?: Object|null,
 *   currentUserId?: ()=>string,
 *   randomID?: ()=>string,
 *   isCreationType?: (id:string)=>boolean,
 *   creationEntries?: { has: (id:string)=>boolean }|null,
 *   transport: { plan:Function, applyGroup?:Function, apply?:Function }
 * }} options
 */
export function createPresets(options = {}) {
  const builtins = new Map();
  const session = new Map();
  const library = options.library ?? null;
  const transport = options.transport ?? null;
  const randomID = options.randomID;
  const isCreationType = typeof options.isCreationType === "function"
    ? options.isCreationType
    : (options.creationEntries && typeof options.creationEntries.has === "function"
      ? id => Boolean(options.creationEntries.has(id))
      : null);

  function userId() {
    const value = typeof options.currentUserId === "function" ? options.currentUserId() : options.currentUserId;
    return typeof value === "string" && value.length > 0 ? value : null;
  }

  for (const raw of options.builtins ?? []) {
    const validated = validatePreset(raw);
    if (!validated.ok) throw new TypeError(`Journalinator: invalid built-in preset: ${validated.error.message}`);
    if (builtins.has(validated.value.id)) {
      throw new TypeError(`Journalinator: duplicate built-in preset ${validated.value.id}`);
    }
    builtins.set(validated.value.id, deepFreeze(validated.value));
  }

  function librarySection() {
    if (!library || typeof library.readLibrary !== "function") return null;
    const result = library.readLibrary();
    return result?.ok ? result : null;
  }

  function libraryPresets() {
    return librarySection()?.presets ?? [];
  }

  function findInLibrary(id) {
    return libraryPresets().find(preset => preset?.id === id) ?? null;
  }

  function get(id) {
    if (!isDefinitionId(id)) return null;
    if (builtins.has(id)) return deepFreeze(cloneJson(builtins.get(id)));
    if (session.has(id)) return deepFreeze(cloneJson(session.get(id)));
    const stored = findInLibrary(id);
    return stored ? deepFreeze(cloneJson(stored)) : null;
  }

  function list() {
    const byId = new Map();
    for (const preset of builtins.values()) byId.set(preset.id, preset);
    for (const preset of session.values()) byId.set(preset.id, preset);
    for (const preset of libraryPresets()) {
      if (preset?.id && !byId.has(preset.id)) byId.set(preset.id, preset);
    }
    return [...byId.values()]
      .map(preset => deepFreeze(cloneJson(preset)))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  function structuredError(error) {
    const wrapped = new Error(error?.message ?? "preset operation failed");
    wrapped.code = error?.code ?? "invalid";
    if (error?.path) wrapped.path = error.path;
    return wrapped;
  }

  async function register(raw, { persist = false } = {}) {
    const validated = validatePreset(raw);
    if (!validated.ok) throw structuredError(validated.error);
    const preset = validated.value;
    if (builtins.has(preset.id)) throw structuredError(mutationError("forbidden", "preset.id", "built-in presets are protected"));
    if (preset.creationTypeId && isCreationType && !isCreationType(preset.creationTypeId)) {
      throw structuredError(mutationError(
        "invalid", "preset.creationTypeId",
        `creation type ${preset.creationTypeId} is not registered`
      ));
    }

    if (persist) {
      if (!library || typeof library.upsertPreset !== "function") {
        throw structuredError(mutationError("unavailable", "appearanceLibrary", "personal preset library is unavailable"));
      }
      const uid = userId();
      if (!uid) throw structuredError(mutationError("forbidden", "user", "no current user for personal preset storage"));
      const namespace = `user-${uid.toLowerCase()}:`;
      if (!preset.id.startsWith(namespace) || !LOCAL_ID_PATTERN.test(preset.id.slice(namespace.length))) {
        throw structuredError(mutationError(
          "forbidden", "preset.id",
          `personal presets must use the current user's namespace ${namespace}`
        ));
      }
      const result = await library.upsertPreset(preset);
      if (!result?.ok) throw structuredError(result?.error);
      // A persisted personal preset wins over an earlier session copy of the
      // same personal id, so get/list reflect the just-written library entry.
      session.delete(preset.id);
      return deepFreeze(cloneJson(preset));
    }

    if (session.has(preset.id)) {
      throw structuredError(mutationError("invalid", "preset.id", `session preset ${preset.id} is already registered`));
    }
    if (findInLibrary(preset.id)) {
      throw structuredError(mutationError("invalid", "preset.id", `preset ${preset.id} already exists in the personal library`));
    }
    if (preset.id.startsWith("journalinator:") || preset.id.startsWith("user-")) {
      throw structuredError(mutationError(
        "forbidden", "preset.id",
        "session presets must use a non-reserved provider namespace"
      ));
    }
    session.set(preset.id, deepFreeze(cloneJson(preset)));
    return deepFreeze(cloneJson(preset));
  }

  async function remove(id) {
    if (!isDefinitionId(id)) return false;
    if (builtins.has(id)) return false;
    let removed = session.delete(id);
    if (library && typeof library.readLibrary === "function") {
      const section = library.readLibrary();
      if (!section?.ok) throw structuredError(section?.error);
      if (section.presets.some(preset => preset?.id === id)) {
        const result = await library.removePreset(id);
        if (!result?.ok) throw structuredError(result?.error);
        if (result.changed) removed = true;
      }
    }
    return removed;
  }

  function resolvePreset(input) {
    if (input.id !== undefined && input.preset !== undefined) {
      return {
        ok: false,
        error: mutationError("invalid", "preset", "preset id and inline preset are mutually exclusive")
      };
    }
    if (input.preset !== undefined) {
      return validatePreset(input.preset);
    }
    if (typeof input.id === "string") {
      const preset = get(input.id);
      if (!preset) return { ok: false, error: mutationError("invalid", "id", `unknown preset ${input.id}`) };
      return { ok: true, value: preset };
    }
    return { ok: false, error: mutationError("invalid", "preset", "preset id or inline preset is required") };
  }

  function plan(input = {}) {
    const presetResult = resolvePreset(input);
    if (!presetResult.ok) {
      return {
        ok: false, presetId: input.id ?? null, error: presetResult.error,
        changes: [], skipped: [], denied: [], groups: [],
        capability: capability([], input)
      };
    }
    const preset = presetResult.value;
    const destinations = input.destinations ?? {};
    if (!isPlainObject(destinations)) {
      return {
        ok: false, presetId: preset.id, error: mutationError("invalid", "destinations", "destinations must be an object"),
        changes: [], skipped: [], denied: [], groups: [], capability: capability([], input)
      };
    }
    for (const key of Object.keys(destinations)) {
      if (!CATEGORY_KEYS.includes(key)) {
        return {
          ok: false, presetId: preset.id, error: mutationError("invalid", `destinations.${key}`, `${key} is not a preset category`),
          changes: [], skipped: [], denied: [], groups: [], capability: capability([], input)
        };
      }
    }
    if (!transport || typeof transport.plan !== "function") {
      return {
        ok: false, presetId: preset.id, error: mutationError("unavailable", "transport", "preset planning transport is unavailable"),
        changes: [], skipped: [], denied: [], groups: [], capability: capability([], input)
      };
    }

    const revisions = expectedRevisionMap(input.expectedRevisions, "expectedRevisions");
    if (!revisions.ok) {
      return {
        ok: false, presetId: preset.id, error: revisions.error,
        changes: [], skipped: [], denied: [], groups: [], capability: capability([], input)
      };
    }
    const workspaceRevisions = workspaceRevisionMap(input.expectedWorkspaceRevisions);
    if (!workspaceRevisions.ok) {
      return {
        ok: false, presetId: preset.id, error: workspaceRevisions.error,
        changes: [], skipped: [], denied: [], groups: [], capability: capability([], input)
      };
    }
    const leases = leaseMap(input.leases);
    if (!leases.ok) {
      return {
        ok: false, presetId: preset.id, error: leases.error,
        changes: [], skipped: [], denied: [], groups: [], capability: capability([], input)
      };
    }

    const allowPartial = Boolean(input.allowPartial);
    const skipped = [];
    const denied = [];
    const writes = new Map();

    const skipOrFail = (category, error, target) => {
      if (allowPartial) {
        skipped.push({ category, target: target ?? null, reason: error.code, error });
        return null;
      }
      return {
        ok: false, presetId: preset.id, error,
        changes: [], skipped, denied, groups: [], capability: capability([], input)
      };
    };

    for (const category of includedCategories(preset)) {
      const rawDestination = Object.hasOwn(destinations, category) ? destinations[category] : undefined;
      if (rawDestination === undefined || rawDestination === null) {
        const failure = skipOrFail(category, mutationError("missing-target", `destinations.${category}`, `${category} has no named destination`));
        if (failure) return failure;
        continue;
      }
      const normalized = normalizeDestination(rawDestination);
      if (!normalized.ok) {
        const failure = skipOrFail(category, normalized.error);
        if (failure) return failure;
        continue;
      }
      const targetResult = validateTarget(normalized.target, { currentUserId: userId() });
      if (!targetResult.ok) {
        const failure = skipOrFail(category, targetResult.error, normalized.target);
        if (failure) return failure;
        continue;
      }
      const target = targetResult.value;
      const compatible = categoryCompatibility(category, target, normalized.placement);
      if (!compatible.ok) {
        const failure = skipOrFail(category, compatible.error, target);
        if (failure) return failure;
        continue;
      }

      const key = canonicalTarget(target);
      const aggregate = aggregateFor(target);
      const fragment = fragmentFor(category, { target, placement: normalized.placement }, preset);
      const write = writes.get(key) ?? {
        target, key, aggregate, categories: [], set: {}, unset: []
      };
      write.categories.push(category);
      write.set = mergeSets(write.set, fragment.set);
      write.unset = [...new Set([...write.unset, ...fragment.unset])];
      writes.set(key, write);
    }

    const groupsByKey = new Map();
    const changes = [];
    for (const write of writes.values()) {
      const expectedRevision = revisions.map.has(write.key) ? revisions.map.get(write.key) : null;
      const expectedWorkspaceRevision = write.target.workspaceId
        ? (workspaceRevisions.map.has(write.target.workspaceId) ? workspaceRevisions.map.get(write.target.workspaceId) : null)
        : null;
      const lease = leases.map.has(write.key) ? leases.map.get(write.key) : null;
      let planned;
      try {
        planned = transport.plan({
          target: write.target,
          patch: { set: write.set, unset: write.unset },
          expectedRevision,
          expectedWorkspaceRevision,
          lease,
          aggregateKey: write.aggregate.key
        });
      } catch (error) {
        planned = { ok: false, error: mutationError("unavailable", "transport", error?.message ?? String(error)) };
      }
      if (!planned?.ok) {
        const error = receiptError(planned?.error);
        if (allowPartial && PARTIAL_SKIP_CODES.has(error.code)) {
          for (const category of write.categories) {
            skipped.push({ category, target: write.target, reason: error.code, error });
          }
          continue;
        }
        denied.push({ target: write.target, error });
        return {
          ok: false, presetId: preset.id, error,
          changes, skipped, denied, groups: [...groupsByKey.values()].sort((a, b) => (a.key < b.key ? -1 : 1)),
          capability: capability([...groupsByKey.values()], input)
        };
      }
      // Document adapters return a facade-shaped plan with `noop` rather than
      // `changed`; the two are equivalent and must not silently drop the write.
      const changed = planned.changed ?? (planned.noop === false);
      if (!changed) continue;

      const group = groupsByKey.get(write.aggregate.key) ?? {
        key: write.aggregate.key,
        aggregate: write.aggregate.aggregate,
        targets: [],
        writes: [],
        categories: [],
        changes: [],
        expectedRevisions: []
      };
      group.targets.push(cloneJson(write.target));
      group.writes.push({
        target: cloneJson(write.target),
        patch: { set: cloneJson(write.set), unset: [...write.unset] },
        expectedRevision,
        expectedWorkspaceRevision,
        lease
      });
      for (const category of write.categories) {
        if (!group.categories.includes(category)) group.categories.push(category);
      }
      for (const change of planned.changes ?? []) {
        const entry = { target: cloneJson(write.target), ...cloneJson(change) };
        changes.push(entry);
        group.changes.push(entry);
      }
      if (expectedRevision !== null) group.expectedRevisions.push({ target: cloneJson(write.target), revision: expectedRevision });
      groupsByKey.set(write.aggregate.key, group);
    }

    const groups = [...groupsByKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const caps = capability(groups, input);
    if (groups.length > 1 && !input.allowNonAtomic) {
      return {
        ok: false,
        presetId: preset.id,
        error: mutationError(
          "atomic-scope", "groups",
          "plan spans independent aggregates; pass allowNonAtomic to write them sequentially"
        ),
        changes, skipped, denied, groups, capability: caps
      };
    }
    return {
      ok: true,
      presetId: preset.id,
      changes,
      skipped,
      denied,
      groups,
      capability: caps,
      expectedRevisions: input.expectedRevisions ?? [],
      expectedWorkspaceRevisions: input.expectedWorkspaceRevisions ?? [],
      leases: input.leases ?? []
    };
  }

  function revalidateGroup(group) {
    for (const write of group.writes) {
      if (!transport || typeof transport.plan !== "function") {
        return { ok: false, error: mutationError("unavailable", "transport", "preset planning transport is unavailable") };
      }
      let planned;
      try {
        planned = transport.plan({
          target: write.target,
          patch: write.patch,
          expectedRevision: write.expectedRevision,
          expectedWorkspaceRevision: write.expectedWorkspaceRevision,
          lease: write.lease,
          aggregateKey: group.key
        });
      } catch (error) {
        planned = { ok: false, error: mutationError("unavailable", "transport", error?.message ?? String(error)) };
      }
      if (!planned?.ok) return { ok: false, error: receiptError(planned?.error) };
    }
    return { ok: true };
  }

  async function apply(input = {}) {
    const planned = plan(input);
    const empty = {
      applied: [], failed: [], notAttempted: [],
      groups: planned.groups ?? [],
      skipped: planned.skipped ?? [],
      denied: planned.denied ?? [],
      capability: planned.capability
    };
    if (!planned.ok) return { ok: false, ...empty, error: planned.error };
    if (!planned.groups.length) return { ok: true, ...empty };

    const requestId = requestIdFrom(randomID);
    const applied = [];
    const failed = [];
    const notAttempted = [];
    const groups = planned.groups.map(group => ({ ...cloneJson(group), status: "pending" }));

    const stop = index => {
      for (let cursor = index; cursor < groups.length; cursor += 1) {
        groups[cursor].status = "notAttempted";
        notAttempted.push({ key: groups[cursor].key, aggregate: groups[cursor].aggregate });
      }
      return {
        ok: false,
        applied,
        failed,
        notAttempted,
        groups,
        skipped: planned.skipped,
        denied: planned.denied,
        capability: planned.capability,
        requestId
      };
    };

    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index];
      const revalidation = revalidateGroup(group);
      if (!revalidation.ok) {
        group.status = "failed";
        failed.push({ key: group.key, aggregate: group.aggregate, error: revalidation.error, group });
        return stop(index + 1);
      }
      try {
        let result;
        if (typeof transport?.applyGroup === "function") {
          result = await transport.applyGroup(group, { requestId });
        } else if (typeof transport?.apply === "function" && group.writes.length === 1) {
          result = await transport.apply({ ...group.writes[0], requestId });
        } else {
          result = { ok: false, error: mutationError("unavailable", "transport", "no group writer for this aggregate") };
        }
        if (!result?.ok) {
          group.status = "failed";
          const error = receiptError(result?.error);
          failed.push({ key: group.key, aggregate: group.aggregate, error, group });
          return stop(index + 1);
        }
        group.status = "applied";
        applied.push({
          key: group.key,
          aggregate: group.aggregate,
          categories: [...group.categories],
          changed: result.changed ?? true,
          revision: result.revision ?? null
        });
      } catch (error) {
        group.status = "failed";
        const failure = mutationError(error?.code ?? "storage-failed", "group", error?.message ?? String(error));
        failed.push({ key: group.key, aggregate: group.aggregate, error: failure, group });
        return stop(index + 1);
      }
    }

    return {
      ok: failed.length === 0,
      applied,
      failed,
      notAttempted,
      groups,
      skipped: planned.skipped,
      denied: planned.denied,
      capability: planned.capability,
      requestId
    };
  }

  return Object.freeze({
    validate: validatePreset,
    register,
    get,
    list,
    remove,
    plan,
    apply
  });
}
