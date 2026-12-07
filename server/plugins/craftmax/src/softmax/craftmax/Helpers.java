package softmax.craftmax;

import com.google.gson.*;
import fr.xephi.authme.api.v3.AuthMeApi;
import java.nio.charset.StandardCharsets;
import java.util.*;
import net.kyori.adventure.text.Component;
import org.bukkit.*;
import org.bukkit.command.*;
import org.bukkit.entity.*;
import org.bukkit.event.*;
import org.bukkit.event.player.*;
import org.bukkit.plugin.java.JavaPlugin;

/** Each authenticated game connection controls its own transient Paper Allay. */
public final class Helpers extends JavaPlugin implements Listener {
    private static final Gson JSON = new GsonBuilder().serializeNulls().create();
    private static final String CHANNEL = "softmax:craftmax";
    private final Map<UUID, Session> sessions = new HashMap<>();
    private final Set<UUID> dismissed = new HashSet<>();

    @Override public void onEnable() {
        var messenger = getServer().getMessenger();
        messenger.registerOutgoingPluginChannel(this, CHANNEL);
        messenger.registerIncomingPluginChannel(this, CHANNEL, (channel, player, bytes) -> {
            var session = sessions.get(player.getUniqueId());
            if (session == null || bytes.length > 2048 || !AuthMeApi.getInstance().isAuthenticated(player)) return;
            try {
                var request = JSON.fromJson(new String(bytes, StandardCharsets.UTF_8), Request.class);
                if (request != null && request.id() > 0
                        && request.deadline_s() >= 1 && request.deadline_s() <= 60 && request.op() != null) {
                    if (session.body().equals(request.body())) session.handle(request);
                    else session.finish(request.id(), "rejected", "foreign_body", Map.of());
                }
            } catch (JsonParseException ignored) { /* Discard invalid plugin messages. */ }
        });
        getServer().getPluginManager().registerEvents(this, this);
        getServer().getScheduler().runTaskTimer(this, () -> List.copyOf(sessions.values()).forEach(Session::tick), 1, 2);
        getServer().getScheduler().runTaskTimer(this, () -> {
            for (Player player : getServer().getOnlinePlayers()) {
                if (player.getListeningPluginChannels().contains(CHANNEL) && !sessions.containsKey(player.getUniqueId())
                        && !dismissed.contains(player.getUniqueId()) && AuthMeApi.getInstance().isAuthenticated(player))
                    spawn(player, "Pip");
            }
        }, 1, 20);
    }

    private record Request(String body, long id, String op, int deadline_s, JsonObject args) {}

    private void spawn(Player player, String name) {
        sessions.put(player.getUniqueId(), new Session(player, name));
        player.sendMessage("Spawned " + name + ". Use /softmax <message> to talk to your cogent.");
    }

    @Override public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (!(sender instanceof Player owner) || !AuthMeApi.getInstance().isAuthenticated(owner)) {
            sender.sendMessage("Log in to Minecraft before using a helper.");
            return true;
        }
        Session session = sessions.get(owner.getUniqueId());
        if (args.length == 0) return false;
        switch (args[0]) {
            case "spawn" -> {
                String name = args.length == 1 ? "Pip" : args[1];
                if (args.length > 2 || !name.matches("[A-Za-z][A-Za-z0-9_]{0,15}")) return false;
                if (session != null) { owner.sendMessage("Your helper is already here."); return true; }
                if (!owner.getListeningPluginChannels().contains(CHANNEL)) {
                    owner.sendMessage("Join with Pomme signed in to Softmax to use CraftMax."); return true;
                }
                dismissed.remove(owner.getUniqueId());
                spawn(owner, name);
            }
            case "dismiss" -> { dismissed.add(owner.getUniqueId()); if (session != null) session.close(); }
            default -> { return false; }
        }
        return true;
    }

    @EventHandler public void quit(PlayerQuitEvent event) {
        dismiss(event.getPlayer()); dismissed.remove(event.getPlayer().getUniqueId());
    }
    @EventHandler public void unregister(PlayerUnregisterChannelEvent event) {
        if (event.getChannel().equals(CHANNEL)) dismiss(event.getPlayer());
    }
    @EventHandler public void worldChange(PlayerChangedWorldEvent event) {
        if (sessions.containsKey(event.getPlayer().getUniqueId())) {
            dismissed.add(event.getPlayer().getUniqueId());
            dismiss(event.getPlayer());
        }
    }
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
        final String name;
        Long movement;
        Location target;
        long deadline;
        String previousState;

        Session(Player owner, String name) {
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
        }

        String body() { return "h_" + helper.getUniqueId(); }
        void send(Object event) {
            owner.sendPluginMessage(Helpers.this, CHANNEL, JSON.toJson(event).getBytes(StandardCharsets.UTF_8));
        }
        void close() {
            sessions.remove(owner.getUniqueId(), this);
            if (owner.isOnline()) send(Map.of("type", "closed", "body", body()));
            helper.remove();
        }
        Map<String, Integer> position() {
            Location pos = helper.getLocation();
            return Map.of("x", pos.getBlockX(), "y", pos.getBlockY(), "z", pos.getBlockZ());
        }
        void finish(long id, String status, String code, Object evidence) {
            send(Map.of("type", "result", "body", body(), "id", id, "result", Map.of("status", status, "code", code, "evidence", evidence)));
        }
        void tick() {
            if (!helper.isValid() || !AuthMeApi.getInstance().isAuthenticated(owner)
                    || !owner.getWorld().equals(helper.getWorld()) || owner.getLocation().distanceSquared(helper.getLocation()) > 32 * 32) {
                dismissed.add(owner.getUniqueId()); owner.sendMessage("Your helper disconnected."); close(); return;
            }
            if (movement != null) move();
            var state = Map.of("pos", position(), "moving", movement != null);
            String fingerprint = JSON.toJson(state);
            if (!fingerprint.equals(previousState)) { previousState = fingerprint; send(Map.of("type", "state", "body", body(), "data", state)); }
        }
        void handle(Request request) {
            long id = request.id();
            String op = request.op();
            JsonObject args = request.args();
            if (args == null) { finish(id, "rejected", "invalid", Map.of()); return; }
            switch (op) {
                case "mc_query" -> {
                    if (args.size() != 1 || !new JsonPrimitive("inventory").equals(args.get("what"))) {
                        finish(id, "rejected", "invalid", Map.of()); return;
                    }
                    var item = helper.getEquipment().getItemInMainHand();
                    var inventory = item.isEmpty() ? List.of() : List.of(Map.of("item", item.getType().getKey().toString(), "count", item.getAmount()));
                    finish(id, "done", "queried", Map.of("what", "inventory", "inventory", inventory));
                }
                case "mc_stop" -> {
                    if (!args.isEmpty()) { finish(id, "rejected", "invalid", Map.of()); return; }
                    var evidence = new HashMap<String, Long>();
                    evidence.put("cancelled", movement);
                    if (movement != null) finish(movement, "cancelled", "stopped", Map.of());
                    movement = null;
                    finish(id, "done", "stopped", evidence);
                }
                case "mc_goto" -> {
                    if (movement != null) { finish(id, "rejected", "busy", Map.of()); return; }
                    JsonObject a = args;
                    if (!a.keySet().equals(Set.of("x", "y", "z")) || a.entrySet().stream().anyMatch(e ->
                            !e.getValue().isJsonPrimitive() || !e.getValue().getAsJsonPrimitive().isNumber()
                            || !Double.isFinite(e.getValue().getAsDouble()) || e.getValue().getAsDouble() != e.getValue().getAsInt())) {
                        finish(id, "rejected", "invalid", Map.of()); return;
                    }
                    Location dest = new Location(owner.getWorld(), a.get("x").getAsDouble() + .5, a.get("y").getAsDouble(), a.get("z").getAsDouble() + .5);
                    if (owner.getLocation().distanceSquared(dest) > 64) { finish(id, "rejected", "out_of_range", Map.of()); return; }
                    target = dest; deadline = System.currentTimeMillis() + request.deadline_s() * 1000L; movement = id;
                }
                default -> finish(id, "rejected", "unsupported", Map.of());
            }
        }
        void move() {
            Location here = helper.getLocation();
            var delta = target.toVector().subtract(here.toVector());
            if (System.currentTimeMillis() >= deadline) { finish(movement, "timed_out", "deadline_reached", Map.of()); }
            else if (owner.getLocation().distanceSquared(target) > 64) { finish(movement, "rejected", "out_of_range", Map.of()); }
            else {
                boolean finalStep = delta.lengthSquared() <= .3 * .3;
                var step = finalStep ? delta : delta.normalize().multiply(.3);
                var box = helper.getBoundingBox().shift(step);
                Location next = finalStep ? target : here.add(step);
                if (!helper.getWorld().getWorldBorder().isInside(next) || helper.getWorld().hasCollisionsIn(box) || !helper.teleport(next)) {
                    finish(movement, "failed", "stuck", Map.of("pos", position()));
                } else if (finalStep && helper.getLocation().getBlock().equals(target.getBlock())) {
                    finish(movement, "done", "arrived", Map.of("pos", position()));
                } else {
                    return;
                }
            }
            movement = null;
        }
    }
}
