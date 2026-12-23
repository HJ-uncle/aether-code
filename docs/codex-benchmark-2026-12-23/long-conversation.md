# 长会话为什么卡：Codex 怎样加载历史，Aether 时间花在哪

**2026-12-23 · Windows · 同一会话的打开、向上翻页和跨段跳转**　[返回能力矩阵](index.html#matrix)

> **截图中的判断基本正确。** Codex 能先拿最近几轮，让左侧导航单独查位置，右侧正文只为已加载的内容和缺口计算高度。Aether 已经有虚拟列表；在本次实验中，耗时最多的工作发生在挂载消息之前。先改历史读取和状态恢复，再改滚动条对应的布局。

[01 读懂截图](#scroll)　[02 Codex 链路](#codex)　[03 Aether 链路](#aether)　[04 本机实测](#bench)　[05 改动顺序](#plan)　[06 证据与复测](#evidence)

<a id="scroll"></a>
## 01　同一份历史，为什么两个滚动条不一样

**左边是“去哪儿”，右边是“这段内容有多高”。** Codex 左侧的短线用于定位用户输入。支持稀疏导航时，即使某轮正文还没读入，也能先知道它的位置；同一轮里还可能有多次用户输入。右侧滑块反映当前滚动容器的高度比例，既不是总消息条数，也不是加载进度。

假设会话共有 500 轮，正文只载入了末尾几轮：

| 比较项 | Codex 的分段历史路径 | Aether Work 当前路径 |
| --- | --- | --- |
| 左侧导航 | 可以后台读轮次位置，预览再单独取 | 随展示页取完整导航目录，再与本地分组拼接 |
| 较早的一段尚未加载 | 连续缺失段用一个 `gap` 表示，初估 **144 px**；跳转后可有多个缺口 | 每轮目录都建布局行，未测量默认 **160 px / 轮**，即使没有正文也留高度 |
| 右边能拖多远 | 已知内容高度加缺口；补页、测高、回收都会改变滑块 | 500 行都未测量时已估算 **80,000 px**；挂载节点仍然很少 |
| 直接跳到很早的提问 | 目标位置可按游标补出独立的一段 | 可按 `anchorMessageId` 加载目标页，再定位和测高 |

因此 Codex 可以同时出现**很多短线和很长的滑块**。这也有代价：拖到顶部不一定等于已到整段会话的第一条。不能从截图反算已加载轮数；也不能据 Aether 红框内只有“过程 4 步”就认定答案丢失。那需要单独核对该轮是否有最终回复、是否折叠、是否仍在补正文。累计 token 数不等于显示数据量。

<a id="codex"></a>
## 02　Codex：把恢复执行、读历史、查目录和渲染拆开

下列数字来自本机 Windows **26.1218.5643.0** 安装包的 WebView 静态代码，并交叉检查了之前的 **26.1215.5372.0** 解包树。描述的是本地、支持分页、普通文本会话的相关路径，不是对截图那一次的抓包。一个 **turn** 是一轮交互，一个 **item** 可以是一条提问、回答、命令或工具事件；一轮可能有很多项。

1. **先查线程信息。** 打开路径可先以 `thread/read`、`includeTurns:false` 读取元数据。恢复执行的 `thread/resume` 支持 `excludeTurns`，不要求整份历史随恢复结果回到界面。未加载线程存在预览与恢复重叠的路径；版本、轮次 ID 和读取选项一致时可复用预览。支持分页且开关启用时会抑制恢复后自动排空剩余历史。
2. **从最新的 5 轮开始。** 普通分页读默认按时间倒序取最近 **5 轮**，显示时翻回正序。`thread/turns/list` 可只拿轮次位置（`notLoaded`）或摘要（`summary`）。本地分页路径可根据元数据投影，或继续调用 `thread/items/list`：常见单次请求不超过 **100 个条目**，这一条路径的共享主预算是 `100 × min(轮次请求量, 5)`。某一轮内容很多时可以用掉多批，剩下的内容有独立游标；还可能另读轮首。**不是 5 条消息，不是每轮固定 100 条，也没有证据证明统一的首屏字节上限。**
3. **按需取重内容。** 符合条件时发送 `deferOutput`，暂不随条目返回命令或 MCP 结果。需要查看时按线程、轮次、条目 ID 用 `thread/items/read` 补读。桌面查询键含 `deferred-item`，有结果校验和缓存。对应开源实现对成功且输出非空的命令、部分无错误的普通文本 MCP 结果有明确限制，不是所有错误和结构化结果都隐藏。延后传输并不证明底层完全没有读盘。
4. **按视口补缺。** 把已加载的连续段和缺口放在一起，缺口两端可分别指向更老或更新的游标。协调器默认距离阈值 **800 px**；向上读时可提前触发，关闭预取时阈值是 **0**，缺口进入视口仍可加载。普通边界请求默认 **5 轮**，向旧为 `desc`，向新为 `asc`。同页在途请求复用，游标没推进会报错；切换会话或版本变化时拒绝过期结果。它不要求每一次都滚到第一个像素才发请求。
5. **左侧另走轻量查询。** 非子代理、历史尚不完整且支持该模式时，`prompt-rail-history` 使用 `listThreadTurnPositions`，查询新鲜期 **30 秒**。后台每页最多 **100 轮**、最多 **10 页**，只保留轮次 ID、页位置和偏移。第 10 页后仍有下一页则该函数返回 `null`，不是保证显示前 1,000 条。目标预览可以定位后单取 **1 轮**，预览文本默认最多 **240 字符**；点击可借助目标游标定位到该段，不需要先拼齐两段之间的所有正文。
6. **仅绘制视口附近的行。** 用高度表与二分定位可见区，按屏高和邻近行计算缓冲区；有实测高度时优先用实测，无行估值时通用回退为 **280 px**。`ResizeObserver` 修正高度。滚动状态记录距离底部、锚点 key、窗口和高度；在前方插入内容时按锚点新旧几何差纠偏，缺口不作为稳定锚点。
7. **有条件地回收旧内容。** 支持恢复锚点、已恢复且没有未完成请求等条件满足时，最近连续段按每轮 `max(1, items.length)` 计量，超过 **1,000** 才尝试裁剪，使用 **500** 作为保留预算参考。可保护正在查看的内容、进行中轮次和必要关联项，先确认可恢复游标再释放。因此既不是固定保留 500 轮，也不是只把 DOM 隐藏。

**重要例外。** 旧协议可以走 `initialTurnsPage`，某些情况下回到 `includeTurns:true` 或后台补齐。另有受开关控制的 `thread/timeline/list` 路径（请求 500 个时间线条目）、云端有界预览、搜索与完整历史读取等。不可把任一数字推广成所有会话的固定值。开源服务端缺省页大小 **25**、最大 **100**，和桌面主动指定 **5** 并不矛盾。

**存储并不总是按页。** 本地开源 Core 的 `Paginated` 线程可走 SQLite 游标、分段和 `LIMIT`；首次可能需要建立投影。兼容路径明确先重放整份 rollout 再分页，原因包括回滚、压缩会改变前序轮次。桌面流畅的直接证据是它能限制传到 UI 和进入布局的数据，不能据此断言所有后端都只读五轮，更不能推断模型上下文也只剩五轮。

<a id="aether"></a>
## 03　Aether：10 轮只限制展示页，快照里还有另一份历史

| 位置 | 实际执行 | 对加载的影响 |
| --- | --- | --- |
| Work 打开 | `useChat` 发 `GET /chat/snapshot?initialDisplay=1` | `initialDisplay` 是希望附带展示页，不是要求只回这一页 |
| 持久态快照 | `getFullHistory` 取当前有效历史，另取整份运行记录、变更、任务等。无活动流、无未结束运行且支持展示时，再加最近 10 轮 | 无摘要时有效历史可覆盖整段；摘要后可能只有摘要和尾部。子代理恢复、活动流和失败回退是不同分支 |
| JSONL | 首次恢复读主文件；展示索引未命中时再扫两遍，处理编辑、删除、分组和选择正文 | 同版本热索引可按字节区间读；文件版本变化时可能重建。`full` 配置的 SQLite 展示路径也能先取全会话再筛页、计算修订摘要，换库不自动解决问题 |
| 工具输出 | 展示轻量化时，大于 **8 KiB** 的工具正文可改为 `deferredBody`；符合条件的 **16 KiB** 及以上字符串在 JSONL 中可外置 | 轻量化发生在还原数据之后。外置内容的同步读取、解压和校验可能已经发生 |
| 跨进程前的数据 | `history` + `runs` + `displayHistory.turns`（目录）+ `displayHistory.messages`（10 轮）。补页也带整套目录 | 限制 10 轮并不限制响应字节数；响应 JSON 大小也不是 IPC 实际复制量 |
| 前端恢复 | `restoreChatSnapshot` 先重放 `history`；`applyRootRuns` 排序后，对每个 run 调 `applyRootRun`，内部多次扫描、复制、映射消息 | 一般路径工作量随 **运行记录数 × 可恢复消息数** 增长。两者一起变大时接近平方增长；这一步同步发生在展示前 |
| 合并与分组 | `mergeDisplayHistory` 保留当前有效历史中已有的消息，即使它们不在十轮展示页里。随后按组生成时间线及导航 | 即使首屏显示极少，前端也可能先处理了全部有效对话 |
| 页面与导航 | 已有虚拟列表、自动预取、跳转、测高和锚点补偿。超过 16 轮或达到内容阈值时可启用虚拟化，常规窗口预算 24 轮，运行中固定尾部 6 轮，焦点或跳转目标可额外加入 | 每轮目录仍占一行估算高度。向滚动方向预取约 1.5 屏，反向约 0.5 屏，静止约 1 屏。普通预取不是强制读完所有历史 |

普通补页使用 `/conversation/display`、`limit=10` 和可选的 `anchorMessageId`；无锚点取最近十轮，有锚点从目标起向后切页。完整加载和部分导出等操作可显式补齐。**把 10 改成 5、把 24 改成 12、单独换滚动条样式，都绕不过上面的快照和状态恢复。**

<a id="bench"></a>
## 04　两组本机实验，分别定位两种卡顿

使用隔离目录和纯合成记录。仅 Aether 侧计时，Codex 是代码分析；没有访问真实会话、抓取账号流量或测量官方客户端端到端延迟。表中接口列是 Fastify 进程内请求，恢复列是 Edge 中的同步函数。两者均不是点击到首帧，也不能直接相加当用户等待时间。

### A. 轮次多：还没绘制，运行状态已经反复扫过消息

每轮一个用户行、一条独立工具结果行和一个助手行，分别为 64、256、1,024 个 ASCII 字节；一轮一条已完成运行记录。此组刻意简化工具行，不模拟实际工具卡；下一组包含配对的调用及输出。虚拟窗口高度为 800 px，测试行固定 160 px。

| 场景 | 有效历史行 / 运行记录 | 首次响应大小 | 引擎首次 / 热中位 | 前端恢复中位 | 恢复后分组 / 挂载行 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 50 轮 | 150 / 50 | 0.14 MB | 5.5 / 4.1 ms | 0.3 ms | 50 / 9 |
| 500 轮 | 1,500 / 500 | 1.21 MB | 25.0 / 12.4 ms | 17.7 ms | 500 / 9 |
| 1,000 轮 | 3,000 / 1,000 | 2.41 MB | 46.7 / 20.5 ms | 73.9 ms | 1,000 / 9 |
| 2,000 轮 | 6,000 / 2,000 | 4.80 MB | 94.2 / 41.4 ms | 301.4 ms | 2,000 / 9 |
| 5,000 轮 | 15,000 / 5,000 | 12.00 MB | 227.7 / 91.8 ms | **2,145.9 ms** | 5,000 / 9 |
| 5,000 轮，摘要后留 10 轮 | 31 / 5,000 | 3.17 MB | 219.3 / 46.0 ms | **4.9 ms** | 10 / 9 |

**对照一：** 5,000 轮未压缩样本里，展示页确实只有 10 轮、30 行，但恢复出 10,000 条界面消息。保持相同 `history` 不动，仅在离线对照中让 `runs` 只剩最后一条，恢复中位数从 **2,145.9 ms 降至 2.0 ms**。这能定位反复合并的成本，不代表能删掉其余状态；重试、审批、失败结果和中断恢复都要保留。

**对照二：** 加摘要后，正文分组只剩 10 轮，导航和布局仍为 5,000 行，测试滚动高度仍是 800,000 px。相同的 9 个挂载行不能解释两秒差距。未压缩组的 JSON 解析中位 5.4 ms；合并、分组、目录与导航合计 13.2 ms。另取最早 10 轮时，响应仍约 0.90 MB，含 5,000 个目录项。

### B. 轮数不多、工具密集：返回给界面之前已经读了解压后的正文

均为 **50 轮**、每轮一条已完成运行。每次工具调用都有独立的助手声明和工具结果。每轮 20 次时共有 1,000 次工具调用，历史为 2,100 行，展示页 420 行。

| 每轮调用 × 每次输出 | 快照大小 | 首次快照 | 热快照中位 | 补页中位 | 前端恢复中位 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 × 256 B | 179,479 B | 7.7 ms | 4.2 ms | 2.2 ms | 0.6 ms |
| 20 × 1 KiB | 2,108,159 B | 41.2 ms | 17.0 ms | 7.0 ms | 2.2 ms |
| 20 × 12 KiB | 984,247 B | 94.3 ms | 19.6 ms | 8.9 ms | 2.4 ms |
| 20 × 32 KiB | 984,247 B | **626.0 ms** | **110.9 ms** | **100.5 ms** | 2.0 ms |

**同样的 984,247 字节，不同的等待时间。** 在 32 KiB 组单独加计数器后，首个快照对 1,471,176 B 的 JSONL 主文件做了一次整读、另读 2,942,352 B，逻辑读取正好为文件的 **3 倍**。`HistoryBlobStore.read` 被调用 **1,200 次**，相当于有效历史 1,000 份加展示页 200 份。热快照和补页仍各读 **200 次**。这不是 1,200 个独立文件，更不是物理磁盘读取次数。样本按步骤复用相同文本，易压缩，实际机器和输出形态会影响耗时。

**如何判断自己的会话：** 如果只有几十轮但执行过程长，优先看引擎扫描与工具正文读取；如果有成百上千条运行记录且未压缩，优先看前端恢复长任务。两种现象可能叠加，截图本身不能确定哪一项占主导。

<a id="plan"></a>
## 05　建议先做什么，怎样验收

| 顺序 | 建议 | 用什么证明有效 |
| --- | --- | --- |
| P0 · 引擎 | 新增可协商的首屏读取模式。先给最近 5–10 轮、这些轮次的运行状态、必需的活动/待审批信息和游标。独立维护可重建的轮次位置索引；读取展示页不先组装完整有效历史 | 固定末尾 5 轮，从 50 增至 5,000 轮时，首屏正文、状态条数和传输大小不随总轮数线性增长；首次建索引单独计时 |
| P0 · 工具 | 在读外置正文前决定是否只返回大小、状态、预览与引用。展开时鉴权补读；同一快照避免重复解压，错误摘要仍可见 | 重跑 50 × 20 × 32 KiB；未展开且不必显示的输出，正常有索引时正文解压目标为 0。打开一项只补该项，失败可重试 |
| P0 · 客户端 | 用 `runId / turnId / messageId` 建一次索引后批量关联，保留顺序、续接与缺失身份的兼容处理。先恢复目标页，不在主线程按每个 run 遍历整个数组 | 旧快照也测 500 / 1,000 / 2,000 轮，不能再每翻倍耗时近四倍。对比重试、续写、无回复、审批、工具归属与撤回结果，不能简单截掉 runs |
| P1 · 阅读 | 导航与滚动高度分开。连续空白段用一个可加载缺口；沿用现有虚拟窗口和锚点补偿。先按方向和距离预取，再按稳定 ID 跳转。释放远处正文前保护当前可见、焦点、运行中和选中内容 | 新增更早历史不改变当前消息位置；上翻不重复、不缺失。直跳第一轮不串行下载中间所有页；返回末尾不丢流式更新 |
| P1 · 观测 | 分开记录点击、快照发送/接收、首次正文可见、首个可操作输入、补页耗时、长任务、正文读次数和响应大小；不记聊天文本 | 真实 Electron 冷开/热切分别复测，固定窗口、机器、夹具，至少 20 次报中位与 P95。另测压缩、分叉、子代理、长 Markdown、图片和单轮超大 diff |

**边界：** UI 分页不能裁剪模型上下文，也不能改变导出、搜索、回滚和审计的数据范围。协议要支持旧引擎回退；索引随编辑、清除、分叉和压缩正确失效。切换会话时拒收旧响应，定位失败或加载失败应能原位重试。以上是建议，未改业务代码。

<a id="evidence"></a>
## 06　源码证据与复测口径

### 官方客户端：按文件名和关键词可复查

当前检查的 Windows 包 `OpenAI.Codex_26.1218.5643.0_x64__2p2nqsd0c76g0`，内部版本 `26.1218.42203`。文件位于 `app/resources/webview.asar` 的 `webview/assets/async/`。以下索引为解码后 JS 字符位置附近，**不是**行号。只读分析了发布代码，未执行提取的脚本。

| 文件 | 代码锚点 | 结论 |
| --- | --- | --- |
| `509236.0c1e093da6.js` | 3383000–3406500：`includeTurns`、`excludeTurns`、`initialTurnsPage`、`turnsBackwardsCursor`；3448586 和 3588747：`suppressResumeHistoryDrain`、`paginatedHistoryEnabled` | 恢复和正文分离、兼容模式及自动补全条件 |
| 同上 | 1844537–1852040：`openingSnapshot`、`itemsRevision`、`Math.min`、`deferOutput`；2848714：`unchanged cursor`；2867646：`thread/timeline/list`；9414000：`deferred-item` | 轮和条目两级读取、工具补读、旧/新方向 |
| 同上 | 1865646、10147131：`history-gap`、`estimatedHeightPx:144`；2853500–2861600：`setHistoryViewport`、`oldestProtectedTurnId`、`itemCuts`；2893305 和 3545703：`listThreadTurnPositions` | 缺口、释放窗口、目录上限 |
| `234070.29346ce7a6.js` | 77277、227600–228250、234595–237000、249689：`prompt-rail-history`、`supportsSparseThreadNavigation`、`maxPreviewCharacters`；182718–186600：`proximityThresholdPx`、`prefetch` | 导航、预览、预取和视口调度 |
| `742669.126e3b5261.js` | 0–3035、23356、26495：`distanceFromBottomPx`、`overscanPx`、`anchorKey`、`ResizeObserver`、`renderedWindow` | 虚拟布局和读点恢复 |

对照旧版 `E:/rea/codex-src-26.1215.5372.0-clean`（内部 `26.1215.41732`）：`749749.f56c6e8c76.js` 对应 5 轮、轮内预算、位置查询、缺口和保留策略；`734014.54ee839bfd.js` 对应导航与 800 px；`276172.7ce7a90fbe.js` 对应虚拟窗口。另见 [前次桌面证据 D07](index.html#D07)。

### 开源 Core 与两个项目

- **开源 Codex** `e22a98b11ee8`： [轮次参数](../../../codex/codex-rs/app-server-protocol/src/protocol/v2/thread.rs#L2029) · [索引与回放分支](../../../codex/codex-rs/app-server/src/request_processors/thread_processor.rs#L3659) · [兼容路径说明](../../../codex/codex-rs/app-server/src/request_processors/thread_processor.rs#L3707) · [缺省与上限](../../../codex/codex-rs/app-server/src/request_processors/thread_processor.rs#L6555) · [延迟输出条件](../../../codex/codex-rs/app-server/src/request_processors/thread_processor.rs#L6834) · [读取轮次](../../../codex/codex-rs/thread-store/src/local/thread_history/read.rs#L126) · [分段 SQL](../../../codex/codex-rs/thread-store/src/local/thread_history/segment_paging.rs#L169)。这是协议和存储语义的交叉证据，不认定为安装包内同一原生构建。
- **Aether** `399fb2ee575a` 工作树：[Work 装配](../../src/renderer/src/features/sessions/runtime.ts#L479) · [快照请求](../../src/renderer/src/core/engine/useChat.ts#L1937) · [重放](../../src/renderer/src/core/engine/chat-recovery.ts#L55) · [逐次合并](../../src/renderer/src/core/engine/root-run-state.ts#L222) · [单次扫描](../../src/renderer/src/core/engine/root-run-state.ts#L95) · [合并展示历史](../../src/renderer/src/core/engine/display-history.ts#L244) · [翻页条件](../../src/renderer/src/core/engine/complete-display-history.ts#L142) · [目录转布局行](../../src/renderer/src/features/conversation/ConversationView.tsx#L1209) · [估高和行数](../../src/renderer/src/features/conversation/ConversationTurnWindow.tsx#L50) · [预取](../../src/renderer/src/features/conversation/conversation-history-prefetch.ts#L21) · [导航](../../src/renderer/src/features/conversation/MessageNav.tsx#L33)。
- **引擎** `d4c1959eb3bb` 工作树：[启动档位](../../../ai-agent-engine/src/core/runtime-profile.ts#L1046) · [普通快照](../../../ai-agent-engine/src/api/http/routes/chat.ts#L2688) · [附加展示页](../../../ai-agent-engine/src/api/http/routes/chat.ts#L2733) · [另取展示页](../../../ai-agent-engine/src/api/http/routes/conversation.ts#L265) · [运行记录](../../../ai-agent-engine/src/storage/root-runs/index.ts#L274) · [响应轻量化](../../../ai-agent-engine/src/api/http/initial-display.ts#L21) · [JSONL 恢复](../../../ai-agent-engine/src/storage/conversation/jsonl-history.ts#L578) · [展示索引](../../../ai-agent-engine/src/storage/conversation/jsonl-history.ts#L1450) · [正文还原](../../../ai-agent-engine/src/storage/conversation/history-blobs.ts#L75) · [SQLite 展示页](../../../ai-agent-engine/src/storage/conversation/history.ts#L473) · [锚点选择](../../../ai-agent-engine/src/storage/conversation/display-history.ts#L76)。两仓均有既存未提交改动，行号按调研时工作树标注。

### 怎样复测

1. 参照 [引擎已有隔离用例](../../../ai-agent-engine/src/api/http/routes/__tests__/initial-display-http.test.ts#L20)，独立临时数据库、`HISTORY_BACKEND=jsonl`、无活动流；用 `writeForkedSession` 和 `insertClonedRuns` 构造上述样本。摘要组在最后 10 轮前插入压缩摘要。写入、启动、预热不计入时长。
2. Fastify 注入 `GET /chat/snapshot?sessionId=…&initialDisplay=1`，记录第一次和 5 次热读中位数。穿插请求 `/conversation/display`，按首条用户消息锚点取 10 轮，启用 `initialDisplay`、`groupRootFollowups`、`groupSteers`。每次断言目录长度和 10 轮展示页。大小取未压缩 HTTP 响应体，MB 为十进制。首次指该会话第一次走路由，**不是清空系统磁盘缓存**。另跑独立计数器验证读量，不混入时延样本。
3. 离线 Edge 159，打包当前前端生产模式函数。以同一份合成响应分别测解析、`restoreChatSnapshot`、展示页合并/导航，再挂真实 `ConversationTurnWindow` 统计行数。2,000 和 5,000 轮未压缩恢复各 3 次，其他恢复各 5 次，报告中位数。固定高度行只用于验证窗口，不代表实际 Markdown 渲染；未覆盖 Electron 主进程、真实 IPC、用户私有数据、键入或滚动帧率。
