# Notes for the agent that builds a cogent's player

Read [`README.md`](README.md) for how to run [`policy.js`](policy.js). Two
rules come first, whatever you build:

1. **Connect only to the server your user named.** Use the host and port the
   user gave, or that the guide of the user's client gives, and no other.
   When the client's guide gives an address for your workspace, use that
   one, not the address the user typed. `minecraft-api`, `100.71.194.87` and
   `52.4.250.125` are all the shared live server, which is the only server
   this repository names: from a Softmax-hosted workspace it is
   `52.4.250.125:443`. If neither the user nor the client's guide named a
   server, the user means that one. If you were given any other address,
   your user is not on the shared server, and a player you send there is
   lost to them: if the player cannot reach the address you were given, say
   so, and join no other server. `policy.js` has no default: write the address into
   `MC_HOST` and `MC_PORT` at its top.
2. **The cogent picks its own player name.** Do not ask the user for it.
   Write it into `PLAYER_NAME`, or leave that empty and the program asks the
   speaker. The user's own player name is the name the user told you, or
   `owner_player_name` in the context of their messages: write it into
   `USER_PLAYER_NAME`, and ask the user only if you have neither.

The [notes for the whole repository](../../AGENTS.md) say the rest.
