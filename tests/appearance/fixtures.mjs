/**
 * Shared offline fixtures for the Stage 1 appearance tests.
 *
 * These helpers only assemble real registries and service-shaped stubs. They do
 * not substitute for implementation behaviour under test.
 */
import { createRegistry } from "../../scripts/appearance/registry.mjs";
import { installGeneratedBuiltins } from "../../scripts/appearance/builtins.mjs";

/** Fresh registry, optionally populated with the real built-in definitions. */
export function makeRegistry({ builtins = true } = {}) {
  const registry = createRegistry();
  const installed = builtins ? installGeneratedBuiltins(registry) : 0;
  return { registry, installed };
}

/** Re-exported for fixtures that need a genuinely empty registry. */
export { createRegistry };

/** Palette-service shaped stub: synchronous `get(id)` like the public facade. */
export function paletteService(palettes = {}, { revision = 1 } = {}) {
  const entries = new Map(Object.entries(palettes));
  return {
    revision,
    get(id) {
      return entries.get(id) ?? null;
    }
  };
}

/** Asset-service shaped stub. Unknown entries report no loaded dimensions. */
export function assetService(entries = {}, { revision = 1 } = {}) {
  const sources = new Map(Object.entries(entries));
  return {
    revision,
    get(src) {
      return sources.get(src) ?? null;
    }
  };
}

/** Plain JSON round trip used for snapshot comparisons. */
export function plain(value) {
  return JSON.parse(JSON.stringify(value));
}
