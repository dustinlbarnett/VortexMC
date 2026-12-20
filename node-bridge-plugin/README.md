# VortexMCNodeBridge

Lightweight Paper / Spigot / Purpur / Folia companion plugin that streams full live console logs, enables remote console command execution, and allows editing allowlisted server config files (`server.properties`, `bukkit.yml`, `spigot.yml`, `purpur.yml`, `config/paper-global.yml`, `config/paper-world-defaults.yml`, etc.) with automatic `.bak` backups inside VortexMC.

## What It Does

- Captures full live server console logs (`INFO`, `WARN`, `ERROR`, player chat, plugin output, and stack traces) via a Log4j2 appender
- Connects **outbound** over WireGuard or LAN to VortexMC (`/node-bridge`) using a unique per-node secret token—no inbound ports needed on the game server
- Executes console commands dispatched from the VortexMC **Console** tab using the server console sender and streams output back live
- Reads, backs up, updates, and restores allowlisted server config files (`server.properties`, `bukkit.yml`, `spigot.yml`, `config/paper-global.yml`, `config/paper-world-defaults.yml`, `purpur.yml`, `pufferfish.yml`, `paper.yml`) via the **Servers -> Config** editor
- Auto-reconnects with exponential backoff if the network or VortexMC restarts

## Installation

1. Build from this directory with Java 17+ and Maven (or use a prebuilt `vortexmc-node-bridge.jar` if provided):
   ```bash
   mvn clean package
   ```
   The compiled plugin JAR will be at `target/vortexmc-node-bridge.jar`.
2. Copy `vortexmc-node-bridge.jar` into your backend server's `plugins/` directory.
3. Place the downloaded `config.yml` at `plugins/VortexMCNodeBridge/config.yml` (or start the server once to generate it, then paste your `bridge-url` and `node-token` from VortexMC -> **Backend Servers** -> **Node Bridge**).
4. Restart the backend server. In VortexMC -> **Console**, select the server from the server selector to view live logs and run commands.
