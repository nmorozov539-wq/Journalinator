/**
 * Journal app appearance bridge.
 *
 * Owns the UI wiring around the canonical appearance operations: the appearance
 * dropdown/panel lifecycle, root token binding, desk-surface repainting, canvas
 * callback forwarding, invalidation subscriptions and the legacy skin/image dialogs.
 * Target resolution, canonical reads/writes, renderer selection and presets live in
 * `appearance-engine.mjs`; this module only delegates to them through the host's
 * documented internal seams.
 */
import { t } from "../../i18n.mjs";
import { resolveSkin } from "../../skins/registry.mjs";
import { pickImagePath } from "../../image-picker.mjs";
import { persistLinkPenDefault } from "../../appearance/link-creation.mjs";
import { onLinkPenChange } from "../../pen-store.mjs";
import { promptImageSource } from "../image-dialog.mjs";
import { AppearancePanel } from "../appearance-panel.mjs";
import { bindOwnedAppearanceRoot } from "../appearance-roots.mjs";
import { currentDeskBackground, subscribeDeskAppearance } from "./desk-appearance.mjs";
import { appearanceFacade } from "./access.mjs";
import { bindPopoverDismissal, setDetailsOpen, setExpanded } from "../ui-primitives.mjs";
import { createAppearanceEngine, penTheme } from "./appearance-engine.mjs";

export { persistNoteAppearancePreset } from "./appearance-engine.mjs";
export {
  applyDirectNoteAppearance, planDirectNoteAppearance,
  applyDirectSharedAppearance, planDirectSharedAppearance
} from "./appearance-engine.mjs";
export {
  applyDirectSharedBackground, planDirectSharedBackground
} from "../../appearance/direct-background.mjs";

/** Foundry FilePicker bridge for quick note-image assets. */
export function pickAppearanceImage() {
  return pickImagePath();
}

/**
 * Debounces `journalinatorThemeChanged`. The id catches ordinary theme switches; the object
 * reference catches a regenerated scene palette that keeps the synthetic "scene" id. Repeated
 * renders return the same cached scene theme object, so they stay silent.
 */
export function themeApplicationChanged(previous, next) {
  if (!next) return false;
  return !previous || previous.id !== next.id || previous.theme !== next;
}

export function createAppearanceBridge(host) {
  const engine = createAppearanceEngine(host, {
    getDocument: () => host._sharedCanvas?.()?.root?.ownerDocument ?? globalThis.document
  });

  let appearancePanel = null;
  let appearanceBinding = null;
  let appearanceOpen = false;
  let appearanceChangeUnsubscribe = null;
  let linkPenDefaultUnsubscribe = null;
  let lastAppliedTheme = null;
  let toolbarPointerBinding = null;
  let toolbarPointerTarget = null;
  let dropdownDismissBindings = [];
  let appearanceToggleCleanup = null;
  let deskAppearanceUnsubscribe = null;

  /** Repaint both retained canvases from the viewer's local desk preference. */
  function applyDeskBackground() {
    const appearance = appearanceFacade();
    const background = appearance ? currentDeskBackground() : null;
    for (const canvas of [host._sharedCanvas?.(), host._privateWorkspace?.()?.canvas]) {
      if (!canvas?.setAppearance) continue;
      try { canvas.setAppearance(appearance, background); } catch { /* keep previous paint */ }
    }
  }

  function ensureDeskAppearanceSubscription() {
    if (typeof deskAppearanceUnsubscribe === "function") return;
    try {
      deskAppearanceUnsubscribe = subscribeDeskAppearance(() => applyDeskBackground());
    } catch {
      deskAppearanceUnsubscribe = null;
    }
  }

  async function chooseBackground(ids) {
    if (!Array.isArray(ids) || !ids.length) return false;
    const note = host._noteFor(ids[0]);
    const current = resolveSkin(note).backgroundImage ?? "";
    const src = await promptImageSource(
      t("JN.Skin.BackgroundImage"),
      current,
      t("JN.Skin.BackgroundHint")
    );
    if (src === null || src === undefined) return false;
    return engine.applyAppearance(ids, { backgroundImage: src.trim() || null });
  }

  function wireNoteControls() {
    const callbacks = {
      resolveEffectiveRendererId: noteId => engine.resolveEffectiveRendererId(noteId),
      onSetNoteRenderers: entries => engine.setNoteRenderers(entries),
      onSaveNotePreset: (ids, label, includeContent) => engine.saveNotePreset(ids, label, includeContent),
      hasStoredNoteAppearance: noteId => engine.hasStoredNoteAppearance(noteId)
    };
    for (const canvas of [host._sharedCanvas(), host._privateWorkspace()?.canvas]) {
      canvas?.selectionBar?.configure?.(callbacks);
    }
    return true;
  }

  /** Repaint the live board from the viewer's local desk preference during refreshes. */
  function refreshBackground() {
    applyDeskBackground();
  }

  /** Bind the live appearance root to the local desk interface. */
  function bindRoot(root, context) {
    const appearance = appearanceFacade();
    const appearanceAvailable = Boolean(context.appearanceAvailable && appearance);
    appearanceBinding?.dispose();
    appearanceBinding = appearanceAvailable
      ? bindOwnedAppearanceRoot(appearance, root, game.user)
      : null;
    ensureDeskAppearanceSubscription();
    applyDeskBackground();
    // Announce only real changes: a re-render of the same theme must not spam the hook.
    if (themeApplicationChanged(lastAppliedTheme, context.themeObj)) {
      lastAppliedTheme = { id: context.themeObj.id, theme: context.themeObj };
      Hooks.callAll("journalinatorThemeChanged", context.themeObj.id, context.themeObj);
    }
  }

  function disposeLinkPenDefault() {
    linkPenDefaultUnsubscribe?.();
    linkPenDefaultUnsubscribe = null;
  }

  /** Persist the viewer's chosen pen style as the appearance default. */
  function bindLinkPenDefault() {
    disposeLinkPenDefault();
    linkPenDefaultUnsubscribe = onLinkPenChange(pen => {
      const appearance = appearanceFacade();
      if (!appearance) return;
      const theme = penTheme();
      persistLinkPenDefault(appearance, game.user.id, pen,
        theme?.links?.colors, theme?.materials?.threads?.dyes).catch(() => {
        ui.notifications?.warn(t("JN.Appearance.SaveFailed"));
      });
    });
  }

  /** Subscribe to canonical appearance invalidation for in-place board refreshes. */
  function subscribeChanges() {
    const appearance = appearanceFacade();
    if (typeof appearance?.subscribe === "function") {
      appearanceChangeUnsubscribe = appearance.subscribe({}, event => {
        const types = Array.isArray(event?.types) ? event.types : [];
        const targets = Array.isArray(event?.targets) ? event.targets : [];
        const global = !targets.length || types.some(type =>
          type === "definition" || type === "palette" || type === "settings" || type === "asset");
        if (global) {
          host._refreshBoard();
          return;
        }
        const view = host._currentView();
        const canvas = view === "private" ? host._privateWorkspace()?.canvas : host._sharedCanvas();
        const notes = new Set();
        let needsBoard = false;
        for (const target of targets) {
          const board = target?.board === "private" ? "private" : "shared";
          if (target?.kind === "note" && typeof target.noteId === "string" && board === view) {
            notes.add(target.noteId);
          } else {
            needsBoard = true;
          }
        }
        if (needsBoard || !canvas) {
          host._refreshBoard();
          return;
        }
        for (const noteId of notes) canvas.refreshNote?.(noteId);
        host._syncSelectionControls();
      });
    }
  }

  /** Forward every shared/private canvas appearance callback to this bridge. */
  function applyCanvasCallbacks() {
    const linkAppearanceCallbacks = {
      resolveLinkAppearance: context => engine.resolveLinkAppearance(context),
      onUpdateLinkAppearance: (context, fields) => engine.updateLinkAppearance(context, fields),
      resolvePenAppearance: style => engine.resolvePenAppearance(style)
    };
    const stampAppearanceCallbacks = {
      resolveStampAppearance: noteId => engine.resolveStampAppearance(noteId),
      onUpdateStampAppearance: (noteId, fields, context) =>
        engine.updateStampAppearance(noteId, fields, context),
      resolveStampDefault: () => engine.resolveStampDefault()
    };
    const pinAppearanceCallbacks = {
      resolvePinAppearance: context => engine.resolvePinAppearance(context),
      resolvePinStored: context => engine.resolvePinStored(context),
      onUpdatePinAppearance: (context, fields) => engine.updatePinAppearance(context, fields),
      onUpdatePinAppearanceBatch: (contexts, fields) =>
        engine.updatePinAppearanceBatch(contexts, fields),
      resolvePinDefault: () => engine.resolvePinDefault(),
      resolvePinDefaultStored: () => engine.resolvePinDefaultStored(),
      onUpdatePinDefault: fields => engine.updatePinDefault(fields),
      onPinPopoverClosed: () => {
        for (const details of host.element?.querySelectorAll?.(
          ".journalinator-pin-defaults, .journalinator-private-pin-defaults") ?? []) {
          if (details.open) setDetailsOpen(details, false);
        }
        for (const button of host.element?.querySelectorAll?.(
          ".journalinator-add-pin-menu, .journalinator-private-add-pin-menu") ?? []) {
          setExpanded(button, false);
        }
      }
    };
    for (const callbacks of [
      host._sharedCanvas().callbacks, host._privateWorkspace().canvas.callbacks
    ]) {
      Object.assign(callbacks, linkAppearanceCallbacks, pinAppearanceCallbacks, stampAppearanceCallbacks);
    }
  }

  /** Close the appearance panel as part of a view switch. */
  function resetPanel() {
    appearancePanel?.destroy();
    appearancePanel = null;
    appearanceOpen = false;
  }

  function dispose() {
    disposeLinkPenDefault();
    appearancePanel?.destroy();
    appearancePanel = null;
    appearanceBinding?.dispose();
    appearanceBinding = null;
    appearanceOpen = false;
    if (typeof appearanceChangeUnsubscribe === "function") appearanceChangeUnsubscribe();
    appearanceChangeUnsubscribe = null;
    if (typeof deskAppearanceUnsubscribe === "function") deskAppearanceUnsubscribe();
    deskAppearanceUnsubscribe = null;
    disposeDropdownDismissal();
  }

  function ensureAppearancePanel(hostElement, details) {
    if (!hostElement) return null;
    if (!appearanceFacade()) return null;
    if (!appearancePanel) {
      appearancePanel = new AppearancePanel({
        t,
        escape: foundry.utils.escapeHTML,
        onRequestClose: () => {
          const current = host.element?.querySelector?.(".journalinator-appearance") ?? details;
          appearanceOpen = false;
          if (current) setDetailsOpen(current, false);
          appearancePanel?.destroy();
          appearancePanel = null;
        }
      });
      appearancePanel.mount(hostElement);
      return appearancePanel;
    }
    if (appearancePanel.panel && appearancePanel.panel.parentElement !== hostElement) {
      hostElement.append(appearancePanel.panel);
    }
    appearancePanel.refresh();
    return appearancePanel;
  }

  function clearDropdownDismissBindings() {
    for (const binding of dropdownDismissBindings) binding?.dispose?.();
    dropdownDismissBindings = [];
  }

  function clearAppearanceToggleBinding() {
    appearanceToggleCleanup?.();
    appearanceToggleCleanup = null;
  }

  /** Install the once-per-window dropdown dismissal and per-render appearance panel hooks. */
  function bindPanel(root) {
    // The window element survives re-renders, so install the delegated root listener only once
    // per element and move it if the bound root is replaced. It queries live dropdown nodes.
    if (toolbarPointerBinding && toolbarPointerTarget !== root) {
      toolbarPointerBinding.dispose?.();
      toolbarPointerBinding = null;
      toolbarPointerTarget = null;
    }
    if (!toolbarPointerBinding) {
      toolbarPointerTarget = root;
      toolbarPointerBinding = bindPopoverDismissal({
        pointerTarget: root,
        pointerCapture: false,
        keyTarget: null,
        isOpen: () => Boolean(toolbarPointerTarget?.querySelector?.(".jn-toolbar-dropdown[open]")),
        onOutside: ev => {
          for (const dropdown of toolbarPointerTarget?.querySelectorAll(".jn-toolbar-dropdown") ?? []) {
            if (dropdown.contains(ev.target)) continue;
            if (dropdown.classList.contains("journalinator-appearance") && appearancePanel) {
              appearancePanel.requestClose();
              setDetailsOpen(dropdown, false);
              continue;
            }
            setDetailsOpen(dropdown, false);
          }
        }
      });
    }
    clearDropdownDismissBindings();
    const dropdowns = [...root.querySelectorAll(".jn-toolbar-dropdown")];
    for (const dropdown of dropdowns) {
      dropdownDismissBindings.push(bindPopoverDismissal({
        pointerTarget: null,
        keyTarget: dropdown,
        keyCapture: false,
        preventDefault: false,
        stopPropagation: true,
        isOpen: () => dropdown.open,
        acceptEscape: () => dropdown.open,
        onEscape: () => {
          if (dropdown.classList.contains("journalinator-appearance") && appearancePanel) {
            appearancePanel.requestClose();
          }
          const summary = setDetailsOpen(dropdown, false);
          summary?.focus?.();
        }
      }));
    }
    clearAppearanceToggleBinding();
    const appearanceDetails = root.querySelector(".journalinator-appearance");
    if (appearanceDetails) {
      const onToggle = () => {
        appearanceOpen = appearanceDetails.open;
        if (appearanceDetails.open) {
          ensureAppearancePanel(appearanceDetails.querySelector(".jn-ap-host"), appearanceDetails);
        } else if (appearancePanel) {
          appearancePanel.requestClose();
        }
      };
      appearanceDetails.addEventListener("toggle", onToggle);
      appearanceToggleCleanup = () => appearanceDetails.removeEventListener("toggle", onToggle);
      if (appearanceOpen) {
        appearanceDetails.open = true;
        ensureAppearancePanel(appearanceDetails.querySelector(".jn-ap-host"), appearanceDetails);
      }
    } else {
      appearancePanel?.destroy();
      appearancePanel = null;
      appearanceOpen = false;
    }
  }

  function disposeDropdownDismissal() {
    toolbarPointerBinding?.dispose?.();
    toolbarPointerBinding = null;
    toolbarPointerTarget = null;
    clearDropdownDismissBindings();
    clearAppearanceToggleBinding();
  }

  return {
    resolveLinkAppearance: engine.resolveLinkAppearance,
    resolvePenAppearance: engine.resolvePenAppearance,
    resolvePenPreviewAppearance: engine.resolvePenPreviewAppearance,
    resolveStampDefault: engine.resolveStampDefault,
    resolveNoteAppearance: engine.resolveNoteAppearance,
    applyNoteCanonical: engine.applyNoteCanonical,
    updateNoteAppearance: engine.updateNoteAppearance,
    resolveStampAppearance: engine.resolveStampAppearance,
    applyStampCanonical: engine.applyStampCanonical,
    updateStampAppearance: engine.updateStampAppearance,
    resolvePinAppearance: engine.resolvePinAppearance,
    resolvePinStored: engine.resolvePinStored,
    resolvePinDefaultStored: engine.resolvePinDefaultStored,
    updatePinAppearanceBatch: engine.updatePinAppearanceBatch,
    updatePinAppearance: engine.updatePinAppearance,
    resolvePinDefault: engine.resolvePinDefault,
    updatePinDefault: engine.updatePinDefault,
    updateLinkAppearance: engine.updateLinkAppearance,
    linkCreationAppearance: engine.linkCreationAppearance,
    appearanceSkinPatch: engine.appearanceSkinPatch,
    applyAppearance: engine.applyAppearance,
    chooseBackground,
    resolveEffectiveRendererId: engine.resolveEffectiveRendererId,
    setNoteRenderers: engine.setNoteRenderers,
    hasStoredNoteAppearance: engine.hasStoredNoteAppearance,
    saveNotePreset: engine.saveNotePreset,
    wireNoteControls,
    refreshBackground,
    bindRoot,
    bindLinkPenDefault,
    subscribeChanges,
    applyCanvasCallbacks,
    resetPanel,
    dispose,
    bindPanel,
    disposeDropdownDismissal
  };
}
