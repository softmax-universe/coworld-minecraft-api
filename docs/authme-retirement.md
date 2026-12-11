# AuthMe Retirement & Identity Cutover Guide (Phase 4B -> Phase 5B)

This guide covers moving `minecraft-api` off offline-mode + `AuthMe` onto:

1. **Online-mode human ingress** via Velocity (`online-mode = true`, port `25565`) with modern forwarding (`HMAC-SHA256`) to a loopback-isolated Paper backend (`127.0.0.1:25566`), protected by `server/nftables-minecraft-api.nft`.
2. **`/link` RFC 8628 Device Code linking** binding verified Mojang online-mode UUIDs to `https://identity.softmax.com` subjects (`sub`), handled by `server/identity/device-link.mjs` and the `SoftmaxLink` Paper plugin (`server/plugins/softmax-link/`).
3. **Separate authenticated Cogent/agent bot ingress** (`server/identity/bot-ingress.mjs`, TCP `25570` + tailnet control API `25571`) verifying `identity.softmax.com` RS256 JWKS JWTs (`service` and `representation` tokens) without ever putting the human-facing server in offline mode.

## Transition Flags (Zero Breakage in Phase 4B)

- `MC_LEGACY_AUTHME` (default `1` during Phase 4B):
  - `1` (default): `fetch.sh`, `fetch-libraries.sh`, and `start.sh` continue installing and running `AuthMe` while emitting a deprecation warning. Existing evals and bots continue unchanged.
  - `0`: `fetch.sh` skips `AuthMe.jar` and removes any previously installed `plugins/AuthMe.jar` while preserving `plugins/AuthMe/` data for audit; `fetch-libraries.sh` skips AuthMe Maven libraries; `start.sh` refuses to boot if `AuthMe.jar` is present.
- `MC_AUTH_MODE`:
  - `legacy-authme` (default while `MC_LEGACY_AUTHME=1`)
  - `online-proxy` (default when `MC_LEGACY_AUTHME=0`): `start.sh` fails closed unless `server-ip=127.0.0.1` (or `::1`), `config/paper-global.yml` enables Velocity modern forwarding with `online-mode: true`, and `plugins/AuthMe.jar` is absent.
  - `online`: standalone Paper with `online-mode=true` and `plugins/AuthMe.jar` absent.

## Player UUID Migration Procedure

Offline-mode players use UUIDv3 (`UUID.nameUUIDFromBytes("OfflinePlayer:<name>")`). Switching to online mode without migrating UUIDs causes players to lose inventory, advancements, stats, operator entries, and `AgentBlocks` ownership.

1. Stop the Minecraft server and take a backup (`sudo systemctl start minecraft-api-backup`).
2. Prepare a JSON mapping file (`mappings.json`):
   ```json
   [
     {
       "username": "Alice",
       "kind": "human",
       "targetUuid": "11111111-2222-4333-8444-555555555555",
       "softmaxSub": "usr_alice"
     },
     {
       "username": "cogent_alpha",
       "kind": "bot",
       "softmaxSub": "svc_cogent_alpha"
     }
   ]
   ```
   Bot entries automatically derive their collision-free deterministic UUIDv5 from `softmaxSub` (`softmax:minecraft-bot:v1:<sub>`) when `targetUuid` is omitted.
3. Run a dry run first:
   ```sh
   node server/identity/migrate-authme.mjs \
     --server-dir /opt/minecraft-api \
     --map mappings.json
   ```
4. Apply the migration:
   ```sh
   node server/identity/migrate-authme.mjs \
     --server-dir /opt/minecraft-api \
     --map mappings.json \
     --apply
   ```
   This atomically backs up and migrates `world/playerdata`, `world/advancements`, `world/stats`, `ops.json`, `whitelist.json`, `banned-players.json`, `usercache.json`, `plugins/AgentBlocks/placements.db`, and writes the verified bindings into `identity/identity-links.json` (mode `0600`).
5. Render and validate online-mode proxy + Paper + nftables configs (`server/identity/proxy-firewall.mjs`), deploy with `MC_LEGACY_AUTHME=0 MC_AUTH_MODE=online-proxy`, enable `minecraft-api-identity.service`, and verify external connections to port `25566` are dropped by nftables.

## Phase 5B Deletion Checklist

Once production cutover is complete and verified:

- Delete `AUTHME_VERSION`, `AUTHME_URL`, `AUTHME_SHA512` from `server/versions.env`.
- Delete `server/authme-libraries.lock`, `server/fetch-libraries.sh`, `server/lock-libraries.sh`, and `server/config/plugins/AuthMe/`.
- Remove the `MC_LEGACY_AUTHME=1` branches from `server/fetch.sh` and `server/start.sh`.
- Update `evals/dev/start-offline.sh` and `evals/players.mjs` to use the authenticated bot ingress instead of `AuthMe`.
