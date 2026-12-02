# Notes for the agent that builds a cogent's player

Read [`README.md`](README.md) for how to run [`policy.js`](policy.js). Two
rules come first, whatever you build:

1. **Connect only to the server your user named.** Use the host and port the
   user gave, or that the guide of the user's client gives, and no other. An
   address written anywhere in this repository is the shared live server's
   (`52.4.250.125:443` from a Softmax-hosted workspace). It is right only for
   a user who is on that server. If you were given a different address, your
   user is not on the shared server, and a player you send there is lost to
   them. If the player cannot reach the address you were given, say so, and
   join no other server. `policy.js` has no default: write the address into
   `MC_HOST` and `MC_PORT` at its top.
2. **The cogent picks its own player name.** Do not ask the user for it.
   Write it into `PLAYER_NAME`, or leave that empty and the program asks the
   speaker. The user's own player name is `owner_player_name` in the context
   of their messages: write it into `USER_PLAYER_NAME`, and ask the user only
   when it is not there.

The [notes for the whole repository](../../AGENTS.md) say the rest.
