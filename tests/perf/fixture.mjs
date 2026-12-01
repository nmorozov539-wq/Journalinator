/**
 * Deterministic large-board fixture for the 0.11.2 render characterization tests.
 *
 * It deliberately builds plain data only: no Foundry documents, sockets or DOM. Tests pass the
 * result to `JournalCanvas.update()` (or to pure geometry helpers) and assert operation counts.
 * Keeping one builder prevents the performance suite from drifting into several slightly
 * different "100-note board" definitions.
 */

const SKIN = Object.freeze({
  paper: "amber", font: "default", torn: false, backgroundImage: null, tiltSeed: 0
});

const ATTACHMENT = Object.freeze({
  mainPinEnabled: true, mainSnapRadius: 1, minorSnapRadius: 1, pinStyle: "enamel"
});

const LAYOUTS = ["plain", "profile"];

function bodyFor(index) {
  const heading = index % 5 === 0 ? `# Note ${index}\n\n` : "";
  return `${heading}Paragraph ${index} with **bold** text and a [link](https://example.com/${index}).\n\n`
    + `- item one\n- item two\n\n> quote ${index}`;
}

/**
 * Builds `{ notes, layout }` in the shape `JournalCanvas.update()` consumes.
 *
 * - `notes`: 100 note pages by default.
 * - `layout.cards`: one card per note, on a 10-column grid.
 * - `layout.links`: a chain plus cross-links over the first `linkCount` notes.
 * - `layout.pins` / `layout.pinLinks`: board pins and their chain links.
 * - `layout.labels`: attached stamp labels.
 */
export function makePerfBoard({
  noteCount = 100,
  linkCount = 150,
  pinCount = 40,
  stampCount = 20,
  authorId = "GMuser0000000001"
} = {}) {
  const ids = Array.from({ length: noteCount }, (_, index) =>
    `PerfNote${String(index).padStart(8, "0")}`);
  const notes = ids.map((id, index) => ({
    _id: id,
    name: `jn-note-${id}`,
    system: {
      body: bodyFor(index),
      layout: LAYOUTS[index % LAYOUTS.length],
      skin: { ...SKIN, tiltSeed: index },
      authorId,
      links: [],
      attachment: { ...ATTACHMENT }
    }
  }));

  // Outgoing note links live on their source note, exactly like the stored protocol. The first
  // chain link makes the graph connected; the rest are short cross-links. Keep the requested
  // total without ever exceeding one link per (source, target) pair.
  const linked = new Set();
  const addLink = (sourceIndex, targetIndex) => {
    const key = `${sourceIndex}:${targetIndex}`;
    if (sourceIndex === targetIndex || linked.has(key)) return false;
    linked.add(key);
    const note = notes[sourceIndex];
    note.system.links.push({
      id: `PerfLink${String(linked.size - 1).padStart(8, "0")}`,
      sourceId: ids[sourceIndex],
      targetId: ids[targetIndex],
      sourceAnchorId: "main",
      targetAnchorId: "main",
      direction: "one",
      materialId: "thread",
      thickness: 1,
      color: "#6b5137",
      secondaryColor: null,
      pattern: "solid",
      ends: "none",
      hang: false,
      slack: 1
    });
    return true;
  };
  for (let index = 1; index < noteCount && linked.size < linkCount; index++) addLink(index - 1, index);
  for (let index = 0, step = 1; linked.size < Math.min(linkCount, noteCount * (noteCount - 1)); index++, step++) {
    addLink(index % noteCount, (index + 3 + step) % noteCount);
  }

  const cards = {};
  notes.forEach((note, index) => {
    cards[note._id] = {
      x: 40 + (index % 10) * 340,
      y: 40 + Math.floor(index / 10) * 260,
      rotation: (index % 5) * 1.5 - 3,
      sizing: index % 3 === 0 ? { mode: "auto", width: 300, minHeight: 120 } : null,
      anchors: {
        main: { kind: "main" },
        [`${note._id}pin`]: { kind: "minor", x: 1, y: 0.5 }
      }
    };
  });

  const pins = {};
  const pinLinks = {};
  let previousPin = null;
  for (let index = 0; index < pinCount; index++) {
    const id = `PerfPin${String(index).padStart(8, "0")}`;
    pins[id] = {
      id,
      noteId: null,
      x: 400 + (index % 8) * 180,
      y: 1400 + Math.floor(index / 8) * 180,
      style: "enamel",
      color: null
    };
    if (previousPin) {
      pinLinks[`PerfPinLink${String(index).padStart(8, "0")}`] = {
        source: `p:${previousPin}`,
        target: `p:${id}`,
        color: "#6b5137",
        material: "thread",
        thickness: 1,
        slack: 1,
        pattern: "solid",
        ends: "none"
      };
    }
    previousPin = id;
  }

  const labels = {};
  for (let index = 0; index < stampCount; index++) {
    const id = `PerfStamp${String(index).padStart(8, "0")}`;
    labels[id] = {
      noteId: ids[index],
      stamp: "seal",
      color: "#7a2e2e",
      corner: "tr",
      x: 0.85,
      y: 0.15,
      size: 24,
      hidden: false
    };
  }

  return {
    notes,
    layout: { cards, labels, pins, pinLinks, viewport: { x: 0, y: 0, zoom: 1 } }
  };
}
