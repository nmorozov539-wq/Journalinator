/**
 * Foundry/global environment access for the appearance runtime.
 *
 * Identity checks, id generation, scene document reads and the canvas pixel loader live
 * here so the runtime assembly and the extracted services share one definition. Nothing in
 * this module imports another runtime module.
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

export function sceneSource(source) {
  if (!source?.id && !source?.src && !source?.color) return null;
  return {
    id: source.id ?? null,
    src: source.src ?? "",
    color: source.color ?? null
  };
}

export function sceneReader(stream, worldStream) {
  const scene = stream === worldStream
    ? globalThis.game?.scenes?.active ?? null
    : (globalThis.canvas?.scene ?? globalThis.game?.scenes?.active ?? null);
  if (!scene) return null;
  let level = null;
  try { level = scene.initialLevel ?? scene.firstLevel ?? null; } catch { /* no level yet */ }
  const legacyBackground = scene.background;
  const src = level?.background?.src
    ?? (typeof legacyBackground === "string" ? legacyBackground : legacyBackground?.src)
    ?? scene.img
    ?? "";
  const color = scene.backgroundColor
    ?? (typeof legacyBackground === "object" ? legacyBackground?.color : null)
    ?? null;
  if (!src && !color) return null;
  return sceneSource({ id: scene.id ?? null, src, color });
}

export function createSceneLoader(createImage = null) {
  return async (source, { signal } = {}) => {
    const doc = globalThis.document;
    if (!doc) throw new Error("image loading is unavailable");
    const image = typeof createImage === "function"
      ? createImage()
      : (typeof globalThis.Image === "function" ? new globalThis.Image() : null);
    if (!image) throw new Error("image loading is unavailable");
    if (signal?.aborted) throw new Error("aborted");
    const url = getRoute(source.src);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("image load timed out")), 8000);
      signal?.addEventListener?.("abort", () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      }, { once: true });
      image.onload = () => { clearTimeout(timer); resolve(); };
      image.onerror = () => { clearTimeout(timer); reject(new Error("image failed")); };
      image.crossOrigin = "anonymous";
      image.src = url;
    });
    const canvas = doc.createElement("canvas");
    canvas.width = 64;
    canvas.height = 64;
    const context = canvas.getContext?.("2d", { willReadFrequently: true });
    if (!context) throw new Error("2d context unavailable");
    context.drawImage(image, 0, 0, 64, 64);
    return context.getImageData(0, 0, 64, 64).data;
  };
}
