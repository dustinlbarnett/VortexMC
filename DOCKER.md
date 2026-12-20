# VortexMC — Docker Installation & Operations Guide

VortexMC publishes multi-architecture (`linux/amd64` and `linux/arm64`) images built from a multi-stage **Debian `bookworm-slim`** (`node:22-bookworm-slim`) Dockerfile to **GitHub Container Registry (GHCR)** (`ghcr.io/dustinlbarnett/vortexmc`). The container runs as the non-root `node` user (UID/GID `1000`).

---

## Quick Start (Docker Compose — Pull from GHCR)

You do not need to clone the repository or build locally. Download `compose.yaml` and start the container:

```bash
curl -fsSLO https://raw.githubusercontent.com/dustinlbarnett/VortexMC/main/compose.yaml
docker compose up -d
```

Verify the container is running and healthy:

```bash
docker compose ps
docker compose logs -f vortexmc
```

Open the dashboard at `http://<server-ip>:3000` (or `http://localhost:3000` locally).

### Custom Port or Version Tag

To expose the dashboard on a different host port (for example `8080`) or pin a specific release tag:

```bash
VORTEXMC_PORT=8080 VORTEXMC_TAG=latest docker compose up -d
```

> **Note for Repository Maintainers:** After the first GitHub Actions `Publish Docker Image to GHCR` run completes, check your repository's **Packages** page on GitHub and set the `vortexmc` package visibility to **Public** if you want hosts to run `docker compose pull` without authenticating via `docker login ghcr.io`.

---

## Running Without Compose (`docker run`)

Create a named volume for downloaded Hangar plugins and run the GHCR image directly:

```bash
docker volume create vortexmc_data

docker run -d \
  --name vortexmc \
  --restart unless-stopped \
  -p 3000:3000 \
  --add-host=host.docker.internal:host-gateway \
  -v vortexmc_data:/app/data \
  ghcr.io/dustinlbarnett/vortexmc:latest
```

---

## Building Locally from Source (Optional)

If you want to build your own local image from a cloned repository instead of pulling from GHCR:

```bash
git clone https://github.com/dustinlbarnett/VortexMC.git
cd VortexMC
docker build -t vortexmc:local .
```

Then run `vortexmc:local` using the `docker run` command above (substituting `vortexmc:local` for the image name).

---

## Persistent Storage (`/app/data`)

VortexMC stores configuration, credentials, and installed Hangar plugin JARs inside `/app/data`:

- `/app/data/config.json` — Admin credentials, Velocity server endpoint, registered backend servers, and bridge secret token
- `/app/data/plugins/` — Active `.jar` and disabled `.jar.disabled` plugin files
- `/app/data/plugins-manifest.json` — Installed plugin metadata, SHA-256 hashes, and update state

Using the named Docker volume `vortexmc_data` keeps your configuration and installed plugins intact across image updates and container replacements.

### Sharing a Host Velocity `plugins/` Directory (Optional)

If your Velocity server runs directly on the host and you want VortexMC to write downloaded Hangar JARs straight into its `plugins/` folder (in addition to pushing over `vortexmc-proxy`), bind-mount that directory into `/app/data/plugins` and ensure UID `1000` (`node` inside the container) has write access:

```bash
sudo chown -R 1000:1000 /opt/velocity/plugins
```

Then uncomment the host bind mount in `compose.yaml` (or pass `-v /opt/velocity/plugins:/app/data/plugins` to `docker run`).

---

## Pairing Your Velocity Server

1. Complete the **Setup Wizard** on first launch (`http://<server-ip>:3000`) to set your admin credentials and Velocity server endpoint (`host.docker.internal` if Velocity runs on the same Docker host, or your Velocity host IP/domain).
2. Open **Overview** or **Servers → Velocity Proxy** in the dashboard to download the pre-built **`vortexmc-proxy.jar`** and your pre-filled **`config.properties`** (containing the `/bridge` WebSocket URL and `vm_br_...` secret token).
3. Install `vortexmc-proxy.jar` into Velocity's `plugins/` folder and place `config.properties` at `plugins/vortexmc-proxy/config.properties`, then restart Velocity.

*(Note: Optional TCP health checks pause automatically when no dashboard browser is open and enforce a minimum 5-second interval. Once `vortexmc-proxy` connects outbound to `/bridge`, your Velocity server stays online and fully manageable even if its public game port is firewalled from the container.)*

---

## Upgrading & Maintenance

### Upgrade to the Latest Image (Zero Data Loss)

Pull the newest multi-arch image from GHCR and recreate the container while keeping the `vortexmc_data` volume intact:

```bash
docker compose pull
docker compose up -d
```

### Stop or Remove

```bash
# Stop container while keeping plugins volume intact
docker compose down

# Stop container AND permanently delete downloaded plugins/manifest
docker compose down -v
```
