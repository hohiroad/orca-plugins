import { spawn } from 'node:child_process'

export interface ClipboardCommand {
  command: string
  args: string[]
}

export type ClipboardRunner = (cmd: ClipboardCommand, input: string) => Promise<void>

// Components panels have no clipboard API, so the worker pipes the value into the OS tool.
export function clipboardCommands(platform: NodeJS.Platform = process.platform): ClipboardCommand[] {
  if (platform === 'darwin') return [{ command: 'pbcopy', args: [] }]
  if (platform === 'win32') return [{ command: 'clip.exe', args: [] }]
  return [
    { command: 'wl-copy', args: [] },
    { command: 'xclip', args: ['-selection', 'clipboard'] },
    { command: 'xsel', args: ['--clipboard', '--input'] }
  ]
}

export const defaultClipboardRunner: ClipboardRunner = (cmd, input) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd.command, cmd.args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`${cmd.command} timed out`))
    }, 5000)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`${cmd.command} exited with ${code}`))
    })
    child.stdin.end(input)
  })

export async function writeClipboard(
  text: string,
  runner: ClipboardRunner = defaultClipboardRunner,
  platform: NodeJS.Platform = process.platform
): Promise<void> {
  let lastErr: unknown
  for (const cmd of clipboardCommands(platform)) {
    try {
      await runner(cmd, text)
      return
    } catch (err) {
      lastErr = err
    }
  }
  throw new Error(
    `No clipboard tool worked: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
  )
}
