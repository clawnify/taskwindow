/**
 * Shared low-level chrome.debugger (CDP) helpers plus per-tab console/network
 * capture buffers.
 *
 * Ordinary attachments are released when tool calls go quiet. Tabs that need
 * ongoing rendering or viewport emulation retain theirs until closed.
 */

export const ATTACHED = new Set();
/** Tabs kept painting by keepRendering; the screencast ends with the attachment. */
const RENDERING = new Set();
/** Tabs with an active Page.startScreencast (permanent via keepRendering or temporary via withRendering). */
const SCREENCASTING = new Set();
/** tabId -> Set of active withRendering lease tokens on the current attachment. */
const RENDER_LEASES = new Map();
/** tabId -> in-flight Page.startScreencast promise shared by keepRendering and withRendering. */
const startingScreencast = new Map();
/** tabId -> in-flight Page.stopScreencast promise on the current attachment. */
const stoppingScreencast = new Map();
const RETAINED = new Set();
const SCREENCAST_OPTS = { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16 };
/**
 * tabId -> the JavaScript dialog the page is showing ({type, message, url,
 * defaultPrompt}): alert, confirm, prompt, or the "Leave site? Changes you
 * made may not be saved" confirmation (type "beforeunload"). Chrome draws it
 * outside the page, so no screenshot shows it, and until it is answered the
 * page's renderer is blocked: every command that needs the page hangs.
 */
const DIALOGS = new Map();
/** tabId -> Set of callbacks waiting for the next dialog to open. */
const dialogWaiters = new Map();
const attaching = new Map();
const detaching = new Map();
// Runtime/Log.enable replay cached entries when a tab reconnects. Suppress only
// copies of entries already captured, while those domains are being enabled.
const replaying = new Map();

const BUFFER_CAP = 500;
/** tabId -> { console: [], network: Map(requestId -> entry), networkOrder: [] } */
const buffers = new Map();

function buf(tabId) {
  let b = buffers.get(tabId);
  if (!b) {
    b = { console: [], network: new Map(), networkOrder: [] };
    buffers.set(tabId, b);
  }
  return b;
}

export function getBuffers(tabId) {
  return buf(tabId);
}

export function dropTabState(tabId) {
  ATTACHED.delete(tabId);
  RENDERING.delete(tabId);
  SCREENCASTING.delete(tabId);
  RENDER_LEASES.delete(tabId);
  startingScreencast.delete(tabId);
  stoppingScreencast.delete(tabId);
  RETAINED.delete(tabId);
  DIALOGS.delete(tabId);
  buffers.delete(tabId);
}

/** Keep CDP state (rendering or viewport emulation) alive between tool calls. */
export function retainDebugger(tabId) {
  RETAINED.add(tabId);
}

function clearAttachment(tabId) {
  ATTACHED.delete(tabId);
  RENDERING.delete(tabId);
  SCREENCASTING.delete(tabId);
  RENDER_LEASES.delete(tabId);
  startingScreencast.delete(tabId);
  stoppingScreencast.delete(tabId);
  RETAINED.delete(tabId);
  // Detached, the close event can no longer arrive; a remembered dialog would
  // then block the tab's tools after the user closed it.
  DIALOGS.delete(tabId);
  chrome.tabs.sendMessage(tabId, { type: "taskwindow:indicator", op: "hide" }).catch(() => {});
}

/** Called only with no tools running. Returns true if a failed detach needs retrying. */
export async function detachIdleDebuggers() {
  const results = await Promise.allSettled([...ATTACHED].filter((id) => !RETAINED.has(id) && !DIALOGS.has(id)).map(async (tabId) => {
    if (detaching.has(tabId)) return detaching.get(tabId);
    const pending = chrome.debugger.detach({ tabId }).then(() => clearAttachment(tabId));
    detaching.set(tabId, pending);
    try {
      await pending;
    } finally {
      detaching.delete(tabId);
    }
  }));
  return results.some((r) => r.status === "rejected");
}

function levelOf(consoleType) {
  switch (consoleType) {
    case "error": return "error";
    case "warning": return "warning";
    case "info": case "log": case "debug": case "dir": case "table": case "trace":
      return consoleType === "debug" || consoleType === "trace" ? "log" : "info";
    default: return "log";
  }
}

function argPreview(arg) {
  if (!arg || typeof arg !== "object") return String(arg);
  switch (arg.type) {
    case "string": return arg.value ?? "";
    case "number": case "boolean": case "undefined": case "symbol": case "bigint":
      return String(arg.value);
    case "function": return "ƒ ()";
    case "object": {
      if (arg.subtype === "null") return "null";
      if (arg.subtype === "regexp") return arg.value?.description || "/.../";
      const preview = arg.preview;
      if (preview) {
        const props = preview.properties
          .slice(0, 12)
          .map((p) => `${p.name}: ${p.value ?? ""}`)
          .join(", ");
        return preview.overflow ? `{${props}, …}` : `{${props}}`;
      }
      return "{…}";
    }
    default: return String(arg.value ?? "");
  }
}

function recordConsole(tabId, b, entry) {
  const replay = replaying.get(tabId);
  if (replay) {
    const key = JSON.stringify(entry);
    const count = replay.get(key) || 0;
    if (count) {
      replay.set(key, count - 1);
      return;
    }
  }
  b.console.push(entry);
  if (b.console.length > BUFFER_CAP) b.console.splice(0, b.console.length - BUFFER_CAP);
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source?.tabId;
  if (tabId == null) return;
  const b = buf(tabId);

  switch (method) {
    case "Runtime.consoleAPICalled": {
      recordConsole(tabId, b, {
        ts: params.timestamp || Date.now(),
        level: levelOf(params.type),
        text: (params.args || []).map(argPreview).join(" "),
        url: params.stackTrace?.[0]?.url || "",
      });
      break;
    }
    case "Log.entryAdded": {
      const e = params.entry || {};
      recordConsole(tabId, b, {
        ts: e.timestamp || Date.now(),
        level: e.level === "warning" ? "warning" : e.level === "error" ? "error" : "log",
        text: e.text || "",
        url: e.url || "",
      });
      break;
    }
    case "Runtime.exceptionThrown": {
      const details = params.exceptionDetails || {};
      recordConsole(tabId, b, {
        ts: params.timestamp || Date.now(),
        level: "error",
        text: details.exception?.description || details.text || "Uncaught exception",
        url: details.url || "",
      });
      break;
    }
    case "Network.requestWillBeSent": {
      const entry = {
        requestId: params.requestId,
        method: params.request.method,
        url: params.request.url,
        type: params.type || "",
        ts: params.timestamp || Date.now(),
      };
      b.network.set(params.requestId, entry);
      b.networkOrder.push(params.requestId);
      if (b.networkOrder.length > BUFFER_CAP) {
        const dropped = b.networkOrder.splice(0, b.networkOrder.length - BUFFER_CAP);
        for (const id of dropped) b.network.delete(id);
      }
      break;
    }
    case "Network.responseReceived": {
      const entry = b.network.get(params.requestId);
      if (entry) {
        entry.status = params.response.status;
        entry.mimeType = params.response.mimeType;
      }
      break;
    }
    case "Network.loadingFailed": {
      const entry = b.network.get(params.requestId);
      if (entry) entry.error = params.errorText;
      break;
    }
    case "Page.javascriptDialogOpening": {
      const dialog = {
        type: params.type || "alert",
        message: params.message || "",
        url: params.url || "",
        defaultPrompt: params.defaultPrompt || "",
      };
      DIALOGS.set(tabId, dialog);
      for (const notify of [...(dialogWaiters.get(tabId) || [])]) notify(dialog);
      break;
    }
    case "Page.javascriptDialogClosed":
      DIALOGS.delete(tabId);
      break;
    default:
      break;
  }
});

/** The dialog the tab is showing, or null. */
export function openDialog(tabId) {
  return DIALOGS.get(tabId) || null;
}

/** Forget a dialog once it was answered (the close event follows, but a caller may act first). */
export function forgetDialog(tabId) {
  DIALOGS.delete(tabId);
}

/** Resolves with the next dialog the tab opens; cancel() stops listening. */
export function nextDialog(tabId) {
  let notify;
  const promise = new Promise((resolve) => {
    notify = resolve;
  });
  let set = dialogWaiters.get(tabId);
  if (!set) dialogWaiters.set(tabId, (set = new Set()));
  set.add(notify);
  const cancel = () => {
    set.delete(notify);
    if (!set.size && dialogWaiters.get(tabId) === set) dialogWaiters.delete(tabId);
  };
  promise.then(cancel);
  return { promise, cancel };
}

/** One phrase naming a dialog, e.g. `a confirm dialog: "Delete this?"`. */
export function describeDialog(dialog) {
  const message = dialog.message ? `: ${JSON.stringify(dialog.message)}` : "";
  switch (dialog.type) {
    case "beforeunload":
      return 'the "Leave site? Changes you made may not be saved" confirmation (the page has unsaved changes)';
    case "confirm": return `a confirm dialog${message}`;
    case "prompt":
      return `a prompt${message}${dialog.defaultPrompt ? ` (default answer ${JSON.stringify(dialog.defaultPrompt)})` : ""}`;
    default: return `an alert${message}`;
  }
}

function howToAnswer(dialog) {
  if (dialog.type === "beforeunload") {
    return 'Answer it with the dialog tool: action "dismiss" stays on the page and keeps the changes, "accept" leaves and discards them.';
  }
  if (dialog.type === "alert") return 'Close it with the dialog tool (action "accept").';
  return (
    'Answer it with the dialog tool: action "accept" (OK) or "dismiss" (Cancel)' +
    (dialog.type === "prompt" ? ', with promptText as the answer to type.' : ".")
  );
}

/** Error for a call made while a dialog is already open on the tab. */
export function dialogBlockedError(tabId, dialog) {
  return new Error(
    `tab ${tabId} is showing ${describeDialog(dialog)}. Until it is answered the page can do nothing else, ` +
      `and screenshots do not show it. ${howToAnswer(dialog)}`
  );
}

/** Error for a call during which the page opened a dialog (which is still open). */
export function dialogOpenedError(tabId, dialog) {
  return new Error(
    `this made the page in tab ${tabId} open ${describeDialog(dialog)}. It is still open and blocks the page ` +
      `until it is answered; screenshots do not show it. ${howToAnswer(dialog)}`
  );
}

/** Fail fast instead of hanging on a page that a dialog is blocking. */
export function assertNoDialog(tabId) {
  const dialog = DIALOGS.get(tabId);
  if (dialog) throw dialogBlockedError(tabId, dialog);
}

chrome.debugger.onDetach.addListener((source) => {
  const tabId = source?.tabId;
  if (tabId == null) return;
  // The tab is no longer being driven: take the cursor/glow indicator down
  // (it otherwise stays up so screenshots can show where the mouse is).
  clearAttachment(tabId);
});

export async function ensureAttached(tabId) {
  // A tool can arrive while idle cleanup is detaching this tab. Only this tab
  // waits; other sessions can continue while Chrome answers the detach.
  if (detaching.has(tabId)) await detaching.get(tabId).catch(() => {});
  if (attaching.has(tabId)) return attaching.get(tabId);
  if (ATTACHED.has(tabId)) return;
  const pending = attachAndEnable(tabId);
  attaching.set(tabId, pending);
  try {
    await pending;
  } finally {
    attaching.delete(tabId);
  }
}

async function attachAndEnable(tabId) {
  await chrome.debugger.attach({ tabId }, "1.3");
  ATTACHED.add(tabId);
  RENDERING.delete(tabId);
  SCREENCASTING.delete(tabId);
  RENDER_LEASES.delete(tabId);
  startingScreencast.delete(tabId);
  stoppingScreencast.delete(tabId);
  const replay = new Map();
  for (const entry of buf(tabId).console) {
    const key = JSON.stringify(entry);
    replay.set(key, (replay.get(key) || 0) + 1);
  }
  replaying.set(tabId, replay);
  // Best-effort domain enables: some pages (e.g. Chrome Web Store) restrict
  // parts of this, but input dispatch and screenshots still work.
  for (const [method, params] of [
    ["Runtime.enable"], ["Log.enable"], ["Page.enable"],
    ["Network.enable", { maxResourceBufferSize: 10_000_000, maxTotalBufferSize: 50_000_000 }],
    // The agent window is deliberately never focused (the user is elsewhere);
    // make the page behave as if it were, as headless-style drivers do.
    ["Emulation.setFocusEmulationEnabled", { enabled: true }],
  ]) {
    try {
      await send(tabId, method, params);
    } catch {}
  }
  replaying.delete(tabId);
}

/**
 * Keep a background tab painting at full rate, as if someone were watching it.
 * Opt-in (the agent asks for it): it costs what a visible tab costs.
 *
 * Focus emulation does not make a background tab render: a page in it paints
 * ~2 frames a second, and nothing before the debugger first attaches, so a
 * page that fetches or draws only once seen shows a skeleton, a blank chart or
 * a stalled animation, and Page.captureScreenshot can hang waiting for a
 * frame. A running screencast counts as a capture, and Chrome keeps a captured
 * tab visible and painting across navigations — without activating the tab or
 * focusing its window (checked in Chrome on openrouter.ai/rankings: 2 fps → 60
 * fps). The frames are never acked, so Chrome sends one tiny frame and stops.
 */
/**
 * Stop an active temporary screencast without awaiting (so a call that opened
 * a dialog returns immediately). If the stop fails on the same attachment while
 * nothing superseded it, restore SCREENCASTING and retry once so retained tabs
 * (such as responsive fallback tabs) do not leak an untracked capture.
 */
function stopScreencast(tabId) {
  if (!ATTACHED.has(tabId) || RENDERING.has(tabId) || (RENDER_LEASES.get(tabId)?.size || 0) > 0) return;
  SCREENCASTING.delete(tabId);
  const stop = chrome.debugger.sendCommand({ tabId }, "Page.stopScreencast");
  stoppingScreencast.set(tabId, stop);
  stop.then(
    () => {
      if (stoppingScreencast.get(tabId) === stop) stoppingScreencast.delete(tabId);
    },
    () => {
      if (stoppingScreencast.get(tabId) !== stop || !ATTACHED.has(tabId)) return;
      stoppingScreencast.delete(tabId);
      if (RENDERING.has(tabId) || (RENDER_LEASES.get(tabId)?.size || 0) > 0) {
        SCREENCASTING.add(tabId);
        return;
      }
      const retry = chrome.debugger.sendCommand({ tabId }, "Page.stopScreencast");
      stoppingScreencast.set(tabId, retry);
      retry.then(
        () => {
          if (stoppingScreencast.get(tabId) === retry) stoppingScreencast.delete(tabId);
        },
        () => {
          if (stoppingScreencast.get(tabId) !== retry || !ATTACHED.has(tabId)) return;
          stoppingScreencast.delete(tabId);
          SCREENCASTING.add(tabId);
        }
      );
    }
  );
}

/**
 * Acquire one temporary lease on the current attachment. Releasing it stops
 * the screencast once no lease or permanent keepRendering remains.
 */
function acquireRenderLease(tabId) {
  let leases = RENDER_LEASES.get(tabId);
  if (!leases) RENDER_LEASES.set(tabId, (leases = new Set()));
  const lease = Symbol();
  leases.add(lease);
  return () => {
    leases.delete(lease);
    if (RENDER_LEASES.get(tabId) === leases && leases.size === 0) {
      RENDER_LEASES.delete(tabId);
      if (SCREENCASTING.has(tabId)) stopScreencast(tabId);
    }
  };
}

/**
 * Start one underlying Page.startScreencast per tab (shared by keepRendering
 * and withRendering). Tracks the raw CDP command separately from any caller's
 * dialog race so a late-settling start after a dialog closes is stopped if no
 * lease or permanent keepRendering remains.
 */
function startScreencast(tabId) {
  stoppingScreencast.delete(tabId);
  if (SCREENCASTING.has(tabId)) return Promise.resolve();
  let pending = startingScreencast.get(tabId);
  if (!pending) {
    assertNoDialog(tabId);
    const raw = chrome.debugger.sendCommand({ tabId }, "Page.startScreencast", SCREENCAST_OPTS);
    pending = raw
      .then(() => {
        if (startingScreencast.get(tabId) !== pending || !ATTACHED.has(tabId)) return;
        const wanted = RENDERING.has(tabId) || (RENDER_LEASES.get(tabId)?.size || 0) > 0;
        if (wanted) SCREENCASTING.add(tabId);
        else stopScreencast(tabId);
      })
      .finally(() => {
        if (startingScreencast.get(tabId) === pending) startingScreencast.delete(tabId);
      });
    // Callers may abort early on a dialog; prevent an unhandled rejection if
    // the underlying command fails later.
    pending.catch(() => {});
    startingScreencast.set(tabId, pending);
  }
  return raceDialog(tabId, pending);
}

export async function keepRendering(tabId) {
  await ensureAttached(tabId);
  if (RENDERING.has(tabId)) return;
  // Hold a lease across the shared start so a concurrent withRendering exit
  // cannot stop the screencast before RENDERING is marked permanent.
  const release = acquireRenderLease(tabId);
  try {
    await startScreencast(tabId);
    if (!ATTACHED.has(tabId)) return;
    RENDERING.add(tabId);
    retainDebugger(tabId);
  } finally {
    release();
  }
}

/**
 * Run `fn` with the tab's compositor awake at full rate, then stop the
 * screencast once no call needs it (unless keepRendering opted the tab in
 * permanently). Unlike keepRendering this does not retain the debugger, so the
 * tab still detaches after idle and costs nothing between calls.
 *
 * Without an active capture, Chrome throttles a background tab's compositor to
 * ~1 Hz (and can stall it altogether after a navigation or debugger detach):
 * each mouseMoved in a human glide waits ~1s, smooth scroll gestures crawl,
 * and Page.captureScreenshot can sit for 30s+ waiting for a frame. A temporary
 * screencast lifts that throttle for the call alone.
 */
export async function withRendering(tabId, fn) {
  return withDebugger(tabId, async (tid) => {
    if (RENDERING.has(tid)) return fn(tid);
    const release = acquireRenderLease(tid);
    try {
      try {
        await startScreencast(tid);
      } catch (err) {
        if (openDialog(tid)) throw err;
      }
      return await fn(tid);
    } finally {
      release();
    }
  });
}

async function raceDialog(tabId, command) {
  assertNoDialog(tabId);
  const opened = nextDialog(tabId);
  command.catch(() => {}); // still settles after a dialog wins the race; nobody awaits it then
  try {
    return await Promise.race([
      command,
      opened.promise.then((dialog) => {
        throw dialogOpenedError(tabId, dialog);
      }),
    ]);
  } finally {
    opened.cancel();
  }
}

/**
 * One CDP command. A page showing a dialog answers nothing until it is closed,
 * so a call into it fails at once instead of hanging, and a command that makes
 * the page open one (a click on a "Delete" button, javascript_execute calling
 * confirm()) returns as soon as it opens rather than when someone answers it.
 */
export async function send(tabId, method, params) {
  if (method === "Page.handleJavaScriptDialog") return chrome.debugger.sendCommand({ tabId }, method, params);
  assertNoDialog(tabId);
  return raceDialog(tabId, chrome.debugger.sendCommand({ tabId }, method, params));
}

export async function withDebugger(tabId, fn) {
  await ensureAttached(tabId);
  return fn(tabId);
}
