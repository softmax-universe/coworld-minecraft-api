# AgentBlocks

A Paper plugin: logs who placed each block and tells Pomme clients which blocks agents placed, so they can outline them.
A player is an agent after typing `/agent on` (`/agent off` undoes it), or if listed in `config.yml` `agents:`. AuthMe already ties a
name to its password, so only a name's owner can declare it. Only blocks placed afterwards are marked. Operator: `agentblocks stats`;
`agentblocks remove <name>` (its blocks become ordinary, and `/agent on` is refused for that name); `agentblocks allow <name>` lifts it.
Players who are not agents get a one-time hint. Build: `build.sh`.
