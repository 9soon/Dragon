<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { getSectorRadar } from '../lib/api'
import { fmtMoney, fmtPct, fmtPrice, pctTone } from '../lib/format'
import StockTags from './StockTags.vue'

const props = defineProps({
  dashboard: { type: Object, required: true }
})

const ROW_CAP = 10
const THEME_CAP = 5

const data = ref(null)
const error = ref('')
const loading = ref(false)
const tab = ref('theme')
const sortKey = ref('strength')
const expanded = ref(false)
const themeExpanded = ref(false)
const replayT = ref('')
const replayData = ref(null)
const replayError = ref('')
const replayBusy = ref(false)

let timer = null
let liveBusy = false
let destroyed = false

const marketKey = computed(
  () => (props.dashboard && props.dashboard.market && props.dashboard.market.key) || 'closed'
)

const isReplay = computed(() => !!replayT.value)
const replay = computed(() => (replayT.value && replayData.value ? replayData.value.replay : null))

/* 时间轴只认服务端已记录（或回放响应里带回）的采样点 */
const timeline = computed(() => {
  const src = (replayData.value && replayData.value.timeline) || (data.value && data.value.timeline) || null
  return src || { stamps: [], count: 0, baseline: null, recording: false }
})
const stamps = computed(() => timeline.value.stamps || [])
const canScrub = computed(() => stamps.value.length >= 2)
const sliderIdx = computed(() => {
  const arr = stamps.value
  if (!arr.length) return 0
  const idx = replayT.value ? arr.indexOf(replayT.value) : -1
  return idx >= 0 ? idx : arr.length - 1
})

const activeTabs = computed(() => {
  if (replayT.value) return replayData.value ? replayData.value.tabs : null
  return data.value ? data.value.tabs : null
})
const activeTab = computed(() => (activeTabs.value && activeTabs.value[tab.value]) || { count: 0, rows: [] })
const rows = computed(() => activeTab.value.rows || [])

/* 表头时间：实时=抓取时刻（午间 / 盘前 / 收盘用文字），回放=所选采样时刻 */
const stamp = computed(() => {
  if (replayT.value) return replayT.value
  return (data.value && data.value.dataTime) || '--'
})

/* 表头 ▼ 即排序：三个数值列都按从强到弱排序，名次 = 排序后的位置 */
const sortedRows = computed(() => {
  const list = rows.value.slice()
  const key = sortKey.value
  list.sort((a, b) => {
    if (key === 'flow' || key === 'amount') {
      const av = a[key] == null ? -Infinity : Number(a[key])
      const bv = b[key] == null ? -Infinity : Number(b[key])
      if (bv !== av) return bv - av
    }
    if (b.strength !== a.strength) return b.strength - a.strength
    const bp = b.pct == null ? -999 : Number(b.pct)
    const ap = a.pct == null ? -999 : Number(a.pct)
    if (bp !== ap) return bp - ap
    const bf = b.flow == null ? -1e18 : Number(b.flow)
    const af = a.flow == null ? -1e18 : Number(a.flow)
    if (bf !== af) return bf - af
    return String(a.name).localeCompare(String(b.name), 'zh')
  })
  return list
})
const visibleRows = computed(() =>
  expanded.value ? sortedRows.value : sortedRows.value.slice(0, ROW_CAP)
)
const countText = computed(() => {
  const t = activeTab.value
  if (!t || !t.count) return ''
  return `${t.count} 个${tab.value === 'theme' ? '题材' : '行业'}`
})

const summary = computed(() => (data.value && data.value.summary) || {})
const liveChip = computed(() => {
  const d = data.value
  if (!d) return { text: '', cls: 'chip--dim', dot: '' }
  if (['auction', 'waiting', 'morning', 'afternoon'].includes(d.marketKey)) {
    return { text: `实时 · ${d.marketLabel}`, cls: 'chip--red', dot: 'dot--live' }
  }
  if (d.marketKey === 'preopen') return { text: '盘前 · 预览', cls: 'chip--dim', dot: '' }
  if (d.marketKey === 'lunch') return { text: '午间休市 · 最新', cls: 'chip--dim', dot: 'dot--gold' }
  return { text: '收盘数据', cls: 'chip--dim', dot: '' }
})

const themes = computed(() => (data.value && data.value.themes) || null)
const visibleThemes = computed(() => {
  const list = (themes.value && themes.value.rows) || []
  return themeExpanded.value ? list : list.slice(0, THEME_CAP)
})
const themesSub = computed(() => {
  const t = themes.value
  if (!t) return ''
  return `${t.isToday ? '今日' : '最近交易日'}涨停数 = 题材成分股 ∩ 涨停池 · 「较昨」对比 ${
    t.prevDateLabel || '上一交易日'
  } 涨停池`
})

const axisText = computed(() => {
  if (replayT.value) {
    if (!replayData.value) return `回放 ${replayT.value} 读取中…`
    const r = replayData.value.replay
    return `回放 ${r.t} · 区间 ${r.intervalLabel}`
  }
  if (!canScrub.value) return '暂无回放采样'
  return `实时 · 已记录 ${stamps.value.length} 个时间点${timeline.value.recording ? ' · 记录中' : ''}`
})
const axisIdleNote = computed(() => {
  const t = timeline.value
  if (t.count === 1) {
    return `今日只记录到 ${t.stamps[0]} 1 个时间点（09:30–15:05 在线时每分钟自动记录 1 条），不足 2 个点暂不能回放；不事后补算。`
  }
  if (t.count === 0) {
    if (t.recording) {
      return '09:30–15:05 每分钟自动记录 1 条采样，满 2 个点后即可拖动时间轴回放。'
    }
    return '今日还没有分时采样：09:30–15:05 服务器在线时每分钟自动记录 1 条，缺失不事后补算；下一个交易日开盘后可用。'
  }
  return ''
})
const formulaText = computed(() => (data.value && data.value.formula) || '')
const viewNote = computed(() => {
  if (replayT.value && replayData.value) return replayData.value.note
  return (data.value && data.value.note) || ''
})
const tableEmptyText = computed(() => {
  if (replayT.value && !replayData.value) {
    return replayError.value ? `回放失败：${replayError.value}` : `正在读取 ${replayT.value} 的采样记录…`
  }
  return tab.value === 'theme' ? '暂无题材板块数据' : '暂无行业板块数据'
})

/* ---------------- data ---------------- */

async function loadLive({ silent = false } = {}) {
  if (liveBusy) return
  liveBusy = true
  if (!silent && !data.value) loading.value = true
  try {
    const res = await getSectorRadar()
    if (destroyed) return
    data.value = res
    error.value = ''
    if (replayT.value && res.timeline && !res.timeline.stamps.includes(replayT.value)) {
      replayT.value = ''
      replayData.value = null
      replayError.value = ''
    }
  } catch (err) {
    if (destroyed) return
    if (!data.value) error.value = (err && err.message) || '板块雷达读取失败'
    /* 静默刷新失败保留上一份数据，不清空表格 */
  } finally {
    loading.value = false
    liveBusy = false
  }
}

async function loadReplay(t) {
  if (!t) return
  replayBusy.value = true
  try {
    const res = await getSectorRadar({ t })
    if (destroyed || replayT.value !== t) return
    replayData.value = res
    replayError.value = ''
  } catch (err) {
    if (destroyed || replayT.value !== t) return
    replayData.value = null
    replayError.value = (err && err.message) || '回放读取失败'
  } finally {
    if (replayT.value === t) replayBusy.value = false
  }
}

function pollDelay() {
  const key = marketKey.value
  if (key === 'auction' || key === 'waiting') return 1000
  if (key === 'morning' || key === 'afternoon') return 2000
  if (key === 'lunch') return 6000
  if (key === 'preopen') return 15000
  return 60000
}

function schedule() {
  clearTimeout(timer)
  if (destroyed || document.hidden || replayT.value) return
  timer = setTimeout(async () => {
    await loadLive({ silent: true })
    schedule()
  }, pollDelay())
}

function pickReplay(t) {
  if (!t || replayT.value === t) return
  replayT.value = t
  replayData.value = null
  replayError.value = ''
  replayBusy.value = false
  /* 回放期间暂停实时轮询，避免表格在回看时跳动 */
  clearTimeout(timer)
  loadReplay(t)
}

function restoreLive() {
  replayT.value = ''
  replayData.value = null
  replayError.value = ''
  replayBusy.value = false
  loadLive({ silent: true }).then(() => schedule())
}

function onSlide(e) {
  const arr = stamps.value
  if (arr.length < 2) return
  const idx = Number(e.target.value)
  if (!Number.isFinite(idx)) return
  if (idx >= arr.length - 1) restoreLive()
  else pickReplay(arr[idx])
}

function setSort(key) {
  sortKey.value = key
  expanded.value = false
}

function switchTab(key) {
  tab.value = key
  expanded.value = false
}

function sortMark(key) {
  return sortKey.value === key ? '▼' : ''
}

function flowTone(v) {
  if (v == null) return ''
  return v > 0 ? 'is-up' : v < 0 ? 'is-down' : ''
}

function heatLabel(t) {
  return t.heat === 'hot' ? '热' : '温'
}

function membersRest(t) {
  const listed = (t.members && t.members.length) || 0
  return t.count > listed ? `等 ${t.count} 只` : ''
}

function handleVisibility() {
  if (document.hidden) {
    clearTimeout(timer)
    return
  }
  if (!replayT.value) {
    loadLive({ silent: true }).then(() => schedule())
  }
}

watch(marketKey, () => {
  if (destroyed) return
  loadLive({ silent: true }).then(() => schedule())
})

onMounted(() => {
  document.addEventListener('visibilitychange', handleVisibility)
  loadLive().then(() => schedule())
})

onBeforeUnmount(() => {
  destroyed = true
  clearTimeout(timer)
  document.removeEventListener('visibilitychange', handleVisibility)
})
</script>

<template>
  <div class="section sr-root">
    <!-- ============ 板块抢筹榜 ============ -->
    <section class="sr-board">
      <header class="section-head sr-head">
        <span class="section-title">板块抢筹榜</span>
        <span class="chip chip--blue">观察层</span>
        <span v-if="isReplay" class="chip chip--gold sr-state">
          <i class="dot dot--gold"></i>回放 {{ replayT }}
        </span>
        <span v-else-if="data" class="chip sr-state" :class="liveChip.cls">
          <i v-if="liveChip.dot" class="dot" :class="liveChip.dot"></i>{{ liveChip.text }}
        </span>
        <span class="section-count sr-count">{{ countText }}</span>
      </header>
      <p class="section-note">
        自算「强度」0–100（涨幅 45% + 主力净占比 30% + 上涨家数占比 25%），只看板块强弱与资金去向，不是买点，不改变严格三关与空仓结论；与开盘啦「当前强度 / 累计挂单抢筹」口径不同。
      </p>

      <div v-if="error && !data" class="panel panel-pad sr-msg">
        <b>板块抢筹榜读取失败</b>
        <p>{{ error }}</p>
        <button class="sr-btn" @click="loadLive()">重试</button>
      </div>
      <div v-else-if="!data && loading" class="panel panel-pad sr-msg">
        <span class="sr-spin"></span>
        <p>正在汇总 128 个二级行业与题材板块…</p>
      </div>

      <template v-if="data">
        <div class="sr-stats">
          <div class="sr-stat">
            <div class="sr-stat-v mono">
              <span>{{ summary.index ? fmtPrice(summary.index.price) : '--' }}</span>
              <em class="sr-stat-pct" :class="pctTone(summary.index && summary.index.pct)">
                {{ fmtPct(summary.index && summary.index.pct) }}
              </em>
            </div>
            <small>上证指数{{ summary.index && summary.index.change != null ? ` · ${summary.index.change > 0 ? '+' : ''}${fmtPrice(summary.index.change)}` : '' }}</small>
          </div>
          <div class="sr-stat">
            <div class="sr-stat-v mono">{{ fmtMoney(summary.industryAmount, { sign: false }) }}</div>
            <small>
              行业成交 · 净额
              <em class="mono" :class="pctTone(summary.industryFlow)">{{ fmtMoney(summary.industryFlow, { digits: 1 }) }}</em>
            </small>
          </div>
          <div class="sr-stat">
            <div class="sr-stat-v mono">
              <span class="is-up">{{ summary.breadth ? summary.breadth.up : '--' }}</span>
              <i class="sr-sep">/</i>
              <span class="is-down">{{ summary.breadth ? summary.breadth.down : '--' }}</span>
            </div>
            <small>涨跌家数 · 沪深两市</small>
          </div>
          <div class="sr-stat">
            <div class="sr-stat-v mono">
              <span class="is-up">{{ summary.limitUp == null ? '--' : summary.limitUp }}</span>
              <i class="sr-sep">:</i>
              <span class="is-down">{{ summary.limitDown == null ? '--' : summary.limitDown }}</span>
            </div>
            <small>涨停 : 跌停</small>
          </div>
        </div>

        <div v-if="isReplay" class="sr-banner">
          <span class="chip chip--gold">回放 {{ replayT }}</span>
          <p v-if="replay">
            榜单为 {{ replay.t }} 当时的记录值，区间 {{ replay.intervalLabel }}；上方四宫格摘要与下方题材库仍是实时最新。
          </p>
          <p v-else>正在读取 {{ replayT }} 的采样记录…</p>
        </div>

        <div class="sr-toolbar">
          <div class="sr-tabs">
            <button
              class="sr-tab"
              :class="{ 'is-active': tab === 'theme' }"
              @click="switchTab('theme')"
            >
              题材
            </button>
            <button
              class="sr-tab"
              :class="{ 'is-active': tab === 'industry' }"
              @click="switchTab('industry')"
            >
              行业
            </button>
          </div>
          <span class="sr-hint">点表头排序 · ▼ 即当前排序</span>
        </div>

        <div class="panel sr-table">
          <div class="sr-thead sr-grid">
            <span class="sr-th-name">板块</span>
            <button
              class="sr-th-num sr-col-strength"
              :class="{ 'is-active': sortKey === 'strength' }"
              @click="setSort('strength')"
            >
              <span>强度 {{ sortMark('strength') }}</span>
              <small class="mono">{{ stamp }}</small>
            </button>
            <button
              class="sr-th-num"
              :class="{ 'is-active': sortKey === 'flow' }"
              @click="setSort('flow')"
            >
              区间净额 {{ sortMark('flow') }}
            </button>
            <button
              class="sr-th-num"
              :class="{ 'is-active': sortKey === 'amount' }"
              @click="setSort('amount')"
            >
              区间成交 {{ sortMark('amount') }}
            </button>
          </div>

          <div v-if="!visibleRows.length" class="sr-empty">
            <b>{{ tableEmptyText }}</b>
          </div>

          <div
            v-for="(r, i) in visibleRows"
            :key="r.code"
            class="sr-row"
            :class="{ 'is-lead': i === 0 }"
          >
            <div class="sr-grid">
              <div class="sr-name">
                <span class="sr-rank mono">{{ i + 1 }}</span>
                <div class="sr-name-text">
                  <b>{{ r.name }}</b>
                  <small class="mono">{{ r.code }}</small>
                </div>
              </div>
              <div class="sr-cell sr-cell-strength">
                <b class="mono">{{ r.strength }}</b>
                <small class="mono" :class="pctTone(r.pct)">{{ fmtPct(r.pct) }}</small>
              </div>
              <div class="sr-cell">
                <b class="mono" :class="flowTone(r.flow)">{{ fmtMoney(r.flow) }}</b>
              </div>
              <div class="sr-cell">
                <b class="mono">{{ fmtMoney(r.amount, { sign: false }) }}</b>
              </div>
            </div>
          </div>

          <button v-if="sortedRows.length > ROW_CAP" class="sr-more" @click="expanded = !expanded">
            {{ expanded ? '收起' : `展开全部 ${sortedRows.length} 个${tab === 'theme' ? '题材' : '行业'}` }}
          </button>
        </div>

        <!-- 时间轴回放 -->
        <div class="sr-axis" :class="{ 'is-replay': isReplay, 'is-scrub': canScrub }">
          <div class="sr-axis-top">
            <span class="sr-axis-label">时间轴回放</span>
            <span class="sr-axis-text mono">{{ axisText }}</span>
            <button v-if="isReplay" class="sr-reset" @click="restoreLive">
              <i class="dot dot--live"></i>恢复实时
            </button>
          </div>
          <template v-if="canScrub">
            <input
              class="sr-slider"
              type="range"
              min="0"
              :max="stamps.length - 1"
              step="1"
              :value="sliderIdx"
              aria-label="选择回放时间点"
              @input="onSlide"
            />
            <div class="sr-axis-ticks mono">
              <span>{{ stamps[0] }}</span>
              <span class="sr-axis-mid">{{ replayT || stamps[stamps.length - 1] }}</span>
              <span>{{ stamps[stamps.length - 1] }}</span>
            </div>
            <p v-if="replay && replay.partialBaseline" class="sr-axis-warn">
              当日首个记录点是 {{ replay.baseline }}（此前服务器未在线），区间从 {{ replay.baseline }} 起算，更早时段不事后补算。
            </p>
          </template>
          <p v-else class="sr-axis-note">{{ axisIdleNote }}</p>
          <p v-if="replayError && isReplay" class="sr-axis-err">{{ replayError }}</p>
        </div>

        <p class="sr-foot">{{ formulaText }}。{{ viewNote }}</p>
      </template>
    </section>

    <!-- ============ 题材库 ============ -->
    <section v-if="themes" class="panel sr-lib">
      <header class="sr-lib-head">
        <span class="sr-lib-title">题材库</span>
        <span class="chip chip--red">涨停题材</span>
        <span v-if="themes.dateLabel" class="sr-lib-date mono">
          {{ themes.dateLabel }} 涨停池 {{ themes.poolCount }} 家
        </span>
        <button
          v-if="themes.rows.length > THEME_CAP"
          class="sr-lib-more"
          @click="themeExpanded = !themeExpanded"
        >
          {{ themeExpanded ? '收起' : `更多 ${themes.rows.length} ›` }}
        </button>
      </header>
      <p class="sr-lib-sub">{{ themesSub }}</p>

      <div v-if="!themes.rows.length" class="sr-lib-empty">
        <b>暂无 ≥2 家涨停的题材</b>
        <p>{{ themes.note }}</p>
      </div>
      <div v-else class="sr-lib-list">
        <div
          v-for="t in visibleThemes"
          :key="t.code"
          class="sr-lib-row"
          :class="{ 'is-hot': t.heat === 'hot' }"
        >
          <div class="sr-lib-top">
            <span class="sr-heat" :class="t.heat === 'hot' ? 'sr-heat--hot' : 'sr-heat--warm'">
              {{ heatLabel(t) }}
            </span>
            <b class="sr-lib-name">{{ t.name }}</b>
            <span class="sr-lib-pill mono">{{ t.count }}个涨停</span>
            <span class="sr-lib-flex"></span>
            <span v-if="t.tag" class="sr-lib-tag" :class="`sr-lib-tag--${t.tag.kind}`">
              {{ t.tag.text }}
            </span>
          </div>
          <div class="sr-lib-members">
            <span v-for="m in t.members" :key="m.code" class="sr-lib-mem">
              <span class="sr-lib-mem-top">
                <b>{{ m.name }}</b>
                <em class="mono">{{ m.lbc }}板</em>
              </span>
              <StockTags :code="m.code" compact :limit="2" />
            </span>
            <span v-if="membersRest(t)" class="sr-lib-rest">{{ membersRest(t) }}</span>
          </div>
        </div>
      </div>
      <p class="sr-foot">{{ themes.note }}</p>
    </section>
  </div>
</template>

<style scoped>
.sr-root {
  gap: 12px;
}

.sr-head {
  flex-wrap: wrap;
  row-gap: 4px;
}

.sr-state {
  gap: 5px;
}

.sr-count {
  margin-left: auto;
}

/* ---------- summary tiles ---------- */

.sr-stats {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px;
}

.sr-stat {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 9px 10px 8px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: linear-gradient(160deg, rgba(21, 28, 42, 0.86), rgba(10, 14, 22, 0.92));
  min-width: 0;
}

.sr-stat-v {
  display: flex;
  align-items: baseline;
  gap: 5px;
  font-size: 18px;
  font-weight: 650;
  line-height: 1.15;
  color: var(--text);
  white-space: nowrap;
}

.sr-stat-v i {
  font-style: normal;
}

.sr-stat-pct {
  font-style: normal;
  font-size: 12.5px;
  font-weight: 600;
}

.sr-sep {
  color: var(--dim);
  font-weight: 400;
}

.sr-stat small {
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--muted);
  letter-spacing: 0.02em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sr-stat small em {
  font-style: normal;
  font-size: 10.5px;
}

/* ---------- replay banner ---------- */

.sr-banner {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 8px 10px;
  border-radius: 12px;
  border: 1px solid var(--gold-line);
  background: rgba(243, 199, 119, 0.07);
}

.sr-banner p {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.55;
  color: #e2c184;
}

/* ---------- tabs ---------- */

.sr-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 1px;
}

.sr-tabs {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border-radius: 11px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.028);
}

.sr-tab {
  min-width: 62px;
  height: 30px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--muted);
  transition: 0.18s ease;
}

.sr-tab.is-active {
  color: #ffe1e4;
  background: linear-gradient(180deg, rgba(255, 84, 96, 0.34), rgba(255, 84, 96, 0.16));
  box-shadow: inset 0 0 0 1px rgba(255, 84, 96, 0.42), 0 4px 14px rgba(255, 84, 96, 0.16);
}

.sr-hint {
  margin-left: auto;
  font-size: 10.5px;
  color: var(--dim);
  letter-spacing: 0.02em;
  white-space: nowrap;
}

/* ---------- ranking table ---------- */

.sr-table {
  border-radius: 14px;
}

.sr-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 66px 76px 68px;
  column-gap: 4px;
  align-items: center;
  padding: 0 8px;
}

.sr-thead {
  padding-top: 7px;
  padding-bottom: 6px;
  background: rgba(255, 255, 255, 0.032);
  border-bottom: 1px solid var(--line);
  font-size: 11px;
  letter-spacing: 0.02em;
  color: var(--dim);
}

.sr-th-name {
  padding-left: 18px;
}

.sr-th-num {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  justify-content: flex-end;
  gap: 1px;
  min-width: 0;
  font-size: 11px;
  line-height: 1.3;
  color: var(--dim);
  white-space: nowrap;
  text-align: right;
}

.sr-th-num small {
  font-size: 9.5px;
  line-height: 1.2;
  color: var(--dim);
  opacity: 0.9;
}

.sr-th-num.is-active {
  color: var(--blue);
  font-weight: 600;
}

.sr-th-num.is-active small {
  color: #9cc4ff;
}

.sr-th-num.sr-col-strength {
  padding: 4px 2px 3px;
  border-radius: 7px;
}

.sr-th-num.sr-col-strength.is-active {
  background: rgba(102, 169, 255, 0.1);
}

.sr-row {
  border-bottom: 1px dashed rgba(255, 255, 255, 0.055);
}

.sr-row:last-of-type {
  border-bottom: 0;
}

.sr-row.is-lead {
  background: linear-gradient(90deg, rgba(255, 84, 96, 0.09), rgba(255, 84, 96, 0.015) 62%, transparent);
  box-shadow: inset 2.5px 0 0 rgba(255, 84, 96, 0.6);
}

.sr-row .sr-grid {
  padding-top: 7px;
  padding-bottom: 7px;
}

.sr-name {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.sr-rank {
  flex: 0 0 auto;
  width: 14px;
  font-size: 10px;
  color: var(--dim);
  text-align: center;
}

.sr-row.is-lead .sr-rank {
  color: #ff9aa2;
  font-weight: 600;
}

.sr-name-text {
  min-width: 0;
  display: flex;
  flex-direction: column;
  line-height: 1.25;
}

.sr-name-text b {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text);
  letter-spacing: 0.01em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sr-name-text small {
  margin-top: 1px;
  font-size: 9.5px;
  color: var(--dim);
  letter-spacing: 0.02em;
}

.sr-cell {
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  text-align: right;
  line-height: 1.2;
}

.sr-cell b {
  font-size: 13.5px;
  font-weight: 650;
  white-space: nowrap;
  color: var(--text-soft);
}

.sr-cell small {
  margin-top: 1px;
  font-size: 10px;
  white-space: nowrap;
}

.sr-row.is-lead .sr-cell > b:first-child {
  color: var(--text);
}

.sr-cell-strength {
  padding: 3px 2px;
  border-radius: 6px;
}

.sr-cell-strength b {
  font-size: 15px;
  color: #bcd6ff;
}

.sr-more {
  display: block;
  width: 100%;
  padding: 9px 0 10px;
  border-top: 1px solid var(--line);
  font-size: 12px;
  letter-spacing: 0.04em;
  color: var(--muted);
  text-align: center;
}

.sr-more:hover {
  color: var(--gold);
}

.sr-empty {
  padding: 18px 12px;
  text-align: center;
}

.sr-empty b {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--muted);
  line-height: 1.6;
}

/* ---------- time axis ---------- */

.sr-axis {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 9px 11px 10px;
  border-radius: 13px;
  border: 1px solid var(--line);
  background: linear-gradient(180deg, rgba(10, 13, 20, 0.96), rgba(6, 8, 13, 0.98));
}

.sr-axis.is-replay {
  border-color: var(--gold-line);
}

.sr-axis-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 8px;
}

.sr-axis-label {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.05em;
  color: var(--text-soft);
}

.sr-axis-text {
  font-size: 11px;
  color: var(--muted);
}

.sr-axis.is-replay .sr-axis-text {
  color: var(--gold);
}

.sr-reset {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: 99px;
  border: 1px solid rgba(255, 84, 96, 0.36);
  background: linear-gradient(180deg, rgba(255, 84, 96, 0.26), rgba(255, 84, 96, 0.12));
  color: #ffc3c8;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  white-space: nowrap;
}

.sr-slider {
  -webkit-appearance: none;
  appearance: none;
  width: 100%;
  height: 22px;
  margin: 0;
  background: transparent;
  cursor: pointer;
  touch-action: pan-y;
}

.sr-slider::-webkit-slider-runnable-track {
  height: 5px;
  border-radius: 99px;
  background: linear-gradient(90deg, rgba(255, 84, 96, 0.6), rgba(243, 199, 119, 0.42) 55%, rgba(255, 255, 255, 0.16));
}

.sr-slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 20px;
  height: 20px;
  margin-top: -7.5px;
  border-radius: 50%;
  background: radial-gradient(circle at 38% 32%, #fff3e2, #ffb199 48%, #ff5460);
  border: 2px solid rgba(10, 13, 20, 0.9);
  box-shadow: 0 0 0 2px rgba(255, 84, 96, 0.45), 0 4px 12px rgba(0, 0, 0, 0.5);
}

.sr-slider::-moz-range-track {
  height: 5px;
  border-radius: 99px;
  background: rgba(255, 255, 255, 0.16);
}

.sr-slider::-moz-range-thumb {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: #ff8c7c;
  border: 2px solid rgba(10, 13, 20, 0.9);
}

.sr-axis-ticks {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10.5px;
  color: var(--dim);
}

.sr-axis-mid {
  color: var(--gold);
  font-weight: 600;
}

.sr-axis-note {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--muted);
}

.sr-axis-warn {
  margin: 0;
  font-size: 11px;
  line-height: 1.55;
  color: var(--warn);
}

.sr-axis-err {
  margin: 0;
  font-size: 11px;
  line-height: 1.55;
  color: #ff9aa2;
}

.sr-foot {
  margin: 0 2px;
  font-size: 11px;
  line-height: 1.65;
  color: var(--dim);
}

.sr-msg {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  text-align: center;
}

.sr-msg b {
  font-size: 13.5px;
  color: var(--text-soft);
}

.sr-msg p {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--muted);
}

.sr-spin {
  width: 15px;
  height: 15px;
  border-radius: 50%;
  border: 2px solid rgba(243, 199, 119, 0.2);
  border-top-color: var(--gold);
  animation: srSpin 0.8s linear infinite;
}

@keyframes srSpin {
  to {
    transform: rotate(360deg);
  }
}

.sr-btn {
  height: 28px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid var(--gold-line);
  background: var(--gold-soft);
  color: var(--gold);
  font-size: 12.5px;
}

/* ---------- 题材库 ---------- */

.sr-lib {
  padding: 12px 13px 11px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.sr-lib-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 7px;
}

.sr-lib-title {
  font-size: 16px;
  font-weight: 650;
  letter-spacing: 0.04em;
  color: var(--text);
  line-height: 1.3;
}

.sr-lib-title::before {
  content: "";
  display: inline-block;
  width: 3px;
  height: 12px;
  margin-right: 7px;
  border-radius: 2px;
  background: linear-gradient(180deg, var(--gold), rgba(243, 199, 119, 0.15));
  vertical-align: -1px;
  box-shadow: 0 0 10px rgba(243, 199, 119, 0.35);
}

.sr-lib-date {
  font-size: 10.5px;
  color: var(--dim);
  margin-left: auto;
}

.sr-lib-more {
  font-size: 12px;
  color: var(--muted);
  padding: 2px 2px 2px 6px;
  white-space: nowrap;
}

.sr-lib-more:hover {
  color: var(--gold);
}

.sr-lib-sub {
  margin: -2px 0 0;
  font-size: 11px;
  line-height: 1.55;
  color: var(--dim);
}

.sr-lib-list {
  display: flex;
  flex-direction: column;
}

.sr-lib-row {
  padding: 9px 0 8px;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.06);
}

.sr-lib-row:last-child {
  border-bottom: 0;
  padding-bottom: 2px;
}

.sr-lib-top {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.sr-heat {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 21px;
  height: 21px;
  border-radius: 6px;
  font-size: 11.5px;
  font-weight: 700;
  line-height: 1;
}

.sr-heat--hot {
  color: #2a0d06;
  background: linear-gradient(160deg, #ffb45e, #ff6b4a);
  box-shadow: 0 3px 10px rgba(255, 110, 74, 0.28);
}

.sr-heat--warm {
  color: var(--gold);
  border: 1px solid var(--gold-line);
  background: var(--gold-soft);
}

.sr-lib-name {
  min-width: 0;
  font-size: 14.5px;
  font-weight: 650;
  letter-spacing: 0.02em;
  color: var(--text);
  line-height: 1.3;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sr-lib-pill {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: 99px;
  border: 1px solid rgba(255, 84, 96, 0.45);
  background: rgba(255, 84, 96, 0.06);
  color: #ff8f98;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1;
  white-space: nowrap;
}

.sr-lib-flex {
  flex: 1 1 auto;
}

.sr-lib-tag {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  height: 21px;
  padding: 0 7px;
  border-radius: 6px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  line-height: 1;
  white-space: nowrap;
}

.sr-lib-tag--fire {
  color: #fff2ef;
  background: linear-gradient(160deg, #ff6a5c, #f03e4f);
  box-shadow: 0 3px 10px rgba(240, 62, 79, 0.3);
}

.sr-lib-tag--up {
  color: #ff9aa2;
  border: 1px solid rgba(255, 84, 96, 0.32);
  background: var(--up-soft);
}

.sr-lib-tag--down {
  color: var(--dim);
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.025);
}

.sr-lib-tag--board {
  color: #e2c184;
  border: 1px solid rgba(243, 199, 119, 0.26);
  background: rgba(243, 199, 119, 0.08);
}

.sr-lib-members {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 2px 9px;
  margin-top: 5px;
  padding-left: 27px;
  font-size: 11px;
  line-height: 1.55;
  color: var(--muted);
}

.sr-lib-mem {
  display: inline-flex;
  flex-direction: column;
  align-items: flex-start;
  min-width: 0;
  max-width: 100%;
}

.sr-lib-mem-top {
  display: inline-flex;
  align-items: baseline;
  gap: 2px;
  white-space: nowrap;
}

.sr-lib-mem :deep(.stag) {
  margin-top: 1px;
}

.sr-lib-mem b {
  font-weight: 500;
  color: var(--text-soft);
}

.sr-lib-mem em {
  font-style: normal;
  font-size: 10px;
  color: var(--gold);
}

.sr-lib-rest {
  font-size: 10.5px;
  color: var(--dim);
  white-space: nowrap;
}

.sr-lib-empty {
  padding: 8px 2px 4px;
}

.sr-lib-empty b {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-soft);
}

.sr-lib-empty p {
  margin: 5px 0 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--muted);
}

@media (max-width: 360px) {
  .sr-grid {
    grid-template-columns: minmax(0, 1fr) 58px 70px 62px;
    padding: 0 7px;
  }

  .sr-name-text b {
    font-size: 13px;
  }

  .sr-cell b {
    font-size: 13px;
  }

  .sr-cell-strength b {
    font-size: 14px;
  }

  .sr-stat-v {
    font-size: 16.5px;
  }

  .sr-hint {
    display: none;
  }
}
</style>
