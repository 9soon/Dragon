<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { getDaban } from '../lib/api'
import { fmtCap, fmtMoney, fmtPct, fmtPrice, pctTone } from '../lib/format'
import { msToNextPhaseBoundary } from '../lib/market-clock'
import StockTags from '../components/StockTags.vue'

const props = defineProps({
  initialTab: { type: String, default: '' }
})

const emit = defineEmits(['close'])

const TAB_KEYS = ['auction', 'soon', 'vane', 'limitUp']
const TAB_FALLBACK = { auction: '竞价', soon: '即将涨停', vane: '风向标', limitUp: '涨停' }
const STATE_TEXT = { live: '实时', snapshot: '快照', result: '结果', pending: '待定稿', idle: '未生成' }
const WEAK_COLS = ['股票名称', '拉升 ▼', '定稿涨幅', '板块']
const LIMIT_SORTS = [
  { key: 'seal', label: '封单额' },
  { key: 'lbc', label: '连板' },
  { key: 'firstSeal', label: '首封' },
  { key: 'amount', label: '成交额' },
  { key: 'turnover', label: '换手' }
]
const STATUS_TONE = {
  promoted: 'is-up',
  'auction-limit': 'is-up',
  'auction-near': 'is-gold',
  blown: 'is-warn',
  broken: 'is-down',
  pending: 'is-dim',
  auction: 'is-soft',
  unknown: 'is-dim'
}

const data = ref(null)
const loading = ref(false)
const error = ref('')
const tab = ref(TAB_KEYS.includes(props.initialTab) ? props.initialTab : '')
const userPicked = ref(TAB_KEYS.includes(props.initialTab))
const limitSort = ref('seal')
const recvAt = ref(0)
const nowMs = ref(Date.now())

let pollTimer = null
let clockTimer = null
let seq = 0
let busy = false
let lastCost = 0

const market = computed(() => (data.value && data.value.market) || null)
const live = computed(() => !!(market.value && market.value.live))
const clock = computed(() =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(new Date(nowMs.value))
)

const tabs = computed(() =>
  TAB_KEYS.map((key) => {
    const d = data.value
    const label = (d && d.labels && d.labels[key]) || TAB_FALLBACK[key]
    const state = (d && d.states && d.states[key]) || ''
    const count = d && d.counts && d.counts[key] != null ? d.counts[key] : null
    return { key, label, state, count }
  })
)

const activeKey = computed(() => {
  if (tab.value) return tab.value
  const e = data.value && data.value.entry
  return (e && TAB_KEYS.includes(e.tabKey) && e.tabKey) || 'limitUp'
})

const cur = computed(() => {
  const d = data.value
  if (!d || !d.tabs) return null
  return d.tabs[activeKey.value] || null
})

/* 当前栏的行：涨停栏按选中口径在本地重排（显示名次 = 实际排序） */
const rows = computed(() => {
  const t = cur.value
  if (!t) return []
  const src = Array.isArray(t.rows) ? t.rows.slice() : []
  if (t.key !== 'limitUp') return src
  const bySeal = (a, b) =>
    (b.sealFund || 0) - (a.sealFund || 0) ||
    (b.lbc || 0) - (a.lbc || 0) ||
    (b.amount || 0) - (a.amount || 0)
  if (limitSort.value === 'lbc') {
    return src.sort(
      (a, b) =>
        (b.lbc || 0) - (a.lbc || 0) ||
        (b.sealFund || 0) - (a.sealFund || 0) ||
        (a.firstSeal || 999999) - (b.firstSeal || 999999)
    )
  }
  if (limitSort.value === 'firstSeal') {
    return src.sort(
      (a, b) =>
        (a.firstSeal || 999999) - (b.firstSeal || 999999) ||
        (b.lbc || 0) - (a.lbc || 0) ||
        (b.sealFund || 0) - (a.sealFund || 0)
    )
  }
  if (limitSort.value === 'amount') {
    return src.sort(
      (a, b) =>
        (b.amount || 0) - (a.amount || 0) ||
        (b.sealFund || 0) - (a.sealFund || 0) ||
        (b.lbc || 0) - (a.lbc || 0)
    )
  }
  if (limitSort.value === 'turnover') {
    return src.sort(
      (a, b) =>
        (b.turnover || 0) - (a.turnover || 0) ||
        (b.sealFund || 0) - (a.sealFund || 0) ||
        (b.lbc || 0) - (a.lbc || 0)
    )
  }
  return src.sort(bySeal)
})

function stateChip(state) {
  if (state === 'live') return 'chip--red'
  if (state === 'snapshot') return 'chip--blue'
  if (state === 'result') return 'chip--gold'
  return 'chip--dim'
}

function lotsText(v) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return '--'
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万手`
  return `${Math.round(n)}手`
}

/* 换手率：只展示行情/涨停池确实给出的数，缺失就不显示（不编造） */
function turnoverSub(v) {
  if (v == null) return ''
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) return ''
  return `换手 ${n.toFixed(2)}%`
}

/* 名字行只放连板标签；20cm/北交 放到底部 meta 里，避免挤掉股票名 */
function tagsOf(r) {
  const out = []
  if (r && r.lbcLabel) {
    const n = Number(r.lbc) || 0
    out.push({
      text: r.lbcLabel,
      tone: n >= 3 ? 'db-tag--hot' : n === 2 ? 'db-tag--warm' : ''
    })
  }
  return out
}

const headCols = computed(() => {
  const k = activeKey.value
  if (k === 'auction') return ['股票名称', '竞价封单 ▼', '竞价涨幅', '板块']
  if (k === 'soon') {
    const zb = !!(cur.value && cur.value.state === 'result')
    return ['股票名称', zb ? '首封 ▼' : '距涨停 ▼', zb ? '收盘涨幅' : '涨幅', '板块']
  }
  if (k === 'vane') return ['股票名称', '竞价涨幅', '现价涨幅', '状态']
  const sortLabel = (LIMIT_SORTS.find((s) => s.key === limitSort.value) || LIMIT_SORTS[0]).label
  return ['股票名称', `${sortLabel} ▼`, '涨幅', '板块']
})

const sortHint = computed(() => {
  const k = activeKey.value
  if (k === 'auction') {
    const liveNow = !!(cur.value && cur.value.state === 'live')
    return liveNow
      ? '按竞价封单从高到低 · 只认买一贴在涨停价 · 约 1 秒刷新'
      : '按竞价封单从高到低 · 只认买一贴在涨停价'
  }
  if (k === 'soon') {
    return cur.value && cur.value.state === 'result'
      ? '按首封时间从早到晚 · 炸板次数越多越弱'
      : '按距涨停从近到远 · 同幅度按成交额'
  }
  if (k === 'vane') return '按昨连板高度 → 昨日成交额'
  return ''
})

/* 四种栏目的行统一成同一种单元格模型，模板只渲染一套四列网格 */
const viewRows = computed(() => {
  const k = activeKey.value
  const list = rows.value
  const zb = k === 'soon' && !!(cur.value && cur.value.state === 'result')
  const auctionTrial = k === 'auction' && !!(cur.value && cur.value.trial)
  const auctionSnap = k === 'auction' && !!(cur.value && cur.value.state === 'snapshot')
  const top = Math.max(
    1,
    ...list.map((r) => (k === 'limitUp' ? r.sealFund || 0 : k === 'auction' ? r.fund || 0 : 0))
  )
  return list.map((r, i) => {
    const base = {
      key: r.code || `r${i}`,
      rank: String(i + 1).padStart(2, '0'),
      name: r.name || '--',
      code: r.code || '',
      board: r.board || '',
      tags: tagsOf(r),
      hot: i === 0,
      bar: 0,
      m1: { text: '--', sub: '', tone: '' },
      m2: { text: '--', sub: '', tone: '' },
      m3: { text: '--', tone: '', kind: 'sector' },
      meta: []
    }

    if (k === 'auction') {
      /* 主数字 = 当前竞价封单；下方小字 = 当日最大竞价封单（9:20 锁单后累计）。
         试撮期（9:15–9:20）不计最大，明说 9:20 起计；回放旧快照没记最大就显示 --，不补算 */
      const maxFund = r.maxFund != null && Number.isFinite(Number(r.maxFund)) ? Number(r.maxFund) : null
      const maxSub =
        maxFund != null
          ? `最大 ${fmtMoney(maxFund, { sign: false })}`
          : auctionTrial
            ? '9:20 起计最大'
            : auctionSnap
              ? '最大 --'
              : r.ratio != null
                ? `封比 ${r.ratio}%`
                : '竞价封单'
      base.m1 = {
        text: fmtMoney(r.fund, { sign: false }),
        sub: maxSub,
        tone: 'is-gold'
      }
      base.bar = top > 0 && r.fund > 0 ? Math.max(4, Math.round((r.fund / top) * 100)) : 0
      base.m2 = { text: fmtPct(r.pct), sub: turnoverSub(r.turnover), tone: pctTone(r.pct) }
      base.m3 = { text: r.sector || '--', tone: '', kind: 'sector' }
      base.meta = [
        { t: `竞价额 ${fmtMoney(r.amount, { sign: false })}` },
        { t: `总市值 ${fmtCap(r.totalCap)}` },
        { t: `封比 ${r.ratio == null ? '--' : `${r.ratio}%`}` },
        ...(r.prevMax != null && Number(r.prevMax) > 0
          ? [{ t: `昨最大 ${fmtMoney(r.prevMax, { sign: false })}` }]
          : []),
        { t: `涨停价 ${fmtPrice(r.limitUp)}` },
        { t: `买一 ${lotsText(r.bid1Vol)}` }
      ]
      return base
    }

    if (k === 'soon') {
      if (zb) {
        base.m1 = {
          text: r.firstSealLabel || '--:--',
          sub: r.blowCount > 0 ? `炸 ${r.blowCount} 次` : '未炸板',
          tone: r.blowCount >= 2 ? 'is-warn' : 'is-gold'
        }
        base.m2 = { text: fmtPct(r.pct), sub: turnoverSub(r.turnover), tone: pctTone(r.pct) }
        base.m3 = { text: r.sector || '--', tone: '', kind: 'sector' }
        base.meta = [
          { t: `涨停价 ${fmtPrice(r.limitUp)}` },
          { t: `成交 ${fmtMoney(r.amount || 0, { sign: false })}` },
          { t: r.ztDays >= 2 ? `曾 ${r.ztDays} 连板` : '曾涨停' }
        ]
        return base
      }
      base.m1 = {
        text: r.gapPct == null ? '--' : `${Number(r.gapPct).toFixed(2)}%`,
        sub: r.gapYuan != null ? `差 ${fmtPrice(r.gapYuan)} 元` : '',
        tone: r.gapPct != null && r.gapPct <= 0.5 ? 'is-up' : 'is-gold'
      }
      base.bar =
        r.gapPct != null ? Math.max(4, Math.round((1 - Math.min(1, r.gapPct / 2)) * 100)) : 0
      base.m2 = { text: fmtPct(r.pct), sub: turnoverSub(r.turnover), tone: pctTone(r.pct) }
      base.m3 = { text: r.sector || '--', tone: '', kind: 'sector' }
      base.meta = [
        { t: `现价 ${fmtPrice(r.price)}` },
        { t: `涨停价 ${fmtPrice(r.limitUp)}` },
        ...(r.amount != null ? [{ t: `成交 ${fmtMoney(r.amount, { sign: false })}` }] : [])
      ]
      return base
    }

    if (k === 'vane') {
      base.m1 = { text: fmtPct(r.auctionPct), sub: '', tone: pctTone(r.auctionPct) }
      base.m2 = { text: fmtPct(r.pct), sub: turnoverSub(r.turnover), tone: pctTone(r.pct) }
      base.m3 = {
        text: r.statusLabel || '--',
        tone: STATUS_TONE[r.status] || 'is-soft',
        kind: 'status'
      }
      base.meta = [
        ...(r.price != null ? [{ t: `现价 ${fmtPrice(r.price)}` }] : []),
        ...(r.auctionAmount != null
          ? [{ t: `竞价额 ${fmtMoney(r.auctionAmount, { sign: false })}` }]
          : [])
      ]
      return base
    }

    /* limitUp */
    if (limitSort.value === 'lbc') {
      base.m1 = {
        text: r.lbcLabel || `${r.lbc || 1}板`,
        sub: `封单 ${fmtMoney(r.sealFund, { sign: false })}`,
        tone: (r.lbc || 1) >= 3 ? 'is-up' : 'is-gold'
      }
    } else if (limitSort.value === 'firstSeal') {
      base.m1 = {
        text: r.firstSealLabel || '--:--',
        sub: r.blowCount > 0 ? `炸 ${r.blowCount} 次` : '未炸板',
        tone: r.blowCount > 0 ? 'is-warn' : 'is-gold'
      }
    } else if (limitSort.value === 'amount') {
      base.m1 = {
        text: fmtMoney(r.amount || 0, { sign: false }),
        sub: '成交额',
        tone: 'is-soft'
      }
    } else if (limitSort.value === 'turnover') {
      base.m1 = {
        text: r.turnover != null ? `${Number(r.turnover).toFixed(2)}%` : '--',
        sub: r.turnover != null ? '换手率' : '无换手数据',
        tone: r.turnover != null ? 'is-soft' : 'is-dim'
      }
    } else {
      base.m1 = {
        text: fmtMoney(r.sealFund, { sign: false }),
        sub: r.ratio != null ? `封比 ${r.ratio}%` : '封单额',
        tone: 'is-gold'
      }
      base.bar =
        top > 0 && r.sealFund > 0 ? Math.max(4, Math.round((r.sealFund / top) * 100)) : 0
    }
    base.m2 = {
      text: fmtPct(r.pct),
      sub: limitSort.value === 'turnover' ? '' : turnoverSub(r.turnover),
      tone: pctTone(r.pct)
    }
    base.m3 = { text: r.sector || '--', tone: '', kind: 'sector' }
    base.meta = [
      { t: `封比 ${r.ratio == null ? '--' : `${r.ratio}%`}` },
      { t: `首封 ${r.firstSealLabel || '--:--'}` },
      ...(r.blowCount > 0 ? [{ t: `炸板 ${r.blowCount} 次`, tone: 'is-warn' }] : []),
      { t: `成交 ${fmtMoney(r.amount || 0, { sign: false })}` }
    ]
    return base
  })
})

const emptyInfo = computed(() => {
  const t = cur.value
  const k = activeKey.value
  if (!t) return { title: '暂无数据', sub: '' }
  if (t.state === 'idle') {
    if (k === 'auction') {
      return {
        title: '当日竞价封单未记录',
        sub: '不事后补算：盘后不用收盘买一冒充竞价封单；下一交易日 9:15 起实时统计，9:25 定稿后自动存档。'
      }
    }
    if (k === 'soon') {
      return { title: '竞价还没开始', sub: '9:15 起统计距涨停 ≤2% 的贴板股，盘前不预估。' }
    }
    return { title: t.phaseLabel || '未生成', sub: '当前时段没有可展示的数据。' }
  }
  if (k === 'auction') {
    return {
      title: '当前没有贴在涨停价的竞价封单',
      sub: '只有买一贴在涨停价（涨停价 × 买一量 > 0）的主板个股才计入。'
    }
  }
  if (k === 'soon') {
    if (t.state === 'result') {
      return { title: '今日没有炸板股', sub: '炸板池为空：盘中触及涨停的个股都封住了，或当前数据源未返回。' }
    }
    return {
      title: '当前没有距涨停 ≤2% 的贴板股',
      sub: '只统计尚未封板的主板个股；盘中会随行情自动刷新。'
    }
  }
  if (k === 'vane') {
    return { title: '没有 2 板以上高标', sub: '上一交易日没有连板高标，说明情绪冰点，不硬凑首板。' }
  }
  return { title: '涨停池暂时为空', sub: '东财涨停池尚未返回数据，稍后自动重试。' }
})

/* ---------- 竞价弱转强（观察层，挂在竞价栏下方；只在 9:25 集合竞价定稿后出榜，9:15–9:25 只记录路径） ---------- */
const weak = computed(() => {
  if (activeKey.value !== 'auction') return null
  const t = cur.value
  return (t && t.weak) || null
})

const weakSortHint = computed(() => {
  const w = weak.value
  if (!w) return ''
  if (w.state === 'pending') return '9:15–9:25 只记录路径、不出榜 · 9:25 集合竞价定稿后按「定稿弱转强 + 不闪刺 + 资金合理」过滤出榜'
  const base = '9:25 定稿榜 · 按拉升点数从高到低（同拉升比定稿涨幅，再比竞价额）'
  return w.state === 'live' ? `${base} · 约 1 秒刷新` : base
})

const weakEmpty = computed(() => {
  const w = weak.value
  if (!w) return { title: '', sub: '' }
  if (w.state === 'pending') {
    if (w.syncing) {
      return {
        title: '9:25 定稿同步中',
        sub: '腾讯行情还在同步 9:25 定稿价；同步完成前不出榜，也不把 9:24 的虚拟撮合价当定稿。'
      }
    }
    return {
      title: '9:25 定稿后才出榜',
      sub: '9:15–9:25 只记录竞价路径，不提前推荐；9:25 集合竞价定稿后按「定稿弱转强 + 9:20 后不冲高回落 + 竞价额 / 竞价换手合理」过滤出榜。'
    }
  }
  const pathCount = Number(w.pathCount) || 0
  const finalCount = Number(w.finalCount) || 0
  if (pathCount > 0 && finalCount <= 0) {
    return {
      title: '当日路径没有 9:25 定稿记录',
      sub: `路径里记录了 ${pathCount} 只，但都没有 9:25 定稿状态（旧记录，或 9:25–9:30 服务未在线采样）；不事后补算，下一交易日 9:15 起重新留痕。`
    }
  }
  if (finalCount > 0) {
    const r = w.rejected || {}
    return {
      title: '9:25 定稿没有通过过滤的弱转强',
      sub: `9:25 定稿 ${finalCount} 只：弱转强未达标 ${Number(r.notWeak) || 0} 只、一秒拉高 / 冲高回落 / 持续不足 ${Number(r.flash) || 0} 只、竞价额或竞价换手不合理 ${Number(r.fund) || 0} 只；不降标准、不硬凑。`
    }
  }
  return {
    title: '当日没有竞价路径记录',
    sub: '9:15–9:30 服务或页面未在线采样，路径不事后补算；下一交易日 9:15 起实时留痕。'
  }
})

/* 弱转强行也套用同一套四列单元格模型：拉升点数（含进度条）· 9:25 定稿涨幅 · 板块 */
const weakViewRows = computed(() => {
  const w = weak.value
  const list = w && Array.isArray(w.rows) ? w.rows : []
  if (!list.length) return []
  const top = Math.max(1, ...list.map((r) => Number(r.pull) || 0))
  return list.map((r, i) => {
    const pull = Number(r.pull) || 0
    const finalPct = r.finalPct != null ? Number(r.finalPct) : null
    const amount = r.finalAmount != null && Number(r.finalAmount) > 0 ? Number(r.finalAmount) : null
    const turnover = r.finalTurnover != null ? Number(r.finalTurnover) : null
    const lockedMax = r.lockedMaxPct != null ? Number(r.lockedMaxPct) : null
    const drop = r.dropFromLockedMax != null ? Number(r.dropFromLockedMax) : null
    const sustainSec = Number(r.finalSustainSec) || 0
    const streak = Number(r.finalStreak) || 0
    const finalAt = String(r.finalAt || '').slice(0, 5) || '09:25'
    return {
      key: r.code || `w${i}`,
      rank: String(i + 1).padStart(2, '0'),
      name: r.name || '--',
      code: r.code || '',
      board: r.board || '',
      tags: tagsOf(r),
      hot: i === 0,
      bar: top > 0 && pull > 0 ? Math.max(4, Math.round((pull / top) * 100)) : 0,
      m1: {
        text: `+${pull.toFixed(2)} 点`,
        sub: `从 ${fmtPct(r.minPct)} 拉起`,
        tone: pull >= 5 ? 'is-up' : 'is-gold'
      },
      m2: {
        text: fmtPct(finalPct),
        sub: r.finalPrice != null ? `定稿价 ${fmtPrice(r.finalPrice)}` : '9:25 定稿',
        tone: pctTone(finalPct)
      },
      m3: { text: r.sector || '--', tone: '', kind: 'sector' },
      meta: [
        { t: `${r.minAt || '--:--'} 最低 → ${finalAt} 定稿` },
        ...(lockedMax != null
          ? [{ t: `9:20 后最高 ${fmtPct(lockedMax)}${drop != null ? `（回落 ${drop.toFixed(2)} 点）` : ''}` }]
          : []),
        { t: `站上 +2% 持续 ${sustainSec} 秒 / ${streak} 次` },
        ...(amount != null ? [{ t: `竞价额 ${fmtMoney(amount, { sign: false })}` }] : []),
        ...(turnover != null ? [{ t: `竞价换手 ${turnover.toFixed(2)}%` }] : []),
        { t: `样本 ${Number(r.samples) || 0} 次` }
      ]
    }
  })
})

const staleSec = computed(() =>
  recvAt.value ? Math.max(0, Math.floor((nowMs.value - recvAt.value) / 1000)) : 0
)
/* 竞价 / 9:25 定稿同步期约 1 秒刷新一次，超过 8 秒没拿到新数据就提示；其余实时时段沿用 12 秒 */
const staleLimit = computed(() => {
  const key = (data.value && data.value.market && data.value.market.key) || ''
  if (key === 'auction' || key === 'waiting') return 8
  return live.value ? 12 : 90
})
const stale = computed(() => {
  if (!data.value || !recvAt.value) return false
  return staleSec.value > staleLimit.value
})

/* 目标刷新间隔：竞价 / 9:25 定稿同步期盘口变化最快，约 1 秒一次（调度时扣掉上次请求耗时）；
   其余时段按原节奏 */
function delayMs() {
  const key = (data.value && data.value.market && data.value.market.key) || ''
  if (key === 'auction' || key === 'waiting') return 1000
  if (key === 'morning' || key === 'afternoon') return 4000
  if (key === 'lunch') return 10000
  return 20000
}

async function load(silent = false) {
  if (busy && silent) return
  const my = ++seq
  busy = true
  if (!silent) loading.value = true
  const t0 = Date.now()
  try {
    const res = await getDaban()
    if (my !== seq) return
    data.value = res
    recvAt.value = Date.now()
    error.value = ''
    if (!userPicked.value && res.entry && TAB_KEYS.includes(res.entry.tabKey)) {
      tab.value = res.entry.tabKey
    }
  } catch (err) {
    if (my !== seq) return
    error.value = (err && err.message) || '打板数据读取失败'
  } finally {
    if (my === seq) {
      loading.value = false
      busy = false
      lastCost = Date.now() - t0
    }
  }
}

function stopTimer() {
  if (pollTimer) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
}

function schedule() {
  stopTimer()
  if (typeof document !== 'undefined' && document.hidden) return
  /* 扣掉上一次请求耗时：1 秒目标间隔下，请求花 300ms 就只再等 700ms，节奏不漂移；
     盘前 / 午间慢节奏时把等待截到下一个时段边界（9:15 / 9:25 / 9:30…），竞价一开始就准点提速 */
  const target = Math.max(150, delayMs() - lastCost)
  const boundary = msToNextPhaseBoundary()
  const wait = Math.max(150, Math.min(target, boundary + 40))
  pollTimer = setTimeout(async () => {
    await load(true)
    schedule()
  }, wait)
}

async function manual() {
  if (loading.value) return
  await load(false)
  schedule()
}

function pickTab(key) {
  tab.value = key
  userPicked.value = true
  if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'auto' })
}

function onVisibility() {
  if (document.hidden) {
    stopTimer()
  } else {
    load(true).finally(schedule)
  }
}

onMounted(() => {
  clockTimer = setInterval(() => {
    nowMs.value = Date.now()
  }, 1000)
  document.addEventListener('visibilitychange', onVisibility)
  load(false).finally(schedule)
})

onBeforeUnmount(() => {
  stopTimer()
  clearInterval(clockTimer)
  document.removeEventListener('visibilitychange', onVisibility)
})
</script>

<template>
  <div class="daban">
    <div class="db-top">
      <div class="db-bar">
        <button class="db-back" aria-label="返回首页" @click="emit('close')">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M15 5l-7 7 7 7" />
          </svg>
        </button>
        <div class="db-title">
          <b>打板</b>
          <span class="chip chip--gold">观察层</span>
        </div>
        <span class="db-mkt" :class="{ 'is-live': live }">
          <i class="dot" :class="live ? 'dot--live' : 'dot--gold'"></i>
          {{ market ? market.label : '接入中' }}
        </span>
        <span class="db-clock mono">{{ clock }}</span>
        <button
          class="db-icon"
          :class="{ 'is-spinning': loading }"
          :disabled="loading"
          aria-label="刷新打板数据"
          @click="manual"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.9"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M20 11a8 8 0 1 0-2.3 6.3" />
            <path d="M20 5v6h-6" />
          </svg>
        </button>
      </div>

      <nav class="db-tabs" role="tablist" aria-label="打板四栏">
        <button
          v-for="t in tabs"
          :key="t.key"
          class="db-tab"
          :class="{ 'is-active': t.key === activeKey, 'is-idle': t.state === 'idle' }"
          role="tab"
          :aria-selected="t.key === activeKey"
          @click="pickTab(t.key)"
        >
          <span class="db-tab-label">{{ t.label }}</span>
          <em class="db-tab-count mono">{{ t.state === 'idle' || t.count == null ? '—' : t.count }}</em>
          <i v-if="t.state === 'live'" class="db-tab-dot" aria-hidden="true"></i>
        </button>
      </nav>
    </div>

    <div class="db-body">
      <div v-if="stale" class="db-strip db-strip--warn">
        {{ live ? '实时数据' : '数据' }}已 {{ staleSec }}s 未更新，正在自动重试；当前显示的是最后一次拿到的结果。
      </div>
      <div v-if="error && data" class="db-strip db-strip--err">
        最近一次刷新失败：{{ error }}（保留上一次数据）
      </div>

      <template v-if="cur">
        <div class="db-banner" :class="{ 'db-banner--idle': cur.state === 'idle' }">
          <div class="db-banner-top">
            <span class="chip" :class="stateChip(cur.state)">
              <i v-if="cur.state === 'live'" class="dot dot--live"></i>
              {{ STATE_TEXT[cur.state] || '数据' }}
            </span>
            <b>{{ cur.phaseLabel }}</b>
            <span class="db-banner-right mono">
              {{ cur.dateLabel }}<template v-if="cur.time"> · {{ cur.time }}</template>
            </span>
          </div>
          <p class="db-banner-note">{{ cur.note }}</p>
          <p v-if="activeKey === 'auction'" class="db-banner-warn">
            公开行情拿不到开盘啦「涨停委买额」里未成交的涨停价委托：本栏是竞价封单（涨停价 × 买一量，只认买一贴在涨停价），不冒充那个数。
          </p>
        </div>

        <div class="db-tool">
          <template v-if="activeKey === 'limitUp'">
            <button
              v-for="s in LIMIT_SORTS"
              :key="s.key"
              class="db-pill"
              :class="{ 'is-active': limitSort === s.key }"
              @click="limitSort = s.key"
            >
              {{ s.label }}
            </button>
          </template>
          <span v-else class="db-hint">{{ sortHint }}</span>
          <span class="db-tool-count mono">共 {{ cur.count }} 只</span>
        </div>

        <div v-if="viewRows.length" class="db-table db-table--main">
          <div class="db-thead">
            <span v-for="(h, i) in headCols" :key="i" :class="{ 'is-right': i > 0 }">{{ h }}</span>
          </div>
          <div v-for="r in viewRows" :key="r.key" class="db-row" :class="{ 'is-lead': r.hot }">
            <div class="db-grid">
              <div class="db-name">
                <span class="db-rank mono">{{ r.rank }}</span>
                <b>{{ r.name }}</b>
                <span v-for="(tg, i) in r.tags" :key="i" class="db-tag" :class="tg.tone">{{ tg.text }}</span>
              </div>
              <div class="db-cell db-c1">
                <b class="mono" :class="r.m1.tone">{{ r.m1.text }}</b>
                <small v-if="r.m1.sub">{{ r.m1.sub }}</small>
                <span v-if="r.bar" class="db-mbar"><i :style="{ width: r.bar + '%' }"></i></span>
              </div>
              <div class="db-cell db-c2">
                <b class="mono" :class="r.m2.tone">{{ r.m2.text }}</b>
                <small v-if="r.m2.sub">{{ r.m2.sub }}</small>
              </div>
              <div class="db-cell db-c3">
                <b v-if="r.m3.kind === 'status'" class="db-status" :class="r.m3.tone">{{ r.m3.text }}</b>
                <span v-else class="db-sector">{{ r.m3.text }}</span>
              </div>
            </div>
            <div class="db-meta">
              <span v-if="r.board" class="db-board">{{ r.board }}</span>
              <span class="db-code mono">{{ r.code }}</span>
              <span v-for="(m, i) in r.meta" :key="i" :class="m.tone || ''">{{ m.t }}</span>
            </div>
            <StockTags :code="r.code" compact :limit="3" />
          </div>
        </div>

        <div v-else class="db-idle">
          <div class="db-idle-glyph">{{ cur.state === 'idle' ? '待' : '空' }}</div>
          <b>{{ emptyInfo.title }}</b>
          <p>{{ emptyInfo.sub }}</p>
        </div>

        <p class="db-foot">
          <b>口径：</b>{{ cur.foot }}<br />
          <b>边界：</b>打板页是盘口观察层 —— 封单厚不等于买得到（一字买不到、炸板会亏），只做方向与环境解读，不改变严格三关，不构成买入信号。
        </p>

        <section v-if="weak" class="db-weak">
          <header class="db-weak-head">
            <b class="db-weak-title">竞价弱转强</b>
            <span class="chip chip--violet">观察层</span>
            <span class="chip" :class="stateChip(weak.state)">
              <i v-if="weak.state === 'live'" class="dot dot--live"></i>
              {{ STATE_TEXT[weak.state] || '数据' }}
            </span>
            <span class="db-weak-count mono">共 {{ weak.count }} 只</span>
          </header>
          <p class="db-weak-meta">
            <span>{{ weak.phaseLabel }}</span>
            <span class="db-weak-sep">·</span>
            <span class="mono">{{ weak.dateLabel }} 路径记录 {{ weak.pathCount }} 只 · 9:25 定稿 {{ weak.finalCount || 0 }} 只</span>
          </p>
          <p class="db-weak-hint">{{ weakSortHint }}</p>

          <div v-if="weakViewRows.length" class="db-table db-table--weak">
            <div class="db-thead">
              <span v-for="(h, i) in WEAK_COLS" :key="i" :class="{ 'is-right': i > 0 }">{{ h }}</span>
            </div>
            <div v-for="r in weakViewRows" :key="'w-' + r.key" class="db-row" :class="{ 'is-lead': r.hot }">
              <div class="db-grid">
                <div class="db-name">
                  <span class="db-rank mono">{{ r.rank }}</span>
                  <b>{{ r.name }}</b>
                  <span v-for="(tg, i) in r.tags" :key="i" class="db-tag" :class="tg.tone">{{ tg.text }}</span>
                </div>
                <div class="db-cell db-c1">
                  <b class="mono" :class="r.m1.tone">{{ r.m1.text }}</b>
                  <small v-if="r.m1.sub">{{ r.m1.sub }}</small>
                  <span v-if="r.bar" class="db-mbar"><i :style="{ width: r.bar + '%' }"></i></span>
                </div>
                <div class="db-cell db-c2">
                  <b class="mono" :class="r.m2.tone">{{ r.m2.text }}</b>
                  <small v-if="r.m2.sub">{{ r.m2.sub }}</small>
                </div>
                <div class="db-cell db-c3">
                  <span class="db-sector">{{ r.m3.text }}</span>
                </div>
              </div>
              <div class="db-meta">
                <span v-if="r.board" class="db-board">{{ r.board }}</span>
                <span class="db-code mono">{{ r.code }}</span>
                <span v-for="(m, i) in r.meta" :key="i" :class="m.tone || ''">{{ m.t }}</span>
              </div>
              <StockTags :code="r.code" compact :limit="3" />
            </div>
          </div>

          <div v-else class="db-weak-empty">
            <b>{{ weakEmpty.title }}</b>
            <p>{{ weakEmpty.sub }}</p>
          </div>

          <p class="db-weak-foot"><b>口径：</b>{{ weak.foot }}</p>
        </section>
      </template>

      <div v-else-if="loading" class="db-idle">
        <div class="db-idle-glyph db-idle-glyph--pulse">读</div>
        <b>正在读取打板数据…</b>
        <p>首次读取要抓涨停池与行情，通常 2–5 秒；之后按交易时段自动刷新。</p>
      </div>

      <div v-else class="db-idle">
        <div class="db-idle-glyph">断</div>
        <b>打板数据暂时取不到</b>
        <p>{{ error || '请确认 API 服务已启动（8795 端口）。' }}</p>
        <button class="btn btn--gold btn--sm" :disabled="loading" @click="manual">重新读取</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.daban {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
}

.db-top {
  position: sticky;
  top: 0;
  z-index: 36;
  background: linear-gradient(180deg, rgba(8, 10, 16, 0.985) 72%, rgba(8, 10, 16, 0.94));
  backdrop-filter: blur(18px) saturate(1.2);
  -webkit-backdrop-filter: blur(18px) saturate(1.2);
  border-bottom: 1px solid rgba(255, 255, 255, 0.07);
}

.db-top::before {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  height: 2px;
  background: linear-gradient(90deg, var(--up), rgba(255, 84, 96, 0.3) 52%, rgba(243, 199, 119, 0.85));
  pointer-events: none;
}

.db-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 12px 9px;
}

.db-back,
.db-icon {
  flex: 0 0 auto;
  width: 31px;
  height: 31px;
  display: grid;
  place-items: center;
  border-radius: 10px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.035);
  color: var(--text-soft);
  transition: 0.2s ease;
}

.db-back:hover,
.db-icon:hover {
  color: var(--gold);
  border-color: var(--gold-line);
  background: var(--gold-soft);
}

.db-back svg,
.db-icon svg {
  width: 16px;
  height: 16px;
}

.db-icon {
  color: var(--muted);
}

.db-icon.is-spinning svg {
  animation: dbSpin 0.9s linear infinite;
}

@keyframes dbSpin {
  to {
    transform: rotate(360deg);
  }
}

.db-title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-right: auto;
  min-width: 0;
}

.db-title b {
  font-size: 19px;
  font-weight: 700;
  letter-spacing: 0.1em;
  line-height: 1.2;
  color: var(--text);
  white-space: nowrap;
}

.db-title .chip {
  height: 19px;
  padding: 0 5px;
  font-size: 10px;
}

.db-mkt {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border-radius: 99px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.035);
  color: var(--text-soft);
  font-size: 11.5px;
  letter-spacing: 0.04em;
  white-space: nowrap;
}

.db-mkt.is-live {
  border-color: rgba(255, 84, 96, 0.3);
  background: rgba(255, 84, 96, 0.08);
  color: #ffb3b8;
}

.db-clock {
  font-size: 11.5px;
  color: var(--text-soft);
  white-space: nowrap;
}

.db-tabs {
  display: flex;
  align-items: stretch;
  gap: 2px;
  padding: 0 6px;
}

.db-tab {
  position: relative;
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 8px 2px 10px;
  color: var(--muted);
  font-size: 13.5px;
  font-weight: 550;
  letter-spacing: 0.02em;
  white-space: nowrap;
  transition: color 0.2s ease;
}

.db-tab-label {
  overflow: hidden;
  text-overflow: ellipsis;
}

.db-tab-count {
  flex: 0 0 auto;
  font-style: normal;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--dim);
  line-height: 1;
}

.db-tab.is-active {
  color: var(--text);
  font-weight: 650;
}

.db-tab.is-active .db-tab-count {
  color: var(--gold);
}

.db-tab.is-idle .db-tab-count {
  opacity: 0.7;
}

.db-tab::after {
  content: "";
  position: absolute;
  left: 16%;
  right: 16%;
  bottom: 0;
  height: 2.5px;
  border-radius: 2px;
  background: linear-gradient(90deg, var(--gold), var(--up));
  box-shadow: 0 0 10px rgba(255, 84, 96, 0.35);
  opacity: 0;
  transform: scaleX(0.6);
  transition: 0.22s ease;
}

.db-tab.is-active::after {
  opacity: 1;
  transform: none;
}

.db-tab-dot {
  flex: 0 0 auto;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--up);
  animation: pulseDot 1.7s infinite;
}

.db-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 12px 30px;
}

.db-strip {
  padding: 7px 9px;
  border-radius: 9px;
  font-size: 11.5px;
  line-height: 1.6;
}

.db-strip--warn {
  border: 1px solid rgba(255, 180, 94, 0.3);
  background: rgba(255, 180, 94, 0.08);
  color: #ffd7a6;
}

.db-strip--err {
  border: 1px solid rgba(255, 111, 97, 0.3);
  background: rgba(255, 111, 97, 0.08);
  color: #ffc9c1;
}

.db-banner {
  border-radius: 12px;
  border: 1px solid rgba(255, 180, 94, 0.28);
  background: linear-gradient(
    120deg,
    rgba(255, 180, 94, 0.13),
    rgba(255, 180, 94, 0.04) 58%,
    rgba(255, 255, 255, 0.015)
  );
  padding: 9px 10px 8px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.db-banner--idle {
  border-color: var(--line);
  background: rgba(255, 255, 255, 0.022);
}

.db-banner-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 6px;
}

.db-banner-top .chip {
  flex: 0 0 auto;
  height: 20px;
  padding: 0 6px;
  font-size: 10.5px;
}

.db-banner-top b {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: #ffe0b5;
  line-height: 1.4;
}

.db-banner--idle .db-banner-top b {
  color: var(--text-soft);
}

.db-banner-right {
  margin-left: auto;
  font-size: 10.5px;
  color: #c2a172;
  white-space: nowrap;
}

.db-banner--idle .db-banner-right {
  color: var(--dim);
}

.db-banner-note {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.65;
  color: #d9bd92;
}

.db-banner--idle .db-banner-note {
  color: var(--muted);
}

.db-banner-warn {
  margin: 0;
  padding-top: 5px;
  border-top: 1px dashed rgba(255, 180, 94, 0.24);
  font-size: 11px;
  line-height: 1.6;
  color: #ffcf96;
}

.db-banner--idle .db-banner-warn {
  border-top-color: rgba(255, 255, 255, 0.08);
  color: var(--muted);
}

.db-tool {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 0 2px;
}

.db-pill {
  height: 27px;
  padding: 0 10px;
  border-radius: 99px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.03);
  color: var(--muted);
  font-size: 11.5px;
  letter-spacing: 0.02em;
  transition: 0.2s ease;
}

.db-pill.is-active {
  color: #ffd98f;
  border-color: var(--gold-line);
  background: var(--gold-soft);
}

.db-hint {
  font-size: 11px;
  color: var(--dim);
  line-height: 1.5;
}

.db-tool-count {
  margin-left: auto;
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
}

.db-table {
  border-radius: 16px;
  border: 1px solid var(--line);
  background: linear-gradient(160deg, rgba(19, 26, 39, 0.92), rgba(9, 13, 20, 0.95));
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.04),
    0 10px 26px rgba(0, 0, 0, 0.22);
  overflow: hidden;
}

.db-thead {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 86px 62px 56px;
  column-gap: 5px;
  align-items: center;
  padding: 8px 9px 7px;
  background: rgba(255, 255, 255, 0.032);
  border-bottom: 1px solid var(--line);
  font-size: 11px;
  letter-spacing: 0.03em;
  color: var(--dim);
}

.db-thead .is-right {
  text-align: right;
}

.db-row {
  padding: 8px 9px 7px;
  border-bottom: 1px dashed rgba(255, 255, 255, 0.055);
}

.db-row:last-child {
  border-bottom: 0;
}

.db-row > .stag {
  padding-left: 17px;
}

.db-row.is-lead {
  background: linear-gradient(90deg, rgba(255, 84, 96, 0.085), rgba(255, 84, 96, 0.015) 62%, transparent);
  box-shadow: inset 2.5px 0 0 rgba(255, 84, 96, 0.6);
}

.db-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 86px 62px 56px;
  column-gap: 5px;
  align-items: center;
}

.db-name {
  display: flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
}

.db-rank {
  flex: 0 0 auto;
  width: 14px;
  font-size: 9.5px;
  color: var(--dim);
}

.db-row.is-lead .db-rank {
  color: #ff9aa2;
}

.db-name b {
  min-width: 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--text);
  line-height: 1.35;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.db-tag {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  height: 17px;
  padding: 0 4px;
  border-radius: 4px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.03);
  color: var(--muted);
  font-size: 9.5px;
  line-height: 1;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.db-tag--warm {
  color: var(--gold);
  border-color: var(--gold-line);
  background: var(--gold-soft);
}

.db-tag--hot {
  color: #ff9aa2;
  border-color: rgba(255, 84, 96, 0.32);
  background: var(--up-soft);
}

.db-tag--violet {
  color: var(--violet);
  border-color: rgba(170, 147, 255, 0.28);
  background: var(--violet-soft);
}

/* 20cm / 北交 标记：放到底部 meta，做成小药丸，不和股票名抢宽度 */
.db-board {
  align-self: center;
  display: inline-flex;
  align-items: center;
  height: 14px;
  padding: 0 3px;
  border-radius: 3px;
  border: 1px solid rgba(170, 147, 255, 0.28);
  background: var(--violet-soft);
  color: var(--violet) !important;
  font-size: 9px;
  line-height: 1;
  letter-spacing: 0.02em;
}

.db-cell {
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  text-align: right;
}

.db-cell b {
  font-size: 14.5px;
  font-weight: 650;
  line-height: 1.2;
  white-space: nowrap;
  color: var(--text-soft);
}

.db-cell small {
  max-width: 100%;
  margin-top: 2px;
  font-size: 9.5px;
  line-height: 1.3;
  color: var(--dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.db-c2 b {
  font-size: 14px;
}

.db-mbar {
  display: block;
  width: 100%;
  height: 2.5px;
  margin-top: 3px;
  border-radius: 2px;
  background: rgba(255, 255, 255, 0.07);
  overflow: hidden;
}

.db-mbar i {
  display: block;
  height: 100%;
  border-radius: 2px;
  background: linear-gradient(90deg, rgba(243, 199, 119, 0.9), rgba(243, 199, 119, 0.35));
}

.db-row.is-lead .db-mbar i {
  background: linear-gradient(90deg, var(--up), rgba(243, 199, 119, 0.6));
}

.db-status {
  font-size: 11.5px !important;
  font-weight: 600;
  letter-spacing: 0.01em;
}

.db-sector {
  max-width: 100%;
  font-size: 10.5px;
  line-height: 1.35;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.db-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 1px 5px;
  margin-top: 5px;
  padding-left: 17px;
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--dim);
}

.db-meta > span {
  white-space: nowrap;
}

.db-meta > span + span::before {
  content: "·";
  margin-right: 5px;
  color: rgba(255, 255, 255, 0.16);
}

.db-code {
  color: #76839a;
  font-size: 10px;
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

.is-dim {
  color: var(--dim) !important;
}

.db-idle {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 28px 16px 26px;
  border-radius: 16px;
  border: 1px dashed var(--line-strong);
  background: rgba(255, 255, 255, 0.018);
  text-align: center;
}

.db-idle-glyph {
  width: 44px;
  height: 44px;
  display: grid;
  place-items: center;
  border-radius: 13px;
  border: 1px solid var(--line-strong);
  background: linear-gradient(150deg, #191f2b, #0a0d13);
  font-family: "STKaiti", "KaiTi", serif;
  font-size: 22px;
  color: var(--muted);
}

.db-idle-glyph--pulse {
  animation: dbPulse 1.2s ease-in-out infinite;
}

@keyframes dbPulse {
  0%,
  100% {
    opacity: 0.5;
  }
  50% {
    opacity: 1;
  }
}

.db-idle b {
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--text-soft);
}

.db-idle p {
  margin: 0;
  max-width: 300px;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--muted);
}

.db-idle .btn {
  margin-top: 6px;
}

.db-foot {
  margin: 2px 3px 0;
  font-size: 10.5px;
  line-height: 1.7;
  color: var(--dim);
}

.db-foot b {
  color: var(--muted);
  font-weight: 600;
}

/* ---------- 竞价弱转强（观察层块，挂在竞价封单榜下方） ---------- */
.db-weak {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 4px;
  padding-top: 11px;
  border-top: 1px dashed rgba(255, 255, 255, 0.08);
}

.db-weak-head {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 6px;
  padding: 0 2px;
}

.db-weak-title {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: 0.06em;
  line-height: 1.3;
  color: var(--text);
}

.db-weak-head .chip {
  flex: 0 0 auto;
  height: 20px;
  padding: 0 6px;
  font-size: 10.5px;
}

.db-weak-count {
  margin-left: auto;
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
}

.db-weak-meta {
  margin: 0;
  padding: 0 2px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 5px;
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--dim);
}

.db-weak-sep {
  color: rgba(255, 255, 255, 0.18);
}

.db-weak-hint {
  margin: 0 2px 1px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--dim);
}

.db-table--weak {
  border-color: rgba(170, 147, 255, 0.16);
}

.db-table--weak .db-thead {
  background: linear-gradient(90deg, rgba(170, 147, 255, 0.09), rgba(255, 255, 255, 0.02) 70%);
}

.db-weak-empty {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 12px 11px;
  border-radius: 14px;
  border: 1px dashed var(--line-strong);
  background: rgba(255, 255, 255, 0.018);
}

.db-weak-empty b {
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-soft);
}

.db-weak-empty p {
  margin: 0;
  font-size: 11px;
  line-height: 1.65;
  color: var(--muted);
}

.db-weak-foot {
  margin: 1px 3px 0;
  font-size: 10.5px;
  line-height: 1.7;
  color: var(--dim);
}

.db-weak-foot b {
  color: var(--muted);
  font-weight: 600;
}

@media (max-width: 360px) {
  .db-clock {
    display: none;
  }

  .db-tab {
    font-size: 12.5px;
  }

  .db-thead,
  .db-grid {
    grid-template-columns: minmax(0, 1fr) 80px 58px 52px;
    column-gap: 4px;
  }

  .db-name b {
    font-size: 13.5px;
  }

  .db-cell b {
    font-size: 13.5px;
  }

  .db-c2 b {
    font-size: 13px;
  }
}

/* ---------------- PC 宽屏（≥1024px）：居中阅读宽度 + 加宽数值列；<1024px 保持原手机端 ---------------- */

@media (min-width: 1024px) {
  .db-bar,
  .db-tabs,
  .db-body {
    width: 100%;
    max-width: 1160px;
    margin-left: auto;
    margin-right: auto;
  }

  .db-bar {
    padding: 14px 24px 10px;
  }

  .db-tabs {
    gap: 6px;
    padding: 0 18px;
  }

  .db-tab {
    flex: 0 1 auto;
    gap: 7px;
    padding: 9px 20px 11px;
    font-size: 14.5px;
  }

  .db-tab::after {
    left: 12%;
    right: 12%;
  }

  .db-body {
    gap: 12px;
    padding: 16px 24px 44px;
  }

  /* 数值列加宽，板块名不再被压成省略号 */
  .db-thead,
  .db-grid {
    grid-template-columns: minmax(0, 1fr) 170px 130px 150px;
    column-gap: 14px;
  }

  .db-thead {
    padding: 10px 16px 9px;
    font-size: 11.5px;
  }

  .db-row {
    padding: 10px 16px 9px;
  }

  .db-row > .stag {
    padding-left: 30px;
  }

  .db-name {
    gap: 6px;
  }

  .db-rank {
    width: 22px;
    font-size: 10.5px;
  }

  .db-name b {
    font-size: 15.5px;
  }

  .db-cell b {
    font-size: 15.5px;
  }

  .db-c2 b {
    font-size: 15px;
  }

  .db-status {
    font-size: 12.5px !important;
  }

  .db-sector {
    font-size: 11.5px;
  }

  .db-meta {
    gap: 1px 8px;
    margin-top: 6px;
    padding-left: 28px;
    font-size: 11.5px;
  }

  .db-meta > span + span::before {
    margin-right: 8px;
  }
}
</style>
