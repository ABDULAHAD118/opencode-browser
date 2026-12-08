// OpenCode Browser: the extension owns the browser, OpenCode owns the thinking.
//
// The bridge (an MCP server OpenCode launches) listens on 127.0.0.1 and this
// service worker connects out to it. Tools arrive as {id, method, params}; we
// answer {id, ok, result|error}. Actions go through chrome.debugger (CDP), which
// is why no remote-debugging toggle and no relay daemon are needed here.
//
// Pairing: chrome.runtime.sendNativeMessage asks the native host where the
// bridge listens and for the shared token. No token is stored in this file.

const HOST = "com.opencode.browser";
const VERSION = chrome.runtime.getManifest().version;
const DEBUGGER_IDLE_MS = 90000;

let socket = null;
let connecting = false;
let attempts = 0;
let reconnectTimer = null;
let lastError = "not connected yet";
let currentUrl = "";

// ---------------------------------------------------------------------------
// connection

function setBadge(connected) {
  chrome.action.setBadgeBackgroundColor({ color: connected ? "#16a34a" : "#9ca3af" }).catch(() => {});
  chrome.action.setBadgeText({ text: connected ? "on" : "" }).catch(() => {});
}

function nativeState() {
  return new Promise((resolve) => {
    chrome.runtime.sendNativeMessage(HOST, { type: "state" }, (response) => {
      const error = chrome.runtime.lastError;
      if (error) resolve({ ok: false, error: error.message });
      else resolve(response || { ok: false, error: "empty answer from native host" });
    });
  });
}

function scheduleReconnect(ms) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, ms);
}

async function connect() {
  if (connecting) return { ok: false, error: "already connecting" };
  if (socket && socket.readyState <= 1) return { ok: true, already: true };
  connecting = true;
  try {
    const state = await nativeState();
    if (!state.ok) {
      lastError = state.error;
      setBadge(false);
      attempts += 1;
      scheduleReconnect(Math.min(30000, 1000 * 2 ** Math.min(attempts, 5)));
      return state;
    }
    const ws = new WebSocket(`${state.url}?token=${encodeURIComponent(state.token)}`);
    socket = ws;
    ws.onopen = () => {
      attempts = 0;
      lastError = "";
      currentUrl = state.url;
      setBadge(true);
      ws.send(JSON.stringify({ type: "hello", info: { version: VERSION, userAgent: navigator.userAgent } }));
    };
    ws.onclose = (event) => {
      socket = null;
      currentUrl = "";
      setBadge(false);
      lastError = `socket closed (${event.code || "no code"})`;
      if (event.code === 4401) {
        // bad token: the bridge rewrote its state, re-read it instead of hammering
        scheduleReconnect(1500);
      } else {
        attempts += 1;
        scheduleReconnect(Math.min(10000, 1000 * 2 ** Math.min(attempts, 4)));
      }
    };
    ws.onerror = () => {
      lastError = "websocket error";
    };
    ws.onmessage = (event) => onMessage(event.data);
    return { ok: true, url: state.url };
  } finally {
    connecting = false;
  }
}

async function onMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (msg.type === "ping") {
    try {
      socket?.send(JSON.stringify({ type: "pong" }));
    } catch {
      /* ignore */
    }
    return;
  }
  if (msg.type) return;

  const { id, method, params } = msg || {};
  try {
    const result = await handle(method, params || {});
    socket?.send(JSON.stringify({ id, ok: true, result }));
  } catch (error) {
    socket?.send(JSON.stringify({ id, ok: false, error: String(error?.message || error) }));
  }
}

chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => {
  connect();
  chrome.alarms.create("reconnect", { periodInMinutes: 1 });
});
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "reconnect") return;
  // A newer bridge may have published a different port; move to it instead of
  // staying pinned to the old one.
  const state = await nativeState();
  if (state.ok && socket && socket.readyState === 1) {
    if (state.url !== currentUrl) {
      lastError = `bridge moved to ${state.url}`;
      try {
        socket.close(4410, "bridge moved");
      } catch {
        /* ignore */
      }
    }
    return;
  }
  if (!(socket && socket.readyState === 1)) connect();
});
chrome.commands.onCommand.addListener(async (command) => {
  if (command === "toggle-side-panel") {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    chrome.sidePanel.open(tab ? { windowId: tab.windowId } : {}).catch(() => {});
  }
});
connect();

// ---------------------------------------------------------------------------
// managed tabs: the acting boundary
//
// Tabs this session opened, or that were explicitly grouped, are the only ones
// it will click, type into or close. Same idea as the access boundary in the
// extension this is modelled on: open a page through the extension and it is in
// scope; a tab you were already using is not, until it is adopted.

const managed = new Set();
const managedGroups = new Set();
let managedReady = null;

function loadManaged() {
  managedReady = chrome.storage.session
    .get(["managedTabs", "managedGroups"])
    .then(({ managedTabs, managedGroups: groups }) => {
      for (const id of managedTabs || []) managed.add(id);
      for (const name of groups || []) managedGroups.add(name);
    })
    .catch(() => {});
  return managedReady;
}

let persistTimer = null;
function persistManaged() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    chrome.storage.session.set({ managedTabs: [...managed], managedGroups: [...managedGroups] }).catch(() => {});
  }, 250);
}

function markManaged(tabId) {
  if (typeof tabId !== "number") return;
  managed.add(tabId);
  persistManaged();
}

function markGroup(name) {
  if (!name) return;
  managedGroups.add(name);
  persistManaged();
}

async function assertManaged(tabId, method) {
  if (managedReady) await managedReady;
  else await loadManaged();
  if (managed.has(tabId)) return;
  throw new Error(
    `tab ${tabId} is outside this session's tabs, so ${method} was refused. ` +
      `Use browser_open to open the page yourself (it gets grouped), or call browser_group to adopt it deliberately.`,
  );
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (managed.delete(tabId)) persistManaged();
  detach(tabId);
});

// ---------------------------------------------------------------------------
// tabs

async function resolveTab(tabId) {
  if (typeof tabId === "number") {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) throw new Error(`no tab ${tabId}`);
    return tab;
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error("no active tab; pass tabId");
  return tab;
}

function waitForLoad(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(ok);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") done(true);
    };
    chrome.tabs.onUpdated.addListener(listener);
    setTimeout(() => done(false), timeoutMs);
  });
}

async function tabsList() {
  const [tabs, groups] = await Promise.all([chrome.tabs.query({}), chrome.tabGroups.query({})]);
  const byId = new Map(groups.map((g) => [g.id, g]));
  return tabs
    .filter((tab) => tab.id !== undefined)
    .sort((a, b) => a.windowId - b.windowId || a.index - b.index)
    .map((tab) => {
      const group = tab.groupId !== undefined && tab.groupId >= 0 ? byId.get(tab.groupId) : null;
      return {
        tabId: tab.id,
        windowId: tab.windowId,
        active: !!tab.active,
        title: tab.title || "",
        url: tab.url || "",
        status: tab.status,
        group: group ? group.title || `(untitled) ${group.id}` : null,
        groupColor: group?.color || null,
      };
    });
}

async function groupSet({ name, color, urls, tabIds }) {
  if (!name) throw new Error("group name is required");
  let ids = Array.isArray(tabIds) ? tabIds.filter((v) => typeof v === "number") : [];
  if (!ids.length && Array.isArray(urls) && urls.length) {
    const tabs = await chrome.tabs.query({});
    ids = tabs.filter((tab) => tab.url && urls.some((prefix) => tab.url.startsWith(prefix))).map((tab) => tab.id);
  }
  if (!ids.length) return { grouped: 0, name, note: "no tab matched" };
  const groupId = await chrome.tabs.group({ tabIds: ids });
  await chrome.tabGroups.update(groupId, { title: name, color: color || "blue", collapsed: false });
  markGroup(name);
  for (const id of ids) markManaged(id);
  return { grouped: ids.length, groupId, name, color: color || "blue" };
}

async function groupClose({ name }) {
  if (!name) throw new Error("group name is required");
  await (managedReady || loadManaged());
  if (!managedGroups.has(name)) {
    throw new Error(
      `refusing to close the group "${name}": this session did not create it. ` +
        `Call browser_group with that name first if you really mean to adopt it.`,
    );
  }
  const groups = await chrome.tabGroups.query({ title: name });
  if (!groups.length) return { closed: 0, name, note: "no such group" };
  let closed = 0;
  for (const group of groups) {
    const tabs = await chrome.tabs.query({ groupId: group.id });
    if (!tabs.length) continue;
    await chrome.tabs.remove(tabs.map((tab) => tab.id));
    closed += tabs.length;
  }
  return { closed, name };
}

// ---------------------------------------------------------------------------
// page scripts

async function runInTab(tab, func, args) {
  const url = tab.url || "";
  if (/^(chrome|edge|about|devtools|chrome-extension):/i.test(url)) {
    throw new Error(`cannot script ${url.split(":")[0]}:// pages`);
  }
  const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args: args || [] });
  return result;
}

async function ensureContentScript(tab, probe, file) {
  const present = await runInTab(tab, (name) => !!window[name], [probe]);
  if (present) return;
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [file] });
}

// ---------------------------------------------------------------------------
// CDP

const cdp = new Map();

async function attach(tabId) {
  const existing = cdp.get(tabId);
  if (existing) {
    clearTimeout(existing.idle);
    existing.idle = setTimeout(() => detach(tabId), DEBUGGER_IDLE_MS);
    return;
  }
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
  } catch (error) {
    const message = String(error?.message || error);
    if (!/already attached/i.test(message)) {
      throw new Error(`could not attach the debugger to tab ${tabId}: ${message}`);
    }
  }
  cdp.set(tabId, { idle: setTimeout(() => detach(tabId), DEBUGGER_IDLE_MS) });
}

async function cdpSend(tabId, method, params) {
  await attach(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params).catch((error) => {
    throw new Error(`${method} failed: ${error?.message || error}`);
  });
}

async function detach(tabId) {
  const entry = cdp.get(tabId);
  if (entry) clearTimeout(entry.idle);
  cdp.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    /* already gone */
  }
}

chrome.debugger.onDetach.addListener((source) => {
  if (typeof source.tabId === "number") cdp.delete(source.tabId);
});

// ---------------------------------------------------------------------------
// actions

function keyInfo(keys) {
  const parts = String(keys || "").split("+").map((p) => p.trim()).filter(Boolean);
  const modifiers = { alt: false, ctrl: false, meta: false, shift: false };
  const named = new Set(["Alt", "Control", "Ctrl", "Meta", "Cmd", "Command", "Shift"]);
  let key = "";
  for (const part of parts) {
    if (part === "Alt") modifiers.alt = true;
    else if (part === "Control" || part === "Ctrl") modifiers.ctrl = true;
    else if (part === "Meta" || part === "Cmd" || part === "Command") modifiers.meta = true;
    else if (part === "Shift") modifiers.shift = true;
    else key = part;
  }
  if (!key) throw new Error(`no key in "${keys}"`);
  const special = {
    Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
    Tab: { key: "Tab", code: "Tab", vk: 9 },
    Escape: { key: "Escape", code: "Escape", vk: 27 },
    Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
    Delete: { key: "Delete", code: "Delete", vk: 46 },
    Space: { key: " ", code: "Space", vk: 32, text: " " },
    ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
    ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
    ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
    ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
    Home: { key: "Home", code: "Home", vk: 36 },
    End: { key: "End", code: "End", vk: 35 },
    PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
    PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
  };
  let mod = 0;
  if (modifiers.alt) mod |= 1;
  if (modifiers.ctrl) mod |= 2;
  if (modifiers.meta) mod |= 4;
  if (modifiers.shift) mod |= 8;

  if (special[key]) return { ...special[key], modifiers: mod, printable: false };
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const vk = upper.charCodeAt(0);
    const shifted = modifiers.shift || key !== key.toLowerCase();
    return {
      key: shifted ? upper : key,
      code: /[a-z]/i.test(key) ? `Key${upper}` : undefined,
      vk,
      text: !mod || mod === 8 ? (shifted ? upper : key) : undefined,
      modifiers: mod,
      printable: !mod || mod === 8,
    };
  }
  throw new Error(`unsupported key "${key}"`);
}

function elementTarget({ ref, selector }) {
  if (ref) return `[data-ocref="${String(ref).replace(/[^a-zA-Z0-9_-]/g, "")}"]`;
  if (selector) return selector;
  return null;
}

async function elementRect(tab, { ref, selector }) {
  const target = elementTarget({ ref, selector });
  if (!target) throw new Error("pass ref (from browser_read) or selector");
  const rect = await runInTab(
    tab,
    (arg) => {
      let el;
      try {
        el = document.querySelector(arg.target);
      } catch {
        return { error: `invalid selector ${arg.target}` };
      }
      if (!el) return { error: `nothing matches ${arg.target}` };
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return { error: `${arg.target} is not visible` };
      return {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        width: r.width,
        height: r.height,
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || el.value || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").slice(0, 120),
      };
    },
    [{ target }],
  );
  if (rect?.error) throw new Error(rect.error);
  return rect;
}

async function moveCursor(tab, point, action) {
  await ensureContentScript(tab, "__ocCursorInstalled", "cursor.js");
  await runInTab(tab, (arg) => {
    if (window.__ocCursor) window.__ocCursor(arg);
    return true;
  }, [{ x: point.x, y: point.y, action: action || "move" }]);
}

async function click(tab, params) {
  const point = await elementRect(tab, params);
  await moveCursor(tab, point, "click");
  const button = params.button || "left";
  const clicks = Math.max(1, Math.min(3, params.clicks || 1));
  await cdpSend(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y, button: "none" });
  for (let i = 1; i <= clicks; i += 1) {
    await cdpSend(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button, clickCount: i });
    await cdpSend(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button, clickCount: i });
  }
  return { clicked: true, at: point, button, clicks };
}

async function type(tab, params) {
  const text = String(params.text ?? "");
  if (params.ref || params.selector) {
    const target = elementTarget(params);
    const focused = await runInTab(tab, (arg) => {
      const el = document.querySelector(arg.target);
      if (!el) return { error: `nothing matches ${arg.target}` };
      el.focus();
      if (typeof el.select === "function") el.select();
      return { ok: true, tag: el.tagName.toLowerCase() };
    }, [{ target }]);
    if (focused?.error) throw new Error(focused.error);
    const point = await elementRect(tab, params);
    await moveCursor(tab, point, "move");
  }
  await cdpSend(tab.id, "Input.insertText", { text });
  if (params.submit) {
    const enter = keyInfo("Enter");
    await cdpSend(tab.id, "Input.dispatchKeyEvent", { type: "keyDown", ...enter });
    await cdpSend(tab.id, "Input.dispatchKeyEvent", { type: "keyUp", ...enter });
  }
  return { typed: text.length, submitted: !!params.submit };
}

async function pressKey(tab, params) {
  const info = keyInfo(params.keys);
  const base = {
    modifiers: info.modifiers,
    key: info.key,
    code: info.code,
    windowsVirtualKeyCode: info.vk,
    nativeVirtualKeyCode: info.vk,
  };
  await cdpSend(tab.id, "Input.dispatchKeyEvent", { type: "keyDown", ...base, ...(info.text ? { text: info.text } : {}) });
  await cdpSend(tab.id, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
  return { pressed: params.keys };
}

async function scroll(tab, params) {
  let point = { x: 0, y: 0 };
  if (params.ref || params.selector) point = await elementRect(tab, params);
  else {
    const viewport = await runInTab(tab, () => ({ x: window.innerWidth / 2, y: window.innerHeight / 2 }), []);
    point = viewport;
  }
  const deltaY = typeof params.deltaY === "number" ? params.deltaY : 600;
  await cdpSend(tab.id, "Input.dispatchMouseEvent", { type: "mouseWheel", x: point.x, y: point.y, deltaX: 0, deltaY });
  return { scrolled: deltaY };
}

async function screenshot(tab, params) {
  const options = { format: "png" };
  let width = 0;
  let height = 0;
  if (params.fullPage) {
    const metrics = await cdpSend(tab.id, "Page.getLayoutMetrics");
    const size = metrics.cssContentSize || metrics.contentSize;
    width = Math.ceil(size.width);
    height = Math.ceil(size.height);
    options.clip = { x: 0, y: 0, width, height, scale: 1 };
    options.captureBeyondViewport = true;
  }
  const { data } = await cdpSend(tab.id, "Page.captureScreenshot", options);
  if (!params.fullPage) {
    const viewport = await runInTab(tab, () => ({ w: window.innerWidth, h: window.innerHeight }), []);
    width = viewport?.w || 0;
    height = viewport?.h || 0;
  }
  return { data, tab: tab.id, width, height };
}

async function read(tab, params) {
  await ensureContentScript(tab, "__ocA11yInstalled", "a11y.js");
  const result = await runInTab(tab, (arg) => window.__ocA11y(arg), [{ maxDepth: params.maxDepth || 12 }]);
  if (!result) throw new Error("could not read the page");
  return { tab: tab.id, url: tab.url, title: tab.title, count: result.count, tree: result.tree };
}

async function pageText(tab) {
  const text = await runInTab(tab, () => {
    const main = document.querySelector("main") || document.body;
    return (main.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
  }, []);
  return { tab: tab.id, url: tab.url, title: tab.title, text: String(text || "").slice(0, 40000) };
}

// ---------------------------------------------------------------------------
// dispatch

async function handle(method, params) {
  const tab = method.startsWith("tabs.") || method.startsWith("group.") ? null : await resolveTab(params?.tabId);
  if (tab && (method.startsWith("act.") || method === "page.navigate")) {
    await assertManaged(tab.id, method);
  }
  switch (method) {
    case "status":
      return { version: VERSION, cdpTabs: [...cdp.keys()], connected: !!(socket && socket.readyState === 1) };
    case "tabs.list":
      return tabsList();
    case "tabs.open": {
      if (!params.url) throw new Error("url is required");
      const created = await chrome.tabs.create({ url: params.url, active: params.active !== false });
      markManaged(created.id);
      await waitForLoad(created.id);
      if (params.group) await groupSet({ name: params.group, color: params.color, urls: [], tabIds: [created.id] });
      const fresh = await chrome.tabs.get(created.id);
      return { tabId: fresh.id, url: fresh.url, title: fresh.title, group: params.group || null };
    }
    case "tabs.close":
      await assertManaged(params.tabId, method);
      await chrome.tabs.remove(params.tabId);
      return { closed: params.tabId };
    case "page.navigate":
      if (!params.url) throw new Error("url is required");
      await chrome.tabs.update(tab.id, { url: params.url });
      await waitForLoad(tab.id);
      return { tab: tab.id, url: params.url, loaded: true };
    case "page.read":
      return read(tab, params);
    case "page.text":
      return pageText(tab);
    case "act.click":
      return click(tab, params);
    case "act.hover": {
      const point = await elementRect(tab, params);
      await moveCursor(tab, point, "move");
      return { hovered: true, at: point };
    }
    case "act.type":
      return type(tab, params);
    case "act.key":
      return pressKey(tab, params);
    case "act.scroll":
      return scroll(tab, params);
    case "shot.capture":
      return screenshot(tab, params);
    case "group.set":
      return groupSet(params);
    case "group.close":
      return groupClose(params);
    default:
      throw new Error(`unknown method ${method}`);
  }
}

// Popup asks for the live picture without a socket round-trip.
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message?.type === "status") {
    respond({
      connected: !!(socket && socket.readyState === 1),
      version: VERSION,
      lastError,
      cdpTabs: [...cdp.keys()],
    });
    return true;
  }
  if (message?.type === "connect") {
    connect().then(respond, (error) => respond({ ok: false, error: String(error?.message || error) }));
    return true;
  }
  return false;
});
