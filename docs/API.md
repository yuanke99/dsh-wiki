# Wiki 使用说明（给 AI）

左侧栏「Wiki」是一个 Markdown 知识库。你通过工具读写它，不需要碰文件系统。

## 安装时：必须问用户两个位置

本插件不预设安装位置，也不预设数据目录。装到用户机器上时，先问清楚：

1. **插件放哪个目录**——要长期保留（`install_bundle` 登记的是符号链接，源目录删掉插件就失效）。
2. **文章存哪个目录**——用户的知识库位置，可能想放同步盘。

第二个问题的答案写进插件行的 `config.wikiRoot`：

```yaml
- insert:
    - id: wiki
      name: '@local/wiki'
      config:
        wikiRoot: 'D:/OneDrive/Wiki'
```

不填则退回 `$DSH_HOME/Wiki`。**不要自己替用户决定**，尤其是数据目录。`wikiRoot` 支持指向同步盘或符号链接目录：插件启动时会用 `realpath` 把它固化为真实路径基准（只拒绝各项目子目录自身是联接点/重解析点，不拒绝 `wikiRoot` 本身配置了软链）。

## 数据模型

- **项目**：主页上的卡片，由一个图标和一个名字组成。每个项目有一个**编号**（`01`、`02`……）。
- **编号是永久身份**：项目改名、换图标、调顺序，编号都不变；文章按编号归属。
- **归档**：一个特殊项目，永远排在最后，是自动归类的兜底去处，不能被删除。
- **命名规则**：项目名字若以英文字母开头，首字母自动大写（`nginx` → `Nginx`）。中文或其他字符开头则保持原样。

## 工具

### 保存文章 `wiki_save`

```json
{
  "title": "字符串，留空则取正文首个 # 标题",
  "content": "Markdown 正文（必填）",
  "project": "项目编号或名字，留空则自动归类",
  "category": "project 的别名，二者都传时以 project 为准",
  "tags": ["可选", "标签"],
  "slug": "可选，自定义文件名",
  "pinned": "可选，是否置顶；不传保持原状（新建时为 false）"
}
```

规则：
- 不传 `project` 时按关键词自动匹配项目；匹配不到进归档。
- 传了 `project`（编号或名字）就存到该项目，不做关键词匹配；**项目不存在时返回错误**，不会偷偷按关键词归类。
- 同项目**同名文章**（未显式传 `slug` 时按标题生成文件名且标题一致；或显式传 `slug` 且该文件已有 `title` 与本次 `title` 一致，大小写不敏感）会**追加**内容并合并标签，不覆盖。
- **绝不静默合并无关文章**：未传 `slug` 但按标题生成的文件名已被另一标题的文章占用时，自动改用 `-2`、`-3` 新文件名；显式传 `slug` 但该 `slug` 已属于另一标题的文章时，直接返回 `ok: false` 报错（不会追加到旧文尾部，也不会改写旧文标题）。
- **幂等**：如果这次要追加的内容和文件里最后一段完全相同（比如网络重试、任务重跑），不会重复追加，返回 `action: "unchanged"`；首次写入返回 `action: "created"`，真正追加返回 `action: "appended"`。
- **返回精简摘要**：成功返回 `{ ok: true, action, autoClassified, article: { id, slug, title, category, categoryLabel, tags, pinned, path } }`——`article` **不含 `rev`/`date`/`summary`**。后续调用 `wiki_update` 需要 `baseRev` 乐观锁时，请先调 `wiki_get` 拿 `article.rev`。

### 列文章 `wiki_list`

```json
{ "project": "项目编号或名字，可选", "query": "按标题/标签/正文搜索，可选" }
```

返回每篇文章含 `id`（`编号/文件名`）、`category`（项目编号）、`categoryLabel`（项目名字）、`categoryDir`（文件夹名）、`title`、`tags`、`summary`、`path`（完整路径），以及展示元数据 `slug`、`date`、`pinned`、`rev`、`updatedAt`（白名单字段，绝不包含正文 `body` 或内部写回字段 `fmLines`/`stamp`/`createdRaw`）。`project` 传编号、名字或文件夹名都能匹配；传了不存在的项目返回错误，不会静默列出全部。

### 读全文 `wiki_get`

```json
{ "id": "编号/文件名，如 01/reinstall-debian13" }
```

### 搜索 `wiki_search`

```json
{ "query": "sing-box", "project": "03", "limit": 30 }
```

搜标题、标签和正文全文。返回命中的文章（与快照文章一致的 `id`/`category`/`categoryLabel`/`slug`/`title`/`tags`/`date`/`summary`/`pinned` 字段，外加 `matchedIn`（`title`/`tags`/`body`）和正文片段 `snippet`）。`project` 可选，用来限定某个项目；`category` 是它的别名，二者都传时以 `project` 为准。

### 新建项目 `wiki_category_add`

```json
{
  "label": "项目名字（必填）",
  "dir": "可选的文件夹名（不传按名字生成，重名自动加后缀；不能是 . / .. / 以点开头的隐藏目录 / _icons / Windows 设备名，违者报错）",
  "icon": "图标 key 或单个 emoji，可选",
  "keywords": ["自动归类用的关键词"],
  "order": 10
}
```

自动分配下一个编号。返回的 `category.key` 就是编号。

### 批量新建项目 `wiki_category_table`

```json
{
  "rows": [
    { "label": "网络", "icon": "network", "keywords": ["bgp", "ospf"] },
    { "label": "数据库", "icon": "database", "keywords": ["mysql"] }
  ]
}
```

按表格顺序分配编号；同名项目自动跳过，可重复调用。采用整批原子校验：任意一行参数非法（或目录创建失败）则**整批不写入**（磁盘与 `categories.json` 均不变，已预建的空目录会回滚），返回 `ok: false`、`created: 0`、`skipped: 0`。失败时 `rows` 每行的规则是：
- 参数非法的行：`{ ok: false, label, key: '', dir: '', icon: '', existed: false, error }`；
- 本批**新建但未提交**的行（无论是预检失败还是 mkdir/写盘异常回滚）：`ok: false`、`key`/`dir`/`icon` 全部为空字符串（**绝不返回幽灵编号**）；
- 本批中**命中已有项目而跳过**的行（`existed: true`）：保留其真实存在的 `key`/`dir`/`icon`（这些项目本来就在 `categories.json` 里）。

成功时 `rows` 每行返回 `{ ok: true, label, key, dir, icon, existed }`。

### 修改项目 `wiki_category_update`

```json
{ "key": "项目编号", "label": "新名字", "icon": "新图标", "order": 20, "keywords": ["关键词1", "关键词2"] }
```

编号不变。`label`/`icon`/`order`/`keywords` 不传则保持原值（`keywords` 用于自动归类）。

### 调整项目顺序 `wiki_category_reorder`

```json
{ "order": ["03", "01", "04"] }
```

按数组顺序排列主页卡片。未列出的项目保持原有相对顺序排在后面。归档固定最后，不允许写进数组（传入归档、不存在的编号或重复编号会返回明确错误 `ok:false`，不会静默忽略）。编号不变。

### 修改文章 `wiki_update`

```json
{ "id": "03/xxx", "title": "新标题", "content": "新正文", "project": "01", "tags": ["…"] }
```

`project` 会把文章移到该项目。所有字段可选，只传要改的。`content` 若传必须为非空字符串（不传则保持原正文，不要传空字符串；删文章请用 `wiki_remove`）。

并发保护（乐观锁）：`wiki_get` 返回的 `article.rev` 是当前内容的哈希版本号。调用 `wiki_update` 时若传入 `baseRev`（等于打开时的 `rev`），服务端在写锁内比较：若文件已被其他人或 AI 改动，则返回 `{ ok:false, conflict:true, article: 最新文章 }`（`article` 为含 `body`/`rev` 的白名单完整 DTO），不覆盖他人修改；重新读取后再提交即可。跨分类移动采用原子排他发布，崩溃不会留下半截目标文件。

### 删除文章 `wiki_remove`

```json
{ "id": "03/xxx" }
```

**文件会被真正删掉，不可恢复。** 删除前先 `wiki_get` 确认内容。

### 删除项目 `wiki_category_remove`

```json
{ "key": "04" }
```

只注销项目登记、作废编号，**不会删除文件夹和里面的文章**。返回的 `remainingArticles` 是该项目里还剩的文章数；要保留文章就先 `wiki_update` 移到别的项目。归档不能删除。编号作废后不会被新项目复用。

### 置顶 `wiki_pin`

```json
{ "id": "03/xxx", "pinned": true }
```

把一篇文章置顶或取消置顶。**置顶的文章排在所属项目最前面**，其余文章按创建时间从新到旧排列。`pinned` 不传默认 `true`。

置顶状态写在文章 frontmatter 的 `pinned: true`，编辑文章不会丢掉它。

### 图标库

- `wiki_icon_list` — 列出可用图标（内置 + 已上传）
- `wiki_icon_upload` — 上传 SVG 图标：`{ "key": "nginx", "svg": "<svg …>…</svg>", "overwrite": false }`
- `wiki_icon_remove` — 删除已上传图标：`{ "key": "nginx" }`

图标 key 一旦上传即可作为 `wiki_category_add` 的 `icon` 值。上传的 SVG 不能含 `<script>`、`on*` 事件、`<foreignObject>` 或外部引用，必须有 `viewBox`，大小不超过 64KB。

## 内置图标 key

`debian` `github` `docker` `ubuntu` `node` `python` `windows` `network` `database` `cloud` `tool` `bulb` `cube` `chart` `archive` `book` `folder`

## 实时同步与外部修改

- 面板不做定时轮询：通过 `/api/wiki/stream`（SSE）订阅 `snapshot` 事件，服务端在数据真正变化时主动推送白名单摘要快照（含 `instanceId`、`revision`、`categories` 与不含正文的 `articles`）。`instanceId` 标识服务实例，前端只在同一 `instanceId` 内比较单调 `revision`（Host 重启/插件重载后新实例 `revision` 从 0 开始也能正常刷新面板）。
- 前端无 `setTimeout`/`setInterval` 定时器：SSE 断线 `onerror` 立即做一次单飞快照兜底（并在窗口 `focus`/浏览器 `online` 时再拉），搜索在关键词变化或任一文章 `(id, rev)` 变化时立即查询（不随分类/图标等无关 revision 变化重查）并由 `alive` 标志丢弃乱序旧响应、按当前快照过滤已删除条目；纯 `touch` 文件（内容哈希 `rev` 不变）不会触发快照 `revision` 变化。提示横幅在下次操作/切换分类视图/点击横幅时关闭（无自动消失计时器）。
- 分类注册表 `categories.json` 跨进程写锁：进程内 Promise 尾链 FIFO（`withRegistryChain` 唯一入口）+ `node:sqlite` `BEGIN IMMEDIATE` 内核事务锁（`.locks/registry.sqlite`，`busy_timeout = 0`）。另一进程持锁立即报错返回（不 sleep、不等待、不心跳）；进程崩溃/强杀由 OS 内核自动释放锁，无锁文件清理与破锁代码。文件原子写为单次 `rename`（无重试计时器）；新建文章与跨分类移动均用 `publishFileExclusive` 排他创建，绝不覆盖并发外部新建文件。`wiki_save` 幂等 `unchanged` 判定要求正文已存在**且** `tags`、`pinned` 均未变化（任一变化都真实写盘生效）。
- 缓存与返回字段契约：`categoryLabel` 在生成对外 DTO（`wiki_list`/`wiki_get`/`wiki_search`/`snapshot`）时按当前分类表实时派生（内部缓存不存标签副本）；内部缓存统一经 `setArticles` 更新；批量建分类（`wiki_category_table`）任一步失败统一回滚本次新建的空目录并返回 `{ ok:false, created:0, skipped:0, rows, error }`。
- 插件对知识库目录挂了 `fs.watch` 增量监听：外部编辑器/同步盘新建、修改、删除 `.md` 或改 `categories.json`、图标时，按事件增量同步到内存并推送面板。监听任务只调用已持锁的内部原语 `upsertOneLocked`（单文件）、`syncFolderLocked`（单目录）、`reconcileLocked`（注册表 + 受影响目录），锁内原语与外层加锁入口严格分层，不存在嵌套重入同一把锁。
- `WikiService` 作为 `wikiService` Host 服务通过 `ctx.provide('wikiService', wiki)` 暴露给其它插件：除工具/面板共用的方法外，还提供外部事件驱动的手动同步契约方法 `syncOneFileFromDisk(folderOrCategory, fileName)`、`syncFolderFromDiskNow(categoryKey)`、`reconcileRootFromDisk()`、`handleTopFolderEvent(folderName)`（内部均只取一次 `_writeLock`；内部 watcher 走的是 `enqueueWatchTask` 队列，不会重复进入这些公开包装方法）。
- 监听任务失败不会被静默吞掉：异常记入日志、写入 `snapshot().health.lastWatchError`，并自动补做一次全量对账恢复同步。自动标题、摘要与归类均跳过代码围栏内的内容。

## 常见操作

| 想做的事 | 调用 |
|---|---|
| 存一篇到指定项目 | `wiki_save` 带 `project: "03"` |
| 存一篇让它自己归类 | `wiki_save` 不带 `project` |
| 建一个带图标的新项目 | `wiki_category_add` 带 `icon` |
| 一次建多个项目 | `wiki_category_table` |
| 给项目换个图标 | `wiki_category_update` 只传 `key` 和 `icon` |
| 换图标前先看有哪些 | `wiki_icon_list` |
| 调整主页卡片顺序 | `wiki_category_reorder` 传编号数组 |
| 改一篇文章或移到别的项目 | `wiki_update` |
| 删一篇文章 | `wiki_remove`（真删，先确认） |
| 删一个项目（保留文章） | `wiki_category_remove` |
| 找文章 | `wiki_search` 传 `query` |
| 把文章置顶 | `wiki_pin` 传 `id` |

## 注意

- 分类关键词只用于自动归类，不影响手动指定的项目。
- 项目的 `dir`（文件夹名）默认由系统生成、也可在 `wiki_category_add` 时可选指定（重名自动加序号后缀）；不要依赖它作为标识，用编号。
- **文章顺序**：置顶的在前，其余按创建时间（精确到毫秒的时间戳 `stamp`）从新到旧排列；时间完全相同时以标题字典序作稳定的最终平局裁决（避免两次加载顺序抖动）。

## 文章里的代码块

每一段围栏代码（` ``` `）右上角都有「复制」按钮：

- 点击后优先写入剪贴板，按钮显示「已复制」，在鼠标移开或按钮失焦时恢复为「复制」（无定时器自动复位）。
- 浏览器不支持异步剪贴板时，退回 `execCommand('copy')`，成功同样显示「已复制」。
- 两条路都失败时按钮显示「已选中」或「复制失败」，不会假报成功。
