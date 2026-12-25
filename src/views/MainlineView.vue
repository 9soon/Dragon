<script setup>
import { computed, ref } from 'vue'
import GateBanner from '../components/GateBanner.vue'
import MarketIndex from '../components/MarketIndex.vue'
import MarketMood from '../components/MarketMood.vue'
import DabanEntry from '../components/DabanEntry.vue'
import AuctionBrief from '../components/AuctionBrief.vue'
import SectorCard from '../components/SectorCard.vue'
import MiniTrend from '../components/MiniTrend.vue'
import StockTags from '../components/StockTags.vue'
import { useCatalysts } from '../lib/catalysts'
import { overnightSalient } from '../lib/highlight'

const props = defineProps({
  dashboard: { type: Object, required: true },
  indexQuote: { type: Object, default: null }
})

const emit = defineEmits(['open-edge', 'open-daban'])

const overnight = computed(() => props.dashboard.overnightBrief || null)
const overnightRecs = computed(() => (overnight.value && overnight.value.recommendations) || [])
const overnightPrep = computed(() => (overnight.value && overnight.value.preparation) || [])
const overnightShown = computed(() =>
  overnightRecs.value.length ? overnightRecs.value : overnightPrep.value
)
const overnightStrict = computed(() => overnightRecs.value.length > 0)
const overnightVetoed = computed(
  () => (overnight.value && overnight.value.triggerVetoed) || []
)
const overnightVetoText = computed(() =>
  overnightVetoed.value
    .map((v) => {
      const wr = v.winRate == null ? '--' : `${v.winRate}%`
      const ret = v.avgRet == null ? '--' : `${v.avgRet > 0 ? '+' : ''}${v.avgRet}%`
      return `${v.name}（${v.profile} · 触发 ${v.triggers} 次 · 胜率 ${wr} · 开→收 ${ret}）`
    })
    .join('、')
)

function triggerChipClass(item) {
  if (item && item.triggerVeto) return 'chip--red'
  const v = item && item.triggerCheck && item.triggerCheck.verdict
  if (v === 'positive') return 'chip--green'
  if (v === 'negative') return 'chip--red'
  if (v === 'thin') return 'chip--warn'
  return 'chip--dim'
}
const overnightTimeLabel = computed(() => {
  const key = overnight.value && overnight.value.mode ? overnight.value.mode.key : ''
  if (key === 'final') return '推荐'
  if (key === 'preview') return '预演'
  return '记录'
})

const sectors = computed(() => props.dashboard.sectors || {})
const marketIndex = computed(
  () => props.indexQuote || (props.dashboard.indices && props.dashboard.indices[0]) || null
)
const mainCandidates = computed(() => sectors.value.mainCandidates || [])
const newThemes = computed(() => sectors.value.newThemes || [])
const fading = computed(() => sectors.value.fading || [])
const counts = computed(() => sectors.value.counts || {})
const { verifiedCount } = useCatalysts()

const showRest = ref(false)
const showThemes = ref(false)

const mainline = computed(() => props.dashboard.mainline || null)
const mlClusters = computed(() => (mainline.value && mainline.value.clusters) || [])
const mlLead = computed(() => mlClusters.value[0] || null)
const mlRest = computed(() => mlClusters.value.slice(1))
const mlSeeds = computed(() => (mainline.value && mainline.value.sectorSeeds) || [])
const mlHistory = computed(() => (mainline.value && mainline.value.previousMainlines) || [])
const mlBase = computed(() => (mainline.value && mainline.value.baseRates) || null)
const showMlRest = ref(false)

function mlToneClass(tone) {
  if (tone === 'hot') return 'chip--red'
  if (tone === 'gold') return 'chip--gold'
  if (tone === 'risk') return 'chip--warn'
  return 'chip--dim'
}

function trajMax(cluster) {
  return Math.max(1, ...(cluster.trajectory || []).map((x) => x.count))
}

function trajHeight(cluster, count) {
  const max = trajMax(cluster)
  return Math.max(3, Math.round((count / max) * 36))
}

function roleRows(cluster) {
  if (!cluster || !cluster.roles) return []
  const r = cluster.roles
  const rows = []
  if (r.leader) rows.push({ key: 'leader', label: '龙一', item: r.leader, tone: 'red' })
  if (r.companion) rows.push({ key: 'companion', label: '伴生', item: r.companion, tone: 'gold' })
  for (const x of r.catchup || []) {
    rows.push({ key: `catchup-${x.code}`, label: '补涨', item: x, tone: 'blue' })
  }
  return rows
}

function strengthOf(sector) {
  if (sector.gatesPassed != null) return sector.gatesPassed
  return (sector.checks || []).filter((c) => c.pass && !c.proxy).length
}

function byStrength(a, b) {
  return (
    strengthOf(b) - strengthOf(a) ||
    Number(b.dataReady) - Number(a.dataReady) ||
    (b.maxBoard || 0) - (a.maxBoard || 0) ||
    (b.heat || 0) - (a.heat || 0) ||
    (b.todayCount || 0) - (a.todayCount || 0)
  )
}

const rankedCandidates = computed(() => mainCandidates.value.slice().sort(byStrength))
const leadCandidate = computed(() => rankedCandidates.value[0] || null)
const restCandidates = computed(() => rankedCandidates.value.slice(1))
const rankedThemes = computed(() =>
  newThemes.value
    .slice()
    .sort((a, b) => (b.heat || 0) - (a.heat || 0) || (b.todayCount || 0) - (a.todayCount || 0))
)
</script>

<template>
  <div class="view mainline-view">
    <!-- PC 双栏：主栏（决策 / 指数 / 竞价 / 隔夜 / 种子雷达）+ 侧栏（情绪 / 打板入口 / 主线候选 / 题材 / 口径）。
         手机端 .ml-col 为 display:contents，靠 .ml-oN 的 order 还原原来的单列顺序。 -->
    <div class="ml-col ml-col--main">
      <GateBanner class="ml-o1" :gate="dashboard.gate" :sentiment="dashboard.sentiment" />

      <MarketIndex
        class="ml-o2"
        :quote="marketIndex"
        :live="!!(dashboard.market && dashboard.market.live)"
      />

      <AuctionBrief
        class="ml-o5"
        :market-key="(dashboard.market && dashboard.market.key) || 'closed'"
        @open-edge="emit('open-edge')"
      />

    <section v-if="overnight" class="section ml-o6">
      <header class="section-head">
        <span class="section-title">明日隔夜单</span>
        <span
          class="chip"
          :class="overnightStrict ? 'chip--green' : 'chip--gold'"
        >{{ overnight.statusLabel }}</span>
        <button class="head-link" @click="emit('open-edge')">隔夜计划 ›</button>
      </header>
      <p class="section-note">{{ overnight.reason }}</p>

      <div class="panel overnight-panel">
        <div class="overnight-summary">
          <div class="os-item">
            <b>{{ overnight.dataReady || 0 }}</b>
            <small>三关板块</small>
          </div>
          <div class="os-item">
            <b :class="overnightRecs.length ? 'is-up' : 'is-dim'">{{ overnightRecs.length }}</b>
            <small>严格候选</small>
          </div>
          <div class="os-item">
            <b>{{ overnightPrep.length }}</b>
            <small>准备池</small>
          </div>
          <div class="os-item">
            <b :class="overnight.mode && overnight.mode.key === 'final' ? 'is-up' : 'is-dim'">
              {{ (overnight.mode && overnight.mode.label) || '--' }}
            </b>
            <small>时段</small>
          </div>
        </div>

        <p v-if="!overnightStrict && overnightPrep.length" class="overnight-caution">
          今日没有同时满足三关、情绪、画像与封板质量的严格候选。以下为准备池最强 2 板以上连板核心，只观察、不挂单；点「隔夜计划」看完整条件与风险。
        </p>
        <p v-if="overnightVetoed.length" class="overnight-caution">
          触发带负期望已移出三强 / 准备池：{{ overnightVetoText }}。今日一字 / 秒板同样不进三强与准备池。
        </p>

        <div v-if="overnightShown.length" class="overnight-list">
          <div
            v-for="item in overnightShown"
            :key="item.code"
            class="overnight-row"
            :class="{ 'is-strict': item.acceptable }"
          >
            <div class="or-head">
              <div class="or-name">
                <b>{{ item.name }}</b>
                <span class="mono dim">{{ item.code }}</span>
                <span
                  v-if="item.recommendTime"
                  class="time-pill"
                  :class="{ 'time-pill--hot': item.acceptable }"
                >{{ overnightTimeLabel }} {{ item.recommendTime }}</span>
              </div>
              <div class="or-score">
                <b>{{ item.prepScore != null ? item.prepScore : item.score }}</b>
                <small>{{ item.prepScore != null ? '准备分' : '评分' }}</small>
              </div>
            </div>
            <StockTags :code="item.code" compact :limit="4" />
            <div class="or-meta">
              <span class="chip" :class="item.acceptable ? 'chip--red' : 'chip--gold'">
                {{ item.acceptable ? '强势推荐' : '预备 · 观察' }}
              </span>
              <span class="chip chip--dim">{{ item.sector || '未分类' }}</span>
              <span class="chip chip--gold">{{ item.lbc }} 板</span>
              <span v-if="item.weakLabel" class="chip chip--blue">{{ item.weakLabel }}</span>
              <span
                v-if="item.coreLabel"
                class="chip"
                :class="item.coreLabel === '核心先锋' ? 'chip--red' : 'chip--dim'"
              >{{ item.coreLabel }}</span>
              <span
                v-if="item.nodeLabel"
                class="chip"
                :class="item.nodeTone === 'hot' ? 'chip--red' : item.nodeTone === 'risk' ? 'chip--warn' : 'chip--dim'"
              >{{ item.nodeLabel }} {{ item.nodeScore }}</span>
              <span
                v-if="item.triggerCheck"
                class="chip"
                :class="triggerChipClass(item)"
              >{{ item.triggerProfile }} · {{ item.triggerCheck.verdictLabel }}</span>
            </div>
            <div class="or-trend">
              <MiniTrend :code="item.code" :height="44" />
            </div>
            <div class="or-price">
              <span>收盘 <b class="mono">{{ item.close == null ? '--' : item.close }}</b></span>
              <span>涨停价 <b class="mono gold">{{ item.limitUp == null ? '--' : item.limitUp }}</b></span>
              <span class="dim">{{ item.boardRule }}</span>
            </div>
            <div
              v-if="overnightSalient(item)"
              class="salient-box"
              :class="{ 'salient-box--hot': item.acceptable }"
            >
              <span class="salient-tag">显著点</span>
              <span class="salient-text">{{ overnightSalient(item) }}</span>
            </div>
            <p v-if="item.why && item.why.length" class="or-why">{{ item.why[0] }}</p>
            <p v-if="item.nodeWhy" class="or-node">
              节点 {{ item.nodeLabel }} {{ item.nodeScore }} · {{ item.nodeWhy }} · 情绪适配
              {{ item.sentimentFit }} / 高度 {{ item.heightFit }} / 市值 {{ item.capFit }}
            </p>
            <p v-if="item.coreWhy" class="or-core">{{ item.coreWhy }}</p>
            <p v-if="item.risks && item.risks.length" class="or-risk">风险：{{ item.risks[0] }}</p>
          </div>
        </div>

        <p v-else class="overnight-caution">
          隔夜摘要生成中或当前数据不足；没有证据时不生成候选。
        </p>

        <div class="overnight-foot">
          严格候选 = 三关通过 + 情绪修复/主升 + 画像 ≥55 + 隔夜评分 ≥65 + 2–5 板 + 昨日无炸板 + 节点 ≥50。
          今日一字 / 秒板与触发带负期望画像不进三强与准备池。准备池只收 2 板以上：基因 30% / 基础 14% / 热度 10% / 弱转强 8% / 情绪 10% / 节点 12% / 连板高度 10% / 流通市值 6%，
          再扣炸板、过热换手、容量中军与薄封；节点与情绪是排序因子，不是胜率保证。
        </div>
      </div>
    </section>

    <section v-if="mainline && mlClusters.length" class="section ml-o7">
      <header class="section-head">
        <span class="section-title">主线种子雷达</span>
        <span class="chip chip--blue">独立观察层</span>
        <span class="section-count">{{ mlClusters.length }} 条链 · 按种子分排序</span>
      </header>
      <p class="section-note">
        把东财行业按产业链聚类，避免 IT服务、软件、通信设备拆开后谁都不像主线。只看链级涨停广度与高度：
        新种子是前面冷、今天首次 ≥3 家；主线回流是高潮洗盘后重新放量。它是观察层，不是买入信号，也不改三关结论。
      </p>

      <article v-if="mlLead" class="panel ml-card">
        <div class="ml-head">
          <div class="ml-title">
            <b>{{ mlLead.label }}</b>
            <span class="chip" :class="mlToneClass(mlLead.stageTone)">{{ mlLead.stageLabel }}</span>
            <span v-if="mainline.provisional" class="chip chip--gold">盘中未定稿</span>
          </div>
          <div class="ml-score">
            <b>{{ mlLead.score }}</b>
            <small>种子分</small>
          </div>
        </div>
        <div class="ml-meta">
          今 {{ mlLead.todayCount }} 家 · 昨 {{ mlLead.prevCount }} 家 · 近 5 日高潮 {{ mlLead.peakBefore }} 家 ·
          最高 {{ mlLead.maxBoard }} 板 · 覆盖 {{ mlLead.branches.length }} 个行业
        </div>

        <div class="ml-traj">
          <div v-for="p in mlLead.trajectory" :key="p.date" class="ml-bar">
            <em>{{ p.count }}</em>
            <span
              class="ml-bar-fill"
              :class="{ 'is-today': p.date === mainline.tradeDate }"
              :style="{ height: trajHeight(mlLead, p.count) + 'px' }"
            ></span>
            <small>{{ p.label }}</small>
          </div>
        </div>

        <div class="ml-branches">
          <span v-for="b in mlLead.branches" :key="b.name" class="chip chip--dim ml-branch">
            {{ b.name }} {{ b.count }}家 · {{ b.maxBoard }}板
          </span>
        </div>

        <div class="ml-roles">
          <div v-for="row in roleRows(mlLead)" :key="row.key" class="ml-role">
            <span class="chip" :class="'chip--' + row.tone">{{ row.label }}</span>
            <div class="ml-role-main">
              <div class="ml-role-name">
                <b>{{ row.item.name }}</b>
                <span class="mono dim">{{ row.item.code }}</span>
                <span v-if="!row.item.buyable" class="chip chip--warn">买不到</span>
              </div>
              <div class="ml-role-meta">{{ row.item.reason }}</div>
              <StockTags :code="row.item.code" compact :limit="3" />
              <div v-if="row.item.risks && row.item.risks.length" class="ml-role-risk">
                {{ row.item.risks[0] }}
              </div>
            </div>
          </div>
          <p v-if="!roleRows(mlLead).length" class="ml-empty">
            今天这条链没有可参与核心，只有高度 / 秒板可看。
          </p>
        </div>

        <div
          v-if="mlLead.roles && (mlLead.roles.space.length || mlLead.roles.fastSeals.length)"
          class="ml-watch"
        >
          <span class="ml-watch-label">高度 / 秒板</span>
          <span v-for="x in mlLead.roles.space" :key="'s' + x.code" class="chip chip--dim">
            高度 {{ x.name }} {{ x.lbc }}板{{ x.oneWord ? ' · 一字' : '' }}{{ x.blowCount >= 3 ? ' · ' + x.blowCount + '炸' : '' }}
            <StockTags :code="x.code" inline compact :limit="1" />
          </span>
          <span v-for="x in mlLead.roles.fastSeals" :key="'f' + x.code" class="chip chip--dim">
            秒板 {{ x.name }} · 封比 {{ x.sealRatio == null ? '--' : x.sealRatio }}%
            <StockTags :code="x.code" inline compact :limit="1" />
          </span>
        </div>

        <p v-for="(e, i) in mlLead.evidence" :key="'e' + i" class="ml-evidence">{{ e }}</p>
        <p v-for="(r, i) in mlLead.risks" :key="'r' + i" class="ml-risk">{{ r }}</p>
        <p class="ml-base-line">{{ mlLead.baseRateLine }}</p>
      </article>

      <div v-if="mlRest.length" class="panel more-panel ml-more">
        <div v-for="(c, i) in mlRest" :key="c.key" class="more-row">
          <span class="more-rank">{{ String(i + 2).padStart(2, '0') }}</span>
          <div class="more-main">
            <div class="more-title">
              <b>{{ c.label }}</b>
              <span class="chip" :class="mlToneClass(c.stageTone)">{{ c.stageLabel }}</span>
            </div>
            <div class="more-meta">
              今 {{ c.todayCount }} 家 · 昨 {{ c.prevCount }} 家 · 最高 {{ c.maxBoard }} 板
              <template v-if="c.roles && c.roles.leader"> · 龙一 {{ c.roles.leader.name }}</template>
            </div>
          </div>
          <div class="more-heat">
            <b>{{ c.score }}</b>
            <small>种子分</small>
          </div>
        </div>
        <button class="more-toggle" @click="showMlRest = !showMlRest">
          {{ showMlRest ? '收起其余链' : `展开其余 ${mlRest.length} 条链` }}
        </button>
      </div>

      <div v-if="showMlRest" class="ml-more-cards">
        <article v-for="c in mlRest" :key="c.key" class="panel ml-card">
          <div class="ml-head">
            <div class="ml-title">
              <b>{{ c.label }}</b>
              <span class="chip" :class="mlToneClass(c.stageTone)">{{ c.stageLabel }}</span>
            </div>
            <div class="ml-score">
              <b>{{ c.score }}</b>
              <small>种子分</small>
            </div>
          </div>
          <div class="ml-meta">
            今 {{ c.todayCount }} 家 · 昨 {{ c.prevCount }} 家 · 近 5 日高潮 {{ c.peakBefore }} 家 ·
            最高 {{ c.maxBoard }} 板
          </div>
          <div class="ml-roles">
            <div v-for="row in roleRows(c)" :key="row.key" class="ml-role">
              <span class="chip" :class="'chip--' + row.tone">{{ row.label }}</span>
              <div class="ml-role-main">
                <div class="ml-role-name">
                  <b>{{ row.item.name }}</b>
                  <span class="mono dim">{{ row.item.code }}</span>
                  <span v-if="!row.item.buyable" class="chip chip--warn">买不到</span>
                </div>
                <div class="ml-role-meta">{{ row.item.reason }}</div>
                <StockTags :code="row.item.code" compact :limit="3" />
              </div>
            </div>
            <p v-if="!roleRows(c).length" class="ml-empty">没有可参与核心，只有高度 / 秒板。</p>
          </div>
          <p v-for="(r, i) in c.risks" :key="'r' + i" class="ml-risk">{{ r }}</p>
          <p class="ml-base-line">{{ c.baseRateLine }}</p>
        </article>
      </div>

      <div v-if="mlHistory.length" class="panel panel-pad ml-history">
        <div class="ml-sub-head">以往主线峰值（近 20 日）</div>
        <div v-for="h in mlHistory" :key="h.key" class="ml-history-row">
          <span class="mono dim">{{ h.dateLabel }}</span>
          <b>{{ h.label }}</b>
          <span class="mono">{{ h.peak }} 家</span>
          <span class="dim">最高 {{ h.maxBoard }} 板</span>
        </div>
      </div>

      <div v-if="mlBase" class="panel panel-pad ml-base-panel">
        <div class="ml-sub-head">历史同类阶段 · 次日广度维持率</div>
        <div class="ml-base-grid">
          <div class="ml-base-item">
            <b>{{ mlBase.seed.keptRate == null ? '--' : mlBase.seed.keptRate + '%' }}</b>
            <small>新种子 · {{ mlBase.seed.samples }} 样本</small>
          </div>
          <div class="ml-base-item">
            <b class="is-up">{{ mlBase.revival.keptRate == null ? '--' : mlBase.revival.keptRate + '%' }}</b>
            <small>回流 · {{ mlBase.revival.samples }} 样本</small>
          </div>
          <div class="ml-base-item">
            <b>{{ mlBase.main.keptRate == null ? '--' : mlBase.main.keptRate + '%' }}</b>
            <small>主升 · {{ mlBase.main.samples }} 样本</small>
          </div>
        </div>
        <p class="ml-base-note">
          “维持”= 次日该链涨停家数 ≥ 今日 60% 且 ≥2 家。样本来自本机近 {{ mlBase.window }}
          个交易日涨停池，统计的是链级广度，不是个股胜率；样本少、行情窗口强时只当方向。
        </p>
      </div>

      <div v-if="mlSeeds.length" class="panel more-panel ml-seeds">
        <div class="ml-sub-head">单行业种子（聚类前）</div>
        <div v-for="s in mlSeeds" :key="s.name" class="ml-seed-row">
          <b>{{ s.name }}</b>
          <span class="chip" :class="mlToneClass(s.stageTone)">{{ s.stageLabel }}</span>
          <span class="ml-seed-meta">
            {{ s.todayCount }} 家 · 最高 {{ s.maxBoard }} 板 · 热度 {{ s.heat == null ? '--' : s.heat }}
          </span>
          <span class="mono">{{ s.score }}</span>
        </div>
      </div>

      <p class="ml-foot">
        链 = 东财行业聚类，不等于官方概念板块，无法核验「华为含量」；龙一剔除一字 / 秒板与高炸板薄封，
        补涨需要次日竞价确认。雷达只做观察，三关未过时仍按空仓处理。
      </p>
    </section>
    </div>

    <div class="ml-col ml-col--rail">
      <MarketMood class="ml-o3" :sentiment="dashboard.sentiment" />

      <DabanEntry
        class="ml-o4"
        :market-key="(dashboard.market && dashboard.market.key) || 'closed'"
        @open-daban="emit('open-daban', $event)"
      />

      <section class="section ml-o8">
      <header class="section-head">
        <span class="section-title">主线候选</span>
        <span class="section-count">{{ rankedCandidates.length }} 个 · 按强度排序</span>
        <span v-if="verifiedCount" class="chip chip--green" style="margin-left: auto">已核验催化 {{ verifiedCount }}</span>
      </header>
      <p class="section-note">
        排序依次看：三关通过数 → 连板身位（最高板，高者压一头）→ 热度。强度第一的单独置顶，其余方向收起；三关未全过只做观察。
      </p>

      <div v-if="!rankedCandidates.length" class="empty-view">
        <div class="glyph">空</div>
        <b>没有板块通过连续性门槛</b>
        <p>今天只有孤立热点，没有形成“昨天在、今天还在”的板块效应。按口诀：无主线，空仓等待。</p>
      </div>

      <SectorCard
        v-if="leadCandidate"
        :sector="leadCandidate"
        :display-rank="1"
        strongest
      />

      <div v-if="restCandidates.length" class="panel more-panel">
        <div
          v-for="(sector, i) in restCandidates"
          :key="sector.key"
          class="more-row"
        >
          <span class="more-rank">{{ String(i + 2).padStart(2, '0') }}</span>
          <div class="more-main">
            <div class="more-title">
              <b>{{ sector.name }}</b>
              <span class="chip chip--dim">过 {{ strengthOf(sector) }}/3 关</span>
            </div>
            <div class="more-meta">
              今 {{ sector.todayCount }} 家 · 昨 {{ sector.prevCount }} 家 · 最高 {{ sector.maxBoard }} 板
              <template v-if="sector.missing && sector.missing.length">
                · 差 {{ sector.missing.slice(0, 2).join('、') }}{{ sector.missing.length > 2 ? '等' : '' }}
              </template>
            </div>
          </div>
          <div class="more-heat">
            <b>{{ sector.heat }}</b>
            <small>热度</small>
          </div>
        </div>
        <button class="more-toggle" @click="showRest = !showRest">
          {{ showRest ? '收起完整卡片' : `展开其余 ${restCandidates.length} 个完整卡片` }}
        </button>
      </div>

      <div v-if="showRest" class="more-cards">
        <SectorCard
          v-for="(sector, i) in restCandidates"
          :key="sector.key"
          :sector="sector"
          :display-rank="i + 2"
        />
      </div>
    </section>

    <section v-if="newThemes.length" class="section ml-o9">
      <header class="section-head">
        <span class="section-title">新起题材</span>
        <span class="section-count">{{ rankedThemes.length }} 个 · 仅观察</span>
      </header>
      <p class="section-note">
        今日首次形成 2 家以上涨停，但昨日没有板块基础。先记录，等第二个交易日确认持续性，不参与第一天的一致。
      </p>

      <div class="panel more-panel">
        <div
          v-for="(sector, i) in rankedThemes"
          :key="sector.key"
          class="more-row"
        >
          <span class="more-rank">{{ String(i + 1).padStart(2, '0') }}</span>
          <div class="more-main">
            <div class="more-title">
              <b>{{ sector.name }}</b>
              <span class="chip chip--blue">首日</span>
            </div>
            <div class="more-meta">
              今 {{ sector.todayCount }} 家 · 最高 {{ sector.maxBoard }} 板 · 昨 {{ sector.prevCount }} 家
            </div>
          </div>
          <div class="more-heat">
            <b>{{ sector.heat }}</b>
            <small>热度</small>
          </div>
        </div>
        <button class="more-toggle" @click="showThemes = !showThemes">
          {{ showThemes ? '收起完整卡片' : `展开 ${rankedThemes.length} 个完整卡片` }}
        </button>
      </div>

      <div v-if="showThemes" class="more-cards">
        <SectorCard
          v-for="sector in rankedThemes"
          :key="sector.key"
          :sector="sector"
          :show-rank="false"
        />
      </div>
    </section>

    <section v-if="fading.length" class="section ml-o10">
      <header class="section-head">
        <span class="section-title">退潮 / 掉队</span>
        <span class="section-count">{{ fading.length }} 个方向</span>
      </header>
      <div class="panel panel-pad fading-list">
        <div v-for="item in fading" :key="item.name" class="fading-row">
          <div class="fading-name">
            <b>{{ item.name }}</b>
            <span class="dim">龙头 {{ item.leader || '--' }}</span>
          </div>
          <div class="fading-count">
            <span class="mono">{{ item.prevCount }}</span>
            <span class="dim">→</span>
            <span class="mono" :class="item.todayCount ? 'is-up' : 'is-down'">{{ item.todayCount }}</span>
            <small>家</small>
          </div>
          <span class="chip chip--dim">昨日 {{ item.maxBoardPrev }} 板</span>
        </div>
      </div>
    </section>

    <section class="section ml-o11">
      <header class="section-head">
        <span class="section-title">三关口径</span>
        <span class="section-count">任一不过 · 不构成主线</span>
      </header>
      <div class="panel panel-pad criteria">
        <div class="criterion">
          <span class="no">01</span>
          <div>
            <b>连续性</b>
            <p>今日与昨日涨停家数均 ≥ 2，且家数排名进入前列。冷门一日游在这里被过滤。</p>
          </div>
        </div>
        <div class="criterion">
          <span class="no">02</span>
          <div>
            <b>梯队完整</b>
            <p>同时存在高位连板、中位二板、低位首板。只有一只票孤零零上涨，不算板块效应。</p>
          </div>
        </div>
        <div class="criterion">
          <span class="no">03</span>
          <div>
            <b>资金承接（4 项证据）</b>
            <p>
              ① 主力资金：今、昨两日真实净流入；② 量能：同股成交额不低于昨日 75%；
              ③ 封单：涨停股封单 / 流通 ≥ 0.5%；④ 溢价 / 晋级：昨日涨停股今日平均溢价为正且晋级率 ≥30%。
              至少 3 项成立且主力资金不硬性转负才通过，不再只看一条资金线。
            </p>
          </div>
        </div>
        <div class="criteria-foot">
          当前共扫描 {{ counts.sectors || 0 }} 个涨停板块，三关通过
          {{ counts.dataReady || 0 }} 个。数据口径与限制见「战法」页。
        </div>
      </div>
    </section>
    </div>
  </div>
</template>

<style scoped>
.head-link {
  margin-left: auto;
  padding: 4px 2px;
  border: 0;
  background: transparent;
  color: var(--gold);
  font-size: 12px;
  letter-spacing: 0.04em;
  cursor: pointer;
}

.head-link:active {
  opacity: 0.6;
}

.overnight-panel {
  padding: 11px 12px 10px;
}

.overnight-summary {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 6px;
  padding-bottom: 9px;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.07);
}

.os-item {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1px;
}

.os-item b {
  font-family: var(--mono);
  font-size: 15px;
  font-weight: 600;
  color: var(--text-soft);
  text-align: center;
  line-height: 1.25;
}

.os-item small {
  font-size: 10px;
  color: var(--dim);
  letter-spacing: 0.05em;
}

.is-dim {
  color: var(--dim) !important;
}

.overnight-caution {
  margin: 9px 0 0;
  padding: 7px 8px;
  border-radius: 8px;
  border: 1px solid rgba(255, 180, 94, 0.18);
  background: rgba(255, 180, 94, 0.055);
  font-size: 11.5px;
  line-height: 1.65;
  color: #e8c898;
}

.overnight-list {
  display: flex;
  flex-direction: column;
}

.overnight-row {
  padding: 10px 0 9px;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.055);
}

.overnight-row.is-strict {
  margin: 0 -8px;
  padding: 10px 8px 9px;
  border-radius: 11px;
  border: 1px solid rgba(255, 84, 96, 0.34);
  border-bottom: 1px solid rgba(255, 84, 96, 0.34);
  background:
    radial-gradient(110% 130% at 100% 0%, rgba(255, 84, 96, 0.1), transparent 62%),
    rgba(255, 255, 255, 0.02);
  box-shadow: inset 3px 0 0 rgba(255, 84, 96, 0.55);
}

.overnight-row .salient-box {
  margin-top: 7px;
}

.overnight-row:not(.is-strict):last-child {
  border-bottom: 0;
}

.or-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.or-name {
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex-wrap: wrap;
}

.or-name b {
  font-size: 14.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
}

.or-name .mono {
  font-size: 11px;
}

.or-score {
  flex: 0 0 auto;
  display: flex;
  align-items: baseline;
  gap: 3px;
  font-family: var(--mono);
}

.or-score b {
  font-size: 17px;
  font-weight: 600;
  color: var(--gold);
}

.or-score small {
  font-size: 9.5px;
  color: var(--dim);
}

.or-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 5px;
}

.or-trend {
  margin-top: 6px;
  display: flex;
}

.or-price {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 10px;
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--muted);
}

.or-price .mono {
  font-size: 12.5px;
}

.or-price .gold {
  color: var(--gold);
}

.or-why,
.or-node,
.or-core,
.or-risk {
  margin: 5px 0 0;
  font-size: 11.5px;
  line-height: 1.65;
}

.or-why {
  color: var(--muted);
}

.or-node {
  color: #b9a06e;
}

.or-core {
  color: var(--gold);
}

.or-risk {
  color: #d9a58f;
}

.overnight-foot {
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px dashed rgba(255, 255, 255, 0.07);
  font-size: 10.5px;
  line-height: 1.65;
  color: var(--dim);
}

.more-panel {
  padding: 4px 12px 10px;
}

.more-row {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 0;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.055);
}

.more-rank {
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: 6px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.03);
  font-family: var(--mono);
  font-size: 11px;
  color: var(--muted);
}

.more-main {
  min-width: 0;
  flex: 1;
}

.more-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13.5px;
  line-height: 1.4;
}

.more-title b {
  font-weight: 600;
  letter-spacing: 0.03em;
}

.more-meta {
  margin-top: 2px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--dim);
}

.more-heat {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  font-family: var(--mono);
}

.more-heat b {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--text-soft);
}

.more-heat small {
  font-size: 9.5px;
  letter-spacing: 0.1em;
  color: var(--dim);
}

.more-toggle {
  width: 100%;
  height: 31px;
  margin-top: 8px;
  border-radius: 8px;
  border: 1px dashed rgba(255, 255, 255, 0.11);
  background: rgba(255, 255, 255, 0.02);
  color: var(--muted);
  font-size: 12px;
  letter-spacing: 0.05em;
  cursor: pointer;
  transition: 0.2s ease;
}

.more-toggle:hover {
  color: var(--text-soft);
  border-color: var(--gold-line);
}

.more-cards {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 10px;
}

.fading-list {
  padding: 8px 12px;
}

.fading-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.055);
}

.fading-row:last-child {
  border-bottom: 0;
}

.fading-name {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.fading-name b {
  font-size: 13.5px;
  font-weight: 600;
}

.fading-name span {
  font-size: 11px;
}

.fading-count {
  display: flex;
  align-items: baseline;
  gap: 3px;
  font-family: var(--mono);
  font-size: 13.5px;
}

.fading-count small {
  font-size: 10px;
  color: var(--dim);
}

.criteria {
  display: flex;
  flex-direction: column;
  gap: 11px;
}

.criterion {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}

.criterion .no {
  flex: 0 0 auto;
  width: 24px;
  height: 24px;
  display: grid;
  place-items: center;
  border-radius: 7px;
  border: 1px solid var(--gold-line);
  background: var(--gold-soft);
  color: var(--gold);
  font-family: var(--mono);
  font-size: 11px;
}

.criterion b {
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
}

.criterion p {
  margin: 2px 0 0;
  font-size: 12px;
  line-height: 1.7;
  color: var(--muted);
}

.criteria-foot {
  padding-top: 9px;
  border-top: 1px dashed rgba(255, 255, 255, 0.07);
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--dim);
}

.ml-card {
  padding: 12px;
}

.ml-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.ml-title {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}

.ml-title b {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: 0.03em;
}

.ml-score {
  flex: 0 0 auto;
  display: flex;
  align-items: baseline;
  gap: 3px;
  font-family: var(--mono);
}

.ml-score b {
  font-size: 18px;
  font-weight: 600;
  color: var(--gold);
}

.ml-score small {
  font-size: 9.5px;
  color: var(--dim);
}

.ml-meta {
  margin-top: 6px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--muted);
}

.ml-traj {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  margin: 10px 0 2px;
  padding: 8px 6px 0;
  border-bottom: 1px solid rgba(255, 255, 255, 0.06);
}

.ml-bar {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
}

.ml-bar em {
  font-style: normal;
  font-family: var(--mono);
  font-size: 10px;
  line-height: 1;
  color: var(--muted);
}

.ml-bar-fill {
  width: 100%;
  max-width: 26px;
  border-radius: 4px 4px 0 0;
  background: linear-gradient(180deg, rgba(255, 180, 94, 0.55), rgba(255, 180, 94, 0.16));
}

.ml-bar-fill.is-today {
  background: linear-gradient(180deg, var(--gold), rgba(255, 180, 94, 0.35));
  box-shadow: 0 0 10px rgba(255, 180, 94, 0.25);
}

.ml-bar small {
  font-size: 9.5px;
  color: var(--dim);
  letter-spacing: 0.02em;
}

.ml-branches {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 8px;
}

.ml-branch {
  font-size: 10.5px;
}

.ml-roles {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px dashed rgba(255, 255, 255, 0.07);
}

.ml-role {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.ml-role-main {
  min-width: 0;
}

.ml-role-name {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 13.5px;
}

.ml-role-name b {
  font-weight: 600;
  letter-spacing: 0.02em;
}

.ml-role-meta {
  margin-top: 2px;
  font-size: 11px;
  line-height: 1.55;
  color: var(--muted);
}

.ml-role-risk {
  margin-top: 2px;
  font-size: 10.5px;
  line-height: 1.5;
  color: #d9a58f;
}

.ml-empty {
  margin: 0;
  font-size: 11.5px;
  color: var(--dim);
}

.ml-watch {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  margin-top: 9px;
}

.ml-watch-label {
  font-size: 10.5px;
  color: var(--dim);
  letter-spacing: 0.08em;
}

.ml-evidence {
  margin: 8px 0 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--muted);
}

.ml-risk {
  margin: 4px 0 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: #d9a58f;
}

.ml-base-line {
  margin: 7px 0 0;
  padding-top: 7px;
  border-top: 1px dashed rgba(255, 255, 255, 0.07);
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--dim);
}

.ml-more {
  margin-top: 10px;
}

.ml-more-cards {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 10px;
}

.ml-history {
  margin-top: 10px;
}

.ml-sub-head {
  margin-bottom: 6px;
  font-size: 11.5px;
  letter-spacing: 0.06em;
  color: var(--gold);
}

.ml-history-row {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 5px 0;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.05);
  font-size: 11.5px;
}

.ml-history-row:last-child {
  border-bottom: 0;
}

.ml-history-row b {
  font-size: 12.5px;
  font-weight: 600;
}

.ml-history-row .mono {
  margin-left: auto;
}

.ml-base-panel {
  margin-top: 10px;
}

.ml-base-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
}

.ml-base-item {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 1px;
  padding: 6px 0;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.02);
}

.ml-base-item b {
  font-family: var(--mono);
  font-size: 15px;
  font-weight: 600;
  color: var(--text-soft);
}

.ml-base-item small {
  font-size: 9.5px;
  color: var(--dim);
}

.ml-base-note {
  margin: 8px 0 0;
  font-size: 10.5px;
  line-height: 1.6;
  color: var(--dim);
}

.ml-seeds {
  margin-top: 10px;
}

.ml-seed-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 0;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.05);
  font-size: 11.5px;
}

.ml-seed-row:last-child {
  border-bottom: 0;
}

.ml-seed-row b {
  min-width: 64px;
  font-size: 12.5px;
  font-weight: 600;
}

.ml-seed-meta {
  flex: 1;
  font-size: 10.5px;
  color: var(--dim);
}

.ml-seed-row .mono {
  color: var(--muted);
}

.ml-foot {
  margin: 9px 2px 0;
  font-size: 10.5px;
  line-height: 1.65;
  color: var(--dim);
}

/* ---------- 自适应 ----------
   手机端：.ml-col 退化成 display:contents，用 order 还原原单列顺序；
   PC（≥1024px）：主栏 + 侧栏双列。 */
.ml-col {
  display: contents;
}

.ml-o1 { order: 1; }
.ml-o2 { order: 2; }
.ml-o3 { order: 3; }
.ml-o4 { order: 4; }
.ml-o5 { order: 5; }
.ml-o6 { order: 6; }
.ml-o7 { order: 7; }
.ml-o8 { order: 8; }
.ml-o9 { order: 9; }
.ml-o10 { order: 10; }
.ml-o11 { order: 11; }

@media (min-width: 1024px) {
  .mainline-view {
    display: grid;
    grid-template-columns: minmax(0, 1.42fr) minmax(0, 1fr);
    gap: 20px;
    align-items: start;
  }

  .ml-col {
    display: flex;
    flex-direction: column;
    gap: 20px;
    min-width: 0;
  }

  .ml-more-cards {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
    align-items: start;
  }

  .ml-history-row {
    font-size: 12.5px;
  }
}
</style>