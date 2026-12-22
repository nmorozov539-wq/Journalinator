import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const readLang = name => JSON.parse(
  readFileSync(new URL(`../lang/${name}`, import.meta.url), "utf8")
);
const en = readLang("en.json");
const ru = readLang("ru.json");

const IMAGE_KEYS = Object.freeze({
  "JN.Image.Inline": "Inline",
  "JN.Image.Left": "Left",
  "JN.Image.Right": "Right",
  "JN.Image.Layout": "Image layout",
  "JN.Image.Caption": "Write a caption…",
  "JN.Image.CaptionHint": "This line becomes the image caption",
  "JN.Image.Remove": "Remove image",
  "JN.Image.Source": "Markdown",
  "JN.Image.Edit": "Edit caption",
  "JN.Image.Done": "Done"
});

test("image control keys are registered first in English and Russian", () => {
  const keys = Object.keys(IMAGE_KEYS);
  assert.deepEqual(Object.keys(en).slice(0, keys.length), keys,
    "English image keys are registered above existing strings");
  assert.deepEqual(Object.keys(ru).slice(0, keys.length), keys,
    "Russian image keys are registered above existing strings");
  for (const key of keys) {
    assert.equal(en[key], IMAGE_KEYS[key], `${key} English label`);
    assert.equal(typeof ru[key], "string");
    assert.ok(ru[key].trim().length > 0, `${key} has a Russian label`);
  }
  assert.equal(ru["JN.Image.Source"], "Markdown");
});
