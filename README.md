# VortexMC

> [!WARNING]
> **Disclaimer:** This application is **vibe coded** and provided as-is. Please review the code, security posture, and deployment settings carefully—and test in a non-production environment—before running it against production Minecraft/Velocity infrastructure.

Authenticated control plane and real-time monitoring dashboard for **your own Velocity Minecraft server**, powered by the **Velocity Management Bridge** companion plugin and **PaperMC Hangar** integration.

**Repository:** [github.com/dustinlbarnett/VortexMC](https://github.com/dustinlbarnett/VortexMC)

VortexMC is built strictly for **direct management and monitoring of a Velocity server under your control**. On first launch, a guided Setup Wizard secures the panel with administrator credentials and connects your Velocity instance. Pairing the bundled `VortexMCBridge` plugin unlocks live player moderation, dynamic backend server registration, remote console command execution, live plugin deployment from [hangar.papermc.io](https://hangar.papermc.io/), and encrypted configuration backup/restore.

---

## Features

- **First-Run Setup Wizard & Admin Authentication** — Creates your administrator account (`scrypt` password hashing + signed session tokens) and configures your managed Velocity server endpoint on initial startup.
- **Velocity Management Bridge (`VortexMCBridge`)** — Outbound WebSocket connection (`/bridge`) authenticated with a per-instance secret token (`vm_br_...`) so Velocity can connect securely even behind NAT or firewalls. Supports one-click download of the prebuilt plugin `.jar`, source bridge kit `.zip`, pre-filled `config.properties`, and instant token rotation.
- **Live Server Telemetry (`Overview`)** — Real-time WebSocket updates (`/ws`) showing Velocity online status, player counts, JVM heap usage, plugin/build update status via **PaperMC Fill v3** and **Hangar v1**, and measured P50/P95/P99 latency charts.
- **Connected Player Control (`Players`)** — Live player roster supplied exclusively by the paired Management Bridge, with one-click **Kick** (with custom reason) and **Transfer** between registered backend servers.
- **Dynamic Backend Server Management (`Backend Servers`)** — Register and unregister backend Paper/Folia/Minecraft servers directly on the live Velocity proxy via the bridge while tracking live health and latency checks.
- **PaperMC Hangar Plugin Manager (`Hangar Plugins`)** — Browse, filter, and install Velocity-compatible plugins from Hangar with SHA-256 checksum verification, push plugin JARs directly to your managed Velocity server over the bridge, toggle enable/disable, and trigger remote `velocity reload` or graceful shutdowns.
- **Velocity Server Console (`Console`)** — Live-streaming Velocity log viewer and interactive console supporting direct Velocity command execution over the bridge alongside local diagnostic utilities.
- **Velocity Config Editor (`Velocity Config`)** — Edit your server's live `velocity.toml` via synchronized **Guided Form** and **Raw TOML** views with syntax validation, comment preservation, automatic `velocity.toml.bak` backups, one-click backup restore, and instant `velocity reload` execution over the bridge.
- **Encrypted Configuration Backup & Restore (`Server & Bridge`)** — Export and restore portable configuration backups containing your server endpoint, backend nodes, and protected bridge/admin settings.

---

## Quick Start

### Option 1: Docker Compose (Recommended — Pre-Built GHCR Image)

Requires Docker Engine with the Compose plugin. Pulls the multi-arch (`linux/amd64` and `linux/arm64`) image directly from **GitHub Container Registry** (`ghcr.io`), including the pre-compiled `vortexmc-bridge.jar` plugin:

```bash
curl -fsSLO https://raw.githubusercontent.com/dustinlbarnett/VortexMC/main/compose.yaml
docker compose up -d
```

Open `http://localhost:3000` in your browser to complete the Setup Wizard. Configuration, credentials, and downloaded Hangar plugins persist in the `vortexmc_data` Docker volume (`/app/data`).

Example `compose.yaml` (included in the repository):

```yaml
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
      # Optional: mount a host Velocity plugins directory directly (ensure UID 1000 write access)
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

To upgrade later, run `docker compose pull && docker compose up -d`. See **[DOCKER.md](./DOCKER.md)** for version pinning, custom ports, host Velocity `plugins/` bind mounts, `host.docker.internal` networking, and building locally from source.

---

### Option 2: Local Node.js Setup

Requires **Node.js 20+** (Node.js 22 LTS recommended). To compile the companion `VortexMCBridge` Java plugin locally from source, **Java 17+** and **Maven 3.9+** are required in `bridge-plugin/` (Docker builds compile it automatically).

#### Development Mode

```bash
npm install
npm run dev
```

Starts the Express API/WebSocket server with Vite middleware on `http://localhost:3000`.

#### Production Build

```bash
npm install
npm run build
npm start
```

Compiles the React frontend into `dist/`, bundles the server into `server.js`, and starts the production Node server on port `3000`.

---

## Pairing Your Velocity Server

1. Complete the **Setup Wizard** on first launch to create your admin login and configure your Velocity server's name, host/IP, port (default `25577`), and health check interval.
2. From the **Overview** pairing banner or **Server & Bridge** settings tab:
   - Download **`vortexmc-bridge.jar`** (available immediately in Docker/production builds) or the **Bridge Plugin Kit (`.zip`)** containing source + pre-filled config.
   - Download **`config.properties`** (pre-configured with your `bridgeUrl` and secret `bridgeToken`).
3. Drop `vortexmc-bridge.jar` into your Velocity server's `plugins/` folder, place `config.properties` in `plugins/vortexmc-bridge/config.properties`, and restart Velocity.
4. Once `VortexMCBridge` connects outbound to `/bridge`, **Overview** switches to active management mode and unlocks live players, backend registration, console execution, and Hangar plugin deployment.

> **Health Check Protection:** Optional TCP SLP health checks pause automatically when no authenticated dashboard clients are connected and enforce a minimum **5-second** server interval (and **10-second** cooldown per backend server). Even if your Velocity server's game port is firewalled from the dashboard, server status stays online whenever the outbound Management Bridge is connected.

---

## Console & Diagnostics

In the **Console** tab:

- **When the Management Bridge is connected:** Commands you enter are executed directly on your live Velocity server console (`glist`, `velocity plugins`, `velocity reload`, `alert`, etc.) and streamed back in real time.
- **Local dashboard commands (always available):**

| Command | Description |
| --- | --- |
| `help` | List supported local commands and bridge status |
| `glist` | Show connected players from the Management Bridge (requires bridge) |
| `ping [node]` | Run an immediate health check against your Velocity server or backend server(s) |
| `velocity info` | Display Velocity version, status, uptime, protocol, and measured RTT |
| `velocity plugins` | List installed Hangar plugins and enabled/disabled state |
| `clear` | Clear console log buffer |

---

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP and WebSocket server listening port |
| `NODE_ENV` | `development` | Set to `production` to serve static `dist/` assets instead of Vite middleware |
| `VELOCITY_DATA_DIR` | `./data` | Persistent storage directory for `config.json`, Hangar JARs, and plugin manifests |

Refer to `.env.example` for optional environment variable scaffolding.

---

## Available Scripts

| Script | Command | Purpose |
| --- | --- | --- |
| `npm run dev` | `tsx server.ts` | Start full-stack dev server on port 3000 |
| `npm run build` | `vite build && esbuild server.ts ...` | Build production frontend (`dist/`) and server (`server.js`) |
| `npm start` | `NODE_ENV=production node server.js` | Run compiled production server |
| `npm run lint` | `tsc --noEmit` | Run TypeScript type checks |
| `npm run clean` | `rm -rf dist server.js` | Remove build artifacts |

---

## Security & Safeguards

- **Authenticated Control Plane** — All management, telemetry, plugin, and bridge token endpoints require a valid admin session (`scrypt` salted password hashing + HMAC-signed tokens + login rate limiting).
- **Authenticated Velocity Bridge** — Outbound WebSocket connections from `VortexMCBridge` are verified with constant-time SHA-256 comparison against a 256-bit random `vm_br_...` secret token that can be rotated at any time.
- **Protected Backups** — Exported configuration backups encrypt sensitive credentials cleanly while excluding raw unencrypted secrets unless authenticated.
- **Confined Plugin Storage & Integrity** — Hangar plugin downloads are restricted to official `hangar.papermc.io` / `hangarcdn.papermc.io` HTTPS endpoints, capped at 50 MB, verified against SHA-256 checksums, and confined inside `data/plugins/`.
- **Target Validation** — Health checks validate hosts before opening sockets and block cloud metadata / link-local IP ranges (`169.254.0.0/16`, `fe80::/10`, `0.0.0.0`, `::`).
- **Non-Root Container** — The production Docker image runs under the unprivileged `node` user (`UID 1000`).

---

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS v4, Lucide Icons
- **Backend:** Node.js, Express 4, `ws` WebSockets (`/ws` dashboard + `/bridge` Velocity plugin), Minecraft Java TCP health prober
- **Companion Plugin:** Java 17 / Velocity API 3.3+ (`bridge-plugin/`)
- **Integrations:** PaperMC Hangar API v1, PaperMC Fill API v3
