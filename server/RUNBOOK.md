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
Allay with `/helper spawn [name]`. Whoever holds the adapter's token (here,
the CraftMax gateway) connects to its WebSocket and drives the helpers with the
[CraftMax wire contract](https://github.com/softmax-universe/craftmax/blob/main/docs/interface.md):
that side speaks no Minecraft protocol and needs no game client.

- **Check:** `journalctl -u minecraft-api | grep CraftmaxAdapter` shows
  `endpoint listening on 127.0.0.1:25680`. If it shows `cannot read the endpoint
  token`, the token file is missing or readable by others: it must be mode 600
  and owned by `mcserver`.
- **The endpoint is closed to the network.** It listens on loopback. The one
  program that connects to it is the CraftMax gateway on this host (next
  section), which is how a cogent reaches its player's helper.
- **Token:** `plugins/CraftmaxAdapter/adapter.token`, made by `start.sh` on first
  start and kept across deploys. One token drives every helper on the server,
  so it is not something to hand to each cogent: the gateway holds it. To rotate
  it, write a new one on a second line, restart the gateway, then delete the
  first line; the adapter reads the file again at each connection, and the
  gateway reads the first line when it starts.
- **When the owner logs off**, the adapter refuses work for their helper
  (`owner_away`) unless they ran `/helper away on`, which it remembers. Then
  the helper may work for a week and a million actions per absence
  (`away-work` in `server/config/plugins/CraftmaxAdapter/config.yml`; the
  adapter's own defaults are 15 minutes and 100 actions).
- **Where a helper may go and build.** Anywhere, with its owner in the game
  or not: `enforce-claims: false` in the same file. The adapter's default
  holds a helper to its owner's 16 x 16 plot. `optional-acts` in that file
  turns on crafting, smelting, collecting, farming and area jobs, which the
  adapter ships off. Without `creative-helper` a helper breaks only a short
  list of blocks (dirt, stone, logs, planks and a few more) and refuses the
  rest as `unbreakable`.
- **Stop every helper at once:** `sudo mc-rcon "helper kill all"`, and
  `sudo mc-rcon "helper release all"` to allow them again.
- **Version:** the jar is built for Paper 1.21.8. v0.1.0 was run on a local
  copy of this server (26.1.2) on 2026-12-08: it loaded, a helper was spawned
  and moved over the WebSocket, and `owner_away` was returned after its owner
  left. Its other operations were not tried here.
- **Backup:** `backup.sh` saves the `plugins/CraftmaxAdapter` folder with the world.

## CraftMax gateway

The released `craftmax-gateway` binary, run by `server/run-connector.sh`
and `minecraft-api-craftmax.service`
as `mcserver`. The adapter takes one connection that drives every helper; the
gateway holds it. For each player who has linked a Softmax account and has a
helper, it also connects to that player's cogent workspace over the Softmax
relay, as an AIDE 2 app, and offers the cogent that player's helper and no
other. The cogent then moves the helper with the tools it is offered
(`mc_goto`, `mc_dig`, `mc_place` and the rest), whether or not the player is
in the game.

`server/install-connector.sh` downloads the connector release URL in
`versions.env`, verifies its SHA-256 before npm installation, and installs it
under `/opt/minecraft-api/craftmax-gateway/node_modules/`. A checksum mismatch
stops installation without changing the existing package or credentials. The
package contains the Connector, gateway, contract, and cogent guide; no source
checkout, copied modules, or hand-made SDK links are needed. Its dependencies
include the AIDE SDK (`@softmax-universe/aide`). Node.js 24 is required and
`install.sh` installs it. `run-connector.sh` points the package at the adapter's
files and keeps `links.json` and `text-ledger/` in the existing gateway directory,
outside node_modules, so upgrades preserve them. It also accepts explicit
`CRAFTMAX_ADAPTER_DIR`, `CRAFTMAX_LINKS`, and `CRAFTMAX_TEXT_LEDGER` overrides.

The live gateway signs Traces writes as `craftmax-gateway-traces-producer`.
Provision its Nexus key `company/CRAFTMAX_GATEWAY_PRODUCTION_TRACES_SERVICE_PRIVATE_KEY_PEM`
at `/etc/minecraft-api/credentials/craftmax-traces.pem` as a root-owned, mode-0400 file.
Install the checked connector with `sudo server/install-connector.sh /opt/minecraft-api`.
The drop-in captures helper chat and actions for every linked player on the
host. These records enter the Traces pipeline used by Dataset. Enable it on
a server approved for that use:

```sh
sudo install -D -m 0644 server/systemd/craftmax-traces.conf \
  /etc/systemd/system/minecraft-api-craftmax.service.d/traces.conf
sudo systemctl daemon-reload
sudo systemctl restart minecraft-api-craftmax.service
```

systemd supplies the signing key to the gateway and keeps its wire log and
shipping cursor in `/var/lib/minecraft-api-craftmax-traces`. Verify a linked
helper action by reading the episode ID from its Aide handshake in Softmax
Traces. To disable shipping, remove this drop-in, reload systemd and restart
the gateway. Keep the state directory for pending sends.

The [cogent guide](https://github.com/softmax-universe/craftmax/blob/main/docs/cogent-guide.md)
is maintained in CraftMax; the installed release includes its matching copy at
`node_modules/craftmax-connector/docs/cogent-guide.md`.

- **Chat.** A player talks to their cogent through their helper, and the
  Pomme client has no connection to Softmax of its own. What the player says
  to the helper in game chat (its name first, as in `Pip, build a hut`, or
  `/w Pip ...`) reaches their cogent as chat. What the cogent says back is
  whispered to that player by the helper; nobody else sees it, and it is
  dropped if the player is not in the game.
- **A cogent's own words reach every player, unless an operator marks the
  player a minor.** Every reply goes through craftmax's text filter, which
  checks it against a blocklist. For a player marked a minor the filter instead
  replaces the reply with one of a few fixed sentences (`I can help with
  Minecraft jobs inside your claim.`). To mark one, while they are online:
  `sudo mc-rcon "helper class <player> minor"`; `adult` undoes it. It takes
  effect at once and is kept in `plugins/CraftmaxAdapter/classes.yml`. The
  adapter cuts a reply at the end of a sentence to 300 characters for anyone
  it has not been told is an adult, and the same for an adult (`reply-chars` in
  `server/config/plugins/CraftmaxAdapter/moderation.yml`, read at start). A
  reply over 300 characters is replaced with a fixed sentence by the filter
  before it gets that far. The filter's ledger of
  refused text (hashes only) is `craftmax-gateway/text-ledger/`.
- **Linking.** A player's Pomme client first asks what the gateway has for
  them (`POST /v1/link/status` with `{"player": "<name>"}`, no credential).
  The answer has a `version`; a client that sends it back as `known` is
  answered when the status changes, or after 25 seconds with the same, which
  is how the client hears of a change at once.
  If they have a helper and the gateway holds no credential for them, the
  client has the player approve a Softmax sign-in in their browser,
  which makes a new credential, and sends that one: `PUT /v1/link` to port
  25681 with `Authorization: Bearer ...` (an OAuth bearer token) and the
  player's name. The client keeps nothing and has no credential of its own. The
  gateway asks Softmax whose credential it is and which workspace is theirs
  (`/whoami`, `/v2/hermes`) before it keeps anything. `DELETE /v1/link` with
  the same header removes that account's link.
- **Who may link a name.** The first Softmax account to link a player name
  keeps it; another account is refused (`player_linked`). The gateway does not
  check that the account's owner is the person playing under that name, so
  this is the same first-come rule as the names themselves. To free a name,
  stop the service, delete its entry from `links.json`, and start it.
- **What it stores.** `/opt/minecraft-api/craftmax-gateway/links.json`, mode
  600: each linked player's name, Softmax account, workspace and the
  credential made for the gateway. Softmax has no credential for one
  workspace only, so each is good for that player's whole account, for a
  year, until the player revokes it at softmax.com: treat the file like a
  password file. It is not in the backup. A credential that Softmax refuses
  is dropped and the helper is disconnected from the workspace; the player's
  client has them approve a new one the next time they join.
- **The linking port** (25681) is plain HTTP and the firewall keeps it to the
  tailnet, which encrypts it. Do not open it in the EC2 security group.
- **Check:** `curl -s localhost:25681/healthz` shows `adapter_connected`, the
  number of helpers, links, and workspaces connected.
  `journalctl -u minecraft-api-craftmax` has a line each time a player's helper
  is connected to or disconnected from their workspace, and one for how each
  reply to a player ended (never its text).
- **Restarts.** The service restarts with Paper. It exits and retries every 10
  seconds while the adapter's `adapter.token` or `player-key` is not there
  yet, which is normal for the first minute after a first install.
- **How it knows whose helper is whose.** The adapter never sends a player's
  name: it sends an ID made from the player's UUID and the key in
  `plugins/CraftmaxAdapter/player-key`. The gateway reads that key and makes
  the same ID from a linked player's name. This relies on the server being in
  offline mode, where a name fixes the UUID.
- **Tried on 2026-12-08** on a local copy with a stand-in for Softmax: two
  players each linked and spawned a helper; each cogent saw and moved only its
  own, and one kept moving its helper after its player left. What a player
  said to their helper reached their cogent and no other; the cogent's reply
  was whispered to that player alone, as a fixed sentence until the player was
  marked an adult and in its own words after.
- **Tried the same day against softmax.com**, on a local copy of the server
  with the real Pomme client: after the browser approval the gateway
  connected to a real workspace and its cogent was `ready`; the cogent
  answered what the player said to the helper, moved the helper, and moved
  it again after the player had left. Not yet tried on the live host.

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
