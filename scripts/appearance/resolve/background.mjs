/**
 * Background domain resolver: base colour, texture, picture, frame and lighting.
 * Returns a complete, immutable JSON value with literal colours and resolved
 * asset descriptors. Live bindings substitute the effective colour only.
 */
import { BACKGROUND_DEFAULTS } from "../defaults.mjs";
import { cloneJson, deepFreeze } from "../schema.mjs";
import {
  assetStatus, collectAssetDependency, collectDefinitionDependency, deepMerge, findDefinition,
  resolveColor
} from "./shared.mjs";

function resolveEdge(edge, context, path, diagnostics, dependencies, active = true) {
  const copy = cloneJson(edge);
  copy.color = resolveColor(copy.color, context, `${path}/color`, diagnostics);
  collectDefinitionDependency(dependencies, "frame", copy.definitionId ?? "");
  if (active && copy.asset) {
    copy.asset = assetStatus(context.assets, copy.asset, diagnostics, `${path}/asset`);
    collectAssetDependency(dependencies, copy.asset);
  }
  return copy;
}

export function resolveBackground(values = {}, context) {
  const diagnostics = [];
  const dependencies = { definitions: [], assets: [], palettes: [] };
  const requestedIds = {};

  const definition = findDefinition(
    context.registry, "background", values.definitionId ?? BACKGROUND_DEFAULTS.definitionId,
    diagnostics, "/definitionId", requestedIds
  );
  let result = deepMerge(BACKGROUND_DEFAULTS, definition?.defaults ?? {}, diagnostics, "", requestedIds);
  delete result.definitionId;
  result = deepMerge(result, values, diagnostics, "", requestedIds);
  result.definitionId = definition
    ? (values.definitionId ?? BACKGROUND_DEFAULTS.definitionId)
    : "journalinator:background-stylized";
  collectDefinitionDependency(dependencies, "background", result.definitionId);

  // Live binding replaces only the effective base colour; the stored manual choice remains.
  let liveColor = null;
  if (result.live) {
    const palette = context.livePalettes?.[result.live.source] ?? null;
    const hex = palette?.roles?.canvas;
    if (hex) liveColor = hex;
    else diagnostics.push({
      code: "live-fallback", path: "/live",
      message: `no live ${result.live.source} palette available`
    });
  }
  result.color = liveColor ?? resolveColor(result.color, context, "/color", diagnostics);

  // Texture definition expands into the resolved layer.
  const textureId = result.texture?.definitionId ?? null;
  if (result.texture?.enabled) {
    const textureDefinition = findDefinition(
      context.registry, "texture", textureId, diagnostics, "/texture/definitionId", requestedIds
    );
    if (textureDefinition) {
      result.texture = deepMerge(textureDefinition.defaults, result.texture, diagnostics, "/texture", requestedIds);
      result.texture.definitionId = textureId;
      result.texture.asset = assetStatus(context.assets, result.texture.asset, diagnostics, "/texture/asset");
      collectDefinitionDependency(dependencies, "texture", textureId);
      if (result.texture.asset) collectAssetDependency(dependencies, result.texture.asset);
    } else {
      result.texture = {
        ...result.texture,
        enabled: false,
        asset: null
      };
    }
  } else {
    result.texture = { ...result.texture, asset: null };
  }

  if (result.picture?.enabled && result.picture?.asset) {
    result.picture.asset = assetStatus(context.assets, result.picture.asset, diagnostics, "/picture/asset");
    collectAssetDependency(dependencies, result.picture.asset);
  }
  if (result.picture?.tint) {
    result.picture.tint = resolveColor(result.picture.tint, context, "/picture/tint", diagnostics);
  }

  // Frame is retired; only stored legacy values reach this branch. New backgrounds omit it
  // entirely, so the resolver must not invent edges/corners for every canvas.
  if (result.frame) {
    const frameId = result.frame.definitionId ?? null;
    if (result.frame.enabled && frameId) {
      const frameDefinition = findDefinition(
        context.registry, "frame", frameId, diagnostics, "/frame/definitionId", requestedIds
      );
      if (frameDefinition) {
        result.frame = deepMerge(frameDefinition.defaults, result.frame, diagnostics, "/frame", requestedIds);
        result.frame.definitionId = frameId;
        collectDefinitionDependency(dependencies, "frame", frameId);
      }
    }
    result.frame.definitionId = frameId;
    result.frame.cornerOwner = result.frame.cornerOwner === "vertical" ? "vertical" : "horizontal";
    result.frame.edges ??= {};
    for (const side of ["top", "right", "bottom", "left"]) {
      result.frame.edges[side] = resolveEdge(
        result.frame.edges[side] ?? { type: "empty", thickness: 0, color: null, asset: null, fit: "stretch" },
        context, `/frame/edges/${side}`, diagnostics, dependencies, result.frame.enabled
      );
    }
    result.frame.corners ??= {};
    for (const corner of ["tl", "tr", "bl", "br"]) {
      const asset = result.frame.corners[corner];
      if (result.frame.enabled && asset) {
        result.frame.corners[corner] = assetStatus(context.assets, asset, diagnostics, `/frame/corners/${corner}`);
        collectAssetDependency(dependencies, result.frame.corners[corner]);
      }
    }
  }

  result.lighting.vignette.color = resolveColor(
    result.lighting.vignette.color, context, "/lighting/vignette/color", diagnostics
  );

  return {
    value: deepFreeze(cloneJson(result)),
    diagnostics,
    dependencies,
    requestedIds
  };
}
