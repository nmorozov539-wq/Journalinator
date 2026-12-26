import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  compareVersions, groupPatchNotes, latestPatchNoteId, parsePatchNotes
} from "../scripts/app/patch-notes.mjs";

const SAMPLE = `# Patch notes

Intro text.

## Unreleased — Newest dev note

- Newest bullet.

## 0.9.0 — Next series

- Next series bullet.

## 0.8.4 — Keep the note type

- Copy and paste keeps the type.

## 0.8.0 — Private canvases

- Private notes and trash.

## 0.7.9 — Too old

- Ignored.

## UI polish and fixes

- Unversioned section; ignored too.
`;

test("parsePatchNotes keeps Unreleased and versions from 0.8.0 upward", () => {
  const sections = parsePatchNotes(SAMPLE);
  assert.deepEqual(sections.map(section => section.id), [
    "unreleased", "v0.9.0", "v0.8.4", "v0.8.0"
  ]);
  assert.equal(sections[0].title, "Newest dev note");
  assert.equal(sections[2].title, "Keep the note type");
  assert.match(sections[3].markdown, /Private notes and trash/);
  assert.ok(!sections.some(section => /UI polish/.test(section.title)));
});

test("groupPatchNotes folds by minor series and orders newest first", () => {
  const { unreleased, series } = groupPatchNotes(parsePatchNotes(SAMPLE));
  assert.deepEqual(unreleased.map(section => section.id), ["unreleased"]);
  assert.deepEqual(series.map(group => group.series), ["0.9", "0.8"]);
  assert.deepEqual(series[1].versions.map(section => section.version), ["0.8.4", "0.8.0"]);
});

test("latestPatchNoteId prefers Unreleased, then the highest version", () => {
  const withUnreleased = parsePatchNotes(SAMPLE);
  assert.equal(latestPatchNoteId(withUnreleased), "unreleased");

  const released = parsePatchNotes(SAMPLE.replace(/## Unreleased[\s\S]*?(?=## 0\.9\.0)/, ""));
  assert.equal(latestPatchNoteId(released), "v0.9.0");
});

test("the module changelog covers every released version from 0.8.0", () => {
  const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const sections = parsePatchNotes(changelog);
  const firstReleased = sections.find(section => !section.unreleased);
  assert.equal(firstReleased?.id, "v0.14.3");
  const released = sections.filter(section => !section.unreleased);
  const versions = released.filter(section => section.version).map(section => section.version);
  assert.equal(latestPatchNoteId(released), "v0.14.3");
  for (const expected of ["0.8.0", "0.8.1", "0.8.2", "0.8.3", "0.8.4",
    "0.9.0", "0.9.1", "0.9.2", "0.9.3", "0.9.4", "0.9.5", "0.9.6", "0.9.7",
    "0.10.0", "0.10.1", "0.10.2", "0.10.3", "0.11.0", "0.11.1", "0.11.2", "0.11.3", "0.11.4", "0.11.5", "0.11.6", "0.11.7", "0.11.8", "0.11.9", "0.12.0", "0.13.0", "0.13.1", "0.13.2", "0.14.0", "0.14.1", "0.14.2", "0.14.3"]) {
    assert.ok(versions.includes(expected), `missing ${expected}`);
  }
  assert.ok(versions.every(version => compareVersions(version, "0.8.0") >= 0));
  assert.ok(sections.every(section => section.markdown.length > 0));
});
