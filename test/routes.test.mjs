import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'

const dir = mkdtempSync(join(tmpdir(), 'gaofeng-routes-'))
process.env.GAOFENG_GUARD_DATA_DIR = dir
writeFileSync(join(dir, 'settings.json'), JSON.stringify({ enabled: true, simulate: 'gaofeng', leadMinutes: 10, autoResume: true }))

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
  agent.send = (msg, target) => { (target === 'next-step' ? agent.nextStep : agent.nextTurn).push(msg) }
  agent.followup = (msg) => agent.send(msg, 'next-turn')
  agent.steer = (msg) => agent.send(msg, 'next-step')
  agent.cancel = (cause, options = {}) => {
    agent.cancels.push(cause)
    if (!options.keepInbox) { agent.nextTurn.length = 0; agent.nextStep.length = 0 }
    agent.status = 'idle'
  }
  return agent
}

function makeCtx(agents) {
  const routes = []
  let dispose = null
  const ctx = {
    effect(fn) { dispose = fn(); return () => {} },
    on() { return () => {} },
    get(name) {
      if (name === 'agents') return { list: () => agents, get: (id) => agents.find((a) => a.id === id) }
      if (name === 'sessionTitle') return { get: (session) => ({ title: `标题-${session.header.id}` }) }
      return undefined
    },
    webServer: { register(route) { routes.push(route); return () => {} } },
  }
  return { ctx, routes, dispose: () => dispose?.() }
}

async function call(routes, method, path, body) {
  const route = routes.find((r) => r.kind === 'prefix' && path.startsWith(r.path))
  const headers = { 'x-gaofeng-guard': '1' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = path
  req.headers = headers
  const res = { status: 0, body: '' }
  res.writeHead = (status) => { res.status = status }
  res.end = (chunk) => { res.body += chunk ? String(chunk) : '' }
  await route.handler(req, res)
  return { status: res.status, json: JSON.parse(res.body) }
}

const textOf = (m) => m.content.map((b) => b.text || '').join('')

test('新接口：/release(today/always) /review /session-lead /release-item(andContinue) /release-merged /holidayFile', async () => {
  const a = makeAgent('sess-1', 'idle')
  const { ctx, routes, dispose } = makeCtx([a])
  plugin.apply(ctx, {})

  // 当前 simulate=gaofeng：放行到下次高峰前 → 模拟下升级为永久放行
  let r = await call(routes, 'POST', '/api/gaofeng-guard/release', { sessionId: 'sess-1', mode: 'today' })
  assert.equal(r.status, 200)
  let row = r.json.data.sessions.find((s) => s.sessionId === 'sess-1')
  assert.equal(row.exemptMode, 'today')
  assert.equal(row.exemptAlways, true)
  assert.equal(row.exempt, true)

  // 复核
  r = await call(routes, 'POST', '/api/gaofeng-guard/review', { sessionId: 'sess-1' })
  assert.equal(r.status, 200)
  row = r.json.data.sessions.find((s) => s.sessionId === 'sess-1')
  assert.equal(row.exemptReviewDue, false)
  assert.ok(typeof row.exemptSetAt === 'number')
  r = await call(routes, 'POST', '/api/gaofeng-guard/review', { sessionId: 'nope' })
  assert.equal(r.status, 409)

  // 撤销放行
  r = await call(routes, 'POST', '/api/gaofeng-guard/revoke', { sessionId: 'sess-1' })
  assert.equal(r.status, 200)
  row = r.json.data.sessions.find((s) => s.sessionId === 'sess-1')
  assert.equal(row.exemptMode, null)
  assert.equal(row.exemptSetAt, null)

  // 会话级提前量
  r = await call(routes, 'POST', '/api/gaofeng-guard/session-lead', { sessionId: 'sess-1', minutes: 25 })
  assert.equal(r.status, 200)
  assert.equal(r.json.data.sessions.find((s) => s.sessionId === 'sess-1').leadMinutes, 25)
  r = await call(routes, 'POST', '/api/gaofeng-guard/session-lead', { sessionId: 'sess-1', minutes: null })
  assert.equal(r.status, 200)
  assert.equal(r.json.data.sessions.find((s) => s.sessionId === 'sess-1').leadMinutes, null)
  r = await call(routes, 'POST', '/api/gaofeng-guard/session-lead', { sessionId: 'sess-1', minutes: 'x' })
  assert.equal(r.status, 400)

  // 高峰里发两条 → 暂存
  const m1 = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '消息一' }], source: { kind: 'user' } }
  const m2 = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '消息二' }], source: { kind: 'user' } }
  a.followup(m1)
  a.followup(m2)
  r = await call(routes, 'GET', '/api/gaofeng-guard/state')
  assert.equal(r.json.data.counts.held, 2)

  // 放行此条并继续：只放 m1，会话本高峰放行，不发继续指令
  r = await call(routes, 'POST', '/api/gaofeng-guard/release-item', { itemId: m1.id, andContinue: true })
  assert.equal(r.status, 200)
  assert.equal(r.json.data.counts.held, 1)
  assert.equal(r.json.data.plans.find((p) => p.itemId === m1.id).reason, 'manual-continue')
  assert.ok(a.nextTurn.some((m) => m.id === m1.id))
  assert.ok(!a.nextTurn.some((m) => textOf(m).includes('闲时时段已经开始')))
  // 撤回后 m2 仍暂存
  await call(routes, 'POST', '/api/gaofeng-guard/revoke', { sessionId: 'sess-1' })

  // 合并放行：m2 单条 → 直接送达；再补一条 m3 后 /release-merged 合并 2 条
  const m3 = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: '消息三' }], source: { kind: 'user' } }
  a.followup(m3)
  r = await call(routes, 'POST', '/api/gaofeng-guard/release-merged', { sessionId: 'sess-1' })
  assert.equal(r.status, 200)
  assert.equal(r.json.data.counts.held, 0)
  const merged = a.nextTurn.find((m) => textOf(m).includes('消息二'))
  assert.ok(merged && textOf(merged) === '消息二\n\n消息三')
  assert.equal(r.json.data.plans.find((p) => p.itemId === m2.id).reason, 'manual-merged')

  // 今日摘要与最近操作
  assert.equal(r.json.data.today.counts.hold, 3)
  assert.ok(r.json.data.today.counts.release >= 3)
  assert.ok(Array.isArray(r.json.data.recentLogs) && r.json.data.recentLogs.length > 0)
  assert.ok(r.json.data.recentLogs.some((e) => e.type === 'release-merged'))
  assert.equal(r.json.data.holidayFileError, null)
  assert.ok(Array.isArray(r.json.data.holidayYears) && r.json.data.holidayYears.includes('2026'))

  // 外部节假日文件：读入并合并
  const hfile = join(dir, 'holidays-2027.txt')
  writeFileSync(hfile, '2027-01-01 休\n2027-02-14 班\n')
  r = await call(routes, 'POST', '/api/gaofeng-guard/config', { simulate: 'gaofeng', holidayFile: hfile })
  assert.equal(r.status, 200)
  assert.equal(r.json.data.holidayFileError, null)
  assert.deepEqual(r.json.data.config.holidays['2027'], { holidays: ['2027-01-01'], workdays: ['2027-02-14'] })
  const saved = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
  assert.equal(saved.holidayFile, hfile)
  assert.deepEqual(saved.holidays['2027'].workdays, ['2027-02-14'])

  // 文件不存在：保存仍成功，但把错误带回来
  r = await call(routes, 'POST', '/api/gaofeng-guard/config', { holidayFile: join(dir, 'missing.txt') })
  assert.equal(r.status, 200)
  assert.ok(r.json.data.holidayFileError && r.json.data.holidayFileError.includes('读取节假日文件失败'))

  dispose()
})
