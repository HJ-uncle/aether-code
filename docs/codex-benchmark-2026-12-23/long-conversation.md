# 长会话为什么卡：Codex 怎样加载历史，Aether 时间花在哪

**2026-12-23 · Windows · 同一会话的打开、向上翻页和跨段跳转**　[返回能力矩阵](index.html#matrix)

<a id="window-update"></a>
## 2026-12-24 更新：已完成的长会话，先显示答案

**目前可以直接看最近的回答，想看过程再展开，想看早期消息可以直接跳转。** 这次改的是 Aether 客户端和引擎的工作树，尚未发布。分页只改变浏览方式，不删记录，也不改变发给模型的上下文。下方 [01–06 节](#scroll) 保留 12 月 23 日的调研、图解和各阶段基线；涉及新实现和速度时，以本节为准。

### 从点击到正文出现

用三份正式历史的隔离副本，在同一台 Windows 机器上做前后对照。每组重启测试引擎和 Electron，按相同顺序打开各样本一次。快照大小为首个 `chat/snapshot` 的响应字节数，不是整次交互的网络总量。

| 已完成的会话 | 优化前 | 优化后 | 快照字节数：之前 → 之后 |
| --- | ---: | ---: | ---: |
| 刚结束的长任务 | 1,099 ms | **374 ms** | 3,035,719 → 516,748 |
| 单轮含 1,120 次工具调用 | 1,115 ms | **284 ms** | 11,458,026 → 47,007 |
| 包含子代理的任务 | 589 ms | **333 ms** | 2,785,219 → 879,671 |

**最终构建复测：** 单独启动 7 次 Electron，每次先进入一个会话，再首次切入另外三个会话，随后做三次缓存回切。保留引擎索引和操作系统缓存。42 次均核对了目标会话、末条回复标识、非空正文和非忙碌状态。

| 操作 | 次数 | 中位数 | P95 | 最快–最慢 |
| --- | ---: | ---: | ---: | ---: |
| 当前客户端进程首次切入，需读快照 | 21 | **232 ms** | 254 ms | 96–256 ms |
| 命中客户端缓存后切回 | 21 | **26 ms** | 27 ms | 23–29 ms |

计时从侧栏按下鼠标，到目标会话出现新正文且切换与加载提示消失。P95 取排序后第 20 个值。使用真实 Electron 和引擎的历史读取接口，完成事件由测试服务重现，未实际调用模型。这里不测整机冷启动，也不是首次键入延迟。用户反馈的 5–10 秒卡顿没有在这组基线中原样复现，不能把它当成优化前的实测值。

### 为什么变快，哪些操作已验证

- **先返回答案。** 对可安全分页的已结束会话，首屏最多 3 轮，消息正文按 384 KiB 软预算取舍。同一个快照只传一次正文，目录引用这些记录。完整末轮、变更清单和附件等仍可能使总响应超过预算。JSONL 首次建立内存索引仍需扫描；SQLite 在投影后再裁剪，不等于只读 3 轮磁盘记录。
- **按需看过程。** 可以一一配对的长工具链先显示总步数，展开每页最多 50 步。1,120 步样本实测顺序是 1,071–1,120 → 1,021–1,070 → 1–20 → 1,071–1,120。首个快照模拟 503 后可重试；过程页连续两次失败后可局部重试，答案不消失。补回思考内容不会折起已展开的过程。追问、重试、结果不全等不适合拆分的记录保留兼容路径。
- **直接跳到想看的地方。** 导航保留完整目录，未读取的连续区间只占一个位置。按滚动方向预取，优先保留视口附近、焦点及选择内容；正文缓存按 96 轮和约 16 MiB 软预算回收，不是进程内存上限。会话内查找用原消息标识和文本偏移映射合并回复，实测两次连续命中均有可见高亮；切走再回来，原阅读锚点偏差 0 像素。
- **不替关闭的面板读全历史。** 画布等需要完整记录的面板按实际显示状态请求。26 轮样本关闭画布时静置没有额外补页，打开后才补读 6 页。单轮复制与全选导出会单独取回完整过程，不会替换当前阅读页。隔离测试中分别生成 1 轮和 3 轮结果，拦截剪贴板与下载，不写入正式聊天内容。
- **防止启动时列表变空。** 复测发现，首页可能在本地会话列表返回前先保存空列表。人为延迟读取 850 ms 后复现，修复后同一测试可恢复原任务；另一次模拟读取失败，确认已存任务仍在，点击「重试」后恢复。只让会话界面等待首次读取，外壳和引擎并行启动。此修复用于防止覆盖，不会自动还原此前已丢失的索引。

### 5,000 轮压力测试与下一步

匿名合成样本使用真实 Electron、IPC、本机 HTTP 测试服务和隔离 SQLite，不代表真实模型或引擎吞吐。一次新进程启动到正文稳定为 **1,422 ms**。静止时目录有 5,000 轮，布局和挂载均为 4 行（3 轮和 1 个缺口），未额外请求正文页。直接往返第一轮和最后一轮共读取 4 页，最多布局 16 行。滚轮阶段帧回调间隔 P95 为 **7.3 ms**，未观察到长任务。该值不是 FPS，且本轮同时改进了压测服务，不宜与早期 v17 数字直接计算提速比。

| 接下来要验证的场景 | 为什么还不能算完成 |
| --- | --- |
| 从首页返回、运行中和等待审批的任务 | 合成会话从首页返回耗时 286 ms，其中有一次 173 ms 长任务。运行与审批仍用完整恢复，已验证事件游标和审批卡，但尚未覆盖真实断线重连全过程。 |
| 持续快滚、图片、超长差异、长时间内存 | 当前系统没有可拖动的原生滚动槽，未验证原生滑块。打开画布或成果面板仍可能读完所有轮次。 |
| 修改历史后的恢复 | 搜索、分支、撤销和压缩有定向用例，还要组合验证桌面端删除、回滚、重试、分支、切换与重启，不应只用响应变小判断正确性。 |

**复测入口。** 先构建客户端并准备已审阅的脱敏样本，输出目录每次换新；下面只测单个长会话，不表示已验收 1,000 个侧栏任务。示例：`node scripts/diagnostics/conversation-scale-probe.mjs --app-entry out/main/index.js --sample .e2e-tmp/conversation-scale/sample.json --turns 5000 --scenario turns --snapshot-mode window --output .e2e-tmp/conversation-scale/recheck-01`。查看 `turns/result.json` 中的 `phases`、`integrity`、`scrollChecks` 和 `validationFailures`。此命令不包含上面的私有历史副本对照或故障注入。

**代码入口。** 引擎：`src/api/http/routes/chat.ts`、`src/storage/conversation/process-window.ts` 和 `jsonl-history.ts`。客户端：`src/renderer/src/core/engine/useChat.ts`、`features/conversation/message-nav.ts`、`ConversationView.tsx`、`MessageContent.tsx`；启动保护在 `app/ApplicationShell.tsx` 和 `core/platform/off-thread-storage.ts`。两端须配套构建，旧协议仍可走兼容路径。

### 2026-12-23 调研原稿与分阶段基线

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
## 03　Aether：导航索引与首屏正文分离，旧轮次按锚点再读

| 位置 | 实际执行 | 对加载的影响 |
| --- | --- | --- |
| Work 打开 | `useChat` 发 `GET /chat/snapshot?initialDisplay=1` | 无活动流且没有未完成运行时，快照附带轻量展示页；运行中或读取失败自动回退到完整快照 |
| 持久态快照 | `getDisplayHistory` 保留完整轮次目录，但只物化最近 10 轮正文；`runs` 与 `executionRecovery` 只带首屏需要的最多 12 个 RootRun | 首屏不再把整段历史正文和 5,000 条运行状态一起复制到渲染进程；旧轮次由 `/conversation/display?anchorMessageId=...` 补回 |
| JSONL / SQLite | 两种后端都支持展示页、锚点分页和正文延迟读取；`RootRunStore.listForDisplay` 只按当前页的 `runId / turnId / userMessageId` 查运行状态 | 展示页不再每翻一页扫描整个 RootRun ledger；普通无 `initialDisplay` 请求仍保持完整历史契约 |
| 工具 / reasoning 输出 | `/chat/snapshot` 的通用 inlineLimit 是 **8 KiB**；展示页存储层对工具正文使用 **16 KiB** 阈值，对 assistant reasoning 使用 **1 KiB** 阈值，分别返回 `deferredBody` / `deferredReasoning`；大文件变更内容同样可延迟读取 | 首屏只传状态、引用和大小；打开某条工具结果或“过程”时再补读，不把所有大正文灌进首屏 |
| 跨进程前的数据 | 首屏包含完整导航目录、最近 10 轮的 `history` / `displayHistory.messages`，以及有界的 RootRun 恢复索引 | 目录可以很长，但正文、工具输出和运行状态不再随总轮数线性复制；当前 5,000 轮合成快照约 **30 KB** |
| 前端恢复 | `restoreChatSnapshot` 只重放首屏历史和有界恢复索引；`applyRootRuns` 使用一次建索引的批量路径，审批、续接和异常形态保留兼容回退 | 首屏同步工作量与已物化页面近似相关；旧轮次加载后再合并对应 RootRun，不需要先恢复整段消息 |
| 合并与分组 | `mergeDisplayHistory` 合并已缓存页、当前 live turn 和页内 `rootRuns`；翻到旧页时按稳定消息 ID 增量加入缓存 | 不会因首屏目录很长而挂载全部消息；分页结果带自己的 RootRun 状态，retry / rollback / delete 仍使用稳定 ID |
| 页面与导航 | `ConversationTurnWindow` 为全部目录构造估高轨道，但只挂载可视区域附近约 4–24 行；预取、锚点补偿和目标定位沿用 | 5,000 轮合成验证中布局行 5,000、实际挂载 4 turns / 8 messages、滚动高度 800,000 px；滑块长表示导航轨道，不表示正文已全部加载 |

普通补页使用 `/conversation/display`、`limit=10` 和可选的 `anchorMessageId`；无锚点取最近十轮，有锚点从目标起向后切页。完整加载和部分导出等操作可显式补齐。**把 10 改成 5、把 24 改成 12、单独换滚动条样式，都绕不过上面的快照和状态恢复。**

### 本轮已落地的实现

1. **引擎首屏分页**：`/chat/snapshot?initialDisplay=1` 与 `/conversation/display` 共享展示页投影。导航目录仍完整保留，正文默认最近 10 轮；`history`、`displayHistory.messages`、工具输出和变更内容均可延迟读取。
2. **运行状态按页关联**：RootRun 不再在每次展示请求中全量扫描。页内通过 `runId / turnId / userMessageId` 建选择器，SQLite 走有索引的 `listForDisplay`；首屏只保留最多 12 个恢复 RootRun，旧页返回自己的 `rootRuns`。
3. **客户端批量恢复与虚拟列表**：恢复阶段只处理已物化正文，RootRun 先建索引再批量投影；`ConversationTurnWindow` 只挂载视口附近的行，未加载的轮次使用估算高度保留滚动位置。
4. **兼容边界**：普通快照、搜索、导出、回滚和删除没有改成“只看 10 轮”；有活动流、未完成运行或展示页异常时继续走完整恢复路径。首屏缩小恢复索引的旧轮次语义由锚点补页回填，并已加入回归用例.
5. **缓存一致性**：乐观删除会同步清理展示页的 `rootRuns`、正文、目录和 loaded body，失败时用原快照恢复，避免被删 turn 的 RootRun 在下一次合并中复活。

<a id="bench"></a>
## 04　三组本机实验，分别定位两种卡顿与优化后效果

使用隔离目录和纯合成记录。仅 Aether 侧计时，Codex 是代码分析；没有访问真实会话、抓取账号流量或测量官方客户端端到端延迟。表中接口列是 Fastify 进程内请求，恢复列是 Edge 中的同步函数。两者均不是点击到首帧，也不能直接相加当用户等待时间。 前两组保留为优化前定位基线；C 组是当前工作树重新构建后的 Electron 合成验收。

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

### C. 当前落地后：首屏、恢复和真实 Electron 窗口

当前实现用 5,000 轮、每轮两条首屏可见消息的合成响应，在生产构建的 Electron 渲染进程中复测。服务端另用 5,000 个 RootRun 测量 `initialDisplay` 快照；不会把 5,000 轮正文伪装成“已加载”。

| 项目 | 50 轮 | 500 轮 | 5,000 轮 |
| --- | ---: | ---: | ---: |
| 首屏快照未压缩大小 | 约 30 KB（与总轮数无关的 fixture） | 约 30 KB | **30,059 B** |
| `displayHistory.turns` 导航目录 | 50 | 500 | **5,000** |
| `loadedTurnIds` / 正文消息 | 10 / 20 | 10 / 20 | **10 / 20** |
| `runs` / `executionRecovery.runs` | 12 / 12 | 12 / 12 | **12 / 12** |
| 解析 / 恢复中位 | 0.1 / 0.1 ms | 0.1 / 0.1 ms | **0.9 / 0.1 ms** |
| 布局行 / 实际挂载行 | 50 / 9 | 500 / 9 | **5,000 / 4 turns / 8 messages** |
| 估算滚动高度 | 8,000 px | 80,000 px | **800,000 px** |
| 首次组装中位 | 0.3 ms | 0.4 ms | **2.2 ms** |

引擎合成测量同时得到：`executionRecovery` 约 **7,240 B**、`displayHistory` 约 **10,850 B**、首次路由耗时约 **124.85 ms**（含本地进程内读取，不含夹具建立）。这是“传输与恢复已经有界”的证据，不是官方 Codex 端到端延迟，也不是 Markdown、图片、Electron 主进程和真实 IPC 的完整压力测试。
**如何判断自己的会话：** 如果只有几十轮但执行过程长，优先看引擎扫描与工具正文读取；如果有成百上千条运行记录且未压缩，优先看前端恢复长任务。两种现象可能叠加，截图本身不能确定哪一项占主导。

### C-2. v11 基线与当前 v17：把“每页到达都重渲染”和 RootRun 累积改成有界缓存

这是同一份 **5,000 轮 / 1,000 个隔离会话夹具**上的两个 synthetic Electron 运行，不是 Codex 官方抓包，也不是用户真实会话。两次都使用生产构建、`snapshot-mode=tail`、reasoning 延迟正文和 10 轮展示页；滚轮动作是固定的 48 次、每次 650 px，不能当作完整滚到第 0 轮的证明。

| 指标 | v11（每个后台页到达都提交） | v17（当前工作树） | 变化 |
| --- | ---: | ---: | ---: |
| 滚轮阶段耗时 | 13,952 ms | **7,235 ms** | 约 **48% 更短** |
| rAF 间隔 P95 | 187.7 ms | **54.1 ms** | 约 **71% 更低** |
| long task 次数 / 总时长 | 102 / 10,903 ms | **41 / 2,491 ms** | 总时长约 **77% 更低** |
| JS heap（滚轮阶段末） | 169 MB | **217 MB** | 无强结论；未强制 GC |
| 目录 / 实际挂载 turn | 5,000 / 4 | **5,000 / 4** | 虚拟窗口没有退化 |
| 实际挂载消息 | 8 | **8** | 仍保持有界 |

优化点不是把历史裁掉，而是把“权威缓存”和“React 可见状态”分开：后台 `/conversation/display` 页返回后立即写入 `displayHistoryRef`，但 UI 提交使用 **32 ms 有界合并**，同一小时间窗内只提交最新快照；前台定位、展开过程、切换会话和删除/回滚仍然立即提交。这样一页一个 `setDisplayHistory` 的长会话不再把 500～700 次页读取变成 500～700 次完整 React 树重算。v17 还修正了一个缓存边界漏洞：正文 map 已经不超过 96 条时，合并到 `cache.page.rootRuns` 的旧运行对象仍可能继续增长；现在 RootRun 与保留正文一起裁剪。

同时把延迟 reasoning 的“展开过程”回调提到稳定的 `useCallback`，避免每次父级更新都让 `SessionMessage` 因为 inline callback 失去 memo 命中。v16 → v17 的隔离复测中，滚轮阶段从 7,649 ms 降到 7,235 ms，rAF P95 从 70.5 ms 降到 54.1 ms；拖动长范围阶段末 heap 从 471 MB 降到 127 MB。后两项没有强制 GC，主要用于发现“访问越多，RootRun 是否无界累积”的方向性问题，不能当成真实用户机器的固定百分比。当前仍有两个限制：

- v17 仍观察到 41 个 long task；`conversation-native-thumb-full-range` 还有 10 个长任务，说明 Markdown / 工具卡 / 高度测量仍有主线程成本。
- 本次 scroll 结束时最后请求约在 `turn-3484`，没有证明自动滚到了 `turn-0`。这是 probe 的固定手势范围，不是数据缺失；报告必须同时看 `catalogTurns=5000`、`mountedTurns=4` 和 HTTP anchor。

这次改动后，v17 报告保存在 `.e2e-tmp/conversation-scale/dec23-real-5000-v17/`；v15 是上一轮有界提交对照，v11 是未合并后台提交的基线。

<a id="plan"></a>
## 05　建议先做什么，怎样验收

| 顺序 | 建议 | 用什么证明有效 |
| --- | --- | --- |
| P0 · 引擎（已落地） | `initialDisplay` 首屏只物化最近 10 轮，工具 / 变更正文延迟读取；页内 RootRun 通过选择器查询，普通快照契约保留 | JSONL / SQLite 定向测试通过；5,000 RootRun 合成快照 30,059 B，`executionRecovery` 12 条、首屏 history 20 行 |
| P0 · 工具 / reasoning（已落地） | 工具结果、大文件变更和大段 reasoning 使用 `deferredBody` / `deferredContent` / `deferredReasoning`，按消息或变更 ID 补读 | JSONL 与 SQLite 首屏测试通过；首屏不含大正文，展开过程或补读接口返回完整内容 |
| P0 · 客户端（已落地） | `applyRootRuns` 批量索引投影，`ConversationTurnWindow` 保留全目录、只挂载视口附近行；后台页用 32 ms 有界提交，正文与 RootRun 一起限量，旧页按锚点加入 RootRun | Electron 5,000 轮：目录 5,000、挂载 4 turns / 8 messages；v17 滚轮 rAF P95 54.1 ms，长任务总时长 2.49 s |
| P1 · 恢复语义 | 继续扩展 retry、truncate、delete、rollback、pending approval、continuation、重启和跨会话切换的真实链路验收；必要时把旧 RootRun 细节拆成按 ID 的恢复接口 | 每种动作都要证明旧消息、工具状态、运行状态和稳定 ID 不漂移，不能只断言响应变小 |
| P1 · 阅读 | 导航与滚动高度分开。连续空白段用一个可加载缺口；沿用现有虚拟窗口和锚点补偿。先按方向和距离预取，再按稳定 ID 跳转。释放远处正文前保护当前可见、焦点、运行中和选中内容 | 新增更早历史不改变当前消息位置；上翻不重复、不缺失。直跳第一轮不串行下载中间所有页；返回末尾不丢流式更新 |
| P1 · 观测 | 分开记录点击、快照发送/接收、首次正文可见、首个可操作输入、补页耗时、长任务、正文读次数和响应大小；不记聊天文本 | 真实 Electron 冷开/热切分别复测，固定窗口、机器、夹具，至少 20 次报中位与 P95。另测压缩、分叉、子代理、长 Markdown、图片和单轮超大 diff |

**边界：** UI 分页不能裁剪模型上下文，也不能改变导出、搜索、回滚和审计的数据范围。协议要支持旧引擎回退；索引随编辑、清除、分叉和压缩正确失效。切换会话时拒收旧响应，定位失败或加载失败应能原位重试。P0 的首屏、延迟正文、RootRun 按页关联和虚拟列表已经落地；P1 仍需用真实动作链继续验收。

<a id="evidence"></a>
## 06　源码证据与复测口径


### 当前验证结果（2026-12-23）

- 引擎 `npm run typecheck`：通过。
- 引擎定向回归：`conversation-display`、`initial-display-http`、`sqlite-initial-display-http` 共 **21 个测试通过**（SQLite 使用 `--pool=forks --poolOptions.forks.singleFork=true`）。
- Aether `npm run typecheck:web`：通过；`npx electron-vite build`：通过。完整 `npm run build` 未作为本轮性能验收入口重复执行，避免把工作树中已有的公开文档契约变更与本次滚动改动混在一起。
- Aether 长会话定向单元测试：**13/13 通过**，包括 deferred reasoning、RootRun 合并和虚拟窗口。
- Electron 合成长会话：5000 轮导航、虚拟布局和 DOM 上限断言通过；v17 滚轮阶段 7,235 ms、rAF P95 54.1 ms、41 个 long task / 2,491 ms，拖动长范围阶段末 heap 126.9 MB（未强制 GC）。
- `npm run perf:work`：通过；当前默认图形路径没有持续帧丢失（`rafGapsOver34Ms=0` 的样本为主），设置页点击 P95 约 10–20 ms。该探针不是长会话正文验收。
- Windows 下引擎 SQLite 测试用 Vitest `threads` 可能在测试结束时出现 `0xC0000005`；本轮用 `--pool=forks --poolOptions.forks.singleFork=true` 验证，SQLite 专项通过且进程正常退出。这属于测试运行器 / 原生 SQLite 子进程的环境问题，不能把 threads 的异常退出当作业务测试失败，也不能把它报告成完全绿色的默认命令。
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
