'use strict'

/*
 * 主线种子雷达
 * - 东财行业是“行业”，主线往往是“链”：国产算力 / 机器人 / 汽车链 / 新能源 ...
 * - 把行业按链聚类，再看链级广度，避免 IT服务 13 家、软件 6 家分开后谁都不算主线
 * - 用近 20 个交易日涨停池做事件研究：
 *   · 新种子：前面冷、今天首次 ≥3 家
 *   · 主线回流：前面有过 ≥5 家高潮，洗盘到 ≤30%，今天重新 ≥3 家且较昨日 ≥1.8 倍
 *   · 主线主升：今天 ≥5 家、昨天 ≥3 家、高度 ≥3 板
 * - 只在今天有 ≥2 家涨停的链里选：可参与龙一、伴生、1 板补涨，以及只能看的高度 / 秒板
 * - 历史样本只描述次日广度是否维持，不承诺胜率；不改变严格三关结论
 */

const { clamp, round, num, is20cmCode, isBseCode } = require('./util')
const { sealTimeLabel, sealMinutesFromOpen } = require('./scoring')

const MAX_HISTORY_DAYS = 20
const TRAJECTORY_DAYS = 6
const MAX_CLUSTERS = 4
const EVENT_COOLDOWN = 2
const MIN_CLUSTER_TODAY = 2

const CLUSTERS = [
  {
    key: 'hw_compute',
    label: '国产算力 / 电子链',
    prefixes: [
      'IT服务',
      '软件开发',
      '计算机设',
      '通信设备',
      '通信服务',
      '半导体',
      '元件',
      '消费电子',
      '光学光电',
      '其他电子',
      '电子化学'
    ]
  },
  {
    key: 'robot',
    label: '高端制造 / 机器人',
    prefixes: [
      '通用设备',
      '专用设备',
      '自动化设',
      '工程机械',
      '轨交设备',
      '电机',
      '仪器仪表'
    ]
  },
  {
    key: 'auto',
    label: '汽车链',
    prefixes: ['汽车零部', '汽车服务', '汽车整车', '摩托车', '商用车']
  },
  {
    key: 'energy',
    label: '新能源',
    prefixes: ['电池', '光伏设备', '风电设备', '电网设备', '能源金属', '电源设备', '其他电源']
  },
  {
    key: 'consumer',
    label: '大消费',
    prefixes: [
      '一般零售',
      '饮料乳品',
      '休闲食品',
      '白酒',
      '食品加工',
      '调味发酵',
      '服装家纺',
      '纺织制造',
      '饰品',
      '化妆品',
      '旅游零售',
      '酒店餐饮',
      '家居用品',
      '小家电',
      '白色家电',
      '黑色家电',
      '厨卫电器',
      '家电零部',
      '其他家电',
      '文娱用品'
    ]
  },
  {
    key: 'pharma',
    label: '医药',
    prefixes: ['化学制药', '中药', '生物制品', '医疗器械', '医疗服务', '医药商业', '动物保健']
  },
  {
    key: 'chem',
    label: '化工 / 材料',
    prefixes: ['化学制品', '化学原料', '化学纤维', '塑料', '橡胶', '农化制品', '非金属材', '造纸']
  },
  {
    key: 'metal',
    label: '有色 / 钢铁',
    prefixes: ['贵金属', '小金属', '工业金属', '金属新材', '特钢', '普钢', '冶钢原料']
  },
  {
    key: 'power',
    label: '电力 / 公用',
    prefixes: ['电力', '燃气', '环境治理', '环保设备']
  },
  {
    key: 'infra',
    label: '基建地产',
    prefixes: [
      '房地产开',
      '房地产服',
      '专业工程',
      '基础建设',
      '房屋建设',
      '装修建材',
      '装修装饰',
      '水泥',
      '玻璃玻纤',
      '工程咨询'
    ]
  },
  {
    key: 'media',
    label: '传媒 / 游戏',
    prefixes: ['游戏', '广告营销', '出版', '影视院线', '数字媒体', '电视广播', '教育']
  },
  {
    key: 'agri',
    label: '农业',
    prefixes: ['养殖业', '种植业', '渔业', '饲料', '农产品加']
  },
  {
    key: 'military',
    label: '军工',
    prefixes: ['军工电子', '地面兵装', '航空装备', '航天航空', '船舶制造']
  },
  {
    key: 'transport',
    label: '交运',
    prefixes: ['物流', '铁路公路', '航运港口', '航空机场']
  },
  {
    key: 'coal',
    label: '煤炭',
    prefixes: ['煤炭开采', '焦炭']
  },
  {
    key: 'finance',
    label: '金融',
    prefixes: ['证券', '多元金融', '银行', '保险']
  }
]

const OTHER = { key: 'other', label: '其他行业', prefixes: [] }

const STAGE_META = {
  main: { label: '主线主升', tone: 'hot' },
  revival: { label: '主线回流 · 二波', tone: 'hot' },
  seed: { label: '新种子 · 首日', tone: 'gold' },
  ferment: { label: '发酵中', tone: 'gold' },
  rebound: { label: '高位反抽', tone: 'risk' },
  fade: { label: '退潮', tone: 'risk' },
  watch: { label: '观察', tone: 'dim' },
  quiet: { label: '冷清', tone: 'dim' }
}

function isMainBoard(code, name) {
  if (!/^\d{6}$/.test(String(code || ''))) return false
  if (is20cmCode(code) || isBseCode(code)) return false
  if (/ST|退/i.test(name || '')) return false
  return /^(00|60)/.test(code)
}

function clusterOf(name) {
  if (!name) return OTHER
  for (const cluster of CLUSTERS) {
    if (cluster.prefixes.some((p) => name.startsWith(p))) return cluster
  }
  return OTHER
}

function dateLabel(date) {
  if (!date || date.length !== 8) return ''
  return `${date.slice(4, 6)}-${date.slice(6, 8)}`
}

function isOneWord(stock) {
  return num(stock.blowCount, 0) === 0 && sealMinutesFromOpen(stock.firstSeal) <= 1
}

function sealRatioPct(stock) {
  const fund = num(stock.sealFund, 0)
  const cap = num(stock.floatCap, 0)
  if (!(fund > 0) || !(cap > 0)) return null
  return round((fund / cap) * 100, 2)
}

function emptyDay() {
  return { clusters: new Map(), sectors: new Map() }
}

/* 校准样本只有训练字段；当日真实涨停池的封单 / 首封 / 炸板更全，同代码时覆盖占位样本 */
function detailScore(stock) {
  let score = 0
  if (num(stock.sealFund, 0) > 0) score++
  if (num(stock.firstSeal, 0) > 0) score++
  if (num(stock.floatCap, 0) > 0) score++
  if (num(stock.turnover, 0) > 0) score++
  if (stock.blowCount != null) score++
  return score
}

function upsertStock(list, stock) {
  const idx = list.findIndex((x) => x.code === stock.code)
  if (idx < 0) {
    list.push(stock)
    return
  }
  if (detailScore(stock) > detailScore(list[idx])) list[idx] = stock
}

function addRow(day, sector, stock) {
  const code = String(stock.code || '')
  if (!code || !isMainBoard(code, stock.name)) return
  const lbc = Math.max(1, num(stock.lbc, 1))

  const sectorKey = sector || '未分类'
  if (!day.sectors.has(sectorKey)) {
    day.sectors.set(sectorKey, { codes: new Set(), maxBoard: 0, stocks: [] })
  }
  const sectorRow = day.sectors.get(sectorKey)
  sectorRow.codes.add(code)
  sectorRow.maxBoard = Math.max(sectorRow.maxBoard, lbc)
  if (stock.name) upsertStock(sectorRow.stocks, stock)

  const cluster = clusterOf(sectorKey)
  if (!day.clusters.has(cluster.key)) {
    day.clusters.set(cluster.key, {
      key: cluster.key,
      label: cluster.label,
      codes: new Set(),
      maxBoard: 0,
      stocks: [],
      sectors: new Map()
    })
  }
  const clusterRow = day.clusters.get(cluster.key)
  clusterRow.codes.add(code)
  clusterRow.maxBoard = Math.max(clusterRow.maxBoard, lbc)
  if (stock.name) upsertStock(clusterRow.stocks, stock)
  if (!clusterRow.sectors.has(sectorKey)) {
    clusterRow.sectors.set(sectorKey, { codes: new Set(), maxBoard: 0 })
  }
  const branch = clusterRow.sectors.get(sectorKey)
  branch.codes.add(code)
  branch.maxBoard = Math.max(branch.maxBoard, lbc)
}

function buildDays({ calibration, todayPool, prevPool, prevTradeDate, tradeDate }) {
  const days = new Map()
  const ensure = (date) => {
    if (!date) return null
    if (!days.has(date)) days.set(date, emptyDay())
    return days.get(date)
  }

  /* 校准样本是 20+ 个交易日的逐股涨停记录，正好用来做链级历史广度 */
  for (const r of (calibration && calibration.rawSamples) || []) {
    if (!r || !r.date || !r.code) continue
    const day = ensure(r.date)
    if (day) addRow(day, r.sector, r)
  }
  /* 校准还没生成时至少补上昨天，保证“种子 / 回流”不是只看一天 */
  if (prevPool && prevTradeDate) {
    const day = ensure(prevTradeDate)
    if (day) {
      for (const s of prevPool) addRow(day, s.sector, s)
    }
  }
  if (todayPool && tradeDate) {
    const day = ensure(tradeDate)
    if (day) {
      for (const s of todayPool) addRow(day, s.sector, s)
    }
  }
  return days
}

function seriesOf(days, dates, type, key) {
  return dates.map((date) => {
    const day = days.get(date)
    if (!day) return 0
    const row = type === 'cluster' ? day.clusters.get(key) : day.sectors.get(key)
    return row ? row.codes.size : 0
  })
}

function stageOf(series, maxBoard) {
  const n = series.length
  const today = series[n - 1] || 0
  const prev = series[n - 2] || 0
  const before = series.slice(Math.max(0, n - 5), n - 1)
  const peakBefore = before.length ? Math.max(...before) : 0
  const peakIdx = peakBefore > 0 ? before.lastIndexOf(peakBefore) : -1
  const afterPeak = peakIdx >= 0 ? before.slice(peakIdx + 1) : []
  const washoutMin = afterPeak.length ? Math.min(...afterPeak) : null
  const washout =
    washoutMin != null && washoutMin <= Math.max(1, peakBefore * 0.3)
  const peakAge = peakIdx >= 0 ? before.length - peakIdx : null

  /* 回流优先于退潮：高潮后洗盘、今天重新放量，即使仍只有峰值的两三成也是二波启动 */
  if (
    peakBefore >= 5 &&
    today >= 3 &&
    prev > 0 &&
    today >= prev * 1.8 &&
    today < peakBefore &&
    washout
  ) {
    return { key: 'revival', today, prev, peakBefore, washoutMin, peakAge }
  }
  if (
    peakBefore >= 5 &&
    today <= Math.max(1, peakBefore * 0.25) &&
    today <= prev
  ) {
    return { key: 'fade', today, prev, peakBefore, washoutMin, peakAge }
  }
  if (today >= 5 && prev >= 3 && today >= prev * 0.8 && maxBoard >= 3) {
    return { key: 'main', today, prev, peakBefore, washoutMin, peakAge }
  }
  if (peakBefore <= 2 && today >= 3) {
    return { key: 'seed', today, prev, peakBefore, washoutMin, peakAge }
  }
  if (today >= 3 && prev >= 2) {
    return { key: 'ferment', today, prev, peakBefore, washoutMin, peakAge }
  }
  if (peakBefore >= 5 && today >= 3 && today >= prev * 1.5) {
    return { key: 'rebound', today, prev, peakBefore, washoutMin, peakAge }
  }
  if (today >= 2) {
    return { key: 'watch', today, prev, peakBefore, washoutMin, peakAge }
  }
  return { key: 'quiet', today, prev, peakBefore, washoutMin, peakAge }
}

function ladderOf(stocks) {
  let high = 0
  let mid = 0
  let first = 0
  for (const s of stocks) {
    const lbc = num(s.lbc, 1)
    if (lbc >= 3) high++
    else if (lbc === 2) mid++
    else first++
  }
  return { high, mid, first, complete: high > 0 && mid > 0 && first > 0 }
}

function qualityOf(stocks) {
  if (!stocks.length) return 0
  let strong = 0
  let early = 0
  for (const s of stocks) {
    const ratio = sealRatioPct(s)
    if (num(s.blowCount, 0) === 0 && ratio != null && ratio >= 0.5) strong++
    if (num(s.firstSeal, 0) > 0 && sealMinutesFromOpen(s.firstSeal) <= 60) early++
  }
  return clamp((strong / stocks.length) * 0.7 + (early / stocks.length) * 0.3, 0, 1)
}

function scoreOf({ today, prev, maxBoard, ladder, quality, stageKey }) {
  const breadth = Math.min(30, today * 0.8)
  const impulse = Math.min(20, Math.max(0, today - prev) * 0.8)
  const height =
    maxBoard >= 6 ? 15 : maxBoard >= 5 ? 14 : maxBoard >= 4 ? 11 : maxBoard >= 3 ? 8 : maxBoard >= 2 ? 4 : 0
  const ladderScore = (ladder.high ? 5 : 0) + (ladder.mid ? 5 : 0) + (ladder.first ? 5 : 0)
  const qualityScore = Math.round(quality * 10)
  const stageScore =
    stageKey === 'revival' || stageKey === 'main'
      ? 10
      : stageKey === 'ferment'
        ? 6
        : stageKey === 'seed'
          ? 4
          : stageKey === 'rebound'
            ? 2
            : 0
  return Math.round(clamp(breadth + impulse + height + ladderScore + qualityScore + stageScore, 0, 100))
}

function sortByHeight(a, b) {
  return (
    num(b.lbc, 1) - num(a.lbc, 1) ||
    num(a.blowCount, 0) - num(b.blowCount, 0) ||
    num(a.firstSeal, 999999) - num(b.firstSeal, 999999) ||
    (sealRatioPct(b) || 0) - (sealRatioPct(a) || 0)
  )
}

function sortByQuality(a, b) {
  return (
    num(a.blowCount, 0) - num(b.blowCount, 0) ||
    (sealRatioPct(b) || 0) - (sealRatioPct(a) || 0) ||
    num(a.firstSeal, 999999) - num(b.firstSeal, 999999)
  )
}

function roleOf(stock, role) {
  if (!stock) return null
  const ratio = sealRatioPct(stock)
  const turnover = num(stock.turnover, 0)
  const blow = num(stock.blowCount, 0)
  const oneWord = isOneWord(stock)
  const parts = [
    `${num(stock.lbc, 1)} 板`,
    `${blow} 炸`,
    ratio != null ? `封比 ${ratio}%` : '封比 --',
    `${sealTimeLabel(stock.firstSeal)} 首封`
  ]
  if (turnover > 0) parts.push(`换手 ${round(turnover, 1)}%`)
  const risks = []
  if (oneWord) risks.push('一字 / 秒板，买不到，只能看竞价换手')
  if (blow >= 3) risks.push(`${blow} 次炸板，封板不干净`)
  if (ratio != null && ratio < 0.5) risks.push('封单 / 流通 <0.5%，封板偏薄')
  if (turnover >= 25) risks.push('换手偏高，分歧大')
  if (role === 'catchup') risks.push('首板补涨，需次日竞价与承接确认，不追高')
  return {
    role,
    code: stock.code,
    name: stock.name,
    sector: stock.sector || null,
    lbc: num(stock.lbc, 1),
    firstSeal: num(stock.firstSeal, 0),
    firstSealLabel: sealTimeLabel(stock.firstSeal),
    blowCount: blow,
    sealFund: num(stock.sealFund, 0),
    sealRatio: ratio,
    turnover: round(turnover, 2),
    amount: num(stock.amount, 0),
    floatCap: num(stock.floatCap, 0),
    oneWord,
    buyable: !oneWord,
    reason: parts.join(' · '),
    risks
  }
}

function pickRoles(stocks) {
  const list = stocks.filter((s) => s && isMainBoard(s.code, s.name))
  if (!list.length) return null
  const byHeight = list.slice().sort(sortByHeight)

  /* 高度参照：最高板优先，一字 / 炸板多也照实标出来，不混进“可参与龙一” */
  const space = byHeight.slice(0, 2).map((s) => roleOf(s, 'space'))

  const tradable = list.filter((s) => !isOneWord(s))
  const leaderPool = tradable.filter(
    (s) =>
      num(s.lbc, 1) >= 2 &&
      num(s.blowCount, 0) <= 1 &&
      (sealRatioPct(s) || 0) >= 0.3 &&
      num(s.turnover, 0) <= 35
  )
  const fallbackLeaders = tradable
    .filter((s) => num(s.lbc, 1) >= 2)
    .slice()
    .sort(sortByHeight)
  const leaderSource = (leaderPool.length ? leaderPool : fallbackLeaders).slice().sort(sortByHeight)
  const leader = leaderSource[0] || null

  let companion = null
  if (leader) {
    const comps = tradable
      .filter(
        (s) =>
          s.code !== leader.code &&
          num(s.lbc, 1) >= 2 &&
          num(s.blowCount, 0) <= 2
      )
      .slice()
      .sort((a, b) => {
        const aSame = a.sector === leader.sector ? 1 : 0
        const bSame = b.sector === leader.sector ? 1 : 0
        return aSame - bSame || sortByHeight(a, b)
      })
    companion = comps[0] || null
  }

  const used = new Set([leader && leader.code, companion && companion.code].filter(Boolean))
  const catchups = tradable
    .filter(
      (s) =>
        !used.has(s.code) &&
        num(s.lbc, 1) === 1 &&
        num(s.blowCount, 0) <= 1 &&
        (sealRatioPct(s) || 0) >= 0.5 &&
        num(s.turnover, 0) <= 15 &&
        sealMinutesFromOpen(s.firstSeal) <= 60
    )
    .slice()
    .sort(sortByQuality)
    .slice(0, 2)

  const spaceCodes = new Set(space.filter(Boolean).map((x) => x.code))
  const fastSeals = byHeight
    .filter((s) => isOneWord(s) && !spaceCodes.has(s.code) && !used.has(s.code))
    .slice(0, 3)

  return {
    leader: roleOf(leader, 'leader'),
    companion: roleOf(companion, 'companion'),
    catchup: catchups.map((s) => roleOf(s, 'catchup')),
    space: space.filter((x) => x && x.role === 'space'),
    fastSeals: fastSeals.map((s) => roleOf(s, 'fastSeal'))
  }
}

function branchList(clusterRow, sectorMap) {
  const list = []
  for (const [name, branch] of clusterRow.sectors) {
    const sector = sectorMap.get(name)
    const stocks = (sector && sector.stocks) || []
    const leader = stocks.slice().sort(sortByHeight)[0]
    list.push({
      name,
      count: branch.codes.size,
      maxBoard: branch.maxBoard,
      leaderName: leader ? leader.name : '',
      heat: sector ? sector.heat : null,
      gatesPassed: sector ? sector.gatesPassed : null,
      moneyPass: !!(sector && sector.money && sector.money.pass),
      boardPct: sector ? sector.boardPct : null
    })
  }
  return list.sort((a, b) => b.count - a.count || b.maxBoard - a.maxBoard)
}

function baseRatesOf(days, dates) {
  const events = { seed: [], revival: [], main: [] }
  for (const cluster of CLUSTERS) {
    const series = seriesOf(days, dates, 'cluster', cluster.key)
    let cooldown = -1
    for (let i = 2; i < series.length - 1; i++) {
      if (i <= cooldown) continue
      const today = series[i] || 0
      const prev = series[i - 1] || 0
      const before = series.slice(Math.max(0, i - 5), i)
      const peakBefore = before.length ? Math.max(...before) : 0
      const peakIdx = peakBefore > 0 ? before.lastIndexOf(peakBefore) : -1
      const afterPeak = peakIdx >= 0 ? before.slice(peakIdx + 1) : []
      const washoutMin = afterPeak.length ? Math.min(...afterPeak) : null
      const washout =
        washoutMin != null && washoutMin <= Math.max(1, peakBefore * 0.3)
      let type = null
      const day = days.get(dates[i])
      const row = day && day.clusters.get(cluster.key)
      const maxBoard = row ? row.maxBoard : 0
      if (
        peakBefore >= 5 &&
        today >= 3 &&
        prev > 0 &&
        today >= prev * 1.8 &&
        today < peakBefore &&
        washout
      ) {
        type = 'revival'
      } else if (today >= 5 && prev >= 3 && today >= prev * 0.8 && maxBoard >= 3) {
        type = 'main'
      } else if (peakBefore <= 2 && today >= 3) {
        type = 'seed'
      }
      if (!type) continue
      const next = series[i + 1] || 0
      events[type].push({
        key: cluster.key,
        date: dates[i],
        today,
        prev,
        next,
        kept: next >= Math.max(2, today * 0.6),
        grew: next > today
      })
      cooldown = i + EVENT_COOLDOWN
    }
  }

  const summarizeEvents = (list) => {
    const samples = list.length
    const kept = list.filter((x) => x.kept).length
    const grew = list.filter((x) => x.grew).length
    return {
      samples,
      kept,
      grew,
      keptRate: samples ? round((kept / samples) * 100, 1) : null,
      grewRate: samples ? round((grew / samples) * 100, 1) : null,
      avgNext: samples ? round(list.reduce((a, x) => a + x.next, 0) / samples, 1) : null
    }
  }

  return {
    window: dates.length,
    seed: summarizeEvents(events.seed),
    revival: summarizeEvents(events.revival),
    main: summarizeEvents(events.main)
  }
}

function previousMainlines(days, dates, tradeDate) {
  const list = []
  for (const cluster of CLUSTERS) {
    const series = seriesOf(days, dates, 'cluster', cluster.key)
    let peak = 0
    let peakIdx = -1
    let maxBoard = 0
    for (let i = 0; i < series.length; i++) {
      if (dates[i] === tradeDate) continue
      if (series[i] > peak) {
        peak = series[i]
        peakIdx = i
      }
    }
    if (!peak || peakIdx < 0) continue
    const day = days.get(dates[peakIdx])
    const row = day && day.clusters.get(cluster.key)
    if (row) maxBoard = row.maxBoard
    if (peak < 8) continue
    list.push({
      key: cluster.key,
      label: cluster.label,
      date: dates[peakIdx],
      dateLabel: dateLabel(dates[peakIdx]),
      peak,
      maxBoard
    })
  }
  return list.sort((a, b) => b.peak - a.peak).slice(0, 4)
}

function buildMainline({
  pool,
  prevPool,
  tradeDate,
  prevTradeDate,
  sectors,
  calibration
} = {}) {
  if (!tradeDate) return null
  const days = buildDays({ calibration, todayPool: pool, prevPool, prevTradeDate, tradeDate })
  const allDates = Array.from(days.keys()).sort()
  const dates = allDates.slice(-MAX_HISTORY_DAYS)
  if (!dates.length) return null

  const todayDay = days.get(tradeDate)
  if (!todayDay) return null
  const sectorMap = new Map((sectors || []).map((s) => [s.name, s]))
  const historyDates = dates.filter((d) => d !== tradeDate)
  const baseRates = baseRatesOf(days, dates)
  const prevMainlines = previousMainlines(days, dates, tradeDate)

  const clusters = []
  for (const cluster of CLUSTERS) {
    const todayRow = todayDay.clusters.get(cluster.key)
    if (!todayRow || todayRow.codes.size < MIN_CLUSTER_TODAY) continue
    const series = seriesOf(days, dates, 'cluster', cluster.key)
    const stage = stageOf(series, todayRow.maxBoard)
    const ladder = ladderOf(todayRow.stocks)
    const quality = qualityOf(todayRow.stocks)
    const roles = pickRoles(todayRow.stocks)
    const branches = branchList(todayRow, sectorMap)
    const moneyPassBranches = branches.filter((b) => b.moneyPass).map((b) => b.name)
    const stageMeta = STAGE_META[stage.key] || STAGE_META.watch
    const score = scoreOf({
      today: stage.today,
      prev: stage.prev,
      maxBoard: todayRow.maxBoard,
      ladder,
      quality,
      stageKey: stage.key
    })
    /* 盘前卡要展示“这条链昨天有哪些票”，不只给龙一 / 补涨；最多 12 只，按高度与封板质量排 */
    const members = todayRow.stocks
      .filter((s) => s && isMainBoard(s.code, s.name))
      .slice()
      .sort(sortByHeight)
      .slice(0, 12)
      .map((s) => roleOf(s, 'member'))
    const evidence = [
      `今日 ${stage.today} 家涨停，覆盖 ${branches.length} 个行业；最高 ${todayRow.maxBoard} 板`
    ]
    if (stage.key === 'revival' || stage.key === 'fade' || stage.key === 'rebound') {
      evidence.push(
        `近 5 日：高潮 ${stage.peakBefore} 家 → 洗盘最低 ${
          stage.washoutMin == null ? '--' : stage.washoutMin
        } 家 → 今日 ${stage.today} 家`
      )
    }
    evidence.push(
      moneyPassBranches.length
        ? `${moneyPassBranches.slice(0, 3).join('、')} 资金承接通过`
        : '成员行业资金承接均未通过，回流仍缺资金确认'
    )
    const risks = []
    if (stage.key === 'revival') {
      risks.push('二波第一天一致性强，次日高开过多容易被兑现；不是低吸位')
    }
    if (stage.key === 'seed') {
      risks.push('首日爆发没有历史筹码确认，第二天不延续就是一日游')
    }
    if (todayRow.maxBoard >= 6 && roles && roles.space[0] && roles.space[0].blowCount >= 3) {
      risks.push(`最高 ${todayRow.maxBoard} 板炸板多，空间高度不稳`)
    }
    if (roles && roles.space.some((x) => x.lbc === todayRow.maxBoard && x.oneWord)) {
      risks.push('空间板一字 / 秒板，实际买不到')
    }
    if (quality < 0.5) risks.push('今日封板质量一般，炸板 / 薄封偏多')
    const baseRate = baseRates[stage.key] || null
    if (baseRate && baseRate.samples < 10) {
      risks.push('历史同类样本少于 10 个，维持率只当方向')
    }
    clusters.push({
      key: cluster.key,
      label: cluster.label,
      stage: stage.key,
      stageLabel: stageMeta.label,
      stageTone: stageMeta.tone,
      score,
      todayCount: stage.today,
      prevCount: stage.prev,
      peakBefore: stage.peakBefore,
      maxBoard: todayRow.maxBoard,
      memberCount: todayRow.codes.size,
      members,
      ladder,
      quality: round(quality, 2),
      series: dates.map((date, i) => ({
        date,
        label: dateLabel(date),
        count: series[i]
      })),
      trajectory: dates.slice(-TRAJECTORY_DAYS).map((date, i) => ({
        date,
        label: dateLabel(date),
        count: series[dates.length - TRAJECTORY_DAYS + i]
      })),
      branches,
      roles,
      evidence,
      risks: risks.slice(0, 4),
      baseRate,
      baseRateLine: baseRate
        ? `近 ${baseRates.window} 日同类「${stageMeta.label}」样本 ${baseRate.samples} 个：次日广度维持 ${baseRate.kept} 个（${baseRate.keptRate}%），走强 ${baseRate.grew} 个（${baseRate.grewRate}%）。`
        : '历史同类样本不足，不给次日维持率。'
    })
  }

  clusters.sort(
    (a, b) =>
      b.score - a.score ||
      b.todayCount - a.todayCount ||
      b.maxBoard - a.maxBoard
  )

  const sectorSeeds = []
  for (const [name, row] of todayDay.sectors) {
    if (row.codes.size < MIN_CLUSTER_TODAY) continue
    const sector = sectorMap.get(name)
    const cluster = clusterOf(name)
    const series = seriesOf(days, dates, 'sector', name)
    const stage = stageOf(series, row.maxBoard)
    const ladder = ladderOf(row.stocks)
    const quality = qualityOf(row.stocks)
    const stageMeta = STAGE_META[stage.key] || STAGE_META.watch
    sectorSeeds.push({
      name,
      clusterKey: cluster.key,
      clusterLabel: cluster.label,
      stage: stage.key,
      stageLabel: stageMeta.label,
      stageTone: stageMeta.tone,
      todayCount: stage.today,
      prevCount: stage.prev,
      maxBoard: row.maxBoard,
      ladder,
      quality: round(quality, 2),
      heat: sector ? sector.heat : null,
      gatesPassed: sector ? sector.gatesPassed : null,
      moneyPass: !!(sector && sector.money && sector.money.pass),
      score: scoreOf({
        today: stage.today,
        prev: stage.prev,
        maxBoard: row.maxBoard,
        ladder,
        quality,
        stageKey: stage.key
      }),
      roles: pickRoles(row.stocks)
    })
  }
  sectorSeeds.sort((a, b) => b.score - a.score || b.todayCount - a.todayCount)

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    tradeDate,
    tradeDateLabel: dateLabel(tradeDate),
    history: {
      days: historyDates.length,
      from: historyDates[0] || null,
      fromLabel: dateLabel(historyDates[0]),
      to: historyDates[historyDates.length - 1] || null,
      toLabel: dateLabel(historyDates[historyDates.length - 1]),
      source: calibration && calibration.rawSamples ? '本地涨停池校准样本' : '仅昨日 + 今日涨停池'
    },
    clusters: clusters.slice(0, MAX_CLUSTERS),
    sectorSeeds: sectorSeeds.slice(0, 6),
    baseRates,
    previousMainlines: prevMainlines,
    notes: [
      '链是按东财行业聚类，不等于官方概念板块；例如“国产算力 / 电子链”覆盖 IT服务、软件、通信设备、计算机设备、半导体、元件、消费电子等。',
      '阶段只看涨停广度与高度：新种子（前面冷、今天首次 ≥3 家）、主线回流（高潮后洗盘再回升）、主线主升（连续 ≥3 家且高度 ≥3 板）、退潮（较高潮缩量到 ≤25%）。',
      '历史样本来自本地 20 日涨停池校准，统计的是“次日广度是否维持”，不是个股胜率，也不是“一定成为主线”的概率；样本少时只看方向。',
      '龙一只选可参与的换手核心：剔除一字 / 秒板、炸板 ≥2 次、封比 <0.3% 或换手 >35% 的票；空间高度与秒板单列，只作参照。',
      '补涨只收 1 板、10:30 前首封、0–1 次炸板、封比 ≥0.5%、换手 ≤15% 的主板票，次日仍需竞价确认；不追高、不假设买得到。',
      '这条雷达是观察层，不改变严格三关：三关未过时，推荐仍按空仓 / 观察处理。'
    ]
  }
}

module.exports = {
  buildMainline,
  CLUSTERS,
  clusterOf,
  stageOf
}
