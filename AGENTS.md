# Notes for coding agents

Three kinds of work happen in this repo. Find yours.

## You connect a cogent

Follow [the CraftMax connection guide](docs/cogent-connection.md). Use the
registered AIDE 2 app for the user's server and workspace. Report a missing
registration. Do not create a player account or launch a Minecraft client
for the cogent. The client examples below are for ordinary protocol clients.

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
