/**
 * DOM adapter for the detached background renderer.
 *
 * `renderBackground` owns appearance resolution, geometry and command order. This module only
 * paints the commands it receives into an explicitly supplied, canvas-owned element. It never
 * reads settings, resolves a target, starts an asset load or mutates a document root.
 *
 * Layers are absolute, input-transparent and keyed by `command.layer` (plus `side`/`corner` for
 * frames), so a pan or zoom can update styles in place instead of rebuilding the subtree.
 */

const LAYER_ATTRIBUTE = "data-jn-bg-layer";
const TINT_ATTRIBUTE = "data-jn-bg-tint";
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const FUNCTION_COLOR = /^(?:rgb|rgba|hsl|hsla)\([\d.%,\s/+-]*\)$/i;
const NAMED_COLOR = /^[a-z]{3,20}$/i;
const VAR_COLOR = /^var\(--[a-z0-9-]+(?:,\s*[a-z0-9#%.,\s-]*)?\)$/i;

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function pixels(value) {
  return `${finite(value)}px`;
}

function opacity(value, fallback = 1) {
  return Math.min(1, Math.max(0, finite(value, fallback)));
}

function cssColor(value, fallback = "transparent") {
  if (typeof value !== "string") return fallback;
  const color = value.trim();
  if (!color) return fallback;
  return HEX_COLOR.test(color) || FUNCTION_COLOR.test(color)
    || NAMED_COLOR.test(color) || VAR_COLOR.test(color) ? color : fallback;
}

/** Resolved colours are hex strings; accept a raw ColorValue too for hand-built fixtures. */
function colorString(value, fallback = "transparent") {
  if (typeof value === "string") return cssColor(value, fallback);
  if (value && typeof value === "object") {
    if (value.type === "literal" && typeof value.value === "string") return cssColor(value.value, fallback);
    if (typeof value.fallback === "string") return cssColor(value.fallback, fallback);
  }
  return fallback;
}

/** Asset URLs are quoted and escaped; SVG markup or arbitrary CSS is never interpolated raw. */
function cssUrl(asset) {
  const source = typeof asset === "string" ? asset : asset?.src;
  if (typeof source !== "string" || !source.trim()) return null;
  const escaped = source.trim()
    .replace(/\\/g, "\\\\")
    .replace(/"/g, "\\\"")
    .replace(/[\n\r\f]/g, "\\A ");
  return `url("${escaped}")`;
}

function percent(value, fallback) {
  const number = Number(value);
  const raw = Number.isFinite(number) ? (number <= 1 ? number * 100 : number) : fallback;
  return Math.min(100, Math.max(0, raw));
}

function hexRgba(color, alpha) {
  if (!HEX_COLOR.test(color)) return null;
  let hex = color.slice(1);
  if (hex.length === 3 || hex.length === 4) {
    hex = [...hex].map(character => character + character).join("");
  }
  if (hex.length !== 6 && hex.length !== 8) return null;
  const red = Number.parseInt(hex.slice(0, 2), 16);
  const green = Number.parseInt(hex.slice(2, 4), 16);
  const blue = Number.parseInt(hex.slice(4, 6), 16);
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function withAlpha(color, alpha) {
  return hexRgba(color, alpha) ?? `color-mix(in srgb, ${color} ${Math.round(alpha * 100)}%, transparent)`;
}

function commandKey(command) {
  if (command.layer === "frame") {
    if (typeof command.side === "string" && command.side) return `frame:${command.side}`;
    if (typeof command.corner === "string" && command.corner) return `frame:${command.corner}`;
    return `frame:${command.type ?? "edge"}`;
  }
  if (command.type === "overlay") return "picture-texture";
  return command.layer ?? command.type ?? null;
}

function resetLayer(node) {
  node.style.cssText = "";
  node.style.position = "absolute";
  node.style.pointerEvents = "none";
  node.style.boxSizing = "border-box";
}

/** Screen-space layers cover the canvas; their background geometry lives in CSS. */
function fillScreen(node) {
  node.style.left = "0";
  node.style.top = "0";
  node.style.right = "0";
  node.style.bottom = "0";
}

function placeBox(node, box) {
  node.style.left = pixels(box?.x);
  node.style.top = pixels(box?.y);
  node.style.width = pixels(box?.width);
  node.style.height = pixels(box?.height);
}

function tintNode(node) {
  return [...node.children].find(child => child.hasAttribute(TINT_ATTRIBUTE)) ?? null;
}

function applyTint(node, tint) {
  const existing = tintNode(node);
  const color = colorString(tint, "transparent");
  if (!tint || color === "transparent") {
    existing?.remove();
    return;
  }
  const child = existing ?? node.ownerDocument.createElement("div");
  child.setAttribute(TINT_ATTRIBUTE, "");
  child.style.cssText = "";
  child.style.position = "absolute";
  child.style.left = "0";
  child.style.top = "0";
  child.style.right = "0";
  child.style.bottom = "0";
  child.style.pointerEvents = "none";
  child.style.backgroundColor = color;
  child.style.mixBlendMode = "multiply";
  child.style.opacity = "1";
  if (!existing) node.appendChild(child);
}

function applyTexture(node, command, { overlay = false } = {}) {
  const url = cssUrl(command.asset);
  if (!url) return false;
  resetLayer(node);
  fillScreen(node);
  const tileWidth = pixels(command.tileWidth ?? command.width ?? 256);
  const tileHeight = pixels(command.tileHeight ?? command.height ?? 256);
  node.style.opacity = String(opacity(command.opacity));
  if (!overlay && command.tintable) {
    // The texture is the mask and the chosen colour is the paint that shows through it.
    node.style.backgroundColor = colorString(command.color);
    node.style.backgroundSize = `${tileWidth} ${tileHeight}`;
    node.style.backgroundRepeat = "repeat";
    node.style.backgroundPosition = `${pixels(command.offsetX)} ${pixels(command.offsetY)}`;
    node.style.maskImage = url;
    node.style.maskSize = `${tileWidth} ${tileHeight}`;
    node.style.maskRepeat = "repeat";
    node.style.maskPosition = `${pixels(command.offsetX)} ${pixels(command.offsetY)}`;
    node.style.setProperty("-webkit-mask-image", url);
    node.style.setProperty("-webkit-mask-size", `${tileWidth} ${tileHeight}`);
    node.style.setProperty("-webkit-mask-repeat", "repeat");
    node.style.setProperty("-webkit-mask-position", `${pixels(command.offsetX)} ${pixels(command.offsetY)}`);
  } else {
    node.style.backgroundImage = url;
    node.style.backgroundSize = `${tileWidth} ${tileHeight}`;
    node.style.backgroundRepeat = "repeat";
    node.style.backgroundPosition = `${pixels(command.offsetX)} ${pixels(command.offsetY)}`;
  }
  return true;
}

function applyPicture(node, command) {
  const url = cssUrl(command.asset);
  const width = finite(command.width);
  const height = finite(command.height);
  if (!url || width <= 0 || height <= 0) return false;
  resetLayer(node);
  fillScreen(node);
  const tile = command.repeat === true || command.mode === "tile";
  node.style.backgroundImage = url;
  node.style.backgroundSize = `${pixels(width)} ${pixels(height)}`;
  node.style.backgroundRepeat = tile ? "repeat" : "no-repeat";
  node.style.backgroundPosition = `${pixels(command.x)} ${pixels(command.y)}`;
  const brightness = Number(command.brightness);
  if (Number.isFinite(brightness) && brightness !== 1) {
    node.style.filter = `brightness(${Math.max(0, brightness)})`;
  }
  applyTint(node, command.tint);
  return true;
}

function applyLighting(node, command) {
  resetLayer(node);
  fillScreen(node);
  const vignette = command.vignette ?? {};
  const color = colorString(vignette.color, "#080400");
  const strength = opacity(vignette.strength, 0.55);
  const start = percent(vignette.start, 38);
  const end = percent(vignette.end, 100);
  const gradients = [];
  if (command.highlight !== false) {
    gradients.push("radial-gradient(ellipse at 50% 40%, rgba(255, 225, 160, 0.12), transparent 62%)");
  }
  gradients.push(
    `radial-gradient(ellipse at center, transparent ${start}%, ${withAlpha(color, strength)} ${end}%)`
  );
  node.style.backgroundImage = gradients.join(", ");
  node.style.backgroundRepeat = "no-repeat";
  node.style.backgroundSize = "100% 100%";
  node.style.backgroundPosition = "0 0";
  node.dataset.jnBgHighlight = command.highlight === false ? "off" : "on";
  return true;
}

function applyFrame(node, command) {
  const url = cssUrl(command.asset);
  const image = command.type === "frame-image" || command.type === "frame-corner";
  if (image && !url) return false;
  resetLayer(node);
  placeBox(node, command.box);
  if (command.type === "frame-solid") {
    node.style.backgroundColor = colorString(command.color);
    return true;
  }
  node.style.backgroundImage = url;
  if (command.type === "frame-corner") {
    node.style.backgroundRepeat = "no-repeat";
    node.style.backgroundSize = "contain";
    node.style.backgroundPosition = "center";
    return true;
  }
  const fit = command.fit ?? "stretch";
  if (fit === "repeat") {
    // Tiles along the long axis while the cross axis fills the edge thickness.
    const horizontal = command.side === "top" || command.side === "bottom";
    node.style.backgroundRepeat = "repeat";
    node.style.backgroundSize = horizontal ? "auto 100%" : "100% auto";
    node.style.backgroundPosition = "0 0";
  } else if (fit === "fit") {
    node.style.backgroundRepeat = "no-repeat";
    node.style.backgroundSize = "contain";
    node.style.backgroundPosition = "center";
  } else {
    node.style.backgroundRepeat = "no-repeat";
    node.style.backgroundSize = "100% 100%";
    node.style.backgroundPosition = "0 0";
  }
  return true;
}

export class BackgroundPainter {
  constructor(container, paint = null) {
    if (!container?.ownerDocument?.createElement) {
      throw new TypeError("paintBackground requires a DOM container element");
    }
    this.container = container;
    this.nodes = new Map();
    this.order = "";
    this.fillOwned = false;
    this.originalBackground = "";
    this.originalPointerEvents = container.style.pointerEvents;
    container.style.pointerEvents = "none";
    this.disposed = false;
    this.update(paint);
  }

  update(paint) {
    if (this.disposed) return this;
    const commands = Array.isArray(paint?.commands) ? paint.commands : [];
    const fill = commands.find(command => command.type === "fill");
    this.#paintFill(fill);

    const seen = new Set();
    const ordered = [];
    commands.forEach((command, index) => {
      if (command.type === "fill") return;
      const key = commandKey(command);
      if (!key) return;
      const node = this.#ensureNode(key);
      const applied = command.type === "texture" ? applyTexture(node, command)
        : command.type === "overlay" ? applyTexture(node, command, { overlay: true })
          : command.type === "picture" ? applyPicture(node, command)
            : command.type === "lighting" ? applyLighting(node, command)
              : command.type === "frame-solid" || command.type === "frame-image"
                || command.type === "frame-corner" ? applyFrame(node, command)
                : false;
      if (!applied) {
        this.#removeNode(key);
        return;
      }
      seen.add(key);
      node.style.zIndex = String(index + 1);
      ordered.push(node);
    });
    for (const [key] of [...this.nodes]) {
      if (!seen.has(key)) this.#removeNode(key);
    }
    this.#reorder(ordered);
    return this;
  }

  dispose() {
    if (this.disposed) return;
    for (const node of this.nodes.values()) node.remove();
    this.nodes.clear();
    this.order = "";
    if (this.fillOwned) {
      this.container.style.backgroundColor = this.originalBackground;
      this.fillOwned = false;
    }
    this.container.style.pointerEvents = this.originalPointerEvents;
    this.disposed = true;
  }

  #paintFill(fill) {
    if (!this.fillOwned) {
      this.originalBackground = this.container.style.backgroundColor;
      this.fillOwned = true;
    }
    this.container.style.backgroundColor = fill ? colorString(fill.color) : "";
  }

  #ensureNode(key) {
    let node = this.nodes.get(key);
    if (node) return node;
    node = this.container.ownerDocument.createElement("div");
    node.setAttribute(LAYER_ATTRIBUTE, key);
    this.nodes.set(key, node);
    this.container.appendChild(node);
    return node;
  }

  #removeNode(key) {
    const node = this.nodes.get(key);
    if (!node) return;
    node.remove();
    this.nodes.delete(key);
    this.order = "";
  }

  #reorder(ordered) {
    const signature = ordered.map(node => node.getAttribute(LAYER_ATTRIBUTE)).join("|");
    if (signature === this.order) return;
    for (const node of ordered) this.container.appendChild(node);
    this.order = signature;
  }
}

/** Paints one renderer result into `container` and returns an update/dispose handle. */
export function paintBackground(container, paint) {
  return new BackgroundPainter(container, paint);
}

export default paintBackground;
