import { paper } from './ui-style.ts'

export const theme = String.raw`
const systemDark = matchMedia('(prefers-color-scheme: dark)')
const pickedTheme = () => {
  const saved = localStorage.getItem('cronthing-theme')
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}
function applyTheme() {
  const picked = pickedTheme()
  const shown = picked === 'system' ? (systemDark.matches ? 'dark' : 'light') : picked
  document.documentElement.dataset.theme = shown
  document.querySelector('meta[name=theme-color]').content = shown === 'dark' ? '${paper.dark}' : '${paper.light}'
}
applyTheme()
systemDark.addEventListener('change', applyTheme)
addEventListener('storage', applyTheme)
`

export const themeHead = `<meta name="theme-color" content="${paper.light}">
<script>${theme}</script>`
