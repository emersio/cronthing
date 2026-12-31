# cronthing

cronthing is a self-hosted scheduler: a hub decides when each job is due, and runners on your machines execute it with Claude Code, Codex or a shell command. A calendar page shows every planned time and every run with its log.

The hub keeps its database and logs on your machine, in `~/.cronthing`, and listens on port 4270 of the loopback addresses `127.0.0.1` and `::1`. cronthing sends nothing to a service of its own.

## Install

cronthing runs on Linux, macOS and WSL, not on Windows itself. It needs Node 22.18 or later. Node 22 prints an experimental warning for its SQLite module, Node 24 does not.

In a copy of this repository:

```sh
npm ci --omit=dev
npm link
```

`npm link` puts the `cronthing` command on your `PATH`. It writes to npm's global directory; if that fails with `EACCES`, run `NPM_CONFIG_PREFIX=~/.local npm link` and have `~/.local/bin` on your `PATH`.

For a machine without Node, build the [binary](#binary) on another one.

## First job

Save this as `hello.yaml`:

```yaml
id: hello
name: Say hello
schedule: 0 9 * * *
timezone: Europe/Berlin
mode: trigger
run:
  adapter: shell
  prompt: echo "hello from $(uname -s)"
```

Add it and start the hub:

```sh
cronthing add hello.yaml
cronthing serve
```

The job now fires every day at nine. To see it run at once, open a second terminal:

```sh
cronthing run hello
cronthing logs hello
```

If it still says pending, repeat the second command.

For the calendar, print a sign-in link and open it in a browser on this computer:

```sh
cronthing owner link
```

The browser stays signed in for 12 hours; until then the calendar is at <http://localhost:4270>. A click on an entry shows its runs and their logs.

Jobs fire only while `cronthing serve` is running, so keep it running the way you keep other services running. Closing its terminal stops it and the runs it is executing, even under `nohup`.

## A job for an agent

```yaml
id: inbox-summary
name: Inbox summary
schedule: 0 7 * * 1-5
timezone: Europe/Berlin
mode: trigger
run:
  adapter: claude-code
  prompt: Summarise the open questions in inbox.md
  cwd: ~/notes
  timeout: 10m
```

The agent's own command, `claude` or `codex`, must be installed and signed in on the machine that runs the job. A runner looks for these commands when it starts, so restart `cronthing serve` or the remote runner after you install one. To move the job to Codex, change `adapter` to `codex`. Nobody is present when the job runs, so the prompt must stand on its own.

## Job reference

`cronthing add` with an `id` that already exists replaces the whole spec.

| Field | Default | Meaning |
| --- | --- | --- |
| `id` | derived from `name` | Lowercase letters, digits and dashes, at most 100 |
| `name` | required | Shown in the calendar, at most 200 characters |
| `schedule` | required | Five-field cron expression: minute, hour, day of month, month, day of week |
| `timezone` | `UTC` | Zone the schedule is read in, such as `Europe/Berlin` |
| `mode` | required | `trigger`: cronthing runs the job. `observe`: another platform runs it and reports to cronthing |
| `platform` | none | Name of that other platform, at most 200 characters. Required for `observe`, not allowed for `trigger` |
| `enabled` | `true` | `false` stops the job. Its waiting runs are discarded and do not come back when you enable it again; an active run finishes. `cronthing run` still works |
| `catchup` | `skip` | What happens to times missed while the hub was down: `skip`, `once` or `all` |
| `run` | none | What to execute. Required for `trigger`, not allowed for `observe` |

Fields of `run`:

| Field | Default | Meaning |
| --- | --- | --- |
| `adapter` | required | `claude-code`, `codex` or `shell` |
| `prompt` | required | The prompt, or the command that `sh -c` runs |
| `cwd` | a fresh directory | Existing directory on the runner to work in: an absolute path, or one that starts with `~/`, the runner's home |
| `labels` | none | A runner must have all of them to get the job |
| `timeout` | `15m` | `90s`, `15m`, `2h`; at most `6h` |
| `maxAttempts` | `1` | Attempts in all, from 1 to 10. A failure, a timeout and a lost runner each use one |
| `secrets` | none | Names of [secrets](#secrets) the job needs |
| `access` | `read-only` for agents | What an agent may do: `read-only`, `workspace` or `full`. A shell job is always `full` |

When a clock change skips a time with a fixed hour, the job fires shifted by the length of the gap. When a clock change repeats it, the job fires once.

A run finds `CRONTHING_JOB_ID`, `CRONTHING_OCCURRENCE` and `CRONTHING_ATTEMPT` in its environment.

### Access

**`read-only`** ignores your own agent configuration, including the model you chose there.

- Claude Code can read files in the job's directory. It gets no web access and no commands. Without `cwd` it sees an empty directory. This needs Claude Code 2.1.316 or later.
- Codex can read any file you can read, `secrets.env` included, and its output lands in the log. That also holds for a job an agent registered. It keeps cached web search, cannot write, and its commands cannot reach the network. The setting that keeps its sign-in in the system keyring is ignored too, so a read-only job runs without that sign-in. If you use the keyring, set `cli_auth_credentials_store = "file"` in `~/.codex/config.toml` and run `codex login` again.

**`workspace`** lets the agent change files in the job's directory. **`full`** removes the limits. Both use your own agent configuration. Claude Code then runs the project's hooks and MCP servers even in a folder you never marked as trusted, and Codex may mark the repository as trusted in your configuration. Use them only on projects you trust.

### Secrets

A spec holds only the names of secrets. The values live on the machine that runs the job, in `secrets.env` in the runner's data directory: `~/.cronthing/secrets.env` for the hub's own runner, `~/.cronthing-runner/secrets.env` for a remote one.

```sh
touch ~/.cronthing/secrets.env
chmod 600 ~/.cronthing/secrets.env
```

On a remote runner's machine, create the directory first with `mkdir -m 700 ~/.cronthing-runner`.

Put one `NAME=value` on each line of the file. A name consists of capital letters, digits and `_`, does not start with a digit and does not start with `CRONTHING_`. Quote a value that contains `#` or has spaces at its ends, because an unquoted value stops at the `#` and loses those spaces:

```sh
REPORT_TOKEN="abc#123"
REPORT_URL=https://reports.example.com/upload
```

List the names the job needs:

```yaml
id: report
name: Send the report
schedule: 30 17 * * 5
mode: trigger
run:
  adapter: shell
  prompt: |
    curl -sSf -H "Authorization: Bearer $REPORT_TOKEN" "$REPORT_URL"
  secrets: [REPORT_TOKEN, REPORT_URL]
```

The job gets them as environment variables. A run fails before it starts when a secret is missing or other users can read the file.

Run output goes to the hub as it is, so a job must not print secrets. The log of a run is capped at 1 MB over all its attempts.

## Commands

| Command | What it does |
| --- | --- |
| `cronthing serve` | Run the hub, with a runner of its own that has the label `local`. Options: `--port`, `--host`, `--public-url`, the hub's own [public address](#reverse-proxy), `--session-hours`, how long a browser stays [signed in](#sign-in-as-the-owner) (1 to 720, default 12), `--concurrency`, `--no-runner`, `--lease-ttl`, the seconds after which a silent runner loses its run (1 to 120, default 60), and `--tick`, the seconds between looks at the schedule (1 to 30, default 15) |
| `cronthing add <file.yaml>` | Add or replace a job |
| `cronthing list` | List the jobs |
| `cronthing run <job-id>` | Queue one run now. While a run queued this way still waits, another is not added |
| `cronthing logs <job-id>` | Print the log of the latest run, or of the one given with `--occurrence <time>`. For a run that waits, say why |
| `cronthing runner --hub <url>` | Run a remote runner. `--labels a,b` replaces the labels set at pairing, `--concurrency` sets how many runs it executes at a time. `CRONTHING_HUB` can stand in for `--hub` |
| `cronthing runner pair <name>` | Create a token for a remote runner. `--labels a,b` sets its labels |
| `cronthing runner revoke <id>` | Disconnect a remote runner for good |
| `cronthing runners` | List the runners with their labels, adapters and state, and each imported app with its last report |
| `cronthing owner link` | Print a one-time link that signs a browser in without a password |
| `cronthing owner setup <password\|passkey>` | Print a one-time link that sets the [owner's login](#sign-in-as-the-owner), replacing an earlier one |
| `cronthing feed link <public-url>` | Create the private calendar link, replacing an earlier one |
| `cronthing feed revoke` | Turn the private calendar link off |
| `cronthing agents` | List the approved agent apps: id, name, how the app identified itself, where it returns after sign-in, when it was approved and last used |
| `cronthing agent revoke <id>` | End one app's access. It has to be approved again |
| `cronthing import add <platform>` | Start showing the jobs of another app. `--from <folder>` names its data folder |
| `cronthing import list` | Show the jobs found in each imported app, with their ids, the jobs left out and why, and any problem |
| `cronthing import edit <job-id>` | Print an imported job as a job file, to change and add with `cronthing add` |
| `cronthing import remove <platform>` | Stop reading an app. Its jobs are marked as removed and keep their history |

Every command takes `--data-dir <dir>`. The `import` commands and `runner --hub` work on the computer with the apps. All others work on the hub's database, so use them on the hub's machine.

## Jobs of other apps

cronthing can show the scheduled jobs of Claude Code desktop (`claude-desktop`) and Hermes (`hermes`) next to its own. The app keeps running them. cronthing only reads its files and never changes them or starts a job.

```sh
cronthing import add hermes
cronthing import add claude-desktop --from <the app's data folder>
cronthing import list
```

Run these on the computer with the apps, with the `--data-dir` of its runner: `~/.cronthing` for the hub's own runner, `~/.cronthing-runner` for a remote one. The runner reads the apps when it starts and every 5 minutes after that, and sends the hub job names, on or off state and schedules. For Hermes it also sends how each run ended, with Hermes' error message, for runs since you added the app and from the last 7 days. Prompts, folders and output stay on that computer. Nothing is read until you add an app.

cronthing does not read how Claude Code desktop's tasks ran. A Claude session in that app with cronthing's MCP server and skill can pass the results on when you ask it to.

| Platform | Reads | Usual folder |
| --- | --- | --- |
| `hermes` | `cron/jobs.json` and the `timezone` in `config.yaml` | `~/.hermes` |
| `claude-desktop` | `claude-code-sessions/*/*/scheduled-tasks.json`, in the folder or one folder below it | none, pass `--from` |

In WSL, an app installed on Windows keeps its data on the Windows side, so pass `--from` with that folder as WSL sees it, below `/mnt`.

A schedule that cronthing's cron accepts is shown as it is. For any other schedule, such as an interval, a one-time job or a limited number of runs, the calendar shows only the next run the app has worked out. A cron schedule without a time zone of its own is read in the zone of the computer with the apps.

An imported job is an `observe` job with its app as platform. Its id is the platform and a code made from the app's own id for it, so it stays when the job is renamed. It follows its original's name, schedule and on or off state. When the original is deleted, the job is marked as removed and keeps its history. When the app's files are missing or not in the expected format, the jobs stay as they were and `cronthing runners` and the page show the problem.

### Taking a job over

To have cronthing run an imported job itself, print it as a job file on the computer with the app, change what you need, and add it on the hub's computer:

```sh
cronthing import edit claude-desktop-3f9a1c22 > weekly-notes.yaml
cronthing add weekly-notes.yaml
```

The file keeps the job's id, so the job keeps its recorded runs and the app's later changes no longer overwrite it. Comments at its top name what does not carry over, such as a model or permission mode chosen in the app. It has `labels: [local]`, so it runs on the runner next to the app, and `read-only` access. When the original has no cron schedule, or comes from an app whose agent cronthing cannot run, `schedule` or `run.adapter` is empty, and `cronthing add` refuses the file until you fill it in.

cronthing cannot switch the original off. Until you do so in the app, both run, and `cronthing add`, `cronthing list` and the job's page warn about it. The job runs with the agent installed next to the runner: in WSL, that is the Claude Code or Codex installed in WSL, with its own sign-in and settings.

## What cronthing guarantees

- **At most one recorded success per scheduled time.** A runner that lost its claim on a run cannot report a result for it any more. The work itself can happen twice: when a runner finishes but loses the hub before it reports, `maxAttempts` above 1 leads to another attempt. Allow retries only for a job that may repeat its effects.
- **No lost runs while the hub is up.** Every due time is queued. When a runner disappears, the run is offered again until `maxAttempts` is used up, then recorded as failed.
- **Defined behavior after downtime.** For times missed during a gap of more than 60 seconds, which includes a suspended machine, `catchup` decides: `skip` runs none, `once` runs the latest, `all` runs each of them, up to the latest 100. Every missed time that does not run is recorded as skipped.
- **No runaway runs.** At its timeout a run is killed together with the processes it started. Two kinds of process escape: one that moved itself to another process group, and one that runs as another user, for example through `sudo`.
- **No stacking.** Runs of one job never overlap. A due time waits while the previous run is active and is recorded as skipped if it still waits when the next one is due.
- **Bounded load.** A runner executes two runs at a time unless `--concurrency` says otherwise.
- **Separate directories.** Each attempt starts in a fresh directory unless `cwd` is set. Once an hour at most, when a run starts, its runner deletes directories older than 7 days.
- **Secrets stay on the runner,** unless a job prints them.
- **Traceable results.** Each run records the hash of its spec, the adapter and agent versions, the model when the agent reports one, runner, attempt, start, end, exit code and log.

A runner loses its run when the hub hears nothing from it for 60 seconds. Two unanswered heartbeats in a row are enough. `cronthing serve --lease-ttl <seconds>` changes that time; after shortening it, restart the remote runners.

cronthing never deletes history or logs. A run takes about 700 bytes in the database and a log file of at least 4 KB on disk, so a job that runs every minute adds roughly 370 MB and 2 GB a year.

## The page

The page shows all prompts and logs, so the hub shows it only to a browser [signed in as the owner](#sign-in-as-the-owner). That keeps out other users of the hub's computer and programs that cannot read the hub's files. Without a [public address](#reverse-proxy), only browsers on the hub's own computer can open it. The browser can install it as an app; it does not work while the hub is down.

The calendar has three layouts: Grid, Timetable and Ledger, which lists what ran beside what is still to come. The browser remembers the one you picked. Above the calendar, click an app's name to highlight its jobs, or its colour to change it on all your devices.

## Calendar apps

A calendar app on the hub's computer can subscribe to `http://127.0.0.1:4270/calendar.ics`. This address needs no sign-in, because calendar apps cannot sign in, so every user of that computer can read job names, ids and times there. It is not answered on the public address.

A calendar service fetches from outside and needs a public address. Set up the [reverse proxy](#reverse-proxy) first, then create a private link:

```sh
cronthing feed link https://cron.example.com
```

It is printed once. Whoever holds it sees job names, ids and times, and nothing else. The calendar service stores it, and so does the proxy if it keeps an access log. `cronthing feed revoke` turns it off.

The feed asks calendar apps to check every hour. Each service decides for itself and may take a day or more to show a change.

## Runners on other machines

A remote runner connects to the hub over HTTPS and asks for work. It needs no open port of its own.

On the hub, create a token:

```sh
cronthing runner pair laptop --labels laptop
```

On the other machine, install cronthing, paste the `export CRONTHING_RUNNER_TOKEN=…` line it printed, and start the runner:

```sh
cronthing runner --hub https://cron.example.com
```

A job with `labels: [laptop]` now runs there. `--token` works too, but other users of that machine can see it. Without TLS a runner accepts only a hub on its own machine, because its token would travel unencrypted.

Labels route work. They are not a security boundary: a paired runner can claim any label and so receive the prompt of any job. Pair only machines you trust.

### Reverse proxy

The hub speaks plain HTTP on the loopback address. Put a reverse proxy with a certificate in front of it and forward only the paths below. With [Caddy](https://caddyserver.com), which gets the certificate itself:

```caddyfile
cron.example.com {
	@cronthing path /runner/* /feed/* /mcp /.well-known/* / /api/* /login /consent /owner/setup /manifest.webmanifest /icon-*.png
	handle @cronthing {
		reverse_proxy 127.0.0.1:4270
	}
	handle {
		respond 404
	}
}
```

For runners and the calendar link, `/runner/*` and `/feed/*` are enough. The other paths let agent apps in, and the owner sign in and see the calendar from outside. They also need the hub to know its public address:

```sh
cronthing serve --public-url https://cron.example.com
```

The owner then signs in and opens the calendar at that address; `localhost` leads there. The address must be `https://` and have no path. The proxy must set `X-Forwarded-For` to the client's address, as Caddy does, because sign-in attempts are limited per client address. Only the proxy may reach the hub's port, or others can evade that limit by setting the header themselves.

Do not forward everything. A proxy that does so and also rewrites the `Host` header to the hub's address would publish `/calendar.ics`, with all job names and times.

## Sign in as the owner

The hub has one owner. Signing in opens [the page](#the-page) and lets you approve [agent apps](#let-agents-read-and-add-jobs).

On the hub's computer you need no password. Once `cronthing serve` is running, this prints a link that signs a browser in, once and within 10 minutes:

```sh
cronthing owner link
```

It is safe because whoever can run it with the hub's files could also replace the login. A browser stays signed in for 12 hours, or for the hours given to `cronthing serve --session-hours`, counted from signing in. Changing the hours counts for browsers that sign in from then on; `cronthing owner setup` signs out every browser at once. "Sign out" on the page ends it sooner. The hours also apply to approving agent apps, so choose fewer for a browser others can use.

To sign in without that command, set a username and a password, or a passkey.

Run one of these on the hub's computer:

```sh
cronthing owner setup password
cronthing owner setup passkey
```

Each prints a link that works once and for 10 minutes. Open it in a browser on that computer. For a hub with a [public address](#reverse-proxy) the link is on that address, so the hub's computer needs no screen: open it from any device. Setting a login replaces the one before it, whichever kind it was, and signs out every browser. That is also the way back in after a lost password or passkey.

Then sign in at <http://localhost:4270>. After five password sign-ins, right or wrong, the hub refuses more until 15 minutes have passed since the last one. A hub started with a `--host` that is not a loopback address offers no sign-in and shows no calendar, unless it has a public address.

## Let agents read and add jobs

The hub is an MCP server, so Claude Code, Codex, Hermes and other agents can see what is scheduled and hand jobs to cronthing. An app gets only the hub's address. It opens the hub's sign-in page in your browser, and you approve it there. Be [signed in as the owner](#sign-in-as-the-owner) in that browser first, or have a password or passkey set.

```sh
claude mcp add --transport http --scope user cronthing http://localhost:4270/mcp
claude mcp login cronthing
hermes mcp add cronthing --url http://localhost:4270/mcp --auth oauth
codex mcp add cronthing --url http://localhost:4270/mcp
```

For a hub on another machine, use its [public address](#reverse-proxy), such as `https://cron.example.com/mcp`.

The approval page names the app and the address it returns to. When it says that the app gave its name itself, nobody has checked that name. An app registers with the hub before you see that page. The hub forgets an app you have not approved after 24 hours, or sooner once 100 newer ones have registered, so that strangers cannot pile up registrations. A revoked app is forgotten 24 hours after the revoke. If an app then reports an invalid client, add the hub to it again.

`cronthing agents` lists the apps you approved, and `cronthing agent revoke <id>` ends the access of one at its next request. Claude Code, Codex and other apps with a document published by their maker count as one app on all your computers, so revoking one ends its access on every computer. A new owner login does not end it.

| Tool | What it does |
| --- | --- |
| `list_jobs` | List every job with its schedule, next time and last run |
| `show_job` | Show one job with its newest runs, 10 unless the agent asks for up to 100 |
| `register_job` | Add a job, or change one an agent added |
| `run_now` | Queue one run of a trigger job |
| `report_run` | Record how a run of an `observe` job ended |

`list_jobs` and `show_job` include imported jobs, with `addedBy: "platform"`. Agents cannot register a job with the id of an imported one, or an `observe` job with the same platform and name.

Agents work within limits. They can register trigger jobs only for `claude-code` and `codex`, only with `read-only` access and without secrets, and they cannot change a job you added. They can start any trigger job with `run_now`, yours included.

They can read the schedule of every job, and how its runs ended, with the exit code and the agent's summary. No tool returns a log, the prompt or other settings of a job you added, or the output of a shell job.

`plugins/skill/SKILL.md` tells an agent when to use the tools. To install it, copy it to `~/.claude/skills/cronthing/SKILL.md` for Claude Code or to `~/.agents/skills/cronthing/SKILL.md` for Codex.

## Binary

```sh
npm ci
npm run build:binary
```

This writes `dist/cronthing`, one file of about 110 MB that needs neither Node nor this repository. It takes the same commands and reads the same data as the version that runs on Node. It is built for the system you build it on.

## Development

```sh
npm ci
npm test
npm run typecheck
scripts/smoke.sh node src/cli.ts
npm run build:binary
scripts/smoke.sh dist/cronthing
```

The smoke script starts a hub and a remote runner in a temporary directory, takes jobs through them and cleans up after itself.

## License

cronthing is licensed under the GNU Affero General Public License, version 3 only (`AGPL-3.0-only`). See [LICENSE](LICENSE).
