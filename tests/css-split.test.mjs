/** Guards the live stylesheet cascade. Historical split hashes remain in Git history;
 * intentional paper and interface edits must not be compared to that old byte snapshot. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import { existsSync } from "node:fs";

import {
  journalBaseCss,
  journalStylePaths,
  manifestCss,
  styleCss,
  styleFiles,
  stylePaths
} from "./style-files.mjs";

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
test("each journal fragment parses independently without dropped stylesheets", () => {
  for (const path of journalStylePaths) {
    const errors = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", error => errors.push(error.message));
    const dom = new JSDOM("<!doctype html><head></head><body></body>", { virtualConsole });
    try {
      const style = dom.window.document.createElement("style");
      style.textContent = styleCss(path);
      dom.window.document.head.append(style);
      assert.deepEqual(errors, [], path);
      assert.ok(style.sheet?.cssRules.length > 0, `${path} has parsed rules`);
    } finally { dom.window.close(); }
  }
});

test("journal fragments appear exactly once and keep the paper geometry rules", () => {
  assert.equal(new Set(journalStylePaths).size, journalStylePaths.length);
  const dom = new JSDOM("<!doctype html><head></head><body></body>");
  try {
    const style = dom.window.document.createElement("style");
    style.textContent = journalBaseCss;
    dom.window.document.head.append(style);
    const rules = [...style.sheet.cssRules];
    const card = rules.find(rule => rule.selectorText === ".jn-card");
    const paper = rules.find(rule => rule.selectorText === ".jn-card-paper");
    assert.ok(card && paper, "the split retains both card and painted paper rules");
    assert.equal(card.style.getPropertyValue("position"), "absolute");
    assert.equal(card.style.getPropertyValue("box-sizing"), "border-box");
    assert.equal(card.style.getPropertyValue("transition"), "none");
    assert.equal(paper.style.getPropertyValue("width"), "100%");
    assert.equal(paper.style.getPropertyValue("flex"), "1 1 auto");
  } finally { dom.window.close(); }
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
