/**
 * Shared resolver helpers. Pure: no Foundry, DOM, network or persistence.
 */
import { cloneJson, deepFreeze, stableStringify } from "../schema.mjs";
import { resolveColorValue } from "../color.mjs";

export function settingsValues(settings) {
  if (!settings || typeof settings !== "object") return {};
  return settings.effectiveInput ?? settings.values ?? settings;
}

export function mergeDefinitionDefaults(base, definition, diagnostics, path, requestedIds) {
  if (!definition) return cloneJson(base);
  const defaults = cloneJson(definition.defaults ?? {});
  delete defaults.definitionId;
  return deepMerge(base, defaults, diagnostics, path, requestedIds);
}

export function deepMerge(base, override, diagnostics = [], path = "", requestedIds = {}) {
  const result = cloneJson(base ?? {});
  if (!override || typeof override !== "object" || Array.isArray(override)) return result;
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    if (value && typeof value === "object" && !Array.isArray(value)
        && result[key] && typeof result[key] === "object" && !Array.isArray(result[key])) {
      result[key] = deepMerge(result[key], value, diagnostics, `${path}/${key}`, requestedIds);
    } else {
      result[key] = cloneJson(value);
    }
  }
  return result;
}

export function findDefinition(registry, kind, id, diagnostics, path, requestedIds) {
  if (!id) return null;
  const definition = registry?.get?.(kind, id) ?? null;
  if (!definition) {
    diagnostics.push({
      code: "missing-definition", path, message: `missing ${kind} definition ${id}`, id
    });
    requestedIds[path] = id;
    return null;
  }
  return definition;
}

export function assetStatus(assets, ref, diagnostics = null, path = "/asset") {
  if (!ref?.src) return null;
  const entry = typeof assets?.get === "function" ? assets.get(ref.src) : assets?.[ref.src];
  const status = entry?.status ?? "unknown";
  if (status === "failed" && Array.isArray(diagnostics)) {
    diagnostics.push({
      code: "missing-asset", path, message: `asset failed to load: ${ref.src}`, id: ref.src
    });
  }
  return {
    src: ref.src,
    status,
    width: Number.isFinite(entry?.width) ? entry.width : null,
    height: Number.isFinite(entry?.height) ? entry.height : null
  };
}

export function resolveColor(value, context, path, diagnostics) {
  return resolveColorValue(value, {
    registry: context.registry,
    paletteLookup: context.paletteLookup,
    path,
    diagnostics
  });
}

export function collectDefinitionDependency(dependencies, kind, id) {
  if (!id) return;
  dependencies.definitions.push({ kind, id });
}

export function collectAssetDependency(dependencies, ref) {
  if (ref?.src) dependencies.assets.push({ src: ref.src });
}

export function collectPaletteDependency(dependencies, paletteId) {
  if (paletteId) dependencies.palettes.push(paletteId);
}

export function buildKey({ target, values, context, dependencies, registry, palettes, assets }) {
  const definitions = [...dependencies.definitions]
    .map(entry => ({
      kind: entry.kind,
      id: entry.id,
      revision: registry?.revisionFor?.(entry.kind, entry.id) ?? 0
    }))
    .sort((a, b) => (`${a.kind}:${a.id}` < `${b.kind}:${b.id}` ? -1 : 1));
  const assetsBySrc = new Map();
  for (const entry of dependencies.assets) {
    if (!entry?.src) continue;
    const status = assets?.getStatus?.({ src: entry.src }) ?? null;
    assetsBySrc.set(entry.src, status?.revision ?? 0);
  }
  const paletteRefs = [...new Set(dependencies.palettes)].sort().map(id => ({
    id,
    revision: palettes?.revisionFor?.(id) ?? palettes?.revision ?? 0
  }));
  const swatchRefs = [...new Set(dependencies.swatches ?? [])].sort().map(id => ({
    id,
    revision: registry?.revisionFor?.("swatch", id) ?? 0
  }));
  const players = [...(dependencies.players ?? [])]
    .map(entry => ({ id: entry.id ?? null, color: entry.color ?? null }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return stableStringify({
    target,
    values,
    context: {
      legacyThemeId: context.legacyThemeId ?? null,
      legacySelectedLayout: context.legacySelectedLayout ?? null,
      noteSeed: context.noteSeed ?? null,
      viewport: context.viewport ?? null,
      live: context.livePalettes ?? null,
      sharedBackground: context.sharedBackground ?? null,
      sharedInterface: context.sharedInterfaceKey ?? null,
      sharedInterfaceRevision: context.sharedInterfaceRevision ?? null,
      // Runtime supplies a stable signature for the snapshot diagnostics; the
      // full diagnostic objects never enter the canonical key.
      sharedInterfaceDiagnostics: context.sharedInterfaceDiagnosticsKey ?? null
    },
    dependencies: {
      definitions,
      palettes: paletteRefs,
      swatches: swatchRefs,
      assets: [...assetsBySrc.entries()].sort().map(([src, revision]) => ({ src, revision })),
      players
    }
  });
}

export function immutable(result) {
  return deepFreeze(cloneJson(result));
}

export function baseContext({ registry, palettes, assets, context = {} }) {
  return {
    registry,
    palettes,
    assets,
    paletteLookup: typeof palettes?.get === "function" ? id => palettes.get(id) : () => null,
    ...context
  };
}
