#!/usr/bin/env node
// reconciler.js - Keep the integration dispatch state alive.
//
// Desired state:
//   - one dispatcher session with a fixed id;
//   - one automation per poller payload (*.automation.json in DISPATCH_DIR),
//     anchored to that session.
//
// Every pass is idempotent: it creates what is missing, deletes duplicates,
// replaces an automation whose code or session changed (carrying the live
// state over as the bootstrap seed) and resumes a paused one. It never edits
// an existing session, and it never crashes on a missing server: the caller
// retries on the next interval.
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

const SERVER = process.env.OPENCODE_SERVER || "http://127.0.0.1:4096";
const DISPATCH_DIR = process.env.DISPATCH_DIR || __dirname;
const SESSION_ID = process.env.DISPATCHER_SESSION_ID || "ses_dispatcher";
const SESSION_TITLE = process.env.DISPATCHER_SESSION_TITLE || "Dispatcher";
// The pipeline is carried by the prompt, not by the agent, but the desired
// state pins the agent so the session is predictable.
const SESSION_AGENT = process.env.DISPATCHER_AGENT || "build";
const SESSION_DIRECTORY = process.env.DISPATCHER_DIRECTORY || "/srv";
const DRY_RUN = process.argv.includes("--dry-run");

function log(message) {
  console.log(new Date().toISOString() + " " + message);
}

// Call one OpenCode HTTP API operation through the CLI. The CLI owns the
// configured authorization, so this script never handles credentials.
function api(method, path, payload) {
  if (DRY_RUN && method !== "get") {
    log("dry-run: " + method + " " + path + (payload === undefined ? "" : " " + JSON.stringify(payload).slice(0, 160)));
    return null;
  }
  const args = ["--server", SERVER, "api", method, path];
  if (payload !== undefined) args.push("--data", JSON.stringify(payload));
  const out = execFileSync("opencode", args, { encoding: "utf8" });
  return out ? JSON.parse(out) : null;
}

function isNotFound(err) {
  const text = String(err && err.message ? err.message : err);
  return text.indexOf("404") !== -1 || text.indexOf("NotFound") !== -1;
}

function defaultModel() {
  try {
    const res = api("get", "/api/model/default");
    const data = res && res.data;
    return data ? { id: data.id || data.modelID, providerID: data.providerID } : null;
  } catch (err) {
    console.error("default model lookup failed: " + (err.message || err));
    return null;
  }
}

// The dispatcher session is also the operations console: it receives errors
// and investigates them, so it runs on the deployment default model - one
// model knob for every started session and the console, resolved from config.


// The dispatcher session is the anchor every poller automation sends to.
function ensureSession() {
  try {
    const res = api("get", "/api/session/" + SESSION_ID);
    const session = res && res.data;
    if (session && session.id === SESSION_ID) {
      // Converge the agent and the model: the session must be the configured
      // agent on the title model even when it already exists (the config is
      // the single knob).
      let ok = true;
      if (session.agent !== SESSION_AGENT) {
        log("session agent differs; setting " + SESSION_AGENT);
        api("post", "/api/session/" + SESSION_ID + "/agent", { agent: SESSION_AGENT });
        ok = false;
      }
      const desired = defaultModel();
      const current = session.model;
      if (desired && (!current || current.id !== desired.id || current.providerID !== desired.providerID)) {
        log("session model differs; setting " + desired.providerID + "/" + desired.id);
        api("post", "/api/session/" + SESSION_ID + "/model", { model: desired });
        ok = false;
      }
      if (ok) log("session ok: " + SESSION_ID);
      return;
    }
    log("session check for " + SESSION_ID + " returned an unexpected response; leaving it alone");
    return;
  } catch (err) {
    if (!isNotFound(err)) {
      log("session check failed: " + (err.message || err));
      return;
    }
  }
  log("session missing; creating " + SESSION_ID);
  const body = {
    id: SESSION_ID,
    title: SESSION_TITLE,
    model: defaultModel(),
    location: { directory: SESSION_DIRECTORY }
  };
  if (SESSION_AGENT) body.agent = SESSION_AGENT;
  api("post", "/api/session", body);
}

// Compare the parts of an action that define its behavior; the seed in
// action.args is state, not configuration, so it is ignored.
function actionMatches(current, desired) {
  if (!current || current.type !== desired.type) return false;
  if (desired.type === "code") return current.code === desired.code;
  if (desired.type === "shell") return current.command === desired.command;
  return JSON.stringify(current) === JSON.stringify(desired);
}

function payloadFiles() {
  return fs
    .readdirSync(DISPATCH_DIR)
    .filter((name) => name === "automation.json" || name.endsWith(".automation.json"))
    .sort();
}

function ensureAutomation(file) {
  const desired = JSON.parse(fs.readFileSync(DISPATCH_DIR + "/" + file, "utf8"));
  desired.sessionID = SESSION_ID;
  if (desired.name === "poller-github" && desired.action.type === "code") {
    for (const feature of ["GITHUB_INVITATIONS", "GITHUB_NOTIFICATIONS"]) {
      if (process.env["DISPATCH_" + feature] === "1") continue;
      const optionalBlock = new RegExp("// BEGIN OPTIONAL: " + feature + "[\\s\\S]*?// END OPTIONAL: " + feature);
      desired.action.code = desired.action.code.replace(optionalBlock, "");
    }
  }

  const list = (api("get", "/api/experimental/automation") || {}).data || [];
  const same = list.filter((entry) => entry.name === desired.name);
  if (same.length === 0) {
    log(file + ": automation missing; creating " + desired.name);
    api("post", "/api/experimental/automation", desired);
    return;
  }

  // Exactly one automation per name: prefer the one that already has the
  // desired code on our session, then any on our session.
  const keep =
    same.find((entry) => entry.action.code === desired.action.code && entry.sessionID === SESSION_ID) ||
    same.find((entry) => entry.sessionID === SESSION_ID) ||
    same[0];
  for (const extra of same) {
    if (extra.id === keep.id) continue;
    log(file + ": duplicate automation " + extra.id + "; deleting");
    api("delete", "/api/experimental/automation/" + extra.id);
  }

  const sameTrigger = JSON.stringify(keep.trigger) === JSON.stringify(desired.trigger);
  if (keep.sessionID !== SESSION_ID || !actionMatches(keep.action, desired.action) || !sameTrigger) {
    log(file + ": automation " + keep.id + " differs; replacing (state carried over as seed)");
    // The live state is the truth; a not-yet-run automation still carries its
    // bootstrap seed in args, and dropping it would re-wake handled items.
    const carried = keep.state || (keep.action && keep.action.args) || null;
    const seeded = Object.assign({}, desired, {
      action: Object.assign({}, desired.action, {
        args: carried || { seen: {}, reviewEpoch: {}, pending: [], lastError: null }
      })
    });
    // Create the replacement first: when the API rejects it, the working
    // automation must survive (a delete-first order emptied the project once).
    const created = api("post", "/api/experimental/automation", seeded);
    if (!created) throw new Error("replacement was not created; keeping " + keep.id);
    api("delete", "/api/experimental/automation/" + keep.id);
    return;
  }

  if (keep.status !== "active") {
    log(file + ": automation " + keep.id + " is " + keep.status + "; resuming");
    api("post", "/api/experimental/automation/" + keep.id + "/resume");
    return;
  }

  log(file + ": automation ok (" + keep.id + ")");
}

// A one-shot rebuild, invoked manually in the container:
//   node /dispatch/reconciler.js --rebuild-session
// The automations stay anchored to the same session id, so they survive it.
const REBUILD_SESSION = process.argv.includes("--rebuild-session");

try {
  if (REBUILD_SESSION) {
    try {
      api("delete", "/api/session/" + SESSION_ID);
      log("session deleted for rebuild: " + SESSION_ID);
    } catch (err) {
      console.error("session delete failed (continuing): " + (err.message || err));
    }
    ensureSession();
    return;
  }
  ensureSession();
  for (const file of payloadFiles()) ensureAutomation(file);
} catch (err) {
  // A missing server or a transient API error must not stop the loop.
  console.error("reconcile failed: " + (err && err.message ? err.message : err));
}
