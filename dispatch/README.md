# Integration dispatch

Desired-state bundle for the integration worker: one dispatcher session and
one OpenCode automation per integration service (GitHub now, GitLab later).
Every poller feeds the same dispatcher, which fans work out into full sessions
through `fanout.js`.

The `reconciler` compose service runs `reconcile.sh` in a loop. Each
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
| `reconcile.js` | One reconciliation pass (supports `--dry-run`). |
| `reconcile.sh` | Loop: one pass, then sleep `RECONCILE_INTERVAL` (default 300s). |
| `poller-github.automation.json` | GitHub work poller: turns activity into the queue. |
| `runner.automation.json` | Drains the queue: one session per pending activity. |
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

## Test

```sh
node --test dispatch/test/
OPENCODE_SERVER=http://127.0.0.1:4096 node dispatch/reconcile.js --dry-run
OPENCODE_SERVER=http://127.0.0.1:4096 node dispatch/reconcile.js
```

The tests extract the automation code from the payloads, so they cover
exactly what is deployed: the runner runs its exact shell command against a
test double of the `opencode` CLI, and the poller runs with fake `tools`.
