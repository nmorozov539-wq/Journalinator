/**
 * Pure appearance resolver dispatch.
 *
 * Resolution order is fixed: built-in defaults → selected definition defaults →
 * saved overrides → binding substitution → derived values. Fallback values are
 * never persisted and requested IDs are reported separately.
 */
import { VIEWER_DEFAULTS } from "./defaults.mjs";
import { cloneJson, deepFreeze } from "./schema.mjs";
import { buildKey, baseContext, settingsValues, deepMerge } from "./resolve/shared.mjs";
import { resolveBackground } from "./resolve/background.mjs";
import { resolveInterface } from "./resolve/interface.mjs";
import { resolveNote } from "./resolve/note.mjs";
import { resolveStamp } from "./resolve/stamp.mjs";
import { resolveLink } from "./resolve/link.mjs";
import { resolvePin } from "./resolve/pin.mjs";

function combine(parts, prefixFor) {
  const diagnostics = [];
  const requestedIds = {};
  const dependencies = { definitions: [], assets: [], palettes: [], players: [] };
  const prefixOf = key => (typeof prefixFor === "function" ? prefixFor(key) : `${prefixFor ?? ""}${key}`);
  for (const [key, part] of Object.entries(parts)) {
    if (!part) continue;
    const prefix = prefixOf(key);
    for (const diagnostic of part.diagnostics ?? []) {
      diagnostics.push({ ...diagnostic, path: diagnostic.path ? `${prefix}${diagnostic.path}` : undefined });
    }
    for (const [path, id] of Object.entries(part.requestedIds ?? {})) {
      requestedIds[`${prefix}${path}`] = id;
    }
    for (const definition of part.dependencies?.definitions ?? []) dependencies.definitions.push(definition);
    for (const asset of part.dependencies?.assets ?? []) dependencies.assets.push(asset);
    for (const palette of part.dependencies?.palettes ?? []) dependencies.palettes.push(palette);
    for (const player of part.dependencies?.players ?? []) dependencies.players.push(player);
  }
  return { diagnostics, requestedIds, dependencies };
}

function viewerBackground(values, context, mode) {
  if (mode === "personal") {
    return resolveBackground(values.personalBackground ?? {}, context);
  }
  const shared = context.sharedBackground ?? {};
  return resolveBackground(shared, context);
}

/**
 * Builds the interface part while following the GM. A published snapshot value is
 * used verbatim (it was already resolved by the publisher); otherwise the built-in
 * interface defaults render with a live-fallback diagnostic. Snapshot diagnostics
 * are carried unmodified because their paths are already viewer-qualified.
 */
function sharedInterfacePart(context) {
  const diagnostics = Array.isArray(context.sharedInterfaceDiagnostics)
    ? cloneJson(context.sharedInterfaceDiagnostics)
    : [];
  const snapshot = context.sharedInterface;
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    const definitionId = typeof snapshot.definitionId === "string" ? snapshot.definitionId : null;
    return {
      value: snapshot,
      diagnostics: [],
      dependencies: {
        definitions: definitionId ? [{ kind: "interface", id: definitionId }] : [],
        assets: [],
        palettes: []
      },
      requestedIds: {},
      extraDiagnostics: diagnostics
    };
  }
  const fallback = resolveInterface({}, context);
  return {
    ...fallback,
    extraDiagnostics: [
      ...diagnostics,
      { code: "live-fallback", path: "/interface", message: "no shared interface snapshot; using fallback" }
    ]
  };
}

/**
 * @param {{
 *   target: Object,
 *   settings?: Object,
 *   registry: Object,
 *   palettes?: Object,
 *   assets?: Object,
 *   context?: Object
 * }} input
 */
export function resolveAppearance({ target, settings, registry, palettes, assets, context = {} }) {
  const values = cloneJson(settingsValues(settings));
  const ctx = baseContext({ registry, palettes, assets, context });
  let domain;
  let value;
  let parts;
  let prefix = "";
  let relevantValues = values;

  switch (target.kind) {
    case "viewer": {
      const viewer = deepMerge(VIEWER_DEFAULTS, values);
      const followGM = viewer.followGM;
      let background;
      let interfaceResult;
      if (followGM === true) {
        background = resolveBackground(ctx.sharedBackground ?? {}, ctx);
        interfaceResult = sharedInterfacePart(ctx);
      } else if (followGM === false) {
        background = resolveBackground(values.personalBackground ?? {}, ctx);
        interfaceResult = resolveInterface(values.interface ?? {}, ctx);
      } else {
        background = viewerBackground(values, ctx, viewer.backgroundMode);
        interfaceResult = resolveInterface(values.interface ?? {}, ctx);
      }
      const note = resolveNote(values.placement?.note ?? {}, ctx);
      const stamp = resolveStamp(values.placement?.stamp ?? {}, ctx);
      const link = resolveLink(values.placement?.link ?? {}, { ...ctx, creatorPlayerId: target.userId });
      const pin = resolvePin(values.placement?.pin ?? {}, { ...ctx, creatorPlayerId: target.userId });
      parts = {
        background,
        interface: interfaceResult,
        note,
        stamp,
        link,
        pin
      };
      prefix = "";
      relevantValues = viewer;
      domain = "viewer";
      value = {
        background: background.value,
        interface: interfaceResult.value,
        placement: {
          note: note.value,
          link: link.value,
          pin: pin.value,
          stamp: stamp.value
        }
      };
      // Paths above are already category-qualified for a viewer aggregate.
      const combined = combine({
        background: parts.background,
        interface: parts.interface,
        note: parts.note,
        stamp: parts.stamp,
        link: parts.link,
        pin: parts.pin
      }, key => ({
        background: "/background",
        interface: "/interface",
        note: "/placement/note",
        stamp: "/placement/stamp",
        link: "/placement/link",
        pin: "/placement/pin"
      })[key] ?? `/${key}`);
      return finish({
        target, domain, value, parts, relevantValues, ctx, ...combined,
        diagnostics: [...combined.diagnostics, ...(parts.interface.extraDiagnostics ?? [])]
      });
    }
    case "shared-background":
    case "private-background": {
      const background = resolveBackground(values.background ?? values, ctx);
      parts = { background };
      domain = "backgrounds";
      value = background.value;
      const combined = combine({ background }, key => `/${key}`);
      return finish({ target, domain, value, parts, relevantValues, ctx, ...combined });
    }
    case "shared-interface": {
      const interfaceResult = resolveInterface(values.interface ?? values, ctx);
      parts = { interface: interfaceResult };
      domain = "interface";
      value = interfaceResult.value;
      const combined = combine({ interface: interfaceResult }, key => `/${key}`);
      return finish({ target, domain, value, parts, relevantValues, ctx, ...combined });
    }
    case "note": {
      const note = resolveNote(values.note ?? {}, ctx);
      const stamp = resolveStamp(values.stamp ?? {}, ctx);
      parts = { note, stamp };
      domain = "notes";
      value = { note: note.value, stamp: stamp.value };
      const combined = combine(parts, key => (key === "note" ? "/note" : key === "stamp" ? "/note/stamp" : `/${key}`));
      return finish({ target, domain, value, parts, relevantValues, ctx, ...combined });
    }
    case "note-link":
    case "pin-link": {
      const link = resolveLink(values.link ?? values, ctx);
      parts = { link };
      domain = "links";
      value = link.value;
      const combined = combine({ link }, key => `/${key}`);
      return finish({ target, domain, value, parts, relevantValues, ctx, ...combined });
    }
    case "anchor-pin":
    case "board-pin": {
      const pin = resolvePin(values.pin ?? values, ctx);
      parts = { pin };
      domain = "pins";
      value = pin.value;
      const combined = combine({ pin }, key => `/${key}`);
      return finish({ target, domain, value, parts, relevantValues, ctx, ...combined });
    }
    default:
      throw new Error(`Journalinator: unsupported appearance target ${target.kind}`);
  }
}

function colorRefs(value, palettes = [], swatches = []) {
  if (!value || typeof value !== "object") return;
  if (value.type === "palette" && typeof value.paletteId === "string") palettes.push(value.paletteId);
  if (value.type === "swatch" && typeof value.id === "string") swatches.push(value.id);
  for (const child of Object.values(value)) colorRefs(child, palettes, swatches);
}

function finish({ target, domain, value, parts, relevantValues, ctx, diagnostics, requestedIds, dependencies }) {
  const palettes = [];
  const swatches = [];
  colorRefs(relevantValues, palettes, swatches);
  if (target.kind === "viewer") {
    colorRefs(ctx.sharedBackground ?? {}, palettes, swatches);
    colorRefs(ctx.sharedInterface ?? {}, palettes, swatches);
  }
  for (const ref of dependencies.definitions ?? []) {
    const definition = ctx.registry?.get?.(ref.kind, ref.id);
    if (definition) colorRefs(definition.defaults, palettes, swatches);
  }
  dependencies.swatches = [...new Set([...(dependencies.swatches ?? []), ...swatches])];
  for (const id of palettes) {
    if (!dependencies.palettes.includes(id)) dependencies.palettes.push(id);
  }
  const key = buildKey({
    target,
    values: relevantValues,
    context: ctx,
    dependencies,
    registry: ctx.registry,
    palettes: ctx.palettes,
    assets: ctx.assets
  });
  return deepFreeze(cloneJson({
    domain,
    value,
    diagnostics,
    dependencies,
    requestedIds,
    key
  }));
}
