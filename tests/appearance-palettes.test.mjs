import test from "node:test";
import assert from "node:assert/strict";

import * as paletteModule from "../scripts/appearance/palettes.mjs";
import {
  copyPalette, copyPaletteForStorage, PALETTE_ROLES, paletteRolesEqual
} from "../scripts/appearance/palettes.mjs";
import { createPaletteService } from "../scripts/appearance/runtime/palette-service.mjs";

function manualPalette(overrides = {}) {
  return {
    version: 1,
    swatches: [
      { id: "s0", color: "#123456", weight: 0.75 },
      { id: "s1", color: "#fedcba", weight: 0.25 }
    ],
    roles: { canvas: "#112233", surface: "#223344", accent: "#ff5500" },
    source: { sceneId: "legacy-scene", sourceKey: "legacy-key" },
    extractionVersion: 1,
    ...overrides
  };
}

test("palette module exposes only saved/manual helpers, not extraction algorithms", () => {
  assert.deepEqual(Object.keys(paletteModule).sort(), [
    "EXTRACTION_VERSION",
    "PALETTE_ROLES",
    "PALETTE_VERSION",
    "copyPalette",
    "copyPaletteForStorage",
    "paletteRolesEqual"
  ]);
  for (const retired of [
    "PALETTE_PROFILE", "analyzePalettePixels", "extractPalette",
    "createLruCache", "createPaletteCache"
  ]) {
    assert.equal(Object.hasOwn(paletteModule, retired), false, `${retired} must be retired`);
  }
  assert.deepEqual(PALETTE_ROLES, ["canvas", "surface", "accent"]);
  assert.equal(copyPaletteForStorage, copyPalette);
});

test("saved palette copy stays independent and preserves stable swatch fallbacks", () => {
  const live = manualPalette();
  const saved = copyPalette(live);

  live.swatches[0].color = "#000000";
  live.roles.canvas = "#000000";
  live.source.sceneId = "removed";
  live.source = null;

  assert.deepEqual(saved, manualPalette());
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), saved);
  assert.equal(paletteRolesEqual(saved, manualPalette()), true);
  assert.equal(paletteRolesEqual(saved, { roles: { canvas: "#000000" } }), false);

  const repaired = copyPalette({
    swatches: [{ id: "s0", color: "not-a-color", weight: 2 }],
    roles: { canvas: "not-a-color", surface: "#ABCDEF" }
  });
  assert.equal(repaired.swatches[0].color, "#000000",
    "an unreadable stored swatch keeps the stable neutral fallback");
  assert.equal(repaired.swatches[0].weight, 2);
  assert.deepEqual(repaired.roles, { surface: "#abcdef" });
});

test("palette service provides saved/manual CRUD and retired status without extraction", async () => {
  const previousGame = globalThis.game;
  globalThis.game = { user: { id: "PaletteOwner001" } };
  try {
    let section = { revision: 0, presets: [], palettes: [] };
    const changes = [];
    const library = {
      readLibrary: () => ({ ok: true, ...JSON.parse(JSON.stringify(section)) }),
      updateLibrary: async mutator => {
        const next = mutator(JSON.parse(JSON.stringify(section)));
        if (next === undefined) return { ok: true, changed: false, revision: section.revision };
        section = {
          revision: section.revision + 1,
          presets: next.presets,
          palettes: next.palettes
        };
        return { ok: true, changed: true, revision: section.revision };
      }
    };
    const service = createPaletteService({ library, onChange: change => changes.push(change) });

    assert.equal(typeof service.extract, "undefined", "extract is not part of the service");
    assert.equal(typeof service.refresh, "undefined", "scene refresh is not part of the service");
    assert.deepEqual(service.status(), {
      viewer: { status: "retired", hasPalette: false },
      world: { status: "retired", hasPalette: false }
    });
    assert.equal(service.revisionFor(), 0);

    const saved = await service.save({
      id: "user-paletteowner001:desk",
      label: "Desk",
      palette: manualPalette()
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.palette.id, "user-paletteowner001:desk");
    assert.deepEqual(saved.palette.palette.swatches, manualPalette().swatches);
    assert.equal(service.revisionFor(), 1);
    assert.deepEqual(changes, ["palette"]);
    assert.deepEqual(service.list().map(entry => entry.label), ["Desk"]);
    assert.equal(service.get(saved.palette.id).palette.swatches[0].color, "#123456");

    const removed = await service.remove(saved.palette.id);
    assert.equal(removed.ok, true);
    assert.equal(service.get(saved.palette.id), null);
    assert.deepEqual(service.list(), []);
    assert.deepEqual(changes, ["palette", "palette"]);
  } finally {
    if (previousGame === undefined) delete globalThis.game;
    else globalThis.game = previousGame;
  }
});
