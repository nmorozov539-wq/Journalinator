/**
 * Round 39b retirement assertions.
 *
 * Independent editing is the only write path: the always-true mode predicate, GM relay
 * branches, obsolete handler wrappers and placeholder modules must stay gone. Retired files
 * that a coordinator still has to remove from the working tree must be inert placeholders.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = path => readFileSync(join(root, path), "utf8");

function scriptsIn(directory) {
  const absolute = join(root, directory);
  if (!existsSync(absolute)) return [];
  const out = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    const relative = `${directory}/${entry.name}`;
    if (entry.isDirectory()) out.push(...scriptsIn(relative));
    else if (entry.name.endsWith(".mjs")) out.push(relative);
  }
  return out;
}

const RETIRED_MODULES = [
  "scripts/socket/router.mjs",
  "scripts/store/write-mode-setup.mjs",
  "scripts/socket/canvas-history.mjs",
  "scripts/socket/handlers/appearance.mjs",
  "scripts/socket/handlers/edit-session.mjs",
  "scripts/socket/handlers/labels.mjs"
];

test("production scripts contain no retired mode predicate or relay no-op helpers", () => {
  const files = scriptsIn("scripts");
  assert.ok(files.includes("scripts/init.mjs"));
  for (const file of files) {
    const source = read(file);
    for (const forbidden of [
      /\bisDirectWriteMode\b/,
      /\backnowledgeWriteApplied\b/,
      /\bnoActiveGMReply\b/,
      /\bhandlePrivateTransferMessage\b/
    ]) {
      assert.doesNotMatch(source, forbidden, `${file} still references ${forbidden}`);
    }
  }
});

test("obsolete modules are no longer imported and are inert if still present", () => {
  const files = scriptsIn("scripts");
  const retired = new Set(RETIRED_MODULES);
  for (const file of files) {
    if (retired.has(file)) continue;
    const source = read(file);
    const directory = dirname(join(root, file));
    for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) {
      if (!match[1].startsWith(".")) continue;
      const resolved = relative(root, join(directory, match[1])).replaceAll("\\", "/");
      assert.equal(retired.has(resolved), false,
        `${file} still imports retired ${resolved}`);
    }
  }
  for (const file of RETIRED_MODULES) {
    if (!existsSync(join(root, file))) continue;
    const source = read(file);
    assert.doesNotMatch(source, /\b(?:async\s+)?function\b/,
      `${file} is an inert placeholder waiting for coordinator deletion`);
    assert.match(source, /^\/\*[\s\S]*\*\/\s*export \{\};\s*$/,
      `${file} must contain only its retirement note`);
  }
});

test("obsolete relay handler wrappers are not exported from live modules", () => {
  const cases = [
    ["scripts/socket/handlers/notes.mjs", [
      "handlePasteNote", "handleSetNoteAttachment", "handleDeleteNote", "handleDeleteNotes",
      "handleRestoreNote", "handleEmptyTrash"
    ], ["createV2NotePage"]],
    ["scripts/socket/handlers/cards.mjs", [
      "handleMoveCard", "handleMoveCards", "handleSetCardPorts", "handleSetCardSizing",
      "handleResizeCard"
    ], ["handleSetCardLayers", "handleDirectMoveCard", "handleDirectMoveCards",
      "handleDirectSetCardSizing"]],
    ["scripts/socket/handlers/visual-boards.mjs", [
      "handleVisualBoard", "handleLayoutMotion"
    ], ["keyedBoardChanges", "handleDirectVisualBoard", "handleDirectLayoutMotion"]],
    ["scripts/socket/handlers/transfers.mjs", [
      "handlePrivateTransferMessage"
    ], ["handleSharedTransferMessage", "handlePublishPrivateMessage"]],
    ["scripts/socket/handlers/pins.mjs", [
      "handleBoardPinAction", "handleDeletePins", "handleNormalizePins",
      "handleAddCardAnchor", "handleMoveCardAnchor", "handleRemoveCardAnchor", "handleUndoPinChange"
    ], ["planPinDeletionBatch", "planPinNormalization"]]
  ];
  for (const [file, obsolete, live] of cases) {
    const source = read(file);
    for (const name of obsolete) {
      assert.doesNotMatch(source, new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\b`),
        `${file} still exports obsolete ${name}`);
    }
    for (const name of live) {
      assert.match(source, new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\b`),
        `${file} must retain live helper ${name}`);
    }
  }
});

test("direct clipboard entry points and dormant history/customization helpers remain", () => {
  const clipboard = read("scripts/socket/handlers/clipboard.mjs");
  for (const name of [
    "handleClipboardPasteShared", "handleClipboardMoveShared", "handleClipboardRemoveShared",
    "handleClipboardStatus", "handleClipboardValidateSource", "replayDirectPublicationReceipt"
  ]) {
    assert.match(clipboard, new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\b`),
      `${name} stays available to direct dispatch`);
  }
  const transport = read("scripts/socket/transport.mjs");
  assert.match(transport, /export function registerSocket/);
  assert.match(transport, /export function requestWriteApplied/);
  assert.match(transport, /export async function requestEditReply/);
  assert.match(read("scripts/history.mjs"), /export function registerHistoryHooks/);
  assert.match(read("scripts/activity.mjs"), /export function registerActivityHooks/);
  assert.match(read("scripts/direct-history.mjs"), /export function replayDirectHistory/);
  assert.match(read("scripts/socket/private-admin.mjs"), /PRIVATE_ADMIN_TYPES/);
});
