/**
 * Client-local appearance preferences and personal library adapter.
 *
 * This module owns the only two client settings used by the appearance API:
 *
 * - `appearancePreferences`: `{version:1, users:{[userId]:Envelope}}`
 * - `appearanceLibrary`: `{version:1, users:{[userId]:{revision,presets,palettes}}}`
 *
 * Every dependency is injected (`getSetting`, `setSetting`, `currentUserId`,
 * `randomID`), so the module imports without Foundry, DOM or `game` globals.
 * Reads expose only the current user's section. Writes clone the existing
 * setting, replace only that section and preserve every other user's data.
 * Unknown root/envelope versions reject edits but are never rewritten.
 *
 * Writes are serialized per adapter instance (one runtime). The queue is local
 * to one tab/client; it is not cross-tab transactional storage.
 */
import { LIMITS, SETTINGS, mutationError } from "../types.mjs";
import {
  canonicalTarget, cloneJson, isPlainObject, jsonBytes, validateTarget, validateViewerValues
} from "../schema.mjs";
import {
  nextEnvelopeFromPlan, planAppearancePatch, readSettingsSnapshot, recentRequestReplay
} from "../storage.mjs";

const PREFERENCES_DEFAULT = Object.freeze({ version: 1, users: {} });
const LIBRARY_DEFAULT = Object.freeze({ version: 1, users: {} });

function userIdFrom(deps) {
  const value = typeof deps.currentUserId === "function" ? deps.currentUserId() : deps.currentUserId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function requestIdFrom(deps, explicit) {
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  const generated = typeof deps.randomID === "function" ? deps.randomID() : null;
  return typeof generated === "string" && generated.length > 0 ? generated : `appearance-${Date.now()}`;
}

function readStore(deps, name, fallback) {
  let raw;
  try {
    raw = deps.getSetting(name);
  } catch (error) {
    return {
      ok: false,
      raw: null,
      error: mutationError("unavailable", name, `could not read ${name}: ${error?.message ?? error}`)
    };
  }
  if (raw === undefined || raw === null) {
    return { ok: true, raw: null, store: cloneJson(fallback), unknownVersion: false };
  }
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      raw,
      error: mutationError("unsupported-version", name, `${name} is not a valid versioned object`)
    };
  }
  if (raw.version !== 1) {
    return { ok: true, raw, store: null, unknownVersion: true };
  }
  if (!isPlainObject(raw.users)) {
    return {
      ok: false,
      raw,
      error: mutationError("incompatible", `${name}.users`, `${name}.users must be an object`)
    };
  }
  return { ok: true, raw, store: raw, unknownVersion: false };
}

function baseStore(raw) {
  const store = isPlainObject(raw) ? cloneJson(raw) : cloneJson(PREFERENCES_DEFAULT);
  if (!isPlainObject(store.users)) store.users = {};
  store.version = 1;
  return store;
}

function mergePatchSets(target, source) {
  const result = isPlainObject(target) ? target : {};
  for (const [key, value] of Object.entries(source ?? {})) {
    result[key] = isPlainObject(value) && isPlainObject(result[key])
      ? mergePatchSets(result[key], value)
      : cloneJson(value);
  }
  return result;
}

function failure(error, extra = {}) {
  return {
    ok: false,
    changed: false,
    revision: extra.revision ?? 0,
    diagnostics: extra.diagnostics ?? [],
    error,
    ...extra
  };
}

/**
 * @param {{
 *   getSetting: (name:string)=>any,
 *   setSetting: (name:string,value:any)=>void|Promise<void>,
 *   currentUserId: ()=>string,
 *   randomID: ()=>string,
 *   preferencesDefault?: Object,
 *   libraryDefault?: Object,
 *   legacy?: Object|((target:Object)=>Object|null)
 * }} dependencies
 */
export function createPreferencesAdapter(dependencies) {
  const deps = dependencies ?? {};
  if (typeof deps.getSetting !== "function" || typeof deps.setSetting !== "function") {
    throw new TypeError("preferences adapter requires getSetting and setSetting");
  }
  const preferencesDefault = deps.preferencesDefault ?? PREFERENCES_DEFAULT;
  const libraryDefault = deps.libraryDefault ?? LIBRARY_DEFAULT;

  let tail = Promise.resolve();

  /** Serializes every mutation (viewer and library) from this adapter instance. */
  function enqueue(task) {
    const run = tail.then(task, task);
    tail = run.then(() => undefined, () => undefined);
    return run;
  }

  function legacyFor(target) {
    if (typeof deps.legacy === "function") return deps.legacy(target);
    return deps.legacy ?? null;
  }

  function viewerTarget(rawTarget) {
    const userId = userIdFrom(deps);
    if (!userId) {
      return { ok: false, error: mutationError("forbidden", "user", "no current user for appearance preferences") };
    }
    const validated = validateTarget(rawTarget, { currentUserId: userId });
    if (!validated.ok) return validated;
    if (validated.value.kind !== "viewer") {
      return {
        ok: false,
        target: validated.value,
        error: mutationError("invalid", "target.kind", "preferences adapter only accepts viewer targets")
      };
    }
    return { ok: true, target: validated.value, userId };
  }

  function read(target) {
    const viewer = viewerTarget(target);
    if (!viewer.ok) {
      return {
        stored: null,
        effectiveInput: {},
        revision: 0,
        diagnostics: [{ code: "invalid-input", path: "target", message: viewer.error.message }]
      };
    }
    const stored = readStore(deps, SETTINGS.preferences, preferencesDefault);
    if (!stored.ok) {
      return {
        stored: null,
        effectiveInput: {},
        revision: 0,
        diagnostics: [{ code: "invalid-input", message: stored.error.message }]
      };
    }
    if (stored.unknownVersion) {
      return {
        stored: null,
        effectiveInput: {},
        revision: 0,
        diagnostics: [{ code: "unsupported-version", message: "unknown appearance preferences version" }]
      };
    }
    const rawEnvelope = stored.store.users[viewer.userId] ?? null;
    return readSettingsSnapshot({
      target: viewer.target,
      rawEnvelope,
      legacy: legacyFor(viewer.target),
      diagnostics: []
    });
  }

  function plan(request) {
    const input = request ?? {};
    const viewer = viewerTarget(input.target);
    if (!viewer.ok) return { ok: false, target: input.target, error: viewer.error };

    const stored = readStore(deps, SETTINGS.preferences, preferencesDefault);
    if (!stored.ok) return { ok: false, target: viewer.target, error: stored.error };
    if (stored.unknownVersion) {
      return {
        ok: false,
        target: viewer.target,
        error: mutationError("unsupported-version", "appearance.version", "unknown appearance preferences version")
      };
    }

    const rawEnvelope = stored.store.users[viewer.userId] ?? null;
    const result = planAppearancePatch({
      target: viewer.target,
      rawEnvelope,
      patch: input.patch,
      expectedRevision: input.expectedRevision ?? null,
      expectedWorkspaceRevision: input.expectedWorkspaceRevision ?? null,
      leasePresent: Boolean(input.lease),
      actorId: viewer.userId,
      aggregateKey: `viewer:${viewer.userId}`
    });
    if (!result.ok) return result;

    const aggregateCheck = validateViewerValues(result.afterValues);
    if (!aggregateCheck.ok) {
      return { ok: false, target: viewer.target, error: aggregateCheck.error };
    }
    if (result.changed) {
      const next = nextEnvelopeFromPlan(result, { requestId: "plan", actorId: viewer.userId });
      if (jsonBytes(next) > LIMITS.envelopeBytes) {
        return {
          ok: false,
          target: viewer.target,
          error: mutationError("invalid", "appearance", "viewer appearance envelope exceeds 32 KiB")
        };
      }
    }
    return result;
  }

  async function applyInternal(request) {
    const input = request ?? {};
    const requestId = requestIdFrom(deps, input.requestId);
    const viewer = viewerTarget(input.target);
    if (!viewer.ok) return failure(viewer.error);

    const stored = readStore(deps, SETTINGS.preferences, preferencesDefault);
    if (!stored.ok) return failure(stored.error);
    if (stored.unknownVersion) {
      return failure(mutationError("unsupported-version", "appearance.version", "unknown appearance preferences version"));
    }

    const rawEnvelope = stored.store.users[viewer.userId] ?? null;
    const replay = recentRequestReplay(rawEnvelope, requestId);
    if (replay) {
      return { ok: true, changed: false, revision: replay.revision, diagnostics: [], replayed: true };
    }
    const result = planAppearancePatch({
      target: viewer.target,
      rawEnvelope,
      patch: input.patch,
      expectedRevision: input.expectedRevision ?? null,
      expectedWorkspaceRevision: input.expectedWorkspaceRevision ?? null,
      leasePresent: Boolean(input.lease),
      actorId: viewer.userId,
      aggregateKey: `viewer:${viewer.userId}`
    });
    if (!result.ok) return failure(result.error, { revision: result.actualRevision ?? 0 });
    if (!result.changed) {
      return { ok: true, changed: false, revision: result.revision, diagnostics: [] };
    }

    const aggregateCheck = validateViewerValues(result.afterValues);
    if (!aggregateCheck.ok) return failure(aggregateCheck.error, { revision: result.revision });

    const next = nextEnvelopeFromPlan(result, { requestId, actorId: viewer.userId });
    if (jsonBytes(next) > LIMITS.envelopeBytes) {
      return failure(
        mutationError("invalid", "appearance", "viewer appearance envelope exceeds 32 KiB"),
        { revision: result.revision }
      );
    }

    const store = baseStore(stored.raw);
    store.users[viewer.userId] = next;
    try {
      await deps.setSetting(SETTINGS.preferences, store);
    } catch (error) {
      return failure(
        mutationError("storage-failed", SETTINGS.preferences, `could not persist appearance preferences: ${error?.message ?? error}`),
        { revision: result.revision }
      );
    }
    return { ok: true, changed: true, revision: next.revision, diagnostics: [], requestId };
  }

  function apply(request) {
    return enqueue(() => applyInternal(request));
  }

  /**
   * Group writer used by presets.apply. A viewer aggregate has a single target,
   * so several category write requests for background/interface/placement are
   * merged into one preferences apply and therefore one setting write.
   */
  function applyGroup(group, { requestId } = {}) {
    return enqueue(async () => {
      const writes = Array.isArray(group?.writes) ? group.writes : [];
      if (!writes.length) {
        return failure(mutationError("invalid", "group", "viewer group has no writes"), { groupKey: group?.key });
      }
      const first = writes[0];
      const targetKey = canonicalTarget(first.target);
      let expectedRevision = first.expectedRevision ?? null;
      let merged = { set: {}, unset: [] };
      for (const write of writes) {
        if (canonicalTarget(write.target) !== targetKey) {
          return failure(
            mutationError("invalid", "group", "viewer group writes must share one target"),
            { groupKey: group?.key }
          );
        }
        const candidate = write.expectedRevision ?? null;
        if (candidate !== null && expectedRevision !== null && candidate !== expectedRevision) {
          return failure(
            mutationError("invalid", "expectedRevision", "viewer group has contradictory expected revisions"),
            { groupKey: group?.key }
          );
        }
        if (expectedRevision === null) expectedRevision = candidate;
        merged = {
          set: mergePatchSets(merged.set, write.patch?.set),
          unset: [...new Set([...merged.unset, ...(write.patch?.unset ?? [])])]
        };
      }
      const result = await applyInternal({
        target: first.target,
        patch: merged,
        expectedRevision,
        expectedWorkspaceRevision: first.expectedWorkspaceRevision ?? null,
        lease: first.lease ?? null,
        requestId
      });
      return { ...result, groupKey: group?.key ?? null };
    });
  }

  // --- personal library ---------------------------------------------------------------------

  function readLibraryInternal(cloneValues = true) {
    const userId = userIdFrom(deps);
    if (!userId) {
      return {
        ok: false,
        unknownVersion: false,
        revision: 0,
        presets: [],
        palettes: [],
        error: mutationError("forbidden", "user", "no current user for appearance library")
      };
    }
    const stored = readStore(deps, SETTINGS.library, libraryDefault);
    if (!stored.ok) {
      return {
        ok: false, unknownVersion: false, revision: 0, presets: [], palettes: [], error: stored.error
      };
    }
    if (stored.unknownVersion) {
      return {
        ok: false,
        unknownVersion: true,
        revision: 0,
        presets: [],
        palettes: [],
        error: mutationError("unsupported-version", "appearanceLibrary.version", "unknown appearance library version")
      };
    }
    const section = stored.store.users[userId];
    if (section === undefined || section === null) {
      return { ok: true, unknownVersion: false, revision: 0, presets: [], palettes: [] };
    }
    if (!isPlainObject(section) || !Number.isInteger(section.revision) || section.revision < 0) {
      return {
        ok: false,
        unknownVersion: false,
        revision: 0,
        presets: [],
        palettes: [],
        error: mutationError("incompatible", `appearanceLibrary.users.${userId}`, "appearance library section is invalid")
      };
    }
    if (!Array.isArray(section.presets) || !Array.isArray(section.palettes)) {
      return {
        ok: false,
        unknownVersion: false,
        revision: section.revision,
        presets: [],
        palettes: [],
        error: mutationError("incompatible", `appearanceLibrary.users.${userId}`, "appearance library arrays are invalid")
      };
    }
    return {
      ok: true,
      unknownVersion: false,
      revision: section.revision,
      presets: cloneValues ? cloneJson(section.presets) : section.presets,
      palettes: cloneValues ? cloneJson(section.palettes) : section.palettes
    };
  }

  /** Synchronous read of only the current user's library section. */
  function readLibrary() {
    return readLibraryInternal();
  }

  /** Cheap revision probe for resolution cache keys; never clones preset/palette arrays. */
  function libraryRevision() {
    return readLibraryInternal(false).revision;
  }

  function validateLibrarySection(section) {
    if (!isPlainObject(section)) {
      return { ok: false, error: mutationError("invalid", "library", "library section must be an object") };
    }
    if (!Array.isArray(section.presets) || !Array.isArray(section.palettes)) {
      return { ok: false, error: mutationError("invalid", "library", "library presets/palettes must be arrays") };
    }
    if (section.presets.length > LIMITS.presetLibrary) {
      return {
        ok: false,
        error: mutationError("invalid", "library.presets", `at most ${LIMITS.presetLibrary} presets are allowed`)
      };
    }
    if (section.palettes.length > LIMITS.paletteLibrary) {
      return {
        ok: false,
        error: mutationError("invalid", "library.palettes", `at most ${LIMITS.paletteLibrary} palettes are allowed`)
      };
    }
    if (jsonBytes(section) > LIMITS.libraryBytes) {
      return {
        ok: false,
        error: mutationError("invalid", "library", "personal appearance library exceeds 1 MiB")
      };
    }
    return { ok: true };
  }

  /**
   * Serialized library mutation. The mutator receives a defensive copy of the
   * current user's section and returns the next `{presets,palettes}` (or
   * `undefined` to make no change). Revision is adapter-owned and increments
   * for every successful write.
   */
  function updateLibrary(mutator, { expectedRevision = null } = {}) {
    return enqueue(async () => {
      const current = readLibraryInternal();
      if (!current.ok) return failure(current.error);
      if (expectedRevision !== null && expectedRevision !== undefined
          && expectedRevision !== current.revision) {
        return failure(
          mutationError("staleRevision", "revision", `expected library revision ${expectedRevision}, found ${current.revision}`),
          { revision: current.revision }
        );
      }
      let next;
      try {
        next = await mutator({
          revision: current.revision,
          presets: cloneJson(current.presets),
          palettes: cloneJson(current.palettes)
        });
      } catch (error) {
        return failure(mutationError("invalid", "library", error?.message ?? String(error)), { revision: current.revision });
      }
      if (next === undefined) {
        return {
          ok: true, changed: false, revision: current.revision,
          presets: current.presets, palettes: current.palettes
        };
      }
      const nextSection = {
        revision: current.revision + 1,
        presets: cloneJson(next.presets ?? current.presets),
        palettes: cloneJson(next.palettes ?? current.palettes)
      };
      const validated = validateLibrarySection(nextSection);
      if (!validated.ok) return failure(validated.error, { revision: current.revision });

      const stored = readStore(deps, SETTINGS.library, libraryDefault);
      if (!stored.ok) return failure(stored.error, { revision: current.revision });
      if (stored.unknownVersion) {
        return failure(
          mutationError("unsupported-version", "appearanceLibrary.version", "unknown appearance library version"),
          { revision: current.revision }
        );
      }
      const userId = userIdFrom(deps);
      const store = baseStore(stored.raw);
      store.users[userId] = nextSection;
      try {
        await deps.setSetting(SETTINGS.library, store);
      } catch (error) {
        return failure(
          mutationError("storage-failed", SETTINGS.library, `could not persist appearance library: ${error?.message ?? error}`),
          { revision: current.revision }
        );
      }
      return {
        ok: true,
        changed: true,
        revision: nextSection.revision,
        presets: cloneJson(nextSection.presets),
        palettes: cloneJson(nextSection.palettes)
      };
    });
  }

  function upsertPreset(preset, { expectedRevision = null } = {}) {
    return updateLibrary(section => {
      const index = section.presets.findIndex(entry => entry?.id === preset?.id);
      if (index >= 0) section.presets[index] = cloneJson(preset);
      else section.presets.push(cloneJson(preset));
      return { presets: section.presets, palettes: section.palettes };
    }, { expectedRevision });
  }

  function removePreset(id, { expectedRevision = null } = {}) {
    return updateLibrary(section => {
      const next = section.presets.filter(entry => entry?.id !== id);
      if (next.length === section.presets.length) return undefined;
      return { presets: next, palettes: section.palettes };
    }, { expectedRevision });
  }

  return Object.freeze({
    read,
    plan,
    apply,
    applyGroup,
    readLibrary,
    libraryRevision,
    updateLibrary,
    upsertPreset,
    removePreset
  });
}

export { PREFERENCES_DEFAULT, LIBRARY_DEFAULT };
