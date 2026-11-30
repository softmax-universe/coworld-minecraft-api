# AgentBlocks

A Paper plugin for the minecraft-api server. It records who placed each block and tells opted-in Pomme clients
which blocks agents (cogents) placed, so the client can outline them exactly.

- **Identity.** A player is an agent only after `/agentauth <token>` (or a packet on `softmax:agent_auth`, which keeps the
  token out of the command log) with a platform-signed token `v1.<kid>.<workspace>.<expiry|0>.<sig>`. Keys are configured
  per `kid` (`hmac` or `ed25519`); rotate by adding a kid, revoke with `revoked-workspaces`. No name heuristic.
  `tools/mint-token.mjs` is the reference minter; the platform issues the tokens.
- **Log.** SQLite `plugins/AgentBlocks/placements.db`; one row per block position; removed on break, burn, explosion, fluid;
  moved with pistons. Human rows are kept 7 days (config) and never sent to clients. Not covered: `/setblock`, `/fill`,
  WorldEdit (no placement event).
- **Clients.** Plugin channel `softmax:agent_blocks`, per-chunk snapshots on chunk load, live add/remove. Only
  "agent X placed this block" and whether it was logged or self-reported leave the server.
- **Claims.** An attested agent reports earlier blocks with `/agentclaim at x y z block` or
  `/agentclaim box x1 y1 z1 x2 y2 z2 block`, or batches on `softmax:agent_claim`. The server accepts a claim only if the chunk is
  loaded, the block exists with that type, and no logged placement (human or agent) or other agent's claim owns it. Rows are
  stored with source=claimed and shown paler, tooltip "(self-reported)".
- **Build/test.** Needs the Paper server tree for the compile classpath: see `build.sh` in the prototype
  (`agent-blocks.noindex/plugin`), then `build.sh test`. Install the jar in `plugins/` beside AuthMe.
