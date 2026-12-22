/** Image links are loaded by the client, with no server-side download. */
export function noteImageUrl(input) {
  if (typeof input !== "string") return null;
  const value = input.trim();
  if (!value || value.length > 1000 || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.href.length > 1000) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Direct image extensions accepted for a pasted URL; URL pathname excludes query/hash. */
const DIRECT_IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp|avif)$/i;

/**
 * A single direct HTTP(S) image URL suitable for implicit conversion on paste. Pure text
 * validation: no fetching/probing. Rejects credentials, internal whitespace, non-http(s)
 * schemes, ordinary links without a direct image extension, and mixed clipboard text.
 */
export function directPastedImageUrl(input) {
  if (typeof input !== "string") return null;
  const value = input.trim();
  if (!value || /\s/.test(value)) return null;
  if (!/^https?:\/\//i.test(value)) return null;
  const normalized = noteImageUrl(value);
  if (!normalized) return null;
  try {
    const url = new URL(normalized);
    if (url.username || url.password) return null;
    if (!DIRECT_IMAGE_EXTENSION.test(url.pathname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

/**
 * Replacement text for pasting one image Markdown line onto an empty line. Adds only the
 * newline padding needed to keep the image a standalone Markdown block next to existing text;
 * returns null when the caret is not on an empty line.
 */
export function standaloneImageLineInsertion(value, offset, markdown) {
  const source = typeof value === "string" ? value : "";
  const image = typeof markdown === "string" ? markdown : "";
  if (!image || !Number.isInteger(offset) || offset < 0 || offset > source.length) return null;
  const lineStart = offset === 0 ? 0 : source.lastIndexOf("\n", offset - 1) + 1;
  const nextBreak = source.indexOf("\n", offset);
  const lineEnd = nextBreak < 0 ? source.length : nextBreak;
  if (lineStart !== offset || lineEnd !== offset) return null;
  const before = source.slice(0, offset);
  const after = source.slice(offset);
  const prefix = /\S/.test(before) && !before.endsWith("\n\n") ? "\n" : "";
  const suffix = after.startsWith("\n") && !after.startsWith("\n\n")
    && /\S/.test(after.slice(1)) ? "\n" : "";
  return `${prefix}${image}${suffix}`;
}

/**
 * The canonical stored value for a note image: an external http(s) URL, or a path inside
 * Foundry's data folder (what the FilePicker returns, e.g. "worlds/…/portrait.webp").
 *
 * Paths are deliberately conservative — no scheme, no backslashes, no protocol-relative
 * "//host" values and no control characters — so a stored value can only ever be an ordinary
 * relative asset path or a plain http(s) URL.
 */
export function noteImagePath(input) {
  const external = noteImageUrl(input);
  if (external) return external;
  const path = typeof input === "string" ? input.trim() : "";
  if (path && path.length <= 1000 && !/[:\\\u0000-\u001f\u007f]/.test(path) && !path.startsWith("//")) return path;
  return null;
}

/** Render-time alias: the same accepted values as {@link noteImagePath}. */
export const noteImageSource = noteImagePath;
