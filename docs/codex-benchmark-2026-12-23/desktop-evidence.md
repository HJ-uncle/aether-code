# 桌面证据附录｜Codex Windows 26.1215.5372.0

2026-12-23 · 面向 Aether 的独立静态核查 · D01–D22

**最重要的边界：本次没有首屏成功证据。** 旧验证把目标版 JS 与另一版宿主组合使用。窗口可显示、主框架加载、应用报告首内容可见、用户能操作会话是不同节点。对标时应分别计时，不能用前两项替代后两项（D01–D02、D20）。

**可沿代码追踪的主线：** 主进程装配窗口与宿主服务 → preload 转交消息和端口 → `app-server-host` 管理连接及会话 → UI 订阅带版本的会话记录。Git、终端、浏览器和数据写入另有各自的入口。下文描述的是包内有哪些实现路径，不是某次启动的进程快照，也不判断 Aether 当前实现。

### 取证口径

- 无前缀路径相对于 `E:/rea/codex-src-26.1215.5372.0-clean/`，仅查 `package.json`、`.vite/build/`、`webview/`。`O/` 代指 `C:/Users/wb.xielin02/Documents/Codex/2026-12-21/gpt-codex-x20-x20-e-rea/outputs/`，仅用其中既有 manifest 和报告核对来源与旧观察。未跟随其指向的安装、重建或用户目录。
- **静态**：核过调用、条件或读写两端；**资源**：只能证实文件、依赖、声明或清单条目存在；**旧录**：2026-12-22 的既有记录，非本次复现。各条的**边界**列出不能确认的部分。未启动客户端或执行包内代码，未读用户数据、凭据、运行目录或现场日志；未查网页、Aether 源码或 Rust 源码，未做安全测试。
- 复核方法：在每条列出的相对路径内按**区分大小写的字面量**搜索冒号后的代码片段，查看相邻分支。同名方法在主机和 UI 可能各有一份，不能据此推断重复执行。打包 JS 多为长行；哈希文件名、短变量名和阈值都只适用于这份样本。报告行号按文件首行起算。

## 一、版本、启动和进程边界

### D01｜目标前端、重建宿主与 Core 不是同一份版本证据

**静态 + 旧录。** manifest 的 `sourceVersion` 为 `26.1215.5372.0`，指向本次 clean 树；`package.json` 对应内部应用 `26.1215.41732`、`prod`、build `45005`。旧重建借用 Windows 包 `26.1215.8310.0` 的宿主和外部组件，记录的 `hostVersion` 是 `26.1215.61830`。旧验证中的 `codex-cli 0.179.0` 和 `initialize` 回包属于该重建环境的独立探测。

- `package.json`：`openai-codex-electron`、`26.1215.41732`、`codexBuildFlavor`、`codexBuildNumber`、`codexWindowsPackageIdentity`
- `O/codex-client-26.1215.5372.0-runtime-manifest.json`（3–9、188–195 行）：`sourceInternalVersion`、`sourceTree`、`hostRuntimeSource`、`hostVersion`、`host and external runtime components are from 26.1215.8310.0`
- `O/codex-client-26.1215.5372.0-detailed.md`（46–56 行）：`26.1215.8310.0`、`codex-cli 0.179.0`
- `O/codex-client-26.1215.5372.0-validation.md`（第 1、2 节）：`codex-cli 0.179.0`、`reconstructed-codex-smoke`、`remoteControl/status/changed`

**边界：** 不能把重建 Core 版本、宿主、插件版本或未登录时的状态回填成目标原包事实。文件名与 manifest 相互印证来源，不等于验过原始安装包。

### D02｜从主入口到首内容：至少要分开看四个信号

**静态。** `main` 指向早期引导；随后进入 `startBootstrap`，按条件取单实例锁，在 `app.whenReady()` 后加载主模块、调用 `runMainAppStartup`。窗口管理器分别为 `ready-to-show` 和 `did-finish-load` 记日志。页面另有占位层、React 根和异步应用初始化；应用阶段表区分 `renderer_ready`、`first_content_visible` 和 `background_ready`，其中一条渲染路径通过 `onPaint` 上报首内容，主进程处理主窗口的这一信号时调用 `markInitialRoutePainted`。这些不是同一个回调。

- `package.json`：`.vite/build/early-bootstrap.js`
- `.vite/build/early-bootstrap.js`：`startBootstrap`、`n.e(733)`
- `.vite/build/early-bootstrap-733-ce8a5d7f2c185922.js`：`requestSingleInstanceLock`、`queueSecondInstanceArgs`、`app.whenReady()`、`loadMain`、`runMainAppStartup`
- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`new tO.BrowserWindow(O)`、`window ready-to-show`、`window main frame finished load`、`markInitialRoutePainted`、`flushBufferedPhases`
- `webview/index.html`：`startup-loader`、`/assets/348410.0ea93ce533.js`
- `webview/assets/348410.0ea93ce533.js`：`c.e(31059)`、`c("r0vO")`
- `webview/assets/async/31059.c1af37e3a8.js`：`createRoot`、`t.e(764680)`、`t.e(749749)`、`t.e(542412)`、`c.render(e)`
- `webview/assets/25888.2a17f609e4.js`：`"host_ready","window_created","renderer_ready","first_content_visible","background_ready"`
- `webview/assets/async/542412.b1f606efa5.js`：`initializeApp:()=>xD`、`markInitializationPhase("renderer_ready")`、`startupReady`、`app.render`、`k=n("mZsk")`、`onPaint:()=>k.I(`
- `webview/assets/async/764680.32607c4dd7.js`：`mZsk:`、`_("first_content_visible")`、`appServices?.startup?.reach(e)`、`Failed to report renderer startup phase`

**旧录与边界：** 下面的旧记录只列出窗口、框架加载等事件。**首屏是否显示有效内容、能否输入与切换线程均未确认**；不能反推成功，也不能反推白屏。即使有应用阶段标记，也还要用可见内容和真实交互验证。D20 的首轮指标更不是冷启动指标。

- `O/codex-client-26.1215.5372.0-runtime-manifest.json`（183–184 行）：`mainWindowReadyToShow`、`webviewMainFrameLoaded`
- `O/codex-client-26.1215.5372.0-validation.md`（62–65 行）：`window ready-to-show`、`window main frame finished load`、`Host startup critical-path phases completed`
- `O/codex-client-26.1215.5372.0-detailed.md`（103 行）：`ready-to-show`

### D03｜preload 同时承接普通消息和专用端口

**静态。** 应用窗口偏好设置指定 preload、上下文隔离、关闭 Node 集成。预加载通过 `contextBridge` 暴露 `electronBridge`；通用消息有确认发送器和 `invoke` 回退，反向消息转换为页面 `MessageEvent`。另有 app-host、Git、会话管理器等端口。管理器转交分支检查来源和端口数，主进程再校验事件、参数及绑定。

- `.vite/build/early-bootstrap-928-637412daeb80e1d4.js`：`"preload.js"`、`preloadPath:b`、`codex_desktop:message-from-view`
- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`getRendererPreferences(e,t)`、`contextIsolation:!0,nodeIntegration:!1`、`isTrustedIpcEvent`、`Message received for unknown window context`、`bindManagerRendererPort`
- `.vite/build/preload.js`：`exposeInMainWorld("electronBridge"`、`createAcknowledgedSender`、`ipcRenderer.invoke(ea,e)`、`codex_desktop:message-for-view`、`codex_desktop:connect-app-host`、`codex_desktop:git-worker-port`
- `webview/assets/348410.0ea93ce533.js`：`window.electronBridge`、`sendMessageFromView(e)`

**边界：** 不能把全部 IPC 简化为一次 `invoke`，也不能从一个窗口的配置推导所有 guest 的隔离效果。

### D04｜app-server-host 是桌面中介，不是 Core 可执行文件

**静态。** 主进程用 `utilityProcess.fork` 装配 App server host、Git 和 App Data 入口。`app-server-host.js` 另按需加载管理器模块，并非把所有会话逻辑放在 Electron 主进程。主机经 `process.parentPort` 接收引导、按 `hostId` 开连接、接窗口端口及接纳/撤销管理器。窗口事件口按 `bindingId` 关联；管理器直连使用 `hostId + generation`，代际失配会关端口。渲染端拿不到直连代际或连接函数时还有 `manager.dup()` 分支。

- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`entry:"app-server-host.js"`、`utilityProcess.fork`、`MessageChannelMain`、`type:"open-connection"`、`bindAppServerPort`、`directPortGeneration:t.token.generation`
- `.vite/build/app-server-host.js`：`process.parentPort.on("message"`、`Invalid app server utility bootstrap`、`"connection-window"===t.type`、`"admit"===t.type`、`a?.generation!==s`、`"retire"===t.type`、`openRemoteManagerKernel`、`r.e(347)`
- `.vite/build/app-server-host-347-aea96e8a85297e00.js`：`openRemoteManagerKernel:()=>eC`、`handleHostPrewarmThreadStart`、`Host manager does not own the requested interactive task`
- `.vite/build/preload.js`：`codex_desktop:connect-app-server-manager`、`codex_desktop:app-server-window-port`
- `webview/assets/async/749749.f56c6e8c76.js`：`appServices.appServerManagers`、`n.manager.dup()`、`serviceUsesPort:!0`、`codex_desktop:connect-app-server-manager`、`bindingId`、`Invalid chunked app server event`

**边界：** 这里能定位连接归属和两种通道，不能证明每个窗口都直连、每个线程独占进程，或一次会话中实际发生了几次 IPC。

## 二、传输、会话状态和 UI 消费

### D05｜Windows 本地 CLI 路径：管道、JSONL 与初始化协商

**静态。** 启动选择器在未选其他传输时构造 stdio。普通 CLI 分支解析命令，使用三根 pipe 启动子进程，stdin 逐条加换行，stdout 按 JSONL 解析，stderr 另处理。读取循环每片达到 **200 条或 8 ms** 时请求让出执行权。`initialize` 带客户端信息、实验 API、人工审批、扩展和通知排除项；回复会解析版本与平台。旧探测用的空能力不是该载荷。

- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`launch:{kind:"stdio"`、`clientInfo:{name:hv.E,title:"Codex Desktop"`
- `.vite/build/app-server-host.js`：`features.code_mode_host=true`、`"app-server","--analytics-default-enabled"`、`stdio:["pipe","pipe","pipe"]`、`stdio_transport_spawned`、`this.proc.stdin.write`、`Failed to parse app-server stdout JSONL message`、`stdoutSliceMessages>=200`、`stdoutSliceStartedAt>=8`、`onStderrData`
- `.vite/build/app-server-host.js`：`requiredHumanApproval:!0`、`optOutNotificationMethods`、`method:"initialize"`、`Current reported app-server version:`、`initializedPlatformFamily`、`routeKind:"initialize_response"`
- `O/codex-client-26.1215.5372.0-validation.md`（第 2 节）：`app-server --stdio`、`"capabilities":{}`

**边界：** 不能拿探测命令当唯一启动参数，不能把 `initialize` 当登录、模型请求、工具执行或 UI 成功。让出阈值不是端到端延迟或帧率。

### D06｜网络与子系统传输：先看选择条件，再看协议名

**静态。** 分派可选 WebSocket、SSH、WSL、远程控制和 stdio；普通本机 daemon 套接字分支显式排除 `win32`。带桌面账号上下文的一种 WebSocket 包装器会把符合条件的 `thread/read`、`thread/turns/list`、`thread/items/list` 等读操作映射为 HTTP GET；部分历史读取超时另有回到套接字的路径。不是所有请求都走 HTTP，也不是所有远端只走 WebSocket。

- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`wsl:"stdio"`、`ssh:"websocket"`、`launch:{kind:"remote-control"`、`launch:{kind:"websocket"`
- `.vite/build/app-server-host.js`：`app-server-control.sock`、`"win32"!==process.platform&&!t?.length`、`CODEX_APP_SERVER_USE_LOCAL_DAEMON`、`case"wsl"`、`case"ssh"`、`new pU(d,`、`asb-history-fallback:`、`/v2/threads/`、`this.http.fetch`、`method:"GET"`
- `.vite/build/app-server-host-979-d839e1bd0ddc4312.js`：`WslTransport`、`kind="stdio"`、`supportsReconnect(){return!0}`
- `.vite/build/app-server-host-882-385b448c2c4f2a7d.js`：`SshWebsocketV0Transport`、`kind="websocket"`、`AppServerTransportSshWebsocket`

**边界：** 仅证实适配器与路由条件。没有连接 WSL、SSH 或任何服务，不能推出可达性、使用占比、后端实现或所有 Windows 环境的默认传输。

### D07｜线程、轮次、历史加载是不同操作

**静态。** `thread/list`、`thread/start`、`thread/resume`、`thread/fork` 与 `turn/start`、`turn/steer`、`turn/interrupt` 都有请求点。中断带线程和轮次标识。历史读取器能按能力选分页或带 `includeTurns` 的读取；存在游标不前进检查。UI 有单独的历史边界和更早轮次加载调用。调度器只对候选读方法按参数、优先级、来源等条件合并在途请求，也能拒绝过期请求。

- `.vite/build/app-server-host.js`：`async listThreads(`、`method:"thread/start"`、`sendRequest("thread/resume"`、`sendRequest("thread/fork"`、`method:"turn/start"`、`sendRequest("turn/steer"`、`sendRequest("turn/interrupt"`
- `.vite/build/app-server-host.js`：`supportsPaginatedThreadHistory()`、`sendRequest("thread/read",{threadId:t,includeTurns:!0}`、`sendRequest("thread/turns/list"`、`thread/turns/list returned a repeated cursor`、`coalescedRequestIds`、`queue-expired`
- `webview/assets/async/749749.f56c6e8c76.js`：`desktop.thread_history_load`、`loadConversationHistoryBoundary`、`loadOlderConversationTurnsPage(t,`、`thread/turns/list returned an unchanged cursor`

**边界：** 不等于每次打开会话都会完整恢复、所有读取都去重，或中断请求一定终止了底层进程。线程分叉也不等于 Git 工作树创建。

### D08｜从通知到状态：文本、命令输出与文件变化分流

**静态。** 连接端区分响应、服务端请求和通知。窗口事件通路把 `mcp-response` 按主机和消息 ID 交给结果或错误回调；`mcp-notification` 另按方法处理，例如技能有更新时使相关查询失效。会话处理器按会话、轮次、条目和目标合并文本；可用时走帧调度，否则有 **16 ms** 的缺省调度间隔。命令输出走另一条 **50 ms** 间隔队列；文件补丁更新写入 `fileChange`。`turn/completed` 可先排空积压再提交状态，失败或中断时清理输入缓冲。

- `.vite/build/app-server-host.js`：`routeKind:"response"`、`dispatchServerRequest(e,t)`、`routeKind:"notification"`、`case"item/agentMessage/delta"`、`case"item/commandExecution/outputDelta"`、`case"item/fileChange/patchUpdated"`
- `.vite/build/app-server-host.js`：`case"mcp-response":return e.response(t)`、`case"mcp-notification":return e.notification(t)`、`getTextDeltaQueue().enqueue`、`fallbackIntervalMs??16`、`flushIntervalMs:50`、`applyFrameTextDeltas(e)`、`case"turn/completed"`、`itemStreamState.drainBefore`、`pauseInterruptedQueue`
- `webview/assets/async/749749.f56c6e8c76.js`：`case"mcp-response"`、`i.onResult(c.yi(e.message.id`、`i.onError(c.yi(e.message.id`、`codex/event/skills_update_available`、`renderer.notification_apply`、`getTextDeltaQueue().enqueue`、`applyOutputDeltas`、`flushIntervalMs:50`

**边界：** 主机和 webview 均打入同类逻辑，不代表每次会执行两遍。这里的调度与 D05 的管道解析让出、D14 的终端回显、D20 的屏幕可见时间均不同。

### D09｜UI 消费带版本的会话记录，不止接收裸 delta

**静态。** 主机按 `epoch` 和 `revision` 尝试重放，无法满足时可发 `reset`；较大的重置可拆成开始、分段、提交。UI 的 `conversation` 订阅检查保留版本，处理重置、`changes`、`resume`，再按条目、文本、命令输出、轮次补丁更新。它还把已渲染的 turn ID 回传给历史视口。连接断开有 `cached` 与 `unavailable` 两种表示。窗口另有全量、仅活跃、仅状态、无事件等消费模式。

- `.vite/build/app-server-host.js`：`getTranscript(e,t,r)`、`transcriptReplay.since`、`type:"resume",fromRevision`、`transferId:"transcript"`、`type:"reset-start"`、`type:"reset-commit"`、`subscribeConversation(`
- `webview/assets/async/749749.f56c6e8c76.js`：`rpc.subscribe({type:"conversation"`、`Transcript resume has no matching retained revision`、`case"reset-part"`、`Transcript changes arrived before reset commit`、`case"turn-patch"`、`aggregatedOutput`、`renderedTurnIds$`、`setHistoryViewport(r,i)`、`et?"cached":"unavailable"`、`windowAppServerEvents??"all"`

**边界：** 这是 UI 侧状态消费和视口反馈的证据，不保证每次断线都能续传、缓存落盘、列表始终虚拟化，或每个通知对应一次 React 渲染。

### D10｜对话审批与 Git 变更审阅是两条链

**静态。** 命令执行和文件变更的审批按方法分派，界面可用会话与请求标识回传决定，包括拒绝。另一条链由变更审阅界面把操作、文件、来源和工作目录交给 Git worker；worker 读取审阅快照，区分暂存、取消暂存、还原等动作。

- `webview/assets/async/542412.b1f606efa5.js`：`item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`Unknown approval request method`
- `webview/assets/async/517594.08819e9c0c.js`：`replyWithCommandExecutionApprovalDecision(D,e,"decline")`、`replyWithFileChangeApprovalDecision(D,e,"decline")`
- `.vite/build/app-server-host.js`：`replyWithCommandExecutionApprovalDecision`、`replyWithFileChangeApprovalDecision`、`getApprovalActionContext`、`Host manager is not ready`
- `webview/assets/async/492238.07ec5f75fc.js`：`method:"apply-review-section-changes"`、`operationSource:"review_patch"`
- `.vite/build/worker.js`：`case"apply-review-section-changes"`、`reviewSnapshot`、`preserveTypeChangeSections`、`case"apply-patch"`

**边界：** 审批答复不等于补丁已落盘，审阅操作也不等于批准智能体执行。没有验证任何策略的实际执行或 Git 写入结果。

## 三、桌面工具与任务执行

### D11｜工作树：创建、归属、清理和恢复各有条件

**静态。** 主进程为 Git 单独建立 utility 与端口。待创建和托管创建都可携带起点、环境配置和流 ID；worker 有 Git `worktree add` 路径，并报告目录分配、日志和 setup 开始。待创建路径能区分目录已建但 setup 失败。自动清理会避开新建、正在挂接和受固定线程保护的目录；固定线程元数据不可得时有跳过分支。恢复要核对托管范围、已有 checkout 的归属及快照是否存在，再请求恢复并更新归属。

- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`e1B.j("git")`、`worktree_pending_create`、`worktree_managed_create`、`[worktree-create] setup-failed`、`skip-pinned-thread-metadata-unavailable`、`newbornWorktreeRoots`、`attachingWorktreeRoots`
- `.vite/build/worker.js`：`case"create-worktree"`、`handleCreateWorktree`、`"worktree","add","--detach"`、`create-worktree-path`、`create-worktree-stream`、`create-worktree-setup-started`、`case"managed-worktree-state"`、`case"restore-worktree"`、`this.worktreeRestores.restore`
- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`archiveAttachedWorktree`、`restoreAttachedWorktree`、`managed-worktree-state`、`The archived worktree snapshot is missing.`、`method:"restore-worktree"`、`setOwnerThread`

**边界：** 未创建、归档或恢复任何仓库。不能推断自动清理默认开启、外部 checkout 也受托管，或所有未提交内容都一定可恢复。

### D12｜本地自动化：心跳续原线程，cron 可另建线程

**静态。** UI 把 `automations.local` 能力回传调度器。常规启动挂在首内容阶段，设有渲染就绪超时回退；仅唤醒启动可选 `host_ready`。本地调度器默认每 30 秒检查、每次取至多 3 个候选；能力开关、进行中集合、目标线程状态等还会限制执行。心跳根据 `targetThreadId` 恢复线程并启动轮次；cron 路径先建待定运行记录，再启动线程、替换运行线程 ID，可选择工作树。工作树模式要求有目录的项目。

- `webview/assets/async/542412.b1f606efa5.js`：`automations.local`、`localAutomationsScheduler?.setCapability`、`heartbeat-automation-thread-state-request`
- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`isWakeOnlyLaunch()?"host_ready":"first_content_visible"`、`tickMs:b=3e4,maxPerTick:v=3`、`listDueAutomations`、`setLocalAutomationsCapability`、`Heartbeat automation blocked by thread state`、`resumeThread(e.id`、`automation_heartbeat_`、`e.startTurn(n,t,i)`
- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`Worktree automations require a project with a folder`、`prepareCronTurnReadState`、`threadSource:"automation"`、`s.startThread(o)`、`replaceAutomationRunThreadId`、`s.startTurn(Q`、`settleAutomationRunsInterruptedByRestart`、`backfillAutomationNextRuns`
- `.vite/build/early-bootstrap-928-637412daeb80e1d4.js`：`automation.toml`、`settleAutomationRunsInterruptedByRestart`、`thread_id LIKE 'pending:%' THEN 'ARCHIVED' ELSE 'PENDING_REVIEW' END`、`WHERE status = 'IN_PROGRESS'`

**边界：** 重启结算把仍在运行的占位记录归档，其他进行中记录转待审，不能解释为自动重跑或恰好执行一次。轮询参数不是触发精度，也不证明退出后仍能调度或云端具备同等能力。

### D13｜文本编辑有真实编辑器和冲突返回，不只是代码高亮

**静态。** 文本编辑模块导入 `mRGf` 并构造视图，注册文档更新、外部变更同步和选区修改审阅。该模块可追到 CodeMirror 的 `EditorView` 实现。保存保留 UTF-8 BOM 信息；普通宿主经 `workspaceFiles.saveText` 传期望修改时间，主进程比较后写入或返回冲突。提供 `cloudFileAccess` 时另有元数据检查和 `fs/writeFile` 请求。

- `webview/assets/async/922649.9a210388c6.js`：`nm=i("mRGf")`、`this.editorView=new nm.L`、`nm.L.updateListener.of`、`syncExternalChange()`、`resolveSelectionEdit`、`hasUtf8Bom`、`workspaceFiles.saveText`、`sendRequest("fs/writeFile"`
- `webview/assets/async/473403.79cff65f58.js`：`mRGf(t,e,i)`、`class iz`、`L:()=>iz`、`EditorView.update`、`@codemirror/state`
- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`async saveText({content:e,expectedMtimeMs:t`、`if(t!==o)return{outcome:"conflict"`、`await uC.writeFile(s,e,i)`

**边界：** 只能定位这条文本编辑路径，不能推断全部预览都用同一内核、完整 IDE/LSP 能力，或“先比较再写入”提供跨进程原子互斥。主题里的 `diffEditor` 字样不是 Monaco 实例证据。

### D14｜集成终端：xterm 渲染、可挂接会话、多后端

**静态。** 渲染模块引用 `dsH1` 创建终端并装配适配尺寸、链接等插件，分别转发输入和尺寸。宿主管理会话、窗口/对话映射、滚动缓冲和再次挂接的 `init-log`。本地后端调用 `node-pty`，Windows 有 shell 选择；远端后端使用带 `tty` 的进程会话，还有独立的任务环境分支。

- `webview/assets/async/110788.29e60ac560.js`：`r("dsH1")`、`new n.Terminal(`、`new a.FitAddon`、`o.onData(`、`isReplayingInitLog`、`_.A.resize(Q`
- `webview/assets/async/940561.a923a01cb9.js`：`dsH1(e)`、`xterm.js:`、`get onData()`
- `webview/assets/async/749749.f56c6e8c76.js`：`getHostService().create`、`getHostService().attach`、`getHostService().write`、`getHostService().resize`
- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`terminalManager.createOrAttach`、`sessionsByWindowConversation`、`type:"init-log"`、`createLocalTerminalBackend`、`eoT("node-pty")`、`getAvailableShells()`、`createRemoteTerminalBackend`、`startProcessSession({command:n,tty:!0`、`createEnvironmentBackend`

**边界：** D08 的命令执行条目不是这个交互终端。再次挂接和回显不证明应用重启后仍保留 shell 进程、所有输出或完整终端状态。

### D15｜内置浏览器有独立会话和页面交互桥

**静态。** 浏览器管理器传入专用页面预加载，管理导航和会话可用性；禁用时取消导航并处置相关会话，启用时要等配置完成，初始化失败有单独警告。页面端交出连接端口，处理按选区创建评论、准备截图和按点打开设计编辑器等命令，页面隐藏时处置连接。UI 有 `browser.in-app` 能力判断。

- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`browser-page-preload.js`、`browser-sidebar-manager`、`browserPagePreloadPath:eEn`、`setInAppBrowserFeatureEnabled`、`this.sessionNavigation.cancelAll()`、`Failed to initialize the in-app browser session`
- `.vite/build/browser-page-preload.js`：`codex_desktop:connect-browser-page`、`pagehide`、`case"browser-sidebar-runtime-create-comment-from-selection"`、`case"browser-sidebar-runtime-prepare-comment-screenshot"`、`case"browser-sidebar-runtime-open-design-editor-at-point"`
- `webview/assets/async/237193.e614b79a00.js`：`name:"browser.in-app"`、`isCapable`、`whenReached("first_content_visible")`

**边界：** 能证明内置页面有交互实现，不能据此断言 Chrome 扩展已连接、外部浏览器可控、截图实际成功或所有账号都有入口。启用条件见 D22。

### D16｜插件管理、技能发现、MCP App 容器和插件资源分开记

**静态。** UI 有读已装清单、安装和卸载请求；主机分别实现插件列表、添加市场、安装/卸载、技能列表。另有 MCP App guest 装载路径，指定专用 preload、会话、上下文隔离及 sandbox；guest 通过带 `initId` 的消息移交端口，宿主有拒绝初始化分支。这与 D15 的浏览器页面 preload 不同。

- `webview/assets/async/749749.f56c6e8c76.js`：`sendRequest("plugin/installed"`、`sendRequest("plugin/install"`、`sendRequest("plugin/uninstall"`
- `.vite/build/app-server-host.js`：`async listPlugins`、`sendAppServerRequest("plugin/list"`、`method:"marketplace/add"`、`method:"plugin/install"`、`method:"plugin/uninstall"`、`method:"skills/list"`
- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`sandbox-preload.js`、`s.preload=mq`、`s.sandbox=!0`、`mcp_app_sandbox.attach_expired`、`mcp_app_sandbox.init_rejected`
- `.vite/build/sandbox-preload.js`：`codex_desktop:mcp-app-sandbox-guest-message`、`initId:s,portNames:o,type:"init"`

**资源 + 旧录。** 目标树只凭依赖声明能确认包名，不能从 `workspace:*` 还原依赖版本。重建 manifest 列有 browser、chrome、codex-app-tools、computer-use、unified-computer-use 等条目，其中多项 `pluginManifest` 为 `26.1215.61830`。这只是重建清单，不是目标原包的启用列表。

- `package.json`：`"@oai/cua-repl": "workspace:*"`、`"browser-api": "workspace:*"`、`"app-server-manager": "workspace:*"`
- `O/codex-client-26.1215.5372.0-runtime-manifest.json`（125–180 行）：`"plugins"`、`"name": "browser"`、`"name": "unified-computer-use"`、`"pluginManifest": "26.1215.61830"`

**边界：** 未检查插件本体或运行会话；不能确认安装、加载、授权、工具可用性或隔离的实际效果。`mcp-notification` 这个桌面消息名本身也不能证明调用过外部插件。

## 四、存储、恢复与度量

### D17｜SQLite 写入按用途分派，不是一张“聊天数据库”

**静态。** 主模块有生产默认 `sqlite/codex.db` 路径构造、全局状态文件名及配置入口。写入器管理器按路径复用 worker，检查同一路径的 owner 类型，使用 `MessageChannel` 交给 `sqlite-writer.js`。worker 区分 `desktop`、`global-state`、`summaries`、`core-state`；全局设置按 `(scope, key)` 写入，摘要表用 principal、host、thread 组合主键并带版本迁移。自动化运行、目录和时间线另有表或查询。

- `.vite/build/early-bootstrap-928-637412daeb80e1d4.js`：`"codex.db"`、`"sqlite",n`、`.codex-global-state.sqlite`、`config.toml`、`SQLite database already has a different owner`、`sqlite-writer.js`、`workerData:{path:e,kind:t,port:o}`
- `.vite/build/sqlite-writer.js`：`case"desktop"`、`case"global-state"`、`case"summaries"`、`case"core-state"`、`CREATE TABLE settings`、`ON CONFLICT(scope, key)`、`CREATE TABLE thread_turn_summaries`、`PRIMARY KEY (principal_key, host_key, thread_id)`、`PRAGMA user_version = 2`、`ROLLBACK`
- `.vite/build/sqlite-writer.js`：`automation_runs`、`local_heartbeat_runs`、`FROM thread_timeline_ledger`、`ORDER BY sequence`

**边界：** 不把分派类型等同于实际数据库个数；不把摘要、时间线或目录当全部原始会话的唯一真源。未打开数据库，不能确认迁移结果、当前 schema、持久化内容或故障耐久性。

### D18｜线程目录与聊天搜索各有后台入口

**静态。** 目录 worker 将线程元数据整理为带 host、thread、来源、最近时间、cwd、分支等字段的条目，并过滤部分来源。写入器有目录插入、查询和同步序列更新。聊天搜索另经带端口的 worker，`Search` 声明流式返回，接收请求 ID、界面 ID、查询和内容去抖参数，还接收控制命令。

- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`thread-catalog-entry-worker.js`、`threadCatalogSyncManager`、`chat-search-worker.js`、`this.chatSearch=`
- `.vite/build/thread-catalog-entry-worker.js`：`Missing thread catalog entry worker port`、`hostId:t,threadId:e.id`、`sourceRecencyAt`、`gitBranch`、`ambient_suggestions`
- `.vite/build/sqlite-writer.js`：`INSERT INTO local_thread_catalog (`、`SELECT * FROM local_thread_catalog`、`UPDATE local_thread_catalog_sync_state`、`observation_sequence = observation_sequence + 1`
- `.vite/build/chat-search-worker.js`：`Chat search requires its host source port`、`AW("Search"`、`stream:!0`、`debounceContent`、`e.search(t,r,n,i,a)`

**边界：** 目录和搜索有不同入口，不等于搜索只查这张表，也不能确认全量全文索引、常驻 worker 数、召回率或冷启动耗时。

### D19｜恢复分四层：窗口重载、utility 退出、传输重连、视图再订阅

**静态。** 窗口异常退出后有 **500 ms** 延迟重载分支，同一 webContents 存在尝试标记时不再安排，`did-finish-load` 清标记。无响应、加载失败有独立报告路径。utility 退出时中止关联连接、撤销绑定并关端口。连接关闭会清进程会话、文件监听等；支持重连的传输才进入受条件约束的退避，登录需求和版本错误可跳过。UI 管理器订阅失败则有单独的重试，延迟公式从 **250 ms** 起、上限 **10 s**。

- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`maybeRecoverFromRendererCrash`、`rendererRecoveryAttempts.has`、`rendererRecoveryAttempts.delete`、`Failed to reload crashed window`、`Renderer unresponsive`、`Renderer did-fail-load`、`App server utility exited`
- `.vite/build/app-server-host.js`：`clearProcessSessions("connection-closed")`、`clearFileWatchSessions()`、`failDisconnectedRequests`、`supportsReconnect(){return"websocket"===this.kind}`、`Skipping reconnect after version error close`、`app_server_connection.reconnect_scheduled`
- `webview/assets/async/749749.f56c6e8c76.js`：`Math.min(250*2**(e-1),1e4)`、`desktop_recovery.manager_reconnecting`、`desktop_recovery.manager_subscription_restored`、`manager_port`

**边界：** 普通 CLI 的 stdio 与 D06 中同名为 stdio 的 WSL 适配器，其 `supportsReconnect` 返回不同。重载、连上、恢复订阅、恢复会话、恢复正在执行的工作不能画等号；没有故障注入或无损恢复实测。

### D20｜遥测区分进程资源、接收消息、可见片段与首轮可用

**静态。** 主进程读取 Electron 进程指标，记录工作集汇总及完整性、渲染进程 CPU、Git 调用数。另有进程采样 worker，其 Windows 分支读取进程资源；主快照中的一条额外子进程采集分支反而排除了 Windows。页面初始化有 Sentry 调用。UI 将通知接收与可见片段分开：采样路径用 host/thread/turn/item 对应 DOM，经 `MutationObserver` 与帧回调检查片段，可出现不匹配或取消。

- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`process-telemetry-worker.js`、`app.getAppMetrics()`、`electron_process_working_set_complete`、`renderer_process_cpu`、`git_worker_invocations_last_30s`、`"win32"!==process.platform&&await this.addChildProcessFields`
- `.vite/build/process-telemetry-worker.js`：`readProcessResources(e)`、`"win32"===process.platform`、`cpuTimeMs`、`rssBytes`、`Missing process telemetry port`
- `webview/assets/async/542412.b1f606efa5.js`：`initRendererSentry()`、`app.initialize.start`
- `webview/assets/async/16798.7086727938.js`：`data-response-update-host`、`data-response-update-thread`、`data-response-update-turn`、`data-response-update-item`
- `webview/assets/async/749749.f56c6e8c76.js`：`renderer.notification_receipt`、`response_update_to_visible_fragments`、`new MutationObserver(T)`、`first_fragment`、`last_fragment`、`conversation.milestone.duration_ms`

**首轮口径。** 本地首轮发送后，`first_turn_send_to_local_thread_usable` 的成功分支等待**自己的消息可见**和**输入器就绪**两项标记齐全，取二者较晚的时间。这里测的是发送后可操作性，不是模型首 token，也不是应用冷启动。

- `webview/assets/async/736851.b5fcb48660.js`：`startLocalThread`、`mark("own_message_visible"`
- `webview/assets/async/126466.db366e8d01.js`：`requireVisibleAtPaint:!0`、`mark("composer_ready")`
- `webview/assets/async/749749.f56c6e8c76.js`：`local_thread_first_send`、`Math.max(d.own_message_visible,d.composer_ready)`、`first_turn_send_to_local_thread_usable`

**边界：** 字段和采样代码不是采样结果。不能据此给出速度、内存、成功率、实际上传情况或服务器保留策略；DOM 观察也不等于独立屏幕录像。

## 五、输入能力与功能门控

### D21｜多模态：输入构造、生成结果、实时会话要分别判断

**静态。** 图片构造区分本地路径和 data URL；发送前 UI 有不支持图片的拦截原因。非云音频准备路径检查 app-server `audioInputs` 能力；从附件补充本地音频时还查模型 `inputModalities`，另有上传后以 `fileId` 表示音频的分支。生成图片作为独立条目保留状态和保存路径。实时语音另有启动请求、麦克风获取、转录增量消费，并非普通音频附件的别名。

- `.vite/build/app-server-host.js`：`type:"localImage",path:t`、`type:"image",url:e`、`getAppServerVersion(),"audioInputs"`、`inputModalities?.includes("audio")`、`type:"localAudio"`、`type:"audio",fileId:e`、`case"imageGeneration"`、`savedPath:e.savedPath`
- `webview/assets/async/126466.db366e8d01.js`：`inputModalities?.includes(t)`、`supportsImageInputs`、`unsupported-image-inputs`
- `webview/assets/async/749749.f56c6e8c76.js`：`navigator.mediaDevices.getUserMedia`、`realtimeVoiceSessionId`、`sendThreadRealtimeStartExtensionRequest`、`enqueueRequest("thread/realtime/start"`
- `webview/assets/async/542412.b1f606efa5.js`：`case"thread/realtime/transcript/delta"`、`observeTranscriptDelta`、`CodexRealtimeVoiceSessionEnded`

**边界：** 没有获取麦克风、发送媒体或调用模型。不能断言指定模型的图片理解、出图、音频或实时语音可用；也不能从媒体素材、文件预览或上传类型推出视频推理能力。

### D22｜版本、实验配置、平台、模型和运行能力共同决定可用性

**静态。** 线程启动会读取执行配置和版本能力，配置未就绪可返回 `execution-config-loading`。本地浏览器策略查询 `experimentalFeature/list` 并翻页找 `in_app_browser`：找到则用其 `enabled`，遍历到末页仍未找到时该函数返回真，读取异常则沿用当前开关判断；结果与启动状态不同时有重启路径。另有针对云端表格工具的 Statsig 判断，以及专门按 `remote_control` 保存和读取本地开关的 SQL。这些信号的适用范围不同。

- `.vite/build/app-server-host.js`：`readExecutionAssignments`、`defaultEnableFeatures`、`execution-config-loading`、`async startThread`、`sendAppServerRequest("experimentalFeature/list"`、`audioInputs:"0.145.0-alpha.24"`
- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`async function fa(e)`、`"in_app_browser"===e.name`、`null==n.nextCursor||t(n.nextCursor)`、`Failed to read in-app browser availability`、`Relaunching to apply in-app browser policy`、`statsig.getClient()`、`checkGate("chatgpt-spaces-sheets-desktop-cloud-tools")`
- `.vite/build/early-bootstrap-134-333fe1a914b3e06c.js`：`vX="remote_control"`、`INSERT INTO local_app_server_feature_enablement`、`SELECT enabled FROM local_app_server_feature_enablement`、`localRemoteControlEnabled`

**边界：** 浏览器查找函数的回退值不是整个产品的默认开放结论。功能名、版本阈值、依赖、翻译或异步分块均不能证明某个账号获配、入口可见或服务可用。D12 的调度能力、D15 的会话初始化、D21 的模型校验仍需各自成立。

## Aether 对标时可直接复用的验收问题

以下是从证据提出的**验证问题**，不是对 Aether 现状或两者优劣的判断。

| 场景 | 分开记录什么 | 依据 |
| --- | --- | --- |
| 冷启动与首轮 | 窗口事件、首条有效内容可见、输入器能接收输入；另起计时记录首次发送到自己的消息可见且可继续输入 | D02、D20 |
| 长会话与流式输出 | 接收、状态提交、可见文本的时间差；历史翻页时另测命令输出、滚动位置和中断后的最终状态 | D05、D07–D09、D20 |
| 断连与重启 | 分开记录进程重载、传输建立、订阅恢复、记录是否丢失或重复、执行中任务最终状态；保留失败样本 | D04、D06、D09、D12、D19 |
| 数据与工作区 | 外部编辑冲突、审批拒绝、工作树 setup 失败、快照缺失、终端重挂分别验证；不以“按钮可点”代替结果 | D10–D14、D17–D18 |
| 能力表 | 分列资源存在、代码可达、当前可见、实际执行成功；同时记录宿主、Core、模型和账号条件 | D01、D15–D16、D21–D22 |

### 样本复核指纹

本次对下列文件原始字节计算 SHA-256，仅用于区分同名样本；不代表整个解包树、原始安装包或重建环境经过完整性验证。

| 相对文件 | SHA-256 |
| --- | --- |
| `package.json` | `b7137148c8ff00a33d38cf608502b4d9fb4e9d9b6267bf5f2cca1d2c9f7c4d88` |
| `.vite/build/early-bootstrap.js` | `f143ccb99cf85e13af6369e9ae71217c4211de94d3668b1511f98bb6680f7597` |
| `.vite/build/preload.js` | `21fff623bb766b7313c94ed0e7b3db13d2c138c404f7ae4fbfc34cbd8996027d` |
| `.vite/build/app-server-host.js` | `6914b5e2925dc216a7c27107c539e025217f12467625d840fd693fdd8b103324` |
| `webview/index.html` | `c8bb1699950afe39ce0d7d85050552bfac80c063bc2ecdbee62ce23b96c93aff` |
| `webview/assets/async/749749.f56c6e8c76.js` | `a3583032efcc5675bf4b43e849d7394fe06b87b5b47bb1a360b9cbed2f571540` |
| `O/codex-client-26.1215.5372.0-runtime-manifest.json` | `a7d3ba5821840f4f1f4e53489738f7863edb0da95fc5d539fc9ef63274834db5` |
