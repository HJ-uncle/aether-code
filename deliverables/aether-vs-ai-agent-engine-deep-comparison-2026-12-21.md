# Aether 客户端 + ai-agent-engine 对标官方 Codex 深度分析

> 分析日期：2026-12-21  
> 客户端：D:\dev\aether-code（分支 dev，package.json 版本 1.2.0）  
> 引擎：D:\dev\ai-agent-engine（分支 v2.0.0，package.json 版本 2.2.0）  
> 官方基线：OpenAI Codex Windows AppX 26.1215.5372.0，内部版本 26.1215.41732，build 45005。  
> 证据方式：Aether/Engine 源码、测试、文档和官方 Codex 已完成的静态拆解报告；未修改任何产品源码。

## 0. 结论先行

### 0.1 一句话判断

Aether 不是“功能少的 Demo”，而是已经形成了一个产品级桌面 IDE + 可远程部署的 Agent 服务：在持久化、恢复、模型适配、工具数量、插件/Skills、账号租户、Cron/任务、Office/媒体和 IDE 集成上，能力面很宽，很多维度已经接近甚至超过官方 Codex 静态报告能够确认的范围。

但 Aether 与官方 Codex 的核心差距不在“有没有聊天框、有没有工具”，而在三条底层主线：

1. 执行隔离：Codex 有 bundled Rust Core、Windows sandbox service、command runner、code-mode host；Aether 当前主要是 Node/Electron 进程 + 应用层 policy，文档明确说明这不是 OS 级沙盒。
2. 协议形态：Codex 以 app-server 的 thread/turn/item/process/serverRequest 事件和 stdio/WebSocket JSON-RPC 为核心；Aether 以 session/run/turn/message + HTTP/SSE + 自有 admission/snapshot/replay 协议为核心。
3. 桌面宿主分层：Codex 把 App Data、Git、App Server Host、SQLite/search 放进 utility process；Aether 有 Engine 子进程、PTY、LSP、Git supervisor 和 renderer worker，但还不是同等级的统一 utility-service 宿主。

### 0.2 关键判断

| 维度 | Aether 当前相对 Codex | 结论 |
|---|---:|---|
| 产品功能广度 | 8/10 | Aether 的 IDE、账号、自动化、媒体、Office、知识、插件和管理能力很宽。 |
| Agent 核心 | 7/10 | ReAct、上下文压缩、工具批处理、子代理、预算、恢复均已实现；官方 Core 内部只能部分确认。 |
| 流式与恢复 | 8/10 | SSE 游标、snapshot_required、bounded replay、admission receipt、RootRunStore 是强项。 |
| 官方协议兼容 | 4/10 | 没有确认的 stdio/JSON-RPC app-server 兼容层，thread/turn/item 语义也不同。 |
| 桌面进程隔离 | 4/10 | 有多个子进程/worker，但没有 Codex 式 app-data/git/app-server-host utility registry。 |
| OS 级安全 | 3/10 | 应用层审批、路径、网络和审计较完整；Windows sandbox/command runner 尚未对齐。 |
| IDE 能力 | 8/10 | Monaco、LSP、Git、终端、工作区、搜索、Office/预览是明显优势。 |
| MCP/插件 | 6/10 | MCP、Skills、插件 CRUD/权限/运行时已有；MCP App frame/shared texture/Chrome bridge 未对齐。 |
| 企业身份/运维 | 8/10 | Engine 有实例令牌、账号、租户、RBAC、后台、审计和监控。 |
| 性能证据 | 5/10 | 有 perf probe/benchmark 结构，但缺跨客户端、引擎、模型的统一 p50/p95 基线。 |
| 供应链/发行 | 6/10 | 有归档、hash、签名验收和原生组件；仍需要 component manifest、SBOM、签名链和回滚证明。 |

上述是架构判断，不是跑分；完整 201 行矩阵见：

- deliverables/aether-vs-ai-agent-engine-capability-matrix-2026-12-21.json
- deliverables/aether-vs-codex-gap-roadmap-2026-12-21.md

## 1. 扫描范围与证据边界

### 1.1 源码规模快照

| 项目 | 结果 |
|---|---:|
| Aether 客户端 src 文件 | 1,349 |
| Aether 客户端测试命名文件 | 353 |
| Engine src 文件 | 1,345 |
| Engine 测试命名文件 | 593 |
| Engine HTTP route 文件 | 63 |
| Engine 静态路由出现次数 | 81 |
| Engine SQLite migrations | 46 |
| Codex 展开文件 | 16,067 |
| Codex REA 选定文件 | 10,321 |
| Codex Evidence 节点 | 13,108 |
| Codex 静态 unknown 记录 | 18,865 |
| Codex semantic unknown 记录 | 100,000 |

“测试命名文件”不是“全部通过的测试数量”；本报告没有把历史报告中的通过数字当成当前版本的验证结论。

### 1.2 Codex 基线的限制

官方报告基于 AppX 展开树、bundle、字符串、依赖和 REA Evidence。可确认：进程表、preload/IPC、utility process、app-server transport 字符串、thread/turn/item 事件名、SQLite/PTY/Git 依赖、sandbox/command-runner 资源、插件和 CSP。

不能直接确认：Rust codex.exe 的内部 Agent loop、模型调用和 prompt 组装；Windows sandbox 的确切 token/job/AppContainer/ACL 机制；所有 feature gate 的默认值；每个协议方法在当前账户下是否可达；完整 SQLite schema；完整签名信任链。因此，本报告把结论分成 observed、inferred、unknown，不把静态推断写成运行时事实。

## 2. 三方架构地图

### 2.1 Aether 端到端路径

~~~text
Electron renderer / React IDE
  ├─ window.aether：具名 preload/contextBridge IPC
  ├─ conversation/composer/session/workspace/editor/Git/terminal/browser/plugin UI
  └─ stream reducer + snapshot/recovery + local view cache
        │
        ▼
Electron main process
  ├─ IPC sender/trusted-document 校验
  ├─ EngineHost：embedded/remote、port、health、reconnect、identity fence
  ├─ HTTP/JSON/SSE 代理：统一鉴权头、路径、远端 workspace、错误 envelope
  ├─ local FS / Git / node-pty / LSP / WebContentsView / Office/media host
  └─ update、credential safeStorage、diagnostics、plugin host
        │
        ├────────────── embedded Engine child process (Node/TS HTTP)
        │                         │
        │                         ▼
        │              Fastify /api/v1 + root routes
        │              auth → admission → RootRunStore → ReAct loop
        │              LLM adapters → ToolRegistry → storage/stream
        │                         │
        │                         ├─ SQLite/JSONL/blob/FTS/memory/knowledge
        │                         ├─ MCP / Skills / plugin / browser / Office
        │                         ├─ subagent / cron / task queue / flow
        │                         └─ command/file/workspace/Git/LSP tools
        │
        └────────────── remote Engine (same HTTP/SSE contract)
~~~

优点是同一 renderer 可以复用 embedded/remote；缺点是本机 Fastify HTTP/SSE、main IPC、renderer reducer 形成三层协议，且高风险命令仍主要依赖应用层策略。

### 2.2 官方 Codex 参考路径

~~~text
Owl/Electron main
  ├─ preload/contextBridge/MessagePort
  ├─ webview renderer：ChatGPT/Codex UI + plugin UI
  ├─ app-data utility
  ├─ git worker utility
  ├─ app-server-host utility：stdio / WebSocket JSON-RPC
  ├─ SQLite/search/document/thread-catalog workers
  └─ diagnostics/telemetry/update/window orchestration
        │
        ▼
Bundled codex.exe Rust Core / app-server
  ├─ thread / turn / item / process / serverRequest event model
  ├─ model / Agent / tool orchestration
  ├─ command runner / PTY / file change / approval
  ├─ MCP server/tool/event/elicitation
  └─ Windows sandbox service/setup + code-mode host + rg
~~~

Codex 的重点不是某一个 UI 组件，而是把桌面壳、数据宿主、协议宿主、Agent Core、命令执行和 sandbox 分成可重启、可约束、可观测的层。

## 3. Aether 客户端现状

### 3.1 已经做得很好的部分

1. 窄 preload 桥：src/preload/index.ts 明确不暴露通用 ipcRenderer.send/invoke，而是暴露 engine/browser/terminal/LSP/Git/文件/插件等具名 API；src/shared/ipc.ts 是共享契约源。
2. 引擎生命周期：src/main/engine/host.ts 已经有 embedded/remote、启动阶段、端口分配、health probe、失败阈值、远端指数重连、request signal、instance identity 和 connection fence。
3. 主进程统一代理：renderer 不直接 fetch localhost；src/main/engine/client.ts 统一注入认证头、拒绝 account route、检查远端绝对路径、验证媒体/附件、处理 HTTP 业务 envelope。
4. 流恢复：src/main/engine/sse.ts、src/shared/stream-event.ts、chat-recovery*.ts、useChat.ts 共同实现事件游标、ACK、snapshot-required、恢复和“不自动重发原始任务”的保护。
5. IDE 宿主能力：Monaco、xterm/node-pty、TypeScript LSP、Git、全局搜索、浏览器 WebContentsView、Office 预览、画布、附件和成果交付形成完整工作台。
6. 安全基础：主工作台受 trusted URL guard 约束；浏览器 surface 使用 sandbox/contextIsolation/nodeIntegration=false；账号凭据使用 Electron safeStorage；主进程对 IPC sender 有校验。
7. 产品统一性：Aether 遵守单一应用壳，不复制 Work/Code 平行界面；会话、成果、工作区、浏览器、子代理、终端、Git 是同一工作台的功能域。

### 3.2 与 Codex 的明显差距

1. 主窗口 webPreferences 的 sandbox=false：浏览器 surface 是隔离的，但主工作台本身不是 Codex MCP App frame 那种“默认拒绝 + 独立 frame + MessagePort/shared surface”组合。
2. 没有 Codex 式 utility service registry：Aether 有 Engine child、LSP child、node-pty、renderer Worker、Git repository supervisor，但没有统一的 app-data/git/app-server-host/search/document utility 角色表和端口协议。
3. 没有官方 app-server JSON-RPC 兼容面：Aether 的 renderer→main→Engine 路径是 HTTP/JSON/SSE，自有 session/run/snapshot/stream 路由；不能直接拿 Codex thread/turn/item client 连接 Aether。
4. Chrome/CUA/深度研究/LaTeX/visualize 的内置插件等价物未确认：Aether 的 browser/Office/canvas/workbench 可以覆盖部分场景，但不是同一个插件 ABI 和隔离模型。
5. detached thread/window 体验不足：Aether 有管理窗口、浏览器 surface 和窗口状态记忆，但没有确认 Codex 那种完整 app-server/thread host 的多窗口投影。

## 4. ai-agent-engine 现状

### 4.1 Engine 的强项

#### Agent 核心

- src/core/agent-loop/react.ts 是完整 ReAct 执行器，不是简单的一问一答；配有 tool batch、tool output limit、context compaction、loop detector、execution coordinator/governor、image history、visual evidence、finalization 和 recovery。
- RootRunStore 将 run 状态分为 running/waiting/succeeded/failed/cancelled/interrupted，并保存 pending、deferred tool calls、attempt、activity、版本和恢复信息。
- 有 steer queue、root follow-up、next-turn queue、task plan、usage/context accounting 和多种重试/停止路径。

#### 模型与上下文

- src/core/llm-adapter 支持 OpenAI、Anthropic、Google、Ollama、DeepSeek、Qwen，并有 retry/fallback、API format routing、model capability registry。
- 有 context budget、token estimate、压缩、模型能力和 reasoning effort；同时支持主代理、子代理、utility model、图片/音频/视频委托。

#### 工具与协作

- src/tools/registry-factory.ts 是单一工具注册工厂，包含文件、命令、搜索、Git/工作区、浏览器、Office、LSP、MCP、Skills、Memory、Knowledge、Todo、Cron、Task、Subagent、Workbench、成果交付等。
- src/core/subagent + src/tools/subagent 支持角色、只读 child registry、子代理目录、继续、取消、follow-up、消息、结果和 parent review。
- src/tools/mcp、src/plugins、src/skills 形成了管理、执行、导入、权限和运行时 capability 体系。

#### 持久化与恢复

- Engine 不是把所有状态放一个聊天数组：conversation history、display projection、JSONL/blob、SQLite index、root runs、sessions、task queue、cron、memory、knowledge、results、rollback journal 各自有职责。
- 当前扫描到 46 个 SQLite migration，覆盖 sessions、token usage、security/perf、models、skills、subagents、accounts、cron、task plans、projection receipts、audit、multimodal、FTS、reasoning effort 等。
- StreamBus + sse-sink 提供 event id、bounded replay、snapshot_required、publication queue、subscriber limits、心跳和慢消费者处理。

#### 服务和企业能力

- Fastify server 统一注册 chat、memory、conversation、task、tool、plugin、MCP、knowledge、message、agent、workspace、Git、terminal、settings、todo、changes、cron、session、tenant、security、LSP、codegraph、flow、browser、workbench、media、models、admin、auth 等路由。
- auth/middleware 体系支持 instance token、API key/JWT、账号 session、租户、子账号、第三方登录、后台 RBAC 和审计。
- observability 有 logger、metrics、QA logger、tool instrumentation、shutdown diagnostics；runtime 有 build identity、profile、managed config、source-change protocol。

### 4.2 与 Codex Core 的主要差距

1. 协议不兼容：Aether Engine 的 /api/v1/chat 是功能完整的 HTTP/SSE API，但不是 Codex app-server 的 thread/start、turn/start、item/*、process/*、serverRequest/* JSON-RPC。
2. 应用层沙盒不等于 OS 沙盒：Engine 的 policy-engine、network-policy、command-canonicalization、audit-log 都有价值，但文档明确写明“不是对所有宿主进程提供操作系统级隔离”。
3. MCP 仍偏 tool loader/HTTP/stdio 集成：未确认与官方 MCP App frame、shared texture、serverRequest elicitation、sandbox host 完整对齐。
4. 子代理隔离主要是上下文/工具/工作区 scope：没有确认每个 implementer child 都有独立 worktree、OS 权限和可回收执行容器。
5. 性能证据不完整：有 benchmark/perf 文档，但没有统一的 first-token、stream throughput、cancel latency、memory/process footprint 基线。

## 5. 按能力域的深度对标

### 5.1 架构与进程

| 项目 | Aether | Codex | 差距判断 |
|---|---|---|---|
| UI 宿主 | Electron + React，主窗口 preload 窄桥 | Owl/Electron + webview + preload/MessagePort | 功能相近；Codex bridge 更偏服务化。 |
| Agent 宿主 | Node/TS Engine child，HTTP/SSE | bundled Rust codex.exe/app-server | Aether 可维护性更好；Codex 原生隔离/性能更强。 |
| 数据宿主 | Engine 存储 + renderer/main cache | app-data utility + sqlite writer/search workers | Aether 状态更丰富，Codex 进程故障域更小。 |
| Git 宿主 | main 中 Git service + native repository supervisor | 独立 Git worker | Aether 需要 utility 化。 |
| 命令宿主 | node-pty/command job + policy | command-runner + sandbox service | P0 差距。 |
| 进程监督 | EngineHost/OwnedProcessLedger/health | utility registry + app-server-host + native helpers | Aether 已有基础，但角色模型不够统一。 |

### 5.2 IPC、流和协议

Aether 的流系统并不弱：它有 SSE 解析、游标、ACK、bounded replay、snapshot recovery、publication ordering 和错误 envelope。真正差距是协议语义而不是“有没有流式输出”：

- Codex：thread → turn → item → process/serverRequest；审批、PTY、文件变更、MCP、reasoning 都有统一事件表。
- Aether：session → root run/turn/attempt → message/tool/change/subagent projection；对 UI 友好，但与 app-server 生态不兼容。

建议不要抛弃现有 HTTP/SSE，而是增加：

~~~text
Canonical Event Model
  ├─ Thread facade / Session mapping
  ├─ Turn / Run / Attempt mapping
  ├─ Item / Tool / Process / Approval mapping
  ├─ Event cursor + delivery ACK
  └─ HTTP/SSE adapter + WebSocket/JSON-RPC adapter + preload/MessagePort adapter
~~~

### 5.3 Agent 核心与恢复

Aether 在恢复语义上是本次分析中的强项。尤其值得保留：

- 用户意图先 admission，再发送执行；
- requestKey/bodyDigest/namespace 防止重试重复接纳；
- 运行中断后先读 snapshot/status，再决定 attach/retry/idle；
- stream cursor 不是 server latest cursor，解析失败不推进游标；
- RootRunStore 记录 durable terminal state；
- 工具输出、文件 change、artifact 和子代理结果有独立 projection/receipt。

需要补齐的是把这些语义对外映射成官方 Codex 风格的 thread/turn/item，而不是再造第三套恢复逻辑。

### 5.4 工具、权限和安全

Aether 的工具广度很强，但最危险的工具也最能暴露架构差距。应用层 policy 可以阻止常见命令、路径穿越、私网请求和注入特征，却不能证明：

- 子进程不能访问工作区外的文件；
- shell 解释器无法通过脚本绕过字符串规则；
- 任意 MCP/plugin/模型 SDK 都遵守相同网络策略；
- 父进程被杀后不存在孤儿进程；
- full-access 只是业务策略，而不是宿主权限提升；
- Windows token、job object、ACL、AppContainer 或容器边界被真正启用。

因此安全架构应变为：

~~~text
User / Agent request
  → policy engine: allow / ask / deny + reason + scope + TTL
  → guardian review: independent high-risk review
  → command runner: canonical argv + capability token
  → OS sandbox/container: filesystem/network/process boundary
  → audit receipt: exact command, canonical paths, identity, outcome
~~~

### 5.5 MCP、插件和 Skills

Aether 已经有插件 CRUD、导入、发布、权限、agent-tools、capability invoke/stream、开发模式、Skills import 和 MCP 管理，这比“只有几个硬编码工具”成熟很多。

与 Codex 的关键差别是运行时隔离：官方 Codex 的 MCP App 使用隔离 frame、CSP、MessagePort、shared texture/VideoFrame；Aether 当前更接近主应用中的 plugin UI/iframe/host bridge。建议把插件拆成三种清晰形态：

1. 纯工具插件：在 Engine capability runtime 执行，不能拿 renderer 权限。
2. UI 插件：独立 sandbox frame + origin/CSP + MessagePort，只能调用声明的 capability。
3. 后台插件：独立 worker/process，拥有生命周期、权限、健康检查和可撤销 token。

### 5.6 IDE 与产品体验

Aether 的 IDE 体验不应为了对齐 Codex 而退化。Monaco、LSP、Git、终端、文件树、工作区、搜索、Office、画布、浏览器和成果面板是 Aether 的产品差异化。

应对齐的是底层执行语义：

- 终端、Agent command、后台 job 使用同一个 process lifecycle；
- Git 操作显示结构化 receipt，而不是只显示文本；
- 文件 change、artifact、diff、rollback 使用同一 provenance；
- 浏览器、MCP App、插件页面使用统一权限和网络策略；
- detached view 复用同一个 durable state owner，不能复制一份会话状态。

### 5.7 自动化、多 Agent 和企业能力

Engine 的 Cron、task queue、Flow、subagent、account family、tenant、RBAC、admin audit 是重要优势；官方 Codex 静态报告并没有足够证据证明同等的业务服务能力，因此不能把这些全部算作 Codex 缺失。

真正需要对齐的不是“有没有 Cron 按钮”，而是：

- 每个后台任务是否有 durable run/attempt/terminal receipt；
- 系统睡眠、关窗、断网、服务重启后是否能恢复或明确失败；
- 子代理是否有独立工作区、权限和配额；
- 任务失败通知是否绑定 run，而不是绑定 UI 卡片；
- 租户/账号/插件/模型凭据是否在所有 child process 中保持隔离。

## 6. P0/P1 差距清单

### P0：不解决不适合扩大高风险 Agent 使用面

1. OS 级 sandbox/command runner：当前没有 Codex Windows sandbox service/setup/command-runner 的等价确定实现。
2. 审批与执行的双层约束：Aether policy/approval 不能替代 runner/OS enforcement；full-access 必须有明确风险边界。
3. Windows 原生执行供应链：需 component manifest、hash、签名、版本绑定、篡改检测、回滚和 release gate。
4. 安全测试 release gate：要把命令注入、路径/符号链接、私网/DNS rebinding、MCP/plugin、renderer/preload 逃逸、孤儿进程纳入发行阻断条件。
5. 高危工具的进程生命周期：command job、terminal、MCP、browser、subagent 必须有可验证的取消、kill tree、资源回收和终态 receipt。
6. 跨仓库协议/能力兼容：至少要有 capability handshake；否则客户端、Engine、插件和未来的 app-server adapter 容易出现“接口存在但运行时不可用”。

### P1：决定稳定性和可扩展性

- utility process registry；
- app-server JSON-RPC/stdio/WebSocket adapter；
- canonical thread/turn/item/process/approval event model；
- guardian review service；
- MCP supervisor 和 MCP App sandbox frame；
- 子代理 isolated worktree；
- 统一 stream/backpressure/cancellation/recovery conformance suite；
- first-token/stream throughput/cancel latency/memory 的统一性能基线；
- detached thread/monitor windows；
- Chrome bridge、CUA、LaTeX、deep-research、visualize 以独立插件方式补齐；
- signed plugin/runtime bundle 和 host registry。

## 7. 建议目标架构

~~~text
┌──────────────────────────── Aether Desktop ────────────────────────────┐
│ Renderer / React IDE                                                    │
│  canonical event reducer · composer · workspace · editor · terminal UI   │
└───────────────┬─────────────────────────┬───────────────────────────────┘
                │ named IPC/MessagePort   │ isolated plugin/browser frames
┌───────────────▼─────────────────────────┐┌──────────────▼───────────────┐
│ Main / Desktop Orchestrator              ││ Plugin/MCP App Host           │
│ window · auth · update · state owner     ││ CSP · origin · capability     │
└───────┬──────────────┬──────────────────┘└──────────────┬───────────────┘
        │              │                                   │
┌───────▼──────┐ ┌─────▼─────────┐ ┌──────────────────────▼───────────────┐
│ Utility Host │ │ App Data Host │ │ Protocol Gateway                      │
│ Git/Search   │ │ SQLite/FTS    │ │ HTTP/SSE + WS/JSON-RPC + stdio        │
│ Document     │ │ catalog/cache │ │ thread/turn/item/process adapter      │
└───────┬──────┘ └──────────────┘ └──────────────────────┬──────────────┘
        │                                                │
        ▼                                                ▼
┌──────────────────────────────┐             ┌─────────────────────────────┐
│ OS Runner / Sandbox Service  │             │ Aether Engine Core           │
│ command · PTY · filesystem   │             │ agent loop · models · tools  │
│ network · process tree       │             │ subagents · cron · plugins   │
└──────────────────────────────┘             └──────────────┬──────────────┘
                                                           │
                                            ┌──────────────▼──────────────┐
                                            │ Durable state + audit        │
                                            │ RootRun · history · receipts │
                                            │ artifacts · usage · tenant   │
                                            └──────────────────────────────┘
~~~

设计原则：

1. 保留现有 /api/v1，新增 gateway，不让所有客户端一次性迁移。
2. canonical event model 只允许一份，HTTP/SSE、JSON-RPC、IPC、UI 都是 projection/transport。
3. policy 负责决策，runner 负责强制，audit 负责证明，三者不能由 Agent 自己覆盖。
4. durable state 先写 admission/run/receipt，再做非幂等副作用。
5. UI 只订阅 state owner，不在 detached window/plugin frame 中复制执行状态。

## 8. 未确认项与下一轮验证

### 8.1 需要动态验证

- Aether cold/warm start、first-token、stream throughput、cancel latency、memory、CPU、disk growth。
- Engine 在模型失败、断网、进程强杀、数据库锁、MCP 崩溃、浏览器崩溃、renderer 重启下的 exactly-once/at-most-once 行为。
- full-access/safe/standard 的真实命令边界、解释器绕过和网络策略覆盖面。
- 远端 Engine 的 TLS、证书信任、租户和 workspace path 保护。
- plugin/skill/MCP 的安装、升级、撤权、回滚和恶意内容处理。
- packaged Windows build 的原生依赖、签名、升级、卸载、重装和数据迁移。

### 8.2 需要官方 Codex 原生/运行时验证

- codex.exe 内部 agent loop、model routing、prompt assembly、token accounting。
- sandbox service 的真实 Windows token/job/AppContainer/ACL 机制。
- approval policy 默认值、guardian review 的可达路径和账户 feature gate。
- app-server stdio/WS 的具体 JSON-RPC schema、错误和 reconnect 细节。
- SQLite schema、thread catalog/reconcile/backfill 的最终权威数据源。
- 当前账户/版本下 Chrome、CUA、deep-research、LaTeX、visualize、MCP App 的实际可达性。

## 9. 证据索引

### 官方 Codex

- codex-client-26.1215.5372.0-report.md §3：启动链、ChatGPT 对话与 Codex thread 分流。
- §4：preload、MessagePort、app-data/Git/app-server-host utility process。
- §5：codex.exe、stdio/WS transport、thread/turn/item/process/serverRequest 协议。
- §6：SQLite、search worker、Git、PTY/ConPTY。
- §7：command-runner、Windows sandbox、MCP App sandbox frame。
- §8：CSP、browser/Chrome/CUA/visualize/LaTeX/deep-research 等插件。
- §9：auth、网络 allowlist、Sentry/OpenTelemetry。
- §12：静态分析限制和 unknown 项。

### Aether 客户端

- src/main/index.ts：BrowserWindow、trusted navigation、启动、renderer recovery、EngineHost 启动。
- src/preload/index.ts + src/shared/ipc.ts：具名 IPC、contextBridge、engine/browser/terminal/LSP/Git/文件/插件桥。
- src/main/engine/host.ts + connection.ts：embedded/remote、health、reconnect、identity、process ownership。
- src/main/engine/client.ts + sse.ts：HTTP/JSON/SSE、路径/认证/附件/媒体验证、cursor/snapshot 处理。
- src/renderer/src/core/engine/chat-recovery*.ts + useChat.ts：恢复、重试、cancel、stream reducer。
- src/main/browser/service.ts：WebContentsView sandbox/contextIsolation、CDP/权限/网络采集。
- src/main/terminal/pty-service.ts、src/main/lsp/server.ts、src/main/git/：本机宿主能力。

### Aether Engine

- src/main.ts + src/api/http/server.ts：启动、数据库、Fastify、路由注册。
- src/api/http/routes/chat.ts + chat-admission.ts：chat、snapshot、stream、cancel、admission、continuation。
- src/core/agent-loop/：ReAct、tool batch、compaction、governance、loop guard、visual evidence。
- src/core/stream-pipeline/：StreamBus、bounded replay、snapshot_required、SSE sink/backpressure。
- src/core/llm-adapter/：多 provider、retry/fallback、模型能力。
- src/tools/registry-factory.ts、src/tools/：统一工具注册和完整工具域。
- src/security/ + docs/security-architecture.md：policy、命令 canonicalization、网络、审计；明确非 OS 级沙盒。
- src/storage/ + src/storage/sqlite/migrations/：持久化、恢复、46 个 migration、FTS、账本/投影。
- src/plugins/、src/tools/mcp/、src/skills/：扩展、MCP、Skills。
- src/scheduler/、src/auth/、src/observability/、src/workspace/：自动化、身份、观测、工作区。

## 10. 最终结论

如果目标是“做出一个功能丰富的 AI 原生桌面 IDE”，Aether 已经走在很前面，尤其是恢复语义、IDE 集成、持久化、企业服务、工具/插件/自动化广度。

如果目标是“达到官方 Codex 的执行安全、桌面宿主和 app-server 生态级别”，下一阶段不能继续只加 UI 卡片和工具数量，必须优先投资：

1. OS 级 sandbox/command runner；
2. utility process/service host；
3. canonical thread/turn/item/process/approval 协议；
4. JSON-RPC/stdio/WS app-server adapter；
5. MCP App sandbox 与插件运行时隔离；
6. 真实故障/性能/供应链 release gates。

真正的对标目标应是：Aether 保留自己的产品广度和 IDE 体验，同时吸收 Codex 的执行边界、进程隔离和协议标准化，而不是把 Aether 的现有能力重写成一个只会聊天的 Codex UI。
