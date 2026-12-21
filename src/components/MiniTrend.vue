<script setup>
import { computed, onBeforeUnmount, watch } from 'vue'
import { miniTrendState, secidOf, subscribeMiniTrend } from '../lib/minitrends'

/*
 * 迷你分时缩小图（推荐 / 强势卡片用）
 * - 红涨绿跌：最新价高于昨收红，低于昨收绿；虚线是昨收，黄线是分时均价
 * - 横轴按 9:30–15:00 固定 241 格铺开：早盘只画左半截，不把走势拉满误导
 * - 数据是「上一交易日」时分时（如竞价前 / 节假日），左上角标日期而不是“分时”
 */
const props = defineProps({
  code: { type: String, default: '' },
  secid: { type: String, default: '' },
  width: { type: Number, default: 84 },
  height: { type: Number, default: 30 },
  showAvg: { type: Boolean, default: true },
  tag: { type: Boolean, default: true }
})

const gradId = `mt-${Math.random().toString(36).slice(2, 9)}`
const SESSION_SLOTS = 240
const padX = 1.5
const padY = 2.5
const TONE_COLOR = { up: '#ff5460', down: '#2bd39a', flat: '#8b96a9' }

const sid = computed(() => props.secid || secidOf(props.code))

let stop = null
watch(
  sid,
  (s) => {
    if (stop) stop()
    stop = s ? subscribeMiniTrend(s) : null
  },
  { immediate: true }
)
onBeforeUnmount(() => {
  if (stop) stop()
  stop = null
})

const item = computed(() => (sid.value ? miniTrendState.items[sid.value] : null))

function numOrNull(v) {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

const view = computed(() => {
  const it = item.value
  if (!it) return { loading: true, empty: false, geo: null }
  const rawPts = Array.isArray(it.points) ? it.points : []
  const pts = rawPts
    .map((p, i) => ({
      p: Array.isArray(p) ? numOrNull(p[0]) : null,
      a: Array.isArray(p) ? numOrNull(p[1]) : null,
      idx: Array.isArray(p) && numOrNull(p[2]) != null ? numOrNull(p[2]) : i
    }))
    .filter((p) => p.p != null)
  if (pts.length < 2) return { loading: false, empty: true, geo: null }
  const pre = numOrNull(it.preClose) != null && numOrNull(it.preClose) > 0 ? numOrNull(it.preClose) : null
  const w = props.width
  const h = props.height
  const values = []
  if (pre != null) values.push(pre)
  for (const p of pts) {
    values.push(p.p)
    if (props.showAvg && p.a != null) values.push(p.a)
  }
  const min = Math.min(...values)
  const max = Math.max(...values)
  let span = max - min
  if (!(span > 0)) span = Math.max(max * 0.004, 0.02)
  const innerW = w - padX * 2
  const innerH = h - padY * 2
  const xOf = (idx) => padX + Math.min(1, Math.max(0, idx / SESSION_SLOTS)) * innerW
  const yOf = (v) => padY + (1 - (v - min) / span) * innerH

  const pricePts = pts.map((p) => [xOf(p.idx), yOf(p.p)])
  let line = `M ${pricePts[0][0].toFixed(2)} ${pricePts[0][1].toFixed(2)}`
  for (let i = 1; i < pricePts.length; i++) {
    line += ` L ${pricePts[i][0].toFixed(2)} ${pricePts[i][1].toFixed(2)}`
  }
  const lastPt = pricePts[pricePts.length - 1]
  const area = `${line} L ${lastPt[0].toFixed(2)} ${h} L ${pricePts[0][0].toFixed(2)} ${h} Z`

  let avgLine = ''
  if (props.showAvg) {
    const avgPts = []
    for (const p of pts) {
      if (p.a == null) continue
      avgPts.push([xOf(p.idx), yOf(p.a)])
    }
    if (avgPts.length >= 2) {
      avgLine = `M ${avgPts[0][0].toFixed(2)} ${avgPts[0][1].toFixed(2)}`
      for (let i = 1; i < avgPts.length; i++) {
        avgLine += ` L ${avgPts[i][0].toFixed(2)} ${avgPts[i][1].toFixed(2)}`
      }
    }
  }

  const last = pts[pts.length - 1].p
  const tone = pre == null ? 'flat' : last > pre + 1e-9 ? 'up' : last < pre - 1e-9 ? 'down' : 'flat'
  return {
    loading: false,
    empty: false,
    geo: {
      line,
      area,
      avgLine,
      baseY: pre != null ? yOf(pre) : null,
      lastPt,
      tone
    },
    last,
    pre,
    avg: pts[pts.length - 1].a,
    pct: numOrNull(it.pct),
    time: it.time || '',
    date: it.date || '',
    name: it.name || '',
    error: it.error || ''
  }
})

const color = computed(() => TONE_COLOR[(view.value.geo && view.value.geo.tone) || 'flat'])
const isOld = computed(() => {
  const d = view.value.date
  return !!(d && miniTrendState.tradeDate && d !== miniTrendState.tradeDate)
})
const tagText = computed(() => {
  const d = view.value.date
  if (!d) return ''
  if (!isOld.value) return '分时'
  return `${d.slice(4, 6)}-${d.slice(6, 8)}`
})
const titleText = computed(() => {
  const v = view.value
  if (!v.geo) return v.loading ? '分时读取中' : v.error || '暂无分时'
  const parts = []
  parts.push(`${v.name || ''} 分时${v.date ? ` ${v.date.slice(4, 6)}-${v.date.slice(6, 8)}` : ''}`)
  if (v.time) parts.push(`截至 ${v.time}`)
  if (v.last != null) parts.push(`现价 ${v.last}`)
  if (v.avg != null && props.showAvg) parts.push(`均价 ${v.avg}`)
  if (v.pct != null) parts.push(`${v.pct >= 0 ? '+' : ''}${v.pct}%`)
  return parts.join(' · ')
})
</script>

<template>
  <div
    class="mini-trend"
    :style="{ width: width + 'px', height: height + 'px' }"
    :title="titleText"
    :aria-label="titleText"
    role="img"
  >
    <svg
      v-if="view.geo"
      :viewBox="`0 0 ${width} ${height}`"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient :id="gradId" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" :stop-color="color" stop-opacity="0.28" />
          <stop offset="100%" :stop-color="color" stop-opacity="0" />
        </linearGradient>
      </defs>
      <line
        v-if="view.geo.baseY != null"
        x1="0"
        :y1="view.geo.baseY.toFixed(2)"
        :x2="width"
        :y2="view.geo.baseY.toFixed(2)"
        stroke="rgba(255,255,255,.18)"
        stroke-width="0.8"
        stroke-dasharray="2.4 2.4"
      />
      <path :d="view.geo.area" :fill="`url(#${gradId})`" />
      <path
        v-if="view.geo.avgLine"
        :d="view.geo.avgLine"
        fill="none"
        stroke="#f3c777"
        stroke-opacity="0.82"
        stroke-width="1"
        stroke-linejoin="round"
        stroke-linecap="round"
        vector-effect="non-scaling-stroke"
      />
      <path
        :d="view.geo.line"
        fill="none"
        :stroke="color"
        stroke-width="1.35"
        stroke-linejoin="round"
        stroke-linecap="round"
        vector-effect="non-scaling-stroke"
      />
      <circle
        :cx="view.geo.lastPt[0].toFixed(2)"
        :cy="view.geo.lastPt[1].toFixed(2)"
        r="1.9"
        :fill="color"
      />
    </svg>
    <div v-else class="mt-empty" :class="{ 'is-loading': view.loading }">
      <span v-if="view.loading" class="mt-skel"></span>
      <em v-else>无分时</em>
    </div>
    <span v-if="tag && tagText" class="mt-tag" :class="{ 'mt-tag--old': isOld }">{{ tagText }}</span>
  </div>
</template>

<style scoped>
.mini-trend {
  position: relative;
  flex: 0 0 auto;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.025);
  overflow: hidden;
}

.mini-trend svg {
  display: block;
  width: 100%;
  height: 100%;
}

.mt-empty {
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
}

.mt-empty em {
  font-style: normal;
  font-size: 8.5px;
  line-height: 1;
  letter-spacing: 0.04em;
  color: var(--dim);
}

.mt-skel {
  display: block;
  width: 68%;
  height: 1px;
  background: linear-gradient(
    90deg,
    rgba(255, 255, 255, 0.06),
    rgba(255, 255, 255, 0.26),
    rgba(255, 255, 255, 0.06)
  );
  background-size: 200% 100%;
  animation: mt-shimmer 1.2s linear infinite;
}

@keyframes mt-shimmer {
  from {
    background-position: 200% 0;
  }
  to {
    background-position: -200% 0;
  }
}

.mt-tag {
  position: absolute;
  top: 1px;
  left: 2px;
  padding: 0 2px;
  border-radius: 3px;
  background: rgba(6, 8, 13, 0.55);
  font-size: 8px;
  line-height: 10px;
  letter-spacing: 0.02em;
  color: rgba(255, 255, 255, 0.55);
  pointer-events: none;
}

.mt-tag--old {
  color: #ffb45e;
}

@media (prefers-reduced-motion: reduce) {
  .mt-skel {
    animation: none;
  }
}
</style>
