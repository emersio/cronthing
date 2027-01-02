# Cronthing

Cronthing puts your agents on one schedule. It runs their jobs on your own machines, shows jobs your other agent apps already run, and puts it all in the calendar app you already use.

It is self-hosted: a hub decides when each job is due, and runners on your machines execute it with Claude Code, Codex or a shell command. Any other agent with a command line runs as a shell job, which always has full access. Scheduled jobs from Claude Code desktop and Hermes can appear beside your own. A calendar page shows every planned time and every run with its log.

The hub keeps its database and logs on your machine, in `~/.cronthing`. Cronthing sends nothing to a service of its own.

![The calendar, with a week of planned and finished runs](website/images/calendar-grid.webp)

## Install

On Linux or WSL, on an x64 or arm64 machine, or on a Mac with Apple silicon:

```sh
curl -fsSL https://github.com/emersio/cronthing/releases/latest/download/install.sh | sh
```

This puts one file, `cronthing`, in `~/.local/bin`. To update it later, run `cronthing update`. [Install Cronthing](docs/reference.md#install-cronthing) has the details, and [Run it from the source](docs/reference.md#run-it-from-the-source) is for a copy of this repository.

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

The job now runs every day at nine. To see it run at once, open a second terminal:

```sh
cronthing run hello
cronthing logs hello
```

For the calendar, print a sign-in link and open it in a browser on the same computer:

```sh
cronthing owner link
```

## In your calendar app

Subscribe once, and your agents' jobs appear beside your meetings in Apple Calendar, Google Calendar, Outlook, Thunderbird or any other app that takes a calendar link. An app on the hub's computer can use this address:

```
http://127.0.0.1:4270/calendar.ics
```

An online service such as Google Calendar needs a hub with a [public address](docs/reference.md#reach-the-hub-from-outside) and a private link:

```sh
cronthing feed link https://cron.example.com
```

The feed carries job names, ids and scheduled times, not how the runs ended. Each app decides how often it looks for changes. [See jobs in your calendar app](docs/reference.md#see-jobs-in-your-calendar-app) has the details.

## Guide

[docs/reference.md](docs/reference.md) is the whole guide. Its parts:

- **Start:** [keep the hub running](docs/reference.md#keep-the-hub-running)
- **Jobs:** [agent jobs](docs/reference.md#give-an-agent-a-job), [schedules](docs/reference.md#write-a-schedule), [what an agent may do](docs/reference.md#decide-what-an-agent-may-do), [secrets](docs/reference.md#give-a-job-a-secret), [failures and downtime](docs/reference.md#plan-for-failures-and-downtime)
- **The calendar:** [reading it](docs/reference.md#read-the-calendar), [looking into a run](docs/reference.md#look-into-a-run), [calendar apps](docs/reference.md#see-jobs-in-your-calendar-app)
- **More machines:** [remote runners](docs/reference.md#run-jobs-on-another-machine), [a public address](docs/reference.md#reach-the-hub-from-outside), [password or passkey](docs/reference.md#set-a-password-or-passkey)
- **Agents and other apps:** [agents over MCP](docs/reference.md#let-agents-see-and-add-jobs), [jobs of other apps](docs/reference.md#show-jobs-from-other-apps), [taking one over](docs/reference.md#take-over-a-job-from-another-app)
- **Reference:** [job file](docs/reference.md#job-file), [commands](docs/reference.md#commands), [files and disk space](docs/reference.md#files-and-disk-space), [what you can rely on](docs/reference.md#what-you-can-rely-on), [when something goes wrong](docs/reference.md#when-something-goes-wrong)

## Development

```sh
npm ci
npm test
npm run typecheck
npm run build:guide
scripts/smoke.sh node src/cli.ts
npm run build:binary
scripts/smoke.sh dist/cronthing
```

The smoke script starts a hub and a remote runner in a temporary directory, takes jobs through them and cleans up after itself. Every pull request runs these checks.

`npm run build:guide` writes `website/guide.html` from `docs/reference.md` and `scripts/guide-template.html`. Change those two, never the page itself; the tests fail when the page is stale.

## Layout

| Folder | Contents |
| --- | --- |
| `src/` | The hub, the runner, the command line and the calendar page, in TypeScript |
| `docs/` | The guide's text |
| `website/` | The site at [cronthing.com](https://cronthing.com/) |
| `scripts/` | The guide builder, the installer and the smoke test |
| `plugins/skill/` | The skill that teaches agents to use Cronthing |

[ARCHITECTURE.md](ARCHITECTURE.md) maps every module, follows a run through the code, and names the rules the code keeps.

## License

Copyright (C) 2026 terminalis. Cronthing is licensed under the GNU Affero General Public License, version 3 only (`AGPL-3.0-only`). See [LICENSE](LICENSE).
