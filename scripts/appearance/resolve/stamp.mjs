/**
 * Canonical note stamp resolver. A disabled/missing stamp resolves to null while
 * its stored id survives in `requestedIds`; it never rewrites settings.
 */
import { STAMP_DEFAULTS } from "../defaults.mjs";
import { cloneJson, deepFreeze } from "../schema.mjs";
import {
  assetStatus, collectAssetDependency, collectDefinitionDependency, deepMerge, findDefinition,
  resolveColor
} from "./shared.mjs";

export function resolveStamp(values = {}, context = {}) {
  const diagnostics = [];
  const dependencies = { definitions: [], assets: [], palettes: [] };
  const requestedIds = {};
  if (values.enabled === false) {
    return { value: null, diagnostics, dependencies, requestedIds };
  }
  if (values.enabled !== true && !values.definitionId) {
    // The default disabled stamp is not an enabled stamp missing a definition.
    return { value: null, diagnostics, dependencies, requestedIds };
  }
  const definitionId = values.definitionId ?? null;
  if (!definitionId) {
    diagnostics.push({
      code: "missing-definition", path: "/definitionId", message: "stamp enabled without a definition"
    });
    return { value: null, diagnostics, dependencies, requestedIds };
  }
  const definition = findDefinition(
    context.registry, "stamp", definitionId,
    diagnostics, "/definitionId", requestedIds
  );
  if (!definition) return { value: null, diagnostics, dependencies, requestedIds };

  let stamp = deepMerge(STAMP_DEFAULTS, definition.defaults, diagnostics, "", requestedIds);
  stamp = deepMerge(stamp, values, diagnostics, "", requestedIds);
  stamp.definitionId = definitionId;
  stamp.enabled = true;
  stamp.ink = resolveColor(stamp.ink, context, "/ink", diagnostics);
  stamp.asset = assetStatus(context.assets, stamp.asset, diagnostics, "/asset");
  collectDefinitionDependency(dependencies, "stamp", definitionId);
  if (stamp.asset) collectAssetDependency(dependencies, stamp.asset);
  return {
    value: deepFreeze(cloneJson(stamp)),
    diagnostics,
    dependencies,
    requestedIds
  };
}
