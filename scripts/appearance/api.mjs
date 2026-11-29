/**
 * Public `game.journalinator.appearance` facade.
 *
 * The facade owns no Foundry globals. Runtime supplies adapters, services and
 * context getters. Every target read/resolve is permission-filtered by its
 * adapter; rendering is detached.
 */
import { applyPatchToValues, cloneJson, deepFreeze, validatePatch, validateTarget } from "./schema.mjs";
import { resolveAppearance } from "./resolve.mjs";
import { resolveTokens, bindRoot } from "./interface.mjs";
import { renderBackground } from "./render/background.mjs";
import { renderNote } from "./render/note.mjs";
import { renderLink } from "./render/link.mjs";
import { renderPin } from "./render/pin.mjs";
import { renderStamp } from "./render/stamp.mjs";
import { rootsForTarget } from "./storage.mjs";

const LRU_MAX = 128;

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
 *   events:Object, adapters:{shared:Object,private:Object,preferences:Object},
 *   getContext?:Function, currentUserId?:Function, isReady?:Function,
 *   randomID?:Function
 * }} deps
 */
export function createAppearanceApi(deps) {
  const {
    registry, assets, palettesService, presetsService, events,
    adapters = {}, getContext, currentUserId = () => null,
    isReady = () => true, randomID = () => `${Date.now()}`
  } = deps;
  const cache = lru();

  function adapterFor(target) {
    if (target?.kind === "viewer") return adapters.preferences ?? null;
    if (target?.kind === "private-background" || (target?.board === "private")) {
      return adapters.private ?? null;
    }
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
      if (result?.ok && result.changed) events.emit("settings", [checked.target]);
      return result;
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
    const snapshot = read(target);
    let effective = cloneJson(snapshot.effectiveInput ?? {});
    if (draft) {
      const patch = validatePatch(draft, { allowedRoots: rootsForTarget(target) });
      if (patch.ok) effective = applyPatchToValues(effective, patch.value);
    }
    const baseContext = typeof getContext === "function" ? getContext(target) : {};
    const result = resolveAppearance({
      target,
      settings: { effectiveInput: effective },
      registry,
      palettes: palettesService,
      assets,
      context: { ...baseContext, ...context }
    });
    const cached = cache.get(result.key);
    if (cached && !snapshot.diagnostics?.length) return cached;
    if (snapshot.diagnostics?.length) {
      // Do not cache a diagnostic-augmented copy under the clean result key.
      return deepFreeze({ ...result, diagnostics: [...snapshot.diagnostics, ...result.diagnostics] });
    }
    cache.set(result.key, result);
    return result;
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

  async function refreshAssetsForValue(value) {
    const refs = uniqueAssets(assetReferences(value));
    if (!refs.length || typeof assets?.preload !== "function") return { ok: true, diagnostics: [] };
    const results = await assets.preload(refs);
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

  const settings = Object.freeze({
    read,
    plan,
    apply,
    async refreshAssets(target) {
      return refreshAssetsForValue(resolve({ target }));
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
    extract: () => Promise.resolve({ palette: null, diagnostics: [{ code: "unavailable", message: "palette service is unavailable" }] }),
    save: () => Promise.resolve({ ok: false }),
    get: () => null,
    list: () => [],
    remove: () => Promise.resolve({ ok: false }),
    refresh: () => Promise.resolve({ ok: false })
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
