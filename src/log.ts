import { pino } from 'pino'
import { createStream } from 'rotating-file-stream'

/** Shim logs go to stderr: stdout is the MCP transport. */
export const stderrLogger = (name: string) => pino({ name, base: { pid: process.pid } }, pino.destination(2))

/** Broker logs go to <data dir>/broker.log, rotated at 1 MB, three files kept. */
export const fileLogger = (name: string, dir: string) =>
  pino({ name, base: { pid: process.pid } }, createStream('broker.log', { path: dir, size: '1M', maxFiles: 3 }))
