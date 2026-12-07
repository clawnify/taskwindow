/**
 * Session-isolation tests for extension/tools/tabs.js (run in Node with a
 * chrome.* mock): concurrent agents must never share tab groups even when
 * they pick the same task name, a task name is required once and then fixed
 * (one session, one group), and the legacy pre-session storage shape stays
 * visible to the user but unreachable by tools.
 *
 * Each test gets a fresh chrome mock plus a fresh module instance (ESM
 * query-string cache buster), since tabs.js closes over the global `chrome`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { makeChrome } from "./chrome-mock.js";

const here = dirname(fileURLToPath(import.meta.url));
const TABS_JS = join(here, "..", "..", "extension", "tools", "tabs.js");

let loadCount = 0;
async function loadTabs(mock) {
  globalThis.chrome = mock.chrome;
  mock.storage.set("separateWindow", false); // keep the window dance out of the tests
  const url = pathToFileURL(TABS_JS).href + `?t=${++loadCount}`;
  return import(url);
}

test("first tabs_create defaults missing task (from URL host), missing longRunning (false), and over-long task (two words)", async () => {
  const { tabsCreate } = await loadTabs(makeChrome());

  // Missing both task and longRunning, with a caller-supplied sessionToken:
  // opens the tab in a group named after the host (www. stripped) with longRunning: false.
  const fromHost = await tabsCreate({ url: "https://www.yodox.it/", sessionToken: "yodox-import" });
  assert.equal(fromHost.data.task, "yodox.it");
  assert.equal(fromHost.data.longRunning, false);
  assert.equal(fromHost.data.sessionToken, "yodox-import");
  assert.match(fromHost.text, /"task" was omitted on the first call, so the tab group was named "yodox\.it"/);
  assert.match(fromHost.text, /"longRunning" was omitted, so it defaulted to false/);

  // Whitespace-only task also falls back to host, keeping an explicit longRunning.
  const blankTask = await tabsCreate({ url: "https://app.example.com/login", task: "   ", longRunning: true });
  assert.equal(blankTask.data.task, "app.example.com");
  assert.equal(blankTask.data.longRunning, true);
  assert.match(blankTask.text, /"task" was omitted on the first call, so the tab group was named "app\.example\.com"/);
  assert.doesNotMatch(blankTask.text, /"longRunning" was omitted/);

  // Hostless URL falls back to "Browser".
  const hostless = await tabsCreate({ url: "about:blank" });
  assert.equal(hostless.data.task, "Browser");
  assert.equal(hostless.data.longRunning, false);

  // Over-long task (>2 words) is shortened to two words with a note instead of throwing.
  const longName = await tabsCreate({ url: "https://example.com", task: "Export YouDoX invoices daily", longRunning: false });
  assert.equal(longName.data.task, "Export YouDoX");
  assert.equal(longName.data.longRunning, false);
  assert.match(longName.text, /"task" "Export YouDoX invoices daily" had more than two words, so the tab group was named "Export YouDoX"/);
});

test("a left-out longRunning never shortens a same-named group the session already holds", async () => {
  const mock = makeChrome();
  const { tabsCreate } = await loadTabs(mock);
  const first = await tabsCreate({ url: "https://www.yodox.it/", task: "yodox.it", longRunning: true, sessionToken: "daily" });
  assert.equal(first.data.longRunning, true);

  // The session's current-task pointer names a group that is gone, so the next
  // call names the group again, and its host default lands on the same name.
  mock.storage.set("currentTask", { daily: "old job" });
  const again = await tabsCreate({ url: "https://www.yodox.it/export", sessionToken: "daily" });
  assert.equal(again.data.groupId, first.data.groupId, "joins the existing same-named group");
  assert.equal(again.data.longRunning, true, "keeps the group's own answer");
  assert.equal(mock.storage.get("agentGroups").daily["yodox.it"].longRunning, true, "the stored lifetime is untouched");
  assert.doesNotMatch(again.text, /"longRunning" was omitted, so it defaulted to false/);
});

test("one session, one group: every later tab joins it, named or not", async () => {
  const mock = makeChrome();
  const { tabsCreate } = await loadTabs(mock);
  const first = await tabsCreate({ url: "https://a.example", task: "Research Competitors", longRunning: true });
  const token = first.data.sessionToken;

  const joined = await tabsCreate({ url: "https://a.example/2", sessionToken: token });
  assert.equal(joined.data.groupId, first.data.groupId, "no task given: joins the session's group");
  assert.equal(joined.data.task, "Research Competitors", "the group's own title, not a lowercased key");

  // The sub-task the agent is on ("Fix bug") is not a second job: same group,
  // same name, and the result says the name was not used.
  const named = await tabsCreate({ url: "https://b.example", task: "Fix bug", sessionToken: token });
  assert.equal(named.data.groupId, first.data.groupId, "a name on a later call does not start another group");
  assert.equal(named.data.task, "Research Competitors", "the group keeps the name it was given");
  assert.equal(named.data.ignoredTask, "Fix bug");
  assert.match(named.text, /"Fix bug" was not used as a name/);

  // Even a name the word-count rule would reject: it is never applied, so it
  // is never judged — the tab still lands in the group.
  const long = await tabsCreate({ url: "https://c.example", task: "Popover transition check", sessionToken: token });
  assert.equal(long.data.groupId, first.data.groupId, "an over-long later name is ignored, not rejected");
  assert.equal(mock.groups.size, 1, "the session made exactly one group");
});

test("an ignored task name takes its longRunning answer with it", async () => {
  const { tabsCreate } = await loadTabs(makeChrome());
  const first = await tabsCreate({ url: "https://a.example", task: "Research competitors", longRunning: true });
  const token = first.data.sessionToken;
  assert.equal(first.data.longRunning, true);

  // The agent thinks it is starting a short sub-task. The name is ignored, so
  // its answer must be too: honouring it would cut the whole job's group down
  // to the one-hour lifetime.
  const stray = await tabsCreate({ url: "https://b.example", task: "Fix bug", longRunning: false, sessionToken: token });
  assert.equal(stray.data.groupId, first.data.groupId);
  assert.equal(stray.data.longRunning, true, "the group keeps its own answer");
  assert.match(stray.text, /"longRunning" was not applied either/);

  // Passed on its own it is unambiguous, and revises the group.
  const revised = await tabsCreate({ url: "https://c.example", longRunning: false, sessionToken: token });
  assert.equal(revised.data.groupId, first.data.groupId);
  assert.equal(revised.data.longRunning, false, "passed alone, it revises the group");
});

test("two agents with the same task name get separate groups and tokens", async () => {
  const { tabsCreate } = await loadTabs(makeChrome());
  const a = await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  const b = await tabsCreate({ url: "https://b.example", task: "Research competitors" , longRunning: true});
  assert.ok(a.data.sessionToken, "agent A got a sessionToken");
  assert.ok(b.data.sessionToken, "agent B got a sessionToken");
  assert.notEqual(a.data.sessionToken, b.data.sessionToken);
  assert.notEqual(a.data.groupId, b.data.groupId, "same task name, different groups");
});

test("same sessionToken reuses the group whatever task is named", async () => {
  const { tabsCreate } = await loadTabs(makeChrome());
  const r1 = await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  const r2 = await tabsCreate({ url: "https://a.example/2", task: "Research competitors", sessionToken: r1.data.sessionToken , longRunning: true});
  assert.equal(r2.data.groupId, r1.data.groupId, "same session + task reuses the group");
  const r3 = await tabsCreate({ url: "https://b.example", task: "Fix bug", sessionToken: r1.data.sessionToken });
  assert.equal(r3.data.groupId, r1.data.groupId, "a different task in the same session joins it too");
});

test("a session cannot act on another session's tabs", async () => {
  const { tabsCreate, tabsClose } = await loadTabs(makeChrome());
  const a = await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  const b = await tabsCreate({ url: "https://b.example", task: "Research competitors" , longRunning: true});
  await assert.rejects(
    () => tabsClose({ tabId: a.data.id, sessionToken: b.data.sessionToken }),
    /not in your session's tab groups/
  );
  await tabsClose({ tabId: a.data.id, sessionToken: a.data.sessionToken }); // own tab: fine
});

test("a foreign tab and a missing tab are indistinguishable", async () => {
  const { tabsCreate, tabsClose } = await loadTabs(makeChrome());
  const a = await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  const b = await tabsCreate({ url: "https://b.example", task: "Fix bug" , longRunning: true});

  const foreign = await tabsClose({ tabId: a.data.id, sessionToken: b.data.sessionToken }).catch((e) => e.message);
  const missing = await tabsClose({ tabId: 987654, sessionToken: b.data.sessionToken }).catch((e) => e.message);

  // Differing errors would let an agent probe tab ids to map the browser.
  assert.equal(foreign.replace(String(a.data.id), "N"), missing.replace("987654", "N"));
});

test("tasks from any session share one agent window; only the first opens it", async () => {
  const mock = makeChrome();
  const { tabsCreate } = await loadTabs(mock);
  mock.storage.set("separateWindow", true);
  const a = await tabsCreate({ url: "https://a.example", task: "Research competitors", longRunning: true });
  const b = await tabsCreate({ url: "https://b.example", task: "Fix bug", longRunning: true }); // another agent
  const c = await tabsCreate({ url: "https://c.example", sessionToken: a.data.sessionToken }); // a second tab of session A

  assert.equal(a.data.newWindow, true, "the very first task opens the window");
  assert.equal(b.data.newWindow, false);
  assert.equal(c.data.newWindow, false);
  const wid = mock.tabs.get(a.data.id).windowId;
  assert.notEqual(wid, 1, "never the user's window");
  assert.equal(mock.tabs.get(b.data.id).windowId, wid);
  assert.equal(mock.tabs.get(c.data.id).windowId, wid);
});

test("the agent window outlives its last task: a pinned anchor stays, and no agent can close it", async () => {
  const mock = makeChrome();
  const { tabsCreate, tabsClose } = await loadTabs(mock);
  mock.storage.set("separateWindow", true);
  const a = await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  const wid = mock.tabs.get(a.data.id).windowId;

  await tabsClose({ tabId: a.data.id, sessionToken: a.data.sessionToken });
  const left = [...mock.tabs.values()].filter((t) => t.windowId === wid);
  assert.equal(left.length, 1, "only the anchor remains, so Chrome keeps the window");
  assert.equal(left[0].pinned, true);
  assert.equal(left[0].groupId, -1, "the anchor is outside every group");
  await assert.rejects(
    () => tabsClose({ tabId: left[0].id, sessionToken: a.data.sessionToken }),
    /not in your session's tab groups/
  );

  // The next task rejoins that window instead of opening another.
  const b = await tabsCreate({ url: "https://b.example", task: "Fix bug" , longRunning: true});
  assert.equal(b.data.newWindow, false);
  assert.equal(mock.tabs.get(b.data.id).windowId, wid);
});

test("opening a URL the group already has is allowed but called out", async () => {
  const { tabsCreate } = await loadTabs(makeChrome());
  const a = await tabsCreate({ url: "https://app.example/deals", task: "CRM" , longRunning: true});
  const b = await tabsCreate({ url: "https://app.example/deals#top", task: "CRM", sessionToken: a.data.sessionToken , longRunning: true});
  assert.notEqual(b.data.id, a.data.id, "not deduped: the second tab really opens");
  assert.deepEqual(b.data.alreadyOpenIn, [a.data.id], "fragment ignored when matching");
  assert.match(b.text, /already had tab \d+ at this URL/);
  assert.match(b.text, /reload or navigate/);
  const c = await tabsCreate({ url: "https://app.example/contacts", task: "CRM", sessionToken: a.data.sessionToken , longRunning: true});
  assert.deepEqual(c.data.alreadyOpenIn, []);
  assert.doesNotMatch(c.text, /already had/);
});

// The daemon mints the session token on a first tabs_create and hands it back
// with a timeout error, so a retry carries the token even when the first
// result never arrived. The retry must then get the first call's tab.
test("an identical retry while the first tabs_create is still grouping gets that tab, not a second one", async () => {
  const mock = makeChrome();
  const { tabsCreate } = await loadTabs(mock);
  let release;
  mock.gates.group = () => new Promise((r) => (release = r));
  const call = { url: "https://a.example", task: "Research competitors", sessionToken: "tok-1" , longRunning: true};

  const first = tabsCreate(call);
  await new Promise((r) => setTimeout(r, 20)); // first is now stalled inside tabs.group
  const retry = tabsCreate(call);
  await new Promise((r) => setTimeout(r, 20));
  release();
  const [r1, r2] = await Promise.all([first, retry]);

  assert.equal(r2.data.id, r1.data.id);
  assert.equal(r2.data.groupId, r1.data.groupId);
  assert.equal(r2.data.replayed, true);
  assert.match(r2.text, /no second tab was opened/);
  assert.equal(mock.tabs.size, 1, "exactly one tab exists");
  assert.equal(mock.groups.size, 1, "exactly one group exists");
});

test("an identical retry within a minute of a finished tabs_create gets that tab; other callers and other URLs do not", async () => {
  const mock = makeChrome();
  const { tabsCreate, tabsClose } = await loadTabs(mock);
  const call = { url: "https://a.example", task: "Research competitors", sessionToken: "tok-1" , longRunning: true};
  const r1 = await tabsCreate(call);
  const r2 = await tabsCreate(call);
  assert.equal(r2.data.id, r1.data.id, "same token, task and url within the window: the same tab");
  assert.equal(r2.data.replayed, true);

  const other = await tabsCreate({ ...call, sessionToken: "tok-2" }); // another agent, same task and url
  assert.notEqual(other.data.id, r1.data.id, "a different token is a different caller: its own tab and group");
  assert.notEqual(other.data.groupId, r1.data.groupId);
  const page2 = await tabsCreate({ ...call, url: "https://a.example/2" });
  assert.notEqual(page2.data.id, r1.data.id, "a different url is a different request");
  assert.equal(page2.data.replayed, undefined);

  await tabsClose({ tabId: r1.data.id, sessionToken: "tok-1" });
  const again = await tabsCreate(call);
  assert.notEqual(again.data.id, r1.data.id, "once the tab is gone the same call opens a new one");
  assert.equal(again.data.replayed, undefined);
});

test("a tab that cannot be grouped is closed again, never left outside a task group", async () => {
  const mock = makeChrome();
  const { tabsCreate } = await loadTabs(mock);
  mock.gates.group = () => {
    throw new Error("boom");
  };
  await assert.rejects(
    () => tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true}),
    /could not put the new tab in the "Research competitors" group \(boom\); closed it again/
  );
  assert.equal(mock.tabs.size, 0, "no ungrouped tab is left behind");

  delete mock.gates.group;
  const ok = await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  assert.equal(mock.tabs.get(ok.data.id).groupId, ok.data.groupId, "the retry works and is grouped");
});

test("a Chrome call that stalls fails the tool (and closes the tab) instead of holding every session's tools", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const mock = makeChrome();
  const { tabsCreate, tabsList } = await loadTabs(mock);
  const other = await tabsCreate({ url: "https://b.example", task: "Fix bug" , longRunning: true}); // another agent, before the stall
  mock.gates.group = () => new Promise(() => {}); // never resolves

  const stalled = tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  stalled.catch(() => {}); // rejection is asserted below; don't let it look unhandled meanwhile
  await new Promise((r) => setImmediate(r)); // let it reach tabs.group
  t.mock.timers.tick(10_001);
  await assert.rejects(stalled, /Chrome did not answer tabs\.group within 10s/);
  assert.equal(mock.tabs.size, 1, "only the other agent's tab remains");

  // The store queue moved on: the other session's tools still work.
  const list = await tabsList({ sessionToken: other.data.sessionToken });
  assert.deepEqual(list.data.map((x) => x.id), [other.data.id]);
});

test("opening a tab never takes focus from the user's window", async () => {
  const mock = makeChrome();
  const { tabsCreate } = await loadTabs(mock);
  mock.storage.set("separateWindow", true);
  const a = await tabsCreate({ url: "https://a.example", task: "Research competitors", longRunning: true }); // opens the window
  const b = await tabsCreate({ url: "https://b.example", sessionToken: a.data.sessionToken }); // joins it

  assert.equal(mock.windowsCreated.length, 1);
  assert.equal(mock.windowsCreated[0].focused, false, "the agent window is created unfocused");
  // Focus may only ever be handed *back* to the user's window (id 1), never given to an agent window.
  assert.ok(mock.windowFocus.every((id) => id === 1), `focused agent window(s): ${mock.windowFocus}`);
  assert.equal(mock.tabs.get(a.data.id).active, false, "opened in the background, even in the agent's own window");
  assert.equal(mock.tabs.get(b.data.id).active, false);
});

test("a tab is never opened as the active tab, whatever window it lands in", async () => {
  // Shared-window mode: the tab lands in the user's window (1), which is focused.
  let mock = makeChrome();
  let { tabsCreate } = await loadTabs(mock);
  let a = await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  assert.equal(mock.tabs.get(a.data.id).active, false, "behind the user's tab");

  // Chrome in the background: still a background tab — the user comes back to what they left.
  mock.userFocus.focused = false;
  const b = await tabsCreate({ url: "https://b.example", sessionToken: a.data.sessionToken });
  assert.equal(mock.tabs.get(b.data.id).active, false);

  // The agent's own window, adopted by the user and focused: same.
  mock = makeChrome();
  ({ tabsCreate } = await loadTabs(mock));
  mock.storage.set("separateWindow", true);
  a = await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true}); // agent window 2
  mock.userFocus.id = 2;
  const c = await tabsCreate({ url: "https://c.example", sessionToken: a.data.sessionToken });
  assert.equal(mock.tabs.get(c.data.id).active, false);
  assert.equal(mock.windowFocus.length, 0, "and no window was focused");
});

test("focus stolen by Chrome is handed back only while Chrome is frontmost", async () => {
  // Chrome raised the new window over the user's Chrome window: hand focus back to theirs.
  let mock = makeChrome();
  let { tabsCreate } = await loadTabs(mock);
  mock.storage.set("separateWindow", true);
  mock.flags.raiseOnCreate = true;
  await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  assert.deepEqual(mock.windowFocus, [1]);

  // The user is in another app (no Chrome window focused): Chrome only re-marked its
  // last-focused window. Focusing anything now would pull the user out of that app.
  mock = makeChrome();
  ({ tabsCreate } = await loadTabs(mock));
  mock.storage.set("separateWindow", true);
  mock.flags.raiseOnCreate = true;
  mock.userFocus.focused = false;
  await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  assert.deepEqual(mock.windowFocus, []);
});

test("tabs_list without a sessionToken gives an instructive error; with one, only own tabs", async () => {
  const { tabsCreate, tabsList } = await loadTabs(makeChrome());
  const a = await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  const b = await tabsCreate({ url: "https://b.example", task: "Fix bug" , longRunning: true});
  await assert.rejects(() => tabsList({}), /sessionToken/);
  const listA = await tabsList({ sessionToken: a.data.sessionToken });
  const ids = listA.data.map((t) => t.id);
  assert.ok(ids.includes(a.data.id), "own tab listed");
  assert.ok(!ids.includes(b.data.id), "other session's tab not listed");
});

test("default tab resolution is scoped to the session's own groups", async () => {
  const { tabsCreate, resolveTab } = await loadTabs(makeChrome());
  const a = await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  const b = await tabsCreate({ url: "https://b.example", task: "Fix bug" , longRunning: true});
  assert.equal((await resolveTab(null, a.data.sessionToken)).id, a.data.id);
  assert.equal((await resolveTab(null, b.data.sessionToken)).id, b.data.id);
  await assert.rejects(() => resolveTab(null, null), /sessionToken/);
});

// tabs_create can no longer give a session a second group, but sessions from
// before that rule have several and their tabs must stay reachable.
test("a session holding several groups resolves to its current task's group by default", async () => {
  const mock = makeChrome();
  const t = "tok-fixed";
  mock.groups.set(60, { id: 60, title: "Research competitors", color: "blue" });
  mock.groups.set(61, { id: 61, title: "Fix bug", color: "blue" });
  mock.tabs.set(9, { id: 9, windowId: 1, groupId: 60, url: "https://a.example", title: "", active: false });
  mock.tabs.set(10, { id: 10, windowId: 1, groupId: 61, url: "https://b.example", title: "", active: true });
  mock.storage.set("agentGroups", {
    [t]: { "research competitors": { groupId: 60, lastUsed: 1 }, "fix bug": { groupId: 61, lastUsed: 2 } },
  });
  mock.storage.set("currentTask", { [t]: "fix bug" });

  const { resolveTab } = await loadTabs(mock);
  const tab = await resolveTab(null, t);
  assert.equal(tab.id, 10, "the current task's group answers the default target");
  const explicit = await resolveTab(9, t);
  assert.equal(explicit.id, 9, "a tab of the session's other group is still reachable");
});

test("v1 (pre-session) storage migrates: visible to the user, unreachable by tools", async () => {
  const mock = makeChrome();
  // A pre-upgrade agent group "research competitors" holding one tab.
  mock.groups.set(55, { id: 55, title: "Research competitors", color: "green" });
  mock.tabs.set(9, { id: 9, windowId: 1, groupId: 55, url: "https://old.example", title: "", active: true });
  mock.storage.set("agentGroups", { "research competitors": { groupId: 55, lastUsed: Date.now() } });
  mock.storage.set("currentTask", "research competitors");

  const { tabsList, tabsClose, groupsSummary } = await loadTabs(mock);
  const summary = await groupsSummary();
  assert.equal(summary.length, 1, "legacy group still shows in the popup summary");
  assert.equal(summary[0].name, "research competitors");
  await assert.rejects(() => tabsList({}), /sessionToken/);
  await assert.rejects(
    () => tabsClose({ tabId: 9, sessionToken: "some-new-token" }),
    /not in your session's tab groups/,
    "legacy groups are not reachable through a fresh session"
  );
});

test("allowAllTabs policy widens access without a sessionToken", async () => {
  const mock = makeChrome();
  mock.storage.set("allowAllTabs", true);
  mock.tabs.set(9, { id: 9, windowId: 1, groupId: -1, url: "https://user.example", title: "", active: true });
  const { tabsList, resolveTab } = await loadTabs(mock);
  const res = await tabsList({});
  assert.equal(res.data.length, 1);
  assert.equal((await resolveTab(null, null)).id, 9);
});

test("reaper removes only idle groups, across sessions", async () => {
  const mock = makeChrome();
  const { tabsCreate, reapIdleGroups } = await loadTabs(mock);
  const a = await tabsCreate({ url: "https://a.example", task: "Research competitors" , longRunning: true});
  await tabsCreate({ url: "https://b.example", task: "Fix bug" , longRunning: true});
  // Backdate every group to beyond the 30-day TTL.
  const stored = mock.storage.get("agentGroups");
  for (const session of Object.values(stored)) {
    for (const entry of Object.values(session)) entry.lastUsed = Date.now() - 31 * 24 * 60 * 60 * 1000;
  }
  // Mark A's tab as the active one being read — its group must be skipped.
  for (const t of mock.tabs.values()) t.active = t.id === a.data.id;
  const reaped = await reapIdleGroups();
  assert.equal(reaped, 1, "only the idle group was reaped");
  const remaining = [...mock.tabs.values()];
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, a.data.id);
});

test("missing longRunning defaults to false on first call; non-boolean is rejected; joining keeps the group's answer", async () => {
  const mock = makeChrome();
  const { tabsCreate } = await loadTabs(mock);
  await assert.rejects(
    () => tabsCreate({ url: "https://a.example", task: "Research", longRunning: "yes" }),
    /"longRunning" must be true or false/
  );
  assert.equal([...mock.tabs.values()].length, 0, "a rejected call opens no tab");

  const first = await tabsCreate({ url: "https://a.example", task: "Research" });
  assert.equal(first.data.longRunning, false);
  assert.match(first.text, /closes itself after an hour idle/);
  assert.match(first.text, /"longRunning" was omitted, so it defaulted to false/);
  const joined = await tabsCreate({ url: "https://a.example/2", sessionToken: first.data.sessionToken });
  assert.equal(joined.data.groupId, first.data.groupId);
  assert.equal(joined.data.longRunning, false, "joining keeps the group's answer");
  assert.doesNotMatch(joined.text, /"longRunning" was omitted/);

  // The agent can revise the estimate for the current group without renaming it.
  const extended = await tabsCreate({ url: "https://a.example/3", sessionToken: first.data.sessionToken, longRunning: true });
  assert.equal(extended.data.groupId, first.data.groupId);
  assert.equal(extended.data.longRunning, true);
  assert.doesNotMatch(extended.text, /closes itself/);
});

test("reaper closes a short task's group after an hour idle, a long-running one only after 30 days", async () => {
  const mock = makeChrome();
  const { tabsCreate, reapIdleGroups } = await loadTabs(mock);
  const short = await tabsCreate({ url: "https://a.example", task: "Quick check", longRunning: false });
  const long = await tabsCreate({ url: "https://b.example", task: "Migration", longRunning: true });
  for (const t of mock.tabs.values()) t.active = false; // nobody is reading either group

  // 59 minutes idle: nothing happens.
  let stored = mock.storage.get("agentGroups");
  for (const session of Object.values(stored)) for (const e of Object.values(session)) e.lastUsed = Date.now() - 59 * 60 * 1000;
  assert.equal(await reapIdleGroups(), 0);
  assert.equal([...mock.tabs.values()].length, 2);

  // 61 minutes idle: only the short task's group closes, tabs and registry entry.
  stored = mock.storage.get("agentGroups");
  for (const session of Object.values(stored)) for (const e of Object.values(session)) e.lastUsed = Date.now() - 61 * 60 * 1000;
  assert.equal(await reapIdleGroups(), 1);
  const remaining = [...mock.tabs.values()];
  assert.deepEqual(remaining.map((t) => t.id), [long.data.id]);
  assert.ok(!mock.tabs.has(short.data.id));
  assert.equal(mock.storage.get("agentGroups")[short.data.sessionToken], undefined, "the short task's session has no groups left");
  assert.ok(mock.storage.get("agentGroups")[long.data.sessionToken]?.migration, "the long-running group is still registered");
});

test("groups stored before the longRunning flag keep the 30-day lifetime", async () => {
  const mock = makeChrome();
  const { tabsCreate, reapIdleGroups } = await loadTabs(mock);
  const a = await tabsCreate({ url: "https://a.example", task: "Legacy", longRunning: true });
  for (const t of mock.tabs.values()) t.active = false;
  const stored = mock.storage.get("agentGroups");
  for (const session of Object.values(stored)) {
    for (const e of Object.values(session)) {
      delete e.longRunning; // as written by a pre-flag extension
      e.lastUsed = Date.now() - 2 * 60 * 60 * 1000;
    }
  }
  assert.equal(await reapIdleGroups(), 0, "no flag means no short TTL");
  assert.ok(mock.tabs.has(a.data.id));
});

test("with allowAllTabs, addressing a group tab still counts as use, so a short task in progress is not reaped", async () => {
  const mock = makeChrome();
  const { tabsCreate, resolveTab, reapIdleGroups } = await loadTabs(mock);
  const a = await tabsCreate({ url: "https://a.example", task: "Quick check", longRunning: false });
  mock.storage.set("allowAllTabs", true);
  for (const t of mock.tabs.values()) t.active = false;
  const backdate = () => {
    for (const session of Object.values(mock.storage.get("agentGroups")))
      for (const e of Object.values(session)) e.lastUsed = Date.now() - 50 * 60 * 1000;
  };

  backdate();
  await resolveTab(a.data.id, a.data.sessionToken); // the agent is still working at minute 50
  assert.equal(await reapIdleGroups(), 0, "use with the token refreshed the idle clock");

  backdate();
  await resolveTab(a.data.id, null); // allowAllTabs lets the agent address the tab without a token
  assert.equal(await reapIdleGroups(), 0, "use without a token refreshed it too");

  backdate();
  await resolveTab(a.data.id, null);
  for (const session of Object.values(mock.storage.get("agentGroups")))
    for (const e of Object.values(session)) assert.ok(Date.now() - e.lastUsed < 60_000, "lastUsed was written");
  assert.ok(mock.tabs.has(a.data.id));
});

// The anchor, not the groups, says which window is the agent's — see the
// agentWindowId comment. Both cases below were the bug's aftermath: its groups
// sat in the user's window, which is exactly where the old lookup pointed.
test("a new task returns to the anchored window, past groups left in the user's", async () => {
  const mock = makeChrome();
  // An anchored agent window (2) holding only its pinned workspace tab, and a
  // task group parked in the user's window (1).
  mock.groups.set(70, { id: 70, title: "Old task", color: "blue", windowId: 1 });
  mock.tabs.set(9, { id: 9, windowId: 1, groupId: 70, url: "https://old.example", title: "", active: true, pinned: false });
  mock.tabs.set(10, { id: 10, windowId: 2, groupId: -1, url: "chrome-extension://test/workspace/workspace.html", title: "", active: true, pinned: true });
  mock.storage.set("agentGroups", { "tok-old": { "old task": { groupId: 70, lastUsed: Date.now() } } });

  const { tabsCreate } = await loadTabs(mock);
  mock.storage.set("separateWindow", true);

  const a = await tabsCreate({ url: "https://new.example", task: "Fresh", longRunning: true });
  assert.equal(mock.tabs.get(a.data.id).windowId, 2, "the anchored window, not the user's");
  assert.equal(a.data.newWindow, false, "and no second agent window was opened");
});

test("adopting a window takes the anchor with it, so later tasks follow", async () => {
  const mock = makeChrome();
  const { tabsCreate, adoptWindow } = await loadTabs(mock);
  mock.storage.set("separateWindow", true);
  const a = await tabsCreate({ url: "https://a.example", task: "Research", longRunning: true });
  const agentWin = mock.tabs.get(a.data.id).windowId;
  assert.notEqual(agentWin, 1);

  assert.equal(await adoptWindow(1), 1, "one group moved into the user's window");
  assert.equal(mock.tabs.get(a.data.id).windowId, 1, "the task's tab came along");
  const anchors = [...mock.tabs.values()].filter((t) => t.url.endsWith("workspace/workspace.html"));
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].windowId, 1, "the anchor marks the adopted window");
  assert.equal(anchors[0].pinned, true, "and is still pinned after the move");
  assert.equal([...mock.tabs.values()].filter((t) => t.windowId === agentWin).length, 0, "the old window is empty, so Chrome drops it");

  const b = await tabsCreate({ url: "https://b.example", task: "Later", longRunning: true });
  assert.equal(mock.tabs.get(b.data.id).windowId, 1, "a new task opens in the adopted window");
  assert.equal(b.data.newWindow, false);
});

test("render keeps a background tab painting, only when asked, and never by activating it", async () => {
  const mock = makeChrome();
  const { tabsCreate } = await loadTabs(mock);
  // cdp.js is shared by every test's tabs.js instance, and tab ids restart per mock.
  (await import(pathToFileURL(join(here, "..", "..", "extension", "tools", "cdp.js")).href)).ATTACHED.clear();
  const rendering = (tabId) =>
    mock.cdp.some((c) => c.tabId === tabId && c.method === "Page.startScreencast");

  const plain = await tabsCreate({ url: "https://example.com", task: "Rankings", longRunning: false });
  assert.equal(rendering(plain.data.id), false, "off by default: a background tab costs nothing extra");

  const { data } = await tabsCreate({ url: "https://openrouter.ai/rankings", sessionToken: plain.data.sessionToken, render: true });
  assert.ok(rendering(data.id), "render: true starts the screencast that keeps a background tab painting");
  assert.equal(mock.tabs.get(data.id).active, false, "without ever making the tab active");
  assert.deepEqual(mock.windowFocus, [], "or focusing a window");

  // A retry within the minute replays the first call's tab: render applies to it.
  const retried = await tabsCreate({ url: "https://example.com", sessionToken: plain.data.sessionToken, render: true });
  assert.equal(retried.data.id, plain.data.id, "the retry got the first call's tab");
  assert.ok(rendering(plain.data.id), "and render: true still took effect on it");
});

test("navigation and reload resume network capture before loading after an idle detach", async () => {
  const mock = makeChrome();
  const { tabsCreate, navigate, reload } = await loadTabs(mock);
  const cdp = await import("../../extension/tools/cdp.js");
  for (const id of [...cdp.ATTACHED]) cdp.dropTabState(id);
  const { data } = await tabsCreate({ url: "https://example.com", task: "Capture", longRunning: false });
  const args = { tabId: data.id, sessionToken: data.sessionToken };
  mock.chrome.tabs.onUpdated.addListener = (fn) => queueMicrotask(() => fn(data.id, { status: "complete" }));
  const update = mock.chrome.tabs.update;
  const checkCapture = () => {
    assert.ok(cdp.ATTACHED.has(data.id), "capture is attached before the page starts loading");
    assert.ok(mock.cdp.some((c) => c.tabId === data.id && c.method === "Network.enable"));
  };
  mock.chrome.tabs.update = async (...params) => { checkCapture(); return update(...params); };
  mock.chrome.tabs.reload = async () => checkCapture();
  await navigate({ ...args, url: "https://example.com/next" });
  await cdp.detachIdleDebuggers();
  assert.equal(cdp.ATTACHED.has(data.id), false);
  mock.cdp.length = 0;
  await reload(args);
  await cdp.detachIdleDebuggers();
  assert.equal(cdp.ATTACHED.has(data.id), false, "navigation does not retain its attachment indefinitely");
});

test("a refused debugger attachment does not prevent navigation away from a restricted page", async () => {
  const mock = makeChrome();
  const { tabsCreate, navigate } = await loadTabs(mock);
  const cdp = await import("../../extension/tools/cdp.js");
  for (const id of [...cdp.ATTACHED]) cdp.dropTabState(id);
  const { data } = await tabsCreate({ url: "chrome://newtab", task: "Navigate", longRunning: false });
  mock.chrome.debugger.attach = async () => { throw new Error("Cannot attach to this target"); };
  mock.chrome.tabs.onUpdated.addListener = (fn) => queueMicrotask(() => fn(data.id, { status: "complete" }));
  const result = await navigate({ tabId: data.id, sessionToken: data.sessionToken, url: "https://example.com" });
  assert.equal(result.data.url, "https://example.com");
});

test("remote scoped sessions stay inside their groups while local All tabs is enabled", async () => {
  const mock = makeChrome();
  mock.storage.set("allowAllTabs", true);
  const { tabsCreate, tabsList, resolveTab } = await loadTabs(mock);
  const scope = "scoped:0495a929-4001-4ed3-b7ca-7585df4a5411";
  const other = await tabsCreate({ url: "https://other.example", task: "Other", longRunning: false });
  await assert.rejects(resolveTab(undefined, scope), /No tabs/);
  const mine = await tabsCreate({ url: "https://mine.example", task: "Mine", longRunning: false, sessionToken: scope });
  assert.deepEqual((await tabsList({ sessionToken: scope })).data.map(t => t.id), [mine.data.id]);
  await assert.rejects(resolveTab(other.data.id, scope), /not in your session/);
  await chrome.tabs.group({ tabIds: [other.data.id], groupId: mine.data.groupId });
  assert.deepEqual((await tabsList({ sessionToken: scope })).data.map(t => t.id), [mine.data.id]);
  await assert.rejects(resolveTab(other.data.id, scope), /not in your session/);
  assert.equal((await resolveTab(other.data.id, null)).id, other.data.id);
});
