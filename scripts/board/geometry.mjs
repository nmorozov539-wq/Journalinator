/**
 * Shared pure card geometry used by both boards and their stores.
 *
 * Card data is plain layout data: `{x,y,rotation,width?,height?,sizing?}`. Callers supply the
 * fallback box (the layout's default step or the plain-card floor). No transport, DOM or Foundry
 * globals belong here.
 */

function finite(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function positive(value) {
  return Number.isFinite(value) && value > 0;
}

/** Manual sizing wins; legacy stored dimensions are the fallback, then the supplied box. */
export function cardBox(card, {
  x = 0, y = 0, width = 220, height = 120, rotation = 0
} = {}) {
  const manualWidth = card?.sizing?.mode === "manual" ? card.sizing.width : null;
  const manualHeight = card?.sizing?.mode === "manual" ? card.sizing.minHeight : null;
  return {
    x: finite(card?.x, x),
    y: finite(card?.y, y),
    w: positive(manualWidth) ? manualWidth
      : positive(card?.width) ? card.width : width,
    h: positive(manualHeight) ? manualHeight
      : positive(card?.height) ? card.height : height,
    rotation: finite(card?.rotation, rotation)
  };
}

/** Placement size used before a measured card exists (free-spot search, transfer packing). */
export function placementSize(card, { width = 220, height = 120 } = {}) {
  if (card?.sizing?.mode === "manual" && positive(card.sizing.width)
      && positive(card.sizing.minHeight)) {
    return { width: card.sizing.width, height: card.sizing.minHeight };
  }
  return { width, height };
}

/** Rotated axis-aligned bounds for one card placement. */
export function rotatedCardBounds(card, fallback = {}) {
  const { width, height } = placementSize(card, fallback);
  const rotation = finite(card?.rotation, 0);
  const radians = rotation * Math.PI / 180;
  const cos = Math.abs(Math.cos(radians));
  const sin = Math.abs(Math.sin(radians));
  const rotatedWidth = width * cos + height * sin;
  const rotatedHeight = width * sin + height * cos;
  const centerX = finite(card?.x, 0) + width / 2;
  const centerY = finite(card?.y, 0) + height / 2;
  return {
    x: centerX - rotatedWidth / 2,
    y: centerY - rotatedHeight / 2,
    w: rotatedWidth,
    h: rotatedHeight,
    rotation
  };
}
