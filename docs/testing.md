# Aether 测试与环境指南

从要证明的行为出发，选择能观察到结果的测试。以下是可选路径，不是一套需要依次执行的命令。命令均在仓库根目录运行，实际脚本见 [package.json](../package.json)。

## 选择验证范围

| 改动 | 首选证据 | 需要扩大范围的情况 |
| --- | --- | --- |
| 文案、样式、说明 | 内容、链接、实际布局和相关主题 | 影响共享组件、窄屏、键盘操作或公开契约 |
| 纯逻辑 | Vitest 定向用例，覆盖正常值、边界与失败 | 依赖 Electron、IPC 或真实文件状态时增加集成验证 |
| 共享状态或类型 | 主要调用方、状态转换、类型检查 | 涉及持久化时验证旧数据、重启和恢复 |
| 点击、键盘、拖放、选择 | 在真实窗口执行操作，断言最终效果 | 涉及共享快捷键或焦点时覆盖相邻场景 |
| IPC、引擎、Monaco、xterm、PTY | 使用最新构建运行相应 Electron 用例 | 覆盖通信失败、断连恢复或环境能力缺失 |
| 权限、数据、并发 | 正常、拒绝、中断与恢复，确认没有意外副作用 | 跨版本或跨进程时补充兼容和回退验证 |
| 性能 | 相同环境、数据规模和操作下对比响应与资源消耗 | 专项探测未覆盖目标时补充真实场景测量 |

## 找到并运行相关测试

先从改动模块附近的测试和已有用例名称定位，不维护固定文件清单或通过数。已有的 Playwright 纯逻辑测试可以直接定向运行；新增纯逻辑优先考虑 Vitest。不依赖桌面窗口的测试无需为此启动 Electron。

```sh
# Vitest：一次运行、按文件名片段筛选、开发时监听
npm test
npm test -- <文件名片段>
npm run test:watch

# 列出默认 Playwright 配置实际收集的用例，不执行测试
npx playwright test --config e2e/config/playwright.config.ts --list

# 以下各行是不同选择：构建后按文件、按标题或按预设核心集合运行
npm run test:e2e -- e2e/inline-code-preview-ui.spec.ts
npm run test:e2e -- -g "主对话四类内容块调整尺寸"
npm run test:e2e:core
```

将尖括号占位符替换为实际值。Windows 下优先使用 npm 的 Vitest 入口，[启动脚本](../scripts/run-vitest.mjs) 会统一工作目录与入口盘符大小写。

### 构建与测试的依赖

- `npm run typecheck` 检查 Node 和 Web 类型。`npm run build` 依次执行文档检查、站点构建、类型检查和 Electron 构建，无需在同一版本重复这些步骤。
- Electron 用例加载 `out/`。`npm run test:e2e`、`npm run test:e2e:core` 和 `npm run perf:work` 各自有预构建脚本。后者只适用于探测脚本覆盖的场景。
- 直接调用 Playwright、`npm run test:e2e:headed` 或 `npm run test:e2e:ui` 不会自动构建。运行真实窗口用例前，先确认产物对应当前源码；源码变动后重新构建。已有最新产物时可直接定向复跑：

```sh
npx playwright test --config e2e/config/playwright.config.ts e2e/inline-code-preview-ui.spec.ts -g "主对话四类内容块调整尺寸"
```

公开文档使用 `npm run docs:check` 和 `npm run docs:test`；后者会构建站点并运行专项浏览器测试，不等同于应用构建或契约检查。配对引擎、快照审阅及站点验证见[维护说明](plugin-api/maintenance.html#change-review)。

## Electron 环境与隔离

- [默认配置](../e2e/config/playwright.config.ts) 使用单个 worker。应用有单实例锁，实例还可能争抢引擎端口；不要并行启动多套真实窗口测试。
- 使用用例自己的临时数据目录和独立引擎端口，避免连接常驻开发实例。以当前夹具为准，等待引擎就绪信号，不把固定端口或启动耗时当作契约。
- 终端测试先区分 PTY 创建失败和 shell 尚未就绪。Windows 上 PowerShell 冷启动可能较慢；出现 `Cannot launch conpty` 时检查运行环境与创建结果，不预设沙箱一定不支持。确认能力缺失后，验证错误被如实告知，或注明原因跳过依赖该能力的部分。未知错误仍按失败处理。
- Electron 的设备像素比可能不是 1。描边等尺寸按可接受范围判断，必要时断言样式而非固定像素值。

## 编写可复现的用例

- 在 spec 开头说明覆盖的行为。断言应能识别回归：拖放后检查目标文件，替换后读取实际内容，异步落盘用 `expect.poll` 等待。
- 等可观察的就绪条件，避免固定延时。例如打开快速搜索后先等目标条目出现，再按回车。
- 共享窗口时显式建立初始状态：展开目录前检查 `aria-expanded`，虚拟列表定位前重置滚动位置，结束后释放会话和夹具。
- 用例与测试代码沿用已有目录；Playwright 配置放在 `e2e/config/`，优先使用默认配置筛选。可复用诊断脚本放在 `scripts/diagnostics/`。
- 一次性配置、脚本、日志、截图、报告、夹具与测试数据库放在 `.e2e-tmp/<任务名>/`。TypeScript 构建信息放在 `.e2e-tmp/typescript/`，站点验证产物放在 `.e2e-tmp/plugin-api-site/`。
- 检查成功和失败两条路径的实际输出。保留必要诊断证据，清理自建夹具；迁移后同步修正引用。只删除确认无隐藏内容的空目录，逐层处理，跳过链接、联接点、依赖和运行数据目录。

## Windows 自动更新工程验收

从桌面仓库根目录执行。使用支持直接加载 TypeScript 的 Node.js（已测试 Node 24）。完整检查还需要同级 `../ai-agent-engine` 及两个仓库各自的依赖、Playwright、Windows x64、.NET Framework 编译器、系统 tar、electron-builder 缓存的固定版本 NSIS 3.0.4.1，以及 PATH 或 Git for Windows 提供的 OpenSSL。

| 命令 | 范围 |
| --- | --- |
| `npm run test:updates` | 桌面更新、退出、HTTPS 源和签名配置拒绝测试 |
| `npm run test:updates:lab` | 仅临时 Ed25519 夹具；不会使用预置的 Windows 证书。成功不代表 Authenticode 通过 |
| `npm run verify:updates` | 合并定向测试、双仓类型、引擎迁移及准入、契约只读检查、文档构建和交互、桌面构建、原生实验室。不会自动审阅快照 |

结果在 `.e2e-tmp/update-lab/run-*/report.json`；原生场景另见同次控制台打印的 `native-*/report.json`。退出码 `0` 仅代表所选范围成功，`1` 表示有失败，`2` 表示无其他失败但可信签名未运行。多个检查同时失败时按明细判断。

实验室将两个仅写临时目录的 NSIS 包交给发行检查脚本，再由仅监听 `127.0.0.1` 的 HTTPS 服务签发实验清单。下载子进程单独信任本轮 TLS 证书，退出时关闭服务。兼容性审阅 JSON 必须包含 `from`、`to`、`previousSha512`、`targetSha512` 和 `compatibility`；两份 SHA-512 均为标准 Base64，必须对应最终两个安装包。示例与拒绝用例见 `scripts/update-lab/transport.mjs`。`desktop` 表示桌面读写契约，`full` 与 `coordinationOnly` 分别匹配两种引擎迁移分支，不能互换。只有已确认支持回退且无需迁移或迁移向后兼容的版本对才能自动安装。不得以夹具记录代替发行审阅。

**可信签名夹具**只在获准、可销毁且已预配置测试信任的 Windows 虚拟机内运行。预先准备专用代码签名证书（当前测试用户的 My 存储）、受信任的本机 HTTPS RFC 3161 服务和经批准的 SignTool。仅在该虚拟机当前进程配置 `AETHER_LAB_DISPOSABLE=yes`、`AETHER_LAB_SIGNTOOL`（绝对路径）、`AETHER_LAB_SIGN_THUMBPRINT`（40 位十六进制）、`AETHER_LAB_SIGN_SUBJECT`（完整 Subject，格式 `CN=Aether Lab Only <字母数字或连字符标识>`）、`AETHER_LAB_SIGN_TIMESTAMP_URL`（`https://127.0.0.1:端口/路径`），再运行 `npm run verify:updates`。脚本不安装根证书，不能用生产证书代替，也不会将不受信任的签名计为通过。虚拟机型号检查只是防误用，隔离边界由环境提供者确认。

原生夹具复用事务代码，模拟退出许可和故障信号，以实际文件替换后、事务提交前退出进程测试中断。中断后应暂停、不重放。即使夹具全通过，也需另在隔离机用完整 Aether 包及专用测试数据验证真实退出、多实例阻止、启动健康确认、回滚后数据可读和后续版本更新。未通过前不认定阶段验收完成。

### 本机连续发布（Windows x64 稳定版）

1. 在独立终端运行 `npm run updates:serve`，仅监听 `https://127.0.0.1:47831`，Ctrl+C 停止。`npm run updates:status` 核对已发布版本对和连接数。服务只读，不能通过 HTTP 上传或要求客户端安装。
2. 在同一 Windows 用户环境配置获批的 `AETHER_WIN_SIGNTOOL`、`AETHER_WIN_SIGN_THUMBPRINT`、`AETHER_WIN_SIGN_SUBJECT`、`AETHER_WIN_SIGN_TIMESTAMP_URL`。执行 `npm run build:win:local`，复用签名发行检查，在主进程构建时绑定本机 TLS 证书和发行公钥。首次安装这个基线版本一次，保留整个输出目录；不需要先卸载。未绑定的旧客户端、开发进程和隔离测试实例不会接收通知。
3. 提高应用稳定版版本号，再次 `npm run build:win:local`。审核新旧版本数据兼容性，将两份 `latest.yml` 中实际安装包的 SHA-512 与上文兼容性字段写入审阅 JSON。执行 `npm run updates:publish -- <新版发行目录> <当前版发行目录> <审阅JSON>`。必须是同一来源的签名候选包；此操作不向公网发布。检查失败不切换版本。禁止同版本换包，客户端落后多版时按已审阅的版本对逐次升级。
4. 开启稳定版自动检查后，连接和发布通知会触发检查；也可在「设置 → 基础 → 应用更新」手动检查。下载与安装仍受原偏好、空闲门禁和签名校验约束。状态中的连接数并不是安装成功回执，重启后核对版本和数据。

`%LOCALAPPDATA%\\aether-code\\local-update-feed` 保存 DPAPI 保护的本地服务身份与发布记录，不能提交到代码仓库。TLS 有效期 365 天，到期前需安排新身份与客户端重新绑定；丢失或重置身份后旧客户端不能自动改信。首次签发需要 OpenSSL；不需要把测试根证书装入本机信任库。服务关闭时仍能发布，重启后会载入签名记录。只供本机使用，不能代替完整签名安装与正式分发验收。

## 定位失败

默认 Playwright 使用 `list` 报告，输出目录为 `.e2e-tmp/default-results/`，失败时保留 trace。专项配置或命令行参数可能覆盖默认值，以本轮输出为准。

1. 先区分预构建失败、测试收集失败、应用启动失败和断言失败。前置步骤失败不能算作业务用例已运行。
2. 查看首个相关报错、主进程和渲染进程日志，结合本轮实际轨迹文件执行 `npx playwright show-trace <轨迹文件路径>`。没有生成轨迹时直接使用日志定位。
3. 核对预期行为、选择器和实际副作用，再决定修产品还是测试。按文件和名称定向复现，必要时用 `--repeat-each=3` 排查偶发问题。
4. 报告实际执行范围、结果、跳过原因及未验证风险。无法区分既有问题与本次回归时，明确说明，不把环境猜测当作结论。
