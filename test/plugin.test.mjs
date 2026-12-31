import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'

const dir = mkdtempSync(join(tmpdir(), 'gaofeng-plugin-'))
process.env.GAOFENG_GUARD_DATA_DIR = dir
writeFileSync(join(dir, 'settings.json'), JSON.stringify({ enabled: true, simulate: 'gaofeng', leadMinutes: 10, autoResume: true }))

// 测试默认离线：自动获取节假日表会立刻失败，不碰真实网络
globalThis.fetch = async () => { throw new Error('offline') }
const plugin = await import('../src/index.js')

function makeAgent(sessionId, status) {
  const agent = {
    id: sessionId,
    status,
    nextTurn: [],
    nextStep: [],
    cancels: [],
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    session: { header: { id: sessionId, cwd: '/tmp' } },
    inbox: null,
  }
  agent.inbox = {
    get nextTurn() { return agent.nextTurn },
    get nextStep() { return agent.nextStep },
    remove(id) {
      for (const list of [agent.nextTurn, agent.nextStep]) {
        const i = list.findIndex((m) => m.id === id)
        if (i >= 0) { list.splice(i, 1); return true }
      }
      return false
    },
  }
  agent.send = (msg, target, wakeup) => {
    if (target === 'next-step') agent.nextStep.push(msg)
    else agent.nextTurn.push(msg)
    void wakeup
  }
  agent.followup = (msg) => agent.send(msg, 'next-turn', true)
  agent.steer = (msg) => agent.send(msg, 'next-step', true)
  agent.cancel = (cause, options = {}) => {
    agent.cancels.push(cause)
    if (!options.keepInbox) { agent.nextTurn.length = 0; agent.nextStep.length = 0 }
    agent.status = 'idle'
  }
  return agent
}

function makeCtx(agents, extra = {}) {
  const routes = []
  let dispose = null
  const ctx = {
    effect(fn) { dispose = fn(); return () => {} },
    on() { return () => {} },
    get(name) {
      if (name in extra) return extra[name]
      if (name === 'agents') return { list: () => agents, get: (id) => agents.find((a) => a.id === id) }
      if (name === 'sessionTitle') return { get: (session) => ({ title: `标题-${session.header.id}` }) }
      if (name === 'sessionQuery') return { getListMetadata: (session) => ({ lastPromptAt: session.__lastPromptAt || 0, blank: false }) }
      return undefined
    },
    webServer: { register(route) { routes.push(route); return () => {} } },
  }
  return { ctx, routes, dispose: () => dispose?.() }
}

function makeReq(method, url, headers = {}, body = '') {
  const req = Readable.from(body ? [Buffer.from(body)] : [])
  req.method = method
  req.url = url
  req.headers = headers
  return req
}

function makeRes() {
  const res = { status: 0, headers: {}, body: '' }
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers || {} }
  res.end = (chunk) => { res.body += chunk ? String(chunk) : '' }
  return res
}

async function call(routes, method, path, body, withHeader = true) {
  const route = routes.find((r) => r.kind === 'prefix' && path.startsWith(r.path))
  const headers = withHeader ? { 'x-gaofeng-guard': '1' } : {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  const req = makeReq(method, path, headers, body === undefined ? '' : JSON.stringify(body))
  const res = makeRes()
  await route.handler(req, res)
  return { status: res.status, json: JSON.parse(res.body) }
}

test('插件入口：高峰冻结 → 暂存拦截 → 放行 → 放行后照常', async () => {
  const a = makeAgent('sess-1', 'running')
  const { ctx, routes, dispose } = makeCtx([a])
  plugin.apply(ctx, {})
  assert.equal(routes.length, 1)
  assert.equal(routes[0].path, '/api/gaofeng-guard')

  // 启动即高峰：运行中的会话被 cancel（保留 inbox）
  assert.equal(a.cancels.length, 1)
  assert.equal(a.cancels[0].kind, 'hook')

  // GET /state：会话被管、阶段 gaofeng
  let r = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
  assert.equal(r.status, 200)
  assert.equal(r.json.data.phase, 'gaofeng')
  const row = r.json.data.sessions.find((s) => s.sessionId === 'sess-1')
  assert.ok(row)
  assert.equal(row.gated, true)

  // 高峰新消息：被暂存，不进 inbox 的下一步
  const msg1 = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }
  a.followup(msg1)
  assert.ok(a.nextTurn.includes(msg1), '暂存消息进了 inbox 等待')
  r = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
  assert.equal(r.json.data.counts.held, 1)
  assert.equal(r.json.data.plans[0].itemId, msg1.id)

  // POST 缺头 → 403
  r = await call(routes, 'POST', '/api/gaofeng-guard/release', { sessionId: 'sess-1' }, false)
  assert.equal(r.status, 403)

  // 手动放行（到闲时）
  r = await call(routes, 'POST', '/api/gaofeng-guard/release', { sessionId: 'sess-1', mode: 'window' })
  assert.equal(r.status, 200)
  assert.equal(r.json.data.counts.held, 0)
  const texts = a.nextTurn.map((m) => m.content.map((b) => b.text || '').join(''))
  assert.ok(texts.includes('你好'), '原消息重新送达')
  assert.ok(texts.some((t) => t.includes('闲时时段已经开始')), '继续指令已送达')
  r = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
  assert.equal(r.json.data.sessions.find((s) => s.sessionId === 'sess-1').gated, false)

  // 放行后新消息照常通过
  const msg2 = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '第二条' }], source: { kind: 'user' } }
  a.followup(msg2)
  assert.ok(a.nextTurn.includes(msg2))
  r = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
  assert.equal(r.json.data.counts.held, 0)

  // 收回放行：运行中立刻冻结
  a.status = 'running'
  r = await call(routes, 'POST', '/api/gaofeng-guard/revoke', { sessionId: 'sess-1' })
  assert.equal(r.status, 200)
  assert.equal(a.cancels.length, 2)

  // 改配置：强制 open（当前真实时间可能正处高峰，用模拟阶段覆盖）
  r = await call(routes, 'POST', '/api/gaofeng-guard/config', { simulate: 'open' })
  assert.equal(r.status, 200)
  assert.equal(r.json.data.phase, 'open')

  // 配置落盘
  const saved = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
  assert.equal(saved.simulate, 'open')
  assert.equal(saved.enabled, true)
  assert.ok(existsSync(join(dir, 'state.json')))

  // 未知接口 404
  r = await call(routes, 'POST', '/api/gaofeng-guard/nope', {})
  assert.equal(r.status, 404)

  dispose()
})

test('模型目录接口：从 DSH llm 服务实时读取 provider 分组，勾选列表可保存', async () => {
  const a = makeAgent('sess-m', 'idle')
  const llm = {
    listProviders: () => [{ id: 'workbuddy-global', name: 'WorkBuddy' }, { id: 'broken', name: '坏提供方' }],
    listModels: async (provider) => {
      if (provider === 'broken') throw new Error('boom')
      return [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
        { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
      ]
    },
  }
  const { ctx, routes, dispose } = makeCtx([a], { llm })
  plugin.apply(ctx, {})

  let r = await call(routes, 'GET', '/api/gaofeng-guard/models', undefined, false)
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.data.groups, [{
    id: 'workbuddy-global',
    name: 'WorkBuddy',
    models: [
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' },
    ],
  }])
  assert.equal(r.json.data.failures.length, 1)
  assert.equal(r.json.data.failures[0].id, 'broken')

  // 保存勾选结果并落盘
  r = await call(routes, 'POST', '/api/gaofeng-guard/config', { models: ['workbuddy-global/deepseek-v4.1-flash'] })
  assert.equal(r.status, 200)
  assert.deepEqual(r.json.data.config.models, ['workbuddy-global/deepseek-v4.1-flash'])
  const saved = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
  assert.deepEqual(saved.models, ['workbuddy-global/deepseek-v4.1-flash'])

  // 没有 llm 服务时不崩，返回 failures
  const ctx2 = makeCtx([a])
  const routes2 = []
  ctx2.ctx.webServer.register = (route) => { routes2.push(route); return () => {} }
  plugin.apply(ctx2.ctx, {})
  const r2 = await call(routes2, 'GET', '/api/gaofeng-guard/models', undefined, false)
  assert.equal(r2.status, 200)
  assert.deepEqual(r2.json.data.groups, [])
  assert.equal(r2.json.data.failures.length, 1)
  dispose()
  ctx2.dispose()
})

test('插件重载后暂存不丢：重启加载 state.json，暂存仍在并可放行', async () => {
  const prevDir = process.env.GAOFENG_GUARD_DATA_DIR
  const dir2 = mkdtempSync(join(tmpdir(), 'gaofeng-reload-'))
  writeFileSync(join(dir2, 'settings.json'), JSON.stringify({ enabled: true, simulate: 'gaofeng', leadMinutes: 10, autoResume: true }))
  process.env.GAOFENG_GUARD_DATA_DIR = dir2
  try {
    const a1 = makeAgent('sess-r', 'idle')
    const one = makeCtx([a1])
    plugin.apply(one.ctx, {})
    const msg = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '重启前暂存' }], source: { kind: 'user' } }
    a1.followup(msg)
    assert.ok(a1.nextTurn.includes(msg), '高峰消息先进 inbox 暂存')
    const onDisk = JSON.parse(readFileSync(join(dir2, 'state.json'), 'utf8'))
    assert.equal(onDisk.plans.length, 1)
    assert.equal(onDisk.plans[0].status, 'held')
    assert.equal(onDisk.plans[0].itemId, msg.id)
    one.dispose()

    // 模拟重启：新 agent 带着落盘的 inbox 消息回来，state 从 state.json 加载
    const a2 = makeAgent('sess-r', 'idle')
    a2.nextTurn.push(msg)
    const two = makeCtx([a2])
    plugin.apply(two.ctx, {})
    let r = await call(two.routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
    assert.equal(r.json.data.counts.held, 1, '重载后暂存仍在')
    r = await call(two.routes, 'POST', '/api/gaofeng-guard/release', { sessionId: 'sess-r', mode: 'window' })
    assert.equal(r.status, 200)
    assert.ok(a2.nextTurn.includes(msg), '重载后暂存消息仍能放行送达')
    two.dispose()
  } finally {
    process.env.GAOFENG_GUARD_DATA_DIR = prevDir
  }
})

test('自动获取节假日表：缺 2027 表时启动自动请求 holiday-cn 并写入 holidaysAuto', async () => {
  const prevDir = process.env.GAOFENG_GUARD_DATA_DIR
  const prevFetch = globalThis.fetch
  const dir3 = mkdtempSync(join(tmpdir(), 'gaofeng-holiday-'))
  writeFileSync(join(dir3, 'settings.json'), JSON.stringify({ enabled: true, simulate: 'gaofeng', leadMinutes: 10, autoResume: true }))
  process.env.GAOFENG_GUARD_DATA_DIR = dir3
  const cn = { year: 2027, days: [
    { name: '元旦', date: '2027-01-01', isOffDay: true },
    { name: '春节', date: '2027-01-31', isOffDay: false },
  ] }
  let fetched = []
  globalThis.fetch = async (url) => {
    fetched.push(String(url))
    if (String(url).includes('api.github.com')) {
      return { ok: true, text: async () => JSON.stringify({ content: Buffer.from(JSON.stringify(cn)).toString('base64') }) }
    }
    return { ok: true, text: async () => JSON.stringify(cn) }
  }
  try {
    const a = makeAgent('sess-h', 'idle')
    const { ctx, routes, dispose } = makeCtx([a])
    plugin.apply(ctx, {})
    let r
    for (let i = 0; i < 50; i++) {
      r = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
      if ((r.json.data.holidayAutoYears || []).includes('2027')) break
      await new Promise((res) => setTimeout(res, 10))
    }
    assert.ok(fetched.length > 0, '自动发起了网络请求')
    assert.ok((r.json.data.holidayAutoYears || []).includes('2027'), '2027 表已自动写入')
    assert.equal(r.json.data.holidayWarning, null, '补齐后不再提醒')
    assert.deepEqual(r.json.data.config.holidaysAuto['2027'], { holidays: ['2027-01-01'], workdays: ['2027-01-31'] })
    const onDisk = JSON.parse(readFileSync(join(dir3, 'settings.json'), 'utf8'))
    assert.ok(onDisk.holidaysAuto['2027'], 'holidaysAuto 已落盘')
    // 手动强制同步接口
    r = await call(routes, 'POST', '/api/gaofeng-guard/holidays-sync', {})
    assert.equal(r.status, 200)
    assert.equal(r.json.data.holidaySync.ok, true)
    assert.ok((r.json.data.holidayAutoYears || []).includes('2027'))
    dispose()
  } finally {
    globalThis.fetch = prevFetch
    process.env.GAOFENG_GUARD_DATA_DIR = prevDir
  }
})

test('自动获取节假日表：api 失败回退 raw 源，状态里标来源 auto', async () => {
  const prevDir = process.env.GAOFENG_GUARD_DATA_DIR
  const prevFetch = globalThis.fetch
  const dir4 = mkdtempSync(join(tmpdir(), 'gaofeng-holiday-fallback-'))
  writeFileSync(join(dir4, 'settings.json'), JSON.stringify({ enabled: true, simulate: 'gaofeng', leadMinutes: 10, autoResume: true }))
  process.env.GAOFENG_GUARD_DATA_DIR = dir4
  const cn = { year: 2027, days: [{ name: '元旦', date: '2027-01-01', isOffDay: true }] }
  const calls = []
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    if (String(url).includes('api.github.com')) return { ok: false, status: 500, text: async () => '' }
    return { ok: true, text: async () => JSON.stringify(cn) }
  }
  try {
    const a = makeAgent('sess-hf', 'idle')
    const { ctx, routes, dispose } = makeCtx([a])
    plugin.apply(ctx, {})
    let r
    for (let i = 0; i < 50; i++) {
      r = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
      if ((r.json.data.holidayAutoYears || []).includes('2027')) break
      await new Promise((res) => setTimeout(res, 10))
    }
    assert.ok(calls.some((u) => u.includes('api.github.com')), '先试 api.github.com')
    assert.ok(calls.some((u) => u.includes('raw.githubusercontent.com')), 'api 失败回退 raw')
    assert.ok((r.json.data.holidayAutoYears || []).includes('2027'))
    const eff = r.json.data.holidayEffective.find((y) => y.year === '2027')
    assert.equal(eff.source, 'auto')
    assert.deepEqual(eff.holidays, ['2027-01-01'])
    dispose()
  } finally {
    globalThis.fetch = prevFetch
    process.env.GAOFENG_GUARD_DATA_DIR = prevDir
  }
})

test('自动获取节假日表：两源都失败后 6 小时内不重试，强制同步接口立即重试成功', async () => {
  const prevDir = process.env.GAOFENG_GUARD_DATA_DIR
  const prevFetch = globalThis.fetch
  const dir5 = mkdtempSync(join(tmpdir(), 'gaofeng-holiday-fail-'))
  writeFileSync(join(dir5, 'settings.json'), JSON.stringify({ enabled: true, simulate: 'gaofeng', leadMinutes: 10, autoResume: true }))
  process.env.GAOFENG_GUARD_DATA_DIR = dir5
  const cn = { year: 2027, days: [{ name: '元旦', date: '2027-01-01', isOffDay: true }] }
  let calls = 0
  let succeed = false
  globalThis.fetch = async () => {
    calls++
    if (!succeed) throw new Error('offline')
    return { ok: true, text: async () => JSON.stringify(cn) }
  }
  try {
    const a = makeAgent('sess-hff', 'idle')
    const { ctx, routes, dispose } = makeCtx([a])
    plugin.apply(ctx, {})
    let r
    for (let i = 0; i < 50; i++) {
      r = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
      if (r.json.data.holidaySync && r.json.data.holidaySync.at > 0) break
      await new Promise((res) => setTimeout(res, 10))
    }
    const callsAfterStart = calls
    assert.ok(callsAfterStart >= 2, '启动时两个来源都试过')
    assert.equal(r.json.data.holidaySync.ok, false)
    assert.equal(r.json.data.holidaySync.error.includes('offline'), true)
    // 6 小时内：保存配置触发自动检查，但不应重新请求
    r = await call(routes, 'POST', '/api/gaofeng-guard/config', { simulate: 'gaofeng' })
    assert.equal(r.status, 200)
    await new Promise((res) => setTimeout(res, 30))
    assert.equal(calls, callsAfterStart, '6 小时内不重试')
    // 强制同步立即重试
    succeed = true
    r = await call(routes, 'POST', '/api/gaofeng-guard/holidays-sync', {})
    assert.equal(r.status, 200)
    assert.ok(calls > callsAfterStart, '强制同步重新请求')
    assert.equal(r.json.data.holidaySync.ok, true)
    assert.ok((r.json.data.holidayAutoYears || []).includes('2027'))
    dispose()
  } finally {
    globalThis.fetch = prevFetch
    process.env.GAOFENG_GUARD_DATA_DIR = prevDir
  }
})

test('外部节假日文件：内容变化后 GET /state 自动重读，旧文件条目被替换，清空路径后剔除', async () => {
  const prevDir = process.env.GAOFENG_GUARD_DATA_DIR
  const dir6 = mkdtempSync(join(tmpdir(), 'gaofeng-hfile-'))
  const file = join(dir6, 'holidays-2027.txt')
  writeFileSync(file, '2027-02-05 班\n')
  writeFileSync(join(dir6, 'settings.json'), JSON.stringify({ enabled: true, simulate: 'open', leadMinutes: 10, autoResume: true }))
  process.env.GAOFENG_GUARD_DATA_DIR = dir6
  try {
    const a = makeAgent('sess-hfile', 'idle')
    const { ctx, routes, dispose } = makeCtx([a])
    plugin.apply(ctx, {})
    let r = await call(routes, 'POST', '/api/gaofeng-guard/config', { holidayFile: file })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json.data.config.holidays['2027'], { holidays: [], workdays: ['2027-02-05'] })
    const eff = r.json.data.holidayEffective.find((y) => y.year === '2027')
    assert.equal(eff.source, 'manual')
    // 改文件内容 → 下次 GET /state 自动重读
    writeFileSync(file, '2027-02-06 班\n2027-02-07 休\n')
    r = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
    assert.deepEqual(r.json.data.config.holidays['2027'], { holidays: ['2027-02-07'], workdays: ['2027-02-06'] })
    const onDisk = JSON.parse(readFileSync(join(dir6, 'settings.json'), 'utf8'))
    assert.deepEqual(onDisk.holidays['2027'], { holidays: ['2027-02-07'], workdays: ['2027-02-06'] })
    // 清空文件路径 → 文件贡献的条目剔除
    r = await call(routes, 'POST', '/api/gaofeng-guard/config', { holidayFile: '', holidays: {} })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json.data.config.holidays, {})
    dispose()
  } finally {
    process.env.GAOFENG_GUARD_DATA_DIR = prevDir
  }
})

test('插件入口：子代理高峰期间自由启动（followup 不暂存、不冻结）', async () => {
  const prevDir = process.env.GAOFENG_GUARD_DATA_DIR
  const dir5 = mkdtempSync(join(tmpdir(), 'gaofeng-subagent-'))
  writeFileSync(join(dir5, 'settings.json'), JSON.stringify({ enabled: true, simulate: 'gaofeng', leadMinutes: 10, autoResume: true }))
  process.env.GAOFENG_GUARD_DATA_DIR = dir5
  try {
    const main = makeAgent('sess-main', 'idle')
    const sub = makeAgent('sess-sub', 'idle')
    sub.session.header.origin = 'subagent'
    sub.session.header.parentSession = 'sess-main'
    sub.session.header.delegationDepth = 1
    const { ctx, routes, dispose } = makeCtx([main, sub])
    plugin.apply(ctx, {})
    assert.deepEqual(sub.cancels, [], '子代理启动时不被冻结')
    const msg = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '子代理任务' }], source: { kind: 'user' } }
    sub.followup(msg)
    assert.ok(sub.nextTurn.includes(msg), '子代理消息直接送达')
    const r = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
    assert.equal(r.json.data.counts.held, 0, '不暂存子代理消息')
    // 主会话照常被拦
    const msg2 = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '主会话消息' }], source: { kind: 'user' } }
    main.followup(msg2)
    const r2 = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
    assert.equal(r2.json.data.counts.held, 1)
    dispose()
  } finally {
    process.env.GAOFENG_GUARD_DATA_DIR = prevDir
  }
})

// 原型上有方法的 agent（和真实 DSH 的 Agent 类一样：followup/steer/send/cancel 在原型上）
function makeProtoAgent(sessionId, status) {
  const a = {
    id: sessionId,
    status,
    nextTurn: [],
    nextStep: [],
    cancels: [],
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    session: { header: { id: sessionId, cwd: '/tmp' } },
  }
  Object.setPrototypeOf(a, {
    send(msg, target) {
      if (target === 'next-step') this.nextStep.push(msg)
      else this.nextTurn.push(msg)
    },
    followup(msg) { this.send(msg, 'next-turn', true) },
    steer(msg) { this.send(msg, 'next-step', true) },
    cancel(cause, options = {}) {
      this.cancels.push(cause)
      if (!options.keepInbox) { this.nextTurn.length = 0; this.nextStep.length = 0 }
      this.status = 'idle'
    },
  })
  a.inbox = {
    get nextTurn() { return a.nextTurn },
    get nextStep() { return a.nextStep },
    remove(id) {
      for (const list of [a.nextTurn, a.nextStep]) {
        const i = list.findIndex((m) => m.id === id)
        if (i >= 0) { list.splice(i, 1); return true }
      }
      return false
    },
  }
  return a
}

test('重载不叠加包装：旧实例包装被替换/还原，warn 只发 1 条收尾', async () => {
  const prevDir = process.env.GAOFENG_GUARD_DATA_DIR
  const dir6 = mkdtempSync(join(tmpdir(), 'gaofeng-reload-wrap-'))
  writeFileSync(join(dir6, 'settings.json'), JSON.stringify({ enabled: true, simulate: 'warn', leadMinutes: 10, autoResume: true }))
  process.env.GAOFENG_GUARD_DATA_DIR = dir6
  try {
    const a = makeProtoAgent('sess-rw', 'idle')
    const one = makeCtx([a])
    plugin.apply(one.ctx, {})
    assert.equal(a.nextStep.length, 0, '空闲会话不收尾')
    assert.notEqual(a.steer, Object.getPrototypeOf(a).steer, 'apply 后实例上有包装')

    // 模拟热重载：旧实例未卸载就装上第二个实例（真实场景里旧包装可能还留在 agent 上）
    a.status = 'running'
    try { rmSync(join(dir6, 'state.json')) } catch { /* 还没写盘 */ }
    const two = makeCtx([a])
    plugin.apply(two.ctx, {})
    assert.equal(a.nextStep.length, 1, '只发 1 条收尾，不因旧包装叠加重复投递')
    assert.ok(String(a.nextStep[0].content[0].text).includes('高峰守卫'))

    // 卸载后实例上的包装被还原（own property 被删，回到原型方法）
    two.dispose()
    assert.equal(Object.prototype.hasOwnProperty.call(a, 'steer'), false, 'dispose 后还原本例方法')
    assert.equal(Object.prototype.hasOwnProperty.call(a, 'followup'), false)
    one.dispose()
  } finally {
    process.env.GAOFENG_GUARD_DATA_DIR = prevDir
  }
})

test('最近使用时间：取 sessionQuery.lastPromptAt 与 createdAt 较大值，写进快照', async () => {
  const a = makeAgent('sess-old', 'idle')
  a.session.header.createdAt = 1000
  a.session.__lastPromptAt = 1000
  const b = makeAgent('sess-new', 'idle')
  b.session.header.createdAt = 500
  b.session.__lastPromptAt = 9000
  const c = makeAgent('sess-blank', 'idle')
  c.session.header.createdAt = 7000
  const { ctx, routes, dispose } = makeCtx([a, b, c])
  plugin.apply(ctx, {})
  const r = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
  const byId = Object.fromEntries(r.json.data.sessions.map((x) => [x.sessionId, x.activityAt]))
  assert.equal(byId['sess-new'], 9000)
  assert.equal(byId['sess-old'], 1000)
  assert.equal(byId['sess-blank'], 7000)
  dispose()
})

test('快照附带侧栏同源清单：全部会话 + 工作区归属 + 置顶/归档集合', async () => {
  const a = makeAgent('sess-sb-live', 'idle')
  const extra = {
    sessionQuery: {
      getListMetadata: () => ({ lastPromptAt: 0, blank: false }),
      listSessions: async () => [
        { header: { id: 'sess-sb-live', cwd: '/w/a', createdAt: 10 }, live: true },
        { header: { id: 'sess-sb-cold', cwd: '/w/a', createdAt: 5 }, live: false },
        { header: { id: 'sess-sb-sub', cwd: '/w/a', createdAt: 6, origin: 'subagent', parentSession: 'sess-sb-live' }, live: true },
      ],
    },
    sessionProjections: {
      summaryKeys: () => new Set(['title', 'sessionListMetadata']),
      getProjectionsFromCache: (h) => ({ values: h.id === 'sess-sb-cold'
        ? { title: '冷会话', sessionListMetadata: { blank: false, lastPromptAt: 77 } }
        : { title: '热会话', sessionListMetadata: { blank: true, lastPromptAt: null } } }),
    },
    workspaceRegistry: {
      list: () => [{ id: 'ws-1', title: '开发项目', path: '/w/a', sessionIds: ['sess-sb-live', 'sess-sb-cold'] }],
      archivedSessionIds: ['sess-sb-gone'],
      pinnedSessionIds: ['sess-sb-live'],
    },
  }
  const { ctx, routes, dispose } = makeCtx([a], extra)
  plugin.apply(ctx, {})
  const r = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
  const sb = r.json.data.sidebar
  assert.ok(sb)
  assert.equal(sb.sessions.length, 3)
  const cold = sb.sessions.find((x) => x.sessionId === 'sess-sb-cold')
  assert.equal(cold.title, '冷会话')
  assert.equal(cold.updatedAt, 77)
  assert.equal(cold.blank, false)
  assert.equal(cold.workspaceId, 'ws-1')
  assert.equal(sb.sessions.find((x) => x.sessionId === 'sess-sb-sub').origin, 'subagent')
  assert.deepEqual(sb.workspaces.map((w) => w.id), ['ws-1'])
  assert.deepEqual(sb.archived, ['sess-sb-gone'])
  assert.deepEqual(sb.pinned, ['sess-sb-live'])
  dispose()
})

test('goal 自动续跑接线：高峰时暂停 goal，手动放行后恢复（走 DSH goals 服务）', async () => {
  const prevDir = process.env.GAOFENG_GUARD_DATA_DIR
  const dirG = mkdtempSync(join(tmpdir(), 'gaofeng-goal-'))
  writeFileSync(join(dirG, 'settings.json'), JSON.stringify({ enabled: true, simulate: 'gaofeng', leadMinutes: 10, autoResume: true }))
  process.env.GAOFENG_GUARD_DATA_DIR = dirG
  try {
  const a = makeAgent('sess-goal', 'idle')
  const view = { id: 'goal-1', revision: 1, phase: 'active', activation: 'armed' }
  const calls = []
  const goals = {
    get: (agent) => (agent.id === 'sess-goal' ? { ...view } : undefined),
    disarm: (agent) => { calls.push('disarm'); view.activation = 'disarmed'; return { ...view } },
    resume: (agent, ref) => {
      calls.push(`resume:${ref.id}:${ref.revision}`)
      if (view.phase !== 'active' || view.activation === 'armed') throw new Error('GOAL_INVALID_TRANSITION')
      view.activation = 'armed'
      view.revision += 1
      return { ...view }
    },
  }
  const { ctx, routes, dispose } = makeCtx([a], { goals })
  plugin.apply(ctx, {})
  assert.deepEqual(calls, ['disarm'], '启动即高峰：goal 续跑被暂停')
  assert.equal(view.activation, 'disarmed')
  let r = await call(routes, 'GET', '/api/gaofeng-guard/state', undefined, false)
  assert.equal(r.status, 200)
  const logs = (r.json.data.recentLogs || []).map((e) => e.type)
  assert.ok(logs.includes('goal-disarm'), '日志有 goal-disarm')
  // 放行该会话 → 恢复 goal 续跑（带当前 revision）
  r = await call(routes, 'POST', '/api/gaofeng-guard/release', { sessionId: 'sess-goal', mode: 'window' })
  assert.equal(r.status, 200)
  assert.equal(view.activation, 'armed')
  assert.equal(view.revision, 2)
  assert.deepEqual(calls, ['disarm', 'resume:goal-1:1'])
  // 收回放行 → 再次暂停
  r = await call(routes, 'POST', '/api/gaofeng-guard/revoke', { sessionId: 'sess-goal' })
  assert.equal(r.status, 200)
  assert.equal(view.activation, 'disarmed')
  // 卸载插件 → 把暂停过的 goal 还回去
  dispose()
  assert.equal(view.activation, 'armed')
  } finally {
    process.env.GAOFENG_GUARD_DATA_DIR = prevDir
  }
})
