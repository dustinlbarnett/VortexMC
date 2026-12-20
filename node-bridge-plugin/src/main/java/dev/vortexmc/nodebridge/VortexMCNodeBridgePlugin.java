package dev.vortexmc.nodebridge;

import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.apache.logging.log4j.Level;
import org.apache.logging.log4j.LogManager;
import org.apache.logging.log4j.core.LogEvent;
import org.apache.logging.log4j.core.LoggerContext;
import org.apache.logging.log4j.core.appender.AbstractAppender;
import org.apache.logging.log4j.core.config.Configuration;
import org.apache.logging.log4j.core.config.Property;
import org.apache.logging.log4j.core.layout.PatternLayout;
import org.bukkit.Bukkit;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.EventPriority;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerJoinEvent;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.plugin.Plugin;
import org.bukkit.plugin.PluginDescriptionFile;
import org.bukkit.plugin.java.JavaPlugin;

import java.io.IOException;
import java.lang.reflect.Method;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.WebSocket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.Base64;
import java.util.Collections;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

public final class VortexMCNodeBridgePlugin extends JavaPlugin implements Listener {

    private static final Gson GSON = new Gson();
    private static final String APPENDER_NAME = "VortexMCNodeBridgeAppender";
    private static final int MAX_BUFFERED_LOGS = 120;
    private static final int MAX_CONFIG_BYTES = 512 * 1024;

    private record ConfigFileSpec(
        String path,
        String backupFileName,
        String label,
        String format,
        String description
    ) {}

    private static final Map<String, ConfigFileSpec> ALLOWED_CONFIG_FILES;

    static {
        Map<String, ConfigFileSpec> specs = new LinkedHashMap<>();
        registerConfigSpec(specs, new ConfigFileSpec(
            "server.properties",
            "server.properties.bak",
            "Server Properties",
            "properties",
            "Core server gameplay, world generation, network, and security settings"
        ));
        registerConfigSpec(specs, new ConfigFileSpec(
            "config/paper-global.yml",
            "config__paper-global.yml.bak",
            "Paper Global",
            "yaml",
            "Velocity forwarding, packet limiters, watchdog, and global Paper settings"
        ));
        registerConfigSpec(specs, new ConfigFileSpec(
            "config/paper-world-defaults.yml",
            "config__paper-world-defaults.yml.bak",
            "Paper World Defaults",
            "yaml",
            "Default chunk, entity, hopper, and gameplay rules applied across worlds"
        ));
        registerConfigSpec(specs, new ConfigFileSpec(
            "bukkit.yml",
            "bukkit.yml.bak",
            "Bukkit Config",
            "yaml",
            "Spawn limits, end dimension toggle, ticks-per-spawn, and query plugins"
        ));
        registerConfigSpec(specs, new ConfigFileSpec(
            "spigot.yml",
            "spigot.yml.bak",
            "Spigot Config",
            "yaml",
            "BungeeCord forwarding flag, entity activation ranges, and item merge radii"
        ));
        registerConfigSpec(specs, new ConfigFileSpec(
            "purpur.yml",
            "purpur.yml.bak",
            "Purpur Config",
            "yaml",
            "Purpur-specific entity, block, and gameplay customization settings"
        ));
        registerConfigSpec(specs, new ConfigFileSpec(
            "pufferfish.yml",
            "pufferfish.yml.bak",
            "Pufferfish Config",
            "yaml",
            "Pufferfish async mob/entity optimization settings"
        ));
        registerConfigSpec(specs, new ConfigFileSpec(
            "paper.yml",
            "paper.yml.bak",
            "Legacy Paper Config",
            "yaml",
            "Legacy Paper configuration file (Minecraft 1.18.2 and earlier)"
        ));
        ALLOWED_CONFIG_FILES = Collections.unmodifiableMap(specs);
    }

    private static void registerConfigSpec(Map<String, ConfigFileSpec> map, ConfigFileSpec spec) {
        map.put(spec.path(), spec);
    }

    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "vortexmc-server");
        t.setDaemon(true);
        return t;
    });

    private final HttpClient httpClient = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(10))
        .build();

    private final AtomicBoolean shuttingDown = new AtomicBoolean(false);
    private final AtomicBoolean authenticated = new AtomicBoolean(false);
    private final AtomicBoolean reconnectScheduled = new AtomicBoolean(false);
    private final Deque<JsonObject> pendingLogQueue = new ArrayDeque<>();

    private Path serverRoot;
    private Path pluginsDirectory;
    private Path backupDir;

    private volatile WebSocket socket;
    private volatile String bridgeUrl = "";
    private volatile String nodeToken = "";
    private int reconnectDelaySec = 3;
    private ConsoleLogAppender logAppender;

    @Override
    public void onEnable() {
        saveDefaultConfig();
        reloadConfig();

        try {
            this.serverRoot = Paths.get("").toAbsolutePath().normalize().toRealPath();
        } catch (IOException ex) {
            this.serverRoot = Paths.get("").toAbsolutePath().normalize();
        }
        Path dataParent = getDataFolder().toPath().toAbsolutePath().normalize().getParent();
        this.pluginsDirectory = (dataParent != null ? dataParent : this.serverRoot.resolve("plugins")).normalize();
        this.backupDir = getDataFolder().toPath().toAbsolutePath().normalize().resolve("config-backups");

        this.bridgeUrl = getConfig().getString("bridge-url", "").trim();
        this.nodeToken = getConfig().getString("node-token", "").trim();

        attachLogAppender();
        Bukkit.getPluginManager().registerEvents(this, this);

        if (bridgeUrl.isBlank() || nodeToken.isBlank()) {
            getLogger().warning("vortexmc-server is unconfigured. Set bridge-url and node-token in plugins/vortexmc-server/config.yml.");
            return;
        }

        scheduler.schedule(this::connect, 500, TimeUnit.MILLISECONDS);
        scheduler.scheduleAtFixedRate(this::sendHeartbeatSafe, 15, 15, TimeUnit.SECONDS);
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onPlayerJoin(PlayerJoinEvent event) {
        scheduler.schedule(this::sendPlayersUpdateSafe, 250, TimeUnit.MILLISECONDS);
    }

    @EventHandler(priority = EventPriority.MONITOR)
    public void onPlayerQuit(PlayerQuitEvent event) {
        scheduler.schedule(this::sendPlayersUpdateSafe, 150, TimeUnit.MILLISECONDS);
    }

    @Override
    public void onDisable() {
        shuttingDown.set(true);
        authenticated.set(false);
        detachLogAppender();

        WebSocket current = this.socket;
        if (current != null) {
            try {
                current.sendClose(WebSocket.NORMAL_CLOSURE, "Server shutting down");
            } catch (Exception ignored) {
            }
        }
        scheduler.shutdownNow();
    }

    private void attachLogAppender() {
        try {
            LoggerContext ctx = (LoggerContext) LogManager.getContext(false);
            Configuration config = ctx.getConfiguration();
            if (config.getAppender(APPENDER_NAME) != null) {
                config.getRootLogger().removeAppender(APPENDER_NAME);
            }
            this.logAppender = new ConsoleLogAppender();
            this.logAppender.start();
            config.addAppender(this.logAppender);
            config.getRootLogger().addAppender(this.logAppender, Level.INFO, null);
            ctx.updateLoggers();
        } catch (Throwable ex) {
            getLogger().warning("Unable to attach Log4j2 console appender: " + ex.getMessage());
        }
    }

    private void detachLogAppender() {
        if (this.logAppender == null) return;
        try {
            LoggerContext ctx = (LoggerContext) LogManager.getContext(false);
            Configuration config = ctx.getConfiguration();
            config.getRootLogger().removeAppender(APPENDER_NAME);
            this.logAppender.stop();
            ctx.updateLoggers();
        } catch (Throwable ignored) {
        } finally {
            this.logAppender = null;
        }
    }

    private synchronized void connect() {
        reconnectScheduled.set(false);
        if (shuttingDown.get() || bridgeUrl.isBlank() || nodeToken.isBlank()) {
            return;
        }
        try {
            URI uri = URI.create(bridgeUrl);
            httpClient.newWebSocketBuilder()
                .connectTimeout(Duration.ofSeconds(10))
                .buildAsync(uri, new NodeBridgeListener())
                .whenComplete((ws, err) -> {
                    if (err != null) {
                        getLogger().warning("Unable to connect to VortexMC node bridge (" + bridgeUrl + "): " + err.getMessage());
                        scheduleReconnect();
                        return;
                    }
                    this.socket = ws;
                    JsonObject auth = new JsonObject();
                    auth.addProperty("type", "node:auth");
                    auth.addProperty("pluginId", "vortexmc-server");
                    auth.addProperty("token", nodeToken);
                    auth.addProperty("serverSoftware", Bukkit.getName() + " " + Bukkit.getVersion());
                    auth.addProperty("pluginVersion", getDescription().getVersion());
                    auth.add("plugins", collectPluginsJson());
                    auth.add("players", collectPlayersJson());
                    sendJson(auth);
                });
        } catch (Exception ex) {
            getLogger().warning("Invalid VortexMC node bridge URL " + bridgeUrl + ": " + ex.getMessage());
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

    private void enqueueOrSendLog(String level, String source, String message, long timestamp) {
        if (shuttingDown.get() || message == null || message.isBlank()) return;

        JsonObject payload = new JsonObject();
        payload.addProperty("level", level);
        payload.addProperty("source", source);
        payload.addProperty("message", message.length() > 2000 ? message.substring(0, 2000) : message);
        payload.addProperty("timestamp", timestamp);

        JsonObject wrapper = new JsonObject();
        wrapper.addProperty("type", "node:log");
        wrapper.add("payload", payload);

        if (authenticated.get() && this.socket != null) {
            sendJson(wrapper);
            return;
        }

        synchronized (pendingLogQueue) {
            if (pendingLogQueue.size() >= MAX_BUFFERED_LOGS) {
                pendingLogQueue.pollFirst();
            }
            pendingLogQueue.addLast(wrapper);
        }
    }

    private void flushPendingLogs() {
        synchronized (pendingLogQueue) {
            while (!pendingLogQueue.isEmpty() && authenticated.get() && this.socket != null) {
                sendJson(pendingLogQueue.pollFirst());
            }
        }
    }

    private void sendHeartbeatSafe() {
        if (!authenticated.get() || shuttingDown.get()) return;
        try {
            JsonObject payload = new JsonObject();
            payload.addProperty("serverSoftware", Bukkit.getName() + " " + Bukkit.getVersion());
            payload.addProperty("pluginVersion", getDescription().getVersion());
            payload.addProperty("onlinePlayers", Bukkit.getOnlinePlayers().size());
            payload.addProperty("maxPlayers", Bukkit.getMaxPlayers());
            payload.add("plugins", collectPluginsJson());
            payload.add("players", collectPlayersJson());

            JsonObject wrapper = new JsonObject();
            wrapper.addProperty("type", "node:heartbeat");
            wrapper.add("payload", payload);
            sendJson(wrapper);
        } catch (Throwable ignored) {
        }
    }

    private void sendPlayersUpdateSafe() {
        if (!authenticated.get() || shuttingDown.get()) return;
        try {
            JsonObject payload = new JsonObject();
            payload.addProperty("onlinePlayers", Bukkit.getOnlinePlayers().size());
            payload.add("players", collectPlayersJson());

            JsonObject wrapper = new JsonObject();
            wrapper.addProperty("type", "node:players");
            wrapper.add("payload", payload);
            sendJson(wrapper);
        } catch (Throwable ignored) {
        }
    }

    private JsonArray collectPlayersJson() {
        JsonArray arr = new JsonArray();
        try {
            String mcVersion = "—";
            try {
                Method getMcVersion = Bukkit.class.getMethod("getMinecraftVersion");
                Object v = getMcVersion.invoke(null);
                if (v != null && !v.toString().isBlank()) {
                    mcVersion = v.toString();
                }
            } catch (Throwable ignored) {
                mcVersion = Bukkit.getVersion();
            }

            for (Player player : Bukkit.getOnlinePlayers()) {
                JsonObject p = new JsonObject();
                p.addProperty("uuid", player.getUniqueId().toString());
                p.addProperty("username", player.getName());
                int ping = 0;
                try {
                    ping = Math.max(0, player.getPing());
                } catch (Throwable ignored) {
                }
                p.addProperty("latencyMs", ping);

                String proto = mcVersion;
                try {
                    Method getProto = player.getClass().getMethod("getProtocolVersion");
                    Object pv = getProto.invoke(player);
                    if (pv instanceof Number n && n.intValue() > 0) {
                        proto = mcVersion + " (p" + n.intValue() + ")";
                    }
                } catch (Throwable ignored) {
                }
                p.addProperty("protocolVersion", proto);
                arr.add(p);
            }
        } catch (Throwable ignored) {
        }
        return arr;
    }

    private Player findOnlinePlayer(JsonObject params) {
        if (params.has("uuid") && params.get("uuid").isJsonPrimitive()) {
            String rawUuid = params.get("uuid").getAsString().trim();
            if (!rawUuid.isEmpty()) {
                try {
                    Player byUuid = Bukkit.getPlayer(UUID.fromString(rawUuid));
                    if (byUuid != null) {
                        return byUuid;
                    }
                } catch (IllegalArgumentException ignored) {
                }
            }
        }
        if (params.has("username") && params.get("username").isJsonPrimitive()) {
            String username = params.get("username").getAsString().trim();
            if (!username.isEmpty()) {
                return Bukkit.getPlayerExact(username);
            }
        }
        return null;
    }

    private void handleRpc(JsonObject msg) {
        String id = msg.has("id") ? msg.get("id").getAsString() : "";
        String action = msg.has("action") ? msg.get("action").getAsString() : "";
        JsonObject params = msg.has("params") && msg.get("params").isJsonObject()
            ? msg.getAsJsonObject("params")
            : new JsonObject();

        try {
            switch (action) {
                case "command.execute" -> {
                    String command = params.has("command") ? params.get("command").getAsString().trim() : "";
                    if (command.isEmpty()) {
                        sendRpcResult(id, false, "Command cannot be empty");
                        return;
                    }
                    String cleanCmd = command.startsWith("/") ? command.substring(1).trim() : command;
                    if (cleanCmd.isEmpty()) {
                        sendRpcResult(id, false, "Command cannot be empty");
                        return;
                    }

                    runOnServerThread(() -> {
                        try {
                            boolean executed = Bukkit.dispatchCommand(Bukkit.getConsoleSender(), cleanCmd);
                            sendRpcResult(
                                id,
                                executed,
                                executed ? "Dispatched command: " + cleanCmd : "Unknown or rejected command: " + cleanCmd
                            );
                        } catch (Throwable ex) {
                            sendRpcResult(id, false, "Command execution failed: " + ex.getMessage());
                        }
                    });
                }

                case "config.list" -> handleConfigList(id);

                case "config.read" -> {
                    ConfigFileSpec spec = resolveAllowedSpec(params);
                    if (spec == null) {
                        sendRpcResult(id, false, "Requested config file is not in the server config allowlist");
                        return;
                    }
                    handleConfigRead(id, spec);
                }

                case "config.write" -> {
                    ConfigFileSpec spec = resolveAllowedSpec(params);
                    if (spec == null) {
                        sendRpcResult(id, false, "Requested config file is not in the server config allowlist");
                        return;
                    }
                    if (!params.has("content") || !params.get("content").isJsonPrimitive()) {
                        sendRpcResult(id, false, "Config content is required");
                        return;
                    }
                    handleConfigWrite(id, spec, params.get("content").getAsString());
                }

                case "config.restore" -> {
                    ConfigFileSpec spec = resolveAllowedSpec(params);
                    if (spec == null) {
                        sendRpcResult(id, false, "Requested config file is not in the server config allowlist");
                        return;
                    }
                    handleConfigRestore(id, spec);
                }

                case "plugin.install" -> {
                    String rawName = params.has("fileName") ? params.get("fileName").getAsString() : "";
                    String cleanName = sanitizeJarFileName(rawName, false);
                    byte[] bytes = Base64.getDecoder().decode(params.get("contentBase64").getAsString());
                    String expectedSha = params.has("sha256") ? params.get("sha256").getAsString().trim().toLowerCase(Locale.ROOT) : "";
                    if (!expectedSha.isEmpty()) {
                        String actualSha = sha256Hex(bytes);
                        if (!actualSha.equals(expectedSha)) {
                            sendRpcResult(id, false, "SHA-256 verification failed for " + cleanName);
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
                    sendRpcResult(id, true, "Synced " + cleanName + " to server plugins/ (restart server to load)");
                }

                case "plugin.toggle" -> {
                    String rawName = params.has("fileName") ? params.get("fileName").getAsString() : "";
                    String cleanName = sanitizeJarFileName(rawName, false);
                    boolean enabled = params.has("enabled") && params.get("enabled").getAsBoolean();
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
                    sendRpcResult(id, true, (enabled ? "Enabled " : "Disabled ") + cleanName + " in server plugins/");
                }

                case "plugin.uninstall" -> {
                    String rawName = params.has("fileName") ? params.get("fileName").getAsString() : "";
                    String cleanName = sanitizeJarFileName(rawName, false);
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
                                sendRpcResult(id, true, "Scheduled " + cleanName + " for removal on server exit");
                                return;
                            }
                            sendRpcResult(id, true, "Disabled locked " + cleanName + " in server plugins/ (" + lockEx.getMessage() + ")");
                            return;
                        }
                    }
                    sendRpcResult(id, true, "Removed " + cleanName + " from server plugins/");
                }

                case "player.kick" -> {
                    Player target = findOnlinePlayer(params);
                    if (target == null) {
                        sendRpcResult(id, false, "Player is not currently online on this server");
                        return;
                    }
                    String targetName = target.getName();
                    String reason = params.has("reason") && params.get("reason").isJsonPrimitive()
                        ? params.get("reason").getAsString().replaceAll("[\\r\\n\\0]", " ").trim()
                        : "";
                    String kickMsg = reason.isEmpty() ? "Disconnected by server administrator" : reason;

                    runOnPlayerThread(target, () -> {
                        try {
                            if (!target.isOnline()) {
                                sendRpcResult(id, false, "Player is no longer online");
                                return;
                            }
                            target.kickPlayer(kickMsg);
                            sendRpcResult(id, true, "Kicked " + targetName + " from server");
                            scheduler.schedule(this::sendPlayersUpdateSafe, 200, TimeUnit.MILLISECONDS);
                        } catch (Throwable ex) {
                            sendRpcResult(id, false, "Kick failed: " + ex.getMessage());
                        }
                    });
                }

                case "server.shutdown" -> {
                    String reason = params.has("reason") && !params.get("reason").getAsString().isBlank()
                        ? params.get("reason").getAsString().trim()
                        : "Server shutting down via VortexMC";
                    sendRpcResult(id, true, "Initiating graceful server shutdown");
                    scheduler.schedule(() -> runOnServerThread(() -> {
                        if (!reason.isBlank()) {
                            Bukkit.broadcastMessage(reason);
                        }
                        Bukkit.shutdown();
                    }), 250, TimeUnit.MILLISECONDS);
                }

                default -> sendRpcResult(id, false, "Unsupported node bridge action: " + action);
            }
        } catch (Exception ex) {
            sendRpcResult(id, false, ex.getMessage() != null ? ex.getMessage() : "Node bridge action failed");
        }
    }

    private JsonArray collectPluginsJson() {
        JsonArray arr = new JsonArray();
        try {
            for (Plugin plugin : Bukkit.getPluginManager().getPlugins()) {
                PluginDescriptionFile desc = plugin.getDescription();
                JsonObject p = new JsonObject();
                String name = desc.getName();
                p.addProperty("id", name.toLowerCase(Locale.ROOT));
                p.addProperty("name", name);
                p.addProperty("version", desc.getVersion() != null ? desc.getVersion() : "unknown");
                p.addProperty("description", desc.getDescription() != null ? desc.getDescription() : "");
                p.addProperty("authors", String.join(", ", desc.getAuthors()));
                try {
                    if (plugin.getClass().getProtectionDomain() != null
                        && plugin.getClass().getProtectionDomain().getCodeSource() != null
                        && plugin.getClass().getProtectionDomain().getCodeSource().getLocation() != null) {
                        URI uri = plugin.getClass().getProtectionDomain().getCodeSource().getLocation().toURI();
                        if ("file".equalsIgnoreCase(uri.getScheme())) {
                            p.addProperty("fileName", Path.of(uri).getFileName().toString());
                        }
                    }
                } catch (Exception ignored) {
                }
                arr.add(p);
            }
        } catch (Throwable ignored) {
        }
        return arr;
    }

    private String sanitizeJarFileName(String raw, boolean allowDisabled) {
        String base = Path.of(raw).getFileName().toString().replaceAll("[^a-zA-Z0-9._+-]", "_");
        if (base.isEmpty() || ".".equals(base) || "..".equals(base)) {
            throw new IllegalArgumentException("Invalid plugin filename");
        }
        String lowerBase = base.toLowerCase(Locale.ROOT);
        if (lowerBase.contains("vortexmc-server")) {
            throw new IllegalArgumentException("Cannot overwrite vortexmc-server plugin JAR via Hangar");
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

    private ConfigFileSpec resolveAllowedSpec(JsonObject params) {
        if (!params.has("path") || !params.get("path").isJsonPrimitive()) {
            return null;
        }
        String rawPath = params.get("path").getAsString().trim();
        return ALLOWED_CONFIG_FILES.get(rawPath);
    }

    private Path resolveConfinedConfigPath(ConfigFileSpec spec) throws IOException {
        Path resolved = serverRoot.resolve(spec.path()).normalize();
        if (!resolved.startsWith(serverRoot)) {
            throw new SecurityException("Config path escapes server root");
        }
        if (Files.isSymbolicLink(resolved)) {
            throw new SecurityException("Symbolic link config files are not permitted");
        }
        if (Files.exists(resolved)) {
            Path realTarget = resolved.toRealPath();
            if (!realTarget.startsWith(serverRoot)) {
                throw new SecurityException("Config target resolves outside server root");
            }
        } else {
            Path parent = resolved.getParent();
            if (parent != null && Files.exists(parent)) {
                Path realParent = parent.toRealPath();
                if (!realParent.startsWith(serverRoot)) {
                    throw new SecurityException("Config parent resolves outside server root");
                }
            }
        }
        return resolved;
    }

    private Path resolveConfinedBackupPath(ConfigFileSpec spec) {
        Path resolved = backupDir.resolve(spec.backupFileName()).normalize();
        if (!resolved.startsWith(backupDir)) {
            throw new SecurityException("Backup path escapes plugin backup directory");
        }
        return resolved;
    }

    private void handleConfigList(String id) throws IOException {
        JsonArray files = new JsonArray();
        for (ConfigFileSpec spec : ALLOWED_CONFIG_FILES.values()) {
            Path target;
            try {
                target = resolveConfinedConfigPath(spec);
            } catch (SecurityException ignored) {
                continue;
            }
            if (!Files.exists(target) || !Files.isRegularFile(target)) {
                continue;
            }
            Path backup = resolveConfinedBackupPath(spec);
            boolean hasBackup = Files.exists(backup) && Files.isRegularFile(backup);

            JsonObject entry = new JsonObject();
            entry.addProperty("path", spec.path());
            entry.addProperty("label", spec.label());
            entry.addProperty("format", spec.format());
            entry.addProperty("description", spec.description());
            entry.addProperty("sizeBytes", Files.size(target));
            entry.addProperty("lastModifiedAt", Files.getLastModifiedTime(target).toMillis());
            entry.addProperty("hasBackup", hasBackup);
            if (hasBackup) {
                entry.addProperty("backupUpdatedAt", Files.getLastModifiedTime(backup).toMillis());
            } else {
                entry.add("backupUpdatedAt", com.google.gson.JsonNull.INSTANCE);
            }
            files.add(entry);
        }

        JsonObject data = new JsonObject();
        data.add("files", files);
        data.addProperty("serverSoftware", Bukkit.getName() + " " + Bukkit.getVersion());
        sendRpcResult(id, true, "Listed server configuration files", data);
    }

    private void handleConfigRead(String id, ConfigFileSpec spec) throws IOException {
        Path target = resolveConfinedConfigPath(spec);
        if (!Files.exists(target) || !Files.isRegularFile(target)) {
            sendRpcResult(id, false, spec.path() + " was not found in the server directory");
            return;
        }
        long size = Files.size(target);
        if (size > MAX_CONFIG_BYTES) {
            sendRpcResult(id, false, spec.path() + " exceeds maximum allowed size (512 KB)");
            return;
        }
        String content = Files.readString(target, StandardCharsets.UTF_8);
        JsonObject data = buildConfigPayload(spec, target, content);
        sendRpcResult(id, true, "Loaded " + spec.path(), data);
    }

    private void handleConfigWrite(String id, ConfigFileSpec spec, String nextContent) throws IOException {
        byte[] encoded = nextContent.getBytes(StandardCharsets.UTF_8);
        if (encoded.length == 0 || encoded.length > MAX_CONFIG_BYTES) {
            sendRpcResult(id, false, spec.path() + " content must be between 1 byte and 512 KB");
            return;
        }
        if (nextContent.indexOf('\0') >= 0) {
            sendRpcResult(id, false, spec.path() + " contains invalid null bytes");
            return;
        }

        Path target = resolveConfinedConfigPath(spec);
        Path parent = target.getParent();
        if (parent != null && !Files.exists(parent)) {
            Files.createDirectories(parent);
            if (!parent.toRealPath().startsWith(serverRoot)) {
                throw new SecurityException("Config directory escapes server root");
            }
        }

        Path backup = resolveConfinedBackupPath(spec);
        Files.createDirectories(backupDir);
        if (Files.exists(target) && Files.isRegularFile(target)) {
            Files.copy(target, backup, StandardCopyOption.REPLACE_EXISTING);
        }

        String tmpName = target.getFileName().toString() + ".vm.tmp";
        Path tmpFile = target.resolveSibling(tmpName).normalize();
        if (!tmpFile.startsWith(serverRoot)) {
            throw new SecurityException("Temporary config path escapes server root");
        }
        Files.write(tmpFile, encoded);
        Files.move(tmpFile, target, StandardCopyOption.REPLACE_EXISTING);

        JsonObject data = buildConfigPayload(spec, target, nextContent);
        sendRpcResult(id, true, "Saved " + spec.path() + " (previous copy backed up)", data);
    }

    private void handleConfigRestore(String id, ConfigFileSpec spec) throws IOException {
        Path target = resolveConfinedConfigPath(spec);
        Path backup = resolveConfinedBackupPath(spec);
        if (!Files.exists(backup) || !Files.isRegularFile(backup)) {
            sendRpcResult(id, false, "No backup exists yet for " + spec.path());
            return;
        }
        long backupSize = Files.size(backup);
        if (backupSize == 0 || backupSize > MAX_CONFIG_BYTES) {
            sendRpcResult(id, false, "Backup file for " + spec.path() + " is empty or exceeds 512 KB");
            return;
        }

        String backupContent = Files.readString(backup, StandardCharsets.UTF_8);
        String tmpName = target.getFileName().toString() + ".vm.tmp";
        Path tmpFile = target.resolveSibling(tmpName).normalize();
        if (!tmpFile.startsWith(serverRoot)) {
            throw new SecurityException("Temporary config path escapes server root");
        }
        Files.writeString(tmpFile, backupContent, StandardCharsets.UTF_8);
        Files.move(tmpFile, target, StandardCopyOption.REPLACE_EXISTING);

        JsonObject data = buildConfigPayload(spec, target, backupContent);
        sendRpcResult(id, true, "Restored " + spec.path() + " from backup", data);
    }

    private JsonObject buildConfigPayload(ConfigFileSpec spec, Path target, String content) throws IOException {
        Path backup = resolveConfinedBackupPath(spec);
        boolean hasBackup = Files.exists(backup) && Files.isRegularFile(backup);

        JsonObject data = new JsonObject();
        data.addProperty("path", spec.path());
        data.addProperty("label", spec.label());
        data.addProperty("format", spec.format());
        data.addProperty("description", spec.description());
        data.addProperty("content", content);
        data.addProperty("hasBackup", hasBackup);
        if (hasBackup) {
            data.addProperty("backupUpdatedAt", Files.getLastModifiedTime(backup).toMillis());
        } else {
            data.add("backupUpdatedAt", com.google.gson.JsonNull.INSTANCE);
        }
        if (Files.exists(target)) {
            data.addProperty("lastModifiedAt", Files.getLastModifiedTime(target).toMillis());
            data.addProperty("sizeBytes", Files.size(target));
        } else {
            data.addProperty("lastModifiedAt", System.currentTimeMillis());
            data.addProperty("sizeBytes", content.getBytes(StandardCharsets.UTF_8).length);
        }
        return data;
    }

    private void runOnServerThread(Runnable task) {
        // Use Folia's GlobalRegionScheduler when present; fall back to standard Bukkit scheduler on Paper/Spigot
        try {
            Method getGlobalScheduler = Bukkit.class.getMethod("getGlobalRegionScheduler");
            Object globalScheduler = getGlobalScheduler.invoke(null);
            Method execute = globalScheduler.getClass().getMethod("execute", org.bukkit.plugin.Plugin.class, Runnable.class);
            execute.invoke(globalScheduler, this, task);
            return;
        } catch (Throwable ignored) {
        }
        Bukkit.getScheduler().runTask(this, task);
    }

    private void runOnPlayerThread(Player player, Runnable task) {
        // On Folia, player mutations such as kickPlayer must run on the entity's scheduler
        try {
            Method getScheduler = player.getClass().getMethod("getScheduler");
            Object entityScheduler = getScheduler.invoke(player);
            for (Method m : entityScheduler.getClass().getMethods()) {
                if ("execute".equals(m.getName()) && m.getParameterCount() == 4) {
                    m.invoke(entityScheduler, this, task, null, 0L);
                    return;
                }
            }
        } catch (Throwable ignored) {
        }
        runOnServerThread(task);
    }

    private void sendRpcResult(String id, boolean ok, String message) {
        sendRpcResult(id, ok, message, null);
    }

    private void sendRpcResult(String id, boolean ok, String message, JsonObject data) {
        JsonObject res = new JsonObject();
        res.addProperty("type", "node:rpc:result");
        res.addProperty("id", id);
        res.addProperty("ok", ok);
        res.addProperty("message", message);
        if (data != null) {
            res.add("data", data);
        }
        sendJson(res);
    }

    private final class ConsoleLogAppender extends AbstractAppender {

        private ConsoleLogAppender() {
            super(
                APPENDER_NAME,
                null,
                PatternLayout.newBuilder().withPattern("%msg%n").build(),
                true,
                Property.EMPTY_ARRAY
            );
        }

        @Override
        public void append(LogEvent event) {
            if (event == null || shuttingDown.get()) return;
            String loggerName = event.getLoggerName() != null ? event.getLoggerName() : "";
            // Prevent feedback loop from this plugin's own bridge connection warnings
            if (loggerName.contains("vortexmc-server")) {
                return;
            }

            String rawMessage = event.getMessage() != null ? event.getMessage().getFormattedMessage() : "";
            if (rawMessage == null || rawMessage.isBlank()) return;

            StringBuilder full = new StringBuilder(rawMessage.trim());
            Throwable thrown = event.getThrown();
            if (thrown != null) {
                full.append(" [").append(thrown.getClass().getSimpleName());
                if (thrown.getMessage() != null && !thrown.getMessage().isBlank()) {
                    full.append(": ").append(thrown.getMessage());
                }
                full.append(']');
            }

            Level log4jLevel = event.getLevel();
            String mappedLevel = "INFO";
            if (log4jLevel != null) {
                if (log4jLevel.isMoreSpecificThan(Level.ERROR)) {
                    mappedLevel = "ERROR";
                } else if (log4jLevel.isMoreSpecificThan(Level.WARN)) {
                    mappedLevel = "WARN";
                }
            }

            String shortSource = loggerName;
            int lastDot = shortSource.lastIndexOf('.');
            if (lastDot >= 0 && lastDot < shortSource.length() - 1) {
                shortSource = shortSource.substring(lastDot + 1);
            }
            if (shortSource.isBlank()) {
                shortSource = "Server";
            } else if (shortSource.length() > 32) {
                shortSource = shortSource.substring(0, 32);
            }

            enqueueOrSendLog(mappedLevel, shortSource, full.toString(), event.getTimeMillis());
        }
    }

    private final class NodeBridgeListener implements WebSocket.Listener {

        private final StringBuilder partial = new StringBuilder();

        @Override
        public void onOpen(WebSocket webSocket) {
            webSocket.request(1);
        }

        @Override
        public CompletionStage<?> onText(WebSocket webSocket, CharSequence data, boolean last) {
            partial.append(data);
            if (last) {
                String text = partial.toString();
                partial.setLength(0);
                scheduler.execute(() -> handleTextFrame(text));
            }
            webSocket.request(1);
            return null;
        }

        private void handleTextFrame(String text) {
            try {
                JsonObject msg = JsonParser.parseString(text).getAsJsonObject();
                String type = msg.has("type") ? msg.get("type").getAsString() : "";
                switch (type) {
                    case "node:auth:ok" -> {
                        authenticated.set(true);
                        reconnectDelaySec = 3;
                        String serverName = msg.has("serverName") ? msg.get("serverName").getAsString() : "backend";
                        getLogger().info("Connected to VortexMC node bridge as \"" + serverName + "\"");
                        flushPendingLogs();
                        sendHeartbeatSafe();
                    }
                    case "node:auth:error" -> {
                        String err = msg.has("error") ? msg.get("error").getAsString() : "Authentication failed";
                        getLogger().warning("VortexMC node bridge auth rejected: " + err);
                        authenticated.set(false);
                    }
                    case "node:rpc" -> handleRpc(msg);
                    default -> {
                    }
                }
            } catch (Exception ex) {
                getLogger().warning("Malformed node bridge frame: " + ex.getMessage());
            }
        }

        @Override
        public CompletionStage<?> onClose(WebSocket webSocket, int statusCode, String reason) {
            authenticated.set(false);
            if (!shuttingDown.get()) {
                getLogger().info("Disconnected from VortexMC node bridge (" + statusCode + "): " + reason);
                scheduleReconnect();
            }
            return null;
        }

        @Override
        public void onError(WebSocket webSocket, Throwable error) {
            authenticated.set(false);
            if (!shuttingDown.get()) {
                getLogger().warning("VortexMC node bridge socket error: " + error.getMessage());
                scheduleReconnect();
            }
        }
    }
}
