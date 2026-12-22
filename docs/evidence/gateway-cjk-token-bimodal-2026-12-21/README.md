# Gemini 4 输入 token 跳变：复现与验收

<!-- documentation-status: point-in-time -->
> 实测基准：2026-12-21。脚本能重放固定请求，不能保证服务端始终返回与历史测试相同的结果。复现目标是：**同一型号、同一入口、同一请求体，长中文的输入 token 出现两个整数，差恰好为 701**。

## 1. 准备

1. 安装 Node.js 18 或更新版本。把终端切换到本说明所在目录，确认 `repro-cjk-token-bimodal.mjs` 在同一目录。无需安装依赖或启动 Aether。
2. 使用有权限的测试账号，确认所填入口实际路由到对应型号。`NEON_BASE_URL` 填接口前缀，例如 `https://your-gateway.example/v1`；不要附加 `/chat/completions` 或 `/responses`。下文的 `.example` 地址须替换为实测入口或服务方提供的等价入口。
3. 在当前终端注入入口所需的凭据：用 `NEON_API_KEY` 发送 Bearer 凭据，或用 `NEON_EXTRA_HEADERS` 提供请求头 JSON（值必须是字符串）。切换入口时同时切换凭据，清除不再适用的变量。不要把凭据写进脚本或提交到仓库。

脚本自动生成合成文本。每组请求固定正文、系统提示词、工具定义、采样设置和输出上限，逐条发送，不带历史消息或续接 ID。同组只序列化一次请求体，并打印 `body_sha256`。**同一型号、协议、测试组重跑时哈希应一致；跨协议的 JSON 结构不同，不比较哈希是否相同。**

## 2. Neon：重放原始五组实验

先在 Neon 的直连入口执行。以下命令使用 PowerShell；每次执行前确认当前终端的凭据与入口匹配。

```powershell
$env:NEON_BASE_URL = 'https://your-chat-gateway.example/v1'
$env:NEON_MODEL = 'gemini-4-neon'
$env:NEON_PROTO = 'chat'
$env:NEON_SUITE = 'report'
$env:NEON_REPEAT = '12'
node .\repro-cjk-token-bimodal.mjs
```

再用 Neon 的另一个已验证入口执行一次。只替换接口前缀、协议及对应的鉴权，保持同一型号和分组：

```powershell
$env:NEON_BASE_URL = 'https://your-responses-gateway.example/v1'
$env:NEON_PROTO = 'responses'
node .\repro-cjk-token-bimodal.mjs
```

两条链路**分别验收**。本组使用固定英文系统提示词、一个工具定义、输出上限 `8`、非流式。每条链路默认发 36 次请求；`NEON_REPEAT` 只调整 C 组。

| 组别 | 用户文本 | 次数 | Neon 历史实测输入 token |
| --- | --- | ---: | --- |
| A | 180 行英文，14,839 字符 | 6 | `4133`，单值 |
| B | 90 行中文，3,955 字符 | 6 | `3694`，单值 |
| C | 180 行中文，7,995 字符 | 12 | `7374 / 8075`，差 `701` |
| D | 90 行中文主体逐字符插入空格，保留末尾指令，共 7,903 字符 | 6 | `6203`，单值 |
| E | 300 行中文，13,395 字符 | 6 | `12294 / 12995`，差 `701` |

D 是固定对照样本，不是给 C 的 180 行原文加空格。先按表重跑，不要用自己的文档替换模板。

## 3. Hydrogen：重放多模型扫描

Hydrogen 的历史证据来自 **Responses** 入口。原扫描的中文组使用中文系统提示词，和第 2 节仅共用用户文本模板。**不能只在 `report` 模式里把模型名改成 Hydrogen，再用 `7377 / 8078` 验收。**

```powershell
$env:NEON_BASE_URL = 'https://your-responses-gateway.example/v1'
$env:NEON_PROTO = 'responses'
$env:NEON_SUITE = 'scan'
$env:NEON_MODEL = 'gemini-4-hydrogen'
$env:NEON_REPEAT = '12'
node .\repro-cjk-token-bimodal.mjs
```

脚本先发一次 `ping` 预检，再发 12 次 A（英文对照）和 12 次 C（长中文），共 25 次。要重跑首轮扫描，把 `NEON_REPEAT` 设为 `6`。

| 同一 Responses 入口上的模型 | A：英文 | C：长中文 |
| --- | ---: | --- |
| `gemini-4-hydrogen` | `4133` | `7377 / 8078`，差 `701` |
| `gemini-4-neon` | `4133` | `7377 / 8078`，差 `701` |
| `gemini-4-argon` | `4133` | `7377`，未复现 |
| `gemini-4-carbon` | `4133` | `7377`，未复现 |
| `gemini-3.8-flash` | `4070` | `7674`，未复现 |

对照时保持此入口、协议和 `scan` 模式，只替换 `NEON_MODEL`。Argon、Carbon、3.8 Flash 的历史对照各组取 6 个有效样本。扫描数据见 [model-scan-scan123.json](model-scan-scan123.json)。

## 4. 判定与留证

Chat 读取 `usage.prompt_tokens`，Responses 读取 `usage.input_tokens`。输出 token、回复长度、缓存读取量都不能替代输入 token；缺少缓存字段不使输入样本失效。

| 脚本标记 | 怎么判定 |
| --- | --- |
| `MATCH_701` | 有效数达到计划数，且该组恰有两个输入计数，相差 701。C 或 E 命中可复现目标现象；C、E 都命中才支持“两个测试长度都出现相同差值”。A/B/D 等对照应为单值。 |
| `SINGLE_VALUE` | 样本数满足计划，只观察到一个值。对目标组只能记为「本轮未观察到」，不能证明没有问题。必要时保持配置不变，将 C 组加到 24 或 36 次；不要合并不同协议、模板或型号的样本。 |
| `OTHER_VARIATION` | 计数有波动，但不是固定差 701 的双值形态；单独记录。 |
| `INSUFFICIENT` | 有 HTTP 错误、超时或无有效 `usage`，导致样本不足。先处理入口、权限或响应问题，再重跑同一组；不要记为未复现。脚本退出码 `1`。 |

`MATCH_701` 不要求出现顺序或高低值频率与历史相同。若两档都偏离历史绝对值、但差仍为 701，记为「形态复现，绝对值变化」，同时记录入口和版本。每轮留存测试时间、型号、协议、入口别名、每组的 `body_sha256`、逐次计数、有效/计划数及判定，不附鉴权头或请求/回复正文。

## 5. 可选：复核 Grok 为什么没有并入此问题

在支持这两个模型的同一 Responses 入口运行下面两次。网关若使用别名，确认它分别映射到 Grok 4.6 和 Neon，记录所用模型名。

```powershell
$env:NEON_BASE_URL = 'https://your-responses-gateway.example/v1'
$env:NEON_PROTO = 'responses'
$env:NEON_SUITE = 'grok-control'
$env:NEON_REPEAT = '8'
$env:NEON_MODEL = 'grok-4.6-zen'
node .\repro-cjk-token-bimodal.mjs
$env:NEON_MODEL = 'gemini-4-neon'
node .\repro-cjk-token-bimodal.mjs
```

| 组别 | 用户文本 | 温度 | 请求的输出上限 |
| --- | --- | --- | ---: |
| A | 180 行英文 | 默认（不传） | 8 |
| B | 180 行英文 | 0 | 8 |
| C | 180 行中文 | 默认（不传） | 8 |
| D | 180 行中文 | 0 | 8 |
| E | 一句英文 | 默认（不传） | 8 |
| F | 180 行英文 | 0 | 400 |

逐次对应输入、总输出、思考 token、回复字符数和结束状态。历史上 Grok 的 B 组 8 次总输出均为 `250`，输入仍有 `5205 / 5206` 两个值；E 组的极短输入也会波动。Neon 的温度 0 中文组仍为 `7374 / 8075`，差 `701`。因此没有把 Grok 并入 Gemini 的问题；**温度 0 和输出计数相同都不证明回复正文相同，也不足以判断 Grok 波动的内部原因。** 见 [grok-control-grok1.json](grok-control-grok1.json)。
