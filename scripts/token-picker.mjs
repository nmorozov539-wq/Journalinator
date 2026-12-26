/**
 * Token artwork picker.
 *
 * Resolves the artwork that a client is actually rendering into a token's primary
 * sprite mesh, without reading actor/prototype defaults or hidden token data. The
 * picker temporarily hides only the Journalinator surface, intercepts the pointer
 * gesture before Foundry's canvas/PIXI handlers can act on it, and resolves one
 * verified Foundry image path (or null on cancel/unsupported input).
 *
 * Keep this module independent of the journal data model: callers validate or
 * store the returned path through their existing image/note paths.
 */
import { validateImageSource } from "./app/image-dialog.mjs";
import { t as defaultT } from "./i18n.mjs";

const SECRET_DISPOSITION_FALLBACK = -2;

function localized(t, key, fallback) {
  let value = null;
  try {
    value = typeof t === "function" ? t(key) : null;
  } catch {
    value = null;
  }
  return typeof value === "string" && value && value !== key ? value : fallback;
}

function setCancel(promise, cancel) {
  try {
    Object.defineProperty(promise, "cancel", {
      value: cancel, configurable: true, writable: false
    });
  } catch {
    try { promise.cancel = cancel; } catch { /* constrained promise */ }
  }
  return promise;
}

function runtimeGetTexture() {
  const fn = globalThis.foundry?.canvas?.getTexture;
  return typeof fn === "function" ? fn : null;
}

function runtimeCanvas() {
  return globalThis.canvas ?? globalThis.game?.canvas ?? null;
}

function runtimeBaseHref(explicit = null) {
  if (typeof explicit === "string" && explicit) return explicit;
  const resolverBase = globalThis.PIXI?.Assets?.resolver?.basePath;
  if (typeof resolverBase === "string" && resolverBase) {
    return resolverBase.endsWith("/") ? resolverBase : `${resolverBase}/`;
  }
  const location = globalThis.location;
  if (location?.href) {
    try {
      const origin = new URL("/", location.href).href;
      const routePrefix = String(globalThis.ROUTE_PREFIX ?? "").replace(/(^[/]+)|([/]+$)/g, "");
      return routePrefix ? new URL(`${routePrefix}/`, origin).href : origin;
    } catch {
      // Fall through to document/fallback.
    }
  }
  if (typeof globalThis.document?.baseURI === "string" && globalThis.document.baseURI) {
    return globalThis.document.baseURI;
  }
  return "http://localhost/";
}

function normalizedHttpUrl(value, baseHref) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim(), baseHref);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

function sortedQuery(search) {
  const params = new URLSearchParams(search ?? "");
  return [...params.entries()]
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .sort()
    .join("&");
}

/** Allow only the exact query or Foundry's known `cors-retry` cache-buster addition. */
function queryStringsCompatible(actualSearch, expectedSearch) {
  if (actualSearch === expectedSearch) return true;
  const expected = new URLSearchParams(expectedSearch ?? "");
  const actual = new URLSearchParams(actualSearch ?? "");
  const retries = actual.getAll("cors-retry");
  if (retries.length !== 1 || !retries[0]) return false;
  actual.delete("cors-retry");
  return sortedQuery(actual.toString()) === sortedQuery(expected.toString());
}

function targetContains(container, target) {
  if (!container || !target || typeof target !== "object") return false;
  try {
    if (target === container) return true;
    return typeof container.contains === "function" && container.contains(target) === true;
  } catch {
    return false;
  }
}

function boardCanvasElement(canvas, doc) {
  const view = canvas?.app?.view;
  if (view && typeof view === "object") return view;
  try {
    return doc?.getElementById?.("board") ?? null;
  } catch {
    return null;
  }
}

/**
 * When the browser supports elementsFromPoint, require the board canvas to be the first
 * real target beneath our overlay. This prevents picking a token through another Foundry
 * DOM window (for example Player Configuration). Missing APIs, empty results and synthetic
 * harnesses without a real board canvas stay permissive.
 */
function pointerTargetsBoard(doc, overlay, canvas, clientX, clientY) {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return true;
  if (!doc || typeof doc.elementsFromPoint !== "function") return true;
  const board = boardCanvasElement(canvas, doc);
  if (!board) return true;
  let elements = null;
  try {
    elements = doc.elementsFromPoint(clientX, clientY);
  } catch {
    return true;
  }
  if (!elements) return true;
  let list = null;
  if (Array.isArray(elements)) list = elements;
  else {
    try {
      if (typeof elements[Symbol.iterator] === "function") list = Array.from(elements);
    } catch {
      list = null;
    }
  }
  if (!list || !list.length) return true;
  for (const element of list) {
    if (!element) continue;
    if (element === overlay || targetContains(overlay, element)) continue;
    return element === board;
  }
  return false;
}

/** Read the actual loaded image URL from the PIXI base texture resource. */
function actualMeshResource(baseTexture) {
  const resource = baseTexture?.resource;
  if (!resource) return null;
  const source = resource.source;
  const tagName = typeof source?.tagName === "string" ? source.tagName.toUpperCase() : null;
  if (tagName && tagName !== "IMG" && tagName !== "CANVAS") return null;
  if (tagName === "CANVAS") {
    // Foundry may decode an SVG into a static image canvas with the verified SVG source
    // carried on resource.src. Anonymous canvases without that source are never accepted.
    if (typeof resource.src !== "string" || !resource.src) return null;
    return { raw: resource.src, tagName, fromResourceSrc: true };
  }
  let raw = null;
  let fromResourceSrc = false;
  if (typeof resource.src === "string" && resource.src) {
    raw = resource.src;
    fromResourceSrc = true;
  } else if (typeof source?.currentSrc === "string" && source.currentSrc) {
    raw = source.currentSrc;
  } else if (typeof source?.src === "string" && source.src) {
    raw = source.src;
  }
  if (!raw) return null;
  return { raw, tagName, fromResourceSrc };
}

function textureIsUsable(texture) {
  if (!texture || texture.destroyed === true || texture.valid === false) return false;
  const baseTexture = texture.baseTexture;
  if (!baseTexture || baseTexture.destroyed === true || baseTexture.valid === false) return false;
  return true;
}

function activeAnimationContexts(token) {
  const contexts = token.animationContexts;
  if (!contexts) return false;
  try {
    if (typeof contexts.size === "number") return contexts.size > 0;
    return Object.keys(contexts).length > 0;
  } catch {
    return true;
  }
}

function hasActiveMeshFilter(mesh) {
  const filters = mesh?.filters;
  if (!filters) return false;
  try {
    return Array.from(filters).some(filter => Boolean(filter) && filter.enabled !== false);
  } catch {
    return true;
  }
}

/**
 * Resolve the verified visible artwork path for one Token placeable.
 *
 * Candidate sources are the prepared TokenDocument's own `texture.src` and, only
 * when its ring is enabled, the prepared/inferred `ring.subject.texture`. Both are
 * compared against the actual mesh texture's cached v14 base texture and resolved
 * resource URL. Actor/prototype defaults and `_source` are never consulted.
 *
 * @param {Object} token Foundry v14 Token placeable.
 * @param {Object} [options]
 * @param {Object} [options.canvas]
 * @param {Function} [options.getTexture]
 * @param {string} [options.baseHref]
 * @returns {string|null}
 */
export function resolveTokenArtPath(token, {
  canvas = runtimeCanvas(),
  getTexture = runtimeGetTexture(),
  baseHref = null
} = {}) {
  if (!token || typeof token !== "object") return null;
  const document = token.document;
  if (!document || typeof document !== "object") return null;
  if (token.destroyed === true || document._destroyed === true) return null;

  // Previews, configurations and drag ghosts are never persistent placed tokens.
  if (token.isPreview === true || token._previewType != null
      || token._original != null || token.hasPreview === true
      || token.isDragged === true) return null;

  // Hidden and secret tokens are rejected on every client, including a GM.
  if (document.hidden === true || document.isSecret === true) return null;
  const secretDisposition = globalThis.CONST?.TOKEN_DISPOSITIONS?.SECRET
    ?? globalThis.foundry?.CONST?.TOKEN_DISPOSITIONS?.SECRET
    ?? SECRET_DISPOSITION_FALLBACK;
  if (document.disposition === secretDisposition) return null;

  if (canvas?.scene && document.parent && document.parent !== canvas.scene) return null;
  if (canvas?.level?.id != null && document.level != null
      && document.level !== canvas.level.id) return null;

  // Check the live v14 visibility result rather than trusting one cached flag.
  let liveVisibility;
  try {
    liveVisibility = token.isVisible;
    if (typeof liveVisibility === "function") liveVisibility = liveVisibility();
  } catch {
    return null;
  }
  if (liveVisibility === false) return null;
  if (token.isFilteredOut === true) return null;
  // v14 sets detectionFilter only when a special detection mode is the reason a token counts
  // as visible. That outline/icon representation is not token artwork.
  if (token.detectionFilter != null) return null;

  const mesh = token.mesh;
  if (!mesh || mesh.destroyed === true) return null;
  if (token.visible === false || token.renderable === false
      || mesh.visible === false || mesh.renderable === false) return null;
  if (typeof document.alpha === "number" && document.alpha <= 0) return null;
  if (typeof token.alpha === "number" && token.alpha <= 0) return null;
  if (typeof mesh.alpha === "number" && mesh.alpha <= 0) return null;
  if (typeof mesh.worldAlpha === "number" && mesh.worldAlpha <= 0) return null;

  if (activeAnimationContexts(token)) return null;
  if (hasActiveMeshFilter(mesh)) return null;
  if (token.effects?.overlay) return null;

  const texture = mesh.texture;
  if (!textureIsUsable(texture)) return null;
  const baseTexture = texture.baseTexture;
  const base = runtimeBaseHref(baseHref);
  const actualResource = actualMeshResource(baseTexture);
  if (!actualResource) return null;
  if (actualResource.tagName === "CANVAS"
      && !/^https?:\/\//i.test(actualResource.raw)) return null;
  const actualUrl = normalizedHttpUrl(actualResource.raw, base);
  if (!actualUrl) return null;

  if (typeof getTexture !== "function") return null;
  const candidates = [];
  const baseSrc = typeof document.texture?.src === "string" ? document.texture.src.trim() : "";
  if (baseSrc) candidates.push(baseSrc);
  if (document.ring?.enabled === true) {
    const subjectSrc = typeof document.ring?.subject?.texture === "string"
      ? document.ring.subject.texture.trim() : "";
    if (subjectSrc && !candidates.includes(subjectSrc)) candidates.push(subjectSrc);
  }
  if (!candidates.length) return null;

  const matches = [];
  for (const candidate of candidates) {
    let cached = null;
    try {
      cached = getTexture(candidate);
    } catch {
      cached = null;
    }
    if (!cached || cached.valid === false) continue;
    const cachedBase = cached.baseTexture ?? cached;
    if (!cachedBase || cachedBase.valid === false || cachedBase.destroyed === true) continue;
    if (cachedBase !== baseTexture) continue;
    matches.push(candidate);
  }
  if (matches.length !== 1) return null;

  const candidate = matches[0];
  if (candidate.startsWith("#")) return null;
  const validation = validateImageSource(candidate);
  if (!validation.ok || !validation.src) return null;
  const expectedUrl = normalizedHttpUrl(validation.src, base);
  if (!expectedUrl) return null;
  if (actualUrl.origin !== expectedUrl.origin
      || actualUrl.pathname !== expectedUrl.pathname) return null;
  if (!queryStringsCompatible(actualUrl.search, expectedUrl.search)) return null;
  if (actualResource.tagName === "CANVAS") {
    if (!actualResource.fromResourceSrc
        || !/\.svg$/i.test(expectedUrl.pathname)) return null;
  }
  return validation.src;
}

function usableCanvas(canvas) {
  return Boolean(canvas
    && canvas.ready === true
    && canvas.scene
    && canvas.level
    && typeof canvas.canvasCoordinatesFromClient === "function"
    && canvas.primary?.quadtree
    && typeof canvas.primary.quadtree.getObjects === "function");
}

function pointRectangle(point) {
  const Rectangle = globalThis.PIXI?.Rectangle;
  if (typeof Rectangle === "function") return new Rectangle(point.x, point.y, 0, 0);
  return {
    x: point.x, y: point.y, width: 0, height: 0,
    contains(x, y) { return x === point.x && y === point.y; },
    overlaps() { return true; }
  };
}

function comparePrimaryObjects(a, b) {
  return ((a?.elevation || 0) - (b?.elevation || 0))
    || ((a?.sortLayer || 0) - (b?.sortLayer || 0))
    || ((a?.sort || 0) - (b?.sort || 0))
    || ((a?.zIndex || 0) - (b?.zIndex || 0))
    || (((a?._lastSortedIndex ?? a?._primaryIndex ?? 0))
      - ((b?._lastSortedIndex ?? b?._primaryIndex ?? 0)));
}

function topPrimaryObjectAt(canvas, point) {
  let objects;
  try {
    objects = canvas.primary.quadtree.getObjects(pointRectangle(point));
  } catch {
    return null;
  }
  const hits = [];
  for (const object of objects ?? []) {
    if (!object || object.visible === false || object.renderable === false) continue;
    let contains = false;
    try {
      if (typeof object.containsCanvasPoint === "function") {
        contains = object.containsCanvasPoint(point) === true;
      } else if (typeof object.canvasBounds?.contains === "function") {
        contains = object.canvasBounds.contains(point.x, point.y) === true;
      }
    } catch {
      contains = false;
    }
    if (contains) hits.push(object);
  }
  if (!hits.length) return null;
  hits.sort(comparePrimaryObjects);
  return hits.at(-1) ?? null;
}

function tokenClientBounds(token, canvas) {
  const mesh = token?.mesh;
  const canvasBounds = mesh?.canvasBounds;
  const bounds = canvasBounds
      && Number.isFinite(canvasBounds.x) && Number.isFinite(canvasBounds.y)
      && Number.isFinite(canvasBounds.width) && Number.isFinite(canvasBounds.height)
      && canvasBounds.width > 0 && canvasBounds.height > 0
    ? canvasBounds
    : token?.bounds;
  if (!bounds || !Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)
      || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)
      || bounds.width <= 0 || bounds.height <= 0) return null;
  try {
    const first = canvas.clientCoordinatesFromCanvas({ x: bounds.x, y: bounds.y });
    const second = canvas.clientCoordinatesFromCanvas({
      x: bounds.x + bounds.width, y: bounds.y + bounds.height
    });
    if (!first || !second) return null;
    const left = Math.min(first.x, second.x);
    const top = Math.min(first.y, second.y);
    return {
      left,
      top,
      width: Math.abs(second.x - first.x),
      height: Math.abs(second.y - first.y)
    };
  } catch {
    return null;
  }
}

/**
 * Find the topmost rendered primary object at a client point and resolve token art.
 *
 * A topmost tile/drawing/other primary object blocks token selection, and an ineligible
 * topmost token is returned with `path: null` so callers never fall through to a token
 * hidden behind it. Quadtree candidates keep move handling light.
 *
 * @param {Object} canvas
 * @param {number} clientX
 * @param {number} clientY
 * @param {Object} [options]
 * @returns {{token: Object|null, path: string|null, eligible: boolean, foreground: boolean, bounds: Object|null}|null}
 */
export function tokenAtClientPoint(canvas, clientX, clientY, options = {}) {
  if (!usableCanvas(canvas)) return null;
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
  let point = null;
  try {
    point = canvas.canvasCoordinatesFromClient({ x: clientX, y: clientY });
  } catch {
    return null;
  }
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  const dimensions = canvas.dimensions?.rect;
  if (dimensions && typeof dimensions.contains === "function"
      && !dimensions.contains(point.x, point.y)) return null;

  const top = topPrimaryObjectAt(canvas, point);
  if (!top) return null;
  const placeables = Array.isArray(canvas.tokens?.placeables) ? canvas.tokens.placeables : null;
  const token = top.object ?? null;
  const isToken = Boolean(token && (placeables
    ? placeables.includes(token)
    : token.document?.documentName === "Token"));
  if (!isToken) {
    return { token: null, path: null, eligible: false, foreground: true, bounds: null };
  }
  if (token.mesh && token.mesh !== top) {
    return { token, path: null, eligible: false, foreground: true, bounds: null };
  }
  const path = resolveTokenArtPath(token, { ...options, canvas });
  return {
    token,
    path: path ?? null,
    eligible: Boolean(path),
    foreground: true,
    bounds: path ? tokenClientBounds(token, canvas) : null
  };
}

/**
 * Open the temporary scene picker and resolve one verified artwork path or null.
 * The returned promise has a `cancel()` method for app/scene teardown.
 *
 * @param {Object} [options]
 * @returns {Promise<string|null>}
 */
let activeTokenPicker = null;

export function pickTokenArt(options = {}) {
  if (activeTokenPicker) return activeTokenPicker;
  const pending = createTokenPicker(options);
  activeTokenPicker = pending;
  const clear = () => {
    if (activeTokenPicker === pending) activeTokenPicker = null;
  };
  Promise.resolve(pending).then(clear, clear);
  return pending;
}

function createTokenPicker({
  canvas = runtimeCanvas(),
  hideElement = null,
  doc = globalThis.document,
  win = doc?.defaultView ?? globalThis.window,
  getTexture = runtimeGetTexture(),
  baseHref = null,
  t = defaultT,
  notify = null
} = {}) {
  if (!doc || !win) {
    const result = Promise.resolve(null);
    return setCancel(result, () => {});
  }

  if (!usableCanvas(canvas)) {
    const message = localized(t, "JN.TokenPicker.NoCanvas",
      "Open a scene to pick token artwork.");
    try {
      if (typeof notify === "function") notify(message);
      else if (typeof globalThis.ui?.notifications?.warn === "function") {
        globalThis.ui.notifications.warn(message);
      }
    } catch { /* notification failure must not block */ }
    const result = Promise.resolve(null);
    return setCancel(result, () => {});
  }

  const hintText = localized(t, "JN.TokenPicker.Hint",
    "Click a token to add its artwork · Esc to cancel");
  const ineligibleText = localized(t, "JN.TokenPicker.Ineligible",
    "That token's artwork can't be added.");
  const cancelText = localized(t, "JN.Common.Cancel", "Cancel");

  const overlay = doc.createElement("div");
  overlay.className = "jn-token-pick-overlay";
  overlay.setAttribute("role", "presentation");
  const outline = doc.createElement("div");
  outline.className = "jn-token-pick-outline";
  outline.hidden = true;
  outline.style.display = "none";
  const hint = doc.createElement("div");
  hint.className = "jn-token-pick-hint";
  const hintLabel = doc.createElement("span");
  hintLabel.className = "jn-token-pick-hint-text";
  hintLabel.textContent = hintText;
  hintLabel.setAttribute("aria-live", "polite");
  const cancelButton = doc.createElement("button");
  cancelButton.type = "button";
  cancelButton.className = "jn-token-pick-cancel";
  cancelButton.textContent = cancelText;
  hint.append(hintLabel, cancelButton);
  overlay.append(outline, hint);

  const active = doc.activeElement ?? null;
  let savedSelection = null;
  try {
    if (active && typeof active.selectionStart === "number"
        && typeof active.selectionEnd === "number") {
      savedSelection = {
        start: active.selectionStart,
        end: active.selectionEnd,
        direction: active.selectionDirection ?? "none"
      };
    }
  } catch {
    savedSelection = null;
  }

  let resolvePromise;
  const promise = new Promise(resolve => { resolvePromise = resolve; });
  let settled = false;
  let rafId = 0;
  let feedbackTimer = 0;
  let lastPoint = null;
  let rightButtonDown = false;
  const listeners = [];
  const scheduleFrame = typeof win.requestAnimationFrame === "function"
    ? callback => win.requestAnimationFrame(callback)
    : callback => win.setTimeout(callback, 16);
  const cancelFrame = typeof win.cancelAnimationFrame === "function"
    ? id => win.cancelAnimationFrame(id)
    : id => win.clearTimeout(id);
  const setTimer = typeof win.setTimeout === "function"
    ? (fn, delay) => win.setTimeout(fn, delay)
    : (fn, delay) => setTimeout(fn, delay);
  const clearTimer = typeof win.clearTimeout === "function"
    ? id => win.clearTimeout(id)
    : id => clearTimeout(id);

  const hooks = globalThis.Hooks;
  let teardownHookId = null;

  const hideOutline = () => {
    outline.hidden = true;
    outline.style.display = "none";
  };
  const showOutline = bounds => {
    if (!bounds || !Number.isFinite(bounds.left) || !Number.isFinite(bounds.top)
        || !Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)
        || bounds.width <= 0 || bounds.height <= 0) {
      hideOutline();
      return;
    }
    outline.hidden = false;
    outline.style.display = "block";
    outline.style.left = `${bounds.left}px`;
    outline.style.top = `${bounds.top}px`;
    outline.style.width = `${bounds.width}px`;
    outline.style.height = `${bounds.height}px`;
  };
  const showIneligible = () => {
    hintLabel.textContent = ineligibleText;
    hint.classList.add("is-error");
    if (feedbackTimer) {
      try { clearTimer(feedbackTimer); } catch { /* ignore */ }
    }
    feedbackTimer = setTimer(() => {
      feedbackTimer = 0;
      if (settled) return;
      hintLabel.textContent = hintText;
      hint.classList.remove("is-error");
    }, 1600);
  };
  const insideHint = target => targetContains(hint, target);
  const insideCancel = target => target === cancelButton || targetContains(cancelButton, target);
  const block = event => {
    try { event.preventDefault?.(); } catch { /* ignore */ }
    try { event.stopImmediatePropagation?.(); } catch { /* ignore */ }
    try { event.stopPropagation?.(); } catch { /* ignore */ }
  };
  const updateHover = (x, y) => {
    if (settled) return;
    if (!pointerTargetsBoard(doc, overlay, canvas, x, y)) {
      hideOutline();
      return;
    }
    const result = tokenAtClientPoint(canvas, x, y, { getTexture, baseHref });
    if (result?.path && result.bounds) showOutline(result.bounds);
    else hideOutline();
  };
  const queueHover = (x, y) => {
    lastPoint = { x, y };
    if (rafId) return;
    rafId = scheduleFrame(() => {
      rafId = 0;
      if (settled || !lastPoint) return;
      const point = lastPoint;
      lastPoint = null;
      updateHover(point.x, point.y);
    });
  };

  const cleanup = () => {
    for (const [target, type, handler] of listeners) {
      try { target.removeEventListener(type, handler, true); } catch { /* ignore */ }
    }
    listeners.length = 0;
    if (teardownHookId !== null) {
      try { hooks?.off?.("canvasTearDown", teardownHookId); } catch { /* ignore */ }
      teardownHookId = null;
    }
    if (rafId) {
      try { cancelFrame(rafId); } catch { /* ignore */ }
      rafId = 0;
    }
    if (feedbackTimer) {
      try { clearTimer(feedbackTimer); } catch { /* ignore */ }
      feedbackTimer = 0;
    }
    try { overlay.remove(); } catch { /* ignore */ }
    try { hideElement?.classList?.remove("jn-token-picking"); } catch { /* ignore */ }
    if (active && active.isConnected !== false) {
      try {
        if (typeof active.focus === "function") active.focus({ preventScroll: true });
      } catch {
        try { active.focus?.(); } catch { /* ignore */ }
      }
      if (savedSelection && typeof active.setSelectionRange === "function") {
        try {
          active.setSelectionRange(savedSelection.start, savedSelection.end,
            savedSelection.direction);
        } catch { /* ignore */ }
      }
    }
  };
  const finish = value => {
    if (settled) return;
    settled = true;
    cleanup();
    resolvePromise(typeof value === "string" && value ? value : null);
  };
  const cancel = () => finish(null);
  setCancel(promise, cancel);

  const listen = (target, type, handler, options = true) => {
    target.addEventListener(type, handler, options);
    listeners.push([target, type, handler]);
  };

  try {
    doc.body.append(overlay);
    try { hideElement?.classList?.add("jn-token-picking"); } catch { /* ignore */ }

    // Keep the active editor textarea/selection untouched while intercepting every
    // pointer/keyboard gesture before Foundry's canvas or document-capture handlers.
    // Right-button drags stay unblocked so Foundry's own camera pan keeps working.
    const rightButtonHeld = event => rightButtonDown
      || ((Number(event.buttons) & 2) === 2);
    const stopRightCameraGesture = event => {
      if (insideHint(event.target)) {
        block(event);
        lastPoint = null;
        hideOutline();
        return;
      }
      lastPoint = null;
      hideOutline();
    };
    listen(win, "pointermove", event => {
      if (rightButtonHeld(event)) {
        stopRightCameraGesture(event);
        return;
      }
      if (insideHint(event.target)) {
        block(event);
        lastPoint = null;
        hideOutline();
        return;
      }
      block(event);
      queueHover(event.clientX, event.clientY);
    });
    listen(win, "mousemove", event => {
      if (rightButtonHeld(event)) {
        stopRightCameraGesture(event);
        return;
      }
      if (insideHint(event.target)) {
        block(event);
        lastPoint = null;
        hideOutline();
        return;
      }
      block(event);
      queueHover(event.clientX, event.clientY);
    });
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      listen(win, type, event => {
        // The explicit Cancel button keeps its native press/click sequence; its click is
        // still intercepted below before it can reach any Foundry/Journalinator handler.
        if (insideCancel(event.target)) return;
        if (event.button === 2) {
          // Right mouse is Foundry's camera-pan gesture on the scene. Never cancel, block
          // or hide the canvas gesture; just drop any pending hover highlight.
          if (insideHint(event.target)) {
            block(event);
            return;
          }
          rightButtonDown = type === "pointerdown" || type === "mousedown";
          lastPoint = null;
          hideOutline();
          return;
        }
        block(event);
      });
    }
    for (const type of ["dblclick", "auxclick", "dragstart"]) {
      listen(win, type, event => block(event));
    }
    listen(win, "click", event => {
      block(event);
      if (event.button !== 0) return;
      if (insideCancel(event.target)) {
        cancel();
        return;
      }
      if (insideHint(event.target)) return;
      if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
          && pointerTargetsBoard(doc, overlay, canvas, event.clientX, event.clientY)) {
        const result = tokenAtClientPoint(canvas, event.clientX, event.clientY,
          { getTexture, baseHref });
        if (result?.path) {
          finish(result.path);
          return;
        }
      }
      showIneligible();
    });
    listen(win, "contextmenu", event => {
      // Suppress the browser/Foundry context menu without canceling the picker.
      block(event);
    });
    listen(win, "wheel", event => block(event), { capture: true, passive: false });
    listen(win, "keydown", event => {
      block(event);
      if (event.key === "Escape") cancel();
      else if (insideCancel(event.target)
          && (event.key === "Enter" || event.key === " ")) cancel();
    });
    teardownHookId = hooks?.on?.("canvasTearDown", cancel) ?? null;
  } catch {
    finish(null);
  }
  return promise;
}

// Exposed for focused unit/integration tests of the pure pieces.
export const __tokenPickerInternals = Object.freeze({
  actualMeshResource,
  normalizedHttpUrl,
  queryStringsCompatible,
  runtimeBaseHref,
  usableCanvas,
  tokenClientBounds
});
