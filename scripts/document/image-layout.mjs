/**
 * Content-owned image layout contract for one Markdown note body.
 *
 * A standalone image line is an inline or reference Markdown image on a line
 * by itself (optional trailing layout comment). Its caption is the run of
 * immediately following nonblank lines, stopping at a blank line, the next
 * standalone image, or a non-text block boundary. Headings and italic prose
 * lines are valid caption lines.
 *
 * All offsets refer to the LF-normalised body. Markers are ordinary HTML
 * comments so every existing parser/sanitizer path treats them as invisible.
 */
import { parseDocument, normalizeNewlines, normalizeLabel } from "./parse.mjs";

const INLINE_IMAGE_EXACT_RE = /^!\[((?:\\.|[^\]\\])*)\]\(\s*(<(?:\\.|[^>\\])*>|(?:[^\s()\\]|\\.|\([^\s()\\]*\))*)?(?:\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|\(((?:\\.|[^)\\])*)\)))?\s*\)$/;
const REFERENCE_IMAGE_EXACT_RE = /^!\[((?:\\.|[^\]\\])*)\]\[((?:\\.|[^\]\\])*)\]$/;
const LAYOUT_MARKER_RE = /[ \t]*<!--jn-image:(left|right)-->[ \t]*$/;
const ANY_LAYOUT_MARKER_RE = /[ \t]*<!--jn-image:(?:left|right)-->[ \t]*$/;
const BOUNDARY_BLOCK_TYPES = new Set([
  "code", "list", "quote", "table", "html", "definition", "divider"
]);

function unescapeMarkdown(value) {
  return String(value ?? "").replace(/\\([\\`*_{}\[\]()#+\-.!~<>])/g, "$1");
}

function parseImageSource(rawDestination) {
  if (rawDestination == null) return "";
  let value = rawDestination.trim();
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1);
  return unescapeMarkdown(value);
}

function buildLines(source) {
  const lines = [];
  let start = 0;
  for (let i = 0; i <= source.length; i += 1) {
    if (i === source.length || source[i] === "\n") {
      lines.push({ index: lines.length, start, end: i, text: source.slice(start, i) });
      start = i + 1;
    }
  }
  return lines;
}

function lineIndexAtOffset(lines, offset) {
  let low = 0;
  let high = lines.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (lines[mid].start <= offset) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** Replaces intersecting comment offsets with spaces, preserving length. */
function maskCommentsWithin(text, lineStart, commentRanges) {
  if (!commentRanges?.length) return text;
  const chars = text.split("");
  for (const [start, end] of commentRanges) {
    if (end <= lineStart || start >= lineStart + text.length) continue;
    const from = Math.max(0, start - lineStart);
    const to = Math.min(text.length, end - lineStart);
    for (let i = from; i < to; i += 1) chars[i] = " ";
  }
  return chars.join("");
}

function isBlank(text) {
  return /^[ \t]*$/.test(text);
}

function imageInfo(lineVisible, definitions) {
  const trimmed = lineVisible.trim();
  if (!trimmed.startsWith("![")) return null;
  const inline = INLINE_IMAGE_EXACT_RE.exec(trimmed);
  if (inline) {
    const src = parseImageSource(inline[2] ?? "");
    return src.length ? { kind: "inline", src } : null;
  }
  const reference = REFERENCE_IMAGE_EXACT_RE.exec(trimmed);
  if (!reference) return null;
  const alt = unescapeMarkdown(reference[1] ?? "");
  const rawLabel = reference[2] ?? "";
  const label = normalizeLabel(rawLabel.length ? rawLabel : alt);
  const definition = label ? definitions.get(label) : null;
  if (!definition || !String(definition.destination ?? "").length) return null;
  return { kind: "reference", src: definition.destination };
}

function indexLines(parsed, lines) {
  const types = new Array(lines.length).fill(null);
  for (const block of parsed.blocks ?? []) {
    if (!block || !Number.isFinite(block.start) || !Number.isFinite(block.end)) continue;
    if (block.type === "comment") continue;
    const first = lineIndexAtOffset(lines, block.start);
    for (let index = first; index < lines.length && lines[index].start < block.end; index += 1) {
      if (lines[index].end > block.start) types[index] = block.type;
    }
  }

  const codeLines = new Uint8Array(lines.length);
  for (const [start, end] of parsed.codeRanges ?? []) {
    if (!(end > start)) continue;
    const first = lineIndexAtOffset(lines, start);
    const last = lineIndexAtOffset(lines, Math.max(start, end - 1));
    for (let index = first; index <= last; index += 1) codeLines[index] = 1;
  }

  const commentsByLine = Array.from({ length: lines.length }, () => []);
  for (const [start, end] of parsed.commentRanges ?? []) {
    if (!(end > start)) continue;
    const first = lineIndexAtOffset(lines, start);
    const last = lineIndexAtOffset(lines, Math.max(start, end - 1));
    for (let index = first; index <= last; index += 1) {
      commentsByLine[index].push([start, end]);
    }
  }
  return { types, codeLines, commentsByLine };
}

/**
 * Finds image sections in LF Markdown.
 *
 * @param {string} body
 * @returns {Array<{
 *   start: number, end: number, src: string,
 *   layout: "inline"|"left"|"right",
 *   captionStart: number, captionEnd: number, caption: string
 * }>}
 */
export function imageSections(body, { parsed: supplied = null } = {}) {
  const source = normalizeNewlines(body);
  if (!source.includes("![")) return [];
  const parsed = supplied?.body === source
    ? supplied
    : parseDocument(source, { selectedLayout: "plain" });
  const lines = buildLines(source);
  const definitions = new Map((parsed.definitions ?? []).map(definition => [
    definition.label, definition
  ]));
  const { types: blockTypes, codeLines, commentsByLine } = indexLines(parsed, lines);
  const visibleLine = index => maskCommentsWithin(
    lines[index].text, lines[index].start, commentsByLine[index]
  );

  const lineImage = new Map();
  for (const line of lines) {
    if (codeLines[line.index]) continue;
    const blockType = blockTypes[line.index];
    if (blockType && BOUNDARY_BLOCK_TYPES.has(blockType)) continue;
    const visible = visibleLine(line.index);
    const info = imageInfo(visible, definitions);
    if (!info) continue;
    const marker = LAYOUT_MARKER_RE.exec(line.text);
    lineImage.set(line.index, {
      ...info,
      layout: marker ? marker[1] : "inline"
    });
  }

  const isBoundaryLine = index => {
    if (index >= lines.length) return true;
    const line = lines[index];
    if (codeLines[index]) return true;
    if (lineImage.has(index)) return true;
    const blockType = blockTypes[index];
    if (blockType && BOUNDARY_BLOCK_TYPES.has(blockType)) return true;
    const visible = visibleLine(index);
    if (isBlank(visible)) return true;
    const trimmed = visible.trim();
    if (/^ {0,3}(?:`{3,}|~{3,})/.test(trimmed)) return true;
    if (/^(?: {0,3})(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/.test(trimmed)) return true;
    if (/^>/.test(trimmed)) return true;
    if (/^(?:\*{3,}|-{3,}|_{3,})$/.test(trimmed.replace(/[ \t]/g, ""))) return true;
    if (/^ {0,3}\[((?:\\.|[^\]\\])+)\]:/.test(trimmed)) return true;
    return false;
  };

  const sections = [];
  for (const [lineIndex, info] of [...lineImage.entries()].sort((a, b) => a[0] - b[0])) {
    const imageLine = lines[lineIndex];
    const start = imageLine.start;
    const end = imageLine.end;
    let captionStart = end;
    let captionEnd = end;
    if (end < source.length && source[end] === "\n") {
      let cursor = lineIndex + 1;
      let first = true;
      let last = null;
      while (cursor < lines.length) {
        if (first && isBlank(visibleLine(cursor))) break;
        if (isBoundaryLine(cursor)) break;
        last = lines[cursor];
        first = false;
        cursor += 1;
      }
      if (last) {
        captionStart = end + 1;
        captionEnd = last.end;
      }
    }
    sections.push({
      start,
      end,
      src: info.src,
      layout: info.layout,
      captionStart,
      captionEnd,
      caption: captionEnd > captionStart ? source.slice(captionStart, captionEnd) : ""
    });
  }
  return sections;
}

/**
 * Replaces the layout marker on one image line, preserving its alt text and
 * URL exactly. `layout === "inline"` removes any side marker.
 *
 * @param {string} body
 * @param {number} index Zero-based image index as returned by imageSections().
 * @param {"inline"|"left"|"right"} layout
 * @returns {string}
 */
export function withImageLayout(body, index, layout) {
  const source = normalizeNewlines(body);
  const section = imageSections(source)[index];
  if (!section) return source;
  const line = source.slice(section.start, section.end);
  const bare = line.replace(ANY_LAYOUT_MARKER_RE, "");
  const next = layout === "left" || layout === "right"
    ? `${bare} <!--jn-image:${layout}-->`
    : bare;
  return source.slice(0, section.start) + next + source.slice(section.end);
}
