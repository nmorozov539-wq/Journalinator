import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

import { STAMP_IDS, stampUrl } from "../scripts/stamps.mjs";

test("every bundled stamp glyph exists on disk at its mask URL", () => {
  for (const id of STAMP_IDS) {
    const path = stampUrl(id).replace("modules/fvtt-journalinator/", "");
    assert.ok(existsSync(new URL(`../${path}`, import.meta.url)), `${id}: ${path}`);
  }
});
