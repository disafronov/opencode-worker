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
  const github = {
    search_issues: async (request) => {
      const query = request.query;
      if (query.indexOf("assignee") === 0) return { items: fixture.assigned || [] };
      if (query.indexOf("review-requested") === 0) return { items: fixture.reviews || [] };
      if (query.indexOf("author") === 0) return { items: fixture.authored || [] };
      if (query.indexOf("mentions") === 0) return { items: fixture.mentions || [] };
      if (query.indexOf("user:") === 0) return { items: fixture.recentlyUpdated || [] };
      throw new Error("unexpected query: " + query);
    },
    issue_read: async (request) => {
      if (request.method === "get") {
        const entry = (fixture.items || {})[request.issue_number];
        if (!entry) throw new Error("unknown item " + request.issue_number);
        return { issue: entry };
      }
      return { comments: (fixture.comments || {})[request.issue_number] || [] };
    },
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
  };
  // The notification and invitation tools are optional backends: a fixture
  // that does not provide them runs the poller exactly as a deployment
  // without them.
  if (fixture.notifications !== undefined) {
    github.list_notifications = async (request) => {
      if (fixture.notificationsError) throw new Error(fixture.notificationsError);
      const pages = fixture.notifications;
      return Array.isArray(pages) && pages.every((page) => Array.isArray(page))
        ? pages[request.page - 1] || []
        : pages;
    };
  }
  if (fixture.dismiss !== undefined) {
    github.dismiss_notification = async (request) => {
      const failures = fixture.dismissFailures || {};
      if ((failures[request.threadID] || 0) > 0) {
        failures[request.threadID] -= 1;
        throw new Error("dismiss failed");
      }
      (fixture.dismissed = fixture.dismissed || []).push(request.threadID);
    };
  }
  const toolset = { github };
  if (fixture.invitations !== undefined) {
    toolset["github-extra"] = {
      github_user_repository_invitations: async (request) => {
        if (fixture.invitationListError) throw new Error(fixture.invitationListError);
        const pages = fixture.invitations;
        return Array.isArray(pages) && pages.every((page) => Array.isArray(page))
          ? pages[request.page - 1] || []
          : pages;
      },
      github_user_repository_invitations_invitation_id: async (request) => {
        const failure = (fixture.acceptFailures || {})[request.invitation_id];
        if (failure === "404") throw new Error("GitHub API error: 404 Not Found");
        if (failure) throw new Error(failure);
        (fixture.accepted = fixture.accepted || []).push(request.invitation_id);
      }
    };
  }
  return toolset;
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

test("a trusted invitation is accepted and an unknown one stays pending", async () => {
  const fixture = {
    invitations: [[
      { id: 2, inviter: { login: "stranger" }, repository: { full_name: "stranger/repo", owner: { login: "stranger" } } },
      { id: 1, inviter: { login: "disafronov" }, repository: { full_name: "disafronov/proj", owner: { login: "disafronov" } } }
    ]]
  };
  const first = await poll(fixture, null);
  assert.deepEqual(fixture.accepted, [1]);
  assert.equal(first.state.invitations["1"].state, "accepted");
  assert.equal(first.state.invitations["2"].state, undefined);
  // A second run must not accept the same invitation again.
  await poll(fixture, first.state);
  assert.deepEqual(fixture.accepted, [1]);
});

test("an unavailable invitation backend does not disrupt polling", async () => {
  const fixture = {
    invitations: [],
    invitationListError: "backend unavailable",
    assigned: [item(1, { updated: "2026-12-11T10:05:00Z", comments: 1 })],
    comments: { 1: [HUMAN] }
  };
  const result = await poll(fixture, null);
  assert.equal(result.state.invitationsError, "backend unavailable");
  assert.equal(result.state.pending.length, 1);
});

test("a notification queues the item and is marked read only on the next run", async () => {
  const fixture = {
    assigned: [item(30, { updated: "2026-12-11T10:05:00Z" })],
    notifications: [[
      { id: "10", unread: true, reason: "assign", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 30", type: "Issue", url: "https://api.github.com/repos/o/r/issues/30" } }
    ]],
    items: {
      30: { number: 30, title: "item 30", html_url: "https://github.com/o/r/issues/30", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } }
    },
    dismiss: [],
    dismissed: []
  };
  const first = await poll(fixture, null);
  assert.equal(first.state.pending.length, 1);
  assert.ok(first.state.notifications.ack["10"]);
  // Not read in the run that queued it: the queue has to be durable first.
  assert.deepEqual(fixture.dismissed, []);
  const second = await poll(fixture, first.state);
  assert.deepEqual(fixture.dismissed, ["10"]);
  assert.equal(second.state.notifications.ack["10"], undefined);
});

test("subscription noise is never dispatched", async () => {
  const fixture = {
    notifications: [[
      { id: "40", unread: true, reason: "subscribed", updated_at: "2026-12-11T10:05:00Z", subject: { title: "item 34", type: "Issue", url: "https://api.github.com/repos/o/r/issues/34" } }
    ]],
    items: {
      34: { number: 34, title: "item 34", html_url: "https://github.com/o/r/issues/34", updated_at: "2026-12-11T10:05:00Z", comments: 0, user: { login: "human" } }
    },
    dismiss: []
  };
  const result = await poll(fixture, null);
  assert.equal(result.state.pending.length, 0);
  assert.deepEqual(result.state.notifications.ack, {});
});
