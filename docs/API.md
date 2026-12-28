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

不填则退回 `$DSH_HOME/Wiki`。**不要自己替用户决定**，尤其是数据目录。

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
  "tags": ["可选", "标签"],
  "slug": "可选，自定义文件名"
}
```

规则：
- 不传 `project` 时按关键词自动匹配项目；匹配不到进归档。
- 传了 `project`（编号或名字）就存到该项目，不做关键词匹配。
- 同名文章（同项目同文件名）会**追加**内容并合并标签，不覆盖。

### 列文章 `wiki_list`

```json
{ "project": "项目编号，可选", "query": "按标题/标签/正文搜索，可选" }
```

返回每个项目含 `no`（编号）、`label`（名字）、`icon`（图标）、`dir`（文件夹）。

### 读全文 `wiki_get`

```json
{ "id": "编号/文件名，如 01/reinstall-debian13" }
```

### 搜索 `wiki_search`

```json
{ "query": "sing-box", "project": "03", "limit": 30 }
```

搜标题、标签和正文全文。返回命中的文章、`matchedIn`（`title`/`tags`/`body`）和正文片段 `snippet`。`project` 可选，用来限定某个项目。

### 新建项目 `wiki_category_add`

```json
{
  "label": "项目名字（必填）",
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

按表格顺序分配编号；同名项目自动跳过，可重复调用。

### 修改项目 `wiki_category_update`

```json
{ "key": "项目编号", "label": "新名字", "icon": "新图标", "order": 20 }
```

编号不变。

### 调整项目顺序 `wiki_category_reorder`

```json
{ "order": ["03", "01", "04"] }
```

按数组顺序排列主页卡片。未列出的项目保持原有相对顺序排在后面。归档固定最后，不用也不允许写进数组。编号不变。

### 修改文章 `wiki_update`

```json
{ "id": "03/xxx", "title": "新标题", "content": "新正文", "project": "01", "tags": ["…"] }
```

`project` 会把文章移到该项目。所有字段可选，只传要改的。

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
- 项目的 `dir`（文件夹名）由系统生成，不要依赖它作为标识，用编号。
- **文章顺序**：置顶的在前，其余按创建时间从新到旧。不再按标题排序。

## 文章里的代码块

每一段围栏代码（` ``` `）右上角都有「复制」按钮：

- 点击后优先写入剪贴板，按钮短暂显示「已复制」。
- 浏览器不支持异步剪贴板时，退回 `execCommand('copy')`，成功同样显示「已复制」。
- 两条路都失败时按钮显示「已选中」或「复制失败」，不会假报成功。
