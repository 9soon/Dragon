<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { miniTrendState, secidOf, subscribeMiniTrend } from '../lib/minitrends'
import { fmtPct, fmtPrice } from '../lib/format'

/*
 * 迷你分时面板（推荐 / 强势 / 预警 / 隔夜 / 准备池卡片用）
 * - 全宽面板：价格线 + 均价线 + 昨收虚线，红涨绿跌；横轴按 9:30–15:00 固定 241 格铺开，早盘只画左半截
 * - 面板直接标注：现价、涨跌幅、开盘、最高、最低、均价、昨收、截至时间（全部来自真实分时数据，缺字段就显示 --）
 * - 数据是「上一交易日」分时（如竞价前 / 节假日），左上角标日期并转橙色，不假装是今日
 */
const props = defineProps({
  code: { type: String, default: '' },
  secid: { type: String, default: '' },
  height: { type: Number, default: 44 },
  showAvg: { type: Boolean, default: true },
  tag: { type: Boolean, default: true }
})

const gradId = `mt-${Math.random().toString(36).slice(2, 9)}`
const SESSION_SLOTS = 240
const padX = 2
const padY = 5
const TONE_COLOR = { up: '#ff5663', down: '#2bd39a', flat: '#8b96a9' }
const TONE_SOFT = {
  up: 'rgba(255, 84, 96, 0.16)',
  down: 'rgba(43, 211, 154, 0.14)',
  flat: 'rgba(139, 150, 169, 0.14)'
}
const TONE_TEXT = { up: '#ff7d87', down: '#45e2b0', flat: '#aab4c6' }

/* 图表按容器真实像素宽度绘制：线宽/圆点不被拉伸变形 */
const boxRef = ref(null)
const boxW = ref(0)
let ro = null

onMounted(() => {
  const el = boxRef.value
  if (!el) return
  const first = Math.floor(el.clientWidth || 0)
  if (first > 0) boxW.value = first
  if (typeof ResizeObserver === 'undefined') return
  ro = new ResizeObserver((entries) => {
    for (const e of entries) {
      const w = Math.floor((e.contentRect && e.contentRect.width) || 0)
      if (w > 0 && w !== boxW.value) boxW.value = w
    }
  })
  ro.observe(el)
})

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
  if (ro) ro.disconnect()
  ro = null
})

const item = computed(() => (sid.value ? miniTrendState.items[sid.value] : null))

function numOrNull(v) {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

const view = computed(() => {
  const it = item.value
  if (!it) return { loading: true, empty: false, geo: null, stats: null }
  const rawPts = Array.isArray(it.points) ? it.points : []
  const pts = rawPts
    .map((p, i) => ({
      p: Array.isArray(p) ? numOrNull(p[0]) : null,
      a: Array.isArray(p) ? numOrNull(p[1]) : null,
      idx: Array.isArray(p) && numOrNull(p[2]) != null ? numOrNull(p[2]) : i
    }))
    .filter((p) => p.p != null)

  const preRaw = numOrNull(it.preClose)
  const pre = preRaw != null && preRaw > 0 ? preRaw : null
  const openRaw = numOrNull(it.open)
  const open = openRaw != null && openRaw > 0 ? openRaw : pts.length ? pts[0].p : null
  const last = pts.length ? pts[pts.length - 1].p : numOrNull(it.last)
  const avgRaw = pts.length && pts[pts.length - 1].a != null ? pts[pts.length - 1].a : numOrNull(it.avg)
  let high = numOrNull(it.high)
  let low = numOrNull(it.low)
  if (pts.length) {
    /* 服务端已给当日最高/最低；缺失或偏旧时和逐分钟极值取并集，不凭空造数 */
    let pMax = -Infinity
    let pMin = Infinity
    for (const p of pts) {
      if (p.p > pMax) pMax = p.p
      if (p.p < pMin) pMin = p.p
    }
    high = high != null && high > 0 ? Math.max(high, pMax) : pMax
    low = low != null && low > 0 ? Math.min(low, pMin) : pMin
  } else {
    high = high != null && high > 0 ? high : null
    low = low != null && low > 0 ? low : null
  }
  const pctRaw = numOrNull(it.pct)
  const pct =
    pctRaw != null
      ? pctRaw
      : pre != null && pre > 0 && last != null
        ? Math.round((last / pre - 1) * 10000) / 100
        : null

  const stats = {
    open: fmtPrice(open),
    high: fmtPrice(high),
    low: fmtPrice(low),
    avg: fmtPrice(avgRaw),
    pre: fmtPrice(pre),
    last: fmtPrice(last),
    pctText: fmtPct(pct)
  }

  const base = {
    stats,
    last,
    pre,
    avg: avgRaw,
    pct,
    time: it.time || '',
    date: it.date || '',
    name: it.name || '',
    error: it.error || ''
  }

  if (pts.length < 2) return { loading: false, empty: true, geo: null, ...base }

  const w = boxW.value || 300
  const h = props.height
  const values = []
  if (pre != null) values.push(pre)
  if (open != null) values.push(open)
  if (high != null) values.push(high)
  if (low != null) values.push(low)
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

  const tone =
    pre != null
      ? last > pre + 1e-9
        ? 'up'
        : last < pre - 1e-9
          ? 'down'
          : 'flat'
      : pct != null
        ? pct > 0
          ? 'up'
          : pct < 0
            ? 'down'
            : 'flat'
        : 'flat'

  return {
    loading: false,
    empty: false,
    ...base,
    geo: {
      w,
      h,
      line,
      area,
      avgLine,
      baseY: pre != null ? yOf(pre) : null,
      lastPt,
      tone,
      gridYs: [0.25, 0.5, 0.75].map((r) => (padY + r * innerH).toFixed(2)),
      midX: xOf(SESSION_SLOTS / 2).toFixed(2)
    }
  }
})

const tone = computed(() => (view.value.geo && view.value.geo.tone) || 'flat')
const color = computed(() => TONE_COLOR[tone.value])
const toneStyle = computed(() => ({
  '--mt-tone': color.value,
  '--mt-soft': TONE_SOFT[tone.value],
  '--mt-strong': TONE_TEXT[tone.value]
}))
const isOld = computed(() => {
  const d = view.value.date
  return !!(d && miniTrendState.tradeDate && d !== miniTrendState.tradeDate)
})
const tagText = computed(() => {
  const d = view.value.date
  if (isOld.value && d) return `${d.slice(4, 6)}-${d.slice(6, 8)}`
  return '分时'
})
const clockText = computed(() => {
  const v = view.value
  if (v.loading) return '读取中'
  if (v.time) return `截至 ${v.time}`
  return v.error || '暂无分时'
})
const titleText = computed(() => {
  const v = view.value
  if (!v.stats) return v.loading ? '分时读取中' : v.error || '暂无分时'
  const parts = []
  parts.push(
    `${v.name ? `${v.name} ` : ''}分时${v.date ? ` ${v.date.slice(4, 6)}-${v.date.slice(6, 8)}` : ''}`
  )
  if (v.time) parts.push(`截至 ${v.time}`)
  parts.push(`开盘 ${v.stats.open}`)
  parts.push(`最高 ${v.stats.high}`)
  parts.push(`最低 ${v.stats.low}`)
  parts.push(`现价 ${v.stats.last}`)
  if (v.pct != null) parts.push(fmtPct(v.pct))
  if (props.showAvg) parts.push(`均价 ${v.stats.avg}`)
  parts.push(`昨收 ${v.stats.pre}`)
  return parts.join(' · ')
})
</script>

<template>
  <div
    class="mini-trend"
    :class="[`mt--${tone}`, { 'is-loading': view.loading, 'is-empty': !view.loading && !view.geo }]"
    :style="toneStyle"
    :title="titleText"
    :aria-label="titleText"
    role="img"
  >
    <div class="mt-head">
      <div class="mt-head-l">
        <span v-if="tag" class="mt-tag" :class="{ 'mt-tag--old': isOld }">{{ tagText }}</span>
        <span class="mt-clock mono">{{ clockText }}</span>
      </div>
      <div class="mt-head-r">
        <span class="mt-last mono">{{ view.stats ? view.stats.last : '--' }}</span>
        <span class="mt-pct mono">{{ view.stats ? view.stats.pctText : '--' }}</span>
      </div>
    </div>

    <div ref="boxRef" class="mt-chart" :style="{ height: height + 'px' }">
      <svg
        v-if="view.geo"
        :viewBox="`0 0 ${view.geo.w} ${view.geo.h}`"
        :width="view.geo.w"
        :height="view.geo.h"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <defs>
          <linearGradient :id="gradId" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" :stop-color="color" stop-opacity="0.38" />
            <stop offset="100%" :stop-color="color" stop-opacity="0.02" />
          </linearGradient>
        </defs>
        <line
          v-for="(gy, i) in view.geo.gridYs"
          :key="`g${i}`"
          :x1="padX"
          :y1="gy"
          :x2="view.geo.w - padX"
          :y2="gy"
          stroke="rgba(255,255,255,.055)"
          stroke-width="1"
        />
        <line
          :x1="view.geo.midX"
          :y1="padY"
          :x2="view.geo.midX"
          :y2="view.geo.h - padY"
          stroke="rgba(255,255,255,.075)"
          stroke-width="1"
          stroke-dasharray="2 3"
        />
        <line
          v-if="view.geo.baseY != null"
          x1="0"
          :y1="view.geo.baseY.toFixed(2)"
          :x2="view.geo.w"
          :y2="view.geo.baseY.toFixed(2)"
          stroke="rgba(255,255,255,.34)"
          stroke-width="1"
          stroke-dasharray="3 3"
        />
        <path :d="view.geo.area" :fill="`url(#${gradId})`" />
        <line
          :x1="view.geo.lastPt[0].toFixed(2)"
          :y1="view.geo.lastPt[1].toFixed(2)"
          :x2="view.geo.w - padX"
          :y2="view.geo.lastPt[1].toFixed(2)"
          :stroke="color"
          stroke-opacity="0.45"
          stroke-width="1"
          stroke-dasharray="2.5 3"
        />
        <path
          v-if="view.geo.avgLine"
          :d="view.geo.avgLine"
          fill="none"
          stroke="#f3c777"
          stroke-opacity="0.9"
          stroke-width="1.3"
          stroke-linejoin="round"
          stroke-linecap="round"
          vector-effect="non-scaling-stroke"
        />
        <path
          :d="view.geo.line"
          fill="none"
          :stroke="color"
          stroke-width="2"
          stroke-linejoin="round"
          stroke-linecap="round"
          vector-effect="non-scaling-stroke"
        />
        <circle
          :cx="view.geo.lastPt[0].toFixed(2)"
          :cy="view.geo.lastPt[1].toFixed(2)"
          r="6"
          :fill="color"
          fill-opacity="0.2"
        />
        <circle
          :cx="view.geo.lastPt[0].toFixed(2)"
          :cy="view.geo.lastPt[1].toFixed(2)"
          r="2.6"
          :fill="color"
          stroke="#0b1018"
          stroke-width="1"
        />
      </svg>
      <div v-else class="mt-empty" :class="{ 'is-loading': view.loading }">
        <span v-if="view.loading" class="mt-skel"></span>
        <em v-else>无分时</em>
      </div>
    </div>

    <div class="mt-stats">
      <div class="mt-stat">
        <small>开盘</small>
        <b class="mono">{{ view.stats ? view.stats.open : '--' }}</b>
      </div>
      <div class="mt-stat">
        <small>最高</small>
        <b class="mono">{{ view.stats ? view.stats.high : '--' }}</b>
      </div>
      <div class="mt-stat">
        <small>最低</small>
        <b class="mono">{{ view.stats ? view.stats.low : '--' }}</b>
      </div>
      <div class="mt-stat">
        <small><i class="mt-key mt-key--avg"></i>均价</small>
        <b class="mono">{{ view.stats ? view.stats.avg : '--' }}</b>
      </div>
      <div class="mt-stat">
        <small><i class="mt-key mt-key--base"></i>昨收</small>
        <b class="mono">{{ view.stats ? view.stats.pre : '--' }}</b>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mini-trend {
  --mt-tone: #8b96a9;
  --mt-soft: rgba(139, 150, 169, 0.14);
  --mt-strong: #aab4c6;
  position: relative;
  width: 100%;
  min-width: 0;
  padding: 7px 9px 8px;
  border-radius: 10px;
  border: 1px solid var(--line-strong);
  background:
    radial-gradient(120% 140% at 100% 0%, rgba(255, 255, 255, 0.055), transparent 62%),
    linear-gradient(180deg, rgba(255, 255, 255, 0.052), rgba(255, 255, 255, 0.016));
  overflow: hidden;
}

.mt--up {
  border-color: rgba(255, 84, 96, 0.26);
}

.mt--down {
  border-color: rgba(43, 211, 154, 0.24);
}

.mt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 18px;
}

.mt-head-l {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.mt-head-r {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 0 0 auto;
}

.mt-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: rgba(255, 255, 255, 0.09);
  font-size: 10px;
  line-height: 15px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--text-soft);
}

.mt-tag--old {
  background: rgba(255, 180, 94, 0.15);
  color: #ffb45e;
}

.mt-clock {
  font-size: 10px;
  line-height: 14px;
  letter-spacing: 0.02em;
  color: var(--dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mt-last {
  font-size: 15px;
  line-height: 18px;
  font-weight: 700;
  color: var(--mt-strong);
  font-variant-numeric: tabular-nums;
}

.mt-pct {
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--mt-soft);
  font-size: 12px;
  line-height: 17px;
  font-weight: 700;
  color: var(--mt-strong);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.mt-chart {
  position: relative;
  width: 100%;
  margin-top: 5px;
  border-radius: 6px;
  background: rgba(4, 7, 12, 0.42);
  overflow: hidden;
}

.mt-chart svg {
  display: block;
  width: 100%;
  height: 100%;
}

.mt-empty {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
}

.mt-empty em {
  font-style: normal;
  font-size: 10px;
  line-height: 1;
  letter-spacing: 0.06em;
  color: var(--dim);
}

.mt-skel {
  display: block;
  width: 46%;
  height: 2px;
  border-radius: 2px;
  background: linear-gradient(
    90deg,
    rgba(255, 255, 255, 0.06),
    rgba(255, 255, 255, 0.3),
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

.mt-stats {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  margin-top: 7px;
}

.mt-stat {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 0 2px 0 6px;
  border-left: 1px solid rgba(255, 255, 255, 0.07);
}

.mt-stat:first-child {
  padding-left: 1px;
  border-left: 0;
}

.mt-stat small {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  line-height: 12px;
  letter-spacing: 0.03em;
  color: var(--dim);
  white-space: nowrap;
}

.mt-stat b {
  font-size: 12.5px;
  line-height: 17px;
  font-weight: 600;
  color: var(--text);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.mt-key {
  display: inline-block;
  flex: 0 0 auto;
  width: 8px;
  height: 0;
}

.mt-key--avg {
  border-top: 2px solid #f3c777;
}

.mt-key--base {
  border-top: 2px dashed rgba(255, 255, 255, 0.5);
}

@media (prefers-reduced-motion: reduce) {
  .mt-skel {
    animation: none;
  }
}
</style>
