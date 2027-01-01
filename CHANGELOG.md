# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.4] - 2027-01-01

- 安卓会话中，自己发送的消息不再因末尾换行多显示一行空白。已缓存的历史消息也会生效，正文缩进和段落保持原样。

## [1.0.3] - 2027-01-01

- 安卓会话可一次选择最多 8 个图片或文件，按顺序上传后一起加入草稿。上传中断时可在当前面板从失败的附件继续。
- 工作台切换会话期间保留列表。Cursor 拒绝切换时再读取一次窗口状态，不再打开带有旧任务卡片的重试页。
- 修复 Codex 图片和文件消息中混入附件路径、英文说明的问题。实时消息、追加内容和手机上的旧缓存都只显示提问正文。
- 安卓更新下载按正式包摘要从中转请求数据，传输中断后从已保存的位置重试一次。旧中转无法续传时，先核对版本和摘要，再完整下载，不用较短的失败响应覆盖已有进度。
- 修复 Windows 托盘与手机更新服务时仅改版本号也重新运行 `npm ci` 的问题。核对锁文件和已安装依赖后再决定是否重装。更新失败时区分 Git、下载、解压和依赖安装错误，保留 npm 错误码。

## [1.0.2] - 2027-01-01

- 手机可以检查并确认 Windows Git 源码安装的更新，复用托盘的快进、启动检查和回滚。预约更新绑定到确认过的提交，目标变化时要求重新检查。
- 手机分开显示源码和发布包的更新渠道。新版电脑会明确告知更新被关闭、缺少文件或平台不支持。旧版源码安装需先从电脑端更新一次。

## [1.0.1] - 2027-01-01

- 修复 Cursor 后台任务完成提示被显示成「我」发言的问题。保留原始提问和首次回复，把后续说明接在同一轮里。安卓端也能合并旧版电脑发来的这类历史记录。

## [1.0.0] - 2027-01-01

- 安卓端「电脑管理」重新显示每台电脑的 Courier 版本。离线时显示上次连接的版本，与「版本与更新」一致。

## [0.9.9] - 2027-01-01

- 修复 Cursor Agents 发送消息或回复完成时，标签暂时消失导致手机清空历史和重置阅读位置的问题。短暂读不到会话时保留已显示的记录，等原标签恢复后再同步。
- 电脑端在标签重绘期间等待原会话恢复，不会重复点击发送。安卓端收到异常空页或只含当前消息的短页时，先核对历史再替换缓存。

## [0.9.8] - 2027-01-01

- 从工作台或会话列表切换 Cursor Agents 后，刷新列表时保持首行可见。已经往下浏览时保留阅读位置。

## [0.9.7] - 2027-01-01

- Cursor Agents 首次展开侧栏时保留已打开会话的标识。同一窗口重启 Courier 可恢复已核实的标签与项目映射。
- 合并 Codex 两种本机暂存键中的排队消息，按消息 ID 去重。原生队列还没清空时，手机和电脑都会阻止普通发送插队。
- 将排队消息改为立即追加后，即使第一次历史查询没有结果，也会及时处理随后到达的实时回执。
- 工作台可搜索 Cursor Agents 的会话标题和项目。会话列表跟随电脑当前选择，延迟返回的列表不会改回旧的选中项。
- 切换和新建对话时等待电脑确认目标会话。失败时保留选择界面和搜索内容，不自动重复发送。

## [0.9.6] - 2026-12-31

- Cursor Agents 按窗口、项目和会话核对切换结果。重启 Courier 后可重新定位同一窗口中的侧栏收藏，跨项目同名时不再凭标题绑定。
- 手机离线取消暂停的文件传输时，重连后自动补发取消。已确认暂停且手机离线的传输不再阻塞电脑端维护。
- 会话列表每收到一批有效数据就重新计时，连续 30 秒没有进展才超时。加载中断时保留上次完整列表供离线阅读。
- Codex 队列核对期间优先显示新预览，即使条数相同或减少也会更新。
- 离线缓存优先保留执行中、置顶、收藏和最近访问的会话。流式回复复用未变化的列表、消息和任务记录，减少重复编码。

## [0.9.5] - 2026-12-31

- Codex 原生队列核对状态独立保存，预览淘汰或服务重启后仍会等待确认。
- Cursor Agents 在电脑上打开已知会话时保留原标识。侧栏支持超过 500 条会话，普通 Cursor 读取历史失败时保留上次列表。
- 安卓端统一搜索、项目选择和会话刷新请求，支持分页、增量同步和可选的加密列表缓存。
- 每台电脑独立判断连接修复条件。普通文件手动暂停后可在线保留进度，意外断线仍有超时保护。

## [0.9.4] - 2026-12-31

- Codex 原生队列暂存文件短暂消失时暂停自动发送，手机保留同会话的上次预览并显示核对状态。
- Cursor Agents 侧栏没读完时保留缓存行。会话列表断线重连后复用，版本一致时无需重传。
- 工作台优先按原会话标识定位，Codex 只读取到目标所在页，找不到时不按标题猜测。

## [0.9.3] - 2026-12-31

- Windows 发布版默认允许已配对的手机发起 Courier 更新，每次仍需确认。已有的 `COURIER_ALLOW_UPDATE=0` 配置继续生效。

## [0.9.2] - 2026-12-31

- 手机「电脑管理」可检查并升级指定电脑的 Courier 服务。区分重启和更新预约，显示等待原因并限制取消入口。仅查看独立运行的 IDE 会话不再阻止维护。
- Codex 队列读取失败时暂停自动发送。Cursor Agents 分批加载会话时保留列表，支持强制刷新。
- 版本页区分发布时间和缓存时间，失败后缩短检查间隔。正式 APK 支持后台下载、暂停、续传和完成通知。

## [0.9.1] - 2026-12-31

- 安卓设置拆分为「电脑管理」和「版本与更新」。手机安装包和各台电脑的更新集中在版本页，显示上次成功检查的时间。改名、排序、线路、重启和移除配对保留在电脑管理页。

## [0.9.0] - 2026-12-31

- 修复安卓队列滑到底后最后一张卡片仍被遮挡的问题。原生队列和 Courier 待发送列表中超过五行的消息可以展开和收起。
- 修复部分 Windows 系统无法保存中文登录快捷方式的问题。新建快捷方式使用 `Courier Tray.lnk`，已有的中文快捷方式继续沿用。

## [0.8.9] - 2026-12-31

- 补读 Codex 桌面端已保存的排队消息。首次连接、切换会话及重连时合并两份队列，按客户端消息 ID 去重，保留重复提交的同文消息。无需重新排队。

## [0.8.8] - 2026-12-31

- 修复普通 Cursor IDE 已有排队消息未同步到手机的问题。普通启动和调试窗口均支持查看当前会话的队列，折叠时可显示数量。

## [0.8.7] - 2026-12-31

- 手机会话和任务记录可以查看 Codex 已排队的消息，按原顺序保留重复内容。队列清空后自动收起，Courier 会等待 Codex 原生队列处理完再自动发送。

## [0.8.6] - 2026-12-31

- 安卓会话和任务记录共用队列入口，分组显示 Cursor Agents 原生排队消息和 Courier 待发送任务。原生消息只读，不会重复提交。
- Windows 端同步当前会话的排队数量和可见预览。手机查看折叠队列时按需读取内容。原生队列非空时，Courier 暂停自动发送下一项。

## [0.8.5] - 2026-12-31

- Windows 端分批读取 Cursor Agents 侧栏，手机首次打开会话列表时可先查看第一批。再次打开时复用最近的列表和选中标签。
- Cursor Agents 切换后立即同步已核实的会话，省去等待其他窗口刷新的时间。现有安卓客户端可直接使用。

## [0.8.4] - 2026-12-31

- Windows 托盘菜单顶部只显示 Courier 图标和版本号。将鼠标悬停在托盘图标上仍可查看运行状态。

## [0.8.3] - 2026-12-31

- 修复 Cursor Agents 只列出顶部标签的问题。手机和 IM 可从侧栏项目选择会话，切换后核对实际打开的标签。已有安卓 0.8.2 的用户只需更新电脑端。

## [0.8.2] - 2026-12-31

- 更新 Courier 标志，安卓主题图标和通知栏同步采用新版轮廓。

## [0.8.1] - 2026-12-31

- Courier 更换为绿色 C 图标，适配安卓桌面、主题图标、通知和首次配对页。Windows 托盘保留右下角的状态点。

## [0.8.0] - 2026-12-31

- 已配对的手机可直接审批 Courier 支持的 Cursor 和 Codex 命令，升级后无需重新配对。每条命令仍需手动确认，撤销配对会让已打开的审批预览失效。
- Windows 托盘会在更新后刷新菜单。「退出 Courier」会同时关闭托盘、后台服务和看护进程，保留下次登录时的自启设置。

## [0.6.1] - 2026-12-29

- 安卓在前台预加载最近一页历史，重新进入会话时先显示缓存，再后台核对。已在进行的请求会被复用。
- 手机和电脑均更新后，刷新最近一页时仅传输新消息和修改过的正文。连接旧版电脑时仍可正常读取完整历史页。

## [0.6.0] - 2026-12-29

- 安卓发送消息时立即显示新气泡和发送状态，保留上文。修复切换旧会话后回复缺失、相同内容重复显示的问题。
- 支持在可写的 Codex 活动会话中选择「立即追加」或「排队」。会话题卡可以改选，点「完成回复」后才提交。
- Windows 托盘可按配对设备授权 Cursor 逐条审批。审批时保留执行进度，命令预览会遮盖可识别的敏感参数。改进长任务的进度同步和提问提醒。
- 会话顶部可查看 Codex 剩余额度和重置时间，Cursor 用量取自当前窗口可识别的用量栏。
- 下载完成后可直接打开文件或安装 APK。改进下载响应速度，支持从通知栏打开文件。
- 增加服务进程监控和任务恢复，改进重启后对未完成任务的跟踪。

## [0.5.1] - 2026-12-29

- Windows 锁屏时，Cursor 没有接受直接写入的消息，Courier 会尝试在原聊天框输入单行文字。输入前核对窗口和草稿，发送前逐字核对内容。输入中断时不自动重发。
- 安卓端把「未发送 · 等待解锁」和「桌面排队中」分开显示。等待解锁时可以取消，重启服务后原消息仍保留在任务记录中。
- 安卓端支持在 Codex 执行时补充要求，改进了漏回消息的恢复和正文选取。

## [0.5.0] - 2026-12-29

- 安卓支持在当前回复、会话历史和任务记录里预览本机 Codex 生成的图片和共享图片产物，可点开大图并双指缩放。需同时更新电脑服务和安卓客户端。
- 安卓会话输入框合并发送和排队按钮，可输入回答时优先回复当前问题。工作台、会话和任务记录统一显示「执行中」。
- 修复安卓端关闭失败提示后工作台仍长期显示异常的问题。支持按单次任务或桌面轮次清除异常，保留原始记录。
- 电脑按手机恢复本机 Codex 会话、项目和 Cursor 只读历史。Codex 会话可跨页搜索，Cursor 跟踪可跨轮次找回原任务。
- 待发送队列显示等待原因，可核对后继续、跳过首项或清空。历史对话保留匹配的任务产物下载入口。
- 安卓增加长按消息菜单、加密收藏、项目快捷指令、阅读位置恢复、提问跳转、历史折叠、代码块查看与字号调节。
- 文件传输支持后台进度、暂停、短时重连续传和 SHA-256 校验。
- Windows 可运行 `npm run tray` 查看服务状态、扫码配对、管理设备、查看日志和控制服务。

## [0.4.0] - 2026-12-29

- 安卓支持按本机 Codex 会话并行执行、按会话管理待发送队列、从系统分享导入草稿、展开执行步骤和下载共享目录中的任务产物。
- 区分发送、未确认、执行失败、停止与跟踪中断。取消本机一小时跟踪限制，重启时尝试通过已记录的轮次找回结果。CDP 进度跟踪默认不限时，保留显式时限配置。
- 新版安卓与电脑服务支持增量正文传输，发生改写或重连时回到完整快照。
- Codex 连接重试时显示次数。使用系统代理的电脑可启用 `COURIER_CODEX_SYSTEM_PROXY=true`，只影响 Courier 启动的本机 Codex。
- 修复安卓端续聊时，历史记录尚未写入正文导致的空白消息气泡。

## [0.3.0] - 2026-12-29

### Added
- 手机打开或回到前台时自动检查 GitHub 正式版，24 小时内最多检查一次。设置和对应电脑卡片会用红点提示更新，仍可随时手动检查。
- 管理电脑支持本机备注、排序、默认电脑、查看版本和重启 Courier。Windows 发布包支持按需开启远程升级和启动失败回滚。
- 跨会话提醒和未读标记，点通知或任务可定位原轮次。可选启用加密离线阅读，设置保留期限和空间上限。
- 安卓端可在 ZeroTier 直连和[自建中转](docs/relay.md)之间自动选路，也可按电脑指定线路。已授权的手机可用[一次性邀请链接](docs/mobile.md#用手机邀请新电脑)绑定新电脑。
- 安卓端新增跨电脑工作台、会话搜索与收藏、任务记录、文件传输和可选的 Git 差异查看。可从手机启动 Cursor、Cursor Agents 和 Codex。
- [手机设置](docs/mobile.md#手机设置)支持分别显示或隐藏「工作台」「我的电脑」「任务记录」，并可调整后台连接、自动跟随、地址显示和任务提醒。
- QQ、企业微信等 IM 可以直接使用安卓端同样的 Codex 本机会话和 Cursor 本机窗口，保留 CDP 调试窗口入口。

### Changed
- 「我的电脑」将「启动」移到卡片右侧，菜单只显示软件名称。移除配对统一在「设置 → 管理电脑」中操作，核对电脑名后再确认。
- 当前对话和历史消息统一将发送气泡靠右显示，AI 回复保持靠左。断线期间可以只读查看已加载的对话。

### Fixed
- 任务状态按提问事件、服务回执和轮次判定，避免普通问句或同名历史任务引发误报。保留未完成任务和最近 200 条已结束记录。
- 修复打开移除电脑确认框时可能闪退的问题。
- 修复进入会话和加载历史时的滚动跳动，去掉切换本机会话时的多余提示。

## [0.2.0] - 2026-12-28

### Fixed
- 修复 Codex 桌面正在执行时安卓端误报「空闲」的问题。列表与聊天页同步区分执行中、待回答和未选会话。

### Added
- Windows 安卓桥接支持普通启动的 Cursor。本机窗口通过 Windows UI Automation 读取原生提问、选择或填写答案并提交，支持新建对话、切换标签、读取项目记录和还原最小化窗口。
- 安卓端支持 Codex 原生问题卡片、选项和文字回答。支持多题依次作答、提交回执和过期校验。桌面异步提问按题目编号排队回传，Courier 发起的阻塞式提问可直接应答。
- 新增 Courier 安卓客户端，可通过 ZeroTier 分别配对多台 PC，自动重连、同步任务进度与最近记录，支持回复普通提问、停止和下发新任务。
- 手机端可通过 Codex 本地接口查看已有会话，也可连接支持 CDP 的 Cursor 和 Codex 调试窗口。详见[手机接入说明](docs/mobile.md)。
- Courier 启动时自动选择有可用调试窗口的 IDE。启动通知、手机菜单和实际转发目标保持一致。未连接时可在打开 IDE 后直接发消息，手动指定的 IDE 仍然优先。
- 手机菜单新增「切换会话」，可分页查看并切换 Codex 和 Cursor 窗口中的已有会话。QQ 私聊和群聊使用五列编号按钮，单页最多显示 24 个会话。已移除「继续任务」按钮，旧按钮只会打开会话列表。
- Windows 识别 Microsoft Store 版 Codex 的 ChatGPT.exe 主进程。QQ 和企业微信白名单用户在私聊中选择应用并确认重开后，若正常退出受阻，Courier 会自动强退同一实例并重开，无需再次确认。
- Windows 支持在 IM 中确认重开普通模式的 Cursor 或 Codex。菜单分别说明新建对话、选择窗口和启动应用的作用。
- QQ、企业微信同步 Cursor 和 Codex 界面上的步骤与正文，自动回传终稿。QQ 在空闲收尾后只续发新增部分。
- QQ 和企业微信支持发送「菜单」打开快捷按钮，可点选窗口、模式和常用任务操作。微信公众号、飞书和 Discord 支持文字菜单和相同的中文快捷词。
- One Courier process lists every open IDE window in `/targets`. `/target <n>` sends that chat to the chosen Cursor, Codex, Windsurf, or VS Code window. Codex auxiliary pages (avatar overlay and detached window) stay off that list.
- WeCom intelligent robot over WebSocket (`wss://openws.work.weixin.qq.com`). No public callback URL. Text, voice transcript, image, file, and mixed messages are decrypted and injected into the active IDE.
- Codex desktop as `BRIDGE_IDE_TARGET=codex`, driven through CDP on port 9225.
- QQ file attachments (`content_type=file` and other non-image files) download and inject the same way photos already did.
- QQ inbound photos: download `attachments.url`, inject into the Cursor composer, and relay the next text (or same-message caption) with the pending image.
- Official WeCom (企业微信), WeChat Official Account, and QQ bot adapters for the same command surface as Telegram/Feishu (`/help`, `/mode`, `/choose`, prompt relay).
- IM notification hub so CDP preflight alerts fan out to every enabled adapter, not only Telegram.
- `/choose` support on the shared CommandRouter used by non-Telegram adapters.
- QQ C2C streaming (`/v2/users/{openid}/stream_messages`) that replace-updates one bubble with growing Cursor `assistant-markdown`.
- Full-turn Composer capture: wait for `tail-status` / tool `loading` to clear and `turn-actions` to appear, then join every assistant markdown row in the pair.
- `CURSOR_RELAY_MAX_MS` (default 1 hour) for long agent turns when an IM adapter supplies `onProgress`.

### Changed
- Renamed the project from Gantry to Courier.
- `TELEGRAM_BOT_TOKEN` is optional so a machine can run WeCom/WeChat/QQ/HTTP only.
- Shared CommandRouter replies are Chinese; `/targets` lists window titles only.
- QQ group finals send custom Markdown (`msg_type=2`); C2C prefers streamed Markdown and falls back to text.
- Re-licensed Gantry from AGPL-3.0 to MIT.
- Standardized attribution: Copyright holder is Grasp Visual LLC, created by Alan Perez.
- Removed landing-page and enterprise marketing references from repository docs/metadata.

### Fixed
- 修复安卓端 Codex 本机会话先显示纯文字问题、稍后才出现选项的问题。题目和选项在同一张卡片中更新，迟到的任务进度不会覆盖卡片。
- 安卓端重进对话、切换会话或从后台返回时自动显示最新内容。上滑查看历史时暂停跟随，点击「回到最新」即可恢复。
- 修复 Android 向桌面已打开的 Codex 会话发送任务失败的问题。遇到独占写入时通过 Codex 原生队列投递，分别显示排队、执行和结果。失败任务可在对话页恢复输入。
- Outbound redaction no longer treats ordinary window titles and workbench paths as tokens (JWT / `sk-` / assignment / bearer only).
- Multi-window Cursor on one CDP port is pinned by title/`/target n` instead of the shared `workbench.html` URL.

## [0.1.0] - 2026-03-12

### Added
- Initial open-source preview of Gantry core bridge for Cursor, Windsurf, and VS Code automation.
- Multi-platform adapter support (Telegram primary, plus Discord, Email, Feishu, and HTTP API paths).
- Release gate workflow with lint, typecheck, build, smoke checks, and secret scanning.
- Smoke test coverage for prompt guardrails and persisted chat-state behavior.

### Security
- Inbound prompt exfiltration blocking and outbound secret redaction guardrails.
- Repository-level secret scanning script for tracked files.

### Known Limitations
- This is a `v0.x` preview release; interfaces and behavior may change before `v1.0.0`.
- IDE automation reliability varies by product/version and may require selector updates.
- Some platform capabilities are best-effort and intentionally documented with support labels.
