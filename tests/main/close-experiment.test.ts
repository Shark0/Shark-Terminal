import fs, { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCloseExperiment } from '../../src/main/close-experiment'

const WAIT_MS = 1000

let dir: string
let closeCb: (() => void) | null
let error: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.useFakeTimers()
  dir = mkdtempSync(path.join(tmpdir(), 'shark-terminal-close-'))
  closeCb = null
  error = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

/** 假的 fs.close：executes 決定 worker 有沒有真的關掉 fd；completion 由測試決定要不要送 */
function fakeClose(executes: boolean) {
  return vi.fn((fd: number, cb: () => void) => {
    if (executes) fs.closeSync(fd)
    closeCb = cb
  })
}

const verdict = (): unknown => JSON.parse(readFileSync(path.join(dir, 'close-experiment.txt'), 'utf8')).verdict

describe('runCloseExperiment', () => {
  it('fd 還開著 → close-not-executed', () => {
    const close = fakeClose(false)
    runCloseExperiment(dir, WAIT_MS, close)
    vi.advanceTimersByTime(WAIT_MS)
    expect(verdict()).toBe('close-not-executed')
    fs.closeSync(close.mock.calls[0][0])
  })

  it('fd 已關但完成通知沒回來 → completion-lost', () => {
    runCloseExperiment(dir, WAIT_MS, fakeClose(true))
    vi.advanceTimersByTime(WAIT_MS)
    expect(verdict()).toBe('completion-lost')
  })

  it('fd 已關且號碼被別的檔案重用，仍判為 completion-lost', () => {
    const close = fakeClose(true)
    runCloseExperiment(dir, WAIT_MS, close)
    const reused = fs.openSync('/dev/null', 'r')
    expect(reused).toBe(close.mock.calls[0][0])
    vi.advanceTimersByTime(WAIT_MS)
    expect(verdict()).toBe('completion-lost')
    fs.closeSync(reused)
  })

  it('完成通知有回來 → completed（實驗當下 threadpool 是通的）', () => {
    runCloseExperiment(dir, WAIT_MS, fakeClose(true))
    closeCb?.()
    vi.advanceTimersByTime(WAIT_MS)
    expect(verdict()).toBe('completed')
  })

  it('結論同時記進 log', () => {
    runCloseExperiment(dir, WAIT_MS, fakeClose(true))
    vi.advanceTimersByTime(WAIT_MS)
    expect(error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ verdict: 'completion-lost' }))
  })

  it('資料夾不存在時記 warn、不丟例外', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => runCloseExperiment(path.join(dir, 'none'), WAIT_MS)).not.toThrow()
    expect(warn).toHaveBeenCalled()
  })
})
