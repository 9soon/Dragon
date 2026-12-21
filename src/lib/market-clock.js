/**
 * 打板轮询提速用的时段边界工具（只依赖本机时钟，不依赖 dashboard 的 10–60 秒刷新）。
 * 盘前 / 午间慢轮询时，把下一次等待截到下一个时段边界（9:15 竞价开始、9:25 定稿、9:30 开盘……），
 * 保证 9:15 一到就能立刻切到约 1 秒一次的竞价刷新。
 */
const PHASE_BOUNDS = [9 * 60 + 15, 9 * 60 + 25, 9 * 60 + 30, 11 * 60 + 30, 13 * 60, 15 * 60]
const DAY_MS = 24 * 3600 * 1000

export function msToNextPhaseBoundary(nowMs = Date.now()) {
  const bj = new Date(nowMs + 8 * 3600 * 1000)
  const curMs =
    ((bj.getUTCHours() * 60 + bj.getUTCMinutes()) * 60 + bj.getUTCSeconds()) * 1000 +
    bj.getUTCMilliseconds()
  for (const b of PHASE_BOUNDS) {
    const target = b * 60 * 1000
    if (target >= curMs) return target - curMs
  }
  return DAY_MS
}
