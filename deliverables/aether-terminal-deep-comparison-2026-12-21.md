# Aether 客户端与 ai-agent-engine 终端系统深度对比报告

**报告日期：2026-12-21**  
**对比范围：**

- 客户端：`D:\dev\aether-code`
- 引擎：`D:\dev\ai-agent-engine`
- 外部参考：新版官方 Codex Windows 客户端 `OpenAI.Codex_26.1215.5372.0` 的静态拆解证据

> 本报告把“终端”拆成三条不能混为一谈的执行路径：
>
> 1. **用户交互终端**：xterm + PTY，用户直接输入命令；
> 2. **远程交互终端**：客户端通过 REST/WebSocket 操作引擎上的 PTY；
> 3. **Agent 命令执行**：模型通过 `execute-command` / command jobs 启动非 PTY 子进程，并由引擎负责策略、状态、输出和取消。
>
> 这是本次分析最重要的结论：Aether 的 UI 终端体验和 Engine 的 Agent 命令执行并不是同一个 runtime。若不分层评估，容易把“用户终端可用”误判成“Agent 执行边界已经安全”。

---

## 0. 结论先行

### 0.1 总体判断

| 维度 | Aether 客户端 | ai-agent-engine | 判断 |
|---|---|---|---|
| 用户交互体验 | 强 | 不是主要职责 | Aether 客户端明显更完整 |
| 远程 PTY 链路 | 已形成闭环 | 认证、工作区绑定、生命周期较强 | 已达到产品级，但仍是内存型、无 replay |
| Agent 命令执行 | 主要负责展示 | 具备 policy、durable job、输出分页、恢复和 kill tree | Engine 是真正的执行权威 |
| 默认远程安全 | 本地用户 shell 是宿主权限；远端由 Engine 限制 | restricted-files 默认拒绝外部进程 | Engine 的默认安全姿态更强 |
| 真正 OS 隔离 | 客户端没有 | Docker 模式有容器隔离，restricted-files 不是 OS sandbox | 仍不等价于官方 Codex Windows Sandbox |
| 协议标准化 | IPC + HTTP + WebSocket 三套局部语义 | HTTP/WebSocket + command-job API | 缺少统一 PTY/Process canonical protocol |
| 输出恢复 | xterm 内存 scrollback；远端断线后无历史补发 | Agent job 输出可持久化分页；交互 PTY 无 replay | Agent 命令强，交互 PTY 弱 |

### 0.2 一句话结论

> **Aether 的“终端产品体验”已经成熟，Engine 的“受限执行和 Agent 命令治理”也已经有较深基础；真正的差距集中在交互 PTY 的持久化协议、独立进程宿主、统一 command runner、Windows OS 级隔离和跨客户端能力协商。**

### 0.3 最严重的差距

1. **客户端本地终端是完整宿主 shell**：`src/main/terminal/pty-service.ts` 直接在 Electron main 中启动 `pwsh` / `powershell` / `/bin/bash`，没有 Agent 级 sandbox 语义。这对“用户终端”是合理的，但不能作为模型执行边界。
2. **Engine restricted-files shell 不是 OS 级沙箱**：它通过 Node 内置 API 做受限文件视图，并明确禁止启动子进程；但它与 Engine 共享同一 OS 进程权限，不能抵御运行时本身被攻破的情况。
3. **Engine Docker 模式是当前最强边界**：默认无网络、只读根文件系统、非 root、cap-drop、no-new-privileges、pids/memory/cpu/nofile 限制；但它是 Linux container/shared-kernel，不是 Windows token/job/AppContainer 级隔离。
4. **交互 PTY 没有可恢复输出日志**：断线重连只恢复“后续输出”，丢失断线期间的内容；没有 sequence、cursor、ack、replay 或 snapshot。
5. **客户端与 Engine 的 terminal protocol 没有版本和能力握手**：消息只是 `input`、`resize`、`kill`、`output`、`exit`、`error`，没有 schema version、request id、server capability、resume token。
6. **Aether Engine 已经为 Agent command jobs 做了更强的生命周期实现**：SQLite durable snapshot、output cursor/offset、cancel/restart、workspace epoch、source-change receipt、process-tree kill；这部分不应重新退化成 PTY-only 模型。

---

## 1. 证据范围与限制

### 1.1 直接检查的 Aether 文件

- `src/main/terminal/pty-service.ts`
- `src/main/terminal/pty-lifecycle.ts`
- `src/main/terminal/remote-terminal.ts`
- `src/main/ipc.ts`：terminal IPC handler
- `src/preload/index.ts`：terminal contextBridge
- `src/shared/ipc.ts`：terminal contract
- `src/renderer/src/features/terminal/terminal-store.ts`
- `src/renderer/src/features/terminal/TerminalView.tsx`
- `src/renderer/src/features/terminal/TerminalPanel.tsx`
- `src/renderer/src/features/terminal/terminal-output.ts`
- `src/renderer/src/core/engine/command-job-state.ts`
- `src/renderer/src/core/engine/command-job-store.ts`

### 1.2 直接检查的 Engine 文件

- `src/api/http/routes/terminal.ts`
- `src/terminal/index.ts`
- `src/terminal/workspace-shell.mjs`
- `src/runtime/workspace-runtime.ts`
- `src/runtime/dependency-patches.ts`
- `src/core/command-jobs/manager.ts`
- `src/core/command-jobs/process-tree.ts`
- `src/core/command-jobs/launch-plan.ts`
- `src/core/command-jobs/types.ts`
- `src/tools/cmd/execute-command.ts`
- `src/api/http/routes/command-jobs.ts`
- `src/terminal/__tests__/boundary.test.ts`
- `src/terminal/__tests__/workspace-shell-contract.test.ts`
- `src/terminal/__tests__/workspace-shell-format.test.ts`

### 1.3 官方 Codex 的证据边界

新版 Codex 静态报告确认了下列资源/字符串/边界：

- `codex-command-runner.exe`
- `codex-windows-sandbox-service.exe`
- `codex-windows-sandbox-setup.exe`
- `node-pty`、`conpty.node`
- `process/resizePty`、`process/writeStdin`、`process/outputDelta`
- app-server-host、stdio、WebSocket/JSON-RPC
- `thread / turn / item / process / serverRequest` 事件模型

但本报告不把以下内容写成已确认的运行时事实：

- `codex.exe` 内部 Rust Agent loop 的具体实现；
- Windows sandbox 的真实 token、Job Object、ACL、AppContainer 细节；
- 当前账户 feature gate、默认 approval policy；
- 官方 PTY 是否对所有路径启用持久化 replay。

这些仅作为静态架构参考。

---

## 2. 三条终端执行路径

### 2.1 Aether 本地用户终端

```text
Renderer xterm
    │ contextBridge: terminal.create/write/resize/dispose
    ▼
Electron main IPC
    │ src/main/ipc.ts
    ▼
node-pty in Electron main
    ├─ Windows: pwsh.exe / powershell.exe -NoLogo
    └─ POSIX: $SHELL /bin/bash --login
    ▼
宿主 OS 用户 shell
```

关键实现：

- `pty-service.ts:130-166` 创建 PTY；
- Windows 优先选择 PATH 中的 `pwsh.exe`；没有时选择系统 Windows PowerShell；
- 环境继承 `process.env`，再叠加 `localToolchainEnvironment('terminal')`；
- `cwd` 由客户端传入，主进程本地路径没有复用 Engine 的 workspace binding guard；
- `PtyLifecycle` 负责 kill、等待 exit、临时 PowerShell profile 清理和 cleanup error；
- 应用退出时 `disposeAllTerminals()` 统一回收。

**定位：** 这是“用户的本机终端”，不是“Agent 受控命令 runner”。

### 2.2 Aether 远程交互终端

```text
Renderer xterm
    │ named IPC
    ▼
Electron main RemoteTerminalService
    ├─ POST /api/v1/terminal/create
    ├─ GET  /api/v1/terminal/ws/:id
    └─ DELETE /api/v1/terminal/:id
             │ authenticated headers
             ▼
Fastify Engine terminal route
             ▼
TerminalManager
             ├─ restricted-files → workspace-shell.mjs
             └─ docker → docker container + bash + ConPTY
```

客户端端点绑定由 `remote-terminal.ts` 保存：

- `snapshot`、认证 headers、AbortSignal 一起绑定；
- 引擎目标变化时拒绝继续写入；
- WebSocket 断开只标记 `disconnected`，服务端 PTY 保持存活；
- 手动恢复重新建立 WebSocket；
- 删除操作保留旧 endpoint/credential，避免账号切换后误删另一租户的 PTY。

服务端 route 的重要保护：

- tenant/user ownership；
- workspace binding epoch；
- 5 秒账户复核；
- 1 秒 workspace binding 复核；
- 单 PTY 最多 4 个 socket；
- 单 frame 256 KiB；pending command 队列最多 64 条/1 MiB；
- WebSocket `bufferedAmount >= 4 MiB` 时关闭连接，避免无限积压；
- 输入、resize、kill 按队列顺序经过异步授权检查。

### 2.3 Engine Agent command jobs

```text
Agent execute-command tool
    │ policy + workspace admission
    ▼
CommandJobManager
    ├─ SQLite command_jobs / command_job_output
    ├─ child_process.spawn(shell:false)
    ├─ stdout/stderr StringDecoder
    ├─ output cursor / cursorOffset / tail
    ├─ timeout / AbortSignal / cancel
    ├─ process-tree kill
    └─ file-change observer / source-change receipt
```

这条路径不是 PTY：

- 默认 `stdio[0] = ignore`；只有 `interactive=true` 才打开 stdin pipe；
- Windows 通过 `createCommandLaunchPlan` 处理 `.cmd/.bat`、cmd builtin、argv quoting；
- Linux 使用 detached process group；
- Windows 使用 `taskkill /PID /T /F`，并在 leader 已退出时用 PID + creation time 构建后代树，避免 PID reuse 误杀；
- 输出和状态落库，重启后把 running/cancelling 标成 `interrupted`，不会假装进程仍然可恢复。

---

## 3. 组件级盘点

| 组件 | 所在端 | 运行位置 | 主要职责 | 是否持久化 |
|---|---|---|---|---|
| xterm `Terminal` | Aether Client | renderer | ANSI 渲染、滚动缓冲、选择复制、焦点和键盘 | 否，内存对象 |
| `pty-service` | Aether Client | Electron main | 本地 node-pty 会话 | 否 |
| `RemoteTerminalService` | Aether Client | Electron main | 远程 PTY create/ws/delete/reconnect | 否 |
| preload terminal bridge | Aether Client | preload | 具名 IPC API 和事件订阅 | 否 |
| `terminalRoutes` | Engine | Fastify | REST/WebSocket 远程终端协议 | 否 |
| `TerminalManager` | Engine | Engine 进程 | PTY session、owner、cleanup、exit | 否 |
| `workspace-shell.mjs` | Engine | PTY 子进程 | 无外部进程的受限文件终端 | 否 |
| `WorkspaceRuntime` | Engine | Engine | Docker/host/restricted runtime 选择 | 配置级 |
| `CommandJobManager` | Engine | Engine + SQLite | Agent 命令生命周期、输出、恢复 | 是 |
| `process-tree.ts` | Engine | Engine | 子进程树停止和 PID reuse 防护 | 否 |
| `codex-command-runner.exe` | 官方 Codex | 独立 Windows helper | 静态证据显示的命令执行辅助边界 | 未确认 |
| `codex-windows-sandbox-service.exe` | 官方 Codex | 独立 Windows helper/service | 静态证据显示的 Windows sandbox 边界 | 未确认 |

---

## 4. 客户端终端深度分析

### 4.1 UI/UX：Aether 的强项

#### 多会话与标签生命周期

`terminal-store.ts` 把 xterm 实例和会话绑定，而不是和 React view 绑定：

- tab 切换只改变 DOM 可见性；
- xterm 只 `open()` 一次；
- 后台会话继续接收输出；
- 终端滚动缓冲不会因为 view unmount 被清空；
- Code/Work 视图切换会迁移已有 DOM，不重复挂载。

这比“每次打开面板重新创建 PTY”稳健很多。

#### 输入输出体验

已有：

- xterm 6 + FitAddon；
- ANSI/颜色/光标控制；
- Ctrl+C 有选择时复制、无选择时发送中断；
- Ctrl+V / Shift+Insert 统一走 clipboard；
- 右键菜单复制选区、复制全部输出、粘贴；
- 终端输出可写入当前会话作为附件/mention；
- font、size、lineHeight、cursorBlink、scrollback、theme 可动态应用；
- resize 由 fit addon 驱动；
- 退出/断开/重连状态可视化。

#### 本地 PowerShell 兼容性处理

`pty-service.ts` 做了几个很实用的 Windows 处理：

- `pwsh.exe` 优先；
- `PSModulePath` 过滤 foreign PowerShell installation；
- PSReadLine 历史目录不可写时建立临时 profile；
- 临时 profile 只允许从系统 temp 根目录下删除；
- 窗口退出时等待 cleanup，而不是立即丢弃。

这是工程上比简单 `spawn('powershell')` 更成熟的实现。

### 4.2 客户端结构性风险

#### 风险 A：本地终端权限非常高，但没有显式 trust label

本地轨继承完整宿主环境（包括 PATH、用户目录、可能的凭据和开发工具），并启动真实 PowerShell/bash。该行为对用户手工终端合理，但 UI 上没有把下列差异明确表现成独立安全等级：

```text
本地宿主终端：用户权限、完整环境
远程 restricted-files：受限文件视图、禁止外部进程
远程 Docker：容器内命令
Agent command job：policy-controlled child process
```

建议在 terminal tab、标题和新建确认中显示 execution mode/trust boundary。

#### 风险 B：本地 IPC 的 runtime validation 弱于 Engine route

`src/shared/ipc.ts` 有 TypeScript 类型，但 `src/main/ipc.ts` 本地 terminal handler 主要直接把 renderer 参数转给 `createTerminal`、`writeTerminal`、`resizeTerminal`。相比 Engine：

- Engine 明确限制 dimensions `1..500`；
- Engine 限制 input 64 KiB；
- Engine 校验 cwd/workspace binding；
- 客户端本地 `writeTerminal` 没有同等级的 data length/type guard；
- 客户端本地 resize 只过滤 `<=0`，没有上限；
- 本地 cwd 没有统一的 canonical workspace policy。

这不一定是用户终端功能 bug，但如果 renderer 或插件边界被攻破，主进程终端桥的滥用面更宽。

#### 风险 C：本地 node-pty 没有 Engine 的 patch receipt

Engine 的 node-pty 1.1.0 被 `aether-system-conpty-close-v1` patch，并在启动时验证：

- package hash；
- patch manifest hash；
- 五个 patched files；
- realpath/symlink；
- installed receipt；
- bundled runtime receipt。

Aether 客户端使用同版本 `node-pty`，但当前检查未发现对应 `.aether-node-pty-patch.json` 和启动验证链。这样会形成两条 PTY 可靠性基线：Engine 侧更严格，客户端本地 PTY 侧更依赖上游 node-pty 行为。

#### 风险 D：远程 delete 失败后可能从 UI 消失

`terminal-store.ts` 关闭会话时会先删除 renderer internals、dispose xterm，再异步调用 transport.dispose。RemoteTerminalService 在 DELETE 失败时保留旧 session 以便重试，但 UI 侧只 toast 错误，不再有可见的“清理失败/重试删除”终端条目。

结果可能是：

```text
UI 已看不到终端
    ↓
服务端 PTY 仍然存在
    ↓
旧凭据/旧 endpoint 仍保留在 main service
    ↓
用户没有明确的恢复入口
```

建议增加 cleanup receipt 面板或后台终端管理器，不要只显示 toast。

---

## 5. Engine 终端深度分析

### 5.1 restricted-files：安全性很强，但能力不是完整 shell

`workspace-shell.mjs` 不是调用宿主 shell，而是 Node readline + 内置命令解释器：

- 不启动任何子进程；
- 不查询宿主 PATH；
- 不暴露任意环境变量或 OS 用户身份；
- `whoami` 返回受限文件视图身份；
- `version` 返回 Workspace Shell 版本；
- `capabilities` 明确报告 `osIsolation:false`、`externalProcesses:false`、`hostEnvironmentVisible:false`；
- 只允许绑定的 workspace roots；
- 对新文件 canonical existing parent 做检查；
- 不跟随 junction/symlink；
- 拒绝 workspace 外路径、Windows device path、ADS、namespace path；
- 拒绝硬链接文件内容和越界 mutation；
- 输出内容转义控制字符，避免文件内容触发 OSC、超链接或光标控制；
- 读取、写入、目录扫描、递归深度、输出、输入、文本行数均有限额；
- 正则 grep 在独立 Worker 中执行并有 300 ms 单文件预算；
- 命令队列串行化，避免粘贴多行造成竞态；
- Ctrl+C 会终止当前 worker。

测试直接覆盖了这些边界：

- workspace 外 `cat/stat/hash/grep/cp/touch/mkdir/rm/mv`；
- junction、hardlink、隐式 cwd；
- terminal control escaping；
- Windows device/ADS/namespace；
- external program/prototype member；
- oversized file/input/output；
- pathological regex timeout；
- EOF 后 queued commands drain；
- Unicode、中文、组合字符、宽字符和长文件名显示。

### 5.2 restricted-files 的本质限制

它不是 shell 的“安全版本”，而是**受限文件操作终端**：

- 不能运行 `git`、`npm`、`pnpm`、`python`、`node`、编译器、测试、包管理器；
- 不能使用 shell pipeline、redirect、command substitution；
- 不能启动长期服务或后台进程；
- 不能使用真实的 `$HOME`、系统环境、网络命令；
- 不能作为完整开发终端替代品；
- 共享 Engine 进程的 OS 权限，所以 `osIsolation:false` 是关键事实。

这是一种正确的 fail-closed 默认，但产品命名必须让用户知道它不是“普通 PowerShell”。

### 5.3 Docker：Engine 当前最完整的执行边界

`workspace-runtime.ts:155-165` 的 Docker create 参数形成了一个相当完整的容器防线：

- `--network=none`；
- `--read-only`；
- `--cap-drop=ALL`；
- `--security-opt=no-new-privileges`；
- `--user=10001:10001`；
- `--pids-limit=256`；
- `--memory=1g --memory-swap=1g`；
- `--cpus=2`；
- `--ulimit=nofile=1024:1024`；
- `--init`；
- `/tmp` 和 `/home/aether` 使用受限 tmpfs；
- 只 bind mount workspace 到 `/workspace`；
- image 必须是 immutable digest；
- container 通过 managed/scope/execution labels 归属；
- cleanup 前重新 inspect labels，防止误删其他容器；
- Docker unavailable 时不回退到宿主命令执行。

这一点是 Engine 设计中最接近官方 Codex “command runner + sandbox boundary”思想的部分。

需要注意：这是 Linux container 共享内核，并非 Windows OS sandbox。对 Windows 主机而言，通常还要经过 Docker Desktop/WSL 运行时，边界和性能都需要动态验证。

### 5.4 TerminalManager 生命周期

`TerminalManager` 的工程质量高于简单 Map + PTY：

- `pending` 防止同 id 并发创建；
- `starting` 和 `cancelled` 处理异步 Docker probe/创建期间的 shutdown；
- owner slot 在异步 runtime probe 前预留，防止并发超额；
- 每 owner 最多 32 个 terminal；
- dimensions 限制在 `1..500`；
- write 上限 64 KiB；
- explicit kill 和 natural exit 共用 cleanup 语义；
- Docker cleanup 有 timeout；
- exit event 只发布一次；
- cleanup failure 不假装成功释放 session；
- 保留短期 close receipt 处理重复 DELETE；
- `killAll()` 先阻止新创建，再等待 pending creation，最后清理存量 PTY。

### 5.5 远程 WebSocket route 的工程质量

做得好的部分：

- 认证上下文贯穿 create/ws/delete；
- tenant + user ownership；
- session workspace epoch 变化会强制 kill；
- 账户 session auth 每 5 秒重新验证；
- idle/output-only socket 也会失效；
- 多个输入命令在 auth 检查后严格按顺序 drain；
- output buffer 超过 4 MiB 主动断开，避免无限内存增长；
- frame、pending command count、pending bytes 都有上限；
- socket 断开不会立即杀 PTY，支持短暂网络中断后恢复。

主要不足：

- WebSocket 没有 protocol version；
- 没有 message id、ack、server sequence；
- 没有 output cursor 或 replay；
- `invalid JSON` 静默忽略，不返回结构化协议错误；
- `output` 是 JSON 文本而不是二进制 frame；
- `bufferedAmount` 超限后直接关闭连接，丢失未发送输出；
- 没有 heartbeat/ping 级业务状态，客户端使用 native pong 只证明 WebSocket 可达；
- 无 terminal catalog/list/recover API；
- Engine 重启后所有 interactive PTY 消失；
- 终端 stdout/stderr 不做独立 stream 标记，PTY 本身通常已经合流；
- route create/close 的失败 envelope 有时返回 HTTP 200，自动化客户端需要额外解析业务 code。

---

## 6. Agent command jobs：Aether Engine 的隐藏强项

如果只看 xterm PTY，容易低估 Engine。真正服务 Agent 的是 command jobs。

### 6.1 持久化和输出读取

`CommandJobManager` 建立了：

- `command_jobs` 表：snapshot、status、version、ownership、cwd、workspace binding、cursor；
- `command_job_output` 表：stdout/stderr、seq、byte offset、byte length；
- output GC 表；
- bounded tail + durable full output；
- cursor/offset 分页；
- tail read；
- `earliestCursor` 表示 retained history 的起点；
- output receipt 能告知 truncation、hasMore、nextCursor；
- model-facing receipt 与 UI-facing full output 分离。

这比把所有模型输出直接塞进 xterm scrollback 更适合 Agent。

### 6.2 取消与进程树

Engine command jobs 的停止语义比交互 PTY 更完整：

- `AbortSignal`、用户 cancel、timeout、session stop 都能触发；
- status 有 `running/cancelling/succeeded/failed/cancelled/timed_out/interrupted`；
- Linux 使用 detached process group；
- Windows 使用 `taskkill /T /F`；
- leader 已退出时查询 `ParentProcessId + CreationDate`，避免 PID reuse；
- 如果无法证明后代归属，则 fail closed；
- 结束时 flush stdout/stderr decoder；
- 不把 output delivery failure 误判为 command 未执行；
- 引擎重启把活跃 job 标记 `interrupted`，明确说明旧进程状态未知，不自动重跑。

### 6.3 Agent 命令执行仍然有边界条件

- command jobs 是 `child_process.spawn`，不是 ConPTY；
- `interactive=true` 只是 stdin pipe，不等价于完整 shell terminal；
- stdout/stderr 是管道，不包含完整 terminal control/resize semantics；
- command job 与 remote PTY 的认证、事件、输出模型仍是两套；
- command job 的长期服务由 background job 管理，但并不自动拥有 PTY 的屏幕状态；
- policy、workspace binding 和 runtime mode 的一致性依赖调用方正确使用 admission API；
- 若启用 host runtime，必须是明确的 operator configuration，不能由 approval mode 选择；
- durable job 记录“旧进程状态未知”，但不能在 Engine restart 后接管原进程。

---

## 7. Aether 与官方 Codex 终端架构对比

| 关注点 | Aether Client | Aether Engine | 官方 Codex 静态证据 | 差距判断 |
|---|---|---|---|---|
| PTY | 客户端本地 node-pty | Engine node-pty，restricted/Docker | node-pty + ConPTY 资源 | 基础相当 |
| 命令执行 helper | 无独立 helper，本地 PTY 在 Electron main | command jobs 在 Engine；Docker 控制由 runtime 处理 | 独立 `codex-command-runner.exe` | Codex 进程边界更清晰 |
| Windows sandbox | 未发现 OS sandbox service | 未发现等价 Windows service | `codex-windows-sandbox-service.exe` + setup | Aether P0 差距 |
| 交互协议 | named IPC + WebSocket JSON | Fastify REST + WS JSON | app-server stdio/WS JSON-RPC | Aether 缺 canonical app-server |
| PTY 事件 | data/exit | output/exit | 静态出现 outputDelta/resizePty/writeStdin | Aether 事件粒度更薄 |
| 输出恢复 | xterm scrollback | interactive PTY 无 replay；command jobs 有 cursor | Core/app-server 事件与 thread state 体系 | Aether PTY 需补 durable replay |
| Utility process | main 中直接 host local PTY | Engine 进程中 host PTY | app-data/Git/app-server-host/runner/sandbox 分层 | Codex 隔离更强 |
| approval | Engine policy 主要作用于 Agent command | command tool policy | Codex 有 approval/sandbox policy 字段 | Aether 要统一到 process admission |
| 资源限制 | 本地用户 PTY 基本无统一 quota | owner 32、WS buffer/queue bounds；Docker 有 CPU/mem/pids | sandbox/runner 细节未完全确认 | Engine 需要统一 quota model |
| 崩溃恢复 | renderer 保留对象，main PTY 不持久化 | Engine restart interactive PTY 丢失 | app-server/SQLite/thread catalog 有更强宿主体系 | Aether 需 session catalog |

---

## 8. 按能力域的差距结论

### 8.1 进程与崩溃边界

**Aether 当前：**

```text
Electron renderer
    ↕ IPC
Electron main ── local node-pty
    ↕ HTTP/WS
Engine process ── remote node-pty / command jobs
```

local PTY、IPC handler、窗口生命周期和部分系统能力集中在 main。主进程崩溃会同时影响：

- 本地 PTY；
- remote socket proxy；
- terminal UI 的事件桥；
- browser/LSP/Git 等其他主进程能力。

**建议：**增加 `terminal-host` 或 `command-runner-host` utility process。至少把高风险 Agent command path 与用户交互 PTY 分开。

### 8.2 协议与事件

推荐建立 canonical terminal event：

```ts
interface TerminalEvent {
  protocolVersion: 1
  terminalId: string
  seq: number
  timestamp: number
  kind: 'output' | 'inputAccepted' | 'resize' | 'exit' | 'error' | 'status' | 'approval'
  stream?: 'pty' | 'stdout' | 'stderr'
  payload: unknown
}
```

并支持：

- `create` 返回 `terminalId + capabilities + resumeToken`；
- `attach` 指定 `lastSeq`；
- `output` 带 seq；
- `snapshot_required`；
- `ack`/window；
- `resize` 具有 request id；
- `cancel` 有最终状态；
- `exit` 幂等；
- protocol version/capability negotiation；
- IPC、HTTP、WS、UI、audit 共用同一事件投影。

### 8.3 输出与 backpressure

当前三种输出模型：

| 路径 | 输出策略 | 风险 |
|---|---|---|
| 本地 PTY | xterm 直接写 renderer | renderer 卡顿时 main/IPC 背压不显式 |
| 远程 PTY | WS JSON，4 MiB bufferedAmount 超限即断 | 丢输出，无 replay |
| command jobs | Engine durable output + cursor | 最成熟，但与 PTY 语义分裂 |

推荐把远程 PTY 也接入一个 bounded ring + durable/temporary journal：

- 内存保留最近 N MiB；
- 断线时按 seq replay；
- 超出 ring 返回 `snapshot_required`；
- UI 明确显示“丢失期间输出”而不是只显示“连接已恢复”；
- 对持续高吞吐任务可以切换到 command-job output view。

### 8.4 安全边界

应明确区分三种 security class：

| class | 运行方式 | 适用 |
|---|---|---|
| UserHost | 用户宿主 shell，完整环境 | 用户手工终端 |
| WorkspaceView | restricted-files，不启动外部进程 | 未授权/远端默认/低风险 Agent 辅助 |
| IsolatedExec | Docker/Windows sandbox/独立 runner | Agent 高风险命令 |

当前 Aether 已有 UserHost 和 WorkspaceView，也有 Docker 的 IsolatedExec 雏形；缺的是统一的 admission/capability/审计抽象，以及 Windows OS 级 IsolatedExec。

### 8.5 多租户与 workspace binding

Engine 的 terminal route 是这一部分的强项：

- create 时捕获 binding snapshot；
- cwd 和 roots 在同一 snapshot 上计算；
- `binding.assertCurrent()` 防止 workspace switch race；
- terminal 保存 epoch；
- workspace 变化时定时器会关闭并 kill 老 PTY；
- tenant/user ownership 防止跨用户 attach。

剩余风险：

- socket attach 依赖 terminal UUID + auth ownership，不是短期 attach capability token；
- 没有独立 terminal catalog 记录历史 owner/创建原因；
- Engine restart 后无法恢复 attach；
- UI 端没有展示 workspace epoch 或 terminal security class。

### 8.6 资源配额

当前已有：

- Engine 每 owner 32 个 interactive terminal；
- WebSocket 每 terminal 4 connections；
- input frame 256 KiB；
- pending queue 64 条/1 MiB；
- output bufferedAmount 4 MiB；
- command job 有 concurrent limit、output limits、retention limits；
- Docker 有 pids/memory/cpu/nofile。

缺失的统一维度：

- 每 tenant 的 PTY 总数；
- 每 session 的 CPU/memory/output quota；
- 每 terminal 最大 lifetime；
- idle timeout；
- stdout throughput quota；
- cumulative disk quota；
- browser/MCP/PTY 共享资源预算；
- kill latency SLO；
- quota 超限的结构化事件。

---

## 9. 100+ 维度差距摘要

完整矩阵见：

```text
D:\dev\aether-code\deliverables\aether-terminal-capability-matrix-2026-12-21.json
```

本次矩阵共 **120 个终端维度**，覆盖：

1. 产品语义与执行类型
2. Electron/Engine 进程架构
3. PTY 创建与 shell 选择
4. stdin/stdout/stderr/ANSI
5. resize、signals、exit
6. WebSocket/IPC/REST 协议
7. backpressure、队列、流控
8. reconnect、resume、replay
9. workspace/path/symlink/hardlink/ADS
10. tenant/user/session ownership
11. auth revalidation
12. restricted-files shell
13. Docker runtime
14. Agent command jobs
15. process tree/cancel/timeout
16. durable output/cursor/tail
17. UI tabs/copy/paste/scrollback
18. observability、测试、发布和供应链

### 9.1 严重度定义

- **P0**：如果面向不完全可信的 Agent 或远端用户，必须先解决；
- **P1**：规模化、稳定性和跨客户端生态的关键差距；
- **P2**：产品能力、可观测性或体验提升；
- **P3**：暂不影响当前主要工作流。

### 9.2 本次终端专项严重度概览

| 严重度 | 数量 | 典型问题 |
|---|---:|---|
| P0 | 6 | Windows OS sandbox、独立 runner、客户端边界、native integrity、路径和安全回归证明 |
| P1 | 16 | canonical protocol、output journal、utility process、kill tree、cleanup、Engine restart 和安全等级 |
| P2 | 98 | shell 丰富度、UI、可观测性、性能基准、日志和管理入口 |
| P3 | 0 | 本次矩阵未把已识别维度降为 P3。 |

---

## 10. 最高优先级整改建议

### P0-1：把“用户终端”和“Agent 命令 runner”做成两个显式产品/安全对象

不要让代码和 UI 继续用泛化的 `terminal` 名称承载不同权限：

```text
UserTerminal / RemoteWorkspaceTerminal / AgentCommandJob / IsolatedProcess
```

每个对象都有不同的：

- trust class；
- cwd policy；
- environment policy；
- network policy；
- approval policy；
- output retention；
- kill semantics；
- audit schema。

### P0-2：Windows 增加独立 Command Runner + Sandbox Service

目标形态：

```text
Agent
  ↓ canonical process admission
Policy Decision
  ↓ signed IPC
Command Runner Host
  ↓
Windows Sandbox Service
  ↓ token/job/ACL/network/process tree
PTY or child process
```

不建议把 Windows 高风险执行继续放在 Electron main 或 Engine 主进程里“靠 policy 自觉遵守”。

### P0-3：把 Engine 的 node-pty patch/receipt 机制推广到客户端

至少统一：

- node-pty 版本；
- patch manifest；
- package hash；
- native binary hash；
- startup verification；
- Windows packaged build verification。

### P0-4：清理失败必须有可见、可重试的终端管理入口

remote DELETE 失败、Docker cleanup 失败、PTY exit timeout 不应只落在日志或 toast：

- 保留 terminal cleanup receipt；
- 显示“进程可能仍在运行”；
- 提供 retry delete/force cleanup；
- 显示 endpoint、owner、workspace、creation time；
- 应用退出时再次执行 recovery sweep。

### P1-1：统一 terminal/process canonical protocol

最小能力：

- protocol version；
- capabilities；
- terminal/process identity；
- event sequence；
- output replay；
- request correlation；
- idempotent cancel/resize/close；
- structured error code；
- attach/resume token；
- server shutdown/engine restart reason。

### P1-2：为交互 PTY 增加 bounded replay journal

推荐先做内存 ring，再逐步增加磁盘落盘：

```text
PTY output
  → sequence allocator
  → bounded ring
  → optional durable segment
  → WebSocket/IPC projection
  → xterm
```

### P1-3：Terminal host utility 化

优先拆出：

- local-terminal-host；
- remote-terminal-proxy；
- command-runner-host；
- mcp/process supervisor。

主进程只管理窗口和权限，不直接承载所有 PTY 生命周期。

### P1-4：统一 PTY 与 command job 的取消语义

共同定义：

```text
requested → stopping → exited/failed/timeout/unknown
```

每次 cancel 必须产生：

- request id；
- accepted time；
- kill issued time；
- process tree result；
- final exit/unknown reason；
- cleanup result；
- residual resource check。

---

## 11. 建议目标架构

```text
Aether Renderer
  ├─ User Terminal UI
  ├─ Agent Process UI
  └─ Terminal/Process state store
          │ canonical client protocol
          ▼
Electron Main
  ├─ Window / navigation / permission UI
  ├─ IPC adapter
  └─ Utility Process Registry
       ├─ local-terminal-host
       ├─ app-server-host
       ├─ git/search/document workers
       └─ command-runner proxy
          │ authenticated protocol
          ▼
Aether App Server / Engine Gateway
  ├─ thread/turn/item/process model
  ├─ capability negotiation
  ├─ policy decision + approval
  ├─ command job manager
  ├─ PTY session catalog
  └─ audit/receipts
          │ process admission
          ├─ restricted-files runtime
          ├─ Docker isolated runtime
          ├─ Windows sandbox service
          └─ MCP/browser supervisors
```

设计原则：

1. **Policy 决定，Runner 强制，Audit 证明。**
2. 用户手工终端可以保留高权限，但必须明确标注为 UserHost。
3. Agent 不直接拿到 renderer IPC，也不直接写 PTY。
4. PTY output 和 command job output 都使用同一套 sequence/replay/error 语义。
5. workspace binding 在 admission、attach、write、resize、kill 全路径复核。
6. 引擎重启不假装恢复进程；要么 reattach，要么明确 `interrupted/unknown`。
7. 所有 cleanup failure 必须能查询、重试和审计。

---

## 12. 验证结果

本轮执行了以下验证：

### Engine terminal tests

```text
npm test -- --run \
  src/terminal/__tests__/boundary.test.ts \
  src/terminal/__tests__/workspace-shell-contract.test.ts \
  src/terminal/__tests__/workspace-shell-format.test.ts

Test Files  3 passed
Tests       49 passed | 1 skipped
Duration    8.96s
```

覆盖内容包括：

- workspace boundary；
- junction/symlink/hardlink；
- Windows device/ADS/namespace；
- external process refusal；
- control character escaping；
- input/output/file/scan budget；
- regex timeout；
- command queue/EOF；
- Unicode terminal formatting；
- Docker unavailable fail-closed；
- Docker cleanup；
- PTY owner and dimension limits。

### TypeScript checks

```text
Aether:       npm run typecheck:node  PASS
Aether:       npm run typecheck:web   PASS
Engine:       npm run typecheck       PASS
```

### 尚未完成的动态验证

以下项目没有在本轮冒险做破坏性动态测试，因此仍标记为 unknown：

- Windows ConPTY 真正的 child process tree 回收；
- Engine Docker runtime 在当前 Windows/Docker Desktop/WSL 环境中的真实隔离；
- 远端 WebSocket 断网期间的实际输出丢失量；
- renderer 崩溃、Engine 强杀、网络切换后的 terminal recovery；
- PTY cleanup timeout 下是否存在 orphan conhost/node 进程；
- command job 与 interactive PTY 并发时的 CPU/memory/backpressure；
- local terminal 完整环境下凭据泄露面；
- 官方 Codex `codex-command-runner.exe` 和 sandbox service 的真实运行时行为。

---

## 13. 最终判断

### 做得好的地方

- Aether Client 的终端 UI/UX、tab/session、xterm 绑定和本地 PowerShell 兼容性已经是产品级实现；
- RemoteTerminalService 对目标身份变化、远程 cleanup、断线重连有较强工程意识；
- Engine restricted-files shell 的路径安全和边界测试非常扎实；
- Engine Docker runtime 的参数、不可回退和 cleanup ownership 设计接近高质量执行边界；
- Engine command jobs 已经拥有比普通终端更完整的 durable execution 语义；
- 终端相关测试不只是 happy path，而是覆盖了 junction、hardlink、device path、控制字符、配额和失败恢复。

### 与官方 Codex 最本质的差距

不是 xterm 组件，也不是有没有 `node-pty`，而是：

1. 官方 Codex 把高风险执行抽出到 command runner/sandbox helper；
2. 官方 Codex 把 thread/process/serverRequest 组织到更统一的 app-server 协议；
3. 官方 Codex 的桌面宿主更强调 utility process 和独立崩溃边界；
4. Aether 当前交互 PTY 仍是内存型、无 replay 的局部协议；
5. Aether Windows 侧尚无已证实的 OS 级 sandbox service。

### 建议的实现顺序

```text
1. 明确 UserHost / WorkspaceView / IsolatedExec 三类安全等级
2. 统一 node-pty patch、native hash 和 cleanup receipt
3. 增加 terminal protocol version/capabilities/seq/replay
4. 做交互 PTY session catalog 和断线 replay
5. 把高风险 Agent execution 拆到独立 command-runner host
6. 补 Windows sandbox service 或等价 OS 级边界
7. 统一 PTY 与 command-job 的 process lifecycle / audit / quota
8. 再扩展 shell 丰富度、UI 和多 Agent 终端编排
```

**最终结论：**Aether 终端已经“能用且有较强工程深度”，但要达到官方 Codex 的执行级别，下一步重点不是继续堆终端 UI，而是把 PTY、命令、审批、sandbox、utility process、replay 和 audit 统一成一个真正的 Process Runtime。


