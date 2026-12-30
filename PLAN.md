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

界面侧（web client 插件）：

- **设置页「高峰守卫」**（`settings.section`）：总开关、峰段窗口编辑、提前量、节假日表、模型范围、自动续跑开关。
- **设置页「计划列表」**（同一设置页内的一个分区）：把每条被高峰暂存的对话/消息列成待办计划，可手动操作：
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

- [ ] 单测全绿：峰段边界、节假日、提前量、hold/flush 顺序、手动放行只影响目标会话
- [ ] 高峰发消息：不产生模型调用，消息留在 inbox（UI 可见暂存数），日志有记录
- [ ] 闲时到点自动放行：暂存消息按序执行，收尾过的会话收到「继续」指令
- [ ] 单个会话手动放行：只放它，其它会话仍冻结；高峰结束自动恢复门禁
- [ ] 设置页「计划列表」列出全部暂存项；单条放行 / 整会话放行 / 全部放行 / 收回 / 删除都可用，结果与自动放行一致
- [ ] 插件重载/DSH 重启后暂存不丢
- [ ] 界面上能看到阶段、倒计时、会话列表与放行按钮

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
