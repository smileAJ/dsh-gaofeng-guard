import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { CANCEL_REASON, Gate, defaultState, sanitizeState } from '../src/gate.js'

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
          if (i >= 0) {
            list.splice(i, 1)
            return true
          }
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

  function add({ sessionId, title, status = 'idle', modelText = 'deepseek-chat', isSubagent = false, parentSessionId = null }) {
    const agent = { id: sessionId, status, nextTurn: [], nextStep: [], cancels: [] }
    attachInbox(agent)
    const info = {
      agent,
      sessionId,
      title,
      isSubagent,
      parentSessionId,
      modelText,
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
  let saves = 0
  gate.setSave(() => { saves++ })
  return { gate, logs, saves: () => saves }
}

test('一天流程：闲时 → 临近高峰收尾 → 高峰冻结 → 闲时放行', () => {
  const w = makeWorld('2026-12-30T07:00:00+08:00')
  const A = w.add({ sessionId: 's-a', title: '会话A', status: 'running' })
  const B = w.add({ sessionId: 's-b', title: '会话B', status: 'idle' })
  const C = w.add({ sessionId: 's-c', title: '子代理', status: 'running', isSubagent: true, parentSessionId: 's-a' })
  const D = w.add({ sessionId: 's-d', title: '别的模型', status: 'running', modelText: 'gpt-4o' })
  const { gate } = makeGate(w)

  // 闲时
  let snap = gate.evaluate()
  assert.equal(gate.phase, 'open')
  assert.equal(snap.phase, 'open')
  assert.equal(gate.shouldHold(A), false)
  assert.equal(A.agent.nextStep.length, 0)
  assert.deepEqual(snap.sessions.map((r) => r.sessionId).sort(), ['s-a', 's-b', 's-d'])

  // 临近高峰：只给运行中且被管的会话发收尾指令
  w.clock.t = at('2026-12-30T08:50:00+08:00')
  snap = gate.evaluate()
  assert.equal(gate.phase, 'warn')
  assert.equal(A.agent.nextStep.length, 1)
  const wrapText = textOf(A.agent.nextStep[0])
  assert.ok(wrapText.includes('高峰守卫'))
  assert.ok(wrapText.includes('09:00'))
  assert.ok(wrapText.includes('10 分钟'))
  assert.equal(B.agent.nextStep.length, 0, '空闲会话不发收尾')
  assert.equal(C.agent.nextStep.length, 0, '子代理不发收尾')
  assert.equal(D.agent.nextStep.length, 0, '非 deepseek 模型不发收尾')
  assert.equal(gate.state.sessions['s-a'].waitingRelease, true)
  assert.equal(gate.state.sessions['s-a'].wrapSentAt, w.clock.t)
  // warn 阶段新消息照常放行，且补发收尾指令
  const idleWarn = w.add({ sessionId: 's-e', title: 'warn期新会话', status: 'running' })
  assert.equal(gate.shouldHold(idleWarn), false)
  gate.afterPass(idleWarn)
  assert.equal(idleWarn.agent.nextStep.length, 1)
  assert.equal(gate.state.sessions['s-e'].waitingRelease, true)

  // 高峰：运行中的被管会话被 cancel（保留 inbox）；子代理在高峰期间自由启动/运行，不冻结
  w.clock.t = at('2026-12-30T09:00:00+08:00')
  snap = gate.evaluate()
  assert.equal(gate.phase, 'gaofeng')
  assert.deepEqual(A.agent.cancels, [CANCEL_REASON])
  assert.deepEqual(C.agent.cancels, [], '子代理不冻结')
  assert.deepEqual(D.agent.cancels, [], '非 deepseek 不冻结')
  assert.equal(gate.state.sessions['s-a'].frozenAt, w.clock.t)
  assert.equal(gate.state.sessions['s-a'].waitingRelease, true)
  assert.equal(gate.state.sessions['s-e'].frozenAt, w.clock.t)
  assert.equal(gate.state.sessions['s-c']?.frozenAt ?? null, null, '子代理不单独记等待放行')

  // 高峰：新消息暂存
  assert.equal(gate.shouldHold(A), true)
  assert.equal(gate.shouldHold(D), false)
  assert.equal(gate.shouldHold(C), false, '子代理的消息不暂存')
  const msgA = w.host.makeMessage('A 高峰新消息')
  const planA = gate.holdMessage(A, msgA, 'followup')
  assert.equal(planA.status, 'held')
  assert.equal(planA.text, 'A 高峰新消息')
  assert.equal(A.agent.nextTurn.length, 1)
  const msgB = w.host.makeMessage('B 高峰新消息')
  const planB = gate.holdMessage(B, msgB, 'steer')
  assert.equal(planB.kind, 'steer')
  assert.equal(B.agent.nextTurn.length, 1)
  snap = gate.snapshot()
  assert.equal(snap.counts.held, 2)
  assert.equal(snap.sessions.find((r) => r.sessionId === 's-b').heldCount, 1)

  // 手动放行 A（到本高峰结束 = 12:00）：暂存消息先送达，再补继续指令
  snap = gate.releaseSession('s-a', 'window')
  const stateA = gate.state.sessions['s-a']
  assert.equal(stateA.exemptUntil, at('2026-12-30T12:00:00+08:00'))
  assert.equal(stateA.exemptAlways, false)
  assert.equal(stateA.waitingRelease, false)
  assert.equal(gate.shouldHold(A), false)
  assert.ok(A.agent.nextTurn.includes(msgA), '暂存消息被重新送达')
  assert.equal(A.agent.nextTurn.length, 2, '送达原消息 + 继续指令')
  assert.ok(textOf(A.agent.nextTurn[1]).includes('闲时时段已经开始'))
  const released = gate.state.plans.find((p) => p.itemId === planA.itemId)
  assert.equal(released.status, 'released')
  assert.equal(released.reason, 'manual')
  assert.equal(gate.shouldHold(B), true, 'B 仍被拦')

  // 收回放行：A 重新受管；运行中则立刻冻结
  gate.revokeSession('s-a')
  assert.equal(gate.state.sessions['s-a'].exemptUntil, null)
  assert.equal(gate.shouldHold(A), true)
  A.agent.status = 'running'
  gate.revokeSession('s-a')
  assert.equal(A.agent.cancels.length, 2)
  assert.equal(gate.state.sessions['s-a'].waitingRelease, true)

  // 放行单条
  snap = gate.releaseItem(planB.itemId)
  assert.ok(B.agent.nextTurn.includes(msgB))
  assert.equal(gate.state.plans.find((p) => p.itemId === planB.itemId).status, 'released')
  assert.equal(gate.snapshot().counts.held, 0)

  // 移除暂存
  const msgB2 = w.host.makeMessage('B 第二条')
  const planB2 = gate.holdMessage(B, msgB2, 'followup')
  gate.removeItem(planB2.itemId)
  assert.equal(gate.state.plans.find((p) => p.itemId === planB2.itemId).status, 'removed')
  assert.equal(B.agent.nextTurn.includes(msgB2), false, '移除后 inbox 里也不再有')

  // 全部放行
  A.agent.status = 'running'
  const msgA2 = w.host.makeMessage('A 第二条')
  const planA2 = gate.holdMessage(A, msgA2, 'steer')
  const msgB3 = w.host.makeMessage('B 第三条')
  gate.holdMessage(B, msgB3, 'followup')
  snap = gate.releaseAll()
  assert.equal(snap.counts.held, 0)
  assert.ok(A.agent.nextStep.includes(msgA2), '运行中的会话按 steer 送达')
  assert.ok(B.agent.nextTurn.includes(msgB3), '空闲会话按 followup 送达')
  assert.equal(gate.state.plans.find((p) => p.itemId === planA2.itemId).status, 'released')

  // 到点放行：清豁免、给等待放行的会话发继续指令
  w.clock.t = at('2026-12-30T12:00:00+08:00')
  const aTurnBefore = A.agent.nextTurn.length
  const bTurnBefore = B.agent.nextTurn.length
  snap = gate.evaluate()
  assert.equal(gate.phase, 'open')
  assert.equal(gate.state.sessions['s-a'].exemptUntil, null)
  assert.equal(gate.state.sessions['s-a'].waitingRelease, false)
  assert.equal(A.agent.nextTurn.length, aTurnBefore + 1, 'A 收到继续指令')
  assert.ok(textOf(A.agent.nextTurn[A.agent.nextTurn.length - 1]).includes('闲时时段已经开始'))
  assert.equal(B.agent.nextTurn.length, bTurnBefore, 'B 没在等待放行，不发继续指令')
  assert.equal(gate.shouldHold(B), false)
  assert.equal(snap.phase, 'open')
})

test('autoResume=false：到点只清状态，不发继续指令', () => {
  const w = makeWorld('2026-12-30T08:55:00+08:00')
  const A = w.add({ sessionId: 's-a', title: '会话A', status: 'running' })
  const { gate } = makeGate(w, { leadMinutes: 10, autoResume: false })
  gate.evaluate()
  assert.equal(gate.phase, 'warn')
  w.clock.t = at('2026-12-30T09:00:00+08:00')
  gate.evaluate()
  assert.deepEqual(A.agent.cancels, [CANCEL_REASON])
  w.clock.t = at('2026-12-30T12:00:00+08:00')
  const before = A.agent.nextTurn.length
  gate.evaluate()
  assert.equal(gate.phase, 'open')
  assert.equal(gate.state.sessions['s-a'].waitingRelease, false)
  assert.equal(A.agent.nextTurn.length, before)
})

test('放行到闲时：模拟阶段升级为永久放行；永久放行随父会话传给子代理', () => {
  const w = makeWorld('2026-12-30T09:30:00+08:00')
  const A = w.add({ sessionId: 's-a', title: '会话A', status: 'idle' })
  const C = w.add({ sessionId: 's-c', title: '子代理', status: 'idle', isSubagent: true, parentSessionId: 's-a' })
  const { gate } = makeGate(w)
  gate.evaluate()
  assert.equal(gate.shouldHold(A), true)
  assert.equal(gate.shouldHold(C), false, '子代理本来就不受管')
  gate.releaseSession('s-a', 'always')
  assert.equal(gate.shouldHold(A), false)
  assert.equal(gate.shouldHold(C), false)
  // 子代理自己的消息也不拦
  const msgC = w.host.makeMessage('给子代理')
  assert.equal(gate.shouldHold(C), false)
  gate.afterPass(C, w.clock.t)
  assert.equal(C.agent.nextTurn.length, 0)

  // 模拟阶段下 window 放行等价于永久放行
  gate.updateConfig({ simulate: 'gaofeng' })
  const B = w.add({ sessionId: 's-b', title: '会话B', status: 'idle' })
  gate.releaseSession('s-b', 'window')
  assert.equal(gate.state.sessions['s-b'].exemptAlways, true)
  assert.equal(gate.state.sessions['s-b'].exemptUntil, null)
  assert.equal(gate.shouldHold(B), false)
})

test('模型范围与总开关', () => {
  const w = makeWorld('2026-12-30T09:30:00+08:00')
  const A = w.add({ sessionId: 's-a', title: 'deepseek 会话', status: 'idle', modelText: 'deepseek deepseek-chat' })
  const D = w.add({ sessionId: 's-d', title: 'gpt 会话', status: 'idle', modelText: 'openai gpt-4o' })
  const { gate } = makeGate(w)
  gate.evaluate()
  assert.equal(gate.shouldHold(A), true)
  assert.equal(gate.shouldHold(D), false)

  gate.updateConfig({ modelPattern: 'gpt' })
  assert.equal(gate.shouldHold(A), false)
  assert.equal(gate.shouldHold(D), true)

  gate.updateConfig({ modelPattern: '*' })
  assert.equal(gate.shouldHold(A), true)
  assert.equal(gate.shouldHold(D), true)

  gate.updateConfig({ enabled: false })
  assert.equal(gate.phase, 'open')
  assert.equal(gate.shouldHold(A), false)
  assert.equal(gate.shouldHold(D), false)
})

test('wrapNow：立刻给运行中的被管会话发收尾，已发过的不重复', () => {
  const w = makeWorld('2026-12-30T09:30:00+08:00')
  const A = w.add({ sessionId: 's-a', title: '会话A', status: 'running' })
  const B = w.add({ sessionId: 's-b', title: '会话B', status: 'running' })
  const D = w.add({ sessionId: 's-d', title: '别的模型', status: 'running', modelText: 'gpt-4o' })
  const { gate } = makeGate(w)
  gate.evaluate()
  // 高峰开始已经冻结过 A/B（fake cancel 把状态改成了 idle）
  assert.equal(A.agent.cancels.length, 1)
  assert.equal(B.agent.cancels.length, 1)
  assert.equal(D.agent.cancels.length, 0)
  A.agent.status = 'running'
  B.agent.status = 'running'
  D.agent.status = 'running'
  const snap = gate.wrapNow()
  assert.equal(snap.counts.waiting, 2)
  assert.equal(A.agent.nextStep.length, 1)
  assert.equal(B.agent.nextStep.length, 1)
  assert.equal(D.agent.nextStep.length, 0)
  assert.ok(textOf(A.agent.nextStep[0]).includes('高峰守卫'))
  // 再点一次：不重复发
  gate.wrapNow()
  assert.equal(A.agent.nextStep.length, 1)
})

test('状态序列化可往返', () => {
  const w = makeWorld('2026-12-30T09:30:00+08:00')
  const A = w.add({ sessionId: 's-a', title: '会话A', status: 'idle' })
  const { gate } = makeGate(w)
  gate.evaluate()
  gate.holdMessage(A, w.host.makeMessage('一条消息'), 'followup')
  gate.releaseSession('s-a', 'always')
  const copy = sanitizeState(JSON.parse(JSON.stringify(gate.state)))
  assert.deepEqual(copy, gate.state)
  assert.deepEqual(sanitizeState(null), defaultState())
})

test('releaseSession：窗口放行到期后自动恢复受管', () => {
  const w = makeWorld('2026-12-30T09:30:00+08:00')
  const A = w.add({ sessionId: 's-a', title: '会话A', status: 'idle' })
  const { gate } = makeGate(w)
  gate.evaluate()
  gate.releaseSession('s-a', 'window')
  assert.equal(gate.shouldHold(A), false)
  // 中午 12:00 回到闲时：豁免被清掉
  w.clock.t = at('2026-12-30T12:00:00+08:00')
  gate.evaluate()
  assert.equal(gate.state.sessions['s-a'].exemptUntil, null)
  assert.equal(gate.shouldHold(A), false, '闲时不拦')
  // 下午 14:00 再进高峰：重新受管
  w.clock.t = at('2026-12-30T14:00:00+08:00')
  gate.evaluate()
  assert.equal(gate.phase, 'gaofeng')
  assert.equal(gate.shouldHold(A), true)
})

test('模型勾选：勾选的参与，未勾选的不参与', () => {
  const w = makeWorld('2026-12-30T09:30:00+08:00')
  const A = w.add({ sessionId: 's-a', title: 'flash', status: 'idle', modelText: 'workbuddy-global deepseek-v4.1-flash' })
  A.provider = 'workbuddy-global'; A.model = 'deepseek-v4.1-flash'
  const B = w.add({ sessionId: 's-b', title: 'pro', status: 'idle', modelText: 'workbuddy-global deepseek-v4-pro' })
  B.provider = 'workbuddy-global'; B.model = 'deepseek-v4-pro'
  const U = w.add({ sessionId: 's-u', title: '未知模型', status: 'idle', modelText: '' })
  const { gate } = makeGate(w, { leadMinutes: 10, models: ['workbuddy-global/deepseek-v4.1-flash'] })
  gate.evaluate()
  assert.equal(gate.shouldHold(A), true)
  assert.equal(gate.shouldHold(B), false)
  assert.equal(gate.shouldHold(U), false)

  gate.updateConfig({ models: ['workbuddy-global/deepseek-v4-pro'] })
  assert.equal(gate.shouldHold(A), false)
  assert.equal(gate.shouldHold(B), true)

  gate.updateConfig({ models: [] })
  assert.equal(gate.shouldHold(A), false)
  assert.equal(gate.shouldHold(B), false)

  gate.updateConfig({ models: ['workbuddy-global/deepseek-v4.1-flash', 'workbuddy-global/deepseek-v4-pro'] })
  assert.equal(gate.shouldHold(A), true)
  assert.equal(gate.shouldHold(B), true)
  assert.equal(gate.shouldHold(U), false)

  // 没有 provider/model 字段时退回 modelText 解析
  const C = w.add({ sessionId: 's-c', title: '仅 modelText', status: 'idle', modelText: 'workbuddy-global deepseek-v4-pro' })
  assert.equal(gate.shouldHold(C), true)

  // 旧配置 models=null → 仍按 modelPattern 规则
  gate.updateConfig({ models: null, modelPattern: 'deepseek' })
  assert.equal(gate.shouldHold(A), true)
  assert.equal(gate.shouldHold(B), true)
})

test('子代理在高峰期间自由启动：不冻结、不暂存、不发收尾', () => {
  const w = makeWorld('2026-12-30T09:30:00+08:00')
  const A = w.add({ sessionId: 's-a', title: '主会话', status: 'running' })
  const { gate } = makeGate(w)
  gate.evaluate()
  assert.equal(gate.phase, 'gaofeng')
  assert.deepEqual(A.agent.cancels, [CANCEL_REASON])
  // 高峰中途新起的子代理：正在运行、父会话被冻结
  const C = w.add({ sessionId: 's-c', title: '子代理', status: 'running', isSubagent: true, parentSessionId: 's-a' })
  gate.evaluate()
  assert.deepEqual(C.agent.cancels, [], '子代理不被冻结')
  assert.equal(gate.shouldHold(C), false, '子代理消息不暂存')
  assert.equal(C.agent.nextStep.length, 0, '子代理不收尾指令')
  assert.equal(gate.snapshot().sessions.some((r) => r.sessionId === 's-c'), false, '子代理不进会话列表')
  const msg = w.host.makeMessage('子代理首条指令')
  assert.equal(gate.shouldHold(C), false)
  // 走 afterPass 也不发收尾
  gate.afterPass(C, w.clock.t)
  assert.equal(C.agent.nextStep.length, 0)
  assert.equal(gate.state.plans.length, 0)
  // 父会话被放行/收回都不影响子代理
  gate.releaseSession('s-a', 'window')
  gate.revokeSession('s-a')
  assert.deepEqual(C.agent.cancels, [], '收回放行也不冻结子代理')
  void msg
})

test('goal 自动续跑：临近/高峰暂停，闲时/放行/停用恢复，不碰已暂停的 goal 与子代理', () => {
  const w = makeWorld('2026-12-30T08:55:00+08:00')
  const A = w.add({ sessionId: 's-a', title: '主会话', status: 'idle' })
  const B = w.add({ sessionId: 's-b', title: '不在模型范围', status: 'idle', modelText: 'other-model' })
  const SUB = w.add({ sessionId: 's-sub', title: '子代理', status: 'idle', isSubagent: true, parentSessionId: 's-a' })
  const goals = { a: { id: 'g-a', revision: 1, phase: 'active', activation: 'armed' }, b: { id: 'g-b', revision: 1, phase: 'active', activation: 'armed' }, sub: { id: 'g-sub', revision: 1, phase: 'active', activation: 'armed' } }
  const of = (agent) => goals[agent.id === 's-a' ? 'a' : agent.id === 's-b' ? 'b' : 'sub']
  w.host.disarmGoal = (agent) => {
    const g = of(agent)
    if (!g || g.phase !== 'active' || g.activation !== 'armed') return null
    g.activation = 'disarmed'
    return { id: g.id, revision: g.revision }
  }
  w.host.resumeGoal = (agent) => {
    const g = of(agent)
    if (!g || g.phase !== 'active' || g.activation !== 'disarmed') return null
    g.activation = 'armed'
    g.revision += 1
    return { id: g.id, revision: g.revision }
  }
  const { gate, logs } = makeGate(w, { leadMinutes: 10 })
  // 08:55 临近高峰：被管会话暂停 goal 续跑
  gate.evaluate()
  assert.equal(gate.phase, 'warn')
  assert.equal(goals.a.activation, 'disarmed')
  assert.equal(goals.b.activation, 'armed', '不在模型范围的不动')
  assert.equal(goals.sub.activation, 'armed', '子代理不动')
  assert.equal(logs.filter((e) => e.type === 'goal-disarm').length, 1)
  // 再 tick 不重复记日志
  gate.evaluate()
  assert.equal(logs.filter((e) => e.type === 'goal-disarm').length, 1)
  // 09:00 高峰：仍暂停
  w.clock.t = at('2026-12-30T09:05:00+08:00')
  gate.evaluate()
  assert.equal(gate.phase, 'gaofeng')
  assert.equal(goals.a.activation, 'disarmed')
  // 手动放行该会话 → 恢复续跑
  gate.releaseSession('s-a', 'window')
  assert.equal(goals.a.activation, 'armed')
  assert.equal(goals.a.revision, 2)
  assert.equal(logs.filter((e) => e.type === 'goal-resume').length, 1)
  // 收回放行 → 再暂停
  gate.revokeSession('s-a')
  assert.equal(goals.a.activation, 'disarmed')
  // 12:00 闲时 → 自动恢复
  w.clock.t = at('2026-12-30T12:00:00+08:00')
  gate.evaluate()
  assert.equal(gate.phase, 'open')
  assert.equal(goals.a.activation, 'armed')
  // 14:00 前提前量再次暂停；停用插件 → 恢复
  w.clock.t = at('2026-12-30T13:55:00+08:00')
  gate.evaluate()
  assert.equal(goals.a.activation, 'disarmed')
  gate.updateConfig({ enabled: false })
  assert.equal(goals.a.activation, 'armed')
  // 卸载恢复：暂停后调用 releaseGoals 会把 goal 还回去
  gate.updateConfig({ enabled: true })
  assert.equal(goals.a.activation, 'disarmed')
  gate.releaseGoals()
  assert.equal(goals.a.activation, 'armed')
  void A; void B; void SUB
})

test('goal 自动续跑：goal 已 paused/blocked 时不擅自 resume', () => {
  const w = makeWorld('2026-12-30T08:55:00+08:00')
  w.add({ sessionId: 's-a', title: '主会话', status: 'idle' })
  const g = { id: 'g-a', revision: 3, phase: 'blocked', activation: 'disarmed' }
  let resumed = 0
  w.host.disarmGoal = () => null
  w.host.resumeGoal = () => { resumed++; return { id: g.id, revision: g.revision } }
  const { gate } = makeGate(w, { leadMinutes: 10 })
  gate.evaluate()
  w.clock.t = at('2026-12-30T12:00:00+08:00')
  gate.evaluate()
  assert.equal(resumed, 0)
})
