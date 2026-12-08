#!/usr/bin/env node
// Drives the bridge the same way OpenCode does: MCP JSON-RPC over stdio.
// The real Chrome extension connects to that bridge, so this is an end-to-end
// check of extension + relay + tools, not a mock.
//
//   node test/harness.js status
//   node test/harness.js smoke
//   node test/harness.js click <url> <linkText>

"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const SERVER = path.join(__dirname, "..", "bridge", "server.js");

const child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "pipe"] });
child.stderr.pipe(process.stderr);

let buffer = "";
let nextId = 1;
const waiting = new Map();

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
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
    const entry = waiting.get(msg.id);
    if (!entry) continue;
    waiting.delete(msg.id);
    entry(msg);
  }
});

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`timeout on ${method}`));
    }, 90000);
    waiting.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function tool(name, args = {}) {
  const result = await rpc("tools/call", { name, arguments: args });
  if (result?.isError) throw new Error(result.content?.[0]?.text || "tool error");
  const text = (result?.content || []).find((part) => part.type === "text")?.text || "";
  const image = (result?.content || []).find((part) => part.type === "image");
  if (image) {
    const file = path.join(require("node:os").tmpdir(), `opencode-browser-${Date.now()}.png`);
    fs.writeFileSync(file, Buffer.from(image.data, "base64"));
    return { text, image: file };
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const show = (label, value) => {
  console.log(`\n### ${label}`);
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
};

async function waitForExtension(timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await tool("browser_status");
    if (last.extensionConnected) return last;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`extension never connected (last status: ${JSON.stringify(last)})`);
}

async function main() {
  const mode = process.argv[2] || "status";
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "harness", version: "0" } });
  if (mode !== "tools") await waitForExtension();
  const tools = await rpc("tools/list", {});
  console.log(`tools: ${tools.tools.map((t) => t.name).join(", ")}`);

  if (mode === "status") {
    show("status", await tool("browser_status"));
    show("tabs", await tool("browser_tabs"));
    return;
  }

  if (mode === "smoke") {
    show("status", await tool("browser_status"));
    const opened = await tool("browser_open", { url: "https://example.com", group: "OpenCode", color: "purple" });
    show("opened", opened);
    const read = await tool("browser_read", { tabId: opened.tabId });
    show("read", { count: read.count, tree: read.tree });
    const shot = await tool("browser_screenshot", { tabId: opened.tabId });
    show("screenshot", shot.image || shot.text);
    show("closed group", await tool("browser_close_group", { name: "OpenCode" }));
    return;
  }

  if (mode === "click") {
    const url = process.argv[3] || "https://example.com";
    const link = process.argv[4] || "More information...";
    const opened = await tool("browser_open", { url, group: "OpenCode", color: "purple" });
    const read = await tool("browser_read", { tabId: opened.tabId });
    const line = String(read.tree).split("\n").find((l) => l.includes(link));
    if (!line) throw new Error(`no line containing "${link}"`);
    const ref = (line.match(/\[ref=(e\d+)\]/) || [])[1];
    show("target", line.trim());
    show("click", await tool("browser_click", { tabId: opened.tabId, ref }));
    // Give the navigation time to land, then report where the tab actually is.
    let final = null;
    for (let i = 0; i < 16; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      const tabs = await tool("browser_tabs");
      final = tabs.find((t) => t.tabId === opened.tabId) || null;
      if (final && final.status === "complete" && final.url !== "https://example.com/") break;
    }
    show("after click", final);
    show("screenshot", (await tool("browser_screenshot", { tabId: opened.tabId })).image);
    show("closed group", await tool("browser_close_group", { name: "OpenCode" }));
    return;
  }

  if (mode === "hover") {
    const url = process.argv[3] || "https://example.com";
    const opened = await tool("browser_open", { url, group: "OpenCode", color: "purple" });
    const read = await tool("browser_read", { tabId: opened.tabId });
    const linkLine = String(read.tree).split("\n").find((l) => l.includes("link "));
    if (!linkLine) throw new Error("no link on the page");
    const ref = (linkLine.match(/\[ref=(e\d+)\]/) || [])[1];
    show("target", linkLine.trim());
    show("hover", await tool("browser_hover", { tabId: opened.tabId, ref }));
    const cursor = await tool("browser_status");
    show("status", cursor);
    await new Promise((r) => setTimeout(r, 700));
    show("screenshot", (await tool("browser_screenshot", { tabId: opened.tabId })).image);
    show("closed group", await tool("browser_close_group", { name: "OpenCode" }));
    return;
  }

  if (mode === "boundary") {
    const tabs = await tool("browser_tabs");
    const outsider = tabs.find((t) => !t.group && /^https?:/.test(t.url));
    if (!outsider) throw new Error("no unmanaged http tab to test against");
    show("outsider", outsider);
    try {
      await tool("browser_click", { tabId: outsider.tabId, selector: "body" });
      show("click", "UNEXPECTEDLY ALLOWED");
    } catch (error) {
      show("click refused", error.message);
    }
    try {
      await tool("browser_close_group", { name: "Not Ours" });
      show("close_group", "UNEXPECTEDLY ALLOWED");
    } catch (error) {
      show("close_group refused", error.message);
    }
    return;
  }

  throw new Error(`unknown mode ${mode}`);
}

main()
  .then(() => {
    child.stdin.end();
    setTimeout(() => process.exit(0), 200);
  })
  .catch((error) => {
    console.error("\nFAILED:", error.message);
    child.stdin.end();
    setTimeout(() => process.exit(1), 200);
  });
