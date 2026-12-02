/**
 * Stage 2 background paint adapter and canvas integration.
 *
 * Layers are painted from the real detached renderer into a detached jsdom element. The canvas
 * cases use the existing fake Foundry harness and a stub appearance facade: no live world, no
 * image loading and no Foundry process.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { paintBackground } = await import("../scripts/app/background-painter.mjs");
const { backgroundGeometry, renderBackground } = await import("../scripts/appearance/render/background.mjs");
const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");

const gm = makeUser("GM00000000000001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
foundry.utils.cleanHTML = html => html;
foundry.applications = { api: { DialogV2: { confirm: async () => true, wait: async () => null } } };
const socket = await import("../scripts/socket.mjs");
socket.registerSocket();
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");

const VIEW = Object.freeze({ width: 800, height: 600, panX: 0, panY: 0, zoom: 1 });

function asset(src, width = null, height = null) {
  const ref = { src, status: "ready" };
  if (width != null) ref.width = width;
  if (height != null) ref.height = height;
  return ref;
}

function paint(appearance, viewport = VIEW) {
  const container = document.createElement("div");
  const handle = paintBackground(container, renderBackground({ appearance, viewport }));
  return { container, handle };
}

function layer(container, key) {
  return container.querySelector(`[data-jn-bg-layer="${key}"]`);
}

function keys(container) {
  return [...container.querySelectorAll("[data-jn-bg-layer]")]
    .map(node => node.getAttribute("data-jn-bg-layer"));
}

const FRAME_ASSET = name => ({ src: `frames/${name}.png`, status: "ready" });

test("commands paint in fixed order and frame layers sit above lighting", () => {
  const appearance = {
    color: "#1a1a1a",
    texture: {
      enabled: true,
      asset: asset("textures/cork.png", 256, 128),
      tileSize: { width: 256, height: 128 },
      scale: 1,
      strength: 0.5,
      tintable: false
    },
    picture: {
      enabled: true,
      asset: asset("art/picture.png", 400, 300),
      mode: "cover",
      scale: 1,
      crop: { x: 0.5, y: 0.5 },
      tint: null,
      brightness: 1,
      textureOverlay: true
    },
    lighting: {
      enabled: true,
      highlight: true,
      vignette: { color: "#080400", strength: 0.55, start: 0.38, end: 1 }
    },
    frame: {
      enabled: true,
      cornerOwner: "horizontal",
      edges: {
        top: { type: "solid", thickness: 6, color: "#222222" },
        right: { type: "empty", thickness: 0 },
        bottom: { type: "solid", thickness: 4, color: "#333333" },
        left: { type: "empty", thickness: 0 }
      },
      corners: { tl: FRAME_ASSET("tl") }
    }
  };

  const { container } = paint(appearance);
  assert.deepEqual(keys(container), [
    "texture", "picture", "picture-texture", "lighting", "frame:top", "frame:bottom", "frame:tl"
  ]);
  assert.equal(container.style.backgroundColor, "rgb(26, 26, 26)");

  const zIndexes = keys(container).map(key => Number(layer(container, key).style.zIndex));
  assert.deepEqual(zIndexes, [...zIndexes].sort((left, right) => left - right));
  const lightingZ = Number(layer(container, "lighting").style.zIndex);
  for (const key of keys(container).filter(entry => entry.startsWith("frame:"))) {
    assert.ok(Number(layer(container, key).style.zIndex) > lightingZ, `${key} is above lighting`);
  }
  const order = [...container.children];
  assert.ok(order.indexOf(layer(container, "lighting")) < order.indexOf(layer(container, "frame:top")));
});

test("tinted texture uses mask tiling and updates pan/zoom in place", () => {
  const appearance = {
    color: "#1a1a1a",
    texture: {
      enabled: true,
      asset: asset("textures/cork.png", 256, 128),
      tileSize: { width: 256, height: 128 },
      scale: 2,
      strength: 0.4,
      tintable: true
    }
  };
  const { container, handle } = paint(appearance, { ...VIEW, panX: 50, panY: 20 });
  const node = layer(container, "texture");
  assert.ok(node);
  assert.equal(node.style.getPropertyValue("mask-image"), 'url("textures/cork.png")');
  assert.equal(node.style.getPropertyValue("mask-size"), "512px 256px");
  assert.equal(node.style.getPropertyValue("mask-repeat"), "repeat");
  assert.equal(node.style.getPropertyValue("mask-position"), "50px 20px");
  assert.equal(node.style.backgroundPosition, "50px 20px");
  assert.equal(node.style.backgroundSize, "512px 256px");
  assert.equal(node.style.backgroundColor, "rgb(26, 26, 26)");
  assert.equal(node.style.opacity, "0.4");

  handle.update(renderBackground({
    appearance,
    viewport: { ...VIEW, panX: 512 + 50, panY: 256 + 20, zoom: 2 }
  }));
  assert.equal(container.querySelectorAll("[data-jn-bg-layer]").length, 1);
  assert.equal(layer(container, "texture"), node, "pan/zoom reuses the same node");
  assert.equal(node.style.getPropertyValue("mask-size"), "1024px 512px");
  assert.equal(node.style.getPropertyValue("mask-position"), "100px 40px");
});

test("picture tiles repeat with scaled geometry and cover ignores pan", () => {
  const tiled = {
    color: "#000000",
    picture: {
      enabled: true,
      asset: asset("art/tile.png", 400, 300),
      mode: "tile",
      scale: 1,
      crop: { x: 0.5, y: 0.5 },
      tint: null,
      brightness: 1,
      textureOverlay: false
    }
  };
  const first = paint(tiled, { ...VIEW, panX: 30, panY: 40, zoom: 2 });
  const picture = layer(first.container, "picture");
  assert.ok(picture);
  assert.equal(picture.style.backgroundRepeat, "repeat");
  assert.equal(picture.style.backgroundSize, "800px 600px");
  assert.equal(picture.style.backgroundPosition, "60px 80px");

  first.handle.update(renderBackground({
    appearance: tiled,
    viewport: { ...VIEW, panX: 830, panY: 640, zoom: 2 }
  }));
  assert.equal(layer(first.container, "picture"), picture);
  assert.equal(picture.style.backgroundPosition, "60px 80px", "whole tiles leave the phase unchanged");

  const covered = {
    color: "#000000",
    picture: {
      enabled: true,
      asset: asset("art/cover.png", 400, 400),
      mode: "cover",
      scale: 0.25,
      crop: { x: 0.25, y: 0.75 },
      tint: "#ff0000",
      brightness: 0.8,
      textureOverlay: false
    }
  };
  const cover = paint(covered, { ...VIEW, width: 1000, height: 500, panX: 0, panY: 0 });
  const coverNode = layer(cover.container, "picture");
  assert.equal(coverNode.style.backgroundRepeat, "no-repeat");
  assert.equal(coverNode.style.backgroundSize, "1000px 1000px");
  assert.equal(coverNode.style.backgroundPosition, "0px -375px");
  assert.equal(coverNode.style.filter, "brightness(0.8)");
  const tint = coverNode.querySelector("[data-jn-bg-tint]");
  assert.ok(tint);
  assert.equal(tint.style.mixBlendMode, "multiply");
  assert.equal(tint.style.backgroundColor, "rgb(255, 0, 0)");

  cover.handle.update(renderBackground({
    appearance: covered,
    viewport: { ...VIEW, width: 1000, height: 500, panX: 99999, panY: -77777, zoom: 3 }
  }));
  assert.equal(layer(cover.container, "picture"), coverNode);
  assert.equal(coverNode.style.backgroundPosition, "0px -375px", "cover ignores pan");
  assert.equal(coverNode.style.backgroundSize, "1000px 1000px", "cover ignores zoom");

  const disabled = paint({
    color: "#000000",
    picture: { enabled: false, asset: null, mode: "cover" }
  });
  assert.equal(layer(disabled.container, "picture"), null);
  const pending = paint({
    color: "#000000",
    picture: { enabled: true, asset: asset("art/pending.png"), mode: "cover" }
  });
  assert.equal(layer(pending.container, "picture"), null, "pending dimensions stay renderer-owned");
});

test("frame edges and corners use renderer boxes, ownership and image fit", () => {
  const appearance = {
    color: "#101010",
    frame: {
      enabled: true,
      cornerOwner: "horizontal",
      edges: {
        top: { type: "solid", thickness: 10, color: "#224466" },
        right: { type: "image", thickness: 15, asset: FRAME_ASSET("right"), fit: "stretch" },
        bottom: { type: "image", thickness: 8, asset: FRAME_ASSET("bottom"), fit: "repeat" },
        left: { type: "image", thickness: 12, asset: FRAME_ASSET("left"), fit: "fit" }
      },
      corners: {
        tl: FRAME_ASSET("tl"), tr: FRAME_ASSET("tr"), bl: FRAME_ASSET("bl"), br: FRAME_ASSET("br")
      }
    }
  };
  const geometry = backgroundGeometry({ appearance, viewport: VIEW });
  const { container } = paint(appearance);

  for (const side of ["top", "right", "bottom", "left"]) {
    const box = geometry.frame.edges[side].box;
    const node = layer(container, `frame:${side}`);
    assert.ok(node, `${side} edge painted`);
    assert.equal(node.style.left, `${box.x}px`);
    assert.equal(node.style.top, `${box.y}px`);
    assert.equal(node.style.width, `${box.width}px`);
    assert.equal(node.style.height, `${box.height}px`);
  }
  assert.equal(layer(container, "frame:top").style.backgroundColor, "rgb(34, 68, 102)");
  const stretch = layer(container, "frame:right");
  assert.equal(stretch.style.backgroundSize, "100% 100%");
  assert.equal(stretch.style.backgroundRepeat, "no-repeat");
  const repeat = layer(container, "frame:bottom");
  assert.equal(repeat.style.backgroundSize, "auto 100%");
  assert.equal(repeat.style.backgroundRepeat, "repeat");
  const fit = layer(container, "frame:left");
  assert.equal(fit.style.backgroundSize, "contain");
  assert.equal(fit.style.backgroundRepeat, "no-repeat");
  assert.equal(fit.style.backgroundPosition, "center");

  for (const corner of ["tl", "tr", "bl", "br"]) {
    const box = geometry.frame.corners[corner].box;
    const node = layer(container, `frame:${corner}`);
    assert.ok(node, `${corner} corner painted`);
    assert.equal(node.style.left, `${box.x}px`);
    assert.equal(node.style.top, `${box.y}px`);
    assert.equal(node.style.width, `${box.width}px`);
    assert.equal(node.style.height, `${box.height}px`);
    assert.equal(node.style.backgroundSize, "contain");
    assert.equal(node.style.backgroundRepeat, "no-repeat");
    assert.match(node.style.backgroundImage, new RegExp(`frames/${corner}\\.png`));
  }
  // Horizontal owner: top/bottom span the full width, verticals are shortened.
  assert.equal(geometry.frame.edges.top.box.width, VIEW.width);
  assert.equal(geometry.frame.edges.left.box.height, VIEW.height - 18);

  const vertical = {
    ...appearance,
    frame: { ...appearance.frame, cornerOwner: "vertical" }
  };
  const verticalGeometry = backgroundGeometry({ appearance: vertical, viewport: VIEW });
  const verticalPaint = paint(vertical);
  assert.equal(verticalGeometry.frame.edges.left.box.height, VIEW.height);
  assert.equal(verticalGeometry.frame.edges.top.box.x, 12);
  assert.equal(verticalGeometry.frame.edges.top.box.width, VIEW.width - 27);
  assert.equal(layer(verticalPaint.container, "frame:top").style.left, "12px");
  assert.equal(layer(verticalPaint.container, "frame:top").style.width, `${VIEW.width - 27}px`);
});

test("lighting toggles only its own gradients and removes the node when disabled", () => {
  const appearance = {
    color: "#000000",
    lighting: {
      enabled: true,
      highlight: true,
      vignette: { color: "#080400", strength: 0.55, start: 0.38, end: 1 }
    }
  };
  const { container, handle } = paint(appearance);
  const node = layer(container, "lighting");
  assert.ok(node);
  assert.equal(node.dataset.jnBgHighlight, "on");
  assert.equal((node.style.backgroundImage.match(/radial-gradient/g) ?? []).length, 2);
  assert.match(node.style.backgroundImage, /rgba\(8, 4, 0, 0\.55\)/);
  assert.match(node.style.backgroundImage, /38%/);
  assert.match(node.style.backgroundImage, /100%/);

  handle.update(renderBackground({
    appearance: { ...appearance, lighting: { ...appearance.lighting, highlight: false } },
    viewport: VIEW
  }));
  assert.equal(layer(container, "lighting"), node);
  assert.equal(node.dataset.jnBgHighlight, "off");
  assert.equal((node.style.backgroundImage.match(/radial-gradient/g) ?? []).length, 1);
  assert.doesNotMatch(node.style.backgroundImage, /255, 225, 160/);

  handle.update(renderBackground({
    appearance: { ...appearance, lighting: { ...appearance.lighting, enabled: false } },
    viewport: VIEW
  }));
  assert.equal(layer(container, "lighting"), null);
});

test("every painted layer ignores input, including picture tint", () => {
  const { container } = paint({
    color: "#222222",
    texture: {
      enabled: true,
      asset: asset("textures/cork.png", 256, 256),
      tileSize: { width: 256, height: 256 },
      scale: 1,
      strength: 1,
      tintable: false
    },
    picture: {
      enabled: true,
      asset: asset("art/picture.png", 400, 300),
      mode: "cover",
      scale: 1,
      crop: { x: 0.5, y: 0.5 },
      tint: "#00ff00",
      brightness: 1,
      textureOverlay: true
    },
    lighting: { enabled: true, highlight: true, vignette: { color: "#080400", strength: 0.5, start: 0.4, end: 1 } },
    frame: {
      enabled: true,
      cornerOwner: "horizontal",
      edges: {
        top: { type: "solid", thickness: 5, color: "#333333" },
        right: { type: "empty", thickness: 0 },
        bottom: { type: "empty", thickness: 0 },
        left: { type: "empty", thickness: 0 }
      },
      corners: {}
    }
  });
  const painted = [...container.querySelectorAll("[data-jn-bg-layer], [data-jn-bg-tint]")];
  assert.ok(painted.length >= 5);
  assert.equal(container.style.pointerEvents, "none");
  for (const node of painted) assert.equal(node.style.pointerEvents, "none");
});

test("dispose removes owned nodes and restores the container background", () => {
  const container = document.createElement("div");
  container.style.backgroundColor = "#abcdef";
  const original = container.style.backgroundColor;
  const handle = paintBackground(container, renderBackground({
    appearance: {
      color: "#111111",
      texture: {
        enabled: true,
        asset: asset("textures/cork.png", 256, 256),
        tileSize: { width: 256, height: 256 },
        scale: 1,
        strength: 1,
        tintable: false
      },
      frame: {
        enabled: true,
        cornerOwner: "horizontal",
        edges: {
          top: { type: "solid", thickness: 4, color: "#444444" },
          right: { type: "empty", thickness: 0 },
          bottom: { type: "empty", thickness: 0 },
          left: { type: "empty", thickness: 0 }
        },
        corners: {}
      }
    },
    viewport: VIEW
  }));
  assert.ok(container.children.length > 0);
  assert.notEqual(container.style.backgroundColor, original);
  assert.equal(container.style.pointerEvents, "none");
  handle.dispose();
  assert.equal(container.children.length, 0);
  assert.equal(container.style.backgroundColor, original);
  assert.equal(container.style.pointerEvents, "");
  handle.dispose();
  assert.equal(container.children.length, 0);
});

test("canvas paints the supplied appearance and repaints pan/zoom in place", () => {
  const canvas = new JournalCanvas({
    onSelectNote() {},
    measure: ({ kind, text }) => kind === "text" ? String(text ?? "").length * 8 : 60
  });
  document.body.append(canvas.root);
  Object.defineProperty(canvas.root, "clientWidth", { configurable: true, get: () => 800 });
  Object.defineProperty(canvas.root, "clientHeight", { configurable: true, get: () => 600 });

  const background = canvas.root.querySelector(".jn-background");
  assert.ok(background);
  assert.equal(background.getAttribute("aria-hidden"), "true");
  assert.equal(canvas.canvasViewport.firstElementChild, background);
  assert.equal(background.nextElementSibling, canvas.world);
  assert.equal(background.parentElement, canvas.canvasViewport);
  assert.equal(canvas.world.contains(background), false);

  const calls = [];
  const commands = {
    commands: [
      { type: "fill", layer: "color", color: "#123456", box: { x: 0, y: 0, width: 800, height: 600 } },
      {
        type: "lighting",
        layer: "lighting",
        highlight: true,
        vignette: { color: "#080400", strength: 0.5, start: 0.4, end: 1 }
      }
    ],
    geometry: {},
    diagnostics: []
  };
  const facade = {
    renderers: {
      renderBackground(input) {
        calls.push(input);
        return commands;
      }
    }
  };
  const resolved = { color: "#123456" };

  canvas.setAppearance(facade, resolved);
  assert.equal(canvas.appearance, facade);
  assert.equal(canvas.backgroundAppearance, resolved);
  assert.equal(canvas.root.dataset.jnAppearance, "on");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].appearance, resolved);
  assert.deepEqual(calls[0].viewport, { width: 800, height: 600, panX: 0, panY: 0, zoom: 1 });
  assert.equal(background.style.backgroundColor, "rgb(18, 52, 86)");
  const lighting = background.querySelector('[data-jn-bg-layer="lighting"]');
  assert.ok(lighting);

  canvas.view.x = 25;
  canvas.view.y = -10;
  canvas.view.k = 2;
  canvas.setTheme({});
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].viewport, { width: 800, height: 600, panX: 12.5, panY: -5, zoom: 2 });
  assert.equal(background.querySelector('[data-jn-bg-layer="lighting"]'), lighting, "repaint reuses the node");
  assert.equal(background.querySelectorAll("[data-jn-bg-layer]").length, 1);

  canvas.setAppearance(null);
  assert.equal(canvas.appearance, null);
  assert.equal(canvas.backgroundAppearance, null);
  assert.equal(canvas.root.dataset.jnAppearance, undefined);
  assert.equal(canvas.backgroundPainter, null);
  assert.equal(background.children.length, 0);
  assert.equal(background.style.backgroundColor, "");
  assert.equal(canvas.root.style.getPropertyValue("--jn-board-zoom"), "2", "legacy transform vars survive");
  canvas.setTheme({ materials: { board: { size: 300 } } });
  assert.equal(calls.length, 2, "legacy path does not call the appearance renderer");

  // Teardown also disposes a live painter instead of leaving orphan nodes behind.
  canvas.setAppearance(facade, resolved);
  assert.equal(background.querySelectorAll("[data-jn-bg-layer]").length, 1);
  canvas.dispose();
  assert.equal(canvas.backgroundPainter, null);
  assert.equal(background.children.length, 0);

  canvas.setAppearance(facade, resolved);
  assert.equal(background.querySelectorAll("[data-jn-bg-layer]").length, 1);
  canvas.disconnectGeometry();
  assert.equal(canvas.backgroundPainter, null);
  assert.equal(background.children.length, 0);
  canvas.root.remove();

  // The private workspace constructs this same class, so the shared public path covers parity.
  assert.equal(typeof JournalCanvas.prototype.setAppearance, "function");
});

test("the private workspace canvas paints through the same appearance adapter", () => {
  const commands = {
    commands: [{ type: "fill", layer: "color", color: "#334455", box: { x: 0, y: 0, width: 1, height: 1 } }],
    geometry: {},
    diagnostics: []
  };
  const facade = { renderers: { renderBackground: () => commands } };
  const workspace = new PrivateWorkspace();
  workspace.canvas.setAppearance(facade, { color: "#334455" });
  assert.equal(workspace.canvas.root.dataset.jnAppearance, "on");
  assert.equal(workspace.canvas.backgroundLayer.style.backgroundColor, "rgb(51, 68, 85)");
  workspace.canvas.setAppearance(null);
  assert.equal(workspace.canvas.root.dataset.jnAppearance, undefined);
  workspace.canvas.root.remove();
});

test("failed texture, picture and frame assets are not painted", () => {
  const failed = src => ({ src, status: "failed" });
  const description = renderBackground({
    appearance: {
      color: "#1a1a1a",
      texture: {
        enabled: true, asset: failed("textures/broken.png"),
        tileSize: { width: 256, height: 128 }, scale: 1, strength: 1, tintable: false
      },
      picture: {
        enabled: true, asset: { src: "art/broken.png", status: "failed", width: 400, height: 300 },
        mode: "cover", scale: 1
      },
      lighting: { enabled: false },
      frame: {
        enabled: true, cornerOwner: "horizontal",
        edges: {
          top: { type: "image", thickness: 8, color: "#222222", asset: failed("frames/top.png") },
          right: { type: "empty", thickness: 0 },
          bottom: { type: "empty", thickness: 0 },
          left: { type: "empty", thickness: 0 }
        },
        corners: { tl: failed("frames/tl.png") }
      }
    },
    viewport: VIEW
  });
  assert.equal(description.commands.some(command => command.layer === "texture"), false);
  assert.equal(description.commands.some(command => command.layer === "picture"), false);
  assert.equal(description.commands.some(command => command.layer === "frame"), false);
  assert.ok(description.diagnostics.some(entry => entry.code === "missing-asset"));
  assert.ok(description.diagnostics.some(entry => entry.id === "textures/broken.png"));
  assert.ok(description.diagnostics.some(entry => entry.id === "art/broken.png"));
  assert.ok(description.diagnostics.some(entry => entry.id === "frames/top.png"));
  assert.ok(description.diagnostics.some(entry => entry.id === "frames/tl.png"));
});
