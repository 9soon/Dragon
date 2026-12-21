'use strict'

const fs = require('fs')
const path = require('path')
const { beijingNow, hhmm, round, is20cmCode, isBseCode } = require('./util')

/**
 * 竞价路径留痕：9:15–9:30 每次轮询把候选的涨幅 / 竞价额记下来。
 *
 * 为什么需要它：
 *  - 单点快照只看“现在 +4%”，看不到 9:15 曾 -3% 再拉起来的水下弱转强；
 *  - 用户看到的“水下竞价弱转强高开”，必须由路径自己证明，不能事后用 K 线倒推；
 *  - 只在试撮 / 锁定 / 定稿三段记录，盘中不记，避免把开盘后的走势混进竞价。
 *
 * 口径：
 *  - lowPct  = 本场竞价记录到的最低涨幅
 *  - lastPct = 最新一次快照涨幅（9:25 后就是撮合价）
 *  - pull    = lastPct - lowPct（从最低点拉起的点数）
 *  - weakToStrong = 最低 ≤ -1% 且最新 ≥ +2% 且拉升 ≥ 3 点
 * 路径是观察证据，不单独构成买入条件，也不改严格三关。
 * 打板竞价栏的「竞价弱转强」排序读 weakToStrongBoard：只认路径里真实记录到的样本，
 * 没记录到就空着，不事后用 K 线 / 收盘价倒推；盘前回放上一交易日时只读盘、不覆盖内存里的当日路径。
 */

const CACHE_DIR = path.join(__dirname, '..', '.cache')
const MAX_CODES = 900
const PERSIST_INTERVAL = 8000
const PATH_STAGES = ['trial', 'locked', 'final']

let currentDay = ''
let paths = new Map()
let persistAt = 0
let dirty = false

function dayFile(day) {
  return path.join(CACHE_DIR, `auction-path-${day}.json`)
}

function normalizeRow(row) {
  return {
    code: String(row.code),
    name: String(row.name || ''),
    firstPct: Number(row.firstPct) || 0,
    minPct: Number(row.minPct) || 0,
    maxPct: Number(row.maxPct) || 0,
    lastPct: Number(row.lastPct) || 0,
    firstAmount: row.firstAmount == null ? null : Number(row.firstAmount),
    lastAmount: row.lastAmount == null ? null : Number(row.lastAmount),
    maxAmount: row.maxAmount == null ? null : Number(row.maxAmount),
    samples: Number(row.samples) || 0,
    firstAt: String(row.firstAt || ''),
    minAt: String(row.minAt || ''),
    maxAt: String(row.maxAt || ''),
    lastAt: String(row.lastAt || '')
  }
}

function parseDayInto(day, into) {
  try {
    const raw = JSON.parse(fs.readFileSync(dayFile(day), 'utf8'))
    if (raw && raw.date === day && Array.isArray(raw.paths)) {
      for (const row of raw.paths) {
        if (!row || !row.code) continue
        into.set(String(row.code), normalizeRow(row))
      }
    }
  } catch (err) {
    /* 首次运行没有文件；损坏也不阻断竞价 */
  }
}

function loadDay(day) {
  if (!day || currentDay === day) return
  currentDay = day
  paths = new Map()
  dirty = false
  parseDayInto(day, paths)
}

/* 只读某一天的路径，不切换 / 不覆盖内存里的当日留痕：
   盘前（回放上一交易日）或盘后读盘时，不能把正在记录的当日内存路径清掉 */
function readDayPaths(day) {
  const d = String(day || '')
  if (!/^\d{8}$/.test(d)) return new Map()
  if (currentDay === d) return paths
  const out = new Map()
  parseDayInto(d, out)
  return out
}

/* 立刻把内存里尚未落盘的路径刷到磁盘（9:25 写定稿快照时调用，避免节流窗口内丢最后几秒样本） */
function flushAuctionPath() {
  if (!dirty || !currentDay) return false
  persist(true)
  return true
}

function persist(force = false) {
  if (!dirty || !currentDay) return
  const now = Date.now()
  if (!force && now - persistAt < PERSIST_INTERVAL) return
  persistAt = now
  dirty = false
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    fs.writeFileSync(
      dayFile(currentDay),
      JSON.stringify({ date: currentDay, savedAt: now, paths: Array.from(paths.values()) }),
      'utf8'
    )
  } catch (err) {
    /* 写盘失败不影响内存路径 */
  }
}

function minuteOf(stamp) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(stamp || ''))
  if (!m) return null
  return Number(m[1]) * 60 + Number(m[2])
}

/* 每个竞价阶段轮询调用一次；只收主板，路径体积可控 */
function recordAuctionPath(date, live, stage) {
  if (!date || !Array.isArray(live) || !live.length) return
  if (!stage || !PATH_STAGES.includes(stage.key)) return
  const nowStamp = hhmm(beijingNow())
  /* 双保险：即使阶段判断被伪造 / 传错时间，也只在北京时间 9:15–9:30 留痕，
   * 避免收盘价、隔夜测试数据混进竞价路径 */
  if (nowStamp < '09:15:00' || nowStamp > '09:30:30') return
  loadDay(String(date))
  const stamp = nowStamp.slice(0, 5)
  for (const c of live) {
    if (!c || !c.code || c.pct == null) continue
    if (is20cmCode(c.code) || isBseCode(c.code)) continue
    let p = paths.get(c.code)
    if (!p) {
      if (paths.size >= MAX_CODES) continue
      p = {
        code: c.code,
        name: c.name || '',
        firstPct: round(c.pct, 2),
        minPct: round(c.pct, 2),
        maxPct: round(c.pct, 2),
        lastPct: round(c.pct, 2),
        firstAmount: c.amount == null ? null : c.amount,
        lastAmount: c.amount == null ? null : c.amount,
        maxAmount: c.amount == null ? null : c.amount,
        samples: 0,
        firstAt: stamp,
        minAt: stamp,
        maxAt: stamp,
        lastAt: stamp
      }
      paths.set(c.code, p)
    }
    p.samples += 1
    p.name = c.name || p.name
    p.lastPct = round(c.pct, 2)
    p.lastAt = stamp
    p.lastAmount = c.amount == null ? null : c.amount
    if (c.pct < p.minPct) {
      p.minPct = round(c.pct, 2)
      p.minAt = stamp
    }
    if (c.pct > p.maxPct) {
      p.maxPct = round(c.pct, 2)
      p.maxAt = stamp
    }
    if (c.amount != null && (p.maxAmount == null || c.amount > p.maxAmount)) {
      p.maxAmount = c.amount
    }
    dirty = true
  }
  persist()
}

function summarize(p) {
  if (!p || p.samples < 1) return null
  const pull = round(p.lastPct - p.minPct, 2)
  const underwater = p.minPct <= -1
  const weakToStrong = underwater && p.lastPct >= 2 && pull >= 3
  const firstMin = minuteOf(p.firstAt)
  const lastMin = minuteOf(p.lastAt)
  const spanMin = firstMin != null && lastMin != null ? Math.max(0, lastMin - firstMin) : 0
  return {
    firstPct: p.firstPct,
    minPct: p.minPct,
    maxPct: p.maxPct,
    lastPct: p.lastPct,
    pull,
    underwater,
    weakToStrong,
    samples: p.samples,
    spanMin,
    firstAt: p.firstAt,
    minAt: p.minAt,
    maxAt: p.maxAt,
    lastAt: p.lastAt,
    firstAmount: p.firstAmount,
    lastAmount: p.lastAmount,
    maxAmount: p.maxAmount,
    /* 9:15 就在记录，才配说“9:15 最低 -X%”；否则只能说“记录到的最低” */
    fromOpen: p.firstAt <= '09:16'
  }
}

function getAuctionPath(date, code) {
  if (!date || !code) return null
  loadDay(String(date))
  return summarize(paths.get(String(code)))
}

/* 供诊断 / 盘后复盘：当天路径条目数与前 5 条弱转强 */
function pathSnapshot(date) {
  if (!date) return { count: 0, weakToStrong: [] }
  loadDay(String(date))
  const rows = Array.from(paths.values()).map(summarize).filter(Boolean)
  return {
    count: rows.length,
    weakToStrong: rows
      .filter((x) => x.weakToStrong)
      .sort((a, b) => b.pull - a.pull)
      .slice(0, 5)
      .map((x) => ({
        minPct: x.minPct,
        lastPct: x.lastPct,
        pull: x.pull,
        firstAt: x.firstAt,
        lastAt: x.lastAt
      }))
  }
}

/* 竞价弱转强榜（观察层）：当日路径里满足「最低 ≤ -1%、最新 ≥ +2%、拉升 ≥ 3 点」的个股。
 * 按拉升点数从高到低（同拉升比最新涨幅，再比竞价额）；pathCount = 当日有路径记录的个股总数，
 * 用来区分「记录了但没有达标」和「根本没记录」——后者不补算、不硬凑。只读，不动内存里的当日路径。 */
function weakToStrongBoard(date, limit = 20) {
  const day = String(date || '')
  const map = readDayPaths(day)
  const rows = []
  for (const p of map.values()) {
    const s = summarize(p)
    if (!s || !s.weakToStrong) continue
    rows.push({
      code: p.code,
      name: p.name,
      firstPct: s.firstPct,
      minPct: s.minPct,
      maxPct: s.maxPct,
      lastPct: s.lastPct,
      pull: s.pull,
      minAt: s.minAt,
      maxAt: s.maxAt,
      lastAt: s.lastAt,
      firstAt: s.firstAt,
      lastAmount: s.lastAmount,
      maxAmount: s.maxAmount,
      samples: s.samples,
      spanMin: s.spanMin,
      fromOpen: s.fromOpen
    })
  }
  rows.sort(
    (a, b) =>
      b.pull - a.pull ||
      b.lastPct - a.lastPct ||
      (Number(b.lastAmount) || 0) - (Number(a.lastAmount) || 0)
  )
  const cap = Number(limit) > 0 ? Math.floor(Number(limit)) : rows.length
  return {
    date: day,
    pathCount: map.size,
    count: rows.length,
    rows: rows.slice(0, cap)
  }
}

module.exports = {
  recordAuctionPath,
  getAuctionPath,
  pathSnapshot,
  weakToStrongBoard,
  flushAuctionPath
}
