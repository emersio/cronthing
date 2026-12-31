import type { LinkKind, LoginKind } from './store.ts'
import { htmlHeaders } from './ui.ts'
import { mark } from './ui-icons.ts'
import { base, paper } from './ui-style.ts'

const style = `${base}
:root {
  --field: #ffffffd9;
  --edge: #101b488c;
  --main: #101b48;
  --on-main: #fff;
  --code: #ffffffa6;
  --help: #2c3868;
  --fade: #a9d4f3 0, #c6e2f7 38%, #e6f1fa calc(100% - 220px), #fbe9da calc(100% - 120px), #fbcfa6 calc(100% - 38px), #f9bd86 100%;
}
@media (prefers-color-scheme: dark) {
  :root {
    --field: #0a1330b3;
    --edge: #ffffff8c;
    --main: #ffc46b;
    --on-main: #1b1330;
    --code: #0a133066;
    --help: #e6ecff;
    --fade: #0a1330 0, #13225c 45%, #2c4193 calc(100% - 170px), #7d80bd calc(100% - 100px), #f3b48f calc(100% - 38px), #ffd9a8 100%;
  }
}
main {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  justify-items: center;
  min-height: 100dvh;
  padding: 9vh 16px 180px;
  background: linear-gradient(var(--fade));
}
main.large { align-content: center; padding-block: 24px 164px; }
.wordmark { display: flex; align-items: baseline; gap: 0.15em; margin-bottom: 6vh; font-size: clamp(2.6rem, 5vw, 4.2rem); font-weight: 800; line-height: 0.9; letter-spacing: -0.065em; }
.large .wordmark { flex-direction: column; align-items: center; gap: 0.06em; margin-bottom: 4vh; font-size: clamp(3.8rem, min(13vw, 15vh), 12rem); }
.thing { width: 0.83em; height: 0.9em; }
.large .thing { width: auto; height: max(64px, 0.85em); margin-left: 0.065em; }
.sheet, section, form { display: grid; gap: 16px; width: 100%; }
.sheet { max-width: 400px; }
.large .sheet { max-width: 340px; }
.large .sheet, .large section, form { gap: 14px; }
h1 { font-size: 28px; font-weight: 700; line-height: 1.1; letter-spacing: -0.02em; text-wrap: balance; overflow-wrap: anywhere; }
h1:focus { outline: none; }
label { display: grid; gap: 4px; }
input { width: 100%; padding: 11px 12px; border: 1px solid var(--edge); border-radius: 8px; background: var(--field); }
button, .action { padding: 12px 16px; border: 0; border-radius: 8px; background: var(--main); color: var(--on-main); font-weight: 700; text-align: center; text-decoration: none; }
button:hover, .action:hover { filter: brightness(1.1); }
button:disabled { cursor: default; opacity: 0.6; }
#deny { padding: 11px 16px; border: 1px solid var(--edge); background: var(--field); color: inherit; }
.quiet { justify-self: start; padding: 4px 0; border-radius: 4px; background: none; color: inherit; font-weight: 400; text-decoration: underline; text-underline-offset: 3px; }
.notice, .care { padding: 10px 12px; border-radius: 8px; }
.notice { background: var(--red); color: #fff; }
.notice:empty { display: none; }
.notice::first-letter { text-transform: uppercase; }
.care { background: #ffc46b; color: #1b1330; }
.help { color: var(--help); font-size: 14px; }
code { padding: 1px 5px; border-radius: 4px; background: var(--code); }
.help code { padding: 0; background: none; }
b { overflow-wrap: anywhere; }
ul { margin-top: 8px; border-top: 1px solid var(--edge); }
li { display: flex; align-items: baseline; gap: 10px; padding: 8px 0; border-bottom: 1px solid var(--edge); }
li svg { flex: none; width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 2; }
.choice { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
`

const shared = String.raw`
const at = (id) => document.getElementById(id)

function show(id) {
  for (const part of document.querySelectorAll('section')) part.hidden = part.id !== id
}

async function call(path, body) {
  const response = await fetch(path, body && {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok) throw new Error(result?.error ?? result?.message ?? 'the hub answered ' + response.status)
  return result
}

async function attempt(run) {
  const buttons = document.querySelectorAll('button')
  at('notice').textContent = ''
  for (const button of buttons) button.disabled = true
  try {
    await run()
  } catch (error) {
    at('notice').textContent = error.message
  }
  for (const button of buttons) button.disabled = false
}

function on(id, event, run) {
  at(id).addEventListener(event, (happened) => {
    happened.preventDefault()
    attempt(run)
  })
}

function passkeys() {
  const { PublicKeyCredential: credential } = window
  if (!credential?.parseCreationOptionsFromJSON) throw new Error('this browser cannot use passkeys here')
  return credential
}
`

const loginScript = `${shared}
const asked = new URLSearchParams(location.search)
const oauth_query = asked.has('sig') ? location.search.slice(1) : undefined
const mustSignIn = asked.has('max_age') || (asked.get('prompt') ?? '').split(' ').includes('login')

function askAgain() {
  for (const name of [...asked.keys()]) if (name === 'sig' || name === 'exp' || name.startsWith('ba_')) asked.delete(name)
  location.replace('/api/auth/oauth2/authorize?' + asked)
}

const enter = (result) => (oauth_query ? location.assign(result.url) : location.replace('/' + location.hash))

on('password', 'submit', async () => {
  const login = { username: at('username').value, password: at('secret').value, oauth_query }
  const result = await call('/api/auth/sign-in/username', login)
  at('password').reset()
  await enter(result)
})
on('passkey', 'click', async () => {
  const credentials = passkeys()
  const options = await call('/api/auth/passkey/generate-authenticate-options')
  const publicKey = credentials.parseRequestOptionsFromJSON(options)
  const credential = await navigator.credentials.get({ publicKey })
  await enter(await call('/api/auth/passkey/verify-authentication', { response: credential.toJSON(), oauth_query }))
})

async function goOn() {
  if (mustSignIn || !(await call('/api/auth/get-session'))) return show('sign-in')
  if (oauth_query) askAgain()
  else enter()
}
addEventListener('focus', () => goOn().catch(() => {}))
attempt(goOn)
`

const setupToken = `const token = new URLSearchParams(location.search).get('token')`

const finish = `function finish(kind) {
  show('done')
  const heading = document.querySelector('h1')
  heading.textContent = "The owner's " + kind + ' is set'
  heading.tabIndex = -1
  heading.focus()
}`

const setupScripts: Record<LinkKind, string> = {
  link: `${shared}
${setupToken}
on('enter', 'click', async () => {
  await call('/api/auth/owner/link', { token })
  location.replace('/')
})
`,
  password: `${shared}
${setupToken}
${finish}
on('password', 'submit', async () => {
  await call('/owner/setup', { token, username: at('username').value, password: at('secret').value })
  finish('password')
})
`,
  passkey: `${shared}
${setupToken}
${finish}
on('passkey', 'click', async () => {
  const credentials = passkeys()
  await call('/api/auth/sign-out', {})
  const options = await call('/api/auth/passkey/generate-register-options?context=' + encodeURIComponent(token))
  const publicKey = credentials.parseCreationOptionsFromJSON({ ...options, excludeCredentials: [] })
  const credential = await navigator.credentials.create({ publicKey })
  await call('/api/auth/passkey/verify-registration', { response: credential.toJSON() })
  finish('passkey')
})
`,
}

const consentScript = `${shared}
for (const accept of [true, false]) {
  on(accept ? 'approve' : 'deny', 'click', async () => {
    const { url } = await call('/api/auth/oauth2/consent', { accept, oauth_query: location.search.slice(1) })
    location.assign(url)
  })
}
`

export const ownerPageHeaders = htmlHeaders([loginScript, consentScript, ...Object.values(setupScripts)], style)

interface OwnerPage {
  title: string
  heading?: string
  body: string
  script?: string
  large?: boolean
}

const ownerPage = ({ title, heading = title, body, script, large }: OwnerPage) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="theme-color" media="(prefers-color-scheme: light)" content="${paper.light}">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${paper.dark}">
<link rel="icon" type="image/png" sizes="32x32" href="/icon-32.png">
<style>${style}</style>
</head>
<body>
<main${large ? ' class="large"' : ''}>
<p class="wordmark" aria-hidden="true">${mark}cronthing</p>
<div class="sheet">
<h1>${heading}</h1>
${body}
</div>
</main>
${script ? `<script>${script}</script>\n` : ''}</body>
</html>
`

const notice = '<p id="notice" class="notice" role="alert"></p>'

export const loginPage = ownerPage({
  title: 'Sign in to cronthing',
  heading: 'Sign in',
  large: true,
  body: `${notice}
<section id="sign-in" hidden>
  <form id="password">
    <label>Username <input id="username" autocomplete="username" autocapitalize="none" required></label>
    <label>Password <input id="secret" type="password" autocomplete="current-password" required></label>
    <button>Sign in</button>
  </form>
  <button id="passkey" class="quiet" type="button">Use a passkey instead</button>
  <p class="help">No password? Run <code>cronthing owner link</code> on the hub's computer and open the link it prints.</p>
</section>`,
  script: loginScript,
})

const setupBodies: Record<LoginKind, string> = {
  password: `<form id="password">
    <label>Username <input id="username" value="admin" autocomplete="username" autocapitalize="none" required></label>
    <label>Password, at least 8 characters <input id="secret" type="password" autocomplete="new-password" minlength="8" maxlength="128" required></label>
    <button>Set password</button>
  </form>`,
  passkey: '<button id="passkey" type="button">Create a passkey</button>',
}

const linkPage = ownerPage({
  title: 'Sign in to cronthing',
  heading: 'Sign in',
  large: true,
  body: `${notice}
<section id="link">
  <p>This link signs this browser in without a password.</p>
  <button id="enter" type="button">Sign in</button>
</section>`,
  script: setupScripts.link,
})

const loginSetupPage = (kind: LoginKind) =>
  ownerPage({
    title: `${kind === 'password' ? 'Set' : 'Create'} the owner's ${kind}`,
    body: `${notice}
<section id="setup">
  <p>This replaces the current owner login and signs out every browser.</p>
  ${setupBodies[kind]}
</section>
<section id="done" hidden>
  <p>Every browser has been signed out. Sign in with the new ${kind} to see the calendar.</p>
  <a class="action" href="/login">Sign in</a>
</section>`,
    script: setupScripts[kind],
  })

export const setupPage = (kind: LinkKind) => (kind === 'link' ? linkPage : loginSetupPage(kind))

export const closedPage = ownerPage({
  title: 'This hub shows no calendar',
  body: '<p>It listens on an address where nobody can sign in. Start <code>cronthing serve</code> with <code>--public-url</code> or without <code>--host</code>.</p>',
})

export const spentPage = ownerPage({
  title: 'This link does not work',
  body: '<p>It has expired or been used. Run <code>cronthing owner setup</code> or <code>cronthing owner link</code> again.</p>',
})

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (letter) => `&#${letter.charCodeAt(0)};`)

const ABILITIES = [
  'See every job, its schedule and how its runs ended, with the summaries of jobs you added',
  'Add read-only jobs for Claude Code and Codex, in any folder',
  'Start any job cronthing runs, yours included',
  'Report runs of jobs that other platforms run, under its name',
]

const tick = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2 7l3 3l5.5-7.5"/></svg>'

const namedBy = (document: string | null) =>
  document ? `The name comes from a document at <b>${escapeHtml(new URL(document).host)}</b>.` : 'The app gave this name itself.'

export const consentPage = ({ app, document, returnHost }: { app: string; document: string | null; returnHost: string }) =>
  ownerPage({
    title: 'Approve an app',
    heading: `Let ${escapeHtml(app)} use this hub?`,
    body: `${notice}
<section id="request">
  <p class="care">${namedBy(document)} Nobody has checked it.</p>
  <div>
    <p>It will be able to:</p>
    <ul>${ABILITIES.map((ability) => `<li>${tick}${ability}</li>`).join('')}</ul>
  </div>
  <p>It cannot read logs, the prompts of jobs you added, or what the jobs it adds find.</p>
  <p>Approving returns you to <b>${escapeHtml(returnHost)}</b>.</p>
  <div class="choice">
    <button id="approve" type="button">Approve</button>
    <button id="deny" type="button">Deny</button>
  </div>
  <p class="help">You can end its access later with <code>cronthing agent revoke</code>.</p>
</section>`,
    script: consentScript,
  })

export const staleRequestPage = ownerPage({
  title: 'This request does not work',
  body: '<p>It has expired, was changed on the way or belongs to another sign-in. Start again from the app.</p>',
})
