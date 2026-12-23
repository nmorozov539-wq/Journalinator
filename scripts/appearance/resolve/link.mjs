/**
 * Link domain resolver. Materials are declarative layer recipes; thickness and
 * hang stay independent settings. Missing materials fall back to linen while
 * preserving the requested id, thickness, colours and geometry.
 */
import { LINK_DEFAULTS } from "../defaults.mjs";
import { cloneJson, deepFreeze } from "../schema.mjs";
import { THREAD_MATERIAL_RECIPES } from "../../link-thread.mjs";
import { resolveAuthorColor } from "../../author-colors.mjs";
import {
  collectDefinitionDependency, deepMerge, findDefinition, resolveColor
} from "./shared.mjs";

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
    material = {
      ...cloneJson(THREAD_MATERIAL_RECIPES.linen),
      definitionId: "journalinator:link-linen"
    };
    collectDefinitionDependency(dependencies, "link-material", "journalinator:link-linen");
  }

  // Stored colours stay resolved for API/inspector data but never drive thread paint. The
  // author's current Foundry colour (muted) is the one canvas/render colour.
  const author = resolveAuthorColor({
    creatorId: context.creatorPlayerId ?? "",
    noteAuthorId: context.noteAuthorId ?? "",
    colorFor: context.playerColorFor,
    muted: true
  });
  dependencies.players = [{ id: author.authorId, color: author.color }];

  const value = {
    ...result,
    materialId: definition ? requestedMaterialId : "journalinator:link-linen",
    color: resolveColor(result.color, context, "/color", diagnostics),
    secondaryColor: resolveColor(result.secondaryColor, context, "/secondaryColor", diagnostics),
    authorId: author.authorId,
    authorColor: author.authorColor,
    threadColor: author.color,
    material
  };
  return {
    value: deepFreeze(cloneJson(value)),
    diagnostics,
    dependencies,
    requestedIds
  };
}
