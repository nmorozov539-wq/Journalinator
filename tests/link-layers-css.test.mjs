import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MIN_CARD_LAYER, MAX_CARD_LAYER } from "../scripts/card-layers.mjs";

const css = readFileSync(new URL("../styles/note-layers.css", import.meta.url), "utf8");
const z = selector => {
  const rule = css.split("}").find(part => part.includes(selector));
  const match = /z-index:\s*(-?\d+)/.exec(rule ?? "");
  return match ? Number(match[1]) : null;
};

test("thread visuals sit above cards while thread hit targets stay below them", () => {
  const cardMin = 15 + MIN_CARD_LAYER;
  const cardMax = 15 + MAX_CARD_LAYER;
  const links = z(".jn-links");
  const hits = z(".jn-link-hits");
  const pins = z(".jn-pin-layer");
  assert.ok(links > cardMax, `thread paint (${links}) is above cards (${cardMin}-${cardMax})`);
  assert.ok(hits < cardMin, `thread hit targets (${hits}) are below cards (${cardMin}-${cardMax})`);
  assert.ok(hits > 0, "hit targets stay above the board background");
  assert.ok(pins > links, "pins remain interactive above painted threads and cards");
});
