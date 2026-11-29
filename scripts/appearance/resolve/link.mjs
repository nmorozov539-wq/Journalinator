/**
 * Link domain resolver. Materials are declarative layer recipes; thickness and
 * hang stay independent settings. Missing materials fall back to linen while
 * preserving the requested id, thickness, colours and geometry.
 */
import { LINK_DEFAULTS } from "../defaults.mjs";
import { cloneJson, deepFreeze } from "../schema.mjs";
import {
  collectDefinitionDependency, deepMerge, findDefinition, resolveColor
} from "./shared.mjs";

const LINEN_FALLBACK = Object.freeze({
  base: 3.4,
  layers: Object.freeze([
    { role: "shadow", widthFactor: 4.3, opacity: 0.5, dx: 0.7, dy: 1.5, dash: null, dashOffset: 0, color: "shadow" },
    { role: "dark", widthFactor: 3.4, opacity: 1, dx: 0, dy: 0, dash: null, dashOffset: 0, color: "primary" },
    { role: "core", widthFactor: 2.55, opacity: 1, dx: 0, dy: 0, dash: null, dashOffset: 0, color: "primary" },
    { role: "highlight", widthFactor: 1, opacity: 0.74, dx: 0, dy: -0.65, dash: null, dashOffset: 0, color: "highlight" },
    { role: "fine", widthFactor: 0.38, opacity: 0.7, dx: 0, dy: -0.9, dash: null, dashOffset: 0, color: "highlight" }
  ])
});

export function resolveLink(values = {}, context = {}) {
  const diagnostics = [];
  const dependencies = { definitions: [], assets: [], palettes: [] };
  const requestedIds = {};

  let result = deepMerge(LINK_DEFAULTS, {}, diagnostics);
  result = deepMerge(result, values, diagnostics, "", requestedIds);

  const requestedMaterialId = result.materialId ?? LINK_DEFAULTS.materialId;
  const definition = findDefinition(
    context.registry, "link-material", requestedMaterialId,
    diagnostics, "/materialId", requestedIds
  );
  let material;
  if (definition) {
    material = deepMerge(definition.defaults, {}, diagnostics);
    material.definitionId = requestedMaterialId;
    collectDefinitionDependency(dependencies, "link-material", requestedMaterialId);
  } else {
    material = { ...cloneJson(LINEN_FALLBACK), definitionId: "journalinator:link-linen" };
    collectDefinitionDependency(dependencies, "link-material", "journalinator:link-linen");
  }

  const value = {
    ...result,
    materialId: definition ? requestedMaterialId : "journalinator:link-linen",
    color: resolveColor(result.color, context, "/color", diagnostics),
    secondaryColor: resolveColor(result.secondaryColor, context, "/secondaryColor", diagnostics),
    material
  };
  return {
    value: deepFreeze(cloneJson(value)),
    diagnostics,
    dependencies,
    requestedIds
  };
}
