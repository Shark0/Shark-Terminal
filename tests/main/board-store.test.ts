import nodeFs, { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Board } from '@shared/types'
import { newCard, newColumn } from '@shared/factory'
import { BoardStore, isValidBoard, reconcile } from '../../src/main/board-store'

let root: string
let file: string

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'shark-terminal-store-'))
  file = path.join(root, 'board.json')
})

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

/** 供組合 tmp 檔名正則時跳脫路徑中的正則特殊字元 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** createDefaultBoard() 現在回傳空看板，這裡自己組一個帶一欄一卡的看板供測試用 */
function sampleBoard(): Board {
  const column = newColumn('欄位', '#58a6ff', 'col_1')
  const card = newCard({ title: 'T', cwd: '/tmp' }, 'card_1', '2026-08-27T00:00:00.000Z')
  column.cardIds.push(card.id)
  return { version: 1, columns: [column], cards: { [card.id]: card } }
}

describe('isValidBoard', () => {
  it('接受合法看板', () => {
    expect(isValidBoard(sampleBoard())).toBe(true)
  })

  it('舊版 board.json 多出來的 command 欄位不影響合法性（升版後啟動指令已內建）', () => {
    const board = sampleBoard()
    ;(board.cards.card_1 as unknown as Record<string, unknown>).command = 'claude'
    expect(isValidBoard(board)).toBe(true)
  })

  it('卡片可帶 command 字串欄位；不是字串時拒絕', () => {
    const board = sampleBoard()
    board.cards.card_1 = { ...board.cards.card_1, command: 'claude-gmail' }
    expect(isValidBoard(board)).toBe(true)
    ;(board.cards.card_1 as unknown as Record<string, unknown>).command = 1
    expect(isValidBoard(board)).toBe(false)
  })

  it('卡片可帶 worktree 字串欄位', () => {
    const board = sampleBoard()
    board.cards.card_1 = { ...board.cards.card_1, worktree: '/tmp/.worktrees/feat' }
    expect(isValidBoard(board)).toBe(true)
  })

  it('worktree 為 null（手改 board.json 清空）也接受，不可因此把整份看板當成損毀', () => {
    const board = sampleBoard()
    ;(board.cards.card_1 as unknown as Record<string, unknown>).worktree = null
    expect(isValidBoard(board)).toBe(true)
  })

  it('worktree 不是字串時拒絕', () => {
    const board = sampleBoard()
    ;(board.cards.card_1 as unknown as Record<string, unknown>).worktree = 123
    expect(isValidBoard(board)).toBe(false)
  })

  it.each([
    ['null', null],
    ['字串', 'board'],
    ['陣列', []],
    ['version 不是 1', { version: 2, columns: [], cards: {} }],
    ['缺少 columns', { version: 1, cards: {} }],
    ['columns 不是陣列', { version: 1, columns: {}, cards: {} }],
    ['cards 不是物件', { version: 1, columns: [], cards: [] }],
    ['欄位缺少 cardIds', { version: 1, columns: [{ id: 'c', title: 't', color: '#fff' }], cards: {} }],
  ])('拒絕 %s', (_label, value) => {
    expect(isValidBoard(value)).toBe(false)
  })
})

describe('reconcile', () => {
  it('移除 cardIds 中不存在的卡片引用', () => {
    const board = sampleBoard()
    board.columns[0].cardIds.push('card_已刪除')
    const fixed = reconcile(board)
    expect(fixed.columns[0].cardIds).toEqual(['card_1'])
  })

  it('把不屬於任何欄位的孤兒卡片放進第一欄', () => {
    const board = sampleBoard()
    board.cards.card_orphan = newCard(
      { title: '孤兒', cwd: '/tmp' },
      'card_orphan',
      '2026-08-27T00:00:00.000Z',
    )
    const fixed = reconcile(board)
    expect(fixed.columns[0].cardIds).toContain('card_orphan')
  })

  it('看板本來就一致時內容不變', () => {
    const board = sampleBoard()
    expect(reconcile(board)).toEqual(board)
  })

  it('沒有任何欄位時，孤兒卡片直接捨棄而非拋錯', () => {
    const board: Board = { version: 1, columns: [], cards: sampleBoard().cards }
    const fixed = reconcile(board)
    expect(fixed.columns).toEqual([])
    expect(fixed.cards).toEqual({})
  })

  it('同一張卡片重複出現在兩個欄位時，只保留第一次出現的位置', () => {
    const board = sampleBoard()
    const secondColumn = newColumn('第二欄', '#3fb950', 'col_2')
    // README 明確邀請使用者手動編輯 board.json，這種手改造成的重複引用是可達的
    secondColumn.cardIds.push('card_1')
    board.columns.push(secondColumn)

    const fixed = reconcile(board)

    expect(fixed.columns[0].cardIds).toEqual(['card_1'])
    expect(fixed.columns[1].cardIds).toEqual([])
  })
})

describe('BoardStore.load', () => {
  it('檔案不存在時回傳預設看板並建立檔案', async () => {
    const store = new BoardStore(file)
    const { board, recoveredFrom, readOnly } = store.load()
    expect(board.columns).toEqual([])
    expect(recoveredFrom).toBeNull()
    expect(readOnly).toBe(false)
    await expect(fs.access(file)).resolves.toBeUndefined()
  })

  it('讀回先前存檔的內容', async () => {
    const original = sampleBoard()
    await fs.writeFile(file, JSON.stringify(original))
    const { board, recoveredFrom, readOnly } = new BoardStore(file).load()
    expect(board).toEqual(original)
    expect(recoveredFrom).toBeNull()
    expect(readOnly).toBe(false)
  })

  it('JSON 損毀時備份原檔、回退預設看板，並回報備份路徑', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await fs.writeFile(file, '{ 這不是合法 JSON')

    const { board, recoveredFrom, readOnly } = new BoardStore(file).load()
    expect(board.columns).toHaveLength(0)
    expect(Object.keys(board.cards)).toHaveLength(0)
    expect(readOnly).toBe(false)

    const backups = (await fs.readdir(root)).filter((f) => f.startsWith('board.json.corrupt-'))
    expect(backups).toHaveLength(1)
    expect(recoveredFrom).toBe(path.join(root, backups[0]))
    expect(await fs.readFile(path.join(root, backups[0]), 'utf8')).toBe('{ 這不是合法 JSON')
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('結構不符時同樣備份並回退', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await fs.writeFile(file, JSON.stringify({ version: 99, foo: 'bar' }))

    const { board, recoveredFrom, readOnly } = new BoardStore(file).load()
    expect(board.columns).toHaveLength(0)
    expect(recoveredFrom).not.toBeNull()
    expect(readOnly).toBe(false)

    const backups = (await fs.readdir(root)).filter((f) => f.startsWith('board.json.corrupt-'))
    expect(backups).toHaveLength(1)
    warn.mockRestore()
  })

  it('引用不一致時修復而非重置，且不算損毀', async () => {
    const broken = sampleBoard()
    broken.columns[0].cardIds.push('card_不存在')
    await fs.writeFile(file, JSON.stringify(broken))

    const { board, recoveredFrom, readOnly } = new BoardStore(file).load()
    expect(board.columns[0].cardIds).toEqual(['card_1'])
    expect(board.cards.card_1).toBeDefined()
    expect(recoveredFrom).toBeNull()
    expect(readOnly).toBe(false)

    const backups = (await fs.readdir(root)).filter((f) => f.startsWith('board.json.corrupt-'))
    expect(backups).toHaveLength(0)
  })
})

describe('BoardStore.save', () => {
  /** 測試一律注入 10ms debounce，搭配真 timer——fake timer 不會等真實檔案 I/O 完成 */
  const DEBOUNCE = 10
  const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

  it('debounce 期間內不寫檔，逾時後才寫', async () => {
    const store = new BoardStore(file, DEBOUNCE)
    store.save(sampleBoard())

    await expect(fs.access(file)).rejects.toThrow()

    await wait(DEBOUNCE * 5)
    await expect(fs.access(file)).resolves.toBeUndefined()
  })

  it('連續呼叫只寫最後一次的內容', async () => {
    const store = new BoardStore(file, DEBOUNCE)

    const first = sampleBoard()
    first.columns[0].title = '第一次'
    store.save(first)

    const second = sampleBoard()
    second.columns[0].title = '第二次'
    store.save(second)

    await wait(DEBOUNCE * 5)
    const written = JSON.parse(await fs.readFile(file, 'utf8')) as Board
    expect(written.columns[0].title).toBe('第二次')
  })

  it('flush 立即寫出待寫入內容，不必等 debounce', async () => {
    const store = new BoardStore(file, 10_000)
    const board = sampleBoard()
    board.columns[0].title = '立即寫出'
    store.save(board)

    store.flush()

    const written = JSON.parse(await fs.readFile(file, 'utf8')) as Board
    expect(written.columns[0].title).toBe('立即寫出')
  })

  it('沒有待寫入內容時 flush 不建立檔案', async () => {
    const store = new BoardStore(file, DEBOUNCE)
    store.flush()
    await expect(fs.access(file)).rejects.toThrow()
  })

  it('寫檔後不留下 .tmp 暫存檔', async () => {
    const store = new BoardStore(file, DEBOUNCE)
    store.save(sampleBoard())
    store.flush()
    expect((await fs.readdir(root)).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })
})

describe('BoardStore 唯讀模式與清理失敗', () => {
  const DEBOUNCE = 10

  it('load() 遇到非 ENOENT 錯誤時不覆寫原檔，並進入唯讀模式', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const original = sampleBoard()
    await fs.writeFile(file, JSON.stringify(original))
    await fs.chmod(file, 0o000)

    try {
      const store = new BoardStore(file)
      const { board, recoveredFrom, readOnly } = store.load()

      expect(board.columns).toEqual([])
      expect(recoveredFrom).toBeNull()
      expect(readOnly).toBe(true)
      expect(error).toHaveBeenCalled()
    } finally {
      await fs.chmod(file, 0o644)
    }

    const untouched = JSON.parse(await fs.readFile(file, 'utf8')) as Board
    expect(untouched).toEqual(original)

    error.mockRestore()
  })

  it('唯讀模式下 save() 不會寫檔', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const original = sampleBoard()
    await fs.writeFile(file, JSON.stringify(original))
    await fs.chmod(file, 0o000)

    const store = new BoardStore(file, DEBOUNCE)
    try {
      store.load()
      store.save(sampleBoard())
      store.flush()
    } finally {
      await fs.chmod(file, 0o644)
    }

    const untouched = JSON.parse(await fs.readFile(file, 'utf8')) as Board
    expect(untouched).toEqual(original)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('唯讀模式'),
      expect.objectContaining({ filePath: file }),
    )

    error.mockRestore()
    warn.mockRestore()
  })

  it('writeAtomic 清理暫存檔失敗時不會拋出', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rm = vi.spyOn(nodeFs, 'rmSync').mockImplementation(() => {
      throw new Error('清理失敗')
    })

    // 讓寫入路徑本身失敗：filePath 的上層目錄其實是一個檔案，mkdir 必定失敗
    await fs.writeFile(path.join(root, 'notadir'), 'x')
    const badFile = path.join(root, 'notadir', 'sub', 'board.json')

    const store = new BoardStore(badFile, DEBOUNCE)
    store.save(sampleBoard())

    expect(() => store.flush()).not.toThrow()

    expect(error).toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('清理暫存檔失敗'),
      // tmp 檔名帶 pid 與遞增序號（見 writeAtomic），只驗證前綴與副檔名
      expect.objectContaining({ tmp: expect.stringMatching(new RegExp(`^${escapeRegExp(badFile)}\\.\\d+\\.\\d+\\.tmp$`)) }),
    )

    rm.mockRestore()
    error.mockRestore()
    warn.mockRestore()
  })
})

describe('BoardStore 不經過 threadpool', () => {
  it('flush 返回時內容已落地', () => {
    const store = new BoardStore(file, 10_000)
    const board = sampleBoard()
    board.columns[0].title = '同步寫出'
    store.save(board)

    store.flush()

    const written = JSON.parse(nodeFs.readFileSync(file, 'utf8')) as Board
    expect(written.columns[0].title).toBe('同步寫出')
  })

  it('load 直接回傳結果而非 Promise', () => {
    nodeFs.writeFileSync(file, JSON.stringify(sampleBoard()))
    expect(new BoardStore(file).load().board).toEqual(sampleBoard())
  })
})
