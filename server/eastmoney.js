'use strict'

const fs = require('fs')
const path = require('path')
const { fetchJson, requestRaw, cached, num, round, dateStamp, addDays, isWeekend, sleep, beijingNow } = require('./util')

const UT_QUOTE = 'fa5fd1943c7b386f172d6893dbfba10b'
const UT_FLOW = 'b2884a393a59ad64002292a3e90d46a5'
const UT_POOL = '7eea3edcaed734bea9cbfc24409ed989'

const QUOTE_FIELDS =
  'f1,f2,f3,f4,f5,f6,f8,f10,f12,f13,f14,f15,f16,f17,f18,f20,f21,f62,f100,f184,' +
  'f104,f105,f128,f136,f140,f164,f174'
const BOARD_FIELDS =
  'f3,f12,f14,f62,f104,f105,f128,f136,f140,f164,f174,f184'

/* 部分网络下 push2 / push2his 的 CDN 节点会被重置，push2test 与主站同源同数据，作为自动兜底 */
const EM_FALLBACK_HOSTS = {
  'push2.eastmoney.com': 'push2test.eastmoney.com',
  'push2his.eastmoney.com': 'push2test.eastmoney.com'
}
/* 主节点被重置后 2 分钟内直接走备用节点，避免每次请求都白等一次失败 */
const hostDownUntil = new Map()

function fallbackUrl(url) {
  try {
    const u = new URL(url)
    const host = EM_FALLBACK_HOSTS[u.host]
    if (!host) return null
    u.host = host
    return { host: new URL(url).host, alt: u.toString() }
  } catch (e) {
    return null
  }
}

async function emFetch(url, opts = {}) {
  const fb = fallbackUrl(url)
  if (fb && (hostDownUntil.get(fb.host) || 0) > Date.now()) {
    return fetchJson(fb.alt, opts)
  }
  try {
    const data = await fetchJson(url, opts)
    if (fb) hostDownUntil.delete(fb.host)
    return data
  } catch (err) {
    if (!fb) throw err
    try {
      const data = await fetchJson(fb.alt, opts)
      hostDownUntil.set(fb.host, Date.now() + 1000 * 120)
      return data
    } catch (err2) {
      err2.message = `${err.message}；备用节点失败：${err2.message}`
      throw err2
    }
  }
}

const POOL_PAGE_SIZE = 1000
const POOL_TOPUP_SIZES = [500, 300, 200]
const POOL_MAX_PAGES = 4

async function fetchPoolPage(action, date, pageIndex, pageSize = POOL_PAGE_SIZE, sort = 'fbt%3Aasc') {
  const url =
    `https://push2ex.eastmoney.com/${action}?ut=${UT_POOL}&dpt=wz.ztzt` +
    `&Pageindex=${pageIndex}&pagesize=${pageSize}&sort=${sort}&date=${date}&_=${Date.now()}`
  const json = await fetchJson(url, { timeout: 12000 })
  if (!json || json.rc !== 0 || !json.data) {
    return { total: 0, list: [], qdate: '' }
  }
  return {
    total: num(json.data.tc, 0),
    list: Array.isArray(json.data.pool) ? json.data.pool : [],
    qdate: String(json.data.qdate || '')
  }
}

async function getPool(date, kind = 'zt') {
  const today = dateStamp(new Date())
  const ttl = date === today ? 8000 : 1000 * 60 * 60
  return cached(`pool:${kind}:${date}`, ttl, async () => {
    const action =
      kind === 'zb' ? 'getTopicZBPool' : kind === 'dt' ? 'getTopicDTPool' : 'getTopicZTPool'
    /* 跌停池不认 fbt（首次封板时间）排序：带 fbt:asc 时 tc 有值但 pool 返回空，
       导致情绪里的跌停数、复盘跌停榜、跌停反包弱转强全部缺失。跌停池固定用 fund:asc。 */
    const sort = kind === 'dt' ? 'fund%3Aasc' : 'fbt%3Aasc'
    /* 东方财富涨停池在涨停家数较多时会截断 / 重复：11-27 实际 417 家，
       pagesize=300 只回 300 家；单页 1000 又会因排序并列漏掉部分代码。
       先取 1000 条，再按 tc 用 500 / 200 的页大小补取，按代码去重。 */
    const poolMap = new Map()
    let total = 0
    let qdate = ''
    const first = await fetchPoolPage(action, date, 0, POOL_PAGE_SIZE, sort)
    total = Math.max(total, first.total)
    qdate = first.qdate || qdate
    for (const x of first.list) poolMap.set(String(x.c || ''), x)

    if (poolMap.size < total) {
      for (const size of POOL_TOPUP_SIZES) {
        if (poolMap.size >= total) break
        for (let page = 0; page < POOL_MAX_PAGES && poolMap.size < total; page++) {
          const next = await fetchPoolPage(action, date, page, size, sort)
          total = Math.max(total, next.total)
          qdate = next.qdate || qdate
          for (const x of next.list) poolMap.set(String(x.c || ''), x)
          if (next.list.length < size) break
        }
      }
    }

    const list = Array.from(poolMap.values())
    if (!list.length) return { date, total, items: [] }
    return {
      date,
      marketDate: qdate || date,
      total: Math.max(total, list.length),
      items: list.map((x) => normalizePoolItem(x, kind))
    }
  })
}

function normalizePoolItem(x, kind) {
  const market = x.m === 1 ? 1 : 0
  const rawPrice = num(x.p, 0)
  return {
    code: String(x.c || ''),
    market,
    secid: `${market}.${x.c}`,
    name: String(x.n || ''),
    price: rawPrice / 1000,
    pct: num(x.zdp, 0),
    amount: num(x.amount, 0),
    floatCap: num(x.ltsz, 0),
    totalCap: num(x.tshare, 0),
    turnover: num(x.hs, 0),
    lbc: Math.max(1, num(x.lbc, 1)),
    firstSeal: num(x.fbt, 0),
    lastSeal: num(x.lbt, 0),
    sealFund: kind === 'zt' ? num(x.fund, 0) : 0,
    blowCount: num(x.zbc, 0),
    sector: String(x.hybk || ''),
    ztDays: num(x.zttj && x.zttj.days, 0),
    ztCount: num(x.zttj && x.zttj.ct, 0),
    limitPrice: kind === 'zb' ? num(x.ztp, 0) / 1000 : num(x.p, 0) / 1000
  }
}

async function findPoolBack(date, { includeSelf = true, maxBack = 12 } = {}) {
  let cursor = includeSelf ? date : addDays(date, -1)
  for (let i = 0; i < maxBack; i++) {
    if (!isWeekend(cursor)) {
      const pool = await getPool(cursor, 'zt')
      if (pool.items.length) return { ...pool, date: cursor }
    }
    cursor = addDays(cursor, -1)
  }
  return null
}

async function getLatestTradingPool(today) {
  return findPoolBack(today, { includeSelf: true, maxBack: 12 })
}

async function getPrevTradingPool(date) {
  return findPoolBack(date, { includeSelf: false, maxBack: 10 })
}

const catalogFile = path.join(__dirname, 'data', 'boards.json')
let catalogCache = null
let liveBoards = null
let liveBoardsAt = 0
let lastBoardTry = 0
let boardRefreshing = false

function loadBoardCatalog() {
  if (catalogCache) return catalogCache
  try {
    const raw = JSON.parse(require('fs').readFileSync(catalogFile, 'utf8'))
    catalogCache = (raw.boards || []).map((b) => normalizeBoard(b))
  } catch (err) {
    catalogCache = []
  }
  return catalogCache
}

function normalizeBoard(b) {
  return {
    code: String(b.f12 || b.code || ''),
    name: String(b.f14 || b.name || ''),
    secid: `90.${b.f12 || b.code}`,
    pct: num(b.f3, null),
    todayFlow: num(b.f62, null),
    /* 备用节点会把 f164/f174 填成今日值；5 日累计只认日线资金历史 */
    flow5d: null,
    flow10d: null,
    flowPct: num(b.f184, null),
    upCount: num(b.f104, null),
    downCount: num(b.f105, null),
    leadName: String(b.f128 || ''),
    leadCode: String(b.f140 || ''),
    leadPct: num(b.f136, null)
  }
}

async function refreshBoardsInBackground() {
  if (boardRefreshing || Date.now() - lastBoardTry < 1000 * 60) return
  boardRefreshing = true
  lastBoardTry = Date.now()
  try {
    const first = await fetchBoardPage(1)
    const total = first.total || (first.items || []).length
    if (!total) throw new Error('板块目录为空')
    const pages = Math.max(1, Math.ceil(total / 500))
    const items = first.items.slice()
    for (let p = 2; p <= pages; p++) {
      const page = await fetchBoardPage(p)
      items.push(...(page.items || []))
    }
    if (items.length < 50) throw new Error('板块目录异常')
    liveBoards = items.map(normalizeBoard)
    liveBoardsAt = Date.now()
  } catch (err) {
    /* 内置目录兜底；接口恢复后会自动替换 */
  } finally {
    boardRefreshing = false
  }
}

function mergeBoards(live, catalog) {
  const map = new Map()
  for (const b of catalog) map.set(b.code, b)
  for (const b of live) {
    const prev = map.get(b.code)
    map.set(b.code, prev ? { ...prev, ...b } : b)
  }
  return Array.from(map.values())
}

async function getBoards() {
  const catalog = loadBoardCatalog()
  if (liveBoards) {
    /* 线上目录可能只抓到部分行业，内置目录兜底补全，
     * 否则板块映射会时有时无（资金证据跟着变 unknown） */
    if (Date.now() - liveBoardsAt >= 1000 * 60 * 30) refreshBoardsInBackground()
    return mergeBoards(liveBoards, catalog)
  }
  refreshBoardsInBackground()
  return catalog
}

async function getBoardQuotes(boardSecids) {
  if (!boardSecids || !boardSecids.length) return []
  const result = await batchQuotes(boardSecids)
  return result.items || []
}

/* ===== 板块抢筹榜 / 题材库数据源 =====
   - getBoardUniverse：行业 / 概念板块全量列表（东财 clist，含涨幅、主力净额、成交额、涨跌家数、领涨股）
   - getStockIndustryNames：个股 f100 二级行业名集合（全市场 128 个），用来把 496 个行业板块里
     「计算机 / 软件开发 / 横向通用软件」这类多级重复的板块筛掉，只保留不重叠的二级行业
   - getBoardMemberCodes：概念板块成分股代码（题材库统计涨停家数用） */

const RADAR_BOARD_FIELDS = 'f2,f3,f6,f8,f12,f14,f20,f62,f104,f105,f128,f136,f140,f184,f124'

async function fetchRadarBoardPage(kind, page, pageSize) {
  const fsQuery = kind === 'concept' ? 'm:90+t:3+f:!50' : 'm:90+t:2+f:!50'
  const url =
    `https://push2.eastmoney.com/api/qt/clist/get?pn=${page}&pz=${pageSize}&po=1&np=1` +
    `&ut=${UT_QUOTE}&fltt=2&invt=2&fid=f3&fs=${fsQuery}&fields=${RADAR_BOARD_FIELDS}&_=${Date.now()}`
  const json = await emFetch(url, { timeout: 10000 })
  const data = json && json.data
  return {
    total: num(data && data.total, 0),
    items: (data && Array.isArray(data.diff) ? data.diff : []) || []
  }
}

function normalizeRadarBoard(d) {
  const stamp = num(d.f124, null)
  return {
    code: String(d.f12 || ''),
    name: String(d.f14 || ''),
    pct: num(d.f3, null),
    amount: num(d.f6, null),
    turnover: num(d.f8, null),
    totalCap: num(d.f20, null),
    flow: num(d.f62, null),
    mainPct: num(d.f184, null),
    up: num(d.f104, null),
    down: num(d.f105, null),
    leadName: String(d.f128 || ''),
    leadPct: num(d.f136, null),
    leadCode: String(d.f140 || ''),
    ts: stamp && stamp > 1e9 ? stamp * 1000 : null
  }
}

async function getBoardUniverse(kind = 'industry') {
  const isConcept = kind === 'concept'
  const key = isConcept ? 'concept' : 'industry'
  return cached(`radar:universe:${key}`, 4000, async () => {
    const first = await fetchRadarBoardPage(key, 1, 500)
    let raw = first.items.slice()
    if (first.total > raw.length) {
      const pages = Math.min(4, Math.ceil(first.total / 500))
      for (let p = 2; p <= pages; p++) {
        const next = await fetchRadarBoardPage(key, p, 500)
        raw = raw.concat(next.items)
      }
    }
    const seen = new Set()
    const items = []
    raw.forEach((d) => {
      const b = normalizeRadarBoard(d)
      if (!/^BK\d{4}$/.test(b.code) || !b.name || seen.has(b.code)) return
      seen.add(b.code)
      items.push(b)
    })
    return { items, at: Date.now() }
  })
}

const RADAR_INDUSTRY_FILE = path.join(__dirname, '..', '.cache', 'radar-industry-names.json')
let radarIndustryCache = null

/* 全市场个股 f100 行业名（二级行业，不重叠）；落盘 7 天，冷启动不必等 5000 行列表 */
async function getStockIndustryNames() {
  if (radarIndustryCache && Date.now() - radarIndustryCache.at < 1000 * 60 * 30) {
    return radarIndustryCache.names
  }
  try {
    const disk = JSON.parse(fs.readFileSync(RADAR_INDUSTRY_FILE, 'utf8'))
    if (disk && Array.isArray(disk.names) && disk.names.length >= 80 && Date.now() - num(disk.at, 0) < 1000 * 60 * 60 * 24 * 7) {
      radarIndustryCache = { names: disk.names, at: Date.now() }
      return disk.names
    }
  } catch (err) {
    /* 首次冷启动没有磁盘缓存，走线上 */
  }
  return cached('radar:stock-industries', 1000 * 60 * 60 * 6, async () => {
    const url =
      `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=6000&po=1&np=1` +
      `&ut=${UT_QUOTE}&fltt=2&invt=2&fid=f3&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23` +
      `&fields=f12,f100&_=${Date.now()}`
    const json = await emFetch(url, { timeout: 12000 })
    const data = json && json.data
    const diff = data && Array.isArray(data.diff) ? data.diff : []
    const set = new Set()
    diff.forEach((d) => {
      const name = d && d.f100 != null ? String(d.f100).trim() : ''
      if (name && name !== '-') set.add(name)
    })
    const names = Array.from(set)
    if (names.length < 60) throw new Error('行业名单抓取不完整')
    radarIndustryCache = { names, at: Date.now() }
    try {
      fs.mkdirSync(path.dirname(RADAR_INDUSTRY_FILE), { recursive: true })
      fs.writeFileSync(RADAR_INDUSTRY_FILE, JSON.stringify({ at: Date.now(), count: names.length, names }))
    } catch (err) {
      /* 落盘失败不影响内存使用 */
    }
    return names
  })
}

const RADAR_MEMBER_FILE = path.join(__dirname, '..', '.cache', 'radar-concept-members.json')
let radarMembersDisk = null
let radarMembersDiskLoaded = false
let radarMembersDirty = false
let radarMembersSavedAt = 0

function loadRadarMembersDisk() {
  if (radarMembersDiskLoaded) return radarMembersDisk
  radarMembersDiskLoaded = true
  try {
    const raw = JSON.parse(fs.readFileSync(RADAR_MEMBER_FILE, 'utf8'))
    if (raw && raw.members && typeof raw.members === 'object') radarMembersDisk = raw
  } catch (err) {
    radarMembersDisk = null
  }
  return radarMembersDisk
}

function saveRadarMembersDisk(force = false) {
  if (!radarMembersDisk || !radarMembersDirty) return
  const now = Date.now()
  if (!force && now - radarMembersSavedAt < 15000) return
  radarMembersSavedAt = now
  radarMembersDirty = false
  try {
    fs.mkdirSync(path.dirname(RADAR_MEMBER_FILE), { recursive: true })
    fs.writeFileSync(RADAR_MEMBER_FILE, JSON.stringify(radarMembersDisk))
  } catch (err) {
    /* ignore */
  }
}

/* 同步读取已有成分缓存（不发请求）：题材库实时统计用，缺失的由后台缓存器补全 */
function peekBoardMemberCodes(boardCode) {
  const code = String(boardCode || '').toUpperCase()
  if (!/^BK\d{4}$/.test(code)) return null
  const disk = loadRadarMembersDisk()
  const hit = disk && disk.members && disk.members[code]
  if (hit && Array.isArray(hit.codes) && hit.codes.length && Date.now() - num(hit.at, 0) < 1000 * 60 * 60 * 20) {
    return hit.codes
  }
  return null
}

async function getBoardMemberCodes(boardCode) {
  const code = String(boardCode || '').toUpperCase()
  if (!/^BK\d{4}$/.test(code)) return []
  const today = dateStamp(beijingNow())
  const disk = loadRadarMembersDisk()
  const hit = disk && disk.members && disk.members[code]
  /* 成分变动很慢：同一交易日内复用，跨日也只要 24 小时内就继续用，避免盘中反复扫 100+ 概念 */
  if (hit && Array.isArray(hit.codes) && hit.codes.length && Date.now() - num(hit.at, 0) < 1000 * 60 * 60 * 20) {
    return hit.codes
  }
  const url =
    `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=1000&po=1&np=1` +
    `&ut=${UT_QUOTE}&fltt=2&invt=2&fid=f3&fs=b:${code}+f:!50&fields=f12,f14&_=${Date.now()}`
  const json = await emFetch(url, { timeout: 10000 })
  const data = json && json.data
  const diff = data && Array.isArray(data.diff) ? data.diff : []
  const codes = []
  const seen = new Set()
  diff.forEach((d) => {
    const c = String((d && d.f12) || '')
    if (!/^\d{6}$/.test(c) || seen.has(c)) return
    seen.add(c)
    codes.push(c)
  })
  if (!codes.length) return []
  if (!radarMembersDisk) radarMembersDisk = { members: {} }
  radarMembersDisk.members = radarMembersDisk.members || {}
  radarMembersDisk.members[code] = { at: Date.now(), date: today, codes }
  radarMembersDirty = true
  saveRadarMembersDisk()
  return codes
}

/* ===== 个股标签：所属概念（细分）+ 行业 + 省份 =====
   东财 clist 公开字段：f100 二级行业名、f102 地域板块（省份，如「广东板块」）、
   f103 所属概念（逗号分隔，细到 DeepSeek概念 / 华为昇腾 / AI语料 这一级）。
   深沪主板 / 创业板 / 科创板 / 北交所约 5600 只一次拉取后落盘 3 天，内存 6 小时刷新一次；只用于展示，不参与选票 / 预警打分。
   注意：f103 / f102 里混有东财内部测试板块（隐藏板块 / 测试 / test / 盘后建概念），入库前剔除。 */

const STOCK_TAG_FILE = path.join(process.env.STOCK_TAG_DIR || path.join(__dirname, '..', '.cache'), 'stock-tags.json')
const STOCK_TAG_DISK_TTL = 1000 * 60 * 60 * 72
const STOCK_TAG_MEM_TTL = 1000 * 60 * 60 * 6
const STOCK_TAG_JUNK_RE = /隐藏板块|测试|test|盘[前后]建|同步/i
/* clist 索引没有覆盖到的个股（备用节点名单不全等），用东财 F10 核心题材按 SECUCODE 批量补齐：
   BOARD_TYPE=板块 → 省份；行业 → 跳过；其余为概念。
   F10 里混有「昨日炸板 / 最近多板 / 中报预增 / 融资融券 / 沪股通」等事件与通道标签，不是所属概念，入库前剔除 */
const STOCK_TAG_F10_FILE = path.join(
  process.env.STOCK_TAG_DIR || path.join(__dirname, '..', '.cache'),
  'stock-tags-f10.json'
)
const STOCK_TAG_F10_TTL = 1000 * 60 * 60 * 72
const STOCK_TAG_F10_MISS_TTL = 1000 * 60 * 60 * 6
const STOCK_TAG_F10_RETRY_MS = 1000 * 60 * 5
const STOCK_TAG_F10_BATCH = 50
const STOCK_TAG_F10_MAX_CODES = 200
const STOCK_TAG_F10_EVENT_RE =
  /^昨日|^最近|^近期|^百日|预增|预减|预亏|首亏|扭亏|连续亏损|中报|年报|季报|解禁|^融资融券$|^沪股通$|^深股通$|^陆股通$|^转债标的$|^机构重仓$|^基金|^QFII|^社保|^私募|^小盘|^中盘$|^大盘$|^微盘股$|^趋势股$|^高市盈率$|^低市盈率$|^破净|^超跌股$|^次新股?$|^回购|^增持$|^减持$|^举牌$|^定增|^股权激励$|^员工持股$|^送转/

let stockTagMemo = null
let stockTagLoading = null
let stockTagF10 = null

/* 支持 6 位代码（000001 / 920953）与 secid（0.000001 / 1.600000 / 0.920953）；
   指数 secid（1.000xxx 上证、0.399xxx 深证）不当个股；北交所代码保留（只用于展示标签，不进推荐/榜单口径） */
function normalizeStockCode(input) {
  const raw = String(input == null ? '' : input).trim()
  let code = raw
  if (/^[01]\.\d{6}$/.test(raw)) {
    const mkt = raw.slice(0, 1)
    const c = raw.slice(2)
    if ((mkt === '1' && /^000/.test(c)) || (mkt === '0' && /^399/.test(c))) return ''
    code = c
  }
  if (!/^\d{6}$/.test(code)) return ''
  return code
}

function parseStockTagRow(d) {
  if (!d) return null
  const code = String(d.f12 == null ? '' : d.f12).trim()
  if (!/^\d{6}$/.test(code)) return null
  let province = String(d.f102 == null ? '' : d.f102).trim()
  if (province === '-' || province === '—') province = ''
  province = province.replace(/板块$/, '').trim()
  const raw = String(d.f103 == null ? '' : d.f103)
  const concepts = []
  const seen = new Set()
  raw.split(/[,，]/).forEach((part) => {
    const name = part.trim()
    if (!name || name === '-' || name === '—') return
    if (STOCK_TAG_JUNK_RE.test(name)) return
    if (seen.has(name)) return
    seen.add(name)
    concepts.push(name)
  })
  if (!province && !concepts.length) return null
  return { code, province, concepts: concepts.slice(0, 40) }
}

async function fetchStockTagPage(page, pageSize) {
  const url =
    `https://push2.eastmoney.com/api/qt/clist/get?pn=${page}&pz=${pageSize}&po=1&np=1` +
    `&ut=${UT_QUOTE}&fltt=2&invt=2&fid=f12` +
    `&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048&fields=f12,f102,f103&_=${Date.now()}`
  const json = await emFetch(url, { timeout: 18000 })
  const data = json && json.data
  return {
    total: num(data && data.total, 0),
    items: (data && Array.isArray(data.diff) ? data.diff : []) || []
  }
}

function readStockTagDisk() {
  try {
    const raw = JSON.parse(fs.readFileSync(STOCK_TAG_FILE, 'utf8'))
    if (raw && raw.tags && typeof raw.tags === 'object' && num(raw.count, 0) >= 1000) {
      return { at: num(raw.at, 0), tags: raw.tags, count: num(raw.count, 0) }
    }
  } catch (err) {
    /* 首次冷启动没有磁盘缓存 */
  }
  return null
}

async function buildStockTagIndex() {
  const first = await fetchStockTagPage(1, 6000)
  let raw = first.items.slice()
  let page = 1
  /* 上游单页可能被限流截短（不足 pz 条），按实际拿到的条数继续翻页，最多 4 页 */
  while (raw.length < first.total && page < 4 && first.items.length) {
    page++
    const next = await fetchStockTagPage(page, 6000)
    if (!next.items.length) break
    raw = raw.concat(next.items)
  }
  const tags = {}
  let count = 0
  raw.forEach((d) => {
    const row = parseStockTagRow(d)
    if (!row) return
    if (tags[row.code]) return
    tags[row.code] = { province: row.province, concepts: row.concepts }
    count++
  })
  if (count < 3000) throw new Error(`个股标签索引不完整（${count} 只）`)
  return { tags, count }
}

async function getStockTagIndex() {
  const now = Date.now()
  if (stockTagMemo && now - stockTagMemo.at < STOCK_TAG_MEM_TTL) return stockTagMemo.tags
  if (!stockTagMemo) {
    const disk = readStockTagDisk()
    if (disk && now - disk.at < STOCK_TAG_DISK_TTL) {
      stockTagMemo = { at: now, tags: disk.tags }
      return disk.tags
    }
  }
  if (stockTagLoading) return stockTagLoading
  stockTagLoading = (async () => {
    try {
      const built = await buildStockTagIndex()
      stockTagMemo = { at: Date.now(), tags: built.tags }
      try {
        fs.mkdirSync(path.dirname(STOCK_TAG_FILE), { recursive: true })
        fs.writeFileSync(STOCK_TAG_FILE, JSON.stringify({ at: Date.now(), count: built.count, tags: built.tags }))
      } catch (err) {
        /* 落盘失败不影响内存使用 */
      }
      return built.tags
    } catch (err) {
      const disk = readStockTagDisk()
      if (disk && disk.tags) {
        /* 线上失败先用磁盘旧数据顶上，5 分钟后再试线上，不把过期数据当成刚刷新 */
        stockTagMemo = { at: Date.now() - STOCK_TAG_MEM_TTL + 1000 * 60 * 5, tags: disk.tags }
        return disk.tags
      }
      throw err
    } finally {
      stockTagLoading = null
    }
  })()
  return stockTagLoading
}

/* F10 核心题材（所属板块）行 → 与 clist 索引同形的 { province, concepts } */
function parseF10CoreThemeRows(rows) {
  const byCode = {}
  ;(Array.isArray(rows) ? rows : []).forEach((r) => {
    if (!r) return
    const code = String(r.SECURITY_CODE == null ? '' : r.SECURITY_CODE).trim()
    if (!/^\d{6}$/.test(code)) return
    const name = String(r.BOARD_NAME == null ? '' : r.BOARD_NAME).trim()
    if (!name || name === '-' || name === '—') return
    if (STOCK_TAG_JUNK_RE.test(name)) return
    const type = String(r.BOARD_TYPE == null ? '' : r.BOARD_TYPE).trim()
    if (type === '行业') return
    const cur = byCode[code] || (byCode[code] = { province: '', concepts: [], seen: new Set() })
    if (type === '板块' || /板块$/.test(name)) {
      const prov = name.replace(/板块$/, '').trim()
      if (prov && !cur.province) cur.province = prov
      return
    }
    if (STOCK_TAG_F10_EVENT_RE.test(name)) return
    if (cur.seen.has(name)) return
    cur.seen.add(name)
    cur.concepts.push(name)
  })
  const out = {}
  Object.keys(byCode).forEach((code) => {
    const cur = byCode[code]
    const concepts = cur.concepts.slice(0, 40)
    if (!cur.province && !concepts.length) return
    out[code] = { province: cur.province, concepts }
  })
  return out
}

function f10Secucode(code) {
  if (/^6/.test(code)) return `${code}.SH`
  if (/^[03]/.test(code)) return `${code}.SZ`
  if (/^(4|8|92)/.test(code)) return `${code}.BJ`
  return ''
}

function loadStockTagF10() {
  if (stockTagF10) return stockTagF10
  const cache = { tags: {}, miss: new Map() }
  try {
    const raw = JSON.parse(fs.readFileSync(STOCK_TAG_F10_FILE, 'utf8'))
    if (raw && raw.tags && typeof raw.tags === 'object' && Date.now() - num(raw.at, 0) < STOCK_TAG_F10_TTL) {
      Object.keys(raw.tags).forEach((code) => {
        const t = raw.tags[code]
        if (!t) return
        const province = String(t.province || '')
        const concepts = Array.isArray(t.concepts) ? t.concepts.filter((c) => typeof c === 'string' && c) : []
        if (!province && !concepts.length) return
        cache.tags[code] = { province, concepts: concepts.slice(0, 40) }
      })
    }
  } catch (err) {
    /* 首次还没有补齐缓存 */
  }
  stockTagF10 = cache
  return cache
}

function saveStockTagF10() {
  try {
    fs.mkdirSync(path.dirname(STOCK_TAG_F10_FILE), { recursive: true })
    fs.writeFileSync(
      STOCK_TAG_F10_FILE,
      JSON.stringify({ at: Date.now(), tags: stockTagF10 ? stockTagF10.tags : {} })
    )
  } catch (err) {
    /* 落盘失败不影响内存使用 */
  }
}

async function fetchF10StockTagsPage(codes, page) {
  const secucodes = codes.map(f10Secucode).filter(Boolean)
  if (!secucodes.length) return { pages: 1, rows: [] }
  const flt = `(SECUCODE in (${secucodes.map((s) => `"${s}"`).join(',')}))`
  const url =
    'https://datacenter.eastmoney.com/securities/api/data/v1/get?reportName=RPT_F10_CORETHEME_BOARDTYPE' +
    '&columns=SECUCODE,SECURITY_CODE,BOARD_NAME,BOARD_CODE,BOARD_TYPE' +
    `&filter=${encodeURIComponent(flt)}&pageNumber=${page}&pageSize=1000&sortTypes=1&sortColumns=BOARD_CODE&_=${Date.now()}`
  const json = await fetchJson(url, { timeout: 15000 })
  const result = (json && json.result) || null
  return {
    pages: num(result && result.pages, 1),
    rows: (result && Array.isArray(result.data) ? result.data : []) || []
  }
}

async function fetchF10StockTags(codes) {
  const first = await fetchF10StockTagsPage(codes, 1)
  let rows = first.rows.slice()
  let page = 1
  while (page < first.pages && page < 4 && first.rows.length) {
    page++
    const next = await fetchF10StockTagsPage(codes, page)
    if (!next.rows.length) break
    rows = rows.concat(next.rows)
  }
  return parseF10CoreThemeRows(rows)
}

/* 只给 clist 索引里没有的代码做 F10 补齐：命中落盘 72 小时；确实查不到的 6 小时内不再重复问；网络失败 5 分钟后再试 */
async function getStockTagSupplement(codes) {
  const cache = loadStockTagF10()
  const now = Date.now()
  const out = {}
  const need = []
  ;(codes || []).forEach((c) => {
    const code = normalizeStockCode(c)
    if (!code || need.includes(code)) return
    const hit = cache.tags[code]
    if (hit) {
      out[code] = { province: hit.province || '', concepts: Array.isArray(hit.concepts) ? hit.concepts.slice() : [] }
      return
    }
    const missAt = cache.miss.get(code) || 0
    if (missAt && now - missAt < STOCK_TAG_F10_MISS_TTL) return
    need.push(code)
  })
  if (!need.length) return out
  const targets = need.slice(0, STOCK_TAG_F10_MAX_CODES)
  let dirty = false
  for (let i = 0; i < targets.length; i += STOCK_TAG_F10_BATCH) {
    const chunk = targets.slice(i, i + STOCK_TAG_F10_BATCH)
    let got = {}
    try {
      got = await fetchF10StockTags(chunk)
    } catch (err) {
      /* 补齐失败先留空，不编造标签；5 分钟后再试，不影响主索引返回 */
      chunk.forEach((c) => cache.miss.set(c, Date.now() - STOCK_TAG_F10_MISS_TTL + STOCK_TAG_F10_RETRY_MS))
      continue
    }
    chunk.forEach((c) => {
      if (got[c]) {
        cache.tags[c] = got[c]
        cache.miss.delete(c)
        out[c] = { province: got[c].province || '', concepts: got[c].concepts.slice() }
        dirty = true
      } else {
        cache.miss.set(c, Date.now())
      }
    })
  }
  if (dirty) saveStockTagF10()
  return out
}

async function getStockTags(codes) {
  const list = []
  const seen = new Set()
  ;(codes || []).forEach((c) => {
    const code = normalizeStockCode(c)
    if (!code || seen.has(code)) return
    seen.add(code)
    list.push(code)
  })
  if (!list.length) return {}
  const index = await getStockTagIndex()
  const out = {}
  const missing = []
  list.slice(0, 400).forEach((code) => {
    const hit = index[code]
    if (hit) out[code] = { province: hit.province || '', concepts: Array.isArray(hit.concepts) ? hit.concepts : [] }
    else missing.push(code)
  })
  if (missing.length) {
    try {
      const extra = await getStockTagSupplement(missing)
      Object.keys(extra).forEach((code) => {
        if (!out[code]) out[code] = extra[code]
      })
    } catch (err) {
      /* F10 补齐出错只影响这几只，主索引结果照常返回 */
    }
  }
  return out
}

/**
 * 全市场实时涨幅榜（沪深 A 股，剔除 ST / 退市整理）。
 * 竞价阶段 f3 是集合竞价参考涨幅；盘中是实时涨幅。
 * 用于抓“昨天炸板/跌停，今天弱转强”的非涨停池个股，避免只看昨日涨停池。
 */
async function scanMarketLeaders(limit = 80) {
  const size = Math.max(20, Math.min(100, Number(limit) || 80))
  return cached(`scan:leaders:${size}`, 1800, async () => {
    const url =
      `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=${size}&po=1&np=1` +
      `&ut=${UT_QUOTE}&fltt=2&invt=2&fid=f3` +
      `&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23` +
      `&fields=${QUOTE_FIELDS}&_=${Date.now()}`
    const json = await emFetch(url, { timeout: 10000 })
    const diff = json && json.data && json.data.diff
    if (!Array.isArray(diff)) return { items: [], at: Date.now() }
    const items = diff
      .map(normalizeQuote)
      .filter(
        (q) =>
          q &&
          q.code &&
          /^\d{6}$/.test(q.code) &&
          !/ST|退/i.test(q.name || '') &&
          q.pct != null
      )
    return { items, at: Date.now() }
  })
}

/**
 * 全市场实时跌幅榜（沪深 A 股，剔除 ST / 退市整理）。
 * 收盘后取跌幅榜，用于预建“水下弱转强”观察池：
 * 昨天大跌但前期有涨幅 / 涨停的票，明天竞价可能反包。
 * 只做观察池，不直接进推荐；竞价阶段由分时路径二次确认。
 */
async function scanDecliners(limit = 200) {
  const size = Math.max(40, Math.min(300, Number(limit) || 200))
  return cached(`scan:decliners:${size}`, 30000, async () => {
    const url =
      `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=${size}&po=0&np=1` +
      `&ut=${UT_QUOTE}&fltt=2&invt=2&fid=f3` +
      `&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23` +
      `&fields=${QUOTE_FIELDS}&_=${Date.now()}`
    const json = await emFetch(url, { timeout: 10000 })
    const diff = json && json.data && json.data.diff
    if (!Array.isArray(diff)) return { items: [], at: Date.now() }
    const items = diff
      .map(normalizeQuote)
      .filter(
        (q) =>
          q &&
          q.code &&
          /^\d{6}$/.test(q.code) &&
          !/ST|退/i.test(q.name || '') &&
          q.pct != null
      )
    return { items, at: Date.now() }
  })
}

/**
 * 尾盘“明日超预期”专用扫描：只在中低位找今天没涨停、但日内走强且板块有涨停核心的票。
 * 不能沿用涨幅榜（那天然是高位），这里按成交额 + 换手率各取一批活跃股，再去重过滤。
 * 只做尾盘扫描，不并入竞价 / 盘中预警主榜。
 */
async function scanTailSurprises(limit = 120) {
  const size = Math.max(40, Math.min(150, Number(limit) || 120))
  return cached(`scan:tail-surprises:${size}`, 25000, async () => {
    const buildUrl = (fid) =>
      `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=${size}&po=1&np=1` +
      `&ut=${UT_QUOTE}&fltt=2&invt=2&fid=${fid}` +
      `&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23` +
      `&fields=${QUOTE_FIELDS}&_=${Date.now()}`
    const [amountRes, turnoverRes] = await Promise.allSettled([
      emFetch(buildUrl('f6'), { timeout: 10000 }),
      emFetch(buildUrl('f8'), { timeout: 10000 })
    ])
    const seen = new Set()
    const items = []
    for (const res of [amountRes, turnoverRes]) {
      if (res.status !== 'fulfilled') continue
      const diff = res.value && res.value.data && res.value.data.diff
      if (!Array.isArray(diff)) continue
      for (const d of diff) {
        const q = normalizeQuote(d)
        if (!q || !q.code || seen.has(q.code)) continue
        if (!/^\d{6}$/.test(q.code)) continue
        if (/ST|退/i.test(q.name || '')) continue
        /* 先宽后严：这里只做初级过滤，最终门槛在 edge 的尾盘超预期规则里 */
        if (q.pct == null || q.pct < 0.3 || q.pct > 7) continue
        if (q.amount != null && q.amount < 2e7) continue
        seen.add(q.code)
        items.push({ ...q, tailSource: true })
      }
    }
    return { items, at: Date.now() }
  })
}

async function fetchBoardPage(page) {
  const url =
    `https://push2.eastmoney.com/api/qt/clist/get?pn=${page}&pz=500&po=1&np=1` +
    `&ut=${UT_QUOTE}&fltt=2&invt=2&fid=f3&fs=m:90+t:2+f:!50&fields=${BOARD_FIELDS}&_=${Date.now()}`
  const json = await emFetch(url, { timeout: 12000 })
  const data = json && json.data
  return {
    total: num(data && data.total, 0),
    items: (data && Array.isArray(data.diff) ? data.diff : []) || []
  }
}

const quoteCache = new Map()
const quoteInflight = new Map()

function normalizeQuote(d) {
  const code = String(d.f12 || '')
  const inferred = /^6/.test(code) ? 1 : 0
  const market = d.f13 != null ? Number(d.f13) : inferred
  return {
    secid: `${market}.${code}`,
    code,
    name: String(d.f14 || ''),
    price: num(d.f2, null),
    pct: num(d.f3, null),
    change: num(d.f4, null),
    volume: num(d.f5, null),
    amount: num(d.f6, null),
    turnover: num(d.f8, null),
    volRatio: num(d.f10, null),
    high: num(d.f15, null),
    low: num(d.f16, null),
    open: num(d.f17, null),
    prevClose: num(d.f18, null),
    totalCap: num(d.f20, null),
    floatCap: num(d.f21, null),
    mainInflow: num(d.f62, null),
    industry: d.f100 != null ? String(d.f100) : '',
    mainPct: num(d.f184, null),
    flow5d: num(d.f164, null),
    flow10d: num(d.f174, null),
    upCount: num(d.f104, null),
    downCount: num(d.f105, null),
    leadName: d.f128 != null ? String(d.f128) : '',
    leadCode: d.f140 != null ? String(d.f140) : '',
    leadPct: num(d.f136, null)
  }
}

const { TextDecoder } = require('util')
let gbkDecoder = null
function decodeGbk(buf) {
  try {
    if (!gbkDecoder) gbkDecoder = new TextDecoder('gbk')
    return gbkDecoder.decode(buf)
  } catch (err) {
    return buf.toString('latin1')
  }
}

function tencentSymbol(secid) {
  const code = String(secid || '').split('.')[1] || ''
  if (!/^\d{6}$/.test(code)) return null
  if (String(secid).startsWith('1.')) return `sh${code}`
  if (/^[48]/.test(code)) return `bj${code}`
  return `sz${code}`
}

const tqCache = new Map()
const tqInflight = new Map()

/* 行情落点所在时段（按行情自带日期 + 北京时间判定）：
   auction     9:15–9:25 集合竞价，买一是虚拟撮合队列，会随撤单/加单变化，不是封单
   auction-final 9:25–9:30 竞价定稿后的未成交买一队列
   continuous  连续竞价（含 9:30–11:30、13:00–15:00）
   break       午间休市（停在 11:30 的买一队列）
   closed      15:00 后（收盘买一队列）
   prev        行情日期不是今天（盘前 / 周末看到的上一交易日收盘快照）
   preopen     当天 9:15 前（极少见） */
function quotePhaseOf(quoteDate, hms, today) {
  if (!quoteDate || quoteDate !== today) return 'prev'
  const n = Number(hms)
  if (!Number.isFinite(n)) return 'prev'
  if (n < 91500) return 'preopen'
  if (n < 92500) return 'auction'
  if (n < 93000) return 'auction-final'
  if (n <= 113000) return 'continuous'
  if (n < 130000) return 'break'
  if (n <= 150000) return 'continuous'
  return 'closed'
}

/* opts.maxAge：最多容忍多少毫秒的旧行情（默认 800ms）。
   打板竞价栏用更短的 500ms，配合更短的共享缓存把竞价刷新压到约 1 秒一次。 */
async function tencentQuotes(secids, opts = {}) {
  const pairs = []
  for (const secid of secids || []) {
    const sym = tencentSymbol(secid)
    if (sym) pairs.push({ secid, sym })
  }
  if (!pairs.length) return []
  const key = pairs.map((p) => p.sym).sort().join(',')
  const maxAge = Number(opts && opts.maxAge) > 0 ? Number(opts.maxAge) : 800
  const hit = tqCache.get(key)
  if (hit && Date.now() - hit.at < maxAge) return hit.items
  if (tqInflight.has(key)) return tqInflight.get(key)
  const task = (async () => {
    try {
      const today = dateStamp(beijingNow())
      const url = `https://qt.gtimg.cn/q=${pairs.map((p) => p.sym).join(',')}`
      const buf = await requestRaw(url, { timeout: 6000, referer: 'https://gu.qq.com/' })
      const text = decodeGbk(buf)
      const bySym = new Map(pairs.map((p) => [p.sym, p.secid]))
      const items = []
      const re = /v_((?:sh|sz|bj)\d{6})="([^"]*)"/g
      let m
      while ((m = re.exec(text))) {
        const sym = m[1]
        const secid = bySym.get(sym)
        if (!secid) continue
        const f = String(m[2]).split('~')
        if (!f || f.length < 50) continue
        const amountWan = num(f[37], null)
        const floatCapYi = num(f[44], null)
        const totalCapYi = num(f[45], null)
        const t = String(f[30] || '')
        const quoteDate = t.length === 14 ? t.slice(0, 8) : ''
        const quotePhase = quotePhaseOf(quoteDate, t.slice(8, 14), today)
        const limitUp = num(f[47], null)
        const limitDown = num(f[48], null)
        const priceNow = num(f[3], null)
        const bid1 = num(f[9], null)
        /* 腾讯买一量单位为手；封单金额 = 涨停价 × 买一量 × 100。
           只有最新价与买一价都贴在涨停价时才算封板，炸板后不再返回封单。 */
        const sealed = !!(
          limitUp != null &&
          priceNow != null &&
          bid1 != null &&
          bid1 > 0 &&
          Math.abs(priceNow - limitUp) < 0.005 &&
          Math.abs(bid1 - limitUp) < 0.005 &&
          num(f[10], 0) > 0
        )
        items.push({
          secid,
          code: String(f[2] || ''),
          name: String(f[1] || ''),
          price: priceNow,
          pct: num(f[32], null),
          change: num(f[31], null),
          volume: num(f[6], null),
          amount: amountWan != null ? amountWan * 1e4 : null,
          turnover: num(f[38], null),
          volRatio: num(f[49], null),
          high: num(f[33], null),
          low: num(f[34], null),
          open: num(f[5], null),
          prevClose: num(f[4], null),
          totalCap: totalCapYi != null ? totalCapYi * 1e8 : null,
          floatCap: floatCapYi != null ? floatCapYi * 1e8 : null,
          mainInflow: null,
          mainPct: null,
          flow5d: null,
          flow10d: null,
          upCount: null,
          downCount: null,
          leadName: '',
          leadCode: '',
          leadPct: null,
          limitUp,
          limitDown,
          bid1,
          bid1Vol: num(f[10], null),
          sealed,
          sealFund: sealed ? Math.round(limitUp * num(f[10], 0) * 100) : null,
          quoteTime: t.length === 14 ? `${t.slice(8, 10)}:${t.slice(10, 12)}:${t.slice(12, 14)}` : '',
          quoteDate,
          quotePhase,
          source: 'tencent'
        })
      }
      tqCache.set(key, { at: Date.now(), items })
      if (tqCache.size > 60) tqCache.delete(tqCache.keys().next().value)
      return items
    } finally {
      tqInflight.delete(key)
    }
  })()
  tqInflight.set(key, task)
  return task
}

async function fetchTencentBars(sym, limit) {
  /* 台账核对必须用不复权价：次日缺口是相对“当时看到的收盘价”，
   * 复权价会在除权日把历史价整体改写，导致缺口与开→收全部失真 */
  const url =
    `https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=${sym},day,,,${limit}`
  const buf = await requestRaw(url, { timeout: 10000, referer: 'https://gu.qq.com/' })
  const text = buf.toString('utf8').trim()
  const json = JSON.parse(text)
  const d = (json && json.data && json.data[sym]) || {}
  const rows = d.day || d.qfqday || []
  if (!Array.isArray(rows)) return []
  return rows
    .map((row) => ({
      date: String(row[0] || '').replace(/-/g, ''),
      open: num(row[1], null),
      close: num(row[2], null),
      high: num(row[3], null),
      low: num(row[4], null),
      volume: num(row[5], null)
    }))
    .filter((x) => x.date && x.open != null && x.close != null)
}

/* 腾讯 K 线偶尔 501 / 被限流，东财日线同口径兜底；两边都失败才抛错，避免把空数组缓存 6 小时 */
async function fetchEastmoneyBars(secid, limit) {
  const url =
    `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}` +
    '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56' +
    `&klt=101&fqt=0&end=20500101&lmt=${limit}`
  const json = await emFetch(url, { timeout: 10000, referer: 'https://quote.eastmoney.com/' })
  const rows = json && json.data && json.data.klines
  if (!Array.isArray(rows)) return []
  return rows
    .map((line) => {
      const cols = String(line || '').split(',')
      return {
        date: String(cols[0] || '').replace(/-/g, ''),
        open: num(cols[1], null),
        close: num(cols[2], null),
        high: num(cols[3], null),
        low: num(cols[4], null),
        volume: num(cols[5], null)
      }
    })
    .filter((x) => x.date && x.open != null && x.close != null)
}

async function tencentKline(secid, limit = 160) {
  if (!/^\d{1,2}\.\d{6}$/.test(String(secid || ''))) return []
  return cached(`kline:${secid}:${limit}`, 1000 * 60 * 60 * 6, async () => {
    const sym = tencentSymbol(secid)
    let rows = []
    if (sym) {
      try {
        rows = await fetchTencentBars(sym, limit)
      } catch (err) {
        rows = []
      }
    }
    if (!rows.length) rows = await fetchEastmoneyBars(secid, limit)
    return rows
  })
}

const boardQuoteCache = new Map()

async function emBoardQuote(code) {
  const hit = boardQuoteCache.get(code)
  if (hit && Date.now() - hit.at < 3000) return hit.q
  const url =
    `https://push2.eastmoney.com/api/qt/stock/get?secid=90.${code}&fltt=2&invt=2` +
    `&ut=${UT_QUOTE}&fields=f43,f48,f57,f58,f60,f168,f170&_=${Date.now()}`
  const json = await emFetch(url, { timeout: 8000 })
  const d = json && json.data
  if (!d) return null
  const q = {
    secid: `90.${code}`,
    code,
    name: String(d.f58 || ''),
    price: null,
    pct: num(d.f170, null),
    change: null,
    volume: null,
    amount: num(d.f48, null),
    turnover: num(d.f168, null),
    volRatio: null,
    high: null,
    low: null,
    open: null,
    prevClose: num(d.f60, null),
    totalCap: null,
    floatCap: null,
    mainInflow: null,
    mainPct: null,
    flow5d: null,
    flow10d: null,
    upCount: null,
    downCount: null,
    leadName: '',
    leadCode: '',
    leadPct: null,
    source: 'em-single'
  }
  boardQuoteCache.set(code, { at: Date.now(), q })
  return q
}

let ulistDownUntil = 0

const INDEX_SECID_RE = /^(?:1\.000\d{3}|0\.399\d{3})$/

async function batchQuotes(secids, { seal = false } = {}) {
  const clean = Array.from(
    new Set(
      (secids || []).filter((s) => /^\d{1,2}\.(\d{6}|BK\d{4})$/.test(String(s)))
    )
  )
  if (!clean.length) return { items: [], at: Date.now(), stale: false }
  const key = `quotes:${seal ? 'seal:' : ''}${clean.slice().sort().join(',')}`
  const now = Date.now()
  const hit = quoteCache.get(key)
  if (hit && now - hit.at < 850) return { items: hit.items, at: hit.at, stale: false }
  if (quoteInflight.has(key)) return quoteInflight.get(key)
  const task = (async () => {
    try {
      const stockSecids = clean.filter((s) => /\.\d{6}$/.test(s))
      const boardSecids = clean.filter((s) => /\.BK\d{4}$/.test(s))
      const indexSecids = stockSecids.filter((s) => INDEX_SECID_RE.test(s))
      const normalStocks = stockSecids.filter((s) => !INDEX_SECID_RE.test(s))
      /* 腾讯实时价始终并行拉取：东财主节点被重置时会落到 push2test 备用节点，
         该节点报价延迟可达半小时，价格/成交额/换手全是旧快照，不能直接当实时数据用 */
      const tqTask = normalStocks.length
        ? tencentQuotes(normalStocks).catch(() => [])
        : Promise.resolve([])
      let emItems = []
      if (Date.now() > ulistDownUntil) {
        const chunks = []
        /* 指数单独成块：不受个股分块失败连累，涨跌家数只有指数行情才带 */
        if (indexSecids.length) chunks.push(indexSecids)
        for (let i = 0; i < normalStocks.length; i += 50) {
          chunks.push(normalStocks.slice(i, i + 50))
        }
        if (chunks.length) {
          const results = await Promise.all(
            chunks.map(async (part) => {
              try {
                const url =
                  `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2` +
                  `&ut=${UT_QUOTE}&fields=${QUOTE_FIELDS}&secids=${part.join(',')}&_=${Date.now()}`
                const json = await emFetch(url, { timeout: 8000 })
                const diff = json && json.data && json.data.diff
                return Array.isArray(diff) ? diff.map(normalizeQuote) : []
              } catch (err) {
                /* 单块失败保留其它块，避免一块超时把整批报价打成降级 */
                return []
              }
            })
          )
          emItems = results.flat()
          if (!emItems.length) ulistDownUntil = Date.now() + 60000
        }
      }
      const got = new Set(emItems.map((q) => q.secid))
      const needStocks = stockSecids.filter((s) => !got.has(s))
      const needBoards = boardSecids.filter((s) => !got.has(s))
      const [tqAll, boardItems] = await Promise.all([
        tqTask,
        Promise.all(needBoards.map((s) => emBoardQuote(s.split('.')[1]).catch(() => null)))
      ])
      let tqItems = []
      if (needStocks.length) {
        tqItems = tqAll.filter((q) => needStocks.includes(q.secid))
      }
      /* 东财负责主力资金，腾讯负责实时价与五档；备用节点报价滞后时以腾讯为准。
         若两边现价偏差超过 0.5%，说明东财这一份是延迟快照，主力净流入一并置空，
         宁可显示 --，也不把半小时前的资金当成实时资金。 */
      let merged = emItems
      if (tqAll.length) {
        const tqMap = new Map(tqAll.map((q) => [q.secid, q]))
        merged = emItems.map((q) => {
          const t = tqMap.get(q.secid)
          if (!t) return q
          const pick = (a, b) => (a != null ? a : b)
          const tqPriceOk = t.price != null && t.price > 0
          const staleEm = tqPriceOk && q.price != null && q.price > 0
            ? Math.abs(q.price - t.price) / t.price > 0.005
            : false
          return {
            ...q,
            price: pick(tqPriceOk ? t.price : null, q.price),
            pct: pick(tqPriceOk ? t.pct : null, q.pct),
            change: pick(tqPriceOk ? t.change : null, q.change),
            volume: pick(tqPriceOk ? t.volume : null, q.volume),
            amount: pick(tqPriceOk ? t.amount : null, q.amount),
            turnover: pick(tqPriceOk ? t.turnover : null, q.turnover),
            volRatio: pick(t.volRatio, q.volRatio),
            high: pick(tqPriceOk ? t.high : null, q.high),
            low: pick(tqPriceOk ? t.low : null, q.low),
            open: pick(tqPriceOk ? t.open : null, q.open),
            prevClose: pick(tqPriceOk ? t.prevClose : null, q.prevClose),
            totalCap: pick(tqPriceOk ? t.totalCap : null, q.totalCap),
            floatCap: pick(tqPriceOk ? t.floatCap : null, q.floatCap),
            quoteTime: t.quoteTime || q.quoteTime,
            quoteDate: t.quoteDate || q.quoteDate || '',
            quotePhase: t.quotePhase || q.quotePhase || '',
            mainInflow: staleEm ? null : q.mainInflow,
            mainPct: staleEm ? null : q.mainPct,
            mainStale: staleEm,
            limitUp: pick(t.limitUp, q.limitUp),
            limitDown: pick(t.limitDown, q.limitDown),
            bid1: t.bid1,
            bid1Vol: t.bid1Vol,
            sealed: t.sealed,
            sealFund: t.sealFund
          }
        })
      }
      const items = merged.concat(tqItems, boardItems.filter(Boolean))
      quoteCache.set(key, { at: Date.now(), items })
      if (quoteCache.size > 120) {
        const oldest = Array.from(quoteCache.keys()).slice(0, 40)
        oldest.forEach((k) => quoteCache.delete(k))
      }
      return { items, at: Date.now(), stale: false }
    } catch (err) {
      if (hit) return { items: hit.items, at: hit.at, stale: true, error: err.message }
      throw err
    } finally {
      quoteInflight.delete(key)
    }
  })()
  quoteInflight.set(key, task)
  return task
}

/* 当日资金与历史资金分开计数：单只板块失败不再连坐整轮，连续失败才短冷却 */
let todayFlowDownUntil = 0
let historyFlowDownUntil = 0
let todayFlowFailStreak = 0
let historyFlowFailStreak = 0
let emQueue = Promise.resolve()

function todayFlowGateDown() {
  return Date.now() < todayFlowDownUntil
}

function historyFlowGateDown() {
  return Date.now() < historyFlowDownUntil
}

function noteFlowFailure(kind, label, err) {
  console.warn(`[flow] ${kind} ${label} 失败：${err.message}`)
  if (kind === 'today') {
    todayFlowFailStreak++
    if (todayFlowFailStreak >= 3) {
      todayFlowDownUntil = Date.now() + 60000
      todayFlowFailStreak = 0
    }
  } else {
    historyFlowFailStreak++
    if (historyFlowFailStreak >= 3) {
      historyFlowDownUntil = Date.now() + 60000
      historyFlowFailStreak = 0
    }
  }
}

function noteFlowOk(kind) {
  if (kind === 'today') todayFlowFailStreak = 0
  else historyFlowFailStreak = 0
}

function emSlot() {
  const p = emQueue.then(() => sleep(160))
  emQueue = p.catch(() => {})
  return p
}

async function getTodayFlow(secid) {
  const code = String(secid || '')
  if (!/^\d{1,2}\.(?:\d{6}|BK\d{4})$/.test(code)) return null
  return cached(`todayflow:${code}`, 20000, async () => {
    if (todayFlowGateDown()) throw new Error('资金接口冷却中')
    await emSlot()
    const url =
      `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2` +
      `&secids=${code}&ut=${UT_QUOTE}&fields=f62,f124&_=${Date.now()}`
    let json
    try {
      json = await emFetch(url, { timeout: 8000 })
      noteFlowOk('today')
    } catch (err) {
      noteFlowFailure('today', code, err)
      throw err
    }
    const diff = json && json.data && json.data.diff
    const row = Array.isArray(diff) ? diff[0] : null
    if (!row) return null
    const main = num(row.f62, null)
    const ts = num(row.f124, null)
    const date = ts ? dateStamp(new Date(ts * 1000)) : ''
    if (main == null || !date) return null
    return { main, date }
  })
}

const FLOW_FILE = path.join(__dirname, '..', '.cache', 'flow-daily.json')
let flowDaily = null
let flowWriteAt = 0

function loadFlowDaily() {
  if (flowDaily) return flowDaily
  try {
    flowDaily = JSON.parse(fs.readFileSync(FLOW_FILE, 'utf8')) || {}
  } catch (err) {
    flowDaily = {}
  }
  return flowDaily
}

function recordFlow(code, date, main) {
  if (!code || !date || main == null) return
  const store = loadFlowDaily()
  if (!store[date]) store[date] = {}
  store[date][code] = main
  if (Date.now() - flowWriteAt > 45000) {
    flowWriteAt = Date.now()
    try {
      fs.mkdirSync(path.dirname(FLOW_FILE), { recursive: true })
      fs.writeFileSync(FLOW_FILE, JSON.stringify(store))
    } catch (err) {
      /* 本地资金快照写入失败不影响主流程 */
    }
  }
}

function storedFlow(code, date) {
  const store = loadFlowDaily()
  const day = store[date]
  return day && day[code] != null ? day[code] : null
}

async function getFlowHistory(boardCode) {
  return cached(`flowhist:${boardCode}`, 1000 * 60 * 10, async () => {
    if (historyFlowGateDown()) throw new Error('板块资金历史接口冷却中')
    await emSlot()
    const url =
      `https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?lmt=12&klt=101` +
      `&secid=90.${boardCode}&ut=${UT_FLOW}&fields1=f1,f2,f3,f7` +
      `&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65&_=${Date.now()}`
    let json
    try {
      json = await emFetch(url, { timeout: 10000 })
      noteFlowOk('history')
    } catch (err) {
      noteFlowFailure('history', boardCode, err)
      throw err
    }
    const lines = json && json.data && json.data.klines
    if (!Array.isArray(lines)) return []
    const rows = lines
      .map((line) => {
        const p = String(line).split(',')
        return {
          date: String(p[0] || '').replace(/-/g, ''),
          main: num(p[1], null),
          mainPct: num(p[6], null)
        }
      })
      .filter((x) => x.date && x.main != null)
    rows.forEach((x) => recordFlow(boardCode, x.date, x.main))
    return rows
  })
}

async function getConstituents(boardCode, limit = 50) {
  return cached(`cons:${boardCode}:${limit}`, 1000 * 30, async () => {
    const url =
      `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=${limit}&po=1&np=1` +
      `&ut=${UT_QUOTE}&fltt=2&invt=2&fid=f3&fs=b:${boardCode}+f:!50` +
      `&fields=${QUOTE_FIELDS}&_=${Date.now()}`
    const json = await emFetch(url, { timeout: 10000 })
    const diff = json && json.data && json.data.diff
    return Array.isArray(diff) ? diff.map(normalizeQuote) : []
  })
}

async function fetchTrendRows(secid, ndays) {
  const url =
    `https://push2.eastmoney.com/api/qt/stock/trends2/get?secid=${secid}` +
    `&ut=${UT_QUOTE}&iscr=0&ndays=${ndays}&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13` +
    `&fields2=f51,f52,f53,f54,f55,f56,f57,f58&_=${Date.now()}`
  const json = await emFetch(url, { timeout: 10000 })
  const data = json && json.data
  return {
    name: data && data.name ? String(data.name) : '',
    preClose: data ? num(data.preClose, null) : null,
    rows: data && Array.isArray(data.trends) ? data.trends : []
  }
}

/* 分时时间 → 9:30–15:00 分钟序号（0–240，午休不占格）：前端按固定 241 格画缩小图，早盘不会把线拉满 */
function seqIndexOfTime(t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim())
  if (!m) return null
  const mins = Number(m[1]) * 60 + Number(m[2])
  if (mins < 9 * 60 + 30 || mins > 15 * 60) return null
  if (mins <= 11 * 60 + 30) return mins - (9 * 60 + 30)
  if (mins < 13 * 60) return 120
  return Math.min(240, 120 + (mins - 13 * 60))
}

const MINI_TREND_MAX_POINTS = 96

function summarizeMiniTrend(secid, meta, parsed) {
  const code = String(secid).split('.')[1]
  const name = meta.name || ''
  const date = meta.date || ''
  if (!parsed.length) {
    return {
      secid,
      code,
      name,
      date,
      time: '',
      preClose: meta.preClose != null ? round(meta.preClose, 3) : null,
      open: null,
      high: null,
      low: null,
      last: null,
      avg: null,
      pct: null,
      points: []
    }
  }
  const first = parsed[0]
  const last = parsed[parsed.length - 1]
  const base = meta.preClose != null && meta.preClose > 0 ? meta.preClose : first.p
  const step = Math.max(1, Math.ceil(parsed.length / MINI_TREND_MAX_POINTS))
  const picked = []
  if (step <= 1) {
    for (const x of parsed) picked.push(x)
  } else {
    /* 每桶只留一个点：取偏离上一保留点最远的极值（高点或低点），尖刺不被等距抽样抹平 */
    let prev = parsed[0].p
    for (let i = 0; i < parsed.length; i += step) {
      const chunk = parsed.slice(i, i + step)
      let lo = chunk[0]
      let hi = chunk[0]
      for (const x of chunk) {
        if (x.p < lo.p) lo = x
        if (x.p > hi.p) hi = x
      }
      const pick = i === 0 ? chunk[0] : Math.abs(hi.p - prev) >= Math.abs(lo.p - prev) ? hi : lo
      picked.push(pick)
      prev = pick.p
    }
  }
  if (picked[picked.length - 1] !== last) picked.push(last)
  let avg = null
  for (let i = parsed.length - 1; i >= 0; i--) {
    if (parsed[i].a != null) {
      avg = parsed[i].a
      break
    }
  }
  /* 最高 / 最低：实时字段与逐分钟极值取并集——备用源没有当日高低字段时，
     也不能只拿最后一分钟充数；开盘同理，缺字段才用第一分钟兜底 */
  let dayHigh = 0
  let dayLow = Infinity
  for (const x of parsed) {
    const hi = x.h != null && x.h > 0 ? x.h : x.p
    const lo = x.l != null && x.l > 0 ? x.l : x.p
    if (hi > dayHigh) dayHigh = hi
    if (lo < dayLow) dayLow = lo
  }
  const open = meta.open != null && meta.open > 0 ? meta.open : first.p
  const high = Math.max(meta.high != null && meta.high > 0 ? meta.high : 0, dayHigh)
  const low = Math.min(meta.low != null && meta.low > 0 ? meta.low : Infinity, dayLow)
  return {
    secid,
    code,
    name,
    date,
    time: last.t,
    preClose: round(base, 3),
    open: round(open, 3),
    high: round(high, 3),
    low: round(low, 3),
    last: round(last.p, 3),
    avg: avg == null ? null : round(avg, 3),
    pct: base > 0 ? round((last.p / base - 1) * 100, 2) : null,
    points: picked.map((x) => [round(x.p, 3), x.a == null ? null : round(x.a, 3), x.idx])
  }
}

/* 腾讯分时：逐分钟 "HHMM 价格 累计量(手) 累计额(元)"；均价 = 累计额 ÷ 累计量(股)。
   作为迷你分时主源：实时、稳定；东财 push2 主节点在此网络经常被重置 */
async function fetchTencentMinuteTrend(secid) {
  const sym = tencentSymbol(secid)
  if (!sym) throw new Error('secid 非法')
  const json = await fetchJson(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${sym}`, {
    timeout: 8000,
    referer: 'https://gu.qq.com/'
  })
  const d = json && json.data && json.data[sym]
  if (!d) throw new Error('腾讯分时无数据')
  const qt = Array.isArray(d.qt && d.qt[sym]) ? d.qt[sym] : []
  const lines = d.data && Array.isArray(d.data.data) ? d.data.data : []
  const parsed = []
  lines.forEach((line, i) => {
    const p = String(line || '').trim().split(/\s+/)
    const hhmm = p[0] || ''
    if (!/^\d{4}$/.test(hhmm)) return
    const price = num(p[1], null)
    if (price == null || price <= 0) return
    const shares = num(p[2], 0) * 100
    const amount = num(p[3], 0)
    const t = `${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}`
    const seq = seqIndexOfTime(t)
    parsed.push({
      t,
      p: price,
      a: shares > 0 && amount > 0 ? amount / shares : null,
      h: price,
      l: price,
      idx: seq == null ? Math.min(240, i) : seq
    })
  })
  return {
    meta: {
      name: String(qt[1] || ''),
      date: String((d.data && d.data.date) || ''),
      preClose: num(qt[4], null),
      open: num(qt[5], null),
      high: num(qt[33], null),
      low: num(qt[34], null)
    },
    parsed
  }
}

/* 备用：东财 push2 主节点直连，不走 emFetch 的 push2test 兜底——
   该备用节点分时是延迟快照（已封板仍显示旧价），宁可失败也不画错图 */
async function fetchEmMinuteTrend(secid) {
  const url =
    `https://push2.eastmoney.com/api/qt/stock/trends2/get?secid=${secid}` +
    `&ut=${UT_QUOTE}&iscr=0&ndays=1&fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13` +
    `&fields2=f51,f52,f53,f54,f55,f56,f57,f58&_=${Date.now()}`
  const json = await fetchJson(url, { timeout: 6000 })
  const data = json && json.data
  const rows = data && Array.isArray(data.trends) ? data.trends : []
  const parsed = []
  let date = ''
  rows.forEach((row, i) => {
    const p = String(row).split(',')
    const stamp = p[0] || ''
    const t = stamp.slice(-5)
    const close = num(p[2], null)
    if (!t || close == null || close <= 0) return
    if (!date && /^\d{4}-\d{2}-\d{2}/.test(stamp)) date = stamp.slice(0, 10).replace(/-/g, '')
    const hi = num(p[3], null)
    const lo = num(p[4], null)
    const seq = seqIndexOfTime(t)
    parsed.push({
      t,
      p: close,
      a: num(p[7], null),
      h: hi == null ? close : hi,
      l: lo == null ? close : lo,
      idx: seq == null ? Math.min(240, i) : seq
    })
  })
  return {
    meta: {
      name: data && data.name ? String(data.name) : '',
      date,
      preClose: data ? num(data.preClose, null) : null,
      open: parsed.length ? parsed[0].p : null,
      high: null,
      low: null
    },
    parsed
  }
}

/* 推荐 / 强势卡片用的迷你分时：只保留 [价格, 均价, 分钟序号]，单只 15 秒缓存 */
async function getMiniTrend(secid) {
  if (!/^\d\.\d{6}$/.test(String(secid))) throw new Error('secid 非法')
  return cached(`minitrend:${secid}`, 15000, async () => {
    let best = null
    let lastErr = null
    try {
      best = await fetchTencentMinuteTrend(secid)
    } catch (err) {
      lastErr = err
    }
    if (!best || !best.parsed.length) {
      try {
        const em = await fetchEmMinuteTrend(secid)
        if (em.parsed.length || !best) best = em
      } catch (err) {
        lastErr = err
      }
    }
    if (!best) throw lastErr || new Error('分时读取失败')
    return summarizeMiniTrend(secid, best.meta || {}, best.parsed || [])
  })
}

/* 批量迷你分时：去重、并发 4、单只失败只标记该只，不拖垮整批 */
async function getMiniTrends(secids) {
  const unique = Array.from(
    new Set((secids || []).map((s) => String(s || '').trim()).filter((s) => /^\d\.\d{6}$/.test(s)))
  )
  const out = {}
  if (!unique.length) return out
  let cursor = 0
  const worker = async () => {
    while (cursor < unique.length) {
      const secid = unique[cursor++]
      try {
        out[secid] = await getMiniTrend(secid)
      } catch (err) {
        out[secid] = {
          secid,
          code: String(secid).split('.')[1],
          error: (err && err.message) || '分时读取失败',
          points: []
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, unique.length) }, () => worker()))
  return out
}

/* 昨日对比取最近一个量能正常的交易日；数据源偶尔混入量极低的测试日，用中位数的 20% 过滤 */
async function getPrevTrendSession(secid) {
  return cached(`trend:prev:${secid}`, 1000 * 60 * 10, async () => {
    const { rows } = await fetchTrendRows(secid, 5)
    const groups = new Map()
    rows.forEach((row) => {
      const p = String(row).split(',')
      const stamp = p[0] || ''
      const date = stamp.slice(0, 10)
      const t = stamp.slice(-5)
      const close = num(p[2], null)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !t || close == null) return
      if (!groups.has(date)) groups.set(date, [])
      groups.get(date).push({
        t,
        p: close,
        o: num(p[1], null),
        v: num(p[5], 0) || 0,
        a: num(p[6], 0) || 0
      })
    })
    const dates = Array.from(groups.keys()).sort()
    if (dates.length < 2) return null
    const totals = dates.slice(0, -1).map((date) => ({
      date,
      amount: groups.get(date).reduce((sum, item) => sum + item.a, 0)
    }))
    const amounts = totals.map((item) => item.amount).filter((v) => v > 0).sort((a, b) => a - b)
    if (!amounts.length) return null
    const median = amounts[Math.floor(amounts.length / 2)]
    const valid = totals.filter((item) => item.amount >= median * 0.2)
    if (!valid.length) return null
    const prev = valid[valid.length - 1]
    return { date: prev.date, rows: groups.get(prev.date) }
  })
}

function buildTrendCompare(data, prev) {
  if (!data || !prev || !Array.isArray(prev.rows) || !prev.rows.length) return null
  const todayAmount = Number(data.amount)
  if (!Number.isFinite(todayAmount) || todayAmount <= 0) return null
  const cutoff = data.time || prev.rows[prev.rows.length - 1].t
  let prevAmount = 0
  let prevVolume = 0
  let matched = 0
  prev.rows.forEach((row) => {
    if (row.t && row.t <= cutoff) {
      prevAmount += row.a
      prevVolume += row.v
      matched += 1
    }
  })
  if (!matched || prevAmount <= 0) return null
  const ratio = todayAmount / prevAmount - 1
  const tag = ratio >= 0.05 ? '放量' : ratio <= -0.05 ? '缩量' : '量平'
  return {
    prevDate: prev.date,
    time: cutoff,
    todayAmount,
    prevAmount,
    todayVolume: data.volume,
    prevVolume,
    ratio,
    tag,
    tone: tag === '放量' ? 'up' : tag === '缩量' ? 'down' : 'flat',
    band: '±5%'
  }
}

/* 沪深两市成交额用腾讯指数行情，东财备用节点给深证指数返回的成交额明显偏小，不能直接相加 */
async function fetchTencentIndexDays(code) {
  return cached(`tq:days:${code}`, 1000 * 60 * 10, async () => {
    const url = `https://web.ifzq.gtimg.cn/appstock/app/day/query?code=${code}`
    const json = await fetchJson(url, { timeout: 12000, referer: 'https://gu.qq.com/' })
    const days = json && json.data && json.data[code] && json.data[code].data
    if (!Array.isArray(days)) return []
    return days
      .map((day) => ({
        date: String(day.date || ''),
        rows: (Array.isArray(day.data) ? day.data : [])
          .map((row) => {
            const p = String(row).split(' ')
            return { t: p[0] || '', a: num(p[3], null) }
          })
          .filter((row) => /^\d{4}$/.test(row.t) && row.a != null)
      }))
      .filter((day) => /^\d{8}$/.test(day.date) && day.rows.length)
  })
}

function pickPrevTencentDay(days) {
  const sorted = (days || []).slice().sort((a, b) => (a.date < b.date ? -1 : 1))
  if (sorted.length < 2) return null
  const totals = sorted.slice(0, -1).map((day) => ({
    day,
    amount: day.rows[day.rows.length - 1].a
  }))
  const amounts = totals.map((x) => x.amount).filter((v) => v > 0).sort((a, b) => a - b)
  if (!amounts.length) return null
  const median = amounts[Math.floor(amounts.length / 2)]
  const valid = totals.filter((x) => x.amount >= median * 0.2)
  return valid.length ? valid[valid.length - 1].day : null
}

function amountAtTencentTime(rows, cutoff) {
  let amount = null
  for (const row of rows) {
    if (row.t <= cutoff) amount = row.a
    else break
  }
  return amount
}

async function getMarketTurnoverCompare() {
  const [shDays, szDays, quotes] = await Promise.all([
    fetchTencentIndexDays('sh000001'),
    fetchTencentIndexDays('sz399001'),
    tencentQuotes(['1.000001', '0.399001'])
  ])
  const shQuote = quotes.find((q) => q.secid === '1.000001')
  const szQuote = quotes.find((q) => q.secid === '0.399001')
  if (!shQuote || !szQuote || !shQuote.amount || !szQuote.amount) return null
  const shPrev = pickPrevTencentDay(shDays)
  const szPrev = pickPrevTencentDay(szDays)
  if (!shPrev || !szPrev || shPrev.date !== szPrev.date) return null
  const cutoff = [shQuote.quoteTime, szQuote.quoteTime]
    .map((t) => String(t || '').slice(0, 5).replace(':', ''))
    .filter((t) => /^\d{4}$/.test(t))
    .sort()[0]
  if (!cutoff) return null
  const prevSh = amountAtTencentTime(shPrev.rows, cutoff)
  const prevSz = amountAtTencentTime(szPrev.rows, cutoff)
  if (!prevSh || !prevSz) return null
  const todayAmount = Number(shQuote.amount) + Number(szQuote.amount)
  const prevAmount = prevSh + prevSz
  if (!Number.isFinite(todayAmount) || todayAmount <= 0 || prevAmount <= 0) return null
  const ratio = todayAmount / prevAmount - 1
  const tag = ratio >= 0.05 ? '放量' : ratio <= -0.05 ? '缩量' : '量平'
  const date = shPrev.date
  return {
    prevDate: `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`,
    time: `${cutoff.slice(0, 2)}:${cutoff.slice(2)}`,
    todayAmount,
    prevAmount,
    ratio,
    tag,
    tone: tag === '放量' ? 'up' : tag === '缩量' ? 'down' : 'flat',
    band: '±5%',
    scope: 'sh+sz'
  }
}

/* 全市场涨跌家数：东财涨跌分布，覆盖沪深两市正在交易的 A 股（不是上证指数单市场口径） */
async function getMarketBreadth() {
  return cached('market:breadth', 3000, async () => {
    const url =
      `https://push2ex.eastmoney.com/getTopicZDFenBu?ut=${UT_POOL}&dpt=wz.ztzt&_=${Date.now()}`
    const json = await fetchJson(url, { timeout: 10000 })
    const bins = json && json.data && json.data.fenbu
    if (!Array.isArray(bins) || !bins.length) return null
    let up = 0
    let down = 0
    let flat = 0
    bins.forEach((bin) => {
      if (!bin) return
      Object.keys(bin).forEach((key) => {
        const edge = Number(key)
        const count = num(bin[key], 0)
        if (!Number.isFinite(edge) || !Number.isFinite(count) || count <= 0) return
        if (edge > 0) up += count
        else if (edge < 0) down += count
        else flat += count
      })
    })
    const total = up + down + flat
    if (up + down < 1000 || down <= 0) return null
    const qdate = String((json.data && json.data.qdate) || '')
    return {
      up,
      down,
      flat,
      total,
      date: /^\d{8}$/.test(qdate)
        ? `${qdate.slice(0, 4)}-${qdate.slice(4, 6)}-${qdate.slice(6, 8)}`
        : '',
      scope: 'sh+sz'
    }
  })
}

async function getTrends(secid, { compare = false } = {}) {
  if (!/^\d{1,2}\.(\d{6}|BK\d{4})$/.test(String(secid))) {
    throw new Error('secid 非法')
  }
  const data = await cached(`trend:${secid}`, 2000, async () => {
    const { preClose, rows } = await fetchTrendRows(secid, 1)
    if (!rows.length) {
      return { preClose, points: [], last: null, date: '', time: '', amount: 0, volume: 0 }
    }
    const points = []
    let amountSum = 0
    let volumeSum = 0
    rows.forEach((row) => {
      const p = String(row).split(',')
      const t = p[0] ? p[0].slice(-5) : ''
      const open = num(p[1], null)
      const close = num(p[2], null)
      const volume = num(p[5], null)
      const amount = num(p[6], 0)
      if (t && close != null) {
        points.push({ t, p: close, o: open, v: volume })
        if (Number.isFinite(volume)) volumeSum += volume
        if (Number.isFinite(amount)) amountSum += amount
      }
    })
    const last = points.length ? points[points.length - 1].p : null
    const date = rows.length ? String(rows[0]).slice(0, 10) : ''
    const time = points.length ? points[points.length - 1].t : ''
    return { preClose, points, last, date, time, amount: amountSum, volume: volumeSum }
  })
  const result = { ...data }
  if (secid === '1.000001') {
    try {
      result.breadth = await getMarketBreadth()
    } catch (err) {
      result.breadth = null
    }
  }
  if (!compare) return result
  result.compare = null
  try {
    const prev = await getPrevTrendSession(secid)
    result.compare = buildTrendCompare(data, prev)
  } catch (err) {
    /* 单指数对比失败不影响分时本身 */
  }
  if (secid === '1.000001') {
    try {
      result.marketCompare = await getMarketTurnoverCompare()
    } catch (err) {
      result.marketCompare = null
    }
  }
  return result
}

function boardFlowSnapshot(history, tradeDate, prevTradeDate = null) {
  const stamp = String(tradeDate || '').replace(/-/g, '')
  const prevStamp = prevTradeDate ? String(prevTradeDate).replace(/-/g, '') : null
  const rows = (history || []).map((x) => ({
    ...x,
    date: String(x.date || '').replace(/-/g, '')
  }))
  const sorted = rows.sort((a, b) => (a.date < b.date ? -1 : 1))
  const todayRow = sorted.find((x) => x.date === stamp) || null
  /* 优先按真实上一交易日取数，避免历史里夹带非交易日行或今日行 */
  let yesterday = prevStamp ? sorted.find((x) => x.date === prevStamp) || null : null
  if (!yesterday) {
    const prior = sorted.filter((x) => x.date < stamp)
    yesterday = prior.length ? prior[prior.length - 1] : null
  }
  return { todayRow, yesterday, history: sorted.slice(-5) }
}

module.exports = {
  getPool,
  getLatestTradingPool,
  getPrevTradingPool,
  findPoolBack,
  getBoards,
  getBoardQuotes,
  scanMarketLeaders,
  scanDecliners,
  scanTailSurprises,
  batchQuotes,
  tencentQuotes,
  getTodayFlow,
  getFlowHistory,
  recordFlow,
  storedFlow,
  getConstituents,
  getTrends,
  getMiniTrend,
  getMiniTrends,
  tencentKline,
  boardFlowSnapshot,
  normalizePoolItem,
  quotePhaseOf,
  getMarketBreadth,
  getBoardUniverse,
  getStockIndustryNames,
  getBoardMemberCodes,
  peekBoardMemberCodes,
  getStockTags,
  getStockTagIndex,
  getStockTagSupplement,
  normalizeStockCode,
  parseStockTagRow,
  parseF10CoreThemeRows,
  UT_QUOTE
}