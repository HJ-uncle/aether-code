# 全站滚动条统一规范与排查清单

Aether 全站采用统一的 **0 占位悬浮滚动条（Overlay Scrollbar）** 交互机制，契合产品「轻量、精简、快速、跟手、流畅」的核心要求：

- **默认隐藏**：平时不占用任何布局宽度，也不干扰内容阅读。
- **划过或滚动显现**：鼠标划过可滚动区域或容器发生滚动时，在边缘淡入 **4px** 圆角细条（停止滚动 **800ms** 后自动淡出）。
- **悬停/拖拽放大**：鼠标移至 `12px` 宽热区或按住拖动时，滑块在热区内平滑放大至 **7px** 并提亮（`--scrollbar-thumb-hover`），**零布局重排、零内容挤压**。

---

## 一、核心实现与职责划分

| 场景 | 负责模块 | 核心机制 |
| --- | --- | --- |
| **普通 DOM 滚动容器**（面板、列表、对话区、设置、弹窗、浮层） | `src/renderer/src/core/platform/overlay-scrollbar.ts`<br>`src/renderer/src/assets/base.css`<br>`src/renderer/src/bootstrap.ts` | 原生 `::-webkit-scrollbar` 设为 `0` 宽隐藏；全局单例挂载纵向/横向各 1 条 `position: fixed` 悬浮轨道，支持点击跳转、指针捕获拖拽、滚轮透传与动态 `z-index`。 |
| **终端（xterm 6）** | `src/renderer/src/features/terminal/terminal-scrollbar.ts`<br>`src/renderer/src/features/terminal/TerminalView.tsx`<br>`src/renderer/src/features/terminal/terminal-theme.ts` | 复用 xterm 6 自绘 `.scrollbar > .slider`，通过 `createTerminalScrollbarAddon()` 监听 `term.onScroll` 与拖拽状态，用高权重 CSS 统一 `4px → 7px` 细条与放大效果。 |
| **Monaco 编辑器** | `src/renderer/src/assets/base.css`<br>`src/renderer/src/core/editor/editor-theme.ts` | 复用 VS Code 同源 `.monaco-scrollable-element > .scrollbar > .slider`，统一 `4px → 7px` 透明边框内缩放大，颜色取自 `--scrollbar-thumb` / `--scrollbar-thumb-hover`。 |
| **单轴横向滚动容器**（`[data-scroll-axis="x"]`） | `src/renderer/src/core/platform/horizontal-scrollbar.ts`<br>`src/renderer/src/core/platform/horizontal-scroll.ts` | 隐藏原生滚动条并由专用底边浮动条托管（`z-index: 60`），`overlay-scrollbar.ts` 自动跳过该类元素的横向轴。 |
| **流式对话区自动滚底联动** | `src/renderer/src/features/conversation/useSessionConversationScrollIntent.ts` | 监听悬浮滚动条派发的 `aether-scrollbar-dragstart` / `aether-scrollbar-dragend`，拖拽时暂停自动滚底，拖回底部后恢复跟随。 |

---

## 二、常见踩坑与避坑指南

### 1. `backdrop-filter` / `transform` 改变 `position: fixed` 坐标系
- **现象**：毛玻璃浮层（如笔记 `.notes`）或带 `transform` 的弹窗内，悬浮滚动条完全看不见。
- **原因**：CSS 规范中，`backdrop-filter`、`transform`、`filter` 会创建新的 `position: fixed` 包含块。若悬浮滚动条挂载在该浮层内部，按视口坐标（`getBoundingClientRect()`）计算的 `left/top` 会变成相对浮层左上角偏移，飞出边界并被 `overflow: hidden` 裁掉。
- **规范**：`overlay-scrollbar.ts` 仅在目标位于原生 Top Layer 模态框（`dialog:modal`）内时挂载到该 `dialog`，其余情况**一律挂载在 `document.body`**。

### 2. 模态框 `inert = true` 与外部点击关闭拦截
- **现象**：打开设置弹窗等模态框后，滚动条看得见，但鼠标移上去既不放大也完全拖不动；或者一拖动滚动条就把下拉菜单/弹窗关掉了。
- **原因**：`src/renderer/src/ui/overlay.tsx` 打开模态框时会把 `document.body` 下除当前模态框外的所有兄弟节点设为 `inert = true`（且有 `MutationObserver` 实时同步），同时 `outsidePointerDown` 会把模态框外的点击视为外部关闭。
- **规范**：`overlay.tsx` 必须对 `.overlay-scrollbar` 和 `.horizontal-scrollbar` 做两处豁免：
  1. `visit()` 中跳过，绝不设置 `inert = true`；
  2. `outsidePointerDown` / `outsideMouseDown` 中直接 `return` 放行。

### 3. 高 `z-index` 浮层遮挡滚动条
- **现象**：Popover（`z-index: 100`）、模态框（`200`）或全屏预览（`1000`）内部的滚动条被浮层自身盖住，无法悬停和拖动。
- **规范**：`overlay-scrollbar.ts` 在 `measureAndLayout()` 遍历祖先链时动态计算最高 `z-index`（`maxZ`），并将轨道层级设为 `Math.max(60, maxZ + 1)`，保证始终比当前滚动容器高 1 层。

### 4. `xterm.css` 加载顺序覆盖 `base.css`
- **现象**：终端滚动条默认就是满宽粗条，且内容未溢出时也常驻显示。
- **原因**：`TerminalView.tsx` 引入 `@xterm/xterm/css/xterm.css` 的顺序晚于 `base.css`，同权重下 `xterm.css` 的 `.visible { opacity: 1 }` 会覆盖 `base.css`；同时 xterm 6 默认轨道宽 `14px`，透明边框必须设为 `5px`（默认 `4px` 细条）→ `3.5px`（放大到 `7px`）。
- **规范**：在 `base.css` 中使用 `body .xterm .xterm-scrollable-element > .scrollbar` 提高权重并配合 `!important`，且区分 `.invisible` 状态（内容未溢出时不显示）。

### 5. 业务 CSS 中误写 `scrollbar-width: thin` 或局部覆盖宽度
- **现象**：某个列表突然退回 Windows 原生带箭头的系统滚动条，或与全站粗细不一致。
- **原因**：Chromium 在检测到 `scrollbar-width: thin` 时会放弃 `::-webkit-scrollbar` 规则并回退系统绘制。
- **规范**：业务 CSS **禁止**写 `scrollbar-width: thin` 或自定义 `::-webkit-scrollbar` 宽度；只有明确不需要滚动条的微型装饰/紧凑输入控件（如分页点、单行输入框）才允许使用 `scrollbar-width: none`。

### 6. 滚动与鼠标移动热路径性能
- **规范**：
  - `scroll` 监听必须保持 `{ capture: true, passive: true }`，不阻塞浏览器原生合成滚动线程。
  - 连续滚动同一容器且 `scrollHeight / clientHeight` 未变时，复用 `CachedGeometry`，每帧仅读 1 次 `scrollTop / scrollLeft` 并写 1 次 `thumb.style.transform`（零 `getComputedStyle`、零 `getBoundingClientRect`）。
  - `pointerover` 合并纵/横两轴为单次祖先遍历，并前置纯数值判断 `scrollHeight > clientHeight + 1` 跳过绝大多数不可滚动节点。

---

## 三、新增窗口 / 弹窗 / 滚动容器排查清单

以后新增独立窗口、模态框、浮层或业务滚动面板时，按以下清单逐项核对：

- [ ] **独立 Electron 窗口**：若新增了独立 HTML 入口（`BrowserWindow`），确认入口已引入 `base.css` 并在启动阶段调用 `installOverlayScrollbars()`。
- [ ] **常规滚动容器**：只需写标准 `overflow: auto` / `overflow-y: auto`，**不要**写 `scrollbar-width: thin` 或自定义 `::-webkit-scrollbar`；若原本写了 `scrollbar-width: none` 但实际需要滚动条（如侧边导航），请移除。
- [ ] **模态框 / 浮层**：
  - 若使用 `overlay.tsx` 托管，无需额外配置（已全局豁免 `inert` 与外部点击关闭）。
  - 若自建了全局 `pointerdown` / `mousedown` 外部关闭监听，注意放行 `.overlay-scrollbar, .horizontal-scrollbar`。
  - 若使用原生 `<dialog>.showModal()`，`overlay-scrollbar.ts` 会自动识别 `dialog:modal` 并挂载到 Top Layer 内部。
- [ ] **流式内容 / 自动滚底容器**：若容器在数据更新时会自动滚到底部，建议监听 `aether-scrollbar-dragstart` / `aether-scrollbar-dragend` 在用户拖动悬浮条期间暂停自动滚底。
- [ ] **实机自测 4 步**：
  1. 容器未悬停时滚动条完全隐藏且不挤占内容宽度；
  2. 鼠标划过容器或滚轮滚动时显示 `4px` 圆角细条，停止滚动 `800ms` 后自动淡出；
  3. 鼠标移到滚动条上平滑放大至 `7px` 并提亮，无重叠错位；
  4. 点击轨道跳转与按住滑块拖动均跟手，且不会误关当前弹窗或下拉菜单。
