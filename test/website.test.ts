import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const site = new URL('../website/', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, site), 'utf8')
const pages = ['index.html', 'guide.html', 'privacy.html', 'terms.html']

const fileOf = (link: string) => {
  const url = new URL(link, site)
  if (url.pathname.endsWith('/')) url.pathname += 'index.html'
  url.hash = ''
  return url
}

test('local links and files on the site exist', () => {
  for (const page of pages) {
    const links = [...read(page).matchAll(/\s(?:href|src)="([^"#$]+)[^"]*"/g)].map(([, link]) => link!).filter((link) => !/^\w+:/.test(link))
    assert.ok(links.length > 0, page)
    for (const link of links) assert.ok(existsSync(fileOf(link)), `${page} leads to ${link}`)
  }
})

test('every page links the legal pages and feedback', () => {
  for (const page of pages) {
    const footer = /<footer>[^]*<\/footer>/.exec(read(page))![0]
    for (const link of ['privacy.html', 'terms.html', 'feedback/']) {
      assert.ok(footer.includes(`href="${link}"`) || page === link, `${page} lacks ${link}`)
    }
  }
})

test('the sitemap lists every page and the manifest names icons that exist', () => {
  const listed = [...read('sitemap.xml').matchAll(/<loc>https:\/\/cronthing\.com\/([^<]*)<\/loc>/g)].map(([, path]) => path || 'index.html')
  assert.deepEqual(listed, pages)
  const { icons } = JSON.parse(read('manifest.webmanifest')) as { icons: { src: string }[] }
  assert.equal(icons.length, 3)
  for (const { src } of icons) assert.ok(existsSync(fileOf(`.${src}`)), src)
})
