# Architecture

Cronthing is one TypeScript program, started as `cronthing serve` for the hub or `cronthing runner` for a remote runner.
The hub holds the schedule, the history and the calendar page in one SQLite database. Runners ask the hub for work and
execute it. The hub starts a runner of its own in the same process, which calls the same API without HTTP.

```mermaid
flowchart LR
  subgraph hub[Hub: cronthing serve]
    scheduler[scheduler.ts] --> store[(cronthing.db)]
    server[server.ts] --> store
    api[runnerApi in hub.ts] --> store
    server --> api
    local[local runner] --> api
  end
  cli[Other commands] --> store
  browser[Calendar page] --> server
  calendars[Calendar apps] --> server
  agents[Agent apps over MCP] --> server
  remote[Remote runner] -->|HTTPS| server
  local --> tools[claude, codex, sh]
  remote --> tools2[claude, codex, sh]
```

## Module map

### Hub: `src/`

| File | What it owns |
|---|---|
| `cli.ts` | Every command, its options and what it prints; starts and stops the hub and a runner |
| `store.ts` | The database: schema, migrations, and every read and write of jobs, leases, runs, runners and settings |
| `scheduler.ts` | The tick: expires lost leases, queues due times, and applies `catchup` and `enabled` |
| `hub.ts` | What a runner may do (`runnerApi`): claim, heartbeat, log, complete, mirror; also pairing, feed links and run-now |
| `server.ts` | The HTTP routes, who may use each one, request limits and JSON answers |
| `spec.ts` | The job file: its schema, defaults and hash |
| `cron.ts`, `tz.ts` | Cron schedules, and local days and times across clock changes |
| `plan.ts` | The calendar's events: planned times joined with leases and runs |
| `ical.ts` | The calendar feed |
| `auth.ts`, `owner.ts` | Better Auth's configuration, and the one owner's login |
| `grants.ts` | The agent apps the owner approved |
| `mcp-route.ts`, `mcp.ts` | The `/mcp` route and its token check, and the tools with their limits |
| `update.ts` | `cronthing update` |

### Runner: `src/`

| File | What it owns |
|---|---|
| `runner.ts` | Claiming, executing, heartbeats, timeouts, sending the log, secrets and cleaning up old run directories |
| `runner-api.ts` | The interface between hub and runner, and the limits both share |
| `hub-client.ts` | That interface over HTTP, for a remote runner |
| `adapters/` | How to detect and start Claude Code, Codex and a shell, and read what they print; `process.ts` starts and kills processes |
| `imports/` | Reading the jobs of Hermes and Claude Code desktop, and the report the runner sends about them |

### Pages: `src/`

| File | What it owns |
|---|---|
| `ui.ts` | The calendar page's HTML, web manifest, icons and Content Security Policy |
| `ui-script.ts` | The page's state, requests and controls; its first half, `calendar`, is pure and tested without a browser |
| `ui-layouts.ts`, `ui-panel.ts` | The grid, timetable and ledger layouts, and the panel that shows a run |
| `ui-theme.ts` | The Light / Dark / System choice, applied before the first paint |
| `ui-style.ts`, `ui-sky.ts`, `colors.ts` | The styles, the sky behind the calendar, and the color of each app |
| `ui-font.ts`, `ui-icons.ts` | The embedded typeface and icons |
| `owner-pages.ts` | The sign-in, setup and approval pages |

### Around them

| Path | What it is |
|---|---|
| `docs/reference.md` | The guide's text, and the reference for users |
| `scripts/` | The guide builder and its template, the installer, and the smoke test |
| `website/` | The site at [cronthing.com](https://cronthing.com/), published by `.github/workflows/pages.yml`; `guide.html` is generated |
| `plugins/skill/` | The skill that teaches an agent when to use the MCP tools |
| `test/` | The tests, one file for each module or behavior |
| `licenses/` | Licenses of material the npm packages don't carry; `release.yml` adds them to `LICENSES.txt` in each release |

## From a due time to a result

1. `tick` in `scheduler.ts` runs every 15 seconds. For each enabled trigger job it finds the times due since the last
   tick and calls `store.createLease`, which adds a `pending` lease unless that time already has a lease or a run.
2. A runner waits in `claim` for up to 25 seconds. `claimNext` in `hub.ts` takes the oldest pending lease whose job is
   not already running and whose adapter and labels the runner has, and `store.openAttempt` leases it.
3. `execute` in `runner.ts` detects the agent, reads the job's secrets, prepares its directory and calls the adapter's
   `run`. Output goes to `api.log` as it arrives, and the hub appends it to the run's log file.
4. Meanwhile the runner sends a heartbeat three times in each lease period. Each one extends the lease.
5. `api.complete` closes the attempt. The run is recorded as `ok`, or as `failed` once its attempts are used up; until
   then the lease goes back to `pending`.
6. The calendar page asks `/api/plan` again, where `planEvents` in `plan.ts` joins the planned times with leases and
   runs.

## Lease states

| State | Set by | Meaning |
|---|---|---|
| `pending` | `createLease`, or a failed attempt with attempts left | Waiting for a runner |
| `leased` | `openAttempt` | A runner has claimed it |
| `running` | The first heartbeat | The runner is working on it |
| `done` | `closeAttempt`, `skipLease` | A run is recorded |
| `expired` | `closeAttempt` after the runner was lost | A run is recorded as failed |

## Who may call the hub

The hub listens on loopback. `hubListener` in `server.ts` sorts each request by path:

- `/runner/` needs a runner's token, of which the database holds only a hash.
- `/feed/` needs the feed's token. `/calendar.ics` gives the same feed without one, to loopback requests only.
- `/`, `/api/` and the log need the owner's session. `/api/health` does not.
- `/mcp` needs an access token of an app the owner approved, checked against the approval on every request.
- With `--public-url`, sign-in, the owner's pages and `/mcp` also answer requests that come through the proxy. Without
  it, only `/runner/`, `/feed/` and `/mcp` do.

## Invariants

| Name | Rule | Enforced in |
|---|---|---|
| One success per time | Only the runner that holds the current attempt can report on it | `held` in `hub.ts` |
| No overlap | A job has at most one leased or running lease | `heldBack` in `hub.ts` |
| Every due time is accounted for | A time that does not run is recorded as skipped, or as failed if it was tried | `scheduler.ts` |
| Agents stay limited | An app can add only read-only Claude Code and Codex jobs without secrets, and cannot change the user's jobs | `mcp.ts` |
| Secrets stay on the runner | A job names its secrets; the values are read from a private file where it runs | `readSecrets` in `runner.ts` |
| Pages run only their own code | Each page's policy allows its scripts and styles by hash, and nothing from elsewhere | `htmlHeaders` in `ui.ts` |
| The guide matches the reference | `website/guide.html` is what `build-guide.ts` makes | `test/guide.test.ts` |
| Site links work | Local links on the site's pages lead to files that exist | `test/website.test.ts` |

## Testing

`npm test` runs the tests with Node's test runner on Linux and macOS. They start real hubs on free ports with temporary
databases, and stand-ins for `claude` and `codex`. `npm run typecheck` checks the types. `scripts/smoke.sh` takes jobs
through a hub and a remote runner, from the source or from the compiled binary. `ci.yml` runs all three on every pull
request, on Linux, and `release.yml` on every platform it builds.
