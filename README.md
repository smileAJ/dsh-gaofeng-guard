# DSH-高峰守卫

控制 DSH 对话框的工作时间：临近 DeepSeek 高峰先发收尾指令，高峰开始冻结（新消息暂存不丢），闲时自动放行；单个会话可在输入区胶囊里手动放行/收回。开关、时段、参与模型都在侧栏「高峰守卫」面板顶部的「设置」卡片里改（v0.5.5 起不再占「设置」页一栏），不生效就不动任何会话。

## 当前状态

v0.6.0 · 70 项单测全绿（`node --test test/*.test.mjs`：时间引擎 13 + 门禁 11 + 插件入口 13 + 新功能 13 + 新接口 1 + 客户端纯逻辑 20）。已装进 `desktop` profile，热重载生效；开关在侧栏「高峰守卫 → 设置」，打开后才开始管会话。

- 模型范围：设置页从 DSH 实时模型目录（`ctx.llm.listProviders/listModels`）按 provider 分组列出复选框，勾选的参与守卫、未勾选的不参与（`config.models` 为 `provider/model` 键数组；为空数组=全部不参与；`null` 时退回旧的 `modelPattern` 子串规则）。
- 输入区：`conversation.input.overlay` 悬浮簇（输入卡片右上角上方，右对齐；卡片上方有 dock 行（统计/计费）时按实际位置再上移一行避让，不叠字）：左为高峰横幅（高峰未放行或暂存>0 时出现，胶囊样式，带「立即放行」），右为状态胶囊（磨砂半透明底、只给圆点上色：绿=已放行/已永久放行、红=高峰拦截、琥珀=临近/待复核、灰=闲时/停用；文案：停用 / 闲时 / 距高峰 N 分钟 / 高峰暂存 N / 已放行·到 HH:MM / 已永久放行 / 已永久放行·待复核，点开菜单：放行到闲时、放行到下次高峰前、永久放行、复核永久放行、撤销放行、合并放行暂存、立即收尾）。
- 放行模式（会话行 / 胶囊 / 面板均可）：`window` 放行到闲时；`today` 今天剩下的闲时都放行、到下次高峰开始自动恢复；`always` 永久放行，满复核周期（默认 7 天，`alwaysReviewDays`，0=不提醒）在面板卡片和会话标签上标黄提醒，点「复核」重新计时。
- 会话级提前收尾：面板会话行里可直接填「提前收尾 N 分钟」点「设置」，或点「跟随全局」清空（`POST /session-lead { sessionId, minutes|null }`，null 跟随全局），到点各自发收尾、互不等待。
- 暂存消息：按会话分组；每条可「放行此条并继续」（只放这一条 + 本高峰内放行该会话 + 不发继续指令）、「放行此条」、「移除」；同会话多条可「合并放行」（按先后顺序拼成 1 条送达，失败全部退回暂存）；闲时自动放行与「全部放行」也按会话合并。
- 节假日覆盖：内置表只到 2026；启动/定时检查时缺哪年就从 `NateScarlet/holiday-cn` 自动联网获取哪年（api.github.com contents，失败回退 raw.githubusercontent；11 月起连下一年一起抓），写入 `config.holidaysAuto`，优先级 内置 < holidaysAuto < 用户覆盖；失败 6 小时后再试。设置页/面板有「自动获取节假日表」按钮，缺表时仍会提醒；设置页「当前生效节假日表」按年份列出休/班数量与来源（内置 / 自动获取 / 手动·文件），可展开看日期；可填外部节假日文件 `holidayFile`（文本「YYYY-MM-DD 休/班」或 JSON），保存时读取合并，之后文件 mtime/大小变化会在定时检查或 `GET /state` 时自动重读（旧文件条目先剔除再合并，写 `holiday-file-reload` 日志）；读失败不挡保存并回传 `holidayFileError`。
- 模型勾选：每个 provider 组带「整组通配」复选框，写入 `provider/*`，以后新增模型自动参与；`*` 匹配全部。
- **goal 自动续跑联动（v0.6.0）**：临近高峰/高峰且会话被管时调 `ctx.goals.disarm(agent)` 暂停 DSH 的 goal 续跑（避免模型每轮只回一句「等待」被 `goal_round` 反复拉起）；闲时、手动放行、收回放行、插件卸载时用 `ctx.goals.resume(agent, {id, revision})` 恢复。只动 `phase==='active'` 的 goal，paused/blocked/complete 不替用户改；日志记 `goal-disarm` / `goal-resume`。
- 面板（v0.4.0 UI 重写，v0.5.5 调整顺序）：顶部状态 Hero（倒计时 + 全部放行/立即收尾 + 今日非零 chips，跨天自动重置）→ 提醒条（节假日缺表/同步失败）→ 永久放行待复核卡 → **设置**折叠卡（原设置页内容整体迁入，默认收起，点标题栏展开：保存/恢复 + 生效范围 / 时间规则 / 节假日 / 消息文案 4 个编号卡片，每张子卡也可单独折叠）→ 会话区（「会话（N）」整段可折叠；视图切换「按工作区 / 按放行状态」：会话清单与工作区侧栏同源（`snap.sidebar`：`sessionQuery.listSessions()` 全部会话 + `sessionProjections` 缓存里的标题/空白/最后提问时间 + `workspaceRegistry` 的工作区归属、置顶、归档）：排除子代理/侧聊/空白/已归档，置顶在前，其余按最近使用降序，按工作区归属分组（组头为工作区标题，无归属的归「未分组」；组头可折叠、全部展开/全部折叠；工作区模式下每组默认只露前 5 条，其余折叠成「展开其余 N 个会话」按钮，点开显示全部并出现「收起」，与侧栏一致；按放行状态模式不限条数），按放行状态分「未放行」「已放行」两组；工具栏有刷新图标按钮立即重拉 `/state`；每张会话卡片可折叠成一行，展开后是提前收尾设置）→ 暂存消息分组（合并放行/放行此条并继续/放行/移除，v0.5.5 起移到会话区下方）→ 最近操作 / 历史记录折叠。设置卡片内：保存栏（未保存提示/保存/恢复/错误 role=alert）+ 4 个编号卡片，模型目录带「刷新」按钮；全部颜色走 `--gf-*` token 映射 DSH 主题变量，支持暗色/亮色、`:focus-visible`、`prefers-reduced-motion`、窄屏单列。输入区胶囊菜单按「放行本会话 / 本会话已放行 / 暂存消息 / 维护」分组，支持 Esc 关闭回焦。

## 目录

| 路径 | 作用 |
| --- | --- |
| `src/schedule.js` | 时间引擎：高峰/临近/闲时判定（Asia/Shanghai，工作日 09:00–12:00、14:00–18:00）、2026 法定节假日与调休、下一阶段、`nextPeakStartAt`、`parseHolidayFile`/`parseHolidayCn`、`missingHolidayYears`/`holidaySyncYears`/`holidayCoverage`、配置清洗 |
| `src/gate.js` | 门禁状态机：收尾指令、冻结（cancel 保留 inbox）、暂存/合并放行/继续/移除、会话级放行（window/today/always + 复核）、会话级提前量、子代理不受管（高峰期间自由启动/运行，不冻结不暂存）、模型通配、模拟阶段、今日计数 |
| `src/index.js` | Host 插件入口：包装 `agent.followup/steer`、`agent/created` 监听、定时推进、同源接口 `/api/gaofeng-guard/*`、设置/状态/日志落盘 |
| `client.js` | Web 客户端：设置页「高峰守卫」（含模型复选框）、侧边栏入口与面板、会话头部状态（`conversation.session.header.actions`，仅本会话被高峰冻结/临近高峰时显示，已放行的会话不显示）、输入区悬浮状态胶囊与高峰横幅（`conversation.input.overlay`） |
| `UI-PLAN.md` | UI 重规划稿（按 ui-ux-pro-max 主、其余 UI skill 配合：诊断 / token / 信息架构 / 实施步骤 / 验收清单） |
| `cordis.patch.yml` | 插件挂载补丁 |
| `test/schedule.test.mjs` | 时间引擎单测（13 项，含 `models` 清洗、`parseHolidayCn`、节假日表优先级） |
| `test/gate.test.mjs` | 门禁状态机单测（9 项，含模型勾选与「子代理高峰期间自由启动」） |
| `test/plugin.test.mjs` | 插件入口集成测试（11 项：冻结 → 暂存 → 放行 → 撤销 → 落盘 → 鉴权；`GET /models`；重载后暂存不丢；重载不叠加包装；自动获取节假日表三条路径；外部节假日文件热重载；最近使用时间 activityAt；快照附带侧栏同源清单） |
| `test/features.test.mjs` | 新功能单测（13 项：节假日文件/覆盖提醒/下一高峰、会话提前量、today 放行、永久放行复核、放行此条并继续、合并放行与失败回滚、模型通配、今日摘要） |
| `test/routes.test.mjs` | 新接口集成测试（1 项：/review、/session-lead、/release(today)、/release-item(andContinue)、/release-merged、holidayFile 读写） |
| `test/client.test.mjs` | 客户端纯逻辑单测（19 项：模型通配、整组通配勾选、头部状态、胶囊状态、横幅状态、会话标签、暂存分组、复核可见性、今日摘要、日志文案、节假日开关文案、状态色调与今日非零 chips、工作区分组、按放行状态分组、组内按最近使用排序、侧栏同源过滤/置顶/归属分组、每组默认 5 条） |

## 运行

```bash
node --test test/*.test.mjs   # 单测
node --check src/index.js && node --check src/gate.js && node --check src/schedule.js && node --check client.js
```

安装进 profile：`dependencies` 加 `"@local/dsh-gaofeng-guard": "link:<本目录>"`，`dsh.profile.bundles` 追加 `@local/dsh-gaofeng-guard`，`node_modules/@local/dsh-gaofeng-guard` 建符号链接，重启 DSH。

## 数据

`$DSH_HOME/plugin-data/dsh-gaofeng-guard/`（可用环境变量 `GAOFENG_GUARD_DATA_DIR` 覆盖）：

- `settings.json` 配置（开关、时段、提前量、模型范围、自动放行、模拟阶段、节假日覆盖 / `holidaysAuto` 自动获取表、文案）
- `state.json` 会话放行状态与暂存消息台账
- `log.jsonl` 操作日志（超过 4 MB 轮转为 `log.1.jsonl`）

## 接口（同源，POST 需带 `x-gaofeng-guard: 1`）

- `GET /api/gaofeng-guard/state`
- `GET /api/gaofeng-guard/models`（实时 DSH 模型目录，按 provider 分组；失败项进 `failures`）
- `POST /api/gaofeng-guard/config`
- `POST /api/gaofeng-guard/release` `{ sessionId, mode: 'window' | 'today' | 'always' }`
- `POST /api/gaofeng-guard/revoke` `{ sessionId }`
- `POST /api/gaofeng-guard/review` `{ sessionId }`
- `POST /api/gaofeng-guard/session-lead` `{ sessionId, minutes: number | null }`
- `POST /api/gaofeng-guard/release-item` `{ itemId, andContinue?: true }`
- `POST /api/gaofeng-guard/release-merged` `{ sessionId }`
- `POST /api/gaofeng-guard/release-all`
- `POST /api/gaofeng-guard/remove-item` `{ itemId }`
- `POST /api/gaofeng-guard/wrap-now`
- `POST /api/gaofeng-guard/holidays-sync`（手动强制同步缺失年份的节假日表）
