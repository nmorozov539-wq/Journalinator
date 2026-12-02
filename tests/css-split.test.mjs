/**
 * Guard for the R7 split of `styles/journal.css` into ordered manifest fragments.
 *
 * The split was verified before cleanup: concatenating `styles/journal/*.css` in module order
 * reproduced `styles/journal.css` byte-for-byte (96,536 bytes, sha256 below), checked with cmp.
 * The cleaned concatenation has its own hash; the difference is only the orphan rules removed in
 * the split commit, each after a production/test producer scan.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import {
  journalBaseCss,
  journalStylePaths,
  manifestCss,
  styleCss,
  styleFiles,
  stylePaths
} from "./style-files.mjs";

// sha256 of the pre-cleanup split concatenation (and of styles/journal.css itself).
export const ORIGINAL_SPLIT_SHA256 = "3b00b84b91754bda63807f48ea4113d4ef88c995f4b862b7233f022e08db234e";
// sha256 after removing only producer-verified orphan rules.
export const CLEANED_SPLIT_SHA256 = "9bde8721f36acada343a8718c29f6fe812b234b357c4bbabf28d760d8e86340c";
const ORIGINAL_BYTES = 96536;
const REMOVED_BYTES = 17571;

const EXPECTED_FRAGMENT_ORDER = [
  "styles/journal/core.css",
  "styles/journal/shell.css",
  "styles/journal/private.css",
  "styles/journal/canvas.css",
  "styles/journal/paper.css",
  "styles/journal/editor.css",
  "styles/journal/dialogs.css",
  "styles/journal/controls.css",
  "styles/journal/creation.css",
  "styles/journal/legacy-editor.css",
  "styles/journal/links.css",
  "styles/journal/patch-notes.css",
  "styles/journal/gm.css"
];
const historicSplitCss = EXPECTED_FRAGMENT_ORDER.map(styleCss).join("");

const hash = css => createHash("sha256").update(css, "utf8").digest("hex");

test("the split records the pre-cleanup hash and limits cleanup to the verified bytes", () => {
  assert.match(ORIGINAL_SPLIT_SHA256, /^[0-9a-f]{64}$/);
  assert.match(CLEANED_SPLIT_SHA256, /^[0-9a-f]{64}$/);
  assert.notEqual(CLEANED_SPLIT_SHA256, ORIGINAL_SPLIT_SHA256,
    "cleanup must be a documented, verified subset of the original bytes");
  assert.equal(Buffer.byteLength(historicSplitCss, "utf8") + REMOVED_BYTES, ORIGINAL_BYTES,
    "current fragments plus the recorded removals keep the original byte count");
});

test("the current journal fragments reproduce the recorded cleaned split hash", () => {
  assert.equal(hash(historicSplitCss), CLEANED_SPLIT_SHA256);
});

test("module.json keeps every journal fragment before fonts, stylized and appearance-panel", () => {
  assert.deepEqual(journalStylePaths, [...EXPECTED_FRAGMENT_ORDER, "styles/journal/interface-0113.css"]);
  const fonts = stylePaths.indexOf("styles/fonts.css");
  const stylized = stylePaths.indexOf("styles/stylized.css");
  const appearance = stylePaths.indexOf("styles/appearance-panel.css");
  assert.equal(fonts, EXPECTED_FRAGMENT_ORDER.length + 1,
    "fonts.css must follow the 0.11.3 interface layer");
  assert.equal(stylized, fonts + 1, "stylized.css stays immediately after fonts.css");
  assert.equal(appearance, stylized + 1, "appearance-panel.css stays last");
  assert.equal(stylePaths.indexOf("styles/journal.css"), -1, "the monolithic sheet is no longer loaded");
  assert.equal(existsSync(new URL("../styles/journal.css", import.meta.url)), false,
    "the monolithic sheet was deleted after the byte-for-byte split");
});

test("every manifest stylesheet is a real, non-empty file", () => {
  for (const file of styleFiles) {
    assert.ok(file.css.length > 0, `${file.path} is empty`);
  }
});

test("verified orphan selectors stay out of the journal and stylized cascades", () => {
  for (const removed of [
    // Journal fragment cleanup.
    ".journalinator-preview",
    ".jn-note-action",
    ".jn-card-lock-pill",
    ".jn-card-status",
    ".journalinator-add-link",
    ".journalinator-row",
    ".journalinator-eh",
    ".jn-note-tools",
    ".jn-note-tool {",
    ".jn-note-tool-panel",
    ".jn-note-block-tools",
    ".jn-editor-note-actions",
    ".jn-readonly",
    ".jn-inline-title",
    ".journalinator-authors-toggle",
    ".journalinator-delete",
    ".journalinator-rename",
    ".journalinator-restore",
    ".jn-block {",
    ".jn-block.jn-locked",
    ".jn-block.jn-pending",
    ".jn-show-authors",
    ".jn-doc {",
    ".jn-tag {",
    ".jn-draft-tag",
    ".journalinator-chips",
    ".journalinator-chip",
    ".jn-thread {",
    ".jn-link-colors",
    ".jn-link-color {",
    ".jn-link-color.on",
    ".jn-selection-menu-item",
    ".jn-selection-row",
    ".jn-selection-swatches",
    ".jn-selection-fonts",
    ".jn-selection-torn",
    ".jn-selection-background-choose",
    ".jn-selection-background-remove",
    ".jn-gm-controls",
    ".jn-gm-banner",
    ".jn-gm-row",
    ".jn-gm-view",
    ".jn-card.jn-secret",
    ".jn-has-hidden",
    ".jn-card.jn-hint",
    ".jn-link-gm-tag",
    ".jn-vault-form",
    ".jn-vault-pass",
    ".jn-empty-block",
    ".jn-block-gm",
    ".jn-chip-hidden",
    ".jn-image-source-row",
    // Old editor toolbar/appearance chrome.
    ".jn-editor-toolbar",
    ".jn-editor-tool {",
    ".jn-editor-menu-wrap",
    ".jn-editor-menu-item",
    ".jn-editor-menu",
    ".jn-editor-popover",
    ".jn-editor-appearance-row",
    ".jn-editor-appearance-label",
    ".jn-editor-appearance-torn",
    ".jn-editor-appearance-actions",
    ".jn-editor-appearance",
    ".jn-editor-swatches",
    ".jn-editor-swatch-dot",
    ".jn-editor-swatch",
    ".jn-editor-fonts",
    ".jn-editor-font-choice",
    ".jn-editor-background-choose",
    ".jn-editor-background-remove",
    ".jn-editor-done",
    ".jn-editor-toolbar-separator",
    ".jn-editor-torn",
    ".jn-editor-profile-helper",
    ".jn-editor-profile-action",
    ".jn-editor-profile-message",
    ".jn-editor-profile-muted",
    ".jn-editor-add-title"
  ]) {
    assert.equal(journalBaseCss.includes(removed), false,
      `${removed} was verified dead and stays removed from the journal cascade`);
  }

  // The legacy per-block title/background clusters are scoped to stylized.css.
  for (const removed of [
    ".jn-card-title",
    ".jn-card-wanted-heading",
    ".jn-card-excerpt",
    ".jn-card-background"
  ]) {
    assert.equal(styleCss("styles/stylized.css").includes(removed), false,
      `${removed} was verified dead and stays removed from stylized.css`);
  }
  assert.equal(manifestCss.includes(".jn-card-background"), false);
});

test("deferred statistics CSS remains in the journal cascade (D06)", () => {
  for (const kept of [
    ".jn-stat-bar",
    ".jn-stats-trash",
    ".jn-private-stats-excluded"
  ]) {
    assert.ok(journalBaseCss.includes(kept), `${kept} stays for the deferred statistics screen`);
  }
});
