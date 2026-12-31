import { font } from './ui-font.ts'
import { SKY, skyGradient } from './ui-sky.ts'

export const paper = { light: '#edf3fc', dark: '#0a1330' }

export const base = `
@font-face {
  font-family: "Hanken Grotesk";
  src: url(data:font/woff2;base64,${font}) format("woff2");
  font-weight: 100 900;
  font-display: block;
}
:root {
  color-scheme: light;
  --page: ${paper.light};
  --raised: #fff;
  --text: #101b48;
  --muted: #4a5786;
  --line: #101b4829;
  --hover: #101b4814;
  --red: #b3202f;
  --hand: #b85c00;
  --mono: ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace;
}
@media screen {
  :root[data-theme=dark] {
    color-scheme: dark;
    --page: ${paper.dark};
    --raised: #121d46;
    --text: #eef3ff;
    --muted: #aebbe0;
    --line: #ffffff2e;
    --hover: #ffffff1f;
    --red: #a81e2e;
    --hand: #ffc46b;
  }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { min-height: 100%; margin: 0; }
body {
  background: var(--page);
  color: var(--text);
  font: 15px/1.45 "Hanken Grotesk", sans-serif;
  font-variant-numeric: tabular-nums;
}
h1, h2, h3, h4, p, dl, dd, ol, ul, pre { margin: 0; padding: 0; }
h1, h2, h3, h4 { font-size: inherit; font-weight: 600; }
ol, ul { list-style: none; }
code, pre { font-family: var(--mono); font-size: 13px; }
button, input { color: inherit; font: inherit; }
button { cursor: pointer; }
.thing { flex: none; }
:focus-visible { outline: 3px solid var(--text); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
}
`

export const style = `${base}
:root {
  --accent: #8a4500;
  --failed: #ab1a2b;
  --veil: #101b4859;
  --amber: #ffc46b;
  --on-amber: #1b1330;
  --sky: ${skyGradient(SKY.light)};
  --today: #fff;
  --day-line: #101b4833;
  --now-line: #1b1330;
  --axis: #ffffffd9;
  --ended: #ffffff8c;
  --on-ended: #33406f;
  --ended-edge: #101b481f;
  --due: #fff;
  --on-due: #101b48;
  --due-edge: #101b4852;
}
@media screen {
  :root[data-theme=dark] {
    --accent: #ffc46b;
    --failed: #ff9d8f;
    --veil: #050a1fa6;
    --sky: ${skyGradient(SKY.dark)};
    --today: #1b2a63;
    --day-line: #ffffff38;
    --now-line: #ffc46b;
    --axis: #0a1330c7;
    --ended: #0d1840e0;
    --on-ended: #eef3ff;
    --ended-edge: #ffffff26;
    --due: #fffffff0;
    --on-due: #142052;
    --due-edge: #ffffff26;
  }
}
html, body { height: 100%; }
body {
  display: flex;
  flex-direction: column;
  height: 100dvh;
}
a { color: var(--accent); }
main:focus { outline: none; }
.muted { color: var(--muted); }
.mark { width: 12px; height: 12px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.75; }
.mark .solid { fill: currentColor; stroke: none; }
.state { display: inline-flex; align-items: center; gap: 6px; }
.swatch { flex: none; width: 12px; height: 12px; border-radius: 3px; background: var(--on-light); }

.top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 24px; padding: 10px 24px 4px; }
.top h1 { display: flex; align-items: center; gap: 9px; font-size: 28px; font-weight: 800; line-height: 1; letter-spacing: -0.03em; }
.top .thing { width: 32px; height: 35px; }
.top nav { display: flex; gap: 20px; }
.top nav a { padding: 6px 0; border-bottom: 2px solid transparent; color: var(--text); text-decoration: none; }
.top nav a[aria-current] { border-color: currentColor; font-weight: 700; }
.week { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; padding: 0 24px 2px 14px; }
.bar { display: flex; align-items: center; gap: 2px; }
.bar h2 { margin-left: 10px; font-size: 20px; font-weight: 700; letter-spacing: -0.015em; }
.failures a { color: var(--failed); font-weight: 700; text-decoration-thickness: 2px; text-underline-offset: 4px; }
.bar a, #sign-out { display: block; padding: 6px 10px; border: 0; border-radius: 8px; color: var(--text); text-decoration: none; }
.bar a:hover { background: var(--hover); }
.bar .mark { display: block; width: 18px; height: 18px; stroke-width: 1.4; }
.days { display: flex; gap: 2px; padding: 0 16px 10px; }
.days button { flex: 1; padding: 6px 0; border: 0; border-radius: 8px; }
.days b { display: block; }
.days [aria-current] { color: var(--accent); }
.days [aria-pressed=true] { background: var(--amber); color: var(--on-amber); }
.switch { position: relative; display: flex; min-width: 0; margin: 0 0 0 auto; padding: 2px; border: 1px solid var(--due-edge); border-radius: 8px; }
.switch legend { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; clip-path: inset(50%); }
.switch label, .ready label { position: relative; cursor: pointer; }
.switch input, .ready input { position: absolute; inset: 0; margin: 0; opacity: 0; cursor: pointer; }
.switch span { display: block; padding: 4px 12px; border-radius: 6px; text-align: center; }
.switch label:hover span { background: var(--hover); }
.switch input:checked + span { background: var(--text); color: var(--page); font-weight: 600; }
.switch input:focus-visible + span { outline: 3px solid var(--accent); outline-offset: 2px; }

.overview { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 2px 24px; padding: 0 24px 6px; }
#jobs-title { margin-top: 6px; }
.key { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0 6px; margin: 0 -7px 0 auto; color: var(--muted); font-size: 14px; }
.key button { padding: 3px 7px 3px 5px; border: 0; border-radius: 6px; white-space: nowrap; }
.key button:hover { color: var(--text); }
.key .square { padding: 8px 5px 8px 7px; }
.key .square .swatch { display: block; }
.key [aria-pressed=true] { background: var(--text); color: var(--page); font-weight: 600; }
.key [aria-pressed=true]:hover { background: var(--text); color: var(--page); }
.key .more { text-decoration: underline; text-underline-offset: 3px; }
.app { display: inline-flex; align-items: center; }
.app > span { padding: 3px 5px; }

.palette { position: fixed; inset: auto; width: 264px; margin: 0; padding: 16px; border: 1px solid var(--line); border-radius: 12px; background: var(--raised); box-shadow: 0 12px 32px #050a1f59; color: var(--text); }
.palette fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
.palette legend { margin-bottom: 10px; padding: 0; font-weight: 700; overflow-wrap: anywhere; }
.palette p { margin-top: 8px; font-size: 13px; }
.palette #original { margin-top: 10px; padding: 2px 0; border: 0; border-radius: 4px; text-decoration: underline; text-underline-offset: 3px; }
.ready { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; }
.ready label { display: grid; place-items: center; height: 38px; border-radius: 8px; }
.ready label:hover { background: var(--hover); }
.ready .swatch { width: 24px; height: 24px; border-radius: 6px; }
.ready label:has(:checked) { box-shadow: inset 0 0 0 2px var(--text); }
.ready label:has(:focus-visible) { outline: 3px solid var(--accent); outline-offset: 1px; }
.any { display: flex; align-items: center; gap: 10px; margin: 12px 0; cursor: pointer; }
.any input { width: 44px; height: 30px; padding: 2px; border: 1px solid var(--line); border-radius: 6px; background: none; cursor: pointer; }
.samples { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.refused:empty { display: none; }
.refused { padding: 8px 10px; border-radius: 8px; background: var(--red); color: #fff; }
.notice:not(:empty) { padding: 9px 24px; background: var(--red); color: #fff; font-weight: 600; }

.stage { display: flex; flex: 1; min-height: 0; }
main { display: flex; flex: 1; flex-direction: column; min-width: 0; }
.calendar, .list { flex: 1; min-height: 0; overflow-y: auto; overflow-anchor: none; }
.start { flex: 1; min-height: 0; padding: 7vh 24px 40px; overflow-y: auto; }
.start.day { background: var(--sky); }
.card { max-width: 560px; margin: 0 auto; padding: 30px 32px 32px; border-radius: 14px; background: var(--raised); }
.card h2, .list h2, #jobs-title { font-size: 28px; font-weight: 700; line-height: 1.1; letter-spacing: -0.025em; }
.card > p, .pairing > p { margin-top: 10px; }
.pairing { max-width: 720px; padding-bottom: 36px; }
.steps { display: grid; gap: 20px; margin-top: 22px; counter-reset: step; }
.steps li { display: grid; grid-template-columns: 28px minmax(0, 1fr); gap: 4px 8px; counter-increment: step; }
.steps li::before { content: counter(step); grid-row: 1 / 3; font-weight: 800; }
.command { position: relative; margin-top: 4px; border-radius: 8px; background: var(--page); }
.list .command { background: var(--raised); }
.command pre { padding: 11px 90px 11px 14px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
.command button { position: absolute; top: 6px; right: 6px; padding: 4px 10px; border: 0; border-radius: 6px; font-size: 13px; font-weight: 600; }

.week-top, .hours, .rows { display: grid; grid-template-columns: 64px repeat(7, minmax(0, 1fr)); padding-right: 16px; }
.week-top { position: sticky; top: 0; z-index: 3; background: var(--page); }
.day-head { overflow: hidden; padding: 4px 8px 8px; color: var(--muted); text-overflow: ellipsis; white-space: nowrap; }
.day-head b { color: var(--text); font-size: 28px; font-weight: 700; line-height: 1; letter-spacing: -0.03em; }
.day-head[aria-current], .day-head[aria-current] b { color: var(--accent); }
.all-day { display: flex; flex-direction: column; gap: 2px; max-height: 124px; padding: 0 3px 6px; overflow-y: auto; }
.hours { position: relative; box-sizing: content-box; padding-top: 4px; padding-bottom: 12px; background: var(--sky); }
.axis, .column { position: relative; }
.column { border-left: 1px solid var(--day-line); }
.axis span { position: absolute; right: 8px; z-index: 1; padding: 0 5px; border-radius: 4px; background: var(--axis); font-size: 13px; font-weight: 600; line-height: 19px; transform: translateY(-50%); }
.axis [data-hour="0"] { transform: none; }
.axis .now-time { background: var(--amber); color: var(--on-amber); }
.now { position: absolute; right: 0; left: 0; z-index: 2; height: 3px; margin-top: -1px; background: var(--now-line); box-shadow: 0 0 0 1px #1b1330; pointer-events: none; }

.event, .folded, .sample { --stripe: var(--on-light); position: relative; overflow: hidden; color: var(--text); text-decoration: none; }
.event::before, .folded::before, .sample::before { content: ""; position: absolute; inset: 0 auto 0 0; width: 6px; background: var(--stripe); }
.event:hover .name, .times .event:hover { text-decoration: underline; }
.event:focus-visible { z-index: 2; }
.event[aria-current] { z-index: 2; outline: 3px solid var(--text); outline-offset: 1px; }
.event time { font-weight: 600; }
.event .name { min-width: 0; }
.event.failed { background: var(--red); color: #fff; }
.event.running { background: var(--amber); color: var(--on-amber); font-weight: 600; }
.event.failed::before, .event.running::before { display: none; }
.event, .folded { transition: opacity 0.16s cubic-bezier(0.22, 1, 0.36, 1); }
.dim { opacity: 0.2; }
.dim:hover, .dim:focus-visible, .dim:focus-within, .times .dim { opacity: 1; }
.counts { display: flex; flex-wrap: wrap; gap: 0 8px; white-space: normal; }
.count { display: inline-flex; align-items: center; gap: 3px; }

.grid .event, .sample {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 25px;
  padding: 0 7px 0 12px;
  border-radius: 6px;
  box-shadow: 0 0 0 1px var(--ended-edge);
  font-size: 13px;
  white-space: nowrap;
}
.grid .event:not(.failed, .running), .sample { background: var(--ended); color: var(--on-ended); }
.grid .event.due, .sample.due { background: var(--due); box-shadow: 0 0 0 1px var(--due-edge); color: var(--on-due); }
.grid .name { flex: 1; overflow: hidden; text-overflow: ellipsis; }
.column .event { position: absolute; right: 3px; left: 3px; }
.grid .all-day .event { flex: none; flex-wrap: wrap; gap: 0 6px; height: auto; padding-block: 3px; }
.all-day .name { flex-basis: 100%; }

.timetable .week-top, .rows { grid-template-columns: 88px repeat(7, minmax(0, 1fr)); padding: 0 24px; }
.rows { padding-bottom: 24px; }
.timetable .day-head[aria-current] { border-radius: 8px 8px 0 0; background: var(--today); }
.hour { padding: 7px 10px; font-size: 28px; font-weight: 800; line-height: 1; letter-spacing: -0.04em; }
.hour.all { color: var(--muted); font-size: 15px; font-weight: 600; letter-spacing: 0; }
.hour.current { background: var(--amber); color: var(--on-amber); }
.cell { min-width: 0; padding: 5px 6px; border-bottom: 1px solid var(--line); }
.cell.today { background: var(--today); }
.cell .event { display: flex; align-items: baseline; gap: 7px; padding: 2px 5px 2px 12px; border-radius: 3px; line-height: 1.35; }
.cell .event time { font-weight: 800; }
.cell .name { display: -webkit-box; flex: 1; overflow: hidden; hyphens: auto; overflow-wrap: anywhere; -webkit-box-orient: vertical; -webkit-line-clamp: 4; }
.cell .busy { flex-wrap: wrap; gap: 0 7px; }
.cell .busy .name { flex-basis: 100%; }
.cell .event:is(.ok, .skipped, .unrecorded) { color: var(--muted); }

.ledger { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); align-items: stretch; border-top: 1px solid var(--due-edge); }
.ledger section { min-width: 0; padding: 0 24px 32px; }
.ledger section + section { border-left: 1px solid var(--due-edge); background: var(--raised); }
.ledger h2 { padding: 16px 0 4px; font-size: 28px; font-weight: 700; letter-spacing: -0.025em; }
.ledger h3 { padding: 14px 0 6px; border-bottom: 1px solid var(--muted); font-weight: 700; }
.ledger section > .event, .folded { display: grid; grid-template-columns: 70px minmax(100px, 0.8fr) minmax(0, 1.3fr) 76px; align-items: baseline; gap: 12px; padding: 7px 8px 7px 14px; border-bottom: 1px solid var(--line); }
.ledger .counts, .times { grid-column: 3 / -1; }
.ledger .event time { font-weight: 400; }
.ledger .name { font-weight: 600; overflow-wrap: anywhere; }
.note { overflow: hidden; color: var(--muted); text-overflow: ellipsis; white-space: nowrap; }
.note .mark { margin-right: 6px; vertical-align: -1px; }
.event:is(.failed, .running) .note { color: inherit; }
.took { text-align: right; }
.times { display: flex; flex-wrap: wrap; gap: 2px 4px; margin-left: -5px; }
.times .event { display: inline-flex; align-items: center; gap: 3px; padding: 0 5px; border-radius: 4px; }
.times .event::before { display: none; }
@media screen {
  :root[data-theme=dark] {
    .swatch { background: var(--on-dark); }
    .event, .folded, .sample { --stripe: var(--on-dark); }
    .grid .event.due, .sample.due { --stripe: var(--on-light); }
  }
}
@media print {
  .top nav, .top .switch, #sign-out, .bar a, #layout, .key { display: none; }
}

.list { padding: 8px 24px 32px; }
table { width: 100%; max-width: 1100px; border-collapse: collapse; }
th, td { padding: 10px 16px 10px 0; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; overflow-wrap: anywhere; }
th { color: var(--muted); font-weight: 400; }
th:nth-child(2) { width: 220px; }
td:nth-child(n + 4), th:nth-child(n + 4) { white-space: nowrap; }
tbody tr { position: relative; }
tbody tr:hover { background: var(--hover); }
td a { color: var(--text); font-weight: 700; text-decoration-thickness: 1px; text-underline-offset: 4px; }
td a::after { content: ""; position: absolute; inset: 0; }
td a:focus-visible { outline: none; }
td a:focus-visible::after { outline: 3px solid var(--text); outline-offset: -3px; }
.platform { display: inline-flex; align-items: center; gap: 6px; overflow-wrap: anywhere; }
td .platform { min-width: 96px; }
.runner { max-width: 1100px; padding: 18px 0; border-bottom: 1px solid var(--line); }
.runner h3 { font-weight: 700; overflow-wrap: anywhere; }
.runner h3 span { margin-left: 8px; font-weight: 400; }
.runner dl { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px 24px; margin-top: 6px; }
.zone { margin-top: 12px; }
.runner.revoked h3 { color: var(--muted); }
dt { color: var(--muted); }
dd { overflow-wrap: anywhere; }

button { padding: 4px 10px; border: 1px solid var(--line); border-radius: 4px; background: none; }
button:hover { background: var(--hover); }
.drawer { position: static; display: none; flex: none; flex-direction: column; width: 440px; height: auto; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; border-left: 1px solid var(--line); background: var(--raised); color: var(--text); }
.drawer[open] { display: flex; }
.drawer:modal { position: fixed; inset: 0 0 0 auto; width: min(480px, 100vw); height: 100dvh; animation: slide-in 0.2s cubic-bezier(0.22, 1, 0.36, 1); }
.drawer::backdrop { background: var(--veil); }
@keyframes slide-in { from { transform: translateX(32px); opacity: 0; } }
.drawer > header { display: flex; align-items: flex-start; gap: 16px; padding: 18px 16px 16px 24px; background: var(--page); }
.drawer > header > div { flex: 1; min-width: 0; }
.drawer h2 { max-height: 6.25em; overflow-y: auto; font-size: 28px; font-weight: 700; line-height: 1.25; letter-spacing: -0.025em; overflow-wrap: anywhere; }
.drawer h2:focus, .drawer h3:focus { outline: none; }
#job-facts { display: flex; flex-wrap: wrap; gap: 0 14px; margin-top: 4px; }
#job-facts .swatch { background: var(--on-light); box-shadow: 0 0 0 1.5px #fff; }
#close { flex: none; padding: 9px; border: 0; border-radius: 8px; }
#close:hover { background: #80808040; }
#close:focus-visible { outline-color: currentColor; }
.drawer svg:not(.mark) { display: block; width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2; }
.warning { margin: 16px 24px 0; padding: 10px 12px; border-radius: 8px; background: var(--amber); color: var(--on-amber); overflow-wrap: anywhere; }
.warning:empty { display: none; }
.body { flex: 1; min-height: 0; padding-bottom: 28px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.body section, .body details { margin: 0 24px; padding: 18px 0; border-top: 1px solid var(--line); }
#occurrence, #occurrence[hidden] ~ #history { border-top: 0; }
.body h3 { font-weight: 700; }
#when { font-weight: 400; }
.body h4 { margin: 14px 0 6px; color: var(--muted); font-weight: 400; }
.result { display: flex; align-items: center; gap: 10px; margin: 2px 0 6px; font-size: 28px; font-weight: 800; line-height: 1.2; letter-spacing: -0.025em; }
.result .mark { width: 22px; height: 22px; }
.result.failed { color: var(--failed); }
.said::first-letter { text-transform: uppercase; }
.said + .text { margin-top: 6px; }
.text { white-space: pre-wrap; overflow-wrap: anywhere; }
.facts { display: grid; grid-template-columns: 120px minmax(0, 1fr); gap: 6px 12px; }
.log-head { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 8px; }
.log-head a { color: inherit; text-underline-offset: 3px; }
.body pre { max-height: 260px; min-height: 44px; padding: 12px 14px; overflow: auto; border-radius: 8px; background: var(--page); line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
#log { overflow-anchor: none; }
.attempts { margin-top: 8px; }
.attempts li { display: grid; grid-template-columns: minmax(0, 1fr) 84px 68px 60px; gap: 0 10px; padding: 7px 0; border-bottom: 1px solid var(--line); }
.attempts li:last-child { padding-bottom: 0; border: 0; }
.attempts li > :nth-child(3), .attempts li > :nth-child(4) { text-align: right; }
.attempts p { grid-column: 1 / -1; }
.filters { display: flex; flex-wrap: wrap; gap: 4px; margin: 8px 0 0 -10px; }
.filters a { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 6px; color: var(--muted); text-decoration: none; }
.filters a:hover, .runs a:hover, .body summary:hover { background: var(--hover); }
.filters a[aria-current] { background: var(--text); color: var(--page); font-weight: 600; }
.runs { margin: 6px -10px 0; }
.runs a { display: grid; grid-template-columns: minmax(0, 1fr) 84px 76px; gap: 10px; padding: 6px 10px; border-radius: 6px; color: var(--text); text-decoration: none; }
.runs a:focus-visible { outline-offset: -3px; }
.runs a[aria-current] { background: var(--page); box-shadow: inset 0 0 0 1px var(--line); font-weight: 700; }
.runs span:last-child { text-align: right; }
.all-runs { margin: 6px 0 0 -10px; padding: 6px 10px; border: 0; border-radius: 6px; text-decoration: underline; text-underline-offset: 3px; }
.body summary { display: grid; grid-template-columns: 80px minmax(0, 1fr) 16px; align-items: center; gap: 12px; margin: -18px -10px; padding: 16px 10px; border-radius: 8px; font-weight: 700; list-style: none; cursor: pointer; }
.body summary::-webkit-details-marker { display: none; }
.body summary span { overflow: hidden; color: var(--muted); font-weight: 400; text-overflow: ellipsis; white-space: nowrap; }
.body summary svg { transition: transform 0.16s cubic-bezier(0.22, 1, 0.36, 1); }
.body details[open] > summary { margin-bottom: 4px; }
.body details[open] > summary span { visibility: hidden; }
.body details[open] > summary svg { transform: rotate(90deg); }

@media (min-width: 761px) and (max-width: 1120px) {
  .timetable .week-top, .rows { grid-template-columns: 72px repeat(7, minmax(0, 1fr)); padding: 0 12px; }
  .hour { padding-inline: 6px; font-size: 22px; }
  .cell { padding-inline: 2px; }
  .cell .event { flex-wrap: wrap; gap: 0 6px; padding: 2px 2px 2px 10px; font-size: 13px; }
  .cell .name { flex-basis: 100%; order: 1; }
}
@media (max-width: 900px) {
  .ledger { grid-template-columns: minmax(0, 1fr); }
  .ledger section + section { border-top: 1px solid var(--due-edge); border-left: 0; }
}
@media (max-width: 760px) {
  .top { gap: 6px 8px; padding: 10px 16px 4px; }
  .top h1 { flex: 1; }
  .top .thing { width: 28px; height: 30px; }
  .top nav { gap: 14px; order: 1; }
  #sign-out { margin-left: auto; }
  .week { padding: 0 16px 6px 6px; }
  .bar h2 { font-size: 17px; }
  .failures { margin-left: auto; }
  .switch { flex: 0 0 calc(100% - 10px); margin-left: 10px; }
  .switch label { flex: 1; }
  .top .switch { flex: none; order: 1; margin-left: auto; }
  .top .switch span { padding: 7px 6px; font-size: 14px; }
  .bar a { padding: 9px 10px; }
  .overview { padding: 0 16px 8px; }
  .notice:not(:empty) { padding-inline: 16px; }
  .start { padding: 20px 16px 32px; }
  .card { padding: 22px 18px 24px; }
  .steps li { grid-template-columns: 20px minmax(0, 1fr); }
  .list { padding-inline: 16px; }
  .key { justify-content: flex-start; margin: 0 -7px; }
  .key button { padding-block: 9px; }
  .key .square { padding-block: 13px; }
  .week-top, .hours { grid-template-columns: 60px minmax(0, 1fr); }
  .timetable .week-top, .rows { grid-template-columns: 88px minmax(0, 1fr); padding-inline: 16px; }
  .cell .event { padding-block: 6px; }
  .cell.today { background: none; }
  .ledger section { padding: 0 16px 24px; }
  .ledger section > .event, .folded { grid-template-columns: 70px minmax(0, 1fr) auto; }
  .ledger .note, .ledger .counts, .times { grid-column: 2 / -1; }
  .took { grid-row: 1; grid-column: 3; }
  .day-head, .week-top > span:first-child { display: none; }
  .grid .event { height: 32px; font-size: 15px; }
  .drawer:modal { width: 100vw; border-left: 0; }
  .drawer > header { padding-left: 16px; }
  .warning { margin: 16px 16px 0; }
  .body section, .body details { margin: 0 16px; }
  .runs a { padding: 10px; }
  .filters a { padding: 8px 12px; }
  .runner dd a, #raw-log { display: inline-block; padding: 4px 0; }
  .optional { display: none; }
  .runner dl { grid-template-columns: 104px minmax(0, 1fr); gap: 3px 12px; }
  .runner dl > div { display: contents; }
}
`
