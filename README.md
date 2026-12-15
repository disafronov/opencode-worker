# OpenCode Worker

Docker Compose deployment for an OpenCode worker environment.

## Services

- `opencode` — OpenCode runtime (`ghcr.io/disafronov/opencode-runtime:2.1.1`)
- `reconciler` — keeps the system session and poller automations alive
  (`ghcr.io/disafronov/opencode-reconciler`; sources and tests live in
  [disafronov/opencode-reconciler](https://github.com/disafronov/opencode-reconciler))
- `code-server` — browser-based editor (`codercom/code-server:4.149.1`)
- `kleidophoros` — credential-injecting proxy for Git and MCP (`ghcr.io/disafronov/kleidophoros:2.0.2`)
- `github-extra` — optional GitHub invitation MCP backend
  (`evilfreelancer/openapi-to-mcp:0.1.7`, see [GitHub invitations backend](#github-invitations-backend))

## Setup

1. Create local environment files from examples:

   ```sh
   cp .env.example .env
   cp .opencode.env.example .opencode.env
   cp .reconciler.env.example .reconciler.env
   cp .code-server.env.example .code-server.env
   ```

2. Set required passwords:

   - `.opencode.env`: set a non-empty `OPENCODE_PASSWORD`
   - `.reconciler.env`: set the same `OPENCODE_PASSWORD` (the reconciler
     authenticates to the OpenCode server over HTTP; it receives no other
     credentials)
   - `.code-server.env`: set a non-empty `PASSWORD` (different from `OPENCODE_PASSWORD`)

3. Create local config files from examples:

   ```sh
   cp config/git-auth.conf.example config/git-auth.conf
   cp config/mcp-auth.json.example config/mcp-auth.json
   chmod 600 config/git-auth.conf config/mcp-auth.json
   ```

   Fill in credentials as needed. Empty or whitespace-only secret files are treated by Kleidophoros as "not configured".

   The GitHub route in `config/mcp-auth.json.example` carries
   `X-MCP-Toolsets: default,notifications`: the dispatcher poller processes
   actionable GitHub notifications through those tools, and the token needs
   the corresponding notification access. Without them the poller keeps
   working from search alone.

4. Ensure `config/opencode/` exists (mounted read-only into the `opencode` container).

## Run

```sh
docker compose up -d
```

After changing Kleidophoros secrets or templates, recreate the proxy container:

```sh
docker compose up -d --force-recreate kleidophoros
```

## Ports

- OpenCode: `${OPENCODE_BIND_ADDRESS:-127.0.0.1}:${OPENCODE_PORT:-4096}` -> container `4096`
- code-server: `${CODE_SERVER_BIND_ADDRESS:-127.0.0.1}:${CODE_SERVER_PORT:-4095}` -> container `8080`

Bind addresses and ports are configured via `.env` (Compose interpolation only).
`github-extra` publishes no port.

## Volumes

- `workspace` — shared workspace mounted at `/srv`
- `opencode-home` — OpenCode home (`/home/node`)
- `code-server-home` — code-server home (`/home/coder`)
- `git-config` — generated Git config shared from Kleidophoros

## Networks

Each service joins only what it needs:

| Service | `kleidophoros` | `reconciliation` (internal) | `github-extra` |
|---|---|---|---|
| `opencode` | yes | yes | yes |
| `code-server` | yes | no | yes |
| `kleidophoros` | yes | no | no |
| `reconciler` | no | yes | no |
| `github-extra` | no | no | yes |

- `kleidophoros` is the client network: OpenCode and code-server reach
  Kleidophoros for both Git and MCP. Kleidophoros joins no other network.
- `reconciliation` is `internal: true` and holds only OpenCode and the
  reconciler. The reconciler reaches `http://opencode:4096` and has no
  internet, Kleidophoros, code-server or MCP backend access. It gets no
  `host.docker.internal` mapping.
- `github-extra` holds the optional invitation backend and the trusted clients
  that use it directly. Kleidophoros is not a member: Kleidophoros and the
  backend cannot resolve or reach each other, by name or by IP. It is not
  internal on purpose: the backend needs HTTPS egress to `api.github.com`.
  The backend publishes no ports.

Docker networks are mutual: every member can reach every other member of the
same network. Because OpenCode and code-server join both the client and the
backend network, they reach both backends, and each backend reaches the
clients. The bridge through the clients is bidirectional; the isolation is
between the backends and around the reconciler.

The host, the Docker daemon and anyone with admin access on it are trusted and
outside this isolation model.

## Verification

The automation sources, payloads and their regression tests live in
[disafronov/opencode-reconciler](https://github.com/disafronov/opencode-reconciler);
this repository verifies the deployment.

`test/topology.sh` checks the boundaries on real containers: exact network
membership, DNS and direct-IP reachability in both directions (including
Kleidophoros against the github-extra backend), published ports, reconciler
egress, backend secret readability and startup, Git through Kleidophoros and
the direct MCP `initialize`/`tools/list` surface from both trusted clients. It
needs a running stack and Docker on the host:

```sh
docker compose up -d
sh test/topology.sh                    # base topology; the direct backend URL must fail
docker compose --profile github-extra up -d
sh test/topology.sh                    # full backend isolation and direct MCP checks
```

The `Topology` GitHub Actions workflow runs both phases on a runner with
Docker, with mock credentials: a dummy invitation token, and no GitHub
mutation is issued. Real GitHub API behavior (egress with a real PAT, actually
accepting an invitation) is a manual smoke test on a deployed host, not a CI
check.

`test/mcp-probe.js` is the dependency-free MCP client used by the topology
check; it is not part of the Node regression suite.

## GitHub invitations backend

`github-extra` is an optional MCP server for the GitHub repository invitation
operations the official GitHub MCP does not provide. It is a pinned upstream
[openapi-to-mcp](https://github.com/EvilFreelancer/openapi-to-mcp) image driven
by `github-extra/openapi.json`.

It exposes exactly two tools:

| Tool | GitHub operation |
|---|---|
| `github_user_repository_invitations` | `GET /user/repository_invitations` (with `page` / `per_page`) |
| `github_user_repository_invitations_invitation_id` | `PATCH /user/repository_invitations/{invitation_id}` (accept an invitation) |

No DELETE, no other REST endpoint, no request body, no arbitrary URL, method or
header override.

### Credentials

The backend needs a **classic** GitHub PAT with the `repo` scope (GitHub's
invitation endpoints are covered by it). Add `workflow` only if the same token
is also used for repository automation; a token with only `repo:invite` is not
required. It is a Docker secret, never a Compose value or a client setting:

```sh
cp config/github-extra-token.example config/github-extra-token
sudo chown 1000:1000 config/github-extra-token
chmod 600 config/github-extra-token
# put the PAT into config/github-extra-token
```

A file-backed Compose secret keeps the host file ownership and mode, and the
backend runs as the `node` user (UID 1000 in the image). If the file belongs to
another UID, the container cannot read it; the startup wrapper then exits with
an explicit error instead of running without a token. Do not make the token
world-readable to work around that: `chown` it to the container user and keep
`0600` (the topology check verifies readability).

The container wrapper copies the secret into `MCP_API_BEARER_TOKEN` for the
upstream process; the token is sent to GitHub as
`Authorization: Bearer <token>`. It is not stored in the workspace, the client
configuration or the repository, and it is never printed by the wrapper.

There is no separate inbound MCP token: openapi-to-mcp does not implement
inbound authentication. Access control is the network isolation described
above: only the trusted clients join the backend network.

### Enable

The service uses the `github-extra` Compose profile, so it is off by default:

```sh
docker compose --profile github-extra up -d
```

Configure the client (for example OpenCode) with the backend URL directly:

```json
{
  "mcp": {
    "github-extra": {
      "type": "remote",
      "url": "http://github-extra:3100/mcp"
    }
  }
}
```

Kleidophoros is not on the `github-extra` network, so there is no
`config/mcp-auth.json` route for this backend.

Without the profile, the backend is not running and the direct URL fails; the
rest of the worker keeps working.

### Migration from the Kleidophoros route

Earlier versions proxied the backend through Kleidophoros at
`http://kleidophoros:8080/mcp/github-extra` and kept a `github-extra` entry in
`config/mcp-auth.json`. That route cannot work anymore, and the Compose
default network was renamed to `kleidophoros`. For an existing local
configuration:

1. Remove the `github-extra` entry from `config/mcp-auth.json`.
2. Point the MCP client at the direct URL `http://github-extra:3100/mcp`.
3. Apply the change:

   ```sh
   docker compose up -d
   docker compose up -d --force-recreate kleidophoros
   ```

The old `<project>_default` network is unused afterwards; remove it with
`docker network rm <project>_default` if it lingers.

### OpenAPI subset

`github-extra/openapi.json` is generated in
[disafronov/opencode-reconciler](https://github.com/disafronov/opencode-reconciler)
from the official
[github/rest-api-description](https://github.com/github/rest-api-description)
at a pinned commit, and vendored here as a deployment artifact. Regenerate and
review it upstream after updating the pin; do not edit the vendored copy.

The generator keeps only the two operations, inlines parameter references (the
server does not resolve `#/components/parameters/...`) and copies every
transitively referenced schema, response and header. The upstream contract test
guards the result.

### Limitations

- openapi-to-mcp 0.1.7 ignores OpenAPI header parameters. The backend therefore
  does not send `Accept: application/vnd.github+json` or
  `X-GitHub-Api-Version`; GitHub uses its defaults (JSON media type, current API
  version). The GitHub description does not define these headers either.
- A successful `PATCH` returns HTTP 204 with an empty body; the tool reports an
  empty text result, not an error. GitHub failures are reported as
  `Error: <message>` with `isError: true`.
- The image is pinned by tag and digest. Resolve the digest before upgrading:

  ```sh
  docker buildx imagetools inspect evilfreelancer/openapi-to-mcp:0.1.7
  ```
