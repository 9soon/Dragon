<script setup>
import { computed, ref } from 'vue'
import StockTags from './StockTags.vue'
import { fmtMoney, fmtPct, pctTone } from '../lib/format'

const props = defineProps({
  analysis: { type: Object, required: true }
})

const openKey = ref('')

const ready = computed(() => !!(props.analysis && props.analysis.ready))
const directions = computed(() => (props.analysis && props.analysis.directions) || [])
const loners = computed(() => (props.analysis && props.analysis.loners) || [])
const counts = computed(() => (props.analysis && props.analysis.counts) || {})
const thresholds = computed(() => (props.analysis && props.analysis.thresholds) || {})
const bigGapPct = computed(() => thresholds.value.bigGapPct || 5)
const midGapPct = computed(() => thresholds.value.midGapPct || 3)

const stageText = computed(() => {
  const a = props.analysis || {}
  if (a.ready) return a.phaseLabel || (a.stageKey === 'locked' ? '9:20 锁单' : '9:25 定稿')
  if (a.stageKey === 'trial') return '试撮 · 不统计'
  if (a.stageKey === 'preopen') return '待竞价'
  if (a.stageKey === 'intraday') return '盘中 · 无快照'
  return '非交易时段'
})

const stageChip = computed(() => {
  const a = props.analysis || {}
  if (a.snapshot) return 'chip--blue'
  if (a.ready) return a.stageKey === 'locked' ? 'chip--warn' : 'chip--gold'
  return 'chip--dim'
})

const idleTitle = computed(() => {
  const key = props.analysis ? props.analysis.stageKey : ''
  if (key === 'trial') return '9:15–9:20 试撮阶段不统计'
  if (key === 'preopen') return '竞价还未开始'
  if (key === 'intraday') return '暂无当日竞价异动快照'
  return '当前不在统计时段'
})

const statTiles = computed(() => {
  const c = counts.value || {}
  return [
    { key: 'limitOpen', label: '竞价涨停', value: c.limitOpen || 0, hot: true },
    { key: 'bigGap', label: `高开≥${bigGapPct.value}%`, value: c.bigGap || 0, hot: true },
    { key: 'midGap', label: `高开${midGapPct.value}–${bigGapPct.value}%`, value: c.midGap || 0, hot: false },
    { key: 'burst', label: '竞价爆量', value: c.burst || 0, hot: false },
    { key: 'weakToStrong', label: '水下弱转强', value: c.weakToStrong || 0, hot: true },
    { key: 'prevPremium', label: '昨板溢价', value: c.prevPremium || 0, hot: false }
  ]
})

function toggle(key) {
  openKey.value = openKey.value === key ? '' : key
}

function tagClass(tag) {
  const t = String(tag || '')
  if (t === '竞价涨停') return 'aa-tag--hot'
  if (t.startsWith('高开')) return 'aa-tag--gold'
  if (t === '竞价爆量') return 'aa-tag--blue'
  if (t === '水下弱转强') return 'aa-tag--teal'
  return 'aa-tag--dim'
}
</script>

<template>
  <section class="section auction-anomaly">
    <header class="section-head">
      <span class="section-title">早盘竞价异动</span>
      <span class="chip" :class="stageChip">{{ stageText }}</span>
      <span class="section-count">
        <template v-if="ready">{{ analysis.directionCount }} 个方向 · 样本 {{ analysis.sample }} 只</template>
        <template v-else>9:20 / 9:25 · 方向级</template>
      </span>
    </header>
    <p class="section-note">
      9:20 锁单后按主线方向汇总竞价异动：同方向至少 2 只出现竞价涨停、高开≥{{ midGapPct }}%（≥{{ bigGapPct }}% 单独加权）、竞价爆量或水下弱转强才上榜。
      竞价强只是起点，一字买不到、高开也会兑现；本模块只做方向解读，不是买点，不改变严格三关与空仓结论。
    </p>

    <template v-if="ready">
      <div class="aa-policy">
        <span class="chip chip--blue">观察层</span>
        <span>只做方向解读 · 不占严格榜</span>
        <span class="aa-policy-right mono">
          {{ analysis.snapshot ? '快照回放' : '实时统计' }} · {{ analysis.time || '--' }}
        </span>
      </div>

      <div
        v-if="directions.length || loners.length"
        class="salient-box"
        :class="{ 'salient-box--hot': directions.length > 0 }"
      >
        <span class="salient-tag" :class="{ 'salient-tag--hot': directions.length > 0 }">结论</span>
        <span class="salient-text">{{ analysis.read }}</span>
      </div>

      <div class="aa-stats">
        <div
          v-for="s in statTiles"
          :key="s.key"
          class="aa-stat"
          :class="{ 'is-zero': !s.value, 'is-hot': s.hot && s.value }"
        >
          <b class="mono">{{ s.value }}</b>
          <small>{{ s.label }}</small>
        </div>
      </div>

      <div v-if="directions.length" class="aa-list">
        <article
          v-for="(d, i) in directions"
          :key="d.key"
          class="panel aa-card"
          :class="{ 'aa-card--lead': i === 0 }"
        >
          <div class="aa-head" :class="{ 'is-btn': i > 0 }" @click="i > 0 && toggle(d.key)">
            <span class="aa-rank" :class="{ 'is-top': i === 0 }">异{{ d.rank }}</span>
            <div class="aa-title">
              <b>{{ d.label }}</b>
              <span v-if="i === 0" class="chip chip--red">最强方向</span>
              <span v-if="d.isOther" class="chip chip--dim">非主线行业</span>
              <span v-if="i > 0" class="aa-caret">{{ openKey === d.key ? '收起' : '展开' }}</span>
            </div>
            <div class="aa-score">
              <b class="mono">{{ d.score }}</b>
              <small>异动分</small>
            </div>
          </div>

          <div v-show="i === 0 || openKey === d.key" class="aa-body">
            <div class="chip-row">
              <span v-for="t in d.tags" :key="t" class="tag">{{ t }}</span>
            </div>
            <p class="aa-facts">
              异动 {{ d.anomalyCount }} / 样本 {{ d.stockCount }} 只 · 行业 {{ d.industries.join(' / ') }}
              · 竞价额合计 {{ fmtMoney(d.amountSum, { sign: false }) }}
              <template v-if="d.sealSum != null">
                · 封单合计 {{ fmtMoney(d.sealSum, { sign: false }) }}
                <template v-if="d.sealRatioSum != null">（封比 {{ d.sealRatioSum }}%）</template>
              </template>
              <template v-if="d.prevPoolCount">
                · 昨日涨停成员 {{ d.prevPoolCount }} 只，平均竞价 {{ fmtPct(d.poolAvgPct) }}
              </template>
            </p>

            <div class="aa-stocks">
              <div v-for="s in d.stocks" :key="s.code" class="aa-stock">
                <div class="aa-stock-top">
                  <b>{{ s.name }}</b>
                  <span class="mono aa-code">{{ s.code }}</span>
                  <span v-if="s.sealFund != null" class="mono aa-seal">封 {{ fmtMoney(s.sealFund, { sign: false }) }}</span>
                  <span class="mono aa-pct" :class="pctTone(s.pct)">{{ fmtPct(s.pct) }}</span>
                  <span class="mono aa-amt">{{ fmtMoney(s.amount, { sign: false }) }}</span>
                </div>
                <div class="aa-stock-sub">
                  <span v-if="s.industry" class="aa-ind">{{ s.industry }}</span>
                  <span v-if="s.sealRatio != null" class="aa-tag aa-tag--gold">封比 {{ s.sealRatio }}%</span>
                  <span v-for="t in s.tags" :key="t" class="aa-tag" :class="tagClass(t)">{{ t }}</span>
                </div>
                <StockTags :code="s.code" compact />
              </div>
              <p v-if="d.anomalyCount > d.stocks.length" class="aa-more">
                还有 {{ d.anomalyCount - d.stocks.length }} 只异动未列出（只列前 {{ d.stocks.length }} 只）
              </p>
            </div>
          </div>
        </article>
      </div>

      <div v-if="loners.length" class="panel aa-loners">
        <div class="aa-sub">
          单点异动 <em>未成方向 · 不算板块机会</em>
          <span v-if="analysis.lonerCount > loners.length" class="aa-sub-right mono">
            共 {{ analysis.lonerCount }} 只
          </span>
        </div>
        <div v-for="s in loners" :key="s.code" class="aa-loner">
          <div class="aa-stock-top">
            <b>{{ s.name }}</b>
            <span class="mono aa-code">{{ s.code }}</span>
            <span v-if="s.industry" class="aa-ind">{{ s.industry }}</span>
            <span v-if="s.sealFund != null" class="mono aa-seal">封 {{ fmtMoney(s.sealFund, { sign: false }) }}</span>
            <span class="mono aa-pct" :class="pctTone(s.pct)">{{ fmtPct(s.pct) }}</span>
            <span class="mono aa-amt">{{ fmtMoney(s.amount, { sign: false }) }}</span>
          </div>
          <div class="aa-stock-sub">
            <span v-for="t in s.tags" :key="t" class="aa-tag" :class="tagClass(t)">{{ t }}</span>
          </div>
          <StockTags :code="s.code" compact />
        </div>
        <p class="aa-loner-note">
          所在方向异动不足 {{ thresholds.minAnomalies || 2 }} 只，只记录不推荐；孤军走强不构成板块性机会。
        </p>
      </div>

      <div v-if="!directions.length && !loners.length" class="panel aa-empty">
        <b>竞价没有成方向的异动</b>
        <p>{{ analysis.read }}</p>
        <p class="aa-empty-sub">不硬凑方向：等 9:30 后看承接，或等下一个竞价日。</p>
      </div>

      <p class="aa-foot">{{ analysis.formula }}。{{ analysis.note }}</p>
    </template>

    <div v-else class="panel panel-pad aa-idle">
      <div class="aa-idle-top">
        <span class="chip chip--dim">未生成</span>
        <b>{{ idleTitle }}</b>
      </div>
      <p class="aa-idle-note">{{ analysis.note }}</p>
      <p class="aa-foot">{{ analysis.formula }}。</p>
    </div>
  </section>
</template>

<style scoped>
.aa-policy {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  border-radius: 8px;
  border: 1px dashed rgba(255, 255, 255, 0.09);
  background: rgba(255, 255, 255, 0.018);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--dim);
}

.aa-policy-right {
  margin-left: auto;
  font-size: 10.5px;
  color: var(--muted);
  white-space: nowrap;
}

.aa-stats {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}

.aa-stat {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 7px 4px 6px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.07);
  background: rgba(255, 255, 255, 0.022);
}

.aa-stat b {
  font-size: 17px;
  font-weight: 600;
  line-height: 1.15;
  color: var(--text);
}

.aa-stat small {
  font-size: 10.5px;
  line-height: 1.3;
  color: var(--muted);
  letter-spacing: 0.03em;
  white-space: nowrap;
}

.aa-stat.is-hot {
  border-color: rgba(255, 84, 96, 0.28);
  background: rgba(255, 84, 96, 0.07);
}

.aa-stat.is-hot b {
  color: #ff9aa2;
}

.aa-stat.is-zero {
  opacity: 0.45;
}

.aa-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.aa-card {
  padding: 10px 12px 11px;
  transition: border-color 0.2s ease;
}

.aa-card--lead {
  border-color: rgba(243, 199, 119, 0.24);
}

.aa-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.aa-head.is-btn {
  cursor: pointer;
}

.aa-rank {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  height: 24px;
  padding: 0 6px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: rgba(255, 255, 255, 0.03);
  font-family: var(--mono);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--muted);
  letter-spacing: 0.02em;
}

.aa-rank.is-top {
  border-color: rgba(255, 84, 96, 0.34);
  background: var(--up-soft);
  color: #ff9aa2;
}

.aa-title {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 6px;
}

.aa-title b {
  font-size: 15px;
  font-weight: 650;
  letter-spacing: 0.03em;
  color: var(--text);
  line-height: 1.35;
}

.aa-caret {
  font-size: 10.5px;
  color: var(--dim);
  letter-spacing: 0.04em;
}

.aa-score {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  line-height: 1.1;
}

.aa-score b {
  font-size: 19px;
  font-weight: 650;
  color: var(--gold);
}

.aa-score small {
  margin-top: 2px;
  font-size: 9.5px;
  color: var(--dim);
  letter-spacing: 0.04em;
}

.aa-body {
  margin-top: 8px;
}

.aa-facts {
  margin: 7px 0 0;
  font-size: 11.5px;
  line-height: 1.65;
  color: var(--muted);
}

.aa-stocks {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.aa-stock {
  padding: 7px 8px 6px;
  border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, 0.06);
  background: rgba(255, 255, 255, 0.02);
}

.aa-stock-top {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 7px;
}

.aa-stock-top b {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-soft);
  letter-spacing: 0.02em;
}

.aa-code {
  font-size: 10px;
  color: var(--dim);
}

.aa-ind {
  font-size: 10.5px;
  color: var(--muted);
}

.aa-pct {
  margin-left: auto;
  font-size: 13px;
  font-weight: 600;
}

.aa-seal {
  font-size: 11px;
  font-weight: 600;
  color: var(--gold);
}

.aa-amt {
  font-size: 11px;
  color: var(--muted);
}

.aa-stock-sub {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 5px;
  margin-top: 5px;
}

.aa-stock-sub .aa-ind {
  margin-right: 2px;
}

.aa-tag {
  display: inline-flex;
  align-items: center;
  height: 19px;
  padding: 0 6px;
  border-radius: 5px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.025);
  font-size: 10.5px;
  line-height: 1;
  letter-spacing: 0.03em;
  white-space: nowrap;
  color: var(--muted);
}

.aa-tag--hot {
  border-color: rgba(255, 84, 96, 0.3);
  background: var(--up-soft);
  color: #ff9aa2;
}

.aa-tag--gold {
  border-color: rgba(243, 199, 119, 0.24);
  background: rgba(243, 199, 119, 0.08);
  color: #e2c184;
}

.aa-tag--blue {
  border-color: rgba(102, 169, 255, 0.26);
  background: var(--blue-soft);
  color: var(--blue);
}

.aa-tag--teal {
  border-color: rgba(79, 214, 200, 0.28);
  background: rgba(79, 214, 200, 0.1);
  color: var(--teal);
}

.aa-tag--dim {
  color: var(--dim);
}

.aa-more {
  margin: 0 2px;
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--dim);
}

.aa-loners {
  padding: 10px 12px 11px;
}

.aa-sub {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-bottom: 7px;
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--gold);
}

.aa-sub em {
  font-style: normal;
  font-weight: 400;
  font-size: 10.5px;
  letter-spacing: 0.03em;
  color: var(--dim);
}

.aa-sub-right {
  margin-left: auto;
  font-size: 10.5px;
  font-weight: 400;
  color: var(--dim);
}

.aa-loner {
  padding: 6px 0;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.06);
}

.aa-loner:last-of-type {
  border-bottom: 0;
  padding-bottom: 2px;
}

.aa-loner .aa-stock-sub {
  margin-top: 4px;
}

.aa-loner .aa-pct {
  margin-left: 0;
}

.aa-loner-note {
  margin: 8px 0 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--dim);
}

.aa-empty {
  padding: 12px 13px;
}

.aa-empty b {
  display: block;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-soft);
  letter-spacing: 0.03em;
}

.aa-empty p {
  margin: 5px 0 0;
  font-size: 12px;
  line-height: 1.65;
  color: var(--muted);
}

.aa-empty .aa-empty-sub {
  color: var(--dim);
  font-size: 11px;
}

.aa-idle-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.aa-idle-top b {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--text-soft);
  letter-spacing: 0.03em;
}

.aa-idle-note {
  margin: 8px 0 0;
  font-size: 12.5px;
  line-height: 1.68;
  color: var(--muted);
}

.aa-foot {
  margin: 0 2px;
  font-size: 11px;
  line-height: 1.65;
  color: var(--dim);
}

@media (max-width: 360px) {
  .aa-stat b {
    font-size: 15.5px;
  }

  .aa-stat small {
    font-size: 10px;
  }
}

/* PC：方向卡两列，方向内个股两列，孤立异动两列 */
@media (min-width: 1024px) {
  .aa-list {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    align-items: start;
  }

  .aa-stocks {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
    align-items: start;
  }

  .aa-loners {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    column-gap: 18px;
    align-items: start;
  }

  .aa-loners > .aa-sub,
  .aa-loners > .aa-loner-note {
    grid-column: 1 / -1;
  }
}
</style>
