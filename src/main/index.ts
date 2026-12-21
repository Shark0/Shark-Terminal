import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BrowserWindow, app, dialog } from 'electron'
import * as nodePty from 'node-pty'
import { BoardStore } from './board-store'
import { runCloseExperiment } from './close-experiment'
import { runWithDeadline } from './deadline'
import { installFileLog } from './file-log'
import { withoutInheritedIdentity } from './inherited-env'
import { PtyManager } from './pty-manager'
import { createNodeScanDeps, probeClaudeConfigDir } from './scan-deps'
import { SessionScanner } from './session-scan'
import { captureStuckDiagnostics, pruneDiagnostics } from './stuck-diagnostics'
import { useSyncWrite } from './pty-writer'
import { registerIpc } from './ipc'
import { ThreadpoolWatchdog } from './threadpool-watchdog'

// 卡片與探測用的 login shell 共用這一份：洗掉「這個 app 是從哪裡啟動的」身分標記
const cleanEnv = withoutInheritedIdentity(process.env)

// dev 模式執行的是 Electron.app bundle，macOS 選單列會顯示 "Electron"。
// 明確設定名稱讓選單列與「關於」視窗顯示正確的 app 名稱。
app.setName('Shark Terminal')

const isDev = Boolean(process.env.ELECTRON_RENDERER_URL)
// dev 用獨立看板檔，避免與正在使用中的正式版互相覆寫
const boardFile = join(homedir(), '.sharkterminal', isDev ? 'board.dev.json' : 'board.json')
const store = new BoardStore(boardFile)

// main 的 console 同時寫檔：從 Finder / Dock 啟動時沒有 stdout，app 卡住後才有東西可查
const LOG_MAX_BYTES = 5 * 1024 * 1024
installFileLog(join(homedir(), '.sharkterminal', isDev ? 'main.dev.log' : 'main.log'), LOG_MAX_BYTES)
console.log('[main] 啟動', { version: app.getVersion(), pid: process.pid })

/** threadpool 卡死時的診斷快照：只留最新 5 份、最多 30 天，一份約數 MB，不會無限長大 */
const diagnosticsDir = join(homedir(), '.sharkterminal', isDev ? 'diagnostics.dev' : 'diagnostics')
const DIAGNOSTICS_KEEP = 5
const DIAGNOSTICS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
pruneDiagnostics(diagnosticsDir, DIAGNOSTICS_KEEP, DIAGNOSTICS_MAX_AGE_MS)

/**
 * threadpool 看門狗：探測走 fs.stat（會經過 libuv threadpool），30 秒一輪、超過 5 秒算異常。
 * 2026-11-02 發生過 app 無法輸入、重開視窗卡在載入中、⌘Q 關不掉，11-26 再次無法輸入且清理逾時；
 * 兩次都沒有快照，原因未證實，只知道這些操作當時都經過 threadpool。11-30 那次的快照見 threadpool-watchdog。
 * 這些路徑已改為不經過 threadpool；卡住超過 60 秒仍抓診斷快照、存看板，
 * 並詢問是否重新啟動（已知的卡住都沒有自己恢復）
 */
const WATCHDOG_INTERVAL_MS = 30_000
const WATCHDOG_THRESHOLD_MS = 5_000
const WATCHDOG_ALERT_MS = 60_000
/** close 實驗會動到 threadpool 佇列，等 sample（3 秒）取樣完原始現場再做 */
const CLOSE_EXPERIMENT_DELAY_MS = 8_000
const CLOSE_EXPERIMENT_WAIT_MS = 1_000
const watchdog = new ThreadpoolWatchdog(() => fs.stat(homedir()), WATCHDOG_INTERVAL_MS, WATCHDOG_THRESHOLD_MS, {
  alertMs: WATCHDOG_ALERT_MS,
  onStuck: handleThreadpoolStuck,
})

/** 此時 threadpool 仍卡著：只能用同步 I/O、子程序與原生對話框，不可 await 任何 fs 操作 */
function handleThreadpoolStuck(stuckMs: number): void {
  const snapshot = captureStuckDiagnostics(diagnosticsDir, { stuckMs, version: app.getVersion() })
  store.flush()
  if (snapshot) setTimeout(() => runCloseExperiment(snapshot, CLOSE_EXPERIMENT_WAIT_MS), CLOSE_EXPERIMENT_DELAY_MS)

  const options = {
    type: 'warning' as const,
    message: 'Shark Terminal 的背景 I/O 卡住了',
    detail:
      '終端輸入與看板存檔不受影響，可以先把手上的工作收尾再重新啟動。' +
      '重新啟動後，卡片裡的 Claude session 會關閉，需要再開一次。' +
      (snapshot ? `\n\n診斷資料：${snapshot}` : ''),
    buttons: ['重新啟動', '稍後'],
    // 終端仍可輸入，對話框跳出時使用者可能正在打字，按到 Enter 不該關掉所有 session
    defaultId: 1,
    cancelId: 1,
  }
  const prompt = mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options)
  prompt
    .then(({ response }) => {
      if (response !== 0) {
        console.warn('[main] 使用者選擇稍後再重新啟動，threadpool 仍卡住', { stuckMs })
        return
      }
      console.warn('[main] 使用者選擇重新啟動', { stuckMs })
      app.relaunch()
      app.quit()
    })
    .catch((err) => {
      console.error('[main] 顯示卡住提示失敗', { err })
    })
}

/** 結束前清理的上限：killAll 卡住時不能讓 app 永遠關不掉 */
const QUIT_CLEANUP_TIMEOUT_MS = 3000

const ptyManager = new PtyManager(
  (opts) =>
    useSyncWrite(
      nodePty.spawn(opts.file, opts.args, {
        name: 'xterm-256color',
        cwd: opts.cwd,
        cols: opts.cols,
        rows: opts.rows,
        env: opts.env as Record<string, string>,
      }),
    ),
  cleanEnv,
)

/** session 掃描間隔：Claude 跑指令的子程序是暫時性的，太慢會漏掉；ps + lsof 一輪約 70ms */
const SESSION_SCAN_INTERVAL_MS = 3000

// Claude Code 的設定目錄可用 CLAUDE_CONFIG_DIR 改，session 狀態檔跟著它走。
// 這裡決定的是預設值：claude 程序自己沒帶 CLAUDE_CONFIG_DIR 時才用（見 scan-deps）。
// 從 Finder / Dock 啟動時 process.env 沒有 rc 檔的 export，先用預設值讓掃描器能立刻開工，
// 再用 login shell 探測一次（與卡片內 shell 讀同一套 rc）；探測結果出來前只是暫時讀不到 session 檔
let claudeConfigDir = cleanEnv.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
const scanner = new SessionScanner(() => ptyManager.entries(), createNodeScanDeps(() => claudeConfigDir))
if (!cleanEnv.CLAUDE_CONFIG_DIR) {
  void probeClaudeConfigDir(cleanEnv.SHELL || '/bin/zsh', cleanEnv, claudeConfigDir).then((dir) => {
    claudeConfigDir = dir
  })
}

let mainWindow: BrowserWindow | null = null

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0d1117',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    // dev 模式把 renderer 的 console 轉印到 main 的 stdout，
    // 否則在沒有 GUI 的環境完全看不到 renderer 端的錯誤
    mainWindow.webContents.on('console-message', (details) => {
      console.log(`[renderer:${details.level}] ${details.message}  (${details.sourceId}:${details.lineNumber})`)
    })
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// 兩個實例會各自持有記憶體中的 board 並互相覆蓋 ~/.sharkterminal/board.json，
// 造成資料遺失。第二個實例直接退出，並把既有視窗帶到前景。
//
// dev 模式下 electron-vite 熱重啟時會短暫存在新舊兩個實例，
// 新實例會因為拿不到鎖而直接退出，導致改一次 main 程序整個 app 就關掉。
// 單一實例保護只有打包後的正式版需要。
if (!isDev && !app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
}

void app.whenReady().then(() => {
  registerIpc(store, ptyManager, scanner, () => mainWindow)
  scanner.start(SESSION_SCAN_INTERVAL_MS)
  watchdog.start()
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  // 單視窗 app：關窗即結束，走 before-quit 的完整清理（flush board + killAll pty）
  app.quit()
})

// 結束前先把待寫入的看板落地，再關掉所有 pty
let cleaningUp = false
app.on('before-quit', (event) => {
  if (cleaningUp) {
    // 清理進行中：一律攔截，退出完全交給清理完成後的 app.exit()，
    // 否則使用者連按 ⌘Q 會搶在 killAll 完成之前退出
    event.preventDefault()
    return
  }
  event.preventDefault()
  cleaningUp = true
  // 同步寫入，返回時看板已落地，不受後面的清理逾時影響
  store.flush()
  scanner.stop()
  watchdog.stop()
  void (async () => {
    try {
      // 期限用 setTimeout 計時、不經過 threadpool；
      // 沒有上限的話 app 會卡在「已核准結束卻不退出」，只能重開機
      if ((await runWithDeadline(ptyManager.killAll(), QUIT_CLEANUP_TIMEOUT_MS)) === 'timeout') {
        console.error('[main] 結束前清理逾時，放棄等待直接關閉，部分 session 可能沒有正常收攤', {
          timeoutMs: QUIT_CLEANUP_TIMEOUT_MS,
        })
      }
    } catch (err) {
      console.error('[main] 結束前清理失敗，仍繼續關閉', { err })
    }
    // 用 app.exit() 直接結束，避免再次觸發 before-quit——
    // 若改用 app.quit()，使用者在 killAll 跑完前又按一次 ⌘Q 時，
    // 第二次 before-quit 不會被攔截，有機會搶在清理完成前真的退出
    app.exit()
  })()
})
