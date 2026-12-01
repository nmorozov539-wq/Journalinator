/**
 * Pure Markdown text primitives for the in-place note editor.
 *
 * These functions only read and slice source text; they never touch the DOM, the session
 * or the draft store. They are exported from `app/editor.mjs` for existing callers.
 */

function parseAtxHeadingLite(raw) {
  const match = /^( {0,3})(#{1,6})(?:[ \t]+(.*))?$/.exec(raw);
  if (!match) return null;
  let content = match[3] ?? "";
  if (/^#+[ \t]*$/.test(content)) content = "";
  else content = content.replace(/[ \t]+#+[ \t]*$/, "");
  return { level: match[2].length, text: content.replace(/[ \t]+$/, "") };
}

/** Absolute range of the visible first-line title text (excluding `# ` and closing hashes). */
export function titleTextRange(value) {
  const text = String(value ?? "");
  const lineEnd = text.indexOf("\n");
  const raw = lineEnd < 0 ? text : text.slice(0, lineEnd);
  const atx = parseAtxHeadingLite(raw);
  if (!atx) return null;
  const marker = /^( {0,3}#{1,6})(?:[ \t]+)?/.exec(raw);
  const start = marker ? marker[0].length : 0;
  const title = atx.text ?? "";
  if (!title) return { start, end: start };
  return { start, end: Math.min(raw.length, start + title.length) };
}

/**
 * Builds a standalone block insertion at a caret/selection, adding newlines only where
 * needed. Returns the text and the caret after the block (before a following line break).
 */
export function insertionAt(value, start, end, block) {
  const text = String(value ?? "");
  const from = Math.max(0, Math.min(text.length, start ?? 0));
  const to = Math.max(from, Math.min(text.length, end ?? from));
  const before = text.slice(0, from);
  const after = text.slice(to);
  const lead = before.length === 0 || before.endsWith("\n") ? "" : "\n";
  const trail = after.length === 0 || after.startsWith("\n") ? "" : "\n";
  return {
    text: lead + block + trail,
    caret: from + lead.length + block.length + trail.length
  };
}
