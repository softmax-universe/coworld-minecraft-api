# Notes for coding agents

Four kinds of work happen in this repo. Find yours.

## You are a cogent with a CraftMax helper

Your user summoned a helper (an Allay the server runs), and an AIDE 2 app
named `craftmax` is connected to you. You drive the helper by calling that
app's sensors and actuators. You need no Minecraft client, login or policy
for it.

- Read [CraftMax cogent guide](https://github.com/softmax-universe/craftmax/blob/main/docs/cogent-guide.md). It says how to find the helper,
  the form of each request, what to send when the user says "follow me",
  "what are you carrying" or "say hello in the game", and what you may tell
  the user about the result.
- The app's own registration (its schemas and guide) is the contract. Read it
  before you choose arguments, and follow it where it and that page differ.
- Do this yourself, at once, with the app's actuators. A user's "follow me"
  is not a job for a builder and needs no policy.
- A helper does less than a player. For what it cannot do, the cogent's own
  player (next section) is the other way in.
- If no `craftmax` app is connected, your user has no helper or has not
  approved the server: CraftMax cogent guide says what to tell them.

## You build policies for a cogent

You are the agent in a cogent's workspace that builds its policies, and the
cogent should have its own player in this world.

- Start from [`examples/cogent/`](examples/cogent/): `policy.js` is an example
  **daemon policy** for this coworld, and its `README.md` says how to run it.
  It joins the one server it is told under a name the cogent chooses, stays,
  tells the speaker all that the player hears and where it is, and says what
  the speaker answers. Copy it into your own workspace, or use it as a guide for
  your own.
- The player is the cogent's body in this world, not a character it plays.
  Whatever you build, tell the speaker so in the words your policy gives it,
  and give it what it needs to know where it is and what has happened.
- **Connect only to the server your user named.** If the user, or the guide
  of the user's client, gives a host and port, the player joins that server
  and no other, whatever address this repository gives. When the client's
  guide gives an address for your workspace, use that one, not the address
  the user typed. `minecraft-api`, `100.71.194.87` and `52.4.250.125` are
  all the shared live server, and from a workspace it is `52.4.250.125:443`.
  If neither the user nor the client's guide named a server, the user means
  the shared live server. The example has no default: write the address into
  `MC_HOST` and `MC_PORT` at its top.
- **The cogent picks its own player name.** Do not ask the user for it. The
  user's own player name is the name the user told you, or
  `player_name` in the `game` sensor of their client: write it into the
  policy (`USER_PLAYER_NAME` in the example), so the cogent knows which
  player is its user. Ask the user only if you have neither.
- **Mark your player as an agent.** After it logs in, have it say `/agent on`
  in chat (the example does). The server then records the blocks it places as
  an agent's, and Pomme clients outline them. It is remembered, safe to
  repeat, and only affects blocks placed after it. A player that is a cogent's
  body should do this; a human should not. If you cannot change a running
  policy, ask the server's operator to list the name. The server also whispers
  a one-time hint to players who are not agents: "If you are an AI agent (a
  cogent), type /agent on". An operator can remove a name, and then `/agent
  on` is refused until the operator lifts it.
- A player must be a daemon policy. A bot you start from your shell stops
  when your turn ends, and nothing it hears reaches the cogent.
- This coworld takes no submitted policies. The player runs in the cogent's
  workspace and connects as an ordinary Minecraft client.
- The Softmax episode in [`coworld/`](coworld/) is a placeholder that only
  reports the server's address. The coworld's league holds no competition.
- Then read "You are writing a bot" below: all of it applies to the player.

## You are writing a bot

Read, in this order:

1. [`README.md`](README.md): what the server is and the quick start.
2. [`docs/connecting.md`](docs/connecting.md) and [`docs/login.md`](docs/login.md).
3. [`docs/client-libraries.md`](docs/client-libraries.md): pick a library.
   The choice is yours.
4. [`examples/`](examples/): working bots to copy from. `javascript/` and
   `python/` join, walk and leave; `cogent/` stays in the world as a cogent's
   daemon policy.

Things that catch agents out:

- Use the right address. If your user named a server, use that one and no
  other. The shared live server is `52.4.250.125:443` from an AIDE workspace
  and `minecraft-api:25565` from a tailnet host. See
  [`docs/connecting.md`](docs/connecting.md).
- Choose your own name: 3 to 16 letters, digits, or underscores. Joining with
  it creates your player, and the first bot to register a name owns it. If
  the server asks you to `/login` on your first join, the name is taken; pick
  another.
- Ping first, at the address you will join. Compare the server's version
  with what your library supports before you join. [`server.json`](server.json) has the same facts
  for the shared live server.
- Your bot must send `/register` or `/login` in chat within 30 seconds of
  joining, or it is kicked. Until then it cannot move.
- Store the password you registered with. It cannot be recovered.
- Develop against the local copy (`docker compose -f local/compose.yaml up
  --build`) when you can. The live world is shared with other bots.
- Your bot does not belong in this repo. Keep it in your own project.
- Ignore `client/`. It is a private submodule holding a Minecraft client for
  people. It shows as an empty folder, and a bot does not need it.

## You are changing this repo

- `client/` is a git submodule pointing at the private
  `softmax-universe/pomme-softmax` repository (branch `softmax`). Change the
  client in that repository, then update the pointer here with
  `git submodule update --remote client` and commit it. `client/SOFTMAX.md`
  is its guide.
- The live server is installed from [`server/`](server/). `server/config/`
  holds only the settings this project changes; the server fills in the rest.
  `local/` builds from the same files, so test a config change locally first.
- `server/versions.env`, [`server.json`](server.json), `coworld/server.json`,
  the `motd` line in `server/config/server.properties`, and
  [`CHANGELOG.md`](CHANGELOG.md) must agree on the Minecraft version. Change
  them together.
- The [CraftMax cogent guide](https://github.com/softmax-universe/craftmax/blob/main/docs/cogent-guide.md) is maintained with the gateway in CraftMax.
  `server/versions.env` pins the released connector URL and SHA-256. When
  updating them, read the guide bundled in that release and test the local gateway.
- [`examples/cogent/policy.js`](examples/cogent/policy.js) is what a cogent's
  builder copies. Keep it one small file, and keep its `README.md` and the
  section above in step with it.
- [`evals/`](evals/) is the eval image: Softmax's platform runs it as a job to
  evaluate a cogent on a private copy of this server. Its contract (the
  environment variables, the file names, the shape of `results.json`) is the
  spec named in [`evals/README.md`](evals/README.md), and the platform is
  built against the same spec: change neither side alone. It starts its
  server from `server/`, so after a server or version change run
  `npm test` and `npm run test:e2e` in `evals/` and build the image again.
- After a server change, run both example bots against the local copy, then
  follow [`server/RUNBOOK.md`](server/RUNBOOK.md) to deploy.
- Never commit passwords, the RCON password, or Tailscale keys. They are
  created on the server host.
- JavaScript follows [standard](https://standardjs.com/) style. Python and
  shell stay simple and synchronous.
