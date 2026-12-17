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

## 定位失败

默认 Playwright 使用 `list` 报告，输出目录为 `.e2e-tmp/default-results/`，失败时保留 trace。专项配置或命令行参数可能覆盖默认值，以本轮输出为准。

1. 先区分预构建失败、测试收集失败、应用启动失败和断言失败。前置步骤失败不能算作业务用例已运行。
2. 查看首个相关报错、主进程和渲染进程日志，结合本轮实际轨迹文件执行 `npx playwright show-trace <轨迹文件路径>`。没有生成轨迹时直接使用日志定位。
3. 核对预期行为、选择器和实际副作用，再决定修产品还是测试。按文件和名称定向复现，必要时用 `--repeat-each=3` 排查偶发问题。
4. 报告实际执行范围、结果、跳过原因及未验证风险。无法区分既有问题与本次回归时，明确说明，不把环境猜测当作结论。
