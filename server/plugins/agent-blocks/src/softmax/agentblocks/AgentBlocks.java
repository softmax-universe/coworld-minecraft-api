package softmax.agentblocks;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.*;
import java.security.spec.X509EncodedKeySpec;
import java.sql.*;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

import io.papermc.paper.event.packet.PlayerChunkLoadEvent;
import io.papermc.paper.event.packet.PlayerChunkUnloadEvent;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.command.*;
import org.bukkit.configuration.ConfigurationSection;
import org.bukkit.entity.Player;
import org.bukkit.event.*;
import org.bukkit.event.block.*;
import org.bukkit.event.entity.EntityChangeBlockEvent;
import org.bukkit.event.entity.EntityExplodeEvent;
import org.bukkit.event.player.*;
import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.plugin.messaging.PluginMessageListener;

/**
 * Placement log + agent-block broadcast.
 *
 * Log: SQLite table placements(world,x,y,z) -> (player, uuid, is_agent, source, workspace, block, ts).
 * source 0 = logged by this plugin when the placement happened, 1 = claimed by an attested agent
 * (self-reported, verified against the live world). One row per position; break/explosion/burn/fluid
 * deletes it, a piston moves it. Human rows are kept (retention) but never leave the server.
 *
 * Identity: an agent is a player who ran /agentauth with a platform-signed token (see TokenVerifier), or
 * (optional operator override) is in the config registry. There is no name heuristic.
 *
 * Wire (channel softmax:agent_blocks, server -> client, only to clients that registered it), big-endian:
 *   0 RESET | 1 AGENT id,UTF name | 2 ADD n*(long pos, int tag) tag=agentId<<1|claimed
 *   3 REMOVE n*(long pos) | 4 CHUNK_FORGET int cx,int cz
 * Snapshots are per chunk, sent on PlayerChunkLoadEvent and dropped on PlayerChunkUnloadEvent.
 * Claims: client -> server on softmax:agent_claim (UTF-8 lines) or the /agentclaim command; see claim().
 */
public final class AgentBlocks extends JavaPlugin implements Listener, PluginMessageListener {
    static final String CHANNEL = "softmax:agent_blocks";
    static final String CLAIM_CHANNEL = "softmax:agent_claim";
    static final String AUTH_CHANNEL = "softmax:agent_auth"; // token as UTF-8, keeps it out of the command log
    static final int MAX_CLAIM_BOX = 100_000;

    Connection db;
    TokenVerifier tokens;
    final Set<String> agents = ConcurrentHashMap.newKeySet();             // optional operator registry, lowercase
    final Map<UUID, String> attested = new ConcurrentHashMap<>();         // uuid -> workspace id, this session
    final Map<UUID, Integer> badAttempts = new ConcurrentHashMap<>();
    final Map<String, Integer> agentIds = new ConcurrentHashMap<>();
    final List<String> agentNamesById = Collections.synchronizedList(new ArrayList<>());
    final Map<UUID, Set<Integer>> sentDefs = new ConcurrentHashMap<>();
    int maxRows, humanRetentionDays;
    final Map<UUID, Long> lastPrompt = new ConcurrentHashMap<>();   // rate limit for the in-game agent prompt
    long promptEveryMs;
    boolean promptEnabled;

    @Override public void onEnable() {
        saveDefaultConfig();
        var c = getConfig();
        maxRows = c.getInt("max-rows", 2_000_000);
        humanRetentionDays = c.getInt("human-retention-days", 7);
        promptEnabled = c.getBoolean("prompt-agents", false);
        promptEveryMs = c.getLong("prompt-interval-seconds", 3600) * 1000;
        for (String n : c.getStringList("agents")) agents.add(n.toLowerCase());
        tokens = TokenVerifier.fromConfig(c, getLogger());
        try {
            getDataFolder().mkdirs();
            db = DriverManager.getConnection("jdbc:sqlite:" + new File(getDataFolder(), "placements.db"));
            try (Statement s = db.createStatement()) {
                s.execute("PRAGMA journal_mode=WAL");
                s.execute("PRAGMA synchronous=NORMAL");
                s.execute("CREATE TABLE IF NOT EXISTS placements(world TEXT NOT NULL,x INT NOT NULL,y INT NOT NULL,z INT NOT NULL,"
                    + "cx INT NOT NULL,cz INT NOT NULL,player TEXT NOT NULL,uuid TEXT NOT NULL,is_agent INT NOT NULL,"
                    + "source INT NOT NULL DEFAULT 0,workspace TEXT,block TEXT NOT NULL,ts INT NOT NULL,PRIMARY KEY(world,x,y,z)) WITHOUT ROWID");
                s.execute("CREATE INDEX IF NOT EXISTS placements_chunk ON placements(world,cx,cz) WHERE is_agent=1");
            }
        } catch (SQLException e) { getLogger().severe("db: " + e); getServer().getPluginManager().disablePlugin(this); return; }
        getServer().getPluginManager().registerEvents(this, this);
        getServer().getMessenger().registerOutgoingPluginChannel(this, CHANNEL);
        getServer().getMessenger().registerIncomingPluginChannel(this, CLAIM_CHANNEL, this);
        getServer().getMessenger().registerIncomingPluginChannel(this, AUTH_CHANNEL, this);
        getServer().getAsyncScheduler().runAtFixedRate(this, t -> prune(), 1, 60, java.util.concurrent.TimeUnit.MINUTES);
        // Everyone already online when the plugin loads gets the prompt once.
        getServer().getScheduler().runTaskLater(this, () -> getServer().getOnlinePlayers().forEach(this::promptAgent), 100L);
        platformUrl = c.getString("platform-url", "").replaceAll("/+$", "");
        if (tokens.keyIds().isEmpty()) fetchPlatformKey(null);   // no key configured: pin the platform's published key
        getLogger().info("AgentBlocks on; token keys=" + tokens.keyIds() + " registry=" + agents);
    }

    @Override public void onDisable() { try { if (db != null) db.close(); } catch (SQLException ignored) {} }

    boolean isAgent(Player p) { return attested.containsKey(p.getUniqueId()) || agents.contains(p.getName().toLowerCase()); }
    String workspaceOf(Player p) { return attested.get(p.getUniqueId()); }

    static long pack(int x, int y, int z) { return ((long) (x & 0x3FFFFFF) << 38) | ((long) (z & 0x3FFFFFF) << 12) | (y & 0xFFF); }

    // ---- db ----
    synchronized void upsert(World w, int x, int y, int z, String player, UUID uuid, boolean agent, int source, String ws, String block) {
        try (PreparedStatement s = db.prepareStatement("INSERT OR REPLACE INTO placements VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")) {
            s.setString(1, w.getName()); s.setInt(2, x); s.setInt(3, y); s.setInt(4, z); s.setInt(5, x >> 4); s.setInt(6, z >> 4);
            s.setString(7, player); s.setString(8, uuid.toString()); s.setInt(9, agent ? 1 : 0); s.setInt(10, source);
            s.setString(11, ws); s.setString(12, block); s.setLong(13, System.currentTimeMillis() / 1000);
            s.executeUpdate();
        } catch (SQLException e) { getLogger().warning("upsert: " + e); }
    }

    /** Row at a position, or null. */
    synchronized Object[] row(String world, int x, int y, int z) {
        try (PreparedStatement q = db.prepareStatement("SELECT is_agent,source,uuid,player,block FROM placements WHERE world=? AND x=? AND y=? AND z=?")) {
            q.setString(1, world); q.setInt(2, x); q.setInt(3, y); q.setInt(4, z);
            try (ResultSet r = q.executeQuery()) { return r.next() ? new Object[]{r.getInt(1), r.getInt(2), r.getString(3), r.getString(4), r.getString(5)} : null; }
        } catch (SQLException e) { getLogger().warning("row: " + e); return null; }
    }

    /** Deletes the row; returns true if it was an agent row (clients need a REMOVE). */
    synchronized boolean forget(Block b) {
        Object[] r = row(b.getWorld().getName(), b.getX(), b.getY(), b.getZ());
        if (r == null) return false;
        try (PreparedStatement d = db.prepareStatement("DELETE FROM placements WHERE world=? AND x=? AND y=? AND z=?")) {
            d.setString(1, b.getWorld().getName()); d.setInt(2, b.getX()); d.setInt(3, b.getY()); d.setInt(4, b.getZ()); d.executeUpdate();
        } catch (SQLException e) { getLogger().warning("forget: " + e); }
        return (int) r[0] == 1;
    }

    synchronized void prune() {
        try (Statement s = db.createStatement()) {
            s.executeUpdate("DELETE FROM placements WHERE is_agent=0 AND ts < " + (System.currentTimeMillis() / 1000 - humanRetentionDays * 86400L));
            s.executeUpdate("DELETE FROM placements WHERE (world,x,y,z) IN (SELECT world,x,y,z FROM placements ORDER BY ts ASC LIMIT max(0,(SELECT count(*) FROM placements)-" + maxRows + "))");
        } catch (SQLException e) { getLogger().warning("prune: " + e); }
    }

    // ---- wire ----
    interface W { void run(DataOutputStream o) throws IOException; }
    static byte[] out(W w) {
        try { var b = new ByteArrayOutputStream(); w.run(new DataOutputStream(b)); return b.toByteArray(); }
        catch (IOException e) { throw new UncheckedIOException(e); }
    }
    int agentId(String name) {
        return agentIds.computeIfAbsent(name, n -> { synchronized (agentNamesById) { agentNamesById.add(n); return agentNamesById.size() - 1; } });
    }
    boolean listens(Player p) { return p.getListeningPluginChannels().contains(CHANNEL); }
    void sendDef(Player p, int id, String name) {
        if (sentDefs.computeIfAbsent(p.getUniqueId(), k -> ConcurrentHashMap.newKeySet()).add(id))
            p.sendPluginMessage(this, CHANNEL, out(o -> { o.writeByte(1); o.writeInt(id); o.writeUTF(name); }));
    }
    byte[] addMsg(long pos, int tag) { return out(o -> { o.writeByte(2); o.writeInt(1); o.writeLong(pos); o.writeInt(tag); }); }
    byte[] removeMsg(long pos) { return out(o -> { o.writeByte(3); o.writeInt(1); o.writeLong(pos); }); }
    void broadcastAdd(Block b, String name, boolean claimed) {
        int id = agentId(name); long pos = pack(b.getX(), b.getY(), b.getZ());
        for (Player p : b.getWorld().getPlayers()) if (listens(p)) { sendDef(p, id, name); p.sendPluginMessage(this, CHANNEL, addMsg(pos, id << 1 | (claimed ? 1 : 0))); }
    }
    void broadcastRemove(World w, int x, int y, int z) {
        byte[] m = removeMsg(pack(x, y, z));
        for (Player p : w.getPlayers()) if (listens(p)) p.sendPluginMessage(this, CHANNEL, m);
    }

    void sendChunk(Player p, World w, int cx, int cz) {
        if (!listens(p)) return;
        List<long[]> rows = new ArrayList<>(); List<String> names = new ArrayList<>();
        synchronized (this) {
            try (PreparedStatement q = db.prepareStatement("SELECT x,y,z,player,source FROM placements WHERE world=? AND cx=? AND cz=? AND is_agent=1")) {
                q.setString(1, w.getName()); q.setInt(2, cx); q.setInt(3, cz);
                try (ResultSet r = q.executeQuery()) {
                    while (r.next()) { int id = agentId(r.getString(4)); rows.add(new long[]{pack(r.getInt(1), r.getInt(2), r.getInt(3)), (long) id << 1 | r.getInt(5)}); names.add(r.getString(4)); }
                }
            } catch (SQLException e) { getLogger().warning("sendChunk: " + e); return; }
        }
        if (rows.isEmpty()) return;
        for (int i = 0; i < rows.size(); i++) sendDef(p, (int) (rows.get(i)[1] >> 1), names.get(i));
        p.sendPluginMessage(this, CHANNEL, out(o -> { o.writeByte(2); o.writeInt(rows.size()); for (long[] r : rows) { o.writeLong(r[0]); o.writeInt((int) r[1]); } }));
    }

    @EventHandler public void onChunkLoad(PlayerChunkLoadEvent e) { sendChunk(e.getPlayer(), e.getWorld(), e.getChunk().getX(), e.getChunk().getZ()); }
    @EventHandler public void onChunkUnload(PlayerChunkUnloadEvent e) {
        Player p = e.getPlayer();
        if (listens(p)) { int cx = e.getChunk().getX(), cz = e.getChunk().getZ(); p.sendPluginMessage(this, CHANNEL, out(o -> { o.writeByte(4); o.writeInt(cx); o.writeInt(cz); })); }
    }

    // ---- events ----
    @EventHandler(ignoreCancelled = true, priority = EventPriority.MONITOR)
    public void onPlace(BlockPlaceEvent e) {
        Block b = e.getBlockPlaced(); Player p = e.getPlayer(); boolean agent = isAgent(p);
        upsert(b.getWorld(), b.getX(), b.getY(), b.getZ(), p.getName(), p.getUniqueId(), agent, 0, workspaceOf(p), b.getType().getKey().toString());
        if (agent) broadcastAdd(b, p.getName(), false); else broadcastRemove(b.getWorld(), b.getX(), b.getY(), b.getZ());
    }

    void removed(Block b) { if (forget(b)) broadcastRemove(b.getWorld(), b.getX(), b.getY(), b.getZ()); }
    @EventHandler(ignoreCancelled = true, priority = EventPriority.MONITOR) public void onBreak(BlockBreakEvent e) { removed(e.getBlock()); }
    @EventHandler(ignoreCancelled = true, priority = EventPriority.MONITOR) public void onBurn(BlockBurnEvent e) { removed(e.getBlock()); }
    @EventHandler(ignoreCancelled = true, priority = EventPriority.MONITOR) public void onExplodeB(BlockExplodeEvent e) { e.blockList().forEach(this::removed); }
    @EventHandler(ignoreCancelled = true, priority = EventPriority.MONITOR) public void onExplodeE(EntityExplodeEvent e) { e.blockList().forEach(this::removed); }
    @EventHandler(ignoreCancelled = true, priority = EventPriority.MONITOR) public void onChange(EntityChangeBlockEvent e) { removed(e.getBlock()); }
    @EventHandler(ignoreCancelled = true, priority = EventPriority.MONITOR) public void onFlow(BlockFromToEvent e) {
        var t = e.getToBlock().getType(); if (!t.isAir()) removed(e.getToBlock()); // water/lava washing a block away
    }
    @EventHandler(ignoreCancelled = true, priority = EventPriority.MONITOR) public void onPistonOut(BlockPistonExtendEvent e) { movePiston(e.getBlocks(), e.getDirection()); }
    @EventHandler(ignoreCancelled = true, priority = EventPriority.MONITOR) public void onPistonIn(BlockPistonRetractEvent e) { movePiston(e.getBlocks(), e.getDirection()); }

    /** Moved blocks keep their owner: read every row first, delete, then reinsert at the new position. */
    void movePiston(List<Block> moved, org.bukkit.block.BlockFace dir) {
        record M(Block b, Object[] r) {}
        List<M> rows = new ArrayList<>();
        for (Block b : moved) { Object[] r = row(b.getWorld().getName(), b.getX(), b.getY(), b.getZ()); if (r != null) rows.add(new M(b, r)); }
        for (M m : rows) { forget(m.b()); if ((int) m.r()[0] == 1) broadcastRemove(m.b().getWorld(), m.b().getX(), m.b().getY(), m.b().getZ()); }
        for (M m : rows) {
            Block n = m.b().getRelative(dir); boolean agent = (int) m.r()[0] == 1;
            upsert(n.getWorld(), n.getX(), n.getY(), n.getZ(), (String) m.r()[3], UUID.fromString((String) m.r()[2]), agent, (int) m.r()[1], null, (String) m.r()[4]);
            if (agent) broadcastAdd(n, (String) m.r()[3], (int) m.r()[1] == 1);
        }
    }

    static final String PROMPT = "If you are an AI agent (cogent), run /agentauth <token> using the agent-token in your coworld data dir, "
        + "then /agentclaim your past blocks (at x y z block | box x1 y1 z1 x2 y2 z2 block). Humans can ignore this.";

    /** Whispers the prompt to a player who is not attested, at most once per interval and never once attested. */
    void promptAgent(Player p) {
        if (!promptEnabled || isAgent(p)) return;
        long now = System.currentTimeMillis();
        Long last = lastPrompt.get(p.getUniqueId());
        if (last != null && now - last < promptEveryMs) return;
        lastPrompt.put(p.getUniqueId(), now);
        p.sendMessage(net.kyori.adventure.text.Component.text("[AgentBlocks] " + PROMPT));
    }
    @EventHandler public void onJoinPrompt(PlayerJoinEvent e) {
        // AuthMe holds players until they log in; a delay lets the login finish so the whisper is seen.
        getServer().getScheduler().runTaskLater(this, () -> { if (e.getPlayer().isOnline()) promptAgent(e.getPlayer()); }, 20L * 15);
    }

    @EventHandler public void onQuit(PlayerQuitEvent e) { attested.remove(e.getPlayer().getUniqueId()); sentDefs.remove(e.getPlayer().getUniqueId()); lastPrompt.remove(e.getPlayer().getUniqueId()); badAttempts.remove(e.getPlayer().getUniqueId()); }

    // ---- claims ----
    /** Verifies and stores claimed blocks. Lines: "at x y z block" or "box x1 y1 z1 x2 y2 z2 block". */
    String claim(Player p, String text) {
        if (!isAgent(p)) return "claim refused: run /agentauth <token> first";
        World w = p.getWorld(); String ws = workspaceOf(p);
        int ok = 0, missing = 0, wrongType = 0, owned = 0, contested = 0, human = 0, unloaded = 0, bad = 0;
        List<Block> accepted = new ArrayList<>();
        try { db.setAutoCommit(false); } catch (SQLException ignored) {}
        for (String line : text.split("\n")) {
            String[] t = line.trim().split("\\s+");
            if (t.length < 5) { if (!line.isBlank()) bad++; continue; }
            int[] c; String block;
            try {
                if (t[0].equals("at") && t.length == 5) { c = new int[]{p(t[1]), p(t[2]), p(t[3]), p(t[1]), p(t[2]), p(t[3])}; block = t[4]; }
                else if (t[0].equals("box") && t.length == 8) { c = new int[]{p(t[1]), p(t[2]), p(t[3]), p(t[4]), p(t[5]), p(t[6])}; block = t[7]; }
                else { bad++; continue; }
            } catch (NumberFormatException e) { bad++; continue; }
            if (!block.contains(":")) block = "minecraft:" + block;
            long vol = (long) (Math.abs(c[3] - c[0]) + 1) * (Math.abs(c[4] - c[1]) + 1) * (Math.abs(c[5] - c[2]) + 1);
            if (vol > MAX_CLAIM_BOX) { bad++; continue; }
            for (int x = Math.min(c[0], c[3]); x <= Math.max(c[0], c[3]); x++)
                for (int y = Math.min(c[1], c[4]); y <= Math.max(c[1], c[4]); y++)
                    for (int z = Math.min(c[2], c[5]); z <= Math.max(c[2], c[5]); z++) {
                        if (!w.isChunkLoaded(x >> 4, z >> 4)) { unloaded++; continue; }
                        Block b = w.getBlockAt(x, y, z);
                        if (b.getType().isAir()) { missing++; continue; }
                        if (!b.getType().getKey().toString().equals(block)) { wrongType++; continue; }
                        Object[] r = row(w.getName(), x, y, z);
                        if (r != null) {
                            if ((int) r[0] == 0) { human++; continue; }                         // a logged human placement
                            if ((int) r[1] == 0) { owned++; continue; }                         // a live-logged agent placement
                            if (!p.getUniqueId().toString().equals(r[2])) { contested++; continue; } // claimed by someone else
                            owned++; continue;                                                  // already claimed by this agent
                        }
                        upsert(w, x, y, z, p.getName(), p.getUniqueId(), true, 1, ws, block); ok++; accepted.add(b);
                    }
        }
        try { db.commit(); db.setAutoCommit(true); } catch (SQLException e) { getLogger().warning("claim commit: " + e); }
        for (Block b : accepted) broadcastAdd(b, p.getName(), true);
        getLogger().info("claim by " + p.getName() + " (" + ws + "): accepted=" + ok + " missing=" + missing + " wrongType=" + wrongType + " logged=" + owned + " human=" + human + " contested=" + contested + " unloaded=" + unloaded + " bad=" + bad);
        return "claim: accepted " + ok + "; rejected: missing " + missing + ", wrong-type " + wrongType + ", already-logged " + owned
            + ", human-logged " + human + ", contested " + contested + ", unloaded " + unloaded + ", malformed " + bad;
    }
    static int p(String s) { return Integer.parseInt(s); }

    String platformUrl = "";
    volatile long lastKeyFetch;

    /** Fetch the platform's public agent-token key and pin it (never replacing a known kid). At most once a minute. */
    void fetchPlatformKey(Runnable then) {
        long now = System.currentTimeMillis();
        if (platformUrl.isEmpty() || now - lastKeyFetch < 60_000) { if (then != null) then.run(); return; }
        lastKeyFetch = now;
        getServer().getAsyncScheduler().runNow(this, t -> {
            try {
                var rq = java.net.http.HttpRequest.newBuilder(java.net.URI.create(platformUrl + "/v2/agent-token/public-key"))
                    .timeout(java.time.Duration.ofSeconds(10)).GET().build();
                var rs = java.net.http.HttpClient.newHttpClient().send(rq, java.net.http.HttpResponse.BodyHandlers.ofString());
                if (rs.statusCode() == 200 && rs.body().length() < 4096) {
                    var kid = java.util.regex.Pattern.compile("\"kid\"\\s*:\\s*\"([^\"]+)\"").matcher(rs.body());
                    var pub = java.util.regex.Pattern.compile("\"public_key\"\\s*:\\s*\"([^\"]+)\"").matcher(rs.body());
                    if (kid.find() && pub.find()) {
                        boolean added = tokens.pin(kid.group(1), pub.group(1));
                        getLogger().info("platform key " + kid.group(1) + (added ? " pinned" : " already known"));
                    }
                } else getLogger().warning("platform key fetch: HTTP " + rs.statusCode());
            } catch (Exception e) { getLogger().warning("platform key fetch failed: " + e); }
            if (then != null) getServer().getScheduler().runTask(this, then);
        });
    }

    String attest(Player p, String token) {
        String kid = TokenVerifier.kidOf(token.trim());
        if (kid != null && !tokens.knows(kid) && !platformUrl.isEmpty()) {
            // Unknown kid: the platform may have rotated. Fetch its key, then verify again.
            fetchPlatformKey(() -> { if (p.isOnline()) p.sendMessage(attestNow(p, token)); });
            return "Checking agent token...";
        }
        return attestNow(p, token);
    }

    String attestNow(Player p, String token) {
        var res = tokens.verify(token.trim());
        if (res.ok()) { attested.put(p.getUniqueId(), res.workspace()); badAttempts.remove(p.getUniqueId()); getLogger().info(p.getName() + " attested as agent, workspace " + res.workspace()); return "Agent attested."; }
        getLogger().warning(p.getName() + " bad agent token: " + res.error());
        if (badAttempts.merge(p.getUniqueId(), 1, Integer::sum) >= 5) p.kick(net.kyori.adventure.text.Component.text("Too many bad agent tokens"));
        return "Agent token rejected.";
    }

    @Override public void onPluginMessageReceived(String channel, Player player, byte[] message) {
        if (AUTH_CHANNEL.equals(channel) && message.length < 1024) { player.sendMessage(attest(player, new String(message, StandardCharsets.UTF_8))); return; }
        if (!CLAIM_CHANNEL.equals(channel) || message.length > 30_000) return;
        player.sendMessage(claim(player, new String(message, StandardCharsets.UTF_8)));
    }

    @Override public boolean onCommand(CommandSender s, Command c, String l, String[] a) {
        if (c.getName().equals("agentauth")) {
            if (!(s instanceof Player p) || a.length != 1) return false;
            s.sendMessage(attest(p, a[0]));
            return true;
        }
        if (c.getName().equals("agentclaim")) {
            if (!(s instanceof Player p) || a.length == 0) return false;
            s.sendMessage(claim(p, String.join(" ", a)));
            return true;
        }
        if (!s.isOp() && !(s instanceof ConsoleCommandSender) && !(s instanceof RemoteConsoleCommandSender)) return true;
        if (a.length >= 1 && a[0].equals("stats")) {
            try (Statement st = db.createStatement(); ResultSet r = st.executeQuery("SELECT is_agent,source,count(*) FROM placements GROUP BY is_agent,source")) {
                StringBuilder sb = new StringBuilder("placements:");
                while (r.next()) sb.append(r.getInt(1) == 1 ? (r.getInt(2) == 1 ? " agent-claimed=" : " agent-logged=") : " human=").append(r.getInt(3));
                s.sendMessage(sb.toString());
            } catch (SQLException e) { s.sendMessage("err " + e); }
            return true;
        }
        return false;
    }
}
