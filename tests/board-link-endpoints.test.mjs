import { makeNoteOnTestBoard } from "./board-fixtures.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";
import {
  applyAnchorEndpoint, applyEndpointFallback, cardAnchor, cardHasAnchor,
  cleanMinorAnchorSpec, endpointWorld, freshAnchorId, planAnchorEndpoint, planMinorAnchor
} from "../scripts/board/link-endpoints.mjs";
import { MAX_CARD_ANCHORS } from "../scripts/presentation.mjs";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "http://localhost/" });
for (const key of ["document", "window", "Node", "HTMLElement", "Event", "KeyboardEvent",
  "MouseEvent", "InputEvent", "Range", "NodeFilter"]) {
  if (dom.window[key]) globalThis[key] = dom.window[key];
}
globalThis.addEventListener = dom.window.addEventListener.bind(dom.window);
globalThis.removeEventListener = dom.window.removeEventListener.bind(dom.window);
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.showdown = showdown;

const { installFoundry, makeContainers, makeUser } = await import("./fake-foundry.mjs");
const owner = makeUser("BoardEndpointGM1", { name: "Endpoint owner" });
const env = installFoundry({ user: owner, users: [owner] });
await makeContainers(env);
foundry.utils.cleanHTML = html => html;
foundry.applications = { api: { DialogV2: { confirm: async () => true, prompt: async () => null } } };
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");

const card = {
  x: 100, y: 50, width: 200, height: 100,
  anchors: {
    main: { kind: "main", x: 0.5, y: 0 },
    left: { kind: "minor", x: 0, y: 0.5 }
  }
};
const box = { x: 100, y: 50, w: 200, h: 100 };
const ids = (...values) => {
  let index = 0;
  return () => values[index++];
};

test("minor specs require a strict normalized edge point on the shared path", () => {
  for (const point of [{ x: 0, y: 0 }, { x: 1, y: 0.5 }, { x: 0.25, y: 1 }, { x: 1, y: 1 }]) {
    assert.deepEqual(cleanMinorAnchorSpec(point), { kind: "minor", x: point.x, y: point.y });
    assert.deepEqual(cleanMinorAnchorSpec({ ...point, kind: "minor" }), {
      kind: "minor", x: point.x, y: point.y
    });
  }
  for (const invalid of [
    { kind: "main", x: 0, y: 0 }, { x: 0.5, y: 0.5 }, { x: -0.1, y: 0 },
    { x: 1.1, y: 0.5 }, { x: 0.2, y: 0.2 }, { x: NaN, y: 0 }, { x: 0, y: Infinity },
    null, undefined, [], "minor", { x: "0", y: 0 }
  ]) {
    assert.equal(cleanMinorAnchorSpec(invalid), null, `${JSON.stringify(invalid)} is rejected`);
  }
});

test("private minor specs keep finite interior points and clamp later", () => {
  assert.deepEqual(cleanMinorAnchorSpec({ kind: "minor", x: 0.5, y: 0.5 }, { requireEdge: false }), {
    kind: "minor", x: 0.5, y: 0.5
  });
  assert.deepEqual(cleanMinorAnchorSpec({ x: 5, y: -2 }, { requireEdge: false }), {
    kind: "minor", x: 5, y: -2
  });
  assert.equal(cleanMinorAnchorSpec({ x: NaN, y: 0 }, { requireEdge: false }), null);
  assert.equal(cleanMinorAnchorSpec({ kind: "main", x: 0.5, y: 0.5 }, { requireEdge: false }), null);
});

test("anchor lookup rejects prototype, path and inherited keys", () => {
  const host = {
    anchors: {
      normal: { kind: "minor", x: 0, y: 0 },
      constructor: { kind: "minor", x: 1, y: 1 }
    }
  };
  assert.deepEqual(cardAnchor(host, "normal"), { kind: "minor", x: 0, y: 0 });
  assert.equal(cardHasAnchor(host, "normal"), true);
  for (const unsafe of ["constructor", "__proto__", "prototype", "normal.x", "normal/x", "toString", ""]) {
    assert.equal(cardAnchor(host, unsafe), null, `${unsafe} is not a safe anchor id`);
    assert.equal(cardHasAnchor(host, unsafe), false);
  }
  assert.equal(cardAnchor({ anchors: { empty: null } }, "empty"), null);
  assert.equal(cardHasAnchor(null, "normal"), false);
});

test("fresh anchor ids avoid existing entries and honour the private prefix", () => {
  assert.equal(freshAnchorId({}, ids("a"), ""), "a");
  assert.equal(freshAnchorId({ a: {} }, ids("a", "b"), ""), "b");
  assert.equal(freshAnchorId({ "minor-a": {} }, ids("a", "b"), "minor-"), "minor-b");
  const chained = freshAnchorId({ a: {} }, () => "a");
  assert.match(chained, /^a+x+$/);
  assert.equal(freshAnchorId({}, undefined), null);
});

test("minor planning reuses nearby pins, creates at the cap edge and honours prefixes", () => {
  const reuse = planMinorAnchor({
    box, anchors: card.anchors, spec: { kind: "minor", x: 0, y: 0.5 },
    createdBy: "gm", randomId: () => { throw new Error("must not allocate on reuse"); }
  });
  assert.equal(reuse.anchorId, "left");
  assert.equal(reuse.created, false);
  assert.deepEqual(reuse.anchor, { kind: "minor", x: 0, y: 0.5 });

  const created = planMinorAnchor({
    box, anchors: card.anchors, spec: { kind: "minor", x: 1, y: 0.5 },
    createdBy: "gm", randomId: ids("fresh")
  });
  assert.deepEqual(created, {
    anchorId: "fresh",
    anchor: { kind: "minor", x: 1, y: 0.5, createdBy: "gm" },
    created: true
  });

  const privateCreate = planMinorAnchor({
    box, anchors: card.anchors, spec: { kind: "minor", x: 0.5, y: 0.5 },
    requireEdge: false, idPrefix: "minor-", createdBy: "owner", randomId: ids("private")
  });
  assert.equal(privateCreate.anchorId, "minor-private");
  assert.equal(privateCreate.created, true);

  assert.equal(planMinorAnchor({
    box, anchors: card.anchors, spec: { kind: "minor", x: 1, y: 0.5 },
    maxAnchors: 2, randomId: ids("never")
  }), null, "an at-cap registry never grows");
  assert.equal(planMinorAnchor({
    box, anchors: {}, spec: { kind: "minor", x: 1, y: 0.5 }
  }), null, "creation requires an injected id generator");
});

test("shared endpoint planning preserves validation, reuse and main-pin rules", () => {
  const randomId = ids("new-anchor");
  const created = planAnchorEndpoint({
    card, note: { system: {} }, anchorId: undefined,
    spec: { kind: "minor", x: 1, y: 0.5 }, senderUserId: "gm", allowCreate: true, randomId
  });
  assert.deepEqual(created, {
    anchorId: "new-anchor",
    anchor: { kind: "minor", x: 1, y: 0.5, createdBy: "gm" },
    created: true
  });

  assert.equal(planAnchorEndpoint({
    card, anchorId: "left", spec: { kind: "minor", x: 1, y: 0.5 },
    senderUserId: "gm", allowCreate: true
  }), null, "an explicit anchor id cannot be combined with a new spec");
  assert.equal(planAnchorEndpoint({
    card, anchorId: "", spec: { kind: "minor", x: 1, y: 0.5 },
    senderUserId: "gm", allowCreate: false
  }), null, "disabled pins cannot create anchors");
  assert.equal(planAnchorEndpoint({
    card: null, anchorId: "", spec: { kind: "minor", x: 1, y: 0.5 },
    senderUserId: "gm", allowCreate: true
  }), null);
  assert.equal(planAnchorEndpoint({
    card, anchorId: "", spec: { kind: "minor", x: 0.5, y: 0.5 },
    senderUserId: "gm", allowCreate: true, randomId: ids("interior")
  }), null, "the shared path rejects interior points instead of clamping");

  assert.deepEqual(planAnchorEndpoint({ card, anchorId: "left" }), {
    anchorId: "left", anchor: { kind: "minor", x: 0, y: 0.5 }, created: false
  });
  assert.equal(planAnchorEndpoint({ card, anchorId: "missing" }), null);
  assert.equal(planAnchorEndpoint({ card, anchorId: "constructor" }), null);
  assert.equal(planAnchorEndpoint({ card, anchorId: undefined }), undefined);
  assert.deepEqual(planAnchorEndpoint({ card, anchorId: "" }), {
    anchorId: "", anchor: null, created: false
  });

  assert.deepEqual(planAnchorEndpoint({ card, note: { system: {} }, anchorId: "main" }), {
    anchorId: "main", anchor: { kind: "main", x: 0.5, y: 0 }, created: false
  });
  assert.deepEqual(planAnchorEndpoint({
    card, note: { system: { attachment: { mainPinEnabled: false } } }, anchorId: "main"
  }), { anchorId: "main", anchor: { kind: "main", x: 0.5, y: 0 }, created: false },
  "the permanent main pin remains a valid endpoint");
});

test("endpoint application writes points and sides without inventing fields", () => {
  const fields = {};
  applyAnchorEndpoint(fields, "source", { anchorId: "left", anchor: { kind: "minor", x: 0, y: 0.5 } }, box);
  assert.deepEqual(fields, { sourceAnchorId: "left", sourcePoint: { x: 0, y: 0.5 }, sourceSide: "left" });

  const empty = {};
  applyAnchorEndpoint(empty, "target", { anchorId: "", anchor: null }, box);
  assert.deepEqual(empty, { targetAnchorId: "" });

  const untouched = {};
  applyAnchorEndpoint(untouched, "source", undefined, box);
  assert.deepEqual(untouched, {});
});

test("endpoint fallback prefers the live anchor, then a valid stored point", () => {
  const linked = { sourceAnchorId: "left", sourcePoint: { x: 1, y: 1 }, sourceSide: "right" };
  applyEndpointFallback(linked, "source", {}, card);
  assert.deepEqual(linked.sourcePoint, { x: 0, y: 0.5 });
  assert.equal(linked.sourceSide, "left");

  const pointed = { sourceAnchorId: "", sourcePoint: { x: 0.5, y: 0.25 } };
  applyEndpointFallback(pointed, "source", {}, card);
  assert.deepEqual(pointed.sourcePoint, { x: 0.5, y: 0.25 });

  const missing = { sourceAnchorId: "gone", sourcePoint: { x: 2, y: 0.25 } };
  applyEndpointFallback(missing, "source", {}, card);
  assert.deepEqual(missing.sourcePoint, { x: 2, y: 0.25 }, "an invalid stored point is left untouched");
});

test("endpoint world projection falls back from anchor to point to card centre", () => {
  const anchored = endpointWorld({}, card, { sourceAnchorId: "left" }, "source");
  assert.equal(anchored.x, box.x);
  assert.equal(anchored.y, box.y + box.h / 2);

  const pointed = endpointWorld({}, card, {
    sourceAnchorId: "", sourcePoint: { x: 0.5, y: 0.5 }
  }, "source");
  assert.equal(pointed.x, box.x + box.w / 2);
  assert.equal(pointed.y, box.y + box.h / 2);

  const centre = endpointWorld({}, card, { sourceAnchorId: "", sourcePoint: null }, "source");
  assert.deepEqual(centre, { x: box.x + box.w / 2, y: box.y + box.h / 2 });

  const target = endpointWorld({}, card, {
    targetAnchorId: "left", targetPoint: { x: 1, y: 1 }
  }, "target");
  assert.equal(target.x, box.x);
});

test("private createLink clamps specs, reuses near anchors and stops at the cap", async () => {
  const page = await privateStore.createFor(owner);
  const data = privateStore.read(page);
  const noteIds = [];
  for (const [index, x] of [0, 400, 800, 1200].entries()) {
    const { note, card } = makeNoteOnTestBoard(privateStore, {
      body: `endpoint note ${index}`, layout: "plain", x, y: 0,
      cards: data.layout.cards, notes: data.notes
    });
    data.notes[note.id] = note;
    data.layout.cards[note.id] = card;
    noteIds.push(note.id);
  }
  await privateStore.save(page, data, privateStore.flags(page).rev);
  const [source, firstTarget, secondTarget, capTarget] = noteIds;
  const workspace = new PrivateWorkspace();
  workspace.setPage(page);

  assert.equal(await workspace.createLink(source, firstTarget, {
    sourceAnchor: { kind: "minor", x: 0.5, y: 1.7 },
    targetAnchor: { kind: "minor", x: 1, y: 0.5 }
  }), true);
  let after = privateStore.read(page);
  const firstLink = after.notes[source].links.find(link => link.targetId === firstTarget);
  assert.match(firstLink.sourceAnchorId, /^minor-/);
  const firstAnchor = after.layout.cards[source].anchors[firstLink.sourceAnchorId];
  assert.deepEqual({ x: firstAnchor.x, y: firstAnchor.y }, { x: 0.5, y: 1 },
    "an out-of-range spec is clamped by minorOnEdge before storage");
  assert.equal(firstAnchor.createdBy, owner.id);
  const sourceAnchorCount = Object.keys(after.layout.cards[source].anchors).length;

  assert.equal(await workspace.createLink(source, secondTarget, {
    sourceAnchor: { kind: "minor", x: 0.501, y: 1 },
    targetAnchor: { kind: "minor", x: 1, y: 0.5 }
  }), true);
  after = privateStore.read(page);
  const secondLink = after.notes[source].links.find(link => link.targetId === secondTarget);
  assert.equal(secondLink.sourceAnchorId, firstLink.sourceAnchorId,
    "a near-point spec reuses the existing private minor anchor");
  assert.equal(Object.keys(after.layout.cards[source].anchors).length, sourceAnchorCount);

  const capData = privateStore.read(page);
  const sourceCard = capData.layout.cards[source];
  // Spread the filler pins more than ANCHOR_MERGE_TOLERANCE apart; a same-point stack would be
  // collapsed by the workspace's nearby-anchor merge before the link gesture runs.
  for (let row = 0; row < 13 && Object.keys(sourceCard.anchors).length < MAX_CARD_ANCHORS; row++) {
    for (let column = 0; column < 20
      && Object.keys(sourceCard.anchors).length < MAX_CARD_ANCHORS; column++) {
      sourceCard.anchors[`cap-${row}-${column}`] = {
        kind: "minor", x: (column + 0.5) / 20, y: (row + 0.5) / 14, createdBy: owner.id
      };
    }
  }
  await privateStore.save(page, capData, privateStore.flags(page).rev);
  workspace.reloadWorkspace();
  const cappedRead = privateStore.read(page);
  assert.equal(Object.keys(cappedRead.layout.cards[source].anchors).length, MAX_CARD_ANCHORS);

  assert.equal(await workspace.createLink(source, capTarget, {
    sourceAnchor: { kind: "minor", x: 0.25, y: 1 },
    targetAnchor: { kind: "minor", x: 1, y: 0.5 }
  }), true);
  after = privateStore.read(page);
  const cappedLink = after.notes[source].links.find(link => link.targetId === capTarget);
  assert.ok(cappedLink);
  assert.equal(cappedLink.sourceAnchorId, "",
    "the cap prevents a 257th anchor and the link keeps its point/side fallback");
  assert.equal(Object.keys(after.layout.cards[source].anchors).length, MAX_CARD_ANCHORS);
});

