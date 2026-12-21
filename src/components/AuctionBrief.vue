<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import StockTags from './StockTags.vue'
import { getAuctionBrief } from '../lib/api'
import { fmtMoney, fmtPct, pctTone } from '../lib/format'

const props = defineProps({
  marketKey: { type: String, default: 'closed' }
})

const emit = defineEmits(['open-edge'])

const LIVE_POLL_MS = 3000

const brief = ref(null)
const dateLabel = ref('')
const loading = ref(false)
const error = ref('')
const openKey = ref('')

let timer = null
let reqSeq = 0

const liveWindow = computed(
  () => props.marketKey === 'auction' || props.marketKey === 'waiting'
)

async function load(silent = false) {
  if (!silent) loading.value = true
  const seq = ++reqSeq
  try {
    const res = await getAuctionBrief()
    if (seq !== reqSeq) return
    brief.value = res.brief || null
    dateLabel.value = res.tradeDateLabel || ''
    error.value = ''
  } catch (err) {
    if (seq !== reqSeq) return
    /* 静默刷新失败时保留上一次成功结果，不把页面清空 */
    if (!brief.value) error.value = (err && err.message) || '读取失败'
  } finally {
    if (seq === reqSeq) loading.value = false
  }
}

function stopTimer() {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

function startTimer() {
  stopTimer()
  if (!liveWindow.value) return
  if (typeof document !== 'undefined' && document.hidden) return
  timer = setInterval(() => load(true), LIVE_POLL_MS)
}

function onVisibility() {
  if (document.hidden) {
    stopTimer()
  } else {
    load(true)
    startTimer()
  }
}

watch(
  () => props.marketKey,
  () => {
    load(false)
    startTimer()
  }
)

onMounted(() => {
  load(false)
  startTimer()
  document.addEventListener('visibilitychange', onVisibility)
})

onBeforeUnmount(() => {
  stopTimer()
  document.removeEventListener('visibilitychange', onVisibility)
})

const b = computed(() => brief.value || {})
const ready = computed(() => !!b.value.ready)
const rows = computed(() => b.value.sealRank || [])
const counts = computed(() => b.value.counts || {})
const thresholds = computed(() => b.value.thresholds || {})
const bigGapPct = computed(() => thresholds.value.bigGapPct || 5)
const sealLegacy = computed(() => !!b.value.sealLegacy)
const maxSeal = computed(() => Math.max(1, ...rows.value.map((d) => d.sealSum || 0)))

const stageText = computed(() => {
  const x = b.value
  if (x.ready) return x.phaseLabel || (x.stageKey === 'locked' ? '9:20 锁单' : '9:25 定稿')
  if (x.stageKey === 'trial') return '试撮 · 不统计'
  if (x.stageKey === 'preopen') return '待竞价'
  if (x.stageKey === 'intraday') return '盘中 · 无快照'
  return '非交易时段'
})

const stageChip = computed(() => {
  const x = b.value
  if (x.snapshot) return 'chip--blue'
  if (x.ready) return x.stageKey === 'locked' ? 'chip--warn' : 'chip--gold'
  return 'chip--dim'
})

const idleTitle = computed(() => {
  const key = b.value.stageKey
  if (key === 'trial') return '9:15–9:20 试撮阶段不统计'
  if (key === 'preopen') return '竞价还未开始'
  if (key === 'intraday') return '暂无当日竞价异动快照'
  return '当前没有当日竞价快照'
})

const policyRight = computed(() => {
  const x = b.value
  const parts = []
  if (dateLabel.value) parts.push(dateLabel.value)
  parts.push(x.snapshot ? '快照回放' : '实时统计')
  if (x.time) parts.push(x.time)
  return parts.join(' · ')
})

const statTiles = computed(() => {
  const c = counts.value
  const x = b.value
  const sealValue = sealLegacy.value
    ? '—'
    : x.sealTotal > 0
      ? fmtMoney(x.sealTotal, { sign: false })
      : '0'
  return [
    { key: 'limitOpen', label: '竞价涨停', value: c.limitOpen || 0, hot: true },
    {
      key: 'seal',
      label: '样本封单合计',
      value: sealValue,
      text: true,
      gold: !sealLegacy.value && x.sealTotal > 0
    },
    { key: 'bigGap', label: `高开≥${bigGapPct.value}%`, value: c.bigGap || 0, hot: true },
    { key: 'burst', label: '竞价爆量', value: c.burst || 0 },
    { key: 'weakToStrong', label: '水下弱转强', value: c.weakToStrong || 0, hot: true },
    { key: 'prevPremium', label: '昨板溢价', value: c.prevPremium || 0 }
  ]
})

function toggle(key) {
  openKey.value = openKey.value === key ? '' : key
}

function shareWidth(d) {
  if (!d || d.sealSum == null || d.sealSum <= 0) return 0
  return Math.max(4, Math.round((d.sealSum / maxSeal.value) * 100))
}

function subWidth(d, sub) {
  if (!d || !sub || !d.sealSum || sub.sealSum <= 0) return 0
  return Math.max(4, Math.round((sub.sealSum / d.sealSum) * 100))
}

function sealText(v) {
  if (v == null) return '—'
  if (v <= 0) return '无封单'
  return fmtMoney(v, { sign: false })
}

function subSealText(sub) {
  if (!sub || sub.sealSum == null || sub.sealSum <= 0) return '无封单'
  return fmtMoney(sub.sealSum, { sign: false })
}

function stockSealText(s) {
  if (s.sealFund != null) return `封单 ${fmtMoney(s.sealFund, { sign: false })}`
  return s.limitOpen ? '封单额未返回' : '未封板'
}
</script>

<template>
  <section class="section auction-brief">
    <header class="section-head">
      <span class="section-title">早盘竞价结果</span>
      <span class="chip" :class="stageChip">{{ stageText }}</span>
      <button class="ab-link" @click="emit('open-edge')">竞价明细 ›</button>
    </header>
    <p class="section-note">
      9:25 竞价定稿后按主线方向汇总封单：只认竞价涨停且买一贴在涨停价的五档封单（涨停价 × 买一量），
      按方向封单合计从高到低排序；封单厚不等于能买，一字买不到，本模块不改变严格三关与空仓结论。
    </p>

    <template v-if="ready">
      <div class="ab-policy">
        <span class="chip chip--blue">观察层</span>
        <span>只做方向解读 · 不占严格榜</span>
        <span class="ab-policy-right mono">{{ policyRight }}</span>
      </div>

      <div v-if="sealLegacy" class="ab-warn">
        <span class="chip chip--warn">旧版快照</span>
        <p>这份快照写入时还没有封单口径：只回放异动方向，封单额不补算；下一交易日 9:20 起按新口径写入。</p>
      </div>

      <div
        v-if="!sealLegacy && b.sealRead"
        class="salient-box"
        :class="{ 'salient-box--hot': rows.length > 0 && rows[0].qualified }"
      >
        <span class="salient-tag" :class="{ 'salient-tag--hot': rows.length > 0 && rows[0].qualified }">封单</span>
        <span class="salient-text">{{ b.sealRead }}</span>
      </div>
      <div v-else-if="sealLegacy" class="salient-box">
        <span class="salient-tag">异动</span>
        <span class="salient-text">{{ b.read }}</span>
      </div>

      <p v-if="!sealLegacy && b.read" class="ab-read">
        <span class="chip chip--dim">异动</span>
        <span>{{ b.read }}</span>
      </p>

      <div class="ab-stats">
        <div
          v-for="s in statTiles"
          :key="s.key"
          class="ab-stat"
          :class="{ 'is-zero': !s.value || s.value === '—', 'is-hot': s.hot && s.value, 'is-gold': s.gold, 'is-text': s.text }"
        >
          <b class="mono">{{ s.value }}</b>
          <small>{{ s.label }}</small>
        </div>
      </div>

      <div v-if="rows.length" class="ab-list">
        <article
          v-for="(d, i) in rows"
          :key="d.key"
          class="panel ab-card"
          :class="{ 'ab-card--lead': i === 0 }"
        >
          <div class="ab-head" :class="{ 'is-btn': i > 0 }" @click="i > 0 && toggle(d.key)">
            <span class="ab-rank" :class="{ 'is-top': i === 0 }">{{ String(d.rank).padStart(2, '0') }}</span>
            <div class="ab-main">
              <div class="ab-title">
                <b>{{ d.label }}</b>
                <span v-if="i === 0 && !sealLegacy" class="chip chip--red">封单最厚</span>
                <span v-if="!d.qualified" class="chip chip--warn">单点 · 不成方向</span>
                <span v-if="d.isOther" class="chip chip--dim">非主线行业</span>
              </div>
              <div class="ab-meta">
                竞价涨停 {{ d.limitCount || 0 }} · 异动 {{ d.anomalyCount }}/样本 {{ d.stockCount }} 只
                <template v-if="!sealLegacy && d.sealRatioSum > 0"> · 封比合计 {{ d.sealRatioSum }}%</template>
                <template v-if="d.score != null"> · 异动分 {{ d.score }}</template>
              </div>
              <div v-if="!sealLegacy && d.sealSum > 0" class="ab-bar">
                <i :style="{ width: shareWidth(d) + '%' }"></i>
              </div>
            </div>
            <div class="ab-seal">
              <b class="mono">{{ sealLegacy ? '—' : sealText(d.sealSum) }}</b>
              <small>{{
                sealLegacy
                  ? '封单未记录'
                  : d.sealShare != null
                    ? `占样本 ${d.sealShare}%`
                    : '封单合计'
              }}</small>
            </div>
            <span v-if="i > 0" class="ab-caret">{{ openKey === d.key ? '收起' : '展开' }}</span>
          </div>

          <div v-show="i === 0 || openKey === d.key" class="ab-body">
            <template v-if="!sealLegacy">
              <div v-if="d.sealStocks && d.sealStocks.length" class="ab-stocks">
                <div class="ab-sub-head">
                  封单个股 <em>按封单额从高到低，未封板排后</em>
                </div>
                <div
                  v-for="s in d.sealStocks"
                  :key="s.code"
                  class="ab-stock"
                  :class="{ 'is-sealed': s.sealFund != null }"
                >
                  <div class="ab-stock-top">
                    <b>{{ s.name }}</b>
                    <span class="mono ab-code">{{ s.code }}</span>
                    <span v-if="s.industry" class="ab-ind">{{ s.industry }}</span>
                    <span class="mono ab-pct" :class="pctTone(s.pct)">{{ fmtPct(s.pct) }}</span>
                  </div>
                  <div class="ab-stock-seal">
                    <span class="ab-sealval" :class="{ 'is-on': s.sealFund != null }">{{ stockSealText(s) }}</span>
                    <span v-if="s.sealRatio != null" class="mono">封比 {{ s.sealRatio }}%</span>
                    <span class="mono">竞价额 {{ fmtMoney(s.amount, { sign: false }) }}</span>
                    <span v-if="s.turnover != null" class="mono">换手 {{ s.turnover }}%</span>
                  </div>
                  <div v-if="s.tags && s.tags.length" class="ab-stock-tags">
                    <span v-for="t in s.tags.slice(0, 4)" :key="t" class="ab-tag">{{ t }}</span>
                  </div>
                  <StockTags :code="s.code" compact />
                </div>
                <p v-if="d.anomalyCount > d.sealStocks.length" class="ab-more">
                  还有 {{ d.anomalyCount - d.sealStocks.length }} 只异动未列出（只列前 {{ d.sealStocks.length }} 只）
                </p>
              </div>

              <div v-if="d.subs && d.subs.length" class="ab-subs">
                <div class="ab-sub-head">
                  细分行业 <em>同方向内封单落在哪个细分</em>
                </div>
                <div v-for="sub in d.subs" :key="sub.name" class="ab-sub-row">
                  <span class="ab-sub-name">{{ sub.name }}</span>
                  <span class="mono ab-sub-count">{{ sub.anomalyCount }} 只</span>
                  <span class="ab-sub-bar">
                    <i :style="{ width: subWidth(d, sub) + '%' }"></i>
                  </span>
                  <span class="mono ab-sub-val" :class="{ 'is-on': sub.sealSum > 0 }">{{ subSealText(sub) }}</span>
                </div>
              </div>
            </template>

            <p class="ab-facts">
              {{ d.brief }}
              · 竞价额合计 {{ fmtMoney(d.amountSum, { sign: false }) }}
              <template v-if="!sealLegacy && d.sealSum > 0">
                · 封单合计 {{ fmtMoney(d.sealSum, { sign: false }) }}
              </template>
            </p>
          </div>
        </article>
      </div>

      <div v-else-if="!sealLegacy" class="panel panel-pad ab-empty">
        <b>没有可排序的方向封单</b>
        <p>{{ b.sealRead }}</p>
      </div>

      <p v-if="b.lonerCount" class="ab-loner-note">
        另有 {{ b.lonerCount }} 只单点异动未凑成方向；没有封单或不足 2 只的方向不进上方排名（单点封板除外，会标明“不成方向”）。
      </p>

      <p class="ab-foot">
        封单 = 涨停价 × 五档买一量，只认竞价涨停且买一贴涨停的个股；封比 = 封单额 / 流通市值，封比合计是方向内封板股封比之和。
        按方向封单合计排序，不改异动分与三关结论。{{ b.formula }}。{{ b.note }}
      </p>
    </template>

    <div v-else-if="brief" class="panel panel-pad ab-idle">
      <div class="ab-idle-top">
        <span class="chip chip--dim">未生成</span>
        <b>{{ idleTitle }}</b>
      </div>
      <p class="ab-idle-note">{{ b.note }}</p>
      <p class="ab-foot">{{ b.formula || '封单 = 涨停价 × 五档买一量。' }}。</p>
    </div>

    <div v-else class="panel panel-pad ab-idle">
      <div class="ab-idle-top">
        <span class="chip chip--dim">{{ error ? '读取失败' : '读取中' }}</span>
        <b>{{ error ? '早盘竞价结果暂时取不到' : '正在读取早盘竞价结果…' }}</b>
      </div>
      <p v-if="error" class="ab-idle-note">{{ error }}</p>
      <button v-if="error" class="ab-retry" :disabled="loading" @click="load(false)">
        {{ loading ? '读取中…' : '重新读取' }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.ab-link {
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

.ab-link:active {
  opacity: 0.6;
}

.ab-policy {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 6px;
  padding: 6px 9px;
  border-radius: 8px;
  border: 1px dashed rgba(255, 255, 255, 0.09);
  background: rgba(255, 255, 255, 0.018);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--dim);
}

.ab-policy-right {
  margin-left: auto;
  font-size: 10.5px;
  color: var(--muted);
}

.ab-warn {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 9px;
  border-radius: 9px;
  border: 1px solid rgba(255, 180, 94, 0.24);
  background: rgba(255, 180, 94, 0.06);
}

.ab-warn p {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: #e8c898;
}

.ab-warn .chip {
  flex: 0 0 auto;
  height: 20px;
  font-size: 11px;
}

.ab-read {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin: 0 2px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--muted);
}

.ab-read .chip {
  flex: 0 0 auto;
  height: 19px;
  font-size: 10.5px;
  margin-top: 1px;
}

.ab-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}

.ab-stat {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 7px 4px 6px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.07);
  background: rgba(255, 255, 255, 0.022);
  min-width: 0;
}

.ab-stat b {
  font-size: 17px;
  font-weight: 600;
  line-height: 1.15;
  color: var(--text);
  white-space: nowrap;
}

.ab-stat.is-text b {
  font-size: 15px;
}

.ab-stat small {
  font-size: 10.5px;
  line-height: 1.3;
  color: var(--muted);
  letter-spacing: 0.03em;
  white-space: nowrap;
}

.ab-stat.is-hot {
  border-color: rgba(255, 84, 96, 0.28);
  background: rgba(255, 84, 96, 0.07);
}

.ab-stat.is-hot b {
  color: #ff9aa2;
}

.ab-stat.is-gold {
  border-color: rgba(243, 199, 119, 0.3);
  background: rgba(243, 199, 119, 0.08);
}

.ab-stat.is-gold b {
  color: var(--gold);
}

.ab-stat.is-zero {
  opacity: 0.45;
}

.ab-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ab-card {
  padding: 10px 11px 10px;
  transition: border-color 0.2s ease;
}

.ab-card--lead {
  border-color: rgba(243, 199, 119, 0.26);
}

.ab-head {
  display: flex;
  align-items: flex-start;
  gap: 7px;
}

.ab-head.is-btn {
  cursor: pointer;
}

.ab-rank {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  height: 24px;
  margin-top: 1px;
  padding: 0 4px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: rgba(255, 255, 255, 0.03);
  font-family: var(--mono);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--muted);
}

.ab-rank.is-top {
  border-color: rgba(255, 84, 96, 0.34);
  background: var(--up-soft);
  color: #ff9aa2;
}

.ab-main {
  flex: 1 1 auto;
  min-width: 0;
}

.ab-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 5px;
}

.ab-title b {
  font-size: 14.5px;
  font-weight: 650;
  letter-spacing: 0.02em;
  color: var(--text);
  line-height: 1.35;
}

.ab-title .chip {
  height: 20px;
  padding: 0 6px;
  font-size: 10.5px;
}

.ab-meta {
  margin-top: 3px;
  font-size: 11px;
  line-height: 1.55;
  color: var(--muted);
}

.ab-bar {
  position: relative;
  height: 4px;
  margin-top: 6px;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.06);
  overflow: hidden;
}

.ab-bar i {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-radius: 3px;
  background: linear-gradient(90deg, rgba(243, 199, 119, 0.85), rgba(243, 199, 119, 0.4));
}

.ab-card--lead .ab-bar i {
  background: linear-gradient(90deg, var(--gold), rgba(255, 120, 90, 0.6));
}

.ab-seal {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  line-height: 1.15;
  padding-top: 1px;
}

.ab-seal b {
  font-size: 16px;
  font-weight: 650;
  color: var(--gold);
  white-space: nowrap;
}

.ab-seal small {
  font-size: 10px;
  color: var(--dim);
  white-space: nowrap;
}

.ab-caret {
  flex: 0 0 auto;
  align-self: center;
  margin-left: 1px;
  font-size: 10.5px;
  color: var(--dim);
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.ab-body {
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px dashed rgba(255, 255, 255, 0.07);
}

.ab-sub-head {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-bottom: 5px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--gold);
}

.ab-sub-head em {
  font-style: normal;
  font-weight: 400;
  font-size: 10.5px;
  letter-spacing: 0.02em;
  color: var(--dim);
}

.ab-stocks {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.ab-stock {
  padding: 6px 8px 6px;
  border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, 0.06);
  background: rgba(255, 255, 255, 0.02);
}

.ab-stock.is-sealed {
  border-color: rgba(243, 199, 119, 0.2);
  background: linear-gradient(100deg, rgba(243, 199, 119, 0.075), rgba(255, 255, 255, 0.015));
}

.ab-stock-top {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 3px 6px;
}

.ab-stock-top b {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-soft);
  letter-spacing: 0.02em;
}

.ab-code {
  font-size: 10px;
  color: var(--dim);
}

.ab-ind {
  font-size: 10.5px;
  color: var(--muted);
}

.ab-pct {
  margin-left: auto;
  font-size: 13px;
  font-weight: 600;
}

.ab-stock-seal {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 3px 8px;
  margin-top: 4px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--muted);
}

.ab-sealval {
  font-size: 12px;
  font-weight: 600;
  color: var(--dim);
}

.ab-sealval.is-on {
  color: var(--gold);
}

.ab-stock-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
}

.ab-tag {
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 5px;
  border-radius: 5px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.025);
  font-size: 10px;
  line-height: 1;
  color: var(--muted);
  white-space: nowrap;
}

.ab-more {
  margin: 1px 2px 0;
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--dim);
}

.ab-subs {
  margin-top: 10px;
}

.ab-sub-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 0;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.055);
  font-size: 11.5px;
  line-height: 1.4;
}

.ab-sub-row:last-child {
  border-bottom: 0;
  padding-bottom: 1px;
}

.ab-sub-name {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 42%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: var(--text-soft);
}

.ab-sub-count {
  flex: 0 0 auto;
  font-size: 10.5px;
  color: var(--dim);
}

.ab-sub-bar {
  position: relative;
  flex: 1 1 30px;
  min-width: 22px;
  height: 4px;
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.06);
  overflow: hidden;
}

.ab-sub-bar i {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  border-radius: 3px;
  background: linear-gradient(90deg, rgba(243, 199, 119, 0.8), rgba(243, 199, 119, 0.35));
}

.ab-sub-val {
  flex: 0 0 auto;
  min-width: 54px;
  text-align: right;
  font-size: 11px;
  color: var(--dim);
  white-space: nowrap;
}

.ab-sub-val.is-on {
  color: var(--gold);
}

.ab-facts {
  margin: 9px 0 0;
  padding-top: 7px;
  border-top: 1px dashed rgba(255, 255, 255, 0.06);
  font-size: 11px;
  line-height: 1.65;
  color: var(--muted);
}

.ab-empty {
  padding: 11px 12px;
}

.ab-empty b {
  display: block;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-soft);
  letter-spacing: 0.03em;
}

.ab-empty p {
  margin: 5px 0 0;
  font-size: 12px;
  line-height: 1.65;
  color: var(--muted);
}

.ab-loner-note {
  margin: 0 2px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--dim);
}

.ab-foot {
  margin: 0 2px;
  font-size: 10.5px;
  line-height: 1.65;
  color: var(--dim);
}

.ab-idle-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.ab-idle-top b {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-soft);
  letter-spacing: 0.03em;
}

.ab-idle-note {
  margin: 8px 0 0;
  font-size: 12.5px;
  line-height: 1.68;
  color: var(--muted);
}

.ab-retry {
  margin-top: 9px;
  height: 30px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid var(--gold-line);
  background: var(--gold-soft);
  color: var(--gold);
  font-size: 12px;
  letter-spacing: 0.04em;
  cursor: pointer;
}

.ab-retry:disabled {
  opacity: 0.5;
}

@media (max-width: 360px) {
  .ab-stat b {
    font-size: 15.5px;
  }

  .ab-stat.is-text b {
    font-size: 13.5px;
  }

  .ab-stat small {
    font-size: 10px;
  }

  .ab-seal b {
    font-size: 14.5px;
  }
}
</style>
