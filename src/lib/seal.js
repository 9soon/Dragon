/**
 * 涨停封单状态：封单金额只认「真实买一队列」，并按行情时段标清来源。
 * 服务端腾讯行情自带 quotePhase（按行情日期 + 北京时间判定）：
 *   continuous     连续竞价 → 实时买一（1 秒轮询）
 *   break          午间休市 → 停在 11:30 的买一队列
 *   closed         15:00 后 → 收盘封单
 *   auction-final  9:25–9:30 → 9:25 竞价定稿后的未成交买一
 *   prev           行情日期不是今天 → 上一交易日收盘封单（盘前 / 周末）
 *   auction        9:15–9:25 集合竞价 → 买一是虚拟撮合队列，撤单加单都会变，不算封单，不给金额
 *   preopen        当天 9:15 前 → 同样不给封单
 * 没有 quotePhase（旧后端）时维持原口径：sealed 即实时买一。
 */
const SESSION = {
  continuous: { live: true, meta: '实时买一', short: '实时', openNote: '实时买一队列已消失' },
  break: { live: false, meta: '11:30 封单', short: '11:30', openNote: '上午收盘前已开板' },
  closed: { live: false, meta: '收盘封单', short: '收盘', openNote: '收盘未封住涨停' },
  'auction-final': { live: false, meta: '9:25 竞价封单', short: '9:25 定稿', openNote: '9:25 涨停开盘但买一队列为空' },
  prev: { live: false, meta: '昨收封单', short: '昨收', openNote: '上一交易日未封住涨停' }
}

function poolSnapshot(pick, poolFund, meta = '池快照') {
  const ratio = Number(pick.sealRatio)
  return {
    sealed: true,
    live: false,
    wait: false,
    fund: poolFund,
    ratio: Number.isFinite(ratio) ? ratio : null,
    meta,
    short: '快照',
    note: ''
  }
}

export function sealState(pick, quote) {
  if (!pick) return null
  const poolFund = Number(pick.sealFund)
  const hasPoolFund = Number.isFinite(poolFund) && poolFund > 0
  const hadSeal = hasPoolFund || (Number(pick.lbc) || 0) > 0
  const phase = quote && quote.quotePhase ? String(quote.quotePhase) : ''

  /* 9:15–9:25 集合竞价的买一是虚拟撮合队列（9:15–9:20 还可撤单），不是封单，不给金额 */
  if (phase === 'auction' || phase === 'preopen') {
    return {
      sealed: false,
      live: false,
      wait: true,
      fund: null,
      ratio: null,
      meta: phase === 'auction' ? '虚拟买一不作封单' : '9:15 开始竞价',
      short: phase === 'auction' ? '竞价中' : '盘前',
      note: '',
      waitLabel: phase === 'auction' ? '竞价撮合中' : '盘前',
      waitValue: '9:25 定稿后看封单',
      waitShort: '待 9:25 定稿'
    }
  }

  const session = SESSION[phase] || {
    live: true,
    meta: '实时买一',
    short: '实时',
    openNote: '实时买一队列已消失'
  }

  if (quote && quote.sealed === true && Number(quote.sealFund) > 0) {
    const fund = Number(quote.sealFund)
    const cap = Number(pick.floatCap)
    const ratio =
      Number.isFinite(cap) && cap > 0 ? Math.round((fund / cap) * 10000) / 100 : null
    return {
      sealed: true,
      live: session.live,
      wait: false,
      fund,
      ratio,
      meta: session.meta,
      short: session.short,
      note: ''
    }
  }

  /* 池内原本封板、买一已离开涨停价：按开板提示，不沿用旧封单；
     收盘 / 午休 / 隔日快照里买一队列可能已被清空但价格仍停在涨停，此时退回池快照并按时段标注 */
  if (quote && quote.sealed === false && hadSeal) {
    const atLimit =
      quote.limitUp != null &&
      quote.price != null &&
      Math.abs(Number(quote.price) - Number(quote.limitUp)) < 0.005
    if (atLimit && hasPoolFund && phase !== 'auction-final') {
      const fromSession = ['closed', 'prev', 'break'].includes(phase)
      const snap = poolSnapshot(pick, poolFund, fromSession ? session.meta : '池快照')
      if (fromSession) snap.short = session.short
      return snap
    }
    return {
      sealed: false,
      live: session.live,
      wait: false,
      fund: null,
      ratio: null,
      meta: session.meta,
      short: session.short,
      note: session.openNote
    }
  }

  if (hasPoolFund) return poolSnapshot(pick, poolFund)
  return null
}
