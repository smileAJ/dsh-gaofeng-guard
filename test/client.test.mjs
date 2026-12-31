import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = readFileSync(join(root, 'client.js'), 'utf8')

let loaded = null
const ReactStub = {
  createElement: () => null,
  useState: (v) => [v, () => {}],
  useEffect: () => {},
  useCallback: (f) => f,
  useMemo: (f) => f(),
  useRef: (v) => ({ current: v }),
  Component: class { constructor(props) { this.props = props; this.state = {}; } },
}
globalThis.window = { __ModuleLoader__: { load: (m) => { loaded = m } } }
globalThis.document = { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} } }
new Function(src)()
const plugin = loaded.factory((name) => (name === 'react' ? ReactStub : {}))
const L = plugin.__logic

test('模块加载与纯逻辑导出', () => {
  assert.equal(plugin.name, 'gaofeng-guard')
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(typeof L.capsuleStateOf, 'function')
  assert.equal(typeof L.logTextOf, 'function')
})

test('模型通配：provider/* 匹配该组全部模型，* 匹配全部', () => {
  assert.equal(L.providerWildcard('deepseek'), 'deepseek/*')
  assert.equal(L.modelMatchesList(['deepseek/*'], 'deepseek/deepseek-chat'), true)
  assert.equal(L.modelMatchesList(['deepseek/*'], 'deepseek/deepseek-reasoner'), true)
  assert.equal(L.modelMatchesList(['deepseek/*'], 'openai/gpt-5'), false)
  assert.equal(L.modelMatchesList(['*'], 'anything/at-all'), true)
  assert.equal(L.modelMatchesList(['deepseek/deepseek-chat'], 'deepseek/deepseek-chat'), true)
  assert.equal(L.modelMatchesList(['deepseek/deepseek-chat'], 'deepseek/deepseek-reasoner'), false)
  assert.equal(L.modelMatchesList([], 'deepseek/deepseek-chat'), false)
})

test('整组通配勾选：勾选换成通配、取消展开成整组模型', () => {
  const keys = ['deepseek/deepseek-chat', 'deepseek/deepseek-reasoner']
  const on = L.nextModelsAfterGroupToggle(['openai/gpt-5', 'deepseek/deepseek-chat'], 'deepseek', keys)
  assert.deepEqual(on, ['openai/gpt-5', 'deepseek/*'])
  const off = L.nextModelsAfterGroupToggle(on, 'deepseek', keys)
  assert.deepEqual(off, ['openai/gpt-5', 'deepseek/deepseek-chat', 'deepseek/deepseek-reasoner'])
})

const NOON = new Date(2026, 11, 30, 12, 0, 0).getTime()
const snapBase = (over) => Object.assign({
  enabled: true, phase: 'gaofeng', simulated: false, peakEndAt: NOON, nextChangeAt: NOON, nextPhase: 'open', now: NOON - 3600000,
  counts: { held: 0, sessions: 1, exempt: 0 },
  sessions: [], plans: [], today: { day: '2026-12-30', counts: {} }, recentLogs: [], holidayWarning: null,
}, over)
const rowBase = (over) => Object.assign({
  sessionId: 's-a', title: '会话A', live: true, status: 'idle', heldCount: 0, exempt: false, exemptAlways: false, exemptUntil: null,
  exemptSetAt: null, exemptMode: null, exemptReviewDue: false, waitingRelease: false, frozenAt: null, modelText: 'deepseek/deepseek-chat', leadMinutes: null,
}, over)

test('头部状态：高峰冻结/临近高峰/待放行/放行后隐藏', () => {
  assert.equal(L.headerStatusOf(snapBase({ sessions: [rowBase({})] }), 's-a').text, '高峰冻结中')
  assert.equal(L.headerStatusOf(snapBase({ sessions: [rowBase({ heldCount: 2 })] }), 's-a').text, '高峰冻结中 · 暂存 2 条')
  assert.equal(L.headerStatusOf(snapBase({ phase: 'gaofeng', sessions: [rowBase({ exempt: true })] }), 's-a'), null)
  assert.equal(L.headerStatusOf(snapBase({ phase: 'warn', sessions: [rowBase({})] }), 's-a').text.indexOf('临近高峰 · '), 0)
  assert.equal(L.headerStatusOf(snapBase({ phase: 'open', sessions: [rowBase({ heldCount: 1 })] }), 's-a').text, '待放行 1 条')
  assert.equal(L.headerStatusOf(snapBase({ phase: 'open', sessions: [rowBase({})] }), 's-a'), null)
  assert.equal(L.headerStatusOf(snapBase({ enabled: false, sessions: [rowBase({})] }), 's-a'), null)
  assert.equal(L.headerStatusOf(snapBase({ sessions: [rowBase({})] }), null), null)
})

test('输入区胶囊：高峰/已放行/永久放行/待复核/临近/闲时/停用', () => {
  assert.equal(L.capsuleStateOf(snapBase({ sessions: [rowBase({})] }), 's-a').text, '高峰 · 已拦')
  assert.equal(L.capsuleStateOf(snapBase({ sessions: [rowBase({ heldCount: 3 })] }), 's-a').text, '高峰暂存 3')
  assert.equal(L.capsuleStateOf(snapBase({ sessions: [rowBase({ exempt: true, exemptUntil: NOON })] }), 's-a').text, '已放行 · 到 12:00')
  assert.equal(L.capsuleStateOf(snapBase({ sessions: [rowBase({ exempt: true, exemptAlways: true })] }), 's-a').text, '已永久放行')
  assert.equal(L.capsuleStateOf(snapBase({ sessions: [rowBase({ exempt: true, exemptAlways: true, exemptReviewDue: true })] }), 's-a').text, '已永久放行 · 待复核')
  assert.equal(L.capsuleStateOf(snapBase({ phase: 'warn', minutesToNext: 5, sessions: [rowBase({})] }), 's-a').text, '距高峰 5 分钟')
  assert.equal(L.capsuleStateOf(snapBase({ phase: 'open', sessions: [rowBase({})] }), 's-a').text, '峰谷守卫 · 闲时')
  assert.equal(L.capsuleStateOf(snapBase({ enabled: false, sessions: [rowBase({})] }), 's-a').text, '峰谷守卫 · 停用')
  assert.equal(L.capsuleStateOf(snapBase({ sessions: [] }), 's-a').text, '高峰 · 已拦')
})

test('横幅：高峰未放行才暂停；暂存提示；放行后只有暂存提示', () => {
  const b1 = L.bannerStateOf(snapBase({ sessions: [rowBase({ heldCount: 2 })] }), 's-a')
  assert.equal(b1.paused, true)
  assert.equal(b1.actionLabel, '立即放行')
  assert.ok(b1.text.indexOf('本会话已暂停，暂存 2 条') >= 0)
  const b2 = L.bannerStateOf(snapBase({ phase: 'open', sessions: [rowBase({ heldCount: 1 })] }), 's-a')
  assert.equal(b2.paused, false)
  assert.equal(b2.actionLabel, '放行暂存')
  assert.equal(L.bannerStateOf(snapBase({ sessions: [rowBase({ exempt: true, heldCount: 1 })] }), 's-a').paused, false)
  assert.equal(L.bannerStateOf(snapBase({ sessions: [rowBase({ exempt: true })] }), 's-a'), null)
  assert.equal(L.bannerStateOf(snapBase({ enabled: false, sessions: [rowBase({})] }), 's-a'), null)
})

test('会话标签：待复核标黄，reason 历史记录', () => {
  const tags = L.sessionTagsOf(rowBase({ heldCount: 1, exempt: true, exemptAlways: true, exemptReviewDue: true, waitingRelease: true, frozenAt: 1798596000000 }))
  const byKey = {}
  tags.forEach((t) => { byKey[t.key] = t })
  assert.equal(byKey.st.text, '空闲')
  assert.equal(byKey.h.text, '暂存 1 条')
  assert.equal(byKey.e.text, '已放行（永久）· 待复核')
  assert.equal(byKey.e.className, 'gf-tag is-warn')
  assert.equal(byKey.w.text, '等待放行')
  assert.ok(byKey.f.text.indexOf('已冻结') === 0)
  assert.equal(L.sessionTagsOf(rowBase({ exempt: true, exemptUntil: NOON })).find((t) => t.key === 'e').text, '已放行（至 12:00）')
  assert.equal(L.sessionTagsOf(null).length, 0)
})

test('暂存分组：按会话分组，保持计划顺序', () => {
  const snap = snapBase({
    plans: [
      { itemId: 'i1', sessionId: 's-a', sessionTitle: 'A', status: 'held', heldAt: 3 },
      { itemId: 'i2', sessionId: 's-b', sessionTitle: 'B', status: 'held', heldAt: 2 },
      { itemId: 'i3', sessionId: 's-a', sessionTitle: 'A', status: 'held', heldAt: 1 },
      { itemId: 'i4', sessionId: 's-c', sessionTitle: 'C', status: 'released', heldAt: 0 },
    ],
  })
  const g = L.heldGroupsOf(snap)
  assert.equal(g.length, 2)
  assert.equal(g[0].sessionId, 's-a')
  assert.deepEqual(g[0].plans.map((p) => p.itemId), ['i1', 'i3'])
  assert.equal(g[1].sessionId, 's-b')
  assert.equal(g[1].plans.length, 1)
  assert.deepEqual(L.heldGroupsOf(null), [])
})

test('复核按钮可见性：只在待复核时显示', () => {
  assert.equal(L.reviewVisibleOf({ exemptAlways: true, exemptReviewDue: true }), true)
  assert.equal(L.reviewVisibleOf({ exemptAlways: true, exemptReviewDue: false }), false)
  assert.equal(L.reviewVisibleOf({ exemptAlways: false, exemptReviewDue: true }), false)
  assert.equal(L.reviewVisibleOf(null), false)
})

test('今日摘要：8 个计数，缺省 0', () => {
  const t = L.todaySummaryOf(snapBase({ today: { day: '2026-12-30', counts: { wrap: 2, hold: 5, release: 1 } } }))
  assert.deepEqual(t.map((x) => x.key), ['wrap', 'freeze', 'hold', 'release', 'releaseSession', 'resume', 'revoke', 'review'])
  const by = {}
  t.forEach((x) => { by[x.key] = x.value })
  assert.equal(by.wrap, 2)
  assert.equal(by.freeze, 0)
  assert.equal(by.hold, 5)
  assert.equal(by.release, 1)
  assert.equal(by.resume, 0)
  assert.equal(L.todaySummaryOf(null).length, 8)
})

test('操作日志文案：各类型都有人话', () => {
  assert.equal(L.logTextOf({ type: 'wrap', title: 'A', minutes: 10, time: '09:00' }), '收尾指令 → A（距高峰 10 分钟，09:00 开始）')
  assert.equal(L.logTextOf({ type: 'transition', from: 'open', to: 'warn' }), '阶段切换：闲时 → 临近高峰')
  assert.equal(L.logTextOf({ type: 'freeze', title: 'A' }), '冻结会话 A')
  assert.equal(L.logTextOf({ type: 'hold', title: 'A', preview: '你好' }), '暂存消息 ← A：你好')
  assert.equal(L.logTextOf({ type: 'release-merged', title: 'A', count: 3 }), '合并放行 3 条 → A')
  assert.equal(L.logTextOf({ type: 'release-merged-session', title: 'A', flushed: 2 }), '合并放行并继续 → A（2 条）')
  assert.equal(L.logTextOf({ type: 'review', title: 'A' }), '复核永久放行 → A')
  assert.equal(L.logTextOf({ type: 'lead', sessionId: 's-a', leadMinutes: null }), '会话提前量 s-a → 跟随全局')
  assert.equal(L.logTextOf({ type: 'error', where: 'wrap', message: 'boom' }), '出错（wrap）：boom')
  assert.equal(L.logTextOf(null), '')
})

test('节假日开关文案按生效表年份动态显示；同步/重载日志有人话', () => {
  assert.equal(L.holidayLabelOf({ holidayEffective: [{ year: '2026' }, { year: '2027' }] }), '周末与法定节假日按闲时（含 2026、2027 年表）')
  assert.equal(L.holidayLabelOf({ holidayEffective: [{ year: '2027' }] }), '周末与法定节假日按闲时（含 2027 年表）')
  assert.equal(L.holidayLabelOf({}), '周末与法定节假日按闲时')
  assert.equal(L.holidayLabelOf(null), '周末与法定节假日按闲时')
  assert.equal(L.logTextOf({ type: 'holiday-sync', ok: true, years: ['2027'] }), '自动获取节假日表成功：2027')
  assert.equal(L.logTextOf({ type: 'holiday-sync', ok: false, error: 'offline' }), '自动获取节假日表失败（offline）')
  assert.equal(L.logTextOf({ type: 'holiday-file-reload', years: ['2027'] }), '节假日文件已重载：2027')
})

test('输入区悬浮簇避让上方行：有上方行时上移到最上一行之上，没有时保持 4px', () => {
  const card = { top: 900, bottom: 980, height: 80 }
  // 上方有一行（顶边 870，底边 892）
  assert.equal(L.topbarOffsetOf(card, [870]), 34)
  // 上方叠了两行：取最上面那行（顶边 840）
  assert.equal(L.topbarOffsetOf(card, [870, 840]), 64)
  // 忽略在卡片下方的/无效的值
  assert.equal(L.topbarOffsetOf(card, [984, null, NaN, 950]), 4)
  assert.equal(L.topbarOffsetOf(card, []), 4)
  assert.equal(L.topbarOffsetOf(card, null), 4)
  assert.equal(L.topbarOffsetOf(null, [870]), 4)
})

test('UI 重写新增纯逻辑：状态色调映射与今日非零 chips', () => {
  assert.equal(L.toneOf('gaofeng'), 'gf-tone-danger')
  assert.equal(L.toneOf('warn'), 'gf-tone-warn')
  assert.equal(L.toneOf('open'), 'gf-tone-ok')
  assert.equal(L.toneOf('exempt'), 'gf-tone-accent')
  assert.equal(L.toneOf('whatever'), 'gf-tone-info')
  const chips = L.todayChipsOf(snapBase({ today: { day: '2026-12-31', counts: { wrap: 2, hold: 0, release: 5, review: 0 } } }))
  assert.deepEqual(chips.map((c) => c.key + ':' + c.value), ['wrap:2', 'release:5'])
  assert.deepEqual(L.todayChipsOf(snapBase({})), [])
  assert.deepEqual(L.todayChipsOf(null), [])
})

test('工作区分组：按 workspace 路径分组、标签取末段、未知归最后', () => {
  const snap = snapBase({
    sessions: [
      rowBase({ sessionId: 's-1', workspace: '/Users/aj/Documents/deepseek-harness/开发项目' }),
      rowBase({ sessionId: 's-2', workspace: '/Users/aj/dsh-plugins/jy-toolbox/' }),
      rowBase({ sessionId: 's-3', workspace: '/Users/aj/Documents/deepseek-harness/开发项目' }),
      rowBase({ sessionId: 's-4', workspace: '' }),
    ],
  })
  const groups = L.sessionGroupsOf(snap)
  assert.equal(groups.length, 3)
  const byLabel = Object.fromEntries(groups.map((g) => [g.label, g]))
  assert.deepEqual(byLabel['jy-toolbox'].rows.map((r) => r.sessionId), ['s-2'])
  assert.deepEqual(byLabel['开发项目'].rows.map((r) => r.sessionId), ['s-1', 's-3'])
  assert.equal(byLabel['未知工作区'].key, 'ws:__unknown__')
  assert.equal(groups[groups.length - 1].key, 'ws:__unknown__')
  assert.deepEqual(L.sessionGroupsOf(null), [])
  assert.equal(L.workspaceLabelOf('/a/b/c/'), 'c')
  assert.equal(L.workspaceLabelOf(''), '未知工作区')
})

test('按放行状态分组：未放行一组、已放行一组，空组不显示', () => {
  const snap = snapBase({
    sessions: [
      rowBase({ sessionId: 'a', exempt: true, workspace: '/x' }),
      rowBase({ sessionId: 'b', exempt: false, workspace: '/y' }),
      rowBase({ sessionId: 'c', exempt: true, workspace: '/y' }),
    ],
  })
  const g = L.sessionGroupsOf(snap, 'status')
  assert.deepEqual(g.map((x) => x.label), ['未放行', '已放行'])
  assert.deepEqual(g[0].rows.map((r) => r.sessionId), ['b'])
  assert.deepEqual(g[1].rows.map((r) => r.sessionId), ['a', 'c'])
  assert.equal(g[0].key, 'status:pending')
  assert.equal(g[1].key, 'status:exempt')
  const allExempt = L.sessionGroupsOf(snapBase({ sessions: [rowBase({ sessionId: 'a', exempt: true })] }), 'status')
  assert.deepEqual(allExempt.map((x) => x.label), ['已放行'])
  assert.deepEqual(L.sessionGroupsOf(snapBase({ sessions: [] }), 'status'), [])
})

test('组内按最近使用排序：activityAt 降序，相同保持原顺序', () => {
  const snap = snapBase({ sessions: [
    rowBase({ sessionId: 'old', workspace: '/x', activityAt: 100 }),
    rowBase({ sessionId: 'new', workspace: '/x', activityAt: 300 }),
    rowBase({ sessionId: 'mid', workspace: '/x', activityAt: 200 }),
    rowBase({ sessionId: 'same', workspace: '/x', activityAt: 200 }),
  ] })
  const g = L.sessionGroupsOf(snap, 'workspace')
  assert.deepEqual(g[0].rows.map((r) => r.sessionId), ['new', 'mid', 'same', 'old'])
  const st = L.sessionGroupsOf(snapBase({ sessions: [
    rowBase({ sessionId: 'a', exempt: true, activityAt: 1 }),
    rowBase({ sessionId: 'b', exempt: true, activityAt: 5 }),
  ] }), 'status')
  assert.deepEqual(st[0].rows.map((r) => r.sessionId), ['b', 'a'])
})

test('侧栏同源会话：排除子代理/侧聊/空白/归档，置顶在前，按工作区归属分组', () => {
  const snap = snapBase({
    sessions: [
      rowBase({ sessionId: 'live1', title: '门禁标题', workspace: '/Users/aj/x', activityAt: 50, exempt: true, heldCount: 2 }),
    ],
    sidebar: {
      sessions: [
        { sessionId: 'cold-old', title: '旧会话', cwd: '/Users/aj/x', origin: '', blank: false, createdAt: 1, updatedAt: 100, live: false, workspaceId: 'w1' },
        { sessionId: 'live1', title: '旧标题', cwd: '/Users/aj/x', origin: '', blank: false, createdAt: 1, updatedAt: 200, live: true, workspaceId: 'w1' },
        { sessionId: 'pin', title: '置顶会话', cwd: '/Users/aj/x', origin: '', blank: false, createdAt: 1, updatedAt: 10, live: false, workspaceId: 'w1' },
        { sessionId: 'sub', title: '子代理', cwd: '/Users/aj/x', origin: 'subagent', blank: false, createdAt: 1, updatedAt: 999, live: true, workspaceId: 'w1' },
        { sessionId: 'side', title: '侧聊', cwd: '/Users/aj/x', origin: 'side', blank: false, createdAt: 1, updatedAt: 999, live: true, workspaceId: 'w1' },
        { sessionId: 'blank', title: '', cwd: '/Users/aj/x', origin: '', blank: true, createdAt: 1, updatedAt: 999, live: true, workspaceId: 'w1' },
        { sessionId: 'arch', title: '已归档', cwd: '/Users/aj/x', origin: '', blank: false, createdAt: 1, updatedAt: 999, live: false, workspaceId: 'w1' },
        { sessionId: 'loose', title: '未归属', cwd: '/tmp/other', origin: '', blank: false, createdAt: 1, updatedAt: 150, live: false, workspaceId: '' },
      ],
      workspaces: [
        { id: 'w1', title: '开发项目', path: '/Users/aj/x', sessionIds: ['cold-old', 'live1', 'pin', 'sub', 'side', 'blank', 'arch'] },
      ],
      archived: ['arch'],
      pinned: ['pin'],
    },
  })
  const rows = L.sidebarRowsOf(snap)
  assert.deepEqual(rows.map((r) => r.sessionId), ['pin', 'live1', 'loose', 'cold-old'])
  const live = rows.find((r) => r.sessionId === 'live1')
  assert.equal(live.title, '门禁标题')
  assert.equal(live.exempt, true)
  assert.equal(live.heldCount, 2)
  assert.equal(rows.find((r) => r.sessionId === 'cold-old').status, 'offline')
  const groups = L.sessionGroupsOf(snap, 'workspace')
  assert.deepEqual(groups.map((g) => g.label), ['开发项目', '未分组'])
  assert.deepEqual(groups[0].rows.map((r) => r.sessionId), ['pin', 'live1', 'cold-old'])
  const st = L.sessionGroupsOf(snap, 'status')
  assert.deepEqual(st.map((g) => g.label), ['未放行', '已放行'])
  assert.deepEqual(st[1].rows.map((r) => r.sessionId), ['live1'])
})

test('工作区组默认只露前 5 条：展开其余 N 个会话；状态模式不限', () => {
  const rows = Array.from({ length: 16 }, (_, i) => ({ sessionId: 's' + i }))
  let v = L.visibleGroupRows(rows, 'workspace', false)
  assert.equal(v.rows.length, 5)
  assert.equal(v.rest, 11)
  v = L.visibleGroupRows(rows, 'workspace', true)
  assert.equal(v.rows.length, 16)
  assert.equal(v.rest, 0)
  v = L.visibleGroupRows(rows, 'status', false)
  assert.equal(v.rows.length, 16)
  assert.equal(v.rest, 0)
  v = L.visibleGroupRows(rows.slice(0, 5), 'workspace', false)
  assert.equal(v.rows.length, 5)
  assert.equal(v.rest, 0)
  v = L.visibleGroupRows(null, 'workspace', false)
  assert.deepEqual(v, { rows: [], rest: 0 })
})

test('操作日志文案：goal 自动续跑暂停/恢复', () => {
  assert.equal(L.logTextOf({ type: 'goal-disarm', title: 'A｜1231｜部署' }), '暂停 goal 自动续跑 → A｜1231｜部署')
  assert.equal(L.logTextOf({ type: 'goal-resume', sessionId: 's-1' }), '恢复 goal 自动续跑 → s-1')
})
