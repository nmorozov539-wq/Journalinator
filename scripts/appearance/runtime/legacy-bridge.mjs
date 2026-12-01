/**
 * Legacy theme appearance bridge.
 *
 * Projects the old board-theme definitions (background, interface, optional cork texture)
 * into appearance definitions and remembers the theme provenance. The bridge is pure with
 * respect to Foundry: it only registers into the supplied registry.
 */

import { BUILTIN_THEME_IDS } from "../../styles/themes.mjs";
import { projectLegacyBackground, projectLegacyInterface } from "../legacy.mjs";

export function createLegacyBridge(registry, { sha256 } = {}) {
  const provenance = new Map();
  async function bridge(theme) {
    if (!theme?.id || BUILTIN_THEME_IDS.includes(theme.id)) return;
    let suffix;
    try {
      const bytes = new TextEncoder().encode(String(theme.id));
      const digest = await sha256(bytes);
      suffix = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      suffix = Array.from(String(theme.id)).map(character => character.charCodeAt(0).toString(16)).join("").padEnd(64, "0").slice(0, 64);
    }
    const id = `journalinator:legacy-${suffix}`;
    provenance.set(id, theme.id);
    const background = projectLegacyBackground(theme);
    const iface = projectLegacyInterface(theme);
    background.definitionId = id;
    iface.definitionId = id;
    const board = theme.materials?.board ?? {};
    let textureId = background.texture?.definitionId ?? null;
    if (board.corkTile) {
      textureId = `journalinator:texture-legacy-${suffix}`;
      if (!registry.has("texture", textureId)) {
        try {
          registry.register({
            schemaVersion: 1, id: textureId, provider: "journalinator", kind: "texture",
            label: `${theme.id} texture`, labelKey: null, preview: null,
            defaults: {
              asset: { src: board.corkTile },
              tintable: false,
              tileSize: { width: board.size ?? 320, height: board.size ?? 320 },
              scale: 1,
              strength: 1
            }
          });
        } catch (err) {
          console.warn("Journalinator: legacy theme texture bridge failed", err);
        }
      }
    }
    background.texture = { ...(background.texture ?? {}), definitionId: textureId };
    for (const [kind, defaults, label] of [
      ["background", background, `${theme.id} background`],
      ["interface", iface, `${theme.id} interface`]
    ]) {
      if (registry.has(kind, id)) continue;
      try {
        registry.register({
          schemaVersion: 1, id, provider: "journalinator", kind, label,
          labelKey: null, preview: null, defaults
        });
      } catch (err) {
        console.warn("Journalinator: legacy theme appearance bridge failed", err);
      }
    }
  }
  return { bridge, provenance };
}
