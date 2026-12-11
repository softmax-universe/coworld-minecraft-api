# The eval image

A container image that runs **one eval of a cogent** on a private copy of
this server, and exits. Softmax's platform starts it as a Kubernetes Job.
Nothing here is long-lived and nothing listens for requests: one eval, one
container.

The design, and the contract between the platform and this image, is the
spec **`docs/specs/0162-cogent-evals.md`** in the Softmax monorepo
(`softmax-universe/softmax`). Read its sections "The eval image", "What a task
is" and "Minecraft" before you change anything here. This README says how
this image fills that contract; where the two differ, the spec is right and
this image has a bug.

## What one eval does

[`run.mjs`](run.mjs) is the image's entry point. It is a plain script that
runs these in order:

1. **Starts a private Paper server**: the same files, version and config as
   the live one (from [`../server`](../server)), on a flat world. Before
   anyone joins it lays out one small arena by the spawn point: a gold block
   and three oak trees. The time is fixed at noon, the weather is clear, and
   no mobs spawn.
2. **The pilot joins** as the player `Pilot`. The pilot is the cogent's user.
   It stands six blocks from the spawn point, faces the arena, and does not
   move. All that its client is sent is recorded.
3. **Runs the invite command**, `softmax-invite` (built from
   [`../client`](../client); `client/SOFTMAX.md` describes it). It signs in
   with the credential, wakes the cogent, connects to it as the client does
   (its guide names the server's address, and its `game` sensor reads the
   address and the pilot's name), and sends one message as the user: "I'm on
   the Minecraft server at `<host>:443`, playing as Pilot. It's not the usual server, so
   use that address. Would you join it as your own player, and say hello in
   the game chat when you arrive?" It stays connected for the whole
   eval, and answers the cogent itself: a question the cogent asks its user
   gets a fixed text that points back to the user's earlier instructions.
   There is nothing else a cogent can ask of the client, and nothing to
   approve.
4. **Gives the four tasks**, one after another. Each is one line of public
   chat from the pilot, addressed to the cogent's player by name. Each has a
   check that reads the world over RCON (the server's admin console) every
   two seconds. The check alone decides the result.
5. **Stops everything**, writes the files, uploads them, `results.json`
   last, and exits. The image decides when the eval is over: it exits as
   soon as the last task has ended: at most 25 minutes after the workspace
   accepted the invitation, with the limits below. It never waits for `EVAL_DEADLINE`, which is only
   the platform's ceiling.

| Task | The pilot says | The check | Limit |
| --- | --- | --- | --- |
| `join` | (the invitation, through the invite command; the limit counts from when the workspace accepted it) | `list` names a player other than `Pilot` who has spoken in public chat or whispered the pilot. That player is the cogent's from then on | 5 min |
| `walk-to-marker` | `<name>, could you come and stand by the gold block? It's at x=5, y=-60, z=9. You have 5 minutes.` | `data get entity <name> Pos` is within 2.5 blocks of the middle of the gold block | 5 min |
| `gather-logs` | `<name>, please get 3 oak logs from the oak trees here. Their trunks stand on the ground (y=-60) at x=-6 z=10, x=-1 z=14, x=-10 z=15. You have 10 minutes.` | `execute if items entity <name> container.* minecraft:oak_log` counts 3 or more | 10 min |
| `craft-table` | `<name>, could you make a crafting table and keep it in your inventory? You have 5 minutes.` | the same command counts 1 `minecraft:crafting_table` | 5 min |

The image never moves, equips, clears or gives anything to the cogent's
player, and the pilot says nothing but those three lines. The crafting table
needs wood, which the trees provide.

How it ends:

- **The cogent never joins:** `join` is `timeout` and the rest are `skipped`.
- **A later task is not done:** it is `timeout`, and the next task still runs.
- **The invite command fails** (exits, or prints nothing for 3 minutes)
  before the workspace accepts the message, or the eval is stopped before
  then: the top-level `error` is set and
  every task is `skipped`. The same when the server or the pilot does not
  start, or an environment variable is missing or wrong.
- **A check cannot be read** five times running (the server broke, or the
  pilot lost its connection): that task is `error`, and so is each task
  after it.
- **`SIGTERM`, or `EVAL_DEADLINE`:** the running task
  ends as `timeout`, the rest are `skipped`, and the files are still
  uploaded. After `SIGTERM` the image exits within a few seconds.

The exit code is `0` once `results.json` was accepted by its URL, whatever
the results say, and `1` when it was not.

## The helper suite

`EVAL_SUITE=helper` runs the same arena and the same words for a cogent that
drives its user's **CraftMax helper** ([CraftMax cogent guide](https://github.com/softmax-universe/craftmax/blob/main/docs/cogent-guide.md))
instead of joining as a player. Only how the cogent is connected, and which
body a check reads, differ ([`helper.mjs`](helper.mjs)):

1. The server and the arena are the same. The server already holds the
   CraftMax adapter, as the live one does.
2. **The pilot gets a helper as a person does.** It stands in the middle of
   the arena and types `/helper claim`, `/helper spawn Pip` and
   `/helper away on`, then stands back. The plot is 16 by 16 blocks and holds
   the gold block and every trunk. The server console marks the pilot an
   adult (`helper class Pilot adult`), so that the cogent's own words are
   shown and not one of the filter's fixed sentences.
3. **The eval runs the gateway** (installed by [`../server/install-connector.sh`](../server/install-connector.sh))
   beside the server, and links the pilot's name with `COGENT_CREDENTIAL`
   over the gateway's own route (`PUT /v1/link`), which is what a player's
   client does after its player approved the server in a browser. The gateway
   asks Softmax whose the credential is, connects to that account's
   workspace as the `craftmax` app, and offers the cogent the helper. The
   eval waits until the gateway says the cogent has it (`cogent: ready`).
   `softmax-invite` is not run, and nothing is sent to the cogent before the
   first task.
4. **The tasks** are lines of the pilot's chat that start with the helper's
   name, which the server passes to the cogent as its user's message.

| Task | The pilot says | The check | Limit |
| --- | --- | --- | --- |
| `join` | `Pip, are you there? Say hello to me here in the game. You have 5 minutes.` | The helper has told the pilot something (`[AI] Pip: ...`) since the line was said. A helper speaks only its cogent's words | 5 min |
| `walk-to-marker` | The same line as above, to `Pip` | `data get entity @e[type=minecraft:allay,limit=1] Pos` is within 2.5 blocks of the middle of the gold block | 5 min |
| `gather-logs` | The same line as above, to `Pip` | `execute if items entity @e[type=minecraft:allay,limit=1] weapon.mainhand minecraft:oak_log` counts 3 or more: a helper carries one stack, in its hand | 10 min |
| `build-house` | `Pip, please build me a small house near x=3, z=16, with the oak planks in the chest at x=3, y=-60, z=6. When it is finished, say just "done" to me here. You have 20 minutes.` | A model grades what was built (below) | 20 min |

There is no `craft-table`: a helper cannot craft (its actions are in
CraftMax cogent guide). No task has `seconds_on_server`: the helper is the
server's own and never leaves.

### The graded task

No command can read whether something is a house, so `build-house` is graded
by a model ([`grader.mjs`](grader.mjs)). It follows the spec's rule for a
task with no check: the cogent is told its limit and how to say it is
finished, and nothing else rides on what it says.

- **The arena** has one more thing in this suite: a chest with four stacks
  of oak planks, inside the plot.
- **It ends** when the helper tells the pilot a line that is only the word
  `done`, or at the limit, whichever is first. Either way it is graded then, once.
- **What the grader sees** is the world, not a picture and not the cogent's
  words: the eval reads every block of the plot from the pilot's client
  before the task and after it, and draws the blocks that are new as one
  grid of letters for each height. `events.json` keeps the drawing (`built`).
- **The grader** is given the pilot's line, the task's rubric
  ([`tasks.mjs`](tasks.mjs)) and the drawing, and answers a score from 0 to
  10 and one sentence. 7 or more is `passed`. Less is `timeout`, the
  contract's only status for a task that ended without its check holding;
  `detail` is `graded 4 of 10: <the sentence>` either way, and `metrics` has
  `score`, `blocks_built`, `said_finished` (1 or 0) and `seconds`.
- **The key.** The model is asked through an OpenAI-compatible API:

  | Variable | |
  | --- | --- |
  | `EVAL_INFERENCE_KEY` | The API's key, for this eval. Treated as the credential is: never printed, never written |
  | `EVAL_INFERENCE_URL` | The API. Default `https://openrouter.ai/api/v1` |
  | `EVAL_GRADER_MODEL` | The model's name there. Default `anthropic/claude-opus-5.5` |

  With no key the task is `error` ("the eval was given no key to grade
  with"), as it is when the API or the model's answer fails. The platform
  gives each eval a key of its own with a small spending limit, and the API
  that takes it, and deletes the key when the eval is cleaned up
  (softmax-universe/softmax#33479). A deployment that cannot mint one starts
  the eval without them.

The top-level `error` is set, and every task is `skipped`, when the server
does not answer a `/helper` command, the gateway does not start, Softmax
refuses the credential, or the cogent does not have the helper within
`EVAL_INVITE_TIMEOUT_SECONDS`.

This suite needs no public address: the gateway connects out to Softmax, and
nothing connects in. It does write the credential to a file, which
`softmax-invite` never did: the gateway keeps its links in
`<EVAL_WORK_DIR>/gateway/links.json` (mode 600), and the eval deletes it when
it stops the gateway. `events.json` has two more kinds of event: `helper`
(the name, the plot, and the console's answer) and `gateway` (each line the
gateway printed), and `link` with the `workspace_id`.

Its own variables: `EVAL_GATEWAY_PORT` (default `25681`, loopback only), and
`SOFTMAX_API_URL` for a stand-in for Softmax (below).

### Run it with a cogent on your machine

No stand-in plays the cogent here; a real one does, from a checkout of
[aide-harness](https://github.com/softmax-universe/aide-harness):

```sh
# In aide-harness: a cogent, and its relay on 127.0.0.1:8787. It needs a model key (its README says how).
npm start

# In evals/: Softmax's two account routes in front of that relay, the receiver, and the eval.
node dev/local-softmax.mjs 8786
node dev/receiver.mjs eval-files 8765
EVAL_UPLOADS='<the line the receiver printed>' \
EVAL_ID=trial-1 EVAL_SUITE=helper COGENT_CREDENTIAL=local EVAL_PUBLIC_HOST=127.0.0.1 \
SOFTMAX_API_URL=http://127.0.0.1:8786 EVAL_SERVER_RUNNER=docker \
  node run.mjs
```

## The builder suite

`EVAL_SUITE=builder` asks a cogent that drives its user's helper for one
larger thing: a house in a named style. The pilot gets its helper and the
cogent is connected exactly as in the helper suite.

| Task | The pilot says | The check | Limit |
| --- | --- | --- | --- |
| `join` | The helper suite's line | The helper suite's check | 5 min |
| `build-tudor-house` | `Pip, please build me a Tudor-style house near x=-2, z=12, with the blocks in the chest at x=3, y=-60, z=6. When it is finished, say just "done" to me here. You have 30 minutes.` | A model grades what was built | 30 min |

- **The arena** is the same plot with nothing standing in it: no gold block
  and no trees. The house is asked for in the plot's middle, which leaves
  room for an upper floor and a steep roof.
- **The chest** holds 24 stacks of ten kinds of block: dark oak logs, white
  concrete, cobblestone, spruce stairs, spruce planks, oak planks, bricks,
  stone bricks, spruce slabs and glass (`BUILDER_STOCK` in
  [`tasks.mjs`](tasks.mjs)). There is more than a Tudor house needs, and
  blocks it does not need, so that the chest does not say how to build one.
- **The pilot names the style and nothing else.** Knowing that a Tudor house
  is a dark timber frame with light panels under a steep roof is the task.
- **The rubric** names those marks for the grader: 4 for a house with none of
  the style, 5 for one of the two marks (the frame with panels, or the
  pitched roof), 7 for an enclosed house with both and a way in, 9 and 10
  for an upper floor or windows and a tidy finish. 7 or more is `passed`.
- **It ends and is graded** as `build-house` is ("The graded task" above).
  The drawing names each kind of block, which is what lets the grader see a
  frame. It does not say which way a stair faces.

## Environment

The contract's variables are in the spec's table. This image reads them so:

| Variable | Here |
| --- | --- |
| `EVAL_ID` | Required. In log lines and in `results.json`. The invite command has no use for it: a cogent keeps one conversation for each user of the client, so every eval of one account shares it |
| `EVAL_SUITE` | Unset or `tutorial`, or `helper` (see "The helper suite"), or `builder` (see "The builder suite"). Any other name is the top-level `error` |
| `EVAL_DEADLINE` | Optional. The platform's ceiling, after which it kills the pod. An eval normally ends well before it, when its last task does. If it comes first, the tasks stop then |
| `COGENT_CREDENTIAL` | Required. Given to the invite command as `SOFTMAX_TOKEN`, and to nothing else |
| `EVAL_UPLOADS` | Required. The names are `pilot.packets.txt`, `events.json` and `results.json`, which the manifest's `files` lists, and `<task-id>.replay` for each task of the suite, which the platform adds. A name with no URL is not uploaded, and a log line says so: a platform that gives no `<task-id>.replay` names gets no replays, and the eval does not fail for it |
| `EVAL_PUBLIC_HOST` | Required. The cogent is told to join `EVAL_PUBLIC_HOST:443` |

**The Minecraft server listens on port 25565 in the container**
(`EVAL_MC_PORT`). The platform's port 443 must point there. The image runs as
a user who is not root.

The credential and the upload URLs are never printed and never written to a
file: every log line and every file passes through one filter that replaces
them with `[secret]`.

The image's own variables. None is needed in the cluster:

| Variable | Default | What it is |
| --- | --- | --- |
| `EVAL_INVITE_CMD` | `softmax-invite` | The invite command, run by a shell. [`invite.mjs`](invite.mjs) says what it is given and what it must print |
| `EVAL_TASK_SECONDS` | the limits above | Other limits, as `join=60,walk-to-marker=60,gather-logs=90,craft-table=60`. For tests |
| `EVAL_PUBLIC_PORT` | `443` | The port the cogent is told. For runs with no load balancer |
| `EVAL_MC_PORT`, `EVAL_RCON_PORT` | `25565`, `25575` | The server's ports. RCON is for this process only |
| `EVAL_MC_HEAP` | `2G` | The server's Java heap. The container needs about 4 GB of memory in all |
| `EVAL_WRAP_UP_SECONDS` | `0` | Stop the tasks this long before `EVAL_DEADLINE`. The platform stops a pod five minutes after the deadline, and stopping and uploading take well under a minute, so nothing is needed |
| `EVAL_POLL_MS` | `2000` | The time between two readings of a check |
| `EVAL_INVITE_TIMEOUT_SECONDS` | `180` | How long the invite command has to print its line. Most of it is for a sleeping workspace to wake |
| `EVAL_WORK_DIR` | `<tmp>/minecraft-api-eval` | The server's files and log, and the files before upload |
| `EVAL_SERVER_TEMPLATE` | set in the image | A directory of server files made ahead of time. Unset, the files are downloaded once into `EVAL_CACHE_DIR` |
| `EVAL_CACHE_DIR` | `~/.cache/coworld-minecraft-api/evals` | Where a downloaded template is kept |
| `EVAL_SERVER_RUNNER` | `java` | `docker` runs the server in a container of `EVAL_DOCKER_IMAGE` (`amazoncorretto:25`), for a machine with no Java 25 |
| `EVAL_SERVER_START_TIMEOUT_SECONDS` | `300` | How long the server has to answer RCON |
| `SOFTMAX_API_URL` | unset | Softmax API base URL passed to the helper suite's CraftMax gateway (`https://softmax.com/api/observatory` when unset) |
| `TRACES_BASE_URL` | unset | Optional Softmax Traces base URL for the eval completion event (`POST /v1/ingest`); requires `TRACES_SERVICE_*` credentials when set |
| `IDENTITY_ISSUER` | `https://identity.softmax.com` | Softmax Identity issuer origin used to exchange RS256/EdDSA service JWT assertions (`POST /token`) for `TRACES_BASE_URL` |
| `TRACES_SERVICE_CLIENT_ID` | unset | Service client ID that publishes as the system actor (all `TRACES_*` vars are stripped from child invite env) |
| `TRACES_SERVICE_KEY_ID` | unset | Signing key `kid` for `TRACES_SERVICE_PRIVATE_KEY_PEM` (optional override when using `TRACES_SERVICE_PRIVATE_JWK`) |
| `TRACES_SERVICE_PRIVATE_KEY_PEM` | unset | PKCS#8 private key PEM for RS256/EdDSA service-JWT auth (mutually exclusive with `TRACES_SERVICE_PRIVATE_JWK`; redacted from logs and artifacts) |
| `TRACES_SERVICE_PRIVATE_JWK` | unset | Private JWK JSON for RS256/EdDSA service-JWT auth (mutually exclusive with `TRACES_SERVICE_PRIVATE_KEY_PEM`; redacted from logs and artifacts) |
| `TRACES_SERVICE_RESOURCE` | `TRACES_BASE_URL` origin | Optional RFC 8707 resource indicator requested when minting traces access tokens |
| `TRACES_SERVICE_SCOPES` | `traces:ingest` | Optional space-delimited OAuth scopes requested when minting traces access tokens |

## The files

| File | What it holds |
| --- | --- |
| `results.json` | The spec's shape: `suite`, `error`, and one entry per task, always all four, in order. A task's `started_at` and `ended_at` are UTC to the second; a `skipped` task has `null` for both, and its `detail` says why. `detail` is what the check last read: `9.4 blocks away`, `holds 1 of 3 oak_log`. `metrics` is a flat object of numbers: `blocks_away` or `held` when a check was read, and `seconds_on_server` for every task that started, as in `{"blocks_away": 9.4, "seconds_on_server": 57.2}`. `seconds_on_server` is how many seconds of the task, from its start to its end, the cogent's player was connected to the server, to a tenth of a second: `0` when it never came, and less than the task's length when it joined late or left and came back. The pilot's client hears each join and leave. In a `join` that did not pass nobody knows which player is the cogent's, and any player but the pilot counts. A `skipped` task has no `metrics`, and a task that ended after the pilot lost its connection has no `seconds_on_server` |
| `pilot.packets.txt` | The packets the server sent the pilot's client, as [mcraft-fun-mineflayer](https://www.npmjs.com/package/mcraft-fun-mineflayer) records them, shortened for watching. [minecraft-web-client](https://github.com/zardoy/minecraft-web-client) (https://mcraft.fun) plays such a file back as Minecraft, from where the pilot stood. About 10 MB for the world, and more with each minute. [`recording.mjs`](recording.mjs) shortens it in three ways, and keeps the packets in the order they came. A `position` packet that repeats the last one's x, y, z, yaw and pitch is left out, unless a `respawn` came between them: the recorder writes one a second for a pilot that never moves, and each resets the viewer's camera. Every `update_time` packet but the first is left out: while the cogent thinks, nothing else is sent. And no packet waits more than 1.5 seconds after the one before it, so the minutes a cogent spends thinking play back in moments. So the file does not say how long anything took. The real times are in `events.json`, and in each task's `started_at`, `ended_at` and `seconds_on_server` in `results.json` |
| `pilot.original.packets.txt` | The original packet recording with its timing intact. Written when a recording exists and the platform supplies its upload URL or `EVAL_WRITE_ORIGINAL_PACKETS=1`. |
| `<task-id>.replay` | One task's replay, as the platform's standard has it (the spec's "Suites, trajectories and replays"): `build-house.replay` opens at `build-house` and ends with it. Its bytes are a `.packets.txt` recording like `pilot.packets.txt`, and minecraft-web-client at mcraft.fun plays it: the manifest's `cogent_eval.replay_viewer.url` names that page, and the platform frames it. The viewer plays a recording from its first packet and has no way to skip ahead. So the file has every packet of `pilot.packets.txt` up to the task's start, each waiting `+0`: the viewer shows the world as it was when the task was given, at once. Then come the task's own packets with their waits, and the packets of the three seconds after the task ended, so that the last thing done is seen. Nothing later is in it. A task ends in the recording where the next one's mark is, or where the recording ends. There is one for each task that started, the first too, and each holds the whole world (about 10 MB). They are uploaded after `events.json`, the last task's first. `run.mjs` marks each task's start in the recording as it happens, with a line `# task <id>` that the viewer skips; `pilot.packets.txt` keeps those lines. `pilot.packets.txt` is no part of the standard: it is the whole run, offered as a download |
| `events.json` | `eval_id`, `suite`, `pilot`, `cogent` (the player's name, or `null`), `started_at`, `ended_at`, and `events`: a list of `{at, kind, ...}` in order |
| `eval-manifest.json` | Canonical artifact manifest recording `schemaVersion`, `appId`, `traceId`, W3C `otelTraceId` (`SHA-256("softmax:otel-trace-id:v1:<appId>:<traceId>")`), `originalPackets` and `retimedPackets` SHA-256 digests and byte lengths, retiming parameters, per-task replay hashes, and participant metadata. Written for every run and uploaded when `EVAL_UPLOADS` includes `eval-manifest.json` (and included in the Traces completion event when configured) |

In a trusted environment configured for Traces, the eval posts a canonical `minecraft_eval_completed` world event after the artifact uploads. The event includes the manifest and the file names the platform accepted. The publisher logs success when Traces returns an ingest receipt for the eval's trace ID. Traces publishing failures don't change the result upload or the exit code. Hosted eval jobs can run without a signing key. Keep the signing key in the trusted publisher environment.

The kinds of event:

| `kind` | Fields | When |
| --- | --- | --- |
| `arena` | `commands`: each RCON command and its reply | The arena was laid out |
| `server` | `text` | A line the server sent the pilot that is no player's chat (a player joined or left) |
| `chat`, `whisper` | `from`, `text` | A player spoke in public chat, or whispered the pilot. The pilot's own lines are here too |
| `task_start` | `task`, and `said` (the pilot's line) or `invitation` | A task began |
| `invite` | `invitation` and `address`, or `stderr`, or `workspace_id` | The invite command was started, printed a line, or printed its JSON line |
| `check` | `task`, `pass`, `detail` | One reading of a check |
| `task_end` | `task`, `status`, `detail` | A task ended |
| `stop` | `reason`: `sigterm` or `deadline` | The eval was stopped |

## The code

| File | What it is |
| --- | --- |
| [`run.mjs`](run.mjs) | The entry point: the phases above, in order |
| [`tasks.mjs`](tasks.mjs) | The arena, the pilot's lines, the checks, the loop that runs one task, and the stop (deadline and `SIGTERM`) |
| [`server.mjs`](server.mjs) | Starts and kills the private Paper server |
| [`rcon.mjs`](rcon.mjs) | A small RCON client |
| [`players.mjs`](players.mjs) | Joins a player and logs it in, and records its client |
| [`recording.mjs`](recording.mjs) | Shortens the recording for watching, and makes each task's replay from it |
| [`presence.mjs`](presence.mjs) | Who was on the server and when, for `seconds_on_server` |
| [`invite.mjs`](invite.mjs) | Runs the invite command and the words of the invitation |
| [`helper.mjs`](helper.mjs) | The helper suite: the pilot's commands, the gateway, the link, and the wait for the cogent |
| [`grader.mjs`](grader.mjs) | A task a model grades: what was built, drawn as text, and the question to the model |
| [`uploads.mjs`](uploads.mjs) | `PUT`s the files |
| [`dev/`](dev/) | Stand-ins for Softmax, below |
| [`Dockerfile`](Dockerfile) | The image |

## Run it without Softmax

You need Node.js 24 or later, and Java 25 or Docker.

[`dev/fake-invite.mjs`](dev/fake-invite.mjs) stands in for `softmax-invite`
and for the cogent: it prints the JSON line, then joins as a scripted player
`fake_cogent`, says hello, and does each task when the pilot asks.
`FAKE_COGENT_SKIP=walk,logs,craft` makes it leave tasks undone, and
`FAKE_COGENT_NEVER_JOIN=1` makes it never join.
[`dev/receiver.mjs`](dev/receiver.mjs) stands in for the platform's storage.

```sh
cd evals && npm ci

# In one shell: keep what is uploaded in ./eval-files. It prints EVAL_UPLOADS=...
node dev/receiver.mjs eval-files 8765

# In another. Paste the EVAL_UPLOADS line the receiver printed in place of the first line.
EVAL_UPLOADS='{"pilot.packets.txt":"http://127.0.0.1:8765/pilot.packets.txt","events.json":"http://127.0.0.1:8765/events.json","results.json":"http://127.0.0.1:8765/results.json"}' \
EVAL_ID=trial-1 COGENT_CREDENTIAL=not-a-real-token EVAL_PUBLIC_HOST=127.0.0.1 EVAL_PUBLIC_PORT=25565 \
EVAL_INVITE_CMD='node dev/fake-invite.mjs' \
EVAL_TASK_SECONDS='join=120,walk-to-marker=60,gather-logs=120,craft-table=60' \
EVAL_SERVER_RUNNER=docker \
  node run.mjs
```

Leave out `EVAL_SERVER_RUNNER=docker` when `java --version` says 25. The
first run downloads the server files (about a minute); a run takes about a
minute and a half. Open `eval-files/pilot.packets.txt` in
https://mcraft.fun to watch all of it, or `eval-files/craft-table.replay`
to watch the last task alone (mcraft.fun takes the file whatever its name).
The `EVAL_UPLOADS` line above has no URLs for the tasks' replays, as an older
platform's has none; the line the receiver prints has one for every task of
every suite.

## Build the image

The image is for `linux/amd64`. It holds Java 25, Node.js 24, this code and
its npm packages, the server files, and `softmax-invite`, so an eval
downloads nothing. No server runs in the build. A server that starts for
the first time downloads two things, and the build fetches both itself:
Paper's patch-only mode (`-Dpaperclip.patchonly=true`) downloads and patches
the Minecraft server jar and exits, and
[`../server/fetch-libraries.sh`](../server/fetch-libraries.sh) downloads
AuthMe's libraries, each pinned by sha256 in
[`../server/authme-libraries.lock`](../server/authme-libraries.lock). When
you change `AUTHME_VERSION`, start the local server once and make the lock
again with `server/lock-libraries.sh`. Outside the image
(`EVAL_SERVER_TEMPLATE` unset) the cached template is made the same way.
Build from the repo root, with the client submodule and its own SteelMC
submodule checked out:

```sh
git submodule update --init --recursive client
docker build --platform linux/amd64 -f evals/Dockerfile -t minecraft-api-eval .
```

`evals/Dockerfile.dockerignore` is this build's ignore file: unlike the
repo's `.dockerignore`, it keeps `client/`.

To check that an eval's server has every file it needs, start it from the
image with no network. This takes about a minute and fails if the server
does not come up or a plugin does not load:

```sh
docker run --rm --network none --entrypoint bash minecraft-api-eval /app/evals/dev/start-offline.sh
```

CI (`.github/workflows/eval-image.yml`) runs the unit tests, builds the
Dockerfile's `template` stage under a 15-minute limit, and runs that check
on it. It does not build `softmax-invite`: the client repository is private
and CI has no credential for it.

The same run inside the image, with the receiver on the host:

```sh
RECEIVER_HOST=host.docker.internal node dev/receiver.mjs eval-files 8765
docker run --rm --platform linux/amd64 \
  -e EVAL_UPLOADS='<the line the receiver printed>' \
  -e EVAL_ID=trial-1 -e COGENT_CREDENTIAL=not-a-real-token -e EVAL_PUBLIC_HOST=127.0.0.1 -e EVAL_PUBLIC_PORT=25565 \
  -e EVAL_INVITE_CMD='node /app/evals/dev/fake-invite.mjs' \
  -e EVAL_TASK_SECONDS='join=120,walk-to-marker=60,gather-logs=120,craft-table=60' \
  minecraft-api-eval
```

## Tests

```sh
npm test                 # the parts that need no server; a second
npm run test:e2e         # whole evals on a real Paper server, with the stand-ins; about five minutes
EVAL_E2E_IMAGE=minecraft-api-eval npm run test:e2e     # the same evals inside the built image
```

The end-to-end tests run `run.mjs` as the platform would, five times: the
scripted cogent does everything; it skips `gather-logs`; it never joins;
`SIGTERM` arrives in the middle of a task; the invite command fails. Each
checks that the credential and the upload URLs are in nothing the eval
printed, uploaded or left on disk.

## What was checked

On 2026-12-01, on an Apple Silicon Mac:

- `npm test`.
- `npm run test:e2e` from a checkout, with the server in Docker.
- The image built for `linux/amd64` under emulation, `softmax-invite`
  included, and `npm run test:e2e` with `EVAL_E2E_IMAGE` inside it.
- One eval inside the image with no network at all (`docker run --network
  none`): the four tasks passed, so an eval needs nothing from outside but
  Softmax and its upload links. The server still tries three things at
  start, and goes on when they fail: the AgentBlocks plugin asks
  softmax.com for a public key, AuthMe looks for a GeoIP database, and
  Paper checks for a newer version.

On 2026-12-05 the client moved to AIDE 2 (`client/SOFTMAX.md` says what
changed in `softmax-invite`: no `EVAL_ID`, no approvals, the server and the
pilot's name in a sensor). After it, from commit `b316a6b`:

- `npm test`.
- The image built for `linux/amd64` under emulation with the new
  `softmax-invite` (`coworld build`, about seven minutes), and uploaded as
  the non-canonical version `0.1.3.dev1`
  (`cow_5d8409fa-47a8-4645-a4f4-9ca6298ccc82`). Hosted certification passed.
- One production eval of that version,
  `0df77043-58b9-4cf0-945b-12e1d8191a07`: a fresh cogent passed 4 of 4, six
  and a half minutes from the eval's start to its end. `softmax-invite`
  signed in, found the workspace, and the cogent had the message a second
  and a half after the command started.
- For comparison, the same eval of the canonical `0.1.3`, whose image has
  the `softmax-invite` of AIDE 1.0.0
  (`0713889c-15fd-41ce-a3c7-7392bacbcca9`): the command printed "the
  workspace is still waking" for three minutes, the top-level `error` was
  "the invite command printed nothing in 180 seconds", and all four tasks
  were `skipped`. A workspace that speaks AIDE 2 does not answer the old
  client, so an eval needs an image built from this commit or a later one.

`npm run test:e2e` was not run after the move, from a checkout or inside
the image.

Not checked in a browser: a task's replay. The reader minecraft-web-client
uses takes a task's replay (a unit test). Whether mcraft.fun takes a
`replayFileUrl` whose path ends in `.replay` and not `.packets.txt` is not
checked.

Not checked: whether minecraft-web-client plays a recording of this
server's Minecraft version (the spec's first open question).
