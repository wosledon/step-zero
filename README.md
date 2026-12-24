# step-zero

**Step Code 桌面端与 CLI 的扩展工具箱。** 把 ACP 调度、任务看板、内置浏览器和会话历史串成一个可直接使用的桌面工作流。

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Protocol](https://img.shields.io/badge/Protocol-ACP%20v1-8b82f3)](https://agentclientprotocol.com/)
[![Step Code](https://img.shields.io/badge/Step%20Code-Desktop%20%2B%20CLI-111)](https://github.com/wosledon)

## 功能总览

| 模块 | 入口 | 说明 |
| --- | --- | --- |
| 任务看板 | `/panel` | 本地 Web 看板，七列泳道、ACP 自动调度、任务时间线、历史会话与 resume |
| 内置浏览器 | `/browser <url>` | 在桌面端右侧 Browser 面板打开网页；可隐藏地址栏/工具栏 |
| 桌面 UI 补丁 | `node patch.mjs` | 不改安装目录，复制并补丁前端 bundle，安装扩展与启动脚本 |
| ACP 调度 CLI | `node src/cli.mjs` | 零依赖命令行调度器：任务队列、并发、重试、超时、权限应答与 JSON 报告 |

```text
输入框 /panel
  → 扩展启动本地 HTTP + SSE 服务
  → notice marker → 客户端内置 Browser 打开任务看板
  → 看板从「待办」拉取任务
  → AcpWorker 驱动 step --mode acp（独立进程/会话）
  → 成功进入「审核中」 · 失败/取消进入「已阻塞」
  → 详情页展示结果与时间线，可关联/续接 Step Code 会话
```

## 环境要求

- Node.js 20+（开发环境使用 Node 26）
- 已安装并登录 Step Code Desktop / CLI（`step` 位于 PATH 或 `~/.stepcode/bin/step(.exe)`）
- Windows 桌面端使用 `launch-stepcode.cmd` 启动（脚本为 `.cmd`）

---

## 1. `/panel` 任务看板

`/panel` 扩展运行在 Step Code 服务端进程中，启动一个只监听 `127.0.0.1` 的本地 Web 服务，并通过内置浏览器 marker 在桌面端右侧打开。

### 快速使用

```text
/panel                 # 启动并打开任务看板
/panel status          # 查看运行地址
/panel open            # 重新打开
/panel stop            # 停止服务
/panel --port 4174     # 指定端口（默认随机端口）
/panel --no-open       # 只启动不打开
```

右侧「推荐」菜单（终端 / 变更 / 文件 / 浏览器）后会自动追加带 `TEST` 角标的「任务看板」入口，点击等价于向当前会话发送 `/panel`。

### 看板能力

- **单泳道七列**：待规划 / 待办 / 进行中 / 审核中 / 已阻塞 / 已完成 / 已归档，支持拖拽卡片改状态。
- **自动调度**：开启后按创建顺序从「待办」拉取任务，通过 ACP（`step --mode acp`）执行；并发默认 1，可调 1–8。
  - 成功 → 「审核中」；失败 / 取消 → 「已阻塞」并记录错误。
  - 支持「立即执行」、取消执行、重试、审核通过、归档、删除。
- **任务详情**：Prompt、cwd、模型/推理强度、执行结果或错误、实时输出、关联 `sessionId`，以及完整时间线（创建、状态变更、派发、工具调用、权限应答、完成/失败/取消）。
- **历史会话**：扫描 `~/.stepcode/agent/sessions/`，以虚线卡片展示在「已归档」列（工具栏可关闭「显示历史会话」）。点击查看元数据与会话时间线（用户/助手消息、工具结果、重命名、模型切换、压缩等），消息正文可展开。
- **导入 / 续接**：历史会话详情支持「导入为任务」（新建独立任务）与「继续执行（resume）」（ACP `session/resume` 续接原会话，保留上下文）。
- **持久化**：任务数据写入 `~/.stepcode/panel/board.json`。

### 接口与文件

| 路径 | 说明 |
| --- | --- |
| `GET /api/board` | 看板状态（任务、设置、运行中的任务） |
| `POST /api/tasks` | 新建任务 |
| `PATCH /api/tasks/:id` / `DELETE /api/tasks/:id` | 更新状态或删除任务 |
| `POST /api/tasks/:id/start` / `cancel` | 立即执行 / 取消执行 |
| `POST /api/board/settings` | 更新自动调度与并发 |
| `GET /api/sessions` / `GET /api/sessions/:id` | 历史会话列表 / 详情时间线 |
| `POST /api/sessions/:id/import` | 导入为任务或 `resume: true` 续接会话 |
| `GET /api/events` | SSE：看板与任务进度事件 |

扩展实现位于 `panel/`：

```text
panel/index.ts        /panel 命令、HTTP/SSE 服务、路由与事件转发
panel/panel.html      看板页面（原生 HTML/CSS/JS，无前端构建）
panel/board.mjs       看板状态机、持久化、ACP 自动调度、时间线
panel/sessions.mjs    扫描并解析 Step Code 会话 JSONL
panel/acp-client.mjs  ACP JSON-RPC 客户端（stdio）
panel/worker.mjs      单 worker：session/new、session/resume、权限与流式收集
```

---

## 2. 桌面内置浏览器与 UI 补丁

### 安装 / Step Code 升级后重跑

```bat
node patch.mjs
```

脚本会：

1. 从安装目录复制客户端 `public` 到 `~/.stepcode/ui-mod/public`；
2. 给入口 bundle 注入 `notice` 拦截（`__stepcode_open_browser__:` → `qA(url)`），把 `browser` 加入内置命令列表并补充中英文描述；
3. 入口 bundle 改名为 `*.openbrowser.js`，同步改写引用它的 chunk 与 `index.html`；
4. 在 `index.html` 注入样式，隐藏内置浏览器工具栏（`.browser-navigation`）；
5. 安装 `/browser` 与 `/panel` 扩展到 `~/.stepcode/agent/extensions/`；
6. 写入启动脚本 `~/.stepcode/ui-mod/launch-stepcode.cmd`。

安装路径可用 `STEPCODE_INSTALL_DIR` 覆盖。升级 Step Code 后压缩产物可能变化，`patch.mjs` 会校验锚点数量并在不匹配时直接失败。

### 启动

先**完全退出** Step Code（含托盘），再运行：

```bat
%USERPROFILE%\.stepcode\ui-mod\launch-stepcode.cmd
```

启动脚本设置 `STEPCODE_WEB_PUBLIC_DIR` 与 `STEPCODE_UI_MOD=open-browser`。未通过该脚本启动时，`/browser` 和 `/panel` 只会给出警告，不会输出内部 marker。

### `/browser <url>`

在输入框执行：

```text
/browser https://example.com
```

服务端扩展校验 `http/https` 后发送瞬态 notice marker，客户端拦截并调用内置 `qA(url)`，打开或聚焦右侧 Browser 面板。

### 隐藏内置浏览器工具栏

`patch.mjs` 注入的样式默认隐藏整个 `.browser-navigation` 工具栏（地址栏 + 后退/前进/刷新/新建标签页）。如果只想隐藏地址输入框，修改 [patch.mjs](patch.mjs) 中的 `BROWSER_STYLE`：

```css
.browser-address { display: none !important; }
.browser-navigation button[type="submit"] { display: none !important; }
```

---

## 3. ACP 任务调度 CLI

零依赖 Node.js 命令行工具，作为 ACP Client 驱动 `step --mode acp` 或任意 ACP agent。

### 快速开始

```bash
# 单个任务
node src/cli.mjs --task "总结这个仓库的目录结构" --cwd .

# 并发执行任务文件，失败重试 2 次，输出 JSON 报告
node src/cli.mjs --tasks-file tasks.json --concurrency 4 --retries 2 --report report.json

# 使用外部 ACP agent
node src/cli.mjs --task "hello" --agent /path/to/agent --agent-arg acp
```

默认 agent 为 `$STEPCODE_BIN`，否则查找 `~/.stepcode/bin/step(.exe)`，再回退到 PATH 的 `step`；默认参数为 `--mode acp --no-session`（`--persist-sessions` 可去掉 `--no-session`）。

### 任务文件

`tasks.json` 可以是数组，或 `{ "tasks": [...] }`：

```json
{
  "tasks": [
    {
      "id": "fix-tests",
      "prompt": "修复失败的单元测试并说明原因",
      "cwd": "./repo",
      "model": "step/step-5",
      "thinking": "high",
      "permission": "allow",
      "retries": 1,
      "timeoutMs": 300000
    }
  ]
}
```

- `prompt` 必填；`id` 缺省为 `task-1`、`task-2`…；`cwd` 缺省为 `--cwd`。
- `model` / `thinking` 通过 ACP `session/set_config_option` 应用到该任务的 session（先设 model，再设 thinking）。
- `permission` 控制 `session/request_permission` 应答：`allow`（优先 `allow_once`）或 `reject`（优先 `reject_once`）。
- `timeoutMs`（或 `timeout`）支持数字毫秒或 `30s` / `10m` / `1h`。

### 主要选项

| 选项 | 说明 |
| --- | --- |
| `--task <text>` | 添加任务，可重复 |
| `--tasks-file <path>` | 任务 JSON 文件，`-` 表示 stdin |
| `--concurrency <n>` | 最大并发任务数，默认 2 |
| `--retries <n>` | 每个任务失败后的重试次数，默认 0 |
| `--retry-delay <dur>` | 重试间隔，默认 250ms |
| `--timeout <dur>` | 单次尝试超时，默认 10m |
| `--permission <allow\|reject>` | 默认权限策略，默认 allow |
| `--cwd <dir>` | 默认任务工作目录 |
| `--persist-sessions` | 不向 step 传 `--no-session` |
| `--step-bin <path>` | Step Code CLI 路径 |
| `--agent <command>` | 自定义 ACP agent（不自动追加 `--mode acp`） |
| `--agent-arg <arg>` | 追加给 agent 的参数，可重复 |
| `--json` | 完整 JSON 汇总输出到 stdout |
| `--report <path>` | 完整 JSON 汇总写入文件 |
| `--verbose` | 在 stderr 输出文本/思考流与工具输入 |
| `--quiet` | 隐藏进度，仅保留错误与汇总 |

退出码：`0` 全部成功，`1` 有任务失败，`2` 参数/任务错误，`130` 被中断。

### 调度行为

- 严格 LF 分帧的 ACP v1 JSON-RPC（stdio），`clientCapabilities: {}`。
- 每个并发槽位维护一个 ACP worker 进程，可跨任务复用；每个任务使用 `session/new` 新建会话并在结束后 `session/close`。
- 流式收集 `agent_message_chunk`、`agent_thought_chunk`、`tool_call` / `tool_call_update`、`plan`、`usage_update`。
- 超时或中断时发送 `session/cancel` 并销毁 worker；失败任务按 `retries` 重新排队。
- 收到 `SIGINT` / `SIGTERM` 时取消队列与活动任务，汇总标记为 `cancelled`。

---

## 测试

```bash
npm test        # node --test：看板调度、历史会话/resume、并发、重试、超时、权限、中断
npm run smoke   # 真实调用 step --mode acp 的端到端冒烟
```

当前测试包含假 ACP agent（`fixtures/fake-agent.mjs`）与真实 Step Code CLI 冒烟脚本（`scripts/smoke.mjs`）。

## 环境变量

| 变量 | 说明 |
| --- | --- |
| `STEPCODE_INSTALL_DIR` | Step Code 安装目录（默认 `%LOCALAPPDATA%\Programs\StepCode`） |
| `STEPCODE_WEB_PUBLIC_DIR` | Web Host 使用的自定义客户端目录 |
| `STEPCODE_UI_MOD` | 设为 `open-browser` 时启用内置浏览器 marker 桥接 |
| `STEPCODE_PANEL_BOARD` | 任务看板数据文件（默认 `~/.stepcode/panel/board.json`） |
| `STEPCODE_SESSIONS_DIR` | 历史会话目录（默认 `~/.stepcode/agent/sessions`） |
| `STEPCODE_BIN` | Step Code CLI 路径 |
| `STEPCODE_PANEL_STEP_ARGS` | 覆盖看板调度 agent 的参数（JSON 数组或空格分隔） |

## 项目结构

```text
panel/                   /panel 任务看板扩展与页面
extension/               /browser 扩展
src/                     ACP 任务调度 CLI（acp-client / worker / scheduler / tasks / cli）
fixtures/fake-agent.mjs  测试用假 ACP agent
test/                    node:test 测试
scripts/smoke.mjs        真实 CLI 冒烟
patch.mjs                桌面客户端补丁与扩展安装脚本
launch-stepcode.cmd      Windows 启动脚本（设置 UI mod 环境变量）
package.json             npm test / npm run smoke / npm run patch
```

## 注意

- 本仓库的桌面 UI 补丁依赖 Step Code 压缩产物中的固定锚点；升级 Step Code 后请重跑 `node patch.mjs`，锚点失效时会明确报错。
- 面板仅监听 `127.0.0.1` 并校验随机 token；会话关闭时自动停止。
- 看板任务会启动 `step --mode acp` 子进程，请在任务 Prompt 中自行控制权限范围（默认权限策略为 `allow`，可在任务里设置 `permission` 或 `--permission`）。
