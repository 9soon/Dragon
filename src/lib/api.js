async function request(path, { timeout = 22000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const res = await fetch(path, {
      signal: controller.signal,
      headers: { Accept: 'application/json' }
    })
    if (res.status === 404) {
      const port =
        typeof window !== 'undefined' && window.location ? window.location.port : ''
      const host =
        (typeof window !== 'undefined' && window.location && window.location.hostname) ||
        '127.0.0.1'
      if (port === '8787' || port === '8788') {
        throw new Error(
          `接口不存在（404）：当前 ${port} 端口是旧后端，缺少该接口。请改用 http://${host}:8795/ 打开。`
        )
      }
      throw new Error('接口不存在（404）：当前后端是旧版本，请关闭旧服务后重启。')
    }
    let data = null
    try {
      data = await res.json()
    } catch (e) {
      throw new Error(`数据解析失败 (${res.status})`)
    }
    if (!res.ok || data.ok === false) {
      throw new Error((data && data.error) || `请求失败 (${res.status})`)
    }
    return data
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('请求超时，数据源可能繁忙')
    throw err
  } finally {
    clearTimeout(timer)
  }
}

export function getDashboard({ force = false } = {}) {
  return request(`/api/dashboard${force ? '?refresh=1' : ''}`, { timeout: 30000 })
}

export function getQuotes(secids, { seal = false } = {}) {
  if (!secids || !secids.length) return Promise.resolve({ ok: true, quotes: [] })
  return request(
    `/api/quotes?secids=${encodeURIComponent(secids.join(','))}${seal ? '&seal=1' : ''}`,
    { timeout: 8000 }
  )
}

export function getTrend(secid, { compare = false } = {}) {
  return request(
    `/api/trend?secid=${encodeURIComponent(secid)}${compare ? '&compare=1' : ''}`,
    { timeout: 8000 }
  )
}

/* 推荐 / 强势卡片上的迷你分时（压缩后的价格 + 均价序列） */
export function getMiniTrends(secids) {
  if (!secids || !secids.length) return Promise.resolve({ ok: true, items: {} })
  return request(`/api/mini-trends?secids=${encodeURIComponent(secids.join(','))}`, {
    timeout: 9000
  })
}

export function getAuction() {
  return request('/api/auction', { timeout: 18000 })
}

/* 首页「早盘竞价结果」摘要：竞价异动结论 + 方向封单榜（只读快照 / 竞价窗口实时） */
export function getAuctionBrief() {
  return request('/api/auction-brief', { timeout: 12000 })
}

/* 竞价页「板块雷达」：板块抢筹榜（题材 / 行业，自算强度）+ 题材库；传 t=HH:mm 回放当日已记录采样 */
export function getSectorRadar({ t } = {}) {
  return request(`/api/sector-radar${t ? `?t=${encodeURIComponent(t)}` : ''}`, { timeout: 18000 })
}

/* 个股标签：所属概念（细分，东财 f103）+ 省份（东财 f102 地域板块）；批量查询，单次最多 300 个代码 */
export function getStockTags(codes) {
  if (!codes || !codes.length) return Promise.resolve({ ok: true, tags: {} })
  return request(`/api/stock-tags?codes=${encodeURIComponent(codes.slice(0, 300).join(','))}`, {
    timeout: 12000
  })
}

/* 打板页四栏（竞价 / 即将涨停 / 风向标 / 涨停）；entry=1 只取首页入口摘要 */
export function getDaban({ entry = false } = {}) {
  return request(`/api/daban${entry ? '?entry=1' : ''}`, { timeout: 20000 })
}

export function getAlerts() {
  return request('/api/alerts', { timeout: 12000 })
}

/* 只读服务端留痕，不触发重新扫描；用于午间 / 收盘后回答“为什么没弹” */
export function getAlertDiagnostics() {
  return request('/api/alert-diagnostics', { timeout: 6000 })
}

export function getRecAudit({ days = 10, force = false } = {}) {
  return request(
    `/api/rec-audit?days=${encodeURIComponent(days)}${force ? '&refresh=1' : ''}`,
    { timeout: 20000 }
  )
}

export function getOvernight() {
  return request('/api/overnight', { timeout: 18000 })
}

export function getDragonProfile({ force = false, days = 30 } = {}) {
  return request(
    `/api/dragon-profile?days=${encodeURIComponent(days)}${force ? '&refresh=1' : ''}`,
    { timeout: 20000 }
  )
}