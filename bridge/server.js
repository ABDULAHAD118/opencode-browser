#!/usr/bin/env node
// OpenCode Browser bridge.
//
// Two roles in one process:
//   1. an MCP server over stdio, launched by OpenCode;
//   2. a WebSocket server on 127.0.0.1 that the Chrome extension connects to.
//
// Tool calls arrive as MCP JSON-RPC on stdin, get forwarded to the extension as
// {id, method, params}, and the extension answers with {id, ok, result|error}.
// The extension is the one holding chrome.debugger, so it does the acting.
//
// Nothing listens on a public interface, and every socket must present the
// token from the state file. Logs go to stderr: stdout is the MCP channel.

"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { WebSocketServer, WebSocket } = require("ws");

const VERSION = "0.1.0";
const STATE_DIR = path.join(os.homedir(), ".config", "opencode", "browser");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const LOG_FILE = path.join(STATE_DIR, "bridge.log");

const log = (...args) => {
  const line = `${new Date().toISOString()} ${args.join(" ")}\n`;
  try {
    fs.appendFileSync(LOG_FILE, line);
  } catch {
    /* logging must never break a tool call */
  }
};

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return null;
  }
}

function writeState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
}

// ---------------------------------------------------------------------------
// extension socket

let socket = null;
let lastSeen = 0;
const pending = new Map();
let nextRequestId = 1;

// One process owns the extension socket (the hub). Any other process that
// starts later joins over /peer instead of fighting for the port, so several
// OpenCode sessions share one browser connection.
let peerSocket = null;
let peerState = null;
let peerRetry = null;
let peerAttempts = 0;
let hubMode = false;

function tokenMatches(expected, provided) {
  const a = new Uint8Array(Buffer.from(expected));
  const b = new Uint8Array(Buffer.from(provided));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendToExtension(method, params, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const target =
      peerSocket && peerSocket.readyState === 1
        ? peerSocket
        : socket && socket.readyState === 1
          ? socket
          : null;
    if (!target) {
      reject(
        new Error(
          "The OpenCode Browser extension is not connected. Open Chrome, then click the " +
            "extension icon and press Connect (or just retry in a moment: it reconnects itself).",
        ),
      );
      return;
    }
    const id = nextRequestId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`extension did not answer ${method} within ${timeoutMs} ms`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, target });
    target.send(JSON.stringify({ id, method, params }));
  });
}

function settle(raw) {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch {
    return;
  }
  if (msg.type === "ping") {
    try {
      peerSocket?.send(JSON.stringify({ type: "pong" }));
    } catch {
      /* ignore */
    }
    return;
  }
  if (msg.type) return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(msg.id);
  if (msg.ok) entry.resolve(msg.result);
  else entry.reject(new Error(msg.error || "extension error"));
}

function connectToPeer(state) {
  return new Promise((resolve) => {
    peerState = state;
    const url = `ws://127.0.0.1:${state.port}/peer?token=${encodeURIComponent(state.token)}`;
    let settled = false;
    const ws = new WebSocket(url);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        /* ignore */
      }
      finish({ ok: false, error: "no answer from the running bridge" });
    }, 3000);

    ws.on("open", () => {
      peerSocket = ws;
      peerAttempts = 0;
      finish({ ok: true, url });
    });
    ws.on("message", settle);
    ws.on("error", () => {});
    ws.on("close", () => {
      if (peerSocket === ws) peerSocket = null;
      for (const [id, entry] of pending) {
        if (entry.target !== ws) continue;
        clearTimeout(entry.timer);
        entry.reject(new Error("bridge connection closed mid-call"));
        pending.delete(id);
      }
      if (settled) schedulePeerRetry();
    });
  });
}

function schedulePeerRetry() {
  if (peerRetry || !peerState) return;
  const delay = Math.min(10000, 2000 * 2 ** Math.min(peerAttempts, 3));
  peerAttempts += 1;
  peerRetry = setTimeout(async () => {
    peerRetry = null;
    if (!peerState) return;
    const joined = await connectToPeer(peerState);
    if (joined.ok) {
      log("rejoined the bridge as peer");
      return;
    }
    // The hub may have exited. Take the port over rather than staying dead.
    if (!hubMode) {
      const taken = await startRelay(peerState);
      if (!taken.error) {
        hubMode = true;
        log("took over the bridge hub on", String(peerState.port));
        return;
      }
    }
    schedulePeerRetry();
  }, delay);
}

function startRelay(state) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ app: "opencode-browser", version: VERSION, extension: !!(socket && socket.readyState === 1) }));
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("opencode browser bridge\n");
  });

  const wss = new WebSocketServer({ noServer: true });

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (!tokenMatches(state.token, url.searchParams.get("token") || "")) {
      log("rejected extension: bad token");
      ws.close(4401, "bad token");
      return;
    }
    if (socket && socket.readyState === 1) {
      log("replacing previous extension socket");
      socket.close(4409, "replaced");
    }
    socket = ws;
    lastSeen = Date.now();
    log("extension connected");

    ws.on("message", (raw) => {
      lastSeen = Date.now();
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "hello") {
        log("extension hello", JSON.stringify(msg.info || {}));
        return;
      }
      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }
      const entry = pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error || "extension error"));
    });

    ws.on("close", (code) => {
      log("extension disconnected", String(code));
      if (socket === ws) socket = null;
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("extension disconnected mid-call"));
        pending.delete(id);
      }
    });

    // Keeps the MV3 service worker alive; Chrome resets its idle timer on
    // WebSocket messages.
    const keepalive = setInterval(() => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: "ping" }));
    }, 20000);
    ws.on("close", () => clearInterval(keepalive));
  });

  // Later bridge processes connect here and forward their tool calls.
  const peerWss = new WebSocketServer({ noServer: true });
  peerWss.on("connection", (ws) => {
    log("peer connected");
    ws.on("message", async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }
      try {
        const result = await sendToExtension(msg.method, msg.params);
        ws.send(JSON.stringify({ id: msg.id, ok: true, result }));
      } catch (err) {
        ws.send(JSON.stringify({ id: msg.id, ok: false, error: String(err?.message || err) }));
      }
    });
    ws.on("close", () => log("peer disconnected"));
    ws.on("error", () => {});
  });
  peerWss.on("error", (err) => log("peer relay error", String(err)));

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/extension") {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
      return;
    }
    if (url.pathname === "/peer") {
      if (!tokenMatches(state.token, url.searchParams.get("token") || "")) {
        socket.destroy();
        return;
      }
      peerWss.handleUpgrade(req, socket, head, (ws) => peerWss.emit("connection", ws, req));
      return;
    }
    socket.destroy();
  });

  // ws forwards the http server's errors onto the WebSocketServer too; an
  // unhandled one would take the whole process down, so both get a listener.
  wss.on("error", (err) => log("relay error", String(err)));

  return new Promise((resolve) => {
    let settled = false;
    const onError = (err) => {
      if (settled) return;
      settled = true;
      server.close(() => {});
      resolve({ error: err });
    };
    server.once("error", onError);
    server.listen(state.port ?? 0, "127.0.0.1", () => {
      if (settled) return;
      settled = true;
      server.off("error", onError);
      server.on("error", (err) => log("relay error", String(err)));
      resolve({ server });
    });
  });
}

// ---------------------------------------------------------------------------
// tools

const T = (name, description, properties = {}, required = []) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
});

const tabIdProp = { type: "integer", description: "Tab id from browser_tabs. Omit to use the active tab of the last focused window." };

const TOOLS = [
  T("browser_status", "Check whether the OpenCode Browser extension is connected, and what it can do."),
  T("browser_tabs", "List open tabs with ids, titles, urls and their tab group."),
  T(
    "browser_open",
    "Open a url in a new tab and return its tab id. Groups it when a group name is given.",
    {
      url: { type: "string" },
      group: { type: "string", description: "Tab group name to place the tab in." },
      color: { type: "string", enum: ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"] },
      active: { type: "boolean", description: "Focus the tab. Defaults to true." },
    },
    ["url"],
  ),
  T("browser_close", "Close a tab by id.", { tabId: tabIdProp }, ["tabId"]),
  T("browser_navigate", "Navigate an existing tab to a url.", { tabId: tabIdProp, url: { type: "string" } }, ["url"]),
  T(
    "browser_read",
    "Read the page as an accessibility tree with element refs. Use the refs with browser_click, browser_type and browser_scroll.",
    { tabId: tabIdProp, maxDepth: { type: "integer", description: "Defaults to 12." } },
  ),
  T("browser_text", "Return the page's visible text, for searching or summarizing.", { tabId: tabIdProp }),
  T(
    "browser_click",
    "Click an element by ref from browser_read, or by selector. Moves the visible cursor to it first.",
    {
      tabId: tabIdProp,
      ref: { type: "string", description: "Ref like e12 from browser_read." },
      selector: { type: "string", description: "CSS selector, used when ref is omitted." },
      button: { type: "string", enum: ["left", "right", "middle"] },
      clicks: { type: "integer", description: "1, 2 or 3. Defaults to 1." },
    },
  ),
  T(
    "browser_hover",
    "Move the visible cursor onto an element without clicking.",
    { tabId: tabIdProp, ref: { type: "string" }, selector: { type: "string" } },
  ),
  T(
    "browser_type",
    "Type text into a field (ref or selector). Focuses it, then inserts the text.",
    { tabId: tabIdProp, ref: { type: "string" }, selector: { type: "string" }, text: { type: "string" }, submit: { type: "boolean", description: "Press Enter afterwards." } },
    ["text"],
  ),
  T(
    "browser_key",
    "Press a key or chord, e.g. Enter, Tab, Escape, cmd+a, ctrl+shift+t.",
    { tabId: tabIdProp, keys: { type: "string" } },
    ["keys"],
  ),
  T(
    "browser_scroll",
    "Scroll by pixels, or an element into view.",
    { tabId: tabIdProp, ref: { type: "string" }, selector: { type: "string" }, deltaY: { type: "integer", description: "Positive scrolls down. Defaults to 600." } },
  ),
  T(
    "browser_screenshot",
    "Capture a PNG screenshot of the tab and return it as an image.",
    { tabId: tabIdProp, fullPage: { type: "boolean" } },
  ),
  T(
    "browser_group",
    "Put tabs into a named, coloured Chrome tab group. Matches every tab whose url starts with one of the url prefixes when tabIds are omitted.",
    {
      name: { type: "string" },
      color: { type: "string", enum: ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"] },
      urls: { type: "array", items: { type: "string" } },
      tabIds: { type: "array", items: { type: "integer" } },
    },
    ["name"],
  ),
  T("browser_close_group", "Close every tab in a named group; the empty group disappears with them.", { name: { type: "string" } }, ["name"]),
];

function text(value) {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

async function callTool(name, args) {
  const a = args || {};
  switch (name) {
    case "browser_status": {
      const state = readState();
      const base = {
        lastExtensionMessage: lastSeen ? new Date(lastSeen).toISOString() : null,
        listening: `127.0.0.1:${state?.port ?? "?"}`,
        mode: peerSocket ? "peer" : "hub",
        tools: TOOLS.map((t) => t.name),
        version: VERSION,
      };
      const connected = !!(peerSocket?.readyState === 1 || socket?.readyState === 1);
      if (!connected) return text({ ...base, extensionConnected: false });
      try {
        const remote = await sendToExtension("status", {}, 8000);
        return text({ ...base, extensionConnected: true, extension: remote });
      } catch (err) {
        return text({ ...base, extensionConnected: false, error: String(err?.message || err) });
      }
    }
    case "browser_tabs":
      return text(await sendToExtension("tabs.list", {}));
    case "browser_open":
      return text(await sendToExtension("tabs.open", a));
    case "browser_close":
      return text(await sendToExtension("tabs.close", a));
    case "browser_navigate":
      return text(await sendToExtension("page.navigate", a));
    case "browser_read":
      return text(await sendToExtension("page.read", a));
    case "browser_text":
      return text(await sendToExtension("page.text", a));
    case "browser_click":
      return text(await sendToExtension("act.click", a));
    case "browser_hover":
      return text(await sendToExtension("act.hover", a));
    case "browser_type":
      return text(await sendToExtension("act.type", a));
    case "browser_key":
      return text(await sendToExtension("act.key", a));
    case "browser_scroll":
      return text(await sendToExtension("act.scroll", a));
    case "browser_group":
      return text(await sendToExtension("group.set", a));
    case "browser_close_group":
      return text(await sendToExtension("group.close", a));
    case "browser_screenshot": {
      const shot = await sendToExtension("shot.capture", a, 60000);
      if (!shot || !shot.data) return text(shot || { error: "no image" });
      const meta = { tab: shot.tab, width: shot.width, height: shot.height, bytes: shot.data.length };
      return {
        content: [
          { type: "text", text: `Screenshot of tab ${shot.tab} (${shot.width}x${shot.height})` },
          { type: "image", data: shot.data, mimeType: "image/png" },
          { type: "text", text: JSON.stringify(meta) },
        ],
      };
    }
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

// ---------------------------------------------------------------------------
// MCP over stdio

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

function replyError(id, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } }) + "\n");
}

async function handleRpc(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    reply(id, {
      protocolVersion: params?.protocolVersion || "2024-11-05",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "opencode-browser", version: VERSION },
    });
    return;
  }
  if (method === "notifications/initialized" || method === "initialized") return;
  if (method === "ping") {
    reply(id, {});
    return;
  }
  if (method === "tools/list") {
    reply(id, { tools: TOOLS });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      const result = await callTool(name, args);
      reply(id, result);
    } catch (err) {
      reply(id, { content: [{ type: "text", text: String(err?.message || err) }], isError: true });
    }
    return;
  }
  if (id !== undefined && id !== null) replyError(id, `unsupported method ${method}`);
}

function startMcp() {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (Array.isArray(msg)) msg.forEach((m) => handleRpc(m).catch(() => {}));
      else handleRpc(msg).catch((err) => log("rpc failed", String(err)));
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

// ---------------------------------------------------------------------------
// boot

async function main() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });

  let state = readState();
  if (!state || !state.token) {
    state = { token: crypto.randomBytes(32).toString("base64url"), port: 9777, createdAt: new Date().toISOString() };
    writeState(state);
    log("created state with a fresh token");
  }

  const started = await startRelay(state);
  if (!started.error) {
    hubMode = true;
    log("relay listening on", String(state.port));
  } else {
    // Another OpenCode session already owns the port: join it as a peer so both
    // sessions drive the same browser instead of one stealing the extension.
    const joined = await connectToPeer(state);
    if (joined.ok) {
      log("joined the running bridge as peer on", String(state.port));
    } else {
      // Nobody answered: publish a relay on a free port and let the extension
      // pick it up from the state file.
      state = { ...state, port: 0 };
      peerState = state;
      const retry = await startRelay(state);
      if (retry.error) {
        log("could not start relay", String(retry.error));
        process.stderr.write(`opencode-browser: cannot listen: ${retry.error.message}\n`);
        process.exit(1);
      }
      hubMode = true;
      state.port = retry.server.address().port;
      writeState(state);
      log("relay listening on fallback port", String(state.port));
    }
  }

  startMcp();
  log("bridge started", `v${VERSION}`);
}

process.on("uncaughtException", (err) => log("uncaught", String(err && err.stack ? err.stack : err)));

main();
