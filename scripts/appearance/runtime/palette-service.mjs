/**
 * User palette service: scene extraction, personal palette library CRUD and refresh.
 *
 * The service depends only on the preferences library, the scene service and a pixel
 * loader; it never reads Foundry globals directly except through `currentUserId`.
 */

import { extractPalette, copyPalette } from "../palettes.mjs";
import { cloneJson, isDefinitionId } from "../schema.mjs";
import { LIMITS, PALETTE_VERSION } from "../types.mjs";
import { currentUserId } from "./environment.mjs";

export function createPaletteService({ library, sceneService, loadPixels, onChange = null }) {
  const userId = currentUserId();
  function personalId(id) {
    const namespace = `user-${userId.toLowerCase()}:`;
    if (id.startsWith(namespace)) return id;
    const local = String(id).slice(String(id).indexOf(":") + 1)
      .replace(/[^a-z0-9._-]/gi, "-").toLowerCase().slice(0, 60) || "palette";
    return `${namespace}${local}`;
  }

  return Object.freeze({
    revisionFor() {
      return library?.readLibrary?.()?.revision ?? 0;
    },
    /** Slim read-only scene-service state for the Appearance panel status line. */
    status() {
      const slim = state => state ? {
        status: state.status ?? "idle",
        hasPalette: Boolean(state.palette)
      } : null;
      return {
        viewer: slim(sceneService?.getViewerState?.()),
        world: slim(sceneService?.getWorldState?.())
      };
    },
    async extract({ source, signal } = {}) {
      if (source?.pixels) {
        return extractPalette(source.pixels, source);
      }
      if (typeof loadPixels === "function" && source) {
        try {
          const pixels = await loadPixels(source, { signal });
          return extractPalette(pixels, source);
        } catch (error) {
          return { palette: null, diagnostics: [{ code: "invalid-input", message: String(error?.message ?? error) }] };
        }
      }
      return { palette: null, diagnostics: [{ code: "invalid-input", message: "palette source is unavailable" }] };
    },
    async save({ id, label, palette }) {
      if (!library || typeof library.updateLibrary !== "function") {
        return { ok: false, error: { code: "unavailable", message: "appearance library is unavailable" } };
      }
      const savedId = personalId(isDefinitionId(id) ? id : `user-${userId.toLowerCase()}:palette-${Date.now()}`);
      const copy = copyPalette(palette);
      if (!copy || copy.swatches.length === 0 || copy.swatches.length > LIMITS.paletteSwatches) {
        return { ok: false, error: { code: "invalid", message: "palette must contain 1..12 swatches" } };
      }
      const entry = {
        id: savedId,
        label: typeof label === "string" ? label.slice(0, 120) : savedId,
        palette: { ...copy, version: PALETTE_VERSION }
      };
      const result = await library.updateLibrary(section => {
        const palettes = section.palettes.filter(item => item?.id !== savedId);
        palettes.push(entry);
        return { presets: section.presets, palettes };
      });
      if (result?.ok && result.changed !== false) onChange?.("palette");
      return result?.ok ? { ...result, palette: cloneJson(entry) } : result;
    },
    get(id) {
      const section = library?.readLibrary?.();
      if (!section?.ok) return null;
      return section.palettes.find(item => item?.id === id) ?? null;
    },
    list() {
      const section = library?.readLibrary?.();
      return section?.ok ? cloneJson(section.palettes) : [];
    },
    async remove(id) {
      if (!library?.updateLibrary) return { ok: false };
      const result = await library.updateLibrary(section => {
        const palettes = section.palettes.filter(item => item?.id !== id);
        if (palettes.length === section.palettes.length) return undefined;
        return { presets: section.presets, palettes };
      });
      if (result?.ok && result.changed !== false) onChange?.("palette");
      return result;
    },
    async refresh(options = {}) {
      if (!sceneService) return { ok: false };
      await sceneService.refresh({ ...options, force: options.force !== false });
      onChange?.("palette");
      return { ok: true, viewer: sceneService.getViewerState(), world: sceneService.getWorldState() };
    }
  });
}
