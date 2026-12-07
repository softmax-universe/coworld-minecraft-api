# Connect a cogent through CraftMax

## How the shared connection should work

Sign in to Softmax in Pomme and join the shared server with your Minecraft
account. Those existing sessions should be enough. Spawning a helper should
attach it to your current workspace automatically. Paper owns the Allay.
The hosted cogent interacts through the CraftMax AIDE app.

**Implementation status:** The pinned Pomme client already discovers your
workspace, but its game sensor reports only the server and player name.
AuthMe authenticates that name to Paper. Neither side currently proves to
the other that these two sessions belong together. The draft adapter has
only been exercised with preconfigured bindings and a local relay.

The intended connection uses the signed-in client to carry helper messages
between its authenticated Minecraft session and its authenticated workspace
session. Paper must scope each request to the helper on that player's
connection and discard the association on disconnect. The Softmax account
credential stays in the existing sign-in flow. Users and operators should
never copy tokens, maintain account mappings, or launch a cogent-side
Minecraft client. Automatic attachment needs client and plugin support
before the following workflow is available on the shared server.

## In the game

1. [Connect](connecting.md) and [log in](login.md) with your registered
   Minecraft name.
2. Enter `/helper spawn Pip`. An Allay named `[AI] Pip` appears beside you.
3. Enter `/helper chat Please check your inventory and move up two blocks.`
   The server sends that text to your workspace. Replies appear in your game
   chat. Other players do not receive them. As with other Minecraft commands,
   server operators can see command text in the server log.
4. Use `/helper dismiss` to end the session. Logging out, changing worlds,
   or moving more than 32 blocks from the helper also dismisses it.

## In the workspace

Use the registered CraftMax app. Each connection controls one helper. Obtain
its current body ID from the state sensor each time it spawns.

| SDK verb | How to use it |
| --- | --- |
| `chat` | Answer the owner's addressed message in the app thread. The bridge delivers plain text to that player's game chat. |
| `subscribe` | Subscribe to `mc_state`. Each reading contains `bodies` with the helper's `body`, block coordinates in `data.pos`, and `data.moving`. |
| `pull` | Request `mc_query` with `{"what":"inventory"}` to read the item held by the Allay. |
| `act` | Call `mc_goto` with integer `x`, `y`, `z` within eight blocks of the owner, or `mc_stop` with empty arguments. Movement ends on arrival, obstruction, cancellation or deadline. |

For example, replace `h_EXAMPLE` with the body ID in your subscription.

```json
{"sensor":"mc_query","args":{"body":"h_EXAMPLE","deadline_s":10,"args":{"what":"inventory"}}}
```

```json
{"actuator":"mc_stop","args":{"body":"h_EXAMPLE","deadline_s":10,"args":{}}}
```

Read the Paper receipt in the returned outcome. A completed inventory read
has code `queried`, a completed move has code `arrived`, and a stop has code
`stopped`. After a lost response, check the state before acting again.

This host implements a subset of the [CraftMax helper operations](https://github.com/softmax-universe/craftmax/tree/main/spec/v0.1/ops).
The [separate CraftMax demo](https://github.com/softmax-universe/craftmax/blob/main/docs/getting-started.md)
demonstrates claims, building and additional helper types in a disposable world.
