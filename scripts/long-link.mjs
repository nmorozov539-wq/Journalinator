/**
 * Display-only shortening for long links (http, https and data URLs).
 *
 * Stored Markdown, link targets and search text keep the full value; callers use these
 * helpers only when producing visible text.
 */

export const LONG_LINK_MIN_LENGTH = 60;
export const LONG_LINK_HEAD_LENGTH = 50;
export const LONG_LINK_ELLIPSIS = "\u2026";
export const LONG_LINK_SCHEME = /^(?:https?:\/\/|data:)/i;

// Conservative URL token: schemes plus non-whitespace/non-angle/non-parenthesis text so
// Markdown destinations stop before their closing `)`.
const LONG_LINK_TOKEN = /(?:https?:\/\/|data:)[^\s<>()]+/gi;

export function isLongLinkText(value) {
  const text = String(value ?? "");
  return text.length > LONG_LINK_MIN_LENGTH && LONG_LINK_SCHEME.test(text);
}

export function shortenLongLinkText(value) {
  const text = String(value ?? "");
  if (!isLongLinkText(text)) return text;
  return `${text.slice(0, LONG_LINK_HEAD_LENGTH)}${LONG_LINK_ELLIPSIS}`;
}

/** @returns {Array<{start: number, end: number, url: string}>} */
export function findLongLinks(text) {
  const source = String(text ?? "");
  const matches = [];
  LONG_LINK_TOKEN.lastIndex = 0;
  let match;
  while ((match = LONG_LINK_TOKEN.exec(source))) {
    const url = match[0];
    if (url.length <= LONG_LINK_MIN_LENGTH) continue;
    const before = source.slice(Math.max(0, match.index - 512), match.index);
    // Image Markdown stays an image: never treat its destination as a text link.
    if (/!\[(?:\\.|[^\]\\])*\]\(\s*<?$/.test(before)) continue;
    matches.push({ start: match.index, end: match.index + url.length, url });
  }
  return matches;
}
