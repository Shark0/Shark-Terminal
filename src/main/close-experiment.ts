import fs from 'node:fs'
import path from 'node:path'

/**
 * close-not-executed：沒有 worker 執行這個 close（worker 叫不醒，或全被佔住，搭配 sample.txt 分辨）
 * completion-lost：worker 關掉了 fd，但完成通知沒送回主迴圈
 * completed：實驗當下 threadpool 是通的
 */
type CloseVerdict = 'close-not-executed' | 'completion-lost' | 'completed'

type CloseFn = (fd: number, cb: () => void) => void

/** fd 是否仍指向原本那個檔案；號碼可能已被重用，要比對 dev 與 ino */
function isSameFile(fd: number, original: fs.Stats): boolean {
  try {
    const stat = fs.fstatSync(fd)
    return stat.ino === original.ino && stat.dev === original.dev
  } catch (err) {
    // EBADF 代表 fd 已關閉，是預期結果之一
    if ((err as NodeJS.ErrnoException).code !== 'EBADF') {
      console.warn('[diagnostics] close 實驗檢查 fd 失敗，視為已關閉', { fd, err })
    }
    return false
  }
}

/**
 * threadpool 卡住時的判別實驗：丟一個非同步 close 給 threadpool，waitMs 後同步檢查 fd 還在不在。
 * close 有沒有執行，從 fd 就看得到，不需要完成通知，所以分得出是工作沒人領還是通知遺失。
 * 結論寫進 dir/close-experiment.txt 並記 log。
 */
export function runCloseExperiment(dir: string, waitMs: number, close: CloseFn = fs.close): void {
  try {
    // 用專屬的檔案，fd 號碼被重用時才分辨得出來
    const fd = fs.openSync(path.join(dir, 'close-experiment.txt'), 'w')
    const original = fs.fstatSync(fd)
    let completed = false
    close(fd, () => {
      completed = true
    })
    setTimeout(() => {
      let verdict: CloseVerdict = 'completion-lost'
      if (completed) verdict = 'completed'
      else if (isSameFile(fd, original)) verdict = 'close-not-executed'
      const result = { verdict, waitMs, checkedAt: new Date().toISOString() }
      console.error('[diagnostics] close 實驗結論', result)
      try {
        fs.writeFileSync(path.join(dir, 'close-experiment.txt'), `${JSON.stringify(result, null, 2)}\n`)
      } catch (err) {
        console.warn('[diagnostics] close 實驗結論寫檔失敗', { dir, err })
      }
    }, waitMs)
  } catch (err) {
    console.warn('[diagnostics] close 實驗無法進行', { dir, err })
  }
}
