import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PtyWriter } from '../../src/main/pty-writer'

const FD = 42
const RETRY_MS = 5

function errnoError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

/** 記錄實際寫進 fd 的位元組；limit 模擬 kernel buffer 一次收得下的量 */
class FakeFd {
  received = ''
  limit = Infinity
  nextErrors: Error[] = []
  calls = 0

  readonly writeSync = (_fd: number, buffer: Buffer, offset: number): number => {
    this.calls++
    const err = this.nextErrors.shift()
    if (err) throw err
    const chunk = buffer.subarray(offset, offset + Math.min(this.limit, buffer.length - offset))
    this.received += chunk.toString('latin1')
    return chunk.length
  }
}

let fd: FakeFd
let closed: boolean
let writer: PtyWriter

beforeEach(() => {
  vi.useFakeTimers()
  fd = new FakeFd()
  closed = false
  writer = new PtyWriter(FD, () => closed, fd.writeSync, RETRY_MS)
})

afterEach(() => {
  vi.useRealTimers()
})

/** FakeFd 以 latin1 累積位元組，比對前還原成 utf8，多位元組字元被切開也驗得到 */
const receivedText = (): string => Buffer.from(fd.received, 'latin1').toString('utf8')

describe('PtyWriter', () => {
  it('write 當下就同步寫出，不等 threadpool', () => {
    writer.write('ls\n')
    expect(receivedText()).toBe('ls\n')
  })

  it('空字串不觸發寫入', () => {
    writer.write('')
    expect(fd.calls).toBe(0)
  })

  it('部分寫入時接著寫完剩下的，中文被切在位元組中間也不會壞', () => {
    fd.limit = 2
    writer.write('鯊魚終端')
    expect(receivedText()).toBe('鯊魚終端')
  })

  it('EAGAIN 時保留內容，稍後重試', () => {
    fd.nextErrors = [errnoError('EAGAIN')]
    writer.write('abc')
    expect(receivedText()).toBe('')
    vi.advanceTimersByTime(RETRY_MS)
    expect(receivedText()).toBe('abc')
  })

  it('等待重試期間的新輸入排在後面，順序不亂', () => {
    fd.nextErrors = [errnoError('EAGAIN')]
    writer.write('first ')
    writer.write('second')
    expect(receivedText()).toBe('')
    vi.advanceTimersByTime(RETRY_MS)
    expect(receivedText()).toBe('first second')
  })

  it('非預期錯誤記錄 warning 並丟棄佇列，之後的輸入仍可寫', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fd.nextErrors = [errnoError('EIO')]
    writer.write('lost')
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ fd: FD }))
    writer.write('next')
    expect(receivedText()).toBe('next')
    warn.mockRestore()
  })

  it('fd 已關閉時不寫：號碼可能已被別的檔案重用', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    closed = true
    writer.write('x')
    expect(fd.calls).toBe(0)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('等待重試期間 fd 被關閉，重試時不再寫', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    fd.nextErrors = [errnoError('EAGAIN')]
    writer.write('x')
    closed = true
    vi.advanceTimersByTime(RETRY_MS * 10)
    expect(fd.calls).toBe(1)
    warn.mockRestore()
  })
})
