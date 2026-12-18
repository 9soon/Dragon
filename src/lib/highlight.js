/* 显著点：只从后端已经返回的理由字段里挑一条最值得先看的，不新增任何结论或数字 */

function cleanLines(list) {
  return (Array.isArray(list) ? list : [])
    .filter((x) => typeof x === 'string' && x.trim())
    .map((x) => x.trim())
}

function plainQuoteLine(line) {
  return /^(竞价|实时|成交|量比)\s/.test(line) || /^竞价额\s/.test(line)
}

/* 优先级：弱转强/转势 > 竞价路径 > 反包 > 同板块共振 > 节点 > 三关 */
const ALERT_SALIENT_PATTERNS = [
  /弱转强|转强/,
  /竞价路径|水下/,
  /反包/,
  /同板块|板块共振/,
  /节点/,
  /三关/
]

/* 竞价 / 盘中预警推荐：优先弱转强、竞价路径、板块共振、节点等非行情复述类理由 */
export function alertSalient(rec) {
  if (!rec) return ''
  const reasons = cleanLines(rec.reasons)
  const clues = reasons.filter((line) => !plainQuoteLine(line))
  for (const re of ALERT_SALIENT_PATTERNS) {
    const hit = clues.find((line) => re.test(line))
    if (hit) return hit
  }
  if (clues.length) return clues[0]
  if (reasons.length) return reasons[0]
  return cleanLines(rec.tags).join(' · ')
}

/* 板块溢出观察：第一条理由就是“哪个板块有几只核心封在涨停价、核心是谁” */
export function spillSalient(item) {
  if (!item) return ''
  const reasons = cleanLines(item.reasons)
  return reasons[0] || cleanLines(item.tags).join(' · ')
}

/* 竞价强势板块：核心贴板数量 + 是否过三关，信息都来自原对象 */
export function sectorSalient(sector) {
  if (!sector) return ''
  const cores = Array.isArray(sector.cores) ? sector.cores.filter((c) => c && c.name) : []
  const names = cores
    .slice(0, 3)
    .map((c) => c.name)
    .join('、')
  const count = sector.coreCount || cores.length
  if (!count) return ''
  return `${sector.sector}：${count} 只核心贴板${names ? `（${names}）` : ''}${
    sector.sectorReady ? ' · 板块三关通过' : ''
  }`
}

/* 隔夜严格候选 / 准备池：优先核心扣分或核心/板块角色，其次节点，再退回理由首行 */
export function overnightSalient(item) {
  if (!item) return ''
  const why = cleanLines(item.why && item.why.length ? item.why : item.reasons)
  const penalty = why.find((line) => line.startsWith('核心修正'))
  if (penalty) return penalty
  const extra = why.find(
    (line) =>
      !/^准备池 |^节点 |^核心校验|^隔夜评分 |^三关 \+ 画像/.test(line) &&
      !/^\d+ 板 → \d+ 板$/.test(line)
  )
  if (extra) return extra
  const nodeWhy = Array.isArray(item.nodeWhy) ? item.nodeWhy[0] : item.nodeWhy
  if (item.nodeLabel && nodeWhy) {
    return `节点 ${item.nodeLabel}${item.nodeScore != null ? ` ${item.nodeScore}` : ''} · ${nodeWhy}`
  }
  if (item.coreWhy) return item.coreWhy
  return why[0] || cleanLines(item.tags).join(' · ')
}
