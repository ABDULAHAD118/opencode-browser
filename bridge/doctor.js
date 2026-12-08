#!/usr/bin/env node
// Checks the pieces of an OpenCode Browser install and says what to do next.
//
//   node bridge/doctor.js
//
// Read-only: it never installs, rewrites or connects anything.

"use strict";

const { execFile } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const HOME = os.homedir();
const OC = path.join(HOME, ".config", "opencode");
const BROWSER = path.join(OC, "browser");
const EXT = path.join(OC, "chrome-extension", "opencode-browser");
const HOST_DIR = path.join(HOME, "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts");
const HOST_MANIFEST = path.join(HOST_DIR, "com.opencode.browser.json");
const STATE = path.join(BROWSER, "state.json");
const CONFIG = path.join(OC, "opencode.jsonc");

const results = [];
const ok = (label, detail) => results.push({ level: "ok", label, detail });
const warn = (label, detail) => results.push({ level: "warn", label, detail });
const bad = (label, detail) => results.push({ level: "bad", label, detail });

function extensionIdFor(dir) {
  const digest = crypto.createHash("sha256").update(dir).digest("hex").slice(0, 32);
  return [...digest].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function askNativeHost(hostPath, message, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    const child = execFile(hostPath, { timeout: timeoutMs }, (error, stdout) => {
      if (error) return resolve({ ok: false, error: String(error.message || error) });
      const buffer = Buffer.from(stdout);
      if (buffer.length < 4) return resolve({ ok: false, error: "no framed answer" });
      const size = buffer.readUInt32LE(0);
      try {
        resolve(JSON.parse(buffer.subarray(4, 4 + size).toString("utf8")));
      } catch {
        resolve({ ok: false, error: "answer was not JSON" });
      }
    });
    child.stdin.end(Buffer.concat([header, body]));
  });
}

async function main() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 18) ok("node", `${process.version}`);
  else bad("node", `${process.version} is too old; 18+ required`);

  // extension files
  const manifest = readJson(path.join(EXT, "manifest.json"));
  if (!manifest) {
    bad("extension", `not installed at ${EXT}; run ./setup.sh`);
  } else {
    ok("extension", `v${manifest.version} at ${EXT}`);
    const id = fs.existsSync(path.join(EXT, ".extension-id"))
      ? fs.readFileSync(path.join(EXT, ".extension-id"), "utf8").trim()
      : extensionIdFor(EXT);
    ok("extension id", id);

    if (manifest.permissions.includes("debugger") && manifest.permissions.includes("sidePanel")) {
      ok("permissions", "debugger, sidePanel present");
    } else {
      warn("permissions", "debugger or sidePanel missing from the manifest");
    }
  }

  // native host
  const host = readJson(HOST_MANIFEST);
  if (!host) {
    bad("native host", `missing ${HOST_MANIFEST}; run ./setup.sh`);
  } else {
    const id = fs.existsSync(path.join(EXT, ".extension-id"))
      ? fs.readFileSync(path.join(EXT, ".extension-id"), "utf8").trim()
      : extensionIdFor(EXT);
    const origin = `chrome-extension://${id}/`;
    if (!host.allowed_origins?.includes(origin)) {
      bad("native host", `allowed_origins does not include ${origin}; re-run ./setup.sh`);
    } else if (!fs.existsSync(host.path)) {
      bad("native host", `${host.path} does not exist; re-run ./setup.sh`);
    } else {
      ok("native host", host.path);
      const answer = await askNativeHost(host.path, { type: "state" });
      if (answer.ok) ok("native host answers", `${answer.url} (port ${answer.port})`);
      else if (/No bridge state/i.test(answer.error || "")) {
        warn("native host answers", "no state yet: start OpenCode once so the bridge can publish its port");
      } else bad("native host answers", answer.error || "no answer");
    }
  }

  // bridge state + health
  const state = readJson(STATE);
  if (!state?.port) {
    warn("bridge state", `missing ${STATE}; it is created when OpenCode starts the browser MCP server`);
  } else {
    const mode = (fs.statSync(STATE).mode & 0o777).toString(8);
    ok("bridge state", `port ${state.port}, token ${String(state.token || "").length} chars, mode ${mode}`);
    if (mode !== "600") warn("bridge state", `mode is ${mode}; expected 600`);

    const health = await fetch(`http://127.0.0.1:${state.port}/health`, { signal: AbortSignal.timeout(2500) })
      .then((r) => r.json())
      .catch(() => null);
    if (!health) {
      warn("bridge", "not listening right now; it starts with an OpenCode session that has the browser MCP server");
    } else if (health.extension) {
      ok("bridge", `listening, extension connected (v${health.version})`);
    } else {
      warn("bridge", "listening, but the extension is not connected: click the toolbar icon, then Connect");
    }
  }

  // MCP registration
  const config = readJson(CONFIG);
  const entry = config?.mcp?.servers?.browser;
  if (!entry) {
    warn("opencode.jsonc", 'no "browser" MCP server; run ./setup.sh --with-config');
  } else if (entry.command?.join(" ") !== `node ${path.join(BROWSER, "server.js")}`) {
    warn("opencode.jsonc", `browser MCP command is ${JSON.stringify(entry.command)}`);
  } else {
    ok("opencode.jsonc", "browser MCP server registered");
  }

  // OpenCode CLI availability (only needed for the side panel password)
  const cli = readJson(path.join(BROWSER, "config.json"))?.cli || "opencode";
  const cliPath = fs.existsSync(cli) ? cli : null;
  if (cliPath) ok("opencode cli", cliPath);
  else warn("opencode cli", `not found at ${cli}; the panel cannot ask it for the server password`);

  // report
  const icon = { ok: "✓", warn: "!", bad: "x" };
  const width = Math.max(...results.map((r) => r.label.length));
  console.log("");
  for (const r of results) {
    console.log(`  ${icon[r.level]} ${r.label.padEnd(width)}  ${r.detail}`);
  }
  const bads = results.filter((r) => r.level === "bad").length;
  const warns = results.filter((r) => r.level === "warn").length;
  console.log("");
  if (bads) {
    console.log(`  ${bads} problem${bads === 1 ? "" : "s"}, ${warns} warning${warns === 1 ? "" : "s"}. Fix the x lines above.`);
    process.exit(1);
  }
  if (warns) console.log(`  Ready, with ${warns} warning${warns === 1 ? "" : "s"}.`);
  else console.log("  Everything checks out.");
}

main().catch((error) => {
  console.error("doctor failed:", error?.message || error);
  process.exit(1);
});
