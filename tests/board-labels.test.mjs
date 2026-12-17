import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";
import {
  MAX_LABEL_COORDINATE, MAX_LABEL_SIZE, MAX_LABEL_TEXT, MAX_LABEL_TEXT_LENGTH,
  MIN_LABEL_SIZE, clampLabelCoordinate, clampLabelSize, planLabelPatch,
  sanitizeLabelColor, strictLabelCoordinate
} from "../scripts/board/labels.mjs";
import { STAMP_COLORS, STAMP_CORNERS } from "../scripts/stamps.mjs";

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
const owner = makeUser("BoardLabelUser01", { name: "Label owner" });
const env = installFoundry({ user: owner, users: [owner] });
await makeContainers(env);
foundry.utils.cleanHTML = html => html;
foundry.applications = { api: { DialogV2: { confirm: async () => true, prompt: async () => null } } };
const { privateStore } = await import("../scripts/store/private-store.mjs");
const { default: PrivateWorkspace } = await import("../scripts/app/private-workspace.mjs");

test("label constants keep the shared text, size and coordinate bounds", () => {
  assert.equal(MAX_LABEL_TEXT_LENGTH, 500);
  assert.equal(MAX_LABEL_TEXT, MAX_LABEL_TEXT_LENGTH);
  assert.equal(MIN_LABEL_SIZE, 8);
  assert.equal(MAX_LABEL_SIZE, 96);
  assert.equal(MAX_LABEL_COORDINATE, 1_000_000);
});

test("shared label colour accepts empty, hex and simple CSS names and lowercases", () => {
  assert.equal(sanitizeLabelColor(undefined), "");
  assert.equal(sanitizeLabelColor(null), "");
  assert.equal(sanitizeLabelColor(""), "");
  assert.equal(sanitizeLabelColor("#AbC"), "#abc");
  assert.equal(sanitizeLabelColor("  #AABBCCDD "), "#aabbccdd");
  assert.equal(sanitizeLabelColor("Red"), "red");
  assert.equal(sanitizeLabelColor("rebeccapurple"), "rebeccapurple");
  for (const invalid of [
    "#12", "#12345", "rgb(1,2,3)", "red;", "url(x)", "a", "two words", 42, {}, ["red"]
  ]) {
    assert.equal(sanitizeLabelColor(invalid), null, `${JSON.stringify(invalid)} is rejected`);
  }
});

test("coordinates clamp to the board bounds and size honours its fallback", () => {
  assert.equal(clampLabelCoordinate(0), 0);
  assert.equal(clampLabelCoordinate(MAX_LABEL_COORDINATE + 1), MAX_LABEL_COORDINATE);
  assert.equal(clampLabelCoordinate(-MAX_LABEL_COORDINATE - 1), -MAX_LABEL_COORDINATE);
  assert.equal(clampLabelCoordinate("12"), 12, "private coercion path");
  assert.equal(clampLabelCoordinate(null), 0, "Number(null) coercion is preserved for private callers");
  assert.equal(clampLabelCoordinate("nope"), null);
  assert.equal(clampLabelCoordinate(Infinity), null);
  assert.equal(strictLabelCoordinate("12"), null, "shared path rejects coercible non-numbers");
  assert.equal(strictLabelCoordinate(12), 12);

  assert.equal(clampLabelSize(4), MIN_LABEL_SIZE);
  assert.equal(clampLabelSize(400), MAX_LABEL_SIZE);
  assert.equal(clampLabelSize(42), 42);
  assert.equal(clampLabelSize("30"), 30);
  assert.equal(clampLabelSize("large"), 14);
  assert.equal(clampLabelSize(undefined, 22), 22);
});

test("label patch plans accepted fields and rejects invalid or empty patches", () => {
  assert.deepEqual(planLabelPatch({
    text: "x".repeat(501), x: MAX_LABEL_COORDINATE + 10, y: -MAX_LABEL_COORDINATE - 10,
    size: 2, color: " Red ", corner: "top-left"
  }), {
    text: "x".repeat(MAX_LABEL_TEXT_LENGTH),
    x: MAX_LABEL_COORDINATE,
    y: -MAX_LABEL_COORDINATE,
    size: MIN_LABEL_SIZE,
    color: "red",
    corner: "top-left"
  });

  assert.equal(planLabelPatch({}), null);
  assert.equal(planLabelPatch(null), null);
  assert.equal(planLabelPatch({ unknown: 1 }), null);
  assert.equal(planLabelPatch({ text: 5 }), null);
  assert.equal(planLabelPatch({ x: "12" }), null, "shared strict coordinate rejects strings");
  assert.equal(planLabelPatch({ y: Infinity }), null);
  assert.equal(planLabelPatch({ size: "14" }), null);
  assert.equal(planLabelPatch({ color: "#12" }), null);
  assert.equal(planLabelPatch({ corner: "middle" }), null);
  assert.equal(planLabelPatch({ corner: "top-left" }).corner, "top-left");
  assert.ok(STAMP_CORNERS.includes("top-left"));

  assert.deepEqual(
    planLabelPatch({ x: "12", y: null }, { normalizeCoordinate: clampLabelCoordinate }),
    { x: 12, y: 0 },
    "private callers opt into Number(...) coordinate coercion"
  );
});

test("label patch participation is own-property only", () => {
  const inherited = Object.create({ text: "inherited", x: 1 });
  assert.equal(planLabelPatch(inherited), null, "prototype fields never become a patch");

  const fields = { text: "safe" };
  Object.defineProperty(fields, "__proto__", {
    value: { text: "polluted" }, enumerable: true, configurable: true, writable: true
  });
  fields.constructor = "not a patch field";
  assert.deepEqual(planLabelPatch(fields), { text: "safe" });
  assert.equal(Object.prototype.text, undefined, "planning does not touch Object.prototype");
});

test("shared label colours stay broader than the private canonical palette", () => {
  // Mirrors the normalizer injected by scripts/app/private-workspace.mjs.
  const privateLabelColor = value => {
    if (value === undefined || value === null || typeof value !== "string") return null;
    return value === "" || Object.values(STAMP_COLORS).includes(value) ? value : null;
  };
  const privatePatch = fields => planLabelPatch(fields, { normalizeColor: privateLabelColor });

  assert.deepEqual(planLabelPatch({ color: "#123456" }), { color: "#123456" });
  assert.equal(privatePatch({ color: "#123456" }), null, "non-canonical hex is rejected privately");
  assert.deepEqual(planLabelPatch({ color: "Red" }), { color: "red" });
  assert.equal(privatePatch({ color: "Red" }), null, "private colour is not lowercased");
  assert.deepEqual(planLabelPatch({ color: "red" }), { color: "red" });
  assert.equal(privatePatch({ color: "red" }), null, "CSS colour names are shared-only");

  assert.deepEqual(privatePatch({ color: STAMP_COLORS.blue }), { color: STAMP_COLORS.blue });
  assert.deepEqual(privatePatch({ color: "" }), { color: "" }, "empty clears colour privately");
  assert.deepEqual(privatePatch({ color: "", text: "kept" }), { text: "kept", color: "" });
  assert.equal(privatePatch({ color: undefined }), null);
  assert.deepEqual(planLabelPatch({ color: undefined }), { color: "" }, "shared clears an absent colour");
});

test("real private updateLabel enforces canonical ink, empty clear and numeric coercion", async () => {
  const page = await privateStore.createFor(owner);
  const data = privateStore.read(page);
  const labelId = "labelUnderTest001";
  data.layout.labels[labelId] = {
    text: "ink", x: 201, y: 202, size: 14, color: "", stamp: "", noteId: "", corner: "bottom-right",
    boardId: "default"
  };
  await privateStore.save(page, data, privateStore.flags(page).rev);

  const workspace = new PrivateWorkspace();
  workspace.setPage(page);
  const stored = () => privateStore.read(page).layout.labels[labelId];

  assert.equal(await workspace.updateLabel(labelId, { color: "#123456" }), false,
    "a non-canonical hex is rejected by the real private path");
  assert.equal(stored().color, "");
  assert.equal(await workspace.updateLabel(labelId, { color: "Red" }), false,
    "private colour is not lowercased or accepted as a CSS name");
  assert.equal(await workspace.updateLabel(labelId, { color: STAMP_COLORS.blue }), true);
  assert.equal(stored().color, STAMP_COLORS.blue);

  assert.equal(await workspace.updateLabel(labelId, { x: "212", y: "220" }), true,
    "private coordinates keep Number(...) coercion");
  assert.equal(stored().x, 212);
  assert.equal(stored().y, 220);

  assert.equal(await workspace.updateLabel(labelId, { color: "" }), true,
    "an explicit empty colour clears the stored ink");
  assert.equal(stored().color, "");
  assert.equal(await workspace.updateLabel(labelId, { color: undefined }), false);
  assert.equal(stored().color, "");
});
