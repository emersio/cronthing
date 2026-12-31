import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { imageSize, renderContent, renderGuide } from '../scripts/build-guide.ts'

const file = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const render = (markdown: string, slots: Record<string, string> = {}) => renderContent(markdown, slots, () => [40, 30])

test('the guide page is the one built from the reference', () => {
  assert.equal(file('website/guide.html'), renderGuide(), 'website/guide.html is stale, run npm run build:guide')
})

test('the landing page and the README link to sections the guide has', () => {
  const guide = renderGuide()
  const fromPage = [...file('website/index.html').matchAll(/href="guide\.html#([^"]+)"/g)]
  const fromReadme = [...file('README.md').matchAll(/\(docs\/reference\.md#([^)]+)\)/g)]
  assert.ok(fromPage.length > 0 && fromReadme.length > 0)
  for (const [, id] of [...fromPage, ...fromReadme]) assert.ok(guide.includes(`<section id="${id}"`), id)
})

test('the README installs with the command the reference gives', () => {
  const command = /^curl .+install\.sh \| sh$/m.exec(file('docs/reference.md'))![0]
  assert.ok(file('README.md').includes(command))
})

test('a section takes its group from the heading above it and its address from its title', () => {
  const html = render('# Title\n\nIntro.\n\n## Start\n\n### Run your first job\n\nText.\n\n#### What `run` holds\n\nMore.\n\n### Change, pause or stop\n\nEnd.\n')
  assert.equal(
    html,
    '<h1>Title</h1>\n<p>Intro.</p>\n' +
      '<section id="run-your-first-job" data-group="Start"><h2>Run your first job</h2>\n<p>Text.</p>\n<h3 id="what-run-holds">What <code>run</code> holds</h3>\n<p>More.</p>\n</section>\n\n' +
      '<section id="change-pause-or-stop" data-group="Start"><h2>Change, pause or stop</h2>\n<p>End.</p>\n</section>\n',
  )
})

test('two headings with one address are refused', () => {
  assert.throws(() => render('## A\n\n### Same\n\n### Same\n'), /two headings share the address same/)
  assert.throws(() => render('### Early\n'), /Early stands before the first group/)
  assert.throws(() => render('## A\n\n### B\n\n##### Deep\n'), /the heading Deep is too deep/)
})

test('a link inside the guide must lead to a heading', () => {
  assert.match(render('## A\n\n### One\n\nSee [two](#two).\n\n### Two\n'), /<a href="#two">two<\/a>/)
  assert.throws(() => render('## A\n\n### One\n\nSee [three](#three).\n'), /a link leads to #three, which no heading has/)
})

test('a code block carries its flags', () => {
  const block = (info: string) => render('## A\n\n### B\n\n```' + info + '\na <b> & "c"\n```\n')
  assert.match(block('sh'), /<pre>a &lt;b&gt; &amp; "c"<\/pre>/)
  assert.match(block(''), /<pre>a &lt;b&gt; &amp; "c"<\/pre>/)
  assert.match(block('sh wrap'), /<pre class="wrap">a /)
  assert.match(block('yaml zone'), /<pre data-zone>a /)
  assert.match(block('text output'), /<pre data-out>a /)
  assert.throws(() => block('sh warp'), /a code block has the unknown flag warp/)
})

test('a quote becomes a note and a table scrolls', () => {
  const html = render('## A\n\n### B\n\n> Mind `this`.\n\n| X | Y |\n| --- | --- |\n| 1 | 2 |\n')
  assert.match(html, /<p class="note">Mind <code>this<\/code>.<\/p>/)
  assert.match(html, /<div class="scroll"><table>[^]*<\/table>\n?<\/div>/)
})

test('images become a figure with their sizes, a caption and a pair', () => {
  const one = render('## A\n\n### B\n\n![A run](../website/images/run.webp)\n*It **failed**.*\n')
  assert.match(one, /<figure><img src="images\/run\.webp" width="40" height="30" alt="A run" loading="lazy"><figcaption>It <strong>failed<\/strong>.<\/figcaption><\/figure>/)
  const two = render('## A\n\n### B\n\n![Dark](../website/images/dark.webp)\n![Phone](../website/images/phone.webp)\n')
  assert.match(two, /<figure><div class="pair"><img src="images\/dark\.webp"[^>]*><img src="images\/phone\.webp"[^>]*><\/div><\/figure>/)
  assert.throws(() => render('## A\n\n### B\n\nSee ![A run](../website/images/run.webp) here.\n'), /an image shares its paragraph only with other images and one caption/)
  assert.throws(() => render('## A\n\n### B\n\n![A run](https://example.com/run.webp)\n'), /the image https:\/\/example\.com\/run\.webp is not below \.\.\/website\//)
})

test('a slot comment is replaced by its piece of the page, and other HTML is refused', () => {
  assert.match(render('## A\n\n### B\n\n<!-- guide:map -->\n\nAfter.\n', { map: '<svg class="map"></svg>' }), /<svg class="map"><\/svg>\n<p>After\.<\/p>/)
  assert.throws(() => render('## A\n\n### B\n\n<!-- guide:nope -->\n'), /there is no page piece nope/)
  assert.throws(() => render('## A\n\n### B\n\nRun cronthing logs <job-id> now.\n'), /HTML in the reference: <job-id>/)
  assert.throws(() => render('## A\n\n### B\n\n<div>x</div>\n'), /HTML in the reference: <div>x<\/div>/)
})

test('the size of a picture is read from its file', () => {
  assert.deepEqual(imageSize(new URL('../website/images/calendar-grid.webp', import.meta.url)), [2160, 1350])
  assert.deepEqual(imageSize(new URL('../website/images/calendar-phone.webp', import.meta.url)), [780, 1560])
})
