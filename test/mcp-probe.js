#!/usr/bin/env node
// mcp-probe.js - Minimal MCP client for the topology checks.
//
// Runs the MCP handshake (initialize, notifications/initialized) and
// tools/list against a streamable HTTP endpoint, prints the server identity
// and the tool names, and fails unless the tool surface is exactly the
// expected one. It has no dependencies so it can run inside the opencode
// container:
//
//   node test/mcp-probe.js URL EXPECTED_TOOL...
"use strict";

const url = process.argv[2];
const expected = process.argv.slice(3).sort();

if (!url || expected.length === 0) {
  console.error("usage: mcp-probe.js URL EXPECTED_TOOL...");
  process.exit(2);
}

// Split a response body into JSON-RPC messages. Streamable HTTP servers may
// answer either with plain JSON or with a server-sent event stream.
function parseBody(contentType, text) {
  if (!contentType.includes("text/event-stream")) {
    return text ? [JSON.parse(text)] : [];
  }
  const messages = [];
  for (const chunk of text.split(/\r?\n\r?\n/)) {
    const data = chunk
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (data) messages.push(JSON.parse(data));
  }
  return messages;
}

// One JSON-RPC request or notification, carrying the session id once the
// server assigned one.
async function rpc(payload, sessionId) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream"
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
  const text = await response.text();
  const messages = parseBody(response.headers.get("content-type") || "", text);
  return {
    status: response.status,
    sessionId: response.headers.get("mcp-session-id") || sessionId,
    messages
  };
}

function resultOf(reply, id, method) {
  const message = reply.messages.find((candidate) => candidate.id === id);
  if (reply.status !== 200 || !message || !message.result) {
    throw new Error(
      method + " failed: HTTP " + reply.status + " " + JSON.stringify(reply.messages)
    );
  }
  return message.result;
}

async function main() {
  const init = await rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "topology-probe", version: "0.0.0" }
    }
  });
  const initResult = resultOf(init, 1, "initialize");
  await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, init.sessionId);
  const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, init.sessionId);
  const listResult = resultOf(list, 2, "tools/list");

  const names = listResult.tools.map((tool) => tool.name).sort();
  const server = initResult.serverInfo || {};
  console.log("server: " + (server.name || "unknown") + " " + (server.version || ""));
  console.log("tools: " + names.join(", "));
  if (JSON.stringify(names) !== JSON.stringify(expected)) {
    throw new Error("unexpected tools [" + names.join(", ") + "], expected [" + expected.join(", ") + "]");
  }
}

main().catch((error) => {
  console.error(error && error.message ? error.message : error);
  process.exit(1);
});
