# OpenChamber 与 Windows Pacer

在 Windows 的 OpenChamber 中，插件随 OpenCode 服务器加载，Pacer 从用户目录的 `.pacer-openchamber/local.json` 读取任务。`remote.mjs` 把一台 Linux 服务器的同格式快照同步至 `remote.json`。每端最多显示 128 条记录；90 秒没有更新的运行任务退出列表，结束记录保留 15 分钟。进度百分比来自模型主动调用 `pacer_report_progress`，速度来自完成步骤的 Token 统计。

## 本机

1. 在仓库根目录用 Node 24 运行 `node --unhandled-rejections=strict --test openchamber/plugin.test.mjs`。在 Windows OpenChamber 会话内运行 `node --unhandled-rejections=strict openchamber/check-quota.mjs`，在 `output/` 下启动独立的内置 OpenCode 服务，核验真实表单事件和额度读数。
2. 将 `openchamber/plugin` 目录安装到 `~/.config/opencode/plugins/openchamber-pacer`，确保该目录直接包含 `index.ts`。已有版本先备份，使用同目录文件原子替换。OpenCode 自动重载。
3. 从 GitHub Actions 的 `OpenChamber Windows` 下载 `OpenChamber-Windows-x64`，将内层预览 ZIP 解压到 `%LOCALAPPDATA%\Programs\CodexPacer-OpenChamber` 下的独立版本目录。新用户先启动一次 `CodexPacer.exe` 保存布局后退出。退出 Pacer 后用 PowerShell 7.5+ 运行 `./openchamber/configure.ps1`，它会备份设置，启用 OpenChamber、关闭独立 Codex 模块，将已保存的悬浮岛和任务栏布局中的 Codex 额度改为 OpenChamber 额度。重启 Pacer。
4. 在 OpenChamber 会话内调用进度工具后运行 `./openchamber/check-live.ps1`，验证热重载过程的 PID、日志和当前会话快照。此检查仅适用于热重载所在的进程生命周期。

## OpenChamber 额度

在 Pacer 的「设置 → OpenChamber」查看剩余额度。收起时，悬浮岛用圆环和数字展示剩余百分比。数据来自 Windows OpenChamber「用量」中的 Codex 项。只有周额度时显示一周；同时有 5 小时和周额度时，默认轮换显示。布局编辑器中选择的服务是 OpenChamber。

插件从宿主提供的 `OPENCHAMBER_AGENT_TOOL_URL` 仅提取本机回环端口，启动时及每分钟读取一次 `/api/quota/codex`。`.pacer-openchamber/quota.json` 只保存获取时间、窗口长度、已用百分比和重置时间。Pacer 在读取时过滤过期窗口和超过 10 分钟的快照。额度来自本机 OpenChamber，与远程任务、会话模型和独立 Codex CLI 登录状态无关。

## 服务器

在运行 OpenChamber 的 Linux 用户下安装同一个插件。确认 SSH 已配置密钥和已验证的主机密钥，服务器可执行 `python3`。在 Windows 上运行 `node openchamber/remote.mjs SSH别名`，保持进程运行。断线后自动重连。SSH 别名是本机 OpenSSH 配置中的目标，与 OpenChamber Relay 的机器名称分别管理。只同步任务元数据，不转发用户消息、回复、工具输入和密钥。快照包含会话标题。跳转使用 `openchamber://session/会话ID`，远端会话需要本机 OpenChamber 能识别该 ID。

## 插件接口与故障隔离

OpenChamber 内置 OpenCode 2.5.1 的 `ctx.model.list()` 返回带 `data` 数组的结果；`ctx.session.get()` 直接返回会话对象。`ctx.event.subscribe()` 是异步迭代器，事件数据在 `event.data`。`ctx.tool.transform()` 接收同步编辑函数，工具执行上下文携带 `sessionID`。每个位置单独注册工具，同一服务共用订阅。所有异步后台操作必须在最终消费结果后捕获异常；事件、快照写入和工具注册分别隔离。不要用进程全局异常监听器吞掉宿主错误。
