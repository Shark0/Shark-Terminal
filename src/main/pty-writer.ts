import fs from 'node:fs'
import type { IPty } from 'node-pty'

/** kernel buffer 滿了之後多久再試；太短會空轉，太長大段貼上會變慢 */
const RETRY_MS = 5

interface PendingWrite {
  buffer: Buffer
  offset: number
}

type WriteSync = (fd: number, buffer: Buffer, offset: number) => number

/**
 * 用同步寫入把輸入送進 pty，取代 node-pty 內建走 libuv threadpool 的 fs.write：
 * threadpool 的 worker 曾疑似全部睡著叫不醒（見 threadpool-watchdog），走它的話終端就打不了字。
 * fd 必須是 nonblocking（node-pty 開 pty 時已設定），寫不下時拿到 EAGAIN、稍後重試，不會卡住主執行緒。
 */
export class PtyWriter {
  private readonly queue: PendingWrite[] = []
  private retryTimer: NodeJS.Timeout | null = null

  /** isClosed：fd 關閉後號碼可能被別的檔案重用，每次寫入前都要確認 */
  constructor(
    private readonly fd: number,
    private readonly isClosed: () => boolean,
    private readonly writeSync: WriteSync = fs.writeSync,
    private readonly retryMs: number = RETRY_MS,
  ) {}

  write(data: string | Buffer): void {
    const buffer = Buffer.from(data as string)
    if (buffer.length === 0) return
    this.queue.push({ buffer, offset: 0 })
    // 正在等重試就只排隊，先寫會插到前面的內容之前
    if (!this.retryTimer) this.drain()
  }

  private drain(): void {
    while (this.queue.length > 0) {
      if (this.isClosed()) {
        console.warn('[pty-writer] pty 已關閉，丟棄尚未寫出的輸入', { fd: this.fd, pending: this.queue.length })
        this.queue.length = 0
        return
      }
      const task = this.queue[0]
      try {
        task.offset += this.writeSync(this.fd, task.buffer, task.offset)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EAGAIN') {
          // 前景程序暫時沒在讀輸入，是常態，不記 log
          this.scheduleRetry()
          return
        }
        console.warn('[pty-writer] 寫入 pty 失敗，丟棄尚未寫出的輸入', {
          fd: this.fd,
          pending: this.queue.length,
          err,
        })
        this.queue.length = 0
        return
      }
      if (task.offset >= task.buffer.length) this.queue.shift()
    }
  }

  private scheduleRetry(): void {
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.drain()
    }, this.retryMs)
  }
}

/** node-pty 的 UnixTerminal 有、但沒寫進 IPty 型別的成員 */
interface UnixPty extends IPty {
  readonly fd: number
  readonly _socket: { readonly destroyed: boolean }
}

/** 把 pty.write 換成 PtyWriter；_socket 是 fd 的擁有者，它 destroyed 之後 fd 就不能再用 */
export function useSyncWrite(pty: IPty): IPty {
  const { fd, _socket: socket } = pty as UnixPty
  const writer = new PtyWriter(fd, () => socket.destroyed)
  pty.write = (data) => writer.write(data)
  return pty
}
