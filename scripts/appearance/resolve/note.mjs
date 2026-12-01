/**
 * Note domain resolver: renderer selection, material, effect recipes and the
 * canonical stamp slot. Content-dependent Auto detection belongs to the
 * detached renderer host, never this pure resolver.
 */
import { NOTE_DEFAULTS } from "../defaults.mjs";
import { cloneJson, deepFreeze } from "../schema.mjs";
import {
  assetStatus, collectAssetDependency, collectDefinitionDependency, deepMerge, findDefinition,
  resolveColor
} from "./shared.mjs";

const FALLBACK_SHADOW = Object.freeze({
  type: "shadow",
  layers: Object.freeze([
    { x: 2, y: 5, blur: 4, spread: 0, color: "#000000", opacity: 0.35 },
    { x: 7, y: 12, blur: 12, spread: 0, color: "#000000", opacity: 0.18 }
  ])
});

function resolveMaterial(values, context, diagnostics, dependencies, requestedIds) {
  const materialDefinitionId = values.definitionId;
  const materialDefinition = findDefinition(
    context.registry, "note-material", materialDefinitionId,
    diagnostics, "/material/definitionId", requestedIds
  );
  let material = deepMerge(NOTE_DEFAULTS.material, materialDefinition?.defaults ?? {},
    diagnostics, "/material", requestedIds);
  material = deepMerge(material, values, diagnostics, "/material", requestedIds);
  material.definitionId = materialDefinition ? materialDefinitionId : "journalinator:paper-amber";
  collectDefinitionDependency(dependencies, "note-material", material.definitionId);

  material.color = resolveColor(material.color, context, "/material/color", diagnostics);
  material.ink = resolveColor(material.ink, context, "/material/ink", diagnostics);

  const textureId = material.texture?.definitionId ?? null;
  if (material.texture?.enabled) {
    const textureDefinition = findDefinition(
      context.registry, "texture", textureId, diagnostics,
      "/material/texture/definitionId", requestedIds
    );
    if (textureDefinition) {
      material.texture = deepMerge(textureDefinition.defaults, material.texture, diagnostics,
        "/material/texture", requestedIds);
      material.texture.definitionId = textureId;
      material.texture.asset = assetStatus(context.assets, material.texture.asset, diagnostics, "/material/texture/asset");
      collectDefinitionDependency(dependencies, "texture", textureId);
      if (material.texture.asset) collectAssetDependency(dependencies, material.texture.asset);
    } else {
      material.texture = { ...material.texture, enabled: false, asset: null };
    }
  } else {
    material.texture = { ...material.texture, asset: null };
  }

  if (material.image?.enabled && material.image.asset) {
    material.image.asset = assetStatus(context.assets, material.image.asset, diagnostics, "/material/image/asset");
    collectAssetDependency(dependencies, material.image.asset);
  }
  return material;
}

function resolveEdgeEffect(values, context, diagnostics, dependencies, requestedIds) {
  const definitionId = values.definitionId;
  const definition = findDefinition(
    context.registry, "note-effect", definitionId,
    diagnostics, "/effects/edge/definitionId", requestedIds
  );
  let edge = definition && definition.defaults?.type === "edge"
    ? deepMerge(definition.defaults, values, diagnostics, "/effects/edge", requestedIds)
    : { ...values };
  edge.definitionId = definitionId;
  if (!["rectangle", "clipped", "torn"].includes(edge.shape)) edge.shape = "rectangle";
  if (!Number.isFinite(edge.amount)) edge.amount = edge.shape === "torn" ? 0.024 : 0;
  edge.amount = Math.max(0, Math.min(0.2, edge.amount));
  collectDefinitionDependency(dependencies, "note-effect", definitionId);
  return edge;
}

function resolveShadowEffect(values, context, diagnostics, dependencies, requestedIds) {
  const definitionId = values.definitionId;
  const definition = findDefinition(
    context.registry, "note-effect", definitionId,
    diagnostics, "/effects/shadow/definitionId", requestedIds
  );
  const shadow = definition?.defaults?.type === "shadow"
    ? deepMerge(FALLBACK_SHADOW, definition.defaults)
    : cloneJson(FALLBACK_SHADOW);
  collectDefinitionDependency(dependencies, "note-effect", definitionId);
  return { definitionId, layers: shadow.layers };
}

export function resolveNote(values = {}, context) {
  const diagnostics = [];
  const dependencies = { definitions: [], assets: [], palettes: [] };
  const requestedIds = {};

  let result = deepMerge(NOTE_DEFAULTS, {}, diagnostics);
  result = deepMerge(result, values, diagnostics, "", requestedIds);

  // Renderer selection is resolved here; content detection is the host's job.
  const requestedRendererId = result.rendererId ?? NOTE_DEFAULTS.rendererId;
  const rendererDefinition = context.registry?.get?.("note-renderer", requestedRendererId) ?? null;
  if (!rendererDefinition) {
    diagnostics.push({
      code: "missing-definition", path: "/rendererId",
      message: `missing note renderer ${requestedRendererId}`, id: requestedRendererId
    });
    requestedIds["/rendererId"] = requestedRendererId;
    result.rendererId = "journalinator:plain";
  }
  const rendererDefaults = rendererDefinition?.defaults?.sizing
    ? { sizing: cloneJson(rendererDefinition.defaults.sizing) }
    : { sizing: { widths: [220, 300, 380], minHeight: 120, padding: 20 } };
  collectDefinitionDependency(dependencies, "note-renderer", result.rendererId);

  const autoRenderers = [];
  for (const id of Array.isArray(result.autoRenderers) ? result.autoRenderers : []) {
    if (autoRenderers.includes(id)) continue;
    if (autoRenderers.length >= 32) break;
    autoRenderers.push(id);
    collectDefinitionDependency(dependencies, "note-renderer", id);
    if (!context.registry?.get?.("note-renderer", id)) {
      diagnostics.push({
        code: "missing-definition", path: "/autoRenderers",
        message: `missing Auto renderer ${id}`, id
      });
      requestedIds[`/autoRenderers/${autoRenderers.length - 1}`] = id;
    }
  }

  // Pass only the saved overrides (plus the selected definition id) into definition
  // expansion, so a definition's defaults are not shadowed by the base defaults.
  const savedMaterial = { ...(values.material ?? {}) };
  if (!savedMaterial.definitionId) savedMaterial.definitionId = NOTE_DEFAULTS.material.definitionId;
  result.material = resolveMaterial(savedMaterial, context, diagnostics, dependencies, requestedIds);

  const savedEdge = {
    definitionId: NOTE_DEFAULTS.effects.edge.definitionId,
    ...(values.effects?.edge ?? {})
  };
  result.effects.edge = resolveEdgeEffect(savedEdge, context, diagnostics, dependencies, requestedIds);

  const savedShadow = {
    definitionId: NOTE_DEFAULTS.effects.shadow.definitionId,
    ...(values.effects?.shadow ?? {})
  };
  result.effects.shadow = resolveShadowEffect(
    savedShadow, context, diagnostics, dependencies, requestedIds
  );

  const tilt = result.effects.tilt;
  tilt.enabled = tilt.enabled !== false;
  tilt.amplitude = Math.max(0, Math.min(15, Number.isFinite(tilt.amplitude) ? tilt.amplitude : 2));
  tilt.seed = Number.isInteger(tilt.seed) && tilt.seed > 0
    ? tilt.seed
    : (Number.isInteger(context.noteSeed) && context.noteSeed > 0 ? context.noteSeed : 0);

  const value = {
    rendererId: result.rendererId,
    autoRenderers,
    renderer: {
      definitionId: result.rendererId,
      sizing: rendererDefaults.sizing
    },
    material: result.material,
    effects: result.effects
  };
  return {
    value: deepFreeze(cloneJson(value)),
    diagnostics,
    dependencies,
    requestedIds,
    requestedRendererId
  };
}
