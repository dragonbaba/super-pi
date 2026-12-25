# Windows 桌面操作

Super Pi 可以通过 MCP 在当前交互式 Windows 桌面查找窗口、读取和操作控件，也可以截取指定窗口，按窗口相对坐标操作自绘区域。驱动作为外部进程在当前 Windows 用户权限下运行。宿主机桌面与 MXC 隔离桌面是不同的执行环境。

## 配置

安装 PowerShell 7，从上游发布页下载并解压 `windows-mcp-server-1.3.28-win-x64.zip`。此版本实测归档 SHA-256 为 `9ca69685222d3c4934680218b4a2b3b7ae5bd0c8d2ce8bc2220925f4bd924fe4`。[Windows MCP 发布页](https://github.com/sbroenne/mcp-windows/releases/tag/v1.3.28)

在 `~/.sp/agent/config/mcp.json` 的现有 `servers` 中加入 `desktop`。将示例中的程序、脚本和工作目录换成本机绝对路径。启动脚本随 MCP bridge 提供。

```json
{
  "version": 1,
  "servers": {
    "desktop": {
      "transport": "stdio",
      "onDemand": true,
      "command": "C:/Program Files/PowerShell/7/pwsh.exe",
      "cwd": "D:/Tools/windows-mcp",
      "args": [
        "-NoProfile", "-NonInteractive", "-File",
        "D:/SuperPi/packages/mcp-bridge/src/windows-desktop.ps1",
        "D:/Tools/windows-mcp/Sbroenne.WindowsMcp.exe"
      ]
    }
  }
}
```

## 按需启动

新会话、`/mcp-status`、列出服务和普通能力搜索都不会启动上述驱动。首次明确选择 `desktop` 时，空缓存会启动驱动读取目录。命中缓存时，实际调用桌面工具才启动驱动。只更新配置可用 `/mcp-reload`，更新扩展代码后请新开 Super Pi 进程。

在 CodeMode 中可用同一段脚本找到入口并激活 `window_management`、`ui_snapshot`、`ui_batch`。已启用 `mcp_search_tools` 时可直接执行第二步。发现工具本身不操作窗口。

```js
await tools.tool_search({query:"desktop uia", limit:1})
const result = await callTool("mcp_search_tools", {server:"desktop", query:"uia"})
text(result.content)
```

也可用 `{query:"desktop 填写表单"}`。单独搜索 `desktop` 时，已知的同名工具优先。如有重名，用 `{server:"desktop",query:"uia"}` 明确选择桌面。按返回的可用名称执行 `describeTools([name])` 和 `callTool(name, args)`。需要单项工具时用 `{server:"desktop",query:"ui_find",exact:true}`。查看服务用 `{mode:"servers"}`，查看桌面工具目录用 `{mode:"names",server:"desktop"}`，后者会明确选中服务。

## 定位、操作与恢复

- 用 `window_management` 的 `find` 确认唯一目标的标题、进程和句柄。单次读取可用 `ui_find` 唯一定位后 `ui_read`。同一窗口要反复操作时，用 `ui_snapshot({windowHandle, mode:"auto"})` 取得控件树，核实名称、类型和可用状态后复用控件 ID。切换窗口、替换控件或重连驱动后重新定位。
- 把已确认的步骤传给 `ui_batch`，指定同一个 `windowHandle`、`steps: JSON.stringify(步骤数组)` 和 `stopOnError: true`。优先用支持 `inputMode:"value"` 的输入控件及定点 `read`。需要比较界面变化时再用 `mode:"auto"` 读快照或按需附加批次快照。
- 如果点击取决于读回值，先结束批次，比较后再点击。批次不回滚，失败或取消后检查实际效果，避免重复提交。Windows 记事本的键盘清空校验可能失败，先读回当前文本并核对选择状态。
- 自绘控件可用 `screenshot_control`，指定 `action: "capture"`、`target: "window"`、`windowHandle`、`includeImage: true`、`annotate: false` 和 `outputMode: "inline"`。读图需要模型支持图像输入。按同一窗口的相对坐标和预期标题调用 `mouse_control`。窗口移动或缩放后刷新截图。
- 原生对话框打开后可定位其窗口，核实所属进程，再操作文件名输入框和确认按钮。本机中文系统的 `file_open` 快捷工具曾在对话框实际打开后报告超时。此时应观察对话框。
- 使用同一启动脚本的 Pi 会话共享当前 Windows 登录会话的桌面互斥锁。桌面正在使用时，第二个会话会报告连接错误。第一个会话退出或执行 `/mcp-reload` 释放进程后，在第二个会话重新加载并发现。其他桌面程序和用户仍可切换焦点。`/mcp-status` 显示连接状态，`--no-mcp` 禁用 MCP。

连续点击同一位置时，Windows 可能把两次点击识别为双击。先核对目标窗口和点击位置的实际归属，再根据应用状态确认每次操作的效果。需要两次独立单击时，注意系统的双击时间和范围。

测试范围、时延和复现命令见[UIA 控件复用实测](evidence/windows-uia-2026-12-26.md)、[本机验收记录](evidence/windows-computer-use-2026-11-19.md)及[DeskDive 对比](evidence/desktop-driver-2026-12-26.md)。
