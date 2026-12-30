import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_CONFIG,
  DEFAULT_WINDOWS,
  formatHHMM,
  nextTransition,
  normalizeWindows,
  parseHHMM,
  peakEndAt,
  phaseAt,
  sanitizeConfig,
  stateAt,
  parseHolidayCn,
  missingHolidayYears,
  holidaySyncYears,
  holidayTable,
  holidayCoverage,
} from '../src/schedule.js'

const at = (s) => Date.parse(s)

test('parseHHMM / formatHHMM', () => {
  assert.equal(parseHHMM('09:00'), 540)
  assert.equal(parseHHMM('9:05'), 545)
  assert.equal(parseHHMM('24:00'), null)
  assert.equal(parseHHMM('12:60'), null)
  assert.equal(parseHHMM('abc'), null)
  assert.equal(formatHHMM(540), '09:00')
  assert.equal(formatHHMM(0), '00:00')
  assert.equal(formatHHMM(1440), '00:00')
})

test('normalizeWindows: 丢弃非法时段、按开始时间排序', () => {
  const out = normalizeWindows([
    { days: [1, 2], start: '14:00', end: '18:00' },
    { days: [1], start: '18:00', end: '18:00' },
    { days: [1], start: '12:00', end: '09:00' },
    { days: [], start: '09:00', end: '10:00' },
    { days: [5, 1, 1, 9], start: '09:00', end: '12:00' },
  ])
  assert.deepEqual(out, [
    { days: [1, 5], start: '09:00', end: '12:00' },
    { days: [1, 2], start: '14:00', end: '18:00' },
  ])
})

test('sanitizeConfig: 默认值、越界、空时段', () => {
  const cfg = sanitizeConfig({})
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.leadMinutes, 10)
  assert.equal(cfg.autoResume, true)
  assert.equal(cfg.modelPattern, 'deepseek')
  assert.equal(cfg.simulate, '')
  assert.deepEqual(cfg.windows, DEFAULT_WINDOWS)

  const bad = sanitizeConfig({ enabled: false, leadMinutes: 999, simulate: 'bogus', wrapMessage: '   ', windows: [], holidays: { '2027': { holidays: ['2027-01-01', 'x'], workdays: [] } } })
  assert.equal(bad.enabled, false)
  assert.equal(bad.leadMinutes, 180)
  assert.equal(bad.simulate, '')
  assert.deepEqual(bad.windows, [])
  assert.ok(bad.wrapMessage.includes('高峰守卫'))
  assert.deepEqual(bad.holidays, { '2027': { holidays: ['2027-01-01'], workdays: [] } })

  const neg = sanitizeConfig({ leadMinutes: -5 })
  assert.equal(neg.leadMinutes, 0)

  // 缺省字段沿用 base
  const merged = sanitizeConfig({ leadMinutes: 20 }, DEFAULT_CONFIG)
  assert.equal(merged.leadMinutes, 20)
  assert.equal(merged.modelPattern, 'deepseek')
  assert.deepEqual(merged.windows, DEFAULT_WINDOWS)
})

test('phaseAt: 工作日高峰、提前收尾、午休、下班', () => {
  const day = '2026-12-30' // 周三
  const p = (hms) => phaseAt(at(`${day}T${hms}+08:00`))
  assert.equal(p('08:49:59'), 'open')
  assert.equal(p('08:50:00'), 'warn')
  assert.equal(p('08:59:59'), 'warn')
  assert.equal(p('09:00:00'), 'gaofeng')
  assert.equal(p('11:49:59'), 'gaofeng')
  assert.equal(p('11:50:00'), 'gaofeng')
  assert.equal(p('11:59:59'), 'gaofeng')
  assert.equal(p('12:00:00'), 'open')
  assert.equal(p('13:49:59'), 'open')
  assert.equal(p('13:50:00'), 'warn')
  assert.equal(p('14:00:00'), 'gaofeng')
  assert.equal(p('17:49:59'), 'gaofeng')
  assert.equal(p('17:50:00'), 'gaofeng')
  assert.equal(p('17:59:59'), 'gaofeng')
  assert.equal(p('18:00:00'), 'open')
  assert.equal(p('23:59:59'), 'open')
})

test('phaseAt: 周末、法定节假日、调休工作日', () => {
  assert.equal(phaseAt(at('2026-12-26T10:00:00+08:00')), 'open') // 周六
  assert.equal(phaseAt(at('2026-12-27T10:00:00+08:00')), 'open') // 周日
  assert.equal(phaseAt(at('2026-10-01T10:00:00+08:00')), 'open') // 国庆（周四）
  assert.equal(phaseAt(at('2026-02-17T10:00:00+08:00')), 'open') // 春节（周二）
  assert.equal(phaseAt(at('2026-10-10T10:00:00+08:00')), 'gaofeng') // 调休上班（周六）
  assert.equal(phaseAt(at('2026-02-14T10:00:00+08:00')), 'gaofeng') // 调休上班（周六）
  // 关闭官方节假日表后，节假日不再按闲时处理
  const off = sanitizeConfig({ useOfficialHolidays: false })
  assert.equal(phaseAt(at('2026-10-01T10:00:00+08:00'), off), 'gaofeng')
  assert.equal(phaseAt(at('2026-12-26T10:00:00+08:00'), off), 'open')
})

test('phaseAt: lead=0 与 simulate', () => {
  const lead0 = sanitizeConfig({ leadMinutes: 0 })
  assert.equal(phaseAt(at('2026-12-30T08:59:59+08:00'), lead0), 'open')
  assert.equal(phaseAt(at('2026-12-30T09:00:00+08:00'), lead0), 'gaofeng')
  const sim = sanitizeConfig({ simulate: 'gaofeng' })
  assert.equal(phaseAt(at('2026-12-26T10:00:00+08:00'), sim), 'gaofeng')
  const simWarn = sanitizeConfig({ simulate: 'warn' })
  assert.equal(phaseAt(at('2026-12-26T10:00:00+08:00'), simWarn), 'warn')
  const simOpen = sanitizeConfig({ simulate: 'open' })
  assert.equal(phaseAt(at('2026-12-30T10:00:00+08:00'), simOpen), 'open')
})

test('nextTransition: 分钟级切换点', () => {
  const d = (hms) => at(`2026-12-30T${hms}+08:00`)
  assert.deepEqual(nextTransition(d('09:00:00')), { from: 'gaofeng', to: 'open', at: d('12:00:00') })
  assert.deepEqual(nextTransition(d('12:00:00')), { from: 'open', to: 'warn', at: d('13:50:00') })
  assert.deepEqual(nextTransition(d('13:50:00')), { from: 'warn', to: 'gaofeng', at: d('14:00:00') })
  assert.deepEqual(nextTransition(d('18:00:00')), { from: 'open', to: 'warn', at: at('2026-12-31T08:50:00+08:00') })
  // 周五下班 → 跳过周末 → 周一 08:50
  assert.deepEqual(nextTransition(at('2026-12-25T18:00:00+08:00')), { from: 'open', to: 'warn', at: at('2026-12-28T08:50:00+08:00') })
  // 模拟固定阶段 → 无切换
  assert.equal(nextTransition(d('09:00:00'), sanitizeConfig({ simulate: 'gaofeng' })), null)
})

test('peakEndAt: 高峰连续段结束', () => {
  const d = (hms) => at(`2026-12-30T${hms}+08:00`)
  assert.equal(peakEndAt(d('09:00:00')), d('12:00:00'))
  assert.equal(peakEndAt(d('11:49:00')), d('12:00:00'))
  assert.equal(peakEndAt(d('12:00:00')), d('18:00:00'))
  assert.equal(peakEndAt(d('12:30:00')), d('18:00:00'))
  assert.equal(peakEndAt(d('13:50:00')), d('18:00:00'))
  assert.equal(peakEndAt(d('14:00:00')), d('18:00:00'))
  assert.equal(peakEndAt(d('18:00:00')), at('2026-12-31T12:00:00+08:00'))
  assert.equal(peakEndAt(d('09:00:00'), sanitizeConfig({ simulate: 'gaofeng' })), null)
  // 没有高峰时段 → null
  assert.equal(peakEndAt(d('09:00:00'), sanitizeConfig({ windows: [] })), null)
})

test('stateAt: 返回下一阶段与模拟标记', () => {
  const s = stateAt(at('2026-12-30T08:55:00+08:00'))
  assert.equal(s.phase, 'warn')
  assert.equal(s.nextPhase, 'gaofeng')
  assert.equal(s.nextChangeAt, at('2026-12-30T09:00:00+08:00'))
  assert.equal(s.simulated, false)
  assert.equal(s.peakEndAt, null)
  const g = stateAt(at('2026-12-30T10:00:00+08:00'))
  assert.equal(g.phase, 'gaofeng')
  assert.equal(g.peakEndAt, at('2026-12-30T12:00:00+08:00'))
})

test('sanitizeConfig: models 勾选列表（null 沿用旧规则，数组去重清洗）', () => {
  assert.equal(sanitizeConfig({}).models, null)
  assert.equal(sanitizeConfig({ models: null }).models, null)
  assert.deepEqual(sanitizeConfig({ models: ['a/b', ' a/b ', '', 3, 'c/d'] }).models, ['a/b', 'c/d'])
  assert.deepEqual(sanitizeConfig({ models: [] }).models, [])
  // 不带 models 的补丁保留原值
  assert.deepEqual(sanitizeConfig({ leadMinutes: 5 }, sanitizeConfig({ models: ['a/b'] })).models, ['a/b'])
  // 非法类型不覆盖
  assert.deepEqual(sanitizeConfig({ models: 'x' }, sanitizeConfig({ models: ['a/b'] })).models, ['a/b'])
})

test('parseHolidayCn: 解析 holiday-cn 年份 JSON（休/班），非法输入报错', () => {
  const cn = JSON.stringify({ year: 2027, days: [
    { name: '元旦', date: '2027-01-01', isOffDay: true },
    { name: '春节', date: '2027-01-31', isOffDay: false },
    { name: '坏数据', date: 'bad', isOffDay: true },
  ] })
  const out = parseHolidayCn(cn)
  assert.deepEqual(out['2027'], { holidays: ['2027-01-01'], workdays: ['2027-01-31'] })
  assert.throws(() => parseHolidayCn('{"year":2027}'), /holiday-cn/)
  assert.deepEqual(parseHolidayCn(''), {})
})

test('holidayTable: 优先级 内置 < holidaysAuto < holidays 用户覆盖', () => {
  const cfg = sanitizeConfig({
    holidaysAuto: { 2027: { holidays: ['2027-01-01', '2027-01-02'], workdays: ['2027-01-31'] } },
    holidays: { 2027: { holidays: ['2027-05-01'], workdays: [] } },
  }, DEFAULT_CONFIG)
  const table = holidayTable(cfg)
  assert.ok(table['2026'].holidays.length > 0, '内置 2026 仍在')
  assert.deepEqual(table['2027'].holidays, ['2027-05-01'], '用户覆盖压过自动获取')
  const cfg2 = sanitizeConfig({ holidaysAuto: { 2027: { holidays: ['2027-01-01'], workdays: [] } } }, DEFAULT_CONFIG)
  assert.deepEqual(holidayTable(cfg2)['2027'].holidays, ['2027-01-01'], '自动获取生效')
  const cfg3 = sanitizeConfig({ useOfficialHolidays: false, holidaysAuto: { 2027: { holidays: ['2027-01-01'], workdays: [] } } }, DEFAULT_CONFIG)
  assert.equal(holidayTable(cfg3)['2027'], undefined, '关掉官方表时不用自动获取表')
})

test('missingHolidayYears / holidaySyncYears：12 月缺下一年提醒；11 月起开始抓下一年', () => {
  assert.deepEqual(missingHolidayYears(at('2026-12-30T10:00:00+08:00'), DEFAULT_CONFIG), [2027])
  assert.deepEqual(missingHolidayYears(at('2026-11-15T10:00:00+08:00'), DEFAULT_CONFIG), [])
  assert.deepEqual(holidaySyncYears(at('2026-11-15T10:00:00+08:00'), DEFAULT_CONFIG), [2027])
  assert.deepEqual(holidaySyncYears(at('2026-10-15T10:00:00+08:00'), DEFAULT_CONFIG), [])
  assert.deepEqual(holidaySyncYears(at('2027-03-01T10:00:00+08:00'), DEFAULT_CONFIG), [2027])
  const withAuto = sanitizeConfig({ holidaysAuto: { 2027: { holidays: ['2027-01-01'], workdays: [] } } }, DEFAULT_CONFIG)
  assert.deepEqual(missingHolidayYears(at('2026-12-30T10:00:00+08:00'), withAuto), [])
  assert.equal(holidayCoverage(at('2026-12-30T10:00:00+08:00'), withAuto), null)
  assert.ok(holidayCoverage(at('2026-12-30T10:00:00+08:00'), DEFAULT_CONFIG).includes('2027 年'))
})
