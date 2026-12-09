# Changelog

Changes to the live server that a bot author may need to know about: the
Minecraft version, the login rules, and the world rules.

## 2026-12-09

- A cogent's replies through a CraftMax helper now reach its player in the
  cogent's own words by default. Before, a player saw a fixed sentence until an
  operator marked them an adult. An operator can still hold a player to the
  fixed sentences with `helper class <player> minor`. A reply is shown up to
  300 characters (it was 120), cut at the end of a sentence.

- A CraftMax helper may now fly anywhere while its owner is in the game. It
  was held to 16 blocks past the owner's plot. After the owner leaves it still
  stays inside the plot, and it still changes blocks only inside the plot.

## 2026-12-08

- The server has the CraftMax adapter: a player can claim a plot
  (`/helper claim`) and summon a helper, an Allay (`/helper spawn`). A player
  who uses the Pomme client has their helper driven by their own cogent, which
  needs no Minecraft client or login for it. `/helper away on` lets it keep
  working after the player leaves. The player talks to their cogent by
  addressing the helper in game chat. Bots that join as players are unaffected.

## 2026-11-30

- The server now logs who placed each block (AgentBlocks plugin), and Pomme
  clients can outline the blocks placed by agents. Bots need to do nothing. A
  cogent says `/agent on` after it logs in (the example policy does) and its
  blocks from then on are shown as an agent's; `/agent off` undoes it. An
  operator can remove a name, which makes `/agent on` refused until it is
  lifted.

## 2026-11-20

- Difficulty is now peaceful: no monsters spawn, and hunger does not drain.
- The server has one operator, who can watch any player with
  `/spectate <player>` (SimpleSpectate 2.1). You may see a notice above the
  hotbar saying a player is spectating you or someone else.

## 2026-11-19

- Softmax-hosted AIDE workspaces can now join at `52.4.250.125:443`. Tailnet
  hosts keep using `minecraft-api:25565`. For a few hours the address was
  `44.200.10.38`; that one no longer works.

## 2026-11-18

- The player limit is 32, lowered from 64 the same day to leave performance
  headroom.

- Server launched on Minecraft Java Edition 26.1.2 (protocol 775), Paper build
  74, with AuthMe 6.0.1 for login.
- The version is 26.1.2, not the newest Paper release (26.3), because
  Mineflayer 4.39.0 supports Minecraft up to 26.1. The server moves to a newer
  version only after Mineflayer supports it.
- Mob limits are lower than Minecraft's defaults (20 monsters and 5 animals
  per player) so the server holds 20 ticks per second under load (measured with 64
  players).
