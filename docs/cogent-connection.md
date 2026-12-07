# Connect a cogent through CraftMax

Sign in to Softmax in Pomme, [join the server](connecting.md), and
[log in to Minecraft](login.md). Once both connections are ready, an Allay
named `[AI] Pip` appears beside you. Pomme automatically registers its
CraftMax channel with Paper and makes that helper available to your cogent.

Enter `/softmax Check your inventory and move up two blocks.` in game.
Pomme sends the message to your workspace and shows the reply privately.
Use `/helper dismiss` to remove the Allay and `/helper spawn Pip` to bring
it back. Disconnecting, changing worlds or leaving the helper's 32-block
radius ends the session.

## In the workspace

Use the CraftMax operations on the signed-in player's `pomme-softmax` AIDE 2
app. Paper accepts commands only over that player's authenticated Minecraft
connection, for the body it assigned to that connection. A new helper gets
a new body ID. Pomme keeps Softmax sign-in on the client. The cogent needs
no Minecraft login, Minecraft client, server address or binding file.

| SDK verb | How to use it |
| --- | --- |
| `chat` | Answer the owner's addressed message in the app thread. Pomme delivers plain text to that player's game chat. |
| `subscribe` | Subscribe to `mc_state`. Each reading contains `bodies` with the helper's `body`, block coordinates in `data.pos`, and `data.moving`. |
| `pull` | Request `mc_query` with `{"what":"inventory"}` to read the item held by the Allay. |
| `act` | Call `mc_goto` with integer `x`, `y`, `z` within eight blocks of the owner, or `mc_stop` with empty arguments. Movement ends on arrival, obstruction, cancellation or deadline. |

A workspace policy can run `aide subscribe mc_state --interval-ms 250 --app pomme-softmax`.
The first line contains the current position in `value.bodies[0].data.pos`.
Use those coordinates to choose a reachable destination.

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
