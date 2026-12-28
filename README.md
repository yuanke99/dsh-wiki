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

能返回 `ok: true` 就说明文章目录可写。返回目录相关错误就说明 `wikiRoot` 有问题，回去问用户换个路径。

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
├── categories.json     # 项目登记表（编号 → 名字/图标/文件夹/排序）
├── _icons/             # 上传的 SVG 图标
├── <项目文件夹>/*.md    # 文章
└── archive/            # 归档（兜底项目）
```

**编号是项目的永久身份**，改名或换图标都不会影响已归属的文章。

## 给 AI：14 个工具

| 类别 | 工具 |
|---|---|
| 文章 | `wiki_save` `wiki_list` `wiki_get` `wiki_update` `wiki_remove` `wiki_search` `wiki_pin` |
| 项目 | `wiki_category_add` `wiki_category_update` `wiki_category_reorder` `wiki_category_remove` `wiki_category_table` |
| 图标 | `wiki_icon_list` `wiki_icon_upload` `wiki_icon_remove` |

完整参数见 [`docs/API.md`](docs/API.md)。

## 代码结构

| 文件 | 职责 |
|---|---|
| `index.js` | Host 半：Markdown 读写、AI 工具注册、`/api/wiki` 路由 |
| `client.js` | Client 半：侧栏图标 + 主面板 |
| `locale/` | 插件页标题与说明 |
| `icon.svg` | 插件图标 |

## 实现说明：面板怎么和 Host 通信

面板通过 **`ctx.webServer.register({ kind: 'exact', path, auth: 'anonymous', handler })`** 注册一条 `/api/wiki` 路由，浏览器同源 `fetch('/api/wiki')` 调用它。

这是 `@deepseek-ai/dsh-host-webserver` 文档里的路由 API，也是插件市场上成熟插件（如 `dsh-better-sidebar`，45 万下载）的做法。handler 收发原生 `node:http` 的 `req`/`res`。

**不需要 DSH 之外的任何端口** —— 路由挂在 DSH Web GUI 自己的服务器上（当前是 `http://127.0.0.1:1349`），不额外监听。

`auth: 'anonymous'` 是合适的：路由只服务同源面板，数据是本机用户自己的笔记；跨源请求因没有 CORS 头会被浏览器挡住。

## 迁移已有知识库

把旧机器的整个 `Wiki` 目录拷到新机器的 `wikiRoot` 指向的位置即可，插件每次启动重新读目录，不需要额外操作。

`index.md` / `overview.md` 是旧版记忆体系的索引文件，带不带都不影响功能。
