import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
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
