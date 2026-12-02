'use strict'

const fs = require('fs')
const path = require('path')
const { scanDecliners, tencentKline } = require('./eastmoney')
const { beijingNow, dateStamp, round, num, is20cmCode, isBseCode } = require('./util')

/**
 * 反包观察池：收盘后预建“昨天大跌、但前期有涨幅 / 涨停”的名单。
 *
 * 为什么不能只在竞价时扫涨幅榜：
 *  - 城地香江 12/1 跌 -9.26%，12/2 竞价 +4% 反包；涨幅榜前 80 里偶尔有，但不稳定；
 *  - 竞价硬条件还要求 fromPool（昨日涨停），大跌票永远进不了确认层；
 *  - 所以先按“昨日跌幅榜 + 前期强度”预建池子，第二天 9:15–9:25 只用竞价路径确认，
 *    不改变严格三关，也不把反包票混进隔夜三强。
 *
 * 入围（收盘口径）：
 *  - 主板，非 20cm / 北交所，非 ST
 *  - 当日跌幅 ≤ -5%
 *  - 当日成交 ≥ 1 亿，流通市值 10–300 亿
 *  - 前 10 个交易日涨幅 ≥ 20%，或前 10 日至少 1 次涨停
 *
 * 次日 9:15–9:25 还要路径确认：最低 ≤ -1% → 最新 +2% 以上且拉升 ≥ 3 点，
 * 外加竞价额 / 板块共振，才进入“竞价反包”预警，不是看到池子就买。
 */

const WATCH_FILE = path.join(__dirname, '..', '.cache', 'reversal-watch.json')
const WATCH_VERSION = 1
const MAX_CANDIDATES = 90
const MAX_ITEMS = 60
const MIN_DROP = -5
const MIN_AMOUNT = 1e8
const MIN_FLOAT = 10e8
const MAX_FLOAT = 300e8
const MIN_RUN_PCT = 20
const STALE_MS = 1000 * 60 * 60 * 96

let memory = null
let diskLoaded = false
let building = null
let triedAt = 0

function loadDisk() {
  if (diskLoaded) return
  diskLoaded = true
  try {
    const raw = JSON.parse(fs.readFileSync(WATCH_FILE, 'utf8'))
    if (!raw || !Array.isArray(raw.items)) return
    memory = {
      version: num(raw.version, WATCH_VERSION),
      sourceDate: String(raw.sourceDate || ''),
      builtAt: num(raw.builtAt, 0),
      items: raw.items
        .filter((x) => x && /^\d{6}$/.test(String(x.code || '')))
        .map((x) => ({
          code: String(x.code),
          secid: String(x.secid || ''),
          name: String(x.name || ''),
          sector: String(x.sector || ''),
          prevPct: num(x.prevPct, null),
          amount: num(x.amount, null),
          turnover: num(x.turnover, null),
          floatCap: num(x.floatCap, null),
          runPct: num(x.runPct, 0),
          ztCount: num(x.ztCount, 0),
          prevClose: num(x.prevClose, null)
        }))
    }
  } catch (err) {
    /* 没有缓存就从空开始 */
  }
}

/* 竞价 / 盘中只读：sourceDate 必须是已经收盘的上一场，才允许给今天用 */
function getReversalWatch(date) {
  loadDisk()
  if (!memory || !memory.items.length) return null
  if (!date || String(memory.sourceDate) >= String(date)) return null
  if (!memory.builtAt || Date.now() - memory.builtAt > STALE_MS) return null
  return memory
}

/* 盘后展示用：不管日期是否已经跨过，都返回当前缓存 */
function peekReversalWatch() {
  loadDisk()
  if (!memory || !memory.items.length) return null
  if (!memory.builtAt || Date.now() - memory.builtAt > STALE_MS) return null
  return memory
}

async function klineStats(secid, sourceDate) {
  const bars = await tencentKline(secid, 30)
  if (!Array.isArray(bars) || bars.length < 7) return null
  const prior = bars.filter((b) => b.date && b.date < sourceDate)
  if (prior.length < 6) return null
  const window = prior.slice(-10)
  const base = prior[Math.max(0, prior.length - 11)]
  const last = prior[prior.length - 1]
  if (!base || !last || !base.close || !last.close) return null
  const runPct = (last.close / base.close - 1) * 100
  let ztCount = 0
  for (const bar of window) {
    const idx = prior.indexOf(bar)
    const prev = idx > 0 ? prior[idx - 1] : null
    if (!prev || !prev.close) continue
    if (bar.close / prev.close - 1 >= 0.097) ztCount += 1
  }
  return { runPct, ztCount, prevClose: last.close }
}

async function buildReversalWatch({ date, now = beijingNow() } = {}) {
  const sourceDate = String(date || dateStamp(now))
  const scan = await scanDecliners(260)
  const raw = (scan.items || []).filter((q) => {
    if (!q || !q.code || !/^\d{6}$/.test(q.code)) return false
    if (is20cmCode(q.code) || isBseCode(q.code)) return false
    if (q.pct == null || q.pct > MIN_DROP) return false
    if (q.amount == null || q.amount < MIN_AMOUNT) return false
    if (q.floatCap == null || q.floatCap < MIN_FLOAT || q.floatCap > MAX_FLOAT) return false
    return true
  })
  raw.sort((a, b) => (b.amount || 0) - (a.amount || 0))
  const candidates = raw.slice(0, MAX_CANDIDATES)

  const items = []
  const concurrency = 6
  for (let i = 0; i < candidates.length; i += concurrency) {
    const chunk = candidates.slice(i, i + concurrency)
    const stats = await Promise.all(
      chunk.map((q) =>
        klineStats(q.secid || `${/^6/.test(q.code) ? 1 : 0}.${q.code}`, sourceDate).catch(() => null)
      )
    )
    chunk.forEach((q, j) => {
      const st = stats[j]
      if (!st) return
      if (st.runPct < MIN_RUN_PCT && st.ztCount < 1) return
      items.push({
        code: q.code,
        secid: q.secid || `${/^6/.test(q.code) ? 1 : 0}.${q.code}`,
        name: q.name || q.code,
        sector: q.industry || '',
        prevPct: round(q.pct, 2),
        amount: q.amount,
        turnover: q.turnover == null ? null : round(q.turnover, 2),
        floatCap: q.floatCap,
        runPct: round(st.runPct, 1),
        ztCount: st.ztCount,
        prevClose: st.prevClose
      })
    })
  }

  items.sort(
    (a, b) => b.ztCount - a.ztCount || b.runPct - a.runPct || (b.amount || 0) - (a.amount || 0)
  )
  const next = {
    version: WATCH_VERSION,
    sourceDate,
    builtAt: Date.now(),
    items: items.slice(0, MAX_ITEMS)
  }
  memory = next
  diskLoaded = true
  try {
    fs.mkdirSync(path.dirname(WATCH_FILE), { recursive: true })
    fs.writeFileSync(WATCH_FILE, JSON.stringify(next, null, 2), 'utf8')
  } catch (err) {
    /* 写盘失败仍保留内存池 */
  }
  return next
}

/* 收盘后由 dashboard / auction 请求顺带触发；不阻塞主流程，失败静默，
 * 页面上会明确显示“反包池未备好”，而不是假装有数据。 */
function ensureReversalWatch(date, now = beijingNow()) {
  loadDisk()
  const sourceDate = String(date || dateStamp(now))
  if (memory && memory.sourceDate === sourceDate && memory.items.length) return building
  const mins = now.getHours() * 60 + now.getMinutes()
  if (mins < 15 * 60 || mins > 23 * 60 + 59) return building
  if (building) return building
  if (Date.now() - triedAt < 120000) return building
  triedAt = Date.now()
  building = buildReversalWatch({ date: sourceDate, now })
    .catch(() => null)
    .then((res) => {
      building = null
      return res
    })
  return building
}

module.exports = {
  getReversalWatch,
  peekReversalWatch,
  ensureReversalWatch,
  buildReversalWatch
}
