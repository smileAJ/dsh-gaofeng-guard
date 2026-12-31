# DSH-高峰守卫 · 项目规则

DSH 插件：按 DeepSeek 峰谷时段控制对话框工作时间（临近高峰收尾 → 高峰冻结暂存 → 闲时自动放行 → 单会话手动放行）。规则只写本项目专属约定，通用工作区规则见上级 `AGENTS.md`。

## 入口 / 怎么跑

- 源码：`src/schedule.js`（时间引擎）、`src/gate.js`（门禁状态机）、`src/index.js`（Host 插件入口 + HTTP 接口）、`client.js`（侧栏面板 + 输入区悬浮簇 + 设置页）。
- 验收命令：`node --test test/*.test.mjs`（当前 65 项全绿）。
- 安装：已以 `@local/dsh-gaofeng-guard` 链接进 `desktop` profile（`~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles`）。
- 数据目录：`~/.dsh/plugin-data/dsh-gaofeng-guard/`（`settings.json` 配置、`state.json` 状态、`log.jsonl` 操作日志）；测试用 `GAOFENG_GUARD_DATA_DIR` 指向临时目录。

## 改完怎么生效

- 改 host 代码（`src/*.js`）后需触发 recompose：调换 `~/.dsh/profiles/desktop/package.json` 里 `dsh.profile.bundles` 两条顺序再调回，`log.jsonl` 出现新 `start` 即生效（改前先备份该文件）。
- 改 `client.js` 由 client-modules HMR 自动热更新到已打开的页面。

## 目录结构

| 路径 | 作用 |
| --- | --- |
| `src/` | Host 端源码（时间引擎 / 门禁 / 插件入口） |
| `client.js` | 前端 UI（侧栏面板、输入区悬浮簇、会话头部状态、设置页） |
| `test/` | `node --test` 单测与集成测试 |
| `PLAN.md` | 计划、验收标准、复核记录与遗留项 |
| `README.md` | 功能说明、接口、测试数、目录表 |
| `_tmp/` | 可随时整删的临时文件（测试临时文件也放这里，用完删） |

## 只读边界 / 约定

- 不改 DSH 本体与 profile 里其它插件；只动本项目源码、本项目数据目录与必要的 profile bundles 顺序。
- `settings.json` / `state.json` 里是用户真实配置与豁免状态，验收演练完要改回原值。
- 新功能先写/补 `test/*.test.mjs`，再 `node --test test/*.test.mjs` 全绿；更新 `PLAN.md` 与 `README.md` 的测试数与说明。
- 不提交密钥、令牌、`.env`；`_tmp/`、`node_modules/`、`.DS_Store`、`*.log` 已在 `.gitignore`。
- 提交后推 `origin main`（`git@github.com:smileAJ/dsh-gaofeng-guard.git`，私有仓库），保持本地 HEAD == 远端。
