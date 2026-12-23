# Changelog

The section matching a release tag becomes that release's notes on GitHub, so
write these for users. Add the version's section before tagging.

## 0.2.26

### Fixed

**An agent is told when its Chrome was swapped for another one.** With
TaskWindow in two Chromes or profiles on one daemon, each takes the connection
from the other. An agent's calls then landed in whichever held it: its own tabs
came back as "Access denied", and `tabs_create` with its `sessionToken` quietly
opened a second tab group in the other Chrome, with other logins. Now a session
belongs to the Chrome its tabs are in. While another one is connected, its calls
are not sent, and the error says the Chrome connection changed and how to go on.
The session works again as soon as its own Chrome is back.

**Two Chromes competing for the daemon are named.** After two takeovers within a
minute, tool errors, `tabs_list`, `tabs_create` and `taskwindow_status`
(`recovery`) say so, and that TaskWindow should stay enabled in only one of
them. The takeovers themselves still happen.

To recognise a Chrome that reconnects, the extension now sends the daemon a
random id for its profile. It is kept in the extension's local storage and goes
only to the daemon on your machine. Until Chrome installs this version from the
Web Store, the daemon asks the connected Chrome whether it holds the session's
tabs after each takeover. One case waits for the new extension: one Chrome
quits and a different one connects afterwards, with no takeover in between.

## 0.2.25

### Changed

**A first `tabs_create` without a task name or `longRunning` now opens the
tab instead of failing.** The group is named after the page's host (or
"Browser" for a page without one) and closes after an hour idle, and the
result says what was chosen. A task name longer than two words is shortened
to its first two words, with a note, instead of being refused. Some smaller
models repeated the refused call, unchanged, until their harness stopped the
turn. A same-named group the session already holds keeps its own lifetime: a
left-out `longRunning` never shortens it.

### Fixed

**A browser call without its `sessionToken` now says so.** The error used to
tell the agent to call `tabs_create` first, which read as "your tab is gone"
even though the session existed, and some agents then stopped passing the
token altogether. It now names the missing `sessionToken` and where to find
it. `computer` also checks the session before the click target, so a click
missing both hears about the token first.

These are in the Chrome extension, which Chrome updates from the Web Store on
its own schedule (or install the attached extension zip for unpacked builds).
The daemon's tool descriptions document the new defaults.

## 0.2.24

### Fixed

**`computer` actions and screenshots no longer time out on background tabs.**
Chrome throttles a background tab's compositor to ~1 Hz (and can stall it
altogether after a navigation or debugger detach) when no capture is active,
even with focus emulation enabled. On ordinary background tabs without
`render: true`, a humanised click's pointer steps could each wait ~1 second and
exceed the 30s tool timeout, smooth scrolls crawled, and the first
`screenshot` after a background navigation or idle detach could stall for 30s+
waiting for a frame.

TaskWindow now keeps the tab's compositor awake only for the duration of a
`computer` or `gif_record` call via a temporary refcounted DevTools screencast,
stopping it as soon as the call finishes (leaving permanent `render: true` tabs
untouched and preserving idle debugger detach without ever activating the tab
or taking window focus). Humanised pointer glides, micro-dwells, fallback wheel
ticks, and idle drift also enforce wall-clock budgets — matching human typing —
so even a slow page finishes cleanly and lands on the exact target coordinates
instead of timing out.

The fix is in the Chrome extension, which Chrome updates from the Web Store on
its own schedule (or install the attached extension zip for unpacked builds).

## 0.2.23

### Added

**Antigravity support.** `taskwindow install --antigravity` (and the
interactive installer picker) detects Antigravity and registers TaskWindow in
`~/.gemini/config/mcp_config.json`, which is shared by Antigravity CLI (`agy`),
Antigravity IDE, and Antigravity 2.0, without requiring `agy` on `PATH`.
Existing servers, per-server settings (such as `enabledTools`), symlinks, and
JSONC comments/trailing commas are handled safely; `taskwindow doctor` reports
status and `taskwindow uninstall` removes the entry.

Only the daemon changed. The Chrome extension needs no update.

## 0.2.22

### Fixed

**`taskwindow update` leaves a managed install alone.** An installer that runs
TaskWindow for you, such as Ateam on a box, leaves a `managed` file in
`~/.taskwindow` saying how to update it. `taskwindow update`, and an install
that would set up the login service, now stop and print that line. Before, on
such a box, `update` installed a second copy that the running daemon never
used and wrote a login service the box could not start.

**`taskwindow update` only updates a global install.** On a copy in a
project's `node_modules`, an npx cache or another installer's folder, it says
to update it the way it was installed, instead of adding a global copy under
that folder that nothing runs.

Only the daemon changed. The Chrome extension needs no update.

## 0.2.21

### Added

**Share Chrome with one approved Ateam task session.** A paired box can use
accounts signed in to your Chrome profile through tabs opened by that session.
Personal tabs and other sessions’ tabs stay private, including when **All tabs**
is enabled. Changing the Chrome connection requires fresh approval.

Update the TaskWindow daemon and the Chrome extension to 0.2.21 to use
**This Mac** in Ateam’s shared browser picker.

## 0.2.20

### Security

**Extension pages are off limits to agents.** Tools no longer open a browser
extension's own pages (`chrome-extension://...`), TaskWindow's settings page
included, and refuse to act on a tab that shows one. Such a tab can still be
closed or navigated to a web page. `javascript_execute` does not run on the
responsive view's own page either; screenshots and clicks on that view work as
before. These pages are not web content, and the settings on them are yours to
change, not the agent's.

The check is in the extension, which Chrome updates from the Web Store on its
own schedule. A daemon from this release applies it as well, so it holds for an
older extension too: run `taskwindow update` to have it now.

### Added

**The page tools read same-origin iframes.** `read_page`, `find`,
`get_page_text`, `form_input`, `file_upload`, `upload_image` and clicks by ref
or selector saw the top document only. An app that shows its pages inside its
own shell frame looked almost empty, and its fields could not be filled or
clicked by ref. What is inside a same-origin iframe, and inside frames within
it, is now part of the page: it gets refs, a CSS selector matches in it, a
click lands on it, and its text is in `get_page_text` under an `[iframe]` line.
A cross-origin iframe stays a single `iframe` line. This is in the extension,
so it arrives with the Web Store update.

**Flows: how to drive TaskWindow from a script.** The README has a new section
with a short script that calls the tools over the daemon's own address, for a
job an agent repeats: the agent writes the script once and runs it in one turn,
values go in as data, and a file is read from disk by the script, so its bytes
never pass through the model. Nothing in TaskWindow had to change for this; a
test now pins the single-request call the script relies on.

## 0.2.19

### Fixed

**`javascript_execute` waits for a Promise the script returns.** A script whose
value was a Promise, such as `fetch(url).then(r => r.json())`, an async
function call or `new Promise(...)`, came back as `{}` with no error. Only a
top-level `await` was waited for, although `awaitPromise` is on by default, so
an agent read the `{}` as an empty page. The Promise is now waited for and its
value returned. One that rejects is an error naming the reason, and with
`awaitPromise: false` the answer is `Promise` instead of `{}`.

The fix is in the extension, which Chrome updates from the Web Store on its own
schedule. Until that update arrives, a daemon from this release adds a note to
every `{}` an older extension returns: it may be a Promise that was not waited
for, and a top-level `await` in front of the expression gets the value.

## 0.2.18

### Fixed

**Clicking by ref works inside web components.** An element inside a shadow
root (a web component, many design systems) appears in `read_page`, but a
click on it by ref was refused as covered by the component itself. The check
now asks the element's own tree what is on top, so only a real overlay, such
as a cookie banner over the component, refuses the click.

## 0.2.17

### Changed

**Clicking by ref says who it is for.** The `computer` tool and its `ref`
parameter now say that a click by ref is the route for a model that cannot see
screenshots, and that a model that can see them keeps clicking at x,y. Read
without that, the new parameter looked like the way every agent should click.

## 0.2.16

### Added

**Click an element by its ref.** `computer`'s clicks and `mouse_move` take the
`ref` that `read_page` and `find` give each element (or a CSS `selector`) in
place of x,y. TaskWindow scrolls the element into view and clicks its centre,
the human way by default. When something else covers that point, such as a
cookie banner, a modal or a sticky header, the click is refused and names what
covers it, so the overlay is never clicked in the element's place. Until now an
agent that had read the page still needed a screenshot to press a button.

A daemon from this release refuses a click by ref while Chrome still runs an
older extension (which would have clicked the page's top-left corner), and says
to click by x,y until the Web Store update arrives. A click with neither x,y
nor a ref is now refused too.

### Fixed

**Page dialogs no longer block the browser unseen.** A page with unsaved
changes asks "Leave site?" before a reload or navigation, and Chrome draws that
question outside the page, so screenshots never showed it: `reload` reported a
slow load while the tab sat blocked, and every later call on the tab hung until
someone closed the dialog by hand. Now `reload` and `navigate` answer
"Blocked" and keep the changes; pass `onUnsaved: "discard"` to leave anyway.
An alert, confirm or prompt that a click, key or script opens is reported the
moment it opens, calls on a tab behind a dialog fail at once and say which
dialog it is, `tabs_list` marks such tabs, and a new `dialog` tool accepts or
dismisses it.

## 0.2.15

### Fixed

**Chrome's debugging banner clears when TaskWindow is idle.** Ordinary tabs
disconnect after 10 seconds without a browser tool call running, then Chrome
dismisses its banner after its own short delay. Tabs stay open and reconnect
on use. Long-running calls, explicitly rendering tabs and responsive fallback
tabs keep their connections while needed. Collected console and network logs
are kept; new events are only captured while connected. Navigation and reload
reconnect before loading so their requests can be captured.

## 0.2.14

### Fixed

**Pages that only load while watched now work in the background.** Some
pages fetch their data or draw their charts only once someone is looking:
in an agent's background tab they stayed on a skeleton or an empty chart
(OpenRouter's rankings page, for one) until you clicked onto the tab, and a
screenshot could time out waiting for a frame. `tabs_create`, `navigate` and
`reload` take a new `render: true`, which keeps that tab painting as if it
were being watched. The tab is still never made active and never takes focus.
It is off by default and agents turn it on when a page looks stuck, since it
costs what a visible tab costs.

**Replacing the text in a field works again.** An agent that selected a
field's text and typed over it got the new text mixed into the old: a date
field holding `01/07/2026` became `01/07/201/10/2026026`. Two things were
broken. `double_click` and `triple_click` were sent as middle clicks, so
they selected nothing (#44). On macOS, `Meta+a` did nothing, because Chrome
runs Cmd shortcuts from its Edit menu and the agent's window never has focus
(#41). Double and triple clicks are now left clicks. On macOS, `Meta+a` and
`Control+a` select all, `Meta+z` and `Control+z` undo, and `Meta+Backspace`
and `Meta+` arrow keys edit and move as they do in any Mac text field.
Cmd+C, Cmd+X and Cmd+V are left as they were, so an agent's key presses
don't read or replace what's on your clipboard while you work in another
window. `Control+A` no longer sends Shift as well.

## 0.2.13

### Added

**OpenClaw.** `taskwindow install --openclaw` registers TaskWindow with
OpenClaw, and the installer now offers it when OpenClaw is installed. It
writes through `openclaw config patch`, so a running Gateway picks it up
without a restart. `taskwindow uninstall` removes it again.

### Fixed

**Human typing no longer drops punctuation or moves the caret.** Typing
`# $ % & ' ( .` with `human` on (the default) sent them as End, Home, the arrow
keys and Delete, so they went missing and everything after them landed in the
wrong place: `user.name@example.com` arrived as `username@examplecom`. Every
character is now sent as the key that types it on a US keyboard, with Shift
where it needs one. The `key` action does the same, so `key: "."` is a period,
and it also accepts key codes such as `Period` or `KeyA`. Emoji, which used to
arrive as two broken halves, now type as one character.

**Extension updates apply without a Chrome restart.** Chrome downloads an
update but installs it only once the extension goes idle, and the daemon
connection never lets it. A browser that stays open (an always-on agent
machine, or a desktop Chrome that is never quit) kept running the old version
indefinitely. The extension now applies a downloaded update by itself, once no
tool call has run for ten seconds, and reconnects a moment later.

**No setup tab on machines set up by policy.** When an administrator
force-installs the extension, Chrome can start before the daemon does, and a
setup guide used to open on that machine. A policy install now never opens it.

## 0.2.12

### Fixed

**On Linux servers the daemon stays up when nobody is logged in.** The
installer set it up as a systemd user service without lingering, so systemd
stopped it seconds after the user's last ssh or `su` session ended, and it came
back only at the next login. An agent on a headless box therefore had
TaskWindow some of the time and "Not connected" the rest. `taskwindow install`
now turns lingering on (or stops and prints the `sudo loginctl enable-linger`
command when it is not allowed to), reaches the user's systemd from a `su` or
service context, restarts the daemon whenever it exits, and starts it at boot.
`taskwindow update` on Linux now restarts a running daemon, so it actually
moves onto the new version.

**A box whose daemon runs from a system unit is left to it.** Where root has
installed `/etc/systemd/system/taskwindow.service` (as provisioned agent
servers do), `taskwindow install` and `taskwindow update` now stop and say to
update the package as root and restart that unit, instead of starting a second
daemon that fights it for the port.

**The extension pairs again when the daemon's token changes.** When the daemon
refused the token Chrome had kept (after a reinstall, or a token rotated on
purpose), the extension redialled with it forever and stayed "Not connected".
It now forgets a refused token, so the Web Store build pairs again on its own
and an unpacked build asks for a new code.

**A scroll says how far the content really moved.** It used to report the
distance asked, even when the page moved less: an infinite list whose end
arrived before the next batch loaded, or a scroll area with less room than
asked. It now reads where the content under the pointer ended up, once it
stops moving, and says so, for example `scrolled (0, 187) of the (0, 3000)
asked … reached the end of what scrolls there`, so an agent knows to scroll
again. Over an embedded frame, which the page cannot see into, it reports the
distance asked as before.

**Human typing keeps to its time limit.** Typing was planned to finish within
7 seconds, but each key also spends two round trips to the browser, which the
plan did not count: 40 characters could take a second longer than meant. The
pauses between keys now absorb that time instead. Every character is still a
real key press.

**Native dropdowns: the tool now says to use `form_input`.** Clicking a
`<select>` opens the browser's own menu, which clicks and keys sent to the page
cannot drive, so the value never changed. The `computer` tool description now
points agents to `form_input`, which sets it directly.

**"Approached over 1 points"** now reads "1 point".

## 0.2.11

### Changed

**A human click lands a little off-centre, always on the element you meant.**
It used to press the exact pixel asked for, every time. It now presses a few
pixels away, never more than 20% of the element's size, 6px across or 3px
down, and only after checking that the new point still hits the same button,
link or checkbox. Where the spot itself matters it still presses exactly
where asked: sliders, canvases, video, embedded frames, and text boxes that
already hold text, where the click places the caret. The result says where it
pressed.

**Clicks show on the element, not as a ring.** The ring that spread from each
click is gone. The pointer is really on the element, so the page's own hover
and pressed styles show the click, as they would for a person's; the agent's
arrow still dips briefly on the press.

## 0.2.10

### Changed

**`human` input is now the default.** Clicks, scrolls, typing and `mouse_move`
take the human path unless you pass `human: false`, so lazy-loading lists,
hover menus and type-ahead inputs work on the first try instead of after an
agent notices the plain event did nothing. Each action costs a few hundred
milliseconds more; `human: false` gets the old instant event back.

### Fixed

**`human: "true"` no longer fails the call.** Some agents send booleans and
numbers as strings, and the schema rejected the whole call, so the agent went
looking for a way around the tool. Every boolean and number parameter now
accepts `"true"`, `"false"` and numeric strings; anything else is still
rejected. `browser_batch` steps go through the same schema as direct calls, so
they get the same defaults, and bad parameters fail the step by name instead of
reaching the extension.

**Agents no longer ask to run an update that does nothing.** When the Chrome
Web Store shipped an extension newer than the daemon on npm, every agent
session asked the user for permission to run `taskwindow update`, which could
only answer "already up to date". The agent now hears that there is nothing to
run yet, and is still told to update once npm has the newer daemon.

## 0.2.9

### Added

**Wonder: `human` mode for input that pages actually react to.** Pass
`human: true` to `computer` on a click, scroll, type or `mouse_move` and the
action reaches the page as the event stream a real hand produces rather than
one synthetic jump.

This is a correctness fix more than a cosmetic one. A single wheel event
carrying 1600px gave the page two `scroll` events where a real wheel gives
ninety-nine, so infinite scroll, lazy images and anything gated on
`IntersectionObserver` simply never fired. A cursor that teleported onto a
button never fired the `mouseenter` that opens a hover menu. `Input.insertText`
fires no key events at all, so type-ahead and autocomplete inputs stayed empty.

Pointer moves now follow a curved, decelerating path with an overshoot and a
dwell before the press; scrolls are split into uneven wheel gestures using
Chrome's own smooth-scroll synthesiser; text is typed character by character
with human intervals (and pasted above 200 characters, as a person would).
Coordinates and deltas land exactly where you asked — the variation is in the
path, never the destination. `targetWidth` lets Fitts's Law pick the approach
speed for the thing being clicked.

The new `computer` action `idle` drifts the cursor without clicking; with `dy`
it also rocks the wheel by that many pixels and returns to the same offset.

The cursor drawn on the page follows the same path at the same pace, and its
click ring appears when the button actually goes down, so what you watch is
what the page received.

Off by default: it costs a few hundred milliseconds per action.

**Codex is now a first-class installer option.** A normal guided install
detects Codex alongside the other supported agents, and the explicit
`taskwindow install --codex` command adds TaskWindow as an authenticated
user-level MCP server shared by the Codex app, CLI, and IDE extension.
`taskwindow doctor` reports it and `taskwindow uninstall` removes it with the
other agent registrations.

Registration checks the saved connection and authentication, protects the
config file containing the token, and restores the original config if setup
fails. Restart the agent after setup to load the browser tools.

### Fixed

**The agent's cursor points where it clicks, and looks like TaskWindow.** The
arrow drew 3px right of and 1px below the real click point, so a screenshot
taken to check a target showed the cursor slightly off it. The tip now sits on
the exact point. The black arrow is replaced by one filled with the blue
texture from the icon, drifting slowly so it looks alive while it waits. Longer
moves glide for longer, up to 300ms, and each click shows a brief ring. Page
styles can no longer restyle the cursor, and reduced motion turns off the
drift and the ring.

**`set_viewport` reuses its tabs instead of breeding them.** Every call opened
a fresh harness tab, plus one more tab for each viewport that could not be
framed — so iterating on a responsive design left a tab group full of
duplicates of the same page. The view is now opened once per session and
re-pointed on later calls: changing the url or the viewport list navigates the
tabs that already exist, a viewport you stop asking for has its tab closed, and
repeating the same call costs nothing.

**Closing a responsive view actually closes it, and says so honestly.** Two
separate faults: a `set_viewport` with no viewports and no `sessionToken`
invented a token, found nothing under it, and answered "no responsive view is
open (it may have been closed already)" — which reads like success, so agents
moved on believing they had cleaned up. And even with the right token it
removed the window the harness was *created* in, which is never the window it
ends up in, since joining the session's tab group moves it. A tokenless close
is now an error naming the missing token, a close with nothing to close says
so plainly, and a real close removes the tabs by id and reports how many.

**A local file no longer costs eight seconds and a pile of tabs.** `<all_urls>`
does not grant the `file://` scheme — that is the per-extension "Allow access
to file URLs" toggle — so a `file://` page in the harness iframe never loaded,
and every call waited out the full frame deadline before falling back. It is
now checked up front: the frame attempt is skipped and the result names the
toggle that would make side-by-side work.

**Concurrent agents stop clobbering each other's framing rules.** The
header-stripping rule used one fixed id for the whole extension, so a second
session's view silently unscoped the first's. Each session now holds its own
rule id and releases it on close.

## 0.2.8

Extension and daemon. Coming from 0.2.7: `taskwindow update` for the daemon;
the extension now comes from the Chrome Web Store (see below).

### Changed

**One click in Chrome: the extension is on the Web Store.** Setup used to
end with Developer mode, Load unpacked and a folder picker, because Chrome
demands those for an unpacked extension. `taskwindow install` now opens the
[store listing](https://chromewebstore.google.com/detail/adbfpkbjndcpjihceobeegkokblgifpe)
instead, and "Add to Chrome" is the whole Chrome side. Chrome then keeps the
extension current on its own, so `taskwindow update` only updates the daemon,
and an extension a version behind the daemon is reported as Chrome's to catch
up on rather than as something to run. Already loaded unpacked? Remove that
copy in `chrome://extensions` before adding the store one; `taskwindow doctor`
says which kind is connected. `--extension <zip>` keeps the unpacked route for
development.

**Pairing happens without a code.** A store install has no folder for the
installer to leave a setup code in, so the extension pairs by identity
instead: Chrome stamps its fixed extension id on every request as the origin,
which no other extension or web page can forge, and the daemon returns its
token to that origin alone. Unpacked builds keep the one-time code; manual
pairing with `taskwindow pair` is unchanged.

### Added

**Setup recovers from a Web Store build that cannot pair itself.** Chrome
serves whatever version last passed review, which can trail a release by
weeks, and a build older than self-pairing leaves `taskwindow install`
waiting out its five minutes for a connection that was never coming. After a
quiet minute the installer now prints a pairing code and where to paste it,
then keeps waiting — so the recovery is ten seconds instead of a dead wait
and a puzzled `taskwindow doctor`. Nothing is printed when the extension
pairs on its own, and never on the unpacked path, where a second code would
invalidate the one the installer just wrote.

**The extension explains itself on first install, when there is something
to explain.** Right after "Add to Chrome" the extension checks for the daemon.
Found one — the installer is driving and pairing is silent — it opens
nothing. Found none, the user came from the store listing first, so a setup
guide opens with the two commands to run; it turns green by itself once the
daemon is up, and Settings links to it for later.

## 0.2.7

Extension and daemon. Coming from 0.2.6: `taskwindow update`.

### Changed

**One session, one tab group.** A tab group exists to hold every tab of one
job, but agents were getting a group per tab: at the moment it calls
`tabs_create` an agent has its attention on the sub-task in front of it, so it
named *that* — "Glass bezel check", "Masked band check" — and each name made
its own group of one. The name is now read once, on the first call of a
session, and fixed: every later tab joins that group, and a `task` passed
anyway is reported back in the result instead of starting a second group. The
tool now asks for the name of the whole job, not of the page about to open.

**Every result restates your session token.** The token was named once, in the
first `tabs_create` result, at the start of a session meant to run for a whole
job — so it was exactly the detail an agent loses as its context is
compacted, and the next `tabs_create` without it counted as a different
session and opened a second tab group. Every session-scoped result now ends
with a `session: ...` line, so the token an agent needs is always in what it
just read.

### Added

**Short tasks clean up after themselves.** Naming a task in `tabs_create` now
also asks `longRunning`: might this job need more than an hour? Say `false`
and the group closes itself, tabs and all, once it has been idle for an hour,
so a finished lookup no longer sits in the TaskWindow window for a month. Say
`true` and it keeps the 30-day lifetime. The answer is required on the call
that names the task — the first of a session. To revise it later, pass
`longRunning` on its own; passed alongside a `task`, it is ignored with the
name it came with, so a stray sub-task name can never cut a whole job's group
down to the one-hour lifetime. A group whose tab you are reading is never
closed, and groups created before this release keep the 30-day lifetime.

### Fixed

**Task groups stay in the agent's window.** The first tab of every new task was
yanked into whatever Chrome window you were last looking at, leaving the agent
window holding nothing but its pinned anchor. Creating a tab group without
naming a window puts it in Chrome's *current* window — for an extension service
worker, the window you last focused — and Chrome moves the tab there to join
it. New groups now say which window they belong to.

**And the agent window is found by its anchor, not by its groups.** The fix
above governs new groups; it could not bring back the groups the bug had
already parked in your window, because the lookup for "the agent's window"
answered with wherever the most recent group happened to sit — your window,
authoritatively. So a brand-new task kept opening there too. The pinned
workspace tab now identifies the agent window; groups only break a tie between
two anchored windows, or stand in when no anchor is left. "Use this window for
the agent" moves the anchor along with the groups, which empties the old agent
window and lets Chrome close it. Nothing to do after updating: the next task
opens where the anchor is.

**Nothing ever brings a tab forward.** 0.2.6 still made a tab visible before
mouse input, on the belief that a hidden tab never acknowledges the event, and
failed the call when that tab was behind yours — which agents then worked
around by closing tabs or clicking through page scripts. Checked in Chrome:
click, wheel scroll and typing over the DevTools protocol all land in a tab
that is not its window's active tab, and it stays that way. The activation and
the "behind another tab" error are gone.

## 0.2.6

Extension and daemon. Coming from 0.2.5: nothing to run — `taskwindow update`.

### Changed

**The task name is remembered per session.** Only the first `tabs_create`
needs a `task`; later calls with the sessionToken can omit it and the tab
joins the session's current task group — the same way the token is kept for
the agent instead of re-derived. A new task name still starts another group
and makes it current. A token whose session has no group yet gets an error
that says to pass the name.

### Fixed

**The agent never switches tabs on you.** `tabs_create` opened every tab as
the active one, and clicking or scrolling in a tab that was not the visible
one first made it visible — so when that window was the one you were working
in (agent groups adopted into it, or "own window" off), you were pulled off
your page mid-task. Now every tab opens in the background: the `active` option
is gone, and a background tab still renders, so screenshots and page reads
work as before. Input brings a tab forward only in a window you are not
looking at — the agent's own window, or any window while Chrome is in the
background; if the tab is behind yours in your focused window, the call fails
with the reason instead of switching. The focus hand-back after Chrome raises
a window on tab creation now runs only while Chrome is frontmost, so it can no
longer pull you out of another app.

## 0.2.5

Daemon and extension. Coming from 0.2.4: `taskwindow update` — it refreshes the
extension files, restarts the daemon and reloads the extension for you.

### Fixed

**A slow wake-up no longer turns one task into five groups and stray tabs.**
After a laptop sleep, Chrome can take tens of seconds to answer the extension.
The daemon gave up on `tabs_create` after 15s, the extension finished the call
anyway, and each retry — having no session token yet — minted a new session:
the popover filled with identical "linkedin batch 7 research" groups, some tabs
sat outside any group, and the agent could reach none of them. Now the daemon
mints the session token up front and names it in the timeout error, so the
retry (same token, task and url) receives the tab the first call opened — still
opening, or finished within the last minute — instead of a second one. A tab
the extension cannot put in its task group is closed again, never stranded.
Chrome calls that stall inside the tab-group bookkeeping fail that one call
after 10s instead of holding every session's tools; the error says which call.

**`taskwindow_status` and the popover agree about the connection.** Both ends
now use the extension's 20-second ping as a liveness check: a socket the other
side silently abandoned (typical after sleep) is dropped and redialled, so
tools fail fast with "not connected" instead of timing out one by one while
status still reported a connected extension.

**`javascript_execute` can reuse variable names.** Top-level `const`/`let`
declarations stayed in the page between calls, so the second script that
declared `ta` failed with "Identifier 'ta' has already been declared". It now
evaluates in the DevTools console's REPL mode, which also allows top-level
`await`.

**The daemon log names slow and late answers.** A tool call the extension
answered after more than 5s — or after its deadline had passed — is logged
with the elapsed time and, for `tabs_create`, how long the tab creation and
the grouping each took, so the next slow morning is diagnosable.

## 0.2.4

Extension-side. Coming from 0.2.3 or older: `npm install -g taskwindow@latest`,
then `taskwindow update` — it refreshes the extension files and reloads the
extension for you (older extensions get told the one click that remains).

### Added

**`taskwindow update`.** One non-interactive command brings the daemon and the
extension to the latest release: installs the npm package into the prefix the
current one lives in (not whichever npm is first on PATH), refreshes the
unpacked extension files, restarts the daemon, and has the extension reload
itself. Open tabs survive. Agents may run it, with your permission.

**Agents learn about new versions.** The daemon asks the npm registry for the
latest version at most once a day and, when there is one (or the extension
lags the daemon), says so once per agent session — in the `tabs_create` result
and in `taskwindow_status` — telling the agent to ask you before running
`taskwindow update`. `doctor` shows it too. Disable with
`~/.taskwindow/no-update-check`.

**`computer` screenshots can be saved to disk.** By default a screenshot comes
back inline, with no path — nothing else could use the actual image. Pass
`save_to_disk: true` and the daemon also writes the PNG to a temp directory
(OS-cleaned) and returns the absolute path in the result text, so the agent can
attach it to an issue, feed it to another tool, or just verify it with `file`.
The extension is untouched; this happens entirely daemon-side.

Extension-side: after `taskwindow install`, reload TaskWindow in
`chrome://extensions`.

### Fixed

**Screenshot coordinates now match click coordinates on Retina and zoomed
pages.** `computer` screenshots were rendered in device pixels while clicks,
scrolls and mouse moves are dispatched in CSS pixels, so on a 2x display every
coordinate read off a screenshot landed twice too far right and down — off the
button, or off the viewport entirely. Agents clicked "send" and nothing
happened, then pressed Enter into nothing. Screenshots are now captured at
1 image pixel per CSS pixel, so x,y read off them can be used as-is; the
result text says so. A newly created agent window also opens at 1280x900, so
that 1:1 screenshot stays within the resolution vision models see natively
instead of being downscaled on the way in (resize the window if you want more).

**The on-page cursor and glow no longer fade out mid-task.** They used to
disappear about 1.6s after each action, so an agent that moved the mouse and
then took a screenshot to check the spot before clicking often found nothing to
check. Both now stay up for as long as the tab is being driven and go away when
TaskWindow detaches from the tab.

**`javascript_execute` works on sites with a strict Content Security Policy.**
It ran the code through `eval` inside the page, which x.com, reddit.com, GitHub
and any other site without `'unsafe-eval'` reject. It now evaluates over the
DevTools protocol like the DevTools console, which the page's CSP cannot block.


**`doctor` and `install` warn when an older `taskwindow` shadows this one.**
Global installs under different Node versions leave older copies behind, and if
one sits earlier on PATH it silently runs instead of the version you just
installed — a pre-`doctor` copy even falls through to daemon mode and dies with
`EADDRINUSE`. Both commands now name the shadowing binary and its version, and
say how to remove it.

## 0.2.3

Extension-side again: after `taskwindow install`, reload TaskWindow in
`chrome://extensions`.

### Changed

New icon, and task groups are now blue — the same blue as the glow that marks
where an agent is acting on a page — instead of green.

## 0.2.2

This one changes the extension, so updating the daemon alone is not enough:
after `taskwindow install`, reload TaskWindow in `chrome://extensions`.
`taskwindow doctor` flags the mismatch until you do.

### Added

**`reload`.** Reloads a tab in place (optionally bypassing the cache) and waits
for the load event. There was no way to refresh a page: `tabs_create` is the
first tool every agent learns and needs no tab id, so "check the page again"
turned into a second tab at the same URL, every iteration. `tabs_create` now
says so and points at `reload`/`navigate` for a page you already have open.

### Fixed

**Opening a tab no longer steals focus.** `tabs_create` focused the agent
window on every call — the default `active: true` ran
`windows.update({ focused: true })`, which also brings Chrome to the front — so
each tab an agent opened pulled you out of your own window, or out of your
terminal. `active` now means active *within* the agent window, so the page
renders and screenshots work; whatever you were in keeps focus. Click the agent
window when you want to watch.

**Mouse input no longer stalls when the agent window isn't in front.** Chrome
stops producing frames for a tab that is inactive or whose window is covered,
and DevTools holds a wheel event until the next frame — so `scroll` hung for
30 s and `mouse_move`/clicks took 5 s whenever you were looking at something
else, which the focus fix above makes the normal case. The page is now kept
rendering with CDP focus emulation (what Playwright does by default; the
equivalent launch flags aren't available to an extension), and a mouse action
first makes its tab the active one in the agent window. Keys and screenshots
were never affected.

**A tab's existence no longer leaks across sessions.** Passing another session's
tab id returned *"belongs to a different agent session"* while an unused id
returned *"No tab with id"* — two distinguishable answers, so an agent could walk
tab ids and learn which were live (and how many tabs you had open) without ever
being allowed to touch them. Both now return the same message, and it no longer
claims the tab belongs to another agent: it may equally be one of your own.
`tabs_close` went through its own tab lookup and bypassed the check entirely; it
now shares the single guarded path.

### Changed

**Agents share one window.** Every new task used to open another Chrome window,
even within one session. A window holds many tab groups, so a task now joins
the window the agent is already working in — concurrent agents included — and
only the very first creates one. A pinned *TaskWindow workspace* tab anchors
that window: Chrome closes a window with its last tab, and one task finishing
must not take the shared window, and wherever you put it, away from everyone
else. No agent can close the anchor, since it sits outside every group. Close it
yourself if you want the window gone; the next task simply opens a fresh one.

`taskwindow install` is documented as the one command that installs, repairs and
updates the extension. `taskwindow doctor` used to point at `taskwindow install
--extension` when extension files were missing; it now points at `taskwindow
install`. The `--extension` flag still works and remains the way to install from
a local zip when the download fails.

## 0.2.1

### Fixed

**`read_network_requests` was uncallable (regression in v0.2.0).** The
per-session isolation added in v0.2.0 gave sixteen tool schemas a `sessionToken`
parameter and missed this one, while its handler still scoped by session. Because
arguments are validated against the declared schema, the token was stripped
before dispatch — so every direct call failed with *"Call tabs_create first — it
returns a sessionToken"*, naming a parameter clients had no way to send. It only
worked inside `browser_batch`, which injects the token per step.

`sessionToken` is now added to every browser tool automatically rather than
listed by hand, so a tool can no longer ship missing it, and a contract test
checks every schema against its extension handler on each CI run.

### Changed

**`javascript_execute` no longer accepts `world`.** It was never in the tool
schema, so `ISOLATED` was already unreachable — and it could not have worked:
execution is `eval()`, which in an isolated world runs under the extension's own
CSP, and Manifest V3 forbids `unsafe-eval`. It failed on every page, not just
strict ones. Scripts run in the page's main world, as they always did in
practice.

## 0.2.0

Per-agent session isolation for tab groups. `tabs_create` mints a `sessionToken`
and namespaces that session's groups under it, so concurrent agents never share
tabs even when they pick the same task name. The task name is now required.
