# 删除会话

在侧栏打开会话的「…」菜单，选择「删除会话」。核对标题后点击「永久删除」。此操作无法撤销。

确认后，插件将会话 ID 交给 DSH 的 `workspaceRegistry.deleteSession`。删除范围由 DSH 决定。

## 构建与发布

运行 `pnpm pack` 构建并打包，按[仓库流程](../../README.md#4-windows-desktop-按需重启更新)发布。入队时检查取消和确认时的请求转交；界面有改动时，重开后打开确认框并取消。
