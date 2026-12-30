# Wiki 知识库

左侧栏「Wiki」是一个 Markdown 知识库。文章按**项目**组织，项目就是主页上的图标卡片。

---

## 给 AI：安装前必须问用户两个问题

这个插件**不预设安装位置，也不预设数据目录**。装到别人机器上时，先问清楚下面两件事，不要自己替用户决定。

### 问题 1：插件装到哪个目录？

插件源码需要一个**长期保留**的位置。DSH 的 `install_bundle` 会把它登记成符号链接，源目录删掉插件就失效了，所以不能放在临时目录。

可以这样问：

> Wiki 插件要放在哪个目录？建议用一个固定的插件目录，比如 `D:\dsh-plugins\wiki` 或 `~/.dsh-plugins/wiki`。**不要放临时目录或下载目录，删掉会导致插件失效。**

### 问题 2：文章存到哪个目录？

这是知识库数据的位置，用户可能想放在同步盘里。

可以这样问：

> Wiki 的文章要存在哪里？可以选：
> - 默认：DSH 数据目录下的 `Wiki`（`$DSH_HOME/Wiki`）
> - 自定义：比如 `D:\OneDrive\Wiki`、`D:\Notes\Wiki`
>
> 这个目录会保存你的所有笔记，建议选一个会备份的位置。

### 拿到答案后怎么装

```powershell
# 1. 把插件解压/复制到用户指定的目录
#    假设用户选了 D:\dsh-plugins\wiki

# 2. 安装，并在 config 里写入用户选的文章目录
plugin_manager install_bundle target="D:\dsh-plugins\wiki"
```

安装后，如果用户选了自定义文章目录，把配置写进插件行：

```yaml
- insert:
    - id: wiki
      name: '@local/wiki'
      config:
        wikiRoot: 'D:/OneDrive/Wiki'
```

或者安装时直接带上 config（取决于 `install_bundle` 的返回提示）。

**验证**：装完执行一次

```
wiki_list
```

能返回 `ok: true` 说明插件已启动、文章目录可读。**它不验证写权限**（`wiki_list` 只做只读操作）——写权限在第一次 `wiki_save` 时才会暴露，目录不可写会明确返回权限错误，那时再回去问用户换路径。

---

## 给用户

- 说「记到 wiki」或「记到 XX 项目」，AI 会把内容存进去。
- 主页显示项目卡片；点进去看文章列表，按创建时间从新到旧排列。
- 可以置顶单篇文章；置顶的在最前。
- 末尾的虚线框可以新建项目（选名字、图标、自动归类关键词）。

## 数据位置

默认 `$DSH_HOME/Wiki/`（DSH 数据目录下的 `Wiki` 文件夹），可在插件配置里用 `wikiRoot` 改成任意路径。

- Windows 上 `DSH_HOME` 通常形如 `C:\Users\<你>\.dsh`
- 首次启动自动建目录，不需要手工准备
- 想放到同步盘：配置 `{ "wikiRoot": "D:/OneDrive/Wiki" }`

结构：

```
Wiki/
├── categories.json     # 项目登记表（编号 → 名字/图标/文件夹/排序）；编号是永久身份，文件丢失会导致手工目录被重新编号
├── _icons/             # 上传的 SVG 图标
├── <项目文件夹>/*.md    # 文章
└── archive/            # 归档（兜底项目）
```

**编号是项目的永久身份**，改名或换图标都不会影响已归属的文章。

**删除项目只是注销登记**：文件夹和里面的文章原样留在磁盘上，`wiki_category_remove` 会告诉你 `remainingArticles`；要彻底清理需手工删文件夹。被删项目的编号和文件夹名都会记为已退役，永不复用（新项目的目录名也会自动避开已退役目录名）。因此**删除后手工重建同名文件夹不会被自动收编为新项目**（插件不会在删除后悄悄把原文件夹换个编号重新收编）：这些被跳过的文件夹会记入快照 `health.skippedRetiredDirs` 并写服务端日志提醒，里面的文章留在磁盘上；如需恢复其中的文章，请新建一个其它目录名的项目后把这些 `.md` 文件移进去。

**根目录与软链边界**：启动时 `wikiRoot` 会被一次性 `mkdir` 并用 `realpath` 固化为唯一真实路径基准；之后所有分类目录的符号链接/联接点（junction）边界检查都以这个真实根为基准（既支持把 `wikiRoot` 配置到 OneDrive/坚果云同步盘的软链路径，又拒绝子分类目录是指向根外其它位置的联接点）。

**文件名与幂等追加**：`wiki_save` 只有「标题一致（或同 slug 同标题）」才会追加合并（内容已存在且其它字段无变化时返回 `action: "unchanged"`，**不重写磁盘文件、不改 mtime**）；显式传入已被另一标题占用的 `slug` 会报错拒绝，未传 `slug` 撞名时自动使用 `-2`/`-3` 新文件名。自动派生文件名由无循环纯函数 `normalizeAutoSlug` 一次算出（剥前导点与 `.md` 后缀、处理 Windows 设备名与 `index`/`overview` 保留名，**没有任何 `while (!isArticleSlug(...))` 自旋循环，数学上不可能死循环**）；撞名候选在有界序列 `base`、`base-2`…`base-99` 内依次检查：遇到同标题文章直接复用追加（不会跳过 `-2` 去建 `-3`），遇到不同标题占用才看下一个候选，遇到空位用 `publishFileExclusive` 原子排他抢占（全程无计时器、无无界循环）。显式 `slug` 末尾带 `.md` 会自动去掉后缀；以 `.` 开头的隐藏文件（如 `.editor-swap.md`）不会被扫描或搜索。

## 给 AI：15 个工具

| 类别 | 工具 |
|---|---|
| 文章 | `wiki_save` `wiki_list` `wiki_get` `wiki_update` `wiki_remove` `wiki_search` `wiki_pin` |
| 项目 | `wiki_category_add` `wiki_category_update` `wiki_category_reorder` `wiki_category_remove` `wiki_category_table` |
| 图标 | `wiki_icon_list` `wiki_icon_upload` `wiki_icon_remove` |

完整参数见 [`docs/API.md`](docs/API.md)。

## 代码结构

| 文件 | 职责 |
|---|---|
| `index.js` | Host 半：Markdown 读写、`RegistryState` 注册表事务、三层磁盘对账原语（`*Locked`：`upsertOneLocked` / `syncFolderLocked` / `reconcileLocked`，与公开入口锁分离杜绝重入死锁）、AI 工具注册、`/api/wiki` 与 `/api/wiki/stream`（SSE）路由 |
| `client.js` | Client 半：侧栏图标 + 主面板（静态图标 transform、单一行分类 Markdown 渲染器、拆分的 `ArticleReader`/`ArticleEditor`） |
| `cordis.patch.yml` | DSH bundle 挂载入口（`insert: [{ id: wiki, name: '@local/wiki' }]`） |
| `package.json` | 包元数据、`exports`/`files` 白名单、`dsh.bundle`/`dsh.client` 声明、MIT 许可 |
| `docs/API.md` | 面向 AI 的 15 个工具参数与返回契约说明 |
| `locale/zh.json`、`locale/en.json` | 宿主插件管理页展示的 `meta` 中英文标题与说明（面板 UI 界面文案为中文常量） |
| `icon.svg` | 插件详情页卡片图标（36×36 底卡 + 24×24 图标） |
| `LICENSE` | MIT 许可证（版权人 `yuanke99`） |
| `.gitignore`、`.gitattributes` | 源码仓库忽略规则与换行符规则（不随 npm 包分发） |

## 实现说明：面板怎么和 Host 通信

面板通过 **`ctx.webServer.register({ kind: 'exact', path, auth: 'required', handler })`** 注册两条同源路由：

- `/api/wiki`：`POST { method, args }` 执行面板操作（`snapshot/get/search/save/update/remove/setPinned/addCategory`），返回 JSON；浏览器同源 `fetch('/api/wiki')` 调用。
- `/api/wiki/stream`：**SSE 实时推送通道**（仅 `GET`），事件名为 `snapshot`。服务端只在分类、文章、图标或置顶等状态真正变化时递增 `revision` 并主动推送全量摘要快照（不含正文），前端不再做任何 `setInterval` 定时轮询。外部编辑器/同步盘改动 `.md`、`categories.json` 或 `_icons/*.svg` 由 `fs.watch` 增量同步到内存后立即推送。

断线由浏览器 `EventSource` 自动重连；重连后服务端立即发送最新一帧 `snapshot`。若 SSE 暂时不可用（如 401/404/代理不支持流式），前端 `onerror` 会立即做一次单飞 HTTP `/api/wiki` 快照兜底拉取（**无 `setTimeout` 延时器、无重试循环**），并在窗口聚焦或网络恢复（`online`）时再拉一次；`onopen` 后恢复纯推送。搜索输入变化直接查询（**无防抖计时器**、依赖数组为 `[needle, articlesRevSignature]`——关键词或任一文章 `(id, rev)` 变化时重查，不随分类/图标等无关 `snapshot.revision` 变化重查），靠 effect 的 `alive` 标志丢弃过期响应并按当前快照过滤已删条目。`wiki_save` 在正文未变、仅合并了新 `tags` 或改变 `pinned` 时返回 `action: "updated"` 并正常写盘（面板提示「已保存到」）。所有 15 个 AI 工具统一在 `registerTools` 出口捕获意外 IO / 跨进程锁异常并返回 `{ ok:false, error }`（与 `OUTPUT_SCHEMA` 一致）。

### 内部结构与并发契约

- **锁顺序与跨进程互斥（SQLite 内核事务锁）**：进程内严格 `_writeLock` → `registryChain`（按 `wikiRoot` 的 Promise FIFO 链，同一实例写事务按序串行执行，绝不反序获取）；`withRegistryChain` 是唯一进入注册表链的入口，内部叠加 `node:sqlite` 的 `BEGIN IMMEDIATE` 跨进程内核锁（`PRAGMA busy_timeout = 0`，作用于 `.locks/registry.sqlite`）。另一进程持锁时立即抛错返回（无 sleep、无忙等轮询）；持锁进程崩溃或被强杀时由 OS 内核随连接句柄自动释放锁。
- **原子写与排他创建**：`writeFileAtomic` 与 `writeRegistryFileNow` 均为「写同目录随机临时文件 + 单次 `rename`」。**新建文章与跨项目移动走 `publishFileExclusive`**（主路径 `link` 硬链接原子排他创建；不支持硬链接的卷降级 `open(targetPath, 'wx')` 排他创建，写失败仅当 inode 非 0 且 `ino`/`dev` 均匹配本句柄时才清理残片，绝不覆盖或误删他人文件）。只有追加到已存在文章（且非 `unchanged` 幂等）才用覆盖写。显式 `slug` 遇 `EEXIST` 返回明确错误；自动 `slug` 撞车在有界候选序列 `base`…`base-99` 内选择。所有公开写方法先 `await this.ensureReady()`（实例关闭后抛错拒绝）；15 个 AI 工具在注册出口统一捕获意外异常返回 `{ ok:false, error }`。事务内所有可能失败的读取（含 `skippedRetiredDirs` 目录枚举）都在写 `categories.json` 之前完成，写盘是事务最后一个可失败副作用。
- **批量建分类回滚细节**：`addCategory` 与 `addCategories` 共用唯一回滚出口——预检 mkdir 与写 `categories.json` 无论哪一步抛错，外层 `catch` 用 `rmdir` 清除本次新建的空目录（绝不触碰原有非空目录；若并发外部在回滚前向该新目录塞入了文件导致 `rmdir` 非空失败，目录会被保留而不删用户数据，此时 `categories.json` 不含它，下次扫描会被 `loose` 规则收编，故返回错误中保留完整失败原因供核对），返回 `{ ok:false, created:0, skipped:0, rows }`（未提交的新建行 `ok:false` 且 `key/dir/icon` 清空，已存在行保留真实 `key/dir/icon`）。
- **派生字段与状态收敛**：
  - 内部文章对象 `this.articles` 不存 `categoryLabel`；`categoryLabel` 在 DTO 投影（`toListArticleDTO` / `toFullArticleDTO` / `search`）时按 `article.category` 实时查当前分类的 `label`，重命名分类后标签立即一致，无需批量重映射缓存。
  - `this.articles` 只能经唯一入口 `setArticles(next)` 变更（排序 + 赋引用 + 失效 `_searchIndex`）；可见变更签名统一由 `WikiService.articlesSignature(list)` 计算（`commitArticles` 与 `viewSignature` 共用同一口径）。
  - `skippedRetiredDirs` 由纯函数 `computeSkippedRetiredDirs(folders, categoryMap, retiredDirs)` 单一推导，在事务写盘前用当前 `state.map` 和 `state.retiredDirs` 计算。
  - `createCategoryIn` 的目录与名称后缀查找均为有界 `for`（上限 9999），标签占用预先构建小写 `Set` 索引。
  - 生命周期：`wiki.close()` 幂等（重复调用安全）并吞掉关闭后的迟到 `ready` rejection；`initState` 异步步骤后检查 `_closed` 防止插件卸载后复活 watcher；`wiki.close()` 只在 `apply` 的服务生命周期 `effect` 中注册一处。

这是 `@deepseek-ai/dsh-host-webserver` 文档定义的标准路由 API，handler 直接收发原生 `node:http` 的 `req`/`res`。

**不需要 DSH 之外的任何端口** —— 路由挂在 DSH Web GUI 自己的同源服务器上（端口由 DSH 启动时决定），不额外监听。

`auth: 'required'` 走 DSH 自己的会话鉴权（`WebAuthPolicy` = `anonymous` | `required` | `deny`），面板同源请求带 cookie 通过，没有会话的请求直接 401。写请求另外强制 `Content-Type: application/json` 且 `Origin` 必须与 `Host` 同源，挡住跨站表单/`no-cors` 的免预检写。

## 迁移已有知识库

把旧机器的整个 `Wiki` 目录拷到新机器的 `wikiRoot` 指向的位置即可，插件每次启动重新读目录，不需要额外操作。

`index.md` / `overview.md` 是旧版记忆体系的索引文件，带不带都不影响功能（服务端仍把它们列为保留文件名，避免被扫成文章）。
