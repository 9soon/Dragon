'use strict'

/*
 * 盘前新闻线索
 * - 只做“线索”，不做因果判断：新闻真假、受益逻辑、是否被资金认可，仍须人工核验
 * - 主源：东方财富搜索（按链关键词找近期文章）+ 7x24 快讯（最新盘前要闻）
 * - 缓存：搜索 10 分钟、快讯 2 分钟；上游失败时保留旧缓存，不阻塞竞价接口
 * - 不补造新闻：搜不到就返回空，页面明确写“暂无匹配线索”
 */

const { fetchText, beijingNow, dateStamp } = require('./util')

const SEARCH_URL = 'https://search-api-web.eastmoney.com/search/jsonp'
const LIVE_URL =
  'https://newsapi.eastmoney.com/kuaixun/v1/getlist_102_ajaxResult_100_1_.html'

const SEARCH_TTL = 10 * 60 * 1000
const LIVE_TTL = 2 * 60 * 1000
const SEARCH_TIMEOUT = 8000
const MAX_AGE_DAYS = 5

const QUERIES = {
  hw_compute: { q: '华为昇腾', alt: '国产算力' },
  robot: { q: '人形机器人', alt: '机器人' },
  auto: { q: '智能驾驶', alt: '汽车零部件' },
  energy: { q: '储能', alt: '锂电' },
  consumer: { q: '消费', alt: '零售' },
  pharma: { q: '创新药', alt: '医药' },
  chem: { q: '特种化工', alt: '化工' },
  metal: { q: '有色金属', alt: '稀土' },
  power: { q: '电力', alt: '核电' },
  infra: { q: '基建', alt: '房地产' },
  media: { q: 'AI应用', alt: '游戏' },
  agri: { q: '种业', alt: '农业' },
  military: { q: '军工', alt: '航天' },
  transport: { q: '物流', alt: '航运' },
  coal: { q: '煤炭', alt: '焦炭' },
  finance: { q: '券商', alt: '金融' }
}

const EVENT_WORDS = [
  '发布',
  '成立',
  '组建',
  '获批',
  '核准',
  '中标',
  '签约',
  '合作',
  '订单',
  '收购',
  '重组',
  '增持',
  '回购',
  '涨价',
  '提价',
  '突破',
  '投产',
  '扩产',
  '政策',
  '规划',
  '会议',
  '国资委',
  '部委',
  '补贴',
  '关税',
  '出口',
  '制裁',
  '禁令',
  '量产',
  '落地',
  '融资'
]

const NOISE_WORDS = [
  'ETF',
  '基金',
  '指数',
  '收评',
  '午评',
  '复盘',
  '震荡',
  '走低',
  '回落',
  '大跌',
  '跌停',
  '涨幅榜',
  '主力资金'
]

const liveCache = { at: 0, items: [], error: '' }
let liveLoading = null
const searchCache = new Map()
const searchLoading = new Map()

function stripTags(text) {
  return String(text || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim()
}

function parseJsonp(text) {
  const raw = String(text || '').trim()
  if (!raw) throw new Error('新闻接口返回为空')
  /* 7x24 是 var ajaxResult={...}；搜索是 cb({...}) 包裹，两种都要兼容 */
  if (/^var\s+\w+\s*=/.test(raw)) {
    return JSON.parse(raw.slice(raw.indexOf('=') + 1).replace(/;\s*$/, ''))
  }
  const start = raw.indexOf('(')
  const end = raw.lastIndexOf(')')
  if (start >= 0 && end > start) {
    return JSON.parse(raw.slice(start + 1, end))
  }
  throw new Error('新闻接口返回格式异常')
}

function dayNumber(dateStr) {
  const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return null
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

function withinDays(dateStr, days) {
  const d = dayNumber(dateStr)
  if (d == null) return false
  const today = String(dateStamp(beijingNow()))
  const t = Date.UTC(
    Number(today.slice(0, 4)),
    Number(today.slice(4, 6)) - 1,
    Number(today.slice(6, 8))
  )
  return t - d <= days * 24 * 60 * 60 * 1000 && d - t <= 24 * 60 * 60 * 1000
}

function timeLabel(dateStr) {
  const s = String(dateStr || '')
  return s.length >= 16 ? s.slice(5, 16) : s
}

function scoreArticle(item, keywords) {
  const text = `${item.title} ${item.summary}`
  let score = 0
  for (const w of keywords) if (w && text.includes(w)) score += 1
  for (const w of EVENT_WORDS) if (text.includes(w)) score += 3
  for (const w of NOISE_WORDS) if (text.includes(w)) score -= 2
  if (withinDays(item.date, 1)) score += 3
  else if (withinDays(item.date, 3)) score += 1
  return score
}

async function searchOnce(query) {
  const param = encodeURIComponent(
    JSON.stringify({
      uid: '',
      keyword: query,
      type: ['cmsArticleWebOld'],
      client: 'web',
      clientType: 'web',
      clientVersion: 'curr',
      param: {
        cmsArticleWebOld: {
          searchScope: 'default',
          sort: 'default',
          pageIndex: 1,
          pageSize: 10,
          preTag: '<em>',
          postTag: '</em>'
        }
      }
    })
  )
  const text = await fetchText(`${SEARCH_URL}?cb=cb&param=${param}`, {
    timeout: SEARCH_TIMEOUT,
    referer: 'https://so.eastmoney.com/'
  })
  const json = parseJsonp(text)
  const rows = (json && json.result && json.result.cmsArticleWebOld) || []
  return rows.map((row) => ({
    title: stripTags(row.title),
    summary: stripTags(row.content).slice(0, 160),
    date: String(row.date || ''),
    time: timeLabel(row.date),
    media: stripTags(row.mediaName),
    url: String(row.url || '')
  }))
}

async function fetchClusterSearch(clusterKey) {
  const conf = QUERIES[clusterKey]
  if (!conf) return []
  const keywords = [conf.q, conf.alt].filter(Boolean)
  const seen = new Set()
  const rows = []

  for (const query of keywords) {
    let list = []
    try {
      list = await searchOnce(query)
    } catch (err) {
      continue
    }
    for (const row of list) {
      if (!row.title || seen.has(row.title)) continue
      if (!withinDays(row.date, MAX_AGE_DAYS)) continue
      /* 基金 / ETF 推广稿不是产业催化，直接跳过 */
      if (/ETF|基金推广|基金份额/.test(row.title)) continue
      if (!keywords.some((k) => `${row.title} ${row.summary}`.includes(k))) continue
      seen.add(row.title)
      rows.push({ ...row, score: scoreArticle(row, keywords) })
    }
    /* 主关键词已经有足够线索就不再打备用关键词，减少上游请求 */
    if (rows.filter((x) => x.score >= 3).length >= 2) break
  }

  return rows
    .filter((x) => x.score >= 1)
    .sort((a, b) => b.score - a.score || b.date.localeCompare(a.date))
    .slice(0, 2)
    .map(({ score, ...rest }) => rest)
}

function cacheOf(clusterKey) {
  const hit = searchCache.get(clusterKey)
  if (hit && Date.now() - hit.at < SEARCH_TTL) return hit
  return null
}

async function getClusterCatalysts(clusterKey, waitMs = 0) {
  const hit = cacheOf(clusterKey)
  if (hit) return hit.items
  if (!QUERIES[clusterKey]) return []

  if (!searchLoading.has(clusterKey)) {
    const task = fetchClusterSearch(clusterKey)
      .then((items) => {
        searchCache.set(clusterKey, { at: Date.now(), items })
        return items
      })
      .catch(() => {
        searchCache.set(clusterKey, { at: Date.now(), items: [] })
        return []
      })
      .finally(() => {
        searchLoading.delete(clusterKey)
      })
    searchLoading.set(clusterKey, task)
  }

  if (waitMs > 0) {
    await Promise.race([searchLoading.get(clusterKey), new Promise((r) => setTimeout(r, waitMs))])
    const ready = cacheOf(clusterKey)
    if (ready) return ready.items
  }
  return []
}

async function refreshLive() {
  if (liveLoading) return liveLoading
  liveLoading = (async () => {
    try {
      const text = await fetchText(LIVE_URL, {
        timeout: SEARCH_TIMEOUT,
        referer: 'https://finance.eastmoney.com/'
      })
      const json = parseJsonp(text)
      const list = (json && json.LivesList) || []
      const items = list
        .map((x) => ({
          title: stripTags(x.title),
          summary: stripTags(x.digest).slice(0, 140),
          date: String(x.showtime || ''),
          time: timeLabel(x.showtime),
          media: '东方财富 7x24',
          url: String(x.url_w || '')
        }))
        .filter((x) => x.title)
      liveCache.items = items
      liveCache.at = Date.now()
      liveCache.error = ''
    } catch (err) {
      liveCache.error = err && err.message ? err.message : '新闻快讯获取失败'
      if (!liveCache.at) liveCache.at = Date.now()
    } finally {
      liveLoading = null
    }
  })()
  return liveLoading
}

function isTrivial(item) {
  const text = `${item.title} ${item.summary}`
  if (NOISE_WORDS.some((w) => text.includes(w)) && !EVENT_WORDS.some((w) => text.includes(w))) {
    const pureIndex = /(指数|股价)(上涨|下跌|涨|跌|报)/.test(text)
    if (pureIndex || text.includes('ETF')) return true
  }
  return false
}

function getTopNews(limit = 5) {
  const fresh = liveCache.at && Date.now() - liveCache.at < LIVE_TTL
  if (!fresh && !liveLoading) refreshLive()
  return liveCache.items
    .filter((x) => !isTrivial(x))
    .slice(0, limit)
    .map(({ title, time, media, url }) => ({ title, time, media, url }))
}

function newsMeta() {
  return {
    at: liveCache.at ? new Date(liveCache.at).toISOString() : null,
    error: liveCache.error || '',
    cached: liveCache.items.length
  }
}

async function ensureNews(waitMs = 0) {
  const fresh = liveCache.at && Date.now() - liveCache.at < LIVE_TTL
  if (!fresh && !liveLoading) refreshLive()
  if (waitMs > 0 && liveLoading) {
    await Promise.race([liveLoading, new Promise((r) => setTimeout(r, waitMs))])
  }
  return newsMeta()
}

module.exports = {
  getClusterCatalysts,
  getTopNews,
  ensureNews,
  newsMeta,
  QUERIES
}
