<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { getDaban } from '../lib/api'
import { fmtMoney, fmtPct, pctTone } from '../lib/format'
import { msToNextPhaseBoundary } from '../lib/market-clock'
import StockTags from './StockTags.vue'

const props = defineProps({
  marketKey: { type: String, default: 'closed' }
})

const emit = defineEmits(['open-daban'])

const TAB_KEYS = ['auction', 'soon', 'vane', 'limitUp']
const TAB_FALLBACK = { auction: '竞价', soon: '即将涨停', vane: '风向标', limitUp: '涨停' }
const STATE_TEXT = { live: '实时', snapshot: '快照', result: '结果', idle: '未生成' }

const data = ref(null)
const loading = ref(false)
const error = ref('')

let timer = null
let seq = 0
let busy = false
let lastCost = 0

const d = computed(() => data.value || null)
const entry = computed(() => (d.value && d.value.entry) || null)
const entryKey = computed(() => (entry.value && entry.value.tabKey) || '')

function stateChip(state) {
  if (state === 'live') return 'chip--red'
  if (state === 'snapshot') return 'chip--blue'
  if (state === 'result') return 'chip--gold'
  return 'chip--dim'
}

/* 时段以接口回包为准（比 dashboard 的 10–60 秒刷新更快发现竞价开始），没回包时退回 props */
function currentKey() {
  const x = d.value
  return (x && x.market && x.market.key) || props.marketKey
}

/* 目标刷新间隔：竞价 / 9:25 定稿同步期约 1 秒一次（调度时扣掉上次请求耗时）；其余时段按原节奏 */
function delayMs() {
  const key = currentKey()
  if (key === 'auction' || key === 'waiting') return 1000
  if (key === 'morning' || key === 'afternoon') return 5000
  if (key === 'lunch') return 12000
  return 30000
}

const tiles = computed(() => {
  const x = d.value
  return TAB_KEYS.map((key) => {
    const label = (x && x.labels && x.labels[key]) || TAB_FALLBACK[key]
    const state = (x && x.states && x.states[key]) || ''
    const count = x && x.counts && x.counts[key] != null ? x.counts[key] : null
    return {
      key,
      label,
      state,
      active: key === entryKey.value,
      text: state === 'idle' || count == null ? '—' : String(count),
      sub: state === 'live' ? '实时' : state === 'result' ? '收盘' : state === 'snapshot' ? '快照' : '未记录'
    }
  })
})

/* 首页只预览当前默认栏的前 3 只，字段随栏目不同 */
const previewRows = computed(() => {
  const e = entry.value
  if (!e || !Array.isArray(e.rows)) return []
  const k = e.tabKey
  return e.rows.slice(0, 3).map((r, i) => {
    const row = {
      key: r.code || `p${i}`,
      code: r.code || '',
      rank: i + 1,
      name: r.name || '--',
      tag: '',
      tagCls: '',
      pctText: '--',
      pctCls: '',
      main: '--',
      tone: ''
    }
    if (k === 'auction') {
      row.tag = r.lbcLabel || ''
      row.pctText = fmtPct(r.pct)
      row.pctCls = pctTone(r.pct)
      row.main = fmtMoney(r.fund, { sign: false })
      row.tone = 'is-gold'
      return row
    }
    if (k === 'vane') {
      row.tag = r.lbcLabel || ''
      row.pctText = fmtPct(r.auctionPct)
      row.pctCls = pctTone(r.auctionPct)
      row.main = r.statusLabel || '--'
      row.tone =
        r.status === 'promoted' || r.status === 'auction-limit'
          ? 'is-up'
          : r.status === 'blown'
            ? 'is-warn'
            : r.status === 'broken'
              ? 'is-down'
              : 'is-soft'
      return row
    }
    if (k === 'soon') {
      row.pctText = fmtPct(r.pct)
      row.pctCls = pctTone(r.pct)
      if (r.gapPct != null) {
        row.tag = r.lbcLabel || ''
        row.main = `距涨停 ${Number(r.gapPct).toFixed(2)}%`
        row.tone = r.gapPct <= 0.5 ? 'is-up' : 'is-gold'
      } else {
        row.tag = `炸${r.blowCount || 0}`
        row.tagCls = 'de-tag--warn'
        row.main = `首封 ${r.firstSealLabel || '--:--'}`
        row.tone = 'is-gold'
      }
      return row
    }
    /* limitUp */
    row.tag = r.lbcLabel || (r.board ? r.board : '')
    row.tagCls = r.board && !r.lbcLabel ? 'de-tag--violet' : ''
    row.pctText = fmtPct(r.pct)
    row.pctCls = pctTone(r.pct)
    row.main = fmtMoney(r.sealFund, { sign: false })
    row.tone = 'is-gold'
    return row
  })
})

async function load(silent = false) {
  if (busy && silent) return
  const my = ++seq
  busy = true
  if (!silent) loading.value = true
  const t0 = Date.now()
  try {
    const res = await getDaban({ entry: true })
    if (my !== seq) return
    data.value = res
    error.value = ''
  } catch (err) {
    if (my !== seq) return
    error.value = (err && err.message) || '打板摘要读取失败'
  } finally {
    if (my === seq) {
      loading.value = false
      busy = false
      lastCost = Date.now() - t0
    }
  }
}

function stopTimer() {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
}

function schedule() {
  stopTimer()
  if (typeof document !== 'undefined' && document.hidden) return
  /* 扣掉上次请求耗时；盘前 / 午间慢节奏时把等待截到下一个时段边界（9:15 / 9:25 / 9:30…），
     9:15 一到就准点补一次并切到约 1 秒刷新，不靠 dashboard 的 60 秒刷新来发现竞价开始 */
  const target = Math.max(150, delayMs() - lastCost)
  const boundary = msToNextPhaseBoundary()
  const wait = Math.max(150, Math.min(target, boundary + 40))
  timer = setTimeout(async () => {
    await load(true)
    schedule()
  }, wait)
}

function onVisibility() {
  if (document.hidden) {
    stopTimer()
  } else {
    load(true).finally(schedule)
  }
}

watch(
  () => props.marketKey,
  () => {
    load(true).finally(schedule)
  }
)

onMounted(() => {
  load(false).finally(schedule)
  document.addEventListener('visibilitychange', onVisibility)
})

onBeforeUnmount(() => {
  stopTimer()
  document.removeEventListener('visibilitychange', onVisibility)
})
</script>

<template>
  <section class="section daban-entry">
    <header class="section-head">
      <span class="section-title">打板</span>
      <span v-if="entry" class="chip" :class="stateChip(entry.state)">
        <i v-if="entry.state === 'live'" class="dot dot--live"></i>
        {{ STATE_TEXT[entry.state] || '数据' }}
      </span>
      <span class="chip chip--gold">观察层</span>
      <button class="de-link" @click="emit('open-daban', '')">进入打板 ›</button>
    </header>
    <p class="section-note">
      参考开盘啦打板页的四栏盘口：竞价封单 · 即将涨停（收盘后改看炸板池）· 风向标 · 涨停池，点任一栏直接进入对应列表。
      我们的封单 = 涨停价 × 买一量（只认买一贴在涨停价），拿不到开盘啦「涨停委买额」里未成交的涨停价委托，不冒充那个数。
    </p>

    <div class="panel de-panel">
      <template v-if="entry">
        <div class="de-tiles">
          <button
            v-for="t in tiles"
            :key="t.key"
            class="de-tile"
            :class="{ 'is-active': t.active, 'is-idle': t.state === 'idle', 'is-live': t.state === 'live' }"
            @click="emit('open-daban', t.key)"
          >
            <b class="mono">{{ t.text }}</b>
            <span>{{ t.label }}</span>
            <small><i v-if="t.state === 'live'" class="de-live-dot"></i>{{ t.sub }}</small>
          </button>
        </div>

        <div class="de-preview">
          <div class="de-preview-head">
            <span class="chip" :class="stateChip(entry.state)">
              <i v-if="entry.state === 'live'" class="dot dot--live"></i>
              {{ STATE_TEXT[entry.state] || '数据' }}
            </span>
            <b>{{ entry.phaseLabel }}</b>
            <span class="de-time mono">
              {{ d.tradeDateLabel }}<template v-if="d.serverTime"> · {{ d.serverTime }}</template>
            </span>
          </div>

          <div v-if="previewRows.length" class="de-rows">
            <div v-for="r in previewRows" :key="r.key" class="de-row">
              <div class="de-line">
                <span class="de-rank mono">{{ r.rank }}</span>
                <b class="de-name">{{ r.name }}</b>
                <span v-if="r.tag" class="de-tag" :class="r.tagCls">{{ r.tag }}</span>
                <span class="de-pct mono" :class="r.pctCls">{{ r.pctText }}</span>
                <span class="de-main mono" :class="r.tone">{{ r.main }}</span>
              </div>
              <StockTags :code="r.code" compact :limit="2" />
            </div>
          </div>
          <p v-else class="de-empty">当前这一栏没有符合口径的个股，点进去看完整说明。</p>

          <button class="de-more" @click="emit('open-daban', entry.tabKey)">
            <span>查看全部 {{ entry.total }} 只</span>
            <em>进入「{{ entry.tabLabel }}」 ›</em>
          </button>
        </div>
      </template>

      <div v-else class="de-loading">
        <b>{{ error ? '打板摘要暂时取不到' : '正在读取打板摘要…' }}</b>
        <p v-if="error">{{ error }}</p>
        <button
          v-if="error"
          class="btn btn--sm btn--gold"
          :disabled="loading"
          @click="load(false)"
        >
          {{ loading ? '读取中…' : '重新读取' }}
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.de-link {
  margin-left: auto;
  padding: 4px 2px;
  border: 0;
  background: transparent;
  color: var(--gold);
  font-size: 12px;
  letter-spacing: 0.04em;
  cursor: pointer;
  white-space: nowrap;
}

.de-link:active {
  opacity: 0.6;
}

.de-tiles {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  padding: 11px 11px 0;
}

.de-tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1px;
  min-width: 0;
  padding: 7px 2px 6px;
  border-radius: 11px;
  border: 1px solid rgba(255, 255, 255, 0.07);
  background: rgba(255, 255, 255, 0.022);
  transition: 0.2s ease;
}

.de-tile b {
  font-size: 18px;
  font-weight: 650;
  line-height: 1.15;
  color: var(--text);
}

.de-tile span {
  font-size: 11.5px;
  font-weight: 550;
  color: var(--text-soft);
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.de-tile small {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 9.5px;
  color: var(--dim);
  letter-spacing: 0.04em;
  white-space: nowrap;
}

.de-tile.is-active {
  border-color: var(--gold-line);
  background: linear-gradient(150deg, rgba(243, 199, 119, 0.16), rgba(243, 199, 119, 0.05));
}

.de-tile.is-active b {
  color: var(--gold);
}

.de-tile.is-live:not(.is-active) b {
  color: #ff9aa2;
}

.de-tile.is-idle b {
  color: var(--dim);
}

.de-live-dot {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--up);
}

.de-preview {
  margin-top: 10px;
  padding: 9px 11px 10px;
  border-top: 1px dashed rgba(255, 255, 255, 0.08);
}

.de-preview-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 5px;
}

.de-preview-head .chip {
  height: 19px;
  padding: 0 6px;
  font-size: 10px;
}

.de-preview-head b {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-soft);
  letter-spacing: 0.02em;
  line-height: 1.4;
}

.de-time {
  margin-left: auto;
  font-size: 10px;
  color: var(--dim);
  white-space: nowrap;
}

.de-rows {
  margin-top: 5px;
  display: flex;
  flex-direction: column;
}

.de-row {
  padding: 5px 0;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.05);
}

.de-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  font-size: 12px;
  line-height: 1.35;
}

.de-row :deep(.stag) {
  margin-top: 2px;
  padding-left: 18px;
}

.de-row:last-child {
  border-bottom: 0;
}

.de-rank {
  flex: 0 0 auto;
  width: 12px;
  font-size: 9.5px;
  color: var(--dim);
}

.de-name {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.de-tag {
  flex: 0 0 auto;
  height: 16px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid rgba(243, 199, 119, 0.22);
  background: rgba(243, 199, 119, 0.08);
  color: #e2c184;
  font-size: 9.5px;
  line-height: 15px;
  white-space: nowrap;
}

.de-tag--warn {
  color: #ffb0b6;
  border-color: rgba(255, 84, 96, 0.3);
  background: rgba(255, 84, 96, 0.1);
}

.de-tag--violet {
  color: var(--violet);
  border-color: rgba(170, 147, 255, 0.28);
  background: var(--violet-soft);
}

.de-pct {
  flex: 0 0 auto;
  min-width: 54px;
  text-align: right;
  font-size: 12.5px;
  font-weight: 600;
}

.de-main {
  flex: 0 0 auto;
  min-width: 86px;
  text-align: right;
  font-size: 13px;
  font-weight: 650;
  white-space: nowrap;
}

.de-empty {
  margin: 6px 0 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--muted);
}

.de-more {
  width: 100%;
  height: 32px;
  margin-top: 7px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: 9px;
  border: 1px solid rgba(243, 199, 119, 0.24);
  background: rgba(243, 199, 119, 0.07);
  color: #ffe2a9;
  font-size: 12px;
  letter-spacing: 0.03em;
}

.de-more em {
  font-style: normal;
  color: var(--gold);
}

.de-more:active {
  opacity: 0.7;
}

.de-loading {
  padding: 18px 14px 16px;
  text-align: center;
}

.de-loading b {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-soft);
}

.de-loading p {
  margin: 4px 0 8px;
  font-size: 11.5px;
  color: var(--muted);
}

.is-gold {
  color: var(--gold) !important;
}

.is-soft {
  color: var(--text-soft) !important;
}

.is-warn {
  color: var(--warn) !important;
}
</style>
