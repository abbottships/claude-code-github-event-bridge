// A process's ancestors (parent, grandparent, ...). Claude Code exposes no session id to the
// processes it starts, but it is an ancestor of both a session's MCP server and its plugin
// monitor, so their ancestor chains are how the broker pairs them.
import { execFileSync } from 'node:child_process'

/** pid → parent pid for every process, read once. */
function parentTable(): Map<number, number> {
  const table = new Map<number, number>()
  const out =
    process.platform === 'win32'
      ? execFileSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'],
          { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
        )
      : execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: 5000 })
  for (const line of out.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (pid && ppid != null && !Number.isNaN(ppid)) table.set(pid, ppid)
  }
  return table
}

/** Ancestors of `pid`, nearest first, stopping at the root or after `depth` steps. Empty if the table can't be read. */
export function ancestors(pid = process.pid, depth = 8): number[] {
  let table: Map<number, number>
  try {
    table = parentTable()
  } catch {
    // Fall back to what Node knows without a process listing.
    return pid === process.pid && process.ppid ? [process.ppid] : []
  }
  const chain: number[] = []
  let cur = pid
  for (let i = 0; i < depth; i++) {
    const parent = table.get(cur)
    if (!parent || parent === cur || chain.includes(parent)) break
    chain.push(parent)
    if (parent <= 1) break
    cur = parent
  }
  return chain
}
