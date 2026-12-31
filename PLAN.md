# DSH-高峰守卫 · 计划（v0.1）

显示名 **DSH-高峰守卫**，包名 `dsh-gaofeng-guard`，项目目录 `开发项目/DSH-高峰守卫/`。

## 1. 要做什么

给 DSH 加一个「按 DeepSeek 峰谷时段管住对话框」的插件：

| 时段 | 行为 |
|---|---|
| 闲时（谷价） | 正常干活，不干预 |
| 临近高峰（提前 N 分钟，默认 10） | 给正在干活的对话发一条**收尾指令**：保存进度、完成最小可交付、不开新任务，等放行 |
| 高峰 | **门禁关闭**：正在跑的对话 `cancel(keepInbox)` 暂停；新消息不丢，转成「暂存」留在 inbox 不唤醒 |
| 回到闲时 | **自动放行**：暂存消息按原顺序唤醒执行；被收尾的对话发一条「继续」指令接着做 |
| 任意时刻（高峰内） | 在界面里对**单个对话**点「放行」，该对话立刻恢复干活，直到本高峰结束（可勾「一直放行」） |

一句话：峰前收尾、峰中冻结、闲时放行、单会话可手动开口。

## 2. 时间口径（默认，可改）

沿用上一版错峰插件（dsh-roost/src/offpeak.js）的口径，避免两套规则打架：

- 时区 Asia/Shanghai
- 高峰：周一至周五（不含法定节假日，调休上班日算工作日）**09:00–12:00、14:00–18:00**
- 其余（含周末、节假日全天）为闲时
- 内置 2026 年法定节假日表（国务院通知），其它年份可在设置页补；也可完全自定义峰段窗口
- 提前量 `leadMinutes` 默认 10（11:50、17:50 开始收尾）

## 3. 技术路线（已核对源码）

宿主侧（Node，cordis 插件）：

1. **时间引擎** `src/schedule.js`：`phaseAt(now)` → `open | warn | gaofeng`，`nextBoundary(now)` → 下一个切换点与倒计时；纯函数，单元测试覆盖边界（09:00、12:00、14:00、18:00、周末、节假日、调休）。
2. **拦截新消息**：在 `agent/created` 时包住该 agent 实例的 `followup/steer`。高峰且该会话未放行时，把消息改走 `agent.inject(msg)`（进 next-step、不唤醒、落盘可恢复）；放行时 `agent.inbox.remove(id)` 取出再 `agent.followup(msg)` 唤醒。
   - 为什么选这条：`agent/pre-step` reject 会把消息从 transcript 里丢掉；包 `sessionController.prompt` 拿不到已受理的消息对象（附件绑定在 admission 里）。包 agent 实例方法能拿到最终 `UserMessage`，保真度最高。
3. **峰前收尾**：进入 `warn` 时，对 `running` 且未放行的 agent 用 `agent.steer(收尾指令)`，标记该会话 `waitingRelease`。
4. **峰中暂停**：进入 `gaofeng` 时，对仍在 `running` 的未放行 agent 调 `agent.cancel({kind:'hook', reason:'gaofeng-guard: gaofeng'}, {keepInbox:true})`，保留队列。
5. **放行**：
   - 自动（回到 open）：所有暂存消息按序 `followup`；`waitingRelease` 的会话追加一条「【错峰调度】谷价时段已经开始，现在继续执行任务。请接着上次中断的地方把剩余工作做完；如果已经完成，简要确认结果即可。」（沿用旧文案）
   - 手动：UI 调同源 API，给单个会话设豁免（到本高峰结束 / 永久），立即冲刷暂存并唤醒。
6. **子代理**：`header.origin==='subagent'` 的会话跟随父会话（父放行则子放行，父被拦则子被拦）。
7. **可选模型范围**：`modelPattern`（默认 `deepseek` 相关模型才拦；也可设 `*` 全拦）。
8. **持久化**：`~/.dsh/plugin-data/dsh-gaofeng-guard/{settings.json, state.json, log.jsonl}`；插件重载时从 `ctx.agents` 和 inbox 重新对账，不丢暂存。
9. **同源 API**：`ctx.webServer.register({kind:'prefix', path:'/api/gaofeng-guard', handler})`
   - `GET /state` → 当前 phase、倒计时、各会话状态（running/idle、暂存数、豁免、waitingRelease）、配置
   - `POST /config` 改配置
   - `POST /release` `{sessionId, mode:'window'|'always'}` 手动放行
   - `POST /release-item` `{sessionId, itemId}` 只放行计划列表里的一条暂存消息
   - `POST /release-all` 放行计划列表里全部待放行项
   - `POST /remove-item` `{sessionId, itemId}` 删除一条暂存（不动模型）
   - `POST /revoke` 收回放行
   - `POST /wrap-now` 立即给所有在跑会话发收尾指令（手动演练）

界面侧（web client 插件；最终落地位置见「8. 复核记录」）：

- **设置页「高峰守卫」**（`settings.section`）：总开关、峰段窗口编辑、提前量、节假日表、模型范围、自动续跑开关。
- **暂存消息（原「计划列表」；实际落在侧栏面板，不在设置页）**：把每条被高峰暂存的对话/消息列成待办计划，可手动操作：
  - 每行显示：会话标题、会话 ID 短码、暂存消息预览（首行 + 条数）、暂存时间、状态（待放行 / 已放行 / 已收回）
  - 行内按钮：**放行本条**（只放这一条，按原顺序紧跟在该会话队列中）、**放行整个会话**、**收回放行**、**删除暂存**（二次确认）
  - 顶部：待放行总数、预计自动放行时间、**全部放行**按钮
  - 数据来自 `GET /api/gaofeng-guard/state` 的 `plans` 字段，实时刷新（轮询或事件推送）
- **侧栏面板**（`sidebar.panellist` + `main`）：当前阶段徽标 + 倒计时（`闲时 · 距高峰 23 分钟` / `高峰 · 18:00 放行`），会话列表每行一个「放行 / 收回」按钮，显示暂存条数。
- **对话内横幅**：该会话处于高峰暂存时显示「高峰暂停，已暂存 N 条，18:00 自动放行 [立即放行]」。
- 收尾/放行指令以 user 消息出现在 transcript，用户看得见插件说了什么。

## 4. 文件结构

```
DSH-高峰守卫/
├── PLAN.md            本文件
├── README.md          一句话说明 + 当前状态 + 怎么跑
├── _tmp/README.md
├── package.json       name: dsh-gaofeng-guard, dsh.bundle.patch, dsh.client
├── cordis.patch.yml   - insert: [{id: gaofeng-guard, name: dsh-gaofeng-guard}]
├── src/
│   ├── index.js       host 入口：apply(ctx)，装配 schedule/state/gate/api
│   ├── schedule.js    峰谷时间引擎（纯函数）
│   ├── state.js       设置与运行态持久化
│   ├── gate.js        门禁状态机：wrap/cancel/hold/flush/release
│   └── client.js      设置页 + 侧栏面板 + 对话横幅
└── tests/
    ├── schedule.test.js   node:test，边界用例
    └── gate.test.js       用假 agent 测 hold/flush/release/cancel
```

## 5. 实施步骤

1. 脚手架 + `schedule.js` + 单测（先跑通时间判断）。
2. `gate.js` 状态机 + 假 agent 单测（hold / flush / 顺序 / 手动放行 / 子代理继承）。
3. `index.js` 接真实钩子（`agent/created`、`agent/status`）+ webServer API + 持久化。
4. `client.js` 三个界面点。
5. 装进 desktop profile（`dsh plugin --profile desktop add ./DSH-高峰守卫` 或 plugin_manager install_bundle），重启 DSH，用**配置覆盖把当前时间设成峰段**做演练：发消息 → 被暂存 → 点放行 → 立刻执行；再恢复真实时间验证。
6. 清理 `_tmp/`、写 README、交付证据（路径、日志、时间戳）。

## 6. 验收标准

- [x] 单测全绿：峰段边界、节假日、提前量、hold/flush 顺序、手动放行只影响目标会话 —— 2026-12-30 复核：`node --test test/*.test.mjs` 46 项全过（schedule 10 + gate 8 + plugin 3 + features 13 + routes 1 + client 11）；`gate.test.mjs` 一天流程断言放行 A 后 `shouldHold(B) === true`。
- [x] 高峰发消息：不产生模型调用，消息留在 inbox（UI 可见暂存数），日志有记录 —— 2026-12-30 复核：`plugin.test.mjs` 入口测试断言 `a.nextTurn.includes(msg1)` 且 `counts.held === 1`；实机 `log.jsonl` 有 `hold`（含带图消息 `[image]`）→ `release`（manual）记录；界面胶囊/面板显示暂存数。
- [x] 闲时到点自动放行：暂存消息按序执行，收尾过的会话收到「继续」指令 —— 2026-12-30 复核：`gate.test.mjs` 12:00 到点断言 A 收到「闲时时段已经开始」且 B 无继续指令；`features.test.mjs` 同会话多条合并按先后顺序、投递失败全退回。
- [x] 单个会话手动放行：只放它，其它会话仍冻结；高峰结束自动恢复门禁 —— 2026-12-30 复核：`gate.test.mjs` 一天流程（放行 A 后 B 仍拦）+「releaseSession：窗口放行到期后自动恢复受管」（12:00 清豁免、14:00 重新受管）。
- [x] 计划列表列出全部暂存项；单条放行 / 整会话放行 / 全部放行 / 收回 / 删除都可用，结果与自动放行一致 —— 2026-12-30 复核：功能落在**侧栏面板「暂存消息」分组**（非设置页）；`gate.test.mjs` 覆盖 releaseItem / releaseMerged / releaseAll / revoke / removeItem，`features.test.mjs` 断言手动全部放行与自动放行同样按会话合并；实机面板可见分组与按钮。
- [x] 插件重载/DSH 重启后暂存不丢 —— 2026-12-30 复核：新增 `plugin.test.mjs`「插件重载后暂存不丢」（写 state.json → dispose → 新 agent 带着落盘 inbox 消息重新 apply → `counts.held === 1` → 放行送达）；实机重启 DSH 后 `state.json` 中 sessions 豁免/复核时间保留。
- [x] 界面上能看到阶段、倒计时、会话列表与放行按钮 —— 2026-12-30 复核：CUA 实机看到胶囊「高峰 · 已拦」、倒计时「1 小时 37 分后自动放行（18:00）」、侧栏面板会话列表与放行/收回按钮。

### 8. 复核记录（2026-12-30）

已全部验收通过（上列 7 项均已打勾）。与原计划的差异与遗留：

- 差异：原计划把「计划列表」放在设置页，实际落在侧栏面板「暂存消息」分组；原「侧栏 panellist + main」改为侧栏面板 + 输入区 `conversation.input.overlay` 悬浮簇（横幅 + 状态胶囊）+ 会话头部状态。
- 遗留 1（已解决 2026-12-30 16:28）：内置表仍只到 2026，但改为**自动联网获取**——启动/定时检查时缺哪年就从 `NateScarlet/holiday-cn`（api.github.com contents，失败回退 raw 源）抓哪年，写入 `holidaysAuto`（优先级：内置 < holidaysAuto < 用户覆盖）；设置页/面板有「自动获取节假日表」按钮。实机热重载后自动抓到 2027（30 休 5 班），`settings.json` 落盘 `holidaysAuto.2027`；50 项单测全绿（含 mock fetch 用例）。
- 遗留 2（待定）：真实时段自动切换（09:00 / 12:00 / 14:00 / 18:00 到点自动收尾/冻结/放行）只由单测覆盖；等今天 18:00 与明天真实时段实机测试后再定。
- 遗留 3（已解决 2026-12-30 16:32）：CUA 实机在设置页把复核周期改 8 → 保存 → `settings.json` `alwaysReviewDays=8`；填 `_tmp/holiday-test.txt`（`2027-02-05 班`）保存 → `holidays.2027.workdays=['2027-02-05']`；再改回 7、清空 holidayFile 与节假日框保存 → `alwaysReviewDays=7`、`holidayFile=''`、`holidays={}`（`holidaysAuto.2027` 保留）；点「自动获取节假日表」按钮后 UI 显示「最近同步 16:32:31」。
- 修复（2026-12-31 14:00，v0.6.0）：高峰冻结后会话的 goal 被 `goal_round` 反复拉起（模型每轮只回「等待」，回合数烧光后 blocked）——不是插件重复发消息，而是 DSH goal 驱动（`drivable = phase active && activation armed`）在高峰照样续跑。修法：门禁 `syncGoals` 在 warn/gaofeng 且被管时 `ctx.goals.disarm(agent)`，闲时/放行/收回/卸载时 `resume(agent, ref)`（只动 active 的 goal）。测试 66 → 70 项。
- 优化（2026-12-30 16:47，v0.3.0）：① 设置页开关文案按生效表年份动态显示（不再写死 2026）；② 设置页新增「当前生效节假日表」只读预览（按年份列休/班数量与来源 内置/自动获取/手动·文件，可展开看日期）；③ 外部节假日文件 mtime/大小变化时在定时检查或 `GET /state` 自动重读，旧文件条目先剔除再合并新条目并写 `holiday-file-reload` 日志，清空路径时剔除文件贡献条目；④ 补测试：api 失败回退 raw 源、两源失败 6 小时节流 + 强制同步重试、文件热重载、客户端动态文案与日志（54 项全绿）。

## 7. 默认值（有异议现在说，否则按这套做）

- 峰段：工作日 09:00–12:00、14:00–18:00（Asia/Shanghai），周末与法定节假日全天闲时
- 提前收尾：10 分钟
- 拦截范围：所有会话（模型范围可选 `deepseek` 默认开）
- 消息处理：暂存不拒收，放行后按原顺序执行
- 手动放行有效期：默认到本高峰结束；可勾「一直放行」
- 运行中任务被峰中断：先给 10 分钟收尾窗口再 cancel，工具调用会被中断（无法避免）

## 8. 风险与兜底

- 实例方法包装依赖 `agent.followup/steer` 是实例可写属性；若不成立，退回 `agent/pre-step` reject + 存消息重投（会丢 transcript 一条，功能仍可用）。
- 附件消息在 inbox 中保存的是已受理的引用，放行时重投应可解析；实现时用带图消息实测一次。
- 插件自身崩溃不能卡死对话：门禁判断包 try/catch，异常时放行原消息并记日志。
- 调度用单一定时器（下一次边界 setTimeout），系统休眠醒来后重算，不靠累积 tick。
