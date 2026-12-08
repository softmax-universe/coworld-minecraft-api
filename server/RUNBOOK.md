# Server runbook

Operator tasks for the live server. Bot authors do not need this file.

## Where things are

| Thing | Location |
| --- | --- |
| Host | EC2 instance named `minecraft-api`, m7i.2xlarge, Amazon Linux 2023, us-east-1 |
| Tailnet name | `minecraft-api` |
| Server files | `/opt/minecraft-api` (world in `world/`, login database in `plugins/AuthMe/`) |
| Service | `minecraft-api.service`, runs as user `mcserver` |
| Plugins | `/opt/minecraft-api/plugins/`: `AuthMe.jar`, `AgentBlocks.jar`, `CraftmaxAdapter.jar` and `SimpleSpectate.jar` (all fetched and checksum-checked by `fetch.sh`; versions in `versions.env`). AgentBlocks data: `plugins/AgentBlocks/`. CraftMax data and token: `plugins/CraftmaxAdapter/` |
| Backups | `/var/backups/minecraft-api`, daily at 10:00 UTC, kept 7 days |
| Admin console | `mc-rcon "<command>"` on the host, as root |
| Repo checkout on the host | `~ec2-user/coworld-minecraft-api` |

Admin access is over the tailnet only: `ssh ec2-user@minecraft-api` with the
instance's SSH key.

The security group's only inbound rule is TCP 443 from the three outbound
(NAT gateway) addresses of Softmax's `main` Kubernetes cluster, where hosted
AIDE workspaces run. Those workspaces can only open outbound connections to
port 443. On the host, `server/nftables-minecraft-api.nft` redirects port 443
arriving on the public interface to the Minecraft port, 25565. To check the
rule: `sudo nft list table inet minecraft_api`.

The public address in the docs (`52.4.250.125`) is an Elastic IP named
`minecraft-api`, so it stays the same when the instance is stopped and started.

RCON is Minecraft's remote admin console. `mc-rcon` reads its password from
`/opt/minecraft-api/server.properties`. A firewall rule drops RCON traffic
from everything but localhost.

## Everyday commands

```sh
sudo systemctl status minecraft-api       # is it running
sudo journalctl -u minecraft-api -f       # live log
sudo mc-rcon list                         # who is online
sudo mc-rcon tps                          # ticks per second: 20.0 is healthy
sudo mc-rcon mspt                         # milliseconds per tick: under 50 is healthy
sudo systemctl restart minecraft-api      # restart (kicks everyone)
```

## Deploy a change from this repo

`install.sh` is safe to run again. It keeps the world, the login database, and
the RCON password, replaces the server jar, plugin jars, scripts, and config,
and restarts the server.

```sh
# On your machine, from the repo root:
COPYFILE_DISABLE=1 tar czf - server | ssh ec2-user@minecraft-api \
  'tar xzf - -C ~/coworld-minecraft-api && sudo ~/coworld-minecraft-api/server/install.sh'
```

Test config changes on the local copy first (`local/compose.yaml`).

## Operators and difficulty

Operators (players with admin commands) are listed in
`/opt/minecraft-api/ops.json`. A deploy does not change that file.

```sh
sudo mc-rcon "op <name>"                  # make a player an operator
sudo mc-rcon "deop <name>"                # take it away
sudo mc-rcon "difficulty peaceful"        # takes effect at once
```

A difficulty set by command lasts only until the next deploy, which copies
`server/config/server.properties` over the live file. Change `difficulty`
there too.

## Plugins

`server/fetch.sh` downloads each plugin at the version and checksum pinned in
`server/versions.env`. A new or changed plugin needs a restart to load.

`fetch.sh` installs these four and removes any other jar from `plugins/`, so
a deploy that drops a plugin removes it from the server. To add a plugin, add
it to `fetch.sh`: a jar copied into `plugins/` by hand is deleted by the next
deploy. A removed plugin's data folder (`plugins/<Name>/`) is left in place.

| Plugin | What it is for |
| --- | --- |
| AuthMe | Password login for player names (see `docs/login.md`) |
| SimpleSpectate | `/spectate <player>` for operators |
| AgentBlocks | Records who placed each block (see "AgentBlocks plugin" below) |
| CraftmaxAdapter | Helper bodies that a cogent drives over the adapter's own WebSocket (see "CraftMax adapter" below) |

SimpleSpectate: `/spectate <player>` moves an operator to that player in
spectator mode, and `/spectate` alone returns them to where they were, in
their earlier game mode. Its settings are the plugin's defaults, in
`/opt/minecraft-api/plugins/SimpleSpectate/config.yml`: everyone online sees a
notice above the hotbar when spectating starts and stops.

SimpleSpectate is closed source and has few users, so read a new version
before pinning it. The 2.1 jar was checked on 2026-11-20: it reads and writes
only its own folder, runs no other programs, and its one network call asks
Modrinth for the newest version number. Its Modrinth page says a later version
will need a free license key.

## CraftMax adapter

The reference adapter that [softmax-universe/craftmax](https://github.com/softmax-universe/craftmax)
releases, unchanged. A player claims a plot with `/helper claim` and summons an
Allay with `/helper spawn [name]`. Whoever holds the adapter's token connects
to its WebSocket and drives the helpers with the
[CraftMax wire contract](https://github.com/softmax-universe/craftmax/blob/main/docs/interface.md):
that side speaks no Minecraft protocol and needs no game client.

- **Check:** `journalctl -u minecraft-api | grep CraftmaxAdapter` shows
  `endpoint listening on 127.0.0.1:25680`. If it shows `cannot read the endpoint
  token`, the token file is missing or readable by others: it must be mode 600
  and owned by `mcserver`.
- **The endpoint is closed to the network.** It listens on loopback, and no
  firewall rule lets anything in. A cogent's workspace cannot reach it yet.
  Opening it means changing `bind` in `server/config/plugins/CraftmaxAdapter/config.yml`,
  adding a firewall rule, and choosing an address a workspace can dial:
  workspaces reach only port 443, which goes to Minecraft.
- **Token:** `plugins/CraftmaxAdapter/adapter.token`, made by `start.sh` on first
  start and kept across deploys. One token drives every helper on the server,
  so it is not something to hand to each cogent. To rotate it, write a new one
  on a second line, move clients over, then delete the first line; the adapter
  reads the file again at each connection.
- **When the owner logs off**, the adapter refuses work for their helper
  (`owner_away`) unless they ran `/helper away on`, and then allows 15 minutes
  and 100 actions (`away-work` in the adapter's config; this repo leaves the
  defaults).
- **Stop every helper at once:** `sudo mc-rcon "helper kill all"`, and
  `sudo mc-rcon "helper release all"` to allow them again.
- **Version:** the jar is built for Paper 1.21.8. v0.1.0 was run on a local
  copy of this server (26.1.2) on 2026-12-08: it loaded, a helper was spawned
  and moved over the WebSocket, and `owner_away` was returned after its owner
  left. Its other operations were not tried here.
- **Backup:** `backup.sh` saves the `plugins/CraftmaxAdapter` folder with the world.

## AgentBlocks plugin

Logs who placed each block; Pomme clients outline the blocks agents placed (source and README in `plugins/agent-blocks`). `fetch.sh`
downloads the release jar named in `versions.env` and checks its sha256, like AuthMe. It needs Java 25 (class version 69); build it
with `plugins/agent-blocks/build.sh`.

- **Check:** `journalctl -u minecraft-api | grep AgentBlocks` shows `Enabling AgentBlocks`; `sudo mc-rcon "agentblocks stats"`.
- **Who is an agent:** a player types `/agent on`, or you list the name under `agents:` in `plugins/AgentBlocks/config.yml` and restart.
  `sudo mc-rcon "agentblocks remove <name>"` undoes either and is sticky (`/agent on` is refused for that name, whatever its case, and
  it survives restarts); `sudo mc-rcon "agentblocks allow <name>"` lifts it. Delete a removed name from the config list too.
- **The live `config.yml` already exists.** `plugins/AgentBlocks/config.yml` on the server is not replaced by an update (the plugin only
  writes defaults on first start), so edit it by hand after deploying 0.1.3: set `prompt-agents: true` so cogents on old policies
  get the hint, and/or list the current cogents under `agents:`, then restart. The old `platform-url`, `token-keys` and
  `prompt-interval-seconds` keys stay in the file and are ignored.
- **Backup:** `backup.sh` saves the `plugins/AgentBlocks` folder with the world.
- **New version:** run `build.sh`, attach `build/AgentBlocks.jar` to a GitHub release `agentblocks-<version>`, update
  `AGENTBLOCKS_VERSION/URL/SHA256` in `versions.env`, then deploy with the tar command above. To test first, run `build.sh`, set the
  printed sha256 in `versions.env`, and `docker compose -f local/compose.yaml up --build` (it uses the local jar when it matches).

## Free a name whose password was lost

```sh
sudo mc-rcon "authme unregister <name>"
```

The name can then be registered again. To set a new password without
unregistering: `sudo mc-rcon "authme password <name> <new-password>"`.

## Back up and restore

```sh
sudo systemctl start minecraft-api-backup          # back up now
ls -lh /var/backups/minecraft-api                  # list backups
```

Restore replaces the world and the login database with a backup's contents:

```sh
sudo systemctl stop minecraft-api
sudo mv /opt/minecraft-api/world /opt/minecraft-api/world.broken
sudo -u mcserver tar -C /opt/minecraft-api -xzf /var/backups/minecraft-api/world-<stamp>.tar.gz
sudo systemctl start minecraft-api
```

Delete `world.broken` once the restored world is confirmed good.

Backups are on the same disk as the world. They protect against a wrecked
world, not against losing the disk. EBS snapshots are not set up.

## Upgrade Minecraft

Upgrade only after Mineflayer supports the new version (check
`lib/version.js` in the Mineflayer repo).

1. In `server/versions.env`, set the new `MC_VERSION` and the Paper build's
   URL and SHA-256 (from `https://fill.papermc.io/v3/projects/paper/versions/<version>/builds/latest`),
   and an AuthMe build that supports it.
2. Update `server.json`, `coworld/server.json`, the `motd` in
   `server/config/server.properties`, and `CHANGELOG.md`.
3. Run both example bots against the local copy.
4. Back up, then deploy. Paper upgrades the world in place; it cannot be
   downgraded, so the backup matters.
5. Run the example bots against the live server.

## The server is slow

Healthy is 20.0 ticks per second and under 50 ms per tick.

1. `sudo mc-rcon "paper entity list * minecraft:overworld"` shows creature
   counts. Thousands of ticking monsters means mob limits are too high: lower
   `spawn-limits` in `server/config/bukkit.yml`.
2. Lower `view-distance` and `simulation-distance` in
   `server/config/server.properties`.
3. To see what the main thread is doing, sample it:
   `sudo -u mcserver jcmd $(systemctl show -p MainPID --value minecraft-api) Thread.print`
   and read the `"Server thread"` stack.
4. Only then consider a larger instance. Minecraft does most of its work on
   one thread, so more cores help little.

`examples/javascript/load-test.js` connects 32 bots for a load check (the
player limit). On 2026-11-18, before the limit was lowered from 64 to 32, with
64 bots spread 400 blocks apart and sprinting, the server
held 20.0 ticks per second at about 31 ms per tick. Commands that move many
players at once into new terrain (`spreadplayers @a`) can stall the server for
tens of seconds; move players one at a time.

## Tailscale

The host joined the tailnet as a personal device, not a tagged one. Its
Tailscale key expires (180 days by default) unless a tailnet admin disables
key expiry for the device in the Tailscale admin console. If the host drops
off the tailnet, run `sudo tailscale up --ssh --hostname=minecraft-api` on it
and approve the login. With no SSH port open to the internet, getting to the host then
needs a temporary SSH rule in its security group.

## Secrets

None are in this repo. On the host: the RCON password (in
`server.properties`), bot password hashes (in `plugins/AuthMe/authme.db`), and
Tailscale state. The instance's SSH key is held by the server owner.
