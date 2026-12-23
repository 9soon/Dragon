'use strict'

const fs = require('fs')
const path = require('path')

const {
  getPool,
  getLatestTradingPool,
  getPrevTradingPool,
  batchQuotes,
  scanMarketLeaders,
  scanTailSurprises,
  tencentKline,
  getConstituents
} = require('./eastmoney')
const { sealMinutesFromOpen, sealTimeLabel } = require('./scoring')
const {
  limitRatioFor,
  fitDragonCandidate,
  geneScore,
  buildWeakContext,
  weakForCode
} = require('./gene')
const {
  beijingNow,
  dateStamp,
  marketStatus,
  hhmm,
  clamp,
  round,
  num,
  sleep,
  stripLevel,
  is20cmCode,
  isBseCode
} = require('./util')
const { recordAuctionPath, getAuctionPath, pathSnapshot } = require('./auction-path')
const {
  getReversalWatch,
  peekReversalWatch,
  ensureReversalWatch
} = require('./reversal-watch')
const { recordReversalSignals, peekRecAuditCache } = require('./rec-ledger')
const { buildMainline, clusterOf } = require('./mainline')
const { getClusterCatalysts, getTopNews, ensureNews, newsMeta } = require('./news')
const {
  peekPromotionCalibration,
  publicCalibration,
  calibrationSummary,
  predictOne,
  featuresOf,
  contextOf,
  bucketKeyOf,
  isTradableBoard,
  triggerProfileKeyOf,
  triggerCheckOf
} = require('./calibration')

const PROFILE_FILE = path.join(__dirname, '..', '.cache', 'dragon-profile.json')
const PROFILE_TTL = 1000 * 60 * 60 * 6
const PROFILE_DAYS = 30
const PROFILE_VERSION = 2
const PROFILE_MAX_DAYS = 120
const PROFILE_MAX_SAMPLES = 600

let profileMemory = null
let profileDiskLoaded = false
let profileBuilding = null
let profileTriedAt = 0

/* ------------------------------------------------------------------ *
 * 通用：交易规则与阶段
 * ------------------------------------------------------------------ */

function boardRuleLabel(code) {
  const ratio = limitRatioFor(code)
  if (ratio === 0.3) return '北交所 30%'
  if (ratio === 0.2) return '双创 20%'
  return '主板 10%'
}

function auctionStage(market) {
  if (market.key === 'auction') {
    if (market.mins < 9 * 60 + 20) {
      return {
        key: 'trial',
        label: '试撮阶段',
        active: true,
        cancellable: true,
        final: false,
        note: '9:15–9:20 允许撤单，价格与匹配量都可能变化，只做观察。'
      }
    }
    return {
      key: 'locked',
      label: '不可撤单',
      active: true,
      cancellable: false,
      final: false,
      note: '9:20–9:25 不可撤单，竞价数据参考价值最高，但仍需开盘承接确认。'
    }
  }
  if (market.key === 'waiting') {
    return {
      key: 'final',
      label: '竞价定稿',
      active: true,
      cancellable: false,
      final: true,
      note: '9:25 竞价已定稿。高开只是起点，9:30 后的承接才决定是否参与。'
    }
  }
  if (market.key === 'preopen') {
    return {
      key: 'preopen',
      label: '等待竞价',
      active: false,
      cancellable: true,
      final: false,
      note: '尚未到 9:15。先看昨日主线与老龙头画像，竞价开始后再看真实资金态度。'
    }
  }
  if (market.key === 'morning' || market.key === 'afternoon') {
    return {
      key: 'intraday',
      label: '盘中实时',
      active: true,
      cancellable: false,
      final: false,
      intraday: true,
      note: '盘中抓板看实时封板与近板强度，不做竞价撤单那套推演；封板确认只认买一贴在涨停价。'
    }
  }
  if (market.key === 'lunch') {
    return {
      key: 'intraday',
      label: '午间冻结',
      active: true,
      cancellable: false,
      final: false,
      intraday: true,
      frozen: true,
      note: '午间行情冻结，排名沿用上午收盘；13:00 后继续刷新，不在冻结时段做新决策。'
    }
  }
  return {
    key: 'off',
    label: '非交易时段',
    active: false,
    cancellable: true,
    final: false,
    note: '当前不在交易时段。竞价抓强只在 9:15–9:30 计算，盘中抓板只在 9:30–15:00 计算，其余时间不做事后拟合。'
  }
}

function phaseFactor(phaseKey) {
  if (phaseKey === 'ice') return 0.55
  if (phaseKey === 'ebb') return 0.72
  if (phaseKey === 'mixed') return 0.86
  if (phaseKey === 'repair' || phaseKey === 'feast') return 1
  return 0.9
}

function sectorPriorScore(sector) {
  if (!sector) return 25
  if (sector.dataReady) return 100
  if (sector.group === 'main') return 78
  if (sector.group === 'new') return 52
  return 28
}

/* ------------------------------------------------------------------ *
 * 老龙头画像
 * ------------------------------------------------------------------ */

function loadProfileDisk() {
  if (profileDiskLoaded) return profileMemory
  profileDiskLoaded = true
  try {
    const raw = fs.readFileSync(PROFILE_FILE, 'utf8')
    const data = JSON.parse(raw)
    if (data && data.ok && data.builtAt) profileMemory = data
  } catch (err) {
    /* 首次运行没有画像缓存 */
  }
  return profileMemory
}

function peekDragonProfile() {
  return profileMemory || loadProfileDisk()
}

function saveProfile(profile) {
  profileMemory = profile
  try {
    fs.mkdirSync(path.dirname(PROFILE_FILE), { recursive: true })
    fs.writeFileSync(PROFILE_FILE, JSON.stringify(profile), 'utf8')
  } catch (err) {
    /* 画像缓存写入失败不影响本次统计 */
  }
}

function normalizeDateLabel(stamp) {
  if (!stamp || stamp.length !== 8) return ''
  const m = Number(stamp.slice(4, 6))
  const d = Number(stamp.slice(6, 8))
  return `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function bucketStats(samples, key, defs) {
  return defs.map((def) => {
    const list = samples.filter((s) => {
      const v = key(s)
      return v != null && v >= def.min && v <= def.max
    })
    const gaps = list.filter((x) => x.gap != null).map((x) => x.gap)
    const avgGap = gaps.length ? round(gaps.reduce((a, b) => a + b, 0) / gaps.length, 2) : null
    const continued = list.filter((x) => x.nextLimitUp).length
    return {
      key: def.key,
      label: def.label,
      min: def.min,
      max: def.max,
      samples: list.length,
      continued,
      rate: list.length ? round((continued / list.length) * 100, 0) : null,
      avgGap,
      gapSamples: gaps.length
    }
  })
}

const BUCKET_DEFS = {
  height: [
    { key: 'h3', label: '3 板', min: 3, max: 3 },
    { key: 'h4', label: '4 板', min: 4, max: 4 },
    { key: 'h5', label: '5 板+', min: 5, max: 99 }
  ],
  sealTime: [
    { key: 't1', label: '≤ 09:45', min: 0, max: 15 },
    { key: 't2', label: '09:46–10:30', min: 16, max: 60 },
    { key: 't3', label: '10:31–13:30', min: 61, max: 150 },
    { key: 't4', label: '13:30 后', min: 151, max: 999 }
  ],
  sealRatio: [
    { key: 's1', label: '< 0.5%', min: 0, max: 0.4999 },
    { key: 's2', label: '0.5%–1%', min: 0.5, max: 0.9999 },
    { key: 's3', label: '1%–2%', min: 1, max: 1.9999 },
    { key: 's4', label: '≥ 2%', min: 2, max: 999 }
  ],
  turnover: [
    { key: 'v1', label: '< 3%', min: 0, max: 2.9999 },
    { key: 'v2', label: '3%–10%', min: 3, max: 10 },
    { key: 'v3', label: '10%–20%', min: 10.0001, max: 20 },
    { key: 'v4', label: '> 20%', min: 20.0001, max: 999 }
  ],
  floatCap: [
    { key: 'c1', label: '< 50 亿', min: 0, max: 49.9999 },
    { key: 'c2', label: '50–150 亿', min: 50, max: 150 },
    { key: 'c3', label: '150–300 亿', min: 150.0001, max: 300 },
    { key: 'c4', label: '> 300 亿', min: 300.0001, max: 99999 }
  ],
  sectorCount: [
    { key: 'n1', label: '2 家', min: 2, max: 2 },
    { key: 'n2', label: '3–4 家', min: 3, max: 4 },
    { key: 'n3', label: '5 家+', min: 5, max: 99 }
  ]
}

function groupBySector(items) {
  const map = new Map()
  for (const s of items || []) {
    const key = s.sector || '未分类'
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(s)
  }
  return map
}

function sealRatioOf(s) {
  return s.floatCap > 0 ? (s.sealFund / s.floatCap) * 100 : 0
}

async function buildProfileData({ days = PROFILE_DAYS, latestDate = null } = {}) {
  const now = beijingNow()
  let latest = null
  if (latestDate) {
    const p = await getPool(latestDate, 'zt')
    if (p.items.length) latest = p
  }
  if (!latest) latest = await getLatestTradingPool(dateStamp(now))
  if (!latest || !latest.items.length) {
    throw new Error('没有可用的涨停池，无法建立老龙头样本')
  }

  const pools = []
  let cursor = latest
  for (let i = 0; i < days; i++) {
    if (!cursor || !cursor.items.length) break
    pools.unshift({ date: cursor.date, items: cursor.items })
    if (i === days - 1) break
    cursor = await getPrevTradingPool(cursor.date)
  }
  if (pools.length < 2) {
    throw new Error('历史涨停池不足，至少需要两个交易日')
  }

  const samples = []
  for (let i = 0; i < pools.length - 1; i++) {
    const day = pools[i]
    const next = pools[i + 1]
    const prev = i > 0 ? pools[i - 1] : null
    const groups = groupBySector(day.items)
    const prevGroups = prev ? groupBySector(prev.items) : null
    const nextMap = new Map(next.items.map((s) => [s.code, s]))
    for (const [sectorName, stocks] of groups) {
      if (stocks.length < 2) continue
      const sorted = stocks
        .slice()
        .sort(
          (a, b) =>
            b.lbc - a.lbc ||
            (a.firstSeal || 999999) - (b.firstSeal || 999999) ||
            b.sealFund - a.sealFund
        )
      const leader = sorted[0]
      if (!leader || leader.lbc < 3) continue
      const nextStock = nextMap.get(leader.code) || null
      samples.push({
        date: day.date,
        nextDate: next.date,
        code: leader.code,
        secid: leader.secid,
        name: leader.name,
        sector: sectorName,
        lbc: leader.lbc,
        firstSeal: leader.firstSeal,
        sealMinutes: sealMinutesFromOpen(leader.firstSeal),
        sealRatio: round(sealRatioOf(leader), 2),
        turnover: round(leader.turnover, 2),
        floatCapYi: round(leader.floatCap / 1e8, 1),
        blowCount: leader.blowCount,
        sectorCount: stocks.length,
        sectorPrevCount: prevGroups ? (prevGroups.get(sectorName) || []).length : null,
        nextLimitUp: !!nextStock,
        nextLbc: nextStock ? nextStock.lbc : null,
        gap: null
      })
    }
  }

  if (!samples.length) {
    throw new Error('历史样本中没有形成 3 板以上的板块龙头')
  }

  const unique = new Map()
  for (const s of samples) unique.set(s.secid, s)
  const klineTargets = Array.from(unique.values()).slice(-48)
  for (let i = 0; i < klineTargets.length; i += 4) {
    const part = klineTargets.slice(i, i + 4)
    const results = await Promise.allSettled(part.map((s) => tencentKline(s.secid, 220)))
    results.forEach((res, idx) => {
      if (res.status !== 'fulfilled' || !res.value.length) return
      const target = part[idx]
      const rows = res.value
      const rowIdx = rows.findIndex((r) => r.date === target.date)
      if (rowIdx < 0 || rowIdx >= rows.length - 1) return
      const close = rows[rowIdx].close
      const next = rows[rowIdx + 1]
      if (!close || !next.open) return
      for (const s of samples) {
        if (s.code !== target.code || s.date !== target.date) continue
        s.gap = round(((next.open / close - 1) * 100), 2)
        s.nextRet = round(((next.close / close - 1) * 100), 2)
      }
    })
    if (i + 4 < klineTargets.length) await sleep(80)
  }

  const previous = loadProfileDisk()
  const freshMap = new Map(samples.map((s) => [`${s.code}|${s.date}`, s]))
  let carriedSamples = 0
  if (previous && previous.version === PROFILE_VERSION && Array.isArray(previous.rawSamples)) {
    for (const s of previous.rawSamples) {
      const key = `${s.code}|${s.date}`
      if (!freshMap.has(key)) {
        freshMap.set(key, s)
        carriedSamples++
      }
    }
  }
  let merged = Array.from(freshMap.values()).sort(
    (a, b) => b.date.localeCompare(a.date) || b.lbc - a.lbc
  )
  const allDates = Array.from(new Set(merged.map((s) => s.date))).sort().reverse()
  const allowedDates = new Set(allDates.slice(0, PROFILE_MAX_DAYS))
  merged = merged.filter((s) => allowedDates.has(s.date)).slice(0, PROFILE_MAX_SAMPLES)
  const mergedDates = Array.from(new Set(merged.map((s) => s.date))).sort()
  const mergedCodes = new Set(merged.map((s) => s.code))

  const continued = merged.filter((s) => s.nextLimitUp).length
  const gaps = merged.filter((s) => s.gap != null).map((s) => s.gap)
  const sortedGaps = gaps.slice().sort((a, b) => a - b)
  const medianGap = sortedGaps.length
    ? sortedGaps[Math.floor(sortedGaps.length / 2)]
    : null

  const buckets = {
    height: bucketStats(merged, (s) => s.lbc, BUCKET_DEFS.height),
    sealTime: bucketStats(merged, (s) => s.sealMinutes, BUCKET_DEFS.sealTime),
    sealRatio: bucketStats(merged, (s) => s.sealRatio, BUCKET_DEFS.sealRatio),
    turnover: bucketStats(merged, (s) => s.turnover, BUCKET_DEFS.turnover),
    floatCap: bucketStats(merged, (s) => s.floatCapYi, BUCKET_DEFS.floatCap),
    sectorCount: bucketStats(merged, (s) => s.sectorCount, BUCKET_DEFS.sectorCount)
  }

  return {
    ok: true,
    version: PROFILE_VERSION,
    builtAt: new Date().toISOString(),
    latestDate: latest.date,
    days: pools.length,
    coverageDays: mergedDates.length,
    fromDate: mergedDates[0],
    toDate: mergedDates[mergedDates.length - 1],
    sampleStocks: mergedCodes.size,
    samples: merged.length,
    freshSamples: samples.length,
    carriedSamples,
    stats: {
      continued,
      continuedRate: merged.length ? round((continued / merged.length) * 100, 0) : null,
      gapSamples: gaps.length,
      gapWinRate: gaps.length
        ? round((gaps.filter((g) => g > 0).length / gaps.length) * 100, 0)
        : null,
      avgGap: gaps.length ? round(gaps.reduce((a, b) => a + b, 0) / gaps.length, 2) : null,
      medianGap
    },
    buckets,
    recentSamples: merged.slice(0, 12).map((s) => ({
      date: s.date,
      name: s.name,
      sector: s.sector,
      lbc: s.lbc,
      sealTime: sealTimeLabel(s.firstSeal),
      sealRatio: s.sealRatio,
      turnover: s.turnover,
      nextLimitUp: !!s.nextLimitUp,
      gap: s.gap
    })),
    rawSamples: merged,
    rules: {
      title: '高位龙头严格画像',
      items: [
        { key: 'height', label: '连板高度', ideal: '3–5 板', note: '5 板以上只做情绪观察，不默认接力' },
        { key: 'sealTime', label: '首封时间', ideal: '≤ 10:00', note: '越早封板，主动性越强' },
        { key: 'sealRatio', label: '封单 / 流通', ideal: '≥ 1%', note: '低于 0.5% 视为封单偏薄' },
        { key: 'turnover', label: '换手', ideal: '3%–20%', note: '过低没分歧，过高易兑现' },
        { key: 'floatCap', label: '流通市值', ideal: '50–300 亿', note: '太小易被操控，太大难持续' },
        { key: 'sectorCount', label: '板块涨停家数', ideal: '≥ 3 家', note: '孤零零一只不构成龙头' }
      ]
    },
    notes: [
      '样本只统计“板块内 3 板以上领涨股”，按每个龙头日计一次，不是独立个股数。',
      '延续率 = 样本次日继续涨停的比例；这是样本统计，不是预测准确率，也不是收益承诺。',
      '隔夜溢价 = 次日开盘相对样本日收盘的涨跌幅；跳空与滑点会显著改变实盘结果。',
      '东方财富涨停池仅能回溯最近约 15 个交易日；本地会把每次成功构建的样本累加保留，最多 120 个交易日 / 600 条，样本会随每日运行逐步变厚。',
      '样本量有限时使用原始计数，不做参数寻优；不要拿小样本统计替代交易纪律。'
    ]
  }
}

async function getDragonProfile({ days = PROFILE_DAYS, force = false, latestDate = null } = {}) {
  const cached = peekDragonProfile()
  const fresh =
    cached &&
    cached.version === PROFILE_VERSION &&
    cached.builtAt &&
    Date.now() - Date.parse(cached.builtAt) < PROFILE_TTL &&
    (!latestDate || cached.latestDate === latestDate)
  if (fresh && !force) return cached
  if (profileBuilding) return profileBuilding
  profileTriedAt = Date.now()
  profileBuilding = (async () => {
    try {
      const data = await buildProfileData({ days, latestDate })
      saveProfile(data)
      return data
    } catch (err) {
      if (cached) return { ...cached, stale: true, error: err.message }
      throw err
    } finally {
      profileBuilding = null
    }
  })()
  return profileBuilding
}

function warmDragonProfile(latestDate = null) {
  const cached = peekDragonProfile()
  const fresh =
    cached &&
    cached.version === PROFILE_VERSION &&
    Date.now() - Date.parse(cached.builtAt) < PROFILE_TTL &&
    (!latestDate || cached.latestDate === latestDate)
  if (fresh || profileBuilding) return
  if (Date.now() - profileTriedAt < 1000 * 60 * 2) return
  getDragonProfile({ latestDate }).catch((err) => {
    console.error('[profile]', err && err.message)
  })
}

function profileSummary(profile) {
  if (!profile) return null
  return {
    ok: !!profile.ok,
    builtAt: profile.builtAt,
    latestDate: profile.latestDate,
    days: profile.days,
    coverageDays: profile.coverageDays,
    fromDate: profile.fromDate,
    toDate: profile.toDate,
    sampleStocks: profile.sampleStocks,
    samples: profile.samples,
    freshSamples: profile.freshSamples,
    carriedSamples: profile.carriedSamples,
    stats: profile.stats,
    stale: !!profile.stale
  }
}

/* 画像匹配与弱转强已统一到 gene.js，edge.js 只保留编排逻辑 */

/* ------------------------------------------------------------------ *
 * 盘前竞价
 * ------------------------------------------------------------------ */

function auctionPctScore(pct) {
  if (pct == null) return 0
  if (pct >= 4 && pct <= 5) return 100
  if (pct > 5 && pct <= 7) return 100 - (pct - 5) * 8
  if (pct >= 2 && pct < 4) return 80 + (pct - 2) * 10
  if (pct > 7 && pct <= 9) return Math.max(35, 84 - (pct - 7) * 22)
  if (pct > 9) return Math.max(10, 40 - (pct - 9) * 15)
  if (pct >= 0) return 52 + pct * 14
  if (pct >= -3) return Math.max(10, 48 + pct * 12)
  return 5
}

function auctionAmountScore(amount, ratioPct) {
  if (amount == null) return 0
  let abs
  if (amount >= 1e8) abs = 100
  else if (amount >= 5e7) abs = 92
  else if (amount >= 2e7) abs = 82
  else if (amount >= 1e7) abs = 72
  else if (amount >= 5e6) abs = 60
  else if (amount >= 2e6) abs = 48
  else abs = 30
  if (ratioPct == null) return Math.min(85, abs)
  let ratio
  if (ratioPct >= 10) ratio = 100
  else if (ratioPct >= 5) ratio = 86
  else if (ratioPct >= 3) ratio = 72
  else if (ratioPct >= 1.5) ratio = 56
  else if (ratioPct >= 0.8) ratio = 42
  else ratio = 24
  return abs * 0.55 + ratio * 0.45
}

function priorSealScore(stock) {
  const minutes = sealMinutesFromOpen(stock.firstSeal)
  let timeScore
  if (minutes <= 15) timeScore = 100
  else if (minutes <= 60) timeScore = 86
  else if (minutes <= 120) timeScore = 68
  else if (minutes <= 180) timeScore = 52
  else timeScore = 34
  const ratioScore = clamp((num(stock.sealRatio, 0) / 2) * 100, 0, 100)
  const blowPenalty = Math.min(30, num(stock.blowCount, 0) * 8)
  return clamp(timeScore * 0.62 + ratioScore * 0.38 - blowPenalty, 0, 100)
}

function auctionLabel(status, stageKey) {
  if (status === 'confirm') {
    if (stageKey === 'intraday') return '封板确认'
    if (stageKey === 'locked') return '竞价确认'
    if (stageKey === 'final') return '竞价强势'
    return '仅观察'
  }
  if (status === 'watch') return stageKey === 'intraday' ? '临板 / 跟踪' : '观察'
  return '剔除'
}

/* ------------------------------------------------------------------ *
 * 节点票模型
 * 借鉴公开短线与量化资料里较稳定的四类结构因子：
 *   情绪周期（冰点/退潮/混沌/修复/主升）、空间板与卡位、弱转强、流通市值与连板高度。
 * 这些是排序与过滤因子，不是胜率模型；高位空间板同样可能次日补跌。
 * ------------------------------------------------------------------ */

const NODE_PHASE = { ice: 20, ebb: 36, mixed: 56, repair: 74, feast: 88 }

function sentimentFitOf(sentiment) {
  const s = sentiment || {}
  const key = s.phaseKey || 'mixed'
  let fit = NODE_PHASE[key] != null ? NODE_PHASE[key] : 55
  const signal = s.signal || {}
  if (signal.attack) fit += 5
  if (signal.defense) fit -= 10
  const premium = s.premium && s.premium.avg != null ? num(s.premium.avg, 0) : null
  if (premium != null) fit += premium >= 2 ? 4 : premium >= 0 ? 2 : -6
  const promote =
    s.promotion && s.promotion.overall ? num(s.promotion.overall.rate, null) : null
  if (promote != null) {
    fit += promote >= 50 ? 4 : promote >= 35 ? 2 : promote < 25 ? -6 : 0
  }
  const blowRate = num(s.blowRate, null)
  if (blowRate != null) fit += blowRate <= 18 ? 3 : blowRate >= 40 ? -6 : 0
  return Math.round(clamp(fit, 5, 98))
}

/* 公开研究里短线龙头多集中在中小流通盘；过大弹性弱，过小操控与流动性风险高 */
function capFitOf(capYi) {
  if (!(capYi > 0)) return 50
  if (capYi < 20) return 55
  if (capYi < 30) return 75
  if (capYi < 50) return 92
  if (capYi <= 120) return 100
  if (capYi <= 200) return 88
  if (capYi <= 350) return 70
  if (capYi <= 600) return 52
  return 38
}

/* 连板高度要相对“市场空间板”看：离顶 1 板的卡位价值高，离顶 3 板以上只是跟随 */
function heightFitOf(lbc, maxBoard) {
  const h = num(lbc, 0)
  const max = Math.max(1, num(maxBoard, 0))
  if (h <= 0) return 30
  if (max <= 2) return h >= 2 ? 64 : 50
  if (h >= max) return h <= 4 ? 100 : h === 5 ? 86 : 60
  const gap = max - h
  if (gap === 1) return h >= 3 ? 94 : 78
  if (gap === 2) return h >= 2 ? 72 : 56
  return h >= 2 ? 52 : 40
}

function nodeModelOf(stock, sector, sentiment) {
  const s = stock || {}
  const lbc = num(s.lbc, 0)
  const maxBoard = Math.max(1, num(sentiment && sentiment.maxBoard, 0))
  const phaseKey = (sentiment && sentiment.phaseKey) || 'mixed'
  const signal = (sentiment && sentiment.signal) || {}
  const premium =
    sentiment && sentiment.premium && sentiment.premium.avg != null
      ? num(sentiment.premium.avg, 0)
      : null
  const promote =
    sentiment && sentiment.promotion && sentiment.promotion.overall
      ? num(sentiment.promotion.overall.rate, null)
      : null
  const blowRate = num(sentiment && sentiment.blowRate, null)
  const capYi = num(s.floatCap, 0) / 1e8
  const blow = num(s.blowCount, 0)
  const turnover = num(s.turnover, 0)
  const sealRatio = num(s.sealRatio, 0)
  const minutes = sealMinutesFromOpen(s.firstSeal)
  const weakKind = s.weak && s.weak.kind ? s.weak.kind : ''
  const weakLabel = s.weak && s.weak.label ? s.weak.label : ''
  const sectorMax = num(sector && sector.maxBoard, 0)
  const isLeader = !!(sector && sector.leader && sector.leader.code === s.code)
  const sectorTop = sectorMax > 0 && lbc >= sectorMax
  const gap = Math.max(0, maxBoard - lbc)

  const sentimentFit = sentimentFitOf(sentiment)
  const capFit = capFitOf(capYi)
  const heightFit = heightFitOf(lbc, maxBoard)

  let score = 44
  let role = 'follower'
  let label = '低位跟随'
  const why = []
  const risks = []

  if (maxBoard <= 1) {
    score = lbc >= 1 ? 52 : 40
    label = lbc >= 1 ? '首板节点' : '无高度'
    role = 'fresh'
  } else if (maxBoard === 2) {
    if (lbc >= 2) {
      score = 62
      label = '二板节点'
      role = 'ladder'
      why.push('市场高度仅 2 板，二板就是空间节点')
    } else {
      score = 46
      label = '首板跟随'
      role = 'fresh'
    }
  } else if (lbc >= maxBoard) {
    score = 88
    label = '空间板'
    role = 'space'
    why.push(`市场最高 ${maxBoard} 板，处在空间高度`)
  } else if (gap === 1 && lbc >= 3) {
    score = 78
    label = '卡位节点'
    role = 'pivot'
    why.push(`距空间板 ${gap} 板，龙头分歧时的第一卡位`)
  } else if (gap === 1) {
    score = 66
    label = '次高节点'
    role = 'pivot'
    why.push(`距空间板 ${gap} 板，二板梯队冲板`)
  } else if (gap === 2 && lbc >= 2) {
    score = 56
    label = '梯队节点'
    role = 'ladder'
    why.push(`距空间板 ${gap} 板，属于中位梯队`)
  } else {
    const cleanSeal =
      blow === 0 && sealRatio >= 1.5 && turnover <= 20 && minutes <= 60 && lbc >= 2
    if (cleanSeal) {
      score = 52
      label = '补涨节点'
      role = 'ladder'
      why.push('空间板之外的低位强封核心，走补涨 / 接力')
    } else {
      score = 44
      label = '梯队跟随'
      role = 'follower'
      why.push(`距空间板 ${gap} 板，节点地位弱`)
    }
  }

  if (weakKind === 'downReversal' || weakKind === 'blowReversal' || weakKind === 'lame') {
    score = Math.max(score, weakKind === 'lame' ? 72 : 82)
    label = '转势板'
    role = 'reversal'
    why.unshift(`${weakLabel}，具备情绪修复的转势属性`)
  }

  if (role === 'space' && (phaseKey === 'repair' || phaseKey === 'feast')) {
    label = '破局龙'
    role = 'breaker'
    why.push(`${phaseKey === 'feast' ? '主升发酵' : '修复'}期空间板，负责打开高度`)
    if (signal.attack) score += 4
  }

  let env = 0
  if (phaseKey === 'feast') env += 5
  else if (phaseKey === 'repair') env += 3
  else if (phaseKey === 'ebb') env -= 8
  else if (phaseKey === 'ice') env -= 12
  if (signal.attack) env += 3
  if (signal.defense) env -= 5
  if (premium != null) env += premium >= 2 ? 2 : premium < 0 ? -4 : 0
  if (promote != null) env += promote >= 50 ? 2 : promote < 30 ? -4 : 0
  if (blowRate != null && blowRate >= 40) env -= 4
  env = Math.max(-18, Math.min(10, env))
  score += env

  let quality = 0
  if (blow > 0) quality -= Math.min(12, blow * 2)
  if (turnover > 30) quality -= 8
  else if (turnover > 20) quality -= 4
  if (sealRatio > 0 && sealRatio < 1) quality -= 5
  if (minutes > 120) quality -= 3
  if (isLeader) score += 2
  if (sector && sector.dataReady) score += 2

  score = Math.round(clamp(score + quality, 0, 100))

  const dirty = blow >= 3 || turnover >= 35
  let tone = 'ok'
  if (role === 'breaker' || role === 'space') tone = 'hot'
  if (role === 'follower' || role === 'fresh') tone = 'dim'
  if (dirty) {
    if (role !== 'follower' && role !== 'fresh') tone = 'risk'
    if (role === 'breaker' || role === 'space') label = '高位空间板'
  }
  if (role === 'reversal') tone = dirty ? 'risk' : 'hot'

  if (dirty) {
    risks.push(
      role === 'follower'
        ? `炸板 ${blow} 次 / 换手 ${round(turnover, 1)}%，封板质量打折`
        : `${label}但炸板 ${blow} 次 / 换手 ${round(turnover, 1)}%，只验证不接力`
    )
  }
  if (lbc >= 5) risks.push('高位节点，次日分歧波动放大')
  if (turnover > 0 && turnover < 3) risks.push('换手偏低，缺少分歧换手')
  if (!sector) risks.push('板块缺失，节点缺少共振')
  else if (!sector.dataReady) risks.push('板块三关未过，节点只能观察')
  if (role === 'follower') risks.push('不是空间 / 卡位节点，只是梯队跟随')
  if (signal.defense) risks.push('市场防守窗口，节点票也容易补跌')

  const summary =
    `${label} ${score} 分：空间 ${maxBoard} 板 · ` +
    `${gap === 0 ? '处在最高板' : `距顶 ${gap} 板`} · ` +
    `情绪适配 ${sentimentFit} / 高度适配 ${heightFit} / 市值适配 ${capFit}`

  return {
    score,
    label,
    role,
    tone,
    gap,
    maxBoard,
    sentimentFit,
    capFit,
    heightFit,
    env,
    quality,
    capYi: round(capYi, 1),
    weakKind,
    dirty,
    summary,
    why: why.slice(0, 3),
    risks: Array.from(new Set(risks)).slice(0, 3)
  }
}

function buildNodeBoard(sentiment) {
  const s = sentiment || {}
  const tier = s.tierCounts || {}
  const maxBoard = num(s.maxBoard, 0)
  const phaseKey = s.phaseKey || 'mixed'
  const signal = s.signal || {}
  const premium = s.premium && s.premium.avg != null ? num(s.premium.avg, 0) : null
  const promote =
    s.promotion && s.promotion.overall ? num(s.promotion.overall.rate, null) : null
  const blowRate = num(s.blowRate, null)
  const sentimentFit = sentimentFitOf(s)
  let hint
  if (phaseKey === 'ice') hint = '冰点期不接空间板，等首个转势板确认'
  else if (signal.defense) hint = `防守窗口，节点票也只观察；当前空间 ${maxBoard} 板`
  else if (maxBoard >= 3) {
    hint = `空间板 ${maxBoard} 板；卡位看 ${maxBoard - 1} 板，转势看弱转强回封`
  } else hint = '没有明显空间节点，只做低位确认'
  return {
    maxBoard,
    first: num(tier.first, 0),
    mid: num(tier.mid, 0),
    high: num(tier.high, 0),
    phaseKey,
    phaseLabel: s.phase && s.phase.label ? s.phase.label : '',
    signalLabel: signal.label || '',
    premium,
    promote,
    blowRate,
    sentimentFit,
    hint
  }
}

/* ------------------------------------------------------------------ *
 * 复盘作战室：今日短线拆解、前排过滤、明日晋级估算、能不能出手
 * 晋级概率是启发式估算：用今日实测晋级率做平滑先验，再按节点、封板、
 * 板块、高度、拥挤度修正；不是回测胜率，也不保证次日涨停。
 * ------------------------------------------------------------------ */

const PROMO_PRIORS = {
  first: { rate: 26, k: 14 },
  continuation: { rate: 40, k: 14 }
}

function smoothPromotionRate(block, priorPct, k) {
  const total = num(block && block.total, 0)
  const promoted = num(block && block.promoted, 0)
  const prior = priorPct / 100
  return round(((promoted + prior * k) / (total + k)) * 100, 1)
}

function sealProfileOf(stock) {
  const s = stock || {}
  const floatCap = num(s.floatCap, 0)
  const sealRatio =
    s.sealRatio != null
      ? num(s.sealRatio, 0)
      : floatCap > 0
        ? (num(s.sealFund, 0) / floatCap) * 100
        : 0
  const minutes = sealMinutesFromOpen(s.firstSeal)
  let timeScore
  if (minutes <= 15) timeScore = 100
  else if (minutes <= 60) timeScore = 86
  else if (minutes <= 120) timeScore = 68
  else if (minutes <= 180) timeScore = 52
  else timeScore = 34
  const ratioScore = clamp((sealRatio / 2) * 100, 0, 100)
  const blowPenalty = Math.min(35, num(s.blowCount, 0) * 6)
  return {
    score: Math.round(clamp(timeScore * 0.62 + ratioScore * 0.38 - blowPenalty, 0, 100)),
    sealRatio: round(sealRatio, 2),
    minutes,
    timeScore,
    ratioScore,
    late: minutes > 120,
    veryLate: minutes > 180,
    thin: sealRatio > 0 && sealRatio < 0.8
  }
}

/* ------------------------------------------------------------------ *
 * 三板组 / 核按钮风险
 * 短线话术里的“三板组 / 三哥”不是“同高度的三板”：
 * 是一批专做小盘冷门票的资金，用一字 / T 字缩量加速做到 3–4 板，
 * 封单极大、换手极小，然后在 3–4 板竞价或早盘撤掉封单往下砸（核按钮），
 * 常见天地板 / A 杀。识别重点是“小流通 + 一字加速 + 无主线 + 从未分歧”，
 * 与同高度家数无关。这里只输出风险分；高风险不进前排与预警，只留观察。
 * ------------------------------------------------------------------ */
function nuclearRiskOf({ stock, sector, board, seal, sameHeight }) {
  const s = stock || {}
  const b = num(board, 0)
  if (b < 3) return { score: 0, level: 'low', reasons: [], short: '', board: b }
  const capYi = num(s.floatCap, 0) / 1e8
  const turnover = num(s.turnover, 0)
  const sealRatio =
    seal && seal.sealRatio != null ? num(seal.sealRatio, 0) : num(s.sealRatio, 0)
  const minutes =
    seal && seal.minutes != null ? num(seal.minutes, 0) : sealMinutesFromOpen(s.firstSeal)
  const blow = num(s.blowCount, 0)
  const sectorReady = !!(sector && sector.dataReady)
  const gates = num(sector && sector.gatesPassed, 0)
  const heat = num(sector && sector.heat, 0)
  const todayCount = num(sector && sector.todayCount, 0)
  const reasons = []
  let score = b === 4 ? 12 : b === 3 ? 8 : 4

  if (capYi > 0 && capYi <= 15) {
    score += 20
    reasons.push(`流通 ${round(capYi, 1)} 亿，小盘容易被控盘`)
  } else if (capYi > 0 && capYi <= 30) {
    score += 14
    reasons.push(`流通 ${round(capYi, 1)} 亿，小盘容易被控盘`)
  } else if (capYi > 0 && capYi <= 40) {
    score += 8
  }
  if (turnover > 0 && turnover <= 2) {
    score += 18
    reasons.push(`换手 ${round(turnover, 1)}%，一字/T 字加速，从未分歧`)
  } else if (turnover > 0 && turnover <= 3.5) {
    score += 12
    reasons.push(`换手 ${round(turnover, 1)}%，缩量加速`)
  } else if (turnover > 0 && turnover <= 5) {
    score += 6
  }
  if (capYi > 0 && capYi <= 40 && turnover > 0 && turnover <= 5) {
    reasons.push(`小盘缩量：${round(capYi, 1)} 亿 / 换手 ${round(turnover, 1)}%`)
  }
  if (minutes > 0 && minutes <= 5) {
    score += 8
    reasons.push(`开盘 ${sealTimeLabel(s.firstSeal)} 即封，典型一字/T 字`)
  } else if (minutes > 0 && minutes <= 15) {
    score += 5
  }
  if (sealRatio >= 5) {
    score += 12
    reasons.push(`封单占流通 ${round(sealRatio, 1)}%，超大封单有诱多可能`)
  } else if (sealRatio >= 3) {
    score += 8
    reasons.push(`封单占流通 ${round(sealRatio, 1)}%，封单偏大`)
  } else if (sealRatio >= 1.5) {
    score += 4
  }
  if (blow === 0 && turnover > 0 && turnover <= 5) score += 6
  if (!sector) {
    score += 12
    reasons.push('无板块归属，冷门孤票')
  } else if (todayCount <= 1) {
    score += 10
    reasons.push(`板块「${sector.name}」仅 ${todayCount} 家，不是主线`)
  } else if (heat < 30) {
    score += 6
  }
  if (!sectorReady) score += gates >= 2 ? 2 : 6
  if (sectorReady && heat >= 60 && todayCount >= 5) score -= 18
  else if (gates >= 2) score -= 10
  if (turnover >= 8) score -= 8
  if (turnover >= 12) score -= 8
  if (blow > 0) score -= 4
  if (sameHeight >= 4) score -= 3

  /* 经典三哥组合：小盘 + 极低换手 + 超大封单 / 开盘秒封，即使挂靠主线也照样防 */
  const classic =
    capYi > 0 &&
    capYi <= 30 &&
    turnover > 0 &&
    turnover <= 3.5 &&
    (sealRatio >= 5 || (minutes > 0 && minutes <= 5 && blow === 0 && sealRatio >= 1.5))
  if (classic) {
    score = Math.max(score, 56)
    reasons.unshift(
      `经典三板组形态：${round(capYi, 1)} 亿 / 换手 ${round(turnover, 1)}% / 封单 ${round(
        sealRatio,
        1
      )}%`
    )
  }

  score = Math.round(clamp(score, 0, 100))
  const level = score >= 52 ? 'high' : score >= 32 ? 'mid' : 'low'
  const uniq = Array.from(new Set(reasons))
  if (level !== 'low' && !uniq.length) {
    uniq.push(`缩量加速到 ${b} 板，缺少分歧检验，防核按钮`)
  }
  return {
    score,
    level,
    reasons: uniq.slice(0, 4),
    short: uniq.slice(0, 2).join(' / '),
    board: b
  }
}

function turnoverQualityOf(turnover) {
  const t = num(turnover, 0)
  if (t <= 0) return 50
  if (t < 3) return 70
  if (t <= 20) return 100
  if (t <= 30) return 68
  if (t <= 50) return 35
  return 15
}

function sectorQualityOf(sector) {
  if (!sector) return 0
  const heat = clamp(num(sector.heat, 0), 0, 100)
  const gates = clamp(num(sector.gatesPassed, 0), 0, 3)
  return round(
    clamp(
      0.55 * heat + 0.25 * (gates / 3) * 100 + 0.2 * (sector.dataReady ? 100 : 0),
      0,
      100
    ),
    1
  )
}

function heightPromoMult(lbc) {
  const h = num(lbc, 0)
  if (h <= 1) return 1
  if (h === 2) return 1.02
  if (h === 3) return 1
  if (h === 4) return 0.92
  return 0.8
}

function nodeThesisOf(node, maxBoard) {
  const n = node || {}
  if (n.role === 'breaker' || n.role === 'space') {
    return `处在 ${maxBoard} 板空间高度，负责打开情绪上限`
  }
  if (n.role === 'pivot') return `卡位空间板下一板，龙头分歧时的第一替补`
  if (n.role === 'reversal') return '弱转强转势，修复期的情绪先锋'
  if (n.role === 'ladder') return '低位强封核心，走补涨 / 接力'
  return '梯队跟随，不具前排地位'
}

function stockCloseOf(stock) {
  if (!stock) return null
  const price = num(stock.price, null)
  if (price != null) return price
  return num(stock.close, null)
}

function planItemOf(x, rank) {
  const stock = x.stock
  return {
    rank,
    code: stock.code,
    name: stock.name,
    sector: x.sector ? x.sector.name : stock.sector || null,
    lbc: x.lbc,
    close: stockCloseOf(stock),
    nodeScore: x.node.score,
    nodeLabel: x.node.label,
    nodeRole: x.node.role,
    nodeTone: x.node.tone,
    nodeWhy: (x.node.why || []).slice(0, 2),
    nodeRisks: (x.node.risks || []).slice(0, 2),
    promoProb: x.promoProb,
    ruleProb: x.ruleProb == null ? x.promoProb : x.ruleProb,
    modelProb: x.modelProb == null ? null : x.modelProb,
    calibrationUsed: !!x.calibrationUsed,
    probLow: Math.max(2, Math.round(x.promoProb - 9)),
    probHigh: Math.min(70, Math.round(x.promoProb + 9)),
    tradableBoard: x.tradableBoard !== false,
    bucketKey: x.calBucket ? x.calBucket.key : null,
    bucketRate: x.calBucket ? x.calBucket.rate : null,
    bucketN: x.calBucket ? x.calBucket.n : null,
    promoQuality: x.promoQuality,
    baseRate: x.baseRate,
    qualityMult: x.qualityMult,
    heightMult: x.heightMult,
    penaltyMult: x.penaltyMult,
    firstSealLabel: sealTimeLabel(stock.firstSeal),
    sealRatio: round(x.seal.sealRatio, 2),
    turnover: round(stock.turnover, 1),
    blowCount: num(stock.blowCount, 0),
    floatCapYi: round(num(stock.floatCap, 0) / 1e8, 1),
    sectorHeat: x.sector ? num(x.sector.heat, 0) : null,
    sectorReady: !!(x.sector && x.sector.dataReady),
    sectorGates: x.sector ? num(x.sector.gatesPassed, 0) : 0,
    sameHeight: x.sameHeight,
    heightCrowd: x.heightCrowd,
    midTrap: x.midTrap,
    nuclearLevel: x.nuclear ? x.nuclear.level : 'low',
    nuclearScore: x.nuclear ? x.nuclear.score : 0,
    nuclearShort: x.nuclear ? x.nuclear.short : '',
    nuclearReasons: x.nuclear ? x.nuclear.reasons.slice(0, 3) : [],
    nuclearNextLevel: x.nuclearNext ? x.nuclearNext.level : 'low',
    nuclearNextScore: x.nuclearNext ? x.nuclearNext.score : 0,
    nuclearNextShort: x.nuclearNext ? x.nuclearNext.short : '',
    nuclearNextBoard: x.nuclearNext ? x.nuclearNext.board : null,
    weakLabel: (stock.weak && stock.weak.label) || '',
    thesis: x.thesis,
    why: x.why.slice(0, 4),
    risks: x.risks.slice(0, 4),
    riskLevel: x.riskLevel,
    riskShort: x.riskShort,
    leaderScore: x.leaderScore == null ? null : x.leaderScore,
    triggerProfile: x.triggerKey || null,
    triggerCheck: x.triggerStats || null
  }
}

/* ------------------------------------------------------------------ *
 * 打板客审美：北京炒家 / 92科比 / 全能的野人 的公开打法，拆成可检查条件
 * - 首板套利：板块效应 + 早封 + 换手健康 + 封单不薄
 * - 一进二 / 二进三：低位优先，避开中位；缩量二板是加分项但承接未知
 * - 龙空龙：只做板块内最强，不是龙一就观察；没有合格载体就空仓
 * 这些是审美过滤，不是胜率；三家公开战绩无法在本地复现验证。
 * ------------------------------------------------------------------ */
function hotshotCapScore(floatCap) {
  const yi = num(floatCap, 0) / 1e8
  if (yi <= 0) return 50
  if (yi < 20) return 45
  if (yi < 30) return 70
  if (yi <= 150) return 100
  if (yi <= 250) return 80
  if (yi <= 400) return 55
  return 30
}

function hotshotTurnScore(turnover, lbc) {
  const t = num(turnover, 0)
  if (t <= 0) return 50
  if (lbc >= 2) {
    if (t < 0.8) return 45
    if (t < 3) return 75
    if (t <= 15) return 100
    if (t <= 20) return 85
    if (t <= 30) return 60
    if (t <= 40) return 35
    return 15
  }
  if (t < 1.5) return 35
  if (t < 3) return 70
  if (t <= 15) return 100
  if (t <= 20) return 85
  if (t <= 30) return 65
  if (t <= 40) return 35
  return 15
}

function hotshotHeightScore(lbc, { maxBoard, sameHeight, isLeader }) {
  const h = num(lbc, 1)
  if (h <= 1) return 82
  if (h === 2) return 95
  if (h === 3) return isLeader && sameHeight <= 1 && h >= maxBoard ? 60 : 22
  if (h === 4) return 15
  return 5
}

function hotshotPositionOf(stock, sector, node) {
  if (!sector) return { score: 20, rank: 0, leader: false, count: 0 }
  const stocks = sector.stocks || []
  const idx = stocks.findIndex((s) => s.code === stock.code)
  const leader = idx === 0
  let score = 40
  if (leader) score = 100
  else if (idx === 1) score = 82
  else if (idx === 2) score = 68
  else if (node && node.role !== 'follower') score = 58
  return { score, rank: idx >= 0 ? idx + 1 : stocks.length + 1, leader, count: stocks.length }
}

function hotshotProfileOf({ stock, sector, lbc, sameHeight, maxBoard, node, seal, sectorQ }) {
  const position = hotshotPositionOf(stock, sector, node)
  const capScore = hotshotCapScore(stock.floatCap)
  const turnScore = hotshotTurnScore(stock.turnover, lbc)
  const heightScore = hotshotHeightScore(lbc, {
    maxBoard,
    sameHeight,
    isLeader: position.leader
  })
  const weakScore = num(stock.weak && stock.weak.score, 50)
  const score = round(
    clamp(
      0.3 * seal.score +
        0.18 * sectorQ +
        0.14 * node.score +
        0.12 * heightScore +
        0.08 * capScore +
        0.08 * turnScore +
        0.05 * weakScore +
        0.05 * position.score,
      0,
      100
    ),
    1
  )
  return {
    score,
    position,
    parts: {
      seal: seal.score,
      sector: Math.round(sectorQ),
      node: node.score,
      height: heightScore,
      cap: capScore,
      turnover: turnScore,
      weak: weakScore,
      position: position.score
    }
  }
}

function hotshotTagsOf(x) {
  const tags = []
  const stock = x.stock || {}
  const turnover = num(stock.turnover, 0)
  if (x.lbc === 1) tags.push('北京炒家 · 首板套利', '92科比 · 低位首板')
  if (x.lbc === 2) tags.push('92科比 · 一进二 / 二板核心')
  if (x.lbc === 2 && turnover > 0 && turnover < 3) tags.push('北京炒家 · 缩量二板')
  if (x.hotPosition && x.hotPosition.leader) tags.push('野人 · 龙空龙只做龙一')
  const weakKind = stock.weak && stock.weak.kind
  if (weakKind === 'downReversal' || weakKind === 'blowReversal' || weakKind === 'lame') {
    tags.push('92科比 · 弱转强')
  }
  return Array.from(new Set(tags)).slice(0, 3)
}

function hotshotPlanOf(x) {
  if (x.lbc === 1) {
    return {
      bucket: 'first',
      bucketLabel: '一进二 · 首板强封',
      entry: [
        `竞价 +1%–4%、竞价额 ≥ 今日成交 3%，同板块至少 2 只红盘；9:30–10:30 盯买一，封板前扫板或回封打板。`,
        `高开 >6% 或竞价额 <2%、板块核心走弱、10:30 仍未上板 → 放弃。`
      ],
      giveUp: '低开翻绿、竞价撤单、同板块没有第二只红盘，按失效处理。',
      position: '试错 0.5–1 成；同板块最多 2 只，打板总仓 ≤3 成。'
    }
  }
  if (x.lbc === 2) {
    return {
      bucket: 'second',
      bucketLabel: '二进三 · 二板核心',
      entry: [
        `竞价 +1%–3%、竞价额 ≥ 今日成交 3%，同板块龙头红盘；只做分歧回封或分时均线转强，不接一致高开秒板。`,
        `高开 >5%、竞价撤单、同板块无共振、最高板断板 → 放弃。`
      ],
      giveUp: '高开秒板不追；开板后不能回封，当天不再参与。',
      position: '单票 ≤1 成；与晋级榜重叠时只算一笔，不重复加仓。'
    }
  }
  return {
    bucket: 'third',
    bucketLabel: '三板以上 · 只观察',
    entry: ['三板组核按钮 / 同高度拥挤 / 中位断层不进入打板候选，只作为情绪风向标。'],
    giveUp: '不接中位、不接后排。',
    position: '0 成观察。'
  }
}

/* ------------------------------------------------------------------ *
 * T+1 弱封转强 1–2 板（只观察）：来自 2094 行历史样本的触发带研究
 * - 1–2 板、今日可成交（非一字 / 秒板）、0 炸板
 * - 午后封（首封晚于 11:30）或薄封（封单 / 流通 < 0.5%）
 * - 每日按“首封最晚 → 封单最薄”取前 5，次日只验证高开 1%–4% 后的开盘→收盘
 * - 样本小、单日集中、排序来自同批样本的事后筛选：只观察，不计推荐胜率
 * 旧“早封 1–2 板”口径在样本里触发带开→收为负，已下线。
 * ------------------------------------------------------------------ */
function buildT1BoardWatch(items) {
  const list = Array.isArray(items) ? items : []
  const eligible = []
  for (const x of list) {
    const stock = x.stock || {}
    const code = String(stock.code || '')
    if (!/^(00|60)/.test(code)) continue
    if (is20cmCode(code) || /ST/i.test(stock.name || '')) continue
    const lbc = num(x.lbc, 0)
    if (lbc < 1 || lbc > 2) continue
    if (!x.tradableBoard) continue
    if (!x.seal) continue
    if (num(stock.blowCount, 0) !== 0) continue
    const lateSeal = num(x.seal.minutes, 999) > 120
    const thinSeal = num(x.seal.sealRatio, 0) < 0.5
    if (!lateSeal && !thinSeal) continue
    if (x.nuclear && x.nuclear.level === 'high') continue
    if (x.nuclearNext && x.nuclearNext.level === 'high') continue
    eligible.push(x)
  }
  eligible.sort(
    (a, b) =>
      num(b.seal.minutes, 0) - num(a.seal.minutes, 0) ||
      num(a.seal.sealRatio, 0) - num(b.seal.sealRatio, 0) ||
      num(b.hotScore, 0) - num(a.hotScore, 0) ||
      num(b.sector && b.sector.todayCount, 0) - num(a.sector && a.sector.todayCount, 0) ||
      String(a.stock.code).localeCompare(String(b.stock.code))
  )
  const picks = eligible.slice(0, 5).map((x, i) => {
    const stock = x.stock
    const lbc = num(x.lbc, 0)
    const sealRatio = round(num(x.seal.sealRatio, 0), 2)
    const turnover = round(num(stock.turnover, 0), 1)
    const capYi = round(num(stock.floatCap, 0) / 1e8, 1)
    const sector = x.sector || null
    const sectorCount = sector ? num(sector.todayCount, 0) : 0
    const lateSeal = num(x.seal.minutes, 999) > 120
    const thinSeal = num(x.seal.sealRatio, 0) < 0.5
    const sealKind = lateSeal && thinSeal ? '午后薄封' : lateSeal ? '午后封' : '薄封'
    return {
      rank: i + 1,
      code: stock.code,
      name: stock.name,
      sector: sector ? sector.name : stock.sector || null,
      lbc,
      close: stockCloseOf(stock),
      score: x.hotScore,
      firstSealLabel: sealTimeLabel(stock.firstSeal),
      sealMinutes: num(x.seal.minutes, null),
      sealRatio,
      turnover,
      blowCount: 0,
      floatCapYi: capYi,
      sectorCount,
      sectorHeat: sector ? num(sector.heat, 0) : null,
      sectorGates: sector ? num(sector.gatesPassed, 0) : 0,
      sectorReady: !!(sector && sector.dataReady),
      tradableBoard: true,
      oneWord: false,
      sealKind,
      tags: ['T+1 弱封转强 1–2 板', sealKind, '0 炸板', `${lbc} 板`],
      why: [
        `${lbc} 板 · 首封 ${sealTimeLabel(stock.firstSeal)} · 0 炸板 · 封单 ${sealRatio}% · 换手 ${turnover}% · 流通 ${capYi} 亿`,
        `同板块 ${sectorCount} 家涨停${
          sector
            ? ` · 热度 ${num(sector.heat, 0)} · ${
                sector.dataReady ? '板块三关全过' : `过 ${num(sector.gatesPassed, 0)}/3 关`
              }`
            : ' · 无板块归属'
        }`,
        '弱封转强观察口径：1–2 板、今日可成交、0 炸板、午后封（首封晚于 11:30）或薄封（封单 <0.5%）；每日按首封最晚→封单最薄取前 5；只观察，不计推荐胜率。'
      ],
      risks: [
        lbc === 1 ? '首板尚未建立市场地位，次日只验证一进二' : '二板高度竞争，次日看竞价与回封',
        lateSeal ? '首封在午后，主动性弱，靠次日竞价验证' : '封单偏薄，次日容易低开',
        sector && sector.dataReady ? '' : '板块三关未全过，只按同板家数与热度参考'
      ].filter(Boolean)
    }
  })
  return { items: picks, candidates: eligible.length }
}

function buildHotshotSection(items, cal = null) {
  const list = Array.isArray(items) ? items : []
  const byScore = (a, b) =>
    b.hotScore - a.hotScore ||
    b.promoProb - a.promoProb ||
    b.node.score - a.node.score ||
    b.lbc - a.lbc

  const sectorOk = (x) => {
    if (!x.sector) return false
    const heat = num(x.sector.heat, 0)
    const count = num(x.sector.todayCount, 0)
    const gates = num(x.sector.gatesPassed, 0)
    return (heat >= 45 && count >= 3) || gates >= 1
  }

  const hits = []
  const hitSector = new Map()
  for (const x of list
    .filter((item) => {
      if (item.lbc < 1 || item.lbc > 3) return false
      if (is20cmCode(item.stock.code) || isBseCode(item.stock.code)) return false
      if (!item.sector || !sectorOk(item)) return false
      if (num(item.stock.blowCount, 0) >= 3 || num(item.stock.turnover, 0) > 40) return false
      if (item.seal.late || item.seal.sealRatio < 0.7) return false
      if (item.heightCrowd || item.midTrap) return false
      if (item.nuclear && item.nuclear.level === 'high') return false
      if (item.lbc === 3 && item.node.role === 'follower') return false
      return item.hotScore >= 62
    })
    .sort(byScore)) {
    const key = x.sector.name
    const used = hitSector.get(key) || 0
    if (used >= 2) continue
    hitSector.set(key, used + 1)
    hits.push(x)
    if (hits.length >= 5) break
  }

  const readyBase = list
    .filter((x) => {
      const stock = x.stock
      const lbc = x.lbc
      if (lbc < 1 || lbc > 2) return false
      if (is20cmCode(stock.code) || isBseCode(stock.code)) return false
      /* 一字 / 秒板今天买不到，不能拿买不到的样本做明日执行清单 */
      if (!x.tradableBoard) return false
      /* 明日待选只从三关全过的板块里取；只过 1–2 关的降为观察，不降标准补位 */
      if (!x.sector || !x.sector.dataReady) return false
      /* 只做板块龙一：龙一是 3 板或不在 1–2 板范围时，宁可空仓，不拿跟随卡位 */
      if (!x.hotPosition || !x.hotPosition.leader) return false
      if (x.node.tone === 'risk') return false
      if (x.heightCrowd || x.midTrap) return false
      if (x.nuclear && x.nuclear.level === 'high') return false
      if (x.nuclearNext && x.nuclearNext.level === 'high') return false
      if (!x.seal || x.seal.late || x.seal.sealRatio < 0.7) return false
      if (num(stock.turnover, 0) > 30) return false
      const capYi = num(stock.floatCap, 0) / 1e8
      if (capYi < 20 || capYi > 300) return false
      if (lbc === 1) {
        if (num(stock.blowCount, 0) > 1) return false
        if (num(stock.turnover, 0) < 1.5) return false
        if (x.seal.minutes > 60) return false
      } else {
        if (num(stock.blowCount, 0) > 2) return false
        if (num(stock.turnover, 0) < 0.8) return false
        if (x.node.role === 'follower') return false
      }
      return x.hotScore >= 65
    })
    .sort(byScore)

  const ready = []
  const readySector = new Map()
  const quotaHit = new Set()
  for (const x of readyBase) {
    const key = x.sector.name
    const used = readySector.get(key) || 0
    if (used >= 2) {
      quotaHit.add(x.stock.code)
      continue
    }
    readySector.set(key, used + 1)
    ready.push(x)
    if (ready.length >= 5) break
  }
  ready.forEach((x, i) => {
    x.hotRank = i + 1
  })

  const readySet = new Set(ready.map((x) => x.stock.code))
  const whyWatch = (x) => {
    if (!x.tradableBoard) {
      return '今日一字 / 秒板，明日只能看竞价换手，不给舒服买点，不进明日待选'
    }
    if (!x.sector || !x.sector.dataReady) {
      return `板块三关未全过（${num(x.sector && x.sector.gatesPassed, 0)}/3），只观察，不进明日待选`
    }
    if (x.nuclearNext.level === 'high') {
      return `明日冲 ${x.lbc + 1} 板，三板组核按钮风险 ${x.nuclearNext.score} 分：${x.nuclearNext.short}`
    }
    if (!x.hotPosition || !x.hotPosition.leader) {
      const lead =
        (x.sector.board && x.sector.board.leadName) ||
        (x.sector.stocks && x.sector.stocks[0] && x.sector.stocks[0].name) ||
        '板块龙头'
      return `板块龙一是 ${lead}，本票只是跟随 / 卡位，不进明日待选`
    }
    if (quotaHit.has(x.stock.code)) return '同板块已有 2 只，避免同板块过度集中'
    if (x.seal.late) return `首封 ${sealTimeLabel(x.stock.firstSeal)} 偏晚`
    if (x.seal.thin) return `封单 ${round(x.seal.sealRatio, 2)}% 偏薄`
    if (num(x.stock.blowCount, 0) >= 3) return `炸板 ${num(x.stock.blowCount, 0)} 次`
    if (num(x.stock.turnover, 0) > 30) return `换手 ${round(x.stock.turnover, 1)}% 过热`
    if (x.lbc === 1 && num(x.stock.turnover, 0) < 1.5) {
      return `换手 ${round(x.stock.turnover, 1)}% 偏低，关注度不足`
    }
    const capYi = num(x.stock.floatCap, 0) / 1e8
    if (capYi < 20) return `流通 ${round(capYi, 1)} 亿偏小，波动与操控风险高`
    if (capYi > 300) return `流通 ${round(capYi, 1)} 亿偏大，短线弹性不足`
    if (x.node.role === 'follower') return '节点只是梯队跟随，不是板块前排'
    if (x.lbc === 1 && x.seal.minutes > 60) {
      return `首封 ${sealTimeLabel(x.stock.firstSeal)}，晚于 10:30`
    }
    return x.hotScore >= 65
      ? `审美 ${x.hotScore} 达标，但同板块名额或前排排序未进前 5`
      : `审美分 ${x.hotScore}，未到 65`
  }

  const watch = []
  const watchSector = new Map()
  for (const x of list
    .filter((item) => {
      if (item.lbc < 1 || item.lbc > 2) return false
      if (is20cmCode(item.stock.code) || isBseCode(item.stock.code)) return false
      if (!item.sector || readySet.has(item.stock.code)) return false
      if (num(item.stock.blowCount, 0) >= 4 || num(item.stock.turnover, 0) > 40) return false
      if (item.seal.veryLate) return false
      const capYi = num(item.stock.floatCap, 0) / 1e8
      if (capYi < 10 || capYi > 400) return false
      return item.hotScore >= 58
    })
    .sort(byScore)) {
    const key = x.sector.name
    const used = watchSector.get(key) || 0
    if (used >= 1) continue
    watchSector.set(key, used + 1)
    watch.push(x)
    if (watch.length >= 3) break
  }

  const t1Watch = buildT1BoardWatch(list)
  const t1 = t1Watch.items
  const t1Candidates = t1Watch.candidates
  const signedPct = (v) => (v == null ? '--' : `${v > 0 ? '+' : ''}${v}%`)
  const pctText = (v) => (v == null ? '--' : `${v}%`)
  const trigger = cal && cal.trigger ? cal.trigger : null
  const laneTop = trigger && trigger.rules ? trigger.rules.weakSealTop5 : null
  const laneAll = trigger && trigger.rules ? trigger.rules.weakSeal : null
  const laneOld = trigger && trigger.rules ? trigger.rules.earlySeal12 : null
  let t1Note
  if (t1.length === 0) {
    t1Note =
      '今天没有同时满足「T+1 弱封转强 1–2 板」口径的票：1–2 板、今日可成交、0 炸板、午后封（首封晚于 11:30）或薄封（封单 <0.5%）；不降条件凑数。'
  } else {
    t1Note = `T+1 弱封转强 1–2 板 ${t1.length} 只（候选 ${t1Candidates} 只），按首封最晚→封单最薄取前 5；只观察，不占严格三关名额，不计推荐胜率。`
  }
  if (laneTop && laneAll) {
    t1Note += ` 历史触发带（次日高开 1%–4% 后开盘→收盘）：同口径触发 ${laneAll.triggers} 次，胜率 ${pctText(
      laneAll.winRate
    )}、均值 ${signedPct(laneAll.avgRet)}；每日取前 5 后 ${laneTop.triggers} 次，胜率 ${pctText(
      laneTop.winRate
    )}、均值 ${signedPct(laneTop.avgRet)}（剔除单日最集中 ${laneTop.topDay || '--'} 后 ${
      laneTop.exTriggers
    } 次 ${pctText(laneTop.exWinRate)} / ${signedPct(laneTop.exAvgRet)}）。`
    if (laneOld) {
      t1Note += ` 旧早封口径近似 ${laneOld.triggers} 次 ${pctText(laneOld.winRate)} / ${signedPct(
        laneOld.avgRet
      )}，已下线。`
    }
    t1Note += ' 样本量小、单日集中、排序来自同批样本的事后筛选，只作观察，不是胜率承诺。'
  }
  /* 高开过热带（≥7%）：不是买点；有历史样本才展示数字 */
  const overheat = trigger && trigger.overheat ? trigger.overheat : null
  const overheatNote =
    overheat && overheat.tradable && overheat.tradable.samples
      ? `高开过热 ≥7% 不追：可成交历史样本 ${overheat.tradable.samples} 次 / ${overheat.tradable.days} 日开盘→收盘均值 ${signedPct(
          overheat.tradable.avgRet
        )}、胜率 ${pctText(overheat.tradable.winRate)}（剔除最大单日 ${overheat.tradable.exSamples} 次 ${pctText(
          overheat.tradable.exWinRate
        )} / ${signedPct(overheat.tradable.exAvgRet)}）；一字 ≥7% ${
          overheat.oneWord && overheat.oneWord.samples
            ? `${pctText(overheat.oneWord.winRate)} / ${signedPct(overheat.oneWord.avgRet)}`
            : '--'
        }。高开 ≥7% 是兑现区不是买点，与“高开 >6% 放弃”一致。`
      : null

  const todayList = hits.map((x, i) => ({
    rank: i + 1,
    code: x.stock.code,
    name: x.stock.name,
    lbc: x.lbc,
    sector: x.sector.name,
    score: x.hotScore,
    close: stockCloseOf(x.stock),
    tradableBoard: !!x.tradableBoard,
    oneWord: !x.tradableBoard,
    tags: hotshotTagsOf(x),
    why: [
      `${x.lbc} 板 · 首封 ${sealTimeLabel(x.stock.firstSeal)} · ${
        num(x.stock.blowCount, 0) ? `炸 ${num(x.stock.blowCount, 0)} 次` : '0 炸板'
      } · 封单 ${round(x.seal.sealRatio, 2)}% · 换手 ${round(x.stock.turnover, 1)}% · ${round(
        num(x.stock.floatCap, 0) / 1e8,
        1
      )} 亿`,
      `板块「${x.sector.name}」热度 ${num(x.sector.heat, 0)} · 同板 ${num(
        x.sector.todayCount,
        0
      )} 家 · ${
        x.hotPosition.leader ? '板块领涨' : `板块第 ${x.hotPosition.rank} 位`
      } · ${x.sector.dataReady ? '三关全过' : `过 ${num(x.sector.gatesPassed, 0)}/3 关`}`,
      `审美 ${x.hotScore}：封板 ${x.hotParts.seal} / 板块 ${x.hotParts.sector} / 身位 ${x.hotParts.height} / 换手 ${x.hotParts.turnover}`
    ],
    risks: Array.from(
      new Set([
        num(x.stock.floatCap, 0) / 1e8 < 20
          ? `流通仅 ${round(num(x.stock.floatCap, 0) / 1e8, 1)} 亿，波动与操控风险高`
          : '',
        ...x.risks,
        x.hotPosition.leader ? '' : '板块内不是龙一，卡位需竞价确认',
        x.sector.dataReady ? '' : '板块三关未全过，只用热度与家数做参考'
      ])
    )
      .filter(Boolean)
      .slice(0, 3)
  }))

  const tomorrowReady = ready.map((x) => {
    const plan = hotshotPlanOf(x)
    const capYi = round(num(x.stock.floatCap, 0) / 1e8, 1)
    const triggerKey = triggerProfileKeyOf(x.stock)
    const triggerStats = triggerCheckOf(cal, triggerKey)
    const triggerVeto = !!(triggerStats && triggerStats.veto)
    const risks = Array.from(
      new Set([
        triggerVeto
          ? `触发带偏弱：${triggerKey} 历史 1%–4% 高开触发 ${triggerStats.triggers} 次，胜率 ${pctText(
              triggerStats.winRate
            )}、开→收 ${signedPct(triggerStats.avgRet)}`
          : '',
        ...x.risks,
        x.nuclearNext.level !== 'low'
          ? `明日冲 ${x.lbc + 1} 板，防核按钮：${x.nuclearNext.short}`
          : '',
        !x.hotPosition.leader ? '板块内不是龙一，竞价必须确认卡位' : '',
        !x.sector.dataReady ? '板块三关未全过，只能按热度 / 家数参考' : '',
        x.lbc === 2 && num(x.stock.turnover, 0) < 1.5
          ? '缩量加速，开板承接未知，只打回封 / 首封'
          : '',
        x.lbc === 1 ? '首板尚未建立市场地位，只做一进二验证，不重仓' : ''
      ])
    )
      .filter(Boolean)
      .slice(0, 4)
    return {
      rank: x.hotRank,
      code: x.stock.code,
      name: x.stock.name,
      lbc: x.lbc,
      sector: x.sector.name,
      score: x.hotScore,
      close: stockCloseOf(x.stock),
      tradableBoard: true,
      oneWord: false,
      bucket: plan.bucket,
      bucketLabel: plan.bucketLabel,
      tags: hotshotTagsOf(x),
      triggerProfile: triggerKey,
      triggerCheck: triggerStats,
      triggerVeto,
      sealLabel: sealTimeLabel(x.stock.firstSeal),
      sealRatio: round(x.seal.sealRatio, 2),
      turnover: round(x.stock.turnover, 1),
      blowCount: num(x.stock.blowCount, 0),
      floatCapYi: capYi,
      nuclearLevel: x.nuclearNext.level,
      nuclearScore: x.nuclearNext.score,
      sectorHeat: num(x.sector.heat, 0),
      sectorGates: num(x.sector.gatesPassed, 0),
      sectorCount: num(x.sector.todayCount, 0),
      sectorReady: !!x.sector.dataReady,
      leader: !!x.hotPosition.leader,
      why: [
        `${x.lbc} 板 · 首封 ${sealTimeLabel(x.stock.firstSeal)} · ${
          num(x.stock.blowCount, 0) ? `炸 ${num(x.stock.blowCount, 0)} 次` : '0 炸板'
        } · 封单 ${round(x.seal.sealRatio, 2)}% · 换手 ${round(x.stock.turnover, 1)}% · ${capYi} 亿`,
        `板块「${x.sector.name}」热度 ${num(x.sector.heat, 0)} · 同板 ${num(
          x.sector.todayCount,
          0
        )} 家 · ${x.hotPosition.leader ? '板块领涨' : `板块第 ${x.hotPosition.rank} 位`}`,
        `审美 ${x.hotScore}：${hotshotTagsOf(x).join(' / ')}`
      ],
      entry: plan.entry,
      giveUp: plan.giveUp,
      position: plan.position,
      risks
    }
  })

  const tomorrowWatch = watch.map((x) => ({
    code: x.stock.code,
    name: x.stock.name,
    lbc: x.lbc,
    sector: x.sector.name,
    score: x.hotScore,
    close: stockCloseOf(x.stock),
    tradableBoard: !!x.tradableBoard,
    oneWord: !x.tradableBoard,
    reason: whyWatch(x),
    tags: hotshotTagsOf(x)
  }))

  return {
    today: { count: todayList.length, list: todayList },
    tomorrow: {
      ready: tomorrowReady,
      watch: tomorrowWatch,
      t1,
      t1Candidates,
      t1Note,
      empty: tomorrowReady.length === 0,
      note:
        tomorrowReady.length === 0
          ? '龙空龙：三关全过板块里没有合格的 1–2 板龙一，明天空仓等新核心；不拿跟随 / 只过 1–2 关的票凑数。'
          : `只从三关全过、且是板块龙一的 1–2 板里选，最强 5 只以内、同板块最多 2 只；没有就空仓，符合“有龙做龙，无龙空仓”。`
    },
    notes: [
      '审美分 = 30% 封板 + 18% 板块 + 14% 节点 + 12% 身位 + 8% 市值 + 8% 换手 + 5% 弱转强 + 5% 板块地位；只用于排序，不是胜率。',
      '明日待选只从“三关全过 + 板块龙一”的 1–2 板里取；板块龙头是 3 板或只过 1–2 关时，宁可空仓，不降标准补位。',
      'T+1 弱封转强 1–2 板只做观察：1–2 板、今日可成交、0 炸板、午后封（首封晚于 11:30）或薄封（封单 <0.5%），每日按首封最晚→封单最薄取前 5；旧“早封 1–2 板”口径在历史触发带里是负期望，已下线。',
      '触发带体检：按“板位 × 封板形态（一字秒板 / 午后封 / 薄封 / 早封强封 / 其他）”统计次日高开 1%–4% 后的开盘→收盘收益；负期望画像写入风险提示，隔夜三强与准备池直接剔除，不改变晋级榜排序。',
      ...(overheatNote ? [overheatNote] : []),
      '20cm / 北交所标的（科创板 688/689、创业板 300/301、北交所 4/8/92）不进入今日命中、明日待选与观察清单；涨停统计仍按全市场。',
      '北京炒家偏好首板套利、板块效应与缩量二板；92科比只做高位龙头或低位首板 / 一进二，避开中位；全能的野人强调龙空龙，不是龙一就空仓。以上来自公开访谈与复盘总结，未验证其宣称胜率。',
      '板块采用行业板块口径，和概念题材不完全等价；打板前必须人工核对催化与同板块是否真的一条主线。',
      '缩量二板是加分项，但开板承接未知；首板换手过低多是关注度不足。',
      '三板组核按钮：小盘冷门票一字 / T 字缩量加速到 3–4 板、封单异常大、无板块主线，明日冲板前就剔除；中风险标“防核按钮”。'
    ]
  }
}

function buildReviewPlan({ sentiment, gate, pool, sectors, quotesByCode }) {
  const s = sentiment || {}
  const list = Array.isArray(pool) ? pool : []
  const sectorList = Array.isArray(sectors) ? sectors : []
  const quoteMap = quotesByCode || new Map()
  const sectorByCode = new Map()
  const stockMeta = new Map()
  for (const sector of sectorList) {
    for (const st of sector.stocks || []) {
      if (!st || !st.code) continue
      if (!sectorByCode.has(st.code)) sectorByCode.set(st.code, sector)
      if (!stockMeta.has(st.code)) stockMeta.set(st.code, st)
    }
  }

  /* 历史校准：只有在走样本外指标达标时才给权重；否则完全回到规则估算 */
  const cal = peekPromotionCalibration()
  const calModel =
    cal && cal.model && cal.model.enabled && num(cal.model.blendWeight, 0) > 0
      ? cal.model
      : null
  const calWeight = calModel ? num(cal.model.blendWeight, 0) : 0
  /* 2 板+ 专属校准模型：只在走样本外达标时启用，只作用于 2 板+ */
  const calContRaw = cal && cal.model && cal.model.continuationModel
  const calContModel =
    calContRaw && calContRaw.enabled && num(calContRaw.blendWeight, 0) > 0
      ? calContRaw
      : null
  const calContWeight = calContModel ? num(calContModel.blendWeight, 0) : 0
  const calContext = contextOf({ items: list })
  const calBucketMap = new Map(
    ((cal && cal.buckets) || []).map((b) => [b.key, b])
  )
  const marketPromoRate = num(
    s.promotion && s.promotion.overall && s.promotion.overall.rate,
    25
  )

  const sameHeightMap = new Map()
  for (const raw of list) {
    const h = num(raw.lbc, 0)
    if (h > 0) sameHeightMap.set(h, (sameHeightMap.get(h) || 0) + 1)
  }
  const maxBoard = Math.max(1, num(s.maxBoard, 0))
  const spaceCount = sameHeightMap.get(maxBoard) || 0
  const firstCount = sameHeightMap.get(1) || 0
  const twoBoardCount = sameHeightMap.get(2) || 0
  const threeBoardCount = sameHeightMap.get(3) || 0
  const topGap =
    maxBoard >= 4 && !(sameHeightMap.get(maxBoard - 1) > 0) ? maxBoard - 1 : null

  const firstBase = smoothPromotionRate(
    s.promotion && s.promotion.first,
    PROMO_PRIORS.first.rate,
    PROMO_PRIORS.first.k
  )
  const contBase = smoothPromotionRate(
    s.promotion && s.promotion.continuation,
    PROMO_PRIORS.continuation.rate,
    PROMO_PRIORS.continuation.k
  )
  const contTotal = num(s.promotion && s.promotion.continuation && s.promotion.continuation.total, 0)
  const contPromoted = num(s.promotion && s.promotion.continuation && s.promotion.continuation.promoted, 0)

  const items = []
  for (const raw of list) {
    if (!raw || !/^\d{6}$/.test(String(raw.code || ''))) continue
    if (/ST|退/i.test(raw.name || '')) continue
    const meta = stockMeta.get(raw.code) || null
    const sector = sectorByCode.get(raw.code) || null
    const q = quoteMap.get(raw.code) || null
    const stock = {
      ...raw,
      turnover:
        q && q.turnover != null && q.turnover > 0 ? q.turnover : num(raw.turnover, 0),
      sealRatio:
        meta && meta.sealRatio != null
          ? num(meta.sealRatio, 0)
          : num(raw.floatCap, 0) > 0
            ? (num(raw.sealFund, 0) / num(raw.floatCap, 0)) * 100
            : 0,
      weak: (meta && meta.weak) || raw.weak || null
    }
    const lbc = num(stock.lbc, 0)
    const sameHeight = sameHeightMap.get(lbc) || 0
    const calFeatures = featuresOf(stock, calContext, { promoRate: marketPromoRate })
    const useContModel = !!(calContModel && lbc >= 2)
    const activeModel = useContModel ? calContModel : calModel
    const activeWeight = useContModel ? calContWeight : calWeight
    const modelProb = activeModel ? round(predictOne(activeModel, calFeatures), 1) : null
    const calBucket = calBucketMap.get(bucketKeyOf(stock, calFeatures)) || null
    const tradableBoard = isTradableBoard(stock)
    const triggerKey = triggerProfileKeyOf(stock, calFeatures)
    const triggerStats = triggerCheckOf(cal, triggerKey)
    const triggerVeto = !!(triggerStats && triggerStats.veto)
    const node = nodeModelOf(stock, sector, s)
    const seal = sealProfileOf(stock)
    const nuclear = nuclearRiskOf({ stock, sector, board: lbc, seal, sameHeight })
    const nuclearNext = nuclearRiskOf({ stock, sector, board: lbc + 1, seal, sameHeight })
    const sectorQ = sectorQualityOf(sector)
    const turnQ = turnoverQualityOf(stock.turnover)
    const weakScore = num(stock.weak && stock.weak.score, 55)
    const quality = round(
      clamp(
        0.3 * node.score +
          0.15 * node.heightFit +
          0.13 * seal.score +
          0.1 * node.capFit +
          0.12 * sectorQ +
          0.1 * turnQ +
          0.05 * weakScore +
          0.05 * node.sentimentFit,
        0,
        100
      ),
      1
    )
    const heightCrowd = lbc === 3 && sameHeight >= 2 && lbc < maxBoard
    const midTrap = lbc >= 3 && lbc < maxBoard && maxBoard - lbc >= 2
    const packMult = sameHeight >= 10 ? 0.78 : sameHeight >= 6 ? 0.85 : sameHeight >= 3 ? 0.92 : 1
    let penalty = 1
    if (node.tone === 'risk') penalty *= 0.78
    if (num(stock.blowCount, 0) >= 3) penalty *= 0.9
    if (num(stock.turnover, 0) > 50) penalty *= 0.75
    else if (num(stock.turnover, 0) > 30) penalty *= 0.85
    if (seal.thin) penalty *= 0.92
    if (seal.late) penalty *= 0.9
    if (lbc >= 2) penalty *= packMult
    if (heightCrowd) penalty *= 0.78
    if (midTrap) penalty *= 0.85
    if (nuclear.level === 'high') penalty *= 0.72
    else if (nuclear.level === 'mid') penalty *= 0.88
    if (nuclearNext.level === 'high') penalty *= 0.8
    else if (nuclearNext.level === 'mid') penalty *= 0.94
    if (node.role === 'follower') penalty *= 0.85
    if (!sector) penalty *= 0.82
    else {
      if (!sector.dataReady) penalty *= 0.92
      if (num(sector.gatesPassed, 0) < 1) penalty *= 0.9
      if (num(sector.heat, 0) < 30) penalty *= 0.9
    }
    if (lbc === maxBoard && sameHeight === 1 && maxBoard >= 3) penalty *= 1.05
    if (topGap) penalty *= 0.94
    if (lbc >= 2 && num(stock.turnover, 0) < 1.5) penalty *= 0.95

    const baseRate = lbc <= 1 ? firstBase : contBase
    const hMult = heightPromoMult(lbc)
    const qualityMult = 0.42 + 0.78 * (quality / 100)
    const ruleProb = round(clamp(baseRate * hMult * qualityMult * penalty, 3, 62), 1)
    const promoProb =
      modelProb == null
        ? ruleProb
        : round(
            clamp(ruleProb * (1 - activeWeight) + modelProb * activeWeight, 3, 62),
            1
          )
    const calibrationUsed = modelProb != null
    const promoQuality = round(quality * penalty, 1)

    const sectorLine = sector
      ? `板块「${sector.name}」热度 ${num(sector.heat, 0)} · ${
          sector.dataReady ? '三关全过' : `过 ${num(sector.gatesPassed, 0)}/3 关`
        }`
      : '无板块归属，孤立涨停'
    const why = [
      `节点 ${node.label} ${node.score}：${node.why[0] || '结构中性'}`,
      `${lbc} 板 · 首封 ${sealTimeLabel(stock.firstSeal)} · 封单 ${round(seal.sealRatio, 2)}% · 换手 ${round(
        stock.turnover,
        1
      )}% · ${round(num(stock.floatCap, 0) / 1e8, 1)} 亿流通`,
      sectorLine,
      `规则估算 ${ruleProb}%：基准 ${baseRate}% × 高度 ${hMult} × 质量 ${round(
        qualityMult,
        2
      )} × 瑕疵 ${round(penalty, 2)}`
    ]
    if (calibrationUsed) {
      why.push(
        `校准模型${useContModel ? '（2板+ 专属）' : ''} ${modelProb}% × 权重 ${activeWeight} → 综合 ${promoProb}%` +
          (calBucket ? `；同型 ${calBucket.key} 历史 ${calBucket.rate}%（n=${calBucket.n}）` : '')
      )
    }
    if (node.why[1]) why.splice(2, 0, node.why[1])
    if (stock.weak && stock.weak.label && stock.weak.kind !== 'fresh') {
      why.push(`弱转强：${stock.weak.label}`)
    }
    if (triggerStats) {
      why.push(
        `触发带体检 ${triggerKey}：历史触发 ${triggerStats.triggers} 次，胜率 ${
          triggerStats.winRate == null ? '--' : triggerStats.winRate + '%'
        }、开→收 ${triggerStats.avgRet == null ? '--' : (triggerStats.avgRet > 0 ? '+' : '') + triggerStats.avgRet + '%'}（${triggerStats.verdictLabel}）`
      )
    }

    const risks = []
    if (nuclear.level === 'high') {
      risks.push(`三板组核按钮风险 ${nuclear.score} 分：${nuclear.short}`)
    } else if (nuclearNext.level === 'high') {
      risks.push(`明日冲 ${lbc + 1} 板，核按钮风险 ${nuclearNext.score} 分：${nuclearNext.short}`)
    } else if (nuclear.level === 'mid' || nuclearNext.level === 'mid') {
      const nk = nuclear.level === 'mid' ? nuclear : nuclearNext
      risks.push(`缩量加速，防 ${nk.board} 板核按钮：${nk.short}`)
    }
    if (num(stock.blowCount, 0) > 0) {
      risks.push(`炸板 ${num(stock.blowCount, 0)} 次，封板稳定性待确认`)
    }
    if (seal.late) risks.push(`首封 ${sealTimeLabel(stock.firstSeal)}，尾盘板主动性弱`)
    if (seal.thin) risks.push(`封单 ${round(seal.sealRatio, 2)}% 偏薄`)
    if (num(stock.blowCount, 0) === 0 && num(stock.turnover, 0) > 0 && num(stock.turnover, 0) < 3) {
      risks.push('换手偏低，缺少分歧检验，警惕一致加速后的兑现')
    }
    if (!tradableBoard) {
      risks.push('今日一字 / 秒板，普通资金难有买点；晋级估算不等于可成交收益')
    }
    if (triggerVeto) {
      risks.push(
        `触发带负期望：${triggerKey} 历史 1%–4% 高开触发 ${triggerStats.triggers} 次，胜率 ${
          triggerStats.winRate == null ? '--' : triggerStats.winRate + '%'
        }、开→收 ${triggerStats.avgRet == null ? '--' : (triggerStats.avgRet > 0 ? '+' : '') + triggerStats.avgRet + '%'}（${triggerStats.days} 日）`
      )
    }
    if (sector && !sector.dataReady) {
      risks.push(`板块「${sector.name}」未过三关，晋级缺少板块共振`)
    }
    if (lbc >= 2 && sameHeight >= 3) {
      risks.push(`${lbc} 板同高度 ${sameHeight} 家，明日卡位竞争激烈`)
    }
    if (midTrap) risks.push('中位三板 / 距顶两板以上，非卡位核心，先挨分歧')
    if (lbc >= 5) risks.push('高位节点，次日分歧波动放大')
    if (topGap && lbc === maxBoard) risks.push(`${topGap} 板断层，缺少下一板的卡位保护`)
    const hasSectorGateRisk = risks.some((x) => x.includes('三关'))
    const hasLowTurnoverRisk = risks.some((x) => x.includes('换手偏低'))
    for (const risk of node.risks || []) {
      const duplicate =
        risks.includes(risk) ||
        (hasSectorGateRisk && risk.includes('三关')) ||
        (hasLowTurnoverRisk && risk.includes('换手偏低'))
      if (!duplicate) risks.push(risk)
    }
    const riskShort = [
      nuclear.level === 'high'
        ? '核按钮高风险'
        : nuclearNext.level === 'high'
          ? '明日防核按钮'
          : nuclear.level === 'mid' || nuclearNext.level === 'mid'
            ? '缩量防核按钮'
            : '',
      num(stock.blowCount, 0) >= 3 ? `${num(stock.blowCount, 0)} 次炸板` : '',
      num(stock.turnover, 0) >= 50
        ? `换手 ${round(stock.turnover, 0)}%`
        : num(stock.turnover, 0) >= 30
          ? `换手 ${round(stock.turnover, 1)}%`
          : '',
      seal.late ? `首封 ${sealTimeLabel(stock.firstSeal)}` : '',
      sector && num(sector.gatesPassed, 0) < 1 ? '板块 0 关' : '',
      seal.thin ? '封单薄' : '',
      triggerVeto ? '触发带负期望' : ''
    ]
      .filter(Boolean)
      .slice(0, 3)
      .join(' / ')
    let riskLevel = 'ok'
    if (nuclear.level === 'high') {
      riskLevel = 'high'
    } else if (
      node.tone === 'risk' ||
      num(stock.blowCount, 0) >= 4 ||
      num(stock.turnover, 0) >= 50
    ) {
      riskLevel = 'high'
    } else if (
      nuclear.level === 'mid' ||
      nuclearNext.level !== 'low' ||
      seal.late ||
      seal.thin ||
      midTrap ||
      (sector && num(sector.gatesPassed, 0) < 1)
    ) {
      riskLevel = 'mid'
    }
    const hot = hotshotProfileOf({
      stock,
      sector,
      lbc,
      sameHeight,
      maxBoard,
      node,
      seal,
      sectorQ
    })

    items.push({
      stock,
      sector,
      lbc,
      sameHeight,
      node,
      seal,
      sectorQ,
      quality,
      penalty,
      baseRate,
      heightMult: hMult,
      qualityMult: round(qualityMult, 2),
      penaltyMult: round(penalty, 2),
      ruleProb,
      modelProb,
      calibrationUsed,
      calBucket,
      tradableBoard,
      triggerKey,
      triggerStats,
      triggerVeto,
      promoProb,
      promoQuality,
      heightCrowd,
      midTrap,
      nuclear,
      nuclearNext,
      riskLevel,
      riskShort: riskShort || '结构一般',
      thesis: nodeThesisOf(node, maxBoard),
      why,
      risks: Array.from(new Set(risks)).slice(0, 5),
      hotScore: hot.score,
      hotParts: hot.parts,
      hotPosition: hot.position
    })
  }

  /* 推荐口径：20cm / 北交所 30cm 不进入晋级榜 / 龙头 / 高位观察 / 剔除池 / 打板客，只留在涨停统计 */
  const recommendable = items.filter(
    (x) => !is20cmCode(x.stock.code) && !isBseCode(x.stock.code)
  )

  function passesFrontRow(x) {
    return (
      x.lbc >= 2 &&
      x.lbc <= 5 &&
      x.node.score >= 50 &&
      x.node.tone !== 'risk' &&
      num(x.stock.blowCount, 0) <= 2 &&
      num(x.stock.turnover, 0) <= 30 &&
      x.seal.sealRatio >= 0.7 &&
      !x.seal.late &&
      !x.heightCrowd &&
      !x.midTrap &&
      x.nuclear.level !== 'high' &&
      x.nuclearNext.level !== 'high' &&
      x.node.role !== 'follower' &&
      x.sector &&
      (x.sector.dataReady ||
        (num(x.sector.gatesPassed, 0) >= 1 && num(x.sector.heat, 0) >= 40))
    )
  }

  /* 一字 / 秒板：概率可能很高，但普通资金今天买不到；单列“只看不接”，
     不混进可成交晋级榜，也不当作龙头。 */
  const oneWordAll = recommendable
    .filter((x) => !x.tradableBoard && passesFrontRow(x))
    .sort(
      (a, b) =>
        b.promoProb - a.promoProb ||
        b.node.score - a.node.score
    )
  const oneWordSet = new Set(oneWordAll.map((x) => x.stock.code))

  const qualifiedAll = recommendable
    .filter((x) => x.tradableBoard && passesFrontRow(x))
    .map((x) => {
      const weakScore = num(x.stock.weak && x.stock.weak.score, 55)
      const leaderScore = round(
        clamp(
          0.42 * x.node.score +
            0.16 * x.node.heightFit +
            0.1 * x.node.capFit +
            0.14 * x.seal.score +
            0.12 * x.sectorQ +
            0.06 * weakScore -
            (x.seal.late ? 4 : 0),
          0,
          100
        ),
        1
      )
      return { ...x, leaderScore }
    })
    .sort(
      (a, b) =>
        b.promoProb - a.promoProb ||
        b.node.score - a.node.score ||
        b.leaderScore - a.leaderScore
    )
  qualifiedAll.forEach((x, i) => {
    x.rank = i + 1
  })
  const qualified = qualifiedAll.slice(0, 5)

  const qualifiedSet = new Set(qualifiedAll.map((x) => x.stock.code))
  const heightWatch = recommendable
    .filter((x) => x.lbc === maxBoard && !qualifiedSet.has(x.stock.code))
    .sort(
      (a, b) =>
        Number(b.riskLevel === 'high') - Number(a.riskLevel === 'high') ||
        b.lbc - a.lbc ||
        b.node.score - a.node.score
    )
    .slice(0, 3)
  const watchSet = new Set(heightWatch.map((x) => x.stock.code))
  const oneWordWatch = oneWordAll
    .filter((x) => !watchSet.has(x.stock.code))
    .slice(0, 3)
    .map((x) => planItemOf(x, null))
  const highNuclear = recommendable.filter(
    (x) => x.nuclear.level === 'high' || x.nuclearNext.level === 'high'
  )
  const nuclearWatch = recommendable
    .filter(
      (x) =>
        (x.nuclear.level !== 'low' || x.nuclearNext.level !== 'low') &&
        !qualifiedSet.has(x.stock.code) &&
        !watchSet.has(x.stock.code) &&
        !oneWordSet.has(x.stock.code)
    )
    .sort(
      (a, b) =>
        Number(b.nuclear.level === 'high' || b.nuclearNext.level === 'high') -
          Number(a.nuclear.level === 'high' || a.nuclearNext.level === 'high') ||
        Math.max(b.nuclear.score, b.nuclearNext.score) -
          Math.max(a.nuclear.score, a.nuclearNext.score) ||
        b.lbc - a.lbc
    )
    .slice(0, 3)
    .map((x) => {
      const nk = x.nuclear.level !== 'low' ? x.nuclear : x.nuclearNext
      return {
        code: x.stock.code,
        name: x.stock.name,
        sector: x.sector ? x.sector.name : null,
        lbc: x.lbc,
        board: nk.board,
        nuclearScore: nk.score,
        nuclearLevel: nk.level,
        reasons: nk.reasons.slice(0, 3),
        promoProb: x.promoProb
      }
    })

  function junkReasons(x) {
    const reasons = []
    const blow = num(x.stock.blowCount, 0)
    const turnover = num(x.stock.turnover, 0)
    if (x.node.tone === 'risk' || blow >= 3) {
      reasons.push(
        `炸板 ${blow} 次${turnover >= 25 ? ` / 换手 ${round(turnover, 1)}%` : ''}，封板质量不合格`
      )
    }
    if (x.nuclear.level === 'high') {
      reasons.push(`三板组核按钮风险 ${x.nuclear.score} 分：${x.nuclear.short}`)
    } else if (x.nuclearNext.level === 'high') {
      reasons.push(
        `明日冲 ${x.lbc + 1} 板，核按钮风险 ${x.nuclearNext.score} 分：${x.nuclearNext.short}`
      )
    } else if (x.nuclear.level === 'mid' || x.nuclearNext.level === 'mid') {
      const nk = x.nuclear.level === 'mid' ? x.nuclear : x.nuclearNext
      reasons.push(`缩量加速，防 ${nk.board} 板核按钮：${nk.short}`)
    }
    if (x.heightCrowd) reasons.push(`同高度 ${x.sameHeight} 家，卡位拥挤`)
    else if (x.midTrap) reasons.push(`距顶 ${maxBoard - x.lbc} 板，中位股先挨分歧`)
    if (x.seal.late) reasons.push(`首封 ${sealTimeLabel(x.stock.firstSeal)}，主动性不足`)
    if (x.seal.thin) reasons.push(`封单 ${round(x.seal.sealRatio, 2)}% 偏薄`)
    if (x.node.role === 'follower') reasons.push('节点只是梯队跟随，不是前排')
    if (!x.sector) reasons.push('无板块归属，孤立涨停')
    else if (num(x.sector.heat, 0) < 35) {
      reasons.push(`板块「${x.sector.name}」热度 ${num(x.sector.heat, 0)} 偏低`)
    }
    if (num(x.stock.floatCap, 0) / 1e8 >= 80) {
      reasons.push(`流通 ${round(num(x.stock.floatCap, 0) / 1e8, 1)} 亿，容量偏大`)
    }
    if (!reasons.length) reasons.push('综合节点 / 封板 / 板块评分不足')
    return Array.from(new Set(reasons)).slice(0, 3)
  }

  const rejectedPool = recommendable
    .filter(
      (x) =>
        x.lbc >= 2 &&
        !qualifiedSet.has(x.stock.code) &&
        !watchSet.has(x.stock.code) &&
        !oneWordSet.has(x.stock.code)
    )
    .sort(
      (a, b) =>
        b.lbc - a.lbc ||
        Number(b.node.tone === 'risk') - Number(a.node.tone === 'risk') ||
        num(b.stock.blowCount, 0) - num(a.stock.blowCount, 0) ||
        b.node.score - a.node.score
    )
  const rejectedSamples = rejectedPool.slice(0, 4).map((x) => ({
    code: x.stock.code,
    name: x.stock.name,
    sector: x.sector ? x.sector.name : null,
    lbc: x.lbc,
    nodeScore: x.node.score,
    nodeLabel: x.node.label,
    nodeTone: x.node.tone,
    category:
      x.nuclear.level === 'high'
        ? '三板组核按钮'
        : x.nuclearNext.level === 'high'
          ? '明日核按钮'
          : x.heightCrowd
            ? '同高度拥挤'
            : x.midTrap
              ? '中位断层'
              : x.node.tone === 'risk'
                ? '脏板'
                : x.seal.late
                  ? '尾盘板'
                  : x.node.role === 'follower'
                    ? '后排跟随'
                    : '杂毛',
    reasons: junkReasons(x)
  }))

  const promotionRate =
    s.promotionCore && s.promotionCore.rate != null
      ? num(s.promotionCore.rate, null)
      : s.promotion && s.promotion.overall
        ? num(s.promotion.overall.rate, null)
        : null
  const premiumAvg =
    s.premium && s.premium.avg != null && !s.premium.skip ? num(s.premium.avg, 0) : null
  const blowRate = num(s.blowRate, 0)
  const signal = s.signal || {}
  const phaseLabel = s.phase && s.phase.label ? s.phase.label : '情绪待定'
  const defense = !!signal.defense || s.phaseKey === 'ice' || s.phaseKey === 'ebb'
  const highRisk = heightWatch.some((x) => x.riskLevel === 'high')
  const divergence =
    blowRate >= 30 ||
    highRisk ||
    heightWatch.length > 0 ||
    highNuclear.length > 0 ||
    !!topGap

  const leadNames = qualified
    .slice(0, 2)
    .map((x) => x.stock.name)
    .join(' / ')
  let action
  if (!gate || gate.key === 'empty') {
    action = {
      canAct: 'no',
      label: '不能出手 · 空仓等待',
      tone: 'risk',
      position: '0 成',
      summary: `板块三关没有全过，情绪再好也缺少主线载体。明天只记录最强核心，不开新仓。`
    }
  } else if (defense) {
    action = {
      canAct: 'no',
      label: '不能出手 · 只观察核心',
      tone: 'risk',
      position: '0 成',
      summary: `情绪处在「${phaseLabel}」或防守窗口：弱势切核心抱团，只留最高板与唯一核心观察；核心不封板就空仓。`
    }
  } else if (!qualified.length) {
    action = {
      canAct: 'watch',
      label: '只观察 · 等新核心',
      tone: 'dim',
      position: '0 成观察',
      summary: `环境不差但前排全部不合格：高位脏板、后排杂毛、三板组核按钮都不接。等新的干净核心出现，不为了交易而交易。`
    }
  } else if (divergence) {
    action = {
      canAct: 'conditional',
      label: '能出手 · 只做分歧核心',
      tone: 'warn',
      position: '≤2 成，单票 ≤1 成',
      summary:
        `情绪 ${s.score == null ? '--' : s.score} 分「${phaseLabel}」，晋级 ${
          promotionRate == null ? '--' : promotionRate + '%'
        }、炸板率 ${blowRate}%，环境不差；` +
        `${topGap ? `${topGap} 板断层，` : ''}${
          heightWatch.length
            ? `高位 ${heightWatch.map((x) => x.stock.name).join('、')} 不适合接力，`
            : ''
        }${highNuclear.length ? `三板组核按钮风险 ${highNuclear.length} 只（${highNuclear
            .slice(0, 2)
            .map((x) => x.stock.name)
            .join('、')}），` : ''}` +
        `所以明天只做 ${leadNames} 的分歧回封，不追高、不接后排。`
    }
  } else if (signal.attack) {
    action = {
      canAct: 'small',
      label: '可小仓试错核心',
      tone: 'ok',
      position: '≤3 成，单票 ≤1 成',
      summary: `情绪与晋级率同步走强，结构没有明显断层。只做 ${leadNames} 的最强核心，分歧低吸 / 回封确认，不买后排补涨。`
    }
  } else {
    action = {
      canAct: 'watch',
      label: '轻仓观察核心',
      tone: 'dim',
      position: '0–1 成',
      summary: `环境属于观察窗口：只跟最强核心，等晋级率回到 35% 以上或核心分歧回封，再考虑出手。`
    }
  }
  action.blockers = []
  if (!gate || gate.key === 'empty') {
    action.blockers.push(gate && gate.detail ? gate.detail : '板块三关没有全过')
  }
  if (defense) {
    const defenseReasons = []
    if (blowRate >= 45) defenseReasons.push(`炸板率 ${blowRate}%（≥45%）`)
    if (promotionRate != null && promotionRate < 25) {
      defenseReasons.push(`主板晋级率 ${promotionRate}%（<25%）`)
    }
    if (premiumAvg != null && premiumAvg < 0 && blowRate >= 30) {
      defenseReasons.push(`溢价 ${premiumAvg}%（<0）且炸板率 ${blowRate}%（≥30%）`)
    }
    action.blockers.push(`防守窗口：${defenseReasons.join('；')}`)
  }
  if (gate && gate.key !== 'empty' && !qualified.length) {
    action.blockers.push('前排全部不合格：高位脏板 / 后排 / 三板组核按钮都不接，等新核心。')
  }
  if (gate && gate.key !== 'empty' && qualified.length && divergence && !defense) {
    action.blockers.push('分歧窗口：只做最强核心回封，不接后排、不追一致高开。')
  }
  action.scenarios = [
    {
      key: 'weak',
      title: '弱势切核心抱团',
      active: defense,
      text: `主板晋级率跌破 25% 或炸板率升破 45% 时：删除所有后排与补涨，只抱最高板 / 唯一核心；核心不封板就空仓，不低吸跟风。`
    },
    {
      key: 'diverge',
      title: '分歧切核心',
      active: divergence && !defense,
      text: `高位出现炸板或断板时：只做最强核心的回封 / 分时转强，不接中位股和后排；核心不回封，当天不交易。`
    }
  ]
  action.triggers = [
    `竞价：${leadNames || '核心候选'} 高开 1%–4%，竞价额 ≥ 今日成交 3%，同板块至少 1 只核心同步红盘；否则放弃。`,
    '开盘：只等核心分歧回封 / 分时均线转强；高开秒板不追，后排补涨不做。',
    '风控：主板晋级率 <25% 或炸板率 ≥45%（溢价 <0 且炸板率 ≥30%），或最高板断板，当天直接空仓。',
    '新周期：若出现新题材 ≥ 3 家首板且龙头一字，老核心降为观察，等第二日确认。'
  ]
  action.doNot = [
    ...highNuclear.slice(0, 2).map((x) => {
      const nk = x.nuclear.level === 'high' ? x.nuclear : x.nuclearNext
      return `不接 ${x.stock.name}：三板组核按钮风险 ${nk.score} 分，${nk.short}`
    }),
    ...heightWatch
      .filter((x) => !highNuclear.includes(x))
      .slice(0, 2)
      .map((x) => `不接 ${x.stock.name}：${x.riskShort}`),
    ...rejectedPool
      .filter((x) => x.lbc >= 3 && x.nuclear.level !== 'high' && x.nuclearNext.level !== 'high')
      .slice(0, 1)
      .map((x) => `不接 ${x.stock.name}（${x.lbc} 板）：${junkReasons(x)[0]}`),
    ...(topGap ? [`不把 ${topGap} 板断层期的孤板默认当总龙头`] : []),
    '不做首板后排 / 补涨杂毛；不在一致高开时追核心'
  ].slice(0, 5)

  const leaderRanked = qualifiedAll
    .slice()
    .sort((a, b) => b.leaderScore - a.leaderScore || b.promoProb - a.promoProb)
  let leader = null
  if (leaderRanked.length) {
    const x = leaderRanked[0]
    const base = planItemOf(x, x.rank)
    leader = {
      ...base,
      tag: x.lbc >= maxBoard ? '空间核心' : '接棒核心候选',
      note:
        (x.lbc >= maxBoard
          ? `当前空间核心，但高位分歧放大；只做回封确认，不接一致加速。`
          : `当前是 ${x.lbc} 板核心，距最高板 ${maxBoard - x.lbc} 板；只有最高板断板、且自身分歧回封，才谈接棒，不是现在就能追。`) +
        (x.tradableBoard ? '' : ' 今日一字 / 秒板，明日只能看竞价换手，不给舒服买点。'),
      why: [
        ...base.why,
        `合格前排中龙头评分 ${x.leaderScore} 第一，晋级估算 ${x.promoProb}%`
      ].slice(0, 5)
    }
  }

  const spaceDetail = heightWatch.length
    ? heightWatch
        .map((x) => `${x.stock.name} ${x.lbc} 板：${x.riskShort}`)
        .join('；')
    : '结构待确认'
  const calibrationUsedGlobal = !!calModel
  const calMetrics = cal && cal.model && cal.model.metrics ? cal.model.metrics : null
  const calTop =
    calMetrics && calMetrics.modelTopDecile ? calMetrics.modelTopDecile : null
  const threeBoardItems = recommendable.filter((x) => x.lbc === 3)
  const threeBoardText = threeBoardItems.length
    ? threeBoardItems
        .map((x) => `${x.stock.name}（${x.riskShort}${x.midTrap ? ' / 中位断层' : ''}）`)
        .join('、')
    : '3 板断档'
  const trigCal = cal && cal.trigger && cal.trigger.sampleRows ? cal.trigger : null
  const pctOrDash = (v) => (v == null ? '--' : `${v}%`)
  const sgnOrDash = (v) => (v == null ? '--' : `${v > 0 ? '+' : ''}${v}%`)
  const review = [
    `情绪：涨停 ${num(s.limitUp, 0)} 家，炸板率 ${blowRate}%，昨日涨停溢价 ${
      premiumAvg == null ? '待更新' : round(premiumAvg, 2) + '%'
    }，${phaseLabel} / ${signal.label || '观察窗口'}。`,
    `高度：最高 ${maxBoard} 板 ${spaceCount} 家（${spaceDetail}）；${
      topGap ? `${topGap} 板断层，` : ''
    }3 板 ${threeBoardCount} 家，2 板 ${twoBoardCount} 家。`,
    `中位：${threeBoardText}。2 板同高度竞争激烈，只留封板最干净、板块有共振的核心。`,
    `前排：2 板+ ${recommendable.filter((x) => x.lbc >= 2).length} 只，可成交合格 ${
      qualifiedAll.length
    } 只${
      qualified.length
        ? `（${qualified
            .slice(0, 3)
            .map((x) => x.stock.name)
            .join('、')}${qualifiedAll.length > 3 ? ' 等' : ''}）`
        : ''
    }${oneWordAll.length ? `；一字 / 秒板另列 ${oneWordAll.length} 只，只看不接` : ''}；剔除 ${
      rejectedPool.length + heightWatch.length
    } 只（高位观察 ${heightWatch.length} · 后排剔除 ${rejectedPool.length}）。`,
    `风险：三板组核按钮 ${highNuclear.length} 只${
      highNuclear.length
        ? `（${highNuclear
            .slice(0, 3)
            .map((x) => x.stock.name)
            .join('、')}）`
        : ''
    }；同高度拥挤只是卡位竞争，不是三板组，两个口径不混用。`,
    cal && calMetrics
      ? `校准：${cal.days} 个交易日 / ${cal.samples} 个样本，走样本外 ${calMetrics.testDays} 天；Top10% 晋级 ${
          calTop ? calTop.rate + '%' : '--'
        } vs 基准 ${calMetrics.baseRate}%，Brier ${calMetrics.modelBrier} vs ${
          calMetrics.baselineBrier
        }。模型权重 ${calWeight}${calContModel ? `；2 板+ 专属模型权重 ${calContWeight}` : ''}，只校准排序，不是胜率。`
      : '校准：历史样本不足或未通过走样本外检验，晋级估算仍只用规则口径。',
    ...(trigCal
      ? [
          `触发带：高开 1%–4% 后按开盘→收盘统计，全样本触发 ${trigCal.all.triggers} 次，胜率 ${pctOrDash(
            trigCal.all.winRate
          )}、均值 ${sgnOrDash(trigCal.all.avgRet)}；1–2 板弱封每日 Top5 触发 ${
            trigCal.rules.weakSealTop5.triggers
          } 次，胜率 ${pctOrDash(trigCal.rules.weakSealTop5.winRate)}、均值 ${sgnOrDash(
            trigCal.rules.weakSealTop5.avgRet
          )}；旧早封口径近似触发 ${trigCal.rules.earlySeal12.triggers} 次，胜率 ${pctOrDash(
            trigCal.rules.earlySeal12.winRate
          )}、均值 ${sgnOrDash(trigCal.rules.earlySeal12.avgRet)}，已下线并改为弱封转强观察。`
        ]
      : []),
    '口径：涨停家数与高度统计为全市场；推荐、晋级榜、龙头与明日待选剔除科创板 688/689、创业板 300/301 的 20cm 与北交所 4/8/92 的 30cm。'
  ]

  return {
    generatedAt: new Date().toISOString(),
    headline: `${phaseLabel} · ${signal.label || '观察窗口'}：${maxBoard} 板 ${spaceCount} 家，${
      topGap ? `${topGap} 板断层，` : ''
    }2 板 ${twoBoardCount} 家；前排合格 ${qualifiedAll.length} 只。`,
    action,
    leader,
    promotionRank: qualified.map((x) => planItemOf(x, x.rank)),
    hotshot: buildHotshotSection(recommendable, cal),
    heightWatch: heightWatch.map((x) => planItemOf(x, null)),
    oneWordWatch,
    nuclearWatch,
    rejected: {
      total: rejectedPool.length,
      samples: rejectedSamples
    },
    review,
    heights: Array.from(sameHeightMap.entries())
      .sort((a, b) => b[0] - a[0])
      .slice(0, 8)
      .map(([lbc, count]) => ({ lbc, count })),
    maxBoard,
    spaceCount,
    topGap,
    firstCount,
    twoBoardCount,
    threeBoardCount,
    heightCrowdCount: items.filter((x) => x.heightCrowd).length,
    oneWordCount: oneWordAll.length,
    nuclearHighCount: highNuclear.length,
    qualifiedCount: qualifiedAll.length,
    rejectedCount: rejectedPool.length + heightWatch.length,
    baseRates: { first: firstBase, continuation: contBase },
    calibration: calibrationSummary(cal),
    notes: [
      ...(gate && gate.provisional
        ? [
            '盘中口径：涨停池、晋级率、炸板率与板块家数会随封板数变化；本文的“空仓 / 能出手”在 14:30 前只是盘中快照，收盘后以定稿为准。'
          ]
        : []),
      calibrationUsedGlobal
        ? `晋级概率 = 规则估算（晋级率平滑先验 × 高度 × 质量 × 瑕疵）× ${round(
            1 - calWeight,
            2
          )} + 历史校准模型 × ${calWeight}${calContModel ? `；2 板+ 改用只用连板样本训练的专属模型，权重 ${calContWeight}` : ''}；模型用首封、封流比、封成比、炸板、流通盘、板块梯队与市场环境，走样本外达标才启用。是排序工具，不是胜率。`
        : '晋级概率 = 今日实测晋级率平滑先验 × 高度系数 × 前排质量 × 瑕疵折扣；历史校准未通过走样本外检验，暂不参与。是排序工具，不是胜率，误差很大。',
      cal && calMetrics
        ? `校准样本 ${cal.days} 个交易日 / ${cal.samples} 只，2 板+ 子样本 ${
            calMetrics.continuation ? calMetrics.continuation.samples : '--'
          } 只；若只对首板有效、对连板无效，权重会自动归零。样本仍薄，风格切换会失效。`
        : '历史涨停池只能回溯约 15 个交易日；样本不足时明确不启用校准，不用“模型”包装规则。',
      ...(trigCal
        ? [
            `触发带体检样本 ${trigCal.sampleRows} 行 / ${trigCal.days} 个交易日（${
              trigCal.fromDate || '--'
            }–${trigCal.toDate || '--'}）：按“板位 × 封板形态”画像统计 1%–4% 高开后的开→收；负期望画像只写入风险提示并移出隔夜三强与准备池，不改变晋级榜排序。同批样本事后统计，不是胜率承诺。`
          ]
        : []),
      contTotal < 10
        ? `今日连板晋级实测样本仅 ${contTotal} 只（${contPromoted}/${contTotal}），平滑后 ${contBase}% 主要受先验约束；小样本不能外推为明日真实胜率。`
        : `今日连板晋级实测 ${contPromoted}/${contTotal}（${contBase}%），已做先验平滑，仍需明日竞价与板块共振验证。`,
      `首板 ${firstCount} 家不逐一给概率，只统计首板→二板整体水平（平滑后 ${firstBase}%）。`,
      '一字 / 秒板（9:25–9:30 首封且 0 炸板）不进入可成交晋级榜与龙头，单列「只看不接」；概率仍可参考，但普通资金难有买点，不能用买不到的样本给执行排序。',
      '三板组不是“同高度三板”：指小盘冷门票用一字 / T 字缩量加速到 3–4 板，封单极大、没有板块主线、从未分歧，随后在竞价撤单往下砸（核按钮），常见天地板 / A 杀。高风险不进前排与预警，只列观察。',
      '同高度 ≥2 且非最高板只是“同高度拥挤”，是卡位竞争；距顶 ≥2 板是“中位断层”。两者都不是三板组。',
      '弱势切核心抱团、分歧切核心：都只做最强核心，后排杂毛不参与。',
      '研究用途，不构成投资建议；样本外失效、风格切换都可能导致亏损。'
    ]
  }
}

/* 准备池统一公式：基因 30 + 基础 14 + 热度 10 + 弱转强 8 + 情绪 10 + 节点 12 + 高度 10 + 市值 6 */
function prepBaseScore({ gene, base, heat, weak, sentimentFit, node, heightFit, capFit }) {
  return Math.round(
    clamp(
      0.3 * num(gene, 50) +
        0.14 * num(base, 50) +
        0.1 * num(heat, 40) +
        0.08 * num(weak, 50) +
        0.1 * num(sentimentFit, 50) +
        0.12 * num(node, 45) +
        0.1 * num(heightFit, 50) +
        0.06 * num(capFit, 50),
      0,
      99
    )
  )
}

/* ------------------------------------------------------------------ *
 * 准备池候选：选股结果 + 各主线板块龙头 + 各板块强封核心
 * 选股分会被炸板 / 过热换手重罚，龙头可能因此掉出前 8；
 * 准备池必须把板块最高板龙头找回来，并把罚分原因明示，而不是静默消失。
 * 同时补入“不是板块最高板、但封板质量更干净”的核心票（如 2 板 0 炸、封单厚、换手低），
 * 否则只看龙头会漏掉真正的连板核心，把分歧中军排到第一。
 * ------------------------------------------------------------------ */

function coreAdjustOf(stock, sector) {
  const blow = num(stock && stock.blowCount, 0)
  const turnover = num(stock && stock.turnover, 0)
  const capYi = num(stock && stock.floatCap, 0) / 1e8
  const amountYi = num(stock && stock.amount, 0) / 1e8
  const sealRatio = num(stock && stock.sealRatio, 0)
  const minutes = sealMinutesFromOpen(stock && stock.firstSeal)
  const lbc = num(stock && stock.lbc, 0)

  const penalties = []
  let total = 0
  function add(points, text) {
    if (points > 0) {
      total += points
      penalties.push(`${text} -${points}`)
    }
  }

  add(Math.min(24, blow * 4), `炸板 ${blow} 次`)
  if (turnover > 20) add(Math.min(14, Math.round((turnover - 20) * 0.6)), `换手 ${round(turnover, 1)}% 过热`)
  if (sealRatio > 0 && sealRatio < 1) add(6, `封单 ${round(sealRatio, 2)}% 偏薄`)
  if (capYi > 0 && capYi < 20) add(4, '流通盘 <20 亿')
  if (minutes > 60) add(4, '首封晚于 10:30')
  if (lbc >= 5) add(6, '高位 5 板+')

  const mid = (capYi >= 80 && amountYi >= 10) || capYi >= 200
  if (mid) add(4, '容量中军')

  let label = '核心先锋'
  if (lbc >= 5 && (blow >= 3 || turnover >= 35)) label = '高位分歧'
  else if (mid) label = '容量中军'
  else if (blow > 0 || turnover > 20) label = '分歧转强'

  return {
    total: Math.min(60, total),
    penalties,
    label,
    mid,
    strongSeal:
      blow === 0 &&
      sealRatio >= 1.5 &&
      turnover <= 20 &&
      minutes <= 60 &&
      lbc >= 2,
    capYi: round(capYi, 1),
    amountYi: round(amountYi, 1)
  }
}

function candidateUniverse(dashboard) {
  const sectors = (dashboard.sectors && dashboard.sectors.all) || []
  const sectorByKey = new Map(sectors.map((s) => [s.key, s]))
  const entries = new Map()
  const picks = dashboard.picks || []
  const ordered = picks
    .filter((p) => p && p.role !== 'mid')
    .concat(picks.filter((p) => p && p.role === 'mid'))
  for (const p of ordered) {
    if (!p || !p.code || entries.has(p.code)) continue
    entries.set(p.code, { stock: p, sector: sectorByKey.get(p.sectorKey) || null })
  }
  for (const sector of sectors) {
    const leader = sector && sector.leader
    if (!leader || !leader.code || entries.has(leader.code)) continue
    const relevant = sector.dataReady || sector.group === 'main' || sector.group === 'new'
    if (!relevant) continue
    if (!(sector.maxBoard >= 2) && !sector.dataReady) continue
    entries.set(leader.code, {
      stock: {
        ...leader,
        sector: sector.name,
        sectorKey: sector.key,
        role: 'dragon',
        roleLabel: sector.maxBoard >= 2 ? '板块龙头' : '首板先锋',
        baseScore: null,
        fromSectorLeader: true
      },
      sector
    })
  }
  for (const sector of sectors) {
    const relevant = sector.dataReady || sector.group === 'main' || sector.group === 'new'
    if (!relevant) continue
    if (num(sector.heat, 0) < 45) continue
    for (const stock of sector.stocks || []) {
      if (!stock || !stock.code) continue
      if (!/^\d{6}$/.test(stock.code)) continue
      if (/ST|退/i.test(stock.name || '')) continue
      if (num(stock.lbc, 0) < 2) continue
      if (num(stock.price, null) == null) continue
      const core = coreAdjustOf(stock, sector)
      const existing = entries.get(stock.code)
      if (existing) {
        /* 中军 pick 来自实时成分股，连板 / 首封 / 封单口径都是 0；
         * 同票若也在涨停池连板，改用涨停池数据重算，避免被旧口径挤出准备池 */
        if (num(existing.stock.lbc, 0) >= num(stock.lbc, 0)) continue
        const merged = {
          ...existing.stock,
          ...stock,
          sector: sector.name,
          sectorKey: sector.key,
          role: 'core',
          roleLabel: core.label,
          baseScore: null,
          coreClass: core.label,
          fromCoreScan: true
        }
        /* 旧基因分是按 0 板 / 首封 -- 算的，删掉让 prepRank 用涨停池数据重算 */
        delete merged.gene
        entries.set(stock.code, { stock: merged, sector })
        continue
      }
      entries.set(stock.code, {
        stock: {
          ...stock,
          sector: sector.name,
          sectorKey: sector.key,
          role: 'core',
          roleLabel: core.label,
          baseScore: null,
          coreClass: core.label,
          fromCoreScan: true
        },
        sector
      })
    }
  }
  return { entries: Array.from(entries.values()), sectorByKey }
}

/* 准备池排序：只收 2 板以上连板核心；多因子后做核心修正 */
function prepRank(entries, sentiment, profile) {
  return entries
    .filter((e) => e.stock && num(e.stock.price, null) != null)
    /* 准备池 / 隔夜推荐只做主板；20cm 与北交所留给用户自己复盘，不进入推荐 */
    .filter((e) => !is20cmCode(e.stock.code) && !isBseCode(e.stock.code))
    .filter((e) => num(e.stock.lbc, 0) >= 2)
    .filter((e) => {
      const s = e.sector
      if (!s) return false
      if (s.dataReady) return true
      const heat = num(s.heat, 0)
      const gates = num(s.gatesPassed, 0)
      return (s.group === 'main' || s.group === 'new') && heat >= 40 && gates >= 1
    })
    .map((e) => {
      const sector = e.sector
      const gene =
        e.stock.gene ||
        geneScore({
          stock: e.stock,
          sector,
          weak: e.stock.weak,
          sentiment,
          profile
        })
      const base = num(
        e.stock.baseScore != null ? e.stock.baseScore : e.stock.score,
        gene.fit && gene.fit.staticScore != null ? gene.fit.staticScore : 60
      )
      const heat = sector && sector.heat != null ? sector.heat : 40
      const weakScore = gene.weak && gene.weak.score != null ? gene.weak.score : 50
      const node = nodeModelOf(
        { ...e.stock, weak: e.stock.weak || gene.weak || null },
        sector,
        sentiment
      )
      const basePrep = prepBaseScore({
        gene: gene.score,
        base,
        heat,
        weak: weakScore,
        sentimentFit: node.sentimentFit,
        node: node.score,
        heightFit: node.heightFit,
        capFit: node.capFit
      })
      const core = coreAdjustOf(e.stock, sector)
      const prepScore = Math.round(clamp(basePrep - core.total, 0, 99))
      return { ...e, gene, core, node, basePrep, prepScore }
    })
    .sort(
      (a, b) =>
        b.prepScore - a.prepScore ||
        a.core.total - b.core.total ||
        b.node.score - a.node.score ||
        b.gene.score - a.gene.score
    )
}

/* 下一场竞价准备池：取最强 5 只，逐只解释入选原因与风险 */
function buildPreview(dashboard, profile) {
  const sentiment = dashboard.sentiment
  const ranked = prepRank(candidateUniverse(dashboard).entries, sentiment, profile)
  return ranked
    .filter((x) => x.prepScore >= 40)
    .slice(0, 5)
    .map(({ stock: p, sector, gene, core, node, basePrep, prepScore }, i) => {
    const fit = gene.fit
    const close = num(p.price, null)
    const limitRatio = limitRatioFor(p.code)
    const limitUp = close == null ? null : round(close * (1 + limitRatio), 2)
    const base = num(
      p.baseScore != null ? p.baseScore : p.score,
      fit && fit.staticScore != null ? fit.staticScore : 60
    )
    const heat = sector && sector.heat != null ? sector.heat : null
    const acceptable =
      !!(sector && sector.dataReady) &&
      fit.score >= 55 &&
      num(p.score != null ? p.score : base, 0) >= 65 &&
      p.lbc >= 2 &&
      p.lbc <= 5 &&
      !(p.blowCount > 0) &&
      node.score >= 50 &&
      node.tone !== 'risk'
    const coreWhy =
      core.total > 0
        ? `核心修正 -${core.total}：${core.penalties.join(' · ')}`
        : `核心校验：无炸板/过热/薄封扣分，${core.label}`
    const nodeLine =
      `节点 ${node.label} ${node.score}：${node.why[0] || '节点中性'}` +
      ` · 情绪适配 ${node.sentimentFit} / 高度适配 ${node.heightFit} / 市值适配 ${node.capFit}`
    const why = [
      `准备池 ${prepScore} 分（修正前 ${basePrep}）：基因 ${gene.score} / 基础分 ${base} / 热度 ${heat == null ? '--' : heat} / 弱转强 ${gene.weak ? gene.weak.label : '--'}`,
      nodeLine,
      coreWhy,
      ...(p.fromSectorLeader
        ? [`${sector ? sector.name : p.sector || '板块'} ${p.lbc} 板龙头，被炸板 / 换手惩罚后仍纳入核验`]
        : []),
      ...(p.fromCoreScan
        ? [`板块内${core.strongSeal ? '强封核心' : '连板补充'}（非最高板）：${p.lbc} 板 · ${p.blowCount === 0 ? '0 炸板' : `炸 ${p.blowCount} 次`} · 换手 ${round(p.turnover, 1)}%`]
        : []),
      ...(gene.why || [])
    ]
    return {
      rank: i + 1,
      code: p.code,
      name: p.name,
      sector: p.sector || (sector ? sector.name : null),
      sectorKey: p.sectorKey,
      role: p.role,
      roleLabel: p.roleLabel,
      coreLabel: core.label,
      coreAdjust: core.total,
      corePenalties: core.penalties,
      coreWhy,
      strongSeal: !!core.strongSeal,
      fromCoreScan: !!p.fromCoreScan,
      node,
      nodeScore: node.score,
      nodeLabel: node.label,
      nodeTone: node.tone,
      nodeWhy: node.why,
      nodeRisks: node.risks,
      nodeSummary: node.summary,
      sentimentFit: node.sentimentFit,
      capFit: node.capFit,
      heightFit: node.heightFit,
      marketMax: node.maxBoard,
      nodeGap: node.gap,
      lbc: p.lbc,
      price: close,
      limitRatio,
      boardRule: boardRuleLabel(p.code),
      limitUp,
      score: num(p.score, 0),
      baseScore: base,
      basePrep,
      prepScore,
      geneScore: gene.score,
      weak: p.weak || gene.weak || null,
      weakLabel: gene.weakLabel,
      observation: !acceptable,
      acceptable,
      firstSealLabel: p.firstSealLabel,
      sealRatio: p.sealRatio,
      turnover: p.turnover,
      floatCap: p.floatCap,
      heat,
      dataReady: !!(sector && sector.dataReady),
      tags: [
        ...(acceptable ? ['隔夜候选'] : ['观察池']),
        ...(p.roleLabel ? [p.roleLabel] : []),
        core.label,
        ...(node.tone === 'risk' ? ['节点风险'] : []),
        ...(core.strongSeal ? ['强封核心'] : []),
        ...(gene.tags || [])
      ]
        .filter((v, idx, arr) => arr.indexOf(v) === idx)
        .slice(0, 6),
      factors: gene.factors,
      why: why.slice(0, 7),
      risks: Array.from(
        new Set([
          ...(gene.risks || []),
          ...(node.risks || []),
          ...(core.mid ? ['容量中军，短线弹性弱于小盘核心'] : []),
          ...(core.label === '高位分歧' ? ['高位分歧，次日只观察不接力'] : []),
          ...(p.fromCoreScan ? ['非板块最高板，需同板块龙头同步走强'] : [])
        ])
      ).slice(0, 5),
      fit,
      plan: [
        '明日竞价高开 1%–4% 才执行；高于 6% 放弃，低于 -2% 放弃',
        '竞价额不低于今日成交 3%，同板块至少 1 只核心同步高开',
        `涨停价参考 ${limitUp == null ? '--' : limitUp}（${boardRuleLabel(p.code)}），只挂条件单，不追一字`,
        '催化未核验不下单；开盘跌破分时均线先退出'
      ]
    }
  })
}

/* 把 9:15–9:30 的路径压成一句人话；说“9:15”必须有 9:15 的样本，否则用实际记录时间 */
function auctionPathLabel(p) {
  if (!p) return ''
  const sign = (v) => `${v > 0 ? '+' : ''}${round(v, 2)}%`
  if (p.weakToStrong) {
    return `${p.minAt} 最低 ${sign(p.minPct)} → 现在 ${sign(p.lastPct)}，拉升 ${round(p.pull, 1)} 点`
  }
  if (p.underwater) {
    const move = p.pull >= 0 ? `回升 ${round(p.pull, 1)} 点` : `仍低 ${round(-p.pull, 1)} 点`
    return `${p.minAt} 最低 ${sign(p.minPct)} → 现在 ${sign(p.lastPct)}，${move}`
  }
  return `${p.firstAt} 起 ${sign(p.firstPct)} → 现在 ${sign(p.lastPct)}`
}

/* ------------------------------------------------------------------ *
 * 盘前主线卡：昨日收盘主线 + 今日竞价强弱 + 新闻线索
 *  - 只描述事实与条件，不写“必涨”“催化确定”这类结论
 *  - 新闻只做线索，真假 / 受益逻辑 / 是否被资金认可仍须人工核验
 *  - 不改变严格三关：卡片再强，三关未过仍按空仓 / 观察处理
 * ------------------------------------------------------------------ */

const PREMARKET_PLAN = {
  main: '主升看核心承接：高开 2–5%、竞价额达到昨日成交 3% 才跟；冲高不封不追。',
  revival: '二波第一天一致性强，只做核心，不接高开 >7% 的加速。',
  seed: '首日爆发只有广度没有高度，等 2 板确认；不把首板潮当主线。',
  ferment: '发酵中看核心能否继续晋级；核心竞价转弱就放弃。',
  rebound: '退潮反抽不是新主线，只观察，不接力。',
  fade: '退潮期不接飞刀，等情绪修复。',
  watch: '观察层：等竞价与开盘承接确认，不提前下单。',
  quiet: '冷清，不硬凑。'
}

let premarketBaseCache = { key: '', at: 0, data: null }
const PREMARKET_BASE_TTL = 10 * 60 * 1000

function ladderTextOf(ladder) {
  if (!ladder) return '梯队未知'
  const high = num(ladder.high, 0)
  const mid = num(ladder.mid, 0)
  const first = num(ladder.first, 0)
  if (ladder.complete) return `梯队完整（3板+ ${high} / 2板 ${mid} / 首板 ${first}）`
  if (high && !mid) return `有 ${high} 家 3 板+，但 2 板断层`
  if (!high && mid) return `无 3 板，2 板 ${mid} 家`
  if (!high && !mid) return '全是首板，没有连板高度'
  return `3板+ ${high} / 2板 ${mid} / 首板 ${first}`
}

/* 盘前卡必须用“已收盘的上一交易日”，不能把 9:25 刚写进涨停池的今日一字当成昨日主线 */
async function loadPremarketBase(dashboard, now) {
  const today = dateStamp(now)
  const market = marketStatus(now)
  const latest = await getLatestTradingPool(today)
  if (!latest || !latest.items || !latest.items.length) return null

  let settled = latest
  if (
    latest.date === today &&
    ['preopen', 'auction', 'waiting'].includes(market.key)
  ) {
    const prev = await getPrevTradingPool(today)
    if (!prev || !prev.items || !prev.items.length) return null
    settled = prev
  }

  if (
    premarketBaseCache.key === settled.date &&
    Date.now() - premarketBaseCache.at < PREMARKET_BASE_TTL &&
    premarketBaseCache.data
  ) {
    return premarketBaseCache.data
  }

  const prev = await getPrevTradingPool(settled.date)
  const mainline = buildMainline({
    pool: settled.items,
    prevPool: prev && prev.items ? prev.items : [],
    tradeDate: settled.date,
    prevTradeDate: prev ? prev.date : null,
    sectors: (dashboard.sectors && dashboard.sectors.all) || [],
    calibration: peekPromotionCalibration()
  })
  if (!mainline) return null

  const data = { settled, prev: prev || null, mainline }
  premarketBaseCache = { key: settled.date, at: Date.now(), data }
  return data
}

async function buildPremarket({ dashboard, stage, live = [], now = beijingNow() }) {
  if (!stage || stage.key === 'intraday') return null
  let base = null
  try {
    base = await loadPremarketBase(dashboard, now)
  } catch (err) {
    return null
  }
  if (!base || !base.mainline || !base.mainline.clusters.length) return null

  const clusters = base.mainline.clusters.slice(0, 4)
  const [meta, ...newsLists] = await Promise.all([
    ensureNews(1200),
    ...clusters.map((c) => getClusterCatalysts(c.key, 1200).catch(() => []))
  ])

  const liveMap = new Map((live || []).map((x) => [x.code, x]))
  const today = dateStamp(now)
  const dayWord = base.settled.date === today ? '今日' : '昨日'
  const preview = stage.key === 'off'
  /* 分支名 → 板块 key：前端据此把人工核验过的催化挂到盘前卡上 */
  const sectorKeyByName = new Map(
    ((dashboard.sectors && dashboard.sectors.all) || []).map((s) => [s.name, s.key])
  )

  const cards = clusters.map((c, idx) => {
    const members = (c.members || [])
      .map((m) => {
        const q = liveMap.get(m.code)
        const pct = q && Number.isFinite(q.pct) ? round(q.pct, 2) : null
        return {
          code: m.code,
          name: m.name,
          sector: m.sector,
          lbc: m.lbc,
          amount: m.amount,
          turnover: m.turnover,
          oneWord: !!m.oneWord,
          buyable: !!m.buyable,
          sealFund: m.sealFund,
          firstSealLabel: m.firstSealLabel,
          blowCount: m.blowCount,
          pct
        }
      })
      .sort(
        (a, b) =>
          num(b.lbc, 1) - num(a.lbc, 1) ||
          num(b.amount, 0) - num(a.amount, 0)
      )

    const quoted = members.filter((m) => m.pct != null)
    const strong = quoted.filter((m) => m.pct >= 2)
    const weak = quoted.filter((m) => m.pct <= -2)
    const nearLimit = quoted.filter((m) => m.pct >= 9.5)
    const leaderCode = c.roles && c.roles.leader ? c.roles.leader.code : null
    const core =
      members.find((m) => m.code === leaderCode) || quoted[0] || members[0] || null

    let auctionLine
    if (preview) {
      auctionLine = `明日竞价重点：核心能否高开 2–5%、竞价额是否达到${dayWord}成交的 3%；不满足就放弃。`
    } else if (!quoted.length) {
      auctionLine =
        stage.key === 'preopen'
          ? '今日竞价未开始：9:20 后看核心是否高开 2–5%、竞价额是否达到昨日成交的 3%。'
          : '今日竞价行情尚未覆盖核心池：不猜方向，等 9:20 后再看真实挂单。'
    } else {
      const tag =
        stage.key === 'trial'
          ? '9:15 试撮，可撤单'
          : stage.key === 'locked'
            ? '9:20 锁单'
            : stage.key === 'final'
              ? '9:25 定稿'
              : stage.label
      auctionLine =
        `今日竞价（${tag}）：核心池 ${quoted.length}/${members.length} 只有效，` +
        `${strong.length} 只高开 ≥2%，${weak.length} 只低开 ≤-2%` +
        `${nearLimit.length ? `，${nearLimit.length} 只贴涨停` : ''}` +
        `${core && core.pct != null ? `；核心 ${core.name} ${core.pct > 0 ? '+' : ''}${core.pct}%` : ''}。`
    }

    return {
      key: c.key,
      label: c.label,
      stage: c.stage,
      stageLabel: c.stageLabel,
      stageTone: c.stageTone,
      score: c.score,
      todayCount: c.todayCount,
      prevCount: c.prevCount,
      maxBoard: c.maxBoard,
      memberCount: c.memberCount || members.length,
      ladder: c.ladder,
      branches: (c.branches || []).map((b) => ({
        name: b.name,
        key: sectorKeyByName.get(b.name) || null
      })),
      members,
      catalysts: newsLists[idx] || [],
      stageText: `${dayWord} ${c.todayCount} 家涨停（前日 ${c.prevCount} 家），最高 ${c.maxBoard} 板，${ladderTextOf(c.ladder)}。${auctionLine}`,
      plan: PREMARKET_PLAN[c.stage] || PREMARKET_PLAN.watch,
      risks: (c.risks || []).slice(0, 2),
      roles: {
        leader: c.roles && c.roles.leader
          ? { name: c.roles.leader.name, code: c.roles.leader.code }
          : null,
        companion: c.roles && c.roles.companion
          ? { name: c.roles.companion.name, code: c.roles.companion.code }
          : null
      },
      auction: {
        quoted: quoted.length,
        strong: strong.length,
        weak: weak.length,
        nearLimit: nearLimit.length,
        core: core ? { name: core.name, pct: core.pct, lbc: core.lbc } : null
      }
    }
  })

  let mode = 'preview'
  let modeLabel = '明日盘前预演'
  let note =
    '收盘定稿后生成，明早 9:15 前按此准备；竞价开始后以实时承接为准，不提前下单。'
  if (stage.key === 'preopen') {
    mode = 'preopen'
    modeLabel = '9:15 前'
    note = '竞价未开始：先看昨日主线与新闻线索，9:20 后再看真实挂单。'
  } else if (stage.key === 'trial') {
    mode = 'trial'
    modeLabel = '9:15 试撮'
    note = '9:15–9:20 可撤单，价格与匹配量不作数；只记录方向，不当确认。'
  } else if (stage.key === 'locked') {
    mode = 'locked'
    modeLabel = '9:20 锁单'
    note = '9:20–9:25 不可撤单，竞价参考价值最高，但仍要 9:30 承接确认。'
  } else if (stage.key === 'final') {
    mode = 'final'
    modeLabel = '9:25 定稿'
    note = '竞价已定稿：高开只是起点，9:30 后承接才决定是否参与。'
  }

  return {
    mode,
    modeLabel,
    asOf: hhmm(now),
    tradeDate: base.settled.date,
    tradeDateLabel: base.mainline.tradeDateLabel,
    dayWord,
    cards,
    topNews: getTopNews(5),
    newsAt: meta ? meta.at : null,
    newsError: meta ? meta.error : '',
    note,
    source: '昨日涨停池 + 链级聚类 + 东方财富新闻搜索 / 7x24；新闻未核验'
  }
}

async function buildAuction({ dashboard, profile = null, now = beijingNow() }) {
  const market = marketStatus(now)
  const stage = auctionStage(market)
  const latest = await getLatestTradingPool(dateStamp(now))
  const pool = latest && latest.items ? latest.items : []
  const sectorByName = new Map(
    (dashboard.sectors && dashboard.sectors.all ? dashboard.sectors.all : []).map((s) => [s.name, s])
  )
  const sectorByKey = new Map(
    (dashboard.sectors && dashboard.sectors.all ? dashboard.sectors.all : []).map((s) => [s.key, s])
  )
  const sectorList = (dashboard.sectors && dashboard.sectors.all) || []
  const todayStamp = dateStamp(now)
  /* 9:25 之后东财涨停池已会写入今天的竞价一字板：此时 latest 是今天，不是昨天 */
  const latestIsToday = !!(latest && latest.date === todayStamp)
  const prevContext = dashboard.prevContext || null
  const prevPool = (prevContext && prevContext.zt) || []
  const prevByCode = new Map(prevPool.map((s) => [s.code, s]))
  /* 收盘后顺带预建明天的反包观察池；不阻塞当前看板 */
  ensureReversalWatch(todayStamp, now)
  const reversalPeek = peekReversalWatch()

  if (!stage.active) {
    const premarket = await buildPremarket({ dashboard, stage, live: [], now })
    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      market,
      stage,
      tradeDate: latest ? latest.date : dashboard.tradeDate,
      tradeDateLabel: latest ? normalizeDateLabel(latest.date) : dashboard.tradeDateLabel,
      sentiment: {
        score: dashboard.sentiment ? dashboard.sentiment.score : null,
        phaseKey: dashboard.sentiment ? dashboard.sentiment.phaseKey : null,
        phase: dashboard.sentiment ? dashboard.sentiment.phase : null
      },
      gate: dashboard.gate,
      nodeBoard: buildNodeBoard(dashboard.sentiment),
      active: false,
      intraday: false,
      universe: pool.length,
      strongCount: 0,
      watchCount: 0,
      candidates: [],
      alertBoard: [],
      alertBoardReady: false,
      reversalBoard: [],
      sectorStrong: [],
      auctionAnalysis: auctionAnalysisIdle(stage.key),
      premarket,
      spillBoard: [],
      spillMeta: spillEmptyMeta(stage.key, '非交易时段不计算板块溢出；只在 9:25–9:30 竞价定稿后生成。'),
      reversalWatch: reversalPeek
        ? {
            sourceDate: reversalPeek.sourceDate,
            sourceDateLabel: normalizeDateLabel(reversalPeek.sourceDate),
            builtAt: new Date(reversalPeek.builtAt).toISOString(),
            count: reversalPeek.items.length,
            items: reversalPeek.items.slice(0, 6)
          }
        : null,
      tail: tailBoardFromSnapshot(latest ? latest.date : dashboard.tradeDate, market),
      preview: buildPreview(dashboard, profile),
      notes: [
        stage.note,
        reversalPeek
          ? `反包观察池（${normalizeDateLabel(reversalPeek.sourceDate)} 收盘）已备 ${reversalPeek.items.length} 只：昨日跌 ≥5% 且前 10 日有涨幅 / 涨停；下一场竞价只跟踪“9:15 水下、随后拉红”的弱转强，不直接算推荐。`
          : '反包观察池尚未备好：服务需要在交易日 15:00 后运行过收盘定稿（或页面打开过），次日竞价才能按路径跟踪；没有缓存不会事后补算。',
        '非交易时段不计算竞价 / 盘中分，避免把历史涨幅伪装成实时强度。',
        '下方准备池按节点、情绪、连板高度、流通市值、弱转强与封板质量选最强 5 只，用于下一场竞价前准备。',
        '准备池与竞价榜剔除科创板 688/689、创业板 300/301 的 20cm 与北交所 4/8/92 的 30cm；不是没有行情，而是不进入本工具的推荐口径。',
        '预警推荐只在交易时段生成；刷新页面不会清空当天已经记录的推荐与时间。',
        profile ? '准备池已叠加老龙头画像匹配；画像只是样本统计，不是准确率。' : '老龙头画像尚未就绪，当前只展示基础条件。'
      ],
      source: '东方财富涨停池 + 腾讯行情；竞价 9:15–9:30 / 盘中 9:30–15:00 计算'
    }
  }

  /* 弱转强上下文：盘中比较今日与昨日；竞价阶段若涨停池已是今天，也必须回到 prevContext 取昨日 */
  let weakCtx
  if (stage.intraday || latestIsToday) {
    weakCtx = buildWeakContext({
      prevPool,
      prevBlow: (prevContext && prevContext.blow) || [],
      prevDown: (prevContext && prevContext.down) || []
    })
  } else if (latest) {
    const [zbRes, dtRes] = await Promise.allSettled([
      getPool(latest.date, 'zb'),
      getPool(latest.date, 'dt')
    ])
    weakCtx = buildWeakContext({
      prevPool: pool,
      prevBlow: zbRes.status === 'fulfilled' ? zbRes.value.items || [] : [],
      prevDown: dtRes.status === 'fulfilled' ? dtRes.value.items || [] : []
    })
  } else {
    weakCtx = buildWeakContext({})
  }

  function matchSectorLoose(name) {
    if (!name) return null
    const direct = sectorByName.get(name)
    if (direct) return direct
    const n = stripLevel(name)
    if (!n) return null
    for (const s of sectorList) {
      const sn = stripLevel(s.name)
      if (sn && (sn.includes(n) || n.includes(sn))) return s
    }
    return null
  }

  const map = new Map()
  for (const stock of pool) {
    if (!stock.code || /ST/i.test(stock.name || '')) continue
    if (!/^\d{6}$/.test(stock.code)) continue
    const sector = sectorByName.get(stock.sector) || null
    const sealRatio = sealRatioOf(stock)
    map.set(stock.code, {
      code: stock.code,
      secid: stock.secid,
      name: stock.name,
      sector: stock.sector || '未分类',
      sectorKey: stock.sector,
      lbc: stock.lbc,
      price: stock.price,
      turnover: stock.turnover,
      amount: stock.amount,
      prevAmount: stage.intraday
        ? null
        : latestIsToday
          ? (prevByCode.get(stock.code) || {}).amount ?? null
          : stock.amount,
      floatCap: stock.floatCap,
      sealRatio: round(sealRatio, 2),
      sealFund: stock.sealFund,
      firstSeal: stock.firstSeal,
      firstSealLabel: sealTimeLabel(stock.firstSeal),
      blowCount: stock.blowCount,
      ztDays: stock.ztDays,
      fromPool: true,
      sectorRef: sector,
      sectorHeat: sector ? sector.heat : null,
      sectorGroup: sector ? sector.group : null,
      sectorReady: !!(sector && sector.dataReady),
      sectorTodayCount: sector ? sector.todayCount : null,
      sectorPrevCount: sector ? sector.prevCount : null
    })
  }

  for (const sector of (dashboard.sectors && dashboard.sectors.mainCandidates) || []) {
    const lead = sector.board && sector.board.leadCode
    if (!lead || map.has(lead) || !/^\d{6}$/.test(lead)) continue
    map.set(lead, {
      code: lead,
      secid: `${/^6/.test(lead) ? 1 : 0}.${lead}`,
      name: sector.board.leadName || sector.leader?.name || lead,
      sector: sector.name,
      sectorKey: sector.key,
      lbc: 0,
      price: null,
      turnover: null,
      amount: null,
      prevAmount: null,
      floatCap: null,
      sealRatio: 0,
      sealFund: 0,
      firstSeal: 0,
      firstSealLabel: '--:--',
      blowCount: 0,
      ztDays: 0,
      fromPool: false,
      sectorRef: sector,
      sectorHeat: sector.heat,
      sectorGroup: sector.group,
      sectorReady: !!sector.dataReady,
      sectorTodayCount: sector.todayCount,
      sectorPrevCount: sector.prevCount
    })
  }

  if (stage.active) {
    try {
      const scan = await scanMarketLeaders(80)
      for (const q of scan.items || []) {
        if (!q.code || map.has(q.code)) continue
        if (!/^\d{6}$/.test(q.code)) continue
        const industry = q.industry || ''
        const sector = matchSectorLoose(industry)
        map.set(q.code, {
          code: q.code,
          secid: q.secid || `${/^6/.test(q.code) ? 1 : 0}.${q.code}`,
          name: q.name || q.code,
          industry,
          sector: sector ? sector.name : industry || '未分类',
          sectorKey: sector ? sector.key : null,
          lbc: 0,
          price: q.price,
          turnover: q.turnover,
          amount: q.amount,
          prevAmount: null,
          floatCap: q.floatCap,
          sealRatio: 0,
          sealFund: 0,
          firstSeal: 0,
          firstSealLabel: '--:--',
          blowCount: 0,
          ztDays: 0,
          fromPool: false,
          scanned: true,
          sectorRef: sector,
          sectorHeat: sector ? sector.heat : null,
          sectorGroup: sector ? sector.group : null,
          sectorReady: !!(sector && sector.dataReady),
          sectorTodayCount: sector ? sector.todayCount : null,
          sectorPrevCount: sector ? sector.prevCount : null
        })
      }
    } catch (err) {
      /* 全市场扫描失败时仍保留涨停池与主线候选，不阻断抓板页 */
    }
  }

  /* 尾盘超预期：涨幅榜天然偏高，14:30 后额外按成交额 / 换手找中低位活跃股。
   * 这批票只进尾盘规则，不进入 top / 预警榜 / 隔夜计划。 */
  if (tailTimeState(market, stage).active) {
    try {
      const tailScan = await scanTailSurprises(120)
      for (const q of tailScan.items || []) {
        if (!q.code || map.has(q.code)) continue
        if (!/^\d{6}$/.test(q.code)) continue
        if (is20cmCode(q.code) || isBseCode(q.code)) continue
        const industry = q.industry || ''
        const sector = matchSectorLoose(industry)
        map.set(q.code, {
          code: q.code,
          secid: q.secid || `${/^6/.test(q.code) ? 1 : 0}.${q.code}`,
          name: q.name || q.code,
          industry,
          sector: sector ? sector.name : industry || '未分类',
          sectorKey: sector ? sector.key : null,
          lbc: 0,
          price: q.price,
          turnover: q.turnover,
          amount: q.amount,
          prevAmount: null,
          floatCap: q.floatCap,
          sealRatio: 0,
          sealFund: 0,
          firstSeal: 0,
          firstSealLabel: '--:--',
          blowCount: 0,
          ztDays: 0,
          fromPool: false,
          scanned: true,
          tailScan: true,
          sectorRef: sector,
          sectorHeat: sector ? sector.heat : null,
          sectorGroup: sector ? sector.group : null,
          sectorReady: !!(sector && sector.dataReady),
          sectorTodayCount: sector ? sector.todayCount : null,
          sectorPrevCount: sector ? sector.prevCount : null
        })
      }
    } catch (err) {
      /* 尾盘附加扫描失败时仍保留原有强势池，不让尾盘榜单中断 */
    }
  }

  /* 反包观察池：昨日大跌、前期有涨幅 / 涨停的票，今天竞价只看路径确认。
   * 它们不在昨日涨停池，不能走 auctionHard 确认层，但可以单独进“竞价反包”预警。
   * 池子必须在收盘后预建；没有缓存就不硬凑，页面上明确空着。 */
  const reversal = getReversalWatch(todayStamp)
  if (reversal) {
    for (const item of reversal.items) {
      if (!item || !/^\d{6}$/.test(item.code)) continue
      if (is20cmCode(item.code) || isBseCode(item.code)) continue
      const sector = matchSectorLoose(item.sector)
      const prevAmount = item.amount != null ? item.amount : null
      const existing = map.get(item.code)
      if (existing) {
        existing.reversalWatch = true
        existing.prevPct = item.prevPct
        existing.runPct = item.runPct
        existing.ztCount = item.ztCount
        if (existing.prevAmount == null) existing.prevAmount = prevAmount
        continue
      }
      map.set(item.code, {
        code: item.code,
        secid: item.secid || `${/^6/.test(item.code) ? 1 : 0}.${item.code}`,
        name: item.name || item.code,
        industry: item.sector || '',
        sector: sector ? sector.name : item.sector || '未分类',
        sectorKey: sector ? sector.key : null,
        lbc: 0,
        price: null,
        turnover: item.turnover,
        amount: null,
        prevAmount,
        floatCap: item.floatCap,
        sealRatio: 0,
        sealFund: 0,
        firstSeal: 0,
        firstSealLabel: '--:--',
        blowCount: 0,
        ztDays: 0,
        fromPool: false,
        scanned: false,
        reversalWatch: true,
        prevPct: item.prevPct,
        runPct: item.runPct,
        ztCount: item.ztCount,
        sectorRef: sector,
        sectorHeat: sector ? sector.heat : null,
        sectorGroup: sector ? sector.group : null,
        sectorReady: !!(sector && sector.dataReady),
        sectorTodayCount: sector ? sector.todayCount : null,
        sectorPrevCount: sector ? sector.prevCount : null
      })
    }
  }

  /* 盘中 / 竞价定稿需要涨停价与买一量，腾讯五档随批次合并；其它阶段用轻量行情 */
  const needSeal = !!stage.intraday || stage.key === 'final'
  const tradeDate = latest ? latest.date : dashboard.tradeDate
  const list = Array.from(map.values())
  const quoteResult = await batchQuotes(list.map((x) => x.secid), { seal: needSeal })
  const qMap = new Map((quoteResult.items || []).map((q) => [q.code, q]))
  const live = []
  for (const c of list) {
    const q = qMap.get(c.code)
    if (!q) continue
    const pct = q.pct != null ? q.pct : null
    const amount = q.amount != null ? q.amount : null
    const prevAmount = c.prevAmount
    const amountRatio = prevAmount > 0 && amount != null ? (amount / prevAmount) * 100 : null
    const floatCap = q.floatCap != null ? q.floatCap : c.floatCap
    const price = q.price != null ? q.price : c.price
    const limitUp =
      q.limitUp != null
        ? q.limitUp
        : q.prevClose != null
          ? round(q.prevClose * (1 + limitRatioFor(c.code)), 2)
          : null
    const sealFund = q.sealFund != null ? q.sealFund : c.sealFund
    const sealRatio =
      sealFund != null && floatCap > 0
        ? round((sealFund / floatCap) * 100, 2)
        : round(c.sealRatio || 0, 2)
    /* 竞价盘口封单：只认腾讯五档实时买一贴涨停的未成交额；
       池子里的 c.sealFund / c.sealRatio 可能是昨日收盘封单，不能当成竞价封单 */
    const bookSealFund =
      q.sealed === true && q.sealFund != null && q.sealFund > 0 ? q.sealFund : null
    live.push({
      ...c,
      name: q.name || c.name,
      price,
      floatCap,
      pct: pct == null ? null : round(pct, 2),
      amount,
      amountRatio: amountRatio == null ? null : round(amountRatio, 2),
      volRatio: q.volRatio,
      quoteTime: q.quoteTime || '',
      quotePhase: q.quotePhase || '',
      quoteDate: q.quoteDate || '',
      open: q.open,
      high: q.high,
      low: q.low,
      prevClose: q.prevClose,
      limitUp,
      limitDown: q.limitDown != null ? q.limitDown : null,
      sealed: !!q.sealed,
      bid1: q.bid1,
      bid1Vol: q.bid1Vol,
      sealFund,
      sealRatio,
      bookSealFund,
      quoteSource: q.source || ''
    })
  }

  /* 9:15–9:30 路径留痕：试撮 / 锁定 / 定稿每轮记一次，盘中不记 */
  recordAuctionPath(todayStamp, live, stage)

  const sectorLiveStrong = new Map()
  for (const c of live) {
    const hot = stage.intraday ? c.pct != null && c.pct >= 5 : c.pct != null && c.pct >= 2
    if (hot && c.amount != null && c.amount >= 1e7) {
      const key = c.sector || c.industry || '未分类'
      sectorLiveStrong.set(key, (sectorLiveStrong.get(key) || 0) + 1)
    }
  }

  const strong = []
  for (const c of live) {
    /* 20cm / 北交所仍参与同板块强势度统计，但不进入榜单 / 预警 / 可执行候选 */
    if (is20cmCode(c.code) || isBseCode(c.code)) continue
    if (c.pct == null) continue
    const pct = c.pct
    const pathInfo = stage.intraday ? null : getAuctionPath(todayStamp, c.code)
    const pathLabel = pathInfo ? auctionPathLabel(pathInfo) : ''
    const limitPct = limitRatioFor(c.code) * 100
    const gapToLimit = round(limitPct - pct, 2)
    const nearLimit = gapToLimit <= 1.2 && gapToLimit >= -0.6
    const sealedNow =
      !!c.sealed ||
      (c.limitUp != null && c.price != null && Math.abs(c.price - c.limitUp) < 0.005)
    const sector = c.sectorRef || sectorByKey.get(c.sectorKey) || null
    const liveStrong = sectorLiveStrong.get(c.sector || c.industry || '未分类') || 0
    /* 竞价阶段部分行情源不返回成交额，此时“同板块强势数”不可测，不能当作负面证据 */
    const liveStrongKnown = !!stage.intraday || c.amount != null
    const weak = weakForCode(
      c.code,
      weakCtx,
      stage.intraday || latestIsToday
        ? { code: c.code, lbc: c.lbc }
        : { code: c.code, lbc: 0 }
    )
    const gene = geneScore({
      stock: c,
      sector,
      weak,
      sentiment: dashboard.sentiment,
      profile,
      context: {
        intraday: !!stage.intraday,
        sealed: stage.intraday ? sealedNow : undefined,
        pct,
        limitPct,
        amountRatio: c.amountRatio
      }
    })
    const node = nodeModelOf({ ...c, weak }, sector, dashboard.sentiment)
    /* 昨日 lbc 板，今天冲 lbc+1 板；若涨停池已是今天，lbc 就是今天的板数，不能再 +1 */
    const boardToday = c.fromPool
      ? latestIsToday
        ? Math.max(1, num(c.lbc, 0))
        : Math.max(1, num(c.lbc, 0) + 1)
      : 1
    const nuclear = nuclearRiskOf({
      stock: c,
      sector,
      board: boardToday,
      seal: sealProfileOf(c),
      sameHeight: 0
    })

    let score
    if (stage.intraday) {
      const near = clamp(100 - Math.max(0, gapToLimit) * 16, 0, 100)
      const vol = c.volRatio != null ? clamp(c.volRatio * 22, 0, 100) : 50
      const amtPart = auctionAmountScore(c.amount, null)
      const strength = clamp(near * 0.5 + vol * 0.25 + amtPart * 0.25, 0, 100)
      score = Math.round(clamp(strength * 0.62 + gene.score * 0.38, 0, 99))
      if (sealedNow) score = Math.max(score, Math.min(99, gene.score + 2))
    } else {
      const amountScore = auctionAmountScore(c.amount, c.amountRatio)
      const pScore = auctionPctScore(pct)
      const prior = sectorPriorScore({ dataReady: c.sectorReady, group: c.sectorGroup })
      const sectorScore = clamp(prior + (liveStrong >= 2 ? 12 : liveStrong >= 1 ? 6 : 0), 0, 100)
      const sealScore = c.fromPool ? priorSealScore(c) : 45
      const factor = phaseFactor(dashboard.sentiment && dashboard.sentiment.phaseKey)
      const base = 0.3 * pScore + 0.28 * amountScore + 0.24 * sectorScore + 0.18 * sealScore
      score = Math.round(clamp(base * factor * 0.72 + gene.score * 0.28, 0, 99))
      if (!c.fromPool) score = Math.min(score, 82)
      if (stage.key === 'final' && sealedNow) {
        score = Math.max(score, Math.min(96, gene.score + 2))
      }
    }
    /* 核按钮高风险：分数压低，不能给“可执行候选”的错觉 */
    if (nuclear.level === 'high') score = Math.round(score * 0.78)

    let status = 'drop'
    let auctionHard = false
    if (stage.intraday) {
      if (sealedNow && (c.fromPool || c.sectorReady || gene.score >= 60)) {
        status = 'confirm'
      } else if (nearLimit || (pct >= 5 && gene.score >= 55)) {
        status = 'watch'
      }
    } else {
      auctionHard =
        pct >= 2 &&
        pct <= 8 &&
        c.amount != null &&
        c.amount >= 2e7 &&
        c.amountRatio != null &&
        c.amountRatio >= 2 &&
        liveStrong >= 2 &&
        c.sectorReady &&
        c.fromPool
      if (score >= 70 && auctionHard) status = 'confirm'
      else if (stage.key === 'final' && sealedNow && c.amount != null && c.amount >= 1e7) status = 'confirm'
      else if (score >= 55 && pct >= 0.5) status = 'watch'
      if (stage.key === 'trial' && status === 'confirm') status = 'watch'
    }
    if (nuclear.level === 'high') {
      auctionHard = false
      if (status === 'confirm') status = 'watch'
    }

    const reasons = []
    if (stage.intraday) {
      if (sealedNow) {
        reasons.push(`已封板${c.sealFund ? ` · 封单 ${amountText(c.sealFund)}` : ''}`)
      } else {
        reasons.push(
          `实时 ${pct > 0 ? '+' : ''}${round(pct, 2)}% · 距涨停 ${Math.max(0, gapToLimit).toFixed(1)} 个点`
        )
      }
      if (c.volRatio != null) reasons.push(`量比 ${round(c.volRatio, 2)}`)
      else if (c.amount != null) reasons.push(`成交 ${amountText(c.amount)}`)
    } else {
      reasons.push(`竞价 ${pct > 0 ? '+' : ''}${round(pct, 2)}%`)
      if (c.amount != null) {
        reasons.push(
          `竞价额 ${amountText(c.amount)}${c.amountRatio != null ? `，占昨日成交 ${round(c.amountRatio, 1)}%` : ''}`
        )
      }
    }
    if (c.sector) {
      reasons.push(
        `「${c.sector}」${
          c.sectorTodayCount != null
            ? `${stage.intraday || latestIsToday ? '今' : '昨'} ${c.sectorTodayCount} 家涨停`
            : '板块候选'
        }` +
          `${c.sectorReady ? ' · 三关通过' : ''}`
      )
    }
    if (c.fromPool) {
      reasons.push(
        `${latestIsToday ? '今日已封' : '昨日'} ${c.lbc} 板 · ${c.firstSealLabel} 首封 · 封单 ${round(c.sealRatio, 2)}%`
      )
    }
    if (pathInfo && pathInfo.weakToStrong) reasons.push(`竞价路径：${pathLabel}`)
    if (c.reversalWatch) {
      reasons.push(
        `昨日 ${c.prevPct != null ? `${c.prevPct > 0 ? '+' : ''}${round(c.prevPct, 2)}%` : '大跌砸盘'} · 前 10 日 ${
          c.runPct != null ? `${c.runPct > 0 ? '+' : ''}${round(c.runPct, 1)}%` : '--'
        }${c.ztCount ? ` / ${c.ztCount} 次涨停` : ''}`
      )
    }
    if (liveStrong >= 2) {
      reasons.push(
        `同板块 ${liveStrong} 只${stage.intraday ? '涨幅居前且成交超千万' : '竞价额超千万且高开 2% 以上'}`
      )
    }
    if (weak && weak.kind !== 'fresh') reasons.push(`弱转强：${weak.detail}`)
    if (node.label !== '低位跟随' && node.label !== '无高度') {
      reasons.push(`节点：${node.label} · ${node.why[0] || node.summary}`)
    }
    reasons.push(
      ...gene.why.filter((w) => !w.startsWith('「') && !w.startsWith('实时 ')).slice(0, 2)
    )

    const risks = []
    if (nuclear.level === 'high') {
      risks.push(
        `三板组核按钮风险 ${nuclear.score} 分：${nuclear.short}；今日冲 ${boardToday} 板不接`
      )
    } else if (nuclear.level === 'mid') {
      risks.push(`缩量加速，防 ${boardToday} 板核按钮：${nuclear.short}`)
    }
    if (stage.intraday) {
      if (!sealedNow) risks.push('尚未封板，冲板失败回落风险')
      if (sealedNow && c.sealFund != null && c.sealFund < 2e7) risks.push('封单不足 2000 万，容易开板')
      if (!sealedNow && gapToLimit > 0 && gapToLimit <= 1.2) risks.push('贴板但未封，最后一档抛压需观察')
      if (sealedNow && c.blowCount > 0) risks.push(`今日已炸板 ${c.blowCount} 次`)
    } else {
      if (pct > 8) risks.push('竞价高开超过 8%，追高容错低')
      if (pct < 0) risks.push('竞价翻绿，资金态度偏弱')
      if (c.amountRatio != null && c.amountRatio < 2) risks.push('竞价额不足昨日成交 2%')
      if (c.amount != null && c.amount < 2e7) risks.push('竞价额不足 2000 万，流动性不够')
      if (stage.key === 'trial') risks.push('9:20 前可撤单，虚假挂单风险高')
    }
    if (liveStrongKnown && liveStrong < 2) risks.push('同板块共振不足 2 只，可能只是孤军')
    if (!c.sectorReady) risks.push('板块三关未过，只能观察，不构成隔夜依据')
    if (c.lbc >= 5) risks.push('高位股，分歧时波动放大')
    if (c.blowCount > 0) risks.push(`${latestIsToday ? '今日' : '昨日'}炸板 ${c.blowCount} 次`)
    if (!c.fromPool) risks.push('非涨停池成员，缺少昨日封板质量数据')
    if (c.reversalWatch) risks.push('反包票不在昨日涨停池，缺封板质量，只按观察处理')
    if (pathInfo && pathInfo.underwater && !pathInfo.weakToStrong) {
      risks.push('竞价曾在水下，尚未完成弱转强')
    }
    risks.push(...(node.risks || []).slice(0, 1))
    risks.push(...(gene.risks || []).slice(0, 2))

    const tags = []
    if (stage.intraday) {
      if (sealedNow) tags.push('已封板')
      else if (nearLimit) tags.push('临近涨停')
      if (c.volRatio != null && c.volRatio >= 1.5) tags.push('盘中放量')
    } else {
      if (pct >= 2 && pct <= 7) tags.push('竞价强势')
      if (c.amountRatio != null && c.amountRatio >= 5) tags.push('竞价放量')
    }
    if (liveStrong >= 2) tags.push('板块共振')
    if (c.fromPool && c.lbc >= 3) tags.push(latestIsToday ? '高位' : '昨日高位')
    if (nuclear.level === 'high') tags.push('三板组高危')
    else if (nuclear.level === 'mid') tags.push('防核按钮')
    if (c.sectorReady) tags.push('三关通过')
    if (pathInfo && pathInfo.weakToStrong) tags.push('水下弱转强')
    else if (pathInfo && pathInfo.underwater) tags.push('竞价水下')
    if (c.reversalWatch) tags.push('反包观察池')
    if (!c.fromPool) tags.push(c.scanned ? '全市场扫描' : '非涨停池')
    if (weak && weak.score >= 66) tags.push(weak.label)
    if (node.score >= 55 && node.label !== '低位跟随' && node.label !== '无高度') {
      tags.push(node.label)
    }
    tags.push(...(gene.tags || []))

    strong.push({
      code: c.code,
      secid: c.secid,
      name: c.name,
      sector: c.sector,
      sectorKey: c.sectorKey,
      sectorHeat: c.sectorHeat,
      sectorTodayCount: c.sectorTodayCount == null ? null : c.sectorTodayCount,
      sectorReady: !!c.sectorReady,
      industry: c.industry || '',
      lbc: c.lbc,
      fromPool: c.fromPool,
      scanned: !!c.scanned,
      tailScan: !!c.tailScan,
      reversalWatch: !!c.reversalWatch,
      prevPct: c.prevPct == null ? null : c.prevPct,
      runPct: c.runPct == null ? null : c.runPct,
      ztCount: c.ztCount == null ? null : c.ztCount,
      path: pathInfo,
      pathLabel,
      price: c.price,
      open: c.open,
      high: c.high,
      low: c.low,
      prevClose: c.prevClose,
      pct,
      limitPct,
      gapToLimit,
      limitUp: c.limitUp,
      boardRule: boardRuleLabel(c.code),
      amount: c.amount,
      amountRatio: c.amountRatio,
      volRatio: c.volRatio,
      quoteTime: c.quoteTime,
      firstSealLabel: c.firstSealLabel,
      firstSeal: c.firstSeal,
      floatCap: c.floatCap,
      sealRatio: round(c.sealRatio, 2),
      sealFund: c.sealFund == null ? null : c.sealFund,
      bookSealFund: c.bookSealFund == null ? null : c.bookSealFund,
      sealed: sealedNow,
      bid1: c.bid1,
      bid1Vol: c.bid1Vol,
      turnover: c.turnover != null ? round(c.turnover, 2) : null,
      blowCount: c.blowCount,
      nuclearScore: nuclear.score,
      nuclearLevel: nuclear.level,
      nuclearShort: nuclear.short,
      score,
      geneScore: gene.score,
      node,
      nodeScore: node.score,
      nodeLabel: node.label,
      nodeTone: node.tone,
      nodeWhy: node.why,
      sentimentFit: node.sentimentFit,
      capFit: node.capFit,
      heightFit: node.heightFit,
      marketMax: node.maxBoard,
      nodeGap: node.gap,
      status,
      statusLabel: auctionLabel(status, stage.key),
      auctionHard,
      liveStrong,
      liveStrongKnown,
      weak: weak || null,
      weakLabel: weak ? weak.label : '',
      tags: Array.from(new Set(tags)).slice(0, 6),
      reasons: reasons.slice(0, 6),
      risks: Array.from(new Set(risks)).slice(0, 5),
      factors: gene.factors,
      why: gene.why,
      fit: gene.fit,
      source: c.reversalWatch
        ? '反包观察池'
        : c.fromPool
          ? stage.intraday || latestIsToday
            ? '今日涨停池'
            : '昨日涨停池'
          : c.scanned
            ? '全市场扫描'
            : '主线领涨股'
    })
  }

  strong.sort(
    (a, b) => b.score - a.score || (b.nodeScore || 0) - (a.nodeScore || 0)
  )
  const primaryStrong = strong.filter((x) => !x.tailScan)
  /* 竞价强势板块：9:20 锁单后即统计，同板块 ≥2 只核心贴板；页面横幅与预警标注共用 */
  const sectorStrong = buildSectorStrong(primaryStrong, {
    stage,
    sectorByKey,
    tradeDate,
    now
  })
  /* 早盘竞价异动：9:20 锁单 / 9:25 定稿按主线方向汇总异动；9:30 后由路由回放 9:25 快照 */
  const auctionAnalysis = buildAuctionAnalysis(primaryStrong, {
    stage,
    tradeDate,
    now,
    latestIsToday,
    prevByCode: latestIsToday ? prevByCode : null
  })
  const sectorStrongByKey = new Map(sectorStrong.map((s) => [s.sectorKey, s]))
  const annotateSectorSeal = (rows) =>
    (rows || []).map((r) => {
      const hit = sectorStrongByKey.get(spillCoreKey(r))
      if (!hit) return r
      return {
        ...r,
        sectorSealCount: hit.coreCount,
        sectorSealNames: hit.cores.map((x) => x.name).join('、')
      }
    })
  const top = primaryStrong
    .filter((x) => x.status !== 'drop')
    .slice(0, 5)
    .map((x, i) => ({ ...x, rank: i + 1 }))
  const strongCount = top.filter((x) => x.status === 'confirm').length
  const watchCount = top.filter((x) => x.status === 'watch').length
  /* 预警榜不看综合分前五：只看“未封板、还能买”的合格票，按预警分从强到弱 */
  const alertBoard = annotateSectorSeal(
    buildAlertBoard(primaryStrong, { stage, tradeDate, now })
  )
  const reversalBoard = annotateSectorSeal(
    buildReversalBoard(primaryStrong, { stage, tradeDate, now, alertBoard })
  )
  /* 板块溢出观察：核心一字封死、严格榜又买不进时，给同板块还能买的强势票一个独立观察层。
   * 必须在 alert/reversal 之后算，先扣掉已进严格榜的票，避免同一只票两种身份。 */
  const spillTaken = new Set(
    [...alertBoard, ...reversalBoard].map((x) => x && x.code).filter(Boolean)
  )
  const spill = await buildSpillBoard(primaryStrong, {
    stage,
    sectorByKey,
    prevByCode,
    tradeDate,
    now,
    taken: spillTaken
  })
  /* 实际弹出的竞价反包预警落台账，按昨日大跌那天归档，次日用真实日线核对 */
  if (reversal && reversalBoard.length) {
    try {
      recordReversalSignals({
        sourceDate: reversal.sourceDate,
        tradeDate,
        items: reversalBoard
      })
    } catch (err) {
      console.warn('[rec-ledger] 竞价反包留痕失败：', err.message)
    }
  }
  const alertFunnel = buildAlertFunnel(primaryStrong, alertBoard, { stage })
  const tailBoard = buildTailBoard(strong, { market, stage, tradeDate, now })
  const alertBoardReady =
    ['locked', 'final', 'intraday'].includes(stage.key) && !stage.frozen
  if (['locked', 'final', 'intraday'].includes(stage.key)) {
    persistAlertDiagnostics({
      alertFunnel,
      alertBoard,
      reversalBoard,
      spillBoard: spill.board,
      spillMeta: spill.meta,
      stage,
      tradeDate,
      boardReady: alertBoardReady
    })
  }

  const notes = [stage.note]
  if (stage.intraday) {
    notes.push(
      '盘中排序：封板确认 → 近板强度 → 板块共振 → 弱转强 → 封板质量 / 历史画像；只列最强 5 只。'
    )
    notes.push('封板确认只认最新价与买一价都贴在涨停价；未封板一律按观察处理，不当作已经涨停。')
    notes.push(
      '另有「盘中预警推荐」：只取未封板、距涨停超过 0.3 个点、仍可挂单的票，按预警分从强到弱最多 3 只；已封板只排队观察，不进入推荐。'
    )
  } else {
    notes.push(
      '竞价确认硬条件：涨幅 +2% ~ +8%、竞价额 ≥ 2000 万且 ≥ 昨日成交 2%、同板块至少 2 只强势、板块三关通过；9:20 前只算试撮。'
    )
    notes.push('「竞价预警推荐」只列未涨停、可挂单的票，按预警分从强到弱最多 3 只；每轮最多弹 1 只。')
  }
  if (!profile) notes.push('老龙头画像尚未构建完成，本次评分只使用基础规则。')
  if (stage.key === 'trial') notes.push('试撮阶段的数据会撤单、重挂，任何结论都必须等到 9:20 之后复核。')
  if (stage.key === 'final') notes.push('竞价定稿后仍需看 9:30 后是否放量承接；高开低走按失败处理。')
  if (['locked', 'final'].includes(stage.key)) {
    notes.push(
      '「竞价强势板块」按同板块 ≥2 只核心贴在涨停价统计（竞价额 ≥500 万），9:20 锁单后才显示；它只说明板块资金态度，不等于三关通过，也不改变空仓结论。'
    )
    notes.push(
      `「早盘竞价异动」按主线方向（与盘前主线卡同一套行业归类）汇总：同方向 ≥2 只出现竞价涨停、高开 ≥${AA_MID_GAP_PCT}%（≥${AA_BIG_GAP_PCT}% 加权）、竞价爆量（≥2000 万且 ≥昨日成交 ${AA_BURST_RATIO}%；缺昨日成交的扫描票按 ≥3000 万）、水下弱转强之一才上榜；昨板 = 昨日涨停股。9:25 定稿后落快照，盘中只读回放；只做方向解读，不是买点。`
    )
  }
  notes.push(
    '尾盘超预期只在 14:30–15:00 计算：只筛今天没涨停、仍在低位/中位、收盘走强、板块有涨停核心的票，最多 3 只；它不是隔夜三强，也不进入条件单草稿。'
  )
  if (tailBoard.status === 'ready') {
    notes.push(
      `尾盘超预期 ${tailBoard.items.length} 只：${tailBoard.items.map((x) => x.name).join('、')}；仅作明日观察，竞价不及预期直接放弃。`
    )
  } else if (tailBoard.status === 'empty') {
    notes.push('尾盘超预期为空：没有同时满足中低位、未涨停、收盘强、板块有涨停核心的票，不为凑数放宽。')
  }
  notes.push('本榜与预警剔除科创板 688/689、创业板 300/301 的 20cm 与北交所 4/8/92 的 30cm；它们不进入推荐，也不弹窗。')
  notes.push(
    '另剔除“三板组 / 核按钮”高风险：小盘冷门票用一字 / T 字缩量加速到 3–4 板、封单极大、无板块主线，常在竞价撤单砸盘；高分也不进推荐，只在候选卡上标红。'
  )
  if (stage.frozen) notes.push('午间冻结：价格不再变化，13:00 后再看资金是否继续；推荐时间保留上午首次出现的记录。')
  if (quoteResult.stale) notes.push('行情返回了缓存快照，请留意时间戳。')
  notes.push('推荐与预警时间由服务端首次出现时刻记录，页面刷新后仍保留；预警分与实时分不是同一口径。')
  notes.push('节点标签只说明连板梯队地位（空间 / 卡位 / 转势 / 跟随），不改变竞价硬条件和仓位纪律。')

  const premarket = await buildPremarket({ dashboard, stage, live, now })

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    market,
    stage,
    active: true,
    intraday: !!stage.intraday,
    tradeDate,
    tradeDateLabel: latest ? normalizeDateLabel(latest.date) : dashboard.tradeDateLabel,
    sentiment: {
      score: dashboard.sentiment ? dashboard.sentiment.score : null,
      phaseKey: dashboard.sentiment ? dashboard.sentiment.phaseKey : null,
      phase: dashboard.sentiment ? dashboard.sentiment.phase : null
    },
    gate: dashboard.gate,
    nodeBoard: buildNodeBoard(dashboard.sentiment),
    universe: live.length,
    scanUniverse: live.filter((x) => x.scanned).length,
    strongCount,
    watchCount,
    candidates: top,
    alertBoard,
    reversalBoard,
    sectorStrong,
    auctionAnalysis,
    premarket,
    spillBoard: spill.board,
    spillMeta: spill.meta,
    reversalWatch: reversal
      ? {
          sourceDate: reversal.sourceDate,
          sourceDateLabel: normalizeDateLabel(reversal.sourceDate),
          count: reversal.items.length
        }
      : null,
    pathStats: stage.intraday ? null : pathSnapshot(todayStamp),
    alertFunnel,
    alertBoardReady,
    tail: tailBoard,
    preview: [],
    notes,
    quoteAt: quoteResult.at,
    source: stage.intraday
      ? '东方财富全市场涨幅榜 + 涨停池 + 腾讯五档；约 2 秒轮询，仅交易时段计算'
      : '东方财富涨停池 + 全市场扫描 + 腾讯行情；约 2 秒轮询，竞价 9:15–9:30 计算'
  }
}

/* ------------------------------------------------------------------ *
 * 实时预警：竞价 + 盘中都只提醒“未封板、还能买”的强势候选
 *  - 已封板 / 贴涨停 / 20cm 不弹，避免弹了也买不进
 *  - 预警推荐榜最多 3 只，按预警分从强到弱；每轮最多弹 1 只
 *  - 首次出现时间由服务端记录，前端同时落 localStorage，刷新不丢
 *  - 预警是条件触发，不是买入指令
 * ------------------------------------------------------------------ */

const ALERT_SCORE_THRESHOLD = 70
const ALERT_MIN_GENE = 65
const ALERT_MIN_PCT = 2
const ALERT_MAX_PCT = 8
const ALERT_MIN_GAP = 0.3
const ALERT_MAX_ITEMS = 1
const ALERT_BOARD_SIZE = 3
const ALERT_STAGE_KEYS = ['locked', 'final', 'intraday']

/* 竞价反包：昨日大跌、前期强，今天 9:15 水下 → 9:25 拉红。
 * 独立名额、独立门槛：这些票不在昨日涨停池，不能混进严格三关确认。 */
const REVERSAL_BOARD_SIZE = 2
const REVERSAL_SCORE_THRESHOLD = 66
const REVERSAL_MIN_GENE = 50
const REVERSAL_MIN_PCT = 2
const REVERSAL_MAX_PCT = 7
const REVERSAL_MIN_GAP = 1.5
const REVERSAL_MIN_AMOUNT = 2e7
const REVERSAL_MIN_AMOUNT_RATIO = 2
const REVERSAL_MIN_SAMPLES = 3
const REVERSAL_MIN_SPAN_MIN = 2

/* 板块溢出观察：核心一字封死、买不进时，看同板块还没封、仍可买的强势票。
 * 只在 9:25–9:30 定稿后算：9:20 前是试撮，锁单段撮合价仍可能下移，不能提前猜。
 * 它只回答“资金会不会外溢到同板块”，不构成三关推荐，也不进入严格胜率。 */
const SPILL_STAGE_KEYS = ['final']
const SPILL_TRIGGER_CORES = 2
const SPILL_CORE_MIN_PCT = 9.5
const SPILL_CORE_MIN_AMOUNT = 5e6
const SPILL_MIN_PCT = 2.5
const SPILL_MAX_PCT = 7
const SPILL_MIN_GAP = 1.5
const SPILL_MIN_AMOUNT = 8e6
const SPILL_BOARD_SIZE = 3
const SPILL_SCORE_THRESHOLD = 58
const SPILL_MAX_SECTORS = 2
const SPILL_CONSTITUENT_LIMIT = 40

/* 竞价高置信：比预警门槛更严的规则层，只用于盘前 9:20–9:30。
 * 这不是回测胜率，竞价也没有权威历史可回测；它只减少“看起来强但买不到 / 孤军 / 高开追高”的样本。 */
const ALERT_HIGH_SCORE = 78
const ALERT_HIGH_MIN_GENE = 70
const ALERT_HIGH_MAX_PCT = 7
const ALERT_HIGH_MIN_AMOUNT_RATIO = 3

/* 尾盘超预期：14:30–15:00 专看“今天没涨停、位置不高、但明天有预期差”的票。
 * 与隔夜三强分开：三强只从今日涨停的连板核心里选，尾盘超预期不要求今日封板。
 * 这里没有权威历史快照，无法承诺胜率；只做规则筛选与条件观察。 */
const TAIL_START_MIN = 14 * 60 + 30
const TAIL_END_MIN = 15 * 60
const TAIL_BOARD_SIZE = 3
const TAIL_MIN_GENE = 35
const TAIL_MIN_PCT = 0.5
const TAIL_MAX_PCT = 6.5
const TAIL_MIN_GAP = 3
const TAIL_MAX_TURNOVER = 25
const TAIL_MAX_VOL_RATIO = 5
const TAIL_MIN_AMOUNT = 5e7
const TAIL_MIN_CLOSE_STRENGTH = 65
const TAIL_SCORE_THRESHOLD = 60
const TAIL_FILE = path.join(__dirname, '..', '.cache', 'tail-board.json')
const TAIL_FIRST_SEEN = new Map()
let tailFirstSeenDate = ''
let tailPersistAt = 0

const ALERT_FIRST_SEEN = new Map()
const ALERT_FIRST_SEEN_LIMIT = 400
let alertFirstSeenDate = ''
const ALERT_DIAG_FILE = path.join(__dirname, '..', '.cache', 'alert-diagnostics.json')
const ALERT_POLL_FILE = path.join(__dirname, '..', '.cache', 'alert-polls.json')
let alertDiagPersistAt = 0
let alertPollState = null
let alertPollPersistAt = 0

/* 把每一轮预警漏斗落盘，方便盘后回答“为什么没弹” */
function persistAlertDiagnostics({
  alertFunnel,
  alertBoard,
  reversalBoard,
  spillBoard,
  spillMeta,
  stage,
  tradeDate,
  boardReady
}) {
  const now = Date.now()
  if (now - alertDiagPersistAt < 30000) return
  alertDiagPersistAt = now
  try {
    fs.mkdirSync(path.dirname(ALERT_DIAG_FILE), { recursive: true })
    fs.writeFileSync(
      ALERT_DIAG_FILE,
      JSON.stringify(
        {
          updatedAt: new Date().toISOString(),
          tradeDate: tradeDate || '',
          stage: stage ? { key: stage.key, label: stage.label, frozen: !!stage.frozen } : null,
          boardReady: !!boardReady,
          funnel: alertFunnel || null,
          board: (alertBoard || []).map((x) => ({
            code: x.code,
            name: x.name,
            pct: x.pct,
            alertScore: x.alertScore,
            geneScore: x.geneScore,
            recommendTime: x.recommendTime
          })),
          reversal: (reversalBoard || []).map((x) => ({
            code: x.code,
            name: x.name,
            pct: x.pct,
            alertScore: x.alertScore,
            pathLabel: x.pathLabel,
            recommendTime: x.recommendTime
          })),
          spill: {
            meta: spillMeta || null,
            board: (spillBoard || []).map((x) => ({
              code: x.code,
              name: x.name,
              pct: x.pct,
              alertScore: x.alertScore,
              sector: x.sector,
              recommendTime: x.recommendTime
            }))
          }
        },
        null,
        2
      ),
      'utf8'
    )
  } catch (err) {
    /* 诊断写入失败不影响预警 */
  }
}

/* 记录页面是否在轮询 /api/alerts；用来区分“没票”与“页面没开” */
function recordAlertPoll(payload, result) {
  const now = Date.now()
  const date = (payload && payload.tradeDate) || ''
  if (!alertPollState || alertPollState.date !== date) {
    alertPollState = {
      date,
      count: 0,
      firstAt: new Date().toISOString(),
      lastAt: '',
      lastStage: '',
      lastStageLabel: '',
      lastWindowOpen: false,
      lastBoard: 0
    }
  }
  alertPollState.count++
  alertPollState.lastAt = new Date().toISOString()
  alertPollState.lastStage = result && result.stage ? result.stage.key : ''
  alertPollState.lastStageLabel = result && result.stage ? result.stage.label : ''
  alertPollState.lastWindowOpen = !!(result && result.window && result.window.open)
  alertPollState.lastBoard = result ? result.count || 0 : 0
  if (now - alertPollPersistAt < 15000) return
  alertPollPersistAt = now
  try {
    fs.mkdirSync(path.dirname(ALERT_POLL_FILE), { recursive: true })
    fs.writeFileSync(ALERT_POLL_FILE, JSON.stringify(alertPollState, null, 2), 'utf8')
  } catch (err) {
    /* 诊断写入失败不影响预警 */
  }
}

/* 同一个交易日同一代码只记第一次进入预警榜的时间，页面刷新不重写 */
function alertFirstSeenOf(tradeDate, code, now) {
  if (tradeDate && alertFirstSeenDate !== tradeDate) {
    ALERT_FIRST_SEEN.clear()
    alertFirstSeenDate = tradeDate
  }
  const key = `${tradeDate}:${code}`
  let hit = ALERT_FIRST_SEEN.get(key)
  if (!hit) {
    hit = { at: new Date().toISOString(), time: hhmm(now) }
    ALERT_FIRST_SEEN.set(key, hit)
    if (ALERT_FIRST_SEEN.size > ALERT_FIRST_SEEN_LIMIT) {
      ALERT_FIRST_SEEN.delete(ALERT_FIRST_SEEN.keys().next().value)
    }
  }
  return hit
}

/* ---------------- 尾盘超预期（14:30–15:00） ---------------- */

function tailFirstSeenOf(tradeDate, code, now) {
  if (tradeDate && tailFirstSeenDate !== tradeDate) {
    TAIL_FIRST_SEEN.clear()
    tailFirstSeenDate = tradeDate
  }
  const key = `${tradeDate}:${code}`
  let hit = TAIL_FIRST_SEEN.get(key)
  if (!hit) {
    hit = { at: new Date().toISOString(), time: hhmm(now) }
    TAIL_FIRST_SEEN.set(key, hit)
    if (TAIL_FIRST_SEEN.size > 400) {
      TAIL_FIRST_SEEN.delete(TAIL_FIRST_SEEN.keys().next().value)
    }
  }
  return hit
}

function tailTimeState(market, stage) {
  const key = (market && market.key) || 'off'
  const mins = market && market.mins != null ? market.mins : 0
  if (key === 'closed') {
    return {
      key: 'closed',
      active: false,
      label: '已收盘',
      note: '收盘后只读当天留痕，不再扫描；没有留痕就明确空着，不做事后拟合。'
    }
  }
  if (key === 'afternoon' && mins >= TAIL_END_MIN) {
    return {
      key: 'closed',
      active: false,
      label: '尾盘窗口结束',
      note: '15:00 后不再扫描，只读当天最后一份尾盘留痕，不做事后补算。'
    }
  }
  if (key === 'afternoon' && !(stage && stage.frozen) && mins >= TAIL_START_MIN) {
    return {
      key: 'live',
      active: true,
      label: '尾盘超预期计算中',
      note: '14:30–15:00 只筛今天没涨停、仍在低位/中位、收盘走强且板块有涨停核心的票；不追已接近涨停的高位股。'
    }
  }
  if (key === 'afternoon' && mins < TAIL_START_MIN) {
    const left = TAIL_START_MIN - mins
    return {
      key: 'before',
      active: false,
      label: '14:30 后计算',
      note: `还差约 ${left} 分钟。尾盘超预期不提前猜，只等 14:30 后看中低位活跃股的收盘位置、开盘强弱与板块核心。`
    }
  }
  return {
    key: 'before',
    active: false,
    label: '尾盘窗口未到',
    note: '尾盘超预期只在交易日 14:30–15:00 计算；盘前、午间与休市都不生成，避免把旧数据当明天预期。'
  }
}

function tailCloseStrength(x) {
  const high = num(x && x.high, null)
  const low = num(x && x.low, null)
  const price = num(x && x.price, null)
  if (high == null || low == null || price == null || high <= low) return 50
  return Math.round(clamp(((price - low) / (high - low)) * 100, 0, 100))
}

/* 中低位票不奖励“贴板”，反而要求离涨停有足够空间；涨幅 1%–4.5% 最舒服 */
function tailPositionPart(pct) {
  const v = num(pct, 0)
  if (v < 1) return 60
  if (v <= 4.5) return 100
  if (v <= 5.5) return 82
  return 62
}

function tailRoomPart(gap) {
  return clamp((num(gap, 0) - TAIL_MIN_GAP) * 20, 0, 100)
}

/* 开盘越弱、现在越强，明天的预期差越大；高开高走只算“跟随”，不算超预期 */
function tailOpenProfile(x) {
  const open = num(x && x.open, null)
  const prev = num(x && x.prevClose, null)
  const price = num(x && x.price, null)
  if (open == null || prev == null || prev <= 0 || price == null) {
    return { part: 50, openPct: null, gainFromOpen: null, label: '开盘信息缺失' }
  }
  const openPct = ((open - prev) / prev) * 100
  const gainFromOpen = ((price - open) / open) * 100
  let part
  if (openPct <= -1) part = 100
  else if (openPct <= 0.5) part = 86
  else if (openPct <= 1.5) part = 72
  else if (openPct <= 3) part = 58
  else part = 42
  part = clamp(part + clamp(gainFromOpen * 4, -15, 15), 0, 100)
  const label =
    openPct <= -1 && gainFromOpen >= 2
      ? '低开高走'
      : openPct <= 0.5 && gainFromOpen >= 1.5
        ? '平开走强'
        : '日内走强'
  return {
    part,
    openPct: round(openPct, 2),
    gainFromOpen: round(gainFromOpen, 2),
    label
  }
}

function tailVolumePart(x) {
  const vr = x && x.volRatio != null ? num(x.volRatio, 0) : null
  const turnover = x && x.turnover != null ? num(x.turnover, 0) : null
  let volScore = 55
  if (vr != null) {
    if (vr >= 1.2 && vr <= 2.8) volScore = 100
    else if (vr < 1) volScore = 30
    else if (vr <= 4) volScore = 70
    else volScore = 35
  }
  let turnoverScore = 55
  if (turnover != null) {
    if (turnover >= 3 && turnover <= 15) turnoverScore = 100
    else if (turnover < 3) turnoverScore = 40
    else if (turnover <= 20) turnoverScore = 72
    else if (turnover <= TAIL_MAX_TURNOVER) turnoverScore = 45
    else turnoverScore = 10
  }
  return volScore * 0.55 + turnoverScore * 0.45
}

/* 板块有涨停核心，个股还在中低位，才叫“补涨预期差”；没有核心就是孤军 */
function tailSectorPart(x, sectorSealCount = 0) {
  const seals = num(sectorSealCount, 0)
  const today = num(x && x.sectorTodayCount, 0)
  if (seals >= 2) return 100
  if (seals >= 1) return 92
  if (x && x.sectorReady) return 82
  if (today >= 5) return 72
  if (today >= 3) return 60
  return 20
}

/* 尾盘超预期分 = 位置 14% + 空间 8% + 收盘 22% + 开盘强弱 20% + 板块 17% + 量能 10% + 基因 5% + 节点 4%
 * 仓位权重刻意不奖励“贴涨停”：贴板在硬门槛已剔除。分数只用于同层排序，不是胜率。 */
function tailExpectationScore(x, ctx = {}) {
  const pct = num(x && x.pct, 0)
  const gap = num(x && x.gapToLimit, 10)
  const pos = tailPositionPart(pct)
  const room = tailRoomPart(gap)
  const close = tailCloseStrength(x)
  const open = tailOpenProfile(x)
  const sector = tailSectorPart(x || {}, ctx.sectorSealCount || 0)
  const volume = tailVolumePart(x)
  const gene = clamp(num(x && x.geneScore, 50), 0, 100)
  const node = clamp(num(x && x.nodeScore, 50), 0, 100)
  const penalty = x && x.nuclearLevel === 'mid' ? 4 : 0
  return Math.round(
    clamp(
      pos * 0.14 +
        room * 0.08 +
        close * 0.22 +
        open.part * 0.2 +
        sector * 0.17 +
        volume * 0.1 +
        gene * 0.05 +
        node * 0.04,
      0,
      100
    ) - penalty
  )
}

function tailRejectReason(x, ctx = {}) {
  if (!x || !x.code) return '无代码'
  if (is20cmCode(x.code)) return '双创 20cm'
  if (isBseCode(x.code)) return '北交所 30cm'
  if (!x.tailScan && x.status !== 'watch' && x.status !== 'confirm') return '未入尾盘超预期池'
  if (x.sealed) return '已涨停 / 买不进'
  /* 今日涨停池里的开板 / 炸板票不进尾盘超预期：今天已经证明封不住，明天先按风险处理 */
  if (x.fromPool) return '今日涨停池开板 / 炸板'
  if (x.gapToLimit == null) return '距涨停未知'
  if (num(x.gapToLimit, 0) < TAIL_MIN_GAP) {
    return `距涨停 ${num(x.gapToLimit, 0)} 点 < ${TAIL_MIN_GAP}，位置偏高`
  }
  const pct = num(x.pct, null)
  if (pct == null) return '涨幅缺失'
  if (pct < TAIL_MIN_PCT) return `涨幅 ${round(pct, 2)}% 低于 ${TAIL_MIN_PCT}%`
  if (pct > TAIL_MAX_PCT) return `涨幅 ${round(pct, 2)}% 高于 ${TAIL_MAX_PCT}%`
  if (num(x.lbc, 0) > 2) return `昨日 ${x.lbc} 板，位置偏高`
  if (x.nuclearLevel === 'high') return '核按钮高风险'
  const sectorSeals = num(ctx.sectorSealCount, 0)
  if (!x.sectorReady && sectorSeals < 1 && num(x.sectorTodayCount, 0) < 3) {
    return '板块无涨停核心'
  }
  if (x.amount != null && num(x.amount, 0) < TAIL_MIN_AMOUNT) {
    return `成交额 ${amountText(x.amount)} < 5000 万`
  }
  if (x.turnover != null && num(x.turnover, 0) > TAIL_MAX_TURNOVER) {
    return `换手 ${round(num(x.turnover, 0), 1)}% 过热`
  }
  if (x.turnover != null && num(x.turnover, 0) < 2) {
    return `换手 ${round(num(x.turnover, 0), 1)}% 过低`
  }
  if (x.volRatio != null && num(x.volRatio, 0) < 0.9) {
    return `量比 ${round(num(x.volRatio, 0), 2)} <0.9`
  }
  if (x.volRatio != null && num(x.volRatio, 0) > TAIL_MAX_VOL_RATIO) {
    return `量比 ${round(num(x.volRatio, 0), 2)} >${TAIL_MAX_VOL_RATIO}，已拥挤`
  }
  if (num(x.geneScore, 0) < TAIL_MIN_GENE) {
    return `基因 ${Math.round(num(x.geneScore, 0))} < ${TAIL_MIN_GENE}`
  }
  const strength = tailCloseStrength(x)
  if (strength < TAIL_MIN_CLOSE_STRENGTH) {
    return `收盘仅在日内 ${strength}% 位置，尾盘不强`
  }
  return null
}

function tailRejectGroup(reason) {
  if (!reason) return ''
  if (reason.startsWith('涨幅') && reason.includes('低于')) return '涨幅低于 0.5%'
  if (reason.startsWith('涨幅') && reason.includes('高于')) return '涨幅高于 6.5% / 位置偏高'
  if (reason.startsWith('距涨停')) return '距涨停太近 / 位置偏高'
  if (reason.startsWith('基因')) return '基因不足'
  if (reason.includes('板块')) return '板块无涨停核心'
  if (reason.startsWith('成交额')) return '成交额不足'
  if (reason.startsWith('换手')) return '换手过热 / 过低'
  if (reason.startsWith('量比')) {
    return reason.includes('拥挤') ? '量比过热 / 已拥挤' : '量比不足'
  }
  if (reason.startsWith('收盘仅在日内')) return '尾盘收盘位置不强'
  if (reason.includes('涨停池')) return '今日炸板 / 开板'
  if (reason.startsWith('昨夜') || reason.startsWith('昨日')) return '昨日连板，位置偏高'
  if (reason.startsWith('超预期分')) return '预期分不足'
  return reason
}

/* 尾盘超预期的台账体检：只读已有审计缓存；样本少、方向偏弱时给明确警示 */
function tailLedgerCaution() {
  try {
    const audit = peekRecAuditCache()
    const tail = audit && audit.tail ? audit.tail : null
    const sum = tail && tail.summary ? tail.summary : null
    if (!sum || num(sum.evaluated, 0) < 5) return null
    const pct = (v) => (v == null ? '--' : `${v}%`)
    const sgn = (v) => (v == null ? '--' : `${v > 0 ? '+' : ''}${v}%`)
    const weak =
      num(sum.closeWinRate, 0) < 45 ||
      num(sum.avgCloseRet, 0) < 0 ||
      (num(sum.triggered, 0) >= 3 &&
        (num(sum.winRate, 0) < 45 || num(sum.avgRet, 0) < 0))
    const text =
      (tail && tail.warning) ||
      (weak
        ? `尾盘台账偏弱：已核对 ${sum.evaluated} 只，次日收涨率 ${pct(
            sum.closeWinRate
          )}、平均收盘溢价 ${sgn(sum.avgCloseRet)}；触发 ${sum.triggered} 次胜率 ${pct(
            sum.winRate
          )}、开→收均值 ${sgn(sum.avgRet)}。只作观察，不挂单。`
        : '')
    return {
      evaluated: sum.evaluated,
      closeWinRate: sum.closeWinRate,
      avgCloseRet: sum.avgCloseRet,
      triggered: sum.triggered,
      winRate: sum.winRate,
      avgRet: sum.avgRet,
      weak,
      text
    }
  } catch (err) {
    return null
  }
}

function tailBoardFromSnapshot(tradeDate, market) {
  const clock = tailTimeState(market)
  const snap = readTailSnapshot(tradeDate)
  const ledger = tailLedgerCaution()
  const base = {
    key: 'tail',
    label: '尾盘超预期',
    window: '14:30–15:00',
    active: !!clock.active,
    mode: clock.key,
    status: clock.key,
    statusLabel: clock.label,
    tradeDate: tradeDate || '',
    updatedAt: new Date().toISOString(),
    note: clock.note,
    reason: clock.note,
    ledger,
    universe: 0,
    items: [],
    counts: [],
    nearMiss: []
  }
  if (!snap) {
    if (clock.key !== 'closed') return base
    return {
      ...base,
      status: 'none',
      statusLabel: '无当日留痕',
      reason: '当天 14:30–15:00 没有留下尾盘扫描记录（页面或预警未开启），收盘后不补造。'
    }
  }
  const items = Array.isArray(snap.items) ? snap.items : []
  if (!items.length) {
    return {
      ...base,
      status: 'empty',
      statusLabel: clock.key === 'closed' ? '当天无合格票' : '尾盘不凑数',
      reason: snap.reason || '当天尾盘没有同时满足条件的票，不补位。',
      universe: snap.universe || 0,
      counts: snap.counts || [],
      nearMiss: snap.nearMiss || [],
      updatedAt: snap.updatedAt || base.updatedAt
    }
  }
  return {
    ...base,
    status: clock.key === 'live' ? 'live' : 'closed',
    statusLabel: clock.key === 'live' ? '尾盘计算中' : '收盘留痕',
    reason:
      (clock.key === 'live'
        ? '这是正在计算的尾盘超预期；收盘后以最后一份留痕为准。'
        : '这是收盘前最后一次尾盘留痕，只作明日观察；不是隔夜三强，也不是买入指令。') +
      (ledger && ledger.weak ? ` ${ledger.text}` : ''),
    universe: snap.universe || 0,
    items,
    counts: snap.counts || [],
    nearMiss: snap.nearMiss || [],
    updatedAt: snap.updatedAt || base.updatedAt
  }
}

function persistTailBoard(snapshot) {
  if (!snapshot || (snapshot.status !== 'ready' && snapshot.status !== 'empty')) return
  const now = Date.now()
  if (now - tailPersistAt < 20000) return
  tailPersistAt = now
  try {
    fs.mkdirSync(path.dirname(TAIL_FILE), { recursive: true })
    fs.writeFileSync(TAIL_FILE, JSON.stringify(snapshot, null, 2), 'utf8')
  } catch (err) {
    /* 留痕失败不影响实时榜单 */
  }
}

function readTailSnapshot(tradeDate) {
  try {
    const raw = fs.readFileSync(TAIL_FILE, 'utf8')
    const data = JSON.parse(raw)
    if (!data || !data.tradeDate) return null
    if (tradeDate && data.tradeDate !== tradeDate) return null
    return data
  } catch (err) {
    return null
  }
}

function buildTailBoard(strong, { market, stage, tradeDate, now }) {
  const stamp = now || beijingNow()
  const clock = tailTimeState(market, stage)
  const ledger = tailLedgerCaution()
  const base = {
    key: 'tail',
    label: '尾盘超预期',
    window: '14:30–15:00',
    tradeDate: tradeDate || '',
    active: !!clock.active,
    mode: clock.key,
    status: clock.key,
    statusLabel: clock.label,
    note: clock.note,
    ledger,
    updatedAt: new Date().toISOString(),
    updatedTime: hhmm(stamp),
    universe: 0,
    eligible: 0,
    items: [],
    counts: [],
    nearMiss: []
  }
  if (!clock.active) return base

  const all = Array.isArray(strong) ? strong.filter((x) => x && x.code) : []
  /* 同板块今天有几只已经封板：这是“中低位补涨预期差”的核心证据，不拿涨停家数硬凑 */
  const sectorSealCount = new Map()
  for (const x of all) {
    if (!x.sealed) continue
    const key = x.sector || x.industry || '未分类'
    sectorSealCount.set(key, (sectorSealCount.get(key) || 0) + 1)
  }

  /* 尾盘只从中低位池里选：已封板、今日炸板/涨停池、高位连板都不进入候选宇宙 */
  const list = all.filter(
    (x) =>
      !x.sealed &&
      !x.fromPool &&
      (x.tailScan || x.status === 'watch' || x.status === 'confirm')
  )
  const counts = new Map()
  const near = []
  const eligible = []
  for (const x of list) {
    const sectorKey = x.sector || x.industry || '未分类'
    const ctx = { sectorSealCount: sectorSealCount.get(sectorKey) || 0 }
    const open = tailOpenProfile(x)
    const reject = tailRejectReason(x, ctx)
    const score = tailExpectationScore(x, ctx)
    const reason =
      reject || (score < TAIL_SCORE_THRESHOLD ? `超预期分 ${score} < ${TAIL_SCORE_THRESHOLD}` : null)
    if (reason) {
      const group = tailRejectGroup(reason)
      counts.set(group, (counts.get(group) || 0) + 1)
      /* 差一点只列本来就在中低位的票：高位 / 贴板 / 涨停池不是尾盘超预期的近邻 */
      const lowPos =
        num(x.pct, 0) <= TAIL_MAX_PCT + 0.5 &&
        num(x.gapToLimit, 0) >= TAIL_MIN_GAP - 0.5
      if (lowPos) {
        near.push({
          code: x.code,
          name: x.name,
          pct: x.pct,
          geneScore: x.geneScore,
          score,
          reason
        })
      }
      continue
    }
    eligible.push({ x, score, ctx, open })
  }
  const items = eligible
    .sort(
      (a, b) =>
        b.score - a.score ||
        num(a.x.pct, 0) - num(b.x.pct, 0) ||
        num(b.x.geneScore, 0) - num(a.x.geneScore, 0)
    )
    .slice(0, TAIL_BOARD_SIZE)
    .map((row, idx) => {
      const x = row.x
      const score = row.score
      const ctx = row.ctx
      const open = row.open
      const strength = tailCloseStrength(x)
      const seen = tailFirstSeenOf(tradeDate, x.code, stamp)
      const tags = []
      tags.push(open.label)
      if (strength >= 85) tags.push('收在日内高位')
      else tags.push('尾盘不弱')
      /* 板块核心由卡片上的独立 chip 展示，tag 只在没有核心时补板块证据 */
      if (ctx.sectorSealCount < 1) {
        if (x.sectorReady) tags.push('板块三关')
        else if (x.sectorTodayCount != null) tags.push(`板块涨停 ${x.sectorTodayCount} 家`)
      }
      if (x.volRatio != null && x.volRatio >= 1.2 && x.volRatio <= 2.8) {
        tags.push(`量比 ${round(x.volRatio, 2)}`)
      }
      if (x.turnover != null && x.turnover >= 3 && x.turnover <= 15) {
        tags.push(`换手 ${round(x.turnover, 1)}%`)
      }
      if (x.pct <= 4.5) tags.push('中低位')
      if (x.weakLabel && !(x.weak && x.weak.kind === 'fresh')) tags.push(x.weakLabel)
      if (x.nodeLabel && x.nodeLabel !== '低位跟随' && x.nodeLabel !== '无高度') {
        tags.push(x.nodeLabel)
      }
      tags.push('未涨停')

      const openLine =
        open.openPct == null
          ? '开盘：缺少开盘价，无法判断是否低开高走'
          : `开盘 ${open.openPct > 0 ? '+' : ''}${open.openPct}% → 现 ${x.pct > 0 ? '+' : ''}${round(x.pct, 2)}%，${open.label}`
      const trendLine = `今日 ${x.pct > 0 ? '+' : ''}${round(x.pct, 2)}% · 未涨停 · 距涨停 ${round(x.gapToLimit, 2)} 点 · 收盘位于日内 ${strength}%`
      const volumeLine = `基因 ${x.geneScore} · ${x.volRatio != null ? `量比 ${round(x.volRatio, 2)}` : '量比缺失'} · 成交 ${amountText(x.amount)}${x.turnover != null ? ` · 换手 ${round(x.turnover, 1)}%` : ''}`
      const sectorLine =
        `「${x.sector || '未分类'}」` +
        (ctx.sectorSealCount
          ? `同板块 ${ctx.sectorSealCount} 只已封板，个股仍在${x.pct <= 4.5 ? '中低位' : '中位'}`
          : x.sectorReady
            ? '板块三关通过，但没有已封板核心'
            : `今日 ${x.sectorTodayCount == null ? '--' : x.sectorTodayCount} 家涨停，板块证据有限`)

      const risks = [
        ...(base.ledger && base.ledger.weak ? [base.ledger.text] : []),
        '今日没有涨停，尾盘强不等于明天必高开；竞价不及预期直接放弃。',
        '中低位预期差靠板块补涨，同板块涨停核心次日低开就放弃。',
        '尾盘拉升可能是资金做次日溢价，次日低开兑现的风险更高。',
        ...(x.turnover != null && x.turnover > 18
          ? [`换手 ${round(x.turnover, 1)}% 偏高，次日获利盘兑现压力大。`]
          : []),
        ...(open.label === '日内走强'
          ? ['今日不是低开高走，预期差主要来自板块补涨，需竞价确认。']
          : []),
        ...(x.nuclearLevel === 'mid' ? [`缩量加速，防核按钮：${x.nuclearShort || '次日冲高回落'}`] : []),
        ...(strength < 75 ? ['收盘没有贴在日内高点，尾盘承接一般。'] : []),
        '尾盘超预期不是隔夜三强，不进入隔夜条件单草稿。'
      ]
      return {
        rank: idx + 1,
        code: x.code,
        name: x.name,
        sector: x.sector || '未分类',
        sectorKey: x.sectorKey || '',
        sectorHeat: x.sectorHeat,
        sectorReady: !!x.sectorReady,
        sectorTodayCount: x.sectorTodayCount,
        sectorSealCount: ctx.sectorSealCount,
        lbc: x.lbc || 0,
        price: x.price,
        pct: x.pct,
        open: x.open,
        openPct: open.openPct,
        gainFromOpen: open.gainFromOpen,
        openLabel: open.label,
        high: x.high,
        low: x.low,
        prevClose: x.prevClose,
        limitUp: x.limitUp,
        limitRatio: limitRatioFor(x.code),
        boardRule: boardRuleLabel(x.code),
        gapToLimit: round(x.gapToLimit, 2),
        closeStrength: strength,
        amount: x.amount,
        volRatio: x.volRatio,
        turnover: x.turnover,
        floatCap: x.floatCap,
        geneScore: x.geneScore,
        nodeLabel: x.nodeLabel || '',
        nodeScore: x.nodeScore == null ? null : x.nodeScore,
        nuclearLevel: x.nuclearLevel || 'low',
        nuclearShort: x.nuclearShort || '',
        fromPool: false,
        sealed: false,
        buyable: true,
        score,
        expectationScore: score,
        status: 'tail',
        statusLabel: '尾盘超预期 · 中低位未涨停',
        tags: Array.from(new Set(tags)).slice(0, 6),
        reasons: [openLine, trendLine, volumeLine, sectorLine],
        risks: Array.from(new Set(risks)).slice(0, 4),
        plan: [
          '明日竞价高开 +1% ~ +4%，且同板块至少 1 只涨停核心同步高开，才进入观察',
          '高开 > +5% 视为低位预期差已被兑现，放弃追高；低开 < -2% 放弃',
          '竞价额不低于今日成交 3%，缩量低开不接',
          '催化未核验只观察，不挂单'
        ],
        recommendAt: seen.at,
        recommendTime: seen.time,
        lastSeenAt: new Date().toISOString(),
        lastSeenTime: hhmm(stamp)
      }
    })

  const result = {
    ...base,
    status: items.length ? 'ready' : 'empty',
    statusLabel: items.length ? '尾盘超预期' : '尾盘不凑数',
    reason: items.length
      ? `${items.length} 只中低位未涨停收强：涨幅 ${TAIL_MIN_PCT}%–${TAIL_MAX_PCT}%、距涨停 ≥${TAIL_MIN_GAP} 点、板块有涨停核心；只作明日超预期观察。${
          base.ledger && base.ledger.weak ? ` ${base.ledger.text}` : ''
        }`
      : `14:30 后扫描 ${list.length} 只中低位活跃股，没有同时满足“未涨停、涨幅 ${TAIL_MIN_PCT}%–${TAIL_MAX_PCT}%、距涨停 ≥${TAIL_MIN_GAP} 点、收盘位置 ≥${TAIL_MIN_CLOSE_STRENGTH}、成交 ≥5000 万、换手 ≤${TAIL_MAX_TURNOVER}%、板块有涨停核心”的票；不补位。` +
        (base.ledger && base.ledger.weak ? ` ${base.ledger.text}` : ''),
    universe: list.length,
    eligible: eligible.length,
    items,
    counts: Array.from(counts.entries())
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
      .slice(0, 6),
    nearMiss: near
      .sort((a, b) => b.score - a.score || num(b.geneScore, 0) - num(a.geneScore, 0))
      .slice(0, 3)
  }
  persistTailBoard(result)
  return result
}

function auctionAlertPctPart(pct) {
  return clamp(((pct - ALERT_MIN_PCT) / 5) * 100, 0, 100)
}

function auctionAlertNearPart(gap) {
  return clamp(100 - Math.max(0, num(gap, 10)) * 9, 0, 100)
}

function auctionAlertVolPart(volRatio) {
  return volRatio == null ? 50 : clamp(num(volRatio, 0) * 40, 0, 100)
}

function auctionAlertSectorPart(x) {
  if (x.sectorReady) return 100
  const n = num(x.sectorTodayCount, 0)
  if (n >= 10) return 70
  if (n >= 5) return 60
  return 20
}

/* 竞价预警分与盘中预警分分开：都重基因；盘中额外奖励“靠近涨停但还没封”和量比 */
function auctionAlertScore(x, intraday = false) {
  const gene = num(x.geneScore, 0)
  const sectorPart = auctionAlertSectorPart(x)
  const poolPart = x.fromPool ? 100 : 60
  /* 缩量加速的“防核按钮”票降权；高风险已在 eligible 直接剔除 */
  const nukePenalty = x.nuclearLevel === 'mid' ? 5 : 0
  if (intraday) {
    const nearPart = auctionAlertNearPart(x.gapToLimit)
    const volPart = auctionAlertVolPart(x.volRatio)
    return Math.round(
      clamp(
        gene * 0.45 + nearPart * 0.25 + volPart * 0.15 + sectorPart * 0.1 + poolPart * 0.05,
        0,
        100
      ) - nukePenalty
    )
  }
  const pctPart = auctionAlertPctPart(num(x.pct, 0))
  return Math.round(
    clamp(gene * 0.5 + pctPart * 0.3 + sectorPart * 0.12 + poolPart * 0.08, 0, 100) -
      nukePenalty
  )
}

function auctionAlertEligible(x, intraday = false) {
  return auctionAlertReject(x, intraday) == null
}

/* 盘前高置信：硬条件全部满足且竞价确认，才配“高置信”标签。
 * 盘中不标高置信，避免把“接近涨停但未封”当成确定性。 */
function auctionHighConfidence(x, intraday = false) {
  if (intraday) return false
  if (!auctionAlertEligible(x, false)) return false
  if (x.status !== 'confirm' || !x.auctionHard) return false
  if (!x.sectorReady) return false
  if (x.nuclearLevel === 'high' || x.nuclearLevel === 'mid') return false
  if (num(x.geneScore, 0) < ALERT_HIGH_MIN_GENE) return false
  if (num(x.pct, null) == null || num(x.pct, 0) > ALERT_HIGH_MAX_PCT) return false
  if (x.amountRatio != null && num(x.amountRatio, 0) < ALERT_HIGH_MIN_AMOUNT_RATIO) return false
  return auctionAlertScore(x, false) >= ALERT_HIGH_SCORE
}

/* 与 eligible 同一口径，但返回“卡在哪一关”，用于每日空榜诊断 */
function auctionAlertReject(x, intraday = false) {
  if (!x || !x.code) return '无代码'
  /* 20cm / 北交所直接不提醒：科创板 688/689、创业板 300/301、北交所 4/8/92 */
  if (is20cmCode(x.code)) return '双创 20cm'
  if (isBseCode(x.code)) return '北交所 30cm'
  if (x.status !== 'watch' && x.status !== 'confirm') return '未入强势候选'
  /* 已封板 / 贴涨停的票直接排除：提醒时已经买不进 */
  if (x.sealed) return '已封板 / 买不进'
  if (x.gapToLimit == null) return '距涨停未知'
  if (num(x.gapToLimit, 0) <= ALERT_MIN_GAP) return `距涨停 ${num(x.gapToLimit, 0)} 点，买不进`
  const pct = num(x.pct, null)
  if (pct == null) return '涨幅缺失'
  if (pct < ALERT_MIN_PCT) return `涨幅 ${round(pct, 2)}% 低于 ${ALERT_MIN_PCT}%`
  if (pct > ALERT_MAX_PCT) return `涨幅 ${round(pct, 2)}% 高于 ${ALERT_MAX_PCT}%`
  if (num(x.geneScore, 0) < ALERT_MIN_GENE) {
    return `基因 ${Math.round(num(x.geneScore, 0))} < ${ALERT_MIN_GENE}`
  }
  /* 三板组核按钮高风险不提醒：缩量小盘加速到 3–4 板，撤单砸盘风险不可控 */
  if (x.nuclearLevel === 'high') return '核按钮高风险'
  /* 板块三关通过，或板块涨停 ≥5 家，二者至少满足一项 */
  if (!x.sectorReady && num(x.sectorTodayCount, 0) < 5) return '板块未过三关且涨停 <5 家'
  /* 成交额缺失时不臆造；一旦有数据，必须过流动性门槛 */
  if (x.amount != null && num(x.amount, 0) < 2e7) return '成交额 <2000 万'
  if (!intraday && x.amountRatio != null && num(x.amountRatio, 0) < 2) {
    return `竞价额占昨日成交 ${round(num(x.amountRatio, 0), 1)}% <2%`
  }
  if (intraday && x.volRatio != null && num(x.volRatio, 0) < 1) {
    return `量比 ${round(num(x.volRatio, 0), 2)} <1.0`
  }
  return null
}

function alertStatusLabel(stageKey) {
  if (stageKey === 'intraday') return '盘中推荐 · 未封板'
  if (stageKey === 'final') return '竞价定稿 · 未涨停'
  return '竞价锁定 · 未涨停'
}

/* ---------------- 竞价反包：水下弱转强独立通道 ---------------- */

function reversalAlertSectorPart(x) {
  if (x.sectorReady) return 100
  const n = num(x.sectorTodayCount, 0)
  if (n >= 5) return 75
  if (n >= 2) return 60
  return 30
}

function reversalPathPart(path) {
  if (!path) return 0
  return clamp(40 + num(path.pull, 0) * 8 + (num(path.minPct, 0) <= -2 ? 10 : 0), 0, 100)
}

/* 反包预警分 = 基因 35% + 路径 30% + 现价 15% + 板块 10% + 竞价额 10%。
 * 路径占三成：没有“水下 → 拉红”的过程，单纯高开不算反包。 */
function reversalAlertScore(x) {
  const gene = num(x.geneScore, 0)
  const pathPart = reversalPathPart(x.path)
  const pctPart = clamp(((num(x.pct, 0) - REVERSAL_MIN_PCT) / 5) * 100, 0, 100)
  const sectorPart = reversalAlertSectorPart(x)
  const ratio = num(x.amountRatio, 0)
  const amountPart = ratio >= 5 ? 100 : ratio >= 3 ? 80 : 60
  const penalty = x.nuclearLevel === 'mid' ? 5 : 0
  return Math.round(
    clamp(
      gene * 0.35 + pathPart * 0.3 + pctPart * 0.15 + sectorPart * 0.1 + amountPart * 0.1,
      0,
      100
    ) - penalty
  )
}

/* 与主预警同一口径：返回卡在哪一关，空榜也能解释 */
function reversalAlertReject(x) {
  if (!x || !x.code) return '无代码'
  if (!x.reversalWatch) return '不在反包观察池'
  if (!x.path || !x.path.weakToStrong) return '竞价路径未完成水下弱转强'
  if (num(x.path.samples, 0) < REVERSAL_MIN_SAMPLES) {
    return `路径样本 ${num(x.path.samples, 0)} < ${REVERSAL_MIN_SAMPLES}`
  }
  if (num(x.path.spanMin, 0) < REVERSAL_MIN_SPAN_MIN) {
    return `路径跨度 ${num(x.path.spanMin, 0)} 分钟不足`
  }
  if (x.status !== 'watch' && x.status !== 'confirm') return '未入强势候选'
  if (x.sealed) return '已封板 / 买不进'
  if (x.gapToLimit == null) return '距涨停未知'
  if (num(x.gapToLimit, 0) <= REVERSAL_MIN_GAP) return `距涨停 ${num(x.gapToLimit, 0)} 点，追高`
  const pct = num(x.pct, null)
  if (pct == null) return '涨幅缺失'
  if (pct < REVERSAL_MIN_PCT) return `涨幅 ${round(pct, 2)}% 低于 ${REVERSAL_MIN_PCT}%`
  if (pct > REVERSAL_MAX_PCT) return `涨幅 ${round(pct, 2)}% 高于 ${REVERSAL_MAX_PCT}%`
  if (x.amount == null || num(x.amount, 0) < REVERSAL_MIN_AMOUNT) return '竞价额 <2000 万'
  if (x.amountRatio == null || num(x.amountRatio, 0) < REVERSAL_MIN_AMOUNT_RATIO) {
    return `竞价额占昨日成交 <${REVERSAL_MIN_AMOUNT_RATIO}%`
  }
  if (!x.sectorReady && num(x.sectorTodayCount, 0) < 2) return '板块无涨停核心'
  if (num(x.geneScore, 0) < REVERSAL_MIN_GENE) {
    return `基因 ${Math.round(num(x.geneScore, 0))} < ${REVERSAL_MIN_GENE}`
  }
  if (x.nuclearLevel === 'high') return '核按钮高风险'
  return null
}

function buildReversalBoard(items, { stage, tradeDate, now, alertBoard } = {}) {
  const stageKey = (stage && stage.key) || 'off'
  /* 只在不可撤单的锁定段与定稿段弹；试撮 9:15–9:20 只记路径，不提醒 */
  if (!['locked', 'final'].includes(stageKey)) return []
  const stamp = now || beijingNow()
  const stampIso = new Date().toISOString()
  const stampTime = hhmm(stamp)
  const taken = new Set((alertBoard || []).map((x) => x.code))
  return (items || [])
    .filter((x) => x && x.code && !taken.has(x.code) && reversalAlertReject(x) == null)
    .map((x) => ({
      code: x.code,
      secid: x.secid,
      name: x.name,
      sector: x.sector,
      sectorKey: x.sectorKey,
      sectorHeat: x.sectorHeat,
      sectorTodayCount: x.sectorTodayCount,
      sectorReady: !!x.sectorReady,
      lbc: 0,
      fromPool: false,
      reversalWatch: true,
      price: x.price,
      pct: x.pct,
      limitUp: x.limitUp,
      gapToLimit: x.gapToLimit,
      sealed: false,
      buyable: true,
      sealRatio: 0,
      sealFund: null,
      firstSealLabel: '--:--',
      firstSeal: 0,
      floatCap: x.floatCap,
      nuclearScore: x.nuclearScore,
      nuclearLevel: x.nuclearLevel,
      nuclearShort: x.nuclearShort,
      blowCount: 0,
      turnover: x.turnover,
      amount: x.amount,
      amountRatio: x.amountRatio,
      volRatio: x.volRatio,
      score: x.score,
      alertScore: reversalAlertScore(x),
      confidence: 'standard',
      lane: 'reversal',
      geneScore: x.geneScore,
      nodeLabel: x.nodeLabel,
      nodeTone: x.nodeTone,
      status: x.status,
      statusLabel: '竞价反包 · 水下弱转强',
      stageKey,
      alertMode: 'auction-reversal',
      prevPct: x.prevPct,
      runPct: x.runPct,
      ztCount: x.ztCount,
      path: x.path,
      pathLabel: x.pathLabel,
      tags: (x.tags || []).slice(0, 4),
      reasons: (x.reasons || []).slice(0, 4),
      risks: (x.risks || []).slice(0, 3),
      weakLabel: x.weakLabel || '',
      source: '反包观察池'
    }))
    .filter((x) => x.alertScore >= REVERSAL_SCORE_THRESHOLD)
    .sort((a, b) => b.alertScore - a.alertScore || b.score - a.score)
    .slice(0, REVERSAL_BOARD_SIZE)
    .map((x) => {
      const seen = alertFirstSeenOf(tradeDate, x.code, stamp)
      return {
        ...x,
        recommendAt: seen.at,
        recommendTime: seen.time,
        lastSeenAt: stampIso,
        lastSeenTime: stampTime
      }
    })
}

/* 预警榜只收“还能买”的票；结果直接给 /api/alerts 和前端持久化 */
function buildAlertBoard(items, { stage, tradeDate, now }) {
  const stageKey = (stage && stage.key) || 'off'
  if (!ALERT_STAGE_KEYS.includes(stageKey)) return []
  const intraday = stageKey === 'intraday'
  const stamp = now || beijingNow()
  const stampIso = new Date().toISOString()
  const stampTime = hhmm(stamp)
  return (items || [])
    .filter((x) => auctionAlertEligible(x, intraday))
    .map((x) => ({
      code: x.code,
      secid: x.secid,
      name: x.name,
      sector: x.sector,
      sectorKey: x.sectorKey,
      sectorHeat: x.sectorHeat,
      sectorTodayCount: x.sectorTodayCount,
      sectorReady: !!x.sectorReady,
      lbc: x.lbc,
      fromPool: !!x.fromPool,
      price: x.price,
      pct: x.pct,
      limitUp: x.limitUp,
      gapToLimit: x.gapToLimit,
      sealed: false,
      buyable: true,
      sealRatio: x.sealRatio,
      sealFund: x.sealFund == null ? null : x.sealFund,
      firstSealLabel: x.firstSealLabel,
      firstSeal: x.firstSeal,
      floatCap: x.floatCap,
      nuclearScore: x.nuclearScore,
      nuclearLevel: x.nuclearLevel,
      nuclearShort: x.nuclearShort,
      blowCount: x.blowCount,
      turnover: x.turnover,
      amount: x.amount,
      amountRatio: x.amountRatio,
      volRatio: x.volRatio,
      score: x.score,
      alertScore: auctionAlertScore(x, intraday),
      confidence: auctionHighConfidence(x, intraday) ? 'high' : 'standard',
      geneScore: x.geneScore,
      nodeLabel: x.nodeLabel,
      nodeTone: x.nodeTone,
      status: x.status,
      statusLabel: alertStatusLabel(stageKey),
      stageKey,
      alertMode: intraday ? 'intraday' : 'auction',
      tags: (x.tags || []).slice(0, 4),
      reasons: (x.reasons || []).slice(0, 4),
      risks: (x.risks || []).slice(0, 3),
      weakLabel: x.weakLabel || '',
      source: x.source || ''
    }))
    .filter((x) => x.alertScore >= ALERT_SCORE_THRESHOLD)
    .sort(
      (a, b) =>
        (b.confidence === 'high' ? 1 : 0) - (a.confidence === 'high' ? 1 : 0) ||
        b.alertScore - a.alertScore ||
        b.score - a.score
    )
    .slice(0, ALERT_BOARD_SIZE)
    .map((x) => {
      const seen = alertFirstSeenOf(tradeDate, x.code, stamp)
      return {
        ...x,
        recommendAt: seen.at,
        recommendTime: seen.time,
        lastSeenAt: stampIso,
        lastSeenTime: stampTime
      }
    })
}

/* ------------------------------------------------------------------ *
 * 板块溢出观察：同板块核心一字封死 → 看还能买的同板块强势票
 * ------------------------------------------------------------------ */

function spillCoreKey(x) {
  return (x && (x.sectorKey || x.sector)) || '未分类'
}

/* 只认主板 10cm、竞价撮合贴在涨停价、且竞价额 ≥500 万的核心 */
function isSpillCore(x) {
  if (!x || !x.code) return false
  if (!/^(00|60)/.test(x.code)) return false
  if (is20cmCode(x.code) || isBseCode(x.code)) return false
  if (/ST|退/i.test(x.name || '')) return false
  if (x.pct == null || x.pct < SPILL_CORE_MIN_PCT) return false
  if (x.gapToLimit == null || x.gapToLimit > 0.3) return false
  if (x.amount == null || x.amount < SPILL_CORE_MIN_AMOUNT) return false
  return true
}

function spillPeerOfQuote(q, sector, prevByCode) {
  if (!q || !q.code) return null
  const prev = prevByCode.get(q.code) || null
  const limitUp =
    q.prevClose != null && q.prevClose > 0
      ? round(q.prevClose * (1 + limitRatioFor(q.code)), 2)
      : null
  return {
    code: q.code,
    secid: q.secid || `${/^6/.test(q.code) ? 1 : 0}.${q.code}`,
    name: q.name || q.code,
    sector: sector ? sector.name : '未分类',
    sectorKey: sector ? sector.key : null,
    sectorHeat: sector ? sector.heat : null,
    sectorTodayCount: sector ? sector.todayCount : null,
    sectorReady: !!(sector && sector.dataReady),
    lbc: prev ? Math.max(1, num(prev.lbc, 1)) : 0,
    fromPool: !!prev,
    price: q.price,
    pct: q.pct == null ? null : round(q.pct, 2),
    limitUp,
    /* 与全站一致：gapToLimit 是“还差几个百分点”，不是价差 */
    gapToLimit:
      q.pct != null
        ? round(limitRatioFor(q.code) * 100 - q.pct, 2)
        : limitUp != null && q.price != null && q.price > 0
          ? round(((limitUp - q.price) / q.price) * 100, 2)
          : null,
    amount: q.amount,
    amountRatio:
      prev && num(prev.amount, 0) > 0 && q.amount != null
        ? round((q.amount / num(prev.amount, 0)) * 100, 2)
        : null,
    turnover: q.turnover,
    floatCap: q.floatCap,
    volRatio: q.volRatio
  }
}

/* 同板块跟风票必须“还没封、还买得到”；已封 / 贴板 / 涨太高都不算套利 */
function spillPeerReject(x, coreCodes) {
  if (!x || !x.code) return '无代码'
  if (coreCodes.has(x.code)) return '已是板块核心'
  if (!/^(00|60)/.test(x.code)) return '非主板'
  if (is20cmCode(x.code) || isBseCode(x.code)) return '20cm / 北交所'
  if (/ST|退/i.test(x.name || '')) return 'ST / 退市风险'
  if (x.pct == null) return '涨幅缺失'
  if (x.pct < SPILL_MIN_PCT) {
    return `涨幅 ${round(x.pct, 2)}% 低于 ${SPILL_MIN_PCT}%`
  }
  if (x.pct > SPILL_MAX_PCT) {
    return `涨幅 ${round(x.pct, 2)}% 高于 ${SPILL_MAX_PCT}%（追高 / 已封）`
  }
  if (x.gapToLimit == null) return '距涨停未知'
  if (x.gapToLimit < SPILL_MIN_GAP) {
    return `距涨停 ${round(x.gapToLimit, 1)} 点，买不进 / 追高`
  }
  if (x.amount == null || x.amount < SPILL_MIN_AMOUNT) return '竞价额 <800 万'
  return null
}

/* 溢出分：核心强度 35% + 跟风涨幅 25% + 竞价额 20% + 板块 10% + 干净度 10% */
function spillScoreOf(peer, cores, sector) {
  const maxCoreAmount = Math.max(...(cores || []).map((x) => num(x.amount, 0)), 0)
  const corePart = clamp(
    (cores || []).length * 26 + Math.min(18, (maxCoreAmount / 1e8) * 12),
    0,
    100
  )
  const pctPart = clamp(100 - Math.abs(num(peer.pct, 4.5) - 4.5) * 18, 0, 100)
  const amt = num(peer.amount, 0)
  const amountPart = amt >= 5e7 ? 100 : amt >= 2e7 ? 80 : amt >= 1e7 ? 60 : 40
  const heat = num(sector && sector.heat, 50)
  const sectorPart = clamp(heat * 0.7 + (sector && sector.dataReady ? 30 : 0), 0, 100)
  const turnover = num(peer.turnover, 0)
  const cleanPart = clamp(
    100 - (turnover > 15 ? 25 : 0) - (peer.fromPool && num(peer.lbc, 0) >= 3 ? 20 : 0),
    0,
    100
  )
  return Math.round(
    clamp(
      corePart * 0.35 +
        pctPart * 0.25 +
        amountPart * 0.2 +
        sectorPart * 0.1 +
        cleanPart * 0.1,
      0,
      100
    )
  )
}

function spillEmptyMeta(stageKey, note) {
  return {
    ready: SPILL_STAGE_KEYS.includes(stageKey),
    stageKey: stageKey || 'off',
    threshold: SPILL_SCORE_THRESHOLD,
    triggerCount: 0,
    triggers: [],
    universe: 0,
    board: 0,
    nearMiss: [],
    note
  }
}

/* 同板块贴板核心分组：竞价强势板块、预警标注与溢出榜共用一套口径 */
function sealCoreGroupsOf(items, sectorByKey) {
  const groups = new Map()
  const list = Array.isArray(items) ? items : []
  const sectorMap = sectorByKey || new Map()
  for (const x of list) {
    if (!isSpillCore(x)) continue
    const key = spillCoreKey(x)
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        sector: sectorMap.get(key) || null,
        cores: []
      })
    }
    groups.get(key).cores.push(x)
  }
  return groups
}

function buildSectorStrong(items, { stage, sectorByKey, tradeDate, now } = {}) {
  const stageKey = (stage && stage.key) || 'off'
  /* 试撮可撤单，不把 9:15–9:20 的挂单当成板块强度 */
  if (!['locked', 'final'].includes(stageKey)) return []
  const stamp = now || beijingNow()
  const groups = sealCoreGroupsOf(items, sectorByKey)
  return Array.from(groups.values())
    .filter((g) => g.cores.length >= SPILL_TRIGGER_CORES)
    .sort(
      (a, b) =>
        b.cores.length - a.cores.length ||
        num(b.sector && b.sector.heat, 0) - num(a.sector && a.sector.heat, 0) ||
        Math.max(...b.cores.map((x) => num(x.amount, 0))) -
          Math.max(...a.cores.map((x) => num(x.amount, 0)))
    )
    .slice(0, SPILL_MAX_SECTORS)
    .map((g) => {
      const seen = alertFirstSeenOf(tradeDate, `sector:${g.key}`, stamp)
      return {
        sector: g.sector ? g.sector.name : g.key,
        sectorKey: g.key,
        boardCode: g.sector && g.sector.board ? g.sector.board.code : null,
        sectorHeat: g.sector ? g.sector.heat : null,
        sectorTodayCount: g.sector ? g.sector.todayCount : null,
        sectorReady: !!(g.sector && g.sector.dataReady),
        coreCount: g.cores.length,
        recommendAt: seen.at,
        recommendTime: seen.time,
        cores: g.cores
          .slice()
          .sort((a, b) => num(b.amount, 0) - num(a.amount, 0))
          .slice(0, 4)
          .map((x) => ({
            code: x.code,
            name: x.name,
            pct: x.pct,
            amount: x.amount == null ? null : x.amount,
            sealFund: x.sealFund == null ? null : x.sealFund,
            firstSealLabel: x.firstSealLabel || '--:--'
          }))
      }
    })
}

/* ------------------------------------------------------------------ *
 * 早盘竞价异动分析：9:20 锁单 / 9:25 定稿后，按主线方向汇总竞价异动
 * 只回答“竞价完后哪些方向异动强势、强在哪”，不是买点，不改变三关与空仓结论
 * ------------------------------------------------------------------ */

const AA_STAGE_KEYS = ['locked', 'final']
const AA_BIG_GAP_PCT = 5
const AA_MID_GAP_PCT = 3
const AA_BURST_RATIO = 5
const AA_BURST_MIN_AMOUNT = 2e7
const AA_BURST_ABS_AMOUNT = 3e7
const AA_PREV_PREMIUM_PCT = 3
const AA_MIN_ANOMALIES = 2
const AA_TOP_DIRECTIONS = 4
const AA_TOP_STOCKS = 3
const AA_TOP_LONERS = 3
const AA_TOP_SEAL_RANK = 6
const AA_TOP_SEAL_STOCKS = 6
const AA_WEIGHTS = { limit: 0.4, gap: 0.25, money: 0.22, special: 0.13 }
const AA_FORMULA =
  '异动分 = 竞价涨停 40% + 高开 25% + 资金 22% + 弱转强/昨板溢价 13%，各分项满分 100'
const AA_ZERO_COUNTS = {
  limitOpen: 0,
  bigGap: 0,
  midGap: 0,
  burst: 0,
  weakToStrong: 0,
  prevPremium: 0,
  prevPool: 0
}

function aaThresholds() {
  return {
    bigGapPct: AA_BIG_GAP_PCT,
    midGapPct: AA_MID_GAP_PCT,
    burstRatio: AA_BURST_RATIO,
    burstMinAmount: AA_BURST_MIN_AMOUNT,
    burstAbsAmount: AA_BURST_ABS_AMOUNT,
    prevPremiumPct: AA_PREV_PREMIUM_PCT,
    minAnomalies: AA_MIN_ANOMALIES
  }
}

/* 非统计阶段 / 快照缺失时的占位：明确说“为什么没有”，不拿盘中数据冒充竞价 */
function auctionAnalysisIdle(stageKey, note) {
  const key = stageKey || 'off'
  let text = note || ''
  if (!text) {
    if (key === 'trial') {
      text = '9:15–9:20 允许撤单，挂单可以撤了再挂，不统计竞价异动；9:20 锁单后再看。'
    } else if (key === 'intraday') {
      text = '盘中不重新统计竞价异动：只回放当日 9:25 定稿快照；快照缺失时不事后补算。'
    } else if (key === 'preopen') {
      text = '竞价未开始：9:20 锁单后统计当日竞价异动，9:25 定稿后落快照供盘中回看。'
    } else {
      text = '非交易时段：竞价异动只在 9:20–9:30 统计并落快照，不事后补算。'
    }
  }
  return {
    ready: false,
    live: false,
    snapshot: false,
    frozen: false,
    stageKey: key,
    phaseLabel: '',
    tradeDate: null,
    at: null,
    time: null,
    sample: 0,
    anomalies: 0,
    directionCount: 0,
    lonerCount: 0,
    counts: { ...AA_ZERO_COUNTS },
    directions: [],
    loners: [],
    sealTotal: 0,
    sealStockCount: 0,
    sealGroupCount: 0,
    sealRank: [],
    sealRead: '',
    read: '',
    formula: AA_FORMULA,
    thresholds: aaThresholds(),
    note: text
  }
}

/* 回放：把 9:25 定稿快照里的竞价异动改写成只读回顾，不重新计算 */
function replayAuctionAnalysis(
  analysis,
  { hh = '9:25', intraday = false, frozen = false, dateLabel = '', preopen = false } = {}
) {
  if (!analysis || !analysis.ready) return null
  const nextText = preopen
    ? '今日 9:20 锁单后重新统计当日竞价异动。'
    : '下一交易日 9:20 锁单后重新统计当日竞价异动。'
  return {
    ...analysis,
    live: false,
    snapshot: true,
    frozen: !!frozen,
    phaseLabel: `${hh} 定稿快照`,
    note: intraday
      ? `${hh} 定稿快照，盘中只读回顾：竞价强不等于开盘强，9:30 后承接才决定是否参与；本模块不改变严格三关与空仓结论。`
      : `${hh} 定稿快照回顾（${dateLabel || '上一交易日'}）：竞价强不等于开盘强；${nextText}`
  }
}

/* 竞价封单额：只认实时五档买一贴涨停的封单（bookSealFund），旧快照 / 昨日池封单不算 */
function aaAuctionSeal(x) {
  if (!x || x.bookSealFund == null) return null
  const v = num(x.bookSealFund, null)
  if (v == null || v <= 0) return null
  return Math.round(v)
}

function aaSealText(v) {
  if (v == null || !Number.isFinite(v)) return '--'
  const abs = Math.abs(v)
  if (abs >= 1e8) return `${(v / 1e8).toFixed(2)}亿`
  if (abs >= 1e4) return `${Math.round(v / 1e4)}万`
  return `${Math.round(v)}`
}

function aaPublicStock(s) {
  return {
    code: s.code,
    name: s.name,
    industry: s.industry,
    price: s.price == null ? null : s.price,
    pct: s.pct,
    amount: s.amount,
    amountRatio: s.amountRatio,
    turnover: s.turnover == null ? null : s.turnover,
    floatCap: s.floatCap == null ? null : s.floatCap,
    sealFund: s.sealFund == null ? null : s.sealFund,
    sealRatio: s.sealRatio == null ? null : s.sealRatio,
    limitOpen: s.limitOpen,
    burst: s.burst,
    weakToStrong: s.weakToStrong,
    prevBoard: s.prevBoard || 0,
    tags: s.tags || []
  }
}

function buildAuctionAnalysis(
  items,
  { stage, tradeDate, now, latestIsToday = false, prevByCode = null } = {}
) {
  const stageKey = (stage && stage.key) || 'off'
  if (!AA_STAGE_KEYS.includes(stageKey)) return auctionAnalysisIdle(stageKey)
  const stamp = now || beijingNow()
  const prevMap = prevByCode instanceof Map ? prevByCode : new Map()
  const list = (Array.isArray(items) ? items : []).filter(
    (x) => x && x.code && x.pct != null && !x.tailScan
  )
  const counts = { ...AA_ZERO_COUNTS }
  const rows = []

  for (const x of list) {
    const pct = num(x.pct, null)
    if (pct == null) continue
    const amount = x.amount != null ? num(x.amount, null) : null
    const amountRatio = x.amountRatio != null ? num(x.amountRatio, null) : null
    const limitOpen = x.sealed === true
    /* 竞价爆量：≥2000 万且 ≥昨日成交 5%；全市场扫描票缺昨日成交额，按 ≥3000 万绝对额计。
       竞价翻绿只算放量分歧，不计“强势异动” */
    const burstRaw =
      amount != null &&
      amount >= AA_BURST_MIN_AMOUNT &&
      ((amountRatio != null && amountRatio >= AA_BURST_RATIO) ||
        (amountRatio == null && amount >= AA_BURST_ABS_AMOUNT))
    const burst = burstRaw && pct >= 0
    const bigGap = !limitOpen && pct >= AA_BIG_GAP_PCT
    const midGap = !limitOpen && pct >= AA_MID_GAP_PCT && pct < AA_BIG_GAP_PCT
    const weakToStrong = !!(x.path && x.path.weakToStrong)

    /* 昨板：锁单时涨停池还是昨日；9:25 后池子可能已切成今日，用昨日池 + 连板数还原“昨日涨停” */
    const prevInPool = latestIsToday ? prevMap.get(x.code) || null : null
    const fromPrevPool = latestIsToday
      ? !!prevInPool || (!!x.fromPool && num(x.lbc, 0) >= 2)
      : !!x.fromPool
    let prevBoard = 0
    if (fromPrevPool) {
      if (latestIsToday) {
        prevBoard = x.fromPool
          ? Math.max(1, num(x.lbc, 0) - 1)
          : Math.max(1, num(prevInPool && prevInPool.lbc, 1))
      } else {
        prevBoard = Math.max(1, num(x.lbc, 1))
      }
    }
    const prevPremium = fromPrevPool && pct >= AA_PREV_PREMIUM_PCT
    const anomaly = limitOpen || bigGap || midGap || burst || weakToStrong

    if (limitOpen) counts.limitOpen += 1
    if (bigGap) counts.bigGap += 1
    if (midGap) counts.midGap += 1
    if (burst) counts.burst += 1
    if (weakToStrong) counts.weakToStrong += 1
    if (prevPremium) counts.prevPremium += 1
    if (fromPrevPool) counts.prevPool += 1

    const tags = []
    if (limitOpen) tags.push('竞价涨停')
    if (bigGap) tags.push(`高开≥${AA_BIG_GAP_PCT}%`)
    if (midGap) tags.push(`高开${AA_MID_GAP_PCT}–${AA_BIG_GAP_PCT}%`)
    if (burst) tags.push('竞价爆量')
    if (weakToStrong) tags.push('水下弱转强')
    if (prevBoard >= 2) tags.push(`昨${prevBoard}板`)
    else if (prevBoard === 1) tags.push('昨板')

    const rawIndustry = String(x.industry || '').trim()
    const rawSector = String(x.sector || '').trim()
    const industry = rawIndustry || (rawSector && rawSector !== '未分类' ? rawSector : '') || '未分类'
    const cluster = clusterOf(industry)
    const isOther = cluster.key === 'other'
    const groupKey = industry === '未分类' ? null : isOther ? `other:${industry}` : cluster.key
    const groupLabel = industry === '未分类' ? '未分类' : isOther ? industry : cluster.label

    /* 竞价封单只认“竞价涨停 + 五档买一贴涨停”：封单额 bookSealFund、封比 = 封单额 / 流通市值 */
    const floatCap = x.floatCap != null ? num(x.floatCap, null) : null
    const sealFund = limitOpen ? aaAuctionSeal(x) : null
    const sealRatio =
      sealFund != null && floatCap != null && floatCap > 0
        ? round((sealFund / floatCap) * 100, 2)
        : null

    rows.push({
      code: x.code,
      name: x.name || x.code,
      industry,
      price: x.price == null ? null : num(x.price, null),
      pct: round(pct, 2),
      amount,
      amountRatio: amountRatio == null ? null : round(amountRatio, 2),
      turnover: x.turnover == null ? null : round(num(x.turnover, 0), 2),
      floatCap,
      sealFund,
      sealRatio,
      limitOpen,
      bigGap,
      midGap,
      burst,
      weakToStrong,
      prevBoard,
      fromPrevPool,
      prevPremium,
      anomaly,
      isCore: anomaly ? isSpillCore(x) : false,
      tags,
      groupKey,
      groupLabel
    })
  }

  /* 样本内竞价封单合计：只汇总竞价涨停且五档给出封单额的个股（含单点与未分类，作为占比分母） */
  const sealTotal = rows.reduce((a, m) => a + (m.sealFund != null ? m.sealFund : 0), 0)
  const sealStockCount = rows.filter((m) => m.sealFund != null).length

  const groups = new Map()
  for (const s of rows) {
    if (!s.groupKey) continue
    if (!groups.has(s.groupKey)) {
      groups.set(s.groupKey, {
        key: s.groupKey,
        label: s.groupLabel,
        clusterKey: s.groupKey.startsWith('other:') ? 'other' : s.groupKey,
        isOther: s.groupKey.startsWith('other:'),
        members: []
      })
    }
    groups.get(s.groupKey).members.push(s)
  }

  const directionAll = []
  const qualified = []
  const qualifiedKeys = new Set()
  for (const g of groups.values()) {
    const members = g.members
    const anomalies = members.filter((m) => m.anomaly)
    if (!anomalies.length) continue
    /* ≥2 只异动才算“成方向”；只有 1 只也统计封单，但 qualified=false，只进封单榜并标明单点 */
    const isQualified = anomalies.length >= AA_MIN_ANOMALIES
    const limitCount = anomalies.filter((m) => m.limitOpen).length
    const coreCount = anomalies.filter((m) => m.isCore).length
    const bigGapCount = anomalies.filter((m) => m.bigGap).length
    const midGapCount = anomalies.filter((m) => m.midGap).length
    const burstCount = anomalies.filter((m) => m.burst).length
    const weakCount = anomalies.filter((m) => m.weakToStrong).length
    const prevPremiumCount = anomalies.filter((m) => m.prevPremium).length
    const prevMembers = members.filter((m) => m.fromPrevPool)
    const poolAvgPct = prevMembers.length
      ? round(prevMembers.reduce((a, m) => a + num(m.pct, 0), 0) / prevMembers.length, 2)
      : null
    const amountSum = anomalies.reduce((a, m) => a + num(m.amount, 0), 0)
    const maxAmount = Math.max(...anomalies.map((m) => num(m.amount, 0)), 0)
    const maxPct = Math.max(...anomalies.map((m) => num(m.pct, 0)))

    /* 封单额度：方向内竞价涨停股的五档买一封单合计，只用于排序，不改异动分 */
    const sealRows = anomalies
      .filter((m) => m.sealFund != null)
      .sort((a, b) => b.sealFund - a.sealFund)
    const sealSum = sealRows.reduce((a, m) => a + num(m.sealFund, 0), 0)
    const sealCount = sealRows.length
    const maxSeal = sealCount ? sealRows[0].sealFund : 0
    const sealRatioSum = round(sealRows.reduce((a, m) => a + num(m.sealRatio, 0), 0), 2)
    const sealShare = sealTotal > 0 ? round((sealSum / sealTotal) * 100, 1) : null

    /* 细分行业：同方向里再按行业拆一层，看封单落在哪个细分（如交运里的物流 / 铁路公路） */
    const subMap = new Map()
    for (const m of anomalies) {
      if (!subMap.has(m.industry)) {
        subMap.set(m.industry, {
          name: m.industry,
          anomalyCount: 0,
          limitCount: 0,
          sealCount: 0,
          sealSum: 0,
          maxSeal: 0
        })
      }
      const sub = subMap.get(m.industry)
      sub.anomalyCount += 1
      if (m.limitOpen) sub.limitCount += 1
      if (m.sealFund != null) {
        sub.sealCount += 1
        sub.sealSum += m.sealFund
        if (m.sealFund > sub.maxSeal) sub.maxSeal = m.sealFund
      }
    }
    const subs = Array.from(subMap.values()).sort(
      (a, b) =>
        b.sealSum - a.sealSum ||
        b.anomalyCount - a.anomalyCount ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    )

    const limitPart = Math.min(100, limitCount * 50)
    const gapPart = Math.min(100, bigGapCount * 40 + midGapCount * 18)
    let moneyBase = 0
    if (amountSum >= 3e8) moneyBase = 100
    else if (amountSum >= 1.5e8) moneyBase = 86
    else if (amountSum >= 8e7) moneyBase = 72
    else if (amountSum >= 4e7) moneyBase = 58
    else if (amountSum >= 2e7) moneyBase = 44
    else if (amountSum >= 1e7) moneyBase = 30
    else if (amountSum > 0) moneyBase = 16
    const moneyPart = Math.min(100, moneyBase + burstCount * 8)
    const specialPart = Math.min(100, weakCount * 45 + prevPremiumCount * 15)
    const score = Math.round(
      clamp(
        limitPart * AA_WEIGHTS.limit +
          gapPart * AA_WEIGHTS.gap +
          moneyPart * AA_WEIGHTS.money +
          specialPart * AA_WEIGHTS.special,
        0,
        99
      )
    )

    const tags = []
    if (limitCount) tags.push(`竞价涨停 ×${limitCount}`)
    if (coreCount >= SPILL_TRIGGER_CORES) tags.push(`核心贴板 ${coreCount} 只`)
    if (bigGapCount) tags.push(`高开≥${AA_BIG_GAP_PCT}% ×${bigGapCount}`)
    if (midGapCount) tags.push(`高开${AA_MID_GAP_PCT}–${AA_BIG_GAP_PCT}% ×${midGapCount}`)
    if (burstCount) tags.push(`竞价爆量 ×${burstCount}`)
    if (weakCount) tags.push(`水下弱转强 ×${weakCount}`)
    if (prevPremiumCount) tags.push(`昨板溢价 ×${prevPremiumCount}`)
    if (sealSum > 0) tags.push(`封单 ${aaSealText(sealSum)}`)

    const briefParts = []
    if (limitCount) briefParts.push(`${limitCount} 只竞价涨停`)
    if (bigGapCount) briefParts.push(`${bigGapCount} 只高开≥${AA_BIG_GAP_PCT}%`)
    if (burstCount) briefParts.push(`${burstCount} 只竞价爆量`)
    if (weakCount) briefParts.push(`${weakCount} 只水下弱转强`)
    if (prevPremiumCount) briefParts.push(`${prevPremiumCount} 只昨板溢价`)
    const brief = briefParts.slice(0, 2).join('、') || `${anomalies.length} 只异动`

    const indMap = new Map()
    for (const m of anomalies) indMap.set(m.industry, (indMap.get(m.industry) || 0) + 1)
    const industries = Array.from(indMap.entries())
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map((e) => e[0])

    const stocks = anomalies
      .slice()
      .sort(
        (a, b) =>
          Number(b.limitOpen) - Number(a.limitOpen) ||
          Number(b.weakToStrong) - Number(a.weakToStrong) ||
          Number(b.bigGap) - Number(a.bigGap) ||
          num(b.amount, 0) - num(a.amount, 0)
      )
      .slice(0, AA_TOP_STOCKS)
      .map(aaPublicStock)

    /* 封单明细：异动股按封单额从高到低（未封板的排在后面），封单榜展开时逐只列出 */
    const sealStocks = anomalies
      .slice()
      .sort(
        (a, b) =>
          Number(b.sealFund != null) - Number(a.sealFund != null) ||
          num(b.sealFund, 0) - num(a.sealFund, 0) ||
          Number(b.limitOpen) - Number(a.limitOpen) ||
          Number(b.weakToStrong) - Number(a.weakToStrong) ||
          Number(b.bigGap) - Number(a.bigGap) ||
          num(b.amount, 0) - num(a.amount, 0)
      )
      .slice(0, AA_TOP_SEAL_STOCKS)
      .map(aaPublicStock)

    const direction = {
      key: g.key,
      label: g.label,
      clusterKey: g.clusterKey,
      isOther: g.isOther,
      qualified: isQualified,
      score,
      tags,
      brief,
      stockCount: members.length,
      anomalyCount: anomalies.length,
      limitCount,
      coreCount,
      bigGapCount,
      midGapCount,
      burstCount,
      weakCount,
      prevPremiumCount,
      prevPoolCount: prevMembers.length,
      poolAvgPct,
      amountSum,
      maxAmount,
      maxPct: round(maxPct, 2),
      sealSum,
      sealCount,
      sealRatioSum,
      maxSeal,
      sealShare,
      subs,
      industries,
      stocks,
      sealStocks
    }
    directionAll.push(direction)
    if (isQualified) {
      qualified.push(direction)
      qualifiedKeys.add(g.key)
    }
  }

  qualified.sort(
    (a, b) =>
      b.score - a.score ||
      b.limitCount - a.limitCount ||
      b.bigGapCount - a.bigGapCount ||
      b.amountSum - a.amountSum ||
      (a.label < b.label ? -1 : a.label > b.label ? 1 : 0)
  )
  const directionCount = qualified.length
  const directions = qualified.slice(0, AA_TOP_DIRECTIONS).map((d, i) => ({ ...d, rank: i + 1 }))

  /* 封单榜：按方向竞价封单合计从高到低；不足 2 只的单点方向有封单也列，但 qualified=false 标明不成方向 */
  const sealAll = directionAll
    .filter((d) => d.sealSum > 0)
    .slice()
    .sort(
      (a, b) =>
        b.sealSum - a.sealSum ||
        Number(b.qualified) - Number(a.qualified) ||
        b.score - a.score ||
        b.limitCount - a.limitCount ||
        b.bigGapCount - a.bigGapCount ||
        b.amountSum - a.amountSum ||
        (a.label < b.label ? -1 : a.label > b.label ? 1 : 0)
    )
  const sealRank = sealAll.slice(0, AA_TOP_SEAL_RANK).map((d, i) => ({ ...d, rank: i + 1 }))

  /* 单点异动：所在方向异动不足 2 只，但个股本身够强（涨停开 / 高开≥5% / 水下弱转强 / 爆量且涨幅≥3%） */
  const lonerAll = rows.filter(
    (m) =>
      m.anomaly &&
      !qualifiedKeys.has(m.groupKey) &&
      (m.limitOpen || m.bigGap || m.weakToStrong || (m.burst && m.pct >= AA_MID_GAP_PCT))
  )
  lonerAll.sort(
    (a, b) =>
      Number(b.limitOpen) - Number(a.limitOpen) ||
      Number(b.bigGap) - Number(a.bigGap) ||
      Number(b.weakToStrong) - Number(a.weakToStrong) ||
      num(b.amount, 0) - num(a.amount, 0)
  )
  const loners = lonerAll.slice(0, AA_TOP_LONERS).map(aaPublicStock)

  let read = ''
  if (directions.length) {
    const topD = directions[0]
    read = `竞价最强方向：${topD.label}（异动分 ${topD.score}，${topD.brief}）`
    const second = directions[1]
    if (second) read += `；其次 ${second.label}（${second.score} 分）`
    read += '。'
  } else if (lonerAll.length) {
    const names = loners.map((s) => s.name).join('、')
    read = `竞价没有成方向的异动：只有 ${names}${
      lonerAll.length > loners.length ? ` 等 ${lonerAll.length} 只` : ''
    }单点强势，不算板块性机会。`
  } else {
    read = '竞价没有成方向的异动：没有任何方向出现 ≥2 只异动个股，不硬凑，空仓也是结论。'
  }

  let sealRead = ''
  if (sealAll.length) {
    const topSeal = sealAll[0]
    const topStock = topSeal.sealStocks.find((s) => s.sealFund != null)
    sealRead = `封单最厚：${topSeal.label}（竞价封单 ${aaSealText(topSeal.sealSum)}，占样本封单 ${topSeal.sealShare}%${
      topStock ? `，${topStock.name} ${aaSealText(topStock.sealFund)} 居首` : ''
    }）`
    const secondSeal = sealAll[1]
    if (secondSeal) {
      sealRead += `；其次 ${secondSeal.label}（${aaSealText(secondSeal.sealSum)}，占 ${secondSeal.sealShare}%）`
    }
    sealRead += topSeal.qualified ? '。' : '。单点封单不成方向，只作记录。'
  } else if (counts.limitOpen > 0) {
    sealRead = `样本内 ${counts.limitOpen} 只竞价涨停，但盘口未返回封单额，封单榜暂无可排序数据。`
  } else {
    sealRead = '样本内没有竞价涨停封单，封单榜为空；看竞价异动方向（高开 / 爆量 / 弱转强）。'
  }

  const phaseLabel = stageKey === 'locked' ? '9:20 锁单' : '9:25 定稿'
  const note =
    stageKey === 'locked'
      ? '9:20–9:25 不可撤单，锁单后即时统计；9:25 定稿前撮合价仍可能变化，9:30 后承接才决定是否参与。'
      : '9:25 竞价定稿统计。竞价强只是起点：一字买不到、高开也可能兑现，9:30 后承接才决定是否参与。'

  return {
    ready: true,
    live: true,
    snapshot: false,
    frozen: false,
    stageKey,
    phaseLabel,
    tradeDate: tradeDate || null,
    at: new Date().toISOString(),
    time: hhmm(stamp),
    sample: rows.length,
    anomalies: rows.filter((m) => m.anomaly).length,
    directionCount,
    lonerCount: lonerAll.length,
    counts,
    directions,
    loners,
    sealTotal: Math.round(sealTotal),
    sealStockCount,
    sealGroupCount: sealAll.length,
    sealRank,
    sealRead,
    read,
    formula: AA_FORMULA,
    thresholds: aaThresholds(),
    note
  }
}

/* 首页「早盘竞价结果」摘要：只带结论、计数、方向封单榜与封单明细，不传整份竞价页数据。
 * 旧版快照没有 sealRank / sealStocks 时 sealLegacy=true，方向照常回放，但明说封单未记录、不补算 */
function aaBriefRankRow(d, i) {
  return {
    rank: d.rank != null ? d.rank : i + 1,
    key: d.key,
    label: d.label,
    clusterKey: d.clusterKey,
    isOther: !!d.isOther,
    qualified: d.qualified !== false,
    score: d.score == null ? null : d.score,
    brief: d.brief || '',
    tags: Array.isArray(d.tags) ? d.tags : [],
    stockCount: d.stockCount == null ? 0 : d.stockCount,
    anomalyCount: d.anomalyCount == null ? 0 : d.anomalyCount,
    limitCount: d.limitCount == null ? 0 : d.limitCount,
    bigGapCount: d.bigGapCount == null ? 0 : d.bigGapCount,
    midGapCount: d.midGapCount == null ? 0 : d.midGapCount,
    burstCount: d.burstCount == null ? 0 : d.burstCount,
    weakCount: d.weakCount == null ? 0 : d.weakCount,
    prevPremiumCount: d.prevPremiumCount == null ? 0 : d.prevPremiumCount,
    amountSum: d.amountSum == null ? 0 : d.amountSum,
    sealSum: d.sealSum == null ? null : d.sealSum,
    sealCount: d.sealCount == null ? null : d.sealCount,
    sealRatioSum: d.sealRatioSum == null ? null : d.sealRatioSum,
    maxSeal: d.maxSeal == null ? null : d.maxSeal,
    sealShare: d.sealShare == null ? null : d.sealShare,
    sealStocks: Array.isArray(d.sealStocks) ? d.sealStocks : [],
    subs: Array.isArray(d.subs) ? d.subs : [],
    industries: Array.isArray(d.industries) ? d.industries : []
  }
}

function buildAuctionBrief(analysis) {
  if (!analysis || !analysis.ready) {
    const idle = analysis || auctionAnalysisIdle('off')
    return {
      ready: false,
      live: false,
      snapshot: false,
      frozen: false,
      stageKey: idle.stageKey || 'off',
      phaseLabel: idle.phaseLabel || '',
      tradeDate: idle.tradeDate || null,
      at: null,
      time: idle.time || null,
      sample: 0,
      anomalies: 0,
      directionCount: 0,
      lonerCount: 0,
      counts: { ...AA_ZERO_COUNTS, ...(idle.counts || {}) },
      sealLegacy: false,
      sealTotal: 0,
      sealStockCount: 0,
      sealGroupCount: 0,
      sealRead: '',
      sealRank: [],
      read: '',
      formula: idle.formula || AA_FORMULA,
      thresholds: idle.thresholds || aaThresholds(),
      note: idle.note || ''
    }
  }
  const sealLegacy = !Array.isArray(analysis.sealRank)
  let sealRank = []
  if (!sealLegacy) {
    sealRank = analysis.sealRank.slice(0, AA_TOP_SEAL_RANK).map(aaBriefRankRow)
  } else if (Array.isArray(analysis.directions)) {
    sealRank = analysis.directions.slice(0, AA_TOP_SEAL_RANK).map((d, i) =>
      aaBriefRankRow(
        {
          ...d,
          qualified: d.qualified !== false,
          sealSum: null,
          sealCount: null,
          sealRatioSum: null,
          maxSeal: null,
          sealShare: null,
          sealStocks: [],
          subs: []
        },
        i
      )
    )
  }
  return {
    ready: true,
    live: !!analysis.live,
    snapshot: !!analysis.snapshot,
    frozen: !!analysis.frozen,
    stageKey: analysis.stageKey || 'off',
    phaseLabel: analysis.phaseLabel || '',
    tradeDate: analysis.tradeDate || null,
    at: analysis.at || null,
    time: analysis.time || null,
    sample: analysis.sample || 0,
    anomalies: analysis.anomalies || 0,
    directionCount: analysis.directionCount || 0,
    lonerCount: analysis.lonerCount || 0,
    counts: { ...AA_ZERO_COUNTS, ...(analysis.counts || {}) },
    sealLegacy,
    sealTotal: sealLegacy ? null : num(analysis.sealTotal, 0),
    sealStockCount: sealLegacy ? null : num(analysis.sealStockCount, 0),
    sealGroupCount: sealLegacy ? null : num(analysis.sealGroupCount, 0),
    sealRead: sealLegacy ? '' : analysis.sealRead || '',
    sealRank,
    read: analysis.read || '',
    formula: analysis.formula || AA_FORMULA,
    thresholds: analysis.thresholds || aaThresholds(),
    note: analysis.note || ''
  }
}

async function buildSpillBoard(
  items,
  {
    stage,
    sectorByKey,
    prevByCode,
    tradeDate,
    now,
    taken,
    constituentsOf
  } = {}
) {
  const stageKey = (stage && stage.key) || 'off'
  if (!SPILL_STAGE_KEYS.includes(stageKey)) {
    return {
      board: [],
      meta: spillEmptyMeta(
        stageKey,
        '只在 9:25–9:30 竞价定稿后计算：试撮可撤单、锁单段撮合价仍可能下移，不提前猜溢出。'
      )
    }
  }
  const list = Array.isArray(items) ? items : []
  const sectorMap = sectorByKey || new Map()
  const prevMap = prevByCode || new Map()
  const stamp = now || beijingNow()
  const stampIso = new Date().toISOString()
  const stampTime = hhmm(stamp)
  const takenCodes = taken || new Set()

  /* 1）先找“同板块 ≥2 只核心封在涨停价”的板块 */
  const groups = sealCoreGroupsOf(list, sectorMap)
  const triggers = Array.from(groups.values())
    .filter((g) => g.cores.length >= SPILL_TRIGGER_CORES)
    .sort(
      (a, b) =>
        b.cores.length - a.cores.length ||
        num(b.sector && b.sector.heat, 0) - num(a.sector && a.sector.heat, 0) ||
        Math.max(...b.cores.map((x) => num(x.amount, 0))) -
          Math.max(...a.cores.map((x) => num(x.amount, 0)))
    )
    .slice(0, SPILL_MAX_SECTORS)

  if (!triggers.length) {
    return {
      board: [],
      meta: spillEmptyMeta(
        stageKey,
        '没有同板块 ≥2 只核心封在涨停价（且竞价额 ≥500 万），不生成溢出观察；不为凑数放宽。'
      )
    }
  }

  const fetchConstituents = constituentsOf || getConstituents
  const candidates = []
  const near = []
  const triggerRows = []
  const seenPeers = new Set()

  for (const group of triggers) {
    const coreCodes = new Set(group.cores.map((x) => x.code))
    const coreRows = group.cores
      .slice()
      .sort((a, b) => num(b.amount, 0) - num(a.amount, 0))
      .slice(0, 4)
      .map((x) => ({
        code: x.code,
        name: x.name,
        pct: x.pct,
        amount: x.amount == null ? null : x.amount,
        sealFund: x.sealFund == null ? null : x.sealFund,
        firstSealLabel: x.firstSealLabel || '--:--'
      }))
    const triggerSeen = alertFirstSeenOf(tradeDate, `sector:${group.key}`, stamp)
    triggerRows.push({
      sector: group.sector ? group.sector.name : group.key,
      sectorKey: group.key,
      boardCode: group.sector && group.sector.board ? group.sector.board.code : null,
      sectorHeat: group.sector ? group.sector.heat : null,
      sectorTodayCount: group.sector ? group.sector.todayCount : null,
      sectorReady: !!(group.sector && group.sector.dataReady),
      coreCount: group.cores.length,
      recommendAt: triggerSeen.at,
      recommendTime: triggerSeen.time,
      cores: coreRows
    })
    const triggerRow = triggerRows[triggerRows.length - 1]

    const peers = []
    const seenLocal = new Set()
    if (group.sector && group.sector.board && group.sector.board.code) {
      try {
        const quotes = await fetchConstituents(
          group.sector.board.code,
          SPILL_CONSTITUENT_LIMIT
        )
        for (const q of quotes || []) {
          if (!q || !q.code || seenLocal.has(q.code)) continue
          seenLocal.add(q.code)
          const peer = spillPeerOfQuote(q, group.sector, prevMap)
          if (peer) peers.push(peer)
        }
      } catch (err) {
        /* 成分拉取失败时仍用全市场扫描里的同板块票兜底，不阻断榜单 */
      }
    }
    /* 全市场扫描已覆盖同板块涨幅居前的票；成分接口失败也不会完全空着 */
    for (const x of list) {
      if (!x || !x.code || spillCoreKey(x) !== group.key) continue
      if (seenLocal.has(x.code)) continue
      seenLocal.add(x.code)
      peers.push({
        ...x,
        sector: group.sector ? group.sector.name : x.sector,
        sectorKey: group.key,
        sectorReady: !!(group.sector && group.sector.dataReady)
      })
    }

    for (const peer of peers) {
      if (!peer || !peer.code) continue
      if (seenPeers.has(peer.code)) continue
      seenPeers.add(peer.code)
      if (takenCodes.has(peer.code)) continue
      const reason = spillPeerReject(peer, coreCodes)
      if (reason) {
        /* 核心 / 非主板 / 20cm / ST 不是“差一点”的观察对象，不塞进落选名单 */
        if (
          ![
            '已是板块核心',
            '非主板',
            '20cm / 北交所',
            'ST / 退市风险',
            '无代码',
            '涨幅缺失'
          ].includes(reason)
        ) {
          near.push({
            code: peer.code,
            name: peer.name,
            pct: peer.pct,
            amount: peer.amount == null ? null : peer.amount,
            reason
          })
        }
        continue
      }
      const spillScore = spillScoreOf(peer, group.cores, group.sector)
      if (spillScore < SPILL_SCORE_THRESHOLD) {
        near.push({
          code: peer.code,
          name: peer.name,
          pct: peer.pct,
          amount: peer.amount == null ? null : peer.amount,
          reason: `溢出分 ${spillScore} < ${SPILL_SCORE_THRESHOLD}`
        })
        continue
      }
      candidates.push({
        code: peer.code,
        secid: peer.secid || `${/^6/.test(peer.code) ? 1 : 0}.${peer.code}`,
        name: peer.name,
        sector: triggerRow.sector,
        sectorKey: group.key,
        sectorHeat: group.sector ? group.sector.heat : null,
        sectorTodayCount: group.sector ? group.sector.todayCount : null,
        sectorReady: !!(group.sector && group.sector.dataReady),
        lbc: peer.lbc || 0,
        fromPool: !!peer.fromPool,
        price: peer.price,
        pct: peer.pct,
        limitUp: peer.limitUp,
        gapToLimit: peer.gapToLimit,
        sealed: false,
        buyable: true,
        sealRatio: 0,
        sealFund: null,
        firstSealLabel: '--:--',
        firstSeal: 0,
        blowCount: 0,
        floatCap: peer.floatCap,
        nuclearScore: 0,
        nuclearLevel: 'low',
        nuclearShort: '',
        turnover: peer.turnover,
        amount: peer.amount,
        amountRatio: peer.amountRatio,
        volRatio: peer.volRatio,
        score: spillScore,
        alertScore: spillScore,
        confidence: 'watch',
        geneScore: null,
        nodeLabel: '',
        nodeTone: 'watch',
        status: 'watch',
        statusLabel: '板块溢出 · 同板块套利观察',
        stageKey,
        alertMode: 'auction-spill',
        lane: 'spill',
        watchOnly: true,
        spillCoreCount: group.cores.length,
        spillCoreNames: coreRows.map((x) => x.name).join('、'),
        sectorSealCount: group.cores.length,
        sectorSealNames: coreRows.map((x) => x.name).join('、'),
        tags: Array.from(
          new Set([
            '核心一字',
            '同板块套利',
            '观察层',
            ...(peer.fromPool ? ['昨日涨停池'] : ['非涨停池'])
          ])
        ).slice(0, 4),
        reasons: [
          `「${triggerRow.sector}」已有 ${group.cores.length} 只核心封在涨停价：${coreRows
            .map((x) => x.name)
            .join('、')}`,
          `同板块 ${peer.name} 竞价 ${peer.pct > 0 ? '+' : ''}${round(peer.pct, 2)}%，距涨停 ${round(
            Math.max(0, peer.gapToLimit),
            1
          )} 点，竞价额 ${amountText(peer.amount)}`,
          peer.amountRatio != null
            ? `竞价额占昨日成交 ${round(peer.amountRatio, 1)}%`
            : '非昨日涨停池，缺昨日成交占比，只能按竞价额与涨幅观察'
        ],
        risks: Array.from(
          new Set([
            '核心一字买不进，跟风票是资金外溢预期；不是三关推荐，可能冲高回落',
            '竞价强不等于开盘强，9:30 后跌破竞价价或板块核心炸板按失效',
            ...(peer.amount < 2e7 ? ['竞价额 <2000 万，流动性偏弱'] : []),
            ...(num(peer.turnover, 0) > 15 ? ['换手偏高，防开板兑现'] : []),
            ...(peer.fromPool && num(peer.lbc, 0) >= 3 ? ['昨日已 3 板以上，高位分歧风险'] : [])
          ])
        ).slice(0, 3)
      })
    }
  }

  const board = candidates
    .sort(
      (a, b) =>
        b.alertScore - a.alertScore ||
        num(b.amount, 0) - num(a.amount, 0)
    )
    .slice(0, SPILL_BOARD_SIZE)
    .map((x) => {
      const seen = alertFirstSeenOf(tradeDate, x.code, stamp)
      return {
        ...x,
        recommendAt: seen.at,
        recommendTime: seen.time,
        lastSeenAt: stampIso,
        lastSeenTime: stampTime
      }
    })

  return {
    board,
    meta: {
      ready: true,
      stageKey,
      threshold: SPILL_SCORE_THRESHOLD,
      triggerCount: triggerRows.length,
      triggers: triggerRows,
      universe: seenPeers.size,
      board: board.length,
      nearMiss: near
        .sort(
          (a, b) =>
            num(b.amount, 0) - num(a.amount, 0) ||
            num(b.pct, 0) - num(a.pct, 0)
        )
        .slice(0, 3),
      note: board.length
        ? '核心一字封死，才看同板块还能买的强势票；候选必须未封、+2.5%~+7%、距涨停 ≥1.5 点、竞价额 ≥800 万。这是观察层，不是三关推荐，也不改变空仓结论。'
        : '有核心一字，但同板块没有同时满足“未封、+2.5%~+7%、距涨停 ≥1.5 点、竞价额 ≥800 万”的票；不硬凑。'
    }
  }
}

/* 空榜也要说清原因：统计每个候选卡在哪一关，并给出最接近的 3 只 */
function alertRejectGroup(reason) {  if (!reason) return ''
  if (reason.startsWith('涨幅') && reason.includes('低于')) return '涨幅低于 2%'
  if (reason.startsWith('涨幅') && reason.includes('高于')) return '涨幅高于 8%'
  if (reason.startsWith('距涨停')) return '距涨停太近 / 买不进'
  if (reason.startsWith('基因')) return '基因不足'
  if (reason.includes('板块')) return '板块未共振'
  if (reason.startsWith('竞价额')) return '竞价额占比不足'
  if (reason.startsWith('量比')) return '量比不足'
  if (reason.startsWith('预警分')) return '预警分不足'
  return reason
}

function buildAlertFunnel(items, board, { stage } = {}) {
  const stageKey = (stage && stage.key) || 'off'
  const intraday = stageKey === 'intraday'
  const list = Array.isArray(items) ? items : []
  const pool = list.filter((x) => x && (x.status === 'watch' || x.status === 'confirm'))
  const boardCodes = new Set((board || []).map((x) => x.code))
  const counts = new Map()
  if (list.length > pool.length) {
    counts.set('未入强势候选', list.length - pool.length)
  }
  const near = []
  let eligible = 0
  for (const x of pool) {
    if (!x || !x.code) continue
    const reason = auctionAlertReject(x, intraday)
    const alertScore = auctionAlertScore(x, intraday)
    if (!reason) {
      eligible++
      if (alertScore < ALERT_SCORE_THRESHOLD) {
        const r = `预警分 ${alertScore} < ${ALERT_SCORE_THRESHOLD}`
        const key = alertRejectGroup(r)
        counts.set(key, (counts.get(key) || 0) + 1)
        near.push({
          code: x.code,
          name: x.name,
          pct: x.pct,
          geneScore: x.geneScore,
          alertScore,
          reason: r
        })
      }
      continue
    }
    const key = alertRejectGroup(reason)
    counts.set(key, (counts.get(key) || 0) + 1)
    near.push({
      code: x.code,
      name: x.name,
      pct: x.pct,
      geneScore: x.geneScore,
      alertScore,
      reason
    })
  }
  return {
    stageKey,
    universe: list.length,
    candidates: pool.length,
    eligible,
    board: boardCodes.size,
    threshold: ALERT_SCORE_THRESHOLD,
    minGene: ALERT_MIN_GENE,
    counts: Array.from(counts.entries())
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
      .slice(0, 6),
    nearMiss: near
      .filter((x) => !boardCodes.has(x.code))
      .sort((a, b) => b.alertScore - a.alertScore || b.geneScore - a.geneScore)
      .slice(0, 3)
  }
}

function auctionAlertWindow(stage) {
  const key = (stage && stage.key) || 'off'
  if (key === 'locked') {
    return {
      open: true,
      key,
      label: '9:20–9:25 不可撤单',
      short: '竞价锁定',
      note: '9:20 后不可撤单，竞价数据参考价值最高；只提醒未涨停的强势候选，可挂单，成交看 9:25 撮合。'
    }
  }
  if (key === 'final') {
    return {
      open: true,
      key,
      label: '9:25–9:30 竞价定稿',
      short: '竞价定稿',
      note: '竞价已定稿，开盘前最后窗口；只提醒未涨停候选，9:30 后还要看承接，不保证成交。'
    }
  }
  if (key === 'trial') {
    return {
      open: false,
      key,
      label: '9:15–9:20 试撮不提醒',
      short: '试撮',
      note: '9:15–9:20 允许撤单，价格和匹配量都可能变，不弹预警；9:20 后再按不可撤单数据判断。'
    }
  }
  if (key === 'intraday') {
    return {
      open: true,
      key,
      label: '盘中 9:30–15:00 实时推荐',
      short: '盘中',
      note: '盘中只提醒未封板、还能挂单的强势候选；已封板 / 距涨停不足 0.3 个点不提醒，避免“弹了也买不进”。'
    }
  }
  return {
    open: false,
    key,
    label: '当前不在预警窗口',
    short: '休市',
    note: '只在竞价 9:20–9:30 与盘中 9:30–15:00 检查；休市不扫描，也不做事后预警。'
  }
}

function buildAuctionAlerts(payload) {
  const p = payload || {}
  const active = !!p.active
  const stage = p.stage || { key: 'off', label: '非交易时段', active: false }
  const win = auctionAlertWindow(stage)
  const inStage = ALERT_STAGE_KEYS.includes(stage.key)
  const windowOpen = !!(active && inStage && win.open && !stage.frozen)
  const boardReady = windowOpen
  const normalBoard = active && inStage ? (p.alertBoard || []).filter((x) => x && x.code) : []
  const reversalBoard =
    active && !p.intraday && ['locked', 'final'].includes(stage.key)
      ? (p.reversalBoard || []).filter((x) => x && x.code)
      : []
  const spillBoard =
    active && stage.key === 'final'
      ? (p.spillBoard || []).filter((x) => x && x.code)
      : []
  const spillMeta = p.spillMeta || null
  /* 严格榜优先：反包 > 主预警 > 板块溢出观察。
   * 溢出只在前两者都没有时才弹，避免跟风票盖过三关推荐的注意力。 */
  const popupSource = windowOpen
    ? reversalBoard.length
      ? reversalBoard
      : normalBoard.length
        ? normalBoard
        : spillBoard
    : []
  const items = popupSource.slice(0, ALERT_MAX_ITEMS)
  const board = [...reversalBoard, ...normalBoard]

  const notes = [win.note]
  if (stage.frozen) {
    notes.push('午间冻结：沿用上午收盘快照，不新增弹窗；13:00 后重新判断。')
  }
  if (stage.key === 'intraday') {
    notes.push(
      `盘中推荐条件：未封板、距涨停 > ${ALERT_MIN_GAP} 个点、涨幅 +${ALERT_MIN_PCT}% ~ +${ALERT_MAX_PCT}%、基因 ≥${ALERT_MIN_GENE}、板块三关通过或板块今日涨停 ≥5 家、量比 ≥1.0（有数据时）、预警分 ≥${ALERT_SCORE_THRESHOLD}。`
    )
    notes.push(
      '盘中预警分 = 基因 45% + 近板强度 25% + 量比 15% + 板块 10% + 昨日涨停池 5%，与盘中实时分不是同一口径。'
    )
  } else if (inStage || stage.key === 'trial') {
    notes.push(
      `竞价预警条件：未涨停、涨幅 +${ALERT_MIN_PCT}% ~ +${ALERT_MAX_PCT}%、基因 ≥${ALERT_MIN_GENE}、板块三关通过或板块昨日涨停 ≥5 家、竞价预警分 ≥${ALERT_SCORE_THRESHOLD}；有成交额数据时还要求 ≥2000 万且 ≥昨日成交 2%。`
    )
    notes.push(
      '竞价预警分 = 基因 50% + 竞价强度 30% + 板块 12% + 昨日涨停池 8%，与竞价榜综合分不是同一口径。'
    )
  }
  if (['locked', 'final'].includes(stage.key)) {
    notes.push(
      `竞价反包只认：昨日跌 ≥5% 且前 10 日涨 ≥20% 或含涨停；9:15–9:25 路径最低 ≤-1% 后拉回 +${REVERSAL_MIN_PCT}%~+${REVERSAL_MAX_PCT}%、拉升 ≥3 点、竞价额 ≥2000 万且 ≥昨日成交 ${REVERSAL_MIN_AMOUNT_RATIO}%、板块至少 2 家涨停核心；预警分 ≥${REVERSAL_SCORE_THRESHOLD}，独立 ${REVERSAL_BOARD_SIZE} 个名额，不占主预警。`
    )
    notes.push(
      '反包路径由后端在 9:15–9:30 每 15 秒留痕：页面关着也有样本，但只有页面开着才会弹窗；后端 9:20 后才启动就只能看到后半段，样本不足不弹，不事后补算。'
    )
    notes.push(
      '反包票不在昨日涨停池，缺少封板质量，按观察 / 试错处理，不进隔夜三强，也不是买入指令。'
    )
  }
  if (stage.key === 'final') {
    notes.push(
      `板块溢出观察：同板块 ≥${SPILL_TRIGGER_CORES} 只核心封在涨停价（竞价额 ≥500 万）才触发；只找同板块未封、+${SPILL_MIN_PCT}%~+${SPILL_MAX_PCT}%、距涨停 ≥${SPILL_MIN_GAP} 点、竞价额 ≥800 万、溢出分 ≥${SPILL_SCORE_THRESHOLD} 的票，最多 ${SPILL_BOARD_SIZE} 只。`
    )
    notes.push(
      '溢出观察是“核心一字买不进，看资金会不会外溢”的独立观察层：不是三关推荐，不占严格榜名额，也不改变空仓结论；只有严格榜为空时才弹。'
    )
  }
  notes.push(
    `推荐榜最多 ${ALERT_BOARD_SIZE} 只，高置信优先，同层按预警分从强到弱；每轮最多弹 ${ALERT_MAX_ITEMS} 只，避免刷屏。`
  )
  notes.push(
    `盘前高置信只认：竞价确认、板块三关通过、基因 ≥${ALERT_HIGH_MIN_GENE}、涨幅 ≤${ALERT_HIGH_MAX_PCT}%、竞价额 ≥ 昨日成交 ${ALERT_HIGH_MIN_AMOUNT_RATIO}%、预警分 ≥${ALERT_HIGH_SCORE}，且没有防核按钮 / 核按钮风险；这是更严的规则层，不是历史准确率。`
  )
  notes.push('同一代码每天最多弹一次；推荐与预警时间保存在浏览器本地，刷新页面不会清空。')
  notes.push('剔除科创板 688/689、创业板 300/301 的 20cm 与北交所 4/8/92 的 30cm。')
  notes.push(
    '预警是条件触发，不是买入指令；封板后自动移出推荐榜，只能排队观察；催化未核验或板块三关未过只按观察展示。'
  )

  const result = {
    ok: true,
    generatedAt: p.generatedAt || new Date().toISOString(),
    quoteAt: p.quoteAt || null,
    active,
    intraday: !!p.intraday,
    stage,
    market: p.market || null,
    tradeDate: p.tradeDate || '',
    tradeDateLabel: p.tradeDateLabel || '',
    threshold: ALERT_SCORE_THRESHOLD,
    minGene: ALERT_MIN_GENE,
    scoreMode: stage.key === 'intraday' ? 'intraday' : 'auction',
    reversalThreshold: REVERSAL_SCORE_THRESHOLD,
    reversalCount: reversalBoard.length,
    spillThreshold: SPILL_SCORE_THRESHOLD,
    spillCount: spillBoard.length,
    spillBoard,
    spillMeta,
    window: { ...win, open: windowOpen },
    boardReady,
    count: items.length,
    boardCount: board.length,
    highConfidenceCount: normalBoard.filter((x) => x.confidence === 'high').length,
    items,
    board,
    reversalBoard,
    funnel: p.alertFunnel || null,
    tail: p.tail || null,
    notes
  }
  recordAlertPoll(p, result)
  return result
}

/* ------------------------------------------------------------------ *
 * 隔夜计划
 * ------------------------------------------------------------------ */

function amountText(v) {
  if (v == null || !Number.isFinite(v)) return '--'
  if (Math.abs(v) >= 1e8) return `${round(v / 1e8, 2)}亿`
  if (Math.abs(v) >= 1e4) return `${round(v / 1e4, 0)}万`
  return `${round(v, 0)}`
}

function overnightMode(market) {
  if (market.key === 'closed') {
    return { key: 'final', label: '盘后定稿', note: '收盘数据已定，按计划挂条件单；不追高、不满仓。' }
  }
  if (market.key === 'preopen' || market.key === 'auction' || market.key === 'waiting') {
    return { key: 'locked', label: '盘前不追加', note: '竞价已经开始，隔夜计划应在前一晚完成；现在只做验证，不临时加单。' }
  }
  return { key: 'preview', label: '盘中预演', note: '收盘前数据仍会变化，本页只作预演；15:00 后重新生成才可作为隔夜计划。' }
}

/* 隔夜首次入选时间：按 交易日 + 口径(preview/final) + 赛道 + 代码 落盘；
 * 刷新或重启不改写第一次出现的时间，只保留最近 3 个交易日 */
const OVERNIGHT_FIRST_SEEN_FILE = path.join(
  __dirname,
  '..',
  '.cache',
  'overnight-first-seen.json'
)
let overnightFirstSeenCache = null

function overnightFirstSeenStore() {
  if (overnightFirstSeenCache) return overnightFirstSeenCache
  try {
    const raw = JSON.parse(fs.readFileSync(OVERNIGHT_FIRST_SEEN_FILE, 'utf8'))
    overnightFirstSeenCache = raw && typeof raw === 'object' ? raw : {}
  } catch (err) {
    overnightFirstSeenCache = {}
  }
  return overnightFirstSeenCache
}

function overnightFirstSeenOf(tradeDate, lane, code, now) {
  const at = new Date().toISOString()
  if (!code) return { at, time: hhmm(now) }
  const store = overnightFirstSeenStore()
  const day = tradeDate || dateStamp(now)
  const key = `${day}:${lane}:${code}`
  let hit = store[key]
  if (!hit) {
    hit = { at, time: hhmm(now) }
    store[key] = hit
    const days = Array.from(new Set(Object.keys(store).map((k) => k.slice(0, 8)))).sort()
    while (days.length > 3) {
      const drop = days.shift()
      for (const k of Object.keys(store)) {
        if (k.startsWith(`${drop}:`)) delete store[k]
      }
    }
    try {
      fs.mkdirSync(path.dirname(OVERNIGHT_FIRST_SEEN_FILE), { recursive: true })
      fs.writeFileSync(OVERNIGHT_FIRST_SEEN_FILE, JSON.stringify(store), 'utf8')
    } catch (err) {
      /* 写盘失败不影响计划生成 */
    }
  }
  return hit
}

function buildOvernight({ dashboard, profile = null, now = beijingNow() }) {
  const OVERNIGHT_TOP_N = 3
  const cal = peekPromotionCalibration()
  const market = marketStatus(now)
  const mode = overnightMode(market)
  const phaseKey = dashboard.sentiment ? dashboard.sentiment.phaseKey : null
  const phase = dashboard.sentiment ? dashboard.sentiment.phase : null
  const dataReady = (dashboard.sectors && dashboard.sectors.counts && dashboard.sectors.counts.dataReady) || 0
  const sectors = (dashboard.sectors && dashboard.sectors.all) || []

  let status = 'empty'
  let statusLabel = '不挂隔夜单'
  let reason = ''
  if (!dataReady) {
    status = 'empty'
    statusLabel = '不挂隔夜单'
    reason = dashboard.gate && dashboard.gate.detail
      ? dashboard.gate.detail
      : '没有板块同时通过连续性、梯队与资金三关。'
  } else if (phaseKey === 'ice' || phaseKey === 'ebb') {
    status = 'defend'
    statusLabel = '降频观察'
    reason = `虽有 ${dataReady} 个板块数据达标，但情绪处于「${phase ? phase.label : '退潮'}」，隔夜风险偏高。`
  } else if (phaseKey !== 'repair' && phaseKey !== 'feast') {
    status = 'wait'
    statusLabel = '等情绪确认'
    reason = `已有 ${dataReady} 个板块数据达标，但情绪仍在混沌区，隔夜单只做观察。`
  } else if (mode.key === 'locked') {
    status = 'locked'
    statusLabel = '盘前不追加'
    reason = '竞价已经开始，隔夜计划应在前一晚完成；现在只验证，不临时加单。'
  } else if (mode.key === 'preview') {
    status = 'preview'
    statusLabel = '盘中预演'
    reason = `数据与情绪支持 ${dataReady} 个板块，但收盘前仍会变化；15:00 后重算才可作为计划。`
  } else {
    status = 'ready'
    statusLabel = '可制定隔夜计划'
    reason = `${dataReady} 个板块通过三关，情绪处于「${phase ? phase.label : '修复'}」。只做通过画像核验的核心，催化仍须你人工确认后才能挂条件单。`
  }

  const basePlan = {
    gapLow: 1,
    gapHigh: 4,
    cancelAbove: 6,
    abandonBelow: -2,
    trigger: [
      '竞价高开 1%–4%，且 9:20 后价格不回落',
      '同板块至少 1 只核心同步高开，不能孤军',
      '竞价额不低于今日成交额 3%，且不是一字无量',
      '催化已核验（政策 / 产业 / 事件），纯传闻直接放弃'
    ],
    invalid: [
      '低开超过 -2%，或高开后 9:25 前跌回平盘',
      '板块无共振、核心股竞价集体走弱',
      '开盘 10 分钟跌破分时均线且无承接',
      '触发高位爆量或炸板不回封'
    ],
    stop: '跌破昨收 -3% 或分时均线持续走弱，先退出再复盘。',
    position: '单票 ≤ 10%，隔夜总仓 ≤ 30%；没有催化核验则不下单。'
  }

  function toOvernightItem(stock, sector, geneIn = null, rankInfo = null) {
    const sectorObj = sector || null
    const gene =
      stock.gene ||
      geneIn ||
      geneScore({
        stock,
        sector: sectorObj,
        weak: stock.weak,
        sentiment: dashboard.sentiment,
        profile
      })
    const node =
      rankInfo && rankInfo.node
        ? rankInfo.node
        : nodeModelOf(
            { ...stock, weak: stock.weak || (gene && gene.weak) || null },
            sectorObj,
            dashboard.sentiment
          )
    const close = num(stock.price, null)
    if (close == null) return null
    const limitRatio = limitRatioFor(stock.code)
    const limitUp = round(close * (1 + limitRatio), 2)
    const baseScore = num(
      stock.baseScore != null ? stock.baseScore : stock.score,
      gene.fit && gene.fit.staticScore != null ? gene.fit.staticScore : 60
    )
    const heat = sectorObj && sectorObj.heat != null ? sectorObj.heat : 40
    const overnightScore = Math.round(
      clamp(0.5 * baseScore + 0.3 * gene.score + 0.2 * heat, 0, 99)
    )
    const sectorReady = !!(sectorObj && sectorObj.dataReady)
    /* 今日一字 / 秒板明天大概率高开，隔夜单很难按舒服区间成交；留作观察，不进三强 */
    const tradableBoard = isTradableBoard(stock)
    /* 触发带体检：按“板位 × 封板形态”查历史 1%–4% 高开后的开→收，负期望不进三强 / 准备池 */
    const triggerProfile = triggerProfileKeyOf(stock)
    const triggerStats = triggerCheckOf(cal, triggerProfile)
    const triggerVeto = !!(triggerStats && triggerStats.veto)
    const triggerLine = triggerStats
      ? `触发带体检 ${triggerProfile}：历史触发 ${triggerStats.triggers} 次，胜率 ${
          triggerStats.winRate == null ? '--' : triggerStats.winRate + '%'
        }、开→收 ${
          triggerStats.avgRet == null
            ? '--'
            : (triggerStats.avgRet > 0 ? '+' : '') + triggerStats.avgRet + '%'
        }（${triggerStats.verdictLabel}）`
      : ''
    const acceptable =
      sectorReady &&
      gene.fit.score >= 55 &&
      overnightScore >= 65 &&
      stock.lbc >= 2 &&
      stock.lbc <= 5 &&
      !(stock.blowCount > 0) &&
      node.score >= 50 &&
      node.tone !== 'risk'
    const core = coreAdjustOf(stock, sectorObj)

    const tags = []
    if (acceptable) tags.push('隔夜候选')
    if (gene.fit.score >= 70) tags.push('画像匹配')
    if (gene.weak && gene.weak.score >= 66) tags.push(gene.weak.label)
    if (heat >= 65) tags.push('主线热度')
    if (stock.lbc === 2) tags.push('二板确认')
    if (stock.lbc >= 4) tags.push('高位加速')
    if (stock.blowCount > 0) tags.push('炸板瑕疵')
    if (!tradableBoard) tags.push('今日一字 / 秒板')
    if (triggerVeto) tags.push('触发带负期望')
    tags.push(core.label)
    if (node.tone === 'risk') tags.push('节点风险')
    if (core.strongSeal) tags.push('强封核心')

    const basePrep =
      rankInfo && rankInfo.basePrep != null
        ? rankInfo.basePrep
        : prepBaseScore({
            gene: gene.score,
            base: baseScore,
            heat,
            weak: gene.weak && gene.weak.score != null ? gene.weak.score : 50,
            sentimentFit: node.sentimentFit,
            node: node.score,
            heightFit: node.heightFit,
            capFit: node.capFit
          })
    const prepScore =
      rankInfo && rankInfo.prepScore != null
        ? rankInfo.prepScore
        : Math.round(clamp(basePrep - core.total, 0, 99))
    const coreWhy =
      core.total > 0
        ? `核心修正 -${core.total}：${core.penalties.join(' · ')}`
        : `核心校验：无炸板/过热/薄封扣分，${core.label}`
    const nodeLine =
      `节点 ${node.label} ${node.score}：${node.why[0] || '节点中性'}` +
      ` · 情绪适配 ${node.sentimentFit} / 高度适配 ${node.heightFit} / 市值适配 ${node.capFit}`
    const why = Array.from(
      new Set([
        `准备池 ${prepScore} 分（修正前 ${basePrep}）：基因 ${gene.score} / 基础分 ${baseScore} / 板块热度 ${heat} / 弱转强 ${gene.weak ? gene.weak.label : '--'}`,
        nodeLine,
        coreWhy,
        ...(stock.fromSectorLeader
          ? [`${sectorObj ? sectorObj.name : stock.sector || '板块'} ${stock.lbc} 板龙头，被炸板 / 换手惩罚后仍纳入核验`]
          : []),
        ...(stock.fromCoreScan
          ? [`板块内${core.strongSeal ? '强封核心' : '连板补充'}（非最高板）：${stock.lbc} 板 · ${stock.blowCount === 0 ? '0 炸板' : `炸 ${stock.blowCount} 次`} · 换手 ${round(stock.turnover, 1)}%`]
          : []),
        ...(gene.why || []),
        `隔夜评分 ${overnightScore}：基础 ${baseScore} / 基因 ${gene.score} / 板块热度 ${heat}`,
        ...(triggerLine ? [triggerLine] : []),
        ...(acceptable ? ['三关 + 画像 + 情绪条件同时满足，进入严格候选'] : [])
      ])
    )
    const risks = Array.from(
      new Set([
        ...(gene.risks || []),
        ...(node.risks || []),
        ...(stock.blowCount > 0 ? [`昨日炸板 ${stock.blowCount} 次`] : []),
        ...(tradableBoard
          ? []
          : ['今日一字 / 秒板，次日只能等竞价换手；不给舒服区间就不进隔夜三强']),
        ...(triggerVeto ? [`触发带负期望，不进隔夜三强与准备池：${triggerLine}`] : []),
        ...(stock.lbc >= 5 ? ['高位连板，分歧波动放大'] : []),
        ...(core.mid ? ['容量中军，短线弹性弱于小盘核心'] : []),
        ...(core.label === '高位分歧' ? ['高位分歧，次日只观察不接力'] : []),
        ...(stock.fromCoreScan ? ['非板块最高板，需同板块龙头同步走强'] : []),
        ...(sectorReady ? [] : ['板块三关未过或缺失，只能观察']),
        '隔夜存在跳空风险，条件单不是保本工具'
      ])
    )

    return {
      code: stock.code,
      name: stock.name,
      sector: sectorObj ? sectorObj.name : stock.sector,
      sectorKey: stock.sectorKey,
      role: stock.role,
      roleLabel: stock.roleLabel,
      coreLabel: core.label,
      coreAdjust: core.total,
      corePenalties: core.penalties,
      coreWhy,
      strongSeal: !!core.strongSeal,
      fromCoreScan: !!stock.fromCoreScan,
      node,
      nodeScore: node.score,
      nodeLabel: node.label,
      nodeTone: node.tone,
      nodeWhy: node.why,
      nodeRisks: node.risks,
      nodeSummary: node.summary,
      sentimentFit: node.sentimentFit,
      capFit: node.capFit,
      heightFit: node.heightFit,
      marketMax: node.maxBoard,
      nodeGap: node.gap,
      lbc: stock.lbc,
      close,
      limitRatio,
      boardRule: boardRuleLabel(stock.code),
      limitUp,
      score: overnightScore,
      baseScore,
      basePrep,
      prepScore,
      geneScore: gene.score,
      fit: gene.fit,
      factors: gene.factors,
      sectorHeat: heat,
      dataReady: sectorReady,
      tradableBoard,
      triggerProfile,
      triggerCheck: triggerStats,
      triggerVeto,
      observation: !acceptable,
      acceptable,
      weak: stock.weak || gene.weak || null,
      weakLabel: gene.weakLabel,
      firstSealLabel: stock.firstSealLabel || '--:--',
      sealRatio: round(stock.sealRatio, 2),
      turnover: stock.turnover != null ? round(stock.turnover, 2) : null,
      floatCap: stock.floatCap == null ? null : stock.floatCap,
      tags: Array.from(new Set(tags)).slice(0, 6),
      why: why.slice(0, 7),
      reasons: why.slice(0, 7),
      risks: risks.slice(0, 5),
      plan: basePlan,
      requiresCatalyst: true
    }
  }

  const ranked = prepRank(candidateUniverse(dashboard).entries, dashboard.sentiment, profile)
  const allItems = ranked
    .map((e) => toOvernightItem(e.stock, e.sector, e.gene, e))
    .filter(Boolean)
    .sort(
      (a, b) =>
        b.prepScore - a.prepScore ||
        a.coreAdjust - b.coreAdjust ||
        b.nodeScore - a.nodeScore
    )

  /* 时间口径：盘前/盘后共用 final 首次入选时间；盘中预演单独记 preview */
  const firstSeenLane = mode.key === 'preview' ? 'preview' : 'final'
  const stamped = (lane) => (item) => {
    const seen = overnightFirstSeenOf(
      dashboard.tradeDate,
      `${firstSeenLane}:${lane}`,
      item.code,
      now
    )
    return { ...item, recommendAt: seen.at, recommendTime: seen.time }
  }

  /* 盘后复盘口径：只留硬条件通过、今日可成交且触发带不是负期望的最强 3 只，按隔夜分排序；
   * 今日一字 / 秒板不进三强，避免再出现“推了但买不到”；负期望画像不进三强与准备池。 */
  const recommendations = allItems
    .filter((x) => x.acceptable && x.tradableBoard && !x.triggerVeto)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.prepScore - a.prepScore ||
        b.nodeScore - a.nodeScore
    )
    .slice(0, OVERNIGHT_TOP_N)
    .map(stamped('rec'))
  const preparation = allItems
    .filter((x) => x.prepScore >= 40 && x.tradableBoard && !x.triggerVeto)
    .slice(0, 5)
    .map((x, i) => ({ ...x, rank: i + 1 }))
    .map(stamped('prep'))
  const watchlist = allItems
    .filter(
      (x) =>
        (!x.acceptable || !x.tradableBoard || x.triggerVeto) &&
        !preparation.some((p) => p.code === x.code)
    )
    .slice(0, 8)
    .map((x, i) => ({ ...x, rank: i + 1 }))
    .map(stamped('watch'))
  const triggerVetoed = allItems
    .filter((x) => x.triggerVeto)
    .sort((a, b) => b.prepScore - a.prepScore)
    .slice(0, 5)
    .map((x) => ({
      code: x.code,
      name: x.name,
      lbc: x.lbc,
      sector: x.sector,
      profile: x.triggerProfile,
      triggers: x.triggerCheck ? x.triggerCheck.triggers : null,
      winRate: x.triggerCheck ? x.triggerCheck.winRate : null,
      avgRet: x.triggerCheck ? x.triggerCheck.avgRet : null
    }))
  /* T+1 弱封转强 1–2 板：独立观察口径，不占严格三强名额；台账单独验证 */
  const t1Tomorrow =
    (dashboard.review &&
      dashboard.review.plan &&
      dashboard.review.plan.hotshot &&
      dashboard.review.plan.hotshot.tomorrow) ||
    null
  const t1Watch = (t1Tomorrow && t1Tomorrow.t1) || []
  const t1Candidates = t1Tomorrow ? num(t1Tomorrow.t1Candidates, t1Watch.length) : t1Watch.length
  let t1Note = (t1Tomorrow && t1Tomorrow.t1Note) || ''
  if (!t1Note) {
    t1Note =
      t1Watch.length === 0
        ? '今天没有同时满足「T+1 弱封转强 1–2 板」口径的票：1–2 板、今日可成交、0 炸板、午后封（首封晚于 11:30）或薄封（封单 <0.5%）；不降条件凑数。'
        : `T+1 弱封转强 1–2 板 ${t1Watch.length} 只（候选 ${t1Candidates} 只），按首封最晚→封单最薄取前 5；只观察，不占严格三关名额，不计推荐胜率。`
  }

  const watchSectors = sectors
    .filter((s) => !s.dataReady)
    .sort((a, b) => b.heat - a.heat)
    .slice(0, 4)
    .map((s) => ({
      name: s.name,
      heat: s.heat,
      missing: s.missing,
      todayCount: s.todayCount,
      prevCount: s.prevCount
    }))

  const overnightTrig = cal && cal.trigger && cal.trigger.sampleRows ? cal.trigger : null
  const oPct = (v) => (v == null ? '--' : `${v}%`)
  const oSgn = (v) => (v == null ? '--' : `${v > 0 ? '+' : ''}${v}%`)
  const laneRule = overnightTrig
    ? `历史触发带同口径 ${overnightTrig.rules.weakSealTop5.triggers} 次、胜率 ${oPct(
        overnightTrig.rules.weakSealTop5.winRate
      )}、开→收均值 ${oSgn(overnightTrig.rules.weakSealTop5.avgRet)}（剔除单日最集中 ${
        overnightTrig.rules.weakSealTop5.topDay || '--'
      } 后 ${overnightTrig.rules.weakSealTop5.exTriggers} 次 ${oPct(
        overnightTrig.rules.weakSealTop5.exWinRate
      )} / ${oSgn(overnightTrig.rules.weakSealTop5.exAvgRet)}）；`
    : ''
  const oldRule = overnightTrig
    ? `旧早封口径近似 ${overnightTrig.rules.earlySeal12.triggers} 次、胜率 ${oPct(
        overnightTrig.rules.earlySeal12.winRate
      )}、开→收均值 ${oSgn(overnightTrig.rules.earlySeal12.avgRet)}，已下线。`
    : '旧早封口径已下线。'
  const ovT = overnightTrig && overnightTrig.overheat ? overnightTrig.overheat.tradable : null
  const overheatRule =
    ovT && ovT.samples
      ? `高开过热 ≥7% 不追：可成交历史样本 ${ovT.samples} 次 / ${ovT.days} 日，开→收均值 ${oSgn(
          ovT.avgRet
        )}、胜率 ${oPct(ovT.winRate)}（剔除最大单日 ${ovT.exSamples} 次 ${oPct(ovT.exWinRate)} / ${oSgn(
          ovT.exAvgRet
        )}）；从昨日持有过来的在 ≥7% 兑现，不在竞价追。`
      : ''

  const rules = [
    '只在三关通过 + 情绪修复/主升时制定隔夜计划；冰点、退潮、混沌都不挂。',
    '资金承接按四项证据核对：主力两日净流入、量能、封单、溢价/晋级；不是只看一条资金线。',
    '节点优先：空间板 / 卡位 / 转势板 > 梯队跟随；但高位空间板炸板多、换手过热时只验证不接力。',
    '流通市值看 50–120 亿的短线弹性区；200 亿以上按中军处理，500 亿以上降权。',
    '弱转强优先：跌停反包 / 炸板回封 / 烂板转强 > 连板晋级 > 新晋首板。',
    '只做板块核心，不做杂毛补涨；没有催化核验的标的不进入计划。',
    '盘后只留最强 3 只，按隔夜分排序；严格候选不足 3 只就空着，不用弱票凑数。',
    '今日一字 / 秒板不进隔夜三强，也不进准备池：次日只能看竞价换手，不给舒服区间就不挂。',
    `触发带体检：隔夜画像（板位 × 封板形态）在次日高开 1%–4% 的触发带里若为负期望（触发 ≥8 次且开→收均值 ≤0 或胜率 <45%），不进三强与准备池，只留观察。${
      overnightTrig
        ? `当前样本 ${overnightTrig.sampleRows} 行 / ${overnightTrig.days} 日；负期望画像：${
            overnightTrig.profiles
              .filter((p) => p.veto)
              .map((p) => p.key)
              .join('、') || '无'
          }。`
        : ''
    }`,
    `T+1 弱封转强 1–2 板只做观察：1–2 板、今日可成交、0 炸板、午后封（首封晚于 11:30）或薄封（封单 <0.5%），每日按首封最晚→封单最薄取前 5；${laneRule}${oldRule}不占三强名额，不计推荐胜率。`,
    '剔除科创板 688/689、创业板 300/301 的 20cm 与北交所 4/8/92 的 30cm；它们不进入隔夜推荐与准备池，避免和 10cm 打板纪律混用。',
    '竞价高开 1%–4% 才执行；高开超过 6% 放弃，低开超过 -2% 放弃。',
    ...(overheatRule ? [overheatRule] : []),
    '单票 ≤ 10%，隔夜总仓 ≤ 30%；次日竞价不及预期先撤单，不摊低成本。',
    '所有价格都是条件区间，不是预测；跳空、滑点、停牌都可能让计划失效。'
  ]

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    market,
    mode,
    status,
    statusLabel,
    reason,
    gate: dashboard.gate,
    sentiment: {
      phaseKey,
      phase,
      score: dashboard.sentiment ? dashboard.sentiment.score : null
    },
    nodeBoard: buildNodeBoard(dashboard.sentiment),
    dataReady,
    topN: OVERNIGHT_TOP_N,
    plan: basePlan,
    recommendations,
    preparation,
    watchlist,
    triggerVetoed,
    t1Watch,
    t1Candidates,
    t1Note,
    watchSectors,
    rules,
    profile: profileSummary(profile),
    profilePending: !profile,
    notes: [
      mode.note,
      '“隔夜单”是高风险计划：本页只提供条件与纪律，不保证成交价，也不保证次日溢价。',
      '准备池按节点、情绪适配、连板高度、流通市值、弱转强、封板质量与历史画像综合排序，并剔除今日一字 / 秒板与触发带负期望画像；未满足三关 + 情绪 + 画像 + 节点的，只进观察池。',
      '20cm（科创板 688/689、创业板 300/301）与北交所 4/8/92 的 30cm 已从推荐、准备池与观察池剔除；涨停统计和复盘事实仍保留。',
      ...(overnightTrig
        ? [
            `触发带体检样本 ${overnightTrig.sampleRows} 行 / ${overnightTrig.days} 个交易日：按“板位 × 封板形态”统计次日高开 1%–4% 后的开盘→收盘；负期望画像（触发 ≥8 次且均值 ≤0 或胜率 <45%）不进隔夜三强与准备池。小样本 + 单日集中，不是胜率承诺。`
          ]
        : []),
      '节点票模型参考公开的情绪周期、空间板、弱转强、中小流通盘与连板晋级思路；没有可验证的高胜率开源短线项目，分数是过滤器不是胜率。',
      '历史画像来自样本统计，不是准确率；样本外失效、风格切换都可能导致亏损。'
    ],
    source: '东方财富涨停池 / 板块资金 + 腾讯行情 + 历史样本统计'
  }
}

module.exports = {
  limitRatioFor,
  boardRuleLabel,
  auctionStage,
  buildAuction,
  buildAuctionAlerts,
  buildAlertBoard,
  buildReversalBoard,
  buildSpillBoard,
  buildSectorStrong,
  buildAuctionAnalysis,
  buildAuctionBrief,
  auctionAnalysisIdle,
  replayAuctionAnalysis,
  buildTailBoard,
  tailBoardFromSnapshot,
  readTailSnapshot,
  buildOvernight,
  buildReviewPlan,
  getDragonProfile,
  warmDragonProfile,
  peekDragonProfile,
  profileSummary,
  fitDragonCandidate,
  amountText
}