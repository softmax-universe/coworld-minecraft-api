# Deploying the eval host

The eval host runs on a machine of its own. It must not run on the live
server's machine: every eval starts and deletes a Minecraft server, and the
two would compete for port 443.

**This machine does not exist yet, and `install.sh` has not been run on a
real Amazon Linux host.** Treat this page as the plan.

## What the machine needs

| Need | Why |
| --- | --- |
| Amazon Linux 2023, x86_64 or arm64 | `install.sh` uses `dnf` and the package names of that system, as `server/install.sh` does |
| 2 CPUs and 8 GB of memory | The Paper server takes a 2 GB Java heap plus about 1 GB more, and the eval host with its two players takes under 1 GB |
| 20 GB of disk | The server template is about 200 MB, each eval's server a little more, and each eval leaves a log and three files of about 30 MB |
| Java 25 (`java-25-amazon-corretto-headless`) | Runs Paper |
| Node.js 22 or later (`nodejs22`) | Runs the eval host and its Mineflayer players |
| The `softmax-invite` command on the `PATH` | Signs in as the cogent's user and invites the cogent (see `../README.md`, "The invite command") |

## What the network needs

1. **A public address whose TCP port 443 is open to Softmax's workspace
   cluster.** A cogent's workspace can only open outbound connections to
   port 443, so the cogent's player joins the eval's server there. Use an
   Elastic IP so the address stays the same. In the security group, allow
   TCP 443 only from the outbound (NAT gateway) addresses of the cluster
   where hosted workspaces run, as the live server does (see
   `server/RUNBOOK.md`). Set `EVAL_MC_PUBLIC_HOST` to this address.
2. **Port 443 redirected to the eval's Minecraft port.**
   `nftables-minecraft-api-evals.nft` redirects TCP 443 arriving on the
   machine to port 25565, and drops RCON (25575) from everything but
   localhost. `install.sh` installs it. What arrives on 443 is plain
   Minecraft traffic, not HTTPS.
3. **The eval host's HTTP port reachable by the Softmax API over HTTPS.**
   The eval host speaks plain HTTP on `EVAL_PORT` (8791). It does not do
   TLS. The bearer key and the cogent's credential travel in these requests,
   so TLS must be added in front. Port 443 of the machine's own address is
   taken by Minecraft, so the expected setup is an AWS Application Load
   Balancer with a certificate: HTTPS 443 on the load balancer, forwarding
   to the machine's port 8791, with the machine's security group allowing
   8791 only from the load balancer. The load balancer's HTTPS address is
   the `url` Softmax is given. Its idle timeout does not matter: every
   request is answered at once. If the Softmax API can reach ports other
   than 443, a TLS proxy on the machine on another port works as well; then
   set `EVAL_BIND=127.0.0.1`.
4. **Outbound HTTPS.** The invite command signs in to Softmax and talks to
   the cogent's workspace, and the eval host sends the files and the record
   to the `report.url` Softmax gives it. The first eval after an install also
   downloads the server files (papermc.io, modrinth.com, github.com,
   mojang.com), and `install.sh` downloads packages from npm.

## Install

```sh
# On your machine, from the repo root:
COPYFILE_DISABLE=1 tar czf - --exclude node_modules server evals | ssh ec2-user@<machine> \
  'mkdir -p ~/coworld-minecraft-api && tar xzf - -C ~/coworld-minecraft-api && sudo ~/coworld-minecraft-api/evals/deploy/install.sh'
```

The first run writes `/etc/minecraft-api-evals.env` with a new
`SOFTMAX_EVAL_KEY` and stops. Then:

1. Set `EVAL_MC_PUBLIC_HOST` in that file to the machine's public address.
2. Put `softmax-invite` in `/usr/local/bin`, or set `EVAL_INVITE_CMD` in that
   file.
3. `sudo systemctl restart minecraft-api-evals`.

| Thing | Location |
| --- | --- |
| Code | `/opt/minecraft-api-evals/evals` and `/opt/minecraft-api-evals/server` |
| Settings and the key | `/etc/minecraft-api-evals.env` (root and `mceval` only) |
| Server template, logs, and each eval's files | `/var/lib/minecraft-api-evals` |
| Service | `minecraft-api-evals.service`, runs as user `mceval` |
| Log | `journalctl -u minecraft-api-evals -f` |

Check it from the machine:

```sh
sudo sh -c '. /etc/minecraft-api-evals.env; curl -s -H "Authorization: Bearer $SOFTMAX_EVAL_KEY" localhost:8791/'
```

It lists the `tutorial` suite and its three tasks.

Running `install.sh` again replaces the code and restarts the service. A
restart cancels a running eval, and a cancelled eval sends nothing to
Softmax.

## What Softmax's platform needs

1. An entry for this Coworld in `COGENT_EVAL_HOSTS_JSON`:

   ```json
   {"minecraft-api": {"url": "https://<the load balancer's name>", "key": "<SOFTMAX_EVAL_KEY from the env file>"}}
   ```

2. The tag `cogent-evals` in this Coworld's manifest
   (`coworld/coworld_manifest_template.json`), uploaded. It is not there yet.
3. A deadline of 100 minutes or more for each eval, unless the time limits
   are lowered (see `../README.md`).
4. Network access from the platform's API to the load balancer, and from the
   workspace cluster to the machine's port 443.

Softmax starts an eval with `coworld --elevated evals run minecraft-api`.
