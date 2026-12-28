/**
 * Wiki knowledge base — Host half.
 *
 * Knowledge is plain Markdown under `$DSH_HOME/Wiki` (see resolveWikiRoot).
 * Every sub-folder is one category, so adding a category later means creating a
 * folder (and optionally describing its label/icon in categories.json) — no
 * code change.
 *
 * Host side owns:
 *   - Markdown read/write (node:fs/promises, independent of session sandbox)
 *   - the three agent tools (wiki_save / wiki_list / wiki_get)
 *   - the same-origin /api/wiki bridge used by the sidebar panel
 */
import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Where the notes live.
 *
 * The location is a **user decision**, not something this plugin may hard-code.
 * `DSH_HOME` differs per machine and users often keep notes in a synced folder,
 * so the order is:
 *
 *   1. `wikiRoot` from the plugin config (the AI asks for this on install)
 *   2. `$DSH_HOME/Wiki` — a sensible default when nobody has chosen yet
 *   3. `~/.dsh/Wiki` — last resort when DSH_HOME is not set
 *
 * Installers should ask the user which folder to use and pass it as
 * `wikiRoot` rather than silently accepting the default.
 */
function resolveWikiRoot(config) {
  const configured = config && typeof config.wikiRoot === 'string' ? config.wikiRoot.trim() : ''
  if (configured) return resolve(configured)
  const home = String(process.env.DSH_HOME || '').trim()
  if (home) return join(home, 'Wiki')
  return join(homedir(), '.dsh', 'Wiki')
}

/**
 * Resolved in `apply()`: the module may be imported before the plugin config
 * arrives, so this cannot be a module-level constant.
 */
let WIKI_ROOT = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'Wiki')
const SLUG_RE = /^[^\\/:*?"<>|\u0000-\u001f][^\\/:*?"<>|]{0,119}$/
const RESERVED_FILES = new Set(['index.md', 'overview.md', 'categories.json'])
const REGISTRY_FILE = 'categories.json'
const MAX_CATEGORY_NO = 999
/**
 * Uploaded icons live as standalone SVG files beside the notes, one file per
 * icon key. Keeping them out of `client.js` is the whole point: adding an icon
 * must not require editing (and reloading) the plugin.
 */
const ICON_DIR = '_icons'
const ICON_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/i
const MAX_ICON_BYTES = 64 * 1024
/**
 * Icon keys drawn by the client bundle itself. Keep this list in sync with the
 * `ICONS` table in client.js — the host needs the names only so the AI can see
 * what is already available before uploading something new.
 */
const BUILTIN_ICON_KEYS = [
  'debian', 'github', 'docker', 'ubuntu', 'node', 'python', 'windows',
  'network', 'database', 'cloud', 'tool', 'bulb', 'cube', 'chart',
  'archive', 'book', 'folder',
]
/**
 * Default icon for a new category: cycle through the built-in marks by number,
 * so a freshly added slot already looks like an app icon instead of a plain
 * folder. The user can always override it later without touching the number.
 */
const DEFAULT_ICON_CYCLE = [
  'folder', 'book', 'cube', 'bulb', 'chart',
  'network', 'database', 'cloud', 'tool', 'archive',
]

function defaultIconFor(no) {
  const index = (Number(no) - 1) % DEFAULT_ICON_CYCLE.length
  return DEFAULT_ICON_CYCLE[index >= 0 ? index : 0]
}

/**
 * The one display order used everywhere.
 *
 * The fallback category (归档) is ALWAYS last, structurally — not because its
 * `order` happens to be a large number. Any user could reorder categories and
 * accidentally give 归档 a small `order`; this comparator ignores that and
 * still pins it to the end. Everything else sorts by `order`, then by number.
 */
function compareCategories(a, b) {
  const af = a && a.fallback ? 1 : 0
  const bf = b && b.fallback ? 1 : 0
  if (af !== bf) return af - bf
  const diff = (Number(a?.order) || 0) - (Number(b?.order) || 0)
  if (diff) return diff
  return String(a?.key || '').localeCompare(String(b?.key || ''))
}

/**
 * The one article order used everywhere: pinned first, then newest first.
 *
 * `stamp` is a full epoch-ms timestamp, not the `YYYY-MM-DD` shown in the
 * panel — notes written the same day still order correctly. Title is the last
 * resort tiebreak so the list never reshuffles between two identical loads.
 * Notes with no usable date at all sink to the bottom rather than jumping to
 * the top (epoch 0 would otherwise look "oldest", which is what we want, but
 * keep the intent explicit).
 */
function compareArticles(a, b) {
  const ap = a && a.pinned ? 1 : 0
  const bp = b && b.pinned ? 1 : 0
  if (ap !== bp) return bp - ap
  const diff = (Number(b?.stamp) || 0) - (Number(a?.stamp) || 0)
  if (diff) return diff
  return String(a?.title || '').localeCompare(String(b?.title || ''), 'zh-CN')
}

/**
 * Category identity is a **number**, not a name. `categories.json` maps
 * "1", "2", … → `{ label, icon, dir, order, keywords }`:
 *
 *   - the number never changes once assigned, so every reference stays valid;
 *   - `label` is only what the user reads and can be renamed freely;
 *   - `dir` is only where the Markdown lives and can be moved freely;
 *   - `order` controls display position and can be reshuffled freely.
 *
 * Adding a category = take the next free number. Nothing else shifts.
 */
const FALLBACK_DIR = 'archive'
const FALLBACK_ORDER = 9000

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

/**
 * Normalise a project name for display.
 *
 * One rule, applied everywhere a project name enters the system: if the name
 * starts with an ASCII letter, upper-case that first letter. Names that start
 * with anything else (a Chinese character, a digit, punctuation) are left
 * exactly as typed — there is no sensible "upper case" for them.
 */
function normalizeProjectName(value) {
  const name = String(value || '').trim()
  if (!name) return ''
  const first = name[0]
  if (first >= 'a' && first <= 'z') return first.toUpperCase() + name.slice(1)
  return name
}

function slugify(title) {
  const readable = String(title || '')
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (readable.length >= 2) return readable.slice(0, 80).replace(/^-+|-+$/g, '') || 'note'
  const ascii = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (ascii.length >= 3) return ascii.slice(0, 64)
  let hash = 2166136261
  for (const char of String(title || 'note')) {
    hash ^= char.charCodeAt(0)
    hash = Math.imul(hash, 16777619)
  }
  return `note-${(hash >>> 0).toString(36)}`
}

/**
 * Pick a category by matching the entry text against each category's
 * `keywords` (declared in categories.json) and then its label. Returns the
 * category **number** — never a folder name. Anything unmatched goes to the
 * last category (归档).
 */
function classify(title, body, categories) {
  const text = `${title || ''}\n${body || ''}`.toLowerCase()
  for (const category of categories) {
    if (category.fallback) continue
    const needles = [...(category.keywords || []), category.label]
      .map(item => String(item || '').trim().toLowerCase())
      .filter(item => item.length >= 2)
    if (needles.some(needle => text.includes(needle))) return category.key
  }
  const fallback = categories.find(item => item.fallback)
  return fallback ? fallback.key : '1'
}

function titleOf(markdown, fallback) {
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const match = line.match(/^\s*#\s+(.+?)\s*#*\s*$/)
    if (match) return match[1].trim().slice(0, 120)
  }
  return fallback
}

function summarize(body, max = 180) {
  const plain = String(body || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*#+\s+/gm, '')
    .replace(/[`*_>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? `${plain.slice(0, max)}…` : plain
}

function parseFrontmatter(markdown) {
  const text = String(markdown || '')
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!match) return { meta: {}, body: text.trim() }
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const pair = line.match(/^\s*([a-zA-Z0-9_-]+)\s*:\s*(.*?)\s*$/)
    if (!pair) continue
    const value = pair[2].replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')
    meta[pair[1]] = pair[1] === 'tags'
      ? value.replace(/^\[|\]$/g, '').split(',').map(t => t.trim().replace(/^"|"$/g, '')).filter(Boolean)
      : value
  }
  return { meta, body: text.slice(match[0].length).trim() }
}

function frontmatter(title, category, tags, created, pinned) {
  const escaped = String(title || '未命名').replace(/"/g, '\\"')
  const list = (Array.isArray(tags) ? tags : [])
    .filter(t => typeof t === 'string' && t.trim())
    .slice(0, 12)
    .map(t => `"${t.trim().replace(/"/g, '\\"')}"`)
  const lines = [
    '---',
    `title: "${escaped}"`,
    `category: ${category}`,
    `tags: [${list.join(', ')}]`,
    `created: ${created || new Date().toISOString()}`,
  ]
  // Only write `pinned` when it is actually set, so ordinary notes keep the
  // compact 4-key frontmatter they have always had.
  if (pinned) lines.push('pinned: true')
  lines.push('---', '')
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

function articlePath(dir, slug) {
  return join(WIKI_ROOT, dir, `${slug}.md`)
}

function toArticle(category, slug, raw, fileStat) {
  const { meta, body } = parseFrontmatter(raw)
  // `category` is the numbered registry entry the file was found under. A stale
  // `category:` line in an older file must not override where the file lives.
  const entry = category
  // Date shown in the panel: the note's own `created` wins; otherwise use the
  // file's birth time (NTFS keeps it across moves), then its modification time.
  const rawDate = meta.created || meta.updated || meta.date || ''
  const parsed = rawDate ? new Date(rawDate) : null
  const birth = fileStat && fileStat.birthtime ? new Date(fileStat.birthtime) : null
  const born = birth && !Number.isNaN(birth.getTime()) && birth.getFullYear() > 1980 ? birth : null
  const fallback = born || (fileStat && fileStat.mtime ? new Date(fileStat.mtime) : null)
  const asDate = parsed && !Number.isNaN(parsed.getTime()) ? parsed : fallback
  const date = asDate && !Number.isNaN(asDate.getTime())
    ? `${asDate.getFullYear()}-${String(asDate.getMonth() + 1).padStart(2, '0')}-${String(asDate.getDate()).padStart(2, '0')}`
    : ''
  // Full-precision timestamp for ordering. `date` above is display-only and
  // loses the time, so two notes written the same day would sort arbitrarily.
  const stamp = asDate && !Number.isNaN(asDate.getTime()) ? asDate.getTime() : 0
  return {
    id: `${entry.key}/${slug}`,
    category: entry.key,
    categoryNo: entry.key,
    categoryLabel: entry.label,
    categoryDir: entry.dir,
    slug,
    title: meta.title || titleOf(body, slug),
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    summary: summarize(body),
    body,
    path: articlePath(entry.dir, slug).replace(/\\/g, '/'),
    updatedAt: date,
    date,
    /* The `created:` string exactly as stored, so append/edit can rewrite the
       frontmatter without truncating it to a date. */
    createdRaw: String(meta.created || ''),
    /* Sort key: newest first. Not shown in the panel. */
    stamp,
    /* Pinned notes float to the top of their project, newest-first within each group. */
    pinned: String(meta.pinned || '').toLowerCase() === 'true',
    declaredCategory: SLUG_RE.test(String(meta.category || '')) ? String(meta.category) : '',
  }
}

async function readArticle(category, slug) {
  try {
    const file = articlePath(category.dir, slug)
    const [raw, info] = await Promise.all([readFile(file, 'utf8'), stat(file)])
    return raw.trim() ? toArticle(category, slug, raw, info) : null
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

/** Folders directly under the wiki root — where notes physically live. */
async function folderKeys() {
  try {
    const entries = await readdir(WIKI_ROOT, { withFileTypes: true })
    return entries
      // `_icons` is the icon library, not a category.
      .filter(entry => entry.isDirectory()
        && !entry.name.startsWith('.')
        && entry.name !== ICON_DIR
        && SLUG_RE.test(entry.name))
      .map(entry => entry.name)
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw error
  }
}

/** "1" → "01"; the visible, always-two-digit framework number. */
function formatNo(value) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? String(n).padStart(2, '0') : ''
}

/** Raw registry text with BOM stripped; always an object. */
async function readRawRegistry() {
  try {
    const raw = (await readFile(join(WIKI_ROOT, REGISTRY_FILE), 'utf8')).replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Normalise `categories.json` into the numbered registry.
 *
 * Accepts both the current format (`"01": { label, icon, dir, order, … }`) and
 * the legacy one (`"debian": { label, icon, order, … }` where the key was the
 * folder). Legacy entries are assigned numbers in their old display order, so
 * an existing knowledge base upgrades itself with no user action.
 */
async function loadRegistry() {
  const raw = await readRawRegistry()
  // `_retired` keeps numbers that were deliberately given up. They are never
  // handed out again, so a retired number can never point at a new category.
  const retired = new Set(
    (Array.isArray(raw._retired) ? raw._retired : [])
      .map(value => formatNo(value))
      .filter(Boolean))
  const entries = Object.entries(raw)
    .filter(([key, value]) => !key.startsWith('_') && value && typeof value === 'object')
  const numbered = entries.filter(([key]) => /^\d{1,3}$/.test(key))
  const legacy = entries.filter(([key]) => !/^\d{1,3}$/.test(key))

  const registry = new Map()
  const usedNumbers = new Set(retired)
  for (const [key, value] of numbered) {
    const no = formatNo(key)
    if (!no || usedNumbers.has(no)) continue
    if (!SLUG_RE.test(String(value.dir || ''))) continue
    usedNumbers.add(no)
    registry.set(no, {
      key: no,
      label: normalizeProjectName(String(value.label || value.dir || no).trim()) || no,
      icon: String(value.icon || value.dir || 'folder').trim() || 'folder',
      dir: String(value.dir).trim(),
      order: Number.isFinite(value.order) ? value.order : Number(no),
      keywords: Array.isArray(value.keywords) ? value.keywords.filter(k => typeof k === 'string') : [],
      fallback: value.fallback === true,
    })
  }

  // Legacy entries: the key used to be the folder name.
  const legacySorted = legacy.sort((a, b) => {
    const oa = Number.isFinite(a[1].order) ? a[1].order : 100
    const ob = Number.isFinite(b[1].order) ? b[1].order : 100
    return (oa - ob) || a[0].localeCompare(b[0])
  })
  for (const [dir, value] of legacySorted) {
    if (!SLUG_RE.test(dir)) continue
    let n = 1
    while (usedNumbers.has(formatNo(n))) n += 1
    const no = formatNo(n)
    usedNumbers.add(no)
    registry.set(no, {
      key: no,
      label: normalizeProjectName(String(value.label || dir).trim()) || dir,
      icon: String(value.icon || dir).trim() || 'folder',
      dir,
      order: Number.isFinite(value.order) ? value.order : Number(no),
      keywords: Array.isArray(value.keywords) ? value.keywords.filter(k => typeof k === 'string') : [],
      fallback: dir === FALLBACK_DIR,
    })
  }

  // A folder dropped in by hand is still adopted, so "create a folder and put a
  // note in it" keeps working. It takes max + 1 — never a retired number — and
  // `loadRegistry` persists that assignment the first time it happens, so the
  // folder keeps the same number forever after.
  const knownDirs = new Set([...registry.values()].map(item => item.dir))
  // Folders that belonged to a retired category are not re-adopted; their
  // number was given up on purpose, and the notes stay readable on disk.
  const retiredDirs = new Set(Array.isArray(raw._retiredDirs) ? raw._retiredDirs : [])
  const loose = (await folderKeys())
    .filter(dir => !knownDirs.has(dir) && !retiredDirs.has(dir))
    .sort()
  if (loose.length) {
    let next = [...registry.keys()].reduce((acc, key) => Math.max(acc, Number(key) || 0), 0)
    for (const dir of loose) {
      next += 1
      // Skip numbers that were deliberately retired — they must never come back.
      while (usedNumbers.has(formatNo(next))) next += 1
      const no = formatNo(next)
      usedNumbers.add(no)
      registry.set(no, {
        key: no,
        label: normalizeProjectName(dir),
        // A hand-dropped folder keeps its name as the icon key when that name
        // is a known brand mark; otherwise the number's default mark is used.
        icon: dir,
        dir,
        order: Number(no),
        keywords: [dir],
        fallback: dir === FALLBACK_DIR,
        adopted: true,
      })
    }
  }

  // Exactly one fallback: a dir named archive, else the highest number.
  const withFallback = [...registry.values()].filter(item => item.fallback)
  if (withFallback.length === 0) {
    const byDir = [...registry.values()].find(item => item.dir === FALLBACK_DIR)
    if (byDir) byDir.fallback = true
    else {
      const last = [...registry.values()].sort((a, b) => (a.order - b.order) || a.key.localeCompare(b.key)).pop()
      if (last) last.fallback = true
    }
  } else if (withFallback.length > 1) {
    for (const item of withFallback.slice(1)) item.fallback = false
  }
  // Persist whatever this load had to invent — legacy renumbering and
  // hand-dropped folders — so a number is handed out exactly once and then
  // stays attached to that folder forever.
  const needsWrite = [...registry.values()].some(item => item.adopted) ||
    entries.some(([key]) => !/^\d{1,3}$/.test(key))
  if (needsWrite) {
    try {
      await writeFile(join(WIKI_ROOT, REGISTRY_FILE), registryToJSON(registry, retired, retiredDirs), 'utf8')
    } catch {}
  }
  // Carry the retired set along so callers that write the registry back keep
  // the "never reuse a number" guarantee.
  registry.retired = retired
  registry.retiredDirs = retiredDirs
  return registry
}

/**
 * Bootstrap `categories.json` on a fresh install.
 *
 * A brand-new machine has no registry, which would leave the knowledge base
 * with zero categories and make every save fail. Seed exactly one slot — the
 * archive — because it is the guaranteed fallback for auto-classification.
 * Returns the freshly loaded registry so the caller sees normal data.
 */
async function seedRegistry() {
  const registry = new Map()
  registry.set('01', {
    key: '01',
    label: '归档',
    icon: 'archive',
    dir: 'archive',
    order: 9990,
    keywords: [],
    fallback: true,
  })
  await mkdir(WIKI_ROOT, { recursive: true })
  await writeFile(join(WIKI_ROOT, REGISTRY_FILE), registryToJSON(registry, new Set(), new Set()), 'utf8')
  return loadRegistry()
}

/** Serialise the registry back to `categories.json` (numbers are the keys). */
function registryToJSON(registry, retired, retiredDirs) {
  const out = {}
  const ordered = [...registry.values()].sort(compareCategories)
  for (const item of ordered) {
    out[item.key] = {
      label: item.label,
      icon: item.icon,
      dir: item.dir,
      order: item.order,
      keywords: item.keywords,
      ...(item.fallback ? { fallback: true } : {}),
    }
  }
  const gone = [...(retired || [])].map(formatNo).filter(Boolean).sort()
  if (gone.length) out._retired = gone
  const goneDirs = [...(retiredDirs || [])].filter(Boolean).sort()
  if (goneDirs.length) out._retiredDirs = goneDirs
  return `${JSON.stringify(out, null, 2)}\n`
}

/* ------------------------------------------------------------------ */
/* Icon library                                                       */
/* ------------------------------------------------------------------ */

/**
 * Read every uploaded icon. Each file is `<key>.svg` inside `Wiki/_icons/`.
 * Returns `{ key: { viewBox, body } }` where `body` is the inner SVG markup
 * (everything between `<svg …>` and `</svg>`), ready for the panel to inline.
 */
async function readIconLibrary() {
  const dir = join(WIKI_ROOT, ICON_DIR)
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === 'ENOENT') return {}
    throw error
  }
  const icons = {}
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.svg')) continue
    const key = entry.name.slice(0, -4)
    if (!ICON_KEY_RE.test(key)) continue
    try {
      const raw = await readFile(join(dir, entry.name), 'utf8')
      const parsed = parseSvgIcon(raw)
      if (parsed && !parsed.error) icons[key] = parsed
    } catch {}
  }
  return icons
}

/**
 * Reduce a full SVG document to `{ viewBox, body }`.
 *
 * Uploads are untrusted input, so this is deliberately strict: no `<script>`,
 * no event handlers, no `<foreignObject>`, no external references. A file that
 * fails any check is rejected instead of being "cleaned", because silently
 * rewriting someone's artwork is worse than refusing it.
 */
function parseSvgIcon(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '').trim()
  if (!text) return { error: '文件是空的' }
  if (Buffer.byteLength(text, 'utf8') > MAX_ICON_BYTES) return { error: `文件超过 ${MAX_ICON_BYTES / 1024}KB` }
  if (!/<svg[\s>]/i.test(text)) return { error: '不是 SVG 文件（缺少 <svg> 标签）' }
  if (/<script[\s>]/i.test(text)) return { error: 'SVG 里不能有 <script>' }
  if (/<foreignObject[\s>]/i.test(text)) return { error: 'SVG 里不能有 <foreignObject>' }
  if (/\son[a-z]+\s*=/i.test(text)) return { error: 'SVG 里不能有 on* 事件属性' }
  if (/(?:href|xlink:href)\s*=\s*["'](?!#)/i.test(text)) return { error: 'SVG 不能引用外部资源' }

  const open = text.match(/<svg\b[^>]*>/i)
  const close = text.lastIndexOf('</svg>')
  if (!open || close < 0) return { error: 'SVG 结构不完整' }

  const attrs = open[0]
  const viewBoxMatch = attrs.match(/viewBox\s*=\s*["']([^"']+)["']/i)
  let viewBox = viewBoxMatch ? viewBoxMatch[1].trim() : ''
  if (!/^-?[\d.]+[\s,]+-?[\d.]+[\s,]+[\d.]+[\s,]+[\d.]+$/.test(viewBox)) {
    const w = attrs.match(/width\s*=\s*["']([\d.]+)/i)
    const h = attrs.match(/height\s*=\s*["']([\d.]+)/i)
    if (w && h) viewBox = `0 0 ${w[1]} ${h[1]}`
    else return { error: 'SVG 缺少 viewBox（或 width+height）' }
  }

  let body = text.slice(open[0].length, close).trim()
  if (!body) return { error: 'SVG 里没有图形内容' }

  // Normalise the origin. A viewBox like "269.5 262 485 550" means the artwork
  // lives at (269.5, 262) — drawing it in a box that starts at (0, 0) pushes the
  // whole mark down-right and out of the tile. Rewrite the box to start at 0 0
  // and shift the content by the same offset, so any SVG lands centred
  // regardless of where its author put the origin.
  const [vx, vy, vw, vh] = viewBox.split(/[\s,]+/).map(Number)
  if (Number.isFinite(vx) && Number.isFinite(vy) && (vx !== 0 || vy !== 0)) {
    body = `<g transform="translate(${-vx} ${-vy})">${body}</g>`
    viewBox = `0 0 ${vw} ${vh}`
  }
  return { viewBox, body }
}

export class WikiService {
  constructor(config = {}) {
    this.config = config && typeof config === 'object' ? config : {}
    // The service owns its notes directory. Resolving it here (not only in
    // `apply`) means a directly-constructed service — tests, scripts, a second
    // instance — honours its own `wikiRoot` instead of inheriting whatever the
    // last caller happened to set.
    WIKI_ROOT = resolveWikiRoot(this.config)
    this.stamp = ''
    this.articles = []
    this.categories = []
    this.icons = {}
    this.ready = this.reload()
  }

  /**
   * Category list from the numbered registry. `key` is the number ("01"), `dir`
   * is where the notes live, `label`/`icon` are pure presentation. Every entry
   * in the registry is shown, including empty ones, because a number that has
   * been handed out is a permanent slot.
   */
  async resolveCategories() {
    let registry = await loadRegistry()
    // First run on a fresh machine: there is no categories.json yet, so seed the
    // archive slot. Without it `save()` has nowhere to put an auto-classified
    // note and every write fails. Seeding is idempotent — the registry file is
    // only written when it was genuinely empty.
    if (registry.size === 0) {
      registry = await seedRegistry()
    }
    const declared = Array.isArray(this.config.categories) ? this.config.categories : []
    // Plugin-config categories are a legacy source; fold them in as extra
    // folders so an old config keeps working, without renumbering the registry.
    const knownDirs = new Set([...registry.values()].map(item => item.dir))
    for (const item of declared) {
      if (!item || typeof item.key !== 'string' || !SLUG_RE.test(item.key)) continue
      if ([...registry.values()].some(entry => entry.label === item.label)) continue
      let n = 1
      const used = new Set(registry.keys())
      while (used.has(formatNo(n))) n += 1
      const no = formatNo(n)
      registry.set(no, {
        key: no,
        label: typeof item.label === 'string' && item.label.trim() ? item.label.trim() : item.key,
        icon: typeof item.icon === 'string' && item.icon.trim() ? item.icon.trim() : 'folder',
        dir: item.key,
        order: Number.isFinite(item.order) ? item.order : Number(no),
        keywords: Array.isArray(item.keywords) ? item.keywords : [item.key],
        fallback: false,
      })
      knownDirs.add(item.key)
    }
    return [...registry.values()]
      .map(item => ({ ...item, no: item.key }))
      .sort(compareCategories)
  }

  async listArticles(categories) {
    const articles = []
    for (const category of categories) {
      let entries = []
      try {
        entries = await readdir(join(WIKI_ROOT, category.dir), { withFileTypes: true })
      } catch (error) {
        if (error && error.code === 'ENOENT') continue
        throw error
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue
        if (RESERVED_FILES.has(entry.name)) continue
        const slug = entry.name.slice(0, -3)
        if (!SLUG_RE.test(slug)) continue
        const article = await readArticle(category, slug)
        if (article) articles.push(article)
      }
    }
    // Pinned first, then newest-first. `stamp` is the full timestamp so notes
    // saved on the same day still order correctly; title is only a tiebreak so
    // the list never reshuffles between reloads.
    return articles.sort(compareArticles)
  }

  /** Cheap change detector for the 2s panel poll. */
  async signature() {
    const parts = []
    try {
      const root = await stat(join(WIKI_ROOT, 'categories.json'))
      parts.push(`categories:${root.mtimeMs}:${root.size}`)
    } catch {}
    for (const key of await folderKeys()) {
      const dir = join(WIKI_ROOT, key)
      try {
        const info = await stat(dir)
        parts.push(`${key}:${info.mtimeMs}`)
        const entries = await readdir(dir, { withFileTypes: true })
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.md')) continue
          const file = await stat(join(dir, entry.name))
          parts.push(`${key}/${entry.name}:${file.mtimeMs}:${file.size}`)
        }
      } catch {}
    }
    // Uploaded icons are part of what the panel renders, so a changed icon file
    // has to move the stamp too. Without this a replaced SVG keeps drawing from
    // the service's cached copy until something else happens to change.
    try {
      const iconsDir = join(WIKI_ROOT, ICON_DIR)
      const icons = await readdir(iconsDir, { withFileTypes: true })
      for (const entry of icons) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.svg')) continue
        const file = await stat(join(iconsDir, entry.name))
        parts.push(`${ICON_DIR}/${entry.name}:${file.mtimeMs}:${file.size}`)
      }
    } catch {}
    return parts.sort().join('|')
  }

  async reload() {
    this.categories = await this.resolveCategories()
    this.articles = await this.listArticles(this.categories)
    this.icons = await readIconLibrary()
    this.stamp = await this.signature()
    return this.articles
  }

  async sync() {
    await this.ready
    const stamp = await this.signature()
    if (stamp !== this.stamp) await this.reload()
    return this.articles
  }

  snapshot() {
    const counts = new Map()
    for (const article of this.articles) counts.set(article.category, (counts.get(article.category) || 0) + 1)
    // Every number in the registry is a permanent slot, so every category is
    // returned — including empty ones. The panel decides how to draw them.
    const categories = this.categories
      .map(item => ({ ...item, no: item.key, count: counts.get(item.key) || 0 }))
    return {
      ok: true,
      total: this.articles.length,
      categories,
      articles: this.articles,
      // Uploaded icons travel with the snapshot so the panel can draw them
      // without a second request; built-in icons stay in the client bundle.
      icons: this.icons || {},
    }
  }

  async list({ category, query } = {}) {
    await this.sync()
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
    const items = this.articles.filter((article) => {
      if (category && article.category !== category) return false
      if (!needle) return true
      return `${article.title} ${article.tags.join(' ')} ${article.body}`.toLowerCase().includes(needle)
    })
    return {
      ok: true,
      total: items.length,
      articles: items.map(({ body, ...rest }) => rest),
    }
  }

  async get({ id } = {}) {
    await this.sync()
    const normalized = String(id || '').replace(/^\/+/, '').replace(/\.md$/i, '')
    const article = this.articles.find(item => item.id === normalized)
    if (!article) return { ok: false, error: `未找到条目：${normalized}` }
    return { ok: true, article }
  }

  /**
   * Full-text search across the whole knowledge base.
   *
   * Searches title, tags and body. Returns the matching articles plus a short
   * excerpt around the first hit, so the caller can judge relevance without
   * fetching every full article.
   */
  async search({ query, project, category, limit } = {}) {
    await this.sync()
    const needle = String(query || '').trim().toLowerCase()
    if (!needle) return { ok: false, error: '搜索词不能为空' }
    const wanted = project || category
    const projectNo = this.looksLikeCategory(wanted) ? this.categoryByKey(wanted)?.key : ''
    const max = Number.isFinite(limit) && limit > 0 ? Math.min(limit, 100) : 30

    const hits = []
    for (const article of this.articles) {
      if (projectNo && article.category !== projectNo) continue
      const haystack = `${article.title}\n${article.tags.join(' ')}\n${article.body}`.toLowerCase()
      if (haystack.indexOf(needle) < 0) continue
      // Excerpt from the body when the hit is there, otherwise leave it empty.
      const bodyLower = article.body.toLowerCase()
      const bodyAt = bodyLower.indexOf(needle)
      let snippet = ''
      if (bodyAt >= 0) {
        const start = Math.max(0, bodyAt - 40)
        const end = Math.min(article.body.length, bodyAt + needle.length + 80)
        snippet = `${start > 0 ? '…' : ''}${article.body.slice(start, end).replace(/\s+/g, ' ').trim()}${end < article.body.length ? '…' : ''}`
      }
      const titleHit = article.title.toLowerCase().includes(needle)
      const tagHit = article.tags.some(tag => String(tag).toLowerCase().includes(needle))
      hits.push({
        id: article.id,
        title: article.title,
        project: article.category,
        projectLabel: article.categoryLabel,
        tags: article.tags,
        date: article.date,
        matchedIn: bodyAt >= 0 ? 'body' : (titleHit ? 'title' : (tagHit ? 'tags' : 'unknown')),
        snippet,
      })
    }
    return { ok: true, query: String(query).trim(), total: hits.length, articles: hits.slice(0, max) }
  }

  async save({ title, content, project, category, tags, slug, pinned } = {}) {
    await this.sync()
    const body = String(content || '').trim()
    if (!body) return { ok: false, error: '内容不能为空' }

    const name = String(title || '').trim() || titleOf(body, '未命名笔记')
    // Accept either parameter name so panel, tools and direct service calls all
    // behave the same. `project` wins when both are given.
    const wanted = project || category
    const targetNo = this.resolveCategoryKey(wanted, name, body)
    const target = this.categoryByKey(targetNo)
    if (!target) return { ok: false, error: '没有可用的分类' }
    const providedSlug = String(slug || '').trim()
    const finalSlug = SLUG_RE.test(providedSlug) ? providedSlug : slugify(name)
    const finalTags = Array.isArray(tags) ? tags.filter(t => typeof t === 'string' && t.trim()).slice(0, 12) : []

    await mkdir(join(WIKI_ROOT, target.dir), { recursive: true })
    const existing = await readArticle(target, finalSlug)
    let action = 'created'
    let finalTitle = name
    let finalBody = body
    let finalTagList = finalTags

    if (existing) {
      action = 'appended'
      finalTitle = String(title || '').trim() || existing.title
      finalTagList = [...new Set([...existing.tags, ...finalTags])].slice(0, 12)
      finalBody = `${existing.body}\n\n---\n\n${body}`.trim()
    }
    // 追加时保留原有的创建时间，新建才写当前时间。优先用 `createdRaw`（含
    // 时分秒）；文件本来没有 frontmatter 时退回 `updatedAt`（来自文件创建
    // 时间的日期），绝不能落到 `new Date()` —— 那会把老文章改成今天。
    const created = existing?.createdRaw || existing?.updatedAt || undefined
    // An explicit `pinned` wins; otherwise an append keeps whatever the file
    // already had, so editing a note never silently unpins it.
    const finalPinned = typeof pinned === 'boolean' ? pinned : Boolean(existing?.pinned)
    await writeFile(articlePath(target.dir, finalSlug), frontmatter(finalTitle, target.key, finalTagList, created, finalPinned) + finalBody + '\n', 'utf8')
    await this.reload()
    return {
      ok: true,
      action,
      autoClassified: !this.looksLikeCategory(wanted),
      article: {
        id: `${target.key}/${finalSlug}`,
        slug: finalSlug,
        title: finalTitle,
        category: target.key,
        categoryNo: target.key,
        categoryLabel: target.label,
        tags: finalTagList,
        pinned: finalPinned,
        path: articlePath(target.dir, finalSlug).replace(/\\/g, '/'),
      },
    }
  }

  /** Edit an entry; a changed `category` (number) moves the file to that dir. */
  async update({ id, title, content, tags, project, category, pinned } = {}) {
    await this.sync()
    const normalized = String(id || '').replace(/^\/+/, '').replace(/\.md$/i, '')
    const article = this.articles.find(item => item.id === normalized)
    if (!article) return { ok: false, error: `未找到文章：${normalized}` }

    // `project` and `category` are interchangeable; project wins.
    const wanted = project || category
    const target = this.looksLikeCategory(wanted) ? this.categoryByKey(wanted) : null
    const targetCategory = target || this.categoryByKey(article.category)
    if (!targetCategory) return { ok: false, error: '目标分类不存在' }
    const finalTitle = typeof title === 'string' && title.trim() ? title.trim() : article.title
    const finalBody = typeof content === 'string' ? content.trim() : article.body
    const finalTags = Array.isArray(tags) ? tags.filter(t => typeof t === 'string' && t.trim()).slice(0, 12) : article.tags
    // Omit `pinned` to keep the current state — editing a note must never
    // silently unpin it.
    const finalPinned = typeof pinned === 'boolean' ? pinned : Boolean(article.pinned)

    await mkdir(join(WIKI_ROOT, targetCategory.dir), { recursive: true })
    // 编辑保留原创建日期；只有没有日期的旧文件才补当前时间。
    // `createdRaw` keeps the original time-of-day; `updatedAt` is date-only and
    // is the fallback for files that never had frontmatter. Never fall through
    // to `new Date()` here — that would silently redate an old note.
    const created = article.createdRaw || article.updatedAt || undefined
    await writeFile(articlePath(targetCategory.dir, article.slug), frontmatter(finalTitle, targetCategory.key, finalTags, created, finalPinned) + finalBody + '\n', 'utf8')
    if (targetCategory.key !== article.category) {
      try { await unlink(articlePath(article.categoryDir, article.slug)) } catch {}
    }
    await this.reload()
    return {
      ok: true,
      moved: targetCategory.key !== article.category,
      article: {
        id: `${targetCategory.key}/${article.slug}`,
        slug: article.slug,
        title: finalTitle,
        category: targetCategory.key,
        categoryNo: targetCategory.key,
        categoryLabel: targetCategory.label,
        tags: finalTags,
        pinned: finalPinned,
      },
    }
  }

  /**
   * Pin or unpin one article.
   *
   * Kept separate from `update` because this is the one action the panel fires
   * from a row button — routing it through `update` would mean sending the
   * whole body back and forth just to flip a flag.
   */
  async setPinned({ id, pinned } = {}) {
    const result = await this.update({ id, pinned: Boolean(pinned) })
    if (!result.ok) return result
    return { ok: true, id: result.article.id, pinned: result.article.pinned }
  }

  async remove({ id } = {}) {
    await this.sync()
    const normalized = String(id || '').replace(/^\/+/, '').replace(/\.md$/i, '')
    const article = this.articles.find(item => item.id === normalized)
    if (!article) return { ok: false, error: `未找到文章：${normalized}` }
    await unlink(articlePath(article.categoryDir, article.slug))
    await this.reload()
    return { ok: true, id: normalized, title: article.title, deleted: true }
  }

  /** Find a category entry by its number ("1", "01", "001" all match "01"). */
  categoryByKey(value) {
    const no = formatNo(value)
    if (!no) return null
    return this.categories.find(item => item.key === no) || null
  }

  /**
   * True when the caller explicitly named an existing category — by number,
   * label or folder name. Used to tell "AI chose this project" apart from
   * "the keyword classifier picked it", which is what `autoClassified` reports.
   */
  looksLikeCategory(value) {
    if (this.categoryByKey(value)) return true
    const text = String(value || '').trim().toLowerCase()
    if (!text) return false
    return this.categories.some(item =>
      item.label.toLowerCase() === text || item.dir.toLowerCase() === text)
  }

  /**
   * Resolve a caller-supplied category to a number. Accepts the number, the
   * label, or the folder name; falls back to keyword classification.
   */
  resolveCategoryKey(value, title, body) {
    const direct = this.categoryByKey(value)
    if (direct) return direct.key
    const text = String(value || '').trim().toLowerCase()
    if (text) {
      const byLabel = this.categories.find(item => item.label.toLowerCase() === text)
      if (byLabel) return byLabel.key
      const byDir = this.categories.find(item => item.dir.toLowerCase() === text)
      if (byDir) return byDir.key
    }
    return classify(title, body, this.categories)
  }

  /**
   * Create a category and return its permanent number. `dir` defaults to a
   * slug of the label; the number — not the folder — is the identity.
   */
  async addCategory({ key, label, icon, order, keywords, dir } = {}) {
    const registry = await loadRegistry()
    // Project names are normalised once, here, so every caller (panel, AI,
    // batch import) gets identical capitalisation.
    const wantedLabel = normalizeProjectName(String(label || '').trim() || String(key || '').trim())
    if (!wantedLabel) return { ok: false, error: '项目需要名字' }
    // Already exists (by number, label or dir)? Return the existing slot.
    const existing = [...registry.values()].find(item =>
      item.label.toLowerCase() === wantedLabel.toLowerCase() ||
      (key && item.key === formatNo(key)) ||
      (dir && item.dir.toLowerCase() === String(dir).toLowerCase()))
    if (existing) {
      return { ok: true, existed: true, category: existing, categories: [...registry.values()] }
    }
    let folder = String(dir || '').trim() || slugify(wantedLabel)
    if (!SLUG_RE.test(folder)) return { ok: false, error: '文件夹名不合法' }
    const usedDirs = new Set([...registry.values()].map(item => item.dir))
    if (usedDirs.has(folder)) folder = `${folder}-${Date.now().toString(36).slice(-4)}`

    // Always take max + 1. Never reuse a retired number: a number is a
    // permanent identity, and reusing one would silently point old references
    // at a different category. Gaps stay gaps on purpose.
    let n = 0
    for (const key of registry.keys()) {
      const parsed = Number(key)
      if (Number.isInteger(parsed) && parsed > n) n = parsed
    }
    // Retired numbers count as taken even though they no longer exist.
    for (const key of (registry.retired || [])) {
      const parsed = Number(key)
      if (Number.isInteger(parsed) && parsed > n) n = parsed
    }
    n += 1
    while ((registry.retired || new Set()).has(formatNo(n))) n += 1
    if (n > MAX_CATEGORY_NO) return { ok: false, error: `分类编号已用尽（最多 ${MAX_CATEGORY_NO}）` }
    const no = formatNo(n)
    // New categories append to the end of the display order; the number is an
    // identity, not a sort key. 10-step spacing leaves room to insert later.
    const maxOrder = [...registry.values()]
      .filter(item => !item.fallback)
      .reduce((acc, item) => Math.max(acc, Number(item.order) || 0), 0)
    const nextOrder = Number.isFinite(order) ? order : maxOrder + 10
    await mkdir(join(WIKI_ROOT, folder), { recursive: true })
    registry.set(no, {
      key: no,
      label: wantedLabel,
      // No icon given → the number's default mark, so a new tile already has
      // an app-icon look. The number stays the identity either way.
      icon: typeof icon === 'string' && icon.trim() ? icon.trim() : defaultIconFor(no),
      dir: folder,
      order: nextOrder,
      keywords: Array.isArray(keywords) && keywords.length ? keywords : [wantedLabel],
      fallback: false,
    })
    await writeFile(join(WIKI_ROOT, REGISTRY_FILE), registryToJSON(registry, registry.retired, registry.retiredDirs), 'utf8')
    await this.reload()
    return { ok: true, existed: false, category: this.categoryByKey(no), categories: this.categories }
  }

  /**
   * Create many categories in one call — the "fill the table and go" path.
   *
   * `rows` is an array of `{ label, icon?, keywords?, dir?, order? }`. Rows are
   * processed in the given order, so the numbers come out 01, 02, 03 … in the
   * same order as the table. Existing labels are not duplicated (they come back
   * with `existed: true`), which makes the call safe to repeat.
   *
   * Returns one entry per row so the caller can show the assigned numbers.
   */
  async addCategories({ rows } = {}) {
    if (!Array.isArray(rows) || rows.length === 0) return { ok: false, error: '需要 rows 数组' }
    const results = []
    for (const row of rows) {
      const result = await this.addCategory(row || {})
      results.push({
        ok: result.ok !== false,
        label: row?.label || '',
        no: result.category ? result.category.key : '',
        dir: result.category ? result.category.dir : '',
        icon: result.category ? result.category.icon : '',
        existed: result.existed === true,
        error: result.error,
      })
      if (result.ok === false) break
    }
    const failed = results.find(item => item.ok === false)
    return {
      ok: !failed,
      error: failed ? failed.error : undefined,
      created: results.filter(item => item.ok && !item.existed).length,
      skipped: results.filter(item => item.existed).length,
      rows: results,
      categories: this.categories,
    }
  }

  /**
   * Rename / re-icon / reorder a category **without touching its number**.
   * The number is the identity, so this is always safe: notes, links and IDs
   * keep working because they reference the number.
   */
  async updateCategory({ key, label, icon, order, keywords, dir } = {}) {
    const registry = await loadRegistry()
    const no = formatNo(key)
    const current = no ? registry.get(no) : null
    if (!current) return { ok: false, error: `分类编号不存在：${key}` }
    const next = {
      ...current,
      label: typeof label === 'string' && label.trim() ? normalizeProjectName(label) : current.label,
      icon: typeof icon === 'string' && icon.trim() ? icon.trim() : current.icon,
      order: Number.isFinite(order) ? order : current.order,
      keywords: Array.isArray(keywords) ? keywords.filter(k => typeof k === 'string') : current.keywords,
    }
    // Moving the folder is optional and only happens when explicitly asked.
    const wantedDir = String(dir || '').trim()
    if (wantedDir && wantedDir !== current.dir && SLUG_RE.test(wantedDir)) {
      const taken = [...registry.values()].some(item => item.dir === wantedDir)
      if (taken) return { ok: false, error: `文件夹已被占用：${wantedDir}` }
      await mkdir(join(WIKI_ROOT, wantedDir), { recursive: true })
      for (const article of this.articles.filter(item => item.category === no)) {
        try { await rename(articlePath(current.dir, article.slug), articlePath(wantedDir, article.slug)) } catch {}
      }
      next.dir = wantedDir
    }
    registry.set(no, next)
    await writeFile(join(WIKI_ROOT, REGISTRY_FILE), registryToJSON(registry, registry.retired, registry.retiredDirs), 'utf8')
    await this.reload()
    return { ok: true, category: this.categoryByKey(no), categories: this.categories }
  }

  /**
   * Move a category's slot to a new position by rewriting `order` for every
   * category. Numbers and folders never change, so this is pure presentation.
   */
  /**
   * Retire a category: its number goes into `_retired` and is never handed out
   * again, so no old reference can ever resolve to a different category.
   * The folder and its notes are kept unless `deleteNotes` is true.
   */
  /**
   * Retire a project.
   *
   * Safe by default: this only removes the registry entry and marks the number
   * as retired. The folder and every article in it stay on disk untouched, so
   * nothing is ever lost by accident. Moving the articles elsewhere first is
   * the caller's job (`wiki_update` per article), then the leftover folder can
   * be cleaned up by hand.
   */
  async removeCategory({ key } = {}) {
    const registry = await loadRegistry()
    const no = formatNo(key)
    const current = no ? registry.get(no) : null
    if (!current) return { ok: false, error: `项目编号不存在：${key}` }
    if (current.fallback) return { ok: false, error: '归档是兜底项目，不能删除' }
    const noteCount = this.articles.filter(item => item.category === no).length
    registry.delete(no)
    const retired = registry.retired || new Set()
    retired.add(no)
    registry.retired = retired
    // Remember the folder too, so a leftover directory is never re-adopted
    // under a fresh number — the slot stays retired for good.
    const retiredDirs = registry.retiredDirs || new Set()
    retiredDirs.add(current.dir)
    registry.retiredDirs = retiredDirs
    await writeFile(join(WIKI_ROOT, REGISTRY_FILE), registryToJSON(registry, retired, retiredDirs), 'utf8')
    await this.reload()
    return {
      ok: true,
      retired: no,
      keptFolder: true,
      // Tell the caller exactly what was left behind, so a non-empty project
      // can never be retired without someone noticing the articles are still there.
      remainingArticles: noteCount,
      keptDir: current.dir,
      categories: this.categories,
    }
  }

  async reorderCategories({ order } = {}) {
    if (!Array.isArray(order) || order.length === 0) return { ok: false, error: '需要按顺序给出分类编号数组' }
    const registry = await loadRegistry()
    // The fallback is pinned last by the comparator, so it is not part of the
    // caller's ordering. Ignore it here to keep `order` values meaningful.
    const movable = []
    let fallbackNo = ''
    for (const [no, item] of registry) {
      if (item.fallback) fallbackNo = no
      else movable.push(no)
    }
    let position = 10
    const seen = new Set()
    for (const raw of order) {
      const no = formatNo(raw)
      if (!no || seen.has(no) || no === fallbackNo) continue
      const item = registry.get(no)
      if (!item) continue
      seen.add(no)
      registry.set(no, { ...item, order: position })
      position += 10
    }
    // Anything the caller left out keeps a stable position after the named ones.
    for (const no of movable.sort()) {
      if (seen.has(no)) continue
      registry.set(no, { ...registry.get(no), order: position })
      position += 10
    }
    if (fallbackNo) {
      registry.set(fallbackNo, { ...registry.get(fallbackNo), order: position })
    }
    await writeFile(join(WIKI_ROOT, REGISTRY_FILE), registryToJSON(registry, registry.retired, registry.retiredDirs), 'utf8')
    await this.reload()
    return { ok: true, categories: this.categories }
  }

  async buildIndex() {
    await this.sync()
    const indexPath = join(WIKI_ROOT, 'index.md')
    try {
      const existing = await readFile(indexPath, 'utf8')
      if (existing.trim()) return { ok: false, error: 'index.md 已存在，保留原有索引；未覆盖' }
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error
    }
    const lines = ['# Wiki 索引', '', '> 由 Wiki 插件生成；条目按分类归档。', '']
    for (const category of this.categories) {
      const items = this.articles.filter(item => item.category === category.key)
      if (items.length === 0) continue
      lines.push(`## ${category.label}（${category.key} · ${category.dir}/）`, '')
      for (const item of items) {
        lines.push(`- [${item.title}](${category.dir}/${item.slug}.md)${item.tags.length ? ` — ${item.tags.join('、')}` : ''}`)
      }
      lines.push('')
    }
    await mkdir(WIKI_ROOT, { recursive: true })
    await writeFile(indexPath, lines.join('\n'), 'utf8')
    return { ok: true, path: indexPath.replace(/\\/g, '/'), total: this.articles.length }
  }

  async ping() {
    return { ok: true }
  }

  /* ---------------- icon library ---------------- */

  /** List every icon available to categories: uploaded files plus built-ins. */
  async listIcons() {
    await this.sync()
    const uploaded = Object.entries(this.icons || {}).map(([key, value]) => ({
      key,
      source: 'uploaded',
      viewBox: value.viewBox,
    }))
    const builtin = BUILTIN_ICON_KEYS.map(key => ({ key, source: 'builtin' }))
    return { ok: true, total: uploaded.length + builtin.length, icons: [...uploaded, ...builtin] }
  }

  /**
   * Upload one SVG icon. `key` doubles as the file name and the value a
   * category stores in its `icon` field, so it must be a safe short slug.
   */
  async saveIcon({ key, svg, overwrite = false } = {}) {
    const clean = String(key || '').trim().toLowerCase()
    if (!ICON_KEY_RE.test(clean)) {
      return { ok: false, error: '图标 key 只能用小写字母、数字、- 和 _，且不超过 40 字符' }
    }
    const parsed = parseSvgIcon(svg)
    if (parsed.error) return { ok: false, error: parsed.error }

    const dir = join(WIKI_ROOT, ICON_DIR)
    await mkdir(dir, { recursive: true })
    const file = join(dir, `${clean}.svg`)
    if (!overwrite) {
      try {
        await stat(file)
        return { ok: false, error: `图标 ${clean} 已存在；要替换请传 overwrite: true` }
      } catch {}
    }
    // Store the normalised document, not the raw upload: this is what was
    // validated, so what runs is exactly what was checked.
    const cleaned = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${parsed.viewBox}">${parsed.body}</svg>\n`
    await writeFile(file, cleaned, 'utf8')
    await this.reload()
    return { ok: true, key: clean, viewBox: parsed.viewBox, bytes: Buffer.byteLength(cleaned, 'utf8') }
  }

  /** Delete an uploaded icon. Categories still pointing at it fall back to folder. */
  async removeIcon({ key } = {}) {
    const clean = String(key || '').trim().toLowerCase()
    if (!ICON_KEY_RE.test(clean)) return { ok: false, error: '图标 key 不合法' }
    const file = join(WIKI_ROOT, ICON_DIR, `${clean}.svg`)
    try {
      await unlink(file)
    } catch (error) {
      if (error && error.code === 'ENOENT') return { ok: false, error: `图标 ${clean} 不存在` }
      throw error
    }
    await this.reload()
    return { ok: true, key: clean }
  }

  async refresh() {
    await this.sync()
    return { ok: true, total: this.articles.length }
  }

  async stat() {
    try {
      const info = await stat(WIKI_ROOT)
      return { ok: true, exists: info.isDirectory() }
    } catch {
      return { ok: true, exists: false }
    }
  }

  call(method, args = {}) {
    const table = {
      ping: () => this.ping(),
      stat: () => this.stat(),
      snapshot: async () => { await this.sync(); return this.snapshot() },
      list: () => this.list(args),
      get: () => this.get(args),
      search: () => this.search(args),
      setPinned: () => this.setPinned(args),
      save: () => this.save(args),
      update: () => this.update(args),
      remove: () => this.remove(args),
      addCategory: () => this.addCategory(args),
      addCategories: () => this.addCategories(args),
      listIcons: () => this.listIcons(),
      saveIcon: () => this.saveIcon(args),
      removeIcon: () => this.removeIcon(args),
      updateCategory: () => this.updateCategory(args),
      removeCategory: () => this.removeCategory(args),
      reorderCategories: () => this.reorderCategories(args),
      buildIndex: () => this.buildIndex(),
      refresh: () => this.refresh(),
    }
    const run = table[method]
    return run ? run().catch(error => ({ ok: false, error: String(error?.message || error) })) : Promise.resolve({ ok: false, error: `未知操作：${method}` })
  }
}

/* ------------------------------------------------------------------ */
/* Model-facing tools                                                  */
/* ------------------------------------------------------------------ */

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok'],
  properties: {
    ok: { type: 'boolean' },
    error: { type: 'string' },
    action: { type: 'string' },
    autoClassified: { type: 'boolean' },
    moved: { type: 'boolean' },
    total: { type: 'number' },
    path: { type: 'string' },
    id: { type: 'string' },
    article: { type: 'object' },
    category: { type: 'object' },
    articles: { type: 'array' },
    categories: { type: 'array' },
    icons: { type: 'array' },
    key: { type: 'string' },
    viewBox: { type: 'string' },
    bytes: { type: 'number' },
    created: { type: 'number' },
    skipped: { type: 'number' },
    existed: { type: 'boolean' },
    rows: { type: 'array' },
    order: { type: 'array' },
    retired: { type: 'string' },
    keptFolder: { type: 'boolean' },
    overwrite: { type: 'boolean' },
    remainingArticles: { type: 'number' },
    keptDir: { type: 'string' },
    title: { type: 'string' },
    deleted: { type: 'boolean' },
    pinned: { type: 'boolean' },
    // `search` echoes the normalised query back. Without this declaration the
    // strict output schema rejects the result, so the call fails after it has
    // already done the work.
    query: { type: 'string' },
    exists: { type: 'boolean' },
  },
}

function render(name, value) {
  return [{ type: 'text', text: `${name}完成：${JSON.stringify(value)}` }]
}

function registerTools(ctx, wiki) {
  /**
   * Compile an author-facing parameter table into real JSON Schema.
   *
   * `ctx.tools.register()` does not compile `parameters` — it stores whatever
   * it is handed, and the provider serializer copies that value straight into
   * `input_schema`. A flat `{ name: {type, required, description} }` table is
   * therefore NOT valid JSON Schema, and a strict gateway rejects the whole
   * request with 400 / 11133 before the model ever runs. It only takes one bad
   * tool in the list to poison every turn, so the conversion happens here once
   * instead of being hand-written into all fifteen definitions.
   *
   * Also rejects incompatible keys early: a typo here silently breaks every
   * conversation, which is much harder to trace than a startup error.
   */
  const ANNOTATIONS = ['description', 'title', 'default', 'examples']
  const compileProperty = (name, spec) => {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      throw new Error(`tool parameter "${name}" must be an object`)
    }
    const out = {}
    for (const key of Object.keys(spec)) {
      if (key === 'required') continue
      if (!['type', 'items', 'properties', 'additionalProperties', 'enum', 'const', ...ANNOTATIONS].includes(key)) {
        throw new Error(`tool parameter "${name}" has unsupported key "${key}"`)
      }
      out[key] = spec[key]
    }
    if (spec.type === 'object') {
      out.additionalProperties = spec.additionalProperties !== false
      if (spec.properties) {
        out.properties = compileProperties(spec.properties)
        out.required = Object.entries(spec.properties).filter(([, v]) => v?.required === true).map(([k]) => k)
        if (out.required.length === 0) delete out.required
        for (const value of Object.values(out.properties)) delete value.required
      }
    }
    if (spec.type === 'array' && spec.items) {
      out.items = compileProperty(`${name}[]`, spec.items)
      if (out.items.type === 'object') out.items.additionalProperties = spec.items.additionalProperties !== false
    }
    return out
  }
  const compileProperties = (properties) => {
    const out = {}
    for (const [name, spec] of Object.entries(properties)) out[name] = compileProperty(name, spec)
    // `required: true` lives on the property in the author table, but JSON
    // Schema keeps it as a sibling array on the containing object. Strip it
    // from the child so no provider sees an unknown keyword.
    return out
  }
  const compileParameters = (parameters) => {
    const properties = compileProperties(parameters || {})
    const required = Object.entries(parameters || {})
      .filter(([, spec]) => spec?.required === true)
      .map(([name]) => name)
    return {
      type: 'object',
      properties,
      ...(required.length === 0 ? {} : { required }),
    }
  }

  const define = (tool) => ctx.tools.register({
    ...tool,
    parameters: compileParameters(tool.parameters),
    host: 'independent',
    output: { schema: OUTPUT_SCHEMA, render },
  })

  define({
    name: 'wiki_save',
    description: '保存一篇 Markdown 文章到 Wiki。用 project 指定项目（编号或名字）；不传则按关键词自动归类，匹配不到落归档。同项目同名文章会追加内容并合并标签，不覆盖。',
    parameters: {
      title: { type: 'string', description: '条目标题；留空则取正文首个 # 标题' },
      content: { type: 'string', required: true, description: '知识正文，Markdown' },
      project: { type: 'string', description: '项目编号或名字，如 "03" 或「网络」；留空自动归类' },
      category: { type: 'string', description: 'project 的别名，二选一即可；两者都传时以 project 为准' },
      tags: { type: 'array', items: { type: 'string' }, description: '可选标签' },
      slug: { type: 'string', description: '可选文件名；留空按标题生成' },
    },
    execute: (args) => wiki.save({ ...args, category: args.project || args.category }),
  })

  define({
    name: 'wiki_list',
    description: '列出 Wiki 的项目与文章，可按项目编号或关键词筛选。每个项目返回 no（编号）、label（名字）、icon（图标）、dir（文件夹）。',
    parameters: {
      project: { type: 'string', description: '项目编号，如 "01"；留空列出全部' },
      category: { type: 'string', description: 'project 的别名' },
      query: { type: 'string', description: '按标题、标签或正文筛选' },
    },
    execute: (args) => wiki.list({ ...args, category: args.project || args.category }),
  })

  define({
    name: 'wiki_get',
    description: '读取一篇文章全文。',
    parameters: {
      id: { type: 'string', required: true, description: '条目 ID，格式 编号/文件名，如 "01/reinstall-debian13"' },
    },
    execute: (args) => wiki.get(args || {}),
  })

  define({
    name: 'wiki_update',
    description: '修改一篇文章：改标题、正文、标签，或把它移到另一个项目（传 project）。项目用编号指定。',
    parameters: {
      id: { type: 'string', required: true, description: '文章 ID，格式 编号/文件名，如 "03/xxx"' },
        title: { type: 'string', description: '新标题' },
        content: { type: 'string', description: '新正文' },
        project: { type: 'string', description: '移到哪个项目（编号）' },
        category: { type: 'string', description: 'project 的别名' },
        tags: { type: 'array', items: { type: 'string' }, description: '新标签' },
        pinned: { type: 'boolean', description: '是否置顶（true 置顶，false 取消；不传保持原状）' },
      },
      execute: (args) => wiki.update({ ...args, category: args.project || args.category }),
    })

  define({
    name: 'wiki_remove',
    description: '删除一篇文章（文件会被真正删掉，不可恢复）。删除前先用 wiki_get 确认内容。',
    parameters: {
      id: { type: 'string', required: true, description: '文章 ID，格式 编号/文件名，如 "03/xxx"' },
    },
    execute: (args) => wiki.remove(args || {}),
  })

  define({
    name: 'wiki_search',
    description: '全文搜索 Wiki 的文章：搜标题、标签和正文。返回命中的文章、命中位置（title/tags/body）和正文片段，用来快速找内容而不必逐篇读。',
    parameters: {
      query: { type: 'string', required: true, description: '搜索词' },
      project: { type: 'string', description: '限定在某个项目内搜索（编号），可选' },
      limit: { type: 'number', description: '最多返回几条，默认 30' },
    },
    execute: (args) => wiki.search(args || {}),
  })

  define({
    name: 'wiki_pin',
    description: '把一篇文章置顶或取消置顶。置顶的文章排在所属项目最前面，其余文章按创建时间从新到旧排列。',
    parameters: {
      id: { type: 'string', required: true, description: '文章 ID，格式 编号/文件名，如 "03/xxx"' },
      pinned: { type: 'boolean', description: 'true 置顶，false 取消置顶，默认 true' },
    },
    execute: (args) => wiki.setPinned({ id: args?.id, pinned: args?.pinned !== false }),
  })

  define({
    name: 'wiki_category_add',
    description: '新建一个项目（主页卡片）。自动分配永久编号；图标可用内置 key、已上传图标 key 或单个 emoji。返回的 category.key 是项目编号。',
    parameters: {
      label: { type: 'string', required: true, description: '显示名称，如「网络」；可随时改名，不影响编号' },
      icon: { type: 'string', description: '图标 key：debian/github/docker/ubuntu/node/python/windows/network/database/cloud/tool/bulb/cube/chart/archive/book/folder；也可传单个 emoji；不传则按编号自动分配一个默认图标' },
      order: { type: 'number', description: '排序，越小越靠前；调整排序不影响编号' },
      keywords: { type: 'array', items: { type: 'string' }, description: '自动归类用的关键词，如 ["debian","dpkg","apt","trixie"]' },
    },
    execute: (args) => wiki.addCategory(args || {}),
  })

  define({
    name: 'wiki_category_update',
    description: '修改项目的名字、图标或排序。用编号指定项目；编号不变，改名/换图标/调序都不影响已归属的文章。',
    parameters: {
      key: { type: 'string', required: true, description: '项目编号，如 "03"' },
      label: { type: 'string', description: '新名称' },
      icon: { type: 'string', description: '新图标 key 或单个 emoji' },
      order: { type: 'number', description: '新排序值，越小越靠前' },
      keywords: { type: 'array', items: { type: 'string' }, description: '新的自动归类关键词' },
    },
    execute: (args) => wiki.updateCategory(args || {}),
  })

  define({
    name: 'wiki_category_reorder',
    description: '调整项目在主页的显示顺序。传入项目编号数组，按数组顺序排列；未列出的项目保持原有相对顺序排在后面。归档永远固定在最后，不需要也不允许出现在数组里。编号本身不受影响。',
    parameters: {
      order: {
        type: 'array',
        items: { type: 'string' },
        required: true,
        description: '项目编号数组，从前往后，如 ["03","01","04"]；不用写归档',
      },
    },
    execute: (args) => wiki.reorderCategories(args || {}),
  })

  define({
    name: 'wiki_category_remove',
    description: '删除一个项目。只注销项目登记并作废其编号，不会删除文件夹和里面的文章，返回里 remainingArticles 会告诉你还剩几篇。删除前如需保留文章，先用 wiki_update 把它们移到别的项目。归档不能删除。',
    parameters: {
      key: { type: 'string', required: true, description: '项目编号，如 "04"' },
    },
    execute: (args) => wiki.removeCategory(args || {}),
  })

  define({
    name: 'wiki_category_table',
    description: '批量新建项目（一张表一次建好）。按表格顺序分配编号；同名项目自动跳过，可重复调用。',
    parameters: {
      rows: {
        type: 'array',
        required: true,
        description: '项目表，每行一个项目',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', description: '项目名字（必填），如「网络」' },
            icon: { type: 'string', description: '图标 key 或 emoji；不填按编号自动分配' },
            keywords: { type: 'array', items: { type: 'string' }, description: '自动归类关键词' },
            dir: { type: 'string', description: '文件夹名；不填按名称生成' },
          },
        },
      },
    },
    execute: (args) => wiki.addCategories(args || {}),
  })

  define({
    name: 'wiki_icon_list',
    description: '列出可用图标：内置 17 个 + 已上传的 SVG。建项目或换图标前先查，避免重复上传。',
    parameters: {},
    execute: () => wiki.listIcons(),
  })

  define({
    name: 'wiki_icon_upload',
    description: '上传一个 SVG 图标到图标库。返回的 key 可直接作为项目的 icon 值。要求：纯 SVG、有 viewBox、≤64KB，不能含 script/on* 事件/foreignObject/外部引用。同 key 已存在需传 overwrite:true。',
    parameters: {
      key: { type: 'string', required: true, description: '图标 key（小写字母/数字/-/_），同时是文件名，如 nginx、redis' },
      svg: { type: 'string', required: true, description: 'SVG 文件全文' },
      overwrite: { type: 'boolean', description: '已存在时是否覆盖，默认 false' },
    },
    execute: (args) => wiki.saveIcon(args || {}),
  })

  define({
    name: 'wiki_icon_remove',
    description: '删除已上传的图标。仍在用它的项目会自动回落到 folder 图标。',
    parameters: {
      key: { type: 'string', required: true, description: '图标 key' },
    },
    execute: (args) => wiki.removeIcon(args || {}),
  })
}

/**
 * Panel ↔ Host bridge, on the Web server every bundle already shares.
 *
 * `ctx.webServer.register({ kind: 'exact', path, auth: 'anonymous', handler })`
 * is the documented route API (`@deepseek-ai/dsh-host-webserver`), and it is
 * what published plugins use. It speaks raw `node:http` req/res — not `fetch`
 * Request/Response — so the handler writes the response itself.
 *
 * `auth: 'anonymous'` is correct here because the route only ever serves the
 * panel on the same origin, and the data it exposes is the local user's own
 * notes. The browser cannot reach it cross-origin: the route answers no CORS
 * headers, and cross-origin reads are blocked by the browser.
 */
function sendJson(res, value, status = 200) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  })
  res.end(body)
}

function readJsonBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch { reject(new Error('请求体不是合法 JSON')) }
    })
    req.on('error', reject)
  })
}

function registerBridge(ctx, wiki) {
  const server = ctx.get('webServer') || ctx.webServer
  if (!server?.register) return false

  const handler = async (req, res) => {
    try {
      if (req.method === 'GET') {
        await wiki.ready
        // The panel polls this route every couple of seconds to stay in sync.
        // `snapshot()` only serialises whatever the service already holds, so
        // without this `sync()` the poll returns the same stale copy forever
        // and on-disk edits (new articles, replaced icons) never appear.
        await wiki.sync()
        return sendJson(res, wiki.snapshot())
      }
      if (req.method !== 'POST') return sendJson(res, { ok: false, error: '不支持的方法' }, 405)
      let payload = {}
      try { payload = await readJsonBody(req) }
      catch (error) { return sendJson(res, { ok: false, error: String(error.message || error) }, 400) }
      const method = typeof payload?.method === 'string' ? payload.method : ''
      if (!method) return sendJson(res, { ok: false, error: '缺少 method' }, 400)
      return sendJson(res, await wiki.call(method, payload.args || {}))
    } catch (error) {
      return sendJson(res, { ok: false, error: String(error?.message || error) }, 500)
    }
  }

  ctx.effect(() => {
    const dispose = server.register({
      kind: 'exact',
      path: '/api/wiki',
      auth: 'anonymous',
      handler,
    })
    return () => { try { Promise.resolve(dispose()).catch(() => {}) } catch {} }
  }, 'wiki: HTTP bridge')
  return true
}

/* ------------------------------------------------------------------ */

export const inject = ['tools', 'webServer']

export function apply(ctx, config) {
  // Resolve the notes directory now that the plugin config is available.
  WIKI_ROOT = resolveWikiRoot(config)
  const wiki = new WikiService(config)
  ctx.provide('wikiService', wiki)
  registerTools(ctx, wiki)
  registerBridge(ctx, wiki)
  ctx.effect(() => () => { wiki.ready.catch(() => {}) }, 'wiki: teardown')

  // Tell the browser side to re-fetch this plugin's client bundle. Without
  // this the panel keeps running the copy it loaded at page start, so edits to
  // client.js never appear until the whole app restarts.
  ctx.effect(() => {
    const cm = ctx.get('clientModules')
    if (cm && typeof cm.rebuilt === 'function') cm.rebuilt('@local/wiki')
  }, 'wiki: client reload')
}
