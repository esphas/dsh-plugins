# 会话删除 / Session Delete

在会话菜单中选择红色 **删除**，确认一次后，永久删除该会话及其所属本地子代理。正在运行或已加载的会话会先取消活动、等待资源完整释放，再删除日志；不要求先归档。

**0.3.1 仅支持 DSH `0.4.0-rc.1` 的默认 JSONL 后端。** 本插件替换 AgentLoop、JSONL 持久化和 Schedule 三个核心服务，不适用于改用 SQLite 会话后端的配置。

## 使用

- 普通会话菜单提供删除项；子代理不提供独立删除入口。
- 确认后，Host 记录请求即关闭弹窗，无需等到文件删除完成。此时仍可操作其他会话。**已受理不等于已删除**：侧栏的时钟图标、悬停说明和可展开的「后台删除」提示显示进度。不会先归档或提前取消置顶。
- 「未删除」表示预检未通过，可处理原因后重新确认，或忽略该条提示。「删除未完成」表示已经正式隔离，可能已移除部分文件，只允许继续恢复，不能忽略或当成普通会话重新使用。连接异常时先重新检查状态，不自动重发删除。
- 独立 Fork 保留，不会因为历史上的父会话引用而被级联删除。
- 固定目标、`new_once` 预留目标或待投递目标仍指向删除范围的定时任务会阻止删除，包括暂停和已结束的任务。请先手动清理这些任务；插件不自动修改任务。
- 成功后，连接中的客户端刷新列表；正在主视图打开被删除会话的客户端切换到其他可用普通会话，或打开标准新会话界面。
- 删除已开始后，关闭页面或断开连接不会中止已接受的 Host 删除操作。

不提供回收站、宽限期、强制导出或额外确认步骤。

### 0.3.1：适配 DSH 0.4.0-rc.1

- 旧版 0.3.0 支持的 DSH 0.3.0-rc.3 至 rc.5 与本次核心源码不同，不能共用适配。现校验 35 项指纹（包含工作区注册表源码）及 24 个宿主共享包。不要用版本豁免加载其他版本。
- 按 Agent 创建和本地 fork 升级指南，在统一的 `AgentFactory.start` 入口保护创建、恢复和数据交接。保留上游对 fork 的已存前缀、续接事件和继承数量的校验。删除范围仍限所选会话及所属本地子代理，不扩大到独立 fork、侧聊或回退分支。
- 按工作区环境、工作区 ID 与多会话停止指南，保留新版 Schedule 的 `workspaceId` 目标及迁移逻辑；正式隔离后按根会话在前派发 `workspace/session-stop`，等待持有者释放，再关闭剩余句柄。清理时同步移除头索引、工作区归属、归档和置顶；所有成员确认消失并提交后才通知 `workspace/session-deleted`。Cordis 动态注入键使用 `remote:sessionDeletion`。
- 原生 `workspaceRegistry.deleteSession()` 不经过本插件的调度检查、整树身份校验及崩溃恢复。插件启用期间替代 JSONL 明确返回 `capabilities().delete === false` 并拒绝 `reserveDeletion()`；依赖原生删除的第三方插件不能同时使用该能力。停止、清理及通知复用此版注册表的内部方法，后续升级须重新审核。
- DSH 新版会将工作区和调度存储升级到第 3 版，旧宿主无法读取。退回旧宿主需要升级前的存储备份；回退插件本身不会撤销宿主迁移或已完成的删除。

### 0.3.0：持久受理与后台合批

- 修复 Desktop 并行启动时持久化入口偶发的 `ERR_REQUIRE_ESM_RACE_CONDITION`。只从上游 JSONL 包定位 `p-limit`，使用原生异步导入共享正在加载的 ESM 模块，不预热、不轮询，也不安装第二份依赖。此修复不针对 Host 内存耗尽。
- 受理时读取运行中会话头，或按项目定位指定 ID 的单个冷会话头。请求单独原子保存到 `session-deletion/requests/journal.json`。它不是准入锁，不阻断投递；仅正式 journal 中的操作代表已经隔离。提交前后均由 Host 核对身份，重试须匹配原失败回执。
- 没有新增长期会话索引、文件监听、定时扫描、启动预热或普通读写路径维护。启动只检查插件自己的状态；有未完成删除才恢复。预检失败不会因重开而重新提交；正式隔离后的失败按原恢复机制处理。停用或回退前请先确认队列是否已清空：旧版本不识别独立的待受理记录，重新启用本版时仍可能继续处理。
- 首个请求无需等凑批。工作线程空出后按队列顺序每批最多取 8 个根会话，正常单删仍严格盘点两轮；合批共享各轮盘点，在正式隔离发布后、关闭资源前再共享一次复核，发现晚到分支则停止相关树。新子代理、恢复或异常可改变检查轮数。存储首部按最多 4 条分组读取，在大循环中让出执行机会。保留后端独立的代际、编码与遗漏检查；不跨批次缓存库存。
- 文件删除仍按树串行，任一树的全部存储锁和身份检查必须在该树首个文件删除之前完成。失败树不会导致独立树回滚。合作 Host 通过独立队列锁避免重复消费；其他进程的既有写者仍由原生锁检查，不承诺拦截绕过插件的第三方写入。
- 客户端只在有任务时挂载侧栏行装饰。队列阶段变化不刷新会话列表；已提交的删除通知按 120 毫秒窗口合并刷新。DSH 当前侧栏没有安全的行过滤接口，因此不伪造隐藏或改写原生列表。

### 0.2.4：兼容 rc.5

- rc.5 的 32 项上游指纹与 rc.3、rc.4 一致。新增 rc.5 的精确版本声明，保留旧版支持和 23 项宿主依赖校验，不改变删除逻辑。rc.6 等未审核版本仍会被拒绝。
- 如果 0.2.3 已启用但被 rc.5 跳过，完成离线更新后重启即可，无须重新安装、修改开关或添加版本豁免。

### 0.2.3：兼容 rc.4

- 两个版本的三个核心服务源码和 JSONL worker 共 32 项指纹相同。共享一组源码适配，不改变删除范围、定时任务阻断或确认方式。
- 在[兼容性声明](<adapters/compatibility.js>)维护已审核版本。加载前只允许列出的版本；运行时仍拒绝混装不同版本的核心服务或错误的 Cordis 版本。不要用版本豁免绕过检查。
- 从 rc.4 上被跳过的 0.2.2 更新时，若原来已勾选该插件，离线切换目录后重启即可重新加载，无须重新安装或切换开关。

### 0.2.2：独立目录加载与归属校验

- 修复 0.2.1 使用 `link:` 后五个 Host 入口无法导入的问题。声明宿主提供的 23 个共享包；`peerDependenciesMeta.optional` 和本地 pnpm 设置用于避免自动安装第二套宿主依赖，不表示运行时允许缺包。构建检查外部导入和 `import.meta.resolve` 的宿主包，链接验收逐包核对版本和来源。
- 删除前先按当前会话头修正过期父子关系，再遍历子代理树。若首次阻断后出现相反的归属证据，停止操作，不扩大删除范围。用索引查找原始身份和锁定提示；拒绝恢复日志中的重复 ID 或重复身份提示。
- 0.3.0-rc.3 的公开 Agent 查询不返回完整释放句柄，公开持久化协议不能锁定并删除整树，调度目录也不能在写入队列中同时检查待投递目标和阻止新写入。仍保留三项适配，不以取消、归档或删除定时任务代替。

### 0.2.1：会话菜单

删除项紧跟「归档会话」或「取消归档」，两项之间不再分隔。使用工作区自带的垃圾桶图标，保留红色和原来的一次确认。

### 0.2.0：适配 DSH 0.3.0-rc.3

- 沿用 DSH 的 SessionStore 和 PersistedSessionData 服务，接入 `ctx.agents` 的创建、恢复和 `createFromData` 三条路径。子代理可能先写入继承记录，再交给 Agent；删除前会等待在途创建完成，逐层补查新出现的子代理及其关联任务。
- 使用新版格式目录逐代核对 JSONL 首部与归属。普通 fork、侧聊和回退分支不会因 `parentSession` 被连带删除。定时、手动和 `submit` 投递共用调度队列，保留官方错误类型。
- 适配共享 React 19 和动态 UI 插槽。确认前重新核对目标是否还在 Host 列表中；删除后不把侧聊或隐藏的空会话切到主视图。
- 迁移依据：DSH 升级指南中的 Node、bundle 行解析、SessionStore/SessionData 拆分、Agent 工厂与声明式配置、React 和动态 Client 包等条目。使用原有 Web 扩展点，不涉及模型、工具、Office 或桌面控制 API。旧版 0.1.1 仅适用于 DSH `0.2.2-rc.5`，不要使用版本豁免强行加载。

### 0.1.1：就绪检测与恢复

- 修复真实 Client/Cordis 集成中重现的 `cannot get property "remote.sessionDeletion" without inject`：先挂载远程描述，再在声明了生成 namespace 依赖的子作用域内调用接口，不能仅注入 `remote` 就访问其子服务。
- 独立的 owner-only `status` 只读 RPC 检查能力；不再仅依靠长连接首帧决定是否允许删除，也不会为了检查状态而获取删除锁或写 journal。
- Host 在生命周期能力注册或撤销时唤醒现有通知订阅，补齐 `ready:false` 后能力恢复却没有新通知的缺口。
- 状态请求有超时；初始化、订阅异常和断线都有明确错误状态与重试入口。自动重试有退避，卸载时清理计时器和连接，不自动重试删除操作。
- 不可用时可以打开原来的确认框查看原因、重新检查；在 Host 确认就绪之前，真正的删除确认按钮仍禁用，不增加第二次确认。
- 通知流降级时可用只读状态查询恢复服务并定期对账，界面会说明通知未恢复；不能把订阅失败静默当成所有会话都不允许删除。

## 安装与启用

**本 bundle 必须在 DSH 完全退出后离线安装或升级，不要从当前 Agent 会话在线热切换。** 在线安装可能等待核心服务卸载，而 AgentLoop 卸载又要等待发起安装的 Agent 空闲，形成循环等待。

本地开发采用**固定发布目录 `link:`**，不链接开发源码或构建缓存。首次安装或从旧 `file:` 压缩包迁移前，先把已验证版本的 `package/` 内部内容放在 `E:\dsh-plugins\.local-releases\dsh-session-delete`，确保该目录直接包含 `package.json`。完整退出 DSH（包括托盘）后，在**外部 PowerShell** 使用 Desktop 自带的官方 CLI，仅执行一次：

```powershell
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add 'link:E:\dsh-plugins\.local-releases\dsh-session-delete'
```

**日常更新走[仓库统一队列](../../README.md#4-windows-desktop-按需重启更新)。** 按下方步骤构建并测试，保留已核验的同版本存档，将完整候选放到 `.local-releases/dsh-session-delete.next`。Agent 按授权安排离线复验、备份和切换。单独更新也不执行旧单包发布器，不重新安装，不热切换核心服务。不要启用有链接故障的 0.2.1。

重开后对照本批回执和固定链接，确认五个 Host 入口均为 `active`、原工作区和会话可见、客户端菜单及 `session-deletion.confirm` 已加载。不要用真实用户会话做删除测试。与 Multiverse 同批时，还要核对联合验收中替代 AgentLoop 的 `desktop_exec` 调用结果。

0.3.1 重开验收：刷新页面，普通会话打开确认框后取消，确认没有产生请求或修改归档。仅在隔离测试环境使用专门新建的可丢弃会话，验证连续提交、另一页面的进度通知、调度阻断后的重试和忽略、刷新重连、成功后工作区不再显示该会话且仅在原主视图仍指向被删目标时切换。深浅主题下检查提示、折叠、键盘焦点、关闭及重新打开。不要以源码测试替代实际挂载检查。

**卸载**：完全退出后，用同一官方 CLI 执行 `plugin --profile desktop remove dsh-session-delete`。确认没有其他 profile 引用后，才可清理发布副本。

[旧版压缩包安装脚本](<scripts/install-offline.ps1>)只用于明确选择压缩包的应急恢复，`-CheckOnly` 仅检查条件。用它安装会把来源切回 `file:`，不要用它日常更新已链接的插件。

**为什么不用市场直接更新？** 在 dshmarket 1.88.3 中，市场自身的覆盖更新是特例；普通插件可能先热卸载，本地 `file:` 包也不能通过普通更新入口指定另一份本地压缩包。「等待 Agent 空闲」只在当前进程生效；「重启后生效」不代表等退出再安装。不要把市场的中断恢复记录当作下次启动的安装队列。

成功后重新打开 DSH 并刷新页面，检查 `source` 指向预期 `link:` 目录、插件版本和删除服务就绪状态。可打开普通会话菜单中的「删除」并取消，不必删除真实会话。不要手动修改 profile 的包清单或安装记录；停用同样涉及核心服务，应在离线维护时整体切换。

[Bundle patch](<cordis.patch.yml>)停用原版三个 provider，并插入替代实现。替代实现保留原 Config schema；此 patch 使用当前 Desktop profile 的默认配置。如果原 provider 有自定义配置，例如自定义日志根目录、压缩方式、并行调用上限或调度参数，请先将这些值完整迁移到对应替代行。新版已废弃 `agent-loop.agents`，不再迁移该配置。

| 原行 ID | 替代行 ID |
| --- | --- |
| `agent-loop` | `session-deletion-agent-loop` |
| `session-persistence-jsonl` | `session-deletion-persistence` |
| `schedule` | `session-deletion-schedule` |

不要只单独开关某一替代 provider。应整体切换 bundle，避免两套同名 Service 同时运行。

关闭插件后，已删除日志不会恢复；删除入口和防止旧 ID 重新创建的门禁也不再提供。

## 实现与安全边界

- **完整生命周期**：保留上游 factory 原有创建、恢复、数据交接、取消、idle 等待、scope disposal、持久句柄关闭与 registry detach 顺序。记录的是完整 `AgentHandle.dispose()`，不是仅销毁 fiber。
- **整树范围**：严格枚举存储首部，使用 `origin: subagent` 与 `parentSession` 的所有权关系，以及已确认的内存关系；临时创建尝试不成为删除目标。普通 Fork 的历史引用不作为所有权。
- **只读调度检查**：在 Schedule 原 FIFO 内检查所有实际目标，确认无阻断项后同步安装准入 fence；不会提前打断一个本应阻止删除的既有投递，也不会在 FIFO 内等待资源关闭。
- **文件维护**：关闭所有相关写者后，以原版原生 lease 锁定整组会话；全部身份和锁检查通过后才开始删除 canonical 日志代际及已识别临时文件。保留目录、未知文件和 `session.lock`，不删除 POSIX 锁 inode。
- **恢复**：原子 journal 记录 `closing → deleting → cleanup`，完成后只保留 ID tombstone。中断操作保持隔离，并在重启或重试时继续。恢复时冻结已开始删除的集合、校验 `createdAt` 身份，不把后来发现的新身份当成旧会话删除。
- **并发**：跟踪在途 factory 与持久化调用；晚到句柄必须完成关闭。共享 journal 的原生锁串行化维护，同样加载插件的其他 Host 会在准入时读取原子快照，拒绝重建已删除 ID。
- **权限**：Host RPC 独立要求 owner principal，不能靠伪造浏览器状态绕过；仅接受会话 ID 和对应的重试或忽略回执 ID，不接受调用者提供的文件路径或身份首部。没有暴露给模型的直接删除工具。

正文损坏但首部可识别时仍可进行文件维护。无法可靠枚举的首部、未知格式、遗漏的日志目录、重复 ID、身份变化、路径链接或占用锁会使删除失败，而不是把未知分支当成空树。严格库存检查可能因其他日志目录的无效首部而拒绝删除，需先修复该存储问题。

共享附件、其他会话中的副本、导出文件、备份不属于本操作；全文检索由原索引在后续查询时对账。投影缓存只做尽力清理，不承诺所有派生数据即时抹除。这里的“永久删除”不是安全覆写磁盘。

路径检查针对正常文件系统维护及可识别的链接／重定向问题，不宣称抵御有本机文件系统权限的恶意并发重命名。Windows 的文件删除也不作断电瞬间的 namespace durability 承诺；保留的 journal/tombstone 用于恢复与准入。

## 升级审核与构建

新版 DSH 上先用 `& .\scripts\electron.ps1 -Script "$PWD\scripts\check-upstream.mjs"` 只读比较当前安装。检查包含新增、缺失和改变的上游文件、共享依赖和版本白名单。未知版本即使文件完全相同也会拒绝，不能因哈希一致就直接放行。

1. 查阅升级指南，复核 Agent、持久化、调度、网关和客户端接口。若上游实现改变，先审查差异并适配；`pin-upstream.mjs` 仅在 `.build` 生成待审阅指纹，不会替换正式指纹。不同指纹的版本不能直接共用这一组适配。
2. 在开发分支编辑[兼容性声明](<adapters/compatibility.js>)，执行 `& $node .\scripts\sync-compat.mjs`，同步包清单、共享依赖、双语说明及客户端镜像。构建不会自动批准新版本。
3. 在目标版本运行下方回归。只有所有检查和独立链接测试均通过才可发布。完整自动回归可用 PowerShell 7 执行 `& .\scripts\verify-release.ps1 -Node $node -Candidate $candidate`，省略 `-Candidate` 只验证构建和源码，不代表打包验收通过。

开发依赖固定版本的 esbuild，以及仅用于真实客户端注册集成测试的 React 19.3.1；测试不会渲染或模拟浏览器界面。使用 `load_workspace_dependencies` 提供的 Node/pnpm；不要改全局 PATH。

在本目录执行下列步骤。Desktop 的上游源码位于 ASAR，必须通过 DSH 的 Electron Node 模式准备；[Electron 启动脚本](<scripts/electron.ps1>)会等待进程并收集 stdout/stderr。

```powershell
# $node 和 $pnpm 分别设为 load_workspace_dependencies 返回的绝对路径。
& $node $pnpm install --frozen-lockfile --ignore-scripts
& .\scripts\verify-release.ps1 -Node $node

& $node $pnpm pack

# 将打好的包解压到一个新的临时目录，$candidate 指向其中直接包含 package.json 的目录。
# 这里不能使用 installed-resolver.mjs。需在一个新的 Desktop Electron 进程中执行：
& .\scripts\electron.ps1 -Script '--expose-internals' -ScriptArgs @("$candidate\scripts\smoke-linked.mjs", $candidate)
```

非 ASAR 安装可使用 Node 直接执行 [源码准备脚本](<scripts/prepare-upstream.mjs>)，仍需正确设置 `DSH_INSTALL_DIR`。

[源码指纹](<adapters/upstream-hashes.json>)固定全部上游源文件和 worker；构建拒绝不匹配版本或指纹。Cordis 的 `FiberState` 是没有运行时导出的 const enum，构建会校验其声明并内联已审计值。不要通过放宽指纹或强制版本豁免来升级。

准备和构建只写本包工作目录，不改安装目录。测试只使用内存替身或新建的临时目录，不加载实际 profile，不删除现有会话，也不访问模型网络。[冷启动竞争测试](<scripts/smoke-esm.mjs>)用旧路径复现错误并核对并行导入的模块身份。存储、Host、客户端和生命周期测试的解析兜底只用于开发，不能代替[链接发布检查](<scripts/smoke-linked.mjs>)。该检查使用官方 profile 解析和独立包目录，并行导入五个入口与共享依赖，联合挂载服务，检查 owner 就绪、空队列、会话写入、工作区挂接和调度阻断接口。

## 代码导航

- [运行时准入与完整 handle 追踪](<runtime.js>)
- [后台队列](<deletion-queue.js>)、[删除协调器](<coordinator.js>)、[持久 journal](<journal.js>)、[Host RPC](<host.ts>)
- [AgentLoop 适配](<adapters/agent-loop-patch.js>)、[存储适配](<adapters/persistence.js>)、[Schedule 适配](<adapters/schedule.mjs>)
- [文件维护](<storage-maintenance.js>)
- [客户端](<client.js>)与[可独立测试的状态模型](<client-model.js>)
- [测试入口](<scripts/test.mjs>)、[原生生命周期验证](<scripts/smoke-lifecycle.mjs>)

客户端已经过独立静态 UI/UX 审查及状态机测试。实际 GUI 中的深浅主题、焦点恢复、快捷键隔离和多页面交互仍需要在安装后人工验证；隔离集成测试不等于已验证生产 GUI。

## License

本地新增实现采用 MIT。构建包含固定版本 DSH 的 MIT 源码及 worker；归属和许可文本见 [NOTICE](<NOTICE>)。
