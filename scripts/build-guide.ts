import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Marked } from 'marked'
import type { Tokens } from 'marked'

const at = (path: string) => new URL(`../${path}`, import.meta.url)
const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const slug = (title: string) => title.toLowerCase().replace(/[^\w\- ]/g, '').replaceAll(' ', '-')
const FLAGS: Record<string, string> = { wrap: ' class="wrap"', zone: ' data-zone', output: ' data-out' }
const SITE = '../website/'

export function imageSize(file: URL): [width: number, height: number] {
  const bytes = readFileSync(file)
  if (bytes.toString('latin1', 12, 16) !== 'VP8 ') throw new Error(`${file.pathname} is not a lossy WebP picture`)
  return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff]
}

export function renderContent(markdown: string, slots: Record<string, string>, sizeOf: (src: string) => [number, number]): string {
  const ids = new Set<string>()
  const links: string[] = []
  let group: string | undefined
  let open = false
  const address = (title: string) => {
    const id = slug(title)
    if (ids.has(id)) throw new Error(`two headings share the address ${id}`)
    ids.add(id)
    return id
  }
  const marked = new Marked({
    renderer: {
      heading({ tokens, depth, text }) {
        const title = this.parser.parseInline(tokens)
        if (depth === 1) return `<h1>${title}</h1>\n`
        if (depth === 2) {
          group = text
          return ''
        }
        if (depth > 4) throw new Error(`the heading ${text} is too deep`)
        if (depth === 4) return `<h3 id="${address(text)}">${title}</h3>\n`
        if (group === undefined) throw new Error(`${text} stands before the first group`)
        const close = open ? '</section>\n\n' : ''
        open = true
        return `${close}<section id="${address(text)}" data-group="${group}"><h2>${title}</h2>\n`
      },
      code({ text, lang = '' }) {
        const flags = lang.split(' ').slice(1)
        const unknown = flags.find((flag) => FLAGS[flag] === undefined)
        if (unknown !== undefined) throw new Error(`a code block has the unknown flag ${unknown}`)
        return `<pre${flags.map((flag) => FLAGS[flag]).join('')}>${escape(text)}</pre>\n`
      },
      blockquote({ tokens }) {
        return this.parser.parse(tokens).replaceAll('<p>', '<p class="note">')
      },
      html({ text }) {
        const slot = /^<!-- guide:(\w+) -->\s*$/.exec(text)?.[1]
        if (slot === undefined) throw new Error(`HTML in the reference: ${text.trim()}`)
        if (slots[slot] === undefined) throw new Error(`there is no page piece ${slot}`)
        return `${slots[slot]}\n`
      },
      link({ href }) {
        if (href.startsWith('#')) links.push(href.slice(1))
        return false
      },
      paragraph({ tokens }) {
        const images = tokens.filter((token) => token.type === 'image')
        if (images.length === 0) return false
        const caption = tokens.find((token): token is Tokens.Em => token.type === 'em')
        if (tokens.some((token) => token.type !== 'image' && token !== caption && token.raw.trim() !== '')) {
          throw new Error('an image shares its paragraph only with other images and one caption')
        }
        const shots = this.parser.parseInline(images)
        const said = caption ? `<figcaption>${this.parser.parseInline(caption.tokens)}</figcaption>` : ''
        return `<figure>${images.length > 1 ? `<div class="pair">${shots}</div>` : shots}${said}</figure>\n`
      },
      image({ href, text }) {
        if (!href.startsWith(SITE)) throw new Error(`the image ${href} is not below ${SITE}`)
        const src = href.slice(SITE.length)
        const [width, height] = sizeOf(src)
        return `<img src="${src}" width="${width}" height="${height}" alt="${escape(text).replaceAll('"', '&quot;')}" loading="lazy">`
      },
    },
  })
  const html = marked.parse(markdown, { async: false }) + (open ? '</section>\n' : '')
  const lost = links.find((id) => !ids.has(id))
  if (lost !== undefined) throw new Error(`a link leads to #${lost}, which no heading has`)
  return html.replaceAll('<table>', '<div class="scroll"><table>').replaceAll('</table>', '</table></div>')
}

export function renderGuide(): string {
  const slots: Record<string, string> = {}
  const page = readFileSync(at('scripts/guide-template.html'), 'utf8').replace(
    /<template data-slot="(\w+)">\n([^]*?)\n<\/template>\n/g,
    (_, name: string, piece: string) => {
      slots[name] = piece
      return ''
    },
  )
  const content = renderContent(readFileSync(at('docs/reference.md'), 'utf8'), slots, (src) => imageSize(at(`website/${src}`)))
  return page.replace('<!-- guide:content -->\n', () => content)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(at('website/guide.html'), renderGuide())
