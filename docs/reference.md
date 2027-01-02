# How to use Cronthing

Cronthing runs jobs at set times on your own machines, with Claude Code, Codex or a shell command, and shows every planned time and every run on a calendar. The first five sections take you from nothing to a running job. The rest you can read when you need it.

## Start

### How it fits together

There are two parts. The **hub** keeps the schedule, the history and the calendar page. A **runner** executes jobs on a machine. The hub starts with a runner of its own, so one computer is enough. You can add runners on other computers later.

<!-- guide:map -->

The hub keeps its database and logs in `~/.cronthing`, and listens on port 4270 of the loopback addresses `127.0.0.1` and `::1`. Cronthing sends nothing to a service of its own. The agents you run still talk to their own providers.

### Install Cronthing

On Linux or WSL, on an x64 or arm64 machine, or on a Mac with Apple silicon:

```sh wrap
curl -fsSL https://github.com/emersio/cronthing/releases/latest/download/install.sh | sh
```

This puts one file, `cronthing`, in `~/.local/bin`. It needs neither Node nor `sudo`. If that folder is not first on your `PATH`, the installer says so and leaves your shell files alone. To install somewhere else, set `CRONTHING_INSTALL_DIR`. Cronthing does not run on Windows itself. There is no build for Alpine and other musl systems, or for Intel Macs.

To run agent jobs, `claude` or `codex` must be installed and signed in on the machine that runs them.

#### Update

```sh
cronthing update
```

Then restart `cronthing serve` and your remote runners. Update the hub's computer first, then the runners. Cronthing never looks for updates by itself.

### Run your first job

Save this as `hello.yaml`:

```yaml zone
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

The job now runs every day at nine. To see it run at once, open a second terminal:

```sh
cronthing run hello
cronthing logs hello
```

The log starts with a line for the attempt, then shows the output:

```text output
--- attempt 1 on local at 2026-12-29T18:55:42.457Z ---
hello from Linux
```

If it still says pending, repeat the second command. Times in the log are in UTC.

### Open the calendar

While the hub is running, print a sign-in link and open it in a browser on the same computer:

```sh
cronthing owner link
```

The link works once and for 10 minutes. After that the browser stays signed in for 12 hours, and the calendar is at `http://localhost:4270`. To sign in without the command, [set a username and a password, or a passkey](#set-a-password-or-passkey).

The page shows all prompts and logs, so the hub shows it only to a browser signed in as the owner. That keeps out other users of the hub's computer and programs that cannot read the hub's files.

### Keep the hub running

Jobs run only while `cronthing serve` is running. Closing its terminal stops the hub and the runs it is executing, even under `nohup`. Use the service manager of your system, on a computer that stays awake.

On Linux, and on WSL with systemd, save this as `~/.config/systemd/user/cronthing.service`:

```ini
[Unit]
Description=Cronthing hub

[Service]
ExecStart=/bin/bash -lc "exec cronthing serve"
Restart=on-failure

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now cronthing
loginctl enable-linger
```

The login shell matters: it gives the hub your `PATH`, so that it finds `claude` and `codex`. The last command keeps the service running when you are not logged in. Read its output with `journalctl --user -u cronthing`.

> Restart the hub after you install or remove `claude` or `codex`. A runner looks for them only when it starts. A restart ends the runs that are active.

## Jobs

### Give an agent a job

```yaml zone
id: inbox-summary
name: Inbox summary
schedule: 0 7 * * 1-5
timezone: Europe/Berlin
mode: trigger
run:
  adapter: claude-code
  prompt: Summarize the open questions in inbox.md
  cwd: ~/notes
  timeout: 10m
```

To use Codex, change `adapter` to `codex`. Three things decide whether an agent job works:

- **The prompt stands on its own.** Nobody is there to answer a question. Name the files, say what the result should look like, and say what to do when there is nothing to report.
- **It starts in the right folder.** Without `cwd` each attempt starts in a new, empty directory. The folder must exist on the machine that runs the job.
- **It has the access it needs.** Agents can only read unless you [allow more](#decide-what-an-agent-may-do).

Try it before you wait for the morning: `cronthing run inbox-summary`.

### Write a schedule

A schedule has five fields: minute, hour, day of month, month and day of week. It is read in the job's `timezone`, which is `UTC` when you leave it out.

<!-- guide:schedule -->

| Schedule | Runs |
| --- | --- |
| `*/15 * * * *` | Every 15 minutes |
| `0 */6 * * *` | At midnight, six, noon and six |
| `30 2 * * *` | Every day at 02:30 |
| `0 9 * * mon,thu` | Mondays and Thursdays at 09:00 |
| `0 8 1 * *` | On the first of each month at 08:00 |

- Months and weekdays can be names such as `jan` or `mon`. Sunday is `0` or `7`.
- A step needs a range or a star: `0-30/10` and `*/10` work, `5/10` does not.
- When both the day of month and the day of week are set, the job runs on days that match either.
- In YAML, put quotes around a schedule that starts with a star: `"*/15 * * * *"`.

#### Clock changes

When a clock change skips a time with a fixed hour, the job runs later by the length of the gap. When the change repeats that time, the job runs once.

### Decide what an agent may do

Set `access` in the `run` block. A shell job is always `full`.

| Access | The agent can | Your agent configuration |
| --- | --- | --- |
| `read-only` | Read. This is the default. | Ignored, including the model you chose there |
| `workspace` | Also change files in the job's directory | Used |
| `full` | Do anything you can do | Used |

#### Read-only differs between agents

- **Claude Code** can read files in the job's directory. It gets no web access and no commands. This needs Claude Code 2.1.316 or later.
- **Codex** can read any file you can read, including `secrets.env`, and what it prints lands in the log. That also holds for a job an agent registered. It keeps cached web search. It cannot write, and its commands cannot reach the network.

A read-only Codex job also ignores the setting that keeps its sign-in in the system keyring, so it runs without that sign-in. If you use the keyring, set `cli_auth_credentials_store = "file"` in `~/.codex/config.toml` and run `codex login` again.

> Use `workspace` and `full` only on projects you trust. Claude Code then runs the project's hooks and MCP servers even in a folder you never marked as trusted, and Codex may mark the repository as trusted in your configuration.

### Give a job a secret

A job file holds only the names of secrets. The values stay on the machine that runs the job, in `secrets.env` in the runner's data directory, a file that only you can read. For the hub's own runner:

```sh
touch ~/.cronthing/secrets.env
chmod 600 ~/.cronthing/secrets.env
```

On a remote runner's machine the folder is `~/.cronthing-runner`. Create it first with `mkdir -m 700 ~/.cronthing-runner`. Put one value on each line:

```sh
REPORT_TOKEN="abc#123"
REPORT_URL=https://reports.example.com/upload
```

Names use capital letters, digits and `_`. They cannot start with a digit or with `CRONTHING_`. Put quotes around a value that contains `#` or has spaces at its ends, because an unquoted value stops at the `#` and loses those spaces. Then list the names in the job, which gets them as environment variables:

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

A run fails before it starts when a secret is missing or other users can read the file.

> Output goes to the hub as it is. A job that prints a secret puts it in the log.

### Plan for failures and downtime

#### Timeout

A run is killed when `timeout` is over, together with the processes it started. The default is `15m` and the most is `6h`.

#### Retries

`maxAttempts` counts all attempts, from 1 to 10. A failure, a timeout and a lost runner each use one. A runner can finish the work and lose the hub before it reports, so the work may be done twice. Allow retries only for a job that may repeat its effects.

#### Missed times

When the hub was down or its computer asleep for more than 60 seconds, `catchup` decides about the times it missed:

| Setting | What runs |
| --- | --- |
| `skip` | Nothing. This is the default. |
| `once` | The latest missed time |
| `all` | Each missed time, up to the latest 100 |

Every missed time that does not run is recorded as skipped.

#### Overlap

Runs of one job never overlap. A due time waits while the previous run is active, and is skipped if it still waits when the next one is due.

### Change, pause or stop a job

Edit the file and add it again. A file with an `id` that exists replaces the whole job, so keep your job files.

To pause a job, set `enabled: false` and add it. Its waiting runs are discarded and do not come back, an active run finishes, and `cronthing run` still works. Set it back to `true` to resume. There is no command that deletes a job, and Cronthing never deletes history or logs. An agent's report for an `observe` job can replace an earlier report for the same time. It cannot replace how a run ended once Cronthing has read that from the app that ran it.

## The calendar

### Read the calendar

The calendar has three layouts, and the browser remembers the one you pick. The screenshots show example jobs.

![The calendar in the grid layout](../website/images/calendar-grid.webp)
*Grid: the week by the hour. The dark line is now.*

![The calendar in the timetable layout](../website/images/calendar-timetable.webp)
*Timetable: one row for each hour in which something runs.*

![The calendar in the ledger layout](../website/images/calendar-ledger.webp)
*Ledger: what ran on the left, what is still to come on the right.*

Above the calendar, click an app's name to highlight its jobs, or its color to change it on all your devices. A count of failures in the week shown appears beside the date. Your browser can install the page as an app, which works while the hub is up.

The page follows your system's light or dark setting until you pick Light or Dark at the top, which this browser then remembers. It shows one day at a time on a phone.

![The calendar in dark mode](../website/images/calendar-dark.webp)
![The calendar on a phone, showing one day](../website/images/calendar-phone.webp)

#### What the marks mean

| State | Meaning |
| --- | --- |
| Scheduled | Still to come |
| Pending | Due, and waiting for a runner |
| Running | A runner is working on it |
| Ok | It ended well |
| Failed | All attempts are used up. Open it for the reason |
| Skipped | It did not run, for example because the hub was down |
| No record | The time has passed and nothing was reported. For a job another app runs, that does not mean it failed |

### Look into a run

Click an entry. A panel shows how the run ended, its summary, its log, each attempt, and the job's recent runs. Under Details you find the runner, the agent and its version, the model when the agent reports one, and the exit code. For a run that Cronthing did not make, Origin names the agent app that reported it, or says that Cronthing read it from the app that ran it.

![A failed run opened from the calendar, with its reason and its log](../website/images/run-failed.webp)
*A failed run. The log says what to do: sign Codex in on that machine.*

In the terminal, `cronthing logs <job-id>` prints the log of the latest run. Add `--occurrence <time>` for an earlier one. For a run that waits, it says why.

### See jobs in your calendar app

A calendar app on the hub's computer can subscribe to this address. It needs no sign-in, because calendar apps cannot sign in, so every user of that computer can read job names, ids and times there:

```
http://127.0.0.1:4270/calendar.ics
```

It is not answered on the public address.

An online calendar service needs a [public address](#reach-the-hub-from-outside) and a private link:

```sh
cronthing feed link https://cron.example.com
```

The link is printed once. Whoever has it sees job names, ids and times, and nothing else. The calendar service stores it, and so does the proxy if it keeps an access log. `cronthing feed revoke` turns it off. The feed asks calendar apps to check every hour. Each service decides for itself and may take a day or more to show a change.

## More machines

### Run jobs on another machine

A remote runner connects to the hub over HTTPS and asks for work. It needs no open port of its own. Without TLS a runner accepts only a hub on its own machine, because its token would travel unencrypted, so a hub on another machine needs a [public address](#reach-the-hub-from-outside).

On the hub, create a token:

```sh
cronthing runner pair laptop --labels laptop
```

`--labels a,b` sets several labels.

On the other machine, install Cronthing, paste the `export CRONTHING_RUNNER_TOKEN=…` line that was printed, and start the runner:

```sh
cronthing runner --hub https://cron.example.com
```

`CRONTHING_HUB` can stand in for `--hub`, and `--labels a,b` here replaces the labels set at pairing. `--token` works too, but other users of that machine can see it.

A job with this line in its `run` block now runs there:

```yaml
  labels: [laptop]
```

A runner must have all labels of a job to get it. Without labels, any runner with the right agent may take it. The hub's own runner has the label `local`. A runner executes two runs at a time, unless you set `--concurrency`.

See all runners with `cronthing runners`, and disconnect one for good with `cronthing runner revoke <id>`.

> Labels route work, they do not protect it. A paired runner can claim any label and so receive the prompt of any job. Pair only machines you trust.

### Reach the hub from outside

The hub speaks plain HTTP on its own computer only. Put a reverse proxy with a certificate in front of it, and forward only these paths. With [Caddy](https://caddyserver.com), which gets the certificate itself:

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

For remote runners and the calendar link alone, `/runner/*` and `/feed/*` are enough. To sign in and to connect agent apps from outside, forward the rest too and tell the hub its address:

```sh
cronthing serve --public-url https://cron.example.com
```

- The address starts with `https://` and has no path. The owner then signs in and opens the calendar at that address; `localhost` leads there.
- The proxy must set `X-Forwarded-For` to the client's address, as Caddy does. Sign-in attempts are limited per address.
- Only the proxy may reach the hub's port, or others can evade that limit by setting the header themselves.
- Do not forward everything. A proxy that does so and also rewrites the `Host` header to the hub's address would publish `/calendar.ics`, with all job names and times.

### Set a password or passkey

The hub has one owner. On the hub's computer, `cronthing owner link` is all you need. It is safe because whoever can run it with the hub's files could also replace the login. To sign in without it, set a username and a password, or a passkey. Run one of these there:

```sh
cronthing owner setup password
```

```sh
cronthing owner setup passkey
```

Each prints a link that works once and for 10 minutes. With a public address you can open it on any device. A new login replaces the old one, whichever kind it was, and signs out every browser, so this is also the way back in when you have lost it.

A browser stays signed in for 12 hours, counted from signing in. Change that with `cronthing serve --session-hours`, from 1 to 720. The change counts for browsers that sign in from then on. "Sign out" on the page ends it sooner. The hours also apply to approving agent apps, so choose fewer for a browser others can use. After five password sign-ins from one address, right or wrong, the hub refuses more from that address until 15 minutes have passed since the last one.

## Agents and other apps

### Let agents see and add jobs

The hub is an MCP server. An agent app can tell you what is scheduled, and hand a recurring task to Cronthing. An app gets only the hub's address. Be [signed in](#open-the-calendar) in your browser first, or have a password or passkey set, then connect the app:

#### Claude Code

```sh
claude mcp add --transport http --scope user cronthing http://localhost:4270/mcp
claude mcp login cronthing
```

#### Codex

```sh
codex mcp add cronthing --url http://localhost:4270/mcp
```

#### Hermes

```sh
hermes mcp add cronthing --url http://localhost:4270/mcp --auth oauth
```

For a hub on another machine, use its public address, such as `https://cron.example.com/mcp`.

The app opens a page in your browser, and you approve it there. The page names the app and the address it returns to. The name comes from the app itself or from a document at an https address the app names, and the page then shows the host of that address. Nobody has checked the name in either case.

An app registers with the hub before you see that page. The hub forgets an app you have not approved after 24 hours, or sooner once 100 newer ones have registered, so that strangers cannot pile up registrations. A revoked app is forgotten 24 hours after the revoke.

| Tool | What it does |
| --- | --- |
| `list_jobs` | List every job with its schedule, next time and last run |
| `show_job` | Show one job with its newest runs, 10 unless the agent asks for up to 100 |
| `register_job` | Add a job, or change one an agent added |
| `run_now` | Queue one run of a trigger job |
| `report_run` | Record how a run of an `observe` job ended |

`list_jobs` and `show_job` include imported jobs, with `addedBy: "platform"`. Agents cannot register a job with the id of an imported one, or an `observe` job with the same platform and name.

| An agent can | No tool lets an agent |
| --- | --- |
| List jobs, and see how runs ended | Read a log, the prompt of a job you added, or what a job an agent added found |
| Add read-only jobs for Claude Code and Codex | Add shell jobs, use secrets or get more access |
| Change jobs that an agent added | Change a job you added |
| Start any trigger job now, yours included | Start a job that another platform runs |
| Report runs of `observe` jobs, under its name | Change how a run ended once Cronthing has read that from the app that ran it |

Agents can read the schedule of every job, and how its runs ended, with the exit code. They get the agent's summary of a run only when you added the job, and the summary an app reported for an `observe` job. No tool returns a log, the prompt of a job you added, the output of a shell job, or the summary of a run that Cronthing made for a job an agent added. You read that summary in the calendar or with `cronthing logs`. It stays withheld for those runs when you later add a job with the same id. A run made by Cronthing 0.2.0 has no summary in the tools either, whoever added its job. Tools do return a job's adapter, whether it is on, and why a run failed or waits, which can name its folder, labels, secrets and timeout.

> A job an agent added still reads files where it runs: with Claude Code those in the folder the app chose, with Codex any file you can read, `secrets.env` included. The tools tell the app whether each run ended ok and when, not what the agent said. Through many runs an app could still learn a little about a file that way, and you see each of those runs on the calendar. Approve only apps you trust to add jobs.

To teach an agent when to use the tools, copy [SKILL.md](https://github.com/emersio/cronthing/blob/main/plugins/skill/SKILL.md) to `~/.claude/skills/cronthing/SKILL.md` for Claude Code, or to `~/.agents/skills/cronthing/SKILL.md` for Codex.

`cronthing agents` lists the apps you approved, each with the address of the document its name comes from, or `self-registered`. `cronthing agent revoke <id>` ends an app's access at its next request, and it has to be approved again. Claude Code, Codex and other apps named by a document count as one app on all your computers, so revoking one ends its access on every computer. A new owner login does not end it.

### Show jobs from other apps

Cronthing can show the scheduled jobs of Hermes and Claude Code desktop next to its own. The app keeps running them. Cronthing only reads its files and never changes them or starts a job. On the computer with the apps:

```sh
cronthing import add hermes
cronthing import add claude-desktop --from <the app's data folder>
cronthing import list
```

Nothing is read until you add an app. If that computer has a remote runner, add `--data-dir ~/.cronthing-runner` to each. The runner reads the apps when it starts and every 5 minutes after that. It sends job names, the app's ids for them, schedules, whether each job is on, and the computer's time zone. For Hermes it also sends how each run ended, with Hermes' error message, for runs since you added the app and from the last 7 days. When reading fails it sends the error text, which can contain file paths. Prompts, the folders jobs work in, and output stay on that computer.

| App | Reads | Usual folder | Shows how runs ended |
| --- | --- | --- | --- |
| Hermes | `cron/jobs.json`, the `timezone` in `config.yaml`, and `cron/executions.db` for how runs ended, which it copies to the system's temporary folder to read | `~/.hermes` | Yes, with its error message |
| Claude Code desktop | `claude-code-sessions/*/*/scheduled-tasks.json`, in the folder or one folder below it | None, use `--from` | Only when you ask a Claude session in that app, with Cronthing's MCP server and skill, to report them |

In WSL, an app installed on Windows keeps its data on the Windows side. Use `--from` with that folder as WSL sees it, below `/mnt`.

A schedule that Cronthing's cron accepts is shown as it is. For any other schedule, such as an interval, a one-time job or a limited number of runs, the calendar shows only the next run the app has worked out. A Claude Code desktop task whose cron schedule Cronthing cannot read is not shown; `cronthing import list` says why. A cron schedule without a time zone of its own is read in the zone of the computer with the apps.

An imported job is an `observe` job with its app as platform. Its id is the platform and a code made from the app's own id for it, so it stays when the job is renamed. It follows its original's name, schedule and on or off state. When the original is deleted, the job is marked as removed and keeps its history. When the app's files are missing or not in the expected format, the jobs stay as they were and `cronthing runners` and the page show the problem.

How a run ended, as Cronthing read it from Hermes, stands. An agent's report can add a summary to such a run, not change how it ended. When an agent reported a run before Cronthing read it, what Cronthing reads replaces how it ended and keeps the summary.

#### Another scheduler of your own

Any platform can report to Cronthing. Add a job with `mode: observe` and a `platform` name, without a `run` block, and let its agent call the `report_run` tool when it is done. Each report is recorded with the agent app that made it.

### Take over a job from another app

Print the imported job as a file on the computer with the app, change what you need, and add it on the hub's computer. `cronthing import list` shows the ids.

```sh
cronthing import edit claude-desktop-3f9a1c22 > weekly-notes.yaml
cronthing add weekly-notes.yaml
```

The job keeps its id and its history, and the app's later changes no longer overwrite it. Comments at the top of the file name what does not carry over, such as a model or permission mode chosen in the app. The file has `labels: [local]`, the label of the hub's own runner, and `read-only` access. If the app sits beside a remote runner, change the label to one of that runner's, or the job runs on the hub's computer. When the original has no cron schedule, or comes from an app whose agent Cronthing cannot run, `schedule` or `run.adapter` is empty, and `cronthing add` refuses the file until you fill it in.

The job runs with the agent installed next to the runner: in WSL, that is the Claude Code or Codex installed in WSL, with its own sign-in and settings.

> Then switch the original off in its app. Cronthing cannot do that, and until you do, both run, and `cronthing add`, `cronthing list` and the job's page warn about it.

## Reference

### Job file

| Field | Default | Meaning |
| --- | --- | --- |
| `id` | from `name` | Lowercase letters, digits and dashes, at most 100 |
| `name` | required | Shown in the calendar, at most 200 characters |
| `schedule` | required | [Five cron fields](#write-a-schedule) |
| `timezone` | `UTC` | Such as `Europe/Berlin` |
| `mode` | required | `trigger`: Cronthing runs the job. `observe`: another platform runs it and reports |
| `platform` | none | Name of that platform, at most 200 characters. Only for `observe`, and required there |
| `enabled` | `true` | `false` [pauses the job](#change-pause-or-stop-a-job) |
| `catchup` | `skip` | `skip`, `once` or `all`, for [missed times](#plan-for-failures-and-downtime) |
| `run` | none | What to execute. Only for `trigger`, and required there |

#### Inside run

| Field | Default | Meaning |
| --- | --- | --- |
| `adapter` | required | `claude-code`, `codex` or `shell` |
| `prompt` | required | The prompt, or the command that `sh -c` runs |
| `cwd` | a new directory | An existing directory on the runner: an absolute path, or one that starts with `~/`, the runner's home |
| `labels` | none | A runner must have all of them |
| `timeout` | `15m` | Such as `90s`, `15m` or `2h`, at most `6h` |
| `maxAttempts` | `1` | Attempts in all, from 1 to 10 |
| `secrets` | none | Names of [secrets](#give-a-job-a-secret) the job needs |
| `access` | `read-only` | `read-only`, `workspace` or `full`. A shell job is always `full` |

A run finds `CRONTHING_JOB_ID`, `CRONTHING_OCCURRENCE` and `CRONTHING_ATTEMPT` in its environment.

### Commands

Every command but `version` and `update` takes `--data-dir <dir>`. The `import` commands and `runner --hub` work on the computer with the apps or the runner. All others work on the hub's database, so use them on the hub's computer.

| Command | What it does |
| --- | --- |
| `cronthing serve` | Run the hub, with a runner of its own |
| `cronthing add <file>` | Add or replace a job |
| `cronthing list` | List the jobs |
| `cronthing run <job-id>` | Queue one run now. While a run queued this way still waits, another is not added |
| `cronthing logs <job-id>` | Print the log of the latest run, or of `--occurrence <time>` |
| `cronthing runner --hub <url>` | Run a remote runner. Options: `--labels`, `--concurrency` |
| `cronthing runner pair <name>` | Create a token for a remote runner. Option: `--labels` |
| `cronthing runner revoke <id>` | Disconnect a remote runner for good |
| `cronthing runners` | List runners with labels, agents and state, and each imported app with its last report |
| `cronthing owner link` | Print a link that signs a browser in |
| `cronthing owner setup <kind>` | Print a link that sets a `password` or `passkey` |
| `cronthing feed link <url>` | Create the private calendar link, replacing an earlier one |
| `cronthing feed revoke` | Turn that link off |
| `cronthing agents` | List the approved agent apps: id, name, the address of the document the name comes from or `self-registered`, where it returns after sign-in, when it was approved and last used |
| `cronthing agent revoke <id>` | End one app's access. It has to be approved again |
| `cronthing version` | Print the version |
| `cronthing update` | Install the newest version |
| `cronthing import add <app>` | Start showing an app's jobs. Option: `--from` |
| `cronthing import list` | Show the jobs found, those left out and why, and any problem |
| `cronthing import edit <job-id>` | Print an imported job as a job file |
| `cronthing import remove <app>` | Stop reading an app. Its jobs are marked as removed and keep their history |

#### Options of serve

| Option | Default | Meaning |
| --- | --- | --- |
| `--port` | `4270` | Port to listen on |
| `--host` | `127.0.0.1` | Address to listen on. The default also listens on `::1`. With one that is not a loopback address there is no sign-in and no calendar, unless you set a public address |
| `--public-url` | none | The hub's [public address](#reach-the-hub-from-outside) |
| `--session-hours` | `12` | How long a browser stays signed in, 1 to 720 |
| `--concurrency` | `2` | Runs at a time on the hub's own runner |
| `--no-runner` | off | Run no jobs on the hub's computer |
| `--lease-ttl` | `60` | Seconds after which a silent runner loses its run, 1 to 120. Restart remote runners after shortening it |
| `--tick` | `15` | Seconds between looks at the schedule, 1 to 30 |

### Files and disk space

| Path | What it holds |
| --- | --- |
| `~/.cronthing/cronthing.db` | Jobs, history, runners and sign-in |
| `~/.cronthing/logs/` | One log for each run, at most 1 MB over all its attempts |
| `~/.cronthing/runs/` | Directories of runs without a `cwd`. Once an hour at most, when a run starts, its runner deletes those older than 7 days |
| `~/.cronthing/secrets.env` | Secrets for the hub's own runner. You create it |
| `~/.cronthing-runner/` | The same kind of folder for a remote runner |

A run takes about 700 bytes in the database and a log file of at least 4 KB. A job that runs every minute adds roughly 370 MB and 2 GB a year, and nothing is deleted for you.

### What you can rely on

- At most one success is recorded for each scheduled time: a runner that lost its claim on a run cannot report a result for it any more. The work itself can happen twice when you allow retries.
- While the hub is up, every due time is queued. When a runner disappears, the run is offered again until its attempts are used up, then recorded as failed.
- A run is killed at its timeout with the processes it started. A process escapes if it moved to another process group or runs as another user, for example through `sudo`.
- A runner loses its run when the hub hears nothing from it for 60 seconds. Two unanswered heartbeats in a row are enough.
- Each run records the hash of its job, the versions of Cronthing and the agent, runner, attempt, start, end, exit code and log.

### When something goes wrong

Start with `cronthing logs <job-id>` for a job and `cronthing runners` for a machine.

| You see | What to do |
| --- | --- |
| start cronthing serve first | The hub has not run with this data folder yet. Start it, then ask for the link again. |
| no runner is connected | Start `cronthing serve`, or the remote runner. |
| no connected runner can take it: local lacks the label laptop | Start the runner that has the label, or change `labels` in the job. |
| local lacks the codex adapter | Install the agent on that machine, then restart the runner. If it is installed, the runner was started without your `PATH`. |
| another run of this job is active | Wait. Runs of one job never overlap. Lower `timeout` if it hangs. |
| secrets.env does not set REPORT_TOKEN | Add the name to `secrets.env` on the machine that runs the job. |
| secrets.env must be private to its owner | Run `chmod 600` on the file. |
| the directory … does not exist on this runner | Create it there, correct `cwd`, or add a label for the right machine. |
| timed out after 900 s | Raise `timeout`, or give the agent a smaller task. |
| runner lost | The machine went to sleep, lost its network or stopped. Set `maxAttempts` above 1 if the job may repeat. |
| missed while the hub was not running | Keep the hub on a computer that stays awake, or set `catchup`. |
| cron expression needs five fields | Count the fields, and [try the schedule here](#write-a-schedule). |
| the original is still on | Switch the job off in the app you took it over from, or both run. |
| The agent finishes but changed nothing | It has read-only access. See [what an agent may do](#decide-what-an-agent-may-do). |
| An agent app reports an invalid client | The hub has forgotten the app. Add the hub to it again. |

### Run it from the source

You need Node 22.18 or later. Node 22 prints an experimental warning for its SQLite module, Node 24 does not. In a copy of [the repository](https://github.com/emersio/cronthing):

```sh
npm ci --omit=dev
npm link
```

`npm link` puts the `cronthing` command on your `PATH`. It writes to npm's global directory; if that fails with `EACCES`, run `NPM_CONFIG_PREFIX=~/.local npm link` and have `~/.local/bin` on your `PATH`. To update, run `git pull` and `npm ci --omit=dev`.

To build the single file yourself, for the system you build it on:

```sh
npm ci
npm run build:binary
```

This writes `dist/cronthing`, one file of about 110 MB that needs neither Node nor this repository. It takes the same commands and reads the same data as the version that runs on Node.
