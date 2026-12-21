<script setup>
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import AppHeader from './components/AppHeader.vue'
import TabBar from './components/TabBar.vue'
import WarningBar from './components/WarningBar.vue'
import SkeletonView from './components/SkeletonView.vue'
import CatalystSheet from './components/CatalystSheet.vue'
import PickSheet from './components/PickSheet.vue'
import AlertPopup from './components/AlertPopup.vue'
import AlertCenter from './components/AlertCenter.vue'
import MainlineView from './views/MainlineView.vue'
import PicksView from './views/PicksView.vue'
import EdgeView from './views/EdgeView.vue'
import ReviewView from './views/ReviewView.vue'
import StrategyView from './views/StrategyView.vue'
import DabanView from './views/DabanView.vue'
import { getDashboard, getQuotes, getAlerts } from './lib/api'
import { ui, closeCatalyst, closePick, toast, openCatalyst } from './lib/ui'
import {
  alertState,
  evaluateAlerts,
  setAlertError,
  unreadAlerts,
  openAlertCenter,
  dismissAlert,
  closeAlertCenter
} from './lib/alerts'

const TAB_KEY = 'longmai.tab.v1'
const TAB_LIST = ['mainline', 'picks', 'edge', 'review', 'strategy']
const INDEX_SECID = '1.000001'
/* 预警与推荐轮询：竞价 9:15–9:30 + 盘中 9:30–15:00；只提醒未封板、还买得进的票 */
const ALERT_MARKET_KEYS = ['auction', 'waiting', 'morning', 'afternoon']
const savedTab = (() => {
  try {
    return localStorage.getItem(TAB_KEY)
  } catch (e) {
    return null
  }
})()

const active = ref(TAB_LIST.includes(savedTab) ? savedTab : 'mainline')
const dashboard = ref(null)
const loading = ref(true)
const refreshing = ref(false)
const error = ref('')
const quotes = ref({})
const indexQuote = ref(null)
const quoteAt = ref(0)
const quoteRecvAt = ref(0)
const polling = ref(false)
const now = ref(new Date())
/* 子页：打板（首页入口进入，隐藏顶部品牌栏，底部 TabBar 仍可一键回主页面） */
const subpage = ref('')
const dabanTab = ref('')
const dabanSeq = ref(0)
let homeScrollY = 0

let dashTimer = null
let quoteTimer = null
let alertTimer = null
let clockTimer = null
let quoteBusy = false
let dashBusy = false
let alertBusy = false
let toastOnError = false

const clock = computed(() =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(now.value)
)

const isLive = computed(() => !!(dashboard.value && dashboard.value.market && dashboard.value.market.live))
/* 行情回包长时间没更新（后台冻结 / 断网 / 请求卡住）就在选票页明确提示，不把旧帧冒充实时 */
const quoteStale = computed(() => {
  if (!quoteAt.value || !quoteRecvAt.value) return false
  const limit = isLive.value ? 6000 : 45000
  return now.value.getTime() - quoteRecvAt.value > limit
})
const marketKey = computed(
  () => (dashboard.value && dashboard.value.market && dashboard.value.market.key) || 'closed'
)
const warnings = computed(() => (dashboard.value && dashboard.value.warnings) || [])
const staleBackend = computed(() => {
  const d = dashboard.value
  return !!(d && !Array.isArray(d.indices))
})
const currentUrl = computed(() => {
  if (typeof window === 'undefined') return 'http://127.0.0.1:8795/'
  return `${window.location.protocol}//${window.location.hostname || '127.0.0.1'}:8795/`
})

const quoteSecids = computed(() => {
  const d = dashboard.value
  if (!d) return []
  const set = new Set([INDEX_SECID])
  for (const pick of d.picks || []) {
    if (pick.secid) set.add(pick.secid)
  }
  for (const secid of d.watchSecids || []) {
    if (/^\d{1,2}\.\d{6}$/.test(String(secid))) set.add(secid)
  }
  if (ui.pick && ui.pick.secid) set.add(ui.pick.secid)
  return Array.from(set)
})

async function loadDashboard({ force = false, silent = false } = {}) {
  if (dashBusy) return
  dashBusy = true
  if (!silent) refreshing.value = true
  try {
    const data = await getDashboard({ force })
    dashboard.value = data
    error.value = ''
    toastOnError = false
    if (!silent && force) toast(`已刷新 · ${data.serverTime || clock.value}`)
  } catch (err) {
    error.value = err.message || '数据读取失败'
    if (!dashboard.value) {
      // 首屏失败保留错误态，交给重试按钮
    } else if (!silent || !toastOnError) {
      toastOnError = true
      toast('刷新失败，保留上一份有效快照', 'warn')
    }
  } finally {
    loading.value = false
    refreshing.value = false
    dashBusy = false
  }
}

async function pollQuotes() {
  if (document.hidden || quoteBusy || !quoteSecids.value.length) return
  quoteBusy = true
  polling.value = true
  try {
    const res = await getQuotes(quoteSecids.value, {
      seal: active.value === 'picks' || !!ui.pick
    })
    if (res && res.quotes && res.quotes.length) {
      const at = res.at || Date.now()
      const next = { ...quotes.value }
      let nextIndex = null
      for (const q of res.quotes) {
        if (!q) continue
        /* 指数代码 000001 与平安银行同码，必须按 secid 单独存放 */
        if (q.secid === INDEX_SECID) {
          nextIndex = { ...q, at }
          continue
        }
        if (q.code) next[q.code] = q
      }
      quotes.value = next
      if (nextIndex) indexQuote.value = nextIndex
      quoteAt.value = at
      quoteRecvAt.value = Date.now()
    }
  } catch (e) {
    /* 单次行情失败静默，保留上一帧 */
  } finally {
    quoteBusy = false
    polling.value = false
  }
}

function scheduleQuotes() {
  clearTimeout(quoteTimer)
  /* 固定节拍：不把请求耗时叠加到下一次等待里 */
  quoteTimer = setTimeout(() => {
    pollQuotes()
    scheduleQuotes()
  }, isLive.value ? 1000 : 15000)
}

function scheduleDashboard() {
  clearTimeout(dashTimer)
  dashTimer = setTimeout(() => {
    if (!document.hidden) loadDashboard({ silent: true })
    scheduleDashboard()
  }, isLive.value ? 10000 : 60000)
}

async function pollAlerts() {
  if (alertBusy || !alertState.enabled) return
  if (!ALERT_MARKET_KEYS.includes(marketKey.value)) return
  if (document.hidden && !alertState.desktop) return
  alertBusy = true
  try {
    const data = await getAlerts()
    evaluateAlerts(data)
  } catch (err) {
    setAlertError(err.message || '预警接口读取失败')
  } finally {
    alertBusy = false
  }
}

function scheduleAlerts() {
  clearTimeout(alertTimer)
  const key = marketKey.value
  const delay = ['auction', 'waiting'].includes(key)
    ? 3000
    : ['morning', 'afternoon'].includes(key)
      ? 5000
      : 10000
  alertTimer = setTimeout(() => {
    if (document.hidden && !alertState.desktop) {
      scheduleAlerts()
      return
    }
    pollAlerts()
    scheduleAlerts()
  }, delay)
}

async function manualRefresh() {
  await loadDashboard({ force: true })
  await pollQuotes()
  pollAlerts()
}

function viewAlertStock(alert) {
  if (!alert || !alert.code) return
  dismissAlert()
  ui.alertFocus = alert.code
  active.value = 'edge'
}

function openDaban(tabKey) {
  if (!subpage.value && typeof window !== 'undefined') homeScrollY = window.scrollY || 0
  dabanTab.value = typeof tabKey === 'string' ? tabKey : ''
  dabanSeq.value += 1
  subpage.value = 'daban'
  nextTick(() => window.scrollTo({ top: 0, behavior: 'auto' }))
}

function closeDaban() {
  subpage.value = ''
  nextTick(() => window.scrollTo({ top: homeScrollY || 0, behavior: 'auto' }))
}

function onTabPick(tab) {
  const wasSub = !!subpage.value
  if (wasSub) subpage.value = ''
  if (active.value !== tab) {
    active.value = tab
  } else if (wasSub) {
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }
}

function openAlertCatalyst(alert) {
  if (!alert || !alert.sectorKey) return
  dismissAlert()
  openCatalyst({
    key: alert.sectorKey,
    name: alert.sector || alert.sectorKey,
    heat: alert.sectorHeat != null ? alert.sectorHeat : '--',
    todayCount: alert.sectorTodayCount != null ? alert.sectorTodayCount : '--'
  })
}

function resumeRefresh() {
  if (document.hidden) return
  loadDashboard({ silent: true })
  pollQuotes()
  pollAlerts()
  scheduleDashboard()
  scheduleQuotes()
  scheduleAlerts()
}

function handleVisibility() {
  if (document.hidden) {
    clearTimeout(dashTimer)
    clearTimeout(quoteTimer)
    if (!alertState.desktop) clearTimeout(alertTimer)
    return
  }
  resumeRefresh()
}

/* 手机浏览器从后台 / bfcache 恢复时不一定触发 visibilitychange，pageshow / online 也补一次刷新 */
function handlePageshow(e) {
  if (e && e.persisted) resumeRefresh()
}

function handleOnline() {
  resumeRefresh()
}

watch(active, (tab) => {
  try {
    localStorage.setItem(TAB_KEY, tab)
  } catch (e) {
    /* ignore */
  }
  window.scrollTo({ top: 0, behavior: 'smooth' })
})

watch(
  () => quoteSecids.value.join(','),
  () => {
    if (!document.hidden) pollQuotes()
  }
)

watch(marketKey, (key) => {
  if (ALERT_MARKET_KEYS.includes(key) && !document.hidden) pollAlerts()
})

watch(
  () => alertState.enabled,
  (on) => {
    if (on && !document.hidden) pollAlerts()
  }
)

onMounted(() => {
  clockTimer = setInterval(() => {
    now.value = new Date()
  }, 1000)
  document.addEventListener('visibilitychange', handleVisibility)
  window.addEventListener('pageshow', handlePageshow)
  window.addEventListener('online', handleOnline)
  loadDashboard({ silent: false }).then(() => {
    pollQuotes()
    pollAlerts()
    scheduleQuotes()
    scheduleDashboard()
    scheduleAlerts()
  })
})

onBeforeUnmount(() => {
  clearTimeout(dashTimer)
  clearTimeout(quoteTimer)
  clearTimeout(alertTimer)
  clearInterval(clockTimer)
  document.removeEventListener('visibilitychange', handleVisibility)
  window.removeEventListener('pageshow', handlePageshow)
  window.removeEventListener('online', handleOnline)
})
</script>

<template>
  <div class="app-shell">
    <template v-if="!subpage">
      <AppHeader
        :dashboard="dashboard"
        :clock="clock"
        :refreshing="refreshing"
        :unread-alerts="unreadAlerts"
        :alert-enabled="alertState.enabled"
        @refresh="manualRefresh"
        @open-alerts="openAlertCenter"
        @open-daban="openDaban('auction')"
      />

      <div v-if="staleBackend" class="stale-bar">
        <span class="stale-ico">!</span>
        <span class="stale-txt">
          当前连接的是旧后端，缺少上证指数、竞价、隔夜等新接口，页面结果不可信。请改用
          <a :href="currentUrl">{{ currentUrl }}</a> 打开。
        </span>
      </div>

      <WarningBar :items="warnings" />
    </template>

    <main class="app-main" :class="{ 'app-main--flush': !!subpage }">
      <DabanView
        v-if="subpage === 'daban'"
        :key="dabanSeq"
        :initial-tab="dabanTab"
        @close="closeDaban"
      />

      <template v-else>
        <SkeletonView v-if="loading && !dashboard" />

        <div v-else-if="error && !dashboard" class="view">
          <div class="error-box">
            <div class="glyph">断</div>
            <h3>数据源暂时没有接通</h3>
            <p>
              {{ error }}<br />
              请确认 API 服务已启动（npm run server），或稍后重试。
            </p>
            <button class="btn btn--gold" @click="manualRefresh">重新接入</button>
          </div>
        </div>

        <template v-else-if="dashboard">
          <MainlineView
            v-if="active === 'mainline'"
            :dashboard="dashboard"
            :index-quote="indexQuote"
            @open-edge="active = 'edge'"
            @open-daban="openDaban"
          />

          <PicksView
            v-else-if="active === 'picks'"
            :dashboard="dashboard"
            :quotes="quotes"
            :quote-at="quoteAt"
            :polling="polling"
            :stale="quoteStale"
          />

          <EdgeView v-else-if="active === 'edge'" :dashboard="dashboard" />

          <ReviewView v-else-if="active === 'review'" :dashboard="dashboard" />

          <StrategyView v-else :dashboard="dashboard" />
        </template>
      </template>
    </main>

    <TabBar :model-value="active" @update:model-value="onTabPick" />

    <CatalystSheet :sector="ui.catalystSector" />
    <PickSheet :pick="ui.pick" :quote="ui.pick ? quotes[ui.pick.code] : null" />

    <AlertPopup
      :alert="alertState.current"
      :queued="alertState.queue.length"
      @close="dismissAlert"
      @center="openAlertCenter"
      @view="viewAlertStock"
      @catalyst="openAlertCatalyst"
    />
    <AlertCenter :open="alertState.centerOpen" @close="closeAlertCenter" />

    <Transition name="toast">
      <div
        v-if="ui.toast"
        class="toast"
        :class="ui.toast.tone === 'success' ? 'toast--success' : ui.toast.tone === 'warn' ? 'toast--warn' : ''"
      >
        {{ ui.toast.message }}
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.app-main--flush {
  padding: 0;
}

.stale-bar {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  margin: 10px 14px 0;
  padding: 9px 10px;
  border-radius: 11px;
  border: 1px solid rgba(255, 111, 97, 0.32);
  background: rgba(255, 111, 97, 0.08);
  color: #ffc9c1;
  font-size: 12px;
  line-height: 1.65;
}

.stale-ico {
  flex: 0 0 auto;
  width: 14px;
  height: 14px;
  margin-top: 1px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  border: 1px solid rgba(255, 111, 97, 0.4);
  color: #ff9d90;
  font-family: var(--mono);
  font-size: 10px;
}

.stale-txt {
  min-width: 0;
}

.stale-txt a {
  color: var(--gold);
  text-decoration: underline;
  text-underline-offset: 2px;
  word-break: break-all;
}
</style>