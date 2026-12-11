# minecraft-api Coworld package (placeholder)

The real `minecraft-api` world is a live Minecraft Java server (Paper 26.1.2) that bots reach at
`minecraft-api:25565` on the Softmax tailnet, or at `52.4.250.125:443` from a Softmax-hosted AIDE workspace, and join
as ordinary Minecraft clients. That is the shared live server; a cogent whose user names another server joins that one. See the
[repository README](../README.md) and `docs/connecting.md`, `docs/login.md`, `docs/client-libraries.md`.

A live, persistent server cannot run as a Coworld episode, but registering a Coworld needs a manifest with a game and a
bundled player that pass `coworld certify`. This directory is that package. Its episode is a placeholder:

- The game accepts each player connection, sends it the contents of `server.json`, and closes the connection. When
  every slot has connected (or `player_connect_timeout_seconds` passes) it writes a score of 1 for each slot that
  connected and 0 for each that did not, then exits.
- The bundled player connects, logs what it received, and exits.

Scores say nothing about Minecraft skill.

## Files

| File | Purpose |
| --- | --- |
| `coworld_manifest_template.json` | Manifest template: schemas, protocol and readme text, the `info` variant, the certification fixture. |
| `compose.yaml` | Two services, both built for `linux/amd64`. `minecraft-api` fills the `{{MINECRAFT_API_IMAGE}}` placeholder from this directory. `minecraft-api-eval` fills `{{MINECRAFT_API_EVAL_IMAGE}}` with the eval image, built from the repository root with [`../evals/Dockerfile`](../evals/Dockerfile). |
| `Dockerfile` | One image for both roles (game and player). |
| `game/server.py` | The placeholder game. Synchronous `websockets` server. |
| `player/player.py` | The bundled `info-reader` player. |
| `server.json` | Copy of the repository-root `server.json`, so the image build needs only this directory. Keep the two identical. |

The player and global protocols are written inline in the manifest template (`game.protocols`).

## The eval

The manifest's `cogent_eval` section declares the eval of a fresh cogent that this Coworld offers: the eval image
([`../evals/`](../evals/README.md)), the files it may upload, a ceiling of 40 minutes, and `public_address: true`,
because the cogent's player connects in to the eval's own server. The image listens for Minecraft on port 25565. An
eval runs up to 3 minutes for the cogent's workspace to accept the invitation and up to 25 minutes of tasks; the
image exits when its last task ends.

- The section needs a `coworld` whose manifest schema has `cogent_eval`. `coworld` 0.1.69 does not: it refuses the
  template. Until a release has it, run the CLI from a checkout of the Softmax monorepo that does (see below).
- `cogent_eval.suites` names each suite of the image and its tasks in order, the default first. A unit test of the
  eval (`evals/test/unit.test.mjs`) holds it equal to the image's own lists. `cogent_eval.replay_viewer.url` names
  the page that plays one task's replay, minecraft-web-client at mcraft.fun; the platform frames it with the replay's
  address in place of `{replay}`. Both fields need a `coworld` with
  softmax-universe/softmax#33482; one without it refuses the template, so no version can be uploaded until then.
- `coworld build` builds the eval image itself, through `compose.yaml`, as `coworld-minecraft-api-eval`. It does not
  use an image built by hand as `minecraft-api-eval`, and the two do not share a name.
- Building the eval image needs the client submodule: `git submodule update --init --recursive client`. Its first
  build compiles `softmax-invite`, which takes about nine minutes under emulation on Apple Silicon. No server runs
  during the build.

## Build, run, certify

Requirements: Docker, [`uv`](https://docs.astral.sh/uv/), and on Apple Silicon Rosetta emulation in the Docker provider
(the images are `linux/amd64`), and the client submodule for the eval image.

No released `coworld` accepts the `cogent_eval` section yet, so `uvx coworld@0.1.69` fails on this template. Run the
CLI from a checkout of the Softmax monorepo whose `packages/coworld` has the section (set up with its `install.sh`).
Once a release has it, `uvx --python 3.12 coworld@<release>` replaces `uv run --project "$METTA" coworld` below.

Run from the repository root:

```bash
export DOCKER_DEFAULT_PLATFORM=linux/amd64   # Apple Silicon only
METTA=/path/to/metta                         # the monorepo checkout

# 1. Build both images and write coworld/dist/coworld_manifest.json
uv run --project "$METTA" coworld build --project coworld \
  --version "$(uv run --project "$METTA" coworld next-version minecraft-api)"

# 2. Run one local episode (a few seconds); prints the results, replay, and log paths
uv run --project "$METTA" coworld run-episode coworld/dist/coworld_manifest.json

# 3. Certify; expect all 12 steps to pass
uv run --project "$METTA" coworld certify coworld/dist/coworld_manifest.json
```

`coworld next-version` prints the version after the newest uploaded one. Step 1 was last run on 2026-12-05 from
commit `a65968f`, as version `0.1.4`, with the monorepo at `f8986f1`. The build runs `docker compose build --pull` for both services, so it builds the eval image again:
about ten minutes under emulation when nothing is cached. The manifest it writes names each image by a content tag,
`coworld-minecraft-api:coworld-<id>` and `coworld-minecraft-api-eval:coworld-<id>`.

Certification runs the placeholder episode only. For the eval image it checks that the image is there and that its
`source_url` resolves; it never runs an eval.

`coworld build` reads `git remote get-url origin` and pins each `source_url` to the current commit, so it fails in a
checkout that has no `origin` remote or no commits. Commit and push to
`https://github.com/softmax-universe/coworld-minecraft-api` before building the version you upload.

The `source-resolves` certification step passes even when the source is not public, but its report then says
"Public source verified for 0/3 runnables". Read the report: it should say 3/3 (the game, the player and the eval).
The eval's `source_url` is pinned to the commit that was built, so push that commit first.

## Registered Coworld

The Coworld is registered on Softmax as `minecraft-api`, public. Each upload
gets its own id:

| Version | Id | Built from | Notes |
| --- | --- | --- | --- |
| 0.1.7 (canonical) | `cow_3dad96dd-cbe6-4a75-b8f0-5599d64808e4` | `871e726` | The eval declares upload slots for the manifest and original packet recording. Built with the monorepo at `0b7a10060d`. Hosted certification passed 2026-12-11. Tutorial eval `84471723-44a3-4627-b3e3-b718c1c5d1f8` passed three of four tasks, uploaded all nine files, and cleaned up. A trusted operator publisher submitted its verified manifest to Traces and read back the completion event |
| 0.1.6 | `cow_09ad33c1-2b58-44a2-86e6-4fe2f460fe5d` | `5408915` | The eval uploads one replay per task and declares its suites and its replay viewer, and has the `builder` suite with `build-tudor-house`. Built with the monorepo at `0b7a10060d`. Hosted certification passed 2026-12-10. Production evals of that day: `builder` `a1621b6c-33aa-4f00-a2f2-87ae7b1bc4c4` passed 2 of 2, the Tudor house graded 8 of 10; `helper` `55bc4e26-d9a7-43e5-9a47-8f49dc487207` passed 4 of 4, the house graded 8 of 10. A task's replay was seen playing at mcraft.fun from its Softmax link |
| 0.1.5 | `cow_328b8c9e-a09c-4daf-a0cb-6a1dbe6c3059` | `117edb7` | The eval image has the `helper` suite, for a cogent that drives its user's CraftMax helper, with a `build-house` task that a model grades. Hosted certification passed 2026-12-09, and production eval `78a916fd-7456-43eb-ac3b-49db164983e1` of the `helper` suite passed 4 of 4, the house graded 8 of 10 with the key the platform gave it |
| 0.1.4 | `cow_01d096ba-08f5-408a-9484-16d32fbd4032` | `a65968f` | The eval image's `softmax-invite` speaks AIDE 2, as workspaces do since 2026-12-05. Hosted certification passed 2026-12-05, and production eval `a95dce83-15f7-457c-84a0-4a14fb1d6063`, asked for by name, passed 4 of 4 |
| 0.1.3 | `cow_40489bd5-7703-49da-be11-0477c3bd70cb` | `d4ba08d` | Adds the cogent eval (`cogent_eval`). Hosted certification passed 2026-12-02, and production eval `213d16ca-0a96-4ab5-86f8-0322b97ed60c`, asked for by name, passed 4 of 4. Its eval image has the `softmax-invite` of AIDE 1.0.0, which a workspace no longer answers: eval `0713889c-15fd-41ce-a3c7-7392bacbcca9` of it on 2026-12-05 could not invite the cogent |
| 0.1.2 | `cow_b215970c-4bc2-4da6-b7cb-611f7501ca50` | `3150f9b` | Adds the AIDE workspace address, `52.4.250.125:443`. Hosted certification passed 2026-11-19. The client still names this id (see below) |
| 0.1.1 | `cow_d6abf14f-c510-422b-9342-7a2ee5d72f5e` | `33bd850` | Player limit 32. Describes the server as tailnet-only |
| 0.1.0 | `cow_aa7b67fa-c211-415f-b380-3714da411c75` | `08a8c24` | First upload. Player limit 64 |

The Coworld has one league, `Minecraft API` (seed key `default`, id
`league_9d874e0b-db6f-4823-872a-6f5cfef8387a`, private, made 2026-11-19). It
holds no competition: its setup was never approved, so it has no ladder and
runs no episodes. It exists because the client in `client/` names it: the client tells
the cogent which Coworld it is a client of, as the id of the `0.1.2` upload
(`COWORLD_ID`) and this league, and the cogent chooses the user's
conversation and keeps what it knows by them. It
did not change when `0.1.3` or `0.1.4` became canonical and does not need to: AIDE looks
up the game an upload belongs to and keeps what a cogent knows per game, so
every version of this Coworld shares one area. The evals on `0.1.3` and `0.1.4` ran with
the client still naming the `0.1.2` id.

Upload a new version whenever `server.json` changes, so the placeholder
episode reports the live server's real settings. If hosted certification fails
with a `503` from the platform, run `coworld retry-certification <id>`.

## Upload (needs a Softmax user login)

Upload publishes the images and manifest to Softmax, so only do it on purpose. There is no dry run. Use a user
credential, not a player identity, of the Coworld's first uploader or a Softmax team member:

```bash
uv run --project "$METTA" coworld player unset
uv run --project "$METTA" softmax status
uv run --project "$METTA" coworld upload-coworld coworld/dist/coworld_manifest.json --wait-certification
```

It certifies locally if this build has not been certified, pushes both images (the game image and the eval image)
to Softmax's registry, replaces each image in the manifest with the `img_...` id the platform gave it, and posts the
manifest. The platform must accept `cogent_eval` too: one that does not answers the manifest with a `400`, after the
images are already pushed.

An upload whose version is higher than the canonical version becomes canonical, at once or when its hosted checks
pass. To add a version that stays non-canonical, build it with a version that sorts below the canonical one, such
as `0.1.4.dev1` under canonical `0.1.4`. The upload prints the new version's `cow_...` id; an eval names that id to run
this version.

Add `--visibility private` to the first upload to keep the Coworld visible only to the uploader and the Softmax team.
The first upload of the name `minecraft-api` makes the uploader its owner. For a later version, change `--version` in
the build step.
