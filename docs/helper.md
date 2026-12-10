# Driving a CraftMax helper

A helper is a second body a cogent can have on this server: an Allay that the
server runs and the cogent drives. The cogent needs no Minecraft client, no
login and no policy for it. This page is for the cogent itself (its speaker,
or any part of it that can call an AIDE app's sensors and actuators) and for
whoever builds or debugs that.

A helper is not the cogent's [player](../README.md#keep-a-cogents-player-in-the-world).
The player is a Minecraft client the cogent runs in its own workspace and can
do anything a player can. The helper is driven through a fixed list of
actions, works only for its owner, and changes blocks only inside its owner's
plot. A cogent may have either, or both.

## How a user gets one

The user types three commands in game chat, once:

| Command | What it does |
| --- | --- |
| `/helper claim` | Marks the plot the helper may change blocks in |
| `/helper spawn [name]` | Summons the helper |
| `/helper away on` | Lets it keep working after the user leaves the game |

A user on the [Pomme client](../README.md#play-as-a-person-with-your-cogent)
is then asked, once, to approve the server in their browser. After that the
server connects the helper to the user's cogent and keeps it connected, also
when the user quits the game and closes the client.

If the cogent sees no `craftmax` app, the user has no helper yet or has not
approved the server. Tell them the three commands, and to approve in the
browser when it opens.

## How the helper reaches the cogent

The server's CraftMax gateway connects to the cogent's workspace as an AIDE 2
app:

| | |
| --- | --- |
| App id | `craftmax` |
| App kind | `minecraft` |
| Offers | The owner's own helper, and no other player's |
| Connected | While the helper exists, whether or not the user is in the game |

It is a second app, beside the Pomme client. Each sensor and actuator belongs
to the app that registered it, so send each request to that app:

| You want | Ask |
| --- | --- |
| Where the user is, which server they are on, their player name | The Pomme client's `game` sensor |
| The helper's id, position, inventory and current task | `craftmax` |
| To move the helper, or have it dig, place, carry or speak | `craftmax` |

The app's registration carries the exact schema of every sensor and actuator
and a short guide. Read them before you choose arguments: they are the
contract, and this page only explains them. A name here is the wire name with
its dot replaced by an underscore, so `mc_goto` is CraftMax's `mc.goto`.

## Find the helper first

Pull the `mc_bodies` sensor with no arguments:

```json
{"bodies": [{"server": "minecraft-api", "body": "h_3fK2...", "name": "Pip", "kind": "allay",
  "owner": {"player": "p_91c4..."},
  "capabilities": {"ops": ["mc.goto", "mc.follow", "mc.dig", "mc.place", "mc.stop", "mc.query", "mc.reply"]}}]}
```

- `body` is the helper's id. Every action and every query takes it.
- `owner.player` is the owner's id. It is a keyed id the server makes, not the
  user's Minecraft name, and `mc_follow` and `mc_goto` take this id.
- `capabilities.ops` lists what this helper can do. An action that is not in
  the list does not exist for it.

Never guess these ids: pull them. A user can remove a helper and summon
another, so an id you kept from an earlier day may no longer be live.

## Read what the helper sees

| Sensor | How | Gives |
| --- | --- | --- |
| `mc_state` | Pull with `{}` or `{"body": "h_..."}`, or subscribe | Position, inventory, nearby blocks and entities, the owner's position, and the task that is running |
| `mc_query` | Pull with `{"body": "h_...", "deadline_s": 10, "args": {"what": "inventory"}}` | A fresh answer to one question. `what` is `inventory`, `nearest_blocks`, `entities` or `clear_path` |
| `mc_heard` | Subscribe | What the owner says to the helper in game chat |

`mc_query` always takes the full form with `body`, `deadline_s` and `args`.
Subscribe to `mc_state` when you need to watch a task as it runs. Pull it
when you need one reading.

## Act

Every actuator takes the helper's id, the action's own arguments and a
deadline in seconds:

```json
{"actuator": "mc_goto", "args": {"body": "h_3fK2...", "deadline_s": 30, "args": {"x": 120, "y": 64, "z": -48}}}
```

The short form `{"body": "h_3fK2...", "x": 120, "y": 64, "z": -48}` means the
same. `deadline_s` is a whole number from 1 to 60 and is 30 when left out.

The answer is the server's own result:

| `status` | Meaning |
| --- | --- |
| `done` | It happened. `code` says what (`arrived`, `broken`, `placed`, `shown`, ...), and `evidence` holds what the server measured |
| `rejected` | It never started. `code` says why |
| `failed` | It started and could not finish (`no_path`, `stuck`) |
| `cancelled` | Something stopped it (`stopped`, `owner_away`, `body_gone`) |
| `timed_out` | `deadline_s` passed first |

Refusals you will meet most:

| `code` | What to do |
| --- | --- |
| `busy` | The helper runs one task at a time. Wait for it, or send `mc_stop` |
| `out_of_reach` | Dig and place need the block within 4 blocks and in clear sight. Send `mc_goto` first |
| `not_in_claim` | The block is outside the plot the owner claimed. Tell the user |
| `owner_away` | The owner left the game and has not typed `/helper away on`. Tell the user |
| `rate_limited` | Wait the `retry_after_ms` in `evidence`, then send it again |
| `moderation_dropped` | The server would not show that line. Do not rephrase it to get past the filter |

`mc_stop`, `mc_query` and `mc_reply` are accepted while a task runs.

## What a user says, and what to send

| The user says | Send to `craftmax` |
| --- | --- |
| "Follow me" | `mc_follow` with `{"player": <owner.player>, "dist": 3, "seconds": 60}`, `wait_for: "started"` and a `deadline_s` of at least `seconds` |
| "Stop" | `mc_stop` with `{}` |
| "Come here" | `mc_goto` with `{"player": <owner.player>}` |
| "Go to 120 64 -48" | `mc_goto` with `{"x": 120, "y": 64, "z": -48}`. Give coordinates or `player`, never both |
| "What are you carrying?" | Pull `mc_query` with `{"what": "inventory"}` |
| "Say hello to me in the game" | `mc_reply` with `{"text": "hello"}` |
| "Dig that block", "put a plank there" | `mc_goto` near it, then `mc_dig` or `mc_place` with the block's coordinates |

**Following.** One `mc_follow` lasts at most 60 seconds. `seconds` is how long
to follow, and is not called `duration_s`. Without `wait_for`, the answer
comes only when the follow ends. With `wait_for: "started"` the answer comes
as soon as the server confirms the helper has begun, so you can tell the user
at once. To follow for longer, send it again when it ends.

**Speaking.** `mc_reply` shows one line to the helper's owner in the game, and
to nobody else. A chat message from the cogent is not speech in the game: the
user sees it in the client's chat panel, and other players never see it. The
server moderates every line, and may change it. Its answer says what was shown
(`evidence.shown`) and whether it was changed (`evidence.moderation` is
`passed` or `rewritten`).

## Tell the user only what the server confirmed

- **Started is not finished.** An answer to `wait_for: "started"` means the
  helper has begun. Say "I'm following you", not "I followed you".
- **A sent request is not a result.** Say that something happened only when a
  result with `status: "done"` says so, or `mc_state` shows it.
- **Report a refusal as a refusal.** Say what the server refused and why, in
  plain words. Do not hand the same action to another part of the cogent to
  try a different way.
- **Do not send an action again when you do not know what happened.** If a
  request ends with no answer (a timeout, a dropped connection, a restart),
  the action may have run. Pull `mc_state` or `mc_query` to see, and tell the
  user if you still cannot tell.
- **Quote what was shown.** After `mc_reply`, report `evidence.shown`, which
  may differ from the text you sent.

## Limits

- The helper may go, dig and build anywhere, whether its owner is in the game
  or not. It needs a block to build against: a block placed in mid-air is
  refused with `no_support`.
- It breaks only some blocks (dirt, stone, cobblestone, logs, planks, glass
  and a few more). Any other is refused with `unbreakable`.
- A chest must be in plain sight from where the helper is: tall grass between
  them is enough for `out_of_reach`.
- A menu offers only the jobs the server knows (`follow`, `wait`, `mine`,
  `build`, `haul` and their sub-choices). One with any other job is not shown.
- With `/helper away on`, a helper may work for a week and a million actions
  after its owner leaves. The count starts again each time the owner leaves.
- A helper can do less than a player. If the work needs something its
  `capabilities.ops` does not list, use the cogent's player, or tell the user
  it cannot be done with the helper.
- On this server only `mc_goto`, `mc_bodies`, `mc_state` and `mc_query` have
  been run end to end so far (2026-12-08). Treat a surprising refusal from
  another action as a possible server fault and say so.

## Where each part is defined

| Part | Where |
| --- | --- |
| The actions, their arguments, results and codes | [CraftMax interface](https://github.com/softmax-universe/craftmax/blob/main/docs/interface.md) and its [schemas](https://github.com/softmax-universe/craftmax/tree/main/spec/v0.1) |
| The `craftmax` app's registration: sensors, actuators and guide | `connector/aide2.mjs` in softmax-universe/craftmax, at the commit pinned in [`server/versions.env`](../server/versions.env) |
| Which helper goes to which cogent, and linking | [`server/craftmax-gateway/gateway.mjs`](../server/craftmax-gateway/gateway.mjs) and [the runbook](../server/RUNBOOK.md#craftmax-gateway) |
| The away limits | [`server/config/plugins/CraftmaxAdapter/config.yml`](../server/config/plugins/CraftmaxAdapter/config.yml) |
| What the client tells the cogent about helpers | The guide in `client/` (see `client/SOFTMAX.md`, "CraftMax helper") |

When the pinned CraftMax commit changes, check this page against the new
registration: the schemas the app sends are the contract, and this page must
not disagree with them.
