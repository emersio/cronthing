import { createHash } from 'node:crypto'
import { READY, shadesOf } from './colours.ts'
import { icons, mark } from './ui-icons.ts'
import { layouts } from './ui-layouts.ts'
import { panel } from './ui-panel.ts'
import { app, calendar } from './ui-script.ts'
import { SKY } from './ui-sky.ts'
import { paper, style } from './ui-style.ts'

const ready = Object.fromEntries(Object.entries(READY).map(([name, hex]) => [name, shadesOf(hex)]))
const values = `const SKY = ${JSON.stringify(SKY)}\nconst READY = ${JSON.stringify(ready)}`
const script = `${values}\n${calendar}\n${layouts}\n${panel}\n${app}`
const source = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`

export const htmlHeaders = (scripts: string[], style: string) => ({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': [
    "default-src 'none'",
    `script-src ${scripts.map(source).join(' ')}`,
    `style-src ${source(style)}`,
    "connect-src 'self'",
    "img-src 'self'",
    'font-src data:',
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
})

export const pageHeaders = htmlHeaders([script], style)

const manifest = {
  id: '/',
  name: 'cronthing',
  short_name: 'cronthing',
  start_url: '/',
  display: 'standalone',
  theme_color: paper.light,
  background_color: paper.light,
  icons: [192, 512].map((size) => ({
    src: `/icon-${size}.png`,
    sizes: `${size}x${size}`,
    type: 'image/png',
    purpose: 'any maskable',
  })),
}

export const assets = new Map<string, { type: string; body: string | Buffer }>([
  ['/manifest.webmanifest', { type: 'application/manifest+json', body: JSON.stringify(manifest) }],
  ...Object.entries(icons).map(
    ([size, png]) => [`/icon-${size}.png`, { type: 'image/png', body: Buffer.from(png, 'base64') }] as const,
  ),
])

const chevron = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3l5 5-5 5"/></svg>'

export const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>cronthing</title>
<meta name="theme-color" media="(prefers-color-scheme: light)" content="${paper.light}">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${paper.dark}">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" sizes="32x32" href="/icon-32.png">
<style>${style}</style>
</head>
<body>
<header class="top">
  <h1>${mark}cronthing</h1>
  <nav id="views" aria-label="Views"></nav>
  <button id="sign-out" type="button">Sign out</button>
</header>
<div class="stage">
  <main id="main" tabindex="-1">
    <div id="week" class="week" hidden>
      <div id="bar" class="bar"></div>
      <p id="failed" class="failures"></p>
      <fieldset id="layout" class="switch"><legend>Calendar layout</legend></fieldset>
    </div>
    <div id="overview" class="overview" hidden>
      <h2 id="jobs-title">Jobs</h2>
      <div id="key" class="key" role="group" aria-label="Apps"></div>
    </div>
    <div id="days" class="days" role="group" aria-label="Day" hidden></div>
    <p id="notice" class="notice" role="status"></p>
    <div id="start" class="start" hidden></div>
    <div id="calendar" class="calendar" hidden></div>
    <div id="jobs" class="list" hidden></div>
    <div id="runners" class="list" hidden></div>
  </main>
  <dialog id="drawer" class="drawer" aria-labelledby="job-name">
    <header id="drawer-header">
      <div>
        <h2 id="job-name" tabindex="-1"></h2>
        <p id="job-facts"></p>
      </div>
      <button id="close" type="button" aria-label="Close"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13"/></svg></button>
    </header>
    <p id="drawer-notice" class="notice" role="status"></p>
    <div id="drawer-body" class="body">
      <p id="job-warning" class="warning"></p>
      <section id="occurrence">
        <h3 id="when" tabindex="-1"></h3>
        <div id="outcome"></div>
      </section>
      <section id="log-part">
        <div class="log-head"><h3>Log</h3><a id="raw-log" target="_blank" rel="noopener">Open in a new tab</a></div>
        <pre id="log" tabindex="0" role="region" aria-label="Log"></pre>
      </section>
      <section id="attempts-part">
        <h3>Attempts</h3>
        <ol id="attempts" class="attempts"></ol>
      </section>
      <details id="run-details">
        <summary>Details <span id="run-hint"></span>${chevron}</summary>
        <div id="run-facts"></div>
      </details>
      <section id="history">
        <div id="runs-head"></div>
        <div id="runs"></div>
      </section>
      <details id="schedule-details">
        <summary>Schedule <span id="schedule-hint"></span>${chevron}</summary>
        <div id="schedule-facts"></div>
      </details>
      <details id="job-details">
        <summary>Job <span id="job-hint"></span>${chevron}</summary>
        <div id="job-definition"></div>
      </details>
    </div>
  </dialog>
</div>
<div id="palette" class="palette" popover role="dialog" aria-labelledby="palette-title">
  <fieldset>
    <legend id="palette-title"></legend>
    <div id="ready" class="ready"></div>
  </fieldset>
  <label class="any"><input id="any-colour" type="color"> Any other colour</label>
  <div id="samples" class="samples"><span class="sample">Finished</span><span class="sample due">Upcoming</span></div>
  <p class="muted">Its lightness is adjusted so it stays visible.</p>
  <p id="palette-notice" class="refused" role="alert"></p>
  <button id="original" type="button">Use its original colour</button>
</div>
<script>${script}</script>
</body>
</html>
`
