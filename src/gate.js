/**
 * DSH-高峰守卫 · 门禁状态机（不碰 DSH 运行时，全部通过 host 适配器操作）
 *
 * 阶段：
 *   open    闲时：放行；若有上一轮遗留的暂存消息则放行并给等待放行的会话发继续指令
 *   warn    临近高峰：给运行中的会话发收尾指令（steer），之后启动的会话在首条消息后补发
 *   gaofeng 高峰：新消息一律暂存（inbox 不唤醒）；运行中的会话 cancel(keepInbox)
 *
 * 手动操作：放行整个会话（到本高峰结束 / 一直放行）、收回放行、放行单条、全部放行、删除暂存、立即收尾。
 */
import {
  DEFAULT_CONFIG,
  DEFAULT_RESUME_MESSAGE,
  DEFAULT_WRAP_MESSAGE,
  PHASE_LABEL,
  formatHHMM,
  beijingParts,
  nextPeakStartAt,
  nextTransition,
  peakEndAt,
  phaseAt,
  sanitizeConfig,
  stateAt,
} from './schedule.js'

export const PLUGIN_ID = 'gaofeng-guard'
export const CANCEL_REASON = 'gaofeng-guard: gaofeng'
const MAX_PLANS = 300
const PREVIEW_CHARS = 240

export function defaultState() {
  return { version: 1, cycle: { phase: null, since: 0 }, plans: [], sessions: {}, today: { day: '', counts: {} } }
}

const COUNT_KEYS = ['freeze', 'wrap', 'hold', 'release', 'releaseSession', 'resume', 'revoke', 'remove', 'review']

export function sanitizeState(input) {
  const s = defaultState()
  if (!input || typeof input !== 'object') return s
  if (input.cycle && typeof input.cycle === 'object') {
    s.cycle = {
      phase: typeof input.cycle.phase === 'string' ? input.cycle.phase : null,
      since: Number(input.cycle.since) || 0,
    }
  }
  if (input.today && typeof input.today === 'object') {
    const counts = {}
    for (const k of COUNT_KEYS) {
      const n = Number(input.today.counts?.[k])
      if (Number.isFinite(n) && n > 0) counts[k] = Math.round(n)
    }
    s.today = { day: typeof input.today.day === 'string' ? input.today.day : '', counts }
  }
  if (Array.isArray(input.plans)) {
    s.plans = input.plans
      .filter((p) => p && typeof p.itemId === 'string' && typeof p.sessionId === 'string')
      .map((p) => ({
        itemId: p.itemId,
        sessionId: p.sessionId,
        sessionTitle: typeof p.sessionTitle === 'string' ? p.sessionTitle : '',
        kind: p.kind === 'steer' ? 'steer' : 'followup',
        text: typeof p.text === 'string' ? p.text : '',
        heldAt: Number(p.heldAt) || 0,
        status: ['held', 'released', 'removed', 'failed'].includes(p.status) ? p.status : 'held',
        releasedAt: Number(p.releasedAt) || null,
        removedAt: Number(p.removedAt) || null,
        lastTryAt: Number(p.lastTryAt) || null,
        reason: typeof p.reason === 'string' ? p.reason : '',
        note: typeof p.note === 'string' ? p.note : '',
      }))
      .slice(-MAX_PLANS)
  }
  if (input.sessions && typeof input.sessions === 'object') {
    for (const [sid, v] of Object.entries(input.sessions)) {
      if (!v || typeof v !== 'object') continue
      s.sessions[sid] = {
        title: typeof v.title === 'string' ? v.title : '',
        parentSessionId: typeof v.parentSessionId === 'string' ? v.parentSessionId : null,
        wrapSentAt: Number(v.wrapSentAt) || null,
        waitingRelease: v.waitingRelease === true,
        frozenAt: Number(v.frozenAt) || null,
        exemptUntil: Number(v.exemptUntil) || null,
        exemptAlways: v.exemptAlways === true,
        exemptSetAt: Number(v.exemptSetAt) || null,
        exemptMode: ['window', 'today', 'always'].includes(v.exemptMode) ? v.exemptMode : null,
        leadMinutes: Number.isFinite(Number(v.leadMinutes)) && v.leadMinutes !== null && v.leadMinutes !== '' ? Math.max(0, Math.min(180, Math.round(Number(v.leadMinutes)))) : null,
        lastSeenAt: Number(v.lastSeenAt) || null,
        workspace: typeof v.workspace === 'string' ? v.workspace : '',
        activityAt: Number(v.activityAt) || 0,
      }
    }
  }
  return s
}

function previewMessage(msg) {
  const blocks = Array.isArray(msg?.content) ? msg.content : []
  const parts = []
  for (const b of blocks) {
    if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
    else if (b && typeof b.type === 'string') parts.push(`[${b.type}]`)
  }
  const text = parts.join('\n').trim()
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text
}

function renderTemplate(tpl, vars) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (all, key) => (key in vars ? String(vars[key]) : all))
}

/** 会话当前模型的精确键："provider/model"（拿不到 provider/model 时退回 modelText 解析）。 */
function modelKeyOf(info) {
  const provider = String(info?.provider || '').trim()
  const model = String(info?.model || '').trim()
  if (provider && model) return `${provider}/${model}`
  const text = String(info?.modelText || '').trim()
  if (text === '') return ''
  const i = text.indexOf(' ')
  if (i > 0) return `${text.slice(0, i)}/${text.slice(i + 1).trim()}`
  return text
}

export class Gate {
  /**
   * @param {object} deps
   * @param {object} deps.host 运行时适配器（见 src/index.js）
   * @param {object} [deps.config]
   * @param {object} [deps.state]
   * @param {(entry: object) => void} [deps.log]
   */
  constructor({ host, config, state, log } = {}) {
    this.host = host
    this._config = sanitizeConfig(config || DEFAULT_CONFIG)
    this._state = sanitizeState(state)
    this._log = typeof log === 'function' ? log : () => {}
    this._save = () => {}
    this._phase = null
    /** 被本插件暂停了 goal 自动续跑的会话（只在内存里：goal 的 activation 本身就是进程本地的） */
    this._goalPaused = new Set()
  }

  setSave(fn) {
    this._save = typeof fn === 'function' ? fn : () => {}
  }

  save() {
    try {
      this._save()
    } catch (error) {
      this._log({ type: 'error', where: 'save', message: String(error?.message || error) })
    }
  }

  get config() {
    return this._config
  }

  get state() {
    return this._state
  }

  get phase() {
    return this._phase
  }

  now() {
    return this.host.now()
  }

  // ---- 基础判断 -----------------------------------------------------------

  sessionState(sessionId, now) {
    let s = this._state.sessions[sessionId]
    if (!s) {
      s = {
        title: '',
        parentSessionId: null,
        wrapSentAt: null,
        waitingRelease: false,
        frozenAt: null,
        exemptUntil: null,
        exemptAlways: false,
        exemptSetAt: null,
        exemptMode: null,
        leadMinutes: null,
        lastSeenAt: now || null,
        workspace: '',
        activityAt: 0,
      }
      this._state.sessions[sessionId] = s
    }
    return s
  }

  /** 今日统计计数（按北京时间自然日重置）。 */
  bump(kind, now) {
    const day = beijingParts(now).date
    if (!this._state.today || this._state.today.day !== day) this._state.today = { day, counts: {} }
    this._state.today.counts[kind] = (Number(this._state.today.counts[kind]) || 0) + 1
  }

  leadFor(info) {
    const s = info ? this._state.sessions[info.sessionId] : null
    return s && s.leadMinutes != null ? s.leadMinutes : this._config.leadMinutes
  }

  /**
   * 这个会话是否到了该发收尾指令的时候。
   * 会话可单独设提前量（覆盖全局）；演练固定阶段时按阶段判定。
   */
  warnDue(info, now) {
    if (this._config.simulate) return this.effectivePhase(now) === 'warn'
    const lead = this.leadFor(info)
    if (lead <= 0) return false
    const start = nextPeakStartAt(now, this._config)
    if (start === null) return false
    return now >= start - lead * 60000 && now < start
  }

  exemptNow(s, now) {
    if (!s) return false
    return s.exemptAlways === true || (Number(s.exemptUntil) > now)
  }

  effectivePhase(now) {
    if (!this._config.enabled) return 'open'
    return phaseAt(now, this._config)
  }

  modelMatches(info) {
    const models = this._config.models
    if (Array.isArray(models)) {
      if (models.length === 0) return false
      const key = modelKeyOf(info)
      if (key === '') return false
      return models.some((m) => m === '*' || m === key || (m.endsWith('/*') && key.startsWith(m.slice(0, -1))))
    }
    const pattern = String(this._config.modelPattern || '').trim().toLowerCase()
    if (pattern === '' || pattern === '*') return true
    const text = String(info?.modelText || '').toLowerCase()
    if (text === '') return true
    return pattern.split(',').map((t) => t.trim()).filter(Boolean).some((t) => t === '*' || text.includes(t))
  }

  /** 会话自身或任一父会话被放行 → 视为已放行（子代理随父会话）。 */
  isExempt(info, now) {
    const seen = new Set()
    let sid = info?.sessionId || null
    let parent = info?.parentSessionId || null
    let depth = 0
    while (sid && depth++ < 8 && !seen.has(sid)) {
      seen.add(sid)
      const s = this._state.sessions[sid]
      if (s && this.exemptNow(s, now)) return true
      const next = s?.parentSessionId || (depth === 1 ? parent : null)
      if (!next) break
      sid = next
      parent = null
    }
    return false
  }

  isGated(info, now) {
    if (!this._config.enabled) return false
    // 子代理在高峰期间自由启动、自由运行：不冻结、不暂存、不发收尾
    if (info?.isSubagent) return false
    if (!this.modelMatches(info)) return false
    if (this.isExempt(info, now)) return false
    return true
  }

  // ---- 消息拦截（由 index.js 的实例包装调用） -----------------------------

  /** 高峰期间是否应暂存这条消息。 */
  shouldHold(info, now = this.now()) {
    return this.effectivePhase(now) === 'gaofeng' && this.isGated(info, now)
  }

  holdMessage(info, msg, kind = 'followup', now = this.now()) {
    const s = this.sessionState(info.sessionId, now)
    if (info.title) s.title = info.title
    if (info.parentSessionId) s.parentSessionId = info.parentSessionId
    s.lastSeenAt = now
    const itemId = String(msg?.id ?? '')
    if (!itemId) throw new Error('消息缺少 id，无法暂存')
    let placed = false
    try {
      this.host.enqueue(info.agent, msg)
      placed = true
    } catch (error) {
      this._log({ type: 'error', where: 'hold', sessionId: info.sessionId, message: String(error?.message || error) })
    }
    const plan = {
      itemId,
      sessionId: info.sessionId,
      sessionTitle: s.title,
      kind: kind === 'steer' ? 'steer' : 'followup',
      text: previewMessage(msg),
      heldAt: now,
      status: placed ? 'held' : 'failed',
      releasedAt: null,
      removedAt: null,
      lastTryAt: null,
      reason: '',
      note: placed ? '' : '入队失败',
    }
    this._state.plans.push(plan)
    this.trimPlans()
    this.save()
    this._log({ type: 'hold', itemId, sessionId: info.sessionId, title: s.title, kind: plan.kind, preview: plan.text })
    this.bump('hold', now)
    return plan
  }

  /** 消息已放行进入运行时之后：临近高峰则补发收尾指令。 */
  afterPass(info, now = this.now()) {
    if (!this._config.enabled) return
    if (info.isSubagent) return
    if (!this.isGated(info, now)) return
    if (!this.warnDue(info, now)) return
    const s = this.sessionState(info.sessionId, now)
    if (s.wrapSentAt) return
    this.sendWrap(info, s, now)
  }

  // ---- 收尾 / 冻结 / 放行 -------------------------------------------------

  nextPeakInfo(now, leadOverride) {
    const start = nextPeakStartAt(now, this._config)
    if (start !== null) {
      return { at: start, minutes: Math.max(1, Math.round((start - now) / 60000)) }
    }
    const lead = Number(leadOverride != null ? leadOverride : this._config.leadMinutes) || 0
    return { at: now + lead * 60000, minutes: lead }
  }

  sendWrap(info, s, now) {
    s.wrapSentAt = now
    s.waitingRelease = true
    if (info.title) s.title = info.title
    const peak = this.nextPeakInfo(now, this.leadFor(info))
    const time = formatHHMM(beijingParts(peak.at).minuteOfDay)
    const text = renderTemplate(this._config.wrapMessage || DEFAULT_WRAP_MESSAGE, { minutes: peak.minutes, time })
    try {
      this.host.deliver(info.agent, this.host.makeMessage(text), 'steer')
    } catch (error) {
      this._log({ type: 'error', where: 'wrap', sessionId: info.sessionId, message: String(error?.message || error) })
    }
    this.bump('wrap', now)
    this.save()
    this._log({ type: 'wrap', sessionId: info.sessionId, title: s.title, minutes: peak.minutes, time })
  }

  wrapRunning(now) {
    for (const info of this.host.listAgents()) {
      if (info.isSubagent || info.status !== 'running') continue
      if (!this.isGated(info, now)) continue
      if (!this.warnDue(info, now)) continue
      const s = this.sessionState(info.sessionId, now)
      if (s.wrapSentAt) continue
      this.sendWrap(info, s, now)
    }
  }

  freezeRunning(now) {
    const infos = this.host.listAgents()
    for (const info of infos) {
      if (!this.isGated(info, now)) continue
      const s = this.sessionState(info.sessionId, now)
      if (info.title) s.title = info.title
      if (info.parentSessionId) s.parentSessionId = info.parentSessionId
      s.lastSeenAt = now
      if (info.status === 'running') {
        if (!info.isSubagent) {
          s.waitingRelease = true
          s.frozenAt = now
        }
        try {
          this.host.cancel(info.agent, CANCEL_REASON)
        } catch (error) {
          this._log({ type: 'error', where: 'cancel', sessionId: info.sessionId, message: String(error?.message || error) })
        }
        this._log({ type: 'freeze', sessionId: info.sessionId, title: s.title, subagent: info.isSubagent })
        if (!info.isSubagent) this.bump('freeze', now)
      }
    }
    // 收尾过但已经空闲的会话：标记等待放行，闲时发继续指令
    for (const [sid, s] of Object.entries(this._state.sessions)) {
      if (!s.wrapSentAt || s.waitingRelease === true) continue
      const info = infos.find((i) => i.sessionId === sid)
      if (info?.isSubagent) continue
      if (this.isExempt(info || { sessionId: sid, parentSessionId: s.parentSessionId }, now)) continue
      s.waitingRelease = true
    }
    this.save()
  }

  resumeAll(now) {
    this.flushAll(now, 'auto')
    for (const [sid, s] of Object.entries(this._state.sessions)) {
      s.exemptUntil = null
      if (!s.waitingRelease) continue
      s.waitingRelease = false
      s.wrapSentAt = null
      s.frozenAt = null
      if (!this._config.autoResume) continue
      const info = this.host.find(sid)
      if (!info || info.isSubagent) continue
      try {
        this.host.deliver(info.agent, this.host.makeMessage(this._config.resumeMessage || DEFAULT_RESUME_MESSAGE), 'followup')
        this._log({ type: 'resume', sessionId: sid, title: s.title, auto: true })
        this.bump('resume', now)
      } catch (error) {
        this._log({ type: 'error', where: 'resume', sessionId: sid, message: String(error?.message || error) })
      }
    }
    this.save()
  }

  align(now, phase) {
    if (phase === 'gaofeng') this.freezeRunning(now)
    else if (phase === 'warn') this.wrapRunning(now)
    else if (phase === 'open') this.resumeAll(now)
  }

  transition(prev, next, now) {
    if (next === 'warn') this.wrapRunning(now)
    else if (next === 'gaofeng') this.freezeRunning(now)
    else if (next === 'open') this.resumeAll(now)
    this._log({ type: 'transition', from: prev, to: next })
  }

  /** 每个 tick / 配置变更 / 手动操作前调用：按当前时间推进状态机。 */
  evaluate(now = this.now()) {
    const prev = this._state.cycle?.phase ?? null
    const next = this.effectivePhase(now)
    this._phase = next
    // 顺带刷新会话标题
    for (const info of this.host.listAgents()) {
      if (info.isSubagent) continue
      const s = this.sessionState(info.sessionId, now)
      if (info.title) s.title = info.title
      if (info.parentSessionId) s.parentSessionId = info.parentSessionId
      if (info.cwd) s.workspace = info.cwd
      if (Number(info.activityAt) > 0) s.activityAt = Number(info.activityAt)
      s.lastSeenAt = now
    }
    if (prev !== next) {
      this._state.cycle = { phase: next, since: now }
      if (prev === null) this.align(now, next)
      else this.transition(prev, next, now)
      this.save()
    }
    // 每个 tick 都检查一次：会话单独设了更长/更短的提前量时，到点即发收尾
    this.wrapRunning(now)
    // 临近/高峰且被管时，暂停 DSH 的 goal 自动续跑（不然模型每轮只回一句「等待」，goal_round 会反复拉起）
    this.syncGoals(now)
    return this.snapshot(now)
  }

  /**
   * goal 自动续跑开关：守卫生效（warn/gaofeng）且会话被管 → goals.disarm(agent)；
   * 闲时 / 已放行 / 停用 / 不在模型范围 → goals.resume(agent, ref) 重新启用。
   * 只处理「active」的 goal：paused / blocked / complete 不动，免得替用户做决定。
   */
  syncGoals(now = this.now()) {
    if (typeof this.host.disarmGoal !== 'function' && typeof this.host.resumeGoal !== 'function') return
    const phase = this._phase
    const guardPhase = phase === 'warn' || phase === 'gaofeng'
    for (const info of this.host.listAgents()) {
      if (info.isSubagent) continue
      const sid = info.sessionId
      const guarded = guardPhase && this.isGated(info, now)
      if (guarded) {
        let done = null
        try {
          done = typeof this.host.disarmGoal === 'function' ? this.host.disarmGoal(info.agent) : null
        } catch (error) {
          this._log({ type: 'error', where: 'goal-disarm', sessionId: sid, message: String(error?.message || error) })
        }
        if (done) {
          const first = !this._goalPaused.has(sid)
          this._goalPaused.add(sid)
          if (first) this._log({ type: 'goal-disarm', sessionId: sid, title: info.title || '', goalId: done.id || '' })
        }
      } else if (this._goalPaused.has(sid)) {
        this._goalPaused.delete(sid)
        let done = null
        try {
          done = typeof this.host.resumeGoal === 'function' ? this.host.resumeGoal(info.agent) : null
        } catch (error) {
          this._log({ type: 'error', where: 'goal-resume', sessionId: sid, message: String(error?.message || error) })
        }
        if (done) this._log({ type: 'goal-resume', sessionId: sid, title: info.title || '', goalId: done.id || '' })
      }
    }
  }

  /** 插件卸载时把本插件暂停过的 goal 续跑恢复，别把用户的目标留在停用态。 */
  releaseGoals() {
    if (typeof this.host.resumeGoal !== 'function') {
      this._goalPaused.clear()
      return
    }
    for (const sid of Array.from(this._goalPaused)) {
      this._goalPaused.delete(sid)
      const info = this.host.find(sid)
      if (!info) continue
      try {
        this.host.resumeGoal(info.agent)
      } catch {
        /* 忽略 */
      }
    }
  }

  // ---- 暂存消息放行 -------------------------------------------------------

  trimPlans() {
    if (this._state.plans.length <= MAX_PLANS) return
    const held = this._state.plans.filter((p) => p.status === 'held')
    const done = this._state.plans.filter((p) => p.status !== 'held').slice(-(MAX_PLANS - held.length))
    this._state.plans = [...done, ...held].sort((a, b) => a.heldAt - b.heldAt)
  }

  flushPlan(plan, now, reason) {
    if (plan.status !== 'held') return false
    const info = this.host.find(plan.sessionId)
    if (!info) {
      plan.note = '会话未打开，等会话恢复后再放行'
      plan.lastTryAt = now
      this._log({ type: 'release-skip', itemId: plan.itemId, sessionId: plan.sessionId, reason: 'session-not-live' })
      return false
    }
    const msg = this.host.inboxMessage(info.agent, plan.itemId)
    if (!msg) {
      plan.status = 'released'
      plan.releasedAt = now
      plan.reason = 'inbox-missing'
      plan.note = '消息已不在暂存队列（可能已被处理或清除）'
      this._log({ type: 'release', itemId: plan.itemId, sessionId: plan.sessionId, reason, note: 'inbox-missing' })
      this.bump('release', now)
      return true
    }
    let removed = false
    try {
      removed = this.host.inboxRemove(info.agent, plan.itemId)
    } catch (error) {
      this._log({ type: 'error', where: 'inbox-remove', sessionId: plan.sessionId, message: String(error?.message || error) })
    }
    if (!removed) {
      plan.status = 'released'
      plan.releasedAt = now
      plan.reason = 'claimed'
      plan.note = '消息已被运行时取走'
      this._log({ type: 'release', itemId: plan.itemId, sessionId: plan.sessionId, reason, note: 'claimed' })
      this.bump('release', now)
      return true
    }
    const kind = plan.kind === 'steer' && info.status === 'running' ? 'steer' : 'followup'
    try {
      this.host.deliver(info.agent, msg, kind)
    } catch (error) {
      // 投递失败：放回暂存队列，保持 held
      try {
        this.host.enqueue(info.agent, msg)
      } catch {
        /* 回不去就只能标记失败 */
      }
      plan.note = `投递失败：${String(error?.message || error)}`
      plan.lastTryAt = now
      this._log({ type: 'error', where: 'deliver', itemId: plan.itemId, sessionId: plan.sessionId, message: plan.note })
      return false
    }
    plan.status = 'released'
    plan.releasedAt = now
    plan.reason = reason
    plan.note = ''
    this._log({ type: 'release', itemId: plan.itemId, sessionId: plan.sessionId, reason, kind })
    this.bump('release', now)
    return true
  }

  /** 取消息里的纯文本（多条合并时用；没有文本退回暂存预览）。 */
  messageText(msg, fallback) {
    const blocks = Array.isArray(msg?.content) ? msg.content : []
    const parts = []
    for (const b of blocks) {
      if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
    }
    const text = parts.join('\n').trim()
    return text !== '' ? text : String(fallback || '')
  }

  /**
   * 同一会话的多条暂存合并成 1 条再送达（按 heldAt 先后拼接），避免高峰结束一次炸出 N 条。
   * 返回成功放行的条数。
   */
  mergeRelease(sessionId, plans, now, reason) {
    const info = this.host.find(sessionId)
    if (!info) {
      for (const p of plans) {
        p.note = '会话未打开，等会话恢复后再放行'
        p.lastTryAt = now
        this._log({ type: 'release-skip', itemId: p.itemId, sessionId, reason: 'session-not-live' })
      }
      return 0
    }
    const ordered = plans.slice().sort((a, b) => a.heldAt - b.heldAt)
    const taken = []
    const texts = []
    let released = 0
    for (const p of ordered) {
      if (p.status !== 'held') continue
      const msg = this.host.inboxMessage(info.agent, p.itemId)
      if (!msg) {
        p.status = 'released'
        p.releasedAt = now
        p.reason = 'inbox-missing'
        p.note = '消息已不在暂存队列（可能已被处理或清除）'
        this._log({ type: 'release', itemId: p.itemId, sessionId, reason, note: 'inbox-missing' })
        this.bump('release', now)
        released++
        continue
      }
      let removed = false
      try {
        removed = this.host.inboxRemove(info.agent, p.itemId)
      } catch (error) {
        this._log({ type: 'error', where: 'inbox-remove', sessionId, message: String(error?.message || error) })
      }
      if (!removed) {
        p.status = 'released'
        p.releasedAt = now
        p.reason = 'claimed'
        p.note = '消息已被运行时取走'
        this._log({ type: 'release', itemId: p.itemId, sessionId, reason, note: 'claimed' })
        this.bump('release', now)
        released++
        continue
      }
      taken.push({ plan: p, msg })
      texts.push(this.messageText(msg, p.text))
    }
    if (taken.length === 0) return released
    const kind = info.status === 'running' ? 'steer' : 'followup'
    try {
      this.host.deliver(info.agent, this.host.makeMessage(texts.join('\n\n')), kind)
    } catch (error) {
      // 投递失败：全部放回暂存队列，保持 held
      for (const t of taken) {
        try {
          this.host.enqueue(info.agent, t.msg)
        } catch {
          /* 回不去就只能保持 held 等下次 */
        }
        t.plan.note = `合并投递失败：${String(error?.message || error)}`
        t.plan.lastTryAt = now
      }
      this._log({ type: 'error', where: 'deliver-merged', sessionId, message: String(error?.message || error) })
      return released
    }
    for (const t of taken) {
      t.plan.status = 'released'
      t.plan.releasedAt = now
      t.plan.reason = reason
      t.plan.note = `与同会话其余 ${taken.length - 1} 条合并为 1 条送达`
      this._log({ type: 'release', itemId: t.plan.itemId, sessionId, reason, kind, merged: taken.length })
      this.bump('release', now)
      released++
    }
    this._log({ type: 'release-merged', sessionId, title: info.title || '', count: taken.length })
    return released
  }

  flushSession(sessionId, now, reason) {
    const held = this._state.plans.filter((p) => p.sessionId === sessionId && p.status === 'held')
    if (held.length >= 2) return this.mergeRelease(sessionId, held, now, reason)
    let n = 0
    for (const plan of held) {
      if (this.flushPlan(plan, now, reason)) n++
    }
    return n
  }

  flushAll(now, reason) {
    const bySession = new Map()
    for (const plan of this._state.plans) {
      if (plan.status !== 'held') continue
      if (!bySession.has(plan.sessionId)) bySession.set(plan.sessionId, [])
      bySession.get(plan.sessionId).push(plan)
    }
    let n = 0
    for (const [sid, plans] of bySession) {
      if (plans.length >= 2) n += this.mergeRelease(sid, plans, now, reason)
      else for (const plan of plans) if (this.flushPlan(plan, now, reason)) n++
    }
    return n
  }

  // ---- 手动操作 -----------------------------------------------------------

  updateConfig(patch, now = this.now()) {
    this._config = sanitizeConfig(patch, this._config)
    this.save()
    this._log({ type: 'config', config: this._config })
    return this.evaluate(now)
  }

  releaseSession(sessionId, mode = 'window', now = this.now()) {
    this.evaluate(now)
    const s = this.sessionState(sessionId, now)
    const m = mode === 'always' || mode === 'today' ? mode : 'window'
    s.exemptSetAt = now
    s.exemptMode = m
    if (m === 'always') {
      s.exemptAlways = true
      s.exemptUntil = null
    } else if (m === 'today') {
      // 放行到下次高峰开始前（今天的整个闲时都算）
      s.exemptAlways = false
      const nextStart = nextPeakStartAt(now, this._config)
      if (nextStart !== null) {
        s.exemptUntil = nextStart
      } else if (this._config.simulate === 'gaofeng' || this._config.simulate === 'warn') {
        s.exemptAlways = true
        s.exemptUntil = null
      } else {
        s.exemptUntil = null
      }
    } else {
      s.exemptAlways = false
      const end = peakEndAt(now, this._config)
      if (end !== null) {
        s.exemptUntil = end
      } else if (this._config.simulate === 'gaofeng' || this._config.simulate === 'warn') {
        s.exemptAlways = true
        s.exemptUntil = null
      } else {
        s.exemptUntil = null
      }
    }
    const info = this.host.find(sessionId)
    if (info?.title) s.title = info.title
    this.save()
    const flushed = this.flushSession(sessionId, now, 'manual')
    let resumed = false
    if (s.waitingRelease) {
      s.waitingRelease = false
      s.wrapSentAt = null
      s.frozenAt = null
      const inf = this.host.find(sessionId)
      if (inf && !inf.isSubagent) {
        try {
          this.host.deliver(inf.agent, this.host.makeMessage(this._config.resumeMessage || DEFAULT_RESUME_MESSAGE), 'followup')
          resumed = true
        } catch (error) {
          this._log({ type: 'error', where: 'release-resume', sessionId, message: String(error?.message || error) })
        }
      }
    }
    this.bump('releaseSession', now)
    this.save()
    this._log({ type: 'release-session', sessionId, title: s.title, mode: m, exemptUntil: s.exemptUntil, exemptAlways: s.exemptAlways, flushed, resumed })
    this.syncGoals(now)
    return this.snapshot(now)
  }

  revokeSession(sessionId, now = this.now()) {
    this.evaluate(now)
    const s = this.sessionState(sessionId, now)
    s.exemptAlways = false
    s.exemptUntil = null
    s.exemptSetAt = null
    s.exemptMode = null
    const info = this.host.find(sessionId)
    let canceled = false
    if (this.effectivePhase(now) === 'gaofeng' && info && info.status === 'running' && !info.isSubagent && this.modelMatches(info)) {
      s.waitingRelease = true
      s.frozenAt = now
      try {
        this.host.cancel(info.agent, CANCEL_REASON)
        canceled = true
      } catch (error) {
        this._log({ type: 'error', where: 'revoke', sessionId, message: String(error?.message || error) })
      }
    }
    this.bump('revoke', now)
    this.save()
    this._log({ type: 'revoke', sessionId, title: s.title, canceled })
    this.syncGoals(now)
    return this.snapshot(now)
  }

  /**
   * 放行单条暂存消息。
   * opts.continue === true：只放行这一条并让该会话继续（本高峰内放行，不发继续指令）。
   */
  releaseItem(itemId, opts = {}, now = this.now()) {
    if (typeof opts === 'number') { now = opts; opts = {} }
    this.evaluate(now)
    const plan = this._state.plans.find((p) => p.itemId === itemId)
    if (!plan) throw Object.assign(new Error('找不到这条暂存消息'), { status: 404 })
    if (plan.status !== 'held') throw Object.assign(new Error(`这条消息当前状态是 ${plan.status}，不在待放行`), { status: 409 })
    if (opts && opts.continue === true) {
      const s = this.sessionState(plan.sessionId, now)
      s.exemptSetAt = now
      s.exemptMode = 'window'
      s.exemptAlways = false
      const end = peakEndAt(now, this._config)
      if (end !== null) s.exemptUntil = end
      else if (this._config.simulate === 'gaofeng' || this._config.simulate === 'warn') { s.exemptAlways = true; s.exemptUntil = null }
      else s.exemptUntil = null
      s.waitingRelease = false
      s.wrapSentAt = null
      s.frozenAt = null
      this.flushPlan(plan, now, 'manual-continue')
      this.bump('releaseSession', now)
      this._log({ type: 'release-continue', itemId, sessionId: plan.sessionId, exemptUntil: s.exemptUntil, exemptAlways: s.exemptAlways })
      this.save()
      this.syncGoals(now)
      return this.snapshot(now)
    }
    this.flushPlan(plan, now, 'manual')
    this.save()
    return this.snapshot(now)
  }

  /** 把一个会话的全部暂存合并放行并继续（本高峰内放行）。 */
  releaseMerged(sessionId, now = this.now()) {
    this.evaluate(now)
    const s = this.sessionState(sessionId, now)
    s.exemptSetAt = now
    s.exemptMode = 'window'
    s.exemptAlways = false
    const end = peakEndAt(now, this._config)
    if (end !== null) s.exemptUntil = end
    else if (this._config.simulate === 'gaofeng' || this._config.simulate === 'warn') { s.exemptAlways = true; s.exemptUntil = null }
    else s.exemptUntil = null
    s.waitingRelease = false
    s.wrapSentAt = null
    s.frozenAt = null
    const flushed = this.flushSession(sessionId, now, 'manual-merged')
    this.bump('releaseSession', now)
    this._log({ type: 'release-merged-session', sessionId, title: s.title, flushed, exemptUntil: s.exemptUntil, exemptAlways: s.exemptAlways })
    this.save()
    return this.snapshot(now)
  }

  /** 设置单个会话的提前收尾分钟数；传 null 恢复跟随全局。 */
  setSessionLead(sessionId, minutes, now = this.now()) {
    this.evaluate(now)
    const s = this.sessionState(sessionId, now)
    if (minutes === null || minutes === '' || minutes === undefined) {
      s.leadMinutes = null
    } else {
      const n = Number(minutes)
      if (!Number.isFinite(n)) throw Object.assign(new Error('提前分钟数必须是数字'), { status: 400 })
      s.leadMinutes = Math.max(0, Math.min(180, Math.round(n)))
    }
    this._log({ type: 'lead', sessionId, leadMinutes: s.leadMinutes })
    this.save()
    return this.snapshot(now)
  }

  /** 永久放行复核：把放行时间重置为现在（再放 N 天）。 */
  reviewSession(sessionId, now = this.now()) {
    this.evaluate(now)
    const s = this.sessionState(sessionId, now)
    if (!s.exemptAlways) throw Object.assign(new Error('这个会话没有永久放行'), { status: 409 })
    s.exemptSetAt = now
    this.bump('review', now)
    this._log({ type: 'review', sessionId, title: s.title })
    this.save()
    return this.snapshot(now)
  }

  exemptReviewDue(s, now) {
    if (!s || s.exemptAlways !== true) return false
    const days = Number(this._config.alwaysReviewDays)
    if (!Number.isFinite(days) || days <= 0) return false
    const base = Number(s.exemptSetAt)
    if (!Number.isFinite(base) || base <= 0) return true
    return now - base >= days * 24 * 60 * 60 * 1000
  }

  releaseAll(now = this.now()) {
    this.evaluate(now)
    const n = this.flushAll(now, 'manual-all')
    this.save()
    this._log({ type: 'release-all', released: n })
    return this.snapshot(now)
  }

  removeItem(itemId, now = this.now()) {
    const plan = this._state.plans.find((p) => p.itemId === itemId)
    if (!plan) throw Object.assign(new Error('找不到这条暂存消息'), { status: 404 })
    if (plan.status === 'held') {
      const info = this.host.find(plan.sessionId)
      if (info) {
        try {
          this.host.inboxRemove(info.agent, itemId)
        } catch (error) {
          this._log({ type: 'error', where: 'remove-item', itemId, message: String(error?.message || error) })
        }
      }
    }
    plan.status = 'removed'
    plan.removedAt = now
    plan.reason = 'manual-remove'
    this.bump('remove', now)
    this.save()
    this._log({ type: 'remove-item', itemId, sessionId: plan.sessionId })
    return this.snapshot(now)
  }

  wrapNow(now = this.now()) {
    let n = 0
    for (const info of this.host.listAgents()) {
      if (info.isSubagent || info.status !== 'running') continue
      if (!this.isGated(info, now)) continue
      const s = this.sessionState(info.sessionId, now)
      if (s.wrapSentAt) continue
      this.sendWrap(info, s, now)
      n++
    }
    this._log({ type: 'wrap-now', count: n })
    return this.snapshot(now)
  }

  // ---- 给 API / UI 的快照 -------------------------------------------------

  snapshot(now = this.now()) {
    const st = stateAt(now, this._config)
    const eff = this.effectivePhase(now)
    const next = nextTransition(now, this._config)
    const infos = this.host.listAgents()
    const live = new Map(infos.map((i) => [i.sessionId, i]))
    const heldBySession = new Map()
    for (const p of this._state.plans) {
      if (p.status !== 'held') continue
      heldBySession.set(p.sessionId, (heldBySession.get(p.sessionId) || 0) + 1)
    }
    const rows = []
    const seen = new Set()
    const pushRow = (sid) => {
      if (seen.has(sid)) return
      seen.add(sid)
      const s = this._state.sessions[sid] || {}
      const info = live.get(sid)
      rows.push({
        sessionId: sid,
        title: info?.title || s.title || '',
        live: Boolean(info),
        status: info?.status || 'offline',
        isSubagent: Boolean(info?.isSubagent),
        parentSessionId: info?.parentSessionId || s.parentSessionId || null,
        workspace: info?.cwd || s.workspace || '',
        activityAt: Number(info?.activityAt) || s.activityAt || 0,
        modelText: info?.modelText || '',
        heldCount: heldBySession.get(sid) || 0,
        waitingRelease: s.waitingRelease === true,
        wrapSentAt: s.wrapSentAt || null,
        frozenAt: s.frozenAt || null,
        exempt: this.exemptNow(s, now),
        exemptAlways: s.exemptAlways === true,
        exemptUntil: s.exemptUntil || null,
        exemptSetAt: s.exemptSetAt || null,
        exemptMode: s.exemptMode || null,
        exemptReviewDue: this.exemptReviewDue(s, now),
        leadMinutes: s.leadMinutes != null ? s.leadMinutes : null,
        gated: info ? this.isGated(info, now) : false,
      })
    }
    for (const info of infos) if (!info.isSubagent) pushRow(info.sessionId)
    for (const sid of heldBySession.keys()) pushRow(sid)
    for (const [sid, s] of Object.entries(this._state.sessions)) {
      if (s.waitingRelease || this.exemptNow(s, now)) pushRow(sid)
    }
    rows.sort((a, b) => (b.heldCount - a.heldCount) || (Number(b.live) - Number(a.live)) || String(a.title).localeCompare(String(b.title)))
    const plans = this._state.plans.slice().sort((a, b) => b.heldAt - a.heldAt).map((p) => ({ ...p }))
    return {
      ok: true,
      plugin: PLUGIN_ID,
      now,
      enabled: this._config.enabled,
      phase: eff,
      schedulePhase: st.phase,
      simulated: st.simulated,
      label: PHASE_LABEL[eff] || eff,
      nextChangeAt: next ? next.at : null,
      nextPhase: next ? next.to : null,
      minutesToNext: next ? Math.max(0, Math.round((next.at - now) / 60000)) : null,
      peakEndAt: eff === 'gaofeng' ? peakEndAt(now, this._config) : null,
      config: this._config,
      plans,
      sessions: rows,
      holidayWarning: st.holidayWarning || null,
      holidayYears: st.holidayYears || [],
      today: (() => {
        const day = beijingParts(now).date
        const same = this._state.today && this._state.today.day === day
        return { day, counts: same ? { ...(this._state.today.counts || {}) } : {} }
      })(),
      counts: {
        held: plans.filter((p) => p.status === 'held').length,
        released: plans.filter((p) => p.status === 'released').length,
        removed: plans.filter((p) => p.status === 'removed').length,
        sessions: rows.length,
        exempt: rows.filter((r) => r.exempt).length,
        waiting: rows.filter((r) => r.waitingRelease).length,
        reviewDue: rows.filter((r) => r.exemptReviewDue).length,
      },
    }
  }
}
