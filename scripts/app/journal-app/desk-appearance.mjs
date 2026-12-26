/**
 * Bridge from the local desk preference to the approved desk surface modules.
 *
 * 18a owns the surface definitions, interface tokens and background markers. This
 * adapter resolves the viewer's current local choice for existing root bindings
 * and canvas.setAppearance consumers without touching appearance settings.
 */
import { resolveDeskInterface, deskBackground } from "../../appearance/desk-surfaces.mjs";
import { readDeskPreference, subscribeDeskPreference } from "./desk-preference.mjs";

export function deskVignetteFor(preference = readDeskPreference()) {
  const value = preference?.vignettes?.[preference.surface];
  return Number.isFinite(value) ? value : 0;
}

export function deskInterfaceForSurface(surfaceId) {
  return resolveDeskInterface(surfaceId);
}

export function deskBackgroundForSurface(surfaceId, vignette = 0) {
  return deskBackground(surfaceId, vignette);
}

export function currentDeskInterface(options = {}) {
  const preference = readDeskPreference(options);
  return resolveDeskInterface(preference.surface);
}

export function currentDeskBackground(options = {}) {
  const preference = readDeskPreference(options);
  return deskBackground(preference.surface, deskVignetteFor(preference));
}

/**
 * Subscribe to local desk changes. The callback always receives the background
 * marker ready for setAppearance (including vignette-only updates); a resolved
 * interface value is included only when the surface changed so vignette-only
 * updates do not rebind chrome tokens.
 */
export function subscribeDeskAppearance(listener, options = {}) {
  if (typeof listener !== "function") return () => {};
  let previousSurface = readDeskPreference(options).surface;
  return subscribeDeskPreference(preference => {
    const surfaceChanged = preference.surface !== previousSurface;
    previousSurface = preference.surface;
    const event = {
      preference,
      surfaceChanged,
      background: deskBackground(preference.surface, deskVignetteFor(preference))
    };
    if (surfaceChanged) event.interface = resolveDeskInterface(preference.surface);
    listener(event);
  }, options);
}
