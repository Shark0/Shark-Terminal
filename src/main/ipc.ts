import { type BrowserWindow, app, dialog, ipcMain, shell } from 'electron'
import type { Board } from '@shared/types'
import type { BoardStore } from './board-store'
import type { PtyManager } from './pty-manager'
import type { SessionScanner } from './session-scan'
import { readBranch } from './git'

export function registerIpc(
  store: BoardStore,
  ptyManager: PtyManager,
  scanner: SessionScanner,
  getWindow: () => BrowserWindow | null,
): void {
  ipcMain.handle('board:load', () => {
    try {
      return store.load()
    } catch (err) {
      console.error('[ipc] board:load 失敗', { err })
      throw err
    }
  })
  ipcMain.handle('board:save', (_event, board: Board) => {
    store.save(board)
    // save() 有 debounce、稍後才落地，這裡回報的是「目前為止」最近一次寫入的成敗，
    // 供 renderer 判斷要不要顯示寫入失敗警告
    return { writeFailed: store.hasWriteFailure }
  })

  ipcMain.handle(
    'pty:spawn',
    (_event, cardId: string, cwd: string, command: string, cols: number, rows: number) => {
      try {
        ptyManager.spawn(cardId, cwd, command, cols, rows)
      } catch (err) {
        console.error('[ipc] pty:spawn 失敗', { cardId, cwd, command, err })
        throw err
      }
    },
  )
  ipcMain.handle('pty:worktrees', () => scanner.knownWorktrees())
  ipcMain.on('pty:write', (_event, cardId: string, data: string) => {
    ptyManager.write(cardId, data)
  })
  ipcMain.on('pty:resize', (_event, cardId: string, cols: number, rows: number) => {
    ptyManager.resize(cardId, cols, rows)
  })
  ipcMain.on('pty:kill', (_event, cardId: string) => {
    ptyManager.kill(cardId)
  })

  // 未讀卡片數由 renderer 決定（它才知道哪張卡片正被看著），這裡只負責畫到 Dock 圖示上
  ipcMain.on('app:unread-count', (_event, count: number) => {
    app.dock?.setBadge(count > 0 ? String(count) : '')
  })

  ipcMain.handle('git:branch', (_event, cwd: string) => {
    try {
      return readBranch(cwd)
    } catch (err) {
      console.error('[ipc] git:branch 失敗', { cwd, err })
      throw err
    }
  })

  ipcMain.handle('dialog:pickDirectory', async () => {
    try {
      const win = getWindow()
      const options = { properties: ['openDirectory' as const, 'createDirectory' as const] }
      const result = win
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options)
      if (result.canceled || result.filePaths.length === 0) return null
      return result.filePaths[0]
    } catch (err) {
      console.error('[ipc] dialog:pickDirectory 失敗', { err })
      throw err
    }
  })

  // pty 的輸出與結束事件推給 renderer
  ptyManager.onData((cardId, data) => {
    const win = getWindow()
    // webContents 會在 'closed' 事件之前就被銷毀，只檢查 null 擋不住這段時間差
    if (win && !win.isDestroyed()) win.webContents.send('pty:data', cardId, data)
  })
  ptyManager.onExit((cardId, exitCode) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send('pty:exit', cardId, exitCode)
  })

  // 看板寫入失敗即時推給 renderer，不必等下一次 board:save 才知道
  store.onWriteError((message) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send('board:write-error', message)
  })

  // session 掃描結果：偵測到 worktree（或它被移除，帶 null）推給 renderer 記到卡片上；
  // Claude 回合結束（busy → 其他任何狀態，含 idle / waiting / shell）時用系統提示音通知，
  // 不論卡片是否在前景；同時推給 renderer，由它決定要不要亮未讀紅點
  scanner.onWorktree((cardId, worktree) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send('pty:worktree', cardId, worktree)
  })
  scanner.onClaudeIdle((cardId) => {
    shell.beep()
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send('claude:idle', cardId)
  })
}
