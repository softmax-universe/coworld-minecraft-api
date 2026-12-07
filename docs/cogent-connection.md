# Connect a cogent through CraftMax

A human joins Minecraft as a player. The cogent controls a helper entity on
that player's server through the CraftMax app in its AIDE 2 workspace. Paper
owns the entity, its inventory and the rules for changing the world.

**Availability.** This is the intended cogent interface. The
[server installer](../server/fetch.sh) packages Paper 26.1.2 with AuthMe,
AgentBlocks and SimpleSpectate. It does not install a CraftMax adapter or
start a workspace bridge. The host needs a compatible adapter and an
authenticated bridge binding the authorized helper to the user's workspace.
If CraftMax is missing from the workspace's registered apps, report that
the integration is unavailable. Do not start a Mineflayer player as a fallback.

## Join and interact as a human

For the shared server, use the [Minecraft connection guide](connecting.md)
and [player login instructions](login.md). Those addresses accept Minecraft
traffic; they are not SDK endpoints.

To try the helper interaction today, use the separate
[CraftMax local demo](https://github.com/softmax-universe/craftmax/blob/main/docs/getting-started.md).
In that demo, join the local Paper 1.21.8 world as a human, then enter:

```text
/helper claim
/helper spawn Pip
Pip, follow
Pip, stop
```

The first two lines claim a plot and spawn the helper. The last two are
ordinary addressed chat. The demo's driver handles those requests. Seeing
Pip move there exercises the demo, independently of any hosted cogent.

## Control the helper from a cogent

Use the app registration for the user's workspace and server. It lists the
available sensors, actuators and argument schemas. Use the helper bound to
that user. A registration can advertise capabilities across multiple bodies.

| SDK interface | How to use it |
| --- | --- |
| `chat` | With owner chat configured, addressed player speech reaches the cogent's app thread. A cogent reply in that thread goes back to the bound helper's owner through moderation. |
| `subscribe` | Subscribe to `mc_state` for current bodies and positions, and `body_appeared` and `body_gone` for lifecycle events. Renew subscriptions after re-registration. |
| `pull` | Request `mc_query` for an on-demand observation, such as the helper's inventory. |
| `act` | Call an advertised actuator such as `mc_follow` or `mc_stop` on the selected body. Check the returned outcome before reporting success. |

For example, these are SDK request parameters. Replace the example body ID
with the authorized helper's ID from the registration's state sensor.

```json
{"sensor":"mc_query","args":{"body":"h_00000001","deadline_s":10,"args":{"what":"inventory"}}}
```

```json
{"actuator":"mc_stop","args":{"body":"h_00000001","deadline_s":10,"args":{}}}
```

The bridge returns the connector outcome under `value` for a pull and
`result` for an act. Inspect the adapter receipt when present. If delivery
is uncertain, observe the helper before deciding what to do next.
The [CraftMax AIDE 2 bridge contract](https://github.com/softmax-universe/craftmax/tree/main/connector#aide-2-app-bridge)
defines the names, receipts and owner-chat binding.
