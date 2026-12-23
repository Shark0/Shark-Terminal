import { describe, expect, it } from 'vitest'
import { withoutInheritedIdentity } from '../../src/main/inherited-env'

describe('withoutInheritedIdentity', () => {
  it('剔除 Claude Code session 的身分標記——留著卡片內的 claude 會自認是子 session', () => {
    const env = withoutInheritedIdentity({
      CLAUDE_CODE_CHILD_SESSION: '1',
      CLAUDECODE: '1',
      CLAUDE_PID: '73437',
      CLAUDE_CODE_SESSION_ID: '96e8fb09',
      CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/cc-socks/73437.sock',
      CLAUDE_CODE_BRIDGE_SESSION_ID: 'session_0122',
    })
    expect(env).toEqual({})
  })

  it('剔除 CLAUDE_CONFIG_DIR——從 claude-gmail session 啟動 app 時，留著每張卡片的 claude 都會變成那個帳號', () => {
    const env = withoutInheritedIdentity({ CLAUDE_CONFIG_DIR: '/Users/x/.claude-gmail', PATH: '/usr/bin' })
    expect(env).toEqual({ PATH: '/usr/bin' })
  })

  it('剔除 Terminal.app 的身分——留著每張卡片會共用同一個 per-session 歷史檔', () => {
    const env = withoutInheritedIdentity({
      TERM_PROGRAM: 'Apple_Terminal',
      TERM_PROGRAM_VERSION: '470.2',
      TERM_SESSION_ID: '3A613ADF-A510-4BD9-BE6D-0D43E10F460E',
    })
    expect(env).toEqual({})
  })

  it('剔除 Claude Code 為了非互動而設的 GIT_EDITOR 與 AI_AGENT——卡片是給人用的終端機', () => {
    const env = withoutInheritedIdentity({ GIT_EDITOR: 'true', AI_AGENT: 'claude-code_2-1-260_agent' })
    expect(env).toEqual({})
  })

  it('shell 要用的一般變數原封不動', () => {
    const source = {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/shark',
      SHELL: '/bin/zsh',
      TERM: 'xterm-256color',
      LANG: 'zh_TW.UTF-8',
    }
    expect(withoutInheritedIdentity(source)).toEqual(source)
  })

  it('不動到來源——process.env 傳進來也不會被就地改掉', () => {
    const source: NodeJS.ProcessEnv = { CLAUDECODE: '1', PATH: '/usr/bin' }
    withoutInheritedIdentity(source)
    expect(source).toEqual({ CLAUDECODE: '1', PATH: '/usr/bin' })
  })
})
