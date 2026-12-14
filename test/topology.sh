#!/bin/sh
# topology.sh - Verify the deployed network and credential boundaries.
#
# Requires a running stack (docker compose up -d) and Docker on the host. With
# the optional github-extra profile (docker compose --profile github-extra up
# -d) the backend checks run; without it the script checks the base topology
# and that the direct backend URL fails:
#
#   sh test/topology.sh
#
# Probe convention: a probe exits 0 when the target is reachable, 3 when it is
# blocked and any other status when the probe itself could not run (missing
# container, missing tool, broken command). A broken probe is never reported
# as isolation: expect_blocked only accepts exit 3.
#
# Every check prints PASS, FAIL or SKIP; the exit status is non-zero if any
# check failed.
set -u

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT" || exit 2

compose() { docker compose "$@"; }

failed=0

pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failed=$((failed + 1)); }
skip() { printf 'SKIP %s\n' "$1"; }

# expect_ok NAME COMMAND...: the command must succeed.
expect_ok() {
	name=$1
	shift
	if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}

# expect_reachable NAME PROBE...: the probe must report the target reachable.
expect_reachable() {
	name=$1
	shift
	"$@" >/dev/null 2>&1
	rc=$?
	if [ "$rc" -eq 0 ]; then
		pass "$name"
	else
		fail "$name (probe exit $rc, expected reachable)"
	fi
}

# expect_blocked NAME PROBE...: the probe must report the target blocked.
# Reaching the target or a broken probe both fail the check.
expect_blocked() {
	name=$1
	shift
	"$@" >/dev/null 2>&1
	rc=$?
	case $rc in
		3) pass "$name" ;;
		0) fail "$name (reachable, expected blocked)" ;;
		*) fail "$name (probe exit $rc: a broken probe is not isolation)" ;;
	esac
}

# --- probes ---------------------------------------------------------------

# node_probe SERVICE CODE: run a Node one-liner inside a service.
node_probe() {
	compose exec -T "$1" node -e "$2"
}

# bash_probe SERVICE CODE ARG...: run a bash script inside a service.
bash_probe() {
	service=$1
	code=$2
	shift 2
	compose exec -T "$service" bash -c "$code" bash "$@"
}

# dns_probe SERVICE HOST: 0 if the name resolves, 3 if it does not.
dns_probe() {
	node_probe "$1" "require('dns').lookup('$2',(e)=>process.exit(e?3:0))"
}

# tcp_probe SERVICE HOST PORT: 0 if the port connects, 3 if it does not.
tcp_probe() {
	node_probe "$1" "const net=require('net');const s=net.connect($3,'$2');s.setTimeout(3000);s.on('connect',()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(3));s.on('timeout',()=>{s.destroy();process.exit(3)});"
}

# fetch_probe SERVICE URL: 0 if the URL answers, 3 if the request fails.
fetch_probe() {
	node_probe "$1" "fetch('$2',{signal:AbortSignal.timeout(10000)}).then(()=>process.exit(0)).catch(()=>process.exit(3))"
}

# bash_dns_probe SERVICE HOST: 0 if the name resolves, 3 if it does not.
bash_dns_probe() {
	bash_probe "$1" "if getent hosts '$2' >/dev/null 2>&1; then exit 0; else exit 3; fi"
}

# bash_tcp_probe SERVICE HOST PORT: 0 if the port connects, 3 if it does not.
bash_tcp_probe() {
	bash_probe "$1" "timeout 3 bash -c 'echo > /dev/tcp/$2/$3' >/dev/null 2>&1; rc=\$?; case \$rc in 0) exit 0 ;; 124|1) exit 3 ;; *) exit \$rc ;; esac"
}

# dns_service SERVICE HOST: use a DNS tool the service actually has.
dns_service() {
	case $1 in
		code-server|kleidophoros) bash_dns_probe "$@" ;;
		*) dns_probe "$@" ;;
	esac
}

# tcp_service SERVICE HOST PORT: use a TCP tool the service actually has.
tcp_service() {
	case $1 in
		code-server|kleidophoros) bash_tcp_probe "$@" ;;
		*) tcp_probe "$@" ;;
	esac
}

# copy_mcp_probe SERVICE: copy the dependency-free MCP client into a service.
copy_mcp_probe() {
	compose exec -T "$1" sh -c 'cat > /tmp/mcp-probe.js' < test/mcp-probe.js
}

# mcp_probe SERVICE URL EXPECTED_TOOL...: run the MCP client inside a service.
mcp_probe() {
	service=$1
	url=$2
	shift 2
	case $service in
		code-server)
			# The image ships Node inside the code-server tree, not in PATH.
			bash_probe "$service" 'probe=$1; shift; if command -v node >/dev/null 2>&1; then exec node "$probe" "$@"; fi; exec /usr/lib/code-server/lib/node "$probe" "$@"' /tmp/mcp-probe.js "$url" "$@"
			;;
		*)
			compose exec -T "$service" node /tmp/mcp-probe.js "$url" "$@"
			;;
	esac
}

# --- container inventory --------------------------------------------------

cid() {
	compose ps -q "$1"
}

# ips_of SERVICE: every address of the service, on every network.
ips_of() {
	docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{"\n"}}{{end}}' "$(cid "$1")" 2>/dev/null |
		grep -v '^$'
}

# ip_on_network SERVICE NETWORK: the address of the service on one network.
ip_on_network() {
	docker inspect -f '{{range $name, $net := .NetworkSettings.Networks}}{{$name}} {{$net.IPAddress}}{{"\n"}}{{end}}' "$(cid "$1")" 2>/dev/null |
		while read -r name ip; do
			case $name in
				*"_$2"|"$2") printf '%s\n' "$ip" ;;
			esac
		done
}

# networks_of SERVICE: the compose networks the service really joined.
networks_of() {
	docker inspect -f '{{range $name, $net := .NetworkSettings.Networks}}{{$name}}{{"\n"}}{{end}}' "$(cid "$1")" 2>/dev/null |
		sed "s/^${project}_//" | grep -v '^$' | sort | tr '\n' ' '
}

# expect_networks NAME SERVICE "NETWORK...": exact membership, sorted.
expect_networks() {
	name=$1
	service=$2
	want=$3
	got=$(networks_of "$service")
	if [ "$got" = "$want" ]; then
		pass "$name"
	else
		fail "$name (got '$got', want '$want')"
	fi
}

# service_port SERVICE: the TCP port a service listens on, empty if none.
service_port() {
	case $1 in
		opencode) printf '4096\n' ;;
		code-server) printf '8080\n' ;;
		kleidophoros) printf '8080\n' ;;
		github-extra) printf '3100\n' ;;
		*) printf '\n' ;;
	esac
}

# expect_blocked_ips NAME FROM TO: FROM cannot reach any address of TO.
expect_blocked_ips() {
	name=$1
	from=$2
	to=$3
	port=$(service_port "$to")
	found=0
	for ip in $(ips_of "$to"); do
		found=1
		expect_blocked "$name ($ip:$port)" tcp_service "$from" "$ip" "$port"
	done
	[ "$found" -eq 1 ] || fail "$name (no address for $to)"
}

# --- stack inventory ------------------------------------------------------

project=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$(cid opencode)" 2>/dev/null || true)
if [ -z "$project" ]; then
	printf 'FAIL cannot inspect the opencode container: is the stack running?\n'
	exit 1
fi

backend_all=$(compose ps -a -q github-extra 2>/dev/null || true)
backend_running=$(compose ps --status running -q github-extra 2>/dev/null || true)
if [ -n "$backend_all" ] && [ -z "$backend_running" ]; then
	fail "github-extra exists but is not running (startup failed?)"
fi

expect_networks "opencode joins kleidophoros, github-extra and reconciliation" opencode "github-extra kleidophoros reconciliation "
expect_networks "code-server joins kleidophoros and github-extra" code-server "github-extra kleidophoros "
expect_networks "kleidophoros joins kleidophoros only" kleidophoros "kleidophoros "
expect_networks "reconciler joins reconciliation only" reconciler "reconciliation "
expect_ok "opencode publishes its port" test -n "$(compose port opencode 4096 2>/dev/null)"
expect_ok "code-server publishes its port" test -n "$(compose port code-server 8080 2>/dev/null)"

# --- reconciler: OpenCode API only -----------------------------------------

# The reconciler has no OpenCode runtime: probe the API with node fetch and
# Basic auth, exactly like reconciler.js does.
# The server checks the user name too: only "opencode" is accepted.
API_PROBE='fetch("http://opencode:4096/api/session", { headers: { authorization: "Basic " + Buffer.from("opencode:" + (process.env.OPENCODE_PASSWORD || "")).toString("base64") } }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'
tries=0
until compose exec -T reconciler node -e "$API_PROBE" >/dev/null 2>&1; do
	tries=$((tries + 1))
	if [ "$tries" -ge 30 ]; then break; fi
	sleep 2
done
if [ "$tries" -lt 30 ]; then
	pass "reconciler reaches the OpenCode API with its password"
else
	fail "reconciler reaches the OpenCode API with its password"
fi

expect_reachable "reconciler resolves opencode" dns_service reconciler opencode
expect_blocked "reconciler does not resolve kleidophoros" dns_service reconciler kleidophoros
expect_blocked "reconciler does not resolve code-server" dns_service reconciler code-server
expect_blocked_ips "reconciler cannot reach kleidophoros by IP" reconciler kleidophoros
expect_blocked_ips "reconciler cannot reach code-server by IP" reconciler code-server
expect_blocked "reconciler has no internet egress" fetch_probe reconciler https://api.github.com
github_ip=$(node -e "require('dns').lookup('api.github.com',(e,a)=>process.stdout.write(e?'':a))" 2>/dev/null || true)
if [ -n "$github_ip" ]; then
	expect_blocked "reconciler cannot reach the internet by IP" tcp_service reconciler "$github_ip" 443
else
	fail "cannot resolve api.github.com on the host to probe direct-IP egress"
fi

# --- clients reach Kleidophoros, not the backend ---------------------------

expect_reachable "opencode reaches Kleidophoros" tcp_service opencode kleidophoros 8080
expect_reachable "code-server reaches Kleidophoros" tcp_service code-server kleidophoros 8080
kleidophoros_ip=$(ip_on_network kleidophoros kleidophoros)
if [ -n "$kleidophoros_ip" ]; then
	expect_reachable "opencode reaches Kleidophoros by IP" tcp_service opencode "$kleidophoros_ip" 8080
	expect_reachable "code-server reaches Kleidophoros by IP" tcp_service code-server "$kleidophoros_ip" 8080
else
	fail "clients reach Kleidophoros by IP (no kleidophoros-network address)"
fi
expect_reachable "opencode resolves host.docker.internal" dns_service opencode host.docker.internal
expect_blocked "code-server has no host.docker.internal mapping" dns_service code-server host.docker.internal

# --- Kleidophoros keeps serving Git and the other MCP routes ---------------

# Git Smart HTTP through the proxy. This needs a github.com Git upstream, so
# it only runs when one is configured (the topology CI uses an anonymous one).
if compose exec -T kleidophoros sh -c 'grep -qE "^[[:space:]]*github[.]com[[:space:]]" /run/secrets/git-auth' 2>/dev/null; then
	expect_ok "opencode fetches Git through Kleidophoros" \
		compose exec -T opencode git ls-remote http://kleidophoros:8080/git/github.com/octocat/Hello-World.git HEAD
else
	skip "Git through Kleidophoros: github.com is not a configured Git upstream"
fi

# The github MCP route must survive: the generated Kleidophoros config still
# contains it. A functional initialize is not asserted because the CI upstream
# token is a dummy and the upstream would reject it.
expect_ok "the github MCP route through Kleidophoros still exists" \
	compose exec -T kleidophoros sh -c 'grep -q "/mcp/github" /run/default.conf'

# --- optional backend -----------------------------------------------------

if [ -n "$backend_running" ]; then
	expect_networks "github-extra joins github-extra only" github-extra "github-extra "
	expect_ok "github-extra publishes no port" test -z "$(compose port github-extra 3100 2>/dev/null)"
	expect_ok "github-extra has no published ports in Docker" test -z "$(docker port "$backend_running" 2>/dev/null)"
	expect_ok "github-extra runs as the node user" compose exec -T github-extra sh -c 'test "$(id -un)" = node'
	expect_ok "github-extra can read its token secret" \
		compose exec -T github-extra sh -c 'test -r /run/secrets/github-extra-token'
	expect_ok "github-extra has its OpenAPI spec" compose exec -T github-extra sh -c 'test -f /github-extra/openapi.json'
	expect_ok "github-extra starts the upstream server" \
		sh -c "docker inspect -f '{{json .Config.Cmd}}' '$backend_running' | grep -q 'dist/index.js'"
	expect_reachable "github-extra listens on its MCP port" tcp_probe github-extra 127.0.0.1 3100

	# The trusted clients reach the backend directly on its own network;
	# the reconciler does not.
	expect_reachable "opencode resolves github-extra" dns_service opencode github-extra
	expect_reachable "code-server resolves github-extra" dns_service code-server github-extra
	expect_reachable "opencode reaches the backend" tcp_service opencode github-extra 3100
	expect_reachable "code-server reaches the backend" tcp_service code-server github-extra 3100
	expect_blocked "opencode cannot reach the backend through host.docker.internal" \
		tcp_service opencode host.docker.internal 3100
	expect_blocked "reconciler does not resolve github-extra" dns_service reconciler github-extra
	expect_blocked_ips "reconciler cannot reach the backend by IP" reconciler github-extra

	# Kleidophoros and the backend share no network: neither resolves nor
	# reaches the other, by name or by IP.
	expect_blocked "kleidophoros does not resolve github-extra" dns_service kleidophoros github-extra
	expect_blocked_ips "kleidophoros cannot reach the backend by IP" kleidophoros github-extra
	expect_blocked "github-extra does not resolve Kleidophoros" dns_service github-extra kleidophoros
	expect_blocked_ips "github-extra cannot reach Kleidophoros by IP" github-extra kleidophoros

	# The backend keeps HTTPS egress and shares its network with the trusted
	# clients: Docker networks are mutual, so the clients reach it and it
	# reaches them. Only Kleidophoros and the reconciler are out of reach.
	expect_reachable "github-extra has HTTPS egress to api.github.com" \
		fetch_probe github-extra https://api.github.com
	expect_reachable "github-extra resolves opencode" dns_service github-extra opencode
	expect_reachable "github-extra reaches opencode" tcp_service github-extra opencode 4096
	expect_reachable "github-extra resolves code-server" dns_service github-extra code-server
	expect_reachable "github-extra reaches code-server" tcp_service github-extra code-server 8080
	expect_blocked "github-extra does not resolve reconciler" dns_service github-extra reconciler

	# End to end: direct MCP initialize and tools/list from both trusted
	# clients, without the Kleidophoros hop.
	for client in opencode code-server; do
		if ! copy_mcp_probe "$client"; then
			fail "MCP probe: cannot copy the probe into $client"
		elif mcp_probe "$client" http://github-extra:3100/mcp \
			github_user_repository_invitations \
			github_user_repository_invitations_invitation_id; then
			pass "MCP initialize and tools/list from $client expose exactly the two invitation tools"
		else
			fail "MCP initialize and tools/list from $client expose exactly the two invitation tools"
		fi
	done
else
	skip "github-extra is not running: backend isolation checks need --profile github-extra"
	expect_blocked "the direct github-extra MCP URL fails while the profile is disabled" \
		node_probe opencode "fetch('http://github-extra:3100/mcp',{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'topology',version:'0'}}})}).then(()=>process.exit(0)).catch(()=>process.exit(3))"
fi

if [ "$failed" -ne 0 ]; then
	printf '%s check(s) failed\n' "$failed"
	exit 1
fi
printf 'all topology checks passed\n'
