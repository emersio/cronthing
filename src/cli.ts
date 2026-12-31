#!/usr/bin/env node
import { once } from 'node:events'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import type { ParseArgsOptionsConfig } from 'node:util'
import { parse as parseYaml } from 'yaml'
import packageJson from '../package.json' with { type: 'json' }
import { adapters } from './adapters/index.ts'
import { loadSources, messageOf, newKey, readers, readSource, saveSources, takeoverFile } from './imports/index.ts'
import type { Source } from './imports/index.ts'
import { mirrorId, PLATFORMS } from './imports/report.ts'
import type { Platform } from './imports/report.ts'
import { SESSION_HOURS } from './auth.ts'
import { baseUrl, hubClient } from './hub-client.ts'
import { listGrants, revokeGrant } from './grants.ts'
import { isConnected, linkFeed, originalWarning, pairRunner, runnerApi, runNow, unclaimedReason } from './hub.ts'
import { hubAuth } from './owner.ts'
import { startRunner } from './runner.ts'
import { startScheduler } from './scheduler.ts'
import { hubListener, listenLoopback, LOOPBACK_ADDRESSES } from './server.ts'
import { parseSpec, timeZone } from './spec.ts'
import { logPath, openStore } from './store.ts'
import type { LinkKind, LoginKind, Store } from './store.ts'
import { compiledBinary, RELEASES, update } from './update.ts'

const clock = () => new Date()
const dataDirOption = { 'data-dir': { type: 'string', default: join(homedir(), '.cronthing') } } as const
const LOGIN_KINDS: LoginKind[] = ['password', 'passkey']

const USAGE = {
  serve: 'serve [--port 4270] [--host 127.0.0.1] [--public-url <https-url>] [--session-hours 12] [--no-runner] [--concurrency 2] [--lease-ttl 60] [--tick 15]',
  runner:
    'runner [--hub <url>] [--labels a,b] [--concurrency 2] [--token <token>, or CRONTHING_RUNNER_TOKEN to hide it from other local users]',
  'runner pair': 'runner pair <name> [--labels a,b]',
  'runner revoke': 'runner revoke <id>',
  runners: 'runners',
  'owner setup': 'owner setup <password|passkey>',
  'owner link': 'owner link',
  'feed link': 'feed link <public-url>',
  'feed revoke': 'feed revoke',
  add: 'add <file.yaml>',
  list: 'list',
  run: 'run <job-id>',
  logs: 'logs <job-id> [--occurrence <time>]',
  agents: 'agents',
  'agent revoke': 'agent revoke <id>',
  'import add': 'import add <platform> [--from <folder>]',
  'import list': 'import list',
  'import edit': 'import edit <job-id>',
  'import remove': 'import remove <platform>',
  version: 'version',
  update: 'update',
}

function parse<const T extends ParseArgsOptionsConfig>(command: keyof typeof USAGE, args: string[], options: T) {
  const parsed = parseArgs({ args, options: { ...dataDirOption, ...options }, allowPositionals: true })
  const expected = USAGE[command].split(' ').filter((word) => /^<.+>$/.test(word)).length
  if (parsed.positionals.length !== expected) throw new Error(`usage: cronthing ${USAGE[command]} [--data-dir <dir>]`)
  return parsed
}

function wholeNumber(option: string, text: string, min: number, max: number): number {
  const value = /^\d+$/.test(text) ? Number(text) : NaN
  if (!(value >= min && value <= max)) throw new Error(`--${option} must be a whole number from ${min} to ${max}`)
  return value
}

const labelsOf = (text: string) => text.split(',').map((label) => label.trim()).filter(Boolean)

const stopSignal = () =>
  new Promise<void>((stop) => {
    process.once('SIGINT', () => stop())
    process.once('SIGTERM', () => stop())
    process.on('SIGHUP', () => stop())
  })

function ensureDir(dir: string): string {
  const dataDir = resolve(dir)
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  return dataDir
}

function open(dir: string): { dataDir: string; store: Store } {
  const dataDir = ensureDir(dir)
  return { dataDir, store: openStore(join(dataDir, 'cronthing.db')) }
}

function publicAddress(text: string): string {
  const rule = 'https://, without a path, because apps and browsers sign in there'
  const allows = ({ protocol, pathname, search, hash }: URL) => protocol === 'https:' && pathname === '/' && !search && !hash
  return baseUrl('public', text, rule, allows).origin
}

function offersSignIn(address: string): boolean {
  const { protocol, hostname } = new URL(address)
  return protocol === 'https:' || hostname === 'localhost'
}

async function serve(args: string[]): Promise<void> {
  const { values } = parse('serve', args, {
    port: { type: 'string', default: '4270' },
    host: { type: 'string', default: '127.0.0.1' },
    'public-url': { type: 'string' },
    'session-hours': { type: 'string', default: String(SESSION_HOURS) },
    'no-runner': { type: 'boolean', default: false },
    concurrency: { type: 'string', default: '2' },
    'lease-ttl': { type: 'string', default: '60' },
    tick: { type: 'string', default: '15' },
  })
  const port = wholeNumber('port', values.port, 0, 65_535)
  const concurrency = wholeNumber('concurrency', values.concurrency, 1, 1_000)
  const leaseTtlMs = wholeNumber('lease-ttl', values['lease-ttl'], 1, 120) * 1_000
  const intervalMs = wholeNumber('tick', values.tick, 1, 30) * 1_000
  const sessionHours = wholeNumber('session-hours', values['session-hours'], 1, 720)
  const publicUrl = values['public-url'] === undefined ? undefined : publicAddress(values['public-url'])
  const stopped = stopSignal()
  const { dataDir, store } = open(values['data-dir'])

  const options = { dataDir, clock, leaseTtlMs }
  const listen = async () => {
    const server = createServer().listen(port, values.host)
    await once(server, 'listening')
    return [server]
  }
  const servers = await (values.host === '127.0.0.1' ? listenLoopback([createServer(), createServer()], port) : listen())
  const { address, family, port: bound } = servers[0]!.address() as AddressInfo
  const host = LOOPBACK_ADDRESSES.includes(address) ? 'localhost' : family === 'IPv6' ? `[${address}]` : address
  const url = `http://${host}:${bound}`
  const signInUrl = publicUrl ?? url
  const auth = offersSignIn(signInUrl) ? await hubAuth(store, join(dataDir, 'cronthing.db'), signInUrl, clock, sessionHours) : undefined
  store.setHubUrl(signInUrl)
  const listener = hubListener(store, { ...options, auth })
  for (const server of servers) server.on('request', listener)
  const stopScheduler = startScheduler(store, { clock, intervalMs })
  let runner: Awaited<ReturnType<typeof startRunner>> | undefined
  if (!values['no-runner']) {
    store.addRunner('local', 'local')
    runner = await startRunner({
      api: runnerApi(store, 'local', options),
      adapters,
      labels: ['local'],
      dataDir,
      concurrency,
    })
  }
  console.log(`cronthing is serving on ${url}`)

  await stopped
  stopScheduler()
  await runner?.stop()
  const closed = Promise.all(servers.map((server) => once(server, 'close')))
  for (const server of servers) {
    server.close()
    server.closeAllConnections()
  }
  await closed
  auth?.options.database.close()
  store.close()
}

async function runner(args: string[]): Promise<void> {
  if (args[0] === 'pair') return pair(args.slice(1))
  if (args[0] === 'revoke') return revoke(args.slice(1))
  const { values } = parse('runner', args, {
    'data-dir': { type: 'string', default: join(homedir(), '.cronthing-runner') },
    hub: { type: 'string', default: process.env.CRONTHING_HUB },
    token: { type: 'string', default: process.env.CRONTHING_RUNNER_TOKEN },
    labels: { type: 'string' },
    concurrency: { type: 'string', default: '2' },
  })
  if (!values.hub) throw new Error('no hub URL, pass --hub or set CRONTHING_HUB')
  if (!values.token) {
    throw new Error('no runner token, set CRONTHING_RUNNER_TOKEN or pass --token, which other local users can see')
  }
  const concurrency = wholeNumber('concurrency', values.concurrency, 1, 1_000)
  const api = hubClient(values.hub, values.token)
  const running = await startRunner({
    api,
    adapters,
    labels: values.labels === undefined ? undefined : labelsOf(values.labels),
    dataDir: resolve(values['data-dir']),
    concurrency,
  })
  const ended = Promise.race([stopSignal(), api.refused])
  console.log(`cronthing runner is connected to ${values.hub}`)
  const refusal = await ended
  await running.stop()
  if (refusal) throw refusal
}

function pair(args: string[]): void {
  const { values, positionals } = parse('runner pair', args, { labels: { type: 'string', default: '' } })
  const name = positionals[0]!
  const { id, token } = pairRunner(open(values['data-dir']).store, name, labelsOf(values.labels))
  console.log(`paired ${name} as ${id}, set its token on the runner's machine, it is not shown again:`)
  console.log(`export CRONTHING_RUNNER_TOKEN=${token}`)
}

function revoke(args: string[]): void {
  const { values, positionals } = parse('runner revoke', args, {})
  const id = positionals[0]!
  if (id === 'local') throw new Error('local is the embedded runner, turn it off with serve --no-runner')
  if (!open(values['data-dir']).store.revokeRunner(id, clock())) throw new Error(`no active runner ${id}`)
  console.log(`revoked ${id}`)
}

function runners(args: string[]): void {
  const { store } = open(parse('runners', args, {}).values['data-dir'])
  const now = clock()
  for (const runner of store.listRunners()) {
    const { id, name, labels, adapters, lastSeen, revokedAt } = runner
    const versions = adapters.map((adapter) => `${adapter.id} ${adapter.version}`).join(',')
    const state = revokedAt ? 'revoked' : isConnected(runner, now) ? 'connected' : 'disconnected'
    console.log([id, name, labels.join(',') || '-', versions || '-', lastSeen ?? 'never', state].join('\t'))
  }
  const names = new Map(store.listRunners().map(({ id, name }) => [id, name]))
  const sources = store.listSources()
  if (sources.length > 0) console.log('\nimported platforms:')
  for (const { platform, runnerId, reportedAt, problem, jobs } of sources) {
    const read = problem ? `problem: ${problem}` : `${jobs} ${jobs === 1 ? 'job' : 'jobs'}`
    console.log([platform, names.get(runnerId) ?? runnerId, `reported ${reportedAt}`, read].join('\t'))
  }
}

function signInAddress(store: Store, unserved: string): string {
  const url = store.getHubUrl()
  if (!url) throw new Error(unserved)
  if (!offersSignIn(url)) {
    throw new Error('this hub offers no sign-in, start cronthing serve with --public-url https://… or without --host')
  }
  return url
}

function openAuth(dir: string) {
  const { dataDir, store } = open(dir)
  const url = signInAddress(store, 'start cronthing serve first')
  return { store, auth: hubAuth(store, join(dataDir, 'cronthing.db'), url, clock) }
}

async function agents(args: string[]): Promise<void> {
  const { store, auth } = openAuth(parse('agents', args, {}).values['data-dir'])
  for (const { id, app, identifiedBy, returnHost, approvedAt, lastUsedAt } of await listGrants(await auth, store)) {
    console.log([id, app, identifiedBy, returnHost, `approved ${approvedAt}`, `last used ${lastUsedAt ?? 'never'}`].join('\t'))
  }
}

async function agent(args: string[]): Promise<void> {
  if (args[0] !== 'revoke') throw new Error(`usage: cronthing ${USAGE['agent revoke']}`)
  const { values, positionals } = parse('agent revoke', args.slice(1), {})
  const { store, auth } = openAuth(values['data-dir'])
  const id = positionals[0]!
  if (!(await revokeGrant(await auth, store, id, clock()))) throw new Error(`no grant ${id}`)
  console.log(`revoked ${id}, the app has to be approved again`)
}

function owner(args: string[]): void {
  if (args[0] === 'setup') return ownerSetup(args.slice(1))
  if (args[0] === 'link') return ownerLink(args.slice(1))
  throw new Error('usage: cronthing owner <setup|link>')
}

function ownerUrl(dir: string, kind: LinkKind) {
  const { store } = open(dir)
  const url = signInAddress(store, 'start cronthing serve first, the link points to it')
  const where = new URL(url).protocol === 'https:' ? '' : ' on this computer'
  return { where, link: `${url}/owner/setup?token=${store.createOwnerSetup(kind, clock())}` }
}

function ownerLink(args: string[]): void {
  const { where, link } = ownerUrl(parse('owner link', args, {}).values['data-dir'], 'link')
  console.log(`open this link${where} within 10 minutes to sign that browser in, it works once and is not shown again:`)
  console.log(link)
}

function ownerSetup(args: string[]): void {
  const { values, positionals } = parse('owner setup', args, {})
  const kind = LOGIN_KINDS.find((name) => name === positionals[0])
  if (!kind) throw new Error(`usage: cronthing ${USAGE['owner setup']}`)
  const { where, link } = ownerUrl(values['data-dir'], kind)
  console.log(`open this link${where} within 10 minutes to set the owner's ${kind}, it is not shown again:`)
  console.log(link)
}

function feed(args: string[]): void {
  if (args[0] === 'link') return link(args.slice(1))
  if (args[0] === 'revoke') return unlink(args.slice(1))
  throw new Error('usage: cronthing feed <link|revoke>')
}

function link(args: string[]): void {
  const { values, positionals } = parse('feed link', args, {})
  const base = baseUrl(
    'public',
    positionals[0]!,
    'https://, because the link is all it takes to read the feed',
    ({ protocol }) => protocol === 'https:',
  )
  const named = process.env.TZ?.replace(/^:/, '')
  const zone = timeZone.safeParse(named ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
  if (!zone.success) throw new Error("this computer's time zone is unknown, set TZ to a name such as Europe/Berlin")
  const { token, replaced } = linkFeed(open(values['data-dir']).store)
  const url = new URL(`feed/${token}.ics`, base)
  url.searchParams.set('tz', zone.data)
  console.log(`linked the calendar feed${replaced ? ', the old address has stopped working' : ''}`)
  console.log('anyone with this address can see job names, ids and times, it is not shown again:')
  console.log(url.href)
}

function unlink(args: string[]): void {
  const { values } = parse('feed revoke', args, {})
  if (!open(values['data-dir']).store.revokeFeedToken()) throw new Error('there is no calendar feed link')
  console.log('revoked the calendar feed link')
}

function add(args: string[]): void {
  const { values, positionals } = parse('add', args, {})
  const spec = parseSpec(parseYaml(readFileSync(positionals[0]!, 'utf8')))
  const { store } = open(values['data-dir'])
  const existing = store.getJob(spec.id)
  const job = store.putJob(spec, 'cli', clock())
  const verb = existing?.source === 'import' ? `took over` : existing ? 'updated' : 'added'
  console.log(`${verb} ${spec.id}`)
  const warning = originalWarning(job)
  if (warning) console.error(`warning: ${warning}`)
}

function list(args: string[]): void {
  const { store } = open(parse('list', args, {}).values['data-dir'])
  for (const job of store.listJobs()) {
    const { id, name, spec, mirror } = job
    const enabled = spec.enabled ? 'enabled' : 'disabled'
    const state = job.source === 'import' && mirror?.state === 'removed' ? 'removed' : enabled
    const warning = originalWarning(job) ? ` (${mirror!.platform} still runs the original)` : ''
    const schedule = spec.schedule ?? `next ${mirror?.nextRun ?? 'unknown'}`
    console.log([id, state + warning, schedule, spec.timezone, spec.platform, name].join('\t'))
  }
}

function importCommand(args: string[]): Promise<void> {
  if (args[0] === 'add') return importAdd(args.slice(1))
  if (args[0] === 'list') return importList(args.slice(1))
  if (args[0] === 'remove') return importRemove(args.slice(1))
  if (args[0] === 'edit') return importEdit(args.slice(1))
  throw new Error('usage: cronthing import <add|list|edit|remove>')
}

async function importEdit(args: string[]): Promise<void> {
  const { values, positionals } = parse('import edit', args, {})
  process.stdout.write(await takeoverFile(await loadSources(ensureDir(values['data-dir'])), positionals[0]!))
}

function platformOf(text: string): Platform {
  const platform = PLATFORMS.find((name) => name === text)
  if (!platform) throw new Error(`unknown platform ${text}, use one of ${PLATFORMS.join(', ')}`)
  return platform
}

async function showSource(source: Source): Promise<void> {
  console.log(`${source.platform} from ${source.from}`)
  let reading
  try {
    reading = await readSource(source)
  } catch (error) {
    console.log(`  problem: ${messageOf(error)}`)
    return
  }
  if (reading.jobs.length === 0) console.log('  no jobs')
  for (const { originalId, name, enabled, schedule } of reading.jobs) {
    const when = 'cron' in schedule ? `${schedule.cron}${schedule.timezone ? ` ${schedule.timezone}` : ''}` : `next ${schedule.next ?? 'unknown'}`
    console.log(['', mirrorId(source.platform, source.key, originalId), enabled ? 'on' : 'off', when, name].join('\t'))
  }
  for (const { name, why } of reading.leftOut) console.log(`  left out ${name}: ${why}`)
}

async function importAdd(args: string[]): Promise<void> {
  const { values, positionals } = parse('import add', args, { from: { type: 'string' } })
  const platform = platformOf(positionals[0]!)
  const folder = values.from ?? readers[platform].defaultFolder()
  if (folder === undefined) throw new Error(`${platform} has no usual folder on this system, pass --from with its data folder`)
  const from = resolve(folder)
  if (!statSync(from, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`the folder ${from} does not exist`)
  const dataDir = ensureDir(values['data-dir'])
  const sources = await loadSources(dataDir)
  if (sources.some((source) => source.platform === platform)) {
    throw new Error(`${platform} is already imported, remove it first to read it from another folder`)
  }
  const source = { platform, from, key: newKey(), added: clock().toISOString() }
  await saveSources(dataDir, [...sources, source])
  console.log(`importing ${platform}; the runner reports it within 5 minutes, found now:`)
  await showSource(source)
}

async function importList(args: string[]): Promise<void> {
  const { values } = parse('import list', args, {})
  const sources = await loadSources(ensureDir(values['data-dir']))
  if (sources.length === 0) console.log('no platforms are imported, add one with cronthing import add <platform>')
  for (const source of sources) await showSource(source)
}

async function importRemove(args: string[]): Promise<void> {
  const { values, positionals } = parse('import remove', args, {})
  const platform = platformOf(positionals[0]!)
  const dataDir = ensureDir(values['data-dir'])
  const sources = await loadSources(dataDir)
  if (!sources.some((source) => source.platform === platform)) throw new Error(`${platform} is not imported`)
  await saveSources(dataDir, sources.filter((source) => source.platform !== platform))
  console.log(`stopped importing ${platform}; its jobs are marked as removed at the runner's next report and keep their history`)
}

function run(args: string[]): void {
  const { values, positionals } = parse('run', args, {})
  const id = positionals[0]!
  const occurrence = runNow(open(values['data-dir']).store, id, clock())
  console.log(`queued ${id} at ${occurrence}; it runs when cronthing serve is up`)
}

function logs(args: string[]): void {
  const { values, positionals } = parse('logs', args, { occurrence: { type: 'string' } })
  const { dataDir, store } = open(values['data-dir'])
  const id = positionals[0]!
  if (!store.getJob(id)) throw new Error(`no job ${id}`)
  const { occurrence } = values
  const attempted = occurrence === undefined ? store.getLatestAttempted(id) : store.getLease(id, occurrence)
  const pending = store
    .listLeases(['pending'])
    .findLast((lease) => lease.jobId === id && (occurrence === undefined || lease.occurrence === occurrence))
  const logged = attempted !== undefined && attempted.attempts.length > 0
  if (!logged && !pending) throw new Error(`no log for ${id}${occurrence === undefined ? '' : ` at ${occurrence}`}`)
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error
    process.exit()
  })
  if (logged) process.stdout.write(readFileSync(join(dataDir, logPath(id, attempted.occurrence))))
  if (pending) {
    const reason = unclaimedReason(store, pending, clock())
    console.log(`${logged ? '\n' : ''}--- ${pending.occurrence} is pending${reason ? `: ${reason}` : ''} ---`)
  }
}

function version(args: string[]): void {
  parse('version', args, {})
  console.log(packageJson.version)
}

function updateCommand(args: string[]): Promise<void> {
  parse('update', args, {})
  return update(compiledBinary(import.meta.url, process.execPath), RELEASES)
}

const commands: Record<string, (args: string[]) => void | Promise<void>> = {
  serve,
  runner,
  runners,
  owner,
  feed,
  add,
  list,
  run,
  logs,
  agents,
  agent,
  import: importCommand,
  version,
  update: updateCommand,
}

try {
  const [name = '', ...args] = process.argv.slice(2)
  if (!Object.hasOwn(commands, name)) throw new Error(`usage: cronthing <${Object.keys(commands).join('|')}>`)
  await commands[name]!(args)
} catch (error) {
  console.error(`cronthing: ${(error as Error).message.split('\n')[0]}`)
  process.exit(1)
}
