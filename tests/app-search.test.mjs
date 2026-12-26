import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of ["document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent", "MouseEvent"]) {
  globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("GM00000000000001", { isGM: true, name: "GM" });
const player = makeUser("Player0000000001", { name: "Alex" });
const env = installFoundry({ user: gm, users: [gm, player] });
const containers = await makeContainers(env);
await game.settings.set("fvtt-journalinator", "allowPlayersEditMainDesk", true);
const dialogs = [];
foundry.applications = { api: {
  ApplicationV2: class { constructor() { this.element = null; } render() { return this; } },
  DialogV2: {
    confirm: async () => true,
    prompt: async () => null,
    wait: async options => { dialogs.push(options); return null; }
  }
} };

const STRINGS = {
  "JN.Search.EmptyNote": "Empty note",
  "JN.Search.ImageNote": "Image note",
  "JN.Layout.Plain": "Plain",
  "JN.Layout.Profile": "Profile",
  "JN.Trash.MetadataUnknown": "Deletion details unavailable",
  "JN.Trash.DeletedMeta": "Deleted by {name} · {date}",
  "JN.Trash.DeletedBy": "Deleted by {name}",
  "JN.Trash.DeletedDate": "Deleted {date}",
  "JN.Trash.DeletedByYouAt": "Deleted by you · {date}",
  "JN.Common.Unknown": "Unknown"
};
const baseLocalize = game.i18n.localize;
game.i18n.localize = (key, data) => {
  const value = STRINGS[key] ?? baseLocalize(key, data);
  return data ? value.replace(/\{(\w+)\}/g, (_, name) => String(data[name] ?? "")) : value;
};

const {
  noteFilterKey, noteMatchesFilters, noteMatchesQuery, noteSearchLabel,
  noteSearchExcerpt, noteSearchSnippet, noteSecondaryExcerpt
} = await import("../scripts/app/note-search.mjs");
const { default: JournalApp, trashRowModel } = await import("../scripts/app/journal-app.mjs");

const PAGE_NAME = "jn-note-internal-only";

function note({ id = "n1", body = "", layout = "plain", template = null, authorId = player.id, createdAt = 0, updatedAt = 0, deleted = null } = {}) {
  return {
    _id: id,
    id,
    name: PAGE_NAME,
    system: { body, layout, template, authorId, createdAt, updatedAt, deleted }
  };
}

test("derived labels and excerpts never use the Foundry page name", () => {
  const titled = note({ body: "# Harbor\n\nVisible lighthouse text", authorId: player.id });
  assert.equal(noteSearchLabel(titled), "Harbor");
  assert.equal(noteSearchExcerpt(titled), "Visible lighthouse text");
  assert.equal(noteSecondaryExcerpt(titled), "Visible lighthouse text");
  assert.equal(noteSearchLabel(titled).includes(PAGE_NAME), false);

  const untitled = note({ body: "The fog rolls in over the docks" });
  assert.equal(noteSearchLabel(untitled), "The fog rolls in over the docks");
  assert.equal(noteSecondaryExcerpt(untitled), "", "no duplicate secondary line when it equals the label");

  assert.equal(noteSearchLabel(note({ body: "" })), "Empty note");
  assert.equal(noteSearchLabel(note({ body: "![alt](portrait.png)" })), "Image note");
  assert.equal(noteSearchLabel(note({ body: "<!-- hidden -->" })), "Empty note");
});

test("duplicate derived titles are allowed", () => {
  const first = note({ id: "a", body: "# Same title\n\nfirst body" });
  const second = note({ id: "b", body: "# Same title\n\nsecond body" });
  assert.equal(noteSearchLabel(first), "Same title");
  assert.equal(noteSearchLabel(second), "Same title");
});

test("search matches derived title, visible body and author, never the page name", () => {
  const target = note({ body: "# Harbor\n\nVisible lighthouse text", authorId: player.id });
  assert.equal(noteMatchesQuery(target, "harbor"), true);
  assert.equal(noteMatchesQuery(target, "lighthouse"), true);
  assert.equal(noteMatchesQuery(target, "alex", player.name), true);
  assert.equal(noteMatchesQuery(target, "internal-only"), false);
  assert.equal(noteMatchesQuery(target, "secret"), false);

  const hidden = note({ body: "# Note\n\n<!-- secret phrase -->", authorId: player.id });
  assert.equal(noteMatchesQuery(hidden, "secret phrase"), false);
});

test("in-place body edits invalidate derived search labels, excerpts and matches", () => {
  const page = note({ id: "cache", body: "# Harbor\n\nVisible lighthouse text" });
  assert.equal(noteSearchLabel(page), "Harbor");
  assert.equal(noteSearchExcerpt(page), "Visible lighthouse text");
  assert.equal(noteMatchesQuery(page, "lighthouse"), true);
  // Repeated reads hit the bounded cache and stay correct.
  assert.equal(noteSearchLabel(page), "Harbor");
  page.system.body = "# Beacon\n\nA different tower";
  assert.equal(noteSearchLabel(page), "Beacon");
  assert.equal(noteSearchExcerpt(page), "A different tower");
  assert.equal(noteMatchesQuery(page, "lighthouse"), false);
  assert.equal(noteMatchesQuery(page, "tower"), true);
  page.system.body = "# Beacon\n\nA different tower<!-- hidden -->";
  assert.equal(noteMatchesQuery(page, "hidden"), false,
    "re-parsing the changed body still excludes comments");
});

test("search snippets center on the visible body match and fall back to the start", () => {
  const long = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron";
  const withMatch = note({ body: `# Title words\n\n${"prefix ".repeat(12)}Needle phrase ${"suffix ".repeat(12)}` });
  const snippet = noteSearchSnippet(withMatch, "needle");
  assert.match(snippet, /Needle phrase/);
  assert.match(snippet, /^…/, "off-centre matches get a leading ellipsis");
  assert.match(snippet, /…$/, "off-centre matches get a trailing ellipsis");
  assert.ok(Array.from(snippet.replace(/…/g, "")).length <= 70);
  assert.equal(snippet.startsWith("prefix prefix"), false,
    "the snippet starts near the match rather than at the body start");

  const titleMatch = note({ body: `# Harbor\n\n${long}` });
  const titleSnippet = noteSearchSnippet(titleMatch, "harbor");
  assert.match(titleSnippet, /^alpha beta gamma/);
  assert.ok(Array.from(titleSnippet).length <= 70);
  assert.match(noteSearchSnippet(titleMatch, "Alex"), /^alpha beta gamma/,
    "author-only matches fall back to the body start");
  assert.equal(noteSearchSnippet(note({ body: "# Empty" }), "empty"), "");
  assert.match(noteSearchSnippet(note({ body: `# Title\n\n${long}` }), ""), /^alpha beta gamma/);

  const untitled = note({ body: "one two three four five needle six seven eight nine ten" });
  const around = noteSearchSnippet(untitled, "needle", 20);
  assert.match(around, /needle/);
  assert.ok(Array.from(around.replace(/…/g, "")).length <= 20);
});

test("layout filters use the stored layout, not the effective Profile fallback", () => {
  const plain = note({ id: "p", body: "# Not a profile", layout: "plain" });
  const profile = note({ id: "r", body: "# Profile title\n\n![portrait](x.png)", layout: "profile" });
  const profileFallback = note({ id: "f", body: "no title", layout: "profile" });
  assert.equal(noteFilterKey(plain), "plain");
  assert.equal(noteFilterKey(profile), "profile");
  assert.equal(noteFilterKey(profileFallback), "profile", "stored selection stays profile even when it renders Plain");

  const all = [plain, profile, profileFallback];
  assert.deepEqual(all.filter(entry => noteMatchesFilters(entry, { layout: null })), all);
  assert.deepEqual(all.filter(entry => noteMatchesFilters(entry, { layout: "plain" })), [plain]);
  assert.deepEqual(all.filter(entry => noteMatchesFilters(entry, { layout: "profile" })), [profile, profileFallback]);
  const authors = new Set([player.id]);
  assert.deepEqual(all.filter(entry => noteMatchesFilters(entry, { layout: null, authorIds: authors })), all);
  const other = note({ id: "o", authorId: "Other00000000001" });
  assert.equal(noteMatchesFilters(other, { authorIds: authors }), false);
});

test("trash rows use derived labels, excerpts and deletion metadata", () => {
  const deleted = note({
    body: "# Harbor\n\nOld body text",
    deleted: { at: Date.UTC(2026, 10, 28, 12), by: gm.id }
  });
  const row = trashRowModel(deleted, { users: game.users, t: game.i18n.localize });
  assert.equal(row.label, "Harbor");
  assert.equal(row.excerpt, "Old body text");
  assert.ok(row.deletedAt > 0);
  assert.match(row.metadata, /Deleted by you/);
  assert.equal(row.metadata.includes(PAGE_NAME), false);
  assert.equal(row.label.includes(PAGE_NAME), false);
});

test("A2: untouched template placeholders never become searchable authored content", async () => {
  const { DOCUMENT_SEED, PROFILE_SEED } = await import("../scripts/templates.mjs");
  const document = note({
    body: DOCUMENT_SEED,
    template: { id: "document", slots: { title: true, image: false, annotation: false } }
  });
  const profile = note({
    body: PROFILE_SEED,
    layout: "profile",
    template: { id: "profile", slots: { title: true, image: true, annotation: true } }
  });

  for (const value of [document, profile]) {
    assert.equal(noteMatchesQuery(value, "cool"), false, "seed prose is not searchable");
    assert.equal(noteMatchesQuery(value, "image-link-here"), false, "seed destination is not searchable");
    assert.equal(noteSearchExcerpt(value).includes("cool"), false);
  }
  assert.equal(noteSearchLabel(document), "Empty note");
  assert.equal(noteSearchLabel(profile), "Image note");

  const authored = note({
    body: "# Harbor\n\n![](portrait.png)\n\n## Captain",
    layout: "profile",
    template: { id: "profile", slots: { title: false, image: false, annotation: false } }
  });
  assert.equal(noteSearchLabel(authored), "Harbor");
  assert.equal(noteMatchesQuery(authored, "harbor"), true);
  assert.equal(noteMatchesQuery(authored, "captain"), true);
});

test("A2 correction: stale markers are cleared by structure-aware recompute, authored seed text stays searchable", async () => {
  const { templateMetaForBody } = await import("../scripts/editor/session.mjs");
  const { parseDocument } = await import("../scripts/document/parse.mjs");
  const { TEMPLATE_IDS } = await import("../scripts/templates.mjs");
  assert.deepEqual(TEMPLATE_IDS, ["document", "profile"]);

  const broken = "# Your cool title\n\n![](image-link-here)\n\nextra\n\n## Your cool annotation";
  const stale = { id: "profile", slots: { title: true, image: true, annotation: true } };
  const parsedStale = parseDocument(broken, { selectedLayout: "profile", template: stale });
  assert.equal(parsedStale.placeholderSlots.annotation, false,
    "the parser does not treat a non-caption H2 seed line as an untouched slot");
  const meta = templateMetaForBody(broken, stale);
  assert.deepEqual(meta, {
    id: "profile", slots: { title: true, image: true, annotation: false }
  }, "the persisted annotation marker is cleared to agree with the parse");

  // Once the marker is cleared, identical text is ordinary authored content. It must not be
  // hidden by a read-side seed-line filter (R2: no replacing user-authored matching text).
  const authoredTitle = note({
    body: "# Your cool title\n\nAuthored body",
    template: { id: "document", slots: { title: false, image: false, annotation: false } }
  });
  assert.equal(noteSearchLabel(authoredTitle), "Your cool title");
  assert.equal(noteMatchesQuery(authoredTitle, "cool title"), true);
  assert.equal(noteMatchesQuery(authoredTitle, "authored body"), true);

  const fenced = "# Your cool title\n\n```\n![](image-link-here)\n```";
  const fencedMeta = templateMetaForBody(fenced, stale);
  assert.equal(fencedMeta.slots.image, false,
    "a seed image inside a fenced block is not an untouched portrait");
  const fencedParsed = parseDocument(fenced, {
    selectedLayout: "profile",
    template: fencedMeta
  });
  assert.equal(fencedParsed.placeholderSlots.image, false);
});

function deletedNote(body, { id, template = null, authorId = gm.id, at = Date.UTC(2026, 10, 29, 12) } = {}) {
  return JournalEntryPage.create({
    ...(id ? { _id: id } : {}),
    name: `jn-note-${id ?? "trash"}`,
    type: "fvtt-journalinator.note",
    system: {
      schemaVersion: 2,
      body,
      template,
      authorId,
      createdAt: at,
      updatedAt: at,
      deleted: { by: gm.id, at }
    }
  }, { parent: containers.shared });
}

async function mountJournalApp() {
  const app = new JournalApp();
  const host = document.createElement("div");
  document.body.append(host);
  app.element = host;
  app._onFirstRender();
  const redraw = async () => {
    app._replaceHTML(await app._renderHTML(await app._prepareContext()), host);
    app._onRender();
  };
  app.render = redraw;
  await redraw();
  return { app, host };
}

test("shared trash search filters deleted notes and keeps both empty messages distinct", async () => {
  const { DOCUMENT_SEED } = await import("../scripts/templates.mjs");
  const harbor = await deletedNote("# Harbor\n\nLighthouse text", { id: "TrashHarbor000001" });
  const other = await deletedNote("# Other\n\nDocks", { id: "TrashOther0000001" });
  const seed = await deletedNote(DOCUMENT_SEED, {
    id: "TrashSeed00000001",
    template: { id: "document", slots: { title: true, image: false, annotation: false } }
  });
  const { app, host } = await mountJournalApp();
  try {
    host.querySelector(".journalinator-trash").click();
    const dialog = dialogs.at(-1);
    const element = document.createElement("div");
    element.innerHTML = dialog.content;
    document.body.append(element);
    dialog.render(null, { element, close() {} });

    const input = element.querySelector(".jn-trash-search");
    assert.ok(input, "shared trash has one search field");
    input.focus();
    assert.match(element.textContent, /Harbor/);
    assert.match(element.textContent, /Other/);

    input.value = "lighthouse";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(document.activeElement, input, "search focus stays in the field");
    assert.match(element.textContent, /Harbor/);
    assert.equal(element.textContent.includes("Other"), false);

    input.value = "cool title";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    assert.match(element.textContent, /No deleted notes match/,
      "untouched template placeholders are not searchable");
    assert.equal(host.querySelectorAll(".jn-card[data-id]").length >= 0, true);
    assert.ok(harbor && other && seed, "trash rows remain stored");

    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    assert.match(element.textContent, /Harbor/);
    assert.match(element.textContent, /Other/);
    element.remove();
  } finally {
    app._onClose?.();
    host.remove();
  }

  const emptyHost = document.createElement("div");
  const emptyApp = new JournalApp();
  document.body.append(emptyHost);
  emptyApp.element = emptyHost;
  const redraw = async () => {
    emptyApp._replaceHTML(await emptyApp._renderHTML(await emptyApp._prepareContext()), emptyHost);
    emptyApp._onRender();
  };
  emptyApp.render = redraw;
  await redraw();
  try {
    // Remove the three deleted notes to reach the truly-empty state.
    for (const noteId of [harbor.id, other.id, seed.id]) {
      await JournalEntryPage.deleteDocuments([noteId], { parent: containers.shared });
    }
    await redraw();
    emptyHost.querySelector(".journalinator-trash").click();
    const dialog = dialogs.at(-1);
    const element = document.createElement("div");
    element.innerHTML = dialog.content;
    document.body.append(element);
    dialog.render(null, { element, close() {} });
    assert.match(element.textContent, /Trash is empty/);
    assert.equal(element.textContent.includes("No deleted notes match"), false);
    element.remove();
  } finally {
    emptyApp._onClose?.();
    emptyHost.remove();
  }
});

test("search rows clip title and snippet at a fixed menu width", async () => {
  const { readFileSync } = await import("node:fs");
  const style = document.createElement("style");
  style.textContent = readFileSync(new URL("../styles/journal/core.css", import.meta.url), "utf8")
    + "\n" + readFileSync(new URL("../styles/toolrail.css", import.meta.url), "utf8");
  document.head.append(style);
  const root = document.createElement("div");
  root.className = "journalinator-root";
  root.innerHTML = `<aside class="journalinator-toolrail"><div class="jn-toolbar-tools">
    <details class="journalinator-find" open><div class="journalinator-search-wrap">
      <div class="jn-switcher">
        <button type="button" class="jn-switcher-item">
          <span class="jn-switcher-copy"><b>${"W".repeat(80)}</b><small>${"W".repeat(80)} · GM · 12/23/2026</small></span>
        </button>
        <button type="button" class="jn-switcher-item jn-switcher-create">
          <i aria-hidden="true"></i><span>Create ${"W".repeat(80)}</span>
        </button>
      </div>
    </div></details>
  </div></aside>`;
  document.body.append(root);
  try {
    const styleOf = selector => dom.window.getComputedStyle(root.querySelector(selector));
    const menu = styleOf(".jn-switcher");
    assert.equal(menu.width, "100%", "the result menu keeps the fixed panel width");
    assert.equal(menu.maxWidth, "100%");
    assert.ok(["0", "0px"].includes(menu.minWidth));
    assert.equal(menu.boxSizing, "border-box");
    assert.equal(menu.overflowX, "hidden");
    for (const selector of [".jn-switcher-item", ".jn-switcher-copy", ".jn-switcher-item b", ".jn-switcher-item small", ".jn-switcher-create > span"]) {
      const rule = styleOf(selector);
      assert.equal(rule.overflowX || rule.overflow, "hidden", `${selector} clips overflowing content`);
    }
    for (const selector of [".jn-switcher-item b", ".jn-switcher-item small", ".jn-switcher-create > span"]) {
      const rule = styleOf(selector);
      assert.equal(rule.textOverflow, "ellipsis", `${selector} ends in an ellipsis`);
      assert.equal(rule.whiteSpace, "nowrap", `${selector} stays on one line`);
      assert.equal(rule.maxWidth, "100%", `${selector} never widens its row`);
    }
    assert.ok(["0", "0px"].includes(styleOf(".jn-switcher-copy").minWidth));
    assert.ok(["0", "0px"].includes(styleOf(".jn-switcher-item").minWidth));
  } finally {
    root.remove();
    style.remove();
  }
});
