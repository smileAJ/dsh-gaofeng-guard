/**
 * DSH-高峰守卫 · 时间引擎（纯函数，无外部依赖）
 *
 * 口径：Asia/Shanghai。默认工作日（周一至周五）09:00–12:00、14:00–18:00 为
 * DeepSeek 高峰计价时段，其余时间为闲时。中国法定节假日（含调休）用
 * CN_HOLIDAY_TABLE 内置表，可在设置里覆盖。调休上班日按「周一」处理。
 *
 * 三个阶段：
 *   open    闲时
 *   warn    临近高峰（距下一个高峰窗口开始不超过 leadMinutes 分钟）
 *   gaofeng 高峰
 */

export const TIME_ZONE = 'Asia/Shanghai'
export const PHASES = ['open', 'warn', 'gaofeng']
export const PHASE_LABEL = { open: '闲时', warn: '临近高峰', gaofeng: '高峰' }

export const DEFAULT_WRAP_MESSAGE = '【高峰守卫】距离 DeepSeek 高峰还有 {minutes} 分钟（{time} 起进入高峰计价）。请立即收尾：保存当前进度、把手上这一步做成最小可交付，不要再开启新的任务；收尾后停下等待放行。'
export const DEFAULT_RESUME_MESSAGE = '【高峰守卫】闲时时段已经开始，现在继续执行任务。这轮任务在高峰时段由插件自动暂停。请接着上次中断的地方把剩余工作做完；如果已经完成，简要确认结果即可。'

export const DEFAULT_WINDOWS = [
  { days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' },
  { days: [1, 2, 3, 4, 5], start: '14:00', end: '18:00' },
]

/** 国务院 2025-11-04 通知：2026 年部分节假日安排。 */
export const CN_HOLIDAY_TABLE = {
  2026: {
    holidays: [
      '2026-01-01', '2026-01-02', '2026-01-03',
      '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
      '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
      '2026-04-04', '2026-04-05', '2026-04-06',
      '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
      '2026-06-19', '2026-06-20', '2026-06-21',
      '2026-09-25', '2026-09-26', '2026-09-27',
      '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05',
      '2026-10-06', '2026-10-07',
    ],
    workdays: ['2026-01-04', '2026-02-14', '2026-02-28', '2026-05-09', '2026-09-20', '2026-10-10'],
  },
}

export const DEFAULT_CONFIG = {
  enabled: true,
  leadMinutes: 10,
  autoResume: true,
  modelPattern: 'deepseek',
  /** 勾选参与守卫的模型（"provider/model" 精确列表）；null 表示沿用旧的 modelPattern 规则 */
  models: null,
  simulate: '',
  useOfficialHolidays: true,
  holidays: {},
  /** 外部节假日文件路径（JSON 或「YYYY-MM-DD 休/班」逐行）；空串表示不用 */
  holidayFile: '',
  /** 永久放行多久提醒复核一次（天）；0 表示不提醒 */
  alwaysReviewDays: 7,
  windows: DEFAULT_WINDOWS,
  wrapMessage: DEFAULT_WRAP_MESSAGE,
  resumeMessage: DEFAULT_RESUME_MESSAGE,
}

// ---- 时间工具 -------------------------------------------------------------

const WEEKDAY_NUM = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
const FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  weekday: 'short',
})

/** 某一时刻的北京时间各部分。 */
export function beijingParts(ts = Date.now()) {
  const out = {}
  for (const p of FMT.formatToParts(new Date(ts))) out[p.type] = p.value
  const hour = Number(out.hour) % 24
  const minute = Number(out.minute)
  return {
    date: `${out.year}-${out.month}-${out.day}`,
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour,
    minute,
    second: Number(out.second),
    minuteOfDay: hour * 60 + minute,
    weekday: WEEKDAY_NUM[out.weekday] ?? 0,
  }
}

/** "HH:MM" → 当日分钟数；非法返回 null。 */
export function parseHHMM(value) {
  if (typeof value !== 'string') return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  if (!Number.isInteger(h) || !Number.isInteger(mi) || h < 0 || h > 23 || mi < 0 || mi > 59) return null
  return h * 60 + mi
}

export function formatHHMM(minutes) {
  const m = ((Math.round(minutes) % 1440) + 1440) % 1440
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

// ---- 配置归一化 -----------------------------------------------------------

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function normalizeWindows(windows) {
  const out = []
  for (const w of Array.isArray(windows) ? windows : []) {
    const start = parseHHMM(w?.start)
    const end = parseHHMM(w?.end)
    if (start === null || end === null || end <= start) continue
    const days = Array.from(new Set(
      (Array.isArray(w?.days) ? w.days : [1, 2, 3, 4, 5])
        .map(Number)
        .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
    )).sort()
    if (days.length === 0) continue
    out.push({ days, start: formatHHMM(start), end: formatHHMM(end) })
  }
  return out.sort((a, b) => parseHHMM(a.start) - parseHHMM(b.start))
}

export function normalizeHolidayOverrides(input) {
  const out = {}
  for (const [year, value] of Object.entries(input && typeof input === 'object' ? input : {})) {
    if (!/^\d{4}$/.test(year)) continue
    const clean = (list) => Array.from(new Set((Array.isArray(list) ? list : []).filter((d) => typeof d === 'string' && DATE_RE.test(d)))).sort()
    out[year] = { holidays: clean(value?.holidays), workdays: clean(value?.workdays) }
  }
  return out
}

/**
 * 解析外部节假日文件内容。
 * - JSON：{ "2027": { "holidays": ["2027-01-01"], "workdays": ["2027-02-14"] } }
 * - 文本：每行「YYYY-MM-DD 休|班」（也认 holiday/work/holidays/workday/调休），# 开头为注释
 * 返回按年份归并的覆盖对象（年份不存在时为空对象）。
 */
export function parseHolidayFile(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '').trim()
  if (raw === '') return {}
  if (raw.startsWith('{') || raw.startsWith('[')) {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('节假日 JSON 顶层必须是按年份分组的对象')
    }
    return normalizeHolidayOverrides(parsed)
  }
  const out = {}
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.replace(/#.*$/, '').trim()
    if (clean === '') continue
    const tokens = clean.split(/[\s,，;；]+/).filter(Boolean)
    const date = tokens[0]
    if (!DATE_RE.test(date)) continue
    const flag = String(tokens[1] || '休').toLowerCase()
    const year = date.slice(0, 4)
    if (!out[year]) out[year] = { holidays: [], workdays: [] }
    if (['班', 'work', 'workday', 'workdays', '调休'].includes(flag)) out[year].workdays.push(date)
    else out[year].holidays.push(date)
  }
  return normalizeHolidayOverrides(out)
}

/**
 * 解析 holiday-cn（NateScarlet/holiday-cn）的年份 JSON：
 * { "year": 2027, "days": [{ "date": "2027-01-01", "isOffDay": true }, ...] }
 * 返回按年份归并的覆盖对象 { "2027": { holidays: [...], workdays: [...] } }。
 */
export function parseHolidayCn(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '').trim()
  if (raw === '') return {}
  const parsed = JSON.parse(raw)
  const obj = Array.isArray(parsed) ? parsed[0] : parsed
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.days)) {
    throw new Error('不是 holiday-cn 格式（缺少 days 数组）')
  }
  const out = {}
  for (const day of obj.days) {
    if (!day || typeof day.date !== 'string' || !DATE_RE.test(day.date)) continue
    const year = day.date.slice(0, 4)
    if (!out[year]) out[year] = { holidays: [], workdays: [] }
    if (day.isOffDay) out[year].holidays.push(day.date)
    else out[year].workdays.push(day.date)
  }
  return normalizeHolidayOverrides(out)
}

/** 用默认值兜底、校验每个字段；patch 里不合法的字段保留 base 的值。 */
export function sanitizeConfig(input, base = DEFAULT_CONFIG) {
  const src = input && typeof input === 'object' ? input : {}
  const pick = (key) => (key in src ? src[key] : base[key])
  const cfg = {}
  cfg.enabled = pick('enabled') !== false
  const lead = Number(pick('leadMinutes'))
  cfg.leadMinutes = Number.isFinite(lead) ? Math.max(0, Math.min(180, Math.round(lead))) : base.leadMinutes
  cfg.autoResume = pick('autoResume') !== false
  const pattern = pick('modelPattern')
  cfg.modelPattern = typeof pattern === 'string' ? pattern.trim() : base.modelPattern
  const models = pick('models')
  if (models === null) cfg.models = null
  else if (Array.isArray(models)) {
    cfg.models = Array.from(new Set(models
      .filter((m) => typeof m === 'string')
      .map((m) => m.trim())
      .filter(Boolean))).slice(0, 500)
  } else cfg.models = base.models ?? null
  const sim = pick('simulate')
  cfg.simulate = PHASES.includes(sim) ? sim : ''
  cfg.useOfficialHolidays = pick('useOfficialHolidays') !== false
  cfg.holidaysAuto = normalizeHolidayOverrides(pick('holidaysAuto'))
  cfg.holidays = normalizeHolidayOverrides(pick('holidays'))
  const hfile = pick('holidayFile')
  cfg.holidayFile = typeof hfile === 'string' ? hfile.trim() : ''
  const review = Number(pick('alwaysReviewDays'))
  cfg.alwaysReviewDays = Number.isFinite(review) ? Math.max(0, Math.min(365, Math.round(review))) : (base.alwaysReviewDays ?? 7)
  const windows = normalizeWindows(pick('windows'))
  cfg.windows = windows
  const wrap = pick('wrapMessage')
  cfg.wrapMessage = typeof wrap === 'string' && wrap.trim() !== '' ? wrap : DEFAULT_WRAP_MESSAGE
  const resume = pick('resumeMessage')
  cfg.resumeMessage = typeof resume === 'string' && resume.trim() !== '' ? resume : DEFAULT_RESUME_MESSAGE
  return cfg
}

// ---- 阶段计算 -------------------------------------------------------------

/** 合并内置节假日表、自动获取表（holidaysAuto）与用户覆盖（holidays）；后者覆盖前者。 */
export function holidayTable(config = {}) {
  const table = {}
  if (config?.useOfficialHolidays !== false) {
    for (const [year, v] of Object.entries(CN_HOLIDAY_TABLE)) {
      table[year] = { holidays: [...v.holidays], workdays: [...v.workdays] }
    }
    for (const [year, v] of Object.entries(normalizeHolidayOverrides(config?.holidaysAuto))) {
      table[year] = { holidays: v.holidays, workdays: v.workdays }
    }
  }
  for (const [year, v] of Object.entries(normalizeHolidayOverrides(config?.holidays))) {
    table[year] = { holidays: v.holidays, workdays: v.workdays }
  }
  return table
}

function compile(config = {}) {
  const simulate = PHASES.includes(config?.simulate) ? config.simulate : ''
  const leadRaw = Number(config?.leadMinutes)
  const lead = Number.isFinite(leadRaw) ? Math.max(0, Math.min(180, Math.round(leadRaw))) : 0
  const wins = normalizeWindows(config?.windows ?? DEFAULT_WINDOWS).map((w) => ({
    days: w.days,
    start: parseHHMM(w.start),
    end: parseHHMM(w.end),
  }))
  return { simulate, lead, wins, table: holidayTable(config) }
}

function phaseWith(ts, c) {
  if (c.simulate) return c.simulate
  const parts = beijingParts(ts)
  const year = c.table[String(parts.year)] || {}
  if ((year.holidays || []).includes(parts.date)) return 'open'
  const makeup = (year.workdays || []).includes(parts.date)
  const effWeekday = makeup ? 1 : parts.weekday
  const m = parts.minuteOfDay
  let warn = false
  for (const w of c.wins) {
    if (!w.days.includes(effWeekday)) continue
    if (m >= w.start && m < w.end) return 'gaofeng'
    if (c.lead > 0 && m >= w.start - c.lead && m < w.start) warn = true
  }
  return warn ? 'warn' : 'open'
}

function nextTransitionWith(ts, c, current) {
  const start = Math.floor(ts / 60000) * 60000 + 60000
  const limit = start + 15 * 24 * 60 * 60000
  for (let t = start; t <= limit; t += 60000) {
    const p = phaseWith(t, c)
    if (p !== current) return { from: current, to: p, at: t }
  }
  return null
}

/** 某一时刻的阶段。 */
export function phaseAt(ts = Date.now(), config = DEFAULT_CONFIG) {
  return phaseWith(ts, compile(config))
}

/** 下一次阶段切换（分钟级精度）。 */
export function nextTransition(ts = Date.now(), config = DEFAULT_CONFIG) {
  const c = compile(config)
  const current = phaseWith(ts, c)
  return nextTransitionWith(ts, c, current)
}

/**
 * 手动放行「到本高峰结束」对应的截止时间：
 * - 当前在高峰：返回当前高峰连续段的结束时刻；
 * - 当前不在高峰：返回下一个高峰连续段的结束时刻；
 * - 15 天内没有高峰（或演练固定阶段）：返回 null。
 */
export function peakEndAt(ts = Date.now(), config = DEFAULT_CONFIG) {
  const c = compile(config)
  if (c.simulate) return null
  let start = ts
  if (phaseWith(ts, c) !== 'gaofeng') {
    const next = nextTransitionWith(ts, c, phaseWith(ts, c))
    if (!next) return null
    // 找到下一个真正的高峰开始
    let found = null
    const begin = Math.floor(ts / 60000) * 60000 + 60000
    for (let t = begin; t <= begin + 15 * 24 * 60 * 60000; t += 60000) {
      if (phaseWith(t, c) === 'gaofeng') { found = t; break }
    }
    if (found === null) return null
    start = found
  }
  const from = Math.floor(start / 60000) * 60000 + 60000
  for (let t = from; t <= start + 15 * 24 * 60 * 60000; t += 60000) {
    if (phaseWith(t, c) !== 'gaofeng') return t
  }
  return null
}

/** 下一次高峰开始的时刻（分钟级）；15 天内没有或演练固定阶段返回 null。 */
export function nextPeakStartAt(ts = Date.now(), config = DEFAULT_CONFIG) {
  const c = compile(config)
  if (c.simulate) return null
  const begin = Math.floor(ts / 60000) * 60000 + 60000
  const limit = begin + 15 * 24 * 60 * 60000
  for (let t = begin; t <= limit; t += 60000) {
    if (phaseWith(t, c) === 'gaofeng' && phaseWith(t - 60000, c) !== 'gaofeng') return t
  }
  return null
}

/** 还缺哪些年份的法定节假日表（当前年份；12 月时含下一年）。 */
export function missingHolidayYears(ts = Date.now(), config = DEFAULT_CONFIG) {
  if (config?.useOfficialHolidays === false) return []
  const table = holidayTable(config)
  const parts = beijingParts(ts)
  const missing = []
  if (!table[String(parts.year)]) missing.push(parts.year)
  if (parts.month === 12 && !table[String(parts.year + 1)]) missing.push(parts.year + 1)
  return missing
}

/** 自动联网获取时该去抓哪些年份：缺的当前年；11 月起也抓缺的下一年（国务院通常 11 月公布次年安排）。 */
export function holidaySyncYears(ts = Date.now(), config = DEFAULT_CONFIG) {
  if (config?.useOfficialHolidays === false) return []
  const table = holidayTable(config)
  const parts = beijingParts(ts)
  const years = []
  if (!table[String(parts.year)]) years.push(parts.year)
  if (parts.month >= 11 && !table[String(parts.year + 1)]) years.push(parts.year + 1)
  return years
}

/**
 * 节假日表覆盖检查：返回需要提醒老玖的文案（没有就返回 null）。
 * 当前年份没有表 → 提醒；12 月时下一年没有表 → 也提醒。
 */
export function holidayCoverage(ts = Date.now(), config = DEFAULT_CONFIG) {
  const missing = missingHolidayYears(ts, config)
  if (missing.length === 0) return null
  const table = holidayTable(config)
  return `${missing.map((y) => `${y} 年`).join('、')}法定节假日表缺失（已有 ${Object.keys(table).join('、') || '0 个年份'}）：调休日可能判错，插件会自动联网获取，也可在「设置 → 高峰守卫」手动补充或配置外部节假日文件。`
}

/** 当前完整状态（给 API / UI 用）。 */
export function stateAt(ts = Date.now(), config = DEFAULT_CONFIG) {
  const c = compile(config)
  const phase = phaseWith(ts, c)
  const next = nextTransitionWith(ts, c, phase)
  return {
    phase,
    now: ts,
    at: beijingParts(ts),
    nextChangeAt: next ? next.at : null,
    nextPhase: next ? next.to : null,
    peakEndAt: phase === 'gaofeng' ? peakEndAt(ts, config) : null,
    simulated: Boolean(c.simulate),
    holidayWarning: holidayCoverage(ts, config),
    holidayYears: Object.keys(holidayTable(config)).sort(),
  }
}
