/**
 * Pin resolver. Appearance never rewrites anchor/pin coordinates or link
 * endpoints; a missing definition falls back to the standard enamel pin at the
 * exact same logical point.
 */
import { PIN_DEFAULTS } from "../defaults.mjs";
import { cloneJson, deepFreeze, normalizeHex } from "../schema.mjs";
import {
  assetStatus, collectAssetDependency, collectDefinitionDependency, deepMerge, findDefinition
} from "./shared.mjs";

const NEUTRAL_PLAYER = "#8d8d97";
const FALLBACK_PIN = Object.freeze({
  artwork: { type: "builtin", style: "enamel" },
  size: { width: 56, height: 56 },
  attachment: { x: 0.5, y: 0.5 }
});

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
  const defaults = definition ? definition.defaults : FALLBACK_PIN;
  let recipe = deepMerge(FALLBACK_PIN, defaults, diagnostics);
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
  const playerId = result.playerId ?? context.creatorPlayerId ?? context.noteAuthorId ?? null;
  const lookedUp = playerId && typeof context.playerColorFor === "function"
    ? context.playerColorFor(playerId)
    : null;
  // Explicit pin colours are stored as hex. Legacy pins keep their `playerId`
  // reference readable until their next authorised edit converts it in the bridge.
  const explicitColor = normalizeHex(result.color);
  const playerColor = explicitColor
    ?? normalizeHex(lookedUp)
    ?? normalizeHex(context.playerColor)
    ?? NEUTRAL_PLAYER;
  collectDefinitionDependency(dependencies, "pin", effectiveDefinitionId);
  dependencies.players = explicitColor
    ? [{ id: null, color: explicitColor }]
    : [{ id: playerId, color: playerColor }];

  const value = {
    definitionId: effectiveDefinitionId,
    playerId: explicitColor ? null : playerId,
    color: explicitColor,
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
