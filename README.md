# VortexMC

Changed name to CraftMatrix. 

> **Disclaimer:** This app is vibe coded and provided as-is. Review the code and test in a non-production environment before using it on production servers.

Self-hosted control plane for managing **Velocity** proxies and **Paper/Spigot/Purpur/Folia** backend Minecraft servers, with live telemetry, console access, plugin deployment, config editing, and SMTP alerting.

**Repository:** [github.com/dustinlbarnett/VortexMC](https://github.com/dustinlbarnett/VortexMC)

## Features

- **Servers & Companion Plugins** — Connect Velocity via `vortexmc-proxy` (`/bridge`) and Minecraft servers via `vortexmc-server` (`/node-bridge`) over outbound WebSockets with per-instance tokens.
- **Overview & Telemetry** — Live status, player counts, JVM heap usage, update checks (PaperMC Fill v3 / Hangar v1), and historical latency charts stored in SQLite.
- **Players** — Live roster with one-click kick and transfer between registered backend servers.
- **Plugins** — Browse, install, update, toggle, and uninstall PaperMC Hangar plugins for both Velocity and backend servers.
- **Console** — Live log streaming and remote command execution for Velocity and connected backend servers.
- **Config Editors** — Edit `velocity.toml` (guided form + raw TOML) and allowlisted backend configs (`server.properties`, `bukkit.yml`, `spigot.yml`, `paper-*.yml`, `purpur.yml`) with automatic `.bak` backups, restore, and reload.
- **SMTP Email Alerts** — Configurable alerts with cooldowns/batching for server status, bridge status, updates, high latency, plugin changes, console errors, and suspicious player logons.
- **Auth & Backups** — First-run Setup Wizard, `scrypt` admin auth, and encrypted config backup/restore.

## Quick Start (Docker Compose)

Requires Docker with the Compose plugin. Pulls the multi-arch (`amd64`/`arm64`) image from GHCR, including the prebuilt `vortexmc-proxy` and `vortexmc-server` plugins:

```bash
curl -fsSLO https://raw.githubusercontent.com/dustinlbarnett/VortexMC/main/compose.yaml
docker compose up -d
```

```yaml
# compose.yaml
services:
  vortexmc:
    image: ghcr.io/dustinlbarnett/vortexmc:${VORTEXMC_TAG:-latest}
    container_name: vortexmc
    restart: unless-stopped
    ports:
      - "${VORTEXMC_PORT:-3000}:3000"
    environment:
      NODE_ENV: production
      PORT: 3000
    volumes:
      - vortexmc_data:/app/data
      # Optional: bind-mount a host Velocity plugins folder (ensure UID 1000 write access)
      # - /opt/velocity/plugins:/app/data/plugins
    extra_hosts:
      - "host.docker.internal:host-gateway"
    healthcheck:
      test:
        [
          "CMD",
          "node",
          "-e",
          "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))",
        ]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 15s

volumes:
  vortexmc_data:
```

Open `http://localhost:3000` to run the Setup Wizard. Persistent data (`config.json`, SQLite stats/logs DB, and downloaded plugins) is stored in the `vortexmc_data` volume (`/app/data`).

- **Upgrade:** `docker compose pull && docker compose up -d`
- **Custom port/tag:** `VORTEXMC_PORT=8080 VORTEXMC_TAG=latest docker compose up -d`
- **More Docker options:** see [DOCKER.md](./DOCKER.md)

## Pairing Servers

1. **Velocity (`vortexmc-proxy`):** In the dashboard (**Overview** or **Servers → Velocity**), download `vortexmc-proxy.jar` and `config.properties`. Drop the JAR into `plugins/` and the config into `plugins/vortexmc-proxy/config.properties`, then restart Velocity.
2. **Minecraft servers (`vortexmc-server`):** From **Servers → [Server]**, download/build `vortexmc-server.jar` and its `config.yml`. Drop the JAR into `plugins/` and config into `plugins/vortexmc-server/config.yml`, then restart the server.

## Local Development

Requires Node.js 20+ (22 LTS recommended). Java 17+ and Maven 3.9+ are only needed to compile the bridge plugins from source in `bridge-plugin/` or `node-bridge-plugin/`.

```bash
npm install
npm run dev      # Dev server on http://localhost:3000
npm run build    # Build frontend (dist/) and server (server.js)
npm start        # Run production build
npm run lint     # Type-check with tsc --noEmit
```

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP/WebSocket listening port |
| `NODE_ENV` | `development` | `production` serves `dist/` |
| `SESSION_SECRET` | generated | Optional secret for signing session tokens |
| `VORTEXMC_PORT` | `3000` | Host port mapping in `compose.yaml` |
| `VORTEXMC_TAG` | `latest` | Image tag in `compose.yaml` |
