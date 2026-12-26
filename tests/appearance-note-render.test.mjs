/**
 * Stage 6 canonical note paint.
 *
 * The card hosts `renderNote` output when the host supplies resolved NoteSettings and the
 * renderNote adapter. The in-place Markdown source, card root, geometry, pins and stamps stay
 * host-owned, and the legacy card render is unchanged without those seams.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of [
  "document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"
]) globalThis[key] = dom.window[key];
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const gm = makeUser("NoteRenderGM0001", { isGM: true, name: "GM" });
const env = installFoundry({ user: gm, users: [gm] });
await makeContainers(env);
// Production Foundry always provides `cleanHTML`; the visual suite simulates it so these
// tests exercise rendering, not the fail-closed fallback (covered in document-render tests).
foundry.utils.cleanHTML = html => html;
const { registerSocket } = await import("../scripts/socket.mjs");
const { default: JournalCanvas } = await import("../scripts/app/canvas.mjs");
const { renderNote } = await import("../scripts/appearance/render/note.mjs");
const { resolveNote } = await import("../scripts/appearance/resolve/note.mjs");
const { createRegistry } = await import("../scripts/appearance/registry.mjs");
const { installGeneratedBuiltins } = await import("../scripts/appearance/builtins.mjs");
const { pinRef } = await import("../scripts/board-pins.mjs");
registerSocket();

const literal = value => ({ type: "literal", value });
const registry = createRegistry();
installGeneratedBuiltins(registry);

const facade = {
  renderers: {
    renderNote: input => renderNote({
      ...input,
      registry,
      registryRevision: registry.revision
    })
  },
  definitions: {
    list: options => registry.list(options),
    get: (kind, id) => registry.get(kind, id)
  }
};

function rawAppearance(overrides = {}) {
  const base = {
    rendererId: "journalinator:plain",
    autoRenderers: [],
    material: {
      definitionId: "journalinator:paper-amber",
      color: literal("#ead9b4"),
      ink: literal("#3c2b19"),
      font: "default",
      texture: { enabled: false, definitionId: null, scale: 1, strength: 1 },
      image: { enabled: false, asset: null, strength: 1 }
    },
    effects: {
      edge: { definitionId: "journalinator:edge-rectangle", amount: 0 },
      tilt: { enabled: false, seed: 1, amplitude: 0 },
      shadow: { definitionId: "journalinator:shadow-paper" }
    }
  };
  return resolveNote({ ...base, ...overrides }, { registry, noteSeed: 1 }).value;
}

const SKIN = { paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0 };
const ATTACHMENT = { mainPinEnabled: true, mainSnapRadius: 1, minorSnapRadius: 1, pinStyle: "enamel" };
const makeNote = (id, body = "", extra = {}) => ({
  _id: id,
  name: `jn-note-${id}`,
  system: {
    body, layout: "plain", skin: SKIN, authorId: gm.id, links: [], attachment: ATTACHMENT, ...extra
  }
});
const makeCard = (x, y, extra = {}) => ({ x, y, rotation: 0, ...extra });
const makeLayout = (notes, extra = {}) => ({
  cards: Object.fromEntries(notes.map((note, index) => [note._id, makeCard(10 + index * 340, 20)])),
  labels: {}, pins: {}, pinLinks: {}, ...extra
});

function makeCanvas({ canonical = true, appearances = new Map(), measure = null } = {}) {
  const resolved = [];
  const callbacks = {
    onSelectNote() {},
    ...(canonical ? {
      resolveNoteAppearance(noteId) {
        const value = appearances.get(noteId);
        if (value !== undefined) return value;
        return rawAppearance();
      }
    } : {}),
    ...(measure ? { measure } : {})
  };
  const canvas = new JournalCanvas(callbacks);
  if (canonical) canvas.setAppearance(facade, null);
  canvas.pinsEnabled = true;
  document.body.append(canvas.root);
  canvas.root.getBoundingClientRect = () => ({
    left: 0, top: 0, width: 1200, height: 800, right: 1200, bottom: 800, x: 0, y: 0
  });
  return { canvas, resolved };
}

function cleanup(canvas) {
  canvas.disconnectGeometry();
  canvas.root.remove();
}

const cardOf = (canvas, note) => canvas.root.querySelector(`.jn-card[data-id="${note._id}"]`);
const paperOf = card => card?.querySelector(":scope > .jn-card-paper");
const bodyOf = card => paperOf(card)?.querySelector(":scope > .jn-note-body");

test("canonical renderNote output drives the card while the legacy path stays exact", () => {
  const note = makeNote("RenderCanonicalA", "# Title\n\nBody text");
  const notes = [note];
  const layout = makeLayout(notes);
  const { canvas } = makeCanvas();

  canvas.update(notes, layout);
  const card = cardOf(canvas, note);
  const paper = paperOf(card);
  const body = bodyOf(card);
  assert.ok(card, "card rendered");
  assert.equal(card.dataset.jnRenderer, "journalinator:plain");
  assert.ok(paper.classList.contains("jn-card-paper"));
  assert.ok(paper.classList.contains("jn-ap-note-paper"), "the host paper is adapted, not nested");
  assert.equal(paper.parentElement, card);
  assert.equal(card.querySelectorAll(":scope > .jn-card-paper").length, 1);
  assert.equal(card.querySelectorAll(".jn-ap-note-paper").length, 1, "never two competing papers");
  assert.match(body.textContent, /Title/);
  assert.match(body.textContent, /Body text/);
  assert.equal(body.hasAttribute("data-jn-appearance-body"), true);
  assert.equal(paper.style.width, "100%", "paper shares the root rectangle");
  assert.equal(paper.style.height, "", "the root min-height owns vertical sizing");
  assert.equal(note.system.body, "# Title\n\nBody text", "rendering never rewrites Markdown");
  assert.equal(card.querySelector(".jn-card-resize")?.parentElement, card);
  assert.equal(card.querySelector(".jn-card-stamps")?.parentElement, card);
  cleanup(canvas);

  const legacy = makeCanvas({ canonical: false });
  legacy.canvas.update(notes, layout);
  const legacyCard = cardOf(legacy.canvas, note);
  assert.equal(legacyCard.querySelector(".jn-ap-note-paper"), null);
  assert.equal(legacyCard.dataset.jnRenderer, undefined);
  assert.match(legacyCard.className, /jn-skin-paper-amber/);
  assert.match(bodyOf(legacyCard).textContent, /Body text/);
  cleanup(legacy.canvas);
});

test("open editor source and caret survive appearance re-renders", () => {
  const note = makeNote("RenderEditorA", "Original body");
  const notes = [note];
  const layout = makeLayout(notes);
  const appearances = new Map([[note._id, rawAppearance()]]);
  const { canvas } = makeCanvas({ appearances });

  canvas.update(notes, layout);
  const card = cardOf(canvas, note);
  const source = document.createElement("textarea");
  source.className = "jn-source-input";
  source.value = "Original body";
  source.setSelectionRange(4, 7);
  card.append(source);
  canvas.setEditingNote(note._id);

  appearances.set(note._id, rawAppearance({
    material: {
      definitionId: "journalinator:paper-parchment",
      color: literal("#112233"),
      ink: literal("#f0ead0"),
      font: "serif",
      texture: { enabled: false, definitionId: null, scale: 1, strength: 1 },
      image: { enabled: false, asset: null, strength: 1 }
    }
  }));
  canvas.update(notes, layout);

  assert.equal(card.querySelector(".jn-source-input"), source, "the source surface was not rebuilt");
  assert.equal(source.value, "Original body");
  assert.equal(source.selectionStart, 4);
  assert.equal(source.selectionEnd, 7);
  assert.equal(note.system.body, "Original body");
  assert.match(paperOf(card).getAttribute("style"), /background-color:\s*(#112233|rgb\(17, 34, 51\))/i);
  cleanup(canvas);
});

test("missing custom renderer falls back to the full body and keeps its stored ID visible", () => {
  const body = "# Still here\n\nEvery readable body line remains.";
  const note = makeNote("RenderMissingA", body);
  const notes = [note];
  const layout = makeLayout(notes);
  const appearance = { ...rawAppearance(), rendererId: "ext:missing-renderer" };
  const { canvas } = makeCanvas({ appearances: new Map([[note._id, appearance]]) });

  canvas.update(notes, layout);
  const card = cardOf(canvas, note);
  assert.equal(card.dataset.jnRenderer, "journalinator:plain", "the host reports a readable fallback");
  assert.equal(card.dataset.jnRendererRequested, "ext:missing-renderer",
    "the stored renderer ID is not silently substituted");
  assert.match(card.dataset.jnNoteDiagnostic ?? "", /missing-definition/);
  assert.match(card.querySelector(".jn-card-appearance-diagnostic")?.textContent ?? "", /missing|unavailable/i);
  assert.match(bodyOf(card).textContent, /Still here/);
  assert.match(bodyOf(card).textContent, /Every readable body line/);
  assert.equal(note.system.body, body);
  assert.equal(appearance.rendererId, "ext:missing-renderer", "the resolved input is never mutated");
  cleanup(canvas);
});

test("auto sizing measures at the fixed paper width, keeps manual sizes and a fixed main pin", () => {
  const note = makeNote("RenderSizeA", "# Sized\n\nBody that measures tall.");
  const notes = [note];
  const layout = makeLayout(notes, {
    cards: {
      [note._id]: makeCard(10, 20, {
        anchors: {
          main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id }
        }
      })
    }
  });
  let measuredWidth = null;
  const measure = payload => {
    if (payload.kind === "text") return 180;
    if (payload.kind === "height") {
      measuredWidth = payload.width;
      return 260;
    }
    return null;
  };
  const { canvas } = makeCanvas({ measure });
  canvas.update(notes, layout);
  const card = cardOf(canvas, note);
  assert.equal(card.style.width, "440px", "automatic paper uses the fixed width for its type");
  assert.equal(card.style.maxWidth, "440px", "the legacy CSS cap cannot shrink automatic paper");
  assert.equal(card.style.minHeight, "260px", "automatic paper uses the measured height at the fixed width");
  assert.equal(measuredWidth, 440);
  const pinBefore = canvas.root.querySelector(`[data-pin-ref="${pinRef(note._id, "main")}"]`);
  const leftBefore = pinBefore?.style.left;
  const topBefore = pinBefore?.style.top;
  assert.ok(pinBefore, "main pin painted");

  // Repainting material/effects on the same card leaves the logical pin fixed.
  canvas.setAppearance(facade, null);
  const appearances = new Map([[note._id, rawAppearance({
    material: {
      definitionId: "journalinator:paper-parchment",
      color: literal("#112233"),
      ink: literal("#f0ead0"),
      font: "serif",
      texture: { enabled: false, definitionId: null, scale: 1, strength: 1 },
      image: { enabled: false, asset: null, strength: 1 }
    }
  })]]);
  canvas.callbacks.resolveNoteAppearance = id => appearances.get(id) ?? null;
  canvas.update(notes, layout);
  const pinAfter = canvas.root.querySelector(`[data-pin-ref="${pinRef(note._id, "main")}"]`);
  assert.equal(pinAfter?.style.left, leftBefore, "appearance changes do not move the logical pin");
  assert.equal(pinAfter?.style.top, topBefore);
  cleanup(canvas);

  const manualLayout = {
    ...layout,
    cards: {
      [note._id]: makeCard(10, 20, {
        sizing: { mode: "manual", width: 360, minHeight: 300 },
        anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } }
      })
    }
  };
  const manual = makeCanvas({ measure });
  manual.canvas.update(notes, manualLayout);
  const manualCard = cardOf(manual.canvas, note);
  assert.equal(manualCard.style.width, "360px", "manual width wins over the proposal");
  assert.equal(manualCard.style.minHeight, "300px", "manual minimum height wins");
  assert.ok(manualCard.classList.contains("jn-sized"));
  const manualPin = manual.canvas.root.querySelector(`[data-pin-ref="${pinRef(note._id, "main")}"]`);
  assert.ok(manualPin, "manual cards still paint the logical main pin");
  cleanup(manual.canvas);
});

test("ordinary image cards render in the shared canvas, measure the figure and keep manual sizes", () => {
  const body = "# Trail\n\n![Map](map.png) <!--jn-image:right-->\nCaption line\n\nBody below.";
  const note = makeNote("RenderImageCardA", body);
  const notes = [note];
  const layout = makeLayout(notes);
  const payloads = [];
  const measure = payload => {
    if (payload.kind === "text") return 120;
    if (payload.kind === "height") {
      payloads.push(payload);
      return 420;
    }
    return null;
  };
  const appearance = rawAppearance({ rendererId: "journalinator:auto" });
  const { canvas } = makeCanvas({ appearances: new Map([[note._id, appearance]]), measure });
  canvas.update(notes, layout);
  const card = cardOf(canvas, note);
  assert.equal(card.dataset.jnRenderer, "journalinator:document");
  assert.doesNotMatch(card.className, /jn-card-profile/);
  const figure = card.querySelector(".jn-note-body figure.jn-image.jn-image-right");
  assert.ok(figure, "the reader uses the same content-owned image figure");
  assert.equal(figure.querySelector(".jn-image-caption")?.textContent.trim(), "Caption line");
  assert.equal(card.querySelector(".jn-note-body img.jn-profile-portrait"), null);
  assert.equal(card.querySelector(".jn-profile-caption"), null);
  assert.equal(note.system.body, body);
  const measured = payloads.at(-1);
  assert.ok(measured?.html.includes("jn-image jn-image-right"), "measurement sees the rendered figure");
  assert.notEqual(measured?.layout, "profile");
  assert.equal(card.style.width, "440px");
  assert.equal(card.style.minHeight, "420px");
  cleanup(canvas);

  const manualLayout = {
    ...layout,
    cards: {
      [note._id]: makeCard(10, 20, {
        sizing: { mode: "manual", width: 340, minHeight: 300 },
        anchors: { main: { kind: "main", x: 0.5, y: 0, createdBy: gm.id } }
      })
    }
  };
  const manual = makeCanvas({ appearances: new Map([[note._id, appearance]]), measure });
  manual.canvas.update(notes, manualLayout);
  const manualCard = cardOf(manual.canvas, note);
  assert.equal(manualCard.style.width, "340px", "manual width is preserved for image notes");
  assert.equal(manualCard.style.minHeight, "300px");
  assert.ok(manualCard.querySelector(".jn-image-right"));
  assert.match(manualCard.className, /jn-card-document/);
  cleanup(manual.canvas);
});

test("a late image load invalidates only its card and remeasures the rendered figure", () => {
  const note = makeNote("RenderLateImageA", "# Trail\n\n![Map](map.png)\nCaption");
  const notes = [note];
  const layout = makeLayout(notes);
  let loaded = false;
  const payloads = [];
  const measure = payload => {
    if (payload.kind === "text") return 120;
    if (payload.kind === "height") {
      payloads.push(payload);
      return loaded ? 480 : 420;
    }
    return null;
  };
  const appearance = rawAppearance({ rendererId: "journalinator:auto" });
  const { canvas } = makeCanvas({ appearances: new Map([[note._id, appearance]]), measure });
  canvas.update(notes, layout);
  const card = cardOf(canvas, note);
  assert.equal(card.style.minHeight, "420px");
  const before = payloads.length;
  loaded = true;
  card.querySelector(".jn-image-photo").dispatchEvent(new Event("load"));
  canvas.refreshGeometry();
  assert.ok(payloads.length > before, "the image load triggers a fresh measurement");
  assert.equal(card.style.minHeight, "480px", "the new natural image height is applied");
  assert.ok(payloads.at(-1).html.includes("jn-image-photo"));
  cleanup(canvas);
});

test("long notes stay readable and unclipped when a rendered height is unavailable", () => {
  const body = Array.from({ length: 900 }, (_, index) => `word${index}`).join(" ");
  const note = makeNote("RenderLongA", body);
  const notes = [note];
  const layout = makeLayout(notes);
  const measure = payload => payload.kind === "text" ? 120 : null;
  const { canvas } = makeCanvas({ measure });
  canvas.update(notes, layout);
  const card = cardOf(canvas, note);
  const paper = paperOf(card);
  assert.ok(Number.parseFloat(card.style.minHeight) > 120, "the readable content floor grows");
  assert.equal(paper.style.height, "", "no guessed fixed height");
  assert.equal(paper.style.clipPath ?? "", "", "unmeasured paper is not clipped");
  assert.ok(bodyOf(card).textContent.includes("word899"));
  assert.ok(bodyOf(card).textContent.split(/\s+/).length >= 900);
  cleanup(canvas);
});

test("material, texture, ink, font, torn edge, tilt and shadow paint; stamps stay outside", () => {
  const note = makeNote("RenderEffectsA", "Styled body");
  const notes = [note];
  const layout = makeLayout(notes, {
    labels: {
      stamp1: { noteId: note._id, stamp: "compass", x: 0.8, y: 0.8 }
    }
  });
  const appearance = rawAppearance({
    material: {
      definitionId: "journalinator:paper-parchment",
      color: literal("#112233"),
      ink: literal("#f0ead0"),
      font: "serif",
      texture: {
        enabled: true,
        definitionId: "journalinator:texture-grain",
        scale: 2,
        strength: 0.4
      },
      image: { enabled: false, asset: null, strength: 1 }
    },
    effects: {
      edge: { definitionId: "journalinator:edge-torn", amount: 0.08 },
      tilt: { enabled: true, seed: 777, amplitude: 6 },
      shadow: { definitionId: "journalinator:shadow-paper" }
    }
  });
  const measure = payload => payload.kind === "text" ? 180 : (payload.kind === "height" ? 260 : null);
  const { canvas } = makeCanvas({ appearances: new Map([[note._id, appearance]]), measure });
  canvas.update(notes, layout);
  const card = cardOf(canvas, note);
  const paper = paperOf(card);
  const style = paper.getAttribute("style");
  assert.match(style, /background-color:\s*(#112233|rgb\(17, 34, 51\))/i);
  assert.match(style, /color:\s*(#f0ead0|rgb\(240, 234, 208\))/i);
  assert.match(style, /font-family/i);
  assert.match(style, /clip-path:\s*polygon/i, "the torn silhouette is applied");
  assert.doesNotMatch(style, /transform:\s*rotate/i,
    "the paper stays axis-aligned");
  assert.match(card.style.getPropertyValue("--jn-note-rotation"), /^-?\d+(?:\.\d+)?deg$/,
    "the canonical tilt rotates the card root with the hit/selection rectangle");
  assert.match(style, /box-shadow/i, "the registered shadow is applied");
  const texture = paper.querySelector(":scope > [data-jn-appearance-texture]");
  assert.ok(texture, "texture is a paper paint layer");
  assert.match(texture.style.backgroundImage, /grain/i);
  assert.equal(texture.style.opacity, "0.4");
  assert.equal(paper.querySelector(":scope > .jn-note-body").textContent, "Styled body");
  const stamp = card.querySelector(".jn-card-stamps .jn-stamp");
  assert.ok(stamp, "legacy stamp still paints");
  assert.equal(stamp.closest(".jn-card-paper"), null, "the stamp is outside paper measurement");
  assert.equal(card.querySelector(".jn-card-stamps")?.parentElement, card);
  cleanup(canvas);
});

test('paper shadows paint outside the clipped silhouette and clear without changing geometry',()=>{
  const note=makeNote('ShadowClipA','A shadowed note'),notes=[note],layout=makeLayout(notes);
  const effects={edge:{definitionId:'journalinator:edge-torn',amount:.024},
    tilt:{enabled:false,seed:1,amplitude:0},shadow:{definitionId:'journalinator:shadow-paper'}};
  const appearances=new Map([[note._id,rawAppearance({effects})]]);
  const measure=payload=>payload.kind==='text'?180:(payload.kind==='height'?260:null);
  const {canvas}=makeCanvas({appearances,measure});
  try {
    canvas.update(notes,layout);
    const card=cardOf(canvas,note),paper=paperOf(card),box=structuredClone(canvas.cardBox(note._id));
    assert.match(card.style.filter,/drop-shadow/,'shadow belongs to the unclipped host');
    assert.equal(paper.style.boxShadow,'none','paper does not duplicate or clip the shadow');
    assert.ok(paper.style.clipPath);
    appearances.set(note._id,rawAppearance({effects:{...effects,shadow:{definitionId:'journalinator:shadow-none'}}}));
    canvas.update(notes,layout);
    assert.equal(card.style.filter,'none','disabling the effect clears the host shadow');
    assert.deepEqual(canvas.cardBox(note._id),box,'shadows never affect layout/hit geometry');
  } finally {cleanup(canvas);}
});

test("renderer changes only replace the rendered subtree, never the body source", () => {
  const note = makeNote("RenderSwitchA", "# Heading\n\nSource text");
  const notes = [note];
  const layout = makeLayout(notes);
  const appearances = new Map([[note._id, rawAppearance({ rendererId: "journalinator:plain" })]]);
  const { canvas } = makeCanvas({ appearances });
  canvas.update(notes, layout);
  const card = cardOf(canvas, note);
  const sourceBefore = note.system.body;
  const htmlBefore = bodyOf(card).innerHTML;
  const plainCard = card.querySelector('[data-renderer-id="journalinator:plain"]');

  appearances.set(note._id, rawAppearance({ rendererId: "journalinator:document" }));
  canvas.update(notes, layout);
  assert.equal(note.system.body, sourceBefore, "renderer cutover does not rewrite Markdown");
  assert.equal(card.dataset.jnRenderer, "journalinator:document");
  assert.notEqual(bodyOf(card).innerHTML, htmlBefore);
  assert.match(card.className, /jn-card-document/);
  assert.equal(plainCard, null, "the type card control is not part of the card body");
  cleanup(canvas);
});

test("explicit Profile keeps its stored renderer and falls back without fetching the seed portrait", () => {
  const body = "# Still a title\n\nIntro prose.\n\n![](image-link-here)\n\n## Later caption";
  const note = makeNote("RenderProfileIncomplete", body);
  const notes = [note];
  const layout = makeLayout(notes);
  const appearance = rawAppearance({ rendererId: "journalinator:profile" });
  const { canvas } = makeCanvas({ appearances: new Map([[note._id, appearance]]) });

  canvas.update(notes, layout);
  const card = cardOf(canvas, note);
  assert.equal(appearance.rendererId, "journalinator:profile", "the stored selection is never rewritten");
  assert.equal(card.dataset.jnRendererRequested, "journalinator:profile");
  assert.equal(card.dataset.jnRenderer, "journalinator:plain", "the host reports the readable fallback");
  assert.equal(card.querySelector(".jn-note-body img"), null,
    "the untouched placeholder image is never turned into a request");
  assert.match(bodyOf(card).textContent, /Still a title/);
  assert.match(bodyOf(card).textContent, /image-link-here/, "the placeholder stays readable as text");
  const notice = card.querySelector(".jn-card-appearance-diagnostic");
  assert.equal(notice?.dataset.reason, "incomplete-profile");
  assert.equal(
    notice?.textContent,
    "Profile needs a title and portrait; showing readable Markdown.",
    "the note shows a concise localized notice instead of a technical renderer string"
  );
  assert.match(card.dataset.jnNoteDiagnostic ?? "", /renderer-error/);
  assert.equal(note.system.body, body, "the body is never rewritten");

  note.system.body = "# Still a title\n\n![](worlds/w/portrait.webp)\n\n## Later caption";
  canvas.update(notes, layout);
  assert.equal(card.dataset.jnRenderer, "journalinator:profile", "restoring the structure renders Profile again");
  assert.equal(card.querySelector(".jn-card-appearance-diagnostic"), null);
  assert.ok(card.querySelector(".jn-note-body img"), "the real portrait renders");
  cleanup(canvas);
});

test("Auto keeps ordinary title+image notes as Document without legacy Profile formatting", () => {
  const structured = "# Auto title\n\n![](worlds/w/portrait.webp)\n\n## Caption";
  const note = makeNote("RenderAutoProfileSwitch", structured);
  const notes = [note];
  const layout = makeLayout(notes);
  const appearance = rawAppearance({ rendererId: "journalinator:auto" });
  const { canvas } = makeCanvas({ appearances: new Map([[note._id, appearance]]) });

  canvas.update(notes, layout);
  const card = cardOf(canvas, note);
  assert.equal(card.dataset.jnRenderer, "journalinator:document");
  assert.match(card.className, /jn-card-document/);
  assert.doesNotMatch(card.className, /jn-card-profile/);
  assert.equal(card.querySelector(".jn-card-appearance-diagnostic"), null);
  assert.equal(card.querySelector(".jn-profile-caption"), null);
  assert.ok(card.querySelector(".jn-note-body figure.jn-image.jn-image-inline"));
  assert.equal(card.querySelector(".jn-note-body img.jn-profile-portrait"), null);
  assert.equal(note.system.body, structured, "rendering never rewrites the body");

  note.system.body = "# Auto title\n\nOnly prose remains.";
  canvas.update(notes, layout);
  assert.equal(note.system.body, "# Auto title\n\nOnly prose remains.");
  assert.equal(card.dataset.jnRenderer, "journalinator:document");
  assert.match(card.className, /jn-card-document/);
  assert.doesNotMatch(card.className, /jn-card-profile/);
  assert.equal(card.querySelector(".jn-card-appearance-diagnostic"), null,
    "Auto choosing the fitting document renderer is not an incomplete-Profile failure");
  assert.match(bodyOf(card).textContent, /Only prose remains/);
  cleanup(canvas);
});

test("the note host does not double-escape plain text when Showdown and cleanHTML are both absent", () => {
  const note = makeNote("RenderNoConverter", "first <line>\nsecond & more");
  const appearance = rawAppearance();
  const originalShowdown = globalThis.showdown;
  const originalClean = foundry.utils.cleanHTML;
  delete globalThis.showdown;
  delete foundry.utils.cleanHTML;
  try {
    const rendered = renderNote({
      appearance,
      body: note.system.body,
      noteId: note._id,
      document: dom.window.document,
      registry,
      registryRevision: registry.revision
    });
    assert.doesNotMatch(rendered.html, /&amp;#/, "entities are escaped only once");
    assert.doesNotMatch(rendered.html, /<script/i);
    assert.match(rendered.html, /&lt;|&#60;/);
    assert.match(rendered.html, /&amp;|&#38;/);
  } finally {
    globalThis.showdown = originalShowdown;
    foundry.utils.cleanHTML = originalClean;
  }
});
