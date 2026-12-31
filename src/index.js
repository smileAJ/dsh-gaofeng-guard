/**
 * DSH-高峰守卫 · Host 侧插件入口
 *
 * 做四件事：
 *  1. 时间引擎 + 门禁状态机（src/schedule.js / src/gate.js）
 *  2. 包住每个 Agent 实例的 followup / steer：高峰时新消息改走 inbox 暂存（不唤醒）
 *  3. 监听 agent/created 自动包装新会话；定时推进阶段（warn 发收尾指令、gaofeng 冻结、open 放行）
 *  4. 同源 JSON 接口 /api/gaofeng-guard/* 给设置页「高峰守卫」与侧边栏面板用
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Gate, CANCEL_REASON, PLUGIN_ID } from './gate.js'
import { DEFAULT_CONFIG, holidaySyncYears, holidayTable, nextTransition, parseHolidayCn, parseHolidayFile, sanitizeConfig } from './schedule.js'

export const name = PLUGIN_ID
export const inject = ['webServer']

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const ROUTE_PREFIX = '/api/gaofeng-guard'
const MAX_BODY_BYTES = 64 * 1024
const LOG_MAX_BYTES = 4 * 1024 * 1024
const TICK_MAX_MS = 30 * 1000

function resolveDataDir() {
  if (process.env.GAOFENG_GUARD_DATA_DIR) return process.env.GAOFENG_GUARD_DATA_DIR
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'plugin-data', 'dsh-gaofeng-guard')
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonFile(file, data) {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2))
  renameSync(tmp, file)
}

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code })
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(httpError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') return resolve({})
      try {
        const value = JSON.parse(text)
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          return reject(httpError(400, 'BAD_REQUEST', '请求体必须是 JSON 对象'))
        }
        resolve(value)
      } catch {
        reject(httpError(400, 'BAD_REQUEST', '请求体不是合法 JSON'))
      }
    })
    req.on('error', (error) => reject(error))
  })
}

// ---- 运行时适配器 ---------------------------------------------------------

function createHost(ctx, log) {
  const originals = new WeakMap()

  function agentsService() {
    try {
      return ctx.get('agents')
    } catch {
      return undefined
    }
  }

  // 取「真正的原始方法」：优先原型上的方法（DSH 的 Agent 类方法在原型上，实例上的同名属性可能是旧插件实例留下的包装）；
  // 原型没有时才退回实例自己的函数。这样重载/重装后不会把上一层的包装当成原始方法，避免一层层叠加重复投递。
  function originalMethodOf(agent, name) {
    let proto = null
    try {
      proto = Object.getPrototypeOf(agent)
    } catch {
      proto = null
    }
    const protoFn = proto && typeof proto[name] === 'function' ? proto[name] : null
    if (protoFn) return protoFn.bind(agent)
    return typeof agent[name] === 'function' ? agent[name].bind(agent) : null
  }

  function originalsOf(agent) {
    let o = originals.get(agent)
    if (!o) {
      o = {
        followup: originalMethodOf(agent, 'followup'),
        steer: originalMethodOf(agent, 'steer'),
        send: originalMethodOf(agent, 'send'),
        cancel: originalMethodOf(agent, 'cancel'),
      }
      originals.set(agent, o)
    }
    return o
  }

  function titleOf(agent) {
    try {
      const svc = ctx.get('sessionTitle')
      const snap = svc?.get?.(agent.session)
      if (snap && typeof snap.title === 'string' && snap.title !== '') return snap.title
    } catch {
      /* 标题服务不可用不影响门禁 */
    }
    return ''
  }

  /** 最近使用时间：与 DSH 工作区侧栏一致，取 max(header.createdAt, sessionQuery.getListMetadata().lastPromptAt)。 */
  function activityOf(agent, header) {
    let last = 0
    try {
      const q = ctx.get('sessionQuery')
      const meta = q?.getListMetadata?.(agent.session)
      if (meta && Number.isFinite(Number(meta.lastPromptAt))) last = Number(meta.lastPromptAt)
    } catch {
      /* 查询服务不可用时只用创建时间 */
    }
    const created = Number(header?.createdAt) || 0
    return Math.max(created, last)
  }

  function infoOf(agent) {
    const header = agent.session?.header || {}
    const sessionId = String(agent.id ?? header.id ?? '')
    const isSubagent = header.origin === 'subagent' || (Number(header.delegationDepth) || 0) > 0
    const parentSessionId = isSubagent && header.parentSession != null ? String(header.parentSession) : null
    let provider = ''
    let model = ''
    try {
      const sel = agent.model?.current?.()
      if (sel) {
        provider = String(sel.provider || '')
        model = String(sel.model || '')
      }
    } catch {
      /* 忽略 */
    }
    if (provider === '' && model === '') {
      try {
        const opts = agent.options || {}
        provider = String(opts.provider || '')
        model = String(opts.model || '')
      } catch {
        /* 忽略 */
      }
    }
    const modelText = [provider, model].filter(Boolean).join(' ')
    const cwd = typeof header.cwd === 'string' ? header.cwd : ''
    return {
      agent,
      sessionId,
      title: titleOf(agent),
      status: agent.status,
      isSubagent,
      parentSessionId,
      cwd,
      activityAt: activityOf(agent, header),
      provider,
      model,
      modelText,
    }
  }

  function listAgents() {
    const svc = agentsService()
    if (!svc || typeof svc.list !== 'function') return []
    const out = []
    for (const agent of svc.list()) {
      try {
        out.push(infoOf(agent))
      } catch (error) {
        log({ type: 'error', where: 'infoOf', message: String(error?.message || error) })
      }
    }
    return out
  }

  function find(sessionId) {
    const svc = agentsService()
    if (!svc || typeof svc.get !== 'function') return null
    try {
      const agent = svc.get(sessionId)
      return agent ? infoOf(agent) : null
    } catch {
      return null
    }
  }

  function inboxMessage(agent, itemId) {
    const inbox = agent?.inbox
    if (!inbox) return null
    for (const list of [inbox.nextStep, inbox.nextTurn]) {
      const found = (list || []).find((m) => m && m.id === itemId)
      if (found) return found
    }
    return null
  }

  function inboxRemove(agent, itemId) {
    return Boolean(agent?.inbox?.remove?.(itemId))
  }

  function enqueue(agent, msg) {
    const o = originalsOf(agent)
    if (!o.send) throw new Error('agent.send 不可用')
    o.send(msg, 'next-turn', false)
  }

  function deliver(agent, msg, kind) {
    const o = originalsOf(agent)
    if (kind === 'steer' && agent.status === 'running' && o.steer) {
      o.steer(msg)
      return
    }
    if (o.followup) {
      o.followup(msg)
      return
    }
    if (o.send) {
      o.send(msg, 'next-turn', true)
      return
    }
    throw new Error('agent.followup 不可用')
  }

  function cancel(agent, reason) {
    const o = originalsOf(agent)
    if (!o.cancel) throw new Error('agent.cancel 不可用')
    o.cancel({ kind: 'hook', reason }, { keepInbox: true })
  }

  function makeMessage(text) {
    return {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: String(text) }],
      source: { kind: 'user' },
    }
  }

  /** 从 DSH 的 llm 服务实时读取模型目录（provider 分组）。 */
  async function listModels() {
    let llm
    try {
      llm = ctx.get('llm')
    } catch {
      llm = undefined
    }
    if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
      return { groups: [], failures: [{ id: '', name: 'llm', message: 'DSH 模型服务（llm）不可用' }] }
    }
    let providers = []
    try {
      providers = llm.listProviders() || []
    } catch (error) {
      return { groups: [], failures: [{ id: '', name: 'llm', message: String(error?.message || error) }] }
    }
    const groups = []
    const failures = []
    for (const p of providers) {
      try {
        const models = (await llm.listModels(p.id)) || []
        groups.push({
          id: String(p.id),
          name: String(p.name || p.id),
          models: models.map((m) => ({ id: String(m.id), name: String(m.name || m.id) })),
        })
      } catch (error) {
        failures.push({ id: String(p.id), name: String(p.name || p.id), message: String(error?.message || error) })
      }
    }
    return { groups, failures }
  }

  /** DSH 的 goal 服务（ctx.goals）；没有装 goal 插件时为 undefined。 */
  function goalsService() {
    try {
      return ctx.get('goals') || null
    } catch {
      return null
    }
  }

  /**
   * 暂停该 agent 的 goal 自动续跑（只改进程本地 activation，不动持久 phase/revision）。
   * 只在 goal 为 active 且 armed 时生效；返回 { id, revision } 表示确实暂停了，否则 null。
   */
  function disarmGoal(agent) {
    try {
      const goals = goalsService()
      if (!goals || typeof goals.get !== 'function' || typeof goals.disarm !== 'function') return null
      const view = goals.get(agent)
      if (!view || view.phase !== 'active' || view.activation !== 'armed') return null
      const out = goals.disarm(agent) || view
      return { id: String(out.id || view.id || ''), revision: out.revision ?? view.revision }
    } catch (error) {
      log({ type: 'error', where: 'goal-disarm', message: String(error?.message || error) })
      return null
    }
  }

  /** 恢复该 agent 被暂停的 goal 自动续跑（goals.resume 要求带当前 revision）。 */
  function resumeGoal(agent) {
    try {
      const goals = goalsService()
      if (!goals || typeof goals.get !== 'function' || typeof goals.resume !== 'function') return null
      const view = goals.get(agent)
      if (!view || view.phase !== 'active' || view.activation !== 'disarmed') return null
      const out = goals.resume(agent, { id: view.id, revision: view.revision }) || view
      return { id: String(out.id || view.id || ''), revision: out.revision ?? view.revision }
    } catch (error) {
      log({ type: 'error', where: 'goal-resume', message: String(error?.message || error) })
      return null
    }
  }

  return {
    now: () => Date.now(),
    listAgents,
    find,
    listModels,
    originalsOf,
    inboxMessage,
    inboxRemove,
    enqueue,
    deliver,
    cancel,
    makeMessage,
    disarmGoal,
    resumeGoal,
  }
}

// ---- 插件入口 -------------------------------------------------------------

export function apply(ctx, pluginConfig) {
  const dir = resolveDataDir()
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* 目录建不了，后面写盘会记录错误 */
  }
  const files = {
    config: join(dir, 'settings.json'),
    state: join(dir, 'state.json'),
    log: join(dir, 'log.jsonl'),
  }

  const recentLogs = []
  const log = (entry) => {
    try {
      const record = { at: new Date().toISOString(), ...entry }
      recentLogs.push(record)
      if (recentLogs.length > 60) recentLogs.shift()
      const line = JSON.stringify(record)
      try {
        if (statSync(files.log).size > LOG_MAX_BYTES) renameSync(files.log, join(dir, 'log.1.jsonl'))
      } catch {
        /* 日志还不存在 */
      }
      appendFileSync(files.log, `${line}\n`)
    } catch {
      /* 日志写不了不影响门禁 */
    }
  }

  let holidayFileError = ''
  let holidayFileStamp = ''
  /** 上一次从外部节假日文件合并进 holidays 的内容（用于文件变化时先剔除旧文件条目再合并新条目） */
  let holidayFileApplied = {}
  const HOLIDAY_SYNC_RETRY_MS = 6 * 3600 * 1000
  const HOLIDAY_SYNC_TIMEOUT_MS = 8000
  const HOLIDAY_SYNC_SOURCES = [
    { api: true, url: (year) => `https://api.github.com/repos/NateScarlet/holiday-cn/contents/${year}.json`, headers: { accept: 'application/vnd.github+json' } },
    { api: false, url: (year) => `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/${year}.json`, headers: {} },
  ]
  let holidaySync = { at: 0, ok: false, years: [], error: '', source: '' }
  let holidaySyncBusy = null
  let holidaySyncLastTryAt = 0

  async function fetchTextWithTimeout(url, headers) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), HOLIDAY_SYNC_TIMEOUT_MS)
    try {
      const res = await fetch(url, { headers: { 'user-agent': 'dsh-gaofeng-guard', ...headers }, signal: controller.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.text()
    } finally {
      clearTimeout(timer)
    }
  }

  async function fetchHolidayYear(year) {
    let lastError = null
    for (const src of HOLIDAY_SYNC_SOURCES) {
      try {
        const text = await fetchTextWithTimeout(src.url(year), src.headers)
        let body = text
        if (src.api) {
          const meta = JSON.parse(text)
          if (typeof meta?.content !== 'string') throw new Error('GitHub 响应缺少 content')
          body = Buffer.from(meta.content.replace(/\s+/g, ''), 'base64').toString('utf8')
        }
        const parsed = parseHolidayCn(body)
        const table = parsed[String(year)]
        if (!table || table.holidays.length + table.workdays.length === 0) throw new Error('返回数据为空')
        return { source: src.url(year), table }
      } catch (error) {
        lastError = error
      }
    }
    throw lastError || new Error('所有来源都失败')
  }

  /** 自动联网获取缺失年份的法定节假日表（holiday-cn）。force=true 时忽略 6 小时重试间隔。 */
  async function syncHolidays(opts = {}) {
    const force = opts.force === true
    if (typeof fetch !== 'function') {
      holidaySync = { at: Date.now(), ok: false, years: [], error: '当前运行时不支持 fetch', source: '' }
      return holidaySync
    }
    if (holidaySyncBusy) return holidaySyncBusy
    const years = holidaySyncYears(host.now(), gate.config)
    if (years.length === 0) {
      holidaySync = { at: Date.now(), ok: true, years: [], error: '', source: '' }
      return holidaySync
    }
    if (!force && Date.now() - holidaySyncLastTryAt < HOLIDAY_SYNC_RETRY_MS) return holidaySync
    holidaySyncLastTryAt = Date.now()
    holidaySyncBusy = (async () => {
      const merged = { ...(gate.config.holidaysAuto || {}) }
      const okYears = []
      const errors = []
      let source = ''
      for (const year of years) {
        try {
          const got = await fetchHolidayYear(year)
          merged[String(year)] = got.table
          okYears.push(String(year))
          source = got.source
        } catch (error) {
          errors.push(`${year}: ${String(error?.message || error)}`)
        }
      }
      if (okYears.length > 0) {
        gate.updateConfig({ holidaysAuto: merged })
        tick()
        scheduleNext()
      }
      holidaySync = { at: Date.now(), ok: okYears.length > 0 && errors.length === 0, years: okYears, error: errors.join('；'), source }
      log({ type: 'holiday-sync', ...holidaySync })
      return holidaySync
    })()
    try {
      return await holidaySyncBusy
    } finally {
      holidaySyncBusy = null
    }
  }

  function maybeAutoSyncHolidays() {
    try {
      if (holidaySyncBusy) return
      if (holidaySyncYears(host.now(), gate.config).length === 0) return
      if (Date.now() - holidaySyncLastTryAt < HOLIDAY_SYNC_RETRY_MS) return
      void syncHolidays().catch(() => {})
    } catch {
      /* 自动获取失败不影响门禁 */
    }
  }

  function holidayFileStampOf(file) {
    try {
      const st = statSync(file)
      return `${st.mtimeMs}:${st.size}`
    } catch {
      return ''
    }
  }

  /** 从 holidays 里剔除上一次外部文件贡献的日期（保留手动填写的其它日期）。 */
  function stripApplied(holidays, applied) {
    const out = {}
    for (const [year, v] of Object.entries(holidays && typeof holidays === 'object' ? holidays : {})) {
      const old = applied && applied[year]
      if (!old) {
        out[year] = v
        continue
      }
      const oldH = new Set(old.holidays || [])
      const oldW = new Set(old.workdays || [])
      const hs = (Array.isArray(v?.holidays) ? v.holidays : []).filter((d) => !oldH.has(d))
      const ws = (Array.isArray(v?.workdays) ? v.workdays : []).filter((d) => !oldW.has(d))
      if (hs.length || ws.length) out[year] = { holidays: hs, workdays: ws }
    }
    return out
  }

  /** 配置里填了外部节假日文件时，读出来合并进 holidays；读失败只记录错误，不挡保存。 */
  function applyHolidayFile(patch) {
    const file = typeof patch?.holidayFile === 'string' ? patch.holidayFile.trim() : ''
    if (file === '') {
      holidayFileError = ''
      holidayFileStamp = ''
      const hadApplied = Object.keys(holidayFileApplied).length > 0
      const prevApplied = holidayFileApplied
      holidayFileApplied = {}
      if (hadApplied && patch && patch.holidays && typeof patch.holidays === 'object') {
        return { ...patch, holidays: stripApplied(patch.holidays, prevApplied) }
      }
      return patch
    }
    holidayFileStamp = holidayFileStampOf(file)
    try {
      const parsed = parseHolidayFile(readFileSync(file, 'utf8'))
      holidayFileError = ''
      const source = patch.holidays && typeof patch.holidays === 'object'
        ? stripApplied(patch.holidays, holidayFileApplied)
        : {}
      const holidays = { ...source, ...parsed }
      holidayFileApplied = parsed
      return { ...patch, holidays }
    } catch (error) {
      holidayFileError = `读取节假日文件失败：${String(error?.message || error)}`
      log({ type: 'error', where: 'holiday-file', message: holidayFileError })
      return patch
    }
  }

  /** 外部节假日文件变了（mtime/size 变化）就自动重读并合并进 holidays，不用再点保存。 */
  function checkHolidayFile() {
    try {
      const file = typeof gate.config.holidayFile === 'string' ? gate.config.holidayFile.trim() : ''
      if (file === '') {
        holidayFileStamp = ''
        return
      }
      const stamp = holidayFileStampOf(file)
      if (stamp === '' || stamp === holidayFileStamp) return
      holidayFileStamp = stamp
      try {
        const parsed = parseHolidayFile(readFileSync(file, 'utf8'))
        holidayFileError = ''
        const source = stripApplied(gate.config.holidays, holidayFileApplied)
        const holidays = { ...source, ...parsed }
        holidayFileApplied = parsed
        gate.updateConfig({ holidays })
        log({ type: 'holiday-file-reload', years: Object.keys(parsed).sort() })
      } catch (error) {
        holidayFileError = `读取节假日文件失败：${String(error?.message || error)}`
        log({ type: 'error', where: 'holiday-file', message: holidayFileError })
      }
    } catch {
      /* 文件检查失败不影响门禁 */
    }
  }

  /** 当前生效的节假日表（内置 < 自动获取 < 手动覆盖），按年份排序，带来源。 */
  function effectiveHolidayTable() {
    const table = holidayTable(gate.config)
    const manual = gate.config.holidays && typeof gate.config.holidays === 'object' ? gate.config.holidays : {}
    const auto = gate.config.holidaysAuto && typeof gate.config.holidaysAuto === 'object' ? gate.config.holidaysAuto : {}
    return Object.keys(table).sort().map((year) => ({
      year,
      holidays: table[year].holidays,
      workdays: table[year].workdays,
      source: manual[year] ? 'manual' : auto[year] ? 'auto' : 'builtin',
    }))
  }

  let sidebarCache = { at: 0, data: null }
  /** 读取与工作区侧栏同源的会话清单：全部会话（含未打开的冷会话）+ 工作区归属 + 置顶/归档集合。 */
  async function refreshSidebar() {
    try {
      const q = ctx.get('sessionQuery')
      if (!q || typeof q.listSessions !== 'function') {
        sidebarCache = { at: Date.now(), data: null }
        return
      }
      const records = (await q.listSessions()) || []
      const proj = ctx.get('sessionProjections')
      const wr = ctx.get('workspaceRegistry')
      let workspaces = []
      const archived = []
      const pinned = []
      const wsOf = {}
      if (wr) {
        try {
          workspaces = (wr.list?.() || []).map((w) => {
            const id = String(w.id ?? w.workspaceId ?? '')
            const ids = Array.isArray(w.sessionIds) ? w.sessionIds.map(String) : []
            for (const sid of ids) wsOf[sid] = id
            return { id, title: String(w.title || ''), path: String(w.path || ''), sessionIds: ids }
          })
        } catch { /* 忽略 */ }
        try { for (const id of wr.archivedSessionIds || []) archived.push(String(id)) } catch { /* 忽略 */ }
        try { for (const id of wr.pinnedSessionIds || []) pinned.push(String(id)) } catch { /* 忽略 */ }
      }
      const sessions = []
      for (const rec of records) {
        const h = rec?.header || {}
        const sid = String(h.id ?? '')
        if (!sid) continue
        let title = ''
        let meta = null
        try {
          if (proj && typeof proj.getProjectionsFromCache === 'function') {
            const keys = typeof proj.summaryKeys === 'function' ? proj.summaryKeys() : ['title', 'sessionListMetadata']
            const snap = proj.getProjectionsFromCache(h, keys) || proj.getProjectionsFromCache(h, ['title', 'sessionListMetadata'])
            const vals = (snap && snap.values) || {}
            if (typeof vals.title === 'string') title = vals.title
            if (vals.sessionListMetadata) meta = vals.sessionListMetadata
          }
        } catch { /* 忽略 */ }
        sessions.push({
          sessionId: sid,
          title,
          cwd: String(h.cwd || ''),
          origin: String(h.origin || ''),
          createdAt: Number(h.createdAt) || 0,
          updatedAt: Math.max(Number(h.createdAt) || 0, Number(meta && meta.lastPromptAt) || 0),
          blank: meta ? meta.blank === true : false,
          live: rec?.live === true,
          workspaceId: wsOf[sid] || '',
        })
      }
      sidebarCache = { at: Date.now(), data: { sessions, workspaces, archived, pinned } }
    } catch (error) {
      log({ type: 'error', where: 'sidebar', message: String(error?.message || error) })
    }
  }

  function decorate(snap) {
    return {
      ...snap,
      sidebar: sidebarCache.data,
      recentLogs: recentLogs.slice(-20),
      holidayFileError: holidayFileError || null,
      holidaySync: holidaySync || null,
      holidayAutoYears: Object.keys(gate.config.holidaysAuto || {}).sort(),
      holidaySyncYears: holidaySyncYears(host.now(), gate.config),
      holidayEffective: effectiveHolidayTable(),
    }
  }

  const savedConfig = readJsonFile(files.config, null)
  const savedState = readJsonFile(files.state, null)
  const baseConfig = savedConfig ? sanitizeConfig(savedConfig, DEFAULT_CONFIG) : sanitizeConfig(pluginConfig || {}, DEFAULT_CONFIG)
  const initialConfig = sanitizeConfig(applyHolidayFile(baseConfig), DEFAULT_CONFIG)
  const host = createHost(ctx, log)
  const gate = new Gate({ host, config: initialConfig, state: savedState || undefined, log })
  gate.setSave(() => {
    writeJsonFile(files.config, gate.config)
    writeJsonFile(files.state, gate.state)
  })

  // ---- 实例方法包装 ----
  // 每个插件实例用唯一 token 标记自己包过的 agent；卸载时还原，后装实例接管后旧实例不再动它。
  const WRAP_KEY = Symbol.for('dsh.gaofeng-guard.wrap')
  const token = randomUUID()
  const wrapped = new Set()

  function intercept(agent, msg, kind, original) {
    let info = null
    try {
      info = infoOfSafe(agent)
    } catch {
      info = null
    }
    if (info) {
      try {
        if (gate.shouldHold(info)) {
          gate.holdMessage(info, msg, kind)
          return
        }
      } catch (error) {
        log({ type: 'error', where: 'intercept', message: String(error?.message || error) })
      }
    }
    original(msg)
    if (info) {
      try {
        gate.afterPass(info)
      } catch (error) {
        log({ type: 'error', where: 'afterPass', message: String(error?.message || error) })
      }
    }
  }

  function infoOfSafe(agent) {
    const list = host.listAgents()
    return list.find((i) => i.agent === agent) || null
  }

  function wrapAgent(agent) {
    if (!agent) return
    const meta = agent[WRAP_KEY]
    if (meta && meta.owner === token) return
    const o = host.originalsOf(agent)
    if (!o.followup || !o.steer || !o.send) return
    try {
      const hadOwnFollowup = Object.prototype.hasOwnProperty.call(agent, 'followup')
      const hadOwnSteer = Object.prototype.hasOwnProperty.call(agent, 'steer')
      const ownFollowup = hadOwnFollowup ? agent.followup : undefined
      const ownSteer = hadOwnSteer ? agent.steer : undefined
      agent.followup = (msg) => intercept(agent, msg, 'followup', o.followup)
      agent.steer = (msg) => intercept(agent, msg, 'steer', o.steer)
      try {
        agent[WRAP_KEY] = { owner: token, hadOwnFollowup, hadOwnSteer, ownFollowup, ownSteer }
      } catch {
        /* 冻结对象挂不上标记就不追踪还原 */
      }
      wrapped.add(agent)
    } catch (error) {
      log({ type: 'error', where: 'wrap', message: String(error?.message || error) })
    }
  }

  /** 卸载时还原本实例包过的 agent（只还原仍属于本实例的），避免旧包装留在调用链上重复触发。 */
  function unwrapAgent(agent) {
    try {
      const meta = agent && agent[WRAP_KEY]
      if (!meta || meta.owner !== token) return
      let proto = null
      try {
        proto = Object.getPrototypeOf(agent)
      } catch {
        proto = null
      }
      if (proto && typeof proto.followup === 'function') delete agent.followup
      else if (meta.hadOwnFollowup) agent.followup = meta.ownFollowup
      if (proto && typeof proto.steer === 'function') delete agent.steer
      else if (meta.hadOwnSteer) agent.steer = meta.ownSteer
      delete agent[WRAP_KEY]
    } catch {
      /* 忽略 */
    }
  }

  let offCreated = null
  let timer = null

  function tick() {
    checkHolidayFile()
    try {
      gate.evaluate(host.now())
    } catch (error) {
      log({ type: 'error', where: 'tick', message: String(error?.message || error) })
    }
    maybeAutoSyncHolidays()
    refreshSidebar()
  }

  function scheduleNext() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    let delay = TICK_MAX_MS
    try {
      const now = host.now()
      const next = nextTransition(now, gate.config)
      if (next) delay = Math.max(500, Math.min(TICK_MAX_MS, next.at - now + 250))
    } catch {
      delay = TICK_MAX_MS
    }
    timer = setTimeout(() => {
      timer = null
      tick()
      scheduleNext()
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
  }

  // ---- 路由 ----
  async function route(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const sub = url.pathname.slice(ROUTE_PREFIX.length).replace(/\/+$/, '') || '/'
    if (req.method === 'GET' && sub === '/models') {
      return sendJson(res, 200, { ok: true, data: await host.listModels() })
    }
    if (req.method === 'GET' && (sub === '/' || sub === '/state')) {
      checkHolidayFile()
      await refreshSidebar()
      return sendJson(res, 200, { ok: true, data: decorate(gate.evaluate(host.now())) })
    }
    if (req.method !== 'POST') throw httpError(405, 'METHOD_NOT_ALLOWED', '只支持 GET /state 与 POST 操作')
    if (String(req.headers['x-gaofeng-guard'] || '') !== '1') {
      throw httpError(403, 'FORBIDDEN', '请从高峰守卫界面发起请求')
    }
    const body = await readJsonBody(req)
    let data
    switch (sub) {
      case '/config':
        data = gate.updateConfig(applyHolidayFile(body))
        scheduleNext()
        maybeAutoSyncHolidays()
        break
      case '/holidays-sync': {
        const result = await syncHolidays({ force: true })
        if (result && result.error) log({ type: 'holiday-sync-failed', error: result.error })
        data = gate.evaluate(host.now())
        break
      }
      case '/release': {
        if (typeof body.sessionId !== 'string' || body.sessionId === '') throw httpError(400, 'BAD_REQUEST', '缺少 sessionId')
        const mode = body.mode === 'always' ? 'always' : body.mode === 'today' ? 'today' : 'window'
        data = gate.releaseSession(body.sessionId, mode)
        break
      }
      case '/review': {
        if (typeof body.sessionId !== 'string' || body.sessionId === '') throw httpError(400, 'BAD_REQUEST', '缺少 sessionId')
        data = gate.reviewSession(body.sessionId)
        break
      }
      case '/revoke': {
        if (typeof body.sessionId !== 'string' || body.sessionId === '') throw httpError(400, 'BAD_REQUEST', '缺少 sessionId')
        data = gate.revokeSession(body.sessionId)
        break
      }
      case '/release-item': {
        if (typeof body.itemId !== 'string' || body.itemId === '') throw httpError(400, 'BAD_REQUEST', '缺少 itemId')
        data = gate.releaseItem(body.itemId, { continue: body.andContinue === true })
        break
      }
      case '/release-merged': {
        if (typeof body.sessionId !== 'string' || body.sessionId === '') throw httpError(400, 'BAD_REQUEST', '缺少 sessionId')
        data = gate.releaseMerged(body.sessionId)
        break
      }
      case '/session-lead': {
        if (typeof body.sessionId !== 'string' || body.sessionId === '') throw httpError(400, 'BAD_REQUEST', '缺少 sessionId')
        data = gate.setSessionLead(body.sessionId, body.minutes === undefined ? null : body.minutes)
        break
      }
      case '/release-all':
        data = gate.releaseAll()
        break
      case '/remove-item': {
        if (typeof body.itemId !== 'string' || body.itemId === '') throw httpError(400, 'BAD_REQUEST', '缺少 itemId')
        data = gate.removeItem(body.itemId)
        break
      }
      case '/wrap-now':
        data = gate.wrapNow()
        break
      default:
        throw httpError(404, 'NOT_FOUND', `未知接口：${sub}`)
    }
    return sendJson(res, 200, { ok: true, data: decorate(data) })
  }

  ctx.effect(() => {
    // 1) 已存在的会话先包装
    try {
      const svc = ctx.get('agents')
      for (const agent of svc?.list?.() || []) wrapAgent(agent)
    } catch (error) {
      log({ type: 'error', where: 'startup', message: String(error?.message || error) })
    }
    // 2) 新会话自动包装
    try {
      const dispose = ctx.on('agent/created', (payload) => {
        try {
          wrapAgent(payload?.agent)
          // 新会话/刚恢复的会话立刻按当前阶段推进一次（高峰时冻结、goal 续跑先暂停）
          tick()
        } catch (error) {
          log({ type: 'error', where: 'agent-created', message: String(error?.message || error) })
        }
      })
      offCreated = typeof dispose === 'function' ? dispose : null
    } catch (error) {
      log({ type: 'error', where: 'listen', message: String(error?.message || error) })
    }
    // 3) 启动即对齐当前阶段（例如重启时正在高峰）
    tick()
    // 4) 路由
    const disposeRoute = ctx.webServer.register({
      name: 'gaofeng-guard',
      kind: 'prefix',
      path: ROUTE_PREFIX,
      handler: async (req, res) => {
        try {
          await route(req, res)
        } catch (error) {
          const status = Number(error?.status) || 400
          sendJson(res, status, { ok: false, error: { code: error?.code || 'ERROR', message: String(error?.message || error) } })
        }
      },
    })
    // 5) 定时器
    scheduleNext()
    log({ type: 'start', version: '0.6.0', dir, phase: gate.phase, goals: typeof ctx.get('goals')?.disarm === 'function' })
    return () => {
      if (timer) clearTimeout(timer)
      timer = null
      try {
        try {
          gate.releaseGoals()
        } catch {
          /* 忽略 */
        }
        for (const agent of wrapped) unwrapAgent(agent)
        wrapped.clear()
      } catch {
        /* 忽略 */
      }
      try {
        offCreated?.()
      } catch {
        /* 忽略 */
      }
      offCreated = null
      try {
        if (typeof disposeRoute === 'function') disposeRoute()
      } catch {
        /* 忽略 */
      }
    }
  }, 'gaofeng-guard')
}
