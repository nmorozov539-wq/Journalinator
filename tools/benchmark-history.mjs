/**
 * Repeatable local shared-history capture benchmark.
 *
 * Usage: node tools/benchmark-history.mjs [--notes=100]
 *
 * Counts full note-model reads (`system.toObject`) for one moveCard command through the real
 * direct-history begin/finish flow. Diagnostic only, not a browser timing claim.
 */
import {
  installFoundry, makeContainers, makeUser, JournalEntryPage
} from "../tests/fake-foundry.mjs";

const option = name => {
  const prefix = `--${name}=`;
  const found = process.argv.find(arg => arg.startsWith(prefix));
  return found ? Number(found.slice(prefix.length)) : undefined;
};
const count = Math.max(1, option("notes") ?? 100);
const gm = makeUser("HistoryGM0000001", { isGM: true });
const env = installFoundry({ user: gm, users: [gm] });
const containers = await makeContainers(env);
const layout = containers.shared.pages.get(containers.ids.layoutPage);
const { resolveSkin } = await import("../scripts/skins/registry.mjs");
const { beginDirectHistory, finishDirectHistory } = await import("../scripts/direct-history.mjs");

let noteReads = 0;
const notes = [];
const cards = {};
for (let index = 0; index < count; index += 1) {
  const page = await JournalEntryPage.create({
    name: `history-${index}`,
    type: "fvtt-journalinator.note",
    system: {
      schemaVersion: 2, body: `# Note ${index}\n\nBody`, revision: 0, layout: "plain",
      skin: resolveSkin({}), authorId: gm.id, createdAt: 1, updatedAt: 1,
      attachment: { mainPinEnabled: true, mainSnapRadius: 1, minorSnapRadius: 1, pinStyle: "default" },
      links: []
    }
  }, { parent: containers.shared });
  const system = page.system;
  page.system = {
    ...system,
    toObject() {
      noteReads += 1;
      const { toObject: _ignored, ...data } = this;
      return structuredClone(data);
    }
  };
  cards[page.id] = { x: 40 + index * 10, y: 40, rotation: 0,
    anchors: { main: { kind: "main", x: 0.5, y: 0 } } };
  notes.push(page);
}
await layout.update({ "system.cards": cards });

const samples = [];
const reads = [];
let recorded = false;
// Warm up the command path, then take repeated isolated samples on distinct cards.
for (let sample = 0; sample < 6; sample += 1) {
  const target = notes[sample % notes.length];
  noteReads = 0;
  const originalX = layout.system.cards[target.id].x;
  const message = { type: "moveCard", noteId: target.id };
  const start = process.hrtime.bigint();
  const token = beginDirectHistory(message, { shared: containers.shared, userId: gm.id });
  await layout.update({ [`system.cards.${target.id}.x`]: originalX + 100 });
  recorded = finishDirectHistory(token, { type: "writeApplied" },
    { shared: containers.shared, userId: gm.id });
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  if (sample > 0) { samples.push(ms); reads.push(noteReads); }
}
const sorted = [...samples].sort((a, b) => a - b);
const median = sorted[Math.floor(sorted.length / 2)];
console.log(JSON.stringify({
  node: process.version, platform: process.platform, notes: count,
  operation: "moveCard", samples: samples.length + 1, warmupSamples: 1,
  noteModelReads: Math.max(...reads), medianMilliseconds: Number(median.toFixed(2)),
  milliseconds: samples.map(value => Number(value.toFixed(2))),
  recorded: !!recorded, legacyFullSnapshotReads: count * 2
}, null, 2));
