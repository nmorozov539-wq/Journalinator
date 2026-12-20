/**
 * R8 evidence for the bounded order-32 dead-code audit.
 *
 * Each assertion records a symbol or module that had no production/test/import producer after
 * the audit. The behavior (statistics included) is unchanged; only unreferenced exports and the
 * removed legacy block-editor helper module are gone.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = path => readFileSync(join(root, path), "utf8");

test("the removed legacy block-editor helper module stays removed", () => {
  assert.equal(existsSync(join(root, "scripts/app/editor/text.mjs")), false);
  assert.doesNotMatch(read("scripts/app/editor.mjs"), /editor\/text\.mjs/,
    "the stable editor façade no longer re-exports the dead insertion helpers");
});

test("the legacy block/presentation analysis exports are gone", () => {
  const source = read("scripts/presentation.mjs");
  for (const name of [
    "PRESENTATION_STYLES", "PICTURE_LAYOUTS", "NOTE_FONT_KEYS", "LEGACY_STYLE_MAP",
    "DEFAULT_PRESENTATION", "legacyStylePresentation", "stripSecretPrefix", "isGeneratedTitle",
    "legacyPresentation", "resolvePresentation", "isCurrentNoteSchema", "visibleBlocks",
    "stripHtmlComments", "analyzeMarkdown", "plainMarkdownText", "stripSearchNoise",
    "countWords", "classifyNote", "noteExcerpt"
  ]) {
    assert.doesNotMatch(source, new RegExp(`export\\s+(?:function|const|class)\\s+${name}\\b`),
      `${name} had no production/test/import producer`);
  }
  // The live consumers of this module are still exported.
  for (const name of [
    "PIN_STYLES", "COMPACT_LIMITS", "DEFAULT_ATTACHMENT", "defaultLinkCosmetics",
    "resolveAttachment", "resolveLinkCosmetics", "sanitizeCardAnchors", "sanitizeCardAnchorsWithMain"
  ]) {
    assert.match(source, new RegExp(`export\\s+(?:function|const)\\s+${name}\\b`),
      `${name} is still a live shared primitive`);
  }
});

test("the retired appearance-root interface lookup stays absent", () => {
  assert.doesNotMatch(read("scripts/app/appearance-roots.mjs"), /\bresolveInterfaceFor\b/,
    "resolveInterfaceFor is retired rather than defined for internal callers");
});

test("the wholly uncalled private anchor helper is removed", () => {
  const source = read("scripts/app/private-workspace/links.mjs");
  assert.doesNotMatch(source, /\banchorPoint\b/,
    "anchorPoint had neither a caller nor an importer and was removed, not merely unexported");
});

test("internal-only helpers are no longer advertised as module exports", () => {
  const cases = [
    ["scripts/app/image-dialog.mjs", ["escapeMarkdownText", "escapeMarkdownDestination", "openImageDialog"]],
    ["scripts/app/journal-app/topbar.mjs", ["toolbarButton", "NOTE_LAYOUT_FILTERS", "penMenuMarkup", "bindPenMenu"]],
    ["scripts/app/note-search.mjs", ["parseNoteDocument", "noteFallbackLabels"]],
    ["scripts/app/patch-notes.mjs", ["fetchPatchNotes"]],
    ["scripts/app/pen-presets-ui.mjs", ["linkStylePreviewGeometry"]],
    ["scripts/app/private-workspace/history.mjs", ["historySession"]],
    ["scripts/app/private-workspace/links.mjs", ["anchorReferenced"]],
    ["scripts/app/private-workspace/pins.mjs", ["pinRefNoteId"]],
    ["scripts/app/selection-bar/model.mjs", ["sameValue", "commonValue"]],
    ["scripts/socket/router.mjs", ["handleEditCommand"]],
    ["scripts/app/background-painter.mjs", ["BackgroundPainter"]]
  ];
  for (const [file, names] of cases) {
    const source = read(file);
    for (const name of names) {
      assert.doesNotMatch(source, new RegExp(`export\\s+(?:async\\s+)?(?:function|const|class)\\s+${name}\\b`),
        `${file} no longer exports internal-only ${name}`);
      // The helper itself stays available inside its module.
      assert.match(source, new RegExp(`(?:async\\s+)?(?:function|const|class)\\s+${name}\\b`),
        `${file} still defines ${name} for its own callers`);
    }
  }
});
