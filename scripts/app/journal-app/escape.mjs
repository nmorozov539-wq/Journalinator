/**
 * One-press Escape priority for Journalinator.
 *
 * Local editor/popup handlers keep their own save/cancel semantics. This controller only runs
 * when the press belongs to Journalinator itself and consumes at most one of: popup, editor,
 * gesture, armed tool, selection. With none pending the event is left to Foundry so the normal
 * window-close path can run.
 */
const LOCAL_ESCAPE_SELECTOR = [
  ".journalinator-topbar details[open]",
  ".jn-creation-picker",
  ".jn-creation-menu",
  ".jn-route-chooser",
  ".jn-pin-popover",
  ".jn-floating-popover",
  ".jn-selection-bar",
  ".jn-note-popover",
  ".jn-context-menu",
  ".jn-transfer-popover",
  ".jn-history-overlay",
  ".jn-board-map",
  ".jn-note-editor",
  ".jn-source",
  ".jn-recovery",
  ".jn-image-dialog"
].join(", ");

export function createEscapeController(host) {
  function isLocalTarget(event) {
    return !!event.target?.closest?.(LOCAL_ESCAPE_SELECTOR);
  }

  function activeCanvas() {
    return host._currentView() === "private"
      ? host._privateWorkspace()?.canvas ?? null
      : host._sharedCanvas() ?? null;
  }

  function visible(element) {
    if (!element || element.hidden === true) return false;
    if (element.style?.display === "none") return false;
    if (element.classList?.contains("jn-context-menu") && !element.innerHTML.trim()) return false;
    return true;
  }

  function anyPopupOpen(root) {
    const selectors = [
      ".journalinator-toolrail details[open]",
      ".jn-history-overlay",
      ".jn-transfer-popover",
      ".jn-creation-picker",
      ".jn-creation-menu",
      ".jn-route-chooser",
      ".jn-pin-popover",
      ".jn-floating-popover",
      ".jn-context-menu",
      ".jn-selection-bar .jn-note-popover"
    ];
    return selectors.some(selector => visible(root?.querySelector?.(selector)));
  }

  function dismissPopup(root, canvas) {
    const railDetails = root.querySelector(".journalinator-toolrail details[open]");
    if (railDetails) {
      railDetails.open = false;
      railDetails.querySelector(":scope > summary")?.setAttribute("aria-expanded", "false");
      railDetails.querySelector(":scope > summary")?.focus?.({ preventScroll: true });
      host._topbar?.syncRailState?.();
      return true;
    }
    if (root.querySelector(".jn-history-overlay")) {
      host._undo.closeHistory();
      return true;
    }
    if (visible(root.querySelector(".jn-transfer-popover"))) {
      host._transfers.closePanels();
      return true;
    }
    if (host._creation?.closeActiveMenu?.()) return true;
    if (canvas?.routeChooser) {
      canvas.routes.closeRouteChooser({ restoreFocus: true });
      return true;
    }
    if (canvas?.pinPopover) {
      canvas.closePinPopover({ restoreFocus: true });
      return true;
    }
    if (visible(canvas?.floatingPopover)) {
      canvas.inspector.closePopover({ restoreFocus: true });
      return true;
    }
    if (visible(root.querySelector(".jn-selection-bar .jn-note-popover"))) {
      canvas?.selectionBar?.collapseSections?.();
      return true;
    }
    if (visible(root.querySelector(".jn-context-menu"))) {
      canvas?.contextMenuController?.close?.();
      return true;
    }
    return false;
  }

  function cancelGesture(canvas) {
    if (!canvas) return false;
    if (canvas.input?.cancelActiveGesture?.()) return true;
    if (canvas.visualBoards?.gesture) {
      canvas.visualBoards.cancel();
      canvas.visualBoards.syncTool?.();
      return true;
    }
    if (canvas.cancelLinkThread?.()) return true;
    if (canvas.pinInteraction) {
      if (canvas.pinInteraction.groupDrag) canvas.pins.restoreGroupDrag(canvas.pinInteraction.groupDrag);
      canvas.input.cancelPinInteraction({ pending: true });
      return true;
    }
    return false;
  }

  function deactivateTool(canvas) {
    if (!canvas) return false;
    let handled = false;
    if (canvas.notePlacement) {
      canvas.cancelNotePlacement();
      host._creation?.cancelShortcutPlacement?.();
      handled = true;
    }
    if (canvas.linkPlacement) {
      canvas.cancelLinkTool();
      handled = true;
    }
    if (canvas.pinTool) {
      canvas.deactivatePinTool();
      handled = true;
    }
    if (canvas.visualBoards?.armed) {
      canvas.visualBoards.deactivate();
      handled = true;
    }
    if (host._laser?.isArmed?.()) {
      host._laser.deactivate();
      handled = true;
    }
    return handled;
  }

  function clearSelection(canvas) {
    if (!canvas) return false;
    const hasSelection = canvas.visualBoards?.selectedId
      || canvas.selectedNoteId || canvas.selectedNoteIds?.size
      || canvas.selectedPinRef || canvas.selectedPinRefs?.size
      || canvas.selectedLinkId || canvas.selectedLinkIds?.size
      || canvas.selectedLabelIds?.size;
    if (!hasSelection) return false;
    canvas.visualBoards?.clearSelection?.();
    canvas.pins?.clearSelection?.();
    canvas.clearSelection?.();
    canvas.selection?.closeLinkToolbar?.({ restoreFocus: false });
    canvas.selectionBar?.collapseSections?.();
    canvas.inspector?.closePopover?.();
    return true;
  }

  async function closeEditor() {
    if (host._currentView() === "private") {
      const editor = host._privateEditor?.();
      if (editor?.isEditing) {
        try { await editor.close(); } catch { /* retained state is handled below */ }
        return true;
      }
      return false;
    }
    const editor = host._sharedEditor?.();
    if (editor?.isEditing?.()) {
      try { await editor.close({ reason: "escape" }); } catch { /* retained state is handled below */ }
      return true;
    }
    return false;
  }

  function editorEditing() {
    return host._currentView() === "private"
      ? host._privateEditor?.()?.isEditing === true
      : host._sharedEditor?.()?.isEditing?.() === true;
  }

  function hasSelection(canvas) {
    return !!(canvas?.visualBoards?.selectedId
      || canvas?.selectedNoteId || canvas?.selectedNoteIds?.size
      || canvas?.selectedPinRef || canvas?.selectedPinRefs?.size
      || canvas?.selectedLinkId || canvas?.selectedLinkIds?.size
      || canvas?.selectedLabelIds?.size);
  }

  function hasArmedTool(canvas) {
    return !!(canvas?.notePlacement || canvas?.linkPlacement || canvas?.pinTool
      || canvas?.visualBoards?.armed || host._laser?.isArmed?.());
  }

  function hasGesture(canvas) {
    return !!(canvas?.input?.hasActiveGesture?.()
      || canvas?.visualBoards?.gesture || canvas?.pinInteraction);
  }

  function activeEditor() {
    return host._currentView() === "private"
      ? host._privateEditor?.() ?? null
      : host._sharedEditor?.() ?? null;
  }

  /** True while the Note tool is armed and its freshly placed, still-blank note has the editor. */
  function blankPlacedEditor(canvas) {
    if (!canvas?.notePlacement || !canvas.notePlacementBlankNoteId) return false;
    if (!editorEditing()) return false;
    const editor = activeEditor();
    return (editor?.noteId ?? editor?.editor?.noteId ?? null) === canvas.notePlacementBlankNoteId;
  }

  /** Synchronous pre-check so the dispatcher can consume Escape before Foundry's close path. */
  function hasPending(event) {
    const root = host.element;
    if (!root) return false;
    const canvas = activeCanvas();
    if (blankPlacedEditor(canvas)) return true;
    if (isLocalTarget(event)) return false;
    return anyPopupOpen(root) || editorEditing() || hasGesture(canvas)
      || hasArmedTool(canvas) || hasSelection(canvas);
  }

  /**
   * Returns true only when this press performed an action. The caller then consumes the event.
   */
  async function handle(event) {
    const root = host.element;
    if (!root) return false;
    const canvas = activeCanvas();
    // With Note placement armed and its new note still blank, the first Escape only disarms the
    // tool and leaves the editor open.
    if (blankPlacedEditor(canvas)) {
      canvas.cancelNotePlacement();
      return true;
    }
    // Local editors and open menus own their own Escape/focus-return handling.
    if (isLocalTarget(event)) return false;
    if (anyPopupOpen(root) && dismissPopup(root, canvas)) return true;
    // Run every synchronous stage before awaiting the editor close so one press can never leak
    // into Foundry's window-close handler or a later test/render turn.
    if (editorEditing()) {
      await closeEditor();
      return true;
    }
    if (cancelGesture(canvas)) return true;
    if (deactivateTool(canvas)) return true;
    if (clearSelection(canvas)) return true;
    return false;
  }

  return { handle, hasPending };
}
