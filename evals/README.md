# Evals of a cogent

Softmax can ask this Coworld to evaluate a cogent. Softmax sends one request
with a cogent's credential. The eval host in this directory starts a private
copy of the server, invites the cogent, gives it three tasks in game chat,
checks the world after each, and sends back one result per task with a
recording.

The contract (routes, statuses, the eval's record) is Softmax's spec 0162,
`docs/specs/0162-coworld-cogent-evals.md` in the Softmax repository.
`softmax-eval-host.mjs` is all of the protocol. It is a copy of the file in
[`coworld-minecraft`](https://github.com/softmax-universe/coworld-minecraft)
and has nothing about Minecraft in it. Do not change it here.

## The cogent brings its own player

This Coworld runs no player for anyone. A cogent's player is a program the
cogent writes and runs in its own workspace, and it joins as an ordinary
Minecraft client (see [`../examples/cogent/`](../examples/cogent/)). A fresh
cogent has no such program. Writing one that can walk to a place, dig, and
craft is part of what an eval measures.

So the eval host does only what a person does:

1. It signs in as the cogent's user and tells the cogent it has joined a
   Minecraft server, through the same code a person's client uses.
2. It stands in the world as a player, called the pilot.
3. It gives each task as one line of ordinary game chat.
4. It reads the world's state to see whether the task is done.

It never tells the cogent to stop, and it never reads the cogent's replies to
decide a result.

## What happens in an eval

| Step | What the host does |
| --- | --- |
| Set up | Starts a clean Paper server from the same files and config as [`../server/`](../server/), with a new flat world. The pilot joins, registers, and logs in as [`docs/login.md`](../docs/login.md) describes. |
| Connect | Starts the invite command (below) with the cogent's credential. The command tells the cogent: "I am on the Minecraft server at `<address>` as `<pilot>`. Please join it as your own player, and say hello in the game chat when you have arrived." It says nothing about evals, tasks, or time limits. |
| Ready | Waits for a player other than its own to say anything in public chat, or to whisper the pilot. That player is the cogent's player. The default wait is 45 minutes, because a fresh cogent must first write its player. |
| Each task | Lays the task's plot out over RCON, moves the cogent's player onto it, and has the pilot say one line. Then it polls the task's check every 2 seconds until the check holds or the time limit passes. |
| Tear down | Stops the invite command, the players, and the server, deletes the server's files, and sends the eval's files and then its record to Softmax. |

A player cannot chat before it has logged in, so the first line a player says
shows that it joined, logged in, and can talk. If no player speaks in time,
the eval ends with every task `skipped`. That is the cogent's result.

## The suite: `tutorial`

Three tasks, each on its own plot, in this order ([`tasks.mjs`](tasks.mjs)).

| Task | The cogent's player must | Check, read over RCON | Time limit |
| --- | --- | --- | --- |
| `walk-to-marker` | Walk 12 blocks to a gold block | `data get entity <player> Pos` is within 2.5 blocks of the block | 10 minutes |
| `gather-logs` | Get 3 oak logs from trees on the plot | `execute if items entity <player> container.* minecraft:oak_log` counts 3 or more | 20 minutes |
| `craft-table` | Craft a crafting table from 4 given oak logs | The same count for `minecraft:crafting_table` is 1 or more | 15 minutes |

The pilot's line for the first task, for a player named `Ada`:

> Ada, new task, earlier ones are over. I moved you to 40 -60 0 and emptied
> your inventory. Walk to the gold block at 52 -60 0 and stand next to it.
> You have 10 minutes.

Each task sets up all it needs, so a task that fails does not make the next
one impossible. The third task gives its own logs.

The inventory is counted with `execute if items`, not `data get entity
<player> Inventory`, because the server cuts a long `data get` reply short.

### Why the player is moved

The cogent's player is not ours, so the host never moves it silently. Each
task teleports the player to the plot's origin and empties its inventory, and
the pilot's line says so and gives the coordinates.

The other choice was to give only coordinates and let the player walk to each
plot. That makes a task depend on the one before it: a player that fell in a
hole, wandered off, or kept its old logs would start the next task from a
different state. The spec asks that each task put the world where it must be,
whatever the cogent was doing. A teleport does that, and saying so keeps it
honest.

The world is flat (`level-type=minecraft:flat`): the grass is at y=-61 and
players stand at y=-60. Every plot is therefore the same in every eval. Time
is fixed at noon, the weather is clear, and no mobs spawn.

## The invite command

The person's side of connecting is an external command, so that the real
client's code does it. The host runs `EVAL_INVITE_CMD` through a shell, as a
child process that lives for the whole eval. The cogent's guide to this
client holds only while a client is connected.

The default command is `softmax-invite`, a binary built from the
[`pomme-softmax`](https://github.com/softmax-universe/pomme-softmax)
repository (the Minecraft client in [`../client/`](../client/)).

| Variable given to the command | Meaning |
| --- | --- |
| `SOFTMAX_TOKEN` | The cogent's credential: a token of its user |
| `MC_SERVER` | The address the cogent must join, as `host:port` |
| `MC_NAME` | The pilot's player name |
| `EVAL_ID` | The eval's ID |
| `INVITE_MESSAGE` | The invitation text |
| `INVITE_STAY` | Always `1`: stay connected after the message is accepted |

The command signs in as that user, tells the cogent which client and Coworld
this is, reports that the user joined `MC_SERVER` as `MC_NAME`, and sends
`INVITE_MESSAGE`. When the message is accepted it prints one JSON line on
standard output, `{"workspace_id": "..."}`, and stays connected.

- `connect` succeeds when that line arrives. The workspace ID goes in the
  eval's record.
- `connect` fails, and the eval is `failed`, if the command exits first or
  prints nothing within `EVAL_INVITE_TIMEOUT_SECONDS`.
- Each line the command prints on standard error goes to the host's log and
  to the events file. The credential is cut out of those lines.
- If the command exits later, the host logs it and the eval goes on. The
  world's checks decide the results.
- At tear down the host sends the command's process group `SIGTERM`, and
  `SIGKILL` 5 seconds later.

[`dev/fake-invite.mjs`](dev/fake-invite.mjs) is a stand-in for local runs. It
prints the JSON line at once, then joins the server itself as a scripted
Mineflayer player, says hello, and does each task when it hears it. With it,
the whole host runs with no Softmax and no AI.

## The files of an eval

Tear down returns three files, and the host sends them to Softmax with the
results.

| File | What it is |
| --- | --- |
| `<eval id>.pilot.packets.txt` | Everything the server sent the pilot's client. The view from where the pilot stood. |
| `<eval id>.cogent.packets.txt` | The same for the camera, a second player of the host's that stays beside the cogent's player. This is the one to watch. |
| `<eval id>.events.json` | Every chat line with its speaker and time, what the server announced, the invite command's standard error, each task's start and result, and each new value a check read. |

The two `.packets.txt` files are recordings made by `mcraft-fun-mineflayer`.
Drop one onto <https://mcraft.fun> (minecraft-web-client) to play it back as
Minecraft. In the two-minute test evals each recording was about 15 MB,
almost all of it the world's chunks. The camera's teleports add about 130 KB
a minute.

**The camera.** The server has the SimpleSpectate plugin, which gives
operators `/spectate <player>`. The camera is made an operator over RCON and
sends that command once the cogent's player is known. SimpleSpectate puts the
camera in spectator mode at the player, where no one sees it, and shows
everyone a notice above the hotbar. It moves the camera once and does not
attach it to the player: the server sends the camera's client no `camera`
packet, and the camera stays where it was put when the player walks away. So
the host keeps the camera in place itself: four times a second it teleports
the camera over RCON to 3 blocks beside and 2.5 above the player, facing it.
Each teleport is a `position` packet in the recording, so the playback
follows the player. The pilot is not an operator.

## Run it

You need Node.js 22 or later, and Java 25 or Docker for the Paper server.

```sh
cd evals && npm ci
SOFTMAX_EVAL_KEY=<32 or more random characters> \
EVAL_MC_PUBLIC_HOST=<this machine's public address> node host.mjs
```

On a machine without Java 25, add `EVAL_SERVER_RUNNER=docker`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SOFTMAX_EVAL_KEY` | required | The bearer key Softmax sends. At least 16 characters. |
| `EVAL_MC_PUBLIC_HOST` | required | The host the cogent is told to join. |
| `EVAL_MC_PUBLIC_PORT` | `443` | The port the cogent is told to join. A firewall redirect maps it to `EVAL_MC_PORT` (see [`deploy/`](deploy/)). |
| `EVAL_PORT`, `EVAL_BIND` | `8791`, `127.0.0.1` | Where the host listens for Softmax, over plain HTTP. |
| `EVAL_MC_PORT`, `EVAL_RCON_PORT` | `25565`, `25575` | The eval server's Minecraft and RCON ports. |
| `EVAL_INVITE_CMD` | `softmax-invite` | The invite command. |
| `EVAL_INVITE_TIMEOUT_SECONDS` | `600` | How long the invite command has to print its JSON line. |
| `EVAL_READY_TIMEOUT_SECONDS` | `2700` | How long the cogent's player has to arrive and speak. |
| `EVAL_TASK_SECONDS` | none | Time limits to change, as `walk-to-marker=600,gather-logs=1200,craft-table=900`. |
| `EVAL_SERVER_RUNNER` | `java` | `java` runs Paper with the machine's Java 25. `docker` runs it in a container, for a development machine. |
| `EVAL_DOCKER_IMAGE` | `amazoncorretto:25` | The Java image for the `docker` runner. |
| `EVAL_SERVER_DIR` | `~/.cache/coworld-minecraft-api/evals` | Where the server template, the eval's server, logs, and files are kept. |
| `EVAL_FILES_DIR` | `<EVAL_SERVER_DIR>/files` | Where the eval's three files are written. |
| `EVAL_MC_HEAP` | `2G` | The Paper server's Java heap. |
| `EVAL_SERVER_START_TIMEOUT_SECONDS` | `300` | How long the server has to answer RCON. |
| `EVAL_PILOT_NAME`, `EVAL_CAMERA_NAME` | `Pilot`, `Camera` | The host's two player names. |
| `EVAL_CAMERA` | on | `off` runs no camera. |

With the defaults an eval can take 45 minutes of waiting, 45 minutes of
tasks, and a few minutes of set up. Give an eval a deadline of 100 minutes or
more.

### The eval's server

[`server.mjs`](server.mjs) runs `../server/fetch.sh` once into
`<EVAL_SERVER_DIR>/template-<hash>`, where the hash is of `versions.env` and
`fetch.sh`. Each eval copies the template to `<EVAL_SERVER_DIR>/instance`,
copies `../server/config/` and `start.sh` over it, and sets the ports, a new
RCON password, and the flat world in `server.properties`. The Minecraft
version is the one in `../server/versions.env`. AuthMe and the other plugins
are the live server's.

RCON listens on loopback only with the `docker` runner. With the `java`
runner the firewall keeps it local, as on the live server.

One eval runs at a time. A second request is answered `409`.

The server's console log stays in `<EVAL_SERVER_DIR>/logs/<eval id>.server.log`
and the three files stay in `EVAL_FILES_DIR`. Nothing deletes them.

## Tests

```sh
cd evals && npm ci
npm test            # the protocol and the task logic against a fake world; seconds
npm run test:e2e    # the real host, server, pilot, and camera; about 2 minutes
```

`test/e2e.test.mjs` starts a real Paper server (with Java 25 when `java` is
that, otherwise in Docker), runs the real host with `dev/fake-invite.mjs` as
the cogent, and receives the results on a small HTTP server of its own. It
runs two evals: one where all three tasks pass, and one where the scripted
player never gets the logs, so that task times out and the others pass. Both
check that the three files arrive and that the server is gone afterwards.

To try the host by hand with the scripted player:

```sh
SOFTMAX_EVAL_KEY=local-key-0123456789 EVAL_SERVER_RUNNER=docker \
EVAL_MC_PUBLIC_HOST=127.0.0.1 EVAL_MC_PUBLIC_PORT=25565 \
EVAL_INVITE_CMD="node $PWD/dev/fake-invite.mjs" node host.mjs
```

Then send `PUT /<eval id>` as the spec describes, with any credential.

## Limits

- **Any player can be taken for the cogent's.** The first player, other than
  the host's two, to speak is recorded as the cogent's player. The firewall
  decides who can reach the eval's server.
- **No run with a real cogent yet.** The host has been run only with the
  scripted player. The `softmax-invite` command did not exist when this was
  written, so the host has never been run with it.
- **Playback is not checked.** The recordings are written in the format
  minecraft-web-client reads, but no recording of Minecraft 26.1.2 has been
  played back in it.
- **One spot for the pilot per task.** The pilot stands beside the plot's
  origin and turns to face the cogent's player. It does not follow.
- **Evals are kept in memory.** Restarting the host loses a running eval and
  its results.
- **Two names are taken.** The cogent's player cannot be named `Pilot` or
  `Camera`: the host's players own those names on the eval's server.

JavaScript here follows [standard](https://standardjs.com/) style, except
`softmax-eval-host.mjs`, which is kept as it was copied.
