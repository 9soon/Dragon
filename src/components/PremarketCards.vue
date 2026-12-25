<script setup>
import { computed, ref } from 'vue'
import StockTags from './StockTags.vue'
import { catalystType, isCatalystValid, useCatalysts } from '../lib/catalysts'
import { fmtMoney, fmtPct } from '../lib/format'

const props = defineProps({
  premarket: { type: Object, required: true }
})

const { items } = useCatalysts()
const openKey = ref('')

const cards = computed(() => (props.premarket && props.premarket.cards) || [])
const topNews = computed(() => (props.premarket && props.premarket.topNews) || [])
const modeChip = computed(() => {
  const mode = props.premarket ? props.premarket.mode : ''
  if (mode === 'locked' || mode === 'final') return 'chip--gold'
  if (mode === 'trial') return 'chip--warn'
  if (mode === 'preopen') return 'chip--dim'
  return 'chip--blue'
})

function stageChip(tone) {
  if (tone === 'hot') return 'chip--red'
  if (tone === 'gold') return 'chip--gold'
  if (tone === 'risk') return 'chip--warn'
  return 'chip--dim'
}

function toggle(key) {
  openKey.value = openKey.value === key ? '' : key
}

/* 人工核验过的板块催化：按分支的板块 key 挂到链上，纯传闻单独标红 */
function manualOf(card) {
  const out = []
  for (const b of card.branches || []) {
    const name = typeof b === 'string' ? b : b.name
    const key = typeof b === 'string' ? null : b.key
    if (!key) continue
    const entry = items[key]
    if (!entry) continue
    if (entry.type === 'rumor') {
      out.push({ branch: name, label: '传闻已排除', rumor: true })
    } else if (isCatalystValid(entry)) {
      const meta = catalystType(entry.type)
      out.push({ branch: name, label: `催化·${meta ? meta.short : '有效'}`, rumor: false })
    }
  }
  return out
}
</script>

<template>
  <section class="section premarket">
    <header class="section-head">
      <span class="section-title">盘前主线卡</span>
      <span class="chip" :class="modeChip">{{ premarket.modeLabel }}</span>
      <span class="section-count">{{ cards.length }} 条链 · {{ premarket.tradeDateLabel }}</span>
    </header>
    <p class="section-note">
      用已收盘的 {{ premarket.tradeDateLabel }} 涨停池做链级聚类<template v-if="premarket.mode === 'preview'">，
      生成明日盘前预案；明早 9:15 后再叠加真实竞价</template><template v-else>，叠加今日竞价与东财新闻线索</template>。
      卡片只描述事实和条件，新闻未核验，不是买入信号；三关未过仍按空仓 / 观察。
    </p>

    <div class="pm-policy">
      <span class="chip chip--blue">观察层</span>
      <span>不改变严格三关结论</span>
      <span v-if="premarket.asOf" class="pm-policy-time mono">{{ premarket.asOf }}</span>
    </div>

    <article
      v-for="(c, i) in cards"
      :key="c.key"
      class="panel pm-card"
      :class="{ 'pm-card--lead': i === 0 }"
    >
      <div class="pm-head" :class="{ 'pm-head--btn': i > 0 }" @click="i > 0 && toggle(c.key)">
        <div class="pm-title">
          <b>{{ c.label }}</b>
          <span class="chip" :class="stageChip(c.stageTone)">{{ c.stageLabel }}</span>
          <span v-if="i === 0" class="chip chip--gold">最强链</span>
        </div>
        <div class="pm-head-right">
          <div class="pm-score">
            <b>{{ c.score }}</b>
            <small>种子分</small>
          </div>
          <span v-if="i > 0" class="pm-caret">{{ openKey === c.key ? '收起' : '展开' }}</span>
        </div>
      </div>

      <div v-show="i === 0 || openKey === c.key" class="pm-body">
        <div class="pm-meta">
          <span class="chip chip--dim">{{ c.memberCount }} 只成员</span>
          <span class="chip chip--dim">最高 {{ c.maxBoard }} 板</span>
          <span class="chip chip--dim">{{ c.branches.length }} 个行业</span>
          <span v-if="c.roles && c.roles.leader" class="chip chip--red">龙一 {{ c.roles.leader.name }}</span>
          <span v-if="c.roles && c.roles.companion" class="chip chip--gold">伴生 {{ c.roles.companion.name }}</span>
        </div>

        <p class="pm-stage">{{ c.stageText }}</p>

        <div v-if="c.auction && c.auction.quoted" class="pm-auction">
          <span class="chip chip--blue">有效 {{ c.auction.quoted }}/{{ c.members.length }}</span>
          <span v-if="c.auction.strong" class="chip chip--red">高开 ≥2% {{ c.auction.strong }}</span>
          <span v-if="c.auction.nearLimit" class="chip chip--red">贴板 {{ c.auction.nearLimit }}</span>
          <span v-if="c.auction.weak" class="chip chip--green">低开 ≤-2% {{ c.auction.weak }}</span>
          <span
            v-if="c.auction.core && c.auction.core.pct != null"
            class="chip"
            :class="c.auction.core.pct >= 0 ? 'chip--red' : 'chip--green'"
          >
            核心 {{ c.auction.core.name }} {{ fmtPct(c.auction.core.pct, { digits: 1 }) }}
          </span>
        </div>

        <div v-if="manualOf(c).length" class="pm-manual">
          <span class="pm-sub">已核验催化</span>
          <span
            v-for="m in manualOf(c)"
            :key="m.branch + m.label"
            class="chip"
            :class="m.rumor ? 'chip--red' : 'chip--gold'"
          >
            {{ m.branch }} · {{ m.label }}
          </span>
        </div>

        <div class="pm-news">
          <div class="pm-sub">新闻线索 <em>未核验</em></div>
          <template v-if="c.catalysts && c.catalysts.length">
            <a
              v-for="(n, ni) in c.catalysts"
              :key="ni"
              class="pm-news-row"
              :href="n.url || undefined"
              :target="n.url ? '_blank' : null"
              rel="noopener noreferrer"
            >
              <span class="pm-news-time mono">{{ n.time }}</span>
              <span class="pm-news-main">
                <b>{{ n.title }}</b>
                <small>{{ n.media || '东方财富' }}{{ n.url ? ' · 原文' : '' }}</small>
              </span>
            </a>
          </template>
          <p v-else class="pm-news-empty">暂无匹配的公开新闻线索；不以“没有新闻”推断涨跌。</p>
        </div>

        <div class="pm-sub">核心成员 <em>按板高 / 成交额</em></div>
        <div class="pm-members">
          <span
            v-for="m in c.members"
            :key="m.code"
            class="pm-member"
            :title="m.firstSealLabel || ''"
          >
            <b>{{ m.name }}</b>
            <span class="mono">{{ m.lbc }}板</span>
            <span class="mono dim">{{ fmtMoney(m.amount, { sign: false }) }}</span>
            <span
              v-if="m.pct != null"
              class="mono"
              :class="m.pct >= 0 ? 'is-up' : 'is-down'"
            >{{ fmtPct(m.pct, { digits: 1 }) }}</span>
            <span v-if="m.oneWord" class="pm-flag">一字</span>
            <StockTags :code="m.code" compact :limit="3" />
          </span>
        </div>

        <p class="pm-plan"><span>动作条件</span>{{ c.plan }}</p>
        <p v-for="(r, ri) in c.risks" :key="ri" class="pm-risk">{{ r }}</p>
      </div>
    </article>

    <div v-if="topNews.length" class="panel pm-live">
      <div class="pm-sub">盘前 7×24 快讯 <em>未核验</em></div>
      <a
        v-for="(n, ni) in topNews"
        :key="ni"
        class="pm-live-row"
        :href="n.url || undefined"
        :target="n.url ? '_blank' : null"
        rel="noopener noreferrer"
      >
        <span class="mono">{{ n.time }}</span>
        <span>{{ n.title }}</span>
      </a>
    </div>
    <p v-else-if="premarket.newsError" class="pm-source">
      新闻快讯暂不可用：{{ premarket.newsError }}；下轮刷新重试。
    </p>

    <p class="pm-source">{{ premarket.note }} 新闻源：{{ premarket.source }}。</p>
  </section>
</template>

<style scoped>
.pm-policy {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  border-radius: 8px;
  border: 1px dashed rgba(255, 255, 255, 0.09);
  background: rgba(255, 255, 255, 0.018);
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--dim);
}

.pm-policy-time {
  margin-left: auto;
  font-size: 10px;
  color: var(--muted);
}

.pm-card {
  padding: 11px 12px 12px;
  transition: border-color 0.2s ease;
}

.pm-card--lead {
  border-color: rgba(243, 199, 119, 0.22);
}

.pm-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.pm-head--btn {
  cursor: pointer;
}

.pm-title {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}

.pm-title b {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.03em;
}

.pm-head-right {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
}

.pm-score {
  display: flex;
  align-items: baseline;
  gap: 3px;
  font-family: var(--mono);
}

.pm-score b {
  font-size: 17px;
  font-weight: 600;
  color: var(--gold);
}

.pm-score small {
  font-size: 9.5px;
  color: var(--dim);
}

.pm-caret {
  font-size: 10px;
  color: var(--dim);
  letter-spacing: 0.04em;
}

.pm-body {
  margin-top: 8px;
}

.pm-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.pm-stage {
  margin: 8px 0 0;
  font-size: 11.5px;
  line-height: 1.68;
  color: var(--muted);
}

.pm-auction {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 7px;
}

.pm-sub {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin: 10px 0 5px;
  font-size: 11px;
  letter-spacing: 0.06em;
  color: var(--gold);
}

.pm-sub em {
  font-style: normal;
  font-size: 9.5px;
  letter-spacing: 0.04em;
  color: var(--dim);
}

.pm-manual {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 7px;
}

.pm-manual .pm-sub {
  margin: 0 2px 0 0;
}

.pm-news-row {
  display: flex;
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.05);
  text-decoration: none;
  color: inherit;
}

.pm-news-row:last-child {
  border-bottom: 0;
  padding-bottom: 2px;
}

.pm-news-time {
  flex: 0 0 auto;
  padding-top: 1px;
  font-size: 9.5px;
  color: var(--dim);
}

.pm-news-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.pm-news-main b {
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.55;
  color: var(--text-soft);
}

.pm-news-main small {
  font-size: 9.5px;
  color: var(--dim);
}

.pm-news-empty {
  margin: 0 0 2px;
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--dim);
}

.pm-members {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.pm-member {
  display: inline-flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 5px;
  padding: 4px 7px;
  border-radius: 7px;
  border: 1px solid rgba(255, 255, 255, 0.07);
  background: rgba(255, 255, 255, 0.022);
  font-size: 10.5px;
  color: var(--muted);
  line-height: 1.3;
  max-width: 100%;
}

.pm-member :deep(.stag) {
  flex-basis: 100%;
}

.pm-member b {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-soft);
  letter-spacing: 0.02em;
}

.pm-member .dim {
  color: var(--dim);
}

.pm-flag {
  font-size: 9px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid rgba(243, 199, 119, 0.3);
  color: var(--gold);
  line-height: 1.6;
}

.pm-plan {
  margin: 9px 0 0;
  padding: 7px 8px;
  border-left: 2px solid rgba(243, 199, 119, 0.55);
  border-radius: 0 7px 7px 0;
  background: rgba(243, 199, 119, 0.05);
  font-size: 11.5px;
  line-height: 1.65;
  color: #e6d2a8;
}

.pm-plan span {
  margin-right: 6px;
  font-size: 10px;
  letter-spacing: 0.06em;
  color: var(--gold);
}

.pm-risk {
  margin: 4px 0 0;
  font-size: 11px;
  line-height: 1.6;
  color: #d9a58f;
}

.pm-live {
  padding: 10px 12px;
}

.pm-live .pm-sub {
  margin-top: 0;
}

.pm-live-row {
  display: flex;
  gap: 8px;
  padding: 4px 0;
  font-size: 11px;
  line-height: 1.55;
  color: var(--muted);
  text-decoration: none;
}

.pm-live-row .mono {
  flex: 0 0 38px;
  font-size: 9.5px;
  color: var(--dim);
}

.pm-source {
  margin: 0 2px;
  font-size: 10px;
  line-height: 1.6;
  color: var(--dim);
}

@media (max-width: 360px) {
  .pm-title b {
    font-size: 14px;
  }

  .pm-member {
    padding: 4px 6px;
  }
}

/* PC：主线卡两列排布（只有 1 条链时自动占满整行） */
@media (min-width: 1024px) {
  .premarket {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(420px, 1fr));
    gap: 12px 14px;
    align-items: start;
  }

  .premarket > .section-head,
  .premarket > .section-note,
  .premarket > .pm-policy,
  .premarket > .pm-live,
  .premarket > .pm-source {
    grid-column: 1 / -1;
  }

  /* 成员标签在宽屏下均分多列，避免窄列堆叠 */
  .pm-members {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
    gap: 6px;
    align-items: start;
  }

  .pm-member {
    max-width: none;
  }
}
</style>
