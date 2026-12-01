/**
 * Detached background renderer. Produces a JSON paint description in fixed
 * order (colour → texture → picture → overlay → lighting → frame). No root is
 * mutated unless a caller explicitly paints the commands into its own fixture.
 */
import { cloneJson, deepFreeze } from "../schema.mjs";

const modulo = (value, size) => size ? ((value % size) + size) % size : 0;

function textureGeometry(appearance, viewport) {
  const texture = appearance.texture ?? {};
  if (!texture.enabled || !texture.asset) {
    return { enabled: false, pending: Boolean(texture.enabled && !texture.asset), asset: texture.asset ?? null };
  }
  if (texture.asset.status === "failed") {
    return {
      enabled: false,
      pending: false,
      asset: texture.asset,
      diagnostics: [{
        code: "missing-asset", path: "/texture/asset",
        message: "texture asset failed to load", id: texture.asset.src
      }]
    };
  }
  const width = Number(texture.tileSize?.width) || 256;
  const height = Number(texture.tileSize?.height) || 256;
  const scale = Number(texture.scale) || 1;
  const zoom = Number(viewport.zoom) || 1;
  const tileWidth = width * scale;
  const tileHeight = height * scale;
  return {
    enabled: true,
    pending: texture.asset.status === "loading" || texture.asset.status === "unknown",
    asset: texture.asset,
    tintable: texture.tintable === true,
    color: appearance.color,
    opacity: Math.max(0, Math.min(1, texture.strength ?? 1)),
    tileWidth,
    tileHeight,
    screenTileWidth: tileWidth * zoom,
    screenTileHeight: tileHeight * zoom,
    offsetX: modulo((viewport.panX ?? 0) * zoom, tileWidth * zoom),
    offsetY: modulo((viewport.panY ?? 0) * zoom, tileHeight * zoom)
  };
}

function pictureGeometry(appearance, viewport) {
  const picture = appearance.picture ?? {};
  if (!picture.enabled || !picture.asset) {
    return { enabled: false, pending: Boolean(picture.enabled && !picture.asset), asset: picture.asset ?? null };
  }
  if (picture.asset.status === "failed") {
    return {
      enabled: false,
      pending: false,
      asset: picture.asset,
      diagnostics: [{
        code: "missing-asset", path: "/picture/asset",
        message: "picture asset failed to load", id: picture.asset.src
      }]
    };
  }
  const naturalWidth = picture.asset.width;
  const naturalHeight = picture.asset.height;
  if (!naturalWidth || !naturalHeight) {
    return {
      enabled: false,
      pending: true,
      asset: picture.asset,
      diagnostics: [{
        code: "missing-asset", path: "/picture/asset",
        message: "picture dimensions are not loaded yet", id: picture.asset.src
      }]
    };
  }
  const zoom = Number(viewport.zoom) || 1;
  if (picture.mode === "tile") {
    const scale = Math.max(0.05, Number(picture.scale) || 1);
    const width = naturalWidth * scale;
    const height = naturalHeight * scale;
    return {
      enabled: true,
      mode: "tile",
      asset: picture.asset,
      width,
      height,
      screenWidth: width * zoom,
      screenHeight: height * zoom,
      offsetX: modulo((viewport.panX ?? 0) * zoom, width * zoom),
      offsetY: modulo((viewport.panY ?? 0) * zoom, height * zoom),
      scale,
      crop: cloneJson(picture.crop),
      tint: picture.tint,
      brightness: picture.brightness,
      textureOverlay: picture.textureOverlay,
      opacity: 1
    };
  }
  const cover = Math.max(viewport.width / naturalWidth, viewport.height / naturalHeight);
  const scale = cover * Math.max(1, Number(picture.scale) || 1);
  const width = naturalWidth * scale;
  const height = naturalHeight * scale;
  const crop = picture.crop ?? { x: 0.5, y: 0.5 };
  return {
    enabled: true,
    mode: "cover",
    asset: picture.asset,
    width,
    height,
    screenWidth: width,
    screenHeight: height,
    offsetX: (viewport.width - width) * crop.x,
    offsetY: (viewport.height - height) * crop.y,
    scale: Math.max(1, Number(picture.scale) || 1),
    crop: { x: crop.x, y: crop.y },
    tint: picture.tint,
    brightness: picture.brightness,
    textureOverlay: picture.textureOverlay,
    opacity: 1
  };
}

function frameGeometry(appearance, viewport) {
  const frame = appearance.frame ?? {};
  if (!frame.enabled) return { enabled: false, edges: {}, corners: {}, diagnostics: [] };
  const owner = frame.cornerOwner === "vertical" ? "vertical" : "horizontal";
  const edges = {};
  const diagnostics = [];
  for (const side of ["top", "right", "bottom", "left"]) {
    const edge = frame.edges?.[side] ?? { type: "empty" };
    const failedImage = edge.type === "image" && edge.asset?.status === "failed";
    if (failedImage) {
      diagnostics.push({
        code: "missing-asset", path: `/frame/edges/${side}/asset`,
        message: "frame edge asset failed to load", id: edge.asset.src
      });
    }
    const painted = !failedImage && edge.type !== "empty" && Number(edge.thickness) > 0;
    edges[side] = {
      side,
      painted,
      type: edge.type,
      thickness: painted ? Math.max(0, Math.min(256, edge.thickness)) : 0,
      color: edge.color,
      asset: edge.asset ?? null,
      fit: edge.fit ?? "stretch"
    };
  }
  const top = edges.top.thickness, bottom = edges.bottom.thickness;
  const left = edges.left.thickness, right = edges.right.thickness;
  const width = viewport.width, height = viewport.height;
  if (owner === "horizontal") {
    if (edges.top.painted) edges.top.box = { x: 0, y: 0, width, height: top };
    if (edges.bottom.painted) edges.bottom.box = { x: 0, y: height - bottom, width, height: bottom };
    if (edges.left.painted) edges.left.box = { x: 0, y: top, width: left, height: Math.max(0, height - top - bottom) };
    if (edges.right.painted) edges.right.box = { x: width - right, y: top, width: right, height: Math.max(0, height - top - bottom) };
  } else {
    if (edges.left.painted) edges.left.box = { x: 0, y: 0, width: left, height };
    if (edges.right.painted) edges.right.box = { x: width - right, y: 0, width: right, height };
    if (edges.top.painted) edges.top.box = { x: left, y: 0, width: Math.max(0, width - left - right), height: top };
    if (edges.bottom.painted) edges.bottom.box = { x: left, y: height - bottom, width: Math.max(0, width - left - right), height: bottom };
  }
  const corners = {};
  for (const corner of ["tl", "tr", "bl", "br"]) {
    const asset = frame.corners?.[corner] ?? null;
    if (!asset) continue;
    if (asset.status === "failed") {
      diagnostics.push({
        code: "missing-asset", path: `/frame/corners/${corner}`,
        message: "frame corner asset failed to load", id: asset.src
      });
      continue;
    }
    const cornerWidth = corner === "tl" || corner === "bl" ? left : right;
    const cornerHeight = corner === "tl" || corner === "tr" ? top : bottom;
    corners[corner] = {
      asset,
      box: {
        x: corner === "tl" || corner === "bl" ? 0 : width - cornerWidth,
        y: corner === "tl" || corner === "tr" ? 0 : height - cornerHeight,
        width: cornerWidth,
        height: cornerHeight
      }
    };
  }
  return { enabled: true, owner, edges, corners, diagnostics };
}

/** Pure geometry shared by tests and any future adapter. */
export function backgroundGeometry({ appearance, viewport } = {}) {
  const view = {
    width: Math.max(1, Number(viewport?.width) || 1),
    height: Math.max(1, Number(viewport?.height) || 1),
    panX: Number.isFinite(viewport?.panX) ? viewport.panX : 0,
    panY: Number.isFinite(viewport?.panY) ? viewport.panY : 0,
    zoom: Number(viewport?.zoom) > 0 ? viewport.zoom : 1
  };
  return deepFreeze(cloneJson({
    viewport: view,
    color: appearance?.color ?? "#000000",
    texture: textureGeometry(appearance ?? {}, view),
    picture: pictureGeometry(appearance ?? {}, view),
    lighting: cloneJson(appearance?.lighting ?? { enabled: false }),
    frame: frameGeometry(appearance ?? {}, view)
  }));
}

/** Returns JSON paint commands in the fixed contract order. */
export function renderBackground({ appearance, viewport, assets } = {}) {
  const diagnostics = [];
  void assets;
  const geometry = backgroundGeometry({ appearance, viewport });
  const commands = [];
  commands.push({ type: "fill", layer: "color", color: geometry.color, box: { x: 0, y: 0, width: geometry.viewport.width, height: geometry.viewport.height } });

  if (geometry.texture.enabled) {
    commands.push({
      type: "texture",
      layer: "texture",
      asset: geometry.texture.asset,
      tintable: geometry.texture.tintable,
      color: geometry.texture.color,
      opacity: geometry.texture.opacity,
      tileWidth: geometry.texture.screenTileWidth,
      tileHeight: geometry.texture.screenTileHeight,
      offsetX: geometry.texture.offsetX,
      offsetY: geometry.texture.offsetY
    });
  } else if (geometry.texture.pending) {
    diagnostics.push({ code: "missing-asset", path: "/texture", message: "texture asset not ready" });
  } else if (geometry.texture.diagnostics) {
    diagnostics.push(...geometry.texture.diagnostics);
  }

  if (geometry.picture.enabled) {
    commands.push({
      type: "picture",
      layer: "picture",
      asset: geometry.picture.asset,
      mode: geometry.picture.mode,
      x: geometry.picture.offsetX,
      y: geometry.picture.offsetY,
      width: geometry.picture.screenWidth,
      height: geometry.picture.screenHeight,
      crop: geometry.picture.crop,
      tint: geometry.picture.tint,
      brightness: geometry.picture.brightness,
      repeat: geometry.picture.mode === "tile"
    });
  } else if (geometry.picture.pending) {
    diagnostics.push(...(geometry.picture.diagnostics ?? [{ code: "missing-asset", path: "/picture", message: "picture not ready" }]));
  } else if (geometry.picture.diagnostics) {
    diagnostics.push(...geometry.picture.diagnostics);
  }

  if (geometry.picture.enabled && geometry.picture.textureOverlay && geometry.texture.enabled) {
    commands.push({
      type: "overlay",
      layer: "picture-texture",
      asset: geometry.texture.asset,
      opacity: geometry.texture.opacity,
      tileWidth: geometry.texture.screenTileWidth,
      tileHeight: geometry.texture.screenTileHeight
    });
  }

  if (geometry.lighting.enabled) {
    commands.push({
      type: "lighting",
      layer: "lighting",
      highlight: geometry.lighting.highlight !== false,
      vignette: cloneJson(geometry.lighting.vignette)
    });
  }

  if (geometry.frame.enabled) {
    diagnostics.push(...(geometry.frame.diagnostics ?? []));
    for (const side of ["top", "right", "bottom", "left"]) {
      const edge = geometry.frame.edges[side];
      if (!edge?.painted) continue;
      commands.push({
        type: edge.type === "image" ? "frame-image" : "frame-solid",
        layer: "frame", side, box: edge.box, thickness: edge.thickness,
        color: edge.color, asset: edge.asset, fit: edge.fit
      });
    }
    for (const [corner, entry] of Object.entries(geometry.frame.corners)) {
      commands.push({ type: "frame-corner", layer: "frame", corner, box: entry.box, asset: entry.asset });
    }
  }

  return deepFreeze(cloneJson({ commands, geometry, diagnostics }));
}

export default renderBackground;
