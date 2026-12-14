// Deterministic regression tests for the runner/supervisor worktree protocol.
//
// Each test extracts an automation from its JSON payload, runs it against a
// temporary git repository with a fake OpenCode CLI, and asserts on the
// filesystem and the payload output. Nothing here talks to a real server.
"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const h = require("./helpers");

const SUPERVISOR = h.loadCommand("supervisor.automation.json");
const RUNNER = h.loadCommand("runner.automation.json");

function worktreePath(box, name) {
  return path.join(box.worktrees, name);
}

// The poller state the runner drains: one queued item for the workspace repo.
function pollerControl(entry) {
  return {
    sessions: { "": { data: [] } },
    active: { data: {} },
    automations: {
      data: [
        {
          name: "poller-github",
          state: {
            pending: [entry]
          }
        }
      ]
    }
  };
}

function queuedEntry(box) {
  return {
    key: "acme/demo#7",
    number: 7,
    stamp: "2026-01-01T00:00:00Z",
    title: "acme/demo#7: fix the thing",
    text: "do it",
    repo: "acme/demo",
    directory: box.repo
  };
}

// --- supervisor: orphan cleanup -------------------------------------------

test("supervisor keeps a worktree owned by a session", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-owned");
  h.setControl(box, { sessions: { "": { data: [h.dispatcher(), h.ownerSession(worktree)] } } });

  const out = h.run(box, SUPERVISOR);

  assert.ok(fs.existsSync(worktree), "an owned worktree must survive cleanup");
  assert.doesNotMatch(out, /orphan worktree removed/);
});

test("supervisor skips cleanup while the worktree lock is held", async (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-locked");
  const lock = await h.holdLock(box.worktreeLock);
  try {
    const out = h.run(box, SUPERVISOR);
    assert.ok(fs.existsSync(worktree), "cleanup must not run concurrently with provisioning");
    assert.match(out, /worktree coordination lock is busy/);
  } finally {
    lock.close();
  }
});

test("supervisor pages the session inventory to its end", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-page-two");
  // The owner sits on the second page: a first-page-only inventory would
  // mistake the worktree for an orphan.
  h.setControl(box, {
    sessions: {
      "": { data: [h.dispatcher()], cursor: { previous: null, next: "page-2" } },
      "page-2": { data: [h.ownerSession(worktree)], cursor: { previous: null, next: null } }
    }
  });

  const out = h.run(box, SUPERVISOR);

  assert.ok(fs.existsSync(worktree), "a session on a later page still owns its worktree");
  assert.doesNotMatch(out, /orphan worktree removed/);
});

test("supervisor revalidates ownership before removing a worktree", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-late-session");
  // The nudge pass and the first inventory miss the session; the
  // revalidation right before the removal sees it.
  h.setControl(box, {
    sessions: [
      { data: [h.dispatcher()] },
      { data: [h.dispatcher()] },
      { data: [h.dispatcher(), h.ownerSession(worktree)] }
    ]
  });

  const out = h.run(box, SUPERVISOR);

  assert.ok(fs.existsSync(worktree), "a session created after the inventory must protect the worktree");
  assert.match(out, /gained a session; kept/);
});

test("supervisor preserves a dirty worktree", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-dirty");
  fs.writeFileSync(path.join(worktree, "notes.txt"), "work in progress\n");
  h.setControl(box, { sessions: { "": { data: [h.dispatcher()] } } });

  const out = h.run(box, SUPERVISOR);

  assert.ok(fs.existsSync(path.join(worktree, "notes.txt")), "uncommitted work must survive cleanup");
  assert.match(out, /kept \(dirty\)/);
});

test("supervisor preserves unpushed commits", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-unpushed");
  fs.writeFileSync(path.join(worktree, "change.txt"), "committed but not pushed\n");
  h.git(worktree, ["add", "change.txt"]);
  h.git(worktree, ["commit", "-m", "local work"]);
  h.setControl(box, { sessions: { "": { data: [h.dispatcher()] } } });

  const out = h.run(box, SUPERVISOR);

  assert.ok(fs.existsSync(worktree), "unpushed commits must survive cleanup");
  assert.match(out, /kept \(unpushed commits/);
});

test("supervisor fails closed when a session page is unavailable", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-inventory-error");
  h.setControl(box, {
    sessions: {
      "": { data: [h.dispatcher()], cursor: { previous: null, next: "page-2" } },
      "page-2": { error: "session service unavailable" }
    }
  });

  const out = h.run(box, SUPERVISOR);

  assert.ok(fs.existsSync(worktree), "an unavailable page is not proof of orphanhood");
  assert.match(out, /cleanup skipped: session inventory unavailable/);
});

test("supervisor fails closed on a malformed session page", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-inventory-malformed");
  h.setControl(box, { sessions: { "": { data: [h.dispatcher()], malformed: true } } });

  const out = h.run(box, SUPERVISOR);

  assert.ok(fs.existsSync(worktree), "a page without a cursor is not proof of orphanhood");
  assert.match(out, /incomplete session page/);
});

test("supervisor removes a clean orphan worktree", (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-clean");
  h.setControl(box, { sessions: { "": { data: [h.dispatcher()] } } });

  const out = h.run(box, SUPERVISOR);

  assert.equal(fs.existsSync(worktree), false, "a clean, unowned worktree is still cleaned up");
  assert.match(out, /orphan worktree removed/);
});

test("cleanup recovers after the lock holder is killed", async (t) => {
  const box = h.sandbox(t);
  const worktree = h.addWorktree(box, "issue-crashed");
  // A separate process holds the worktree lock like a hung runner would.
  const holder = spawn(process.execPath, ["-e", [
    '"use strict";',
    'const net = require("node:net");',
    'const lock = net.createServer((socket) => socket.destroy());',
    'lock.listen({ path: "\\0" + process.env.WORKTREE_LOCK_NAME }, () => console.log("held"));',
    'setInterval(() => {}, 1000);'
  ].join("\n")], {
    env: { ...process.env, WORKTREE_LOCK_NAME: box.worktreeLock },
    stdio: ["ignore", "pipe", "pipe"]
  });
  t.after(() => { if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL"); });
  await h.waitFor(() => h.isLockHeld(box.worktreeLock), "the helper to hold the lock");
  h.setControl(box, { sessions: { "": { data: [h.dispatcher()] } } });

  let out = h.run(box, SUPERVISOR);
  assert.ok(fs.existsSync(worktree), "cleanup must wait for the lock holder");
  assert.match(out, /worktree coordination lock is busy/);

  // SIGKILL: the kernel drops the abstract socket with the process, so the
  // next pass runs at once - no age-based takeover, no stale lock.
  holder.kill("SIGKILL");
  await new Promise((resolve) => holder.on("exit", resolve));
  await h.waitFor(async () => !(await h.isLockHeld(box.worktreeLock)), "the kernel to release the lock");

  out = h.run(box, SUPERVISOR);
  assert.equal(fs.existsSync(worktree), false, "the orphan is cleaned once the holder is gone");
  assert.match(out, /orphan worktree removed/);
});

// --- runner: provisioning --------------------------------------------------

test("runner provisions a worktree and its session under the worktree lock", async (t) => {
  const box = h.sandbox(t);
  h.setControl(box, pollerControl(queuedEntry(box)));

  const out = h.run(box, RUNNER);

  const worktree = worktreePath(box, "acme-demo-issue7");
  assert.ok(fs.existsSync(worktree), "the runner must create the worktree");
  const sessions = h.createdSessions(box);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].location.directory, worktree, "the session must start in its worktree");
  assert.equal(await h.isLockHeld(box.worktreeLock), false, "the lock must be released");
  assert.match(out, /started ses_created_1/);
});

test("runner does not provision while the worktree lock is held", async (t) => {
  const box = h.sandbox(t);
  const lock = await h.holdLock(box.worktreeLock);
  h.setControl(box, pollerControl(queuedEntry(box)));
  try {
    const out = h.run(box, RUNNER);
    assert.equal(fs.existsSync(worktreePath(box, "acme-demo-issue7")), false, "no worktree without the lock");
    assert.equal(h.createdSessions(box).length, 0, "no session without the lock");
    assert.match(out, /worktree coordination lock is busy/);
  } finally {
    lock.close();
  }
});

test("supervisor keeps the worktree the runner provisioned for its session", (t) => {
  const box = h.sandbox(t);
  h.setControl(box, pollerControl(queuedEntry(box)));
  h.run(box, RUNNER);
  const worktree = worktreePath(box, "acme-demo-issue7");
  // The server now lists the session the runner created in that worktree.
  h.setControl(box, { sessions: { "": { data: [h.dispatcher(), h.ownerSession(worktree)] } } });

  const out = h.run(box, SUPERVISOR);

  assert.ok(fs.existsSync(worktree), "a runner-provisioned worktree belongs to its session");
  assert.doesNotMatch(out, /orphan worktree removed/);
});

test("supervisor never cleans while the runner is provisioning", async (t) => {
  const box = h.sandbox(t);
  h.setControl(box, pollerControl(queuedEntry(box)));
  // The session creation call blocks, so the worktree exists while the
  // runner still holds the worktree lock.
  const runner = h.start(box, "runner.automation.json", "RUNNER_EOF", {
    FAKE_DELAY_MS: "5000",
    FAKE_DELAY_ENDPOINT: "/api/session",
    FAKE_DELAY_METHOD: "post"
  });
  t.after(() => {
    if (runner.child.exitCode === null && runner.child.signalCode === null) runner.child.kill("SIGKILL");
  });
  const worktree = worktreePath(box, "acme-demo-issue7");
  await h.waitFor(() => fs.existsSync(worktree), "the runner to create the worktree");

  const out = h.run(box, SUPERVISOR);

  assert.ok(fs.existsSync(worktree), "cleanup must not run concurrently with provisioning");
  assert.match(out, /worktree coordination lock is busy/);
});
