# 【已放弃】工作区绑定多目录 —— 调研记录

- **状态**：已放弃（2026-12-01）。不做插件实现。
- **一句话结论**：DSH 把「会话创建时的目录」作为**不可变的锚点**，而它同时决定了工作区归属、沙箱可写范围、文件 API 根与变更记录基线。仅凭插件只能"在表现层假装迁移"，会在权限、文件树、变更记录、浏览器分区四处留下无法自洽的裂缝，因此不划算。
- **恢复条件**：框架本身引入"工作区拥有可变根集合、会话的许可范围跟随工作区、权限可撤销"中的关键部分（见 §5）后，从本文 §6 重启设计。

---

## 1. 目标与验收口径

### 1.1 原始需求

DSH 默认的工作区模型是单目录的：必须先选一个目录才能创建工作区，工作区与目录绑定，之后无法修改。计划扩展为：

1. 工作区可以绑定多个目录；
2. 可以修改工作区绑定的目录。

### 1.2 讨论中澄清的用户期望（未来重启时应重新确认，不视为定稿）

| # | 问题 | 当时倾向 |
|---|---|---|
| Q1 | 创建一个"不绑定任何目录的工作区"意味着什么 | 可以存在，只是无法在其中新建会话 |
| Q2 | 一个工作区绑两个目录会有什么问题 | 绑定动作本身不应直接影响已有会话 |
| Q3 | 多目录工作区里新建对话用哪个目录 | 第一个绑定的目录为"主要"目录，可切换；未指定时用主要目录 |
| Q4 | 从工作区移除一个目录，对已有会话的影响 | 会话不应失效，仍能在新目录中继续 |
| Q5 | 会话涉及工作区里另一个目录时如何处理 | "工作区内修改"权限应覆盖工作区的其他目录 |

### 1.3 本轮中途作废的两个决定（记录备查）

- ~~D1 分组语义：每个会话仍只有一个根目录~~ → 与 Q4/Q5 冲突，作废。
- ~~D2 侧栏保持「项目 → 会话」两层、根在会话内体现~~ → 随 D1 一并作废。

作废原因：Q4 要求"会话能跟到新目录继续并能写"，Q5 要求"权限覆盖同工作区的其他目录"。这两条都要求**会话的许可范围跟随工作区**，而不是"会话属于某一个根"，分组模型无法表达。

---

## 2. 调研方法（可复现）

- 对象是本机安装版 DSH（Desktop profile），代码在 `C:\Users\esphas\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\`。包内 `src/*.ts` 为源码、`lib/*.js` 为构建产物。
- **限制**：路径在 `app.asar` 内，ripgrep / glob / Node from PATH 都无法穿越。可行手段：
  - 文件读取工具可以直接读 asar 内的文件；
  - 目录列举与全文检索需要 `ELECTRON_RUN_AS_NODE=1` + 安装目录里的 Electron 可执行文件跑脚本（本次用了一个自写的有界搜索脚本，未留在仓库）；
  - `cordis_inspect_list` / `cordis_inspect_query` 可读活的 Service 契约、Slot 拓扑与占用者。
- 持久数据实测：`%USERPROFILE%\.dsh\storages\workspace.json`（storage-domain `workspace`，version 2），确认了记录的真实形状。
- 并行派了三个只读子调研（API 层 / 客户端 UI 层 / cwd 与沙箱耦合），再由主线核对关键结论。

---

## 3. 关键事实

### 3.1 持久模型

```
workspace.json
  global: initialized, defaultWorkspaceId?, workspaceIds[]（显示顺序）,
          archivedSessionIds[], pinnedSessionIds[], pendingMutation?
  tables.workspaces[WorkspaceId] = { path, title, sessionIds[], createdAt, updatedAt }
```

- `path` 是创建时 `fs.realpath` 的单个规范目录，注释写明"之后永不改写"（`dsh-workspace/src/types.ts:73-78`）。
- 身份是 uuid 而不是路径（`types.ts:12-16`）；`path` 在全局唯一，重复即判为持久层损坏（`index.ts:785-795`）。
- create/delete 是"两次写入 + `pendingMutation` 标记"的可恢复协议（`spec.ts:40-43`、`index.ts:532-605, 658-670`）。

### 3.2 会话归属是推导出来的，不是存下来的

- 会话进组 = `realpath(header.cwd)` **严格等于** `workspace.path`，且必须在该 workspace 的 `sessionIds` 账里（`dsh-workspace/src/entity.ts:102-104, 139-144`）。
- 一个会话只能被一个 workspace 记账（`index.ts:796-805`）。
- 读取时同步过滤，写操作时**顺手剪除被过滤项**（`entity.ts:203-221`）——这是"移除根"最大的数据风险。
- 注册表启动时按 canonical cwd 给历史会话分组，为每个目录建一条 workspace（`index.ts:672-764`）：**"工作区"这个概念本身就是从会话的 cwd 归纳出来的**。
- **目前不存在任何"会话 → 工作区"的持久链接**，一切靠推导。

### 3.3 一个会话有两个 cwd（整件事的核心）

| | 原始工程目录（anchor） | 有效工作目录（effective cwd） |
|---|---|---|
| 载体 | `SessionHeader.cwd` | 日志事件 `working-directory/change` → 投影 `workingDirectory` |
| 可变 | **不可变**，唯一写入点是创建会话时（`dsh-session/src/index.ts:1276`） | **可变**，`workingDirectory.set()`，模型可用 `working_directory` 工具调（`dsh-tool-working-directory/src/index.ts:34-41`） |
| 影响 | 工作区归属、沙箱 `workspaceRoot`、workspace-files scope、变更记录基线、fork 继承 | 工具相对路径解析、模型上下文里的 `Current working directory` |
| 目录消失时 | 无补救 | `ensure()` 自动回落到 anchor 并落一条事件（`dsh-working-directory/src/index.ts:145-175`） |

随包功能里 worktree / forge 正是只用 `set()` 把有效 cwd 挪进 checkout、anchor 留在原仓库（`dsh-experimental-worktree/src/index.ts:280`、`dsh-experimental-client-ui-forge/src/index.ts:833`）——说明这个不对称是设计意图，不是缺陷。

### 3.4 单根假设贯穿四层

| 层 | 事实 | 位置 |
|---|---|---|
| 归属 | cwd 严格相等 + 每会话单账户 | `dsh-workspace/src/entity.ts:139-144`、`index.ts:796-805` |
| 沙箱 | `workspaceRoot = session.header.cwd` | `dsh-sandbox-policy/src/index.ts:222-230` |
| 文件 | `workspaceFileScope.workspaceRoot = header.cwd ?? 配置根`，`list/search/changes` 以此 confine | `dsh-api-workspace-files/src/index.ts:58-64, 215-235, 462-468` |
| 变更 | recorder 首个 `turn/start` 用 header.cwd 固化基线 | `dsh-workspace-changes/src/index.ts:132-153`、`recorder.ts:300-306` |

### 3.5 执行层其实已有"根集合"

- `SandboxExecutionPolicy = { mode, workspaceRoot, additionalWritableRoots?: readonly string[] }`（`dsh-sandbox/src/index.ts:48-69`）。
- 可写根推导已经是"主根 + 额外根去重"，判定是逐根 `isPathUnder`（`dsh-sandbox/src/roots.ts:87-105`、`dsh-fs-sandbox/src/index.ts:156-178`）。
- `sandboxPolicy.registerWritableRoot(session, dir)` 可给活会话追加运行期可写根（`dsh-sandbox-policy/src/index.ts:232-261`），**全仓没有生产调用方**。
- 缺的是"上层来源"与"可撤销性"，不是执行能力。

### 3.6 目录选择与创建链路

- 能力：`native.pick() → string|null`、`browse.list/createDirectory`（`dsh-host-directory-picker/src/index.ts:20-59`）；本机 win32 + loopback 自动选 native，实现是 koffi 驱动 COM `IFileOpenDialog` 子进程，返回单一路径；macOS 面板显式 `allowsMultipleSelection = false`。
- 客户端 adoption 契约 `onPicked(path: string)`，一次一个（`dsh-client-ui-workspace/src/client/contract/slots.ts:80-91`）。
- 创建会话：UI 只传 `workspaceId`，Host 令 `cwd = workspace.path` 并 `attachSession`（`dsh-api-session-controller/src/commands.ts:133, 147-157`）。
- 没有任何 `/workspace` 斜杠命令；改绑定不存在任何入口。

### 3.7 UI 形状

- 侧栏 `sidebar.workspaces` 是 single 槽，`replaceRisk: shadows-shipped-ui`，当前占用者是 shipped 的 WorkspaceBrowser；两层树 = workspace 组 → 会话行，外加虚拟组 Ungrouped（`dsh-client-ui-workspace/src/client/tree.ts:335-365`）。
- workspace 行不显示路径，路径只在 hover 卡与菜单目标里；`path-suffix.ts` 只用于同名标题消歧。
- 空白会话复用与启动恢复用 `cwd === workspace.path` 判定（`navigation.ts:241, 481`）。
- Electron WebView 分区键是 `cwd:${workspace.path}`（`dsh-client-ui-sidebar-browser/src/client/electron/workspace.ts:32`）。
- 客户端 model 全部按 `workspaceId` 索引，不把 path 当 key（`dsh-api-workspace-controller/src/client/model.ts:373-421`）——这一层反而是利好。

---

## 4. 放弃理由

### 4.1 三条无法绕过的边界

1. **锚点不可迁移**：`SessionHeader.cwd` 没有 setter。任何"改绑定目录"都无法追溯已有会话的归属与权限边界，只能新建会话。
2. **权限只增不减**：`sandboxPolicy.resolve()` 的 `workspaceRoot` 恒取 `header.cwd`，没有任何 API 能把某个会话的原始目录从允许根里摘掉。所以"把 A 从工作区移除"对已在 A 创建的会话收不回写权限。
3. **文件与变更的基准不动**：`workspace-files` 的根与 `workspace-changes` 的基线都以 `header.cwd` 为准，`cd` 只会让工具看到的目录与文件树/变更记录分叉。

### 4.2 为什么"假装迁移"更糟

可行的"假装"组合是：`cd`（换有效 cwd）+ `registerWritableRoot`（补写权限）+ 自己的侧栏树（换分组展示）。代价：

- 权限只能加不能减 → 移除目录无法收权，形成"工作区已不包含 A，但会话仍能写 A"的谎言；
- Windows 进程沙箱**不认**额外根 → 同一会话里 `write` 能写、`pwsh` 写不了；
- 额外根是运行期授权，resume/fork 后不恢复，而 fork 只复制 `header.cwd` → fork 出"工具在新目录、锚点回老目录"的半换根状态；
- 失效根会让**每一次**受限写失败（allow-list 推导时对缺失/非目录/符号链接直接抛错）；
- 文件树 / 搜索 / 变更记录仍锚在旧目录；
- 还要重写整个侧栏浏览区（`sidebar.workspaces` 是 single 槽，占用者就是 shipped UI）。

结论：这些不是实现细节的麻烦，而是"表达不出用户想要的语义"，因此不做。

### 4.3 环境约束（次要但真实）

本安装是打包 `app.asar`，无法修改随包代码；侧栏单槽虽然可以被插件顶替，但顶替只换表现层，换不了上面三条边界。若将来要真正实现，**必须落到上游框架改动**。

---

## 5. 框架需要改什么（供上游讨论）

### 5.1 完备清单

1. **记录**：`WorkspaceRecord.path: string` → `roots: RootEntry[]`（+ `primaryRootId`），domain `version 2 → 3` 并写迁移；同时定义目录归属唯一性（能否共用、能否嵌套）。
2. **归属**：新增显式的"会话 → 工作区"绑定（会话级投影或 header 扩展），成员关系改由该绑定决定、不再由 `cwd` 相等推导；并**停止在变更时剪除被过滤的候选**（改为只读过滤）。
3. **沙箱**：策略根改为"工作区的根集合"，来源是工作区记录而非 `header.cwd`，并且**可撤销**（移除根立即收权）。
4. **文件 API**：`workspaceFileScope` 携带根标识（如 `session/<id>/<rootId>/<path>`），`list/search/changes` 支持指定根。
5. **变更记录**：支持多根基线，或明确"以当前有效 cwd 所属根为基线"。
6. **fork**：继承工作区绑定与根集合，而不是只复制 `header.cwd`。
7. **契约与 UI**：`WorkspaceView` 携带根集合与主要根、`follow` 增量同步；目录管理对话框、根徽标、移除根的会话去留策略；目录选择器可选地支持多选。
8. **迁移**：老数据每条单根记录 → 单根工作区；老会话按 `header.cwd` 回填绑定。

### 5.2 如果只做最小一步

按"能解锁多少用户价值 / 改动面"排序，最小可行是：

1. **沙箱根改为工作区来源且可撤销**（第 3 条）；
2. **文件 API 支持按根寻址**（第 4 条）；
3. **停止剪枝**（第 2 条的后半）；
4. **记录支持 `roots[]` + 主要根**（第 1 条）。

这四步到位后，"移除目录会收权""新目录里能继续并能写"这两个核心诉求即可成立，UI 层可以由插件补；反之只有 1、2 而没有 3，历史会话归组仍会在移除根时丢顺序。

---

## 6. 重启时的设计草案（框架支持后）

- **项目 = 工作区**：拥有 `roots[]` 与 `primaryRootId`；空根集合合法，但禁止在其中新建会话并在创建前显式报错（现状会把空 path 悄悄退到进程 cwd，先建会话再 attach 失败）。
- **新建会话**：默认使用主要根；多根时主要根零额外点击，切换是次要动作（`+` 的 caret）。主要根被移除后不自动改写指针，创建时若不可用则挑下一个存在的根并提示。
- **移除根**：根下仍有会话时显式三选一（保留为独立分组 / 并入 Ungrouped / 连注册一起删，均不删文件与会话）；目录丢失时提供"重新指定目录"（= 加新根），并明确"历史会话不迁移"。
- **跨根写**：以工作区根集合为许可范围；UI 与模型上下文都要明示"当前可写目录集合"，以及 Windows 上"仅文件工具生效"的差异。
- **命名**：是否把新概念叫"项目"以区别于现有单目录 workspace，需要在 locale 与文档口径上先定。

---

## 7. 事实索引（复核用）

| 主题 | 位置（相对 `@deepseek-ai\`） |
|---|---|
| 记录 schema / 全局状态 / domain version | `dsh-workspace/src/spec.ts:24-30, 57-65, 76-84` |
| `Workspace` 接口、"path 永不改写" | `dsh-workspace/src/types.ts:69-153`（`:73-78`） |
| 归属校验（严格相等） | `dsh-workspace/src/entity.ts:110-150`（`:139-144`） |
| 成员过滤与剪枝 | `dsh-workspace/src/entity.ts:102-104, 203-221` |
| 唯一性不变量 | `dsh-workspace/src/index.ts:785-807` |
| 历史 bootstrap（按 cwd 建组） | `dsh-workspace/src/index.ts:672-764` |
| 创建会话取 cwd / attach | `dsh-api-session-controller/src/commands.ts:120-157`（`:133`） |
| header.cwd 不可变 / 唯一写入点 | `dsh-session/src/types.ts:92-106`、`dsh-session/src/index.ts:1276` |
| 沙箱根来自 header.cwd | `dsh-sandbox-policy/src/index.ts:222-230` |
| 额外可写根 API（无生产调用方） | `dsh-sandbox-policy/src/index.ts:232-261` |
| 可写根推导 / 坏根导致整体失败 / Windows 例外 | `dsh-sandbox/src/roots.ts:35-50, 87-105`、`dsh-sandbox/src/index.ts:48-69` |
| 文件 API scope 与 confine | `dsh-api-workspace-files/src/index.ts:58-64, 215-235, 462-468` |
| 变更记录单基线 | `dsh-workspace-changes/src/recorder.ts:31-38, 136, 300-306` |
| 两个 cwd | `dsh-working-directory/src/index.ts:101-237`、`dsh-tool-working-directory/src/index.ts:34-41` |
| Remote verb / follow 帧 | `dsh-api-workspace-controller/src/index.ts:90-260`、`src/feed.ts:37-47, 88-142` |
| 客户端 model 按 id 索引 | `dsh-api-workspace-controller/src/client/model.ts:373-421` |
| 目录选择能力（单值） | `dsh-host-directory-picker/src/index.ts:20-59`、`dsh-host-directory-picker-native/src/native-picker.ts:57, 93-143` |
| UI 单目录假设 | `dsh-client-ui-workspace/src/client/tree.ts:335-365`、`rows/Rows.tsx:280-366`、`WorkspacePicker.tsx:115-169`、`navigation.ts:241, 481`、`path-suffix.ts:11-26` |
| 浏览器分区键 | `dsh-client-ui-sidebar-browser/src/client/electron/workspace.ts:32` |

---

## 8. 讨论时间线

1. **第一轮**：梳理工作区实现，给出三条路线（改核心 / 插件接管侧栏 / 轻量邻接）。用户选"分组语义 + 侧栏两层"。
2. **第二轮**：用户下调该决定权威性，提出五个关键问题（空工作区、双根副作用、新会话用哪个目录、移除根、跨根写）。复核发现 Q4/Q5 与分组模型冲突，指向"许可跟随工作区"。
3. **第三轮**：确认"会话锚点不可迁移"是硬约束（有效 cwd 可变、anchor 不可变），插件只能伪造。
4. **结论**：放弃插件方案，归档，等待框架改动。
