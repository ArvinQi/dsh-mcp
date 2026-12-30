# dsh-mcp — MCP 管理界面 + tool search：稳定工具列表、命中缓存、不撑爆上下文

**[English](README.en.md) | 简体中文**

[![dshfind](https://dshfind.com/api/badge/ArvinQi/dsh-mcp?lang=zh)](https://dshfind.com/zh/plugins/ArvinQi/dsh-mcp?ref=badge)

> **支持版本**：`dsh 0.4.0-rc.2`（当前验证版本；版本范围仍从 `^0.4.0-rc.1` 起，同一份代码继续支持 `0.3.x` 与 `0.2.2-rc.3`，`package.json` → `engines.dsh` / `dsh.supported` 同步声明）。0.3/0.4 用 per-Agent 工具限制（`tools.restrict`）复刻 0.2.x 注册期 `when` 的语义；0.4 通过 Agent 自己的 `agent.ctx` 安装限制、用公开的 `tools.getAll(agent)` 收集该 Agent 的 MCP 工具，不再依赖已私有的 `tools.names()`。DSH 与插件两侧版本不匹配时，设置页会给出排查诊断（检查 bundle 是否已选中 → 重启 `dsh web` → 硬刷新 → 同步升级）。

![设置页预览](static/snapshot.webp)

## 为什么用 dsh-mcp？

**解决的核心问题：**

- **MCP 工具全量注入烧 token**：接入多个 MCP 服务器后工具可达上百个，每轮全量注入开销巨大。`search` 按需检索模式让模型通过 `mcp_tool_search` 热注入所需工具，大幅节省 token。
- **工具列表反复更新破坏缓存**：`tools/list_changed` 通知会让同名工具被反复注销/重注册，系统提示词工具列表抖动、prompt cache 频繁失效。工具列表稳定化让未变化的工具保留原注册，最大化 cache 命中。
- **没有可视化管理入口**：服务器配置、启停、工具勾选全靠手工改文件。Settings → MCP 一站式可视化完成。

**功能优势：**

- **可视化管理**：服务器列表 / 新建 / 编辑 / 删除 / 测试连接 / 启停 / 刷新，全 UI 操作
- **入口可选（1.16.0）**：管理页默认在**左侧栏**（一个 MCP 图标点开整页），也可放回**设置页**或**两处都显示**；页面顶部「显示位置」切换立即生效并由宿主持久化，另有 `config.placement` 作为首启默认值
- **进程级环境变量**：全局 KV 配置（默认展开、支持批量添加）；stdio 服务器的子进程直接注入，streamable-http 服务器的请求头 value 写 `变量名` 或 `${变量名}` 即可在连接时自动替换为配置值（如 `Authorization: Bearer ${TOKEN}`）；同名时服务器自身 env 优先
- **JSON 全量配置**：「JSON 维护配置」面板以一段 JSON 数组查看/编辑全部服务器配置，应用即保存（新增/更新/删除）
- **工具级精细控制**：工具就在每台服务器的卡片里（默认全选，取消勾选即不注入）；卡片顶部填「检索别名」，工具行悬停可看完整描述
- **图片结果透传**：MCP 工具返回的图片（截图/图表等）经附件服务投影为图片引用进入模型上下文，带严格预检与有界降级文案（PR #4）
- **双注入模式**：`search`（按需检索，省 token）与 `full`（全量注入）；注入模式那一行末尾有「清空热工具（N）」按钮（1.17.1），用于只清空 `search` 累积的热集合而不改变模式
- **清空热注入**：注入模式行右侧的「清空热注入（N）」按钮一键清空已热注入的工具（N 为最近一次读取到的数量），下一轮请求生效，不必重启 dsh；固定（pinned）工具与工具开关不受影响
- **常驻工具（1.16.0）**：把常用工具 pin 住，`search` 模式下也始终可见——新会话不用再「先搜一次才能用」，且被关掉的工具不会被 pin 复活
- **检索增强（1.16.0）**：`mcp_tool_search` 支持 `server` 限定、`list` 清单模式；中文按 2-gram 匹配（`提交代码` 能命中 `提交`/`代码`），每台服务器可配中文别名（`提交,MR,评审`）
- **`/mcp` 命令（1.16.0）**：`/mcp` 看状态、`/mcp on|off <server>`、`/mcp mode search|full`、`/mcp pin|unpin <tool 或 server>`，改配置不用开页面
- **固定（pin）（1.16.0）**：工具行末尾的「固定 / 已固定」文字按钮，点击即固定 / 取消；固定 = **常驻可见**，`search` 模式下也始终出现在模型可用的工具里，不用再检索。列表顶部有「已固定工具」区，按服务器分组展示，可单个取消、**按 MCP 批量取消**或全部取消；「只看已固定」可把列表缩到固定项
- **工具批量开关（1.16.0）**：点工具名即切换该工具是否注入模型；**按住拖动划过多个工具**可批量切到同一状态（以按下的那一行为准），松开时合并提交；停用的工具显示删除线灰字
- **列表内搜索（1.16.0）**：列表顶部的搜索框按 服务器名 / 工具名 / 描述 / 检索别名 过滤，命中时自动展开对应卡片；同族服务器（工具集 ≥70% 重复）在卡片信息行直接标注「与 X 重复 N 个」
- **用量统计（1.17.0）**：每个工具的调用次数 / 失败数 / 平均耗时（独立域 `mcp_stats`，2s 防抖落盘）；工具 `?` 浮层与卡片信息行直接显示，`/mcp stats [reset]` 查看或清零
- **会话级作用域（1.17.0）**：按 Session 存「只开放哪些服务器」，admission 每个模型步判定——`/mcp only [server…|off]` 或**输入框左侧 `MCP 3/6` 控件的标签选择**（点标签即增删、全部选中 / 全部关闭双向切换），只影响当前会话；页面只读列出各会话限制并可单个清除
- **健康巡检 + 左栏角标（1.17.0）**：60s 巡检自动重挂失败服务器（每台 ≥120s 间隔，等授权的不重挂）；左栏图标显示圆点（红=掉线、琥珀=需授权），面板打开时暂停
- **令牌到期倒计时（1.17.0）**：识别 header/env 里的 JWT `exp` 显示「令牌还剩 43m」（<10 分钟转琥珀、过期转红）；OAuth 显示「上次续期 12:03」，不透明 token 显示「令牌无到期信息」
- **toolset 预设（1.17.0）**：把一组服务器存成预设（写代码 / 写文档 …），点 chip 一键切换**全局**启用集合；当前模式高亮，可保存当前集合为预设、删除预设
- **精简依赖**：仅 `@modelcontextprotocol/client` 与 `zod` 两个运行时 npm 依赖；DSH 宿主模块由当前安装提供
- **OAuth 认证支持**：`streamable-http` 服务器若走 MCP OAuth（授权码 + PKCE），服务器卡片点「OAuth 授权」按钮，**由宿主打开系统浏览器**完成授权，本页每 5 秒轮询授权状态；token 与 client 信息持久化在凭据文档；access token 过期后由 SDK 用存储的 refresh token **静默续期**（不会打断使用、也不会再弹浏览器），只有 refresh token 也被吊销/过期时才需要重新授权。**授权完成前只显示「授权中」，授权失败会写明原因**。**支持 issuer 带路径的授权服务器**（如 Appwrite 的 `/v1/oauth2/console`、Keycloak 的 `/realms/<realm>`）：元数据发现与换 token 都使用 issuer 的完整路径，不会退化成站点根路径（否则 `.well-known` 会 404、授权成功但 token 落不了库）
- **HTTPS 默认按系统证书校验**：内网/公司 CA（只装在系统钥匙串里的根证书）无需再给 `dsh web` 加 `NODE_OPTIONS=--use-system-ca`，插件启动时把系统信任库并入 Node 默认根证书库
- **三种安装方式**：npm / GitHub git 源 / 本地 link；中英文界面与文档

## 功能

- **托管 MCP 服务器注册表**（host）：持久化定义（storage-domain `mcp_servers`）、按服务器挂载
  `@deepseek-ai/dsh-mcp-client` 实例、环境变量注入（明文入定义、secret 走 credentials）、
  连接探测（test）。
- **Web 管理页**（client）：同一套页面可挂在**左侧栏面板**（默认）与/或 **Settings → MCP**，列表/编辑/删除/测试服务器。
- **入口位置偏好**（host，`lib/index.js` → `uiPrefs` / `uiPrefsSet`）：保存于独立存储域
  `mcp_ui`（表 `prefs`，行 `view`），与服务器定义分离——偏好数据损坏最多丢掉「记住的位置」，
  不会连带 MCP 管理页一起起不来。页内选择优先于 `cordis.patch.yml` 的 `config.placement`。
- **OAuth 认证**（host，`lib/oauth.js`）：`streamable-http` 服务器遇 401 + OAuth 挑战时走
  授权码 + PKCE 流程，回环回调收码、token 持久化并按需自动刷新；设置页提供「OAuth 授权」按钮
  （Remote `oauthStart`，浏览器由宿主用系统浏览器打开）与每 5 秒一次的 `oauthStatus` 轮询
  （返回 `pending` / `authorized` / 失败原因），测试连接与挂载共用同一份 token。
- **系统证书校验**（host，`lib/system-ca.js`）：启动时把操作系统信任库的根证书并入 Node 默认库，
  HTTPS 连接与 OAuth 发现/注册/token 交换因此按系统证书校验（Node < 24.9 时退回 undici Agent 定向 fetch）。
- **Remote 自挂载**：client 半部在 `apply()` 里自行 `ctx.remote.$mount()` 挂载 `mcpManager`
  命名空间（原实现依赖 api-remotes 的 in-box 修改，独立版不再需要任何 in-box 包改动）。
- **读取声明式服务器**（host，`lib/cordis-servers.js`）：把 patch 层里原生声明的
  `@deepseek-ai/dsh-mcp-client` 行一并展示到设置页（只读，见下节）。

### 声明式服务器（`cordis.patch.yml`）与优先级

DSH 原生支持在组合里直接声明 MCP 服务器：**一行一台**，`name: '@deepseek-ai/dsh-mcp-client'`，
放在 profile 级 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 或机器级
`$DSH_HOME/cordis.patch.yml`（机器级对所有 profile 生效，且按层级覆盖 profile 级同 id 行）。

```yaml
- insert:
    - id: mcp-github
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        transport: stdio          # 或 streamable-http
        serverName: github
        command: npx
        args: ['-y', '@modelcontextprotocol/server-github']
```

1.11.0 起，这些声明会出现在 Settings → MCP 列表中，标记「cordis 声明」，只读展示来源文件。
规则：

- **声明优先**：同一 `serverName` 若已被 patch 层声明（且未 `disabled`），插件不再挂载存储里
  的同名行——同名双挂载会撞工具注册表并让该服务器的工具整代回滚，页面会给出冲突说明。
- **只读**：声明式服务器在本页不可启停/编辑，改配置请直接改 `cordis.patch.yml`（`web`/`desktop`
  为 live reload，改完即生效；`headless`/`sdk` 等下次启动生效）。
- **导入 storages（镜像行）**：启动与每次刷新会把声明导入存储 domain（id `cordis:<rowId>`，
  带 `origin/declaredIn/declaredRowId` 来源标记），**只导入不覆盖**——插件自建行永不被改写；
  声明消失的镜像**自动删除**（镜像只是声明的副本，无主后不应堆积）；含 `!!js` 表达式的声明**跳过导入**并在页面标注
  原因（值只能在 Loader 内求值）。镜像行**永不挂载**，挂载始终归组合。
- **接管 / 释放**：点击「接管」后，插件在 `cordis.patch.yml` 的**受管块**内写入 id-targeted `disabled: true`
  （首次写入前生成 `.dsh-mcp.bak` 备份；原子替换、幂等、可逆，只动该块），声明让出 `serverName`，改由插件挂载
  同名行——由此启用 **OAuth 授权、凭据托管、`${VAR}` 头替换、测试连接**。挂载**硬失败**会自动回滚（移除受管块、
  行退回镜像）并返回失败原因；「释放」把挂载交还声明行并删除插件行。缺少显式 `id` 或含 `!!js` 的声明不可接管。
- **OAuth / 占位符限制（`needsPlugin`）**：声明行本身既不能携带 OAuth provider，也不能解析
  `${VAR}`/裸变量名占位符——这两件事只有插件会做。因此这类声明**只能由插件挂载**：页面会把它们标为
  **挂载失败并说明原因**（不是"连接中"），「释放」会让工具消失（确认框与结果告警都会提示），恢复只需
  重新「接管」。
- **OAuth 是显式开关（1.11.1 起）**：服务器配置里的 `oauth: true`（设置页「使用 OAuth 授权」勾选，默认关）
  才会挂 OAuth provider。**用静态 token 或自定义头认证的服务器不要勾**——否则它返回 401 时会被当成 OAuth
  挑战，起 `127.0.0.1:<port>/callback` 回环回调。授权由设置页的按钮发起（见下节）：挂载阶段同一服务器
  **每个进程最多自动弹一次**浏览器，未授权时页面显示「等待授权」并每 5 秒轮询状态，不报授权失败；
  「测试连接」不再自动弹浏览器，而是返回需要授权的标记，由按钮打开授权页。升级时会按已有
  OAuth 凭据自动迁移，真正需要 OAuth 的服务器不受影响。
- **热重载未提交时的安全降级**：写入停用块后若原生工具 5 秒内没有注销（该 profile 的 patch 热重载未提交，
  例如某个兄弟条目重建失败导致整代回滚），插件会**登记接管但暂不挂载**（管理行标记 `pendingTakeover`），
  重启 dsh 后由插件挂载；「释放」在同样情况下会提示需要重启。此外，挂载前若发现同名 `mcp__<server>__`
  工具已存在且不是本插件挂载的，一律跳过——任何情况下都不会与仍在挂载的声明行争抢同名工具。
- **tool search 覆盖**：检索/热注入与单工具开关按 `mcp__` 前缀处理整个工具集，声明式服务器的
  工具天然纳入，无需额外配置。

## 入口位置（左侧栏 / 设置页）

管理页只有一个实现，可以挂在两个席位：

| 位置 | 席位 | 说明 |
|---|---|---|
| 左侧栏（默认） | `sidebar.panellist` 入口 + `main` 面板 | 左栏 MCP 图标，点开是整页管理界面（自带标题/内边距/滚动） |
| 设置页 | `settings.section`（id `mcp`） | 经典的 Settings → MCP |
| 两者都显示 | 两个席位同时注册 | 适合想随手可达、又习惯从设置里进的人 |

- **页内切换**：页面顶部「显示位置」单选，选完立即生效（只增删入口，不动服务器配置）；
  偏好由宿主存入存储域 `mcp_ui`，重启后保持。
- **首启默认值**：没有页内选择时读 `cordis.patch.yml` 的 `config.placement`：

```yaml
- id: dsh-mcp
  config:
    placement: sidebar   # sidebar（默认）| settings | both
```

- 选到「设置页」时左栏入口消失；若此时正停在 MCP 面板，界面自动回到会话，不会留下一个
  没有入口的页面。`main` 面板本身始终保持注册——面板选择永远不会指向一个不存在的 key。

## 检索、常驻工具与 `/mcp`

- **`mcp_tool_search`**：`query` 检索（返回名称/描述/参数 schema，可直接调用）；`server` 只看一台；`list: true`（或不给 `query`）按清单返回「名称 + 一行描述」，适合先摸清有什么。
- **pin（常驻）**：工具行左侧图钉点一下（或 `/mcp pin`）就固定，`search` 模式也常驻可见；列表顶部「已固定工具」条能看全部固定项并单个取消。集合存在 `mcp_ui` 域的 `prefs.pins`；服务端每步读内存镜像，不走存储。
- **别名**：每台服务器卡片的工具区顶部可填中文/习惯词（逗号分隔，回车或失焦自动保存），参与检索打分；按 `serverName` 索引，改名后需重填。
- **`/mcp`**：

```text
/mcp                              状态：模式 / 服务器 / 工具 / 固定数 / 每台连接状态
/mcp on|off <server>              启停一台
/mcp mode search|full             切换注入模式
/mcp pin|unpin <mcp__s__tool>     固定/取消单个工具
/mcp pin|unpin <server>           整台一起固定/取消
```

## 结构

```
dsh-mcp/
├── package.json          name=dsh-mcp；dsh.bundle（自动注册）与 dsh.client 声明
├── cordis.patch.yml      bundle patch：安装后自动 insert 插件行（id/name = dsh-mcp）
├── lib/
│   ├── index.js          host 半部（McpManagerService，源自 mcp-manager 构建产物）
│   ├── agent-tool-view.js per-Agent 工具限制：0.3.0 起用 tools.restrict 复刻 0.2.x 的 when 语义（1.18.0）
│   ├── cordis-servers.js 读取 patch 层原生声明的 MCP 服务器（1.11.0）
│   ├── patch-writer.js   受管块写入器：接管时在 patch 文件里停用声明行（备份/原子/幂等）
│   ├── mcp-client.js     vendored MCP 客户端（源自 @deepseek-ai/dsh-mcp-client，含工具列表稳定扩展）
│   ├── oauth.js          MCP OAuth 客户端提供者（授权码 + PKCE、回环回调、token 持久化）
│   ├── browser-command.js 按平台选择浏览器打开命令：Windows 走 rundll32，URL 不经过 shell（1.14.2）
│   ├── system-ca.js      系统证书信任：把操作系统根证书并入 Node 默认库（1.14.0）
│   ├── probe.js          vendored 连接探测（源自 mcp-client/src/probe.ts）
│   ├── transport.js      vendored 传输工厂（源自 mcp-client/src/transport.ts）
│   └── client.js         浏览器半部（esbuild 打包，ModuleLoader wire format）
├── src/client/           浏览器半部源码（TSX + CSS Modules + 本地 types + remote-contribution）
└── scripts/build.mjs     构建脚本（esbuild 为开发依赖，见下）
```

## 构建

```sh
npm install
npm run build
```

- `npm install` 会安装运行时依赖与 `devDependencies.esbuild`；无需 DSH 源码 checkout。
  旧环境仍可用 `DSH_SOURCE` 指向含 esbuild 的 checkout 作为后备。
- `@deepseek-ai/*` 宿主模块由 DSH 安装提供，`zod` / `@modelcontextprotocol/client` 由本包依赖提供；
  客户端构建只保留 DSH 平台模块为 external，其余打包进 `lib/client.js`。
- CSS Modules 由 esbuild onLoad 插件处理：样式注入
  `<style data-plugin="dsh-mcp" data-file="…">`，默认导出命名空间化类名映射；
  读取样式时统一换行符，避免 Windows/Linux 构建产物漂移。
- 构建固定以仓库根目录为 `absWorkingDir` 并启用 `preserveSymlinks`，所以从其他目录调用、使用实际拷贝的
  `node_modules` 或 pnpm 符号链接布局，都会生成相同的模块路径注释与字节一致的 `lib/client.js`。

## 测试

```sh
npm test
```

- `npm test` 会自动适配环境：依赖 DSH 模块闭包（`@deepseek-ai/*`、`js-yaml`）的测试文件
  （`cordis-servers` / `patch-writer` / `takeover`）在**缺少本地 DSH 安装时会被跳过**（公共 CI
  即如此），本机（profile 的 `node_modules` 可达）则跑全量，并在输出里说明跳过了哪些文件。
- 新增依赖 DSH 闭包的测试文件时，记得加进 `scripts/test.mjs` 的 `NEEDS_DSH_CLOSURE` 列表。

## 安装使用

### 1. 安装

**方式一：Web 界面（推荐）**

DSH Web → **设置 → 插件**，填入包名 `dsh-mcp`（或本地目录的绝对路径）→ 安装。走的是与
`dsh plugin add` 相同的 pnpm 路径；1.13.0 起包内声明了 `dsh.bundle`，安装即自动注册为
profile 的 bundle 层（见第 2 节），不再需要手写注册行。

**方式二：npm（发布到 npm 后）**

```sh
dsh plugin --profile web add dsh-mcp
```

**方式三：GitHub git 源**

```sh
dsh plugin --profile web add github:ArvinQi/dsh-mcp
# 或
dsh plugin --profile web add git+https://github.com/ArvinQi/dsh-mcp.git
```

**方式四：本地开发（link）**

```sh
dsh plugin --profile web add link:<本仓库绝对路径>
```

> 注意：本地 `link:` 安装时，插件目录内含 `node_modules -> $DSH_HOME/profiles/node_modules`
> symlink（本机开发用，不入库），否则 `link:` 安装的 symlink 被 realpath 后无法解析
> `@deepseek-ai/*`。

### 2. 注册与生效（四种方式通用）

**1.13.0 起自动注册，无需手写注册行**。包内 `package.json` 声明了 `dsh.bundle.patch`，指向随包
发布的 `<包目录>/cordis.patch.yml`。DSH 在安装时会把包名写入
`$DSH_HOME/profiles/<profile>/package.json` 的 `dsh.profile.bundles`，该 patch 随即自动 insert
插件行（host 管理器与 client 设置页由同一行提供）：

```yaml
# <包目录>/cordis.patch.yml —— 随包发布，bundle 被选中后自动生效
- insert:
    - id: dsh-mcp
      name: dsh-mcp
```

> ⚠️ 不要在自己的 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`（或机器级
> `$DSH_HOME/cordis.patch.yml`）里再 insert 同一行：同一 id 由两层声明会让 loader 组合失败。
> 这两个文件是**用户 patch 层**，和包内随包发布的 bundle patch 是两回事。

需要覆盖配置时用 **id-targeted** 条目（用户 patch 层在所有 bundle 层之后应用，且会替换整份
`config`，未列出的键回落到 `Config` 默认值）：

```yaml
- id: dsh-mcp
  config:
    allowBrowserOnMount: true
```

> 从旧版（<1.13.0）升级的 profile：把原来那段 `- insert: [{ id: dsh-mcp, name: dsh-mcp }]`
> 换成上面的 id-targeted 覆盖，并让 `dsh-mcp` 进入 `dsh.profile.bundles`（Web 插件页把
> `dsh-mcp` 显示为「已安装」后启用，或直接加进该数组）。

然后**重启 `dsh web`**，并**硬刷新浏览器**（`Cmd/Ctrl + Shift + R`）：

> ⚠️ **重启 + 硬刷新缺一不可**：
> - 设置页（client 半部）需要 **client roster** 生效，**插件集变更必须重启 `dsh web`**（刷新浏览器不够）；
> - 重启后浏览器必须**硬刷新**（`Cmd/Ctrl + Shift + R`），普通刷新可能仍使用缓存的旧页面。

### 3. 使用

**打开管理页**：重启后浏览器打开 DSH Web → **设置（Settings）→ MCP**。

### 4. 常见问题排查

**Q1：安装后设置页看不到「MCP」？**

按顺序检查：

1. **插件行是否已注册**：`$DSH_HOME/profiles/web/package.json` 的 `dsh.profile.bundles` 应含
   `dsh-mcp`（Web 插件页里 `dsh-mcp` 应显示为「已安装 + 已启用」）。1.13.0 起安装自动写入；
   旧版手工 insert 的 profile 按第 2 节改成 id-targeted 覆盖并把包选入 bundles——同一 id 由两层
   声明不会生效。
2. **是否重启了 `dsh web`**：仅刷新浏览器不够——设置页入口来自 client roster，
   插件集变更必须**重启进程**才进入 roster。
3. **是否硬刷新了浏览器**：重启后用 `Cmd/Ctrl + Shift + R`（Windows/Linux：`Ctrl + Shift + R`）
   强制刷新；普通 `F5` 可能加载缓存的旧页面。
4. **是否装到了正确的 profile**：确认安装与注册都在 `web` profile
   （`dsh plugin --profile web add dsh-mcp` + 该 profile 的 `dsh.profile.bundles`）；
   装到其他 profile 则在其他 profile 的设置页查看。
5. **是否为最新版本**：npm 元数据缓存可能导致装到旧版，可强制指定版本
   `dsh plugin --profile web add dsh-mcp@latest`（或 `@1.8.0`）。

**Q2：设置页能看到「MCP」，但服务器列表为空/报错？**

- 确认 `dsh web` 进程日志中 `mcp-manager` 没有初始化错误；
- 若升级过插件，请重启后**硬刷新**，避免旧 client bundle 与新版 host 不匹配
  （典型现象：操作报 `client api: ... 404` 或 `env is not iterable`，都是新旧版本混用所致）；
- 报错形如 `transport failure for /api/mcpManager/list: HTTP 404` 表示宿主端没有注册
  `mcpManager` 服务：多半是插件 host 半未生效（bundle 未被选入 `dsh.profile.bundles`，或装错
  profile）或 client 与 host 版本不一致。请按 Q1 核对 bundles 与安装位置、重启后硬刷新；
  仍不行则把 `dsh web` 与插件版本都升到最新再试。

**Q3：MCP 工具没有出现在 agent 会话里？**

- 确认对应服务器状态为「已连接」且工具已勾选（默认全选）；
- 注入模式为「按需检索」时，模型会通过 `mcp_tool_search` 检索后热注入，未检索到的工具不在
  系统提示词中属正常现象；可切换到「全量注入」验证。

**Q4：服务器配置了 Authorization 头却提示需要 OAuth 授权 / 挂载失败？**

- 只要在请求头里配置了 `Authorization`（静态 Bearer/token），dsh-mcp 就不会把它当作 OAuth
  服务器：真正的 OAuth（授权码 + PKCE）只对**没有静态 Authorization 头**的服务器启用，避免
  401 被误当成 OAuth 挑战而打开浏览器授权。若你连的是需要静态 token 的服务器，确认请求头
  正确即可；
- 若 https 内网域名报 `fetch failed` / `unable to verify the first certificate`，是宿主 Node
  不信任公司内网 CA。**1.14.0 起插件启动时已自动把系统信任库并入 Node 默认库**（见「OAuth 服务器」下方的
  系统证书说明），通常无需额外配置；仍失败时再检查系统钥匙串里是否装了该根证书，或临时用
  `NODE_OPTIONS=--use-system-ca` / `NODE_EXTRA_CA_CERTS` 启动 `dsh web` 兜底，并重启宿主与硬刷新浏览器。

**Q5：浏览器里已经显示授权成功，插件却报 `Issuer mismatch in authorization response (RFC 9207)`？**

- 这是授权服务器的元数据与真实行为不一致：它在 `/.well-known/oauth-authorization-server` 里声明
  `authorization_response_iss_parameter_supported: true`，但回调 URL 里并不带 `iss` 参数
  （Notion 的 `https://mcp.notion.com` 就是如此，见 [#18](https://github.com/ArvinQi/dsh-mcp/issues/18)）。
  该不实声明自 **1.14.3** 起已自动容忍：只有当回调确实没带 `iss` 时，才忽略该声明并打一条
  warning 日志，带 `iss` 的回调仍会严格比对；升级并重启 `dsh web` 后，重新点一次
  「OAuth 授权」即可；
- 若日志里的 warning 显示回调带了 `iss` 但与元数据 `issuer` 不一致，那**不是**元数据问题，而是真正的
  授权服务器混同风险，按 RFC 9207 仍会拒绝——请核对 MCP 服务器 URL 与授权服务器是否配对。

**添加服务器**：

1. 点击「添加服务器」（表单在列表上方就地展开）
2. 填写：服务器名称（`serverName`，决定工具前缀 `mcp__<serverName>__`）、传输方式
   （`streamable-http` 填 URL / `stdio` 填命令）、请求头、工具调用超时等
3. 点「测试连接」确认连通性与工具列表，点「保存」

**进程环境变量**（注入模式下方，默认展开）：

- 配置全局键值对，供所有服务器使用：**stdio 服务器的子进程直接注入**，streamable-http 服务器用于请求头替换引用；secret 值写入凭据文档，留空保留原值
- **process.env 优先**：若变量在进程环境变量（`process.env`）中已存在同名值，连接/展示时直接采用该值（不改名），
  存储值仅作为兜底——请先在启动脚本里 `export ADA_TOKEN=...` 再重启 `dsh web`
- 支持「批量添加」（粘贴多行 `NAME=value`）与「添加变量」逐行添加
- 服务器请求头 value 可直接写**变量名**或 **`${变量名}`**（如 `Authorization: Bearer ${GITLAB_TOKEN}`），
  连接时自动替换（优先级：服务器 env > 进程级 env > 系统环境变量）；stdio 子进程的环境与此一致，
  同名时服务器自身 env 覆盖进程级 env

**JSON 维护配置**（MCP 配置模块右上角）：

- 以一段 JSON 数组查看/编辑**全部服务器配置**；应用后按列表全量替换（新增/更新/删除），
  自动刷新列表与工具列表；JSON 面板展开时隐藏 UI 列表，应用后恢复
- 服务器级 env（含 secret 标记与 stdio 子进程注入）仍通过 JSON 配置维护

**OAuth 服务器**（`streamable-http` 走 MCP OAuth，如受 OAuth 保护的网关服务）：

- 正常填写 URL 并勾选「使用 OAuth 授权」；授权缺失时服务器卡片会出现 **「OAuth 授权」按钮**
  （编辑页不再有自己的按钮，只保留勾选、一行说明与「授权中／授权成功」状态）
- 点击按钮**由宿主打开系统浏览器**（客户端 `window.open` 在 DSH 外壳里会被拒绝、只闪一下），
  行上显示「授权中…」并**每 5 秒检查一次授权状态**；浏览器没起来时可以点行内的手动链接
- 授权成功后按钮消失、工具出现；失败会写明原因（如「授权失败: access_denied」），
  回调消失则显示「授权未完成（可重试）」——授权完成前不会报失败
- token 与 OAuth client 信息持久化在凭据文档（按 `serverName` 隔离）；access token（通常约 1 小时）
  过期时，SDK 用存储的 refresh token **静默刷新并重试原请求**，不需要重新授权——只有 refresh token
  被吊销/过期，或服务端根本没发 refresh token 时，才会回到「重新授权」这一步；授权一次后挂载与测试复用
- 已经 `live` 且有工具的服务器（静态 token 够用）不会被打上红色「未授权」，只保留一个普通授权按钮；
  红色徽标/红色按钮只用于授权确实卡住挂载的服务器
- 第一次挂载（`allowBrowserOnMount`，默认开）仍可能自动弹一次浏览器；把 profile 的
  `allowBrowserOnMount` 设为 `false` 即可完全改为「按钮驱动」。非 OAuth 服务器不受影响，连接失败即时返回

**HTTPS 内网证书**：

- 插件启动时把**操作系统信任库**的根证书并入 Node 默认根证书库（`lib/system-ca.js`），
  `streamable-http` 连接、OAuth 元数据发现/注册/token 交换因此与浏览器、curl 的信任一致：
  只要根证书装在系统钥匙串里（公司内网 CA、Zscaler/Sangfor 代理根等），就无需再设置
  `NODE_OPTIONS=--use-system-ca` / `NODE_EXTRA_CA_CERTS`
- Node 自带根证书全部保留（并入而非替换，幂等）；宿主 Node 低于 24.9（无 `tls.getCACertificates`）时
  退回用 undici Agent 携带系统根做定向 fetch，失败则维持原行为

**日常管理**：

- **启用 / 禁用**：列表行按钮，禁用后该服务器所有工具即时注销，不再注入
- **刷新**：重新拉取服务器状态与工具列表（服务器重启后可同步新工具）
- **测试连接**：编辑页可随时测试

**工具控制（省 token 的关键）**：

- **注入模式**：页面顶部切换 `search`（按需检索，默认）或 `full`（全量注入）
  - `search` 模式下，模型需要某 MCP 工具时调用 `mcp_tool_search` 检索并热注入当前对话
- **清空热注入**：模式行右侧的「清空热注入（N）」按钮清空已热注入的工具，下一轮请求起不再注入；
  切换注入模式也会顺带清空，但那样连注入方式一起变了。固定（pinned）工具始终常驻，不受影响
- **工具勾选**：点「展开工具」查看该服务器全部工具（默认全选），取消勾选 = 不注入该工具，
  即时生效，无需保存

**验证效果**：

- 在任意 agent 会话中，可用工具应包含 `mcp__<服务器名>__<工具名>`
- `search` 模式下未检索到的工具不占系统提示词，节省 token 并提升 prompt cache 命中率
- 工具内容未变化时，`list_changed` 通知不会反复注销/重注册同名工具，工具列表保持稳定

## 版本注意

- host 半部 `lib/index.js` 是 mcp-manager 的**构建产物**（spec/types 已内联），改动请直接编辑
  lib 下文件，或改回 TS 后重新用仓库工具链构建。
- 浏览器半部改 `src/client/*` 后重新 `node scripts/build.mjs`；host 半部改动无需重装
  （link 安装直接生效）。
- 配置变更（bundles 增删、新插件行）需重启 `dsh web` 才进入 client roster。
- **每次发版都必须声明支持的 DSH 版本**：在 CHANGELOG 对应条目与 GitHub Release notes 里加一行
  `- **支持版本**：dsh <版本>`，并同步更新 `package.json` 的 `dsh.supported` 与 README 顶部的「支持版本」。

[![dshfind](https://dshfind.com/api/card/ArvinQi/dsh-mcp?lang=zh)](https://dshfind.com/zh/plugins/ArvinQi/dsh-mcp?ref=badge)
