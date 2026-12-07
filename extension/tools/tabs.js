/**
 * Tab access policy.
 *
 * Every tab the agent creates lands in a tab group named after the task it
 * belongs to (e.g. "Research", or "Research competitors" at most — one word
 * if possible, two at most). The task name is the human-readable label of
 * the group; a first call that leaves it out gets the URL's host instead, so
 * a missing name never fails the call. Groups are scoped per agent
 * SESSION: tabs_create mints (or takes) a secret sessionToken and namespaces
 * that session's groups under it, so concurrent agents never share tabs even
 * when they pick the same task name. The token is the capability: tools see
 * and act only on the session's own groups. The user can widen access to all
 * tabs from the options page (allowAllTabs); the agent cannot change it.
 *
 * ONE SESSION, ONE GROUP. The group exists to hold every tab of one job, so
 * the name is asked for once and then fixed: a later tabs_create that names a
 * task joins the session's group anyway and says so. An agent calling the tool
 * has its attention on the sub-task in front of it ("check the popover"), not
 * on the job the user asked for, so any per-call naming path turns the group
 * into a group of one. Sessions still hold a map of groups because sessions
 * predating this rule (and the legacy namespace) have several; the read paths
 * keep serving all of them.
 */

import {
  ensureAttached, keepRendering, send, openDialog, forgetDialog, nextDialog, describeDialog, assertNoDialog, dialogOpenedError,
} from "./cdp.js";

const GROUPS_KEY = "agentGroups"; // { [sessionToken]: { [taskNameLower]: {groupId, lastUsed, longRunning} } }
const GROUP_TTL_MS = 30 * 24 * 60 * 60 * 1000; // reap long-running groups unused for 30 days
// A task the agent said would take under an hour is done an hour after its
// last use: the group closes itself instead of lingering for 30 days.
const SHORT_TASK_TTL_MS = 60 * 60 * 1000;
/** Idle time after which a group is reaped. Entries without the flag predate it and keep the long TTL. */
function groupTtlMs(entry) {
  return entry.longRunning === false ? SHORT_TASK_TTL_MS : GROUP_TTL_MS;
}
const REAP_ALARM = "taskwindow-reap-groups";
const CURRENT_TASK_KEY = "currentTask"; // { [sessionToken]: taskNameLower }
const LEGACY_GROUP_KEY = "agentTabGroupId";
const ALLOW_ALL_KEY = "allowAllTabs";
const SEPARATE_WINDOW_KEY = "separateWindow";
const DEFAULT_TASK = "TaskWindow"; // title of the pre-task-era fixed group (migration only)
/** Pinned anchor tab that keeps the shared agent window alive; outside every group, so no agent can close it. */
const workspaceUrl = () => chrome.runtime.getURL("workspace/workspace.html");

// chrome.storage has no transactions: serialize every read-modify-write so
// concurrent agent sessions can't clobber each other's registrations.
let storeQueue = Promise.resolve();
function serialized(fn) {
  const run = storeQueue.then(fn);
  storeQueue = run.then(
    () => {},
    () => {}
  );
  return run;
}

/**
 * Chrome's tab and tab-group calls can stall for tens of seconds right after
 * the machine wakes. Every tool passes through the serialized store queue, so
 * one stalled call there would hold every session's tools; bound them and say
 * what stalled instead. Timeouts are marked so callers never mistake one for
 * "the group is gone" and prune or recreate it.
 */
const CHROME_CALL_TIMEOUT_MS = 10_000;
function bounded(promise, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(
        `Chrome did not answer ${what} within ${CHROME_CALL_TIMEOUT_MS / 1000}s — it may still be waking up; retry in a moment`
      );
      err.chromeTimeout = true;
      reject(err);
    }, CHROME_CALL_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Chrome groups are editable by the person. Shared clients own only the
// tabs they opened during this extension worker's lifetime.
const scopedOwners = new Map();
function ownsTab(token, tab) {
  return !token?.startsWith("scoped:") || scopedOwners.get(tab.id) === token;
}

async function policyAllowsAll(sessionToken) {
  if (sessionToken?.startsWith("scoped:")) return false;
  const stored = await chrome.storage.local.get(ALLOW_ALL_KEY);
  return stored[ALLOW_ALL_KEY] === true;
}

/**
 * Extension pages are off limits to every tool. TaskWindow's own pages
 * (settings, popover, the responsive harness) run with the extension's rights:
 * its stored settings, such as allowAllTabs above, and Chrome's tab and
 * debugger calls. A tool that opened one or acted on one would be acting as
 * the extension, and "the agent cannot change it" would no longer hold. Chrome
 * keeps other extensions' pages out of reach by itself; they are refused here
 * all the same.
 */
// Any chain of schemes ending in chrome-extension: (blob:, view-source:), so
// an address that merely mentions one further in stays a web page.
const EXTENSION_PAGE = /^(?:[a-z][a-z0-9+.-]*:)*chrome-extension:/i;
const EXTENSION_PAGES_OFF_LIMITS =
  "Extension pages are off limits: TaskWindow tools do not open or act on a browser extension's own pages (chrome-extension://...), TaskWindow's included.";

function isExtensionPage(url) {
  return EXTENSION_PAGE.test(String(url || "").trim());
}

/** For every tool that opens an address the caller gives it. */
export function refuseExtensionUrl(url) {
  if (isExtensionPage(url)) throw new Error(EXTENSION_PAGES_OFF_LIMITS);
}

/**
 * For a tab a tool is about to act on. Its pending address counts: by the time
 * the tool runs, the page may have arrived. The responsive harness is the one
 * extension page a session holds on purpose, to screenshot and click the
 * frames in it, so it passes unless the tool runs the caller's own script
 * (`harness: false`).
 */
export function refuseExtensionPage(tab, { harness = true } = {}) {
  const shown = [tab.url, tab.pendingUrl].filter(isExtensionPage);
  if (!shown.length) return;
  const harnessUrl = chrome.runtime.getURL("responsive/responsive.html");
  if (harness && shown.every((url) => url.startsWith(harnessUrl))) return;
  throw new Error(`${EXTENSION_PAGES_OFF_LIMITS} Tab ${tab.id} shows one: navigate it to a web page or close it.`);
}

/** Default on: agent tabs open in their own window, not the user's. */
async function policySeparateWindow() {
  const stored = await chrome.storage.local.get(SEPARATE_WINDOW_KEY);
  return stored[SEPARATE_WINDOW_KEY] !== false;
}

function normalizeToken(sessionToken) {
  return typeof sessionToken === "string" && sessionToken.trim()
    ? sessionToken.trim().slice(0, 100)
    : null;
}

// Formats an already-chosen task name (fresh or recalled from a stored group
// title) without re-judging its word count — recalling an existing group
// must never fail just because it predates the word-count rule below.
function normalizeTask(name) {
  const trimmed = String(name || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  if (!trimmed) {
    throw new Error(
      'A task name is required: pass "task" describing what the tab group is about — one word if possible, two at most (e.g. "Research" or "Research competitors").'
    );
  }
  return trimmed;
}

// Enforced only where the caller is naming a NEW task group, not when
// recalling one that already exists (ensureTaskGroup, rememberedTask).
// Shorten rather than reject: a model that passes three words should get a
// working tab and a note, not a validation error it may retry in a loop.
function shortenTask(name) {
  const task = normalizeTask(name);
  const words = task.split(" ");
  if (words.length <= 2) return { task, shortenedFrom: null };
  return { task: words.slice(0, 2).join(" "), shortenedFrom: task };
}

function defaultTaskFromUrl(url) {
  try {
    const host = new URL(String(url || "")).hostname.replace(/^www\./i, "").trim();
    if (host) return host.slice(0, 60);
  } catch {}
  return "Browser";
}

function isGroupEntry(v) {
  return v != null && typeof v === "object" && typeof v.groupId === "number";
}

/**
 * Read all session namespaces. Read-only: migrations are normalized in memory
 * and persisted by the next serialized write. v1 shapes (pre-sessions flat
 * group map, scalar current task) migrate into the "" legacy namespace,
 * which tools can't reach — the groups stay visible to the user until reaped.
 */
async function agentGroups() {
  const stored = await chrome.storage.local.get(GROUPS_KEY);
  const raw = stored[GROUPS_KEY] || {};
  const map = {};
  const values = Object.values(raw);
  if (values.length > 0 && values.every((v) => isGroupEntry(v) || typeof v === "number")) {
    map[""] = {};
    for (const [name, entry] of Object.entries(raw)) {
      map[""][name] =
        typeof entry === "number" ? { groupId: entry, lastUsed: Date.now() } : entry;
    }
  } else {
    for (const [token, tasks] of Object.entries(raw)) {
      if (tasks == null || typeof tasks !== "object") continue;
      const inner = {};
      for (const [name, entry] of Object.entries(tasks)) {
        if (typeof entry === "number") inner[name] = { groupId: entry, lastUsed: Date.now() };
        else if (isGroupEntry(entry)) inner[name] = entry;
      }
      if (Object.keys(inner).length) map[token] = inner;
    }
  }
  // Migrate the pre-task-era fixed group, if one still exists.
  if (Object.keys(map).length === 0) {
    const legacy = await chrome.storage.local.get(LEGACY_GROUP_KEY);
    const id = legacy[LEGACY_GROUP_KEY];
    if (id != null) {
      try {
        await chrome.tabGroups.get(id);
        map[""] = { [DEFAULT_TASK.toLowerCase()]: { groupId: id, lastUsed: Date.now() } };
      } catch {}
    }
  }
  return map;
}

async function saveAgentGroups(map) {
  await chrome.storage.local.set({ [GROUPS_KEY]: map });
}

async function currentTaskMap() {
  const stored = await chrome.storage.local.get(CURRENT_TASK_KEY);
  const raw = stored[CURRENT_TASK_KEY];
  if (raw == null) return {};
  if (typeof raw === "string") return { "": raw }; // v1 scalar → legacy "" session
  return raw && typeof raw === "object" ? raw : {};
}

async function currentTaskName(sessionToken) {
  const token = normalizeToken(sessionToken);
  if (token == null) return null;
  const map = await currentTaskMap();
  return map[token] || null;
}

/** Must run inside serialized() — reads, mutates, and writes the task map. */
async function writeCurrentTask(token, taskLower) {
  const map = await currentTaskMap();
  map[token] = taskLower;
  await chrome.storage.local.set({ [CURRENT_TASK_KEY]: map });
}

/** Record that a session's task group was just used (throttled write). */
async function touchGroup(token, nameLower) {
  if (token == null) return;
  await serialized(async () => {
    const all = await agentGroups();
    const entry = all[token]?.[nameLower];
    if (!entry) return;
    const now = Date.now();
    if (now - entry.lastUsed > 30_000) {
      entry.lastUsed = now;
      await saveAgentGroups(all);
    }
  });
}

/** Group ids this session may touch. Dead ids are pruned lazily. */
async function allowedGroupIds(sessionToken) {
  const token = normalizeToken(sessionToken);
  if (token == null) return { ids: [], map: {} };
  return serialized(async () => {
    const all = await agentGroups();
    const session = { ...(all[token] || {}) };
    const ids = [];
    for (const [name, entry] of Object.entries(session)) {
      try {
        await bounded(chrome.tabGroups.get(entry.groupId), "tabGroups.get");
        ids.push(entry.groupId);
      } catch (err) {
        if (err?.chromeTimeout) throw err;
        delete session[name];
      }
    }
    if (Object.keys(session).length !== Object.keys(all[token] || {}).length) {
      if (Object.keys(session).length) all[token] = session;
      else delete all[token];
      await saveAgentGroups(all);
    }
    return { ids, map: session };
  });
}

// Thrown only when the call carried no sessionToken, so it says that first. An
// agent that dropped the token from one call reads "call tabs_create first" as
// "your tab is gone" and stops passing the token it still has.
const NEED_SESSION =
  'This call has no "sessionToken". Browser tools are scoped per agent session: pass the ' +
  "sessionToken your tabs_create returned (earlier results end with a \"session: ...\" line " +
  "that repeats it) in every browser tool call, this one included, alongside any tabId or ref. " +
  "Call tabs_create first only if this session has not opened a tab yet.";

/**
 * Deliberately says nothing about *why* the tab is out of reach: it may belong
 * to another session, to the user, or not exist at all. Distinguishing those
 * would let an agent map the browser by probing tab ids, and the remedy is the
 * same in every case.
 */
function deniedError(tabId) {
  return new Error(
    `Access denied: tab ${tabId} is not in your session's tab groups. ` +
      `Use tabs_list to see your tabs, or tabs_create (with a task name and your sessionToken) ` +
      `to open one in your own session; the user can allow all tabs from the extension's options page.`
  );
}

/**
 * Record use of whichever session group holds `tab`, if any. Independent of
 * the access policy: with allowAllTabs the agent may address a group tab
 * without its token (or with one), and the reaper's idle clock must still
 * see that use — a short task's group closes an hour after its last use.
 */
async function touchGroupOfTab(tab) {
  if (tab.groupId == null || tab.groupId < 0) return;
  const all = await agentGroups();
  for (const [token, session] of Object.entries(all)) {
    for (const [name, entry] of Object.entries(session)) {
      if (entry.groupId === tab.groupId) return touchGroup(token, name);
    }
  }
}

async function assertAllowedTab(tab, sessionToken) {
  if (await policyAllowsAll(sessionToken)) {
    await touchGroupOfTab(tab);
    return;
  }
  const token = normalizeToken(sessionToken);
  if (token == null) throw new Error(NEED_SESSION);
  const { ids } = await allowedGroupIds(token);
  if (!ids.includes(tab.groupId)) throw deniedError(tab.id);
  await touchGroupOfTab(tab);
}

/**
 * The tab a tool acts on, checked against the session's access. A tab behind a
 * page dialog answers nothing, so by default this fails fast naming the dialog
 * (the one choke point every per-tab tool passes, so no tool can hang on it);
 * only tools that work on a blocked tab pass { allowDialog: true }. A tab that
 * shows an extension page is refused here for the same reason, so no tool can
 * forget to (see refuseExtensionPage); only closing it or navigating it away
 * passes { allowExtensionPage: true }.
 */
export async function resolveTab(tabId, sessionToken, { allowDialog = false, allowExtensionPage = false } = {}) {
  const tab = await findTab(tabId, sessionToken);
  if (!ownsTab(sessionToken, tab)) throw deniedError(tab.id);
  if (sessionToken?.startsWith("scoped:") && !allowExtensionPage && !/^https?:/i.test(tab.url || tab.pendingUrl || "")) {
    throw new Error("Shared sessions can act on HTTP and HTTPS pages only");
  }
  if (!allowExtensionPage) refuseExtensionPage(tab);
  if (!allowDialog) assertNoDialog(tab.id);
  return tab;
}

async function findTab(tabId, sessionToken) {
  const token = normalizeToken(sessionToken);
  if (tabId != null) {
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (err) {
      // Under the default policy a missing tab and someone else's tab must look
      // identical, or the difference between the two errors reveals which ids
      // are live. With allowAllTabs there is nothing to hide, so say it plainly.
      if (!(await policyAllowsAll(token))) throw deniedError(tabId);
      throw err;
    }
    await assertAllowedTab(tab, token);
    return tab;
  }
  // Default target: the active tab of this session's current-task group, then
  // its other groups, then (if the user widened the policy) the active tab.
  if (token == null) {
    if (await policyAllowsAll(token)) {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (active) return active;
    }
    throw new Error(NEED_SESSION);
  }
  const { ids, map } = await allowedGroupIds(token);
  const current = await currentTaskName(token);
  const candidates = [];
  if (current && map[current] != null) candidates.push({ name: current, groupId: map[current].groupId });
  for (const [name, entry] of Object.entries(map)) {
    if (!candidates.some((c) => c.groupId === entry.groupId)) candidates.push({ name, groupId: entry.groupId });
  }
  for (const { name, groupId } of candidates) {
    const groupTabs = (await chrome.tabs.query({ groupId })).filter((t) => ownsTab(token, t));
    const active = groupTabs.find((t) => t.active);
    if (active) {
      await touchGroup(token, name);
      return active;
    }
    if (groupTabs.length > 0) {
      await touchGroup(token, name);
      return groupTabs[groupTabs.length - 1];
    }
  }
  if (await policyAllowsAll(token)) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active) return active;
  }
  throw new Error("No tabs in this session's tab groups yet — use tabs_create (with a task name) to open one.");
}

/**
 * Put a tab into the session's group for `task`, reusing an existing group
 * of the same name within the session (never a duplicate). Records the
 * session's current task. `longRunning` (boolean) sets the group's lifetime
 * (see groupTtlMs); when undefined the group keeps what it has, and a group
 * made here takes `newGroupLongRunning` (a default must never overwrite the
 * answer an existing group already holds).
 */
async function ensureTaskGroup(tabId, taskName, sessionToken, longRunning, windowId, newGroupLongRunning) {
  const token = normalizeToken(sessionToken);
  if (token == null) throw new Error(NEED_SESSION);
  const task = normalizeTask(taskName);
  return serialized(async () => {
    const all = await agentGroups();
    const session = { ...(all[token] || {}) };
    const key = task.toLowerCase();
    let groupId = session[key]?.groupId;
    const lifetime = (existing) => ({
      longRunning: typeof longRunning === "boolean" ? longRunning : existing ? existing.longRunning : newGroupLongRunning,
    });
    if (groupId != null) {
      try {
        await bounded(chrome.tabGroups.get(groupId), "tabGroups.get");
        await bounded(chrome.tabs.group({ tabIds: [tabId], groupId }), "tabs.group");
        await bounded(chrome.tabGroups.update(groupId, { color: "blue" }), "tabGroups.update");
        session[key] = { groupId, lastUsed: Date.now(), ...lifetime(session[key]) };
        all[token] = session;
        await saveAgentGroups(all);
        await writeCurrentTask(token, key);
        return { groupId, task, longRunning: session[key].longRunning !== false };
      } catch (err) {
        if (err?.chromeTimeout) throw err;
        groupId = null; // group was closed; recreate below
      }
    }
    // A new group is born in Chrome's *current* window unless createProperties
    // says otherwise — and for a service worker that is the last-focused
    // window, i.e. the user's — and Chrome moves the tab there to join it.
    // Pin the group to the window the tab is already in.
    // Every caller has just created the tab and knows its window; ask Chrome
    // only if one didn't say. This runs inside the store queue, which every
    // session's tools share — one fewer call that can stall there after a wake.
    const wid = windowId ?? (await bounded(chrome.tabs.get(tabId), "tabs.get")).windowId;
    groupId = await bounded(
      chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: wid } }),
      "tabs.group"
    );
    await bounded(chrome.tabGroups.update(groupId, { title: task, color: "blue" }), "tabGroups.update");
    session[key] = { groupId, lastUsed: Date.now(), ...lifetime(null) };
    all[token] = session;
    await saveAgentGroups(all);
    await writeCurrentTask(token, key);
    return { groupId, task, longRunning: session[key].longRunning !== false };
  });
}

/** Surface a task group: focus its window and highlight its active tab. */
export async function focusGroup(name, sessionToken) {
  const key = String(name || "").toLowerCase();
  const token = normalizeToken(sessionToken);
  const all = await agentGroups();
  const ns =
    token != null && all[token]?.[key] != null
      ? token
      : Object.keys(all).find((t) => all[t][key] != null);
  if (ns == null) return false;
  const tabs = await chrome.tabs.query({ groupId: all[ns][key].groupId });
  if (tabs.length === 0) return false;
  const active = tabs.find((t) => t.active) ?? tabs[tabs.length - 1];
  await chrome.tabs.update(active.id, { active: true });
  await chrome.windows.update(tabs[0].windowId, { focused: true });
  return true;
}

/**
 * Make `windowId` the agent's home window: move every session's task groups
 * into it (several groups can share one window). Future tabs follow their
 * group, so they land here too.
 */
export async function adoptWindow(windowId) {
  const all = await agentGroups();
  let moved = 0;
  for (const [token, session] of Object.entries(all)) {
    for (const [name, entry] of Object.entries(session)) {
      const gid = entry.groupId;
      let tabs = [];
      try {
        tabs = await chrome.tabs.query({ groupId: gid });
      } catch {
        continue;
      }
      if (tabs.length === 0) continue;
      const tabIds = tabs.map((t) => t.id);
      // index: -1 = append at the end of the destination window (Chrome requires
      // an explicit index when moving an array of tabs).
      await chrome.tabs.move(tabIds, { windowId, index: -1 });
      try {
        // Moving between windows can dissolve the group — re-form it here.
        await chrome.tabs.group({ tabIds, groupId: gid });
      } catch {
        const fresh = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
        await chrome.tabGroups.update(fresh, { title: name, color: "blue" });
        session[name].groupId = fresh;
      }
      await touchGroup(token, name);
      moved++;
    }
  }
  if (moved > 0) await saveAgentGroups(all);
  await moveAnchorTo(windowId);
  return moved;
}

/**
 * Put the anchor in `windowId`, so the window the user picked is the one new
 * tasks open in. Moving it empties the old agent window, which Chrome then
 * closes — the point of adopting. A stray anchor left over elsewhere (the user
 * reopened a closed window) loses the tie in agentWindowId: the groups are here.
 */
async function moveAnchorTo(windowId) {
  const anchored = await anchorTabs();
  if (anchored.some((t) => t.windowId === windowId)) return;
  const anchor = anchored[0];
  if (anchor) {
    await chrome.tabs.move(anchor.id, { windowId, index: -1 });
  } else {
    const tab = await chrome.tabs.create({ url: workspaceUrl(), windowId, active: false });
    anchored.push(tab);
    await chrome.tabs.update(tab.id, { pinned: true });
    return;
  }
  // A cross-window move can drop the pin; the anchor is only an anchor pinned.
  await chrome.tabs.update(anchor.id, { pinned: true });
}

/** Summary for the toolbar popover: agent task groups that still have tabs. */
export async function groupsSummary() {
  const all = await agentGroups();
  const currentMap = await currentTaskMap();
  let recentToken = null;
  let recentTs = -1;
  for (const [token, session] of Object.entries(all)) {
    for (const entry of Object.values(session)) {
      if (entry.lastUsed > recentTs) {
        recentTs = entry.lastUsed;
        recentToken = token;
      }
    }
  }
  const currentTask = recentToken != null ? currentMap[recentToken] : null;
  const groups = [];
  for (const [token, session] of Object.entries(all)) {
    for (const [name, entry] of Object.entries(session)) {
      try {
        const tabs = await chrome.tabs.query({ groupId: entry.groupId });
        if (tabs.length > 0) {
          groups.push({
            name,
            token,
            tabCount: tabs.length,
            windowId: tabs[0].windowId,
            current: token === recentToken && name === currentTask,
          });
        }
      } catch {}
    }
  }
  return groups;
}

/**
 * Reap task groups no session has used in their TTL (an hour for tasks the
 * agent said take under an hour, 30 days otherwise). Safety rails: only
 * group ids in our own registry are ever touched (never the user's or
 * another extension's groups), and a group is skipped while any of its tabs
 * is the active tab in its window — the user may be reading it.
 */
export async function reapIdleGroups() {
  return serialized(async () => {
    const all = await agentGroups();
    const now = Date.now();
    let reaped = 0;
    for (const [token, session] of Object.entries(all)) {
      for (const [name, entry] of Object.entries(session)) {
        let groupTabs = [];
        try {
          groupTabs = (await chrome.tabs.query({ groupId: entry.groupId })).filter((t) => ownsTab(token, t));
        } catch {
          delete session[name];
          continue;
        }
        if (groupTabs.length === 0) {
          delete session[name];
          continue;
        }
        const userReadingIt = groupTabs.some((t) => t.active);
        if (userReadingIt || now - entry.lastUsed < groupTtlMs(entry)) continue;
        try {
          await chrome.tabs.remove(groupTabs.map((t) => t.id));
          reaped++;
        } catch {}
        delete session[name];
      }
    }
    for (const token of Object.keys(all)) {
      if (Object.keys(all[token]).length === 0) delete all[token];
    }
    await saveAgentGroups(all);
    return reaped;
  });
}

export function initGroupReaper() {
  chrome.tabs.onRemoved.addListener((id) => scopedOwners.delete(id));
  chrome.alarms.create(REAP_ALARM, { periodInMinutes: 5 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === REAP_ALARM) reapIdleGroups().catch(() => {});
  });
}

export { ensureTaskGroup, currentTaskName, normalizeToken };

export async function tabsList({ sessionToken } = {}) {
  const token = normalizeToken(sessionToken);
  const allowAll = await policyAllowsAll(token);
  if (!allowAll && token == null) throw new Error(NEED_SESSION);

  const { ids, map } = await allowedGroupIds(token);
  const visible = allowAll
    ? await chrome.tabs.query({})
    : ids.length
      ? (await Promise.all(ids.map((gid) => chrome.tabs.query({ groupId: gid })))).flat()
      : [];

  const tabs = visible.filter((tab) => ownsTab(token, tab));
  const titleFor = (t) => {
    if (allowAll && t.groupId == null) return "";
    const entry = Object.entries(map).find(([, e]) => e.groupId === t.groupId);
    return entry ? entry[0] : "";
  };

  return {
    data: tabs.map((t) => ({
      id: t.id,
      title: t.title,
      url: t.url || t.pendingUrl || "",
      active: t.active,
      windowId: t.windowId,
      task: titleFor(t) || undefined,
      dialog: openDialog(t.id) || undefined,
    })),
    text:
      tabs.length > 0
        ? tabs
            .map((t) => {
              const task = titleFor(t);
              const dialog = openDialog(t.id);
              return `${t.id}. ${t.title || "(untitled)"} — ${t.url || t.pendingUrl || "about:blank"}${t.active ? "  [active]" : ""}${task ? `  [task: ${task}]` : ""}` +
                (dialog ? `  [blocked by ${describeDialog(dialog)}; answer it with the dialog tool]` : "");
            })
            .join("\n")
        : "no tabs in this session's groups yet — use tabs_create (with a task name) to open one",
  };
}

/**
 * Chrome sometimes raises a window as a side effect of tab creation, even for
 * background tabs. If focus moved and we didn't ask for it, hand it back.
 * Best effort: works between Chrome windows; can't restore focus to a
 * non-Chrome app the user was working in. Only when Chrome is frontmost
 * (`focused`): if the user is in another app, nothing visible moved, and
 * focusing a Chrome window then would pull them out of that app.
 */
async function restoreFocusIfStolen(previousWindowId) {
  if (previousWindowId == null) return;
  try {
    const { id, focused } = await chrome.windows.getLastFocused();
    if (focused && id !== previousWindowId) await chrome.windows.update(previousWindowId, { focused: true });
  } catch {}
}


/**
 * The window already hosting the agent's work, or null if there is none.
 *
 * A Chrome window holds many tab groups, so every task joins one shared agent
 * window rather than opening its own — concurrent agents included.
 *
 * The pinned workspace anchor is what identifies that window. Where a group
 * happens to sit is only an inference, and a bad one: anything that moves a
 * group (Chrome moving a tab to join a group in another window, a drag, a
 * window merge on restore) silently redefined which window was the agent's,
 * and every later task followed it there — into the user's window. The anchor
 * is a fact, and adoptWindow moves it when the user picks a window instead.
 *
 * Groups still speak when the anchor cannot: they break a tie between several
 * anchored windows (the agent's is the one with live work, most recently used
 * first) and stand in when no anchor is left at all.
 */
async function agentWindowId() {
  const anchored = await anchorTabs();
  if (anchored.length === 1) return anchored[0].windowId;

  const all = await agentGroups();
  const entries = Object.values(all)
    .flatMap((session) => Object.values(session))
    .sort((a, b) => b.lastUsed - a.lastUsed);
  for (const { groupId } of entries) {
    try {
      const tabs = await chrome.tabs.query({ groupId });
      if (tabs.length === 0) continue;
      const { windowId } = tabs[0];
      // With no anchor anywhere, live work is the best evidence there is.
      if (anchored.length === 0) return windowId;
      if (anchored.some((t) => t.windowId === windowId)) return windowId;
    } catch {}
  }
  return anchored[0]?.windowId ?? null;
}

/**
 * The pinned workspace tabs, one per window that has ever anchored the agent.
 * Not query({url}): match patterns only cover http(s)/file, so a
 * chrome-extension URL there matches nothing. `pinned` is a plain filter;
 * compare URLs ourselves.
 */
async function anchorTabs() {
  try {
    const pinned = await chrome.tabs.query({ pinned: true });
    return pinned.filter((t) => t.url === workspaceUrl());
  } catch {
    return [];
  }
}

/**
 * A tabs_create whose result never made it back (the daemon gave up waiting
 * while Chrome was slow to wake) still opened its tab — and the agent, having
 * no result, calls again. Without a token a retry and a second agent look the
 * same, so the daemon mints the session token on the first call and names it
 * in the timeout error: the retry with the same token, task and url is then
 * provably the same caller and gets the tab the first call opened — whether
 * that call is still in flight or finished within the last minute — instead
 * of a second tab in a second group. The token is the capability: without one
 * the key is unique per call and nothing is coalesced.
 */
const createsInFlight = new Map(); // key -> Promise<result>
const createsDone = new Map(); // key -> { result, at }
const RETRY_WINDOW_MS = 60_000;

function replayed(result) {
  return {
    ...result,
    data: { ...result.data, replayed: true },
    text:
      `${result.text}\nnote: an identical tabs_create from this session already opened this tab within the last minute ` +
      "(its result may not have reached you) — no second tab was opened",
  };
}

/**
 * The task group a session is working in, by display title, or null if it has
 * none yet. The current-task map stores the lowercased key, so the title comes
 * from the group itself.
 */
async function rememberedTask(token) {
  const current = await currentTaskName(token);
  const entry = current ? (await agentGroups())[token]?.[current] : null;
  if (!entry) return null;
  const title = await chrome.tabGroups.get(entry.groupId).then((g) => g?.title, () => null);
  return normalizeTask(title || current);
}

export async function tabsCreate({ url, task, longRunning, sessionToken, render } = {}) {
  refuseExtensionUrl(url);
  const token = normalizeToken(sessionToken) || crypto.randomUUID();
  // The task names the session's one group, so it is read once and then fixed:
  // once the session has a group, every later tab joins it and a `task` given
  // anyway is reported back, not applied (see the ONE SESSION, ONE GROUP note
  // at the top). Only the name that will actually be used is validated.
  const remembered = await rememberedTask(token);
  const named = String(task ?? "").trim();
  const creating = remembered == null; // this call names the session's group
  if (longRunning !== undefined && typeof longRunning !== "boolean") {
    throw new Error('"longRunning" must be true or false');
  }
  // When a session opens its first tab without "task" or "longRunning", fall
  // back to the URL's host and longRunning: false instead of throwing: a
  // smaller model can otherwise repeat the identical call until the harness
  // stops the turn. The note below tells the caller what was chosen.
  let taskUsed;
  let defaultedTask = false;
  let shortenedTaskFrom = null;
  if (creating) {
    if (!named) {
      taskUsed = defaultTaskFromUrl(url);
      defaultedTask = true;
    } else {
      const shortened = shortenTask(task);
      taskUsed = shortened.task;
      shortenedTaskFrom = shortened.shortenedFrom;
    }
  } else {
    taskUsed = remembered;
  }
  const defaultedLongRunning = creating && longRunning === undefined;
  // Re-passing the group's own name is not an ignored name: it is the name.
  const renamed = !creating && named ? normalizeTask(task) : null;
  const ignoredTask = renamed != null && renamed.toLowerCase() !== taskUsed.toLowerCase() ? renamed : null;
  // An ignored name takes its answer with it: it was given for the sub-task the
  // agent thought it was starting, so honouring it would let a stray name cut
  // the whole job's group down to the one-hour lifetime. `longRunning` alone
  // still revises the group — that one is unambiguous.
  const droppedLongRunning = ignoredTask != null && typeof longRunning === "boolean";
  const longRunningUsed = droppedLongRunning ? undefined : longRunning;
  // The false default applies only to a group this call makes. A same-named
  // group the session already holds keeps its own answer: defaulting it to
  // false would close a 30-day group's tabs after an hour idle.
  const newGroupLongRunning = defaultedLongRunning ? false : undefined;
  const key = [token, taskUsed.toLowerCase(), String(url || "")].join("\n");

  // The note is about THIS call, so it is added outside the coalescing cache:
  // a replayed result must not inherit the previous caller's naming.
  const withNote = (result) => {
    const notes = [];
    if (defaultedTask) {
      notes.push(`"task" was omitted on the first call, so the tab group was named "${taskUsed}"`);
    } else if (shortenedTaskFrom != null) {
      notes.push(`"task" "${shortenedTaskFrom}" had more than two words, so the tab group was named "${taskUsed}"`);
    }
    if (defaultedLongRunning && result.data?.longRunning === false) {
      notes.push(
        '"longRunning" was omitted, so it defaulted to false (the group closes after an hour idle; pass longRunning: true without "task" to keep it for 30 days)'
      );
    }
    if (ignoredTask != null) {
      notes.push(
        `this session's tab group is "${taskUsed}" and holds every tab of this job, ` +
          `so "${ignoredTask}" was not used as a name and no second group was made — omit "task" from now on` +
          (droppedLongRunning
            ? `; "longRunning" was not applied either, since it answered for "${ignoredTask}" rather than this group — pass it without "task" to change this group's answer`
            : "")
      );
    }
    if (notes.length === 0) return result;
    return {
      ...result,
      data: ignoredTask != null ? { ...result.data, ignoredTask } : result.data,
      text: `${result.text}\nnote: ${notes.join("; ")}`,
    };
  };

  // A replay hands back the tab the first call opened, which this call may
  // want rendering even though that one didn't.
  const replay = async (result) => {
    if (render) await keepRendering(result.data.id).catch(() => {});
    return withNote(replayed(result));
  };
  const inFlight = createsInFlight.get(key);
  if (inFlight) return replay(await inFlight);
  const done = createsDone.get(key);
  if (done && Date.now() - done.at < RETRY_WINDOW_MS && (await chrome.tabs.get(done.result.data.id).then(() => true, () => false))) {
    return replay(done.result);
  }
  createsDone.delete(key);

  const run = openInTaskGroup({ url, taskUsed, token, longRunning: longRunningUsed, newGroupLongRunning, render });
  createsInFlight.set(key, run);
  try {
    const result = await run;
    for (const [k, v] of createsDone) if (Date.now() - v.at >= RETRY_WINDOW_MS) createsDone.delete(k);
    createsDone.set(key, { result, at: Date.now() });
    return withNote(result);
  } finally {
    createsInFlight.delete(key);
  }
}

async function openInTaskGroup({ url, taskUsed, token, longRunning, newGroupLongRunning, render }) {
  const startedAt = Date.now();
  const separateWindow = await policySeparateWindow();
  const all = await agentGroups();
  const existingGroupId = all[token]?.[taskUsed.toLowerCase()]?.groupId;

  // Always a background tab: `tabs.create` defaults to active, which would
  // switch what the window shows. A background tab still renders and takes
  // input, so nothing ever needs to bring it forward.
  let tab;
  let createdNewWindow = false;
  const previouslyFocused = (await chrome.windows.getLastFocused().catch(() => null))?.id ?? null;

  if (separateWindow) {
    // Work in the agent's window, never the user's: this task's own group if it
    // already has one, else whatever window the agent is already using, else a
    // new window on first use.
    let windowId = null;
    if (existingGroupId != null) {
      try {
        const groupTabs = await chrome.tabs.query({ groupId: existingGroupId });
        if (groupTabs.length > 0) windowId = groupTabs[0].windowId;
      } catch {}
    }
    if (windowId == null) windowId = await agentWindowId();
    if (windowId != null) {
      tab = await chrome.tabs.create({ url, active: false, windowId });
    } else {
      // First use: a fresh agent window, anchored by a pinned tab outside any
      // group. Chrome drops a window with its last tab, and one task finishing
      // must not take the shared window (and wherever the user put it) away
      // from every other agent — and no agent can close a tab it can't reach.
      // Sized so a 1:1 CSS-pixel screenshot stays under the vision models'
      // native resolution (~1568px long edge): a wider viewport is downscaled
      // by the model API, and the coordinates it reads off the image drift.
      // Chrome clamps to the screen; the user may resize the window later.
      const win = await chrome.windows.create({ url: workspaceUrl(), focused: false, width: 1280, height: 900 });
      const anchor = win.tabs?.[0];
      if (!anchor) throw new Error("window was created but Chrome returned no tab");
      await chrome.tabs.update(anchor.id, { pinned: true });
      tab = await chrome.tabs.create({ url, active: false, windowId: win.id });
      createdNewWindow = true;
    }
    // The agent window never takes focus. The user is in their own window or
    // another app entirely; Chrome sometimes raises a window on tab creation
    // regardless, so hand focus straight back.
    await restoreFocusIfStolen(previouslyFocused);
  } else {
    tab = await chrome.tabs.create({ url, active: false });
  }
  // Before the page gets far: one that loads unseen may never fetch what it
  // only loads once shown. A failure is reported, not thrown: the tab is not
  // in its group yet, and throwing here would strand it.
  let renderError = null;
  if (render) await keepRendering(tab.id).catch((err) => (renderError = err.message));
  const createdAt = Date.now();

  // A tab is only ever the agent's inside a task group: outside one it is
  // reachable by no session and shows in no popover list. If grouping fails
  // (or stalls, see bounded), close the tab again rather than strand it.
  let groupId, taskName, isLongRunning;
  try {
    ({ groupId, task: taskName, longRunning: isLongRunning } = await ensureTaskGroup(tab.id, taskUsed, token, longRunning, tab.windowId, newGroupLongRunning));
  } catch (err) {
    await chrome.tabs.remove(tab.id).catch(() => {});
    throw new Error(`could not put the new tab in the "${taskUsed}" group (${err.message}); closed it again — retry`);
  }
  if (token.startsWith("scoped:")) scopedOwners.set(tab.id, token);
  const timing = { createMs: createdAt - startedAt, groupMs: Date.now() - createdAt };

  // Agents open the same page again when they've lost track of the tab they
  // already have, and nothing told them. Don't dedupe silently (two tabs of one
  // URL is sometimes deliberate) — point at the existing tab instead.
  const sameUrl = (u) => String(u || "").split("#")[0];
  const duplicates = (await chrome.tabs.query({ groupId }))
    .filter((t) => t.id !== tab.id && sameUrl(t.url || t.pendingUrl) === sameUrl(url))
    .map((t) => t.id);

  return {
    data: {
      id: tab.id,
      title: tab.title,
      url: tab.url || url,
      groupId,
      task: taskName,
      longRunning: isLongRunning,
      sessionToken: token,
      newWindow: createdNewWindow,
      alreadyOpenIn: duplicates,
      timing,
    },
    text:
      `opened tab ${tab.id} in the "${taskName}" group${createdNewWindow ? " in a new window" : ""}: ${tab.url || url}` +
      ` — sessionToken ${token}: pass it as "sessionToken" in every subsequent browser tool call` +
      (isLongRunning ? "" : " (short task: this group closes itself after an hour idle)") +
      (renderError ? `\nnote: could not keep this tab rendering (${renderError}) — it renders like any background tab` : "") +
      (duplicates.length
        ? `\nnote: this group already had ${duplicates.length === 1 ? "tab" : "tabs"} ${duplicates.join(", ")} at this URL — next time use reload or navigate on that tab instead of opening another`
        : ""),
  };
}

export async function tabsClose({ tabId, sessionToken } = {}) {
  // Via resolveTab, not a bare tabs.get: it is the one place that looks a tab
  // up and checks it, so closing cannot leak which ids exist.
  const tab = await resolveTab(tabId, sessionToken, { allowDialog: true, allowExtensionPage: true });
  await chrome.tabs.remove(tab.id);
  return { text: `closed tab ${tab.id}` };
}

/** Resolve true once the tab fires its load event, false after `ms` — so agents don't race page loads. */
function waitForLoad(tabId, ms = 10_000) {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => cleanup(false), ms);
    function listener(id, info) {
      if (id === tabId && info.status === "complete") cleanup(true);
    }
    function cleanup(didLoad) {
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(didLoad);
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

/** Shared tail of navigate/reload: the tab's state once the load settled (or the tab vanished). */
async function loadOutcome(tabId, settled, verb) {
  let fresh;
  try {
    fresh = await chrome.tabs.get(tabId);
  } catch {
    return { text: `tab ${tabId} closed during ${verb}` };
  }
  return {
    data: { tabId, url: fresh.url, title: fresh.title, loadTimedOut: !settled },
    text: `tab ${tabId} now at ${fresh.url}${fresh.title ? ` — "${fresh.title}"` : ""}${!settled ? " (load event did not fire within 10s; the page may still be loading)" : ""}`,
  };
}

/**
 * Start a navigation or reload and wait for its load, unless the page opens a
 * dialog first. A page with unsaved changes asks "Leave site?" before it lets
 * the tab go; that dialog is drawn outside the page, so without this the load
 * just times out and the tab sits blocked behind a question nobody sees.
 * onUnsaved "discard" answers it with Leave; anything else answers Stay, so
 * work is never thrown away unless the agent asked for that.
 */
async function loadUnlessAsked(tabId, start, verb, onUnsaved) {
  const dialog = nextDialog(tabId);
  const loaded = (async () => {
    await start();
    return { settled: await waitForLoad(tabId) };
  })();
  let outcome;
  try {
    outcome = await Promise.race([loaded, dialog.promise.then((asked) => ({ asked }))]);
  } finally {
    dialog.cancel();
  }
  if (!outcome.asked) return loadOutcome(tabId, outcome.settled, verb);
  loaded.catch(() => {});
  if (outcome.asked.type !== "beforeunload") throw dialogOpenedError(tabId, outcome.asked);
  const discard = onUnsaved === "discard";
  await send(tabId, "Page.handleJavaScriptDialog", { accept: discard });
  forgetDialog(tabId);
  if (discard) {
    const result = await loadOutcome(tabId, await waitForLoad(tabId), verb);
    result.text += "\n(the page had unsaved changes; discarded them as asked)";
    return result;
  }
  return {
    data: { tabId, blocked: "unsaved changes" },
    text:
      `Blocked: the page in tab ${tabId} has unsaved changes and asked to confirm leaving. Kept them: nothing happened, ` +
      `the page is as it was (${verb} not done). To discard the changes and go ahead, call this again with onUnsaved: "discard".`,
  };
}

export async function navigate({ url, tabId, sessionToken, render, onUnsaved } = {}) {
  refuseExtensionUrl(url);
  // Leaving an extension page is always allowed; arriving on one never is.
  const tab = await resolveTab(tabId, sessionToken, { allowExtensionPage: true });
  // Resume capture before loading; a restricted current page must still be
  // able to navigate away even when Chrome refuses its debugger attachment.
  await ensureAttached(tab.id).catch(() => {});
  if (render) await keepRendering(tab.id); // load it painting, as tabs_create does
  return loadUnlessAsked(tab.id, () => chrome.tabs.update(tab.id, { url }), `navigation to ${url}`, onUnsaved);
}

export async function reload({ tabId, sessionToken, bypassCache = false, render, onUnsaved } = {}) {
  const tab = await resolveTab(tabId, sessionToken);
  await ensureAttached(tab.id).catch(() => {});
  if (render) await keepRendering(tab.id); // load it painting, as tabs_create does
  return loadUnlessAsked(tab.id, () => chrome.tabs.reload(tab.id, { bypassCache: !!bypassCache }), "reload", onUnsaved);
}

/** Answer the alert, confirm, prompt or "Leave site?" dialog a tab is showing. */
export async function dialog({ action, promptText, tabId, sessionToken } = {}) {
  const tab = await resolveTab(tabId, sessionToken, { allowDialog: true });
  const open = openDialog(tab.id);
  if (!open) {
    return {
      data: { tabId: tab.id, dialog: null },
      text: `tab ${tab.id} shows no dialog that TaskWindow saw open; nothing to answer`,
    };
  }
  const accept = action === "accept";
  const answer = { accept };
  if (accept && open.type === "prompt" && promptText != null) answer.promptText = String(promptText);
  await send(tab.id, "Page.handleJavaScriptDialog", answer);
  forgetDialog(tab.id);
  const what = describeDialog(open);
  if (open.type === "beforeunload" && accept) {
    // Leaving lets the navigation the page was holding go ahead.
    const result = await loadOutcome(tab.id, await waitForLoad(tab.id), "navigation");
    result.text = `left the page, discarding its unsaved changes; ${result.text}`;
    return result;
  }
  return {
    data: { tabId: tab.id, dialog: open, accepted: accept },
    text:
      open.type === "beforeunload"
        ? `stayed on the page in tab ${tab.id}: its unsaved changes are kept and the navigation was cancelled`
        : `${accept ? "accepted" : "dismissed"} ${what} in tab ${tab.id}` +
          (answer.promptText != null ? ` with the answer ${JSON.stringify(answer.promptText)}` : ""),
  };
}
