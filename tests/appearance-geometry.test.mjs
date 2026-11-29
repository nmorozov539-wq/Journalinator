/**
 * Stage 4 geometry acceptance: background tiles/cover/frame, one shared
 * silhouette, stable pin attachment and exact stamp corner origins.
 *
 * Fixtures are explicit numbers. Nothing here reads a live asset, a real
 * canvas or Foundry; the only DOM is a detached jsdom document.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

import {
  backgroundGeometry,
  renderBackground
} from "../scripts/appearance/render/background.mjs";
import {
  RECTANGLE,
  resolveSilhouette,
  silhouetteCss,
  silhouetteSvgPolygon,
  silhouetteWorldPoints
} from "../scripts/appearance/render/silhouette.mjs";
import { renderPin } from "../scripts/appearance/render/pin.mjs";
import { stampBox } from "../scripts/appearance/render/stamp.mjs";

const document = () => new JSDOM("<!doctype html><html><body></body></html>").window.document;
const close = (actual, expected, epsilon = 1e-9) => {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${actual} ≈ ${expected}`);
};

test("tiled texture follows pan and zoom while its phase stays modulo stable", () => {
  const appearance = {
    color: "#1a1a1a",
    texture: {
      enabled: true,
      asset: { src: "textures/cork.png", status: "ready", width: 256, height: 128 },
      tileSize: { width: 256, height: 128 },
      scale: 2,
      strength: 0.4,
      tintable: true
    }
  };

  const one = backgroundGeometry({
    appearance,
    viewport: { width: 800, height: 600, panX: 50, panY: 20, zoom: 1 }
  });
  assert.equal(one.texture.enabled, true);
  assert.equal(one.texture.tileWidth, 512);
  assert.equal(one.texture.tileHeight, 256);
  assert.equal(one.texture.screenTileWidth, 512);
  assert.equal(one.texture.screenTileHeight, 256);
  assert.equal(one.texture.offsetX, 50);
  assert.equal(one.texture.offsetY, 20);

  // One whole tile (512 x 256 board units) is invisible in the phase.
  const shifted = backgroundGeometry({
    appearance,
    viewport: { width: 800, height: 600, panX: 512 + 50, panY: 256 + 20, zoom: 1 }
  });
  assert.equal(shifted.texture.offsetX, 50);
  assert.equal(shifted.texture.offsetY, 20);

  // Zoomed screen tiles are tile size * zoom, and the phase follows the same
  // rule: pan * zoom modulo screen tile size.
  const zoomed = backgroundGeometry({
    appearance,
    viewport: { width: 800, height: 600, panX: 512 + 50, panY: 256 + 20, zoom: 2 }
  });
  assert.equal(zoomed.texture.screenTileWidth, 1024);
  assert.equal(zoomed.texture.screenTileHeight, 512);
  assert.equal(zoomed.texture.offsetX, 100);
  assert.equal(zoomed.texture.offsetY, 40);

  const command = renderBackground({
    appearance,
    viewport: { width: 800, height: 600, panX: 512 + 50, panY: 256 + 20, zoom: 2 }
  }).commands.find(entry => entry.type === "texture");
  assert.equal(command.tileWidth, 1024);
  assert.equal(command.tileHeight, 512);
  assert.equal(command.offsetX, 100);
  assert.equal(command.offsetY, 40);
});

test("cover picture uses the cover base factor, honours crop and ignores board pan", () => {
  const appearance = {
    color: "#000000",
    picture: {
      enabled: true,
      asset: { src: "art/cover.png", status: "ready", width: 400, height: 400 },
      mode: "cover",
      scale: 0.25,
      crop: { x: 0.25, y: 0.75 },
      tint: null,
      brightness: 1,
      textureOverlay: false
    }
  };

  const a = backgroundGeometry({
    appearance,
    viewport: { width: 1000, height: 500, panX: 0, panY: 0, zoom: 1 }
  });
  const b = backgroundGeometry({
    appearance,
    viewport: { width: 1000, height: 500, panX: 99999, panY: -77777, zoom: 3 }
  });

  assert.equal(a.picture.mode, "cover");
  assert.equal(a.picture.scale, 1, "picture scale below 1 clamps to a minimum of 1");
  assert.equal(a.picture.width, 1000);
  assert.equal(a.picture.height, 1000);
  assert.equal(a.picture.offsetX, 0);
  assert.equal(a.picture.offsetY, -375);
  assert.deepEqual(a.picture, b.picture, "cover crop and offsets do not read pan or zoom");

  const wide = backgroundGeometry({
    appearance: {
      picture: {
        ...appearance.picture,
        asset: { src: "art/wide.png", status: "ready", width: 2000, height: 1000 },
        scale: 2,
        crop: { x: 0.5, y: 0.5 }
      }
    },
    viewport: { width: 800, height: 600, panX: 0, panY: 0, zoom: 1 }
  });
  // cover = max(800 / 2000, 600 / 1000) = .6, multiplied by scale 2.
  assert.equal(wide.picture.width, 2400);
  assert.equal(wide.picture.height, 1200);
  assert.equal(wide.picture.offsetX, -800);
  assert.equal(wide.picture.offsetY, -300);
});

test("four frame edges are independent and horizontal ownership shortens verticals", () => {
  const appearance = {
    frame: {
      enabled: true,
      cornerOwner: "horizontal",
      edges: {
        top: { type: "solid", thickness: 10, color: "#111111" },
        right: { type: "image", thickness: 20, asset: { src: "frame/right.png" }, fit: "repeat" },
        bottom: { type: "solid", thickness: 30, color: "#222222" },
        left: { type: "solid", thickness: 40, color: "#333333" }
      }
    }
  };
  const frame = backgroundGeometry({
    appearance,
    viewport: { width: 1000, height: 800, panX: 0, panY: 0, zoom: 1 }
  }).frame;

  assert.equal(frame.owner, "horizontal");
  assert.deepEqual(
    Object.fromEntries(Object.entries(frame.edges).map(([side, edge]) => [side, edge.thickness])),
    { top: 10, right: 20, bottom: 30, left: 40 }
  );
  assert.ok(Object.values(frame.edges).every(edge => edge.painted));
  assert.deepEqual(frame.edges.top.box, { x: 0, y: 0, width: 1000, height: 10 });
  assert.deepEqual(frame.edges.bottom.box, { x: 0, y: 770, width: 1000, height: 30 });
  assert.deepEqual(frame.edges.left.box, { x: 0, y: 10, width: 40, height: 760 });
  assert.deepEqual(frame.edges.right.box, { x: 980, y: 10, width: 20, height: 760 });
});

test("vertical corner ownership gives left/right full height and shortens top/bottom", () => {
  const frame = backgroundGeometry({
    appearance: {
      frame: {
        enabled: true,
        cornerOwner: "vertical",
        edges: {
          top: { type: "solid", thickness: 10, color: "#111111" },
          right: { type: "image", thickness: 20, asset: { src: "frame/right.png" } },
          bottom: { type: "solid", thickness: 30, color: "#222222" },
          left: { type: "solid", thickness: 40, color: "#333333" }
        }
      }
    },
    viewport: { width: 1000, height: 800, panX: 0, panY: 0, zoom: 1 }
  }).frame;

  assert.equal(frame.owner, "vertical");
  assert.deepEqual(frame.edges.left.box, { x: 0, y: 0, width: 40, height: 800 });
  assert.deepEqual(frame.edges.right.box, { x: 980, y: 0, width: 20, height: 800 });
  assert.deepEqual(frame.edges.top.box, { x: 40, y: 0, width: 940, height: 10 });
  assert.deepEqual(frame.edges.bottom.box, { x: 40, y: 770, width: 940, height: 30 });
});

test("frame thickness stays in screen pixels and empty edges paint nothing", () => {
  const appearance = {
    frame: {
      enabled: true,
      cornerOwner: "horizontal",
      edges: {
        top: { type: "solid", thickness: 24, color: "#111111" },
        right: { type: "empty", thickness: 99 },
        bottom: { type: "empty", thickness: 5 },
        left: { type: "empty", thickness: 0 }
      }
    }
  };
  const base = backgroundGeometry({
    appearance,
    viewport: { width: 640, height: 480, panX: 0, panY: 0, zoom: 1 }
  });
  const zoomed = backgroundGeometry({
    appearance,
    viewport: { width: 640, height: 480, panX: 0, panY: 0, zoom: 4 }
  });

  assert.equal(base.frame.edges.right.painted, false);
  assert.equal(base.frame.edges.right.thickness, 0);
  assert.equal(base.frame.edges.bottom.painted, false);
  assert.equal(base.frame.edges.bottom.thickness, 0);
  assert.equal(base.frame.edges.left.painted, false);
  assert.equal(zoomed.viewport.width, 640, "frame never subtracts from board geometry");
  assert.equal(zoomed.frame.edges.top.thickness, 24, "screen thickness is not multiplied by zoom");
  assert.deepEqual(zoomed.frame.edges.top.box, base.frame.edges.top.box);

  const commands = renderBackground({
    appearance,
    viewport: { width: 640, height: 480, panX: 0, panY: 0, zoom: 4 }
  }).commands;
  const frameCommands = commands.filter(entry => entry.layer === "frame");
  assert.equal(frameCommands.length, 1);
  assert.equal(frameCommands[0].type, "frame-solid");
  assert.equal(frameCommands[0].side, "top");
  assert.equal(frameCommands[0].thickness, 24);
  assert.deepEqual(frameCommands[0].box, { x: 0, y: 0, width: 640, height: 24 });
});

test("corner artwork occupies only its thickness intersection without changing edges", () => {
  const edges = {
    top: { type: "solid", thickness: 10, color: "#111111" },
    right: { type: "solid", thickness: 30, color: "#111111" },
    bottom: { type: "solid", thickness: 40, color: "#111111" },
    left: { type: "solid", thickness: 20, color: "#111111" }
  };
  const plain = backgroundGeometry({
    appearance: { frame: { enabled: true, cornerOwner: "horizontal", edges } },
    viewport: { width: 1000, height: 800, panX: 0, panY: 0, zoom: 1 }
  }).frame;
  const withCorners = backgroundGeometry({
    appearance: {
      frame: {
        enabled: true,
        cornerOwner: "horizontal",
        edges,
        corners: {
          tl: { src: "frame/tl.png" },
          br: { src: "frame/br.png" }
        }
      }
    },
    viewport: { width: 1000, height: 800, panX: 0, panY: 0, zoom: 1 }
  }).frame;

  assert.deepEqual(withCorners.corners.tl.box, { x: 0, y: 0, width: 20, height: 10 });
  assert.deepEqual(withCorners.corners.br.box, { x: 970, y: 760, width: 30, height: 40 });
  assert.deepEqual(withCorners.corners.tl.asset, { src: "frame/tl.png" });
  for (const side of ["top", "right", "bottom", "left"]) {
    assert.deepEqual(withCorners.edges[side].box, plain.edges[side].box, side);
  }
});

test("background commands keep the fixed paint order and neutral picture controls", () => {
  const appearance = {
    color: "#111111",
    texture: {
      enabled: true,
      asset: { src: "textures/t.png", status: "ready" },
      tileSize: { width: 64, height: 64 },
      scale: 1,
      strength: 0.5,
      tintable: false
    },
    picture: {
      enabled: true,
      asset: { src: "art/p.png", status: "ready", width: 800, height: 600 },
      mode: "cover",
      scale: 1,
      crop: { x: 0.5, y: 0.5 },
      tint: null,
      brightness: 1,
      textureOverlay: true
    },
    lighting: { enabled: true, highlight: true, vignette: { size: 0.2, opacity: 0.3 } },
    frame: {
      enabled: true,
      cornerOwner: "horizontal",
      edges: {
        top: { type: "solid", thickness: 5, color: "#000000" },
        right: { type: "empty" },
        bottom: { type: "image", thickness: 6, asset: { src: "frame/bottom.png" } },
        left: { type: "empty" }
      },
      corners: { tl: { src: "frame/tl.png" } }
    }
  };
  const result = renderBackground({
    appearance,
    viewport: { width: 1000, height: 800, panX: 0, panY: 0, zoom: 1 }
  });
  assert.deepEqual(
    result.commands.map(command => command.type),
    ["fill", "texture", "picture", "overlay", "lighting", "frame-solid", "frame-image", "frame-corner"]
  );
  assert.deepEqual(
    result.commands.map(command => command.layer),
    ["color", "texture", "picture", "picture-texture", "lighting", "frame", "frame", "frame"]
  );

  const picture = result.commands.find(command => command.type === "picture");
  assert.equal(picture.tint, null);
  assert.equal(picture.brightness, 1);
  assert.deepEqual(picture.crop, { x: 0.5, y: 0.5 });
  assert.equal(picture.repeat, false);

  const neutral = renderBackground({
    appearance: {
      color: "#222222",
      picture: {
        enabled: true,
        asset: { src: "art/neutral.png", status: "ready", width: 400, height: 300 },
        mode: "cover",
        scale: 1,
        crop: { x: 0.5, y: 0.5 },
        tint: null,
        brightness: 1,
        textureOverlay: false
      },
      lighting: { enabled: false },
      frame: { enabled: false },
      texture: { enabled: false, asset: { src: "textures/disabled.png", status: "ready" } }
    },
    viewport: { width: 1000, height: 800, panX: 0, panY: 0, zoom: 1 }
  });
  assert.deepEqual(neutral.commands.map(command => command.type), ["fill", "picture"]);
});

test("a pending picture contributes no paint command until dimensions arrive", () => {
  const pending = renderBackground({
    appearance: {
      color: "#000000",
      picture: {
        enabled: true,
        asset: { src: "art/pending.png", status: "loading" },
        mode: "cover",
        scale: 1,
        crop: { x: 0.5, y: 0.5 },
        tint: null,
        brightness: 1,
        textureOverlay: false
      },
      texture: { enabled: false, asset: { src: "textures/disabled.png", status: "ready" } }
    },
    viewport: { width: 800, height: 600, panX: 0, panY: 0, zoom: 1 }
  });
  assert.deepEqual(pending.commands.map(command => command.type), ["fill"]);
  assert.equal(pending.geometry.picture.pending, true);
  assert.deepEqual(pending.diagnostics, [{
    code: "missing-asset",
    path: "/picture/asset",
    message: "picture dimensions are not loaded yet",
    id: "art/pending.png"
  }]);

  const disabled = renderBackground({
    appearance: {
      color: "#000000",
      picture: { enabled: false, asset: null },
      texture: { enabled: false, asset: { src: "textures/disabled.png", status: "ready" } }
    },
    viewport: { width: 800, height: 600, panX: 0, panY: 0, zoom: 1 }
  });
  assert.deepEqual(disabled.commands.map(command => command.type), ["fill"]);
  assert.deepEqual(disabled.diagnostics, []);
});

test("rectangle silhouette is the identity polygon and torn shapes are deterministic", () => {
  const rectangle = resolveSilhouette({
    edge: { shape: "rectangle" }, seed: "note-1", width: 300, height: 200
  });
  assert.equal(rectangle.shape, "rectangle");
  assert.deepEqual(rectangle.points, RECTANGLE);

  const unknown = resolveSilhouette({
    edge: { shape: "not-a-shape" }, seed: "note-1", width: 300, height: 200
  });
  assert.deepEqual(unknown.points, RECTANGLE, "unknown effect safely becomes a rectangle");

  const torn = resolveSilhouette({
    edge: { shape: "torn", amount: 0.024 }, seed: "note-1", width: 300, height: 200
  });
  const same = resolveSilhouette({
    edge: { shape: "torn", amount: 0.024 }, seed: "note-1", width: 300, height: 200
  });
  const other = resolveSilhouette({
    edge: { shape: "torn", amount: 0.024 }, seed: "note-2", width: 300, height: 200
  });

  assert.deepEqual(torn, same);
  assert.notDeepEqual(torn.points, other.points);
  assert.equal(torn.shape, "torn");
  assert.ok(torn.points.length <= 256);
  assert.deepEqual(torn.points.slice(0, 2), [{ x: 0, y: 0 }, { x: 1, y: 0 }]);
  for (const entry of torn.points) {
    assert.ok(entry.x >= 0 && entry.x <= 1, `x in range: ${entry.x}`);
    assert.ok(entry.y >= 0 && entry.y <= 1, `y in range: ${entry.y}`);
  }
});

test("one silhouette object drives the CSS polygon and SVG world points", () => {
  const silhouette = resolveSilhouette({
    edge: { shape: "torn", amount: 0.024 }, seed: "shared-shape", width: 300, height: 200
  });
  const geometry = { x: 40, y: 60, w: 300, h: 200, rotation: 0 };

  const cssPoints = silhouetteCss(silhouette)
    .slice("polygon(".length, -1)
    .split(",")
    .map(part => {
      const [x, y] = part.trim().split(/\s+/);
      assert.match(x, /%$/);
      assert.match(y, /%$/);
      return { x: Number(x.slice(0, -1)) / 100, y: Number(y.slice(0, -1)) / 100 };
    });
  assert.equal(cssPoints.length, silhouette.points.length);

  const world = silhouetteWorldPoints(silhouette, geometry);
  const svg = silhouetteSvgPolygon(silhouette, geometry);
  assert.equal(world.length, silhouette.points.length);
  assert.equal(svg, world.map(entry => `${entry.x},${entry.y}`).join(" "));

  for (let index = 0; index < silhouette.points.length; index += 1) {
    const local = silhouette.points[index];
    close(cssPoints[index].x, local.x, 0.00005);
    close(cssPoints[index].y, local.y, 0.00005);
    close(world[index].x, geometry.x + local.x * geometry.w);
    close(world[index].y, geometry.y + local.y * geometry.h);
  }

  const rotated = silhouetteWorldPoints(silhouette, { ...geometry, rotation: 90 });
  const center = { x: geometry.x + geometry.w / 2, y: geometry.y + geometry.h / 2 };
  for (let index = 0; index < world.length; index += 1) {
    close(
      Math.hypot(world[index].x - center.x, world[index].y - center.y),
      Math.hypot(rotated[index].x - center.x, rotated[index].y - center.y)
    );
  }
});

test("pin keeps its logical point while art resizes and the hit target stays 20 screen px", () => {
  const doc = document();
  const logical = { x: 125, y: 75 };
  const render = (size, zoom) => renderPin({
    appearance: {
      definitionId: "journalinator:pin-enamel",
      size: { width: size, height: size },
      attachment: { x: 0.5, y: 0.5 },
      artwork: { type: "builtin", style: "enamel" },
      playerColor: "#b85d4d"
    },
    point: logical,
    zoom,
    document: doc
  });

  for (const size of [20, 80]) {
    const result = render(size, 1);
    assert.deepEqual(result.logicalPoint, logical, `logical point stable for size ${size}`);
    assert.equal(result.artBox.width, size);
    assert.equal(result.artBox.height, size);
    assert.deepEqual(result.artBox, {
      x: logical.x - size / 2, y: logical.y - size / 2, width: size, height: size
    });
    close(result.hitBox.x + result.hitBox.width / 2, logical.x);
    close(result.hitBox.y + result.hitBox.height / 2, logical.y);
    assert.ok(result.hitBox.width * 1 >= 20);
    const group = result.fragment.firstChild;
    assert.equal(group.getAttribute("transform"), `translate(${logical.x - size / 2} ${logical.y - size / 2})`);
  }

  const small = render(8, 1);
  assert.equal(small.hitBox.width, 20, "hit target floors at 20 screen px");
  assert.equal(small.hitBox.height, 20);
  const smallZoomed = render(8, 2);
  assert.equal(smallZoomed.hitBox.width, 10);
  assert.equal(smallZoomed.hitBox.width * 2, 20, "zoom compensation keeps 20 screen px");
  assert.deepEqual(smallZoomed.logicalPoint, logical);
});

test("stamp bottom-right origin is exact and top/left legacy corners mirror it", () => {
  const slot = { width: 400, height: 300 };

  const bottomRight108 = stampBox({ size: 108, slot, corner: "bottom-right" });
  assert.deepEqual(bottomRight108, {
    x: 400 + 10 - 108, y: 300 + 16 - 108, width: 108, height: 108, corner: "bottom-right"
  });
  const bottomRight60 = stampBox({ size: 60, slot, corner: "bottom-right" });
  assert.deepEqual(bottomRight60, {
    x: 400 + 10 - 60, y: 300 + 16 - 60, width: 60, height: 60, corner: "bottom-right"
  });
  assert.equal(bottomRight60.x - bottomRight108.x, 108 - 60);
  assert.equal(bottomRight60.y - bottomRight108.y, 108 - 60);

  assert.deepEqual(stampBox({ size: 108, slot, corner: "top-left" }), {
    x: -10, y: -16, width: 108, height: 108, corner: "top-left"
  });
  assert.deepEqual(stampBox({ size: 60, slot, corner: "top-left" }), {
    x: -10, y: -16, width: 60, height: 60, corner: "top-left"
  });
  assert.deepEqual(stampBox({ size: 60, slot, corner: "top-right" }), {
    x: 400 + 10 - 60, y: -16, width: 60, height: 60, corner: "top-right"
  });
  assert.deepEqual(stampBox({ size: 60, slot, corner: "bottom-left" }), {
    x: -10, y: 300 + 16 - 60, width: 60, height: 60, corner: "bottom-left"
  });

  assert.equal(stampBox({ size: 60, slot, corner: "unknown" }).corner, "bottom-right");
});
