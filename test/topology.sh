#!/bin/sh
# topology.sh - Verify the deployed network and credential boundaries.
#
# Requires a running stack (docker compose up -d, plus the github-extra
# profile when that backend is enabled) and Docker on the host. It is not
# part of the Node regression suite because it inspects real containers:
#
#   sh test/topology.sh
#
# Every check prints PASS or FAIL; the exit status is non-zero if any failed.
set -u

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT" || exit 2

compose() { docker compose "$@"; }
failed=0

pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failed=$((failed + 1)); }

# ok NAME COMMAND...: the command must succeed.
ok() {
	name=$1
	shift
	if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}

# blocked NAME COMMAND...: the command must fail.
blocked() {
	name=$1
	shift
	if "$@" >/dev/null 2>&1; then fail "$name"; else pass "$name"; fi
}

# node_probe SERVICE CODE: run a Node one-liner inside a service.
node_probe() {
	compose exec -T "$1" node -e "$2"
}

# tcp_probe SERVICE HOST PORT: connect inside a service (Node).
tcp_probe() {
	compose exec -T "$1" node -e \
		"const net=require('net');const s=net.connect($3,'$2');s.setTimeout(3000);s.on('connect',()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(1));s.on('timeout',()=>{s.destroy();process.exit(1)});"
}

# dns_resolves SERVICE HOST
dns_resolves() {
	node_probe "$1" "require('dns').lookup('$2',(e)=>process.exit(e?1:0))"
}

# dns_blocked SERVICE HOST
dns_blocked() {
	node_probe "$1" "require('dns').lookup('$2',(e)=>process.exit(e?0:1))"
}

ip_of() {
	docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$(compose ps -q "$1")" |
		tr ' ' '\n' | grep -v '^$' | head -n 1
}

backend_ip=$(ip_of github-extra || true)

# --- reconciler: OpenCode API only -----------------------------------------
ok "reconciler reaches the OpenCode API with its password" \
	compose exec -T reconciler opencode --server http://opencode:4096 api get /api/session
ok "reconciler resolves opencode" dns_resolves reconciler opencode
blocked "reconciler resolves kleidophoros" dns_blocked reconciler kleidophoros
blocked "reconciler resolves code-server" dns_blocked reconciler code-server
blocked "reconciler resolves github-extra" dns_blocked reconciler github-extra
blocked "reconciler has no internet egress" \
	node_probe reconciler "fetch('https://api.github.com',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(0)).catch(()=>process.exit(1))"

# --- clients reach Kleidophoros, not the backend ---------------------------
ok "opencode reaches Kleidophoros" tcp_probe opencode kleidophoros 8080
ok "opencode resolves Kleidophoros" dns_resolves opencode kleidophoros
blocked "opencode resolves github-extra" dns_blocked opencode github-extra
ok "code-server reaches Kleidophoros" \
	compose exec -T code-server bash -c 'timeout 3 bash -c "echo > /dev/tcp/kleidophoros/8080"'

if [ -n "$backend_ip" ]; then
	blocked "opencode cannot reach the backend by IP" tcp_probe opencode "$backend_ip" 3100
	blocked "opencode cannot reach the backend through host.docker.internal" tcp_probe opencode host.docker.internal 3100
else
	fail "github-extra has an address (is the profile running?)"
fi

ok "github-extra publishes no port" test -z "$(compose port github-extra 3100 2>/dev/null)"

# --- backend: egress to GitHub, inbound from Kleidophoros ------------------
ok "github-extra resolves Kleidophoros" dns_resolves github-extra kleidophoros
ok "github-extra has HTTPS egress to api.github.com" \
	node_probe github-extra "fetch('https://api.github.com',{signal:AbortSignal.timeout(10000)}).then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
blocked "github-extra does not resolve a client" dns_blocked github-extra opencode

if [ "$failed" -ne 0 ]; then
	printf '%s check(s) failed\n' "$failed"
	exit 1
fi
printf 'all topology checks passed\n'
