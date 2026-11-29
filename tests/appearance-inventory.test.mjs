import { test } from "node:test";
import assert from "node:assert/strict";
import { createRegistry } from "../scripts/appearance/registry.mjs";
import { installGeneratedBuiltins } from "../scripts/appearance/builtins.mjs";
import { BOARD_BACKGROUND_IDS } from "../scripts/styles/themes.mjs";
import { PIN_STYLES } from "../scripts/presentation.mjs";
import { STAMP_IDS } from "../scripts/stamps.mjs";
import { PAPERS, FONTS } from "../scripts/skins/registry.mjs";

test("built-in inventory covers every current picker asset and recipe", () => {
  const registry = createRegistry();
  installGeneratedBuiltins(registry);
  const ids = kind => registry.list({ kind }).map(definition => definition.id);
  for (const themeId of BOARD_BACKGROUND_IDS) {
    assert.ok(ids("background").includes(`journalinator:background-${themeId}`), themeId);
    assert.ok(ids("texture").includes(`journalinator:texture-board-${themeId}`), themeId);
  }
  for (const paper of Object.keys(PAPERS)) {
    assert.ok(ids("note-material").includes(`journalinator:paper-${paper}`), paper);
  }
  for (const font of Object.keys(FONTS)) {
    assert.ok(ids("note-material").includes(`journalinator:font-${font}`), font);
  }
  for (const style of PIN_STYLES) {
    assert.ok(ids("pin").includes(`journalinator:pin-${style}`), style);
  }
  for (const stamp of STAMP_IDS) {
    assert.ok(ids("stamp").includes(`journalinator:stamp-${stamp}`), stamp);
  }
  for (const id of ["journalinator:link-linen", "journalinator:link-double"]) {
    assert.ok(ids("link-material").includes(id), id);
  }
  for (const id of ["auto", "plain", "document", "profile"]) {
    assert.ok(ids("note-renderer").includes(`journalinator:${id}`), id);
  }
  for (const id of ["edge-rectangle", "edge-clipped", "edge-torn", "shadow-paper", "tilt-paper"]) {
    assert.ok(ids("note-effect").includes(`journalinator:${id}`), id);
  }
  for (const themeId of ["stylized", "classic", "fantasy", "parchment"]) {
    assert.ok(ids("interface").includes(`journalinator:interface-${themeId}`), themeId);
  }
});
