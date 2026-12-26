import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", {
  pretendToBeVisual: true,
  url: "http://localhost/"
});
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "Range", "NodeFilter"
]) {
  if (dom.window[key] !== undefined) globalThis[key] = dom.window[key];
}
globalThis.location = dom.window.location;

const { resolveTokenArtPath, tokenAtClientPoint, pickTokenArt } =
  await import("../scripts/token-picker.mjs");

const BASE = "http://localhost/";
const SCENE = { id: "scene1" };
const LEVEL = { id: "level1" };

function makeBaseTexture(path, { tagName = "IMG", src = null } = {}) {
  const absolute = src ?? new URL(path, BASE).href;
  const source = tagName === null ? undefined : { tagName, currentSrc: absolute, src: absolute };
  return {
    valid: true,
    destroyed: false,
    resource: { src: absolute, source }
  };
}

function makeTexture(baseTexture) {
  return { valid: true, destroyed: false, baseTexture };
}

function makeCache(entries) {
  const textures = new Map();
  const bases = new Map();
  for (const [path, options] of Object.entries(entries)) {
    const base = makeBaseTexture(path, options);
    bases.set(path, base);
    textures.set(path, makeTexture(base));
  }
  const getTexture = path => textures.get(path) ?? null;
  return { textures, bases, getTexture };
}

function makeToken({
  docSrc = "worlds/w/art.webp",
  ringEnabled = false,
  subjectSrc = undefined,
  actualSrc = docSrc,
  cache = null,
  ...overrides
} = {}) {
  const cacheData = cache ?? makeCache({ [docSrc]: {} });
  const actualBase = overrides.actualBase
    ?? (overrides.actualOptions
      ? makeBaseTexture(actualSrc, overrides.actualOptions)
      : cacheData.bases.get(actualSrc) ?? makeBaseTexture(actualSrc));
  const mesh = {
    visible: overrides.meshVisible ?? true,
    renderable: overrides.meshRenderable ?? true,
    destroyed: false,
    alpha: 1,
    worldAlpha: 1,
    filters: [],
    texture: makeTexture(actualBase),
    canvasBounds: { x: 10, y: 10, width: 100, height: 100 },
    containsCanvasPoint: () => true,
    ...(overrides.mesh ?? {})
  };
  const document = {
    documentName: "Token",
    parent: SCENE,
    level: LEVEL.id,
    texture: { src: docSrc },
    ring: {
      enabled: ringEnabled,
      subject: {
        texture: subjectSrc !== undefined ? subjectSrc : (ringEnabled ? docSrc : undefined)
      }
    },
    hidden: false,
    isSecret: false,
    disposition: 0,
    alpha: 1,
    ...(overrides.document ?? {})
  };
  const token = {
    document,
    mesh,
    visible: overrides.visible ?? true,
    renderable: overrides.renderable ?? true,
    alpha: overrides.alpha ?? 1,
    isVisible: overrides.isVisible ?? true,
    isPreview: overrides.isPreview ?? false,
    _previewType: overrides.previewType ?? null,
    _original: overrides.original ?? null,
    hasPreview: overrides.hasPreview ?? false,
    isDragged: overrides.isDragged ?? false,
    detectionFilter: overrides.detectionFilter ?? null,
    isFilteredOut: overrides.isFilteredOut ?? false,
    animationContexts: new Map(Array.from({ length: overrides.animations ?? 0 }, (_, i) => [i, {}])),
    effects: { overlay: overrides.overlay ?? null },
    bounds: { x: 10, y: 10, width: 100, height: 100 },
    actor: overrides.actor ?? null,
    ...overrides.token
  };
  token.mesh = mesh;
  mesh.object = token;
  return { token, mesh, document, cache: cacheData, getTexture: cacheData.getTexture };
}

function canvasFor(tokens, { point = { x: 10, y: 10 }, topObjects = null } = {}) {
  const meshes = topObjects ?? tokens.map(item => item.mesh ?? item);
  const placeables = tokens.map(item => item.token ?? item);
  return {
    ready: true,
    scene: SCENE,
    level: LEVEL,
    dimensions: { rect: { contains: () => true } },
    canvasCoordinatesFromClient: ({ x, y }) => ({ x: x - 100, y: y - 100 }),
    clientCoordinatesFromCanvas: ({ x, y }) => ({ x: x + 100, y: y + 100 }),
    tokens: { placeables },
    primary: {
      quadtree: {
        getObjects: () => new Set(meshes)
      }
    },
    point
  };
}

function hintText(doc = document) {
  return doc.querySelector(".jn-token-pick-hint-text")?.textContent ?? null;
}

test("standard visible token resolves its prepared texture path, never actor/prototype art", () => {
  const world = makeToken({
    actor: {
      img: "worlds/actor.png",
      prototypeToken: { texture: { src: "worlds/prototype.png" } }
    }
  });
  world.document._source = { texture: { src: "worlds/source.png" } };
  const path = resolveTokenArtPath(world.token, {
    canvas: canvasFor([world]), getTexture: world.getTexture, baseHref: BASE
  });
  assert.equal(path, "worlds/w/art.webp");
});

test("enabled ring returns the loaded subject texture path, not its decorations", () => {
  const world = makeToken({
    docSrc: "tokens/base.webp",
    ringEnabled: true,
    subjectSrc: "tokens/ring-subject.webp",
    actualSrc: "tokens/ring-subject.webp",
    cache: makeCache({ "tokens/base.webp": {}, "tokens/ring-subject.webp": {} })
  });
  assert.equal(resolveTokenArtPath(world.token, {
    canvas: canvasFor([world]), getTexture: world.getTexture, baseHref: BASE
  }), "tokens/ring-subject.webp");
});

test("inferred ring subject equal to base, disabled ring and failed subject fallback all follow the mesh", () => {
  const inferred = makeToken({ docSrc: "tokens/base.webp", ringEnabled: true });
  assert.equal(resolveTokenArtPath(inferred.token, {
    canvas: canvasFor([inferred]), getTexture: inferred.getTexture, baseHref: BASE
  }), "tokens/base.webp");

  const disabled = makeToken({
    docSrc: "tokens/base.webp",
    ringEnabled: false,
    subjectSrc: "tokens/ring-subject.webp",
    actualSrc: "tokens/base.webp",
    cache: makeCache({ "tokens/base.webp": {}, "tokens/ring-subject.webp": {} })
  });
  assert.equal(resolveTokenArtPath(disabled.token, {
    canvas: canvasFor([disabled]), getTexture: disabled.getTexture, baseHref: BASE
  }), "tokens/base.webp");

  const subjectFailed = makeToken({
    docSrc: "tokens/base.webp",
    ringEnabled: true,
    subjectSrc: "tokens/missing-subject.webp",
    actualSrc: "tokens/base.webp",
    cache: makeCache({ "tokens/base.webp": {} })
  });
  assert.equal(resolveTokenArtPath(subjectFailed.token, {
    canvas: canvasFor([subjectFailed]), getTexture: subjectFailed.getTexture, baseHref: BASE
  }), "tokens/base.webp");
});

test("prepared ActiveEffect overrides win while raw _source and missing/fallback textures fail closed", () => {
  const disguised = makeToken({
    docSrc: "tokens/disguise.webp",
    subjectSrc: "tokens/disguise-rack.webp",
    ringEnabled: true,
    actualSrc: "tokens/disguise.webp",
    cache: makeCache({ "tokens/disguise.webp": {} })
  });
  disguised.document._source = { texture: { src: "tokens/original.webp" } };
  assert.equal(resolveTokenArtPath(disguised.token, {
    canvas: canvasFor([disguised]), getTexture: disguised.getTexture, baseHref: BASE
  }), "tokens/disguise.webp");

  const missing = makeToken({
    docSrc: "tokens/missing.webp",
    actualSrc: "icons/svg/mystery-man.svg",
    cache: makeCache({})
  });
  assert.equal(resolveTokenArtPath(missing.token, {
    canvas: canvasFor([missing]), getTexture: missing.getTexture, baseHref: BASE
  }), null, "default fallback texture does not verify the requested path");

  const mismatch = makeToken({ docSrc: "tokens/requested.webp" });
  mismatch.mesh.texture.baseTexture.resource.src = "http://localhost/tokens/other.webp";
  assert.equal(resolveTokenArtPath(mismatch.token, {
    canvas: canvasFor([mismatch]), getTexture: mismatch.getTexture, baseHref: BASE
  }), null, "resolved resource URL must match the candidate path");
});

test("visibility, secrecy, detection, previews, levels and unsupported effects fail closed", () => {
  const cases = [
    ["hidden", { document: { hidden: true } }],
    ["secret flag", { document: { isSecret: true } }],
    ["secret disposition", { document: { disposition: -2 } }],
    ["not visible", { isVisible: false }],
    ["filtered out", { isFilteredOut: true }],
    ["detection only", { detectionFilter: { id: "detect" } }],
    ["preview", { isPreview: true }],
    ["config preview", { previewType: "config" }],
    ["original preview", { original: {} }],
    ["has preview", { hasPreview: true }],
    ["wrong level", { document: { level: "level2" } }],
    ["wrong scene", { document: { parent: { id: "otherScene" } } }],
    ["alpha zero", { document: { alpha: 0 } }],
    ["mesh hidden", { meshVisible: false }],
    ["mesh not renderable", { meshRenderable: false }],
    ["transition/filter", { mesh: { filters: [{ enabled: true }] } }],
    ["animation", { animations: 1 }],
    ["overlay effect", { overlay: { id: "overlay" } }]
  ];
  for (const [name, overrides] of cases) {
    const world = makeToken(overrides);
    assert.equal(resolveTokenArtPath(world.token, {
      canvas: canvasFor([world]), getTexture: world.getTexture, baseHref: BASE
    }), null, name);
  }

  const video = makeToken();
  video.mesh.texture.baseTexture.resource.source = { tagName: "VIDEO" };
  assert.equal(resolveTokenArtPath(video.token, {
    canvas: canvasFor([video]), getTexture: video.getTexture, baseHref: BASE
  }), null, "video resources are not static Markdown images");

  const blob = makeToken();
  blob.mesh.texture.baseTexture.resource.src = "blob:http://localhost/123";
  assert.equal(resolveTokenArtPath(blob.token, {
    canvas: canvasFor([blob]), getTexture: blob.getTexture, baseHref: BASE
  }), null, "generated blob resources are not persistent paths");

  const unsafe = makeToken({ docSrc: "/home/me/photo.png", actualSrc: "/home/me/photo.png" });
  assert.equal(resolveTokenArtPath(unsafe.token, {
    canvas: canvasFor([unsafe]), getTexture: unsafe.getTexture, baseHref: BASE
  }), null, "OS paths are rejected");

  const virtual = makeToken({ docSrc: "#sceneTexture", actualSrc: "#sceneTexture" });
  assert.equal(resolveTokenArtPath(virtual.token, {
    canvas: canvasFor([virtual]), getTexture: virtual.getTexture, baseHref: BASE
  }), null, "virtual texture tokens are rejected");
});

test("verified static SVG canvas resources are accepted while anonymous/non-SVG canvases fail", () => {
  const svg = makeToken({ docSrc: "icons/svg/skull.svg", ringEnabled: true });
  svg.mesh.texture.baseTexture.resource.source = { tagName: "CANVAS" };
  assert.equal(resolveTokenArtPath(svg.token, {
    canvas: canvasFor([svg]), getTexture: svg.getTexture, baseHref: BASE
  }), "icons/svg/skull.svg", "valid static SVG CANVAS resource with exact source and base match");

  const pngCanvas = makeToken({ docSrc: "tokens/art.webp" });
  pngCanvas.mesh.texture.baseTexture.resource.source = { tagName: "CANVAS" };
  assert.equal(resolveTokenArtPath(pngCanvas.token, {
    canvas: canvasFor([pngCanvas]), getTexture: pngCanvas.getTexture, baseHref: BASE
  }), null, "CANVAS is not accepted for non-SVG artwork");

  const anonymous = makeToken({ docSrc: "icons/svg/skull.svg" });
  anonymous.mesh.texture.baseTexture.resource.source = { tagName: "CANVAS" };
  delete anonymous.mesh.texture.baseTexture.resource.src;
  assert.equal(resolveTokenArtPath(anonymous.token, {
    canvas: canvasFor([anonymous]), getTexture: anonymous.getTexture, baseHref: BASE
  }), null, "anonymous canvas without resource.src is rejected");

  const blobCanvas = makeToken({ docSrc: "icons/svg/skull.svg" });
  blobCanvas.mesh.texture.baseTexture.resource.source = { tagName: "CANVAS" };
  blobCanvas.mesh.texture.baseTexture.resource.src = "blob:http://localhost/skull.svg";
  assert.equal(resolveTokenArtPath(blobCanvas.token, {
    canvas: canvasFor([blobCanvas]), getTexture: blobCanvas.getTexture, baseHref: BASE
  }), null, "blob-backed SVG canvas is rejected");
});

test("query string differences are rejected unless they are the known Foundry cache buster", () => {
  const safeRetry = makeToken({ docSrc: "worlds/w/art.webp" });
  safeRetry.mesh.texture.baseTexture.resource.src =
    "http://localhost/worlds/w/art.webp?cors-retry=123456";
  assert.equal(resolveTokenArtPath(safeRetry.token, {
    canvas: canvasFor([safeRetry]), getTexture: safeRetry.getTexture, baseHref: BASE
  }), "worlds/w/art.webp", "known cors-retry cache buster is tolerated");

  const wrongQuery = makeToken({ docSrc: "worlds/w/art.webp" });
  wrongQuery.mesh.texture.baseTexture.resource.src =
    "http://localhost/worlds/w/art.webp?v=other";
  assert.equal(resolveTokenArtPath(wrongQuery.token, {
    canvas: canvasFor([wrongQuery]), getTexture: wrongQuery.getTexture, baseHref: BASE
  }), null, "ambiguous query difference is rejected");

  const queried = makeToken({ docSrc: "worlds/w/art.webp?v=1" });
  queried.mesh.texture.baseTexture.resource.src =
    "http://localhost/worlds/w/art.webp?v=1&cors-retry=999";
  assert.equal(resolveTokenArtPath(queried.token, {
    canvas: canvasFor([queried]), getTexture: queried.getTexture, baseHref: BASE
  }), "worlds/w/art.webp?v=1", "cors-retry addition keeps an existing query intact");

  const changedQueried = makeToken({ docSrc: "worlds/w/art.webp?v=1" });
  changedQueried.mesh.texture.baseTexture.resource.src =
    "http://localhost/worlds/w/art.webp?v=2&cors-retry=999";
  assert.equal(resolveTokenArtPath(changedQueried.token, {
    canvas: canvasFor([changedQueried]), getTexture: changedQueried.getTexture, baseHref: BASE
  }), null, "changed candidate query is rejected even with cache buster");
});

test("hit testing uses canvas coordinates, topmost primary object and never falls through", () => {
  const lower = makeToken({ docSrc: "tokens/lower.webp" });
  const canvas = canvasFor([lower]);
  const hit = tokenAtClientPoint(canvas, 110, 110, {
    getTexture: lower.getTexture, baseHref: BASE
  });
  assert.equal(hit.path, "tokens/lower.webp");
  assert.equal(hit.eligible, true);
  assert.ok(hit.bounds && hit.bounds.left === 110 && hit.bounds.top === 110);

  const cutout = makeToken({ docSrc: "tokens/hidden-cutout.webp" });
  cutout.mesh.filters = [];
  const overlay = {
    visible: true,
    renderable: true,
    sortLayer: 1000,
    containsCanvasPoint: () => true,
    object: null
  };
  const blocked = tokenAtClientPoint(canvasFor([cutout], { topObjects: [cutout.mesh, overlay] }),
    110, 110, { getTexture: cutout.getTexture, baseHref: BASE });
  assert.equal(blocked.path, null);
  assert.equal(blocked.foreground, true, "a foreground tile/drawing blocks the token beneath");

  const ineligible = makeToken({ docSrc: "tokens/secret.webp", document: { hidden: true } });
  const noFallthrough = tokenAtClientPoint(
    canvasFor([lower, ineligible], { topObjects: [lower.mesh, ineligible.mesh] }),
    110, 110, { getTexture: path => lower.getTexture(path) ?? ineligible.getTexture(path), baseHref: BASE }
  );
  assert.equal(noFallthrough.path, null);
  assert.equal(noFallthrough.foreground, true);
  assert.equal(noFallthrough.eligible, false);
});

test("picker hides only Journalinator, shows the hint and captures full click/release gestures", async () => {
  document.body.replaceChildren();
  const textarea = document.createElement("textarea");
  textarea.value = "unsaved draft";
  textarea.setSelectionRange(2, 5);
  document.body.append(textarea);
  textarea.focus();
  const hide = document.createElement("div");
  hide.id = "journalinator-app";
  document.body.append(hide);

  const world = makeToken({ docSrc: "tokens/pick.webp" });
  const canvas = canvasFor([world]);
  const canvasClicked = [];
  const canvasElement = document.createElement("canvas");
  canvasElement.addEventListener("pointerdown", () => canvasClicked.push("pointerdown"));
  canvasElement.addEventListener("pointerup", () => canvasClicked.push("pointerup"));
  canvasElement.addEventListener("click", () => canvasClicked.push("click"));
  document.body.append(canvasElement);

  const pending = pickTokenArt({
    canvas, hideElement: hide, doc: document, win: window,
    getTexture: world.getTexture, baseHref: BASE
  });
  assert.equal(hide.classList.contains("jn-token-picking"), true);
  assert.ok(document.querySelector(".jn-token-pick-overlay"));
  assert.equal(hintText(), "Click a token to add its artwork · Esc to cancel");
  assert.equal(document.querySelector(".jn-token-pick-cancel").textContent, "Cancel");

  for (const type of ["pointerdown", "pointerup", "click"]) {
    const event = new MouseEvent(type, {
      bubbles: true, cancelable: true, button: 0, clientX: 110, clientY: 110
    });
    canvasElement.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true, `${type} is intercepted`);
  }
  assert.equal(await pending, "tokens/pick.webp");
  assert.deepEqual(canvasClicked, [], "Foundry canvas listeners never see the gesture");
  assert.equal(hide.classList.contains("jn-token-picking"), false);
  assert.equal(document.querySelector(".jn-token-pick-overlay"), null);
  assert.equal(document.activeElement, textarea);
  assert.deepEqual([textarea.selectionStart, textarea.selectionEnd], [2, 5]);
});

test("ineligible hits stay picking with generic feedback; Esc and Cancel clean up", async () => {
  document.body.replaceChildren();
  const textarea = document.createElement("textarea");
  textarea.value = "keyboard draft";
  textarea.setSelectionRange(2, 4);
  document.body.append(textarea);
  textarea.focus();
  const hide = document.createElement("div");
  document.body.append(hide);
  const world = makeToken({ docSrc: "tokens/hidden.webp", document: { hidden: true } });
  const canvas = canvasFor([world]);

  const pending = pickTokenArt({
    canvas, hideElement: hide, getTexture: world.getTexture, baseHref: BASE
  });
  window.dispatchEvent(new MouseEvent("click", {
    bubbles: true, cancelable: true, button: 0, clientX: 110, clientY: 110
  }));
  assert.equal(hintText(), "That token's artwork can't be added.");
  assert.equal(document.querySelector(".jn-token-pick-overlay") !== null, true);
  window.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Escape", bubbles: true, cancelable: true
  }));
  assert.equal(await pending, null);
  assert.equal(hide.classList.contains("jn-token-picking"), false);
  assert.equal(document.querySelector(".jn-token-pick-overlay"), null);
  assert.equal(document.activeElement, textarea, "Escape restores the original editor field");
  assert.deepEqual([textarea.selectionStart, textarea.selectionEnd], [2, 4]);

  const cancelPending = pickTokenArt({
    canvas, hideElement: hide, getTexture: world.getTexture, baseHref: BASE
  });
  document.querySelector(".jn-token-pick-cancel").click();
  assert.equal(await cancelPending, null);
  assert.equal(document.querySelector(".jn-token-pick-overlay"), null);
  assert.equal(document.activeElement, textarea);
  assert.deepEqual([textarea.selectionStart, textarea.selectionEnd], [2, 4]);

  const rightPending = pickTokenArt({
    canvas, hideElement: hide, getTexture: world.getTexture, baseHref: BASE
  });
  const contextMenu = new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, button: 2, clientX: 110, clientY: 110
  });
  window.dispatchEvent(contextMenu);
  assert.equal(contextMenu.defaultPrevented, true, "browser context menu is suppressed");
  assert.ok(document.querySelector(".jn-token-pick-overlay"),
    "right click no longer cancels the picker");
  window.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Escape", bubbles: true, cancelable: true
  }));
  assert.equal(await rightPending, null);
  assert.equal(document.querySelector(".jn-token-pick-overlay"), null);
  assert.equal(document.activeElement, textarea);
});

test("right-button drag passes through to the Foundry canvas for camera panning without canceling", async () => {
  document.body.replaceChildren();
  const textarea = document.createElement("textarea");
  textarea.value = "panning draft";
  textarea.setSelectionRange(1, 3);
  document.body.append(textarea);
  textarea.focus();
  const hide = document.createElement("div");
  document.body.append(hide);

  const world = makeToken({ docSrc: "tokens/pan.webp" });
  const canvas = canvasFor([world]);
  const canvasElement = document.createElement("canvas");
  const canvasSeen = [];
  for (const type of ["pointerdown", "mousedown", "pointermove", "mousemove",
    "pointerup", "mouseup"]) {
    canvasElement.addEventListener(type, () => canvasSeen.push(type));
  }
  document.body.append(canvasElement);

  const pending = pickTokenArt({
    canvas, hideElement: hide, doc: document, win: window,
    getTexture: world.getTexture, baseHref: BASE
  });
  const outline = document.querySelector(".jn-token-pick-outline");

  const rightDragEvents = [
    new MouseEvent("pointerdown", {
      bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: 110, clientY: 110
    }),
    new MouseEvent("mousedown", {
      bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: 110, clientY: 110
    }),
    new MouseEvent("pointermove", {
      bubbles: true, cancelable: true, buttons: 2, clientX: 130, clientY: 140
    }),
    new MouseEvent("mousemove", {
      bubbles: true, cancelable: true, buttons: 2, clientX: 150, clientY: 160
    }),
    new MouseEvent("pointerup", {
      bubbles: true, cancelable: true, button: 2, buttons: 0, clientX: 150, clientY: 160
    }),
    new MouseEvent("mouseup", {
      bubbles: true, cancelable: true, button: 2, buttons: 0, clientX: 150, clientY: 160
    }),
    new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, button: 2, buttons: 0, clientX: 150, clientY: 160
    })
  ];
  for (const event of rightDragEvents) {
    canvasElement.dispatchEvent(event);
  }
  assert.deepEqual(canvasSeen, [
    "pointerdown", "mousedown", "pointermove", "mousemove", "pointerup", "mouseup"
  ], "Foundry's canvas receives the full right-button camera gesture");
  assert.equal(rightDragEvents.some(event => event.defaultPrevented), true,
    "only the context menu is suppressed");
  assert.equal(rightDragEvents.slice(0, -1).some(event => event.defaultPrevented), false,
    "pan events are not blocked");
  assert.equal(outline.hidden, true, "the hover outline hides during camera panning");
  assert.ok(document.querySelector(".jn-token-pick-overlay"),
    "the picker stays open after right-click camera movement");
  assert.equal(document.activeElement, textarea);

  window.dispatchEvent(new MouseEvent("click", {
    bubbles: true, cancelable: true, button: 0, clientX: 110, clientY: 110
  }));
  assert.equal(await pending, "tokens/pan.webp");
  assert.equal(hide.classList.contains("jn-token-picking"), false);
  assert.equal(document.querySelector(".jn-token-pick-overlay"), null);
});

test("foreground DOM UI blocks token hover and click-through until the board canvas is first below overlay", async () => {
  document.body.replaceChildren();
  const board = document.createElement("canvas");
  const foreground = document.createElement("div");
  let foregroundActive = true;
  let overlay = null;
  const original = document.elementsFromPoint;
  document.elementsFromPoint = () => [overlay, ...(foregroundActive ? [foreground] : []), board];
  try {
    const world = makeToken({ docSrc: "tokens/dom-guard.webp" });
    const canvas = canvasFor([world]);
    canvas.app = { view: board };
    const pending = pickTokenArt({
      canvas, doc: document, win: window,
      getTexture: world.getTexture, baseHref: BASE
    });
    overlay = document.querySelector(".jn-token-pick-overlay");
    const outline = document.querySelector(".jn-token-pick-outline");
    assert.ok(overlay);
    assert.ok(outline);

    window.dispatchEvent(new MouseEvent("pointermove", {
      bubbles: true, cancelable: true, clientX: 110, clientY: 110
    }));
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(outline.hidden, true, "foreground Foundry UI suppresses the hover outline");

    let resolved = false;
    pending.then(() => { resolved = true; });
    window.dispatchEvent(new MouseEvent("click", {
      bubbles: true, cancelable: true, button: 0, clientX: 110, clientY: 110
    }));
    await Promise.resolve();
    assert.equal(resolved, false, "click cannot pick a token through foreground DOM UI");
    assert.equal(hintText(), "That token's artwork can't be added.");
    assert.ok(document.querySelector(".jn-token-pick-overlay"), "picker stays active");

    foregroundActive = false;
    window.dispatchEvent(new MouseEvent("pointermove", {
      bubbles: true, cancelable: true, clientX: 110, clientY: 110
    }));
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(outline.hidden, false, "eligible hover outline appears when board is unobstructed");
    assert.equal(outline.style.display, "block");

    window.dispatchEvent(new MouseEvent("click", {
      bubbles: true, cancelable: true, button: 0, clientX: 110, clientY: 110
    }));
    assert.equal(await pending, "tokens/dom-guard.webp");
    assert.equal(document.querySelector(".jn-token-pick-overlay"), null);
  } finally {
    if (original === undefined) delete document.elementsFromPoint;
    else document.elementsFromPoint = original;
  }
});

test("pointer guard stays permissive when elementsFromPoint is unavailable", async () => {
  document.body.replaceChildren();
  const original = document.elementsFromPoint;
  if (original !== undefined) delete document.elementsFromPoint;
  try {
    const board = document.createElement("canvas");
    const world = makeToken({ docSrc: "tokens/no-elements-from-point.webp" });
    const canvas = canvasFor([world]);
    canvas.app = { view: board };
    const pending = pickTokenArt({
      canvas, doc: document, win: window,
      getTexture: world.getTexture, baseHref: BASE
    });
    window.dispatchEvent(new MouseEvent("click", {
      bubbles: true, cancelable: true, button: 0, clientX: 110, clientY: 110
    }));
    assert.equal(await pending, "tokens/no-elements-from-point.webp");
  } finally {
    if (original !== undefined) document.elementsFromPoint = original;
  }
});

test("a repeated Camera+ request reuses the active picker instead of stacking overlays", async () => {
  document.body.replaceChildren();
  const world = makeToken({ docSrc: "tokens/singleton.webp" });
  const options = {
    canvas: canvasFor([world]), doc: document, win: window,
    getTexture: world.getTexture, baseHref: BASE
  };
  const first = pickTokenArt(options);
  const second = pickTokenArt(options);
  assert.strictEqual(second, first, "rapid clicks share one picker promise");
  assert.equal(document.querySelectorAll(".jn-token-pick-overlay").length, 1,
    "only one picker overlay is mounted");
  window.dispatchEvent(new MouseEvent("click", {
    bubbles: true, cancelable: true, button: 0, clientX: 110, clientY: 110
  }));
  assert.equal(await first, "tokens/singleton.webp");
  assert.equal(document.querySelector(".jn-token-pick-overlay"), null);

  const next = pickTokenArt(options);
  assert.notStrictEqual(next, first, "after cleanup a fresh picker can open");
  next.cancel();
  assert.equal(await next, null);
  assert.equal(document.querySelector(".jn-token-pick-overlay"), null);
});

test("no canvas gives a localized unavailable message, and scene teardown cancels the picker", async () => {
  const messages = [];
  const result = await pickTokenArt({
    canvas: null, doc: document, win: window,
    t: key => key === "JN.TokenPicker.NoCanvas" ? "No scene available" : key,
    notify: message => messages.push(message)
  });
  assert.equal(result, null);
  assert.deepEqual(messages, ["No scene available"]);

  const hookCalls = [];
  globalThis.Hooks = {
    on(name, fn) { hookCalls.push([name, fn]); return 7; },
    off(name, id) { hookCalls.push([`off:${name}`, id]); }
  };
  try {
    const hide = document.createElement("div");
    document.body.append(hide);
    const world = makeToken({ docSrc: "tokens/teardown.webp" });
    const pending = pickTokenArt({
      canvas: canvasFor([world]), hideElement: hide,
      getTexture: world.getTexture, baseHref: BASE
    });
    const installed = hookCalls.find(entry => entry[0] === "canvasTearDown");
    assert.ok(installed, "scene teardown hook is registered while picking");
    installed[1]();
    assert.equal(await pending, null);
    assert.equal(document.querySelector(".jn-token-pick-overlay"), null);
    assert.equal(hide.classList.contains("jn-token-picking"), false);
    assert.ok(hookCalls.some(entry => entry[0] === "off:canvasTearDown" && entry[1] === 7));
  } finally {
    delete globalThis.Hooks;
  }
});
