'use strict'

const http = require('http')
const fs = require('fs')
const path = require('path')
const { URL } = require('url')

const {
  beijingNow,
  dateStamp,
  dateDashed,
  weekdayOf,
  isWeekend,
  addDays,
  marketStatus,
  hhmm,
  round,
  sleep
} = require('./util')
const {
  getPool,
  getLatestTradingPool,
  getPrevTradingPool,
  getBoards,
  batchQuotes,
  getTodayFlow,
  getFlowHistory,
  recordFlow,
  storedFlow,
  getTrends,
  getMiniTrends,
  boardFlowSnapshot,
  getStockTags,
  getStockTagIndex
} = require('./eastmoney')
const {
  buildSectors,
  applySectorEvidence,
  buildSentiment,
  buildPicks,
  buildReview,
  matchBoard,
  flowText
} = require('./scoring')
const {
  buildWeakContext,
  weakMapFor,
  enrichPicks
} = require('./gene')
const {
  buildAuction,
  buildAuctionAlerts,
  buildAuctionBrief,
  auctionAnalysisIdle,
  replayAuctionAnalysis,
  tailBoardFromSnapshot,
  buildOvernight,
  buildReviewPlan,
  getDragonProfile,
  warmDragonProfile,
  peekDragonProfile
} = require('./edge')
const {
  ensurePromotionCalibration,
  peekPromotionCalibration,
  publicCalibration
} = require('./calibration')
const { recordRecommendations, getRecAudit } = require('./rec-ledger')
const { ensureReversalWatch } = require('./reversal-watch')
const { buildMainline } = require('./mainline')
const { buildDaban, recordDabanTick } = require('./daban')
const { buildSectorRadar, readRadarReplay, flushRadar } = require('./sector-radar')

const PORT = Number(process.env.PORT || 8787)
const DIST = path.join(__dirname, '..', 'dist')
const CACHE_DIR = path.join(__dirname, '..', '.cache')
const CACHE_FILE = path.join(CACHE_DIR, 'dashboard.json')
const DASHBOARD_TTL = 8000

let lastGood = null
let lastGoodAt = 0
let lastPersistAt = 0
let building = null
let startupDiskLoaded = false

function loadDiskCache() {
  if (startupDiskLoaded) return
  startupDiskLoaded = true
  try {
    const raw = fs.readFileSync(CACHE_FILE, 'utf8')
    const data = JSON.parse(raw)
    if (data && data.tradeDate) {
      lastGood = data
      lastGoodAt = Date.parse(data.generatedAt) || Date.now()
    }
  } catch (err) {
    /* no cache yet */
  }
}

function persistCache(dashboard) {
  const now = Date.now()
  if (now - lastPersistAt < 60000) return
  lastPersistAt = now
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    fs.writeFileSync(CACHE_FILE, JSON.stringify(dashboard), 'utf8')
  } catch (err) {
    /* cache persistence is best effort */
  }
}

function weekLabel(stamp) {
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  const w = weekdayOf(stamp)
  return `${stamp.slice(4, 6)}-${stamp.slice(6, 8)} ${names[w] || ''}`.trim()
}

function groupBySector(pool) {
  const map = new Map()
  for (const s of pool) {
    const key = s.sector || '未分类'
    if (!map.has(key)) map.set(key, [])
    map.get(key).push(s)
  }
  return map
}

function quotesByCode(quoteItems) {
  const map = new Map()
  for (const q of quoteItems || []) {
    if (q && q.code) map.set(q.code, q)
  }
  return map
}

function poolBrief(items) {
  return (items || []).map((s) => ({
    code: s.code,
    name: s.name,
    sector: s.sector,
    lbc: s.lbc,
    firstSeal: s.firstSeal,
    blowCount: s.blowCount,
    amount: s.amount,
    price: s.price
  }))
}

async function buildDashboard() {
  const now = beijingNow()
  const today = dateStamp(now)
  const market = marketStatus(now)
  const warnings = []

  const todayPool = await getPool(today, 'zt')
  let tradePool = todayPool
  let isTodayData = todayPool.items.length > 0
  if (!isTodayData) {
    const latest = await getLatestTradingPool(today)
    if (!latest || !latest.items.length) {
      throw new Error('未获取到最近交易日的涨停池数据')
    }
    tradePool = latest
    isTodayData = latest.date === today
  }
  const tradeDate = tradePool.date
  const pool = tradePool.items

  const [prevSettled, boardsSettled, blowSettled, downSettled] = await Promise.allSettled([
    getPrevTradingPool(tradeDate),
    getBoards(),
    getPool(tradeDate, 'zb'),
    getPool(tradeDate, 'dt')
  ])

  let prevPool = []
  let prevTradeDate = null
  if (prevSettled.status === 'fulfilled' && prevSettled.value) {
    prevPool = prevSettled.value.items || []
    prevTradeDate = prevSettled.value.date
  } else {
    warnings.push('上一交易日涨停池读取失败，连续性判断可能不完整')
  }

  let boards = []
  if (boardsSettled.status === 'fulfilled') {
    boards = boardsSettled.value || []
  } else {
    warnings.push('行业板块列表读取失败，资金与热度映射不完整')
  }

  let blowPool = []
  if (blowSettled.status === 'fulfilled') {
    blowPool = blowSettled.value.items || []
  } else {
    warnings.push('炸板池读取失败，封板质量指标不完整')
  }

  let downPool = []
  if (downSettled.status === 'fulfilled') {
    downPool = downSettled.value.items || []
  } else {
    warnings.push('跌停池读取失败')
  }

  /* 弱转强需要昨日炸板 / 跌停池：炸板回封、跌停反包都来自这里 */
  let prevBlowPool = []
  let prevDownPool = []
  if (prevTradeDate) {
    const [pb, pd] = await Promise.allSettled([
      getPool(prevTradeDate, 'zb'),
      getPool(prevTradeDate, 'dt')
    ])
    if (pb.status === 'fulfilled') prevBlowPool = pb.value.items || []
    if (pd.status === 'fulfilled') prevDownPool = pd.value.items || []
    if (pb.status !== 'fulfilled' || pd.status !== 'fulfilled') {
      warnings.push('上一交易日炸板 / 跌停池读取失败，弱转强识别可能不完整')
    }
  }

  const groups = groupBySector(pool)
  const detailTargets = Array.from(groups.entries())
    .filter(([, arr]) => arr.length >= 2)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 10)
  const boardByCode = new Map()
  for (const [name] of detailTargets) {
    const board = matchBoard(name, boards)
    if (board) boardByCode.set(board.code, board)
  }

  const [flowResults, todayFlowResults] = await Promise.all([
    Promise.allSettled(
      Array.from(boardByCode.values()).map(async (board) => {
        const hist = await getFlowHistory(board.code)
        return { code: board.code, snap: boardFlowSnapshot(hist, tradeDate, prevTradeDate) }
      })
    ),
    Promise.allSettled(
      Array.from(boardByCode.values()).map(async (board) => {
        const today = await getTodayFlow(`90.${board.code}`)
        return { code: board.code, today }
      })
    )
  ])

  const todayFlowByCode = new Map()
  for (const result of todayFlowResults) {
    if (result.status === 'fulfilled' && result.value && result.value.today) {
      const { code, today } = result.value
      if (today.date === tradeDate) {
        todayFlowByCode.set(code, today.main)
        recordFlow(code, tradeDate, today.main)
      }
    }
  }
  let todayMissing = 0
  for (const board of boardByCode.values()) {
    const hasDetail = todayFlowByCode.has(board.code)
    const hasCatalog = board.todayFlow != null && board.todayFlow !== 0
    if (!hasDetail && !hasCatalog) todayMissing++
  }
  if (todayMissing) {
    warnings.push(`部分板块当日资金读取失败（${todayMissing} 个）`)
  }

  const flowMap = new Map()
  let historyMissing = 0
  for (const board of boardByCode.values()) {
    const flowResult = flowResults.find(
      (r) => r.status === 'fulfilled' && r.value && r.value.code === board.code
    )
    const snap = flowResult ? flowResult.value.snap : { yesterday: null, history: [] }
    const yesterdayMain = snap.yesterday
      ? snap.yesterday.main
      : storedFlow(board.code, prevTradeDate || '')
    if (yesterdayMain == null) historyMissing++
    const todayMain = todayFlowByCode.has(board.code)
      ? todayFlowByCode.get(board.code)
      : board.todayFlow != null && board.todayFlow !== 0
        ? board.todayFlow
        : null
    if (snap.history && snap.history.length >= 2) {
      const sum = snap.history
        .slice(-5)
        .reduce((acc, row) => acc + (Number.isFinite(row.main) ? row.main : 0), 0)
      if (Number.isFinite(sum)) board.flow5d = sum
    }
    flowMap.set(board.code, {
      todayFlow: todayMain,
      yesterday: yesterdayMain != null ? { main: yesterdayMain } : null,
      history: snap.history
    })
  }
  if (historyMissing) {
    warnings.push(`部分板块资金历史读取失败（${historyMissing} 个，资金关可能无法确认）`)
  }

  const weakCtx = buildWeakContext({
    prevPool,
    prevBlow: prevBlowPool,
    prevDown: prevDownPool
  })
  const weakMap = weakMapFor(pool, weakCtx)
  const sectorData = buildSectors({ pool, prevPool, boards, flowMap, tradeDate, weakMap })
  const focusProxy = sectorData.mainCandidates
    .concat(sectorData.newThemes)
    .filter((s) => s.money.proxy)
  if (focusProxy.length) {
    warnings.push(
      `${focusProxy.map((s) => s.name).join('、')} 未取到昨日资金明细：资金承接按量能 / 封单 / 溢价晋级等证据核对，主力资金一项记未知`
    )
  }

  const MARKET_INDEXES = [{ secid: '1.000001', name: '上证指数' }]
  const indexSecids = MARKET_INDEXES.map((item) => item.secid)

  const leadSecids = []
  const leadSeen = new Set()
  for (const sector of sectorData.mainCandidates.concat(sectorData.newThemes)) {
    const leadCode = sector.board && sector.board.leadCode
    if (leadCode && !leadSeen.has(leadCode)) {
      leadSeen.add(leadCode)
      leadSecids.push(`${/^6/.test(leadCode) ? 1 : 0}.${leadCode}`)
    }
  }
  const allQuoteSecids = Array.from(
    new Set(
      pool
        .concat(prevPool)
        .map((s) => s.secid)
        .filter(Boolean)
        .concat(leadSecids, indexSecids)
    )
  )
  let quoteItems = []
  let quoteAt = 0
  try {
    const quoteResult = await batchQuotes(allQuoteSecids)
    quoteItems = quoteResult.items || []
    quoteAt = quoteResult.at || Date.now()
  } catch (err) {
    warnings.push('个股实时行情读取失败，价格可能使用池内快照')
  }
  const indices = MARKET_INDEXES.map((item) => {
    const q = quoteItems.find((x) => x.secid === item.secid)
    if (!q) return null
    return {
      secid: q.secid,
      code: q.code,
      name: q.name || item.name,
      price: q.price,
      pct: q.pct,
      change: q.change,
      open: q.open,
      high: q.high,
      low: q.low,
      prevClose: q.prevClose,
      amount: q.amount,
      upCount: q.upCount,
      downCount: q.downCount,
      at: quoteAt
    }
  }).filter(Boolean)
  /* 指数与个股都使用 000001 这类代码，qMap 排除指数，避免与平安银行等个股冲突 */
  const qMap = quotesByCode(quoteItems.filter((q) => !indexSecids.includes(q.secid)))

  /* 行情到位后补第 4 项证据（昨日涨停溢价），再定资金承接关 */
  applySectorEvidence(sectorData, { quotesByCode: qMap, prevPool })

  const awaitingToday = !isTodayData && market.live
  const skipPremium = awaitingToday
  const sentiment = buildSentiment({
    pool,
    blowPool,
    downPool,
    prevPool,
    quotesByCode: qMap,
    skipPremium
  })

  let picks = buildPicks({
    sectors: sectorData.mainCandidates.concat(sectorData.newThemes),
    quotesByCode: qMap
  })
  /* 先按基因分重排（弱转强 / 情绪 / 封板 / 画像），再给最终前 8 只补个股资金 */
  picks = enrichPicks(picks, {
    sectors: sectorData.mainCandidates.concat(sectorData.newThemes),
    profile: peekDragonProfile(),
    sentiment
  })
  if (picks.length && market.live) {
    const flowPicks = await Promise.allSettled(
      picks.slice(0, 8).map(async (pick) => {
        const flow = await getTodayFlow(pick.secid)
        if (!flow || flow.date !== tradeDate || flow.main == null) return null
        return { code: pick.code, main: flow.main }
      })
    )
    const flowByPick = new Map()
    for (const result of flowPicks) {
      if (result.status === 'fulfilled' && result.value) {
        flowByPick.set(result.value.code, result.value.main)
      }
    }
    for (const pick of picks) {
      if (flowByPick.has(pick.code)) {
        pick.mainInflow = flowByPick.get(pick.code)
        if (pick.amount > 0) pick.mainPct = Math.round((pick.mainInflow / pick.amount) * 1000) / 10
        if (pick.mainInflow > 0 && !pick.tags.includes('资金抢筹') && (pick.mainPct || 0) >= 8) {
          pick.tags.push('资金抢筹')
        }
      }
    }
  }

  const review = buildReview({
    sentiment,
    pool,
    blowPool,
    downPool,
    sectors: sectorData.all,
    prevPool,
    quotesByCode: qMap
  })

  const readyCount = sectorData.counts.dataReady
  const closeCandidate = sectorData.mainCandidates[0] || sectorData.newThemes[0] || null
  const sentiLead =
    sentiment.score != null ? `情绪 ${sentiment.score} 分是环境分，不等于主线确认；` : ''
  let gate
  if (!readyCount) {
    let detail = `${sentiLead}今天没有板块三关全过，按口诀空仓等待，只观察核心。`
    if (closeCandidate) {
      const passed = closeCandidate.gatesPassed != null
        ? closeCandidate.gatesPassed
        : closeCandidate.checks.filter((c) => c.pass).length
      const failed = closeCandidate.checks.filter((c) => !c.pass).map((c) => c.label)
      const moneyCheck = closeCandidate.checks.find((c) => c.key === 'money')
      const moneyNote =
        moneyCheck && !moneyCheck.pass && moneyCheck.detail
          ? `（${moneyCheck.detail}）`
          : closeCandidate.money && closeCandidate.money.yesterday != null &&
              failed.includes('资金承接（4项）')
            ? `（昨日 ${flowText(closeCandidate.money.yesterday)}）`
            : ''
      detail = `${sentiLead}今天没有板块三关全过；最强「${closeCandidate.name}」过 ${passed}/3 关` +
        (failed.length ? `，差「${failed.join('、')}」${moneyNote}` : '') +
        '，只做核心观察，不追高。'
    }
    gate = { key: 'empty', label: '空仓等待', detail }
  } else if (sentiment.phaseKey === 'ice' || sentiment.phaseKey === 'ebb') {
    gate = {
      key: 'defend',
      label: '降频观察',
      detail: `${readyCount} 个板块数据达标，但情绪处于「${sentiment.phase.label}」，只观察核心，不追一致。`
    }
  } else {
    gate = {
      key: 'ready',
      label: '待催化确认',
      detail: `${readyCount} 个板块数据达标，核验政策 / 产业 / 事件催化后，只做最强核心。`
    }
  }
  sentiment.gate = gate
  gate.provisional = !!market.live
  if (gate.provisional) {
    gate.note = '盘中口径：涨停池、晋级率与板块家数会随封板数变化，14:30 后仍成立才算定稿。'
  }
  sentiment.dataGate = {
    readyCount,
    candidateCount: sectorData.counts.mainCandidates,
    totalSectors: sectorData.counts.sectors
  }

  /* 复盘作战室：今日短线拆解、前排过滤、晋级估算与出手纪律 */
  review.plan = buildReviewPlan({
    sentiment,
    gate,
    pool,
    sectors: sectorData.all,
    quotesByCode: qMap
  })

  /* 主线种子雷达：链级聚类 + 近 20 日广度事件研究 + 龙一/伴生/补涨角色 */
  let mainline = null
  try {
    mainline = buildMainline({
      pool,
      prevPool,
      tradeDate,
      prevTradeDate,
      sectors: sectorData.all,
      calibration: peekPromotionCalibration()
    })
    if (mainline) {
      mainline.provisional = !!market.live
      if (mainline.provisional) {
        mainline.note = '盘中口径：涨停家数与封板质量会随封板变化，收盘后定稿。'
      }
    }
  } catch (err) {
    warnings.push(`主线种子雷达计算失败：${err.message}`)
  }

  if (warnings.length) sentiment.warnings = warnings
  sentiment.incomplete = warnings.some((w) => w.includes('炸板') || w.includes('行情'))

  const watchSecids = Array.from(
    new Set(
      picks
        .map((p) => p.secid)
        .concat(
          sectorData.mainCandidates
            .slice(0, 3)
            .map((s) => (s.board ? `90.${s.board.code}` : null))
            .filter(Boolean)
        )
        .filter(Boolean)
    )
  )

  const dataMode = isTodayData ? (market.live ? 'live' : 'review') : 'review'
  const snapshotLabel = isTodayData
    ? market.label
    : ['preopen', 'auction', 'waiting'].includes(market.key)
      ? '盘前'
      : '最近交易日'

  const generatedAt = new Date().toISOString()
  const dashboard = {
    ok: true,
    generatedAt,
    serverTime: hhmm(now),
    dataMode,
    isTodayData,
    awaitingToday,
    tradeDate,
    tradeDateLabel: weekLabel(tradeDate),
    tradeDateDashed: `${tradeDate.slice(0, 4)}-${tradeDate.slice(4, 6)}-${tradeDate.slice(6, 8)}`,
    prevTradeDate,
    prevTradeDateLabel: prevTradeDate ? weekLabel(prevTradeDate) : null,
    market: { ...market, snapshotLabel },
    indices,
    sentiment,
    gate,
    sectors: {
      mainCandidates: sectorData.mainCandidates,
      newThemes: sectorData.newThemes,
      fading: sectorData.fading,
      counts: sectorData.counts,
      all: sectorData.all
    },
    /* 上一交易日的涨停 / 炸板 / 跌停快照：竞价页据此识别弱转强，不再重复请求 */
    prevContext: prevTradeDate
      ? {
          date: prevTradeDate,
          zt: poolBrief(prevPool),
          blow: poolBrief(prevBlowPool),
          down: poolBrief(prevDownPool)
        }
      : null,
    picks,
    review,
    mainline,
    watchSecids,
    warnings,
    source: {
      name: '东方财富公开行情接口',
      note: '行情可能存在延迟；仅用于个人研究，不构成投资建议。'
    }
  }

  /* 首页直接带一份隔夜摘要：严格候选为空时也展示最强观察池与原因 */
  try {
    const overnight = buildOvernight({ dashboard, profile: peekDragonProfile(), now })
    const trim = (item) => ({
      code: item.code,
      name: item.name,
      sector: item.sector,
      roleLabel: item.roleLabel,
      lbc: item.lbc,
      close: item.close,
      limitUp: item.limitUp,
      limitRatio: item.limitRatio,
      boardRule: item.boardRule,
      firstSealLabel: item.firstSealLabel || '--:--',
      score: item.score,
      prepScore: item.prepScore,
      basePrep: item.basePrep,
      geneScore: item.geneScore,
      sectorHeat: item.sectorHeat != null ? item.sectorHeat : null,
      weakLabel: item.weakLabel || '',
      coreLabel: item.coreLabel || '',
      coreAdjust: item.coreAdjust || 0,
      coreWhy: item.coreWhy || '',
      nodeLabel: item.nodeLabel || '',
      nodeScore: item.nodeScore != null ? item.nodeScore : null,
      nodeTone: item.nodeTone || '',
      nodeWhy: item.nodeWhy && item.nodeWhy.length ? item.nodeWhy[0] : '',
      sentimentFit: item.sentimentFit != null ? item.sentimentFit : null,
      capFit: item.capFit != null ? item.capFit : null,
      heightFit: item.heightFit != null ? item.heightFit : null,
      marketMax: item.marketMax != null ? item.marketMax : null,
      floatCap: item.floatCap != null ? item.floatCap : null,
      fromCoreScan: !!item.fromCoreScan,
      acceptable: !!item.acceptable,
      observation: !!item.observation,
      tradableBoard: item.tradableBoard !== false,
      triggerProfile: item.triggerProfile || '',
      triggerCheck: item.triggerCheck || null,
      triggerVeto: !!item.triggerVeto,
      why: (item.why || item.reasons || []).slice(0, 4),
      risks: (item.risks || []).slice(0, 2),
      tags: (item.tags || []).slice(0, 4),
      recommendAt: item.recommendAt || '',
      recommendTime: item.recommendTime || ''
    })
    dashboard.overnightBrief = {
      status: overnight.status,
      statusLabel: overnight.statusLabel,
      reason: overnight.reason,
      mode: overnight.mode,
      dataReady: overnight.dataReady,
      topN: overnight.topN || 3,
      plan: overnight.plan || null,
      recommendations: (overnight.recommendations || []).slice(0, overnight.topN || 3).map(trim),
      preparation: (overnight.preparation || []).slice(0, 5).map(trim),
      watchlist: (overnight.watchlist || []).slice(0, 8).map(trim),
      t1Watch: (overnight.t1Watch || []).slice(0, 5).map(trim),
      t1Candidates: overnight.t1Candidates || 0,
      t1Note: overnight.t1Note || '',
      triggerVetoed: (overnight.triggerVetoed || []).slice(0, 5),
      nodeBoard: overnight.nodeBoard || null,
      updatedAt: overnight.generatedAt
    }
  } catch (err) {
    dashboard.overnightBrief = null
    warnings.push(`隔夜计划生成失败：${err.message}`)
  }

  /* 尾盘超预期只读当天留痕：收盘后复盘用，不拿收盘价倒推 14:30 的信号 */
  try {
    const tail = tailBoardFromSnapshot(dashboard.tradeDate, market)
    const trimTail = (item) => ({
      rank: item.rank,
      code: item.code,
      name: item.name,
      sector: item.sector,
      sectorKey: item.sectorKey,
      sectorHeat: item.sectorHeat,
      sectorReady: !!item.sectorReady,
      sectorTodayCount: item.sectorTodayCount,
      sectorSealCount: item.sectorSealCount,
      lbc: item.lbc,
      price: item.price,
      pct: item.pct,
      open: item.open,
      openPct: item.openPct,
      gainFromOpen: item.gainFromOpen,
      openLabel: item.openLabel || '',
      limitUp: item.limitUp,
      limitRatio: item.limitRatio,
      boardRule: item.boardRule,
      gapToLimit: item.gapToLimit,
      closeStrength: item.closeStrength,
      amount: item.amount,
      volRatio: item.volRatio,
      turnover: item.turnover,
      floatCap: item.floatCap,
      geneScore: item.geneScore,
      nodeLabel: item.nodeLabel || '',
      nodeScore: item.nodeScore == null ? null : item.nodeScore,
      nuclearLevel: item.nuclearLevel || 'low',
      nuclearShort: item.nuclearShort || '',
      score: item.score,
      expectationScore: item.expectationScore,
      statusLabel: item.statusLabel || '尾盘超预期 · 中低位未涨停',
      recommendTime: item.recommendTime || '',
      lastSeenTime: item.lastSeenTime || '',
      tags: (item.tags || []).slice(0, 6),
      reasons: (item.reasons || []).slice(0, 4),
      risks: (item.risks || []).slice(0, 4),
      plan: (item.plan || []).slice(0, 4)
    })
    dashboard.tailBrief = {
      status: tail.status,
      statusLabel: tail.statusLabel,
      reason: tail.reason,
      ledger: tail.ledger || null,
      window: tail.window,
      active: !!tail.active,
      mode: tail.mode,
      updatedAt: tail.updatedAt,
      universe: tail.universe || 0,
      counts: (tail.counts || []).slice(0, 6),
      nearMiss: (tail.nearMiss || []).slice(0, 3),
      items: (tail.items || []).slice(0, 3).map(trimTail)
    }
  } catch (err) {
    dashboard.tailBrief = null
    warnings.push(`尾盘留痕读取失败：${err.message}`)
  }

  lastGood = dashboard
  lastGoodAt = Date.now()
  persistCache(dashboard)
  try {
    recordRecommendations(dashboard)
  } catch (err) {
    warnings.push(`推荐台账记录失败：${err.message}`)
  }
  setTimeout(() => warmDragonProfile(tradeDate), 3000)
  return dashboard
}

async function getDashboard({ force = false } = {}) {
  loadDiskCache()
  const now = Date.now()
  if (!force && lastGood && now - lastGoodAt < DASHBOARD_TTL) {
    return { ...lastGood, cacheAge: Math.round((now - lastGoodAt) / 1000) }
  }
  if (building) return building
  building = (async () => {
    try {
      return await buildDashboard()
    } catch (err) {
      if (lastGood) {
        const age = Math.max(0, Math.round((now - lastGoodAt) / 1000))
        return {
          ...lastGood,
          dataMode: 'stale',
          staleAge: age,
          staleReason: err.message,
          warnings: Array.from(new Set([...(lastGood.warnings || []), `实时重建失败：${err.message}`]))
        }
      }
      throw err
    } finally {
      building = null
    }
  })()
  return building
}

/* 竞价 / 盘中扫描成本高，页面与实时预警共用一份短缓存，避免重复扫描 */
const AUCTION_SHARED_TTL = 1500
let auctionCacheData = null
let auctionCacheAt = 0
let auctionCachePromise = null

async function getSharedAuction() {
  const now = Date.now()
  if (auctionCacheData && now - auctionCacheAt < AUCTION_SHARED_TTL) {
    return auctionCacheData
  }
  if (auctionCachePromise) return auctionCachePromise
  auctionCachePromise = (async () => {
    const dashboard = await getDashboard()
    const data = await buildAuction({ dashboard, profile: peekDragonProfile() })
    auctionCacheData = data
    auctionCacheAt = Date.now()
    return data
  })()
  try {
    return await auctionCachePromise
  } finally {
    auctionCachePromise = null
  }
}

/* 打板页 / 首页入口共用同一份短缓存，避免入口轮询和打板页轮询重复抓行情。
   竞价与 9:25 定稿同步期（auction / waiting）盘口变化最快：共享缓存压到 500ms，配合前端约 1 秒轮询；
   其余时段保持 1.5 秒 */
const DABAN_SHARED_TTL = 1500
const DABAN_AUCTION_TTL = 500
let dabanCacheData = null
let dabanCacheAt = 0
let dabanCachePromise = null

function dabanSharedTtl() {
  const key = marketStatus().key
  return key === 'auction' || key === 'waiting' ? DABAN_AUCTION_TTL : DABAN_SHARED_TTL
}

async function getSharedDaban() {
  const now = Date.now()
  if (dabanCacheData && now - dabanCacheAt < dabanSharedTtl()) return dabanCacheData
  if (dabanCachePromise) return dabanCachePromise
  dabanCachePromise = (async () => {
    /* 看板只提供板块 / 候选等元信息，不阻塞竞价刷新：手里已有最近一份看板就直接用，
       同时在后台触发看板重建；只有冷启动（磁盘缓存也没有）才等待看板 */
    loadDiskCache()
    let dashboard = lastGood
    if (!dashboard) {
      dashboard = await getDashboard().catch(() => null)
    } else if (now - lastGoodAt >= DASHBOARD_TTL) {
      getDashboard().catch(() => {})
    }
    const data = await buildDaban({ dashboard })
    dabanCacheData = data
    dabanCacheAt = Date.now()
    return data
  })()
  try {
    return await dabanCachePromise
  } finally {
    dabanCachePromise = null
  }
}

/* 竞价页「板块雷达」（板块抢筹榜 + 题材库）：竞价与盘中变化快，共享缓存 0.9–1.5 秒；
   盘前 / 午间 / 收盘后板块数据基本不动，缓存拉长到 15–30 秒；交易阶段切换立即失效重建 */
const RADAR_TTL = { auction: 900, waiting: 900, morning: 1500, afternoon: 1500, lunch: 15000, preopen: 15000, closed: 30000 }
let radarCacheData = null
let radarCacheAt = 0
let radarCacheKey = ''
let radarCachePromise = null

async function getSharedSectorRadar() {
  const now = Date.now()
  const market = marketStatus()
  const key = market.key
  const ttl = RADAR_TTL[key] != null ? RADAR_TTL[key] : 1500
  if (radarCacheData && radarCacheKey === key && now - radarCacheAt < ttl) return radarCacheData
  if (radarCachePromise) return radarCachePromise
  radarCachePromise = (async () => {
    loadDiskCache()
    let dashboard = lastGood
    if (!dashboard) dashboard = await getDashboard().catch(() => null)
    const data = await buildSectorRadar({ dashboard })
    radarCacheData = data
    radarCacheAt = Date.now()
    radarCacheKey = key
    return data
  })()
  try {
    return await radarCachePromise
  } finally {
    radarCachePromise = null
  }
}

/* 9:30 后竞价视角切到盘中：板块溢出只回放当日 9:25 定稿快照，不新增、不弹窗 */
let spillSnapshotCache = { date: '', payload: null }
function readSpillFinalSnapshot(tradeDate) {
  if (!tradeDate) return null
  if (spillSnapshotCache.date === tradeDate) return spillSnapshotCache.payload
  let payload = null
  try {
    const dir = path.join(CACHE_DIR, 'auction-snapshots')
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith(`${tradeDate}-`) && f.endsWith('.json'))
      .sort()
      .reverse()
    for (const file of files) {
      try {
        const snap = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
        if (
          snap &&
          snap.stage &&
          snap.stage.key === 'final' &&
          snap.spillMeta &&
          Array.isArray(snap.spillBoard)
        ) {
          payload = {
            board: snap.spillBoard,
            meta: snap.spillMeta,
            analysis:
              snap.auctionAnalysis && snap.auctionAnalysis.ready
                ? snap.auctionAnalysis
                : null,
            capturedAt: snap.capturedAt || null,
            time: file.slice(tradeDate.length + 1, tradeDate.length + 5)
          }
          break
        }
      } catch (err) {
        /* 跳过损坏快照 */
      }
    }
  } catch (err) {
    payload = null
  }
  if (payload) spillSnapshotCache = { date: tradeDate, payload }
  return payload
}

/* 首页「早盘竞价结果」：9:15–9:30 用共享竞价的实时分析；其余时段只回放当日 9:25 定稿快照，
 * 快照缺失或旧版没记录竞价异动就明说，不事后补算，也不拿盘中数据冒充竞价 */
function lastTradingStamp(now, back = 0) {
  let stamp = dateStamp(now)
  if (back) stamp = addDays(stamp, -back)
  while (isWeekend(stamp)) stamp = addDays(stamp, -1)
  return stamp
}

async function resolveAuctionBrief() {
  const now = beijingNow()
  const market = marketStatus(now)
  const key = market.key
  if (key === 'auction' || key === 'waiting') {
    const au = await getSharedAuction()
    const analysis =
      au && au.auctionAnalysis
        ? au.auctionAnalysis
        : auctionAnalysisIdle(key === 'auction' ? 'locked' : 'final')
    const tradeDate = (au && au.tradeDate) || lastTradingStamp(now)
    return {
      marketKey: key,
      tradeDate,
      tradeDateLabel: (au && au.tradeDateLabel) || weekLabel(tradeDate),
      brief: buildAuctionBrief(analysis)
    }
  }
  /* 盘前回放上一交易日；盘中 / 午间 / 盘后看当日（周末回退到周五） */
  const tradeDate = key === 'preopen' ? lastTradingStamp(now, 1) : lastTradingStamp(now)
  const dateLabel = weekLabel(tradeDate)
  const intraday = key === 'morning' || key === 'afternoon' || key === 'lunch'
  const snap = readSpillFinalSnapshot(tradeDate)
  if (snap && snap.analysis) {
    const replayed = replayAuctionAnalysis(snap.analysis, {
      hh: '9:25',
      intraday,
      frozen: key === 'lunch',
      dateLabel,
      preopen: key === 'preopen'
    })
    if (replayed) {
      return {
        marketKey: key,
        tradeDate,
        tradeDateLabel: dateLabel,
        brief: buildAuctionBrief(replayed)
      }
    }
  }
  let idle
  if (key === 'preopen') {
    idle = auctionAnalysisIdle(
      'preopen',
      snap
        ? '竞价还没开始：上一交易日的 9:25 定稿快照未记录竞价异动，不事后补算；今日 9:20 锁单后开始统计。'
        : '竞价还没开始：9:20 锁单后统计当日竞价异动，9:25 定稿后落快照；上一交易日没有可回放的 9:25 定稿快照。'
    )
  } else if (intraday) {
    idle = auctionAnalysisIdle(
      'intraday',
      snap
        ? '当日 9:25 定稿快照未记录竞价异动（旧版快照），不事后补算；下一交易日 9:20 起自动生成。'
        : '当日 9:25 定稿快照缺失，不事后补算；下一交易日 9:20 起自动生成。'
    )
  } else {
    idle = auctionAnalysisIdle(
      'off',
      snap
        ? `${dateLabel} 的 9:25 定稿快照未记录竞价异动（旧版快照），不事后补算；下一交易日 9:20 锁单后自动生成。`
        : `${dateLabel} 没有可回放的 9:25 定稿快照：不事后补算；下一交易日 9:20 锁单后开始统计。`
    )
  }
  return { marketKey: key, tradeDate, tradeDateLabel: dateLabel, brief: buildAuctionBrief(idle) }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Content-Length': Buffer.byteLength(body)
  })
  res.end(body)
}

function serveStatic(req, res, pathname) {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) {
    sendJson(res, 503, {
      ok: false,
      error: '前端尚未构建。开发请访问 Vite 5173，或先运行 npm run build。'
    })
    return
  }
  const rel = pathname === '/' ? '/index.html' : pathname
  const target = path.resolve(DIST, '.' + rel)
  if (!target.startsWith(DIST)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' })
    return
  }
  let file = target
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(DIST, 'index.html')
  }
  const ext = path.extname(file).toLowerCase()
  const isHashed = /\/assets\//.test(file)
  try {
    const buf = fs.readFileSync(file)
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': isHashed ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Content-Length': buf.length
    })
    res.end(buf)
  } catch (err) {
    sendJson(res, 404, { ok: false, error: 'not found' })
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  const pathname = decodeURIComponent(url.pathname)

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    })
    res.end()
    return
  }

  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: 'method not allowed' })
    return
  }

  try {
    if (pathname === '/api/dashboard') {
      const force = url.searchParams.get('refresh') === '1'
      const data = await getDashboard({ force })
      sendJson(res, 200, data)
      return
    }

    if (pathname === '/api/quotes') {
      const secids = String(url.searchParams.get('secids') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 80)
      if (!secids.length) {
        sendJson(res, 400, { ok: false, error: 'secids required' })
        return
      }
      const seal = url.searchParams.get('seal') === '1'
      const result = await batchQuotes(secids, { seal })
      sendJson(res, 200, {
        ok: true,
        at: result.at,
        stale: !!result.stale,
        serverTime: hhmm(beijingNow()),
        quotes: result.items
      })
      return
    }

    if (pathname === '/api/trend') {
      const secid = String(url.searchParams.get('secid') || '')
      if (!/^\d\.(\d{6}|BK\d{4})$/.test(secid)) {
        sendJson(res, 400, { ok: false, error: 'invalid secid' })
        return
      }
      const compare = url.searchParams.get('compare') === '1'
      const data = await getTrends(secid, { compare })
      sendJson(res, 200, { ok: true, data, at: Date.now() })
      return
    }

    /* 推荐 / 强势卡片上的迷你分时：批量取压缩后的价格+均价序列，单只 15 秒缓存 */
    if (pathname === '/api/mini-trends') {
      const secids = Array.from(
        new Set(
          String(url.searchParams.get('secids') || '')
            .split(',')
            .map((s) => s.trim())
            .filter((s) => /^\d\.\d{6}$/.test(s))
        )
      ).slice(0, 24)
      if (!secids.length) {
        sendJson(res, 400, { ok: false, error: 'secids required' })
        return
      }
      const market = marketStatus()
      const now = beijingNow()
      let tradeDate = dateStamp(now)
      while (isWeekend(tradeDate)) tradeDate = addDays(tradeDate, -1)
      const items = await getMiniTrends(secids)
      sendJson(res, 200, {
        ok: true,
        at: Date.now(),
        serverTime: hhmm(now),
        tradeDate,
        live: !!market.live,
        marketKey: market.key,
        items
      })
      return
    }

    if (pathname === '/api/auction') {
      const data = await getSharedAuction()
      let payload = data
      if (data) {
        const isLiveIntraday = !!(data.active && data.intraday)
        const needSpillReplay =
          isLiveIntraday && !(Array.isArray(data.spillBoard) && data.spillBoard.length)
        /* 竞价页的早盘竞价异动：竞价阶段用实时统计；盘中与盘后只回放 9:25 定稿快照，缺失就明说，不事后补算 */
        const needAnalysisReplay = isLiveIntraday || !data.active
        if (needSpillReplay || needAnalysisReplay) {
          const snap = readSpillFinalSnapshot(data.tradeDate)
          const hh = snap && snap.time ? `${snap.time.slice(0, 2)}:${snap.time.slice(2)}` : '9:25'
          if (snap && needSpillReplay) {
            payload = {
              ...payload,
              spillBoard: snap.board,
              spillMeta: {
                ...snap.meta,
                ready: false,
                snapshot: true,
                note: `${hh} 定稿快照，盘中只跟踪失效、不再新增：9:30 后跌破竞价价、或板块核心炸板，按失效处理。`
              }
            }
          }
          if (needAnalysisReplay) {
            const replayed =
              snap && snap.analysis
                ? replayAuctionAnalysis(snap.analysis, {
                    hh: '9:25',
                    intraday: isLiveIntraday,
                    frozen: !!(data.stage && data.stage.frozen),
                    dateLabel: data.tradeDateLabel || data.tradeDate || '上一交易日',
                    preopen: !!(data.market && data.market.key === 'preopen')
                  })
                : null
            if (replayed) {
              payload = { ...payload, auctionAnalysis: replayed }
            } else if (isLiveIntraday) {
              payload = {
                ...payload,
                auctionAnalysis: auctionAnalysisIdle(
                  'intraday',
                  snap
                    ? `${hh} 定稿快照未记录竞价异动（旧版快照），不事后补算；下一交易日 9:20 起自动生成。`
                    : '当日 9:25 定稿快照缺失，不事后补算；下一交易日 9:20 起自动生成。'
                )
              }
            }
          }
        }
      }
      sendJson(res, 200, payload)
      return
    }

    /* 首页「早盘竞价结果」摘要：只含竞价异动结论与方向封单榜，避免首页拉整份竞价页数据 */
    if (pathname === '/api/auction-brief') {
      const resolved = await resolveAuctionBrief()
      sendJson(res, 200, {
        ok: true,
        at: Date.now(),
        serverTime: hhmm(beijingNow()),
        marketKey: resolved.marketKey,
        tradeDate: resolved.tradeDate,
        tradeDateLabel: resolved.tradeDateLabel,
        brief: resolved.brief
      })
      return
    }

    /* 打板页：竞价封单（9:15–9:25 实时 / 9:25 定稿快照回放）、即将涨停（盘后=炸板池）、风向标、涨停池 */
    if (pathname === '/api/daban') {
      try {
        const data = await getSharedDaban()
        const base = {
          ok: true,
          at: Date.now(),
          serverTime: hhmm(beijingNow()),
          market: data.market,
          tradeDate: data.tradeDate,
          tradeDateLabel: data.tradeDateLabel,
          weekend: data.weekend,
          scanOk: data.scanOk,
          labels: data.labels,
          states: data.states,
          counts: data.counts,
          entry: data.entry
        }
        if (url.searchParams.get('entry') === '1') {
          sendJson(res, 200, base)
        } else {
          sendJson(res, 200, { ...base, tabs: data.tabs })
        }
      } catch (err) {
        sendJson(res, 200, {
          ok: false,
          error: `打板数据生成失败：${(err && err.message) || '未知错误'}`
        })
      }
      return
    }

    /* 个股标签：所属概念（细分，东财 f103）+ 省份（东财 f102 地域板块）；只用于展示，不参与评分 */
    if (pathname === '/api/stock-tags') {
      const codes = String(url.searchParams.get('codes') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 400)
      if (!codes.length) {
        sendJson(res, 200, { ok: true, count: 0, tags: {} })
        return
      }
      try {
        const tags = await getStockTags(codes)
        sendJson(res, 200, { ok: true, count: Object.keys(tags).length, tags })
      } catch (err) {
        sendJson(res, 200, { ok: false, error: `个股标签：${(err && err.message) || '未知错误'}` })
      }
      return
    }

    /* 竞价页「板块雷达」：板块抢筹榜（题材 / 行业，自算强度）+ 题材库；?t=HH:mm 回放当日已记录的分钟采样 */
    if (pathname === '/api/sector-radar') {
      const replayT = url.searchParams.get('t')
      try {
        if (replayT) {
          sendJson(res, 200, readRadarReplay(replayT))
        } else {
          sendJson(res, 200, await getSharedSectorRadar())
        }
      } catch (err) {
        sendJson(res, 200, { ok: false, error: `板块雷达：${(err && err.message) || '未知错误'}` })
      }
      return
    }

    if (pathname === '/api/alerts') {
      const auction = await getSharedAuction()
      sendJson(res, 200, buildAuctionAlerts(auction))
      return
    }

    /* 只读留痕：页面没轮询 / 午间冻结 / 事后复诊时，仍能回答“为什么没弹” */
    if (pathname === '/api/alert-diagnostics') {
      const readCache = (file) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(CACHE_DIR, file), 'utf8'))
        } catch (err) {
          return null
        }
      }
      const market = marketStatus()
      const tailSnap = readCache('tail-board.json')
      sendJson(res, 200, {
        ok: true,
        generatedAt: new Date().toISOString(),
        market,
        diagnostics: readCache('alert-diagnostics.json'),
        polls: readCache('alert-polls.json'),
        tail: tailSnap && tailSnap.tradeDate ? tailBoardFromSnapshot(tailSnap.tradeDate, market) : null
      })
      return
    }

    if (pathname === '/api/rec-audit') {
      const days = Math.max(3, Math.min(20, Number(url.searchParams.get('days')) || 10))
      const force = url.searchParams.get('refresh') === '1'
      const data = await getRecAudit({ days, force })
      sendJson(res, 200, data)
      return
    }

    if (pathname === '/api/overnight') {
      const dashboard = await getDashboard()
      const data = buildOvernight({ dashboard, profile: peekDragonProfile() })
      sendJson(res, 200, data)
      return
    }

    if (pathname === '/api/dragon-profile') {
      const force = url.searchParams.get('refresh') === '1'
      const days = Math.max(10, Math.min(60, Number(url.searchParams.get('days')) || 30))
      const latestDate = lastGood ? lastGood.tradeDate : null
      const task = getDragonProfile({ days, force, latestDate }).catch((err) => {
        console.error('[profile]', err && err.message)
        return null
      })
      const quick = await Promise.race([task, sleep(1600).then(() => null)])
      const profile = quick || peekDragonProfile()
      if (profile) {
        const { rawSamples, ...publicProfile } = profile
        sendJson(res, 200, { ...publicProfile, building: !quick })
      } else {
        sendJson(res, 200, {
          ok: true,
          building: true,
          pending: true,
          message: '正在建立老龙头样本画像，首次约需 10–40 秒，稍后会随行情自动补齐。'
        })
      }
      return
    }

    if (pathname === '/api/calibration') {
      const force = url.searchParams.get('refresh') === '1'
      const task = ensurePromotionCalibration({ force }).catch((err) => {
        console.error('[calibration]', err && err.message)
        return null
      })
      const quick = await Promise.race([task, sleep(1400).then(() => null)])
      const cal = quick || peekPromotionCalibration()
      if (cal) {
        sendJson(res, 200, { ...publicCalibration(cal), building: !quick })
      } else {
        sendJson(res, 200, {
          ok: true,
          building: true,
          pending: true,
          message:
            '正在用近期涨停池做走样本外校准，首次约需 5–20 秒；样本不足时不会启用模型。'
        })
      }
      return
    }

    if (pathname === '/api/health') {
      const profile = peekDragonProfile()
      const calibration = peekPromotionCalibration()
      sendJson(res, 200, {
        ok: true,
        time: new Date().toISOString(),
        beijingTime: hhmm(beijingNow()),
        dashboardReady: !!lastGood,
        dashboardAge: lastGoodAt ? Math.round((Date.now() - lastGoodAt) / 1000) : null,
        dashboardDate: lastGood ? lastGood.tradeDate : null,
        calibration: calibration
          ? {
              builtAt: calibration.builtAt,
              days: calibration.days,
              samples: calibration.samples,
              enabled: !!(calibration.model && calibration.model.enabled),
              blendWeight:
                calibration.model && calibration.model.blendWeight != null
                  ? calibration.model.blendWeight
                  : 0,
              auc:
                calibration.model &&
                calibration.model.metrics &&
                calibration.model.metrics.auc != null
                  ? calibration.model.metrics.auc
                  : null
            }
          : null,
        dragonProfile: profile
          ? {
              latestDate: profile.latestDate,
              builtAt: profile.builtAt,
              samples: profile.samples,
              samplesCount: profile.samples,
              stale: !!profile.stale
            }
          : null
      })
      return
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { ok: false, error: 'api not found' })
      return
    }

    serveStatic(req, res, pathname)
  } catch (err) {
    console.error('[api]', err && err.message)
    sendJson(res, 502, { ok: false, error: err.message || 'upstream error' })
  }
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[龙脉] API + H5 服务已启动: http://127.0.0.1:${PORT}`)
  console.log(`[龙脉] 开发模式请另开终端执行 npm run dev (Vite 5173 代理 /api)`)
  setTimeout(() => {
    ensurePromotionCalibration().catch((err) =>
      console.error('[calibration]', err && err.message)
    )
  }, 4000)
  /* 个股标签（概念 / 省份）索引预热：先读磁盘缓存，没有或过期再拉一次东财公开列表 */
  setTimeout(() => {
    getStockTagIndex().catch((err) => console.error('[stock-tags]', err && err.message))
  }, 2500)
  setInterval(() => {
    ensurePromotionCalibration().catch(() => null)
  }, 1000 * 60 * 60 * 3)
  /* 竞价窗口每分钟留一份快照：即使页面没开，盘后也能回答“为什么没弹” */
  let lastAuctionSnapshotKey = ''
  const snapshotAuctionWindow = async () => {
    const market = marketStatus()
    if (!['auction', 'waiting'].includes(market.key)) return
    const bj = beijingNow()
    const key = `${dateStamp(bj)}-${hhmm(bj).slice(0, 5).replace(':', '')}`
    if (lastAuctionSnapshotKey === key) return
    lastAuctionSnapshotKey = key
    try {
      const auction = await getSharedAuction()
      const dir = path.join(CACHE_DIR, 'auction-snapshots')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(
        path.join(dir, `${key}.json`),
        JSON.stringify(
          {
            capturedAt: new Date().toISOString(),
            date: auction.tradeDate,
            stage: auction.stage,
            boardReady: auction.alertBoardReady,
            alertBoard: auction.alertBoard,
            reversalBoard: auction.reversalBoard,
            spillBoard: auction.spillBoard,
            spillMeta: auction.spillMeta,
            auctionAnalysis: auction.auctionAnalysis || null,
            alertFunnel: auction.alertFunnel,
            candidates: (auction.candidates || []).slice(0, 8).map((x) => ({
              code: x.code,
              name: x.name,
              pct: x.pct,
              status: x.status,
              score: x.score,
              geneScore: x.geneScore,
              amount: x.amount,
              amountRatio: x.amountRatio,
              sector: x.sector,
              sectorReady: x.sectorReady,
              sectorTodayCount: x.sectorTodayCount,
              nuclearLevel: x.nuclearLevel
            }))
          },
          null,
          2
        ),
        'utf8'
      )
    } catch (err) {
      console.error('[auction-snapshot]', err && err.message)
    }
  }
  setInterval(snapshotAuctionWindow, 15000)

  /* 打板「竞价封单」取样：9:15–9:30 约 1 秒一次（复用 /api/daban 同一份共享构建，不重复抓行情），
     9:20 后与 9:25 定稿累计当日“最大竞价封单”并落 9:25 定稿快照（含最大 / 竞价额 / 总市值）；页面没开也会记录。
     带重入保护，单轮失败不连累下一轮 */
  let dabanTickBusy = false
  setInterval(async () => {
    if (dabanTickBusy) return
    const market = marketStatus()
    if (!['auction', 'waiting'].includes(market.key)) return
    dabanTickBusy = true
    try {
      const data = await getSharedDaban().catch(() => null)
      if (data) await recordDabanTick({ data })
    } catch (err) {
      console.error('[daban-tick]', err && err.message)
    } finally {
      dabanTickBusy = false
    }
  }, 1000)

  /* 板块雷达每分钟采样：09:30–11:30 / 13:00–15:05 每 20 秒推进一次共享构建（每满一分钟落一条样本），
     页面没开也会记录；回放只认这些记录，缺失的时间点不事后补算 */
  let radarTickBusy = false
  setInterval(async () => {
    if (radarTickBusy) return
    const bj = beijingNow()
    if (isWeekend(bj)) return
    const market = marketStatus(bj)
    if (!['morning', 'afternoon', 'closed'].includes(market.key)) return
    const mins = bj.getHours() * 60 + bj.getMinutes()
    const inWin = (mins >= 570 && mins <= 690) || (mins >= 780 && mins <= 905)
    if (!inWin) return
    radarTickBusy = true
    try {
      await getSharedSectorRadar()
    } catch (err) {
      console.error('[sector-radar]', err && err.message)
    } finally {
      radarTickBusy = false
    }
  }, 20000)

  /* 收盘后自动重建一次看板：即使没人打开页面，也用最终收盘价把推荐台账定稿 */
  let lastCloseFinalizeKey = ''
  setInterval(async () => {
    const bj = beijingNow()
    const mins = bj.getHours() * 60 + bj.getMinutes()
    if (mins < 15 * 60 + 3) return
    const key = dateStamp(bj)
    if (lastCloseFinalizeKey === key) return
    lastCloseFinalizeKey = key
    try {
      await getDashboard({ force: true })
      console.log(`[rec-ledger] ${key} 收盘定稿完成`)
      /* 顺带预建明天的反包观察池；页面没开也能备好 */
      await ensureReversalWatch(key, bj)
    } catch (err) {
      console.error('[rec-ledger] 收盘定稿失败', err && err.message)
    }
  }, 60000)
})

process.on('SIGINT', () => {
  try {
    flushRadar()
  } catch (err) {
    /* ignore */
  }
  server.close(() => process.exit(0))
})
process.on('SIGTERM', () => {
  try {
    flushRadar()
  } catch (err) {
    /* ignore */
  }
  server.close(() => process.exit(0))
})