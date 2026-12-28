# dsh-plugins

个人 DSH（DeepSeek Harness）插件源码仓库。Windows Desktop 本地插件用 `link:` 绑定固定目录一次。**现有及新增插件的日常更新统一由 Agent 通过[持久化队列](#4-windows-desktop-按需重启更新)发布。** 你只需选择本次重开方式，在助手就绪后正常退出。无需重新安装、运行终端命令或估算等待时间。

## 目录

```
plugins/
  dsh-composer-enter-bindings/   输入框 Enter / Ctrl+Enter / Shift+Enter 行为可配置
  dsh-session-delete/            永久删除会话及其所属本地子代理，先完整关闭资源
  multiverse/                    在临时 Windows 桌面执行可信的自驱动图形测试
.local-releases/
  <包名>/                        固定发布目录，直接包含 package.json，不带版本号
  <包名>.next/                   通过验收、尚未发布的候选
  <包名>.backup-<旧版本>/         保留的旧版
  .updates/                      当前事务、各次尝试的事件与历史回执
scripts/
  local-bundles.json             仓库维护的插件登记表
  local_updates.py               单包和多包共用的发布入口
```

每个插件目录的结构与 DSH bundle 约定一致：

| 文件 | 作用 |
| --- | --- |
| `package.json` | 包清单，`dsh.bundle` 指向 patch，`dsh.client` 声明浏览器侧加载 |
| `cordis.patch.yml` | 往 profile 的 loader 树里插入本插件的行 |
| `index.js` | Host 侧：声明 Config schema 等 |
| `client.js` | 浏览器侧：实际的 UI 行为 |
| `locale/*.json` | 中英文标题与描述 |
| `test/*.test.mjs` | 单元测试（`node --test`） |

## 本地插件维护规范

### 1. 选定长期不变的目录

| 已接入插件 | `link:` 目标（相对仓库根） | 重开后的功能验收 |
| --- | --- | --- |
| [输入框快捷键](<plugins/dsh-composer-enter-bindings/README.md>) | `.local-releases/dsh-composer-enter-bindings/` | Host 配置项、客户端设置行、原有 `enterMode` 与按键行为 |
| [会话删除](<plugins/dsh-session-delete/README.md>) | `.local-releases/dsh-session-delete/` | 五个入口、工作区、删除菜单与 `session-deletion.confirm`，不删除用户会话 |
| [隔离测试桌面](<plugins/multiverse/README.md>) | `.local-releases/multiverse/` | 在新会话实际调用 `desktop_exec`，核对独立桌面和工作目录 |

默认链接 `.local-releases/<包名>/`，在插件说明里写明。作用域包保留 `@scope/name` 层级。不要链接压缩包、带版本号的目录、`dist/` 或 `.build/`。发布目录是运行依赖，**不是缓存**：不要移动、删除或用 `git clean -x` 清理。新克隆的仓库需要先生成发布目录。

### 2. 首次安装或迁移一次

先检查当前 profile 的 `list_bundles`：`source` 已为指向预期目录的 `link:` 就跳过。已有 `file:` 压缩包或路径变更时需单独迁移，不能靠替换原压缩包更新。更换机器或 profile 也需要重新绑定。

普通插件首次安装可在 **Plugins → Add plugin** 选择目标目录，或经授权用 `plugin_manager` 的 `install_bundle` 传入目录绝对路径。安装后检查 `source`，不要只凭版本号判断是否已链接。

已有输入框快捷键和会话删除两个插件的 Windows Desktop 用户，可在外部 PowerShell 运行[一次性迁移脚本](<scripts/migrate-desktop-links.ps1>)。它等待用户完全退出 DSH（含托盘），再通过官方 CLI 一次切换两个来源并核对链接。`-CheckOnly` 只检查，不等待、不安装。日常更新不执行此脚本。

**替换核心服务的插件**必须先结束需要保留的工作、完全退出 DSH（含托盘），再用 Desktop 自带的官方 CLI。以下是 Windows `desktop` profile 的单包首次安装或从旧压缩包迁移示例，在外部 PowerShell 执行：

```powershell
$cli = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd'
$target = 'E:\dsh-plugins\.local-releases\dsh-session-delete'
& $cli plugin --profile desktop add "link:$target"
```

等待成功退出后再启动 DSH。旧来源保留到新版本验收完成；不要为了试错先卸载。不要直接编辑 profile 清单、锁文件、插件目录或在 profile 里运行 pnpm。

### 3. 接入统一队列

Agent 为每个新插件完成以下工作后再交付。已安装但未登记的仓库插件，先补齐接入条件再更新。登记不安装插件，也不授权发布。市场包、官方内置包和其他仓库的插件不在此队列中。

1. **登记入口。** 在 [local-bundles.json](scripts/local-bundles.json) 增加包名。按 patch 插入顺序把每个 Host 行的 `id` 映射到 `package.json` 的 `exports` 键，如 `"example": { "entries": { "example-host": "." } }`。多入口参考会话删除。登记表不接受命令、路径或自定义重启动作。不要靠扫描 `.next` 自动信任新包。
2. **明确兼容范围。** 对 `engines.dsh` 逐版审核，使用精确版本或用 `||` 连接的精确版本。对没有该字段的既有插件，在登记表中列出 `reviewedDsh` 精确版本；它只约束本仓库的验收，不能绕过官方准入。宿主升级后重新审核。
3. **提供包内功能测试。** 把 `scripts/smoke-linked.mjs` 和所需资源列入包的 `files`。Agent 使用 Desktop Electron 的 Node 模式执行，`process.argv[2]` 是独立候选的绝对路径。失败返回非零；成功最后一行输出 `PASS: linked <包名>@<版本>`。可参考[输入框测试](plugins/dsh-composer-enter-bindings/scripts/smoke-linked.mjs)。会话删除沿用五个服务共同就绪的专用检查。不要依赖源码、开发依赖或真实用户数据。
4. **验证组合。** 用临时 profile 测试单包及与已有插件的混合批次。公共验收器检查 Host 行 ID、模块名、顺序和原始导出路径；有跨包行为时增加对应联合测试，按包名组合触发，不依赖批次大小。新增原生进程、特殊导出或其他发布布局时，先补离线保护和测试，不绕过队列。
5. **写明上线检查。** 在插件 README 和上表记录构建、测试、固定目标、重开后的可观察结果。更新具备同一条件的多个插件时，可在一次授权范围内合批，复用一次退出和重开。

`link:` 不会自动构建、安装新依赖或处理 DSH 升级造成的不兼容。出现这些变化时先按插件说明准备并验证新版本，不用版本豁免代替适配。

**链接发布检查**：外部目录和 profile 内实体包的依赖查找规则不同。Host 从 DSH 共享的裸导入应在 `peerDependencies` 声明，并避免包管理器安装第二套宿主模块。发布之前用临时 profile 链接实际候选目录，通过官方 `PluginPackages` 导入所有 Host 入口；不要装入额外的解析兜底钩子。只检查目录、版本或 patch 不够。替换核心服务的包还须共同启动替代服务，并验证工作区及临时会话可见。参见[会话删除链接验收](<plugins/dsh-session-delete/scripts/smoke-linked.mjs>)。

### 4. Windows Desktop 按需重启更新

**日常启动始终使用官方入口。** 不修改快捷方式、官方安装目录、注册表、profile 或日常启动命令，不注册服务或计划任务。单包和多包都走此流程。首次绑定及迁移按第 2 节处理。

#### 操作流程（由 Agent 执行）

1. 核对 `Runtime.getVersion`、`list_bundles`、`source`、启用状态和实际目录。先查 [本地队列](scripts/local_updates.py) 的 `status` 和 `diagnose`。后者用官方加载器判断安装清单的准入条件，即使插件已被拒载也能用；它不代表 Host 已挂载。没有自动批准未知版本的逻辑。
2. 仅在用户授权发布后，按各插件说明构建、回归并核验存档。版本用递增的 `X.Y.Z`，保留 `plugins/<包名>/<包名>-<版本>.tgz`（作用域包 `@scope/name` 的存档名为 `scope-name-<版本>.tgz`）。将 `package/` 内完整内容安全解包到**全新** `.local-releases/<包名>.next`，使用常规继承权限的独立目录，无源码链接、私有依赖或硬链接。每个授权包传一组 `--package`，填写实际审核的版本和 SHA-256。`$python` 使用 `load_workspace_dependencies` 返回的 Python 3.12；以下为 Agent 在仓库根目录的示例：

   ```powershell
   $tool = '.\scripts\local_updates.py'
   & $python -I -B $tool status
   & $python -I -B $tool diagnose
   $batch = @('--package', $name, $version, $sha256)
   # 多包时每增加一个已授权包，追加一次：
   # $batch += @('--package', $otherName, $otherVersion, $otherSha256)
   & $python -I -B $tool stage --runtime $runtime @batch
   ```

3. `stage` 逐包校验存档、候选和功能，再在同一临时 profile 做[联合验收](scripts/check-local-links.mjs)。只要同批包含会话删除和 Multiverse，就用替代 AgentLoop 执行受限的 `desktop_exec`，核对删除服务、工作区、存储和调度。`pending` 只表示入队，不启动后台进程，无截止时间。一次只保留一个未完成批次；换批前先完成或取消原批。等待时不得改登记表、验收器、存档、候选或链接。回执在 `.local-releases/.updates/current.json`，上个完成批次随下一次入队按 ID 留档。
4. 让用户选择 **本次更新成功后重开**、**退出后只更新** 或 **稍后**。稍后时保持 `pending`。有本次明确许可才带 `--reopen`，只更新则省略该参数。`$id` 取本次 `stage` 的 ID。启动后另一次调用 `status`，核对 ID、目标实例、`pid`、`locked: true`、`independent: true`、`waiting` 及 `reopen` 选择，确认独立进程存在再通知用户退出。

   ```powershell
   & $python -I -B $tool arm $id --reopen
   & $python -I -B $tool status
   ```

5. 用户先结束需要保留的工作和 Multiverse 测试，再从托盘完全退出。不要抢先重开。[一次性助手](scripts/desktop_lifecycle.py) 绑定官方进程路径、PID 和创建时间，用 Windows 进程句柄与取消事件等待，不轮询、不强退、不设置退出期限。退出后核对进程、安装身份、链接、存档及目录摘要，重新做隔离验收；随后每包保留 `.backup-<旧版本>` 再整体切换。每次切换前再次核对 Desktop 和 Runner 均已离线。`--reopen` 只在整批 `applied` 后尝试用干净的用户环境启动官方程序一次；不传递 `ELECTRON_RUN_AS_NODE`，不重放命令行。若失败或发现用户已启动则不重开、不循环重试。
6. 重开后对照 `status`、`diagnose` 和本次 `events`，逐包检查正式目录、备份、`list_bundles` 的版本与固定来源、`list_plugins` 的实际挂载状态。执行第 1 节和各插件 README 中的功能验收，涉及界面时核对当前客户端。整批通过才执行 `& $python -I -B $tool confirm $id`。`applied` 或 `launchedPid` 不代表验收完成。任一项未通过则保留回执与备份，说明差异，不在线回退。

#### 中断、取消和恢复

- 若上一批停在 `applied`，而 Desktop 已换版本且官方检查拒绝该批中的插件，旧版无法实机验收。核对 `status`、`diagnose` 并取得用户同意后，**准备新 `.next` 目录前**执行 `& $python -I -B $tool supersede $id`。该操作要求原链接、正式目录和备份摘要完整，只把旧回执标为 `superseded`（未验收），不回退、不换目录、不视为通过。下次 `stage` 照常按 ID 留档。
- `cancel $id` 取消未提交的整批；等待中唤醒事件，验收中在安全边界处理，须再查 `cancelled`。提交开始后不能取消。`blocked` 不自动重试；先核对本次 `attempt` 对应的事件、阻断进程与各包布局。仍为原始布局且复验通过时，重新取得本次授权再 `arm`。宿主、登记表、验收器或候选变化必须重新审核、重新入队。旧 `publish-session-delete.ps1` 不再用于发布；已有队列回执时拒绝从旧入口切换。
- 电脑重启或助手意外终止时，磁盘记录仍在，不注册登录任务。`status` 根据操作系统锁识别 `interrupted`。若在 `waiting` / `verifying` 中断，复核后重新取得本次授权并 `arm`；不会自动沿用上次重开授权。若提前另开实例，助手安全中止，不能拦截外部启动。
- 两次目录改名不是原子事务。提交前持久化 `committing`；出现错误时先核验全批目录摘要，再按逆序回退。`rolled-back` 保留全部候选。若提交或回退中断、或 `recovery-required`，**先停止启动，核对备份、固定路径、候选及批次 ID**。仅在完全离线时执行 `& $python -I -B $tool recover $id`，只恢复可由摘要唯一识别的原版、两次改名之间的缺口或已切换布局。未知布局停止人工核对，不覆盖、不清理。
- 回归：`& $python -I -B .\scripts\test_local_updates.py`。使用 DSH 捆绑的 Python、Node 和 pnpm，需保留会话删除与 Multiverse 的候选（或已切换的新版）及存档。测试在独立目录打包输入框插件，覆盖单包、多包、取消、回退及恢复，以测试进程代替 Desktop 生命周期，模拟最终重开，不退出用户的 DSH。

### 5. 停用与卸载

临时不用只停用整个 bundle，保留链接。确定弃用才通过 **Plugins** 或 `remove_bundle` 按包名卸载。核心服务插件仍须完全退出 DSH 后用官方 CLI，例如：

```powershell
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop remove dsh-session-delete
```

确认相关 profile 已解除引用后，才可清理发布副本。卸载不等于删除仓库源码或用户数据。

## 测试

优先使用插件说明中的测试命令。无构建依赖的输入框插件示例：

```powershell
cd plugins\dsh-composer-enter-bindings
node --test
```

## 注意

- 插件配置值（例如 composer 的 `enterMode`）由 DSH 在 profile 中管理，不写入发布目录。
- 仓库只收纳插件源码；插件无关的临时报告、数据文件不要提交。
