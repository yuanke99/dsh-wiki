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
 *   - the agent tools (save / list / get / search / category / icon)
 *   - the same-origin /api/wiki bridge used by the sidebar panel
 */
import { createHash, randomUUID } from 'node:crypto'
import { watch as fsWatch, constants as fsConstants } from 'node:fs'
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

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

const SLUG_RE = /^[^\\/:*?"<>|\u0000-\u001f][^\\/:*?"<>|\u0000-\u001f]{0,119}$/
const RESERVED_FILES = new Set(['index.md', 'overview.md', 'categories.json'])

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/** True when a filename (incl. `.md`) is one the wiki lists and never ignores. */
function isArticleFileName(name) {
  if (typeof name !== 'string' || name.startsWith('.') || !name.toLowerCase().endsWith('.md')) return false
  if (RESERVED_FILES.has(name.toLowerCase())) return false
  const slug = name.slice(0, -3)
  return SLUG_RE.test(slug) && !WINDOWS_RESERVED_NAME.test(slug)
}

/** True when a slug (without `.md`) may be written as a visible article. */
function isArticleSlug(slug) {
  return typeof slug === 'string' && !slug.startsWith('.') && SLUG_RE.test(slug) && !WINDOWS_RESERVED_NAME.test(slug) && !RESERVED_FILES.has(`${slug.toLowerCase()}.md`)
}

/**
 * Single validity rule for a category FOLDER name (`category.dir`).
 * Separate from article SLUG_RE: a folder must never be `.`, `..`, dot-hidden,
 * `_icons`, a Windows device name (incl. `con.notes`), or end with dot/space.
 */
function isValidCategoryDir(name) {
  if (typeof name !== 'string') return false
  if (!name || name.length > 80) return false
  if (name !== name.trim()) return false // reject leading AND trailing whitespace (stored dir is trimmed)
  if (name === '.' || name === '..') return false
  if (name.startsWith('.')) return false
  if (name === ICON_DIR) return false
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name)) return false
  if (name.endsWith('.')) return false
  if (WINDOWS_RESERVED_NAME.test(name)) return false
  return true
}

/** Lexical containment check: resolved folder must stay strictly inside `root`. */
function safeCategoryDirPath(root, dir) {
  if (!isValidCategoryDir(dir)) return null
  const base = resolve(root)
  const target = resolve(base, dir)
  if (target === base) return null
  const rel = relative(base, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  return target
}

/**
 * Async boundary check: reject ANY reparse point (symlink OR Windows NTFS junction —
 * `lstat().isSymbolicLink()` returns false for NTFS junctions) and verify via
 * `realpath` that the directory really sits at its lexical position under `root`.
 * A missing directory is allowed (callers mkdir before writing). Returns the folder path.
 */
async function assertRealCategoryDir(root, dir) {
  const folder = safeCategoryDirPath(root, dir)
  if (!folder) throw new Error(`非法分类目录：${String(dir)}`)
  // `root` is already canonical realpath (set once in WikiService.initState), so `resolve(root, dir)`
  // uses ONE single base (no second realpath(resolve(root)) basis that diverges under symlink roots).
  const lexicalReal = resolve(root, dir)
  try {
    const st = await lstat(lexicalReal)
    if (st.isSymbolicLink()) throw new Error(`分类目录是符号链接，拒绝访问：${dir}`)
    if (!st.isDirectory()) throw new Error(`分类路径不是目录：${dir}`)
    const realDir = await realpath(lexicalReal)
    if (realDir.toLowerCase() !== lexicalReal.toLowerCase()) {
      throw new Error(`分类目录是联接点/重解析点（拒绝穿透根目录）：${dir}`)
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') return folder
    throw error
  }
  return folder
}

/**
 * THE single directory boundary helper for writers (inside `_writeLock`):
 *  1. reject lexical traversal / reserved names;
 *  2. `mkdir(recursive: true)` if `create` is true;
 *  3. ONE `assertRealCategoryDir` realpath/junction check AFTER mkdir.
 * Never "check -> mkdir -> check again -> check again before write".
 */
async function ensureWritableCategoryDir(root, dir, { create = true } = {}) {
  const folder = safeCategoryDirPath(root, dir)
  if (!folder) throw new Error(`非法分类目录：${String(dir)}`)
  if (create) await mkdir(folder, { recursive: true })
  await assertRealCategoryDir(root, dir)
  return folder
}

/** List `.md` file names inside one verified category directory (readdir once). */
async function listCategoryMarkdownFiles(root, dir) {
  await assertRealCategoryDir(root, dir)
  try {
    const entries = await readdir(safeCategoryDirPath(root, dir), { withFileTypes: true })
    return entries.filter(e => e.isFile() && isArticleFileName(e.name)).map(e => e.name)
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw error
  }
}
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
/** Largest note the bridge will accept, in bytes. */
const MAX_FILE_BYTES = 2 * 1024 * 1024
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
 * Notes with no usable date have `stamp = 0`, so in descending `stamp` order they
 * naturally sink to the bottom; ties break by title for a stable ordering.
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
 *   - `dir` is where the Markdown lives — it is stable once assigned (never
 *     reuse a retired folder). Renaming `dir` in `categories.json` without moving
 *     the folder on disk leaves files in the old folder (callers move files on disk
 *     or create folders deliberately); when `dir` does change on both registry and
 *     disk, `reconcileLocked` re-reads the new folder and DTOs derive `categoryDir`/`path` from it.
 *   - `order` controls display position and can be reshuffled freely.
 *
 * Adding a category = take the next free number. Nothing else shifts.
 */
const FALLBACK_DIR = 'archive'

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
    .replace(/\.md$/i, '')
    .replace(/^[.\-\s]+|[.\-\s]+$/g, '')
  if (readable.length >= 2) return readable.slice(0, 80).replace(/^[.\-]+|[.\-]+$/g, '') || 'note'
  const ascii = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (ascii.length >= 3) return ascii.slice(0, 64)
  return `note-${fnv1aHex(String(title || 'note'))}`
}

/** Small FNV-1a hex helper shared by slug fallbacks. */
function fnv1aHex(str) {
  let hash = 2166136261
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

/**
 * Pure, loop-free `slug -> valid isArticleSlug` derivation (one pass, guaranteed to terminate).
 * Handles leading dots, `.md` suffixes, Windows reserved device names (prefix `note-` so appending
 * `-N` can never re-match `^con\.` etc.) and `index`/`overview` names without any retry loop.
 */
function normalizeAutoSlug(title) {
  const raw = slugify(title)
  // Fold trailing `.md` segment produced by title text (e.g. `foo.md` trimmed to `foo` already, but handle edge cuts)
  let base = raw.replace(/^\.+/, '').replace(/\.md$/i, '').replace(/[. ]+$/, '') || `note-${fnv1aHex(String(title || 'note'))}`
  if (WINDOWS_RESERVED_NAME.test(base)) base = `note-${base}`.slice(0, 74)
  // Reserved filenames `index` / `overview`: append `-note` once (their `-1` form is also valid, deterministic)
  if (RESERVED_FILES.has(`${base.toLowerCase()}.md`)) base = `${base}-note`
  return base
}

/**
 * Score every category against the text and take the best one, so the winner is
 * decided by relevance rather than by category order. A title hit scores far
 * higher than a passing mention in the body, and ASCII keywords match on word
 * boundaries — "api" does not hit inside "rapid", "go" not inside "algorithm".
 * Nothing scores → the category marked `fallback` (归档); no fallback → "1".
 */
function classify(title, body, categories) {
  const text = `${title || ''}\n${stripFencedCode(body)}`.toLowerCase()
  const titleLower = String(title || '').toLowerCase()
  let best = null
  let bestScore = 0
  for (const category of categories) {
    if (category.fallback) continue
    const needles = [...(category.keywords || []), category.label]
      .map(item => String(item || '').trim().toLowerCase())
      .filter(item => item.length >= 2)
    let score = 0
    for (const needle of needles) {
      // A title hit is worth far more than a passing mention in the body.
      const inTitle = titleLower.includes(needle)
      const inBody = text.includes(needle)
      if (!inBody) continue
      // Word boundary only applies to ASCII needles; CJK has no word breaks.
      if (/^[\x00-\x7f]+$/.test(needle)) {
        const re = new RegExp(`(^|[^a-z0-9_])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9_]|$)`)
        if (!re.test(text)) continue
      }
      score += inTitle ? 10 : 1
    }
    if (score > bestScore) {
      bestScore = score
      best = category.key
    }
  }
  if (best) return best
  const fallback = categories.find(item => item.fallback)
  return fallback ? fallback.key : '1'
}

/**
 * Single Markdown fence walker (``` and ~~~, >=3 chars, close must use same
 * marker with length >= opener and nothing after it). Returns non-code lines.
 */
function stripFencedCode(markdown) {
  let fence = null
  const kept = []
  for (const line of String(markdown || '').split(/\r?\n/)) {
    const open = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/)
    if (fence) {
      if (open && open[1][0] === fence.ch && open[1].length >= fence.len && !open[2].trim()) fence = null
      continue
    }
    if (open) { fence = { ch: open[1][0], len: open[1].length }; continue }
    kept.push(line)
  }
  return kept.join('\n')
}

function titleOf(markdown, fallback) {
  for (const line of stripFencedCode(markdown).split('\n')) {
    const match = line.match(/^\s{0,3}#\s+(.+?)\s*#*\s*$/)
    if (match) return match[1].trim().slice(0, 120)
  }
  return fallback
}

function summarize(body, max = 180) {
  const plain = stripFencedCode(body)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*#+\s+/gm, '')
    .replace(/[`*_>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? `${plain.slice(0, max)}…` : plain
}

/**
 * Split raw frontmatter inner lines into `{ key, lines, headerVal }` blocks:
 * each unindented `key: ...` header starts a new block together with ALL lines
 * following it (indented continuations, list items, comments, blank lines) up to
 * the next unindented `key:` line. Non-key leading lines before the first header
 * return `null` (caller treats the block as plain Markdown body, not frontmatter).
 */
function splitFmBlocks(lines) {
  const blocks = [];
  let cur = null;
  let sawHeader = false;
  for (const line of lines) {
    const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (m) {
      sawHeader = true;
      cur = { key: m[1], headerVal: m[2].trim(), lines: [line] };
      blocks.push(cur);
      continue;
    }
    if (!cur) {
      // Allow leading blank lines / `# comment` lines before the first key.
      if (!line.trim() || /^\s*#/.test(line)) { blocks.push({ key: '', headerVal: '', lines: [line] }); continue; }
      return null; // non-indented prose before any key => not frontmatter
    }
    // Inside a block: non-indented non-comment text is NOT a YAML continuation.
    if (line.trim() && !/^[ \t]/.test(line) && !/^\s*#/.test(line)) return null;
    cur.lines.push(line);
  }
  return sawHeader ? blocks : null;
}

/**
 * Evaluate one frontmatter key block into a JS value (`string`, or `string[]`
 * for tags/flow/block lists). `tags` always returns a string array.
 */
function valueOfFmBlock(block) {
  const key = block.key;
  const raw = block.headerVal;
  if (/^[|>][+-]?$/.test(raw)) {
    // Block scalar (`|`, `>-`, etc.): take indented content lines only, strip
    // their common indentation, never include the `|` marker itself.
    const contentLines = block.lines.slice(1).filter((l) => l.trim());
    const indent = contentLines.length
      ? Math.min(...contentLines.map((l) => (/^[ \t]*/.exec(l) || [''])[0].length))
      : 0;
    const text = block.lines.slice(1).map((l) => (l.trim() ? l.slice(Math.min(l.length, indent)) : '')).join('\n').replace(/\n+$/, '');
    return key === 'tags' ? text.split('\n').map((t) => t.trim()).filter(Boolean) : text;
  }
  if (!raw) {
    // Multi-line block sequence (`tags:\n  - a\n  - b`): collect `- item` lines.
    const items = [];
    for (const l of block.lines.slice(1)) {
      const im = /^\s*-\s+(.*)$/.exec(l);
      if (im) items.push(unquote(im[1]));
    }
    if (items.length || key === 'tags') return items.filter(Boolean);
    return '';
  }
  if (key === 'tags') return splitTagList(raw);
  // Non-tags list (`aliases: [a, b]` or `- item` list): expose array when list syntax present.
  if (raw.startsWith('[') && raw.endsWith(']')) return splitTagList(raw);
  return unquote(raw);
}

/**
 * Parse leading YAML-like frontmatter. Recognises single-line `key: value`,
 * flow lists `[...]`, multi-line `  - item` lists, and `|`/`>` block scalars, while
 * rejecting a note body that merely starts with a `---` horizontal rule.
 */
function parseFrontmatter(markdown) {
  const text = String(markdown || '').replace(/^\uFEFF/, '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { meta: {}, body: text.trim(), fmLines: [] };
  const lines = match[1].split(/\r?\n/);
  const blocks = splitFmBlocks(lines);
  if (!blocks) return { meta: {}, body: text.trim(), fmLines: [] };
  const meta = {};
  for (const b of blocks) {
    if (!b.key) continue;
    meta[b.key] = valueOfFmBlock(b);
  }
  return { meta, body: text.slice(match[0].length).trim(), fmLines: lines };
}

/** Strip one surrounding quote pair, then undo `\\` / `\"` exactly once. */
function unquote(raw) {
  const trimmed = String(raw || '').trim()
  const inner = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1)
    : trimmed
  return inner.replace(/\\(["\\])/g, '$1')
}

/** Escape a value for a double-quoted frontmatter field (`\` first, then `"`). */
function quote(value) {
  return `"${String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ')}"`
}

/**
 * Split a `tags: ["a", "b"]` value on commas outside quotes while tracking quote
 * state, so `["a,b", "c"]` stays two tags.
 */
function splitTagList(raw) {
  const text = String(raw || '').trim().replace(/^\[/, '').replace(/\]$/, '')
  const parts = []
  let current = ''
  let quoted = false
  let escaped = false
  for (const ch of text) {
    if (escaped) { current += ch; escaped = false; continue }
    if (ch === '\\') { current += ch; escaped = true; continue }
    if (ch === '"') { quoted = !quoted; current += ch; continue }
    if (ch === ',' && !quoted) { parts.push(current); current = ''; continue }
    current += ch
  }
  parts.push(current)
  return parts.map(t => unquote(t)).filter(Boolean)
}

const MANAGED_FM_KEYS = new Set(['title', 'category', 'tags', 'created', 'pinned'])

/**
 * Build frontmatter, preserving every non-managed line (unknown keys such as
 * `aliases`/`author`/`date`, comments, blank lines) from `priorFmLines` verbatim.
 * Only `title`, `category`, `tags`, `created` and `pinned` are plugin-managed.
 */
function frontmatter(title, category, tags, created, pinned, priorFmLines) {
  const list = normalizeTags(tags).map(t => quote(t.trim()))
  const managedLines = {
    title: `title: ${quote(title || '未命名')}`,
    category: `category: ${category}`,
    tags: `tags: [${list.join(', ')}]`,
    created: `created: ${quote(created || new Date().toISOString())}`,
  }
  const bodyLines = []
  const priorBlocks = Array.isArray(priorFmLines) && priorFmLines.length ? splitFmBlocks(priorFmLines) : null
  if (priorBlocks) {
    const emitted = new Set()
    for (const block of priorBlocks) {
      if (!block.key || !MANAGED_FM_KEYS.has(block.key)) {
        // Unknown key block OR standalone comment/blank segment: keep verbatim.
        bodyLines.push(...block.lines)
        continue
      }
      const k = block.key
      if (emitted.has(k)) continue
      emitted.add(k)
      if (k === 'pinned') { if (pinned) bodyLines.push('pinned: true'); continue }
      bodyLines.push(managedLines[k])
    }
    for (const k of ['title', 'category', 'tags', 'created']) {
      if (!emitted.has(k)) bodyLines.push(managedLines[k])
    }
    if (pinned && !emitted.has('pinned')) bodyLines.push('pinned: true')
  } else {
    bodyLines.push(managedLines.title, managedLines.category, managedLines.tags, managedLines.created)
    if (pinned) bodyLines.push('pinned: true')
  }
  return ['---', ...bodyLines, '---', ''].join('\n')
}

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

function articlePath(root, dir, slug) {
  const folder = safeCategoryDirPath(root, dir)
  if (!folder) throw new Error(`非法分类目录：${String(dir)}`)
  return join(folder, `${slug}.md`)
}

/** Single tag normalisation shared by save/update/frontmatter/responses. */
function normalizeTags(tags) {
  if (!Array.isArray(tags)) return []
  const out = []
  for (const item of tags) {
    if (typeof item !== 'string') continue
    const t = item.trim()
    if (!t || out.some(existing => existing.toLowerCase() === t.toLowerCase())) continue
    out.push(t)
    if (out.length >= 12) break
  }
  return out
}

/**
 * Resolve an article id (`<key>/<slug>`): EXACT id first, so slugs that end in
 * `.md` (`01/notes.md`) work; only strip a trailing `.md` when exact misses.
 */
function matchArticleById(articles, rawId) {
  const trimmed = String(rawId || '').trim().replace(/^\/+/, '')
  if (!trimmed) return null
  return articles.find(item => item.id === trimmed)
    || articles.find(item => item.id === trimmed.replace(/\.md$/i, ''))
    || null
}

/**
 * Internal cached article record (NEVER sent to clients verbatim):
 * includes write-back metadata (`fmLines`, `createdRaw`) and sort `stamp`, and
 * derives `categoryDir` from its owning category at read/projection time.
 * `path` is NOT stored on the object — it is derived via `articlePath(root, category.dir, slug)`.
 */
function toArticle(category, slug, raw, fileStat) {
  const { meta, body, fmLines } = parseFrontmatter(raw)
  const rawDate = meta.created || meta.updated || meta.date || ''
  const parsed = rawDate ? new Date(rawDate) : null
  const birth = fileStat && fileStat.birthtime ? new Date(fileStat.birthtime) : null
  const born = birth && !Number.isNaN(birth.getTime()) && birth.getFullYear() > 1980 ? birth : null
  const fallback = born || (fileStat && fileStat.mtime ? new Date(fileStat.mtime) : null)
  const asDate = parsed && !Number.isNaN(parsed.getTime()) ? parsed : fallback
  const date = asDate && !Number.isNaN(asDate.getTime())
    ? `${asDate.getFullYear()}-${String(asDate.getMonth() + 1).padStart(2, '0')}-${String(asDate.getDate()).padStart(2, '0')}`
    : ''
  const stamp = asDate && !Number.isNaN(asDate.getTime()) ? asDate.getTime() : 0
  return {
    id: `${category.key}/${slug}`,
    category: category.key,
    slug,
    title: meta.title || titleOf(body, slug),
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    summary: summarize(body),
    body,
    updatedAt: fileStat && fileStat.mtime ? new Date(fileStat.mtime).toISOString() : '',
    date,
    rev: createHash('sha1').update(raw).digest('hex').slice(0, 16),
    pinned: String(meta.pinned || '').toLowerCase() === 'true',
    // --- private write-back / sort fields below (never in public DTOs) ---
    createdRaw: String(meta.created || ''),
    fmLines,
    stamp,
  }
}

const SNAPSHOT_ARTICLE_FIELDS = ['id', 'category', 'categoryLabel', 'slug', 'title', 'tags', 'summary', 'date', 'pinned', 'rev', 'updatedAt']

/**
 * Whitelist DTO for panel snapshot (excludes body & write-back internals).
 * `categoryLabel` is DERIVED at projection time from the owning category, never stored on `article`.
 */
function toSnapshotArticleDTO(article, categoryLabel = '') {
  const out = {}
  for (const k of SNAPSHOT_ARTICLE_FIELDS) out[k] = k === 'categoryLabel' ? categoryLabel : (k === 'tags' ? [...article.tags] : article[k])
  return out
}

/** Whitelist DTO for `wiki_list` / `list()` / `snapshot()`: full display metadata + `categoryDir`/`path`, NO `body` or write-back internals. */
function toListArticleDTO(article, category, root) {
  const dir = category ? category.dir : ''
  return {
    ...toSnapshotArticleDTO(article, category ? category.label : ''),
    categoryDir: dir,
    path: dir ? articlePath(root, dir, article.slug).replace(/\\/g, '/') : '',
  }
}

/** Full public DTO for `wiki_get` (whitelist metadata + body; never fmLines/stamp/createdRaw). */
function toFullArticleDTO(article, category, root) {
  const dir = category ? category.dir : ''
  return {
    ...toSnapshotArticleDTO(article, category ? category.label : ''),
    categoryDir: dir,
    path: dir ? articlePath(root, dir, article.slug).replace(/\\/g, '/') : '',
    body: String(article.body || ''),
  }
}

/**
 * Read one article from disk. Pass `knownFileName` (exact entry from a recent
 * `readdir`) when the caller already listed the folder — avoids O(N²) readdir.
 */
async function readArticle(root, category, slug, knownFileName = '') {
  try {
    if (!isArticleSlug(slug)) return null
    await assertRealCategoryDir(root, category.dir)
    const folderPath = safeCategoryDirPath(root, category.dir)
    let realSlug = slug
    if (knownFileName) {
      if (isArticleFileName(knownFileName) && knownFileName.slice(0, -3).toLowerCase() === slug.toLowerCase()) {
        realSlug = knownFileName.slice(0, -3)
      }
    } else if (folderPath) {
      try {
        const names = await readdir(folderPath)
        const found = names.find((n) => isArticleFileName(n) && n.slice(0, -3).toLowerCase() === slug.toLowerCase())
        if (found) realSlug = found.slice(0, -3)
      } catch (error) {
        if (error && error.code !== 'ENOENT') throw error
      }
    }
    const file = articlePath(root, category.dir, realSlug)
    const [rawText, info] = await Promise.all([readFile(file, 'utf8'), stat(file)])
    const raw = rawText.replace(/^\uFEFF/, '')
    return raw.trim() ? toArticle(category, realSlug, raw, info) : null
  } catch (error) {
    if (error && (error.code === 'ENOENT' || /符号链接|联接点|重解析点|非法分类目录/.test(String(error.message || '')))) return null
    throw error
  }
}

/** Folders directly under the wiki root — where notes physically live (`root` is canonical realpath). */
async function folderKeys(root) {
  try {
    const entries = await readdir(root, { withFileTypes: true })
    const out = []
    for (const entry of entries) {
      // `entry.isDirectory()` is false for symlinks, but true on Windows junction Dirents on some
      // Node versions: check `lstat` + `realpath` equals lexical `resolve(root, name)` (since `root`
      // itself is already realpath-canonical, any mismatch proves this child is a junction/reparse point).
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === ICON_DIR || !isValidCategoryDir(entry.name)) continue
      try {
        const lexical = resolve(root, entry.name)
        const st = await lstat(lexical)
        if (st.isSymbolicLink() || !st.isDirectory()) continue
        const real = await realpath(lexical)
        if (real.toLowerCase() !== lexical.toLowerCase()) continue
      } catch { continue }
      out.push(entry.name)
    }
    return out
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

/**
 * Raw registry text with BOM stripped; always an object.
 *
 * A missing file starts empty. A file that exists but cannot be parsed throws
 * immediately — never treated as `{}` so permanent numbers are never renumbered or overwritten.
 */
async function readRawRegistry(root) {
  let raw
  try {
    raw = (await readFile(join(root, REGISTRY_FILE), 'utf8')).replace(/^\uFEFF/, '')
  } catch (error) {
    if (error && error.code === 'ENOENT') return {}
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`categories.json 解析失败，已停止加载以免重排永久编号：${String(error?.message || error)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('categories.json 必须是 JSON 对象（不能是数组、null 或标量），已停止加载以免覆盖永久编号')
  }
  return parsed
}

/**
 * Every registry transaction — read, mutate, write — runs through this single per-root chain
 * (same process FIFO per root; distinct roots never serialise each other).
 */
const registryChains = new Map()
const REGISTRY_LOCK_DIR = '.locks' // dot-prefixed: skipped by `folderKeys`, never adopted as a category
const REGISTRY_LOCK_FILE = 'registry.sqlite'

/**
 * Cross-process mutex via Node 24 built-in `node:sqlite` BEGIN IMMEDIATE — an OS-KERNEL file lock
 * (`LockFileEx` on NTFS, `fcntl` on POSIX) on `.locks/registry.sqlite`:
 *  - `PRAGMA busy_timeout = 0` + `BEGIN IMMEDIATE`: another process holding the lock throws immediately
 *    (ZERO sleep, ZERO polling, ZERO timers, ZERO waiting).
 *  - The OS kernel releases the lock automatically if the holder process crashes or is SIGKILLed — there
 *    is NO lock file to unlink, NO PID liveness check, NO stale-lock reaping, NO TOCTOU double-lock window.
 *  - Same-process callers are serialized FIFO by `registryChains` BEFORE this runs (so local requests never
 *    contend with each other here).
 */
async function withSqliteMutex(lockSqlitePath, fn) {
  const { DatabaseSync } = await import('node:sqlite')
  await mkdir(join(lockSqlitePath, '..'), { recursive: true })
  const db = new DatabaseSync(lockSqlitePath)
  try {
    db.exec('PRAGMA busy_timeout = 0')
    db.exec('BEGIN IMMEDIATE')
  } catch (err) {
    try { db.close() } catch {}
    if (err && (err.errcode === 5 || /locked/i.test(String(err.message || '')))) {
      throw new Error('Wiki 分类注册表正被另一个进程修改，本次操作已立即放弃（未等待）；请稍后重试')
    }
    throw err
  }
  let committed = false
  try {
    const result = await fn()
    db.exec('COMMIT')
    committed = true
    return result
  } finally {
    if (!committed) { try { db.exec('ROLLBACK') } catch {} }
    try { db.close() } catch {}
  }
}

/**
 * Single entry for `categories.json` serialisation: per-root Promise chain (same process, FIFO)
 * AND cross-process SQLite kernel lock. Callers NEVER nest `withRegistryChain` inside another
 * `withRegistryChain` (non-reentrant transaction lock), so one acquisition covers the whole transaction.
 */
function withRegistryChain(root, fn) {
  const prev = registryChains.get(root) || Promise.resolve()
  const runLocked = () => withSqliteMutex(join(root, REGISTRY_LOCK_DIR, REGISTRY_LOCK_FILE), fn)
  const run = prev.then(runLocked, runLocked)
  registryChains.set(root, run.then(() => {}, () => {}))
  return run
}

/**
 * Compute folders that belong to retired categories (never auto-adopted, kept on disk).
 * Pure single-source helper used by BOTH `buildRegistry` and transaction commit.
 */
function computeSkippedRetiredDirs(folders, categoryMap, retiredDirs) {
  const knownLower = new Set([...categoryMap.values()].map(item => String(item.dir).toLowerCase()))
  const retiredLower = new Set([...(retiredDirs || [])].map(d => String(d).toLowerCase()))
  return (folders || [])
    .filter(dir => !knownLower.has(String(dir).toLowerCase()) && retiredLower.has(String(dir).toLowerCase()))
    .sort()
}

/** Write the registry file. Caller must already hold the registry chain. */
async function writeRegistryFileNow(root, value) {
  const target = join(root, REGISTRY_FILE)
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, value, 'utf8')
    await rename(tmp, target) // single atomic rename, NO retry timers
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

/**
 * Same-directory atomic replace for an article file.
 *
 * `writeFile` truncates the target first, so a crash mid-write left half a
 * Markdown file behind. Writing a sibling temp and renaming makes the swap
 * atomic on NTFS and POSIX alike.
 */
async function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, file) // single atomic rename, NO retry timers
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

/**
 * Publish a brand-new file without overwriting an existing target.
 * Primary path: `link(tmp, target)` — atomic create-if-absent on NTFS and POSIX.
 * Fallback (volumes without hard links, e.g. exFAT): `open(targetPath, 'wx')` (OS-level
 * O_EXCL create). If writing our own opened inode fails midway, remove ONLY the partial
 * file whose `ino` still matches the one we opened — never another creator's target.
 */
async function publishFileExclusive(targetPath, text) {
  const dir = resolve(targetPath, '..')
  const tmp = join(dir, `.${randomUUID()}.wiki-tmp`)
  try {
    await writeFile(tmp, text, 'utf8')
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
  try {
    await link(tmp, targetPath)
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'ENOTSUP' || error.code === 'EACCES' || error.code === 'EXDEV' || error.code === 'EOPNOTSUPP')) {
      const handle = await open(targetPath, 'wx', fsConstants.S_IRUSR | fsConstants.S_IWUSR)
      let stDev = null
      let stIno = 0
      let written = false
      try {
        const st = await handle.stat()
        stDev = st.dev
        stIno = st.ino
        const contentBuf = await readFile(tmp)
        await handle.writeFile(contentBuf)
        written = true
      } finally {
        await handle.close().catch(() => {})
        if (!written && stIno) {
          const cur = await lstat(targetPath).catch(() => null)
          if (cur && cur.ino === stIno && cur.dev === stDev) await unlink(targetPath).catch(() => {})
        }
      }
      return
    }
    throw error
  } finally {
    await unlink(tmp).catch(() => {})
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
async function buildRegistry(root) {
  const raw = await readRawRegistry(root)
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
  let retiredExtraDirty = false
  const usedDirsLower = new Set()
  const usedLabelsLower = new Set()
  const uniqueLabel = (rawLabel) => {
    const base = rawLabel || '项目'
    let label = base
    let i = 2
    while (usedLabelsLower.has(label.toLowerCase())) label = `${base} (${i++})`
    usedLabelsLower.add(label.toLowerCase())
    return label
  }
  for (const [key, value] of numbered) {
    const no = formatNo(key)
    if (!no || usedNumbers.has(no)) continue
    // Keep the stored dir string verbatim (never trim-then-reject mismatch):
    // `isValidCategoryDir` already requires `name === name.trim()`.
    const dir = typeof value.dir === 'string' ? value.dir : ''
    if (!isValidCategoryDir(dir) || usedDirsLower.has(dir.toLowerCase())) {
      // A slot skipped due to invalid or duplicate `dir` still consumes its number
      // (marked retired + persisted) so it is NEVER recycled to a different folder.
      retired.add(no)
      usedNumbers.add(no)
      retiredExtraDirty = true
      continue
    }
    const label = normalizeProjectName(String(value.label || dir).trim()) || no
    usedNumbers.add(no)
    usedDirsLower.add(dir.toLowerCase())
    registry.set(no, {
      key: no,
      label: uniqueLabel(label),
      icon: String(value.icon || value.dir || 'folder').trim() || 'folder',
      dir,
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
    if (!isValidCategoryDir(dir) || usedDirsLower.has(dir.toLowerCase())) continue
    let n = 1
    while (usedNumbers.has(formatNo(n))) n += 1
    // Same ceiling as createCategoryIn and loose adoption: past 999 formatNo()
    // emits a four-digit key the `^\d{1,3}$` reader ignores on next load.
    if (n > MAX_CATEGORY_NO) break
    const no = formatNo(n)
    usedNumbers.add(no)
    usedDirsLower.add(dir.toLowerCase())
    registry.set(no, {
      key: no,
      label: uniqueLabel(normalizeProjectName(String(value.label || dir).trim()) || dir),
      icon: String(value.icon || dir).trim() || 'folder',
      dir,
      order: Number.isFinite(value.order) ? value.order : Number(no),
      keywords: Array.isArray(value.keywords) ? value.keywords.filter(k => typeof k === 'string') : [],
      fallback: dir === FALLBACK_DIR,
    })
  }

  // A folder dropped in by hand is still adopted, so "create a folder and put a
  // note in it" keeps working. It takes max + 1 — never a retired number — and
  // `loadRegistryStateInChain` persists that assignment the first time it happens, so the
  // folder keeps the same number forever after.
  const knownDirs = new Set([...registry.values()].map(item => item.dir))
  // Folders that belonged to a retired category are not re-adopted; their
  // number was given up on purpose, and the notes stay readable on disk.
  const retiredDirs = new Set(Array.isArray(raw._retiredDirs) ? raw._retiredDirs : [])
  const knownLower = new Set([...knownDirs].map(d => String(d).toLowerCase()))
  const retiredLower = new Set([...retiredDirs].map(d => String(d).toLowerCase()))
  const allFolders = await folderKeys(root)
  const skippedRetiredDirs = computeSkippedRetiredDirs(allFolders, registry, retiredDirs)
  const loose = allFolders
    .filter(dir => !knownLower.has(dir.toLowerCase()) && !retiredLower.has(dir.toLowerCase()))
    .sort()
      if (loose.length) {
    let next = [...registry.keys()].reduce((acc, key) => Math.max(acc, Number(key) || 0), 0)
    for (const dir of loose) {
      next += 1
      // Skip numbers that were deliberately retired — they must never come back.
      while (usedNumbers.has(formatNo(next))) next += 1
      // Same ceiling as createCategoryIn: past 999 formatNo() would emit a
      // four-digit key that the `^\d{1,3}$` reader above ignores, and the next
      // load would renumber the folder — a number must never change.
      if (next > MAX_CATEGORY_NO) break
      const no = formatNo(next)
      usedNumbers.add(no)
      usedDirsLower.add(dir.toLowerCase())
      registry.set(no, {
        key: no,
        label: uniqueLabel(normalizeProjectName(dir)),
        // A hand-dropped folder keeps its name as the icon key when that name
        // is a known brand mark; otherwise the number's default mark is used.
        icon: dir,
        dir,
        order: Number(no),
        keywords: [dir],
        // A hand-dropped folder must not steal an existing project's `fallback` status;
        // fallback is assigned by the unique-fallback logic below.
        fallback: false,
        adopted: true,
      })
    }
  }

  // Exactly one fallback: a dir named archive, else the highest number.
  const withFallback = [...registry.values()].filter(item => item.fallback)
  if (withFallback.length === 0) {
    // Prefer an existing `dir === 'archive'` that is NOT a newly adopted loose folder.
    const byDir = [...registry.values()].find(item => item.dir === FALLBACK_DIR && !item.adopted) ||
      [...registry.values()].find(item => item.dir === FALLBACK_DIR)
    if (byDir) byDir.fallback = true
    else {
      const last = [...registry.values()].sort((a, b) => (a.order - b.order) || a.key.localeCompare(b.key)).pop()
      if (last) last.fallback = true
    }
  } else if (withFallback.length > 1) {
    for (const item of withFallback.slice(1)) item.fallback = false
  }
  // Does this load have to be persisted — legacy renumbering or a hand-dropped
  // folder that just received its permanent number?
  const needsWrite = retiredExtraDirty || [...registry.values()].some(item => item.adopted) ||
    entries.some(([key]) => !/^\d{1,3}$/.test(key))
  // Deliberately NO write here: `loadRegistryStateInChain` owns optional persistence.
  return { registry, retired, retiredDirs, skippedRetiredDirs, needsWrite }
}

/**
 * Read registry + retired sets, returning `{ map, retired, retiredDirs, skippedRetiredDirs }`
 * Persists adoption/legacy renumbering if needed. **Caller must hold `registryChain`.**
 */
async function loadRegistryStateInChain(root) {
  const built = await buildRegistry(root)
  if (built.needsWrite) {
    await writeRegistryFileNow(root, registryToJSON(built.registry, built.retired, built.retiredDirs))
  }
  return { map: built.registry, retired: built.retired, retiredDirs: built.retiredDirs, skippedRetiredDirs: built.skippedRetiredDirs || [] }
}

/** Seed the archive category. **Caller MUST already hold `registryChain`** (never re-enters the chain). */
async function seedRegistryStateInChain(root) {
  await mkdir(root, { recursive: true })
  const existing = await loadRegistryStateInChain(root)
  if (existing.map.size > 0) return existing
  // Never overwrite an existing registry file (even if it parsed to 0 valid
  // entries): seeding is ONLY for a genuinely absent categories.json.
  try {
    await stat(join(root, REGISTRY_FILE))
    throw new Error('categories.json 已存在但无可识别的分类，拒绝用种子覆盖；请手动检查文件内容')
  } catch (error) {
    if (error && error.code !== 'ENOENT') throw error
  }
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
  await writeRegistryFileNow(root, registryToJSON(registry, new Set(), new Set()))
  return { map: registry, retired: new Set(), retiredDirs: new Set(), skippedRetiredDirs: [] }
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
 * Returns `{ icons: { [key]: { viewBox, body } }, badFiles: string[] }` where `body` is the inner
 * SVG markup (everything between `<svg …>` and `</svg>`), ready for the panel to inline.
 */
async function readIconLibrary(root) {
  const dir = join(root, ICON_DIR)
  let entries = []
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error && error.code === 'ENOENT') return { icons: {}, badFiles: [] }
    throw error
  }
  const icons = {}
  const badFiles = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.svg')) continue
    const key = entry.name.slice(0, -4)
    if (!ICON_KEY_RE.test(key)) continue
    try {
      const raw = await readFile(join(dir, entry.name), 'utf8')
      const parsed = parseSvgIcon(raw)
      if (parsed && !parsed.error) icons[key] = parsed
      else badFiles.push(`${entry.name}: ${parsed?.error || '解析失败'}`)
    } catch (error) {
      badFiles.push(`${entry.name}: ${String(error?.code || error?.message || error)}`)
    }
  }
  return { icons, badFiles }
}

// Whitelist of pure drawing tags. Anything that can execute script, navigate
// (`<a>`), fetch a URL (`<image>`), or mutate attributes via SMIL (`<set>`,
// `<animate>`) or inject CSS (`<style>`) is stripped by construction — regex
// blacklists were bypassed by `<img/src=.../onerror=...>` and SMIL `<set>`.
const SVG_ALLOWED_TAGS = new Set([
  'g', 'svg', 'defs', 'title', 'desc',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'linearGradient', 'radialGradient', 'stop', 'text', 'tspan',
])
const SVG_CANONICAL_TAG = new Map([...SVG_ALLOWED_TAGS].map(t => [t.toLowerCase(), t]))
const SVG_ALLOWED_ATTRS = new Set([
  'id', 'd', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
  'width', 'height', 'points', 'dx', 'dy', 'offset', 'gradientUnits', 'gradientTransform',
  'spreadMethod', 'viewBox', 'preserveAspectRatio', 'fill', 'stroke', 'stroke-width',
  'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray',
  'stroke-dashoffset', 'fill-rule', 'clip-rule', 'fill-opacity', 'stroke-opacity',
  'opacity', 'transform', 'vector-effect', 'stop-color', 'stop-opacity', 'display',
])

/** Escape `&` (unless already a valid XML entity), `<`, `>` for SVG text nodes. */
function escapeXmlText(text) {
  return String(text || '')
    .replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function sanitizeSvgMarkup(markup) {
  // Remove comments and processing instructions / CDATA wrappers first.
  let s = markup.replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '')
  s = s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, inner) => inner)
  const tokenRe = /<\/?([a-zA-Z][\w:-]*)((?:\s+[^<>]*?)?)\/?\s*>/g
  let out = ''
  let last = 0
  let m
  const stack = []
  const attrRe = /([a-zA-Z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
  while ((m = tokenRe.exec(s)) !== null) {
    // Escape text between tags (`<`, `>` AND bare `&` -> valid XML text).
    const between = escapeXmlText(s.slice(last, m.index))
    out += between
    last = tokenRe.lastIndex
    const tagNameRaw = m[1]
    const lower = tagNameRaw.toLowerCase()
    const canonical = SVG_CANONICAL_TAG.get(lower) || null
    const isClose = m[0].startsWith('</')
    if (isClose) {
      if (canonical) {
        // Pop matching or intervening open tags cleanly.
        const idx = stack.lastIndexOf(canonical)
        if (idx !== -1) {
          while (stack.length > idx) out += `</${stack.pop()}>`
        }
      }
      continue
    }
    if (!canonical) {
      // Unknown tag: skip the tag itself; its inner safe drawing tags are still
      // processed by the loop, but dangerous containers like <script>/<style>
      // have their raw text escaped so it can never be executed.
      if (lower === 'script' || lower === 'style' || lower === 'foreignobject') {
        // Drop script/style/foreignObject content ENTIRELY (not just escape it)
        // so an icon never contains stray source text or foreign HTML markup.
        // A self-closing `<script/>` / `<style/>` / `<foreignObject/>` has NO body:
        // skipping to the next close tag would swallow all following drawings.
        if (m[0].endsWith('/>')) continue
        const closeTag = new RegExp(`</${lower}\\s*>`, 'gi')
        closeTag.lastIndex = tokenRe.lastIndex
        const cm = closeTag.exec(s)
        if (cm) {
          tokenRe.lastIndex = cm.index + cm[0].length
          last = tokenRe.lastIndex
        }
      }
      continue
    }
    const rawAttrs = m[2] || ''
    let kept = ''
    let am
    attrRe.lastIndex = 0
    while ((am = attrRe.exec(rawAttrs)) !== null) {
      const name = am[1]
      if (name.startsWith('on') && name.length > 2) continue // on* handlers
      if (!SVG_ALLOWED_ATTRS.has(name)) continue
      const val = am[2] ?? am[3] ?? am[4] ?? ''
      // Block external/javascript URLs in any paint or reference attribute.
      if (/javascript\s*:|data\s*:/i.test(val)) continue
      // Whole value must be one single local `url(#id)` — anchoring prevents
      // `url(#a), url(https://evil/x)` from smuggling a second external URL.
      if (/url\s*\(/i.test(val) && !/^url\(\s*['"]?#[\w-]+['"]?\s*\)$/i.test(val.trim())) continue
      const safeVal = val.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      kept += ` ${name}="${safeVal}"`
    }
    const selfClose = m[0].endsWith('/>') || ['path', 'rect', 'circle', 'ellipse', 'line', 'stop'].includes(canonical)
    if (selfClose) {
      out += `<${canonical}${kept}/>`
    } else {
      out += `<${canonical}${kept}>`
      stack.push(canonical)
    }
  }
  out += escapeXmlText(s.slice(last))
  while (stack.length) out += `</${stack.pop()}>`
  return out
}

/**
 * Reduce a full SVG document to `{ viewBox, body }` by whitelisting tags and
 * attributes and re-serialising them — never by regex-blacklisting bad input.
 */
function parseSvgIcon(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '').trim()
  if (!text) return { error: '文件是空的' }
  if (Buffer.byteLength(text, 'utf8') > MAX_ICON_BYTES) return { error: `文件超过 ${MAX_ICON_BYTES / 1024}KB` }
  if (!/<svg[\s>]/i.test(text)) return { error: '不是 SVG 文件（缺少 <svg> 标签）' }

  const open = text.match(/<svg\b[^>]*>/i)
  const closeMatch = text.match(/<\/svg\s*>/gi)
  const lastClose = closeMatch ? closeMatch[closeMatch.length - 1] : null
  const close = lastClose ? text.toLowerCase().lastIndexOf(lastClose.toLowerCase()) : -1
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

  // `open.index` is where `<svg` actually starts (after any `<?xml?>`/`<!DOCTYPE>`
  // prologue); slicing from `open[0].length` would cut from the middle of DOCTYPE.
  let body = sanitizeSvgMarkup(text.slice(open.index + open[0].length, close)).trim()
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
  constructor(config = {}, { logger } = {}) {
    this.config = config && typeof config === 'object' ? config : {}
    this.logger = logger || console
    this.root = resolveWikiRoot(this.config)
    this.articles = []
    this.categories = []
    this.icons = {}
    this._watchHealth = { failedFolders: [], badIcons: [], lastWatchError: '' }
    // ONE in-memory serialisation queue (`_writeLock`) for all state mutations
    // AND registry transactions. Lock order is strictly `_writeLock` -> `registryChain`:
    // ONLY `withRegistryTransaction` (and `initState`/`reconcileLocked` which
    // already hold `_writeLock`) touches `registryChain`, and never the reverse.
    this._writeLock = Promise.resolve()
    this._revision = 0
    this._instanceId = randomUUID()
    this._subscribers = new Set()
    this._watchers = new Map()
    this._queuedKeys = new Set()
    this._closed = false
    this.ready = this.initState()
    this.ready.catch((err) => this.logger.error?.('[wiki] initState failed: ' + String(err?.message || err)))
  }

  async initState() {
    await mkdir(this.root, { recursive: true })
    // Canonicalize `this.root` ONCE via realpath (resolves any symlink/junction in the configured wikiRoot):
    // every later boundary check, watcher path and registry chain key uses this ONE real path.
    this.root = await realpath(this.root)
    await mkdir(join(this.root, ICON_DIR), { recursive: true })
    return this.withWriteLock(async () => {
      const state = await withRegistryChain(this.root, async () => {
        const loaded = await loadRegistryStateInChain(this.root)
        return loaded.map.size > 0 ? loaded : seedRegistryStateInChain(this.root)
      })
      if (this._closed) return false // plugin disposed while async init was running -> never resurrect watchers
      this._recordSkippedRetiredDirs(state.skippedRetiredDirs || [])
      this.setCategoriesFromRegistry(state.map)
      this.syncWatchers()
      const loadedArticles = await this.readFoldersArticlesInternal(this.categories)
      const lib = await readIconLibrary(this.root)
      if (this._closed) return false
      this.setArticles(loadedArticles) // also invalidates `_searchIndex` (the ONE place)
      this.icons = lib.icons
      this._watchHealth.badIcons = lib.badFiles
      return true
    })
  }

  async ensureReady() {
    await this.ready
    if (this._closed) throw new Error('Wiki 服务已关闭，拒绝执行后续操作')
    return true
  }

  withWriteLock(fn) {
    const run = this._writeLock.then(fn, fn)
    this._writeLock = run.then(() => {}, () => {})
    return run
  }

  /** Immutable category list + prune cached articles of removed categories (no `categoryLabel` mirror). */
  setCategoriesFromRegistry(map) {
    const byKey = new Map()
    for (const item of map.values()) byKey.set(item.key, { ...item })
    this.categories = [...byKey.values()].sort(compareCategories)
    const validKeys = new Set(byKey.keys())
    this.setArticles(this.articles.filter(a => validKeys.has(a.category)))
  }

  /** THE single mutator of `this.articles` — sorts, assigns and invalidates `_searchIndex` in ONE place. */
  setArticles(next) {
    next.sort(compareArticles)
    this.articles = next
    this._searchIndex = null
  }

  static categorySignature(list) {
    return JSON.stringify(list.map(item => [item.key, item.label, item.icon, item.dir, item.order, item.fallback ? 1 : 0, (item.keywords || []).join(',')]))
  }

  /** THE single article signature used by BOTH `commitArticles` and `viewSignature` (one definition of change). */
  static articlesSignature(list) {
    // `rev` (sha1 of raw file text) already covers every content/frontmatter change; `updatedAt` (mtime) is display-only
    // and is intentionally EXCLUDED so a pure filesystem `touch` never triggers a meaningless revision bump / SSE broadcast.
    return JSON.stringify(list.map(a => [a.id, a.category, a.rev, a.pinned ? 1 : 0, a.date]))
  }

  viewSignature() {
    return JSON.stringify([
      WikiService.categorySignature(this.categories),
      WikiService.articlesSignature(this.articles),
    ])
  }

  _recordSkippedRetiredDirs(skipped = []) {
    const prevKey = (this._lastSkippedRetiredDirs || []).join('|')
    this._lastSkippedRetiredDirs = [...skipped]
    const nextKey = this._lastSkippedRetiredDirs.join('|')
    if (nextKey && nextKey !== prevKey) {
      this.logger.warn?.(`[wiki] 以下文件夹属已退役项目目录，未自动收编（内容保留在磁盘）：${nextKey}；如需恢复请新建项目时换一个 dir，或把文章移入现有项目。`)
    }
  }

  commitRegistryMap(registry, { extraChanged = false } = {}) {
    const before = this.viewSignature()
    this.setCategoriesFromRegistry(registry)
    this.syncWatchers()
    if (extraChanged || before !== this.viewSignature()) this.bumpRevision()
  }

  /**
   * THE transaction for registry changes: holds `_writeLock` then `registryChain`
   * (only place that nests both). Registry mutator receives ONE `RegistryState`
   * value object `{ map, retired, retiredDirs, skippedRetiredDirs }`; returns `true` when disk changed.
   */
  withRegistryTransaction(mutator) {
    return this.ensureReady().then(() => this.withWriteLock(() => withRegistryChain(this.root, async () => {
      const state = await loadRegistryStateInChain(this.root)
      const changed = await mutator(state)
      // Compute skippedRetiredDirs BEFORE writeRegistryFileNow so no fallible directory read runs AFTER commit.
      const skipped = computeSkippedRetiredDirs(await folderKeys(this.root), state.map, state.retiredDirs)
      if (changed) await writeRegistryFileNow(this.root, registryToJSON(state.map, state.retired, state.retiredDirs))
      state.skippedRetiredDirs = skipped
      this._recordSkippedRetiredDirs(state.skippedRetiredDirs)
      this.commitRegistryMap(state.map, { extraChanged: Boolean(changed) })
      return { registry: state.map, changed: Boolean(changed) }
    })))
  }

  categoryByKey(value) {
    const key = formatNo(value)
    if (!key) return null
    return this.categories.find(item => item.key === key) || null
  }

  findCategory(value) {
    const direct = this.categoryByKey(value)
    if (direct) return direct
    const text = String(value || '').trim().toLowerCase()
    if (!text) return null
    return this.categories.find(item =>
      item.label.toLowerCase() === text || item.dir.toLowerCase() === text) || null
  }

  /** Read all `.md` files for a list of category objects (one readdir per folder, N reads — NO inner readdir). */
  async readCategoryArticles(category) {
    const names = await listCategoryMarkdownFiles(this.root, category.dir)
    const items = await Promise.all(names.map(async (fileName) => {
      try { return await readArticle(this.root, category, fileName.slice(0, -3), fileName) }
      catch { return null }
    }))
    return items.filter(Boolean)
  }

  async readFoldersArticlesInternal(categories) {
    const groups = await Promise.all(categories.map(cat => this.readCategoryArticles(cat)))
    return groups.flat().sort(compareArticles)
  }

  /* ---------------------------------------------------------------- */
  /* Disk -> memory synchronisation                                    */
  /* Lock rule (strict, NO re-entrant lock acquisition):               */
  /*   - `*Locked` helpers NEVER acquire `_writeLock` themselves. They   */
  /*     run ONLY inside a caller that already holds `_writeLock` (or    */
  /*     inside `enqueueWatchTask`, which holds `_writeLock` for `fn`).   */
  /*   - Public entry methods acquire `_writeLock` ONCE and delegate.   */
  /* ---------------------------------------------------------------- */

  /**
   * THE single watch-task queue. Tasks run on `_writeLock` in arrival order.
   * Failures are NEVER swallowed: logged (`logger.warn`), recorded on
   * `this._watchHealth.lastWatchError` (exposed in `snapshot().health`), and
   * followed up by ONE full `reconcileLocked` recovery pass on the same lock so
   * a transient EPERM/EBUSY does not leave the cache permanently stale.
   */
  enqueueWatchTask(key, fn) {
    if (this._closed) return
    if (this._queuedKeys.has(key)) return
    this._queuedKeys.add(key)
    this.withWriteLock(async () => {
      this._queuedKeys.delete(key)
      if (this._closed) return
      try {
        await fn()
      } catch (error) {
        const message = `${key}: ${String(error?.message || error)}`
        this.logger.warn?.(`[wiki] watch task failed (${message}) — running full reconcile recovery`)
        this._watchHealth = { ...this._watchHealth, lastWatchError: message }
        try {
          await this.reconcileLocked({ allFolders: true })
        } catch (recoverErr) {
          const msg = `${message}; recovery failed: ${String(recoverErr?.message || recoverErr)}`
          this.logger.warn?.(`[wiki] reconcile recovery also failed: ${msg}`)
          this._watchHealth = { ...this._watchHealth, lastWatchError: msg }
          this.bumpRevision()
        }
      }
    }).catch((error) => this.logger.error?.('[wiki] watch queue error: ' + String(error?.message || error)))
  }

  /** Commit `this.articles` (`_writeLock` held); bump iff visible projection changed. */
  commitArticles(nextArticles) {
    const nextSorted = [...nextArticles].sort(compareArticles)
    const changed = WikiService.articlesSignature(nextSorted) !== WikiService.articlesSignature(this.articles)
    this.setArticles(nextSorted)
    if (changed) this.bumpRevision()
  }

  /** Internal (`_writeLock` held): upsert/remove ONE article by category + slug. */
  async upsertOneLocked(category, slug, knownFileName = '') {
    const article = await readArticle(this.root, category, slug, knownFileName)
    const slugLow = String(slug).toLowerCase()
    const kept = this.articles.filter(a => !(a.category === category.key && (a.slug.toLowerCase() === slugLow || (article && a.slug.toLowerCase() === article.slug.toLowerCase()))))
    if (article) kept.push(article)
    this.commitArticles(kept)
  }

  /**
   * `wikiService` public contract (exposed via `ctx.provide('wikiService', wiki)`):
   * externally-triggered single-file sync; acquires `_writeLock` once and re-resolves
   * live category inside the lock. Not called by internal watchers (they use `enqueueWatchTask`).
   */
  async syncOneFileFromDisk(folderOrCategory, fileName) {
    if (!isArticleFileName(fileName)) return
    const slug = String(fileName).slice(0, -3)
    return this.withWriteLock(async () => {
      const keyOrDir = typeof folderOrCategory === 'object' && folderOrCategory !== null ? String(folderOrCategory.dir || folderOrCategory.key || '') : String(folderOrCategory || '')
      const category = this.categoryByKey(keyOrDir) || this.categories.find(c => c.dir === keyOrDir)
      if (!category) return
      await this.upsertOneLocked(category, slug, String(fileName))
    })
  }

  /** Internal (`_writeLock` held): replace one folder's cached articles without bumping. */
  async replaceFolderArticlesLocked(category) {
    const loaded = await this.readCategoryArticles(category)
    this.setArticles([...this.articles.filter(a => a.category !== category.key), ...loaded])
  }

  /** Internal (`_writeLock` held): sync ONE folder and bump iff changed. */
  async syncFolderLocked(categoryKey) {
    const category = this.categoryByKey(categoryKey)
    if (!category) return
    const before = this.viewSignature()
    await this.replaceFolderArticlesLocked(category)
    if (before !== this.viewSignature()) this.bumpRevision()
  }

  /** `wikiService` public contract: externally-triggered single-folder sync (`_writeLock` once). */
  async syncFolderFromDiskNow(categoryKey) {
    return this.withWriteLock(() => this.syncFolderLocked(categoryKey))
  }

  /**
   * Internal reconciler (`_writeLock` held). Loads `categories.json` via
   * `registryChain` (lock order `_writeLock` -> `registryChain`, throws on corrupt
   * JSON — NEVER seeds over an existing corrupt file). `allFolders` re-reads every
   * folder (full reconcile / top-folder events); `false` re-reads only new or
   * dir-changed folders (`categories.json` external edit events).
   * Bumps `revision` AT MOST ONCE per reconcile.
   */
  async reconcileLocked({ allFolders = false } = {}) {
    const before = this.viewSignature()
    const state = await withRegistryChain(this.root, async () => {
      const st = await loadRegistryStateInChain(this.root)
      if (st.map.size > 0) return st
      return seedRegistryStateInChain(this.root)
    })
    const oldByKey = new Map(this.categories.map(c => [c.key, c]))
    this._recordSkippedRetiredDirs(state.skippedRetiredDirs || [])
    this.setCategoriesFromRegistry(state.map)
    this.syncWatchers()
    for (const cat of this.categories) {
      const prev = oldByKey.get(cat.key)
      if (allFolders || !prev || prev.dir !== cat.dir) await this.replaceFolderArticlesLocked(cat)
    }
    if (before !== this.viewSignature()) this.bumpRevision()
  }

  /** `wikiService` public contract: full reconcile from disk (`_writeLock` once). */
  async reconcileRootFromDisk() {
    return this.withWriteLock(() => this.reconcileLocked({ allFolders: true }))
  }

  /** `wikiService` public contract: top-folder change entry (`_writeLock` once; one full reconcile). */
  async handleTopFolderEvent(_folderName) {
    return this.withWriteLock(() => this.reconcileLocked({ allFolders: true }))
  }

  /** Internal (`_writeLock` held): refresh one file after a local write. */
  async refreshArticleLocked(category, slug, replacedId = '') {
    const live = category ? this.categoryByKey(category.key) : null
    if (!live) return
    const article = await readArticle(this.root, live, slug)
    const next = this.articles.filter(a =>
      (!replacedId || a.id !== replacedId)
      && !(a.category === live.key && a.slug.toLowerCase() === String(slug).toLowerCase()))
    if (article) next.push(article)
    this.commitArticles(next)
  }

  /** Internal (`_writeLock` held): install/close fs.watch handles (synchronous). */
  syncWatchers() {
    if (this._closed) return
    const wanted = new Map()
    wanted.set('', this.root)
    for (const cat of this.categories) if (isValidCategoryDir(cat.dir)) wanted.set(cat.dir, join(this.root, cat.dir))
    wanted.set(ICON_DIR, join(this.root, ICON_DIR))
    for (const [key, watcher] of this._watchers) {
      if (!wanted.has(key)) { try { watcher.close() } catch {} this._watchers.delete(key) }
    }
    for (const [key, target] of wanted) {
      if (this._watchers.has(key)) continue
      try {
        const w = fsWatch(target, { persistent: false }, (_event, filename) => {
          if (this._closed) return
          const fn = filename ? String(filename) : ''
          if (key === '') {
            if (fn === REGISTRY_FILE) {
              this.enqueueWatchTask('registry', () => this.reconcileLocked({ allFolders: false }))
            } else if (fn === ICON_DIR) {
              this.enqueueWatchTask('icons-folder', async () => {
                this.syncWatchers()
                await this.reloadIconsLocked()
              })
            } else if (!fn) {
              this.enqueueWatchTask('root', () => this.reconcileLocked({ allFolders: true }))
            } else if (!fn.endsWith('.tmp') && !fn.startsWith('.') && isValidCategoryDir(fn)) {
              this.enqueueWatchTask(`folder-entry:${fn}`, () => this.reconcileLocked({ allFolders: true }))
            }
          } else if (key === ICON_DIR) {
            this.enqueueWatchTask('icons', () => this.reloadIconsLocked())
          } else if (!fn) {
            this.enqueueWatchTask(`folder:${key}`, () => {
              const liveCat = this.categories.find(c => c.dir === key)
              return liveCat ? this.syncFolderLocked(liveCat.key) : undefined
            })
          } else if (isArticleFileName(fn)) {
            this.enqueueWatchTask(`file:${key}/${fn}`, async () => {
              const liveCat = this.categories.find(c => c.dir === key)
              if (liveCat) await this.upsertOneLocked(liveCat, fn.slice(0, -3), fn)
            })
          }
        })
        w.on('error', (err) => {
          this.logger.warn?.(`[wiki] watcher error on ${key || 'root'}: ${String(err?.message || err)}`)
          try { w.close() } catch {}
          this._watchers.delete(key)
          this.enqueueWatchTask(`rewatch:${key}`, async () => {
            this.syncWatchers()
            await this.reconcileLocked({ allFolders: true })
          })
        })
        this._watchers.set(key, w)
        if (this._watchHealth.failedFolders.includes(key)) {
          this._watchHealth.failedFolders = this._watchHealth.failedFolders.filter(k => k !== key)
        }
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          if (!this._watchHealth.failedFolders.includes(key)) {
            this._watchHealth.failedFolders = [...this._watchHealth.failedFolders, key]
          }
        } else {
          this.logger.warn?.(`[wiki] failed to attach fs.watch on ${target}: ${String(error?.message || error)}`)
          this._watchHealth.lastWatchError = `watch ${target}: ${String(error?.message || error)}`
        }
      }
    }
  }

  close() {
    if (this._closed) return // idempotent — only ONE disposer calls close
    this._closed = true
    this.ready?.catch(() => {}) // never leak an unhandled rejection from an in-flight init after close
    for (const watcher of this._watchers.values()) { try { watcher.close() } catch {} }
    this._watchers.clear()
    for (const sink of this._subscribers) { try { sink.close() } catch {} }
    this._subscribers.clear()
  }

  bumpRevision() {
    this._revision += 1
    if (this._subscribers.size) {
      const frame = this.snapshot()
      for (const sink of this._subscribers) { try { sink.push(frame) } catch {} }
    }
  }

  /** Internal (`_writeLock` held): reload `_icons/*.svg` and bump iff changed. */
  async reloadIconsLocked() {
    const lib = await readIconLibrary(this.root)
    const changed = JSON.stringify(lib.icons) !== JSON.stringify(this.icons)
      || JSON.stringify(lib.badFiles) !== JSON.stringify(this._watchHealth.badIcons)
    this.icons = lib.icons
    this._watchHealth = { ...this._watchHealth, badIcons: lib.badFiles }
    if (changed) this.bumpRevision()
  }

  searchIndex() {
    if (!this._searchIndex) {
      this._searchIndex = this.articles.map((article) => ({
        article,
        title: article.title.toLowerCase(),
        tags: article.tags.map(tag => String(tag).toLowerCase()),
      }))
    }
    return this._searchIndex
  }

  snapshot() {
    const counts = new Map()
    for (const article of this.articles) counts.set(article.category, (counts.get(article.category) || 0) + 1)
    return {
      ok: true,
      instanceId: this._instanceId,
      revision: this._revision,
      total: this.articles.length,
      categories: this.categories.map(item => ({ ...item, count: counts.get(item.key) || 0 })),
      // Whitelist DTO only: includes display metadata (`categoryDir`/`path`/`summary`/`rev`),
      // NEVER `body` or private write-back fields (`fmLines`/`stamp`/`createdRaw`).
      articles: this.articles.map(article => toListArticleDTO(article, this.categoryByKey(article.category), this.root)),
      icons: this.icons || {},
      health: {
        watchErrors: this._watchHealth.failedFolders.length,
        iconIssues: this._watchHealth.badIcons.length,
        lastWatchError: this._watchHealth.lastWatchError || '',
        skippedRetiredDirs: [...(this._lastSkippedRetiredDirs || [])],
      },
    }
  }

  async list({ project, category, query } = {}) {
    await this.ensureReady()
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
    let wantedNo = ''
    const wantedCat = project || category
    if (wantedCat) {
      const hit = this.findCategory(wantedCat)
      if (!hit) return { ok: false, error: `分类不存在：${wantedCat}` }
      wantedNo = hit.key
    }
    const index = this.searchIndex()
    const items = index
      .filter(({ article }) => !wantedNo || article.category === wantedNo)
      .filter(({ article, title, tags }) => !needle
        || title.includes(needle)
        || article.body.toLowerCase().includes(needle)
        || tags.some(tag => tag.includes(needle)))
      .map(({ article }) => article)
    return {
      ok: true,
      total: items.length,
      articles: items.map(article => toListArticleDTO(article, this.categoryByKey(article.category), this.root)),
    }
  }

  async get({ id } = {}) {
    await this.ensureReady()
    return this.withWriteLock(async () => {
      const article = matchArticleById(this.articles, id)
      if (!article) return { ok: false, error: `未找到条目：${String(id || '').trim()}` }
      const cat = this.categoryByKey(article.category)
      if (!cat) return { ok: false, error: `分类不存在：${article.category}` }
      const fresh = await readArticle(this.root, cat, article.slug)
      if (!fresh) {
        this.commitArticles(this.articles.filter(a => a.id !== article.id))
        return { ok: false, error: `未找到条目：${article.id}` }
      }
      const next = this.articles.filter(a => !(a.category === cat.key && a.slug.toLowerCase() === fresh.slug.toLowerCase()))
      next.push(fresh)
      this.commitArticles(next)
      return { ok: true, article: toFullArticleDTO(fresh, cat, this.root) }
    })
  }

  /**
   * Full-text search across title, tags and body. Hit objects use the SAME
   * `category` / `categoryLabel` field names as `snapshot.articles`.
   */
  async search({ query, project, category, limit } = {}) {
    await this.ensureReady()
    const needle = String(query || '').trim().toLowerCase()
    if (!needle) return { ok: false, error: '搜索词不能为空' }
    const wanted = project || category
    const targetCategory = wanted ? this.findCategory(wanted) : null
    if (wanted && !targetCategory) return { ok: false, error: `目标分类不存在：${wanted}` }
    const projectNo = targetCategory ? targetCategory.key : ''
    const max = Number.isFinite(limit) && limit > 0 ? Math.min(limit, 100) : 30

    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const bodyRe = new RegExp(escaped, 'i')
    const hits = []
    for (const entry of this.searchIndex()) {
      const { article } = entry
      if (projectNo && article.category !== projectNo) continue
      const bodyMatch = article.body.match(bodyRe)
      const bodyAt = bodyMatch ? bodyMatch.index : -1
      const titleHit = entry.title.includes(needle)
      const tagHit = entry.tags.some(tag => tag.includes(needle))
      if (bodyAt < 0 && !titleHit && !tagHit) continue
      let snippet = ''
      if (bodyAt >= 0) {
        const start = Math.max(0, bodyAt - 40)
        const end = Math.min(article.body.length, bodyAt + bodyMatch[0].length + 80)
        snippet = `${start > 0 ? '…' : ''}${article.body.slice(start, end).replace(/\s+/g, ' ').trim()}${end < article.body.length ? '…' : ''}`
      }
      hits.push({
        id: article.id,
        category: article.category,
        categoryLabel: this.categoryByKey(article.category)?.label || '',
        slug: article.slug,
        title: article.title,
        tags: [...article.tags],
        date: article.date,
        summary: article.summary,
        pinned: Boolean(article.pinned),
        matchedIn: bodyAt >= 0 ? 'body' : (titleHit ? 'title' : 'tags'),
        snippet,
      })
    }
    return { ok: true, query: String(query).trim(), total: hits.length, articles: hits.slice(0, max) }
  }

  async save({ title, content, project, category, tags, slug, pinned } = {}) {
    await this.ensureReady()
    const body = String(content || '').trim()
    if (!body) return { ok: false, error: '内容不能为空' }

    const name = String(title || '').trim() || titleOf(body, '未命名笔记')
    // Accept either parameter name so panel, tools and direct service calls all
    // behave the same. `project` wins when both are given.
    const wanted = project || category
    // An explicitly named category must exist. Falling through to the keyword
    // classifier on a typo silently filed the note under an unrelated project
    // and reported success. Auto-classification only happens when nothing was
    // named at all.
    const target = wanted ? this.findCategory(wanted) : this.categoryByKey(classify(name, body, this.categories))
    if (wanted && !target) return { ok: false, error: `项目不存在：${wanted}` }
    if (!target) return { ok: false, error: '没有可用的分类' }
    // Explicit `slug`: reject invalid slugs outright (never silently fall back
    // to slugify(name) where `autoSlug` would then be false and append into an
    // unrelated note that happened to share the slugified title).
    const autoSlug = !String(slug || '').trim()
    const providedSlug = autoSlug ? '' : String(slug).trim().replace(/\.md$/i, '').replace(/[. ]+$/, '')
    if (!autoSlug && (!SLUG_RE.test(providedSlug) || !isArticleSlug(providedSlug))) {
      return { ok: false, error: `文件名 "${providedSlug || String(slug)}" 不合法或是系统保留名称（不能含 / \\ : * ? " < > | 控制字符，不能是 index/overview/设备名）` }
    }
    // Pure, loop-free normalization of an auto-derived slug. One pass guarantees `isArticleSlug` true
    // for ANY input (no `while (!isArticleSlug(...))` loop -> synchronous spin is impossible by construction).
    const baseForFallback = autoSlug ? normalizeAutoSlug(name) : providedSlug
    let finalSlug = baseForFallback
    const finalTags = normalizeTags(tags)

    // Everything from "read the current file" to "write the merged result" runs
    // inside `_writeLock` (the single in-memory serialisation queue).
    let outcome
    try {
      outcome = await this.withWriteLock(async () => {
      const live = this.categoryByKey(target.key)
      if (!live) return { gone: true }
      try {
        // ONE directory boundary check AFTER mkdir — never repeated again in this transaction.
        await ensureWritableCategoryDir(this.root, live.dir, { create: true })
      } catch (err) {
        return { dirUnsafe: String(err?.message || err) }
      }
      const wantTitleLower = name.trim().toLowerCase()
      let existing = null
      if (autoSlug) {
        // Single bounded candidate loop (`base`, `base-2`, ..., `base-99` — NO unbounded while):
        //  - candidate occupied by SAME title -> reuse it for append (idempotent, never skips `-2` to create `-3`);
        //  - candidate occupied by different title -> advance to next candidate;
        //  - candidate free -> claim atomically via `publishFileExclusive` (never overwrites concurrent external
        //    files); on `EEXIST` race, re-read once and either adopt (same title) or continue.
        const initialPinned = typeof pinned === 'boolean' ? pinned : false
        const initialDoc = frontmatter(name, live.key, finalTags, undefined, initialPinned, []) + body + '\n'
        if (Buffer.byteLength(initialDoc, 'utf8') > MAX_FILE_BYTES) return { tooBig: true }
        const prefix = baseForFallback.slice(0, 74)
        let createdSlug = ''
        for (let n = 1; n <= 99; n += 1) {
          const candSlug = n === 1 ? baseForFallback : `${prefix}-${n}`
          const hit = await readArticle(this.root, live, candSlug)
          if (hit) {
            if (hit.title.trim().toLowerCase() === wantTitleLower) { existing = hit; break }
            continue
          }
          try {
            await publishFileExclusive(articlePath(this.root, live.dir, candSlug), initialDoc)
            createdSlug = candSlug
            break
          } catch (err) {
            if (!err || err.code !== 'EEXIST') return { writeFailed: String(err?.message || err) }
            const raceHit = await readArticle(this.root, live, candSlug)
            if (raceHit && raceHit.title.trim().toLowerCase() === wantTitleLower) {
              existing = raceHit
              break
            }
            // Lost EEXIST to another title -> try next candidate.
          }
        }
        if (createdSlug) {
          await this.refreshArticleLocked(live, createdSlug)
          return { action: 'created', finalSlug: createdSlug, finalTitle: name, finalTagList: finalTags, finalPinned: initialPinned, live }
        }
        if (!existing) return { slugExhausted: true }
      } else {
        existing = await readArticle(this.root, live, finalSlug)
        if (existing && existing.title.trim().toLowerCase() !== wantTitleLower) {
          return { slugConflict: true, existingTitle: existing.title }
        }
        if (!existing) {
          const initialDoc = frontmatter(name, live.key, finalTags, undefined, typeof pinned === 'boolean' ? pinned : false, []) + body + '\n'
          if (Buffer.byteLength(initialDoc, 'utf8') > MAX_FILE_BYTES) return { tooBig: true }
          try {
            await publishFileExclusive(articlePath(this.root, live.dir, finalSlug), initialDoc)
          } catch (err) {
            if (err && err.code === 'EEXIST') return { fileExistsSlug: finalSlug }
            return { writeFailed: String(err?.message || err) }
          }
          await this.refreshArticleLocked(live, finalSlug)
          return { action: 'created', finalSlug, finalTitle: name, finalTagList: finalTags, finalPinned: typeof pinned === 'boolean' ? pinned : false, live }
        }
      }
      finalSlug = existing.slug // canonical disk casing for append (Docker.md stays slug `Docker`)
      let action = 'created'
      let finalTitle = name
      let finalBody = body
      let finalTagList = finalTags
      if (existing) {
        action = 'appended'
        finalTitle = String(title || '').trim() || existing.title
        finalTagList = normalizeTags([...existing.tags, ...finalTags])
        // Idempotent append: match the FULL appended block as a suffix, not
        // `split('\n\n---\n\n').pop()`, because a note body may itself contain
        // Markdown `---` rules and splitting cut the last section in half.
        const incoming = String(body || '').trim()
        const trimmedExisting = existing.body.trimEnd()
        const suffix = `\n\n---\n\n${incoming}`
        const alreadyThere = Boolean(incoming) && (trimmedExisting === incoming || trimmedExisting.endsWith(suffix))
        const tagsUnchanged = JSON.stringify(finalTagList) === JSON.stringify(normalizeTags(existing.tags))
        if (alreadyThere && tagsUnchanged && (typeof pinned !== 'boolean' || pinned === Boolean(existing.pinned))) {
          action = 'unchanged'
          finalBody = existing.body
        } else {
          // Only append the body section when new body text was actually added; if body is unchanged but
          // `tags` or `pinned` changed, keep body verbatim and still persist metadata changes to disk.
          finalBody = alreadyThere ? existing.body : `${existing.body}\n\n---\n\n${body}`.trim()
          if (alreadyThere) action = 'updated' // metadata-only change (tags/pinned), no body appended
        }
      }
      const finalPinned = typeof pinned === 'boolean' ? pinned : Boolean(existing?.pinned)
      if (action !== 'unchanged') {
        // Preserve original creation timestamp (`createdRaw` with time, fallback `date`), never mtime.
        const created = existing?.createdRaw || existing?.date || undefined
        const doc = frontmatter(finalTitle, live.key, finalTagList, created, finalPinned, existing?.fmLines) + finalBody + '\n'
        if (Buffer.byteLength(doc, 'utf8') > MAX_FILE_BYTES) {
          return { tooBig: true }
        }
        const targetPath = articlePath(this.root, live.dir, finalSlug)
        await writeFileAtomic(targetPath, doc)
        await this.refreshArticleLocked(live, finalSlug)
      }
      return { action, finalSlug, finalTitle, finalTagList, finalPinned, live }
      })
    } catch (err) {
      return { ok: false, error: String(err?.message || err) }
    }
    if (outcome.writeFailed) return { ok: false, error: `写入文件失败：${outcome.writeFailed}` }
    if (outcome.gone) return { ok: false, error: `项目已不存在：${target.key}` }
    if (outcome.dirUnsafe) return { ok: false, error: `项目目录不可安全写入：${outcome.dirUnsafe}` }
    if (outcome.tooBig) return { ok: false, error: `正文超过 ${MAX_FILE_BYTES} 字节上限` }
    if (outcome.slugExhausted) return { ok: false, error: '同名前缀文章过多，请显式指定 slug' }
    if (outcome.fileExistsSlug) return { ok: false, error: `目标文件已存在：${outcome.fileExistsSlug}（如需追加到原文请保持标题一致，否则请换一个 slug）` }
    if (outcome.slugConflict) return { ok: false, error: `目标文件名 slug "${providedSlug}" 已被不同标题的文章《${outcome.existingTitle}》占用；如需追加到该文请保持 title 与原文标题一致，否则请换一个 slug` }
    const { action, finalSlug: usedSlug, finalTitle, finalTagList, finalPinned } = outcome
    return {
      ok: true,
      action,
      autoClassified: !wanted,
      article: {
        id: `${outcome.live.key}/${usedSlug}`,
        slug: usedSlug,
        title: finalTitle,
        category: outcome.live.key,
        categoryLabel: outcome.live.label,
        tags: finalTagList,
        pinned: finalPinned,
        path: articlePath(this.root, outcome.live.dir, usedSlug).replace(/\\/g, '/'),
      },
    }
  }

  /** Edit an entry; a changed `category` (number) moves the file to that dir. */
  async update({ id, title, content, tags, project, category, pinned, baseRev } = {}) {
    await this.ensureReady()
    const wanted = project || category
    // Run inside the write lock and re-read from disk to never overwrite a concurrent update with stale data.
    const result = await this.withWriteLock(async () => {
      const article = matchArticleById(this.articles, id)
      if (!article) return { ok: false, error: `未找到文章：${String(id || '').trim()}` }
      const rawId = article.id
      // Re-read the file, not just the cache: an external editor may have
      // rewritten it since the last sync, and a call that only changes tags
      // would otherwise write the cached (older) body back over that edit.
      const sourceCategory = this.categoryByKey(article.category)
      if (!sourceCategory) return { ok: false, error: `分类不存在：${article.category}` }
      const fresh = await readArticle(this.root, sourceCategory, article.slug)
      if (!fresh) return { ok: false, error: `未找到文章：${rawId}` }
      if (baseRev !== undefined && baseRev !== null && String(baseRev) !== fresh.rev) {
        return { ok: false, conflict: true, error: '文章已被其他人或 AI 修改，请重新加载最新内容后再保存', article: toFullArticleDTO(fresh, sourceCategory, this.root) }
      }
      const base = fresh
      const target = wanted ? this.findCategory(wanted) : null
      if (wanted && !target) return { ok: false, error: `目标分类不存在：${wanted}` }
      const targetCategory = target || sourceCategory
      if (!targetCategory) return { ok: false, error: '目标分类不存在' }
      const finalTitle = typeof title === 'string' && title.trim() ? title.trim() : base.title
      const finalBody = typeof content === 'string' ? content.trim() : base.body
      // Never blank a note by accident when `content` was explicitly given as
      // empty/whitespace (same rule as `save`). Delete via `remove` instead.
      if (typeof content === 'string' && !finalBody) {
        return { ok: false, error: '正文不能为空（如需删除请用 wiki_remove）' }
      }
      const finalTags = Array.isArray(tags) ? normalizeTags(tags) : base.tags
      // Omit `pinned` to keep the current state — editing a note must never
      // silently unpin it.
      const finalPinned = typeof pinned === 'boolean' ? pinned : Boolean(base.pinned)
      // Registry mutations run on the same `_writeLock`, so `liveTarget` cannot
      // disappear mid-transaction; verify once and mkdir via the shared helper.
      const liveTarget = this.categoryByKey(targetCategory.key)
      if (!liveTarget) return { ok: false, error: `目标分类已被删除：${targetCategory.key}` }
      try {
        await ensureWritableCategoryDir(this.root, liveTarget.dir, { create: true })
      } catch (err) {
        return { ok: false, error: `目标项目目录不可安全写入：${String(err?.message || err)}` }
      }
      // 编辑保留原创建日期；`createdRaw` 含时分秒，`date` 是旧文件的日期回退。
      const created = base.createdRaw || base.date || undefined
      const targetPath = articlePath(this.root, liveTarget.dir, base.slug)
      const moving = liveTarget.key !== base.category
      const doc = frontmatter(finalTitle, liveTarget.key, finalTags, created, finalPinned, base.fmLines) + finalBody + '\n'
      if (Buffer.byteLength(doc, 'utf8') > MAX_FILE_BYTES) {
        return { ok: false, error: `正文超过 ${MAX_FILE_BYTES} 字节上限` }
      }
      if (moving) {
        // Publish atomically via publishFileExclusive (never overwrites an existing slug).
        try {
          await publishFileExclusive(targetPath, doc)
        } catch (error) {
          if (error && error.code === 'EEXIST') {
            return { ok: false, error: `目标分类里已有同名条目：${liveTarget.key}/${base.slug}` }
          }
          throw error
        }
        // Only drop the source once the target write succeeded. If the source
        // cannot be unlinked, roll the target back: leaving two copies behind
        // made every later retry fail with a phantom "already exists".
        // Source dir comes from `sourceCategory.dir` (never a stale object property).
        const sourcePath = articlePath(this.root, sourceCategory.dir, base.slug)
        try {
          await unlink(sourcePath)
        } catch (error) {
          if (!error || error.code !== 'ENOENT') {
            await unlink(targetPath).catch(() => {})
            return { ok: false, error: `移动失败，已回滚：${String(error?.message || error)}` }
          }
        }
      } else {
        await writeFileAtomic(targetPath, doc)
      }
      // Refresh only the affected entry instead of re-scanning the whole wiki.
      await this.refreshArticleLocked(liveTarget, base.slug, rawId)
      return {
        ok: true,
        moved: liveTarget.key !== base.category,
        article: {
          id: `${liveTarget.key}/${base.slug}`,
          slug: base.slug,
          title: finalTitle,
          category: liveTarget.key,
          categoryLabel: liveTarget.label,
          tags: finalTags,
          pinned: finalPinned,
          rev: createHash('sha1').update(doc).digest('hex').slice(0, 16),
        },
      }
    })
    return result
  }

  /**
   * Pin or unpin one article.
   *
   * Kept separate from `update` because this is the one action the panel fires
   * from a row button — routing it through `update` would mean sending the
   * whole body back and forth just to flip a flag.
   */
  async setPinned({ id, pinned } = {}) {
    await this.ensureReady()
    const next = Boolean(pinned)
    return this.withWriteLock(async () => {
      const current = matchArticleById(this.articles, id)
      if (!current) return { ok: false, error: `未找到文章：${String(id || '').trim()}` }
      const cat = this.categoryByKey(current.category)
      if (!cat) return { ok: false, error: `分类不存在：${current.category}` }
      const article = await readArticle(this.root, cat, current.slug)
      if (!article) {
        this.commitArticles(this.articles.filter(a => a.id !== current.id))
        return { ok: false, error: `文章已被外部删除：${current.id}` }
      }
      const doc = frontmatter(article.title, article.category, article.tags, article.createdRaw || article.date, next, article.fmLines) + article.body + '\n'
      if (Buffer.byteLength(doc, 'utf8') > MAX_FILE_BYTES) {
        return { ok: false, error: `正文超过 ${MAX_FILE_BYTES} 字节上限` }
      }
      try {
        await ensureWritableCategoryDir(this.root, cat.dir, { create: false })
      } catch (err) {
        return { ok: false, error: `项目目录不可安全写入：${String(err?.message || err)}` }
      }
      const file = articlePath(this.root, cat.dir, article.slug)
      await writeFileAtomic(file, doc)
      await this.refreshArticleLocked(cat, article.slug)
      return { ok: true, id: article.id, pinned: next }
    })
  }

  async remove({ id } = {}) {
    await this.ensureReady()
    return this.withWriteLock(async () => {
      const article = matchArticleById(this.articles, id)
      if (!article) return { ok: false, error: `未找到文章：${String(id || '').trim()}` }
      const cat = this.categoryByKey(article.category)
      if (!cat) return { ok: false, error: `分类不存在：${article.category}` }
      try {
        await ensureWritableCategoryDir(this.root, cat.dir, { create: false })
      } catch (err) {
        this.commitArticles(this.articles.filter(a => a.id !== article.id))
        return { ok: false, error: `分类目录不可安全访问，未删除任何外部文件：${String(err?.message || err)}` }
      }
      await unlink(articlePath(this.root, cat.dir, article.slug)).catch((error) => {
        if (!error || error.code !== 'ENOENT') throw error
      })
      this.commitArticles(this.articles.filter(a => a.id !== article.id))
      return { ok: true, id: article.id, title: article.title, deleted: true }
    })
  }

  /** Validate + create one category inside a `RegistryState` (`{ map, retired, retiredDirs }`). */
  createCategoryIn(state, { key, label, icon, order, keywords, dir } = {}) {
    const registry = state.map
    const wantedLabel = normalizeProjectName(String(label || '').trim() || String(key || '').trim())
    if (!wantedLabel) return { ok: false, error: '项目需要名字' }
    const existing = [...registry.values()].find(item =>
      item.label.toLowerCase() === wantedLabel.toLowerCase() ||
      (key && item.key === formatNo(key)) ||
      (dir && item.dir.toLowerCase() === String(dir).toLowerCase()))
    if (existing) {
      return { ok: true, existed: true, category: existing }
    }
    const rawDir = typeof dir === 'string' ? dir : ''
    if (rawDir && rawDir !== rawDir.trim()) {
      return { ok: false, error: `文件夹名「${rawDir}」首尾不能包含空格` }
    }
    const rawDirTrimmed = rawDir.trim()
    if (rawDirTrimmed && !isValidCategoryDir(rawDirTrimmed)) {
      return { ok: false, error: `文件夹名「${rawDirTrimmed}」不合法（不能是 . / .. / 以点开头的隐藏目录 / _icons / Windows 设备名或含路径分隔符）` }
    }
    let folder = (String(dir || '').trim() || slugify(wantedLabel)).replace(/[. ]+$/, '').slice(0, 80)
    if (!isValidCategoryDir(folder)) {
      return { ok: false, error: '文件夹名不合法' }
    }
    const usedDirs = new Set([...registry.values()].map(item => item.dir).concat([...state.retiredDirs]))
    const usedLower = new Set([...usedDirs].map(d => String(d).toLowerCase()))
    if (usedLower.has(folder.toLowerCase())) {
      const baseFolder = folder
      let resolvedFolder = ''
      for (let i = 2; i <= 9999; i += 1) {
        // slice width adapts to `${i}` digit count so length NEVER exceeds 80 chars
        const suffix = `-${i}`
        const next = `${baseFolder.slice(0, 80 - suffix.length)}${suffix}`
        if (isValidCategoryDir(next) && !usedLower.has(next.toLowerCase())) { resolvedFolder = next; break }
      }
      if (!resolvedFolder) return { ok: false, error: '同名文件夹过多，无法分配唯一文件夹名，请显式指定 dir' }
      folder = resolvedFolder
    }

    // Permanent number = max(all live numbers, all retired numbers) + 1, never reused.
    let n = 0
    for (const k of registry.keys()) {
      const parsed = Number(k)
      if (Number.isInteger(parsed) && parsed > n) n = parsed
    }
    for (const k of state.retired) {
      const parsed = Number(k)
      if (Number.isInteger(parsed) && parsed > n) n = parsed
    }
    n += 1
    if (n > MAX_CATEGORY_NO) return { ok: false, error: `分类编号已用尽（最多 ${MAX_CATEGORY_NO}）` }
    const keyStr = formatNo(n)
    const maxOrder = [...registry.values()]
      .filter(item => !item.fallback)
      .reduce((acc, item) => Math.max(acc, Number(item.order) || 0), 0)
    const nextOrder = Number.isFinite(order) ? order : maxOrder + 10
    let finalLabel = wantedLabel
    const usedLabelsLower = new Set()
    for (const item of registry.values()) {
      usedLabelsLower.add(item.label.toLowerCase())
      usedLabelsLower.add(item.dir.toLowerCase())
    }
    const labelUsed = (candidate) => usedLabelsLower.has(candidate.toLowerCase())
    if (labelUsed(finalLabel)) {
      let resolvedLabel = ''
      for (let n2 = 2; n2 <= 9999; n2 += 1) {
        const cand = `${wantedLabel} (${n2})`
        if (!labelUsed(cand)) { resolvedLabel = cand; break }
      }
      if (!resolvedLabel) return { ok: false, error: '同名项目过多，无法分配唯一名称，请换一个名字' }
      finalLabel = resolvedLabel
    }
    registry.set(keyStr, {
      key: keyStr,
      label: finalLabel,
      icon: typeof icon === 'string' && icon.trim() ? icon.trim() : defaultIconFor(keyStr),
      dir: folder,
      order: nextOrder,
      keywords: Array.isArray(keywords) && keywords.length ? keywords : [wantedLabel],
      fallback: false,
    })
    return { ok: true, existed: false, key: keyStr, folder }
  }

  async addCategory(args = {}) {
    await this.ensureReady()
    // Delegate to the single batch transaction engine (`addCategories` with 1 row) — ONE rollback path for both.
    const batch = await this.addCategories({ rows: [args] })
    if (!batch.ok) return { ok: false, error: batch.error || '创建项目失败' }
    const first = batch.rows[0]
    return {
      ok: true,
      existed: Boolean(first?.existed),
      category: first?.key ? this.categoryByKey(first.key) : null,
      categories: this.categories,
    }
  }

  /** Create many categories atomically (all-or-nothing preflight on a cloned `RegistryState` draft). */
  async addCategories({ rows } = {}) {
    await this.ensureReady()
    if (!Array.isArray(rows) || rows.length === 0) return { ok: false, error: '需要 rows 数组' }
    let results = []
    const createdDirs = [] // dirs WE created in this transaction; cleaned up by the SINGLE outer catch on ANY failure
    try {
      await this.withRegistryTransaction(async (state) => {
        results = []
        const draft = {
          map: new Map(state.map),
          retired: new Set(state.retired),
          retiredDirs: new Set(state.retiredDirs),
        }
        for (const row of rows) {
          const rawDirInput = row && typeof row.dir === 'string' ? row.dir : ''
          if (rawDirInput && rawDirInput !== rawDirInput.trim()) {
            results.push({ ok: false, label: row?.label || '', key: '', dir: '', icon: '', existed: false, error: '文件夹名 dir 首尾不能包含空格' })
            return false
          }
          const result = this.createCategoryIn(draft, row || {})
          const resolvedKey = result.category ? result.category.key : (result.key || '')
          const entry = {
            ok: result.ok !== false,
            label: row?.label || '',
            key: resolvedKey,
            dir: result.category ? result.category.dir : (result.folder || ''),
            icon: result.category ? result.category.icon : (resolvedKey ? (draft.map.get(resolvedKey)?.icon || '') : ''),
            existed: result.existed === true,
            ...(result.error ? { error: result.error } : {}),
          }
          results.push(entry)
          if (result.ok !== false && !entry.existed && resolvedKey) entry.label = draft.map.get(resolvedKey).label
        }
        if (results.some(item => !item.ok)) return false
        // Create/verify directories BEFORE writing categories.json. Any throw bubbles straight to the
        // outer catch — ONE rollback site cleans every directory this transaction created (`rmdir` only
        // removes empty dirs, so pre-existing non-empty folders can never lose data).
        for (const item of results) {
          if (item.ok && !item.existed && item.dir) {
            const absDir = join(this.root, item.dir)
            let existedOnDisk = true
            try { await lstat(absDir) } catch (e) { if (e?.code === 'ENOENT') existedOnDisk = false; else throw e }
            await ensureWritableCategoryDir(this.root, item.dir, { create: true })
            if (!existedOnDisk) createdDirs.push(absDir)
          }
        }
        state.map.clear()
        for (const [k, v] of draft.map) state.map.set(k, v)
        const changed = results.some(item => item.ok && !item.existed)
        return changed
      })
    } catch (err) {
      // Single unified rollback for mkdir errors AND writeRegistryFileNow / lock / JSON errors alike.
      for (const d of [...createdDirs].reverse()) {
        try { await rmdir(d) } catch { /* non-empty or already gone */ }
      }
      const msg = String(err?.message || err)
      if (!results.length) results = rows.map((row) => ({ ok: false, label: row?.label || '', key: '', dir: '', icon: '', existed: false, error: msg }))
      // Match docs/API.md: `existed: true` rows keep their real key/dir/icon; uncommitted new rows have blank key/dir/icon.
      const cleanRows = results.map((it) => (it.existed
        ? { ...it, ok: false, error: it.error || msg }
        : { ok: false, label: it.label, key: '', dir: '', icon: '', existed: false, error: it.error || msg }))
      return { ok: false, error: msg, created: 0, skipped: 0, rows: cleanRows, categories: this.categories }
    }
    const failed = results.find(item => item.ok === false)
    if (failed) {
      // Whole batch was NOT persisted: report created=0 / skipped=0; blank ghost keys ONLY on
      // would-be-NEW rows (`ok && !existed`); rows matching an ALREADY-EXISTING category keep their real key/dir/icon.
      const cleanRows = results.map((it) => (it.ok && !it.existed ? { ...it, key: '', dir: '', icon: '' } : it))
      return {
        ok: false,
        error: failed.error || '批量创建项目失败，整批未写入',
        created: 0,
        skipped: 0,
        rows: cleanRows,
        categories: this.categories,
      }
    }
    return {
      ok: true,
      created: results.filter(item => !item.existed).length,
      skipped: results.filter(item => item.existed).length,
      rows: results,
      categories: this.categories,
    }
  }

  async updateCategory({ key, label, icon, order, keywords } = {}) {
    await this.ensureReady()
    let error = ''
    let changed = false
    await this.withRegistryTransaction(async (state) => {
      const registry = state.map
      const no = formatNo(key)
      const current = no ? registry.get(no) : null
      if (!current) {
        error = `分类编号不存在：${key}`
        return false
      }
      const nextLabel = typeof label === 'string' && label.trim() ? normalizeProjectName(label) : current.label
      if (nextLabel !== current.label) {
        const clash = [...registry.values()].find(item =>
          item.key !== no && (item.label.toLowerCase() === nextLabel.toLowerCase() || item.dir.toLowerCase() === nextLabel.toLowerCase()))
        if (clash) {
          error = `项目名「${nextLabel}」与现有项目「${clash.label}」（编号 ${clash.key}）冲突，请换一个不歧义的名字`
          return false
        }
      }
      const next = {
        ...current,
        label: nextLabel,
        icon: typeof icon === 'string' && icon.trim() ? icon.trim() : current.icon,
        order: Number.isFinite(order) ? order : current.order,
        keywords: Array.isArray(keywords) ? keywords.filter(k => typeof k === 'string') : current.keywords,
      }
      changed = next.label !== current.label || next.icon !== current.icon ||
        next.order !== current.order ||
        JSON.stringify(next.keywords) !== JSON.stringify(current.keywords || [])
      if (changed) registry.set(no, next)
      return changed
    })
    if (error) return { ok: false, error }
    return { ok: true, category: this.categoryByKey(formatNo(key)), categories: this.categories }
  }

  async removeCategory({ key } = {}) {
    await this.ensureReady()
    let error = ''
    let noteCount = 0
    let keptDir = ''
    let retiredNo = ''
    await this.withRegistryTransaction(async (state) => {
      const registry = state.map
      const no = formatNo(key)
      const current = no ? registry.get(no) : null
      if (!current) {
        error = `项目编号不存在：${key}`
        return false
      }
      if (current.fallback) {
        error = '归档是兜底项目，不能删除'
        return false
      }
      noteCount = (await listCategoryMarkdownFiles(this.root, current.dir)).length
      keptDir = current.dir
      retiredNo = no
      registry.delete(no)
      state.retired.add(no)
      state.retiredDirs.add(current.dir)
      return true
    })
    if (error) return { ok: false, error }
    return {
      ok: true,
      retired: retiredNo,
      keptFolder: true,
      remainingArticles: noteCount,
      keptDir,
      categories: this.categories,
    }
  }

  async reorderCategories({ order } = {}) {
    await this.ensureReady()
    if (!Array.isArray(order) || order.length === 0) return { ok: false, error: '需要按顺序给出分类编号数组' }
    let changed = false
    let error = ''
    await this.withRegistryTransaction(async (state) => {
      const registry = state.map
      const fallbackNo = [...registry.values()].find(item => item.fallback)?.key || ''
      const seen = new Set()
      for (const raw of order) {
        const no = formatNo(raw)
        if (!no || !registry.has(no)) { error = `分类编号不存在：${raw}`; return false }
        if (no === fallbackNo || registry.get(no).fallback) { error = '归档固定排在最后，不能放入排序数组'; return false }
        if (seen.has(no)) { error = `编号重复出现：${no}`; return false }
        seen.add(no)
      }
      const beforeOrder = new Map([...registry.entries()].map(([k, v]) => [k, v.order]))
      const movable = [...registry.values()].filter(item => !item.fallback).map(item => item.key)
      let position = 10
      for (const raw of order) {
        const no = formatNo(raw)
        registry.set(no, { ...registry.get(no), order: position })
        position += 10
      }
      const remaining = movable
        .filter(k => !seen.has(k))
        .sort((a, b) => {
          const oa = Number(registry.get(a)?.order)
          const ob = Number(registry.get(b)?.order)
          const da = Number.isFinite(oa) ? oa : 0
          const db = Number.isFinite(ob) ? ob : 0
          return da - db || a.localeCompare(b)
        })
      for (const k of remaining) {
        registry.set(k, { ...registry.get(k), order: position })
        position += 10
      }
      if (fallbackNo) registry.set(fallbackNo, { ...registry.get(fallbackNo), order: position })
      changed = [...registry.keys()].some(k => registry.get(k).order !== beforeOrder.get(k))
      return changed
    })
    if (error) return { ok: false, error }
    return { ok: true, categories: this.categories }
  }

  /* ---------------- icon library ---------------- */

  /** List every icon available to categories: uploaded files plus built-ins. */
  async listIcons() {
    await this.ensureReady()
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
    await this.ensureReady()
    const clean = String(key || '').trim().toLowerCase()
    if (!ICON_KEY_RE.test(clean)) {
      return { ok: false, error: '图标 key 只能用小写字母、数字、- 和 _，且不超过 40 字符' }
    }
    const parsed = parseSvgIcon(svg)
    if (parsed.error) return { ok: false, error: parsed.error }
    // Validate the CLEANED document size BEFORE touching disk: escaping `&` -> `&amp;`
    // during sanitisation can inflate a 55KB upload past 64KB, which would then be
    // rejected by `parseSvgIcon` on reload and silently disappear from the library.
    const cleaned = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${parsed.viewBox}">${parsed.body}</svg>\n`
    const cleanedBytes = Buffer.byteLength(cleaned, 'utf8')
    if (cleanedBytes > MAX_ICON_BYTES) {
      return { ok: false, error: `清洗后的 SVG 超过 ${MAX_ICON_BYTES} 字节上限（转义后 ${cleanedBytes} 字节），请精简图形后重试` }
    }

    return this.withWriteLock(async () => {
      const dir = join(this.root, ICON_DIR)
      await mkdir(dir, { recursive: true })
      const file = join(dir, `${clean}.svg`)
      if (overwrite) {
        await writeFileAtomic(file, cleaned)
      } else {
        // Exclusive atomic publish: NEVER stat-then-write, and NEVER swallow EACCES/EBUSY
        // as "not exists". Only EEXIST (target really exists) maps to the friendly message.
        try {
          await publishFileExclusive(file, cleaned)
        } catch (error) {
          if (error && error.code === 'EEXIST') {
            return { ok: false, error: `图标 ${clean} 已存在；要替换请传 overwrite: true` }
          }
          throw error
        }
      }
      await this.reloadIconsLocked()
      this.syncWatchers()
      return { ok: true, key: clean, viewBox: parsed.viewBox, bytes: cleanedBytes }
    })
  }

  /** Delete an uploaded icon. Categories still pointing at it fall back to folder. */
  async removeIcon({ key } = {}) {
    await this.ensureReady()
    const clean = String(key || '').trim().toLowerCase()
    if (!ICON_KEY_RE.test(clean)) return { ok: false, error: '图标 key 不合法' }
    return this.withWriteLock(async () => {
      const file = join(this.root, ICON_DIR, `${clean}.svg`)
      try {
        await unlink(file)
      } catch (error) {
        if (error && error.code === 'ENOENT') return { ok: false, error: `图标 ${clean} 不存在` }
        throw error
      }
      await this.reloadIconsLocked()
      return { ok: true, key: clean }
    })
  }

  call(method, args = {}) {
    // Panel bridge surface: exactly the methods the sidebar panel calls.
    // Use a Map so `method: 'constructor'` / `'__proto__'` never resolve to an
    // Object.prototype member and crash with a TypeError (HTTP 500).
    const table = new Map([
      ['snapshot', async () => { await this.ensureReady(); return this.snapshot() }],
      ['get', () => this.get(args)],
      ['search', () => this.search(args)],
      ['setPinned', () => this.setPinned(args)],
      ['save', () => this.save(args)],
      ['update', () => this.update(args)],
      ['remove', () => this.remove(args)],
      ['addCategory', () => this.addCategory(args)],
    ])
    const run = table.get(method)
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
    conflict: { type: 'boolean' },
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
    retired: { type: 'string' },
    keptFolder: { type: 'boolean' },
    remainingArticles: { type: 'number' },
    keptDir: { type: 'string' },
    title: { type: 'string' },
    deleted: { type: 'boolean' },
    pinned: { type: 'boolean' },
    // `search` echoes the normalised query back. Without this declaration the
    // strict output schema rejects the result, so the call fails after it has
    // already done the work.
    query: { type: 'string' },
  },
}

/**
 * Render a tool result for the model.
 *
 * DSH calls `render(args, value)`: the first argument is the invoking argument
 * object, the second the value the tool returned. The first parameter must stay
 * unused — rendering it produces "[object Object]" in every result.
 */
function render(_args, value) {
  if (value && value.conflict) {
    // Give the model the actual latest revision + body so it can merge directly
    // instead of only seeing a bare "failed" string and having to call wiki_get.
    return [{ type: 'text', text: `并发冲突（未覆盖他人修改）：${value.error || '文章已被修改'}。最新版本如下，请合并后用新的 baseRev 重新提交：\n${JSON.stringify({ conflict: true, article: value.article || null })}` }]
  }
  if (value && value.ok === false && value.error) {
    return [{ type: 'text', text: `失败：${value.error}` }]
  }
  return [{ type: 'text', text: JSON.stringify(value) }]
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
    async execute(args, exec) {
      try {
        return await tool.execute(args || {}, exec)
      } catch (err) {
        // Uniform tool contract: unexpected IO / cross-process lock failures surface as `{ ok:false, error }`
        // rather than an unstructured tool crash (OUTPUT_SCHEMA always allows `error` alongside `ok:false`).
        return { ok: false, error: String(err?.message || err) }
      }
    },
  })

  define({
    name: 'wiki_save',
    description: '保存一篇 Markdown 文章到 Wiki。用 project 指定项目（编号或名字），项目不存在会报错；不传则按关键词自动归类，匹配不到落归档。同项目同标题（同文件名）文章会追加内容并合并标签，不覆盖；与上次追加内容完全相同则返回 unchanged（幂等）；显式传入的 slug 若已被另一标题的文章占用则报错拒绝（绝不静默合并无关文章）。返回精简 article 摘要（不含 rev，需乐观锁请用 wiki_get 读取）。',
    parameters: {
      title: { type: 'string', description: '条目标题；留空则取正文首个 # 标题' },
      content: { type: 'string', required: true, description: '知识正文，Markdown' },
      project: { type: 'string', description: '项目编号或名字，如 "03" 或「网络」；留空自动归类' },
      category: { type: 'string', description: 'project 的别名，二选一即可；两者都传时以 project 为准' },
      tags: { type: 'array', items: { type: 'string' }, description: '可选标签' },
      slug: { type: 'string', description: '可选文件名；留空按标题生成' },
      pinned: { type: 'boolean', description: '是否置顶；不传保持原状（新建时为 false）' },
    },
    execute: (args) => wiki.save(args || {}),
  })

  define({
    name: 'wiki_list',
    description: '列出 Wiki 文章，可按项目编号/名称/文件夹名或关键词筛选。每条返回 id、category（编号）、categoryLabel（名字）、categoryDir（文件夹）、title、tags、summary、path。',
    parameters: {
      project: { type: 'string', description: '项目编号、名字或文件夹名，如 "01" 或「网络」；留空列出全部' },
      category: { type: 'string', description: 'project 的别名' },
      query: { type: 'string', description: '按标题、标签或正文筛选' },
    },
    execute: (args) => wiki.list(args || {}),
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
    description: '修改一篇文章：改标题、正文、标签、置顶状态，或把它移到另一个项目（传 project）。项目用编号或名字指定，其他字段不传则保持原样。',
    parameters: {
      id: { type: 'string', required: true, description: '文章 ID，格式 编号/文件名，如 "03/xxx"' },
      title: { type: 'string', description: '新标题' },
      content: { type: 'string', description: '新正文（非空字符串，不传则保持原正文；不要传空字符串，删文章请用 wiki_remove）' },
      project: { type: 'string', description: '移到哪个项目（编号或名字）' },
      category: { type: 'string', description: 'project 的别名' },
      tags: { type: 'array', items: { type: 'string' }, description: '新标签' },
      pinned: { type: 'boolean', description: '是否置顶（true 置顶，false 取消；不传保持原状）' },
      baseRev: { type: 'string', description: '可选：wiki_get 返回的 article.rev，用于并发冲突检查（不一致返回 conflict:true 不覆盖）' },
    },
    execute: (args) => wiki.update(args || {}),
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
    description: '全文搜索 Wiki 的文章：搜标题、标签和正文。返回命中的文章（id、category 编号、categoryLabel 名字、title、tags、summary、date、snippet、matchedIn 命中位置 title/tags/body），用来快速找内容而不必逐篇读。',
    parameters: {
      query: { type: 'string', required: true, description: '搜索词' },
      project: { type: 'string', description: '限定在某个项目内搜索（编号或名字），可选' },
      category: { type: 'string', description: 'project 的别名' },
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
      dir: { type: 'string', description: '文件夹名；不填按名称生成' },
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
    description: '批量新建项目（一张表一次建好）。按表格顺序分配编号；同名项目自动跳过，可重复调用。返回 rows 每项含 key（编号）、label、dir、icon、existed、ok（失败行附 error）。',
    parameters: {
      rows: {
        type: 'array',
        required: true,
        description: '项目表，每行一个项目',
        items: {
          type: 'object',
          properties: {
            label: { type: 'string', required: true, description: '项目名字（必填），如「网络」' },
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
 * Reject a write that did not come from our own panel.
 *
 * Two independent checks, because either one alone has a hole:
 *  - Content-Type must be application/json. A cross-site HTML form or a
 *    `no-cors` fetch can only send text/plain, multipart, or urlencoded, so
 *    requiring JSON forces a CORS preflight that this server never approves.
 *  - Origin, when present, must match the Host the request arrived on. Browsers
 *    always send Origin on cross-origin POST; a same-origin panel request
 *    matches. Non-browser callers omit it, which the session check already
 *    covers.
 *
 * Returns an error string, or null when the request may proceed.
 */
function rejectForeignWrite(req) {
  const method = String(req.method || 'GET').toUpperCase()
  if (method === 'GET' || method === 'HEAD') return null
  const ctype = String(req.headers['content-type'] || '').toLowerCase()
  if (!ctype.includes('application/json')) {
    return 'Content-Type must be application/json'
  }
  const origin = req.headers.origin
  if (origin) {
    let originHost = ''
    try { originHost = new URL(origin).host } catch { return 'Origin is not a valid URL' }
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim()
    if (host && originHost !== host) return 'Origin does not match Host'
  }
  return null
}

function sendJson(res, value, status = 200) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Read a JSON request body.
 *
 * 3× the file limit: JSON escaping (`"` → `\"`, newlines) inflates a large note
 * past a limit equal to `MAX_FILE_BYTES`, rejecting bodies the editor can
 * legitimately produce. Over the limit we stop buffering but keep draining so
 * the caller can still write a clean 413 instead of dropping the socket and
 * surfacing a network error.
 */
function readJsonBody(req, limit = MAX_FILE_BYTES * 3) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const settle = (fn, val) => { if (settled) return; settled = true; fn(val) }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        settle(reject, Object.assign(new Error('请求体过大'), { status: 413 }))
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      if (chunks.length === 0) return settle(resolve, {})
      try { settle(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch { settle(reject, new Error('请求体不是合法 JSON')) }
    })
    req.on('error', (e) => settle(reject, e))
    req.on('aborted', () => settle(reject, new Error('请求已中止')))
    req.on('close', () => { if (!req.readableEnded) settle(reject, new Error('请求已中止')) })
  })
}

function registerBridge(ctx, wiki) {
  /**
   * Panel ↔ Host bridge, on the Web server every bundle already shares.
   *
   * `ctx.webServer.register({ kind: 'exact', path, auth: 'required', handler })`
   * is the documented route API (`@deepseek-ai/dsh-host-webserver`). It speaks
   * raw `node:http` req/res — not `fetch` Request/Response — so the handler
   * writes the response itself.
   *
   * `auth: 'required'` is correct: the route only serves the same-origin panel,
   * answers no CORS headers, and exposes nothing but the local user's notes.
   */
  const server = ctx.get('webServer') || ctx.webServer
  if (!server?.register) {
    ctx.logger?.warn?.('[wiki] webServer is unavailable; the panel API is not mounted')
    return
  }

  const handler = async (req, res) => {
    try {
      const bad = rejectForeignWrite(req)
      if (bad) return sendJson(res, { ok: false, error: bad }, bad.startsWith('Content-Type') ? 415 : 403)
      if (req.method === 'GET') {
        // 防回归锚点：读接口的安全依赖「不返回 Access-Control-Allow-Origin + auth:'required' 会话鉴权」。
        // 切勿给 /api/wiki 或 /api/wiki/stream 开启 CORS 头，否则跨站脚本将能直接读取用户全部笔记。
        await wiki.ensureReady()
        return sendJson(res, wiki.snapshot())
      }
      if (req.method !== 'POST') return sendJson(res, { ok: false, error: '不支持的方法' }, 405)
      let payload = {}
      try { payload = await readJsonBody(req) }
      catch (error) { return sendJson(res, { ok: false, error: String(error.message || error) }, error.status || 400) }
      const method = typeof payload?.method === 'string' ? payload.method : ''
      if (!method) return sendJson(res, { ok: false, error: '缺少 method' }, 400)
      return sendJson(res, await wiki.call(method, payload.args || {}))
    } catch (error) {
      return sendJson(res, { ok: false, error: String(error?.message || error) }, 500)
    }
  }

  const streamHandler = async (req, res) => {
    // 防回归锚点：SSE 同样依赖同源策略（禁止加 Access-Control-Allow-Origin）+ `auth: 'required'`。
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, { ok: false, error: 'SSE 仅支持 GET' }, 405)
    try {
      await wiki.ensureReady()
    } catch (err) {
      return sendJson(res, { ok: false, error: String(err?.message || err) }, 503)
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    const sink = {
      push: (snap) => {
        try { res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`) } catch {}
      },
      close: () => { try { res.end() } catch {} },
    }
    // Register before sending the initial snapshot so no update is missed.
    wiki._subscribers.add(sink)
    sink.push(wiki.snapshot())
    const cleanup = () => { wiki._subscribers.delete(sink) }
    req.on('close', cleanup)
    req.on('aborted', cleanup)
    res.on('close', cleanup)
  }

  ctx.effect(() => {
    const dispose = server.register({
      kind: 'exact',
      path: '/api/wiki',
      auth: 'required',
      handler,
    })
    const disposeStream = server.register({
      kind: 'exact',
      path: '/api/wiki/stream',
      auth: 'required',
      handler: streamHandler,
    })
    return () => {
      try { Promise.resolve(dispose()).catch(() => {}) } catch {}
      try { Promise.resolve(disposeStream()).catch(() => {}) } catch {}
    }
  }, 'wiki: HTTP bridge')
}

/* ------------------------------------------------------------------ */

export const inject = ['tools', 'webServer']

export function apply(ctx, config) {
  const wiki = new WikiService(config, { logger: ctx.logger })
  // THE single `wiki.close()` disposer (runs whether `webServer` is present or not).
  ctx.effect(() => () => { try { wiki.close() } catch {} }, 'wiki: service lifecycle')
  ctx.provide('wikiService', wiki)
  registerTools(ctx, wiki)
  registerBridge(ctx, wiki)

  // Tell the browser side to re-fetch this plugin's client bundle. Without
  // this the panel keeps running the copy it loaded at page start, so edits to
  // client.js never appear until the whole app restarts.
  ctx.effect(() => {
    const cm = ctx.get('clientModules')
    if (cm && typeof cm.rebuilt === 'function') cm.rebuilt('@local/wiki')
  }, 'wiki: client reload')
}
