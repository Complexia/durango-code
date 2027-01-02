# Fleet

Fleet lets a thread use spare capacity on your computers. The thread can
stay on your laptop while independent tests, builds or renders run on
other machines. The submitting computer keeps the queue and collects the
results. You can also choose a machine for a new thread.

## Set up a worker

1. Sign in to the same Durango account on both computers. Open **Settings → Fleet** and enable **Remote control** on each.
2. On the worker, select **Generate code**. On a LAN or VPN, copy the invitation containing the address, port and code. If both computers use **Connect over the internet**, you can copy just the code.
3. Paste it on the submitting computer and press Enter to pair. For a LAN address that times out, check reachability or enable the internet relay on both computers and generate a fresh code.
4. Turn on **Enable Fleet** on both computers. On the submitting computer, choose **Add to Fleet** beside the worker. Check that its available slots and memory appear.

Fleet is off by default. Turning it off leaves [Remote control](remote-control.md),
manual machine selection, handover and pairings available. It stops new
dispatches and cancels queued work that has yet to launch. An already
launched command can finish independently. Re-enable Fleet to collect its
results. **Remove from Fleet** keeps the pairing. Use the incoming device
controls to block jobs from a particular controller while keeping Remote.

For an unattended worker, install the current `durango-code` CLI, sign
in with `durango-code remote login`, then run the following in a terminal
that can stay open.

```sh
durango-code connect /path/to/repository --exec --fleet --pair
```

The command serves that project. A provider is optional for compute jobs.
`--exec` grants shell access as the signed-in OS user. Pair only machines
you trust. A worker can be a computer or VM you operate. Durango does not
provision a VM for you.

## Choose where work runs

- **New thread** — Use **Best available** in the machine picker on a fresh thread. Durango checks project, model availability and capacity and shows the choice. Existing threads stay where they are until you explicitly hand them over.
- **Agent work** — Full access agents can use `machine_job` for jobs and `machine_run_agent` with `machine: "auto"` for a new remote agent. Automatic placement sends a verified copy of the current Git workspace by default. For a named machine, request `include_changes: true`. The agent's workspace job can return a `changes.patch` file after the turn. Inspect it before applying it. Durango never applies it to your local files automatically.
- **Checks** — With **Distribute checks automatically** on, eligible Source fast checks can run on another worker after local secret scanning. The CLI checks the submitted tree and required tool versions. An incompatible toolchain, unsupported command or lack of capacity before acceptance keeps a check local. On an idle computer, short checks can stay local when a previous run spent more time on setup and transfers than on the check itself. Use `DURANGO_NO_FLEET=1` to opt out for one CLI process.

Set each machine to **Prefer**, **Normal**, **Spare** or **Manual only**.
Preferences influence placement after checking resources, tool versions
and project compatibility. Automatic placement skips offline peers,
older workers without Fleet support, and remote machines on battery.
A worker verifies capacity again and reserves a slot, CPU, memory and
any requested GPU before accepting an upload. Reservations guide
admission. They do not impose OS resource limits.

Remote agents start with read-only access to other machines. To allow a
Full access agent you launch with a Fleet snapshot to submit jobs back to
your queue, explicitly trust that machine's agents in **Settings → Fleet**.
This allows commands to run as you on this computer and other Fleet
members. The agent can use only its assigned Git workspace, and can
inspect and cancel only its own jobs. The original controller must be
connected to receive requests. It keeps returned files. This permission
does not allow another agent hop. Removing a machine clears its grant.

## Run a job

```sh
durango-code fleet status
durango-code job run --needs linux,cpu=4,memory=4gb --out dist -- bun run build
durango-code job run --in ./scene --needs gpu=nvidia --out frames --detach -- blender -b scene.blend -o //frames/frame_ -a
durango-code job status
durango-code job logs JOB_ID --follow
durango-code job cancel JOB_ID
```

Submit separate jobs for independent work, such as frame ranges or test
suites. A single command runs on one machine. Use `--machine NAME_OR_ID`
when you need a particular worker. A pinned job waits for that machine.
Use `--timeout SECONDS` to change the one-hour runtime limit, up to seven
days. Waiting for a worker times out after 24 hours.

A Git job captures local commits, staged and unstaged edits, and eligible
untracked files. The receiving machine reuses its copy of the repository
or checks it out from Durango Source when available. It restores the
snapshot in a detached worktree and verifies the Git tree before launch.
The working directory follows the subdirectory where you submitted the
job. Use `--target NAME` to prepare dependencies for a workspace target
or `--no-deps` to skip setup. For an independent folder of inputs use
`--in`. Ignored and sensitive local files are excluded. Some trees,
including symlinks, submodules, sparse checkouts and unresolved conflicts,
are unsupported. The transmitted snapshot is limited to 64 MiB with up
to 512 MiB of expanded changes.

Jobs run as the worker user with the worker's environment. Keep secrets
out of commands, input files, logs and outputs. Isolation protects the
original checkout from ordinary edits. A shell command still has the
user's filesystem and network access.

## Results and recovery

Open **Settings → Fleet** to see queued and running jobs, why they are
waiting, logs and returned files. Output paths are relative to the job
working directory. Each job gets a separate results folder. The log
limit is 16 MiB and output files are limited to 2 GiB total and 2,048
entries. Copy files you want to keep elsewhere. Completed logs and
artifacts are normally retained for seven days. Cleanup can clear local
copies early. A worker holds undelivered results for the retention period
and linked agent workspaces stay on the host to protect unfinished edits.

Leave the submitting app running to dispatch queued work. A detached
supervisor can finish a launched command through a disconnect or app
restart. An unreachable worker may still be running the command.
Durango checks the original receipt on reconnect and never silently
starts a second copy. A lost receipt requires verification on the worker.
A machine reboot can interrupt a job.
