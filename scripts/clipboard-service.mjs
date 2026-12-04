/**
 * Owner-client, world-scoped clipboard state for one page session.
 *
 * The payload never leaves this module: the OS clipboard receives an opaque marker and public
 * chat tokens only. A pending Cut is a source descriptor, not a deletion; it is disarmed by
 * closing Journalinator, reloading, losing private ownership or any uncertain operation.
 */
const listeners = new Set();
let state = null;
let intentSequence = 0;

function randomNonce() {
  const random = globalThis.foundry?.utils?.randomID;
  if (typeof random === "function") return `${random()}${random()}`.slice(0, 32);
  const bytes = globalThis.crypto?.getRandomValues?.(new Uint8Array(16));
  if (bytes) return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`.slice(0, 32);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function notify(reason) {
  for (const listener of [...listeners]) {
    try { listener(reason, state ? clone(state) : null); }
    catch (error) { console.error("Journalinator: clipboard listener failed", error); }
  }
}

function newIntentId() {
  intentSequence += 1;
  return `${intentSequence}-${randomNonce()}`;
}

function destinationKey(source) {
  return source?.kind === "private"
    ? `private:${source.pageId ?? ""}:${source.userId ?? ""}`
    : `shared:${source.worldId ?? ""}`;
}

export const clipboardService = {
  get current() { return state ? clone(state) : null; },
  get hasContent() { return !!state?.transfer; },
  get isCut() { return state?.mode === "cut"; },

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  },

  setCopy({ transfer, expectation = null, source = null, origin = "shared" }) {
    if (!transfer) return null;
    state = {
      version: 1,
      nonce: randomNonce(),
      intentId: newIntentId(),
      cutIntentId: null,
      origin: origin === "private" ? "private" : "shared",
      mode: "copy",
      transfer: clone(transfer),
      expectation: expectation ? clone(expectation) : null,
      source: source ? clone(source) : null,
      createdAt: Date.now(),
      destinationKey: null,
      pasteCount: 0
    };
    notify("copy");
    return clone(state);
  },

  setCut(options = {}) {
    const value = this.setCopy({ ...options, origin: options.origin ?? options.source?.kind });
    if (!value) return null;
    state.mode = "cut";
    state.cutIntentId = state.intentId;
    notify("cut");
    return clone(state);
  },

  resolveMarker(parsed) {
    if (!state || !parsed) return null;
    if (parsed.nonce !== state.nonce) return null;
    if (parsed.origin !== state.origin) return null;
    return clone(state);
  },

  /** True while the exact captured snapshot is still the live clipboard entry. */
  isCurrent(snapshot) {
    return !!state && !!snapshot
      && snapshot.intentId === state.intentId
      && snapshot.nonce === state.nonce;
  },

  /** True only while this captured Cut still owns the live removal intent. */
  isCutIntentCurrent(intentId) {
    return !!state && state.mode === "cut" && !!intentId
      && state.cutIntentId === intentId && state.intentId === intentId;
  },

  /**
   * Closing Journalinator keeps the snapshot as Copy but permanently disarms removal.
   * Passing a captured intent id only disarms that operation, never a newer clipboard.
   */
  downgradeCutToCopy(intentId = null) {
    if (!state || state.mode !== "cut") return false;
    if (intentId && !this.isCutIntentCurrent(intentId)) return false;
    state.mode = "copy";
    state.cutIntentId = null;
    notify("downgrade");
    return true;
  },

  /** A fully completed move leaves the snapshot available for later ordinary copies. */
  completeMove(intentId = null) {
    if (!state) return false;
    if (intentId && !this.isCutIntentCurrent(intentId)) return false;
    state.mode = "copy";
    state.cutIntentId = null;
    notify("moved");
    return true;
  },

  clear() {
    if (!state) return false;
    state = null;
    notify("clear");
    return true;
  },

  /** A new copy/cut resets stacking; each destination canvas has its own paste counter. */
  nextPasteOffset(source) {
    if (!state) return { x: 0, y: 0 };
    const key = destinationKey(source);
    if (state.destinationKey !== key) {
      state.destinationKey = key;
      state.pasteCount = 0;
    }
    const step = state.pasteCount * 24;
    state.pasteCount += 1;
    return { x: step, y: step };
  },

  resetPasteOffset() {
    if (!state) return;
    state.destinationKey = null;
    state.pasteCount = 0;
  }
};
