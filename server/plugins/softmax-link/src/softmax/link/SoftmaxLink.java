package softmax.link;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import io.papermc.paper.threadedregions.scheduler.ScheduledTask;
import net.kyori.adventure.text.Component;
import net.kyori.adventure.text.event.ClickEvent;
import net.kyori.adventure.text.format.NamedTextColor;
import net.kyori.adventure.text.format.TextDecoration;
import org.bukkit.command.Command;
import org.bukkit.command.CommandSender;
import org.bukkit.configuration.file.YamlConfiguration;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerQuitEvent;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * In-game `/link [status|unlink]` command for RFC 8628 Device Code linking to identity.softmax.com.
 *
 * Security invariants:
 * - All verification codes, URLs, and terminal outcomes are sent ONLY via {@code Player#sendMessage} (never broadcast).
 * - Never logs bearer tokens, device codes, or user codes.
 * - Rejects offline-mode (v3) and bot (v5) UUIDs; requires verified Mojang online-mode (v4) UUID and
 *   structurally validated online-mode or Velocity modern-forwarding configuration.
 * - Talks only to a loopback bridge URL (127.0.0.1 / ::1 / localhost) with a local 0600 bearer token.
 */
public final class SoftmaxLink extends JavaPlugin implements Listener {
    private static final Pattern JSON_STRING_FIELD = Pattern.compile("\"([a-zA-Z0-9_]+)\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"");

    private HttpClient http;
    private String bridgeUrl;
    private String bridgeToken;
    private boolean requireOnlineMode;
    private final Map<UUID, ScheduledTask> activePolls = new ConcurrentHashMap<>();

    @Override
    public void onEnable() {
        saveDefaultConfig();
        bridgeUrl = getConfig().getString("bridge-url", "http://127.0.0.1:25682").replaceAll("/+$", "");
        requireOnlineMode = getConfig().getBoolean("require-online-mode", true);
        URI parsed = URI.create(bridgeUrl);
        String host = parsed.getHost();
        if (!"127.0.0.1".equals(host) && !"localhost".equals(host) && !"::1".equals(host)) {
            getLogger().severe("SoftmaxLink refused non-loopback bridge-url host: " + host);
            getServer().getPluginManager().disablePlugin(this);
            return;
        }
        Path tokenPath = getDataFolder().toPath().resolve(getConfig().getString("token-file", "bridge.token"));
        try {
            bridgeToken = Files.readString(tokenPath, StandardCharsets.UTF_8).trim();
        } catch (IOException e) {
            getLogger().warning("SoftmaxLink bridge token not found at " + tokenPath + "; /link will report unavailable until configured.");
            bridgeToken = "";
        }
        http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
        getServer().getPluginManager().registerEvents(this, this);
        getLogger().info("SoftmaxLink enabled (requireOnlineMode=" + requireOnlineMode + ")");
    }

    @Override
    public void onDisable() {
        for (ScheduledTask task : activePolls.values()) {
            task.cancel();
        }
        activePolls.clear();
    }

    @EventHandler
    public void onQuit(PlayerQuitEvent event) {
        stopPolling(event.getPlayer().getUniqueId());
    }

    private void stopPolling(UUID uuid) {
        ScheduledTask existing = activePolls.remove(uuid);
        if (existing != null) existing.cancel();
    }

    /**
     * Structurally verify that the server enforces online-mode (either directly or via
     * Velocity modern forwarding with a strong non-placeholder secret) AND that the player's
     * UUID is a Mojang online-mode v4 UUID (rejecting offline v3 and bot v5 UUIDs).
     */
    private boolean isPlayerOnlineModeVerified(Player player) {
        if (player.getUniqueId().version() != 4) {
            return false;
        }
        if (getServer().getOnlineMode()) {
            return true;
        }
        Path paperGlobal = getServer().getWorldContainer().toPath().resolve("config/paper-global.yml");
        if (!Files.isRegularFile(paperGlobal)) {
            return false;
        }
        YamlConfiguration yaml = YamlConfiguration.loadConfiguration(paperGlobal.toFile());
        boolean velocityEnabled = yaml.getBoolean("proxies.velocity.enabled", false);
        boolean velocityOnline = yaml.getBoolean("proxies.velocity.online-mode", false);
        String secret = yaml.getString("proxies.velocity.secret", "").trim();
        boolean strongSecret = secret.length() >= 32
            && !secret.contains("__")
            && !secret.equalsIgnoreCase("changeme")
            && !secret.equalsIgnoreCase("replace-me");
        return velocityEnabled && velocityOnline && strongSecret;
    }

    private void sendPrivate(UUID uuid, Component component) {
        getServer().getScheduler().runTask(this, () -> {
            Player player = getServer().getPlayer(uuid);
            if (player != null && player.isOnline()) {
                player.sendMessage(component);
            }
        });
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (!command.getName().equalsIgnoreCase("link")) return false;
        if (!(sender instanceof Player player)) {
            sender.sendMessage("Only players can run /link.");
            return true;
        }
        if (bridgeToken == null || bridgeToken.isEmpty()) {
            player.sendMessage(Component.text("[Softmax Link] Identity linking is not configured on this server.", NamedTextColor.RED));
            return true;
        }

        UUID uuid = player.getUniqueId();
        String name = player.getName();
        String sub = args.length == 0 ? "start" : args[0].toLowerCase();

        switch (sub) {
            case "status" -> queryStatus(uuid);
            case "unlink" -> unlinkPlayer(uuid);
            case "start" -> startDeviceFlow(player, uuid, name);
            default -> player.sendMessage(Component.text("[Softmax Link] Usage: /link [status|unlink]", NamedTextColor.YELLOW));
        }
        return true;
    }

    private void startDeviceFlow(Player player, UUID uuid, String name) {
        boolean verified = isPlayerOnlineModeVerified(player);
        if (requireOnlineMode && !verified) {
            sendPrivate(uuid, Component.text(
                "[Softmax Link] /link requires a Mojang online-mode verified human account (bots and offline accounts cannot run /link).",
                NamedTextColor.RED
            ));
            return;
        }
        stopPolling(uuid);
        getServer().getAsyncScheduler().runNow(this, task -> {
            try {
                String body = "{\"playerUuid\":\"" + uuid + "\",\"playerName\":\"" + escapeJson(name)
                    + "\",\"onlineModeVerified\":" + verified + "}";
                HttpRequest req = HttpRequest.newBuilder(URI.create(bridgeUrl + "/v1/device-link/start"))
                    .timeout(Duration.ofSeconds(15))
                    .header("Authorization", "Bearer " + bridgeToken)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body))
                    .build();
                HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
                if (resp.statusCode() != 200) {
                    sendPrivate(uuid, Component.text("[Softmax Link] Could not start account linking right now.", NamedTextColor.RED));
                    return;
                }
                String userCode = extractJsonString(resp.body(), "userCode");
                String verificationUri = extractJsonString(resp.body(), "verificationUri");
                String verificationUriComplete = extractJsonString(resp.body(), "verificationUriComplete");
                if (userCode == null || verificationUri == null) {
                    sendPrivate(uuid, Component.text("[Softmax Link] Received an invalid response from identity bridge.", NamedTextColor.RED));
                    return;
                }
                String openUrl = verificationUriComplete != null ? verificationUriComplete : verificationUri;
                Component linkMsg = Component.text("[Softmax Link] Click to approve in your browser: ", NamedTextColor.AQUA)
                    .append(Component.text(openUrl, NamedTextColor.AQUA, TextDecoration.UNDERLINED).clickEvent(ClickEvent.openUrl(openUrl)));
                Component codeMsg = Component.text("[Softmax Link] Verification code: " + userCode + " (private — do not paste in chat)", NamedTextColor.GOLD);
                sendPrivate(uuid, linkMsg);
                sendPrivate(uuid, codeMsg);
                startOutcomeWatcher(uuid);
            } catch (Exception e) {
                sendPrivate(uuid, Component.text("[Softmax Link] Identity bridge unreachable. Try again later.", NamedTextColor.RED));
            }
        });
    }

    /**
     * Poll the loopback bridge for the sanitized terminal outcome (linked/denied/expired/error)
     * and deliver it privately to the player once available.
     */
    private void startOutcomeWatcher(UUID uuid) {
        stopPolling(uuid);
        long deadlineMs = System.currentTimeMillis() + TimeUnit.MINUTES.toMillis(15);
        ScheduledTask pollTask = getServer().getAsyncScheduler().runAtFixedRate(this, t -> {
            if (System.currentTimeMillis() > deadlineMs) {
                stopPolling(uuid);
                return;
            }
            try {
                HttpRequest req = HttpRequest.newBuilder(URI.create(bridgeUrl + "/v1/device-link/status/" + uuid))
                    .timeout(Duration.ofSeconds(10))
                    .header("Authorization", "Bearer " + bridgeToken)
                    .GET()
                    .build();
                HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
                if (resp.statusCode() != 200) return;
                String outcomeState = extractJsonString(resp.body(), "outcomeState");
                String outcomeMessage = extractJsonString(resp.body(), "outcomeMessage");
                if (outcomeState != null && outcomeMessage != null) {
                    NamedTextColor color = "linked".equals(outcomeState) ? NamedTextColor.GREEN : NamedTextColor.RED;
                    sendPrivate(uuid, Component.text(outcomeMessage, color));
                    stopPolling(uuid);
                }
            } catch (Exception ignored) {
            }
        }, 3, 3, TimeUnit.SECONDS);
        activePolls.put(uuid, pollTask);
    }

    private void queryStatus(UUID uuid) {
        getServer().getAsyncScheduler().runNow(this, task -> {
            try {
                HttpRequest req = HttpRequest.newBuilder(URI.create(bridgeUrl + "/v1/device-link/status/" + uuid))
                    .timeout(Duration.ofSeconds(10))
                    .header("Authorization", "Bearer " + bridgeToken)
                    .GET()
                    .build();
                HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
                if (resp.statusCode() != 200) {
                    sendPrivate(uuid, Component.text("[Softmax Link] Could not check link status.", NamedTextColor.RED));
                    return;
                }
                String sub = extractJsonString(resp.body(), "softmaxSub");
                if (sub != null) {
                    sendPrivate(uuid, Component.text("[Softmax Link] Linked to Softmax subject: " + sub, NamedTextColor.GREEN));
                } else {
                    sendPrivate(uuid, Component.text("[Softmax Link] Not linked. Run /link to link your Softmax account.", NamedTextColor.YELLOW));
                }
            } catch (Exception e) {
                sendPrivate(uuid, Component.text("[Softmax Link] Identity bridge unreachable.", NamedTextColor.RED));
            }
        });
    }

    private void unlinkPlayer(UUID uuid) {
        stopPolling(uuid);
        getServer().getAsyncScheduler().runNow(this, task -> {
            try {
                HttpRequest req = HttpRequest.newBuilder(URI.create(bridgeUrl + "/v1/device-link/" + uuid))
                    .timeout(Duration.ofSeconds(10))
                    .header("Authorization", "Bearer " + bridgeToken)
                    .DELETE()
                    .build();
                HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString());
                if (resp.statusCode() == 200) {
                    sendPrivate(uuid, Component.text("[Softmax Link] Unlinked your Softmax account.", NamedTextColor.GREEN));
                } else {
                    sendPrivate(uuid, Component.text("[Softmax Link] Could not unlink your account.", NamedTextColor.RED));
                }
            } catch (Exception e) {
                sendPrivate(uuid, Component.text("[Softmax Link] Identity bridge unreachable.", NamedTextColor.RED));
            }
        });
    }

    private static String escapeJson(String value) {
        return value.replace("\\", "\\\\").replace("\"", "\\\"");
    }

    private static String extractJsonString(String json, String fieldName) {
        Matcher matcher = JSON_STRING_FIELD.matcher(json);
        while (matcher.find()) {
            if (fieldName.equals(matcher.group(1))) {
                return matcher.group(2).replace("\\\"", "\"").replace("\\\\", "\\");
            }
        }
        return null;
    }
}
