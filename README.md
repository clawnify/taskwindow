# TaskWindow

[![Add to Chrome](https://img.shields.io/badge/Chrome_Web_Store-Add_to_Chrome-4285F4?logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/adbfpkbjndcpjihceobeegkokblgifpe)

Let any coding agent drive your real, logged-in Chrome — the tabs you're
already signed into — without touching the windows you're working in.

```
[coding agent] --MCP--> [TaskWindow daemon] --WebSocket--> [Chrome extension] --CDP--> [your tab]
```

Works with Claude Code, Cursor, Windsurf, Codex, OpenCode, OpenClaw, Antigravity, or any
client that speaks MCP over HTTP.

## Setup (5 minutes)

Requires Node 18+ and Chrome/Chromium 116+.

```bash
npm install -g taskwindow
taskwindow install
```

The guided installer:

- shows a checkbox list of detected coding agents (choose any combination, or **None**);
- installs the background daemon as a login service;
- opens the [TaskWindow listing on the Chrome Web Store](https://chromewebstore.google.com/detail/adbfpkbjndcpjihceobeegkokblgifpe)
  and waits for a verified connection.

In Chrome, click **Add to Chrome**. That is the only click: the extension
pairs with the daemon on its own, and the installer prints `ready ✓` once
Chrome is connected. Chrome keeps the extension up to date from the store.

Installed the extension first? A setup guide opens with the two commands
above and turns green by itself as soon as the daemon is running. Coming from
the installer, nothing opens.

### Try it

Ask your agent: *"Open example.com in a new tab and take a screenshot."*

A blue tab group named after your task appears in a separate TaskWindow
window — the agents' workspace, shared by every task and every agent, and kept
open by a pinned tab no agent can close. Screenshot done. Now try:
*"Find the sign-up link and read the page's headings."*

### Repair and advanced commands

```bash
taskwindow update              # update daemon + extension to the latest release, no clicks
taskwindow doctor              # diagnose daemon, extension, versions, and agents
taskwindow pair                # create a manual one-time pairing code
taskwindow install             # re-run first-time setup; reopens the store listing if the extension is missing
taskwindow install --claude    # add Claude Code without repeating setup
taskwindow install --codex     # add Codex without repeating setup
taskwindow install --cursor    # add Cursor without repeating setup
taskwindow install --opencode    # add OpenCode without repeating setup
taskwindow install --openclaw    # add OpenClaw without repeating setup
taskwindow install --antigravity # add Antigravity without repeating setup
```

The OpenClaw option requires the `openclaw` CLI on PATH and saves the server
as `mcp.servers.taskwindow` in the config that CLI uses (`OPENCLAW_CONFIG_PATH`
and `OPENCLAW_STATE_DIR` are respected). A running Gateway picks it up without
a restart. The Gateway has to run on the same machine as Chrome, since the
daemon only listens on 127.0.0.1. `openclaw mcp doctor` warns that the
Authorization header holds a literal token. That is expected: OpenClaw headers
cannot read a file, and the token only opens the local daemon.

The Codex option requires the `codex` CLI on PATH. It configures the shared
user-level MCP connection; restart Codex after registration to load the tools.
If you use `CODEX_HOME`, that directory is respected.

The Antigravity option writes `~/.gemini/config/mcp_config.json`, which is
shared by Antigravity CLI (`agy`), Antigravity IDE, and Antigravity 2.0, and
does not require `agy` on PATH.

When a newer release exists, agents are told once per session (in the
`tabs_create` result and in `taskwindow_status`) to ask you before running
`taskwindow update`. The daemon learns this by asking the npm registry for the
package's latest version at most once a day; create `~/.taskwindow/no-update-check`
to turn that off.

An installer that manages TaskWindow for you, such as Ateam on a box, leaves a
`managed` file in `~/.taskwindow` saying how to update it. `taskwindow update`
and the login-service install stop there and print that line, rather than
installing a copy beside the managed one. `taskwindow update` also stops on a
local npm install (a project's `node_modules`, an npx cache): update those the
way you installed them.

Use `taskwindow install --no-extension` to install only the daemon and selected
agents. Developing the extension? `taskwindow install --extension <zip>` unpacks
a build into the `TaskWindow Extension` folder in your home directory for
`chrome://extensions` → **Load unpacked**, pairing through a one-time code the
installer leaves in that folder; `taskwindow update` then refreshes those files
too. Loaded unpacked before the store listing existed? Remove that copy in
`chrome://extensions` before adding the store one — two copies would keep
taking the daemon connection from each other. For another MCP client, connect to `http://127.0.0.1:9377/mcp` with
`Authorization: Bearer <token>`; the token is stored in `~/.taskwindow/token`.

A local broker such as Ateam can keep that bearer on the browser host and use
`/mcp/session/<uuid>` for a single approved session. Choose a fresh UUID for
each grant and stop forwarding when it ends. The scoped endpoint lists single
tab operations and binds every call to the session’s own Chrome group, even
when **All tabs** is enabled. Check `scopedSessions` on `/health` to confirm
both the daemon and the connected extension support it. Bind consent to that
Chrome connection by retaining its `scopedConnectionId` and sending it as
`X-TaskWindow-Connection` on each call. A changed connection requires new consent.

## What the agent gets

| Area | Tools |
|---|---|
| Status | `taskwindow_status` (daemon/extension readiness and recovery guidance) |
| Tabs | `tabs_list`, `tabs_create`, `tabs_close`, `navigate`, `reload`, `dialog` (answer an alert, confirm, prompt or "Leave site?") |
| See | `computer` (screenshot + click/type/key/scroll/idle, plus `human` mode), `read_page`, `find`, `get_page_text` |
| Act | `form_input`, `file_upload`, `upload_image`, `javascript_execute` |
| Debug | `read_console_messages`, `read_network_requests` |
| Efficiency | `browser_batch` (multi-step in one call), `gif_record`, `set_viewport` (responsive view), `shortcuts_*` |

The page tools (`read_page`, `find`, `get_page_text`, `form_input`,
`file_upload`, `upload_image` and clicks by ref) read same-origin iframes as
part of the page, so an app that shows its pages inside its own shell frame
works like any other. A cross-origin iframe stays a single `iframe` line.

## Flows: a script instead of twenty turns

A job an agent repeats, such as filling the same long form every day, does not
need a model turn per field. The agent works the page out once, writes a
script, and from then on runs the script: one turn, the same steps every time.
TaskWindow needs nothing extra for this, because a script can call the same
tools the agent does. Each call is one HTTP request to the daemon, with no
handshake before it.

```js
// node flow.mjs <sessionToken> values.json [photo.jpg]
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";

const [sessionToken, valuesFile, photo] = process.argv.slice(2);
const token = process.env.TASKWINDOW_TOKEN || readFileSync(`${homedir()}/.taskwindow/token`, "utf8").trim();

async function tool(name, args = {}) {
  const res = await fetch(`http://127.0.0.1:${process.env.TASKWINDOW_PORT || 9377}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { sessionToken, ...args } } }),
  });
  const { result, error } = await res.json();
  const text = (result?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  if (error || result?.isError) throw new Error(error?.message || text);
  return text;
}

// The page side, written once. It runs in the page; the values arrive as data, never as code.
function fill(values) {
  const now = {};
  for (const [selector, value] of Object.entries(values)) {
    const field = document.querySelector(selector);
    if (!field) { now[selector] = "no such field"; continue; }
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
    now[selector] = field.value; // read back, so the caller sees what the page kept
  }
  return now;
}

const values = JSON.parse(readFileSync(valuesFile, "utf8"));
console.log(await tool("javascript_execute", { code: `(${fill})(${JSON.stringify(values)})` }));

// A file goes from disk to the page; the model never carries its bytes.
if (photo) {
  const data = readFileSync(photo).toString("base64");
  console.log(await tool("file_upload", { selector: "input[type=file]", files: [{ name: basename(photo), data }] }));
}
```

The agent passes the script the `sessionToken` it got from `tabs_create`, so
the script acts on that session's tabs and nothing else, like the agent itself.
The script reads its own files, with its own rights. A failed tool call comes
back with `isError`, which the helper above turns into an exception, so a page
that has changed stops the script and the agent takes over with the ordinary
tools.

## Wonder: when synthetic input is not enough

Some pages ignore a perfect click. A single wheel event carrying 1600px gives
the page two `scroll` events instead of the ninety-nine a real wheel produces,
so infinite scroll never loads the next batch and lazy images stay blank. A
cursor that teleports onto a button never fires the `mouseenter` a hover menu
opens on. `Input.insertText` fires no key events at all, so a type-ahead search
box stays empty however right the text looks.

By default every `computer` click, scroll, type and `mouse_move` is performed
the way a hand does it: the pointer travels a curved, decelerating path with an overshoot and
a dwell before the press, a scroll becomes several uneven wheel gestures, and
text is typed as real per-character key events. The coordinates and deltas you
asked for are exact — the variation is in the journey, never the destination.

It costs a few hundred milliseconds per action. Pass `human: false` for one
instant synthetic event when speed matters more than realism.

There is also `action: "idle"`, which drifts the cursor around for a moment
without clicking anything; give it a `dy` and it also rocks the wheel by that
many pixels and puts it back.

The resemblance to a person is a side effect of fixing the events, not a
promise about bot detection — Bézier-curve cursors are the *labelled bot class*
in the mouse-dynamics literature, so do not build on it as camouflage.

## How the isolation works

- **Task groups & sessions**: every tab the agent creates goes into a blue tab
  group named after its task — one group per agent session, holding every tab
  of that job however many sub-tasks it spans. The first `tabs_create` names
  it (or, given no name, uses the page's host); every later tab joins it.
  The first call also says whether the job might take more than an hour
  (`longRunning`, false when left out): a group for a shorter job closes
  itself, tabs and all, once it has been idle for an hour, so finished work
  does not pile up in the window; long-running groups stay until unused for
  30 days. Sessions are isolated from each other:
  `tabs_create` returns a secret sessionToken and every browser tool call is
  scoped to that session's groups, so concurrent agents never share tabs —
  even when they pick the same task name. By default the agent can only see
  and act on tabs in its own groups — never yours. You can click a group in
  the toolbar popover to watch, and widen access in settings. Extension pages,
  those settings among them, are off limits to every tool, so that choice
  stays yours.
- **Your focus is never taken**: nothing the agent does brings a tab or window
  forward on you. Chrome's `tabs.create` makes a new tab active by default and
  `windows.create` focuses the new window by default; TaskWindow always opens
  tabs in the background, creates the agent window unfocused, and hands focus
  back if Chrome raises a window anyway. Chrome barely paints a background
  tab, which most pages don't mind; one that fetches or draws only while
  watched stays on a skeleton or an empty chart. For those the agent passes
  `render: true` to `tabs_create`, `navigate` or `reload`, and TaskWindow runs
  a one-frame DevTools screencast on the tab, which Chrome treats as a capture
  and keeps painting at full rate, without activating the tab. A background tab also takes mouse, wheel and
  keyboard input over the DevTools protocol (checked in Chrome: click, scroll
  and type all land in a tab that is not its window's active tab, and it stays
  that way), so nothing ever brings a tab forward. Clicking a group in the
  popover is the only thing that focuses the agent's window — and that is you
  asking for it.
- **Pairing**: the daemon listens on 127.0.0.1 only. Chrome stamps every
  request the store extension makes with its fixed extension id as the origin,
  which no other extension or web page can forge, so the daemon hands the
  bearer token to that origin and nothing else. An unpacked development build
  pairs with a short-lived, single-use code the installer leaves in its
  folder; manual codes are available with `taskwindow pair`.
- **Agent actions are visible**: a phantom cursor and glow show where the
  agent is acting; while it does, Chrome shows a
  *"started debugging this browser"* infobar. Ordinary tabs disconnect after
  10 seconds with no browser tool calls running, and Chrome dismisses the banner
  about five seconds later. Tabs stay open and reconnect automatically on use.
  Tabs with `render: true` and responsive fallback tabs keep their connection
  while open, since rendering and viewport emulation depend on it; those keep
  the banner visible.
- **Debug capture**: collected console messages and network requests survive
  an idle disconnect, but capture pauses while disconnected. Navigate or reload
  to capture a fresh page load. For continuous capture between calls, reload
  with `render: true`; this also keeps Chrome's debugging banner visible.

## Requirements & limits

- Chrome/Chromium 116+ (Chrome, Edge, Brave, Arc…)
- Node 18+ for the daemon
- Page tools run in the top frame; native `alert()`/`confirm()` dialogs block
  the attached tab

## Development

```bash
git clone https://github.com/clawnify/taskwindow
cd taskwindow/daemon && npm install && npm test
```

The test suite boots the daemon with a fake extension and runs a real MCP
client against it (auth, dispatch, batching, error paths).
