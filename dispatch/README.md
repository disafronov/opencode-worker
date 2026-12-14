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
| `automation.json` | Payload for the GitHub work poller. |

## Updating a poller

`automation.json` is a deployment artifact: regenerate it in the poller
repository (`make payload`) and copy it here. The reconciler picks the change
up on its next pass and reseeds the automation from its live state.

## Test

```sh
node --test dispatch/runner.test.js
OPENCODE_SERVER=http://127.0.0.1:4096 node dispatch/reconcile.js --dry-run
OPENCODE_SERVER=http://127.0.0.1:4096 node dispatch/reconcile.js
```

The runner tests extract the runner from `runner.automation.json`, so they
cover exactly what is deployed. The queue tests run its exact shell command
against a test double of the `opencode` CLI and a temporary state directory.
