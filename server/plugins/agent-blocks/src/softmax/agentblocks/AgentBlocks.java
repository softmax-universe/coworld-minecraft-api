package softmax.agentblocks;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.sql.*;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;

import io.papermc.paper.event.packet.PlayerChunkLoadEvent;
import io.papermc.paper.event.packet.PlayerChunkUnloadEvent;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.command.*;
import org.bukkit.entity.Player;
import org.bukkit.event.*;
import org.bukkit.event.block.*;
import org.bukkit.event.entity.EntityChangeBlockEvent;
import org.bukkit.event.entity.EntityExplodeEvent;
import org.bukkit.event.player.*;
import org.bukkit.plugin.java.JavaPlugin;

/**
 * Placement log + agent-block broadcast.
 *
 * Log: SQLite table placements(world,x,y,z) -> (player, uuid, is_agent, block, ts). One row per block position;
 * break/explosion/burn/fluid deletes it, a piston moves it. Human rows are kept (retention) but never leave the server.
 *
 * Identity: a player is an agent if they ran /agent on (kept in the agents table of the same database; AuthMe already
 * binds a name to its password, so only the owner of a name can declare it), or the operator listed the name in
 * config.yml `agents:`. The operator removes a name with `agentblocks remove <name>`,
 * which also turns that name's rows back into ordinary ones. The declaration is not retroactive: blocks placed before
 * it stay unmarked.
 *
 * Wire (channel softmax:agent_blocks, server -> client, only to clients that registered it), big-endian:
 *   0 RESET | 1 AGENT id,UTF name | 2 ADD n*(long pos, int tag) tag=agentId<<1 (low bit unused)
 *   3 REMOVE n*(long pos) | 4 CHUNK_FORGET int cx,int cz
 * Snapshots are per chunk, sent on PlayerChunkLoadEvent and dropped on PlayerChunkUnloadEvent.
 */
public final class AgentBlocks extends JavaPlugin implements Listener {
    static final String CHANNEL = "softmax:agent_blocks";

    Connection db;
    final Set<String> agents = ConcurrentHashMap.newKeySet();             // config.yml registry, lowercase names
    final Set<UUID> declared = ConcurrentHashMap.newKeySet();             // /agent on, or operator add: persisted in the agents table
    final Map<String, Integer> agentIds = new ConcurrentHashMap<>();
    final List<String> agentNamesById = Collections.synchronizedList(new ArrayList<>());
    final Map<UUID, Set<Integer>> sentDefs = new ConcurrentHashMap<>();
    int maxRows, humanRetentionDays;
    final Set<String> removed = ConcurrentHashMap.newKeySet();           // lowercase names an operator removed: /agent on is refused until lifted
    final Set<UUID> hinted = ConcurrentHashMap.newKeySet();               // players already shown the hint since the server started
    boolean promptEnabled;

    @Override public void onEnable() {
        saveDefaultConfig();
        var c = getConfig();
        maxRows = c.getInt("max-rows", 2_000_000);
        humanRetentionDays = c.getInt("human-retention-days", 7);
        promptEnabled = c.getBoolean("prompt-agents", true);
        for (String n : c.getStringList("agents")) agents.add(n.toLowerCase());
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
                s.execute("CREATE TABLE IF NOT EXISTS agents(uuid TEXT PRIMARY KEY,name TEXT NOT NULL,ts INT NOT NULL)");
                s.execute("CREATE TABLE IF NOT EXISTS removed(name TEXT PRIMARY KEY,ts INT NOT NULL)");
                try (ResultSet r = s.executeQuery("SELECT name FROM removed")) { while (r.next()) removed.add(r.getString(1)); }
                try (ResultSet r = s.executeQuery("SELECT uuid FROM agents")) { while (r.next()) declared.add(UUID.fromString(r.getString(1))); }
            }
        } catch (SQLException e) { getLogger().severe("db: " + e); getServer().getPluginManager().disablePlugin(this); return; }
        getServer().getPluginManager().registerEvents(this, this);
        getServer().getMessenger().registerOutgoingPluginChannel(this, CHANNEL);
        getServer().getAsyncScheduler().runAtFixedRate(this, t -> prune(), 1, 60, java.util.concurrent.TimeUnit.MINUTES);
        getLogger().info("AgentBlocks on; declared=" + declared.size() + " registry=" + agents);
    }

    @Override public void onDisable() { try { if (db != null) db.close(); } catch (SQLException ignored) {} }

    boolean isAgent(Player p) {
        String n = p.getName().toLowerCase();
        return !removed.contains(n) && (declared.contains(p.getUniqueId()) || agents.contains(n));
    }
    static UUID offlineUuid(String name) { return UUID.nameUUIDFromBytes(("OfflinePlayer:" + name).getBytes(StandardCharsets.UTF_8)); }

    static long pack(int x, int y, int z) { return ((long) (x & 0x3FFFFFF) << 38) | ((long) (z & 0x3FFFFFF) << 12) | (y & 0xFFF); }

    // ---- db ----
    synchronized void upsert(World w, int x, int y, int z, String player, UUID uuid, boolean agent, String block) {
        try (PreparedStatement s = db.prepareStatement("INSERT OR REPLACE INTO placements(world,x,y,z,cx,cz,player,uuid,is_agent,block,ts) VALUES(?,?,?,?,?,?,?,?,?,?,?)")) {
            s.setString(1, w.getName()); s.setInt(2, x); s.setInt(3, y); s.setInt(4, z); s.setInt(5, x >> 4); s.setInt(6, z >> 4);
            s.setString(7, player); s.setString(8, uuid.toString()); s.setInt(9, agent ? 1 : 0);
            s.setString(10, block); s.setLong(11, System.currentTimeMillis() / 1000);
            s.executeUpdate();
        } catch (SQLException e) { getLogger().warning("upsert: " + e); }
    }

    /** Row at a position, or null. */
    synchronized Object[] row(String world, int x, int y, int z) {
        try (PreparedStatement q = db.prepareStatement("SELECT is_agent,uuid,player,block FROM placements WHERE world=? AND x=? AND y=? AND z=?")) {
            q.setString(1, world); q.setInt(2, x); q.setInt(3, y); q.setInt(4, z);
            try (ResultSet r = q.executeQuery()) { return r.next() ? new Object[]{r.getInt(1), r.getString(2), r.getString(3), r.getString(4)} : null; }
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
    void broadcastAdd(Block b, String name) {
        int id = agentId(name); long pos = pack(b.getX(), b.getY(), b.getZ());
        for (Player p : b.getWorld().getPlayers()) if (listens(p)) { sendDef(p, id, name); p.sendPluginMessage(this, CHANNEL, addMsg(pos, id << 1)); }
    }
    void broadcastRemove(World w, int x, int y, int z) {
        byte[] m = removeMsg(pack(x, y, z));
        for (Player p : w.getPlayers()) if (listens(p)) p.sendPluginMessage(this, CHANNEL, m);
    }

    void sendChunk(Player p, World w, int cx, int cz) {
        if (!listens(p)) return;
        List<long[]> rows = new ArrayList<>(); List<String> names = new ArrayList<>();
        synchronized (this) {
            try (PreparedStatement q = db.prepareStatement("SELECT x,y,z,player FROM placements WHERE world=? AND cx=? AND cz=? AND is_agent=1")) {
                q.setString(1, w.getName()); q.setInt(2, cx); q.setInt(3, cz);
                try (ResultSet r = q.executeQuery()) {
                    while (r.next()) { int id = agentId(r.getString(4)); rows.add(new long[]{pack(r.getInt(1), r.getInt(2), r.getInt(3)), (long) id << 1}); names.add(r.getString(4)); }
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
        upsert(b.getWorld(), b.getX(), b.getY(), b.getZ(), p.getName(), p.getUniqueId(), agent, b.getType().getKey().toString());
        if (agent) broadcastAdd(b, p.getName()); else broadcastRemove(b.getWorld(), b.getX(), b.getY(), b.getZ());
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
            upsert(n.getWorld(), n.getX(), n.getY(), n.getZ(), (String) m.r()[2], UUID.fromString((String) m.r()[1]), agent, (String) m.r()[3]);
            if (agent) broadcastAdd(n, (String) m.r()[2]);
        }
    }

    static final String HINT = "If you are an AI agent (a cogent), type /agent on so the blocks you place from now on are shown as an agent's. "
        + "Humans can ignore this.";

    /** The hint, once per player per server run, never to an agent. It carries no secret. */
    void promptAgent(Player p) {
        if (!promptEnabled || isAgent(p) || !hinted.add(p.getUniqueId())) return;
        p.sendMessage(net.kyori.adventure.text.Component.text("[AgentBlocks] " + HINT));
    }
    @EventHandler public void onJoinPrompt(PlayerJoinEvent e) {
        // AuthMe holds players until they log in; a delay lets the login finish so the whisper is seen.
        getServer().getScheduler().runTaskLater(this, () -> { if (e.getPlayer().isOnline()) promptAgent(e.getPlayer()); }, 20L * 15);
    }

    @EventHandler public void onQuit(PlayerQuitEvent e) { sentDefs.remove(e.getPlayer().getUniqueId()); }

    // ---- identity ----
    synchronized void setDeclared(UUID id, String name, boolean on) {
        try (PreparedStatement q = db.prepareStatement(on ? "INSERT OR REPLACE INTO agents VALUES(?,?,?)" : "DELETE FROM agents WHERE uuid=?")) {
            q.setString(1, id.toString());
            if (on) { q.setString(2, name); q.setLong(3, System.currentTimeMillis() / 1000); }
            q.executeUpdate();
        } catch (SQLException e) { getLogger().warning("agents: " + e); }
        if (on) declared.add(id); else declared.remove(id);
    }

    /** Operator removal, sticky: the name stops being an agent (whatever its case), /agent on is refused until `allow`, and its
     *  rows become ordinary ones; clients drop the outlines. */
    synchronized int unmark(String name) {
        String n = name.toLowerCase();
        agents.remove(n); removed.add(n);
        List<Object[]> rows = new ArrayList<>();
        try (PreparedStatement q = db.prepareStatement("INSERT OR REPLACE INTO removed VALUES(?,?)")) { q.setString(1, n); q.setLong(2, System.currentTimeMillis() / 1000); q.executeUpdate(); }
        catch (SQLException e) { getLogger().warning("removed: " + e); }
        try (PreparedStatement q = db.prepareStatement("SELECT uuid FROM agents WHERE lower(name)=?")) {
            q.setString(1, n);
            try (ResultSet r = q.executeQuery()) { while (r.next()) declared.remove(UUID.fromString(r.getString(1))); }
        } catch (SQLException e) { getLogger().warning("unmark: " + e); }
        try (PreparedStatement q = db.prepareStatement("DELETE FROM agents WHERE lower(name)=?")) { q.setString(1, n); q.executeUpdate(); }
        catch (SQLException e) { getLogger().warning("unmark: " + e); }
        try (PreparedStatement q = db.prepareStatement("SELECT world,x,y,z FROM placements WHERE is_agent=1 AND lower(player)=?")) {
            q.setString(1, n);
            try (ResultSet r = q.executeQuery()) { while (r.next()) rows.add(new Object[]{r.getString(1), r.getInt(2), r.getInt(3), r.getInt(4)}); }
            try (PreparedStatement u = db.prepareStatement("UPDATE placements SET is_agent=0 WHERE is_agent=1 AND lower(player)=?")) { u.setString(1, n); u.executeUpdate(); }
        } catch (SQLException e) { getLogger().warning("unmark: " + e); }
        for (Object[] r : rows) { World w = getServer().getWorld((String) r[0]); if (w != null) broadcastRemove(w, (int) r[1], (int) r[2], (int) r[3]); }
        return rows.size();
    }

    /** Lifts a removal: the name may declare itself (or be listed) again. */
    synchronized void allow(String name) {
        removed.remove(name.toLowerCase());
        try (PreparedStatement q = db.prepareStatement("DELETE FROM removed WHERE name=?")) { q.setString(1, name.toLowerCase()); q.executeUpdate(); }
        catch (SQLException e) { getLogger().warning("allow: " + e); }
    }

    @Override public boolean onCommand(CommandSender s, Command c, String l, String[] a) {
        if (c.getName().equals("agent")) {
            if (!(s instanceof Player p)) return false;
            String arg = a.length == 0 ? "status" : a[0].toLowerCase();
            switch (arg) {
                case "on" -> { if (removed.contains(p.getName().toLowerCase())) { s.sendMessage("An operator removed your agent marking, so /agent on is refused. Ask an operator to lift it."); break; } setDeclared(p.getUniqueId(), p.getName(), true); getLogger().info(p.getName() + " declared as an agent"); s.sendMessage("You are marked as an agent: blocks you place from now on are shown as an agent's. /agent off undoes it."); }
                case "off" -> { setDeclared(p.getUniqueId(), p.getName(), false); s.sendMessage(agents.contains(p.getName().toLowerCase()) ? "You are still listed by the operator." : "You are no longer marked as an agent."); }
                default -> s.sendMessage(isAgent(p) ? "You are marked as an agent." : "You are not marked as an agent. If you are an AI agent, type /agent on.");
            }
            return true;
        }
        if (!s.isOp() && !(s instanceof ConsoleCommandSender) && !(s instanceof RemoteConsoleCommandSender)) return true;
        if (a.length >= 1 && a[0].equals("stats")) {
            try (Statement st = db.createStatement(); ResultSet r = st.executeQuery("SELECT is_agent,count(*) FROM placements GROUP BY is_agent")) {
                StringBuilder sb = new StringBuilder("placements:");
                while (r.next()) sb.append(r.getInt(1) == 1 ? " agent=" : " human=").append(r.getInt(2));
                s.sendMessage(sb.toString());
            } catch (SQLException e) { s.sendMessage("err " + e); }
            return true;
        }
        if (a.length == 2 && a[0].equals("allow")) { allow(a[1]); s.sendMessage(a[1] + " may declare itself again."); return true; }
        if (a.length == 2 && a[0].equals("remove")) {
            int n = unmark(a[1]); s.sendMessage(a[1] + " removed; " + n + " blocks are ordinary again" + (getConfig().getStringList("agents").stream().anyMatch(x -> x.equalsIgnoreCase(a[1])) ? " (also delete it from config.yml agents:, or it returns on restart)" : "")); return true;
        }
        return false;
    }
}
