# agent-connect-im

通过 QQ、微信、飞书或企业微信私聊本机 Codex 或 Cursor Agent。可以在手机上给项目提任务、补充要求、看进度，再回到电脑上继续同一段会话。

桥接进程在本机调用 `codex app-server` 或 Cursor。Cursor 默认把会话建在已打开的桌面端，因此同一项目窗口里能看到这些对话；桌面端未运行时改走 `cursor-agent`。两者各自沿用本机认证和模型服务配置。Codex 支持已经配置好的第三方模型服务。每个进程连接一个机器人，启动时指定一个项目，之后可在私聊里用 `/项目` 切换。使用出站长连接或长轮询，无需公网回调地址。

| 平台 | 连接方式 | 私聊输入 | 进度 | 回复 |
| --- | --- | --- | --- | --- |
| QQ | QQ 机器人 WebSocket | 文字、图片、语音、文件 | 流式或普通消息 | 文字、图片、语音、文件 |
| 微信 | iLink 长轮询 | 文字、图片、语音、文件 | 普通消息 | 文字、图片、语音、文件 |
| 飞书 | 自建应用长连接 | 文字、图片、语音、文件 | 普通消息 | 文字、图片、语音、文件 |
| 企业微信 | 智能机器人长连接 | 文字、图片、语音、文件 | 流式或普通消息 | 文字、图片、语音、文件 |

## 快速开始

准备 Node.js 22.18 或更高版本，以及可以在目标项目正常对话的 Codex CLI 或 Cursor Agent CLI。以下以默认的 Codex 为例，使用 Cursor 可直接按照下一节启动。首次安装 CLI 可运行 `npm install -g @openai/codex`。若命令不在 PATH 中，将 `CODEX_BIN` 设为可执行文件的绝对路径。

~~~sh
git clone https://github.com/cxykhaos/agent-connect-im.git
cd agent-connect-im
npm ci
codex --version
npm start -- qq /path/to/project
~~~

把 `/path/to/project` 换成实际项目目录。首次启动时用手机 QQ 扫描终端二维码，按提示完成机器人绑定。等终端显示已连接后，**将终端显示的配对码单独私发给机器人**。收到“配对成功”后，可以试试下面的消息。

~~~text
帮我找出这个项目的测试入口
/会话
/权限 项目
修复刚才发现的问题并运行测试
/状态
~~~

新会话默认无沙箱，以本机当前用户权限执行。发送 `/沙箱` 可切回沙箱。启动时设置 `IM_ALLOW_FULL_ACCESS=0` 可强制使用沙箱。每个机器人和项目仅接受一个配对账号的私聊，忽略群聊和其他账号。配对成功后重启会复用绑定。首次配对前重启会生成新码。一个机器人只运行一个接收进程。并用多个平台时，分别在不同终端启动。

## 使用 Cursor Agent

安装 [Cursor CLI](https://cursor.com/docs/cli/installation)，在本机执行 `cursor-agent login` 完成登录。已有 Cursor CLI 登录或已配置 `CURSOR_API_KEY` 时可直接使用。只使用 Cursor 时只需安装 Cursor CLI 和本项目依赖。

在仓库目录运行 `npm ci` 后，选择一条命令启动。配对方法与上文相同。

~~~sh
npm start -- qq /path/to/project --agent cursor
npm start -- weixin /path/to/project --agent cursor
npm start -- feishu /path/to/project --agent cursor
npm start -- wecom /path/to/project --agent cursor
~~~

也可设置环境变量 `IM_AGENT=cursor`，命令行 `--agent` 优先。可通过 `CURSOR_BIN` 指定 Cursor Agent CLI 可执行文件的绝对路径。切换后端时先停止原进程，再重新启动。两种后端共享机器人配对，各自保存会话、权限和模型设置。

- Cursor 的只读沙箱使用 Ask 模式，项目沙箱使用 Agent 模式。这两种设置分别保存会话，切回时恢复对应的对话。`/无沙箱` 和 `/沙箱` 在当前会话内切换。`/new` 只重置当前设置下的会话。
- `/会话` 显示桥接端名称和 Cursor 会话 ID。桌面端会话可在打开同一项目的窗口里按名称查找。若本次走的是 CLI，可在同一项目中运行 `cursor-agent --resume <会话ID>` 接续。若已保存的是 CLI 会话而桌面端当前可用，`/会话` 会说明下一条消息将改走桌面端并新建会话。私发 `/模型` 查看可用模型，再发送 `/模型 模型ID` 切换。`/思考` 和 `/上下文` 会写入模型参数，例如 `auto[context=500k,effort=high]`。设置 `IM_CURSOR_DESKTOP=0` 可让 Cursor 会话只走 CLI。
- 首次使用时，先在项目目录运行一次 `cursor-agent` 确认工作区信任。Cursor 支持进度查询、流式步骤、手动压缩和执行中补充要求。桌面端补充消息会尽量插入当前回合；CLI 打印模式仍会中断后续跑。桌面端 `/压缩` 走原生摘要，CLI 则先生成摘要再新建会话。
- 四个平台接收的文件和图片保存在状态目录的 `inbox/`。Cursor CLI 会把该目录加入 `--add-dir`，桌面端会把它加入会话工作区，沙箱模式下也可以读取这些附件。

## 平台配置

### QQ

已有 QQ 机器人时，可在当前终端设置 `QQ_APP_ID` 和 `QQ_APP_SECRET`，再运行快速开始里的启动命令。确认机器人开通单聊权限，测试阶段把发送账号加入可用范围。文件发送和流式进度取决于平台授权。

默认以 **Markdown** 发送 QQ 私聊回复（`msg_type=2`）。按 [QQ 官方说明](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/type/markdown.html)，**单聊、群聊**自定义 Markdown 已对所有机器人开放，一般不用单独申请模板；**频道**场景才需内邀。不支持表格等扩展语法时可能仍显示原文。若发送被拒（如 `40034090`），桥接会**自动改发纯文本**（去掉 `**`、`*` 等标记），终端会提示一次；也可主动设 `QQ_MARKDOWN=0` 始终纯文本。进度以 `【进度】`、过程说明以 `【思考】`、最终答复以 `【结果】` 开头。

扫码依赖可选包 `@tencent-connect/qqbot-connector`。如果只使用应用凭据，可以用 `npm ci --omit=optional` 安装。遇到 QQ 域名 IPv6 解析超时，可在启动时设置 `QQ_IPV4=1`。

### 微信

~~~sh
npm start -- weixin /path/to/project
~~~

用支持 iLink 的微信账号扫码确认，再私发配对码。已有接入信息时，设置 `WEIXIN_BOT_TOKEN` 和 `WEIXIN_BASE_URL`，后者使用登录返回的 HTTPS 服务地址。程序使用消息附带的上下文令牌回复。

QQ 和微信优先使用环境变量，其次读取本机扫码缓存。重新扫码可在启动命令末尾加 `--login`，例如 `npm start -- weixin /path/to/project --login`。再次使用扫码缓存时，请移除对应的环境变量。

### 飞书

在飞书开放平台创建自建应用，启用机器人，申请读取用户发给机器人的单聊消息、以应用身份发送消息的权限。设置 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET` 后启动进程。

~~~sh
npm start -- feishu /path/to/project
~~~

在事件与回调中选择长连接，订阅 `im.message.receive_v1`，发布版本并确认账号在可用范围内。打开机器人私聊发送配对码。

### 企业微信

在企业微信创建智能机器人，选择 API 模式的长连接方式，设置 `WECOM_BOT_ID` 和 `WECOM_SECRET`。确认机器人可向单聊用户发送消息。

~~~sh
npm start -- wecom /path/to/project
~~~

## 操作指令

| 私聊消息 | 效果 |
| --- | --- |
| `/设置`、`/设置 重置` | 查看指令与当前选项，或恢复默认设置 |
| `/状态` | 查看当前任务并持续接收进度，直到任务结束 |
| `/续发` | 继续接收上次发送中断的剩余文字 |
| `/会话` | 获取当前会话的名称与 ID |
| `/项目`、`/项目 绝对路径` | 查看当前项目，或切换到已存在的目录并开始新会话 |
| `/中断`、`/stop` | 停止当前 Agent 任务，保留会话和已完成的操作 |
| `/new` | 下一条任务新建会话，默认无沙箱，保留旧会话记录 |
| `/压缩`、`/compact` | 空闲时压缩当前会话上下文 |
| `/思考 Ultra` | 设置低、中、高、极高、Ultra 或默认，具体支持取决于 CLI 和模型服务 |
| `/上下文`、`/上下文 500k` | 查看或切换上下文窗口，例如 `272k`、`500k`、`1m` 或 `默认` |
| `/模型` | 列出当前后端可用的模型 |
| `/模型 模型ID`、`/模型 默认` | 切换模型或恢复本机配置 |
| `/权限 只读`、`/权限 项目` | 只读或项目可写。Codex 项目模式启用网络访问并允许写入项目的 .git 目录 |
| `/无沙箱`、`/沙箱` | 切换当前会话权限，可附任务或补充要求。执行中切换会中断当前轮，再用新权限接续任务 |
| `/图片 assets/demo.png`、`/文件 dist/build.zip` | 取回项目内的文件，路径可包含空格 |
| `/语音 clips/test.wav` | 把项目内音频转换为平台语音消息 |
| `/朗读 你好` | 合成语音并发送 |
| `/语音回复 今天改了什么` | 用文字和语音回复这次提问 |

会话权限保存在本机，后续消息和重启后恢复的同一会话沿用所选权限。升级前创建的会话沿用原沙箱设置。`/会话` 或 `/设置` 可查看当前权限。桥接在所选权限下以非交互模式运行，执行时无需逐条确认；**无沙箱或项目沙箱**下，Cursor 桌面端的命令审批、搜索确认和其它待交互会由桥接自动处理，并在需要时向私聊推送以 `【审批】` 开头的命令摘要，无需再盯客户端弹窗。只读沙箱会代拒执行并在 QQ 提示。四个平台都可以直接发补充消息。追加成功后，机器人新发一条状态消息，显示权限、累计用时、已执行步数和当前动作，QQ 会在新消息上继续更新。

- Codex 通过 `turn/steer` 向正在运行的任务追加消息，使用原生上下文压缩。`/上下文` 会设置 `model_context_window`。
- Cursor 桌面端补充消息优先插入当前回合；失败时再中断续跑。CLI 打印模式只接收一次输入，补充消息会立即中断当前进程，等它退出后用原请求和所有补充内容续跑。已经完成的操作会保留，外部命令可能仍在运行。桌面端手动压缩保留同一会话；CLI 会先生成摘要，再用摘要初始化新会话，两步都成功后才切换。原会话保留在 Cursor 中。

### 会话和进度

Codex 首次任务完成后，程序会给会话命名，例如“QQ 私聊 · 日期时间”。在使用相同项目路径、模型提供商和 Codex 数据目录的桌面端按名称查找。若原会话已有活跃写入者，桥接会尝试新建分支，此时以 `/会话` 返回的 ID 为准。

Cursor 在桌面端已运行时，默认创建桌面会话，名称类似“QQ · Cursor · 日期时间”。打开桥接所用的同一项目后，可在会话列表中看到并继续。已有的 CLI 会话不会自动出现在桌面列表里，下一条新会话会改走桌面端。

进度统计已完成的命令、文件修改、搜索等工具调用，纯文字回答可能为 0 步。QQ 流式消息前期约 4 秒追加一次，长任务逐渐降低频率。普通进度在约 8 秒和 38 秒各提示一次。执行中发送一次 `/状态`，QQ 会立即续更当前动态消息，之后约每 15 秒更新。原消息已满或失效时，会使用最新消息续发，累计用时和步数保留。其他平台约每 30 秒更新。QQ 回复额度用尽后尝试每分钟主动推送，实际送达受平台主动消息权限和频率限制。连续没有新的 Cursor/Codex 输出会中止本次调用（默认 12 分钟，可用 `IM_AGENT_IDLE_MS` 毫秒数覆盖）。

QQ 最终回复每段最多 920 个字符，其他平台每段最多 3600 个字符。遇到临时故障自动重试。发送仍失败时，桥接进程会在内存中保留未确认的文字。发送 `/续发` 可继续接收，空闲时发送 `/状态` 也会续发。`/new`、切换项目或重启桥接会清空待发内容。

Codex 或 Cursor 请求最终失败时，机器人在原私聊中发送原因和处理建议。例如“Codex 请求失败（HTTP 429）。请求被限流，请稍后重试。”自动重试成功时只发送正常结果。Agent 返回可用的错误信息时，通知会附上最多 320 个字符的报错摘要，遮盖常见凭据、服务 URL 和本机路径。若 IM 平台本身无法送达，桥接会尝试一次简短通知，仍失败时在本机终端提示。

### 图片、语音和文件

语音默认转为文字交给当前任务。使用 `/语音回复` 请求语音回答，也可以用 `/朗读` 直接合成文字。单条语音限制 60 秒，较长音频用 `/文件` 发送。

- QQ 和微信优先使用平台转写。缺少转写时需要配置本机 `IM_STT_BIN`。企业微信提供转写文本。飞书需开通消息资源读写和语音文件识别权限，或使用本机转写。
- `IM_STT_BIN` 指定可执行程序，标准输入接收 16 kHz 单声道 WAV，标准输出返回 UTF-8 文字。自定义转写优先于飞书语音识别接口。
- macOS 使用系统 say，默认 Tingting，可用 `IM_SAY_VOICE` 选音色。其他系统安装 espeak-ng，或设置 `IM_TTS_BIN` 指向从标准输入读文字、从标准输出写音频的程序。
- 语音编码使用 FFmpeg 和 silk-wasm，QQ 和微信使用 SILK，飞书使用 Opus，企业微信使用 AMR。可用 `IM_FFMPEG_BIN` 指定本机 FFmpeg。机器人需要相应平台的媒体上传与发送权限，实际送达取决于账号授权和平台限制。

可以直接发图片或文件，也可以给附件配说明。单个文件上限 50 MiB，平台可能有更低的限制。图片按内容识别，其他文件以本机路径提供给所选后端分析。压缩包作为普通文件接收。下载失败时回复会区分链接不可用、超时和大小超限等情况。

回传文件需要由配对用户直接发送取回指令。仅支持项目内当前用户拥有的普通文件，跳过隐藏路径和符号链接。`/图片` 支持 PNG、JPEG、GIF。

## 本机数据和自启动

默认状态目录为 `~/.agent-connect-im`，可用 `IM_STATE_DIR` 指向项目外的独立目录。扫码凭据保存在各平台的 `credentials.json` 中，环境变量提供的凭据只在内存使用。配对、偏好、会话引用、微信游标和收到的附件按平台、机器人和项目隔离。终端显示当前状态目录。附件保存在其中的 `inbox/`，可按需清理。要更换配对用户，停止进程，删除对应状态目录的 `binding.json` 并重启。

Windows 推荐经 `tools/windows/run-hidden.ps1` 守护桥接进程（崩溃后自动拉起，并设置 `CURSOR_BIN`）。`cli.mjs` 在计划任务等缺少用户 PATH 的环境也会自动解析 `%LOCALAPPDATA%\cursor-agent\cursor-agent.cmd`。登录自启请用下方安装脚本注册计划任务。先停止前台守护进程，进入本仓库根目录，替换项目路径后运行。需确保登录会话能访问所选 CLI 的配置和环境变量。

Windows 上如果没有设置 `HTTP_PROXY`、`HTTPS_PROXY` 或 `ALL_PROXY`，桥接会沿用当前用户的系统代理，并让 `127.0.0.1` 和 `localhost` 直连。Codex CLI 不会自己读取系统代理，缺少这一步时任务可能一直停在 0 步。

~~~powershell
powershell -File tools/windows/install-autostart.ps1 -Channel qq -Project C:\path\to\project -Agent cursor -Node "C:\code\core\node22\node.exe"
~~~

卸载：

~~~powershell
powershell -File tools/windows/uninstall-autostart.ps1 -Channel qq
~~~

macOS 可通过 LaunchAgent 登录自启。以下示例用于已经在终端扫码和配对的 QQ 机器人。先停止前台进程，进入本仓库根目录，替换项目路径后运行。需确保登录会话能访问所选 CLI 的配置和环境变量。使用 Cursor 自启动时，把下方设置 `CODEX_BIN` 的一行替换为以下两行。

~~~sh
plutil -insert EnvironmentVariables.IM_AGENT -string cursor "$agent"
plutil -insert EnvironmentVariables.CURSOR_BIN -string "$(command -v cursor-agent)" "$agent"
~~~

完整的 Codex 自启动示例如下。

~~~sh
project=/path/to/project
agent="$HOME/Library/LaunchAgents/io.github.agent-connect-im.qq.plist"
mkdir -p "$HOME/Library/LaunchAgents"
plutil -create xml1 "$agent"
plutil -insert Label -string io.github.agent-connect-im.qq "$agent"
plutil -insert ProgramArguments -json '[]' "$agent"
plutil -insert ProgramArguments.0 -string "$(command -v node)" "$agent"
plutil -insert ProgramArguments.1 -string "$PWD/src/cli.mjs" "$agent"
plutil -insert ProgramArguments.2 -string qq "$agent"
plutil -insert ProgramArguments.3 -string "$project" "$agent"
plutil -insert EnvironmentVariables -json '{}' "$agent"
plutil -insert EnvironmentVariables.CODEX_BIN -string "$(command -v codex)" "$agent"
plutil -insert EnvironmentVariables.PATH -string "$PATH" "$agent"
plutil -insert RunAtLoad -bool YES "$agent"
plutil -insert KeepAlive -bool YES "$agent"
launchctl bootstrap "gui/$(id -u)" "$agent"
~~~

运行以下命令可停止并移除该启动项。

~~~sh
agent="$HOME/Library/LaunchAgents/io.github.agent-connect-im.qq.plist"
launchctl bootout "gui/$(id -u)" "$agent"
rm "$agent"
~~~

## 开发与许可

运行 `npm test` 执行离线测试。覆盖平台事件与回复、私聊配对、追问、进度、设置、附件和会话切换。测试使用模拟平台事件，无需机器人凭据。

本项目代码采用 [MIT 许可证](LICENSE)。第三方 SDK 适用各自的许可条款。可选的 QQ 扫码包在 npm 标注为 UNLICENSED，由 npm 单独安装。
