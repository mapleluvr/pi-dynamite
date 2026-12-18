# 在 Pakka 试用 Pi Dynamite

适用范围：Windows、PowerShell 7、Node 24、Pi 1.10.0 和本机的 Pakka 开发工具。先在**新 Session** 里做一次真实开发，用同一目录的 `-Continue` 验证重开。操作前保存当前工作的书面接续入口。正式的 Pi 启动习惯和其他项目保持原样。

换用上下文管理插件时，建议保留旧 Session，在原 cwd 和同一套 Pi Session 存储下用原生 `pi` 开新 Session，运行 [`/ctx-dig [主题]`](ctx-runtime-model.md#session-archaeology)。先关闭原管理插件，再加载 Dynamite。下述隔离试用有自己的 Session 目录，只能考古该试用目录的历史；公共 Pi 历史留在原处。

## 从工作区或子仓启动

在目标目录打开交互式 PowerShell。把第一行改为安装位置；从源码使用时先在该工作树执行 `npm ci`。

```powershell
$launch = 'D:\path\to\pi-dynamite\scripts\Start-Pakka.ps1'
& $launch -Check
& $launch
# 上次正常退出后，回到同一目录：
& $launch -Continue
```

- 默认工作区 `D:\Projects\pakka-works`，可用 `-Directory` 指明其中的仓库或工作树。每个启动目录有独立的 Session 子目录。需要另设实验位置时，三次都传相同的绝对 `-ProfileRoot`。
- `-Check` 会在新 profile 初始化配置，执行无持久 Session 的 Pi 预检。它检查信任、工作区规则、固定模型、原生压缩开关、工具和 Skill；不会提交用户任务。已有配置保留。默认 profile 为 `~/.pi/profiles/pakka-dynamite-trial`。Pi 仍使用自己的模型目录和登录。实际发任务会正常调用主模型。
- 入口显式装配开发工具与 Dynamite，关闭其他扩展自动发现、MCP、自动压缩和 Cache Warming。加载 codemode、工具搜索、pi-pretty-tui、pi-bash-bg 与所选 Skill。此入口不加载 Magic Context，也不提供跨 Session 的 Memory / Note；需要长期留存的决定按仓库规则写入文档。直接运行 `pi` 不经过这个入口。
- 预检失败：先看缺少的是开发扩展、信任、模型、Tokenizer 还是 profile 文件。只对自己确认过的项目完成 Pi 信任设置，核对插件路径与 Pi 版本后重新预检。预检不替代实际登录和服务容量验证。

## 一次整理和一次找回

用 `/ctx-info` 看已应用区、排队项、当前估算和 Cut。平时让 Agent 继续工作，保留重要证据；参考 [Memory Skill](../skills/dynamite-memory/SKILL.md)。例如代码已写入，脚本只需保留返回的 ID，可编辑相应 Tool Pair；已消费的结果可以直接排队。低位时排队项仍会显示在上下文中。需要立刻落实**已就绪**的编辑才用 `/ctx-flush`。重开后按来源标识用 `ctx_search` 查找，再用 `ctx_expand` 按预算读原文。旧回执中的建议只对当时有效。

需要留交接时，Agent 可以用 `ctx_write({key:"handoff",text:"任务已派发，先核对 #25 和现场状态"})`，用同一 key 更新待应用草稿。用 `/dynamite` → **Changes** 阅读或撤回指定版本。下一次有实际变更的整理会带入笔记。回到 **Session → Working history** 核对最新用户原话、失败脚本中的成功调用与阶段结论；核实当前进程后再决定是否重试。可用 `/ctx-check --full` 查完整路由与预算，各命令用 `--help` 本地查看用法。

初值为 200,000 tokens 的日常目标，普通回落建议约 133,333，保护最近 6 Steps 或 16,000 tokens 中较大的范围。目录窗口为 272,000 时，本地输入上限配置为 267,904，发送前检查按每张图 8,192 预留。工作水位使用 Dynamite 的动态占用估计，支持的图片按像素尺寸估算。校准随日常请求自动进行，Pi 的占用读数保留作诊断。这些数值描述本地使用策略；真实计费、推理和图片消耗以所用路由为准。

## 遇到暂停

先看 `/ctx-check`。出现 `[PENDING/input]` 时，原任务已在 Session 中；`[PENDING/continuation]` 还意味着已有工具结果。修正设置后用 `/ctx-continue`，无需重新输入任务。重开同一 Session 后可再检查。若放弃，`/ctx-cancel` 会写入撤回提示，已执行的操作需另行核对。遇到 `[CHANGED]` 或 `[UNKNOWN]`，先核实新增消息、实际送达情况和工具效果。

| 现象 | 下一步 |
| --- | --- |
| 首次管理的历史或新 Fork 超过目标 | 检查原 Session、当前任务和预期工作集。可以在 `/dynamite` 调高目标；愿意从请求中省略早段时，运行 `/ctx-takeover cut`，收到授权回执后用 `/ctx-continue` 接续，保留原输入一份。授权只用于当前分支的下一次转换，先兑现就绪编辑，必要时才截断。 |
| 发送前才发现空间不足且有其他就绪编辑 | 检查 `/ctx-info`，选择 `/ctx-flush` 后用 `/ctx-continue`，让 Pi 重新转换原生调用。 |
| 当前输入、保护尾部或不可计量的内容已不容纳 | 缩短输入、核对路由和容量配置，或另开新 Session 并使用交接文档。切勿靠清库或删除原文腾空间。 |
| 占用、截断的旧日志、身份漂移、缺库或未知提交 | 先停止该 Session 的其他 writer。保全原始 Session、整个 profile 及其 SQLite 配套文件。检查原操作回执；不要删除 `.owner`、截掉坏行、重复发送业务操作或重置 profile。 |

支持的协议与历史转换条件见[运行模型](ctx-runtime-model.md#changing-protocols)。旧 Session 接管沿用 Pi 历史，Magic Context 自有的存储仍单独保留。试用入口只续接本目录自己的 Session。要退出试用，结束试用进程，沿用原入口和原 Session 即可；保留两边的独立数据。详见[发送与接管](ctx-runtime-model.md#final-admission-and-takeover)。
