/**
 * Stage 1 legacy compatibility projections. These assert the old-to-new mapping
 * boundaries without mutating the legacy theme, skin, link, pin or stamp data.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  projectLegacyBackground, projectLegacyInterface, projectLegacyLink, projectLegacyNote,
  projectLegacyPin, projectLegacyStamp, projectLegacyViewer
} from "../scripts/appearance/legacy.mjs";
import { getTheme, STYLIZED_MATERIALS, STYLIZED_THEME } from "../scripts/styles/themes.mjs";
import { STAMP_COLORS } from "../scripts/stamps.mjs";
import { mixHex } from "../scripts/appearance/color.mjs";

const plain = value => JSON.parse(JSON.stringify(value));
const literal = value => ({ type: "literal", value });

test("background projection changes neither interface roles nor paper materials", () => {
  const theme = getTheme("stylized");
  const before = plain(theme);
  const background = projectLegacyBackground(theme);

  assert.deepEqual(plain(theme), before, "theme input must not be mutated");
  assert.equal(background.definitionId, "journalinator:background-stylized");
  assert.deepEqual(background.color, literal(theme.materials.board.cork));
  assert.deepEqual(background.texture, {
    enabled: true,
    definitionId: "journalinator:texture-cork",
    scale: 1,
    strength: 1
  });
  assert.equal(Object.hasOwn(background, "roles"), false);
  assert.equal(Object.hasOwn(background, "semantic"), false);
  assert.equal(Object.hasOwn(background, "mode"), false);
  assert.equal(Object.hasOwn(background, "paper"), false);
  assert.equal(Object.hasOwn(background, "material"), false);

  const interfaceProjection = projectLegacyInterface(theme);
  assert.deepEqual(interfaceProjection.roles.panel, literal(theme.colors.panel));
  assert.deepEqual(interfaceProjection.roles.base, literal(theme.colors.bg));
  assert.deepEqual(STYLIZED_MATERIALS.paper, theme.materials.paper,
    "paper material values stay on the shared stylized material set");

  const boardOnly = plain(theme);
  boardOnly.materials.board.cork = "#000001";
  boardOnly.materials.board.corkTile = null;
  assert.deepEqual(projectLegacyInterface(boardOnly), interfaceProjection);
  const changedBackground = projectLegacyBackground(boardOnly);
  assert.deepEqual(changedBackground.color, literal("#000001"));
  assert.equal(changedBackground.texture.enabled, false);

  const chromeOnly = plain(theme);
  chromeOnly.colors.panel = "#123456";
  chromeOnly.colors.bg = "#654321";
  chromeOnly.colors.text = "#abcdef";
  assert.deepEqual(projectLegacyBackground(chromeOnly), background,
    "interface colour changes must not alter the projected background");
  assert.notDeepEqual(projectLegacyInterface(chromeOnly), interfaceProjection);
});

test("interface projection maps legacy roles with panel fallbacks and light/dark mode", () => {
  const theme = getTheme("stylized");
  const projection = projectLegacyInterface(theme);

  assert.equal(projection.definitionId, "journalinator:interface-stylized");
  assert.equal(projection.mode, "dark");
  assert.deepEqual(projection.roles, {
    base: literal(theme.colors.bg),
    panel: literal(theme.colors.panel),
    raised: literal(theme.colors.panel),
    control: literal(theme.colors.panel),
    text: literal(theme.colors.text),
    mutedText: literal(theme.colors.muted),
    border: literal(theme.colors.line),
    accent: literal(theme.colors.acc)
  });
  assert.deepEqual(projection.semantic, {
    success: literal("#53936b"),
    warning: literal("#c79848"),
    danger: literal(theme.colors.danger),
    privateWorkspace: literal("#8b69a5")
  });
  assert.equal(projection.live, null);

  const light = projectLegacyInterface(getTheme("parchment"));
  assert.equal(light.mode, "light");
  assert.equal(light.definitionId, "journalinator:interface-parchment");
  assert.equal(projectLegacyInterface(null), null);
});

test("note projection maps torn skins to the torn edge and keeps legacy seeds", () => {
  const torn = projectLegacyNote({ torn: true, tiltSeed: 12345 });
  assert.equal(torn.rendererId, "journalinator:auto");
  assert.deepEqual(torn.autoRenderers, []);
  assert.equal(torn.effects.edge.definitionId, "journalinator:edge-torn");
  assert.equal(torn.effects.edge.amount, 0.024);
  assert.equal(torn.effects.tilt.seed, 12345);
  assert.equal(torn.effects.tilt.enabled, true);
  assert.equal(torn.effects.shadow.definitionId, "journalinator:shadow-paper");

  const flat = projectLegacyNote({ torn: false, tiltSeed: 7 });
  assert.equal(flat.effects.edge.definitionId, "journalinator:edge-rectangle");
  assert.equal(flat.effects.edge.amount, 0);
  assert.equal(flat.effects.tilt.seed, 7);

  const cream = projectLegacyNote({ paper: "cream" });
  assert.equal(cream.material.definitionId, "journalinator:paper-cream");
  assert.deepEqual(cream.material.color, literal(STYLIZED_MATERIALS.paper.document));
});

test("link projection maps linen/double materials and slack to hang", () => {
  const linen = projectLegacyLink({
    material: "linen", slack: 0.12, thickness: 3.2, pattern: "alternating", ends: "loose"
  });
  assert.equal(linen.materialId, "journalinator:link-linen");
  assert.equal(linen.thickness, 3.2);
  assert.equal(linen.hang, 0.12);
  assert.equal(linen.pattern, "alternating");
  assert.equal(linen.ends, "loose");
  assert.deepEqual(linen.color, literal("#b85d4d"));
  assert.deepEqual(linen.secondaryColor, literal("#c7a45e"));

  const double = projectLegacyLink({ material: "double", slack: 0 });
  assert.equal(double.materialId, "journalinator:link-double");
  assert.equal(double.hang, 0);

  const defaults = projectLegacyLink({});
  assert.equal(defaults.materialId, "journalinator:link-linen");
  assert.equal(defaults.thickness, 2.6);
  assert.equal(defaults.hang, 0.09);

  const themed = projectLegacyLink({ color: "link3" }, getTheme("stylized"));
  assert.deepEqual(themed.color, literal(getTheme("stylized").links.colors.link3));
});

test("pin projection maps the default style and unknown styles to enamel", () => {
  assert.equal(projectLegacyPin({}).definitionId, "journalinator:pin-enamel");
  assert.equal(projectLegacyPin({ pinStyle: "default" }).definitionId, "journalinator:pin-enamel");
  assert.equal(projectLegacyPin({ pinStyle: "brass" }).definitionId, "journalinator:pin-brass");
  assert.equal(projectLegacyPin({ pinStyle: "wax" }).definitionId, "journalinator:pin-wax");
  assert.equal(projectLegacyPin({ pinStyle: "rope" }).definitionId, "journalinator:pin-enamel");
  assert.equal(projectLegacyPin({}).playerId, null);
});

test("stamp projection uses the attached label, actual painted size 108 and legacy ink", () => {
  const labels = {
    other: { noteId: "note-2", stamp: "flag", color: "gold", size: 44, corner: "top-left" },
    mine: { noteId: "note-1", stamp: "compass", color: "gold", size: 64, corner: "bottom-left" }
  };

  const stamp = projectLegacyStamp(labels, "note-1");
  assert.deepEqual(stamp, {
    enabled: true,
    definitionId: "journalinator:stamp-compass",
    ink: literal(mixHex(STAMP_COLORS.gold, "#1b0f08", 0.38)),
    size: 108,
    corner: "bottom-left",
    legacyLabelId: "mine"
  });

  const withContext = projectLegacyStamp(labels, "note-1", null, { corner: "top-right" });
  assert.equal(withContext.corner, "top-right");

  const other = projectLegacyStamp(labels, "note-2");
  assert.equal(other.definitionId, "journalinator:stamp-flag");
  assert.equal(other.legacyLabelId, "other");
  assert.equal(other.size, 108, "stored label size is not the painted size");

  assert.equal(projectLegacyStamp(labels, ""), null);
  assert.equal(projectLegacyStamp(labels, "note-3"), null);
  assert.equal(projectLegacyStamp({}, "note-1"), null);
});

test("viewer projection turns a non-default legacy theme into personal mode", () => {
  const personal = projectLegacyViewer(getTheme("classic"), "classic");
  assert.equal(personal.backgroundMode, "personal");
  assert.equal(personal.personalBackground.definitionId, "journalinator:background-classic");
  assert.equal(personal.interface.definitionId, "journalinator:interface-classic");
  assert.deepEqual(Object.keys(personal.placement), ["note", "link", "pin", "stamp"]);
  assert.equal(personal.placement.stamp.enabled, false);

  const stylized = projectLegacyViewer(getTheme("stylized"), "stylized");
  assert.equal(stylized.backgroundMode, "follow-shared");
  assert.equal(stylized.personalBackground.definitionId, "journalinator:background-stylized");

  assert.equal(projectLegacyViewer(getTheme("stylized")).backgroundMode, "follow-shared");
  assert.equal(projectLegacyViewer(null), null);
});

test("compatibility literals derive from the active stylized theme, not a fresh palette", () => {
  const background = projectLegacyBackground(getTheme("stylized"));
  assert.deepEqual(background.color, literal(STYLIZED_THEME.materials.board.cork));
  assert.deepEqual(background.lighting.vignette.color, literal("#080400"));
  assert.equal(background.lighting.vignette.strength, 0.55);
  assert.equal(background.lighting.vignette.start, 0.38);
  assert.equal(background.lighting.vignette.end, 1);
});

test("board-pin links without slack keep their legacy zero hang", () => {
  const link = projectLegacyLink({ material: "linen", thickness: 2.6 }, null, { boardPin: true });
  assert.equal(link.hang, 0);
  const noteLink = projectLegacyLink({ material: "linen", thickness: 2.6 }, null);
  assert.equal(noteLink.hang, 0.09);
});
