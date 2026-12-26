# OpenCode Worker

Docker Compose deployment for an OpenCode worker environment.

## Services

- `opencode` — OpenCode runtime (`ghcr.io/disafronov/opencode-runtime`)
- `reconciler` — keeps the system session and poller automations alive
  (`ghcr.io/disafronov/opencode-reconciler`; sources and tests live in
  [disafronov/opencode-reconciler](https://github.com/disafronov/opencode-reconciler))
- `code-server` — browser-based editor (`ghcr.io/coder/code-server`)
- `kleidophoros` — credential-injecting proxy for Git and MCP (`ghcr.io/disafronov/kleidophoros`)
- `github-invitations-reconciler` — experimental, opt-in GitHub repository-invitation
  reconciler (`ghcr.io/disafronov/github-invitations-reconciler`; sources
  in [disafronov/github-invitations-reconciler](https://github.com/disafronov/github-invitations-reconciler),
  see [GitHub invitations reconciler](#github-invitations-reconciler))

## Setup

Use Docker Compose 2.24.0 or later. All dotenv files are optional.

1. Supply BOT_LOGIN, BOT_EMAIL and MAINTAINER_LOGIN through the deployment
   environment or project `.env`. Replace the example identity values with your own bot and maintainer accounts. Ports and bind addresses have defaults.
   The default stack needs no invitation token or invitation settings.

2. Keep the pre-2.1.1 service password layout. Set matching `OPENCODE_PASSWORD`
   values in `.opencode.env` and `.reconciler.env`, and a distinct `PASSWORD`
   in `.code-server.env` (mode 0600). Compose accepts missing service files,
   but authenticated operation still requires credentials. If you moved
   passwords to the project environment for 2.1.1, restore the service
   settings before upgrading, mapping `CODE_SERVER_PASSWORD` to `PASSWORD`.
   The supplied examples contain public demonstration passwords. Replace them before deployment; never expose endpoints using these values. Check authentication before exposing endpoints.

3. Create local config files from examples:

   ```sh
   cp config/git-auth.conf.example config/git-auth.conf
   cp config/mcp-auth.json.example config/mcp-auth.json
   chmod 600 config/git-auth.conf config/mcp-auth.json
   ```

   The Git example enables anonymous github.com access for public repositories. Replace the anonymous entry with authenticated credentials if needed. Fill in credentials as needed. Empty or whitespace-only secret files are treated by Kleidophoros as "not configured".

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
`github-invitations-reconciler` publishes no port.

## Volumes

- `workspace` — shared workspace mounted at `/srv`
- `opencode-home` — OpenCode home (`/home/node`), including the dedicated automation location `/home/node/opencode-automations`
- `code-server-home` — code-server home (`/home/coder`)
- `git-config` — generated Git config shared from Kleidophoros

## Networks

Each service joins only what it needs:

| Service | `kleidophoros` | `reconciliation` (internal) | `github-invitations` |
|---|---|---|---|
| `opencode` | yes | yes | no |
| `code-server` | yes | no | no |
| `kleidophoros` | yes | no | no |
| `reconciler` | no | yes | no |
| `github-invitations-reconciler` | no | no | yes |

- `kleidophoros` is the client network: OpenCode and code-server reach
  Kleidophoros for both Git and MCP. Kleidophoros joins no other network.
- `reconciliation` is `internal: true` and holds only OpenCode and the
  reconciler. The reconciler reaches `http://opencode:4096` and has no
  internet, Kleidophoros, code-server or invitation reconciler access. It gets
  no `host.docker.internal` mapping.
- `github-invitations` holds only the standalone invitation reconciler. No
  agent, Kleidophoros or reconciler is a member, so there is no shared Docker
  bridge or service-name resolution between them. It is not internal on
  purpose: the service needs HTTPS access to `api.github.com`. Compose does
  not restrict outbound destinations; an egress allowlist would require
  additional firewall or proxy rules. It publishes no ports and mounts no
  agent volume.

Docker networks are mutual: every member can reach every other member of the
same network. The invitation reconciler is alone on its network, so it shares
no bridge with the agents. The isolation is between the invitation reconciler
and everything else, and around the reconciler.

The host, the Docker daemon and anyone with admin access on it are trusted and
outside this isolation model.

## Verification

The automation sources, payloads and their regression tests live in
[disafronov/opencode-reconciler](https://github.com/disafronov/opencode-reconciler);
this repository verifies the deployment.

Pull requests run static validation of the supplied configuration examples and both Compose profiles, including declared service, network, port and secret boundaries. No containers are started.

`test/topology.sh` follows the active Compose profiles. The manually dispatched Topology workflow runs it first without
an invitation secret and again with the experimental profile enabled. It checks the boundaries on real containers: exact network
membership, DNS reachability in both directions between the invitation
reconciler and every other service, published ports, reconciler egress,
invitation token isolation and readability, agent-volume isolation, Git
through Kleidophoros and the official GitHub MCP route. It needs a running
stack and Docker on the host:

```sh
docker compose up -d
sh test/topology.sh
```

The `Topology` GitHub Actions workflow runs it on a runner with Docker, with
mock credentials: a dummy invitation token, and no GitHub mutation is issued.
Real GitHub API behavior (egress with a real PAT, actually accepting an
invitation) is a manual smoke test on a deployed host, not a CI check.

## GitHub invitations reconciler

This experiment is disabled by default. After preparing the secret and reviewing
trusted logins, set `COMPOSE_PROFILES=github-invitations` in the project `.env`
or run `docker compose --profile github-invitations up -d` once. To disable an
existing instance, run `docker compose --profile github-invitations stop github-invitations-reconciler`
and remove the profile from `COMPOSE_PROFILES`. A running container can outlive
a change in profile selection. Remove only that stopped container with
`docker compose --profile github-invitations rm -f github-invitations-reconciler`.

`github-invitations-reconciler` is a standalone service
(`ghcr.io/disafronov/github-invitations-reconciler`) that accepts trusted
GitHub repository invitations for the bot account. It is independent of
OpenCode and MCP: it uses the GitHub API, joins no agent network,
mounts no agent volume and publishes no port. Sources, tests and the full
behavior live in
[disafronov/github-invitations-reconciler](https://github.com/disafronov/github-invitations-reconciler).

### Configuration

The image supports exactly four variables:

| Variable | Source | Meaning |
|---|---|---|
| `GITHUB_INVITE_TOKEN` | Docker secret `github-invitations-token` | GitHub token of the bot account. Never a Compose value. |
| `GITHUB_INVITE_LOGIN` | `BOT_LOGIN` | Expected login of that token; verified against `GET /user`. |
| `GITHUB_INVITE_ALLOWED_LOGINS` | `MAINTAINER_LOGIN` unless explicitly overridden in the Compose environment | Comma-separated trusted inviters and repository owners. Empty trusts nobody. |
| `GITHUB_INVITE_INTERVAL` | `.github-invitations-reconciler.env` | Seconds between passes, default `60`. |

The container wrapper copies the secret into `GITHUB_INVITE_TOKEN`; the token
never appears in the Compose file, `docker inspect` or the workspace. A
file-backed Compose secret keeps the host ownership: `chown` it to the
container `node` user (UID 1000) and keep it `0600`.

```sh
cp config/github-invitations-token.example config/github-invitations-token
chmod 600 config/github-invitations-token
sudo chown 1000:1000 config/github-invitations-token
# put the PAT into config/github-invitations-token without echoing it
```

An existing classic GitHub PAT with the `repo` scope covers the invitation
endpoints; no new PAT is required. Add `workflow` only if the same token is
also used for repository automation.

### Migration from `github-extra` (opt-in only)

The poller invitation phase and the `github-extra` MCP backend are replaced by
this service. The token can stay the same, and the policy that was hardcoded in
the poller (trusted inviters and owners) becomes configuration.

1. Copy the existing token without printing it, then hand it to the container
   user:

   ```sh
   install -m 600 config/github-extra-token config/github-invitations-token
   sudo chown 1000:1000 config/github-invitations-token
   test -s config/github-invitations-token && echo ok
   ```

   If the token is rotated, write the new value directly into the new file;
   never `cat` it into the terminal or a Compose variable.

2. Verify that `BOT_LOGIN` matches the PAT account. Remove the old
   `GITHUB_INVITE_LOGIN` and `DISPATCH_GITHUB_INVITATIONS` settings.
   By default the service trusts the maintainer as inviter or repository
   owner. Set `GITHUB_INVITE_ALLOWED_LOGINS` in the Compose environment
   for a different list. An explicitly empty value disables acceptance.

3. Keep the official GitHub MCP route and its `notifications` toolset. The poller detects these tools directly; the old
   `DISPATCH_GITHUB_NOTIFICATIONS` flag is no longer used. The default MCP
   server name is `github` (`POLLER_GITHUB_MCP_SERVER` in `.reconciler.env`).

4. Roll out in this order, never running two invitation processors at once:

   1. From the updated checkout, upgrade the existing services without
      starting the standalone invitation reconciler:
      `docker compose up -d --remove-orphans opencode reconciler code-server kleidophoros`.
      This removes the old `github-extra` backend. Stopping the external
      reconciler alone would not stop native OpenCode automations.
   2. Check `docker compose logs reconciler` and verify the `poller-github`
      automation in OpenCode has been replaced by the current payload (no
      invitation phase). Its persisted state is migrated in place
      ([disafronov/opencode-reconciler#22](https://github.com/disafronov/opencode-reconciler/issues/22)).
      Then enable `COMPOSE_PROFILES=github-invitations` and run `docker compose up -d`.
      Remove the old backend network if it lingers:
      `docker network rm <project>_github-extra`.
   3. Check `docker compose logs github-invitations-reconciler` for
      `starting: login=... interval=... trusted=...` and a successful pass.
   4. Then delete `config/github-extra-token` and any client MCP entry that
      pointed at `github-extra`.

5. Do not run the old poller invitation phase and the new service at the same
   time: both list and `PATCH` the same invitations, so the loser sees
   `404`/`gone` and the two backoff states diverge. Do not
   `docker compose down -v` during the switch: the OpenCode state holds the
   queued tasks that the reconciler migration must preserve.
