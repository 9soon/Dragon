import { reactive } from 'vue'
import { getMiniTrends } from './api'

/*
 * 迷你分时共享仓库：
 * - 组件只管订阅 secid，20ms 内的订阅会合并成一次批量请求（每批最多 16 只）
 * - 单只 20 秒 TTL；交易时段（9:15–11:32 / 13:00–15:03）每 25 秒刷新一次，午休与休市不轮询
 * - 数据来自腾讯分时逐分钟（东财主节点直连作备用），服务端压缩为 [价格, 均价, 分钟序号]；取不到就显示空态，不拿别的数据凑
 */
const TTL = 20000
const POLL_MS = 25000
const MAX_BATCH = 16

export const miniTrendState = reactive({
  items: {},
  tradeDate: '',
  live: false,
  at: 0,
  error: ''
})

const active = new Map()
const pending = new Set()
let flushTimer = null
let pollTimer = null
let flushing = false

export function secidOf(code) {
  const c = String(code || '').trim()
  if (!/^\d{6}$/.test(c)) return ''
  return (/^6/.test(c) ? '1.' : '0.') + c
}

function inTradingWindow(now = new Date()) {
  const day = now.getDay()
  if (day === 0 || day === 6) return false
  const m = now.getHours() * 60 + now.getMinutes()
  return (m >= 9 * 60 + 15 && m <= 11 * 60 + 32) || (m >= 13 * 60 && m <= 15 * 60 + 3)
}

function scheduleFlush(delay = 20) {
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    flush()
  }, delay)
}

async function flush() {
  if (flushing) {
    scheduleFlush(60)
    return
  }
  const now = Date.now()
  const list = Array.from(pending).filter((s) => {
    const hit = miniTrendState.items[s]
    return !hit || now - (hit._at || 0) >= TTL
  })
  pending.clear()
  if (!list.length) return
  flushing = true
  try {
    for (let i = 0; i < list.length; i += MAX_BATCH) {
      const chunk = list.slice(i, i + MAX_BATCH)
      try {
        const res = await getMiniTrends(chunk)
        if (res.tradeDate) miniTrendState.tradeDate = res.tradeDate
        miniTrendState.live = !!res.live
        miniTrendState.at = res.at || Date.now()
        miniTrendState.error = ''
        const items = res.items || {}
        const stamp = Date.now()
        for (const secid of chunk) {
          const item = items[secid]
          if (item && !item.error) {
            miniTrendState.items[secid] = { ...item, _at: stamp, _miss: false }
          } else if (!miniTrendState.items[secid] || miniTrendState.items[secid]._miss) {
            miniTrendState.items[secid] = {
              secid,
              code: secid.split('.')[1],
              error: (item && item.error) || '暂无分时',
              points: [],
              _at: stamp,
              _miss: true
            }
          } else {
            /* 刷新失败时保留上一份有效分时，只把尝试时间往后挪，避免反复打上游 */
            miniTrendState.items[secid] = { ...miniTrendState.items[secid], _at: stamp }
          }
        }
      } catch (err) {
        miniTrendState.error = (err && err.message) || '分时读取失败'
        const stamp = Date.now()
        for (const secid of chunk) {
          if (!miniTrendState.items[secid]) {
            miniTrendState.items[secid] = {
              secid,
              code: secid.split('.')[1],
              error: miniTrendState.error,
              points: [],
              _at: stamp,
              _miss: true
            }
          }
        }
      }
    }
  } finally {
    flushing = false
    if (pending.size) scheduleFlush(0)
  }
}

function ensurePoll() {
  if (pollTimer || typeof window === 'undefined') return
  pollTimer = setInterval(() => {
    if (!active.size) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (!inTradingWindow()) return
    const now = Date.now()
    for (const secid of active.keys()) {
      const hit = miniTrendState.items[secid]
      if (!hit || now - (hit._at || 0) >= TTL - 1000) pending.add(secid)
    }
    if (pending.size) scheduleFlush(0)
  }, POLL_MS)
}

/* 返回取消订阅函数，组件卸载时调用 */
export function subscribeMiniTrend(secid) {
  const s = String(secid || '')
  if (!/^\d\.\d{6}$/.test(s)) return () => {}
  active.set(s, (active.get(s) || 0) + 1)
  pending.add(s)
  scheduleFlush()
  ensurePoll()
  let done = false
  return () => {
    if (done) return
    done = true
    const n = (active.get(s) || 0) - 1
    if (n > 0) active.set(s, n)
    else active.delete(s)
  }
}
