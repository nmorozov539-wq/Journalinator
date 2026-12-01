/**
 * Manifest-backed stylesheet reader for the CSS contract tests.
 *
 * Foundry loads only the files listed in `module.json`'s `styles` array, in that order. Reading
 * that array here keeps the tests on the same cascade as the running module and lets the base
 * `styles/journal/` split stay an implementation detail.
 */
import { readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);

export const manifest = JSON.parse(readFileSync(new URL("module.json", root), "utf8"));
export const stylePaths = Object.freeze([...(manifest.styles ?? [])]);
export const styleFiles = Object.freeze(stylePaths.map(path => Object.freeze({
  path,
  css: readFileSync(new URL(path, root), "utf8")
})));

const byPath = new Map(styleFiles.map(file => [file.path, file]));
const journalPrefix = "styles/journal/";

/** Exact manifest source for one listed stylesheet. Throws if it is not in the manifest. */
export function styleCss(path) {
  const file = byPath.get(path);
  if (!file) throw new Error(`${path} is not listed in module.json styles`);
  return file.css;
}

/** The whole manifest cascade, in module.json order. */
export const manifestCss = styleFiles.map(file => file.css).join("\n");

/** The base journal fragments, contiguous and in module.json order. */
export const journalStylePaths = Object.freeze(stylePaths.filter(path => path.startsWith(journalPrefix)));
export const journalStyleFiles = Object.freeze(styleFiles.filter(file => file.path.startsWith(journalPrefix)));

/**
 * Exact concatenation of the base journal fragments. No separator is added, so this is the
 * byte-for-byte replacement for the pre-split `styles/journal.css`.
 */
export const journalBaseCss = journalStyleFiles.map(file => file.css).join("");
