/**
 * Explicit appearance-root binding for Journalinator-owned surfaces.
 *
 * The appearance API never discovers roots. This adapter only binds the roots
 * the application hands it: the JournalApp window content and our own dialogs,
 * popovers and menus. Tokens come from the viewer's local desk preference, and
 * owned roots subscribe only to local desk changes so legacy shared/viewer
 * interface updates can never resurrect an old palette.
 */
import { applyVisualStyle } from "./visual-style.mjs";
import {
  currentDeskInterface, subscribeDeskAppearance
} from "./journal-app/desk-appearance.mjs";

const NOOP = Object.freeze({ update() {}, dispose() {} });

function preferenceOptions(user) {
  return user?.id ? { userId: user.id } : {};
}

/**
 * Binds `--jn-ap-*` tokens to one explicit root. Returns a no-op binding when
 * the facade is unavailable so legacy callers keep working during cutover.
 */
export function bindAppearanceRoot(appearance, root, resolvedInterface) {
  applyVisualStyle(root);
  if (!appearance?.interface?.bindRoot || !root || !resolvedInterface) return NOOP;
  try {
    return appearance.interface.bindRoot(root, resolvedInterface);
  } catch {
    return NOOP;
  }
}

/**
 * One-shot binding for an owned root whose lifecycle is managed by a native
 * Foundry dialog (private administration). The desk interface is current at
 * paint time; no stale interface subscription is installed.
 */
export function bindCurrentAppearanceRoot(appearance, root, user) {
  if (!appearance || !root) return NOOP;
  return bindAppearanceRoot(appearance, root, currentDeskInterface(preferenceOptions(user)));
}

/**
 * Binds a root to the current viewer desk interface and keeps it live until the
 * returned binding is disposed. Only local desk changes update the root.
 */
export function bindOwnedAppearanceRoot(appearance, root, user) {
  if (!appearance || !root) return NOOP;
  const options = preferenceOptions(user);
  const binding = bindAppearanceRoot(appearance, root, currentDeskInterface(options));
  let unsubscribe = null;
  try {
    unsubscribe = subscribeDeskAppearance(event => {
      if (!event.surfaceChanged) return;
      try { binding.update(event.interface); } catch { /* binding may be disposed */ }
    }, options);
  } catch {
    unsubscribe = null;
  }
  return {
    update(resolvedInterface) {
      binding.update(resolvedInterface);
    },
    dispose() {
      if (typeof unsubscribe === "function") unsubscribe();
      unsubscribe = null;
      binding.dispose();
    }
  };
}
