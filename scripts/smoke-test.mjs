#!/usr/bin/env node
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const server = spawn("node", [resolve(__dirname, "../bin/cursor-agent-mcp.js")], {
  cwd: resolve(__dirname, ".."),
  stdio: ["pipe", "pipe", "pipe"]
});

let nextId = 1;
let buffer = Buffer.alloc(0);
const pending = new Map();

server.stdout.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const newline = buffer.indexOf("\n");
    if (newline === -1) return;
    const body = buffer.slice(0, newline).toString("utf8").trim();
    buffer = buffer.slice(newline + 1);
    if (!body) continue;
    const message = JSON.parse(body);
    const resolver = pending.get(message.id);
    if (resolver) {
      pending.delete(message.id);
      resolver(message);
    }
  }
});

server.stderr.on("data", (chunk) => {
  process.stderr.write(chunk);
});

function request(method, params) {
  const id = nextId++;
  const message = { jsonrpc: "2.0", id, method, params };
  server.stdin.write(`${JSON.stringify(message)}\n`);
  return new Promise((resolveMessage) => pending.set(id, resolveMessage));
}

const init = await request("initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "cursor-agent-mcp-smoke", version: "0.1.0" }
});
const list = await request("tools/list", {});
const models = await request("tools/call", { name: "list_models", arguments: {} });

server.kill("SIGTERM");

if (init.error || list.error || models.error) {
  console.error(JSON.stringify({ init, list, models }, null, 2));
  process.exit(1);
}

const toolNames = list.result.tools.map((tool) => tool.name);
if (!toolNames.includes("handoff") || !toolNames.includes("list_models")) {
  console.error(`Missing expected tools: ${toolNames.join(", ")}`);
  process.exit(1);
}

console.log(JSON.stringify({
  server: init.result.serverInfo,
  tools: toolNames,
  listModelsOk: !models.result.isError
}, null, 2));
