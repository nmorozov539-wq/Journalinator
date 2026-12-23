/**
 * Author colours reach the real canvas paint for pins and threads and follow live Foundry
 * user-colour changes without rewriting stored colour data.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter", "getSelection"
]) if (dom.window[key]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const alice = makeUser("AuthorCanvasAlice", { isGM: true, name: "Alice" });
const bob = makeUser("AuthorCanvasBob01", { name: "Bob" });
alice.color = "#3366cc";
bob.color = "#cc3366";
const env = installFoundry({ user: alice, users: [alice, bob] });
await makeContainers(env);
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { renderLink } = await import("../scripts/appearance/render/link.mjs");
const { renderPin } = await import("../scripts/appearance/render/pin.mjs");
const { resolveLink } = await import("../scripts/appearance/resolve/link.mjs");
const { resolvePin } = await import("../scripts/appearance/resolve/pin.mjs");
const { builtinDefinitions } = await import("../scripts/appearance/builtins.mjs");
const { mutedThreadColor } = await import("../scripts/author-colors.mjs");
const { registerSocket } = await import("../scripts/socket.mjs");
registerSocket();

const definitions = builtinDefinitions();
const registry = {
  get(kind, id) {
    return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
  }
};
const facade = {
  renderers: { renderLink, renderPin },
  definitions: {
    list({ kind } = {}) {
      return definitions.filter(definition => !kind || definition.kind === kind)
        .map(definition => ({ ...definition }));
    },
    get(kind, id) {
      return definitions.find(definition => definition.kind === kind && definition.id === id) ?? null;
    }
  }
};
const colorFor = id => globalThis.game?.users?.get?.(id)?.color ?? null;
const skin = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const makeNote = (id, body, authorId) => ({
  _id: id, name: `jn-note-${id}`,
  system: {
    body, layout: "plain", skin, authorId, links: [], attachment: { mainPinEnabled: true }
  }
});
const noteA = makeNote("AuthorNoteA", "# A", bob.id);
const noteB = makeNote("AuthorNoteB", "# B", alice.id);
const link = {
  id: "authorLink1", targetId: noteB._id, sourceAnchorId: "main", targetAnchorId: "main",
  color: "link2", secondaryColor: "link1", material: "linen", thickness: 4, slack: 0.09,
  pattern: "continuous", ends: "standard", label: "", direction: "one", lineStyle: "solid",
  origin: "drawn", edited: false, createdBy: bob.id,
  appearance: {
    version: 1, revision: 0, lastWrite: null,
    values: { link: {
      materialId: "journalinator:link-linen", thickness: 4, hang: 0.09,
      color: { type: "literal", value: "#ff0000" },
      secondaryColor: { type: "literal", value: "#00ff00" },
      pattern: "continuous", ends: "standard"
    } }
  }
};
noteA.system.links = [link];
const notes = [noteA, noteB];
const layout = {
  cards: {
    [noteA._id]: {
      x: 20, y: 40, rotation: 0, sizing: { mode: "manual", width: 220, minHeight: 120 },
      autoSizeOrigin: { x: 130, y: 40 }, ports: ["right"],
      anchors: {
        main: { kind: "main", x: 0.5, y: 0, createdBy: bob.id, appearance: null },
        extra: {
          kind: "minor", x: 0.5, y: 0.8, createdBy: bob.id,
          appearance: {
            version: 1, revision: 0, lastWrite: null,
            values: { pin: { definitionId: "journalinator:pin-enamel", color: "#ff0000" } }
          }
        }
      }
    },
    [noteB._id]: {
      x: 560, y: 40, rotation: 0, sizing: { mode: "manual", width: 220, minHeight: 120 },
      autoSizeOrigin: { x: 670, y: 40 }, ports: ["left"],
      anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: alice.id, appearance: null } }
    }
  },
  labels: {},
  pins: {
    free: { noteId: "", x: 900, y: 300, createdBy: bob.id, appearance: null }
  },
  pinLinks: {}
};

const canvas = new JournalCanvas({
  onSelectNote() {},
  onBoardPinAction() {},
  resolveLinkAppearance({ noteId, link: current }) {
    if (!current?.appearance) return null;
    const raw = current.appearance.values?.link ?? {};
    const note = current.sourceId ? null : noteId ? notes.find(entry => entry._id === noteId) : null;
    return resolveLink(raw, {
      registry, creatorPlayerId: current.createdBy ?? "", noteAuthorId: note?.system?.authorId ?? "",
      playerColorFor: colorFor
    }).value;
  },
  resolvePinAppearance(context) {
    const anchor = context.attached
      ? layout.cards[context.noteId]?.anchors?.[context.anchorId] : null;
    const pin = context.attached ? null : layout.pins?.[context.pinId];
    const source = context.attached ? anchor : pin;
    if (!source?.appearance) return null;
    const note = context.attached
      ? notes.find(entry => entry._id === context.noteId)
      : pin?.noteId ? notes.find(entry => entry._id === pin.noteId) : null;
    return resolvePin(source.appearance.values?.pin ?? {}, {
      registry, creatorPlayerId: source.createdBy ?? "",
      noteAuthorId: note?.system?.authorId ?? "", playerColorFor: colorFor
    }).value;
  }
});
canvas.setAppearance(facade, null);
canvas.pinsEnabled = true;
document.body.append(canvas.root);
canvas.root.getBoundingClientRect = () => ({
  left: 0, top: 0, width: 1400, height: 900, right: 1400, bottom: 900, x: 0, y: 0
});

function capturePaint() {
  canvas.update(notes, layout);
  const thread = canvas.svg.querySelector('g[data-id="authorLink1"] .jn-ap-link');
  const pin = canvas.root.querySelector('[data-pin-ref="n:AuthorNoteA:extra"] .jn-amber-pin-gem');
  return {
    thread: thread?.style.getPropertyValue("--jn-ap-link-primary"),
    pin: pin?.dataset.playerColor
  };
}

test("canvas paints author colours, ignores stored colours and updates live on user colour change", () => {
  try {
    const before = capturePaint();
    assert.equal(before.thread, mutedThreadColor("#cc3366"));
    assert.notEqual(before.thread, mutedThreadColor("#ff0000"));
    assert.equal(before.pin, "#cc3366", "pin uses the creator colour as-is");
    assert.notEqual(before.pin, "#ff0000", "stored pin colour is ignored for drawing");

    bob.color = "#22aa55";
    const after = capturePaint();
    assert.equal(after.thread, mutedThreadColor("#22aa55"),
      "old thread follows the creator's new Foundry colour");
    assert.equal(after.pin, "#22aa55", "old pin follows the creator's new Foundry colour");
  } finally {
    canvas.disconnectGeometry();
    canvas.root.remove();
  }
});
