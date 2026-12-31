import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { parseSpec, specHash } from '../src/spec.ts'

const run = { adapter: 'claude-code', prompt: 'Summarize mail' }
const trigger = { name: 'Mail Digest!', schedule: '0 7 * * *', mode: 'trigger', run }
const observe = { name: 'Backup', schedule: '0 3 * * *', mode: 'observe', platform: 'github-actions' }
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const withRun = (extra: object) => ({ ...trigger, run: { ...run, ...extra } })

test('a trigger job gets the defaults and the adapter as platform', () => {
  assert.deepEqual(parseSpec(trigger), {
    id: `mail-digest-${sha('Mail Digest!').slice(0, 8)}`,
    name: 'Mail Digest!',
    schedule: '0 7 * * *',
    timezone: 'UTC',
    mode: 'trigger',
    platform: 'claude-code',
    enabled: true,
    catchup: 'skip',
    run: {
      adapter: 'claude-code',
      prompt: 'Summarize mail',
      labels: [],
      timeoutMs: 900_000,
      maxAttempts: 1,
      secrets: [],
      access: 'read-only',
    },
  })
})

test('an observe job keeps its platform and has no run block', () => {
  const spec = parseSpec(observe)
  assert.equal(spec.platform, 'github-actions')
  assert.equal('run' in spec, false)
})

test('given values are kept', () => {
  const spec = parseSpec({
    ...withRun({ cwd: '~/inbox', labels: ['home'], timeout: '6h', maxAttempts: 10, secrets: ['A_1'], access: 'full' }),
    id: 'digest',
    timezone: 'Europe/London',
    enabled: false,
    catchup: 'all',
  })
  assert.equal(spec.id, 'digest')
  assert.equal(spec.timezone, 'Europe/London')
  assert.equal(spec.enabled, false)
  assert.equal(spec.catchup, 'all')
  assert.deepEqual(spec.run, {
    adapter: 'claude-code',
    prompt: 'Summarize mail',
    cwd: '~/inbox',
    labels: ['home'],
    timeoutMs: 21_600_000,
    maxAttempts: 10,
    secrets: ['A_1'],
    access: 'full',
  })
  assert.equal(parseSpec(withRun({ timeout: '90s' })).run?.timeoutMs, 90_000)
})

test('a working directory is absolute or below the home directory', () => {
  for (const cwd of ['/', '/srv/notes', '~', '~/', '~/notes']) assert.equal(parseSpec(withRun({ cwd })).run?.cwd, cwd)
})

test('the derived id does not change with the adapter', () => {
  assert.equal(parseSpec(withRun({ adapter: 'codex' })).id, parseSpec(trigger).id)
})

test('a name with no latin characters still gets an id', () => {
  assert.equal(parseSpec({ ...observe, name: '日報' }).id, sha('日報').slice(0, 8))
})

test('a long name gives an id of at most 100 characters that still tells names apart', () => {
  const ids = ['a', 'b'].map((end) => parseSpec({ ...observe, name: `${'word '.repeat(39)}${end}` }).id)
  for (const id of ids) {
    assert.ok(id.length <= 100, id)
    assert.equal(parseSpec({ ...observe, id }).id, id)
    assert.doesNotMatch(id, /--/)
  }
  assert.notEqual(ids[0], ids[1])
  const at = (length: number) => parseSpec({ ...observe, name: 'x'.repeat(length) }).id.length
  assert.deepEqual([at(90), at(91), at(92), at(200)], [99, 100, 100, 100])
})

test('names and platforms may use any script up to 200 characters', () => {
  const name = '日'.repeat(198) + '😀'
  assert.equal(parseSpec({ ...observe, id: 'a'.repeat(100), name, platform: name }).name, name)
})

test('a shell job resolves to full access', () => {
  assert.equal(parseSpec(withRun({ adapter: 'shell' })).run?.access, 'full')
  assert.equal(parseSpec(withRun({ adapter: 'shell', access: 'full' })).run?.access, 'full')
})

test('invalid specs are rejected with a message naming the field', () => {
  const { run: _, ...noRun } = trigger
  const { platform: __, ...noPlatform } = observe
  const bad: [unknown, RegExp][] = [
    [noRun, /^run: /],
    [{ ...observe, run }, /^run: /],
    [{ ...trigger, platform: 'codex' }, /^platform: /],
    [noPlatform, /^platform: /],
    [{ ...trigger, nope: 1 }, /nope/],
    [withRun({ nope: 1 }), /^run: .*nope/],
    [withRun({ timeoutMs: 1 }), /timeoutMs/],
    [null, /^spec: /],
    [{ ...trigger, name: '' }, /^name: /],
    [{ ...trigger, mode: 'watch' }, /^mode: /],
    [{ ...trigger, id: 'Bad_Id' }, /^id: /],
    [{ ...trigger, id: '-a' }, /^id: /],
    [{ ...trigger, id: 'a'.repeat(101) }, /^id: /],
    [{ ...trigger, name: 'a'.repeat(201) }, /^name: /],
    [{ ...trigger, name: 'a\nb' }, /^name: may not contain control characters$/],
    [{ ...trigger, name: 'a\u0085' }, /^name: /],
    [{ ...observe, platform: 'a'.repeat(201) }, /^platform: /],
    [{ ...observe, platform: 'a\tb' }, /^platform: may not contain control characters$/],
    [{ ...trigger, schedule: '61 * * * *' }, /^schedule: .*minute/],
    [{ ...trigger, timezone: 'Mars/Olympus' }, /^timezone: /],
    [{ ...trigger, catchup: 'some' }, /^catchup: /],
    [withRun({ adapter: 'gemini' }), /^run\.adapter: /],
    [withRun({ prompt: '' }), /^run\.prompt: /],
    [withRun({ cwd: '' }), /^run\.cwd: /],
    [withRun({ cwd: 'notes' }), /^run\.cwd: must be an absolute path or start with ~\/$/],
    [withRun({ cwd: './notes' }), /^run\.cwd: /],
    [withRun({ cwd: '~me/notes' }), /^run\.cwd: /],
    [withRun({ timeout: '7h' }), /^run\.timeout: /],
    [withRun({ timeout: '0s' }), /^run\.timeout: /],
    [withRun({ timeout: '5d' }), /^run\.timeout: /],
    [withRun({ maxAttempts: 0 }), /^run\.maxAttempts: /],
    [withRun({ maxAttempts: 11 }), /^run\.maxAttempts: /],
    [withRun({ secrets: ['lower'] }), /^run\.secrets\.0: may contain only capital letters, digits and _, and may not start with a digit$/],
    [withRun({ secrets: ['1A'] }), /^run\.secrets\.0: /],
    [withRun({ secrets: ['CRONTHING_TOKEN'] }), /^run\.secrets\.0: /],
    [withRun({ access: 'root' }), /^run\.access: /],
    [withRun({ adapter: 'shell', access: 'read-only' }), /^run\.access: /],
    [withRun({ adapter: 'shell', access: 'workspace' }), /^run\.access: /],
  ]
  for (const [input, message] of bad) assert.throws(() => parseSpec(input), { message }, JSON.stringify(input))
})

test('specHash is sha256 over key-sorted JSON', () => {
  const spec = parseSpec(observe)
  const sorted =
    '{"catchup":"skip","enabled":true,"id":"' +
    spec.id +
    '","mode":"observe","name":"Backup","platform":"github-actions","schedule":"0 3 * * *","timezone":"UTC"}'
  assert.equal(specHash(spec), sha(sorted))
  const reordered = Object.fromEntries(Object.entries(spec).reverse()) as typeof spec
  assert.equal(specHash(reordered), specHash(spec))
  assert.notEqual(specHash(parseSpec(withRun({ prompt: 'other' }))), specHash(parseSpec(trigger)))
})
