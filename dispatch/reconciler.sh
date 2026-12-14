#!/bin/sh
# Reconcile the dispatch state forever: one pass, then sleep.
# Errors are logged by reconciler.js and retried on the next pass.
set -u

INTERVAL="${RECONCILE_INTERVAL:-300}"

while :; do
	node /dispatch/reconciler.js "$@"
	sleep "$INTERVAL"
done
