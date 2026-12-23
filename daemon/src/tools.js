import { z } from "zod";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { STORE_EXTENSION_ID } from "./store.js";
import { compareVersions } from "./updates.js";

/** The first extension that clicks an element by ref or selector. */
export const CLICK_BY_REF_SINCE = "0.2.16";
const ON_ELEMENT = new Set(["left_click", "right_click", "middle_click", "double_click", "triple_click", "mouse_move"]);

/**
 * A click by element sent to an extension that predates it would click at
 * x ?? 0, y ?? 0, the page's top-left corner, since an older computer() ignores
 * ref. Chrome updates the extension from the Web Store on its own schedule, so
 * a new daemon meets an old extension for a while: refuse there instead.
 */
export function clickByRefRefusal(tool, args, extensionVersion) {
  if (tool !== "computer" || !ON_ELEMENT.has(args?.action) || (!args.ref && !args.selector)) return null;
  if (extensionVersion && compareVersions(extensionVersion, CLICK_BY_REF_SINCE) >= 0) return null;
  return (
    `This TaskWindow extension (${extensionVersion ? `v${extensionVersion}` : "version unknown"}) clicks by x,y only; clicking by ref needs v${CLICK_BY_REF_SINCE}, ` +
    "which Chrome installs from the Web Store on its own. Until then take a screenshot and click at x,y."
  );
}

/** The first extension that waits for a Promise javascript_execute's script returns. */
export const AWAITS_RETURNED_PROMISE_SINCE = "0.2.19";

/**
 * An older extension reports a Promise the script returned as {} instead of
 * waiting for it, and that reads as a real, empty answer. The daemon cannot
 * tell the two apart, so until the Web Store update arrives every {} from such
 * an extension says what it may be and how to get the value.
 */
export function unawaitedPromiseNote(tool, args, result, extensionVersion) {
  if (tool !== "javascript_execute" || args?.awaitPromise === false) return null;
  if (extensionVersion && compareVersions(extensionVersion, AWAITS_RETURNED_PROMISE_SINCE) >= 0) return null;
  const value = result?.data?.result;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length) return null;
  return (
    `Note: if the script returned a Promise (an async function call, fetch(...).then(...), new Promise(...)), this {} is the Promise, not its value. ` +
    `This TaskWindow extension (${extensionVersion ? `v${extensionVersion}` : "version unknown"}) does not wait for one; v${AWAITS_RETURNED_PROMISE_SINCE} does, ` +
    "and Chrome installs it from the Web Store on its own. Until then put a top-level await in front of the expression, e.g. `await fetch(url).then(r => r.status)`."
  );
}

/** The first extension that keeps its tools off extension pages itself. */
export const REFUSES_EXTENSION_PAGES_SINCE = "0.2.20";
// Any chain of schemes ending in chrome-extension: (blob:, view-source:), so
// an address that merely mentions one further in stays a web page.
const EXTENSION_PAGE = /^(?:[a-z][a-z0-9+.-]*:)*chrome-extension:/i;
const EXTENSION_PAGES_OFF_LIMITS =
  "Extension pages are off limits: TaskWindow tools do not open or act on a browser extension's own pages (chrome-extension://...), TaskWindow's included.";
const OPENS_A_URL = new Set(["tabs_create", "navigate", "set_viewport"]);

/**
 * TaskWindow's own pages (settings, popover) run with the extension's rights,
 * so a tool acting on one would be acting as the extension. The extension
 * refuses them itself from REFUSES_EXTENSION_PAGES_SINCE on; refusing the
 * address here as well covers an older one until Chrome updates it.
 */
export function extensionPageRefusal(tool, args) {
  if (!OPENS_A_URL.has(tool) || typeof args?.url !== "string") return null;
  return EXTENSION_PAGE.test(args.url.trim()) ? EXTENSION_PAGES_OFF_LIMITS : null;
}

/**
 * The other half for an older extension: its javascript_execute runs on
 * whatever page the tab shows, so the check travels in front of the script and
 * runs in the page itself. On one line, so error line numbers still match the
 * caller's script. A version that is not plain x.y.z compares as equal to
 * anything, so it is taken as older: the check costs a page nothing.
 */
export function guardExtensionPages(tool, args, extensionVersion) {
  if (tool !== "javascript_execute" || typeof args?.code !== "string") return args;
  const checksItself = /^\d+\.\d+\.\d+$/.test(String(extensionVersion)) && compareVersions(extensionVersion, REFUSES_EXTENSION_PAGES_SINCE) >= 0;
  if (checksItself) return args;
  const check = `if (/^chrome-extension:/.test(location.origin)) throw new Error(${JSON.stringify(EXTENSION_PAGES_OFF_LIMITS)});`;
  return { ...args, code: `${check} ${args.code}` };
}

/** What goes to the extension for a call, or a refusal thrown before anything is sent. */
function prepareCall(tool, args, extensionVersion) {
  const refusal = clickByRefRefusal(tool, args, extensionVersion) || extensionPageRefusal(tool, args);
  if (refusal) throw new Error(refusal);
  return guardExtensionPages(tool, args, extensionVersion);
}

const tabId = z.number().int().describe("Tab ID from tabs_list. Defaults to the active tab in your session's task groups.");

// Injected into every browser tool below (see toolDefs) rather than spread by
// hand into each schema: one missed spread made read_network_requests
// uncallable in v0.2.0.
const sessionToken = z
  .string()
  .optional()
  .describe(
    "Session token returned by tabs_create — pass it in every browser tool call so the call acts only on your session's tabs (sessions are isolated from each other). Every result restates it as a trailing \"session: ...\" line, so the latest one is always at hand."
  );

// Opt-in: it costs what a visible tab costs, so only when the page needs it.
const render = z
  .boolean()
  .optional()
  .describe(
    "Keep this tab painting at full rate while it stays in the background, as if someone were watching it. Off by default: a background " +
      "tab paints barely at all, which most pages don't mind. Some only fetch or draw once seen, so turn this on if you suspect the page " +
      "needs a viewer: skeleton placeholders or spinners that never resolve, a chart area that stays empty, an animation stuck mid-way, " +
      "or a screenshot that times out. On a page already showing that, reload with render: true. It stays on for the tab, across " +
      "navigations. This keeps Chrome's debugging banner visible until the tab closes. The tab is still never made active and never takes focus."
  );

// A page with unsaved changes holds a navigation behind "Leave site?".
const onUnsaved = z
  .enum(["keep", "discard"])
  .optional()
  .describe(
    'What to do if the page has unsaved changes and asks "Leave site?" first. "keep" (default): stay, so nothing is lost; ' +
      'the call returns "Blocked" and the tab is left as it was. "discard": leave and throw the changes away. ' +
      "Only discard once you know the changes don't matter (e.g. you saved them, or they were a test)."
  );

// Result contract with the extension: {text?, image?: {data, mimeType}, data?}.
// The MCP layer turns `image` into an image content block and everything else
// into text blocks.

const rawDefs = [
  {
    name: "taskwindow_status",
    description:
      "Check whether the local TaskWindow daemon and Chrome extension are ready. Call this when browser tools report a connection problem; it returns the exact recovery action without requiring the extension.",
    inputSchema: {},
    local: true,
  },
  {
    name: "tabs_list",
    description:
      "List the tabs in your session (id, title, URL, active state) — by default only the tabs it created, grouped by task. Pass the sessionToken returned by tabs_create.",
    inputSchema: {},
    timeoutMs: 10_000,
  },
  {
    name: "tabs_create",
    description:
      "Open a new tab in your session's task group (in the agent's own window). The tab opens in the background: it never becomes " +
      "the active tab and never takes focus, so the user's window, tab and app stay as they are. On your first call, pass a short \"task\" name for " +
      "the whole job the user gave you (defaults to the URL's host if omitted) and \"longRunning\" (defaults to false, closing after an hour idle); " +
      "the result returns a sessionToken — pass it as \"sessionToken\" in every subsequent browser tool call; concurrent " +
      "agents' sessions never share tabs. You get one group per session and it holds every tab of the job, however many sub-tasks that spans: " +
      "later calls omit \"task\" (a name passed anyway is ignored, not a second group). Don't open a second tab for a page you already have: " +
      "use reload or navigate on the existing tab (see tabs_list).",
    inputSchema: {
      url: z.string().url().describe("URL to open (include the scheme, e.g. https://...)"),
      task: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Name for your session\'s tab group: the whole job the user asked for, NOT the page you are about to open or the sub-task in front of you — one word if possible, two at most (e.g. "Research" or "Research competitors"). Read once, on your first call (defaults to the URL\'s host if omitted); afterwards omit it, since every tab of this session joins that one group.'
        ),
      longRunning: z
        .boolean()
        .optional()
        .describe(
          "Might this job need more than an hour to complete? Pass on the first call of your session (defaults to false if omitted). false: the group closes itself (tabs and all) once idle for an hour. true: it stays until unused for 30 days. To change your group's answer later, pass this on its own — passed alongside a \"task\", it is ignored with the name."
        ),
      sessionToken: z
        .string()
        .optional()
        .describe("Your existing session token from an earlier tabs_create, to keep using that session's groups. Omit on your first call — a fresh token is minted and returned."),
      render,
    },
    timeoutMs: 15_000,
  },
  {
    name: "tabs_close",
    description: "Close a tab.",
    inputSchema: { tabId },
    timeoutMs: 10_000,
  },
  {
    name: "navigate",
    description:
      "Navigate a tab to a URL. Waits (up to 10s) for the load event, then returns the tab's URL and title. " +
      "If the page has unsaved changes it answers \"Blocked\" instead of leaving (see onUnsaved).",
    inputSchema: { url: z.string().url(), tabId: tabId.optional(), render, onUnsaved },
    timeoutMs: 30_000,
  },
  {
    name: "reload",
    description:
      "Reload a tab in place, like the browser's reload button, and wait (up to 10s) for the load event. " +
      "Use this — not tabs_create — to refresh a page you already have open. " +
      "If the page has unsaved changes it answers \"Blocked\" instead of reloading (see onUnsaved).",
    inputSchema: {
      tabId: tabId.optional(),
      bypassCache: z.boolean().optional().describe("Skip the HTTP cache, like a hard reload (default false)"),
      render,
      onUnsaved,
    },
    timeoutMs: 30_000,
  },
  {
    name: "dialog",
    description:
      "Answer the dialog a page is showing: an alert, a confirm, a prompt, or the \"Leave site? Changes you made may not be saved\" " +
      "confirmation. Chrome draws these outside the page, so screenshots never show them, and the page can do nothing until one is " +
      "answered. You need this when a tool result says a dialog opened or is blocking the tab (tabs_list marks such tabs too). " +
      "accept = OK / Leave; dismiss = Cancel / Stay. Dismiss is the safe answer when unsure: it never discards work or confirms an action.",
    inputSchema: {
      action: z.enum(["accept", "dismiss"]),
      promptText: z.string().optional().describe("For a prompt dialog with action accept: the text to answer with"),
      tabId: tabId.optional(),
    },
    timeoutMs: 20_000,
  },
  {
    name: "computer",
    description:
      "Screenshot and low-level mouse/keyboard control of a tab via the Chrome DevTools Protocol. " +
      "Actions: screenshot (PNG of the viewport, or full page with fullPage), left_click / right_click / " +
      "middle_click / double_click / triple_click (at x,y read off a screenshot; see ref for models that cannot see screenshots), " +
      "type (text into the focused element), " +
      "key (named key press, e.g. Enter, Tab, Escape, ArrowLeft, Backspace), scroll (by dx/dy pixels), " +
      "mouse_move, wait, idle. Screenshots are in CSS pixels (1 image pixel = 1 coordinate unit, on any display density), so " +
      "read x,y straight off the last screenshot. " +
      "Clicks, scrolls, typing and mouse_move are human by default: the pointer moves along a real path, scrolls arrive " +
      "as a real wheel gesture, and text as real per-key events. That is what lazy-loading lists, infinite scroll, " +
      "hover-revealed menus and type-ahead inputs are waiting for — they ignore a single jumbo scroll delta, a teleported " +
      "cursor and insertText. It costs a few hundred ms per action; pass human:false for one instant synthetic event when " +
      "speed matters more than realism. A native <select> opens a browser menu that clicks and keys cannot drive: " +
      "set it with form_input. A scroll result reports how far the content actually moved, which on an infinite list " +
      "can be less than asked. NOTE: while attached, Chrome shows a " +
      '"TaskWindow started debugging this browser" infobar. Ordinary tabs disconnect after 10 seconds with no running browser calls; rendering and emulated-viewport tabs stay connected.',
    inputSchema: {
      action: z.enum([
        "screenshot", "left_click", "right_click", "middle_click", "double_click", "triple_click",
        "type", "key", "scroll", "mouse_move", "wait", "idle",
      ]),
      tabId: tabId.optional(),
      x: z.number().int().optional().describe("X coordinate in viewport pixels (clicks, scroll origin, mouse_move)"),
      y: z.number().int().optional().describe("Y coordinate in viewport pixels"),
      ref: z
        .string()
        .optional()
        .describe(
          "Only for a model that cannot see screenshots: such a model reads the page with read_page or find and clicks an element by the ref they give it (e.g. e42), in place of x,y. If you can see screenshots, click at x,y on one as usual and leave this out. Clicks the element's centre, scrolling it into view; refused when something covers it."
        ),
      selector: z.string().optional().describe("For clicks and mouse_move: a CSS selector, as a fallback when no ref is available"),
      text: z.string().optional().describe('Text for the "type" action'),
      key: z.string().optional().describe('Key name for the "key" action, e.g. "Enter", "a", "ArrowDown"'),
      dx: z.number().int().optional().describe("Horizontal scroll delta in pixels"),
      dy: z
        .number()
        .int()
        .optional()
        .describe(
          'Vertical scroll delta in pixels (positive scrolls down). For "idle", the amplitude of the scroll jiggle, which is scrolled back so the page ends at the same offset.'
        ),
      human: z
        .boolean()
        .default(true)
        .describe(
          "Perform the action the way a hand would: a curved, decelerating pointer path with overshoot and a dwell before the press, which lands a few pixels off x,y but always on the same element (exactly on x,y where the spot matters: sliders, canvases, text boxes holding text); a scroll split into uneven wheel bursts so every intermediate position fires; per-character key events instead of a bulk insert. Default true; false sends one instant synthetic event."
        ),
      targetWidth: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "With human on (the default), the width in pixels of the thing being clicked. Fitts's Law uses it to pick the approach speed — a wide button is caught first time, a small one is approached carefully. Default 24."
        ),
      ms: z.number().int().min(0).max(10_000).optional().describe('Milliseconds for the "wait" action (max 10000)'),
      fullPage: z.boolean().optional().describe('For "screenshot": capture the whole scrollable page instead of the viewport'),
      save_to_disk: z
        .boolean()
        .optional()
        .describe(
          'For "screenshot": also write the PNG to a local file and return its path in the result, so it can be read, attached or handed to other tools. Default false.'
        ),
    },
    timeoutMs: 30_000,
  },
  {
    name: "set_viewport",
    description:
      "Open a responsive view: a harness tab in the current task's tab group rendering the current page in one fixed-size iframe per viewport (media queries, vw/vh and touch resolve exactly per frame; several breakpoints side by side). " +
      "Sites that refuse framing automatically fall back to a dedicated emulated tab per viewport. Only this session's own tabs are affected — the user's tabs, windows and other sessions' groups are untouched. " +
      "Calling it again reuses the same tabs: it re-points them at the new url or viewports rather than opening more, so iterating on a design costs no extra tabs. " +
      "Each result reports the page's own innerWidth (trust it over screenshots). Typical flow: set_viewport, computer screenshot / read_page on the returned tabIds, then set_viewport with no arguments to close. " +
      "Note: frames may render logged out on cookie-partitioned sites — the emulated-tab fallback has full cookies. A file:// page needs \"Allow access to file URLs\" on the extension to frame at all; without it every viewport uses the emulated tab and the result says so.",
    inputSchema: {
      viewports: z.array(z.object({
        width: z.number().int().min(200).max(4000),
        height: z.number().int().min(200).max(4000),
      })).min(1).max(4).optional().describe("Sizes to render side by side, e.g. [{\"width\":390,\"height\":844},{\"width\":1280,\"height\":800}]. Omit to close the responsive view."),
      url: z.string().url().optional().describe("Page to render (defaults to the current tab's URL)"),
      tabId: tabId.optional(),
    },
    timeoutMs: 30_000,
  },
  {
    name: "read_page",
    description:
      "Structured accessibility-style snapshot of the page: a text tree of interactive elements and content, " +
      "each labelled with a ref (e.g. e42) you can pass to form_input and file_upload (and to computer clicks, for a model that cannot see screenshots). Cheaper and more reliable " +
      "than a screenshot for forms and navigation. A same-origin iframe is read as part of the page; a cross-origin one is a single iframe line.",
    inputSchema: { tabId: tabId.optional() },
    timeoutMs: 20_000,
  },
  {
    name: "find",
    description:
      "Find elements on the page matching a query (matches role, accessible name and visible text, case-insensitive). " +
      "Returns matching refs plus enough context to pick between them.",
    inputSchema: { query: z.string().min(1), tabId: tabId.optional() },
    timeoutMs: 20_000,
  },
  {
    name: "get_page_text",
    description: "Extract the page's visible text content (like copy-pasting the page body), same-origin iframes included.",
    inputSchema: {
      tabId: tabId.optional(),
      maxLength: z.number().int().min(100).max(500_000).optional().describe("Truncate output to this many characters (default 50000)"),
    },
    timeoutMs: 20_000,
  },
  {
    name: "form_input",
    description:
      "Fill a form field: text inputs, textareas, checkboxes, radios, <select>s and contenteditable elements. " +
      "Targets the element by ref (from read_page/find) or a CSS selector; both reach into same-origin iframes.",
    inputSchema: {
      value: z.union([z.string(), z.number(), z.boolean()]).describe("Value to set. For checkboxes/radios use true/false; for selects use the option value or visible text."),
      ref: z.string().optional().describe("Element ref from read_page/find (e.g. e42)"),
      selector: z.string().optional().describe("CSS selector as fallback when no ref is available"),
      clear: z.boolean().optional().describe("Clear the field before typing (default true for text fields)"),
      tabId: tabId.optional(),
    },
    timeoutMs: 20_000,
  },
  {
    name: "file_upload",
    description:
      "Attach local file content to a file input (<input type=file>). The file bytes are transferred through the " +
      "daemon; target the input by ref or CSS selector, also inside a same-origin iframe.",
    inputSchema: {
      files: z.array(z.object({
        name: z.string().describe("File name (shown to the site)"),
        mimeType: z.string().optional().describe("MIME type, e.g. application/pdf"),
        data: z.string().describe("File content, base64-encoded"),
      })).min(1).max(10),
      ref: z.string().optional(),
      selector: z.string().optional(),
      tabId: tabId.optional(),
    },
    timeoutMs: 60_000,
  },
  {
    name: "upload_image",
    description:
      "Push an image into the page: sets it on a file input if the target is one, otherwise dispatches a paste " +
      "(and drop) event with the image on the target element or the currently focused element — works with most " +
      "rich-text/chat editors.",
    inputSchema: {
      data: z.string().describe("Image content, base64-encoded"),
      mimeType: z.string().optional().describe("Image MIME type (default image/png)"),
      name: z.string().optional().describe("File name to present (default image.png)"),
      ref: z.string().optional(),
      selector: z.string().optional(),
      tabId: tabId.optional(),
    },
    timeoutMs: 30_000,
  },
  {
    name: "javascript_execute",
    description:
      "Run JavaScript in the page's main world (same context as the site's own scripts) and return the result. " +
      "Evaluated over the DevTools protocol, so the page's Content Security Policy does not block it. " +
      "The final expression's value is returned if JSON-serializable. Use sparingly — prefer read_page/find/form_input.",
    inputSchema: {
      code: z.string().describe("JavaScript source to evaluate, e.g. \"document.title\""),
      awaitPromise: z.boolean().optional().describe("Wait for a returned Promise to settle (default true)"),
      tabId: tabId.optional(),
    },
    timeoutMs: 30_000,
  },
  {
    name: "read_console_messages",
    description:
      "Read console output (console.*, errors, warnings) captured from the tab. Capture is CDP-based, so it covers " +
      "messages emitted while TaskWindow is attached. Capture pauses after 10 seconds with no running browser calls; " +
      "previously captured messages are kept. For continuous capture, reload with render:true (keeps Chrome's debugging banner visible).",
    inputSchema: {
      tabId: tabId.optional(),
      pattern: z.string().optional().describe("Only messages matching this regular expression"),
      level: z.enum(["log", "info", "warning", "error"]).optional().describe("Minimum severity to include"),
      limit: z.number().int().min(1).max(1000).optional().describe("Max messages to return (default 200, newest last)"),
    },
    timeoutMs: 20_000,
  },
  {
    name: "read_network_requests",
    description:
      "Read network requests observed in the tab while TaskWindow was attached: method, URL, status, type and size. " +
      "Capture pauses after 10 seconds with no running browser calls; previously captured requests are kept. " +
      "Navigate or reload to capture a fresh load; for continuous capture, reload with render:true (keeps Chrome's debugging banner visible).",
    inputSchema: {
      tabId: tabId.optional(),
      pattern: z.string().optional().describe("Only requests whose URL matches this regular expression"),
      limit: z.number().int().min(1).max(1000).optional().describe("Max requests to return (default 200, newest last)"),
    },
    timeoutMs: 20_000,
  },
  {
    name: "browser_batch",
    description:
      "Run several browser tool calls in one round trip, in order, on the same tab context. Aborts on the first " +
      "failing step. Each step is {tool, params} where tool is any TaskWindow browser tool except browser_batch. " +
      "Tip: a common batch is navigate followed by a computer wait then read_page.",
    inputSchema: {
      steps: z.array(z.object({
        tool: z.string(),
        params: z.record(z.any()).optional().default({}),
      })).min(1).max(20),
    },
    timeoutMs: 300_000,
  },
  {
    name: "gif_record",
    description:
      "Record a GIF of the tab for `duration` seconds (captures CDP screenshots at `fps` and encodes GIF89a in an " +
      "offscreen document). Returns the GIF as base64. Use to document a multi-step interaction.",
    inputSchema: {
      tabId: tabId.optional(),
      duration: z.number().min(0.5).max(30).describe("Seconds to record (max 30)"),
      fps: z.number().min(1).max(10).optional().describe("Frames per second (default 5)"),
      maxWidth: z.number().int().min(100).max(1280).optional().describe("Downscale frames to at most this width (default 800)"),
    },
    timeoutMs: 180_000,
  },
  {
    name: "shortcuts_list",
    description: "List the extension-defined shortcut macros (named sequences of tool actions).",
    inputSchema: {},
    noSession: true, // reads the macro registry, never a tab
    timeoutMs: 10_000,
  },
  {
    name: "shortcuts_execute",
    description: "Run a shortcut macro defined in the extension and return each action's result.",
    inputSchema: { name: z.string().min(1) },
    timeoutMs: 120_000,
  },
];

/**
 * Every tool that reaches a tab is session-scoped, so `sessionToken` is added
 * here instead of being spread by hand into each schema — a tool whose handler
 * scopes by session but whose schema omitted the param is uncallable, which is
 * how read_network_requests shipped broken in v0.2.0. A tool that never touches
 * a tab opts out with `noSession`; a tool that declares its own sessionToken
 * (tabs_create's has different semantics) keeps it.
 */
const toolDefs = rawDefs.map((def) => {
  const shape = def.local || def.noSession ? def.inputSchema : { sessionToken, ...def.inputSchema };
  return { ...def, inputSchema: Object.fromEntries(Object.entries(shape).map(([key, field]) => [key, acceptStringScalars(field)])) };
});

/**
 * Models sometimes send a scalar as a string (`human: "true"`, `x: "120"`), and
 * a strict schema fails the whole call over it. Every top-level boolean and
 * number param accepts the unambiguous spellings; anything else still fails.
 */
function acceptStringScalars(field) {
  let base = field;
  while (base instanceof z.ZodOptional || base instanceof z.ZodDefault) base = base._def.innerType;
  if (base instanceof z.ZodBoolean) {
    return z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), field);
  }
  if (base instanceof z.ZodNumber) {
    return z.preprocess((v) => (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : v), field);
  }
  return field;
}

const toolNames = new Set(toolDefs.filter((tool) => !tool.local).map((tool) => tool.name));

function toMcpResult(result) {
  const content = [];
  if (result && typeof result === "object" && result.image) {
    content.push({
      type: "image",
      data: result.image.data,
      mimeType: result.image.mimeType || "image/png",
    });
  }
  let text;
  if (result && typeof result === "object") {
    if (typeof result.text === "string") text = result.text;
    else if ("data" in result) text = JSON.stringify(result.data, null, 2);
    else text = JSON.stringify(result, null, 2);
  } else {
    text = String(result);
  }
  content.push({ type: "text", text });
  return { content };
}

// Only single, tab-scoped operations. Shortcuts and batches schedule subsequent
// operations beyond the authorizing client's per-request revocation check.
const SESSION_TOOLS = new Set([
  "tabs_create", "tabs_list", "tabs_close", "navigate", "reload", "read_page",
  "find", "get_page_text", "form_input", "computer", "dialog",
]);

export function registerTools(server, { bridge, version, updates = null, logger = console, scope = null }) {
  const connection = bridge.connectionId;
  const notice = () =>
    updates?.notice({
      extensionVersion: bridge.lastHello?.version || null,
      extensionStore: bridge.lastHello?.id === STORE_EXTENSION_ID,
    }) ?? null;
  for (const def of toolDefs) {
    if (scope && !SESSION_TOOLS.has(def.name)) continue;
    const inputSchema = { ...def.inputSchema };
    if (scope) {
      delete inputSchema.sessionToken;
      delete inputSchema.save_to_disk;
      delete inputSchema.human;
    }
    // Said where an agent looks when the browser seems wrong: errors, and the
    // two calls that show or open a session's tabs.
    const warnContention = (mcp) => {
      const warning = mcp.isError || def.name === "tabs_list" || def.name === "tabs_create" ? bridge.contention : null;
      if (warning) mcp.content.push({ type: "text", text: warning });
      return mcp;
    };
    server.registerTool(def.name, { description: def.description, inputSchema }, async (args) => {
      try {
        // The sessionToken is stated once, in the first tabs_create result, and
        // the session it names is meant to run for a whole job — so it is
        // exactly the detail an agent loses to context compaction. A later
        // tabs_create without it is a different session: it opens a second tab
        // group instead of joining the one the job already has. Restating it on
        // every session-scoped answer keeps it in recent context, whatever the
        // agent has forgotten. tabs_create names it in its own text already.
        const echoSession = (mcp) => {
          const token = args.sessionToken;
          if (mcp.isError || def.name === "tabs_create" || typeof token !== "string" || !token.trim()) return mcp;
          mcp.content.push({ type: "text", text: `session: ${token}` });
          return mcp;
        };
        if (def.local) {
          const connected = bridge.connected;
          return toMcpResult({
            data: {
              daemon: "running",
              daemonVersion: version,
              latestVersion: updates?.latest ?? null,
              extensionConnected: connected,
              extensionVersion: bridge.lastHello?.version || null,
              recovery:
                bridge.contention ??
                (connected
                  ? null
                  : "Open Chrome and enable TaskWindow. If it remains disconnected, run `taskwindow doctor`, then `taskwindow pair`."),
              update: notice(),
            },
          });
        }
        if (scope) {
          if (args.url !== undefined && !["https:", "http:"].includes(new URL(args.url).protocol)) {
            throw new Error("Shared sessions can open HTTP and HTTPS pages only");
          }
          if (def.name === "computer" && args.action === "idle") {
            throw new Error("Send one browser action at a time in a shared session");
          }
          if (connection !== bridge.connectionId) throw new Error("The Chrome connection changed. Request approval again.");
          const result = await bridge.sendTool("session_tool", { name: def.name, args, scope }, def.timeoutMs);
          if (def.name === "tabs_create") {
            return toMcpResult({ text: `opened tab ${result.data.id} in this session` });
          }
          return toMcpResult(result);
        }
        if (def.name === "browser_batch") return warnContention(echoSession(await runBatch(args, bridge, logger)));
        // save_to_disk is a daemon-side concern: the extension has no disk
        // access, so it is stripped here and applied to the returned image.
        const { save_to_disk, ...forwardedArgs } = args;
        // A first tabs_create has no token yet; mint it here rather than in the
        // extension so a call that times out on the way back can still name
        // it. The retry with that token (same task and url) then gets the tab
        // the first call opened, not a second tab in a second group.
        if (def.name === "tabs_create" && !forwardedArgs.sessionToken) forwardedArgs.sessionToken = randomUUID();
        const sentArgs = prepareCall(def.name, forwardedArgs, bridge.lastHello?.version);
        let result;
        try {
          result = await bridge.sendTool(def.name, sentArgs, def.timeoutMs);
        } catch (err) {
          if (err.code !== "TIMEOUT") throw err;
          throw new Error(`${err.message}. ${timeoutAdvice(def.name, forwardedArgs)}`);
        }
        const promiseNote = unawaitedPromiseNote(def.name, forwardedArgs, result, bridge.lastHello?.version);
        if (promiseNote) result.text = `{}\n${promiseNote}`;
        if (save_to_disk && result?.image) {
          try {
            const savedPath = await saveImageToDisk(result.image);
            result.text = `${result.text || "image"}\nSaved to: ${savedPath}`;
          } catch (err) {
            logger.error(`[mcp] save_to_disk failed:`, err.message);
            result.text = `${result.text || "image"}\nError saving to disk: ${err.message}`;
          }
        }
        const mcp = toMcpResult(result);
        // tabs_create is the first call of every agent session, so a newer
        // release (or a stale extension) is mentioned once per session, here,
        // instead of on every response.
        if (def.name === "tabs_create") {
          const line = notice();
          if (line) mcp.content.push({ type: "text", text: line });
        }
        return warnContention(echoSession(mcp));
      } catch (err) {
        logger.error(`[mcp] ${def.name} failed:`, err.message);
        return warnContention({ content: [{ type: "text", text: `Error: ${err.message}` }], isError: true });
      }
    });
  }
}

/**
 * What to do after the extension missed a tool's deadline. Chrome is slow to
 * wake, not dead: the call usually completes seconds later (the daemon logs
 * it), so a blind repeat doubles whatever it did.
 */
function timeoutAdvice(tool, args) {
  if (tool === "tabs_create") {
    return (
      `The tab may still be opening. Retry this exact call with sessionToken "${args.sessionToken}" ` +
      "(same task and url): it returns the tab the first call opened instead of opening another."
    );
  }
  return "Chrome may still complete the action; check the page (screenshot or read_page) before repeating anything that has side effects.";
}

/**
 * Write an image result to the session temp dir (OS-cleaned, like Claude's
 * chrome extension does). Timestamped naming so repeat shots never overwrite.
 */
async function saveImageToDisk(image) {
  const dir = path.join(os.tmpdir(), "taskwindow-screenshots");
  await mkdir(dir, { recursive: true });
  const ext = image.mimeType === "image/jpeg" ? "jpg" : "png";
  const filePath = path.join(dir, `taskwindow-${Date.now()}-${process.pid}.${ext}`);
  await writeFile(filePath, Buffer.from(image.data, "base64"));
  return filePath;
}

async function runBatch({ steps, sessionToken }, bridge, logger) {
  const results = [];
  for (let i = 0; i < steps.length; i++) {
    const { tool, params } = steps[i];
    if (!toolNames.has(tool)) {
      return {
        content: [{ type: "text", text: `Error: step ${i + 1}: unknown tool "${tool}"` }],
        isError: true,
      };
    }
    if (tool === "browser_batch") {
      return {
        content: [{ type: "text", text: `Error: step ${i + 1}: browser_batch cannot be nested` }],
        isError: true,
      };
    }
    try {
      const def = toolDefs.find((d) => d.name === tool);
      // The same schema a direct call goes through, so a step gets its
      // defaults and coercion too, and bad params fail here, named.
      const parsed = z.object(def.inputSchema).safeParse({ ...params, sessionToken });
      if (!parsed.success) {
        throw new Error(`invalid params: ${parsed.error.issues.map((e) => `${e.message} at ${e.path.join(".") || "(root)"}`).join("; ")}`);
      }
      const result = await bridge.sendTool(tool, prepareCall(tool, parsed.data, bridge.lastHello?.version), def.timeoutMs);
      const promiseNote = unawaitedPromiseNote(tool, parsed.data, result, bridge.lastHello?.version);
      if (promiseNote) result.text = `{}\n${promiseNote}`;
      results.push({ step: i + 1, tool, ok: true, result });
    } catch (err) {
      logger.error(`[mcp] batch step ${i + 1} (${tool}) failed:`, err.message);
      const summary = results.map((r) => `${r.step}. ${r.tool}: ok`).join("\n");
      return {
        content: [{
          type: "text",
          text: `Error: batch aborted at step ${i + 1} (${tool}): ${err.message}\n` +
            `Completed steps:\n${summary || "(none)"}`,
        }],
        isError: true,
      };
    }
  }
  return toMcpResult({
    text: results
      .map((r) => {
        const body = r.result && typeof r.result.text === "string"
          ? r.result.text
          : JSON.stringify(r.result?.data ?? r.result ?? null, null, 2);
        return `${r.step}. ${r.tool}:\n${body}`;
      })
      .join("\n\n"),
    data: results.map((r) => ({ tool: r.tool, ok: true })),
  });
}

export { toolDefs };
