import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

import {
  NEUTRAL_AUTHOR_COLOR, mutedThreadColor, resolveAuthorColor, resolveAuthorId
} from "../scripts/author-colors.mjs";
import { resolveLink } from "../scripts/appearance/resolve/link.mjs";
import { resolvePin } from "../scripts/appearance/resolve/pin.mjs";
import { builtinDefinitions } from "../scripts/appearance/builtins.mjs";
import { literalColor, normalizeHex } from "../scripts/appearance/schema.mjs";
import { normalizePinLink } from "../scripts/board-pins.mjs";
import { splitLinkPair } from "../scripts/route-notes.mjs";
import { creationAppearanceForPlacement } from "../scripts/appearance/creation-defaults.mjs";
import { buildPrivateTransfer, importPrivateTransfer } from "../scripts/private-transfer.mjs";
import { emptyWorkspace } from "../scripts/store/private-store/workspace.mjs";
import { renderLink } from "../scripts/appearance/render/link.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) if (dom.window[key]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.showdown = showdown;

const definitions = builtinDefinitions();
const registry = {
  revision: 0,
  get(kind, id) {
    return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
  }
};
const colors = new Map([["alice", "#3366cc"], ["bob", "#cc3366"]]);
const colorFor = id => colors.get(id);

test("author colour resolution prefers creator, then source author, then neutral", () => {
  assert.equal(resolveAuthorId({ creatorId: "bob", noteAuthorId: "alice" }), "bob");
  assert.equal(resolveAuthorId({ creatorId: "", noteAuthorId: "alice" }), "alice");
  assert.equal(resolveAuthorId({}), "");
  assert.deepEqual(
    resolveAuthorColor({ creatorId: "bob", noteAuthorId: "alice", colorFor }),
    { authorId: "bob", authorColor: "#cc3366", color: "#cc3366" }
  );
  assert.deepEqual(
    resolveAuthorColor({ creatorId: "", noteAuthorId: "alice", colorFor }),
    { authorId: "alice", authorColor: "#3366cc", color: "#3366cc" }
  );
  assert.deepEqual(
    resolveAuthorColor({ colorFor }),
    { authorId: null, authorColor: NEUTRAL_AUTHOR_COLOR, color: NEUTRAL_AUTHOR_COLOR }
  );
  assert.equal(resolveAuthorColor({ creatorId: "deleted", colorFor }).authorColor,
    NEUTRAL_AUTHOR_COLOR, "a recorded but missing creator does not silently adopt another author");
});

test("threads are slightly muted while pins keep the author colour as-is", () => {
  const muted = mutedThreadColor("#3366cc");
  assert.notEqual(muted, "#3366cc");
  assert.equal(muted, mutedThreadColor("#3366cc"), "deterministic");
  assert.equal(normalizeHex(muted), muted);
  assert.equal(mutedThreadColor("not-a-colour"), mutedThreadColor(NEUTRAL_AUTHOR_COLOR));
  const mutedBright = mutedThreadColor("#ffffff");
  assert.equal(mutedBright, "#ffffff", "white has no chroma to mute");
});

test("link resolution publishes author thread colour while keeping stored colours readable", () => {
  const values = {
    materialId: "journalinator:link-linen", thickness: 7, hang: 0.09,
    color: literalColor("#ff0000"), secondaryColor: literalColor("#00ff00")
  };
  const resolved = resolveLink(values, {
    registry, creatorPlayerId: "bob", noteAuthorId: "alice", playerColorFor: colorFor
  }).value;
  assert.equal(resolved.color, "#ff0000", "stored primary colour stays in data");
  assert.equal(resolved.secondaryColor, "#00ff00", "stored accent colour stays in data");
  assert.equal(resolved.authorId, "bob");
  assert.equal(resolved.authorColor, "#cc3366");
  assert.equal(resolved.threadColor, mutedThreadColor("#cc3366"));

  colors.set("bob", "#22aa55");
  const moved = resolveLink(values, {
    registry, creatorPlayerId: "bob", playerColorFor: colorFor
  }).value;
  assert.equal(moved.threadColor, mutedThreadColor("#22aa55"), "follows the live user colour");
  colors.set("bob", "#cc3366");

  const byNote = resolveLink(values, {
    registry, noteAuthorId: "alice", playerColorFor: colorFor
  }).value;
  assert.equal(byNote.threadColor, mutedThreadColor("#3366cc"),
    "missing creator falls back to source-note author");
  const neutral = resolveLink(values, { registry, playerColorFor: colorFor }).value;
  assert.equal(neutral.threadColor, mutedThreadColor(NEUTRAL_AUTHOR_COLOR));
});

test("pin resolution ignores stored overrides and follows the live creator colour", () => {
  const raw = { definitionId: "journalinator:pin-enamel", playerId: "alice", color: "#123456" };
  const resolved = resolvePin(raw, {
    registry, creatorPlayerId: "bob", noteAuthorId: "alice", playerColorFor: colorFor
  }).value;
  assert.equal(resolved.color, "#123456");
  assert.equal(resolved.playerColor, "#cc3366", "creator wins over stored colour and legacy playerId");
  assert.equal(resolved.authorId, "bob");
  colors.set("bob", "#ffee00");
  assert.equal(resolvePin(raw, {
    registry, creatorPlayerId: "bob", playerColorFor: colorFor
  }).value.playerColor, "#ffee00");
  colors.set("bob", "#cc3366");
});

test("rendered link uses author colour instead of stored hex", () => {
  const doc = dom.window.document;
  const appearance = resolveLink({
    color: literalColor("#ff0000"), secondaryColor: literalColor("#00ff00")
  }, { registry, creatorPlayerId: "bob", playerColorFor: colorFor }).value;
  const result = renderLink({ appearance, path: "M0 0 Q10 10 20 0", document: doc });
  const group = result.fragment.firstChild;
  assert.equal(group.style.getPropertyValue("--jn-ap-link-primary"), mutedThreadColor("#cc3366"));
  assert.notEqual(group.style.getPropertyValue("--jn-ap-link-primary"), "#ff0000");
});

test("new pin links store creator identity and preserve it through updates", () => {
  const link = normalizePinLink({
    source: "p:one", target: "p:two", createdBy: "alice"
  }, { thickness: 4 });
  assert.equal(link.createdBy, "alice");
  const updated = normalizePinLink(link, { pattern: "alternating", color: "link2" });
  assert.equal(updated.createdBy, "alice", "style updates never rewrite identity");
  assert.equal(updated.pattern, "alternating");
});

test("route splits keep the original thread author", () => {
  const pair = splitLinkPair({
    link: { id: "l1", targetId: "b", createdBy: "alice", appearance: { version: 1, values: {} } },
    noteId: "c", firstId: "n1", secondId: "n2", senderUserId: "bob"
  });
  assert.equal(pair.first.createdBy, "alice");
  assert.equal(pair.second.createdBy, "alice");
  const legacy = splitLinkPair({
    link: { id: "l2", targetId: "b" }, noteId: "c", firstId: "n3", secondId: "n4",
    senderUserId: "bob"
  });
  assert.equal(legacy.first.createdBy, "bob", "no recorded creator falls back to the actor");
});

test("fresh link and pin creation envelopes omit colour overrides", () => {
  const link = creationAppearanceForPlacement({
    stored: { placement: { link: {
      materialId: "journalinator:link-double", thickness: 4, hang: 0.2,
      color: literalColor("#ff0000"), secondaryColor: literalColor("#00ff00"),
      pattern: "continuous", ends: "standard"
    } } }
  }, "link");
  assert.equal(link.values.link.materialId, "journalinator:link-double");
  assert.equal(Object.hasOwn(link.values.link, "color"), false);
  assert.equal(Object.hasOwn(link.values.link, "secondaryColor"), false);
  const pin = creationAppearanceForPlacement({
    stored: { placement: { pin: {
      definitionId: "journalinator:pin-brass", playerId: "alice", color: "#123456"
    } } }
  }, "pin");
  assert.equal(pin.values.pin.definitionId, "journalinator:pin-brass");
  assert.equal(Object.hasOwn(pin.values.pin, "color"), false);
  assert.equal(Object.hasOwn(pin.values.pin, "playerId"), false);
});

test("private transfers keep creator identity on notes, links, anchors, pins and pin links", () => {
  const workspace = emptyWorkspace();
  workspace.layout.subBoards = {
    default: { x: -100, y: -100, width: 3000, height: 2000, name: "Test board" }
  };
  workspace.notes.alpha = {
    id: "alpha", body: "# Alpha", revision: 2, layout: "plain",
    skin: { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 },
    attachment: { mainPinEnabled: true, mainSnapRadius: 24, minorSnapRadius: 6, pinStyle: "default" },
    links: [{
      id: "link1", targetId: "beta", color: "link2", secondaryColor: "link1",
      material: "linen", thickness: 4, slack: 0.1, pattern: "continuous", ends: "standard",
      origin: "drawn", edited: false, createdBy: "alice", routeAnchors: [],
      sourceAnchorId: "main", targetAnchorId: "main", sourcePinRef: "p:pin1",
      targetPinRef: "n:beta:main", label: "", direction: "one", lineStyle: "solid",
      pins: []
    }],
    authorId: "alice", createdAt: 1, updatedAt: 2, schemaVersion: 2, deleted: null, lastSave: null
  };
  workspace.notes.beta = {
    ...structuredClone(workspace.notes.alpha), id: "beta", body: "# Beta", links: []
  };
  workspace.layout.cards.alpha = {
    x: 0, y: 0, rotation: 0,
    sizing: { mode: "manual", width: 300, minHeight: 150 },
    autoSizeOrigin: { x: 150, y: 0 }, ports: ["right"],
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: "alice" } }
  };
  workspace.layout.cards.beta = {
    ...structuredClone(workspace.layout.cards.alpha), x: 500,
    anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: "bob" } }
  };
  workspace.layout.pins.pin1 = {
    noteId: "alpha", x: 0.2, y: 0.8, isDefault: false, createdBy: "bob"
  };
  workspace.layout.pinLinks.pinLink1 = {
    source: "p:pin1", target: "n:beta:main", createdBy: "alice",
    color: "", secondaryColor: "", material: "linen", thickness: 7, slack: 0,
    pattern: "continuous", ends: "standard"
  };
  const packed = buildPrivateTransfer(workspace, ["alpha", "beta"], {
    fromUserId: "alice", toUserId: "bob", allowSelf: true
  });
  const destination = emptyWorkspace();
  destination.layout.subBoards = {
    default: { x: -100, y: -100, width: 3000, height: 2000, name: "Test board" }
  };
  const imported = importPrivateTransfer(destination, packed, "bob", {
    placement: { x: 100, y: 100 }
  });
  const alpha = Object.values(imported.workspace.notes).find(note => note.body === "# Alpha");
  assert.equal(alpha.authorId, "alice");
  assert.equal(alpha.links[0].createdBy, "alice");
  assert.equal(imported.workspace.layout.cards[alpha.id].anchors.main.createdBy, "alice");
  assert.ok(Object.values(imported.workspace.layout.pins).some(pin => pin.createdBy === "bob"));
  const pinLink = Object.values(imported.workspace.layout.pinLinks)[0];
  assert.equal(pinLink.createdBy, "alice");
});

test("themed dual-contrast halos keep dark and light author colours visible", async () => {
  const { readFileSync } = await import("node:fs");
  const stylized = readFileSync(new URL("../styles/stylized.css", import.meta.url), "utf8");
  const panel = readFileSync(new URL("../styles/appearance-panel.css", import.meta.url), "utf8");
  assert.match(stylized, /\.jn-canvas \.jn-pin-layer \.jn-pin,[\s\S]*?filter:\s*drop-shadow\([^)]*rgba\(255, 255, 255/);
  assert.match(stylized, /\.jn-canvas \.jn-link-strokes,[\s\S]*?filter:\s*drop-shadow\([^)]*rgba\(255, 255, 255/);
  assert.match(panel, /\.jn-canvas \.jn-ap-link\s*\{[\s\S]*?drop-shadow\([^)]*rgba\(0, 0, 0/);
  assert.match(panel, /\.jn-canvas \.jn-pin-appearance-art\s*\{[\s\S]*?drop-shadow\([^)]*rgba\(255, 255, 255/);
});
