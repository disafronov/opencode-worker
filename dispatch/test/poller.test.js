// Tests for the GitHub poller queue.
//
// The poller in dispatch/poller-github.automation.json is the deployed code
// automation. The tests run it exactly as the OpenCode runtime does - as an
// async function with `tools`, `args` and `state` - against a fake GitHub API
// and assert on the state it returns. No network is touched.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "..", "..");
const PAYLOAD = JSON.parse(fs.readFileSync(path.join(ROOT, "dispatch", "poller-github.automation.json"), "utf8"));
// The automation body uses top-level await and return, like a module. Wrap it
// in an async function with the runtime's globals.
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runPoller = new AsyncFunction("tools", "args", "state", PAYLOAD.action.code);

const BOT = "disafronov-bot";

// A GitHub item as the search API returns it.
function item(number, options) {
  const opts = options || {};
  return {
    number,
    title: "item " + number,
    html_url: "https://github.com/o/r/issues/" + number,
    repository_url: "https://api.github.com/repos/o/r",
    updated_at: opts.updated || "2026-12-11T10:00:00Z",
    comments: opts.comments || 0,
    user: { login: opts.author || "human" },
    pull_request: opts.pr ? { html_url: "https://github.com/o/r/pull/" + number } : undefined
  };
}

// Fake `tools.github` backed by a fixture; reactions are recorded in it too.
function toolsFor(fixture) {
  return {
    github: {
      search_issues: async (request) => {
        const query = request.query;
        if (query.indexOf("assignee") === 0) return { items: fixture.assigned || [] };
        if (query.indexOf("review-requested") === 0) return { items: fixture.reviews || [] };
        if (query.indexOf("author") === 0) return { items: fixture.authored || [] };
        if (query.indexOf("mentions") === 0) return { items: fixture.mentions || [] };
        if (query.indexOf("user:") === 0) return { items: fixture.recentlyUpdated || [] };
        throw new Error("unexpected query: " + query);
      },
      issue_read: async (request) => ({
        comments: (fixture.comments || {})[request.issue_number] || []
      }),
      pull_request_read: async (request) => {
        if (request.method === "get_reviews") return (fixture.reviewsByPr || {})[request.pullNumber] || [];
        if (request.method === "get_commits") return (fixture.commitsByPr || {})[request.pullNumber] || [];
        if (request.method === "get_review_comments") {
          return { review_threads: (fixture.reviewThreadsByPr || {})[request.pullNumber] || [] };
        }
        throw new Error("unexpected method: " + request.method);
      },
      add_issue_comment: async (request) => {
        (fixture.reactions = fixture.reactions || []).push(request);
        return { id: "reaction" };
      },
      add_reply_to_pull_request_comment: async (request) => {
        (fixture.reactions = fixture.reactions || []).push(request);
        return { id: "reaction" };
      }
    }
  };
}

async function poll(fixture, state) {
  return runPoller(toolsFor(fixture), null, state);
}

const HUMAN = { id: 101, created_at: "2026-12-11T10:05:00Z", user: { login: "human" } };
const BOT_COMMENT = { id: 202, created_at: "2026-12-11T10:10:00Z", user: { login: BOT } };

test("a pending human activity survives newer bot activity and stays self-contained", async () => {
  // First pass: the human comment queues one activity.
  const first = await poll({
    assigned: [item(1, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 1: [HUMAN] }
  }, null);
  assert.equal(first.state.pending.length, 1);
  const queued = first.state.pending[0];
  assert.equal(queued.stamp, "2026-12-11T10:05:00Z");
  assert.deepEqual(queued.event, { at: "2026-12-11T10:05:00Z", author: "human", source: "comment", id: 101 });
  assert.equal(queued.dispatch, true);
  assert.match(queued.text, /Dispatch rules:/);

  // Second pass: the bot comments. The seen cache moves to the bot event, but
  // the queued human activity must not be replaced, mutated or acknowledged:
  // the runner would otherwise drop it.
  const second = await poll({
    assigned: [item(1, { updated: "2026-12-11T10:10:00Z", comments: 2 })],
    comments: { 1: [HUMAN, BOT_COMMENT] }
  }, first.state);
  assert.equal(second.state.pending.length, 1);
  assert.equal(second.state.pending[0].stamp, queued.stamp);
  assert.equal(second.state.pending[0].text, queued.text);
  assert.deepEqual(second.state.pending[0].event, queued.event);
  // The seen cache did move on - which is exactly why the runner must not
  // classify the entry with it.
  assert.match(second.state.seen["o/r#1"].e, new RegExp("\\|" + BOT + "$"));
});

test("an invisible change after bot activity is queued with dispatch intent", async () => {
  // First sighting of the bot comment only seeds the seen cache.
  const seeded = await poll({
    assigned: [item(1, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 1: [BOT_COMMENT] }
  }, null);
  assert.equal(seeded.state.pending.length, 0);

  // updated_at moved without a new event (body edit, label): a legitimate
  // wake-up even though the latest event is the bot's own.
  const invisible = await poll({
    assigned: [item(1, { updated: "2026-12-11T10:06:00Z", comments: 1 })],
    comments: { 1: [BOT_COMMENT] }
  }, seeded.state);
  assert.equal(invisible.state.pending.length, 1);
  assert.equal(invisible.state.pending[0].stamp, "2026-12-11T10:06:00Z");
  assert.equal(invisible.state.pending[0].event.author, BOT);
  assert.equal(invisible.state.pending[0].dispatch, true);
});

test("a new bot event alone queues nothing", async () => {
  const seeded = await poll({
    assigned: [item(1, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 1: [BOT_COMMENT] }
  }, null);
  const again = await poll({
    assigned: [item(1, { updated: "2026-12-11T10:12:00Z", comments: 2 })],
    comments: { 1: [BOT_COMMENT, { id: 303, created_at: "2026-12-11T10:12:00Z", user: { login: BOT } }] }
  }, seeded.state);
  assert.equal(again.state.pending.length, 0);
});

test("the eyes reaction follows the queued event, not the seen cache", async () => {
  // A human comment queues work; the reaction goes on that comment.
  const fixture = {
    assigned: [item(1, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 1: [HUMAN] }
  };
  await poll(fixture, null);
  assert.equal((fixture.reactions || []).length, 1);
  assert.equal(fixture.reactions[0].comment_id, HUMAN.id);
});
