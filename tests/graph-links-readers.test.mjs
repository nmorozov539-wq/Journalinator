/**
 * W3 — reader parity for keyed link pages.
 *
 * The canvas thread/hit projection, the appearance note-link adapter and preload inventory, and
 * the stats aggregation must all see `system.linkMap` pages. This file mounts the real canvas
 * controller (JSDOM) and uses the same keyed page for the three readers.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true });
for (const key of ["document", "HTMLElement", "Node", "Event", "KeyboardEvent", "MouseEvent"]) {
  globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const user = makeUser("GraphReaderGM0001", { isGM: true, name: "GM" });
const env = installFoundry({ user, users: [user] });
const containers = await makeContainers(env);
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { createSharedAdapter } = await import("../scripts/appearance/adapters/shared.mjs");
const { persistedAppearanceTargets } = await import("../scripts/appearance/runtime/preload.mjs");
const { computeJournalStats } = await import("../scripts/stats.mjs");
const { readLinks } = await import("../scripts/board/link-store.mjs");

const MODULE_ID = "fvtt-journalinator";
const NOTE_TYPE = `${MODULE_ID}.note`;
const LAYOUT_ID = containers.ids.layoutPage;
const ENVELOPE = { version: 1, revision: 3, values: {}, lastWrite: null };

const keyedNote = (id, targetId, extra = {}) => ({
  _id: id,
  name: `jn-note-${id}`,
  type: NOTE_TYPE,
  system: {
    body: "",
    layout: "plain",
    deleted: null,
    authorId: user.id,
    links: [],
    linkStorageVersion: 1,
    linkMap: {
      "keyed-link": {
        id: "keyed-link",
        targetId,
        label: "",
        routeAnchors: [],
        sourceAnchorId: "main",
        targetAnchorId: "main",
        appearance: ENVELOPE
      }
    },
    linkTombstones: {},
    ...extra
  }
});

const card = x => ({
  x, y: 20, rotation: 0,
  sizing: { mode: "manual", width: 300, minHeight: 190 },
  anchors: { main: { kind: "main", x: 0.5, y: 0 } }
});

test("canvas draws and hit-tests a keyed link", () => {
  const b = keyedNote("ReaderNoteB000001", "");
  const a = keyedNote("ReaderNoteA000001", b._id);
  const layout = {
    cards: { [a._id]: card(10), [b._id]: card(360) },
    labels: {}, pins: {}, pinLinks: {}
  };
  const canvas = new JournalCanvas({ onSelectNote() {} });
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800, x: 0, y: 0
  });
  canvas.pinsEnabled = true;
  try {
    canvas.update([a, b], layout);
    assert.equal(readLinks(a).length, 1, "the page is keyed storage");
    assert.ok(canvas.linksById.get("keyed-link"), "the keyed link is in the canvas projection");
    assert.ok(canvas.root.querySelector('g[data-id="keyed-link"]'), "the thread is mounted");
    assert.ok(canvas.root.querySelector('.jn-link-hit[data-id="keyed-link"]'), "the hit path is mounted");
    assert.equal(canvas.links.linksTouchingPin(`n:${a._id}:main`).length, 1,
      "pin hit-testing sees the keyed link");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});

test("the appearance adapter resolves a keyed note link envelope", () => {
  const layout = containers.shared.pages.get(LAYOUT_ID);
  const target = keyedNote("ReaderNoteB000002", "");
  const source = keyedNote("ReaderNoteA000002", target._id);
  const pages = { [source._id]: source, [target._id]: target };
  assert.equal(readLinks(source).length, 1);
  const adapter = createSharedAdapter({
    getLayoutPage: () => layout,
    getNotePage: id => pages[id] ?? null,
    getTheme: () => null,
    legacyThemeId: () => "classic",
    requestEditReply: async () => ({ type: "appearanceApplied", changed: true, revision: 1 }),
    currentUserId: () => user.id,
    isGM: () => true,
    hasActiveGM: () => true,
    randomID: () => "request-reader"
  });
  const read = adapter.read({
    kind: "note-link", board: "shared", noteId: source._id, linkId: "keyed-link"
  });
  assert.deepEqual(read.diagnostics, []);
  assert.equal(read.revision, 3, "the stored keyed envelope is resolved, not a legacy default");
  assert.notEqual(read.stored, null);
});

test("preload enumerates keyed note-link appearance targets", async () => {
  const target = keyedNote("ReaderNoteB000003", "");
  const source = keyedNote("ReaderNoteA000003", target._id);
  await JournalEntryPage.create({
    _id: source._id, name: source.name, type: NOTE_TYPE, system: source.system
  }, { parent: containers.shared, keepId: true });
  await JournalEntryPage.create({
    _id: target._id, name: target.name, type: NOTE_TYPE, system: target.system
  }, { parent: containers.shared, keepId: true });
  const targets = persistedAppearanceTargets(MODULE_ID);
  assert.ok(targets.some(entry => entry.kind === "note-link"
    && entry.noteId === source._id && entry.linkId === "keyed-link"),
  "the keyed page's link appearance target is preloaded");
});

test("stats count keyed outgoing and incoming links", () => {
  const b = keyedNote("ReaderStatsNoteB01", "");
  const a = keyedNote("ReaderStatsNoteA01", b._id);
  const c = keyedNote("ReaderStatsNoteC01", b._id, {
    linkMap: {
      "keyed-link": {
        id: "keyed-link", targetId: b._id, label: "", routeAnchors: [],
        createdBy: "reader-user"
      },
      "second-link": {
        id: "second-link", targetId: b._id, label: "", routeAnchors: [],
        createdBy: "reader-user"
      }
    }
  });
  const stats = computeJournalStats([a, b, c]);
  assert.equal(stats.linksDrawn["reader-user"], 2, "keyed links are counted per creator");
  assert.equal(stats.mostLinked.name, b.name);
  assert.equal(stats.mostLinked.count, 3, "incoming keyed links are counted");
});
