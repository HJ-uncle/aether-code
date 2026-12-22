# Aether 对标官方 Codex 差距路线图

> 基于 2026-12-21 的 Aether 客户端、ai-agent-engine 和官方 Codex Windows 客户端静态对标。路线图只建议改进方向，不代表本次已经修改产品代码。

## 1. 路线图原则

1. 先做安全和执行边界，再做插件数量和 UI 扩展。
2. 不推翻现有 /api/v1、SSE、RootRunStore、admission receipt 和恢复体系；新增兼容层。
3. canonical event model 只能有一份，所有 transport/UI 都做 projection。
4. policy engine 只负责决策；runner/sandbox 负责强制；audit receipt 负责证明。
5. 每个阶段都要有可执行的验收 gate，不能只以“代码已提交”作为完成标准。

## 2. 优先级总览

| 优先级 | 主题 | 时间目标 | 结果 |
|---|---|---|---|
| P0 | OS runner/sandbox、签名、逃逸测试、取消和资源回收 | 0–90 天 | 高风险命令具备宿主级边界，发行包可证明来源和完整性。 |
| P1 | utility process、canonical event、app-server adapter、MCP supervisor | 31–180 天 | 桌面宿主与协议开始接近 Codex 的服务化结构。 |
| P1 | 子代理 worktree、恢复 conformance、性能基线 | 0–180 天 | 长任务、多 Agent、断网/崩溃恢复可量化。 |
| P2 | MCP App frame、Chrome/CUA、LaTeX/研究/visualize | 90–365 天 | 扩展生态和多媒体/研究工作流补齐。 |
| P2 | host registry、企业/云端、同步和发布治理 | 180–365 天 | 支持更多远端 Engine、版本演进和企业部署。 |

## 3. 0–30 天：建立安全底线和可量化基线

### 3.1 W0-1：执行威胁模型与高危能力清单

**动作**

- 以 command、terminal、MCP、plugin、browser、subagent、Office/文件写入为对象画出数据流和权限流。
- 对 safe/standard/full-access 明确列出：允许什么、询问什么、拒绝什么、由谁强制、是否可绕过。
- 标记所有 Node child process、renderer Worker、Git supervisor、MCP server、浏览器 session 和临时文件目录。
- 把 full-access 定义为业务审批策略，不再让文档或 UI 暗示它等价于 OS 沙盒。

**验收**

- 形成 threat model、asset inventory、trust boundary、attack tree。
- 每个高危工具都有 policy owner、runner owner、audit event 和 kill/cleanup owner。
- 安全文档明确应用层防护和 OS 层防护的区别。

### 3.2 W0-2：协议和能力握手

**动作**

- 扩展 /meta/launchContract，增加：protocol versions、capability IDs、limits、transport、supported event schemas、required/optional features。
- 给客户端、Engine、插件、MCP、远端服务建立统一 capability snapshot。
- 为现有 Aether API 生成兼容矩阵，不再只依赖 protocolVersion=1。

**验收**

- 新客户端连接旧 Engine：能显示缺失能力并安全降级。
- 旧客户端连接新 Engine：不因新增字段崩溃。
- 不满足必需 capability 时，请求在 admission 前拒绝，不能执行到一半才失败。

### 3.3 W0-3：性能/可靠性基线

**动作**

- 在 .e2e-tmp 以外不写产物；建立跨仓库 perf harness 和故障注入 fixture。
- 记录 cold start、warm start、time-to-interactive、admission latency、first token、stream throughput、cancel latency、memory、CPU、disk growth。
- 固定 3 类工作负载：短问答、代码修改、长任务/多工具/多 Agent。

**验收**

- 有 p50/p95/p99 基线和硬件/模型/仓库/网络说明。
- 每个指标都有目标值、当前值、采样窗口和已知偏差。
- CI 或本地 release checklist 能复跑同一场景。

## 4. 31–90 天：完成 P0 执行边界

### 4.1 W1-1：Windows command runner

**目标**

将命令执行从“Node 进程调用 + policy”升级为“canonical argv + capability token + 独立 runner”。

**建议组成**

- runner executable/service：只接收结构化 argv，不接收任意 shell 字符串作为默认接口。
- process tree owner：记录 root pid、子进程、job object、退出、超时、取消和孤儿检测。
- path capability：只发放 canonical workspace paths，不能由命令自行扩大范围。
- network capability：默认拒绝或通过受控代理；把 DNS/redirect/私网检查放在可强制的位置。
- audit receipt：命令、参数 hash、身份、workspace、policy decision、实际退出结果。

**验收**

- 关闭 UI、杀死主进程、杀死 Engine 后，runner 能回收或明确记录孤儿进程。
- cmd、PowerShell、bash、wsl、npm、Python、Git 等常见解释器有针对性测试。
- 通过 path traversal、junction/symlink、UNC、device path、shell metacharacter、环境变量注入测试。
- runner 失败不会被 UI 重试逻辑重复执行原副作用。

### 4.2 W1-2：OS sandbox/service

**Windows 优先**

- 评估低权限 token、job object、ACL、AppContainer/Windows Sandbox 或受控容器组合。
- 把 sandbox setup、runtime component、签名和版本绑定纳入安装/升级流程。
- 将文件、命令、网络和 process boundary 的证明写入诊断结果。

**非 Windows**

- 抽象为 runner interface，允许 macOS/Linux 使用沙盒/容器实现，但不把跨平台行为写成同一安全承诺。

**验收**

- 逃逸测试能够证明 workspace 外访问、私网访问、父进程信任提升和进程树逃逸的结果。
- 失败时 UI 告诉用户“未启用宿主沙盒”而不是静默降级为 full access。

### 4.3 W1-3：供应链和发行 gate

**动作**

- 生成 runtime component manifest：文件、版本、来源、SHA-256、签名、ABI、最小 OS。
- 将 Engine runtime、runner、sandbox、Git supervisor、rg、Node、原生模块纳入同一清单。
- 生成 SBOM、license report、漏洞扫描结果和构建 provenance。
- 升级采用 stage → verify → atomic rename → health/meta/capability check → rollback。

**验收**

- 替换任意 runtime binary、修改 hash、混用旧 runner 都会被拒绝。
- 安装包/解包目录/升级后目录都能独立验签。
- 中断下载、解包、迁移、重启不会留下半可用 runtime。

## 5. 31–120 天：统一协议和事件模型

### 5.1 canonical thread/turn/item model

**目标**

不要求 Aether 内部马上重命名 session/run；增加稳定 facade：

- thread：映射 Aether session；
- turn：映射 root run/turn/attempt 的用户可见执行；
- item：映射 assistant text、reasoning、tool call/result、file change、process、approval、MCP、plan、usage；
- process：映射 command job/PTY/background process；
- serverRequest：映射 approval、ask_user、option picker、MCP elicitation。

**验收**

- 同一执行可通过现有 HTTP/SSE 和新 event facade 重放成一致 UI。
- 每个 item 有稳定 ID、parent/child、start/completed/failed/cancelled 状态。
- 旧 projection 与 canonical event 的差异可审计，而不是隐式丢字段。

### 5.2 app-server adapter

**阶段 1**：Engine 内部提供 WebSocket/JSON-RPC endpoint。  
**阶段 2**：支持 stdio host，用于桌面本机和 CLI。  
**阶段 3**：preload/main 以 MessagePort 连接本机 app-server host，HTTP/SSE 继续作为远端/兼容传输。

**验收**

- thread start/resume/fork/stop、turn start/interrupt/steer、item stream、approval、process stdin/resize、MCP tool/event 有协议回放测试。
- 断线后 last cursor/snapshot/resume 结果和 SSE 结果一致。
- JSON-RPC 错误、取消、超时、版本协商和未知方法行为有固定 golden files。

## 6. 60–180 天：桌面 utility 化和持久化隔离

### 6.1 utility process registry

新增角色：

1. App Server Host：只管理 Engine/app-server 连接和事件转发。
2. App Data Host：SQLite writer、thread catalog、history search、document search。
3. Git Host：Git 操作、仓库 lease、diff/status/clone。
4. Document Host：Office/PDF/preview/render，限制内存和并发。
5. Browser/MCP Host：浏览器和隔离插件 surface，不能直接污染主工作台。

**验收**

- 每个 utility 有 serviceName、entry、health、parent port、shutdown、crash recovery 和诊断字段。
- utility 崩溃不会导致 renderer 和其他服务一起退出。
- service 重新连接后不会重复发送或重放非幂等操作。

### 6.2 App Data Host

- 将 renderer cache、main cache、Engine projection、SQLite/JSONL/blob 的 source-of-truth 写成显式文档。
- SQLite writer/catalog/search 从 Engine/main 的大进程中隔离。
- 统一 schema migration manifest、backup、reconcile、backfill 和 disk retention。

**验收**

- kill -9 writer、搜索 worker、Engine、main 后，历史、run、附件、索引都能恢复或明确损坏范围。
- 数据库写入、事件游标和 UI projection 有 revision/cursor 一致性证明。

## 7. 90–240 天：插件、MCP 和多 Agent

### 7.1 MCP supervisor

- 每个 MCP server 有独立进程/连接 owner、health、restart backoff、credential scope、resource limits。
- tool call、notification、error、elicitation、cancel、approval 映射到 canonical events。
- 插件/Skill/远端 MCP 不再共用模糊的“工具已注册”信号。

### 7.2 MCP App sandbox frame

- 独立 origin/CSP、sandbox preload、MessagePort、capability token。
- 宿主 UI 不把任意第三方页面放进拥有主应用能力的 renderer。
- 评估 OffscreenCanvas/VideoFrame/shared texture，先解决隔离和生命周期，再优化零拷贝。

### 7.3 子代理 worktree 和权限

- implementer child 默认独立 worktree 或明确的写入 lease。
- reviewer/researcher 默认只读 registry。
- 父子代理之间只通过 typed handoff、evidence、result receipt 通信。
- 取消父任务时，子代理、命令、MCP、浏览器和临时 worktree 一起回收。

**验收**

- 两个 child 并发修改同一仓库不会静默互相污染。
- child 失败/取消/崩溃后，不会阻塞 parent 或留下不可见进程。
- 每个 child 的 usage、文件 change、工具和最终结果可归因到 parent run。

## 8. 180–365 天：功能补齐与企业化

### 8.1 插件能力

以独立 signed bundles 补齐：

- Chrome bridge：显式用户授权、cookie/tab scope、extension host、可撤销连接。
- unified CUA：浏览器/桌面控制的确认、截图、动作预算和安全文档。
- LaTeX：编译器探测、编译、诊断、多文件和输出资产。
- deep research：计划、来源、证据、引用、报告 manifest、DOCX 交付。
- visualize：交互图表、地图、3D/模拟、资源和 surface 生命周期。

### 8.2 远端 Engine host registry

- 远端 Engine 不再只靠手工 URL；引入 host profile、健康、capability、账号身份、workspace binding、证书和版本。
- 支持多环境、代理、证书信任、灰度、回滚和租户策略。
- UI 只展示服务明确声明的能力，不展示“看似可用但运行时才失败”的入口。

### 8.3 企业/云端

- 将 tenant/account/RBAC/usage/quota/retention/audit 与桌面 capability 显式绑定。
- 支持组织策略下发、插件 allowlist、模型 allowlist、网络 egress policy 和数据留存策略。
- 形成 support bundle：脱敏日志、run timeline、protocol trace、runtime manifest、health history。

## 9. 每阶段必须执行的验证矩阵

| 类别 | 最小场景 |
|---|---|
| 正常执行 | 短问答、代码修改、文件写入、Git diff、终端、浏览器、Office、子代理。 |
| 权限 | safe/standard/full-access、审批、拒绝、过期、自动审批、撤权。 |
| 网络 | 断网、恢复、429、5xx、DNS rebinding、重定向、TLS 错误、代理。 |
| 进程 | renderer/main/Engine/runner/MCP/Git/PTY/utility kill -9、孤儿进程、重连。 |
| 数据 | DB lock、migration 中断、索引损坏、附件大文件、磁盘空间不足。 |
| 并发 | 多 session、多 child、多个 tool batch、Cron 与前台任务竞争。 |
| 兼容 | 新/旧 client 与 Engine、SSE/WS/JSON-RPC、插件版本、迁移和回滚。 |
| 安全 | shell 注入、路径穿越、符号链接、zip bomb、恶意 README/网页/Office/MCP。 |
| 性能 | cold/warm start、first token、stream throughput、large output、cancel latency、1 小时 soak。 |

## 10. “完成”定义

对标 Codex 的工作不能用“页面出现”作为完成标准。每个能力至少要同时满足：

1. **入口**：用户能看到并操作；
2. **契约**：client/engine/plugin 有稳定 schema/version；
3. **执行**：真实工具/进程/模型路径可达；
4. **边界**：权限、路径、网络、租户和凭据受到约束；
5. **状态**：运行中、等待、失败、取消、恢复、重启都有终态；
6. **证据**：日志、audit、receipt、artifact 或 protocol trace 能证明结果；
7. **测试**：正常、拒绝、失败恢复、并发和升级至少有一条自动化验证。

只有 UI 入口而 Engine 不支持、只有 Engine 能力而客户端未接入、只在 mock 中通过、或者静态分析未确认的能力，都必须在矩阵中标为 partial/unknown，而不是 parity。
