/**
 * One local write-authority leader per browser profile.
 *
 * Foundry's active-GM election is per *user*, and the server relays a user-addressed custom
 * socket message to every socket that user has open (`handleCustomSocket` in
 * `resources/app/dist/server/sockets.mjs`). Two GM tabs signed into the same account therefore
 * both believe they are the active GM and both receive the same request. The module-level write
 * queue only serializes work inside one tab, so without an additional gate every command runs
 * twice (including non-idempotent note creation).
 *
 * The supported primitive for same-profile tab coordination is the Web Locks API. One tab holds
 * the exclusive lock for its lifetime; a second tab is a follower and forwards requests over the
 * module socket so the leader's write queue remains the single authority. When the leader tab
 * closes the browser releases the lock and the next waiting tab is promoted.
 *
 * Scope: Web Locks are per origin and per browser profile. They do not cross browser profiles or
 * devices. Two devices signed into the same GM account can still both lead; the remaining gap is
 * documented in the review handoff. That case is deliberately not hidden: without a supported
 * server-side mutex Foundry cannot elect one socket among several devices for the same user.
 */

export const AUTHORITY_LOCK = "fvtt-journalinator:shared-write-authority";
export function authorityLockName(worldId, userId) {
  return `${AUTHORITY_LOCK}:${JSON.stringify([worldId, userId])}`;
}

function randomId() {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi?.getRandomValues) {
    const bytes = new Uint8Array(8);
    cryptoApi.getRandomValues(bytes);
    return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

/**
 * Build one tab authority. The factory is injectable so tests can supply a small lock manager
 * without a browser. `isGM` false (or an environment without Web Locks) leaves the tab as a
 * complete authority, preserving the single-client behaviour and the pre-existing fallback.
 */
export function createTabAuthority({
  isGM = true,
  locks = globalThis.navigator?.locks,
  lockName = AUTHORITY_LOCK,
  tabId = randomId(),
  onGain = null,
  onLose = null,
  announce = null,
  log = console
} = {}) {
  const supported = !!(locks && typeof locks.request === "function");
  let leader = !isGM || !supported;
  let settled = !isGM || !supported;
  let stopped = false;
  let releaseHold = null;
  let resolveReady;
  const ready = new Promise(resolve => { resolveReady = resolve; });
  const settle = value => {
    settled = true;
    resolveReady?.(value);
    resolveReady = null;
  };

  const announceState = (state, reason) => {
    try { announce?.({ type: state, tabId, reason, supported }); } catch { /* best effort */ }
  };

  const hold = () => new Promise(resolve => {
    releaseHold = resolve;
    leader = true;
    announceState("leader", "acquired");
    try { onGain?.(); } catch (error) { log?.error?.("Journalinator: authority gain hook failed", error); }
    settle(leader);
  });

  if (isGM && supported) {
    leader = false;
    // Probe without waiting: a null lock means another tab is already the leader. This keeps
    // follower startup immediate instead of delaying every request behind a queued lock grant.
    Promise.resolve(locks.request(lockName, { mode: "exclusive", ifAvailable: true }, lock => {
      if (stopped) return undefined;
      if (!lock) {
        settle(false);
        announceState("follower", "held");
        // Wait in the background so closing the leader promotes this tab automatically.
        Promise.resolve(locks.request(lockName, { mode: "exclusive" }, () => {
          if (stopped) return undefined;
          return hold();
        })).catch(error => {
          log?.error?.("Journalinator: authority wait failed", error);
        });
        return undefined;
      }
      return hold();
    })).catch(error => {
      if (stopped) return;
      // A browser that advertises Web Locks but refuses the request must not strand the world.
      leader = true;
      settle(true);
      log?.error?.("Journalinator: authority lock unavailable; this tab will lead", error);
      announceState("leader", "lock-failed");
    });
  } else {
    leader = true;
    announceState("leader", supported ? "player" : "unsupported");
    settle(true);
  }

  const authority = {
    tabId,
    supported,
    get leader() { return leader; },
    get stopped() { return stopped; },
    get settled() { return settled; },
    ready,
    stop() {
      stopped = true;
      leader = false;
      settle(false);
      announceState("released", "stopped");
      try { onLose?.(); } catch (error) { log?.error?.("Journalinator: authority loss hook failed", error); }
      releaseHold?.();
      releaseHold = null;
    }
  };
  return authority;
}

let currentAuthority = null;

/** Start (or return) this client's authority. Safe to call more than once. */
export function startWriteAuthority(options = {}) {
  if (currentAuthority && !currentAuthority.stopped) return currentAuthority;
  currentAuthority = createTabAuthority(options);
  return currentAuthority;
}

export function writeAuthority() {
  return currentAuthority;
}

/** True unless this tab is a known non-leading GM tab in a Web-Locks-capable browser. */
export function hasWriteAuthority() {
  return currentAuthority ? currentAuthority.leader : true;
}

/** Resolves once the initial leader/follower probe settles. */
export function waitForWriteAuthority() {
  return currentAuthority?.ready ?? Promise.resolve(true);
}

/** True only while an in-flight probe still needs to be awaited before routing a request. */
export function writeAuthorityProbePending() {
  return !!currentAuthority && !currentAuthority.settled;
}

export function suspendWriteAuthority() {
  currentAuthority?.stop();
}

export function resetWriteAuthorityForTests() {
  currentAuthority?.stop?.();
  currentAuthority = null;
}

export const authorityTabId = randomId();
