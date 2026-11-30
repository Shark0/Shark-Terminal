/**
 * 定期探測 libuv threadpool 是否還在運作。
 *
 * 2026-11-30 的快照顯示 4 條 worker 全部睡在 cond wait，而已送出 close 的 fd 還開著；
 * 由此推論佇列裡有工作卻沒有 worker 領（沒有直接看到佇列內容），卡住後約 11 分鐘到重啟前都沒有恢復。
 * 底層原因未證實，症狀與 libuv #5280（macOS condvar）相同。
 * 因此 pty 輸入、看板讀寫、session 掃描、讀 branch 都改用同步 I/O，不再經過 threadpool；
 * 看門狗留著記錄發生時間與現場。probe 傳入一個走 threadpool 的非同步操作（例如 fs.stat），
 * 探測沒在門檻內回來就記錄下來。
 *
 * 同一時間只有一個探測在跑：卡住時不再疊新的探測，免得自己也去佔 threadpool。
 */
export interface StuckAlert {
  /** 卡住多久才通報；每次卡住只通報一次，恢復後再卡住會重新計算 */
  alertMs: number
  /** 收到通報時 threadpool 仍卡著：callback 裡不可依賴非同步 fs，要用同步 I/O 或子程序 */
  onStuck: (stuckMs: number) => void
}

export class ThreadpoolWatchdog {
  private timer: NodeJS.Timeout | null = null
  /** 進行中探測的開始時間；null 代表目前沒有探測在跑 */
  private startedAt: number | null = null
  /** 這次探測是否已經被報過卡住，恢復時要補一筆 */
  private reportedStuck = false
  /** 這次卡住是否已經呼叫過 onStuck */
  private alerted = false

  constructor(
    private readonly probe: () => Promise<unknown>,
    private readonly intervalMs: number,
    private readonly thresholdMs: number,
    private readonly stuckAlert: StuckAlert | null = null,
  ) {}

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => this.tick(), this.intervalMs)
    // 看門狗不該讓 app 因為它而延遲結束
    this.timer.unref?.()
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }

  private tick(): void {
    if (this.startedAt !== null) {
      const stuckMs = Date.now() - this.startedAt
      this.reportedStuck = true
      console.error('[watchdog] threadpool 探測一直沒回來，非同步 fs 操作可能全部卡住', { stuckMs })
      if (this.stuckAlert && !this.alerted && stuckMs >= this.stuckAlert.alertMs) {
        this.alerted = true
        try {
          this.stuckAlert.onStuck(stuckMs)
        } catch (err) {
          console.error('[watchdog] onStuck 處理失敗', { stuckMs, err })
        }
      }
      return
    }

    const startedAt = Date.now()
    this.startedAt = startedAt
    this.reportedStuck = false
    this.alerted = false
    this.probe()
      .then(() => {
        const elapsedMs = Date.now() - startedAt
        if (this.reportedStuck) {
          console.warn('[watchdog] threadpool 已恢復', { elapsedMs })
        } else if (elapsedMs > this.thresholdMs) {
          console.warn('[watchdog] threadpool 探測偏慢', { elapsedMs })
        }
      })
      .catch((err) => {
        console.error('[watchdog] threadpool 探測失敗', { err })
      })
      .finally(() => {
        this.startedAt = null
      })
  }
}
