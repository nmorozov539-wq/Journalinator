/**
 * Foundry/global environment access for the appearance runtime.
 *
 * Identity checks, id generation and route resolution live here so the runtime
 * assembly and the extracted services share one definition. Automatic scene
 * colour extraction is retired, so no scene document reader or image pixel
 * loader lives here. Nothing in this module imports another runtime module.
 */

export const isObject = value => !!value && typeof value === "object" && !Array.isArray(value);

export function currentUserId() {
  return globalThis.game?.user?.id ?? "";
}

export function isGM() {
  return globalThis.game?.user?.isGM === true;
}

export function hasActiveGM() {
  return Boolean(globalThis.game?.users?.activeGM);
}

export function isActiveGM() {
  return isGM() && globalThis.game?.users?.activeGM?.id === currentUserId();
}

export function randomID() {
  return globalThis.foundry?.utils?.randomID?.() ?? Math.random().toString(36).slice(2);
}

export function getRoute(src) {
  return globalThis.foundry?.utils?.getRoute?.(src) ?? src;
}
