import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Gate } from '../src/gate.js'
import { holidayCoverage, nextPeakStartAt, parseHolidayFile } from '../src/schedule.js'

const at = (s) => Date.parse(s)
const textOf = (msg) => msg.content.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n')

function makeWorld(nowIso) {
  const clock = { t: at(nowIso) }
  const infos = []
  function attachInbox(agent) {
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
  }
  const host = {
    now: () => clock.t,
    listAgents: () => infos.map((i) => i),
    find: (sid) => infos.find((i) => i.sessionId === sid) || null,
    inboxMessage(agent, itemId) {
      for (const list of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
        const m = list.find((x) => x.id === itemId)
        if (m) return m
      }
      return null
    },
    inboxRemove(agent, itemId) { return agent.inbox.remove(itemId) },
    enqueue(agent, msg) { agent.nextTurn.push(msg) },
    deliver(agent, msg, kind) {
      if (kind === 'steer' && agent.status === 'running') agent.nextStep.push(msg)
      else agent.nextTurn.push(msg)
    },
    cancel(agent, reason) {
      agent.cancels.push(reason)
      agent.status = 'idle'
    },
    makeMessage(text) {
      return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
    },
  }
  function add({ sessionId, title, status = 'idle', modelText = 'deepseek-chat', provider = '', model = '', isSubagent = false, parentSessionId = null }) {
    const agent = { id: sessionId, status, nextTurn: [], nextStep: [], cancels: [] }
    attachInbox(agent)
    const info = {
      agent,
      sessionId,
      title,
      isSubagent,
      parentSessionId,
      modelText,
      provider,
      model,
      get status() { return agent.status },
    }
    infos.push(info)
    return info
  }
  return { clock, host, add, infos }
}

function makeGate(world, config = { leadMinutes: 10 }) {
  const logs = []
  const gate = new Gate({ host: world.host, config, log: (e) => logs.push(e) })
  gate.setSave(() => {})
  return { gate, logs }
}

function userMsg(text) {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

// ---- schedule -------------------------------------------------------------

test('parseHolidayFile: 文本「日期 休/班」与 JSON 两种格式', () => {
  const text = parseHolidayFile('# 2027 年\n2027-01-01 休\n2027-02-14 班\n2027-05-01 调休\n')
  assert.deepEqual(text, { 2027: { holidays: ['2027-01-01'], workdays: ['2027-02-14', '2027-05-01'] } })
  const json = parseHolidayFile(JSON.stringify({ 2027: { holidays: ['2027-01-01'], workdays: ['2027-02-14'] } }))
  assert.deepEqual(json, { 2027: { holidays: ['2027-01-01'], workdays: ['2027-02-14'] } })
  assert.throws(() => parseHolidayFile('[1,2]'), /按年份分组/)
})

test('holidayCoverage: 当前年份有表不提醒；12 月提醒下一年；覆盖后不提醒', () => {
  assert.equal(holidayCoverage(at('2026-06-01T10:00:00+08:00')), null)
  const dec = holidayCoverage(at('2026-12-30T10:00:00+08:00'))
  assert.ok(dec && dec.includes('2027 年'), '12 月应提醒下一年')
  const jan = holidayCoverage(at('2027-01-05T10:00:00+08:00'))
  assert.ok(jan && jan.includes('2027 年') && jan.includes('2026'))
  assert.equal(holidayCoverage(at('2026-12-30T10:00:00+08:00'), { holidays: { 2027: { holidays: ['2027-01-01'], workdays: [] } } }), null)
  assert.equal(holidayCoverage(at('2027-01-05T10:00:00+08:00'), { useOfficialHolidays: false }), null)
})

test('nextPeakStartAt: 闲时给当天开始，高峰中给下一次开始', () => {
  assert.equal(nextPeakStartAt(at('2026-12-30T07:00:00+08:00')), at('2026-12-30T09:00:00+08:00'))
  assert.equal(nextPeakStartAt(at('2026-12-30T10:00:00+08:00')), at('2026-12-30T14:00:00+08:00'))
  assert.equal(nextPeakStartAt(at('2026-12-30T19:00:00+08:00')), at('2026-12-31T09:00:00+08:00'))
  assert.equal(nextPeakStartAt(at('2026-12-30T10:00:00+08:00'), { simulate: 'open' }), null)
})

// ---- gate: 会话级提前收尾 -------------------------------------------------

test('会话级提前收尾：各自按自己的提前量发收尾，不互相等', () => {
  const w = makeWorld('2026-12-30T08:50:00+08:00')
  const A = w.add({ sessionId: 's-a', title: 'A', status: 'running' })
  const B = w.add({ sessionId: 's-b', title: 'B', status: 'running' })
  const { gate } = makeGate(w)
  gate.setSessionLead('s-a', 3, at('2026-12-30T08:40:00+08:00'))

  gate.evaluate()
  assert.equal(B.agent.nextStep.length, 1, 'B 按全局 10 分钟在 08:50 收到收尾')
  assert.equal(A.agent.nextStep.length, 0, 'A 提前量 3 分钟，08:50 还没到点')
  assert.ok(textOf(B.agent.nextStep[0]).includes('10 分钟'))

  w.clock.t = at('2026-12-30T08:57:00+08:00')
  gate.evaluate()
  assert.equal(A.agent.nextStep.length, 1, 'A 在 08:57 收到收尾')
  assert.ok(textOf(A.agent.nextStep[0]).includes('3 分钟'), '文案里的剩余分钟按会话提前量算')

  w.clock.t = at('2026-12-30T08:58:00+08:00')
  gate.evaluate()
  assert.equal(A.agent.nextStep.length, 1, '不重复发')

  // 恢复跟随全局
  gate.setSessionLead('s-a', null)
  const row = gate.snapshot().sessions.find((r) => r.sessionId === 's-a')
  assert.equal(row.leadMinutes, null)
  assert.throws(() => gate.setSessionLead('s-a', 'abc'), /必须是数字/)
})

test('会话级提前收尾：更长的提前量在 warn 之前就发', () => {
  const w = makeWorld('2026-12-30T08:40:00+08:00')
  const A = w.add({ sessionId: 's-a', title: 'A', status: 'running' })
  const B = w.add({ sessionId: 's-b', title: 'B', status: 'running' })
  const { gate } = makeGate(w, { leadMinutes: 10 })
  gate.setSessionLead('s-a', 20)
  gate.evaluate()
  assert.equal(gate.phase, 'open')
  assert.equal(A.agent.nextStep.length, 1, 'A 提前 20 分钟，08:40 就收尾')
  assert.ok(textOf(A.agent.nextStep[0]).includes('20 分钟'))
  assert.equal(B.agent.nextStep.length, 0)
})

// ---- gate: 三种放行模式 ---------------------------------------------------

test('放行到下次高峰前：闲时保持放行，到下次高峰开始失效', () => {
  const w = makeWorld('2026-12-30T15:00:00+08:00')
  const A = w.add({ sessionId: 's-a', title: 'A', status: 'idle' })
  const { gate } = makeGate(w)
  const snap = gate.releaseSession('s-a', 'today')
  const row = snap.sessions.find((r) => r.sessionId === 's-a')
  assert.equal(row.exemptAlways, false)
  assert.equal(row.exemptMode, 'today')
  assert.equal(row.exemptUntil, at('2026-12-31T09:00:00+08:00'))
  assert.equal(row.exempt, true)

  w.clock.t = at('2026-12-30T19:00:00+08:00')
  A.agent.status = 'running'
  gate.evaluate()
  assert.equal(A.agent.cancels.length, 0, '晚上闲时不被冻')

  w.clock.t = at('2026-12-31T09:00:00+08:00')
  gate.evaluate()
  const after = gate.snapshot().sessions.find((r) => r.sessionId === 's-a')
  assert.equal(after.exempt, false)
  assert.equal(after.gated, true)
  assert.equal(A.agent.cancels.length, 1, '下次高峰到点重新受管')
})

test('永久放行 7 天后提醒复核，复核后重新计时；可关提醒', () => {
  const w = makeWorld('2026-12-30T10:00:00+08:00')
  w.add({ sessionId: 's-a', title: 'A', status: 'idle' })
  const { gate } = makeGate(w)
  const t0 = w.clock.t
  let snap = gate.releaseSession('s-a', 'always')
  let row = snap.sessions.find((r) => r.sessionId === 's-a')
  assert.equal(row.exemptMode, 'always')
  assert.equal(row.exemptSetAt, t0)
  assert.equal(row.exemptReviewDue, false)
  assert.equal(snap.counts.reviewDue, 0)

  w.clock.t = t0 + 7 * 24 * 3600 * 1000 + 60000
  snap = gate.evaluate()
  row = snap.sessions.find((r) => r.sessionId === 's-a')
  assert.equal(row.exemptReviewDue, true, '满 7 天提醒复核')
  assert.equal(snap.counts.reviewDue, 1)

  snap = gate.reviewSession('s-a')
  row = snap.sessions.find((r) => r.sessionId === 's-a')
  assert.equal(row.exemptReviewDue, false)
  assert.equal(row.exemptSetAt, w.clock.t)
  assert.equal(snap.today.counts.review, 1)

  // 关掉提醒
  w.clock.t += 8 * 24 * 3600 * 1000
  gate.updateConfig({ alwaysReviewDays: 0 })
  snap = gate.evaluate()
  assert.equal(snap.sessions.find((r) => r.sessionId === 's-a').exemptReviewDue, false)
  assert.throws(() => gate.reviewSession('s-missing'), /没有永久放行/)
})

// ---- gate: 放行此条并继续 / 多条合并 --------------------------------------

test('放行此条并继续：只放这一条，会话本高峰内放行，不发继续指令', () => {
  const w = makeWorld('2026-12-30T15:00:00+08:00')
  const A = w.add({ sessionId: 's-a', title: 'A', status: 'idle' })
  const { gate } = makeGate(w)
  const m1 = userMsg('第一条')
  const m2 = userMsg('第二条')
  // 模拟 index.js 的拦截：这两条被暂存
  const info = w.host.find('s-a')
  gate.holdMessage(info, m1, 'followup')
  gate.holdMessage(info, m2, 'followup')

  let snap = gate.releaseItem(m1.id, { continue: true })
  const row = snap.sessions.find((r) => r.sessionId === 's-a')
  assert.equal(row.exempt, true)
  assert.equal(row.exemptMode, 'window')
  assert.equal(row.exemptUntil, at('2026-12-30T18:00:00+08:00'))
  assert.equal(snap.plans.find((p) => p.itemId === m1.id).status, 'released')
  assert.equal(snap.plans.find((p) => p.itemId === m1.id).reason, 'manual-continue')
  assert.equal(snap.plans.find((p) => p.itemId === m2.id).status, 'held')
  assert.equal(A.agent.nextTurn.length, 2, '第一条重新送达 + 第二条仍暂存')
  const delivered = A.agent.nextTurn.find((m) => m.id === m1.id)
  assert.ok(delivered && textOf(delivered) === '第一条')
  assert.ok(A.agent.nextTurn.some((m) => m.id === m2.id))
  assert.ok(!A.agent.nextTurn.some((m) => textOf(m).includes('闲时时段已经开始')), '不发继续指令')
  assert.equal(snap.today.counts.release, 1)
  assert.equal(snap.today.counts.releaseSession, 1)
})

test('同一会话多条暂存：闲时自动放行时合并成 1 条，按先后顺序', () => {
  const w = makeWorld('2026-12-30T15:00:00+08:00')
  const A = w.add({ sessionId: 's-a', title: 'A', status: 'idle' })
  const B = w.add({ sessionId: 's-b', title: 'B', status: 'idle' })
  const { gate } = makeGate(w)
  gate.evaluate()
  const infoA = w.host.find('s-a')
  const infoB = w.host.find('s-b')
  const a1 = userMsg('A1')
  const a2 = userMsg('A2')
  const a3 = userMsg('A3')
  const b1 = userMsg('B1')
  for (const m of [a1, a2, a3]) gate.holdMessage(infoA, m, 'followup')
  gate.holdMessage(infoB, b1, 'followup')
  gate.state.sessions['s-a'].waitingRelease = true
  gate.state.sessions['s-b'].waitingRelease = true

  w.clock.t = at('2026-12-30T18:00:00+08:00')
  const snap = gate.evaluate()
  assert.equal(snap.counts.held, 0)
  const merged = A.agent.nextTurn.filter((m) => textOf(m) !== '' && !textOf(m).includes('闲时时段已经开始'))
  assert.equal(merged.length, 1, 'A 三条合并成 1 条')
  assert.equal(textOf(merged[0]), 'A1\n\nA2\n\nA3')
  assert.equal(B.agent.nextTurn[0] && textOf(B.agent.nextTurn[0]), 'B1')
  assert.equal(B.agent.nextTurn.length, 2, 'B 单条不合并 + 继续指令')
  for (const p of snap.plans) {
    assert.equal(p.status, 'released')
    assert.equal(p.reason, 'auto')
  }
  assert.ok(snap.plans.filter((p) => p.sessionId === 's-a').every((p) => p.note.includes('合并为 1 条')))
  assert.equal(snap.today.counts.release, 4)
})

test('合并投递失败：全部放回暂存队列，保持 held', () => {
  const w = makeWorld('2026-12-30T15:00:00+08:00')
  const A = w.add({ sessionId: 's-a', title: 'A', status: 'idle' })
  const { gate } = makeGate(w)
  gate.evaluate()
  const info = w.host.find('s-a')
  const m1 = userMsg('X1')
  const m2 = userMsg('X2')
  gate.holdMessage(info, m1, 'followup')
  gate.holdMessage(info, m2, 'followup')
  const realDeliver = w.host.deliver
  w.host.deliver = () => { throw new Error('boom') }
  const snap = gate.releaseSession('s-a', 'window')
  w.host.deliver = realDeliver
  assert.equal(snap.counts.held, 2)
  assert.ok(snap.plans.filter((p) => p.status === 'held').every((p) => p.note.includes('合并投递失败')))
  assert.equal(A.agent.nextTurn.length, 2, '两条都回到 inbox')
})

test('手动「全部放行」也按会话合并', () => {
  const w = makeWorld('2026-12-30T15:00:00+08:00')
  const A = w.add({ sessionId: 's-a', title: 'A', status: 'idle' })
  const { gate } = makeGate(w)
  gate.evaluate()
  const info = w.host.find('s-a')
  const m1 = userMsg('Y1')
  const m2 = userMsg('Y2')
  gate.holdMessage(info, m1, 'followup')
  gate.holdMessage(info, m2, 'followup')
  const snap = gate.releaseAll()
  assert.equal(snap.counts.held, 0)
  assert.equal(A.agent.nextTurn.length, 1)
  assert.equal(textOf(A.agent.nextTurn[0]), 'Y1\n\nY2')
  assert.equal(snap.plans[0].reason, 'manual-all')
})

// ---- gate: 模型通配 -------------------------------------------------------

test('模型通配：provider/* 只拦该 provider 下所有模型；* 拦全部', () => {
  const w = makeWorld('2026-12-30T15:00:00+08:00')
  const A = w.add({ sessionId: 's-a', status: 'idle', provider: 'workbuddy-global', model: 'deepseek-v4.1-flash' })
  const B = w.add({ sessionId: 's-b', status: 'idle', provider: 'workbuddy-global', model: 'deepseek-v4-pro' })
  const C = w.add({ sessionId: 's-c', status: 'idle', provider: 'other', model: 'deepseek-chat' })
  const { gate } = makeGate(w, { leadMinutes: 10, models: ['workbuddy-global/*'] })
  gate.evaluate()
  assert.equal(gate.shouldHold(w.host.find('s-a')), true)
  assert.equal(gate.shouldHold(w.host.find('s-b')), true)
  assert.equal(gate.shouldHold(w.host.find('s-c')), false)
  gate.updateConfig({ models: ['*'] })
  assert.equal(gate.shouldHold(w.host.find('s-c')), true)
  gate.updateConfig({ models: ['other/deepseek-chat'] })
  assert.equal(gate.shouldHold(w.host.find('s-a')), false)
  assert.equal(gate.shouldHold(w.host.find('s-c')), true)
  void A; void B; void C
})

// ---- gate: 今日摘要计数 ---------------------------------------------------

test('今日摘要：收尾、冻结、暂存、放行、恢复都计数，跨天重置', () => {
  const w = makeWorld('2026-12-30T08:50:00+08:00')
  const A = w.add({ sessionId: 's-a', title: 'A', status: 'running' })
  const B = w.add({ sessionId: 's-b', title: 'B', status: 'running' })
  const { gate } = makeGate(w)
  gate.evaluate()
  assert.equal(gate.snapshot().today.counts.wrap, 2)

  w.clock.t = at('2026-12-30T09:00:00+08:00')
  gate.evaluate()
  assert.equal(gate.snapshot().today.counts.freeze, 2)

  const m = userMsg('高峰里发的')
  gate.holdMessage(w.host.find('s-a'), m, 'followup')
  let snap = gate.evaluate()
  assert.equal(snap.today.counts.hold, 1)

  snap = gate.releaseSession('s-a', 'window')
  assert.equal(snap.today.counts.release, 1)
  assert.equal(snap.today.counts.releaseSession, 1)

  w.clock.t = at('2026-12-30T12:00:00+08:00')
  snap = gate.evaluate()
  assert.equal(snap.today.counts.resume, 1, 'B 没手动放行，闲时自动发继续指令')
  assert.equal(snap.today.day, '2026-12-30')
  void B

  w.clock.t = at('2026-12-31T08:50:00+08:00')
  A.agent.status = 'running'
  snap = gate.evaluate()
  assert.equal(snap.today.day, '2026-12-31')
  assert.equal(snap.today.counts.wrap, 1, '跨天后重新计数')
  assert.equal(snap.today.counts.freeze, undefined)
})
