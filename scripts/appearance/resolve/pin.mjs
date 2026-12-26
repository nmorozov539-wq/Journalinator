/**
 * Pin resolver. Appearance never rewrites anchor/pin coordinates or link
 * endpoints; a missing definition falls back to the standard enamel pin at the
 * exact same logical point.
 */
import { FALLBACK_PIN_RECIPE, PIN_DEFAULTS } from "../defaults.mjs";
import { cloneJson, deepFreeze, normalizeHex } from "../schema.mjs";
import {
  assetStatus, collectAssetDependency, collectDefinitionDependency, deepMerge, findDefinition
} from "./shared.mjs";
import { NEUTRAL_AUTHOR_COLOR, resolveAuthorColor } from "../../author-colors.mjs";

export function resolvePin(values = {}, context = {}) {
  const diagnostics = [];
  const dependencies = { definitions: [], assets: [], palettes: [] };
  const requestedIds = {};
  let result = deepMerge(PIN_DEFAULTS, {}, diagnostics);
  result = deepMerge(result, values, diagnostics, "", requestedIds);

  const requestedDefinitionId = result.definitionId ?? PIN_DEFAULTS.definitionId;
  const definition = findDefinition(
    context.registry, "pin", requestedDefinitionId,
    diagnostics, "/definitionId", requestedIds
  );
  const effectiveDefinitionId = definition ? requestedDefinitionId : "journalinator:pin-enamel";
  const defaults = definition ? definition.defaults : FALLBACK_PIN_RECIPE;
  let recipe = deepMerge(FALLBACK_PIN_RECIPE, defaults, diagnostics);
  const artworkRefs = [];
  const art = recipe.artwork ?? {};
  if (art.type === "silhouette") artworkRefs.push(art.asset);
  else if (art.type === "layered") artworkRefs.push(...(art.layers ?? []), art.playerMask);
  else if (art.type === "image") artworkRefs.push(art.asset);
  let artworkFailed = false;
  for (const ref of artworkRefs.filter(Boolean)) {
    const status = assetStatus(context.assets, ref, diagnostics, "/artwork/asset");
    collectAssetDependency(dependencies, status);
    if (status?.status === "failed") artworkFailed = true;
  }
  if (artworkFailed) {
    recipe = { ...recipe, artwork: { type: "builtin", style: "enamel" } };
    diagnostics.push({
      code: "missing-asset", path: "/artwork",
      message: "pin artwork is unavailable; using the standard enamel pin"
    });
  }
  const storedPlayerId = result.playerId ?? null;
  const playerId = storedPlayerId ?? context.creatorPlayerId ?? context.noteAuthorId ?? null;
  // Stored pin colours are intentionally ignored for drawing (kept in data for compatibility).
  const author = resolveAuthorColor({
    creatorId: context.creatorPlayerId ?? "",
    noteAuthorId: context.noteAuthorId ?? "",
    colorFor: context.playerColorFor
  });
  // Explicit pin colours remain readable in stored/resolved data, but never drive paint.
  const explicitColor = normalizeHex(result.color);
  const playerColor = author.authorColor ?? NEUTRAL_AUTHOR_COLOR;
  collectDefinitionDependency(dependencies, "pin", effectiveDefinitionId);
  dependencies.players = [{ id: author.authorId, color: playerColor }];

  const value = {
    definitionId: effectiveDefinitionId,
    playerId: explicitColor ? null : playerId,
    color: explicitColor,
    authorId: author.authorId,
    authorColor: author.authorColor,
    playerColor,
    artwork: cloneJson(recipe.artwork),
    size: cloneJson(recipe.size),
    attachment: cloneJson(recipe.attachment)
  };
  return {
    value: deepFreeze(cloneJson(value)),
    diagnostics,
    dependencies,
    requestedIds
  };
}
