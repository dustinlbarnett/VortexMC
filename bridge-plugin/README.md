# vortexmc-proxy

Lightweight Velocity 3.3+ companion plugin that gives VortexMC full real-time management over your configured Velocity proxy:

- Real connected player roster (with exact backend server assignment and ping)
- Kick and transfer (`send`) players between backend servers from the dashboard
- Execute real Velocity console commands and receive command output live
- Dynamically register/unregister Velocity backend servers
- Sync Hangar plugins (`install`, `update`, `enable`, `disable`, `uninstall`) straight to `plugins/`
- Read, back up (`velocity.toml.bak`), update, restore, and reload `velocity.toml` safely from the dashboard
- Trigger `velocity reload` or graceful `shutdown` remotely

## Installation

1. If you downloaded `vortexmc-proxy.jar` directly from the VortexMC dashboard, skip to step 2. Otherwise build from this directory with Java 17+ and Maven:
   ```bash
   mvn clean package
   ```
   The compiled plugin JAR will be at `target/vortexmc-proxy.jar`.
2. Copy `vortexmc-proxy.jar` into your Velocity server's `plugins/` folder.
3. Copy `config.properties` into `plugins/vortexmc-proxy/config.properties` (or start Velocity once to generate it, then paste your Bridge URL and Bridge Token from VortexMC -> **Servers** -> **Velocity Proxy**).
4. Start or restart Velocity.
