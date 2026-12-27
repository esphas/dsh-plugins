# Multiverse 0.3.2 · 隔离桌面

点击输入框工具栏的显示器图标，打开右侧的「隔离桌面」标签页。和「草图」一样，悬停约 350 毫秒后显示提示，键盘聚焦时立即显示，按 Esc 收起。同一分栏中再次点击会回到已有标签，不替换「任务管理」等其他页面。窄窗口下沿用 DSH 的全屏布局。

- **设置**：按需开启「本会话默认隔离」。只隔离一次时直接用 `desktop_exec`，无需打开开关。
- **运行项目**：列出本会话正在执行的隔离调用。按任务描述和运行短标识区分，转入后台后显示 job ID。任务结束后从列表移除。
- **实时预览**：点击项目旁的「查看」才开始取图。当前项目标为「预览中」，点击画面上方的「停止预览」可返回该项目。

隔离失败时不会在可见桌面重试。只运行可信的自驱动测试。

## 本会话默认隔离

开关初始关闭，由本地界面的宿主所有者操作。确认开关打开后，显示器图标带有状态点，后续本地标准 `pwsh` 调用（含受管子 Agent）每次新建私有桌面。其他独立会话、分叉、外部终端、CUA 和直接启动进程的其他工具不受此开关控制。关闭只改变后续调用，不会迁移或结束已运行的程序。插件按会话 ID 在宿主内存中保存选择，刷新页面后重新读取，卸载插件或重启宿主后重置。状态未知时先重连确认。

| 调用 | 时限和输出 |
|---|---|
| `pwsh`，开关关闭 | 原有 DSH 行为。 |
| `pwsh`，开关开启 | 保留 DSH 的工作目录、权限审批、返回结构、转后台和取消流程。`timeoutMs` 仍是外层等待时间；另有 **1 小时**私有桌面硬上限。正常且无残留的命令不追加诊断。 |
| `desktop_exec`，任一开关状态 | 只隔离一次。默认 **300 秒**整批硬上限，最长 1 小时，返回运行短标识和诊断。 |

开启后也会隔离纯命令行工作，增加启动成本。不要在此模式启动需要跨调用存活的服务。仅支持本机标准非持久 `pwsh`。只读模式、远程目标、不支持的解释器或缺少权限时拒绝隔离调用；不要把关闭隔离当作失败后的自动补救。

## 实时预览

在右侧「运行项目」中选择要查看的任务。无需先开默认隔离，也能查看显式的 `desktop_exec`。只显示本会话自己的运行，主会话不汇总子 Agent 的窗口。仅对启动时和查看时均为完整访问的调用开放；受限会话不创建预览管道，不要为了预览扩大文件权限。

查看期间约每半秒请求一帧，单次只选本次 Job 在该非活动桌面上最大的可见、未最小化窗口的客户区。点击「停止预览」、让标签页不再可见、切换会话或隐藏页面会停止取图，不取消测试。重新打开后需再次点「查看」。运行结束后不再提供画面。帧通过仅限本机当前用户的随机命名管道和 DSH 的所有者接口传输，插件不保存图片、不把预览传给模型、不监听额外网络端口。只读预览不提供键鼠输入。

`PrintWindow` 依赖应用响应，可能改变绘制时序。GPU 窗口可能返回黑帧、过期画面或不支持取图；没有窗口时显示等待，不改用屏幕截图。源窗口限单边 8192 像素、总计 16777216 像素，JPEG 缩略图不超过 960×540，整条响应不超过 512 KiB。验收仍以应用自行输出的本次截图和断言为准。

## 使用

对 Agent 说：“有窗口的自动测试用 `desktop_exec`，保留项目原来的图形参数。检查本次退出码、日志和新生成的截图，给我绝对路径。工具不可用时先告诉我，不要在可见桌面重试。”

需要 Windows x64 交互会话、PowerShell 7、.NET Framework 4.8 和能直接调用本地 `pwsh` 的 DSH Agent。支持 `danger-full-access` 和配置了 DSH 沙箱的 `workspace-write`，后者仍受 Windows ACL 后端限制。拒绝只读会话、远程目标及没有直接 Shell 权限的调用。工具无提权参数。

示例：将 `workdir` 指向本次新解压的可写测试副本，不使用日常安装目录。以下为工具调用参数，不是要在普通 PowerShell 中执行的命令。

```json
{
  "description": "在隔离桌面运行图形回归测试",
  "command": "$p = Start-Process -FilePath .\\Showcase.exe -ArgumentList '--audio-driver','Dummy','--fixed-fps','60','--','--verify-trace' -NoNewWindow -PassThru -Wait -RedirectStandardOutput .\\out.log -RedirectStandardError .\\err.log; if ($p.ExitCode -ne 0) {exit $p.ExitCode}; Get-ChildItem .\\validation\\trace-* -Recurse -File | Select-Object -ExpandProperty FullName",
  "timeoutMs": 300000
}
```

- `command`、`description` 必填。`workdir` 默认会话目录。长命令请转为脚本。显式等待应用并传递退出码；命令结束后，Runner 关闭 Job，终止剩余受管进程。不要启动需要跨调用保持的服务。
- `timeoutMs` 默认 300000，范围 1–3600000；从私有 PowerShell 启动开始计时。外层 DSH 另有等待上限，可能先转为后台任务。`run_in_background: true` 请求立即返回后台任务。用 DSH 返回的 job ID 调用 `job_output` / `job_kill`，不要用 `run=` 短标识。后台提交不代表测试通过。
- 将解包、准备、测试和检查都计入整批时间。后台也有硬上限。长批先拆分，或显式增加 `desktop_exec.timeoutMs`。中断后先核对回执，只续跑未完成项。非零退出由 DSH 输出 `[exit code: N]`。
- 排障请记录 DSH 模式、`run=`、分辨率、命令、退出码、首个异常、实际截图路径和渲染后端。桌面名见 `$env:MULTIVERSE_DESKTOP`。若黑帧、帧停滞、窗口焦点或弹窗异常，停止重试，先对照历史记录。不要擅自换成普通桌面、关闭沙箱或放宽权限。

### 如何判断失败原因

`[multiverse] run=12345678 stage=wait elapsedMs=876 reason=shell exit=124 cleanup=none` 表示私有 PowerShell 返回了 124，不能据此判为 Runner 超时。`reason=timeout` 对应整批到期（124），`reason=runner` 对应启动或验证异常（125）。`reason=shell` 可能来自脚本或脚本传递的应用退出码，区分二者仍需应用日志。`elapsedMs` 包含 Runner 初始化和清理。`cleanup=none` 表示退出时未发现需清理的进程，`terminated:N` 表示已终止并确认清空；`pending:N`、`failed` 或 `unknown` 需核查。DSH 强制取消可能没有末条诊断，以 job 状态和进程检查为准。

### 可选的图形入口保护

对于只允许从隔离桌面启动的图形脚本，先明确传入 `-IsolatedWindow`，检查项目自己的无窗参数，再启动应用。下例中 `$bundle` 指向已验证的 Multiverse 包根，`$appArgs` 是实际启动参数。检查失败时不要捕获后继续启动。

```powershell
$ErrorActionPreference = 'Stop'
& (Join-Path $bundle 'scripts/Assert-Multiverse.ps1') -IsolatedWindow:$IsolatedWindow -ApplicationArgs $appArgs
$p = Start-Process -FilePath $exe -ArgumentList $appArgs -NoNewWindow -Wait -PassThru
exit $p.ExitCode
```

保护脚本拒绝缺少显式开关、错误环境标识和常见 `--headless` / `--no-window` 参数，并让 Runner 重新核对当前继承的桌面及存活标记。环境变量本身可以伪造，这个检查只能减少误用，不能保证后续每个窗口的归属。

## 机制与限制

插件把固定启动脚本交给同一 Agent 作用域的 DSH `pwsh` 调度器。由 DSH 处理授权、文件策略、输出截断、后台任务和取消。每次调用新建 `WinSta0` 下的随机桌面，通过 `STARTUPINFOEX` 传入桌面名、标准流句柄白名单及不允许脱离的 Job。私有 PowerShell 先用子进程校验线程桌面，再执行命令。不调用 `SwitchDesktop`，不模拟系统输入。释放插件不会撤回已提交给 DSH 的后台任务，更新前先结束任务。

这是减少弹窗干扰的工具，不是运行恶意软件的安全边界。普通子进程通常跟随目标桌面，校验不覆盖后续每个窗口。避免单实例复用、文件关联、Explorer、系统代理启动和真实键鼠测试。文件、网络、用户配置、剪贴板、声音和 GPU 仍与宿主共享；保留项目的静音参数。不同驱动、低完整性令牌、焦点或窗口大小可能影响渲染。私有桌面不模拟第二台显示器。

## 构建、测试、发布

在本目录用 Windows PowerShell 7，安装 Node 22、pnpm，并使用系统 .NET Framework x64 编译器。链接验收需要 DSH Desktop 的 `DSH_NODE_EXECUTABLE` 和 `DSH_INSTALL_DIR`。

```powershell
./scripts/build.ps1
node --test test/*.test.mjs
node --check client.js
./scripts/candidate.ps1
```

测试用自有 WinForms 窗口、弹窗和 WGL 像素回读，不运行 Showcase。候选脚本创建独立 `dist/candidate-*/package/` 和存档，使用当前 DSH 官方解析器、临时 `link:` profile、两名 Agent、真实 Shell 和一次性测试工作区验证工具及权限。不会切换实际 profile。使用 DSH 捆绑工具链时可传 `-Node <node.exe> -Pnpm <pnpm.mjs>`。包内自带 `scripts/smoke-linked.mjs`、`test/WindowProbe.cs` 和 `test/PreviewProbe.cs`，用于离线复验，包括通过 DSH 网关读取预览、验证图像颜色与跨会话拒绝。

正式目录固定为 `E:\dsh-plugins\.local-releases\multiverse`。首次安装须经授权、核对 profile 与已有来源，将已验证的 `package/` 内全部文件放入该固定目录，用插件管理器添加该目录一次并核对 `link:`。不直链源码或候选目录。

单包和多包更新都走[仓库统一队列](../../README.md#4-windows-desktop-按需重启更新)。Agent 将通过验收的同一份存档置于 `plugins/multiverse/multiverse-<版本>.tgz`，将其中 `package/` 的全部内容原样放入 `.local-releases/multiverse.next`，核验版本和 SHA-256 后按授权入队。不要重新安装、覆盖运行中的目录或改动启动入口。先结束已提交的测试任务，完全退出后才可备份、切换或回退。重开后核对版本及 `multiverse` 入口，在新会话实际调用 `desktop_exec`，确认 `MULTIVERSE_DESKTOP` 标识、工作目录和测试进程退出状态；入队和目录切换都不代表已经加载。

重开后刷新现有页面，核对显示器图标的「隔离桌面」气泡、键盘聚焦和 Esc 收起提示。打开「任务管理」后再点击图标，确认右侧新增独立标签、重复点击不在同一分栏新增副本，明暗主题及窄栏下文字和按钮可读。用两个新会话核对仅开启的一侧 `pwsh` 返回私有标识；运行时按任务描述点「查看」，确认画面变化、停止查看不终止任务、切换标签或会话无旧帧、取消后列表清空。关闭开关后再核对普通 `pwsh`。测试按钮前不要运行可能弹窗的普通命令。

0.3.2 仅支持 DSH `0.4.0-rc.1`，使用 Cordis `4.3.0` 的 `remote:multiverse` 关联服务键。任务转入后台（`detached`）后仍可预览。升级时同步核对 `engines.dsh`、共享依赖和官方兼容性判定，未审核宿主不发布。
