import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import hljs from 'highlight.js/lib/core'
import javascript from 'highlight.js/lib/languages/javascript'
import typescript from 'highlight.js/lib/languages/typescript'
import json from 'highlight.js/lib/languages/json'
import xml from 'highlight.js/lib/languages/xml'
import css from 'highlight.js/lib/languages/css'
import bash from 'highlight.js/lib/languages/bash'
import yaml from 'highlight.js/lib/languages/yaml'
import ini from 'highlight.js/lib/languages/ini'
import markdown from 'highlight.js/lib/languages/markdown'
import { pages, sections } from '../pages.mjs'

export const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const destination = path.join(project, 'dist')
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const decode = value => value.replace(/&(#(?:x[\da-f]+|\d+)|amp|lt|gt|quot|apos);/gi, (_, entity) => entity.startsWith('#')
  ? String.fromCodePoint(entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)))
  : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[entity.toLowerCase()])
const plain = value => decode(value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim())
for (const [name, language] of Object.entries({ javascript, typescript, json, xml, css, bash, yaml, ini, markdown })) hljs.registerLanguage(name, language)
function headings(content) {
  return [...content.matchAll(/<h([23])\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/h\1>/g)].map(match => ({ level: Number(match[1]), id: match[2], title: plain(match[3]), at: match.index, end: match.index + match[0].length }))
}
function highlight(content) {
  return content.replace(/<pre><code class="language-([\w-]+)">([\s\S]*?)<\/code><\/pre>/g, (original, language, source) => {
    const name = ({ js: 'javascript', ts: 'typescript', html: 'xml', sh: 'bash', shell: 'bash', yml: 'yaml', toml: 'ini', md: 'markdown' })[language] ?? language
    if (!hljs.getLanguage(name)) return original
    return `<pre><code class="language-${language} hljs">${hljs.highlight(decode(source), { language: name, ignoreIllegals: true }).value}</code></pre>`
  }).replace(/<table>([\s\S]*?)<\/table>/g, '<div class="table-scroll" tabindex="0" role="region" aria-label="参考表格"><table>$1</table></div>')
}
export function build() {
  const sectionMap = new Map(sections.map(section => [section.id, section]))
  const template = fs.readFileSync(path.join(project, 'template.html'), 'utf8')
  const contents = new Map(pages.map(page => [page.id, fs.readFileSync(path.join(project, 'content', `${page.id}.html`), 'utf8')]))
  const searchIndex = pages.flatMap(page => {
    const section = sectionMap.get(page.section)
    if (!section) throw new Error(`Unknown section "${page.section}" for page "${page.id}"`)
    const content = contents.get(page.id)
    const pageHeadings = headings(content)
    return [
      {
        sectionId: section.id,
        sectionLabel: section.label,
        title: page.label,
        section: '',
        href: page.file,
        text: `${page.summary} ${plain(content.slice(0, pageHeadings[0]?.at ?? content.length))}`
      },
      ...pageHeadings.map((item, index) => ({
        sectionId: section.id,
        sectionLabel: section.label,
        title: page.label,
        section: item.title,
        href: `${page.file}#${item.id}`,
        text: plain(content.slice(item.end, pageHeadings[index + 1]?.at ?? content.length))
      }))
    ]
  })
  const files = new Map()
  for (const page of pages) {
    const section = sectionMap.get(page.section)
    const sectionPages = pages.filter(item => item.section === page.section)
    const indexInSection = sectionPages.findIndex(item => item.id === page.id)
    const topNavigation = sections.map(item => `<a class="top-nav-link${item.id === section.id ? ' is-active' : ''}"${item.id === section.id ? ' aria-current="true"' : ''} href="${escape(item.homeFile)}">${escape(item.label)}</a>`).join('')
    const navigation = `<nav aria-label="文档导航">${[...new Set(sectionPages.map(item => item.group))].map(group => `<section class="nav-group"><h2>${escape(group)}</h2>${sectionPages.filter(item => item.group === group).map(item => `<a class="nav-link${item.id === page.id ? ' is-active' : ''}"${item.id === page.id ? ' aria-current="page"' : ''} href="${escape(item.file)}">${escape(item.label)}</a>`).join('')}</section>`).join('')}</nav>`
    const pageHeadings = headings(contents.get(page.id))
    const toc = pageHeadings.length ? `<nav aria-label="本页目录"><h2>本页内容</h2><ol>${pageHeadings.map(item => `<li class="toc-level-${item.level}"><a href="#${escape(item.id)}">${escape(item.title)}</a></li>`).join('')}</ol></nav>` : ''
    const pagination = [[sectionPages[indexInSection - 1], 'previous', '上一页'], [sectionPages[indexInSection + 1], 'next', '下一页']].flatMap(([item, kind, label]) => item ? [`<a class="page-link ${kind}" href="${escape(item.file)}"><span>${label}</span><strong>${escape(item.label)}</strong></a>`] : []).join('')
    const replacements = {
      title: escape(page.title),
      description: escape(page.summary),
      pageId: page.id,
      sectionId: section.id,
      sectionLabel: escape(section.label),
      sectionHome: escape(section.homeFile),
      pageGroup: escape(page.group),
      sidebarHeading: escape(section.sidebarHeading),
      sidebarBadge: escape(section.badge),
      sidebarFooter: escape(section.footer),
      footerTagline: escape(section.tagline),
      topNavigation,
      navigation,
      toc,
      pagination,
      content: highlight(contents.get(page.id)),
      searchIndex: JSON.stringify(searchIndex).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026')
    }
    const html = template.replace(/\{\{(\w+)\}\}/g, (_, name) => {
      if (!Object.hasOwn(replacements, name)) throw new Error(`Unknown template field: ${name}`)
      return replacements[name]
    })
    if (!page.file.endsWith('.html') || path.basename(page.file) !== page.file) throw new Error('Page filenames must be local HTML filenames')
    files.set(page.file, html)
  }
  for (const name of fs.readdirSync(path.join(project, 'assets'))) {
    const source = path.join(project, 'assets', name)
    if (fs.lstatSync(source).isSymbolicLink() || !fs.statSync(source).isFile()) throw new Error(`Assets must be ordinary files: ${name}`)
    files.set(`assets/${name}`, fs.readFileSync(source))
  }
  fs.mkdirSync(destination, { recursive: true })
  // Only remove old files previously generated here; never recursively delete an output directory.
  const inventory = path.join(destination, '.generated-files.json')
  const previous = fs.existsSync(inventory) ? JSON.parse(fs.readFileSync(inventory, 'utf8')) : []
  for (const name of previous) {
    const target = path.resolve(destination, name)
    if (!target.startsWith(destination + path.sep) || path.isAbsolute(name) || name.split(/[\\/]/).includes('..')) throw new Error('Invalid generated file inventory')
    if (!files.has(name) && fs.existsSync(target)) {
      if (fs.lstatSync(target).isSymbolicLink() || !fs.statSync(target).isFile()) throw new Error('Refusing to remove non-file output')
      fs.unlinkSync(target)
    }
  }
  for (const [name, value] of files) {
    const target = path.join(destination, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, value)
  }
  fs.writeFileSync(inventory, JSON.stringify([...files.keys()], null, 2) + '\n')
  console.log(`Aether 文档中心：${pages.length} 页（${sections.length} 个分栏），${searchIndex.length} 个搜索条目 → docs/plugin-api/dist/`)
  return { pages: pages.length, sections: sections.length, searchEntries: searchIndex.length }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) build()
