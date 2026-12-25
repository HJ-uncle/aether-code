# Aether 与 Codex Windows：从接收任务到交付结果

**工程对标 · 2026-12-25 · Aether 1.2.5 / Engine 2.2.5 × Codex Windows 26.1215.5372.0**

> **最值得学的是让每项工作有明确归属。** Codex 的桌面实现把“谁负责这条线程、正在执行哪一轮、在哪份代码上工作”连得更紧。Aether 已经有独立引擎、受控桥、流式恢复和真实的 Windows 隔离能力。下一步应让“已接收、已执行、已验证、已交付”各有证据，而非换语言或再造工作台。

[读网页](index.html) · [逐条测试记录](validation.csv) · [远程委派与自动化](#findings) · [沙箱状态](#badge) · [架构](#architecture) · [优先级](#roadmap) · [方法与边界](#evidence)

<a id="decision"></a>

## 01　怎样取舍

让两个助手并行修同一仓库的两个问题，要求保留你未提交的改动，夜里做一次巡检，第二天交回补丁和验证报告。两套系统都能展示“正在工作”。真正拉开差距的是切换任务、程序重启、目标机器离线和验收不通过时，用户还能否判断发生了什么。

| 用户关心的问题 | Codex Windows 的实现线索 | Aether 的现状 | 决策 |
|---|---|---|---|
| 并行修改会不会互相覆盖？ | 有把托管工作树归给线程、保护和恢复目录的路径。 | 有真实 Git 工作树、仓库写租约、对话分支和文件回退；对话分支仍可共享原目录。 | **优先补任务专属副本**，不要把“分支对话”当隔离。 |
| 关掉页面，任务还在吗？ | 线程恢复、轮次中断、条目补发、视图重连是不同动作。 | 普通会话有持久运行、精确游标和恢复；按父任务指定版本恢复子任务还需两端启用。 | 普通会话已有基础，先稳定并行、审批与重启组合。 |
| 把活交给另一台电脑，算做完了吗？ | 有不同主机与传输适配；包内路径不能证明远端成功率。 | 直连远端引擎与设备协同是两条路径。两种 Mesh 委派在默认执行器上均回显请求并上报完成。 | **先修完成语义**，不要让接收回执替代执行结果。 |
| 巡检会按选定工具运行吗？ | 本地有续原线程的心跳和可另起线程的定时任务。 | 有引擎调度、三种任务目标和异常通知；“开发工具”档在本次接纳对照中得到 409。 | **先修配置契约**，不靠放宽权限通关。 |
| 可以放心让它执行命令吗？ | 命令、审批、沙箱、进程各有接口；实际账户策略未知。 | 真实 Windows runner 的只读写入阻止、取消进程树、PTY 等选测通过；具体请求仍要看策略和降级。 | 显示本次实际限制，不能用“已审批”代替“已隔离”。 |
| 工作成果能留住吗？ | 有条目、差异、审阅、附件和插件式交付路径。 | 有原生 Office 工具、画布、交付登记、按运行和尝试读取结果、会话包与回滚。 | **保留差异化**，让文件、补丁与验收证据一起交回。 |
| 到底谁更快、更省、更聪明？ | 有“自己的消息可见且能继续输入”的埋点，未取得数据。 | 旧报告有长会话专项数据，本轮未做等条件双端实测。 | 不按语言、包体、接口数或定向测试通过率排名。 |

**如何读证据**：文中的 D01–D22 指[同一 Windows 样本的桌面证据](../codex-benchmark-2026-12-23/desktop-evidence.md)，另有本次直接复查的字节位置。K 为本地开源 Codex 参考实现，A 为 Aether 桌面，R 为其渲染层，E 为 Aether 引擎。K 不等同于安装包内的 `codex.exe`。没有证据不等于没有功能。本文是内部技术评估，不是插件 API 文档或产品承诺。

**与旧报告的关系**：[12 月 23 日总表](../codex-benchmark-2026-12-23/README.md)覆盖 115 个能力点；[12 月 24 日长会话专项](../codex-benchmark-2026-12-23/long-conversation.md)保留了实验条件。本轮按桌面后续 6 个、引擎后续 5 个提交重新核对，重点追到实际调用、默认注册、失败分支和可重复的结果。不把旧版数字直接移作本版验收。

<a id="findings"></a>

## 02　两个会改变产品判断的实验

### 2.1　设备协同：完成的是受理动作，不是用户任务

**实测。** 在同一台 Windows 机器启动两个独立 `MeshService` 实例。分别使用隔离的身份目录，绑定回环地址和随机端口，禁用组播与中继，明确以 `dispatch` 信任配对。使用新的测试会话 ID，不传工作区，不注入执行器，也不提供模型凭据。对桌面可选的两类任务各发一次相同要求：“只返回 17 × 23 的整数结果”。

| 委派类型 | 发起端状态 | 接收端终态 | 实际可核对的结果 |
|---|---|---|---|
| `remote-turn`，普通远程任务 | `running → completed` | `completed` | 受理说明和原始题目，没有 `391`。 |
| `subagent-offload`，子代理委派 | `running → completed` | `completed` | 相同。两次唯一的工具名都是 `mesh.context_ready`。 |

两次接收端记录的事件均为：`running → tool_start → delta → delta → tool_end → completed`。这不是数学能力测试；**源码解释了为什么输出必然是回执**。桌面根据角色是否为空选择两种类型，并把返回的 `run.status`、`outputText` 直接显示。引擎的标准 Mesh 服务创建未注入执行器的调度器；默认函数只发出上下文准备事件，拼接受理文字与原始提示。管理器在函数正常返回后将记录标为 `completed`。本次检索的生产入口未见安装真实模型执行器。[R·PeerMeshDrawer.tsx:1251](../../src/renderer/src/features/mesh/PeerMeshDrawer.tsx#L1251) [R·PeerMeshDrawer.tsx:1284](../../src/renderer/src/features/mesh/PeerMeshDrawer.tsx#L1284) [E·mesh-service.ts:110](../../../ai-agent-engine/src/mesh/mesh-service.ts#L110) [E·mesh-service.ts:1567](../../../ai-agent-engine/src/mesh/mesh-service.ts#L1567) [E·dispatch.ts:60](../../../ai-agent-engine/src/mesh/dispatch.ts#L60) [E·dispatch.ts:238](../../../ai-agent-engine/src/mesh/dispatch.ts#L238) [E·dispatch.ts:417](../../../ai-agent-engine/src/mesh/dispatch.ts#L417)

**为什么既有测试仍能通过？** 两个 Mesh 文件 13/13 通过，其中远端审批用例在 B 节点显式设置了测试执行器，证明的是调度、事件回传和双向审批的可用性，不是默认 Agent 已接好。默认配置还关闭了 Mesh，默认信任级是 `sync`。**这不否定直连远端 Engine、会话导入导出或配对同步，也不代表所有安装都启用了那条路径。** [E·mesh-3bc.test.ts:159](../../../ai-agent-engine/src/mesh/__tests__/mesh-3bc.test.ts#L159) [E·peer-store.ts:41](../../../ai-agent-engine/src/mesh/peer-store.ts#L41) [A·connection.ts:153](../../src/main/engine/connection.ts#L153)

**最小改动建议**：节点声明能否执行真实任务；没有执行器时返回“已受理，尚未执行”或明确拒绝。执行器接入已有根运行，回传目标节点、工作区、运行 ID 与终态；任务要求产生文件时再核对文件。接收、实际执行、验收分列，不能只改一个文案。

### 2.2　自动化：旧版“开发工具”选项与接纳校验不一致

**产品口径（基准测试后补充）**：Aether 使用统一工作台，开发任务选择内置 Agent「Aether Code」（`builtin:developer`），不切换 Code 模式。下表的 `code` 是旧自动化保存的工具范围，不是 Agent 身份。表内数字保留修复前的测试结果。

**实测。** 在隔离 SQLite 中用 `CronStore` 创建两条同内容、独立会话、静默通知的任务，真实认领到期记录。分别调用调度器的请求头和正文构造器、聊天入口的档位解析器，再按两处源码的参数调用同一个 `validateAutomationAdmission`。这里没有向模型发送消息。

| 界面选项 | 保存值 / 请求头 | 调度端按原配置预检 | 聊天入口实际归一值 | 持久记录复核 |
|---|---|---|---|---|
| 通用工具 | `general / general` | 通过 | `general` | 通过 |
| 开发工具 | `code / code` | 通过 | `general` | **HTTP 409 语义：请求与已认领记录不符** |

第二层证据：原有 `chat-production-admission` 测试用真实 `/chat` 路由注入，JSONL 和 SQLite 两个 `cron` 用例均返回相同 409。它们开启了实验开关；上述独立对照把失败缩小到**先于模型的配置校验**。换成 `general` 后，两个用例会走过这道门，但仍未得到预期父任务正文。不能把校验通过说成端到端完成。[R·AutomationEditor.tsx:173](../../src/renderer/src/features/automations/AutomationEditor.tsx#L173) [E·cron-dispatch.ts:36](../../../ai-agent-engine/src/scheduler/cron-dispatch.ts#L36) [E·cron-dispatch.ts:122](../../../ai-agent-engine/src/scheduler/cron-dispatch.ts#L122) [E·tool-profile.ts:5](../../../ai-agent-engine/src/api/http/tool-profile.ts#L5) [E·chat.ts:831](../../../ai-agent-engine/src/api/http/routes/chat.ts#L831) [E·runs.ts:92](../../../ai-agent-engine/src/storage/cron/runs.ts#L92) [E·chat-production-admission.test.ts:313](../../../ai-agent-engine/src/api/http/routes/__tests__/chat-production-admission.test.ts#L313)

**配置为何失配**：`getRequestToolProfile` 的注释明确说明统一用 `general` 并忽略旧请求头；计划快照仍有两个值。桌面基准版本的选项名是“通用工具 / 开发工具”；调研期间工作树文案改为“全部常用工具 / 仅代码开发工具”，保存值仍为 `general / code`。判断要跟着这两个值，而非选项名。[R·automation-draft.ts:135](../../src/renderer/src/features/automations/automation-draft.ts#L135) [E·tool-profile.ts:5](../../../ai-agent-engine/src/api/http/tool-profile.ts#L5)

**为什么不宜直接改成通用档？** 工具过滤器中的 `code` 并非单纯的显示偏好。它排除部分记忆、办公文档和服务管理工具，但仍允许命令、部分浏览器和已配置的扩展工具。它既不等于没有网络，也不等于只读。迁移时应当展示实际工具范围的差异，不能只换一个枚举名。[E·tool-profile.ts:23](../../../ai-agent-engine/src/tools/tool-profile.ts#L23) [E·tool-profile.ts:48](../../../ai-agent-engine/src/tools/tool-profile.ts#L48)

**修复原则**：新计划使用统一的工具配置，开发身份通过 Agent 指定。旧计划暂停，核对 Agent 并确认工具范围后保存，再单独恢复。不得直接信任任意请求头、删除一致性校验，或在后台把历史 `code` 自动放宽为 `general`。旧 Code 页面、队列所有者和工具档位是三个不同概念。

<a id="architecture"></a>

## 03　桌面架构：相似的底座，不同的进程分工

```text
Codex Windows · 包内可见路径
  ChatGPT 对话 → /f/conversation 系列 → SSE 或 WebSocket
  Codex 线程   → preload / MessagePort → App Server Host → stdio 或 WebSocket → Core
  桌面服务     → App Data / Git worker / 检索与 SQLite worker

Aether · 两仓当前路径
  统一工作台 → window.aether → main：窗口、来源校验、目标身份、授权和生命周期
    ├─ 本机控制请求 → 可选管道 RPC → Engine 的 Fastify 路由；另有 HTTP 路径
    ├─ 对话与搜索流 → main 准备请求 → 后台 utility 读 SSE → MessagePort → preload
    ├─ 工作区能力   → 文件、Git、浏览器、PTY、文档与插件等宿主
    └─ 引擎         → 内嵌 Node 子进程 或 远端 Engine → 模型、工具、状态、调度
```

图中箭头表示责任和数据流，不表示每条消息都经主进程转发。Codex 的两个对话执行目标和 Aether 的两个引擎部署位置不是一组等价开关。前者可能切换服务语义，后者主要改变引擎位置、身份和数据归属。Aether 的本机编辑器、Git 和浏览器仍有桌面职责，切到远端并不会把所有能力整体搬走。

| 边界 | Codex Windows | Aether | 主要代价与收益 |
|---|---|---|---|
| 启动 | `early-bootstrap`、受控协议、首内容与后台就绪里程碑。D01–02 | 配置后台 bundle，创建主窗口，按偏好异步启动引擎，区分进程、健康和实例身份。[A·index.ts:427](../../src/main/index.ts#L427) [A·host.ts:527](../../src/main/engine/host.ts#L527) [A·protocol.ts:75](../../src/main/engine/protocol.ts#L75) | “窗口出现”“引擎可用”“可以输入”应分开量。不要让模型健康检查阻塞首屏。 |
| 计算宿主 | App Server Host 负责编排，不能与 Rust Core 合并计数。D04–06 | 桌面持有 Node 子进程句柄，绑定回环；也能预检、切换至外部服务。[A·process-manager.ts:105](../../src/main/engine/sdk/process-manager.ts#L105) [A·connection.ts:97](../../src/main/engine/connection.ts#L97) | 独立服务便于多端复用，代价是要处理错实例、旧版本、账号变化和取消。 |
| 后台分工 | 明确列出 App Data、Git、App Server Host 三个 utility 角色，另有多种 worker。 | 一个常驻的 `aether-background-utility` 集中读流、聚合子代理、搜索、部分 Git 只读、KV 与缓存；另有独立引擎及其他工作线程。[A·supervisor.ts:174](../../src/main/utility/supervisor.ts#L174) [A·background-utility.ts:168](../../src/main/utility/background-utility.ts#L168) [A·git-operation.ts:46](../../src/main/git/git-operation.ts#L46) | Aether 少设常驻宿主，但故障影响面集中。Codex 分工更细不证明资源更少，也不保证无互相等待。 |
| 窗口边界 | `electronBridge` 含通用消息、专用端口和大块确认。D03 | `window.aether` 具名能力、沙箱与上下文隔离，主进程核对发送方、顶层 frame 与入口 URL。[A·index.ts:1006](../../src/preload/index.ts#L1006) [A·index.ts:166](../../src/main/index.ts#L166) [A·ipc-security.ts:35](../../src/main/ipc-security.ts#L35) | 比较授权粒度，而不是顶层对象数。通用消息也可能承载宽权限。 |
| 部署与升级 | 有 WindowsApps 下查找、复制、校验并切换 Core 与伴随程序的分支。附件 §5.1。 | 引擎归档 hash、构建清单、暂存切换、失败恢复；应用更新另验清单签名和下载摘要。[A·bundled-archive.ts:647](../../src/main/engine/bundled-archive.ts#L647) [A·provider.ts:95](../../src/main/updates/provider.ts#L95) [A·provider.ts:185](../../src/main/updates/provider.ts#L185) | 文件一致性、发行者信任和运行中数据兼容是三件事。本次未做双端安装、签名链或回滚实测。 |

**两边的打包策略也不同。** 附件 §3、§11 对比了旧版与本次解包树：Owl 承载 Electron，App Server Host、各类 worker 和受控 Core 资源在新版更容易单独定位。Aether 的 Windows 发包则由 electron-builder 配置 NSIS，主应用、解包的后台 utility、按架构分发的引擎与工具链分别准备，启动时可解压 `engine.tar.zst`。用户感受的是首次可用时间、升级和坏包恢复，不能从 chunk 数量判断。若要比较体积，至少分别量安装下载、展开、首次启动后占用和可选工具链，不能拿对方 webview 展开大小与我方安装器对比。[A·打包配置](../../electron-builder.yml#L13) [A·引擎准备](../../scripts/prepare-engine-runtime.mjs#L15) [A·bundled-archive.ts:39](../../src/main/engine/bundled-archive.ts#L39)

**进程取舍有可验证的后果。** Aether 的 utility 意外退出时，现有流走崩溃回调，搜索、替换预览、KV、Git 等在途操作会被拒绝。默认在 60 秒窗内前三次按 0.5、1.5、4.5 秒重启，超过三次进入 60 秒冷却。可用的回退路径能承接部分后续请求，**不保证当前流无缝迁移**。Codex 也分别处理窗口重载、utility 退出、传输重连和 UI 重新订阅，某些版本或鉴权错误不会自动重试。D19；[A·supervisor.ts:38](../../src/main/utility/supervisor.ts#L38) [A·supervisor.ts:1054](../../src/main/utility/supervisor.ts#L1054) [A·supervisor.ts:1099](../../src/main/utility/supervisor.ts#L1099) [A·renderer-recovery.ts:96](../../src/main/renderer-recovery.ts#L96)

**建议**：先测大型仓库刷新状态或搜索时，对话增量到可见、键入和停止操作是否退化。只有追踪到共用事件循环的竞争，再按负载拆 Git/搜索；若主要瓶颈是大 JSON 序列化、UI 布局或磁盘，增加进程反而增加复制和内存成本。

<a id="protocol"></a>

## 04　从一次发送到恢复：协议比传输更重要

### 谁拥有执行权

Codex 包里可以同时找到 `/f/conversation/prepare`、`/f/conversation/resume`、WebSocket 连接和 `conversation_execution_target`，也能找到 `connect-app-server-manager` 与 `thread/*`。不能因为两个界面都会逐字出字，就把所有请求归给本地 Core。常规本机 Windows 主要使用 stdio 是从分支推断，不能当作每次启动实测；WSL、SSH、远程控制和带账号的历史读取各有适配。D05–06。

Aether 没有必要复制双聊天产品。更重要的是把四个问题分开：**谁在用**（账号/租户）、**在哪里跑**（本机、远端引擎或配对节点）、**对哪份文件操作**（会话绑定及目录）、**这是哪一次尝试**（`runId`、`attemptId`、版本）。界面切换引擎时，旧连接的响应必须失效，而不是凭相同 `sessionId` 继续显示。[A·host.ts:225](../../src/main/engine/host.ts#L225) [A·protocol.ts:237](../../src/main/engine/protocol.ts#L237) [R·source.ts:30](../../src/renderer/src/core/engine/source.ts#L30)

| 操作 | Codex 参照 | Aether 当前机制 | 不能混淆的结果 |
|---|---|---|---|
| 开线程、读历史 | `thread/start`、`resume`、`read`、`turns/list` | 会话管理、`/chat/snapshot`、`/conversation/display` 与 `status` 分开。[R·useChat.ts:2083](../../src/renderer/src/core/engine/useChat.ts#L2083) [E·chat.ts:2854](../../../ai-agent-engine/src/api/http/routes/chat.ts#L2854) | 看历史不应隐式启动新一轮。 |
| 发起工作 | `turn/start` | `POST /chat`；带接纳信息的路径校验命名空间、前驱、请求键和摘要，建立根运行。[E·chat.ts:765](../../../ai-agent-engine/src/api/http/routes/chat.ts#L765) [E·index.ts:82](../../../ai-agent-engine/src/storage/root-admission/index.ts#L82) | 一次用户意图可以包含多次工具调用、执行尝试和模型往返。 |
| 排入下一轮 | `thread/queue/add`、`changed`、`delete` | main 冻结请求，接纳结果未知时查收据；旧 owner 被识别并阻止自动投递。[A·next-turn-dispatcher.ts:73](../../src/main/next-turn-dispatcher.ts#L73) [A·next-turn-admission-protocol.ts:4](../../src/main/next-turn-admission-protocol.ts#L4) [E·chat-admission.ts:37](../../../ai-agent-engine/src/api/http/routes/chat-admission.ts#L37) | “已保存到本机队列”不是“引擎已接收”。 |
| 运行中补充 | `turn/steer` | `/sessions/:sessionId/steer` 可带预期运行 ID 与客户端消息 ID；目标变更可拒绝。[R·steer-queue.ts:86](../../src/renderer/src/core/engine/steer-queue.ts#L86) [E·sessions.ts:72](../../../ai-agent-engine/src/api/http/routes/sessions.ts#L72) | 改变当前工作与排队开始下一轮不同。 |
| 追踪过程 | `item/started`、各种 delta、`item/completed` | SSE 投影、运行状态、工具调用、`jobId`、文件变更和子任务各有标识。[A·command-receipt.ts:31](../../src/shared/command-receipt.ts#L31) [R·useChat.ts:2118](../../src/renderer/src/core/engine/useChat.ts#L2118) | 文本流结束不代表后台命令、子任务和成果都已结算。 |
| 需要人介入 | 命令、文件、权限请求，用户输入及 MCP 提问 | 按请求、会话、运行校验 pending；MCP 交互另行响应。[R·useChat.ts:2438](../../src/renderer/src/core/engine/useChat.ts#L2438) [R·useChat.ts:2540](../../src/renderer/src/core/engine/useChat.ts#L2540) | 审批是对特定操作的授权，不是对最终结果的接受。 |
| 停止 | `turn/interrupt` 与进程终止分开 | `/chat/cancel` 与 `/subagent/cancel` 分开；桌面有 `waitForCleanup:false`，引擎另收尾。[R·useChat.ts:2625](../../src/renderer/src/core/engine/useChat.ts#L2625) [E·chat.ts:591](../../../ai-agent-engine/src/api/http/routes/chat.ts#L591) [E·chat.ts:639](../../../ai-agent-engine/src/api/http/routes/chat.ts#L639) | 收到停止请求、停止输出、进程树清空需要不同证据。 |
| 重连 | `thread/resume` 与重建订阅；开源实现提供有界补发 | 读快照并存 `eventId`，再用 `lastEventId` 续订；无对应流或游标失效走 `40902 snapshot_required`。[R·useChat.ts:2145](../../src/renderer/src/core/engine/useChat.ts#L2145) [R·useChat.ts:2307](../../src/renderer/src/core/engine/useChat.ts#L2307) [E·chat.ts:2916](../../../ai-agent-engine/src/api/http/routes/chat.ts#L2916) | 续订已有运行，不是重新提交副作用。 |
| 分叉 | `thread/fork`；工作树另行分配 | `/conversation/fork` 复制选中前缀、重映射部分对象，原项目可重新绑定。[E·conversation-fork.ts:587](../../../ai-agent-engine/src/api/http/routes/conversation-fork.ts#L587) [E·conversation-fork.ts:905](../../../ai-agent-engine/src/api/http/routes/conversation-fork.ts#L905) | 对话副本不是磁盘副本。 |

这些是**语义对照，不是 API 兼容表**。Codex 的定义可交叉检查 [K·common.rs:604](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L604) [K·common.rs:1198](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L1198) [K·common.rs:2023](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L2023) [K·common.rs:2202](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L2202)。D07–10 可查桌面的具体调用与消费。

### 数据流和控制流为何分开

- **本机控制面**：Aether 通过 Windows 命名管道或 Unix 域套接字传 NDJSON RPC；`engine.request` 在引擎侧复用 Fastify 路由。启动时 RPC 未就绪仍可用 HTTP。远端、SSE、multipart 不走这条普通请求捷径。断线时如果写请求已经送出，不能像 GET 那样随意重放；明确未送出或旧服务明确不支持该方法是另一类情况。[A·engine-rpc.ts:2](../../src/shared/engine-rpc.ts#L2) [A·client.ts:55](../../src/main/engine/client.ts#L55) [E·handlers.ts:240](../../../ai-agent-engine/src/api/rpc/handlers.ts#L240)
- **高频数据流**：main 准备带身份的参数，utility 读 SSE，经专用端口交给 preload；无法委派时主进程有后备路径，端口发送失败也有事件回退。普通负载默认按 16 ms 或 64 条合批，确认模式按单条等待，插件流显式使用确认。渲染端另有帧调度与 48 ms 兜底定时器，不能将这几个数字相加当成用户延迟。[A·ipc.ts:756](../../src/main/ipc.ts#L756) [A·ipc.ts:807](../../src/main/ipc.ts#L807) [A·engine-stream-bridge.ts:70](../../src/main/utility/engine-stream-bridge.ts#L70) [A·engine-stream-bridge.ts:492](../../src/main/utility/engine-stream-bridge.ts#L492) [R·plugins.ts:154](../../src/renderer/src/core/engine/plugins.ts#L154) [R·stream-batch-scheduler.ts:1](../../src/renderer/src/core/engine/stream-batch-scheduler.ts#L1)
- **Codex 的选择**：stdio 有按条数或耗时让出解析的分支；`initialize` 可声明不需要某些通知，样本中明确包含 `turn/diff/updated`。因此读到某个事件名不代表桌面正在订阅它，更不能据此计算功能覆盖率。部分远端读请求也会转 HTTP。D05–08。

**Codex 还有一层面向界面的版本协议。** D08–09 显示：正文按帧合并，缺省回退间隔 16 ms；命令输出有 50 ms 队列，轮次结束前可先排空。会话订阅按 `epoch + revision` 续接，过期可以重置；大重置分段传输，到提交才算完整。窗口可以只订阅状态。Aether 的 `eventId` 主要回答“这条流看到哪”，历史页的 `revision` 回答“这份数据属于哪一版”。不能只用最新事件序号证明所有标签页、子任务和历史页已经一致。[R·display-history.ts:116](../../src/renderer/src/core/engine/display-history.ts#L116) [R·published-snapshot-client.ts:42](../../src/renderer/src/core/engine/published-snapshot-client.ts#L42)

**可借鉴的不是把 SSE 改成 WebSocket，而是让使用方按需订阅。** 前台看正文、后台只看状态与待办、展开后再取工具正文；保留有界队列和断点。测试时同时看 UI 延迟、无用字节、主进程占用和切回补读次数，避免只优化单条消息。

<a id="recovery"></a>

## 05　长会话、持久化与多代理恢复

### 不同数据有不同的最终依据

| 数据 | Codex 可见实现 | Aether 最可信的依据 | 需要防止的误判 |
|---|---|---|---|
| 目录、摘要、搜索 | 线程目录、聊天/文档搜索 worker，SQLite 写服务区分多种用途。D17–18 | 会话搜索单独走流；引擎有混合检索、归档索引和部分结果状态。[R·useConversationSearch.ts:90](../../src/renderer/src/core/engine/useConversationSearch.ts#L90) [E·hybrid-search.ts:108](../../../ai-agent-engine/src/storage/conversation/hybrid-search.ts#L108) | 索引没命中不能直接判定历史已丢。 |
| 消息与展示 | 分页读取轮次，历史与当前执行分离。D07–09 | `full` 运行预设默认 SQLite，`cli-lite` 默认 JSONL；历史工厂无显式 `sqlite` 时回到 JSONL。展示窗口再按锚点读取。[E·runtime-profile.ts:1373](../../../ai-agent-engine/src/core/runtime-profile.ts#L1373) [E·factory.ts:27](../../../ai-agent-engine/src/storage/conversation/factory.ts#L27) [R·display-history.ts:230](../../src/renderer/src/core/engine/display-history.ts#L230) | 不要仅凭工厂注释判定所有安装的存储后端。 |
| 协调状态 | 桌面 SQLite、临时状态、回填与 Core 状态有分工；无法还原全部 schema。 | 根运行、接纳、子代理等依赖协调数据。引擎主库、记忆和知识库客户端可以默认共享 SQLite 子进程，但不是合成一张表或一份数据库。[E·db.ts:90](../../../ai-agent-engine/src/storage/sqlite/db.ts#L90) [E·shared-process-host.ts:1441](../../../ai-agent-engine/src/storage/sqlite/shared-process-host.ts#L1441) [E·db.ts:44](../../../ai-agent-engine/src/storage/memory/db.ts#L44) [E·db.ts:38](../../../ai-agent-engine/src/storage/knowledge/db.ts#L38) | 进程复用节约多少内存尚未测；应同时验证繁忙库对其他请求的影响。 |
| 桌面持久化 | D17 中有设置、线程摘要和自动化的独立表/读写入口。 | 后台 KV 防抖与退出刷新；下一轮队列默认仍是文件存储，SQLite worker 须显式选择。[A·kv-store.ts:116](../../src/main/utility/kv-store.ts#L116) [A·supervisor.ts:815](../../src/main/utility/supervisor.ts#L815) [A·session-next-turn-ipc.ts:16](../../src/main/session-next-turn-ipc.ts#L16) | KV 写入、队列持久、引擎接纳和业务完成是四种确认。 |

### 普通恢复已经做到了什么

Aether 新客户端在合适条件下读 `initialDisplay + window + liveDisplay`，引擎根据当前状态走窗口分支，先恢复运行中正文，再补旧页。运行信息、待审批、命令和历史不能各自取不同时点的“最新值”再拼接。游标无效时明确要求新快照，比重新发送原问题更安全。[E·chat.ts:2779](../../../ai-agent-engine/src/api/http/routes/chat.ts#L2779) [R·useChat.ts:2083](../../src/renderer/src/core/engine/useChat.ts#L2083) [R·display-history-read-scheduler.ts:15](../../src/renderer/src/core/engine/display-history-read-scheduler.ts#L15)

**本轮 `chat-recovery` 22/22 通过。** 包括游标过期、只补后续帧、内存流消失后恢复待审批、租户隔离、取消与保留中断终态。`durable` 允许连接断开后继续当前引擎中的工作，不承诺杀掉整个引擎后自动复活外部命令。开源 Codex 的说明也限定重接补发为尽力而为，命令输出仅保留最近 20,000 个字符，某些事件可能缺少开始通知。[E·chat.ts:1237](../../../ai-agent-engine/src/api/http/routes/chat.ts#L1237) [E·chat-recovery.test.ts:307](../../../ai-agent-engine/src/api/http/routes/__tests__/chat-recovery.test.ts#L307) [K·README.md:62](../../../codex/codex-rs/app-server/README.md#L62)

**长会话的三个上限要分开。** Codex 有回传已渲染轮次 ID 和历史视口的路径，不能推断它只在内存中留了这些轮次。Aether 的轮次目录可以保留完整索引，导航条只挂载视口附近的项目；历史正文另按数量与字节淘汰，模型输入再按上下文策略裁剪。遇到“最后几行很短，切回来却很慢”，先检查首屏请求字节、目录挂载数量与布局时间，再排查模型。[R·MessageNavRail.tsx:95](../../src/renderer/src/features/conversation/shared/MessageNavRail.tsx#L95) [R·MessageNavRail.tsx:578](../../src/renderer/src/features/conversation/shared/MessageNavRail.tsx#L578) [R·display-history.ts:354](../../src/renderer/src/core/engine/display-history.ts#L354)

### 为什么“支持子代理”不能推出“断电后精确恢复子代理”

1. **已接通**：`/subagent/capabilities` 公布 v2 摘要、事件与工具分页、活动发现、结果分页等。客户端按引擎连接缓存能力，能区分老服务缺接口与鉴权失败。[E·subagent.ts:56](../../../ai-agent-engine/src/api/http/routes/subagent.ts#L56) [R·client.ts:192](../../src/renderer/src/core/engine/client.ts#L192)
2. **未在默认组合启用**：客户端还要求 `boundedSnapshotChildren`、`publishedChildRecovery`、`authoritativeChildUsage` 全部为 1，当前默认能力响应没有这组三项。后端新路径要求 `liveChildRecovery` 与 `newStreamPublication`，持久恢复再加 `durableChildRecovery`；常规服务注册未传这组三个选项。[R·client.ts:222](../../src/renderer/src/core/engine/client.ts#L222) [E·server.ts:146](../../../ai-agent-engine/src/api/http/server.ts#L146) [E·chat.ts:574](../../../ai-agent-engine/src/api/http/routes/chat.ts#L574)
3. **难点**：父任务的某一版输出，必须指向对应版本的子任务状态、工具结果与用量。客户端已有检查 `snapshotId`、根运行、父轮次和事件序号的代码。不能在父任务显示旧结果时，把子任务的新版本当作当时已知的事实。[R·published-snapshot-client.ts:42](../../src/renderer/src/core/engine/published-snapshot-client.ts#L42)
4. **验收方法**：让两个子任务分别等审批与交付，断线后推进其一，再重连、重启、重复回答审批。核对父任务收到的结果版本、最终文件和命令次数。对子任务失败或部分完成，父任务必须明确告知缺项，不能靠更多轮询掩盖。

开源 Codex 也有子线程配置、容量和消息管理；这只能帮助理解设计，不能证明桌面在相同故障下一定恢复得更好。[K·spawn.rs:49](../../../codex/codex-rs/core/src/agent/control/spawn.rs#L49) [K·budget.rs:11](../../../codex/codex-rs/core/src/agent/control/budget.rs#L11)

<a id="workspace"></a>

## 06　编辑、Git 和终端：最值得补的是工作副本归属

**场景**：你在 `main` 上改了两个文件，尚未提交。让 A 修后端，B 改界面，二者都可能碰到同一个类型定义。此时“创建两个聊天”“创建两个 Git 分支”“让两个任务在不同目录工作”效果不同。

| 能力 | Codex | Aether | 判断 |
|---|---|---|---|
| 本地文本编辑 | 一条路径可追到 CodeMirror、外部改动检测、BOM 与保存冲突。D13 | Monaco 有可编辑和只读分支、保存时检查、冲突标记与跳转能力。[R·CodePreview.tsx:220](../../src/renderer/src/features/workspace/CodePreview.tsx#L220) [R·CodePreview.tsx:377](../../src/renderer/src/features/workspace/CodePreview.tsx#L377) | 两边都不能概括成“聊天加代码高亮”。不据此判定完整 IDE 能力相等。 |
| 工程搜索 | 有文档、聊天检索及 `rg` 等资源。 | 工作区文本搜索、替换预览与聊天检索走不同链；主进程准备工具，后台限制实际访问根路径。[A·search-service.ts:65](../../src/main/search/search-service.ts#L65) [A·workspace-search-runner.ts:63](../../src/main/utility/workspace-search-runner.ts#L63) | 区分代码文本、符号与历史搜索，不要用一个索引解释全部。 |
| Git 工作树 | worker 可分配目录、初始化环境、报告“已创建但 setup 失败”，有归属、保护和恢复路径。D11 | `GitBranchBar` 可建分支和兄弟目录、切换与删除；服务有锁定、解锁、清理。真实临时仓库用例通过。[R·GitBranchBar.tsx:417](../../src/renderer/src/features/git/GitBranchBar.tsx#L417) [A·git-worktree.ts:262](../../src/main/git/git-worktree.ts#L262) [A·git-worktree.test.ts:218](../../src/main/git/__tests__/git-worktree.test.ts#L218) | **差距是调度和生命周期，不是少一个 Git 命令**。 |
| 共享目录保护 | 有线程归属与托管工作树保护；不能保证所有外部目录受管。 | 复合写操作可持物理仓库租约，适用只读请求可委派；两条会话仍可能绑定同一目录。[A·git-operation.ts:79](../../src/main/git/git-operation.ts#L79) [E·manager.ts:663](../../../ai-agent-engine/src/workspace/manager.ts#L663) | 写操作串行化不隔离两轮之间的文件内容，也不约束所有外部编辑器。 |
| 变更审阅 | 命令许可、变更条目、Git 审查有不同入口。D10 | 单条、批量与按轮保留/撤回；按轮退回限定原始 ID，服务端另有预览和写前检查。[R·change-review.ts:7](../../src/renderer/src/features/artifacts/change-review.ts#L7) [E·index.ts:435](../../../ai-agent-engine/src/storage/changes/index.ts#L435) [E·index.ts:580](../../../ai-agent-engine/src/storage/changes/index.ts#L580) | 保留一次 AI 修改不是 Git 暂存，更不是提交或合并。 |
| 交互终端 | xterm、PTY、输入与窗口尺寸更新，有会话挂接路径。D14 | 工作台用 xterm，主进程负责本机 `node-pty` 或远端 HTTP 创建与鉴权 WebSocket。高频输出合并。[R·terminal-store.ts:396](../../src/renderer/src/features/terminal/terminal-store.ts#L396) [A·pty-service.ts:130](../../src/main/terminal/pty-service.ts#L130) [A·remote-terminal.ts:53](../../src/main/terminal/remote-terminal.ts#L53) [A·remote-terminal.ts:99](../../src/main/terminal/remote-terminal.ts#L99) [A·output-coalescer.ts:31](../../src/main/terminal/output-coalescer.ts#L31) | 人手开的终端不等于 Agent 命令作业，不能共用“已停止”和权限推断。 |

**为什么有防覆盖仍需要工作副本？** Aether `edit_file` 会校验上次读取的完整文件版本，`write_file` 的条件写取决于 `expectedHash` 或 `createOnly`。这能保护特定写入，不能让两个任务各自看见一套一致的源文件，也不覆盖所有终端命令。更细的反例是 `EDIT_RECORD_FAILED`：磁盘可能已改，变更记录却没保存，回执可同时出现 `fileMutationApplied: true` 和 `rollbackAvailable: false`。此时应先重新读盘并确认差异，不能把失败当作从未改过，再静默重试。[E·edit-file.ts:149](../../../ai-agent-engine/src/tools/file/edit-file.ts#L149) [E·edit-file.ts:209](../../../ai-agent-engine/src/tools/file/edit-file.ts#L209) [E·super-file-tool.ts:250](../../../ai-agent-engine/src/tools/file/super-file-tool.ts#L250)

**建议的最小产品流程**：在现有新任务或分支入口增加“使用独立工作副本”，不是新建一套 Work/Code 页面。选择当前提交或明确包含未提交改动，记录仓库、基线提交、创建者、目录、任务与执行位置。完成后从同一张结果卡查看相对基线的变更、测试记录和冲突，允许保留、交回或归档。遇到来源不明、工作区有新改动、任务在跑或归属信息缺失时保留目录，不自动清理。

**反例验收**：A 与 B 同时改同一文件，用户在原目录插入第三处修改；A 的准备脚本失败，B 成功，重启后归档 A。正确结果是原目录不变、A 的目录可定位、B 的差异仍以原基线显示、交回冲突显式出现；任何一步都不得靠重置用户仓库来清理。

<a id="engine"></a>

## 07　模型、Agent 循环与工具调度

**先区分三种能力：能接入什么模型，能把任务执行到哪一步，以及能否证明结果。** 多一条供应商协议主要提高可部署性，不自动提高编码成功率。模型差异也不该被用来解释执行器只回显或接纳失败。

| 环节 | Codex 的公开实现参照 K | Aether 的可查实现 | 应比较的指标 |
|---|---|---|---|
| 模型与连接 | 有可配置的 provider、端点及连接状态；桌面另有 ChatGPT 账户上下文。[K·lib.rs:122](../../../codex/codex-rs/model-provider-info/src/lib.rs#L122) [K·client.rs:11](../../../codex/codex-rs/core/src/client.rs#L11) | 界面可选自动、OpenAI、Responses、Anthropic、Google，工厂按配置分派；有模型能力探测。[R·models.ts:55](../../src/renderer/src/core/engine/models.ts#L55) [E·factory.ts:66](../../../ai-agent-engine/src/core/llm-adapter/factory.ts#L66) | 同一模型经不同网关的工具参数、取消、用量、媒体与失败恢复一致性。 |
| 一轮执行 | `run_turn` 调用采样，综合模型是否还需工具、未消费输入与上下文压力决定继续或结束。[K·turn.rs:281](../../../codex/codex-rs/core/src/session/turn.rs#L281) [K·turn.rs:769](../../../codex/codex-rs/core/src/session/turn.rs#L769) | `ReActStrategy` 经执行协调器、模型适配、工具批次及结算生成事件；空输出、工具参数未生成完和未给公开答案是不同恢复分支。[E·react.ts:537](../../../ai-agent-engine/src/core/agent-loop/react.ts#L537) [E·react.ts:1087](../../../ai-agent-engine/src/core/agent-loop/react.ts#L1087) | 首次有效动作、无效重试、重复副作用及任务完成率，而非仅测首字。 |
| 多工具并发 | 工具路由判断可并行性；读写锁区分共享和排他执行。[K·parallel.rs:220](../../../codex/codex-rs/core/src/tools/parallel.rs#L220) [K·parallel.rs:347](../../../codex/codex-rs/core/src/tools/parallel.rs#L347) | 按执行模式合并相邻调用，未声明按串行；计划控制与交付是分界，效果未确认的冲突操作可阻止。[E·tool-batch.ts:455](../../../ai-agent-engine/src/core/agent-loop/tool-batch.ts#L455) | 独立读取可重叠；前一次写入结果不明时，不能假定失败再写一次。 |
| 上下文压缩 | 有自动压缩、本地及远端压缩路径。[K·turn.rs:1911](../../../codex/codex-rs/core/src/session/turn.rs#L1911) [K·compact_remote_v2.rs:127](../../../codex/codex-rs/core/src/compact_remote_v2.rs#L127) | 上下文预算、摘要调度和历史工具折叠分开；调度租约对应运行。[E·react.ts:425](../../../ai-agent-engine/src/core/agent-loop/react.ts#L425) [E·compaction-scheduler.ts:18](../../../ai-agent-engine/src/core/agent-loop/compaction-scheduler.ts#L18) | 压缩后能否找回约束、操作结果与未决事项；历史存储量不是模型上下文长度。 |
| 超大输出 | 有进程输出事件和受限重接补发，不等于保留完整输出。[K·README.md:62](../../../codex/codex-rs/app-server/README.md#L62) | 合适的超限工具文本可落在会话 scratch 的 `.ae/spill`，模型收到引用；命令、历史等有专门路径。[E·react.ts:879](../../../ai-agent-engine/src/core/agent-loop/react.ts#L879) [E·tool-output-spill.ts:8](../../../ai-agent-engine/src/core/agent-loop/tool-output-spill.ts#L8) | 区分预览、可继续读取、部分内容与永久交付，不能承诺临时日志永远可取。 |
| 委派 | 子线程有创建配置和预算。[K·spawn.rs:210](../../../codex/codex-rs/core/src/agent/control/spawn.rs#L210) | 子任务支持发现、详情、结果及单独取消，和设备间 Mesh 委派不是同一执行器。[R·client.ts:258](../../src/renderer/src/core/engine/client.ts#L258) [R·client.ts:340](../../src/renderer/src/core/engine/client.ts#L340) [R·client.ts:379](../../src/renderer/src/core/engine/client.ts#L379) | 子任务完成、结果被父任务读取、父任务验收、交付用户四步分开记录。 |

### 并发、运行时长和单次输入不是同一个预算

- **谁能同时跑**：通用工具共享池缺省 8 个名额。子代理独立排队，按租户与父会话分组，缺省每组 5 个；等待子任务不应占住内部工具名额。上限可调，不是模型承诺同时完成 5 项或每次都调用 8 个工具。[E·concurrency-pool.ts:42](../../../ai-agent-engine/src/core/utils/concurrency-pool.ts#L42) [E·concurrency.ts:6](../../../ai-agent-engine/src/core/subagent/concurrency.ts#L6) [E·pool.ts:15](../../../ai-agent-engine/src/core/subagent/pool.ts#L15) [E·runner.ts:540](../../../ai-agent-engine/src/core/subagent/runner.ts#L540)
- **一次工作能跑多久**：ReAct 层未配置时步数和时长缺省为 `Infinity`。仍有取消、重复调用防护、特定任务超时、请求预算和供应商限制。对于无人值守巡检，应显式约定时间、成本与中断后如何报告，不要以为模型窗口能代替运行上限。[E·loop-guard.ts:15](../../../ai-agent-engine/src/core/agent-loop/loop-guard.ts#L15) [E·react.ts:1089](../../../ai-agent-engine/src/core/agent-loop/react.ts#L1089)
- **一次请求能装下什么**：策略窗口缺省 268,000 tokens；更小模型、局部预算和显式模型窗口都有影响。按默认比率，超过约 75% 时可精简发给模型的历史写入参数并折叠过去的读取记录，80% 可成为后台预压缩候选，92% 是常规前台压缩阈值。实际还看输出预留、工具、压缩策略和候选是否仍有效，不能承诺到某个比例就替换历史。[E·context-budget.ts:2](../../../ai-agent-engine/src/core/context-budget.ts#L2) [E·context-budget.ts:33](../../../ai-agent-engine/src/core/context-budget.ts#L33) [E·react.ts:1679](../../../ai-agent-engine/src/core/agent-loop/react.ts#L1679) [E·react.ts:1727](../../../ai-agent-engine/src/core/agent-loop/react.ts#L1727) [E·compaction-metrics.ts:5](../../../ai-agent-engine/src/core/agent-loop/compaction-metrics.ts#L5) [E·react.ts:3030](../../../ai-agent-engine/src/core/agent-loop/react.ts#L3030)

**子代理的实际权限和验收**：内置调研角色只读，执行与通用角色不同；模型自行委派和用户指定配置 Agent 也有不同授权路径。对具备执行归属的根运行，`ChildResultReview.beforeFinal` 在最终答复前检查绑定、等待依赖、收取未观察结果。这个机制值得保留，但角色只读是工具权限，不是系统沙箱；收取结果也不是证明补丁正确。[E·builtin-roles.ts:14](../../../ai-agent-engine/src/core/subagent/builtin-roles.ts#L14) [E·subagent-tool.ts:311](../../../ai-agent-engine/src/tools/subagent/subagent-tool.ts#L311) [E·subagent-tool.ts:408](../../../ai-agent-engine/src/tools/subagent/subagent-tool.ts#L408) [E·child-result-review.ts:196](../../../ai-agent-engine/src/core/agent-loop/child-result-review.ts#L196)

**Aether 的强项与代价是一体的。** 自选网关、引擎独立部署、Office 和自定义工具适合异构场景；相应地，要覆盖供应商、能力、权限、持久化、版本组合。建议在引擎现有能力协商上记录有效模型、工具集版本、执行环境及证明结果的标识，优先覆盖常用组合，不要承诺任意组合完全等价。

**一个不能忽视的边界**：当前落盘代码有单文件 16 MiB、单会话 64 MiB/64 个文件及 24 小时清理条件，并保留 `partial` 字段；清理是按实现触发，不是精确到点删除。命令输出另有自己的输出存储和游标。要交给用户的文件必须走正式成果路径，不能把临时落盘路径当最终链接。[E·tool-output-spill.ts:110](../../../ai-agent-engine/src/core/agent-loop/tool-output-spill.ts#L110) [E·tool-output-spill.ts:148](../../../ai-agent-engine/src/core/agent-loop/tool-output-spill.ts#L148) [E·manager.ts:519](../../../ai-agent-engine/src/core/command-jobs/manager.ts#L519)

<a id="security"></a>

## 08　Windows 权限：分开看授权、隔离与证据

**两边都不是靠一个 sandbox 开关解决所有安全问题。** Codex 包内有 `command-runner`、sandbox setup/service、审批请求与自动审查事件；开源 Core 另可见审批、沙箱选择、拒绝后重试的协调代码。它们不能证明目标安装包中某个账号的默认策略、内核机制或最终网络可达性。附件 §7、§12；[K·orchestrator.rs:1](../../../codex/codex-rs/core/src/tools/orchestrator.rs#L1) [K·common.rs:2209](../../../codex/codex-rs/app-server-protocol/src/protocol/common.rs#L2209)。

| 层次 | Aether 有什么 | 真实边界 |
|---|---|---|
| 主工作台 | `sandbox:true`、`contextIsolation:true`、禁用 Node、主 frame 与 URL 校验。[A·index.ts:166](../../src/main/index.ts#L166) [A·ipc-security.ts:57](../../src/main/ipc-security.ts#L57) | 可信主界面的能力仍很宽，应按操作验参、校验工作区与实例，而不是依赖 CSP 一层。 |
| 连接来源 | Codex 主页面以 `default-src 'none'` 配有多类站点例外。Aether 主页面以 `'self'` 起步，`connect-src` 包括本机动态端口。[A·index.html:12](../../src/renderer/index.html#L12) | 对比具体资源类型和调用路径，不能凭第一条指令排安全高低。远端终端已有 main 代理，是否还需要所有本机端口应先盘点，不宜直接收紧。 |
| 身份凭据 | 账号凭据在支持条件下用系统安全存储，否则可仅在内存；远端实例令牌按目标区分，携带凭据的非受信 HTTP 有单独检查。[A·credential-store.ts:80](../../src/main/account/credential-store.ts#L80) [A·transport-trust.ts:32](../../src/main/account/transport-trust.ts#L32) [A·remote-token.ts:28](../../src/main/engine/remote-token.ts#L28) | 不能把实例凭据、账号身份、模型密钥和设备配对身份合并。仅查代码，未读取真实凭据。 |
| AI 策略 | 常规未指定时 `standard`，另有 `safe`、`full-access` 与受管身份限制；Guardian 默认关闭。[E·policy-engine.ts:57](../../../ai-agent-engine/src/security/policy-engine.ts#L57) [E·guardian-config.ts:33](../../../ai-agent-engine/src/security/guardian-config.ts#L33) | Guardian 可以审核符合条件的动作，不保证动作在 OS 隔离中执行。用户同意也不是隔离证明。 |
| 命令作业 | 策略可为一部分自动放行的命令配置只读隔离；该分支 `safe` 不允许无提示回退，`standard` 允许回退。[E·policy-engine.ts:144](../../../ai-agent-engine/src/security/policy-engine.ts#L144) [E·execute-command.ts:148](../../../ai-agent-engine/src/tools/cmd/execute-command.ts#L148) | 不能推广成“所有命令都会进沙箱”。需要隔离但不可用时可转人工确认；允许回退的作业会记录实际状态和原因。 |
| OS 执行 | Windows 路径有低完整性级别、AppContainer 和 PTY；另有 Linux、macOS 适配。[E·windows-sandbox-runner.ts:257](../../../ai-agent-engine/src/core/command-jobs/windows-sandbox-runner.ts#L257) [E·registry.ts:1](../../../ai-agent-engine/src/core/sandbox/registry.ts#L1) | 实机测试仅覆盖下列 Windows 样本。原生机制存在不代表调用方都要求启用它。 |
| 文件与扩展 | 文件工具、人工使用的 IDE、命令、MCP/扩展进程、浏览器和桌面操作有不同宿主。[E·tool-policy.ts:117](../../../ai-agent-engine/src/security/tool-policy.ts#L117) [E·extension-policy.ts:326](../../../ai-agent-engine/src/core/sandbox/extension-policy.ts#L326) | 一项命令受到限制，不能推出其他工具、子进程和外部服务受到同样约束。 |

**目录绑定并不自动构成隔离。** 引擎提供普通路径解析和强制工作区约束两类入口；安全模式、受管子工作区和一般模式的处理不同。判断某项操作的权限要看实际选用的入口及规范化后的路径，不能只看会话标题上的项目名。[E·manager.ts:333](../../../ai-agent-engine/src/workspace/manager.ts#L333) [E·manager.ts:373](../../../ai-agent-engine/src/workspace/manager.ts#L373)

<a id="badge"></a>

### 8.1　第三项发现：策略代理被标成“断网”

**显示函数实测，非真实出站实测。** 共享状态已区分 `networkMode` 与 `networkIsolated`。引擎和 Windows 适配器中，`proxy-only` 可以同时具有 `networkIsolated=true`，意思是直接联网受隔离，但仍可存在受策略控制的代理路径。命令卡目前只用布尔值拼网络文案。用 TypeScript 语法树提取现有 `sandboxBadgeInfo` 和机制名称表，原样传入四组状态：

| 合成输入 | 现有函数返回 | 建议表达 |
|---|---|---|
| `none`，隔离已实施 | 只读沙箱 · 断网 | 只读 · 禁止联网 |
| `proxy-only`，隔离已实施 | **只读沙箱 · 断网** | 只读 · 仅策略代理；允许范围另查策略 |
| `full`，网络未隔离 | 只读沙箱，提示中注明网络未隔离 | 只读 · 网络未隔离 |
| 请求隔离但 `enforced=false`，带回退原因 | 无此徽标 | 请求的隔离未生效，展示原因；与从未请求分开 |

这证明**状态到文案的信息丢失**，不证明某台机器成功连出了网络，也不是对沙箱实现失效的判断。应给历史缺字段保留“未知”状态，不反推为断网或完全放开。[A·command-job.ts:13](../../src/shared/command-job.ts#L13) [E·manager.ts:745](../../../ai-agent-engine/src/core/command-jobs/manager.ts#L745) [E·windows-adapter.ts:278](../../../ai-agent-engine/src/core/sandbox/windows-adapter.ts#L278) [E·policy-proxy.ts:310](../../../ai-agent-engine/src/core/sandbox/policy-proxy.ts#L310) [R·CommandJobCard.tsx:70](../../src/renderer/src/features/conversation/shared/CommandJobCard.tsx#L70) [R·CommandJobCard.tsx:367](../../src/renderer/src/features/conversation/shared/CommandJobCard.tsx#L367)

### 8.2　实际执行过哪些 Windows 检查

7 个原生 runner 用例通过：自检、缺失/不匹配处理、只读环境运行命令、与对照进程比较写入拒绝、隔离临时目录、取消后清理进程树、AppContainer ConPTY 与普通 PTY。另有 4 个代理策略测试通过。**未选**包含外部网络连接尝试的组合用例，因此不把选择性工作区写入、Git 保护与内核断网组合列为本轮已验证。没有运行 Codex 的原生程序，不能排出谁的 OS 隔离更强。[E·windows-sandbox-runner.test.ts:48](../../../ai-agent-engine/src/core/command-jobs/__tests__/windows-sandbox-runner.test.ts#L48) [E·windows-sandbox-runner.test.ts:254](../../../ai-agent-engine/src/core/command-jobs/__tests__/windows-sandbox-runner.test.ts#L254) [E·policy-proxy.test.ts:287](../../../ai-agent-engine/src/core/sandbox/__tests__/policy-proxy.test.ts#L287)

<a id="ecosystem"></a>

## 09　插件、浏览器、桌面操作与工作成果

### 同样叫“插件”，隔离对象可能完全不同

| 场景 | Codex 形态 | Aether 形态 | 选择建议 |
|---|---|---|---|
| 技能、工具与插件 | 安装、市场、技能发现和 MCP 工具调用分别存在。附件列出 browser、chrome、codex-app-tools、computer-use、deep-research、latex、plan、unified-computer-use、visualize 九项资源。D16 | 有插件开发、宿主贡献、工具注册、MCP 服务器筛选与能力调用。[E·registry-factory.ts:439](../../../ai-agent-engine/src/tools/registry-factory.ts#L439) [E·loader.ts:65](../../../ai-agent-engine/src/tools/mcp/loader.ts#L65) [R·ExtensionPage.tsx:103](../../src/renderer/src/features/extensions/ExtensionPage.tsx#L103) | 资源随包、已安装、获授权、当前模型能用要分别计数。不要按九个名字建九个空入口。 |
| 第三方交互界面 | 有受控来源、专用 preload、隔离 frame、初始化校验、MessagePort 与共享纹理路径。 | 独立 `aether-plugin-ui:` 文档，CSP 限制网络与嵌套 frame，沙箱 iframe 校验 `source` 与随机通道；流式确认和宿主权限另管。[A·plugin-ui.ts:4](../../src/shared/plugin-ui.ts#L4) [R·ExtensionPage.tsx:85](../../src/renderer/src/features/extensions/ExtensionPage.tsx#L85) [R·ExtensionPage.tsx:221](../../src/renderer/src/features/extensions/ExtensionPage.tsx#L221) [A·plugin-host.ts:22](../../src/main/plugin-host.ts#L22) | Aether 现有路径适合受控插件页面，不等价于通用远端 MCP App 容器。只有实际需要跨来源、高帧率嵌入时再评估共享纹理。 |
| 浏览器 Agent | 包内有内置浏览器、Chrome 和统一控制资源，不能据此推断每个账户都复用现有登录态。D15、D22 | 内置隔离的页面宿主、外部 Chrome/Edge 持久 profile 路径，浏览器桥向引擎注册客户端并核对会话。[A·service.ts:269](../../src/main/browser/service.ts#L269) [A·external-chrome.ts:131](../../src/main/browser/external-chrome.ts#L131) [A·browser-bridge.ts:123](../../src/main/browser-bridge.ts#L123) | 要让用户知道控制的是哪一个标签、哪个 profile、哪个机器；独立 profile 不等于默认接管日常浏览器。 |
| 桌面 CUA | `computer-use` 与统一控制组件说明存在工作流和宿主路径，启用情况未知。 | Windows 原生 helper 和工具真实存在，要求平台、开关与租户条件；安全模式拒绝桌面访问，标准模式区分读取与动作。[E·registry-factory.ts:204](../../../ai-agent-engine/src/tools/registry-factory.ts#L204) [E·guardrails.ts:248](../../../ai-agent-engine/src/tools/desktop/guardrails.ts#L248) [E·guardrails.ts:389](../../../ai-agent-engine/src/tools/desktop/guardrails.ts#L389) [E·guardrails.ts:464](../../../ai-agent-engine/src/tools/desktop/guardrails.ts#L464) | 不把“能控制网页”等同于“能操作整台电脑”。本轮未操作用户桌面或真实账号。 |
| 文档与多媒体 | 有文件编辑、图像结果、音频输入与实时会话的独立能力路径，附件还列出研究、可视化与排版类资源。D13、D21 | 原生 Office 创建与检查、PDF/表格等预览、会话画布、各类媒体模型配置与成果列表。[E·registry-factory.ts:337](../../../ai-agent-engine/src/tools/registry-factory.ts#L337) [R·DocumentPreview.tsx:140](../../src/renderer/src/features/documents/DocumentPreview.tsx#L140) [A·canvas-board-store.ts:55](../../src/main/canvas-board-store.ts#L55) [R·SessionArtifacts.tsx:61](../../src/renderer/src/features/artifacts/SessionArtifacts.tsx#L61) | 保留从制作到验收的一体流程；不将预览支持、模型可用、文件格式保真和实时对话互相替代。 |

**按需加载到底省了什么？** Codex 的桌面工具插件可以通过 MCP stdio 再经绑定管道回到宿主（附件 §8.2）。Aether 的 MCP 工具描述缺省为 `on-demand`，但加载器仍可先取得连接并列出工具。少发给模型的 schema 不等于少起一个服务器。插件实际调用还会检查版本、清单声明和授权，流式调用会复核权限。评估时分记服务器启动、工具发现、发送给模型的描述量和首次调用耗时，再决定是否延迟建连。[E·loader.ts:12](../../../ai-agent-engine/src/tools/mcp/loader.ts#L12) [E·loader.ts:104](../../../ai-agent-engine/src/tools/mcp/loader.ts#L104) [E·loader.ts:164](../../../ai-agent-engine/src/tools/mcp/loader.ts#L164) [E·capability-runtime.ts:114](../../../ai-agent-engine/src/plugins/capability-runtime.ts#L114) [E·capability-runtime.ts:135](../../../ai-agent-engine/src/plugins/capability-runtime.ts#L135)

### 最值得扩大的 Aether 资产：可核对的成果

Aether 的 `deliver_files` 会先暂存清单。桌面回执检查 `status=staged` 及已接受的文件，使用“已登记”，还可跳转成果；收尾阶段限制继续改动，最终读取路径再核对具体运行、尝试和清单。这个区分正好可以用来改进设备协同：**回执说清完成的是哪一步，证据指向具体对象。** [E·index.ts:28](../../../ai-agent-engine/src/tools/results/index.ts#L28) [R·DeliveryReceipt.tsx:7](../../src/renderer/src/features/conversation/shared/DeliveryReceipt.tsx#L7) [E·delivery-closeout.ts:25](../../../ai-agent-engine/src/core/agent-loop/delivery-closeout.ts#L25) [E·index.ts:1001](../../../ai-agent-engine/src/storage/results/index.ts#L1001)

例如“修缺陷并交付说明书”，建议结果区分三项：补丁指向基线和实际变更；验证指向测试命令、环境、退出码和未覆盖项；文档指向已登记且可重新打开的版本。允许“代码已修改，测试未通过，说明书已登记”同时成立。16 项收尾测试通过的是状态控制，不是对所有办公文件质量的背书。

<a id="remote"></a>

## 10　跨设备、自动化与交付后恢复

### 四种“远程”要分别验收

| 模式 | 什么发生了转移 | 权威状态在哪里 | 最容易误判的地方 |
|---|---|---|---|
| 连接远端 Engine | 计算与引擎管理的数据在指定服务器上；桌面仍有本机能力。 | 目标引擎、账号、工作区绑定及运行记录。[A·host.ts:446](../../src/main/engine/host.ts#L446) [A·protocol.ts:154](../../src/main/engine/protocol.ts#L154) | 远端只支持明确路由，不能无条件把本机绝对路径传过去。 |
| 导出/导入会话 | 导出清单允许的历史、元数据、部分资源及按选项选择的工作区。 | 包清单、导入事务、重新映射的目标会话。[A·session-portability.ts:229](../../src/main/engine/session-portability.ts#L229) [E·exporter.ts:671](../../../ai-agent-engine/src/portability/exporter.ts#L671) [E·importer.ts:1149](../../../ai-agent-engine/src/portability/importer.ts#L1149) | 导入时运行中或等待状态可被标记为中断，不是热迁移一个进程。 |
| Mesh 同步 / 接力 | 配对设备之间比较目录、同步会话，接力先取租约，之后可选发起执行。 | 目标端导入结果、租约与运行记录是不同凭据。[E·mesh-service.ts:513](../../../ai-agent-engine/src/mesh/mesh-service.ts#L513) [E·lease.ts:13](../../../ai-agent-engine/src/mesh/lease.ts#L13) | 租约与序号在内存中，不能据此承诺跨服务重启的全局单写。 |
| Mesh 远程委派 | 可选择节点、排队、启动远端运行并镜像事件。 | 目标端的具体执行器及其业务证据。[E·mesh-service.ts:566](../../../ai-agent-engine/src/mesh/mesh-service.ts#L566) [E·mesh-service.ts:658](../../../ai-agent-engine/src/mesh/mesh-service.ts#L658) | 当前默认执行器只证明受理。普通委派有允许无状态继续的路径，不能把共享工作区视为必然成功。 |

Codex 有本地、WSL、SSH、远程控制等适配与按 host 的线程目录。Aether 的远端 Engine 是独立服务模型，离线会话包又是另一种资产；**SSH 通道、私有部署、数据迁移、任务接力不是同一功能的四个名字。** 不因包内未找到相同格式就断言 Codex 不支持任何数据移动。D06、D18。

**Aether 的会话包值得继续投资。** 桌面按窗口记住所选导入文件，检查目标引擎，内嵌走本地路径、远端走二进制传输。引擎允许预检、覆盖或副本、目录重连或物化、按事务撤回；SQLite 提交与文件落盘有不同阶段，异常时尝试补偿。四项往返测试覆盖清单过滤、同会话覆盖回滚、跨目录重连/副本、加密包拒绝异常输入。不能据此承诺跨磁盘故障的绝对原子性，或导入后覆盖了用户新改动仍可无损恢复。[A·session-portability.ts:36](../../src/main/engine/session-portability.ts#L36) [A·session-portability.ts:424](../../src/main/engine/session-portability.ts#L424) [E·importer.ts:1430](../../../ai-agent-engine/src/portability/importer.ts#L1430) [E·importer.ts:1589](../../../ai-agent-engine/src/portability/importer.ts#L1589) [E·portability-roundtrip.test.ts:297](../../../ai-agent-engine/src/portability/__tests__/portability-roundtrip.test.ts#L297)

### “心跳”是任务归属还是通知规则？

- **Codex**：样本有恢复目标线程的心跳、创建新线程的本地 cron 和工作树执行选项。重启时有把进行中记录转待审或归档的逻辑，不等于崩溃后一定重跑一次。D12。
- **Aether**：任务目标有复用会话、独立会话和按原项目目录绑定三类；`on_alert` 是仅异常或有更新时通知的策略，不自动保证使用同一会话，更不自动分配新工作树。完整引擎有调度器，`cli-lite` 默认关闭；当前内部调度路径对回环地址、租户及认证有明确限制，不应宣传为任意远端账号都能无人值守。[R·automation-draft.ts:132](../../src/renderer/src/features/automations/automation-draft.ts#L132) [R·AutomationEditor.tsx:167](../../src/renderer/src/features/automations/AutomationEditor.tsx#L167) [E·server.ts:195](../../../ai-agent-engine/src/api/http/server.ts#L195) [E·cron-dispatch.ts:36](../../../ai-agent-engine/src/scheduler/cron-dispatch.ts#L36) [E·cron-dispatch.ts:125](../../../ai-agent-engine/src/scheduler/cron-dispatch.ts#L125)
- **建议**：创建时复用当前引擎能力判断，只显示可运行的选项。保存前明确“由谁调度、在哪个目录、断电是否错过、失败通知给谁”。优先实际跑通第 02 节的两种配置，再考虑后台任务数量和更多触发器。

<a id="performance"></a>

## 11　启动、响应、诊断和升级

**最有价值的 Codex 指标不是首 token。** 样本里本地首轮可用时间取“自己的消息已可见”和“输入器已就绪”两个信号中较晚者。另外能区分收到通知和片段实际可见。它回答的是“点发送后多久能继续工作”，不同于模型开始答复或全部结束。D20；本次复查见第 14 节。

Aether 有原生启动与崩溃记录、引擎心跳、资源监控和流路由统计。下一步用同一请求的匿名关联标识串起 `提交 → 本地回显 → 引擎接纳 → 首段可见 → 可再次输入 → 结果可打开`，另记“按停止 → 根运行已停 → 命令树退出”。记录时间、数量、错误类别和引擎版本即可，避免把提示正文、路径、凭据和工具输出放进性能日志。[A·native-diagnostics.ts:94](../../src/main/native-diagnostics.ts#L94) [A·supervisor.ts:626](../../src/main/utility/supervisor.ts#L626) [R·EngineResourceHealth.tsx:232](../../src/renderer/src/features/monitoring/EngineResourceHealth.tsx#L232)

**历史数据，不能当作双端跑分。** [12 月 24 日长会话报告](../codex-benchmark-2026-12-23/long-conversation.md#post-finish)在 Windows 真实 Electron、隔离 SQLite 与模拟完成事件下，比较了 Aether 两个构建。1 万轮、侧栏 1,000 个任务、运行中打开过再切回，点击到输入生效的中位数从 2,101 ms 到 148 ms；每组各 3 次。它支持“减少结束时的历史重读和额外进程有价值”，不代表当前构建稳定 P95，不是单键延迟，也不说明比 Codex 快。

**网络与诊断要逐条看数据去向。** 样本的账号字段、Sentry 和 OpenTelemetry 依赖证明存在相关代码，不能证明传输了哪些内容或启用了多少采样。Aether 主进程对引擎请求附加凭据时检查目标，原生崩溃报告明确 `uploadToServer: false`。后一句只适用于这条崩溃链路；远端引擎、模型网关、更新检查和插件请求仍应分别审查。建议为诊断导出提供内容预览，并明确哪些数据只留本机。附件 §9；[A·host.ts:257](../../src/main/engine/host.ts#L257) [A·native-diagnostics.ts:127](../../src/main/native-diagnostics.ts#L127)

| 下次同机实验 | 控制变量 | 记录什么 | 用来决定什么 |
|---|---|---|---|
| 冷启动、热启动、预热后首发 | 同一机器、相近工程、空白与大历史两组，分开首装 | 首内容、可输入、引擎就绪、自身消息可见、总进程工作集 | 是否延迟非首屏初始化。 |
| 持续输出时切换任务 | 同量事件、相同输出尺寸，分别放大单轮和历史轮数 | 可见延迟 P50/P95、输入、长任务、重复帧和丢失内容 | 优化解析、传输还是渲染。 |
| 大仓库 Git 刷新叠加流与搜索 | 空闲对照、只有 Git、只有流、两者叠加 | 主进程与 utility 事件循环、CPU、内存、停止反馈、队列积压 | 是否值得独立 Git/搜索进程。 |
| 断线、崩溃、重启 | 分别中断窗口、utility、网络、Engine；记录哪些尚在运行 | 重新可操作时间、重复写入数、重复审批数、结果可用性 | 区分 UI 恢复和实际执行恢复。 |
| 真实交付 | 相同任务与基线；同模型同权限能做到才并列，否则分组 | 盲验通过、人工干预、重试、总时间、可得的成本及失败原因 | 比较产品体验；不能把模型差异归给客户端。 |

计时从同一输入事件开始；预热后交替排序，保留每个原始值与错误。若不能给两边喂同样的流，就把 Aether 的内部压力实验与双端自然任务分开。附件中的 webview 展开字节数不是启动内存或网络传输量，源码行数也不是发行包体积。

**升级也会影响长任务。** Aether 已有升级前冻结新接纳、检查终端和队列、核对本机持有的实例与引擎空闲及数据兼容的路径。建议把审批中、队列状态未知、多个工作树、正在导入和非正常退出纳入升级演练。Codex 包内的 Core 复制与校验不能替代这类业务侧验收。[A·readiness.ts:16](../../src/main/updates/readiness.ts#L16) [A·readiness.ts:94](../../src/main/updates/readiness.ts#L94) [A·bundled-archive.ts:677](../../src/main/engine/bundled-archive.ts#L677)

<a id="roadmap"></a>

## 12　建议的实施顺序与停止条件

先修可复现的行为，再做面向并行任务的产品设计，最后按测量决定是否改变进程结构。以下是建议，不是本轮已实施的改动。

| 优先级 | 改动范围与最小方案 | 必须通过的验收 |
|---|---|---|
| **P0 · 委派完成语义** | Engine 的 Mesh 服务与调度器、桌面协同抽屉。无执行器返回不可执行或仅受理；真实运行产生关联 ID。 | 两种委派都覆盖未安装、真实成功、拒绝、失败与取消。必须核验指定答案或新产物；不能只断言 `completed`。 |
| **P0 · 自动化与 Agent 绑定** | 自动化编辑器、计划认领和聊天接纳共用服务端认可的有效配置；历史档位保留显式处理。 | Aether Code 在两种历史后端均能从保存走到终态；旧范围不再允许新建或直接启用，篡改请求仍拒绝，重启不重复运行。 |
| **P0 · 隔离可见性** | 复用已有作业字段，按生效模式、网络模式和回退原因展示；审批前说明将采用的限制。 | 禁网、仅代理、网络未隔离、回退、未知五种样本不混淆；原生拒绝、取消和 UI 文案交叉核对。 |
| **P1 · 子任务恢复** | 先修失真的夹具和测试收尾，再分清默认与实验路径；逐层开启能力，保持旧客户端回退。 | 多个子任务、延迟提交、重复回答、断线及重启后，父任务不提前宣称验收，结果版本一致，副作用不重复。 |
| **P1 · 任务工作副本** | 复用已有 Git 服务、会话绑定和成果页，增加副本归属、准备状态、差异基线与交回。 | 两任务和用户并改、准备失败、目录消失、未提交内容、重启后归档都有可恢复行为；不自动移除非托管目录。 |
| **P1 · 成果与验收** | 把现有变更、命令、测试、计划与文件登记按一次运行关联；允许部分成功。 | 删除原文件后验证已发布版本能否重开；尝试失败或已撤回时不展示旧的“成功”；缺证据明确标记。 |
| **P2 · 按需拆进程** | 先补提交到可用、通知到可见、取消到退出的指标。仅对确认存在争用的工作尝试隔离。 | 与原实现同机交替测试；若交互尾延迟、故障恢复没有收益，或常驻成本不合理，则不拆。 |

### 把改动放回同一条用户路径

不用让用户先学 `sessionId`、`rootRunId` 和 `attemptId`。**开始时**只问“在哪台设备、用当前目录还是独立副本”；**运行时**显示“等待哪一项授权、谁仍在执行”；**结束时**允许看到这样的结果：

> **已修改 3 个文件，验证未通过。** 在独立副本上运行了 12 项检查，1 项失败。说明书已登记，尚未交回原目录。
>
> 可选操作：查看失败项 · 对比原目录 · 打开说明书 · 保留副本

以上为设计示例，不是本轮测试数字。内部复用已有 ID，把执行目标、工作区基线、运行与尝试、实际权限、变更、验证和交付关联起来。老记录缺证据就显示“未记录”，不要从最新一次成功反填旧任务。这样同一条记录可以服务聊天卡片、成果页、自动化通知和重启后的历史。

**不建议列入近期计划**：为模仿对方而全量改 Rust、把所有接口重写成 WebSocket、复制 ChatGPT/Codex 两套产品壳、仅因为存在共享纹理就重做插件 UI、用全开实验开关换取功能对齐、以扩大权限消除 409。这些都不能直接修复本轮观察到的三处不一致。

<a id="validation"></a>

## 13　验证结果：哪些已经可靠，哪些仍未通过

**34 个测试文件，291 个实际执行的用例，另有 1 个明确未选。** 原始结果为 231 通过、60 失败。这里刻意重跑旧报告中所有出现过失败的 6 个引擎文件，不是随机抽样，不能计算项目质量评分。见[逐项记录与隔离对照](validation.csv)，包含原始结果、失败特征、旧报告同名用例与对照结果，不含真实会话或凭据。

| 原始批次 | 文件 | 通过 / 执行 | 观察范围 |
|---|---:|---:|---|
| A · 桌面专项 | 18 | **96 / 96** | 本地 RPC、ACK、沙箱边界、真实 Git 临时仓库、迁移桥、Mesh 状态、Guardian 展示、历史与回执。既有 mocks，也有实际管道、HTTP 和文件操作；不是整套 Electron UI 验收。 |
| E · 历史失败文件复测 | 6 | **76 / 132** | 同路径、套件、用例名与旧表一一匹配，74 条仍通过，56 条仍失败，2 条由失败转通过。 |
| E · 能力专项 | 9 | **52 / 56** | Mesh 13、迁移 4、RPC 5、子代理协议 5、交付收尾 16、工具落盘 5、策略代理 4 通过；Guardian 4 条在清理时报错。 |
| E · 原生 Windows runner | 1 | **7 / 7** | 另有 1 条含外网连接尝试的组合测试未选，不计入执行数。 |

### 旧报告的六个失败文件，现在怎样了？

| 测试文件 | 12 月 23 日通过数 | 本轮通过数 | 本轮失败信号，不直接等同根因 |
|---|---:|---:|---|
| `chat-recovery` | 20/22 | **22/22** | 原先失败的“重开已结束会话”和“精确游标补发”本轮均通过，不再把旧的两处失败列为当前阻断。 |
| `chat-ordered-publication` | 5/9 | 5/9 | 3 项在期望 0 次调用时已有 1 次，另 1 项期望 2 次、实际 4 次。属于受控发布时序测试，不能推出真实付费翻倍。 |
| `chat-async-subagents` | 11/31 | 11/31 | 20 项涉及上下文未取到、接纳摘要、子任务协调与预期正文等，不是 20 种独立线上故障。 |
| `chat-deferred-tool-resume` | 2/12 | 2/12 | 7 项首先遇到原工具档位不符；另有等待、结算及拒绝结果差异。 |
| `chat-production-admission` | 2/22 | 2/22 | 8 项续跑摘要、2 项接纳摘要、2 项自动化认领不符，另有 5 秒超时及其他输出差异。文件名并不代表全部用默认开关。 |
| `live-child-recovery` | 34/36 | 34/36 | 两个失败分别为对象差异和未读到 `toolEnd`，不足以断言用户数据丢失。 |

**怎么分配排查精力**：60 个原始失败中，20 个首先显示 409 类契约不符（续跑摘要 8、工具档位 7、接纳摘要 3、自动化认领 2），4 个是 Guardian 清理时的 `EPERM`，另 36 个首先表现为其他输出、状态、调用次数、超时等差异。这里按首个失败信号互斥归类，不按根因归类。先让请求与存档匹配，才能观察后续是否仍有执行问题。

### 两组控制变量实验，不覆盖原始结果

- **旧档位**：仅对三个测试模块的模拟档位字面值与对应模拟请求头做内存替换，`code → general`；未改产品代码、未删除断言。65 项由 **15 通过、50 失败**变为 **25 通过、40 失败**。原先通过的 15 项没有转为失败；多通过的 10 项均来自上述 20 个 409 信号，分别是 5 项原工具档位、5 项续跑摘要。异步子代理没有一项改变通过状态。新失败信号仍涉及工具不可用、未出现预期父任务答案等。说明既要处理旧夹具，也要继续查未解决的执行和结算问题。
- **Windows 清理**：Guardian 的 4 条原始报错都落在 `afterEach` 删除隔离目录的 `EPERM`。`closeDb()` 返回 Promise；仅在测试夹具内等待关闭，保持断言不变，独立对照变为 **4/4**。这支持清理时序解释，不能把原始批次改写成通过，也不说明所有 Guardian 行为均已验证。[E·guardian-stream-and-override.test.ts:71](../../../ai-agent-engine/src/security/__tests__/guardian-stream-and-override.test.ts#L71) [E·db.ts:222](../../../ai-agent-engine/src/storage/sqlite/db.ts#L222)

对照 69 项不重复加总。Mesh 双节点、自动化两档及徽标四种输入是额外诊断，不混入 Vitest 数字。原始用例明细按 `仓库 + 测试路径 + 套件 + 用例` 配对；相同名称并不意味着两次提交的源代码完全相同。

<a id="evidence"></a>

## 14　样本、源码定位与复查方式

### 版本边界

| 代号 | 分析对象 | 证据可以说明什么 |
|---|---|---|
| 附件 | 用户提供的《OpenAI Codex Windows 客户端实现拆解》，分析日期 2026-12-21。AppX `OpenAI.Codex_26.1215.5372.0_x64__2p2nqsd0c76g0`；内部版本 `26.1215.41732`，`prod`，build `45005`。 | 这份报告讨论固定样本，不代表其他版本、账户、平台或当前线上服务。附件里的原生程序哈希、整树计数与 REA 结果是原作者数据。 |
| D | `E:\rea\codex-src-26.1215.5372.0-clean`，结合[既有 D01–D22 附录](../codex-benchmark-2026-12-23/desktop-evidence.md)。 | 本轮只读核对关键 bundle、字节位置与 6 份指纹。能确认存在的分支；未运行目标客户端、未重新跑整树分析、未分析封闭原生实现或抓取登录流量。 |
| K | `D:\dev\codex\codex-rs`，`e22a98b11ee838bdd41c04d6ac397336e9df9f69`。 | 单独的开源实现快照，适合解释协议和实现取舍。不能证明它编译出了 D 中的二进制，也不补写附件未知的服务端策略。 |
| A / R | `D:\dev\aether-code`，分支 `dev`，包 1.2.5，基准 `fd8e2d7cac22b7e002c547d172f3fc1a344752a5`；R 是 `src/renderer/src`。 | 桌面宿主、渲染层、跨进程契约与定向测试。旧报告基准 `399fb2ee575a`。 |
| E | `D:\dev\ai-agent-engine`，分支 `v2.0.0`，包 2.2.5，基准 `18db4dc66dd78ce0b9f1a9c4e7522c1da01c3ccf`。 | 运行时、路由、存储、权限、工具和测试。旧报告基准 `d4c1959eb3bb`。未核对某台已安装 Aether 内置归档是否正是此提交。 |

调研期间有并行开发，桌面工作树出现启动、终端、设置和自动化等修改。源码结论与测试数字分别对应当时读到和执行的版本，不把失败归因于某个提交。源码链接按三个仓库同级放置生成；`#L` 后为定位行号，浏览器未跳行时可按文件名和符号查找。单独转发报告仍可阅读正文，打开跨仓源码须有对应仓库。**本轮仅新增内部对标资料，没有修复或修改产品逻辑、公开 API 和测试断言。**

### Windows 包的直接复查位置

`package.json` 第 5、7、382–387 行可查版本、入口和构建字段。下表除最后一行外，文件相对于 `.vite/build/`。`@` 是原始文件内从 0 开始的**字节偏移**，用于在该样本附近定位上下文，不是调用次数、源码行或字符序号。

| 文件 | 标识或邻近片段 | 支持的结论与限制 |
|---|---|---|
| `early-bootstrap-134-333fe1a914b3e06c.js` | `app-data.js` @5129140，`app-server-host.js` @5129252，`utilityProcess.fork` @5129369，`codex_desktop:connect-app-server-manager` @4971086。 | 服务角色和连接处理存在。不能推断启动后始终有三个常驻进程。 |
| 同一 bootstrap 分块 | `setOwnerThread` @860748，`[worktree-create] setup-failed` @3210672，`skip-pinned-thread-metadata-unavailable` @3232094，`first_content_visible` @4113434。 | 看得到工作树归属、失败与保护条件，另有首内容信号。不是成功恢复或首屏耗时实测。 |
| `app-server-host.js` | `stdoutSliceMessages>=200` @1618485，`stdoutSliceStartedAt>=8` @1618527，`stdio_transport_spawned` @1619711，`app-server-control.sock` @1622531。 | 标准输出按条数或耗时分片让出；此处控制 socket 有非 Windows 判断。不能把 8 ms 当端到端速度。 |
| 同一 Host 文件 | `windows_core_runtime_component_resolved` @1643408，`optOutNotificationMethods` @2127493，`/v2/threads/` @2236837。 | Windows 运行时解析、通知选择和 HTTP 读路径各有分支。 |
| `preload.js`、`sandbox-preload.js` | 前者 `acknowledgeChunkedMessage` @58388、`connectGitWorker` @59134；后者 `codex-sandbox:` @114720、受控来源 @114841、`codex-shared-texture-create` @115865。 | 主窗口桥与隔离页面桥不是同一授权面。 |
| `worker.js`、`sqlite-writer.js` | 前者 `worktree add --detach` 参数 @435040、`restore-worktree` @587329；后者 `local_thread_catalog` @205387、`automation_runs` @211460、`CREATE TABLE thread_turn_summaries` @721518。 | 能定位 Git 操作和存储用途；不能据此推出所有工作树均受管，或所有历史都只存于一个库。 |
| `webview/assets/async/749749.f56c6e8c76.js` | `/f/conversation/prepare` @3805461、`conversation_execution_target` @3812868、`/f/conversation/resume` @3820534、`/f/conversation/ws` @4441039；`response_update_to_visible_fragments` @7814883、`Math.max(d.own_message_visible,d.composer_ready)` @7819729、`first_turn_send_to_local_thread_usable` @7819878。 | 分开识别对话目标、传输与界面可用性。不能推出每个账号的路由或实际耗时。 |

复算 `package.json`、`.vite/build/early-bootstrap.js`、`.vite/build/preload.js`、`.vite/build/app-server-host.js`、`webview/index.html` 和上表 webview 分块的 SHA-256，与[旧附录末尾指纹](../codex-benchmark-2026-12-23/desktop-evidence.md)一致。入口 `early-bootstrap.js` 与上表大分块不是同一个文件；旧表的第七项重建清单不在本轮六项内。以上只确定抽查文件一致，不代表整套安装包已经验签。

### 如何复查 Aether

1. **原始测试**：Windows、Node.js 24.22.3；桌面 Vitest 5.1.2，引擎 Vitest 2.1.9。从[逐条记录](validation.csv)按“仓库、复核批次”分组，对“测试路径”去重。在对应仓库用已安装的 Vitest 和原有配置分批运行。为每次复查新建已忽略的 `.e2e-tmp/<任务名>/`，将 `TEMP`、`TMP`、`TMPDIR`、报告和日志指向其中，保留引擎现有测试数据库隔离。勿使用真实配置与用户数据库。
2. **筛选**：引擎使用 `--minWorkers=1 --maxWorkers=1`。Windows 原生批次单独运行，按名称只选 CSV 中实际执行的 7 项；不得将 `enforces selective workspace-write` 开头且含外部联网尝试的组合测试计入。Windows、原生 helper 或 PTY 不具备时记“未测”，不能当通过。
3. **对照实验**：保持原文件及断言不变。单独一批只把三个测试模块中的模拟 `toolProfile` 和 `x-aether-tool-profile` 字面值由 `code` 换为 `general`；Guardian 仅对 `beforeEach`、`afterEach` 的 `closeDb()` 等待完成。用原始记录为分母，不把对照覆盖回去。
4. **委派探针**：两节点使用各自的空身份目录，`127.0.0.1` 随机端口、禁用发现与中继、显式 `dispatch` 配对，不设置自定义执行器，`workspaceMode: none`。分别用新会话 ID 发送 `Return only the integer result of 17*23.`，按 `runId` 核对双方状态、事件和 `outputText.trim() === '391'`，不能只看终态。
5. **自动化与文案探针**：空 SQLite、默认租户、独立会话、相同任务内容；固定调度时间，依次执行 `claimDue → cronDispatchHeaders / cronDispatchBody → getRequestToolProfile → validateAutomationAdmission`，对照原档位和解析后档位。文案按第 08 节四组输入调用现有函数，不连接网络。

对本轮没有覆盖的问题，最有信息量的下一次实验是：在可合法使用的同版本客户端上，让两端分别完成同一临时仓库的并行修改、审批中断、断线恢复与补丁交回。用原目录是否保持不变、补丁能否独立复验、重复副作用次数、输入恢复时间作为共同标准，而不是再统计一轮接口名。
