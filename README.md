# OpenCode Worker

Docker Compose deployment for an OpenCode worker environment.

## Services

- `opencode` — OpenCode runtime (`ghcr.io/disafronov/opencode-runtime:2.1.1`)
- `dispatch-reconciler` — keeps the dispatcher session and poller automations alive (see `dispatch/README.md`)
- `code-server` — browser-based editor (`codercom/code-server:4.149.1`)
- `kleidophoros` — credential-injecting proxy for Git and MCP (`ghcr.io/disafronov/kleidophoros:2.0.2`)

## Setup

1. Create local environment files from examples:

   ```sh
   cp .env.example .env
   cp .opencode.env.example .opencode.env
   cp .code-server.env.example .code-server.env
   ```

2. Set required passwords:

   - `.opencode.env`: set a non-empty `OPENCODE_PASSWORD`
   - `.code-server.env`: set a non-empty `PASSWORD` (different from `OPENCODE_PASSWORD`)

3. Create local config files from examples:

   ```sh
   cp config/git-auth.conf.example config/git-auth.conf
   cp config/mcp-auth.json.example config/mcp-auth.json
   chmod 600 config/git-auth.conf config/mcp-auth.json
   ```

   Fill in credentials as needed. Empty or whitespace-only secret files are treated by Kleidophoros as "not configured".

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

## Volumes

- `workspace` — shared workspace mounted at `/srv`
- `opencode-home` — OpenCode home (`/home/node`)
- `code-server-home` — code-server home (`/home/coder`)
- `git-config` — generated Git config shared from Kleidophoros
