/* 个股标签仓库：所属概念（细分）+ 省份
   - 由东财公开列表字段 f102（地域板块）/ f103（所属概念）生成，只用于展示，不参与评分
   - 所有 <StockTags> 组件共用这一份内存缓存；同一轮渲染里收集到的代码合并成批量请求（≤300 个/次）
   - 指数 secid（1.000xxx / 0.399xxx）不查，返回空字符串；北交所代码（4/8/92 开头）同样只用于展示标签 */
import { reactive } from 'vue'
import { getStockTags } from './api'

const state = reactive({ tags: {} })
const pending = new Set()
const inflight = new Set()
const retryAt = new Map()
let timer = null
let flushing = false

export function normalizeStockCode(input) {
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

function schedule(delay = 50) {
  if (timer) return
  timer = setTimeout(() => {
    timer = null
    flush()
  }, delay)
}

async function flush() {
  if (flushing) {
    schedule(80)
    return
  }
  if (!pending.size) return
  /* 已在途（上一批还没回来）的代码不重复发：同一代码只请求一次 */
  const batch = []
  for (const c of pending) {
    pending.delete(c)
    if (inflight.has(c)) continue
    batch.push(c)
    if (batch.length >= 300) break
  }
  if (!batch.length) return
  batch.forEach((c) => inflight.add(c))
  flushing = true
  try {
    const res = await getStockTags(batch)
    const tags = (res && res.tags) || {}
    const now = Date.now()
    batch.forEach((code) => {
      if (tags[code]) {
        state.tags[code] = { province: tags[code].province || '', concepts: tags[code].concepts || [] }
        retryAt.delete(code)
      } else {
        /* 索引里没有（新股 / 未收录）：1 分钟内不重复问，但也不显示假标签 */
        retryAt.set(code, now + 60000)
      }
    })
  } catch (err) {
    const now = Date.now()
    batch.forEach((code) => retryAt.set(code, now + 20000))
  } finally {
    batch.forEach((c) => inflight.delete(c))
    flushing = false
    if (pending.size) schedule(30)
  }
}

export function ensureStockTags(input) {
  const code = normalizeStockCode(input)
  if (!code) return
  if (state.tags[code]) return
  if (inflight.has(code)) return
  const until = retryAt.get(code)
  if (until && until > Date.now()) return
  pending.add(code)
  schedule()
}

export function stockTagsOf(input) {
  const code = normalizeStockCode(input)
  if (!code) return null
  return state.tags[code] || null
}
