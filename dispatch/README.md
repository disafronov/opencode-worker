# Integration dispatch

Desired-state bundle for the integration worker: one dispatcher session and
one OpenCode automation per integration service (GitHub now, GitLab later).
Every poller feeds the same dispatcher, which fans work out into full sessions
through `fanout.js`.

The `reconciler` compose service runs `reconciler.sh` in a loop. Each
pass:

1. Ensures the dispatcher session (`ses_integration_dispatcher`, agent
   `supervise`) exists. An existing session is never modified.
2. For every `*.automation.json` payload in this directory:
   - creates the automation when it is missing;
   - deletes duplicates with the same name;
   - replaces it when its code or anchor session changed, carrying the live
     state over as the bootstrap seed (so already handled items are not
     processed again);
   - resumes it when it was paused.

Sessions and automations are server state: this bundle is the source of truth
and the reconciler is the only writer.

## Files

| File | Purpose |
|---|---|
| `reconciler.js` | One reconciliation pass (supports `--dry-run`). |
| `reconciler.sh` | Loop: one pass, then sleep `RECONCILE_INTERVAL` (default 300s). |
| `poller-github.automation.json` | GitHub work poller: turns activity into the queue. |
| `runner.automation.json` | Drains the queue: one session per pending activity, in a worktree. |
| `supervisor.automation.json` | Nudges stalled sessions and cleans orphan worktrees. |
| `test/` | Deterministic regression tests (`node --test dispatch/test/`). |

## Queue and delivery

The poller queues one self-contained entry per activity: its own stamp, the
event that caused it (identity and author) and an explicit dispatch intent.
The runner never re-classifies a queued entry with the newer mutable `seen`
cache - a newer bot event must not acknowledge older human work.

The runner keeps a ledger (`$DISPATCH_STATE_DIR/runner.json`, by default
`/home/node/.local/state/runner.json`) mapping `<poller>|<item>` to the last
delivered stamp. Delivery is **at-least-once**: the stamp is committed only
after the prompt was accepted, so a crash in between re-delivers that activity
on the next pass (the API has no idempotency key). A missing ledger is a fresh
start; a corrupt, unreadable or wrongly shaped one aborts the pass instead of
being silently replaced.

## Updating a poller

The automation payloads are deployment artifacts: regenerate them in the
poller repository (`make payload`) and copy them here. The reconciler picks
the change up on its next pass and reseeds the automation from its live state.

## Worktree coordination

The runner creates a worktree per queued item, and the supervisor removes
worktrees that no session owns. Both run as shell automations in the same
container, so they coordinate through a kernel-owned lock:

- **Mutual exclusion.** `opencode-worktree-lock` is a Linux
  abstract-namespace socket (a Node `net` server), held by the runner for the
  whole pass and by the supervisor for the whole cleanup pass. `bind()` is
  atomic, the kernel drops the name when the holder dies (even on SIGKILL),
  and a live holder is never displaced for being old: there is no stale-lock
  takeover and no lease to renew. A busy lock simply skips the other pass.
- **Complete inventory.** `/api/session` is cursor-paginated (the newest 50
  sessions by default), so cleanup pages through `cursor.next` to the end. A
  failed or malformed page is not an empty inventory: cleanup is skipped.
- **Revalidate and preserve.** Ownership is re-read right before a removal,
  and a worktree is kept when it is dirty, has unpushed commits, or has live
  processes inside it. Removal uses `git worktree remove` without `--force`,
  so git itself refuses a worktree that changed after the check. Processes are
  never killed.

The scripts read their paths from the environment with production defaults:
`DISPATCH_STATE_DIR` (`/home/node/.local/state`),
`DISPATCH_WORKTREE_ROOT` (`/home/node/.local/share/opencode/worktree/dispatch`),
`DISPATCH_WORKSPACE_ROOT` (`/srv`) and `DISPATCH_WORKTREE_ROOTS`
(colon-separated managed cleanup roots). `RUNNER_LOCK_NAME` and
`WORKTREE_LOCK_NAME` override the lock names. The tests use these overrides to
run in a temporary sandbox with a fake `opencode` CLI.

The reconciler talks to the server through the `opencode` CLI, so it also
needs the OpenCode server password when the server enables auth: the CLI reads
`OPENCODE_PASSWORD` (with `OPENCODE_SERVER_PASSWORD` as a fallback). In Compose
that single value lives in `.reconciler.env`; the reconciler receives no other
credential.

## Test

```sh
node --test dispatch/test/
OPENCODE_SERVER=http://127.0.0.1:4096 node dispatch/reconciler.js --dry-run
OPENCODE_SERVER=http://127.0.0.1:4096 node dispatch/reconciler.js
```

The tests extract the automation code from the payloads, so they cover
exactly what is deployed: the runner runs its exact shell command against a
test double of the `opencode` CLI, and the poller runs with fake `tools`.
