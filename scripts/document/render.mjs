/**
 * Sanitised rendering for one parsed note body.
 *
 * The whole source is rendered in one Showdown pass so reference links and
 * images resolve exactly as they do in ordinary Markdown. The parser's block
 * map is then used only to neutralise note-syntax ambiguities in the temporary
 * render source (never in stored text):
 *  - a heading followed by `---` gets a class; the rule line becomes a marker;
 *  - any other `---` becomes an `<hr>` marker;
 *  - `===` is escaped so Showdown cannot form a setext heading;
 *  - empty `# ` affordances and empty headings are omitted;
 *  - unused reference definitions are omitted;
 *  - comments are masked (code/comment text stays inert).
 * After rendering, markers are resolved, every non-title H1 is demoted to H2,
 * the result is sanitised and then links/task boxes are polished.
 */
import {
  parseDocument,
  maskRanges,
  parseDefinition,
  normalizeLabel
} from "./parse.mjs";
import {
  PLACEHOLDER_DEFAULT_TEXT,
  PLACEHOLDER_LABEL_KEYS
} from "../templates.mjs";
import { imageSections } from "./image-layout.mjs";
import { findLongLinks, shortenLongLinkText } from "../long-link.mjs";

const OPTIONS = Object.freeze({
  tasklists: true,
  tables: true,
  strikethrough: true,
  simpleLineBreaks: true,
  noHeaderId: true,
  tablesHeaderId: false,
  ghCodeBlocks: true,
  parseImgDimensions: true,
  simplifiedAutoLink: true,
  excludeTrailingPunctuationFromURLs: true,
  literalMidWordUnderscores: true,
  literalMidWordAsterisks: true,
  disableForced4SpacesIndentedSublists: true,
  openLinksInNewWindow: true
});

const HR_MARKER = "<!--JN_HR-->";
const UNDERLINE_TITLE_MARKER = "<!--JN_UNDERLINE_TITLE-->";
const UNDERLINE_HEADING_MARKER = "<!--JN_UNDERLINE_HEADING-->";
const CAPTION_MARKER = "<!--JN_CAPTION-->";
const TITLE_TOKEN = "\u0000JN_TITLE\u0000";
const IMAGE_SECTION_TOKEN_PREFIX = "JNIMAGESECTIONTOKEN";
const IMAGE_SECTION_TOKEN_SUFFIX = "X7F3A";
const IMAGE_LAYOUT_MARKER_RE = /[ \t]*<!--jn-image:(?:left|right)-->[ \t]*$/;
const REFERENCE_IMAGE_RE = /!\[((?:\\.|[^\]\\])*)\]\[((?:\\.|[^\]\\])*)\]/g;
// Match the parser's inline-image destinations, including whitespace before the closing ')'.
const INLINE_IMAGE_RE = /!\[((?:\\.|[^\]\\])*)\]\(\s*(<(?:\\.|[^>\\])*>|(?:[^\s()\\]|\\.|\([^\s()\\]*\))*)?(?:\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|\(((?:\\.|[^)\\])*)\)))?\s*\)/g;
const INLINE_IMAGE_EXACT_RE = /^!\[((?:\\.|[^\]\\])*)\]\(\s*(<(?:\\.|[^>\\])*>|(?:[^\s()\\]|\\.|\([^\s()\\]*\))*)?(?:\s+(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|\(((?:\\.|[^)\\])*)\)))?\s*\)$/;
const REFERENCE_IMAGE_EXACT_RE = /^!\[((?:\\.|[^\]\\])*)\]\[((?:\\.|[^\]\\])*)\]$/;

/**
 * Plain-text tokens survive Showdown and Foundry's sanitizer. They are replaced
 * with accessible placeholder markup after sanitising, so the placeholder never
 * becomes a real `<img>` request or an authored heading.
 */
const PLACEHOLDER_TOKENS = Object.freeze({
  title: "JNPLACEHOLDERTITLE7F3A",
  image: "JNPLACEHOLDERIMAGE7F3A",
  annotation: "JNPLACEHOLDERANNOTATION7F3A"
});

let converter = null;
let converterSource = null;

function getConverter() {
  const showdown = globalThis.showdown;
  if (!showdown?.Converter) return null;
  if (!converter || converterSource !== showdown) {
    converterSource = showdown;
    converter = new showdown.Converter(OPTIONS);
  }
  return converter;
}

function escapeText(text) {
  const escape = globalThis.foundry?.utils?.escapeHTML;
  return typeof escape === "function"
    ? String(escape(text))
    : String(text).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
}

function escapePlainText(text) {
  return escapeText(text).replace(/\n/g, "<br>");
}

function previousVisibleBlock(parsed, block) {
  const index = parsed.blocks.indexOf(block);
  for (let i = index - 1; i >= 0; i -= 1) {
    if (parsed.blocks[i].type !== "comment") return parsed.blocks[i];
  }
  return null;
}

function blockIsEmpty(block) {
  return block.type === "title"
    ? block.empty || !String(block.text ?? "").trim()
    : !String(block.text ?? "").trim();
}

/**
 * Only an explicitly stored legacy Profile (or its untouched creation template)
 * keeps the old centred portrait/caption formatting. An ordinary note with a
 * title and image is rendered through the content-owned image sections instead.
 */
function usesLegacyProfile(parsed) {
  return parsed?.effectiveLayout === "profile"
    && (parsed.selectedLayout === "profile" || parsed.template?.id === "profile");
}

function quoteFenceOpens(text) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
  if (!match) return null;
  if (match[1][0] === "`" && match[2].includes("`")) return null;
  return { char: match[1][0], length: match[1].length };
}

function quoteFenceCloses(text, fence) {
  const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(text);
  return Boolean(match && match[1][0] === fence.char && match[1].length >= fence.length);
}

function collectUsedReferenceLabels(source, protectedRanges, definitionRanges) {
  const visible = maskRanges(source, [...(protectedRanges ?? []), ...(definitionRanges ?? [])]);
  const used = new Set();
  // Ordinary reference links only: reference *images* are rewritten to inline
  // images, so their definitions can be blanked afterwards.
  const pattern = /(!?)\[((?:\\.|[^\]\\])*)\]\[((?:\\.|[^\]\\])*)\]/g;
  let match;
  while ((match = pattern.exec(visible))) {
    if (match[1]) continue;
    const label = normalizeLabel(match[3].length ? match[3] : match[2]);
    if (label) used.add(label);
  }

  // Shortcut references (`[label]`) are ordinary Markdown too. Definition
  // lines are masked above, and complete image tokens are hidden so their
  // brackets are not mistaken for link uses.
  const withoutImages = visible.replace(
    /!\[(?:\\.|[^\]\\])*\](?:\([^)]*\)|\[(?:\\.|[^\]\\])*\])/g,
    " "
  );
  const shortcut = /(?<!!)\[((?:\\.|[^\]\\])+)\](?!\s*[\(\[])/g;
  while ((match = shortcut.exec(withoutImages))) {
    const label = normalizeLabel(match[1]);
    if (label) used.add(label);
  }
  return used;
}

function overlapsAny(start, end, ranges) {
  return (ranges ?? []).some(([rangeStart, rangeEnd]) => start < rangeEnd && end > rangeStart);
}

function inlineImageSyntax(rawAlt, definition) {
  const destination = String(definition.destination ?? "").replace(/[<>]/g, character => `\\${character}`);
  const title = definition.title == null
    ? ""
    : ` "${String(definition.title).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return `![${rawAlt}](<${destination}>${title})`;
}

/**
 * Rewrites resolvable reference images to inline image syntax and removes
 * comment spans from each physical line. Offsets are still the original ones,
 * so block.line and lineAtOffset keep referring to the stored source.
 */
function prepareRenderLines(parsed, lineStarts) {
  const body = parsed.body ?? "";
  const originalLines = body.split("\n");
  const codeRanges = parsed.codeRanges ?? [];
  const commentRanges = parsed.commentRanges ?? [];
  const protectedRanges = [...codeRanges, ...commentRanges];
  const definitions = new Map(
    (parsed.definitions ?? []).map(definition => [definition.label, definition])
  );
  const wrappedImages = [];
  for (const match of body.matchAll(INLINE_IMAGE_RE)) {
    const start = match.index, end = start + match[0].length;
    if (!match[0].includes('\n') || !match[2] || overlapsAny(start, end, protectedRanges)) continue;
    let destination = match[2];
    if (destination.startsWith('<') && destination.endsWith('>')) destination = destination.slice(1, -1);
    wrappedImages.push({ start, end, replacement: inlineImageSyntax(match[1], {
      destination, title: match[3] ?? match[4] ?? match[5] ?? null
    }) });
  }

  const lineForOperations = index => {
    const lineStart = lineStarts[index];
    const lineEnd = lineStart + originalLines[index].length;
    const operations = [];
    while (imageCursor < wrappedImages.length && wrappedImages[imageCursor].end <= lineStart) {
      imageCursor += 1;
    }
    for (let cursor = imageCursor;
      cursor < wrappedImages.length && wrappedImages[cursor].start <= lineEnd; cursor += 1) {
      const image = wrappedImages[cursor];
      if (image.end <= lineStart) continue;
      operations.push([Math.max(0, image.start - lineStart), Math.min(lineEnd, image.end) - lineStart,
        image.start >= lineStart ? image.replacement : ""]);
    }

    const line = originalLines[index];
    REFERENCE_IMAGE_RE.lastIndex = 0;
    let match;
    while ((match = REFERENCE_IMAGE_RE.exec(line))) {
      const start = lineStart + match.index;
      const end = start + match[0].length;
      if (overlapsAny(start, end, protectedRanges)) continue;

      const rawLabel = match[2] ?? "";
      const label = normalizeLabel(rawLabel.length ? rawLabel : match[1]);
      const definition = label ? definitions.get(label) : null;
      if (!definition || !String(definition.destination ?? "").length) continue;
      operations.push([match.index, match.index + match[0].length, inlineImageSyntax(match[1] ?? "", definition)]);
    }

    while (commentCursor < commentRanges.length
        && commentRanges[commentCursor][1] <= lineStart) {
      commentCursor += 1;
    }
    for (let cursor = commentCursor;
      cursor < commentRanges.length && commentRanges[cursor][0] <= lineEnd; cursor += 1) {
      const [start, end] = commentRanges[cursor];
      if (end <= lineStart) continue;
      operations.push([
        Math.max(start, lineStart) - lineStart,
        Math.min(end, lineEnd) - lineStart,
        ""
      ]);
    }

    operations.sort((a, b) => (b[0] - a[0]) || (b[1] - a[1]));
    let result = line;
    for (const [start, end, replacement] of operations) {
      result = result.slice(0, start) + replacement + result.slice(end);
    }
    return result;
  };
  let imageCursor = 0;
  let commentCursor = 0;
  return originalLines.map((_, index) => lineForOperations(index));
}

/**
 * Builds the temporary Markdown passed to Showdown. Stored source is never
 * modified; this string only exists for one render pass.
 */
function buildRenderSource(parsed, sections = []) {
  const originalLines = (parsed.body ?? "").split("\n");
  const lineStarts = [];
  let offset = 0;
  for (const line of originalLines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  const lines = prepareRenderLines(parsed, lineStarts);
  const definitionRanges = (parsed.blocks ?? [])
    .filter(block => block.type === "definition")
    .map(block => [block.start, block.end]);
  const usedLabels = collectUsedReferenceLabels(
    parsed.body ?? "",
    [...(parsed.codeRanges ?? []), ...(parsed.commentRanges ?? [])],
    definitionRanges
  );
  const captionStart = usesLegacyProfile(parsed) ? parsed.profile?.caption?.start : null;
  const markersAfter = new Map();
  const lineAtOffset = value => {
    let line = 0;
    while (line + 1 < lineStarts.length && lineStarts[line + 1] <= value) line += 1;
    return line;
  };
  const isPlaceholder = (slot, block) => Boolean(
    parsed.placeholderSlots?.[slot]
    && parsed.placeholderRanges?.[slot]
    && block.start === parsed.placeholderRanges[slot].start
  );

  for (const block of parsed.blocks ?? []) {
    if (block.type === "code" && block.codeKind === "fenced") {
      const opening = quoteFenceOpens(lines[block.line]);
      if (opening) {
        const endLine = lineAtOffset(Math.max(block.start, block.end - 1));
        let closingLine = -1;
        for (let line = block.line + 1; line <= endLine; line += 1) {
          if (quoteFenceCloses(lines[line], opening)) {
            closingLine = line;
            break;
          }
        }
        if (closingLine >= 0) {
          // Showdown treats characters beyond the opening fence length as
          // prose. Normalise only the temporary render source to the opening
          // length; the stored code text is untouched.
          const match = /^( {0,3})(`{3,}|~{3,})[ \t]*$/.exec(lines[closingLine]);
          if (match) {
            lines[closingLine] = `${match[1]}${opening.char.repeat(opening.length)}`;
          }
        } else {
          // Showdown requires a closing fence; add one only to the temporary
          // render source so unclosed code never leaks into Markdown output.
          lines[endLine] = `${lines[endLine]}\n${opening.char.repeat(opening.length)}`;
        }
      }
      continue;
    }

    if (block.type === "image" && isPlaceholder("image", block)) {
      // Never let the untouched image seed reach Showdown: it would become a
      // real <img src="image-link-here"> and issue a network request.
      lines[block.line] = PLACEHOLDER_TOKENS.image;
      const endLine = lineAtOffset(Math.max(block.start, block.end - 1));
      for (let line = block.line + 1; line <= endLine; line += 1) lines[line] = "";
      continue;
    }

    if (block.type === "title" || block.type === "heading" || block.type === "caption") {
      const level = Number(block.level) || 1;
      if (block.type === "title" && isPlaceholder("title", block)) {
        lines[block.line] = `${"#".repeat(level)} ${PLACEHOLDER_TOKENS.title}`;
      } else if (block.type === "caption" && isPlaceholder("annotation", block)) {
        lines[block.line] = `${"#".repeat(level)} ${PLACEHOLDER_TOKENS.annotation}`;
        markersAfter.set(block.line, CAPTION_MARKER);
      } else if (blockIsEmpty(block)) {
        lines[block.line] = "";
      } else {
        // Canonicalise only the temporary render line: the parser accepts up
        // to three leading spaces and strips closing hashes, but Showdown does
        // not accept the same indentation, so the stored source is untouched.
        lines[block.line] = `${"#".repeat(level)} ${block.text}`;
        if (block.type === "caption" && captionStart === block.start) {
          markersAfter.set(block.line, CAPTION_MARKER);
        }
      }
      continue;
    }

    if (block.type === "divider") {
      lines[block.line] = HR_MARKER;
      continue;
    }

    if (block.type === "underline") {
      const previous = previousVisibleBlock(parsed, block);
      if (previous && blockIsEmpty(previous)) {
        lines[block.line] = HR_MARKER;
      } else if (previous?.type === "title") {
        lines[block.line] = UNDERLINE_TITLE_MARKER;
      } else {
        lines[block.line] = UNDERLINE_HEADING_MARKER;
      }
      continue;
    }

    if (block.type === "definition") {
      const definition = parseDefinition(lines[block.line]);
      if (definition && !usedLabels.has(definition.label)) lines[block.line] = "";
      continue;
    }

    if (block.type === "paragraph" && /^ {0,3}=+[ \t]*$/.test(lines[block.line])) {
      // Backslash escaping keeps the literal text while preventing Showdown's
      // setext-heading interpretation. A leading blank line makes the literal
      // its own paragraph instead of a soft break after the previous line.
      lines[block.line] = `\n${lines[block.line].replace(/=/g, "\\=")}`;
      continue;
    }

    if (block.type === "quote") {
      const endLine = lineAtOffset(Math.max(block.start, block.end - 1));
      let fence = null;
      for (let line = block.line; line <= endLine; line += 1) {
        const match = /^(\s*(?:>\s*)+)(.*)$/.exec(lines[line]);
        if (!match) continue;
        const prefix = match[1];
        const rest = match[2];

        if (fence) {
          if (quoteFenceCloses(rest, fence)) fence = null;
          continue;
        }
        const opening = quoteFenceOpens(rest);
        if (opening) {
          fence = opening;
          continue;
        }

        if (/^ {0,3}=+[ \t]*$/.test(rest)) {
          lines[line] = prefix + rest.replace(/=/g, "\\=");
        } else if (/^ {0,3}-{3,}[ \t]*$/.test(rest)) {
          // A quoted rule becomes the underline marker. resolveMarkers adds
          // the underline class to a preceding quoted heading, or falls back
          // to <hr> for ordinary quoted text.
          lines[line] = prefix + UNDERLINE_HEADING_MARKER;
        }
      }
    }
  }

  for (const [line, marker] of markersAfter) {
    lines[line] = `${lines[line]}\n${marker}`;
  }

  // Standalone images and their captions become one trusted figure after the
  // normal Showdown + sanitizer pass. Only the temporary source changes.
  for (const [index, section] of sections.entries()) {
    const imageLine = lineAtOffset(section.start);
    lines[imageLine] = `${IMAGE_SECTION_TOKEN_PREFIX}${index}${IMAGE_SECTION_TOKEN_SUFFIX}`;
    if (section.captionEnd > section.captionStart) {
      const firstCaption = lineAtOffset(section.captionStart);
      const lastCaption = lineAtOffset(section.captionEnd - 1);
      for (let line = firstCaption; line <= lastCaption; line += 1) lines[line] = "";
    }
  }
  return lines.join("\n");
}

function addClassesToFirstTag(html, tag, classNames) {
  const pattern = new RegExp(`<${tag}([^>]*)>`, "i");
  return String(html).replace(pattern, (_match, attributes) => {
    const classAttribute = /\bclass="([^"]*)"/i.exec(attributes);
    let nextAttributes;
    if (classAttribute) {
      const existing = classAttribute[1].split(/\s+/).filter(Boolean);
      for (const name of classNames) if (!existing.includes(name)) existing.push(name);
      nextAttributes = attributes.replace(classAttribute[0], `class="${existing.join(" ")}"`);
    } else {
      nextAttributes = `${attributes} class="${classNames.join(" ")}"`;
    }
    return `<${tag}${nextAttributes}>`;
  });
}

function attachClassToPrecedingHeading(html, marker, className) {
  let result = String(html);
  let searchFrom = 0;
  while (true) {
    const markerIndex = result.indexOf(marker, searchFrom);
    if (markerIndex < 0) break;
    const before = result.slice(0, markerIndex);
    const openings = [...before.matchAll(/<h([12])\b[^>]*>/g)];
    const opening = openings.at(-1);
    if (opening) {
      const level = opening[1];
      const openingStart = opening.index;
      const openingEnd = openingStart + opening[0].length;
      const closing = result.indexOf(`</h${level}>`, openingEnd);
      if (closing >= 0 && /^\s*$/.test(result.slice(closing + 5, markerIndex))) {
        const newOpening = addClassesToFirstTag(opening[0], `h${level}`, [className]);
        result = result.slice(0, openingStart) + newOpening + result.slice(openingEnd);
        const shiftedMarker = markerIndex + (newOpening.length - opening[0].length);
        result = result.slice(0, shiftedMarker) + result.slice(shiftedMarker + marker.length);
        searchFrom = openingStart + newOpening.length;
        continue;
      }
    }
    result = result.slice(0, markerIndex) + "<hr />" + result.slice(markerIndex + marker.length);
    searchFrom = markerIndex + 6;
  }
  return result;
}

function resolveMarkers(html) {
  let result = String(html);
  result = attachClassToPrecedingHeading(result, UNDERLINE_HEADING_MARKER, "jn-heading-underlined");
  result = attachClassToPrecedingHeading(result, CAPTION_MARKER, "jn-profile-caption");
  result = result.replace(/\s*<!--JN_UNDERLINE_TITLE-->/g, "");
  result = result.replace(/<!--JN_HR-->/g, "<hr />");
  result = result.replace(/<!--JN_UNDERLINE_(?:TITLE|HEADING)-->/g, "<hr />");
  result = result.replace(/<!--JN_CAPTION-->/g, "");
  return result;
}

function hasRenderableTitle(parsed) {
  return Boolean(parsed.title?.present && !parsed.title.empty && String(parsed.title.text ?? "").trim());
}

function finaliseHeadings(html, parsed) {
  let result = String(html);
  if (hasRenderableTitle(parsed)) {
    const classes = parsed.underline ? ["jn-note-title", "jn-title-underlined"] : ["jn-note-title"];
    result = addClassesToFirstTag(result, "h1", classes);
  }

  let protectedTitle = null;
  if (hasRenderableTitle(parsed)) {
    const match = /<h1\b[^>]*>[\s\S]*?<\/h1>/i.exec(result);
    if (match) {
      protectedTitle = match[0];
      result = result.slice(0, match.index) + TITLE_TOKEN + result.slice(match.index + match[0].length);
    }
  }

  result = result.replace(/<(\/?)h1(\s|>)/gi, (_match, slash, separator) => `<${slash}h2${separator}`);
  if (protectedTitle) result = result.replace(TITLE_TOKEN, protectedTitle);
  return result;
}

function polishTaskCheckboxes(html, interactiveTasks) {
  return String(html).replace(/<input\b[^>]*type="checkbox"[^>]*>/gi, tag => {
    let next = tag
      .replace(/\s+style=(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, "");
    if (!/\bclass=/.test(next)) next = next.replace(/^<input\b/i, '<input class="jn-task-checkbox"');
    if (interactiveTasks) {
      next = next.replace(/\s+disabled(?:=(?:"[^"]*"|'[^']*'|[^\s>]*))?/gi, "");
    } else if (!/\bdisabled\b/.test(next)) {
      next = next.replace(/\s*\/?>$/, match => ` disabled${match}`);
    }
    return next;
  });
}

function polishLinks(html) {
  return String(html).replace(/<a\b([^>]*)>/gi, (_match, attributes) => {
    const cleaned = String(attributes)
      .replace(/\s+target=(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, "")
      .replace(/\s+rel=(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, "");
    return `<a${cleaned} target="_blank" rel="noopener noreferrer">`;
  });
}

function decodeBasicEntities(text) {
  return String(text).replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|lt|gt|quot|apos));/gi, (whole, dec, hex, name) => {
    if (dec) {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (hex) {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    switch (String(name).toLowerCase()) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return "\"";
      case "apos": return "'";
      default: return whole;
    }
  });
}

function shortenRenderedText(segment) {
  if (!segment) return segment;
  const decoded = decodeBasicEntities(segment);
  const links = findLongLinks(decoded);
  if (!links.length) return segment;
  let result = "";
  let last = 0;
  for (const link of links) {
    result += escapeText(decoded.slice(last, link.start));
    result += escapeText(shortenLongLinkText(link.url));
    last = link.end;
  }
  result += escapeText(decoded.slice(last));
  return result;
}

/**
 * Display-only shortening of long link URLs in rendered HTML text. Tags, attributes
 * (including full href/src targets) and code/pre content are left byte-for-byte intact.
 */
export function shortenRenderedLongLinks(html) {
  const source = String(html ?? "");
  const tagPattern = /<[^>]*>/g;
  let result = "";
  let last = 0;
  let codeDepth = 0;
  let preDepth = 0;
  let rawDepth = 0;
  const appendText = text => {
    result += codeDepth || preDepth || rawDepth ? text : shortenRenderedText(text);
  };
  let match;
  while ((match = tagPattern.exec(source))) {
    appendText(source.slice(last, match.index));
    const tag = match[0];
    result += tag;
    const nameMatch = /^<\s*(\/?)\s*([a-zA-Z0-9:-]+)/.exec(tag);
    if (nameMatch && !/\/\s*>$/.test(tag)) {
      const closing = nameMatch[1] === "/";
      const name = nameMatch[2].toLowerCase();
      const delta = closing ? -1 : 1;
      if (name === "code") codeDepth = Math.max(0, codeDepth + delta);
      else if (name === "pre") preDepth = Math.max(0, preDepth + delta);
      else if (name === "script" || name === "style") rawDepth = Math.max(0, rawDepth + delta);
    }
    last = tagPattern.lastIndex;
  }
  appendText(source.slice(last));
  return result;
}

function addDataAttribute(tag, name, value) {
  if (new RegExp(`\\b${name}=`, "i").test(tag)) return tag;
  return `${tag.slice(0, -1)} ${name}="${value}">`;
}

function resolvePlaceholderText(slot, { placeholderLabels, labels, t } = {}) {
  const table = placeholderLabels ?? labels;
  let value;
  if (typeof table === "function") {
    value = table(slot, PLACEHOLDER_LABEL_KEYS[slot]);
  } else if (table && typeof table[slot] === "string") {
    value = table[slot];
  } else if (typeof t === "function") {
    value = t(PLACEHOLDER_LABEL_KEYS[slot]);
  }
  if (typeof value === "string" && value.trim()) return value;
  return PLACEHOLDER_DEFAULT_TEXT[slot];
}

function replaceHeadingPlaceholder(html, token, slot, text) {
  const index = html.indexOf(token);
  if (index < 0) return html;
  const prefix = html.slice(0, index);
  const match = /<h([1-6])\b([^>]*)>\s*$/.exec(prefix);
  if (!match) return html.slice(0, index) + text + html.slice(index + token.length);

  const level = match[1];
  let opening = match[0].replace(/\s*$/, "");
  opening = addClassesToFirstTag(opening, `h${level}`, ["jn-placeholder"]);
  opening = addDataAttribute(opening, "data-jn-placeholder", slot);
  return html.slice(0, match.index) + opening + text + html.slice(index + token.length);
}

function replaceImagePlaceholder(html, text) {
  const token = PLACEHOLDER_TOKENS.image;
  const block = `<div class="jn-placeholder jn-placeholder-image" data-jn-placeholder="image" role="img" aria-label="${text}">${text}</div>`;
  const paragraph = new RegExp(`<p\\b[^>]*>\\s*${token}\\s*</p>`, "i");
  if (paragraph.test(html)) return html.replace(paragraph, () => block);
  return html.replace(token, () => block);
}

/**
 * Replaces the inert render tokens with reader-visible placeholder markup. This
 * runs after sanitising so the injected attributes/labels are trustworthy, and
 * it never creates an <img>, so an untouched image slot cannot make a request.
 */
function applyPlaceholders(html, parsed, options) {
  let result = String(html);
  if (parsed.placeholderSlots?.title) {
    result = replaceHeadingPlaceholder(
      result,
      PLACEHOLDER_TOKENS.title,
      "title",
      escapeText(resolvePlaceholderText("title", options))
    );
  }
  if (parsed.placeholderSlots?.image) {
    result = replaceImagePlaceholder(
      result,
      escapeText(resolvePlaceholderText("image", options))
    );
  }
  if (parsed.placeholderSlots?.annotation) {
    result = replaceHeadingPlaceholder(
      result,
      PLACEHOLDER_TOKENS.annotation,
      "annotation",
      escapeText(resolvePlaceholderText("annotation", options))
    );
  }
  return result;
}

function unescapeImageText(value) {
  return String(value ?? "").replace(/\\([\\`*_{}\[\]()#+\-.!~<>])/g, "$1");
}

function imageSectionAttributes(parsed, section) {
  const raw = String(parsed.body ?? "").slice(section.start, section.end)
    .replace(IMAGE_LAYOUT_MARKER_RE, "")
    .trim();
  const inline = INLINE_IMAGE_EXACT_RE.exec(raw);
  if (inline) {
    return {
      src: section.src,
      alt: unescapeImageText(inline[1] ?? ""),
      title: inline[3] ?? inline[4] ?? inline[5] ?? null
    };
  }
  const reference = REFERENCE_IMAGE_EXACT_RE.exec(raw);
  if (reference) {
    const alt = unescapeImageText(reference[1] ?? "");
    const rawLabel = reference[2] ?? "";
    const label = normalizeLabel(rawLabel.length ? rawLabel : alt);
    const definition = (parsed.definitions ?? []).find(entry => entry.label === label);
    return { src: section.src, alt, title: definition?.title ?? null };
  }
  return { src: section.src, alt: "", title: null };
}

function renderImageCaption(caption, { converter }) {
  if (!String(caption ?? "").trim()) return "";
  return converter.makeHtml(String(caption));
}

function applyImageSections(html, sections, parsed, { converter }) {
  let result = String(html);
  for (const [index, section] of sections.entries()) {
    const attributes = imageSectionAttributes(parsed, section);
    const captionHtml = renderImageCaption(section.caption, { converter });
    const title = attributes.title == null
      ? ""
      : ` title="${escapeText(attributes.title)}"`;
    const caption = captionHtml
      ? `<figcaption class="jn-image-caption">${captionHtml}</figcaption>`
      : "";
    const figure = `<figure class="jn-image jn-image-${section.layout}"`
      + ` data-jn-image-layout="${section.layout}" data-jn-image-index="${index}">`
      + `<img class="jn-image-photo" src="${escapeText(attributes.src)}"`
      + ` alt="${escapeText(attributes.alt)}"${title}>${caption}</figure>`;
    const token = `${IMAGE_SECTION_TOKEN_PREFIX}${index}${IMAGE_SECTION_TOKEN_SUFFIX}`;
    const paragraph = new RegExp(`<p\\b[^>]*>\\s*${token}\\s*</p>`, "i");
    if (paragraph.test(result)) result = result.replace(paragraph, () => figure);
    else result = result.replace(token, () => figure);
  }
  return result;
}

function defaultSanitizer() {
  const clean = globalThis.foundry?.utils?.cleanHTML;
  return typeof clean === "function" ? clean : failClosedSanitizer();
}

/**
 * Last-resort sanitizer when Foundry's `cleanHTML` is unavailable. It escapes all markup so
 * renderer output can never pass through as raw HTML; callers that need formatted output must
 * provide a real sanitizer.
 */
export function failClosedSanitizer() {
  return html => String(html ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Renders a parsed document and returns sanitised HTML.
 *
 * `placeholderLabels` may be an object keyed by slot or a resolver function; `t`
 * may be a localization function receiving `PLACEHOLDER_LABEL_KEYS`. Without a
 * resolver, English seed copy is shown.
 *
 * @param {ReturnType<typeof parseDocument>} parsed
 * @param {{
 *   sanitizer?: (html: string) => string,
 *   interactiveTasks?: boolean,
 *   placeholderLabels?: Record<string, string>|Function,
 *   labels?: Record<string, string>|Function,
 *   t?: Function
 * }} [options]
 * @returns {string}
 */
export function renderDocument(parsed, {
  sanitizer,
  interactiveTasks = false,
  placeholderLabels,
  labels,
  t
} = {}) {
  if (!parsed) return "";
  const converter = getConverter();
  const sections = converter && !usesLegacyProfile(parsed)
    ? imageSections(parsed.body ?? "", { parsed })
    : [];
  let html;
  let converted = false;
  let clean = null;

  if (!converter) {
    const plainBody = String(parsed.body ?? "")
      .replace(IMAGE_LAYOUT_MARKER_RE, "");
    html = escapePlainText(plainBody.replace(/[ \t]*<!--jn-image:(?:left|right)-->[ \t]*$/gm, ""));
  } else {
    converted = true;
    html = finaliseHeadings(
      resolveMarkers(converter.makeHtml(buildRenderSource(parsed, sections))),
      parsed
    );
    if (sections.length) html = applyImageSections(html, sections, parsed, { converter });
  }

  // When the converter is missing the string is already escaped plain text; running the
  // fail-closed HTML escaper over it would turn entities into visible `&amp;...` text.
  if (converted) {
    clean = typeof sanitizer === "function" ? sanitizer : defaultSanitizer();
    html = typeof clean === "function" ? String(clean(html)) : String(html);
  }
  html = polishTaskCheckboxes(html, interactiveTasks);
  html = polishLinks(html);
  html = shortenRenderedLongLinks(html);
  html = applyPlaceholders(html, parsed, { placeholderLabels, labels, t });
  return html;
}

/** Convenience wrapper: parse then render one body. */
export function renderNoteBody(body, {
  selectedLayout,
  template,
  sanitizer,
  interactiveTasks = false,
  placeholderLabels,
  labels,
  t
} = {}) {
  const parsed = parseDocument(body, { selectedLayout, template });
  return {
    parsed,
    html: renderDocument(parsed, {
      sanitizer,
      interactiveTasks,
      placeholderLabels,
      labels,
      t
    })
  };
}
