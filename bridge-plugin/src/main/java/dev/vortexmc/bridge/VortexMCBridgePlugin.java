package dev.vortexmc.bridge;

import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.inject.Inject;
import com.velocitypowered.api.command.CommandSource;
import com.velocitypowered.api.event.Subscribe;
import com.velocitypowered.api.event.connection.DisconnectEvent;
import com.velocitypowered.api.event.connection.PostLoginEvent;
import com.velocitypowered.api.event.player.ServerPostConnectEvent;
import com.velocitypowered.api.event.proxy.ProxyInitializeEvent;
import com.velocitypowered.api.event.proxy.ProxyShutdownEvent;
import com.velocitypowered.api.permission.Tristate;
import com.velocitypowered.api.plugin.Plugin;
import com.velocitypowered.api.plugin.PluginContainer;
import com.velocitypowered.api.plugin.PluginDescription;
import com.velocitypowered.api.plugin.annotation.DataDirectory;
import com.velocitypowered.api.proxy.Player;
import com.velocitypowered.api.proxy.ProxyServer;
import com.velocitypowered.api.proxy.server.RegisteredServer;
import com.velocitypowered.api.proxy.server.ServerInfo;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.serializer.plain.PlainTextComponentSerializer;
import org.slf4j.Logger;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.Properties;
import java.util.UUID;
import java.util.stream.Stream;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

@Plugin(
    id = "vortexmc-proxy",
    name = "vortexmc-proxy",
    version = "1.3.1",
    description = "Authenticated proxy companion plugin for VortexMC",
    authors = {"VortexMC"}
)
public class VortexMCBridgePlugin {

    private static final Gson GSON = new Gson();
    private static final PlainTextComponentSerializer PLAIN_TEXT = PlainTextComponentSerializer.plainText();

    private static final int MAX_TOML_BYTES = 512 * 1024;
    private static final int MAX_FILE_EDIT_BYTES = 1024 * 1024;
    private static final int MAX_FILE_TRANSFER_BYTES = 8 * 1024 * 1024;
    private static final int MAX_FILE_LIST_ENTRIES = 500;
    private static final int MAX_DELETE_ENTRIES = 1000;
    private static final String PROTECTED_DATA_DIR = "plugins/vortexmc-proxy";
    private static final String PROTECTED_CONFIG_PATH = "plugins/vortexmc-proxy/config.properties";

    private final ProxyServer proxy;
    private final Logger logger;
    private final Path dataDirectory;
    private final Path pluginsDirectory;
    private final Path serverRoot;
    private final Path velocityTomlPath;
    private final Path velocityBackupPath;

    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "vortexmc-proxy");
        t.setDaemon(true);
        return t;
    });
    private final HttpClient httpClient = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(10))
        .build();

    private final AtomicBoolean shuttingDown = new AtomicBoolean(false);
    private final AtomicBoolean authenticated = new AtomicBoolean(false);
    private final AtomicBoolean reconnectScheduled = new AtomicBoolean(false);
    private volatile WebSocket socket;
    private volatile String bridgeUrl = "";
    private volatile String bridgeToken = "";
    private volatile long startedAtMs = System.currentTimeMillis();
    private int reconnectDelaySec = 3;

    @Inject
    public VortexMCBridgePlugin(ProxyServer proxy, Logger logger, @DataDirectory Path dataDirectory) {
        this.proxy = proxy;
        this.logger = logger;
        this.dataDirectory = dataDirectory;
        this.pluginsDirectory = (dataDirectory.getParent() != null ? dataDirectory.getParent() : Path.of("plugins"))
            .toAbsolutePath()
            .normalize();
        this.serverRoot = (this.pluginsDirectory.getParent() != null ? this.pluginsDirectory.getParent() : Path.of("."))
            .toAbsolutePath()
            .normalize();
        this.velocityTomlPath = this.serverRoot.resolve("velocity.toml").normalize();
        this.velocityBackupPath = this.serverRoot.resolve("velocity.toml.bak").normalize();
        if (!this.velocityTomlPath.startsWith(this.serverRoot) || !this.velocityBackupPath.startsWith(this.serverRoot)) {
            throw new SecurityException("Resolved velocity.toml paths escape server root");
        }
    }

    @Subscribe
    public void onProxyInitialize(ProxyInitializeEvent event) {
        this.startedAtMs = System.currentTimeMillis();
        loadOrCreateConfig();
        if (bridgeUrl.isBlank() || bridgeToken.isBlank()) {
            logger.warn("vortexmc-proxy is unconfigured. Set bridge-url and bridge-token in {}",
                dataDirectory.resolve("config.properties"));
            return;
        }
        scheduler.schedule(this::connect, 500, TimeUnit.MILLISECONDS);
        scheduler.scheduleAtFixedRate(this::sendSnapshotSafe, 10, 10, TimeUnit.SECONDS);
    }

    @Subscribe
    public void onProxyShutdown(ProxyShutdownEvent event) {
        shuttingDown.set(true);
        authenticated.set(false);
        WebSocket current = this.socket;
        if (current != null) {
            try {
                current.sendClose(WebSocket.NORMAL_CLOSURE, "Proxy shutting down");
            } catch (Exception ignored) {
            }
        }
        scheduler.shutdownNow();
    }

    @Subscribe
    public void onPostLogin(PostLoginEvent event) {
        sendLog("INFO", "Velocity", "Player joined: " + event.getPlayer().getUsername() + " (" + event.getPlayer().getUniqueId() + ")");
        scheduler.schedule(this::sendPlayersUpdateSafe, 250, TimeUnit.MILLISECONDS);
    }

    @Subscribe
    public void onServerPostConnect(ServerPostConnectEvent event) {
        scheduler.execute(this::sendPlayersUpdateSafe);
    }

    @Subscribe
    public void onDisconnect(DisconnectEvent event) {
        sendLog("INFO", "Velocity", "Player disconnected: " + event.getPlayer().getUsername());
        scheduler.schedule(this::sendPlayersUpdateSafe, 150, TimeUnit.MILLISECONDS);
    }

    private void loadOrCreateConfig() {
        try {
            Files.createDirectories(dataDirectory);
            Path configPath = dataDirectory.resolve("config.properties");
            Properties props = new Properties();
            if (Files.exists(configPath)) {
                try (InputStream in = Files.newInputStream(configPath)) {
                    props.load(in);
                }
            } else {
                props.setProperty("bridge-url", "ws://127.0.0.1:3000/bridge");
                props.setProperty("bridge-token", "");
                try (OutputStream out = Files.newOutputStream(configPath)) {
                    props.store(out, "vortexmc-proxy configuration - paste Bridge URL and Token from VortexMC");
                }
            }
            this.bridgeUrl = props.getProperty("bridge-url", "").trim();
            this.bridgeToken = props.getProperty("bridge-token", "").trim();
        } catch (IOException ex) {
            logger.error("Failed to read bridge configuration", ex);
        }
    }

    private synchronized void connect() {
        reconnectScheduled.set(false);
        if (shuttingDown.get() || bridgeUrl.isBlank() || bridgeToken.isBlank()) {
            return;
        }
        try {
            URI uri = URI.create(bridgeUrl);
            httpClient.newWebSocketBuilder()
                .connectTimeout(Duration.ofSeconds(10))
                .buildAsync(uri, new BridgeListener())
                .whenComplete((ws, err) -> {
                    if (err != null) {
                        logger.warn("Unable to connect to VortexMC bridge ({}): {}", bridgeUrl, err.getMessage());
                        scheduleReconnect();
                        return;
                    }
                    this.socket = ws;
                    JsonObject auth = new JsonObject();
                    auth.addProperty("type", "bridge:auth");
                    auth.addProperty("pluginId", "vortexmc-proxy");
                    auth.addProperty("token", bridgeToken);
                    auth.addProperty("pluginVersion", getOwnPluginVersion());
                    sendJson(auth);
                });
        } catch (Exception ex) {
            logger.warn("Invalid VortexMC bridge URL {}: {}", bridgeUrl, ex.getMessage());
            scheduleReconnect();
        }
    }

    private synchronized void scheduleReconnect() {
        authenticated.set(false);
        this.socket = null;
        if (shuttingDown.get() || !reconnectScheduled.compareAndSet(false, true)) {
            return;
        }
        int delay = reconnectDelaySec;
        reconnectDelaySec = Math.min(20, reconnectDelaySec * 2);
        scheduler.schedule(this::connect, delay, TimeUnit.SECONDS);
    }

    private void sendJson(JsonObject obj) {
        WebSocket ws = this.socket;
        if (ws != null) {
            try {
                ws.sendText(GSON.toJson(obj), true);
            } catch (Exception ignored) {
            }
        }
    }

    private void sendLog(String level, String source, String message) {
        if (!authenticated.get()) return;
        JsonObject payload = new JsonObject();
        payload.addProperty("level", level);
        payload.addProperty("source", source);
        payload.addProperty("message", message);
        payload.addProperty("timestamp", System.currentTimeMillis());

        JsonObject wrapper = new JsonObject();
        wrapper.addProperty("type", "bridge:log");
        wrapper.add("payload", payload);
        sendJson(wrapper);
    }

    private JsonArray collectPlayersJson() {
        JsonArray arr = new JsonArray();
        for (Player player : proxy.getAllPlayers()) {
            JsonObject p = new JsonObject();
            p.addProperty("uuid", player.getUniqueId().toString());
            p.addProperty("username", player.getUsername());
            String serverName = player.getCurrentServer()
                .map(conn -> conn.getServerInfo().getName())
                .orElse("Connecting");
            p.addProperty("server", serverName);
            p.addProperty("latencyMs", Math.max(0, player.getPing()));
            p.addProperty("protocolVersion", player.getProtocolVersion().getVersionIntroducedIn());
            arr.add(p);
        }
        return arr;
    }

    private JsonArray collectServersJson() {
        JsonArray arr = new JsonArray();
        for (RegisteredServer server : proxy.getAllServers()) {
            ServerInfo info = server.getServerInfo();
            JsonObject s = new JsonObject();
            s.addProperty("name", info.getName());
            s.addProperty("host", info.getAddress().getHostString());
            s.addProperty("port", info.getAddress().getPort());
            s.addProperty("onlinePlayers", server.getPlayersConnected().size());
            arr.add(s);
        }
        return arr;
    }

    private String getOwnPluginVersion() {
        return proxy.getPluginManager()
            .getPlugin("vortexmc-proxy")
            .flatMap(container -> container.getDescription().getVersion())
            .orElse("1.3.1");
    }

    private JsonArray collectPluginsJson() {
        JsonArray arr = new JsonArray();
        for (PluginContainer container : proxy.getPluginManager().getPlugins()) {
            PluginDescription desc = container.getDescription();
            JsonObject p = new JsonObject();
            p.addProperty("id", desc.getId());
            p.addProperty("name", desc.getName().orElse(desc.getId()));
            p.addProperty("version", desc.getVersion().orElse("unknown"));
            p.addProperty("description", desc.getDescription().orElse(""));
            p.addProperty("authors", String.join(", ", desc.getAuthors()));
            boolean wroteFileName = false;
            try {
                Path sourcePath = desc.getSource().orElse(null);
                if (sourcePath != null) {
                    Path fileName = sourcePath.getFileName();
                    if (fileName != null && fileName.toString().toLowerCase(Locale.ROOT).endsWith(".jar")) {
                        p.addProperty("fileName", fileName.toString());
                        wroteFileName = true;
                    }
                }
            } catch (Exception ignored) {
            }
            if (!wroteFileName) {
                container.getInstance().ifPresent(instance -> {
                    try {
                        if (instance.getClass().getProtectionDomain() != null
                            && instance.getClass().getProtectionDomain().getCodeSource() != null
                            && instance.getClass().getProtectionDomain().getCodeSource().getLocation() != null) {
                            Path sourcePath = Path.of(
                                instance.getClass().getProtectionDomain().getCodeSource().getLocation().toURI()
                            );
                            Path fileName = sourcePath.getFileName();
                            if (fileName != null && fileName.toString().toLowerCase(Locale.ROOT).endsWith(".jar")) {
                                p.addProperty("fileName", fileName.toString());
                            }
                        }
                    } catch (Exception ignored) {
                    }
                });
            }
            arr.add(p);
        }
        return arr;
    }

    private void sendPlayersUpdateSafe() {
        if (!authenticated.get()) return;
        try {
            JsonObject payload = new JsonObject();
            payload.addProperty("onlinePlayers", proxy.getPlayerCount());
            payload.add("players", collectPlayersJson());

            JsonObject wrapper = new JsonObject();
            wrapper.addProperty("type", "bridge:players");
            wrapper.add("payload", payload);
            sendJson(wrapper);
        } catch (Exception ignored) {
        }
    }

    private void sendSnapshotSafe() {
        if (!authenticated.get()) return;
        try {
            JsonObject payload = new JsonObject();
            payload.addProperty("proxyVersion", proxy.getVersion().getName() + " " + proxy.getVersion().getVersion());
            payload.addProperty("pluginVersion", getOwnPluginVersion());
            payload.addProperty("motd", PLAIN_TEXT.serialize(proxy.getConfiguration().getMotd()));
            payload.addProperty("maxPlayers", proxy.getConfiguration().getShowMaxPlayers());
            payload.addProperty("onlinePlayers", proxy.getPlayerCount());
            payload.addProperty("uptimeSeconds", Math.max(0L, (System.currentTimeMillis() - startedAtMs) / 1000L));
            payload.add("players", collectPlayersJson());
            payload.add("servers", collectServersJson());
            payload.add("plugins", collectPluginsJson());
            payload.add("memory", collectMemoryJson());

            JsonObject wrapper = new JsonObject();
            wrapper.addProperty("type", "bridge:snapshot");
            wrapper.add("payload", payload);
            sendJson(wrapper);
        } catch (Exception ex) {
            logger.debug("Snapshot push error: {}", ex.getMessage());
        }
    }

    private JsonObject collectMemoryJson() {
        Runtime rt = Runtime.getRuntime();
        long allocated = Math.max(0L, rt.totalMemory());
        long free = Math.max(0L, rt.freeMemory());
        long used = Math.max(0L, allocated - free);
        long rawMax = rt.maxMemory();
        long max = (rawMax > 0L && rawMax < Long.MAX_VALUE) ? rawMax : allocated;

        JsonObject mem = new JsonObject();
        mem.addProperty("usedBytes", used);
        mem.addProperty("allocatedBytes", allocated);
        mem.addProperty("maxBytes", Math.max(max, used));
        return mem;
    }

    private void handleIncomingMessage(String rawJson) {
        try {
            JsonObject msg = JsonParser.parseString(rawJson).getAsJsonObject();
            String type = msg.has("type") ? msg.get("type").getAsString() : "";

            if ("bridge:auth:ok".equals(type)) {
                authenticated.set(true);
                reconnectDelaySec = 3;
                logger.info("Connected and authenticated with VortexMC bridge.");
                sendSnapshotSafe();
                return;
            }

            if ("bridge:auth:error".equals(type)) {
                String reason = msg.has("error") ? msg.get("error").getAsString() : "Unauthorized";
                logger.error("VortexMC bridge rejected authentication: {}", reason);
                authenticated.set(false);
                return;
            }

            if ("bridge:rpc".equals(type)) {
                String id = msg.get("id").getAsString();
                String action = msg.get("action").getAsString();
                JsonObject params = msg.has("params") && msg.get("params").isJsonObject()
                    ? msg.getAsJsonObject("params")
                    : new JsonObject();
                handleRpc(id, action, params);
            }
        } catch (Exception ex) {
            logger.warn("Failed to process bridge message: {}", ex.getMessage());
        }
    }

    private void sendRpcResult(String id, boolean ok, String message, List<String> output) {
        sendRpcResult(id, ok, message, output, null);
    }

    private void sendRpcResult(String id, boolean ok, String message, List<String> output, JsonObject data) {
        JsonObject res = new JsonObject();
        res.addProperty("type", "bridge:rpc:result");
        res.addProperty("id", id);
        res.addProperty("ok", ok);
        if (message != null) {
            res.addProperty("message", message);
        }
        if (output != null) {
            JsonArray arr = new JsonArray();
            for (String line : output) {
                arr.add(line);
            }
            res.add("output", arr);
        }
        if (data != null) {
            res.add("data", data);
        }
        sendJson(res);
    }

    private void handleRpc(String id, String action, JsonObject params) {
        try {
            switch (action) {
                case "command.execute" -> {
                    String rawCmd = params.get("command").getAsString().trim();
                    String cleanCmd = rawCmd.startsWith("/") ? rawCmd.substring(1).trim() : rawCmd;
                    if (cleanCmd.isEmpty()) {
                        sendRpcResult(id, false, "Command cannot be empty", null);
                        return;
                    }
                    CapturingCommandSource source = new CapturingCommandSource();
                    proxy.getCommandManager().executeAsync(source, cleanCmd).whenComplete((executed, err) -> {
                        if (err != null) {
                            sendRpcResult(id, false, err.getMessage(), source.lines);
                            return;
                        }
                        if (!Boolean.TRUE.equals(executed) && source.lines.isEmpty()) {
                            sendRpcResult(id, false, "Unknown Velocity command: " + cleanCmd, source.lines);
                            return;
                        }
                        sendRpcResult(id, true, "Executed command: " + cleanCmd, source.lines);
                        scheduler.schedule(this::sendSnapshotSafe, 250, TimeUnit.MILLISECONDS);
                    });
                }

                case "player.kick" -> {
                    Optional<Player> target = findPlayer(params);
                    if (target.isEmpty()) {
                        sendRpcResult(id, false, "Player is not currently online on the proxy", null);
                        return;
                    }
                    String reason = params.has("reason") && !params.get("reason").getAsString().isBlank()
                        ? params.get("reason").getAsString().trim()
                        : "Disconnected by VortexMC administrator";
                    Player player = target.get();
                    String playerName = player.getUsername();
                    player.disconnect(Component.text(reason));
                    sendRpcResult(id, true, "Kicked player " + playerName + ": " + reason, null);
                    scheduler.schedule(this::sendPlayersUpdateSafe, 150, TimeUnit.MILLISECONDS);
                }

                case "player.send" -> {
                    Optional<Player> target = findPlayer(params);
                    if (target.isEmpty()) {
                        sendRpcResult(id, false, "Player is not currently online on the proxy", null);
                        return;
                    }
                    String serverName = params.get("server").getAsString().trim();
                    Optional<RegisteredServer> dest = proxy.getServer(serverName);
                    if (dest.isEmpty()) {
                        sendRpcResult(id, false, "Backend server \"" + serverName + "\" is not registered on Velocity", null);
                        return;
                    }
                    Player player = target.get();
                    String playerName = player.getUsername();
                    player.createConnectionRequest(dest.get()).connect().whenComplete((result, err) -> {
                        if (err != null) {
                            sendRpcResult(id, false, "Transfer failed: " + err.getMessage(), null);
                        } else if (!result.isSuccessful()) {
                            String detail = result.getReasonComponent()
                                .map(PLAIN_TEXT::serialize)
                                .orElse(result.getStatus().name());
                            sendRpcResult(id, false, "Transfer rejected: " + detail, null);
                        } else {
                            sendRpcResult(id, true, "Transferred " + playerName + " to " + serverName, null);
                            scheduler.schedule(this::sendPlayersUpdateSafe, 200, TimeUnit.MILLISECONDS);
                        }
                    });
                }

                case "server.register" -> {
                    String name = params.get("name").getAsString().trim();
                    String host = params.get("host").getAsString().trim();
                    int port = params.get("port").getAsInt();
                    proxy.getServer(name).ifPresent(existing -> proxy.unregisterServer(existing.getServerInfo()));
                    proxy.registerServer(new ServerInfo(name, new InetSocketAddress(host, port)));
                    sendRpcResult(id, true, "Registered server " + name + " (" + host + ":" + port + ") on Velocity", null);
                    sendSnapshotSafe();
                }

                case "server.unregister" -> {
                    String name = params.get("name").getAsString().trim();
                    Optional<RegisteredServer> existing = proxy.getServer(name);
                    if (existing.isEmpty()) {
                        sendRpcResult(id, true, "Server " + name + " was already unregistered", null);
                        return;
                    }
                    proxy.unregisterServer(existing.get().getServerInfo());
                    sendRpcResult(id, true, "Unregistered server " + name + " from Velocity", null);
                    sendSnapshotSafe();
                }

                case "plugin.install" -> {
                    String rawName = params.get("fileName").getAsString();
                    String cleanName = sanitizeJarFileName(rawName, false);
                    byte[] bytes = Base64.getDecoder().decode(params.get("contentBase64").getAsString());
                    String expectedSha = params.has("sha256") ? params.get("sha256").getAsString().trim().toLowerCase(Locale.ROOT) : "";
                    if (!expectedSha.isEmpty()) {
                        String actualSha = sha256Hex(bytes);
                        if (!actualSha.equals(expectedSha)) {
                            sendRpcResult(id, false, "SHA-256 verification failed for " + cleanName, null);
                            return;
                        }
                    }
                    Files.createDirectories(pluginsDirectory);
                    Path dest = confinePluginPath(cleanName);
                    Path disabled = confinePluginPath(cleanName + ".disabled");
                    Path tmp = confinePluginPath(cleanName + ".tmp-" + UUID.randomUUID());
                    Files.write(tmp, bytes);
                    Files.move(tmp, dest, StandardCopyOption.REPLACE_EXISTING);
                    Files.deleteIfExists(disabled);
                    sendRpcResult(id, true, "Synced " + cleanName + " to Velocity plugins/ (restart proxy to load)", null);
                }

                case "plugin.toggle" -> {
                    String cleanName = sanitizeJarFileName(params.get("fileName").getAsString(), false);
                    boolean enabled = params.get("enabled").getAsBoolean();
                    Path enabledPath = confinePluginPath(cleanName);
                    Path disabledPath = confinePluginPath(cleanName + ".disabled");
                    if (enabled) {
                        if (Files.exists(disabledPath)) {
                            Files.move(disabledPath, enabledPath, StandardCopyOption.REPLACE_EXISTING);
                        }
                    } else {
                        if (Files.exists(enabledPath)) {
                            Files.move(enabledPath, disabledPath, StandardCopyOption.REPLACE_EXISTING);
                        }
                    }
                    sendRpcResult(id, true, (enabled ? "Enabled " : "Disabled ") + cleanName + " in Velocity plugins/", null);
                }

                case "plugin.uninstall" -> {
                    String cleanName = sanitizeJarFileName(params.get("fileName").getAsString(), false);
                    Path enabledPath = confinePluginPath(cleanName);
                    Path disabledPath = confinePluginPath(cleanName + ".disabled");
                    Files.deleteIfExists(disabledPath);
                    if (Files.exists(enabledPath)) {
                        try {
                            Files.delete(enabledPath);
                        } catch (IOException lockEx) {
                            try {
                                Files.move(enabledPath, disabledPath, StandardCopyOption.REPLACE_EXISTING);
                            } catch (IOException moveEx) {
                                enabledPath.toFile().deleteOnExit();
                                sendRpcResult(id, true, "Scheduled " + cleanName + " for removal on proxy exit", null);
                                return;
                            }
                            sendRpcResult(id, true, "Disabled locked " + cleanName + " in Velocity plugins/ (" + lockEx.getMessage() + ")", null);
                            return;
                        }
                    }
                    sendRpcResult(id, true, "Removed " + cleanName + " from Velocity plugins/", null);
                }

                case "proxy.reload" -> {
                    CapturingCommandSource source = new CapturingCommandSource();
                    proxy.getCommandManager().executeAsync(source, "velocity reload").whenComplete((ok, err) -> {
                        if (err != null) {
                            sendRpcResult(id, false, err.getMessage(), source.lines);
                        } else {
                            sendRpcResult(id, true, "Reloaded Velocity configuration", source.lines);
                            scheduler.schedule(this::sendSnapshotSafe, 300, TimeUnit.MILLISECONDS);
                        }
                    });
                }

                case "proxy.shutdown" -> {
                    String reason = params.has("reason") && !params.get("reason").getAsString().isBlank()
                        ? params.get("reason").getAsString().trim()
                        : "Proxy shutting down via VortexMC";
                    sendRpcResult(id, true, "Initiating graceful Velocity shutdown", null);
                    scheduler.schedule(() -> proxy.shutdown(Component.text(reason)), 250, TimeUnit.MILLISECONDS);
                }

                case "config.read" -> {
                    if (!Files.exists(velocityTomlPath)) {
                        sendRpcResult(id, false, "velocity.toml not found in server directory", null);
                        return;
                    }
                    long size = Files.size(velocityTomlPath);
                    if (size > MAX_TOML_BYTES) {
                        sendRpcResult(id, false, "velocity.toml exceeds maximum allowed size (512 KB)", null);
                        return;
                    }
                    String content = Files.readString(velocityTomlPath, StandardCharsets.UTF_8);
                    sendRpcResult(id, true, "Loaded velocity.toml", null, buildTomlMetadataPayload(content));
                }

                case "config.write" -> {
                    if (!params.has("content") || !params.get("content").isJsonPrimitive()) {
                        sendRpcResult(id, false, "TOML content is required", null);
                        return;
                    }
                    String nextContent = params.get("content").getAsString();
                    byte[] encoded = nextContent.getBytes(StandardCharsets.UTF_8);
                    if (encoded.length == 0 || encoded.length > MAX_TOML_BYTES) {
                        sendRpcResult(id, false, "velocity.toml content must be between 1 byte and 512 KB", null);
                        return;
                    }
                    if (Files.exists(velocityTomlPath)) {
                        Files.copy(velocityTomlPath, velocityBackupPath, StandardCopyOption.REPLACE_EXISTING);
                    }
                    Path tmpToml = serverRoot.resolve("velocity.toml.tmp").normalize();
                    if (!tmpToml.startsWith(serverRoot)) {
                        throw new SecurityException("Temporary TOML path escapes server root");
                    }
                    Files.write(tmpToml, encoded);
                    Files.move(tmpToml, velocityTomlPath, StandardCopyOption.REPLACE_EXISTING);

                    CapturingCommandSource source = new CapturingCommandSource();
                    proxy.getCommandManager().executeAsync(source, "velocity reload").whenComplete((ok, err) -> {
                        if (err != null) {
                            sendRpcResult(
                                id,
                                false,
                                "Saved velocity.toml (backup created), but reload failed: " + err.getMessage(),
                                source.lines,
                                buildTomlMetadataPayloadSafe(nextContent)
                            );
                        } else {
                            sendRpcResult(
                                id,
                                true,
                                "Saved velocity.toml, backed up previous config, and reloaded Velocity",
                                source.lines,
                                buildTomlMetadataPayloadSafe(nextContent)
                            );
                            scheduler.schedule(this::sendSnapshotSafe, 300, TimeUnit.MILLISECONDS);
                        }
                    });
                }

                case "config.restore" -> {
                    if (!Files.exists(velocityBackupPath)) {
                        sendRpcResult(id, false, "No velocity.toml.bak backup exists on the Velocity server", null);
                        return;
                    }
                    long backupSize = Files.size(velocityBackupPath);
                    if (backupSize == 0 || backupSize > MAX_TOML_BYTES) {
                        sendRpcResult(id, false, "Backup file velocity.toml.bak is empty or exceeds 512 KB", null);
                        return;
                    }
                    String backupContent = Files.readString(velocityBackupPath, StandardCharsets.UTF_8);
                    Path tmpToml = serverRoot.resolve("velocity.toml.tmp").normalize();
                    if (!tmpToml.startsWith(serverRoot)) {
                        throw new SecurityException("Temporary TOML path escapes server root");
                    }
                    Files.writeString(tmpToml, backupContent, StandardCharsets.UTF_8);
                    Files.move(tmpToml, velocityTomlPath, StandardCopyOption.REPLACE_EXISTING);

                    CapturingCommandSource source = new CapturingCommandSource();
                    proxy.getCommandManager().executeAsync(source, "velocity reload").whenComplete((ok, err) -> {
                        if (err != null) {
                            sendRpcResult(
                                id,
                                false,
                                "Restored velocity.toml.bak, but reload failed: " + err.getMessage(),
                                source.lines,
                                buildTomlMetadataPayloadSafe(backupContent)
                            );
                        } else {
                            sendRpcResult(
                                id,
                                true,
                                "Restored velocity.toml from backup and reloaded Velocity",
                                source.lines,
                                buildTomlMetadataPayloadSafe(backupContent)
                            );
                            scheduler.schedule(this::sendSnapshotSafe, 300, TimeUnit.MILLISECONDS);
                        }
                    });
                }

                case "file.list" -> handleFileList(id, params);
                case "file.read" -> handleFileRead(id, params);
                case "file.write" -> handleFileWrite(id, params);
                case "file.download" -> handleFileDownload(id, params);
                case "file.upload" -> handleFileUpload(id, params);
                case "file.mkdir" -> handleFileMkdir(id, params);
                case "file.rename" -> handleFileRename(id, params);
                case "file.delete" -> handleFileDelete(id, params);

                default -> sendRpcResult(id, false, "Unsupported bridge action: " + action, null);
            }
        } catch (Exception ex) {
            sendRpcResult(id, false, ex.getMessage() != null ? ex.getMessage() : "Bridge action failed", null);
        }
    }

    private JsonObject buildTomlMetadataPayload(String content) throws IOException {
        JsonObject data = new JsonObject();
        data.addProperty("content", content);
        data.addProperty("sizeBytes", content.getBytes(StandardCharsets.UTF_8).length);
        data.addProperty("lastModifiedAt", Files.exists(velocityTomlPath)
            ? Files.getLastModifiedTime(velocityTomlPath).toMillis()
            : System.currentTimeMillis());
        boolean hasBackup = Files.exists(velocityBackupPath);
        data.addProperty("hasBackup", hasBackup);
        if (hasBackup) {
            data.addProperty("backupUpdatedAt", Files.getLastModifiedTime(velocityBackupPath).toMillis());
        }
        return data;
    }

    private JsonObject buildTomlMetadataPayloadSafe(String content) {
        try {
            return buildTomlMetadataPayload(content);
        } catch (IOException ex) {
            JsonObject fallback = new JsonObject();
            fallback.addProperty("content", content);
            fallback.addProperty("sizeBytes", content.getBytes(StandardCharsets.UTF_8).length);
            fallback.addProperty("lastModifiedAt", System.currentTimeMillis());
            fallback.addProperty("hasBackup", Files.exists(velocityBackupPath));
            return fallback;
        }
    }

    private Optional<Player> findPlayer(JsonObject params) {
        if (params.has("uuid") && !params.get("uuid").isJsonNull()) {
            try {
                UUID uuid = UUID.fromString(params.get("uuid").getAsString().trim());
                Optional<Player> byUuid = proxy.getPlayer(uuid);
                if (byUuid.isPresent()) return byUuid;
            } catch (IllegalArgumentException ignored) {
            }
        }
        if (params.has("username") && !params.get("username").isJsonNull()) {
            return proxy.getPlayer(params.get("username").getAsString().trim());
        }
        return Optional.empty();
    }

    private String sanitizeJarFileName(String raw, boolean allowDisabled) {
        String base = Path.of(raw).getFileName().toString().replaceAll("[^a-zA-Z0-9._+-]", "_");
        if (base.isEmpty() || ".".equals(base) || "..".equals(base)) {
            throw new IllegalArgumentException("Invalid plugin filename");
        }
        if (base.endsWith(".jar.disabled") && allowDisabled) {
            return base;
        }
        if (base.endsWith(".jar.disabled")) {
            base = base.substring(0, base.length() - ".disabled".length());
        }
        if (!base.endsWith(".jar")) {
            throw new IllegalArgumentException("Plugin filename must end with .jar");
        }
        return base;
    }

    private void handleFileList(String id, JsonObject params) throws IOException {
        String relPath = normalizeRelativeFilePath(
            params.has("path") && params.get("path").isJsonPrimitive() ? params.get("path").getAsString() : "",
            true
        );
        Path realRoot = serverRoot.toRealPath();
        Path dir = resolveConfinedFilePath(realRoot, relPath, true);
        if (!Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS)) {
            sendRpcResult(id, false, "Requested path is not a directory", null);
            return;
        }
        List<JsonObject> dirs = new ArrayList<>();
        List<JsonObject> files = new ArrayList<>();
        boolean truncated = false;
        try (Stream<Path> stream = Files.list(dir)) {
            List<Path> children = new ArrayList<>();
            stream.forEach(children::add);
            for (Path child : children) {
                if (dirs.size() + files.size() >= MAX_FILE_LIST_ENTRIES) {
                    truncated = true;
                    break;
                }
                String name = child.getFileName().toString();
                String childRel = relPath.isEmpty() ? name : relPath + "/" + name;
                BasicFileAttributes attrs;
                try {
                    attrs = Files.readAttributes(child, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
                } catch (IOException ignored) {
                    continue;
                }
                boolean isDir = attrs.isDirectory();
                boolean isSymlink = attrs.isSymbolicLink();
                JsonObject item = new JsonObject();
                item.addProperty("name", name);
                item.addProperty("path", childRel);
                item.addProperty("type", isDir ? "directory" : "file");
                item.addProperty("size", isDir ? 0L : attrs.size());
                item.addProperty("modifiedAt", attrs.lastModifiedTime().toMillis());
                item.addProperty("isSymlink", isSymlink);
                item.addProperty("protected", isProtectedFile(childRel));
                if (isDir) {
                    dirs.add(item);
                } else {
                    files.add(item);
                }
            }
        }
        Comparator<JsonObject> byName = Comparator.comparing(
            o -> o.get("name").getAsString().toLowerCase(Locale.ROOT)
        );
        dirs.sort(byName);
        files.sort(byName);
        JsonArray entries = new JsonArray();
        for (JsonObject d : dirs) entries.add(d);
        for (JsonObject f : files) entries.add(f);

        String parent = null;
        if (!relPath.isEmpty()) {
            int slash = relPath.lastIndexOf('/');
            parent = slash >= 0 ? relPath.substring(0, slash) : "";
        }
        JsonObject data = new JsonObject();
        data.addProperty("path", relPath);
        if (parent != null) {
            data.addProperty("parent", parent);
        } else {
            data.add("parent", com.google.gson.JsonNull.INSTANCE);
        }
        data.addProperty("truncated", truncated);
        data.add("entries", entries);
        sendRpcResult(id, true, "Listed directory", null, data);
    }

    private void handleFileRead(String id, JsonObject params) throws IOException {
        String relPath = normalizeRelativeFilePath(
            params.has("path") && params.get("path").isJsonPrimitive() ? params.get("path").getAsString() : "",
            false
        );
        if (isProtectedConfigFile(relPath)) {
            sendRpcResult(id, false, "Access to " + relPath + " is protected", null);
            return;
        }
        Path realRoot = serverRoot.toRealPath();
        Path target = resolveConfinedFilePath(realRoot, relPath, true);
        if (!Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS)) {
            sendRpcResult(id, false, "Requested path is not a regular file", null);
            return;
        }
        long size = Files.size(target);
        if (size > MAX_FILE_EDIT_BYTES) {
            sendRpcResult(id, false, "File exceeds 1 MB in-browser editor limit. Use Download instead.", null);
            return;
        }
        byte[] raw = Files.readAllBytes(target);
        boolean isBinary = hasBinaryBytes(raw);
        JsonObject data = new JsonObject();
        data.addProperty("path", relPath);
        data.addProperty("name", target.getFileName().toString());
        data.addProperty("size", raw.length);
        data.addProperty("modifiedAt", Files.getLastModifiedTime(target, LinkOption.NOFOLLOW_LINKS).toMillis());
        data.addProperty("isBinary", isBinary);
        data.addProperty("content", isBinary ? "" : new String(raw, StandardCharsets.UTF_8));
        sendRpcResult(id, true, isBinary ? "Binary file detected" : "Loaded file", null, data);
    }

    private void handleFileWrite(String id, JsonObject params) throws IOException {
        String relPath = normalizeRelativeFilePath(
            params.has("path") && params.get("path").isJsonPrimitive() ? params.get("path").getAsString() : "",
            false
        );
        if (isProtectedConfigFile(relPath)) {
            sendRpcResult(id, false, "Modifying " + relPath + " is protected", null);
            return;
        }
        if (!params.has("content") || !params.get("content").isJsonPrimitive()) {
            sendRpcResult(id, false, "File content is required", null);
            return;
        }
        String content = params.get("content").getAsString();
        if (content.indexOf('\0') >= 0) {
            sendRpcResult(id, false, "File content contains invalid null bytes", null);
            return;
        }
        byte[] encoded = content.getBytes(StandardCharsets.UTF_8);
        if (encoded.length > MAX_FILE_EDIT_BYTES) {
            sendRpcResult(id, false, "File content exceeds 1 MB limit", null);
            return;
        }
        Path realRoot = serverRoot.toRealPath();
        Path target = resolveConfinedFilePath(realRoot, relPath, false);
        if (Files.isDirectory(target, LinkOption.NOFOLLOW_LINKS)) {
            sendRpcResult(id, false, "Cannot overwrite a directory", null);
            return;
        }
        Path parent = target.getParent();
        if (parent != null && !Files.exists(parent, LinkOption.NOFOLLOW_LINKS)) {
            Files.createDirectories(parent);
            if (!parent.toRealPath().startsWith(realRoot)) {
                throw new SecurityException("Target directory escapes server root");
            }
        }
        Path tmp = target.resolveSibling(target.getFileName().toString() + ".vm.tmp-" + UUID.randomUUID()).normalize();
        if (!tmp.startsWith(realRoot)) {
            throw new SecurityException("Temporary file escapes server root");
        }
        Files.write(tmp, encoded);
        Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);

        JsonObject data = new JsonObject();
        data.addProperty("path", relPath);
        data.addProperty("name", target.getFileName().toString());
        data.addProperty("size", encoded.length);
        data.addProperty("modifiedAt", Files.getLastModifiedTime(target, LinkOption.NOFOLLOW_LINKS).toMillis());
        sendRpcResult(id, true, "Saved " + relPath, null, data);
    }

    private void handleFileDownload(String id, JsonObject params) throws IOException {
        String relPath = normalizeRelativeFilePath(
            params.has("path") && params.get("path").isJsonPrimitive() ? params.get("path").getAsString() : "",
            false
        );
        if (isProtectedConfigFile(relPath)) {
            sendRpcResult(id, false, "Downloading " + relPath + " is protected", null);
            return;
        }
        Path realRoot = serverRoot.toRealPath();
        Path target = resolveConfinedFilePath(realRoot, relPath, true);
        if (!Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS)) {
            sendRpcResult(id, false, "Requested path is not a regular file", null);
            return;
        }
        long size = Files.size(target);
        if (size > MAX_FILE_TRANSFER_BYTES) {
            sendRpcResult(id, false, "File exceeds 8 MB download limit", null);
            return;
        }
        byte[] bytes = Files.readAllBytes(target);
        JsonObject data = new JsonObject();
        data.addProperty("path", relPath);
        data.addProperty("name", target.getFileName().toString());
        data.addProperty("size", bytes.length);
        data.addProperty("contentBase64", Base64.getEncoder().encodeToString(bytes));
        sendRpcResult(id, true, "Prepared download", null, data);
    }

    private void handleFileUpload(String id, JsonObject params) throws IOException {
        String dirRel = normalizeRelativeFilePath(
            params.has("dir") && params.get("dir").isJsonPrimitive() ? params.get("dir").getAsString() : "",
            true
        );
        String rawName = params.has("name") && params.get("name").isJsonPrimitive() ? params.get("name").getAsString().trim() : "";
        String fileName = sanitizeSingleFileName(rawName);
        String relPath = dirRel.isEmpty() ? fileName : dirRel + "/" + fileName;
        if (isProtectedConfigFile(relPath)) {
            sendRpcResult(id, false, "Uploading over " + relPath + " is protected", null);
            return;
        }
        if (!params.has("contentBase64") || !params.get("contentBase64").isJsonPrimitive()) {
            sendRpcResult(id, false, "Uploaded file data is required", null);
            return;
        }
        byte[] bytes = Base64.getDecoder().decode(params.get("contentBase64").getAsString());
        if (bytes.length > MAX_FILE_TRANSFER_BYTES) {
            sendRpcResult(id, false, "Uploaded file exceeds 8 MB limit", null);
            return;
        }
        Path realRoot = serverRoot.toRealPath();
        Path dir = resolveConfinedFilePath(realRoot, dirRel, true);
        if (!Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS)) {
            sendRpcResult(id, false, "Destination directory does not exist", null);
            return;
        }
        Path target = resolveConfinedFilePath(realRoot, relPath, false);
        if (Files.isDirectory(target, LinkOption.NOFOLLOW_LINKS)) {
            sendRpcResult(id, false, "Cannot overwrite a directory", null);
            return;
        }
        Path tmp = target.resolveSibling(fileName + ".vm.tmp-" + UUID.randomUUID()).normalize();
        if (!tmp.startsWith(realRoot)) {
            throw new SecurityException("Temporary upload path escapes server root");
        }
        Files.write(tmp, bytes);
        Files.move(tmp, target, StandardCopyOption.REPLACE_EXISTING);

        JsonObject data = new JsonObject();
        data.addProperty("path", relPath);
        data.addProperty("name", fileName);
        data.addProperty("size", bytes.length);
        data.addProperty("modifiedAt", Files.getLastModifiedTime(target, LinkOption.NOFOLLOW_LINKS).toMillis());
        sendRpcResult(id, true, "Uploaded " + relPath, null, data);
    }

    private void handleFileMkdir(String id, JsonObject params) throws IOException {
        String relPath = normalizeRelativeFilePath(
            params.has("path") && params.get("path").isJsonPrimitive() ? params.get("path").getAsString() : "",
            false
        );
        Path realRoot = serverRoot.toRealPath();
        Path target = resolveConfinedFilePath(realRoot, relPath, false);
        if (Files.exists(target, LinkOption.NOFOLLOW_LINKS)) {
            sendRpcResult(id, false, "A file or folder already exists at " + relPath, null);
            return;
        }
        Files.createDirectories(target);
        if (!target.toRealPath().startsWith(realRoot)) {
            throw new SecurityException("Created directory escapes server root");
        }
        JsonObject data = new JsonObject();
        data.addProperty("path", relPath);
        data.addProperty("name", target.getFileName().toString());
        data.addProperty("modifiedAt", Files.getLastModifiedTime(target, LinkOption.NOFOLLOW_LINKS).toMillis());
        sendRpcResult(id, true, "Created folder " + relPath, null, data);
    }

    private void handleFileRename(String id, JsonObject params) throws IOException {
        String fromRel = normalizeRelativeFilePath(
            params.has("from") && params.get("from").isJsonPrimitive() ? params.get("from").getAsString() : "",
            false
        );
        String toRel = normalizeRelativeFilePath(
            params.has("to") && params.get("to").isJsonPrimitive() ? params.get("to").getAsString() : "",
            false
        );
        if (isProtectedFile(fromRel) || isProtectedFile(toRel)) {
            sendRpcResult(id, false, "Renaming protected plugin files is not allowed", null);
            return;
        }
        if (fromRel.equals(toRel)) {
            JsonObject data = new JsonObject();
            data.addProperty("from", fromRel);
            data.addProperty("to", toRel);
            sendRpcResult(id, true, "Path unchanged", null, data);
            return;
        }
        Path realRoot = serverRoot.toRealPath();
        Path src = resolveConfinedFilePath(realRoot, fromRel, true);
        Path dst = resolveConfinedFilePath(realRoot, toRel, false);
        if (Files.exists(dst, LinkOption.NOFOLLOW_LINKS)) {
            sendRpcResult(id, false, "Destination already exists: " + toRel, null);
            return;
        }
        Path dstParent = dst.getParent();
        if (dstParent != null && !Files.exists(dstParent, LinkOption.NOFOLLOW_LINKS)) {
            sendRpcResult(id, false, "Destination parent folder does not exist", null);
            return;
        }
        Files.move(src, dst);
        JsonObject data = new JsonObject();
        data.addProperty("from", fromRel);
        data.addProperty("to", toRel);
        sendRpcResult(id, true, "Renamed to " + toRel, null, data);
    }

    private void handleFileDelete(String id, JsonObject params) throws IOException {
        String relPath = normalizeRelativeFilePath(
            params.has("path") && params.get("path").isJsonPrimitive() ? params.get("path").getAsString() : "",
            false
        );
        boolean recursive = params.has("recursive") && params.get("recursive").isJsonPrimitive() && params.get("recursive").getAsBoolean();
        if (isProtectedFile(relPath)) {
            sendRpcResult(id, false, "Deleting protected plugin files or folders is not allowed", null);
            return;
        }
        Path realRoot = serverRoot.toRealPath();
        Path target = resolveConfinedFilePath(realRoot, relPath, true);
        if (Files.isDirectory(target, LinkOption.NOFOLLOW_LINKS) && !recursive) {
            try (Stream<Path> stream = Files.list(target)) {
                if (stream.findAny().isPresent()) {
                    sendRpcResult(id, false, "Folder is not empty", null);
                    return;
                }
            }
        }
        int[] count = new int[]{0};
        deleteConfinedTree(target, realRoot, count, recursive);
        JsonObject data = new JsonObject();
        data.addProperty("path", relPath);
        data.addProperty("deletedCount", count[0]);
        sendRpcResult(id, true, "Deleted " + relPath, null, data);
    }

    private void deleteConfinedTree(Path target, Path realRoot, int[] count, boolean recursive) throws IOException {
        if (!target.startsWith(realRoot) || target.equals(realRoot)) {
            throw new SecurityException("Delete path escapes server root");
        }
        if (Files.isSymbolicLink(target)) {
            throw new SecurityException("Refusing to delete symbolic link");
        }
        if (count[0] >= MAX_DELETE_ENTRIES) {
            throw new IllegalStateException("Delete limit exceeded (" + MAX_DELETE_ENTRIES + " items)");
        }
        if (recursive && Files.isDirectory(target, LinkOption.NOFOLLOW_LINKS)) {
            List<Path> children = new ArrayList<>();
            try (Stream<Path> stream = Files.list(target)) {
                stream.forEach(children::add);
            }
            for (Path child : children) {
                deleteConfinedTree(child, realRoot, count, true);
            }
        }
        Files.delete(target);
        count[0]++;
    }

    private static String normalizeRelativeFilePath(String raw, boolean allowEmpty) {
        if (raw == null) {
            if (allowEmpty) return "";
            throw new IllegalArgumentException("Path is required");
        }
        String cleaned = raw.replace('\\', '/').trim();
        if (cleaned.indexOf('\0') >= 0) {
            throw new IllegalArgumentException("Path contains invalid characters");
        }
        for (int i = 0; i < cleaned.length(); i++) {
            if (cleaned.charAt(i) < 0x20) {
                throw new IllegalArgumentException("Path contains control characters");
            }
        }
        while (cleaned.startsWith("/")) {
            cleaned = cleaned.substring(1);
        }
        while (cleaned.endsWith("/")) {
            cleaned = cleaned.substring(0, cleaned.length() - 1);
        }
        if (cleaned.isEmpty()) {
            if (allowEmpty) return "";
            throw new IllegalArgumentException("Path is required");
        }
        if (cleaned.length() > 512 || cleaned.contains(":")) {
            throw new IllegalArgumentException("Invalid path");
        }
        String[] parts = cleaned.split("/");
        List<String> valid = new ArrayList<>(parts.length);
        for (String part : parts) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part)) {
                throw new IllegalArgumentException("Invalid path segment");
            }
            if (part.length() > 255) {
                throw new IllegalArgumentException("Filename is too long");
            }
            valid.add(part);
        }
        return String.join("/", valid);
    }

    private static String sanitizeSingleFileName(String raw) {
        if (raw == null || raw.isEmpty() || raw.length() > 255) {
            throw new IllegalArgumentException("Invalid filename");
        }
        if (raw.contains("/") || raw.contains("\\") || raw.contains(":") || raw.indexOf('\0') >= 0) {
            throw new IllegalArgumentException("Invalid filename");
        }
        if (".".equals(raw) || "..".equals(raw)) {
            throw new IllegalArgumentException("Invalid filename");
        }
        for (int i = 0; i < raw.length(); i++) {
            if (raw.charAt(i) < 0x20) {
                throw new IllegalArgumentException("Filename contains control characters");
            }
        }
        return raw;
    }

    private static boolean isProtectedConfigFile(String relPath) {
        String lower = relPath.toLowerCase(Locale.ROOT);
        return lower.equals(PROTECTED_CONFIG_PATH) || lower.startsWith(PROTECTED_CONFIG_PATH + ".vm.tmp");
    }

    private static boolean isProtectedFile(String relPath) {
        String lower = relPath.toLowerCase(Locale.ROOT);
        return lower.equals("plugins")
            || lower.equals(PROTECTED_DATA_DIR)
            || lower.startsWith(PROTECTED_DATA_DIR + "/");
    }

    private static boolean hasBinaryBytes(byte[] raw) {
        int limit = Math.min(raw.length, 8192);
        for (int i = 0; i < limit; i++) {
            if (raw[i] == 0) return true;
        }
        return false;
    }

    private Path resolveConfinedFilePath(Path realRoot, String relPath, boolean mustExist) throws IOException {
        Path candidate = relPath.isEmpty() ? realRoot : realRoot.resolve(relPath).normalize();
        if (!candidate.equals(realRoot) && !candidate.startsWith(realRoot)) {
            throw new SecurityException("Path escapes server root");
        }
        if (!relPath.isEmpty()) {
            Path walk = realRoot;
            for (String segment : relPath.split("/")) {
                walk = walk.resolve(segment);
                if (Files.exists(walk, LinkOption.NOFOLLOW_LINKS) && Files.isSymbolicLink(walk)) {
                    throw new SecurityException("Symbolic links are not permitted");
                }
            }
        }
        if (mustExist) {
            if (!Files.exists(candidate, LinkOption.NOFOLLOW_LINKS)) {
                throw new IllegalArgumentException("File or folder not found: " + (relPath.isEmpty() ? "/" : relPath));
            }
            Path realTarget = candidate.toRealPath();
            if (!realTarget.equals(realRoot) && !realTarget.startsWith(realRoot)) {
                throw new SecurityException("Resolved path escapes server root");
            }
            return realTarget;
        }
        Path ancestor = candidate.getParent();
        while (ancestor != null && !Files.exists(ancestor, LinkOption.NOFOLLOW_LINKS)) {
            ancestor = ancestor.getParent();
        }
        if (ancestor == null || !ancestor.toRealPath().startsWith(realRoot)) {
            throw new SecurityException("Parent path escapes server root");
        }
        return candidate;
    }

    private Path confinePluginPath(String fileName) {
        Path base = pluginsDirectory.toAbsolutePath().normalize();
        Path resolved = base.resolve(fileName).normalize();
        if (!resolved.startsWith(base)) {
            throw new SecurityException("Plugin path escapes plugins directory");
        }
        return resolved;
    }

    private static String sha256Hex(byte[] bytes) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] hash = digest.digest(bytes);
        StringBuilder sb = new StringBuilder(hash.length * 2);
        for (byte b : hash) {
            sb.append(String.format("%02x", b));
        }
        return sb.toString();
    }

    private static final class CapturingCommandSource implements CommandSource {
        final List<String> lines = new CopyOnWriteArrayList<>();

        @Override
        public Tristate getPermissionValue(String permission) {
            return Tristate.TRUE;
        }

        @Override
        public void sendMessage(Component message) {
            if (lines.size() >= 200) return;
            String plain = PLAIN_TEXT.serialize(message).trim();
            if (!plain.isEmpty()) {
                lines.add(plain);
            }
        }
    }

    private final class BridgeListener implements WebSocket.Listener {
        private final StringBuilder textBuffer = new StringBuilder();

        @Override
        public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
            textBuffer.append(data);
            webSocket.request(1);
            if (last) {
                String full = textBuffer.toString();
                textBuffer.setLength(0);
                handleIncomingMessage(full);
            }
            return null;
        }

        @Override
        public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
            logger.warn("VortexMC bridge closed ({}): {}", statusCode, reason);
            scheduleReconnect();
            return null;
        }

        @Override
        public void onError(WebSocket webSocket, Throwable error) {
            logger.warn("VortexMC bridge socket error: {}", error.getMessage());
            scheduleReconnect();
        }
    }
}
