import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { expect, test } from 'vitest'
import { bestMatch, pairingRank, type Identity } from '../src/monitor/pairing.ts'
import { ancestors } from '../src/process-tree.ts'

const CLAUDE_A = 1000
const CLAUDE_B = 2000
const SHELL = 500
const TERMINAL = 100

const sessionA: Identity = { ancestors: [CLAUDE_A, SHELL, TERMINAL] }
const sessionB: Identity = { ancestors: [CLAUDE_B, SHELL, TERMINAL] }
// Claude Code runs monitor commands through a shell, so the monitor's parent is that shell.
const monitorA: Identity = { ancestors: [4242, CLAUDE_A, SHELL, TERMINAL] }

test('a monitor pairs with the session whose Claude Code process it descends from', () => {
  expect(pairingRank(sessionA, monitorA)).toBe(0)
  expect(pairingRank(sessionB, monitorA)).toBeUndefined() // they only share the shell and terminal
  const pick = bestMatch(monitorA, [['A', sessionA], ['B', sessionB]] as [string, Identity][], pairingRank)
  expect(pick).toBe('A')
})

test("only the session's direct parent counts, never a shared shell further up", () => {
  // If a wrapper sat between Claude Code and the MCP server, pairing would fail safe (channel), not mispair.
  const wrapped: Identity = { ancestors: [777, CLAUDE_A, SHELL] }
  expect(pairingRank(wrapped, monitorA)).toBeUndefined()
  // Another session in the same terminal shares SHELL with monitor A, and must not pair with it.
  expect(pairingRank({ ancestors: [CLAUDE_B, SHELL] }, monitorA)).toBeUndefined()
})

test('ties are ambiguous and pair nothing', () => {
  const twin: Identity = { ancestors: [CLAUDE_A, SHELL] }
  expect(bestMatch(monitorA, [['A', sessionA], ['twin', twin]] as [string, Identity][], pairingRank)).toBeUndefined()
})

test('explicit keys win, and a key on only one side never pairs', () => {
  expect(pairingRank({ key: 'x', ancestors: [] }, { key: 'x', ancestors: [] })).toBe(0)
  expect(pairingRank({ key: 'x', ancestors: [CLAUDE_A] }, { key: 'y', ancestors: [9, CLAUDE_A] })).toBeUndefined()
  expect(pairingRank({ key: 'x', ancestors: [CLAUDE_A] }, monitorA)).toBeUndefined()
})

test('ancestors() of a child process starts with this process', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'])
  try {
    const chain = ancestors(child.pid!)
    expect(chain[0]).toBe(process.pid)
    expect(chain.length).toBeGreaterThan(1)
  } finally {
    child.kill()
    await once(child, 'exit')
  }
})
