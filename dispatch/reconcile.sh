#!/bin/sh
# Reconcile the dispatch state forever: one pass, then sleep.
# Errors are logged by reconcile.js and retried on the next pass.
set -u

INTERVAL="${RECONCILE_INTERVAL:-300}"

while :; do
	node /dispatch/reconcile.js "$@"
	sleep "$INTERVAL"
done
