/**
 * Explicit appearance-root binding for Journalinator-owned surfaces.
 *
 * The appearance API never discovers roots. This adapter only binds the roots
 * the application hands it: the JournalApp window content and our own dialogs,
 * popovers and menus. It never touches `document.body`, Foundry-native windows
 * or another module's DOM.
 */
import { appearanceTargetFor } from "./appearance-panel.mjs";
import { applyVisualStyle } from "./visual-style.mjs";

const NOOP = Object.freeze({ update() {}, dispose() {} });

/** Resolves the interface value for one target, or null when unavailable. */
function resolveInterfaceFor(appearance, target) {
  if (!appearance || !target) return null;
  try {
    const resolved = appearance.resolve({ target });
    const value = resolved?.value;
    if (!value) return null;
    return value.interface ?? value;
  } catch {
    return null;
  }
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
 * Foundry dialog (private administration). It paints the resolved interface but
 * does not subscribe; the root is expected to be short-lived and single-render.
 */
export function bindCurrentAppearanceRoot(appearance, root, user) {
  if (!appearance || !root || !user) return NOOP;
  return bindAppearanceRoot(appearance, root, resolveInterfaceFor(appearance, appearanceTargetFor(user)));
}

/**
 * Binds a root to the current viewer/GM interface and keeps it live until the
 * returned binding is disposed. The root must be owned by Journalinator.
 */
export function bindOwnedAppearanceRoot(appearance, root, user) {
  if (!appearance || !root || !user) return NOOP;
  const target = appearanceTargetFor(user);
  let binding = bindAppearanceRoot(appearance, root, resolveInterfaceFor(appearance, target));
  let unsubscribe = null;
  try {
    unsubscribe = appearance.subscribe({ target }, () => {
      binding.update(resolveInterfaceFor(appearance, target));
    });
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
