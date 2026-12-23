# Aether 与 OpenAI Codex 深度对标｜客户端 × 引擎

**评估日 2026-12-23 · Windows 本地工作树 · 产品决策 / 架构 / 验收**

> **第一决策：先把“任务到底执行到哪了”做可靠，再增加并行任务入口。** Aether 已有真正的编辑、工作树、终端、会话分支、多代理、自动化和内容交付能力。现阶段最值得投入的不是换语言、重做聊天界面或再加一组工具，而是让“已收到、已执行、已验收、已交付”对用户、界面、引擎和重启后的历史始终表示同一件事。

[先看结论](#decision) · [证据与口径](#scope) · [两套架构](#architecture) · [关键路径](#journeys) · [失败复核](#validation) · [能力矩阵](#matrix) · [改进顺序](#plan) · [如何验收](#acceptance) · [来源](#sources)

配套资料：[Windows 解包证据](desktop-evidence.md) · [864 条接口声明与位置](interfaces.csv) · [440 个原始用例与独立对照](validation.csv)。网页阅读版见同目录 [index.html](index.html)，内容由本报告与桌面附录生成。CSV 是定位工具，不是覆盖率。

<a id="decision"></a>
## 1. 不看代码也能做的决策

假设你交代：“两个人分别修桌面和服务端，跑测试，给我一份可以交付的文件。” 判断产品好不好，不是数它有几个按钮，而是中途断网、有人改了同一个文件、工具需要授权、你关掉窗口再回来，它还能不能回答四个问题：**谁在做？在哪份代码上做？做到了哪一步？结果能否核对或撤回？**

| 先问的问题 | Aether 现在是什么水平 | 对照后应该做什么 |
|---|---|---|
| 是否已经有独立 Agent 引擎？ | 有。它有独立启动、模型适配、工具调度、持久状态、权限、远程连接、CLI 和 SDK 构建路径，并非套一层网页。| 保留独立服务；给外部调用者更稳定的生命周期契约。|
| 功能少在哪里？ | 本地工作树、Git、代理和自动化都存在，但它们未形成同样明确的“每个任务拥有一个可追踪工作副本，审查后再交回”流程。| 在现有统一工作台内补任务与工作树绑定，不另造 Code 页。|
| 主要可靠性风险？ | 旧权限档位仍在部分测试与历史记录形态出现；快照对象与网络表示不一致；实验性子任务恢复没有默认贯通。| 先统一契约、做旧数据恢复演练、冻结实验开关。不要先把开关全部打开。|
| 有没有 Aether 更值得保留的东西？ | 多协议模型设置、可独立部署的引擎、Office 文件链、媒体画布、账号与管理能力都是具体资产。| 把这些做成可验收的工作成果，避免拿会话数量、插件数量当产品价值。|
| 哪边更聪明、更快？ | 本次没有同模型、同机器、同任务的双端盲测；协议和实现语言都不能回答这个问题。| 分别测壳、引擎和最终任务；不要用“Rust 比 Node 快”替代测量。|
| 是否适合开放无人值守高权限任务？ | 不能仅凭现有审批和守护模型做这个承诺。系统级能力受平台、命令类型、策略和配置限制。| ⚠ 把实际隔离、可写范围、联网和降级结果显示出来，再扩大自动化。|

**四个需要纠正的旧印象**

1. “Aether 只有 HTTP”不成立。本地部分非流式操作可走命名管道／UDS 上的 JSON-RPC，聊天主流仍走 HTTP/SSE。远程与本地的能力边界不同。
2. “Aether 不能改代码、没有工作树”不成立。Monaco 有条件可编辑和保存；本地 Git 有工作树菜单。**对话分支、文件回退、Git 工作树是三件不同的事**，不能算成一个“分支”按钮。
3. “有子代理快照客户端、就已经支持完整子代理灾难恢复”不成立。摘要与发现已接通；更强的固定版本子快照有双端开关和协商要求，当前默认服务没有宣布它。
4. “Codex 只有单一模型，或每个官方功能都比 Aether 强”不成立。开源 Core 有多种提供方和兼容配置；Aether 的区别是多种原生协议、独立服务和内容工作流。闭源后台与产品实际质量不以本地仓库判胜负。

<a id="scope"></a>
## 2. 比了谁，哪些结论可以信

| 标识 | 冻结的对象 | 证据边界 |
|---|---|---|
| A 桌面 | `D:\dev\aether-code` · `dev` · `399fb2ee575a` · 包 1.2.2 | 读实际工作树。调查开始时 8 个已改文件、2 个未跟踪文件，涉及画布、会话、剪贴板等；未回退。|
| E 引擎 | `D:\dev\ai-agent-engine` · `v2.0.0` · `d4c1959eb3bb` · 包 2.2.2 | 初查 8 个已改文件，含 ReAct、工具输出防护和两种历史后端。结果归于本次工作树，不指认某次提交导致回归。|
| D 官方桌面 | `E:\rea\codex-src-26.1215.5372.0-clean` · Windows 包 26.1215.5372.0，内部版本 26.1215.41732 | 解包编译产物，可查调用、资源、文案、条件。不是原始 TS，不代表每个账号默认获权。[逐项证据](desktop-evidence.md) |
| K 官方 Core | `D:\dev\codex\codex-rs` · `main` · `e22a98b11ee8`，提交日 2026-12-21 | 独立本地开源快照。没有拉新代码，没有重新逆向 exe。**不能证明与 D 同一构建**。|
| W 官方公开定位 | OpenAI 2026-02-02、02-04、04-16 等公开材料 | 仅用于说明产品意图和官方支持场景。地区、账户、平台、灰度和构建仍会影响可用性。|

调研期间其他开发工作仍在继续，测试后的工作树已有新增变化。提交号是源码基线而非干净的测试快照；下列数字、实验与结论以相应检查时点为准。

这里的“官方”专指 **OpenAI Codex 桌面及其对照引擎**，不是把 ChatGPT 消费端、Codex CLI、桌面内 ChatGPT 页面和云端服务当成同一套实现。旧重建版混用 5372 前端和另一版宿主，不能作为原版性能基准。既有黑屏案例说明 `ready-to-show` 仅表示窗口可显示；本轮不重启官方实例，不读真实聊天、账号或密钥，也不把先前截图当成本轮验收。

### 2.1 本轮工作的深度

- **跑过**：客户端 13 个测试文件；引擎两批共 19 个；另有失败单进程复跑、纯函数跨仓对照和观察性探针。包含真实本地 HTTP、管道、存储夹具和模拟模型；不是 440 个真实用户端到端场景。
- **读通**：从 UI 动作追到请求、服务端条件、执行、回包与恢复；官方侧将桌面证据和 Rust 可用协议分列。本报告的建议不是已有实现。
- **未测**：未跑全量回归、重新打包、带账户的官方和 Aether 两端实机竞速、真实模型账单、真实多机断线、企业控制面、macOS/Linux 实机及辅助设备。没有给总分或“做到了官方的百分之几”。
- **矩阵用词**：`验证` 为本次特定断言通过；`接通` 是静态追到相应路径，不保证现场可用；`条件` 是显式开关、平台、账号、权限或范围差异；`分层` 表示只看到部分链条；`风险` 给出可复核异常或明确限制；`未证` 表示在所查入口没有足够证据，不证明不存在；`取舍` 是定位不同。P0 表示发布或开启该能力之前必须解决，P1 是下一次产品闭环，P2 是按需求投入，保留表示不因模仿而移除。

### 2.2 规模与复杂性，不是能力打分

| 统计范围 | 结果 | 解读 |
|---|---|---|
| A 的 `src` | 1,026 个实现文件、194,243 行；分入测试的文件 193 个；超过 1,000 行的实现文件 23 个 | 另有 157 个 `e2e/**/*.spec.ts`，只是发现数。`features` 下排除 `__tests__` 有 30 个一级功能域。|
| E 的 `src` | 724 个实现文件、134,339 行；分入测试的文件 621 个；超过 1,000 行的实现文件 16 个 | 代码与数据协议从单轮对话延伸到账号、队列、审批、媒体、知识与部署。|
| K 的 `codex-rs` | 同样文件过滤下共 6,694 个 `.rs` 文件，含测试和 TUI | Rust 内联测试、CLI、平台实现和桌面编译 JS 不能与 A/E 文件行数直接比较。|
| 静态接口 | A `IPC` 常量 212 项（invoke 192、event 20）；E HTTP 字面量 351 处；K RPC 宏 301 项 | 数量衡量要维护的表面，不是 864 个用户功能。单个 RPC 可带许多事件，HTTP 模块可有别名。|

统计用本地文件树，A 取 `.ts/.tsx`、E 取 `.ts`，排除隐藏目录、依赖、输出、声明、`.generated.ts`、生成／夹具目录和快照。按路径中独立的 `test/tests/__tests__/spec` 标识分组，物理行数含注释空行、去尾部空白，不包括 CSS 和非 TS 测试文件。不能用这些数字推断覆盖率。当前工作树仍在开发，行号可能漂移，按链接文件和相邻符号复核。热点行数为初次扫描值，例如 ReAct 实现在测试后已继续编辑。

<a id="architecture"></a>
## 3. 两套系统实际如何工作

### 3.1 Aether：一个工作台，两种引擎位置，三种通信责任

```text
统一工作台：会话 / 项目 / Agent / 资源 / 自动化 / 监控
  ├─ renderer：草稿、工作区、历史、消息投影、审批卡、流合并
  └─ preload → 主进程：验证窗口/主框架/来源，持有目标引擎和凭据
     ├─ 系统能力：本机文件、Git、PTY、LSP、浏览器、更新、插件宿主
     ├─ 下一轮队列：本地日志 → 冻结请求 → 接纳回执 → 对账
     ├─ Utility：流解析、工作区搜索等；区分直接通道和回落
     └─ EngineHost
        ├─ 内嵌：本机子进程；可选管道 RPC 控制 + HTTP / SSE 聊天
        └─ 远端：身份探测、工作区绑定、HTTP / SSE 等各自传输
            ↓
独立引擎：Fastify → 鉴权/租户 → chat 路由 → 根运行/尝试/所有权
  ├─ 模型解析 → 上下文预算 → ReAct → 工具注册/预检/审批/执行/结算
  ├─ 子代理、收件箱、计划、定时任务、媒体任务、命令进程树
  └─ 活动投影与 SSE ↔ SQLite 协调记录 + JSONL 或 SQLite 历史 + 文件资产
```

最容易误判的是**控制请求与流的区别**。`engine.request` 并非另一套完全独立的业务后端。内嵌引擎可以通过管道把合格请求交给服务端处理，SSE、长流和 multipart 排除在外。管道已经写出后发生断连时，一般只让 GET/HEAD 自动改走 HTTP；尚未发送、方法不存在等情况另处理。这样做是为了不重复执行一次已经生效的写操作。[A·engine/client:55](../../src/main/engine/client.ts#L55) [A·engine/client:180](../../src/main/engine/client.ts#L180) [E·handlers:54](../../../ai-agent-engine/src/api/rpc/handlers.ts#L54) [E·src/main:154](../../../ai-agent-engine/src/main.ts#L154)

普通聊天发起处没有显式打开 `flowControl: 'ack'`；明确看到它的是插件能力流。底层 ACK 实现保证单流同一时刻只有一个等待确认的负载，不等于所有聊天消息都获得同样保证。Utility 默认批量窗口 16 ms、最多 64 条，聊天渲染调度器另有 48 ms 最大等待参数；这是不同层的调度设置，**不能相加当作渲染延迟**。[A·useChat:1632](../../src/renderer/src/core/engine/useChat.ts#L1632) [A·engine/client:500](../../src/renderer/src/core/engine/client.ts#L500) [A·plugins:154](../../src/renderer/src/core/engine/plugins.ts#L154) [A·stream-acknowledgement:3](../../src/main/engine/stream-acknowledgement.ts#L3) [A·engine-stream-bridge:59](../../src/main/utility/engine-stream-bridge.ts#L59) [A·stream-batch-scheduler:1](../../src/renderer/src/core/engine/stream-batch-scheduler.ts#L1)

### 3.2 官方：桌面产品、App Server 契约与 Core 分开看

```text
D：Electron 宿主 → preload / WebView → 桌面业务、原生能力和独立宿主
                   ├─ Git / 工作树、终端、浏览器、插件、账号等
                   └─ app-server-host / 桌面与执行服务之间的适配
K：App Server → 初始化与能力 → Thread（会话）→ Turn（一次指令）→ Item（可观察步骤）
                   ├─ Client request / Server request / 两个方向的通知
                   ├─ Core：采样、流式增量、工具并发、审批、沙箱、恢复、压缩
                   └─ rollout / state、agent 控制、工作树、模型连接等
W：云任务、外部连接器、组织能力等；不由本地代码单独证明服务质量
```

这里的 D 和 K 是**用于对标的两个快照**，图表示责任映射，不是对两个二进制做过完整互操作试验。官方 App Server 将线程管理、回合开始/插话/停止、步骤增量和反向授权请求放在一套可枚举的契约里。开源默认监听配置为 stdio，也有 Unix socket 和 WebSocket 实现，不代表桌面每个入口都用 WebSocket。[K·transport/mod:123](../../../codex/codex-rs/app-server-transport/src/transport/mod.rs#L123) [K·message_processor:233](../../../codex/codex-rs/app-server/src/message_processor.rs#L233) [K·protocol/common:604](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L604) [K·protocol/common:2023](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L2023)

**应该借鉴的是状态语义，而非重写传输。** Aether 的 `sessionId` 近似 Thread；`turnId` 表示逻辑轮次，`runId` 与 `attemptId` 进一步区分运行及尝试；消息、工具调用、审批、子代理、命令、产物分散对应 Item，并非一一映射。`streamId:eventSeq` 一类游标只描述当前观察流的位置，不是一次文件写入的身份证明。重试前要判断“没有发送、已接受但未拿到回执、已执行但展示丢失”是哪一种。[E·root-runs/index:108](../../../ai-agent-engine/src/storage/root-runs/index.ts#L108) [E·chat:1916](../../../ai-agent-engine/src/api/http/routes/chat.ts#L1916) [E·stream-bus:295](../../../ai-agent-engine/src/core/stream-pipeline/stream-bus.ts#L295) [K·protocol/common:2202](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L2202)

### 3.3 两处应优先划清的代码边界

| 热点（物理行数） | 现在同时承担什么 | 推荐切点与不变量 |
|---|---|---|
| [A·sessions/runtime:478](../../src/renderer/src/features/sessions/runtime.ts#L478) 3,919；[A·useChat:1663](../../src/renderer/src/core/engine/useChat.ts#L1663) 3,149；[A·ConversationView:80](../../src/renderer/src/features/conversation/ConversationView.tsx#L80) 2,238 | 草稿、发送、回执、历史还原、会话切换、代理观察、用户动作 | 先抽出不依赖 React 的“事件 → 状态”函数和表驱动回放用例。保留缓存键和 IPC，不要按页面复制一套状态。|
| [E·chat:662](../../../ai-agent-engine/src/api/http/routes/chat.ts#L662) 2,877；[E·react:1064](../../../ai-agent-engine/src/core/agent-loop/react.ts#L1064) 3,365 | 请求校验、接纳、模型上下文、执行、续跑、发布、收尾交错 | 先隔离请求规范化、执行所有权、对外投影三个边界。每次只替换一个，用同一份记录验证普通、排队、审批、断线四条路径。|
| [A·GitChangesPanel:282](../../src/renderer/src/features/git/GitChangesPanel.tsx#L282) 3,342；[A·git-service:1](../../src/main/git/git-service.ts#L1) 2,493 | 选区、批操作、仓库状态与真实 Git 命令 | 在现有服务上做任务工作树所有权，不把 Git 命令拼接散到 UI；预览与执行绑定同一仓库与修订。|

大文件只是排查信号。官方同样有很大的线程处理模块，不能由文件长度直接推导缺陷密度或性能。先用固定契约保住现有行为，再拆易变的责任。

<a id="journeys"></a>
## 4. 从用户动作走到磁盘：16 条关键路径

每行描述用户期待、双方的主要实现和**真正需要验证的最后一步**。D 编号对应随附的 Windows 包证据，K 编号对应第 9 节开源代码。正常发送、排队发送、立即补充和回答审批不是同一个接口。

| 动作 | Aether 路径与状态责任 | 官方对照和验收重点 |
|---|---|---|
| 01 打开应用 | [A·main/index:173](../../src/main/index.ts#L173) 在窗口可展示时显示并确认图形启动；[A·main/index:370](../../src/main/index.ts#L370) 创建窗口后按设置启动引擎。[A·renderer-recovery:29](../../src/main/renderer-recovery.ts#L29) 限制连续崩溃自动重载。 | D02 把窗口、渲染、首内容、后台就绪分列。即便没有崩溃，也可能资源加载失败。验收要看可见业务内容、能输入、能恢复，而非只看进程。|
| 02 连引擎或换远端 | [A·host:310](../../src/main/engine/host.ts#L310) 分流；本地选择运行包、保留端口、启动受管进程并尝试连接管道；远端先做 [A·remote-probe:88](../../src/main/engine/remote-probe.ts#L88) 探测。旧请求有代际和取消判断。 | D04–06 / K01。断网、目标切换、旧响应晚到必须分开测试；“服务可达”不代表对当前工作区有权。|
| 03 打开项目 | [A·Projects:1](../../src/renderer/src/features/projects/Projects.tsx#L1) → [A·fs-client:486](../../src/renderer/src/core/workspace/fs-client.ts#L486) 维护目标与路径；引擎 [E·workspace/manager:1](../../../ai-agent-engine/src/workspace/manager.ts#L1) 管目录和绑定，[E·workspace-rebind-coordinator:1](../../../ai-agent-engine/src/api/http/routes/workspace-rebind-coordinator.ts#L1) 负责变更协调。| D07 / K02。项目分组不等于工作区权限；切目录时未发送的附件、正在进行的 Git 操作及续跑请求必须继续绑定原目标或明确拒绝。|
| 04 新会话、普通消息 | [A·sessions/runtime:2418](../../src/renderer/src/features/sessions/runtime.ts#L2418) 先判上传、工作区切换、历史是否就绪；首页建任务或现有会话发起；[A·sessions/runtime:1339](../../src/renderer/src/features/sessions/runtime.ts#L1339) → [A·useChat:1755](../../src/renderer/src/core/engine/useChat.ts#L1755) 组装后送 `POST /chat`。[E·chat:1916](../../../ai-agent-engine/src/api/http/routes/chat.ts#L1916) 区分带接纳键和普通根运行创建。 | D07 / K02–03。不能把“下一轮队列的去重保证”扩写为所有发消息都具备完全相同的幂等性。|
| 05 下一轮排队 | [A·sessions/runtime:1090](../../src/renderer/src/features/sessions/runtime.ts#L1090) 保存草稿版本、模型、资源、附件；[A·session-next-turn-ipc:16](../../src/main/session-next-turn-ipc.ts#L16) 默认日志存储，SQLite worker 需显式选择；[A·next-turn-dispatcher:300](../../src/main/next-turn-dispatcher.ts#L300) 遇结果未知先查回执，不在后台盲目重发。| D07 不足以证明相同的离线队列。Aether 应保留这套保护；验收为断在“服务已接收、响应未回来”时，只出现一个根运行。|
| 06 执行中插话 | [A·steer-queue:86](../../src/renderer/src/core/engine/steer-queue.ts#L86) 指向 `/sessions/:id/steer`，[E·steer-queue:84](../../../ai-agent-engine/src/core/agent-loop/steer-queue.ts#L84) 入队，[E·steer-journal:1](../../../ai-agent-engine/src/core/agent-loop/steer-journal.ts#L1) 保留输入依据；[A·useChat:1459](../../src/renderer/src/core/engine/useChat.ts#L1459) 看到匹配的客户端消息标识才销账。| K03 `turn/steer`。用户要明确知道是“本轮已收到”还是“等下轮执行”；不能在任务切换后误投。|
| 07 选择模型、带附件 | [A·chat-send-request:40](../../src/renderer/src/core/engine/chat-send-request.ts#L40) 拦截直出媒体与代理选项混搭，按远近端序列化；[E·chat:1431](../../../ai-agent-engine/src/api/http/routes/chat.ts#L1431) 解析网关；[E·llm-adapter/factory:67](../../../ai-agent-engine/src/core/llm-adapter/factory.ts#L67) 选择协议适配器。 | K05。应验收选中模型、实际模型、图像能力、工具调用是否一致，不能用连接成功代替真实请求成功。|
| 08 上下文和生成 | [E·chat:2255](../../../ai-agent-engine/src/api/http/routes/chat.ts#L2255) 组装模型输入、系统提示与资源预算；[E·react:1064](../../../ai-agent-engine/src/core/agent-loop/react.ts#L1064) 负责循环；[E·compaction-scheduler:50](../../../ai-agent-engine/src/core/agent-loop/compaction-scheduler.ts#L50) 约束预压缩归属。 | K04–06。衡量压缩后是否保住未完成任务、用户限制、最新工具结果及引用，不只比 token 节省。|
| 09 文本、推理、工具回显 | [E·chat:2281](../../../ai-agent-engine/src/api/http/routes/chat.ts#L2281) 遍历生成器；[E·stream-bus:207](../../../ai-agent-engine/src/core/stream-pipeline/stream-bus.ts#L207) 发布；[A·ipc:669](../../src/main/ipc.ts#L669) 可转 Utility；[A·useChat:1229](../../src/renderer/src/core/engine/useChat.ts#L1229) 订阅、合并；[A·ConversationTurnWindow:6](../../src/renderer/src/features/conversation/ConversationTurnWindow.tsx#L6) 控制挂载。 | D08–09 / K03。官方按文本、命令、文件等分流，界面按版本订阅。对比应测“引擎发出 → 屏幕可见”，并查最后一段不丢失。|
| 10 工具批次 | [E·registry-factory:204](../../../ai-agent-engine/src/tools/registry-factory.ts#L204) 决定本轮可见实现，[E·registry:95](../../../ai-agent-engine/src/core/tool-registry/registry.ts#L95) 执行前预检；[E·tool-batch:400](../../../ai-agent-engine/src/core/agent-loop/tool-batch.ts#L400) 依据实现模式分组，部分并行、部分串行。 | K07。不可只看工具名或模型返回的声明判断安全；同批审批、失败、取消后未执行的同伴也必须有结果。|
| 11 审批与提问 | [A·PermissionCard:1](../../src/renderer/src/features/interactions/PermissionCard.tsx#L1) / [A·QuestionCard:1](../../src/renderer/src/features/interactions/QuestionCard.tsx#L1) → [A·useChat:2326](../../src/renderer/src/core/engine/useChat.ts#L2326) 用 `runId + toolResponse` 回送；[E·chat:1900](../../../ai-agent-engine/src/api/http/routes/chat.ts#L1900) 重复回答返回回执，批次未齐不整体续跑。 | D10 / K08 用服务端反向请求区分命令、改文件、额外权限、提问、MCP 补充信息。用户允许某个动作不等于已审阅改动。|
| 12 子代理协作 | [E·collaborators:175](../../../ai-agent-engine/src/core/subagent/collaborators.ts#L175) 已有明确任务可直接派发，多人缺少任务时先分工；[E·child-result-review:196](../../../ai-agent-engine/src/core/agent-loop/child-result-review.ts#L196) 最终收尾前查未观察结果；[A·SubagentsPanel:1](../../src/renderer/src/features/collaboration/SubagentsPanel.tsx#L1) 展示和操作。 | K09。要区分“已接纳、子任务结束、结果已记录、父任务已读、用户最终看到”。当前实验路径复测有异常，见 §5。|
| 13 中止和再接入 | [A·useChat:2446](../../src/renderer/src/core/engine/useChat.ts#L2446) 发取消；[E·chat:591](../../../ai-agent-engine/src/api/http/routes/chat.ts#L591) 与子代理取消分离。`durable` 模式连接关闭保留执行；[A·useChat:1929](../../src/renderer/src/core/engine/useChat.ts#L1929) 快照，[A·useChat:2131](../../src/renderer/src/core/engine/useChat.ts#L2131) 续流，越界转快照。| D07–09 / K02。关闭观察窗口不等于取消。显示“停止中”与“已停止”要以后台工作和命令树收尾为准。|
| 14 从回复分支 | [A·ConversationView:1044](../../src/renderer/src/features/conversation/ConversationView.tsx#L1044) → [A·sessions/runtime:2026](../../src/renderer/src/features/sessions/runtime.ts#L2026) → `/conversation/fork`；[E·conversation-fork:236](../../../ai-agent-engine/src/api/http/routes/conversation-fork.ts#L236) 处理媒体记录及附件映射。 | K02 有 `thread/fork`。复制历史不复制磁盘现场；创建分支时要说明两个任务是否仍共享目录。|
| 15 改文件、撤回、交付 | [A·SessionArtifacts:1](../../src/renderer/src/features/artifacts/SessionArtifacts.tsx#L1) 呈现成果；[E·changes/index:430](../../../ai-agent-engine/src/storage/changes/index.ts#L430) 批量撤回会检查目标和后续改动；[A·GitBranchBar:456](../../src/renderer/src/features/git/GitBranchBar.tsx#L456) 另行管理工作树。 | D10 / K10。先确认预览基线和当前文件一致；保留 AI 改动、Git 暂存、提交和合并不是同一个动作。|
| 16 定时运行、关机更新 | [A·automation-client:33](../../src/renderer/src/features/automations/automation-client.ts#L33) → [E·server:189](../../../ai-agent-engine/src/api/http/server.ts#L189) 调度器 → [E·cron-dispatch:1](../../../ai-agent-engine/src/scheduler/cron-dispatch.ts#L1) → 任务流。[A·readiness:16](../../src/main/updates/readiness.ts#L16) 冻结接纳，再查引擎、消息队列和终端。 | W1、W3。区分本机定时和常驻远端；必须验证休眠、错过触发、重复触发、更新中断和任务恢复。|

<a id="validation"></a>
## 5. 做过哪些验证，失败到底说明什么

### 5.1 原始结果：不要把失败条数当成故障数量

| 原始批次（本机 12 月 23 日） | 文件 | 通过 | 失败 | 覆盖点 |
|---|---:|---:|---:|---|
| A 桌面 14:56 | 13 | 124 | 0 | 本地 RPC、Utility、ACK、崩溃恢复、权限展示、排队、视图缓存、插件流、子代理通知等 |
| E 核心与路由 14:56 | 14 | 200 | 6 | 策略、RPC、效果记录、循环、压缩、工具结算、快照、发布顺序、会话分支等 |
| E 专项 15:00–15:02 | 5 | 58 | 52 | 异步代理、审批续跑、根准入、显式协作、子快照；专门选择高风险路径 |
| **不重复原始合计** | **32** | **382** | **58** | **440 项；复跑和探针不计入。** |

这是**刻意偏向复杂场景**的抽样，不是产品稳定率。13 个客户端文件没有失败也不等于完整界面可用。引擎共 258/316 通过。正向证据包括 `conversation-fork` 28/28、`tool-batch-settlement` 49/49、`collaborator-chat` 9/9、`security-mode-defaults` 12/12；它们没有覆盖下面所有失败条件。

**版本提醒：** 调研过程中其他工作仍在修改两个仓库。初始规模是第一次扫描值；例如 `react.ts` 在原始测试后又改动过，故此处记录测试批次时间、文件与断言，不把结果宣称为后来每个工作树状态的结论。没有改动现有产品、测试断言、公开插件文档或基线。请在候选发布提交上重跑下表。

| 文件，原始通过/执行 | 可复核事实 | 如何处理 |
|---|---|---|
| [E·chat-recovery.test:307](../../../ai-agent-engine/src/api/http/routes/__tests__/chat-recovery.test.ts#L307) 20/22 | 已结束与正在运行的快照，307、379 行均只在差异中看到预期 `deferredToolCallIds: undefined`、实际 JSON 无字段。 | 大概率是内存对象与 JSON 表示差异。断言在后续检查前停下，**不能因此认定后续回放已通过**。|
| [E·chat-ordered-publication.test:188](../../../ai-agent-engine/src/api/http/routes/__tests__/chat-ordered-publication.test.ts#L188) 5/9 | 188、223、254 行期望主模型 0 次，实际 1；276 行预期 2 次，实际 4。 | 在试验注册和明确阻塞提交的条件下，检查并发语义与展示边界，不认定真实账单翻倍。|
| [E·chat-async-subagents.test:103](../../../ai-agent-engine/src/api/http/routes/__tests__/chat-async-subagents.test.ts#L103) 11/31 | 项目上下文未捕获、一个请求接纳摘要不匹配、取消/等待、多人分工和收尾文本未命中等。| 先确认测试是否走到了目标模型和工具，再查依赖关系与主代理验收。不能把 20 条都归因于同一字段。|
| [E·chat-deferred-tool-resume.test:65](../../../ai-agent-engine/src/api/http/routes/__tests__/chat-deferred-tool-resume.test.ts#L65) 2/12 | 7 条首先被原工具档位不符的 409 拦截；另有挂起状态、收尾及候选拒绝断言失败。| 既要旧数据的明确处理，也要确认迁移后工具仍可解析；不能为通过测试而取消权限校验。|
| [E·chat-production-admission.test:30](../../../ai-agent-engine/src/api/http/routes/__tests__/chat-production-admission.test.ts#L30) 2/22 | 8 条续跑摘要、2 条接纳摘要不匹配，另有自动化、输出、持久化预期和 2 个 5 秒超时。 | 名称含 production 不等于都用默认配置，有些测试显式开启三个候选开关；超时不等于线上耗时。|
| [E·live-child-recovery.test:242](../../../ai-agent-engine/src/api/http/routes/__tests__/live-child-recovery.test.ts#L242) 34/36 | 同一行有读不到 `toolEnd` 与对象不相等两种失败。 | 查状态帧与工具帧排序、版本和固定水位，不凭结果断言子进程丢失。|

### 5.2 三项把结论缩小到可行动范围的检查

**实验 A｜旧档位与当前档位。** `toolProfile` 是一轮任务能用哪一组工具的标记，和队列的历史所有者 `owner` 不是同一个字段。旧用例用 `code` 构造某些记录或摘要；[E·tool-profile:5](../../../ai-agent-engine/src/api/http/tool-profile.ts#L5) 当前统一返回 `general`，默认生命周期 `durable`。[A·next-turn-admission-protocol:4](../../src/main/next-turn-admission-protocol.ts#L4) 现有队列用 `general / durable / 2`，还主动保留旧 owner 并阻止错误投递；[E·chat:907](../../../ai-agent-engine/src/api/http/routes/chat.ts#L907) 续跑检查原档位。旧身份和请求内容不应被静默改写。

- 在**不改生产代码和断言**的独立 Vitest 对照里，只在内存中对三个测试文件的模拟输入换档，选择原来失败的 16 条：**11 条通过，5 条仍失败**。通过的包括 6 条接纳续跑和 5 条延期工具。剩余现象包括工具不可用、重复工具错误顺序、未捕获项目上下文、两条缺少目标续跑文本。此数不替换上表原始结果。
- 另用 A 的 `freezeQueueRequest`、`assertFrozenQueueRequest` 和真实请求头函数，直接调用 E 的 [E·root-admission/index:82](../../../ai-agent-engine/src/storage/root-admission/index.ts#L82)、[E·continuation:41](../../../ai-agent-engine/src/storage/root-admission/continuation.ts#L41)。文本、仅附件、嵌套元数据、普通续跑、子任务续跑 **5 组均匹配请求键与摘要**；把传输语义改为不匹配时 **5 组均按预期拒绝**。这是函数级互操作，不含真实登录、HTTP 代理、数据库提交或重启。
- **判断**：已有证据表明旧夹具会造成误报，也存在必须处理的旧记录兼容问题。尚不能证明所有老用户都有此类记录。先做只读分类统计，针对已冻结请求提供“按旧契约安全继续／说明无法继续并保留草稿”，不能自动把旧任务用更宽权限重投。

**实验 B｜父任务是否先于子任务完成。** 两个首批失败文件在单 worker 下重跑 31 条，仍为 25 通过、同样 6 失败。再给其中 `holds parent content and end…` 的模拟适配器和断言前增加只读观察，不修改预期。测试显式打开 `newStreamPublication`，延迟子结果提交确认。观测次序：

```text
主模型 1 次（已读到 subagent_start 工具回执）→ 子模型 2 次（含写文件后续）
子提交 ACK 仍被扣住：事件列表已含 MAIN_RESULT，current.finished 为 false
```

这里“事件列表里有正文”**不等于 UI 已展示最终答案，也不等于任务已结束**。异步系统允许主模型提前继续独立工作；真正要产品决定的是，哪些文字可以提前展示、哪些是必须等子结果确认的最终成果。[E·react:2165](../../../ai-agent-engine/src/core/agent-loop/react.ts#L2165) 区分延迟文本，[E·child-result-review:196](../../../ai-agent-engine/src/core/agent-loop/child-result-review.ts#L196) 在最终收尾前检查依赖。建议用“可提前计算；明确标记进度；依赖型最终交付在证据确认前为零；提交失败可恢复”替代含混的产品定义；保留原调用次数检查直到对成本与语义作出决策。

**实验 C｜快照测试是否证明数据丢了。** [E·root-runs/index:268](../../../ai-agent-engine/src/storage/root-runs/index.ts#L268) 在没有延后调用时可构造显式 `undefined`，而网络 JSON 不保留这种对象字段。两次 diff 匹配这个现象，未见由此证明消息丢失。应该定义字段缺失、空数组、有具体 ID 三种明确语义，用网络合同约束双方；再跑完整回放断言，不能简单删除字段比较。

### 5.3 最重要的接线发现：子代理 v2 不是一个总开关

| 层 | 实际代码 | 判断 |
|---|---|---|
| 已发布基础能力 | [E·subagent:56](../../../ai-agent-engine/src/api/http/routes/subagent.ts#L56) 返回 v2、摘要、工具/事件分页、细节分块、水位、主动发现和生命周期变化。 | 能发现和翻看子任务，不能据此断言支持所有恢复模式。|
| 客户端协商 | [A·engine/client:220](../../src/renderer/src/core/engine/client.ts#L220) 要求 `boundedSnapshotChildren`、`publishedChildRecovery`、`authoritativeChildUsage` 三项均为数字 1。 | 少任一个就不会通过该分支。[A·useChat:1929](../../src/renderer/src/core/engine/useChat.ts#L1929) 按协商结果添加恢复参数。|
| 默认装配 | [E·server:141](../../../ai-agent-engine/src/api/http/server.ts#L141) 直接注册 `chatRoutes`；[E·chat:574](../../../ai-agent-engine/src/api/http/routes/chat.ts#L574) 先要两个显式 true，持久路径再要第三个；[E·chat:2564](../../../ai-agent-engine/src/api/http/routes/chat.ts#L2564) 未开启时拒绝相应协议。 | **默认未启用增强路径**。仍有普通快照、已有子运行投影与重放。不是“没有会话恢复”。|
| 实验实现 | [A·published-snapshot-client:37](../../src/renderer/src/core/engine/published-snapshot-client.ts#L37) 有按快照身份读分块；[E·live-child-recovery:30](../../../ai-agent-engine/src/api/http/routes/live-child-recovery.ts#L30) 校验选择器；[E·chat-production-admission.test:119](../../../ai-agent-engine/src/api/http/routes/__tests__/chat-production-admission.test.ts#L119) 显式开关。 | 默认集成测试、故障恢复和旧版本降级全部过关前，不应仅修改公告位或 UI 开关。|

<a id="matrix"></a>
## 6. 能力矩阵：10 组、115 项

[长会话加载专项：Codex 如何分页，Aether 卡在哪里（含两组实测）](long-conversation.html)

先看“当前证据”与最右一栏。左列 D 是桌面证据、K 是本地开源 Core、W 是公开定位。`验证` 只指该行中的相关边界在本次抽样中有正向证据，不表示整行所有体验已通过；优先级是建议，不是测评得分。A 是客户端，E 是引擎。章节引用可到文末索引按编号反查。

### I. 产品入口、应用壳与可用性

| 编号 · 维度 | Codex 的参照 | Aether 的落点与限制 | 当前证据 | 排序 | 对用户最有用的改进 / 验收 |
|---|---|---|---|---|---|
| 001 · 产品中心 | W1、D07：并行任务、查看与干预 | 统一工作台、项目、Agent、资源与监控 [A·navigation:31](../../src/renderer/src/app/navigation.tsx#L31) | 取舍 | 保留 | 首页优先列出待我处理、失败和已交付，不复制第二个壳。 |
| 002 · 导航与按需加载 | D02：引导、应用加载、后台就绪分开 | 插件、项目、监控、自动化等页面 lazy [A·pages:5](../../src/renderer/src/app/pages.tsx#L5) | 接通 | P1 | 冷启动抓取首屏依赖；打开管理页前不阻塞输入。 |
| 003 · 入口与多实例 | D02：单实例条件、第二次唤起参数 | 实例 profile、协议链接与窗口唤起 [A·main/index:308](../../src/main/index.ts#L308) [A·instance-profile:1](../../src/main/instance-profile.ts#L1) | 条件 | P1 | 第二次打开链接只聚焦正确账号、引擎和任务，隔离实例不抢系统入口。 |
| 004 · 深链与外部编辑器 | D07、D13：本地会话与文件查看 | 会话链接、系统打开与 VS Code 窗口支持 [A·conversation-link:1](../../src/main/conversation-link.ts#L1) [A·open-with-vscode-window:1](../../src/main/open-with-vscode-window.ts#L1) | 接通 | P2 | 迁移目录后给出重新定位，不打开错误文件或重复窗口。 |
| 005 · 启动可用性 | D02、D20：首内容与首次发送后可操作分别打点 | ready-to-show 显示并确认图形启动 [A·main/index:173](../../src/main/index.ts#L173)，未证明同口径端到端门槛 | 风险 | P0 | 启动后验证根节点、工作台或错误页和输入响应，区分引擎离线。 |
| 006 · 崩溃与无响应 | D19：窗口、宿主和通道分层恢复 | 重载跟踪器默认最多两次自动恢复；另处理无响应和 GPU [A·renderer-recovery:29](../../src/main/renderer-recovery.ts#L29) [A·main/index:244](../../src/main/index.ts#L244) | 验证 | P1 | 受控崩溃、挂起、进程正常但空白分测；不无限重启。 |
| 007 · 主题、字体与图标 | D02 只证明加载，不能判断视觉满意度 | 主题令牌和编辑器/终端取色 [A·tokens:1](../../src/renderer/src/assets/tokens.css#L1) [A·palette:1](../../src/renderer/src/core/theme/palette.ts#L1) | 取舍 | 保留 | 用暗色、浅色、高对比和 125/150% 缩放检查正文及对比度。 |
| 008 · 快捷键、焦点与无障碍 | D13、D14 有键盘交互；未做辅助技术评测 | 菜单和快捷键设置 [A·application-menu-model:1](../../src/renderer/src/app/application-menu-model.ts#L1) [A·KeybindingsSettingsView:1](../../src/renderer/src/features/settings/KeybindingsSettingsView.tsx#L1) | 未证 | P1 | 键盘独立完成发送、批准、读差异、回退；再测中文输入法和读屏顺序。 |
| 009 · 多语言与帮助 | D 的 WebView 与原生菜单资源需逐面核对 | 可见硬编码中文导航，独立帮助与文档服务 [A·navigation:32](../../src/renderer/src/app/navigation.tsx#L32) [A·docs-server:1](../../src/main/docs-server.ts#L1) | 分层 | P2 | 面向海外前再提取文案、复数、日期与错误码；不把语言包数算翻译质量。 |

### II. 进程、通信、远端与版本协商

| 编号 · 维度 | Codex 的参照 | Aether 的落点与限制 | 当前证据 | 排序 | 对用户最有用的改进 / 验收 |
|---|---|---|---|---|---|
| 010 · 隔离的窗口桥 | D03：contextBridge、消息和专用端口 | 主窗口 sandbox、contextIsolation、关闭 Node，发送方与主框架校验 [A·main/index:148](../../src/main/index.ts#L148) [A·ipc-security:43](../../src/main/ipc-security.ts#L43) | 接通 | 保留 | 加新 IPC 必测错误来源，不把网页或插件当可信工作台。 |
| 011 · 宿主故障边界 | D04：App Server、Git、App Data 分离 | EngineHost、Utility、主进程系统服务并存 [A·supervisor:1](../../src/main/utility/supervisor.ts#L1) [A·main/index:171](../../src/main/index.ts#L171) | 接通 | P1 | 在大仓库记录主线程停顿，再决定是否迁 Git 或文件任务，避免机械增加进程。 |
| 012 · 本地引擎管理 | D05：CLI 子进程、管道和握手 | 本地运行包解压、选端口、实例绑定、受管子进程 [A·host:453](../../src/main/engine/host.ts#L453) [A·host:530](../../src/main/engine/host.ts#L530) | 接通 | 保留 | 打包、开发、导入运行包分别校验版本和进程归属。 |
| 013 · 控制请求与降级 | K01：初始化、双向请求和通知 | 嵌入式 RPC 只处理合格请求，写出后断连不盲目重试 [A·engine/client:72](../../src/main/engine/client.ts#L72) [E·handlers:54](../../../ai-agent-engine/src/api/rpc/handlers.ts#L54) | 验证 | 保留 | 读、写、写入后失联三条永久回归，拒绝重复副作用。 |
| 014 · 远程实例与连接 | D06、K01：stdio、WS、SSH、WSL 等条件路径 | 远端实例证明、账号与 workspace；重连间隔基数 1 秒上界 30 秒 [A·remote-probe:88](../../src/main/engine/remote-probe.ts#L88) [A·host:74](../../src/main/engine/host.ts#L74) | 条件 | P1 | 明确“远端 Aether 服务”不等于 SSH 隧道、托管云任务或远控手机。 |
| 015 · 能力协商 | D05、D22、K01：握手、实验 API、功能政策 | 引擎元信息、工具探测、子代理和定时任务各自协商 [A·remote-probe:50](../../src/main/engine/remote-probe.ts#L50) [A·engine/client:211](../../src/renderer/src/core/engine/client.ts#L211) | 分层 | P1 | 合并只读能力视图：声明、当前有效、被禁用原因、协议版本、降级路径。 |
| 016 · 传输拥塞 | D05、D08：读取循环让出、分类型合并 | Utility 批处理和可选 ACK；插件显式请求，普通聊天不宜类推 [A·engine-stream-bridge:199](../../src/main/utility/engine-stream-bridge.ts#L199) [A·plugins:163](../../src/renderer/src/core/engine/plugins.ts#L163) | 条件 | P1 | 用慢消费者验证内存上界；选择合并、暂停或重快照，而不是给所有流强制 ACK。 |
| 017 · 远端工作区与附件 | K02：线程工作目录与权限参数 | 绑定代际、远端附件上传和授权读取 [A·remote-workspace:1](../../src/main/engine/remote-workspace.ts#L1) [A·upload-remote-attachment:1](../../src/main/engine/upload-remote-attachment.ts#L1) | 接通 | P0 | 换账号、换服务器、换目录后旧附件不得误投；失败时保留草稿。 |
| 018 · 远端控制设备 | K13：配对、读取状态、撤销，D22 有门控 | 连接远程引擎已有；未证对应的设备配对与移动端接管产品 [A·connection:1](../../src/main/engine/connection.ts#L1) | 未证 | P2 | 先确认跨端需求；若做，设备撤销与任务授权独立于账号登录。 |

### III. 会话、输入、事件与数据恢复

| 编号 · 维度 | Codex 的参照 | Aether 的落点与限制 | 当前证据 | 排序 | 对用户最有用的改进 / 验收 |
|---|---|---|---|---|---|
| 019 · 草稿与发送确认 | D20 将自己消息可见、输入器就绪分开 | 排队确认前后比对草稿修订和视图 [A·sessions/runtime:1115](../../src/renderer/src/features/sessions/runtime.ts#L1115) | 接通 | P1 | 回执迟到时保留后来输入；突出“送达”与“已执行”的区别。 |
| 020 · 引用与附件 | D21：图片输入能力和来源分流 | 输入引用、资源、附件身份与媒体限制 [A·MentionInput:1](../../src/renderer/src/features/conversation/shared/MentionInput.tsx#L1) [A·chat-send-request:40](../../src/renderer/src/core/engine/chat-send-request.ts#L40) | 条件 | P1 | 粘贴、仅附件、多语言文件名、远端失效、模型不支持需单独验收。 |
| 021 · 历史目录与搜索 | D18：目录、搜索是不同 worker | 本地会话元信息；检索有 FTS、混合和扫描路径 [A·session-meta:1](../../src/renderer/src/features/history/session-meta.ts#L1) [E·hybrid-search:40](../../../ai-agent-engine/src/storage/conversation/hybrid-search.ts#L40) | 接通 | P1 | 索引过期仍能回退并给出状态；搜索定位在压缩、分支后仍能打开。 |
| 022 · 会话分叉 | D07、K02：thread/fork | 从回复创建新会话，处理附件与媒体 [A·sessions/runtime:2007](../../src/renderer/src/features/sessions/runtime.ts#L2007) [E·conversation-fork:236](../../../ai-agent-engine/src/api/http/routes/conversation-fork.ts#L236) | 验证 | 保留 | 28 条引擎分支测试通过；另补 UI 对共享工作目录的提示。 |
| 023 · 同轮追加 | K03：turn/steer | 当前运行插话、回执及队列 [A·steer-queue:86](../../src/renderer/src/core/engine/steer-queue.ts#L86) [E·steer-queue:141](../../../ai-agent-engine/src/core/agent-loop/steer-queue.ts#L141) | 验证 | P1 | 显示被哪次运行消费；结束边界不得静默掉落或变成陌生新任务。 |
| 024 · 下一轮排队 | D07 不能证明有相同的接纳协议 | 草稿、改序、删除、未知回执、恢复 [A·NextTurnQueue:191](../../src/renderer/src/features/conversation/NextTurnQueue.tsx#L191) [A·next-turn-dispatcher:349](../../src/main/next-turn-dispatcher.ts#L349) | 接通 | 保留 | 展示接纳未知、再次核对、用户明确放弃的区别；不要自动重发。 |
| 025 · 队列持久化 | D17 的 SQLite 不能推断所有消息入队行为 | 默认 next-turn-queue-v1 日志，另有 SQLite worker 显式选择 [A·session-next-turn-ipc:16](../../src/main/session-next-turn-ipc.ts#L16) | 条件 | P1 | 同一队列禁止两个权威写端；重启后只读核对最后一次接纳。 |
| 026 · 轮次与尝试 | K02–03：Thread/Turn/Item 统一通用身份 | 根运行、逻辑回合、尝试、工具和消息分离 [E·root-runs/index:108](../../../ai-agent-engine/src/storage/root-runs/index.ts#L108) [A·root-run-state:1](../../src/renderer/src/core/engine/root-run-state.ts#L1) | 接通 | P0 | 建立一张身份映射和终态表；切模型续跑不新增重复用户消息。 |
| 027 · 历史还原与缓存 | D09：epoch、revision、reset 分段提交 | 会话视图缓存、预览快照、后台补齐 [A·session-view-cache:1](../../src/renderer/src/core/engine/session-view-cache.ts#L1) [A·useChat:1796](../../src/renderer/src/core/engine/useChat.ts#L1796) | 验证 | P1 | 首次回显不能把缓存当最新状态；标明正在核对、已同步和只读历史。 |
| 028 · 快照与事件缺口 | D09、K02：版本重置与尽力重放 | 每流默认重放上限 2,048 条和 8 MiB，订阅队列另设上限；越界要求快照 [E·stream-bus:108](../../../ai-agent-engine/src/core/stream-pipeline/stream-bus.ts#L108) | 风险 | P0 | 测过期游标、断线、重复事件和落后读者；不得用增量覆盖错误快照。 |
| 029 · 用户取消与连接丢失 | D19、K03：重连、回合中止分开 | durable 断开保留；取消根和子任务接口分开 [E·chat:1236](../../../ai-agent-engine/src/api/http/routes/chat.ts#L1236) [E·chat:639](../../../ai-agent-engine/src/api/http/routes/chat.ts#L639) | 接通 | P0 | 取消后校验命令树、挂起工具和子代理是否全部结算，不仅 UI 停动。 |
| 030 · 长对话渲染 | D08–09：文本与命令合并，分块重置 | 轮次窗口参数阈值 16、尾部 6、挂载上限参数 24，另有内容预算 [A·ConversationTurnWindow:6](../../src/renderer/src/features/conversation/ConversationTurnWindow.tsx#L6) | 接通 | P1 | 验证高行数代码、图片加载改高度、搜索跳转、向上补页不抖；参数不是实测帧率。 |
| 031 · 审批后继续 | K08：按服务端请求返回结果 | 按根运行和请求回答，批次未齐可只回执 [A·useChat:2326](../../src/renderer/src/core/engine/useChat.ts#L2326) [E·chat:1900](../../../ai-agent-engine/src/api/http/routes/chat.ts#L1900) | 风险 | P0 | 旧档位等待态恢复、重复点击、乱序回包、缺少旧工具均要有明确结局。 |

### IV. 项目、编辑、代码理解与版本控制

| 编号 · 维度 | Codex 的参照 | Aether 的落点与限制 | 当前证据 | 排序 | 对用户最有用的改进 / 验收 |
|---|---|---|---|---|---|
| 032 · 工作区绑定 | K02：cwd、项目和权限概念分开 | 绑定、租约、重新绑定协调 [E·binding-lease:1](../../../ai-agent-engine/src/workspace/binding-lease.ts#L1) [E·workspace-rebind-coordinator:1](../../../ai-agent-engine/src/api/http/routes/workspace-rebind-coordinator.ts#L1) | 风险 | P0 | 异步协作用例未全部拿到预期上下文；运行中改路径要拒绝或精确交接。 |
| 033 · 文件树与资源标签 | D13：工作区文件编辑、选择范围 | 文件浏览、资源标签和未保存保护 [A·ResourceTabs:1](../../src/renderer/src/features/workspace/ResourceTabs.tsx#L1) [A·unsaved-preview-guard:1](../../src/renderer/src/features/workspace/unsaved-preview-guard.ts#L1) | 接通 | 保留 | 跨标签切换、重命名、外部变更、关闭前提示一起验收。 |
| 034 · 代码编辑与保存 | D13：CodeMirror、编码和版本冲突处理 | Monaco；活动、当前版本、非二进制、非外部等条件，文本长度须 ≤ 512×1024 个 JS 字符单位 [A·ArtifactPanel:536](../../src/renderer/src/features/artifacts/ArtifactPanel.tsx#L536) [A·CodePreview:431](../../src/renderer/src/features/workspace/CodePreview.tsx#L431) | 条件 | P1 | 超限和只读说明原因；测 BOM、换行、并发修改、大文件和远端保存。不是完整 VS Code。 |
| 035 · 语言智能 | D13 不证明完整语言服务矩阵 | TS 客户端、诊断、代码动作；引擎有 TypeScript/ESLint [A·ts-client:1](../../src/renderer/src/core/lsp/ts-client.ts#L1) [E·language-service:1](../../../ai-agent-engine/src/lsp/language-service.ts#L1) | 条件 | P2 | 按语言列出跳转、诊断、重命名和修复真实支持，不按文件高亮计数。 |
| 036 · 代码图与影响面 | K 的文件与搜索工具不能等同预建调用图 | 项目索引设置、codegraph 只读查询 [A·CodeGraphSettingsView:1](../../src/renderer/src/features/settings/CodeGraphSettingsView.tsx#L1) [E·registry-factory:496](../../../ai-agent-engine/src/tools/registry-factory.ts#L496) | 条件 | 保留 | 索引缺失、分支切换、文件修改时说明新鲜度和回落到普通搜索。 |
| 037 · 全局搜索与替换 | D18 主要是线程检索，不与源码搜索混比 | 本地搜索 worker、远端通道、虚拟结果 [A·search-controller:1](../../src/renderer/src/features/search/search-controller.ts#L1) [E·search/service:1](../../../ai-agent-engine/src/workspace/search/service.ts#L1) | 接通 | P1 | 同一查询取消和重发不得串结果；替换前重查文件版本。 |
| 038 · 本地终端与远端 PTY | D14、K11：终端可挂接，进程输入和 resize 分离 | xterm、node-pty 和远端终端服务 [A·TerminalView:1](../../src/renderer/src/features/terminal/TerminalView.tsx#L1) [A·pty-service:1](../../src/main/terminal/pty-service.ts#L1) [E·terminal:37](../../../ai-agent-engine/src/api/http/routes/terminal.ts#L37) | 接通 | P1 | 窗口重载、远端重连、滚动缓冲、中文输入、停止进程树逐个测。 |
| 039 · 命令与服务 | K11：命令、进程、输出事件 | 命令 Job、输出文件、后台服务托盘 [E·command-jobs/manager:642](../../../ai-agent-engine/src/core/command-jobs/manager.ts#L642) [A·ServiceTray:24](../../src/renderer/src/features/services/ServiceTray.tsx#L24) | 接通 | 保留 | 明确前台终端、Agent 命令和长期服务的归属及谁能停止。 |
| 040 · Git 日常操作 | D10：快照驱动审阅与 Git worker | 暂存、还原、分支、远端、冲突处理 [A·GitChangesPanel:813](../../src/renderer/src/features/git/GitChangesPanel.tsx#L813) [E·git:176](../../../ai-agent-engine/src/api/http/routes/git.ts#L176) | 接通 | 保留 | 大仓库比较 staged 与 unstaged；用户改过的文件不得静默覆盖。 |
| 041 · 本地工作树 | D11、K10：创建、环境 setup、元数据、线程归属 | 分支栏有新增、打开、移除、清理；远程客户端显式不支持该组操作 [A·GitBranchBar:121](../../src/renderer/src/features/git/GitBranchBar.tsx#L121) [A·git-client:816](../../src/renderer/src/core/git/git-client.ts#L816) | 条件 | P1 | 任务启动就能选择独立副本；异常退出后能找回，远端明确原因。 |
| 042 · 任务与工作树绑定 | K10 的 bind_thread、owner；D11 有恢复和清理条件 | 本地菜单创建并切换，未找到同等任务托管生命周期 [A·GitBranchBar:456](../../src/renderer/src/features/git/GitBranchBar.tsx#L456) [A·git-worktree:1](../../src/main/git/git-worktree.ts#L1) | 分层 | P1 | 建立任务、仓库、基线、工作树和恢复引用关系；默认不删除脏树或共享树。 |
| 043 · 变更保留与撤回 | D10：执行授权和结果审阅两条链 | 变更按状态、文件目标和后续修改判冲突 [E·changes/index:546](../../../ai-agent-engine/src/storage/changes/index.ts#L546) [A·ChangeReviewActions:1](../../src/renderer/src/features/artifacts/ChangeReviewActions.tsx#L1) | 接通 | 保留 | 把部分成功、已保留、冲突分别呈现；不能宣传成整个系统可逆。 |
| 044 · 结构化代码审查 | K10：review/start 有未提交、基准分支、提交和自定义范围 | Git diff、活动变化和 Agent 可用，未证等价审查请求与发现生命周期 [A·GitDiff:69](../../src/renderer/src/features/git/GitDiff.tsx#L69) | 分层 | P1 | 给每条发现绑定路径、行、基线、严重度、重测状态；改动后旧结论标过期。 |
| 045 · PR、CI 与交接 | W3：外部开发工作流；本机能力受连接器影响 | 内建 Git 与远端操作不等于 PR 讨论、检查日志或提交审查 [A·GitChangesPanel:946](../../src/renderer/src/features/git/GitChangesPanel.tsx#L946) | 未证 | P2 | 先支持只读关联、失败检查和明确账号，发布评论另行确认。 |

### V. 模型、推理、成本与上下文

| 编号 · 维度 | Codex 的参照 | Aether 的落点与限制 | 当前证据 | 排序 | 对用户最有用的改进 / 验收 |
|---|---|---|---|---|---|
| 046 · 模型接入广度 | K05：Responses 为核心，仍有多种提供方配置 | OpenAI 两条适配路径、Anthropic、Google、Ollama、DeepSeek、Qwen 等 [E·llm-adapter/factory:67](../../../ai-agent-engine/src/core/llm-adapter/factory.ts#L67) [A·ModelsSettingsView:241](../../src/renderer/src/features/models/ModelsSettingsView.tsx#L241) | 取舍 | 保留 | 不同协议是差异化；每个供应商要独立做工具、流、图像、错误兼容表。 |
| 047 · 模型网关与凭据 | K05、K13：模型列表、提供方、网关与账号 | 网关导入和服务端解析 [A·ModelGatewayImportDialog:1](../../src/renderer/src/features/models/ModelGatewayImportDialog.tsx#L1) [E·chat:1451](../../../ai-agent-engine/src/api/http/routes/chat.ts#L1451) | 条件 | P1 | 展示实际提供方、选用模型与能力来源，切换地址不复用其他域凭据。 |
| 048 · 推理模式与能力声明 | D22、K05：按模型与版本门控 | 思考模式、推理强度、上下文窗口和能力覆盖 [E·chat:2269](../../../ai-agent-engine/src/api/http/routes/chat.ts#L2269) [E·overrides:1](../../../ai-agent-engine/src/core/model-capabilities/overrides.ts#L1) | 条件 | P1 | 区分目录声明、人工覆盖和实际探测；不支持时降级需说明。 |
| 049 · 退避、重试与备用模型 | K04–05：回合内重试和传输回落 | 408、429、5xx 等分类，解析 Retry-After；另有输出后限制回落的适配器 [E·retry:22](../../../ai-agent-engine/src/core/llm-adapter/retry.ts#L22) [E·retry:373](../../../ai-agent-engine/src/core/llm-adapter/retry.ts#L373) | 条件 | P1 | 分别注入首字前断线、已出文本、已调用工具三类中断，不能重复写或重复显示。 |
| 050 · 上下文来源 | K06：项目指令与当前回合上下文 | AE.md 及 AGENTS.md 等回退、分层配置 [E·project-context:4](../../../ai-agent-engine/src/core/project-context.ts#L4) [E·runtime-profile:29](../../../ai-agent-engine/src/core/runtime-profile.ts#L29) | 接通 | 保留 | 让用户看见本轮加载了哪些说明、作用范围、被裁剪原因，不泄露隐私内容。 |
| 051 · 预算与拆分 | K03、K06：token 用量和上下文窗口独立 | 系统、工具、技能和检索分项传入策略 [E·chat:2268](../../../ai-agent-engine/src/api/http/routes/chat.ts#L2268) [E·context-budget:1](../../../ai-agent-engine/src/core/context-budget.ts#L1) | 接通 | P1 | 分别标明估算与上游实报；预算紧张时指出哪个来源占用最多。 |
| 052 · 预压缩与前台压缩 | K06：本地、远端和后台候选实现 | 预压缩配置默认开启、比例默认 0.80，实际调度有身份和租约条件 [E·compaction-metrics:5](../../../ai-agent-engine/src/core/agent-loop/compaction-metrics.ts#L5) [E·compaction-scheduler:53](../../../ai-agent-engine/src/core/agent-loop/compaction-scheduler.ts#L53) | 条件 | P1 | 测过期候选不覆盖新历史，失败后能前台恢复；不得宣传固定 80% 必触发。 |
| 053 · 工具输出瘦身 | K06：保留工具输出与压缩替换 | 模型侧读文件结果缩减、重复能力失败保护 [E·codex-guards:44](../../../ai-agent-engine/src/core/agent-loop/codex-guards.ts#L44) [E·tool-output-limit:16](../../../ai-agent-engine/src/core/agent-loop/tool-output-limit.ts#L16) | 条件 | P1 | 保留原始可追溯证据；比较压缩前后补读次数、错引和真实输入成本。 |
| 054 · 长期记忆 | K06：读引用、提取和整合阶段；部分协议实验性 | 租户、全局/会话范围及关闭提示 [E·memory-manager:11](../../../ai-agent-engine/src/storage/memory/memory-manager.ts#L11) [E·memory-request-context:10](../../../ai-agent-engine/src/core/memory-request-context.ts#L10) | 条件 | 保留 | 给出来源、纠正、删除与关闭后不召回测试；记忆不等于新增授权。 |
| 055 · 知识库与资料引用 | W3 的连接器与本地知识库不是同一层 | 知识范围、读取工具、项目素材库 [E·knowledge-context:4](../../../ai-agent-engine/src/core/knowledge-context.ts#L4) [E·registry-factory:192](../../../ai-agent-engine/src/tools/registry-factory.ts#L192) [A·MaterialLibrary:1](../../src/renderer/src/features/materials/MaterialLibrary.tsx#L1) | 接通 | 保留 | 测文档更新撤权后的召回，给出文件版本和引用位置；不默认存在完整语义检索。 |
| 056 · 费用与额度 | K13：账号用量和限额协议，不能据此算用户账单 | 轮次用量及子用量刷新 [A·turn-usage:1](../../src/renderer/src/features/conversation/shared/turn-usage.ts#L1) [A·published-usage-refresh:1](../../src/renderer/src/core/engine/published-usage-refresh.ts#L1) | 分层 | P1 | 主模型、子代理、压缩、重试、媒体分账；无价格或上游用量时显示未知而非零。 |

### VI. Agent 循环、规划与并行协作

| 编号 · 维度 | Codex 的参照 | Aether 的落点与限制 | 当前证据 | 排序 | 对用户最有用的改进 / 验收 |
|---|---|---|---|---|---|
| 057 · 一次指令的执行循环 | K04：run_turn → 采样 → 工具 → 再采样 | chat 准备后驱动 ReAct 异步生成器 [E·chat:2255](../../../ai-agent-engine/src/api/http/routes/chat.ts#L2255) [E·react:1064](../../../ai-agent-engine/src/core/agent-loop/react.ts#L1064) | 接通 | 保留 | 先统一事件转换层，不为对齐官方改写成 Rust。 |
| 058 · 计划、步骤、待办 | K03：计划事件、线程目标另有协议 | 计划控制与历史展示 [E·task-plan/control:1](../../../ai-agent-engine/src/core/task-plan/control.ts#L1) [A·task-plan:76](../../src/renderer/src/core/engine/task-plan.ts#L76) | 接通 | P1 | 把步骤、工具、子任务和验证结果连起来，失败的步骤不能只靠文本勾选完成。 |
| 059 · 跨轮目标与预算 | K03：thread/goal 设、读、清除 | 有轮次提醒和任务计划；未证同口径目标预算、暂停、恢复入口 [E·loop-guard:15](../../../ai-agent-engine/src/core/agent-loop/loop-guard.ts#L15) | 分层 | P1 | 长期任务显式设置成功条件、花费与超限动作，审批等待不冒充执行中。 |
| 060 · 重复调用和失控 | K04 的尝试与转向机制不证明统一计费上限 | 默认治理 advisory；循环两个默认上限常量为 Infinity，仍有其他治理和外部限制 [E·execution-governor:6](../../../ai-agent-engine/src/core/agent-loop/execution-governor.ts#L6) [E·loop-guard:15](../../../ai-agent-engine/src/core/agent-loop/loop-guard.ts#L15) | 条件 | P0 | 无人值守需明确总预算与终止条件。不要采用 react.ts 中的旧“120”注释代替实际常量。 |
| 061 · 工具目录与动态加载 | K07、K12：工具路由和扩展 | 运行态按身份、范围和选项注册，可加载候选工具 [E·registry-factory:490](../../../ai-agent-engine/src/tools/registry-factory.ts#L490) [E·registry:17](../../../ai-agent-engine/src/core/tool-registry/registry.ts#L17) | 接通 | 保留 | 列出本轮可执行、可发现、被禁用三类工具，解释为什么缺失。 |
| 062 · 串行与并行 | K07：按工具并发能力选择共享或独占调度 | 串行边界、已接纳组并行和批次结算 [E·tool-batch:400](../../../ai-agent-engine/src/core/agent-loop/tool-batch.ts#L400) | 验证 | P1 | 混合读、写、交付和取消；同一资源冲突用目标身份而非仅靠工具名判断。 |
| 063 · 副作用与重复执行 | K07–08：执行、授权、沙箱重试分开 | 效果记录、治理和预检 [E·effect-ledger:44](../../../ai-agent-engine/src/core/agent-loop/effect-ledger.ts#L44) [E·registry:95](../../../ai-agent-engine/src/core/tool-registry/registry.ts#L95) | 验证 | P0 | 这不保证外部系统恰好一次；断在写后回执前要能查证或要求人工确认。 |
| 064 · 自定义 Agent | K09：角色、派生、身份、额度 | Agent 配置、技能、知识和工具绑定 [A·AgentManager:1](../../src/renderer/src/features/agents/AgentManager.tsx#L1) [E·configuration:1](../../../ai-agent-engine/src/storage/agent/configuration.ts#L1) | 接通 | 保留 | 显示继承和覆盖后的有效权限与模型，不把 Agent 模板当隔离容器。 |
| 065 · 选人后如何分工 | K09：spawn、消息与后续任务 | 同角色多选校验任务重复与选择身份 [E·collaborators:194](../../../ai-agent-engine/src/core/subagent/collaborators.ts#L194) | 风险 | P0 | 先声明每位协作者的范围与成果；重复计划、提前结束和无效成员不得静默启动。 |
| 066 · 子代理并发与资源 | K09：生成、预算、权限和驻留 | 内部调度缺省并发 5，可配置；不代表供应商能同时处理 5 个请求 [E·concurrency:6](../../../ai-agent-engine/src/core/subagent/concurrency.ts#L6) [A·AgentExecutionSettings:15](../../src/renderer/src/features/models/AgentExecutionSettings.tsx#L15) | 条件 | P1 | 联合限制模型配额、内存和写冲突；显示排队、运行、待验收而不是全部显示运行。 |
| 067 · 子结果验收 | K09 有消息和完成控制，不假定与 A 规则相同 | 引擎 beforeFinal 查未验收结果；阻塞提交探针中父文本已入事件列表 [E·child-result-review:196](../../../ai-agent-engine/src/core/agent-loop/child-result-review.ts#L196) | 风险 | P0 | 区分进度与终交付；结果未确认时不能给依赖方显示“已验收”。 |
| 068 · 子任务详情与恢复 | D09、K02：版本记录与重接 | v2 摘要、分页可用；增强子快照声明缺口见 §5.3 [E·subagent:56](../../../ai-agent-engine/src/api/http/routes/subagent.ts#L56) [A·engine/client:220](../../src/renderer/src/core/engine/client.ts#L220) | 分层 | P0 | 默认路径、候选路径和旧客户端三组一起跑；不直接开启三个开关。 |
| 069 · 子任务中断与跟进 | K09：中断、消息、恢复分模块 | 子任务停止、对话和追加组件 [E·chat:639](../../../ai-agent-engine/src/api/http/routes/chat.ts#L639) [A·SubagentTranscript:1](../../src/renderer/src/features/collaboration/SubagentTranscript.tsx#L1) | 条件 | P1 | 只停被选任务，不误停其余成员；重启后区分历史实例与仍可控制实例。 |
| 070 · 通用 DAG 工作流 | K09 的代理关系不等于通用流程编辑器 | E 有拓扑分层、执行、SSE、停止接口；A 主导航未查到通用入口 [E·flow-executor:36](../../../ai-agent-engine/src/api/http/routes/flows/flow-executor.ts#L36) [E·flow-routes:29](../../../ai-agent-engine/src/api/http/routes/flows/flow-routes.ts#L29) | 分层 | P2 | 先验证单一场景的重试、幂等与产物传递。不要把现有媒体画布当已接通通用 DAG。 |

### VII. 自动化、扩展与生态

| 编号 · 维度 | Codex 的参照 | Aether 的落点与限制 | 当前证据 | 排序 | 对用户最有用的改进 / 验收 |
|---|---|---|---|---|---|
| 071 · 定时任务与当前会话 | D12：同线程心跳和另建线程的定时任务 | 计划编辑、目标会话、运行列表、收件箱 [A·AutomationEditor:60](../../src/renderer/src/features/automations/AutomationEditor.tsx#L60) [A·AutomationInbox:1](../../src/renderer/src/features/automations/AutomationInbox.tsx#L1) [E·runs:9](../../../ai-agent-engine/src/storage/cron/runs.ts#L9) | 接通 | 保留 | 说明任务由哪台引擎触发；测试原会话忙碌、错过计划、时区改变与通知去重。 |
| 072 · 常驻与托管 | W1、W3 涵盖本地及云端相关场景；D12 不证明本机关闭后仍执行 | 完整服务可运行调度器，关闭开关及 CLI 精简模式不应假设常驻 [E·server:187](../../../ai-agent-engine/src/api/http/server.ts#L187) | 条件 | P1 | 本机离线显示下一次补跑规则；远端部署明确凭据期限与失败通知。 |
| 073 · 自动化的代码隔离 | D11–12：官方工作树与调度均有独立路径 | 有工作树，有 cron；未证自动建立、交还并安全清理每次运行副本 [E·cron-dispatch:1](../../../ai-agent-engine/src/scheduler/cron-dispatch.ts#L1) | 分层 | P1 | 定时写代码前记录基线，生成审阅结果，不直接覆盖用户工作副本。 |
| 074 · Skill 发现与导入 | D16、K12：技能发现、额外根与开关 | 扫描、导入、项目技能、内置 Office 技能 [E·skills-registry:1](../../../ai-agent-engine/src/skills/skills-registry.ts#L1) [E·import-pipeline:1](../../../ai-agent-engine/src/skills/import-pipeline.ts#L1) [A·SkillsSettingsView:1](../../src/renderer/src/features/settings/SkillsSettingsView.tsx#L1) | 接通 | 保留 | 同名来源、版本、脚本权限和缺失依赖可见；说明生效范围。 |
| 075 · MCP 会话 | K12：OAuth、资源、工具、事件通道 | stdio、Streamable HTTP、传统 SSE 与会话池 [E·mcp/client:140](../../../ai-agent-engine/src/tools/mcp/client.ts#L140) [E·session-pool:1](../../../ai-agent-engine/src/tools/mcp/session-pool.ts#L1) | 条件 | P1 | 不同服务器逐项验证重连、超时、权限和身份隔离，不把连接测试算完整协议兼容。 |
| 076 · MCP 反向交互 | K08：elicitation；D16、K12 有 MCP App guest | 补充信息代理、权限展示；自有插件页面另有模型 [E·elicitation-broker:1](../../../ai-agent-engine/src/tools/mcp/elicitation-broker.ts#L1) [A·mcp-permission-presentation:1](../../src/renderer/src/features/interactions/mcp-permission-presentation.ts#L1) | 分层 | P1 | 通用第三方 MCP App UI 需单测协商、资源、来源与历史复现；不能从 WebView 推定兼容。 |
| 077 · 插件开发与本地导入 | D16、K12：插件发现、安装、市场 | 管理器、开发模式、导入工具、宿主界面贡献 [A·PluginDevelopmentMode:1](../../src/renderer/src/features/plugins/PluginDevelopmentMode.tsx#L1) [A·registry:1](../../src/renderer/src/features/extensions/registry.ts#L1) [E·dev-session:1](../../../ai-agent-engine/src/plugins/dev-session.ts#L1) | 接通 | 保留 | 优先保证插件开发→试运行→授权→安装→升级可复验，不以清单数量做对标。 |
| 078 · 插件权限及后台任务 | D16：独立 guest 和连接初始化 | 主进程按当前修订核权；后台运行再校验 [A·plugin-host:21](../../src/main/plugin-host.ts#L21) [E·background-runtime:65](../../../ai-agent-engine/src/plugins/background-runtime.ts#L65) | 条件 | P0 | 验证运行中撤权、过期修订、断线、卸载清理。应用层许可不等于任意插件代码已受 OS 隔离。 |
| 079 · 市场与组织分发 | K12：marketplace 与 plugin/share 方法 | 项目发布、导入预览、权限和模板接口 [E·plugins:1](../../../ai-agent-engine/src/api/http/routes/plugins.ts#L1) | 分层 | P2 | 明确来源、信任、升级差异、管理员回收；未实测双方市场规模或连接器质量。 |
| 080 · 事件钩子与代码执行模式 | K12 有 hooks/list，Core 有 Code Mode 相关实现 | 有技能脚本、插件项目运行器和工具加载，未证相同的会话级单元环境 [E·project-runner:1](../../../ai-agent-engine/src/plugins/project-runner.ts#L1) [E·model-tool-loading:1](../../../ai-agent-engine/src/tools/model-tool-loading.ts#L1) | 未证 | P2 | 按实际重复任务评估，不为了名称对齐增加新宿主。 |

### VIII. 浏览器、桌面操作、办公与多媒体

| 编号 · 维度 | Codex 的参照 | Aether 的落点与限制 | 当前证据 | 排序 | 对用户最有用的改进 / 验收 |
|---|---|---|---|---|---|
| 081 · 内置浏览器 | D15：会话、页面 preload、选择与反馈桥 | WebContentsView、网络采集、按会话归属的工具 [A·browser/service:173](../../src/main/browser/service.ts#L173) [E·registry-factory:501](../../../ai-agent-engine/src/tools/registry-factory.ts#L501) | 接通 | 保留 | 验收网页、登录页、弹窗、下载和关闭标签时不串会话；权限变化后撤销旧归属。 |
| 082 · 外部浏览器与档案 | D16：浏览器相关资源不代表已授权 | 外部 Chrome/Edge 检测与独立资料目录逻辑 [A·external-chrome:89](../../src/main/browser/external-chrome.ts#L89) [A·external-chrome:131](../../src/main/browser/external-chrome.ts#L131) | 条件 | P1 | 清楚区分内置、受管外部和用户已有浏览器；不默认共享登录态。 |
| 083 · 前端调试闭环 | D15：页面选择、截图、评论与设计操作路径 | 网络、控制台、视口与工具观察 [A·NetworkInspector:1](../../src/renderer/src/features/browser/NetworkInspector.tsx#L1) [E·browser-tools:1](../../../ai-agent-engine/src/tools/browser/browser-tools.ts#L1) | 接通 | P1 | 把元素、截图、失败请求、文件修改及复验证据绑定到同一任务，默认遮蔽敏感头和输入。 |
| 084 · 原生桌面控制 | D16、W3：插件和产品支持受系统、授权限制 | Windows、显式启用、排除受管子租户；safe 下禁止桌面操作 [E·guardrails:249](../../../ai-agent-engine/src/tools/desktop/guardrails.ts#L249) [E·registry-factory:207](../../../ai-agent-engine/src/tools/registry-factory.ts#L207) [E·desktop-tools:121](../../../ai-agent-engine/src/tools/desktop/desktop-tools.ts#L121) | 条件 | P0 | 保持默认关闭。先为用户展示目标窗口与授权范围，提供随时停止和明确操作记录。 |
| 085 · 文件交付 | D08 的 fileChange 和最终成果不是同一对象 | 交付工具与结果面板 [E·registry-factory:506](../../../ai-agent-engine/src/tools/registry-factory.ts#L506) [A·FinalDeliverables:181](../../src/renderer/src/features/artifacts/FinalDeliverables.tsx#L181) | 接通 | 保留 | 把“已生成、可访问、已验证、已过期”分开；产物显示来源、版本和验证记录。 |
| 086 · 文档与 PDF | W3 有文档工作流，D 不能证明官方内部格式引擎 | DOCX 创建、编辑、检查；PDF 创建和检查；客户端独立预览 [E·office/index:10](../../../ai-agent-engine/src/tools/office/index.ts#L10) [A·PdfDocumentPreview:1](../../src/renderer/src/features/documents/PdfDocumentPreview.tsx#L1) | 接通 | 保留 | 用实际办公软件重开，检页数、字体、图、换行；预览不等于所见即所得编辑。 |
| 087 · 表格与公式 | D22 仅证条件门控，不推断实际表格结果 | XLSX 创建、修改、计算及图表；预览 worker [E·office/index:16](../../../ai-agent-engine/src/tools/office/index.ts#L16) [A·spreadsheet-preview.worker:1](../../src/renderer/src/features/documents/spreadsheet-preview.worker.ts#L1) | 条件 | P1 | 测金额、日期、公式缓存、图表源、跨表引用和重新计算；不支持的函数需标注。 |
| 088 · 演示文稿 | W3 产品场景，不据此断言字体保真度 | PPTX 生成、编辑、设计检查与演示备注 [E·pptx:1](../../../ai-agent-engine/src/tools/office/pptx.ts#L1) [A·pptx-notes:1](../../src/renderer/src/features/documents/pptx-notes.ts#L1) | 条件 | P1 | 导出后渲染逐页检遮挡、溢出、缺图、中文字体，再交付。 |
| 089 · 图片输入与生成 | D21：图片能力、输入来源、保存结果条目 | 图像上下文、引用、编辑与图像批次进度 [E·image-budget:1](../../../ai-agent-engine/src/core/agent-loop/image-budget.ts#L1) [A·ImageBatchProgress:1](../../src/renderer/src/features/artifacts/ImageBatchProgress.tsx#L1) [E·chat:2205](../../../ai-agent-engine/src/api/http/routes/chat.ts#L2205) | 条件 | 保留 | 测源图身份、批次遗漏、重复计费、取消后的迟到结果和文件是否仍可读。 |
| 090 · 视频、语音合成与音乐 | D21 未证明同等媒体任务范围 | 直出和代理委托分流；时间线任务和资产 [E·direct-turn:18](../../../ai-agent-engine/src/core/media-generation/direct-turn.ts#L18) [A·MediaTurnParameters:13](../../src/renderer/src/features/composer/MediaTurnParameters.tsx#L13) [E·media:127](../../../ai-agent-engine/src/api/http/routes/media.ts#L127) | 条件 | 保留 | 按配置验证提交、查询、核对、重试、取消、下载；服务端接受不等于成片成功。 |
| 091 · 实时语音 | D21、K14：实时会话、音频追加、转写增量 | 有转录及 TTS 委托；未证完整双向实时会话与打断 [E·registry-factory:216](../../../ai-agent-engine/src/tools/registry-factory.ts#L216) | 分层 | P2 | 先区分语音文件、听写、实时对话三条需求；如做实时，测抢话、降噪和权限回收。 |
| 092 · 画布与媒体编排 | W3 的多成果工作面与本地节点图不直接等价 | 画布节点、空间索引、媒体图、FFmpeg 能力检查 [A·CanvasMediaWorkflow:434](../../src/renderer/src/features/canvas/CanvasMediaWorkflow.tsx#L434) [E·validator:1](../../../ai-agent-engine/src/core/media-graph/validator.ts#L1) [E·exporter:1](../../../ai-agent-engine/src/core/media-export/exporter.ts#L1) | 条件 | 保留 | 将一条脚本→分镜→生成→合成→交付做成可恢复的招牌任务，节点失败不重算整图。 |
| 093 · 笔记与素材管理 | D18 是任务目录，不足以证明相同素材库 | 独立笔记、素材标签、资料预览 [A·Notes:32](../../src/renderer/src/features/notes/Notes.tsx#L32) [A·MaterialTags:1](../../src/renderer/src/features/materials/MaterialTags.tsx#L1) [A·MaterialPreview:1](../../src/renderer/src/features/materials/MaterialPreview.tsx#L1) | 取舍 | 保留 | 把素材作为有身份的输入；区分“引用原文件、复制快照、修改文件”。 |

### IX. 安全边界、身份与企业治理

| 编号 · 维度 | Codex 的参照 | Aether 的落点与限制 | 当前证据 | 排序 | 对用户最有用的改进 / 验收 |
|---|---|---|---|---|---|
| 094 · 桌面与引擎信任 | D03、K01 分离 UI 与受控执行 | 主窗口来源校验，内嵌回环地址、实例凭证和受管标记 [A·ipc-security:57](../../src/main/ipc-security.ts#L57) [A·host:525](../../src/main/engine/host.ts#L525) | 接通 | 保留 | 验证普通页面、插件页面和可信工作台权限不同；不在渲染层放长期凭据。 |
| 095 · 身份与多租户 | K13：登录、账号、工作区、安全设置 | 账号、外部登录、家庭/子账号与管理 RBAC [A·AccountFamilySettings:1](../../src/renderer/src/features/account/AccountFamilySettings.tsx#L1) [E·account-scope:1](../../../ai-agent-engine/src/auth/account-scope.ts#L1) [E·rbac-access:1](../../../ai-agent-engine/src/api/http/admin/rbac-access.ts#L1) | 条件 | 保留 | 区分本地实例、用户身份、租户和管理员；切换账号后缓存和未发草稿不串用。 |
| 096 · 凭据存储 | K13 账号路径和 keyring 不能证明全部数据加密 | 系统加密不可用时关键引擎密钥读取失败，旧明文文件有迁移分支 [A·secret-store:132](../../src/main/engine/secret-store.ts#L132) | 接通 | P0 | 做系统密钥不可用和迁移中断演练；不能由密钥加密推导历史、日志和附件全盘加密。 |
| 097 · 配置与项目信任 | K02、K13：项目信任、受管要求、权限配置 | 配置来源、项目模式、托管层与启动保护 [E·runtime-profile:25](../../../ai-agent-engine/src/core/runtime-profile.ts#L25) [E·src/main:101](../../../ai-agent-engine/src/main.ts#L101) | 条件 | P0 | 区分项目提示、运行设置和管理员强制项；显示最终生效来源和被拒绝原因。 |
| 098 · 自动审批与人工介入 | D10、K08：反向审批请求和实验守护评审 | Guardian 默认关闭、低风险阈值、默认 8 秒，失败走 escalate [E·guardian-config:33](../../../ai-agent-engine/src/security/guardian-config.ts#L33) [E·guardian-reviewer:275](../../../ai-agent-engine/src/security/guardian-reviewer.ts#L275) [E·tool-batch:233](../../../ai-agent-engine/src/core/agent-loop/tool-batch.ts#L233) | 条件 | P0 | 无模型、超时、拒绝、撤销均不能自动放宽。保留判断理由和人工接手路径。 |
| 099 · 默认安全策略 | K08：权限配置、审批与沙箱分离 | 未设置时 standard，配置无效回 safe，受管子租户强制 safe [E·policy-engine:61](../../../ai-agent-engine/src/security/policy-engine.ts#L61) | 验证 | P0 | 不要把模式名称当系统能力。策略切换前展示本次实际约束差异。 |
| 100 · 系统级命令隔离 | K08、W4：各平台分别实现文件与进程隔离，Windows 具体后端需实测 | 能力表对 Windows 报受限令牌/低完整性/Job，其他平台该表报 none；workspaceWriteFsEnforced 为 false [E·tool-policy:38](../../../ai-agent-engine/src/security/tool-policy.ts#L38) | 条件 | P0 | 先明确“强隔离、应用规则、没有该能力”三种显示，非 Windows 不能照抄 Windows 文案。 |
| 101 · 允许降级的边界 | K07：编排器分开处理审批和沙箱重试 | 特定自动放行只读命令，safe 不准回落、standard 可回落；实际启动逻辑另判 [E·policy-engine:144](../../../ai-agent-engine/src/security/policy-engine.ts#L144) [E·command-jobs/manager:795](../../../ai-agent-engine/src/core/command-jobs/manager.ts#L795) | 风险 | P0 | 要求强隔离时未满足必须停止；可降级时明确告知实际后端。不是所有命令一定进沙箱。 |
| 102 · 网络和数据外发 | K08、W4：独立网络策略和代理模块；不是每次都启用 | 有网络策略与受控 HTTP，但 OS 能力表 networkIsolated 为 false [E·network-policy:1](../../../ai-agent-engine/src/security/network-policy.ts#L1) [E·guarded-http:1](../../../ai-agent-engine/src/security/guarded-http.ts#L1) [E·tool-policy:46](../../../ai-agent-engine/src/security/tool-policy.ts#L46) | 条件 | P0 | 分别说明模型、HTTP 工具、子进程、浏览器、插件的网络边界；无法保证时不承诺全局断网。 |
| 103 · 子任务和无人值守权限 | K09：子代理权限快照与独立运行控制 | 协作执行归属、子代理 workspace 和自动化接纳校验 [E·execution-owner:1](../../../ai-agent-engine/src/core/collaboration/execution-owner.ts#L1) [E·workspace-scope:1](../../../ai-agent-engine/src/tools/subagent/workspace-scope.ts#L1) [E·runs:91](../../../ai-agent-engine/src/storage/cron/runs.ts#L91) | 条件 | P0 | 在子代理、插件、cron 三条路径复用同一权限上限；挂起恢复前重新校验所有者。 |
| 104 · 审计与隐私 | D20、K15：存在度量；不等于知道后台保留政策 | 审计归档、维护及诊断模块 [E·audit-maintenance:1](../../../ai-agent-engine/src/security/audit-maintenance.ts#L1) [E·audit-payloads:1](../../../ai-agent-engine/src/security/audit-payloads.ts#L1) [A·native-diagnostics:1](../../src/main/native-diagnostics.ts#L1) | 条件 | P1 | 定义事件保留期限、脱敏、导出和删除；不在遥测里写正文或附件内容。 |

### X. 存储、质量、性能与发布

| 编号 · 维度 | Codex 的参照 | Aether 的落点与限制 | 当前证据 | 排序 | 对用户最有用的改进 / 验收 |
|---|---|---|---|---|---|
| 105 · 历史主存储 | D17、K15：应用 SQLite 与 Core 存储分工 | 历史工厂默认 JSONL、可选 SQLite；协调数据另存，不能说全是单一数据库 [E·conversation/factory:28](../../../ai-agent-engine/src/storage/conversation/factory.ts#L28) [E·root-runs/index:1](../../../ai-agent-engine/src/storage/root-runs/index.ts#L1) | 接通 | P1 | 同一操作在两种后端重放，比较用户消息、审批、附件和运行身份。 |
| 106 · 迁移、保留与回收 | K15：rollout 记录、压缩与维护 | SQLite 迁移、历史 blob 回收与维护 [E·migrate:1](../../../ai-agent-engine/src/storage/sqlite/migrate.ts#L1) [E·history-blob-gc:1](../../../ai-agent-engine/src/storage/conversation/history-blob-gc.ts#L1) [E·src/main:123](../../../ai-agent-engine/src/main.ts#L123) | 条件 | P0 | 升级前备份、失败恢复、旧历史只读打开；有引用的附件和分支不能提前清理。 |
| 107 · 状态同步 | D09：增量、重置分块与提交 | 渲染器有恢复循环、缓存、补齐缓冲、根/子状态分支 [A·chat-recovery-loop:1](../../src/renderer/src/core/engine/chat-recovery-loop.ts#L1) [A·published-hydration-buffer:1](../../src/renderer/src/core/engine/published-hydration-buffer.ts#L1) | 分层 | P1 | 先统一状态判定和版本标识，不引入又一个并行全局 store。 |
| 108 · 诊断面板 | D20：进程、消息到达、可见片段独立测量 | 面板手动采样、心跳新鲜度、进程表和后端 metrics [A·EngineResourceHealth:87](../../src/renderer/src/features/monitoring/EngineResourceHealth.tsx#L87) [E·metrics:29](../../../ai-agent-engine/src/api/http/routes/metrics.ts#L29) | 接通 | 保留 | 保留低开销；区分“上次样本时间”和实时数据，不以 UI 时钟伪造新样本。 |
| 109 · 性能与交互观测 | D20：从通知到 DOM、首次发送到可继续输入 | 有前端性能采样和专项脚本 [A·renderer-performance:1](../../src/renderer/src/features/monitoring/renderer-performance.ts#L1) [A·work-performance-probe:1](../../scripts/work-performance-probe.mjs#L1) | 分层 | P1 | 把同一轮的接纳、首字到达、可见、可继续输入串起来；同机比较分位数。 |
| 110 · 运行包与原生依赖 | D01、D04：安装包、宿主、Core 和外部资源版本分开 | Windows 工具链、引擎归档及原生 helper 组合 [A·electron-builder:27](../../electron-builder.yml#L27) [A·bundled-archive:1](../../src/main/engine/bundled-archive.ts#L1) | 条件 | P0 | 出包记录 GUI、引擎、原生依赖版本和能力；逐平台安装后做首屏和工具烟测。 |
| 111 · 更新与回滚 | D01 说明混用宿主的风险，不能断言官方回滚策略 | 下载含回滚包；冻结接纳、检查终端与队列 [A·updates/manager:211](../../src/main/updates/manager.ts#L211) [A·readiness:16](../../src/main/updates/readiness.ts#L16) | 接通 | P0 | 测下载损坏、进程退出失败、数据格式不兼容；程序可回滚不保证数据库可逆。 |
| 112 · 平台覆盖 | D 是 Windows 包，K08 有跨平台实现 | 有 Windows、macOS、Linux 构建入口，helper 与打包路径不等价 [A·undefined/package:38](../../package.json#L38) [A·electron-builder:52](../../electron-builder.yml#L52) | 条件 | P1 | 按平台列安装、启动、PTY、沙箱、浏览器、Office、升级的实测矩阵。 |
| 113 · 自动化测试与发布门槛 | K 有独立线程恢复集成测试；未运行官方测试 | 桌面 Vitest、Playwright、引擎 Vitest，有复杂状态用例；本轮 58 项原始红灯 [A·vitest.config:11](../../vitest.config.ts#L11) [E·vitest.setup:4](../../../ai-agent-engine/vitest.setup.ts#L4) | 风险 | P0 | 测试固定提交和隔离目录；失败按产品、兼容、夹具、超时分流，原用例不降断言。 |
| 114 · 开发者体验和契约文档 | K01–03 有集中协议枚举及版本标签 | 共享 IPC、独立引擎协议、CLI、SDK 和插件公开参考 [A·ipc:1](../../src/shared/ipc.ts#L1) [E·ai-agent-engine/package:11](../../../ai-agent-engine/package.json#L11) [A·maintenance:1](../plugin-api/maintenance.html#L1) | 分层 | P1 | 跨仓金样本与 API 差异检查；现有插件 HTML 仍为唯一公开参考，本报告不另写 API 手册。 |
| 115 · 运维、成本与服务等级 | W3 的托管服务与本机服务成本不同 | 可选独立服务、自管存储、模型与管理员 [E·server:64](../../../ai-agent-engine/src/api/http/server.ts#L64) [E·runtime-profile:17](../../../ai-agent-engine/src/core/runtime-profile.ts#L17) | 取舍 | P2 | 同时计算推理、重试、存储、带宽、支持与运维；不在无账单时给出价格优劣。 |

<a id="plan"></a>
## 7. 优先级：该补什么、不该搬什么

**如果只能投三件事：先修可信恢复，再做独立任务副本，最后打通交付验收。** 第一项是质量门槛，不必等大重构；第二项把现有 Git 服务变成并行任务能力；第三项同时服务代码、文档和媒体三类用户。安全能力属于相应功能的前置条件，不能留到全部功能上线后再补。

### 7.1 可直接进入迭代的工作单

S＝单模块与定向测试；M＝双模块/两端配合；L＝多端持久化或跨版本改造。代表相对工作面，不是人天承诺。P0 是**对应发布面**的阻断项，例如未开放的实验能力保持关闭即可，不要求整个产品停发。

| 任务 / 归属 / 规模 | 具体修改与依赖 | 放行证据 |
|---|---|---|
| P0-1 当前和旧档位分流 · E+A / M | 以 `general / durable / 2` 建双方共同样本；旧 `code` 数据保留负例。先定旧任务是否可安全恢复；区分旧 owner、工具档位、引擎命名空间。 | 现行 5 类正例和 5 类不匹配负例进 CI；旧等待项只读可见，可明确迁移或拒绝；任何路径不重发已接受写操作。|
| P0-2 快照语义 · E+A / S | 绘制根运行序列化表，约定字段缺失、空数组、具体 ID。用实际 HTTP 内容断言，不靠把对象中所有未定义字段统统删除通过测试。 | `chat-recovery` 正确到达并通过后续历史、附件、游标和增量断言。|
| P0-3 子结果可见性 · E 主、A 配合 / L | 先区分独立进度、依赖型结论和最终产物；对“开始、执行、写入、发布、父已采纳”分别建边界。依赖 P0-2。 | 延迟提交、提交失败、重复订阅、期间取消四类场景：不得提前宣告依赖型完成；重接后同一结果只交付一次；父模型额外调用有理由和预算。|
| P0-4 恢复能力发布 · E+A / M | 先跑默认 `buildServer`，再分别跑候选配置与旧客户端。版本协商、三项能力、页面读取、拒绝路径一起测。依赖 P0-1/2/3。 | 未开启时明确降级；开启时跨页相同水位，过期重取，旧客户端可读；协议缺项不能出现假成功。|
| P0-5 首屏与重启 · A / M | 复用现有窗口恢复与诊断；增加渲染入口、业务内容、交互就绪及失败阶段。资源失败时提供本地错误页或原生恢复提示。 | 安装包冷启、入口资源缺失、渲染卡住、引擎离线分别有证据；无永久空白、无无限重载，草稿可恢复。|
| P0-6 明示隔离与执行预算 · E+A / M–L | 在执行前与审计里记录请求策略、实际后端、可写范围、联网保障与是否降级；无人值守另定总时长、费用、并发和超限动作。 | 受保护模式不允许意外降级；无法满足约束即停。自动批准失败转人工，旧授权不跨主体、窗口、工作区复用。|
| P1-1 轻量任务记录 · A+E / M | 先在现有快照上统一轮次、尝试、步骤和结果标识。前端合并流、快照、重播走同一状态更新逻辑；不立刻换传输。 | 同一任务通过实时、断线、冷启动三种路径得出相同终态、资产和待审批集合；无重复通知。|
| P1-2 每任务工作树 · A 主 / L | 复用现有 Git 服务。任务开始选当前目录或隔离副本；记录仓库、起点、目录、拥有者、创建状态、恢复引用。依赖 P1-1、P0-6。 | 两任务改同一文件互不覆盖；环境准备失败可重试；保存、移交、归档、恢复有预览；归属不明、非托管或脏目录不得自动清理。|
| P1-3 审查与验证 · A+E / M | 在现有变更/交付面板加入基线、定位、严重度、证据、验证结果；按未提交、分支、指定提交选范围。依赖 P1-2。 | 一条发现可定位到文件和行；改动后标旧、修复后重测；部分测试失败不能标全绿。|
| P1-4 交付检查 · A+E / M | 给代码、文档、媒体共享“来源任务、版本、能否打开、验证结果、失败原因”字段，不混淆预览与原件。 | 文件缺失、空文件、格式无法打开、媒体未完成及引用过期时不报成功，允许重试失败环节。|
| P1-5 低开销观测 · A+E / M | 使用阶段时钟和无正文的关联标识，复用监控、诊断与专项脚本；不常驻全量采样。 | 可分辨模型慢、宿主排队、UI 合并慢、磁盘慢；报告给出中位、尾部、样本数、异常数。|
| P2 生态补齐 · 按需求 | 移动接管、通用 DAG 编辑、实时语音、组织插件分发和 PR 写操作各需单独验证价值。 | 每项先选一个付费或高频场景；权限、失败恢复与支持成本成立后才扩面。|

### 7.2 一个理想的用户流程

1. 点“新任务”时默认仍使用当前项目。只有准备并行写代码，才提示“使用独立副本”。旁边显示起始分支、目录和权限，不要求先学会 Git 命令。
2. 每个任务卡只保留用户能行动的状态：排队、运行、等你确认、正在核对、可审阅、已完成或未完成。点击才展开技术细节；“回执未知”不是“失败，请再发一次”。
3. 开发者点开结果，看见修改了哪些文件、运行过哪些检查、哪些还未验证；办公用户看见最终文件与打开检查；媒体用户看见生成与导出状态。用一套结果框架，避免再分两个工作台。
4. 用户选择保留、继续、撤回或移交。撤回前对照文件新旧版本；有后续人工修改则停止并展示差异。归档任务不等于删除 Git 副本，删除副本不等于删除会话。

### 7.3 不值得直接照搬

- **不要把全栈改成 Rust 当作性能计划。** 先用相同任务分段计时。只有热点持续在进程内、确实能通过原生实现解决，再拆小服务或局部原生化。
- **不要重做所有 RPC。** 现有 HTTP 对独立部署和工具接入有价值。优先统一事件语义、能力说明、错误码和跨仓样本，继续允许本地和远端选择适合的通道。
- **不要复制所有插件和开关。** 先补常用场景的授权、版本、资源、卸载、失败说明；媒体画布、Office、模型配置和本地项目工具是值得保留的差异。
- **不要用更多常驻服务换“看起来在实时更新”。** 保留手动诊断、窗口化渲染、按需展开；把预算花在正在操作的任务上。

<a id="acceptance"></a>
## 8. 下一轮实机对比怎么做才公平

这是一份**待执行的验收计划**，不是本轮已有跑分。不要在正在使用的官方账号、工程目录或真实历史库里做故障试验。

### 8.1 分三层跑，避免比较错对象

| 层 | 控制变量 | 输出 |
|---|---|---|
| 桌面壳 | 同一 Windows 主机、显示器/DPI、相同电源与 GPU 状态、相近规模的隔离会话集。双方用可核版本的完整安装包。| 进程启动→可见工作台→输入可用；单列引擎就绪、首条消息可见和再次可输入。|
| 引擎 | A 内嵌/独立实例、K 本地 App Server 分组；尽可能使用相同模型、工具权限、仓库和脚本化应答。不支持同一条件的项目分表。| 接纳、模型首片、工具开始、工具完成、回执、快照恢复、产物可读；测引擎时不把网络服务时间全部归给壳。|
| 成品体验 | 不约束内部实现，同一原始任务、相同初始文件、独立副本、相同预算与验收程序。真实模型需单独授权和费用上限。| 任务通过数、用户干预次数、有效变更、回归、重试和费用；失败和超时都进入分母。|

### 8.2 具体场景、数据和判定

| 场景 | 操作与样本建议 | 成功标准 / 指标 |
|---|---|---|
| 首屏防黑屏 | 冷启与暖启分别记录；模拟界面资源缺失与引擎不可达，用可丢弃的测试安装及专用账号。| 窗口存在、内容可见、能输入、能新建任务逐个检查。失败时界面可解释且可恢复，不以日志行作为唯一证据。|
| 首次操作 | 发送后立刻输入第二句，记录用户消息实际可见与输入框可用。 | 用两者较晚时间减发送时间；模型首 token 与首次生成文字可见另列。对应 D20。|
| 长历史 | 50/500/5,000 轮，含富文本、图片、超大工具结果；向上翻页、定位、切换 20 次。| 输入到下一帧、长任务、锚点漂移、峰值与回落后内存、缓存命中；同时检查错位、串会话、丢尾。|
| 同一任务三种观察 | 在线、断流后接入、完全重启后读取。故意让读者落后到重放窗口以外。 | 根运行、用户消息、工具结果、已回答审批、子任务和文件资产逐项一致；过期游标重取而不盲接。|
| 同一请求四个断点 | 发送前、服务接纳后回执前、文件写后结果前、最终提交后展示前。 | 不能把未知状态自动变成重复执行；可核对的同一副作用只有一次，外部结果不明明确提示。|
| 子任务和审批 | 并发 1、3、5；分别让一个成员等待审批、失败、停止、迟到。 | 依赖未满足时不能呈现已验收结果；独立同伴可完成；拒绝、重复回答、跨任务回答和恢复均有断言。|
| 权限与隔离 | 只用合成目录与无害测试文件；本机与远端、受管与普通身份、选项开关、平台能力分别测。| 自动执行符合有效策略；缺失所要求能力时安全停止；审计显示声明与实际差异。|
| 代码闭环 | 两任务同时修改一个文件，另有一次人工修改；比较独立副本、审查、保留一份、撤回另一份。| 不覆盖人工修改，不误删副本；成品可构建且目标测试通过；变更及回退范围清楚。|
| 办公与媒体 | 同一份有中文、公式、图表和图片的材料，生成文档、表格和演示；短视频仅在两端均可用时比较。| 用独立阅读器重开，核对数字、页面、字体、可编辑性、媒体时长与轨道；预览成功不替代原件检查。|
| 自动化与升级 | 休眠越过触发点，恢复时引擎忙；另测有队列、终端、待审批时尝试升级。| 结果可追溯，无静默重复执行；忙时延后，失败时保持原状态可恢复。|

**建议记录格式**：版本、环境、样本集、运行编号、阶段、耗时、结果、错误类别、进程资源、工具次数、人工确认数、实际用量。两端进程树范围相同才汇总。短操作建议每组至少 30 次，报告原始样本、中位和 P95；长任务预算不足时逐项报告，不把个位数样本的尾部当稳定结论。真实模型质量采用不显示产品名的产物评阅。跨进程只用可关联的阶段和经校准时钟，不跨机器直接减两个本地时钟。

### 8.3 如何复查本次实验

[validation.csv](validation.csv) 给出每个原始用例的项目、批次、文件、套件、名称、结果及分类；额外一列只标 16 条档位对照，不覆盖原始成绩。用两个仓库各自已安装的 Vitest，分别按 CSV 去重后的文件路径做筛选。桌面入口 `node scripts/run-vitest.mjs run`，第一批 `--maxWorkers=3`；引擎入口 `node node_modules/vitest/vitest.mjs run`，两批分别为 2、1 个 worker，均 `--minWorkers=1`。引擎自带测试初始化会清除沿用的关联库指针，重定向夹具数据库；还须让系统临时目录指向仓库内任务子目录。只重跑最初两组异常的例子如下：

```powershell
# 工作目录：D:\dev\ai-agent-engine；在独立的临时 PowerShell 会话执行
$dir = New-Item -ItemType Directory -Force .e2e-tmp/codex-benchmark/recheck
$env:TEMP = $dir.FullName
$env:TMP = $dir.FullName
node node_modules/vitest/vitest.mjs run src/api/http/routes/__tests__/chat-recovery.test.ts src/api/http/routes/__tests__/chat-ordered-publication.test.ts --maxWorkers=1 --minWorkers=1 --reporter=verbose
```

现场探针不进产品代码。A/E 各自仓库的 `.e2e-tmp/codex-benchmark/` 保存相应原始结果；引擎侧 `pair.ts`、`observe.config.ts`、`profile-only.config.ts` 分别用于跨端输入、追加观察和单一档位变量实验。这些文件被 Git 忽略，不是长期 CI 入口。独立归档的复核者应以本报告、两份 CSV 和固定源码为准。

<a id="sources"></a>
## 9. 证据地图与使用边界

### 9.1 如何反查

**D01–D22** 定位到 [Windows 证据附录](desktop-evidence.md) 的同编号标题，可在本地打包树中按字面量搜索；**K01–K15** 是下表 Rust 位置；**W1–W4** 是公开产品说明，只说明公开行为或设计意图。A/E 代码链接以本文档所在目录为基准，保留三仓原有同级布局时可定位，`#L` 后为调研时行号，编辑器若不跳行可按文件名和行号手动打开。

[interfaces.csv](interfaces.csv) 来自三种不同抽取，**不是完整运行时抓包**：

- A：`src/shared/ipc.ts` 中 `IPC` 对象字面量的 192 个 invoke、20 个 event。其他独立通道不在此计数。
- E：`src/api/http/routes` 非测试 TS 的 Fastify 风格直接调用、首参为斜杠开头字符串，命中 46 个文件、351 条，含有条件注册的路由。前缀见 [E·server:140](../../../ai-agent-engine/src/api/http/server.ts#L140)，并非所有接口都加 `/api/v1`。对 A 非测试 TS 的路径字面量归一化版本前缀、模板参数和查询串后，212 条声明有同路径候选。**并未核对所有 HTTP 方法、装配开关及调用来源**；既可能误配也可能因包装函数漏配，其余 139 条绝不能据此认定为未使用。
- K：`common.rs` 四个声明宏，含隐式名称、实验和兼容方法：200 条客户端请求、10 条服务端请求、90 条服务端通知、1 条客户端通知。不是当前 Windows 客户端实际发出了这些请求。不要横向用接口数评产品能力。

### 9.2 K：本地开源源代码索引

| 编号 | 核查主题 | 定位 |
|---|---|---|
| K01 | 连接、握手、实验能力、过载 | [K·transport/mod:54](../../../codex/codex-rs/app-server-transport/src/transport/mod.rs#L54) [K·message_processor:233](../../../codex/codex-rs/app-server/src/message_processor.rs#L233) [K·protocol/common:552](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L552) |
| K02 | 线程启动、恢复、分支、撤回、项目范围 | [K·thread_processor:658](../../../codex/codex-rs/app-server/src/request_processors/thread_processor.rs#L658) [K·thread:66](../../../codex/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L66) [K·app-server/README:61](../../../codex/codex-rs/app-server/README.md#L61) [K·app-server/README:438](../../../codex/codex-rs/app-server/README.md#L438) |
| K03 | 回合、插话、中断、线程目标、计划与输出增量 | [K·turn_processor:202](../../../codex/codex-rs/app-server/src/request_processors/turn_processor.rs#L202) [K·protocol/common:681](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L681) [K·protocol/common:1198](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L1198) [K·protocol/common:2202](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L2202) |
| K04 | Core 采样循环、工具与重试 | [K·turn:281](../../../codex/codex-rs/core/src/session/turn.rs#L281) [K·turn:2130](../../../codex/codex-rs/core/src/session/turn.rs#L2130) [K·turn:3246](../../../codex/codex-rs/core/src/session/turn.rs#L3246) |
| K05 | 模型和 HTTP / WebSocket 会话复用 | [K·src/client:11](../../../codex/codex-rs/core/src/client.rs#L11) [K·src/lib:122](../../../codex/codex-rs/model-provider-info/src/lib.rs#L122) [K·src/lib:768](../../../codex/codex-rs/model-provider-info/src/lib.rs#L768) [K·protocol/common:1276](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L1276) |
| K06 | 历史、压缩、长期记忆 | [K·compact:94](../../../codex/codex-rs/core/src/compact.rs#L94) [K·compact_remote_v2:127](../../../codex/codex-rs/core/src/compact_remote_v2.rs#L127) [K·async_compaction:1](../../../codex/codex-rs/core/src/session/async_compaction.rs#L1) [K·src/lib:1](../../../codex/codex-rs/memories/read/src/lib.rs#L1) [K·phase2:50](../../../codex/codex-rs/memories/write/src/phase2.rs#L50) |
| K07 | 工具并行及审批、执行、重试责任 | [K·parallel:347](../../../codex/codex-rs/core/src/tools/parallel.rs#L347) [K·orchestrator:113](../../../codex/codex-rs/core/src/tools/orchestrator.rs#L113) [K·orchestrator:509](../../../codex/codex-rs/core/src/tools/orchestrator.rs#L509) |
| K08 | 命令、文件、提问、权限、平台选择与网络 | [K·protocol/common:2023](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L2023) [K·app-server/README:481](../../../codex/codex-rs/app-server/README.md#L481) [K·src/manager:51](../../../codex/codex-rs/sandboxing/src/manager.rs#L51) [K·src/lib:1](../../../codex/codex-rs/network-proxy/src/lib.rs#L1) |
| K09 | 多代理、权限上下文、预算、消息 | [K·spawn:210](../../../codex/codex-rs/core/src/agent/control/spawn.rs#L210) [K·spawn:398](../../../codex/codex-rs/core/src/agent/control/spawn.rs#L398) [K·budget:11](../../../codex/codex-rs/core/src/agent/control/budget.rs#L11) [K·send_message:1](../../../codex/codex-rs/core/src/tools/handlers/multi_agents_v2/send_message.rs#L1) |
| K10 | 工作树、所有者、审查范围 | [K·src/lib:62](../../../codex/codex-rs/worktree/src/lib.rs#L62) [K·src/lib:274](../../../codex/codex-rs/worktree/src/lib.rs#L274) [K·review:40](../../../codex/codex-rs/app-server-protocol/src/protocol/v2/review.rs#L40) [K·app-server/README:473](../../../codex/codex-rs/app-server/README.md#L473) |
| K11 | 文件、命令、进程、终端 | [K·protocol/common:1132](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L1132) [K·protocol/common:1604](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L1604) [K·protocol/common:1630](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L1630) |
| K12 | 技能、MCP App、插件、市场、Code Mode | [K·protocol/common:1029](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L1029) [K·protocol/common:1410](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L1410) [K·app-server/README:333](../../../codex/codex-rs/app-server/README.md#L333) [K·execute_handler:29](../../../codex/codex-rs/core/src/tools/code_mode/execute_handler.rs#L29) |
| K13 | 账号、额度、配置、远端配对 | [K·protocol/common:1333](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L1333) [K·protocol/common:1535](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L1535) [K·protocol/common:1695](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L1695) [K·src/service:1](../../../codex/codex-rs/cloud-config/src/service.rs#L1) |
| K14 | 实时语音会话与音频 | [K·protocol/common:1223](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L1223) [K·realtime:1](../../../codex/codex-rs/app-server-protocol/src/protocol/v2/realtime.rs#L1) |
| K15 | 持久化、遥测和恢复测试 | [K·recorder:86](../../../codex/codex-rs/rollout/src/recorder.rs#L86) [K·session_telemetry:106](../../../codex/codex-rs/otel/src/events/session_telemetry.rs#L106) [K·thread_resume:377](../../../codex/codex-rs/app-server/tests/suite/v2/thread_resume.rs#L377) |

官方恢复也有边界：K02 本地文档明确重接进行中的线程时会尝试补发缺失的未完步骤，命令输出只带最近 20,000 个字符，部分情况下完成通知可能先于观察者看到开始通知。因此目标不应设为“所有事件永不丢失”，而应设为“缺口可识别、状态可重建、重复动作可避免、不能恢复时有提示”。

### 9.3 W：OpenAI 官方公开资料

- W1 · [Introducing the Codex app](https://openai.com/index/introducing-the-codex-app/)（2026-02-02，页面另记 Windows 更新）：多任务、内置工作树、技能、自动化与用户审阅。
- W2 · [Unlocking the Codex harness: how we built the App Server](https://openai.com/index/unlocking-the-codex-harness/)（2026-02-04）：双向协议、Thread/Turn/Item、审批、版本与客户端职责。该文描述当时状态，具体传输以本地快照为准。
- W3 · [Codex for (almost) everything](https://openai.com/index/codex-for-almost-everything/)（2026-04-16）：浏览器、外部工具、自动化、工作区与代码审查等产品方向，发布当时有分平台与地区条件。
- W4 · [Inside the Codex sandbox](https://openai.com/index/inside-the-codex-sandbox/)（2026-11-18）：文件系统、网络代理、权限配置与各平台执行边界。公开说明包括 Windows 的 MXC 路径；K08 平台选择函数只说明一处抽象，并不穷尽后端。两者都不能代替目标桌面某次运行实际启用了哪个后端的证明。

**结论的外沿**：以上是可见产品路径、静态协议、实现决策与选定用例的对标，不是对闭源云端、模型训练、线上事故率、外部服务 SLA、合规认证或市场份额的审计。下一次对标的最小有用增量，是在固定发布候选上跑完 §8 的共同任务，而不是继续累计代码文件或截图数量。
