'use strict'

/**
 * 打板模块（观察层）：参考开盘啦「打板」页的四栏结构，用公开行情做诚实口径版本。
 *
 *   竞价     涨停价 × 买一量，只认买一贴在涨停价的个股。
 *            9:15–9:25 集合竞价的买一是虚拟撮合队列（9:20 前可撤单），9:25–9:30 才是定稿后的未成交买一；
 *            9:30 后只回放当日 9:25 定稿快照，缺失就明说「未记录、不事后补算」。
 *            公开行情拿不到开盘啦「涨停委买额」里的逐价委托明细（未在涨停价成交的那部分涨停价买单），
 *            本模块不冒充那个数。
 *            竞价栏下方另有「竞价弱转强」排序（tabs.auction.weak）：只在 9:25 集合竞价定稿后出榜。
 *            9:15–9:25 只记录路径（试撮 / 锁单）不出榜；9:25 定稿后入榜要同时满足：
 *            定稿弱转强（路径最低 ≤ -1%、定稿 ≥ +2%、拉升 ≥ 3 点）+ 防闪刺（9:20 后最高到定稿回落 ≤ 1 点，
 *            站上 +2% 已连续 ≥ 30 秒 / ≥ 3 次采样）+ 资金合理（竞价额 ≥ 500 万，竞价换手 0.15%–5%）。
 *            竞价阶段把全部路径股并入行情采样（约 1 秒一帧），9:25 定稿那一帧（quotePhase='auction-final'）
 *            写入 finalPct / finalAmount / finalTurnover；旧路径没有定稿记录就明说，不补算。
 *            盘后只回放路径文件里记下的 9:25 定稿结果，没记录就空着不补算。
 *   即将涨停 盘中距涨停 ≤2% 且尚未封板的贴板股；收盘后改看今日炸板池（曾涨停未封住）。
 *   风向标   上一交易日 2 板以上高标今日表现：竞价涨幅（开盘价 vs 昨收，9:25 定稿价就是开盘价）、
 *            现价、晋级（今日涨停池）/ 炸板（今日炸板池）/ 断板。
 *   涨停     东财涨停池：封单额、封比、连板、首封、炸板次数、成交额、换手、板块；含双创 / 北交仅作统计。
 *
 * 竞价额：腾讯行情 amount，9:15–9:25 是虚拟撮合额，9:25–9:30 定稿为集合竞价成交额（9:30 后会变成当日累计，不取）。
 * 总市值：腾讯行情 totalCap。
 * 最大封单：9:20 锁单后到 9:25 定稿之间每次构建（页面轮询 / 定时采样约 1 秒一次）观测到的当日最大竞价封单；
 *         9:15–9:20 试撮可撤单不计，9:25 定稿同步前也不计；每次构建用全部封板股累计（不只榜内前 40），
 *         进程重启从当日快照 max 恢复；昨最大 = 上一交易日同口径记录；没有记录就留空，不事后补算。
 * 换手率：涨停 / 炸板来自东财池字段；竞价 / 风向标来自腾讯行情 turnover（成交量 / 流通股本）；
 *         竞价阶段成交量是虚拟撮合量，9:25 定稿后才是竞价换手；拿不到就留空，不补算。
 * 刷新：竞价 / 9:25 定稿同步期前端约 1 秒轮询，/api/daban 共享缓存压到 500ms，实时行情缓存最多 500ms 旧；
 *       采样（recordDabanTick）约 1 秒一次并复用同一份构建结果，9:25 定稿快照在同步后第一时间写入。
 * 落盘：.cache/daban/YYYYMMDD.json
 *   { date, updatedAt, samples, max: { code: fund }, final: { capturedAt, hhmm, rows, vane } }
 *   max 记录 9:20–9:25 锁单期到 9:25 定稿之间观测到的最大竞价封单，供当日「最大」与下一交易日「昨最大」使用。
 *   final.rows 含 turnover（9:25 竞价换手）、amount（竞价成交额）、totalCap（总市值）、maxFund（当日最大竞价封单），
 *   final.vane 含 turnover；旧快照缺 amount / totalCap / maxFund 时留空显示 --，不事后补算。
 */

const fs = require('fs')
const path = require('path')
const {
  beijingNow,
  dateStamp,
  addDays,
  isWeekend,
  marketStatus,
  hhmm,
  round,
  is20cmCode,
  isBseCode
} = require('./util')
const {
  getPool,
  getLatestTradingPool,
  getPrevTradingPool,
  scanMarketLeaders,
  tencentQuotes
} = require('./eastmoney')
const { recordAuctionPath, weakToStrongBoard, flushAuctionPath, listPathCodes, WEAK_RULE } = require('./auction-path')

const CACHE_DIR = path.join(__dirname, '..', '.cache')
const DABAN_DIR = path.join(CACHE_DIR, 'daban')
const SOON_MAX_GAP_PCT = 2
const AUCTION_ROW_CAP = 40
const VANE_CAP = 20
const SOON_CAP = 20
const ZB_CAP = 40
const WEAK_ROW_CAP = 20
/* 竞价 / 盘中实时行情缓存最多容忍 500ms 旧数据（腾讯默认 800ms），刷新节奏才能压到约 1 秒 */
const LIVE_QUOTE_MAX_AGE = 500
/* 竞价 / 9:25 同步期把已留下路径的个股也纳入采样（最多 1200 只，按 60 只/批），
   否则个股掉出涨幅前 100 后路径停更，9:25 拿不到定稿状态 */
const AUCTION_QUOTE_CAP = 1200
const WEAK_FOOT =
  `9:25 集合竞价定稿后才出榜：9:15–9:25 只记录竞价路径，不提前推荐。` +
  `入榜须同时满足：① 定稿弱转强：路径记录到的最低涨幅 ≤ ${WEAK_RULE.minPct}%、9:25 定稿涨幅 ≥ +${WEAK_RULE.finalMinPct}%、拉升（定稿 − 最低）≥ ${WEAK_RULE.minPull} 个百分点；` +
  `② 不是一秒拉高又掉下去：9:20 后最高涨幅到 9:25 定稿回落 ≤ ${WEAK_RULE.maxDropFromLockedMax} 个百分点，且 9:25 前站上 +${WEAK_RULE.finalMinPct}% 已连续 ≥ ${WEAK_RULE.minSustainSec} 秒、≥ ${WEAK_RULE.minSustainSamples} 次采样；` +
  `③ 资金合理：9:25 集合竞价成交额 ≥ ${Math.round(WEAK_RULE.minAmount / 1e4)} 万元，且竞价换手率（竞价额 / 流通市值）在 ${WEAK_RULE.minTurnover}%–${WEAK_RULE.maxTurnover}% 之间。` +
  `路径与定稿来自竞价期间每次轮询的真实行情（打板 / 竞价采样在线时约 1 秒记一次，路径股全程纳入采样），样本数 = 该股当日实际记录次数；没采到 9:25 定稿的旧路径不补算、不事后用 K 线或收盘价倒推。` +
  `9:25 定稿价与集合竞价成交额来自腾讯行情 quotePhase='auction-final' 那一帧，只写第一次不覆盖。` +
  `按拉升点数从高到低排序，同拉升比定稿涨幅，再比竞价额；这是观察层的自定过滤，不冒充任何第三方字段，也不单独构成买入条件、不改变严格三关。`

function mmdd(stamp) {
  if (!stamp || String(stamp).length !== 8) return ''
  return `${String(stamp).slice(4, 6)}-${String(stamp).slice(6, 8)}`
}

/* 本周最后一个已开盘的交易日（周末回退到周五） */
function lastTradingStamp(now, back = 0) {
  let stamp = dateStamp(now)
  if (back) stamp = addDays(stamp, -back)
  while (isWeekend(stamp)) stamp = addDays(stamp, -1)
  return stamp
}

function isMainBoard(code) {
  const c = String(code || '')
  return /^\d{6}$/.test(c) && !is20cmCode(c) && !isBseCode(c)
}

function isStName(name) {
  return /ST|退/i.test(String(name || ''))
}

function secidOf(code, market) {
  if (market === 0 || market === 1) return `${market}.${code}`
  return `${/^6/.test(String(code)) ? 1 : 0}.${code}`
}

function sealLabel(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return '--:--'
  const s = String(Math.round(n)).padStart(6, '0')
  return `${s.slice(0, 2)}:${s.slice(2, 4)}`
}

function ratioOf(fund, floatCap) {
  if (!(Number(fund) > 0) || !(Number(floatCap) > 0)) return null
  return round((Number(fund) / Number(floatCap)) * 100, 2)
}

function lbcLabelOf(lbc, base) {
  const n = Number(lbc) || 0
  if (n <= 0) return ''
  if (base === 'today') return n === 1 ? '首板' : `${n}板`
  return `昨${n}板`
}

function boardTagOf(code) {
  if (is20cmCode(code)) return '20cm'
  if (isBseCode(code)) return '北交'
  return ''
}

/* ---------------- 纯函数：把行情 / 涨停池转成各栏行 ---------------- */

/**
 * 竞价封单榜：只认「买一贴在涨停价」的个股，金额 = 涨停价 × 买一量 × 100（腾讯行情已算好 sealFund）。
 * quotePhase 必须是 auction（9:15–9:25 虚拟撮合）或 auction-final（9:25–9:30 定稿买一）。
 */
function auctionRowsFromQuotes({ quotes, metaByCode, today, prevMaxByCode, onlyPhase = '' }) {
  const rows = []
  for (const q of quotes || []) {
    if (!q || !q.code || q.quoteDate !== today) continue
    const ph = String(q.quotePhase || '')
    if (onlyPhase) {
      if (ph !== onlyPhase) continue
    } else if (ph !== 'auction' && ph !== 'auction-final') continue
    if (!isMainBoard(q.code) || isStName(q.name)) continue
    const fund = Number(q.sealFund)
    if (q.sealed !== true || !(fund > 0)) continue
    if (q.bid1 == null || q.limitUp == null || Math.abs(Number(q.bid1) - Number(q.limitUp)) >= 0.005) continue
    const meta = (metaByCode && metaByCode.get(q.code)) || {}
    const floatCap = Number(q.floatCap) > 0 ? Number(q.floatCap) : null
    /* 竞价额：竞价阶段是虚拟撮合额，9:25 定稿（auction-final）才是集合竞价成交额；缺失留空不补算 */
    const amount =
      q.amount != null && Number.isFinite(Number(q.amount)) && Number(q.amount) >= 0
        ? Math.round(Number(q.amount))
        : null
    const totalCap = Number(q.totalCap) > 0 ? Math.round(Number(q.totalCap)) : null
    rows.push({
      code: q.code,
      secid: q.secid || secidOf(q.code),
      name: q.name,
      fund,
      ratio: ratioOf(fund, floatCap),
      pct: q.pct != null ? round(Number(q.pct), 2) : null,
      price: q.price != null ? round(Number(q.price), 2) : null,
      limitUp: q.limitUp != null ? round(Number(q.limitUp), 2) : null,
      bid1Vol: q.bid1Vol != null ? Math.round(Number(q.bid1Vol)) : null,
      floatCap,
      totalCap,
      amount,
      turnover: q.turnover != null && Number.isFinite(Number(q.turnover)) ? round(Number(q.turnover), 2) : null,
      lbc: Number(meta.lbc) || 0,
      lbcBase: meta.lbcBase || '',
      lbcLabel: lbcLabelOf(meta.lbc, meta.lbcBase),
      sector: meta.sector || meta.industry || '',
      prevMax: prevMaxByCode && prevMaxByCode[q.code] > 0 ? prevMaxByCode[q.code] : null,
      quoteTime: q.quoteTime || ''
    })
  }
  rows.sort((a, b) => b.fund - a.fund || (b.pct || 0) - (a.pct || 0))
  return rows
}

/**
 * 给竞价行挂上「当日最大竞价封单」：maxMap 为空（9:15–9:20 试撮期 / 未进入锁单期）时留空，
 * 否则取 当日已记录最大 与 当前封单 的较大值（最大一定 ≥ 当前值）。
 */
function attachMaxFund(rows, maxMap) {
  return (rows || []).map((r) => ({
    ...r,
    maxFund: maxMap ? Math.max(Number(maxMap[r.code]) || 0, Number(r.fund) || 0) : null
  }))
}

/** 即将涨停：尚未封板、现价距涨停 ≤2% 的主板个股（剔除 ST / 双创 / 北交） */
function soonRowsFromQuotes({ quotes, metaByCode, today, maxGapPct = SOON_MAX_GAP_PCT }) {
  const rows = []
  for (const q of quotes || []) {
    if (!q || !q.code || q.quoteDate !== today) continue
    if (!isMainBoard(q.code) || isStName(q.name)) continue
    const limitUp = Number(q.limitUp)
    const price = Number(q.price)
    if (!(limitUp > 0) || !(price > 0)) continue
    if (q.sealed === true && Number(q.sealFund) > 0) continue
    const gapYuan = round(limitUp - price, 2)
    if (!(gapYuan > 0.005)) continue
    const gapPct = round((gapYuan / limitUp) * 100, 2)
    if (gapPct > maxGapPct) continue
    const meta = (metaByCode && metaByCode.get(q.code)) || {}
    rows.push({
      code: q.code,
      secid: q.secid || secidOf(q.code),
      name: q.name,
      price: round(price, 2),
      pct: q.pct != null ? round(Number(q.pct), 2) : null,
      limitUp: round(limitUp, 2),
      gapYuan,
      gapPct,
      amount: q.amount != null ? Number(q.amount) : null,
      turnover: q.turnover != null ? round(Number(q.turnover), 2) : null,
      floatCap: Number(q.floatCap) > 0 ? Number(q.floatCap) : null,
      lbc: Number(meta.lbc) || 0,
      lbcBase: meta.lbcBase || '',
      lbcLabel: lbcLabelOf(meta.lbc, meta.lbcBase),
      sector: meta.sector || meta.industry || '',
      quoteTime: q.quoteTime || ''
    })
  }
  rows.sort((a, b) => a.gapPct - b.gapPct || (b.amount || 0) - (a.amount || 0))
  return rows
}

/** 炸板池（曾涨停未封住）：收盘后替代「即将涨停」 */
function zbRowsFromPool(items) {
  const out = []
  for (const x of items || []) {
    if (!x || !x.code) continue
    const limitUp = Number(x.limitPrice) > 0 ? Number(x.limitPrice) : null
    out.push({
      code: x.code,
      secid: x.secid || secidOf(x.code, x.market),
      name: x.name,
      price: x.price != null ? round(Number(x.price), 2) : null,
      limitUp: limitUp != null ? round(limitUp, 2) : null,
      pct: x.pct != null ? round(Number(x.pct), 2) : null,
      blowCount: Number(x.blowCount) || 0,
      firstSeal: Number(x.firstSeal) || 0,
      firstSealLabel: sealLabel(x.firstSeal),
      amount: Number(x.amount) || 0,
      turnover: x.turnover != null ? round(Number(x.turnover), 2) : null,
      floatCap: Number(x.floatCap) > 0 ? Number(x.floatCap) : null,
      sector: x.sector || '',
      ztDays: Number(x.ztDays) || 0,
      ztCount: Number(x.ztCount) || 0,
      board: boardTagOf(x.code)
    })
  }
  out.sort((a, b) => (a.firstSeal || 999999) - (b.firstSeal || 999999) || (b.pct || 0) - (a.pct || 0))
  return out
}

/** 涨停池：封单额 / 封比 / 连板 / 首封 / 炸板次数 / 成交额 / 换手 / 板块 */
function limitUpRowsFromPool(items) {
  const out = []
  for (const x of items || []) {
    if (!x || !x.code) continue
    const sealFund = Number(x.sealFund) || 0
    const lbc = Math.max(1, Number(x.lbc) || 1)
    out.push({
      code: x.code,
      secid: x.secid || secidOf(x.code, x.market),
      name: x.name,
      price: x.price != null ? round(Number(x.price), 2) : null,
      pct: x.pct != null ? round(Number(x.pct), 2) : null,
      sealFund,
      ratio: ratioOf(sealFund, x.floatCap),
      floatCap: Number(x.floatCap) > 0 ? Number(x.floatCap) : null,
      lbc,
      lbcLabel: lbc === 1 ? '首板' : `${lbc}板`,
      ztDays: Number(x.ztDays) || 0,
      ztCount: Number(x.ztCount) || 0,
      firstSeal: Number(x.firstSeal) || 0,
      firstSealLabel: sealLabel(x.firstSeal),
      blowCount: Number(x.blowCount) || 0,
      amount: Number(x.amount) || 0,
      turnover: x.turnover != null ? round(Number(x.turnover), 2) : null,
      sector: x.sector || '',
      board: boardTagOf(x.code)
    })
  }
  out.sort((a, b) => b.sealFund - a.sealFund || b.lbc - a.lbc || b.amount - a.amount)
  return out
}

/**
 * 风向标：上一交易日 2 板以上高标今日表现。
 * phaseKey：preopen / auction / waiting / post
 * cursor：行情归属交易日（今日；周末为周五）
 */
function vaneRowsFrom({ base, quotesByCode, todaySet, zbSet, phaseKey, cursor, snapshotVaneByCode }) {
  const rows = []
  for (const p of base || []) {
    if (!p || !p.code) continue
    const q = quotesByCode ? quotesByCode.get(p.code) : null
    const qOk = !!(q && q.quoteDate === cursor)
    const row = {
      code: p.code,
      secid: p.secid || secidOf(p.code, p.market),
      name: p.name,
      lbc: Number(p.lbc) || 0,
      lbcLabel: `昨${Number(p.lbc) || 0}板`,
      sector: p.sector || '',
      auctionPct: null,
      auctionAmount: null,
      price: null,
      pct: null,
      turnover: null,
      status: 'pending',
      statusLabel: '待竞价'
    }
    if (phaseKey === 'preopen') {
      row.pct = p.pct != null ? round(Number(p.pct), 2) : null
      row.price = p.price != null ? round(Number(p.price), 2) : null
      rows.push(row)
      continue
    }
    if (phaseKey === 'auction' || phaseKey === 'waiting') {
      if (qOk && (q.quotePhase === 'auction' || q.quotePhase === 'auction-final')) {
        row.auctionPct = q.pct != null ? round(Number(q.pct), 2) : null
        row.auctionAmount = q.amount != null ? Number(q.amount) : null
        row.price = q.price != null ? round(Number(q.price), 2) : null
        row.pct = row.auctionPct
        row.turnover = q.turnover != null && Number.isFinite(Number(q.turnover)) ? round(Number(q.turnover), 2) : null
        const limitUp = Number(q.limitUp)
        const price = Number(q.price)
        const sealed = q.sealed === true && Number(q.sealFund) > 0
        const gapPct = limitUp > 0 && price > 0 ? ((limitUp - price) / limitUp) * 100 : null
        if (sealed || (phaseKey === 'waiting' && todaySet && todaySet.has(p.code))) {
          row.status = 'auction-limit'
          row.statusLabel = '竞价涨停'
        } else if (gapPct != null && gapPct >= -0.005 && gapPct <= SOON_MAX_GAP_PCT) {
          row.status = 'auction-near'
          row.statusLabel = '竞价贴板'
        } else {
          row.status = 'auction'
          row.statusLabel = phaseKey === 'waiting' ? '待开盘' : '竞价中'
        }
      } else if (qOk) {
        /* 9:25 后行情已带开盘价：竞价定稿价 = 开盘价 */
        const open = Number(q.open)
        const prevClose = Number(q.prevClose)
        if (open > 0 && prevClose > 0) {
          row.auctionPct = round(((open - prevClose) / prevClose) * 100, 2)
        }
        row.auctionAmount = q.amount != null ? Number(q.amount) : null
        row.price = q.price != null ? round(Number(q.price), 2) : null
        row.pct = q.pct != null ? round(Number(q.pct), 2) : null
        row.turnover = q.turnover != null && Number.isFinite(Number(q.turnover)) ? round(Number(q.turnover), 2) : null
        row.status = 'auction'
        row.statusLabel = phaseKey === 'waiting' ? '待开盘' : '竞价中'
      }
      rows.push(row)
      continue
    }
    /* 盘中 / 午间 / 收盘：竞价涨幅 = 开盘价 vs 昨收；有 9:25 快照时优先用快照口径 */
    if (qOk) {
      const open = Number(q.open)
      const prevClose = Number(q.prevClose)
      if (open > 0 && prevClose > 0) {
        row.auctionPct = round(((open - prevClose) / prevClose) * 100, 2)
      }
      row.price = q.price != null ? round(Number(q.price), 2) : null
      row.pct = q.pct != null ? round(Number(q.pct), 2) : null
      row.turnover = q.turnover != null && Number.isFinite(Number(q.turnover)) ? round(Number(q.turnover), 2) : null
    }
    const snapRow = snapshotVaneByCode && snapshotVaneByCode.get(p.code)
    if (snapRow) {
      if (snapRow.auctionPct != null) row.auctionPct = round(Number(snapRow.auctionPct), 2)
      if (snapRow.auctionAmount != null) row.auctionAmount = Number(snapRow.auctionAmount)
      if (row.price == null && snapRow.price != null) row.price = round(Number(snapRow.price), 2)
      if (row.turnover == null && snapRow.turnover != null) row.turnover = round(Number(snapRow.turnover), 2)
    }
    if (todaySet && todaySet.has(p.code)) {
      row.status = 'promoted'
      row.statusLabel = '晋级涨停'
    } else if (zbSet && zbSet.has(p.code)) {
      row.status = 'blown'
      row.statusLabel = '炸板'
    } else if (zbSet) {
      /* 只有拿到今日炸板池时才敢判“断板”；炸板池没取到就留空，不把炸板误标成断板 */
      row.status = 'broken'
      row.statusLabel = '断板'
    } else {
      row.status = 'unknown'
      row.statusLabel = '--'
    }
    rows.push(row)
  }
  return rows
}

/**
 * 竞价弱转强榜行：输入 auction-path 的 weakToStrongBoard 结果（9:25 定稿过滤后的行），
 * 补齐板块 / 连板标签。定稿涨幅、竞价额、竞价换手、持续秒数都只取路径里 9:25 定稿那一帧记下的值，
 * 不拿盘中现价、收盘价或收盘换手来补；缺失就留空 / 不出现在榜上。
 */
function weakRowsFrom({ board, metaByCode, cap = WEAK_ROW_CAP } = {}) {
  const out = []
  for (const w of (board && board.rows) || []) {
    if (!w || !w.code || !isMainBoard(w.code)) continue
    const meta = (metaByCode && metaByCode.get(w.code)) || {}
    out.push({
      code: w.code,
      secid: secidOf(w.code, meta.market),
      name: w.name || meta.name || w.code,
      sector: meta.sector || meta.industry || '',
      lbc: Number(meta.lbc) || 0,
      lbcBase: meta.lbcBase || '',
      lbcLabel: lbcLabelOf(meta.lbc, meta.lbcBase),
      firstPct: w.firstPct,
      minPct: w.minPct,
      maxPct: w.maxPct,
      pull: w.pull,
      finalPct: w.finalPct != null && Number.isFinite(Number(w.finalPct)) ? round(Number(w.finalPct), 2) : null,
      finalPrice:
        w.finalPrice != null && Number.isFinite(Number(w.finalPrice)) ? round(Number(w.finalPrice), 2) : null,
      finalPrice: w.finalPrice != null && Number.isFinite(Number(w.finalPrice)) ? round(Number(w.finalPrice), 2) : null,
      finalAmount:
        w.finalAmount != null && Number.isFinite(Number(w.finalAmount)) ? Math.round(Number(w.finalAmount)) : null,
      finalFloatCap:
        w.finalFloatCap != null && Number(w.finalFloatCap) > 0 ? Math.round(Number(w.finalFloatCap)) : null,
      finalTurnover:
        w.finalTurnover != null && Number.isFinite(Number(w.finalTurnover)) ? round(Number(w.finalTurnover), 3) : null,
      finalAt: w.finalAt || '',
      finalStreak: Math.max(0, Math.floor(Number(w.finalStreak) || 0)),
      finalSustainSec: Math.max(0, Math.round(Number(w.finalSustainSec) || 0)),
      lockedMaxPct:
        w.lockedMaxPct != null && Number.isFinite(Number(w.lockedMaxPct)) ? round(Number(w.lockedMaxPct), 2) : null,
      lockedMaxAt: w.lockedMaxAt || '',
      dropFromLockedMax:
        w.dropFromLockedMax != null && Number.isFinite(Number(w.dropFromLockedMax))
          ? round(Number(w.dropFromLockedMax), 2)
          : null,
      minAt: w.minAt || '',
      maxAt: w.maxAt || '',
      firstAt: w.firstAt || '',
      lastAt: w.lastAt || '',
      samples: Number(w.samples) || 0,
      spanMin: Number(w.spanMin) || 0,
      fromOpen: !!w.fromOpen
    })
  }
  out.sort(
    (a, b) =>
      (Number(b.pull) || 0) - (Number(a.pull) || 0) ||
      (Number(b.finalPct) || 0) - (Number(a.finalPct) || 0) ||
      (Number(b.finalAmount) || 0) - (Number(a.finalAmount) || 0)
  )
  return cap > 0 ? out.slice(0, cap) : out
}

/* ---------------- 落盘读写 ---------------- */

function snapshotFile(date) {
  return path.join(DABAN_DIR, `${date}.json`)
}

function readSnapshot(date) {
  if (!/^\d{8}$/.test(String(date || ''))) return null
  try {
    return JSON.parse(fs.readFileSync(snapshotFile(date), 'utf8'))
  } catch (err) {
    return null
  }
}

function readLatestSnapshotBefore(date) {
  try {
    const files = fs
      .readdirSync(DABAN_DIR)
      .filter((f) => /^\d{8}\.json$/.test(f))
      .map((f) => f.slice(0, 8))
      .filter((d) => d < date)
      .sort()
      .reverse()
    for (const d of files) {
      const snap = readSnapshot(d)
      if (snap) return snap
    }
  } catch (err) {
    /* 目录不存在 = 还没有任何快照 */
  }
  return null
}

function writeSnapshot(date, data) {
  fs.mkdirSync(DABAN_DIR, { recursive: true })
  const file = snapshotFile(date)
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
  fs.renameSync(tmp, file)
}

/* ---------------- 当日最大竞价封单（9:20 锁单后累计） ---------------- */

/* 进程内累计：每次 buildDaban（页面轮询 / 定时采样，约 1 秒一次）把 9:20 后全部封板股的竞价封单并进来，
   进程重启时从当日快照 max 恢复，跨日自动清零；只记观测到的值，不补算、不推断 */
const liveMax = { date: '', map: {} }

function todayMaxMap(date) {
  if (liveMax.date !== date) {
    liveMax.date = date
    liveMax.map = {}
    const snap = readSnapshot(date)
    const prev = snap && snap.max && typeof snap.max === 'object' ? snap.max : null
    if (prev) {
      for (const code of Object.keys(prev)) {
        const v = Number(prev[code])
        if (v > 0) liveMax.map[code] = v
      }
    }
  }
  return liveMax.map
}

function bumpLiveMax(date, rows) {
  const map = todayMaxMap(date)
  for (const r of rows || []) {
    if (!r || !r.code) continue
    const v = Number(r.fund) > 0 ? Number(r.fund) : 0
    if (v > 0 && !(map[r.code] >= v)) map[r.code] = v
  }
  return map
}

/* ---------------- 行情抓取 ---------------- */

async function fetchQuotesChunked(secids, maxAge) {
  const list = Array.from(new Set((secids || []).filter(Boolean)))
  if (!list.length) return []
  const chunks = []
  for (let i = 0; i < list.length; i += 60) chunks.push(list.slice(i, i + 60))
  const opts = maxAge > 0 ? { maxAge } : undefined
  const results = await Promise.all(chunks.map((c) => tencentQuotes(c, opts).catch(() => [])))
  return results.flat()
}

/* ---------------- 主构建 ---------------- */

async function buildDaban({ dashboard, now = beijingNow() } = {}) {
  /* builtAt：本次构建的真实时间戳（Date.now()）。recordDabanTick 复用共享构建结果时按它判定时段，
     避免 9:24:59 的竞价帧被 9:25:00 的采样当成定稿写盘 */
  const builtAt = Date.now()
  const market = marketStatus(now)
  const key = market.key
  const today = dateStamp(now)
  const cursor = lastTradingStamp(now)
  const weekend = isWeekend(now)
  const dash = dashboard || {}
  const liveLike = ['auction', 'waiting', 'morning', 'lunch', 'afternoon'].includes(key)

  /* 1) 涨停池：latest = 最新有数据的交易日（盘前 / 竞价早段是上一交易日，9:25 后是今天） */
  let latest = null
  try {
    latest = await getLatestTradingPool(cursor)
  } catch (err) {
    latest = null
  }
  const todayPool = latest && latest.date === cursor ? latest : null
  let prevDayPool = null
  if (todayPool) {
    try {
      prevDayPool = await getPrevTradingPool(cursor)
    } catch (err) {
      prevDayPool = null
    }
  } else {
    prevDayPool = latest
  }

  /* 2) 股票元信息：昨日池 → 今日池覆盖 → 板块 / 候选 → 全市场涨幅前 100（实时） */
  const metaByCode = new Map()
  function addMeta(item, base, force) {
    if (!item || !item.code) return
    const code = String(item.code)
    if (!/^\d{6}$/.test(code)) return
    const exist = metaByCode.get(code)
    const lbc = Number(item.lbc) || 0
    if (!exist) {
      metaByCode.set(code, {
        code,
        market: item.market === 0 || item.market === 1 ? item.market : /^6/.test(code) ? 1 : 0,
        name: item.name || '',
        sector: item.sector || '',
        industry: item.industry || '',
        lbc,
        lbcBase: lbc > 0 ? base : ''
      })
      return
    }
    if (force || base === 'today') {
      if (force || lbc > 0) {
        exist.lbc = lbc
        exist.lbcBase = lbc > 0 ? base : exist.lbcBase
      }
    }
    if (item.name) exist.name = item.name
    if (item.sector && !exist.sector) exist.sector = item.sector
    if (item.industry && !exist.industry) exist.industry = item.industry
    if (item.market === 0 || item.market === 1) exist.market = item.market
  }
  for (const x of (prevDayPool && prevDayPool.items) || []) addMeta(x, 'prev', true)
  for (const x of (todayPool && todayPool.items) || []) addMeta(x, 'today', true)
  const sectorBase = todayPool ? 'today' : 'prev'
  for (const s of (dash.sectors && dash.sectors.all) || []) {
    for (const st of s.stocks || []) {
      addMeta({ code: st.code, name: st.name, lbc: st.lbc, sector: s.name }, sectorBase, false)
    }
  }
  for (const p of dash.picks || []) {
    if (!p) continue
    addMeta({ code: p.code, name: p.name, lbc: p.lbc, sector: p.sector || p.sectorKey || '' }, sectorBase, false)
  }
  let scanOk = false
  const scanItems = []
  if (liveLike) {
    try {
      const scan = await scanMarketLeaders(100)
      scanOk = Array.isArray(scan && scan.items) && scan.items.length > 0
      for (const q of (scan && scan.items) || []) {
        if (!q || !q.code || !isMainBoard(q.code) || isStName(q.name)) continue
        scanItems.push(q)
        addMeta({ code: q.code, name: q.name, sector: q.industry || '', industry: q.industry || '', lbc: 0 }, 'prev', false)
      }
    } catch (err) {
      scanOk = false
    }
  }
  /* 竞价 / 9:25 定稿期把当日路径里出现过的代码并进样本：路径股掉出涨幅前 100 后也能继续采样到 9:25 定稿，
     否则路径会停在掉榜那一刻（之前弱转强推荐里出现过路径停在 9:16 的旧数据） */
  const pathSeed = key === 'auction' || key === 'waiting' ? listPathCodes(cursor) : []
  for (const p of pathSeed) {
    if (!p || !p.code) continue
    addMeta({ code: p.code, name: p.name || '' }, 'prev', false)
  }

  /* 3) 涨跌停辅助集合（今日涨停池 / 炸板池） */
  const todaySet = todayPool ? new Set(todayPool.items.map((x) => x.code)) : null
  let zbItems = []
  let zbSet = null
  if (todayPool && key !== 'preopen' && key !== 'auction') {
    try {
      const zb = await getPool(cursor, 'zb')
      zbItems = zb.items || []
      zbSet = new Set(zbItems.map((x) => x.code))
    } catch (err) {
      zbItems = []
    }
  }

  /* 4) 风向标底池：上一交易日 2 板以上的主板高标 */
  const vaneBaseAll = ((prevDayPool && prevDayPool.items) || [])
    .filter((x) => x && x.code && isMainBoard(x.code) && !isStName(x.name) && (Number(x.lbc) || 0) >= 2)
    .sort((a, b) => (Number(b.lbc) || 0) - (Number(a.lbc) || 0) || (Number(b.amount) || 0) - (Number(a.amount) || 0))
  const vaneBase = vaneBaseAll.slice(0, VANE_CAP)

  /* 5) 行情：实时阶段取全样本；收盘只取风向标高标（看收盘涨幅） */
  let quotes = []
  if (liveLike) {
    /* 优先级：风向标底池（要判晋级/炸板）→ 今日涨停池 → 全市场涨幅前 100（即将涨停的主要来源）→ 其余元信息 */
    const picked = []
    const seen = new Set()
    const pushCode = (code) => {
      const c = String(code || '')
      if (seen.has(c)) return
      const m = metaByCode.get(c)
      if (!m || !isMainBoard(m.code) || isStName(m.name)) return
      seen.add(c)
      picked.push(secidOf(m.code, m.market))
    }
    for (const p of vaneBase) pushCode(p.code)
    for (const x of (todayPool && todayPool.items) || []) pushCode(x.code)
    for (const q of scanItems) pushCode(q.code)
    for (const p of pathSeed) pushCode(p.code)
    for (const m of metaByCode.values()) pushCode(m.code)
    /* 竞价 / 9:25 定稿期样本放大到 1200：路径股全部覆盖，保证 9:25 定稿能落到每一只记录过的股票；
       其余时段维持 360 */
    const pickCap = key === 'auction' || key === 'waiting' ? AUCTION_QUOTE_CAP : 360
    quotes = await fetchQuotesChunked(picked.slice(0, pickCap), LIVE_QUOTE_MAX_AGE)
  } else if (key === 'closed' && vaneBase.length) {
    quotes = await fetchQuotesChunked(vaneBase.map((p) => p.secid || secidOf(p.code, p.market)))
  }
  const quotesByCode = new Map()
  for (const q of quotes) {
    if (q && q.code && !quotesByCode.has(q.code)) quotesByCode.set(q.code, q)
  }

  /* 5.1) 9:15–9:30 路径留痕：竞价 / 9:25 定稿同步期把这一帧行情写进 auction-path（与竞价页共用同一份记录），
     只开打板页时弱转强也有约 1 秒粒度的路径样本；非竞价时段不记，盘中没有路径 */
  if (key === 'auction' || key === 'waiting') {
    const stageKey = key === 'waiting' ? 'final' : market.mins < 9 * 60 + 20 ? 'trial' : 'locked'
    const pathLive = []
    for (const q of quotesByCode.values()) {
      if (!q || !q.code || q.pct == null) continue
      if (q.quoteDate !== cursor) continue
      if (!isMainBoard(q.code) || isStName(q.name)) continue
      pathLive.push({
        code: q.code,
        name: q.name,
        pct: q.pct,
        amount: q.amount == null ? null : q.amount,
        price: q.price,
        floatCap: q.floatCap,
        turnover: q.turnover,
        quotePhase: q.quotePhase || '',
        quoteDate: q.quoteDate || '',
        quoteTime: q.quoteTime || ''
      })
    }
    recordAuctionPath(cursor, pathLive, { key: stageKey })
  }

  /* 6) 竞价栏：竞价中实时统计；9:25–9:30 定稿；其余时段只回放 9:25 定稿快照 */
  const auctionDate = key === 'preopen' ? lastTradingStamp(now, 1) : cursor
  const histSnap = readLatestSnapshotBefore(auctionDate)
  const prevMaxByCode = (histSnap && histSnap.max) || null
  let auctionTab
  if (key === 'auction' || key === 'waiting') {
    const trial = key === 'auction' && market.mins < 9 * 60 + 20
    const liveRows = auctionRowsFromQuotes({ quotes, metaByCode, today: cursor, prevMaxByCode })
    const synced =
      key === 'auction'
        ? true
        : quotes.some((q) => q && q.quoteDate === cursor && q.quotePhase === 'auction-final')
    const finalRows = key === 'waiting' && synced
      ? auctionRowsFromQuotes({ quotes, metaByCode, today: cursor, prevMaxByCode, onlyPhase: 'auction-final' })
      : null
    /* 当日最大竞价封单：9:20 锁单后到 9:25 定稿，每次构建都把全部封板股（不只榜内前 40）并进累计；
       9:15–9:20 试撮可撤单不计，9:25 定稿同步前也不计（maxMap 为空 → maxFund 留空） */
    const trackedRows = finalRows || liveRows
    const maxMap =
      (key === 'auction' && !trial) || (key === 'waiting' && synced) ? bumpLiveMax(cursor, trackedRows) : null
    const rows = attachMaxFund(trackedRows.slice(0, AUCTION_ROW_CAP), maxMap)
    auctionTab = {
      key: 'auction',
      label: '竞价',
      count: rows.length,
      state: 'live',
      synced,
      trial,
      phaseLabel:
        key === 'waiting'
          ? synced
            ? '9:25 定稿'
            : '9:25 定稿同步中'
          : trial
            ? '竞价中 · 试撮可撤单'
            : '竞价中 · 9:20 后不可撤单',
      time: market.now,
      dateLabel: mmdd(cursor),
      note:
        key === 'waiting'
          ? synced
            ? '9:25 定稿后的未成交买一队列（涨停价 × 买一量），正在写入今日 9:25 定稿快照（含最大 / 竞价额 / 总市值）。'
            : '9:25 已到，腾讯行情还在同步定稿价；同步完成前不写定稿快照，也不把 9:24 的虚拟队列当定稿。'
          : trial
            ? '9:15–9:20 的买一是虚拟撮合队列，挂单可撤可加，不是真封单；「最大」9:20 锁单后才开始累计，9:25 定稿后才算数。'
            : '9:20–9:25 不可撤单，但 9:25 才定稿：当前是竞价虚拟封单（涨停价 × 买一量），「最大」从 9:20 起逐次刷新累计，9:25 定稿后写入快照。',
      foot:
        '竞价封单 = 涨停价 × 买一量，只统计买一贴在涨停价的个股；样本 = 昨日涨停池 + 今日涨停池 + 主线候选 + 全市场涨幅前 100（剔除 ST / 双创 20cm / 北交所），最多 40 只。' +
        '最大 = 9:20 锁单后到 9:25 定稿之间每次刷新（约 1 秒）观测到的当日最大竞价封单，9:15–9:20 试撮期不计。' +
        '竞价额 = 腾讯行情竞价撮合额（9:25 定稿后为集合竞价成交额），总市值 = 腾讯行情总市值；换手 = 腾讯行情换手率（成交量 / 流通股本），竞价阶段成交量是虚拟撮合量，9:25 定稿后才是竞价换手。' +
        '公开行情拿不到开盘啦「涨停委买额」里未在涨停价成交的那部分涨停价委托，本栏不冒充那个数；封单厚不等于买得到。',
      rows
    }
  } else {
    const snap = readSnapshot(auctionDate)
    const final = snap && snap.final
    if (final && Array.isArray(final.rows) && final.rows.length) {
      const snapMax = snap && snap.max && typeof snap.max === 'object' ? snap.max : {}
      const rows = final.rows
        .map((r) => {
          /* 回放只用快照真实记下的值：最大 = final.maxFund / 当日 max（取大者），旧快照没记就留空显示 --；
             竞价额 / 总市值旧快照没存也留空，不事后补算 */
          const storedMax = Number(r.maxFund) > 0 ? Number(r.maxFund) : 0
          const recordedMax = Number(snapMax[r.code]) > 0 ? Number(snapMax[r.code]) : 0
          const maxFund =
            storedMax > 0 || recordedMax > 0 ? Math.max(storedMax, recordedMax, Number(r.fund) || 0) : null
          return {
            ...r,
            amount: r.amount != null && Number.isFinite(Number(r.amount)) ? Number(r.amount) : null,
            totalCap: Number(r.totalCap) > 0 ? Number(r.totalCap) : null,
            maxFund,
            lbcLabel: lbcLabelOf(r.lbc, r.lbcBase),
            prevMax: prevMaxByCode && prevMaxByCode[r.code] > 0 ? prevMaxByCode[r.code] : null
          }
        })
        .sort((a, b) => (Number(b.fund) || 0) - (Number(a.fund) || 0))
        .slice(0, AUCTION_ROW_CAP)
      const sameDay = auctionDate === today
      auctionTab = {
        key: 'auction',
        label: '竞价',
        count: rows.length,
        state: 'snapshot',
        synced: true,
        trial: false,
        phaseLabel: sameDay ? '今日 9:25 定稿 · 回放' : '上一交易日 9:25 定稿 · 回放',
        time: final.hhmm || '09:25',
        dateLabel: mmdd(auctionDate),
        note: sameDay
          ? '盘中 / 盘后只回放今日 9:25 定稿快照，不用收盘买一冒充竞价封单；定稿后封单变化看「涨停」栏。'
          : '竞价还没开始：回放上一交易日 9:25 定稿快照；今日 9:15–9:25 实时统计，9:25 定稿后存档。',
        foot:
          '竞价封单 = 涨停价 × 买一量，只统计买一贴在涨停价的个股。最大 = 9:20 锁单后到 9:25 定稿之间每次刷新（约 1 秒）观测到的当日最大竞价封单，回放只用当日快照 max 里记下的值；昨最大 = 上一交易日同口径的记录，没有采样记录就留空。' +
          '竞价额 = 9:25 集合竞价成交额，总市值 = 腾讯行情总市值；旧快照没存这两个字段就显示 --，不事后补算。' +
          '换手 = 腾讯行情换手率；9:25 定稿快照里没存换手（早于换手字段上线）就留空，不事后补算。' +
          '公开行情拿不到开盘啦「涨停委买额」里未在涨停价成交的那部分涨停价委托，本栏不冒充那个数；快照缺失不事后补算；封单厚不等于买得到。',
        rows
      }
    } else {
      const hadSamples = !!(snap && snap.samples > 0)
      auctionTab = {
        key: 'auction',
        label: '竞价',
        count: 0,
        state: 'idle',
        synced: false,
        trial: false,
        phaseLabel: '未记录',
        time: '',
        dateLabel: mmdd(auctionDate),
        note:
          key === 'preopen'
            ? `上一交易日（${mmdd(auctionDate)}）没有 9:25 定稿的竞价封单快照，不事后补算；今日 9:15–9:25 实时统计并在 9:25 定稿存档。`
            : hadSamples
              ? '当日竞价期间有采样，但 9:25 定稿快照没有写入（服务在 9:25–9:30 未运行），不事后补算；下一交易日 9:15 起重新记录。'
              : '当日 9:25 定稿的竞价封单没有记录（功能上线前或服务在 9:15–9:30 未运行），不事后补算；下一交易日 9:15 起实时统计，9:25 定稿后自动存档。盘后不用收盘买一冒充竞价封单。',
        foot:
          '竞价封单 = 涨停价 × 买一量，只统计买一贴在涨停价的个股；9:15–9:25 是虚拟撮合队列（9:20 前可撤单），9:25 定稿后才算数。' +
          '最大 = 9:20 锁单后到 9:25 定稿之间每次刷新（约 1 秒）观测到的当日最大竞价封单；竞价额 = 9:25 集合竞价成交额；总市值 = 腾讯行情总市值。' +
          '换手 = 腾讯行情换手率（成交量 / 流通股本），竞价阶段成交量是虚拟撮合量，9:25 定稿后才是竞价换手。' +
          '公开行情拿不到开盘啦「涨停委买额」里未在涨停价成交的那部分涨停价委托，本栏不冒充那个数；封单厚不等于买得到。',
        rows: []
      }
    }
  }

  /* 6.1) 竞价弱转强（观察层）：只在 9:25 集合竞价定稿后出榜。
     9:15–9:25 只记录路径（试撮 / 锁单期页面只显示进行中，不出榜）；
     9:25–9:30 定稿同步后按「定稿弱转强 + 9:20 后不冲高回落（防一秒拉高再掉下去）+ 竞价额 / 竞价换手合理」过滤；
     盘中 / 盘后 / 盘前只回放路径文件里真实记录到的 9:25 定稿样本，旧路径没有定稿字段就诚实留空，不事后补算。 */
  const weakLive = key === 'auction' || key === 'waiting'
  const weakBoard = weakToStrongBoard(auctionDate, WEAK_ROW_CAP)
  const weakSynced = key === 'waiting' && !!auctionTab.synced
  const weakPending = key === 'auction' || (key === 'waiting' && !weakSynced)
  const weakRows = weakPending ? [] : weakRowsFrom({ board: weakBoard, metaByCode, cap: WEAK_ROW_CAP })
  const weakSameDay = auctionDate === today
  const weakPhaseLabel = weakLive
    ? weakPending
      ? key === 'waiting'
        ? '9:25 定稿同步中 · 定稿后出榜'
        : auctionTab.trial
          ? '9:15–9:20 试撮可撤单 · 路径记录中 · 9:25 定稿后出榜'
          : '9:20 后锁单 · 路径记录中 · 9:25 定稿后出榜'
      : '9:25 定稿榜'
    : weakBoard.pathCount > 0
      ? weakBoard.finalCount > 0
        ? weakSameDay
          ? '今日 9:25 定稿 · 回放'
          : '上一交易日 9:25 定稿 · 回放'
        : weakSameDay
          ? '今日竞价路径回放 · 无 9:25 定稿记录'
          : '上一交易日竞价路径回放 · 无 9:25 定稿记录'
      : '未记录'
  auctionTab.weak = {
    key: 'weak',
    label: '竞价弱转强',
    state: weakPending ? 'pending' : weakLive ? 'live' : weakBoard.pathCount > 0 ? 'snapshot' : 'idle',
    count: weakRows.length,
    pathCount: weakBoard.pathCount,
    finalCount: weakBoard.finalCount,
    rejected: weakBoard.rejected || null,
    syncing: key === 'waiting' && !weakSynced,
    dateLabel: mmdd(auctionDate),
    phaseLabel: weakPhaseLabel,
    foot: WEAK_FOOT,
    rows: weakRows
  }

  /* 7) 即将涨停栏：盘中贴板实时；收盘后改看今日炸板池 */
  let soonTab
  if (liveLike) {
    const rows = soonRowsFromQuotes({ quotes, metaByCode, today: cursor }).slice(0, SOON_CAP)
    const phaseLabel =
      key === 'auction'
        ? `竞价贴板 · 距涨停 ≤${SOON_MAX_GAP_PCT}%`
        : key === 'waiting'
          ? '9:25 定稿贴板'
          : key === 'lunch'
            ? '午间休市 · 11:30 快照'
            : `盘中实时 · 距涨停 ≤${SOON_MAX_GAP_PCT}%`
    soonTab = {
      key: 'soon',
      label: '即将涨停',
      count: rows.length,
      state: 'live',
      phaseLabel,
      time: market.now,
      dateLabel: mmdd(cursor),
      note:
        key === 'auction'
          ? '竞价阶段的现价是虚拟撮合价：距涨停 ≤2% 只代表虚拟价格贴板，还没封板，不等于会涨停。'
          : key === 'lunch'
            ? '午间休市，停在 11:30 的盘口；距涨停 ≤2% 且尚未封板。'
            : '现价距涨停 ≤2% 且尚未封板（买一没贴在涨停价）；只做盘口观察，不构成买入信号，也不改变严格三关结论。',
      foot:
        '样本 = 昨日涨停池 + 今日涨停池 + 主线候选 + 全市场涨幅前 100（剔除 ST / 双创 20cm / 北交所）；按距涨停幅度从近到远排序，同幅度按成交额。',
      rows
    }
  } else if (key === 'closed') {
    const rows = zbRowsFromPool(zbItems).slice(0, ZB_CAP)
    soonTab = {
      key: 'soon',
      label: '炸板池',
      count: rows.length,
      state: 'result',
      phaseLabel: weekend ? '上一交易日炸板（曾涨停未封住）' : '已收盘 · 今日炸板（曾涨停未封住）',
      time: market.now,
      dateLabel: mmdd(cursor),
      note:
        '收盘后不存在「即将涨停」，这里改看当日炸板池：盘中曾封上涨停、收盘没封住的个股（东财炸板池）。炸板次数越多、回落越深越弱；只做风险观察。',
      foot: '炸板池来自东财炸板池；涨幅为收盘涨幅，首封为当日首次封板时间，炸板次数为开板次数。',
      rows
    }
  } else {
    soonTab = {
      key: 'soon',
      label: '即将涨停',
      count: 0,
      state: 'idle',
      phaseLabel: '待竞价',
      time: market.now,
      dateLabel: mmdd(cursor),
      note: '9:15 开始竞价后统计距涨停 ≤2% 的贴板股；盘前不预估、不补算。',
      foot: '盘中实时统计距涨停 ≤2% 且尚未封板的主板个股；收盘后改为看当日炸板池。',
      rows: []
    }
  }

  /* 8) 风向标栏 */
  const snapForVane = readSnapshot(cursor)
  const snapshotVaneByCode = new Map()
  if (snapForVane && snapForVane.final && Array.isArray(snapForVane.final.vane)) {
    for (const r of snapForVane.final.vane) if (r && r.code) snapshotVaneByCode.set(r.code, r)
  }
  const vanePhaseKey =
    key === 'preopen' ? 'preopen' : key === 'auction' || key === 'waiting' ? key : 'post'
  const vaneRows = vaneRowsFrom({
    base: vaneBase,
    quotesByCode,
    todaySet,
    zbSet,
    phaseKey: vanePhaseKey,
    cursor,
    snapshotVaneByCode
  })
  const vanePhaseLabel =
    key === 'preopen'
      ? '待竞价'
      : key === 'auction'
        ? '竞价实时'
        : key === 'waiting'
          ? '9:25 定稿'
          : key === 'lunch'
            ? '11:30 快照'
            : key === 'closed'
              ? weekend
                ? '上一交易日收盘'
                : '已收盘'
              : '盘中实时'
  const refLabel = prevDayPool ? mmdd(prevDayPool.date) : mmdd(addDays(cursor, -1))
  const vaneTab = {
    key: 'vane',
    label: '风向标',
    count: vaneRows.length,
    state: key === 'closed' ? 'result' : key === 'preopen' ? 'idle' : 'live',
    phaseLabel: vanePhaseLabel,
    time: market.now,
    dateLabel: refLabel,
    note:
      key === 'preopen'
        ? `上一交易日（${refLabel}）2 板以上的高标清单；9:15 竞价开始后实时显示它们的竞价涨幅，用来判断情绪风向。`
        : vanePhaseKey === 'post'
          ? `上一交易日（${refLabel}）2 板以上高标今日结果：晋级 = 今日涨停池，炸板 = 今日炸板池，断板 = 两者都不在；竞价涨幅 = 开盘价 vs 昨收（9:25 定稿价就是开盘价）。`
          : `上一交易日（${refLabel}）2 板以上高标今日竞价表现：竞价涨幅为虚拟撮合涨幅（9:25 定稿后为定稿涨幅），只做情绪风向，不是买入信号。`,
    foot:
      '风向标只取上一交易日 2 板以上的主板高标（剔除 ST / 双创 20cm / 北交所），按昨日连板高度、成交额排序，最多 ' +
      VANE_CAP +
      ' 只；没有 2 板以上高标时说明情绪冰点，不硬凑首板。' +
      '换手 = 今日换手率（腾讯行情口径）：竞价阶段为竞价撮合量 / 流通股本，盘中 / 收盘为当日累计换手；盘前没有行情就留空，不补算。',
    rows: vaneRows
  }

  /* 9) 涨停栏 */
  const poolItems = (latest && latest.items) || []
  const limitRows = limitUpRowsFromPool(poolItems)
  const poolIsPrev = !(latest && latest.date === today)
  const limitPhaseLabel = poolIsPrev
    ? `上一交易日涨停池 · ${mmdd(latest && latest.date)}`
    : key === 'waiting'
      ? '今日涨停池 · 9:25 竞价涨停'
      : key === 'morning' || key === 'afternoon'
        ? '今日涨停池 · 实时'
        : key === 'lunch'
          ? '今日涨停池 · 11:30'
          : '今日收盘涨停池'
  const limitTab = {
    key: 'limitUp',
    label: '涨停',
    count: limitRows.length,
    state: poolIsPrev ? 'snapshot' : key === 'morning' || key === 'afternoon' ? 'live' : 'snapshot',
    phaseLabel: limitPhaseLabel,
    time: market.now,
    dateLabel: mmdd(latest && latest.date),
    isPrev: poolIsPrev,
    note: poolIsPrev
      ? `盘前 / 竞价早段显示上一交易日（${mmdd(latest && latest.date)}）涨停池；9:25 东财涨停池更新后切换为今日涨停池。`
      : '东财涨停池实时口径：封单额为东财统计的封板资金，封比 = 封单额 / 流通市值；首封为首次封板时间，炸板为开板次数。含双创 20cm 与北交所（行尾标注），仅作统计，不进入本工具推荐口径。',
    foot:
      '涨停池 = 东方财富涨停池（当日封住涨停的个股）；封单额、首封、炸板次数均为东财口径，和腾讯五档实时买一（封单）可能有差异，以各自来源为准。',
    rows: limitRows
  }

  const tabs = { auction: auctionTab, soon: soonTab, vane: vaneTab, limitUp: limitTab }
  const labels = {
    auction: auctionTab.label,
    soon: soonTab.label,
    vane: vaneTab.label,
    limitUp: limitTab.label
  }
  const states = {
    auction: auctionTab.state,
    soon: soonTab.state,
    vane: vaneTab.state,
    limitUp: limitTab.state
  }
  const counts = {
    auction: auctionTab.count,
    soon: soonTab.count,
    vane: vaneTab.count,
    limitUp: limitTab.count
  }
  let entryKey
  if (key === 'preopen') entryKey = 'limitUp'
  else if (key === 'auction' || key === 'waiting') entryKey = 'auction'
  else if (key === 'morning' || key === 'lunch' || key === 'afternoon') entryKey = soonTab.count > 0 ? 'soon' : 'limitUp'
  else entryKey = 'limitUp'
  const et = tabs[entryKey]
  return {
    builtAt,
    market: { key, label: market.label, live: !!market.live, now: market.now, weekday: market.weekday },
    tradeDate: cursor,
    tradeDateLabel: mmdd(cursor),
    weekend,
    scanOk,
    labels,
    states,
    counts,
    entry: {
      tabKey: entryKey,
      tabLabel: et.label,
      phaseLabel: et.phaseLabel,
      state: et.state,
      total: et.count,
      rows: (et.rows || []).slice(0, 3)
    },
    tabs
  }
}

/* ---------------- 定时记录：9:15–9:30 由 index.js 的定时器调用 ---------------- */

/* data：/api/daban 共享缓存里刚构建好的同一份结果（定时采样复用它，不再重复抓一遍行情）。
   复用时用它的构建时间 builtAt 判定时段：9:24:59 构建的竞价帧即使 9:25:00 才被采样，也仍按 auction 处理。 */
async function recordDabanTick({ dashboard, now, data } = {}) {
  const built = data || (await buildDaban({ dashboard, now }))
  const at = now || (built && built.builtAt ? beijingNow(built.builtAt) : beijingNow())
  const market = marketStatus(at)
  if (market.key !== 'auction' && market.key !== 'waiting') return null
  const today = dateStamp(at)
  const tabA = built && built.tabs && built.tabs.auction
  if (!tabA || tabA.state !== 'live') return null
  const snap = readSnapshot(today) || { date: today, final: null, max: {}, samples: 0 }
  snap.samples = (Number(snap.samples) || 0) + 1
  snap.updatedAt = new Date().toISOString()
  const hms = at.getHours() * 10000 + at.getMinutes() * 100 + at.getSeconds()
  const bumpMax = (rows) => {
    if (!snap.max || typeof snap.max !== 'object') snap.max = {}
    for (const r of rows || []) {
      if (!r || !r.code) continue
      const v = Math.max(Number(r.fund) || 0, Number(r.maxFund) || 0)
      if (!(v > 0)) continue
      if (!(snap.max[r.code] > 0) || v > snap.max[r.code]) snap.max[r.code] = v
    }
  }
  /* 构建时累计的当日最大（含榜外个股）一并落盘；liveMax 只在 buildDaban 里累计，日期必须对得上 */
  const mergeLiveMax = () => {
    if (liveMax.date !== today) return
    if (!snap.max || typeof snap.max !== 'object') snap.max = {}
    for (const code of Object.keys(liveMax.map)) {
      const v = Number(liveMax.map[code])
      if (v > 0 && !(snap.max[code] >= v)) snap.max[code] = v
    }
  }
  if (market.key === 'auction' && hms >= 92000) {
    bumpMax(tabA.rows)
    mergeLiveMax()
  }
  if (market.key === 'waiting' && tabA.synced) {
    bumpMax(tabA.rows)
    mergeLiveMax()
    const hasFinalRows = !!(snap.final && Array.isArray(snap.final.rows) && snap.final.rows.length > 0)
    if (!hasFinalRows) {
      snap.final = {
        capturedAt: new Date().toISOString(),
        hhmm: hhmm(at),
        rows: (tabA.rows || []).map((r) => ({
          code: r.code,
          secid: r.secid,
          name: r.name,
          fund: r.fund,
          ratio: r.ratio,
          pct: r.pct,
          price: r.price,
          limitUp: r.limitUp,
          bid1Vol: r.bid1Vol,
          floatCap: r.floatCap,
          turnover: r.turnover != null ? r.turnover : null,
          amount: r.amount != null && Number.isFinite(Number(r.amount)) ? Number(r.amount) : null,
          totalCap: Number(r.totalCap) > 0 ? Number(r.totalCap) : null,
          maxFund: snap.max && snap.max[r.code] > 0 ? Number(snap.max[r.code]) : null,
          lbc: r.lbc,
          lbcBase: r.lbcBase,
          sector: r.sector
        })),
        vane: ((built.tabs.vane && built.tabs.vane.rows) || []).map((r) => ({
          code: r.code,
          name: r.name,
          lbc: r.lbc,
          sector: r.sector,
          auctionPct: r.auctionPct,
          auctionAmount: r.auctionAmount,
          price: r.price,
          turnover: r.turnover != null ? r.turnover : null
        }))
      }
    }
  }
  writeSnapshot(today, snap)
  /* 9:25 定稿已写盘：顺手把 auction-path 里节流未落盘的路径样本立刻刷盘，弱转强回放不缺最后几秒 */
  if (market.key === 'waiting' && tabA.synced) flushAuctionPath()
  return snap
}

module.exports = {
  buildDaban,
  recordDabanTick,
  readSnapshot,
  auctionRowsFromQuotes,
  attachMaxFund,
  soonRowsFromQuotes,
  zbRowsFromPool,
  limitUpRowsFromPool,
  vaneRowsFrom,
  weakRowsFrom,
  isMainBoard,
  mmdd,
  lastTradingStamp
}
