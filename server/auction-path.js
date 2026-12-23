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
 *  - 旧观察口径 weakToStrong = 最低 ≤ -1% 且最新 ≥ +2% 且拉升 ≥ 3 点（竞价中给其它观察模块用）
 *
 * 打板竞价栏的「竞价弱转强」榜（weakToStrongBoard）是新口径：只在 9:25 集合竞价定稿后出榜。
 *  - 定稿必须带 quotePhase='auction-final'（9:25 定稿价 / 集合竞价成交额）才认，只写第一次，不覆盖；
 *  - 入榜 = 定稿弱转强（最低 ≤ -1%、定稿 ≥ +2%、拉升 ≥ 3 点）+ 防闪刺（9:20 后最高到定稿回落 ≤ 1 点，
 *    且站上 +2% 已连续 ≥ 30 秒、≥ 3 次采样）+ 资金合理（竞价额 ≥ 500 万，竞价换手率 0.15%–5%）；
 *  - 9:15–9:25 只记录路径不出榜；没采到 9:25 定稿的旧路径不补算，不事后用 K 线 / 收盘价倒推；
 *  - 盘前回放上一交易日时只读盘、不覆盖内存里的当日路径。
 */

const CACHE_DIR = path.join(__dirname, '..', '.cache')
const MAX_CODES = 900
const PERSIST_INTERVAL = 8000
const PATH_STAGES = ['trial', 'locked', 'final']

/* 竞价弱转强定稿榜口径（自定观察过滤，不冒充任何第三方字段） */
const WEAK_RULE = {
  minPct: -1, // 路径记录到的最低涨幅 ≤ -1%
  finalMinPct: 2, // 9:25 定稿涨幅 ≥ +2%
  minPull: 3, // 定稿 − 最低 ≥ 3 个百分点
  maxDropFromLockedMax: 1, // 9:20 后最高 → 9:25 定稿回落 ≤ 1 个百分点（防冲高回落）
  minSustainSec: 30, // 站上 +2% 到 9:25 定稿至少持续 30 秒（防一秒拉高）
  minSustainSamples: 3, // 且至少 3 次连续采样（约 1 秒一次）
  minAmount: 5e6, // 9:25 集合竞价成交额 ≥ 500 万元
  minTurnover: 0.15, // 竞价换手率（竞价额 / 流通市值）≥ 0.15%
  maxTurnover: 5 // 竞价换手率 ≤ 5%
}

let currentDay = ''
let paths = new Map()
let persistAt = 0
let dirty = false

function dayFile(day) {
  return path.join(CACHE_DIR, `auction-path-${day}.json`)
}

function finiteOrNull(v) {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function roundOrNull(v, digits = 2) {
  const n = finiteOrNull(v)
  return n == null ? null : round(n, digits)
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
    lastAt: String(row.lastAt || ''),
    /* 以下为 9:25 定稿口径字段；旧文件没有就保持 null / 0，不事后补算 */
    finalPct: roundOrNull(row.finalPct, 2),
    finalPrice: roundOrNull(row.finalPrice, 2),
    finalAmount: finiteOrNull(row.finalAmount),
    finalFloatCap: finiteOrNull(row.finalFloatCap),
    finalTurnover: roundOrNull(row.finalTurnover, 3),
    finalAt: String(row.finalAt || ''),
    finalStreak: Math.max(0, Math.floor(Number(row.finalStreak) || 0)),
    finalSustainSec: Math.max(0, Math.round(Number(row.finalSustainSec) || 0)),
    lockedMaxPct: roundOrNull(row.lockedMaxPct, 2),
    lockedMaxAt: String(row.lockedMaxAt || ''),
    aboveSinceAt: String(row.aboveSinceAt || ''),
    aboveStreak: Math.max(0, Math.floor(Number(row.aboveStreak) || 0)),
    aboveSamples: Math.max(0, Math.floor(Number(row.aboveSamples) || 0))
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

/* 当日 / 某日已有路径记录的代码（只读，不切日、不覆盖内存）：
   竞价阶段把它并入行情采样，避免个股掉出涨幅榜后路径停更、9:25 拿不到定稿 */
function listPathCodes(date) {
  const out = []
  const map = readDayPaths(String(date || ''))
  for (const p of map.values()) {
    if (!p || !p.code) continue
    out.push({ code: p.code, name: p.name || '' })
  }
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

function secondsOf(stamp) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(stamp || ''))
  if (!m) return null
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0)
}

/* 每个竞价阶段轮询调用一次；只收主板，路径体积可控。
   opts.now 仅用于单测固定时间；生产调用不传，取 beijingNow()。 */
function recordAuctionPath(date, live, stage, opts = {}) {
  if (!date || !Array.isArray(live) || !live.length) return
  if (!stage || !PATH_STAGES.includes(stage.key)) return
  const now = opts && opts.now instanceof Date ? opts.now : beijingNow()
  const nowStamp = hhmm(now)
  /* 双保险：即使阶段判断被伪造 / 传错时间，也只在北京时间 9:15–9:30 留痕，
   * 避免收盘价、隔夜测试数据混进竞价路径 */
  if (nowStamp < '09:15:00' || nowStamp > '09:30:30') return
  const day = String(date)
  loadDay(day)
  const stamp = nowStamp.slice(0, 5)
  const nowSec = secondsOf(nowStamp)
  for (const c of live) {
    if (!c || !c.code || c.pct == null) continue
    if (is20cmCode(c.code) || isBseCode(c.code)) continue
    const pct = round(Number(c.pct), 2)
    if (!Number.isFinite(pct)) continue
    let p = paths.get(c.code)
    if (!p) {
      if (paths.size >= MAX_CODES) continue
      p = {
        code: c.code,
        name: c.name || '',
        firstPct: pct,
        minPct: pct,
        maxPct: pct,
        lastPct: pct,
        firstAmount: c.amount == null ? null : Number(c.amount),
        lastAmount: c.amount == null ? null : Number(c.amount),
        maxAmount: c.amount == null ? null : Number(c.amount),
        samples: 0,
        firstAt: stamp,
        minAt: stamp,
        maxAt: stamp,
        lastAt: stamp,
        finalPct: null,
        finalPrice: null,
        finalAmount: null,
        finalFloatCap: null,
        finalTurnover: null,
        finalAt: '',
        finalStreak: 0,
        finalSustainSec: 0,
        lockedMaxPct: null,
        lockedMaxAt: '',
        aboveSinceAt: '',
        aboveStreak: 0,
        aboveSamples: 0
      }
      paths.set(c.code, p)
    }
    p.samples += 1
    p.name = c.name || p.name
    p.lastPct = pct
    p.lastAt = stamp
    p.lastAmount = c.amount == null ? null : Number(c.amount)
    if (pct < p.minPct) {
      p.minPct = pct
      p.minAt = stamp
    }
    if (pct > p.maxPct) {
      p.maxPct = pct
      p.maxAt = stamp
    }
    if (c.amount != null && (p.maxAmount == null || Number(c.amount) > p.maxAmount)) {
      p.maxAmount = Number(c.amount)
    }

    /* 9:25 定稿口径：只认当日竞价真实样本（带 quotePhase 时要求 auction / auction-final；
       缺省视为旧调用，只记连续站上与锁定段，不写定稿） */
    const phase = String(c.quotePhase || '')
    const quoteDate = String(c.quoteDate || '')
    const dateOk = !quoteDate || quoteDate === day
    const phaseOk = phase === '' || phase === 'auction' || phase === 'auction-final'
    if (dateOk && phaseOk) {
      const isFinalQuote = phase === 'auction-final'
      const post920 = isFinalQuote || ((stage.key === 'locked' || stage.key === 'final') && phase !== 'prev')
      /* 9:20 后最高：用于判「冲高回落 / 一秒拉高又掉下去」；9:25 定稿写入后冻结，不再被定稿后的帧改写 */
      if (post920 && p.finalPct == null && (p.lockedMaxPct == null || pct > p.lockedMaxPct)) {
        p.lockedMaxPct = pct
        p.lockedMaxAt = stamp
      }
      /* 站上 +2% 的连续样本：记录从何时开始、连续几次采样（断掉就清零重来） */
      if (pct >= WEAK_RULE.finalMinPct) {
        if (!(p.aboveStreak > 0) || !p.aboveSinceAt) {
          p.aboveSinceAt = nowStamp
          p.aboveStreak = 1
        } else {
          p.aboveStreak += 1
        }
        p.aboveSamples += 1
      } else {
        p.aboveStreak = 0
        p.aboveSinceAt = ''
      }
      /* 9:25 集合竞价定稿：只认 quotePhase='auction-final' 的那一帧，只写第一次，之后不覆盖 */
      if (isFinalQuote && p.finalPct == null) {
        const amount = finiteOrNull(c.amount)
        const floatCap = finiteOrNull(c.floatCap)
        const cap = floatCap != null && floatCap > 0 ? floatCap : null
        let turnover = null
        if (amount != null && cap) {
          turnover = round((amount / cap) * 100, 3)
        } else {
          const t = finiteOrNull(c.turnover)
          if (t != null && t >= 0) turnover = round(t, 3)
        }
        const since = secondsOf(p.aboveSinceAt)
        p.finalPct = pct
        p.finalPrice = roundOrNull(c.price, 2)
        p.finalAmount = amount
        p.finalFloatCap = cap
        p.finalTurnover = turnover
        p.finalAt = nowStamp
        p.finalStreak = pct >= WEAK_RULE.finalMinPct ? p.aboveStreak : 0
        p.finalSustainSec =
          pct >= WEAK_RULE.finalMinPct && since != null && nowSec != null
            ? Math.max(0, nowSec - since)
            : 0
      }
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
    /* 9:25 定稿相关（旧路径文件没有就是 null / 0） */
    finalPct: finiteOrNull(p.finalPct),
    finalAmount: finiteOrNull(p.finalAmount),
    finalTurnover: finiteOrNull(p.finalTurnover),
    finalAt: p.finalAt || '',
    lockedMaxPct: finiteOrNull(p.lockedMaxPct),
    finalStreak: Number(p.finalStreak) || 0,
    finalSustainSec: Number(p.finalSustainSec) || 0,
    /* 9:15 就在记录，才配说“9:15 最低 -X%”；否则只能说“记录到的最低” */
    fromOpen: p.firstAt <= '09:16'
  }
}

/* 9:25 定稿弱转强判定：返回通过 / 卡在哪一步（for 榜单解释空态用） */
function judgeWeakFinal(p) {
  const finalPct = finiteOrNull(p && p.finalPct)
  if (finalPct == null) return { ok: false, reason: 'noFinal' }
  const minPct = finiteOrNull(p.minPct)
  const pull = minPct == null ? null : round(finalPct - minPct, 2)
  if (
    minPct == null ||
    !(minPct <= WEAK_RULE.minPct) ||
    !(finalPct >= WEAK_RULE.finalMinPct) ||
    pull < WEAK_RULE.minPull
  ) {
    return { ok: false, reason: 'notWeak', pull }
  }
  const lockedMaxPct = finiteOrNull(p.lockedMaxPct)
  const drop = lockedMaxPct == null ? null : round(lockedMaxPct - finalPct, 2)
  const sustainSec = Math.max(0, Number(p.finalSustainSec) || 0)
  const streak = Math.max(0, Math.floor(Number(p.finalStreak) || 0))
  if (
    lockedMaxPct == null ||
    drop == null ||
    drop > WEAK_RULE.maxDropFromLockedMax ||
    sustainSec < WEAK_RULE.minSustainSec ||
    streak < WEAK_RULE.minSustainSamples
  ) {
    return { ok: false, reason: 'flash', lockedMaxPct, drop, sustainSec, streak }
  }
  const amount = finiteOrNull(p.finalAmount)
  const floatCap = finiteOrNull(p.finalFloatCap)
  let turnover = finiteOrNull(p.finalTurnover)
  if (amount != null && floatCap != null && floatCap > 0) {
    turnover = round((amount / floatCap) * 100, 3)
  }
  if (
    amount == null ||
    amount < WEAK_RULE.minAmount ||
    turnover == null ||
    turnover < WEAK_RULE.minTurnover ||
    turnover > WEAK_RULE.maxTurnover
  ) {
    return { ok: false, reason: 'fund', amount, turnover }
  }
  return { ok: true, reason: 'pass', pull, lockedMaxPct, drop, sustainSec, streak, amount, floatCap, turnover }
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

/* 竞价弱转强定稿榜（观察层）：只认 9:25 定稿（quotePhase='auction-final'）那一帧，
   再按「定稿弱转强 + 防闪刺 + 资金合理」过滤。9:15–9:25 只记录路径不出榜；
   旧路径没有 finalPct 就计入 rejected.noFinal，不事后补算。
   排序：拉升点数 → 定稿涨幅 → 竞价额。只读，不动内存里的当日路径。 */
function weakToStrongBoard(date, limit = 20) {
  const day = String(date || '')
  const map = readDayPaths(day)
  const rows = []
  const rejected = { noFinal: 0, notWeak: 0, flash: 0, fund: 0 }
  let finalCount = 0
  for (const p of map.values()) {
    if (!p || !p.code) continue
    const j = judgeWeakFinal(p)
    if (j.reason === 'noFinal') {
      rejected.noFinal += 1
      continue
    }
    finalCount += 1
    if (!j.ok) {
      if (rejected[j.reason] != null) rejected[j.reason] += 1
      continue
    }
    const firstMin = minuteOf(p.firstAt)
    const lastMin = minuteOf(p.lastAt)
    const spanMin = firstMin != null && lastMin != null ? Math.max(0, lastMin - firstMin) : 0
    rows.push({
      code: p.code,
      name: p.name || '',
      firstPct: p.firstPct,
      minPct: p.minPct,
      maxPct: p.maxPct,
      pull: j.pull,
      finalPct: finiteOrNull(p.finalPct),
      finalPrice: finiteOrNull(p.finalPrice),
      finalAmount: j.amount,
      finalFloatCap: j.floatCap,
      finalTurnover: j.turnover,
      finalAt: p.finalAt || '',
      finalStreak: j.streak,
      finalSustainSec: j.sustainSec,
      lockedMaxPct: j.lockedMaxPct,
      lockedMaxAt: p.lockedMaxAt || '',
      dropFromLockedMax: j.drop,
      minAt: p.minAt || '',
      maxAt: p.maxAt || '',
      firstAt: p.firstAt || '',
      lastAt: p.lastAt || '',
      lastPct: p.lastPct,
      lastAmount: finiteOrNull(p.lastAmount),
      maxAmount: finiteOrNull(p.maxAmount),
      samples: Number(p.samples) || 0,
      spanMin,
      fromOpen: p.firstAt <= '09:16'
    })
  }
  rows.sort(
    (a, b) =>
      b.pull - a.pull ||
      b.finalPct - a.finalPct ||
      (Number(b.finalAmount) || 0) - (Number(a.finalAmount) || 0)
  )
  const cap = Number(limit) > 0 ? Math.floor(Number(limit)) : rows.length
  return {
    date: day,
    pathCount: map.size,
    finalCount,
    count: rows.length,
    rejected,
    rows: rows.slice(0, cap)
  }
}

module.exports = {
  recordAuctionPath,
  getAuctionPath,
  pathSnapshot,
  weakToStrongBoard,
  flushAuctionPath,
  listPathCodes,
  judgeWeakFinal,
  WEAK_RULE
}
