'use strict'

/**
 * 板块抢筹榜 + 题材库（竞价页「板块雷达」模块后端）
 *
 * 口径（全部公开数据 + 自算指标，不复刻开盘啦私有字段）：
 * - 行业榜：东财行业板块列表里只保留「个股 f100 二级行业」对应的 128 个板块（不重叠、可加总），
 *   避免「计算机 / 软件开发 / 横向通用软件」三级重复。
 * - 题材榜：东财概念板块，剔除指数成分 / 风格 / 昨日涨停 / 股东增减持 / 测试板块等非题材标签。
 * - 强度（0–100 整数，自算）：45%×涨幅分 + 30%×主力净占比分 + 25%×上涨家数占比，各分项截断到 0–1。
 *   不是开盘啦「当前强度」。
 * - 区间净额 / 区间成交：实时 = 今日开盘至最新累计（东财主力净额 f62 / 成交额 f6）；
 *   回放 = 所选时刻累计值 − 当日首个采样点累计值（东财板块分时资金流接口不公开，只能自己记录）。
 * - 采样：交易日 09:30–11:30、13:00–15:05 在线时每分钟记一条（.cache/sector-radar-YYYYMMDD.json），
 *   缺失的时间点不事后补算。
 * - 题材库：题材成分股 ∩ 涨停池 → 「N 个涨停」；对比上一交易日涨停池 → 「较昨 ±N」「持续火爆」。
 */

const fs = require('fs')
const path = require('path')
const {
  getPool,
  getPrevTradingPool,
  getBoardUniverse,
  getStockIndustryNames,
  getBoardMemberCodes,
  peekBoardMemberCodes,
  getMarketBreadth
} = require('./eastmoney')
const {
  marketStatus,
  beijingNow,
  dateStamp,
  hhmm,
  num,
  round,
  clamp,
  isWeekend,
  stripLevel
} = require('./util')

const CACHE_DIR = process.env.SECTOR_RADAR_DIR || path.join(__dirname, '..', '.cache')

const STRENGTH_FORMULA =
  '强度 = 45%×涨幅分 + 30%×主力净占比分 + 25%×上涨家数占比（涨幅 -3%~+9%、主力净占比 -8%~+16%、上涨占比 0~100% 线性映射后加权 ×100），自算 0–100 整数，不是开盘啦「当前强度」'

/* 题材榜「重要题材优先」排序刻度：强度看当下强弱，重要度把涨停家数、主力净额、成交体量一起纳入 */
const IMPORTANCE_FORMULA =
  '重要度 = 40%×强度分 + 25%×主力净额分 + 20%×区间成交分 + 15%×涨停家数分（强度 0–100 线性映射；主力净额 0~+40 亿、区间成交 0~+500 亿、题材涨停家数 0~10 家分别线性映射后截断到 0–1，负净额按 0 计；涨停家数取「涨停题材库」同一涨停池，未缓存成分按 0 计），自算 0–100 整数，只用于题材榜排序（重要题材优先），不是买点，也不是开盘啦任何字段'

const RADAR_NOTE =
  '板块行情来自东方财富公开板块列表；「区间净额 / 区间成交」实时为今日开盘至最新累计（主力净额 / 成交额），回放为所选时刻累计值减当日首个记录点。不复刻开盘啦「累计挂单抢筹 / 板块上下级」。'

const REPLAY_NOTE =
  '东财不公开板块分时资金流，回放只用服务器自己记录的每分钟采样（09:30–15:05 在线时每分钟一条），没有记录的时间点不事后补算。'

/* 非题材概念：指数成分 / 风格因子 / 昨日涨停类 / 财报 / 股东增减持 / 机构持仓 / 地域 / 测试板块 */
const THEME_EXCLUDE = [
  /测试|隐藏板块|盘前建板块|盘后建概念/,
  /^昨日|^最近多板$/,
  /^(深股通|沪股通|融资融券|融资增加|富时罗素|标准普尔|MSCI中国|HS300_|央视50_|上证50_|上证180_|上证380|中证500|深成500|深证100R|创业板综|创业成份|茅指数|宁组合)$/,
  /^(微盘股|微盘精选|小盘股|中盘股|大盘股|小盘成长|小盘价值|中盘成长|中盘价值|大盘成长|大盘价值|百元股|低价股|绩优股|高成长股|价值股|周期股|超跌股|反转股|趋势股|权重股|行业龙头)$/,
  /风格$/,
  /^(历史新高|历史新低|近期新高|百日新高\d*|近期复牌|题材股)$/,
  /^(红利股|红利破净股|高股息股|高ROE股|低市盈率|低市净率|高市净率|高市盈率|长期破净|破净股|破发股|破增发价股|高负债率|高融资盘|高应收账款)$/,
  /^\d{4}(年报|中报|一季报|三季报)/,
  /^(连续亏损|微利股|久不分红)$/,
  /^(疑似减持受限|减持计划|股东减持|股东增持|增持计划|股东户数增加|股东户数减少|回购计划|定增破发|定增股|定增预案|增发预案指数|增发募集指数|股权激励|举牌|股权分散|股权集中|股权转让|控制权变更|摘帽|ST股|风险提示|次新股|近期解禁|即将解禁|外资背景|转债标的|GDR|AH股|AB股|B股|REITs概念|北交所概念|科创板做市股|科创板做市商|参股新三板)$/,
  /^(QFII重仓|QFII新进|社保重仓|社保新进|基金重仓|基金减仓|基金增仓|券商重仓|券商金股|保险重仓|保险新进|信托重仓|私募重仓|私募新进|机构重仓|证金持股|大基金持股|养老金|北上重仓|密集调研|东方财富热股|游资股|量化股|专精特新)$/,
  /^(深圳特区|上海自贸|粤港自贸|湖北自贸|海南自贸|雄安新区|京津冀|长江三角|成渝特区|滨海新区|西部大开发|东北振兴)$/,
  /^(海外业务|贬值受益|IPO受益|独角兽)$/,
  /^参股(保险|券商|期货|银行|新三板)$/
]

const THEME_LIB_CAP = 20
const MEMBER_TOP = 4

function isThematicConcept(name) {
  const n = String(name || '').trim()
  if (!n) return false
  for (let i = 0; i < THEME_EXCLUDE.length; i++) {
    if (THEME_EXCLUDE[i].test(n)) return false
  }
  return true
}

/* 自算强度 0–100：涨幅 45% + 主力净占比 30% + 上涨家数占比 25% */
function strengthOf(b) {
  const src = b || {}
  /* 注意：num(null, null) 会得到 0，所以缺省判断必须在 num 之前做，否则主力净占比为空时不会回退到 净额/成交额 */
  const pctScore = clamp(((src.pct == null ? 0 : num(src.pct, 0)) + 3) / 12, 0, 1)
  let mainPct = src.mainPct == null ? null : num(src.mainPct, null)
  if (mainPct == null) {
    const flow = src.flow == null ? null : num(src.flow, null)
    const amount = src.amount == null ? null : num(src.amount, null)
    mainPct = flow != null && amount ? (flow / amount) * 100 : 0
  }
  const flowScore = clamp((mainPct + 8) / 24, 0, 1)
  const up = src.up == null ? null : num(src.up, null)
  const down = src.down == null ? null : num(src.down, null)
  const breadth = up != null && down != null && up + down > 0 ? up / (up + down) : 0.5
  const breadthScore = clamp(breadth, 0, 1)
  return Math.round(100 * (0.45 * pctScore + 0.3 * flowScore + 0.25 * breadthScore))
}

function toRadarRow(b) {
  return {
    code: b.code,
    name: b.name,
    pct: b.pct == null ? null : round(b.pct, 2),
    strength: strengthOf(b),
    flow: b.flow == null ? null : Math.round(b.flow),
    amount: b.amount == null ? null : Math.round(b.amount),
    up: b.up == null ? null : b.up,
    down: b.down == null ? null : b.down,
    mainPct: b.mainPct == null ? null : round(b.mainPct, 2),
    leadName: b.leadName || '',
    leadPct: b.leadPct == null ? null : round(b.leadPct, 2),
    ts: b.ts || null
  }
}

/* 题材榜重要度 0–100 整数：40% 强度 + 25% 主力净额 + 20% 成交额 + 15% 涨停家数 */
function importanceOf(row, limitUp) {
  const src = row || {}
  const strengthScore = clamp(num(src.strength, 0) / 100, 0, 1)
  const flowScore = clamp(num(src.flow, 0) / 4e9, 0, 1)
  const amountScore = clamp(num(src.amount, 0) / 5e10, 0, 1)
  const limitScore = clamp(num(limitUp, 0) / 10, 0, 1)
  return Math.round(100 * (0.4 * strengthScore + 0.25 * flowScore + 0.2 * amountScore + 0.15 * limitScore))
}

function compareRadarRows(a, b) {
  if (b.strength !== a.strength) return b.strength - a.strength
  const ap = num(a.pct, -999)
  const bp = num(b.pct, -999)
  if (bp !== ap) return bp - ap
  const af = num(a.flow, -1e18)
  const bf = num(b.flow, -1e18)
  if (bf !== af) return bf - af
  return String(a.name).localeCompare(String(b.name), 'zh')
}

/* 题材榜：重要度 ↓ → 涨停家数 ↓ → 强度 ↓ → 涨幅 ↓ → 净额 ↓ → 名称（行业榜仍按强度，见 compareRadarRows）
   涨停家数放在前面做同分区分：盘前资金字段为 0、强度又都一样时，涨停最多的题材仍排在前面 */
function compareThemeRows(a, b) {
  const ai = num(a.importance, -1)
  const bi = num(b.importance, -1)
  if (bi !== ai) return bi - ai
  const al = num(a.limitUp, -1)
  const bl = num(b.limitUp, -1)
  if (bl !== al) return bl - al
  return compareRadarRows(a, b)
}

/* 只保留 128 个二级行业（和个股 f100 行业名一一对应）；名单拿不到时退化为按名称去重并剔除三级行业 */
function filterIndustryBoards(boards, names) {
  const list = Array.isArray(boards) ? boards : []
  if (names && names.size >= 60) {
    const hit = list.filter((b) => b && names.has(b.name))
    if (hit.length >= 60) return hit
  }
  const seen = new Set()
  const out = []
  list.forEach((b) => {
    if (!b || !b.name || /Ⅲ/.test(b.name)) return
    const base = stripLevel(b.name)
    if (seen.has(base)) return
    seen.add(base)
    out.push(b)
  })
  return out
}

function filterThemeBoards(boards) {
  return (Array.isArray(boards) ? boards : []).filter((b) => b && b.code && isThematicConcept(b.name))
}

/* ===== 每分钟采样 + 回放 ===== */

function radarFile(stamp) {
  return path.join(CACHE_DIR, `sector-radar-${stamp}.json`)
}

function dashed(stamp) {
  const s = String(stamp || '')
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s
}

function shortDate(stamp) {
  const s = String(stamp || '')
  return s.length === 8 ? `${s.slice(4, 6)}-${s.slice(6, 8)}` : s
}

let dayState = { date: '', samples: [], dirty: false, savedAt: 0 }

function loadDay(stamp) {
  if (dayState.date === stamp) return dayState
  let samples = []
  try {
    const raw = JSON.parse(fs.readFileSync(radarFile(stamp), 'utf8'))
    if (raw && raw.date === stamp && Array.isArray(raw.samples)) {
      samples = raw.samples
        .filter(
          (s) => s && /^\d{2}:\d{2}$/.test(s.t || '') && Array.isArray(s.industry) && Array.isArray(s.theme)
        )
        .map((s) => ({ t: s.t, ts: num(s.ts, 0), industry: s.industry, theme: s.theme }))
      samples.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0))
    }
  } catch (err) {
    samples = []
  }
  dayState = { date: stamp, samples, dirty: false, savedAt: 0 }
  return dayState
}

function saveDay(force = false) {
  if (!dayState.date || !dayState.dirty) return
  const now = Date.now()
  if (!force && now - dayState.savedAt < 8000) return
  dayState.savedAt = now
  dayState.dirty = false
  const payload = { date: dayState.date, savedAt: now, count: dayState.samples.length, samples: dayState.samples }
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    const file = radarFile(dayState.date)
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(payload))
    fs.renameSync(tmp, file)
  } catch (err) {
    dayState.dirty = true
  }
}

/* 09:30–11:30 与 13:00–15:05（含收盘后 5 分钟收尾采样） */
function inSampleWindow(now) {
  if (!now || isWeekend(now)) return false
  const mins = now.getHours() * 60 + now.getMinutes()
  return (mins >= 570 && mins <= 690) || (mins >= 780 && mins <= 905)
}

/* 分钟级紧凑存储：flow / amount 存「万元」整数，回放换算回元；浮点误差远小于展示精度（万）
   第 9、10 位（下标 8、9）追加 importance / limitUp，只有题材行有；旧的 8 位采样仍可读（见 unpackReplayRow） */
function packRows(rows) {
  return rows.map((r) => [
    r.code,
    r.name,
    r.pct == null ? null : round(r.pct, 2),
    r.flow == null ? null : Math.round(r.flow / 1e4),
    r.amount == null ? null : Math.round(r.amount / 1e4),
    r.up == null ? null : r.up,
    r.down == null ? null : r.down,
    r.strength,
    r.importance == null ? null : r.importance,
    r.limitUp == null ? null : r.limitUp
  ])
}

function timelineOf(day, recording) {
  const stamps = day.samples.map((s) => s.t)
  return {
    date: dashed(day.date),
    dateLabel: shortDate(day.date),
    stamps,
    baseline: stamps.length ? stamps[0] : null,
    count: stamps.length,
    recording: !!recording,
    max: stamps.length ? stamps[stamps.length - 1] : null
  }
}

function recordSample(now, industryRows, themeRows) {
  const stamp = dateStamp(now)
  const day = loadDay(stamp)
  const inWin = inSampleWindow(now)
  if (inWin) {
    const t = hhmm(now).slice(0, 5)
    const last = day.samples[day.samples.length - 1]
    /* 只追加不覆盖历史分钟；同一分钟内多次刷新替换最后一条 */
    if (!last || last.t < t) {
      day.samples.push({ t, ts: Date.now(), industry: packRows(industryRows), theme: packRows(themeRows) })
      day.dirty = true
      saveDay()
    } else if (last.t === t) {
      day.samples[day.samples.length - 1] = {
        t,
        ts: Date.now(),
        industry: packRows(industryRows),
        theme: packRows(themeRows)
      }
      day.dirty = true
      saveDay()
    }
  }
  return timelineOf(day, inWin)
}

function unpackReplayRow(arr, baseMap, withImportance = false) {
  if (!Array.isArray(arr) || arr.length < 8) return null
  const code = arr[0]
  const name = arr[1]
  const pct = arr[2]
  const flowWan = arr[3]
  const amtWan = arr[4]
  const up = arr[5]
  const down = arr[6]
  const strength = arr[7]
  const b = baseMap.get(code)
  const flow = b && flowWan != null && b[0] != null ? (flowWan - b[0]) * 1e4 : null
  const amount = b && amtWan != null && b[1] != null ? (amtWan - b[1]) * 1e4 : null
  const row = {
    code,
    name,
    pct: pct == null ? null : round(pct, 2),
    strength: num(strength, 0),
    flow: flow == null ? null : Math.round(flow),
    amount: amount == null ? null : Math.round(amount),
    up: up == null ? null : up,
    down: down == null ? null : down,
    mainPct: null,
    leadName: '',
    leadPct: null,
    ts: null
  }
  if (!withImportance) return row
  /* 新采样直接读当时记录的重要度与涨停家数；旧的 8 位采样没有这两项，
     按当时记录的强度 + 区间净额/成交临时折算（涨停家数未知按 null 展示、折算按 0），不拿收盘数据倒推 */
  const hasStored = arr.length >= 10
  const limitUp = hasStored && arr[9] != null ? num(arr[9], null) : null
  const stored = hasStored && arr[8] != null ? num(arr[8], null) : null
  row.limitUp = limitUp
  row.importance = stored != null ? stored : importanceOf(row, limitUp)
  return row
}

/* 只读回放当日已记录的某个时间点；没有记录直接报错，不补算 */
function readRadarReplay(t, { now = beijingNow() } = {}) {
  const stamp = dateStamp(now)
  const target = String(t || '').trim()
  if (!/^\d{2}:\d{2}$/.test(target)) throw new Error('回放时间格式应为 HH:mm')
  const day = loadDay(stamp)
  const sample = day.samples.find((s) => s.t === target)
  if (!sample) {
    throw new Error(`${target} 没有采样记录（只在 09:30–15:05 在线时每分钟自动记录，不事后补算）`)
  }
  const base = day.samples[0]
  const baseInd = new Map(base.industry.map((a) => [a[0], [a[3], a[4]]]))
  const baseTheme = new Map(base.theme.map((a) => [a[0], [a[3], a[4]]]))
  const industryRows = sample.industry
    .map((a) => unpackReplayRow(a, baseInd))
    .filter(Boolean)
    .sort(compareRadarRows)
  const themeRows = sample.theme
    .map((a) => unpackReplayRow(a, baseTheme, true))
    .filter(Boolean)
    .sort(compareThemeRows)
  const partialBaseline = base.t > '09:35'
  return {
    ok: true,
    mode: 'replay',
    at: Date.now(),
    serverTime: hhmm(beijingNow()).slice(0, 8),
    tradeDate: dashed(stamp),
    tradeDateLabel: shortDate(stamp),
    replay: {
      t: target,
      baseline: base.t,
      partialBaseline,
      intervalLabel: `${base.t}–${target}`,
      pointCount: day.samples.length
    },
    tabs: {
      theme: { key: 'theme', label: '题材', count: themeRows.length, rows: themeRows },
      industry: { key: 'industry', label: '行业', count: industryRows.length, rows: industryRows }
    },
    timeline: timelineOf(day, inSampleWindow(beijingNow())),
    formula: STRENGTH_FORMULA,
    importanceFormula: IMPORTANCE_FORMULA,
    note: partialBaseline
      ? `当日首个记录点是 ${base.t}（此前服务器未在线），区间从 ${base.t} 起算，更早时段不事后补算；区间净额 / 区间成交 = ${target} 累计值 − ${base.t} 累计值，强度 / 重要度为 ${target} 当时记录值。`
      : `区间净额 / 区间成交 = ${target} 累计值 − 当日首个记录点 ${base.t} 累计值（开盘后约 1 分钟，近似全天）；强度 / 重要度为 ${target} 当时记录值，不用收盘数据倒推。`
  }
}

/* ===== 题材库 ===== */

const warmState = { running: false, done: 0, total: 0 }

async function fetchMembersLimited(concepts, concurrency = 8) {
  const queue = concepts.slice()
  let idx = 0
  const runner = async () => {
    while (idx < queue.length) {
      const c = queue[idx++]
      try {
        await getBoardMemberCodes(c.code)
      } catch (err) {
        /* 单个概念失败跳过，下一次刷新再试 */
      }
    }
  }
  const n = Math.min(concurrency, queue.length)
  await Promise.all(Array.from({ length: n }, runner))
}

function warmMissingMembers(concepts) {
  if (warmState.running || !concepts.length) return
  warmState.running = true
  warmState.total = concepts.length
  warmState.done = 0
  fetchMembersLimited(concepts, 6)
    .catch(() => null)
    .finally(() => {
      warmState.running = false
    })
}

function buildThemeRows(thematic, poolByCode, prevCodes) {
  const rows = []
  thematic.forEach((c) => {
    const codes = peekBoardMemberCodes(c.code)
    if (!codes || !codes.length) return
    let count = 0
    let prevCount = 0
    let maxBoard = 0
    const members = []
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i]
      const p = poolByCode.get(code)
      if (p) {
        const lbc = Math.max(1, num(p.lbc, 1))
        count++
        members.push({
          code,
          name: p.name || code,
          lbc,
          sealFund: num(p.sealFund, 0),
          firstSeal: num(p.firstSeal, 0)
        })
        if (lbc > maxBoard) maxBoard = lbc
      }
      if (prevCodes && prevCodes.has(code)) prevCount++
    }
    if (count < 2) return
    members.sort(
      (a, b) => b.lbc - a.lbc || b.sealFund - a.sealFund || a.firstSeal - b.firstSeal || (a.code < b.code ? -1 : 1)
    )
    const leader = members[0]
    const hasPrev = !!(prevCodes && prevCodes.size)
    const diff = hasPrev ? count - prevCount : null
    const heat = count >= 4 ? 'hot' : 'warm'
    let tag = null
    if (count >= 4 && prevCount >= 4) tag = { kind: 'fire', text: '持续火爆' }
    else if (diff != null && diff > 0) tag = { kind: 'up', text: `较昨 +${diff} ↑` }
    else if (diff != null && diff < 0) tag = { kind: 'down', text: `较昨 ${diff}` }
    else if (maxBoard >= 2) tag = { kind: 'board', text: `最高 ${maxBoard} 板` }
    rows.push({
      code: c.code,
      name: c.name,
      pct: c.pct == null ? null : round(c.pct, 2),
      strength: strengthOf(c),
      flow: c.flow == null ? null : Math.round(c.flow),
      amount: c.amount == null ? null : Math.round(c.amount),
      count,
      prevCount: hasPrev ? prevCount : null,
      diff,
      maxBoard,
      heat,
      tag,
      leader: { code: leader.code, name: leader.name, lbc: leader.lbc },
      members: members.slice(0, MEMBER_TOP).map((m) => ({ code: m.code, name: m.name, lbc: m.lbc }))
    })
  })
  rows.sort(
    (a, b) =>
      b.count - a.count ||
      num(b.diff, -99) - num(a.diff, -99) ||
      b.strength - a.strength ||
      num(b.flow, 0) - num(a.flow, 0) ||
      a.name.localeCompare(b.name, 'zh')
  )
  return rows
}

async function buildThemeLibrary({ concepts, today, todayZt }) {
  const thematic = filterThemeBoards(concepts)
  let primary = null
  let isToday = false
  if (todayZt && Array.isArray(todayZt.items) && todayZt.items.length && (todayZt.marketDate || todayZt.date) === today) {
    primary = { date: today, items: todayZt.items }
    isToday = true
  } else {
    primary = await getPrevTradingPool(today).catch(() => null)
  }
  const empty = {
    date: '',
    dateLabel: '',
    isToday: false,
    prevDate: '',
    prevDateLabel: '',
    poolCount: 0,
    rows: [],
    countByCode: {},
    progress: { cached: 0, total: thematic.length, pending: thematic.length },
    note: '涨停池暂不可用，题材库等待数据恢复。'
  }
  if (!primary || !Array.isArray(primary.items) || !primary.items.length) return empty
  const prev = await getPrevTradingPool(primary.date).catch(() => null)
  const poolByCode = new Map(primary.items.map((x) => [x.code, x]))
  const prevCodes = new Set(prev && Array.isArray(prev.items) ? prev.items.map((x) => x.code) : [])

  /* 先把当下最热的一批概念成分拉下来（首次冷启动最多等几十个概念），其余后台慢慢补 */
  const hot = []
  const rest = []
  thematic.forEach((c) => {
    if (peekBoardMemberCodes(c.code)) return
    const pct = num(c.pct, 0)
    const flow = num(c.flow, 0)
    if (pct >= 1 || flow >= 3e8) hot.push(c)
    else rest.push(c)
  })
  if (hot.length) await fetchMembersLimited(hot.slice(0, 90), 8)
  if (rest.length) warmMissingMembers(rest)

  const allRows = buildThemeRows(thematic, poolByCode, prevCodes)
  /* 全量题材的涨停家数（含 0 / 1 家，也含不上题材库榜的）：题材抢筹榜的「重要度」要按同一涨停池算，
     未缓存成分的题材不写入（未知，前端显示 --，重要度涨停分按 0） */
  const countByCode = {}
  let cachedCount = 0
  thematic.forEach((c) => {
    const codes = peekBoardMemberCodes(c.code)
    if (!codes) return
    cachedCount++
    let n = 0
    for (let i = 0; i < codes.length; i++) {
      if (poolByCode.has(codes[i])) n++
    }
    countByCode[c.code] = n
  })
  const missing = thematic.length - cachedCount
  const poolCount = primary.items.length
  const poolLabel = shortDate(primary.date)
  const prevLabel = prev && prev.date ? shortDate(prev.date) : ''
  let note
  if (isToday) {
    note = `统计今日（${poolLabel}）涨停池 ${poolCount} 家；「较昨」对比 ${prevLabel || '上一交易日'} 涨停池。`
  } else {
    note = `今日涨停池尚未出数（9:25 后逐步更新），暂统计 ${poolLabel} 涨停池 ${poolCount} 家；「较昨」对比 ${prevLabel || '上一交易日'} 涨停池。`
  }
  note +=
    ' 涨停数 = 题材成分股 ∩ 涨停池；题材取东财概念板块并剔除指数 / 风格 / 昨日涨停 / 股东增减持等非题材标签。'
  if (missing > 0) {
    note += ` 题材成分缓存补全中（${cachedCount}/${thematic.length}），补齐的概念下一轮自动进入统计。`
  }
  return {
    date: dashed(primary.date),
    dateLabel: poolLabel,
    isToday,
    prevDate: prev && prev.date ? dashed(prev.date) : '',
    prevDateLabel: prevLabel,
    poolCount,
    rows: allRows.slice(0, THEME_LIB_CAP),
    total: allRows.length,
    countByCode,
    progress: { cached: cachedCount, total: thematic.length, pending: missing },
    note
  }
}

/* ===== 实时构建 ===== */

async function buildSectorRadar({ dashboard = null, now = beijingNow(), record = true } = {}) {
  const stamp = dateStamp(now)
  const status = marketStatus(now)
  const [indRes, cnRes, namesRes, ztRes, dtRes, breadthRes] = await Promise.allSettled([
    getBoardUniverse('industry'),
    getBoardUniverse('concept'),
    getStockIndustryNames(),
    getPool(stamp, 'zt'),
    getPool(stamp, 'dt'),
    getMarketBreadth()
  ])
  const indBoards = indRes.status === 'fulfilled' && indRes.value ? indRes.value.items : []
  const cnBoards = cnRes.status === 'fulfilled' && cnRes.value ? cnRes.value.items : []
  if (!indBoards.length && !cnBoards.length) {
    const why =
      (indRes.status === 'rejected' && indRes.reason && indRes.reason.message) ||
      (cnRes.status === 'rejected' && cnRes.reason && cnRes.reason.message) ||
      '板块列表为空'
    throw new Error(`板块行情抓取失败：${why}`)
  }
  const names =
    namesRes.status === 'fulfilled' && Array.isArray(namesRes.value) ? new Set(namesRes.value) : null
  const industryRows = filterIndustryBoards(indBoards, names)
    .map(toRadarRow)
    .sort(compareRadarRows)

  const todayZt = ztRes.status === 'fulfilled' ? ztRes.value : null
  const dtPool = dtRes.status === 'fulfilled' ? dtRes.value : null
  const breadthRaw = breadthRes.status === 'fulfilled' ? breadthRes.value : null

  const idxRaw =
    dashboard && Array.isArray(dashboard.indices) && dashboard.indices.length ? dashboard.indices[0] : null
  const index = idxRaw
    ? {
        name: idxRaw.name || '上证指数',
        price: num(idxRaw.price, null),
        change: num(idxRaw.change, null),
        pct: num(idxRaw.pct, null)
      }
    : null
  const sentiment = (dashboard && dashboard.sentiment) || {}
  const ztIsToday = !!(
    todayZt &&
    Array.isArray(todayZt.items) &&
    todayZt.items.length &&
    (todayZt.marketDate || todayZt.date) === stamp
  )
  let limitUp = num(sentiment.limitUp, null)
  let limitDown = num(sentiment.limitDown, null)
  if (limitUp == null && todayZt) limitUp = ztIsToday ? todayZt.items.length : num(todayZt.total, null)
  if (limitDown == null && dtPool) {
    limitDown = Array.isArray(dtPool.items) && dtPool.items.length ? dtPool.items.length : num(dtPool.total, null)
  }
  let industryAmount = 0
  let industryFlow = 0
  industryRows.forEach((r) => {
    if (r.amount != null) industryAmount += r.amount
    if (r.flow != null) industryFlow += r.flow
  })

  const themes = await buildThemeLibrary({ concepts: cnBoards, today: stamp, todayZt })

  /* 题材行并入同一涨停池的涨停家数并算「重要度」，按重要题材优先排序（行业榜仍按强度，不变）；
     成分未缓存的题材不编数：limitUp 留 null，重要度的涨停分按 0 */
  const countByCode = themes.countByCode || {}
  const themeRows = filterThemeBoards(cnBoards)
    .map((b) => {
      const row = toRadarRow(b)
      const known = Object.prototype.hasOwnProperty.call(countByCode, b.code)
      row.limitUp = known ? countByCode[b.code] : null
      row.importance = importanceOf(row, row.limitUp)
      return row
    })
    .sort(compareThemeRows)

  /* 东财板块列表的 f124 在收盘后会变成批量重算时间（如 15:39），不能当行情时间；
     非连续交易时段不写抓取时刻，直接写数据所处阶段，避免收盘后显示“17:14”让人误以为是盘中快照 */
  const dataTime =
    status.key === 'closed'
      ? '收盘'
      : status.key === 'lunch'
        ? '11:30'
        : status.key === 'preopen' || status.key === 'auction' || status.key === 'waiting'
          ? '盘前'
          : hhmm(now).slice(0, 5)

  const timeline = record
    ? recordSample(now, industryRows, themeRows)
    : timelineOf(loadDay(stamp), inSampleWindow(now))

  return {
    ok: true,
    mode: 'live',
    at: Date.now(),
    serverTime: hhmm(beijingNow()).slice(0, 8),
    dataTime,
    marketKey: status.key,
    marketLabel: status.label,
    live: status.live,
    tradeDate: dashed(stamp),
    tradeDateLabel: shortDate(stamp),
    summary: {
      index,
      breadth: breadthRaw ? { up: breadthRaw.up, down: breadthRaw.down, flat: breadthRaw.flat } : null,
      limitUp,
      limitDown,
      industryFlow: Math.round(industryFlow),
      industryAmount: Math.round(industryAmount),
      industryCount: industryRows.length
    },
    tabs: {
      theme: { key: 'theme', label: '题材', count: themeRows.length, rows: themeRows },
      industry: { key: 'industry', label: '行业', count: industryRows.length, rows: industryRows }
    },
    themes,
    timeline,
    formula: STRENGTH_FORMULA,
    importanceFormula: IMPORTANCE_FORMULA,
    note: RADAR_NOTE
  }
}

/* 进程退出前强制落盘（测试与优雅退出用） */
function flushRadar() {
  saveDay(true)
}

module.exports = {
  strengthOf,
  importanceOf,
  isThematicConcept,
  filterIndustryBoards,
  filterThemeBoards,
  compareRadarRows,
  compareThemeRows,
  recordSample,
  timelineOf,
  readRadarReplay,
  loadDay,
  flushRadar,
  buildThemeRows,
  buildThemeLibrary,
  buildSectorRadar,
  STRENGTH_FORMULA,
  IMPORTANCE_FORMULA,
  RADAR_NOTE,
  REPLAY_NOTE,
  inSampleWindow
}
