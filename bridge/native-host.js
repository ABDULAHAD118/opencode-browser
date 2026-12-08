#!/usr/bin/env node
// Chrome native messaging host for the OpenCode Browser extension.
//
// Chrome spawns this per message with stdio wired to the extension. It answers
// one request and exits. Protocol: 4-byte little-endian length prefix, then
// that many bytes of UTF-8 JSON, in both directions.
//
// Requests:
//   {type:"state"}  -> {ok, url, token, port}   where the bridge listens
//   {type:"open"}   -> launches nothing; kept for future use
//
// The token file is the same one bridge/server.js writes, so both sides always
// agree without a config step.

"use strict";

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const STATE_FILE = path.join(os.homedir(), ".config", "opencode", "browser", "state.json");
const CONFIG_FILE = path.join(os.homedir(), ".config", "opencode", "browser", "config.json");

function run(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 8000 }, (error, stdout) => {
      if (error) resolve({ ok: false, error: String(error.message || error) });
      else resolve({ ok: true, out: String(stdout).trim() });
    });
  });
}

async function serverInfo() {
  let cli = "opencode";
  try {
    const config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    if (config.cli) cli = config.cli;
  } catch {
    /* fall back to PATH */
  }
  const status = await run(cli, ["service", "status"]);
  if (!status.ok) return { ok: false, error: status.error };
  const url = (status.out.match(/https?:\/\/\S+/) || [status.out])[0];
  const password = await run(cli, ["service", "get", "password"]);
  return { ok: true, url, password: password.ok ? password.out.split("\n").pop() : "" };
}

function readStdin() {
  // Chrome writes one framed message and keeps the pipe open, so stop as soon
  // as a complete message has arrived; waiting for EOF hangs forever.
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4) return;
      const size = buf.readUInt32LE(0);
      if (buf.length < 4 + size) return;
      process.stdin.off("data", onData);
      process.stdin.pause();
      try {
        resolve(JSON.parse(buf.subarray(4, 4 + size).toString("utf8")));
      } catch {
        resolve(null);
      }
    };
    process.stdin.on("data", onData);
  });
}

function encode(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

async function main() {
  const request = (await readStdin()) || {};
  let response;

  if (request.type === "state") {
    try {
      const state = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      response = {
        ok: true,
        url: `ws://127.0.0.1:${state.port}/extension`,
        token: state.token,
        port: state.port,
      };
    } catch (err) {
      response = {
        ok: false,
        error:
          "No bridge state yet. OpenCode creates it when it starts the opencode-browser MCP server. " +
          "Start OpenCode once, then press Connect again.",
      };
    }
  } else if (request.type === "version") {
    response = { ok: true, version: "0.1.0" };
  } else if (request.type === "server") {
    response = await serverInfo();
  } else {
    response = { ok: false, error: `unknown request ${request.type}` };
  }

  process.stdout.write(encode(response));
}

main().catch((err) => {
  process.stdout.write(encode({ ok: false, error: String(err && err.message ? err.message : err) }));
});
