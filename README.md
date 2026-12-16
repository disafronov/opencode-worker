# OpenCode Worker

Docker Compose deployment for an OpenCode worker environment.

## Services

- `opencode` — OpenCode runtime (`ghcr.io/disafronov/opencode-runtime:2.1.1`)
- `reconciler` — keeps the system session and poller automations alive
  (`ghcr.io/disafronov/opencode-reconciler`; sources and tests live in
  [disafronov/opencode-reconciler](https://github.com/disafronov/opencode-reconciler))
- `code-server` — browser-based editor (`codercom/code-server:4.149.1`)
- `kleidophoros` — credential-injecting proxy for Git and MCP (`ghcr.io/disafronov/kleidophoros:2.0.2`)
- `github-invitations-reconciler` — standalone GitHub repository-invitation
  reconciler (`ghcr.io/disafronov/github-invitations-reconciler:1.0.0`; sources
  in [disafronov/github-invitations-reconciler](https://github.com/disafronov/github-invitations-reconciler),
  see [GitHub invitations reconciler](#github-invitations-reconciler))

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
   cp config/github-invitations-token.example config/github-invitations-token
   sudo chown 1000:1000 config/github-invitations-token
   chmod 600 config/git-auth.conf config/mcp-auth.json config/github-invitations-token
   ```

   Fill in credentials as needed. Empty or whitespace-only secret files are treated by Kleidophoros as "not configured".

   `config/github-invitations-token` holds the bot's GitHub token for the
   standalone invitation reconciler; it must belong to the account named by
   `GITHUB_INVITE_LOGIN` in `.env`. The trusted inviters and repository owners
   are in `GITHUB_INVITE_ALLOWED_LOGINS` (empty trusts nobody).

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
- `opencode-home` — OpenCode home (`/home/node`)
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
  agent, Kleidophoros or reconciler is a member: neither side can resolve or
  reach the other, by name or by IP. It is not internal on purpose: the
  service needs HTTPS egress to `api.github.com`. It publishes no ports and
  mounts no agent volume.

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

`test/topology.sh` checks the boundaries on real containers: exact network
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

`github-invitations-reconciler` is a standalone service
(`ghcr.io/disafronov/github-invitations-reconciler:1.0.0`) that accepts trusted
GitHub repository invitations for the bot account. It is independent of
OpenCode and MCP: its only egress is the GitHub API, it joins no agent network,
mounts no agent volume and publishes no port. Sources, tests and the full
behavior live in
[disafronov/github-invitations-reconciler](https://github.com/disafronov/github-invitations-reconciler).

### Configuration

The image supports exactly four variables:

| Variable | Source | Meaning |
|---|---|---|
| `GITHUB_INVITE_TOKEN` | Docker secret `github-invitations-token` | GitHub token of the bot account. Never a Compose value. |
| `GITHUB_INVITE_LOGIN` | `.env` | Expected login of that token; verified against `GET /user`. |
| `GITHUB_INVITE_ALLOWED_LOGINS` | `.env` | Comma-separated trusted inviters and repository owners. Empty trusts nobody. |
| `GITHUB_INVITE_INTERVAL` | `.env` | Seconds between passes, default `60`. |

The container wrapper copies the secret into `GITHUB_INVITE_TOKEN`; the token
never appears in the Compose file, `docker inspect` or the workspace. A
file-backed Compose secret keeps the host ownership: `chown` it to the
container `node` user (UID 1000) and keep it `0600`.

```sh
cp config/github-invitations-token.example config/github-invitations-token
sudo chown 1000:1000 config/github-invitations-token
chmod 600 config/github-invitations-token
# put the PAT into config/github-invitations-token without echoing it
```

A classic GitHub PAT with the `repo` scope covers the invitation endpoints.
Add `workflow` only if the same token is also used for repository automation.

### Migration from `github-extra`

The poller invitation phase and the `github-extra` MCP backend are replaced by
this service. The token can stay the same, and the policy that was hardcoded in
the poller (`inviters`/`owners`: `disafronov`) becomes configuration.

1. Copy the existing token without printing it, then hand it to the container
   user:

   ```sh
   install -m 600 config/github-extra-token config/github-invitations-token
   sudo chown 1000:1000 config/github-invitations-token
   test -s config/github-invitations-token && echo ok
   ```

   If the token is rotated, write the new value directly into the new file;
   never `cat` it into the terminal or a Compose variable.

2. Set the policy in `.env`:

   ```
   GITHUB_INVITE_LOGIN=disafronov-bot
   GITHUB_INVITE_ALLOWED_LOGINS=disafronov
   GITHUB_INVITE_INTERVAL=60
   ```

   `GITHUB_INVITE_LOGIN` must be the token's account. List every trusted
   inviter or repository owner in the allowlist; it replaces the old
   hardcoded policy. The old `DISPATCH_GITHUB_INVITATIONS` flag is gone; do
   not re-add it.

3. Keep `DISPATCH_GITHUB_NOTIFICATIONS` unchanged. It controls the official
   GitHub MCP notification tools, not invitations.

4. Roll out in this order, never running two invitation processors at once:

   1. If the deployed reconciler still contains the invitation phase, stop it
      first: `docker compose stop reconciler`. The OpenCode state and its
      queued tasks stay on their volumes; do not reset them.
   2. Deploy this stack: `docker compose up -d --remove-orphans`. It removes
      the old `github-extra` container and starts the standalone service, and
      the upgraded reconciler migrates its persisted state in place
      ([disafronov/opencode-reconciler#22](https://github.com/disafronov/opencode-reconciler/issues/22)).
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
