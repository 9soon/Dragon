/* ------------------------------------------------------------------ *
 * 晋级概率历史校准
 *
 * 只做一件事：用最近可取的涨停池，构造“T 日收盘特征 -> T+1 是否晋级”
 * 的样本，做按日走样本外（walk-forward）检验，再决定是否给现有规则概率
 * 加一个保守的校准权重。没有历史优势就明确关闭，不拿“模型”当卖点。
 *
 * 借鉴：
 * - Qlib 的横截面标准化 / 走样本外验证 / IC 思路；
 * - Shadowell/Alpha 的 first_limit_alpha：Point-in-Time、缺失不填 0、
 *   可成交性过滤、按日 walk-forward；
 * - 公开涨停复盘常用的封成比、封流比、首封时间、连续板/断板重来拆分。
 *
 * 数据限制：东方财富涨停池只能回溯约 15 个交易日，首次样本很薄；
 * 本地按 date|code 累积，随每日复盘逐步变厚，不伪造历史。
 * ------------------------------------------------------------------ */

const fs = require('fs')
const path = require('path')
const { getPool, getLatestTradingPool, getPrevTradingPool, tencentKline } = require('./eastmoney')
const { clamp, round, num, dateStamp, is20cmCode, beijingNow, hhmm } = require('./util')

const CALIBRATION_FILE = path.join(__dirname, '..', '.cache', 'promotion-calibration.json')
const CALIBRATION_VERSION = 1
const CALIBRATION_TTL = 1000 * 60 * 60 * 6
const CALIBRATION_DAYS = 24
const CALIBRATION_MAX_DAYS = 120
const CALIBRATION_MAX_SAMPLES = 12000
const TRIGGER_KLINE_FILE = path.join(__dirname, '..', '.cache', 'trigger-kline.json')
const TRIGGER_KLINE_VERSION = 1
const TRIGGER_KLINE_LIMIT = 160
const TRIGGER_FETCH_CONCURRENCY = 8

const FEATURE_DEFS = [
  { key: 'isFirst', label: '首板', note: '首板与连板分开，首板→二板单独定价' },
  { key: 'boardNorm', label: '板位', note: '连板越高，晋级难度通常越大' },
  { key: 'earlySealNorm', label: '首封时间', note: '越早封板，主动性越强；尾盘板折价' },
  { key: 'sealRatioNorm', label: '封单/流通', note: '封流比，封单相对流通盘越厚越强' },
  { key: 'sealAmountNorm', label: '封成比', note: '封单/成交额，衡量板上买盘相对当日换手' },
  { key: 'blowNorm', label: '炸板次数', note: '开板越多，封板稳定性越差' },
  { key: 'floatCapNorm', label: '流通盘', note: '小盘易被控盘，大盘需要更多资金' },
  { key: 'sectorCountNorm', label: '板块涨停家数', note: '同板块涨停越多，越有梯队效应' },
  { key: 'sectorLeader', label: '板块龙一', note: '同板块最高板 / 最早封板的龙一溢价' },
  { key: 'marketPromoRate', label: '市场晋级率', note: '昨日涨停今日晋级比例，代表接力环境' }
]

let calibrationMemory = null
let calibrationDiskLoaded = false
let calibrationBuilding = null
let calibrationLastAttempt = 0

function sealMinutesFromOpen(v) {
  if (!v) return 240
  const s = String(v).padStart(6, '0')
  const h = Number(s.slice(0, 2))
  const m = Number(s.slice(2, 4))
  let mins = h * 60 + m - (9 * 60 + 30)
  if (mins < 0) mins = 0
  if (h >= 13) mins = Math.max(0, mins - 90)
  return clamp(mins, 0, 330)
}

function isMainboard(code) {
  return /^(00|60)/.test(String(code || '')) && !is20cmCode(code)
}

function isTradableBoard(stock) {
  const minutes = sealMinutesFromOpen(stock.firstSeal)
  const blow = num(stock.blowCount, 0)
  /* 9:25 / 9:30 一字或秒板，普通资金基本买不到；不把它们算进“可成交”指标 */
  return !(minutes <= 1 && blow === 0)
}

function mean(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0
}

function median(arr) {
  if (!arr.length) return null
  const sorted = arr.slice().sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function sigmoid(z) {
  if (z >= 35) return 1
  if (z <= -35) return 0
  return 1 / (1 + Math.exp(-z))
}

function aucOf(pairs) {
  const pos = pairs.filter((x) => x.y === 1)
  const neg = pairs.filter((x) => x.y === 0)
  if (!pos.length || !neg.length) return null
  let wins = 0
  let ties = 0
  for (const p of pos) {
    for (const n of neg) {
      if (p.p > n.p) wins++
      else if (p.p === n.p) ties++
    }
  }
  return (wins + ties * 0.5) / (pos.length * neg.length)
}

function brierOf(pairs) {
  if (!pairs.length) return null
  return mean(pairs.map((x) => (x.p - x.y) ** 2))
}

/* 分层 bootstrap：小样本 AUC 的点估计不够，必须把不确定性也亮出来 */
function bootstrapAucCI(pairs, reps = 300) {
  if (!pairs || pairs.length < 30) return null
  const pos = pairs.filter((x) => x.y === 1)
  const neg = pairs.filter((x) => x.y === 0)
  if (pos.length < 5 || neg.length < 5) return null
  const out = []
  for (let r = 0; r < reps; r++) {
    const sample = []
    for (let i = 0; i < pos.length; i++) {
      sample.push(pos[Math.floor(Math.random() * pos.length)])
    }
    for (let i = 0; i < neg.length; i++) {
      sample.push(neg[Math.floor(Math.random() * neg.length)])
    }
    const auc = aucOf(sample)
    if (auc != null) out.push(auc)
  }
  if (out.length < 50) return null
  out.sort((a, b) => a - b)
  return {
    low: round(out[Math.floor(out.length * 0.05)], 3),
    high: round(out[Math.floor(out.length * 0.95)], 3),
    reps: out.length
  }
}

function topShareOf(pairs, share = 0.1) {
  if (!pairs.length) return null
  const sorted = pairs.slice().sort((a, b) => b.p - a.p)
  const k = Math.max(1, Math.round(sorted.length * share))
  const top = sorted.slice(0, k)
  return {
    n: top.length,
    rate: round((top.filter((x) => x.y === 1).length / top.length) * 100, 1),
    avgP: round(mean(top.map((x) => x.p)) * 100, 1)
  }
}

function calibrationCurve(pairs, bins = 5) {
  if (!pairs.length) return []
  const sorted = pairs.slice().sort((a, b) => a.p - b.p)
  const out = []
  for (let i = 0; i < bins; i++) {
    const start = Math.floor((i * sorted.length) / bins)
    const end = Math.floor(((i + 1) * sorted.length) / bins)
    const part = sorted.slice(start, end)
    if (!part.length) continue
    out.push({
      bucket: `${i + 1}/${bins}`,
      n: part.length,
      predicted: round(mean(part.map((x) => x.p)) * 100, 1),
      actual: round((part.filter((x) => x.y === 1).length / part.length) * 100, 1)
    })
  }
  return out
}

function contextOf(pool) {
  const sameHeight = new Map()
  const sectorGroups = new Map()
  for (const s of pool.items || []) {
    const h = Math.max(1, num(s.lbc, 1))
    sameHeight.set(h, (sameHeight.get(h) || 0) + 1)
    const key = s.sector || '未分类'
    if (!sectorGroups.has(key)) sectorGroups.set(key, [])
    sectorGroups.get(key).push(s)
  }
  const leaders = new Set()
  const sectorCounts = new Map()
  for (const [key, list] of sectorGroups) {
    sectorCounts.set(key, list.length)
    const sorted = list
      .slice()
      .sort(
        (a, b) =>
          num(b.lbc, 0) - num(a.lbc, 0) ||
          (num(a.firstSeal, 999999) || 999999) - (num(b.firstSeal, 999999) || 999999) ||
          num(b.sealFund, 0) - num(a.sealFund, 0)
      )
    if (sorted[0] && num(sorted[0].lbc, 0) >= 2) leaders.add(sorted[0].code)
  }
  return { sameHeight, sectorCounts, leaders }
}

function promotionRateBetween(dayPool, nextPool) {
  if (!dayPool || !nextPool) return null
  const nextMap = new Map((nextPool.items || []).map((s) => [s.code, s]))
  let total = 0
  let promoted = 0
  for (const s of dayPool.items || []) {
    if (!isMainboard(s.code) || /ST|退/i.test(s.name || '')) continue
    total++
    const n = nextMap.get(s.code)
    if (n && num(n.lbc, 0) > num(s.lbc, 0)) promoted++
  }
  return total ? (promoted / total) * 100 : null
}

function featuresOf(stock, ctx, market) {
  const lbc = Math.max(1, num(stock.lbc, 1))
  const minutes = sealMinutesFromOpen(stock.firstSeal)
  const floatCap = num(stock.floatCap, 0)
  const amount = num(stock.amount, 0)
  const sealFund = num(stock.sealFund, 0)
  const sealRatio = floatCap > 0 ? (sealFund / floatCap) * 100 : 0
  const sealAmount = amount > 0 ? sealFund / amount : 0
  const capYi = floatCap / 1e8
  const sectorCount = ctx.sectorCounts.get(stock.sector || '未分类') || 1
  const sameHeight = ctx.sameHeight.get(lbc) || 1
  return {
    isFirst: lbc <= 1 ? 1 : 0,
    boardNorm: clamp((lbc - 1) / 4, 0, 1),
    earlySealNorm: clamp(1 - minutes / 240, 0, 1),
    sealRatioNorm: clamp(sealRatio / 5, 0, 1),
    sealAmountNorm: clamp(sealAmount / 5, 0, 1),
    blowNorm: clamp(num(stock.blowCount, 0) / 5, 0, 1),
    floatCapNorm: clamp((Math.log10(Math.max(capYi, 1)) - 0.7) / 2, 0, 1),
    sectorCountNorm: clamp((sectorCount - 1) / 6, 0, 1),
    sectorLeader: lbc >= 2 && ctx.leaders.has(stock.code) ? 1 : 0,
    marketPromoRate: clamp(num(market.promoRate, 25) / 100, 0, 1),
    sameHeightNorm: clamp((sameHeight - 1) / 10, 0, 1),
    ztDensityNorm: clamp(
      (num(stock.ztDays, 0) > 0 ? num(stock.ztCount, 0) / num(stock.ztDays, 0) : 0.3) - 0.2,
      0,
      1
    )
  }
}

function rowsOf(pools, blowPools) {
  const rows = []
  for (let i = 0; i < pools.length - 1; i++) {
    const day = pools[i]
    const next = pools[i + 1]
    const ctx = contextOf(day)
    const nextMap = new Map((next.items || []).map((s) => [s.code, s]))
    const promoRate = i > 0 ? promotionRateBetween(pools[i - 1], day) : null
    const zb = blowPools[i] || { items: [] }
    const ztCount = (day.items || []).length
    const zbCount = (zb.items || []).length
    const marketBlowRate = ztCount + zbCount > 0 ? (zbCount / (ztCount + zbCount)) * 100 : null
    const maxBoard = Math.max(1, ...(day.items || []).map((s) => num(s.lbc, 0)))
    const market = {
      promoRate,
      blowRate: marketBlowRate,
      maxBoard
    }
    for (const stock of day.items || []) {
      if (!isMainboard(stock.code)) continue
      if (/ST|退/i.test(stock.name || '')) continue
      const n = nextMap.get(stock.code)
      const promoted = !!(n && num(n.lbc, 0) > num(stock.lbc, 0))
      const features = featuresOf(stock, ctx, market)
      rows.push({
        date: day.date,
        code: stock.code,
        name: stock.name,
        sector: stock.sector || '',
        lbc: Math.max(1, num(stock.lbc, 1)),
        promoted,
        tradable: isTradableBoard(stock),
        oneWord: sealMinutesFromOpen(stock.firstSeal) <= 1 && num(stock.blowCount, 0) === 0,
        marketPromoRate: promoRate,
        marketBlowRate,
        maxBoard,
        features
      })
    }
  }
  return rows
}

function fitLogistic(rows, { l2 = 0.12, lr = 0.2, epochs = 900 } = {}) {
  const keys = FEATURE_DEFS.map((f) => f.key)
  if (!rows.length) return null
  const means = keys.map((k) => mean(rows.map((r) => num(r.features[k], 0))))
  const stds = keys.map((k, j) => {
    const m = means[j]
    const v = mean(rows.map((r) => (num(r.features[k], 0) - m) ** 2))
    return Math.sqrt(v) || 1
  })
  const X = rows.map((r) =>
    keys.map((k, j) => (num(r.features[k], 0) - means[j]) / (stds[j] || 1))
  )
  const y = rows.map((r) => (r.promoted ? 1 : 0))
  const pos = y.filter((v) => v === 1).length
  const neg = y.length - pos
  let bias = Math.log((pos + 1) / (neg + 1))
  const weights = new Array(keys.length).fill(0)
  const n = rows.length
  for (let epoch = 0; epoch < epochs; epoch++) {
    const grad = new Array(keys.length).fill(0)
    let gb = 0
    for (let i = 0; i < n; i++) {
      let z = bias
      for (let j = 0; j < keys.length; j++) z += weights[j] * X[i][j]
      const err = sigmoid(z) - y[i]
      for (let j = 0; j < keys.length; j++) grad[j] += err * X[i][j]
      gb += err
    }
    for (let j = 0; j < keys.length; j++) {
      weights[j] -= lr * (grad[j] / n + l2 * weights[j])
    }
    bias -= lr * (gb / n)
  }
  return { keys, weights, bias, means, stds }
}

function predictOne(model, features) {
  if (!model) return null
  let z = model.bias
  for (let j = 0; j < model.keys.length; j++) {
    const k = model.keys[j]
    const x = (num(features[k], 0) - model.means[j]) / (model.stds[j] || 1)
    z += model.weights[j] * x
  }
  return sigmoid(z) * 100
}

function publicModel(model) {
  if (!model) return null
  return {
    keys: model.keys.slice(),
    weights: model.weights.map((w) => round(w, 4)),
    bias: round(model.bias, 4),
    means: model.means.map((v) => round(v, 4)),
    stds: model.stds.map((v) => round(v, 4))
  }
}

/* 同型样本口径：板位 × 封板强度 × 板块梯队，三条都能被普通打板客复核 */
function bucketKeyOf(stock, features) {
  const lbc = Math.max(1, num(stock && stock.lbc, 1))
  const boardGroup = lbc >= 4 ? '4板+' : lbc === 3 ? '3板' : lbc === 2 ? '2板' : '首板'
  const sealStrong =
    num(features && features.earlySealNorm, 0) >= 0.875 &&
    num(features && features.sealRatioNorm, 0) >= 0.2
  const sectorStrong =
    num(features && features.sectorCountNorm, 0) >= 0.333 ||
    num(features && features.sectorLeader, 0) === 1
  return `${boardGroup}|${sealStrong ? '强封' : '弱封'}|${sectorStrong ? '有梯队' : '孤立'}`
}

function bucketTable(rows) {
  const globalRate = rows.length ? (rows.filter((r) => r.promoted).length / rows.length) * 100 : 0
  const map = new Map()
  for (const r of rows) {
    const key = bucketKeyOf(r, r.features)
    if (!map.has(key)) map.set(key, { key, n: 0, promoted: 0 })
    const b = map.get(key)
    b.n++
    if (r.promoted) b.promoted++
  }
  return Array.from(map.values())
    .map((b) => {
      const raw = b.n ? (b.promoted / b.n) * 100 : 0
      /* Beta 平滑：小样本向全局基准收缩，避免 1/1=100% 的假精确 */
      const k = 8
      const smoothed = ((b.promoted + (globalRate / 100) * k) / (b.n + k)) * 100
      return {
        key: b.key,
        n: b.n,
        promoted: b.promoted,
        rawRate: round(raw, 1),
        rate: round(smoothed, 1)
      }
    })
    .sort((a, b) => b.n - a.n)
}

function walkForward(rows) {
  const days = Array.from(new Set(rows.map((r) => r.date))).sort()
  const minTrain = 5
  const test = []
  const byDay = []
  for (let t = minTrain; t < days.length; t++) {
    const train = rows.filter((r) => r.date < days[t])
    const part = rows.filter((r) => r.date === days[t])
    if (!train.length || !part.length) continue
    const model = fitLogistic(train)
    const dayBase = train.filter((r) => r.promoted).length / train.length
    const dayRows = part.map((r) => {
      const p = predictOne(model, r.features) / 100
      return { p, y: r.promoted ? 1 : 0, base: dayBase, tradable: r.tradable, lbc: r.lbc }
    })
    test.push(...dayRows)
    byDay.push({
      date: days[t],
      n: dayRows.length,
      actual: round((dayRows.filter((x) => x.y === 1).length / dayRows.length) * 100, 1),
      modelTop: topShareOf(dayRows, 0.2),
      base: round(dayBase * 100, 1)
    })
  }
  const basePairs = test.map((x) => ({ p: x.base, y: x.y }))
  const modelPairs = test.map((x) => ({ p: x.p, y: x.y }))
  const tradablePairs = test.filter((x) => x.tradable)
  const contPairs = test.filter((x) => x.lbc >= 2)
  const metrics = {
    testDays: byDay.length,
    testSamples: test.length,
    baseRate: round(mean(test.map((x) => x.y)) * 100, 1),
    baselineBrier: round(brierOf(basePairs), 4),
    modelBrier: round(brierOf(modelPairs), 4),
    brierImprovement: round(
      ((brierOf(basePairs) - brierOf(modelPairs)) / (brierOf(basePairs) || 1)) * 100,
      1
    ),
    auc: round(aucOf(modelPairs), 3),
    aucCI: bootstrapAucCI(modelPairs),
    modelTopDecile: topShareOf(modelPairs, 0.1),
    baselineTopDecile: topShareOf(basePairs, 0.1),
    calibration: calibrationCurve(modelPairs, 5),
    tradable: {
      samples: tradablePairs.length,
      baseRate: tradablePairs.length
        ? round(mean(tradablePairs.map((x) => x.y)) * 100, 1)
        : null,
      modelBrier: round(brierOf(tradablePairs), 4),
      auc: round(aucOf(tradablePairs), 3),
      aucCI: bootstrapAucCI(tradablePairs),
      modelTopDecile: topShareOf(tradablePairs, 0.1)
    },
    /* 复盘晋级榜只排 2 板+，单独看这一子集，避免用首板样本把指标冲好看 */
    continuation: {
      samples: contPairs.length,
      baseRate: contPairs.length
        ? round(mean(contPairs.map((x) => x.y)) * 100, 1)
        : null,
      baselineBrier: round(
        brierOf(contPairs.map((x) => ({ p: x.base, y: x.y }))),
        4
      ),
      modelBrier: round(brierOf(contPairs), 4),
      auc: round(aucOf(contPairs), 3),
      aucCI: bootstrapAucCI(contPairs),
      modelTopDecile: topShareOf(contPairs, 0.2)
    },
    byDay
  }
  return metrics
}

/* 2 板+ 专属模型：只用 2 板+ 样本训练，再看它在 2 板+ 样本上的走样本外表现。
 * 主模型混入大量首板样本，对可成交 2 板+ 的区分度不够；单独训练后 AUC 与可成交子样本都更好。 */
function walkForwardContinuation(rows) {
  const contRows = rows.filter((r) => r.lbc >= 2)
  const days = Array.from(new Set(contRows.map((r) => r.date))).sort()
  const minTrain = 5
  const test = []
  const byDay = []
  for (let t = minTrain; t < days.length; t++) {
    const train = contRows.filter((r) => r.date < days[t])
    const part = contRows.filter((r) => r.date === days[t])
    if (train.length < 20 || !part.length) continue
    const model = fitLogistic(train)
    const dayBase = train.filter((r) => r.promoted).length / train.length
    const dayRows = part.map((r) => {
      const p = predictOne(model, r.features) / 100
      return { p, y: r.promoted ? 1 : 0, base: dayBase, tradable: r.tradable, lbc: r.lbc }
    })
    test.push(...dayRows)
    byDay.push({
      date: days[t],
      n: dayRows.length,
      actual: round((dayRows.filter((x) => x.y === 1).length / dayRows.length) * 100, 1),
      modelTop: topShareOf(dayRows, 0.2),
      base: round(dayBase * 100, 1)
    })
  }
  if (!test.length) return null
  const pairs = test.map((x) => ({ p: x.p, y: x.y }))
  const basePairs = test.map((x) => ({ p: x.base, y: x.y }))
  const tradablePairs = test.filter((x) => x.tradable)
  return {
    testDays: byDay.length,
    samples: test.length,
    baseRate: round(mean(test.map((x) => x.y)) * 100, 1),
    baselineBrier: round(brierOf(basePairs), 4),
    modelBrier: round(brierOf(pairs), 4),
    brierImprovement: round(
      ((brierOf(basePairs) - brierOf(pairs)) / (brierOf(basePairs) || 1)) * 100,
      1
    ),
    auc: round(aucOf(pairs), 3),
    aucCI: bootstrapAucCI(pairs),
    topQuintile: topShareOf(pairs, 0.2),
    topDecile: topShareOf(pairs, 0.1),
    tradable: {
      samples: tradablePairs.length,
      baseRate: tradablePairs.length
        ? round(mean(tradablePairs.map((x) => x.y)) * 100, 1)
        : null,
      baselineBrier: round(
        brierOf(tradablePairs.map((x) => ({ p: x.base, y: x.y }))),
        4
      ),
      modelBrier: round(brierOf(tradablePairs), 4),
      auc: round(aucOf(tradablePairs), 3),
      aucCI: bootstrapAucCI(tradablePairs),
      topQuintile: topShareOf(tradablePairs, 0.2),
      topDecile: topShareOf(tradablePairs, 0.1)
    },
    byDay
  }
}

function decideContinuationBlend(metrics) {
  if (!metrics) return 0
  if (metrics.testDays < 5 || metrics.samples < 200) return 0
  if (metrics.auc == null || metrics.auc < 0.55) return 0
  if (metrics.modelBrier >= metrics.baselineBrier) return 0
  const trad = metrics.tradable || {}
  if (num(trad.samples, 0) >= 50 && (trad.auc == null || trad.auc < 0.55)) return 0
  const lift =
    metrics.topQuintile && metrics.baseRate != null
      ? metrics.topQuintile.rate - metrics.baseRate
      : 0
  let weight = 0
  if (metrics.brierImprovement >= 3 && lift >= 8) weight = 0.45
  else if (metrics.brierImprovement >= 1 && lift >= 4) weight = 0.3
  if (!weight) return 0
  const tradCI = trad.aucCI
  if (num(trad.samples, 0) >= 50 && tradCI && num(tradCI.low, 1) < 0.5 && weight > 0.3) {
    return 0.3
  }
  return weight
}

function decideBlend(metrics, sampleCount) {
  if (!metrics || !sampleCount) return 0
  if (metrics.testDays < 5 || metrics.testSamples < 200) return 0
  if (metrics.auc == null || metrics.auc < 0.55) return 0
  if (metrics.modelBrier >= metrics.baselineBrier) return 0
  /* 晋级榜只排 2 板+；若模型只对首板有效，就不能拿来给连板加权重 */
  const cont = metrics.continuation || {}
  if (num(cont.samples, 0) >= 50 && (cont.auc == null || cont.auc < 0.55)) return 0
  const lift =
    metrics.modelTopDecile && metrics.baseRate != null
      ? metrics.modelTopDecile.rate - metrics.baseRate
      : 0
  let weight = 0
  if (metrics.brierImprovement >= 3 && lift >= 8) weight = 0.45
  else if (metrics.brierImprovement >= 1 && lift >= 4) weight = 0.3
  if (!weight) return 0
  /* 连板子样本的 AUC 置信区间若跨过 0.5，说明增量可能只是噪声：把权重压到 30% */
  const contCI = cont.aucCI
  if (num(cont.samples, 0) >= 50 && contCI && num(contCI.low, 1) < 0.5 && weight > 0.3) {
    return 0.3
  }
  return weight
}

async function fetchPools(days) {
  let cursor = await getLatestTradingPool(dateStamp(new Date()))
  const pools = []
  for (let i = 0; i < days && cursor; i++) {
    pools.unshift({ date: cursor.date, items: cursor.items })
    cursor = await getPrevTradingPool(cursor.date)
  }
  return pools
}

/* ------------------------------------------------------------------ *
 * 触发带体检：复盘 / 隔夜推出来的票，只有次日竞价高开 1%–4% 才触发
 * - 数据：rawSamples（价量特征）+ 腾讯日线（今收 / 次日开收），本地缓存增量更新
 * - 口径：gap=(次日开盘−今收)/今收；收益用次日开盘→收盘，不假设能卖在最高
 * - 画像：板位（首板 / 2板 / 3板+）× 封板形态（一字秒板 / 午后封 / 薄封 / 早封强封 / 其他）
 * - 负期望画像（触发 ≥8 次且开→收均值 ≤0 或胜率 <45%）只用于降权 / 移出隔夜三强与准备池
 * - 这是同批样本的事后统计，不是走样本外模型，不能当胜率承诺
 * ------------------------------------------------------------------ */

const TRIGGER_BOARDS = ['首板', '2板', '3板+']
const TRIGGER_SEALS = ['一字秒板', '午后封', '薄封', '早封强封', '其他']

let triggerKlineCache = null

function loadTriggerKlineCache() {
  if (triggerKlineCache) return triggerKlineCache
  try {
    const data = JSON.parse(fs.readFileSync(TRIGGER_KLINE_FILE, 'utf8'))
    if (
      data &&
      data.version === TRIGGER_KLINE_VERSION &&
      data.codes &&
      typeof data.codes === 'object'
    ) {
      triggerKlineCache = data
      return triggerKlineCache
    }
  } catch (err) {
    /* 首次没有 K 线缓存，按需补齐 */
  }
  triggerKlineCache = { version: TRIGGER_KLINE_VERSION, updatedAt: null, codes: {} }
  return triggerKlineCache
}

function saveTriggerKlineCache() {
  if (!triggerKlineCache) return
  try {
    fs.mkdirSync(path.dirname(TRIGGER_KLINE_FILE), { recursive: true })
    fs.writeFileSync(TRIGGER_KLINE_FILE, JSON.stringify(triggerKlineCache), 'utf8')
  } catch (err) {
    /* 缓存写入失败不影响本次统计 */
  }
}

/* 最近一个“已收盘”的交易日（按工作日近似；节假日只会多刷一次，不会污染样本） */
function lastCompletedStamp(now, final) {
  const d = new Date(now.getTime())
  const wd = d.getDay()
  if (final && wd >= 1 && wd <= 5) return dateStamp(d)
  d.setDate(d.getDate() - 1)
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1)
  return dateStamp(d)
}

async function refreshTriggerKlines(rawRows, now) {
  const cache = loadTriggerKlineCache()
  const todayStr = dateStamp(now)
  const final = hhmm(now) >= '15:02'
  const lastDone = lastCompletedStamp(now, final)
  const need = new Set()
  for (const r of rawRows) {
    if (!r || !r.code || !r.date) continue
    /* 今收是样本日当天；样本日还没收盘或就是最后一根 K 线时，次日开收还没定稿 */
    if (r.date >= lastDone) continue
    const entry = cache.codes[r.code]
    if (!entry || !Array.isArray(entry.bars) || !entry.bars.length) {
      need.add(r.code)
      continue
    }
    const bars = entry.bars
    if (bars[bars.length - 1].date <= r.date) {
      need.add(r.code)
      continue
    }
    if (!bars.some((b) => b.date === r.date)) need.add(r.code)
  }
  const list = Array.from(need)
  if (!list.length) return { fetched: 0, failed: 0, needed: 0 }
  let fetched = 0
  let failed = 0
  let cursor = 0
  const worker = async () => {
    while (cursor < list.length) {
      const code = list[cursor++]
      try {
        const secid = (/^6/.test(code) ? '1.' : '0.') + code
        const raw = await tencentKline(secid, TRIGGER_KLINE_LIMIT)
        if (Array.isArray(raw) && raw.length) {
          const bars = raw
            .map((b) => ({
              date: String((b && b.date) || ''),
              open: num(b && b.open, null),
              close: num(b && b.close, null),
              high: num(b && b.high, null),
              low: num(b && b.low, null)
            }))
            .filter((b) => /^\d{8}$/.test(b.date) && b.open > 0 && b.close > 0)
            /* 盘中拉到的当日 K 线还不是定稿收盘价，先丢掉，收盘后再取 */
            .filter((b) => b.date <= todayStr && (b.date < todayStr || final))
          if (bars.length) {
            cache.codes[code] = { at: Date.now(), bars }
            fetched++
          } else {
            failed++
          }
        } else {
          failed++
        }
      } catch (err) {
        failed++
      }
    }
  }
  const workers = []
  for (let i = 0; i < Math.min(TRIGGER_FETCH_CONCURRENCY, list.length); i++) workers.push(worker())
  await Promise.all(workers)
  if (fetched > 0) {
    cache.updatedAt = new Date().toISOString()
    saveTriggerKlineCache()
  }
  return { fetched, failed, needed: list.length }
}

/* 画像口径与样本研究一致：先看能不能买到（一字 / 秒板），再看首封时间与封单厚度 */
function triggerProfileKeyOf(stock, features = null) {
  if (!stock) return null
  const lbc = Math.max(1, num(stock.lbc, 1))
  const board = lbc <= 1 ? '首板' : lbc === 2 ? '2板' : '3板+'
  if (!isTradableBoard(stock)) return `${board}|一字秒板`
  let early = null
  let seal = null
  if (features) {
    early = num(features.earlySealNorm, 0)
    seal = num(features.sealRatioNorm, 0)
  } else {
    const minutes = sealMinutesFromOpen(stock.firstSeal)
    early = clamp(1 - minutes / 240, 0, 1)
    const floatCap = num(stock.floatCap, 0)
    const sealFund = num(stock.sealFund, 0)
    let ratioPct = num(stock.sealRatio, 0)
    if (floatCap > 0 && sealFund > 0) ratioPct = (sealFund / floatCap) * 100
    seal = clamp(ratioPct / 5, 0, 1)
  }
  if (early < 0.5) return `${board}|午后封`
  if (seal < 0.1) return `${board}|薄封`
  if (early >= 0.875 && seal >= 0.2) return `${board}|早封强封`
  return `${board}|其他`
}

function triggerRowProfileOf(r) {
  const lbc = Math.max(1, num(r && r.lbc, 1))
  const board = lbc <= 1 ? '首板' : lbc === 2 ? '2板' : '3板+'
  const oneWord = r && r.oneWord != null ? !!r.oneWord : !(r && r.tradable)
  if (oneWord) return `${board}|一字秒板`
  const f = (r && r.features) || {}
  const early = num(f.earlySealNorm, 0)
  const seal = num(f.sealRatioNorm, 0)
  if (early < 0.5) return `${board}|午后封`
  if (seal < 0.1) return `${board}|薄封`
  if (early >= 0.875 && seal >= 0.2) return `${board}|早封强封`
  return `${board}|其他`
}

function buildTriggerRows(rawRows, cache, now) {
  const todayStr = dateStamp(now)
  const final = hhmm(now) >= '15:02'
  const rows = []
  let missing = 0
  for (const r of rawRows) {
    if (!r || !r.code || !r.date) continue
    const entry = cache.codes[r.code]
    if (!entry || !Array.isArray(entry.bars) || entry.bars.length < 2) {
      missing++
      continue
    }
    const bars = entry.bars
    let idx = -1
    for (let i = bars.length - 1; i >= 0; i--) {
      if (bars[i].date === r.date) {
        idx = i
        break
      }
    }
    if (idx < 0 || idx + 1 >= bars.length) {
      missing++
      continue
    }
    const day = bars[idx]
    const next = bars[idx + 1]
    if (!(day.close > 0) || !(next.open > 0) || !(next.close > 0)) {
      missing++
      continue
    }
    if (next.date > todayStr) {
      missing++
      continue
    }
    if (next.date === todayStr && !final) {
      missing++
      continue
    }
    const gap = round(((next.open - day.close) / day.close) * 100, 2)
    const dayRet = round(((next.close - next.open) / next.open) * 100, 2)
    const closeRet = round(((next.close - day.close) / day.close) * 100, 2)
    rows.push({
      date: r.date,
      nextDate: next.date,
      code: r.code,
      name: r.name || '',
      lbc: Math.max(1, num(r.lbc, 1)),
      tradable: r.tradable != null ? !!r.tradable : !r.oneWord,
      oneWord: r.oneWord != null ? !!r.oneWord : !r.tradable,
      features: r.features || {},
      profile: triggerRowProfileOf(r),
      gap,
      dayRet,
      closeRet,
      triggered: gap >= 1 && gap <= 4,
      win: dayRet > 0
    })
  }
  return { rows, missing }
}

function triggerAgg(rows) {
  const list = rows || []
  const trig = list.filter((r) => r.triggered)
  const wins = trig.filter((r) => r.win).length
  const dayMap = new Map()
  for (const r of trig) {
    if (!dayMap.has(r.date)) dayMap.set(r.date, [])
    dayMap.get(r.date).push(r)
  }
  const dayKeys = Array.from(dayMap.keys()).sort()
  let topDate = null
  let topN = 0
  for (const d of dayKeys) {
    const n = dayMap.get(d).length
    if (n > topN) {
      topN = n
      topDate = d
    }
  }
  const ex = trig.filter((r) => r.date !== topDate)
  const exWins = ex.filter((r) => r.win).length
  const dayWin = dayKeys.map((d) => {
    const a = dayMap.get(d)
    return (a.filter((r) => r.win).length / a.length) * 100
  })
  const dayRet = dayKeys.map((d) => mean(dayMap.get(d).map((r) => r.dayRet)))
  return {
    samples: list.length,
    triggers: trig.length,
    days: dayKeys.length,
    winRate: trig.length ? round((wins / trig.length) * 100, 1) : null,
    avgRet: trig.length ? round(mean(trig.map((r) => r.dayRet)), 2) : null,
    closeUpRate: trig.length
      ? round((trig.filter((r) => r.closeRet > 0).length / trig.length) * 100, 1)
      : null,
    avgCloseRet: trig.length ? round(mean(trig.map((r) => r.closeRet)), 2) : null,
    dayEqWin: dayKeys.length ? round(mean(dayWin), 1) : null,
    dayEqRet: dayKeys.length ? round(mean(dayRet), 2) : null,
    topDay: topDate,
    topDayN: topN,
    exTriggers: ex.length,
    exWinRate: ex.length ? round((exWins / ex.length) * 100, 1) : null,
    exAvgRet: ex.length ? round(mean(ex.map((r) => r.dayRet)), 2) : null
  }
}

/* 高开分档（触发带以外的过热带 / 低开带）：按次日竞价高开分档看开盘→收盘。
 * topDay 取“贡献最大的一天”（当日收益合计），剔除后再算一次，避免一天定生死 */
const GAP_BANDS = [
  { key: 'lt0', label: '<0%', test: (g) => g < 0 },
  { key: '0to1', label: '0–1%', test: (g) => g >= 0 && g < 1 },
  { key: '1to2', label: '1–2%', test: (g) => g >= 1 && g < 2 },
  { key: '2to3', label: '2–3%', test: (g) => g >= 2 && g < 3 },
  { key: '3to4', label: '3–4%', test: (g) => g >= 3 && g < 4 },
  { key: '4to6', label: '4–6%', test: (g) => g >= 4 && g < 6 },
  { key: '6to7', label: '6–7%', test: (g) => g >= 6 && g < 7 },
  { key: 'ge7', label: '≥7%', test: (g) => g >= 7 }
]
const GAP_OVERHEAT = 7

function returnAgg(rows) {
  const list = (rows || []).filter((r) => r && r.dayRet != null && isFinite(r.dayRet))
  if (!list.length) {
    return {
      samples: 0,
      days: 0,
      winRate: null,
      avgRet: null,
      dayPosRate: null,
      dayEqRet: null,
      topDay: null,
      topDayN: 0,
      exSamples: 0,
      exWinRate: null,
      exAvgRet: null
    }
  }
  const dayMap = new Map()
  for (const r of list) {
    if (!dayMap.has(r.date)) dayMap.set(r.date, [])
    dayMap.get(r.date).push(r.dayRet)
  }
  const dayStats = Array.from(dayMap.entries()).map(([d, arr]) => ({
    d,
    n: arr.length,
    sum: arr.reduce((s, v) => s + v, 0),
    avg: mean(arr)
  }))
  const top = dayStats.slice().sort((a, b) => b.sum - a.sum)[0]
  const ex = list.filter((r) => r.date !== top.d)
  return {
    samples: list.length,
    days: dayStats.length,
    winRate: round((list.filter((r) => r.dayRet > 0).length / list.length) * 100, 1),
    avgRet: round(mean(list.map((r) => r.dayRet)), 2),
    dayPosRate: round((dayStats.filter((x) => x.avg > 0).length / dayStats.length) * 100, 1),
    dayEqRet: round(mean(dayStats.map((x) => x.avg)), 2),
    topDay: top.d,
    topDayN: top.n,
    exSamples: ex.length,
    exWinRate: ex.length ? round((ex.filter((r) => r.dayRet > 0).length / ex.length) * 100, 1) : null,
    exAvgRet: ex.length ? round(mean(ex.map((r) => r.dayRet)), 2) : null
  }
}

/* 每日按同一排序取前 N：模拟“一天只从同口径里挑最极端的几只” */
function triggerPolicy(rows, filterFn, cmpFn, topN = 5) {
  const pool = (rows || []).filter(filterFn)
  const byDate = new Map()
  for (const r of pool) {
    if (!byDate.has(r.date)) byDate.set(r.date, [])
    byDate.get(r.date).push(r)
  }
  const picks = []
  for (const d of Array.from(byDate.keys()).sort()) {
    const list = byDate.get(d).slice().sort(cmpFn)
    picks.push(...list.slice(0, topN))
  }
  const agg = triggerAgg(picks)
  return { ...agg, picks: picks.length, pool: pool.length, perDay: topN }
}

function triggerVerdictOf(st) {
  const t = num(st && st.triggers, 0)
  if (!t) return { verdict: 'none', verdictLabel: '无触发样本', veto: false }
  if (t < 8) return { verdict: 'thin', verdictLabel: '样本太薄', veto: false }
  if (num(st.avgRet, 0) <= 0 || num(st.winRate, 0) < 45) {
    return { verdict: 'negative', verdictLabel: '负期望', veto: true }
  }
  if (num(st.winRate, 0) >= 55 && num(st.avgRet, 0) > 0) {
    return { verdict: 'positive', verdictLabel: '正期望', veto: false }
  }
  return { verdict: 'neutral', verdictLabel: '中性', veto: false }
}

function buildTriggerStudyStats(rows) {
  const all = triggerAgg(rows)
  const f = (r, k) => num(r.features && r.features[k], 0)
  const isLbc12 = (r) => r.lbc >= 1 && r.lbc <= 2
  const isStrongEarly = (r) =>
    isLbc12(r) &&
    r.tradable &&
    f(r, 'earlySealNorm') >= 0.875 &&
    f(r, 'sealRatioNorm') >= 0.2
  const isWeakSeal = (r) =>
    isLbc12(r) &&
    r.tradable &&
    f(r, 'blowNorm') === 0 &&
    (f(r, 'earlySealNorm') < 0.5 || f(r, 'sealRatioNorm') < 0.1)
  const contTradable = (r) => r.lbc >= 2 && r.tradable
  const rules = {
    weakSeal: triggerAgg(rows.filter(isWeakSeal)),
    weakSealTop5: triggerPolicy(
      rows,
      isWeakSeal,
      (a, b) =>
        f(a, 'earlySealNorm') - f(b, 'earlySealNorm') ||
        f(a, 'sealRatioNorm') - f(b, 'sealRatioNorm') ||
        String(a.code).localeCompare(String(b.code))
    ),
    weakSealLbc1: triggerAgg(rows.filter((r) => r.lbc === 1 && isWeakSeal(r))),
    earlySeal12: triggerAgg(
      rows.filter(
        (r) =>
          isLbc12(r) &&
          r.tradable &&
          f(r, 'earlySealNorm') >= 0.75 &&
          f(r, 'sealRatioNorm') >= 0.1 &&
          f(r, 'blowNorm') === 0
      )
    ),
    strongEarly: triggerAgg(rows.filter(isStrongEarly)),
    contAll: triggerAgg(rows.filter(contTradable)),
    contStrong: triggerAgg(rows.filter((r) => contTradable(r) && isStrongEarly(r))),
    contNotStrong: triggerAgg(rows.filter((r) => contTradable(r) && !isStrongEarly(r))),
    oneWord12: triggerAgg(rows.filter((r) => isLbc12(r) && r.oneWord))
  }
  const byProfile = new Map()
  for (const r of rows) {
    if (!byProfile.has(r.profile)) byProfile.set(r.profile, [])
    byProfile.get(r.profile).push(r)
  }
  const profiles = []
  for (const board of TRIGGER_BOARDS) {
    for (const sealType of TRIGGER_SEALS) {
      const key = `${board}|${sealType}`
      const st = triggerAgg(byProfile.get(key) || [])
      if (!st.samples && !byProfile.has(key)) continue
      profiles.push({
        key,
        board,
        sealType,
        ...st,
        ...triggerVerdictOf(st)
      })
    }
  }
  const bandPool = rows.filter((r) => r.gap != null && isFinite(r.gap))
  const gapBands = GAP_BANDS.map((b) => {
    const inBand = bandPool.filter((r) => b.test(r.gap))
    return {
      key: b.key,
      label: b.label,
      tradable: returnAgg(inBand.filter((r) => r.tradable)),
      oneWord: returnAgg(inBand.filter((r) => r.oneWord && !r.tradable))
    }
  })
  const ge7 = gapBands.find((b) => b.key === 'ge7') || {
    tradable: returnAgg([]),
    oneWord: returnAgg([])
  }
  const studies = {
    /* 高位弱转强 / 反核观察：3 板+ 可成交、次日竞价低开，开盘→收盘 */
    highBoardLowOpen: returnAgg(rows.filter((r) => r.lbc >= 3 && r.tradable && r.gap < 0)),
    /* 对照组：可成交首板次日开盘→收盘（用于和首板回调低吸对比） */
    firstBoardBase: returnAgg(rows.filter((r) => r.lbc === 1 && r.tradable))
  }
  return {
    all,
    tradable: triggerAgg(rows.filter((r) => r.tradable)),
    oneWord: triggerAgg(rows.filter((r) => r.oneWord)),
    rules,
    profiles,
    gapBands,
    overheat: {
      threshold: GAP_OVERHEAT,
      tradable: ge7.tradable,
      oneWord: ge7.oneWord
    },
    studies
  }
}

/* 外部玩法复检：首板回调低吸（华安证券 2026-03 报告口径近似）
 * 可成交首板后 T+1–T+5 首次收盘回落至首板收盘 −7%~+3%（当天继续涨停不算回调日）；
 * 按回调日收盘买、次日收盘卖，次日收盘涨停则顺延一天。K 线缓存没有成交量，无法做缩量 / 市值 / 情绪过滤。 */
function buildFirstBoardPullbackStudy(rows, cache, clock) {
  const now = clock || beijingNow()
  const todayStr = dateStamp(now)
  const final = hhmm(now) >= '15:02'
  const pool = (rows || []).filter((r) => r && r.lbc === 1 && r.tradable)
  const trades = []
  let noPullback = 0
  let pending = 0
  for (const r of pool) {
    const entry = cache && cache.codes ? cache.codes[r.code] : null
    const bars = entry && Array.isArray(entry.bars) ? entry.bars : null
    if (!bars || !bars.length) continue
    let idx = -1
    for (let i = bars.length - 1; i >= 0; i--) {
      if (bars[i].date === r.date) {
        idx = i
        break
      }
    }
    if (idx < 0) continue
    const c0 = num(bars[idx].close, 0)
    if (!(c0 > 0)) continue
    let k = -1
    for (let j = 1; j <= 5; j++) {
      const b = bars[idx + j]
      if (!b) break
      if (b.date === todayStr && !final) break
      if (!(b.close > 0)) break
      if (b.close >= c0 * 1.095) continue
      const rel = (b.close - c0) / c0
      if (rel >= -0.07 && rel <= 0.03) {
        k = j
        break
      }
    }
    if (k < 0) {
      noPullback++
      continue
    }
    const pb = bars[idx + k]
    const nb = bars[idx + k + 1]
    if (!nb || (nb.date === todayStr && !final)) {
      pending++
      continue
    }
    let exit = nb
    if (nb.close >= pb.close * 1.095) {
      const nb2 = bars[idx + k + 2]
      if (nb2 && !(nb2.date === todayStr && !final)) exit = nb2
    }
    if (!(exit.close > 0)) {
      pending++
      continue
    }
    trades.push({
      date: r.date,
      dayRet: round(((exit.close - pb.close) / pb.close) * 100, 2)
    })
  }
  return { ...returnAgg(trades), pool: pool.length, noPullback, pending }
}

async function buildTriggerStudy(rawRows, { now = null } = {}) {
  const list = (rawRows || []).filter((r) => r && r.code && r.date)
  const clock = now || beijingNow()
  let kline = { fetched: 0, failed: 0, needed: 0 }
  try {
    kline = await refreshTriggerKlines(list, clock)
  } catch (err) {
    kline = { fetched: 0, failed: 1, needed: 0 }
  }
  const cache = loadTriggerKlineCache()
  const built = buildTriggerRows(list, cache, clock)
  const rows = built.rows
  const dates = Array.from(new Set(rows.map((r) => r.date))).sort()
  const stats = buildTriggerStudyStats(rows)
  try {
    if (stats.studies) stats.studies.firstBoardPullback = buildFirstBoardPullbackStudy(rows, cache, clock)
  } catch (err) {
    if (stats.studies) stats.studies.firstBoardPullback = null
  }
  const datesTxt = dates.length ? dates : [null]
  return {
    builtAt: new Date().toISOString(),
    days: dates.length,
    fromDate: datesTxt[0],
    toDate: datesTxt[datesTxt.length - 1],
    sampleRows: rows.length,
    totalSamples: list.length,
    missingBars: built.missing,
    klineFetched: kline.fetched,
    klineFailed: kline.failed,
    ...stats
  }
}

/* 给 Edge 层做单票体检：按画像查历史触发带统计，并给出是否一票否决 */
function triggerCheckOf(cal, key) {
  if (!cal || !cal.trigger || !key) return null
  const list = cal.trigger.profiles || []
  const p = list.find((x) => x.key === key)
  if (!p) return null
  return {
    key: p.key,
    board: p.board,
    sealType: p.sealType,
    samples: p.samples,
    triggers: p.triggers,
    days: p.days,
    winRate: p.winRate,
    avgRet: p.avgRet,
    closeUpRate: p.closeUpRate,
    avgCloseRet: p.avgCloseRet,
    dayEqWin: p.dayEqWin,
    dayEqRet: p.dayEqRet,
    exTriggers: p.exTriggers,
    exWinRate: p.exWinRate,
    exAvgRet: p.exAvgRet,
    verdict: p.verdict,
    verdictLabel: p.verdictLabel,
    veto: !!p.veto
  }
}

async function buildPromotionCalibration({ days = CALIBRATION_DAYS, persist = true } = {}) {
  const pools = await fetchPools(days)
  if (pools.length < 4) throw new Error('历史涨停池不足，至少需要 4 个交易日')
  const blowPools = await Promise.all(
    pools.map((p) => getPool(p.date, 'zb').catch(() => ({ date: p.date, items: [] })))
  )
  const fresh = rowsOf(pools, blowPools)

  const previous = loadCalibrationDisk()
  const mergedMap = new Map()
  for (const r of fresh) mergedMap.set(`${r.date}|${r.code}`, r)
  let carried = 0
  if (previous && previous.version === CALIBRATION_VERSION && Array.isArray(previous.rawSamples)) {
    for (const r of previous.rawSamples) {
      const key = `${r.date}|${r.code}`
      if (!mergedMap.has(key)) {
        mergedMap.set(key, r)
        carried++
      }
    }
  }
  let merged = Array.from(mergedMap.values()).sort((a, b) =>
    a.date === b.date ? a.code.localeCompare(b.code) : a.date.localeCompare(b.date)
  )
  const dates = Array.from(new Set(merged.map((r) => r.date))).sort()
  const allowed = new Set(dates.slice(-CALIBRATION_MAX_DAYS))
  merged = merged.filter((r) => allowed.has(r.date)).slice(-CALIBRATION_MAX_SAMPLES)

  const labeled = merged.filter((r) => typeof r.promoted === 'boolean')
  const model = fitLogistic(labeled)
  const metrics = walkForward(labeled)
  const blendWeight = decideBlend(metrics, labeled.length)
  /* 2 板+ 专属模型：晋级榜排的就是 2 板+，混入首板样本会摊薄区分度 */
  const contLabeled = labeled.filter((r) => r.lbc >= 2)
  const contModel = contLabeled.length ? fitLogistic(contLabeled) : null
  const contMetrics = walkForwardContinuation(labeled)
  const contWeight = decideContinuationBlend(contMetrics)
  const contTop =
    contMetrics && contMetrics.topQuintile ? contMetrics.topQuintile : null
  const contTrad = contMetrics && contMetrics.tradable ? contMetrics.tradable : null
  const contNote = contMetrics
    ? contWeight > 0
      ? `2 板+ 单独训练专属模型（只用 ${contLabeled.length} 只 2 板+ 样本）：走样本外 ${contMetrics.samples} 只，AUC ${contMetrics.auc}，Brier ${contMetrics.modelBrier} vs 基准 ${contMetrics.baselineBrier}，Top20% 晋级 ${contTop ? contTop.rate + '%' : '--'} vs 基准 ${contMetrics.baseRate}%；可成交 2 板+ 子样本 ${contTrad ? contTrad.samples : '--'} 只 AUC ${contTrad && contTrad.auc != null ? contTrad.auc : '--'}，权重 ${Math.round(contWeight * 100)}%，只作用于 2 板+。`
      : `2 板+ 专属模型走样本外未达标（${contMetrics.samples} 只，AUC ${contMetrics.auc == null ? '--' : contMetrics.auc}，可成交 AUC ${contTrad && contTrad.auc != null ? contTrad.auc : '--'}），不启用；2 板+ 仍沿用主模型权重。`
    : null
  const globalRate = labeled.length
    ? (labeled.filter((r) => r.promoted).length / labeled.length) * 100
    : null
  const tradableRows = labeled.filter((r) => r.tradable)
  const tradableRate = tradableRows.length
    ? (tradableRows.filter((r) => r.promoted).length / tradableRows.length) * 100
    : null
  const contCI = metrics.continuation && metrics.continuation.aucCI
  const ciCapNote =
    contCI &&
    num(contCI.low, 1) < 0.5 &&
    num(metrics.continuation.samples, 0) >= 50 &&
    blendWeight > 0
      ? `2 板+ 子样本 AUC 的 95% 区间 ${contCI.low}–${contCI.high} 跨过 0.5，说明增量可能是噪声：模型权重已压到 ${Math.round(blendWeight * 100)}%，只用于排序，不做概率放大。`
      : null

  /* 触发带体检：这些票只有次日竞价高开 1%–4% 才触发，单独统计画像胜率与开盘→收盘收益 */
  let trigger = null
  try {
    trigger = await buildTriggerStudy(merged)
  } catch (err) {
    trigger = null
    console.error('[calibration] trigger study failed:', err && err.message)
  }
  const pctTxt = (v) => (v == null ? '--' : `${v}%`)
  const sgnTxt = (v) => (v == null ? '--' : `${v > 0 ? '+' : ''}${v}%`)
  const triggerNotes = []
  if (trigger && trigger.sampleRows) {
    const a = trigger.all
    const t = trigger.tradable
    const ws = trigger.rules.weakSeal
    const top = trigger.rules.weakSealTop5
    const old = trigger.rules.earlySeal12
    const strong = trigger.rules.strongEarly
    const ow = trigger.rules.oneWord12
    triggerNotes.push(
      `触发带研究：以次日竞价高开 gap=(次日开盘−今收)/今收 判定，1%–4% 为触发带；收益用次日开盘→收盘。${trigger.sampleRows} 行 / ${trigger.days} 个交易日：触发 ${a.triggers} 次，胜率 ${pctTxt(a.winRate)}、开→收 ${sgnTxt(a.avgRet)}（剔除单日最集中 ${a.topDay || '--'} 后 ${a.exTriggers} 次 ${pctTxt(a.exWinRate)} / ${sgnTxt(a.exAvgRet)}）；可成交口径触发 ${t.triggers} 次，胜率 ${pctTxt(t.winRate)}、开→收 ${sgnTxt(t.avgRet)}。`
    )
    triggerNotes.push(
      `触发带体检：1–2 板可成交、0 炸板且“午后封或封单<0.5%”的弱封组，触发 ${ws.triggers} 次，胜率 ${pctTxt(ws.winRate)}、开→收 ${sgnTxt(ws.avgRet)}；每日按首封最晚→封单最薄取前 5 后触发 ${top.triggers} 次，胜率 ${pctTxt(top.winRate)}、开→收 ${sgnTxt(top.avgRet)}（剔除最集中日 ${top.topDay || '--'} 后 ${top.exTriggers} 次 ${pctTxt(top.exWinRate)} / ${sgnTxt(top.exAvgRet)}）。`
    )
    triggerNotes.push(
      `触发带体检：旧 T+1 早封口径近似（1–2 板、≤10:30 首封、0 炸板、封单 ≥0.5%）触发 ${old.triggers} 次，胜率 ${pctTxt(old.winRate)}、开→收 ${sgnTxt(old.avgRet)}；早封强封（≤10:00 首封且封单 ≥1%）触发 ${strong.triggers} 次，胜率 ${pctTxt(strong.winRate)}、开→收 ${sgnTxt(strong.avgRet)}；一字 / 秒板 1–2 板触发 ${ow.triggers} 次，胜率 ${pctTxt(ow.winRate)}、开→收 ${sgnTxt(ow.avgRet)}。旧早封观察已下线，替换为弱封转强观察。`
    )
    const bands = Array.isArray(trigger.gapBands) ? trigger.gapBands : []
    const bandTxt = (key) => {
      const b = bands.find((x) => x.key === key)
      const st = b && b.tradable
      if (!st || !st.samples) return '--'
      return `${st.samples} 次 / ${st.days} 日，胜率 ${pctTxt(st.winRate)}、开→收 ${sgnTxt(st.avgRet)}`
    }
    const ov = trigger.overheat || {}
    if (ov.tradable && ov.tradable.samples) {
      triggerNotes.push(
        `高开分档体检（可成交、开盘→收盘）：<0% ${bandTxt('lt0')}；0–1% ${bandTxt('0to1')}；1–2% ${bandTxt('1to2')}；2–3% ${bandTxt('2to3')}；3–4% ${bandTxt('3to4')}；4–6% ${bandTxt('4to6')}；6–7% ${bandTxt('6to7')}；≥7% ${bandTxt('ge7')}（剔除贡献最大单日 ${ov.tradable.topDay || '--'} 后 ${ov.tradable.exSamples} 次，胜率 ${pctTxt(ov.tradable.exWinRate)}、开→收 ${sgnTxt(ov.tradable.exAvgRet)}）。一字 ≥7%：${
          ov.oneWord && ov.oneWord.samples
            ? `${ov.oneWord.samples} 次 / ${ov.oneWord.days} 日，胜率 ${pctTxt(ov.oneWord.winRate)}、开→收 ${sgnTxt(ov.oneWord.avgRet)}`
            : '--'
        }。高开 ≥7% 是兑现区不是买点，与“高开 >6% 放弃”的执行纪律一致；1%–4% 触发带继续沿用。`
      )
    }
    const studies = trigger.studies || {}
    if (studies.highBoardLowOpen && studies.highBoardLowOpen.samples) {
      const h = studies.highBoardLowOpen
      triggerNotes.push(
        `3 板+ 可成交次日低开（gap<0）开盘→收盘：${h.samples} 次 / ${h.days} 日，胜率 ${pctTxt(h.winRate)}、均值 ${sgnTxt(h.avgRet)}（剔除贡献最大单日 ${h.topDay || '--'} 后 ${h.exSamples} 次，胜率 ${pctTxt(h.exWinRate)}、均值 ${sgnTxt(h.exAvgRet)}）。只作“高位弱转强”观察统计，不新增推荐通道，低开当天要盘中确认承接。`
      )
    }
    if (studies.firstBoardPullback && studies.firstBoardPullback.samples) {
      const p = studies.firstBoardPullback
      const base = studies.firstBoardBase || {}
      triggerNotes.push(
        `外部玩法复检·首板回调低吸（近似口径：可成交首板后 5 日内首次收盘回落至首板收盘 −7%~+3%，按回调日收盘买、次日收盘卖，次日收盘涨停顺延一天；K 线无成交量，无缩量 / 市值 / 情绪过滤）：${p.samples} 次 / ${p.days} 日，胜率 ${pctTxt(p.winRate)}、均值 ${sgnTxt(p.avgRet)}（剔除贡献最大单日 ${p.topDay || '--'} 后 ${p.exSamples} 次，胜率 ${pctTxt(p.exWinRate)}、均值 ${sgnTxt(p.exAvgRet)}）；同批可成交首板次日开→收 ${pctTxt(base.winRate)} / ${sgnTxt(base.avgRet)}。本地样本不支持落地低吸，不加入推荐。`
      )
    }
    const negProfiles = (trigger.profiles || [])
      .filter((p) => p.veto)
      .map((p) => `${p.key}（${p.triggers} 次 ${pctTxt(p.winRate)} / ${sgnTxt(p.avgRet)}）`)
    triggerNotes.push(
      `触发带体检按画像判定“负期望”（触发 ≥8 次且开→收均值 ≤0 或胜率 <45%）：${
        negProfiles.length ? negProfiles.join('、') : '无'
      }；这些画像只降权 / 移出隔夜三强与准备池，不改变晋级榜排序。小样本、单日集中、规则来自同批样本事后筛选，隔夜观察口径不等于可实现收益。`
    )
  } else {
    triggerNotes.push('触发带研究：K 线缓存或次日行情不足，本次未生成触发统计；不启用触发带过滤。')
  }

  const output = {
    ok: true,
    version: CALIBRATION_VERSION,
    builtAt: new Date().toISOString(),
    days: dates.length,
    fromDate: dates[0],
    toDate: dates[dates.length - 1],
    samples: labeled.length,
    tradableSamples: tradableRows.length,
    baseRate: round(globalRate, 1),
    tradableBaseRate: round(tradableRate, 1),
    model: {
      ...publicModel(model),
      enabled: blendWeight > 0,
      blendWeight,
      metrics,
      featureDefs: FEATURE_DEFS,
      continuationModel: contModel
        ? {
            ...publicModel(contModel),
            enabled: contWeight > 0,
            blendWeight: contWeight,
            trainSamples: contLabeled.length,
            metrics: contMetrics
          }
        : null
    },
    buckets: bucketTable(labeled),
    trigger,
    notes: [
      '样本为 00/60 主板涨停股，剔除 ST / 退市 / 双创 20cm；标签是次日连板数继续抬升。',
      '走样本外：每个测试日只用它之前的样本训练，标签是次日结果；没有用未来数据。',
      '一字 / 秒板（9:25–9:30 且 0 炸板）在“可成交”指标中剔除，避免用买不到的票刷高命中。',
      '东方财富涨停池只能回溯约 15 个交易日；样本会按 date|code 在本地累积，最多 120 个交易日。',
      '校准只在样本外同时满足 Brier 改善、AUC ≥ 0.55、Top10% 有增量时才启用；否则权重为 0。',
      'AUC 用分层 bootstrap 估计 95% 区间；2 板+ 区间跨 0.5 时权重上限压到 30%，避免把噪声当优势。',
      ...(ciCapNote ? [ciCapNote] : []),
      ...(contNote ? [contNote] : []),
      ...triggerNotes,
      '这是排序与风险过滤，不是胜率承诺；风格切换、流动性变化和拥挤交易都会让模型失效。'
    ],
    rawSamples: merged
  }
  if (persist) saveCalibration(output)
  return output
}

function loadCalibrationDisk() {
  if (calibrationDiskLoaded) return calibrationMemory
  calibrationDiskLoaded = true
  try {
    const raw = fs.readFileSync(CALIBRATION_FILE, 'utf8')
    const data = JSON.parse(raw)
    if (data && data.ok && data.builtAt && data.version === CALIBRATION_VERSION) {
      calibrationMemory = data
    }
  } catch (err) {
    /* 首次运行没有校准缓存 */
  }
  return calibrationMemory
}

function peekPromotionCalibration() {
  return calibrationMemory || loadCalibrationDisk()
}

function saveCalibration(data) {
  calibrationMemory = data
  try {
    fs.mkdirSync(path.dirname(CALIBRATION_FILE), { recursive: true })
    const { rawSamples, ...publicData } = data
    fs.writeFileSync(CALIBRATION_FILE, JSON.stringify({ ...publicData, rawSamples }, 'utf8'))
  } catch (err) {
    /* 缓存写入失败不影响本次使用 */
  }
}

async function ensurePromotionCalibration({ force = false, days = CALIBRATION_DAYS } = {}) {
  const cached = peekPromotionCalibration()
  const fresh =
    cached &&
    cached.builtAt &&
    Date.now() - Date.parse(cached.builtAt) < CALIBRATION_TTL &&
    cached.version === CALIBRATION_VERSION
  if (!force && fresh) return cached
  if (calibrationBuilding) return calibrationBuilding
  if (!force && calibrationLastAttempt && Date.now() - calibrationLastAttempt < 1000 * 60 * 2) {
    return cached
  }
  calibrationLastAttempt = Date.now()
  calibrationBuilding = buildPromotionCalibration({ days })
    .catch((err) => {
      console.error('[calibration]', err && err.message)
      return cached || null
    })
    .finally(() => {
      calibrationBuilding = null
    })
  return calibrationBuilding
}

function publicCalibration(cal) {
  if (!cal) return null
  const { rawSamples, ...rest } = cal
  return rest
}

/* 给 dashboard / 复盘页的紧凑摘要：不暴露权重向量和逐日样本，只保留可核验指标 */
function calibrationSummary(cal) {
  if (!cal) return null
  const model = cal.model || {}
  const metrics = model.metrics || {}
  const top = metrics.modelTopDecile || null
  const cont = metrics.continuation || null
  const tradable = metrics.tradable || null
  const contModel = model.continuationModel || null
  const contM = contModel && contModel.metrics ? contModel.metrics : null
  return {
    ok: !!cal.ok,
    enabled: !!model.enabled && num(model.blendWeight, 0) > 0,
    blendWeight: num(model.blendWeight, 0),
    builtAt: cal.builtAt,
    days: cal.days,
    fromDate: cal.fromDate,
    toDate: cal.toDate,
    samples: cal.samples,
    tradableSamples: cal.tradableSamples,
    baseRate: cal.baseRate,
    tradableBaseRate: cal.tradableBaseRate,
    testDays: metrics.testDays,
    testSamples: metrics.testSamples,
    testBaseRate: metrics.baseRate,
    auc: metrics.auc,
    aucCI: metrics.aucCI || null,
    brier: metrics.modelBrier,
    baselineBrier: metrics.baselineBrier,
    brierImprovement: metrics.brierImprovement,
    topDecile: top,
    continuation: cont
      ? {
          samples: cont.samples,
          baseRate: cont.baseRate,
          auc: cont.auc,
          aucCI: cont.aucCI || null,
          brier: cont.modelBrier,
          baselineBrier: cont.baselineBrier,
          topQuintile: cont.modelTopDecile
        }
      : null,
    tradable: tradable
      ? {
          samples: tradable.samples,
          baseRate: tradable.baseRate,
          auc: tradable.auc,
          aucCI: tradable.aucCI || null,
          topDecile: tradable.modelTopDecile
        }
      : null,
    continuationModel:
      contModel && contM
        ? {
            enabled: !!contModel.enabled && num(contModel.blendWeight, 0) > 0,
            blendWeight: num(contModel.blendWeight, 0),
            trainSamples: contModel.trainSamples,
            testDays: contM.testDays,
            samples: contM.samples,
            baseRate: contM.baseRate,
            brier: contM.modelBrier,
            baselineBrier: contM.baselineBrier,
            brierImprovement: contM.brierImprovement,
            auc: contM.auc,
            aucCI: contM.aucCI || null,
            topQuintile: contM.topQuintile || null,
            topDecile: contM.topDecile || null,
            tradable: contM.tradable
              ? {
                  samples: contM.tradable.samples,
                  baseRate: contM.tradable.baseRate,
                  brier: contM.tradable.modelBrier,
                  baselineBrier: contM.tradable.baselineBrier,
                  auc: contM.tradable.auc,
                  aucCI: contM.tradable.aucCI || null,
                  topQuintile: contM.tradable.topQuintile || null,
                  topDecile: contM.tradable.topDecile || null
                }
              : null
          }
        : null,
    buckets: Array.isArray(cal.buckets) ? cal.buckets.slice(0, 8) : [],
    trigger: cal.trigger
      ? {
          builtAt: cal.trigger.builtAt,
          days: cal.trigger.days,
          fromDate: cal.trigger.fromDate,
          toDate: cal.trigger.toDate,
          sampleRows: cal.trigger.sampleRows,
          totalSamples: cal.trigger.totalSamples,
          missingBars: cal.trigger.missingBars,
          all: cal.trigger.all,
          tradable: cal.trigger.tradable,
          oneWord: cal.trigger.oneWord,
          rules: cal.trigger.rules,
          profiles: Array.isArray(cal.trigger.profiles) ? cal.trigger.profiles : [],
          gapBands: Array.isArray(cal.trigger.gapBands) ? cal.trigger.gapBands : [],
          overheat: cal.trigger.overheat || null,
          studies: cal.trigger.studies || null
        }
      : null,
    notes: Array.isArray(cal.notes) ? cal.notes : []
  }
}

module.exports = {
  CALIBRATION_FILE,
  CALIBRATION_VERSION,
  FEATURE_DEFS,
  buildPromotionCalibration,
  ensurePromotionCalibration,
  peekPromotionCalibration,
  publicCalibration,
  calibrationSummary,
  predictOne,
  featuresOf,
  contextOf,
  bucketKeyOf,
  isMainboard,
  isTradableBoard,
  triggerProfileKeyOf,
  triggerCheckOf
}

if (require.main === module) {
  buildPromotionCalibration({ persist: process.argv.includes('--persist') })
    .then((data) => {
      const { rawSamples, ...rest } = data
      console.log(JSON.stringify(rest, null, 2))
    })
    .catch((err) => {
      console.error('CALIBRATION FAILED', err)
      process.exit(1)
    })
}