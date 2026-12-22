/**
 * Public `game.journalinator.appearance` facade.
 *
 * The facade owns no Foundry globals. Runtime supplies adapters, services and
 * context getters. Every target read/resolve is permission-filtered by its
 * adapter; rendering is detached.
 */
import { applyPatchToValues, cloneJson, deepFreeze, stableStringify, validatePatch, validateTarget } from "./schema.mjs";
import { resolveAppearance } from "./resolve.mjs";
import { resolveTokens, bindRoot } from "./interface.mjs";
import { renderBackground } from "./render/background.mjs";
import { renderNote } from "./render/note.mjs";
import { renderLink } from "./render/link.mjs";
import { renderPin } from "./render/pin.mjs";
import { renderStamp } from "./render/stamp.mjs";
import { rootsForTarget } from "./storage.mjs";

const LRU_MAX = 128;

/** Strip non-JSON context members (callbacks) before building a cache lookup key. */
function cacheable(value, seen = new WeakSet()) {
  if (value === null || typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "function" || typeof value === "undefined" || typeof value === "symbol") {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map(child => cacheable(child, seen)).filter(child => child !== undefined);
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[cycle]";
    seen.add(value);
    const output = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      const next = cacheable(child, seen);
      if (next !== undefined) output[key] = next;
    }
    seen.delete(value);
    return output;
  }
  return undefined;
}

function lru() {
  const entries = new Map();
  return {
    get(key) {
      if (!entries.has(key)) return null;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key, value) {
      if (entries.has(key)) entries.delete(key);
      entries.set(key, value);
      while (entries.size > LRU_MAX) entries.delete(entries.keys().next().value);
      return value;
    },
    clear() { entries.clear(); },
    get size() { return entries.size; }
  };
}

function assetReferences(value, output = []) {
  if (!value || typeof value !== "object") return output;
  if (typeof value.src === "string" && Object.keys(value).length <= 4) output.push({ src: value.src });
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") assetReferences(child, output);
  }
  return output;
}

/** Asset refs inside enabled features only; a disabled picture/frame/image must not preload. */
function enabledAssetReferences(value, output = [], active = true) {
  if (!value || typeof value !== "object") return output;
  const enabled = Object.hasOwn(value, "enabled") ? value.enabled !== false : active;
  if (active && typeof value.src === "string" && Object.keys(value).length <= 4) {
    output.push({ src: value.src });
  }
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") enabledAssetReferences(child, output, enabled);
  }
  return output;
}

function uniqueAssets(list) {
  const seen = new Set();
  return list.filter(ref => {
    if (!ref?.src || seen.has(ref.src)) return false;
    seen.add(ref.src);
    return true;
  });
}

/**
 * @param {{
 *   registry:Object, assets:Object, palettesService:Object, presetsService:Object,
 *   events:Object, adapters:{shared:Object,private:Object,preferences:Object,sharedInterface?:Object},
 *   getContext?:Function, getContextKey?:Function, currentUserId?:Function,
 *   isReady?:Function, randomID?:Function
 * }} deps
 */
export function createAppearanceApi(deps) {
  const {
    registry, assets, palettesService, presetsService, events,
    adapters = {}, getContext, getContextKey, currentUserId = () => null,
    isReady = () => true, randomID = () => `${Date.now()}`
  } = deps;
  const cache = lru();
  // Any appearance/definition/palette/asset publication invalidates resolved results. This
  // covers dependencies that are not purely JSON (for example player-colour callbacks).
  try {
    events?.subscribe?.({}, () => cache.clear());
  } catch {
    // An event service without subscribe is allowed for pure tests.
  }

  function adapterFor(target) {
    if (target?.kind === "viewer") return adapters.preferences ?? null;
    if (target?.kind === "private-background" || (target?.board === "private")) {
      return adapters.private ?? null;
    }
    if (target?.kind === "shared-interface") return adapters.sharedInterface ?? null;
    return adapters.shared ?? null;
  }

  function checkedTarget(rawTarget) {
    const result = validateTarget(rawTarget, { currentUserId: currentUserId() });
    if (!result.ok) return result;
    return { ok: true, target: result.value };
  }

  function unavailableRead(error) {
    return {
      stored: null,
      effectiveInput: {},
      revision: 0,
      diagnostics: [{ code: "invalid-input", message: error?.message ?? "appearance is unavailable" }]
    };
  }

  function read(rawTarget) {
    const checked = checkedTarget(rawTarget);
    if (!checked.ok) return unavailableRead(checked.error);
    const adapter = adapterFor(checked.target);
    if (!adapter || typeof adapter.read !== "function") return unavailableRead({ message: "appearance target is unavailable" });
    return adapter.read(checked.target);
  }

  function plan(request) {
    const checked = checkedTarget(request?.target);
    if (!checked.ok) return { ok: false, target: request?.target, error: checked.error };
    const adapter = adapterFor(checked.target);
    if (!adapter || typeof adapter.plan !== "function") {
      return { ok: false, target: checked.target, error: { code: "unavailable", message: "appearance target is unavailable" } };
    }
    return adapter === adapters.preferences
      ? adapter.plan({ ...request, target: checked.target })
      : adapter.plan(checked.target, request ?? {});
  }

  function apply(request) {
    const checked = checkedTarget(request?.target);
    if (!checked.ok) {
      return Promise.resolve({ ok: false, changed: false, diagnostics: [], error: checked.error });
    }
    const adapter = adapterFor(checked.target);
    if (!adapter || typeof adapter.apply !== "function") {
      return Promise.resolve({
        ok: false, changed: false, diagnostics: [],
        error: { code: "unavailable", message: "appearance target is unavailable" }
      });
    }
    const write = adapter === adapters.preferences
      ? adapter.apply({ ...request, target: checked.target })
      : adapter.apply(checked.target, request ?? {});
    return Promise.resolve(write).then(result => {
      if (result?.ok && result.changed) events.emit("change", [checked.target]);
      return result;
    });
  }

  function unavailable(error) {
    console.warn("Journalinator: appearance resolution failed", error);
    return deepFreeze({
      domain: null,
      value: null,
      diagnostics: [{ code: "invalid-input", message: "appearance is unavailable" }],
      dependencies: { definitions: [], assets: [], palettes: [], players: [] },
      requestedIds: {},
      key: "invalid"
    });
  }

  function resolve({ target: rawTarget, context = {}, draft = null } = {}) {
    const checked = checkedTarget(rawTarget);
    if (!checked.ok) {
      return deepFreeze({
        domain: null, value: null, diagnostics: [checked.error], dependencies: {},
        requestedIds: {}, key: "invalid"
      });
    }
    const target = checked.target;
    try {
      const snapshot = read(target) ?? {};
      const privateTarget = target.board === "private" || target.kind === "private-background";
      const privateDenied = new Set(["invalid-input", "missing-target", "forbidden"]);
      if (privateTarget
          && snapshot.diagnostics?.some(entry => privateDenied.has(entry.code))
          && !Object.keys(snapshot.effectiveInput ?? {}).length) {
        return deepFreeze({
          domain: null,
          value: null,
          diagnostics: snapshot.diagnostics ?? [],
          dependencies: { definitions: [], assets: [], palettes: [], players: [] },
          requestedIds: {},
          key: "unavailable"
        });
      }
      // A missing or invisible shared target has no appearance to resolve. Returning a
      // plausible default look for it would hide deletion/permission from every caller.
      const sharedDenied = new Set(["missing-target", "forbidden"]);
      if (!privateTarget && snapshot.diagnostics?.some(entry => sharedDenied.has(entry.code))) {
        return deepFreeze({
          domain: null,
          value: null,
          diagnostics: snapshot.diagnostics,
          dependencies: { definitions: [], assets: [], palettes: [], players: [] },
          requestedIds: {},
          key: "unavailable"
        });
      }
      let effective = cloneJson(snapshot.effectiveInput ?? {});
      if (draft) {
        const patch = validatePatch(draft, { allowedRoots: rootsForTarget(target) });
        if (patch.ok) effective = applyPatchToValues(effective, patch.value);
      }
      const revisions = {
        revision: snapshot.revision ?? 0,
        registry: registry?.revision ?? 0,
        palettes: (typeof palettesService?.revisionFor === "function"
          ? palettesService.revisionFor("") : palettesService?.revision) ?? 0,
        assets: assets?.revision ?? 0
      };
      const makeLookup = value => {
        try {
          return `appearance|${stableStringify(cacheable(value))}`;
        } catch {
          // Cache-key serialization is best effort; resolution still works uncached.
          return null;
        }
      };
      let lookup = null;
      if (!snapshot.diagnostics?.length && typeof getContextKey === "function") {
        let runtimeContextKey = null;
        try {
          runtimeContextKey = getContextKey(target);
        } catch {
          runtimeContextKey = null;
        }
        if (typeof runtimeContextKey === "string") {
          lookup = makeLookup({
            contextKey: runtimeContextKey,
            target,
            effective,
            context,
            ...revisions
          });
          if (lookup) {
            const cached = cache.get(lookup);
            if (cached) return cached;
          }
        }
      }
      const baseContext = typeof getContext === "function" ? getContext(target) : {};
      const mergedContext = { ...baseContext, ...context };
      if (!snapshot.diagnostics?.length && !lookup) {
        lookup = makeLookup({
          target,
          effective,
          context: mergedContext,
          ...revisions
        });
        if (lookup) {
          const cached = cache.get(lookup);
          if (cached) return cached;
        }
      }
      const result = resolveAppearance({
        target,
        settings: { effectiveInput: effective },
        registry,
        palettes: palettesService,
        assets,
        context: mergedContext
      });
      if (snapshot.diagnostics?.length) {
        // Do not cache a diagnostic-augmented copy under the clean result key.
        return deepFreeze({ ...result, diagnostics: [...snapshot.diagnostics, ...result.diagnostics] });
      }
      cache.set(lookup ?? result.key, result);
      return result;
    } catch (error) {
      return unavailable(error);
    }
  }

  function subscribe(options, listener) {
    const target = options?.target ?? null;
    if (target) {
      const checked = checkedTarget(target);
      if (!checked.ok) {
        return () => {};
      }
      return events.subscribe({ target: checked.target }, listener);
    }
    return events.subscribe({}, listener);
  }

  function directAssetRefs(target) {
    const refs = [];
    try {
      // Resolve first: only the resolver knows whether a stored asset belongs to an enabled
      // feature. Raw input can contain an asset whose feature defaults to disabled.
      const resolved = resolve({ target });
      for (const entry of resolved?.dependencies?.assets ?? []) {
        if (entry?.src) refs.push({ src: entry.src });
      }
      enabledAssetReferences(resolved?.value ?? {}, refs);
    } catch {
      // Unavailable targets have no assets to preload.
    }
    return uniqueAssets(refs);
  }

  async function loadDirectAssets(target, { force = false } = {}) {
    const refs = directAssetRefs(target);
    if (!refs.length) return { ok: true, diagnostics: [] };
    const loader = force ? assets?.refresh : assets?.preload;
    if (typeof loader !== "function") return { ok: true, diagnostics: [] };
    if (force) {
      // Explicit refresh forces new attempts; callers may await completion, but
      // resolution itself never starts or waits for I/O.
      const results = await Promise.all(refs.map(ref => assets.refresh(ref)));
      return {
        ok: true,
        diagnostics: results.filter(entry => entry?.status === "failed").map(entry => ({
          code: "missing-asset", path: "asset", message: "asset failed to load", id: entry.src
        }))
      };
    }
    const results = await loader.call(assets, refs);
    return {
      ok: true,
      diagnostics: (results ?? []).filter(entry => entry?.status === "failed").map(entry => ({
        code: "missing-asset", path: "asset", message: "asset failed to load", id: entry.src
      }))
    };
  }

  const definitions = Object.freeze({
    register(definition) {
      const registered = registry.register(definition);
      const refs = uniqueAssets(assetReferences(registered.defaults));
      if (refs.length && typeof assets?.preload === "function") void assets.preload(refs);
      events.emit("definition", []);
      return registered;
    },
    unregister(kind, id) {
      const removed = registry.unregister(kind, id);
      if (removed) events.emit("definition", []);
      return removed;
    },
    get(kind, id) { return registry.get(kind, id); },
    get revision() { return registry.revision; },
    list(options = {}) { return registry.list(options); },
    async refreshAssets(kind, id) {
      const definition = registry.get(kind, id);
      if (!definition) return { ok: false, diagnostics: [{ code: "missing-definition", message: `missing ${kind} ${id}`, id }] };
      const refs = uniqueAssets(assetReferences(definition.defaults));
      if (!refs.length || typeof assets?.refresh !== "function") return { ok: true, diagnostics: [] };
      const results = await Promise.all(refs.map(ref => assets.refresh(ref)));
      events.emit("asset", []);
      return {
        ok: true,
        diagnostics: results.filter(entry => entry?.status === "failed").map(entry => ({
          code: "missing-asset", message: "asset failed to load", id: entry.src
        }))
      };
    }
  });

  async function applyWithAssets(request) {
    const result = await apply(request);
    if (result?.ok && result.changed) {
      const checked = checkedTarget(request?.target);
      if (checked.ok) void loadDirectAssets(checked.target);
    }
    return result;
  }

  const settings = Object.freeze({
    read,
    plan,
    apply: applyWithAssets,
    refreshAssets(target) {
      const checked = checkedTarget(target);
      if (!checked.ok) {
        return Promise.resolve({ ok: false, diagnostics: [checked.error] });
      }
      return loadDirectAssets(checked.target, { force: true });
    }
  });

  const presets = presetsService ?? Object.freeze({
    register: () => Promise.reject(new Error("preset service is unavailable")),
    get: () => null,
    list: () => [],
    remove: () => Promise.resolve({ ok: false }),
    plan: () => ({ ok: false, error: { code: "unavailable", message: "preset service is unavailable" } }),
    apply: () => Promise.resolve({ ok: false, error: { code: "unavailable", message: "preset service is unavailable" } })
  });

  const palettes = palettesService ?? Object.freeze({
    save: () => Promise.resolve({ ok: false }),
    get: () => null,
    list: () => [],
    remove: () => Promise.resolve({ ok: false }),
    status: () => ({
      viewer: { status: "retired", hasPalette: false },
      world: { status: "retired", hasPalette: false }
    })
  });

  const renderers = Object.freeze({
    renderNote(input) {
      return renderNote({
        ...input,
        appearance: input?.appearance ?? resolve({ target: input?.target }).value?.note ?? null,
        registry,
        registryRevision: registry.revision
      });
    },
    renderLink(input) { return renderLink(input); },
    renderPin(input) { return renderPin(input); },
    renderStamp(input) { return renderStamp(input); },
    renderBackground(input) { return renderBackground(input); }
  });

  return Object.freeze({
    apiVersion: 1,
    definitions,
    settings,
    presets,
    palettes,
    resolve,
    subscribe,
    renderers,
    interface: Object.freeze({ resolveTokens, bindRoot })
  });
}
