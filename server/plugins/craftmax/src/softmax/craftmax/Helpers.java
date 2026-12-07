package softmax.craftmax;

import com.google.gson.*;
import fr.xephi.authme.api.v3.AuthMeApi;
import java.io.*;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.ArrayBlockingQueue;
import net.kyori.adventure.text.Component;
import org.bukkit.*;
import org.bukkit.command.*;
import org.bukkit.configuration.file.YamlConfiguration;
import org.bukkit.entity.*;
import org.bukkit.event.*;
import org.bukkit.event.player.*;
import org.bukkit.plugin.java.JavaPlugin;

/** One authenticated player, one transient Allay and one workspace bridge per binding. */
public final class Helpers extends JavaPlugin implements Listener {
    private static final Gson JSON = new GsonBuilder().serializeNulls().create();
    private record Binding(UUID workspace, long registered) {}
    private Path bindingFile;
    private final Map<UUID, Session> sessions = new HashMap<>();
    private Path credentials;

    @Override public void onEnable() {
        Path directory = Path.of(System.getenv().getOrDefault("CRAFTMAX_BINDINGS_DIR", "/etc/minecraft-api/craftmax"));
        credentials = Path.of(System.getenv().getOrDefault("CREDENTIALS_DIRECTORY", directory.toString()));
        bindingFile = directory.resolve("owners.yml");
        getServer().getPluginManager().registerEvents(this, this);
        getServer().getScheduler().runTaskTimer(this, () -> List.copyOf(sessions.values()).forEach(Session::tick), 1, 2);
        getLogger().info("Loaded " + bindings().size() + " workspace bindings");
    }

    private Map<UUID, Binding> bindings() {
        Map<UUID, Binding> owners = new HashMap<>();
        if (Files.notExists(bindingFile)) return owners;
        var config = new YamlConfiguration();
        try { config.load(bindingFile.toFile()); }
        catch (Exception e) { throw new IllegalStateException("Cannot load CraftMax owner bindings", e); }
        Set<UUID> assigned = new HashSet<>();
        for (String key : config.getKeys(false)) {
            UUID workspace = UUID.fromString(config.getString(key + ".workspace"));
            long registered = config.getLong(key + ".registered");
            if (registered <= 0 || !assigned.add(workspace)) throw new IllegalArgumentException("Invalid CraftMax owner binding");
            owners.put(UUID.fromString(key), new Binding(workspace, registered));
        }
        return owners;
    }

    @Override public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (!(sender instanceof Player owner) || !AuthMeApi.getInstance().isAuthenticated(owner)) {
            sender.sendMessage("Log in to Minecraft before using a helper.");
            return true;
        }
        Session session = sessions.get(owner.getUniqueId());
        if (args.length == 0) return false;
        switch (args[0]) {
            case "identity" -> owner.sendMessage("CraftMax identity: " + owner.getUniqueId() + " " + registration(owner));
            case "spawn" -> {
                String name = args.length == 1 ? "Pip" : args[1];
                if (args.length > 2 || !name.matches("[A-Za-z][A-Za-z0-9_]{0,15}")) return false;
                if (session != null) { owner.sendMessage("Your helper is already here."); return true; }
                Binding binding = bindings().get(owner.getUniqueId());
                if (binding == null || binding.registered() != registration(owner)) {
                    owner.sendMessage("No workspace is bound to this Minecraft registration."); return true;
                }
                UUID workspace = binding.workspace();
                if (!Files.isReadable(credentials.resolve(workspace + ".token"))) {
                    owner.sendMessage("The workspace credential is unavailable."); return true;
                }
                try {
                    var helper = new Session(owner, workspace, name);
                    sessions.put(owner.getUniqueId(), helper);
                    owner.sendMessage("Spawned " + name + ". Use /helper chat <message>.");
                } catch (IOException e) {
                    getLogger().warning("Could not start workspace bridge: " + e.getClass().getSimpleName());
                    owner.sendMessage("Could not start the workspace bridge.");
                }
            }
            case "dismiss" -> { if (session != null) session.close(); }
            case "chat" -> {
                if (session == null) { owner.sendMessage("Spawn your helper first."); return true; }
                if (args.length < 2) return false;
                String text = String.join(" ", Arrays.copyOfRange(args, 1, args.length));
                if (text.length() > 512) { owner.sendMessage("Use at most 512 characters."); return true; }
                session.send(Map.of("type", "chat", "text", text));
            }
            default -> { return false; }
        }
        return true;
    }

    private long registration(Player player) {
        return AuthMeApi.getInstance().getPlayerInfo(player.getName()).orElseThrow().getRegistrationDate().toEpochMilli();
    }

    @EventHandler public void quit(PlayerQuitEvent event) { dismiss(event.getPlayer()); }
    @EventHandler public void worldChange(PlayerChangedWorldEvent event) { dismiss(event.getPlayer()); }
    @EventHandler(ignoreCancelled = true) public void interact(PlayerInteractEntityEvent event) {
        if (sessions.values().stream().anyMatch(s -> s.helper.equals(event.getRightClicked()))) event.setCancelled(true);
    }
    private void dismiss(Player owner) {
        Session session = sessions.get(owner.getUniqueId());
        if (session != null) session.close();
    }
    @Override public void onDisable() { List.copyOf(sessions.values()).forEach(Session::close); }

    private final class Session {
        final Player owner;
        final Allay helper;
        final Process bridge;
        final ArrayBlockingQueue<String> outbound = new ArrayBlockingQueue<>(32);
        final ArrayBlockingQueue<JsonObject> inbound = new ArrayBlockingQueue<>(32);
        final Thread writer;
        final String name;
        volatile boolean disconnected;
        String movement;
        Location target;
        long deadline;
        String previousState;

        Session(Player owner, UUID workspace, String name) throws IOException {
            this.owner = owner;
            this.name = name;
            this.helper = owner.getWorld().spawn(owner.getLocation(), Allay.class, a -> {
                a.customName(Component.text("[AI] " + name));
                a.setCustomNameVisible(true);
                a.setPersistent(false);
                a.setInvulnerable(true);
                a.setCanPickupItems(false);
                a.setCanDuplicate(false);
                a.setAI(false);
                a.setGravity(false);
            });
            Path runtime = Path.of(System.getenv().getOrDefault("CRAFTMAX_RUNTIME", "craftmax-runtime")).toAbsolutePath();
            try {
                var child = new ProcessBuilder(runtime.resolve("node").toString(), runtime.resolve("bridge.mjs").toString(),
                    workspace.toString(), "h_" + helper.getUniqueId(), credentials.resolve(workspace + ".token").toString())
                    .redirectError(ProcessBuilder.Redirect.INHERIT);
                child.environment().clear();
                String relay = System.getenv("CRAFTMAX_RELAY_ORIGIN");
                if (relay != null) child.environment().put("CRAFTMAX_RELAY_ORIGIN", relay);
                bridge = child.start();
            } catch (IOException e) { helper.remove(); throw e; }
            writer = Thread.startVirtualThread(() -> {
                try (var out = bridge.outputWriter()) {
                    while (!disconnected) { out.write(outbound.take()); out.newLine(); out.flush(); }
                } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
                catch (IOException e) { disconnected = true; }
            });
            Thread.startVirtualThread(() -> {
                try (var in = bridge.inputReader()) {
                    String line;
                    while ((line = in.readLine()) != null && inbound.offer(JsonParser.parseString(line).getAsJsonObject())) {}
                } catch (IOException | JsonParseException e) { getLogger().warning("CraftMax bridge stream closed"); }
                finally { disconnected = true; }
            });
        }

        void send(Object payload) { if (!outbound.offer(JSON.toJson(payload))) disconnected = true; }
        void close() {
            sessions.remove(owner.getUniqueId(), this);
            disconnected = true;
            writer.interrupt();
            bridge.destroyForcibly();
            helper.remove();
        }
        Map<String, Integer> position() {
            Location pos = helper.getLocation();
            return Map.of("x", pos.getBlockX(), "y", pos.getBlockY(), "z", pos.getBlockZ());
        }
        void finish(String id, String status, String code, Object evidence) {
            send(Map.of("type", "result", "id", id, "result", Map.of("status", status, "code", code, "evidence", evidence)));
        }
        void tick() {
            if (disconnected || !bridge.isAlive() || !helper.isValid() || !AuthMeApi.getInstance().isAuthenticated(owner)
                    || !owner.getWorld().equals(helper.getWorld()) || owner.getLocation().distanceSquared(helper.getLocation()) > 32 * 32) {
                owner.sendMessage("Your helper disconnected."); close(); return;
            }
            for (JsonObject msg; (msg = inbound.poll()) != null;) handle(msg);
            if (movement != null) move();
            var state = Map.of("pos", position(), "moving", movement != null);
            String fingerprint = JSON.toJson(state);
            if (!fingerprint.equals(previousState)) { previousState = fingerprint; send(Map.of("type", "state", "data", state)); }
        }
        void handle(JsonObject msg) {
            String op = msg.get("op").getAsString();
            if (op.equals("reply") || op.equals("notice")) {
                String text = msg.get("text").getAsString().replaceAll("[\\p{Cntrl}§]", " ");
                owner.sendMessage(Component.text(name + ": " + text));
                return;
            }
            String id = msg.get("id").getAsString();
            long expires = msg.get("expires").getAsLong();
            if (expires <= System.currentTimeMillis()) { finish(id, "timed_out", "deadline_reached", Map.of()); return; }
            switch (op) {
                case "mc_query" -> {
                    var item = helper.getEquipment().getItemInMainHand();
                    var inventory = item.isEmpty() ? List.of() : List.of(Map.of("item", item.getType().getKey().toString(), "count", item.getAmount()));
                    finish(id, "done", "queried", Map.of("what", "inventory", "inventory", inventory));
                }
                case "mc_stop" -> {
                    var evidence = new HashMap<String, String>();
                    evidence.put("cancelled", movement);
                    if (movement != null) finish(movement, "cancelled", "stopped", Map.of());
                    movement = null;
                    finish(id, "done", "stopped", evidence);
                }
                case "mc_goto" -> {
                    if (movement != null) { finish(id, "rejected", "busy", Map.of()); return; }
                    JsonObject a = msg.getAsJsonObject("args");
                    Location dest = new Location(owner.getWorld(), a.get("x").getAsDouble() + .5, a.get("y").getAsDouble(), a.get("z").getAsDouble() + .5);
                    if (owner.getLocation().distanceSquared(dest) > 64) { finish(id, "rejected", "out_of_range", Map.of()); return; }
                    target = dest; deadline = expires; movement = id;
                }
                default -> finish(id, "rejected", "unsupported", Map.of());
            }
        }
        void move() {
            Location here = helper.getLocation();
            var delta = target.toVector().subtract(here.toVector());
            if (delta.lengthSquared() < .25) { finish(movement, "done", "arrived", Map.of("pos", position())); }
            else if (System.currentTimeMillis() >= deadline) { finish(movement, "timed_out", "deadline_reached", Map.of()); }
            else if (owner.getLocation().distanceSquared(target) > 64) { finish(movement, "rejected", "out_of_range", Map.of()); }
            else {
                var step = delta.normalize().multiply(.3);
                var box = helper.getBoundingBox().shift(step);
                Location next = here.add(step);
                if (helper.getWorld().getWorldBorder().isInside(next) && !helper.getWorld().hasCollisionsIn(box) && helper.teleport(next)) return;
                finish(movement, "failed", "stuck", Map.of("pos", position()));
            }
            movement = null;
        }
    }
}
