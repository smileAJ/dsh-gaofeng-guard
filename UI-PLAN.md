# 高峰守卫 UI 重规划（按新 UI skill 主次：ui-ux-pro-max 主，其余配合）

> 2026-12-31 老玖要求按新的 UI skill 主次重新规划界面。主：`ui-ux-pro-max`；配合：`impeccable` / `unslop` / `apple-design` / `oil-motion-effect` 复核细化。
> 本文件是规划稿；实现按第 6 节步骤推进，验收按第 7 节清单。

## 1. 现状诊断（对照 ui-ux-pro-max 优先级）

| 级别 | 问题 | 证据（client.js） |
| --- | --- | --- |
| 1 可访问性 | 颜色是唯一信号（红/黄/绿点）；无 `aria-live` 状态播报；无 `:focus-visible`；小号 11px 文本过多 | `.gf-dot`、`.gf-banner`、`.gf-tag.is-*`；全局无 focus 样式；`.gf-tag`/`.gf-btn-sm` 11px |
| 2 触控交互 | 按钮高度约 20–24px（<44px 触控目标）；只有 hover 反馈无 active；提交后只靠 disabled | `.gf-btn-sm{padding:2px 9px}`、`.gf-cap-item` |
| 4 风格一致 | 硬编码色值（#2563eb / #dc2626 / #16a34a / #b45309、rgba(128,128,128,…)），不跟 DSH 主题 token 与暗色模式 | CSS 第 365–437 行 |
| 5 布局响应 | 面板 8 个区块平铺无主次；设置页 4 张卡一屏堆叠，长表单无分组锚点；`.gf-name max-width:420px` 固定像素 | Panel()、SettingsSection() |
| 6 字号颜色 | 正文 12px 偏小（基准应 ≥13px，次要说明 12px）；标题 18px 与卡片 13px 层级只靠字重 | `.gf-root{font-size:13px}`、`.gf-title{18px}` |
| 8 表单反馈 | 保存按钮只在底部；错误/成功提示在页脚，不在字段旁；无必填/帮助一致布局 | SettingsSection 底部 `saved`/`actions.error` |
| — 一致性 | 同一状态在 4 处（头部状态、胶囊、横幅、面板）措辞/配色各写一遍；按钮文案过长（「立即收尾（全部运行中会话）」） | HeaderStatus / capsuleStateOf / bannerStateOf / Panel |
| — 浮层 | 胶囊悬浮簇靠 JS 量 `aboveTops` 避让计费行，规则散落在组件里 | `topbarOffsetOf` + ComposerCapsule `place()` |

## 2. 设计方向（ui-ux-pro-max 结论）

- **风格**：Minimalism & Swiss（专业工具、克制、网格、高对比、少装饰）；暗色/亮色都跟随 DSH 主题，不自己造第二套主题。
- **色彩**：中性底 + 单一强调色（业务蓝，用 DSH `--dsw-alias-state-business-primary` 等语义变量），状态色仅用于状态点/标签：闲时=绿、临近=琥珀、高峰=红、放行=蓝；**颜色必须配文字或形状**（圆点 + 文案，横幅带图标/边框）。
- **字体**：沿用 DSH 正文系统字体（不引外部字体）；面板正文 13px、说明 12px、标题 16–18px，行高 1.5；数字用 `font-variant-numeric: tabular-nums`。
- **间距/圆角**：8px 网格（4/8/12/16/24）；圆角 8（控件）/10（行卡片）/12（卡片）/999（胶囊）。
- **动效**：150–200ms ease-out 只用于 hover/展开/状态切换；`prefers-reduced-motion` 下关闭。
- **触控**：面板与设置页所有可点区域最小高度 32px（桌面）/44px（粗指针），行内按钮组间距 ≥8px。

## 3. 设计 token（CSS 变量，统一挂 `.gf-root` / 浮层根）

```
--gf-bg, --gf-bg-elev, --gf-border, --gf-border-strong
--gf-text, --gf-text-2, --gf-text-3
--gf-accent, --gf-accent-fg, --gf-accent-soft
--gf-ok, --gf-warn, --gf-danger (各配 -soft 背景)
--gf-radius-sm/md/lg/pill, --gf-space-1..5, --gf-shadow-1
--gf-font-13/12/11, --gf-line
```

全部用 `var(--dsw-alias-…, fallback)` 兜底，禁止在组件里写裸色值；状态色集中在一个 `statusTone()` 函数里（头部、胶囊、横幅、面板共用）。

## 4. 信息架构与各界面规划

### 4.1 侧栏面板（main / gaofeng-guard）
1. **顶部 Hero 卡**：阶段徽章（图标+文字）+ 一句倒计时（「1 小时 37 分后自动放行（18:00）」）+ 主按钮「全部放行」、次按钮「立即收尾」（危险操作弱化，不抢主按钮）。
2. **提醒条**：永久放行待复核（黄条 + 「复核」）；节假日缺表（黄条 + 「自动获取」）；可合并成「待处理」区，无则整块不渲染。
3. **暂存消息（最高优先）**：按会话分组卡片；组头会话名 + 条数；主按钮「合并放行（N 条）」；每条一行：时间 + 预览（2 行截断）+ 行内「放行此条并继续」「放行」「移除」（溢出菜单收纳）。空态一句「高峰时段被拦下的消息会出现在这里」。
4. **会话列表**：行 = 状态点 + 会话名 + 状态标签（被管/已放行/待复核/提前 N 分）+ 操作（放行下拉、收回、提前量设置折叠在行内「更多」）。已放行行降对比度。
5. **今日摘要**：8 个计数压成一行 chips（收尾 2 · 冻结 1 · 暂存 5 …），零值不显示，hover/焦点显示完整名称。
6. **最近操作**：默认折叠 `<details>`，展开显示末 15 条（时间 + 人话）。
7. **历史记录**：折叠在「已处理」里，不与当前状态混排。

### 4.2 设置页（settings.section / 高峰守卫）
- 顶部 sticky 操作栏：左「高峰守卫」标题 + 启用开关（即时保存），右「保存」「恢复为已保存的值」+ 未保存改动提示点。
- 4 个分组卡（带编号标题与一句说明）：
  1. **生效范围**：总开关、模型勾选（按 provider 分组、组头「整组通配」、全选/清空、已选计数）。
  2. **时间规则**：高峰时段（行式编辑器：星期 chips + 起止时间 + 删除）、提前收尾（0–180 分钟）、自动放行（开关）、模拟阶段（下拉，标注「仅调试」）。
  3. **节假日**：使用法定节假日开关、自动获取按钮 + 最近同步状态、当前生效表（折叠预览，按年份：休 N 天 / 班 N 天 / 来源标签）、额外节假日/调休 textarea（折叠高级）、外部节假日文件路径。
  4. **消息文案**：收尾指令、继续指令（textarea + 「插入变量」提示 `{minutes}` `{time}`）。
- 错误就近：字段下方红色 12px 文案；保存结果在顶部操作栏右侧显示 3 秒。
- 所有输入配 `<label for>`/`aria-describedby`；开关用 `role="switch"`。

### 4.3 会话头部状态（conversation.session.header.actions）
- 只保留一种形态：状态点 + 短文案 + 数量（「高峰冻结中 · 暂存 2 条」）；被放行/闲时不显示。
- 点击 → 打开侧栏面板；`role="status" aria-live="polite"` 只在计数变化时更新文本。
- 文案与胶囊/面板共用 `statusTone()`，不各写一份。

### 4.4 输入区胶囊与横幅（conversation.input.overlay）
- **胶囊**是唯一常驻状态入口：点 + 文字（「高峰 · 已拦」「已放行 · 到 18:00」「距高峰 5 分钟」），高度 24px，focus-visible 环；菜单按组分隔：放行（到闲时 / 到下次高峰前 / 永久）/ 暂存（合并放行 N 条）/ 维护（复核、撤销放行、立即收尾），键盘 ↑↓/Esc 可操作。
- **横幅**只在「高峰 + 本会话未放行 + 暂存 > 0」或「已暂停」时出现，文案压到 ≤ 2 段：「高峰时段 · 已暂停 · 暂存 2 条 · 18:00 自动放行」+「立即放行」；更窄时只保留按钮 + 数量。
- 悬浮簇避让规则收进 `placeTopbar()` 工具函数：量卡片上方 seat 内可见元素，取最小 top；保持现有 `topbarOffsetOf` 纯函数 + 单测。
- 颜色不作唯一信号：横幅用图标（⏸ 用 SVG）+ 文案，胶囊状态点配文字。

## 5. 组件拆分（client.js 内部，仍单文件）
- `tokens()`：CSS 变量 + 基础组件类（`.gf-btn` 三档、`.gf-chip`、`.gf-card`、`.gf-input`）。
- `statusTone(snap, sid)`：统一状态 → {color,label,icon}。
- `PanelHero` / `Reminders` / `HeldGroups` / `SessionList` / `TodayChips` / `RecentLog`。
- `SettingsSection` 拆 `ScopeCard` / `TimeCard` / `HolidayCard` / `MessageCard`。
- `ComposerCapsule` / `ComposerBanner` / `HeaderStatus` / `GuardIcon` 共用 tone 与文案。
- 纯逻辑（`__logic`）保持可单测：新增 `statusTone`、`todayChipsOf`、`menuGroupsOf` 等。

## 6. 实施步骤
1. **P1 设计底座**：CSS 变量化 + 按钮/输入/标签/卡片基础类 + focus-visible + reduced-motion；旧类名逐步映射，测试不变。
2. **P2 侧栏面板**：Hero + 提醒合并 + 暂存优先 + 会话行收敛 + 今日 chips + 折叠日志；补 `__logic` 单测。
3. **P3 设置页**：sticky 操作栏 + 4 分组 + 字段就近错误 + 折叠高级；模型勾选组件样式对齐。
4. **P4 输入区与头部**：tone 统一、菜单分组与键盘、横幅文案压缩、头部点击打开面板。
5. **P5 验证**：`node --test test/*.test.mjs` 全绿（现有 58 项 + 新增纯逻辑用例）；热重载后 CUA 实机截图核对亮/暗色、窄宽、无重叠；`impeccable`/`unslop` 复核一轮。
6. 每步可单独回滚（只动 client.js 与 test/client.test.mjs）；版本 0.4.0 完成后提交推送并写记忆。

## 7. 验收清单（ui-ux-pro-max pre-delivery）

2026-12-31 10:25 实施记录：P1–P4 已落地（`client.js` 全量重写，1283 行；`logic` 新增 `toneOf` / `todayChipsOf`）；`node --test test/*.test.mjs` 59 项全绿（客户端纯逻辑 14 项）。实机热重载后 CUA 截图确认（暗色、1920 宽）：侧栏面板 Hero + 今日 chips（只显非零）+ 暂存空态 + 会话行 + 提前收尾折叠；设置页 sticky 保存栏 + 4 编号卡片 + 动态「含 2026、2027 年表」+「当前生效节假日表（2 个年份）」+ 模型分组/整组通配/刷新；胶囊「● 已放行 · 到 12:00」与分组菜单（本会话已放行 / 维护）。另修：设置页同步状态在表已齐且本会话未同步时显示「当前年份表已齐，无需同步；点按钮可强制重新获取」。

- [x] 所有按钮/菜单项可键盘到达，`:focus-visible` 可见；菜单 Esc 关闭、焦点返回触发按钮 —— CSS 全局 `:focus-visible` 轮廓 + 菜单 role=menuitem / aria-haspopup / aria-expanded + Esc 关闭回焦 btnRef（实机未逐键验证）。
- [x] 状态不只靠颜色：点 + 文字；计数变化有 `aria-live="polite"` 播报 —— 头部状态与横幅 role=status aria-live=polite，胶囊/标签均带文字。
- [x] 保存/放行/收回操作有 loading → 成功/失败反馈，失败文案贴近操作处 —— 保存栏显示保存中…/未保存更改/错误 role=alert；按钮 disabled + busy 文案。
- [x] `prefers-reduced-motion` 下无动画 —— CSS `@media (prefers-reduced-motion: reduce)` 关闭过渡。
- [x] 全部单测通过，实机截图留证 —— 59 项全绿；暗色实机截图核对面板/设置页/胶囊菜单。
- [x] 文字对比度 ≥ 4.5:1 —— 按 DSH 主题实际色值计算：纯状态色在亮色下只有 2.1–2.3:1，已改为 `--gf-*-ink`（状态色向主题主文字色混 55–60%），亮/暗双主题在 bg2/bg3 上均 ≥ 4.76:1（ok 5.0–8.5、warn 4.76–8.9、danger 5.74–10.6）；tertiary 文字亮色 3.71→6.1；主按钮改用 DSH `button-primary-fill` + `label-primary-foreground` 成对 token；`--gf-warn` 修正为 `state-warn-primary`（原写错成 warning-primary 不存在）。
- [x] 面板/设置页在 360px 宽无横向滚动；长会话名/消息预览省略号 + title 全文 —— DSH 桌面主窗口最小宽度实测为 520px（System Events 设 420 被夹到 520x900），360px 在桌面无法实机；520px 断点（单列、sticky 保存栏堆叠、长名 ellipsis + title）由 CSS 覆盖，520 宽实机截图确认胶囊不挤压计费行。
- [x] 空态、加载中、出错三种状态每个区块都有 —— 面板/设置页各区块有空态（.gf-empty）、出错条（role=alert 保存错误 / 刷新失败在胶囊菜单与面板顶部）；加载中：首次读取显示「读取配置中…」（.gf-empty），未做骨架屏。
- [x] 胶囊/横幅在计费行存在、右侧栏打开变窄、暗色模式下均不重叠 —— 2026-12-31 10:31 实机：暗色 1920 面板/设置页/胶囊菜单；打开非豁免会话「A｜1230｜GitHub 项目分仓」横幅「高峰时段 · 本会话已暂停 · 12:00 自动放行 [立即放行]」+ 胶囊「● 高峰 · 已拦」+ 头部「● 高峰冻结中」并存不重叠；切浅色主题面板白底可读、横幅与胶囊同屏正常（已切回跟随系统）；窗口 520x900 窄宽胶囊与计费行不重叠（已还原 1920x1050）。
- [x] `impeccable` / `unslop` 复核一轮 —— 子代理复核报 8 项已全部修：胶囊 tone 从未生效（capsuleStateOf 补 `tone`）、头部状态色被层叠覆盖（补 `.gf-header-status.gf-tone-*`）、胶囊 effect 缺依赖数组、disabled 按钮仍响应 hover/active、菜单补 Arrow/Home/End + 打开聚焦首项 + 选后回焦、面板 Hero 去掉 aria-live（避免 4 秒轮询播报倒计时）、历史记录计数与列表口径一致（donePlans）、胶囊菜单显示状态刷新失败；清理死 CSS `.gf-nowrap` / 死 token `--gf-accent-soft` / 死变量 `--gf-color` / 未用 `useMemo`，统一 details 折叠样式、`.gf-mcheck` 间距、`.gf-cap-item` 圆角、`.gf-hero` 内边距、读取配置中样式。
